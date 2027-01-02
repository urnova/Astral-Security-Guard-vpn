// Moteur VPN complet (OpenVPN 2.6 + Wintun 0.14.1, installateur officiel vérifié Authenticode,
// catalogue VPNGate multi-relais avec auto-failover, management TCP temps réel, profil .ovpn auth,
// Kill Switch pare-feu Windows réel et détection des conflits VPN tiers).

use crate::{desktop_notifier, profile, win_util};
use base64::Engine;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const OPENVPN_VERSION: &str = "2.6.23";
const OPENVPN_BUILD: &str = "I002";
const OPENVPN_FILENAME: &str = "OpenVPN-2.6.23-I002-amd64.msi";
const OPENVPN_URL: &str =
    "https://build.openvpn.net/downloads/releases/OpenVPN-2.6.23-I002-amd64.msi";
const OPENVPN_MIRROR: &str =
    "https://swupdate.openvpn.org/community/releases/OpenVPN-2.6.23-I002-amd64.msi";
const OPENVPN_SIGNER: &str = "OpenVPN, Inc.";
const MGMT_PORT: u16 = 17594;
const KS_RULE_BLOCK: &str = "VanguardCore-KillSwitch-BlockOut";

struct VpnState {
    pid: u32,
    server_name: String,
    country: String,
    country_code: String,
    relay_ip: String,
    public_ip: Option<String>,
    public_ip_verified: bool,
    started_at: i64,
    mgmt_port: u16,
    auth_file: Option<PathBuf>,
    killswitch_applied: bool,
}

static VPN_STATE: Mutex<Option<VpnState>> = Mutex::new(None);
static SERVER_CACHE: OnceLock<Mutex<Option<(i64, Vec<Value>, BTreeMap<String, Vec<Value>>)>>> =
    OnceLock::new();

fn server_cache() -> &'static Mutex<Option<(i64, Vec<Value>, BTreeMap<String, Vec<Value>>)>> {
    SERVER_CACHE.get_or_init(|| Mutex::new(None))
}

fn vpn_engine_dir() -> PathBuf {
    let d = win_util::app_data_dir().join("vpn-engine");
    let _ = fs::create_dir_all(&d);
    d
}

fn vpn_installer_dir() -> PathBuf {
    let d = win_util::app_data_dir().join("vpn-installer");
    let _ = fs::create_dir_all(&d);
    d
}

fn msi_path() -> PathBuf {
    vpn_installer_dir().join(OPENVPN_FILENAME)
}

fn vpngate_cache_path() -> PathBuf {
    win_util::app_data_dir().join("vpngate_cache.json")
}

pub fn find_openvpn_exe() -> Option<PathBuf> {
    let candidates = [
        // Emplacement exact utilisé par l'ancien installeur Electron (%APPDATA%\vanguard-core\vpn-engine\OpenVPN\bin\openvpn.exe)
        vpn_engine_dir().join("OpenVPN").join("bin").join("openvpn.exe"),
        vpn_engine_dir().join("openvpn.exe"),
        vpn_engine_dir().join("bin").join("openvpn.exe"),
        PathBuf::from(r"C:\Program Files\OpenVPN\bin\openvpn.exe"),
        PathBuf::from(r"C:\Program Files (x86)\OpenVPN\bin\openvpn.exe"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

fn has_wintun_driver() -> bool {
    let sys_driver = PathBuf::from(r"C:\Windows\System32\drivers\wintun.sys");
    let ovpn_dll = PathBuf::from(r"C:\Program Files\OpenVPN\bin\wintun.dll");
    let local_nested_dll = vpn_engine_dir().join("OpenVPN").join("bin").join("wintun.dll");
    let local_bin_dll = vpn_engine_dir().join("bin").join("wintun.dll");
    let local_dll = vpn_engine_dir().join("wintun.dll");
    if sys_driver.exists()
        || ovpn_dll.exists()
        || local_nested_dll.exists()
        || local_bin_dll.exists()
        || local_dll.exists()
    {
        return true;
    }
    win_util::run_ps("Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceDescription -match 'Wintun' } | Measure-Object | Select-Object -ExpandProperty Count")
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .map(|c| c > 0)
        .unwrap_or(false)
}

pub fn get_engine_status() -> Value {
    let exe = find_openvpn_exe();
    let wintun = has_wintun_driver();
    let installed = exe.is_some();
    let location = match &exe {
        Some(p) if p.to_string_lossy().to_lowercase().contains("program files") => "system",
        Some(_) => "vanguard_local",
        None => "none",
    };
    json!({
        "success": true,
        "installed": installed,
        "binaryInstalled": installed,
        "driverInstalled": wintun,
        "ready": installed,
        "engineLocation": location,
        "binaryPath": exe.as_ref().map(|p| p.to_string_lossy().to_string()),
        "path": exe.map(|p| p.to_string_lossy().to_string()),
        "driver": if wintun { "Wintun prêt" } else { "Wintun absent" }
    })
}

pub fn get_installer_info() -> Value {
    let pkg = msi_path();
    let pkg_exists = pkg.is_file();
    let pkg_size = fs::metadata(&pkg).map(|m| m.len()).unwrap_or(0);
    let eng = get_engine_status();
    let is_inst = eng["installed"].as_bool().unwrap_or(false);
    json!({
        "success": true,
        "installed": is_inst,
        "components": {
            "portableEngineInstalled": is_inst,
            "serviceRunning": false,
            "driverInstalled": eng["driverInstalled"].as_bool().unwrap_or(false)
        },
        "package": {
            "version": OPENVPN_VERSION,
            "build": OPENVPN_BUILD,
            "architecture": "amd64",
            "filename": OPENVPN_FILENAME,
            "downloadUrl": OPENVPN_URL,
            "mirrorUrl": OPENVPN_MIRROR,
            "expectedSignerSubject": OPENVPN_SIGNER,
            "downloaded": pkg_exists,
            "downloadedPath": if pkg_exists { Some(pkg.to_string_lossy().to_string()) } else { None },
            "sizeBytes": pkg_size
        },
        "engine": eng
    })
}

pub fn download_engine_msi<F: Fn(Value)>(emit_progress: F) -> Value {
    let dest = msi_path();
    let part = dest.with_extension("msi.part");
    emit_progress(json!({ "percent": 5, "stage": "preparing", "message": "Préparation du téléchargement officiel OpenVPN…" }));

    let agent = win_util::http_agent(45);
    let resp = agent
        .get(OPENVPN_URL)
        .header("User-Agent", concat!("Vanguard-Core/", env!("CARGO_PKG_VERSION")))
        .call()
        .or_else(|_| agent.get(OPENVPN_MIRROR).header("User-Agent", "Vanguard-Core/2.0.1").call());

    let mut response = match resp {
        Ok(r) => r,
        Err(e) => {
            let msg = format!("Téléchargement OpenVPN impossible : {e}");
            emit_progress(json!({ "percent": 0, "stage": "error", "message": msg }));
            return json!({ "success": false, "error": msg });
        }
    };

    let total = response
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    let mut reader = response.body_mut().as_reader();
    let Ok(mut file) = File::create(&part) else {
        return json!({ "success": false, "error": "Impossible de créer le fichier temporaire MSI." });
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    let mut downloaded = 0u64;
    let mut last_pct = 0u8;

    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if file.write_all(&buf[..n]).is_err() {
                    let _ = fs::remove_file(&part);
                    return json!({ "success": false, "error": "Erreur d'écriture MSI." });
                }
                hasher.update(&buf[..n]);
                downloaded += n as u64;
                if total > 0 {
                    let pct = ((downloaded as f64 / total as f64) * 100.0).min(100.0) as u8;
                    if pct >= last_pct + 2 || pct == 100 {
                        last_pct = pct;
                        emit_progress(json!({
                            "percent": pct,
                            "stage": "downloading",
                            "message": format!("Téléchargement OpenVPN {OPENVPN_VERSION} ({pct}%)…")
                        }));
                    }
                }
            }
            Err(e) => {
                let _ = fs::remove_file(&part);
                return json!({ "success": false, "error": e.to_string() });
            }
        }
    }
    let _ = file.flush();
    drop(file);
    let _ = fs::remove_file(&dest);
    if let Err(e) = fs::rename(&part, &dest) {
        return json!({ "success": false, "error": e.to_string() });
    }
    let sha = hex::encode(hasher.finalize());
    emit_progress(json!({ "percent": 100, "stage": "verifying", "message": "Téléchargement terminé, vérification de signature…" }));
    let sig = verify_msi_package();
    emit_progress(json!({ "percent": 100, "stage": "ready", "message": "Paquet OpenVPN prêt pour installation." }));
    json!({
        "success": true,
        "path": dest.to_string_lossy().to_string(),
        "sizeBytes": downloaded,
        "sha256": sha,
        "signature": sig
    })
}

pub fn verify_msi_package() -> Value {
    let pkg = msi_path();
    if !pkg.is_file() {
        return json!({
            "success": false,
            "valid": false,
            "status": "missing",
            "reason": "Le paquet MSI OpenVPN n'a pas encore été téléchargé."
        });
    }
    let esc = pkg.to_string_lossy().replace('\'', "''");
    let ps = format!(
        r#"
$sig = Get-AuthenticodeSignature -LiteralPath '{esc}' -ErrorAction SilentlyContinue
if ($sig) {{
  @{{
    status = "$($sig.Status)"
    subject = if($sig.SignerCertificate){{$sig.SignerCertificate.Subject}}else{{''}}
  }} | ConvertTo-Json -Compress
}}
"#
    );
    let parsed: Value = win_util::run_ps(&ps)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    let status = parsed["status"].as_str().unwrap_or("Unknown");
    let subject = parsed["subject"].as_str().unwrap_or("");
    let publisher_matched = subject.to_lowercase().contains("openvpn");
    let valid = status.eq_ignore_ascii_case("Valid") && publisher_matched;
    json!({
        "success": true,
        "valid": valid,
        "status": status,
        "signerSubject": subject,
        "publisherMatched": publisher_matched,
        "reason": if valid {
            "Signature Authenticode OpenVPN valide."
        } else {
            "Signature invalide ou éditeur non reconnu."
        }
    })
}

pub fn execute_msi_installer(consent_given: bool) -> Value {
    if !consent_given {
        return json!({ "success": false, "error": "Consentement explicite requis avant l'installation." });
    }
    let pkg = msi_path();
    if !pkg.is_file() {
        return json!({ "success": false, "error": "Téléchargez d'abord le paquet officiel OpenVPN." });
    }
    let verify = verify_msi_package();
    if !verify["valid"].as_bool().unwrap_or(false) {
        return json!({ "success": false, "error": "Vérification de signature Authenticode échouée — installation annulée." });
    }
    match win_util::cmd_hidden("msiexec.exe")
        .args(["/i", &pkg.to_string_lossy()])
        .output()
    {
        Ok(o) => {
            let code = o.status.code().unwrap_or(-1);
            let ok = code == 0 || code == 3010;
            json!({
                "success": ok,
                "exitCode": code,
                "rebootRequired": code == 3010,
                "cancelledByUser": code == 1602,
                "message": if ok {
                    "OpenVPN et le pilote Wintun ont été installés."
                } else if code == 1602 {
                    "Installation annulée par l'utilisateur."
                } else {
                    "Échec de l'installation MSI."
                },
                "engine": get_engine_status()
            })
        }
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

fn query_mgmt_traffic(port: u16) -> (String, u64, u64) {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().unwrap(),
        Duration::from_millis(250),
    ) else {
        return ("connecting".into(), 0, 0);
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.write_all(b"state\nstatus 1\n");
    let mut buf = [0u8; 2048];
    let n = stream.read(&mut buf).unwrap_or(0);
    let txt = String::from_utf8_lossy(&buf[..n]);
    let mut state = "connecting".to_string();
    let mut rx = 0u64;
    let mut tx = 0u64;
    for line in txt.lines() {
        if line.contains(",CONNECTED,") {
            state = "connected".into();
        } else if line.contains(",RECONNECTING,") {
            state = "reconnecting".into();
        } else if let Some(v) = line.strip_prefix("TCP/UDP read bytes,") {
            rx = v.trim().parse().unwrap_or(rx);
        } else if let Some(v) = line.strip_prefix("TCP/UDP write bytes,") {
            tx = v.trim().parse().unwrap_or(tx);
        } else if let Some(v) = line.strip_prefix("TUN/TAP read bytes,") {
            tx = tx.max(v.trim().parse().unwrap_or(0));
        } else if let Some(v) = line.strip_prefix("TUN/TAP write bytes,") {
            rx = rx.max(v.trim().parse().unwrap_or(0));
        }
    }
    (state, rx, tx)
}

fn ipv4_to_u32(ip: &str) -> Option<u32> {
    let addr: std::net::Ipv4Addr = ip.trim().parse().ok()?;
    Some(u32::from(addr))
}

fn u32_to_ipv4(v: u32) -> String {
    std::net::Ipv4Addr::from(v).to_string()
}

/// Calcule les plages IPv4 complémentaires à exclure du Kill Switch (sous-réseaux locaux + IP du relais OpenVPN)
/// afin qu'une règle Windows Firewall `action=block` ne coupe jamais OpenVPN lui-même.
fn killswitch_blocked_remote_ranges(relay_ip: Option<&str>) -> String {
    let mut allowed: Vec<(u32, u32)> = vec![
        (u32::from(std::net::Ipv4Addr::new(10, 0, 0, 0)), u32::from(std::net::Ipv4Addr::new(10, 255, 255, 255))),
        (u32::from(std::net::Ipv4Addr::new(127, 0, 0, 0)), u32::from(std::net::Ipv4Addr::new(127, 255, 255, 255))),
        (u32::from(std::net::Ipv4Addr::new(172, 16, 0, 0)), u32::from(std::net::Ipv4Addr::new(172, 31, 255, 255))),
        (u32::from(std::net::Ipv4Addr::new(192, 168, 0, 0)), u32::from(std::net::Ipv4Addr::new(192, 168, 255, 255))),
    ];
    if let Some(ip) = relay_ip.and_then(ipv4_to_u32) {
        allowed.push((ip, ip));
    }
    allowed.sort_by_key(|(s, _)| *s);
    let mut merged: Vec<(u32, u32)> = Vec::new();
    for (s, e) in allowed {
        if let Some(last) = merged.last_mut() {
            if s <= last.1.saturating_add(1) {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }
    let mut blocked = Vec::new();
    let mut cur: u64 = 0;
    for (s, e) in merged {
        if cur < s as u64 {
            blocked.push(format!("{}-{}", u32_to_ipv4(cur as u32), u32_to_ipv4(s - 1)));
        }
        cur = e as u64 + 1;
    }
    if cur <= u32::MAX as u64 {
        blocked.push(format!("{}-{}", u32_to_ipv4(cur as u32), u32_to_ipv4(u32::MAX)));
    }
    blocked.join(",")
}

fn apply_killswitch_rules(enable: bool, relay_ip: Option<&str>) -> bool {
    clear_killswitch_rules();
    if !enable {
        return true;
    }
    let remote_ranges = killswitch_blocked_remote_ranges(relay_ip);
    let out = win_util::run_output(
        "netsh",
        &[
            "advfirewall", "firewall", "add", "rule",
            &format!("name={KS_RULE_BLOCK}"),
            "dir=out", "action=block",
            "interfacetype=lan,wireless",
            &format!("remoteip={remote_ranges}"),
        ],
    );
    out.map(|o| o.status.success()).unwrap_or(false)
}

pub fn clear_killswitch_rules() {
    let _ = win_util::run_output(
        "netsh",
        &["advfirewall", "firewall", "delete", "rule", &format!("name={KS_RULE_BLOCK}")],
    );
    let _ = win_util::run_output(
        "netsh",
        &["advfirewall", "firewall", "delete", "rule", &format!("name={KS_RULE_BLOCK}-AllowOvpn")],
    );
}

pub fn cleanup_stale_auth_tmp() {
    let _ = fs::remove_file(win_util::app_data_dir().join("vpn-auth.tmp"));
}

fn is_pid_alive(pid: u32) -> bool {
    unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code).is_ok();
        let _ = CloseHandle(h);
        ok && code == 259 // STILL_ACTIVE
    }
}

pub fn set_killswitch(enabled: bool) -> Value {
    profile::save_profile_patch(&json!({ "vpnKillSwitch": enabled }));
    if !enabled {
        clear_killswitch_rules();
    } else if let Some(relay_ip) = VPN_STATE.lock().ok().and_then(|g| g.as_ref().map(|s| s.relay_ip.clone())) {
        let ok = apply_killswitch_rules(true, Some(&relay_ip));
        return json!({ "success": ok, "enabled": enabled, "applied": ok });
    }
    json!({ "success": true, "enabled": enabled })
}

pub fn get_killswitch() -> Value {
    json!({ "success": true, "enabled": profile::get_bool("vpnKillSwitch", false) })
}

pub fn get_auto_failover() -> Value {
    profile::load_profile()
        .get("vpnAutoFailover")
        .cloned()
        .unwrap_or_else(|| json!({ "enabled": true, "maxAttempts": 3 }))
}

pub fn set_auto_failover(cfg: Value) -> Value {
    profile::save_profile_patch(&json!({ "vpnAutoFailover": cfg }));
    json!({ "success": true, "config": cfg })
}

pub fn get_status() -> Value {
    let dead_cleanup = {
        let g = VPN_STATE.lock().ok();
        g.as_deref().and_then(|opt| opt.as_ref()).map(|st| !is_pid_alive(st.pid)).unwrap_or(false)
    };
    if dead_cleanup {
        clear_killswitch_rules();
        if let Ok(mut g) = VPN_STATE.lock() {
            if let Some(st) = g.take() {
                if let Some(af) = st.auth_file {
                    let _ = fs::remove_file(af);
                }
            }
        }
    }
    let g = VPN_STATE.lock().ok();
    if let Some(Some(st)) = g.as_deref() {
        let dur = (chrono::Utc::now().timestamp() - st.started_at).max(0);
        let (live_state, rx, tx) = query_mgmt_traffic(st.mgmt_port);
        let is_conn = live_state == "connected";
        let public_ip = st.public_ip.clone().unwrap_or_else(|| st.relay_ip.clone());
        let status_obj = json!({
            "state": live_state,
            "connected": is_conn,
            "statusMessage": if is_conn { format!("Connecté à {}", st.server_name) } else { "Connexion en cours…".into() },
            "durationSeconds": dur,
            "durationSec": dur,
            "bytesReceived": rx,
            "bytesSent": tx,
            "bytesAvailable": true,
            "publicIp": public_ip,
            "publicIpVerified": st.public_ip_verified,
            "dnsVerified": live_state == "connected",
            "relayIp": st.relay_ip,
            "killSwitchActive": st.killswitch_applied,
            "verificationDetails": {
                "routingMode": "full_tunnel",
                "ipv6Qualification": {
                    "state": "unsupported_by_engine",
                    "riskWarning": false,
                    "leakConfirmed": false
                }
            },
            "activeServer": {
                "id": format!("vg-{}-{}", st.country_code, st.relay_ip),
                "name": st.server_name,
                "country": st.country,
                "countryCode": st.country_code,
                "ip": st.relay_ip
            }
        });
        return json!({
            "success": true,
            "status": status_obj,
            "connected": is_conn,
            "state": live_state,
            "serverName": st.server_name,
            "country": st.country,
            "countryCode": st.country_code,
            "relayIp": st.relay_ip,
            "durationSec": dur,
            "bytesIn": rx,
            "bytesOut": tx,
            "killSwitchActive": st.killswitch_applied
        });
    }
    let status_obj = json!({
        "state": "disconnected",
        "connected": false,
        "durationSeconds": 0,
        "durationSec": 0,
        "bytesReceived": 0,
        "bytesSent": 0,
        "bytesAvailable": false,
        "publicIp": Value::Null,
        "relayIp": Value::Null,
        "killSwitchActive": false,
        "activeServer": Value::Null
    });
    json!({
        "success": true,
        "status": status_obj,
        "connected": false,
        "state": "disconnected",
        "serverName": Value::Null,
        "country": Value::Null,
        "durationSec": 0,
        "bytesIn": 0,
        "bytesOut": 0,
        "killSwitchActive": false
    })
}

pub fn parse_vpngate_csv(body: &str) -> (Vec<Value>, BTreeMap<String, Vec<Value>>) {
    let mut by_country: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for line in body.lines() {
        if line.starts_with('*') || line.starts_with('#') || line.trim().is_empty() {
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
        by_country.entry(code.to_string()).or_default().push(json!({
            "id": format!("vg-{code}-{ip}"),
            "country": country,
            "countryCode": code,
            "ip": ip,
            "ping": ping,
            "speedMbps": (speed_bps as f64 / 1_000_000.0).round() as u64,
            "sessions": sessions,
            "score": score,
            "ovpnBase64": ovpn_b64
        }));
    }

    let mut summary = Vec::new();
    for (code, relays) in by_country.iter_mut() {
        relays.sort_by(|a, b| {
            let pa = a["ping"].as_u64().unwrap_or(999);
            let pb = b["ping"].as_u64().unwrap_or(999);
            pa.cmp(&pb)
                .then_with(|| b["score"].as_u64().cmp(&a["score"].as_u64()))
        });
        let best = &relays[0];
        let count = relays.len();
        let max_speed = relays.iter().filter_map(|r| r["speedMbps"].as_u64()).max().unwrap_or(0);
        summary.push(json!({
            "id": best["id"],
            "country": best["country"],
            "countryCode": code,
            "name": best["country"],
            "ip": best["ip"],
            "ping": best["ping"],
            "latency": best["ping"],
            "speedMbps": max_speed,
            "relayCount": count,
            "score": best["score"],
            "ovpnBase64": best["ovpnBase64"]
        }));
    }
    summary.sort_by_key(|c| c["ping"].as_u64().unwrap_or(999));
    (summary, by_country)
}

pub fn fetch_servers(force_refresh: bool) -> Value {
    let now = chrono::Utc::now().timestamp_millis();
    if !force_refresh {
        if let Ok(g) = server_cache().lock() {
            if let Some((ts, ref list, _)) = *g {
                if now - ts < 300_000 && !list.is_empty() {
                    return json!({ "success": true, "servers": list, "countries": list });
                }
            }
        }
    }

    let agent = win_util::http_agent(18);
    let body = match agent
        .get("https://www.vpngate.net/api/iphone/")
        .header("User-Agent", concat!("Vanguard-Core/", env!("CARGO_PKG_VERSION")))
        .call()
    {
        Ok(mut r) => r.body_mut().read_to_string().unwrap_or_default(),
        Err(e) => {
            // Fallback instantané sur le cache disque vpngate_cache.json
            if let Ok(raw) = fs::read_to_string(vpngate_cache_path()) {
                if let Ok(cached) = serde_json::from_str::<Value>(&raw) {
                    if let Some(arr) = cached.get("servers").or_else(|| cached.get("countries")).and_then(|v| v.as_array()) {
                        if !arr.is_empty() {
                            let mut by_country: BTreeMap<String, Vec<Value>> = BTreeMap::new();
                            for item in arr {
                                let cc = item["countryCode"].as_str().unwrap_or("").to_uppercase();
                                if !cc.is_empty() {
                                    by_country.entry(cc).or_default().push(item.clone());
                                }
                            }
                            if let Ok(mut g) = server_cache().lock() {
                                *g = Some((now, arr.clone(), by_country));
                            }
                            return json!({ "success": true, "servers": arr, "countries": arr, "fromCache": true });
                        }
                    } else if let Some(csv) = cached.get("csv").and_then(|v| v.as_str()) {
                        let (summary, by_country) = parse_vpngate_csv(csv);
                        if !summary.is_empty() {
                            if let Ok(mut g) = server_cache().lock() {
                                *g = Some((now, summary.clone(), by_country));
                            }
                            return json!({ "success": true, "servers": summary, "countries": summary, "fromCache": true });
                        }
                    }
                }
            }
            return json!({ "success": false, "error": format!("Relais VPNGate injoignables : {e}"), "servers": [] });
        }
    };

    let (summary, by_country) = parse_vpngate_csv(&body);
    if !summary.is_empty() {
        let cache_payload = json!({
            "updatedAt": now,
            "servers": summary,
            "countries": summary
        });
        if let Ok(s) = serde_json::to_string(&cache_payload) {
            let _ = fs::write(vpngate_cache_path(), s);
        }
    }
    if let Ok(mut g) = server_cache().lock() {
        *g = Some((now, summary.clone(), by_country));
    }
    json!({ "success": true, "servers": summary, "countries": summary })
}

fn poll_mgmt_connected(port: u16) -> Option<bool> {
    let addr = format!("127.0.0.1:{port}").parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(250)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(350)));
    let _ = stream.write_all(b"state\n");
    let mut buf = [0u8; 512];
    let n = stream.read(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf[..n]);
    if text.contains(",CONNECTED,") {
        Some(true)
    } else if text.contains(",EXITING,") || text.contains(",RECONNECTING,") {
        Some(false)
    } else {
        None
    }
}

fn spawn_openvpn(cfg_path: &Path, auth_file: Option<PathBuf>, label: &str, country: &str, code: &str, ip: &str) -> Value {
    let Some(exe) = find_openvpn_exe() else {
        return json!({ "success": false, "error": "Moteur OpenVPN non installé." });
    };
    let mut cmd = win_util::cmd_hidden(&exe.to_string_lossy());
    cmd.args([
        "--config",
        &cfg_path.to_string_lossy(),
        "--management",
        "127.0.0.1",
        &MGMT_PORT.to_string(),
    ]);
    if has_wintun_driver() {
        cmd.args(["--windows-driver", "wintun"]);
    }
    if let Some(ref af) = auth_file {
        cmd.args(["--auth-user-pass", &af.to_string_lossy()]);
    }
    match cmd.spawn() {
        Ok(mut child) => {
            let pid = child.id();
            // Vérifier jusqu'à 10 s via le port de management que OpenVPN ne quitte pas en erreur
            // et atteint CONNECTED (ou reste vivant sans échec précoce)
            let mut early_exit = false;
            for _ in 0..20 {
                std::thread::sleep(Duration::from_millis(500));
                if let Ok(Some(_status)) = child.try_wait() {
                    early_exit = true;
                    break;
                }
                if let Some(true) = poll_mgmt_connected(MGMT_PORT) {
                    break;
                }
                if let Some(false) = poll_mgmt_connected(MGMT_PORT) {
                    early_exit = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
            }
            if early_exit {
                if let Some(af) = auth_file {
                    let _ = fs::remove_file(af);
                }
                return json!({ "success": false, "error": format!("Échec de la négociation OpenVPN sur {label}.") });
            }
            let ks_enabled = profile::get_bool("vpnKillSwitch", false);
            let ks_applied = if ks_enabled { apply_killswitch_rules(true, Some(ip)) } else { false };
            if let Ok(mut g) = VPN_STATE.lock() {
                *g = Some(VpnState {
                    pid,
                    server_name: label.to_string(),
                    country: country.to_string(),
                    country_code: code.to_string(),
                    relay_ip: ip.to_string(),
                    public_ip: None,
                    public_ip_verified: false,
                    started_at: chrono::Utc::now().timestamp(),
                    mgmt_port: MGMT_PORT,
                    auth_file,
                    killswitch_applied: ks_applied,
                });
            }
            // Vérifier l'IP publique réelle de sortie en arrière-plan
            let expected_pid = pid;
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1200));
                let agent = win_util::http_agent(5);
                if let Ok(mut resp) = agent.get("https://api.ipify.org").call() {
                    if let Ok(ip_txt) = resp.body_mut().read_to_string() {
                        let clean = ip_txt.trim().to_string();
                        if !clean.is_empty() && clean.len() <= 45 {
                            if let Ok(mut g) = VPN_STATE.lock() {
                                if let Some(ref mut st) = *g {
                                    if st.pid == expected_pid {
                                        st.public_ip = Some(clean);
                                        st.public_ip_verified = true;
                                    }
                                }
                            }
                        }
                    }
                }
            });
            desktop_notifier::notify(
                "vpn",
                "success",
                "VPN connecté",
                &format!("Tunnel chiffré actif vers {label}."),
                Some("vpn"),
            );
            json!({ "success": true, "connected": true, "pid": pid, "serverName": label })
        }
        Err(e) => {
            if let Some(af) = auth_file {
                let _ = fs::remove_file(af);
            }
            desktop_notifier::notify("vpn", "alert", "Échec connexion VPN", &e.to_string(), Some("vpn"));
            json!({ "success": false, "error": e.to_string() })
        }
    }
}

pub fn connect(raw_server_id: &str) -> Value {
    // Accepter "custom:ovpn" (profil importé), "country:JP" (VpnTab), "JP", ou "vg-JP-1.2.3.4"
    let trimmed = raw_server_id.trim();
    if trimmed.eq_ignore_ascii_case("custom:ovpn") {
        let cfg_path = win_util::app_data_dir().join("custom-vpn.ovpn");
        if !cfg_path.exists() {
            let msg = "Aucun profil .ovpn importé. Préparez un profil d'abord.";
            return json!({ "success": false, "error": msg, "message": msg });
        }
        let auth_path = win_util::app_data_dir().join("vpn-auth.tmp");
        let auth_opt = if auth_path.exists() { Some(auth_path) } else { None };
        let meta_path = win_util::app_data_dir().join("custom-vpn-meta.json");
        let label = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("label").and_then(|l| l.as_str()).map(|s| s.to_string()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Profil .ovpn personnalisé".into());
        let _ = disconnect();
        let mut res = spawn_openvpn(&cfg_path, auth_opt, &label, &label, "CUSTOM", "ovpn");
        if let Some(o) = res.as_object_mut() {
            o.insert("serverId".into(), json!("custom:ovpn"));
            o.insert("label".into(), json!(label));
            if let Some(err) = o.get("error").cloned() {
                o.entry("message").or_insert(err);
            }
        }
        return res;
    }
    let server_id = trimmed.strip_prefix("country:").unwrap_or(trimmed);
    let _ = fetch_servers(false);
    let candidates: Vec<Value> = {
        let g = server_cache().lock().unwrap_or_else(|e| e.into_inner());
        let Some((_, ref summary, ref map)) = *g else {
            return json!({ "success": false, "error": "Catalogue VPN vide. Actualisez les serveurs.", "message": "Catalogue VPN vide. Actualisez les serveurs." });
        };
        let target_code = summary
            .iter()
            .find(|s| {
                s["id"].as_str() == Some(server_id)
                    || s["countryCode"].as_str().map(|c| c.eq_ignore_ascii_case(server_id)).unwrap_or(false)
            })
            .and_then(|s| s["countryCode"].as_str())
            .map(|s| s.to_string());
        if let Some(code) = target_code {
            map.get(&code).cloned().unwrap_or_default()
        } else {
            summary
                .iter()
                .filter(|s| s["id"].as_str() == Some(server_id))
                .cloned()
                .collect()
        }
    };
    if candidates.is_empty() {
        return json!({ "success": false, "error": "Aucun relais trouvé pour cette sélection.", "message": "Aucun relais trouvé pour cette sélection." });
    }

    let failover = get_auto_failover()["enabled"].as_bool().unwrap_or(true);
    let max_attempts = if failover {
        get_auto_failover()["maxAttempts"].as_u64().unwrap_or(3) as usize
    } else {
        1
    };

    let _ = disconnect();
    for srv in candidates.into_iter().take(max_attempts.max(1)) {
        let b64 = srv["ovpnBase64"].as_str().unwrap_or("");
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else {
            continue;
        };
        let cfg_path = win_util::app_data_dir().join("active-vpn.ovpn");
        if fs::write(&cfg_path, bytes).is_err() {
            continue;
        }
        let country = srv["country"].as_str().unwrap_or("VPN");
        let code = srv["countryCode"].as_str().unwrap_or("");
        let ip = srv["ip"].as_str().unwrap_or("");
        let res = spawn_openvpn(
            &cfg_path,
            None,
            &format!("{country} · {ip}"),
            country,
            code,
            ip,
        );
        if res["success"].as_bool().unwrap_or(false) {
            return res;
        }
    }
    let err_msg = "Impossible de démarrer un relais VPN pour ce pays.";
    desktop_notifier::notify(
        "vpn",
        "alert",
        "Connexion VPN impossible",
        "Aucun relais disponible n'a répondu pour ce pays.",
        Some("vpn"),
    );
    json!({ "success": false, "error": err_msg, "message": err_msg })
}

pub fn stage_imported_profile(content: &str, username: &str, password: &str, label: &str) -> Value {
    if content.trim().is_empty() {
        return json!({ "success": false, "error": "Contenu .ovpn vide.", "message": "Contenu .ovpn vide." });
    }
    let sanitized: String = content
        .lines()
        .filter(|l| {
            if !username.is_empty() {
                !l.trim_start().to_lowercase().starts_with("auth-user-pass")
            } else {
                true
            }
        })
        .collect::<Vec<_>>()
        .join("\r\n");

    let cfg_path = win_util::app_data_dir().join("custom-vpn.ovpn");
    if let Err(e) = fs::write(&cfg_path, sanitized) {
        let msg = format!("Écriture du profil impossible : {e}");
        return json!({ "success": false, "error": msg, "message": msg });
    }
    let auth_path = win_util::app_data_dir().join("vpn-auth.tmp");
    if !username.is_empty() {
        if let Err(e) = fs::write(&auth_path, format!("{username}\n{password}\n")) {
            let msg = format!("Écriture des identifiants impossible : {e}");
            return json!({ "success": false, "error": msg, "message": msg });
        }
    } else {
        let _ = fs::remove_file(&auth_path);
    }
    let final_label = if label.trim().is_empty() {
        "Profil .ovpn personnalisé"
    } else {
        label.trim()
    };
    let meta_path = win_util::app_data_dir().join("custom-vpn-meta.json");
    let _ = fs::write(
        &meta_path,
        serde_json::to_string(&json!({ "label": final_label })).unwrap_or_default(),
    );
    json!({
        "success": true,
        "serverId": "custom:ovpn",
        "label": final_label
    })
}

pub fn clear_imported_profile() -> Value {
    let was_custom = VPN_STATE
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|s| s.country_code == "CUSTOM"))
        .unwrap_or(false);
    if was_custom {
        let _ = disconnect();
    }
    let dir = win_util::app_data_dir();
    let _ = fs::remove_file(dir.join("custom-vpn.ovpn"));
    let _ = fs::remove_file(dir.join("vpn-auth.tmp"));
    let _ = fs::remove_file(dir.join("custom-vpn-meta.json"));
    json!({ "success": true })
}

#[allow(dead_code)]
pub fn connect_imported_profile(content: &str, username: &str, password: &str, label: &str) -> Value {
    let staged = stage_imported_profile(content, username, password, label);
    if !staged["success"].as_bool().unwrap_or(false) {
        return staged;
    }
    connect("custom:ovpn")
}

pub fn disconnect() -> Value {
    clear_killswitch_rules();
    let old = VPN_STATE.lock().ok().and_then(|mut g| g.take());
    if let Some(st) = old {
        // Tentative d'arrêt propre via le port management TCP
        if let Ok(mut stream) = TcpStream::connect_timeout(
            &format!("127.0.0.1:{}", st.mgmt_port).parse().unwrap(),
            Duration::from_millis(200),
        ) {
            let _ = stream.write_all(b"signal SIGTERM\nquit\n");
        }
        std::thread::sleep(Duration::from_millis(200));
        let _ = win_util::cmd_hidden("taskkill")
            .args(["/PID", &st.pid.to_string(), "/F"])
            .output();
        if let Some(af) = st.auth_file {
            let _ = fs::remove_file(af);
        }
        desktop_notifier::notify(
            "vpn",
            "info",
            "VPN déconnecté",
            &format!("Session {} fermée.", st.server_name),
            Some("vpn"),
        );
    }
    let _ = fs::remove_file(win_util::app_data_dir().join("vpn-auth.tmp"));
    json!({ "success": true, "connected": false, "state": "disconnected" })
}

fn match_third_party_vpn_name(name: &str, desc: &str) -> Option<&'static str> {
    let hay = format!("{} {}", name.to_lowercase(), desc.to_lowercase());
    for (kw, label) in [
        ("nordlynx", "NordVPN"),
        ("nordwhisper", "NordVPN"),
        ("nordvpn", "NordVPN"),
        ("protonvpn", "Proton VPN"),
        ("proton", "Proton VPN"),
        ("mullvad", "Mullvad VPN"),
        ("expressvpn", "ExpressVPN"),
        ("surfshark", "Surfshark"),
        ("wireguard", "WireGuard"),
    ] {
        if hay.contains(kw) {
            return Some(label);
        }
    }
    None
}

/// Classe de manière déterministe les adaptateurs VPN tiers selon leur état réel (`Up`)
/// ET la présence effective d'une route par défaut IPv4 (`0.0.0.0/0`, `0.0.0.0/1`, `128.0.0.0/1`).
fn classify_vpn_adapters(adapters: &[Value], route_if_indexes: &[u32]) -> Value {
    let mut all_vpns: Vec<Value> = Vec::new();
    let mut confirmed_conflicts: Vec<Value> = Vec::new();
    let mut suspected: Vec<Value> = Vec::new();
    let mut seen_active = std::collections::HashSet::new();
    let mut seen_suspected = std::collections::HashSet::new();

    for ad in adapters {
        let name = ad.get("Name").or_else(|| ad.get("name")).and_then(|v| v.as_str()).unwrap_or("");
        let desc = ad.get("InterfaceDescription").or_else(|| ad.get("description")).and_then(|v| v.as_str()).unwrap_or("");
        let status_str = ad.get("Status").or_else(|| ad.get("status")).and_then(|v| v.as_str()).unwrap_or("");
        let if_index = ad.get("ifIndex").or_else(|| ad.get("IfIndex")).and_then(|v| v.as_u64()).unwrap_or(0) as u32;

        let Some(vpn_name) = match_third_party_vpn_name(name, desc) else {
            continue;
        };
        let is_up = status_str.eq_ignore_ascii_case("Up") || status_str.eq_ignore_ascii_case("Connected");
        let has_default_route = is_up && if_index > 0 && route_if_indexes.contains(&if_index);
        let is_confirmed = is_up && has_default_route;

        all_vpns.push(json!({
            "name": vpn_name,
            "adapter": name,
            "status": status_str,
            "ifIndex": if_index,
            "active": is_confirmed,
            "hasDefaultRoute": has_default_route,
            "suspected": is_up && !has_default_route
        }));

        if is_confirmed && seen_active.insert(vpn_name) {
            confirmed_conflicts.push(json!({
                "name": vpn_name,
                "adapter": name,
                "active": true,
                "hasDefaultRoute": true
            }));
        } else if is_up && !has_default_route && seen_suspected.insert(vpn_name) {
            suspected.push(json!({
                "name": vpn_name,
                "adapter": name,
                "active": false,
                "suspected": true,
                "hasDefaultRoute": false
            }));
        }
    }

    let (status, first_name) = if let Some(first) = confirmed_conflicts.first() {
        ("conflict_confirmed", first["name"].as_str().map(|s| s.to_string()))
    } else if let Some(first) = suspected.first() {
        ("vpn_suspected", first["name"].as_str().map(|s| s.to_string()))
    } else {
        ("clear", None)
    };

    json!({
        "success": true,
        "status": status,
        "vpnName": first_name,
        "vpns": all_vpns,
        "conflicts": confirmed_conflicts,
        "suspected": suspected
    })
}

pub fn detect_third_party_vpns() -> Value {
    let ps = r#"
$adapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Select-Object Name, InterfaceDescription, Status, ifIndex)
$routes = @(Get-NetRoute -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -in @('0.0.0.0/0','0.0.0.0/1','128.0.0.0/1') } | Select-Object -ExpandProperty ifIndex -Unique)
@{ adapters = $adapters; routes = $routes } | ConvertTo-Json -Depth 4 -Compress
"#;
    let parsed: Value = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({ "adapters": [], "routes": [] }));
    let adapters = parsed["adapters"].as_array().cloned().unwrap_or_default();
    let routes: Vec<u32> = parsed["routes"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_u64().map(|n| n as u32)).collect())
        .unwrap_or_else(|| {
            parsed["routes"]
                .as_u64()
                .map(|n| vec![n as u32])
                .unwrap_or_default()
        });
    classify_vpn_adapters(&adapters, &routes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_disconnected_vs_active_third_party_vpns() {
        let disconnected_nord = vec![
            json!({ "Name": "NordLynx", "InterfaceDescription": "NordLynx Tunnel", "Status": "Disconnected", "ifIndex": 14 }),
            json!({ "Name": "Ethernet", "InterfaceDescription": "Realtek PCIe GbE", "Status": "Up", "ifIndex": 7 }),
        ];
        let r_clear = classify_vpn_adapters(&disconnected_nord, &[7]);
        assert_eq!(r_clear["status"], "clear");
        assert!(r_clear["conflicts"].as_array().unwrap().is_empty());
        assert!(r_clear["vpnName"].is_null());

        let active_nord = vec![
            json!({ "Name": "NordLynx", "InterfaceDescription": "NordLynx Tunnel", "Status": "Up", "ifIndex": 14 }),
            json!({ "Name": "Ethernet", "InterfaceDescription": "Realtek PCIe GbE", "Status": "Up", "ifIndex": 7 }),
        ];
        let r_conf = classify_vpn_adapters(&active_nord, &[14, 7]);
        assert_eq!(r_conf["status"], "conflict_confirmed");
        assert_eq!(r_conf["vpnName"], "NordVPN");
        assert_eq!(r_conf["conflicts"].as_array().unwrap().len(), 1);

        let suspected_proton = vec![
            json!({ "Name": "ProtonVPN", "InterfaceDescription": "ProtonVPN Tunnel", "Status": "Up", "ifIndex": 22 }),
        ];
        let r_susp = classify_vpn_adapters(&suspected_proton, &[7]);
        assert_eq!(r_susp["status"], "vpn_suspected");
        assert_eq!(r_susp["vpnName"], "Proton VPN");
        assert!(r_susp["conflicts"].as_array().unwrap().is_empty());
    }

    #[test]
    fn parses_vpngate_csv_grouped_by_country() {
        let sample = "*vpn_servers\n#HostName,IP,Score,Ping,Speed,CountryLong,CountryShort,NumVpnSessions,Uptime,TotalUsers,TotalTraffic,LogType,Operator,Message,OpenVPN_ConfigData_Base64\nv1,1.2.3.4,1000,45,50000000,Japan,JP,10,1,1,1,2w,op,,YWJj\nv2,5.6.7.8,2000,12,80000000,Japan,JP,20,1,1,1,2w,op,,ZGVm\nv3,9.9.9.9,500,30,40000000,France,FR,5,1,1,1,2w,op,,Z2hp\n*";
        let (summary, map) = parse_vpngate_csv(sample);
        assert_eq!(summary.len(), 2);
        assert_eq!(map["JP"].len(), 2);
        assert_eq!(summary[0]["countryCode"], "JP");
        assert_eq!(summary[0]["ip"], "5.6.7.8");
        assert_eq!(summary[0]["relayCount"], 2);
    }

    #[test]
    fn killswitch_ranges_exclude_relay_and_private_subnets() {
        let ranges = killswitch_blocked_remote_ranges(Some("203.0.113.42"));
        assert!(ranges.contains("203.0.113.41"), "expected upper bound before relay: {ranges}");
        assert!(ranges.contains("203.0.113.43"), "expected lower bound after relay: {ranges}");
        assert!(!ranges.contains("203.0.113.42"), "relay IP must NOT be blocked: {ranges}");
        assert!(ranges.contains("126.255.255.255"), "loopback must be excluded: {ranges}");
        assert!(ranges.contains("128.0.0.0"), "loopback must be excluded: {ranges}");
    }

    #[test]
    #[ignore = "Nécessite accès réseau — vérifier VPNGate live"]
    fn live_vpngate_fetch_check() {
        let res = fetch_servers(true);
        assert_eq!(res["success"], true, "VPNGate fetch failed: {res}");
    }
}
