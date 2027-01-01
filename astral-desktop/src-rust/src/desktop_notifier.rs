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

    let sound_enabled = prefs
        .get("soundEnabled")
        .or_else(|| prefs.get("sound"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
        && !profile_dnd;
    let vol_pct = prefs
        .get("soundVolume")
        .and_then(|v| v.as_f64())
        .unwrap_or(70.0)
        .clamp(0.0, 100.0);
    let volume = (vol_pct / 100.0) as f32;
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

/// Place la fenêtre de notification en bas à droite de la zone utile (jamais sous la barre des tâches)
/// sans jamais voler le focus d'un jeu ou d'une application active.
#[cfg(target_os = "windows")]
pub fn position_bottom_right_no_activate(hwnd_raw: *mut std::ffi::c_void, scale_factor: f64) {
    unsafe {
        use windows::Win32::Foundation::{HWND, RECT};
        use windows::Win32::Graphics::Dwm::{
            DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmSetWindowAttribute,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GWL_EXSTYLE, GetWindowLongW, HWND_TOPMOST, SPI_GETWORKAREA, SW_SHOWNOACTIVATE,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_SHOWWINDOW, SetWindowLongW, SetWindowPos,
            ShowWindow, SystemParametersInfoW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        };

        let hwnd = HWND(hwnd_raw);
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

        let (x, y) = if ok && (work.right - work.left) > w {
            let taskbar_top = work.top > 0;
            let px = work.right - w - margin;
            let py = if taskbar_top {
                work.top + margin
            } else {
                work.bottom - h - margin
            };
            (px, py)
        } else {
            (100, 100)
        };

        let mut ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        ex &= !WS_EX_LAYERED.0;
        ex |= WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0;
        SetWindowLongW(hwnd, GWL_EXSTYLE, ex as i32);

        let pref = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &pref as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&pref) as u32,
        );

        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            x,
            y,
            w,
            h,
            SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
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
                WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
                WS_POPUP,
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
                Default::default(),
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
