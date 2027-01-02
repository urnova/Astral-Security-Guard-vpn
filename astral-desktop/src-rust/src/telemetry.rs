// Télémétrie système native Rust (sysinfo + Win32) — zéro boucle PowerShell.

use crate::win_util;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Mutex, OnceLock};
use sysinfo::{Disks, System};

static SYS: OnceLock<Mutex<System>> = OnceLock::new();
static LAST_CPU_SAMPLE: OnceLock<Mutex<(std::time::Instant, u32)>> = OnceLock::new();
static HW_CACHE: OnceLock<Mutex<Option<Value>>> = OnceLock::new();
static DISKS_CACHE: OnceLock<Mutex<Option<(i64, f64, f64, f64, Vec<Value>)>>> = OnceLock::new();
static GPU_UTIL: AtomicI32 = AtomicI32::new(-1);
static MAIN_VISIBLE: AtomicBool = AtomicBool::new(true);
static HAS_NVIDIA_SMI: OnceLock<bool> = OnceLock::new();

pub fn set_main_visible(visible: bool) {
    MAIN_VISIBLE.store(visible, Ordering::SeqCst);
}

fn has_nvidia_smi() -> bool {
    *HAS_NVIDIA_SMI.get_or_init(|| {
        win_util::cmd_hidden("nvidia-smi")
            .args(["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    })
}

fn sample_gpu_utilization() -> Option<i32> {
    if has_nvidia_smi() {
        if let Ok(out) = win_util::cmd_hidden("nvidia-smi")
            .args(["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"])
            .output()
        {
            if out.status.success() {
                let txt = String::from_utf8_lossy(&out.stdout);
                if let Some(first) = txt.lines().next() {
                    if let Ok(v) = first.trim().parse::<f64>() {
                        return Some(v.round().clamp(0.0, 100.0) as i32);
                    }
                }
            }
        }
    }
    let ps = "try { [math]::Round(((Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage' -ErrorAction SilentlyContinue).CounterSamples | Measure-Object -Property CookedValue -Sum).Sum) } catch { -1 }";
    win_util::run_ps(ps)
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok())
        .filter(|v| *v >= 0 && *v <= 100)
}

pub fn start_gpu_monitor() {
    std::thread::spawn(|| {
        // Préchauffe du cache matériel en arrière-plan pour ouverture instantanée des onglets
        let _ = get_hardware_info();
        loop {
            if MAIN_VISIBLE.load(Ordering::Relaxed) || crate::overlay::is_visible() {
                if let Some(v) = sample_gpu_utilization() {
                    GPU_UTIL.store(v, Ordering::Relaxed);
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(3));
        }
    });
}

fn sys_mutex() -> &'static Mutex<System> {
    SYS.get_or_init(|| {
        let mut s = System::new_all();
        s.refresh_cpu_usage();
        std::thread::sleep(std::time::Duration::from_millis(250));
        s.refresh_cpu_usage();
        s.refresh_memory();
        let initial_cpu = s.global_cpu_usage().clamp(0.0, 100.0).round() as u32;
        let cell = LAST_CPU_SAMPLE.get_or_init(|| Mutex::new((std::time::Instant::now(), initial_cpu)));
        if let Ok(mut g) = cell.lock() {
            *g = (std::time::Instant::now(), initial_cpu);
        }
        Mutex::new(s)
    })
}

pub fn get_metrics() -> Value {
    let mut sys = match sys_mutex().lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let cpu_cell = LAST_CPU_SAMPLE.get_or_init(|| Mutex::new((std::time::Instant::now(), 0)));
    let cpu_percent = {
        let mut last = cpu_cell.lock().unwrap_or_else(|e| e.into_inner());
        if last.0.elapsed() >= std::time::Duration::from_millis(400) {
            sys.refresh_cpu_usage();
            let val = sys.global_cpu_usage().clamp(0.0, 100.0).round() as u32;
            *last = (std::time::Instant::now(), val);
            val
        } else {
            last.1
        }
    };
    sys.refresh_memory();

    let ram_total = sys.total_memory();
    let ram_used = sys.used_memory();
    let ram_percent = if ram_total > 0 {
        ((ram_used as f64 / ram_total as f64) * 100.0).round() as u32
    } else {
        0
    };
    let cpu_cores = sys.cpus().len();
    let cpu_name = sys
        .cpus()
        .first()
        .map(|c| c.brand().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Processeur Windows".into());

    let now_ms = chrono::Utc::now().timestamp_millis();
    let (disk_used_gb, disk_free_gb, disk_total_gb, all_disks) = {
        let dcache = DISKS_CACHE.get_or_init(|| Mutex::new(None));
        let cached = dcache.lock().ok().and_then(|g| {
            g.as_ref().and_then(|(ts, u, f, t, arr)| {
                if now_ms - *ts < 10_000 {
                    Some((*u, *f, *t, arr.clone()))
                } else {
                    None
                }
            })
        });
        if let Some(vals) = cached {
            vals
        } else {
            let disks = Disks::new_with_refreshed_list();
            let mut du = 0.0f64;
            let mut df = 0.0f64;
            let mut dt = 0.0f64;
            let mut list = Vec::new();
            for d in disks.list() {
                let mount = d.mount_point().to_string_lossy().to_string();
                let total = d.total_space();
                let avail = d.available_space();
                let used = total.saturating_sub(avail);
                let t_gb = total as f64 / 1_073_741_824.0;
                let f_gb = avail as f64 / 1_073_741_824.0;
                let u_gb = used as f64 / 1_073_741_824.0;
                let pct = if total > 0 {
                    ((used as f64 / total as f64) * 100.0).round() as u32
                } else {
                    0
                };
                if mount.to_uppercase().starts_with("C:") {
                    dt = t_gb;
                    df = f_gb;
                    du = u_gb;
                }
                list.push(json!({
                    "letter": mount.trim_end_matches('\\'),
                    "label": d.name().to_string_lossy().to_string(),
                    "totalGB": (t_gb * 10.0).round() / 10.0,
                    "freeGB": (f_gb * 10.0).round() / 10.0,
                    "usedGB": (u_gb * 10.0).round() / 10.0,
                    "usedPercent": pct,
                    "fs": d.file_system().to_string_lossy().to_string()
                }));
            }
            if let Ok(mut g) = dcache.lock() {
                *g = Some((now_ms, du, df, dt, list.clone()));
            }
            (du, df, dt, list)
        }
    };

    let ram_total_gb = (ram_total as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
    let ram_used_gb = (ram_used as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
    let d_used_r = (disk_used_gb * 10.0).round() / 10.0;
    let d_free_r = (disk_free_gb * 10.0).round() / 10.0;
    let d_total_r = (disk_total_gb * 10.0).round() / 10.0;
    let disk_percent = if disk_total_gb > 0.0 {
        ((disk_used_gb / disk_total_gb) * 100.0).round() as u32
    } else {
        0
    };

    let cached_gpu = HW_CACHE
        .get()
        .and_then(|c| c.lock().ok())
        .and_then(|g| g.as_ref().and_then(|v| v["gpuName"].as_str().map(|s| s.to_string())))
        .unwrap_or_default();
    let uptime_sec = System::uptime();
    let uptime_hours = (uptime_sec as f64 / 3600.0 * 10.0).round() / 10.0;
    let gpu_u = GPU_UTIL.load(Ordering::Relaxed);
    let gpu_json = if gpu_u >= 0 { json!(gpu_u) } else { Value::Null };

    json!({
        "success": true,
        "data": {
            "cpuPercent": cpu_percent,
            "cpuCores": cpu_cores,
            "cpuName": cpu_name,
            "cpuModel": cpu_name,
            "gpuName": cached_gpu,
            "gpuUtilization": gpu_json,
            "ramPercent": ram_percent,
            // ramUsed / ramTotal exposés en Go pour SystemContext (ramUsed.toFixed(1) Go)
            "ramUsed": ram_used_gb,
            "ramTotal": ram_total_gb,
            "ramUsedBytes": ram_used,
            "ramTotalBytes": ram_total,
            "ramUsedGB": ram_used_gb,
            "ramTotalGB": ram_total_gb,
            "diskUsedGB": d_used_r,
            "diskFreeGB": d_free_r,
            "diskTotalGB": d_total_r,
            "diskPercent": disk_percent,
            "disks": all_disks,
            "uptimeSec": uptime_sec,
            "uptimeHours": uptime_hours
        },
        "cpuPercent": cpu_percent,
        "ramPercent": ram_percent,
        "ramUsedGB": ram_used_gb,
        "ramTotalGB": ram_total_gb,
        "diskFreeGB": d_free_r,
        "diskUsedGB": d_used_r,
        "diskTotalGB": d_total_r
    })
}

pub fn top_processes(limit: usize) -> Vec<Value> {
    let mut sys = match sys_mutex().lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let mut list: Vec<_> = sys.processes().iter().collect();
    list.sort_by(|a, b| b.1.memory().cmp(&a.1.memory()));
    list.into_iter()
        .take(limit)
        .map(|(pid, p)| {
            json!({
                "pid": pid.as_u32(),
                "name": p.name().to_string_lossy().to_string(),
                "memoryMB": (p.memory() as f64 / 1_048_576.0).round() as u64,
                "cpu": (p.cpu_usage() * 10.0).round() / 10.0,
            })
        })
        .collect()
}

pub fn kill_process(pid: u32) -> Value {
    let mut sys = match sys_mutex().lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let target = sysinfo::Pid::from_u32(pid);
    if let Some(p) = sys.process(target) {
        let name = p.name().to_string_lossy().to_string();
        if p.kill() {
            return json!({ "success": true, "pid": pid, "name": name });
        }
    }
    json!({ "success": false, "error": format!("Impossible d'arrêter le processus {pid}.") })
}

/// Libère la mémoire inactive (EmptyWorkingSet) en excluant les processus système critiques
/// et, optionnellement, le PID du jeu actif afin d'éviter tout stutter.
pub fn empty_working_sets() -> Value {
    empty_working_sets_excluding(None)
}

pub fn empty_working_sets_excluding(skip_pid: Option<u32>) -> Value {
    let before = get_metrics();
    let before_mb = before["data"]["ramUsedBytes"].as_u64().unwrap_or(0) / 1_048_576;

    let excluded = [
        "system",
        "registry",
        "smss.exe",
        "csrss.exe",
        "wininit.exe",
        "services.exe",
        "lsass.exe",
        "winlogon.exe",
        "dwm.exe",
        "vanguard-core.exe",
        "msedgewebview2.exe",
        "easyanticheat",
        "battleye",
        "vgk.sys",
    ];

    let mut trimmed = 0u32;
    let mut sys = match sys_mutex().lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let pids: Vec<(u32, String)> = sys
        .processes()
        .iter()
        .map(|(pid, p)| (pid.as_u32(), p.name().to_string_lossy().to_lowercase()))
        .collect();
    drop(sys);

    unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::ProcessStatus::K32EmptyWorkingSet;
        use windows::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_SET_QUOTA,
        };
        for (pid, name) in pids {
            if pid <= 4 || skip_pid == Some(pid) || excluded.iter().any(|e| name.contains(e)) {
                continue;
            }
            if let Ok(handle) = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA, false, pid) {
                if K32EmptyWorkingSet(handle).as_bool() {
                    trimmed += 1;
                }
                let _ = CloseHandle(handle);
            }
        }
    }

    let after = get_metrics();
    let after_mb = after["data"]["ramUsedBytes"].as_u64().unwrap_or(0) / 1_048_576;
    let freed_mb = before_mb.saturating_sub(after_mb);
    let freed_fmt = if freed_mb >= 1024 {
        format!("{:.2} Go", freed_mb as f64 / 1024.0)
    } else {
        format!("{freed_mb} Mo")
    };

    json!({
        "success": true,
        "freedMB": freed_mb,
        "freedFormatted": freed_fmt,
        "trimmedProcesses": trimmed,
        "beforeMB": before_mb,
        "afterMB": after_mb,
        "message": if freed_mb > 0 {
            format!("{freed_fmt} libérés sur {trimmed} processus.")
        } else {
            format!("Mémoire déjà optimisée ({trimmed} processus vérifiés).")
        }
    })
}

pub fn get_hardware_info() -> Value {
    let cell = HW_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cell.lock() {
        if let Some(cached) = guard.as_ref() {
            return cached.clone();
        }
    }

    let mut sys = match sys_mutex().lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    sys.refresh_cpu_all();
    sys.refresh_memory();
    let cpu_name = sys
        .cpus()
        .first()
        .map(|c| c.brand().trim().to_string())
        .unwrap_or_else(|| "Processeur Windows".into());
    let cpu_cores = sys.cpus().len();
    let ram_total_gb = (sys.total_memory() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
    let os_name = System::long_os_version().unwrap_or_else(|| "Windows".into());
    drop(sys);

    // Détection GPU (tous adaptateurs) + BIOS + Carte mère en un seul appel PowerShell caché
    let ps = r#"
$gpus = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object {
  @{
    name = "$($_.Name)"
    driverVersion = "$($_.DriverVersion)"
    driverDate = if($_.DriverDate){$_.DriverDate.ToString('dd/MM/yyyy')}else{''}
    vramGB = if($_.AdapterRAM){[math]::Round($_.AdapterRAM/1GB,1)}else{0}
  }
})
$bios = Get-CimInstance Win32_BIOS -ErrorAction SilentlyContinue | Select-Object -First 1 SMBIOSBIOSVersion, Manufacturer, ReleaseDate
$board = Get-CimInstance Win32_BaseBoard -ErrorAction SilentlyContinue | Select-Object -First 1 Product, Manufacturer
$bat = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1 EstimatedChargeRemaining
@{
  gpus = $gpus
  biosVersion = if($bios){"$($bios.SMBIOSBIOSVersion)"}else{''}
  biosDate = if($bios -and $bios.ReleaseDate){$bios.ReleaseDate.ToString('dd/MM/yyyy')}else{''}
  boardManufacturer = if($board){"$($board.Manufacturer)"}else{''}
  motherboard = if($board){"$($board.Manufacturer) $($board.Product)".Trim()}else{''}
  isLaptop = [bool]($null -ne $bat)
} | ConvertTo-Json -Depth 4 -Compress
"#;
    let extra: Value = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));

    let is_laptop = extra.get("isLaptop").and_then(|v| v.as_bool()).unwrap_or(false);
    let bios_ver = extra.get("biosVersion").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let bios_date = extra.get("biosDate").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let board_mfr = extra.get("boardManufacturer").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let board = extra.get("motherboard").and_then(|v| v.as_str()).unwrap_or("").to_string();

    let raw_gpus = extra
        .get("gpus")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut gpus: Vec<Value> = raw_gpus
        .into_iter()
        .filter_map(|g| {
            let name = g.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if name.is_empty() {
                return None;
            }
            let drv = g.get("driverVersion").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let drv_date = g.get("driverDate").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let vram = g.get("vramGB").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let lc = name.to_lowercase();
            let is_virtual = lc.contains("basic")
                || lc.contains("virtual")
                || lc.contains("parsec")
                || lc.contains("citrix")
                || lc.contains("rdp")
                || lc.contains("indirect");
            let (vendor, driver_url) = if lc.contains("nvidia") || lc.contains("geforce") || lc.contains("rtx") || lc.contains("gtx") {
                ("NVIDIA", "https://www.nvidia.com/fr-fr/drivers/")
            } else if lc.contains("amd") || lc.contains("radeon") {
                ("AMD", "https://www.amd.com/fr/support")
            } else if lc.contains("intel") {
                ("Intel", "https://www.intel.fr/content/www/fr/fr/download-center/home.html")
            } else {
                ("Autre", "")
            };
            Some(json!({
                "id": name.to_lowercase().replace(' ', "_"),
                "name": name,
                "manufacturer": vendor,
                "vendor": vendor,
                "driverVersion": drv,
                "driverVersionRaw": drv,
                "driverVersionDisplay": if drv.is_empty() { "Inconnue".to_string() } else { drv.clone() },
                "driverDate": drv_date,
                "vramGB": vram,
                "isPrimary": false,
                "isVirtual": is_virtual,
                "driverUrl": driver_url
            }))
        })
        .collect();

    // Sélectionner la carte dédiée (NVIDIA/AMD non virtuelle) comme principale
    let primary_idx = gpus
        .iter()
        .position(|g| {
            let v = g["vendor"].as_str().unwrap_or("");
            !g["isVirtual"].as_bool().unwrap_or(false) && (v == "NVIDIA" || v == "AMD")
        })
        .or_else(|| gpus.iter().position(|g| !g["isVirtual"].as_bool().unwrap_or(false)))
        .or_else(|| if gpus.is_empty() { None } else { Some(0) });
    if let Some(idx) = primary_idx {
        if let Some(o) = gpus[idx].as_object_mut() {
            o.insert("isPrimary".into(), json!(true));
        }
    }

    let primary = primary_idx.and_then(|i| gpus.get(i));
    let gpu_name = primary.and_then(|g| g["name"].as_str()).unwrap_or("").to_string();
    let gpu_driver = primary.and_then(|g| g["driverVersion"].as_str()).unwrap_or("").to_string();
    let gpu_vram = primary.and_then(|g| g["vramGB"].as_f64()).unwrap_or(0.0);
    let gpu_url = primary.and_then(|g| g["driverUrl"].as_str()).unwrap_or("").to_string();

    let info = json!({
        "success": true,
        "cpu": cpu_name,
        "cpuName": cpu_name,
        "cpuCores": cpu_cores,
        "ramTotalGB": ram_total_gb,
        "os": os_name,
        "gpu": gpu_name,
        "gpuName": gpu_name,
        "gpuDriver": gpu_driver,
        "gpuVramGB": gpu_vram,
        "biosVersion": bios_ver,
        "motherboard": board,
        "isLaptop": is_laptop,
        "hardware": {
            "cpuName": cpu_name,
            "cpuCores": cpu_cores,
            "ramGB": ram_total_gb,
            "gpu": gpu_name,
            "driverVersion": gpu_driver,
            "gpuUrl": gpu_url,
            "gpus": gpus,
            "motherboard": board,
            "motherboardManufacturer": board_mfr,
            "biosVersion": bios_ver,
            "biosDate": bios_date,
            "isLaptop": is_laptop,
            "os": os_name
        }
    });

    if let Ok(mut guard) = cell.lock() {
        *guard = Some(info.clone());
    }
    info
}

fn extract_guid_from_str(s: &str) -> Option<String> {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() < 36 {
        return None;
    }
    for i in 0..=chars.len() - 36 {
        let slice = &chars[i..i + 36];
        if slice[8] == '-'
            && slice[13] == '-'
            && slice[18] == '-'
            && slice[23] == '-'
            && slice.iter().enumerate().all(|(idx, c)| {
                matches!(idx, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit()
            })
        {
            return Some(slice.iter().collect::<String>().to_lowercase());
        }
    }
    None
}

pub fn get_power_plans() -> Value {
    let hw = get_hardware_info();
    let is_laptop = hw.get("isLaptop").and_then(|v| v.as_bool()).unwrap_or(false);

    // 1. CIM UTF-8 (fonctionne sur Windows français, anglais et toutes les locales sans casser les accents)
    let ps = "@(Get-CimInstance -Namespace root\\cimv2\\power -ClassName Win32_PowerPlan -ErrorAction SilentlyContinue | Select-Object InstanceID, ElementName, IsActive) | ConvertTo-Json -Compress";
    let mut plans = Vec::new();
    if let Ok(raw) = win_util::run_ps(ps) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let items: Vec<Value> = match val {
                Value::Array(a) => a,
                o if o.is_object() => vec![o],
                _ => vec![],
            };
            for it in items {
                let inst = it.get("InstanceID").and_then(|v| v.as_str()).unwrap_or("");
                let name = it.get("ElementName").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                let active = it.get("IsActive").and_then(|v| v.as_bool()).unwrap_or(false);
                if let Some(guid) = extract_guid_from_str(inst) {
                    plans.push(json!({ "guid": guid, "name": name, "active": active }));
                }
            }
        }
    }

    // 2. Fallback locale-agnostique sur `powercfg /list` (détection par motif UUID 36 chars)
    if plans.is_empty() {
        if let Ok(out) = win_util::run_output("powercfg", &["/list"]) {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if let Some(guid) = extract_guid_from_str(line) {
                    let active = line.trim_end().ends_with('*');
                    let name = line
                        .split('(')
                        .nth(1)
                        .and_then(|s| s.split(')').next())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| guid.clone());
                    plans.push(json!({ "guid": guid, "name": name, "active": active }));
                }
            }
        }
    }

    json!({ "success": true, "isLaptop": is_laptop, "plans": plans })
}

pub fn set_power_plan(guid: &str) -> Value {
    let clean: String = guid
        .chars()
        .filter(|c| c.is_ascii_hexdigit() || *c == '-')
        .collect();
    if clean.len() < 32 {
        return json!({ "success": false, "error": "GUID de plan invalide." });
    }
    match win_util::run_output("powercfg", &["/setactive", &clean]) {
        Ok(o) if o.status.success() => json!({ "success": true, "guid": clean }),
        _ => json!({ "success": false, "error": "Échec d'activation du plan d'alimentation." }),
    }
}

/// Normalise une version WDDM NVIDIA (`32.0.15.6636` -> `566.36`) pour comparaison exacte.
fn normalize_nvidia_driver_version(raw: &str) -> String {
    let parts: Vec<&str> = raw.trim().split('.').collect();
    if parts.len() == 4 {
        let p2 = parts[2];
        let p3 = parts[3];
        if p3.len() == 4 && p2.chars().all(|c| c.is_ascii_digit()) && p3.chars().all(|c| c.is_ascii_digit()) {
            let major_tail = p2.chars().last().unwrap_or('0');
            let combined = format!("{major_tail}{p3}");
            if combined.len() == 5 {
                let (int_part, frac_part) = combined.split_at(3);
                return format!("{int_part}.{frac_part}");
            }
        }
    }
    raw.trim().to_string()
}

pub fn check_gpu_driver_update(gpu_info: Option<&Value>) -> Value {
    let hw = get_hardware_info();
    let gpu_name = gpu_info
        .and_then(|g| g.get("gpuName").or_else(|| g.get("name")))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| hw["gpuName"].as_str().unwrap_or(""));
    let current = gpu_info
        .and_then(|g| g.get("driverVersion").or_else(|| g.get("gpuDriver")))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| hw["gpuDriver"].as_str().unwrap_or(""));

    let lower = gpu_name.to_lowercase();
    let vendor = if lower.contains("nvidia") || lower.contains("geforce") || lower.contains("rtx") || lower.contains("gtx") {
        "nvidia"
    } else if lower.contains("amd") || lower.contains("radeon") {
        "amd"
    } else if lower.contains("intel") {
        "intel"
    } else {
        "unknown"
    };

    if vendor == "nvidia" {
        let agent = win_util::http_agent(10);
        let url = "https://gfwsl.geforce.com/services_toolkit/services/com/nvidia/services/AjaxDriverService.php?func=DriverManualLookup&psid=127&pfid=995&osID=57&languageCode=1036&beta=0&isWHQL=1&dch=1&sort1=0&numberOfResults=1";
        if let Ok(mut resp) = agent.get(url).header("User-Agent", "Vanguard-Core/2.0.1").call() {
            if let Ok(data) = resp.body_mut().read_json::<Value>() {
                if let Some(info) = data.get("IDS").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|x| x.get("downloadInfo")) {
                    let latest = info["Version"].as_str().unwrap_or("").to_string();
                    let dl = info["DownloadURL"].as_str().unwrap_or("").to_string();
                    let rel = info["ReleaseDateTime"].as_str().unwrap_or("").to_string();
                    let norm_cur = normalize_nvidia_driver_version(current);
                    let cur_num = norm_cur.parse::<f64>().ok();
                    let lat_num = latest.parse::<f64>().ok();
                    let update_avail = match (cur_num, lat_num) {
                        (Some(c), Some(l)) => l > c + 0.001,
                        _ => !latest.is_empty() && !norm_cur.contains(&latest),
                    };
                    return json!({
                        "success": true,
                        "vendor": vendor,
                        "gpuName": gpu_name,
                        "currentVersion": norm_cur,
                        "rawCurrentVersion": current,
                        "latestVersion": latest,
                        "releaseDate": rel,
                        "downloadUrl": dl,
                        "updateAvailable": update_avail
                    });
                }
            }
        }
    }

    let portal = match vendor {
        "nvidia" => "https://www.nvidia.fr/drivers/",
        "amd" => "https://www.amd.com/fr/support",
        "intel" => "https://www.intel.fr/content/www/fr/fr/download-center/home.html",
        _ => "",
    };
    json!({
        "success": true,
        "vendor": vendor,
        "gpuName": gpu_name,
        "currentVersion": current,
        "updateAvailable": false,
        "portalUrl": portal
    })
}

pub fn download_gpu_driver<F: Fn(Value)>(download_url: &str, version: &str, emit_progress: F) -> Value {
    if !(download_url.starts_with("https://") && (download_url.contains("nvidia.com") || download_url.contains("amd.com") || download_url.contains("intel.com"))) {
        return json!({ "success": false, "error": "URL pilote GPU non autorisée (source officielle requise)." });
    }
    let dir = win_util::app_data_dir().join("drivers");
    let _ = std::fs::create_dir_all(&dir);
    let safe_ver: String = version.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '.').collect();
    let dest = dir.join(format!("gpu-driver-{safe_ver}.exe"));
    let part = dir.join(format!("gpu-driver-{safe_ver}.exe.part"));
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    let agent = ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_connect(Some(std::time::Duration::from_secs(15)))
        .timeout_recv_body(Some(std::time::Duration::from_secs(45)))
        .build()
        .new_agent();
    let Ok(mut resp) = agent.get(download_url).header("User-Agent", concat!("VanguardCore/", env!("CARGO_PKG_VERSION"))).call() else {
        return json!({ "success": false, "error": "Échec de téléchargement du pilote GPU." });
    };
    let total = resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    use std::io::{Read, Write};
    let mut reader = resp.body_mut().as_reader();
    let Ok(mut f) = std::fs::File::create(&part) else {
        return json!({ "success": false, "error": "Création fichier pilote impossible." });
    };
    let mut buf = [0u8; 32 * 1024];
    let mut dl = 0u64;
    let mut last = 0u8;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if f.write_all(&buf[..n]).is_err() {
                    let _ = std::fs::remove_file(&part);
                    return json!({ "success": false, "error": "Erreur d'écriture pilote." });
                }
                dl += n as u64;
                if total > 0 {
                    let pct = ((dl as f64 / total as f64) * 100.0).min(100.0) as u8;
                    if pct >= last + 2 || pct == 100 {
                        last = pct;
                        let transferred_mb = (dl as f64 / 1_048_576.0 * 10.0).round() / 10.0;
                        let total_mb = (total as f64 / 1_048_576.0 * 10.0).round() / 10.0;
                        emit_progress(json!({
                            "percent": pct,
                            "version": version,
                            "transferredMB": transferred_mb,
                            "totalMB": total_mb
                        }));
                    }
                }
            }
            Err(e) => {
                let _ = std::fs::remove_file(&part);
                return json!({ "success": false, "error": e.to_string() });
            }
        }
    }
    drop(f);
    let _ = std::fs::remove_file(&dest);
    if std::fs::rename(&part, &dest).is_err() {
        return json!({ "success": false, "error": "Finalisation fichier pilote impossible." });
    }
    json!({ "success": true, "filePath": dest.to_string_lossy().to_string(), "sizeBytes": dl })
}

pub fn launch_gpu_driver_installer(file_path: &str) -> Value {
    let dir = win_util::app_data_dir().join("drivers");
    let target = std::path::Path::new(file_path);
    if !target.is_file() || !target.to_string_lossy().to_lowercase().starts_with(&dir.to_string_lossy().to_lowercase()) {
        return json!({ "success": false, "error": "Fichier installateur GPU invalide ou hors dossier drivers." });
    }
    match win_util::cmd_hidden(file_path).spawn() {
        Ok(_) => json!({ "success": true }),
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_nvidia_wddm_driver_version() {
        assert_eq!(normalize_nvidia_driver_version("32.0.15.6636"), "566.36");
        assert_eq!(normalize_nvidia_driver_version("31.0.15.5186"), "551.86");
        assert_eq!(normalize_nvidia_driver_version("566.36"), "566.36");
    }
}

