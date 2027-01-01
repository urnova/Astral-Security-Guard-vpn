// Notifications de bureau Vanguard natives (fenêtre bordless dédiée en bas à droite,
// au-dessus de la barre des tâches, sans vol de focus, adaptée dynamiquement au thème).

use crate::profile;
use base64::Engine;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

const LOGO_PNG: &[u8] = include_bytes!("../../src/assets/vanguard-logo.png");
const MAX_QUEUE: usize = 4;
const DEDUP_WINDOW_MS: i64 = 15_000;
const CARD_WIDTH: i32 = 372;
const CARD_HEIGHT: i32 = 96;
const MARGIN_LOGICAL: i32 = 16;

#[derive(Debug, Clone)]
pub struct DesktopNotification {
    #[allow(dead_code)]
    pub id: String,
    #[allow(dead_code)]
    pub category: String,
    pub label: String,
    pub severity: String,
    pub tone: Option<String>,
    pub title: String,
    pub message: String,
    pub sound_enabled: bool,
    pub volume: f32,
    pub action_tab: Option<String>,
    pub duration_ms: u64,
}

#[derive(Clone, Copy)]
struct ThemePalette {
    bg: &'static str,
    surface: &'static str,
    line: &'static str,
    text: &'static str,
    muted: &'static str,
    a1: &'static str,
}

fn palette_for_theme(theme: &str) -> ThemePalette {
    match theme {
        "cyber-cyan" => ThemePalette {
            bg: "#111619",
            surface: "#191e22",
            line: "#2a3138",
            text: "#eceef0",
            muted: "#a0a6af",
            a1: "#90b5ce",
        },
        "midnight-purple" => ThemePalette {
            bg: "#131218",
            surface: "#1c1b22",
            line: "#2d2b38",
            text: "#eceef0",
            muted: "#a0a6af",
            a1: "#b4a9d6",
        },
        "stealth-oled" => ThemePalette {
            bg: "#080909",
            surface: "#121514",
            line: "#252d29",
            text: "#e8edea",
            muted: "#a0a6af",
            a1: "#9bbdaa",
        },
        _ => ThemePalette {
            bg: "#131518",
            surface: "#1b1e23",
            line: "#2c3037",
            text: "#eceef0",
            muted: "#a0a6af",
            a1: "#8eaee8",
        },
    }
}

fn category_label(category: &str) -> &'static str {
    match normalize_category(category) {
        "security" => "Sécurité",
        "scanner" => "Téléchargements",
        "maintenance" => "Maintenance",
        "network" => "Réseau",
        "vpn" => "VPN",
        "vault" => "Coffre-fort",
        "updater" => "Mises à jour",
        _ => "Vanguard Core",
    }
}

fn normalize_category(category: &str) -> &'static str {
    match category.to_lowercase().as_str() {
        "security" | "defender" => "security",
        "scanner" | "download" | "downloads" => "scanner",
        "maintenance" | "cleanup" | "disk" => "maintenance",
        "network" | "doctor" | "wifi" => "network",
        "vpn" => "vpn",
        "vault" => "vault",
        "updater" | "update" => "updater",
        "gaming" | "game" | "system" | "perf" | "performance" => "system",
        _ => "system",
    }
}

fn logo_data_url() -> &'static str {
    static LOGO: OnceLock<String> = OnceLock::new();
    LOGO.get_or_init(|| {
        format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(LOGO_PNG)
        )
    })
}

fn queue_cell() -> &'static Mutex<VecDeque<DesktopNotification>> {
    static QUEUE: OnceLock<Mutex<VecDeque<DesktopNotification>>> = OnceLock::new();
    QUEUE.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn dedup_cell() -> &'static Mutex<HashMap<String, i64>> {
    static DEDUP: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    DEDUP.get_or_init(|| Mutex::new(HashMap::new()))
}

type TriggerFn = Box<dyn Fn() + Send + Sync>;
type UpdateEmitFn = Box<dyn Fn(Value) + Send + Sync>;

fn trigger_cell() -> &'static Mutex<Option<TriggerFn>> {
    static TRIGGER: OnceLock<Mutex<Option<TriggerFn>>> = OnceLock::new();
    TRIGGER.get_or_init(|| Mutex::new(None))
}

fn update_emit_cell() -> &'static Mutex<Option<UpdateEmitFn>> {
    static EMITTER: OnceLock<Mutex<Option<UpdateEmitFn>>> = OnceLock::new();
    EMITTER.get_or_init(|| Mutex::new(None))
}

pub fn init_trigger<F: Fn() + Send + Sync + 'static>(cb: F) {
    if let Ok(mut g) = trigger_cell().lock() {
        *g = Some(Box::new(cb));
    }
}

pub fn init_history_emitter<F: Fn(Value) + Send + Sync + 'static>(cb: F) {
    if let Ok(mut g) = update_emit_cell().lock() {
        *g = Some(Box::new(cb));
    }
}

fn fire_trigger() {
    if let Ok(g) = trigger_cell().lock() {
        if let Some(ref cb) = *g {
            cb();
        }
    }
}

fn emit_history_updated() {
    if let Ok(g) = update_emit_cell().lock() {
        if let Some(ref cb) = *g {
            cb(Value::Array(profile::get_notification_history()));
        }
    }
}

pub fn pop_next() -> Option<DesktopNotification> {
    queue_cell().lock().ok().and_then(|mut q| q.pop_front())
}

pub fn has_pending() -> bool {
    queue_cell()
        .lock()
        .ok()
        .map(|q| !q.is_empty())
        .unwrap_or(false)
}

pub fn sanitize_text(input: &str) -> String {
    let mut out = input.to_string();
    for key in ["masterKey=", "masterkey=", "password=", "Password="] {
        while let Some(pos) = out.find(key) {
            let start = pos;
            let rest = &out[pos + key.len()..];
            let end_rel = rest
                .find(|c: char| c.is_whitespace() || c == '&' || c == ';' || c == ',')
                .unwrap_or(rest.len());
            out.replace_range(start..pos + key.len() + end_rel, "[SECRET REDACTED]");
        }
    }
    // Masquer d'éventuelles clés de récupération au format XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX
    let tokens: Vec<String> = out
        .split_whitespace()
        .map(|tok| {
            let trimmed = tok.trim_matches(|c: char| ",.;:()[]{}\"'".contains(c));
            let parts: Vec<&str> = trimmed.split('-').collect();
            if parts.len() >= 7 && parts.iter().all(|p| p.len() == 4 && p.chars().all(|c| c.is_ascii_alphanumeric())) {
                tok.replace(trimmed, "[SECRET REDACTED]")
            } else {
                tok.to_string()
            }
        })
        .collect();
    let joined = tokens.join(" ");
    joined.chars().take(300).collect()
}

fn check_should_display(
    category: &str,
    severity: &str,
    prefs: &Value,
    profile_dnd: bool,
) -> (bool, Option<&'static str>) {
    let is_critical = severity.eq_ignore_ascii_case("critical");
    if is_critical {
        return (true, None);
    }
    let global_en = prefs
        .get("notificationsEnabled")
        .or_else(|| prefs.get("enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    if !global_en {
        return (false, Some("notifications_disabled"));
    }

    let dnd = prefs
        .get("dndEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(profile_dnd)
        || profile_dnd;
    if dnd {
        return (false, Some("do_not_disturb"));
    }

    let norm = normalize_category(category);
    if let Some(cats) = prefs.get("categories").and_then(|v| v.as_object()) {
        let cat_enabled = cats
            .get(norm)
            .or_else(|| match norm {
                "scanner" => cats.get("download"),
                "system" => cats.get("gaming"),
                _ => None,
            })
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if !cat_enabled {
            return (false, Some("category_disabled"));
        }
    }

    (true, None)
}

fn enqueue(item: DesktopNotification) {
    if let Ok(mut q) = queue_cell().lock() {
        if q.len() >= MAX_QUEUE {
            if let Some(idx) = q.iter().position(|x| x.severity != "critical") {
                q.remove(idx);
            } else {
                q.pop_front();
            }
        }
        q.push_back(item);
    }
    fire_trigger();
}

pub fn evaluate_and_enqueue(
    category: &str,
    severity: &str,
    tone: Option<&str>,
    title: &str,
    message: &str,
    dedup_key: Option<&str>,
    action_tab: Option<&str>,
) -> Value {
    let clean_title = sanitize_text(title);
    let clean_msg = sanitize_text(message);
    let norm_cat = normalize_category(category);
    let norm_sev = match severity.to_lowercase().as_str() {
        "critical" => "critical",
        "alert" | "error" => "alert",
        "warning" | "warn" => "warning",
        "success" => "info",
        _ => "info",
    };
    let resolved_tone = if severity.eq_ignore_ascii_case("success") {
        Some("success".to_string())
    } else {
        tone.map(|s| s.to_string())
    };

    // Déduplication anti-avalanche (15 s)
    if let Some(dk) = dedup_key.filter(|s| !s.is_empty()) {
        let now = chrono::Utc::now().timestamp_millis();
        if let Ok(mut d) = dedup_cell().lock() {
            d.retain(|_, ts| now - *ts < DEDUP_WINDOW_MS);
            if let Some(prev) = d.get(dk) {
                if now - *prev < DEDUP_WINDOW_MS {
                    return json!({
                        "success": true,
                        "delivered": false,
                        "delivery": "deduplicated",
                        "reason": "deduplicated",
                        "notification": Value::Null
                    });
                }
            }
            d.insert(dk.to_string(), now);
        }
    }

    // Persistance historique
    let stored = profile::push_notification(
        norm_cat,
        if resolved_tone.as_deref() == Some("success") { "success" } else { norm_sev },
        &clean_title,
        &clean_msg,
        action_tab,
    );
    emit_history_updated();

    let prof = profile::load_profile();
    let prefs = prof.get("notificationPrefs").cloned().unwrap_or_else(|| json!({}));
    let profile_dnd = prof.get("dndEnabled").and_then(|v| v.as_bool()).unwrap_or(false);

    let (should_show, reason) = check_should_display(norm_cat, norm_sev, &prefs, profile_dnd);
    if !should_show {
        return json!({
            "success": true,
            "delivered": false,
            "delivery": "history_only",
            "reason": reason,
            "notification": stored
        });
    }

    let sound_enabled = resolve_sound_enabled(&prof) && !profile_dnd;
    let volume = resolve_sound_volume(&prof);
    let duration_ms = if norm_sev == "critical" || norm_sev == "alert" {
        10_000
    } else {
        6_000
    };

    let notif = DesktopNotification {
        id: stored["id"].as_str().unwrap_or_default().to_string(),
        category: norm_cat.to_string(),
        label: category_label(norm_cat).to_string(),
        severity: norm_sev.to_string(),
        tone: resolved_tone,
        title: clean_title,
        message: clean_msg,
        sound_enabled,
        volume,
        action_tab: action_tab.map(|s| s.to_string()),
        duration_ms,
    };

    enqueue(notif);
    json!({
        "success": true,
        "delivered": true,
        "delivery": "shown",
        "reason": Value::Null,
        "notification": stored
    })
}

/// Résout l'état audio en donnant priorité à `notificationPrefs.soundEnabled`, puis à la clé racine
/// `soundEnabled` (compatibilité immédiate avec les anciens profils où `notificationPrefs.sound` valait `false`).
pub fn resolve_sound_enabled(prof: &Value) -> bool {
    let prefs = prof.get("notificationPrefs");
    if let Some(b) = prefs.and_then(|p| p.get("soundEnabled")).and_then(|v| v.as_bool()) {
        return b;
    }
    if let Some(b) = prof.get("soundEnabled").and_then(|v| v.as_bool()) {
        return b;
    }
    if let Some(b) = prefs.and_then(|p| p.get("sound")).and_then(|v| v.as_bool()) {
        return b;
    }
    true
}

pub fn resolve_sound_volume(prof: &Value) -> f32 {
    let prefs = prof.get("notificationPrefs");
    let pct = prefs
        .and_then(|p| p.get("soundVolume"))
        .or_else(|| prof.get("soundVolume"))
        .and_then(|v| v.as_f64())
        .unwrap_or(70.0)
        .clamp(0.0, 100.0);
    (pct / 100.0) as f32
}

/// Raccourci ergonomique pour les modules backend Rust.
pub fn notify(
    category: &str,
    severity: &str,
    title: &str,
    message: &str,
    action_tab: Option<&str>,
) -> Value {
    evaluate_and_enqueue(category, severity, None, title, message, None, action_tab)
}

/// Raccourci avec clé de déduplication (ex: jeu lancé/fermé, téléchargement).
pub fn notify_dedup(
    category: &str,
    severity: &str,
    title: &str,
    message: &str,
    dedup_key: &str,
    action_tab: Option<&str>,
) -> Value {
    evaluate_and_enqueue(
        category,
        severity,
        None,
        title,
        message,
        Some(dedup_key),
        action_tab,
    )
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn accent_color(n: &DesktopNotification) -> &'static str {
    match n.severity.as_str() {
        "critical" | "alert" => "#df8585",
        "warning" => "#d6ad68",
        _ => {
            if n.tone.as_deref() == Some("success") {
                "#68b894"
            } else {
                "#7aa7d4"
            }
        }
    }
}

fn tone_kind(n: &DesktopNotification) -> &'static str {
    match n.severity.as_str() {
        "critical" | "alert" => "alert",
        "warning" => "warning",
        _ => {
            if n.tone.as_deref() == Some("success") {
                "success"
            } else {
                "info"
            }
        }
    }
}

#[allow(dead_code)]
pub fn build_notification_html(n: &DesktopNotification) -> String {
    let theme = profile::get_str("theme", "vanguard-dark");
    build_notification_html_with_theme(n, &theme)
}

pub fn build_notification_html_with_theme(n: &DesktopNotification, theme: &str) -> String {
    let p = palette_for_theme(theme);
    let accent = accent_color(n);
    let logo = logo_data_url();
    let sound_js = if n.sound_enabled && n.volume > 0.0 {
        let kind = tone_kind(n);
        let vol = format!("{:.2}", n.volume);
        format!(
            r#"(function(kind,volume){{
var C=window.AudioContext||window.webkitAudioContext;if(!C||!(volume>0))return;
try{{
var ctx=new C();if(ctx.state==='suspended')ctx.resume();
var t0=ctx.currentTime,m=ctx.createGain();
m.gain.setValueAtTime(Math.min(1,volume)*0.4,t0);m.connect(ctx.destination);
function tone(type,f0,f1,start,dur,lvl){{
var o=ctx.createOscillator(),g=ctx.createGain();
o.type=type;o.frequency.setValueAtTime(f0,t0+start);
if(f1!==f0)o.frequency.exponentialRampToValueAtTime(f1,t0+start+dur*0.8);
g.gain.setValueAtTime(lvl,t0+start);
g.gain.exponentialRampToValueAtTime(0.001,t0+start+dur);
o.connect(g);g.connect(m);o.start(t0+start);o.stop(t0+start+dur+0.02);
}}
if(kind==='alert'){{tone('sawtooth',880,600,0,0.20,0.85);tone('sawtooth',880,600,0.24,0.20,0.85);tone('sawtooth',980,520,0.48,0.30,0.90);}}
else if(kind==='warning'){{tone('triangle',540,340,0,0.13,0.75);tone('triangle',540,340,0.17,0.14,0.75);}}
else if(kind==='success'){{tone('sine',587.33,587.33,0,0.2,0.4);tone('sine',880,880,0.12,0.26,0.5);}}
else{{tone('sine',587.33,880,0,0.2,0.4);}}
setTimeout(function(){{try{{ctx.close();}}catch(e){{}}}},1300);
}}catch(e){{}}
}})('{kind}',{vol});"#
        )
    } else {
        String::new()
    };

    let dur_s = format!("{:.2}s", n.duration_ms as f64 / 1000.0);
    format!(
        r#"<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8">
<style>
*{{box-sizing:border-box;margin:0;padding:0}}
html,body{{width:100%;height:100%;background:{surface};overflow:hidden;font-family:"Inter","Segoe UI",system-ui,-apple-system,sans-serif;-webkit-user-select:none;user-select:none}}
.card{{position:relative;width:100%;height:100%;background:{surface};border:1px solid {line};border-left:3px solid {accent};border-radius:10px;padding:12px 36px 12px 14px;display:flex;align-items:center;gap:12px;cursor:pointer;color:{text};overflow:hidden;animation:slideIn .18s cubic-bezier(.2,.7,.2,1) both}}
.card:hover{{border-color:{a1}}}
.logo{{width:28px;height:28px;flex:none;object-fit:contain;border-radius:6px}}
.body{{min-width:0;flex:1}}
.label{{font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:{muted};margin-bottom:3px;display:flex;align-items:center;gap:6px}}
.dot{{width:6px;height:6px;border-radius:50%;background:{accent};flex:none;box-shadow:0 0 8px {accent}}}
.title{{font-size:13px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:{text}}}
.msg{{font-size:11.5px;line-height:1.38;color:{muted};margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}}
.close{{position:absolute;top:8px;right:8px;width:22px;height:22px;border-radius:6px;border:1px solid transparent;background:transparent;color:{muted};font-size:12px;cursor:pointer;display:grid;place-items:center;transition:all .12s ease}}
.close:hover{{background:{bg};border-color:{line};color:{text}}}
.life{{position:absolute;left:0;bottom:0;height:2px;background:{accent};opacity:.55;width:100%;transform-origin:left center;animation:shrink {dur_s} linear forwards}}
@keyframes slideIn{{from{{opacity:0;transform:translateX(14px)}}to{{opacity:1;transform:none}}}}
@keyframes shrink{{from{{transform:scaleX(1)}}to{{transform:scaleX(0)}}}}
</style></head><body>
<div class="card" id="card" role="alert" tabindex="0" title="Ouvrir Vanguard Core">
<img class="logo" src="{logo}" alt="Vanguard Core">
<div class="body">
<div class="label"><span class="dot"></span>{label}</div>
<div class="title">{title}</div>
<div class="msg">{msg}</div>
</div>
<button class="close" id="close" aria-label="Fermer la notification" title="Fermer">✕</button>
<div class="life"></div>
</div>
<script>
document.getElementById('card').addEventListener('click',function(){{window.ipc&&window.ipc.postMessage('open');}});
document.getElementById('close').addEventListener('click',function(e){{e.stopPropagation();window.ipc&&window.ipc.postMessage('close');}});
document.addEventListener('keydown',function(e){{if(e.key==='Escape'){{window.ipc&&window.ipc.postMessage('close');}}else if(e.key==='Enter'){{window.ipc&&window.ipc.postMessage('open');}}}});
{sound_js}
</script></body></html>"#,
        surface = p.surface,
        bg = p.bg,
        line = p.line,
        text = p.text,
        muted = p.muted,
        a1 = p.a1,
        accent = accent,
        logo = logo,
        label = escape_html(&n.label),
        title = escape_html(&n.title),
        msg = escape_html(&n.message),
        dur_s = dur_s,
        sound_js = sound_js,
    )
}

pub fn logical_size() -> (i32, i32) {
    (CARD_WIDTH, CARD_HEIGHT)
}

pub fn to_js_payload(n: &DesktopNotification) -> Value {
    let theme = profile::get_str("theme", "vanguard-dark");
    let p = palette_for_theme(&theme);
    json!({
        "theme": theme,
        "bg": p.bg,
        "surface": p.surface,
        "line": p.line,
        "text": p.text,
        "muted": p.muted,
        "a1": p.a1,
        "accent": accent_color(n),
        "toneKind": tone_kind(n),
        "label": n.label,
        "title": n.title,
        "message": n.message,
        "soundEnabled": n.sound_enabled,
        "volume": n.volume,
        "durationMs": n.duration_ms
    })
}

/// Coquille HTML sombre préchauffée une seule fois au démarrage (zéro flash blanc,
/// zéro protocole custom, logo officiel PNG embarqué, Web Audio pilotable via __showToast / __stopAudio).
pub fn host_shell_html() -> String {
    let logo = logo_data_url();
    format!(
        r#"<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8">
<style>
:root{{--bg:#131518;--surface:#1b1e23;--line:#2c3037;--text:#eceef0;--muted:#a0a6af;--a1:#8eaee8;--accent:#7aa7d4}}
*{{box-sizing:border-box;margin:0;padding:0}}
html,body{{width:100%;height:100%;background:var(--surface);overflow:hidden;font-family:"Inter","Segoe UI",system-ui,-apple-system,sans-serif;-webkit-user-select:none;user-select:none;color:var(--text)}}
.card{{position:relative;width:100%;height:100%;background:var(--surface);border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:10px;padding:12px 36px 12px 14px;display:flex;align-items:center;gap:12px;cursor:pointer;overflow:hidden;transition:border-color .14s ease}}
.card:hover{{border-color:var(--a1)}}
.logo{{width:28px;height:28px;flex:none;object-fit:contain;border-radius:6px}}
.body{{min-width:0;flex:1}}
.label{{font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin-bottom:3px;display:flex;align-items:center;gap:6px}}
.dot{{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:none;box-shadow:0 0 8px var(--accent)}}
.title{{font-size:13px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text)}}
.msg{{font-size:11.5px;line-height:1.38;color:var(--muted);margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}}
.close{{position:absolute;top:8px;right:8px;width:22px;height:22px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--muted);font-size:12px;cursor:pointer;display:grid;place-items:center;transition:all .12s ease}}
.close:hover{{background:var(--bg);border-color:var(--line);color:var(--text)}}
.life{{position:absolute;left:0;bottom:0;height:2px;background:var(--accent);opacity:.6;width:100%;transform-origin:left center;transform:scaleX(1)}}
.life.run{{animation-name:shrink;animation-timing-function:linear;animation-fill-mode:forwards}}
@keyframes shrink{{from{{transform:scaleX(1)}}to{{transform:scaleX(0)}}}}
</style></head><body>
<div class="card" id="card" role="alert" tabindex="0" title="Ouvrir Vanguard Core">
<img class="logo" src="{logo}" alt="Vanguard Core">
<div class="body">
<div class="label"><span class="dot"></span><span id="lbl">Vanguard Core</span></div>
<div class="title" id="ttl"></div>
<div class="msg" id="msg"></div>
</div>
<button class="close" id="close" aria-label="Fermer la notification" title="Fermer">✕</button>
<div class="life" id="life"></div>
</div>
<script>
window.__activeAudioCtx=null;
window.__stopAudio=function(){{
  try{{if(window.__activeAudioCtx){{window.__activeAudioCtx.close();window.__activeAudioCtx=null;}}}}catch(e){{}}
}};
function playTone(kind,volume){{
  window.__stopAudio();
  var C=window.AudioContext||window.webkitAudioContext;
  if(!C||!(volume>0))return;
  try{{
    var ctx=new C();
    window.__activeAudioCtx=ctx;
    if(ctx.state==='suspended')ctx.resume();
    var t0=ctx.currentTime,m=ctx.createGain();
    m.gain.setValueAtTime(Math.min(1,volume)*0.4,t0);m.connect(ctx.destination);
    function tone(type,f0,f1,start,dur,lvl){{
      var o=ctx.createOscillator(),g=ctx.createGain();
      o.type=type;o.frequency.setValueAtTime(f0,t0+start);
      if(f1!==f0)o.frequency.exponentialRampToValueAtTime(f1,t0+start+dur*0.8);
      g.gain.setValueAtTime(lvl,t0+start);
      g.gain.exponentialRampToValueAtTime(0.001,t0+start+dur);
      o.connect(g);g.connect(m);o.start(t0+start);o.stop(t0+start+dur+0.02);
    }}
    if(kind==='alert'){{tone('sawtooth',880,600,0,0.20,0.85);tone('sawtooth',880,600,0.24,0.20,0.85);tone('sawtooth',980,520,0.48,0.30,0.90);}}
    else if(kind==='warning'){{tone('triangle',540,340,0,0.13,0.75);tone('triangle',540,340,0.17,0.14,0.75);}}
    else if(kind==='success'){{tone('sine',587.33,587.33,0,0.2,0.4);tone('sine',880,880,0.12,0.26,0.5);}}
    else{{tone('sine',587.33,880,0,0.2,0.4);}}
    setTimeout(function(){{if(window.__activeAudioCtx===ctx){{try{{ctx.close();}}catch(e){{}}window.__activeAudioCtx=null;}}}},1300);
  }}catch(e){{}}
}}
window.__showToast=function(p){{
  if(!p)return;
  var r=document.documentElement.style;
  if(p.bg)r.setProperty('--bg',p.bg);
  if(p.surface){{r.setProperty('--surface',p.surface);document.body.style.background=p.surface;}}
  if(p.line)r.setProperty('--line',p.line);
  if(p.text)r.setProperty('--text',p.text);
  if(p.muted)r.setProperty('--muted',p.muted);
  if(p.a1)r.setProperty('--a1',p.a1);
  if(p.accent)r.setProperty('--accent',p.accent);
  document.getElementById('lbl').textContent=p.label||'Vanguard Core';
  document.getElementById('ttl').textContent=p.title||'';
  document.getElementById('msg').textContent=p.message||'';
  var life=document.getElementById('life');
  life.classList.remove('run');
  life.style.animationDuration=((p.durationMs||6000)/1000).toFixed(2)+'s';
  void life.offsetWidth;
  life.classList.add('run');
}};
document.getElementById('card').addEventListener('click',function(){{window.ipc&&window.ipc.postMessage('open');}});
document.getElementById('close').addEventListener('click',function(e){{e.stopPropagation();window.ipc&&window.ipc.postMessage('close');}});
document.addEventListener('keydown',function(e){{if(e.key==='Escape'){{window.ipc&&window.ipc.postMessage('close');}}else if(e.key==='Enter'){{window.ipc&&window.ipc.postMessage('open');}}}});
</script></body></html>"#
    )
}

/// Synthétise un flux WAV PCM 16-bit mono 44 100 Hz reproduisant exactement les 4 timbres Vanguard.
pub fn synthesize_tone_wav(kind: &str, volume: f32) -> Vec<u8> {
    let vol = volume.clamp(0.0, 1.0);
    if vol <= 0.0 {
        return Vec::new();
    }
    const SR: u32 = 44_100;
    struct ToneSeg {
        wave: u8, // 0=sine, 1=triangle, 2=sawtooth
        f0: f64,
        f1: f64,
        start: f64,
        dur: f64,
        lvl: f64,
    }
    let (segs, total_s): (&[ToneSeg], f64) = match kind {
        "alert" => (
            &[
                ToneSeg { wave: 2, f0: 880.0, f1: 600.0, start: 0.0, dur: 0.20, lvl: 0.85 },
                ToneSeg { wave: 2, f0: 880.0, f1: 600.0, start: 0.24, dur: 0.20, lvl: 0.85 },
                ToneSeg { wave: 2, f0: 980.0, f1: 520.0, start: 0.48, dur: 0.30, lvl: 0.90 },
            ],
            0.84,
        ),
        "warning" => (
            &[
                ToneSeg { wave: 1, f0: 540.0, f1: 340.0, start: 0.0, dur: 0.13, lvl: 0.75 },
                ToneSeg { wave: 1, f0: 540.0, f1: 340.0, start: 0.17, dur: 0.14, lvl: 0.75 },
            ],
            0.36,
        ),
        "success" => (
            &[
                ToneSeg { wave: 0, f0: 587.33, f1: 587.33, start: 0.0, dur: 0.20, lvl: 0.45 },
                ToneSeg { wave: 0, f0: 880.0, f1: 880.0, start: 0.12, dur: 0.26, lvl: 0.55 },
            ],
            0.42,
        ),
        _ => (
            &[ToneSeg { wave: 0, f0: 587.33, f1: 880.0, start: 0.0, dur: 0.20, lvl: 0.45 }],
            0.26,
        ),
    };

    let n_samples = (SR as f64 * total_s).round() as usize;
    let mut pcm = vec![0.0f64; n_samples];
    let master = vol as f64 * 0.45;
    let tau = std::f64::consts::TAU;

    for seg in segs {
        let i0 = (seg.start * SR as f64).round() as usize;
        let len = (seg.dur * SR as f64).round() as usize;
        let mut phase = 0.0f64;
        for k in 0..len {
            let idx = i0 + k;
            if idx >= n_samples {
                break;
            }
            let t = k as f64 / SR as f64;
            let ramp_t = (t / (seg.dur * 0.8).max(0.001)).clamp(0.0, 1.0);
            let freq = if (seg.f1 - seg.f0).abs() > 0.01 {
                seg.f0 * (seg.f1 / seg.f0).powf(ramp_t)
            } else {
                seg.f0
            };
            phase = (phase + freq / SR as f64).fract();
            let raw = match seg.wave {
                1 => 4.0 * (phase - 0.5).abs() - 1.0, // triangle
                2 => 2.0 * phase - 1.0,               // sawtooth
                _ => (phase * tau).sin(),             // sine
            };
            let env = (1.0 - (k as f64 / len.max(1) as f64)).powf(1.8);
            let attack = (t / 0.006).clamp(0.0, 1.0);
            pcm[idx] += raw * seg.lvl * env * attack * master;
        }
    }

    let data_bytes = (n_samples * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // Mono
    wav.extend_from_slice(&SR.to_le_bytes());
    wav.extend_from_slice(&(SR * 2).to_le_bytes()); // Byte rate
    wav.extend_from_slice(&2u16.to_le_bytes()); // Block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // Bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for s in pcm {
        let clamped = (s.clamp(-0.98, 0.98) * 32767.0).round() as i16;
        wav.extend_from_slice(&clamped.to_le_bytes());
    }
    wav
}

#[cfg(target_os = "windows")]
mod native_audio {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::{Mutex, OnceLock};

    const SND_ASYNC: u32 = 0x0001;
    const SND_NODEFAULT: u32 = 0x0002;
    const SND_MEMORY: u32 = 0x0004;
    const SND_FILENAME: u32 = 0x0002_0000;

    #[link(name = "winmm")]
    unsafe extern "system" {
        fn PlaySoundW(psz_sound: *const u16, hmod: *mut c_void, fdw_sound: u32) -> i32;
    }

    fn buf() -> &'static Mutex<Vec<u8>> {
        static BUF: OnceLock<Mutex<Vec<u8>>> = OnceLock::new();
        BUF.get_or_init(|| Mutex::new(Vec::new()))
    }

    pub fn play_wav_async(bytes: Vec<u8>) -> bool {
        if bytes.len() <= 44 {
            return false;
        }
        if let Ok(mut guard) = buf().lock() {
            unsafe {
                let _ = PlaySoundW(std::ptr::null(), std::ptr::null_mut(), 0);
                *guard = bytes;
                let ptr = guard.as_ptr() as *const u16;
                if PlaySoundW(ptr, std::ptr::null_mut(), SND_MEMORY | SND_ASYNC | SND_NODEFAULT) != 0 {
                    return true;
                }
                // Fallback fichier temporaire si SND_MEMORY échoue sur certains pilotes audio Windows
                let tmp = std::env::temp_dir().join("vanguard-notif-tone.wav");
                if std::fs::write(&tmp, &*guard).is_ok() {
                    let wide: Vec<u16> = tmp
                        .as_os_str()
                        .encode_wide()
                        .chain(std::iter::once(0))
                        .collect();
                    return PlaySoundW(wide.as_ptr(), std::ptr::null_mut(), SND_FILENAME | SND_ASYNC | SND_NODEFAULT) != 0;
                }
            }
        }
        false
    }

    pub fn stop() {
        unsafe {
            let _ = PlaySoundW(std::ptr::null(), std::ptr::null_mut(), 0);
        }
    }
}

pub fn play_sound_for(n: &DesktopNotification) {
    if !n.sound_enabled || n.volume <= 0.0 {
        return;
    }
    let wav = synthesize_tone_wav(tone_kind(n), n.volume);
    #[cfg(target_os = "windows")]
    native_audio::play_wav_async(wav);
    #[cfg(not(target_os = "windows"))]
    let _ = wav;
}

pub fn stop_sound() {
    #[cfg(target_os = "windows")]
    native_audio::stop();
}

#[cfg(target_os = "windows")]
static ANIM_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Configure la fenêtre de notification en fenêtre outil sans entrée barre des tâches,
/// sans vol de focus, sans WS_EX_LAYERED, coins arrondis Windows 11 et thème sombre DWM.
#[cfg(target_os = "windows")]
pub fn configure_tool_window_no_taskbar(hwnd_raw: *mut std::ffi::c_void) {
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Dwm::{
            DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
            DwmSetWindowAttribute,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GWL_EXSTYLE, GetWindowLongW, SetWindowLongW, WS_EX_APPWINDOW, WS_EX_LAYERED,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        };

        let hwnd = HWND(hwnd_raw);
        let mut ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        ex &= !(WS_EX_LAYERED.0 | WS_EX_APPWINDOW.0);
        ex |= WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0 | WS_EX_TOPMOST.0;
        SetWindowLongW(hwnd, GWL_EXSTYLE, ex as i32);

        let dark: i32 = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&dark) as u32,
        );
        let pref = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &pref as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&pref) as u32,
        );
    }
}

/// Retourne (offscreen_x, target_x, target_y, phys_w, phys_h) dans la zone utile de l'écran principal.
#[cfg(target_os = "windows")]
pub fn compute_slide_coords(scale_factor: f64) -> (i32, i32, i32, i32, i32) {
    unsafe {
        use windows::Win32::Foundation::RECT;
        use windows::Win32::UI::WindowsAndMessaging::{SPI_GETWORKAREA, SystemParametersInfoW};

        let scale = if scale_factor > 0.5 { scale_factor } else { 1.0 };
        let w = (CARD_WIDTH as f64 * scale).round() as i32;
        let h = (CARD_HEIGHT as f64 * scale).round() as i32;
        let margin = (MARGIN_LOGICAL as f64 * scale).round() as i32;

        let mut work = RECT::default();
        let ok = SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            Some(&mut work as *mut _ as *mut std::ffi::c_void),
            windows::Win32::UI::WindowsAndMessaging::SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
        .is_ok();

        if ok && (work.right - work.left) > w {
            let taskbar_top = work.top > 0;
            let offscreen_x = work.right + margin;
            let target_x = work.right - w - margin;
            let target_y = if taskbar_top {
                work.top + margin
            } else {
                work.bottom - h - margin
            };
            (offscreen_x, target_x, target_y, w, h)
        } else {
            (100 + w, 100, 100, w, h)
        }
    }
}

/// Fait glisser la fenêtre de notification depuis la droite (ease-out cubic, 60 FPS, zéro vol de focus).
#[cfg(target_os = "windows")]
pub fn slide_in_no_activate(hwnd_raw: *mut std::ffi::c_void, scale_factor: f64) {
    let my_seq = ANIM_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let hwnd_val = hwnd_raw as usize;
    let (offscreen_x, target_x, target_y, w, h) = compute_slide_coords(scale_factor);
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            HWND_TOPMOST, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_SHOWWINDOW,
            SetWindowPos, ShowWindow,
        };
        configure_tool_window_no_taskbar(hwnd_raw);
        let hwnd = HWND(hwnd_raw);
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            offscreen_x,
            target_y,
            w,
            h,
            SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    std::thread::spawn(move || {
        let steps = 12i32;
        for i in 1..=steps {
            std::thread::sleep(std::time::Duration::from_millis(14));
            if ANIM_SEQ.load(std::sync::atomic::Ordering::SeqCst) != my_seq {
                return;
            }
            let t = i as f64 / steps as f64;
            let ease = 1.0 - (1.0 - t).powi(3);
            let x = offscreen_x + ((target_x - offscreen_x) as f64 * ease).round() as i32;
            unsafe {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{
                    HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOSIZE, SetWindowPos,
                };
                let _ = SetWindowPos(
                    HWND(hwnd_val as *mut std::ffi::c_void),
                    Some(HWND_TOPMOST),
                    x,
                    target_y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        }
    });
}

/// Fait glisser la fenêtre de notification vers la droite avant de la masquer (ease-in cubic, 60 FPS).
#[cfg(target_os = "windows")]
pub fn slide_out_and_hide<F: FnOnce() + Send + 'static>(
    hwnd_raw: *mut std::ffi::c_void,
    scale_factor: f64,
    on_done: F,
) {
    let my_seq = ANIM_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let hwnd_val = hwnd_raw as usize;
    let (offscreen_x, target_x, target_y, _w, _h) = compute_slide_coords(scale_factor);
    std::thread::spawn(move || {
        let steps = 10i32;
        for i in 1..=steps {
            std::thread::sleep(std::time::Duration::from_millis(14));
            if ANIM_SEQ.load(std::sync::atomic::Ordering::SeqCst) != my_seq {
                return;
            }
            let t = i as f64 / steps as f64;
            let ease = t.powi(3);
            let x = target_x + ((offscreen_x - target_x) as f64 * ease).round() as i32;
            unsafe {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{
                    HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOSIZE, SetWindowPos,
                };
                let _ = SetWindowPos(
                    HWND(hwnd_val as *mut std::ffi::c_void),
                    Some(HWND_TOPMOST),
                    x,
                    target_y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        }
        unsafe {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{SW_HIDE, ShowWindow};
            let _ = ShowWindow(HWND(hwnd_val as *mut std::ffi::c_void), SW_HIDE);
        }
        on_done();
    });
}

/// Place la fenêtre de notification en bas à droite de la zone utile (utilisé par les tests).
#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn position_bottom_right_no_activate(hwnd_raw: *mut std::ffi::c_void, scale_factor: f64) {
    let (_offscreen_x, target_x, target_y, w, h) = compute_slide_coords(scale_factor);
    configure_tool_window_no_taskbar(hwnd_raw);
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            HWND_TOPMOST, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOSIZE, SWP_SHOWWINDOW, SetWindowPos, ShowWindow,
        };
        let hwnd = HWND(hwnd_raw);
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            target_x,
            target_y,
            w,
            h,
            SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            target_x,
            target_y,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_secrets_and_recovery_keys() {
        let s = "err masterKey=AbCd12345 password=mySecret123&x=1 AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-1111";
        let out = sanitize_text(s);
        assert!(!out.contains("AbCd12345"));
        assert!(!out.contains("mySecret123"));
        assert!(!out.contains("AAAA-BBBB-CCCC"));
        assert!(out.contains("[SECRET REDACTED]"));
    }

    #[test]
    fn respects_dnd_category_and_critical_bypass() {
        let prefs_dnd = json!({ "notificationsEnabled": true, "dndEnabled": true, "categories": { "vpn": true } });
        assert_eq!(check_should_display("vpn", "info", &prefs_dnd, false), (false, Some("do_not_disturb")));
        assert_eq!(check_should_display("security", "critical", &prefs_dnd, false), (true, None));

        let prefs_cat = json!({ "notificationsEnabled": true, "dndEnabled": false, "categories": { "vpn": false } });
        assert_eq!(check_should_display("vpn", "warning", &prefs_cat, false), (false, Some("category_disabled")));
        assert_eq!(check_should_display("security", "info", &prefs_cat, false), (true, None));

        let prefs_off = json!({ "notificationsEnabled": false });
        assert_eq!(check_should_display("system", "info", &prefs_off, false), (false, Some("notifications_disabled")));
        assert_eq!(check_should_display("scanner", "critical", &prefs_off, false), (true, None));
    }

    #[test]
    fn renders_themed_html_with_logo_and_escaped_text() {
        let n = DesktopNotification {
            id: "1".into(),
            category: "security".into(),
            label: "Sécurité".into(),
            severity: "warning".into(),
            tone: None,
            title: "<b>Alert</b>".into(),
            message: "Test <script>".into(),
            sound_enabled: false,
            volume: 0.5,
            action_tab: Some("security".into()),
            duration_ms: 6000,
        };
        let html = build_notification_html_with_theme(&n, "midnight-purple");
        assert!(html.contains("data:image/png;base64,"));
        assert!(html.contains("#1c1b22"));
        assert!(html.contains("#b4a9d6"));
        assert!(html.contains("&lt;b&gt;Alert&lt;/b&gt;"));
        assert!(html.contains("&lt;script&gt;"));
        assert!(!html.contains("<script>Test"));
        assert!(html.contains("background:#1c1b22"));
    }

    #[test]
    fn host_shell_html_is_dark_prewarmed_with_logo_and_audio() {
        let shell = host_shell_html();
        assert!(shell.contains("window.__showToast"));
        assert!(shell.contains("window.__stopAudio"));
        assert!(shell.contains("data:image/png;base64,"));
        assert!(shell.contains("#1b1e23"));
        assert!(shell.contains("AudioContext"));
    }

    #[test]
    fn synthesizes_valid_wav_for_all_notification_tones() {
        assert!(synthesize_tone_wav("success", 0.0).is_empty());
        for kind in ["success", "warning", "alert", "info"] {
            let wav = synthesize_tone_wav(kind, 0.7);
            assert!(wav.len() > 1000, "WAV too short for {kind}");
            assert_eq!(&wav[0..4], b"RIFF");
            assert_eq!(&wav[8..12], b"WAVE");
            let has_signal = wav[44..].chunks_exact(2).any(|c| i16::from_le_bytes([c[0], c[1]]).abs() > 200);
            assert!(has_signal, "WAV silence detected for {kind}");
        }
    }

    #[test]
    fn resolves_top_level_sound_enabled_over_stale_legacy_sound_false() {
        let legacy_profile = json!({
            "soundEnabled": true,
            "notificationPrefs": { "sound": false }
        });
        assert!(resolve_sound_enabled(&legacy_profile));

        let explicit_off = json!({
            "soundEnabled": true,
            "notificationPrefs": { "sound": false, "soundEnabled": false }
        });
        assert!(!resolve_sound_enabled(&explicit_off));

        let explicit_on = json!({
            "soundEnabled": false,
            "notificationPrefs": { "sound": false, "soundEnabled": true }
        });
        assert!(resolve_sound_enabled(&explicit_on));

        let legacy_vol = json!({ "soundVolume": 55 });
        assert!((resolve_sound_volume(&legacy_vol) - 0.55).abs() < 0.001);
    }

    #[cfg(target_os = "windows")]
    unsafe extern "system" fn test_notif_wnd_proc(
        hwnd: windows::Win32::Foundation::HWND,
        msg: u32,
        wparam: windows::Win32::Foundation::WPARAM,
        lparam: windows::Win32::Foundation::LPARAM,
    ) -> windows::Win32::Foundation::LRESULT {
        unsafe { windows::Win32::UI::WindowsAndMessaging::DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn desktop_notif_window_is_visible_inside_work_area_and_no_layered() {
        unsafe {
            use windows::Win32::Foundation::RECT;
            use windows::Win32::System::LibraryLoader::GetModuleHandleW;
            use windows::Win32::UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, GWL_EXSTYLE, GetWindowLongW, GetWindowRect,
                IsWindowVisible, RegisterClassW, SPI_GETWORKAREA, SystemParametersInfoW,
                WNDCLASSW, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
                WS_EX_TOPMOST, WS_POPUP,
            };
            use windows_core::w;

            let hinst = GetModuleHandleW(None).unwrap();
            let cls = w!("VgNotifPosTest");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(test_notif_wnd_proc),
                hInstance: hinst.into(),
                lpszClassName: cls,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_APPWINDOW,
                cls,
                w!("TestNotif"),
                WS_POPUP,
                0,
                0,
                372,
                96,
                None,
                None,
                Some(hinst.into()),
                None,
            )
            .unwrap();

            position_bottom_right_no_activate(hwnd.0, 1.0);
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            assert_eq!(ex & WS_EX_LAYERED.0, 0, "Notification window must NOT set WS_EX_LAYERED");
            assert_eq!(ex & WS_EX_APPWINDOW.0, 0, "Notification window must NOT set WS_EX_APPWINDOW");
            assert_ne!(ex & WS_EX_TOPMOST.0, 0);
            assert_ne!(ex & WS_EX_TOOLWINDOW.0, 0);
            assert_ne!(ex & WS_EX_NOACTIVATE.0, 0);
            assert!(IsWindowVisible(hwnd).as_bool(), "Notification window must be visible");

            let mut rect = RECT::default();
            let _ = GetWindowRect(hwnd, &mut rect);
            assert!(rect.right - rect.left >= 350);
            assert!(rect.bottom - rect.top >= 80);

            let mut work = RECT::default();
            if SystemParametersInfoW(
                SPI_GETWORKAREA,
                0,
                Some(&mut work as *mut _ as *mut std::ffi::c_void),
                windows::Win32::UI::WindowsAndMessaging::SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
            .is_ok()
            {
                assert!(rect.right <= work.right + 1);
                assert!(rect.bottom <= work.bottom + 1);
            }

            let _ = DestroyWindow(hwnd);
        }
    }
}
