//! Chrome Native Messaging binary stdio protocol (4-byte LE length prefix + UTF-8 JSON).
//! Uses raw Win32 `GetStdHandle` + `ReadFile`/`WriteFile` with zero text-mode translation
//! and zero non-protocol output on stdout.

use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::Mutex;
use std::thread;

use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, WPARAM};
use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_APP};

use crate::discord_rpc::{PresenceCmd, PresenceConfig, PresenceHandle, PresenceUpdate, TimedLyric};
use crate::json::{self, JsonValue};
use crate::state::IncomingLyric;

pub const WM_APP_LYRIC: u32 = WM_APP + 1;
pub const WM_APP_CLOSE: u32 = WM_APP + 2;
pub const WM_APP_HELLO: u32 = WM_APP + 3;
pub const WM_APP_OVERLAY_OPEN: u32 = WM_APP + 4;
pub const WM_APP_OVERLAY_CLOSE: u32 = WM_APP + 5;
pub const WM_APP_PRESENCE_ACTIVE: u32 = WM_APP + 6;
pub const WM_APP_SHUTDOWN: u32 = WM_APP + 7;
pub const WM_APP_OVERLAY_HIDDEN: u32 = WM_APP + 8;
pub const WM_APP_OVERLAY_DESTROYED: u32 = WM_APP + 9;
pub const WM_APP_SHOW: u32 = WM_APP + 10;
pub const WM_APP_HIDE: u32 = WM_APP + 11;

const MAX_MESSAGE_LEN: usize = 1024 * 1024; // 1 MB hard cap per spec §4.2

static STDOUT_LOCK: Mutex<()> = Mutex::new(());
static CLOSED_SENT: AtomicBool = AtomicBool::new(false);
static CONTROLLER_HWND: AtomicIsize = AtomicIsize::new(0);
static PRESENCE_ACTIVE: AtomicBool = AtomicBool::new(false);

pub fn set_controller_hwnd(hwnd: HWND) {
    CONTROLLER_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
}

pub fn is_presence_active() -> bool {
    PRESENCE_ACTIVE.load(Ordering::SeqCst)
}

pub fn set_presence_active(active: bool) {
    PRESENCE_ACTIVE.store(active, Ordering::SeqCst);
}

/// Resets the one-shot `closed` guard when the overlay window opens/re-opens
/// in a long-lived headless host session.
pub fn reset_closed_flag() {
    CLOSED_SENT.store(false, Ordering::SeqCst);
}

/// Sends `{"type":"ready"}` over Chrome Native Messaging stdout.
pub fn send_ready() {
    send_native_message("{\"type\":\"ready\"}");
}

/// Sends `{"type":"closed"}` at most once per overlay open session.
pub fn send_closed_once() {
    if !CLOSED_SENT.swap(true, Ordering::SeqCst) {
        send_native_message("{\"type\":\"closed\"}");
    }
}

/// Notifies the controller window that the overlay was hidden by user close while presence stays alive.
pub fn notify_overlay_hidden() {
    let raw = CONTROLLER_HWND.load(Ordering::SeqCst);
    if raw != 0 {
        unsafe {
            let _ = PostMessageW(
                HWND(raw as *mut core::ffi::c_void),
                WM_APP_OVERLAY_HIDDEN,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }
}

/// Notifies the controller window that the overlay HWND has been destroyed.
pub fn notify_overlay_destroyed() {
    let raw = CONTROLLER_HWND.load(Ordering::SeqCst);
    if raw != 0 {
        unsafe {
            let _ = PostMessageW(
                HWND(raw as *mut core::ffi::c_void),
                WM_APP_OVERLAY_DESTROYED,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }
}

/// Writes a single native messaging frame: `[u32 LE length][UTF-8 bytes]`.
fn send_native_message(payload: &str) {
    let bytes = payload.as_bytes();
    let len_bytes = (bytes.len() as u32).to_le_bytes();

    let _guard = match STDOUT_LOCK.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };

    unsafe {
        let Ok(stdout) = GetStdHandle(STD_OUTPUT_HANDLE) else {
            return;
        };
        if stdout.is_invalid() || stdout.0.is_null() {
            return;
        }
        if !write_all_handle(stdout, &len_bytes) {
            return;
        }
        let _ = write_all_handle(stdout, bytes);
    }
}

unsafe fn write_all_handle(handle: HANDLE, mut data: &[u8]) -> bool {
    while !data.is_empty() {
        let mut written: u32 = 0;
        if WriteFile(handle, Some(data), Some(&mut written), None).is_err() || written == 0 {
            return false;
        }
        data = &data[written as usize..];
    }
    true
}

unsafe fn read_exact_handle(handle: HANDLE, buf: &mut [u8]) -> bool {
    let mut offset = 0usize;
    while offset < buf.len() {
        let mut read: u32 = 0;
        let res = ReadFile(handle, Some(&mut buf[offset..]), Some(&mut read), None);
        if res.is_err() || read == 0 {
            return false;
        }
        offset += read as usize;
    }
    true
}

/// Spawns the background stdin reader thread that dispatches overlay messages
/// to `ctrl_hwnd` and presence messages to `presence`.
/// On stdin EOF, read error, or invalid length (`<= 0` or `> 1 MB`),
/// shuts down presence and posts `WM_APP_SHUTDOWN` so the process exits cleanly.
pub fn spawn_stdin_reader(ctrl_hwnd: HWND, presence: PresenceHandle) {
    // Capture HWND as a plain integer because raw pointers are `!Send`.
    let hwnd_raw = ctrl_hwnd.0 as isize;
    let _ = thread::Builder::new()
        .name("vireo-native-stdin".to_string())
        .spawn(move || {
            let target = HWND(hwnd_raw as *mut core::ffi::c_void);
            run_reader_loop(target, presence);
        });
}

fn run_reader_loop(ctrl_hwnd: HWND, presence: PresenceHandle) {
    unsafe {
        let Ok(stdin) = GetStdHandle(STD_INPUT_HANDLE) else {
            presence.send(PresenceCmd::Shutdown);
            let _ = PostMessageW(ctrl_hwnd, WM_APP_SHUTDOWN, WPARAM(0), LPARAM(0));
            return;
        };
        if stdin.is_invalid() || stdin.0.is_null() {
            presence.send(PresenceCmd::Shutdown);
            let _ = PostMessageW(ctrl_hwnd, WM_APP_SHUTDOWN, WPARAM(0), LPARAM(0));
            return;
        }

        let mut len_buf = [0u8; 4];
        loop {
            if !read_exact_handle(stdin, &mut len_buf) {
                break;
            }
            let msg_len = i32::from_le_bytes(len_buf);
            if msg_len <= 0 || (msg_len as usize) > MAX_MESSAGE_LEN {
                break;
            }

            let mut msg_buf = vec![0u8; msg_len as usize];
            if !read_exact_handle(stdin, &mut msg_buf) {
                break;
            }

            let Ok(text) = String::from_utf8(msg_buf) else {
                continue;
            };
            let Ok(value) = json::parse(&text) else {
                continue;
            };
            let Some(obj) = value.as_object() else {
                continue;
            };

            let msg_type = obj.get("type").and_then(json_to_string).unwrap_or_default();
            match msg_type.as_str() {
                "hello" => {
                    let overlay = obj.get("overlay").map(json_to_bool).unwrap_or(false);
                    let want_presence = obj.get("presence").map(json_to_bool).unwrap_or(false);
                    set_presence_active(want_presence);
                    let _ = PostMessageW(
                        ctrl_hwnd,
                        WM_APP_HELLO,
                        WPARAM(overlay as usize),
                        LPARAM(want_presence as isize),
                    );
                }
                "overlay_open" => {
                    let _ = PostMessageW(ctrl_hwnd, WM_APP_OVERLAY_OPEN, WPARAM(0), LPARAM(0));
                }
                "overlay_close" => {
                    let _ = PostMessageW(ctrl_hwnd, WM_APP_OVERLAY_CLOSE, WPARAM(0), LPARAM(0));
                }
                "close" => {
                    let _ = PostMessageW(ctrl_hwnd, WM_APP_CLOSE, WPARAM(0), LPARAM(0));
                }
                "lyric" => {
                    let lyric = IncomingLyric {
                        prev: obj.get("prev").and_then(json_to_string).unwrap_or_default(),
                        active: obj
                            .get("active")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        trans: obj
                            .get("trans")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        next: obj.get("next").and_then(json_to_string).unwrap_or_default(),
                        paused: obj.get("paused").map(json_to_bool).unwrap_or(false),
                        muted: obj.get("muted").map(json_to_bool).unwrap_or(false),
                    };

                    let raw = Box::into_raw(Box::new(lyric));
                    if PostMessageW(ctrl_hwnd, WM_APP_LYRIC, WPARAM(0), LPARAM(raw as isize))
                        .is_err()
                    {
                        // Controller already gone; reclaim allocation.
                        let _ = Box::from_raw(raw);
                        break;
                    }
                }
                "presence_config" => {
                    let enabled = obj.get("enabled").map(json_to_bool).unwrap_or(false);
                    let app_ids = obj.get("appIds").and_then(|v| v.as_object());
                    let get_id = |k: &str| -> String {
                        app_ids
                            .and_then(|m| m.get(k))
                            .and_then(json_to_string)
                            .unwrap_or_default()
                            .trim()
                            .to_string()
                    };
                    let cfg = PresenceConfig {
                        enabled,
                        spotify: get_id("spotify"),
                        ytmusic: get_id("ytmusic"),
                        youtube: get_id("youtube"),
                        soundcloud: get_id("soundcloud"),
                        default_id: get_id("default"),
                    };
                    set_presence_active(cfg.enabled);
                    let _ = PostMessageW(
                        ctrl_hwnd,
                        WM_APP_PRESENCE_ACTIVE,
                        WPARAM(cfg.enabled as usize),
                        LPARAM(0),
                    );
                    presence.send(PresenceCmd::Config(cfg));
                }
                "presence" => {
                    let mut next_lines = Vec::new();
                    if let Some(arr) = obj.get("nextLines").and_then(|v| v.as_array()) {
                        for item in arr {
                            let Some(lo) = item.as_object() else {
                                continue;
                            };
                            let Some(t_ms) = lo.get("tMs").and_then(json_to_i64) else {
                                continue;
                            };
                            let line_text =
                                lo.get("text").and_then(json_to_string).unwrap_or_default();
                            if !line_text.trim().is_empty() {
                                next_lines.push(TimedLyric {
                                    t_ms,
                                    text: line_text,
                                });
                            }
                        }
                    }

                    let upd = PresenceUpdate {
                        source: obj
                            .get("source")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        title: obj
                            .get("title")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        artist: obj
                            .get("artist")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        album: obj
                            .get("album")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        cover: obj
                            .get("cover")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        url: obj.get("url").and_then(json_to_string).unwrap_or_default(),
                        position_ms: obj.get("positionMs").and_then(json_to_i64).unwrap_or(0),
                        duration_ms: obj.get("durationMs").and_then(json_to_i64).unwrap_or(0),
                        paused: obj.get("paused").map(json_to_bool).unwrap_or(false),
                        lyric: obj
                            .get("lyric")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                        next_lines,
                        song_key: obj
                            .get("songKey")
                            .and_then(json_to_string)
                            .unwrap_or_default(),
                    };
                    presence.send(PresenceCmd::Update(upd));
                }
                "presence_clear" => {
                    presence.send(PresenceCmd::Clear);
                }
                _ => {
                    // Unknown message types are ignored cleanly.
                }
            }
        }

        // EOF, broken pipe, or invalid frame length -> clear presence and exit cleanly.
        presence.send(PresenceCmd::Shutdown);
        let _ = PostMessageW(ctrl_hwnd, WM_APP_SHUTDOWN, WPARAM(0), LPARAM(0));
    }
}

fn json_to_string(v: &JsonValue) -> Option<String> {
    match v {
        JsonValue::String(s) => Some(s.clone()),
        JsonValue::Number(n) => Some(n.to_string()),
        JsonValue::Bool(b) => Some(b.to_string()),
        JsonValue::Null | JsonValue::Array(_) | JsonValue::Object(_) => None,
    }
}

fn json_to_bool(v: &JsonValue) -> bool {
    match v {
        JsonValue::Bool(b) => *b,
        JsonValue::String(s) => s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn json_to_i64(v: &JsonValue) -> Option<i64> {
    v.as_f64().map(|n| n.round() as i64)
}
