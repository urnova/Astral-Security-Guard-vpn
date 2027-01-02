import { useState, useEffect, useCallback, useRef } from 'react';
import Dashboard from './components/tabs/Dashboard';
import SecurityTab from './components/tabs/SecurityTab';
import PerformanceTab from './components/tabs/PerformanceTab';
import NetworkTab from './components/tabs/NetworkTab';
import GamingTab from './components/tabs/GamingTab';
import GameLibraryTab from './components/tabs/GameLibraryTab';
import VpnTab from './components/tabs/VpnTab';
import VaultTab from './components/tabs/VaultTab';
import SupportTab from './components/tabs/SupportTab';
import SettingsTab from './components/tabs/SettingsTab';
import Sidebar from './components/Sidebar';
import SplashScreen from './components/SplashScreen';
import AppTitlebar from './components/AppTitlebar';
import OnboardingWizard, { OnboardingData } from './components/OnboardingWizard';
import UpdateModal from './components/UpdateModal';
import DownloadScanModal from './components/DownloadScanModal';
import { SystemProvider } from './context/SystemContext';

const api = (window as any).vanguard;

const VALID_THEMES = ['vanguard-dark', 'cyber-cyan', 'midnight-purple', 'stealth-oled'] as const;
type ThemeId = typeof VALID_THEMES[number];

function readInitialTheme(): ThemeId {
  try {
    const saved = window.localStorage.getItem('vanguard_theme');
    if (saved && (VALID_THEMES as readonly string[]).includes(saved)) {
      return saved as ThemeId;
    }
  } catch {}
  return 'vanguard-dark';
}

export default function App() {
  const [activeTab, setActiveTab]         = useState('dashboard');
  const [gamingModeActive, setGaming]     = useState(false);
  const [currentGame, setCurrentGame]     = useState<string | null>(null);
  const [updateInfo, setUpdateInfo]       = useState<any>(null);
  const [updaterState, setUpdaterState]   = useState<any>(null);
  const [updateModalMinimized, setUpdateModalMinimized] = useState(false);
  const [isAdmin, setIsAdmin]             = useState(true);
  const [dndEnabled, setDndEnabled]       = useState(false);
  const [firstName, setFirstName]         = useState('');
  const [lastName, setLastName]           = useState('');
  const [theme, setTheme]                 = useState<ThemeId>(readInitialTheme);
  const [splashDone, setSplashDone]       = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [profileData, setProfileData]       = useState<any>(null);
  const shownUpdateVerRef                   = useRef<string | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { window.localStorage.setItem('vanguard_theme', theme); } catch {}
  }, [theme]);

  // Refresh profile & preferences from main
  const refreshProfile = useCallback(() => {
    api?.getProfile?.().then((p: any) => {
      if (p) {
        setProfileData(p);
        if (p.firstName !== undefined) setFirstName(p.firstName);
        if (p.lastName  !== undefined) setLastName(p.lastName);
        if (p.theme && (VALID_THEMES as readonly string[]).includes(p.theme)) {
          setTheme(p.theme as ThemeId);
          try { window.localStorage.setItem('vanguard_theme', p.theme); } catch {}
        }
        if (typeof p.dndEnabled === 'boolean') {
          setDndEnabled(p.dndEnabled);
        }
        if (typeof p.reduceAnimations === 'boolean') {
          document.documentElement.classList.toggle('reduce-motion', p.reduceAnimations);
        }
        if (typeof p.onboardingCompleted === 'boolean') {
          setShowOnboarding(!p.onboardingCompleted);
        }
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!api) return;

    // Initial profile load
    refreshProfile();

    // Admin status
    api.getAdminStatus?.().then((res: any) => {
      if (res && typeof res.isAdmin === 'boolean') setIsAdmin(res.isAdmin);
    });

    const cleanupAdmin  = api.on('admin:status', (d: any) => {
      if (d && typeof d.isAdmin === 'boolean') setIsAdmin(d.isAdmin);
    });
    const cleanupStart  = api.on('gaming:game-started', (e: any) => {
      setGaming(true); setCurrentGame(e.gameName || 'Jeu détecté');
    });
    const cleanupStop   = api.on('gaming:game-stopped', () => {
      setGaming(false); setCurrentGame(null);
    });
    const applyUpdaterState = (s: any) => {
      if (!s) return;
      setUpdaterState(s);
      const ver = s?.updateInfo?.version ? String(s.updateInfo.version) : '';
      const activeStatus =
        s?.status === 'available' ||
        s?.status === 'downloading' ||
        (s?.status === 'downloaded' && !s?.isDeferred);
      if (activeStatus && s?.updateInfo && ver) {
        if (shownUpdateVerRef.current !== ver && !s?.isDeferred) {
          shownUpdateVerRef.current = ver;
          setUpdateInfo(s.updateInfo);
          setUpdateModalMinimized(false);
        } else {
          setUpdateInfo((prev: any) => prev || s.updateInfo);
        }
      }
    };

    // Lecture immédiate de l'état updater (évite de rater une détection survenue pendant le splash/boot)
    api.getUpdaterState?.().then(applyUpdaterState).catch(() => {});

    const cleanupUpdate = api.on('updater:state-changed', applyUpdaterState);
    const cleanupProfile = api.on('profile:updated', () => refreshProfile());

    // Tray listeners
    const cleanupNav = api.on('navigation:go-to', (targetTab: string) => {
      if (targetTab) setActiveTab(targetTab);
    });
    const cleanupScanTrigger = api.on('action:trigger-scan', () => {
      setActiveTab('security');
      api?.startScan?.({ mode: 'quick' }).catch(() => {});
    });
    const cleanupGamingToggle = api.on('gaming:toggle-manual', () => {
      setGaming((prev) => {
        const next = !prev;
        api?.toggleGaming?.(next);
        return next;
      });
    });

    return () => {
      cleanupAdmin?.();
      cleanupStart?.();
      cleanupStop?.();
      cleanupUpdate?.();
      cleanupProfile?.();
      cleanupNav?.();
      cleanupScanTrigger?.();
      cleanupGamingToggle?.();
    };
  }, [refreshProfile]);

  // Rapports automatiques de crashs/erreurs renderer (auto-censurés côté Rust, dédupliqués, max 5/session)
  useEffect(() => {
    if (!api?.reportError) return;
    const seen = new Set<string>();
    let count = 0;
    const sendErr = (errorType: string, message: string, stack?: string) => {
      const msg = String(message || '').trim();
      if (!msg || count >= 5) return;
      const key = `${errorType}:${msg.slice(0, 120)}`;
      if (seen.has(key)) return;
      seen.add(key);
      count += 1;
      api.reportError({ errorType, level: 'error', message: msg, stack }).catch(() => {});
    };
    const onError = (e: ErrorEvent) => {
      sendErr(e.error?.name || 'WindowError', e.message || e.error?.message || 'Erreur JS', e.error?.stack);
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      const r: any = e.reason;
      sendErr('UnhandledRejection', r?.message || String(r || 'Promise rejetée'), r?.stack);
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);

  const handleFinishOnboarding = async (data: OnboardingData) => {
    setFirstName(data.firstName);
    setLastName(data.lastName);
    setTheme(data.theme);
    setShowOnboarding(false);

    // Save full preferences
    if (api) {
      await api.saveUserProfile?.({
        ...data,
        onboardingCompleted: true,
      });
      await api.setAutostart?.(data.openAtLogin);
      await api.setMinimizeToTray?.(data.minimizeToTray);
      if (typeof (data as any).downloadScannerEnabled === 'boolean') {
        await api.saveScannerConfig?.({ enabled: (data as any).downloadScannerEnabled });
      }
      if ((data as any).aiBriefConsent) {
        await api.setAiConsent?.((data as any).aiBriefConsent === true ? 'granted' : String((data as any).aiBriefConsent));
      }
      if (typeof (data as any).autoUpdateEnabled === 'boolean') {
        await api.setAutoUpdate?.((data as any).autoUpdateEnabled);
      }
      if (typeof (data as any).scheduledMaintenanceEnabled === 'boolean') {
        await api.saveMaintenanceSchedule?.({ enabled: (data as any).scheduledMaintenanceEnabled });
      }
      if (typeof (data as any).gamingAutoDetect === 'boolean') {
        await api.setAutoDetect?.((data as any).gamingAutoDetect);
      }
      if (typeof (data as any).hudEnabled === 'boolean') {
        await api.hudSetState?.((data as any).hudEnabled);
      }
      if (typeof (data as any).notificationsEnabled === 'boolean' || typeof (data as any).soundEnabled === 'boolean') {
        await api.notifications?.savePrefs?.({
          notificationsEnabled: (data as any).notificationsEnabled ?? true,
          soundEnabled: (data as any).soundEnabled ?? false,
        });
      }
    }
  };

  const handleThemeChange = (newTheme: string) => {
    const valid = ['vanguard-dark', 'cyber-cyan', 'midnight-purple', 'stealth-oled'] as const;
    if (valid.includes(newTheme as any)) {
      setTheme(newTheme as any);
      api?.saveUserProfile?.({ theme: newTheme });
    }
  };

  const handleDndChange = (val: boolean) => {
    setDndEnabled(val);
    api?.notifications?.savePrefs?.({ dndEnabled: val });
  };

  return (
    <SystemProvider>
      <div className="app-root" data-gaming={gamingModeActive} data-theme={theme}>
        {/* Integrated Splash Transition */}
        {!splashDone && <SplashScreen onFinish={() => setSplashDone(true)} />}

        {/* Onboarding Initial Setup Wizard */}
        {splashDone && showOnboarding && (
          <OnboardingWizard
            initialFirstName={firstName}
            initialLastName={lastName}
            initialTheme={theme}
            initialData={profileData}
            onFinish={handleFinishOnboarding}
            onCancel={() => setShowOnboarding(false)}
          />
        )}



        {/* Dedicated Window Drag & Full-Width Titlebar Strip (with reserved window controls area) */}
        <AppTitlebar
          gamingActive={gamingModeActive}
          currentGame={currentGame}
          updaterState={updaterState}
          onRestoreUpdate={() => {
            setUpdateModalMinimized(false);
            if (updaterState?.updateInfo) setUpdateInfo(updaterState.updateInfo);
          }}
        />

        <div className="app-body">
          <Sidebar
            activeTab={activeTab}
            onTabChange={setActiveTab}
            gamingActive={gamingModeActive}
            currentGame={currentGame}
            firstName={firstName}
            lastName={lastName}
          />

          <div className="app-main">
            {/* Main content: Persistent Tab Panes with zero state-reset when switching */}
            <main className="app-content">
              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'dashboard' ? 'block' : 'none' }}>
                <Dashboard
                  gamingActive={gamingModeActive}
                  currentGame={currentGame}
                  onTabChange={setActiveTab}
                  firstName={firstName}
                />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'security' ? 'block' : 'none' }}>
                <SecurityTab />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'performance' ? 'block' : 'none' }}>
                <PerformanceTab gamingActive={gamingModeActive} />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'network' ? 'block' : 'none' }}>
                <NetworkTab gamingActive={gamingModeActive} />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'gaming' ? 'block' : 'none' }}>
                <GamingTab
                  gamingActive={gamingModeActive}
                  currentGame={currentGame}
                  onGamingToggle={setGaming}
                />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'games' ? 'block' : 'none' }}>
                <GameLibraryTab
                  gamingActive={gamingModeActive}
                  currentGame={currentGame}
                />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'vpn' ? 'block' : 'none' }}>
                <VpnTab />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'vault' ? 'block' : 'none' }}>
                <div className="pane-scroll">
                  <VaultTab />
                </div>
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'support' ? 'block' : 'none' }}>
                <SupportTab />
              </div>

              <div className="tab-pane" style={{ height: '100%', display: activeTab === 'settings' ? 'block' : 'none' }}>
                <div className="pane-scroll">
                <SettingsTab
                  dndEnabled={dndEnabled}
                  onDndChange={handleDndChange}
                  onProfileSaved={refreshProfile}
                  onRelaunchOnboarding={() => setShowOnboarding(true)}
                  currentTheme={theme}
                  onThemeChange={handleThemeChange}
                  onOpenSupport={() => setActiveTab('support')}
                />
                </div>
              </div>
            </main>
          </div>
        </div>

        <DownloadScanModal />
        {updateInfo && !updateModalMinimized && (
          <UpdateModal
            info={updateInfo}
            gamingActive={gamingModeActive}
            onMinimizeToBackground={() => setUpdateModalMinimized(true)}
            onClose={() => {
              setUpdateModalMinimized(false);
              setUpdateInfo(null);
            }}
          />
        )}
      </div>
    </SystemProvider>
  );
}

