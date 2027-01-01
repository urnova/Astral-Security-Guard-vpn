// Gestion de l'état de l'Overlay HUD natif (contrôlé sur le thread UI tao/wry).

use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};

static HUD_VISIBLE: AtomicBool = AtomicBool::new(false);
static HUD_IGNORE_MOUSE: AtomicBool = AtomicBool::new(false);

pub fn is_visible() -> bool {
    HUD_VISIBLE.load(Ordering::SeqCst)
}

pub fn set_visible(v: bool) {
    HUD_VISIBLE.store(v, Ordering::SeqCst);
}

pub fn set_ignore_mouse(v: bool) {
    HUD_IGNORE_MOUSE.store(v, Ordering::SeqCst);
}

pub fn is_ignore_mouse() -> bool {
    HUD_IGNORE_MOUSE.load(Ordering::SeqCst)
}

pub fn status_json() -> Value {
    let vis = is_visible();
    json!({
        "success": true,
        "active": vis,
        "visible": vis,
        "enabled": vis,
        "ignoreMouseEvents": is_ignore_mouse()
    })
}

pub fn apply_overlay_exstyle(hwnd_raw: *mut std::ffi::c_void, click_through: bool) {
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GWL_EXSTYLE, GetWindowLongW, SetWindowLongW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
        };
        let hwnd = HWND(hwnd_raw);
        let mut ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        ex |= WS_EX_TOPMOST.0 | WS_EX_TOOLWINDOW.0 | WS_EX_LAYERED.0 | WS_EX_NOACTIVATE.0;
        if click_through {
            ex |= WS_EX_TRANSPARENT.0;
        } else {
            ex &= !WS_EX_TRANSPARENT.0;
        }
        SetWindowLongW(hwnd, GWL_EXSTYLE, ex as i32);
    }
}
