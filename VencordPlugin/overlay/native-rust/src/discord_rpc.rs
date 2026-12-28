//! Discord Desktop Rich Presence (Listening card, activity type 2) over local
//! Windows named pipes (`\\.\pipe\discord-ipc-0` .. `discord-ipc-9`).
//!
//! Uses overlapped Win32 named-pipe I/O exclusively via the existing `windows`
//! crate (zero extra dependencies) and runs on a dedicated background thread so
//! it never blocks stdin reading or the overlay UI thread.
//!
//! Enforces Discord's hard rate limit (max 5 `SET_ACTIVITY` updates per rolling
//! 20 s window) using a lookahead planner over upcoming synced lyric timestamps.

use std::collections::VecDeque;
use std::rc::Rc;
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::core::{HRESULT, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_IO_PENDING, FALSE, GENERIC_READ, GENERIC_WRITE, HANDLE, TRUE, WAIT_EVENT,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, FILE_SHARE_NONE, OPEN_EXISTING,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Pipes::WaitNamedPipeW;
use windows::Win32::System::Threading::{
    CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects, WaitForSingleObject, INFINITE,
};

use crate::json::{self, push_json_str};

const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;

const MAX_IPC_FRAME_LEN: usize = 4 * 1024 * 1024;
const PIPE_IO_TIMEOUT: Duration = Duration::from_secs(5);
const ACK_TIMEOUT: Duration = Duration::from_secs(15);
const STABLE_CONN_DURATION: Duration = Duration::from_secs(10);
const CLEAR_ACK_GRACE: Duration = Duration::from_millis(400);
const ERROR_PIPE_BUSY_CODE: u32 = 231;

// Rate limit: max 5 SET_ACTIVITY updates per rolling 20 s (200 ms safety buffer).
const MAX_CALLS_PER_WINDOW: usize = 5;
const RATE_WINDOW_MS: f64 = 20_200.0;
const RATE_WINDOW: Duration = Duration::from_millis(20_200);

// Lookahead lyric planner constants.
const PLAN_HORIZON_MS: f64 = 30_000.0;
const MAX_STATE_CHARS: usize = 96; // line one ~32 + line two up to ~64; wide cards show line two in full, narrow cards truncate it visually
const MAX_DETAILS_CHARS: usize = 128;
const MAX_IMAGE_URL_BYTES: usize = 256;
const MAX_BUTTON_URL_BYTES: usize = 512;
const MAX_PACK_LINES: usize = 4;
const PLANNER_BEAM: usize = 8;
const PACK_EXTRA_COST: f64 = 60.0;
const MISSED_LINE_PENALTY: f64 = 900.0;
const FRAME_SPEND_COST: f64 = 1.0;
const PACK_SEPARATOR: &str = " · ";

const BACKOFF_SECS: [u64; 5] = [2, 5, 10, 20, 30];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PresenceConfig {
    pub enabled: bool,
    pub spotify: String,
    pub ytmusic: String,
    pub youtube: String,
    pub soundcloud: String,
    pub default_id: String,
}

impl PresenceConfig {
    pub fn resolve_app_id(&self, source: &str) -> Option<&str> {
        if !self.enabled {
            return None;
        }
        let specific = match source {
            "spotify" => self.spotify.as_str(),
            "ytmusic" => self.ytmusic.as_str(),
            "youtube" => self.youtube.as_str(),
            "soundcloud" => self.soundcloud.as_str(),
            _ => "",
        };
        if is_valid_app_id(specific) {
            return Some(specific);
        }
        if is_valid_app_id(&self.default_id) {
            return Some(self.default_id.as_str());
        }
        None
    }
}

fn is_valid_app_id(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

#[derive(Debug, Clone)]
pub struct TimedLyric {
    pub t_ms: i64,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct PresenceUpdate {
    pub source: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover: String,
    pub url: String,
    pub position_ms: i64,
    pub duration_ms: i64,
    pub paused: bool,
    pub lyric: String,
    pub next_lines: Vec<TimedLyric>,
    pub song_key: String,
}

pub enum PresenceCmd {
    Config(PresenceConfig),
    Update(PresenceUpdate),
    Clear,
    Shutdown,
}

/// Owned Win32 manual-reset event shared between command producers and the worker thread.
struct WakeEvent(HANDLE);

unsafe impl Send for WakeEvent {}
unsafe impl Sync for WakeEvent {}

impl WakeEvent {
    fn new() -> Option<Self> {
        unsafe { CreateEventW(None, TRUE, FALSE, PCWSTR::null()).ok().map(Self) }
    }

    fn signal(&self) {
        unsafe {
            let _ = SetEvent(self.0);
        }
    }

    fn reset(&self) {
        unsafe {
            let _ = ResetEvent(self.0);
        }
    }

    fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for WakeEvent {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

/// Thread-safe handle for feeding presence config/updates to the background engine.
#[derive(Clone)]
pub struct PresenceHandle {
    tx: mpsc::Sender<PresenceCmd>,
    wake: Arc<WakeEvent>,
    join: Arc<Mutex<Option<JoinHandle<()>>>>,
}

impl PresenceHandle {
    pub fn spawn() -> Self {
        let (tx, rx) = mpsc::channel();
        let wake = Arc::new(
            WakeEvent::new().expect("CreateEventW failed for presence wake event"),
        );
        let worker_wake = Arc::clone(&wake);
        let handle = thread::Builder::new()
            .name("vireo-discord-rpc".to_string())
            .spawn(move || {
                let mut engine = PresenceEngine::new(rx, worker_wake);
                engine.run();
            })
            .ok();

        Self {
            tx,
            wake,
            join: Arc::new(Mutex::new(handle)),
        }
    }

    pub fn send(&self, cmd: PresenceCmd) {
        let _ = self.tx.send(cmd);
        self.wake.signal();
    }

    pub fn shutdown_and_join(&self) {
        self.send(PresenceCmd::Shutdown);
        if let Ok(mut guard) = self.join.lock() {
            if let Some(jh) = guard.take() {
                let _ = jh.join();
            }
        }
    }
}

// ============================================================================
// Overlapped Win32 Discord IPC Named Pipe Transport
// ============================================================================

struct OverlappedReadBuf {
    ov: OVERLAPPED,
    buf: [u8; 4096],
}

struct IpcPipe {
    handle: HANDLE,
    read_event: HANDLE,
    write_event: HANDLE,
    pending: Box<OverlappedReadBuf>,
    read_in_flight: bool,
    read_acc: Vec<u8>,
}

enum PipePoll {
    Frames(Vec<(u32, Vec<u8>)>),
    Disconnected,
}

impl IpcPipe {
    fn connect(client_id: &str) -> Result<Self, &'static str> {
        let handle = open_discord_pipe().ok_or("pipe not found")?;
        let read_event = unsafe { CreateEventW(None, TRUE, FALSE, PCWSTR::null()) }.map_err(|_| {
            unsafe {
                let _ = CloseHandle(handle);
            }
            "create read event failed"
        })?;
        let write_event =
            unsafe { CreateEventW(None, TRUE, FALSE, PCWSTR::null()) }.map_err(|_| {
                unsafe {
                    let _ = CloseHandle(read_event);
                    let _ = CloseHandle(handle);
                }
                "create write event failed"
            })?;

        let pipe = Self {
            handle,
            read_event,
            write_event,
            pending: Box::new(OverlappedReadBuf {
                ov: OVERLAPPED::default(),
                buf: [0u8; 4096],
            }),
            read_in_flight: false,
            read_acc: Vec::with_capacity(4096),
        };

        // Perform Discord IPC handshake: op 0, {"v":1,"client_id":"..."}
        let hs_json = serialize_handshake(client_id);
        pipe.write_frame(OP_HANDSHAKE, hs_json.as_bytes(), PIPE_IO_TIMEOUT)
            .map_err(|_| "handshake write failed")?;

        let deadline = Instant::now() + PIPE_IO_TIMEOUT;
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err("handshake timed out");
            }
            let (op, body) = pipe
                .read_frame_blocking(rem)
                .map_err(|_| "handshake read failed")?;
            match op {
                OP_PING => {
                    let _ = pipe.write_frame(OP_PONG, &body, PIPE_IO_TIMEOUT);
                }
                OP_CLOSE => return Err("handshake rejected"),
                OP_FRAME => {
                    let text = std::str::from_utf8(&body).map_err(|_| "invalid utf8")?;
                    let val = json::parse(text).map_err(|_| "invalid json")?;
                    let evt = val
                        .as_object()
                        .and_then(|o| o.get("evt"))
                        .and_then(|v| v.as_str());
                    if evt == Some("READY") {
                        break;
                    }
                    return Err("handshake not READY");
                }
                _ => {}
            }
        }

        Ok(pipe)
    }

    fn read_event_handle(&self) -> HANDLE {
        self.read_event
    }

    fn write_frame(&self, op: u32, payload: &[u8], timeout: Duration) -> Result<(), ()> {
        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.extend_from_slice(&op.to_le_bytes());
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(payload);
        self.write_all(&frame, timeout)
    }

    fn write_all(&self, mut data: &[u8], timeout: Duration) -> Result<(), ()> {
        let deadline = Instant::now() + timeout;
        let pending_hr = HRESULT::from_win32(ERROR_IO_PENDING.0);

        while !data.is_empty() {
            let rem_ms = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(u32::MAX as u128) as u32;
            if rem_ms == 0 {
                return Err(());
            }

            unsafe {
                let _ = ResetEvent(self.write_event);
                let mut ov = OVERLAPPED::default();
                ov.hEvent = self.write_event;

                let res = WriteFile(self.handle, Some(data), None, Some(&mut ov));
                let mut written: u32 = 0;

                match res {
                    Ok(()) => {
                        if GetOverlappedResult(self.handle, &ov, &mut written, TRUE).is_err() {
                            return Err(());
                        }
                    }
                    Err(e) if e.code() == pending_hr => {
                        let wait = WaitForSingleObject(self.write_event, rem_ms);
                        if wait == WAIT_OBJECT_0 {
                            if GetOverlappedResult(self.handle, &ov, &mut written, FALSE).is_err() {
                                return Err(());
                            }
                        } else {
                            let _ = CancelIoEx(self.handle, Some(&ov));
                            let mut ignored: u32 = 0;
                            let _ = GetOverlappedResult(self.handle, &ov, &mut ignored, TRUE);
                            return Err(());
                        }
                    }
                    Err(_) => return Err(()),
                }

                if written == 0 {
                    return Err(());
                }
                data = &data[written as usize..];
            }
        }
        Ok(())
    }

    fn read_exact_blocking(&self, buf: &mut [u8], timeout: Duration) -> Result<(), ()> {
        let deadline = Instant::now() + timeout;
        let pending_hr = HRESULT::from_win32(ERROR_IO_PENDING.0);
        let mut offset = 0usize;

        while offset < buf.len() {
            let rem_ms = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(u32::MAX as u128) as u32;
            if rem_ms == 0 {
                return Err(());
            }

            unsafe {
                let _ = ResetEvent(self.read_event);
                let mut ov = OVERLAPPED::default();
                ov.hEvent = self.read_event;

                let res = ReadFile(self.handle, Some(&mut buf[offset..]), None, Some(&mut ov));
                let mut read: u32 = 0;

                match res {
                    Ok(()) => {
                        if GetOverlappedResult(self.handle, &ov, &mut read, TRUE).is_err() {
                            return Err(());
                        }
                    }
                    Err(e) if e.code() == pending_hr => {
                        let wait = WaitForSingleObject(self.read_event, rem_ms);
                        if wait == WAIT_OBJECT_0 {
                            if GetOverlappedResult(self.handle, &ov, &mut read, FALSE).is_err() {
                                return Err(());
                            }
                        } else {
                            let _ = CancelIoEx(self.handle, Some(&ov));
                            let mut ignored: u32 = 0;
                            let _ = GetOverlappedResult(self.handle, &ov, &mut ignored, TRUE);
                            return Err(());
                        }
                    }
                    Err(_) => return Err(()),
                }

                if read == 0 {
                    return Err(());
                }
                offset += read as usize;
            }
        }
        Ok(())
    }

    fn read_frame_blocking(&self, timeout: Duration) -> Result<(u32, Vec<u8>), ()> {
        let deadline = Instant::now() + timeout;
        let mut hdr = [0u8; 8];
        self.read_exact_blocking(&mut hdr, timeout)?;
        let op = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
        let len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
        if len > MAX_IPC_FRAME_LEN {
            return Err(());
        }
        let mut body = vec![0u8; len];
        if len > 0 {
            let rem = deadline.saturating_duration_since(Instant::now());
            self.read_exact_blocking(&mut body, rem)?;
        }
        Ok((op, body))
    }

    /// Starts an overlapped read into `self.pending`. If bytes arrive
    /// synchronously, loops until `ERROR_IO_PENDING` so `read_event` is armed.
    fn arm_read(&mut self) -> Result<(), ()> {
        let pending_hr = HRESULT::from_win32(ERROR_IO_PENDING.0);
        for _ in 0..64 {
            unsafe {
                let _ = ResetEvent(self.read_event);
                self.pending.ov = OVERLAPPED::default();
                self.pending.ov.hEvent = self.read_event;

                let pending_ref = &mut *self.pending;
                let res = ReadFile(
                    self.handle,
                    Some(&mut pending_ref.buf),
                    None,
                    Some(&mut pending_ref.ov),
                );
                match res {
                    Ok(()) => {
                        let mut n: u32 = 0;
                        if GetOverlappedResult(self.handle, &pending_ref.ov, &mut n, TRUE).is_err()
                            || n == 0
                        {
                            self.read_in_flight = false;
                            return Err(());
                        }
                        self.read_acc.extend_from_slice(&pending_ref.buf[..n as usize]);
                        if self.read_acc.len() > MAX_IPC_FRAME_LEN + 8 {
                            self.read_in_flight = false;
                            return Err(());
                        }
                        self.read_in_flight = false;
                    }
                    Err(e) if e.code() == pending_hr => {
                        self.read_in_flight = true;
                        return Ok(());
                    }
                    Err(_) => {
                        self.read_in_flight = false;
                        return Err(());
                    }
                }
            }
        }
        // Reached burst drain cap: signal read_event so the loop drains on next turn.
        self.read_in_flight = false;
        unsafe {
            let _ = SetEvent(self.read_event);
        }
        Ok(())
    }

    /// Extracts all complete IPC frames currently buffered in `self.read_acc`.
    fn drain_buffered_frames(&mut self) -> Result<Vec<(u32, Vec<u8>)>, ()> {
        let mut frames = Vec::new();
        while self.read_acc.len() >= 8 {
            let op = u32::from_le_bytes([
                self.read_acc[0],
                self.read_acc[1],
                self.read_acc[2],
                self.read_acc[3],
            ]);
            let len = u32::from_le_bytes([
                self.read_acc[4],
                self.read_acc[5],
                self.read_acc[6],
                self.read_acc[7],
            ]) as usize;
            if len > MAX_IPC_FRAME_LEN {
                return Err(());
            }
            if self.read_acc.len() < 8 + len {
                break;
            }
            let body = self.read_acc[8..8 + len].to_vec();
            self.read_acc.drain(..8 + len);
            frames.push((op, body));
        }
        Ok(frames)
    }

    /// Harvests completed overlapped read bytes and parses all complete IPC frames.
    fn poll_read_ready(&mut self) -> PipePoll {
        if self.read_in_flight {
            let mut n: u32 = 0;
            let ok = unsafe {
                GetOverlappedResult(self.handle, &self.pending.ov, &mut n, FALSE).is_ok()
            };
            self.read_in_flight = false;
            if !ok || n == 0 {
                return PipePoll::Disconnected;
            }
            self.read_acc
                .extend_from_slice(&self.pending.buf[..n as usize]);
        }

        if self.arm_read().is_err() {
            return PipePoll::Disconnected;
        }

        match self.drain_buffered_frames() {
            Ok(frames) => PipePoll::Frames(frames),
            Err(()) => PipePoll::Disconnected,
        }
    }

    fn send_close_best_effort(&self) {
        let _ = self.write_frame(OP_CLOSE, b"{}", Duration::from_millis(250));
    }
}

impl Drop for IpcPipe {
    fn drop(&mut self) {
        unsafe {
            if self.read_in_flight {
                let _ = CancelIoEx(self.handle, Some(&self.pending.ov));
                let mut ignored: u32 = 0;
                let _ = GetOverlappedResult(self.handle, &self.pending.ov, &mut ignored, TRUE);
                self.read_in_flight = false;
            }
            let _ = CloseHandle(self.handle);
            let _ = CloseHandle(self.read_event);
            let _ = CloseHandle(self.write_event);
        }
    }
}

fn open_discord_pipe() -> Option<HANDLE> {
    let busy_hr = HRESULT::from_win32(ERROR_PIPE_BUSY_CODE);
    for idx in 0..10 {
        let path = format!(r"\\.\pipe\discord-ipc-{idx}");
        let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        for retry in 0..2 {
            let res = unsafe {
                CreateFileW(
                    PCWSTR(wide.as_ptr()),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED,
                    HANDLE::default(),
                )
            };
            match res {
                Ok(h) if !h.is_invalid() => return Some(h),
                Err(e) if e.code() == busy_hr && retry == 0 => unsafe {
                    let _ = WaitNamedPipeW(PCWSTR(wide.as_ptr()), 500);
                },
                _ => break,
            }
        }
    }
    None
}

// ============================================================================
// Activity JSON Serialization & Sanitization
// ============================================================================

fn serialize_handshake(client_id: &str) -> String {
    let mut out = String::with_capacity(48 + client_id.len());
    out.push_str("{\"v\":1,\"client_id\":");
    push_json_str(&mut out, client_id);
    out.push('}');
    out
}

fn sanitize_discord_field(raw: &str, max_chars: usize) -> Option<String> {
    let mut cleaned = String::with_capacity(raw.len().min(max_chars * 4));
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_space = false;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }

    let char_count = trimmed.chars().count();
    let mut out = if char_count > max_chars {
        let mut s: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
        while s.ends_with(' ') {
            s.pop();
        }
        s.push('…');
        s
    } else {
        trimmed.to_string()
    };

    // Discord rejects details/state/large_text shorter than 2 characters.
    if out.chars().count() < 2 {
        out.push('\u{200B}');
    }
    Some(out)
}

fn is_valid_https_url(url: &str, max_bytes: usize) -> bool {
    let trimmed = url.trim();
    trimmed.len() > 8
        && trimmed.len() <= max_bytes
        && trimmed.starts_with("https://")
        && !trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn player_button_label(source: &str) -> &'static str {
    // Owner decision 2026-12-28: "Listen on <player>" button on the card,
    // linking to the track in whichever player is playing.
    match source {
        "spotify" => "Listen on Spotify",
        "ytmusic" => "Listen on YouTube Music",
        "youtube" => "Listen on YouTube",
        "soundcloud" => "Listen on SoundCloud",
        _ => "Listen",
    }
}

fn format_details(title: &str, artist: &str) -> String {
    let t = title.trim();
    let a = artist.trim();
    let combined = if !t.is_empty() && !a.is_empty() {
        format!("{t} — {a}")
    } else if !t.is_empty() {
        t.to_string()
    } else if !a.is_empty() {
        a.to_string()
    } else {
        "Unknown Track".to_string()
    };
    sanitize_discord_field(&combined, MAX_DETAILS_CHARS)
        .unwrap_or_else(|| "Unknown Track".to_string())
}

/// Discord's activity card truncates each text line at roughly 32 characters
/// (card width, not the 128-char field limit). The lyric therefore renders
/// across two lines: `state` plus the `large_text` line under it, split at a
/// word boundary. Owner decision 2026-12-26: title—artist stays the bold
/// first line, lyric takes lines two and three, album line removed.
const LYRIC_LINE_CHARS: usize = 32;

fn split_lyric_lines(text: &str) -> (String, Option<String>) {
    let (line1, line2) = split_lyric_lines_inner(text);
    // Owner decision 2026-12-28: in the wide card each packed lyric line
    // gets its own visual row, so separators inside line two become line
    // breaks. The narrow card truncates line two's first row exactly as
    // before, so its look is unchanged.
    let line2 = line2.map(|s| s.replace(PACK_SEPARATOR, "\n"));
    (line1, line2)
}

fn split_lyric_lines_inner(text: &str) -> (String, Option<String>) {
    // Owner rules 2026-12-27: line one is never truncated; overflow moves
    // to line two, and only line two may truncate. Packed lines split at
    // the pack separator first so a lyric line never straddles both rows.
    let total = text.chars().count();
    if total <= LYRIC_LINE_CHARS {
        return (text.to_string(), None);
    }

    if let Some(sep_idx) = text.find(PACK_SEPARATOR) {
        let first = &text[..sep_idx];
        let rest = &text[sep_idx + PACK_SEPARATOR.len()..];
        if first.chars().count() <= LYRIC_LINE_CHARS {
            let line2 = sanitize_discord_field(rest, MAX_STATE_CHARS)
                .unwrap_or_else(|| rest.to_string());
            return (first.to_string(), Some(line2));
        }
        // First packed line alone overflows: break it within the limit and
        // let its remainder lead line two.
        let (line1, remainder) = break_within_limit(first);
        let line2_raw = format!("{remainder}{PACK_SEPARATOR}{rest}");
        let line2 = sanitize_discord_field(&line2_raw, MAX_STATE_CHARS)
            .unwrap_or(line2_raw);
        return (line1, Some(line2));
    }

    // Single lyric: balanced word-boundary split when it fits two lines,
    // otherwise fill line one and let line two truncate.
    let target = if total <= LYRIC_LINE_CHARS * 2 {
        total / 2
    } else {
        LYRIC_LINE_CHARS
    };
    let mut best: Option<usize> = None; // byte index of the split space
    for (byte_idx, ch) in text.char_indices() {
        if ch != ' ' {
            continue;
        }
        let char_idx = text[..byte_idx].chars().count();
        if char_idx == 0 || char_idx > LYRIC_LINE_CHARS || char_idx + 1 >= total {
            continue;
        }
        match best {
            None => best = Some(byte_idx),
            Some(prev) => {
                let prev_idx = text[..prev].chars().count();
                if char_idx.abs_diff(target) < prev_idx.abs_diff(target) {
                    best = Some(byte_idx);
                }
            }
        }
    }
    match best {
        Some(byte_idx) => {
            let line2_raw = &text[byte_idx + 1..];
            let line2 = sanitize_discord_field(line2_raw, MAX_STATE_CHARS)
                .unwrap_or_else(|| line2_raw.to_string());
            (text[..byte_idx].to_string(), Some(line2))
        }
        // One word longer than a line: break at a hyphen if possible,
        // otherwise hard-wrap at the limit. Line one still never truncates.
        None => {
            let (line1, remainder) = break_within_limit(text);
            let line2 = sanitize_discord_field(&remainder, MAX_STATE_CHARS)
                .unwrap_or(remainder);
            (line1, Some(line2))
        }
    }
}

/// Breaks `text` so the head fits LYRIC_LINE_CHARS: last space or hyphen
/// within the limit, else a hard character wrap. Returns (head, remainder).
fn break_within_limit(text: &str) -> (String, String) {
    let mut best: Option<(usize, char)> = None; // (byte idx, break char)
    for (byte_idx, ch) in text.char_indices() {
        let char_idx = text[..byte_idx].chars().count();
        if char_idx >= LYRIC_LINE_CHARS {
            break;
        }
        if (ch == ' ' || ch == '-') && char_idx > 0 {
            best = Some((byte_idx, ch));
        }
    }
    match best {
        Some((byte_idx, ' ')) => (
            text[..byte_idx].to_string(),
            text[byte_idx + 1..].trim_start().to_string(),
        ),
        Some((byte_idx, _)) => (
            text[..byte_idx + 1].to_string(),
            text[byte_idx + 1..].to_string(),
        ),
        None => {
            let head: String = text.chars().take(LYRIC_LINE_CHARS).collect();
            let remainder: String = text.chars().skip(LYRIC_LINE_CHARS).collect();
            (head, remainder)
        }
    }
}

fn format_state_text(lines: &[String]) -> String {
    // No lyrics (not found / still loading): empty. The card then shows only
    // title and progress bar. Owner decision 2026-12-27; the old fallback
    // repeated the track title as if it were a lyric line.
    let joined = lines
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(PACK_SEPARATOR);
    sanitize_discord_field(&joined, MAX_STATE_CHARS).unwrap_or_default()
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn serialize_set_activity(
    pid: u32,
    nonce: u64,
    track: &ActiveTrack,
    state_text: &str,
    now: Instant,
) -> String {
    let details = format_details(&track.title, &track.artist);
    let pos_ms = track.estimated_pos_ms(now);
    let now_ms = now_epoch_ms();

    // Two-line lyric: state carries line one, large_text the continuation.
    // large_text only renders with a cover image, so without one the full
    // lyric stays in state and truncates as before.
    let cover = track.cover.trim();
    let has_cover = is_valid_https_url(cover, MAX_IMAGE_URL_BYTES);
    let (state_line, lyric_cont) = if has_cover {
        split_lyric_lines(state_text)
    } else {
        (state_text.to_string(), None)
    };

    // Card height follows the lyric line count (owner decision 2026-12-27,
    // reverting the fixed two-line area): no state field when there is no
    // lyric, no large_text when the lyric fits one line.
    let mut out = String::with_capacity(512);
    out.push_str("{\"cmd\":\"SET_ACTIVITY\",\"args\":{\"pid\":");
    out.push_str(&pid.to_string());
    out.push_str(",\"activity\":{\"type\":2,\"status_display_type\":2,\"details\":");
    push_json_str(&mut out, &details);
    if !state_line.is_empty() {
        out.push_str(",\"state\":");
        push_json_str(&mut out, &state_line);
    }

    // Timestamps so Discord renders the live progress bar. Only with a
    // known duration: a start-only timestamp makes Discord render a green
    // elapsed-time counter instead, which showed at every song start
    // while the player had not reported duration yet. Without timestamps
    // the card briefly shows title and cover, then the bar appears on the
    // next update once duration is known.
    if track.duration_ms > 0 {
        let clamped_pos = pos_ms.clamp(0, track.duration_ms);
        let start = now_ms - clamped_pos;
        let end = start + track.duration_ms;
        out.push_str(",\"timestamps\":{\"start\":");
        out.push_str(&start.to_string());
        out.push_str(",\"end\":");
        out.push_str(&end.to_string());
        out.push('}');
    }

    // Assets (only when cover is a valid https URL within Discord's 256-byte limit).
    // large_text is the lyric continuation line, not the album (owner
    // decision 2026-12-26: album line removed, lyric uses both lower lines).
    if has_cover {
        out.push_str(",\"assets\":{\"large_image\":");
        push_json_str(&mut out, cover);
        if let Some(cont) = &lyric_cont {
            out.push_str(",\"large_text\":");
            push_json_str(&mut out, cont);
        }
        out.push('}');
    }

    // Optional button when a valid https track URL is available.
    let url = track.url.trim();
    if is_valid_https_url(url, MAX_BUTTON_URL_BYTES) {
        let label = player_button_label(&track.source);
        out.push_str(",\"buttons\":[{\"label\":");
        push_json_str(&mut out, label);
        out.push_str(",\"url\":");
        push_json_str(&mut out, url);
        out.push_str("}]");
    }

    out.push_str("}},\"nonce\":\"");
    out.push_str(&nonce.to_string());
    out.push_str("\"}");
    out
}

// ============================================================================
// Lookahead Rate-Limited Lyric Scheduler (5 SET_ACTIVITY / rolling 20 s)
// ============================================================================

struct ActiveTrack {
    source: String,
    title: String,
    artist: String,
    album: String,
    cover: String,
    url: String,
    position_ms: i64,
    duration_ms: i64,
    lyric: String,
    next_lines: Vec<TimedLyric>,
    song_key: String,
    received_at: Instant,
}

impl ActiveTrack {
    fn from_update(u: PresenceUpdate, now: Instant) -> Self {
        let mut next_lines = u.next_lines;
        next_lines.sort_by_key(|l| l.t_ms);
        Self {
            source: u.source,
            title: u.title,
            artist: u.artist,
            album: u.album,
            cover: u.cover,
            url: u.url,
            position_ms: u.position_ms.max(0),
            duration_ms: u.duration_ms.max(0),
            lyric: u.lyric,
            next_lines,
            song_key: u.song_key,
            received_at: now,
        }
    }

    fn estimated_pos_ms(&self, now: Instant) -> i64 {
        let elapsed = now.saturating_duration_since(self.received_at).as_millis() as i64;
        let est = self.position_ms.saturating_add(elapsed);
        if self.duration_ms > 0 {
            est.min(self.duration_ms)
        } else {
            est
        }
    }
}

struct LyricSegment {
    start_ms: f64,
    end_ms: f64,
    text: String,
}

struct PlannedSend {
    send_at_song_ms: f64,
    lines: Vec<String>,
}

struct PlanNode {
    prev: Option<Rc<PlanNode>>,
    send_at_ms: f64,
    lines: Vec<String>,
}

#[derive(Clone)]
struct BeamState {
    cost: f64,
    slots: Rc<Vec<f64>>,
    shown: Rc<Vec<u32>>,
    back: Option<Rc<PlanNode>>,
}

type BeamBucket = Vec<(Vec<u32>, Vec<BeamState>)>;

fn filter_future(shown: &[u32], future: &[u32]) -> Vec<u32> {
    shown
        .iter()
        .copied()
        .filter(|id| future.binary_search(id).is_ok())
        .collect()
}

fn slots_dominate(a: &[f64], b: &[f64]) -> bool {
    a.iter().zip(b.iter()).all(|(x, y)| x <= y)
}

fn push_beam(
    layers: &mut [Option<BeamBucket>],
    future_ids: &[Vec<u32>],
    idx: usize,
    cand: BeamState,
) {
    let key = filter_future(&cand.shown, &future_ids[idx]);
    let bucket = layers[idx].get_or_insert_with(Vec::new);
    let Some(pos) = bucket.iter().position(|(k, _)| *k == key) else {
        bucket.push((key, vec![cand]));
        return;
    };

    let list = &mut bucket[pos].1;
    let c = cand.cost;
    let s = &cand.slots;
    if list.iter().any(|o| o.cost <= c && slots_dominate(&o.slots, s)) {
        return;
    }
    list.retain(|o| !(c <= o.cost && slots_dominate(s, &o.slots)));
    list.push(cand);
    if list.len() > PLANNER_BEAM {
        list.sort_by(|a, b| a.cost.total_cmp(&b.cost));
        list.truncate(PLANNER_BEAM);
    }
}

fn build_segments(track: &ActiveTrack, pos_ms: i64) -> Vec<LyricSegment> {
    let horizon_end = pos_ms.saturating_add(PLAN_HORIZON_MS as i64);

    let mut active_text = track.lyric.trim().to_string();
    let mut future: Vec<(i64, String)> = Vec::new();
    for line in &track.next_lines {
        let trimmed = line.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if line.t_ms <= pos_ms {
            active_text = trimmed.to_string();
        } else if line.t_ms < horizon_end {
            if future
                .last()
                .map(|(t, _)| *t == line.t_ms)
                .unwrap_or(false)
            {
                if let Some(last) = future.last_mut() {
                    last.1 = trimmed.to_string();
                }
            } else {
                future.push((line.t_ms, trimmed.to_string()));
            }
        }
    }

    // Empty active_text stays empty (no lyrics / instrumental / intro):
    // the card shows no lyric line. Owner decision 2026-12-27; the old
    // fallback repeated the track title here too.

    let mut segments = Vec::with_capacity(1 + future.len());
    let first_end = future
        .first()
        .map(|(t, _)| *t)
        .unwrap_or_else(|| track.duration_ms.max(pos_ms + 30_000));
    segments.push(LyricSegment {
        start_ms: pos_ms as f64,
        end_ms: first_end.max(pos_ms + 1) as f64,
        text: active_text,
    });

    for i in 0..future.len() {
        let start = future[i].0;
        let end = if i + 1 < future.len() {
            future[i + 1].0
        } else {
            track.duration_ms.max(start + 30_000)
        };
        if end > start {
            segments.push(LyricSegment {
                start_ms: start as f64,
                end_ms: end as f64,
                text: future[i].1.clone(),
            });
        }
    }

    segments
}

/// Plans the next `SET_ACTIVITY` update over the lookahead horizon while strictly
/// respecting the 5 updates / rolling 20 s rate limit.
fn plan_next_send(
    segments: &[LyricSegment],
    history_song_ms: &[f64],
    currently_shown: &[String],
) -> Option<PlannedSend> {
    let n = segments.len();
    if n == 0 {
        return None;
    }

    // Intern segment strings to small integer IDs.
    let mut dict: Vec<&str> = Vec::new();
    let seg_ids: Vec<u32> = segments
        .iter()
        .map(|seg| match dict.iter().position(|x| *x == seg.text) {
            Some(i) => i as u32,
            None => {
                dict.push(seg.text.as_str());
                (dict.len() - 1) as u32
            }
        })
        .collect();
    let seg_lens: Vec<usize> = segments.iter().map(|s| s.text.chars().count()).collect();
    let sep_len = PACK_SEPARATOR.chars().count();

    let mut future_ids: Vec<Vec<u32>> = vec![Vec::new(); n + 1];
    for i in (0..n).rev() {
        let mut f = future_ids[i + 1].clone();
        if let Err(pos) = f.binary_search(&seg_ids[i]) {
            f.insert(pos, seg_ids[i]);
        }
        future_ids[i] = f;
    }

    // Build initial fixed-length rolling slot history (oldest first).
    let mut sorted_hist = history_song_ms.to_vec();
    sorted_hist.sort_by(|a, b| a.total_cmp(b));
    let start_slice = sorted_hist.len().saturating_sub(MAX_CALLS_PER_WINDOW);
    let recent = &sorted_hist[start_slice..];
    let mut init_slots = vec![-1e18_f64; MAX_CALLS_PER_WINDOW - recent.len()];
    init_slots.extend_from_slice(recent);

    let mut init_shown: Vec<u32> = currently_shown
        .iter()
        .filter_map(|s| dict.iter().position(|x| *x == s.as_str()).map(|i| i as u32))
        .collect();
    init_shown.sort_unstable();
    init_shown.dedup();

    let mut layers: Vec<Option<BeamBucket>> = (0..=n).map(|_| None).collect();
    layers[0] = Some(vec![(
        filter_future(&init_shown, &future_ids[0]),
        vec![BeamState {
            cost: 0.0,
            slots: Rc::new(init_slots),
            shown: Rc::new(init_shown),
            back: None,
        }],
    )]);

    for i in 0..n {
        let Some(bucket) = layers[i].take() else {
            continue;
        };
        let seg = &segments[i];
        let seg_id = seg_ids[i];

        for (_, states) in bucket {
            for st in states {
                let already_shown = st.shown.binary_search(&seg_id).is_ok();

                // Option 1: keep current display through segment i.
                let stay_cost = if already_shown {
                    0.0
                } else {
                    (seg.end_ms - seg.start_ms) + MISSED_LINE_PENALTY
                };
                push_beam(
                    &mut layers,
                    &future_ids,
                    i + 1,
                    BeamState {
                        cost: st.cost + stay_cost,
                        ..st.clone()
                    },
                );

                // Option 2: emit a SET_ACTIVITY starting at segment i, packing
                // 1..=MAX_PACK_LINES consecutive lines within 128 chars.
                let earliest_slot = st.slots[0] + RATE_WINDOW_MS;
                let last_sent = st.slots[MAX_CALLS_PER_WINDOW - 1];
                let send_t = seg.start_ms.max(earliest_slot).max(last_sent);

                // Skip if segment i will already be over by the time a slot opens.
                if send_t >= seg.end_ms {
                    continue;
                }

                let mut next_slots_vec = st.slots[1..].to_vec();
                next_slots_vec.push(send_t);
                let next_slots = Rc::new(next_slots_vec);

                let late_cost = if already_shown {
                    0.0
                } else {
                    (send_t - seg.start_ms).max(0.0)
                };

                let mut total_chars = 0usize;
                let mut pack_lines: Vec<String> = Vec::new();
                let mut pack_ids: Vec<u32> = Vec::new();
                let limit_end = n.min(i + MAX_PACK_LINES);

                for j in i..limit_end {
                    let add_len = if j == i {
                        seg_lens[j]
                    } else {
                        sep_len + seg_lens[j]
                    };
                    if j > i && total_chars + add_len > MAX_STATE_CHARS {
                        break;
                    }
                    total_chars += add_len;
                    pack_lines.push(segments[j].text.clone());
                    if let Err(pos) = pack_ids.binary_search(&seg_ids[j]) {
                        pack_ids.insert(pos, seg_ids[j]);
                    }

                    let extra = (j - i) as f64;
                    let pack_cost = PACK_EXTRA_COST * extra * extra;
                    let cost = st.cost + late_cost + FRAME_SPEND_COST + pack_cost;

                    let node = Rc::new(PlanNode {
                        prev: st.back.clone(),
                        send_at_ms: send_t,
                        lines: pack_lines.clone(),
                    });
                    push_beam(
                        &mut layers,
                        &future_ids,
                        j + 1,
                        BeamState {
                            cost,
                            slots: next_slots.clone(),
                            shown: Rc::new(pack_ids.clone()),
                            back: Some(node),
                        },
                    );
                }
            }
        }
    }

    let fin = layers[n].take()?;
    let mut best: Option<&BeamState> = None;
    for (_, states) in &fin {
        for st in states {
            if best.map(|b| st.cost < b.cost).unwrap_or(true) {
                best = Some(st);
            }
        }
    }

    // Walk back-pointers to recover the earliest planned update.
    let mut node = best.and_then(|b| b.back.clone())?;
    while let Some(prev) = &node.prev {
        node = Rc::clone(prev);
    }

    Some(PlannedSend {
        send_at_song_ms: node.send_at_ms,
        lines: node.lines.clone(),
    })
}

// ============================================================================
// Presence Engine State Machine
// ============================================================================

struct RateLedger {
    sent: VecDeque<Instant>,
}

impl RateLedger {
    fn new() -> Self {
        Self {
            sent: VecDeque::with_capacity(MAX_CALLS_PER_WINDOW + 1),
        }
    }

    fn prune(&mut self, now: Instant) {
        while let Some(&front) = self.sent.front() {
            if now.saturating_duration_since(front) >= RATE_WINDOW {
                self.sent.pop_front();
            } else {
                break;
            }
        }
    }

    fn next_slot_at(&mut self, now: Instant) -> Instant {
        self.prune(now);
        if self.sent.len() < MAX_CALLS_PER_WINDOW {
            now
        } else {
            self.sent[0] + RATE_WINDOW
        }
    }

    fn record_send(&mut self, now: Instant) {
        self.prune(now);
        self.sent.push_back(now);
        while self.sent.len() > MAX_CALLS_PER_WINDOW {
            self.sent.pop_front();
        }
    }

    fn as_song_times(&mut self, now: Instant, pos_ms: i64) -> Vec<f64> {
        self.prune(now);
        self.sent
            .iter()
            .map(|&t| {
                let age_ms = now.saturating_duration_since(t).as_secs_f64() * 1000.0;
                (pos_ms as f64) - age_ms
            })
            .collect()
    }
}

struct InFlightAck {
    nonce: u64,
    sent_at: Instant,
}

struct PresenceEngine {
    rx: mpsc::Receiver<PresenceCmd>,
    wake: Arc<WakeEvent>,
    config: PresenceConfig,
    track: Option<ActiveTrack>,

    pipe: Option<IpcPipe>,
    connected_app_id: Option<String>,
    connected_since: Option<Instant>,
    in_flight: Option<InFlightAck>,
    pending_clear_deadline: Option<Instant>,
    nonce: u64,

    ledger: RateLedger,
    shown_song_key: Option<String>,
    shown_lines: Vec<String>,
    force_refresh: bool,

    retry_attempt: usize,
    next_retry_at: Option<Instant>,
}

impl PresenceEngine {
    fn new(rx: mpsc::Receiver<PresenceCmd>, wake: Arc<WakeEvent>) -> Self {
        Self {
            rx,
            wake,
            config: PresenceConfig::default(),
            track: None,
            pipe: None,
            connected_app_id: None,
            connected_since: None,
            in_flight: None,
            pending_clear_deadline: None,
            nonce: 0,
            ledger: RateLedger::new(),
            shown_song_key: None,
            shown_lines: Vec::new(),
            force_refresh: false,
            retry_attempt: 0,
            next_retry_at: None,
        }
    }

    fn run(&mut self) {
        let mut shutdown = false;

        while !shutdown {
            // Reset wake event BEFORE draining channel so no signal is ever lost.
            self.wake.reset();
            loop {
                match self.rx.try_recv() {
                    Ok(PresenceCmd::Shutdown) => {
                        shutdown = true;
                        break;
                    }
                    Ok(cmd) => self.handle_cmd(cmd),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        shutdown = true;
                        break;
                    }
                }
            }
            if shutdown {
                break;
            }

            let now = Instant::now();
            let next_deadline = self.step(now);

            let timeout_ms = match next_deadline {
                Some(dl) => dl
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(u32::MAX as u128 - 1) as u32,
                None => INFINITE,
            };

            let read_ready = self.wait_for_events(timeout_ms);
            if read_ready {
                self.drain_pipe_reads();
            }
        }

        // Shutdown: clear Discord activity cleanly before exiting.
        self.disconnect_pipe(true);
    }

    fn wait_for_events(&self, timeout_ms: u32) -> bool {
        unsafe {
            if let Some(pipe) = &self.pipe {
                let handles = [self.wake.raw(), pipe.read_event_handle()];
                let res = WaitForMultipleObjects(&handles, FALSE, timeout_ms);
                res == WAIT_EVENT(WAIT_OBJECT_0.0 + 1)
            } else {
                let res = WaitForSingleObject(self.wake.raw(), timeout_ms);
                let _ = res == WAIT_TIMEOUT;
                false
            }
        }
    }

    fn handle_cmd(&mut self, cmd: PresenceCmd) {
        let now = Instant::now();
        match cmd {
            PresenceCmd::Config(cfg) => {
                let changed = cfg != self.config;
                self.config = cfg;
                if changed {
                    self.retry_attempt = 0;
                    self.next_retry_at = None;
                    if !self.config.enabled {
                        self.begin_clear(now);
                    } else if self.track.is_some() {
                        self.force_refresh = true;
                    }
                }
            }
            PresenceCmd::Update(upd) => {
                if upd.paused || upd.title.trim().is_empty() {
                    self.track = None;
                    self.begin_clear(now);
                    return;
                }

                let prev_track = self.track.as_ref();
                let same_song = prev_track
                    .map(|p| p.song_key == upd.song_key && p.source == upd.source)
                    .unwrap_or(false);

                let mut needs_refresh = !same_song;
                if let Some(prev) = prev_track {
                    if same_song {
                        let expected_pos = prev.estimated_pos_ms(now);
                        if (upd.position_ms - expected_pos).abs() > 2000
                            || prev.cover != upd.cover
                            || prev.album != upd.album
                            || prev.url != upd.url
                            || (prev.duration_ms - upd.duration_ms).abs() > 2000
                        {
                            needs_refresh = true;
                        }
                    }
                }

                let was_cleared = self.track.is_none();
                self.track = Some(ActiveTrack::from_update(upd, now));
                self.pending_clear_deadline = None;
                if needs_refresh {
                    self.force_refresh = true;
                }
                if was_cleared && self.next_retry_at.is_some() {
                    // Resuming after pause/stop: allow a quicker retry without tight-looping.
                    let soon = now + Duration::from_secs(BACKOFF_SECS[0]);
                    if self.next_retry_at.map(|t| t > soon).unwrap_or(false) {
                        self.next_retry_at = Some(soon);
                    }
                }
            }
            PresenceCmd::Clear => {
                self.track = None;
                self.begin_clear(now);
            }
            PresenceCmd::Shutdown => {}
        }
    }

    fn begin_clear(&mut self, now: Instant) {
        self.shown_song_key = None;
        self.shown_lines.clear();
        self.force_refresh = false;
        if self.pipe.is_some() {
            if self.in_flight.is_none() {
                self.disconnect_pipe(true);
            } else {
                self.pending_clear_deadline = Some(now + CLEAR_ACK_GRACE);
            }
        }
    }

    fn disconnect_pipe(&mut self, graceful_close: bool) {
        if let Some(pipe) = self.pipe.take() {
            if graceful_close {
                pipe.send_close_best_effort();
            }
            drop(pipe);
        }
        self.connected_app_id = None;
        self.connected_since = None;
        self.in_flight = None;
        self.pending_clear_deadline = None;
        self.shown_song_key = None;
        self.shown_lines.clear();
    }

    fn schedule_backoff(&mut self, now: Instant) {
        if let Some(since) = self.connected_since {
            if now.saturating_duration_since(since) >= STABLE_CONN_DURATION {
                self.retry_attempt = 0;
            }
        }
        let secs = BACKOFF_SECS[self.retry_attempt.min(BACKOFF_SECS.len() - 1)];
        self.retry_attempt = self.retry_attempt.saturating_add(1);
        self.next_retry_at = Some(now + Duration::from_secs(secs));
    }

    fn drain_pipe_reads(&mut self) {
        let Some(pipe) = self.pipe.as_mut() else {
            return;
        };
        let poll = pipe.poll_read_ready();
        self.handle_pipe_poll(poll);
    }

    fn handle_pipe_poll(&mut self, poll: PipePoll) {
        match poll {
            PipePoll::Disconnected => {
                let now = Instant::now();
                self.schedule_backoff(now);
                self.disconnect_pipe(false);
            }
            PipePoll::Frames(frames) => {
                let mut should_drop = false;
                for (op, body) in frames {
                    match op {
                        OP_PING => {
                            if let Some(p) = self.pipe.as_ref() {
                                if p.write_frame(OP_PONG, &body, PIPE_IO_TIMEOUT).is_err() {
                                    should_drop = true;
                                    break;
                                }
                            }
                        }
                        OP_CLOSE => {
                            should_drop = true;
                            break;
                        }
                        OP_FRAME => {
                            if let Ok(text) = std::str::from_utf8(&body) {
                                if let Ok(val) = json::parse(text) {
                                    if let Some(obj) = val.as_object() {
                                        if let Some(nonce_val) =
                                            obj.get("nonce").and_then(|v| v.as_str())
                                        {
                                            if let Ok(n) = nonce_val.parse::<u64>() {
                                                if self
                                                    .in_flight
                                                    .as_ref()
                                                    .map(|f| n >= f.nonce)
                                                    .unwrap_or(false)
                                                {
                                                    self.in_flight = None;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                if should_drop {
                    let now = Instant::now();
                    self.schedule_backoff(now);
                    self.disconnect_pipe(false);
                }
            }
        }
    }

    /// Advances connection, clear, ACK timeout, and scheduled activity publishing.
    /// Returns the next monotonic wake deadline, or `None` when completely idle.
    fn step(&mut self, now: Instant) -> Option<Instant> {
        // 1. Check in-flight ACK timeout.
        if let Some(flight) = &self.in_flight {
            let ack_deadline = flight.sent_at + ACK_TIMEOUT;
            if now >= ack_deadline {
                self.schedule_backoff(now);
                self.disconnect_pipe(false);
            }
        }

        // 2. Determine desired Application ID for the active track (if any).
        let target_app_id: Option<String> = self
            .track
            .as_ref()
            .and_then(|t| self.config.resolve_app_id(&t.source))
            .map(|s| s.to_string());

        let Some(desired_app_id) = target_app_id else {
            // Nothing active or presence disabled / no app ID for this source -> clear immediately.
            if self.pipe.is_some() {
                if self.in_flight.is_none() {
                    self.disconnect_pipe(true);
                } else {
                    let dl = *self
                        .pending_clear_deadline
                        .get_or_insert(now + CLEAR_ACK_GRACE);
                    if now >= dl {
                        self.disconnect_pipe(true);
                    } else {
                        return Some(dl);
                    }
                }
            }
            return None;
        };

        // 3. If connected with a DIFFERENT app_id (source switched), close and reconnect immediately.
        if self.pipe.is_some() && self.connected_app_id.as_deref() != Some(desired_app_id.as_str())
        {
            self.disconnect_pipe(true);
            self.retry_attempt = 0;
            self.next_retry_at = None;
        }

        // 4. Connect if disconnected (respecting backoff).
        if self.pipe.is_none() {
            if let Some(retry_at) = self.next_retry_at {
                if now < retry_at {
                    return Some(retry_at);
                }
            }
            match IpcPipe::connect(&desired_app_id) {
                Ok(pipe) => {
                    self.pipe = Some(pipe);
                    self.connected_app_id = Some(desired_app_id);
                    self.connected_since = Some(now);
                    self.in_flight = None;
                    self.next_retry_at = None;
                    self.shown_song_key = None;
                    self.shown_lines.clear();
                    self.force_refresh = true;
                    // Arm persistent async reader now that pipe lives in-place in `self.pipe`.
                    let poll = self.pipe.as_mut().map(|p| p.poll_read_ready());
                    if let Some(p) = poll {
                        self.handle_pipe_poll(p);
                    }
                    if self.pipe.is_none() {
                        return self.next_retry_at;
                    }
                }
                Err(_) => {
                    self.schedule_backoff(now);
                    return self.next_retry_at;
                }
            }
        }

        // 5. Wait for in-flight SET_ACTIVITY reply before issuing another one.
        if let Some(flight) = &self.in_flight {
            return Some(flight.sent_at + ACK_TIMEOUT);
        }

        // 6. Plan next lyric/activity update under the 5 / 20 s rolling budget.
        let track = self.track.as_ref()?;
        let pos_ms = track.estimated_pos_ms(now);
        let segments = build_segments(track, pos_ms);
        let hist_song_ms = self.ledger.as_song_times(now, pos_ms);

        let same_shown_song =
            !self.force_refresh && self.shown_song_key.as_deref() == Some(track.song_key.as_str());
        let effective_shown: &[String] = if same_shown_song {
            &self.shown_lines
        } else {
            &[]
        };

        let Some(planned) = plan_next_send(&segments, &hist_song_ms, effective_shown) else {
            // If a future lyric lies past the 30 s lookahead horizon, wake up when it approaches.
            if let Some(next_far) = track
                .next_lines
                .iter()
                .find(|l| l.t_ms > pos_ms && !l.text.trim().is_empty())
            {
                let wait_ms = (next_far.t_ms - pos_ms).max(1) as u64;
                return Some(now + Duration::from_millis(wait_ms));
            }
            return None;
        };
        let delay_ms = (planned.send_at_song_ms - pos_ms as f64).max(0.0).ceil() as u64;
        let slot_at = self.ledger.next_slot_at(now);
        let target_at = (now + Duration::from_millis(delay_ms)).max(slot_at);

        if target_at > now {
            return Some(target_at);
        }

        // 7. Due now and slot is legally free -> transmit SET_ACTIVITY.
        let state_text = format_state_text(&planned.lines);
        let song_key = track.song_key.clone();
        self.nonce = self.nonce.wrapping_add(1);
        let payload = serialize_set_activity(std::process::id(), self.nonce, track, &state_text, now);

        let write_ok = self
            .pipe
            .as_ref()
            .map(|p| p.write_frame(OP_FRAME, payload.as_bytes(), PIPE_IO_TIMEOUT).is_ok())
            .unwrap_or(false);

        if !write_ok {
            self.schedule_backoff(now);
            self.disconnect_pipe(false);
            return self.next_retry_at;
        }

        self.ledger.record_send(now);
        self.in_flight = Some(InFlightAck {
            nonce: self.nonce,
            sent_at: now,
        });
        self.shown_song_key = Some(song_key);
        self.shown_lines = planned.lines;
        self.force_refresh = false;

        Some(now + ACK_TIMEOUT)
    }
}
