// Utilitaires Windows natifs pour Vanguard Core (zéro flash CMD, CREATE_NO_WINDOW obligatoire)

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Output};
use std::time::Duration;

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Crée une `Command` Windows configurée pour ne jamais ouvrir de console CMD.
pub fn cmd_hidden(program: &str) -> Command {
    let mut c = Command::new(program);
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// Exécute une commande PowerShell masquée en UTF-8 sans fenêtre.
pub fn run_ps(script: &str) -> Result<String, String> {
    let full = format!(
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; {script}"
    );
    let out = cmd_hidden("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &full])
        .output()
        .map_err(|e| format!("PowerShell launch failed: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Err(if !stderr.is_empty() { stderr } else { stdout })
    }
}

/// Exécute une commande avec sortie UTF-8 sans fenêtre.
pub fn run_output(program: &str, args: &[&str]) -> Result<Output, String> {
    cmd_hidden(program)
        .args(args)
        .output()
        .map_err(|e| format!("{program}: {e}"))
}

/// Dossier de données persistantes compatible Electron (`%APPDATA%\vanguard-core`).
pub fn app_data_dir() -> std::path::PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    let dir = base.join("vanguard-core");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Dossier d'installation officiel Astral (`%LOCALAPPDATA%\Vanguard-Core`).
pub fn install_dir() -> std::path::PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    base.join("Vanguard-Core")
}

/// Dossier des binaires embarqués (`bin/` à côté de l'exe ou fallback dev).
pub fn bin_dir() -> std::path::PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("bin");
            if p.is_dir() {
                return p;
            }
        }
    }
    let dev = std::path::PathBuf::from("../bin");
    if dev.is_dir() {
        return dev;
    }
    install_dir().join("bin")
}

/// Vérifie si le processus courant possède des privilèges administrateur.
pub fn is_admin() -> bool {
    unsafe {
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Security::{
            GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation,
        };
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elev = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elev as *mut _ as *mut _),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = windows::Win32::Foundation::CloseHandle(token);
        ok && elev.TokenIsElevated != 0
    }
}

/// Vérifie si le lancement persistant en mode administrateur (`RUNASADMIN`) est actif dans HKCU.
pub fn is_admin_persistent() -> bool {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;
    let Ok(exe) = std::env::current_exe() else { return false };
    let exe_str = exe.to_string_lossy().to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey(r"Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers") {
        let val: Result<String, _> = key.get_value(&exe_str);
        return val.map(|s| s.to_uppercase().contains("RUNASADMIN")).unwrap_or(false);
    }
    false
}

/// Active ou désactive `~ RUNASADMIN` dans HKCU pour l'exécutable courant (zéro UAC requis).
pub fn set_admin_persistent(enabled: bool) {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;
    let Ok(exe) = std::env::current_exe() else { return };
    let exe_str = exe.to_string_lossy().to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok((key, _)) = hkcu.create_subkey(r"Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers") {
        if enabled {
            let _ = key.set_value(&exe_str, &"~ RUNASADMIN");
        } else {
            let _ = key.delete_value(&exe_str);
        }
    }
}

/// Relance l'exécutable actuel avec élévation UAC (`runas`) et passage de témoin `--elevated-takeover`.
pub fn relaunch_elevated() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_str = exe.to_string_lossy().replace('\'', "''");
    run_ps(&format!(
        "Start-Process -FilePath '{exe_str}' -ArgumentList '--elevated-takeover' -Verb RunAs"
    ))?;
    set_admin_persistent(true);
    Ok(())
}

/// Ajoute l'utilisateur courant au groupe Windows `Performance Log Users` (SID universel S-1-5-32-559)
/// lorsque l'application tourne en administrateur, permettant à PresentMon de lire l'ETW même sans élévation.
pub fn ensure_perf_log_users_group() {
    if !is_admin() {
        return;
    }
    let ps = r#"
try {
  $sid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-559')
  $grp = $sid.Translate([System.Security.Principal.NTAccount]).Value.Split('\')[-1]
  $who = (whoami).Trim()
  $short = if ($who -match '\\') { $who.Split('\')[-1] } else { $env:USERNAME }
  if ($grp -and ($who -or $short)) {
    $members = (Get-LocalGroupMember -Group $grp -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) -join ' '
    if ($members -notmatch [regex]::Escape($short)) {
      $added = $false
      try {
        Add-LocalGroupMember -Group $grp -Member $who -ErrorAction Stop
        $added = $true
      } catch {}
      if (-not $added -and $short) {
        try {
          Add-LocalGroupMember -Group $grp -Member $short -ErrorAction Stop
          $added = $true
        } catch {}
      }
      if (-not $added) {
        $target = if ($who) { $who } else { $short }
        & net localgroup "$grp" "$target" /add 2>$null | Out-Null
      }
    }
  }
} catch {}
"#;
    let _ = run_ps(ps);
}

/// Ouvre une URL externe (strictement `http://` ou `https://`).
pub fn open_external(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("URL refusée : seul https:// ou http:// est autorisé.".into());
    }
    cmd_hidden("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", trimmed])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Ouvre un dossier dans l'Explorateur Windows.
pub fn open_folder(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err("Dossier introuvable.".into());
    }
    cmd_hidden("explorer.exe")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Ouvre un sélecteur de dossier natif Windows (via PowerShell STA masqué).
pub fn pick_folder(title: &str) -> Option<String> {
    let esc = title.replace('\'', "''");
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='{esc}'; $d.ShowNewFolderButton=$true; if($d.ShowDialog() -eq 'OK'){{$d.SelectedPath}}"
    );
    let out = cmd_hidden("powershell.exe")
        .args(["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", &script])
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

/// Ouvre un sélecteur de fichier natif Windows (simple ou multiple).
pub fn pick_files(title: &str, filter: &str, multi: bool) -> Vec<String> {
    let esc_t = title.replace('\'', "''");
    let esc_f = filter.replace('\'', "''");
    let multi_flag = if multi { "$true" } else { "$false" };
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.OpenFileDialog; $d.Title='{esc_t}'; $d.Filter='{esc_f}'; $d.Multiselect={multi_flag}; if($d.ShowDialog() -eq 'OK'){{$d.FileNames -join \"`n\"}}"
    );
    let Ok(out) = cmd_hidden("powershell.exe")
        .args(["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", &script])
        .output()
    else {
        return vec![];
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect()
}

/// Ouvre un sélecteur d'enregistrement natif Windows.
pub fn pick_save_file(title: &str, default_name: &str, filter: &str) -> Option<String> {
    let esc_t = title.replace('\'', "''");
    let esc_n = default_name.replace('\'', "''");
    let esc_f = filter.replace('\'', "''");
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.SaveFileDialog; $d.Title='{esc_t}'; $d.FileName='{esc_n}'; $d.Filter='{esc_f}'; if($d.ShowDialog() -eq 'OK'){{$d.FileName}}"
    );
    let out = cmd_hidden("powershell.exe")
        .args(["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", &script])
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

/// Agent HTTP ureq 3 utilisant obligatoirement Windows NativeTls (Schannel).
pub fn http_agent(timeout_secs: u64) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .build()
        .new_agent()
}

/// Configure l'AppUserModelID pour éviter les doublons dans la barre des tâches.
pub fn set_process_aumid(aumid: &str) {
    unsafe {
        use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
        use windows_core::HSTRING;
        let _ = SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(aumid));
    }
}

/// Configure les coins arrondis Windows 11 et la barre de titre sombre.
pub fn apply_dwm_style(hwnd_raw: *mut std::ffi::c_void) {
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Dwm::{
            DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
            DwmSetWindowAttribute,
        };
        let hwnd = HWND(hwnd_raw);
        let pref = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &pref as *const _ as *const _,
            std::mem::size_of::<u32>() as u32,
        );
        let dark: u32 = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark as *const _ as *const _,
            std::mem::size_of::<u32>() as u32,
        );
    }
}

/// Nettoie les anciennes clés Run Electron (doublons fantômes).
pub fn cleanup_legacy_autostart_keys() -> bool {
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS};
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let mut had_legacy = false;
    if let Ok(key) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        KEY_ALL_ACCESS,
    ) {
        for legacy in [
            "com.astral.vanguard",
            "com.astral.vanguardcore",
            "electron.app.Astral Vanguard",
        ] {
            if key.get_value::<String, _>(legacy).is_ok() {
                had_legacy = true;
                let _ = key.delete_value(legacy);
            }
        }
    }
    had_legacy
}

/// Autostart Windows via registre HKCU (zéro UAC) avec nettoyage des clés Electron héritées.
pub fn set_autostart(enabled: bool) -> Result<(), String> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")
        .map_err(|e| e.to_string())?;
    if enabled {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        key.set_value("VanguardCore", &format!("\"{}\" --hidden", exe.to_string_lossy()))
            .map_err(|e| e.to_string())?;
    } else {
        let _ = key.delete_value("VanguardCore");
    }
    let _ = cleanup_legacy_autostart_keys();
    Ok(())
}

pub fn get_autostart() -> bool {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run") {
        let val: Result<String, _> = key.get_value("VanguardCore");
        return val.map(|s| !s.trim().is_empty()).unwrap_or(false);
    }
    false
}
