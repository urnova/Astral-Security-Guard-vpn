import { BrowserWindow, ipcMain, shell, app, nativeImage } from 'electron';
import child_process from 'child_process';
import https from 'https';
import fs from 'fs';
import path from 'path';
import os from 'os';
import util from 'util';

const execFileAsync = util.promisify(child_process.execFile);
import { runPowerShell } from './psHelper';
import { logger } from './logger';
import { gamingManager } from './gamingManager';
import { trimSystemMemoryWorkingSets } from './performance';
import { notificationManager } from './notificationManager';
import { loadPreferences, savePreferences } from './profile';
import { presentMonEngine, PresentMonMetrics } from './presentmonEngine';
import { setUpdaterGameActive } from './updater';
import { resolveNvidiaFamily, normaliseNvidiaDriverVersion, type NvidiaFamily } from './nvidiaResolver';
import { CRITICAL_SYSTEM_PROCESSES } from './telemetry';

export interface ProcessIdentity {
  pid:        number;
  name:       string;
  startTime?: string;
}

let gameDetectionInterval: NodeJS.Timeout | null = null;
let currentGameIdentity: ProcessIdentity | null = null;
let currentGameName: string | null = null;
let currentGamePID: number | null = null;
let gamingModeActive = false;
let boostOrigin: 'none' | 'manual' | 'auto' = 'none';
const suppressedAutoGameNames = new Set<string>();
let sessionStartTime = 0;
let sessionPings: number[] = [];
// gamingSessionState declared at module top
const rejectedIdentities = new Set<string>();
let lastProposedIdentity: ProcessIdentity | null = null;

export function getProcessIdentityKey(id: { name: string; startTime?: string; pid?: number }): string {
  if (id.name && id.startTime) {
    return `${id.name.toLowerCase()}::${id.startTime}`;
  }
  return `${id.name ? id.name.toLowerCase() : 'unknown'}::pid-${id.pid || 0}`;
}

// Détection automatique activée par défaut via la bibliothèque synchronisée (persistée dans profile.json)
let autoDetectEnabled = true;

// Exclusions: browsers, IDEs, system tools, launchers, productivity tools, media players, and this app
const EXCLUDED_PROCESSES = new Set([
  // Browsers & Web tools
  'chrome', 'msedge', 'edge', 'firefox', 'brave', 'opera', 'vivaldi', 'perplexity', 'perplexity-app', 'chatgpt',
  // System / OS / Shell
  'explorer', 'powershell', 'cmd', 'taskmgr', 'mmc', 'regedit', 'svchost', 'dwm', 'csrss', 'lsass', 'runtimebroker',
  // Dev tools & Productivity
  'code', 'devenv', 'rider', 'idea64', 'clion64', 'webstorm64', 'pycharm64', 'notion', 'obsidian', 'antigravity',
  'winword', 'excel', 'powerpnt', 'outlook', 'onenote', 'acrobat', 'acrord32',
  // Media players & viewers
  'vlc', 'mpc-hc', 'mpc-hc64', 'potplayer', 'wmplayer', 'spotify', 'foobar2000',
  // Game launchers (NOT games themselves)
  'steam', 'steamservice', 'steamwebhelper', 'epicgameslauncher', 'epicwebhelper', 'galaxyclient', 'gog galaxy', 'riotclientservices',
  'riotclientux', 'battlenet', 'battle.net', 'origin', 'eadesktop', 'eabackgroundservice', 'ubisoft connect', 'upc', 'xboxapp', 'gamebarftserver',
  'rockstarservice', 'socialclubhelper',
  // Communication & Streaming
  'discord', 'slack', 'teams', 'zoom', 'obs64', 'streamlabs obs',
  // This app
  'electron', 'vanguard core', 'astral vanguard', 'astral vanguard setup',
]);

export interface RunningProcessCandidate {
  pid: number;
  name: string;
  path?: string;
  startTime?: string;
}

export interface MatchedRunningGame {
  gameName: string;
  launcher: string;
  pid: number;
  processName: string;
  path?: string;
  startTime?: string;
}

export interface OverlayControls {
  show: () => void;
  hide: () => void;
  isOpen: () => boolean;
}

const HELPER_EXE_BLACKLIST = [
  'unins', 'crash', 'unitycrashhandler', 'ue4prereq', 'ueprereq', 'vc_redist',
  'dxsetup', 'easyanticheat', 'battleye', 'beclient', 'vanguard', 'socialclub',
  'redist', 'dotnet', 'updater', 'launcher_helper', 'webview', 'cefprocess',
  'gamelaunchhelper', 'createdump', 'bootstrap',
  // Utilitaires génériques / archives / CrashReporters (ex: 7za.exe dans Cyberpunk 2077\bin\x64\CrashReporter)
  '7z', '7za', 'errorreporter', 'reporter', 'installer', 'setup', 'prereq',
  'crashpad', 'crashreport', 'eosbootstrapper', 'cefclient', 'cefsimple', 'cef',
  'vrwebhelper', 'apputil', 'diagnostics', 'cleanup', 'webhelper', 'service',
  'agent', 'daemon', 'powershell', 'cmd', 'node', 'python', 'ffmpeg', 'sqlite',
  'git', 'curl', 'patcher', 'overlay', 'redprelauncher',
];

const NON_GAME_SUBDIRS = new Set([
  'redist', '_commonredist', 'directx', 'logs', 'cache', 'localization', 'movies',
  'paks', 'plugins', 'thirdparty', 'saved', 'intermediate', 'crashreporter',
  'crashhandler', 'crashreport', 'errorreporter', 'tools', 'support', 'installer',
  'installers', 'prerequisites', 'prereq', 'utility', 'utilities', 'vrwebhelper', 'overlay',
  // Heavy asset/mod/data trees without main game binaries (prevents startup freezes on large games)
  'data', 'survival', 'challengedata', 'challenges', 'particleeditordata', 'assets',
  'audio', 'sound', 'sounds', 'music', 'textures', 'shaders', 'shader_cache', 'shaders_cache',
  'meshes', 'models', 'maps', 'levels', 'dlc', 'mods', 'workshop', 'locales', 'i18n',
  'lang', 'languages', 'docs', 'manual', 'media', 'video', 'videos', 'screenshots',
  'saves', 'savegames', 'config', 'configs', 'wwise', 'fmod', 'criware', 'engine_content',
]);

const PRIORITY_BIN_SUBDIR_RE = /^(release|binaries|bin|win64|x64|win32|shipping|content|game)$/i;
const MAX_GAME_WALK_ENTRIES = 350;
const MAX_GAME_WALK_MS = 50;

export function collectGameExePathsBounded(
  gameDir: string,
  options?: {
    maxDepth?: number;
    maxFiles?: number;
    maxEntries?: number;
    maxMs?: number;
    isExcludedExe?: (basenameLow: string) => boolean;
  }
): string[] {
  const maxDepth = options?.maxDepth ?? 3;
  const maxFiles = options?.maxFiles ?? 40;
  const maxEntries = options?.maxEntries ?? MAX_GAME_WALK_ENTRIES;
  const maxMs = options?.maxMs ?? MAX_GAME_WALK_MS;
  const isExcludedExe = options?.isExcludedExe;

  const found: string[] = [];
  const walkStarted = Date.now();
  let walkEntries = 0;

  const walk = (dir: string, depth: number) => {
    if (
      depth > maxDepth ||
      found.length >= maxFiles ||
      walkEntries >= maxEntries ||
      Date.now() - walkStarted > maxMs
    ) {
      return;
    }

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const subdirs: { full: string; priority: number }[] = [];

      for (const ent of entries) {
        walkEntries++;
        const full = path.join(dir, ent.name);
        const low = ent.name.toLowerCase();

        if (ent.isFile() && low.endsWith('.exe')) {
          if (!isExcludedExe || !isExcludedExe(low)) {
            found.push(full);
          }
        } else if (
          ent.isDirectory() &&
          depth < maxDepth &&
          !NON_GAME_SUBDIRS.has(low) &&
          !(depth >= 1 && low === 'content')
        ) {
          subdirs.push({ full, priority: PRIORITY_BIN_SUBDIR_RE.test(low) ? 0 : 1 });
        }

        if (
          found.length >= maxFiles ||
          walkEntries >= maxEntries ||
          Date.now() - walkStarted > maxMs
        ) {
          break;
        }
      }

      if (subdirs.length > 1) subdirs.sort((a, b) => a.priority - b.priority);
      for (const sd of subdirs) {
        if (
          found.length >= maxFiles ||
          walkEntries >= maxEntries ||
          Date.now() - walkStarted > maxMs
        ) {
          break;
        }
        walk(sd.full, depth + 1);
      }
    } catch {}
  };

  walk(gameDir, 0);
  return found;
}

const NON_GAME_STEAM_APPIDS = new Set([
  '228980', // Steamworks Common Redistributables
  '250820', // SteamVR
  '431960', // Wallpaper Engine
  '1070560', '1391110', '1493710', '1826330', '2180100', // Steam Linux Runtime / Proton
]);

const SECONDARY_LAUNCHER_EXES = ['bootstrapper', 'launcher', 'gamelaunchhelper', '_eac', '_be', 'prelauncher'];

export function collectGameExeAliases(gameDir: string, primaryExe?: string | null): string[] {
  const aliases = new Set<string>();
  const primaryBase = primaryExe ? path.basename(primaryExe, '.exe').toLowerCase().trim() : '';
  const addExe = (fp?: string | null, isPrimary = false) => {
    if (!fp) return;
    const base = path.basename(fp, '.exe').toLowerCase().trim();
    if (!base) return;
    if (HELPER_EXE_BLACKLIST.some((bad) => base.includes(bad))) return;
    if (!isPrimary) {
      // Éviter tout exécutable générique court ou petit utilitaire (wrapper, CLI < 350 Ko) hors binaire principal
      if (base.length < 4 && base !== primaryBase) return;
      try {
        if (fs.existsSync(fp) && fs.statSync(fp).size < 350 * 1024 && !base.includes('shipping')) return;
      } catch {}
    }
    aliases.add(base);
  };
  addExe(primaryExe, true);
  if (!gameDir || !fs.existsSync(gameDir)) return Array.from(aliases);
  const exePaths = collectGameExePathsBounded(gameDir, {
    maxFiles: 24,
    isExcludedExe: (low) => HELPER_EXE_BLACKLIST.some((bad) => low.includes(bad)),
  });
  for (const full of exePaths) {
    if (aliases.size >= 16) break;
    const base = path.basename(full, '.exe').toLowerCase();
    addExe(full, primaryBase !== '' && base === primaryBase);
  }
  return Array.from(aliases);
}

export function findBestGameExe(gameDir: string, gameName: string, hintExe?: string): string | null {
  try {
    let hintCandidate: string | null = null;
    if (hintExe) {
      const fullHint = path.isAbsolute(hintExe) ? hintExe : path.join(gameDir, hintExe);
      if (fs.existsSync(fullHint) && fs.statSync(fullHint).isFile() && fullHint.toLowerCase().endsWith('.exe')) {
        const baseLow = path.basename(fullHint, '.exe').toLowerCase();
        const isSecondaryHint = SECONDARY_LAUNCHER_EXES.some((s) => baseLow.includes(s));
        if (!isSecondaryHint) return fullHint;
        hintCandidate = fullHint;
      }
    }
    if (!gameDir || !fs.existsSync(gameDir)) return hintCandidate;
    const st = fs.statSync(gameDir);
    if (st.isFile() && gameDir.toLowerCase().endsWith('.exe')) return gameDir;
    if (!st.isDirectory()) return hintCandidate;

    const candidates = collectGameExePathsBounded(gameDir, {
      maxFiles: 40,
      isExcludedExe: (low) => HELPER_EXE_BLACKLIST.some((bad) => low.includes(bad)),
    });
    if (candidates.length === 0) return hintCandidate;

    const words = cleanGameTitle(gameName)
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3);

    const scored = candidates.map((exe) => {
      const base = path.basename(exe, '.exe').toLowerCase();
      let score = 0;
      for (const w of words) {
        if (base.includes(w)) score += 10;
      }
      if (base.includes('shipping')) score += 26;
      else if (base.includes('win64')) score += 10;
      if (SECONDARY_LAUNCHER_EXES.some((s) => base.includes(s))) score -= 25;
      try {
        const sz = fs.statSync(exe).size;
        if (sz > 25 * 1024 * 1024) score += 10;
        else if (sz > 5 * 1024 * 1024) score += 4;
      } catch {}
      return { exe, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored[0]?.exe || hintCandidate;
  } catch {
    return null;
  }
}

export function matchRunningProcessesToLibrary(
  processes: RunningProcessCandidate[],
  libraryGames: any[]
): MatchedRunningGame[] {
  if (!Array.isArray(processes) || !Array.isArray(libraryGames) || libraryGames.length === 0) return [];
  const matches: MatchedRunningGame[] = [];
  const matchedGameNames = new Set<string>();

  for (const game of libraryGames) {
    if (!game?.name || matchedGameNames.has(game.name)) continue;
    const gameExeLow = game.exePath ? path.resolve(game.exePath).toLowerCase() : '';
    const gameExeBase = game.exeName ? String(game.exeName).toLowerCase().replace(/\.exe$/, '') : '';
    const gamePathLow = game.path ? path.resolve(game.path).toLowerCase() : '';
    const aliases: string[] = Array.isArray(game.exeAliases) ? game.exeAliases.map((a: any) => String(a).toLowerCase()) : [];

    let bestProc: { proc: RunningProcessCandidate; rank: number } | null = null;

    for (const proc of processes) {
      const procNameLow = String(proc.name || '').toLowerCase().replace(/\.exe$/, '');
      const procPathLow = proc.path ? path.resolve(proc.path).toLowerCase() : '';
      if (!procNameLow || EXCLUDED_PROCESSES.has(procNameLow) || CRITICAL_SYSTEM_PROCESSES.has(procNameLow)) continue;
      if (HELPER_EXE_BLACKLIST.some((b) => procNameLow.includes(b))) continue;
      // Exclure tout processus provenant d'un dossier d'outils/crash/téléchargements/temp s'il ne correspond pas au binaire exact
      const inUtilityPath = procPathLow
        ? ['\\crashreporter\\', '\\crashhandler\\', '\\_commonredist\\', '\\redist\\', '\\downloads\\', '\\appdata\\local\\temp\\', '\\windows\\']
            .some((seg) => procPathLow.includes(seg))
        : false;

      const byExactExePath = Boolean(procPathLow && gameExeLow && procPathLow === gameExeLow);
      if (inUtilityPath && !byExactExePath) continue;

      const byInstallDir = Boolean(
        procPathLow &&
        gamePathLow &&
        gamePathLow.length >= 6 &&
        (procPathLow === gamePathLow || procPathLow.startsWith(gamePathLow + path.sep))
      );

      // Sécurité anti-faux-positifs (ex: 7za.exe d'un mod ou compilateur ne doit jamais matcher un jeu) :
      // Lorsque procPathLow et gamePathLow sont connus, exiger que le processus réside dans le dossier du jeu
      // (ou corresponde à gameExeLow exact). Ne retomber sur le nom seul que si proc.path est masqué par un anti-cheat.
      const pathVerifiedOrHidden = !procPathLow || !gamePathLow || byInstallDir || byExactExePath;
      const byExactExeName = Boolean(
        pathVerifiedOrHidden &&
        gameExeBase &&
        gameExeBase.length >= 4 &&
        procNameLow === gameExeBase &&
        !HELPER_EXE_BLACKLIST.some((b) => gameExeBase.includes(b))
      );
      const byAlias = Boolean(
        (byInstallDir || (!procPathLow && procNameLow.length >= 5)) &&
        aliases.includes(procNameLow)
      );

      if (byExactExePath || byExactExeName || byInstallDir || byAlias) {
        let rank = byExactExePath ? 100 : byExactExeName ? 80 : byInstallDir ? 50 : 30;
        if (procNameLow.includes('shipping')) rank += 20;
        if (SECONDARY_LAUNCHER_EXES.some((s) => procNameLow.includes(s))) rank -= 25;
        if (!bestProc || rank > bestProc.rank) {
          bestProc = { proc, rank };
        }
      }
    }

    if (bestProc) {
      matchedGameNames.add(game.name);
      matches.push({
        gameName: game.name,
        launcher: game.launcher || 'PC',
        pid: bestProc.proc.pid,
        processName: bestProc.proc.name,
        path: bestProc.proc.path,
        startTime: bestProc.proc.startTime,
      });
    }
  }
  return matches;
}

const iconCache = new Map<string, string>();
const localArtworkCache = new Map<string, string>();
let cachedLibraryGames: any[] = [];
let scanInFlight: Promise<any> | null = null;
let lastRunningGameNames: string[] = [];
let sharedScanLibrariesFn: (() => Promise<any>) | null = null;
let sharedOverlayControls: OverlayControls | null = null;
let autoOpenedHud = false;
let autoSuspendedBrowsers = false;
let ramTrimInterval: NodeJS.Timeout | null = null;
let ramTrimCount = 0;
let lastRamTrimStats: { freedMb: number; freedFormatted: string; at: number } | null = null;

// Réglages unifiés de Boost & automatisations de session (persistés dans profile.json)
const gamingSettings: {
  hudEnabled: boolean;
  antiBufferbloat: boolean;
  suspendBg: boolean;
  autoDetect: boolean;
  autoSuspendBrowsers: boolean;
  autoHudOnGame: boolean;
  autoFreeRam: boolean;
  ramIntervalSec: number;
  _browserPrioritySnapshot?: Array<{ name: string; pid: number; priority: string; startTime?: string }>;
} = {
  hudEnabled: false,
  antiBufferbloat: true,
  suspendBg: false,
  autoDetect: true,
  autoSuspendBrowsers: true,
  autoHudOnGame: false,
  autoFreeRam: true,
  ramIntervalSec: 120,
};

function loadGamingSettingsFromProfile(): void {
  try {
    const prefs = loadPreferences();
    if (typeof prefs.gamingAutoDetect === 'boolean') {
      autoDetectEnabled = prefs.gamingAutoDetect;
      gamingSettings.autoDetect = prefs.gamingAutoDetect;
    }
    if (typeof prefs.gamingAutoSuspendBrowsers === 'boolean') {
      gamingSettings.autoSuspendBrowsers = prefs.gamingAutoSuspendBrowsers;
    }
    if (typeof prefs.gamingAutoHud === 'boolean') {
      gamingSettings.autoHudOnGame = prefs.gamingAutoHud;
    }
    if (typeof prefs.gamingAutoFreeRam === 'boolean') {
      gamingSettings.autoFreeRam = prefs.gamingAutoFreeRam;
    }
    if (typeof prefs.gamingAutoRamIntervalSec === 'number' && prefs.gamingAutoRamIntervalSec >= 30) {
      gamingSettings.ramIntervalSec = prefs.gamingAutoRamIntervalSec;
    }
  } catch {}
}

export function localImageToDataUrl(imgPath: string | null | undefined, maxWidth = 460): string | null {
  if (!imgPath || !fs.existsSync(imgPath)) return null;
  const key = `${path.resolve(imgPath).toLowerCase()}::${maxWidth}`;
  if (localArtworkCache.has(key)) return localArtworkCache.get(key)!;
  try {
    if (nativeImage && typeof nativeImage.createFromPath === 'function') {
      let img = nativeImage.createFromPath(imgPath);
      if (img && !img.isEmpty()) {
        const size = img.getSize();
        if (size.width > maxWidth) {
          img = img.resize({ width: maxWidth, quality: 'good' });
        }
        const ext = path.extname(imgPath).toLowerCase();
        const url = ext === '.jpg' || ext === '.jpeg'
          ? `data:image/jpeg;base64,${img.toJPEG(84).toString('base64')}`
          : `data:image/png;base64,${img.toPNG().toString('base64')}`;
        localArtworkCache.set(key, url);
        return url;
      }
    }
    // Fallback pur Node pour PNG/JPG/ICO compacts (< 512 Ko)
    const st = fs.statSync(imgPath);
    if (st.size > 0 && st.size <= 512 * 1024) {
      const ext = path.extname(imgPath).toLowerCase();
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.ico' ? 'image/x-icon' : 'image/png';
      const url = `data:${mime};base64,${fs.readFileSync(imgPath).toString('base64')}`;
      localArtworkCache.set(key, url);
      return url;
    }
  } catch {}
  return null;
}

export function parseGamingRootFolder(rawBuf: Buffer): string | null {
  try {
    if (!rawBuf || rawBuf.length === 0) return null;
    // Le format Microsoft .GamingRoot commence par 'RGBX' + 4 octets puis nom de dossier UTF-16LE
    let decoded = '';
    if (rawBuf.length > 8 && rawBuf.slice(0, 4).toString('ascii') === 'RGBX') {
      decoded = rawBuf.slice(8).toString('utf16le').replace(/\0/g, '').trim();
    }
    if (!decoded) {
      decoded = rawBuf.toString('utf8').replace(/^RGBX/i, '').replace(/\0/g, '').trim();
    }
    decoded = decoded.replace(/^[\x00-\x1f]+/, '').replace(/[\\\/]+$/, '').trim();
    return decoded || null;
  } catch {
    return null;
  }
}

export function parseXboxGameConfig(gameDir: string): {
  displayName?: string;
  exeName?: string;
  bannerImgPath?: string;
  iconImgPath?: string;
} | null {
  try {
    const searchRoots = [path.join(gameDir, 'Content'), gameDir];
    for (const rootDir of searchRoots) {
      if (!fs.existsSync(rootDir)) continue;
      let cfgFile: string | null = null;
      try {
        const hit = fs.readdirSync(rootDir).find((f) => f.toLowerCase() === 'microsoftgame.config');
        if (hit) cfgFile = path.join(rootDir, hit);
      } catch {}
      if (!cfgFile || !fs.existsSync(cfgFile)) continue;

      const xml = fs.readFileSync(cfgFile, 'utf8');
      const dispMatch = xml.match(/DefaultDisplayName="([^"]+)"/i);
      const exeMatch = xml.match(/<Executable[^>]*\sName="([^"]+)"/i);
      const pickImg = (attrNames: string[]): string | undefined => {
        for (const attr of attrNames) {
          const m = xml.match(new RegExp(`${attr}="([^"]+)"`, 'i'));
          if (m?.[1]) {
            const p = path.join(rootDir, m[1].replace(/\//g, '\\'));
            if (fs.existsSync(p)) return p;
          }
        }
        return undefined;
      };
      return {
        displayName: dispMatch?.[1]?.trim() || undefined,
        exeName: exeMatch?.[1]?.trim() || undefined,
        bannerImgPath: pickImg(['SplashScreenImage', 'Square480x480Logo', 'Square150x150Logo', 'StoreLogo']),
        iconImgPath: pickImg(['Square44x44Logo', 'Square150x150Logo', 'StoreLogo']),
      };
    }
  } catch {}
  return null;
}

export function parseEpicV2Installations(regAppDataPath?: string): Array<{
  name: string;
  epicAppName?: string;
  path: string;
  hintExe?: string;
  bannerUrl?: string;
  portraitBannerUrl?: string;
}> {
  const results: Array<{
    name: string;
    epicAppName?: string;
    path: string;
    hintExe?: string;
    bannerUrl?: string;
    portraitBannerUrl?: string;
  }> = [];
  const candidateRoots = Array.from(
    new Set(
      [
        regAppDataPath,
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'com.epicgames.eglv2'),
      ].filter((p): p is string => Boolean(p && fs.existsSync(p)))
    )
  );

  for (const baseDir of candidateRoots) {
    // 1. Artworks depuis product-art-cache.json (ex: fr:fortnite -> landscapeUrl / portraitUrl)
    const artBySlug = new Map<string, { landscapeUrl?: string; portraitUrl?: string }>();
    const artPath = path.join(baseDir, 'cache', 'prod', 'product-art-cache.json');
    if (fs.existsSync(artPath)) {
      try {
        const parsedArt = JSON.parse(fs.readFileSync(artPath, 'utf8'));
        for (const [k, val] of Object.entries<any>(parsedArt?.entries || {})) {
          const slug = String(val?.art?.slug || k.split(':').pop() || '').toLowerCase().trim();
          if (slug && val?.art) {
            artBySlug.set(slug, {
              landscapeUrl: typeof val.art.landscapeUrl === 'string' ? val.art.landscapeUrl : undefined,
              portraitUrl: typeof val.art.portraitUrl === 'string' ? val.art.portraitUrl : undefined,
            });
          }
        }
      } catch {}
    }

    // 2. Journal d'installations installations.jsonl (rejouer séquentiellement, deleted:true supprime)
    const jsonlPath = path.join(baseDir, 'installations.jsonl');
    if (!fs.existsSync(jsonlPath)) continue;
    try {
      const byInstallId = new Map<string, any>();
      const lines = fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed);
          const id = String(entry?.installationId || '').trim();
          if (!id) continue;
          if (entry.deleted) {
            byInstallId.delete(id);
          } else if (entry.dir) {
            const prev = byInstallId.get(id) || {};
            byInstallId.set(id, { ...prev, ...entry });
          }
        } catch {}
      }

      for (const inst of byInstallId.values()) {
        const dir = String(inst.dir || '').trim();
        const artifactId = String(inst.artifactId || '').trim();
        if (!dir || /^ue_?\d/i.test(artifactId)) continue;
        const nameGuess = /^[0-9a-f]{24,}$/i.test(artifactId) || !artifactId
          ? path.basename(dir)
          : artifactId;
        const slugKey = cleanGameTitle(nameGuess).toLowerCase().replace(/\s+/g, '-');
        const art = artBySlug.get(slugKey) || artBySlug.get(artifactId.toLowerCase());
        results.push({
          name: nameGuess,
          epicAppName: artifactId || undefined,
          path: dir,
          hintExe: typeof inst.launchExecutable === 'string' ? inst.launchExecutable : undefined,
          bannerUrl: art?.landscapeUrl,
          portraitBannerUrl: art?.portraitUrl,
        });
      }
    } catch {}
  }

  return results;
}

async function extractExeIconDataUrl(exePath: string | null | undefined): Promise<string | null> {
  if (!exePath || !fs.existsSync(exePath)) return null;
  const key = path.resolve(exePath).toLowerCase();
  if (iconCache.has(key)) return iconCache.get(key)!;
  try {
    if (app && typeof app.getFileIcon === 'function') {
      const img = await app.getFileIcon(exePath, { size: 'large' });
      const url = img?.toDataURL?.();
      if (url && url.startsWith('data:image/')) {
        iconCache.set(key, url);
        return url;
      }
    }
  } catch {}
  return null;
}

async function queryRegistryAsync(regPath: string, valueName?: string): Promise<string> {
  try {
    const args = valueName ? ['query', regPath, '/v', valueName] : ['query', regPath, '/s'];
    const { stdout } = await execFileAsync('reg.exe', args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2500,
    });
    return stdout || '';
  } catch {
    return '';
  }
}

let cachedHardwareInfo: any = null;
let missedTargetPolls = 0;

function isPidAliveFast(pid: number): boolean {
  if (!pid || pid <= 4) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // Sous Windows, EPERM signifie que le processus existe (protégé / élevé / EasyAntiCheat)
    return e?.code === 'EPERM';
  }
}

let cachedTasklistSnapshot: RunningProcessCandidate[] = [];
let lastTasklistAt = 0;
let tasklistInFlight: Promise<RunningProcessCandidate[]> | null = null;

async function queryProcessesNativeFast(): Promise<RunningProcessCandidate[]> {
  const now = Date.now();
  if (cachedTasklistSnapshot.length > 0 && (now - lastTasklistAt) < 1500) {
    return cachedTasklistSnapshot;
  }
  if (tasklistInFlight) return tasklistInFlight;

  tasklistInFlight = (async () => {
    try {
      const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3500,
        maxBuffer: 2 * 1024 * 1024,
      });
      const list: RunningProcessCandidate[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)","(\d+)"/);
        if (m) {
          const pid = parseInt(m[2], 10);
          const name = m[1].replace(/\.exe$/i, '').trim();
          if (pid > 4 && name) list.push({ pid, name, path: '', startTime: '' });
        }
      }
      if (list.length > 0) {
        cachedTasklistSnapshot = list;
        lastTasklistAt = Date.now();
      }
      return list;
    } catch {
      return cachedTasklistSnapshot;
    }
  })().finally(() => {
    tasklistInFlight = null;
  });

  return tasklistInFlight;
}

async function queryRunningProcessesForGames(fastOnly = false): Promise<RunningProcessCandidate[]> {
  if (fastOnly) {
    const fastList = await queryProcessesNativeFast();
    if (fastList.length > 0) return fastList;
  }
  try {
    const script = `
      $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Id -gt 4 } | Select-Object Id, ProcessName, Path, StartTime
      $out = foreach ($p in $procs) {
        $st = ''
        try { if ($p.StartTime) { $st = $p.StartTime.ToString('o') } } catch {}
        $pp = ''
        try { if ($p.Path) { $pp = $p.Path } } catch {}
        [PSCustomObject]@{ pid = $p.Id; name = $p.ProcessName; path = $pp; startTime = $st }
      }
      @($out) | ConvertTo-Json -Compress
    `;
    const res = await runPowerShell<any>(script, { asJson: true, timeout: 7000 });
    if (res?.success && res.data) {
      const arr = Array.isArray(res.data) ? res.data : [res.data];
      const valid = arr.filter((p: any) => p && p.pid && p.name);
      if (valid.length > 0) return valid;
    }
  } catch {}

  // Secours natif ultra-rapide si PowerShell expire sous forte charge CPU en jeu
  return await queryProcessesNativeFast();
}

const sharedSessionControllers: {
  applyExtras?: (gameName?: string | null) => Promise<string[]>;
  restoreExtras?: () => Promise<string[]>;
  suspendBrowsers?: (suspend: boolean) => Promise<any>;
  restoreBrowsers?: () => Promise<any>;
} = {};

// Saved per-game profiles (persistés sur disque dans userData)
interface GameProfile {
  priority: 'Normal' | 'AboveNormal' | 'High';
  powerPlan: 'default' | 'performance';
  suspendBrowsers: boolean;
  note?: string;
  savedAt?: number;
}
const gameProfiles: Record<string, GameProfile> = {};

function getProfilesFilePath(): string {
  try { return path.join(app.getPath('userData'), 'game_profiles.json'); }
  catch { return ''; }
}

function persistGameProfiles(): void {
  try {
    const fp = getProfilesFilePath();
    if (!fp) return;
    if (!fs.existsSync(path.dirname(fp))) fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(gameProfiles, null, 2), 'utf8');
  } catch (e: any) { logger.warn('[Gaming] Persist profiles error:', e.message); }
}

function loadGameProfilesFromDisk(): void {
  try {
    const fp = getProfilesFilePath();
    if (!fp || !fs.existsSync(fp)) return;
    const loaded = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (typeof loaded === 'object' && loaded !== null) {
      Object.assign(gameProfiles, loaded);
      logger.info(`[Gaming] ${Object.keys(loaded).length} profil(s) chargé(s) depuis le disque.`);
    }
  } catch (e: any) { logger.warn('[Gaming] Load profiles error:', e.message); }
}

export function setupGamingIPC(
  win: BrowserWindow,
  _getOverlay: () => BrowserWindow | null,
  overlayControls?: OverlayControls
) {
  if (overlayControls) sharedOverlayControls = overlayControls;
  loadGameProfilesFromDisk();
  loadGamingSettingsFromProfile();

  async function suspendBrowsersInternal(suspend: boolean) {
    if (suspend) {
      const existingSnapshot: Array<{ name: string; pid: number; priority: string; startTime?: string }> =
        gamingSettings._browserPrioritySnapshot || [];
      const trackedPids = new Set(existingSnapshot.map((s) => s.pid));

      const readScript = `
        $results = @()
        $names = @('chrome','msedge','firefox','brave','opera','vivaldi')
        foreach ($name in $names) {
          $procs = Get-Process -Name $name -ErrorAction SilentlyContinue
          foreach ($p in $procs) {
            $st = if ($p.StartTime) { $p.StartTime.ToString('o') } else { '' }
            $results += [PSCustomObject]@{ name=$name; pid=$p.Id; priority=[string]$p.PriorityClass; startTime=$st }
          }
        }
        if ($results.Count -gt 0) { $results | ConvertTo-Json -Compress } else { '[]' }
      `;
      let currentProcesses: Array<{ name: string; pid: number; priority: string; startTime?: string }> = [];
      try {
        const readRes = await runPowerShell<any>(readScript, { asJson: true, timeout: 5000 });
        const raw = readRes?.data;
        if (Array.isArray(raw)) currentProcesses = raw;
        else if (raw && typeof raw === 'object') currentProcesses = [raw];
      } catch (e: any) {
        logger.warn('[Gaming] Browser read priorities failed:', e.message);
      }

      if (currentProcesses.length === 0 && existingSnapshot.length === 0) {
        return { success: false, error: 'Aucun navigateur actif trouvé.', modified: 0 };
      }

      const newSnapshot: Array<{ name: string; pid: number; priority: string; startTime?: string }> = [...existingSnapshot];
      for (const p of currentProcesses) {
        if (!trackedPids.has(p.pid)) {
          if (p.priority && !['idle', 'belownormal'].includes(p.priority.toLowerCase())) {
            newSnapshot.push(p);
            trackedPids.add(p.pid);
          }
        }
      }
      gamingSettings._browserPrioritySnapshot = newSnapshot;

      const targetPids = currentProcesses.map((p) => p.pid).join(',');
      if (!targetPids) {
        return { success: true, modified: 0, note: 'Aucun nouveau navigateur à réduire.' };
      }
      const applyScript = `
        $pids = @(${targetPids})
        $ok = 0; $fail = 0
        foreach ($pid in $pids) {
          try {
            $p = Get-Process -Id $pid -ErrorAction SilentlyContinue
            if ($p) { $p.PriorityClass = 'BelowNormal'; $ok++ }
          } catch { $fail++ }
        }
        [PSCustomObject]@{ ok=$ok; fail=$fail } | ConvertTo-Json -Compress
      `;
      try {
        const applyRes = await runPowerShell<any>(applyScript, { asJson: true, timeout: 5000 });
        const ok = applyRes?.data?.ok ?? 0;
        const fail = applyRes?.data?.fail ?? 0;
        gamingSettings.suspendBg = true;
        logger.info(`[Gaming] Browser CPU priority reduced: ${ok} ok, ${fail} failed`);
        return { success: ok > 0, modified: ok, failed: fail, action: 'reduced' };
      } catch (e: any) {
        logger.warn('[Gaming] Browser priority apply failed:', e.message);
        return { success: false, error: e.message, modified: 0 };
      }
    } else {
      return await restoreBrowserPriorities();
    }
  }

  async function restoreBrowserPriorities() {
    const snapshot: Array<{ name: string; pid: number; priority: string; startTime?: string }> =
      gamingSettings._browserPrioritySnapshot || [];
    gamingSettings.suspendBg = false;
    if (snapshot.length === 0) {
      return { success: true, action: 'restored', restored: 0, note: 'Aucun instantané — aucune restauration effectuée.' };
    }

    const entries = snapshot
      .map((e) => `[PSCustomObject]@{ pid=${e.pid}; name='${e.name}'; priority='${e.priority}'; startTime='${e.startTime || ''}' }`)
      .join(',');
    const restoreScript = `
      $entries = @(${entries})
      $ok = 0; $fail = 0; $gone = 0
      foreach ($entry in $entries) {
        try {
          $p = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
          $entrySt = if ($entry.startTime) { [string]$entry.startTime } else { '' }
          $pSt = if ($p -and $p.StartTime) { $p.StartTime.ToString('o') } else { '' }
          if ($p -and $p.ProcessName -ieq $entry.name -and (-not $entrySt -or $pSt -eq $entrySt)) {
            $p.PriorityClass = $entry.priority
            $ok++
          } else {
            $gone++
          }
        } catch { $fail++ }
      }
      [PSCustomObject]@{ ok=$ok; fail=$fail; gone=$gone } | ConvertTo-Json -Compress
    `;
    try {
      const restoreRes = await runPowerShell<any>(restoreScript, { asJson: true, timeout: 5000 });
      const ok = restoreRes?.data?.ok ?? 0;
      const fail = restoreRes?.data?.fail ?? 0;
      const gone = restoreRes?.data?.gone ?? 0;
      gamingSettings._browserPrioritySnapshot = [];
      logger.info(`[Gaming] Browser priority restored: ${ok} ok, ${fail} failed, ${gone} already closed`);
      return { success: fail === 0, action: 'restored', restored: ok, failed: fail, alreadyClosed: gone };
    } catch (e: any) {
      logger.warn('[Gaming] Browser restore failed:', e.message);
      return { success: false, error: e.message, restored: 0 };
    }
  }

  const runSessionRamTrim = async (reason: string) => {
    try {
      // Protéger strictement le jeu en cours et les jeux actifs pour éviter tout page-fault/freeze (ex: Fortnite/UE5)
      const excludeNames = [
        ...lastRunningGameNames,
        currentGameName || '',
        currentGameIdentity?.name || '',
      ].filter(Boolean);
      const excludePids = currentGamePID && currentGamePID > 4 ? [currentGamePID] : [];
      const res = await trimSystemMemoryWorkingSets({ excludeNames, excludePids });
      if (res.success) {
        ramTrimCount += 1;
        lastRamTrimStats = {
          freedMb: res.freedMb,
          freedFormatted: res.freedFormatted,
          at: Date.now(),
        };
        if (win && !win.isDestroyed()) {
          win.webContents.send('gaming-event', {
            type: 'ram-trimmed',
            reason,
            freedMb: res.freedMb,
            freedFormatted: res.freedFormatted,
            usedPercentAfter: res.usedPercentAfter,
            trimCount: ramTrimCount,
            at: lastRamTrimStats.at,
          });
        }
      }
      return res;
    } catch {
      return null;
    }
  };

  const applySessionBoostExtras = async (gameName?: string | null) => {
    const appliedActions: string[] = [];
    const savedProfile = gameName ? gameProfiles[gameName] : undefined;
    const shouldSuspendBrowsers = Boolean(gamingSettings.autoSuspendBrowsers || savedProfile?.suspendBrowsers);
    if (shouldSuspendBrowsers) {
      const brRes: any = await suspendBrowsersInternal(true);
      if (brRes?.success || brRes?.modified > 0) {
        autoSuspendedBrowsers = true;
        appliedActions.push('Navigateurs allégés');
      }
    }
    if (gamingSettings.autoHudOnGame && sharedOverlayControls && !sharedOverlayControls.isOpen()) {
      sharedOverlayControls.show();
      autoOpenedHud = true;
      gamingSettings.hudEnabled = true;
      appliedActions.push('Compteur FPS affiché');
    }
    if (ramTrimInterval) {
      clearInterval(ramTrimInterval);
      ramTrimInterval = null;
    }
    if (gamingSettings.autoFreeRam) {
      const startUsedPct = os.totalmem() > 0 ? Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100) : 0;
      if (startUsedPct >= 75) {
        await runSessionRamTrim('session-start');
        appliedActions.push('RAM optimisée');
      } else {
        appliedActions.push('Surveillance RAM');
      }
      const intervalMs = Math.max(30, gamingSettings.ramIntervalSec || 120) * 1000;
      ramTrimInterval = setInterval(() => {
        if (!gamingModeActive) return;
        const usedPct = os.totalmem() > 0 ? Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100) : 0;
        if (usedPct >= 75) {
          runSessionRamTrim('periodic');
        }
      }, intervalMs);
    }
    return appliedActions;
  };

  const restoreSessionBoostExtras = async () => {
    const reverted: string[] = [];
    if (ramTrimInterval) {
      clearInterval(ramTrimInterval);
      ramTrimInterval = null;
    }
    if (autoSuspendedBrowsers || (gamingSettings._browserPrioritySnapshot && gamingSettings._browserPrioritySnapshot.length > 0)) {
      await restoreBrowserPriorities();
      autoSuspendedBrowsers = false;
      reverted.push('Navigateurs rétablis');
    }
    if (autoOpenedHud && sharedOverlayControls?.isOpen()) {
      sharedOverlayControls.hide();
      autoOpenedHud = false;
      gamingSettings.hudEnabled = false;
      reverted.push('Compteur FPS masqué');
    }
    return reverted;
  };

  sharedSessionControllers.applyExtras = applySessionBoostExtras;
  sharedSessionControllers.restoreExtras = restoreSessionBoostExtras;
  sharedSessionControllers.suspendBrowsers = suspendBrowsersInternal;
  sharedSessionControllers.restoreBrowsers = restoreBrowserPriorities;

  // ── Status ────────────────────────────────────────────────────────────────
  ipcMain.handle('gaming:get-status', () => {
    const mgrStatus = gamingManager.getStatus();
    return {
      gamingModeActive: gamingModeActive || mgrStatus.isGamingActive,
      currentGame: currentGameName || mgrStatus.activeGameName,
      currentPID: currentGamePID || mgrStatus.activeGamePid,
      sessionDurationSeconds: sessionStartTime > 0 ? Math.round((Date.now() - sessionStartTime) / 1000) : 0,
      averagePing: sessionPings.length > 0 ? Math.round(sessionPings.reduce((a, b) => a + b, 0) / sessionPings.length) : null,
      presentMon: mgrStatus.presentMon,
      ramTrimCount,
      lastRamTrim: lastRamTrimStats,
      activeActions: {
        cpuPriority: Boolean(gamingModeActive && (currentGamePID || mgrStatus.activeGamePid)),
        powerPlanOptimal: Boolean(gamingModeActive || mgrStatus.isGamingActive),
        browsersSuspended: Boolean(gamingSettings.suspendBg || autoSuspendedBrowsers),
        hudOpen: Boolean(sharedOverlayControls?.isOpen() || gamingSettings.hudEnabled),
        autoRamActive: Boolean(gamingModeActive && gamingSettings.autoFreeRam),
      },
    };
  });

  // ── PresentMon Availability & Metrics ──────────────────────────────────────
  ipcMain.handle('gaming:get-presentmon-status', () => {
    return { success: true, ...presentMonEngine.getAvailability() };
  });

  ipcMain.handle('gaming:get-hud-metrics', () => {
    return { success: true, metrics: presentMonEngine.getCurrentMetrics() };
  });

  // ── Restauration explicite des paramètres système ──────────────────────────
  ipcMain.handle('gaming:restore-system-state', async () => {
    logger.info('[Gaming] Demande de restauration explicite des paramètres système');
    const res = await gamingManager.restorePreviousState();
    return res;
  });

  // ── Toggle Gaming Mode Manually ───────────────────────────────────────────
  ipcMain.handle('gaming:toggle', async (_, force?: boolean) => {
    const nextState = force !== undefined ? force : !gamingModeActive;
    gamingModeActive = nextState;
    logger.info(`Mode Gaming manuel : ${gamingModeActive ? 'ACTIVÉ' : 'DÉSACTIVÉ'}`);

    if (gamingModeActive) {
      boostOrigin = 'manual';
      suppressedAutoGameNames.clear();
      sessionStartTime = Date.now();
      sessionPings = [];

      let targetPid = currentGamePID;
      let targetName = currentGameName;
      if (!targetPid || !targetName) {
        try {
          if (cachedLibraryGames.length === 0) await scanLibraries();
          const procs = await queryRunningProcessesForGames();
          const running = matchRunningProcessesToLibrary(procs, cachedLibraryGames);
          if (running.length > 0) {
            targetPid = running[0].pid;
            targetName = running[0].gameName;
            currentGamePID = targetPid;
            currentGameName = targetName;
            // En mode manuel sans autoDetect, ne pas confier l'arrêt du Boost au tracker automatique
            currentGameIdentity = autoDetectEnabled
              ? { pid: running[0].pid, name: running[0].processName, startTime: running[0].startTime }
              : null;
            gamingSessionState = 'active';
          }
        } catch {}
      }

      if (targetPid && targetName) {
        try {
          const prof = gameProfiles[targetName];
          await gamingManager.enableGamingOptimizations(targetPid, targetName, {
            priority: prof?.priority,
            applyPowerPlan: prof ? prof.powerPlan === 'performance' : true,
            startPresentMon: Boolean(gamingSettings.hudEnabled || gamingSettings.autoHudOnGame || sharedOverlayControls?.isOpen()),
          });
          const extras = (await sharedSessionControllers.applyExtras?.(targetName)) || [];
          notificationManager.emit({
            category: 'system',
            severity: 'info',
            tone: 'success',
            title: 'Boost instantané activé',
            message: `${targetName} priorisé${extras.length ? ` (${extras.join(', ')})` : ' (CPU + mode performances)'}.`,
            dedupKey: `boost-manual-on-${targetPid}`,
            actionTarget: { tab: 'gaming' },
          });
        } catch (e: any) {
          logger.warn('[Gaming] Erreur application optimisations :', e.message);
        }
      } else {
        const extras = (await sharedSessionControllers.applyExtras?.(null)) || [];
        notificationManager.emit({
          category: 'system',
          severity: 'info',
          tone: 'success',
          title: 'Boost instantané activé',
          message: extras.length > 0
            ? `Mode boost armé (${extras.join(', ')}).`
            : autoDetectEnabled
            ? 'Mode boost armé — priorité automatique dès qu’un jeu démarre.'
            : 'Mode boost manuel activé.',
          dedupKey: 'boost-manual-on',
          actionTarget: { tab: 'gaming' },
        });
      }
    } else {
      if (currentGameName) {
        suppressedAutoGameNames.add(currentGameName.toLowerCase());
      }
      for (const name of lastRunningGameNames) {
        suppressedAutoGameNames.add(name.toLowerCase());
      }
      boostOrigin = 'none';
      currentGameIdentity = null;
      currentGamePID = null;
      currentGameName = null;
      gamingSessionState = 'none';
      missedTargetPolls = 0;

      await sharedSessionControllers.restoreExtras?.();
      await gamingManager.restorePreviousState();
      sendSessionSummary(win);
      sessionStartTime = 0;
      notificationManager.emit({
        category: 'system',
        severity: 'info',
        title: 'Boost instantané désactivé',
        message: 'Réglages Windows d’origine rétablis.',
        dedupKey: 'boost-manual-off',
        actionTarget: { tab: 'gaming' },
      });
    }

    win.webContents.send('gaming-event', {
      type: 'mode-changed',
      active: gamingModeActive,
      game: currentGameName,
    });

    return { success: true, active: gamingModeActive };
  });

  // ── Profiles ─────────────────────────────────────────────────────────────
  ipcMain.handle('gaming:get-profiles', () => ({ success: true, profiles: gameProfiles }));

    ipcMain.handle('gaming:save-profile', (_, gameName: string, settings: any) => {
    if (!gameName || typeof gameName !== 'string') return { success: false, error: 'Nom invalide.' };
    const profile: GameProfile = {
      priority:        (['Normal','AboveNormal','High'].includes(settings?.priority) ? settings.priority : 'AboveNormal') as GameProfile['priority'],
      powerPlan:       settings?.powerPlan === 'performance' ? 'performance' : 'default',
      suspendBrowsers: Boolean(settings?.suspendBrowsers),
      note:            typeof settings?.note === 'string' ? settings.note.slice(0, 200) : undefined,
      savedAt:         Date.now(),
    };
    gameProfiles[gameName] = profile;
    persistGameProfiles();
    logger.info(`[Gaming] Profil sauvegardé pour [${gameName}]`);
    return { success: true, profile };
  });

  // ── Enable/Disable Auto-Detection ─────────────────────────────────────────
  ipcMain.handle('gaming:set-auto-detect', (_, rawEnabled: boolean) => {
    const enabled = Boolean(rawEnabled);
    autoDetectEnabled = enabled;
    gamingSettings.autoDetect = enabled;
    if (!enabled) {
      // Couper immédiatement toute surveillance automatique sans perturber un Boost manuel en cours
      currentGameIdentity = null;
      missedTargetPolls = 0;
      if (boostOrigin === 'auto') {
        boostOrigin = gamingModeActive ? 'manual' : 'none';
      }
    } else {
      suppressedAutoGameNames.clear();
    }
    try { savePreferences({ gamingAutoDetect: enabled }); } catch {}
    logger.info(`Détection automatique de jeux : ${enabled ? 'ACTIVÉE' : 'DÉSACTIVÉE'}`);
    return { success: true, autoDetectEnabled };
  });

  ipcMain.handle('gaming:get-auto-detect', () => ({ autoDetectEnabled, enabled: autoDetectEnabled }));

  // Confirm Detection Proposal — user must call this explicitly after 'detection-proposal' event
  // Replaces the former silent auto-activation on any fullscreen window.
  ipcMain.handle('gaming:confirm-detection', async (_, payload: { pid: number; name: string; startTime?: string }) => {
    const { pid, name, startTime } = payload;
    if (!pid || !name) return { success: false, error: 'PID ou nom manquant.' };
    if (EXCLUDED_PROCESSES.has(String(name).toLowerCase())) {
      return { success: false, error: 'Processus exclu — optimisation refusée.' };
    }

    // Vérification de cohérence d'identité si une proposition était en attente
    if (lastProposedIdentity && (lastProposedIdentity.pid !== pid || (startTime && lastProposedIdentity.startTime && lastProposedIdentity.startTime !== startTime))) {
      logger.warn(`[Gaming] Confirmation rejetée : identité du processus divergente (proposé PID ${lastProposedIdentity.pid} vs reçu ${pid})`);
      return { success: false, error: "Le processus détecté n'est plus valide ou a été relancé." };
    }

    const identity: ProcessIdentity = {
      pid,
      name,
      startTime: startTime || lastProposedIdentity?.startTime,
    };
    rejectedIdentities.delete(getProcessIdentityKey(identity));
    lastProposedIdentity = null;
    currentGameIdentity = identity;
    currentGamePID = pid;
    currentGameName = name;
    gamingModeActive = true;
    gamingSessionState = 'active';
    sessionStartTime = Date.now();
    sessionPings = [];
    logger.info(`[Gaming] User confirmed detection: ${name} (PID ${pid}, StartTime: ${identity.startTime || 'n/a'})`);
    try { await gamingManager.enableGamingOptimizations(pid, name); }
    catch (e: any) { logger.warn('[Gaming] Optimizations failed after confirm:', e.message); }
    win.webContents.send('gaming-event', {
      type: 'mode-changed',
      state: 'active',
      active: true,
      game: name,
      pid,
      startTime: identity.startTime,
    });
    return { success: true, active: true, game: name, pid, startTime: identity.startTime };
  });

  ipcMain.handle('gaming:reject-detection', () => {
    if (gamingSessionState === 'proposed') {
      if (lastProposedIdentity !== null) {
        rejectedIdentities.add(getProcessIdentityKey(lastProposedIdentity));
        logger.info(`[Gaming] Detection proposal rejected by user: ${lastProposedIdentity.name} (PID ${lastProposedIdentity.pid}, StartTime: ${lastProposedIdentity.startTime || 'n/a'}).`);
      }
      gamingSessionState = 'none';
      lastProposedIdentity = null;
    }
    return { success: true };
  });

  // ── Hardware Information (CPU, GPU, RAM, Motherboard, BIOS, Drivers) ─────
  ipcMain.handle('gaming:get-hardware-info', async () => {
    const totalRamGB = Math.max(1, Math.round(os.totalmem() / (1024 * 1024 * 1024)));
    const script = `
      $gpus = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Select-Object Name, DriverVersion, DriverDate, AdapterRAM, VideoProcessor
      $cpu = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1 Name, NumberOfCores, NumberOfLogicalProcessors
      $mb = Get-CimInstance Win32_BaseBoard -ErrorAction SilentlyContinue | Select-Object -First 1 Manufacturer, Product, SerialNumber
      $bios = Get-CimInstance Win32_BIOS -ErrorAction SilentlyContinue | Select-Object -First 1 SMBIOSBIOSVersion, Manufacturer, ReleaseDate

      [PSCustomObject]@{
        gpus = @($gpus)
        cpuName = if ($cpu) { $cpu.Name.Trim() } else { '' }
        cpuCores = if ($cpu) { $cpu.NumberOfCores } else { 0 }
        cpuThreads = if ($cpu) { $cpu.NumberOfLogicalProcessors } else { 0 }
        ramGB = ${totalRamGB}
        mbManufacturer = if ($mb) { [string]$mb.Manufacturer } else { '' }
        mbProduct = if ($mb) { [string]$mb.Product } else { '' }
        mbSerial = if ($mb) { [string]$mb.SerialNumber } else { '' }
        biosVersion = if ($bios) { [string]$bios.SMBIOSBIOSVersion } else { '' }
        biosManufacturer = if ($bios) { [string]$bios.Manufacturer } else { '' }
        biosDate = if ($bios -and $bios.ReleaseDate) { [string]$bios.ReleaseDate } else { '' }
      } | ConvertTo-Json -Depth 3 -Compress
    `;

    try {
      const res = await runPowerShell<any>(script, { asJson: true, timeout: 16000 });
      if (res.success && res.data && (res.data.cpuName || res.data.mbProduct || (Array.isArray(res.data.gpus) && res.data.gpus.length > 0))) {
        const d = res.data;
        let rawGpus = d.gpus || [];
        if (!Array.isArray(rawGpus)) rawGpus = rawGpus ? [rawGpus] : [];

        // Parse and classify GPUs
        const gpus = rawGpus.map((g: any, index: number) => {
          const name = String(g.Name || 'Contrôleur vidéo');
          const rawDriver = String(g.DriverVersion || '');
          const lower = name.toLowerCase();

          // Normalisation du pilote selon le constructeur
          let displayDriver = rawDriver;
          let mfg: 'nvidia' | 'amd' | 'intel' | 'virtual' | 'unknown' = 'unknown';
          let driverUrl = 'https://www.google.com/search?q=' + encodeURIComponent(`${name} driver officiel`);

          const VIRTUAL_ADAPTER = /virtual|basic display|basic render|remote ?(display|fx)|meta quest|oculus|parsec|citrix|vmware|hyper-v|svga|indirect display|displaylink|spacedesk|usb mobile monitor/i;
          if (VIRTUAL_ADAPTER.test(name)) {
            mfg = 'virtual';
          } else if (lower.includes('nvidia') || lower.includes('geforce') || lower.includes('rtx') || lower.includes('gtx') || lower.includes('quadro')) {
            mfg = 'nvidia';
            driverUrl = 'https://www.nvidia.com/fr-fr/geforce/drivers/';
            const digits = rawDriver.replace(/\D/g, '');
            if (digits.length >= 5) {
              const last5 = digits.slice(-5);
              const major = parseInt(last5.slice(0, 3), 10);
              const minor = last5.slice(3);
              if (major >= 100 && major <= 999) {
                displayDriver = `${major}.${minor}`;
              }
            }
          } else if (lower.includes('amd') || lower.includes('radeon')) {
            mfg = 'amd';
            driverUrl = 'https://www.amd.com/fr/support';
          } else if (lower.includes('intel') || lower.includes('uhd') || lower.includes('iris') || lower.includes('arc')) {
            mfg = 'intel';
            driverUrl = 'https://www.intel.fr/content/www/fr/fr/download-center/home.html';
          }

          let dateStr = '';
          if (g.DriverDate) {
            const dateMatch = String(g.DriverDate).match(/\/Date\((\d+)\)\//);
            if (dateMatch) {
              dateStr = new Date(parseInt(dateMatch[1], 10)).toLocaleDateString('fr-FR');
            } else {
              dateStr = String(g.DriverDate).substring(0, 10);
            }
          }

          return {
            id: `gpu-${index}`,
            name,
            driverVersionRaw: rawDriver,
            driverVersionDisplay: displayDriver,
            driverDate: dateStr,
            manufacturer: mfg,
            isVirtual: mfg === 'virtual',
            isPrimary: false, // défini après classement : une seule carte physique principale
            driverUrl,
            status: 'check_manual' as const,
          };
        });

        // Carte principale = première carte physique, discrète (NVIDIA/AMD) avant intégrée ; les adaptateurs virtuels passent en dernier.
        gpus.sort((x: any, y: any) => {
          const rank = (g: any) => g.isVirtual ? 2 : (g.manufacturer === 'nvidia' || g.manufacturer === 'amd') ? 0 : 1;
          return rank(x) - rank(y);
        });
        const firstPhysical = gpus.find((g: any) => !g.isVirtual);
        if (firstPhysical) firstPhysical.isPrimary = true;
        // Filter out purely virtual adapters for the primary display if physical ones exist
        const physicalGpus = gpus.filter((g: any) => !g.isVirtual);
        const activeGpu = physicalGpus[0] || gpus[0] || {
          name: 'Non détecté',
          driverVersionDisplay: '—',
          driverVersionRaw: '',
          driverDate: '',
          driverUrl: 'https://www.nvidia.com/fr-fr/geforce/drivers/',
        };

        // Motherboard
        const mbMfg = String(d.mbManufacturer || '').trim();
        const mbProd = String(d.mbProduct || '').trim();
        const mbName = [mbMfg, mbProd].filter(Boolean).join(' ') || 'Carte mère non identifiée';
        const mbLower = mbName.toLowerCase();

        let biosUrl = 'https://www.google.com/search?q=' + encodeURIComponent(`${mbName} bios support officiel`);
        if (mbLower.includes('asus')) {
          biosUrl = 'https://www.asus.com/fr/support/';
        } else if (mbLower.includes('msi')) {
          biosUrl = 'https://fr.msi.com/support';
        } else if (mbLower.includes('gigabyte') || mbLower.includes('aorus')) {
          biosUrl = 'https://www.gigabyte.com/fr/Support';
        } else if (mbLower.includes('asrock')) {
          biosUrl = 'https://www.asrock.com/support/';
        }

        let biosDateStr = '';
        if (d.biosDate) {
          const bDateMatch = String(d.biosDate).match(/\/Date\((\d+)\)\//);
          if (bDateMatch) {
            biosDateStr = new Date(parseInt(bDateMatch[1], 10)).toLocaleDateString('fr-FR');
          } else {
            biosDateStr = String(d.biosDate).substring(0, 10);
          }
        }

        const hardwareResult = {
          success: true,
          hardware: {
            gpuName: activeGpu.name,
            gpuDriver: activeGpu.driverVersionDisplay,
            gpuDriverRaw: activeGpu.driverVersionRaw,
            gpuDriverDate: activeGpu.driverDate,
            driverUrl: activeGpu.driverUrl,
            gpus,
            cpuName: d.cpuName || os.cpus()?.[0]?.model || 'Processeur hôte',
            cpuCores: d.cpuCores || os.cpus()?.length || 0,
            cpuThreads: d.cpuThreads || os.cpus()?.length || 0,
            ramGB: d.ramGB || totalRamGB,
            motherboard: mbName,
            motherboardManufacturer: mbMfg,
            motherboardProduct: mbProd,
            biosVersion: d.biosVersion || 'Non renseignée',
            biosDate: biosDateStr,
            biosUrl,
            biosCheckStatus: 'manual_check_required',
            biosCheckReason: 'API propriétaire constructeur non disponible publiquement pour comparaison directe',
            isAsusMotherboard: mbLower.includes('asus'),
          },
        };
        cachedHardwareInfo = hardwareResult;
        return hardwareResult;
      }
    } catch (err: any) {
      logger.warn('[HardwareInfo] Erreur détection matériel :', err.message);
    }

    if (cachedHardwareInfo) {
      return cachedHardwareInfo;
    }

    // Secours rapide via Registre Windows BIOS/CPU si CIM WMI a expiré
    try {
      const biosReg = await queryRegistryAsync('HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS');
      const mfgM = biosReg.match(/BaseBoardManufacturer\s+REG_SZ\s+([^\r\n]+)/i);
      const prodM = biosReg.match(/BaseBoardProduct\s+REG_SZ\s+([^\r\n]+)/i);
      const biosVerM = biosReg.match(/BIOSVersion\s+REG_SZ\s+([^\r\n]+)/i);
      const biosRelM = biosReg.match(/BIOSReleaseDate\s+REG_SZ\s+([^\r\n]+)/i);
      const mbMfg = mfgM?.[1]?.trim() || '';
      const mbProd = prodM?.[1]?.trim() || '';
      if (mbMfg || mbProd) {
        const mbName = [mbMfg, mbProd].filter(Boolean).join(' ');
        const mbLow = mbName.toLowerCase();
        const biosUrl = mbLow.includes('asus')
          ? 'https://www.asus.com/fr/support/'
          : mbLow.includes('msi')
          ? 'https://fr.msi.com/support'
          : mbLow.includes('gigabyte')
          ? 'https://www.gigabyte.com/fr/Support'
          : 'https://www.google.com/search?q=' + encodeURIComponent(`${mbName} bios support officiel`);
        const cpuModel = os.cpus()?.[0]?.model || 'Processeur hôte';
        const fallbackHw = {
          success: true,
          hardware: {
            gpuName: 'Contrôleur vidéo Windows',
            gpuDriver: '—',
            gpuDriverRaw: '',
            gpuDriverDate: '',
            driverUrl: 'https://www.nvidia.com/fr-fr/geforce/drivers/',
            gpus: [],
            cpuName: cpuModel,
            cpuCores: os.cpus()?.length || 0,
            cpuThreads: os.cpus()?.length || 0,
            ramGB: totalRamGB,
            motherboard: mbName,
            motherboardManufacturer: mbMfg,
            motherboardProduct: mbProd,
            biosVersion: biosVerM?.[1]?.trim() || 'Non renseignée',
            biosDate: biosRelM?.[1]?.trim() || '',
            biosUrl,
            biosCheckStatus: 'manual_check_required',
            biosCheckReason: 'API propriétaire constructeur non disponible publiquement pour comparaison directe',
            isAsusMotherboard: mbLow.includes('asus'),
          },
        };
        return fallbackHw;
      }
    } catch {}

    // Honest fallback when detection fails: NO hardcoded user PC specs!
    return {
      success: false,
      hardware: {
        gpuName: 'Matériel non détecté',
        gpuDriver: 'Inconnu',
        gpuDriverRaw: '',
        gpuDriverDate: '',
        driverUrl: 'https://www.nvidia.com/fr-fr/geforce/drivers/',
        gpus: [],
        cpuName: 'Processeur hôte',
        cpuCores: 0,
        cpuThreads: 0,
        ramGB: 0,
        motherboard: 'Carte mère non détectée',
        motherboardManufacturer: '',
        motherboardProduct: '',
        biosVersion: 'Non disponible',
        biosDate: '',
        biosUrl: 'https://www.google.com/search?q=carte+mere+bios+support+officiel',
        biosCheckStatus: 'manual_check_required',
        biosCheckReason: 'Matériel non identifié',
        isAsusMotherboard: false,
      },
    };
  });

  async function checkNvidiaDriverUpdateOnline(
    gpuName: string,
    installedDisplayVersion: string,
    isNotebook: boolean
  ): Promise<any> {
    const family = resolveNvidiaFamily(gpuName, isNotebook);

    if (!family) {
      return {
        success: true,
        status: 'unavailable',
        message: `Vérification automatique non disponible pour ce GPU (${gpuName}) : famille non répertoriée dans le catalogue AjaxDriverService. Consultez le site NVIDIA.`,
        officialUrl: 'https://www.nvidia.com/fr-fr/geforce/drivers/',
        updateAvailable: false,
        gpuFamily: null,
      };
    }

    const url = [
      'https://gfwsl.geforce.com/services_toolkit/services/com/nvidia/services/AjaxDriverService.php',
      `?func=DriverManualLookup`,
      `&psid=${family.psid}`,
      `&pfid=${family.pfid}`,
      `&osID=135`,
      `&languageCode=1036`,
      `&beta=0&isWHQL=1&dltype=-1&dch=1&upCRD=0&sort1=0&numberOfResults=1`,
    ].join('');

    return new Promise((resolve) => {
      const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, timeout: 8000 }, (res) => {
        let data = '';
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const dlInfo = json?.IDS?.[0]?.downloadInfo;
            if (!dlInfo || !dlInfo.Version) {
              resolve({ success: false, status: 'check_failed', error: 'Réponse NVIDIA vide ou format inattendu.', gpuFamily: family.label });
              return;
            }

            const latestVersion = String(dlInfo.Version);
            const releaseDate = dlInfo.ReleaseDateTime ? dlInfo.ReleaseDateTime.replace(/%20/g, ' ') : '';
            const downloadUrl = String(dlInfo.DownloadURL || '');
            const detailsUrl = String(dlInfo.DetailsURL || '');

            // Validate download domain server-side — do not trust renderer for URL
            const ALLOWED_NVIDIA_DOMAINS = [
              'fr.download.nvidia.com',
              'us.download.nvidia.com',
              'download.nvidia.com',
              'international.download.nvidia.com',
            ];
            const urlHost = (() => { try { return new URL(downloadUrl).hostname; } catch { return ''; } })();
            if (downloadUrl && !ALLOWED_NVIDIA_DOMAINS.some((d) => urlHost === d)) {
              logger.warn(`[GPU] URL download refusée (domaine non autorisé) : ${urlHost}`);
              resolve({ success: false, status: 'check_failed', error: `Domaine non autorisé : ${urlHost}`, gpuFamily: family.label });
              return;
            }

            const installedNum = parseFloat(installedDisplayVersion) || 0;
            const latestNum = parseFloat(latestVersion) || 0;
            // ⚠️  A version installed > latest WHQL does NOT mean "up to date".
            // It could be a Game Ready Driver (GRD), insider/beta, OEM, or studio branch
            // that is newer than the WHQL security update queried.
            // We report the factual comparison and let the user decide.
            let status: string;
            if (installedNum === 0) {
              status = 'version_unknown';
            } else if (latestNum > installedNum) {
              status = 'update_available';
            } else if (installedNum > latestNum) {
              // Installed is ahead of the WHQL catalog — could be GRD, beta, or studio branch.
              // Do NOT claim 'up_to_date' without qualification.
              status = 'version_ahead_of_catalog';
            } else {
              status = 'up_to_date'; // exact match
            }
            const updateAvailable = status === 'update_available';

            resolve({
              success: true,
              status: installedNum === 0 ? 'version_unknown' : (updateAvailable ? 'update_available' : 'up_to_date'),
              installedVersion: installedDisplayVersion || null,
              latestVersion,
              releaseDate,
              downloadUrl,
              detailsUrl,
              updateAvailable,
              gpuFamily: family.label,
              driverName: dlInfo.Name ? decodeURIComponent(dlInfo.Name) : `Pilote ${family.label} Game Ready WHQL`,
            });
          } catch (err: any) {
            resolve({ success: false, status: 'check_failed', error: err.message, gpuFamily: family.label });
          }
        });
      });
      req.on('timeout', () => { req.destroy(); resolve({ success: false, status: 'timeout', error: 'Délai d\'attente dépassé vers les serveurs NVIDIA.' }); });
      req.on('error', (err) => resolve({ success: false, status: 'network_error', error: err.message }));
    });
  }

  ipcMain.handle('perf:check-gpu-driver-update', async (_, gpuInfo: any) => {
    // gpuInfo comes from the renderer — treat as untrusted. Resolve everything server-side.
    const gpuName = String(gpuInfo?.name || '').trim();
    const mfg = String(gpuInfo?.manufacturer || '').toLowerCase();
    const isVirtual = Boolean(gpuInfo?.isVirtual || /virtual|basic display|meta quest|remotefx/i.test(gpuName));
    const isNotebook = /laptop|notebook|mobile|max-q/i.test(gpuName);
    const driverVersionDisplay = String(gpuInfo?.driverVersionDisplay || '');

    if (isVirtual) {
      return { success: true, status: 'virtual_adapter', message: 'Adaptateur virtuel — aucun pilote constructeur requis.', updateAvailable: false };
    }

    const isNvidia = mfg === 'nvidia' || /geforce|nvidia|rtx|gtx|quadro/i.test(gpuName);
    if (isNvidia) {
      return await checkNvidiaDriverUpdateOnline(gpuName, driverVersionDisplay, isNotebook);
    }

    if (mfg === 'amd' || /radeon|amd/i.test(gpuName)) {
      return {
        success: true, status: 'check_manual',
        message: 'Vérification automatique non disponible pour les GPU AMD (aucune API publique). Utilisez AMD Software: Adrenalin Edition.',
        officialUrl: 'https://www.amd.com/fr/support', updateAvailable: false,
      };
    }

    if (mfg === 'intel' || /intel uhd|intel iris|arc a\d+/i.test(gpuName)) {
      return {
        success: true, status: 'check_manual',
        message: 'Vérification recommandée via l\'Assistant Pilotes et Support Intel (DSA).',
        officialUrl: 'https://www.intel.fr/content/www/fr/fr/download-center/home.html', updateAvailable: false,
      };
    }

    return {
      success: true, status: 'unavailable',
      message: `Constructeur non identifié pour « ${gpuName} » — vérification automatique indisponible.`,
      updateAvailable: false,
    };
  });

  let currentGpuDownloadReq: any = null;

  ipcMain.handle('perf:download-gpu-driver', async (event, opts: { downloadUrl: string; version: string }) => {
    const downloadUrl = String(opts?.downloadUrl || '').trim();
    if (!downloadUrl.startsWith('https://fr.download.nvidia.com/') &&
        !downloadUrl.startsWith('https://us.download.nvidia.com/') &&
        !downloadUrl.startsWith('https://download.nvidia.com/')) {
      return { success: false, error: 'URL de téléchargement non autorisée (seuls les serveurs officiels download.nvidia.com sont acceptés).' };
    }

    const tempDir = app.getPath('temp');
    const fileName = `nvidia-driver-${opts.version || 'latest'}.exe`;
    const targetPath = path.join(tempDir, fileName);

    return new Promise((resolve) => {
      const fileStream = fs.createWriteStream(targetPath);
      let downloadedBytes = 0;
      let totalBytes = 0;

      currentGpuDownloadReq = https.get(downloadUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        if (res.statusCode !== 200) {
          fileStream.close();
          try { fs.unlinkSync(targetPath); } catch {}
          resolve({ success: false, error: `Erreur serveur NVIDIA : code ${res.statusCode}` });
          return;
        }

        totalBytes = parseInt(res.headers['content-length'] || '0', 10);

        res.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          fileStream.write(chunk);
          const percent = totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0;
          event.sender.send('perf:gpu-download-progress', {
            downloadedBytes,
            totalBytes,
            percent,
            downloadedMB: (downloadedBytes / (1024 * 1024)).toFixed(1),
            totalMB: (totalBytes / (1024 * 1024)).toFixed(1),
          });
        });

        res.on('end', () => {
          fileStream.end();
          currentGpuDownloadReq = null;
          logger.info(`[GPU] Pilote NVIDIA téléchargé avec succès : ${targetPath} (${downloadedBytes} octets)`);
          resolve({
            success: true,
            filePath: targetPath,
            fileSize: downloadedBytes,
          });
        });

        res.on('error', (err) => {
          fileStream.close();
          try { fs.unlinkSync(targetPath); } catch {}
          currentGpuDownloadReq = null;
          resolve({ success: false, error: err.message });
        });
      });

      currentGpuDownloadReq.on('error', (err: any) => {
        fileStream.close();
        try { fs.unlinkSync(targetPath); } catch {}
        currentGpuDownloadReq = null;
        resolve({ success: false, error: err.message });
      });
    });
  });

  ipcMain.handle('perf:launch-gpu-driver-installer', async (_, opts: { filePath: string }) => {
    const filePath = String(opts?.filePath || '').trim();
    const tempDir = app.getPath('temp');
    if (!filePath.startsWith(tempDir) || !fs.existsSync(filePath)) {
      return { success: false, error: 'Fichier d\'installation introuvable ou hors répertoire temporaire autorisé.' };
    }

    try {
      logger.info(`[GPU] Lancement avec consentement de l'installateur : ${filePath}`);
      child_process.spawn(filePath, [], { detached: true, stdio: 'ignore' });
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // ── Scan Installed Game Libraries (Steam, Epic, EA, Ubisoft, GOG, Battle.net, Riot, Rockstar, Xbox/MS Store, PC) ──
  const runScanLibraries = async () => {
    logger.info('[Gaming] Scan haute performance des jeux installés multi-plateformes...');
    const games: any[] = [];
    const seenPaths = new Set<string>();
    const seenNames = new Set<string>();

    const IGNORED_NAMES = new Set([
      'directx & you must install', 'directxredist', 'directx', 'redist', '_commonredist',
      'gamesave', 'steamvr', 'wallpaper engine', 'wallpaper_engine', 'steamworks shared',
      'launcher', 'social club', 'support', 'crashreport', 'prerequisites', 'epic online services',
      'riot client', 'riot client.old', 'animaze', 'rockstar games launcher', 'ubisoft connect',
      'ubisoft game launcher', 'ea desktop', 'origin', 'battle.net', 'gog galaxy',
    ]);

    const addCandidateGame = (entry: {
      name: string;
      rawName?: string;
      launcher: string;
      appId?: string;
      epicAppName?: string;
      ubisoftId?: string;
      path: string;
      hintExe?: string;
      bannerUrl?: string;
    }) => {
      const cleanName = cleanGameTitle(entry.name || '');
      const lowName = cleanName.toLowerCase().trim();
      if (!lowName || IGNORED_NAMES.has(lowName)) return;
      if (lowName.includes('proton') || lowName.includes('steam linux runtime') || lowName.includes('redistributable')) return;
      if (/(\bgame stub\b|\bcross-gen pack\b|\bgame pass tracker\b|\bdlc\d+\b)/i.test(lowName)) return;
      if (!entry.path || !fs.existsSync(entry.path)) return;
      const normPath = path.resolve(entry.path).toLowerCase();
      if (seenPaths.has(normPath) || seenNames.has(lowName)) return;

      seenPaths.add(normPath);
      seenNames.add(lowName);

      const xboxCfg = entry.launcher === 'Xbox' || fs.existsSync(path.join(entry.path, 'Content', 'MicrosoftGame.config'))
        ? parseXboxGameConfig(entry.path)
        : null;
      const finalName = xboxCfg?.displayName ? cleanGameTitle(xboxCfg.displayName) : cleanName;
      const hintExeFinal = xboxCfg?.exeName
        ? (fs.existsSync(path.join(entry.path, 'Content', xboxCfg.exeName))
            ? path.join(entry.path, 'Content', xboxCfg.exeName)
            : xboxCfg.exeName)
        : entry.hintExe;

      const resolvedExe = findBestGameExe(entry.path, finalName, hintExeFinal);
      const exeAliases = collectGameExeAliases(entry.path, resolvedExe);
      games.push({
        name: finalName,
        rawName: entry.rawName || entry.name,
        launcher: entry.launcher,
        appId: entry.appId,
        epicAppName: entry.epicAppName,
        ubisoftId: entry.ubisoftId,
        path: entry.path,
        exePath: resolvedExe || undefined,
        exeName: resolvedExe ? path.basename(resolvedExe) : undefined,
        exeAliases,
        bannerUrl: entry.bannerUrl,
        portraitBannerUrl: (entry as any).portraitBannerUrl,
        localBannerPath: xboxCfg?.bannerImgPath,
        localIconPath: xboxCfg?.iconImgPath,
      });
    };

    // Requête parallèle asynchrone des registres (zéro blocage du thread principal, Uninstall lu une seule fois)
    const [regSteam, regEpic, ea1, ea2, ea3, ea4, ubiInstalls, gogReg, uninstallWow] = await Promise.all([
      queryRegistryAsync('HKCU\\Software\\Valve\\Steam', 'SteamPath'),
      queryRegistryAsync('HKCU\\Software\\Epic Games\\EpicGamesLauncher', 'AppDataPath'),
      queryRegistryAsync('HKLM\\SOFTWARE\\WOW6432Node\\EA Games'),
      queryRegistryAsync('HKLM\\SOFTWARE\\EA Games'),
      queryRegistryAsync('HKLM\\SOFTWARE\\WOW6432Node\\Origin Games'),
      queryRegistryAsync('HKLM\\SOFTWARE\\Origin Games'),
      queryRegistryAsync('HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher\\Installs'),
      queryRegistryAsync('HKLM\\SOFTWARE\\WOW6432Node\\GOG.com\\Games'),
      queryRegistryAsync('HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'),
    ]);
    await new Promise((r) => setImmediate(r));

    // 1. Steam Libraries (libraryfolders.vdf + standard drives)
    const steamFolders = [
      'C:\\Program Files (x86)\\Steam\\steamapps',
      'C:\\Steam\\steamapps',
      'D:\\SteamLibrary\\steamapps',
      'D:\\Steam\\steamapps',
      'E:\\SteamLibrary\\steamapps',
      'E:\\Steam\\steamapps',
      'F:\\SteamLibrary\\steamapps',
      'F:\\Steam\\steamapps',
    ];
    const steamPathMatch = regSteam.match(/SteamPath\s+REG_SZ\s+([^\r\n]+)/i);
    if (steamPathMatch?.[1]) {
      const sa = path.join(steamPathMatch[1].trim().replace(/\//g, '\\'), 'steamapps');
      if (!steamFolders.includes(sa)) steamFolders.push(sa);
    }
    const vdfCandidates = [
      ...steamFolders.map((sa) => path.join(sa, 'libraryfolders.vdf')),
      'C:\\Program Files (x86)\\Steam\\steamapps\\libraryfolders.vdf',
    ];
    for (const vdfPath of vdfCandidates) {
      if (fs.existsSync(vdfPath)) {
        try {
          const vdf = fs.readFileSync(vdfPath, 'utf8');
          for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) {
            const sa = path.join(m[1].replace(/\\\\/g, '\\'), 'steamapps');
            if (!steamFolders.includes(sa)) steamFolders.push(sa);
          }
        } catch {}
      }
    }

    for (const sf of Array.from(new Set(steamFolders))) {
      if (!fs.existsSync(sf)) continue;
      try {
        for (const f of fs.readdirSync(sf)) {
          if (!f.startsWith('appmanifest_') || !f.endsWith('.acf')) continue;
          try {
            const content = fs.readFileSync(path.join(sf, f), 'utf8');
            const appIdMatch = content.match(/"appid"\s+"(\d+)"/);
            const nameMatch = content.match(/"name"\s+"([^"]+)"/);
            const installDirMatch = content.match(/"installdir"\s+"([^"]+)"/);
            if (appIdMatch && nameMatch && !NON_GAME_STEAM_APPIDS.has(appIdMatch[1])) {
              const appId = appIdMatch[1];
              const gameTitle = nameMatch[1];
              if (/redistributable|dedicated server|soundtrack|wallpaper engine|\bsteamvr\b|dev kit|\bsdk\b/i.test(gameTitle)) continue;
              const gamePath = installDirMatch ? path.join(sf, 'common', installDirMatch[1]) : sf;
              if (fs.existsSync(gamePath) && fs.readdirSync(gamePath).length > 0) {
                addCandidateGame({
                  name: nameMatch[1],
                  launcher: 'Steam',
                  appId,
                  path: gamePath,
                  bannerUrl: `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
                });
              }
            }
          } catch {}
        }
      } catch {}
    }

    // 2. Epic Games (v2 com.epicgames.eglv2 JSONL + v1 Manifests .item + LauncherInstalled.dat)
    const epicAppDataM = regEpic.match(/AppDataPath\s+REG_SZ\s+([^\r\n]+)/i);
    for (const v2 of parseEpicV2Installations(epicAppDataM?.[1]?.trim())) {
      addCandidateGame({
        name: v2.name,
        launcher: 'Epic Games',
        epicAppName: v2.epicAppName,
        path: v2.path,
        hintExe: v2.hintExe,
        bannerUrl: v2.bannerUrl,
        ...(v2.portraitBannerUrl ? { portraitBannerUrl: v2.portraitBannerUrl } as any : {}),
      } as any);
    }

    const progData = process.env.ProgramData || 'C:\\ProgramData';
    const epicManifestsDir = path.join(progData, 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests');
    if (fs.existsSync(epicManifestsDir)) {
      try {
        for (const f of fs.readdirSync(epicManifestsDir)) {
          if (!f.endsWith('.item')) continue;
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(epicManifestsDir, f), 'utf8'));
            const dispName = String(meta.DisplayName || '').trim();
            const instLoc = String(meta.InstallLocation || '').trim();
            const appName = String(meta.AppName || '').trim();
            const launchExe = String(meta.LaunchExecutable || '').trim();
            if (!dispName || !instLoc || /^ue_?\d|^unreal\s*engine/i.test(dispName)) continue;
            addCandidateGame({
              name: dispName,
              launcher: 'Epic Games',
              epicAppName: appName || undefined,
              path: instLoc,
              hintExe: launchExe || undefined,
            });
          } catch {}
        }
      } catch {}
    }
    const epicInstalledDat = path.join(progData, 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat');
    if (fs.existsSync(epicInstalledDat)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(epicInstalledDat, 'utf8'));
        for (const inst of parsed?.InstallationList || []) {
          const instLoc = String(inst?.InstallLocation || '').trim();
          const appName = String(inst?.AppName || '').trim();
          if (!instLoc || /^UE_/.test(appName)) continue;
          addCandidateGame({
            name: path.basename(instLoc),
            launcher: 'Epic Games',
            epicAppName: appName || undefined,
            path: instLoc,
          });
        }
      } catch {}
    }

    // 3. Electronic Arts (EA Games / Origin Registry)
    for (const regOut of [ea1, ea2, ea3, ea4]) {
      if (!regOut) continue;
      for (const block of regOut.split(/\r?\n\r?\n/)) {
        const keyHeader = block.split(/\r?\n/)[0] || '';
        const folderName = keyHeader.split('\\').pop()?.trim() || '';
        const dirMatch = block.match(/Install\s*Dir\s+REG_SZ\s+([^\r\n]+)/i) || block.match(/InstallLocation\s+REG_SZ\s+([^\r\n]+)/i);
        const dispMatch = block.match(/DisplayName\s+REG_SZ\s+([^\r\n]+)/i);
        if (dirMatch?.[1]) {
          addCandidateGame({
            name: (dispMatch?.[1] || folderName || '').trim(),
            launcher: 'EA',
            path: dirMatch[1].trim().replace(/\\+$/, ''),
          });
        }
      }
    }

    // 4. Ubisoft Connect (Registry Installs + Uninstall DisplayNames)
    if (ubiInstalls) {
      const ubiNamesById = new Map<string, string>();
      for (const block of uninstallWow.split(/\r?\n\r?\n/)) {
        const idMatch = block.match(/Uplay Install\s+(\d+)/i);
        const dnMatch = block.match(/DisplayName\s+REG_SZ\s+([^\r\n]+)/i);
        if (idMatch && dnMatch) ubiNamesById.set(idMatch[1], dnMatch[1].trim());
      }
      for (const block of ubiInstalls.split(/\r?\n\r?\n/)) {
        const keyMatch = block.match(/Installs\\(\d+)/i);
        const dirMatch = block.match(/InstallDir\s+REG_SZ\s+([^\r\n]+)/i);
        if (keyMatch && dirMatch?.[1]) {
          const instPath = dirMatch[1].trim().replace(/\//g, '\\').replace(/\\+$/, '');
          const ubiId = keyMatch[1];
          addCandidateGame({
            name: ubiNamesById.get(ubiId) || path.basename(instPath),
            launcher: 'Ubisoft',
            ubisoftId: ubiId,
            path: instPath,
          });
        }
      }
    }

    // 5. GOG Galaxy (Registry)
    if (gogReg) {
      for (const block of gogReg.split(/\r?\n\r?\n/)) {
        const nameM = block.match(/gameName\s+REG_SZ\s+([^\r\n]+)/i);
        const pathM = block.match(/path\s+REG_SZ\s+([^\r\n]+)/i);
        const exeM = block.match(/exe\s+REG_SZ\s+([^\r\n]+)/i);
        if (nameM?.[1] && pathM?.[1]) {
          addCandidateGame({
            name: nameM[1].trim(),
            launcher: 'GOG',
            path: pathM[1].trim().replace(/\\+$/, ''),
            hintExe: exeM?.[1]?.trim(),
          });
        }
      }
    }

    // 6. Battle.net & Rockstar Registry (réutilise le bloc uninstallWow déjà lu)
    for (const block of uninstallWow.split(/\r?\n\r?\n/)) {
      const pubM = block.match(/Publisher\s+REG_SZ\s+([^\r\n]+)/i);
      const dispM = block.match(/DisplayName\s+REG_SZ\s+([^\r\n]+)/i);
      const locM = block.match(/InstallLocation\s+REG_SZ\s+([^\r\n]+)/i);
      if (pubM?.[1] && dispM?.[1] && locM?.[1]) {
        const pub = pubM[1].toLowerCase();
        const disp = dispM[1].trim();
        if (pub.includes('blizzard') && !disp.toLowerCase().includes('battle.net')) {
          addCandidateGame({ name: disp, launcher: 'Battle.net', path: locM[1].trim() });
        } else if (pub.includes('rockstar') && !disp.toLowerCase().includes('launcher') && !disp.toLowerCase().includes('social club')) {
          addCandidateGame({ name: disp, launcher: 'Rockstar', path: locM[1].trim() });
        }
      }
    }

    // 7. Riot Games (%ProgramData%\Riot Games\RiotClientInstalls.json + Metadata)
    const riotMetaDir = path.join(progData, 'Riot Games', 'Metadata');
    if (fs.existsSync(riotMetaDir)) {
      try {
        for (const sub of fs.readdirSync(riotMetaDir, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const yamlPath = path.join(riotMetaDir, sub.name, `${sub.name}.product_settings.yaml`);
          if (fs.existsSync(yamlPath)) {
            const yaml = fs.readFileSync(yamlPath, 'utf8');
            const m = yaml.match(/product_install_full_path:\s*"?([^"\r\n]+)"?/i);
            if (m?.[1]) {
              const cleanRiot = sub.name.replace(/\.live$/i, '').toUpperCase() === 'VALORANT' ? 'VALORANT' : cleanGameTitle(sub.name.replace(/\.live$/i, ''));
              addCandidateGame({ name: cleanRiot, launcher: 'Riot Games', path: m[1].trim().replace(/\//g, '\\') });
            }
          }
        }
      } catch {}
    }

    // 8. Xbox (.GamingRoot across drives), Minecraft Launcher & Roblox
    const allDriveLetters = 'CDEFGHIJKLMNOPQRSTUVWXYZ';
    const dynamicFolders: { dir: string; launcher: string }[] = [
      { dir: 'E:\\rockstar game', launcher: 'Rockstar' },
      { dir: 'C:\\Program Files\\Rockstar Games', launcher: 'Rockstar' },
      { dir: 'D:\\Rockstar Games', launcher: 'Rockstar' },
      { dir: 'D:\\jeux crack 2', launcher: 'PC Games' },
      { dir: 'E:\\jeux crack', launcher: 'PC Games' },
      { dir: 'F:\\jeux', launcher: 'PC Games' },
      { dir: 'C:\\Program Files\\Epic Games', launcher: 'Epic Games' },
      { dir: 'D:\\Epic Games', launcher: 'Epic Games' },
      { dir: 'E:\\Epic Games', launcher: 'Epic Games' },
      { dir: 'C:\\Program Files\\EA Games', launcher: 'EA' },
      { dir: 'D:\\EA Games', launcher: 'EA' },
      { dir: 'E:\\EA Games', launcher: 'EA' },
      { dir: 'C:\\Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher\\games', launcher: 'Ubisoft' },
      { dir: 'D:\\Ubisoft Game Launcher\\games', launcher: 'Ubisoft' },
      { dir: 'C:\\Program Files (x86)\\GOG Galaxy\\Games', launcher: 'GOG' },
      { dir: 'C:\\GOG Games', launcher: 'GOG' },
      { dir: 'D:\\GOG Games', launcher: 'GOG' },
      { dir: 'C:\\Riot Games', launcher: 'Riot Games' },
      { dir: 'D:\\Riot Games', launcher: 'Riot Games' },
    ];
    for (let i = 0; i < allDriveLetters.length; i++) {
      const drv = `${allDriveLetters[i]}:`;
      try {
        if (!fs.existsSync(`${drv}\\`)) continue;
        // Détection dynamique des dossiers racines de lanceurs (ex: D:\epic game, E:\ubisoft, E:\rockstar game, F:\xbox)
        try {
          for (const dEnt of fs.readdirSync(`${drv}\\`, { withFileTypes: true })) {
            if (!dEnt.isDirectory()) continue;
            const dLow = dEnt.name.toLowerCase().trim();
            const fullD = path.join(`${drv}\\`, dEnt.name);
            if (/^epic\s*games?$/i.test(dLow)) {
              dynamicFolders.push({ dir: fullD, launcher: 'Epic Games' });
            } else if (/^ubisoft(\s+game\s+launcher)?$/i.test(dLow)) {
              const innerGames = path.join(fullD, 'games');
              dynamicFolders.push({ dir: fs.existsSync(innerGames) ? innerGames : fullD, launcher: 'Ubisoft' });
            } else if (/^rockstar\s*games?$/i.test(dLow)) {
              dynamicFolders.push({ dir: fullD, launcher: 'Rockstar' });
            } else if (/^xbox(\s*games?)?$/i.test(dLow)) {
              dynamicFolders.push({ dir: fullD, launcher: 'Xbox' });
            } else if (/^(ea|origin)\s*games$/i.test(dLow)) {
              dynamicFolders.push({ dir: fullD, launcher: 'EA' });
            } else if (/^gog\s*games$/i.test(dLow)) {
              dynamicFolders.push({ dir: fullD, launcher: 'GOG' });
            } else if (/^riot\s*games$/i.test(dLow)) {
              dynamicFolders.push({ dir: fullD, launcher: 'Riot Games' });
            }
          }
        } catch {}

        const xb = path.join(`${drv}\\`, 'XboxGames');
        if (fs.existsSync(xb)) dynamicFolders.push({ dir: xb, launcher: 'Xbox' });
        const gr = path.join(`${drv}\\`, '.GamingRoot');
        if (fs.existsSync(gr)) {
          const parsedRoot = parseGamingRootFolder(fs.readFileSync(gr));
          if (parsedRoot) {
            const p = path.join(`${drv}\\`, parsedRoot);
            if (fs.existsSync(p)) dynamicFolders.push({ dir: p, launcher: 'Xbox' });
          }
        }
      } catch {}
    }

    const seenDynDirs = new Set<string>();
    for (const item of dynamicFolders) {
      const normDir = path.resolve(item.dir).toLowerCase();
      if (seenDynDirs.has(normDir) || !fs.existsSync(item.dir)) continue;
      seenDynDirs.add(normDir);
      await new Promise((r) => setImmediate(r));
      try {
        for (const s of fs.readdirSync(item.dir, { withFileTypes: true })) {
          if (!s.isDirectory()) continue;
          const rawName = s.name;
          const fullPath = path.join(item.dir, rawName);
          try {
            if (fs.readdirSync(fullPath).length === 0) continue;
          } catch {
            continue;
          }
          addCandidateGame({
            name: rawName,
            rawName,
            launcher: item.launcher,
            path: fullPath,
          });
        }
      } catch {}
    }

    // Minecraft Launcher (standard Xbox / Windows install locations)
    const mcCandidates = [
      'C:\\XboxGames\\Minecraft Launcher\\Content\\Minecraft.exe',
      'C:\\Program Files (x86)\\Minecraft Launcher\\MinecraftLauncher.exe',
      'C:\\Program Files\\Minecraft Launcher\\MinecraftLauncher.exe',
    ];
    for (const mcExe of mcCandidates) {
      if (fs.existsSync(mcExe)) {
        addCandidateGame({
          name: 'Minecraft Launcher',
          launcher: 'Xbox',
          path: path.dirname(mcExe),
          hintExe: mcExe,
        });
        break;
      }
    }

    // Roblox Player (%LOCALAPPDATA%\Roblox\Versions)
    const robloxVersions = path.join(process.env.LOCALAPPDATA || '', 'Roblox', 'Versions');
    if (fs.existsSync(robloxVersions)) {
      try {
        for (const vDir of fs.readdirSync(robloxVersions, { withFileTypes: true })) {
          if (!vDir.isDirectory()) continue;
          const rbExe = path.join(robloxVersions, vDir.name, 'RobloxPlayerBeta.exe');
          if (fs.existsSync(rbExe)) {
            addCandidateGame({
              name: 'Roblox',
              launcher: 'PC Games',
              path: path.dirname(rbExe),
              hintExe: rbExe,
            });
            break;
          }
        }
      } catch {}
    }

    logger.info(`[Gaming] Détection terminée : ${games.length} jeux réels trouvés.`);

    // 9. Enrichissement jaquettes + icônes .exe natives + visuels locaux Xbox/PC en lots bornés
    const enriched: any[] = [];
    const batchSize = 6;
    for (let i = 0; i < games.length; i += batchSize) {
      const slice = games.slice(i, i + batchSize);
      const batchRes = await Promise.all(
        slice.map(async (g) => {
          const [onlineBanner, exeIcon] = await Promise.all([
            g.bannerUrl ? Promise.resolve(g.bannerUrl) : resolveGameBanner(g.name).catch(() => null),
            extractExeIconDataUrl(g.exePath).catch(() => null),
          ]);
          const localBanner = !onlineBanner && g.localBannerPath
            ? localImageToDataUrl(g.localBannerPath, 460)
            : null;
          const localIcon = !exeIcon && g.localIconPath
            ? localImageToDataUrl(g.localIconPath, 128)
            : null;
          return {
            ...g,
            bannerUrl: onlineBanner || g.bannerUrl || localBanner || undefined,
            portraitBannerUrl: g.portraitBannerUrl || undefined,
            iconUrl: exeIcon || localIcon || undefined,
          };
        })
      );
      enriched.push(...batchRes);
    }

    cachedLibraryGames = enriched;
    return { success: true, games: enriched };
  };

  const scanLibraries = async () => {
    if (scanInFlight) return scanInFlight;
    scanInFlight = runScanLibraries().finally(() => {
      scanInFlight = null;
    });
    return scanInFlight;
  };
  sharedScanLibrariesFn = scanLibraries;

  ipcMain.handle('gaming:scan-libraries', scanLibraries);
  ipcMain.handle('gaming:scan-installed', scanLibraries);

  ipcMain.handle('gaming:get-running-games', async () => {
    try {
      if (cachedLibraryGames.length === 0) await scanLibraries();
      const procs = await queryRunningProcessesForGames();
      const running = matchRunningProcessesToLibrary(procs, cachedLibraryGames);
      return { success: true, runningGames: running };
    } catch (e: any) {
      return { success: false, runningGames: [], error: e?.message };
    }
  });

  ipcMain.handle('gaming:stop-game', async (_evt, game: any) => {
    try {
      if (!game) return { success: false, error: 'Jeu invalide.' };
      const targetName = String(game.gameName || game.name || '').trim();
      const procs = await queryRunningProcessesForGames();
      const matched = matchRunningProcessesToLibrary(procs, cachedLibraryGames.length > 0 ? cachedLibraryGames : [game]);
      const targets = matched.filter((m) =>
        (game.pid && m.pid === game.pid) ||
        (targetName && m.gameName.toLowerCase() === targetName.toLowerCase())
      );

      if (targets.length === 0 && game.pid && game.pid > 4) {
        targets.push({ gameName: targetName || 'Jeu', launcher: game.launcher || 'PC', pid: Number(game.pid), processName: '' });
      }
      if (targets.length === 0) {
        return { success: false, error: 'Aucun processus actif trouvé pour ce jeu.' };
      }

      const pidList = targets.map((t) => t.pid).filter((pid) => Number.isInteger(pid) && pid > 4);
      if (pidList.length === 0) {
        return { success: false, error: 'PID invalide.' };
      }
      await runPowerShell(`Stop-Process -Id @(${pidList.join(',')}) -Force -ErrorAction SilentlyContinue`, { timeout: 4000 });

      if (currentGamePID && pidList.includes(currentGamePID)) {
        await restoreSessionBoostExtras();
        await gamingManager.restorePreviousState();
        currentGameIdentity = null;
        currentGameName = null;
        currentGamePID = null;
        gamingModeActive = false;
        gamingSessionState = 'none';
        sessionStartTime = 0;
        win.webContents.send('gaming:game-stopped', { gameName: targetName });
        win.webContents.send('gaming-event', { type: 'mode-changed', state: 'finished', active: false, game: null });
      }

      const postProcs = await queryRunningProcessesForGames();
      const postRunning = matchRunningProcessesToLibrary(postProcs, cachedLibraryGames);
      lastRunningGameNames = postRunning.map((r) => r.gameName);
      win.webContents.send('gaming:running-games-changed', postRunning);

      return { success: true, stoppedPids: pidList, message: `${targetName || 'Le jeu'} a été arrêté.` };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Impossible d’arrêter le jeu.' };
    }
  });

  // ── Persistent Gaming Settings (in-memory + profile synced) ──────────────────
  ipcMain.handle('gaming:get-settings', () => ({ success: true, settings: gamingSettings }));

  gamingManager.registerCleanupHook(async () => {
    await restoreSessionBoostExtras();
  });

  ipcMain.handle('gaming:set-mode', async (_evt, payload: { enabled: boolean; profile?: string }) => {
    const { enabled, profile } = payload;
    gamingModeActive = Boolean(enabled);
    logger.info(`[Gaming] Mode set via UI: ${gamingModeActive ? 'ON' : 'OFF'}, profile=${profile || 'none'}`);
    if (gamingModeActive) {
      boostOrigin = 'manual';
      suppressedAutoGameNames.clear();
      sessionStartTime = Date.now();
      let targetPid = currentGamePID;
      let targetName = currentGameName;
      if (!targetPid || !targetName) {
        try {
          if (cachedLibraryGames.length === 0) await scanLibraries();
          const procs = await queryRunningProcessesForGames();
          const running = matchRunningProcessesToLibrary(procs, cachedLibraryGames);
          if (running.length > 0) {
            targetPid = running[0].pid;
            targetName = running[0].gameName;
            currentGamePID = targetPid;
            currentGameName = targetName;
            // En contrôle manuel pur (!autoDetectEnabled), ne jamais laisser le watchdog auto couper le Boost
            currentGameIdentity = autoDetectEnabled
              ? { pid: running[0].pid, name: running[0].processName, startTime: running[0].startTime }
              : null;
            gamingSessionState = 'active';
          }
        } catch {}
      }
      if (targetPid && targetName) {
        try {
          const prof = gameProfiles[targetName];
          await gamingManager.enableGamingOptimizations(targetPid, targetName, {
            priority: prof?.priority,
            applyPowerPlan: prof ? prof.powerPlan === 'performance' : true,
            startPresentMon: Boolean(gamingSettings.hudEnabled || gamingSettings.autoHudOnGame || sharedOverlayControls?.isOpen()),
          });
          const extras = await applySessionBoostExtras(targetName);
          notificationManager.emit({
            category: 'system',
            severity: 'info',
            tone: 'success',
            title: 'Boost instantané activé',
            message: `${targetName} priorisé${extras.length ? ` (${extras.join(', ')})` : ' (CPU + mode performances)'}.`,
            dedupKey: `boost-ui-on-${targetPid}`,
            actionTarget: { tab: 'gaming' },
          });
        } catch (e: any) {
          logger.warn('[Gaming] Optimisations non appliquées:', e.message);
        }
      } else {
        const extras = await applySessionBoostExtras(null);
        notificationManager.emit({
          category: 'system',
          severity: 'info',
          tone: 'success',
          title: 'Boost instantané activé',
          message: extras.length > 0
            ? `Mode boost armé (${extras.join(', ')}).`
            : autoDetectEnabled
            ? 'Mode boost actif — votre prochain jeu lancé sera optimisé automatiquement.'
            : 'Mode boost manuel activé.',
          dedupKey: 'boost-ui-on',
          actionTarget: { tab: 'gaming' },
        });
      }
    } else {
      if (currentGameName) {
        suppressedAutoGameNames.add(currentGameName.toLowerCase());
      }
      for (const name of lastRunningGameNames) {
        suppressedAutoGameNames.add(name.toLowerCase());
      }
      boostOrigin = 'none';
      currentGameIdentity = null;
      currentGamePID = null;
      currentGameName = null;
      gamingSessionState = 'none';
      missedTargetPolls = 0;

      await restoreSessionBoostExtras();
      const restoreRes = await gamingManager.restorePreviousState();
      sessionStartTime = 0;
      notificationManager.emit({
        category: 'system',
        severity: 'info',
        title: 'Boost instantané désactivé',
        message: 'Vos paramètres système d’origine ont été rétablis.',
        dedupKey: 'boost-ui-off',
        actionTarget: { tab: 'gaming' },
      });
      if (restoreRes.restored) {
        logger.info('[Gaming] Paramètres système restaurés après désactivation.');
      }
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send('gaming-event', {
        type: 'mode-changed',
        active: gamingModeActive,
        game: currentGameName,
      });
    }
    return { success: true, active: gamingModeActive, currentGame: currentGameName };
  });

  ipcMain.handle('gaming:set-setting', (_evt, payload: { key: string; value: boolean | number }) => {
    const { key, value } = payload;
    if (key in gamingSettings) {
      (gamingSettings as any)[key] = value;
      if (key === 'autoDetect') {
        const enabled = Boolean(value);
        autoDetectEnabled = enabled;
        if (!enabled) {
          currentGameIdentity = null;
          missedTargetPolls = 0;
          if (boostOrigin === 'auto') {
            boostOrigin = gamingModeActive ? 'manual' : 'none';
          }
        } else {
          suppressedAutoGameNames.clear();
        }
        try { savePreferences({ gamingAutoDetect: enabled }); } catch {}
      } else if (key === 'autoSuspendBrowsers') {
        try { savePreferences({ gamingAutoSuspendBrowsers: Boolean(value) }); } catch {}
      } else if (key === 'autoHudOnGame') {
        try { savePreferences({ gamingAutoHud: Boolean(value) }); } catch {}
      } else if (key === 'autoFreeRam') {
        try { savePreferences({ gamingAutoFreeRam: Boolean(value) }); } catch {}
      } else if (key === 'ramIntervalSec' && typeof value === 'number') {
        try { savePreferences({ gamingAutoRamIntervalSec: Math.max(30, value) }); } catch {}
      }
      logger.info(`[Gaming] Setting ${key}=${value}`);
    }
    return { success: true, settings: gamingSettings };
  });

  ipcMain.handle('gaming:set-all-automations', (_evt, enabled: boolean) => {
    const flag = Boolean(enabled);
    autoDetectEnabled = flag;
    gamingSettings.autoDetect = flag;
    gamingSettings.autoSuspendBrowsers = flag;
    gamingSettings.autoHudOnGame = flag;
    gamingSettings.autoFreeRam = flag;
    if (!flag) {
      currentGameIdentity = null;
      missedTargetPolls = 0;
      if (boostOrigin === 'auto') {
        boostOrigin = gamingModeActive ? 'manual' : 'none';
      }
    } else {
      suppressedAutoGameNames.clear();
    }
    try {
      savePreferences({
        gamingAutoDetect: flag,
        gamingAutoSuspendBrowsers: flag,
        gamingAutoHud: flag,
        gamingAutoFreeRam: flag,
      });
    } catch {}
    logger.info(`[Gaming] All session automations set to: ${flag ? 'ON' : 'OFF'}`);
    return { success: true, settings: gamingSettings };
  });

    ipcMain.handle('gaming:apply-game-profile', async (_evt, payload: { game: string; priority?: string; powerPlan?: string; suspendBrowsers?: boolean }) => {
    const { game, priority, powerPlan, suspendBrowsers } = payload;
    if (!game) return { success: false, error: 'Nom de jeu manquant.' };
    const existing = gameProfiles[game] || { priority: 'AboveNormal', powerPlan: 'default', suspendBrowsers: false };
    const updated: GameProfile = {
      ...existing,
      priority:        (['Normal','AboveNormal','High'].includes(priority ?? '') ? priority : existing.priority) as GameProfile['priority'],
      powerPlan:       powerPlan === 'performance' ? 'performance' : (powerPlan === 'default' ? 'default' : existing.powerPlan),
      suspendBrowsers: suspendBrowsers !== undefined ? Boolean(suspendBrowsers) : existing.suspendBrowsers,
      savedAt:         Date.now(),
    };
    gameProfiles[game] = updated;
    persistGameProfiles();
    // Appliquer immédiatement si le jeu est actif
    const status = gamingManager.getStatus();
    const applied: string[] = [];
    const notApplied: string[] = [];
    if (status.isGamingActive && status.activeGamePid && status.activeGameName === game) {
      // Priorité CPU du processus de jeu
      try {
        await runPowerShell(`(Get-Process -Id ${status.activeGamePid} -ErrorAction SilentlyContinue).PriorityClass = [System.Diagnostics.ProcessPriorityClass]::${updated.priority}`, { timeout: 2000 });
        applied.push('priorité CPU');
      } catch { notApplied.push('priorité CPU'); }
      // Plan d'alimentation : sauvegarder le GUID actuel avant de changer
      if (updated.powerPlan === 'performance') {
        try {
          const currentGuid = await gamingManager.getActivePowerPlanGuid();
          const HIGH_PERF_GUID = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';
          // Mémoriser dans gamingManager si pas encore fait par enableGamingOptimizations
          // gamingManager.getStatus() expose previousPowerPlanGuid via la session active.
          // On ne réécrit pas le GUID précédent s'il est déjà sauvegardé.
          await runPowerShell(`powercfg /setactive ${HIGH_PERF_GUID}`, { timeout: 3000 });
          applied.push('plan alimentation');
        } catch { notApplied.push('plan alimentation'); }
      } else if (updated.powerPlan === 'default') {
        // Restaurer le plan précédent si on repasse en équilibré
        const prevGuid = status.previousPowerPlanGuid;
        if (prevGuid) {
          try {
            await runPowerShell(`powercfg /setactive ${prevGuid}`, { timeout: 3000 });
            applied.push('plan alimentation restauré');
          } catch { notApplied.push('restauration plan alimentation'); }
        }
      }
    }
    const note = notApplied.length > 0 ? ` — non appliqué: [${notApplied.join(', ')}]` : '';
    logger.info(`[Gaming] Profil enregistré pour "${game}" — appliqué: [${applied.join(', ') || 'sera appliqué au prochain lancement'}]${note}`);
    return { success: true, profile: updated, appliedImmediately: applied, notApplied: notApplied.length > 0 ? notApplied : undefined };
  });

  // ── Safe Browser Priority Reduction & Restoration with Process Identity (StartTime) ─
  ipcMain.handle('gaming:suspend-browsers', async (_evt, suspend: boolean) => {
    return await suspendBrowsersInternal(suspend);
  });

  ipcMain.handle('gaming:launch-game', async (_evt, game: any) => {
    try {
      if (!game) return { success: false, error: 'Données de jeu invalides.' };

      // 1. Protocoles officiels (Steam, Epic Games, Ubisoft)
      if (game.launcher === 'Steam' && game.appId) {
        logger.info(`[Gaming] Lancement Steam: steam://rungameid/${game.appId}`);
        await shell.openExternal(`steam://rungameid/${game.appId}`);
        return { success: true, message: `Lancement de ${game.name} via Steam...` };
      }
      if (game.launcher === 'Epic Games' && game.epicAppName) {
        logger.info(`[Gaming] Lancement Epic: com.epicgames.launcher://apps/${game.epicAppName}?action=launch&silent=true`);
        await shell.openExternal(`com.epicgames.launcher://apps/${game.epicAppName}?action=launch&silent=true`);
        return { success: true, message: `Lancement de ${game.name} via Epic Games...` };
      }
      if (game.launcher === 'Ubisoft' && game.ubisoftId) {
        logger.info(`[Gaming] Lancement Ubisoft: uplay://launch/${game.ubisoftId}/0`);
        await shell.openExternal(`uplay://launch/${game.ubisoftId}/0`);
        return { success: true, message: `Lancement de ${game.name} via Ubisoft Connect...` };
      }

      // 2. Exécutable résolu ou chemin direct
      if (game.exePath && fs.existsSync(game.exePath)) {
        logger.info(`[Gaming] Lancement de l'exécutable : ${game.exePath}`);
        child_process.spawn(game.exePath, [], { detached: true, stdio: 'ignore', cwd: path.dirname(game.exePath) }).unref();
        return { success: true, message: `Lancement de ${game.name}...` };
      }
      if (game.path && fs.existsSync(game.path)) {
        const bestExe = findBestGameExe(game.path, game.name || '');
        if (bestExe) {
          logger.info(`[Gaming] Lancement de l'exécutable : ${bestExe}`);
          child_process.spawn(bestExe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(bestExe) }).unref();
          return { success: true, message: `Lancement de ${game.name}...` };
        }
        await shell.openPath(game.path);
        return { success: true, message: `Dossier de ${game.name} ouvert.` };
      }

      return { success: false, error: 'Exécutable ou répertoire du jeu introuvable.' };
    } catch (e: any) {
      logger.warn(`[Gaming] Erreur lancement jeu: ${e.message}`);
      return { success: false, error: e.message };
    }
  });

  // ── Uninstall Game directly ───────────────────────────────────────────────
  ipcMain.handle('gaming:uninstall-game', async (_evt, game: any) => {
    try {
      if (!game) return { success: false, error: 'Données de jeu invalides.' };

      // 1. Steam protocol
      if (game.launcher === 'Steam' && game.appId) {
        logger.info(`[Gaming] Désinstallation Steam: steam://uninstall/${game.appId}`);
        await shell.openExternal(`steam://uninstall/${game.appId}`);
        return { success: true, message: `Désinstallation Steam lancée pour ${game.name}.` };
      }

      // 2. Look for uninstaller in directory
      if (game.path && fs.existsSync(game.path)) {
        const stat = fs.statSync(game.path);
        const searchDir = stat.isDirectory() ? game.path : path.dirname(game.path);
        const files = fs.readdirSync(searchDir);
        const uninstaller = files.find(f => f.toLowerCase().includes('unins') && f.toLowerCase().endsWith('.exe'));

        if (uninstaller) {
          const uninstPath = path.join(searchDir, uninstaller);
          logger.info(`[Gaming] Lancement désinstalleur : ${uninstPath}`);
          child_process.spawn(uninstPath, [], { detached: true, stdio: 'ignore', cwd: searchDir }).unref();
          return { success: true, message: `Désinstalleur officiel lancé pour ${game.name}.` };
        }
      }

      // 3. Fallback: Open Windows Programs & Features
      child_process.spawn('control.exe', ['appwiz.cpl'], { detached: true, stdio: 'ignore' }).unref();
      return { success: true, message: `Gestionnaire des applications Windows ouvert pour désinstaller ${game.name}.` };
    } catch (e: any) {
      logger.warn(`[Gaming] Erreur désinstallation: ${e.message}`);
      return { success: false, error: e.message };
    }
  });
}

// In-memory cache for game banners
const bannerCache = new Map<string, string>();

function cleanGameTitle(rawName: string): string {
  let title = rawName
    .replace(/[._]/g, ' ')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\b(v\d+(\.\d+)*[a-z]?|Build\s*\d+|Deluxe(\s*Edition)?|Complete(\s*Edition)?|Incl(\.\s*ALL)?\s*DLC|ALL\s*DLC|P2P|Legacy|Relaunched)\b/gi, '')
    .replace(/\b\d+(\s+\d+)+[a-z0-9\-]*$/i, '')
    .replace(/[-–—]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return title || rawName;
}

async function resolveGameBanner(gameName: string): Promise<string | null> {
  const clean = cleanGameTitle(gameName || '').trim();
  if (!clean || clean.length < 2) return null;
  if (bannerCache.has(clean)) return bannerCache.get(clean)!;

  const lower = clean.toLowerCase();
  const FALLBACKS: Record<string, string> = {
    'fortnite': 'https://cdn2.unrealengine.com/fortnite-chapter-5-keyart-3840x2160-b6d7c462e8e8.jpg',
    'roblox': 'https://images.rbxcdn.com/f04c6a457ee458fef56f2f9f170f3f22.jpg',
    'minecraft': 'https://launchercontent.mojang.com/header.png',
    'minecraft launcher': 'https://launchercontent.mojang.com/header.png',
    'surviving mars': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/464920/header.jpg',
    'forza horizon 5': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/1551360/header.jpg',
    'forza horizon 4': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/1293830/header.jpg',
    'gta v': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/271590/header.jpg',
    'grand theft auto v': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/271590/header.jpg',
    'red dead redemption 2': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/1174180/header.jpg',
    'cyberpunk 2077': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/1091500/header.jpg',
    'valorant': 'https://images.contentstack.io/v3/assets/blt370612131b6e0ebc/blta70a7b7a2d4806a6/5e73ef5e6563e46c8e312f27/VALORANT_Jett_Red.jpg',
    'rocket league': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/252950/header.jpg',
    'apex legends': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/1172470/header.jpg',
    'overwatch': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/2357570/header.jpg',
    'call of duty': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/1938090/header.jpg',
    'ea sports fc': 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/2669320/header.jpg',
  };

  for (const [k, url] of Object.entries(FALLBACKS)) {
    if (lower.includes(k)) {
      bannerCache.set(clean, url);
      return url;
    }
  }

  const fetchJsonUrl = (url: string) =>
    new Promise<string>((resolve) => {
      const req = https.get(
        url,
        {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VanguardCore/1.0' },
          timeout: 3000,
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve(body));
        }
      );
      req.on('error', () => resolve(''));
      req.on('timeout', () => { req.destroy(); resolve(''); });
    });

  // 1. Steam Store Search API (plus fiable que SearchApps)
  try {
    const storeBody = await fetchJsonUrl(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(clean)}&l=english&cc=US`);
    if (storeBody) {
      const parsed = JSON.parse(storeBody);
      const firstId = parsed?.items?.[0]?.id;
      if (firstId) {
        const bannerUrl = `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${firstId}/header.jpg`;
        bannerCache.set(clean, bannerUrl);
        return bannerUrl;
      }
    }
  } catch {}

  // 2. Fallback Steam Community SearchApps
  try {
    const data = await fetchJsonUrl(`https://steamcommunity.com/actions/SearchApps/${encodeURIComponent(clean)}`);
    if (data) {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].appid) {
        const bannerUrl = `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${parsed[0].appid}/header.jpg`;
        bannerCache.set(clean, bannerUrl);
        return bannerUrl;
      }
    }
  } catch {}

  return null;
}

// Gaming Session States: 'none' | 'proposed' | 'active' | 'background' | 'finished'
let gamingSessionState: 'none' | 'proposed' | 'active' | 'background' | 'finished' = 'none';

/**
 * Synchronized Library Auto-Boost Loop:
 * Detects games from the synchronized library when they start/exit,
 * automatically engages reversible CPU & performance boost, and emits clean notifications.
 */
export function startGameDetection(
  win: BrowserWindow,
  _getOverlay: () => BrowserWindow | null,
  _setOverlay: (w: BrowserWindow | null) => void,
  overlayControls?: OverlayControls
) {
  if (overlayControls) sharedOverlayControls = overlayControls;
  if (gameDetectionInterval) clearInterval(gameDetectionInterval);
  let lazyLibraryWarmed = false;
  let pollCounter = 0;

  gameDetectionInterval = setInterval(async () => {
    try {
      pollCounter += 1;
      // Pré-chauffe complète multi-lanceurs dès le démarrage (EGLv2/Xbox/Steam/Ubisoft/EA...)
      if (!lazyLibraryWarmed && cachedLibraryGames.length === 0 && sharedScanLibrariesFn) {
        lazyLibraryWarmed = true;
        try {
          await sharedScanLibrariesFn();
        } catch {}
      }

      if (!autoDetectEnabled && currentGameIdentity === null && cachedLibraryGames.length === 0) {
        setUpdaterGameActive(false);
        return;
      }

      // Utiliser tasklist.exe asynchrone natif par défaut pour éviter de lancer PowerShell toutes les 4s à vide ;
      // PowerShell complet n'est interrogé qu'en session active toutes les ~20s pour valider StartTime/Path.
      const useFastNative = !(gamingModeActive && (pollCounter % 5 === 0));
      const procs = await queryRunningProcessesForGames(useFastNative);
      // Ne jamais conclure qu'un jeu est fermé si l'interrogation processus a échoué/expiré
      if (!procs || procs.length === 0) return;

      const targetPid = currentGameIdentity?.pid || 0;
      const targetName = currentGameIdentity?.name || '';
      const targetStartTime = currentGameIdentity?.startTime || '';

      const pidInSnapshot = targetPid > 0 && procs.some((p) =>
        p.pid === targetPid &&
        (!targetName || p.name.toLowerCase().replace(/\.exe$/, '') === targetName.toLowerCase().replace(/\.exe$/, '')) &&
        (!targetStartTime || !p.startTime || p.startTime === targetStartTime)
      );

      // Matching contre les jeux de la bibliothèque synchronisée
      const runningMatches = matchRunningProcessesToLibrary(procs, cachedLibraryGames);
      const nextNames = runningMatches.map((r) => r.gameName);
      if (JSON.stringify(nextNames) !== JSON.stringify(lastRunningGameNames)) {
        lastRunningGameNames = nextNames;
        if (win && !win.isDestroyed()) {
          win.webContents.send('gaming:running-games-changed', runningMatches);
        }
      }

      // Informer l'updater si un jeu est actuellement actif (met les mises à jour automatiques en pause)
      const isAnyGameLive = runningMatches.length > 0 || currentGameIdentity !== null || gamingModeActive;
      setUpdaterGameActive(isAnyGameLive);

      // Libérer les jeux marqués "arrêtés manuellement" uniquement lorsqu'ils ne tournent plus du tout
      const activeLowerSet = new Set(nextNames.map((n) => n.toLowerCase()));
      for (const suppressed of Array.from(suppressedAutoGameNames)) {
        if (!activeLowerSet.has(suppressed)) {
          suppressedAutoGameNames.delete(suppressed);
        }
      }

      // Règle absolue : si la détection automatique est DÉSACTIVÉE ou si le Boost a été activé manuellement,
      // ne JAMAIS activer ou désactiver automatiquement le Boost de session.
      if (!autoDetectEnabled || boostOrigin === 'manual') {
        return;
      }

      // Même jeu encore actif sous un autre processus / PID (ex: Bootstrapper -> FortniteClient-Win64-Shipping) ou PID toujours vivant
      const sameGameMatch = currentGameName
        ? runningMatches.find((m) => m.gameName.toLowerCase() === currentGameName!.toLowerCase())
        : undefined;
      const targetAliveNow = Boolean(pidInSnapshot || sameGameMatch || (targetPid > 0 && isPidAliveFast(targetPid)));

      if (targetAliveNow) {
        missedTargetPolls = 0;
        if (!pidInSnapshot && sameGameMatch && sameGameMatch.pid !== targetPid) {
          currentGameIdentity = {
            pid: sameGameMatch.pid,
            name: sameGameMatch.processName,
            startTime: sameGameMatch.startTime,
          };
          currentGamePID = sameGameMatch.pid;
        }
      } else if (currentGameIdentity !== null) {
        missedTargetPolls += 1;
        // Tolérance anti-clignotement (3 cycles = ~12 s hors ligne réels) avant fermeture du Boost
        if (missedTargetPolls < 3) return;
      }

      // 1. Si un jeu boosté automatiquement est confirmé fermé -> restauration automatique + notification
      if (currentGameIdentity !== null && boostOrigin === 'auto' && !targetAliveNow && missedTargetPolls >= 3) {
        missedTargetPolls = 0;
        const closedName = currentGameName || currentGameIdentity.name;
        logger.info(`[Gaming] Jeu fermé (${closedName}, PID ${currentGameIdentity.pid}) -> restauration automatique.`);
        rejectedIdentities.delete(getProcessIdentityKey(currentGameIdentity));
        gamingSessionState = 'finished';
        const reverted = (await sharedSessionControllers.restoreExtras?.()) || [];
        await gamingManager.restorePreviousState();
        notificationManager.emit({
          category: 'system',
          severity: 'info',
          title: 'Jeu fermé — Boost automatique désactivé',
          message: `${closedName} fermé : priorité CPU${reverted.length ? `, ${reverted.join(', ')}` : ' et profil Windows'} rétablis.`,
          dedupKey: `game-auto-off-${currentGameIdentity.pid}`,
          actionTarget: { tab: 'gaming' },
        });
        currentGameIdentity = null;
        currentGameName = null;
        currentGamePID = null;
        gamingModeActive = false;
        boostOrigin = 'none';
        gamingSessionState = 'none';
        sessionStartTime = 0;
        if (win && !win.isDestroyed()) {
          win.webContents.send('gaming:game-stopped', { gameName: closedName });
          win.webContents.send('gaming-event', { type: 'mode-changed', state: 'finished', active: false, game: null });
        }
        return;
      }

      // 2. Si autoDetect est actif et qu'aucun jeu n'est encore suivi (et non stoppé manuellement), booster le jeu lancé !
      const eligibleMatch = runningMatches.find((m) => !suppressedAutoGameNames.has(m.gameName.toLowerCase()));
      if (autoDetectEnabled && currentGameIdentity === null && !gamingModeActive && eligibleMatch) {
        missedTargetPolls = 0;
        const launched = eligibleMatch;
        const savedProfile = gameProfiles[launched.gameName];
        currentGameIdentity = {
          pid: launched.pid,
          name: launched.processName,
          startTime: launched.startTime,
        };
        currentGamePID = launched.pid;
        currentGameName = launched.gameName;
        gamingModeActive = true;
        boostOrigin = 'auto';
        gamingSessionState = 'active';
        sessionStartTime = Date.now();
        sessionPings = [];

        try {
          await gamingManager.enableGamingOptimizations(launched.pid, launched.gameName, {
            priority: savedProfile?.priority,
            applyPowerPlan: savedProfile ? savedProfile.powerPlan === 'performance' : true,
            startPresentMon: Boolean(gamingSettings.hudEnabled || gamingSettings.autoHudOnGame || sharedOverlayControls?.isOpen()),
          });
        } catch (e: any) {
          logger.warn('[Gaming] Auto-boost optimization error:', e?.message);
        }

        const appliedExtras = (await sharedSessionControllers.applyExtras?.(launched.gameName)) || [];

        notificationManager.emit({
          category: 'system',
          severity: 'info',
          tone: 'success',
          title: 'Jeu lancé — Boost automatique activé',
          message: `${launched.gameName} détecté : priorité CPU${appliedExtras.length ? ` · ${appliedExtras.join(' · ')}` : ' et performances optimisées'}.`,
          dedupKey: `game-auto-on-${launched.pid}`,
          actionTarget: { tab: 'gaming' },
        });

        if (win && !win.isDestroyed()) {
          win.webContents.send('gaming:game-started', { gameName: launched.gameName, pid: launched.pid });
          win.webContents.send('gaming-event', {
            type: 'mode-changed',
            state: 'active',
            active: true,
            game: launched.gameName,
            pid: launched.pid,
            startTime: launched.startTime,
          });
        }
      }
    } catch {
      // Ne jamais interrompre la boucle de détection
    }
  }, 4000);
}

function sendSessionSummary(win: BrowserWindow) {
  if (sessionStartTime > 0) {
    const durationMin = Math.max(1, Math.round((Date.now() - sessionStartTime) / 60000));
    const avgPing = sessionPings.length > 0 ? Math.round(sessionPings.reduce((a, b) => a + b, 0) / sessionPings.length) : null;

    notificationManager.emit({ category: 'system', severity: 'info', title: 'Récapitulatif de Session Gaming', message: avgPing !== null
        ? `Temps de jeu : ${durationMin} min • Latence moyenne : ${avgPing}ms.`
        : `Temps de jeu : ${durationMin} min • Mesure de latence moyenne non disponible.`, actionTarget: { tab: 'gaming' } });
  }
}
