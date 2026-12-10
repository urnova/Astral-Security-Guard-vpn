import { useState, useEffect, useRef } from 'react';
import {
  Zap,
  Power,
  Eye,
  Cpu,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  BatteryCharging,
  MemoryStick,
  RotateCw,
} from 'lucide-react';
import { useSystem } from '../../context/SystemContext';

const api = (window as any).vanguard;

interface GamingTabProps {
  gamingActive?: boolean;
  currentGame?: string | null;
  onGamingToggle?: (val: boolean) => void;
}

interface PowerPlanOption {
  guid: string;
  name: string;
  active: boolean;
}

function describePowerPlan(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('élev') || lower.includes('high') || lower.includes('ultimate') || lower.includes('optim')) {
    return 'Maintient la puissance maximale en permanence sur secteur.';
  }
  if (lower.includes('écono') || lower.includes('econom') || lower.includes('saver')) {
    return 'Réduit la consommation pour préserver l’autonomie sur batterie.';
  }
  return 'Ajuste automatiquement la puissance selon vos tâches.';
}

export default function GamingTab({
  gamingActive: propGamingActive,
  currentGame: propCurrentGame,
  onGamingToggle,
}: GamingTabProps = {}) {
  const { metrics } = useSystem();
  const [gamingActive, setGamingActive] = useState(propGamingActive ?? false);
  const [hudEnabled, setHudEnabled] = useState(false);
  const [overlayFPS, setOverlayFPS] = useState(true);
  const [overlayCPU, setOverlayCPU] = useState(true);
  const [suspendBg, setSuspendBg] = useState(false);
  const [autoDetect, setAutoDetect] = useState(false);
  const [currentGame, setCurrentGame] = useState<string | null>(propCurrentGame ?? null);
  const [sessionSec, setSessionSec] = useState(0);
  const [detectionProposal, setDetectionProposal] = useState<{ pid: number; name: string } | null>(null);
  const [pmLabelText, setPmLabelText] = useState('Prêt en jeu');
  const [pmTone, setPmTone] = useState<'ok' | 'bad' | 'info'>('info');

  const [powerPlans, setPowerPlans] = useState<PowerPlanOption[]>([]);
  const [isLaptop, setIsLaptop] = useState<boolean | null>(null);
  const [switchingPlan, setSwitchingPlan] = useState(false);

  const [cleaningRam, setCleaningRam] = useState(false);
  const [ramProgress, setRamProgress] = useState(0);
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
      if (typeof res?.isLaptop === 'boolean') {
        setIsLaptop(res.isLaptop);
      }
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
    api.getAutoDetect?.()
      .then((res: any) => {
        if (typeof res?.enabled === 'boolean') {
          setAutoDetect(res.enabled);
        }
      })
      .catch(() => {});

    api.hudGetState?.()
      .then((res: any) => {
        if (typeof res?.active === 'boolean') setHudEnabled(res.active);
        else if (typeof res === 'boolean') setHudEnabled(res);
      })
      .catch(() => {});

    api.getProfile?.()
      .then((p: any) => {
        if (p) {
          if (typeof p.overlayFPS === 'boolean') setOverlayFPS(p.overlayFPS);
          if (typeof p.overlayCPU === 'boolean') setOverlayCPU(p.overlayCPU);
        }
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
      setPmLabelText('Indisponible sur ce PC');
      setPmTone('info');
    } else if (status === 'Capture en cours') {
      setPmLabelText(`Actif · ${res.gameProcessName || 'Jeu'}`);
      setPmTone('ok');
    } else if (status.includes('bloqué')) {
      setPmLabelText('Bloqué par un anti-triche');
      setPmTone('bad');
    } else if (status.includes('refus')) {
      setPmLabelText('Droits Administrateur requis');
      setPmTone('bad');
    } else {
      setPmLabelText('Prêt dès lancement d’un jeu');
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
          ? 'Boost temporaire activé : la priorité système est donnée à votre jeu en cours.'
          : res?.success
          ? 'Boost désactivé : vos réglages Windows précédents sont rétablis.'
          : 'Boost désactivé.',
        'success'
      );
      loadPowerPlans();
    } catch (e: any) {
      flash(e?.message || 'Impossible de modifier le Boost.', 'error');
    }
  };

  const handleSelectPowerPlan = async (plan: PowerPlanOption) => {
    if (switchingPlan) return;
    setSwitchingPlan(true);
    try {
      const res = await api?.setPowerPlan?.(plan.guid);
      if (res?.success) {
        setPowerPlans((prev) => prev.map((p) => ({ ...p, active: p.guid === plan.guid })));
        flash(`Mode d'alimentation appliqué : ${plan.name}`, 'success');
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
    setRamProgress(15);
    const stepTimer = setInterval(() => {
      setRamProgress((p) => (p < 85 ? p + 12 : p));
    }, 140);

    try {
      const res = await api?.cleanRam?.();
      clearInterval(stepTimer);
      setRamProgress(100);

      if (res?.success) {
        const msg = res.message || (res.freedFormatted ? `${res.freedFormatted} de mémoire libérés.` : 'Mémoire vive optimisée.');
        setRamNotice(msg);
        flash(msg, 'success');
      } else {
        flash(res?.error || res?.message || 'Impossible d’optimiser la RAM.', 'error');
      }
    } catch (e: any) {
      clearInterval(stepTimer);
      flash(e?.message || 'Erreur lors de la libération mémoire.', 'error');
    } finally {
      setTimeout(() => {
        setCleaningRam(false);
        setRamProgress(0);
      }, 450);
    }
  };

  const toggleSetting = async (key: string, val: boolean) => {
    try {
      await api?.setGamingSetting?.({ key, value: val });
      if (key === 'suspendBg') {
        await api?.suspendBrowsers?.(val);
        flash(
          val
            ? 'Navigateurs mis en priorité réduite.'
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
  const ringR = 52;
  const ringCirc = 2 * Math.PI * ringR;
  const displayPct = cleaningRam ? ramProgress : ramPct;

  return (
    <div className="page-scroll">
      <div className="page" style={{ paddingBottom: 40 }}>
        {/* En-tête sans boutons superflus */}
        <div className="page-header">
          <div>
            <h1>Performance & Boost PC</h1>
            <p className="sub">Optimisez la réactivité pendant vos sessions, libérez la mémoire vive et gérez l’énergie Windows.</p>
          </div>
          {gamingActive && (
            <span className="chip ok">
              {currentGame ? `Boost actif · ${currentGame}` : 'Boost actif'}
            </span>
          )}
        </div>

        {/* Notice */}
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
              Application détectée : <b>{detectionProposal.name}</b>. Activer le Boost temporaire ?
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
              Activer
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

        {/* Bloc principal : Boost session + Mémoire vive animée */}
        <div className="grid g12" style={{ gap: 16, marginBottom: 18 }}>
          <div
            className="card card-p-lg card-hero"
            style={{
              padding: 24,
              background: gamingActive
                ? 'linear-gradient(145deg, rgba(104,184,148,0.12) 0%, var(--surface) 70%)'
                : 'linear-gradient(145deg, rgba(var(--a1r),0.09) 0%, var(--surface) 70%)',
              borderColor: gamingActive ? 'rgba(104,184,148,0.4)' : 'rgba(var(--a1r),0.28)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: 16,
            }}
          >
            <div>
              <span className={`chip ${gamingActive ? 'ok' : ''}`} style={{ marginBottom: 10 }}>
                <Zap size={11} /> BOOST DE SESSION TEMPORAIRE
              </span>
              <h2 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 800, color: 'var(--fg-1)' }}>
                {gamingActive ? 'Boost de session activé' : 'Boost instantané pour vos jeux'}
              </h2>
              <p style={{ margin: '0 0 10px', fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.55 }}>
                Priorise le jeu actif (CPU, gestion d’énergie optimale, réduction des processus en arrière-plan) et rétablit automatiquement votre PC à la fermeture.
              </p>

              {gamingActive && (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--ok)', fontWeight: 600 }}>
                  <span className="chip ok" style={{ fontSize: 10.5 }}><Clock size={11} /> {fmtDuration(sessionSec)}</span>
                  <span className="chip ok" style={{ fontSize: 10.5 }}><Cpu size={11} /> Priorité CPU active</span>
                  {currentGame && <span className="chip ok" style={{ fontSize: 10.5 }}>{currentGame}</span>}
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
              <span>{gamingActive ? 'Arrêter le Boost' : 'Activer le Boost'}</span>
            </button>
          </div>

          {/* Mémoire vive avec anneau animé */}
          <div className="card card-p-lg" style={{ padding: 22, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                <MemoryStick size={15} style={{ color: 'var(--a1)' }} />
                <span>Mémoire vive (RAM)</span>
              </div>
              <span className={`chip ${ramPct > 85 ? 'bad' : ramPct > 70 ? 'warn' : 'ok'}`}>{ramPct}%</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
              <div className={cleaningRam ? 'ring scanning' : 'ring'} style={{ width: 118, height: 118, flexShrink: 0 }}>
                <svg className="ring-gauge-svg" viewBox="0 0 124 124">
                  <circle className="bg-c" cx="62" cy="62" r={ringR} strokeWidth="9" />
                  <circle
                    className="fg-c"
                    cx="62"
                    cy="62"
                    r={ringR}
                    strokeWidth="9"
                    stroke={cleaningRam ? 'var(--a1)' : ramPct > 85 ? 'var(--bad)' : ramPct > 70 ? 'var(--warn)' : 'var(--a1)'}
                    strokeDasharray={ringCirc}
                    strokeDashoffset={ringCirc * (1 - Math.min(1, Math.max(0.05, displayPct / 100)))}
                    style={{ transition: 'stroke-dashoffset 0.25s ease' }}
                  />
                </svg>
                <div className="center">
                  {cleaningRam ? (
                    <RotateCw size={22} className="spin" style={{ color: 'var(--a1)' }} />
                  ) : (
                    <div>
                      <div style={{ fontSize: 19, fontWeight: 800, color: 'var(--fg-1)' }}>{ramPct}%</div>
                      <div style={{ fontSize: 10, color: 'var(--muted)' }}>occupée</div>
                    </div>
                  )}
                </div>
              </div>

              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg-1)', marginBottom: 4 }}>
                  {ramTotal > 0 ? `${ramUsed.toFixed(1)} Go / ${ramTotal.toFixed(1)} Go` : 'Lecture mémoire…'}
                </div>
                <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', lineHeight: 1.45 }}>
                  Libère la mémoire gardée inutilement par les applications en veille.
                </p>
                {ramNotice && (
                  <div style={{ marginTop: 6, fontSize: 12, color: 'var(--ok)', fontWeight: 600 }}>
                    {ramNotice}
                  </div>
                )}
              </div>
            </div>

            <button type="button" className="btn btn-primary" onClick={handleCleanRam} disabled={cleaningRam} style={{ justifyContent: 'center' }}>
              {cleaningRam ? (
                <>
                  <RotateCw size={14} className="spin" />
                  <span>Optimisation en cours ({ramProgress}%)…</span>
                </>
              ) : (
                <>
                  <Sparkles size={14} />
                  <span>Libérer la mémoire maintenant</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Profil d'alimentation Windows global : sélecteur uniquement sur PC portable */}
        <div className="card card-p-lg" style={{ padding: 20, marginBottom: 18 }}>
          <div style={{ marginBottom: 12 }}>
            <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
              <BatteryCharging size={15} style={{ color: 'var(--a1)' }} />
              <span>
                {isLaptop === false
                  ? 'Alimentation système (PC de bureau)'
                  : 'Alimentation globale de Windows (PC portable)'}
              </span>
            </div>
            <p className="sub" style={{ marginTop: 3 }}>
              {isLaptop === false
                ? 'Le sélecteur d’économie d’énergie est réservé aux PC portables sur batterie. Votre tour reste automatiquement réglée sur les performances maximales.'
                : 'Définit le profil d’énergie constant de votre PC portable hors session de jeu.'}
            </p>
          </div>

          {isLaptop === false ? (
            <div
              style={{
                padding: '12px 16px',
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--ok)',
                background: 'rgba(var(--okr, 34, 197, 94), 0.08)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <CheckCircle2 size={17} style={{ color: 'var(--ok)', flexShrink: 0 }} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--fg-1)' }}>
                    Performances maximales actives automatiquement
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    Profil Windows actif : {powerPlans.find((p) => p.active)?.name || 'Haute performance'}
                  </div>
                </div>
              </div>
              <span className="chip ok" style={{ fontSize: 10.5 }}>PC Tour · Auto-Optimal</span>
            </div>
          ) : powerPlans.length === 0 ? (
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
                    padding: '14px 16px',
                    borderRadius: 'var(--r-md)',
                    border: plan.active ? '1px solid var(--a1)' : '1px solid var(--line)',
                    background: plan.active ? 'rgba(var(--a1r), 0.12)' : 'rgba(255,255,255,0.02)',
                    cursor: switchingPlan ? 'wait' : 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                    <b style={{ fontSize: 13.5, color: plan.active ? 'var(--a1)' : 'var(--fg-1)' }}>{plan.name}</b>
                    {plan.active && <span className="chip ok" style={{ fontSize: 10 }}>Actif</span>}
                  </div>
                  <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>{describePowerPlan(plan.name)}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 3 options rapides avec descriptions courtes */}
        <div className="grid g3" style={{ gap: 14 }}>
          <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13 }}>
                <Eye size={15} style={{ color: 'var(--a1)' }} />
                <span>Compteur FPS</span>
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
            <p style={{ margin: 0, fontSize: 11.5, color: 'var(--muted)' }}>
              Affiche vos FPS en jeu (<code>Ctrl+Maj+O</code>).
            </p>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-xs"
                style={{
                  background: overlayFPS ? 'rgba(var(--a1r), 0.14)' : 'rgba(255,255,255,0.03)',
                  color: overlayFPS ? 'var(--a1)' : 'var(--muted)',
                  border: `1px solid ${overlayFPS ? 'rgba(var(--a1r), 0.35)' : 'var(--line)'}`,
                }}
                onClick={async () => {
                  const next = !overlayFPS;
                  setOverlayFPS(next);
                  await api?.saveUserProfile?.({ overlayFPS: next });
                }}
              >
                FPS & 1% Low
              </button>
              <button
                type="button"
                className="btn btn-xs"
                style={{
                  background: overlayCPU ? 'rgba(var(--a1r), 0.14)' : 'rgba(255,255,255,0.03)',
                  color: overlayCPU ? 'var(--a1)' : 'var(--muted)',
                  border: `1px solid ${overlayCPU ? 'rgba(var(--a1r), 0.35)' : 'var(--line)'}`,
                }}
                onClick={async () => {
                  const next = !overlayCPU;
                  setOverlayCPU(next);
                  await api?.saveUserProfile?.({ overlayCPU: next });
                }}
              >
                CPU / GPU / RAM
              </button>
            </div>
            <span style={{ fontSize: 11, fontWeight: 600, color: pmTone === 'ok' ? 'var(--ok)' : pmTone === 'bad' ? 'var(--bad)' : 'var(--a1)' }}>
              {pmLabelText}
            </span>
          </div>

          <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13 }}>
                <Cpu size={15} style={{ color: 'var(--a1)' }} />
                <span>Navigateurs discrets</span>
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
            <p style={{ margin: 0, fontSize: 11.5, color: 'var(--muted)' }}>
              Allège Chrome, Edge et Firefox sans fermer vos onglets.
            </p>
            <span style={{ fontSize: 11, color: suspendBg ? 'var(--warn)' : 'var(--muted)', fontWeight: 600 }}>
              {suspendBg ? 'Actif' : 'Normal'}
            </span>
          </div>

          <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13 }}>
                <Zap size={15} style={{ color: 'var(--a1)' }} />
                <span>Détection des jeux</span>
              </div>
              <label className="toggle">
                <input
                  id="autodetect-toggle"
                  type="checkbox"
                  checked={autoDetect}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setAutoDetect(checked);
                    toggleSetting('autoDetect', checked);
                    api?.setAutoDetect?.(checked);
                  }}
                />
                <span className="toggle-track" />
                <span className="toggle-thumb" />
              </label>
            </div>
            <p style={{ margin: 0, fontSize: 11.5, color: 'var(--muted)' }}>
              Active automatiquement le Boost dès qu’un jeu de votre Bibliothèque démarre (notification en bas à droite).
            </p>
            <span style={{ fontSize: 11, color: autoDetect ? 'var(--ok)' : 'var(--muted)', fontWeight: 600 }}>
              {autoDetect ? 'Activée' : 'Désactivée'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
