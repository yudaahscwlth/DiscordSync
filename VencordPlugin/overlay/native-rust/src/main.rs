#![windows_subsystem = "windows"]

mod bounds;
mod json;
mod protocol;
mod renderer;
mod state;
mod window;

use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

fn detect_preview_mode() -> bool {
    let mut explicit_preview = false;
    let mut has_chrome_origin = false;

    for arg in std::env::args().skip(1) {
        let lower = arg.to_ascii_lowercase();
        if lower.starts_with("--preview") {
            explicit_preview = true;
        }
        if lower.starts_with("chrome-extension://") {
            has_chrome_origin = true;
        }
    }

    // Launching VireoOverlay.exe directly without a `chrome-extension://` argument opens Preview mode.
    explicit_preview || !has_chrome_origin
}

fn main() {
    let preview_mode = detect_preview_mode();

    unsafe {
        // Opt into Per-Monitor DPI Awareness V2 before creating any window or querying display metrics.
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let com_ok = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();

        let hwnd = match window::WindowApp::create(preview_mode) {
            Ok(h) => h,
            Err(_) => {
                if !preview_mode {
                    protocol::send_closed_once();
                }
                if com_ok {
                    CoUninitialize();
                }
                return;
            }
        };

        if !preview_mode {
            // Start reading stdin and emit `{"type":"ready"}` immediately once HWND exists
            // (< 10 ms even on cold GPU initialization; posted frames wait cleanly in the Win32 queue).
            protocol::spawn_stdin_reader(hwnd);
            protocol::send_ready();
        }

        window::WindowApp::init_renderer_and_show(hwnd);
        window::WindowApp::run_message_loop();

        if !preview_mode {
            protocol::send_closed_once();
        }

        if com_ok {
            CoUninitialize();
        }
    }
}
