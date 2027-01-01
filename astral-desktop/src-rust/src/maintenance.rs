// Maintenance disque, santé des lecteurs, démarrage Windows (winreg natif) et planification.

use crate::{profile, win_util};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use sysinfo::Disks;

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

fn delete_folder_contents(path: &Path) -> (u64, u64) {
    let mut freed = 0u64;
    let mut removed = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            let sz = meta.len();
            if fs::remove_file(&p).is_ok() {
                freed = freed.saturating_add(sz);
                removed += 1;
            }
        } else if meta.is_dir() {
            let (sz, cnt) = folder_size_bytes(&p, 4);
            if fs::remove_dir_all(&p).is_ok() {
                freed = freed.saturating_add(sz);
                removed += cnt;
            }
        }
    }
    (freed, removed)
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

pub fn analyze_disk_cleanup() -> Value {
    let targets = [
        ("temp_user", "Fichiers temporaires utilisateur (%TEMP%)", "Fichiers temporaires de la session utilisateur.", user_temp_dir(), true),
        ("temp_system", "Fichiers temporaires système (C:\\Windows\\Temp)", "Données temporaires du système et des installations.", windows_temp_dir(), true),
        ("win_logs", "Journaux système (C:\\Windows\\Logs)", "Journaux de diagnostic Windows. Nettoyage facultatif.", windows_logs_dir(), false),
        ("dx_cache", "Cache de shaders DirectX (D3DSCache)", "Cache régénéré automatiquement par les jeux.", dx_cache_dir(), false),
    ];

    let mut items = Vec::new();
    let mut total_bytes = 0u64;
    for (id, label, desc, dir, default_checked) in targets {
        let (bytes, files) = folder_size_bytes(&dir, 4);
        total_bytes = total_bytes.saturating_add(bytes);
        items.push(json!({
            "id": id,
            "name": label,
            "label": label,
            "description": desc,
            "sizeBytes": bytes,
            "sizeMB": (bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0,
            "fileCount": files,
            "defaultChecked": default_checked,
            "path": dir.to_string_lossy().to_string()
        }));
    }

    json!({
        "success": true,
        "items": items,
        "totalBytes": total_bytes,
        "totalMB": (total_bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0
    })
}

pub fn run_disk_cleanup(params: Option<&Value>) -> Value {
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
        .unwrap_or(false);

    let mut freed_bytes = 0u64;
    let mut removed_files = 0u64;

    for id in &ids {
        let dir = match id.as_str() {
            "temp_user" => Some(user_temp_dir()),
            "temp_system" => Some(windows_temp_dir()),
            "win_logs" => Some(windows_logs_dir()),
            "dx_cache" => Some(dx_cache_dir()),
            _ => None,
        };
        if let Some(d) = dir {
            let (f, r) = delete_folder_contents(&d);
            freed_bytes = freed_bytes.saturating_add(f);
            removed_files += r;
        }
    }

    if empty_recycle || ids.iter().any(|i| i == "recycle_bin") {
        let _ = win_util::run_ps("Clear-RecycleBin -Force -ErrorAction SilentlyContinue");
    }

    let freed_mb = (freed_bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0;
    json!({
        "success": true,
        "freedBytes": freed_bytes,
        "freedMB": freed_mb,
        "removedFiles": removed_files,
        "message": format!("{freed_mb} Mo libérés ({removed_files} fichiers nettoyés).")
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
        let tmp = PathBuf::from(format!("{letter}:\\Temp"));
        if tmp.exists() {
            let (b, f) = folder_size_bytes(&tmp, 3);
            bytes += b;
            files += f;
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

pub fn clean_disk_junk(drive_letter: &str, empty_recycle: bool) -> Value {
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
        return run_disk_cleanup(Some(&p));
    }
    let mut freed = 0u64;
    let mut removed = 0u64;
    let tmp = PathBuf::from(format!("{letter}:\\Temp"));
    if tmp.exists() {
        let (b, f) = delete_folder_contents(&tmp);
        freed += b;
        removed += f;
    }
    if empty_recycle {
        let _ = win_util::run_ps(&format!(
            "Clear-RecycleBin -DriveLetter '{letter}' -Force -ErrorAction SilentlyContinue"
        ));
    }
    let mb = (freed as f64 / 1_048_576.0 * 10.0).round() / 10.0;
    json!({
        "success": true,
        "drive": format!("{letter}:"),
        "freedBytes": freed,
        "freedMB": mb,
        "removedFiles": removed
    })
}

pub fn get_disk_health() -> Value {
    let disks = Disks::new_with_refreshed_list();
    let ps = r#"
Get-PhysicalDisk -ErrorAction SilentlyContinue | ForEach-Object {
  @{
    friendlyName = $_.FriendlyName
    mediaType = "$($_.MediaType)"
    busType = "$($_.BusType)"
    healthStatus = "$($_.HealthStatus)"
    sizeGB = [math]::Round($_.Size/1GB, 1)
  }
} | ConvertTo-Json -Compress
"#;
    let phys_json: Vec<Value> = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .map(|v| match v {
            Value::Array(a) => a,
            other if other.is_object() => vec![other],
            _ => vec![],
        })
        .unwrap_or_default();

    let mut out_disks = Vec::new();
    for (idx, d) in disks.list().iter().enumerate() {
        let letter = d.mount_point().to_string_lossy().trim_end_matches('\\').to_string();
        let total_gb = (d.total_space() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
        let free_gb = (d.available_space() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
        let used_gb = ((total_gb - free_gb).max(0.0) * 10.0).round() / 10.0;
        let phys = phys_json.get(idx);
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
        out_disks.push(json!({
            "letter": letter,
            "drive": letter,
            "model": model,
            "type": if bus.eq_ignore_ascii_case("NVMe") { "SSD NVMe".into() } else { media.to_string() },
            "health": if health.eq_ignore_ascii_case("Healthy") { "Sain".into() } else { health.to_string() },
            "totalGB": total_gb,
            "usedGB": used_gb,
            "freeGB": free_gb,
            "usedPercent": if total_gb > 0.0 { ((used_gb / total_gb) * 100.0).round() as u32 } else { 0 },
            "isSystem": letter.eq_ignore_ascii_case("C:")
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

    for (hive, subkey, loc) in sources {
        let root = RegKey::predef(hive);
        if let Ok(key) = root.open_subkey(subkey) {
            for (name, val) in key.enum_values().flatten() {
                let cmd = val.to_string();
                let mut enabled = true;
                if let Some(ref ak) = approved_hkcu {
                    if let Ok(raw) = ak.get_raw_value(&name) {
                        if let Some(first) = raw.bytes.first() {
                            if *first == 0x03 || *first == 0x01 {
                                enabled = false;
                            }
                        }
                    }
                }
                items.push(json!({
                    "name": name,
                    "rawName": name,
                    "command": cmd,
                    "location": loc,
                    "enabled": enabled
                }));
            }
        }
    }

    json!({ "success": true, "items": items })
}

pub fn set_startup_app(name: &str, enabled: bool) -> Value {
    use winreg::RegKey;
    use winreg::RegValue;
    use winreg::enums::{HKEY_CURRENT_USER, RegType};

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok((key, _)) = hkcu.create_subkey(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
    ) else {
        return json!({ "success": false, "error": "Accès registre StartupApproved refusé." });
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

pub fn get_maintenance_schedule() -> Value {
    let p = profile::load_profile();
    p.get("maintenanceSchedule")
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "enabled": false,
                "frequency": "weekly",
                "dayOfWeek": 0,
                "hour": 3,
                "minute": 0,
                "categories": ["temp_user", "temp_system"]
            })
        })
}

pub fn save_maintenance_schedule(schedule: Value) -> Value {
    profile::save_profile_patch(&json!({ "maintenanceSchedule": schedule }));
    json!({ "success": true, "schedule": schedule })
}
