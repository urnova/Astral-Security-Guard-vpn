import * as electronModule from 'electron';
const electronObj: any = electronModule;
const app = electronObj?.app || electronObj?.default?.app;
const ipcMain = electronObj?.ipcMain || electronObj?.default?.ipcMain;
const BrowserWindow = electronObj?.BrowserWindow || electronObj?.default?.BrowserWindow;
const shell = electronObj?.shell || electronObj?.default?.shell;

import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from './logger.ts';
import { notificationManager } from './notificationManager.ts';

export const ASTRAL_HUB_VERIFY_URL = 'https://www.astraltechnologie.fr/api/connect/employee/verify';
export const ASTRAL_HUB_PORTAL_URL = 'https://www.astraltechnologie.fr';
export const ASTRAL_BETA_PLATFORM = 'Vanguard Core — Section Bêta';
export const ASTRAL_BETA_MIN_LEVEL = 2;

export interface AstralEmployeeSession {
  employeeId: string;
  uid: string;
  displayName: string;
  email: string;
  grade: string;
  gradeLevel: number;
  experimentalEnabled: boolean;
  codeMode: string;
  platform: string;
  verifiedAt: string;
  lastCheckedAt: string;
}

export type AstralVerifyErrorCode =
  | 'invalid_input'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'experimental_disabled'
  | 'network_error'
  | 'invalid_response';

export interface AstralVerifyResult {
  success: boolean;
  statusCode?: number;
  error?: string;
  errorCode?: AstralVerifyErrorCode;
  session?: AstralEmployeeSession | null;
}

export type VerifyFetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<any>; text?: () => Promise<string> }>;

function getDefaultSessionFilePath(): string {
  const baseDir =
    (app && typeof app.getPath === 'function' ? app.getPath('userData') : '') ||
    path.join(process.env.APPDATA || os.homedir(), 'AstralVanguard');
  return path.join(baseDir, 'astral-employee-session.json');
}

function broadcastEmployeeSession(session: AstralEmployeeSession | null) {
  try {
    if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('astral:employee-session-changed', {
            verified: Boolean(session),
            session,
          });
        }
      }
    }
  } catch {}
}

/**
 * Lit la session employé Astral vérifiée localement (aucun code TOTP n'est jamais stocké).
 */
export function getAstralEmployeeSession(customSessionPath?: string): AstralEmployeeSession | null {
  const sessionPath = customSessionPath || getDefaultSessionFilePath();
  try {
    if (!fs.existsSync(sessionPath)) return null;
    const raw = fs.readFileSync(sessionPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.employeeId === 'string' &&
      parsed.employeeId.trim().length > 0 &&
      typeof parsed.gradeLevel === 'number' &&
      parsed.gradeLevel >= ASTRAL_BETA_MIN_LEVEL &&
      parsed.experimentalEnabled !== false
    ) {
      return parsed as AstralEmployeeSession;
    }
  } catch (err: any) {
    logger.warn('[AstralAuth] Lecture session employé ignorée :', err?.message);
  }
  return null;
}

function saveAstralEmployeeSession(session: AstralEmployeeSession, customSessionPath?: string) {
  const sessionPath = customSessionPath || getDefaultSessionFilePath();
  const dir = path.dirname(sessionPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2), 'utf-8');
}

export function clearAstralEmployeeSession(customSessionPath?: string): boolean {
  const sessionPath = customSessionPath || getDefaultSessionFilePath();
  try {
    if (fs.existsSync(sessionPath)) {
      fs.unlinkSync(sessionPath);
    }
    return true;
  } catch (err: any) {
    logger.warn('[AstralAuth] Impossible de supprimer la session employé :', err?.message);
    return false;
  }
}

/**
 * Vérifie l'identité et le grade d'un employé Astral via son identifiant + code rotatif TOTP (30s)
 * auprès d'Astral Hub (`POST /api/connect/employee/verify`).
 * Le code à 6 chiffres n'est jamais journalisé ni conservé localement.
 */
export async function verifyAstralEmployeeAccess(params: {
  employeeId: string;
  code: string;
  platform?: string;
  minLevel?: number;
  customFetcher?: VerifyFetcher;
  customSessionPath?: string;
}): Promise<AstralVerifyResult> {
  const normalizedId = String(params?.employeeId || '').trim().toUpperCase();
  const cleanCode = String(params?.code || '').replace(/[\s-]+/g, '').trim();
  const platform = String(params?.platform || ASTRAL_BETA_PLATFORM).trim() || ASTRAL_BETA_PLATFORM;
  const minLevel = typeof params?.minLevel === 'number' && params.minLevel > 0 ? params.minLevel : ASTRAL_BETA_MIN_LEVEL;

  if (!normalizedId || normalizedId.length < 4) {
    return {
      success: false,
      errorCode: 'invalid_input',
      error: 'Saisissez votre identifiant employé Astral (ex. ASTRAL-OMEGA-0001).',
    };
  }

  if (!/^\d{6}$/.test(cleanCode)) {
    return {
      success: false,
      errorCode: 'invalid_input',
      error: 'Le code rotatif doit contenir exactement 6 chiffres (renouvelé toutes les 30 secondes).',
    };
  }

  const fetcher: VerifyFetcher = params.customFetcher || (globalThis.fetch as any);
  if (typeof fetcher !== 'function') {
    return {
      success: false,
      errorCode: 'network_error',
      error: 'Client HTTP indisponible dans cet environnement.',
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    logger.info(`[AstralAuth] Vérification employé Astral demandée (${normalizedId}, platform="${platform}", minLevel=${minLevel})`);

    const res = await fetcher(ASTRAL_HUB_VERIFY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': `VanguardCore/${app?.getVersion?.() || '1.0.12'}`,
      },
      body: JSON.stringify({
        employeeId: normalizedId,
        code: cleanCode,
        platform,
        minLevel,
      }),
      signal: controller.signal,
    });

    let payload: any = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }

    if (res.status === 401) {
      logger.warn(`[AstralAuth] Refus 401 pour ${normalizedId} (code TOTP invalide ou expiré)`);
      return {
        success: false,
        statusCode: 401,
        errorCode: 'unauthorized',
        error: 'Code rotatif invalide ou expiré (fenêtre de 30 s). Vérifiez le code affiché sur votre profil Astral Hub.',
      };
    }

    if (res.status === 403) {
      logger.warn(`[AstralAuth] Refus 403 pour ${normalizedId} (grade insuffisant ou non employé)`);
      return {
        success: false,
        statusCode: 403,
        errorCode: 'forbidden',
        error: payload?.error || `Accès refusé : grade insuffisant (niveau ${minLevel} requis) ou compte non employé Astral.`,
      };
    }

    if (res.status === 404) {
      logger.warn(`[AstralAuth] Refus 404 pour ${normalizedId} (identifiant introuvable)`);
      return {
        success: false,
        statusCode: 404,
        errorCode: 'not_found',
        error: 'Identifiant employé introuvable sur Astral Hub (Mon Espace → Profil & Connexions).',
      };
    }

    if (res.status === 429) {
      logger.warn(`[AstralAuth] Blocage 429 pour ${normalizedId} (trop de tentatives)`);
      return {
        success: false,
        statusCode: 429,
        errorCode: 'rate_limited',
        error: 'Trop de tentatives erronées (5 essais). Compte temporairement verrouillé 5 minutes sur Astral Hub.',
      };
    }

    if (!res.ok || !payload || payload.valid !== true) {
      logger.warn(`[AstralAuth] Réponse inattendue HTTP ${res.status} pour ${normalizedId}`);
      return {
        success: false,
        statusCode: res.status,
        errorCode: 'invalid_response',
        error: payload?.error || `La vérification Astral Hub a retourné le statut HTTP ${res.status}.`,
      };
    }

    if (payload.experimentalEnabled === false) {
      logger.warn(`[AstralAuth] Accès expérimental désactivé sur le profil de ${normalizedId}`);
      return {
        success: false,
        statusCode: 200,
        errorCode: 'experimental_disabled',
        error: 'Votre profil employé n’a pas l’accès expérimental (Bêta) activé sur Astral Hub.',
      };
    }

    const session: AstralEmployeeSession = {
      employeeId: String(payload.employeeId || normalizedId),
      uid: String(payload.uid || ''),
      displayName: String(payload.displayName || normalizedId),
      email: String(payload.email || ''),
      grade: String(payload.grade || 'STAFF'),
      gradeLevel: typeof payload.gradeLevel === 'number' ? payload.gradeLevel : minLevel,
      experimentalEnabled: payload.experimentalEnabled !== false,
      codeMode: String(payload.codeMode || 'totp'),
      platform: String(payload.platform || platform),
      verifiedAt: String(payload.verifiedAt || new Date().toISOString()),
      lastCheckedAt: new Date().toISOString(),
    };

    saveAstralEmployeeSession(session, params.customSessionPath);
    logger.info(`[AstralAuth] Employé Astral vérifié : ${session.displayName} (${session.employeeId}, grade=${session.grade} nv.${session.gradeLevel})`);

    return {
      success: true,
      statusCode: 200,
      session,
    };
  } catch (err: any) {
    const isTimeout = err?.name === 'AbortError';
    logger.warn(`[AstralAuth] Échec réseau lors de la vérification ${normalizedId} :`, err?.message);
    return {
      success: false,
      errorCode: 'network_error',
      error: isTimeout
        ? 'Délai dépassé : impossible de joindre Astral Hub (www.astraltechnologie.fr).'
        : `Impossible de contacter Astral Hub : ${err?.message || 'erreur réseau'}.`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function setupAstralEmployeeAuthIPC(opts?: {
  onSessionChanged?: (session: AstralEmployeeSession | null) => void;
  getBetaDiagnostics?: () => Promise<any>;
}) {
  if (!ipcMain) return;

  ipcMain.handle('astral:employee-status', () => {
    const session = getAstralEmployeeSession();
    return { verified: Boolean(session), session };
  });

  ipcMain.handle('astral:employee-verify', async (_evt: any, payload: { employeeId?: string; code?: string }) => {
    const result = await verifyAstralEmployeeAccess({
      employeeId: payload?.employeeId || '',
      code: payload?.code || '',
      platform: ASTRAL_BETA_PLATFORM,
      minLevel: ASTRAL_BETA_MIN_LEVEL,
    });

    if (result.success && result.session) {
      opts?.onSessionChanged?.(result.session);
      broadcastEmployeeSession(result.session);
      notificationManager.emit({
        category: 'system',
        severity: 'info',
        title: 'Accès Employé Astral validé',
        message: `${result.session.displayName} (${result.session.grade}) — Section Bêta déverrouillée et journalisée sur Astral Hub.`,
        dedupKey: `astral-emp-${result.session.employeeId}`,
        actionTarget: { tab: 'beta' },
      });
    }
    return result;
  });

  ipcMain.handle('astral:employee-logout', () => {
    clearAstralEmployeeSession();
    opts?.onSessionChanged?.(null);
    broadcastEmployeeSession(null);
    logger.info('[AstralAuth] Session employé Astral verrouillée / déconnectée.');
    return { success: true };
  });

  ipcMain.handle('astral:beta-diagnostics', async () => {
    const session = getAstralEmployeeSession();
    if (!session) {
      return { success: false, authorized: false, error: 'Authentification employé Astral requise.' };
    }
    const extra = opts?.getBetaDiagnostics ? await opts.getBetaDiagnostics().catch(() => ({})) : {};
    const userData = app?.getPath?.('userData') || path.join(process.env.APPDATA || os.homedir(), 'AstralVanguard');
    const pendingDir = path.join(process.env.LOCALAPPDATA || '', 'vanguard-core-updater', 'pending');
    let pendingFiles: string[] = [];
    try {
      if (fs.existsSync(pendingDir)) {
        pendingFiles = fs.readdirSync(pendingDir);
      }
    } catch {}
    return {
      success: true,
      authorized: true,
      appVersion: app?.getVersion?.() || '—',
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions?.electron || '—',
      nodeVersion: process.versions?.node || '—',
      logsDir: path.join(userData, 'logs'),
      pendingDir,
      pendingFiles,
      ...extra,
    };
  });

  ipcMain.handle('astral:open-logs-folder', () => {
    const session = getAstralEmployeeSession();
    if (!session) {
      return { success: false, error: 'Accès réservé aux employés Astral.' };
    }
    const userData = app?.getPath?.('userData') || path.join(process.env.APPDATA || os.homedir(), 'AstralVanguard');
    const logsDir = path.join(userData, 'logs');
    if (fs.existsSync(logsDir)) {
      shell?.openPath?.(logsDir);
      return { success: true, logsDir };
    }
    return { success: false, error: 'Dossier de logs introuvable.' };
  });
}

