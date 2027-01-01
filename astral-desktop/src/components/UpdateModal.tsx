import { useState, useEffect } from 'react';
import { Download, AlertTriangle, CheckCircle2, X, ShieldAlert, RefreshCw, Minus } from 'lucide-react';

const api = (window as any).vanguard;

interface UpdateModalProps {
  info: {
    version?:      string;
    releaseDate?:  string;
    releaseNotes?: string;
  };
  onClose:                () => void;
  onMinimizeToBackground?: () => void;
  gamingActive?:          boolean;
}

export default function UpdateModal({ info, onClose, onMinimizeToBackground, gamingActive = false }: UpdateModalProps) {
  const [updaterState, setUpdaterState]   = useState<any>(null);
  const [downloading, setDownloading]     = useState(false);
  const [installing, setInstalling]       = useState(false);
  const [downloadError, setDownloadError] = useState('');

  useEffect(() => {
    if (!api) return;

    api.getUpdaterState?.().then((st: any) => {
      if (st) setUpdaterState(st);
    });

    const cleanup = api.on?.('updater:state-changed', (st: any) => {
      if (!st) return;
      setUpdaterState(st);
      if (st.status === 'downloading') {
        setDownloading(true);
        setDownloadError('');
      } else if (st.status === 'downloaded') {
        setDownloading(false);
        if (st.installStage === 'failed') {
          setInstalling(false);
          setDownloadError(st.installError || 'La préparation de la fermeture a échoué.');
        } else {
          setDownloadError('');
        }
      } else if (st.status === 'installing') {
        setInstalling(true);
      } else if (st.status === 'error') {
        setDownloading(false);
        setInstalling(false);
        setDownloadError(st.error || 'Erreur lors du traitement de la mise à jour.');
      }
    });

    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }, []);

  const handleStartDownload = async () => {
    if (!api) return;
    setDownloading(true);
    setDownloadError('');
    try {
      const res = await api.downloadUpdate?.();
      if (!res?.success && res?.error) {
        setDownloadError(res.error);
        setDownloading(false);
      }
    } catch (err: any) {
      setDownloadError(err.message || 'Échec de connexion au serveur.');
      setDownloading(false);
    }
  };

  const handleDefer = async () => {
    if (api && typeof api.deferUpdate === 'function') {
      await api.deferUpdate();
    }
    onClose();
  };

  const handleOpenFolder = async () => {
    if (api && typeof api.openInstallerFolder === 'function') {
      await api.openInstallerFolder();
    }
  };

  const handleInstallNow = async (forceDuringGame = false) => {
    if (!api) return;
    setInstalling(true);
    setDownloadError('');
    try {
      const res = await api.installUpdate?.({ forceDuringGame: Boolean(forceDuringGame || gamingActive) });
      if (res && res.success === false) {
        setInstalling(false);
        setDownloadError(res.error || 'La préparation de la fermeture a échoué.');
      }
    } catch (err: any) {
      setInstalling(false);
      setDownloadError(err?.message || 'Erreur lors du déclenchement de la mise à jour.');
    }
  };

  const handleMinimize = () => {
    if (onMinimizeToBackground) {
      onMinimizeToBackground();
    } else {
      onClose();
    }
  };

  const progress     = updaterState?.progressPercent || 0;
  const currentVer   = updaterState?.currentVersion || '2.0.1';
  const targetVer    = info?.version || '';
  const isDownloaded = updaterState?.status === 'downloaded';
  const isInstalling = installing || updaterState?.status === 'installing';
  const installStage = updaterState?.installStage || (isInstalling ? 'preparing' : 'idle');

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(6, 9, 14, 0.72)',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        animation: 'fadeIn .18s cubic-bezier(0.22, 1, 0.36, 1) both',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 496,
          background:
            'radial-gradient(420px 180px at 85% -15%, rgba(122,167,247,0.16), transparent 65%), #0e121a',
          border: '1px solid rgba(122, 167, 247, 0.22)',
          borderRadius: 18,
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255,255,255,0.03) inset',
          overflow: 'hidden',
          fontFamily: 'Inter, -apple-system, sans-serif',
          color: 'var(--text)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '16px 20px',
            borderBottom: '1px solid rgba(255,255,255,0.07)',
            background: 'rgba(8, 11, 17, 0.55)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: 12,
                background: 'linear-gradient(145deg, rgba(122,167,247,0.18), rgba(14,18,26,0.9))',
                border: '1px solid rgba(122, 167, 247, 0.32)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 0 20px rgba(122,167,247,0.15)',
              }}
            >
              <RefreshCw size={16} style={{ color: '#8ab4ff' }} className={isInstalling ? 'animate-spin' : ''} />
            </div>
            <div>
              <h2 style={{ fontSize: 14.5, fontWeight: 700, letterSpacing: '-0.01em' }}>
                {isInstalling ? 'Application de la mise à jour' : 'Mise à jour Vanguard Core'}
              </h2>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 3 }}>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--muted)' }}>v{currentVer}</span>
                <span style={{ fontSize: 10, color: 'var(--dim)' }}>→</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 10.5,
                    color: '#8ab4ff',
                    fontWeight: 700,
                    background: 'rgba(122,167,247,0.12)',
                    border: '1px solid rgba(122,167,247,0.28)',
                    padding: '1px 7px',
                    borderRadius: 999,
                  }}
                >
                  v{targetVer}
                </span>
              </div>
            </div>
          </div>

          {!isInstalling && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                onClick={handleMinimize}
                style={{
                  color: 'var(--muted)',
                  padding: '5px 10px',
                  borderRadius: 999,
                  border: '1px solid rgba(255,255,255,0.08)',
                  background: 'rgba(255,255,255,0.03)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 11,
                }}
                title="Réduire en arrière-plan"
                aria-label="Réduire en arrière-plan"
              >
                <Minus size={12} />
                <span>Réduire</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                style={{
                  color: 'var(--muted)',
                  width: 28,
                  height: 28,
                  borderRadius: 999,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
                aria-label="Fermer"
              >
                <X size={15} />
              </button>
            </div>
          )}
        </div>

        {/* Content */}
        {isInstalling ? (
          <div style={{ padding: '28px 24px', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20 }}>
            {/* Spinning glowing badge */}
            <div
              style={{
                position: 'relative',
                width: 72,
                height: 72,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  border: '2px solid rgba(var(--a1r), 0.2)',
                  borderTopColor: 'var(--a1)',
                  animation: 'spin 1.2s linear infinite',
                }}
              />
              <div
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: '50%',
                  background: 'rgba(var(--a1r), 0.12)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 0 24px rgba(var(--a1r), 0.25)',
                }}
              >
                <RefreshCw size={24} style={{ color: 'var(--a1)', animation: 'spin 3s linear infinite reverse' }} />
              </div>
            </div>

            <div>
              <h3 style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)', marginBottom: 6 }}>
                Application de la mise à jour v{targetVer}…
              </h3>
              <p style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.5, maxWidth: 380, margin: '0 auto' }}>
                Vanguard Core prépare le remplacement des fichiers binaires et libère les verrous système. L'application redémarrera automatiquement.
              </p>
            </div>

            {/* Step Checklist */}
            <div
              style={{
                width: '100%',
                background: '#070a10',
                border: '1px solid var(--line)',
                borderRadius: 'var(--r-sm)',
                padding: '14px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
                textAlign: 'left',
                fontSize: 12,
              }}
            >
              {/* Étape 1 : Téléchargement & intégrité */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--ok)' }}>
                <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                <span>Téléchargement terminé & intégrité du paquet vérifiée</span>
              </div>

              {/* Étape 2 : Préparation de la fermeture */}
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                color: installStage === 'preparing' ? 'var(--a1)' : (installStage === 'closing' || installStage === 'launching' ? 'var(--ok)' : 'var(--muted)'),
                fontWeight: installStage === 'preparing' ? 600 : 400,
              }}>
                {installStage === 'preparing' ? (
                  <RefreshCw size={15} className="animate-spin" style={{ flexShrink: 0 }} />
                ) : (installStage === 'closing' || installStage === 'launching') ? (
                  <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                ) : (
                  <div style={{ width: 15, height: 15, borderRadius: '50%', border: '1px solid var(--line)', flexShrink: 0 }} />
                )}
                <span>Préparation de la fermeture & sauvegarde des états locaux</span>
              </div>

              {/* Étape 3 : Fermeture et libération des verrous */}
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                color: installStage === 'closing' ? 'var(--a1)' : (installStage === 'launching' ? 'var(--ok)' : 'var(--muted)'),
                fontWeight: installStage === 'closing' ? 600 : 400,
              }}>
                {installStage === 'closing' ? (
                  <RefreshCw size={15} className="animate-spin" style={{ flexShrink: 0 }} />
                ) : installStage === 'launching' ? (
                  <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                ) : (
                  <div style={{ width: 15, height: 15, borderRadius: '50%', border: '1px solid var(--line)', flexShrink: 0 }} />
                )}
                <span>Fermeture de l'application & libération des fichiers exécutables</span>
              </div>

              {/* Étape 4 : Lancement de l'installateur */}
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                color: installStage === 'launching' ? 'var(--a1)' : 'var(--muted)',
                fontWeight: installStage === 'launching' ? 600 : 400,
              }}>
                {installStage === 'launching' ? (
                  <RefreshCw size={15} className="animate-spin" style={{ flexShrink: 0 }} />
                ) : (
                  <div style={{ width: 15, height: 15, borderRadius: '50%', border: '1px solid var(--line)', flexShrink: 0 }} />
                )}
                <span>Lancement de l'installateur Vanguard Core…</span>
              </div>
            </div>

            {/* Shimmer progress bar */}
            <div
              style={{
                width: '100%',
                height: 4,
                borderRadius: 2,
                background: 'rgba(255, 255, 255, 0.08)',
                overflow: 'hidden',
                position: 'relative',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '45%',
                  background: 'linear-gradient(90deg, transparent, var(--a1), transparent)',
                  animation: 'shimmer 1.4s ease-in-out infinite',
                }}
              />
            </div>

            <div style={{ fontSize: 11, color: 'var(--muted)', fontStyle: 'italic', lineHeight: 1.4, maxWidth: 420 }}>
              Fermeture ordonnée en cours. Si l'installateur ne démarre pas automatiquement, vous pourrez le lancer directement depuis son dossier.
            </div>
          </div>
        ) : (
          <>
            {/* Body */}
            <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: 16 }}>
              {/* Gaming guard warning */}
              {(gamingActive || updaterState?.pausedForGame) && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '10px 14px',
                    background: 'rgba(214, 173, 104, 0.08)',
                    border: '1px solid rgba(214, 173, 104, 0.24)',
                    borderRadius: 'var(--r-sm)',
                    fontSize: 12,
                    color: 'var(--warn)',
                  }}
                >
                  <ShieldAlert size={16} style={{ flexShrink: 0 }} />
                  <span>
                    Partie en cours : la mise à jour automatique est en pause et reprendra après fermeture complète du jeu (45 s). Vous pouvez tout de même l'installer manuellement ci-dessous.
                  </span>
                </div>
              )}

              {/* Release Notes */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 8 }}>
                  Notes de publication
                </div>
                <div
                  style={{
                    background: '#070a10',
                    border: '1px solid rgba(255,255,255,0.08)',
                    borderRadius: 'var(--r-sm)',
                    padding: 14,
                    fontSize: 12,
                    color: 'var(--text)',
                    maxHeight: 160,
                    overflowY: 'auto',
                    lineHeight: 1.6,
                  }}
                >
                  {info?.releaseNotes ? (
                    <div style={{ whiteSpace: 'pre-line' }}>
                      {info.releaseNotes
                        .replace(/<[^>]*>/g, '')
                        .replace(/```[a-z]*\n?/gi, '')
                        .replace(/```/g, '')
                        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
                        .replace(/^#+\s+/gm, '')
                        .trim()}
                    </div>
                  ) : (
                    <div style={{ color: 'var(--muted)' }}>
                      Aucune note détaillée n'a été fournie pour cette version. Consultez la page des releases GitHub pour le détail des changements.
                    </div>
                  )}
                </div>
              </div>

              {/* Progress bar if downloading */}
              {downloading && (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, marginBottom: 7 }}>
                    <span style={{ color: 'var(--muted)' }}>Téléchargement du paquet signé…</span>
                    <span className="mono" style={{ color: '#8ab4ff', fontWeight: 700 }}>{Math.round(progress)}%</span>
                  </div>
                  <div style={{ height: 6, background: 'rgba(255,255,255,0.07)', borderRadius: 999, overflow: 'hidden' }}>
                    <div
                      style={{
                        height: '100%',
                        width: `${progress}%`,
                        background: 'linear-gradient(90deg, #5e8ff0, #7aa7f7, #5eead4)',
                        boxShadow: '0 0 14px rgba(122,167,247,0.45)',
                        borderRadius: 999,
                        transition: 'width 0.2s cubic-bezier(0.22, 1, 0.36, 1)',
                      }}
                    />
                  </div>
                </div>
              )}

              {/* Downloaded confirmation */}
              {isDownloaded && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    padding: '12px 14px',
                    background: 'rgba(104, 184, 148, 0.08)',
                    border: '1px solid rgba(104, 184, 148, 0.24)',
                    borderRadius: 'var(--r-sm)',
                    fontSize: 12,
                    color: 'var(--ok)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                    <span>Mise à jour téléchargée et vérifiée. Prête à être installée.</span>
                  </div>

                  {typeof updaterState?.autoInstallCountdown === 'number' && updaterState.autoInstallCountdown > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, color: 'var(--text)' }}>
                        <span>Redémarrage et installation automatique dans</span>
                        <b className="mono" style={{ color: 'var(--a1)' }}>{updaterState.autoInstallCountdown} s</b>
                      </div>
                      <div style={{ height: 5, background: 'rgba(0,0,0,0.35)', borderRadius: 3, overflow: 'hidden' }}>
                        <div
                          style={{
                            height: '100%',
                            width: `${Math.min(100, Math.max(4, Math.round(((30 - updaterState.autoInstallCountdown) / 30) * 100)))}%`,
                            background: 'linear-gradient(90deg, var(--a1), var(--ok))',
                            transition: 'width 0.85s linear',
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Error notice */}
              {downloadError && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    padding: '12px 14px',
                    background: 'rgba(223, 133, 133, 0.08)',
                    border: '1px solid rgba(223, 133, 133, 0.25)',
                    borderRadius: 'var(--r-sm)',
                    fontSize: 12,
                    color: 'var(--text)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--bad)', fontWeight: 600 }}>
                    <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                    <span>{downloadError}</span>
                  </div>

                  {updaterState?.downloadedInstallerPath && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 11 }}>
                      <span style={{ color: 'var(--muted)', lineHeight: 1.5 }}>
                        L'installation automatique est suspendue pour préserver vos données sensibles. Pour appliquer la mise à jour sans risque :
                      </span>
                      <ol style={{ margin: '0 0 0 16px', padding: 0, color: 'var(--text)', lineHeight: 1.5 }}>
                        <li>Fermez vos documents et verrouillez votre coffre-fort si ouvert.</li>
                        <li>Quittez complètement Vanguard Core (clic droit sur l'icône dans la zone de notification &gt; <em>Quitter Vanguard Core</em>), et non en fermant simplement cette fenêtre.</li>
                        <li>Exécutez l'installateur certifié ci-dessous :</li>
                      </ol>
                      <div
                        className="mono"
                        style={{
                          background: '#070a10',
                          padding: '6px 8px',
                          borderRadius: 4,
                          border: '1px solid var(--line)',
                          wordBreak: 'break-all',
                          color: 'var(--text)',
                          userSelect: 'all',
                        }}
                      >
                        {updaterState.downloadedInstallerPath}
                      </div>
                      <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={handleOpenFolder}
                          style={{ fontSize: 11, padding: '5px 12px' }}
                        >
                          Ouvrir le dossier de l'installateur
                        </button>
                      </div>
                    </div>
                  )}

                  {!updaterState?.downloadedInstallerPath && (
                    <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => api?.openExternal?.(updaterState?.fallbackUrl || 'https://github.com/urnova/Astral-Security-Guard-vpn/releases/latest')}
                        style={{ fontSize: 11, padding: '5px 12px' }}
                      >
                        Télécharger l’installateur manuellement (GitHub)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Footer actions */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '14px 20px',
                borderTop: '1px solid rgba(255,255,255,0.07)',
                background: 'rgba(8, 11, 17, 0.55)',
                flexWrap: 'wrap',
              }}
            >
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={handleMinimize}
                style={{ borderRadius: 999 }}
              >
                <Minus size={13} />
                <span>Arrière-plan</span>
              </button>

              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <button
                  className="btn btn-secondary"
                  onClick={isDownloaded ? handleDefer : onClose}
                  style={{ borderRadius: 999, padding: '8px 16px' }}
                >
                  {isDownloaded ? 'Reporter' : 'Plus tard'}
                </button>

                {!isDownloaded ? (
                  <button
                    className="btn btn-primary"
                    onClick={handleStartDownload}
                    disabled={downloading}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      borderRadius: 999,
                      padding: '8px 18px',
                      background: 'linear-gradient(135deg, #86b2ff, #5e8ff0)',
                      color: '#070a10',
                      border: 'none',
                      boxShadow: '0 0 22px rgba(122,167,247,0.32)',
                      fontWeight: 700,
                    }}
                  >
                    <Download size={13} />
                    <span>{downloading ? 'Téléchargement…' : 'Télécharger'}</span>
                  </button>
                ) : (
                  <button
                    className="btn btn-primary"
                    onClick={() => handleInstallNow(Boolean(gamingActive || updaterState?.pausedForGame))}
                    disabled={installing}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      borderRadius: 999,
                      padding: '8px 18px',
                      background: 'linear-gradient(135deg, #86b2ff, #5eead4)',
                      color: '#070a10',
                      border: 'none',
                      boxShadow: '0 0 22px rgba(94,234,212,0.28)',
                      fontWeight: 700,
                    }}
                  >
                    <RefreshCw size={13} className={installing ? 'animate-spin' : ''} />
                    <span>
                      {installing
                        ? 'Redémarrage…'
                        : gamingActive || updaterState?.pausedForGame
                        ? 'Installer maintenant'
                        : 'Installer et redémarrer'}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
