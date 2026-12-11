/**
 * Astral Vanguard - Auto-Updater Module
 * Handles GitHub Releases check, background download, progress streaming,
 * and coordinated restart installation compatible with electron-builder <= v26 and v27+.
 */

import electronUpdaterPkg from 'electron-updater';
import type { UpdateInfo } from 'electron-updater';

const autoUpdater = (electronUpdaterPkg as any).autoUpdater || (electronUpdaterPkg as any).default?.autoUpdater || electronUpdaterPkg;
import { BrowserWindow, ipcMain, app, shell } from 'electron';
import cp from 'child_process';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { logger } from './logger.ts';
import { loadPreferences, savePreferences } from './profile.ts';
import { notificationManager } from './notificationManager.ts';
import { checkFallbackReleases } from './updateFallback.ts';
import { getAstralEmployeeSession } from './astralEmployeeAuth.ts';

export type InstallStage = 'idle' | 'downloaded' | 'preparing' | 'closing' | 'launching' | 'failed';

function matchesExactVersion(filename: string, expectedVersion: string): boolean {
  const cleanVer = String(expectedVersion || '').trim().replace(/^v/i, '');
  if (!cleanVer) return false;
  const escaped = cleanVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^0-9])${escaped}(?:[^0-9]|$)`).test(filename);
}

function parseInstallerSemver(filename: string): [number, number, number] | null {
  const m = String(filename || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemverDesc(a: string, b: string, pendingDir: string): number {
  const va = parseInstallerSemver(a);
  const vb = parseInstallerSemver(b);
  if (va && vb) {
    for (let i = 0; i < 3; i++) {
      if (vb[i] !== va[i]) return vb[i] - va[i];
    }
  } else if (vb && !va) {
    return 1;
  } else if (va && !vb) {
    return -1;
  }
  try {
    const ma = fs.statSync(path.join(pendingDir, a)).mtimeMs;
    const mb = fs.statSync(path.join(pendingDir, b)).mtimeMs;
    if (mb !== ma) return mb - ma;
  } catch {}
  return b.localeCompare(a);
}

/**
 * Résout l'installateur téléchargé dans `pending/` en ciblant strictement :
 * 1) `expectedVersion` si fourni (frontières numériques exactes, ex: 1.0.1 vs 1.0.10),
 * 2) `update-info.json` écrit par electron-updater (`fileName`),
 * 3) Sinon le binaire au numéro SemVer le plus élevé (puis mtime le plus récent), jamais un tri alphabétique naïf.
 */
export function getDownloadedInstallerPath(expectedVersion?: string, customPendingDir?: string): string | null {
  const pendingDir = customPendingDir || path.join(process.env.LOCALAPPDATA || '', 'vanguard-core-updater', 'pending');
  try {
    if (!fs.existsSync(pendingDir)) return null;
    const files = fs.readdirSync(pendingDir).filter((f) => f.toLowerCase().endsWith('.exe'));
    if (files.length === 0) return null;

    if (expectedVersion) {
      const matches = files.filter((f) => matchesExactVersion(f, expectedVersion));
      if (matches.length > 0) {
        matches.sort((a, b) => compareSemverDesc(a, b, pendingDir));
        return path.join(pendingDir, matches[0]);
      }
    }

    const updateInfoPath = path.join(pendingDir, 'update-info.json');
    if (fs.existsSync(updateInfoPath)) {
      try {
        const raw = fs.readFileSync(updateInfoPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed?.fileName && typeof parsed.fileName === 'string' && files.includes(parsed.fileName)) {
          if (!expectedVersion || matchesExactVersion(parsed.fileName, expectedVersion)) {
            return path.join(pendingDir, parsed.fileName);
          }
        }
      } catch {}
    }

    const sorted = [...files].sort((a, b) => compareSemverDesc(a, b, pendingDir));
    return path.join(pendingDir, sorted[0]);
  } catch {}
  return null;
}

/**
 * Supprime les anciens installateurs `.exe` résiduels dans `pending/` qui ne correspondent pas
 * à la version ou au fichier actif afin d'éviter toute boucle de réinstallation d'une ancienne version.
 */
export function purgeStalePendingInstallers(keepExePathOrVersion?: string, customPendingDir?: string): number {
  const pendingDir = customPendingDir || path.join(process.env.LOCALAPPDATA || '', 'vanguard-core-updater', 'pending');
  let removed = 0;
  try {
    if (!fs.existsSync(pendingDir)) return 0;
    const files = fs.readdirSync(pendingDir).filter((f) => f.toLowerCase().endsWith('.exe'));
    if (files.length === 0) return 0;

    let keepBasename: string | null = null;
    if (keepExePathOrVersion) {
      if (keepExePathOrVersion.toLowerCase().endsWith('.exe')) {
        keepBasename = path.basename(keepExePathOrVersion);
      } else {
        const matched = getDownloadedInstallerPath(keepExePathOrVersion, pendingDir);
        if (matched) keepBasename = path.basename(matched);
      }
    } else {
      const active = getDownloadedInstallerPath(undefined, pendingDir);
      if (active) keepBasename = path.basename(active);
    }

    for (const file of files) {
      if (keepBasename && file === keepBasename) continue;
      if (keepExePathOrVersion && !keepBasename && !keepExePathOrVersion.toLowerCase().endsWith('.exe')) {
        if (matchesExactVersion(file, keepExePathOrVersion)) continue;
      }
      try {
        fs.unlinkSync(path.join(pendingDir, file));
        removed++;
      } catch {}
    }
  } catch {}
  return removed;
}

export interface UpdaterState {
  currentVersion: string;
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  updateInfo: UpdateInfo | null;
  progressPercent: number;
  bytesPerSecond: number;
  transferredBytes: number;
  totalBytes: number;
  error: string | null;
  autoInstallCountdown?: number | null;
  isDeferred?: boolean;
  installStage?: InstallStage;
  installError?: string | null;
  downloadedInstallerPath?: string | null;
  fallbackUrl?: string | null;
  pausedForGame?: boolean;
}

let updaterState: UpdaterState = {
  currentVersion: app ? app.getVersion() : '1.0.0',
  status: 'idle',
  updateInfo: null,
  progressPercent: 0,
  bytesPerSecond: 0,
  transferredBytes: 0,
  totalBytes: 0,
  error: null,
  autoInstallCountdown: null,
  isDeferred: false,
  installStage: 'idle',
  installError: null,
  downloadedInstallerPath: null,
  pausedForGame: false,
};

let mainWindow: BrowserWindow | null = null;

function syncTaskbarProgressBar() {
  if (!mainWindow || mainWindow.isDestroyed() || typeof mainWindow.setProgressBar !== 'function') return;
  try {
    if (updaterState.pausedForGame) {
      mainWindow.setProgressBar(-1);
    } else if (updaterState.status === 'downloading') {
      const pct = Math.max(2, Math.min(100, Number(updaterState.progressPercent) || 0));
      mainWindow.setProgressBar(pct / 100);
    } else if (updaterState.status === 'installing') {
      mainWindow.setProgressBar(2);
    } else {
      mainWindow.setProgressBar(-1);
    }
  } catch {}
}

function broadcastState() {
  syncTaskbarProgressBar();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:state-changed', updaterState);
  }
}

export interface QuitPreparerDetails {
  success: boolean;
  error?: string;
  details?: any;
}
export type QuitPreparerResult = QuitPreparerDetails | void;
let onPrepareForQuitCallback: (() => Promise<QuitPreparerResult> | QuitPreparerResult) | null = null;

export function registerQuitPreparer(cb: () => Promise<QuitPreparerResult> | QuitPreparerResult) {
  onPrepareForQuitCallback = cb;
}

let autoInstallTimer: NodeJS.Timeout | null = null;
let autoInstallTicker: NodeJS.Timeout | null = null;
let postGameSettleTimer: NodeJS.Timeout | null = null;
let autoInstallDelayMs = 30000; // 30 secondes d'avertissement avec possibilité de report
let postGameSettleDelayMs = 45000; // Attendre 45s après fermeture du jeu avant reprise auto
let isAutoInstallPending = false;
let isGameSessionActive = false;
let pendingDownloadAfterGame = false;
let pendingInstallAfterGame = false;

function clearAutoInstallTimers() {
  if (autoInstallTimer) {
    clearTimeout(autoInstallTimer);
    autoInstallTimer = null;
  }
  if (autoInstallTicker) {
    clearInterval(autoInstallTicker);
    autoInstallTicker = null;
  }
}

export function setPostGameSettleDelayMsForTesting(delayMs: number) {
  postGameSettleDelayMs = Math.max(0, delayMs);
}

export function setUpdaterGameActive(active: boolean) {
  const next = Boolean(active);
  if (next === isGameSessionActive) return;
  isGameSessionActive = next;

  if (next) {
    if (postGameSettleTimer) {
      clearTimeout(postGameSettleTimer);
      postGameSettleTimer = null;
    }
    if (isAutoInstallPending) {
      clearAutoInstallTimers();
      isAutoInstallPending = false;
      pendingInstallAfterGame = true;
      updaterState.autoInstallCountdown = null;
      updaterState.pausedForGame = true;
      broadcastState();
      logger.info('[AutoUpdater] Compte à rebours de mise à jour mis en pause (session de jeu en cours).');
    } else if (updaterState.status === 'available' || updaterState.status === 'downloading') {
      const prefs = loadPreferences();
      if (prefs.autoUpdateEnabled ?? true) pendingDownloadAfterGame = true;
      updaterState.pausedForGame = true;
      broadcastState();
    }
    return;
  }

  // Jeu fermé : attendre un délai de stabilisation (45s) avant de reprendre une mise à jour en attente
  if (postGameSettleTimer) clearTimeout(postGameSettleTimer);
  if (!pendingDownloadAfterGame && !pendingInstallAfterGame && !updaterState.pausedForGame) return;

  logger.info(`[AutoUpdater] Jeu fermé : reprise des mises à jour automatiques prévue dans ${Math.round(postGameSettleDelayMs / 1000)}s si aucun jeu ne redémarre.`);
  postGameSettleTimer = setTimeout(() => {
    postGameSettleTimer = null;
    if (isGameSessionActive) return;
    updaterState.pausedForGame = false;
    broadcastState();

    const prefs = loadPreferences();
    if (pendingDownloadAfterGame && updaterState.status === 'available' && (prefs.autoUpdateEnabled ?? true)) {
      pendingDownloadAfterGame = false;
      logger.info('[AutoUpdater] Jeu fermé et délai écoulé : reprise du téléchargement en attente.');
      autoUpdater.downloadUpdate().catch((err: any) => logger.warn('[AutoUpdater] Post-game download note:', err?.message));
      return;
    }
    if (pendingInstallAfterGame && updaterState.status === 'downloaded' && !updaterState.isDeferred && updaterState.updateInfo) {
      pendingInstallAfterGame = false;
      logger.info('[AutoUpdater] Jeu fermé et délai écoulé : reprise du compte à rebours de mise à jour.');
      handleUpdateDownloaded(updaterState.updateInfo);
    }
  }, postGameSettleDelayMs);
  if (postGameSettleTimer && typeof (postGameSettleTimer as any).unref === 'function') {
    (postGameSettleTimer as any).unref();
  }
}

function resolveSplashLogoForTemp(): string | null {
  try {
    const candidates: string[] = [
      path.join(__dirname, '../../dist/logo.png'),
      path.join(__dirname, '../../public/logo.png'),
      path.join(__dirname, '../../src/assets/vanguard-logo.png'),
      path.join(process.resourcesPath || '', 'app.asar/dist/logo.png'),
      path.join(process.resourcesPath || '', 'dist/logo.png'),
    ];
    for (const assetsDir of [
      path.join(__dirname, '../../dist/assets'),
      path.join(process.resourcesPath || '', 'app.asar/dist/assets'),
      path.join(process.resourcesPath || '', 'dist/assets'),
    ]) {
      try {
        if (fs.existsSync(assetsDir)) {
          const hit = fs.readdirSync(assetsDir).find((f) => /^vanguard-logo.*\.png$/i.test(f));
          if (hit) candidates.unshift(path.join(assetsDir, hit));
        }
      } catch {}
    }
    for (const src of candidates) {
      if (src && fs.existsSync(src)) {
        const dest = path.join(os.tmpdir(), 'vanguard_splash_logo.png');
        fs.copyFileSync(src, dest);
        return dest;
      }
    }
  } catch {}
  return null;
}

export function setAutoInstallDelayMsForTesting(delayMs: number) {
  autoInstallDelayMs = delayMs;
}

/**
 * Reporte l'installation automatique programmée (action utilisateur ou sécurité)
 */
export function deferAutoUpdate(): { success: boolean; deferred: boolean } {
  logger.info('[AutoUpdater] Demande de report de la mise à jour...');
  clearAutoInstallTimers();
  isAutoInstallPending = false;
  updaterState.autoInstallCountdown = null;
  updaterState.isDeferred = true;
  broadcastState();

  notificationManager.emit({
    category: 'updater',
    severity: 'info',
    title: 'Mise à jour reportée',
    message: 'L\'installation automatique a été décalée. Vous pourrez l\'appliquer depuis les paramètres ou au prochain redémarrage.',
    dedupKey: 'update-deferred-by-user',
    actionTarget: { tab: 'settings' },
  });

  return { success: true, deferred: true };
}

/**
 * Exécute la préparation ordonnée des opérations sensibles (Vault et VPN).
 * Règle stricte : si le délai (6000ms) expire ou si l'un des composants
 * sensibles n'est pas confirmé clos, la préparation est réputée ÉCHOUÉE.
 */
export async function executeSafeShutdownForUpdate(): Promise<{ success: boolean; reason?: string }> {
  logger.info('[AutoUpdater] Coordination et vérification de la fermeture des opérations sensibles (délai max 6000ms)...');

  if (!onPrepareForQuitCallback) {
    logger.info('[AutoUpdater] Aucun préparateur spécifique enregistré, préparation acceptée.');
    return { success: true };
  }

  let prepResult: QuitPreparerResult = undefined;
  let timedOut = false;

  try {
    await Promise.race([
      (async () => {
        prepResult = await onPrepareForQuitCallback!();
      })(),
      new Promise((resolve) => setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, 6000)),
    ]);
  } catch (err: any) {
    logger.warn('[AutoUpdater] Exception levée pendant la préparation d\'arrêt :', err?.message);
    return { success: false, reason: err?.message || 'Erreur pendant la fermeture des opérations sensibles' };
  }

  if (timedOut) {
    logger.warn('[AutoUpdater] Délai de coordination (6000ms) dépassé sans confirmation des opérations sensibles.');
    return { success: false, reason: 'timeout_exceeded' };
  }

  const resultObj = prepResult as QuitPreparerDetails | undefined;
  if (resultObj && typeof resultObj === 'object' && resultObj.success === false) {
    logger.warn('[AutoUpdater] Préparation incomplète ou rejetée :', resultObj.error);
    return { success: false, reason: resultObj.error || 'sensitive_operations_not_confirmed' };
  }

  logger.info('[AutoUpdater] Clôture des opérations sensibles vérifiée avec succès.');
  return { success: true };
}

/**
 * Spawns a detached, lightweight Streamlabs-style WinForms splash screen that:
 * 1. Waits for Vanguard Core.exe to exit completely,
 * 2. Runs the downloaded NSIS setup silently (/S) while animating a progress bar,
 * 3. Falls back to the interactive installer if silent mode returns a non-zero exit code,
 * 4. Automatically relaunches the updated Vanguard Core.exe when installation completes.
 */
export function spawnStreamlabsUpdateSplash(installerPath: string, targetVersion: string, appExePath: string): boolean {
  if (process.platform !== 'win32' || !installerPath || !fs.existsSync(installerPath)) {
    return false;
  }

  try {
    const scriptPath = path.join(os.tmpdir(), 'vanguard_update_splash.ps1');
    const vbsPath = path.join(os.tmpdir(), 'vanguard_update_splash.vbs');
    const logPath = path.join(os.tmpdir(), 'vanguard_update_splash.log');
    const logoTempPath = resolveSplashLogoForTemp() || '';
    let sizeMBStr = '';
    try {
      const sz = fs.statSync(installerPath).size;
      if (sz > 0) sizeMBStr = `${(sz / (1024 * 1024)).toFixed(1)} Mo`;
    } catch {}

    const psScript = `
$ErrorActionPreference = 'Continue'
$logFile = $env:VANGUARD_UPDATER_LOG
function Write-Log([string]$msg) {
  if (-not $logFile) { return }
  try { "$(Get-Date -Format 's') | $msg" | Out-File -FilePath $logFile -Append -Encoding utf8 } catch {}
}

$installer = $env:VANGUARD_UPDATER_INSTALLER
$version = $env:VANGUARD_UPDATER_VERSION
$appExe = $env:VANGUARD_UPDATER_EXE
$vbsFile = $env:VANGUARD_UPDATER_VBS
$logoFile = $env:VANGUARD_UPDATER_LOGO
$pkgSize = $env:VANGUARD_UPDATER_SIZE

Write-Log "Splash started | installer=$installer | version=$version | appExe=$appExe"

if (-not $installer -or -not (Test-Path -LiteralPath $installer)) {
  Write-Log 'Installer missing, exiting.'
  exit 1
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object System.Drawing.Size(450, 214)
$form.BackColor = [System.Drawing.Color]::FromArgb(11, 16, 27)
$form.TopMost = $true
$form.ShowInTaskbar = $true
$form.Text = 'Vanguard Core — Mise à jour'

$panel = New-Object System.Windows.Forms.Panel
$panel.Dock = 'Fill'
$panel.BackColor = [System.Drawing.Color]::FromArgb(14, 20, 34)
$panel.BorderStyle = 'FixedSingle'
$form.Controls.Add($panel)

$picBox = New-Object System.Windows.Forms.PictureBox
$picBox.Location = New-Object System.Drawing.Point(22, 22)
$picBox.Size = New-Object System.Drawing.Size(48, 48)
$picBox.SizeMode = 'Zoom'
$picBox.BackColor = [System.Drawing.Color]::Transparent
try {
  if ($logoFile -and (Test-Path -LiteralPath $logoFile)) {
    $picBox.Image = [System.Drawing.Image]::FromFile($logoFile)
  } elseif ($appExe -and (Test-Path -LiteralPath $appExe)) {
    $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($appExe)
    if ($ico) { $picBox.Image = $ico.ToBitmap() }
  }
} catch {}
$panel.Controls.Add($picBox)

$titleLbl = New-Object System.Windows.Forms.Label
$titleLbl.Text = if ($version) { "Vanguard Core · Mise à jour v$version" } else { "Vanguard Core · Mise à jour" }
$titleLbl.ForeColor = [System.Drawing.Color]::FromArgb(241, 245, 249)
$titleLbl.Font = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold)
$titleLbl.Location = New-Object System.Drawing.Point(82, 22)
$titleLbl.Size = New-Object System.Drawing.Size(306, 24)
$panel.Controls.Add($titleLbl)

$minBtn = New-Object System.Windows.Forms.Button
$minBtn.Text = '_'
$minBtn.FlatStyle = 'Flat'
$minBtn.FlatAppearance.BorderSize = 1
$minBtn.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(51, 65, 85)
$minBtn.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59)
$minBtn.ForeColor = [System.Drawing.Color]::FromArgb(203, 213, 225)
$minBtn.Font = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
$minBtn.Location = New-Object System.Drawing.Point(398, 16)
$minBtn.Size = New-Object System.Drawing.Size(28, 26)
$minBtn.Cursor = [System.Windows.Forms.Cursors]::Hand
$minBtn.Add_Click({ $form.WindowState = 'Minimized' })
$panel.Controls.Add($minBtn)

$statusLbl = New-Object System.Windows.Forms.Label
$statusLbl.Text = 'Étape 1/3 · Fermeture propre de l''application…'
$statusLbl.ForeColor = [System.Drawing.Color]::FromArgb(148, 163, 184)
$statusLbl.Font = New-Object System.Drawing.Font('Segoe UI', 9.5)
$statusLbl.Location = New-Object System.Drawing.Point(82, 50)
$statusLbl.Size = New-Object System.Drawing.Size(344, 20)
$panel.Controls.Add($statusLbl)

$statsLbl = New-Object System.Windows.Forms.Label
$statsLbl.Text = if ($pkgSize) { "Progression : 8 %   •   Paquet vérifié ($pkgSize)   •   0 s" } else { "Progression : 8 %   •   0 s" }
$statsLbl.ForeColor = [System.Drawing.Color]::FromArgb(125, 211, 252)
$statsLbl.Font = New-Object System.Drawing.Font('Segoe UI', 8.5, [System.Drawing.FontStyle]::Bold)
$statsLbl.Location = New-Object System.Drawing.Point(22, 92)
$statsLbl.Size = New-Object System.Drawing.Size(404, 18)
$panel.Controls.Add($statsLbl)

$bar = New-Object System.Windows.Forms.ProgressBar
$bar.Location = New-Object System.Drawing.Point(22, 118)
$bar.Size = New-Object System.Drawing.Size(404, 18)
$bar.Style = 'Continuous'
$bar.Minimum = 0
$bar.Maximum = 100
$bar.Value = 8
$panel.Controls.Add($bar)

$hintLbl = New-Object System.Windows.Forms.Label
$hintLbl.Text = 'Installation silencieuse en cours — Vanguard Core redémarrera automatiquement.'
$hintLbl.ForeColor = [System.Drawing.Color]::FromArgb(100, 116, 139)
$hintLbl.Font = New-Object System.Drawing.Font('Segoe UI', 8)
$hintLbl.Location = New-Object System.Drawing.Point(22, 154)
$hintLbl.Size = New-Object System.Drawing.Size(404, 34)
$panel.Controls.Add($hintLbl)

$sw = [System.Diagnostics.Stopwatch]::StartNew()
function Update-Stats([int]$pct) {
  $sec = [int]$sw.Elapsed.TotalSeconds
  if ($pct -ge 0 -and $pct -le 100) { $bar.Value = $pct }
  $form.Text = "Mise à jour Vanguard Core — $pct %"
  $statsLbl.Text = if ($pkgSize) { "Progression : $pct %   •   Paquet ($pkgSize)   •   $($sec)s écoulées" } else { "Progression : $pct %   •   $($sec)s écoulées" }
  [System.Windows.Forms.Application]::DoEvents()
}

$form.Show()
$form.Activate()
Update-Stats 10
Write-Log "Form shown visible=$($form.Visible)"

# 1. Attendre que Vanguard Core.exe libère complètement ses fichiers (max 20s)
for ($i = 0; $i -lt 100; $i++) {
  $running = Get-Process -Name 'Vanguard Core' -ErrorAction SilentlyContinue
  if (-not $running) { break }
  Update-Stats ([Math]::Min(20, 10 + [int]($i / 4)))
  Start-Sleep -Milliseconds 200
}

# 2. Exécuter l'installateur NSIS en mode silencieux
$statusLbl.Text = 'Étape 2/3 · Installation et mise à jour des binaires…'
$statusLbl.ForeColor = [System.Drawing.Color]::FromArgb(96, 165, 250)
Update-Stats 25
Write-Log 'Launching installer /S'

$proc = Start-Process -FilePath $installer -ArgumentList '/S' -PassThru
$ticks = 0
while (-not $proc.HasExited) {
  $ticks++
  $pct = [Math]::Min(92, 25 + [int]($ticks * 1.1))
  Update-Stats $pct
  Start-Sleep -Milliseconds 150
}
Write-Log "Installer exited code=$($proc.ExitCode)"

if ($proc.ExitCode -ne 0) {
  $statusLbl.Text = 'Ouverture de l''assistant d''installation…'
  [System.Windows.Forms.Application]::DoEvents()
  Start-Process -FilePath $installer
  Start-Sleep -Milliseconds 800
  $form.Close()
  exit 0
}

# 3. Nettoyer l'installateur exécuté pour éviter toute boucle sur les futures mises à jour, puis relancer Vanguard Core
try {
  $pendingFolder = Split-Path -Parent $installer
  if ($pendingFolder -and (Test-Path -LiteralPath $pendingFolder)) {
    Get-ChildItem -LiteralPath $pendingFolder -Filter '*.exe' -ErrorAction SilentlyContinue | ForEach-Object {
      Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }
  }
} catch {}
$statusLbl.Text = 'Étape 3/3 · Mise à jour terminée — Ouverture de Vanguard Core…'
$statusLbl.ForeColor = [System.Drawing.Color]::FromArgb(52, 211, 153)
Update-Stats 100

$candidates = @($appExe, (Join-Path $env:LOCALAPPDATA 'Programs\\Vanguard Core\\Vanguard Core.exe'), (Join-Path $env:ProgramFiles 'Vanguard Core\\Vanguard Core.exe')) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
$targetExe = $candidates | Select-Object -First 1
if ($targetExe) {
  Write-Log "Relaunching $targetExe"
  Start-Process -FilePath $targetExe -WorkingDirectory (Split-Path -Parent $targetExe)
} else {
  Write-Log 'WARNING: No Vanguard Core.exe found to relaunch'
}

Start-Sleep -Milliseconds 1000
try { if ($picBox.Image) { $picBox.Image.Dispose() } } catch {}
$form.Close()
if ($logoFile) { Remove-Item -LiteralPath $logoFile -Force -ErrorAction SilentlyContinue }
if ($vbsFile) { Remove-Item -LiteralPath $vbsFile -Force -ErrorAction SilentlyContinue }
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
Write-Log 'Splash completed cleanly'
`;

    // UTF-8 BOM obligatoire pour PowerShell 5.1 avec accents français + WScript.Shell pour survivre au exit() du parent
    fs.writeFileSync(scriptPath, '\uFEFF' + psScript, 'utf8');
    const escapedPs = scriptPath.replace(/"/g, '""');
    const vbsContent = `CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File ""${escapedPs}""", 0, False\r\n`;
    fs.writeFileSync(vbsPath, vbsContent, 'utf8');

    const child = cp.spawn(
      'wscript.exe',
      [vbsPath],
      {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          VANGUARD_UPDATER_INSTALLER: installerPath,
          VANGUARD_UPDATER_VERSION: targetVersion,
          VANGUARD_UPDATER_EXE: appExePath,
          VANGUARD_UPDATER_LOG: logPath,
          VANGUARD_UPDATER_VBS: vbsPath,
          VANGUARD_UPDATER_LOGO: logoTempPath,
          VANGUARD_UPDATER_SIZE: sizeMBStr,
        },
      }
    );
    child.unref();
    return true;
  } catch (err: any) {
    logger.warn('[AutoUpdater] Failed to spawn Streamlabs-style splash updater, falling back to NSIS UI:', err?.message || err);
    return false;
  }
}

/**
 * Handles quitAndInstall with coordination of sensitive operations.
 */
export async function quitAndInstallUpdate(isSilent = false, isForceRunAfter = true): Promise<boolean> {
  logger.info(`[AutoUpdater] Invoking coordinated quitAndInstall (isSilent=${isSilent}, isForceRunAfter=${isForceRunAfter})`);

  updaterState.installStage = 'preparing';
  updaterState.status = 'installing';
  updaterState.installError = null;
  broadcastState();

  const prep = await executeSafeShutdownForUpdate();
  if (!prep.success) {
    logger.warn(`[AutoUpdater] Arrêt annulé : préparation non confirmée (${prep.reason}). quitAndInstall() NE SERA PAS APPELÉ.`);
    updaterState.status = 'downloaded';
    updaterState.installStage = 'failed';
    updaterState.installError = prep.reason || 'Préparation de la fermeture non confirmée.';
    broadcastState();
    notificationManager.emit({
      category: 'updater',
      severity: 'warning',
      title: 'Mise à jour automatique reportée',
      message: 'La fermeture sécurisée du coffre ou la déconnexion VPN n\'a pas pu être confirmée à temps. L\'installation est reportée pour éviter toute perte.',
      dedupKey: 'update-postponed-sensitive-ops',
      actionTarget: { tab: 'settings' },
    });
    return false;
  }

  updaterState.installStage = 'closing';
  broadcastState();

  // Ensure single instance mutex is immediately freed so the newly launched installer/app is never rejected
  try {
    app.releaseSingleInstanceLock();
    logger.info('[AutoUpdater] Single instance mutex released.');
  } catch {}

  updaterState.installStage = 'launching';
  broadcastState();

  const targetVersion = updaterState.updateInfo?.version || '';
  const resolvedInstaller = getDownloadedInstallerPath(targetVersion) || updaterState.downloadedInstallerPath;
  if (resolvedInstaller) {
    const purged = purgeStalePendingInstallers(resolvedInstaller);
    if (purged > 0) {
      logger.info(`[AutoUpdater] Purged ${purged} stale pending installer(s) before launching ${path.basename(resolvedInstaller)}.`);
    }
  }
  if (
    process.platform === 'win32' &&
    resolvedInstaller &&
    fs.existsSync(resolvedInstaller) &&
    spawnStreamlabsUpdateSplash(resolvedInstaller, targetVersion, app.getPath('exe'))
  ) {
    // Empêcher electron-updater de lancer un 2e Setup.exe --updated /S (isForceRunAfter:false) lors de app.exit(0)
    try { autoUpdater.autoInstallOnAppQuit = false; } catch {}
    logger.info(`[AutoUpdater] Streamlabs-style silent update splash spawned for v${targetVersion || 'latest'}`);
    const exitTimer = setTimeout(() => {
      logger.info('[AutoUpdater] Exiting main process cleanly for silent Streamlabs updater handoff');
      try {
        BrowserWindow.getAllWindows().forEach((w) => {
          if (!w.isDestroyed()) w.destroy();
        });
      } catch {}
      if (app && typeof app.exit === 'function') {
        app.exit(0);
      }
    }, 350);
    if (exitTimer && typeof exitTimer.unref === 'function') {
      exitTimer.unref();
    }
    return true;
  }

  let launchSucceeded = false;
  try {
    const fn = (autoUpdater as any).quitAndInstall;
    if (typeof fn === 'function' && fn.length === 1) {
      logger.info('[AutoUpdater] Using electron-builder v27+ destructured object syntax');
      (autoUpdater as any).quitAndInstall({ isSilent, isForceRunAfter });
      launchSucceeded = true;
    } else {
      logger.info('[AutoUpdater] Using electron-builder <= v26 positional argument syntax');
      (autoUpdater as any).quitAndInstall(isSilent, isForceRunAfter);
      launchSucceeded = true;
    }
  } catch (err: any) {
    logger.warn('[AutoUpdater] Primary quitAndInstall invocation threw, attempting alternative syntax:', err);
    try {
      (autoUpdater as any).quitAndInstall(isSilent, isForceRunAfter);
      launchSucceeded = true;
    } catch (fallbackErr: any) {
      try {
        (autoUpdater as any).quitAndInstall({ isSilent, isForceRunAfter });
        launchSucceeded = true;
      } catch (finalErr: any) {
        logger.error('[AutoUpdater] All quitAndInstall invocations failed:', finalErr);
        updaterState.status = 'downloaded';
        updaterState.installStage = 'failed';
        updaterState.installError = finalErr?.message || 'Échec de lancement de l\'installateur';
        broadcastState();
        return false;
      }
    }
  }

  if (launchSucceeded) {
    // Graceful process exit fallback to avoid locking files against the launched installer
    const exitTimer = setTimeout(() => {
      logger.info('[AutoUpdater] Exiting process after successful installer handoff');
      if (app && typeof app.exit === 'function') {
        app.exit(0);
      }
    }, 1200);
    if (exitTimer && typeof exitTimer.unref === 'function') {
      exitTimer.unref();
    }
  }

  return true;
}

/**
 * Traite la fin du téléchargement d'une mise à jour :
 * avertissement, possibilité de report, et déclenchement automatique
 * si l'utilisateur a choisi le mode automatique.
 */
export function handleUpdateDownloaded(info: UpdateInfo) {
  logger.info(`[AutoUpdater] Update v${info.version} downloaded and verified.`);
  updaterState.status = 'downloaded';
  updaterState.installStage = 'downloaded';
  updaterState.installError = null;
  const resolvedPath = getDownloadedInstallerPath(info.version);
  updaterState.downloadedInstallerPath = resolvedPath;
  const purged = purgeStalePendingInstallers(resolvedPath || info.version);
  if (purged > 0) {
    logger.info(`[AutoUpdater] Purged ${purged} stale installer(s) after v${info.version} download.`);
  }
  updaterState.updateInfo = info;
  updaterState.progressPercent = 100;
  broadcastState();

  const prefs = loadPreferences();
  const autoUpdateActive = prefs.autoUpdateEnabled ?? true;

  if (autoUpdateActive) {
    if (isGameSessionActive) {
      pendingInstallAfterGame = true;
      updaterState.pausedForGame = true;
      updaterState.autoInstallCountdown = null;
      broadcastState();
      logger.info(`[AutoUpdater] Jeu en cours : installation automatique de v${info.version} mise en pause jusqu'à 45s après fermeture du jeu.`);
      return;
    }

    pendingInstallAfterGame = false;
    updaterState.pausedForGame = false;
    isAutoInstallPending = true;
    updaterState.autoInstallCountdown = Math.round(autoInstallDelayMs / 1000);
    broadcastState();

    logger.info(`[AutoUpdater] Mode automatique actif : compte à rebours de ${updaterState.autoInstallCountdown}s avant installation.`);

    notificationManager.emit({
      category: 'updater',
      severity: 'info',
      title: 'Mise à jour prête — Redémarrage prévu',
      message: `Vanguard Core v${info.version} a été téléchargé. Redémarrage et installation automatique dans ${updaterState.autoInstallCountdown} secondes (cliquez sur Reporter pour différer).`,
      dedupKey: `update-downloaded-auto-${info.version}`,
      actionTarget: { tab: 'settings' },
    });

    clearAutoInstallTimers();

    if (autoInstallDelayMs >= 2000) {
      autoInstallTicker = setInterval(() => {
        if (!isAutoInstallPending) {
          if (autoInstallTicker) { clearInterval(autoInstallTicker); autoInstallTicker = null; }
          return;
        }
        const cur = typeof updaterState.autoInstallCountdown === 'number' ? updaterState.autoInstallCountdown : 0;
        if (cur > 1) {
          updaterState.autoInstallCountdown = cur - 1;
          broadcastState();
        }
      }, 1000);
      if (autoInstallTicker && typeof (autoInstallTicker as any).unref === 'function') {
        (autoInstallTicker as any).unref();
      }
    }

    autoInstallTimer = setTimeout(async () => {
      if (!isAutoInstallPending) return;
      logger.info('[AutoUpdater] Échéance du compte à rebours : déclenchement automatique de l\'installation...');
      clearAutoInstallTimers();
      isAutoInstallPending = false;
      updaterState.autoInstallCountdown = null;
      updaterState.status = 'installing';
      broadcastState();

      const installed = await quitAndInstallUpdate(false, true);
      if (!installed) {
        logger.info('[AutoUpdater] Installation automatique suspendue suite au refus de la préparation.');
      }
    }, autoInstallDelayMs);

    if (autoInstallTimer && typeof (autoInstallTimer as any).unref === 'function') {
      (autoInstallTimer as any).unref();
    }
  } else {
    // Mode notification seule
    notificationManager.emit({
      category: 'updater',
      severity: 'info',
      title: 'Mise à jour prête',
      message: `Vanguard Core v${info.version} a été téléchargé et vérifié. Prêt à l'installation.`,
      dedupKey: `update-downloaded-manual-${info.version}`,
      actionTarget: { tab: 'settings' },
    });
  }
}

export function setupAutoUpdater(win: BrowserWindow, onPrepareForQuit?: () => Promise<QuitPreparerResult> | QuitPreparerResult) {
  mainWindow = win;
  if (onPrepareForQuit) {
    onPrepareForQuitCallback = onPrepareForQuit;
  }
  updaterState.currentVersion = app ? app.getVersion() : '1.0.0';

  // Configure logger for autoUpdater
  autoUpdater.logger = {
    info: (msg: any) => logger.info(`[autoUpdater] ${msg}`),
    warn: (msg: any) => logger.warn(`[autoUpdater] ${msg}`),
    error: (msg: any) => logger.error(`[autoUpdater] ${msg}`),
    debug: (msg: any) => logger.debug(`[autoUpdater] ${msg}`),
  };

  // Public repository (urnova/Astral-Security-Guard-vpn)
  if (process.env.GH_TOKEN) {
    autoUpdater.requestHeaders = { Authorization: `token ${process.env.GH_TOKEN}` };
  } else {
    autoUpdater.requestHeaders = {};
  }

  const prefs = loadPreferences();
  const autoUpdateActive = prefs.autoUpdateEnabled ?? true;
  autoUpdater.autoDownload = autoUpdateActive;
  autoUpdater.autoInstallOnAppQuit = false;

  // Canal Bêta (préversion) strictement réservé aux employés Astral authentifiés (TOTP 30s)
  const hasEmployeeAccess = Boolean(getAstralEmployeeSession());
  autoUpdater.allowPrerelease = hasEmployeeAccess ? Boolean(prefs.previewChannel) : false;
  if (!hasEmployeeAccess && prefs.previewChannel) {
    savePreferences({ previewChannel: false });
  }
  logger.info(`[AutoUpdater] Canal préversion (bêta employé Astral) : ${autoUpdater.allowPrerelease ? 'ACTIVÉ' : 'VERROUILLÉ / DÉSACTIVÉ'}`);
  logger.info(`[AutoUpdater] Mises à jour automatiques : ${autoUpdateActive ? 'ACTIVÉES' : 'DÉSACTIVÉES'}`);

  autoUpdater.on('checking-for-update', () => {
    logger.info('[AutoUpdater] Checking for updates on GitHub Releases...');
    updaterState.status = 'checking';
    updaterState.error = null;
    broadcastState();
  });

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    logger.info(`[AutoUpdater] Update available: v${info.version} (current: v${updaterState.currentVersion})`);
    const prePurged = purgeStalePendingInstallers(info.version);
    if (prePurged > 0) {
      logger.info(`[AutoUpdater] Purged ${prePurged} stale cached installer(s) before downloading v${info.version}.`);
    }
    updaterState.status = 'available';
    updaterState.updateInfo = info;
    updaterState.error = null;
    broadcastState();

    notificationManager.emit({
      category: 'updater',
      severity: 'info',
      title: 'Nouvelle version disponible',
      message: `Vanguard Core v${info.version} est disponible au téléchargement.`,
      dedupKey: `update-available-${info.version}`,
      actionTarget: { tab: 'settings' },
    });

    const currentPrefs = loadPreferences();
    if (currentPrefs.autoUpdateEnabled ?? true) {
      if (isGameSessionActive) {
        pendingDownloadAfterGame = true;
        updaterState.pausedForGame = true;
        broadcastState();
        logger.info(`[AutoUpdater] Jeu en cours : téléchargement de v${info.version} mis en pause jusqu'à la fin de la session.`);
        return;
      }
      pendingDownloadAfterGame = false;
      updaterState.pausedForGame = false;
      logger.info('[AutoUpdater] Mises à jour automatiques actives : déclenchement du téléchargement en arrière-plan...');
      autoUpdater.downloadUpdate().catch((err: any) => {
        logger.warn('[AutoUpdater] Auto-download note:', err?.message);
      });
    }
  });

  autoUpdater.on('update-not-available', (info: UpdateInfo) => {
    logger.info(`[AutoUpdater] App is up to date (v${info.version})`);
    updaterState.status = 'not-available';
    updaterState.updateInfo = info;
    updaterState.error = null;
    broadcastState();
  });

  autoUpdater.on('download-progress', (progressObj: any) => {
    updaterState.status = 'downloading';
    updaterState.progressPercent = Math.round(progressObj.percent);
    updaterState.bytesPerSecond = progressObj.bytesPerSecond;
    updaterState.transferredBytes = progressObj.transferred;
    updaterState.totalBytes = progressObj.total;
    broadcastState();
  });

  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    handleUpdateDownloaded(info);
  });

  autoUpdater.on('error', (err: Error) => {
    logger.error('[AutoUpdater] Update error encountered:', err.message);
    updaterState.status = 'error';
    updaterState.error = err.message || 'Erreur lors de la mise à jour';
    broadcastState();

    // Déclenchement passif du secours informatif en cas d'erreur de recherche
    checkFallbackReleases({
      currentVersion: updaterState.currentVersion,
      allowPrerelease: Boolean(autoUpdater.allowPrerelease),
    })
      .then((fb) => {
        if (fb && 'release' in fb && fb.release?.htmlUrl) {
          updaterState.fallbackUrl = fb.release.htmlUrl;
          broadcastState();
        } else {
          updaterState.fallbackUrl = 'https://github.com/urnova/Astral-Security-Guard-vpn/releases/latest';
          broadcastState();
        }
      })
      .catch((e: any) => {
        logger.debug('[AutoUpdater] Notice vérification de secours :', e?.message);
      });
  });

  // Register IPC handlers
  ipcMain.handle('updater:get-state', () => {
    return updaterState;
  });

  ipcMain.handle('updater:defer', async () => {
    return deferAutoUpdate();
  });

  ipcMain.handle('updater:check', async () => {
    try {
      logger.info('[AutoUpdater] User triggered update check');
      const result = await autoUpdater.checkForUpdates();
      return { success: true, updateInfo: result?.updateInfo };
    } catch (err: any) {
      logger.error('[AutoUpdater] Failed to check for updates:', err);
      updaterState.status = 'error';
      updaterState.error = err.message || 'Impossible de contacter le serveur de mise à jour';
      broadcastState();

      // Déclenchement du secours informatif sur action manuelle
      const fallback = await checkFallbackReleases({
        currentVersion: updaterState.currentVersion,
        allowPrerelease: Boolean(autoUpdater.allowPrerelease),
        forceRefresh: true,
      });

      return { success: false, error: updaterState.error, fallback };
    }
  });

  ipcMain.handle('updater:download', async () => {
    try {
      logger.info('[AutoUpdater] User initiated update download');
      updaterState.status = 'downloading';
      updaterState.progressPercent = 0;
      broadcastState();
      await autoUpdater.downloadUpdate();
      return { success: true };
    } catch (err: any) {
      logger.error('[AutoUpdater] Failed to download update:', err);
      updaterState.status = 'error';
      updaterState.error = err.message || 'Échec du téléchargement de la mise à jour';
      broadcastState();
      return { success: false, error: updaterState.error };
    }
  });

  ipcMain.handle('updater:minimize-window', () => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.minimize();
      }
      return { success: true };
    } catch {
      return { success: false };
    }
  });

  ipcMain.handle('updater:install', async (_evt, opts?: { forceDuringGame?: boolean }) => {
    logger.info(`[AutoUpdater] User confirmed installation manually (forceDuringGame=${Boolean(opts?.forceDuringGame)}), checking sensitive operations`);
    clearAutoInstallTimers();
    if (postGameSettleTimer) {
      clearTimeout(postGameSettleTimer);
      postGameSettleTimer = null;
    }
    isAutoInstallPending = false;
    pendingInstallAfterGame = false;
    updaterState.pausedForGame = false;
    updaterState.autoInstallCountdown = null;

    updaterState.installStage = 'preparing';
    updaterState.status = 'installing';
    updaterState.installError = null;
    updaterState.downloadedInstallerPath = getDownloadedInstallerPath(updaterState.updateInfo?.version);
    broadcastState();

    const prep = await executeSafeShutdownForUpdate();
    if (!prep.success) {
      logger.warn('[AutoUpdater] Manuel : préparation non confirmée :', prep.reason);
      updaterState.status = 'downloaded';
      updaterState.installStage = 'failed';
      updaterState.installError = prep.reason || 'Préparation non confirmée';
      broadcastState();
      notificationManager.emit({
        category: 'updater',
        severity: 'warning',
        title: 'Installation manuelle suspendue',
        message: 'Le coffre-fort ou la connexion VPN n\'a pas pu être clôturé de manière vérifiée. Fermez vos documents ou réessayez.',
        dedupKey: 'update-manual-prep-failed',
      });
      return { success: false, error: prep.reason };
    }

    updaterState.installStage = 'closing';
    broadcastState();

    setTimeout(async () => {
      await quitAndInstallUpdate(false, true);
    }, 400);
    return { success: true };
  });

  ipcMain.handle('updater:open-installer-folder', async () => {
    const installerPath = getDownloadedInstallerPath(updaterState.updateInfo?.version);
    if (installerPath && fs.existsSync(installerPath)) {
      try {
        shell.showItemInFolder(installerPath);
        return { success: true, path: installerPath };
      } catch (err: any) {
        return { success: false, error: err?.message };
      }
    }
    return { success: false, error: 'Fichier d\'installation introuvable dans le dossier temporaire.' };
  });

  ipcMain.handle('updater:set-auto-update', async (_, enabled: boolean) => {
    try {
      savePreferences({ autoUpdateEnabled: enabled });
      autoUpdater.autoDownload = enabled;
      logger.info(`[AutoUpdater] Mises à jour automatiques changées : ${enabled ? 'ACTIVÉES' : 'DÉSACTIVÉES'}`);
      if (enabled && updaterState.status === 'available') {
        logger.info('[AutoUpdater] Téléchargement immédiat de la mise à jour disponible...');
        autoUpdater.downloadUpdate().catch((err: any) => {
          logger.warn('[AutoUpdater] Erreur auto-download post-activation:', err?.message);
        });
      }
      return { success: true, autoUpdateEnabled: enabled };
    } catch (err: any) {
      logger.error('[AutoUpdater] Failed to set autoUpdateEnabled:', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('updater:get-auto-update', () => {
    const prefs = loadPreferences();
    return { autoUpdateEnabled: prefs.autoUpdateEnabled ?? true };
  });

  ipcMain.handle('updater:set-preview-channel', async (_, enabled: boolean) => {
    try {
      const employeeSession = getAstralEmployeeSession();
      if (enabled && !employeeSession) {
        autoUpdater.allowPrerelease = false;
        savePreferences({ previewChannel: false });
        broadcastState();
        return {
          success: false,
          blocked: true,
          previewChannel: false,
          error: 'Accès refusé : le canal Préversion (Bêta) est réservé aux employés Astral authentifiés.',
        };
      }

      autoUpdater.allowPrerelease = Boolean(enabled && employeeSession);
      savePreferences({ previewChannel: autoUpdater.allowPrerelease });
      updaterState.isDeferred = false;
      updaterState.error = null;
      logger.info(`[AutoUpdater] Canal préversion (bêta employé) changé : ${autoUpdater.allowPrerelease ? 'ACTIVÉ' : 'DÉSACTIVÉ'}`);
      if (app && (app.isPackaged || process.env.CHECK_UPDATE_DEV === '1')) {
        autoUpdater.checkForUpdates().catch((err: any) => {
          logger.debug('[AutoUpdater] Check post-channel-switch note:', err?.message);
        });
      }
      broadcastState();
      return { success: true, previewChannel: autoUpdater.allowPrerelease };
    } catch (err: any) {
      logger.error('[AutoUpdater] Failed to toggle preview channel:', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('updater:get-preview-channel', () => {
    const employeeAuthorized = Boolean(getAstralEmployeeSession());
    return {
      previewChannel: employeeAuthorized ? Boolean(autoUpdater.allowPrerelease) : false,
      employeeAuthorized,
    };
  });

  // Check for updates shortly after launch in production (or if forced via env)
  if (app && (app.isPackaged || process.env.CHECK_UPDATE_DEV === '1')) {
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch((e: any) => logger.warn('[AutoUpdater] Initial check error:', e?.message));
    }, 5000);

    // Periodic check every 30 minutes in background
    setInterval(() => {
      logger.info('[AutoUpdater] Vérification périodique des mises à jour en arrière-plan...');
      autoUpdater.checkForUpdates().catch((e: any) => logger.debug('[AutoUpdater] Periodic check error:', e?.message));
    }, 30 * 60 * 1000);
  }
}

export async function triggerManualUpdateCheck(): Promise<void> {
  try {
    logger.info('[AutoUpdater] Tray triggered update check...');
    await autoUpdater.checkForUpdates();
  } catch (err: any) {
    logger.debug('[AutoUpdater] Tray update check note:', err?.message);
  }
}

export function syncUpdaterEmployeeGate(): boolean {
  const employeeAuthorized = Boolean(getAstralEmployeeSession());
  if (!employeeAuthorized) {
    autoUpdater.allowPrerelease = false;
    savePreferences({ previewChannel: false });
  } else {
    const prefs = loadPreferences();
    autoUpdater.allowPrerelease = Boolean(prefs.previewChannel);
  }
  broadcastState();
  return Boolean(autoUpdater.allowPrerelease);
}

export function getUpdaterDiagnostics() {
  return {
    allowPrerelease: Boolean(autoUpdater.allowPrerelease),
    autoDownload: Boolean(autoUpdater.autoDownload),
    updaterState: { ...updaterState },
  };
}
