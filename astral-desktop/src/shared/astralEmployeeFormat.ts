/**
 * Helpers officiels Astral Hub — Document Universel 2 (Identifiant AAAA-0000 + Code rotatif 60s)
 */

/**
 * Formate automatiquement un identifiant employé AAAA-0000.
 * Insère le tiret automatiquement après la 4e lettre.
 */
export function formatEmployeeIdInput(raw: string, prevValue = ''): string {
  const upper = raw.toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (prevValue.endsWith('-') && raw === prevValue.slice(0, -1)) {
    return upper.replace(/-+$/, '');
  }
  const letters = upper.replace(/[^A-Z]/g, '').slice(0, 4);
  const digits = upper.replace(/[^0-9]/g, '').slice(0, 4);
  if (letters.length === 4) {
    return digits.length > 0 ? `${letters}-${digits}` : `${letters}-`;
  }
  return letters;
}

/** Formate le code rotatif à 6 chiffres (ex: 000000) */
export function formatTotpCodeInput(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6);
}

/** Normalise un identifiant employé (ex: "aaaa0000" -> "AAAA-0000") */
export function normalizeEmployeeId(raw: string): string {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 8 && /^[A-Z]{4}\d{4}$/.test(clean)) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return String(raw || '').trim().toUpperCase();
}

export function isValidEmployeeIdFormat(employeeId: string): boolean {
  return /^[A-Z]{4}-\d{4}$/.test(normalizeEmployeeId(employeeId));
}

