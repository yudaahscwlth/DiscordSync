//! Win32 top-most borderless popup window, DWM glass blur, tooltip,
//! 8-way smooth resize, manual drag, hover fade, and event-driven animation timer.

use std::ffi::c_void;
use std::mem::size_of;
use std::time::{Duration, Instant};

use windows::core::{s, w, Result, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE, DWMWA_WINDOW_CORNER_PREFERENCE,
    DWMWCP_DONOTROUND, DWM_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, EndPaint, ScreenToClient, HBRUSH, PAINTSTRUCT,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::UI::Controls::{
    InitCommonControlsEx, ICC_WIN95_CLASSES, INITCOMMONCONTROLSEX, TOOLTIPS_CLASSW, TTF_SUBCLASS,
    TTM_ADDTOOLW, TTM_NEWTOOLRECTW, TTS_ALWAYSTIP, TTS_NOPREFIX, TTTOOLINFOW,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT, VK_ESCAPE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetCursorPos,
    GetMessageW, GetWindowLongPtrW, GetWindowRect, KillTimer, LoadCursorW, PostQuitMessage,
    RegisterClassExW, SendMessageW, SetCursor, SetTimer, SetWindowLongPtrW, SetWindowPos,
    ShowWindow, TranslateMessage, CS_DBLCLKS, CW_USEDEFAULT, GWLP_USERDATA, HCURSOR, HTCLIENT,
    HTTRANSPARENT, HWND_TOPMOST, IDC_ARROW, IDC_HAND, IDC_SIZENESW, IDC_SIZENS, IDC_SIZENWSE,
    IDC_SIZEWE, MSG, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOW,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_CAPTURECHANGED, WM_CLOSE, WM_DESTROY, WM_DPICHANGED,
    WM_ERASEBKGND, WM_KEYDOWN, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE,
    WM_NCDESTROY, WM_NCHITTEST, WM_PAINT, WM_SETCURSOR, WM_SIZE, WM_TIMER, WNDCLASSEXW,
    WS_EX_NOREDIRECTIONBITMAP, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};

use crate::bounds::{
    dip_scale, dip_to_px_rect, load_saved_bounds_dip, primary_monitor_dpi, px_rect_to_dip,
    save_bounds_dip, window_dpi,
};
use crate::protocol::{self, WM_APP_CLOSE, WM_APP_HIDE, WM_APP_LYRIC, WM_APP_SHOW};
use crate::renderer::OverlayRenderer;
use crate::state::{
    IncomingLyric, OverlayState, CLOSE_BTN_MARGIN_DIP, CLOSE_BTN_SIZE_DIP, CORNER_RADIUS_DIP,
    DEFAULT_HEIGHT_DIP, DEFAULT_WIDTH_DIP, MAX_HEIGHT_DIP, MAX_WIDTH_DIP, MIN_HEIGHT_DIP,
    MIN_WIDTH_DIP,
};

const WINDOW_CLASS_NAME: PCWSTR = w!("VireoLyricsOverlayClass");
const WINDOW_TITLE: PCWSTR = w!("Vireo Lyrics");

// WM_MOUSELEAVE (0x02A3) is not exported by the `windows` 0.58 crate
// (only WM_NCMOUSELEAVE, 0x02A2, exists there — a different message that
// TrackMouseEvent(TME_LEAVE) never posts for the client area), so define it
// locally. Posted when the cursor leaves the client area after TrackMouseEvent.
const WM_MOUSELEAVE: u32 = 0x02A3;

const ANIM_TIMER_ID: usize = 1;
const ANIM_TIMER_MS: u32 = 16;
const DRAG_SAVE_DEBOUNCE_MS: u128 = 250;
const CLOSE_TOOLTIP_ID: usize = 1;

const EDGE_HIT_DIP: f32 = 7.0;
const CORNER_HIT_DIP: f32 = 18.0;

// ACCENT_ENABLE_HOSTBACKDROP (5) exposes the live desktop behind this Win32 HWND to
// Windows.UI.Composition's CreateHostBackdropBrush() without painting any rectangular blur
// or shadow of its own — our 18px CompositionGeometricClip controls the exact blurred shape.
const WCA_ACCENT_POLICY: i32 = 19;
const ACCENT_ENABLE_HOSTBACKDROP: i32 = 5;

#[repr(C)]
struct AccentPolicy {
    accent_state: i32,
    accent_flags: i32,
    gradient_color: i32,
    animation_id: i32,
}

#[repr(C)]
struct WindowCompositionAttributeData {
    attribute: i32,
    data: *mut c_void,
    size_of_data: usize,
}

type SetWindowCompositionAttributeFn =
    unsafe extern "system" fn(HWND, *mut WindowCompositionAttributeData) -> i32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResizeEdge {
    Left,
    Right,
    Top,
    Bottom,
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

impl ResizeEdge {
    fn has_left(self) -> bool {
        matches!(
            self,
            ResizeEdge::Left | ResizeEdge::TopLeft | ResizeEdge::BottomLeft
        )
    }
    fn has_right(self) -> bool {
        matches!(
            self,
            ResizeEdge::Right | ResizeEdge::TopRight | ResizeEdge::BottomRight
        )
    }
    fn has_top(self) -> bool {
        matches!(
            self,
            ResizeEdge::Top | ResizeEdge::TopLeft | ResizeEdge::TopRight
        )
    }
    fn has_bottom(self) -> bool {
        matches!(
            self,
            ResizeEdge::Bottom | ResizeEdge::BottomLeft | ResizeEdge::BottomRight
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HitZone {
    Close,
    Resize(ResizeEdge),
    Body,
}

#[derive(Debug, Clone, Copy)]
enum Interaction {
    None,
    ClosePress,
    Drag {
        start_cursor_px: POINT,
        start_rect_px: RECT,
    },
    Resize {
        edge: ResizeEdge,
        start_cursor_px: POINT,
        start_rect_px: RECT,
    },
}

struct Cursors {
    arrow: HCURSOR,
    hand: HCURSOR,
    size_we: HCURSOR,
    size_ns: HCURSOR,
    size_nwse: HCURSOR,
    size_nesw: HCURSOR,
}

impl Cursors {
    unsafe fn load() -> Self {
        Self {
            arrow: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hand: LoadCursorW(None, IDC_HAND).unwrap_or_default(),
            size_we: LoadCursorW(None, IDC_SIZEWE).unwrap_or_default(),
            size_ns: LoadCursorW(None, IDC_SIZENS).unwrap_or_default(),
            size_nwse: LoadCursorW(None, IDC_SIZENWSE).unwrap_or_default(),
            size_nesw: LoadCursorW(None, IDC_SIZENESW).unwrap_or_default(),
        }
    }

    fn for_hit_zone(&self, zone: HitZone) -> HCURSOR {
        match zone {
            HitZone::Close => self.hand,
            HitZone::Body => self.arrow,
            HitZone::Resize(edge) => match edge {
                ResizeEdge::Left | ResizeEdge::Right => self.size_we,
                ResizeEdge::Top | ResizeEdge::Bottom => self.size_ns,
                ResizeEdge::TopLeft | ResizeEdge::BottomRight => self.size_nwse,
                ResizeEdge::TopRight | ResizeEdge::BottomLeft => self.size_nesw,
            },
        }
    }
}

pub struct WindowApp {
    hwnd: HWND,
    tooltip_hwnd: Option<HWND>,
    _tooltip_text: Vec<u16>,
    preview_mode: bool,
    state: OverlayState,
    renderer: Option<OverlayRenderer>,
    dpi: u32,
    client_w_px: u32,
    client_h_px: u32,
    cursors: Cursors,
    interaction: Interaction,
    tracking_mouse: bool,
    timer_running: bool,
    visible: bool,
    last_bounds_save: Option<Instant>,
    bounds_saved_on_close: bool,
}

impl WindowApp {
    /// Creates the top-most Win32 popup window and attaches `WindowApp` state.
    /// Does not yet initialize Direct3D/Direct2D or show the window so native mode
    /// can emit `{"type":"ready"}` in < 10 ms before GPU setup completes.
    pub fn create(preview_mode: bool) -> Result<HWND> {
        unsafe {
            let icc = INITCOMMONCONTROLSEX {
                dwSize: size_of::<INITCOMMONCONTROLSEX>() as u32,
                dwICC: ICC_WIN95_CLASSES,
            };
            let _ = InitCommonControlsEx(&icc);

            let hmod = GetModuleHandleW(None)?;
            let hinst = HINSTANCE(hmod.0);
            let cursors = Cursors::load();

            let wc = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                style: CS_DBLCLKS,
                lpfnWndProc: Some(wnd_proc),
                hInstance: hinst,
                hCursor: cursors.arrow,
                hbrBackground: HBRUSH::default(),
                lpszClassName: WINDOW_CLASS_NAME,
                ..Default::default()
            };
            let atom = RegisterClassExW(&wc);
            if atom == 0 {
                // Class may already be registered; ignore ERROR_CLASS_ALREADY_EXISTS.
                let err = windows::core::Error::from_win32();
                if err.code().0 != (0x8007_0582_u32 as i32) {
                    return Err(err);
                }
            }

            let saved_dip = load_saved_bounds_dip();
            let initial_dpi = primary_monitor_dpi();
            let initial_px = dip_to_px_rect(saved_dip, initial_dpi);

            let ex_style = WINDOW_EX_STYLE(
                WS_EX_TOPMOST.0 | WS_EX_TOOLWINDOW.0 | WS_EX_NOREDIRECTIONBITMAP.0,
            );
            let hwnd = CreateWindowExW(
                ex_style,
                WINDOW_CLASS_NAME,
                WINDOW_TITLE,
                WS_POPUP,
                initial_px.left,
                initial_px.top,
                initial_px.width,
                initial_px.height,
                None,
                None,
                hinst,
                None,
            )?;

            // Reconcile physical size if created on a monitor with a different DPI than primary.
            let actual_dpi = window_dpi(hwnd);
            if actual_dpi != initial_dpi {
                let adj = dip_to_px_rect(saved_dip, actual_dpi);
                let _ = SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    adj.left,
                    adj.top,
                    adj.width,
                    adj.height,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                );
            }

            let mut client_rc = RECT::default();
            let _ = GetClientRect(hwnd, &mut client_rc);
            let cw = (client_rc.right - client_rc.left).max(1) as u32;
            let ch = (client_rc.bottom - client_rc.top).max(1) as u32;

            apply_dwm_attributes(hwnd);
            enable_host_backdrop(hwnd);

            let state = OverlayState::new(preview_mode);

            let mut tooltip_text: Vec<u16> = "Unpin lyrics (Esc)\0".encode_utf16().collect();
            let tooltip_hwnd = create_close_tooltip(
                hwnd,
                hinst,
                close_btn_rect_px(cw, actual_dpi),
                &mut tooltip_text,
            );

            let app = Box::new(WindowApp {
                hwnd,
                tooltip_hwnd,
                _tooltip_text: tooltip_text,
                preview_mode,
                state,
                renderer: None,
                dpi: actual_dpi,
                client_w_px: cw,
                client_h_px: ch,
                cursors,
                interaction: Interaction::None,
                tracking_mouse: false,
                timer_running: false,
                visible: false,
                last_bounds_save: None,
                bounds_saved_on_close: false,
            });

            let app_ptr = Box::into_raw(app);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, app_ptr as isize);

            Ok(hwnd)
        }
    }

    /// Initializes the D3D11/Direct2D/DirectComposition renderer, renders the first frame,
    /// displays the window, and re-applies pure blur-behind (matching WPF `Loaded`).
    pub fn init_renderer_and_show(hwnd: HWND) {
        unsafe {
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowApp;
            if ptr.is_null() {
                return;
            }
            let app = &mut *ptr;
            app.renderer = OverlayRenderer::new(
                app.hwnd,
                app.client_w_px,
                app.client_h_px,
                app.dpi,
            )
            .ok();
            app.visible = true;
            app.render();

            let _ = ShowWindow(app.hwnd, SW_SHOW);
            enable_host_backdrop(app.hwnd);
        }
    }

    pub fn run_message_loop() {
        unsafe {
            let mut msg = MSG::default();
            loop {
                let res = GetMessageW(&mut msg, None, 0, 0);
                if res.0 <= 0 {
                    break;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    fn width_dip(&self) -> f32 {
        (self.client_w_px as f32) / (dip_scale(self.dpi) as f32)
    }

    fn height_dip(&self) -> f32 {
        (self.client_h_px as f32) / (dip_scale(self.dpi) as f32)
    }

    fn is_inside_rounded_card_px(&self, x_px: i32, y_px: i32) -> bool {
        let scale = dip_scale(self.dpi) as f32;
        let x = (x_px as f32) / scale;
        let y = (y_px as f32) / scale;
        let w = self.width_dip();
        let h = self.height_dip();
        if x < 0.0 || y < 0.0 || x > w || y > h {
            return false;
        }
        let r = CORNER_RADIUS_DIP.min(w * 0.5).min(h * 0.5);
        let dx = if x < r {
            r - x
        } else if x > w - r {
            x - (w - r)
        } else {
            0.0
        };
        let dy = if y < r {
            r - y
        } else if y > h - r {
            y - (h - r)
        } else {
            0.0
        };
        dx * dx + dy * dy <= r * r
    }

    fn hit_test_client_px(&self, x_px: i32, y_px: i32) -> HitZone {
        let scale = dip_scale(self.dpi) as f32;
        let x = (x_px as f32) / scale;
        let y = (y_px as f32) / scale;
        let w = self.width_dip();
        let h = self.height_dip();

        // Priority 1: Close button (22x22 top-right, sits above resize handles in z-order).
        let btn_right = w - CLOSE_BTN_MARGIN_DIP;
        let btn_left = btn_right - CLOSE_BTN_SIZE_DIP;
        let btn_top = CLOSE_BTN_MARGIN_DIP;
        let btn_bottom = btn_top + CLOSE_BTN_SIZE_DIP;
        if x >= btn_left && x <= btn_right && y >= btn_top && y <= btn_bottom {
            return HitZone::Close;
        }

        // Priority 2: 4 Corners (12x12 DIP).
        let near_left_c = x < CORNER_HIT_DIP;
        let near_right_c = x >= w - CORNER_HIT_DIP;
        let near_top_c = y < CORNER_HIT_DIP;
        let near_bottom_c = y >= h - CORNER_HIT_DIP;

        if near_left_c && near_top_c {
            return HitZone::Resize(ResizeEdge::TopLeft);
        }
        if near_right_c && near_top_c {
            return HitZone::Resize(ResizeEdge::TopRight);
        }
        if near_left_c && near_bottom_c {
            return HitZone::Resize(ResizeEdge::BottomLeft);
        }
        if near_right_c && near_bottom_c {
            return HitZone::Resize(ResizeEdge::BottomRight);
        }

        // Priority 3: 4 Edges (7 DIP).
        if x < EDGE_HIT_DIP {
            return HitZone::Resize(ResizeEdge::Left);
        }
        if x >= w - EDGE_HIT_DIP {
            return HitZone::Resize(ResizeEdge::Right);
        }
        if y < EDGE_HIT_DIP {
            return HitZone::Resize(ResizeEdge::Top);
        }
        if y >= h - EDGE_HIT_DIP {
            return HitZone::Resize(ResizeEdge::Bottom);
        }

        // Priority 4: Body drag area.
        HitZone::Body
    }

    fn render(&mut self) {
        if let Some(renderer) = &mut self.renderer {
            renderer.render(&self.state);
        }
    }

    fn sync_animation_timer(&mut self) {
        unsafe {
            let need = self.state.is_animating();
            if need && !self.timer_running {
                if SetTimer(self.hwnd, ANIM_TIMER_ID, ANIM_TIMER_MS, None) != 0 {
                    self.timer_running = true;
                }
            } else if !need && self.timer_running {
                let _ = KillTimer(self.hwnd, ANIM_TIMER_ID);
                self.timer_running = false;
            }
        }
    }

    fn update_tooltip_rect(&self) {
        let Some(tip) = self.tooltip_hwnd else {
            return;
        };
        unsafe {
            let ti = TTTOOLINFOW {
                cbSize: size_of::<TTTOOLINFOW>() as u32,
                hwnd: self.hwnd,
                uId: CLOSE_TOOLTIP_ID,
                rect: close_btn_rect_px(self.client_w_px, self.dpi),
                ..Default::default()
            };
            SendMessageW(
                tip,
                TTM_NEWTOOLRECTW,
                WPARAM(0),
                LPARAM(&ti as *const TTTOOLINFOW as isize),
            );
        }
    }

    fn save_current_bounds(&mut self, force: bool) {
        let now = Instant::now();
        if !force {
            if let Some(last) = self.last_bounds_save {
                if now.saturating_duration_since(last).as_millis() < DRAG_SAVE_DEBOUNCE_MS {
                    return;
                }
            }
        }
        self.last_bounds_save = Some(now);

        unsafe {
            let mut rc = RECT::default();
            if GetWindowRect(self.hwnd, &mut rc).is_ok() {
                let dip = px_rect_to_dip(rc, self.dpi);
                save_bounds_dip(dip);
            }
        }
    }

    fn reset_default_size(&mut self) {
        unsafe {
            let scale = dip_scale(self.dpi);
            let new_w = (DEFAULT_WIDTH_DIP * scale).round() as i32;
            let new_h = (DEFAULT_HEIGHT_DIP * scale).round() as i32;
            let _ = SetWindowPos(
                self.hwnd,
                HWND_TOPMOST,
                0,
                0,
                new_w,
                new_h,
                SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOZORDER,
            );
        }
        self.save_current_bounds(true);
    }

    fn hide_window(&mut self) {
        self.visible = false;
        self.save_current_bounds(true);
        self.interaction = Interaction::None;
        self.tracking_mouse = false;
        unsafe {
            let _ = ReleaseCapture();
            if self.timer_running {
                let _ = KillTimer(self.hwnd, ANIM_TIMER_ID);
                self.timer_running = false;
            }
            let _ = ShowWindow(self.hwnd, SW_HIDE);
        }
        let now = Instant::now();
        self.state.set_hovered(false, now);
        self.state.tick(now + Duration::from_secs(1));
    }

    fn show_window(&mut self) {
        self.visible = true;
        self.bounds_saved_on_close = false;
        self.render();
        unsafe {
            let _ = ShowWindow(self.hwnd, SW_SHOW);
            enable_host_backdrop(self.hwnd);
        }
        self.sync_animation_timer();
    }

    fn destroy_window(&mut self) {
        self.visible = false;
        if !self.bounds_saved_on_close {
            self.bounds_saved_on_close = true;
            self.save_current_bounds(true);
        }
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }

    fn request_close(&mut self) {
        if !self.preview_mode && protocol::is_presence_active() {
            self.hide_window();
            protocol::notify_overlay_hidden();
            return;
        }
        self.destroy_window();
    }

    fn handle_message(&mut self, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        unsafe {
            match msg {
                WM_ERASEBKGND => LRESULT(1),

                WM_NCHITTEST => {
                    let mut pt = POINT {
                        x: (lparam.0 & 0xFFFF) as i16 as i32,
                        y: ((lparam.0 >> 16) & 0xFFFF) as i16 as i32,
                    };
                    if ScreenToClient(self.hwnd, &mut pt).as_bool()
                        && !self.is_inside_rounded_card_px(pt.x, pt.y)
                    {
                        return LRESULT(HTTRANSPARENT as isize);
                    }
                    LRESULT(HTCLIENT as isize)
                }

                WM_PAINT => {
                    let mut ps = PAINTSTRUCT::default();
                    let _ = BeginPaint(self.hwnd, &mut ps);
                    self.render();
                    let _ = EndPaint(self.hwnd, &ps);
                    LRESULT(0)
                }

                WM_SIZE => {
                    let w = (lparam.0 & 0xFFFF) as u32;
                    let h = ((lparam.0 >> 16) & 0xFFFF) as u32;
                    if w > 0 && h > 0 {
                        self.client_w_px = w;
                        self.client_h_px = h;
                        self.dpi = window_dpi(self.hwnd);
                        if let Some(renderer) = &mut self.renderer {
                            renderer.resize(w, h, self.dpi);
                        }
                        self.update_tooltip_rect();
                        self.render();
                    }
                    LRESULT(0)
                }

                WM_DPICHANGED => {
                    let new_dpi = (wparam.0 & 0xFFFF) as u32;
                    if new_dpi >= 48 {
                        self.dpi = new_dpi;
                    }
                    let suggested = *(lparam.0 as *const RECT);
                    let w = (suggested.right - suggested.left).max(1);
                    let h = (suggested.bottom - suggested.top).max(1);
                    let _ = SetWindowPos(
                        self.hwnd,
                        HWND_TOPMOST,
                        suggested.left,
                        suggested.top,
                        w,
                        h,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );

                    // Re-anchor drag origin so dragging across mixed-DPI monitors never jumps.
                    if let Interaction::Drag { .. } = self.interaction {
                        let mut cur = POINT::default();
                        let mut rc = RECT::default();
                        if GetCursorPos(&mut cur).is_ok() && GetWindowRect(self.hwnd, &mut rc).is_ok()
                        {
                            self.interaction = Interaction::Drag {
                                start_cursor_px: cur,
                                start_rect_px: rc,
                            };
                        }
                    }

                    self.client_w_px = w as u32;
                    self.client_h_px = h as u32;
                    if let Some(renderer) = &mut self.renderer {
                        renderer.resize(self.client_w_px, self.client_h_px, self.dpi);
                    }
                    self.update_tooltip_rect();
                    self.render();
                    LRESULT(0)
                }

                WM_SETCURSOR => {
                    let hit_code = (lparam.0 & 0xFFFF) as u32;
                    if hit_code == HTCLIENT {
                        let cursor = match self.interaction {
                            Interaction::Resize { edge, .. } => {
                                self.cursors.for_hit_zone(HitZone::Resize(edge))
                            }
                            Interaction::ClosePress => self.cursors.hand,
                            Interaction::Drag { .. } => self.cursors.arrow,
                            Interaction::None => {
                                let mut pt = POINT::default();
                                if GetCursorPos(&mut pt).is_ok()
                                    && ScreenToClient(self.hwnd, &mut pt).as_bool()
                                {
                                    let zone = self.hit_test_client_px(pt.x, pt.y);
                                    self.cursors.for_hit_zone(zone)
                                } else {
                                    self.cursors.arrow
                                }
                            }
                        };
                        SetCursor(cursor);
                        return LRESULT(1);
                    }
                    DefWindowProcW(self.hwnd, msg, wparam, lparam)
                }

                WM_MOUSEMOVE => {
                    if !self.tracking_mouse {
                        let mut tme = TRACKMOUSEEVENT {
                            cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                            dwFlags: TME_LEAVE,
                            hwndTrack: self.hwnd,
                            dwHoverTime: 0,
                        };
                        if TrackMouseEvent(&mut tme).is_ok() {
                            self.tracking_mouse = true;
                        }
                    }

                    let now = Instant::now();
                    if self.state.set_hovered(true, now) {
                        self.sync_animation_timer();
                        self.render();
                    }

                    match self.interaction {
                        Interaction::Drag {
                            start_cursor_px,
                            start_rect_px,
                        } => {
                            let mut cur = POINT::default();
                            if GetCursorPos(&mut cur).is_ok() {
                                let dx = cur.x - start_cursor_px.x;
                                let dy = cur.y - start_cursor_px.y;
                                let _ = SetWindowPos(
                                    self.hwnd,
                                    HWND_TOPMOST,
                                    start_rect_px.left + dx,
                                    start_rect_px.top + dy,
                                    0,
                                    0,
                                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
                                );
                                self.save_current_bounds(false);
                            }
                        }
                        Interaction::Resize {
                            edge,
                            start_cursor_px,
                            start_rect_px,
                        } => {
                            let mut cur = POINT::default();
                            if GetCursorPos(&mut cur).is_ok() {
                                let scale = dip_scale(self.dpi);
                                let dx_dip = (cur.x - start_cursor_px.x) as f64 / scale;
                                let dy_dip = (cur.y - start_cursor_px.y) as f64 / scale;

                                let start_w_dip =
                                    (start_rect_px.right - start_rect_px.left) as f64 / scale;
                                let start_h_dip =
                                    (start_rect_px.bottom - start_rect_px.top) as f64 / scale;

                                let mut new_left_px = start_rect_px.left;
                                let mut new_top_px = start_rect_px.top;
                                let mut new_w_px = start_rect_px.right - start_rect_px.left;
                                let mut new_h_px = start_rect_px.bottom - start_rect_px.top;

                                if edge.has_right() {
                                    let w_dip =
                                        (start_w_dip + dx_dip).clamp(MIN_WIDTH_DIP, MAX_WIDTH_DIP);
                                    new_w_px = (w_dip * scale).round() as i32;
                                }
                                if edge.has_bottom() {
                                    let h_dip = (start_h_dip + dy_dip)
                                        .clamp(MIN_HEIGHT_DIP, MAX_HEIGHT_DIP);
                                    new_h_px = (h_dip * scale).round() as i32;
                                }
                                if edge.has_left() {
                                    let w_dip =
                                        (start_w_dip - dx_dip).clamp(MIN_WIDTH_DIP, MAX_WIDTH_DIP);
                                    let clamped_w_px = (w_dip * scale).round() as i32;
                                    new_left_px = start_rect_px.right - clamped_w_px;
                                    new_w_px = clamped_w_px;
                                }
                                if edge.has_top() {
                                    let h_dip = (start_h_dip - dy_dip)
                                        .clamp(MIN_HEIGHT_DIP, MAX_HEIGHT_DIP);
                                    let clamped_h_px = (h_dip * scale).round() as i32;
                                    new_top_px = start_rect_px.bottom - clamped_h_px;
                                    new_h_px = clamped_h_px;
                                }

                                let _ = SetWindowPos(
                                    self.hwnd,
                                    HWND_TOPMOST,
                                    new_left_px,
                                    new_top_px,
                                    new_w_px.max(1),
                                    new_h_px.max(1),
                                    SWP_NOACTIVATE | SWP_NOZORDER,
                                );
                            }
                        }
                        Interaction::None | Interaction::ClosePress => {}
                    }
                    LRESULT(0)
                }

                WM_MOUSELEAVE => {
                    self.tracking_mouse = false;
                    if matches!(self.interaction, Interaction::None) {
                        if self.state.set_hovered(false, Instant::now()) {
                            self.sync_animation_timer();
                            self.render();
                        }
                    }
                    LRESULT(0)
                }

                WM_LBUTTONDOWN => {
                    let x = (lparam.0 & 0xFFFF) as i16 as i32;
                    let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
                    let zone = self.hit_test_client_px(x, y);

                    let mut cur = POINT::default();
                    let mut rc = RECT::default();
                    let _ = GetCursorPos(&mut cur);
                    let _ = GetWindowRect(self.hwnd, &mut rc);

                    match zone {
                        HitZone::Close => {
                            self.interaction = Interaction::ClosePress;
                            SetCapture(self.hwnd);
                        }
                        HitZone::Resize(edge) => {
                            self.interaction = Interaction::Resize {
                                edge,
                                start_cursor_px: cur,
                                start_rect_px: rc,
                            };
                            SetCapture(self.hwnd);
                            SetCursor(self.cursors.for_hit_zone(zone));
                        }
                        HitZone::Body => {
                            self.interaction = Interaction::Drag {
                                start_cursor_px: cur,
                                start_rect_px: rc,
                            };
                            SetCapture(self.hwnd);
                        }
                    }
                    LRESULT(0)
                }

                WM_LBUTTONDBLCLK => {
                    let x = (lparam.0 & 0xFFFF) as i16 as i32;
                    let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
                    if self.hit_test_client_px(x, y) == HitZone::Body {
                        self.interaction = Interaction::None;
                        let _ = ReleaseCapture();
                        self.reset_default_size();
                    }
                    LRESULT(0)
                }

                WM_LBUTTONUP => {
                    let prev = self.interaction;
                    self.interaction = Interaction::None;
                    let _ = ReleaseCapture();

                    match prev {
                        Interaction::ClosePress => {
                            let x = (lparam.0 & 0xFFFF) as i16 as i32;
                            let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
                            if self.hit_test_client_px(x, y) == HitZone::Close {
                                self.request_close();
                                return LRESULT(0);
                            }
                        }
                        Interaction::Drag { .. } | Interaction::Resize { .. } => {
                            self.save_current_bounds(true);
                        }
                        Interaction::None => {}
                    }

                    // If cursor left the window during capture, trigger close-button fade-out now.
                    let mut cur = POINT::default();
                    let mut rc = RECT::default();
                    if GetCursorPos(&mut cur).is_ok() && GetWindowRect(self.hwnd, &mut rc).is_ok() {
                        let inside = cur.x >= rc.left
                            && cur.x < rc.right
                            && cur.y >= rc.top
                            && cur.y < rc.bottom;
                        if !inside && self.state.set_hovered(false, Instant::now()) {
                            self.sync_animation_timer();
                            self.render();
                        }
                    }
                    LRESULT(0)
                }

                WM_CAPTURECHANGED => {
                    let prev = self.interaction;
                    self.interaction = Interaction::None;
                    if matches!(prev, Interaction::Drag { .. } | Interaction::Resize { .. }) {
                        self.save_current_bounds(true);
                    }
                    LRESULT(0)
                }

                WM_KEYDOWN => {
                    if wparam.0 == VK_ESCAPE.0 as usize {
                        self.request_close();
                        return LRESULT(0);
                    }
                    DefWindowProcW(self.hwnd, msg, wparam, lparam)
                }

                WM_TIMER => {
                    if wparam.0 == ANIM_TIMER_ID {
                        if self.state.tick(Instant::now()) {
                            self.render();
                        }
                        self.sync_animation_timer();
                        return LRESULT(0);
                    }
                    DefWindowProcW(self.hwnd, msg, wparam, lparam)
                }

                WM_APP_LYRIC => {
                    let raw = lparam.0 as *mut IncomingLyric;
                    if !raw.is_null() {
                        let incoming = *Box::from_raw(raw);
                        if self.visible {
                            self.state.apply_lyric(
                                incoming,
                                true,
                                self.height_dip(),
                                Instant::now(),
                            );
                            self.sync_animation_timer();
                            self.render();
                        } else {
                            self.state.apply_lyric(
                                incoming,
                                false,
                                self.height_dip(),
                                Instant::now(),
                            );
                        }
                    }
                    LRESULT(0)
                }

                WM_APP_SHOW => {
                    self.show_window();
                    LRESULT(0)
                }

                WM_APP_HIDE => {
                    self.hide_window();
                    LRESULT(0)
                }

                WM_APP_CLOSE => {
                    self.destroy_window();
                    LRESULT(0)
                }

                WM_CLOSE => {
                    self.request_close();
                    LRESULT(0)
                }

                WM_DESTROY => {
                    if self.timer_running {
                        let _ = KillTimer(self.hwnd, ANIM_TIMER_ID);
                        self.timer_running = false;
                    }
                    if !self.bounds_saved_on_close {
                        self.bounds_saved_on_close = true;
                        self.save_current_bounds(true);
                    }
                    if let Some(tip) = self.tooltip_hwnd.take() {
                        let _ = DestroyWindow(tip);
                    }
                    if self.preview_mode {
                        PostQuitMessage(0);
                    } else {
                        protocol::notify_overlay_destroyed();
                    }
                    LRESULT(0)
                }

                _ => DefWindowProcW(self.hwnd, msg, wparam, lparam),
            }
        }
    }
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowApp;

    if msg == WM_NCDESTROY {
        if !ptr.is_null() {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            drop(Box::from_raw(ptr));
        }
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }

    if ptr.is_null() {
        // Reclaim any queued lyric payload if the window is already being torn down.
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

fn close_btn_rect_px(client_w_px: u32, dpi: u32) -> RECT {
    let scale = dip_scale(dpi);
    let w_dip = (client_w_px as f64) / scale;
    let right_dip = w_dip - CLOSE_BTN_MARGIN_DIP as f64;
    let left_dip = right_dip - CLOSE_BTN_SIZE_DIP as f64;
    let top_dip = CLOSE_BTN_MARGIN_DIP as f64;
    let bottom_dip = top_dip + CLOSE_BTN_SIZE_DIP as f64;
    RECT {
        left: (left_dip * scale).floor() as i32,
        top: (top_dip * scale).floor() as i32,
        right: (right_dip * scale).ceil() as i32,
        bottom: (bottom_dip * scale).ceil() as i32,
    }
}

unsafe fn create_close_tooltip(
    parent: HWND,
    hinst: HINSTANCE,
    rect: RECT,
    text_utf16: &mut [u16],
) -> Option<HWND> {
    let style = WINDOW_STYLE(WS_POPUP.0 | TTS_ALWAYSTIP | TTS_NOPREFIX);
    let tip = CreateWindowExW(
        WS_EX_TOPMOST,
        TOOLTIPS_CLASSW,
        PCWSTR::null(),
        style,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        parent,
        None,
        hinst,
        None,
    )
    .ok()?;

    let ti = TTTOOLINFOW {
        cbSize: size_of::<TTTOOLINFOW>() as u32,
        uFlags: TTF_SUBCLASS,
        hwnd: parent,
        uId: CLOSE_TOOLTIP_ID,
        rect,
        hinst,
        lpszText: PWSTR(text_utf16.as_mut_ptr()),
        ..Default::default()
    };

    SendMessageW(
        tip,
        TTM_ADDTOOLW,
        WPARAM(0),
        LPARAM(&ti as *const TTTOOLINFOW as isize),
    );
    Some(tip)
}

unsafe fn apply_dwm_attributes(hwnd: HWND) {
    // Disable Win11's built-in 8px corner rounding & frame border so our 18px
    // Windows.UI.Composition geometric clip defines the exact shape with zero corner shadow.
    let corner: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND;
    let _ = DwmSetWindowAttribute(
        hwnd,
        DWMWA_WINDOW_CORNER_PREFERENCE,
        &corner as *const DWM_WINDOW_CORNER_PREFERENCE as *const c_void,
        size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
    );

    let no_border: u32 = DWMWA_COLOR_NONE;
    let _ = DwmSetWindowAttribute(
        hwnd,
        DWMWA_BORDER_COLOR,
        &no_border as *const u32 as *const c_void,
        size_of::<u32>() as u32,
    );
}

unsafe fn enable_host_backdrop(hwnd: HWND) {
    let Ok(user32) = GetModuleHandleW(w!("user32.dll")) else {
        return;
    };
    let Some(proc_addr) = GetProcAddress(user32, s!("SetWindowCompositionAttribute")) else {
        return;
    };
    let set_wca: SetWindowCompositionAttributeFn = core::mem::transmute(proc_addr);

    let mut accent = AccentPolicy {
        accent_state: ACCENT_ENABLE_HOSTBACKDROP,
        accent_flags: 0,
        gradient_color: 0,
        animation_id: 0,
    };
    let mut data = WindowCompositionAttributeData {
        attribute: WCA_ACCENT_POLICY,
        data: &mut accent as *mut AccentPolicy as *mut c_void,
        size_of_data: size_of::<AccentPolicy>(),
    };
    let _ = set_wca(hwnd, &mut data);
}
