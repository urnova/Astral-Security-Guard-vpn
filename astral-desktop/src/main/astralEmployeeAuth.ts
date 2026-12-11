import * as electronModule from 'electron';
const electronObj: any = electronModule;
const app = electronObj?.app || electronObj?.default?.app;
const ipcMain = electronObj?.ipcMain || electronObj?.default?.ipcMain;
const BrowserWindow = electronObj?.BrowserWindow || electronObj?.default?.BrowserWindow;

import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from './logger.ts';
import { notificationManager } from './notificationManager.ts';
import {
  formatTotpCodeInput,
  isValidEmployeeIdFormat,
  normalizeEmployeeId,
} from '../shared/astralEmployeeFormat.ts';

export const ASTRAL_HUB_VERIFY_URL = 'https://www.astraltechnologie.fr/api/connect/employee/verify';
export const ASTRAL_HUB_TOKEN_VERIFY_URL = 'https://www.astraltechnologie.fr/api/connect/verify';
export const ASTRAL_HUB_PORTAL_URL = 'https://www.astraltechnologie.fr';
export const ASTRAL_BETA_PLATFORM = 'Vanguard Core — Canal Préversion (Bêta)';
export const ASTRAL_BETA_MIN_LEVEL = 2;

export interface AstralEmployeeSession {
  employeeId: string;
  uid: string;
  displayName: string;
  email: string;
  photoURL?: string;
  grade: string;
  gradeLevel: number;
  roleTitle: string;
  isEmployee: boolean;
  experimentalEnabled: boolean;
  codeMode: string;
  singleUseRotated: boolean;
  expiresInSeconds: number;
  platform: string;
  verifiedAt: string;
  sessionToken?: string;
}

export type AstralVerifyErrorCode =
  | 'invalid_input'
  | 'bad_request'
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
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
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
 * Lit la session employé Astral certifiée localement (aucun code rotatif n'est jamais stocké).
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
      isValidEmployeeIdFormat(parsed.employeeId) &&
      typeof parsed.gradeLevel === 'number' &&
      parsed.gradeLevel >= ASTRAL_BETA_MIN_LEVEL &&
      parsed.isEmployee !== false &&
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
 * Authentifie un employé Astral certifié auprès d'Astral Hub :
 * Identifiant AAAA-0000 + Code rotatif 60s à usage unique strict.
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
  const normalizedId = normalizeEmployeeId(params?.employeeId || '');
  const cleanCode = formatTotpCodeInput(params?.code || '');
  const platform = String(params?.platform || ASTRAL_BETA_PLATFORM).trim() || ASTRAL_BETA_PLATFORM;
  const minLevel = typeof params?.minLevel === 'number' && params.minLevel > 0 ? params.minLevel : ASTRAL_BETA_MIN_LEVEL;

  if (!isValidEmployeeIdFormat(normalizedId)) {
    return {
      success: false,
      errorCode: 'invalid_input',
      error: 'Format d’identifiant attendu : AAAA-0000 (4 lettres majuscules suivies de 4 chiffres).',
    };
  }

  if (!/^\d{6}$/.test(cleanCode)) {
    return {
      success: false,
      errorCode: 'invalid_input',
      error: 'Saisissez le code rotatif à 6 chiffres (renouvelé toutes les 60 s, usage unique).',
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
    logger.info(`[AstralAuth] Vérification employé Astral (${normalizedId}, platform="${platform}", minLevel=${minLevel})`);

    const res = await fetcher(ASTRAL_HUB_VERIFY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': `VanguardCore/${app?.getVersion?.() || '1.0.13'}`,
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

    if (res.status === 400) {
      logger.warn(`[AstralAuth] Refus 400 pour ${normalizedId} (format ou champ manquant)`);
      return {
        success: false,
        statusCode: 400,
        errorCode: 'bad_request',
        error: payload?.error || 'Identifiant (AAAA-0000) ou code rotatif invalide.',
      };
    }

    if (res.status === 401) {
      logger.warn(`[AstralAuth] Refus 401 pour ${normalizedId} (code invalide, expiré >60s ou déjà utilisé)`);
      return {
        success: false,
        statusCode: 401,
        errorCode: 'unauthorized',
        error: 'Code invalide, expiré (> 60 s) ou déjà utilisé. Saisissez le nouveau code affiché sur Astral Hub.',
      };
    }

    if (res.status === 403) {
      logger.warn(`[AstralAuth] Refus 403 pour ${normalizedId} (niveau < ${minLevel} ou non employé)`);
      return {
        success: false,
        statusCode: 403,
        errorCode: 'forbidden',
        error: payload?.error || `Accès refusé : accréditation insuffisante (niveau ${minLevel} requis) ou compte non employé.`,
      };
    }

    if (res.status === 404) {
      logger.warn(`[AstralAuth] Refus 404 pour ${normalizedId} (introuvable)`);
      return {
        success: false,
        statusCode: 404,
        errorCode: 'not_found',
        error: 'Identifiant employé introuvable sur Astral Hub (Mon Espace → Profil & Connexions).',
      };
    }

    if (res.status === 429) {
      logger.warn(`[AstralAuth] Blocage 429 pour ${normalizedId} (verrouillage 5 minutes)`);
      return {
        success: false,
        statusCode: 429,
        errorCode: 'rate_limited',
        error: payload?.error || 'Verrouillage de sécurité 5 minutes après 5 codes erronés consécutifs sur Astral Hub.',
      };
    }

    if (!res.ok || !payload || payload.valid !== true || payload.certified !== true) {
      logger.warn(`[AstralAuth] Réponse non certifiée HTTP ${res.status} pour ${normalizedId}`);
      return {
        success: false,
        statusCode: res.status,
        errorCode: 'invalid_response',
        error: payload?.error || `Vérification refusée ou non certifiée par Astral Hub (HTTP ${res.status}).`,
      };
    }

    if (payload.isEmployee === false || (typeof payload.gradeLevel === 'number' && payload.gradeLevel < minLevel)) {
      logger.warn(`[AstralAuth] Statut employé/grade insuffisant pour ${normalizedId}`);
      return {
        success: false,
        statusCode: 403,
        errorCode: 'forbidden',
        error: 'Compte non employé ou niveau d’accréditation insuffisant pour le canal Préversion.',
      };
    }

    if (payload.experimentalEnabled === false) {
      logger.warn(`[AstralAuth] Accès expérimental désactivé sur Astral Hub pour ${normalizedId}`);
      return {
        success: false,
        statusCode: 200,
        errorCode: 'experimental_disabled',
        error: 'L’accès expérimental (Bêta) est désactivé sur votre fiche employé Astral Hub.',
      };
    }

    const session: AstralEmployeeSession = {
      employeeId: normalizeEmployeeId(payload.employeeId || normalizedId),
      uid: String(payload.uid || ''),
      displayName: String(payload.displayName || normalizedId),
      email: String(payload.email || ''),
      photoURL: typeof payload.photoURL === 'string' && payload.photoURL ? payload.photoURL : undefined,
      grade: String(payload.grade || '2'),
      gradeLevel: typeof payload.gradeLevel === 'number' ? payload.gradeLevel : minLevel,
      roleTitle: String(payload.roleTitle || 'Employé Astral'),
      isEmployee: true,
      experimentalEnabled: payload.experimentalEnabled !== false,
      codeMode: String(payload.codeMode || 'totp'),
      singleUseRotated: payload.singleUseRotated !== false,
      expiresInSeconds: typeof payload.expiresInSeconds === 'number' ? payload.expiresInSeconds : 60,
      platform: String(payload.platform || platform),
      verifiedAt: String(payload.verifiedAt || new Date().toISOString()),
      sessionToken: typeof payload.sessionToken === 'string' && payload.sessionToken ? payload.sessionToken : undefined,
    };

    saveAstralEmployeeSession(session, params.customSessionPath);
    logger.info(
      `[AstralAuth] Employé certifié : ${session.displayName} (${session.employeeId}, ${session.roleTitle}, grade=${session.grade})`
    );

    return {
      success: true,
      statusCode: 200,
      session,
    };
  } catch (err: any) {
    const isTimeout = err?.name === 'AbortError';
    logger.warn(`[AstralAuth] Échec réseau vérification ${normalizedId} :`, err?.message);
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

/**
 * Vérifie la validité du `sessionToken` JWT (1h) auprès de `GET /api/connect/verify?token=...`.
 */
export async function verifyAstralSessionToken(
  sessionToken: string,
  customFetcher?: VerifyFetcher
): Promise<{ valid: boolean; certified?: boolean; expired?: boolean; data?: any }> {
  if (!sessionToken) return { valid: false };
  const fetcher: VerifyFetcher = customFetcher || (globalThis.fetch as any);
  if (typeof fetcher !== 'function') return { valid: false };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `${ASTRAL_HUB_TOKEN_VERIFY_URL}?token=${encodeURIComponent(sessionToken)}`;
    const res = await fetcher(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.valid || !data?.certified) {
      return { valid: false, certified: false, expired: res.status === 401, data };
    }
    return { valid: true, certified: true, data };
  } catch {
    return { valid: false };
  } finally {
    clearTimeout(timeout);
  }
}

export function setupAstralEmployeeAuthIPC(opts?: {
  onVerified?: (session: AstralEmployeeSession) => void;
  onLoggedOut?: () => void;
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
      opts?.onVerified?.(result.session);
      broadcastEmployeeSession(result.session);
      notificationManager.emit({
        category: 'system',
        severity: 'info',
        title: 'Canal Bêta déverrouillé (Employé Astral)',
        message: `${result.session.displayName} (${result.session.roleTitle}) — Préversions Bêta autorisées.`,
        dedupKey: `astral-emp-${result.session.employeeId}`,
        actionTarget: { tab: 'settings' },
      });
    }
    return result;
  });

  ipcMain.handle('astral:employee-verify-token', async () => {
    const session = getAstralEmployeeSession();
    if (!session?.sessionToken) {
      return { verified: Boolean(session), tokenValid: false, reason: 'no_token' };
    }
    const res = await verifyAstralSessionToken(session.sessionToken);
    if (res.valid && res.data) {
      const refreshed: AstralEmployeeSession = {
        ...session,
        displayName: String(res.data.displayName || session.displayName),
        grade: String(res.data.grade || session.grade),
        gradeLevel: typeof res.data.gradeLevel === 'number' ? res.data.gradeLevel : session.gradeLevel,
        roleTitle: String(res.data.roleTitle || session.roleTitle),
        photoURL: typeof res.data.photoURL === 'string' ? res.data.photoURL : session.photoURL,
      };
      saveAstralEmployeeSession(refreshed);
      broadcastEmployeeSession(refreshed);
      return { verified: true, tokenValid: true, session: refreshed };
    }
    return { verified: Boolean(session), tokenValid: false, expired: Boolean(res.expired) };
  });

  ipcMain.handle('astral:employee-logout', () => {
    clearAstralEmployeeSession();
    opts?.onLoggedOut?.();
    broadcastEmployeeSession(null);
    logger.info('[AstralAuth] Session employé déconnectée — canal Bêta verrouillé.');
    return { success: true };
  });
}
