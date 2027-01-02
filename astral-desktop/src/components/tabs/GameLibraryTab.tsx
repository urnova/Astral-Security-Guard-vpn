import { useState, useEffect, useMemo } from 'react';
import {
  Gamepad2,
  Play,
  Square,
  SlidersHorizontal,
  Search,
  RefreshCw,
  Trash2,
  CheckCircle2,
  Cpu,
  Zap,
  Globe,
  AlertTriangle,
  LayoutGrid,
  List,
  FolderOpen,
  X,
} from 'lucide-react';

const api = (window as any).vanguard;

export interface LibraryGame {
  name: string;
  launcher: string;
  initial: string;
  bannerUrl?: string;
  portraitBannerUrl?: string;
  iconUrl?: string;
  appId?: string;
  epicAppName?: string;
  ubisoftId?: string;
  path?: string;
  installDir?: string;
  exePath?: string;
  exeName?: string;
  launchUrl?: string;
  uninstallUrl?: string;
  uninstallString?: string;
}

export interface GameProfileConfig {
  priority: 'Normal' | 'AboveNormal' | 'High';
  powerPlan: 'default' | 'performance';
  suspendBrowsers: boolean;
  throttleKbps: number;
}

const DEFAULT_PROFILE: GameProfileConfig = {
  priority: 'AboveNormal',
  powerPlan: 'performance',
  suspendBrowsers: true,
  throttleKbps: 0,
};

function GameArtwork({ game, portrait = true }: { game: LibraryGame; portrait?: boolean }) {
  const candidates = useMemo(() => {
    const urls: string[] = [];
    if (portrait && game.portraitBannerUrl) {
      urls.push(game.portraitBannerUrl);
    }
    if (portrait && game.appId) {
      urls.push(`https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${game.appId}/library_600x900_2x.jpg`);
      urls.push(`https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${game.appId}/library_600x900.jpg`);
    }
    if (game.bannerUrl) {
      if (portrait) {
        const match = game.bannerUrl.match(/\/apps\/(\d+)\//);
        if (match) {
          urls.push(`https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${match[1]}/library_600x900_2x.jpg`);
        }
      }
      urls.push(game.bannerUrl);
    }
    return Array.from(new Set(urls));
  }, [game.appId, game.bannerUrl, game.portraitBannerUrl, portrait]);

  const [idx, setIdx] = useState(0);

  useEffect(() => {
    setIdx(0);
  }, [game.name, game.appId, game.bannerUrl, game.portraitBannerUrl]);

  const src = candidates[idx];
  const isNativePortrait = Boolean(
    src && (src === game.portraitBannerUrl || src.includes('library_600x900'))
  );

  if (src) {
    if (portrait && !isNativePortrait) {
      return (
        <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', background: 'var(--bg)' }}>
          <img
            src={src}
            alt=""
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: -12,
              width: 'calc(100% + 24px)',
              height: 'calc(100% + 24px)',
              objectFit: 'cover',
              filter: 'blur(14px) brightness(0.42)',
            }}
          />
          <img
            src={src}
            alt={game.name}
            onError={() => setIdx((prev) => prev + 1)}
            style={{
              position: 'relative',
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              padding: '0 6px',
              display: 'block',
            }}
          />
        </div>
      );
    }
    return (
      <img
        src={src}
        alt={game.name}
        onError={() => setIdx((prev) => prev + 1)}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          display: 'block',
          transition: 'transform 0.3s ease',
        }}
      />
    );
  }

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'linear-gradient(165deg, rgba(var(--a1r), 0.16) 0%, var(--bg-elevated) 48%, var(--bg) 100%)',
        padding: 16,
        textAlign: 'center',
      }}
    >
      {game.iconUrl ? (
        <img
          src={game.iconUrl}
          alt={game.name}
          style={{
            width: portrait ? 54 : 30,
            height: portrait ? 54 : 30,
            objectFit: 'contain',
            marginBottom: portrait ? 10 : 0,
            filter: 'drop-shadow(0 4px 10px rgba(0,0,0,0.45))',
          }}
        />
      ) : (
        <div
          style={{
            width: 48,
            height: 48,
            borderRadius: 12,
            border: '1px solid rgba(var(--a1r), 0.32)',
            background: 'rgba(var(--a1r), 0.1)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 20,
            fontWeight: 800,
            color: 'var(--a1)',
            marginBottom: 10,
          }}
        >
          {game.initial}
        </div>
      )}
      {portrait && (
        <>
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--fg-1)', lineHeight: 1.3 }}>{game.name}</div>
          <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 4 }}>{game.launcher}</div>
        </>
      )}
    </div>
  );
}

export default function GameLibraryTab({
  currentGame,
  gamingActive,
}: {
  currentGame?: string | null;
  gamingActive?: boolean;
}) {
  const [games, setGames] = useState<LibraryGame[]>([]);
  const [profiles, setProfiles] = useState<Record<string, GameProfileConfig>>({});
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [launcherFilter, setLauncherFilter] = useState('Tous');
  const [sortBy, setSortBy] = useState<'alpha' | 'optimized' | 'launcher'>('alpha');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [selectedGame, setSelectedGame] = useState<LibraryGame | null>(null);
  const [hoveredName, setHoveredName] = useState<string | null>(null);
  const [editing, setEditing] = useState<GameProfileConfig>(DEFAULT_PROFILE);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'bad' | 'info' } | null>(null);
  const [runningGamesMap, setRunningGamesMap] = useState<Record<string, { pid: number; gameName: string }>>({});

  const flash = (text: string, tone: 'ok' | 'bad' | 'info' = 'info') => {
    setNotice({ text, tone });
    setTimeout(() => setNotice(null), 4000);
  };

  const refreshRunningGames = async () => {
    try {
      const res = await api?.getRunningGames?.();
      if (res?.success && Array.isArray(res.runningGames)) {
        const next: Record<string, { pid: number; gameName: string }> = {};
        for (const r of res.runningGames) {
          if (r?.gameName) next[r.gameName.toLowerCase()] = { pid: r.pid, gameName: r.gameName };
        }
        setRunningGamesMap(next);
      }
    } catch {}
  };

  const loadLibrary = async (showSpinner = true) => {
    if (showSpinner) setLoading(true);
    try {
      const res = await api?.getInstalledGames?.();
      const raw: any[] = Array.isArray(res) ? res : Array.isArray(res?.games) ? res.games : [];
      const normalized: LibraryGame[] = raw.map((g) => ({
        name: g.name,
        launcher: g.launcher || 'PC',
        initial: g.name?.[0]?.toUpperCase() || '?',
        bannerUrl: g.bannerUrl,
        portraitBannerUrl: g.portraitBannerUrl,
        iconUrl: g.iconUrl,
        appId: g.appId,
        epicAppName: g.epicAppName,
        ubisoftId: g.ubisoftId,
        path: g.path || g.installDir,
        installDir: g.installDir || g.path,
        exePath: g.exePath,
        exeName: g.exeName,
        launchUrl: g.launchUrl,
        uninstallUrl: g.uninstallUrl,
        uninstallString: g.uninstallString,
      }));
      setGames(normalized);
      refreshRunningGames();
    } catch {
      setGames([]);
    } finally {
      if (showSpinner) setLoading(false);
    }
  };

  const loadProfiles = async () => {
    try {
      const res = await api?.getProfiles?.();
      if (res?.success && res.profiles) {
        const mapped: Record<string, GameProfileConfig> = {};
        for (const [name, p] of Object.entries(res.profiles as Record<string, any>)) {
          mapped[name] = {
            priority: (['Normal', 'AboveNormal', 'High'].includes(p?.priority) ? p.priority : 'AboveNormal') as GameProfileConfig['priority'],
            powerPlan: p?.powerPlan === 'performance' ? 'performance' : 'default',
            suspendBrowsers: Boolean(p?.suspendBrowsers),
            throttleKbps: Number(p?.throttleKbps) >= 0 ? Number(p?.throttleKbps) : 0,
          };
        }
        setProfiles(mapped);
      }
    } catch {}
  };

  useEffect(() => {
    loadLibrary(true);
    loadProfiles();
    const unsubRunning = api?.on?.('gaming:running-games-changed', (payload: any) => {
      const list = Array.isArray(payload)
        ? payload
        : (payload?.runningGames || payload?.games || payload?.running || []);
      if (Array.isArray(list)) {
        const next: Record<string, { pid: number; gameName: string }> = {};
        for (const r of list) {
          const nm = r?.gameName || r?.name;
          if (nm) next[nm.toLowerCase()] = { pid: r.pid, gameName: nm };
        }
        setRunningGamesMap(next);
      }
    });
    return () => {
      unsubRunning?.();
    };
  }, []);

  useEffect(() => {
    if (selectedGame) {
      setEditing(profiles[selectedGame.name] ? { ...profiles[selectedGame.name] } : { ...DEFAULT_PROFILE });
    }
  }, [selectedGame, profiles]);

  const launchers = useMemo(() => {
    const uniq = Array.from(new Set(games.map((g) => g.launcher))).filter(Boolean);
    return ['Tous', ...uniq];
  }, [games]);

  const filteredGames = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = games.filter((g) => {
      const matchesLauncher = launcherFilter === 'Tous' || g.launcher === launcherFilter;
      const matchesQuery = !q || g.name.toLowerCase().includes(q) || g.launcher.toLowerCase().includes(q);
      return matchesLauncher && matchesQuery;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'optimized') {
        const aOpt = profiles[a.name] ? 1 : 0;
        const bOpt = profiles[b.name] ? 1 : 0;
        if (aOpt !== bOpt) return bOpt - aOpt;
      } else if (sortBy === 'launcher') {
        const cmp = a.launcher.localeCompare(b.launcher);
        if (cmp !== 0) return cmp;
      }
      return a.name.localeCompare(b.name);
    });
  }, [games, search, launcherFilter, sortBy, profiles]);

  const isGameRunning = (game: LibraryGame): boolean => {
    if (runningGamesMap[game.name.toLowerCase()]) return true;
    return Boolean(gamingActive && currentGame?.toLowerCase() === game.name.toLowerCase());
  };

  const handleLaunch = async (game: LibraryGame) => {
    flash(`Lancement de ${game.name}…`, 'info');
    try {
      const res = await api?.launchGame?.(game);
      if (res?.success) {
        flash(res.message || `${game.name} démarré.`, 'ok');
        setTimeout(refreshRunningGames, 1800);
        setTimeout(refreshRunningGames, 4500);
      } else {
        flash(res?.error || `Impossible de lancer ${game.name}.`, 'bad');
      }
    } catch (e: any) {
      flash(e?.message || `Erreur au lancement.`, 'bad');
    }
  };

  const handleStopGame = async (game: LibraryGame) => {
    const runningInfo = runningGamesMap[game.name.toLowerCase()];
    flash(`Arrêt de ${game.name}…`, 'info');
    try {
      const res = await api?.stopGame?.({
        gameName: game.name,
        pid: runningInfo?.pid,
        exeName: game.exeName,
        launcher: game.launcher,
      });
      if (res?.success) {
        setRunningGamesMap((prev) => {
          const copy = { ...prev };
          delete copy[game.name.toLowerCase()];
          return copy;
        });
        flash(res.message || `${game.name} arrêté.`, 'ok');
      } else {
        flash(res?.error || `Impossible d'arrêter ${game.name}.`, 'bad');
      }
    } catch (e: any) {
      flash(e?.message || 'Erreur lors de l’arrêt.', 'bad');
    }
  };

  const handleUninstall = async (game: LibraryGame) => {
    try {
      const res = await api?.uninstallGame?.(game);
      if (res?.success) {
        flash(res.message || `Désinstallation ouverte pour ${game.name}.`, 'info');
      } else {
        flash(res?.error || `Impossible de désinstaller ${game.name}.`, 'bad');
      }
    } catch (e: any) {
      flash(e?.message || `Erreur lors de la désinstallation.`, 'bad');
    }
  };

  const handleApplyProfile = async () => {
    if (!selectedGame) return;
    setSaving(true);
    try {
      const res = await api?.applyGameProfile?.({
        game: selectedGame.name,
        priority: editing.priority,
        powerPlan: editing.powerPlan,
        suspendBrowsers: editing.suspendBrowsers,
        throttleKbps: editing.throttleKbps,
      });

      if (res?.success) {
        let qosWarning: string | null = null;
        if (editing.throttleKbps > 0) {
          const qosTarget = selectedGame.exePath || selectedGame.exeName || selectedGame.path;
          if (qosTarget) {
            const qosRes = await api?.setQos?.({
              name: selectedGame.name,
              appPath: qosTarget,
              throttleKbps: editing.throttleKbps,
            });
            if (qosRes?.success === false) {
              qosWarning = qosRes.error || 'Limitation réseau refusée (droits administrateur requis).';
            }
          }
        } else {
          await api?.removeQos?.(selectedGame.name).catch(() => {});
        }
        setProfiles((prev) => ({ ...prev, [selectedGame.name]: { ...editing } }));
        if (qosWarning) {
          flash(`Profil enregistré, mais QoS : ${qosWarning}`, 'info');
        } else {
          flash(`Optimisation enregistrée pour ${selectedGame.name}.`, 'ok');
        }
      } else {
        flash(res?.error || "Impossible d'enregistrer ces réglages.", 'bad');
      }
    } catch (e: any) {
      flash(e?.message || 'Erreur lors de l’enregistrement.', 'bad');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="page-scroll">
      <div className="page" style={{ paddingBottom: 36 }}>
        {/* En-tête épuré style NVIDIA App */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
            marginBottom: 16,
          }}
        >
          <div>
            <h1 style={{ margin: 0 }}>Bibliothèque</h1>
            <p className="sub" style={{ marginTop: 3 }}>
              {games.length} jeu{games.length > 1 ? 'x' : ''} installé{games.length > 1 ? 's' : ''} sur ce PC
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative' }}>
              <Search size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
              <input
                className="input"
                type="text"
                placeholder="Rechercher…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ paddingLeft: 30, width: 200, height: 34 }}
              />
            </div>

            <select
              className="select"
              value={launcherFilter}
              onChange={(e) => setLauncherFilter(e.target.value)}
              style={{ width: 148, height: 34, padding: '0 10px' }}
            >
              {launchers.map((l) => (
                <option key={l} value={l}>
                  {l === 'Tous' ? 'Toutes plateformes' : l}
                </option>
              ))}
            </select>

            <select
              className="select"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as any)}
              style={{ width: 132, height: 34, padding: '0 10px' }}
            >
              <option value="alpha">Nom (A-Z)</option>
              <option value="optimized">Optimisés</option>
              <option value="launcher">Plateforme</option>
            </select>

            <div style={{ display: 'inline-flex', background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 8, padding: 2 }}>
              <button
                type="button"
                className={`btn btn-xs ${viewMode === 'grid' ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setViewMode('grid')}
                title="Affichage en jaquettes"
              >
                <LayoutGrid size={13} />
              </button>
              <button
                type="button"
                className={`btn btn-xs ${viewMode === 'list' ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setViewMode('list')}
                title="Affichage en liste"
              >
                <List size={13} />
              </button>
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => loadLibrary(true)}
              disabled={loading}
              title="Analyser à nouveau"
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        {/* Notification */}
        {notice && (
          <div
            style={{
              marginBottom: 14,
              padding: '9px 14px',
              borderRadius: 'var(--r-sm)',
              border: `1px solid ${notice.tone === 'ok' ? 'rgba(104,184,148,0.4)' : notice.tone === 'bad' ? 'rgba(223,133,133,0.4)' : 'rgba(var(--a1r),0.35)'}`,
              background: notice.tone === 'ok' ? 'rgba(104,184,148,0.1)' : notice.tone === 'bad' ? 'rgba(223,133,133,0.1)' : 'rgba(var(--a1r),0.1)',
              color: notice.tone === 'ok' ? 'var(--ok)' : notice.tone === 'bad' ? 'var(--bad)' : 'var(--a1)',
              fontSize: 12.5,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            {notice.tone === 'bad' ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
            <span>{notice.text}</span>
          </div>
        )}

        {/* Workspace principal : Galerie + Panneau de réglage latéral */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: selectedGame ? 'minmax(0, 1fr) 355px' : 'minmax(0, 1fr)',
            gap: 18,
            alignItems: 'start',
          }}
        >
          {/* Zone Galerie / Liste */}
          <div>
            {loading ? (
              <div className="card state-loading" style={{ padding: 56 }}>
                <span className="spinner" /> Recherche de vos jeux installés…
              </div>
            ) : filteredGames.length === 0 ? (
              <div className="card state-empty" style={{ padding: 56 }}>
                <Gamepad2 size={28} style={{ color: 'var(--muted)', margin: '0 auto 8px' }} />
                <b>Aucun jeu trouvé</b>
                <p>Installez un jeu depuis Steam, Epic, Riot ou Xbox puis actualisez.</p>
              </div>
            ) : viewMode === 'grid' ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(178px, 1fr))',
                  gap: 14,
                }}
              >
                {filteredGames.map((game) => {
                  const isSelected = selectedGame?.name === game.name;
                  const isHovered = hoveredName === game.name;
                  const isOptimized = Boolean(profiles[game.name]);
                  const isRunning = isGameRunning(game);

                  return (
                    <div
                      key={`${game.launcher}::${game.name}`}
                      onClick={() => setSelectedGame(game)}
                      onMouseEnter={() => setHoveredName(game.name)}
                      onMouseLeave={() => setHoveredName(null)}
                      style={{
                        position: 'relative',
                        aspectRatio: '2 / 3',
                        borderRadius: 10,
                        overflow: 'hidden',
                        cursor: 'pointer',
                        background: 'var(--surface)',
                        border: isSelected ? '2px solid var(--a1)' : '1px solid var(--line)',
                        boxShadow: isHovered || isSelected ? '0 10px 28px rgba(0,0,0,0.55)' : '0 4px 12px rgba(0,0,0,0.3)',
                        transform: isHovered ? 'translateY(-3px)' : 'none',
                        transition: 'transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease',
                      }}
                    >
                      <div style={{ position: 'absolute', inset: 0, transform: isHovered ? 'scale(1.04)' : 'scale(1)', transition: 'transform 0.3s ease' }}>
                        <GameArtwork game={game} portrait />
                      </div>

                      {/* Ombre bas pour lisibilité parfaite */}
                      <div
                        style={{
                          position: 'absolute',
                          inset: 0,
                          background: isHovered
                            ? 'linear-gradient(to top, rgba(8,10,14,0.96) 0%, rgba(8,10,14,0.58) 55%, rgba(8,10,14,0.22) 100%)'
                            : 'linear-gradient(to top, rgba(8,10,14,0.92) 0%, rgba(8,10,14,0.2) 48%, rgba(8,10,14,0.18) 100%)',
                          transition: 'background 0.2s ease',
                        }}
                      />

                      {/* Haut de carte : statut */}
                      <div style={{ position: 'absolute', top: 9, left: 9, right: 9, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            padding: '2px 7px',
                            borderRadius: 5,
                            background: 'rgba(10,12,16,0.78)',
                            border: '1px solid rgba(255,255,255,0.14)',
                            color: '#eef2f6',
                            backdropFilter: 'blur(6px)',
                          }}
                        >
                          {game.launcher}
                        </span>
                        {isRunning ? (
                          <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 7px', borderRadius: 5, background: 'rgba(104,184,148,0.88)', color: '#09110d' }}>
                            En cours
                          </span>
                        ) : isOptimized ? (
                          <span style={{ width: 9, height: 9, borderRadius: '50%', background: 'var(--ok)', boxShadow: '0 0 8px var(--ok)' }} title="Optimisé" />
                        ) : null}
                      </div>

                      {/* Bas de carte : Titre + Actions au survol */}
                      <div
                        style={{
                          position: 'absolute',
                          bottom: 0,
                          left: 0,
                          right: 0,
                          padding: '12px 11px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div
                          title={game.name}
                          style={{
                            fontSize: 13,
                            fontWeight: 700,
                            color: '#ffffff',
                            lineHeight: 1.25,
                            display: '-webkit-box',
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: 'vertical',
                            overflow: 'hidden',
                          }}
                        >
                          {game.name}
                        </div>

                        {isHovered || isSelected || isRunning ? (
                          <div style={{ display: 'flex', gap: 6 }}>
                            {isRunning ? (
                              <button
                                type="button"
                                className="btn btn-danger btn-xs"
                                style={{ flex: 1, justifyContent: 'center', height: 28 }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleStopGame(game);
                                }}
                              >
                                <Square size={10} fill="currentColor" />
                                <span>Arrêter</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-primary btn-xs"
                                style={{ flex: 1, justifyContent: 'center', height: 28 }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleLaunch(game);
                                }}
                              >
                                <Play size={11} fill="currentColor" />
                                <span>Jouer</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              style={{ height: 28, background: 'rgba(20,23,28,0.85)', borderColor: 'rgba(255,255,255,0.2)' }}
                              title="Optimiser ce jeu"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedGame(game);
                              }}
                            >
                              <SlidersHorizontal size={12} />
                            </button>
                          </div>
                        ) : (
                          <div style={{ fontSize: 10.5, color: isOptimized ? 'var(--ok)' : 'rgba(255,255,255,0.58)' }}>
                            {isOptimized ? 'Profil optimisé' : 'Cliquer pour régler'}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="card list">
                {filteredGames.map((game) => {
                  const isSelected = selectedGame?.name === game.name;
                  const isOptimized = Boolean(profiles[game.name]);
                  return (
                    <div
                      key={`${game.launcher}::${game.name}`}
                      onClick={() => setSelectedGame(game)}
                      className="row clickable"
                      style={{
                        borderColor: isSelected ? 'var(--a1)' : undefined,
                        background: isSelected ? 'rgba(var(--a1r),0.08)' : undefined,
                      }}
                    >
                      <div style={{ width: 64, height: 36, borderRadius: 6, overflow: 'hidden', flexShrink: 0, border: '1px solid var(--line)' }}>
                        <GameArtwork game={game} portrait={false} />
                      </div>
                      <div className="rt">
                        <b>{game.name}</b>
                        <small>{game.launcher}</small>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {isGameRunning(game) && <span className="chip ok" style={{ fontSize: 10 }}>En cours</span>}
                        {isOptimized && <span className="chip acc" style={{ fontSize: 10 }}>Optimisé</span>}
                        {isGameRunning(game) ? (
                          <button
                            type="button"
                            className="btn btn-danger btn-xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleStopGame(game);
                            }}
                          >
                            <Square size={10} fill="currentColor" /> Arrêter
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-primary btn-xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleLaunch(game);
                            }}
                          >
                            <Play size={11} fill="currentColor" /> Jouer
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Panneau latéral droit style NVIDIA App */}
          {selectedGame && (
            <div className="card" style={{ position: 'sticky', top: 10, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
              {/* Visuel en-tête du jeu sélectionné */}
              <div style={{ position: 'relative', height: 145, overflow: 'hidden' }}>
                <GameArtwork game={selectedGame} portrait={false} />
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'linear-gradient(to top, var(--surface) 0%, rgba(0,0,0,0.3) 65%, rgba(0,0,0,0.45) 100%)',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setSelectedGame(null)}
                  style={{
                    position: 'absolute',
                    top: 10,
                    right: 10,
                    width: 26,
                    height: 26,
                    borderRadius: 6,
                    border: '1px solid rgba(255,255,255,0.2)',
                    background: 'rgba(0,0,0,0.6)',
                    color: '#fff',
                    display: 'grid',
                    placeItems: 'center',
                    cursor: 'pointer',
                  }}
                >
                  <X size={14} />
                </button>
              </div>

              <div style={{ padding: '0 18px 18px', display: 'flex', flexDirection: 'column', gap: 14, marginTop: -22, position: 'relative' }}>
                <div>
                  <span className="chip acc" style={{ fontSize: 10, marginBottom: 6 }}>{selectedGame.launcher}</span>
                  <h3 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: 'var(--fg-1)' }}>{selectedGame.name}</h3>
                  {selectedGame.path && (
                    <div
                      title={selectedGame.path}
                      style={{
                        fontSize: 11,
                        color: 'var(--muted)',
                        marginTop: 4,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      <FolderOpen size={11} style={{ flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{selectedGame.path}</span>
                    </div>
                  )}
                </div>

                {/* Boutons Lancer / Arrêter / Désinstaller */}
                <div style={{ display: 'flex', gap: 8 }}>
                  {isGameRunning(selectedGame) ? (
                    <button type="button" className="btn btn-danger" onClick={() => handleStopGame(selectedGame)} style={{ flex: 1, justifyContent: 'center' }}>
                      <Square size={13} fill="currentColor" />
                      <span>Arrêter le jeu</span>
                    </button>
                  ) : (
                    <button type="button" className="btn btn-primary" onClick={() => handleLaunch(selectedGame)} style={{ flex: 1, justifyContent: 'center' }}>
                      <Play size={14} fill="currentColor" />
                      <span>Jouer</span>
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost" onClick={() => handleUninstall(selectedGame)} title="Désinstaller ce jeu">
                    <Trash2 size={14} style={{ color: 'var(--bad)' }} />
                  </button>
                </div>

                {/* Paramètres d'optimisation NVIDIA-style */}
                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', letterSpacing: '0.05em', textTransform: 'uppercase' }}>
                    Optimisation du jeu
                  </div>

                  <div>
                    <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 }}>
                      <Cpu size={13} style={{ color: 'var(--a1)' }} /> Priorité processeur
                    </label>
                    <select
                      className="input"
                      value={editing.priority}
                      onChange={(e) => setEditing((p) => ({ ...p, priority: e.target.value as GameProfileConfig['priority'] }))}
                    >
                      <option value="Normal">Normale</option>
                      <option value="AboveNormal">Élevée (recommandé)</option>
                      <option value="High">Maximale</option>
                    </select>
                  </div>

                  <div>
                    <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 }}>
                      <Zap size={13} style={{ color: 'var(--a1)' }} /> Mode d’énergie Windows
                    </label>
                    <select
                      className="input"
                      value={editing.powerPlan}
                      onChange={(e) => setEditing((p) => ({ ...p, powerPlan: e.target.value as GameProfileConfig['powerPlan'] }))}
                    >
                      <option value="performance">Haute performance en jeu</option>
                      <option value="default">Standard Windows</option>
                    </select>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0' }}>
                    <span style={{ fontSize: 12, color: 'var(--fg-2)', fontWeight: 600 }}>Alléger les navigateurs</span>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={editing.suspendBrowsers}
                        onChange={(e) => setEditing((p) => ({ ...p, suspendBrowsers: e.target.checked }))}
                      />
                      <span className="toggle-track" />
                      <span className="toggle-thumb" />
                    </label>
                  </div>

                  <div>
                    <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 }}>
                      <Globe size={13} style={{ color: 'var(--a1)' }} /> Limite réseau sortante (Kbps)
                    </label>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      max={100000}
                      step={100}
                      value={editing.throttleKbps}
                      onChange={(e) => setEditing((p) => ({ ...p, throttleKbps: Math.max(0, Number(e.target.value)) }))}
                    />
                    <span style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block', marginTop: 3 }}>
                      0 = aucune limite appliquée
                    </span>
                  </div>

                  <button type="button" className="btn btn-success" onClick={handleApplyProfile} disabled={saving} style={{ justifyContent: 'center' }}>
                    {saving ? 'Enregistrement…' : 'Optimiser avec ces réglages'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
