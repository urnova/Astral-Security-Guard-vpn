// Maintenance disque, santé des lecteurs, démarrage Windows (winreg natif) et planification.

use crate::{desktop_notifier, profile, win_util};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use sysinfo::Disks;

static PHYS_DISK_CACHE: OnceLock<Mutex<Option<(i64, HashMap<String, Value>)>>> = OnceLock::new();

fn folder_size_bytes(path: &Path, max_depth: usize) -> (u64, u64) {
    if max_depth == 0 || !path.exists() {
        return (0, 0);
    }
    let mut total_bytes = 0u64;
    let mut count = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            total_bytes = total_bytes.saturating_add(meta.len());
            count += 1;
        } else if meta.is_dir() && max_depth > 1 {
            let (b, c) = folder_size_bytes(&entry.path(), max_depth - 1);
            total_bytes = total_bytes.saturating_add(b);
            count += c;
        }
    }
    (total_bytes, count)
}

fn delete_folder_contents(path: &Path) -> (u64, u64, u64) {
    let mut freed = 0u64;
    let mut removed = 0u64;
    let mut skipped = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return (0, 0, 0);
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = entry.metadata() else {
            skipped += 1;
            continue;
        };
        if meta.is_file() {
            let sz = meta.len();
            if fs::remove_file(&p).is_ok() {
                freed = freed.saturating_add(sz);
                removed += 1;
            } else {
                skipped += 1;
            }
        } else if meta.is_dir() {
            let (f, r, s) = delete_folder_contents(&p);
            freed = freed.saturating_add(f);
            removed += r;
            skipped += s;
            let _ = fs::remove_dir(&p);
        }
    }
    (freed, removed, skipped)
}

fn user_temp_dir() -> PathBuf {
    std::env::temp_dir()
}

fn windows_temp_dir() -> PathBuf {
    PathBuf::from(r"C:\Windows\Temp")
}

fn windows_logs_dir() -> PathBuf {
    PathBuf::from(r"C:\Windows\Logs")
}

fn dx_cache_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_default();
    base.join("D3DSCache")
}

fn format_bytes_fr(bytes: u64) -> String {
    if bytes >= 1_073_741_824 {
        format!("{:.2} Go", bytes as f64 / 1_073_741_824.0)
    } else if bytes >= 1_048_576 {
        format!("{:.1} Mo", bytes as f64 / 1_048_576.0)
    } else {
        format!("{:.0} Ko", bytes as f64 / 1024.0)
    }
}

fn recycle_bin_size_bytes_for_root(root: Option<&str>) -> (u64, u64) {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::UI::Shell::{SHQUERYRBINFO, SHQueryRecycleBinW};
        use windows_core::PCWSTR;
        let mut info = SHQUERYRBINFO {
            cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
            i64Size: 0,
            i64NumItems: 0,
        };
        let wide: Option<Vec<u16>> = root.map(|r| r.encode_utf16().chain(std::iter::once(0)).collect());
        let ptr = match &wide {
            Some(w) => PCWSTR(w.as_ptr()),
            None => PCWSTR::null(),
        };
        if SHQueryRecycleBinW(ptr, &mut info).is_ok() {
            return (info.i64Size.max(0) as u64, info.i64NumItems.max(0) as u64);
        }
    }
    (0, 0)
}

fn recycle_bin_size_bytes() -> (u64, u64) {
    recycle_bin_size_bytes_for_root(None)
}

pub fn analyze_disk_cleanup() -> Value {
    let targets = [
        ("userTemp", "temp_user", "Fichiers temporaires utilisateur (%TEMP%)", "Fichiers temporaires de la session utilisateur.", user_temp_dir(), true),
        ("winTemp", "temp_system", "Fichiers temporaires système (C:\\Windows\\Temp)", "Données temporaires du système et des installations.", windows_temp_dir(), true),
        ("winLogs", "win_logs", "Journaux système (C:\\Windows\\Logs)", "Journaux de diagnostic Windows. Nettoyage facultatif.", windows_logs_dir(), false),
        ("dxCache", "dx_cache", "Cache de shaders DirectX (D3DSCache)", "Cache régénéré automatiquement par les jeux.", dx_cache_dir(), false),
    ];

    let mut items = Vec::new();
    let mut total_bytes = 0u64;
    for (id, legacy_id, label, desc, dir, default_checked) in targets {
        let (bytes, files) = folder_size_bytes(&dir, 4);
        total_bytes = total_bytes.saturating_add(bytes);
        let mb = (bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0;
        let display = format_bytes_fr(bytes);
        items.push(json!({
            "id": id,
            "legacyId": legacy_id,
            "name": label,
            "label": label,
            "desc": desc,
            "description": desc,
            "bytes": bytes,
            "sizeBytes": bytes,
            "sizeMB": mb,
            "size": display,
            "sizeDisplay": display,
            "fileCount": files,
            "selected": default_checked,
            "defaultChecked": default_checked,
            "path": dir.to_string_lossy().to_string()
        }));
    }

    let (rb_bytes, rb_count) = recycle_bin_size_bytes();
    total_bytes = total_bytes.saturating_add(rb_bytes);
    let rb_display = format_bytes_fr(rb_bytes);
    items.push(json!({
        "id": "recycleBin",
        "legacyId": "recycle_bin",
        "name": "Corbeille Windows",
        "label": "Corbeille Windows",
        "desc": "Fichiers supprimés conservés dans la Corbeille (vidage sur confirmation uniquement).",
        "description": "Fichiers supprimés conservés dans la Corbeille.",
        "bytes": rb_bytes,
        "sizeBytes": rb_bytes,
        "sizeMB": (rb_bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0,
        "size": rb_display,
        "sizeDisplay": rb_display,
        "fileCount": rb_count,
        "selected": false,
        "defaultChecked": false,
        "path": "Corbeille Windows"
    }));

    json!({
        "success": true,
        "items": items,
        "totalBytes": total_bytes,
        "totalMB": (total_bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0
    })
}

pub fn run_disk_cleanup_with_emit(params: Option<&Value>, emit: &(dyn Fn(&str, Value) + Send + Sync)) -> Value {
    let ids: Vec<String> = params
        .and_then(|p| p.get("categories").or_else(|| p.get("items")))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_else(|| vec!["temp_user".into(), "temp_system".into()]);

    let empty_recycle = params
        .and_then(|p| p.get("emptyRecycleBin"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || ids.iter().any(|i| i == "recycle_bin" || i == "recycleBin");

    let mut freed_bytes = 0u64;
    let mut removed_files = 0u64;
    let mut skipped_files = 0u64;
    let total_steps = (ids.len() + if empty_recycle { 1 } else { 0 }).max(1);

    for (idx, id) in ids.iter().enumerate() {
        let pct = (((idx + 1) as f64 / total_steps as f64) * 90.0).round() as u32;
        let dir = match id.as_str() {
            "temp_user" | "userTemp" => Some(("Fichiers temporaires utilisateur", user_temp_dir())),
            "temp_system" | "winTemp" => Some(("Fichiers temporaires système", windows_temp_dir())),
            "win_logs" | "winLogs" => Some(("Journaux système Windows", windows_logs_dir())),
            "dx_cache" | "dxCache" => Some(("Cache shaders DirectX", dx_cache_dir())),
            _ => None,
        };
        if let Some((lbl, d)) = dir {
            emit("perf:maintenance-progress", json!({ "percent": pct, "category": id, "message": format!("Nettoyage : {lbl}…") }));
            let (f, r, s) = delete_folder_contents(&d);
            freed_bytes = freed_bytes.saturating_add(f);
            removed_files += r;
            skipped_files += s;
        }
    }

    if empty_recycle {
        emit("perf:maintenance-progress", json!({ "percent": 94, "category": "recycleBin", "message": "Vidage de la Corbeille Windows…" }));
        let (rb_before_bytes, rb_before_count) = recycle_bin_size_bytes();
        let _ = win_util::run_ps("Clear-RecycleBin -Force -ErrorAction SilentlyContinue");
        let (rb_after_bytes, rb_after_count) = recycle_bin_size_bytes();
        freed_bytes = freed_bytes.saturating_add(rb_before_bytes.saturating_sub(rb_after_bytes));
        removed_files += rb_before_count.saturating_sub(rb_after_count);
    }

    let freed_mb = (freed_bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0;
    let freed_display = format_bytes_fr(freed_bytes);
    emit("perf:maintenance-progress", json!({ "percent": 100, "category": "done", "message": format!("Terminé : {freed_display} libérés.") }));
    if freed_bytes > 0 {
        desktop_notifier::notify(
            "maintenance",
            "success",
            "Nettoyage disque terminé",
            &format!("{freed_display} libérés ({removed_files} fichiers supprimés)."),
            Some("performance"),
        );
    } else if empty_recycle {
        desktop_notifier::notify(
            "maintenance",
            "success",
            "Nettoyage disque terminé",
            "Corbeille Windows vidée et dossiers temporaires vérifiés.",
            Some("performance"),
        );
    } else {
        desktop_notifier::notify(
            "maintenance",
            "info",
            "Nettoyage disque terminé",
            "Système déjà propre : aucun fichier temporaire à supprimer.",
            Some("performance"),
        );
    }
    json!({
        "success": true,
        "partial": false,
        "freedBytes": freed_bytes,
        "freedMB": freed_mb,
        "freedDisplay": freed_display,
        "removedFiles": removed_files,
        "deletedFilesCount": removed_files,
        "deletedBytes": freed_bytes,
        "skippedFilesCount": skipped_files,
        "errors": [],
        "message": format!("{freed_display} libérés ({removed_files} fichiers nettoyés).")
    })
}

pub fn scan_disk_junk(drive_letter: &str) -> Value {
    let letter = drive_letter
        .trim()
        .trim_end_matches('\\')
        .trim_end_matches(':')
        .to_uppercase();
    if letter.is_empty() || letter.len() != 1 || !letter.chars().all(|c| c.is_ascii_alphabetic()) {
        return json!({ "success": false, "error": "Lettre de lecteur invalide." });
    }
    let is_system = letter == "C";
    let mut bytes = 0u64;
    let mut files = 0u64;
    if is_system {
        let (b1, f1) = folder_size_bytes(&user_temp_dir(), 4);
        let (b2, f2) = folder_size_bytes(&windows_temp_dir(), 3);
        let (b3, f3) = folder_size_bytes(&dx_cache_dir(), 3);
        bytes = b1 + b2 + b3;
        files = f1 + f2 + f3;
    } else {
        for rel in ["Temp", "tmp", r"Windows\Temp"] {
            let tmp = PathBuf::from(format!("{letter}:\\{rel}"));
            if tmp.exists() {
                let (b, f) = folder_size_bytes(&tmp, 3);
                bytes = bytes.saturating_add(b);
                files += f;
            }
        }
    }
    json!({
        "success": true,
        "drive": format!("{letter}:"),
        "junkBytes": bytes,
        "junkMB": (bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0,
        "fileCount": files
    })
}

pub fn clean_disk_junk_with_emit(drive_letter: &str, empty_recycle: bool, emit: &(dyn Fn(&str, Value) + Send + Sync)) -> Value {
    let letter = drive_letter
        .trim()
        .trim_end_matches('\\')
        .trim_end_matches(':')
        .to_uppercase();
    if letter == "C" {
        let mut p = json!({
            "categories": ["temp_user", "temp_system", "dx_cache"],
            "emptyRecycleBin": empty_recycle
        });
        if let Some(obj) = p.as_object_mut() {
            obj.insert("drive".into(), json!("C:"));
        }
        return run_disk_cleanup_with_emit(Some(&p), emit);
    }
    emit("perf:maintenance-progress", json!({ "percent": 50, "category": "disk", "message": format!("Nettoyage du lecteur {letter}:…") }));
    let mut freed = 0u64;
    let mut removed = 0u64;
    let mut skipped = 0u64;
    for rel in ["Temp", "tmp", r"Windows\Temp"] {
        let tmp = PathBuf::from(format!("{letter}:\\{rel}"));
        if tmp.exists() {
            let (b, f, s) = delete_folder_contents(&tmp);
            freed = freed.saturating_add(b);
            removed += f;
            skipped += s;
        }
    }
    if empty_recycle {
        let root = format!("{letter}:\\");
        let (rb_before_bytes, rb_before_count) = recycle_bin_size_bytes_for_root(Some(&root));
        let _ = win_util::run_ps(&format!(
            "Clear-RecycleBin -DriveLetter '{letter}' -Force -ErrorAction SilentlyContinue"
        ));
        let (rb_after_bytes, rb_after_count) = recycle_bin_size_bytes_for_root(Some(&root));
        freed = freed.saturating_add(rb_before_bytes.saturating_sub(rb_after_bytes));
        removed += rb_before_count.saturating_sub(rb_after_count);
    }
    let mb = (freed as f64 / 1_048_576.0 * 10.0).round() / 10.0;
    let display = format_bytes_fr(freed);
    desktop_notifier::notify(
        "maintenance",
        "success",
        &format!("Nettoyage du lecteur {letter}: terminé"),
        &if freed > 0 {
            format!("{display} libérés ({removed} fichiers supprimés).")
        } else if empty_recycle {
            format!("Corbeille du lecteur {letter}: vidée.")
        } else {
            format!("Lecteur {letter}: déjà propre.")
        },
        Some("performance"),
    );
    json!({
        "success": true,
        "partial": false,
        "drive": format!("{letter}:"),
        "freedBytes": freed,
        "freedMB": mb,
        "freedDisplay": display,
        "removedFiles": removed,
        "deletedFilesCount": removed,
        "deletedBytes": freed,
        "skippedFilesCount": skipped,
        "errors": []
    })
}

fn physical_disk_map() -> HashMap<String, Value> {
    let cache = PHYS_DISK_CACHE.get_or_init(|| Mutex::new(None));
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(g) = cache.lock() {
        if let Some((ts, ref m)) = *g {
            if now - ts < 60_000 {
                return m.clone();
            }
        }
    }

    let ps = r#"
$pd = @{}
Get-PhysicalDisk -ErrorAction SilentlyContinue | ForEach-Object {
  $pd["$($_.DeviceId)"] = $_
}
$res = @()
Get-Partition -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter } | ForEach-Object {
  $dk = $null
  try { $dk = Get-Disk -Number $_.DiskNumber -ErrorAction SilentlyContinue } catch {}
  $phys = $pd["$($_.DiskNumber)"]
  $model = if ($phys -and $phys.FriendlyName) { $phys.FriendlyName } elseif ($dk -and $dk.FriendlyName) { $dk.FriendlyName } else { '' }
  $media = if ($phys) { "$($phys.MediaType)" } else { 'SSD' }
  $bus = if ($dk) { "$($dk.BusType)" } elseif ($phys) { "$($phys.BusType)" } else { '' }
  $health = if ($phys) { "$($phys.HealthStatus)" } elseif ($dk) { "$($dk.HealthStatus)" } else { 'Healthy' }
  $res += @{
    letter = "$($_.DriveLetter)".ToUpper()
    friendlyName = "$model"
    mediaType = "$media"
    busType = "$bus"
    healthStatus = "$health"
  }
}
$res | ConvertTo-Json -Compress
"#;
    let mut map = HashMap::new();
    let parsed: Vec<Value> = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .map(|v| match v {
            Value::Array(a) => a,
            o if o.is_object() => vec![o],
            _ => vec![],
        })
        .unwrap_or_default();
    for item in parsed {
        if let Some(letter) = item.get("letter").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            map.insert(letter.to_uppercase(), item);
        }
    }
    if let Ok(mut g) = cache.lock() {
        *g = Some((now, map.clone()));
    }
    map
}

pub fn get_disk_health() -> Value {
    let disks = Disks::new_with_refreshed_list();
    let phys_map = physical_disk_map();

    let mut out_disks = Vec::new();
    for d in disks.list().iter() {
        let letter = d.mount_point().to_string_lossy().trim_end_matches('\\').to_string();
        let clean_letter = letter.trim_end_matches(':').to_uppercase();
        let total_gb = (d.total_space() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
        let free_gb = (d.available_space() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
        let used_gb = ((total_gb - free_gb).max(0.0) * 10.0).round() / 10.0;
        let phys = phys_map.get(&clean_letter);
        let model = phys
            .and_then(|p| p.get("friendlyName"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                let n = d.name().to_string_lossy().to_string();
                if n.is_empty() { format!("Disque {letter}") } else { n }
            });
        let health = phys
            .and_then(|p| p.get("healthStatus"))
            .and_then(|v| v.as_str())
            .unwrap_or("Healthy");
        let media = phys
            .and_then(|p| p.get("mediaType"))
            .and_then(|v| v.as_str())
            .unwrap_or("SSD");
        let bus = phys
            .and_then(|p| p.get("busType"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let is_sys = letter.eq_ignore_ascii_case("C:");
        let resolved_type = if bus.eq_ignore_ascii_case("NVMe") {
            "SSD NVMe".into()
        } else if !media.is_empty() && media != "Unspecified" {
            media.to_string()
        } else if !bus.is_empty() {
            bus.to_string()
        } else {
            "SSD".into()
        };
        let fs_name = d.file_system().to_string_lossy().to_string();
        out_disks.push(json!({
            "letter": letter,
            "drive": letter,
            "driveLetters": format!("{clean_letter}:"),
            "volumes": [{ "driveLetter": clean_letter, "fileSystem": fs_name, "healthStatus": "Healthy", "freeGB": free_gb, "totalGB": total_gb }],
            "model": model,
            "FriendlyName": model,
            "type": resolved_type,
            "mediaType": resolved_type,
            "MediaType": resolved_type,
            "busType": bus,
            "health": if health.eq_ignore_ascii_case("Healthy") { "Sain".into() } else { health.to_string() },
            "healthStatusText": if health.eq_ignore_ascii_case("Healthy") { "En bonne santé".into() } else { health.to_string() },
            "totalGB": total_gb,
            "sizeGB": total_gb,
            "usedGB": used_gb,
            "freeGB": free_gb,
            "usedPercent": if total_gb > 0.0 { ((used_gb / total_gb) * 100.0).round() as u32 } else { 0 },
            "isSystem": is_sys,
            "isSystemDisk": is_sys
        }));
    }

    json!({ "success": true, "disks": out_disks })
}

pub fn get_startup_items() -> Value {
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

    let mut items = Vec::new();
    let sources = [
        (HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", "HKCU"),
        (HKEY_LOCAL_MACHINE, r"Software\Microsoft\Windows\CurrentVersion\Run", "HKLM"),
    ];

    let approved_hkcu = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run")
        .ok();
    let approved_hklm = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run")
        .ok();

    for (hive, subkey, loc) in sources {
        let root = RegKey::predef(hive);
        let approved_ref = if loc == "HKLM" { &approved_hklm } else { &approved_hkcu };
        if let Ok(key) = root.open_subkey(subkey) {
            for (name, val) in key.enum_values().flatten() {
                let cmd = val.to_string();
                let mut enabled = true;
                if let Some(ak) = approved_ref {
                    if let Ok(raw) = ak.get_raw_value(&name) {
                        if let Some(first) = raw.bytes.first() {
                            if *first == 0x03 || *first == 0x01 {
                                enabled = false;
                            }
                        }
                    }
                }
                let cmd_lc = cmd.to_lowercase();
                let (publisher, impact, impact_label) = if cmd_lc.contains("discord") || cmd_lc.contains("steam") || cmd_lc.contains("epic") || cmd_lc.contains("riot") {
                    ("Application tierce", "h", "ÉLEVÉ")
                } else if cmd_lc.contains("microsoft") || cmd_lc.contains("onedrive") || cmd_lc.contains("windows") {
                    ("Microsoft", "l", "FAIBLE")
                } else if cmd_lc.contains("nvidia") || cmd_lc.contains("realtek") || cmd_lc.contains("intel") || cmd_lc.contains("amd") {
                    ("Pilote matériel", "l", "FAIBLE")
                } else {
                    ("Éditeur Windows", "m", "MOYEN")
                };
                items.push(json!({
                    "name": name,
                    "rawName": name,
                    "command": cmd,
                    "location": loc,
                    "publisher": publisher,
                    "impact": impact,
                    "impactLabel": impact_label,
                    "enabled": enabled
                }));
            }
        }
    }

    json!({ "success": true, "items": items })
}

pub fn set_startup_app_at_location(name: &str, enabled: bool, location: &str) -> Value {
    use winreg::RegKey;
    use winreg::RegValue;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RegType};

    let use_hklm = location.to_uppercase().contains("HKLM");
    let root = if use_hklm {
        RegKey::predef(HKEY_LOCAL_MACHINE)
    } else {
        RegKey::predef(HKEY_CURRENT_USER)
    };
    let Ok((key, _)) = root.create_subkey(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
    ) else {
        return json!({
            "success": false,
            "error": if use_hklm {
                "Droits administrateur requis pour modifier une entrée système (HKLM)."
            } else {
                "Accès registre StartupApproved refusé."
            }
        });
    };
    let flag: u8 = if enabled { 0x02 } else { 0x03 };
    let mut bytes = vec![0u8; 12];
    bytes[0] = flag;
    let val = RegValue {
        bytes: bytes.into(),
        vtype: RegType::REG_BINARY,
    };
    match key.set_raw_value(name, &val) {
        Ok(_) => json!({ "success": true, "name": name, "enabled": enabled }),
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

fn format_schedule_response(raw: Value) -> Value {
    let enabled = raw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let freq = raw.get("frequency").and_then(|v| v.as_str()).unwrap_or("weekly");
    let hour = raw.get("hour").and_then(|v| v.as_u64()).unwrap_or(3);
    let minute = raw.get("minute").and_then(|v| v.as_u64()).unwrap_or(0);
    let time_str = raw
        .get("time")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("{hour:02}:{minute:02}"));
    let day = raw.get("dayOfWeek").and_then(|v| v.as_u64()).unwrap_or(0);
    let clean_recycle = raw.get("cleanRecycleBin").and_then(|v| v.as_bool()).unwrap_or(false);
    let cats = raw.get("categories").cloned().unwrap_or_else(|| json!(["userTemp", "winTemp"]));
    let next_text = if enabled {
        match freq {
            "daily" => format!("Quotidien à {time_str}"),
            "monthly" => format!("Mensuel à {time_str}"),
            _ => format!("Hebdomadaire à {time_str}"),
        }
    } else {
        "Planification désactivée".into()
    };
    let sched = json!({
        "enabled": enabled,
        "frequency": freq,
        "dayOfWeek": day,
        "hour": hour,
        "minute": minute,
        "time": time_str,
        "cleanRecycleBin": clean_recycle,
        "categories": cats
    });
    json!({
        "success": true,
        "schedule": sched,
        "nextRun": { "formattedText": next_text }
    })
}

pub fn get_maintenance_schedule() -> Value {
    let p = profile::load_profile();
    let raw = p.get("maintenanceSchedule").cloned().unwrap_or_else(|| {
        json!({
            "enabled": false,
            "frequency": "weekly",
            "dayOfWeek": 0,
            "hour": 3,
            "minute": 0,
            "time": "03:00",
            "cleanRecycleBin": false,
            "categories": ["userTemp", "winTemp"]
        })
    });
    format_schedule_response(raw)
}

pub fn save_maintenance_schedule(schedule: Value) -> Value {
    profile::save_profile_patch(&json!({ "maintenanceSchedule": schedule }));
    format_schedule_response(schedule)
}
