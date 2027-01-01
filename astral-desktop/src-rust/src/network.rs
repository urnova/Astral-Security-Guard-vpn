// Réseau natif : interfaces, vrais DNS actifs, passerelle, latence TCP, speedtest réel et diagnostic Wi-Fi.

use crate::win_util;
use serde_json::{Value, json};
use std::io::Read;
use std::net::TcpStream;
use std::time::{Duration, Instant};

pub fn tcp_ping_ms(host: &str, port: u16) -> u64 {
    let addr = format!("{host}:{port}");
    let Ok(sock) = addr.parse() else { return 0 };
    let start = Instant::now();
    if TcpStream::connect_timeout(&sock, Duration::from_millis(1200)).is_ok() {
        start.elapsed().as_millis() as u64
    } else {
        0
    }
}

pub fn get_adapters() -> Value {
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

    json!({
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
    })
}

pub fn get_diagnostics() -> Value {
    let ad = get_adapters();
    let ping = tcp_ping_ms("1.1.1.1", 443);
    json!({
        "success": true,
        "pingMs": ping,
        "gateway": ad["gateway"],
        "localIp": ad["localIp"],
        "dnsServers": ad["dnsServers"],
        "dnsProvider": ad["dnsProvider"],
        "adapter": ad["activeAdapter"]
    })
}

pub fn test_dns_latencies() -> Value {
    let targets = [
        ("cloudflare", "Cloudflare", "1.1.1.1"),
        ("google", "Google", "8.8.8.8"),
        ("quad9", "Quad9", "9.9.9.9"),
        ("opendns", "OpenDNS", "208.67.222.222"),
    ];
    let mut results = Vec::new();
    for (id, name, ip) in targets {
        let lat = tcp_ping_ms(ip, 53);
        let lat = if lat == 0 { tcp_ping_ms(ip, 443) } else { lat };
        results.push(json!({
            "id": id,
            "name": name,
            "ip": ip,
            "latencyMs": lat,
            "reachable": lat > 0
        }));
    }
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
            let _ = win_util::cmd_hidden("ipconfig").arg("/flushdns").output();
            json!({ "success": true, "dns": dns })
        }
        Err(e) => json!({ "success": false, "error": format!("Droits administrateur requis pour modifier le DNS : {e}") }),
    }
}

pub fn flush_dns_cache() -> Value {
    match win_util::cmd_hidden("ipconfig").arg("/flushdns").output() {
        Ok(o) if o.status.success() => json!({ "success": true, "message": "Cache DNS purgé." }),
        _ => json!({ "success": false, "error": "Échec de purge du cache DNS." }),
    }
}

pub fn speedtest() -> Value {
    let ping = tcp_ping_ms("1.1.1.1", 443);
    let agent = win_util::http_agent(20);
    let start = Instant::now();
    let mut down_mbps = 0.0f64;
    if let Ok(mut resp) = agent
        .get("https://speed.cloudflare.com/__down?bytes=10000000")
        .header("User-Agent", "Vanguard-Core/2.0.0")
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
    json!({
        "success": down_mbps > 0.0,
        "downloadMbps": down_mbps,
        "uploadMbps": 0.0,
        "pingMs": ping
    })
}

pub fn wifi_diag() -> Value {
    let out = win_util::cmd_hidden("netsh")
        .args(["wlan", "show", "interfaces"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let connected = out.to_lowercase().contains("state") && out.to_lowercase().contains("connected");
    json!({ "success": true, "connected": connected, "raw": out })
}
