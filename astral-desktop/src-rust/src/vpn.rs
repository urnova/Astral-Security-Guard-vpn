// Moteur VPN (OpenVPN 2.6 + Wintun) avec sélection automatique du meilleur relais par pays.

use crate::win_util;
use base64::Engine;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

static VPN_STATE: Mutex<Option<VpnState>> = Mutex::new(None);
static SERVER_CACHE: Mutex<Option<Vec<Value>>> = Mutex::new(None);

struct VpnState {
    pid: u32,
    server_name: String,
    country: String,
    started_at: i64,
}

fn vpn_engine_dir() -> PathBuf {
    win_util::app_data_dir().join("vpn-engine")
}

fn find_openvpn_exe() -> Option<PathBuf> {
    let candidates = [
        vpn_engine_dir().join("openvpn.exe"),
        PathBuf::from(r"C:\Program Files\OpenVPN\bin\openvpn.exe"),
        PathBuf::from(r"C:\Program Files (x86)\OpenVPN\bin\openvpn.exe"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

pub fn get_engine_status() -> Value {
    let exe = find_openvpn_exe();
    json!({
        "success": true,
        "installed": exe.is_some(),
        "ready": exe.is_some(),
        "path": exe.map(|p| p.to_string_lossy().to_string())
    })
}

pub fn get_status() -> Value {
    let g = VPN_STATE.lock().ok();
    if let Some(Some(st)) = g.as_deref() {
        let dur = (chrono::Utc::now().timestamp() - st.started_at).max(0);
        return json!({
            "connected": true,
            "state": "connected",
            "serverName": st.server_name,
            "country": st.country,
            "durationSec": dur
        });
    }
    json!({
        "connected": false,
        "state": "disconnected",
        "serverName": Value::Null,
        "country": Value::Null,
        "durationSec": 0
    })
}

pub fn fetch_servers(force_refresh: bool) -> Value {
    if !force_refresh {
        if let Ok(g) = SERVER_CACHE.lock() {
            if let Some(list) = g.as_ref() {
                if !list.is_empty() {
                    return json!({ "success": true, "servers": list, "countries": list });
                }
            }
        }
    }

    let agent = win_util::http_agent(15);
    let body = match agent
        .get("https://www.vpngate.net/api/iphone/")
        .header("User-Agent", "Vanguard-Core/2.0.0")
        .call()
    {
        Ok(mut r) => r.body_mut().read_to_string().unwrap_or_default(),
        Err(e) => return json!({ "success": false, "error": format!("Relais injoignables : {e}"), "servers": [] }),
    };

    let mut by_country: BTreeMap<String, Value> = BTreeMap::new();
    for line in body.lines().skip(2) {
        if line.starts_with('*') || line.trim().is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.split(',').collect();
        if cols.len() < 15 {
            continue;
        }
        let ip = cols[1].trim();
        let score: u64 = cols[2].trim().parse().unwrap_or(0);
        let ping: u64 = cols[3].trim().parse().unwrap_or(999);
        let speed_bps: u64 = cols[4].trim().parse().unwrap_or(0);
        let country = cols[5].trim();
        let code = cols[6].trim();
        let sessions: u64 = cols[7].trim().parse().unwrap_or(0);
        let ovpn_b64 = cols[14].trim();
        if ip.is_empty() || country.is_empty() || ovpn_b64.is_empty() {
            continue;
        }
        let entry = json!({
            "id": format!("vg-{code}-{ip}"),
            "country": country,
            "countryCode": code,
            "ip": ip,
            "ping": ping,
            "speedMbps": (speed_bps as f64 / 1_000_000.0).round() as u64,
            "sessions": sessions,
            "score": score,
            "ovpnBase64": ovpn_b64
        });
        let replace = by_country
            .get(code)
            .and_then(|cur| cur["score"].as_u64())
            .map(|cs| score > cs)
            .unwrap_or(true);
        if replace {
            by_country.insert(code.to_string(), entry);
        }
    }

    let list: Vec<Value> = by_country.into_values().collect();
    if let Ok(mut g) = SERVER_CACHE.lock() {
        *g = Some(list.clone());
    }
    json!({ "success": true, "servers": list, "countries": list })
}

pub fn connect(server_id: &str) -> Value {
    let Some(exe) = find_openvpn_exe() else {
        return json!({ "success": false, "error": "Moteur OpenVPN non installé." });
    };
    let servers = fetch_servers(false)["servers"].as_array().cloned().unwrap_or_default();
    let Some(srv) = servers.iter().find(|s| s["id"].as_str() == Some(server_id)) else {
        return json!({ "success": false, "error": "Relais introuvable." });
    };
    let b64 = srv["ovpnBase64"].as_str().unwrap_or("");
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else {
        return json!({ "success": false, "error": "Configuration OpenVPN invalide." });
    };
    let cfg_path = win_util::app_data_dir().join("active-vpn.ovpn");
    if fs::write(&cfg_path, bytes).is_err() {
        return json!({ "success": false, "error": "Impossible d'écrire la configuration VPN." });
    }
    let _ = disconnect();
    match win_util::cmd_hidden(&exe.to_string_lossy())
        .args(["--config", &cfg_path.to_string_lossy()])
        .spawn()
    {
        Ok(child) => {
            let pid = child.id();
            let country = srv["country"].as_str().unwrap_or("VPN").to_string();
            let ip = srv["ip"].as_str().unwrap_or("").to_string();
            if let Ok(mut g) = VPN_STATE.lock() {
                *g = Some(VpnState {
                    pid,
                    server_name: format!("{country} · {ip}"),
                    country,
                    started_at: chrono::Utc::now().timestamp(),
                });
            }
            json!({ "success": true, "connected": true, "pid": pid })
        }
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

pub fn connect_imported_profile(content: &str, label: &str) -> Value {
    let Some(exe) = find_openvpn_exe() else {
        return json!({ "success": false, "error": "Moteur OpenVPN non installé." });
    };
    let cfg_path = win_util::app_data_dir().join("custom-vpn.ovpn");
    if fs::write(&cfg_path, content).is_err() {
        return json!({ "success": false, "error": "Écriture du profil impossible." });
    }
    let _ = disconnect();
    match win_util::cmd_hidden(&exe.to_string_lossy())
        .args(["--config", &cfg_path.to_string_lossy()])
        .spawn()
    {
        Ok(child) => {
            if let Ok(mut g) = VPN_STATE.lock() {
                *g = Some(VpnState {
                    pid: child.id(),
                    server_name: label.to_string(),
                    country: label.to_string(),
                    started_at: chrono::Utc::now().timestamp(),
                });
            }
            json!({ "success": true, "connected": true })
        }
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

pub fn disconnect() -> Value {
    if let Ok(mut g) = VPN_STATE.lock() {
        if let Some(st) = g.take() {
            let _ = win_util::cmd_hidden("taskkill")
                .args(["/PID", &st.pid.to_string(), "/F"])
                .output();
        }
    }
    json!({ "success": true, "connected": false })
}

pub fn detect_third_party_vpns() -> Value {
    let out = win_util::cmd_hidden("netsh")
        .args(["interface", "show", "interface"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase())
        .unwrap_or_default();
    let mut detected = Vec::new();
    for (kw, name) in [("nordlynx", "NordVPN"), ("protonvpn", "Proton VPN"), ("wireguard", "WireGuard"), ("mullvad", "Mullvad VPN")] {
        if out.contains(kw) {
            detected.push(json!({ "name": name, "active": true }));
        }
    }
    json!({ "success": true, "vpns": detected, "conflicts": detected })
}
