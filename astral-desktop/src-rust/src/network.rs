// Réseau natif : interfaces, vrais DNS actifs, passerelle, latence TCP, speedtest réel et diagnostic Wi-Fi.

use crate::win_util;
use serde_json::{Value, json};
use std::io::Read;
use std::net::TcpStream;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

static ADAPTER_CACHE: OnceLock<Mutex<Option<(i64, Value)>>> = OnceLock::new();

fn invalidate_adapter_cache() {
    if let Some(c) = ADAPTER_CACHE.get() {
        if let Ok(mut g) = c.lock() {
            *g = None;
        }
    }
}

pub fn tcp_ping_ms(host: &str, port: u16) -> u64 {
    tcp_ping_ms_timeout(host, port, 1200)
}

pub fn tcp_ping_ms_timeout(host: &str, port: u16, timeout_ms: u64) -> u64 {
    let addr = format!("{host}:{port}");
    let Ok(sock) = addr.parse() else { return 0 };
    let start = Instant::now();
    if TcpStream::connect_timeout(&sock, Duration::from_millis(timeout_ms)).is_ok() {
        start.elapsed().as_millis() as u64
    } else {
        0
    }
}

pub fn get_adapters() -> Value {
    let cache = ADAPTER_CACHE.get_or_init(|| Mutex::new(None));
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(g) = cache.lock() {
        if let Some((ts, ref v)) = *g {
            if now - ts < 5_000 {
                return v.clone();
            }
        }
    }
    let ps = r#"
$cfg = Get-NetIPConfiguration -ErrorAction SilentlyContinue | Where-Object { $_.IPv4DefaultGateway -ne $null } | Select-Object -First 1
if (-not $cfg) { $cfg = Get-NetIPConfiguration -ErrorAction SilentlyContinue | Select-Object -First 1 }
if ($cfg) {
  $dns = @($cfg.DNSServer.ServerAddresses | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' })
  $ip = ($cfg.IPv4Address | Select-Object -First 1).IPAddress
  $gw = ($cfg.IPv4DefaultGateway | Select-Object -First 1).NextHop
  @{
    interfaceAlias = "$($cfg.InterfaceAlias)"
    interfaceDesc = "$($cfg.InterfaceDescription)"
    ipAddress = "$ip"
    gateway = "$gw"
    dnsServers = $dns
    status = "Connected"
  } | ConvertTo-Json -Compress
}
"#;
    let info: Value = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));

    let alias = info.get("interfaceAlias").and_then(|v| v.as_str()).unwrap_or("");
    let ip = info.get("ipAddress").and_then(|v| v.as_str()).unwrap_or("");
    let gw = info.get("gateway").and_then(|v| v.as_str()).unwrap_or("");
    let dns: Vec<String> = info
        .get("dnsServers")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();

    let dns_provider = if dns.iter().any(|d| d == "1.1.1.1" || d == "1.0.0.1") {
        "Cloudflare (1.1.1.1)"
    } else if dns.iter().any(|d| d == "8.8.8.8" || d == "8.8.4.4") {
        "Google DNS (8.8.8.8)"
    } else if dns.iter().any(|d| d == "9.9.9.9") {
        "Quad9 (9.9.9.9)"
    } else if !dns.is_empty() {
        "Personnalisé / Box FAI"
    } else {
        "Automatique"
    };

    let res = json!({
        "success": true,
        "activeAdapter": {
            "name": alias,
            "description": info.get("interfaceDesc").and_then(|v| v.as_str()).unwrap_or(""),
            "ip": ip,
            "gateway": gw,
            "dns": dns,
            "dnsProvider": dns_provider
        },
        "adapters": [{
            "name": alias,
            "ip": ip,
            "gateway": gw,
            "dns": dns,
            "dnsProvider": dns_provider,
            "status": "Up"
        }],
        "dnsServers": dns,
        "dnsProvider": dns_provider,
        "gateway": gw,
        "localIp": ip
    });
    if let Ok(mut g) = cache.lock() {
        *g = Some((now, res.clone()));
    }
    res
}

pub fn get_diagnostics() -> Value {
    let ad = get_adapters();
    let gw_ip = ad["gateway"].as_str().unwrap_or("").to_string();
    let (cf_ping, gg_ping, gw_ping) = std::thread::scope(|s| {
        let h_cf = s.spawn(|| tcp_ping_ms("1.1.1.1", 443));
        let h_gg = s.spawn(|| tcp_ping_ms("8.8.8.8", 443));
        let h_gw = s.spawn(|| {
            if !gw_ip.is_empty() && gw_ip != "—" {
                for port in [80u16, 443, 53] {
                    let p = tcp_ping_ms_timeout(&gw_ip, port, 300);
                    if p > 0 {
                        return Some(p);
                    }
                }
            }
            None
        });
        (
            h_cf.join().unwrap_or(0),
            h_gg.join().unwrap_or(0),
            h_gw.join().unwrap_or(None),
        )
    });
    let iface_name = ad["activeAdapter"]["name"].as_str().unwrap_or("").to_string();
    let dns_prov = ad["dnsProvider"].as_str().unwrap_or("auto").to_lowercase();
    let dns_key = if dns_prov.contains("cloudflare") {
        "cloudflare"
    } else if dns_prov.contains("google") {
        "google"
    } else if dns_prov.contains("quad9") {
        "quad9"
    } else if dns_prov.contains("opendns") {
        "opendns"
    } else {
        "auto"
    };
    let dns_server = ad["dnsServers"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    json!({
        "success": true,
        "pingMs": cf_ping,
        "gateway": ad["gateway"],
        "localIp": ad["localIp"],
        "dnsServers": ad["dnsServers"],
        "dnsProvider": ad["dnsProvider"],
        "dns": dns_key,
        "dnsServer": dns_server,
        "interfaceName": iface_name,
        "adapterName": iface_name,
        "adapter": ad["activeAdapter"],
        "probes": {
            "cloudflareMs": if cf_ping > 0 { json!(cf_ping) } else { Value::Null },
            "googleMs": if gg_ping > 0 { json!(gg_ping) } else { Value::Null },
            "gateway": { "latencyMs": gw_ping }
        }
    })
}

pub fn test_dns_latencies() -> Value {
    let targets = [
        ("cloudflare", "Cloudflare", "1.1.1.1"),
        ("google", "Google", "8.8.8.8"),
        ("quad9", "Quad9", "9.9.9.9"),
        ("opendns", "OpenDNS", "208.67.222.222"),
    ];
    let results: Vec<Value> = std::thread::scope(|s| {
        let handles: Vec<_> = targets
            .iter()
            .map(|(id, name, ip)| {
                let id = *id;
                let name = *name;
                let ip = *ip;
                s.spawn(move || {
                    let lat = tcp_ping_ms_timeout(ip, 53, 600);
                    let lat = if lat == 0 { tcp_ping_ms_timeout(ip, 443, 600) } else { lat };
                    let ok = lat > 0;
                    json!({
                        "id": id,
                        "name": name,
                        "ip": ip,
                        "latencyMs": if ok { json!(lat) } else { Value::Null },
                        "status": if ok { "ok" } else { "unreachable" },
                        "reachable": ok
                    })
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    json!({ "success": true, "results": results })
}

pub fn set_dns(dns: &str) -> Value {
    let alias = get_adapters()["activeAdapter"]["name"]
        .as_str()
        .unwrap_or("")
        .replace('\'', "''");
    if alias.is_empty() {
        return json!({ "success": false, "error": "Aucune interface réseau active détectée." });
    }
    let script = match dns.to_lowercase().as_str() {
        "cloudflare" => format!("Set-DnsClientServerAddress -InterfaceAlias '{alias}' -ServerAddresses ('1.1.1.1','1.0.0.1')"),
        "google" => format!("Set-DnsClientServerAddress -InterfaceAlias '{alias}' -ServerAddresses ('8.8.8.8','8.8.4.4')"),
        "quad9" => format!("Set-DnsClientServerAddress -InterfaceAlias '{alias}' -ServerAddresses ('9.9.9.9','149.112.112.112')"),
        "opendns" => format!("Set-DnsClientServerAddress -InterfaceAlias '{alias}' -ServerAddresses ('208.67.222.222','208.67.220.220')"),
        _ => format!("Set-DnsClientServerAddress -InterfaceAlias '{alias}' -ResetServerAddresses"),
    };
    match win_util::run_ps(&script) {
        Ok(_) => {
            invalidate_adapter_cache();
            let _ = win_util::cmd_hidden("ipconfig").arg("/flushdns").output();
            json!({ "success": true, "dns": dns })
        }
        Err(e) => json!({ "success": false, "error": format!("Droits administrateur requis pour modifier le DNS : {e}") }),
    }
}

pub fn flush_dns_cache() -> Value {
    invalidate_adapter_cache();
    match win_util::cmd_hidden("ipconfig").arg("/flushdns").output() {
        Ok(o) if o.status.success() => json!({ "success": true, "message": "Cache DNS purgé." }),
        _ => json!({ "success": false, "error": "Échec de purge du cache DNS." }),
    }
}

pub fn speedtest() -> Value {
    let ping = tcp_ping_ms("1.1.1.1", 443);
    let agent = win_util::http_agent(25);
    let start = Instant::now();
    let mut down_mbps = 0.0f64;
    if let Ok(mut resp) = agent
        .get("https://speed.cloudflare.com/__down?bytes=10000000")
        .header("User-Agent", concat!("Vanguard-Core/", env!("CARGO_PKG_VERSION")))
        .call()
    {
        let mut buf = [0u8; 32768];
        let mut total = 0u64;
        let mut r = resp.body_mut().as_reader();
        while let Ok(n) = r.read(&mut buf) {
            if n == 0 {
                break;
            }
            total += n as u64;
        }
        let secs = start.elapsed().as_secs_f64().max(0.05);
        down_mbps = ((total as f64 * 8.0) / secs / 1_000_000.0 * 10.0).round() / 10.0;
    }

    // Mesure réelle d'upload via Cloudflare __up (2 Mo)
    let mut up_mbps = 0.0f64;
    let payload = vec![0u8; 2_000_000];
    let up_start = Instant::now();
    if agent
        .post("https://speed.cloudflare.com/__up")
        .header("User-Agent", concat!("Vanguard-Core/", env!("CARGO_PKG_VERSION")))
        .header("Content-Type", "application/octet-stream")
        .send(&payload[..])
        .is_ok()
    {
        let secs = up_start.elapsed().as_secs_f64().max(0.05);
        up_mbps = ((payload.len() as f64 * 8.0) / secs / 1_000_000.0 * 10.0).round() / 10.0;
    }

    let result = json!({
        "downloadMbps": down_mbps,
        "uploadMbps": up_mbps,
        "pingMs": ping,
        "server": "Cloudflare Edge",
        "timestamp": chrono::Utc::now().to_rfc3339()
    });
    json!({
        "success": down_mbps > 0.0,
        "result": result,
        "downloadMbps": down_mbps,
        "uploadMbps": up_mbps,
        "pingMs": ping
    })
}

pub fn get_stack_status() -> Value {
    let entries = win_util::run_ps("@(Get-DnsClientCache -ErrorAction SilentlyContinue).Count")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let tcp_raw = win_util::cmd_hidden("netsh")
        .args(["int", "tcp", "show", "global"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let autotuning = tcp_raw
        .lines()
        .find(|l| l.to_lowercase().contains("auto-tuning") || l.to_lowercase().contains("réglage auto"))
        .map(|l| l.splitn(2, ':').nth(1).unwrap_or("normal").trim().to_string())
        .unwrap_or_else(|| "normal".into());
    let optimized = autotuning.to_lowercase().contains("normal");
    json!({
        "success": true,
        "status": "ok",
        "isOptimized": optimized,
        "dnsCacheEntries": entries,
        "autoTuning": autotuning,
        "profile": if optimized { "Optimisé TCP Normal" } else { "Windows Standard" },
        "stack": {
            "dnsCacheEntries": entries,
            "autoTuning": autotuning,
            "profile": if optimized { "Optimisé TCP Normal" } else { "Windows Standard" }
        }
    })
}

pub fn optimize_network() -> Value {
    let _ = flush_dns_cache();
    let _ = win_util::cmd_hidden("netsh")
        .args(["int", "tcp", "set", "global", "autotuninglevel=normal"])
        .output();
    json!({ "success": true, "message": "Cache DNS purgé et réglages TCP standard optimisés." })
}

pub fn get_qos_status() -> Value {
    let ps = "@(Get-NetQosPolicy -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'VanguardCore_*' } | Select-Object Name, AppPathNameMatchCondition, ThrottleRateActionBitsPerSecond) | ConvertTo-Json -Compress";
    let policies: Vec<Value> = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .map(|v| match v {
            Value::Array(a) => a,
            o if o.is_object() => vec![o],
            _ => vec![],
        })
        .unwrap_or_default();
    json!({ "success": true, "policies": policies })
}

pub fn set_qos(name: &str, app_path: &str, throttle_kbps: u64) -> Value {
    let safe_name: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    if safe_name.is_empty() || app_path.trim().is_empty() {
        return json!({ "success": false, "error": "Nom ou chemin d'application invalide." });
    }
    let full_name = if safe_name.starts_with("VanguardCore_") { safe_name } else { format!("VanguardCore_{safe_name}") };
    let esc_path = app_path.replace('\'', "''");
    let bps = throttle_kbps.saturating_mul(1000);
    let ps = format!(
        "Remove-NetQosPolicy -Name '{full_name}' -Confirm:$false -ErrorAction SilentlyContinue; New-NetQosPolicy -Name '{full_name}' -AppPathNameMatchCondition '{esc_path}' -ThrottleRateActionBitsPerSecond {bps} -ErrorAction Stop"
    );
    match win_util::run_ps(&ps) {
        Ok(_) => json!({ "success": true, "name": full_name, "throttleKbps": throttle_kbps }),
        Err(e) => json!({ "success": false, "error": format!("Droits administrateur requis pour QoS : {e}") }),
    }
}

pub fn remove_qos(name: &str) -> Value {
    let safe_name: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    let full_name = if safe_name.starts_with("VanguardCore_") { safe_name } else { format!("VanguardCore_{safe_name}") };
    match win_util::run_ps(&format!("Remove-NetQosPolicy -Name '{full_name}' -Confirm:$false -ErrorAction Stop")) {
        Ok(_) => json!({ "success": true, "removed": full_name }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

pub fn remove_all_vanguard_qos() -> Value {
    match win_util::run_ps("Get-NetQosPolicy -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'VanguardCore_*' } | Remove-NetQosPolicy -Confirm:$false -ErrorAction SilentlyContinue") {
        Ok(_) => json!({ "success": true }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

pub fn fix_keyboard() -> Value {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok((k, _)) = hkcu.create_subkey(r"Control Panel\Accessibility\Keyboard Response") {
        let _ = k.set_value("Flags", &"122");
        let _ = k.set_value("DelayBeforeAcceptance", &"0");
        let _ = k.set_value("AutoRepeatDelay", &"200");
        let _ = k.set_value("AutoRepeatRate", &"15");
    }
    if let Ok((k, _)) = hkcu.create_subkey(r"Control Panel\Accessibility\StickyKeys") {
        let _ = k.set_value("Flags", &"506");
    }
    json!({ "success": true, "message": "Touches filtres et rémanentes réinitialisées pour une réactivité optimale." })
}

pub fn wifi_diag() -> Value {
    let out = win_util::cmd_hidden("netsh")
        .args(["wlan", "show", "interfaces"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let out_lc = out.to_lowercase();
    let connected = (out_lc.contains("état") || out_lc.contains("state"))
        && (out_lc.contains("connecté") || out_lc.contains("connected"))
        && !out_lc.contains("déconnecté")
        && !out_lc.contains("disconnected");
    let mut ssid = String::new();
    let mut signal = String::new();
    let mut channel = String::new();
    let mut radio = String::new();
    for line in out.lines() {
        let t = line.trim();
        let tl = t.to_lowercase();
        if tl.starts_with("ssid") && !tl.starts_with("bssid") {
            ssid = t.splitn(2, ':').nth(1).unwrap_or("").trim().to_string();
        } else if tl.starts_with("signal") {
            signal = t.splitn(2, ':').nth(1).unwrap_or("").trim().to_string();
        } else if tl.starts_with("canal") || tl.starts_with("channel") {
            channel = t.splitn(2, ':').nth(1).unwrap_or("").trim().to_string();
        } else if tl.starts_with("type de radio") || tl.starts_with("radio type") || tl.starts_with("radio") {
            radio = t.splitn(2, ':').nth(1).unwrap_or("").trim().to_string();
        }
    }
    json!({
        "success": true,
        "connected": connected,
        "ssid": ssid,
        "signal": signal,
        "channel": channel,
        "radio": radio,
        "raw": out
    })
}
