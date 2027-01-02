// Icône de notification Windows native (Shell_NotifyIconW + UIPI TaskbarCreated + vraie icône embarquée).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Shell::{
    ExtractIconExW, NIF_ICON, NIF_MESSAGE, NIF_SHOWTIP, NIF_TIP, NIM_ADD, NIM_DELETE,
    NOTIFYICONDATAW, Shell_NotifyIconW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, ChangeWindowMessageFilterEx, CreatePopupMenu, CreateWindowExW, DefWindowProcW,
    DestroyMenu, DispatchMessageW, GetCursorPos, GetMessageW, GetSystemMetrics, HICON,
    IDI_APPLICATION, IMAGE_ICON, LR_DEFAULTCOLOR, LoadIconW, LoadImageW, MF_SEPARATOR, MF_STRING,
    MSG, MSGFLT_ALLOW, PostMessageW, PostQuitMessage, RegisterClassW, RegisterWindowMessageW, SM_CXICON,
    SM_CXSMICON, SM_CYICON, SM_CYSMICON, SetForegroundWindow, TPM_BOTTOMALIGN, TPM_LEFTALIGN,
    TPM_NONOTIFY, TPM_RETURNCMD, TrackPopupMenu, TranslateMessage, WM_APP, WM_COMMAND, WM_DESTROY,
    WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_NULL, WM_RBUTTONUP, WNDCLASSW, WS_OVERLAPPEDWINDOW,
};
use windows_core::{HSTRING, PCWSTR, w};

const WM_TRAYICON: u32 = WM_APP + 42;
const ID_OPEN: u32 = 1001;
const ID_DASHBOARD: u32 = 1002;
const ID_SCAN: u32 = 1003;
const ID_GAMING: u32 = 1004;
const ID_VPN: u32 = 1005;
const ID_VAULT: u32 = 1006;
const ID_UPDATE: u32 = 1007;
const ID_QUIT: u32 = 1008;

#[derive(Debug, Clone)]
pub enum TrayAction {
    Show,
    Navigate(&'static str),
    QuickScan,
    ToggleGaming,
    CheckUpdate,
    Quit,
}

static mut TRAY_TX: Option<Sender<TrayAction>> = None;
static mut WM_TASKBAR_CREATED: u32 = 0;
static mut TRAY_NID: Option<NOTIFYICONDATAW> = None;
static TRAY_HWND: AtomicUsize = AtomicUsize::new(0);

pub fn remove_tray_icon() {
    let raw = TRAY_HWND.swap(0, Ordering::SeqCst);
    if raw != 0 {
        let nid = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: HWND(raw as *mut std::ffi::c_void),
            uID: 1,
            ..Default::default()
        };
        unsafe {
            let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
        }
    }
}

fn dispatch_action(action: TrayAction) {
    unsafe {
        if let Some(ref tx) = *std::ptr::addr_of!(TRAY_TX) {
            let _ = tx.send(action);
        }
    }
}

fn load_icon_from_resource(cx: i32, cy: i32) -> Option<HICON> {
    unsafe {
        let hinst = GetModuleHandleW(None).ok()?;
        let handle = LoadImageW(
            Some(hinst.into()),
            PCWSTR(1 as *const u16),
            IMAGE_ICON,
            cx,
            cy,
            LR_DEFAULTCOLOR,
        )
        .ok()?;
        let ic = HICON(handle.0);
        if ic.is_invalid() { None } else { Some(ic) }
    }
}

pub fn load_app_icon_small() -> HICON {
    unsafe {
        let cx = GetSystemMetrics(SM_CXSMICON).max(16);
        let cy = GetSystemMetrics(SM_CYSMICON).max(16);
        if let Some(ic) = load_icon_from_resource(cx, cy) {
            return ic;
        }
        if let Ok(exe) = std::env::current_exe() {
            let exe_h = HSTRING::from(exe.as_os_str());
            let mut small_icon = HICON::default();
            let count = ExtractIconExW(&exe_h, 0, None, Some(&mut small_icon), 1);
            if count > 0 && !small_icon.is_invalid() {
                return small_icon;
            }
        }
        if let Ok(hinst) = GetModuleHandleW(None) {
            if let Ok(ic) = LoadIconW(Some(hinst.into()), PCWSTR(1 as *const u16)) {
                if !ic.is_invalid() {
                    return ic;
                }
            }
        }
        LoadIconW(None, IDI_APPLICATION).unwrap_or_default()
    }
}

pub fn load_app_icon_large() -> HICON {
    unsafe {
        // Charge la couche haute définition (64x64 ou métrique système) pour éviter tout flou dans la barre des tâches / Alt+Tab.
        let cx = GetSystemMetrics(SM_CXICON).max(48).min(64);
        let cy = GetSystemMetrics(SM_CYICON).max(48).min(64);
        if let Some(ic) = load_icon_from_resource(cx, cy) {
            return ic;
        }
        if let Ok(exe) = std::env::current_exe() {
            let exe_h = HSTRING::from(exe.as_os_str());
            let mut large_icon = HICON::default();
            let count = ExtractIconExW(&exe_h, 0, Some(&mut large_icon), None, 1);
            if count > 0 && !large_icon.is_invalid() {
                return large_icon;
            }
        }
        if let Ok(hinst) = GetModuleHandleW(None) {
            if let Ok(ic) = LoadIconW(Some(hinst.into()), PCWSTR(1 as *const u16)) {
                if !ic.is_invalid() {
                    return ic;
                }
            }
        }
        LoadIconW(None, IDI_APPLICATION).unwrap_or_default()
    }
}

pub fn load_app_icon() -> HICON {
    load_app_icon_small()
}

fn add_tray_icon_with_retry(nid: &NOTIFYICONDATAW) -> bool {
    for attempt in 0..4 {
        let ok = unsafe { Shell_NotifyIconW(NIM_ADD, nid).as_bool() };
        if ok {
            return true;
        }
        if attempt < 3 {
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    }
    false
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let taskbar_msg = unsafe { *std::ptr::addr_of!(WM_TASKBAR_CREATED) };
    if taskbar_msg != 0 && msg == taskbar_msg {
        unsafe {
            if let Some(ref nid) = *std::ptr::addr_of!(TRAY_NID) {
                let _ = Shell_NotifyIconW(NIM_ADD, nid);
            }
        }
        return LRESULT(0);
    }

    match msg {
        WM_TRAYICON => {
            let ev = (lparam.0 & 0xFFFF) as u32;
            if ev == WM_LBUTTONDBLCLK || ev == WM_LBUTTONUP {
                dispatch_action(TrayAction::Show);
            } else if ev == WM_RBUTTONUP {
                unsafe {
                    if let Ok(menu) = CreatePopupMenu() {
                        let _ = AppendMenuW(menu, MF_STRING, ID_OPEN as usize, &HSTRING::from("Ouvrir Vanguard Core"));
                        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
                        let _ = AppendMenuW(menu, MF_STRING, ID_DASHBOARD as usize, &HSTRING::from("Vue d'ensemble"));
                        let _ = AppendMenuW(menu, MF_STRING, ID_SCAN as usize, &HSTRING::from("Analyse rapide"));
                        let _ = AppendMenuW(menu, MF_STRING, ID_GAMING as usize, &HSTRING::from("Basculer Mode Performance"));
                        let _ = AppendMenuW(menu, MF_STRING, ID_VPN as usize, &HSTRING::from("VPN & Confidentialité"));
                        let _ = AppendMenuW(menu, MF_STRING, ID_VAULT as usize, &HSTRING::from("Coffre-fort Vault"));
                        let _ = AppendMenuW(menu, MF_STRING, ID_UPDATE as usize, &HSTRING::from("Vérifier les mises à jour"));
                        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
                        let _ = AppendMenuW(menu, MF_STRING, ID_QUIT as usize, &HSTRING::from("Quitter Vanguard Core"));

                        let mut pt = POINT::default();
                        let _ = GetCursorPos(&mut pt);
                        let _ = SetForegroundWindow(hwnd);
                        let cmd = TrackPopupMenu(
                            menu,
                            TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RETURNCMD | TPM_NONOTIFY,
                            pt.x,
                            pt.y,
                            Some(0),
                            hwnd,
                            None,
                        );
                        let _ = DestroyMenu(menu);
                        let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
                        match cmd.0 as u32 {
                            ID_OPEN => dispatch_action(TrayAction::Show),
                            ID_DASHBOARD => dispatch_action(TrayAction::Navigate("dashboard")),
                            ID_SCAN => dispatch_action(TrayAction::QuickScan),
                            ID_GAMING => dispatch_action(TrayAction::ToggleGaming),
                            ID_VPN => dispatch_action(TrayAction::Navigate("vpn")),
                            ID_VAULT => dispatch_action(TrayAction::Navigate("vault")),
                            ID_UPDATE => dispatch_action(TrayAction::CheckUpdate),
                            ID_QUIT => dispatch_action(TrayAction::Quit),
                            _ => {}
                        }
                    }
                }
            }
            LRESULT(0)
        }
        WM_COMMAND => LRESULT(0),
        WM_DESTROY => {
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

pub fn spawn_tray<F: Fn(TrayAction) + Send + 'static>(on_action: F) {
    let (tx, rx) = std::sync::mpsc::channel::<TrayAction>();
    unsafe {
        TRAY_TX = Some(tx);
    }
    std::thread::spawn(move || {
        while let Ok(act) = rx.recv() {
            on_action(act);
        }
    });

    std::thread::spawn(move || unsafe {
        let Ok(hinstance) = GetModuleHandleW(None) else { return };
        let class_name = w!("VanguardCoreTrayClass");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: class_name,
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);

        let Ok(hwnd) = CreateWindowExW(
            Default::default(),
            class_name,
            w!("Vanguard Core Tray"),
            WS_OVERLAPPEDWINDOW,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(hinstance.into()),
            None,
        ) else {
            return;
        };

        // Autoriser TaskbarCreated à travers UIPI quand Vanguard Core tourne élevé (~ RUNASADMIN)
        let wm_tb = RegisterWindowMessageW(w!("TaskbarCreated"));
        WM_TASKBAR_CREATED = wm_tb;
        if wm_tb != 0 {
            let _ = ChangeWindowMessageFilterEx(hwnd, wm_tb, MSGFLT_ALLOW, None);
        }
        let _ = ChangeWindowMessageFilterEx(hwnd, WM_TRAYICON, MSGFLT_ALLOW, None);

        let mut nid = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: 1,
            uFlags: NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP,
            uCallbackMessage: WM_TRAYICON,
            hIcon: load_app_icon(),
            ..Default::default()
        };
        let tip = "Vanguard Core — Protection & Performance";
        let utf16: Vec<u16> = tip.encode_utf16().collect();
        let len = utf16.len().min(nid.szTip.len() - 1);
        nid.szTip[..len].copy_from_slice(&utf16[..len]);
        TRAY_NID = Some(nid);
        TRAY_HWND.store(hwnd.0 as usize, Ordering::SeqCst);
        let _ = add_tray_icon_with_retry(&nid);

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_or_loads_icon_and_creates_hidden_window() {
        let ic = load_app_icon();
        assert!(!ic.is_invalid());
        unsafe {
            let Ok(hinstance) = GetModuleHandleW(None) else { panic!("no hinstance") };
            let class_name = w!("VanguardCoreTrayTestClass");
            unsafe extern "system" fn test_proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
                unsafe { DefWindowProcW(h, m, w, l) }
            }
            let wc = WNDCLASSW {
                lpfnWndProc: Some(test_proc),
                hInstance: hinstance.into(),
                lpszClassName: class_name,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                Default::default(),
                class_name,
                w!("Tray Test"),
                WS_OVERLAPPEDWINDOW,
                0, 0, 0, 0,
                None, None, Some(hinstance.into()), None,
            );
            assert!(hwnd.is_ok());
            if let Ok(h) = hwnd {
                let _ = windows::Win32::UI::WindowsAndMessaging::DestroyWindow(h);
            }
        }
    }
}
