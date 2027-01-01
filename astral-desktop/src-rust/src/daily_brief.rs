// Brief quotidien local déterministe (7 dimensions) + synthèse IA opt-in via OVHcloud si consentement accordé

use crate::{network, profile, security, telemetry, vault, vpn, win_util};
use serde_json::{Value, json};
use std::sync::{Mutex, OnceLock};

static BRIEF_CACHE: OnceLock<Mutex<Option<(i64, Value)>>> = OnceLock::new();

fn cache() -> &'static Mutex<Option<(i64, Value)>> {
    BRIEF_CACHE.get_or_init(|| Mutex::new(None))
}

#[allow(dead_code)]
pub fn get_ai_consent() -> Value {
    let c = profile::get_str("aiConsent", "declined");
    json!({ "success": true, "consent": c })
}

#[allow(dead_code)]
pub fn set_ai_consent(consent: &str) -> Value {
    let val = if consent == "granted" { "granted" } else { "declined" };
    profile::save_profile_patch(&json!({ "aiConsent": val }));
    if let Ok(mut g) = cache().lock() {
        *g = None;
    }
    json!({ "success": true, "consent": val })
}

pub fn get_daily_brief(force_refresh: bool) -> Value {
    let now = chrono::Utc::now().timestamp_millis();

    // Toujours recalculer les observations en direct (évite d'afficher des métriques figées 5 min)
    let metrics = telemetry::get_metrics();
    let d = &metrics["data"];
    let cpu = d["cpuPercent"].as_f64().unwrap_or(0.0).round() as u32;
    let ram = d["ramPercent"].as_f64().unwrap_or(0.0).round() as u32;
    let disk_free = d["diskFreeGB"].as_f64().unwrap_or(0.0);
    let disk_used = d["diskUsedGB"].as_f64().unwrap_or(0.0);
    let disk_total = (disk_free + disk_used).max(1.0);
    let disk_pct = ((disk_used / disk_total) * 100.0).round() as u32;

    let sec = security::get_status();
    let rt = sec.get("realTimeEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let threats = sec.get("threatsCount").and_then(|v| v.as_u64()).unwrap_or(0);

    let vpn_st = vpn::get_status();
    let vpn_on = vpn_st.get("connected").and_then(|v| v.as_bool()).unwrap_or(false);
    let ping = network::tcp_ping_ms("1.1.1.1", 443);

    let v_st = vault::get_status();
    let vault_open = v_st.get("isOpen").and_then(|v| v.as_bool()).unwrap_or(false);

    // Seuil adapté aux SSD 250 Go : avertissement seulement si < 15 Go ET > 92%
    let (storage_status, storage_detail) = if disk_free < 8.0 {
        ("alert", format!("{disk_free:.0} Go libres sur {disk_total:.0} Go — espace critique"))
    } else if disk_free < 15.0 && disk_pct > 92 {
        ("warning", format!("{disk_free:.0} Go libres sur {disk_total:.0} Go — nettoyage conseillé"))
    } else {
        ("ok", format!("{disk_free:.0} Go libres sur {disk_total:.0} Go"))
    };

    let prot_status = if threats > 0 { "alert" } else if !rt { "warning" } else { "ok" };
    let prot_detail = if threats > 0 {
        format!("{threats} menace(s) détectée(s)")
    } else if !rt {
        "Protection temps réel désactivée".into()
    } else {
        "Protection Windows & Sentinelle actives".into()
    };

    // Aligné sur v1.0.13 : la charge durable se base uniquement sur la RAM (>= 90 %), jamais sur un pic CPU transitoire
    let load_status = if ram >= 90 { "warning" } else { "ok" };
    let headline = if prot_status == "alert" || storage_status == "alert" {
        "Point d'attention détecté sur votre PC".to_string()
    } else if storage_status == "warning" || prot_status == "warning" || load_status == "warning" {
        "Votre PC fonctionne normalement avec une recommandation mineure".to_string()
    } else {
        "Système sain, stable et opérationnel".to_string()
    };

    let summary = format!(
        "CPU {cpu}%, RAM {ram}%, disque C: {disk_free:.0} Go disponibles, {}. {}",
        if ping > 0 { format!("latence {ping} ms") } else { "réseau actif".into() },
        if vpn_on { "Tunnel VPN actif." } else { "Connexion directe (VPN inactif)." }
    );

    let mut source = "deterministic".to_string();
    let mut provider_name: Option<String> = None;
    let mut model_name: Option<String> = None;
    let mut final_headline = headline;
    let mut final_summary = summary;
    let mut cached_until = now + 300_000;

    let cached_ai = if !force_refresh && profile::get_str("aiConsent", "declined") == "granted" {
        cache().lock().ok().and_then(|g| {
            g.as_ref().and_then(|(ts, val)| {
                if now - *ts < 300_000 {
                    let b = &val["brief"];
                    if b["source"].as_str() == Some("generated") {
                        Some((
                            b["headline"].as_str().unwrap_or("").to_string(),
                            b["summary"].as_str().unwrap_or("").to_string(),
                            b["providerName"].as_str().map(|s| s.to_string()),
                            b["modelName"].as_str().map(|s| s.to_string()),
                            *ts + 300_000,
                        ))
                    } else {
                        None
                    }
                } else {
                    None
                }
            })
        })
    } else {
        None
    };

    if let Some((hl, sm, prov, mdl, until)) = cached_ai {
        final_headline = hl;
        final_summary = sm;
        source = "generated".to_string();
        provider_name = prov;
        model_name = mdl;
        cached_until = until;
    } else if profile::get_str("aiConsent", "declined") == "granted" {
        let prompt = format!(
            "En français, rédige un bilan système PC très concis en JSON strict {{\"headline\":\"...\",\"summary\":\"...\"}} (max 12 mots pour headline, max 28 mots pour summary). Données numériques anonymes : CPU {cpu}%, RAM {ram}%, Disque C: {disk_free:.0}/{disk_total:.0} Go libres, Defender actif={rt}, menaces={threats}, ping={ping} ms, VPN={vpn_on}, coffre ouvert={vault_open}."
        );
        let agent = win_util::http_agent(8);
        if let Ok(mut resp) = agent
            .post("https://vanguardcore.astraltechnologie.fr/api/support?action=chat")
            .header("Content-Type", "application/json")
            .send_json(json!({ "message": prompt, "history": [] }))
        {
            if let Ok(body) = resp.body_mut().read_json::<Value>() {
                if let Some(reply) = body.get("reply").and_then(|v| v.as_str()) {
                    let start = reply.find('{');
                    let end = reply.rfind('}');
                    if let (Some(s), Some(e)) = (start, end) {
                        if e > s {
                            if let Ok(parsed) = serde_json::from_str::<Value>(&reply[s..=e]) {
                                let hl = parsed.get("headline").and_then(|v| v.as_str()).unwrap_or("").trim();
                                let sm = parsed.get("summary").and_then(|v| v.as_str()).unwrap_or("").trim();
                                if !hl.is_empty() && !sm.is_empty() {
                                    final_headline = hl.to_string();
                                    final_summary = sm.to_string();
                                    source = "generated".to_string();
                                    provider_name = Some("Astral IA".to_string());
                                    model_name = Some("Groq".to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut suggested_actions: Vec<Value> = Vec::new();
    if threats > 0 || !rt {
        suggested_actions.push(json!({ "id": "sec-check", "label": "Ouvrir Sécurité", "tabTarget": "security" }));
    }
    if storage_status != "ok" {
        suggested_actions.push(json!({ "id": "disk-clean", "label": "Nettoyer les disques", "tabTarget": "performance" }));
    }
    if load_status != "ok" {
        suggested_actions.push(json!({ "id": "ram-boost", "label": "Alléger la mémoire", "tabTarget": "gaming" }));
    }

    let brief = json!({
        "source": source,
        "providerName": provider_name,
        "modelName": model_name,
        "headline": final_headline,
        "summary": final_summary,
        "observations": {
            "protection": { "status": prot_status, "label": "Sécurité", "detail": prot_detail },
            "storage": { "status": storage_status, "label": "Stockage C:", "detail": storage_detail },
            "workload": { "status": load_status, "label": "Charge", "detail": format!("CPU {cpu}% · RAM {ram}%") },
            "network": { "status": "ok", "label": "Réseau & VPN", "detail": if vpn_on { format!("VPN actif · {ping} ms") } else if ping > 0 { format!("Connexion directe · {ping} ms") } else { "Connexion active".into() } },
            "performance": { "status": load_status, "label": "Performance", "detail": format!("RAM {ram}% · CPU {cpu}%") },
            "maintenance": { "status": if storage_status == "ok" { "ok" } else { "warning" }, "label": "Maintenance", "detail": "Nettoyage & disques prêts" },
            "vault": { "status": "ok", "label": "Coffre-fort", "detail": if vault_open { "Coffre déverrouillé" } else { "Coffre verrouillé (VGV1)" } }
        },
        "suggestedActions": suggested_actions,
        "generatedAt": now,
        "cachedUntil": cached_until
    });
    let res = json!({ "success": true, "brief": brief, "data": brief });
    let _ = win_util::CREATE_NO_WINDOW;
    if source == "generated" {
        if let Ok(mut g) = cache().lock() {
            *g = Some((now, res.clone()));
        }
    }
    res
}
