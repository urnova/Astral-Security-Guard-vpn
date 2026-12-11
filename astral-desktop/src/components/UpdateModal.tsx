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
  const currentVer   = updaterState?.currentVersion || '0.1.0';
  const targetVer    = info?.version || '0.1.4';
  const isDownloaded = updaterState?.status === 'downloaded';
  const isInstalling = installing || updaterState?.status === 'installing';
  const installStage = updaterState?.installStage || (isInstalling ? 'preparing' : 'idle');

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(0, 0, 0, 0.65)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        animation: 'fadeIn .2s var(--ease) both',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 480,
          background: 'var(--surface)',
          border: '1px solid var(--line)',
          borderRadius: 'var(--r-md)',
          boxShadow: 'var(--shadow-lg)',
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
            borderBottom: '1px solid var(--line)',
            background: 'var(--bg)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: 'var(--r-sm)',
                background: 'rgba(var(--a1r), 0.10)',
                border: '1px solid rgba(var(--a1r), 0.25)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <RefreshCw size={16} style={{ color: 'var(--a1)' }} className={isInstalling ? 'animate-spin' : ''} />
            </div>
            <div>
              <h2 style={{ fontSize: 14, fontWeight: 600 }}>
                {isInstalling ? 'Mise à jour en cours d\'application' : 'Mise à jour logicielle'}
              </h2>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                <span className="mono">v{currentVer}</span>
                {' → '}
                <span className="mono" style={{ color: 'var(--a1)', fontWeight: 600 }}>v{targetVer}</span>
              </div>
            </div>
          </div>

          {!isInstalling && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button
                type="button"
                onClick={handleMinimize}
                style={{ color: 'var(--muted)', padding: '4px 7px', borderRadius: 'var(--r-xs)', display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                title="Réduire en arrière-plan (barre des tâches)"
                aria-label="Réduire en arrière-plan"
              >
                <Minus size={14} />
                <span>Réduire</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                style={{ color: 'var(--muted)', padding: 4, borderRadius: 'var(--r-xs)' }}
                aria-label="Fermer"
              >
                <X size={16} />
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
              {/* Étape 1 : Téléchargement & signature */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--ok)' }}>
                <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                <span>Téléchargement terminé & empreinte SHA-512 certifiée</span>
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
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div>• Résolution des ralentissements et suppression des fenêtres PowerShell parasites.</div>
                      <div>• Optimisation du moteur Defender avec analyse rapide et approfondie instantanées.</div>
                      <div>• Indicateur visuel d'installation et de redémarrage silencieux ultra-fiable.</div>
                      <div>• Ping natif zéro-processus à latence temps réel ultra-faible.</div>
                    </div>
                  )}
                </div>
              </div>

              {/* Progress bar if downloading */}
              {downloading && (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 6 }}>
                    <span style={{ color: 'var(--muted)' }}>Téléchargement du paquet signé…</span>
                    <span className="mono" style={{ color: 'var(--text)', fontWeight: 600 }}>{Math.round(progress)}%</span>
                  </div>
                  <div style={{ height: 4, background: 'var(--bg)', borderRadius: 2, overflow: 'hidden' }}>
                    <div
                      style={{
                        height: '100%',
                        width: `${progress}%`,
                        background: 'var(--a1)',
                        transition: 'width 0.2s ease',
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
                    <span>Mise à jour téléchargée et certifiée (SHA-512 valide). Prête à être installée.</span>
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
                borderTop: '1px solid var(--line)',
                background: 'var(--bg)',
                flexWrap: 'wrap',
              }}
            >
              <button type="button" className="btn btn-ghost btn-sm" onClick={handleMinimize}>
                <Minus size={13} />
                <span>Réduire (arrière-plan)</span>
              </button>

              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <button className="btn btn-secondary" onClick={isDownloaded ? handleDefer : onClose}>
                  {isDownloaded ? 'Reporter l\'installation' : 'Plus tard'}
                </button>

                {!isDownloaded ? (
                  <button
                    className="btn btn-primary"
                    onClick={handleStartDownload}
                    disabled={downloading}
                    style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                  >
                    <Download size={13} />
                    <span>{downloading ? 'Téléchargement…' : 'Télécharger la mise à jour'}</span>
                  </button>
                ) : (
                  <button
                    className="btn btn-primary"
                    onClick={() => handleInstallNow(Boolean(gamingActive || updaterState?.pausedForGame))}
                    disabled={installing}
                    style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                  >
                    <RefreshCw size={13} className={installing ? 'animate-spin' : ''} />
                    <span>
                      {installing
                        ? 'Redémarrage et installation…'
                        : gamingActive || updaterState?.pausedForGame
                        ? 'Installer maintenant quand même'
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
