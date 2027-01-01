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
        use windows::Win32::Foundation::{COLORREF, HWND};
        use windows::Win32::Graphics::Dwm::{
            DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
            DwmSetWindowAttribute,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GWL_EXSTYLE, GetWindowLongW, HWND_TOPMOST, LWA_ALPHA, SW_SHOWNOACTIVATE,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
            SetLayeredWindowAttributes, SetWindowLongW, SetWindowPos, ShowWindow,
            WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
            WS_EX_TRANSPARENT,
        };
        let hwnd = HWND(hwnd_raw);
        let mut ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        // HUD translucide (83%) discret en jeu : TOUJOURS appeler SetLayeredWindowAttributes immédiatement !
        ex &= !WS_EX_APPWINDOW.0;
        ex |= WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0 | WS_EX_TOPMOST.0 | WS_EX_LAYERED.0;
        if click_through {
            ex |= WS_EX_TRANSPARENT.0;
        } else {
            ex &= !WS_EX_TRANSPARENT.0;
        }
        SetWindowLongW(hwnd, GWL_EXSTYLE, ex as i32);
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 212, LWA_ALPHA);
        let dark: i32 = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&dark) as u32,
        );
        let pref = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &pref as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&pref) as u32,
        );
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        // S'assurer que HWND_TOPMOST est appliqué même après ShowWindow sur un bureau occupé
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    unsafe extern "system" fn test_wnd_proc(
        hwnd: windows::Win32::Foundation::HWND,
        msg: u32,
        wparam: windows::Win32::Foundation::WPARAM,
        lparam: windows::Win32::Foundation::LPARAM,
    ) -> windows::Win32::Foundation::LRESULT {
        unsafe { windows::Win32::UI::WindowsAndMessaging::DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    #[test]
    fn overlay_style_has_layered_alpha_and_is_visible_topmost() {
        unsafe {
            use windows::Win32::Foundation::COLORREF;
            use windows::Win32::System::LibraryLoader::GetModuleHandleW;
            use windows::Win32::UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, GWL_EXSTYLE, GetLayeredWindowAttributes,
                GetWindowLongW, IsWindowVisible, LWA_ALPHA, RegisterClassW, WNDCLASSW,
                WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
                WS_EX_TOPMOST, WS_POPUP,
            };
            use windows_core::w;

            let hinst = GetModuleHandleW(None).unwrap();
            let cls = w!("VgOverlayStyleTest");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(test_wnd_proc),
                hInstance: hinst.into(),
                lpszClassName: cls,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_APPWINDOW,
                cls,
                w!("TestOverlay"),
                WS_POPUP,
                32,
                32,
                316,
                28,
                None,
                None,
                Some(hinst.into()),
                None,
            )
            .unwrap();

            apply_overlay_exstyle(hwnd.0, false);
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            assert_eq!(ex & WS_EX_APPWINDOW.0, 0, "WS_EX_APPWINDOW must NOT be set");
            assert_ne!(ex & WS_EX_LAYERED.0, 0, "WS_EX_LAYERED must be set with explicit LWA_ALPHA=212");
            assert_ne!(ex & WS_EX_TOPMOST.0, 0);
            assert_ne!(ex & WS_EX_TOOLWINDOW.0, 0);
            assert_ne!(ex & WS_EX_NOACTIVATE.0, 0);
            let mut key = COLORREF(0);
            let mut alpha = 0u8;
            let mut flags = windows::Win32::UI::WindowsAndMessaging::LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
            assert!(GetLayeredWindowAttributes(hwnd, Some(&mut key), Some(&mut alpha), Some(&mut flags)).is_ok());
            assert_eq!(alpha, 212);
            assert_eq!(flags, LWA_ALPHA);
            assert!(IsWindowVisible(hwnd).as_bool(), "Overlay window must be visible");

            let _ = DestroyWindow(hwnd);
        }
    }
}
