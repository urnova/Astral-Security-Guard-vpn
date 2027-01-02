// Auto-updater officiel Astral Desktop — Double canal (stable / beta) + NativeTls + cache atomique .part
// Inclut aussi la pause en jeu (reprise 45s après fermeture) et le format compatible UI React.

use crate::win_util;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const APP_ID: &str = "Vanguard-Core";
pub const GITHUB_REPO: &str = "urnova/Astral-Security-Guard-vpn";
const MIN_INSTALLER_BYTES: u64 = 1_000_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum UpdaterState {
    Idle,
    Checking,
    UpToDate,
    Available {
        version: String,
        notes: String,
        download_url: String,
        asset_name: String,
        is_prerelease: bool,
    },
    Downloading {
        version: String,
        progress: u8,
        #[serde(default)]
        notes: String,
    },
    Ready {
        version: String,
        installer_path: String,
        #[serde(default)]
        notes: String,
    },
    Error {
        message: String,
    },
}

impl UpdaterState {
    /// Convertit vers le schéma JSON attendu par `UpdateModal.tsx` et `SettingsTab.tsx`.
    pub fn to_ui_json(
        &self,
        current_version: &str,
        is_deferred: bool,
        paused_for_game: bool,
        countdown: Option<u32>,
    ) -> Value {
        let base_info = match self {
            UpdaterState::Available { version, notes, is_prerelease, .. } => json!({
                "version": version,
                "releaseNotes": notes,
                "isPrerelease": is_prerelease,
            }),
            UpdaterState::Downloading { version, notes, .. } | UpdaterState::Ready { version, notes, .. } => json!({
                "version": version,
                "releaseNotes": notes,
            }),
            _ => Value::Null,
        };
        let (status, progress, error, path) = match self {
            UpdaterState::Idle => ("idle", 0u8, Value::Null, Value::Null),
            UpdaterState::Checking => ("checking", 0, Value::Null, Value::Null),
            UpdaterState::UpToDate => ("not-available", 0, Value::Null, Value::Null),
            UpdaterState::Available { .. } => ("available", 0, Value::Null, Value::Null),
            UpdaterState::Downloading { progress, .. } => ("downloading", *progress, Value::Null, Value::Null),
            UpdaterState::Ready { installer_path, .. } => ("downloaded", 100, Value::Null, json!(installer_path)),
            UpdaterState::Error { message } => ("error", 0, json!(message), Value::Null),
        };
        json!({
            "currentVersion": current_version,
            "status": status,
            "updateInfo": base_info,
            "progressPercent": progress,
            "bytesPerSecond": 0,
            "transferredBytes": 0,
            "totalBytes": 0,
            "error": error,
            "autoInstallCountdown": countdown,
            "isDeferred": is_deferred,
            "installStage": if matches!(self, UpdaterState::Ready { .. }) { "downloaded" } else { "idle" },
            "installError": Value::Null,
            "downloadedInstallerPath": path,
            "fallbackUrl": if matches!(self, UpdaterState::Error { .. }) {
                json!(format!("https://github.com/{GITHUB_REPO}/releases/latest"))
            } else {
                Value::Null
            },
            "pausedForGame": paused_for_game
        })
    }
}

pub fn should_start_download(current: &UpdaterState, incoming_version: &str) -> bool {
    match current {
        UpdaterState::Downloading { version, .. } | UpdaterState::Ready { version, .. } => {
            version != incoming_version
        }
        _ => true,
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct GhRelease {
    pub tag_name: String,
    pub body: Option<String>,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub draft: bool,
    pub assets: Vec<GhAsset>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GhAsset {
    pub name: String,
    pub browser_download_url: String,
}

pub fn http_agent() -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_global(Some(Duration::from_secs(25)))
        .build()
        .new_agent()
}

pub fn select_best_release<'a>(
    releases: &'a [GhRelease],
    current: &Version,
    channel: &str,
) -> Option<(&'a GhRelease, Version)> {
    let allow_beta = channel.eq_ignore_ascii_case("beta");
    let mut best: Option<(&'a GhRelease, Version)> = None;

    for rel in releases {
        if rel.draft {
            continue;
        }
        if !allow_beta && rel.prerelease {
            continue;
        }
        let Ok(ver) = Version::parse(rel.tag_name.trim_start_matches('v')) else {
            continue;
        };
        if ver <= *current {
            continue;
        }
        if best.as_ref().map(|(_, bv)| ver > *bv).unwrap_or(true) {
            best = Some((rel, ver));
        }
    }
    best
}

pub fn pick_installer_asset(assets: &[GhAsset]) -> Option<&GhAsset> {
    let prefix = format!("{}-setup-", APP_ID.to_lowercase());
    assets
        .iter()
        .find(|a| {
            let lc = a.name.to_lowercase();
            lc.starts_with(&prefix) && lc.ends_with(".exe")
        })
        .or_else(|| assets.iter().find(|a| a.name.to_lowercase().ends_with(".exe")))
}

pub fn check_latest_release(current_version: &str, channel: &str) -> UpdaterState {
    let agent = http_agent();
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=20");
    let resp = agent
        .get(&url)
        .header("User-Agent", &format!("{APP_ID}/{current_version}"))
        .header("Accept", "application/vnd.github+json")
        .call();

    let mut response = match resp {
        Ok(r) => r,
        Err(e) => {
            return UpdaterState::Error {
                message: format!("Impossible de contacter GitHub : {e}"),
            };
        }
    };

    let releases: Vec<GhRelease> = match response.body_mut().read_json() {
        Ok(r) => r,
        Err(e) => {
            return UpdaterState::Error {
                message: format!("Réponse GitHub invalide : {e}"),
            };
        }
    };

    let cur = Version::parse(current_version.trim_start_matches('v'))
        .or_else(|_| Version::parse(env!("CARGO_PKG_VERSION")))
        .unwrap_or_else(|_| Version::new(2, 0, 0));

    let Some((release, latest)) = select_best_release(&releases, &cur, channel) else {
        return UpdaterState::UpToDate;
    };

    match pick_installer_asset(&release.assets) {
        Some(asset) => UpdaterState::Available {
            version: latest.to_string(),
            notes: release.body.clone().unwrap_or_default(),
            download_url: asset.browser_download_url.clone(),
            asset_name: asset.name.clone(),
            is_prerelease: release.prerelease,
        },
        None => UpdaterState::Error {
            message: format!("Release v{latest} trouvée sans installateur Windows."),
        },
    }
}

pub fn updates_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("updates")
}

pub fn cleanup_old_installers(updates_dir: &Path, current_version: &str) {
    let Ok(cur) = Version::parse(current_version.trim_start_matches('v')) else { return };
    let Ok(entries) = fs::read_dir(updates_dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.to_lowercase().ends_with(".part") {
            let _ = fs::remove_file(entry.path());
            continue;
        }
        if let Some(ver_str) = extract_setup_version(&name) {
            if let Ok(ver) = Version::parse(&ver_str) {
                if ver <= cur {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
}

pub fn find_cached_newer_installer(
    updates_dir: &Path,
    current_version: &str,
    channel: &str,
) -> Option<(String, PathBuf)> {
    let cur = Version::parse(current_version.trim_start_matches('v')).ok()?;
    let allow_beta = channel.eq_ignore_ascii_case("beta");
    let entries = fs::read_dir(updates_dir).ok()?;
    let mut best: Option<(Version, PathBuf)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let meta = fs::metadata(&path).ok()?;
        if meta.len() < MIN_INSTALLER_BYTES {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(ver_str) = extract_setup_version(&name) else { continue };
        let Ok(ver) = Version::parse(&ver_str) else { continue };
        if !allow_beta && !ver.pre.is_empty() {
            continue;
        }
        if ver <= cur {
            continue;
        }
        if best.as_ref().map(|(bv, _)| ver > *bv).unwrap_or(true) {
            best = Some((ver, path));
        }
    }
    best.map(|(v, p)| (v.to_string(), p))
}

pub fn extract_setup_version(filename: &str) -> Option<String> {
    let prefix = format!("{}-setup-", APP_ID.to_lowercase());
    let lc = filename.to_lowercase();
    let rest = lc.strip_prefix(&prefix)?;
    let ver = rest.strip_suffix("-x64.exe")?;
    Some(ver.to_string())
}

pub fn download_asset<F: Fn(u8)>(
    download_url: &str,
    asset_name: &str,
    updates_dir: &Path,
    on_progress: F,
) -> Result<PathBuf, String> {
    fs::create_dir_all(updates_dir).map_err(|e| e.to_string())?;
    let dest = updates_dir.join(asset_name);
    let part = updates_dir.join(format!("{asset_name}.part"));

    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    let agent = ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_recv_body(Some(Duration::from_secs(45)))
        .build()
        .new_agent();
    let mut resp = agent
        .get(download_url)
        .header("User-Agent", &format!("{APP_ID}-Updater"))
        .call()
        .map_err(|e| format!("Échec du téléchargement : {e}"))?;

    let total = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    let mut reader = resp.body_mut().as_reader();
    let mut file = File::create(&part).map_err(|e| e.to_string())?;
    let mut buf = [0u8; 32 * 1024];
    let mut downloaded: u64 = 0;
    let mut last_pct: u8 = 0;

    loop {
        let n = reader.read(&mut buf).map_err(|e| {
            let _ = fs::remove_file(&part);
            e.to_string()
        })?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n]).map_err(|e| {
            let _ = fs::remove_file(&part);
            e.to_string()
        })?;
        downloaded += n as u64;
        if total > 0 {
            let pct = ((downloaded as f64 / total as f64) * 100.0).min(100.0) as u8;
            if pct != last_pct {
                last_pct = pct;
                on_progress(pct);
            }
        }
    }
    let _ = file.flush();
    drop(file);
    if downloaded < MIN_INSTALLER_BYTES || (total > 0 && downloaded != total) {
        let _ = fs::remove_file(&part);
        return Err("Téléchargement incomplet de l'installateur.".into());
    }
    if dest.exists() {
        let _ = fs::remove_file(&dest);
    }
    fs::rename(&part, &dest).map_err(|e| e.to_string())?;
    on_progress(100);
    Ok(dest)
}

pub fn launch_update_installer(downloaded_path: &Path) -> Result<(), String> {
    win_util::cmd_hidden(&downloaded_path.to_string_lossy())
        .arg("--silent")
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_rel(tag: &str, prerelease: bool, draft: bool) -> GhRelease {
        let ver = tag.trim_start_matches('v');
        GhRelease {
            tag_name: tag.into(),
            body: None,
            prerelease,
            draft,
            assets: vec![GhAsset {
                name: format!("{APP_ID}-Setup-{ver}-x64.exe"),
                browser_download_url: format!("https://example.com/{tag}/{APP_ID}-Setup-{ver}-x64.exe"),
            }],
        }
    }

    #[test]
    fn stable_channel_skips_prereleases_and_drafts() {
        let cur = Version::parse("2.0.0").unwrap();
        let list = vec![
            mk_rel("v2.1.0-beta.1", true, false),
            mk_rel("v2.0.1", false, false),
            mk_rel("v3.0.0", false, true),
        ];
        let picked = select_best_release(&list, &cur, "stable").unwrap();
        assert_eq!(picked.1.to_string(), "2.0.1");
        assert_eq!(
            pick_installer_asset(&picked.0.assets).unwrap().name,
            "Vanguard-Core-Setup-2.0.1-x64.exe"
        );
    }

    #[test]
    fn beta_channel_picks_highest_semver() {
        let cur = Version::parse("2.0.0").unwrap();
        let list = vec![
            mk_rel("v2.1.0-beta.1", true, false),
            mk_rel("v2.0.1", false, false),
        ];
        assert_eq!(select_best_release(&list, &cur, "beta").unwrap().1.to_string(), "2.1.0-beta.1");
    }

    #[test]
    fn duplicate_download_guard_works() {
        let dl = UpdaterState::Downloading { version: "2.1.0".into(), progress: 40, notes: String::new() };
        assert!(!should_start_download(&dl, "2.1.0"));
        assert!(should_start_download(&dl, "2.2.0"));
    }

    #[test]
    fn extracts_setup_versions() {
        assert_eq!(extract_setup_version("Vanguard-Core-Setup-2.0.1-x64.exe"), Some("2.0.1".into()));
        assert_eq!(extract_setup_version("Vanguard-Core-Setup-2.1.0-beta.1-x64.exe"), Some("2.1.0-beta.1".into()));
        assert_eq!(extract_setup_version("Vanguard-Core-Setup-2.0.1-x64.exe.part"), None);
    }

    #[test]
    fn http_agent_initializes_with_native_tls() {
        let _agent = http_agent();
    }

    #[test]
    #[ignore = "Nécessite accès réseau — lancer avec cargo test -- --ignored"]
    fn live_github_releases_tls_check() {
        let res = check_latest_release("0.0.1", "stable");
        if let UpdaterState::Error { message } = &res {
            panic!("GitHub updater TLS/HTTP failed: {message}");
        }
    }
}
