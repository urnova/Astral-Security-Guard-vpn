/**
 * Astral Vanguard v3.0 - Scan Session Manager (Phase 1 Security Hardening)
 * 
 * Implements secure ephemeral scan session tokens (scanId):
 * - Canonical paths preserved exclusively in Main process.
 * - Strict rejection of symlinks, directory junctions, and reparse points.
 * - Cryptographic verification (SHA-256, size, mtime) immediately prior to any mutation.
 * - Single-use tokens with anti-replay protection and 5-minute TTL.
 * - Default quarantine isolation and explicit confirmation for permanent deletion.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import cp from 'child_process';
import { app, shell } from 'electron';
import { logger } from './logger.ts';

const EXECUTABLE_HOLD_EXTS = new Set(['.exe', '.com', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.js', '.scr']);

function getCurrentUsername(): string {
  return process.env.USERNAME || '';
}

/**
 * Places a reversible NTFS Execute deny ACL for the current user on an unapproved suspect executable.
 */
export function holdExecutionAcl(filePath: string): boolean {
  if (process.platform !== 'win32') return false;
  const user = getCurrentUsername();
  if (!user || !fs.existsSync(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (!EXECUTABLE_HOLD_EXTS.has(ext)) return false;
  try {
    const res = cp.spawnSync('icacls', [filePath, '/deny', `${user}:(X)`, '/Q'], {
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0) {
      logger.info(`[ScanSession] Verrou temporaire d'exécution posé sur fichier suspect : ${filePath}`);
      return true;
    }
  } catch (err: any) {
    logger.warn(`[ScanSession] Impossible de poser le verrou ACL temporaire :`, err?.message);
  }
  return false;
}

/**
 * Removes any temporary NTFS Execute deny ACL placed by Vanguard on a file.
 */
export function releaseExecutionAcl(filePath: string): void {
  if (process.platform !== 'win32') return;
  const user = getCurrentUsername();
  if (!user || !fs.existsSync(filePath)) return;
  try {
    cp.spawnSync('icacls', [filePath, '/remove:d', user, '/Q'], {
      windowsHide: true,
      timeout: 3000,
    });
  } catch {}
}

export interface ScanSession {
  scanId: string;
  canonicalPath: string;
  fileName: string;
  ext: string;
  sha256: string;
  sizeBytes: number;
  mtimeMs: number;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
  status: 'safe' | 'suspect' | 'threat' | 'threat_remediated_by_defender' | 'unavailable' | 'error' | 'file_missing';
  threatName?: string;
  isUnsigned?: boolean;
}

export interface SessionVerificationResult {
  valid: boolean;
  error?: string;
  session?: ScanSession;
}

export interface QuarantineResult {
  success: boolean;
  message?: string;
  error?: string;
  quarantinePath?: string;
  quarantineId?: string;
}

export interface DeleteResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface AllowResult {
  success: boolean;
  message?: string;
  error?: string;
  filePath?: string;
  fileName?: string;
  sha256?: string;
}

export interface AllowedDownloadEntry {
  sha256: string;
  canonicalPath: string;
  fileName: string;
  allowedAtUtc: string;
}

// Active in-memory session registry (never exposed directly to renderer)
const activeSessions = new Map<string, ScanSession>();

// Session TTL: 5 minutes (300,000 ms)
const SESSION_TTL_MS = 5 * 60 * 1000;

/**
 * Periodically purge expired sessions to prevent memory leaks
 */
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of activeSessions.entries()) {
    if (now > session.expiresAt) {
      activeSessions.delete(id);
    }
  }
}, 60 * 1000).unref();

/**
 * Computes SHA-256 hash of a file synchronously/safely
 */
export function computeFileSha256(filePath: string): string {
  const buffer = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Verifies if a path is a symlink, junction, or reparse point
 */
export function isSymlinkOrReparsePoint(filePath: string): boolean {
  try {
    const lstat = fs.lstatSync(filePath);
    return lstat.isSymbolicLink();
  } catch {
    return true; // If stat fails, reject by default
  }
}

/**
 * Creates and registers a new secure ScanSession from a file path
 */
export function createScanSession(
  inputPath: string,
  extraData: {
    status?: 'safe' | 'suspect' | 'threat' | 'threat_remediated_by_defender' | 'unavailable' | 'error' | 'file_missing';
    threatName?: string;
    isUnsigned?: boolean;
  } = {}
): ScanSession {
  // 1. Resolve canonical real path
  const normPath = path.resolve(inputPath);
  const exists = fs.existsSync(normPath);
  let canonicalPath = normPath;
  let sizeBytes = 0;
  let mtimeMs = 0;
  let sha256 = '';

  if (exists) {
    try {
      canonicalPath = fs.realpathSync(inputPath);
      if (isSymlinkOrReparsePoint(inputPath) || isSymlinkOrReparsePoint(canonicalPath)) {
        throw new Error('Refus de sécurité : les liens symboliques et points d’analyse sont strictement interdits.');
      }
      const lstat = fs.lstatSync(canonicalPath);
      if (!lstat.isFile()) {
        throw new Error('Refus de sécurité : la cible n’est pas un fichier régulier.');
      }
      sha256 = computeFileSha256(canonicalPath);
      sizeBytes = lstat.size;
      mtimeMs = lstat.mtimeMs;
    } catch (fsErr: any) {
      if (fsErr.errno === -4094 || fsErr.code === 'UNKNOWN' || String(fsErr.message).includes('virus')) {
        logger.warn(`[ScanSession] Fichier verrouillé par Defender (ERROR_VIRUS_INFECTED) : ${inputPath}`);
        sha256 = 'remediated-by-defender';
        sizeBytes = 0;
        mtimeMs = Date.now();
        extraData.status = 'threat';
      } else {
        throw fsErr;
      }
    }
  }
  const now = Date.now();
  const scanId = crypto.randomUUID();

  const session: ScanSession = {
    scanId,
    canonicalPath,
    fileName: path.basename(canonicalPath),
    ext: path.extname(canonicalPath).toLowerCase(),
    sha256,
    sizeBytes,
    mtimeMs,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    consumed: false,
    status: extraData.status || (exists ? 'safe' : 'file_missing'),
    threatName: extraData.threatName,
    isUnsigned: extraData.isUnsigned,
  };

  activeSessions.set(scanId, session);
  logger.info(`[ScanSession] Session de scan créée : ${scanId} pour ${session.fileName} (SHA-256: ${sha256.slice(0, 12)}...)`);
  return session;
}

/**
 * Verifies a scan session immediately before any mutation (quarantine/delete)
 * Checks: existence, TTL expiration, single-use, file existence, symlink check,
 * size match, mtime match, and cryptographic SHA-256 match.
 */
export function verifyAndConsumeSession(scanId: string): SessionVerificationResult {
  if (!scanId || typeof scanId !== 'string') {
    return { valid: false, error: 'Identifiant de scan (scanId) manquant ou invalide.' };
  }

  const session = activeSessions.get(scanId);
  if (!session) {
    logger.warn(`[ScanSession] Tentative d'accès avec scanId inconnu : ${scanId}`);
    return { valid: false, error: 'Session de scan introuvable ou déjà expirée.' };
  }

  // 1. Check TTL
  if (Date.now() > session.expiresAt) {
    activeSessions.delete(scanId);
    logger.warn(`[ScanSession] Session de scan expirée : ${scanId}`);
    return { valid: false, error: 'La session de scan a expiré (validité max 5 minutes).' };
  }

  // 2. Check single-use (anti-replay)
  if (session.consumed) {
    logger.warn(`[ScanSession] Tentative de rejeu sur scanId déjà consommé : ${scanId}`);
    return { valid: false, error: 'Cette session de scan a déjà été exécutée (anti-rejeu).' };
  }

  // 3. Verify file presence at canonical path
  if (!fs.existsSync(session.canonicalPath)) {
    return { valid: false, error: 'Le fichier analysé n’existe plus à son emplacement d’origine.' };
  }

  // 4. Verify symlink/reparse point
  if (isSymlinkOrReparsePoint(session.canonicalPath)) {
    return { valid: false, error: 'Altération détectée : le fichier est devenu un lien symbolique.' };
  }

  // 5. Verify size and mtime
  let currentStat: fs.Stats;
  try {
    currentStat = fs.lstatSync(session.canonicalPath);
  } catch (err: any) {
    return { valid: false, error: `Erreur d'accès au fichier : ${err.message}` };
  }

  if (currentStat.size !== session.sizeBytes) {
    logger.warn(`[ScanSession] Taille altérée pour ${session.canonicalPath} (Attendu: ${session.sizeBytes}, Réel: ${currentStat.size})`);
    return { valid: false, error: 'Refus : la taille du fichier a été modifiée depuis son analyse.' };
  }

  if (Math.abs(currentStat.mtimeMs - session.mtimeMs) > 1) { // 1ms margin for filesystem precision
    logger.warn(`[ScanSession] Date de modification altérée pour ${session.canonicalPath}`);
    return { valid: false, error: 'Refus : la date de modification du fichier a changé depuis son analyse.' };
  }

  // 6. Verify cryptographic hash (SHA-256)
  const currentSha = computeFileSha256(session.canonicalPath);
  if (currentSha !== session.sha256) {
    logger.warn(`[ScanSession] Hash SHA-256 altéré pour ${session.canonicalPath}`);
    return { valid: false, error: 'Refus de sécurité : le contenu du fichier a été altéré depuis son analyse.' };
  }

  // 7. Consume session to prevent replay
  session.consumed = true;
  return { valid: true, session };
}

/**
 * Safely resolves the quarantine directory
 */
export function getQuarantineDirectory(): string {
  const baseDir = (app && typeof app.getPath === 'function')
    ? app.getPath('userData')
    : path.join(process.env.APPDATA || 'C:\\', 'AstralVanguard');
  const quarantineDir = path.join(baseDir, 'quarantine');
  if (!fs.existsSync(quarantineDir)) {
    fs.mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
  }
  return quarantineDir;
}

function getAllowedDownloadsPath(): string {
  const baseDir = (app && typeof app.getPath === 'function')
    ? app.getPath('userData')
    : path.join(process.env.APPDATA || 'C:\\', 'AstralVanguard');
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  return path.join(baseDir, 'allowed_downloads.json');
}

export function loadAllowedDownloads(): AllowedDownloadEntry[] {
  try {
    const file = getAllowedDownloadsPath();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

function saveAllowedDownloads(entries: AllowedDownloadEntry[]): void {
  try {
    const file = getAllowedDownloadsPath();
    fs.writeFileSync(file, JSON.stringify(entries.slice(0, 200), null, 2), 'utf-8');
  } catch (err: any) {
    logger.warn('[ScanSession] Échec sauvegarde allowed_downloads.json :', err.message);
  }
}

export function recordAllowedDownload(entry: { sha256?: string; canonicalPath: string; fileName: string }): void {
  const normPath = path.resolve(entry.canonicalPath).toLowerCase();
  const sha = (entry.sha256 || '').trim().toLowerCase();
  const entries = loadAllowedDownloads().filter(
    (e) => !(e.canonicalPath.toLowerCase() === normPath || (sha && sha !== 'remediated-by-defender' && e.sha256.toLowerCase() === sha))
  );
  entries.unshift({
    sha256: sha,
    canonicalPath: path.resolve(entry.canonicalPath),
    fileName: entry.fileName,
    allowedAtUtc: new Date().toISOString(),
  });
  saveAllowedDownloads(entries);
}

export function isFileAllowedByUser(filePath: string, sha256?: string): boolean {
  const normPath = path.resolve(filePath).toLowerCase();
  const normSha = (sha256 || '').trim().toLowerCase();
  const entries = loadAllowedDownloads();
  return entries.some((e) => {
    if (normSha && e.sha256 && e.sha256.toLowerCase() === normSha) return true;
    return path.resolve(e.canonicalPath).toLowerCase() === normPath;
  });
}

/**
 * Allows the user to explicitly keep / continue with a flagged file ("Continuer quand même")
 */
export async function allowSessionFile(scanId: string): Promise<AllowResult> {
  if (!scanId || typeof scanId !== 'string') {
    return { success: false, error: 'Identifiant de scan (scanId) manquant ou invalide.' };
  }
  const session = activeSessions.get(scanId);
  if (!session) {
    return { success: false, error: 'Session de scan introuvable ou expirée.' };
  }
  if (Date.now() > session.expiresAt) {
    activeSessions.delete(scanId);
    return { success: false, error: 'La session de scan a expiré (validité max 5 minutes).' };
  }
  if (!fs.existsSync(session.canonicalPath)) {
    return {
      success: false,
      error: "Le fichier n'est plus sur le disque (il a peut-être été supprimé par Windows Defender).",
    };
  }
  if (isSymlinkOrReparsePoint(session.canonicalPath)) {
    return { success: false, error: 'Refus de sécurité : le fichier est devenu un lien symbolique.' };
  }

  let sha = session.sha256;
  try {
    sha = computeFileSha256(session.canonicalPath);
  } catch {}

  releaseExecutionAcl(session.canonicalPath);

  recordAllowedDownload({
    sha256: sha,
    canonicalPath: session.canonicalPath,
    fileName: session.fileName,
  });

  session.consumed = true;
  session.status = 'safe';
  logger.info(`[ScanSession] Fichier explicitement autorisé par l'utilisateur (Continuer quand même) : ${session.canonicalPath}`);
  return {
    success: true,
    message: `Fichier "${session.fileName}" débloqué et autorisé par votre choix.`,
    filePath: session.canonicalPath,
    fileName: session.fileName,
    sha256: sha,
  };
}

export function getSessionById(scanId: string): ScanSession | undefined {
  return activeSessions.get(scanId);
}

/**
 * Moves a verified file to the secure quarantine repository
 */
export async function quarantineSessionFile(scanId: string): Promise<QuarantineResult> {
  const cachedSession = activeSessions.get(scanId);
  if (cachedSession && !fs.existsSync(cachedSession.canonicalPath)) {
    cachedSession.consumed = true;
    const isDefenderRemediated =
      (cachedSession.status as any) === 'threat_remediated_by_defender' ||
      (cachedSession.status === 'threat' && Boolean(cachedSession.threatName && (cachedSession.threatName.includes(':') || cachedSession.threatName.includes('/'))));

    if (isDefenderRemediated) {
      return {
        success: true,
        message: 'Le fichier n’est plus présent (déjà neutralisé par Defender).',
      };
    }
    return {
      success: true,
      message: 'Le fichier n’est plus présent sur le disque (introuvable / absence non confirmée par Defender).',
    };
  }
  const verification = verifyAndConsumeSession(scanId);
  if (!verification.valid || !verification.session) {
    return { success: false, error: verification.error || 'Vérification de session échouée.' };
  }

  const session = verification.session;
  try {
    const quarantineDir = getQuarantineDirectory();
    const uniqueToken = crypto.randomBytes(8).toString('hex');
    const quarantineFileName = `${Date.now()}_${uniqueToken}.vanguard_quarantine`;
    const targetQuarantinePath = path.join(quarantineDir, quarantineFileName);

    releaseExecutionAcl(session.canonicalPath);

    // Write quarantine metadata sidecar
    const metadata = {
      scanId: session.scanId,
      originalPath: session.canonicalPath,
      originalName: session.fileName,
      sha256: session.sha256,
      sizeBytes: session.sizeBytes,
      quarantinedAtUtc: new Date().toISOString(),
      threatName: session.threatName || 'Fichier suspect',
    };
    fs.writeFileSync(`${targetQuarantinePath}.meta.json`, JSON.stringify(metadata, null, 2), 'utf-8');

    // Move file securely (atomic rename or copy+unlink across volumes)
    try {
      fs.renameSync(session.canonicalPath, targetQuarantinePath);
    } catch (renameErr: any) {
      if (renameErr.code === 'EXDEV') {
        // Cross-device move
        fs.copyFileSync(session.canonicalPath, targetQuarantinePath);
        fs.unlinkSync(session.canonicalPath);
      } else {
        throw renameErr;
      }
    }

    logger.info(`[ScanSession] Fichier mis en quarantaine : ${session.fileName} -> ${targetQuarantinePath}`);
    return {
      success: true,
      message: `Fichier "${session.fileName}" isolé et déplacé dans la quarantaine locale avec extension inerte (.vanguard_quarantine). Restauration possible à tout moment.`,
      quarantinePath: targetQuarantinePath,
      quarantineId: quarantineFileName,
    };
  } catch (err: any) {
    logger.error(`[ScanSession] Échec de la mise en quarantaine :`, err.message);
    return {
      success: false,
      error: `Échec de la mise en quarantaine : ${err.message}`,
    };
  }
}

/**
 * Permanently deletes a verified file (requires explicit confirmed: true)
 */
export async function deleteSessionFile(scanId: string, confirmed: boolean): Promise<DeleteResult> {
  if (confirmed !== true) {
    return {
      success: false,
      error: 'Refus : confirmation explicite requise pour la suppression définitive.',
    };
  }

  const cachedSession = activeSessions.get(scanId);
  if (cachedSession && !fs.existsSync(cachedSession.canonicalPath)) {
    cachedSession.consumed = true;
    const isDefenderRemediated =
      (cachedSession.status as any) === 'threat_remediated_by_defender' ||
      (cachedSession.status === 'threat' && Boolean(cachedSession.threatName && (cachedSession.threatName.includes(':') || cachedSession.threatName.includes('/'))));

    if (isDefenderRemediated) {
      return {
        success: true,
        message: 'Le fichier n’est plus présent (déjà neutralisé par Defender).',
      };
    }
    return {
      success: true,
      message: 'Le fichier n’est plus présent sur le disque (introuvable / absence non confirmée par Defender).',
    };
  }

  const verification = verifyAndConsumeSession(scanId);
  if (!verification.valid || !verification.session) {
    return { success: false, error: verification.error || 'Vérification de session échouée.' };
  }

  const session = verification.session;
  try {
    releaseExecutionAcl(session.canonicalPath);
    // Native node.js deletion without PowerShell invocation
    fs.unlinkSync(session.canonicalPath);
    logger.info(`[ScanSession] Fichier supprimé définitivement : ${session.canonicalPath}`);
    return {
      success: true,
      message: `Fichier "${session.fileName}" supprimé définitivement.`,
    };
  } catch (err: any) {
    logger.error(`[ScanSession] Échec de la suppression définitive :`, err.message);
    return {
      success: false,
      error: `Échec de la suppression : ${err.message}`,
    };
  }
}

/**
 * Reveals the file in Windows Explorer via session token
 */
export function openSessionFolder(scanId: string): { success: boolean; error?: string } {
  if (!scanId || typeof scanId !== 'string') {
    return { success: false, error: 'Identifiant de scan invalide.' };
  }

  const session = activeSessions.get(scanId);
  if (!session) {
    return { success: false, error: 'Session de scan introuvable.' };
  }

  try {
    if (fs.existsSync(session.canonicalPath)) {
      shell.showItemInFolder(session.canonicalPath);
      return { success: true };
    }
    return { success: false, error: 'Le fichier n’existe plus.' };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export interface QuarantinedItem {
  id: string;
  fileName: string;
  originalPath: string;
  threatName: string;
  sha256: string;
  sizeBytes: number;
  quarantinedAtUtc: string;
}

function resolveSafeQuarantinePath(idOrPath: string): string | null {
  if (!idOrPath || typeof idOrPath !== 'string') return null;
  const qDir = path.resolve(getQuarantineDirectory());
  const baseName = path.basename(idOrPath);
  if (!baseName.endsWith('.vanguard_quarantine')) return null;
  const candidate = path.resolve(qDir, baseName);
  if (!candidate.startsWith(qDir + path.sep)) return null;
  return candidate;
}

export function listQuarantinedFiles(): QuarantinedItem[] {
  try {
    const qDir = getQuarantineDirectory();
    if (!fs.existsSync(qDir)) return [];
    const entries = fs.readdirSync(qDir);
    const items: QuarantinedItem[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.vanguard_quarantine')) continue;
      const fullPath = path.join(qDir, entry);
      const metaPath = `${fullPath}.meta.json`;
      let meta: any = {};
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        } catch {}
      }
      let sizeBytes = Number(meta.sizeBytes || 0);
      if (!sizeBytes) {
        try { sizeBytes = fs.statSync(fullPath).size; } catch {}
      }
      items.push({
        id: entry,
        fileName: String(meta.originalName || entry.replace(/\.vanguard_quarantine$/, '')),
        originalPath: String(meta.originalPath || ''),
        threatName: String(meta.threatName || 'Fichier isolé'),
        sha256: String(meta.sha256 || ''),
        sizeBytes,
        quarantinedAtUtc: String(meta.quarantinedAtUtc || ''),
      });
    }
    items.sort((a, b) => (b.quarantinedAtUtc || '').localeCompare(a.quarantinedAtUtc || ''));
    return items;
  } catch (err: any) {
    logger.warn('[ScanSession] Erreur listQuarantinedFiles :', err.message);
    return [];
  }
}

/**
 * Restores a quarantined file to an explicit destination path (requires user confirmation)
 */
export async function restoreQuarantinedFile(
  quarantineFilePath: string,
  targetDestinationPath?: string
): Promise<{ success: boolean; restoredPath?: string; error?: string }> {
  try {
    const resolvedQPath = resolveSafeQuarantinePath(quarantineFilePath) || (
      fs.existsSync(quarantineFilePath) && path.resolve(quarantineFilePath).startsWith(path.resolve(getQuarantineDirectory()) + path.sep)
        ? path.resolve(quarantineFilePath)
        : null
    );
    if (!resolvedQPath || !fs.existsSync(resolvedQPath)) {
      return { success: false, error: 'Fichier de quarantaine introuvable.' };
    }
    const metaPath = `${resolvedQPath}.meta.json`;
    let targetPath = targetDestinationPath;
    if (!targetPath && fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      targetPath = meta.originalPath;
    }
    if (!targetPath) {
      return { success: false, error: 'Destination de restauration indéterminée.' };
    }
    const targetDir = path.dirname(targetPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    if (fs.existsSync(targetPath)) {
      return { success: false, error: 'Un fichier existe déjà à l\'emplacement de destination.' };
    }
    let restoredSha = '';
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        restoredSha = String(meta.sha256 || '');
      } catch {}
    }
    if (!restoredSha) {
      try { restoredSha = computeFileSha256(resolvedQPath); } catch {}
    }
    // Enregistrer dans la liste blanche AVANT de remettre le fichier dans Téléchargements
    // pour éviter que le FileSystemWatcher ne le re-bloque immédiatement en boucle.
    recordAllowedDownload({
      sha256: restoredSha,
      canonicalPath: targetPath,
      fileName: path.basename(targetPath),
    });

    try {
      fs.renameSync(resolvedQPath, targetPath);
    } catch (renameErr: any) {
      if (renameErr.code === 'EXDEV') {
        fs.copyFileSync(resolvedQPath, targetPath);
        fs.unlinkSync(resolvedQPath);
      } else {
        throw renameErr;
      }
    }
    if (fs.existsSync(metaPath)) {
      try { fs.unlinkSync(metaPath); } catch {}
    }
    releaseExecutionAcl(targetPath);
    logger.info(`[ScanSession] Fichier restauré de quarantaine vers : ${targetPath}`);
    return { success: true, restoredPath: targetPath };
  } catch (err: any) {
    logger.error('[ScanSession] Échec de la restauration de quarantaine :', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Permanently deletes an item directly from the quarantine directory
 */
export async function deleteQuarantinedFile(
  quarantineFilePath: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const resolvedQPath = resolveSafeQuarantinePath(quarantineFilePath) || (
      path.resolve(quarantineFilePath).startsWith(path.resolve(getQuarantineDirectory()) + path.sep)
        ? path.resolve(quarantineFilePath)
        : null
    );
    if (!resolvedQPath || !fs.existsSync(resolvedQPath)) {
      return { success: true };
    }
    fs.unlinkSync(resolvedQPath);
    const metaPath = `${resolvedQPath}.meta.json`;
    if (fs.existsSync(metaPath)) {
      try { fs.unlinkSync(metaPath); } catch {}
    }
    logger.info(`[ScanSession] Fichier de quarantaine définitivement purgé : ${resolvedQPath}`);
    return { success: true };
  } catch (err: any) {
    logger.error('[ScanSession] Échec de la suppression en quarantaine :', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Diagnostic helper: retrieve session by id (for internal/test usage only)
 */
export function getSessionForTest(scanId: string): ScanSession | undefined {
  return activeSessions.get(scanId);
}

/**
 * Diagnostic helper: clear all sessions (for test teardown)
 */
export function clearAllSessionsForTest(): void {
  activeSessions.clear();
}
