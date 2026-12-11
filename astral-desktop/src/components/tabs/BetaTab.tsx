import { useEffect, useMemo, useState } from 'react';
import {
  FlaskConical, Lock, ShieldCheck, KeyRound, RefreshCw, ExternalLink,
  LogOut, FolderOpen, Copy, Check, AlertTriangle, Sparkles, Terminal
} from 'lucide-react';

const api = (window as any).vanguard;

export interface AstralEmployeeSessionUI {
  employeeId: string;
  uid?: string;
  displayName: string;
  email: string;
  grade: string;
  gradeLevel: number;
  experimentalEnabled: boolean;
  codeMode?: string;
  platform?: string;
  verifiedAt?: string;
}

interface BetaTabProps {
  session?: AstralEmployeeSessionUI | null;
  onSessionChange?: (session: AstralEmployeeSessionUI | null) => void;
}

function getTotpWindowRemainingSec(): number {
  const sec = Math.floor(Date.now() / 1000) % 30;
  return 30 - sec;
}

export default function BetaTab({ session: externalSession, onSessionChange }: BetaTabProps) {
  const [session, setSession] = useState<AstralEmployeeSessionUI | null>(externalSession ?? null);
  const [employeeId, setEmployeeId] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [notice, setNotice] = useState('');

  // TOTP visual 30s window countdown (RFC 6238 UTC slice)
  const [totpRemaining, setTotpRemaining] = useState<number>(() => getTotpWindowRemainingSec());

  // Unlocked Beta controls
  const [betaChannel, setBetaChannel] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMsg, setUpdateMsg] = useState('');
  const [diagnostics, setDiagnostics] = useState<any>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [copiedDiag, setCopiedDiag] = useState(false);

  const showToast = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(''), 3500);
  };

  useEffect(() => {
    if (externalSession !== undefined) {
      setSession(externalSession);
    }
  }, [externalSession]);

  useEffect(() => {
    const timer = setInterval(() => {
      setTotpRemaining(getTotpWindowRemainingSec());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const refreshEmployeeAndChannel = async () => {
    try {
      const status = await api?.astralEmployee?.getStatus?.();
      if (status) {
        const nextSess = status.verified ? status.session : null;
        setSession(nextSess);
        onSessionChange?.(nextSess);
      }
      const ch = await api?.getPreviewChannel?.();
      if (typeof ch?.previewChannel === 'boolean') {
        setBetaChannel(ch.previewChannel);
      }
    } catch {}
  };

  const loadDiagnostics = async () => {
    setLoadingDiag(true);
    try {
      const res = await api?.astralEmployee?.getBetaDiagnostics?.();
      if (res?.success) setDiagnostics(res);
    } catch {} finally {
      setLoadingDiag(false);
    }
  };

  useEffect(() => {
    refreshEmployeeAndChannel();
    const unSub = api?.on?.('astral:employee-session-changed', (payload: any) => {
      const next = payload?.verified ? payload.session : null;
      setSession(next);
      onSessionChange?.(next);
      if (!next) {
        setBetaChannel(false);
        setDiagnostics(null);
      }
    });
    return () => { unSub?.(); };
  }, []);

  useEffect(() => {
    if (session) {
      loadDiagnostics();
      api?.getPreviewChannel?.().then((ch: any) => {
        if (typeof ch?.previewChannel === 'boolean') setBetaChannel(ch.previewChannel);
      }).catch(() => {});
    }
  }, [session?.employeeId]);

  const formattedCodeValid = useMemo(() => /^\d{6}$/.test(totpCode.trim()), [totpCode]);

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!api?.astralEmployee?.verify) return;

    setErrorMsg('');
    setErrorCode('');
    setVerifying(true);
    try {
      const res = await api.astralEmployee.verify({
        employeeId: employeeId.trim().toUpperCase(),
        code: totpCode.trim(),
      });

      if (res?.success && res?.session) {
        setSession(res.session);
        onSessionChange?.(res.session);
        setTotpCode('');
        showToast(`Accès Bêta déverrouillé pour ${res.session.displayName} (${res.session.grade})`);
      } else {
        setErrorCode(res?.errorCode || '');
        setErrorMsg(res?.error || 'Échec de vérification employé Astral.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Erreur inattendue lors de la vérification.');
    } finally {
      setVerifying(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api?.astralEmployee?.logout?.();
      setSession(null);
      setBetaChannel(false);
      setDiagnostics(null);
      onSessionChange?.(null);
      showToast('Session employé verrouillée — canal Bêta désactivé');
    } catch {}
  };

  const handleToggleBetaChannel = async (val: boolean) => {
    try {
      const res = await api?.setPreviewChannel?.(val);
      if (res?.success) {
        setBetaChannel(Boolean(res.previewChannel));
        showToast(res.previewChannel
          ? 'Canal Préversion (Bêta) activé pour votre poste employé'
          : 'Canal stable rétabli');
        loadDiagnostics();
      } else if (res?.error) {
        setErrorMsg(res.error);
      }
    } catch {}
  };

  const handleCheckBetaUpdates = async () => {
    setCheckingUpdate(true);
    setUpdateMsg('Interrogation de GitHub Releases…');
    try {
      const res = await api?.checkUpdate?.();
      if (res?.updateInfo?.version) {
        setUpdateMsg(`Dernière build détectée sur le canal actif : v${res.updateInfo.version}`);
      } else if (res?.error) {
        setUpdateMsg(`⚠ ${res.error}`);
      } else {
        setUpdateMsg('Aucune version plus récente sur ce canal.');
      }
      loadDiagnostics();
    } catch {
      setUpdateMsg('Erreur lors de la vérification des mises à jour.');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleCopyDiagnostics = async () => {
    if (!diagnostics || !session) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify({ employee: session, diagnostics }, null, 2));
      setCopiedDiag(true);
      setTimeout(() => setCopiedDiag(false), 2000);
    } catch {}
  };

  return (
    <div className="tab-container animate-fade-in" style={{ padding: '24px 32px', maxWidth: 980, margin: '0 auto' }}>
      {notice && (
        <div
          role="status"
          style={{
            marginBottom: 16,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            background: 'var(--surface)',
            border: '1px solid var(--a1)',
            borderRadius: 'var(--r-md)',
            padding: '10px 16px',
            fontSize: 12,
            color: 'var(--text)',
          }}
        >
          <ShieldCheck size={15} style={{ color: 'var(--ok)' }} />
          <span>{notice}</span>
        </div>
      )}

      {/* Header */}
      <div className="page-header" style={{ marginBottom: 22, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h1>Section Bêta · Programme Astral</h1>
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: '0.07em',
                padding: '2px 8px',
                borderRadius: 4,
                textTransform: 'uppercase',
                color: session ? 'var(--ok)' : 'var(--a1)',
                background: session ? 'rgba(52, 211, 153, 0.12)' : 'rgba(var(--a1r), 0.12)',
                border: `1px solid ${session ? 'rgba(52, 211, 153, 0.35)' : 'rgba(var(--a1r), 0.35)'}`,
              }}
            >
              {session ? `${session.grade} · NV.${session.gradeLevel}` : 'EMPLOYÉS ASTRAL UNIQUEMENT'}
            </span>
          </div>
          <p className="sub">
            {session
              ? `Espace expérimental déverrouillé pour ${session.displayName} (${session.employeeId}) — tracé sur Astral Hub.`
              : 'Accès protégé par identifiant employé et code rotatif TOTP (30 s) Astral Hub.'}
          </p>
        </div>

        {session && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleLogout}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <LogOut size={13} />
            Verrouiller la section Bêta
          </button>
        )}
      </div>

      {/* LOCKED VIEW: Astral Employee Verification Gate */}
      {!session ? (
        <div
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--line)',
            borderRadius: 'var(--r-md)',
            padding: 28,
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1.35fr) minmax(240px, 0.85fr)',
            gap: 28,
            alignItems: 'start',
          }}
        >
          <form onSubmit={handleVerifySubmit} className="stack" style={{ gap: 18 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 'var(--r-sm)',
                  background: 'rgba(var(--a1r), 0.12)',
                  border: '1px solid rgba(var(--a1r), 0.3)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Lock size={18} style={{ color: 'var(--a1)' }} />
              </div>
              <div>
                <h2 style={{ fontSize: 15, fontWeight: 600, color: 'var(--text)' }}>
                  Authentification Employé Astral
                </h2>
                <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                  Validation en temps réel via <span style={{ fontFamily: 'var(--mono)' }}>astraltechnologie.fr</span>
                </p>
              </div>
            </div>

            {errorMsg && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 10,
                  padding: '10px 14px',
                  borderRadius: 'var(--r-sm)',
                  background: errorCode === 'rate_limited' ? 'rgba(245, 158, 11, 0.12)' : 'rgba(239, 68, 68, 0.12)',
                  border: `1px solid ${errorCode === 'rate_limited' ? 'rgba(245, 158, 11, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`,
                  color: errorCode === 'rate_limited' ? '#fbbf24' : '#fca5a5',
                  fontSize: 12,
                  lineHeight: 1.45,
                }}
              >
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{errorMsg}</span>
              </div>
            )}

            <div className="stack" style={{ gap: 6 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>
                Identifiant Employé
              </label>
              <input
                type="text"
                value={employeeId}
                onChange={(e) => setEmployeeId(e.target.value.toUpperCase())}
                placeholder="ASTRAL-OMEGA-0001"
                autoComplete="username"
                disabled={verifying}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: 'var(--r-sm)',
                  background: 'var(--bg)',
                  border: '1px solid var(--line)',
                  color: 'var(--text)',
                  fontFamily: 'var(--mono)',
                  fontSize: 13,
                  letterSpacing: '0.04em',
                }}
              />
              <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                Visible sur votre profil officiel Astral : Mon Espace → Profil &amp; Connexions.
              </span>
            </div>

            <div className="stack" style={{ gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>
                  Code rotatif (6 chiffres · 30 s)
                </label>
                <span
                  style={{
                    fontSize: 11,
                    fontFamily: 'var(--mono)',
                    color: totpRemaining <= 5 ? '#fbbf24' : 'var(--muted)',
                  }}
                >
                  Renouvellement dans {totpRemaining}s
                </span>
              </div>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="482910"
                autoComplete="one-time-code"
                disabled={verifying}
                style={{
                  width: '100%',
                  padding: '11px 12px',
                  borderRadius: 'var(--r-sm)',
                  background: 'var(--bg)',
                  border: '1px solid var(--line)',
                  color: 'var(--text)',
                  fontFamily: 'var(--mono)',
                  fontSize: 18,
                  fontWeight: 700,
                  letterSpacing: '0.28em',
                  textAlign: 'center',
                }}
              />
              {/* 30s visual progress bar */}
              <div style={{ height: 3, borderRadius: 2, background: 'var(--line)', overflow: 'hidden' }}>
                <div
                  style={{
                    height: '100%',
                    width: `${Math.round((totpRemaining / 30) * 100)}%`,
                    background: totpRemaining <= 5 ? '#f59e0b' : 'var(--a1)',
                    transition: 'width 0.3s linear',
                  }}
                />
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 4 }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={verifying || !employeeId.trim() || !formattedCodeValid}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 1, justifyContent: 'center' }}
              >
                <KeyRound size={15} />
                <span>{verifying ? 'Vérification auprès d’Astral Hub…' : 'Vérifier & Déverrouiller la section Bêta'}</span>
              </button>
            </div>
          </form>

          {/* Info side card */}
          <div
            style={{
              background: 'var(--bg)',
              border: '1px solid var(--line)',
              borderRadius: 'var(--r-md)',
              padding: 18,
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 8 }}>
              <FlaskConical size={14} style={{ color: 'var(--a1)' }} />
              <span>Ce qui est réservé aux employés</span>
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--muted)', display: 'flex', flexDirection: 'column', gap: 8, lineHeight: 1.45 }}>
              <li>Accès aux préversions et builds expérimentales <strong>Bêta / Prerelease</strong> de Vanguard Core.</li>
              <li>Outils de diagnostic interne (état de l’updater, dossier <code style={{ fontSize: 11 }}>pending/</code> et journaux techniques).</li>
              <li>Traçabilité automatique dans le <strong>Journal de sécurité Astral Hub</strong> (niveau 2 minimum).</li>
              <li>Verrouillage automatique 5 min sur Astral Hub après 5 codes erronés consécutifs.</li>
            </ul>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => api?.openExternal?.('https://www.astraltechnologie.fr')}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 4 }}
            >
              <ExternalLink size={13} />
              Ouvrir mon profil sur Astral Hub
            </button>
          </div>
        </div>
      ) : (
        /* UNLOCKED VIEW */
        <div className="stack" style={{ gap: 20 }}>
          {/* Accreditation Banner */}
          <div
            style={{
              background: 'var(--surface)',
              border: '1px solid rgba(52, 211, 153, 0.35)',
              borderRadius: 'var(--r-md)',
              padding: '18px 22px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 16,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <div
                style={{
                  width: 42,
                  height: 42,
                  borderRadius: 'var(--r-sm)',
                  background: 'rgba(52, 211, 153, 0.14)',
                  border: '1px solid rgba(52, 211, 153, 0.35)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <ShieldCheck size={20} style={{ color: 'var(--ok)' }} />
              </div>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)' }}>
                    {session.displayName}
                  </span>
                  <span style={{ fontSize: 11, fontFamily: 'var(--mono)', color: 'var(--a1)' }}>
                    {session.employeeId}
                  </span>
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 700,
                      padding: '1px 7px',
                      borderRadius: 4,
                      color: 'var(--ok)',
                      background: 'rgba(52, 211, 153, 0.12)',
                      border: '1px solid rgba(52, 211, 153, 0.3)',
                    }}
                  >
                    Grade {session.grade} (Niveau {session.gradeLevel})
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 3 }}>
                  {session.email ? `${session.email} · ` : ''}
                  Authentifié via TOTP Astral Hub {session.verifiedAt ? `le ${new Date(session.verifiedAt).toLocaleString('fr-FR')}` : ''}
                </div>
              </div>
            </div>

            <div style={{ fontSize: 11, color: 'var(--dim)', textAlign: 'right' }}>
              <div>Audit Astral Hub : <strong style={{ color: 'var(--ok)' }}>Enregistré</strong></div>
              <div>Plateforme : <span style={{ fontFamily: 'var(--mono)' }}>{session.platform || 'Vanguard Core — Section Bêta'}</span></div>
            </div>
          </div>

          {/* Beta Release Channel Control */}
          <div
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--line)',
              borderRadius: 'var(--r-md)',
              padding: 22,
              display: 'flex',
              flexDirection: 'column',
              gap: 16,
            }}
          >
            <div className="setting-row" style={{ padding: 0 }}>
              <div className="setting-info">
                <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Sparkles size={14} style={{ color: betaChannel ? 'var(--a1)' : 'var(--muted)' }} />
                  <span>Canal Préversion (Bêta · GitHub Prereleases)</span>
                </div>
                <div className="setting-desc">
                  Autorise Vanguard Core à recevoir et installer les versions de test marquées <strong>prerelease</strong> sur GitHub avant leur publication publique.
                </div>
              </div>
              <div
                className={`sw ${betaChannel ? 'on' : ''}`}
                onClick={() => handleToggleBetaChannel(!betaChannel)}
                role="switch"
                aria-checked={betaChannel}
                tabIndex={0}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', paddingTop: 12, borderTop: '1px solid var(--line)' }}>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {updateMsg || (betaChannel ? 'Canal Bêta actif : prêt à tester les préversions internes.' : 'Canal stable actif même avec l’accès employé déverrouillé.')}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleCheckBetaUpdates}
                disabled={checkingUpdate}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                <RefreshCw size={12} className={checkingUpdate ? 'animate-spin' : ''} />
                {checkingUpdate ? 'Recherche…' : 'Rechercher une version Bêta'}
              </button>
            </div>
          </div>

          {/* Internal Diagnostics Card for Astral Testers */}
          <div
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--line)',
              borderRadius: 'var(--r-md)',
              padding: 22,
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Terminal size={15} style={{ color: 'var(--a1)' }} />
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                  Outils de test &amp; Télémétrie interne
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => api?.astralEmployee?.openLogsFolder?.()}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                >
                  <FolderOpen size={12} />
                  Dossier Logs
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleCopyDiagnostics}
                  disabled={!diagnostics}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                >
                  {copiedDiag ? <Check size={12} style={{ color: 'var(--ok)' }} /> : <Copy size={12} />}
                  {copiedDiag ? 'Copié' : 'Copier JSON'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={loadDiagnostics}
                  disabled={loadingDiag}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                >
                  <RefreshCw size={12} className={loadingDiag ? 'animate-spin' : ''} />
                  Actualiser
                </button>
              </div>
            </div>

            {diagnostics ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
                <div style={{ background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', padding: '10px 12px' }}>
                  <div style={{ fontSize: 10, color: 'var(--dim)', textTransform: 'uppercase' }}>Version locale</div>
                  <div style={{ fontSize: 13, fontFamily: 'var(--mono)', fontWeight: 600, color: 'var(--text)', marginTop: 2 }}>
                    v{diagnostics.appVersion}
                  </div>
                </div>
                <div style={{ background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', padding: '10px 12px' }}>
                  <div style={{ fontSize: 10, color: 'var(--dim)', textTransform: 'uppercase' }}>Canal Préversion</div>
                  <div style={{ fontSize: 13, fontFamily: 'var(--mono)', fontWeight: 600, color: diagnostics.allowPrerelease ? 'var(--ok)' : 'var(--muted)', marginTop: 2 }}>
                    {diagnostics.allowPrerelease ? 'AUTORISÉ' : 'VERROUILLÉ'}
                  </div>
                </div>
                <div style={{ background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', padding: '10px 12px' }}>
                  <div style={{ fontSize: 10, color: 'var(--dim)', textTransform: 'uppercase' }}>Cache pending/</div>
                  <div style={{ fontSize: 12, fontFamily: 'var(--mono)', color: 'var(--text)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {Array.isArray(diagnostics.pendingFiles) && diagnostics.pendingFiles.length > 0
                      ? diagnostics.pendingFiles.join(', ')
                      : 'Vide (propre)'}
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--dim)' }}>Chargement des diagnostics employé…</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

