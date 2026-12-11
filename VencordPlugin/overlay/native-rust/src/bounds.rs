//! Window bounds persistence (`%LOCALAPPDATA%\VireoOverlay\bounds.json`) and DPI conversion.
//! Compatible 1:1 with the C# WPF `SavedBounds` format (`{"Left":..,"Top":..,"Width":..,"Height":..}`).

use std::ffi::c_void;
use std::path::PathBuf;

use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::UI::HiDpi::{
    GetDpiForMonitor, GetDpiForSystem, GetDpiForWindow, MDT_EFFECTIVE_DPI,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SystemParametersInfoW, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SPI_GETWORKAREA, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
};

use crate::json;
use crate::state::{
    DEFAULT_HEIGHT_DIP, DEFAULT_WIDTH_DIP, MAX_HEIGHT_DIP, MAX_WIDTH_DIP, MIN_HEIGHT_DIP,
    MIN_WIDTH_DIP,
};

#[derive(Debug, Clone, Copy)]
pub struct WindowBoundsDip {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct WindowRectPx {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

pub fn bounds_file_path() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(base).join("VireoOverlay").join("bounds.json"))
}

/// Primary monitor DPI (used for virtual-screen / work-area DIP conversions matching WPF `SystemParameters`).
pub fn primary_monitor_dpi() -> u32 {
    unsafe {
        let hmon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        if !hmon.is_invalid() {
            let mut dpi_x: u32 = 96;
            let mut dpi_y: u32 = 96;
            if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
                && dpi_x >= 48
            {
                return dpi_x;
            }
        }
        let sys_dpi = GetDpiForSystem();
        if sys_dpi >= 48 {
            sys_dpi
        } else {
            96
        }
    }
}

pub fn window_dpi(hwnd: HWND) -> u32 {
    unsafe {
        let dpi = GetDpiForWindow(hwnd);
        if dpi >= 48 {
            dpi
        } else {
            primary_monitor_dpi()
        }
    }
}

pub fn dip_scale(dpi: u32) -> f64 {
    (dpi.max(48) as f64) / 96.0
}

pub fn default_bounds_dip() -> WindowBoundsDip {
    let scale = dip_scale(primary_monitor_dpi());
    let mut work_area = RECT::default();
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            Some(&mut work_area as *mut RECT as *mut c_void),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
        .is_ok()
    };

    let (work_right_dip, work_bottom_dip) = if ok && work_area.right > work_area.left {
        (
            work_area.right as f64 / scale,
            work_area.bottom as f64 / scale,
        )
    } else {
        (1920.0, 1040.0)
    };

    WindowBoundsDip {
        width: DEFAULT_WIDTH_DIP,
        height: DEFAULT_HEIGHT_DIP,
        left: (work_right_dip - DEFAULT_WIDTH_DIP - 28.0).max(24.0),
        top: (work_bottom_dip - DEFAULT_HEIGHT_DIP - 28.0).max(24.0),
    }
}

pub fn load_saved_bounds_dip() -> WindowBoundsDip {
    let mut result = default_bounds_dip();

    let Some(path) = bounds_file_path() else {
        return result;
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return result;
    };
    let Ok(val) = json::parse(&raw) else {
        return result;
    };
    let Some(obj) = val.as_object() else {
        return result;
    };

    let version = obj
        .get("Version")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);

    // Migrate legacy v1 bounds (old 420x152 size) once to the new floating-panel-matched
    // default size (420x172), while preserving the user's saved Left/Top position.
    if version >= 2.0 {
        if let Some(w) = obj.get("Width").and_then(|v| v.as_f64()) {
            if (MIN_WIDTH_DIP..=MAX_WIDTH_DIP).contains(&w) {
                result.width = w;
            }
        }
        if let Some(h) = obj.get("Height").and_then(|v| v.as_f64()) {
            if (MIN_HEIGHT_DIP..=MAX_HEIGHT_DIP).contains(&h) {
                result.height = h;
            }
        }
    }

    if let (Some(left), Some(top)) = (
        obj.get("Left").and_then(|v| v.as_f64()),
        obj.get("Top").and_then(|v| v.as_f64()),
    ) {
        let scale = dip_scale(primary_monitor_dpi());
        let (vleft, vtop, vwidth, vheight) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN) as f64 / scale,
                GetSystemMetrics(SM_YVIRTUALSCREEN) as f64 / scale,
                GetSystemMetrics(SM_CXVIRTUALSCREEN) as f64 / scale,
                GetSystemMetrics(SM_CYVIRTUALSCREEN) as f64 / scale,
            )
        };
        let vright = vleft + vwidth;
        let vbottom = vtop + vheight;

        if vwidth > 0.0
            && vheight > 0.0
            && left >= vleft - result.width + 60.0
            && left <= vright - 60.0
            && top >= vtop
            && top <= vbottom - 40.0
        {
            result.left = left;
            result.top = top;
        }
    }

    result
}

pub fn save_bounds_dip(bounds: WindowBoundsDip) {
    if !bounds.left.is_finite()
        || !bounds.top.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
        || bounds.width <= 0.0
        || bounds.height <= 0.0
    {
        return;
    }

    let Some(path) = bounds_file_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json::format_bounds_json(bounds.left, bounds.top, bounds.width, bounds.height);
    let _ = std::fs::write(path, payload.as_bytes());
}

/// Converts logical DIP bounds (origin/size) to physical screen pixels using the given DPI.
pub fn dip_to_px_rect(bounds: WindowBoundsDip, dpi: u32) -> WindowRectPx {
    let scale = dip_scale(dpi);
    WindowRectPx {
        left: (bounds.left * scale).round() as i32,
        top: (bounds.top * scale).round() as i32,
        width: (bounds.width * scale).round().max(1.0) as i32,
        height: (bounds.height * scale).round().max(1.0) as i32,
    }
}

/// Converts a physical Win32 window RECT into logical DIP bounds using the window's DPI.
pub fn px_rect_to_dip(rect: RECT, dpi: u32) -> WindowBoundsDip {
    let scale = dip_scale(dpi);
    WindowBoundsDip {
        left: rect.left as f64 / scale,
        top: rect.top as f64 / scale,
        width: (rect.right - rect.left).max(0) as f64 / scale,
        height: (rect.bottom - rect.top).max(0) as f64 / scale,
    }
}
