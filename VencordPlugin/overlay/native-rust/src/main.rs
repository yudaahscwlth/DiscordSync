#![windows_subsystem = "windows"]

mod bounds;
mod discord_rpc;
mod json;
mod protocol;
mod renderer;
mod state;
mod window;

use std::mem::size_of;

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::HBRUSH;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_SINGLETHREADED};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetWindowLongPtrW, KillTimer, PostMessageW,
    PostQuitMessage, RegisterClassExW, SetTimer, SetWindowLongPtrW, GWLP_USERDATA, HWND_MESSAGE,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_NCDESTROY, WM_TIMER, WNDCLASSEXW,
};

use crate::protocol::{
    WM_APP_CLOSE, WM_APP_HELLO, WM_APP_HIDE, WM_APP_LYRIC, WM_APP_OVERLAY_CLOSE,
    WM_APP_OVERLAY_DESTROYED, WM_APP_OVERLAY_HIDDEN, WM_APP_OVERLAY_OPEN, WM_APP_PRESENCE_ACTIVE,
    WM_APP_SHOW, WM_APP_SHUTDOWN,
};
use crate::state::IncomingLyric;

const CTRL_CLASS_NAME: PCWSTR = w!("VireoHostControllerClass");
const HELLO_TIMEOUT_TIMER_ID: usize = 100;
const HELLO_TIMEOUT_MS: u32 = 300;

struct HostController {
    hwnd: HWND,
    overlay_hwnd: Option<HWND>,
    overlay_visible: bool,
    hello_received: bool,
    hello_timer_active: bool,
    presence_active: bool,
    shutting_down: bool,
    last_lyric: Option<IncomingLyric>,
}

impl HostController {
    fn create() -> windows::core::Result<HWND> {
        unsafe {
            let hmod = GetModuleHandleW(None)?;
            let hinst = HINSTANCE(hmod.0);

            let wc = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(ctrl_wnd_proc),
                hInstance: hinst,
                hbrBackground: HBRUSH::default(),
                lpszClassName: CTRL_CLASS_NAME,
                ..Default::default()
            };
            let atom = RegisterClassExW(&wc);
            if atom == 0 {
                let err = windows::core::Error::from_win32();
                if err.code().0 != (0x8007_0582_u32 as i32) {
                    return Err(err);
                }
            }

            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                CTRL_CLASS_NAME,
                PCWSTR::null(),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                hinst,
                None,
            )?;

            let timer_ok = SetTimer(hwnd, HELLO_TIMEOUT_TIMER_ID, HELLO_TIMEOUT_MS, None) != 0;
            let ctrl = Box::new(HostController {
                hwnd,
                overlay_hwnd: None,
                overlay_visible: false,
                hello_received: false,
                hello_timer_active: timer_ok,
                presence_active: false,
                shutting_down: false,
                last_lyric: None,
            });
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, Box::into_raw(ctrl) as isize);
            Ok(hwnd)
        }
    }

    fn cancel_hello_timer(&mut self) {
        if self.hello_timer_active {
            unsafe {
                let _ = KillTimer(self.hwnd, HELLO_TIMEOUT_TIMER_ID);
            }
            self.hello_timer_active = false;
        }
    }

    fn forward_lyric_to_overlay(&self, ov: HWND, lyric: IncomingLyric) {
        unsafe {
            let raw = Box::into_raw(Box::new(lyric));
            if PostMessageW(ov, WM_APP_LYRIC, WPARAM(0), LPARAM(raw as isize)).is_err() {
                let _ = Box::from_raw(raw);
            }
        }
    }

    fn ensure_overlay_shown(&mut self) {
        if self.shutting_down {
            return;
        }
        self.cancel_hello_timer();
        protocol::reset_closed_flag();

        if let Some(ov) = self.overlay_hwnd {
            if !self.overlay_visible {
                self.overlay_visible = true;
                unsafe {
                    let _ = PostMessageW(ov, WM_APP_SHOW, WPARAM(0), LPARAM(0));
                }
            }
            return;
        }

        if let Ok(ov) = window::WindowApp::create(false) {
            window::WindowApp::init_renderer_and_show(ov);
            self.overlay_hwnd = Some(ov);
            self.overlay_visible = true;
            if let Some(lyric) = self.last_lyric.clone() {
                self.forward_lyric_to_overlay(ov, lyric);
            }
        }
    }

    fn hide_overlay(&mut self) {
        if let Some(ov) = self.overlay_hwnd {
            if self.overlay_visible {
                self.overlay_visible = false;
                unsafe {
                    let _ = PostMessageW(ov, WM_APP_HIDE, WPARAM(0), LPARAM(0));
                }
                protocol::send_closed_once();
            }
        }
    }

    fn begin_shutdown(&mut self, send_closed: bool) {
        if self.shutting_down {
            return;
        }
        self.shutting_down = true;
        self.cancel_hello_timer();
        if send_closed {
            protocol::send_closed_once();
        }
        if let Some(ov) = self.overlay_hwnd {
            let posted = unsafe { PostMessageW(ov, WM_APP_CLOSE, WPARAM(0), LPARAM(0)).is_ok() };
            if !posted {
                self.overlay_hwnd = None;
                unsafe {
                    PostQuitMessage(0);
                }
            }
        } else {
            unsafe {
                PostQuitMessage(0);
            }
        }
    }

    fn handle_message(&mut self, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        unsafe {
            match msg {
                WM_TIMER if wparam.0 == HELLO_TIMEOUT_TIMER_ID => {
                    self.cancel_hello_timer();
                    if !self.hello_received && !self.shutting_down {
                        // Backward compatibility: older extensions do not send `hello`.
                        self.hello_received = true;
                        self.ensure_overlay_shown();
                    }
                    LRESULT(0)
                }

                WM_APP_HELLO => {
                    self.hello_received = true;
                    self.cancel_hello_timer();
                    let want_overlay = wparam.0 != 0;
                    self.presence_active = lparam.0 != 0;
                    if want_overlay {
                        self.ensure_overlay_shown();
                    }
                    LRESULT(0)
                }

                WM_APP_OVERLAY_OPEN => {
                    self.hello_received = true;
                    self.cancel_hello_timer();
                    self.ensure_overlay_shown();
                    LRESULT(0)
                }

                WM_APP_OVERLAY_CLOSE => {
                    self.hello_received = true;
                    self.cancel_hello_timer();
                    if self.presence_active {
                        self.hide_overlay();
                    } else {
                        self.begin_shutdown(true);
                    }
                    LRESULT(0)
                }

                WM_APP_PRESENCE_ACTIVE => {
                    self.presence_active = wparam.0 != 0;
                    LRESULT(0)
                }

                WM_APP_LYRIC => {
                    let raw = lparam.0 as *mut IncomingLyric;
                    if !raw.is_null() {
                        let incoming = *Box::from_raw(raw);
                        self.last_lyric = Some(incoming.clone());
                        if !self.hello_received && !self.shutting_down {
                            // Old extension sent a lyric directly without `hello`: show overlay at once.
                            self.hello_received = true;
                            self.ensure_overlay_shown();
                        } else if let Some(ov) = self.overlay_hwnd {
                            self.forward_lyric_to_overlay(ov, incoming);
                        }
                    }
                    LRESULT(0)
                }

                WM_APP_OVERLAY_HIDDEN => {
                    self.overlay_visible = false;
                    protocol::send_closed_once();
                    if !self.presence_active {
                        self.begin_shutdown(false);
                    }
                    LRESULT(0)
                }

                WM_APP_OVERLAY_DESTROYED => {
                    self.overlay_hwnd = None;
                    self.overlay_visible = false;
                    if self.shutting_down || !self.presence_active {
                        if !self.shutting_down {
                            protocol::send_closed_once();
                        }
                        PostQuitMessage(0);
                    } else {
                        protocol::send_closed_once();
                    }
                    LRESULT(0)
                }

                WM_APP_CLOSE => {
                    if self.presence_active {
                        self.hide_overlay();
                    } else {
                        self.begin_shutdown(true);
                    }
                    LRESULT(0)
                }

                WM_APP_SHUTDOWN => {
                    self.begin_shutdown(false);
                    LRESULT(0)
                }

                _ => DefWindowProcW(self.hwnd, msg, wparam, lparam),
            }
        }
    }
}

unsafe extern "system" fn ctrl_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut HostController;

    if msg == WM_NCDESTROY {
        if !ptr.is_null() {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            drop(Box::from_raw(ptr));
        }
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }

    if ptr.is_null() {
        if msg == WM_APP_LYRIC {
            let raw = lparam.0 as *mut IncomingLyric;
            if !raw.is_null() {
                drop(Box::from_raw(raw));
            }
            return LRESULT(0);
        }
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }

    (*ptr).handle_message(msg, wparam, lparam)
}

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
        let ro_ok = RoInitialize(RO_INIT_SINGLETHREADED).is_ok();

        if preview_mode {
            if let Ok(hwnd) = window::WindowApp::create(true) {
                window::WindowApp::init_renderer_and_show(hwnd);
                window::WindowApp::run_message_loop();
            }
            if ro_ok {
                RoUninitialize();
            }
            return;
        }

        let ctrl_hwnd = match HostController::create() {
            Ok(h) => h,
            Err(_) => {
                protocol::send_closed_once();
                if ro_ok {
                    RoUninitialize();
                }
                return;
            }
        };

        protocol::set_controller_hwnd(ctrl_hwnd);
        let presence = discord_rpc::PresenceHandle::spawn();

        // Start reading stdin and emit `{"type":"ready"}` immediately (< 10 ms) before any GPU init.
        protocol::spawn_stdin_reader(ctrl_hwnd, presence.clone());
        protocol::send_ready();

        window::WindowApp::run_message_loop();

        let _ = DestroyWindow(ctrl_hwnd);
        protocol::set_controller_hwnd(HWND::default());
        presence.shutdown_and_join();

        if ro_ok {
            RoUninitialize();
        }
    }
}
