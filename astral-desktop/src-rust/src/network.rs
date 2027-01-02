// Réseau natif : interfaces, vrais DNS actifs, passerelle, latence TCP, speedtest réel et diagnostic Wi-Fi.

use crate::{desktop_notifier, profile, win_util};
use serde_json::{Value, json};
use std::io::Read;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const DOWNLOAD_ENDPOINTS: &[(&str, &str)] = &[
    ("Scaleway Paris", "https://scaleway.testdebit.info/1G.iso"),
    ("Hetzner Falkenstein", "https://fsn1-speed.hetzner.com/100MB.bin"),
    ("Hetzner Nuremberg", "https://nbg1-speed.hetzner.com/100MB.bin"),
    ("Hetzner Helsinki", "https://hel1-speed.hetzner.com/100MB.bin"),
    ("Cloudflare Edge", "https://speed.cloudflare.com/__down?bytes=25000000"),
];

const UPLOAD_ENDPOINTS: &[(&str, &str)] = &[
    ("Scaleway Paris", "https://scaleway.testdebit.info/"),
    ("Cloudflare Edge", "https://speed.cloudflare.com/__up"),
];

fn speedtest_agent(connect_secs: u64, resp_secs: u64, body_secs: u64) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_connect(Some(Duration::from_secs(connect_secs)))
        .timeout_recv_response(Some(Duration::from_secs(resp_secs)))
        .timeout_recv_body(Some(Duration::from_secs(body_secs)))
        .build()
        .new_agent()
}

fn select_healthy_download_endpoints() -> Vec<(&'static str, &'static str)> {
    let mut handles = Vec::with_capacity(DOWNLOAD_ENDPOINTS.len());
    for &(name, url) in DOWNLOAD_ENDPOINTS {
        handles.push(std::thread::spawn(move || {
            let t0 = Instant::now();
            let agent = speedtest_agent(2, 2, 2);
            let mut resp = agent
                .get(url)
                .header("User-Agent", concat!("Vanguard-Core/", env!("CARGO_PKG_VERSION")))
                .header("Range", "bytes=0-65535")
                .call()
                .ok()?;
            let mut buf = [0u8; 4096];
            let n = resp.body_mut().as_reader().read(&mut buf).ok()?;
            if n == 0 {
                return None;
            }
            Some((t0.elapsed(), name, url))
        }));
    }
    let mut healthy = Vec::new();
    for h in handles {
        if let Ok(Some(item)) = h.join() {
            healthy.push(item);
        }
    }
    healthy.sort_by_key(|(lat, _, _)| *lat);
    if healthy.is_empty() {
        DOWNLOAD_ENDPOINTS.to_vec()
    } else {
        healthy.into_iter().map(|(_, name, url)| (name, url)).collect()
    }
}

static ADAPTER_CACHE: OnceLock<Mutex<Option<(i64, Value)>>> = OnceLock::new();
static SPEEDTEST_CANCEL: AtomicBool = AtomicBool::new(false);

pub fn cancel_speedtest() {
    SPEEDTEST_CANCEL.store(true, Ordering::SeqCst);
}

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
    } else if dns.iter().any(|d| d == "208.67.222.222" || d == "208.67.220.220") {
        "OpenDNS (208.67.222.222)"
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
    let dns_label = match dns_key {
        "cloudflare" => "Cloudflare (1.1.1.1)",
        "google" => "Google (8.8.8.8)",
        "quad9" => "Quad9 (9.9.9.9)",
        "opendns" => "OpenDNS (208.67.222.222)",
        _ => "Automatique (Box FAI)",
    };
    let iface_desc = ad["activeAdapter"]["description"].as_str().unwrap_or("").to_lowercase();
    let iface_lc = iface_name.to_lowercase();
    let conn_type = if iface_lc.contains("wi-fi") || iface_lc.contains("wifi") || iface_lc.contains("wlan") || iface_desc.contains("wireless") || iface_desc.contains("wi-fi") {
        "Wi-Fi"
    } else {
        "Ethernet"
    };
    let local_ip = ad["localIp"].as_str().unwrap_or("").to_string();
    let is_connected = cf_ping > 0 || gg_ping > 0 || gw_ping.is_some();
    json!({
        "success": true,
        "connected": is_connected,
        "type": conn_type,
        "pingMs": cf_ping,
        "gateway": ad["gateway"],
        "ip": local_ip,
        "localIp": local_ip,
        "dnsServers": ad["dnsServers"],
        "dnsProvider": ad["dnsProvider"],
        "dns": dns_label,
        "dnsId": dns_key,
        "dnsServer": dns_server,
        "interfaceName": iface_name,
        "adapterName": iface_name,
        "adapter": ad["activeAdapter"],
        "probes": {
            "cloudflareMs": if cf_ping > 0 { json!(cf_ping) } else { Value::Null },
            "googleMs": if gg_ping > 0 { json!(gg_ping) } else { Value::Null },
            "gateway": {
                "latencyMs": gw_ping,
                "status": if gw_ping.is_some() { "ok" } else { "filtered" },
                "detail": if gw_ping.is_some() { "Passerelle joignable" } else { "Ping local filtré par la box" }
            }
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
            let is_auto = !matches!(dns.to_lowercase().as_str(), "cloudflare" | "google" | "quad9" | "opendns");
            let title = if is_auto { "DNS automatique rétabli" } else { "Serveur DNS appliqué" };
            let msg = if is_auto {
                "Les paramètres DNS de votre box/opérateur ont été restaurés.".to_string()
            } else {
                format!("Le résolveur {} est désormais actif.", dns.to_uppercase())
            };
            desktop_notifier::notify("network", "success", title, &msg, Some("network"));
            json!({ "success": true, "dns": dns })
        }
        Err(e) => json!({ "success": false, "error": format!("Droits administrateur requis pour modifier le DNS : {e}") }),
    }
}

pub fn flush_dns_cache() -> Value {
    invalidate_adapter_cache();
    match win_util::cmd_hidden("ipconfig").arg("/flushdns").output() {
        Ok(o) if o.status.success() => {
            desktop_notifier::notify("network", "info", "Cache DNS purgé", "Le cache de résolution DNS Windows a été vidé.", Some("network"));
            json!({ "success": true, "message": "Cache DNS purgé." })
        }
        _ => json!({ "success": false, "error": "Échec de purge du cache DNS." }),
    }
}

fn run_download_phase(
    dl_duration: Duration,
    dl_warmup: Duration,
    emit: &(dyn Fn(&str, Value) + Send + Sync),
) -> Option<(f64, &'static str)> {
    let endpoints = Arc::new(select_healthy_download_endpoints());
    if SPEEDTEST_CANCEL.load(Ordering::Relaxed) {
        return None;
    }
    let dl_start = Instant::now();
    let dl_done = Arc::new(AtomicBool::new(false));
    let dl_bytes = Arc::new(AtomicU64::new(0));
    let active_endpoint = Arc::new(AtomicUsize::new(usize::MAX));
    let mut dl_handles = Vec::with_capacity(6);
    for _ in 0..6 {
        let done = dl_done.clone();
        let bytes = dl_bytes.clone();
        let active_ep = active_endpoint.clone();
        let eps = endpoints.clone();
        let t0 = dl_start;
        dl_handles.push(std::thread::spawn(move || {
            let local_agent = speedtest_agent(2, 3, 12);
            let mut buf = [0u8; 128 * 1024];
            let mut endpoint_idx = 0usize;
            let mut consecutive_failures = 0usize;
            let ep_count = eps.len();
            while !done.load(Ordering::Relaxed) && !SPEEDTEST_CANCEL.load(Ordering::Relaxed) {
                let (_, url) = eps[endpoint_idx];
                let mut resp = match local_agent
                    .get(url)
                    .header("User-Agent", concat!("Vanguard-Core/", env!("CARGO_PKG_VERSION")))
                    .call()
                {
                    Ok(r) => r,
                    Err(_) => {
                        endpoint_idx = (endpoint_idx + 1) % ep_count;
                        consecutive_failures += 1;
                        if consecutive_failures == ep_count {
                            std::thread::sleep(Duration::from_millis(150));
                        } else if consecutive_failures >= ep_count * 2 {
                            break;
                        }
                        continue;
                    }
                };
                let mut r = resp.body_mut().as_reader();
                let mut got_bytes = false;
                let mut read_err = false;
                while !done.load(Ordering::Relaxed) && !SPEEDTEST_CANCEL.load(Ordering::Relaxed) {
                    match r.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            got_bytes = true;
                            consecutive_failures = 0;
                            let _ = active_ep.compare_exchange(
                                usize::MAX,
                                endpoint_idx,
                                Ordering::Relaxed,
                                Ordering::Relaxed,
                            );
                            if t0.elapsed() >= dl_warmup && !done.load(Ordering::Relaxed) {
                                bytes.fetch_add(n as u64, Ordering::Relaxed);
                            }
                        }
                        Err(_) => {
                            read_err = true;
                            break;
                        }
                    }
                }
                if !got_bytes || read_err {
                    endpoint_idx = (endpoint_idx + 1) % ep_count;
                    consecutive_failures += 1;
                    if consecutive_failures == ep_count {
                        std::thread::sleep(Duration::from_millis(150));
                    } else if consecutive_failures >= ep_count * 2 {
                        break;
                    }
                }
            }
        }));
    }
    let mut down_mbps = 0.0f64;
    while dl_start.elapsed() < dl_duration {
        if SPEEDTEST_CANCEL.load(Ordering::Relaxed) {
            dl_done.store(true, Ordering::SeqCst);
            for h in dl_handles {
                let _ = h.join();
            }
            return None;
        }
        std::thread::sleep(Duration::from_millis(150));
        let elapsed = dl_start.elapsed();
        if elapsed > dl_warmup {
            let meas_s = (elapsed - dl_warmup).as_secs_f64().max(0.1);
            let total = dl_bytes.load(Ordering::Relaxed);
            down_mbps = ((total as f64 * 8.0) / meas_s / 1_000_000.0 * 10.0).round() / 10.0;
            emit(
                "network-event",
                json!({ "type": "speedtest-progress", "phase": "download", "currentMbps": down_mbps }),
            );
        }
    }
    dl_done.store(true, Ordering::SeqCst);
    let dl_meas_s = dl_start.elapsed().saturating_sub(dl_warmup).as_secs_f64().max(0.1);
    let dl_total = dl_bytes.load(Ordering::Relaxed);
    for h in dl_handles {
        let _ = h.join();
    }
    if dl_total > 0 {
        down_mbps = ((dl_total as f64 * 8.0) / dl_meas_s / 1_000_000.0 * 10.0).round() / 10.0;
    }
    let ep_idx = active_endpoint.load(Ordering::Relaxed);
    let server_name = endpoints
        .get(ep_idx)
        .map(|(name, _)| *name)
        .unwrap_or(endpoints[0].0);
    Some((down_mbps, server_name))
}

pub fn speedtest_with_emit(emit: &(dyn Fn(&str, Value) + Send + Sync)) -> Value {
    SPEEDTEST_CANCEL.store(false, Ordering::SeqCst);
    emit("network-event", json!({ "type": "speedtest-start" }));
    emit("network-event", json!({ "type": "speedtest-progress", "phase": "ping" }));

    // Phase 1 : ping + jitter (5 sondes TCP vers Cloudflare)
    let mut pings = Vec::new();
    for _ in 0..5 {
        if SPEEDTEST_CANCEL.load(Ordering::Relaxed) {
            emit("network-event", json!({ "type": "speedtest-cancelled" }));
            return json!({ "success": false, "cancelled": true });
        }
        let p = tcp_ping_ms_timeout("1.1.1.1", 443, 800);
        if p > 0 {
            pings.push(p as f64);
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    let ping = if !pings.is_empty() {
        (pings.iter().sum::<f64>() / pings.len() as f64).round() as u64
    } else {
        0
    };
    let jitter = if pings.len() >= 2 {
        let mean = pings.iter().sum::<f64>() / pings.len() as f64;
        ((pings.iter().map(|v| (v - mean).abs()).sum::<f64>() / pings.len() as f64) * 10.0).round() / 10.0
    } else {
        0.0
    };

    // Phase 2 : téléchargement multi-flux (6 connexions parallèles, ~6 s, chauffe TCP/TLS 600 ms exclue)
    let Some((down_mbps, server_name)) =
        run_download_phase(Duration::from_secs(6), Duration::from_millis(600), emit)
    else {
        emit("network-event", json!({ "type": "speedtest-cancelled" }));
        return json!({ "success": false, "cancelled": true });
    };
    emit("network-event", json!({ "type": "speedtest-progress", "phase": "download-complete", "finalDownMbps": down_mbps }));

    // Phase 3 : envoi multi-flux (4 connexions parallèles, ~5 s, blocs de 4 Mo, chauffe 500 ms exclue)
    let up_start = Instant::now();
    let up_warmup = Duration::from_millis(500);
    let up_duration = Duration::from_secs(5);
    let up_done = Arc::new(AtomicBool::new(false));
    let up_bytes = Arc::new(AtomicU64::new(0));
    let payload = Arc::new(vec![0u8; 4_000_000]);
    let mut up_handles = Vec::with_capacity(4);
    for _ in 0..4 {
        let done = up_done.clone();
        let bytes = up_bytes.clone();
        let data = payload.clone();
        let t0 = up_start;
        up_handles.push(std::thread::spawn(move || {
            let local_agent = speedtest_agent(2, 5, 10);
            let mut ep_idx = 0usize;
            let mut consecutive_failures = 0usize;
            let ep_count = UPLOAD_ENDPOINTS.len();
            while !done.load(Ordering::Relaxed) && !SPEEDTEST_CANCEL.load(Ordering::Relaxed) {
                let (_, url) = UPLOAD_ENDPOINTS[ep_idx];
                if local_agent
                    .post(url)
                    .header("User-Agent", concat!("Vanguard-Core/", env!("CARGO_PKG_VERSION")))
                    .header("Content-Type", "application/octet-stream")
                    .send(&data[..])
                    .is_ok()
                {
                    consecutive_failures = 0;
                    if t0.elapsed() >= up_warmup && !done.load(Ordering::Relaxed) {
                        bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
                    }
                } else {
                    ep_idx = (ep_idx + 1) % ep_count;
                    consecutive_failures += 1;
                    if consecutive_failures >= ep_count * 2 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(120));
                }
            }
        }));
    }
    let mut up_mbps = 0.0f64;
    while up_start.elapsed() < up_duration {
        if SPEEDTEST_CANCEL.load(Ordering::Relaxed) {
            up_done.store(true, Ordering::SeqCst);
            for h in up_handles { let _ = h.join(); }
            emit("network-event", json!({ "type": "speedtest-cancelled" }));
            return json!({ "success": false, "cancelled": true });
        }
        std::thread::sleep(Duration::from_millis(180));
        let elapsed = up_start.elapsed();
        if elapsed > up_warmup {
            let meas_s = (elapsed - up_warmup).as_secs_f64().max(0.1);
            let total = up_bytes.load(Ordering::Relaxed);
            if total > 0 {
                up_mbps = ((total as f64 * 8.0) / meas_s / 1_000_000.0 * 10.0).round() / 10.0;
                emit("network-event", json!({ "type": "speedtest-progress", "phase": "upload", "finalDownMbps": down_mbps, "currentMbps": up_mbps }));
            }
        }
    }
    up_done.store(true, Ordering::SeqCst);
    let up_meas_s = up_start.elapsed().saturating_sub(up_warmup).as_secs_f64().max(0.1);
    let up_total = up_bytes.load(Ordering::Relaxed);
    for h in up_handles { let _ = h.join(); }
    if up_total > 0 {
        up_mbps = ((up_total as f64 * 8.0) / up_meas_s / 1_000_000.0 * 10.0).round() / 10.0;
    }

    let grade = if down_mbps >= 300.0 && ping > 0 && ping <= 25 {
        "A+"
    } else if down_mbps >= 100.0 && ping > 0 && ping <= 45 {
        "A"
    } else if down_mbps >= 40.0 {
        "B"
    } else if down_mbps >= 15.0 {
        "C"
    } else {
        "D"
    };

    let ts = chrono::Local::now().format("%H:%M:%S").to_string();
    let result = json!({
        "downloadMbps": down_mbps,
        "uploadMbps": up_mbps,
        "pingMs": ping,
        "jitterMs": jitter,
        "server": server_name,
        "timestamp": ts,
        "report": { "overallGrade": grade }
    });
    profile::save_profile_patch(&json!({ "lastSpeedResult": result }));
    emit("network-event", json!({ "type": "speedtest-complete", "result": result }));
    json!({
        "success": down_mbps > 0.0,
        "result": result,
        "downloadMbps": down_mbps,
        "uploadMbps": up_mbps,
        "pingMs": ping,
        "jitterMs": jitter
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
    invalidate_adapter_cache();
    let _ = win_util::cmd_hidden("ipconfig").arg("/flushdns").output();
    let netsh = win_util::cmd_hidden("netsh")
        .args(["int", "tcp", "set", "global", "autotuninglevel=normal"])
        .output();
    let ok = netsh.map(|o| o.status.success()).unwrap_or(false);
    if !ok {
        return json!({
            "success": false,
            "error": "Droits administrateur requis pour optimiser la pile TCP/IP."
        });
    }
    desktop_notifier::notify(
        "network",
        "success",
        "Pile TCP/IP optimisée",
        "Cache DNS purgé et auto-tuning TCP standard appliqué.",
        Some("network"),
    );
    json!({ "success": true, "message": "Cache DNS purgé et réglages TCP standard optimisés." })
}

pub fn restore_tcp_stack() -> Value {
    invalidate_adapter_cache();
    let _ = win_util::cmd_hidden("ipconfig").arg("/flushdns").output();
    let netsh = win_util::cmd_hidden("netsh")
        .args(["int", "tcp", "set", "global", "autotuninglevel=normal"])
        .output();
    let ok = netsh.map(|o| o.status.success()).unwrap_or(false);
    if !ok {
        return json!({
            "success": false,
            "error": "Droits administrateur requis pour rétablir la pile TCP/IP."
        });
    }
    json!({ "success": true, "message": "Pile TCP/IP standard rétablie et cache DNS purgé." })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_endpoints_are_valid_and_avoid_slow_or_blocked_urls() {
        assert!(DOWNLOAD_ENDPOINTS.len() >= 4);
        assert!(UPLOAD_ENDPOINTS.len() >= 2);
        for (name, url) in DOWNLOAD_ENDPOINTS.iter().chain(UPLOAD_ENDPOINTS.iter()) {
            assert!(!name.is_empty());
            assert!(url.starts_with("https://"), "URL must use HTTPS: {url}");
            assert!(
                !url.contains("bytes=100000000"),
                "Cloudflare blocks 100 MB single __down requests with HTTP 403"
            );
            assert!(
                !url.contains("proof.ovh.net"),
                "proof.ovh.net hangs >10s and starves the speedtest window"
            );
        }
    }

    #[test]
    #[ignore]
    fn live_speedtest_download_check() {
        for run in 1..=2 {
            SPEEDTEST_CANCEL.store(false, Ordering::SeqCst);
            let res = run_download_phase(
                Duration::from_secs(3),
                Duration::from_millis(500),
                &|_, _| {},
            );
            let (down_mbps, server) = res.expect("download phase should not be cancelled");
            println!("live_speedtest_download_check run #{run}: server={server} download={down_mbps:.1} Mbps");
            assert!(
                down_mbps > 50.0,
                "run #{run}: expected > 50 Mbps download, got {down_mbps:.1} Mbps"
            );
        }
    }
}
