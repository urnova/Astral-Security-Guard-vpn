import { useState, useEffect, useMemo } from 'react';
import {
  Gamepad2,
  Play,
  SlidersHorizontal,
  Search,
  RefreshCw,
  Trash2,
  X,
  CheckCircle2,
  Cpu,
  Zap,
  Globe,
  Sparkles,
  AlertTriangle,
} from 'lucide-react';

const api = (window as any).vanguard;

export interface LibraryGame {
  name: string;
  launcher: string;
  initial: string;
  bannerUrl?: string;
  appId?: string;
  path?: string;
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

function LauncherBadge({ launcher }: { launcher: string }) {
  const palette: Record<string, string> = {
    Steam: 'rgba(var(--a1r), 0.2)',
    'Epic Games': 'rgba(255, 255, 255, 0.14)',
    'Riot Games': 'rgba(223, 133, 133, 0.22)',
    Xbox: 'rgba(104, 184, 148, 0.2)',
    EA: 'rgba(214, 173, 104, 0.2)',
    GOG: 'rgba(180, 169, 214, 0.2)',
    Rockstar: 'rgba(214, 173, 104, 0.22)',
    Ubisoft: 'rgba(122, 167, 212, 0.2)',
  };

  return (
    <span
      style={{
        fontSize: 10,
        fontWeight: 700,
        padding: '3px 8px',
        borderRadius: 6,
        background: palette[launcher] || 'rgba(0, 0, 0, 0.65)',
        border: '1px solid rgba(255, 255, 255, 0.16)',
        color: '#ffffff',
        backdropFilter: 'blur(6px)',
        letterSpacing: '0.02em',
      }}
    >
      {launcher}
    </span>
  );
}

function PosterArt({ game }: { game: LibraryGame }) {
  const [failed, setFailed] = useState(false);

  if (game.bannerUrl && !failed) {
    return (
      <img
        src={game.bannerUrl}
        alt={game.name}
        onError={() => setFailed(true)}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          transition: 'transform 0.35s ease',
          display: 'block',
        }}
      />
    );
  }

  const hash = [...game.name].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const hueOffset = (hash % 30) - 15;

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background: `linear-gradient(145deg, rgba(var(--a1r), 0.28) 0%, var(--bg-elevated) 55%, var(--bg) 100%)`,
        filter: `hue-rotate(${hueOffset}deg)`,
        position: 'relative',
      }}
    >
      <div
        style={{
          fontSize: 56,
          fontWeight: 800,
          color: 'rgba(255,255,255,0.12)',
          letterSpacing: '-0.04em',
          userSelect: 'none',
        }}
      >
        {game.initial}
      </div>
      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)', marginTop: 4 }}>{game.launcher}</div>
    </div>
  );
}

export default function GameLibraryTab({
  currentGame,
  gamingActive,
  onOpenPerformance,
}: {
  currentGame?: string | null;
  gamingActive?: boolean;
  onOpenPerformance?: () => void;
}) {
  const [games, setGames] = useState<LibraryGame[]>([]);
  const [profiles, setProfiles] = useState<Record<string, GameProfileConfig>>({});
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [launcherFilter, setLauncherFilter] = useState('Tous');
  const [sortBy, setSortBy] = useState<'alpha' | 'optimized' | 'launcher'>('alpha');
  const [selectedGame, setSelectedGame] = useState<LibraryGame | null>(null);
  const [editing, setEditing] = useState<GameProfileConfig>(DEFAULT_PROFILE);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'bad' | 'info' } | null>(null);

  const flash = (text: string, tone: 'ok' | 'bad' | 'info' = 'info') => {
    setNotice({ text, tone });
    setTimeout(() => setNotice(null), 4000);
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
        appId: g.appId,
        path: g.path,
      }));
      setGames(normalized);
      setSelectedGame((prev) => prev || normalized[0] || null);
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

  const featuredGame = useMemo(() => {
    if (currentGame) {
      const running = games.find((g) => g.name.toLowerCase() === currentGame.toLowerCase());
      if (running) return running;
    }
    return selectedGame || filteredGames[0] || games[0] || null;
  }, [currentGame, games, selectedGame, filteredGames]);

  const handleLaunch = async (game: LibraryGame) => {
    flash(`Démarrage de ${game.name}…`, 'info');
    try {
      const res = await api?.launchGame?.(game);
      if (res?.success) {
        flash(res.message || `${game.name} lancé.`, 'ok');
      } else {
        flash(res?.error || `Impossible de lancer ${game.name}.`, 'bad');
      }
    } catch (e: any) {
      flash(e?.message || `Erreur au lancement de ${game.name}.`, 'bad');
    }
  };

  const handleUninstall = async (game: LibraryGame) => {
    try {
      const res = await api?.uninstallGame?.(game);
      if (res?.success) {
        flash(res.message || `Désinstallation lancée pour ${game.name}.`, 'info');
      } else {
        flash(res?.error || `Impossible de désinstaller ${game.name}.`, 'bad');
      }
    } catch (e: any) {
      flash(e?.message || `Erreur désinstallation.`, 'bad');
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
      });

      if (res?.success) {
        if (editing.throttleKbps > 0 && selectedGame.path) {
          await api?.setQos?.({ name: selectedGame.name, appPath: selectedGame.path, throttleKbps: editing.throttleKbps }).catch(() => {});
        } else {
          await api?.removeQos?.(selectedGame.name).catch(() => {});
        }
        setProfiles((prev) => ({ ...prev, [selectedGame.name]: { ...editing } }));
        flash(`Réglages enregistrés pour ${selectedGame.name}.`, 'ok');
      } else {
        flash(res?.error || "Impossible d'enregistrer ces réglages.", 'bad');
      }
    } catch (e: any) {
      flash(e?.message || 'Erreur lors de la sauvegarde.', 'bad');
    } finally {
      setSaving(false);
    }
  };

  const optimizedCount = Object.keys(profiles).filter((name) => games.some((g) => g.name === name)).length;

  return (
    <div className="page-scroll">
      <div className="page" style={{ paddingBottom: 40 }}>
        {/* En-tête */}
        <div className="page-header" style={{ marginBottom: 16 }}>
          <div>
            <h1>Bibliothèque de jeux</h1>
            <p className="sub">Lancez vos jeux et configurez leur profil de performance individuel en un clic.</p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="chip">{games.length} jeu{games.length > 1 ? 'x' : ''}</span>
            <span className="chip ok">{optimizedCount} configuré{optimizedCount > 1 ? 's' : ''}</span>
            {onOpenPerformance && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenPerformance}>
                <Zap size={14} style={{ color: 'var(--a1)' }} />
                <span>Réglages Performance</span>
              </button>
            )}
          </div>
        </div>

        {/* Notification */}
        {notice && (
          <div
            style={{
              marginBottom: 16,
              padding: '10px 14px',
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

        {/* Spotlight Banner (style NVIDIA App) */}
        {featuredGame && (
          <div
            className="card"
            style={{
              position: 'relative',
              overflow: 'hidden',
              marginBottom: 20,
              minHeight: 196,
              display: 'flex',
              alignItems: 'flex-end',
              borderColor: 'rgba(var(--a1r), 0.3)',
            }}
          >
            <div style={{ position: 'absolute', inset: 0, opacity: 0.42 }}>
              <PosterArt game={featuredGame} />
            </div>
            <div
              style={{
                position: 'absolute',
                inset: 0,
                background: 'linear-gradient(90deg, var(--bg) 15%, rgba(0,0,0,0.65) 55%, rgba(0,0,0,0.35) 100%)',
              }}
            />
            <div
              style={{
                position: 'relative',
                zIndex: 1,
                width: '100%',
                padding: '22px 26px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-end',
                flexWrap: 'wrap',
                gap: 16,
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                  <LauncherBadge launcher={featuredGame.launcher} />
                  {gamingActive && currentGame?.toLowerCase() === featuredGame.name.toLowerCase() && (
                    <span className="chip ok">En cours</span>
                  )}
                  {profiles[featuredGame.name] && (
                    <span className="chip">
                      <Sparkles size={11} /> Profil enregistré
                    </span>
                  )}
                </div>
                <h2 style={{ margin: 0, fontSize: 24, fontWeight: 800, color: '#fff', letterSpacing: '-0.02em' }}>
                  {featuredGame.name}
                </h2>
                <p style={{ margin: '5px 0 0', fontSize: 12.5, color: 'rgba(255,255,255,0.75)' }}>
                  {profiles[featuredGame.name]
                    ? `Priorité ${profiles[featuredGame.name].priority} · Alimentation ${profiles[featuredGame.name].powerPlan === 'performance' ? 'Haute performance' : 'Équilibrée'}`
                    : 'Cliquez sur « Configurer » pour personnaliser la priorité et l’alimentation de ce jeu.'}
                </p>
              </div>

              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" className="btn btn-primary" onClick={() => handleLaunch(featuredGame)}>
                  <Play size={15} fill="currentColor" />
                  <span>Jouer</span>
                </button>
                <button type="button" className="btn btn-ghost" onClick={() => setSelectedGame(featuredGame)}>
                  <SlidersHorizontal size={14} />
                  <span>Configurer</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Barre de filtres & recherche */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 16,
          }}
        >
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {launchers.map((l) => (
              <button
                key={l}
                type="button"
                onClick={() => setLauncherFilter(l)}
                className={`btn btn-xs ${launcherFilter === l ? 'btn-primary' : 'btn-ghost'}`}
                style={{ borderRadius: 999, padding: '6px 12px' }}
              >
                {l}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative' }}>
              <Search size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
              <input
                className="input"
                type="text"
                placeholder="Rechercher un jeu…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ paddingLeft: 30, width: 200, height: 34 }}
              />
            </div>

            <select
              className="input"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as any)}
              style={{ width: 155, height: 34 }}
            >
              <option value="alpha">Tri : Nom (A-Z)</option>
              <option value="optimized">Tri : Configurés</option>
              <option value="launcher">Tri : Plateforme</option>
            </select>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => loadLibrary(true)}
              disabled={loading}
              title="Rechercher les jeux installés"
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        {/* Grille principale + Panneau inspecteur à droite */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: selectedGame ? 'minmax(0, 1fr) 330px' : 'minmax(0, 1fr)',
            gap: 18,
            alignItems: 'start',
          }}
        >
          {/* Grille cartes style NVIDIA App */}
          <div>
            {loading ? (
              <div className="card state-loading" style={{ padding: 48 }}>
                <span className="spinner" /> Détection de vos jeux Steam, Epic Games, Riot, Xbox, EA et GOG…
              </div>
            ) : filteredGames.length === 0 ? (
              <div className="card state-empty" style={{ padding: 48 }}>
                <Gamepad2 size={28} style={{ color: 'var(--muted)', margin: '0 auto 8px' }} />
                <b>Aucun jeu trouvé</b>
                <p>Installez un jeu depuis votre lanceur habituel puis cliquez sur Actualiser.</p>
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                  gap: 14,
                }}
              >
                {filteredGames.map((game) => {
                  const isSelected = selectedGame?.name === game.name;
                  const hasProfile = Boolean(profiles[game.name]);

                  return (
                    <div
                      key={`${game.launcher}::${game.name}`}
                      onClick={() => setSelectedGame(game)}
                      className="card"
                      style={{
                        cursor: 'pointer',
                        overflow: 'hidden',
                        display: 'flex',
                        flexDirection: 'column',
                        borderColor: isSelected ? 'var(--a1)' : 'var(--line)',
                        boxShadow: isSelected ? '0 0 0 1px var(--a1)' : undefined,
                        transition: 'border-color 0.15s ease, transform 0.15s ease',
                      }}
                    >
                      <div style={{ position: 'relative', height: 155, overflow: 'hidden' }}>
                        <PosterArt game={game} />
                        <div
                          style={{
                            position: 'absolute',
                            inset: 0,
                            background: 'linear-gradient(to top, rgba(0,0,0,0.88) 0%, rgba(0,0,0,0.12) 55%, rgba(0,0,0,0.35) 100%)',
                          }}
                        />
                        <div style={{ position: 'absolute', top: 10, left: 10, right: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <LauncherBadge launcher={game.launcher} />
                          {hasProfile && (
                            <span
                              style={{
                                fontSize: 9.5,
                                fontWeight: 700,
                                padding: '2px 7px',
                                borderRadius: 999,
                                background: 'rgba(104, 184, 148, 0.24)',
                                border: '1px solid rgba(104, 184, 148, 0.5)',
                                color: 'var(--ok)',
                              }}
                            >
                              Optimisé
                            </span>
                          )}
                        </div>
                      </div>

                      <div style={{ padding: '12px 14px 14px', display: 'flex', flexDirection: 'column', gap: 10, flex: 1, justifyContent: 'space-between' }}>
                        <b
                          title={game.name}
                          style={{
                            fontSize: 13.5,
                            color: 'var(--fg-1)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {game.name}
                        </b>

                        <div style={{ display: 'flex', gap: 8 }}>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            style={{ flex: 1, justifyContent: 'center' }}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleLaunch(game);
                            }}
                          >
                            <Play size={12} fill="currentColor" />
                            <span>Jouer</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            title="Réglages du jeu"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedGame(game);
                            }}
                          >
                            <SlidersHorizontal size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Panneau d'optimisation individuel (droite) */}
          {selectedGame && (
            <div className="card card-p-lg" style={{ position: 'sticky', top: 12, padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <LauncherBadge launcher={selectedGame.launcher} />
                  <h3 style={{ margin: '8px 0 2px', fontSize: 16, fontWeight: 700, color: 'var(--fg-1)' }}>
                    {selectedGame.name}
                  </h3>
                  <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Réglages appliqués au lancement</span>
                </div>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setSelectedGame(null)}>
                  <X size={14} />
                </button>
              </div>

              <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                    <Cpu size={13} style={{ color: 'var(--a1)' }} /> Priorité du processeur
                  </label>
                  <select
                    className="input"
                    value={editing.priority}
                    onChange={(e) => setEditing((p) => ({ ...p, priority: e.target.value as GameProfileConfig['priority'] }))}
                  >
                    <option value="Normal">Normale (standard Windows)</option>
                    <option value="AboveNormal">Prioritaire (recommandé)</option>
                    <option value="High">Maximale (jeux exigeants)</option>
                  </select>
                </div>

                <div>
                  <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                    <Zap size={13} style={{ color: 'var(--a1)' }} /> Mode d’énergie Windows
                  </label>
                  <select
                    className="input"
                    value={editing.powerPlan}
                    onChange={(e) => setEditing((p) => ({ ...p, powerPlan: e.target.value as GameProfileConfig['powerPlan'] }))}
                  >
                    <option value="performance">Performances élevées pendant le jeu</option>
                    <option value="default">Laisser le mode actuel</option>
                  </select>
                </div>

                <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, cursor: 'pointer', fontSize: 12, color: 'var(--fg-2)' }}>
                  <span>Mettre les navigateurs en arrière-plan</span>
                  <input
                    type="checkbox"
                    checked={editing.suspendBrowsers}
                    onChange={(e) => setEditing((p) => ({ ...p, suspendBrowsers: e.target.checked }))}
                  />
                </label>

                <div>
                  <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                    <Globe size={13} style={{ color: 'var(--a1)' }} /> Limite réseau en ligne (optionnel)
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      max={100000}
                      step={100}
                      value={editing.throttleKbps}
                      onChange={(e) => setEditing((p) => ({ ...p, throttleKbps: Math.max(0, Number(e.target.value)) }))}
                    />
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Kbps</span>
                  </div>
                  <span style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block', marginTop: 4 }}>
                    0 = aucune limitation (recommandé).
                  </span>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                <button type="button" className="btn btn-primary" onClick={handleApplyProfile} disabled={saving} style={{ justifyContent: 'center' }}>
                  {saving ? 'Enregistrement…' : 'Enregistrer ces réglages'}
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="btn btn-success btn-sm" onClick={() => handleLaunch(selectedGame)} style={{ flex: 1, justifyContent: 'center' }}>
                    <Play size={13} fill="currentColor" /> Jouer
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => handleUninstall(selectedGame)} title="Désinstaller ce jeu">
                    <Trash2 size={13} style={{ color: 'var(--bad)' }} />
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

