import { useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import VanguardLogo from './common/VanguardLogo';

const api = (window as any).vanguard;

interface Props {
  gamingActive:     boolean;
  currentGame:      string | null;
  updaterState?:    any;
  onRestoreUpdate?: () => void;
}

export default function AppTitlebar({ gamingActive, currentGame, updaterState, onRestoreUpdate }: Props) {
  const [isAdmin, setIsAdmin] = useState(true);
  const [appVersion, setAppVersion] = useState('');

  useEffect(() => {
    api?.getAdminStatus?.().then((r: any) => {
      if (r && typeof r.isAdmin === 'boolean') setIsAdmin(r.isAdmin);
    }).catch(() => {});
    api?.getUpdaterState?.().then((s: any) => {
      if (s?.currentVersion) setAppVersion(s.currentVersion);
    }).catch(() => {});
  }, []);

  const handleRequestAdmin = async () => {
    try {
      await api?.relaunchElevated?.();
    } catch {
      // handled silently if UAC cancelled
    }
  };

  return (
    <div
      className="app-titlebar"
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement;
        if (target.closest('button, a, input, [data-no-drag]')) return;
        api?.dragWindow?.();
      }}
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest('button, a, input, [data-no-drag]')) return;
        api?.maximizeWindow?.();
      }}
    >
      {/* Brand & Logo */}
      <div className="tb-brand">
        <VanguardLogo size={22} glow={false} />
        <span className="tb-name">Vanguard Core</span>
        <span className="tb-ver mono">v{appVersion || '2.1.3'}</span>
        {Boolean(appVersion && appVersion.includes('-')) && (
          <span
            style={{
              fontSize: 9.5,
              fontWeight: 700,
              letterSpacing: '0.06em',
              color: 'var(--a1)',
              background: 'rgba(var(--a1r), 0.12)',
              border: '1px solid rgba(var(--a1r), 0.35)',
              padding: '2px 7px',
              borderRadius: 999,
              textTransform: 'uppercase',
            }}
          >
            BÊTA
          </span>
        )}
      </div>

      <span className="tb-spacer" />

      {/* Dynamic Status Chips — displayed only when live state requires attention */}
      <div className="tb-status-wrap">
        {!isAdmin && (
          <button
            type="button"
            className="chip"
            onClick={handleRequestAdmin}
            title="Activer les privilèges administrateur (relance avec UAC)"
            data-no-drag="true"
            style={{
              WebkitAppRegion: 'no-drag',
              cursor: 'pointer',
              background: 'rgba(214, 173, 104, 0.08)',
              border: '1px solid rgba(214, 173, 104, 0.28)',
              color: 'var(--warn)',
              borderRadius: 999,
              padding: '3px 10px',
              fontSize: 10.5,
            } as any}
          >
            <ShieldAlert size={11} />
            <span>Mode standard</span>
          </button>
        )}
        {updaterState && ['available', 'downloading', 'downloaded', 'installing'].includes(updaterState.status) && updaterState.updateInfo && (
          <button
            type="button"
            className={`chip ${updaterState.pausedForGame ? 'warn' : 'acc'}`}
            onClick={() => onRestoreUpdate?.()}
            title="Afficher la fenêtre de mise à jour"
            data-no-drag="true"
            style={{
              WebkitAppRegion: 'no-drag',
              cursor: 'pointer',
              border: '1px solid rgba(var(--a1r), 0.35)',
              borderRadius: 999,
            } as any}
          >
            <span className="dot" />
            {updaterState.pausedForGame
              ? `MAJ v${updaterState.updateInfo.version} en pause`
              : updaterState.status === 'downloading'
              ? `MAJ ${Math.round(updaterState.progressPercent || 0)}%`
              : updaterState.status === 'downloaded'
              ? `MAJ v${updaterState.updateInfo.version} prête`
              : updaterState.status === 'available'
              ? `MAJ v${updaterState.updateInfo.version}`
              : 'Installation…'}
          </button>
        )}
        {gamingActive && (
          <span
            className="chip warn"
            data-no-drag="true"
            style={{ WebkitAppRegion: 'no-drag', borderRadius: 999 } as any}
          >
            <span className="dot" />
            {currentGame ? `Jeu : ${currentGame}` : 'Mode Gaming actif'}
          </span>
        )}
      </div>

      {/* Crisp flush-right Window Controls (Strix / Windows 11 precision) */}
      <div className="win-controls">
        <button
          type="button"
          className="win-btn"
          onClick={() => api?.minimizeWindow?.()}
          title="Réduire"
          aria-label="Réduire"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" shapeRendering="crispEdges">
            <line x1="1" y1="6.5" x2="11" y2="6.5" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
        <button
          type="button"
          className="win-btn"
          onClick={() => api?.maximizeWindow?.()}
          title="Agrandir / Restaurer"
          aria-label="Agrandir / Restaurer"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" shapeRendering="crispEdges">
            <rect x="1.5" y="1.5" width="9" height="9" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
        <button
          type="button"
          className="win-btn close"
          onClick={() => api?.closeWindow?.()}
          title="Fermer"
          aria-label="Fermer"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M1.75 1.75L10.25 10.25M10.25 1.75L1.75 10.25" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </div>
  );
}
