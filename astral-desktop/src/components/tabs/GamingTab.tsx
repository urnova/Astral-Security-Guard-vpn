import { useState, useEffect, useRef } from 'react';
import {
  Zap,
  Power,
  Eye,
  Cpu,
  Clock,
  Gamepad2,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  BatteryCharging,
  MemoryStick,
  ArrowRight,
} from 'lucide-react';
import { useSystem } from '../../context/SystemContext';

const api = (window as any).vanguard;

interface GamingTabProps {
  gamingActive?: boolean;
  currentGame?: string | null;
  onGamingToggle?: (val: boolean) => void;
  onOpenLibrary?: () => void;
}

interface PowerPlanOption {
  guid: string;
  name: string;
  active: boolean;
}

const POWER_PLAN_DESCRIPTIONS: Record<string, string> = {
  balanced: 'Adapte automatiquement la puissance selon vos activités pour rester silencieux et économique.',
  high: 'Garde le processeur à pleine réactivité pour éviter les ralentissements dans les tâches lourdes ou les jeux.',
  power: 'Réduit la consommation au minimum pour préserver la batterie sur ordinateur portable.',
};

function describePowerPlan(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('élevé') || lower.includes('high') || lower.includes('ultimate') || lower.includes('optim')) {
    return POWER_PLAN_DESCRIPTIONS.high;
  }
  if (lower.includes('économie') || lower.includes('saver')) {
    return POWER_PLAN_DESCRIPTIONS.power;
  }
  return POWER_PLAN_DESCRIPTIONS.balanced;
}

export default function GamingTab({
  gamingActive: propGamingActive,
  currentGame: propCurrentGame,
  onGamingToggle,
  onOpenLibrary,
}: GamingTabProps = {}) {
  const { metrics } = useSystem();
  const [gamingActive, setGamingActive] = useState(propGamingActive ?? false);
  const [hudEnabled, setHudEnabled] = useState(false);
  const [suspendBg, setSuspendBg] = useState(false);
  const [autoDetect, setAutoDetect] = useState(false);
  const [currentGame, setCurrentGame] = useState<string | null>(propCurrentGame ?? null);
  const [sessionSec, setSessionSec] = useState(0);
  const [detectionProposal, setDetectionProposal] = useState<{ pid: number; name: string } | null>(null);
  const [pmLabelText, setPmLabelText] = useState('Prêt pour la mesure en jeu');
  const [pmTone, setPmTone] = useState<'ok' | 'bad' | 'info'>('info');

  const [powerPlans, setPowerPlans] = useState<PowerPlanOption[]>([]);
  const [switchingPlan, setSwitchingPlan] = useState(false);
  const [cleaningRam, setCleaningRam] = useState(false);
  const [ramNotice, setRamNotice] = useState<string | null>(null);

  const [notice, setNotice] = useState('');
  const [noticeType, setNoticeType] = useState<'info' | 'success' | 'error'>('info');
  const sessionTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (propGamingActive !== undefined) setGamingActive(propGamingActive);
  }, [propGamingActive]);

  useEffect(() => {
    if (propCurrentGame !== undefined) setCurrentGame(propCurrentGame);
  }, [propCurrentGame]);

  useEffect(() => {
    if (gamingActive) {
      sessionTimerRef.current = setInterval(() => setSessionSec((s) => s + 1), 1000);
    } else {
      if (sessionTimerRef.current) clearInterval(sessionTimerRef.current);
      setSessionSec(0);
    }
    return () => {
      if (sessionTimerRef.current) clearInterval(sessionTimerRef.current);
    };
  }, [gamingActive]);

  const loadPowerPlans = async () => {
    try {
      const res = await api?.getPowerPlans?.();
      if (res?.success && Array.isArray(res.plans)) {
        setPowerPlans(res.plans);
      }
    } catch {}
  };

  useEffect(() => {
    if (!api) return;

    api.getGamingStatus?.()
      .then((s: any) => {
        if (s) {
          setGamingActive(Boolean(s.gamingModeActive || s.active));
          if (s.currentGame) setCurrentGame(s.currentGame);
        }
      })
      .catch(() => {});

    api.getGamingSettings?.()
      .then((res: any) => {
        if (res?.settings) {
          setHudEnabled(Boolean(res.settings.hudEnabled));
          setSuspendBg(Boolean(res.settings.suspendBg));
          setAutoDetect(Boolean(res.settings.autoDetect));
        }
      })
      .catch(() => {});

    api.hudGetState?.()
      .then((res: any) => {
        if (typeof res?.active === 'boolean') setHudEnabled(res.active);
        else if (typeof res === 'boolean') setHudEnabled(res);
      })
      .catch(() => {});

    api.getPresentMonStatus?.()
      .then((res: any) => syncPm(res))
      .catch(() => {});

    loadPowerPlans();

    const c1 = api.on?.('gaming:game-started', (d: any) => {
      setCurrentGame(d?.gameName || null);
      setGamingActive(true);
    });
    const c2 = api.on?.('gaming:game-stopped', () => {
      setCurrentGame(null);
    });
    const c3 = api.on?.('hud:state-changed', (d: any) => {
      if (typeof d?.active === 'boolean') setHudEnabled(d.active);
      else if (typeof d?.enabled === 'boolean') setHudEnabled(d.enabled);
    });
    const c4 = api.on?.('gaming-event', (d: any) => {
      if (d?.type === 'detection-proposal' && d?.pid && d?.name) {
        setDetectionProposal((prev) => (prev?.pid === d.pid ? prev : { pid: d.pid, name: d.name }));
      }
      if (d?.type === 'presentmon-status') syncPm(d);
      if (d?.type === 'mode-changed' && d?.state === 'finished') setDetectionProposal(null);
    });

    return () => {
      c1?.();
      c2?.();
      c3?.();
      c4?.();
    };
  }, []);

  const syncPm = (res: any) => {
    if (!res) return;
    const status = String(res.status || res.currentStatus || '');
    if (!res.isAvailable) {
      setPmLabelText('Compteur FPS indisponible sur ce PC');
      setPmTone('info');
    } else if (status === 'Capture en cours') {
      setPmLabelText(`Mesure en direct : ${res.gameProcessName || 'jeu actif'}`);
      setPmTone('ok');
    } else if (status.includes('bloqué') || status.includes('refusé')) {
      setPmLabelText('Mesure bloquée par un logiciel anti-triche');
      setPmTone('bad');
    } else {
      setPmLabelText('Prêt : se déclenche dès qu’un jeu démarre');
      setPmTone('info');
    }
  };

  const flash = (msg: string, type: 'info' | 'success' | 'error' = 'info') => {
    setNotice(msg);
    setNoticeType(type);
    setTimeout(() => setNotice(''), 4000);
  };

  const toggleGaming = async () => {
    const next = !gamingActive;
    setGamingActive(next);
    onGamingToggle?.(next);
    if (!next) {
      setSuspendBg(false);
      api?.suspendBrowsers?.(false);
    }
    try {
      const res: any = await api?.setGamingMode?.({ enabled: next });
      flash(
        next
          ? 'Mode Performance activé : votre PC privilégie votre jeu ou application active.'
          : res?.success
          ? 'Mode Performance désactivé : vos réglages habituels ont été restaurés.'
          : 'Mode Performance désactivé.',
        'success'
      );
      loadPowerPlans();
    } catch (e: any) {
      flash(e?.message || 'Impossible de modifier le mode Performance.', 'error');
    }
  };

  const handleSelectPowerPlan = async (plan: PowerPlanOption) => {
    if (switchingPlan) return;
    setSwitchingPlan(true);
    try {
      const res = await api?.setPowerPlan?.(plan.guid);
      if (res?.success) {
        setPowerPlans((prev) => prev.map((p) => ({ ...p, active: p.guid === plan.guid })));
        flash(`Mode d'alimentation activé : ${plan.name}`, 'success');
      } else {
        flash(res?.error || 'Impossible de changer le mode d’alimentation.', 'error');
      }
    } catch (e: any) {
      flash(e?.message || 'Erreur alimentation Windows.', 'error');
    } finally {
      setSwitchingPlan(false);
    }
  };

  const handleCleanRam = async () => {
    if (cleaningRam) return;
    setCleaningRam(true);
    setRamNotice(null);
    try {
      const res = await api?.cleanRam?.();
      if (res?.success) {
        const msg = res.freedFormatted
          ? `${res.freedFormatted} de mémoire libérés immédiatement.`
          : 'Mémoire vive optimisée.';
        setRamNotice(msg);
        flash(msg, 'success');
      } else {
        flash(res?.error || 'Impossible d’optimiser la RAM.', 'error');
      }
    } catch (e: any) {
      flash(e?.message || 'Erreur lors de la libération mémoire.', 'error');
    } finally {
      setCleaningRam(false);
    }
  };

  const toggleSetting = async (key: string, val: boolean) => {
    try {
      await api?.setGamingSetting?.({ key, value: val });
      if (key === 'suspendBg') {
        await api?.suspendBrowsers?.(val);
        flash(
          val
            ? 'Les navigateurs en arrière-plan consomment désormais moins de processeur.'
            : 'Priorité normale rétablie pour vos navigateurs.',
          'success'
        );
      }
    } catch {}
  };

  const fmtDuration = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m} min ${s.toString().padStart(2, '0')} s`;
  };

  const ramPct = Math.round(metrics?.ramPercent ?? 0);
  const ramUsed = metrics?.ramUsed ?? 0;
  const ramTotal = metrics?.ramTotal ?? 0;

  return (
    <div className="page-scroll">
      <div className="page" style={{ paddingBottom: 40 }}>
        {/* En-tête */}
        <div className="page-header">
          <div>
            <h1>Performance & Boost PC</h1>
            <p className="sub">Optimisez la réactivité de Windows, libérez la mémoire vive et configurez vos outils en jeu.</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className={`chip ${gamingActive ? 'ok' : ''}`}>
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: gamingActive ? 'var(--ok)' : 'var(--muted)',
                }}
              />
              {gamingActive ? (currentGame ? `Boost actif · ${currentGame}` : 'BOOST ACTIF') : 'MODE NORMAL'}
            </span>
            {onOpenLibrary && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenLibrary}>
                <Gamepad2 size={14} />
                <span>Bibliothèque Jeux</span>
                <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>

        {/* Message retour */}
        {notice && (
          <div
            style={{
              marginBottom: 16,
              padding: '10px 14px',
              borderRadius: 'var(--r-sm)',
              background:
                noticeType === 'error'
                  ? 'rgba(223,133,133,0.1)'
                  : noticeType === 'success'
                  ? 'rgba(104,184,148,0.1)'
                  : 'rgba(var(--a1r),0.1)',
              border: `1px solid ${
                noticeType === 'error'
                  ? 'rgba(223,133,133,0.35)'
                  : noticeType === 'success'
                  ? 'rgba(104,184,148,0.35)'
                  : 'rgba(var(--a1r),0.3)'
              }`,
              color: noticeType === 'error' ? 'var(--bad)' : noticeType === 'success' ? 'var(--ok)' : 'var(--a1)',
              fontSize: 12.5,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            {noticeType === 'error' ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
            <span>{notice}</span>
          </div>
        )}

        {/* Proposition jeu détecté */}
        {detectionProposal && (
          <div
            className="card"
            style={{
              marginBottom: 16,
              padding: '12px 16px',
              borderColor: 'rgba(var(--a1r), 0.45)',
              background: 'rgba(var(--a1r), 0.08)',
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <Sparkles size={16} style={{ color: 'var(--a1)' }} />
            <span style={{ flex: 1, fontSize: 13 }}>
              Jeu ou application détectée : <b>{detectionProposal.name}</b>. Voulez-vous activer le Boost Performance ?
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={async () => {
                await api?.confirmDetection?.(detectionProposal);
                setGamingActive(true);
                setDetectionProposal(null);
                flash(`Boost activé pour ${detectionProposal.name}.`, 'success');
              }}
            >
              Activer le Boost
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={async () => {
                await api?.rejectDetection?.();
                setDetectionProposal(null);
              }}
            >
              Ignorer
            </button>
          </div>
        )}

        {/* Bloc principal Boost + Mémoire vive */}
        <div className="grid g12" style={{ gap: 16, marginBottom: 18 }}>
          {/* Mode Boost PC */}
          <div
            className="card card-p-lg card-hero"
            style={{
              padding: 24,
              background: gamingActive
                ? 'linear-gradient(145deg, rgba(104,184,148,0.12) 0%, var(--surface) 70%)'
                : 'linear-gradient(145deg, rgba(var(--a1r),0.1) 0%, var(--surface) 70%)',
              borderColor: gamingActive ? 'rgba(104,184,148,0.4)' : 'rgba(var(--a1r),0.3)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: 16,
            }}
          >
            <div>
              <span className={`chip ${gamingActive ? 'ok' : ''}`} style={{ marginBottom: 10 }}>
                <Zap size={11} /> BOOST SYSTEME
              </span>
              <h2 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 800, color: 'var(--fg-1)' }}>
                {gamingActive ? 'Votre PC est en mode haute réactivité' : 'Accélérez votre PC en un clic'}
              </h2>
              <p style={{ margin: '0 0 12px', fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.55 }}>
                Donne automatiquement la priorité processeur à votre application ou jeu au premier plan et bascule Windows vers un profil plus réactif. Tout redevient normal dès que vous le coupez.
              </p>

              {gamingActive && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 12, color: 'var(--ok)', fontWeight: 600 }}>
                  <Clock size={14} />
                  <span>Session active : {fmtDuration(sessionSec)}</span>
                  {currentGame && <span>· {currentGame}</span>}
                </div>
              )}
            </div>

            <button
              type="button"
              id="gaming-toggle-btn"
              className={`btn ${gamingActive ? 'btn-danger' : 'btn-primary'}`}
              onClick={toggleGaming}
              style={{ alignSelf: 'flex-start', padding: '11px 22px' }}
            >
              <Power size={15} />
              <span>{gamingActive ? 'Désactiver et restaurer' : 'Activer le Boost Performance'}</span>
            </button>
          </div>

          {/* Mémoire vive & Libération rapide */}
          <div className="card card-p-lg" style={{ padding: 22, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 14 }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                  <MemoryStick size={15} style={{ color: 'var(--a1)' }} />
                  <span>Mémoire vive (RAM)</span>
                </div>
                <span className={`chip ${ramPct > 85 ? 'bad' : ramPct > 70 ? 'warn' : 'ok'}`}>{ramPct}% utilisée</span>
              </div>

              <div style={{ fontSize: 13, color: 'var(--fg-1)', fontWeight: 600, marginBottom: 8 }}>
                {ramTotal > 0 ? `${ramUsed.toFixed(1)} Go utilisés sur ${ramTotal.toFixed(1)} Go` : 'Lecture de la mémoire…'}
              </div>

              <div className="bar" style={{ height: 8, marginBottom: 12 }}>
                <i
                  style={{
                    width: `${Math.min(100, ramPct)}%`,
                    background: ramPct > 85 ? 'var(--bad)' : ramPct > 70 ? 'var(--warn)' : 'var(--a1)',
                  }}
                />
              </div>

              <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                Vide les données inactives gardées en mémoire par les programmes ouverts, sans fermer vos fenêtres ni vos fichiers en cours.
              </p>

              {ramNotice && (
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--ok)', fontWeight: 600 }}>
                  {ramNotice}
                </div>
              )}
            </div>

            <button type="button" className="btn btn-primary" onClick={handleCleanRam} disabled={cleaningRam} style={{ justifyContent: 'center' }}>
              <Sparkles size={14} />
              <span>{cleaningRam ? 'Optimisation de la RAM…' : 'Libérer la mémoire maintenant'}</span>
            </button>
          </div>
        </div>

        {/* Profils d'alimentation Windows réels */}
        <div className="card card-p-lg" style={{ padding: 22, marginBottom: 18 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
            <div>
              <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                <BatteryCharging size={15} style={{ color: 'var(--a1)' }} />
                <span>Profil d’alimentation Windows</span>
              </div>
              <p className="sub" style={{ marginTop: 4 }}>
                Choisissez comment votre ordinateur gère sa puissance et sa consommation électrique.
              </p>
            </div>
          </div>

          {powerPlans.length === 0 ? (
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>Chargement des modes d’alimentation…</div>
          ) : (
            <div className="grid g3" style={{ gap: 12 }}>
              {powerPlans.map((plan) => (
                <button
                  key={plan.guid}
                  type="button"
                  disabled={switchingPlan}
                  onClick={() => handleSelectPowerPlan(plan)}
                  style={{
                    textAlign: 'left',
                    padding: 16,
                    borderRadius: 'var(--r-md)',
                    border: plan.active ? '1px solid var(--a1)' : '1px solid var(--line)',
                    background: plan.active ? 'rgba(var(--a1r), 0.12)' : 'rgba(255,255,255,0.02)',
                    cursor: switchingPlan ? 'wait' : 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                    <b style={{ fontSize: 13.5, color: plan.active ? 'var(--a1)' : 'var(--fg-1)' }}>{plan.name}</b>
                    {plan.active && <span className="chip ok" style={{ fontSize: 10 }}>Actif</span>}
                  </div>
                  <span style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.45 }}>
                    {describePowerPlan(plan.name)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 3 outils complémentaires : Overlay FPS, Navigateurs discrets, Détection auto */}
        <div className="grid g3" style={{ gap: 14 }}>
          <div className="card card-p-lg" style={{ padding: 18, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13.5 }}>
                  <Eye size={15} style={{ color: 'var(--a1)' }} />
                  <span>Compteur FPS à l’écran</span>
                </div>
                <label className="toggle">
                  <input
                    id="hud-toggle"
                    type="checkbox"
                    checked={hudEnabled}
                    onChange={async () => {
                      const res: any = await api?.hudToggle?.();
                      if (typeof res?.active === 'boolean') setHudEnabled(res.active);
                    }}
                  />
                  <span className="toggle-track" />
                  <span className="toggle-thumb" />
                </label>
              </div>
              <p style={{ margin: '0 0 8px', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                Affiche vos images par seconde (FPS), processeur et mémoire directement en jeu (raccourci <code>Ctrl+Maj+O</code>).
              </p>
            </div>
            <span style={{ fontSize: 11, fontWeight: 600, color: pmTone === 'ok' ? 'var(--ok)' : pmTone === 'bad' ? 'var(--bad)' : 'var(--a1)' }}>
              {pmLabelText}
            </span>
          </div>

          <div className="card card-p-lg" style={{ padding: 18, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13.5 }}>
                  <Cpu size={15} style={{ color: 'var(--a1)' }} />
                  <span>Alléger les navigateurs</span>
                </div>
                <label className="toggle">
                  <input
                    id="suspend-bg-toggle"
                    type="checkbox"
                    checked={suspendBg}
                    onChange={(e) => {
                      setSuspendBg(e.target.checked);
                      toggleSetting('suspendBg', e.target.checked);
                    }}
                  />
                  <span className="toggle-track" />
                  <span className="toggle-thumb" />
                </label>
              </div>
              <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                Réduit l’activité processeur de Chrome, Edge et Firefox pendant vos tâches lourdes, sans fermer vos onglets ouverts.
              </p>
            </div>
            <span style={{ fontSize: 11, color: suspendBg ? 'var(--warn)' : 'var(--muted)', fontWeight: 600 }}>
              {suspendBg ? 'Priorité réduite activée' : 'Priorité normale'}
            </span>
          </div>

          <div className="card card-p-lg" style={{ padding: 18, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13.5 }}>
                  <Zap size={15} style={{ color: 'var(--a1)' }} />
                  <span>Détection des jeux lancés</span>
                </div>
                <label className="toggle">
                  <input
                    id="autodetect-toggle"
                    type="checkbox"
                    checked={autoDetect}
                    onChange={(e) => {
                      setAutoDetect(e.target.checked);
                      toggleSetting('autoDetect', e.target.checked);
                    }}
                  />
                  <span className="toggle-track" />
                  <span className="toggle-thumb" />
                </label>
              </div>
              <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                Repère quand un jeu démarre et vous propose d’activer le Boost Performance avec votre accord.
              </p>
            </div>
            <span style={{ fontSize: 11, color: autoDetect ? 'var(--ok)' : 'var(--muted)', fontWeight: 600 }}>
              {autoDetect ? 'Détection active' : 'Désactivée'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
