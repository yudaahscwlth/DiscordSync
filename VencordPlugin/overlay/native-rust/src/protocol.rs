//! Chrome Native Messaging binary stdio protocol (4-byte LE length prefix + UTF-8 JSON).
//! Uses raw Win32 `GetStdHandle` + `ReadFile`/`WriteFile` with zero text-mode translation
//! and zero non-protocol output on stdout.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;

use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, WPARAM};
use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_APP};

use crate::json::{self, JsonValue};
use crate::state::IncomingLyric;

pub const WM_APP_LYRIC: u32 = WM_APP + 1;
pub const WM_APP_CLOSE: u32 = WM_APP + 2;

const MAX_MESSAGE_LEN: usize = 1024 * 1024; // 1 MB hard cap per spec §4.2

static STDOUT_LOCK: Mutex<()> = Mutex::new(());
static CLOSED_SENT: AtomicBool = AtomicBool::new(false);

/// Sends `{"type":"ready"}` over Chrome Native Messaging stdout.
pub fn send_ready() {
    send_native_message("{\"type\":\"ready\"}");
}

/// Sends `{"type":"closed"}` at most once per process lifetime.
pub fn send_closed_once() {
    if !CLOSED_SENT.swap(true, Ordering::SeqCst) {
        send_native_message("{\"type\":\"closed\"}");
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

/// Spawns the background stdin reader thread that dispatches messages to `hwnd`.
/// On stdin EOF, read error, invalid length (`<= 0` or `> 1 MB`), or `{"type":"close"}`,
/// posts `WM_APP_CLOSE` so the UI thread exits cleanly.
pub fn spawn_stdin_reader(hwnd: HWND) {
    // Capture HWND as a plain integer because raw pointers are `!Send`.
    let hwnd_raw = hwnd.0 as isize;
    let _ = thread::Builder::new()
        .name("vireo-native-stdin".to_string())
        .spawn(move || {
            let target = HWND(hwnd_raw as *mut core::ffi::c_void);
            run_reader_loop(target);
        });
}

fn run_reader_loop(hwnd: HWND) {
    unsafe {
        let Ok(stdin) = GetStdHandle(STD_INPUT_HANDLE) else {
            let _ = PostMessageW(hwnd, WM_APP_CLOSE, WPARAM(0), LPARAM(0));
            return;
        };
        if stdin.is_invalid() || stdin.0.is_null() {
            let _ = PostMessageW(hwnd, WM_APP_CLOSE, WPARAM(0), LPARAM(0));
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
            if msg_type == "close" {
                let _ = PostMessageW(hwnd, WM_APP_CLOSE, WPARAM(0), LPARAM(0));
                return;
            } else if msg_type == "lyric" {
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
                if PostMessageW(hwnd, WM_APP_LYRIC, WPARAM(0), LPARAM(raw as isize)).is_err() {
                    // Window already gone; reclaim allocation.
                    let _ = Box::from_raw(raw);
                    return;
                }
            }
        }

        // EOF, broken pipe, or invalid frame length -> close overlay cleanly.
        let _ = PostMessageW(hwnd, WM_APP_CLOSE, WPARAM(0), LPARAM(0));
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
