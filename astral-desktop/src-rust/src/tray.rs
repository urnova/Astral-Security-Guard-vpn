// Icône de notification Windows native (Shell_NotifyIconW + menu contextuel complet, zéro crate externe).

use std::sync::mpsc::Sender;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Shell::{
    NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW, Shell_NotifyIconW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DispatchMessageW,
    GetCursorPos, GetMessageW, IDI_APPLICATION, LoadIconW, MF_SEPARATOR, MF_STRING, MSG,
    PostQuitMessage, RegisterClassW, SetForegroundWindow, TPM_BOTTOMALIGN, TPM_LEFTALIGN,
    TPM_NONOTIFY, TPM_RETURNCMD, TrackPopupMenu, TranslateMessage, WM_APP, WM_COMMAND,
    WM_DESTROY, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_RBUTTONUP, WNDCLASSW,
};
use windows_core::{HSTRING, PCWSTR};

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

fn dispatch_action(action: TrayAction) {
    unsafe {
        if let Some(ref tx) = *std::ptr::addr_of!(TRAY_TX) {
            let _ = tx.send(action);
        }
    }
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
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
        let class_name = HSTRING::from("VanguardCoreTrayClass");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);

        let Ok(hwnd) = CreateWindowExW(
            Default::default(),
            &class_name,
            &HSTRING::from("Vanguard Core Tray"),
            Default::default(),
            0, 0, 0, 0,
            None,
            None,
            Some(hinstance.into()),
            None,
        ) else {
            return;
        };

        let mut nid = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: 1,
            uFlags: NIF_MESSAGE | NIF_ICON | NIF_TIP,
            uCallbackMessage: WM_TRAYICON,
            hIcon: LoadIconW(None, IDI_APPLICATION).unwrap_or_default(),
            ..Default::default()
        };
        let tip = "Vanguard Core — Protection & Performance";
        let utf16: Vec<u16> = tip.encode_utf16().collect();
        let len = utf16.len().min(nid.szTip.len() - 1);
        nid.szTip[..len].copy_from_slice(&utf16[..len]);
        let _ = Shell_NotifyIconW(NIM_ADD, &nid);

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
    });
}
