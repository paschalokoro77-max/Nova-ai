import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  Bot,
  Cable,
  CandlestickChart as CandleIcon,
  Check,
  CheckCircle2,
  ChevronDown,
  History,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  Monitor,
  Moon,
  MoreHorizontal,
  Play,
  Radar,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sun,
  Target,
  TrendingUp,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ActivityEvent,
  AiSettings,
  AnalyticsSummary,
  AndroidActionQueueItem,
  AndroidDevicePublic,
  AndroidScreenAnalysisRecord,
  AssetDefinition,
  AssistedProposal,
  BrokerAccountRiskLimits,
  BrokerAssetInfo,
  BrokerCatalogItem,
  BrokerId,
  BrokerOrderRecord,
  BrokerOrderType,
  BrokerOrderValidationResult,
  BrokerPosition,
  BrokerQuote,
  BrokerStatusSnapshot,
  Candle,
  CandleFeedResponse,
  DashboardAccountSource,
  HealthStatus,
  InstrumentCompatibilityResult,
  ManagedBrokerAccountPublic,
  NavSection,
  OperatingMode,
  PaperTrade,
  RiskSettings,
  RiskStatus,
  ScannerRow,
  SignalRecord,
  ThemePreference,
  Timeframe,
  UnifiedMarketInstrument,
  UnifiedMarketsCatalogueResponse,
  ToastNotice,
  UserProfile,
} from './types';
import { apiRequest, sanitizeErrorMessage } from './lib/api';
import { describeIqVerificationDiagnostics } from './lib/iqDiagnostics';
import {
  fetchUserWorkspaceFromSupabase,
  getActiveSession,
  isAuthCallbackRoute,
  isSupabaseConfigured,
  loadSupabaseProfile,
  persistPaperTradeToSupabase,
  persistSignalToSupabase,
  signOutSupabase,
  supabase,
  syncSupabaseSettings,
} from './lib/supabase';
import { CandlestickChart } from './components/CandlestickChart';
import { EquityChart } from './components/EquityChart';
import { AuthGateView } from './components/AuthGateView';
import { AuthCallbackView } from './components/AuthCallbackView';
import { ConfirmDialog } from './components/ConfirmDialog';
import {
  CARD_SURFACE,
  INPUT_CLASS,
  NovaLogo,
  SELECT_CLASS,
  SUBTLE_PANEL,
  ThemeSwitcher,
} from './components/ui';
import {
  AnalyticsView,
  MarketScannerView,
  PaperTradingDeskView,
  SignalsView,
  TradeHistoryView,
} from './components/TradingViews';
import {
  BrokerConnectionsView,
  RiskManagementView,
  SettingsView,
} from './components/BrokerAndRiskViews';
import { NovaPayView } from './components/NovaPayView';

const LOCAL_PROFILE_KEY = 'novatrade_local_profile_v1';
const THEME_STORAGE_KEY = 'novatrade_theme_v1';

const NAV_GROUPS: Array<{
  title: string;
  items: Array<{ id: NavSection; label: string; icon: typeof LayoutDashboard }>;
}> = [
  {
    title: 'Workspace',
    items: [
      { id: 'overview', label: 'Overview', icon: LayoutDashboard },
      { id: 'scanner', label: 'AI Scanner', icon: Radar },
      { id: 'live-markets', label: 'Live Markets', icon: CandleIcon },
      { id: 'signals', label: 'Trading Signals', icon: Activity },
    ],
  },
  {
    title: 'Execution',
    items: [
      { id: 'paper-trading', label: 'Paper Trading', icon: Wallet },
      { id: 'history', label: 'Trade History', icon: History },
      { id: 'analytics', label: 'Performance Analytics', icon: BarChart3 },
    ],
  },
  {
    title: 'Controls',
    items: [
      { id: 'risk', label: 'Risk Management', icon: ShieldCheck },
      { id: 'brokers', label: 'Broker Connections', icon: Cable },
      { id: 'novapay', label: 'NovaPay Wallet', icon: Wallet },
      { id: 'settings', label: 'Settings', icon: Sliders },
    ],
  },
];

const NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);

function readStoredThemePreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    // Ignore storage read errors
  }
  return 'system';
}

export default function App() {
  const [inAuthCallback, setInAuthCallback] = useState(() => isAuthCallbackRoute());
  const [authReady, setAuthReady] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [supabaseAccessToken, setSupabaseAccessToken] = useState<string | null>(null);
  const [activeNav, setActiveNav] = useState<NavSection>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [lastSeenActivityCount, setLastSeenActivityCount] = useState(0);

  // Light / Dark / System theme management
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => readStoredThemePreference());
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    setSystemPrefersDark(mql.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  const resolvedTheme: 'light' | 'dark' =
    themePreference === 'system' ? (systemPrefersDark ? 'dark' : 'light') : themePreference;

  useEffect(() => {
    const root = document.documentElement;
    if (resolvedTheme === 'dark') root.classList.add('dark');
    else root.classList.remove('dark');

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', resolvedTheme === 'dark' ? '#060A13' : '#F8FAFC');
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themePreference);
    } catch {
      // Ignore storage errors
    }
  }, [resolvedTheme, themePreference]);

  // Market & Chart state
  const [assets, setAssets] = useState<AssetDefinition[]>([]);
  const [unifiedCatalogue, setUnifiedCatalogue] = useState<UnifiedMarketsCatalogueResponse | null>(null);
  const [catalogueLoading, setCatalogueLoading] = useState(false);
  const [catalogueError, setCatalogueError] = useState<string | null>(null);
  const [marketBrokerFilter, setMarketBrokerFilter] = useState<'all' | 'iq_option' | 'mt5' | 'reference'>('all');
  const [marketCategoryFilter, setMarketCategoryFilter] = useState<string>('ALL');
  const [marketStatusFilter, setMarketStatusFilter] = useState<'all' | 'open' | 'closed'>('all');
  const [marketSearchQuery, setMarketSearchQuery] = useState('');
  const [marketRouteAccountId, setMarketRouteAccountId] = useState<string>('');
  const [marketValidation, setMarketValidation] = useState<BrokerOrderValidationResult | null>(null);
  const [marketValidating, setMarketValidating] = useState(false);
  const [marketExpiryDraft, setMarketExpiryDraft] = useState<string>('60');
  const [selectedSymbol, setSelectedSymbol] = useState('EURUSD');
  const [selectedTimeframe, setSelectedTimeframe] = useState<Timeframe>('1m');
  const [candleFeed, setCandleFeed] = useState<CandleFeedResponse | null>(null);
  const [candleLoading, setCandleLoading] = useState(false);
  const [candleError, setCandleError] = useState<string | null>(null);
  const [streamRestartNonce, setStreamRestartNonce] = useState(0);

  // Platform state
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [mode, setMode] = useState<OperatingMode>('signals');
  const [autoArmed, setAutoArmed] = useState(false);
  const [autoStatus, setAutoStatus] = useState<string>('WAITING FOR OPPORTUNITY');
  const [riskStatus, setRiskStatus] = useState<RiskStatus | null>(null);
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  const [brokerStatus, setBrokerStatus] = useState<BrokerStatusSnapshot | null>(null);
  const [brokerCatalog, setBrokerCatalog] = useState<BrokerCatalogItem[]>([]);
  const [brokerAccounts, setBrokerAccounts] = useState<ManagedBrokerAccountPublic[]>([]);
  const [activeBrokerAccountId, setActiveBrokerAccountId] = useState<string | null>(null);
  const [autoBrokerExecution, setAutoBrokerExecution] = useState(false);
  const [brokerOrders, setBrokerOrders] = useState<BrokerOrderRecord[]>([]);
  const [dashboardSource, setDashboardSource] = useState<DashboardAccountSource>(() => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem('novatrade_dashboard_source');
      if (stored === 'paper' || stored === 'mt5' || stored === 'iq_option') {
        return stored;
      }
    }
    return 'paper';
  });
  const [mt5Positions, setMt5Positions] = useState<BrokerPosition[]>([]);
  const [mt5PositionsLoading, setMt5PositionsLoading] = useState(false);
  const [iqPositions, setIqPositions] = useState<BrokerPosition[]>([]);
  const [iqPositionsLoading, setIqPositionsLoading] = useState(false);
  const [androidDevices, setAndroidDevices] = useState<AndroidDevicePublic[]>([]);
  const [androidAnalyses, setAndroidAnalyses] = useState<AndroidScreenAnalysisRecord[]>([]);
  const [androidActions, setAndroidActions] = useState<AndroidActionQueueItem[]>([]);

  // Signals, Trades, Proposals, Analytics, Activity
  const [currentAnalysis, setCurrentAnalysis] = useState<SignalRecord | null>(null);
  const [signals, setSignals] = useState<SignalRecord[]>([]);
  const [scannerRows, setScannerRows] = useState<ScannerRow[]>([]);
  const [scanProgress, setScanProgress] = useState<{
    active: boolean;
    completed: number;
    total: number;
    currentSymbol: string | null;
    latestDirection: 'CALL' | 'PUT' | 'WAIT' | null;
  }>({ active: false, completed: 0, total: 0, currentSymbol: null, latestDirection: null });
  const [paperTrades, setPaperTrades] = useState<PaperTrade[]>([]);
  const [activeTrades, setActiveTrades] = useState<PaperTrade[]>([]);
  const [proposals, setProposals] = useState<AssistedProposal[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [activity, setActivity] = useState<ActivityEvent[]>([]);

  // Interactive controls, toasts, and confirmations
  const [manualStakeDraft, setManualStakeDraft] = useState('50');
  const [dashboardReady, setDashboardReady] = useState(false);
  const [dashboardLoadError, setDashboardLoadError] = useState<string | null>(null);
  const [brokerSyncing, setBrokerSyncing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const dashboardReadyRef = useRef(false);
  const serverHydratedFromSupabaseRef = useRef(false);
  const authProfileUserIdRef = useRef<string | null>(null);
  const userTouchedDashboardSourceRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const brokerSyncInFlightRef = useRef(false);
  const brokerActionInFlightRef = useRef(false);
  const lastAssetsFetchAtRef = useRef(0);
  const assetsLoadedRef = useRef(false);
  const iqRateLimitUntilRef = useRef(0);
  const lastAutoReconcileAtRef = useRef(0);
  const autoReconcileInFlightRef = useRef(false);
  const brokerStatusRef = useRef<BrokerStatusSnapshot | null>(null);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const [confirmState, setConfirmState] = useState<{
    type: 'emergency-stop' | 'reset-daily' | 'arm-auto' | null;
    payload?: boolean;
  }>({ type: null });

  const pushToast = useCallback((kind: ToastNotice['kind'], title: string, message: string) => {
    const safeMessage =
      kind === 'error'
        ? sanitizeErrorMessage(message, 'An unexpected error occurred. Please try again.')
        : sanitizeErrorMessage(message, message);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [{ id, kind, title, message: safeMessage, createdAt: new Date().toISOString() }, ...prev].slice(0, 4));
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5200);
  }, []);

  const authHeaders = useMemo<Record<string, string>>(() => {
    const headers: Record<string, string> = {};
    if (supabaseAccessToken) {
      headers.Authorization = `Bearer ${supabaseAccessToken}`;
    }
    return headers;
  }, [supabaseAccessToken]);

  const resetWorkspaceClientState = useCallback(() => {
    dashboardReadyRef.current = false;
    serverHydratedFromSupabaseRef.current = false;
    authProfileUserIdRef.current = null;
    userTouchedDashboardSourceRef.current = false;
    assetsLoadedRef.current = false;
    lastAssetsFetchAtRef.current = 0;
    brokerStatusRef.current = null;
    setDashboardReady(false);
    setDashboardLoadError(null);
    setBrokerSyncing(false);
    setHealth(null);
    setRiskStatus(null);
    setAiSettings(null);
    setAutoArmed(false);
    setAutoStatus('WAITING FOR OPPORTUNITY');
    setBrokerStatus(null);
    setBrokerCatalog([]);
    setBrokerAccounts([]);
    setActiveBrokerAccountId(null);
    setAutoBrokerExecution(false);
    setBrokerOrders([]);
    setPaperTrades([]);
    setActiveTrades([]);
    setSignals([]);
    setProposals([]);
    setAnalytics(null);
    setActivity([]);
    setCurrentAnalysis(null);
  }, []);

  // Auth & persistent session initialization
  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      if (import.meta.env.PROD) {
        localStorage.removeItem(LOCAL_PROFILE_KEY);
        setProfile(null);
        setAuthReady(true);
        return;
      }
      try {
        const saved = localStorage.getItem(LOCAL_PROFILE_KEY);
        setProfile(saved ? (JSON.parse(saved) as UserProfile) : null);
      } catch {
        setProfile(null);
      }
      setAuthReady(true);
      return;
    }

    let mounted = true;
    supabase.auth.getSession().then(async ({ data }) => {
      if (!mounted) return;
      if (data.session?.user) {
        const uid = data.session.user.id;
        setSupabaseAccessToken(data.session.access_token);
        if (authProfileUserIdRef.current !== uid) {
          authProfileUserIdRef.current = uid;
          const p = await loadSupabaseProfile(uid, data.session.user.email || '');
          if (mounted) setProfile(p);
        }
      } else {
        authProfileUserIdRef.current = null;
        setProfile(null);
      }
      setAuthReady(true);
    });

    const { data: sub } = supabase.auth.onAuthStateChange(async (_event, session) => {
      if (!mounted) return;
      if (session?.user) {
        const uid = session.user.id;
        setSupabaseAccessToken(session.access_token);
        if (authProfileUserIdRef.current !== uid) {
          if (authProfileUserIdRef.current !== null) {
            resetWorkspaceClientState();
          }
          authProfileUserIdRef.current = uid;
          const p = await loadSupabaseProfile(uid, session.user.email || '');
          if (mounted) setProfile(p);
        }
      } else {
        setSupabaseAccessToken(null);
        resetWorkspaceClientState();
        setProfile(null);
      }
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, [resetWorkspaceClientState]);

  const syncLiveBrokerAndAssets = useCallback(
    async (force: boolean, currentOrders?: BrokerOrderRecord[]) => {
      if (!force && brokerSyncInFlightRef.current) return;
      brokerSyncInFlightRef.current = true;
      setBrokerSyncing(true);
      try {
        const now = Date.now();
        const shouldFetchAssets = force || !assetsLoadedRef.current || now - lastAssetsFetchAtRef.current >= 60_000;
        const isIqCooldownActive = !force && now < iqRateLimitUntilRef.current && brokerStatusRef.current !== null;

        const [brokerRes, accountsRes, assetsRes] = await Promise.all([
          isIqCooldownActive
            ? Promise.resolve(brokerStatusRef.current!)
            : apiRequest<BrokerStatusSnapshot>('/api/broker/status', { headers: authHeaders }).catch(() => null),
          apiRequest<{
            activeAccountId: string | null;
            autoExecuteBrokerDemo?: boolean;
            accounts: ManagedBrokerAccountPublic[];
          }>('/api/brokers/accounts', { headers: authHeaders }).catch(() => null),
          shouldFetchAssets && !isIqCooldownActive
            ? apiRequest<{ assets: AssetDefinition[] }>('/api/market/assets', { headers: authHeaders }).catch(() => null)
            : Promise.resolve(null),
        ]);

        if (brokerRes) {
          brokerStatusRef.current = brokerRes;
          if (brokerRes.diagnostics?.rateLimited) {
            const parsedUntil = brokerRes.diagnostics.cooldownUntil ? Date.parse(brokerRes.diagnostics.cooldownUntil) : NaN;
            const fallbackUntil =
              Date.now() + Math.max(1, Number(brokerRes.diagnostics.retryAfterSeconds ?? 15)) * 1000;
            const baseUntil = Number.isFinite(parsedUntil) ? Math.max(parsedUntil, Date.now() + 1_000) : fallbackUntil;
            const jitterMs = 750 + Math.floor(Math.random() * 1_250);
            iqRateLimitUntilRef.current = Math.max(iqRateLimitUntilRef.current, baseUntil + jitterMs);
          } else {
            iqRateLimitUntilRef.current = 0;
          }
          setBrokerStatus(brokerRes);
        }

        if (accountsRes) {
          setBrokerAccounts(Array.isArray(accountsRes.accounts) ? accountsRes.accounts.filter(Boolean) : []);
          setActiveBrokerAccountId(accountsRes.activeAccountId ?? null);
          setAutoBrokerExecution(Boolean(accountsRes.autoExecuteBrokerDemo));
        }

        if (assetsRes && Array.isArray(assetsRes.assets)) {
          setAssets(assetsRes.assets);
          assetsLoadedRef.current = assetsRes.assets.length > 0;
          lastAssetsFetchAtRef.current = Date.now();
        }

        const ordersSnapshot = currentOrders ?? [];
        if (
          !isIqCooldownActive &&
          !autoReconcileInFlightRef.current &&
          Date.now() - lastAutoReconcileAtRef.current >= 15_000 &&
          ordersSnapshot.some((ord) => ord.status === 'PENDING_RECONCILIATION')
        ) {
          autoReconcileInFlightRef.current = true;
          lastAutoReconcileAtRef.current = Date.now();
          void apiRequest<{ updatedCount: number; orders: BrokerOrderRecord[] }>('/api/brokers/orders/reconcile', {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({}),
          })
            .then((reconcileRes) => {
              if (Array.isArray(reconcileRes?.orders) && reconcileRes.updatedCount > 0) {
                setBrokerOrders(reconcileRes.orders);
              }
            })
            .catch(() => {
              // Non-blocking background sync: backend scheduler also retries automatically.
            })
            .finally(() => {
              autoReconcileInFlightRef.current = false;
            });
        }
      } finally {
        brokerSyncInFlightRef.current = false;
        setBrokerSyncing(false);
      }
    },
    [authHeaders]
  );

  const refreshPlatformState = useCallback(
    async (forceOrEvent?: unknown) => {
      const force = forceOrEvent === true;
      if (!force && (refreshInFlightRef.current || brokerActionInFlightRef.current)) {
        return;
      }
      refreshInFlightRef.current = true;
      if (!dashboardReadyRef.current) {
        setDashboardLoadError(null);
      }
      try {
        interface DashboardBootstrapPayload {
          serverHydratedFromSupabase?: boolean;
          health: HealthStatus;
          riskStatus: RiskStatus;
          aiSettings: AiSettings;
          autoPaper: { armed: boolean; status?: string };
          dashboardSource?: DashboardAccountSource;
          paperTrades: { trades: PaperTrade[]; activeTrades: PaperTrade[] };
          signals: SignalRecord[];
          proposals: AssistedProposal[];
          analytics: AnalyticsSummary;
          activity: ActivityEvent[];
          brokersCatalog: BrokerCatalogItem[];
          brokerAccounts: {
            activeAccountId: string | null;
            autoExecuteBrokerDemo?: boolean;
            accounts: ManagedBrokerAccountPublic[];
          };
          brokerOrders: BrokerOrderRecord[];
          android?: {
            devices?: AndroidDevicePublic[];
            analyses?: AndroidScreenAnalysisRecord[];
            actions?: AndroidActionQueueItem[];
          };
          assets?: AssetDefinition[];
        }

        let bootstrap: DashboardBootstrapPayload | null = null;
        try {
          const candidate = await apiRequest<DashboardBootstrapPayload>('/api/dashboard/bootstrap', {
            headers: authHeaders,
          });
          if (candidate && candidate.health && candidate.riskStatus && candidate.analytics) {
            bootstrap = candidate;
          }
        } catch (bootstrapErr) {
          const msg = bootstrapErr instanceof Error ? bootstrapErr.message : '';
          // Only fall back to individual core endpoints if /api/dashboard/bootstrap is missing (404)
          if (!msg.includes('404')) {
            throw bootstrapErr;
          }
        }

        if (bootstrap) {
          serverHydratedFromSupabaseRef.current = Boolean(bootstrap.serverHydratedFromSupabase);
          setHealth(bootstrap.health);
          setMode(bootstrap.health.mode);
          setRiskStatus(bootstrap.riskStatus);
          setAiSettings(bootstrap.aiSettings);
          setAutoArmed(Boolean(bootstrap.autoPaper?.armed));
          setAutoStatus(bootstrap.autoPaper?.status || 'WAITING FOR OPPORTUNITY');
          setBrokerCatalog(Array.isArray(bootstrap.brokersCatalog) ? bootstrap.brokersCatalog : []);
          setBrokerAccounts(
            Array.isArray(bootstrap.brokerAccounts?.accounts)
              ? bootstrap.brokerAccounts.accounts.filter(Boolean)
              : []
          );
          setActiveBrokerAccountId(bootstrap.brokerAccounts?.activeAccountId ?? null);
          setAutoBrokerExecution(
            Boolean(bootstrap.brokerAccounts?.autoExecuteBrokerDemo) && !bootstrap.riskStatus?.emergencyStop
          );
          const nextOrders = Array.isArray(bootstrap.brokerOrders) ? bootstrap.brokerOrders : [];
          setBrokerOrders(nextOrders);
          setPaperTrades(Array.isArray(bootstrap.paperTrades?.trades) ? bootstrap.paperTrades.trades : []);
          setActiveTrades(Array.isArray(bootstrap.paperTrades?.activeTrades) ? bootstrap.paperTrades.activeTrades : []);
          const nextSignals = Array.isArray(bootstrap.signals) ? bootstrap.signals : [];
          setSignals(nextSignals);
          setProposals(Array.isArray(bootstrap.proposals) ? bootstrap.proposals : []);
          setAnalytics(bootstrap.analytics);
          setActivity(Array.isArray(bootstrap.activity) ? bootstrap.activity : []);
          setAndroidDevices(Array.isArray(bootstrap.android?.devices) ? bootstrap.android.devices : []);
          setAndroidAnalyses(Array.isArray(bootstrap.android?.analyses) ? bootstrap.android.analyses : []);
          setAndroidActions(Array.isArray(bootstrap.android?.actions) ? bootstrap.android.actions : []);
          if (!assetsLoadedRef.current && Array.isArray(bootstrap.assets) && bootstrap.assets.length > 0) {
            setAssets(bootstrap.assets);
          }
          if (
            !userTouchedDashboardSourceRef.current &&
            (bootstrap.dashboardSource === 'paper' ||
              bootstrap.dashboardSource === 'mt5' ||
              bootstrap.dashboardSource === 'iq_option')
          ) {
            let storedSource: string | null = null;
            try {
              storedSource = localStorage.getItem('novatrade_dashboard_source');
            } catch {
              storedSource = null;
            }
            if (!storedSource) {
              setDashboardSource(bootstrap.dashboardSource);
            }
          }
          if (nextSignals[0]) {
            setCurrentAnalysis((prev) => prev ?? nextSignals[0]);
          }
          dashboardReadyRef.current = true;
          setDashboardLoadError(null);
          setDashboardReady(true);

          if (force) {
            await syncLiveBrokerAndAssets(true, nextOrders);
          } else {
            void syncLiveBrokerAndAssets(false, nextOrders);
          }
          return;
        }

        // Legacy fallback when /api/dashboard/bootstrap returns 404
        const [
          healthRes,
          riskRes,
          aiRes,
          autoRes,
          catalogRes,
          accountsRes,
          brokerOrdersRes,
          tradesRes,
          signalsRes,
          proposalsRes,
          analyticsRes,
          activityRes,
          androidDevicesRes,
          androidAnalysesRes,
          androidActionsRes,
        ] = await Promise.all([
          apiRequest<HealthStatus>('/api/health', { headers: authHeaders }),
          apiRequest<RiskStatus>('/api/risk/status', { headers: authHeaders }),
          apiRequest<{ settings: AiSettings }>('/api/ai/settings', { headers: authHeaders }),
          apiRequest<{ armed: boolean; status?: string }>('/api/auto-paper/status', { headers: authHeaders }),
          apiRequest<{ brokers: BrokerCatalogItem[] }>('/api/brokers/catalog', { headers: authHeaders }),
          apiRequest<{
            activeAccountId: string | null;
            autoExecuteBrokerDemo?: boolean;
            accounts: ManagedBrokerAccountPublic[];
          }>('/api/brokers/accounts', { headers: authHeaders }),
          apiRequest<{ orders: BrokerOrderRecord[] }>('/api/brokers/orders', { headers: authHeaders }),
          apiRequest<{ trades: PaperTrade[]; activeTrades: PaperTrade[] }>('/api/paper-trades', { headers: authHeaders }),
          apiRequest<{ signals: SignalRecord[] }>('/api/signals', { headers: authHeaders }),
          apiRequest<{ proposals: AssistedProposal[] }>('/api/assisted/proposals', { headers: authHeaders }),
          apiRequest<AnalyticsSummary>('/api/analytics', { headers: authHeaders }),
          apiRequest<{ events: ActivityEvent[] }>('/api/activity', { headers: authHeaders }),
          apiRequest<{ devices: AndroidDevicePublic[] }>('/api/android/devices', { headers: authHeaders }).catch(() => ({
            devices: [],
          })),
          apiRequest<{ analyses: AndroidScreenAnalysisRecord[] }>('/api/android/analyses', { headers: authHeaders }).catch(
            () => ({ analyses: [] })
          ),
          apiRequest<{ actions: AndroidActionQueueItem[] }>('/api/android/actions', { headers: authHeaders }).catch(() => ({
            actions: [],
          })),
        ]);

        setHealth(healthRes);
        setMode(healthRes.mode);
        setRiskStatus(riskRes);
        setAiSettings(aiRes.settings);
        setAutoArmed(autoRes.armed);
        setAutoStatus(autoRes.status || 'WAITING FOR OPPORTUNITY');
        setBrokerCatalog(Array.isArray(catalogRes?.brokers) ? catalogRes.brokers : []);
        setBrokerAccounts(Array.isArray(accountsRes?.accounts) ? accountsRes.accounts.filter(Boolean) : []);
        setActiveBrokerAccountId(accountsRes?.activeAccountId ?? null);
        setAutoBrokerExecution(Boolean(accountsRes?.autoExecuteBrokerDemo) && !riskRes?.emergencyStop);
        setBrokerOrders(brokerOrdersRes.orders);
        setPaperTrades(tradesRes.trades);
        setActiveTrades(tradesRes.activeTrades);
        setSignals(signalsRes.signals);
        setProposals(proposalsRes.proposals);
        setAnalytics(analyticsRes);
        setActivity(activityRes.events);
        setAndroidDevices(Array.isArray(androidDevicesRes?.devices) ? androidDevicesRes.devices : []);
        setAndroidAnalyses(Array.isArray(androidAnalysesRes?.analyses) ? androidAnalysesRes.analyses : []);
        setAndroidActions(Array.isArray(androidActionsRes?.actions) ? androidActionsRes.actions : []);
        if (signalsRes.signals[0]) {
          setCurrentAnalysis((prev) => prev ?? signalsRes.signals[0]);
        }
        dashboardReadyRef.current = true;
        setDashboardLoadError(null);
        setDashboardReady(true);

        if (force) {
          await syncLiveBrokerAndAssets(true, brokerOrdersRes.orders);
        } else {
          void syncLiveBrokerAndAssets(false, brokerOrdersRes.orders);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to reach NovaTrade API.';
        if (!dashboardReadyRef.current) {
          setDashboardLoadError(sanitizeErrorMessage(message, 'Unable to load your NovaTrade IQ dashboard.'));
        } else {
          pushToast('error', 'Connection Issue', message);
        }
      } finally {
        refreshInFlightRef.current = false;
      }
    },
    [authHeaders, pushToast, syncLiveBrokerAndAssets]
  );

  // Hydrate Supabase workspace client-side only if server did not already hydrate from Supabase
  useEffect(() => {
    if (!dashboardReady || serverHydratedFromSupabaseRef.current) return;
    if (!profile || profile.authMode !== 'supabase' || !supabaseAccessToken) return;
    let active = true;
    fetchUserWorkspaceFromSupabase(profile.id).then(async (workspace) => {
      if (!active || !workspace) return;
      try {
        await apiRequest('/api/state/hydrate', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify(workspace),
        });
        await refreshPlatformState();
      } catch {
        // Non-fatal
      }
    });
    return () => {
      active = false;
    };
  }, [dashboardReady, profile?.id, profile?.authMode, supabaseAccessToken, authHeaders, refreshPlatformState]); // eslint-disable-line react-hooks/exhaustive-deps

  const prevConnectedBrokerKeyRef = useRef<string>('');
  const inflightCatalogueRef = useRef<Promise<void> | null>(null);

  const loadMarketsCatalogue = useCallback(async () => {
    if (inflightCatalogueRef.current) {
      return inflightCatalogueRef.current;
    }
    setCatalogueLoading(true);
    setCatalogueError(null);
    const task = (async () => {
      try {
        const timeoutSignal =
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(35_000)
            : undefined;
        const cat = await apiRequest<UnifiedMarketsCatalogueResponse>('/api/markets/catalogue', {
          headers: authHeaders,
          ...(timeoutSignal ? { signal: timeoutSignal } : {}),
        });
        if (!cat || !Array.isArray(cat.brokers) || !Array.isArray(cat.instruments)) {
          throw new Error('Broker catalogue endpoint returned an invalid response payload.');
        }
        setUnifiedCatalogue(cat);
      } catch (err) {
        const isTimeout =
          err instanceof Error &&
          (err.name === 'TimeoutError' ||
            err.name === 'AbortError' ||
            /timed out|aborted due to timeout/i.test(err.message));
        setCatalogueError(
          isTimeout
            ? 'Broker market catalogue request timed out. Please refresh markets to retry.'
            : err instanceof Error
              ? err.message
              : 'Unable to retrieve broker market catalogues.'
        );
      } finally {
        inflightCatalogueRef.current = null;
        setCatalogueLoading(false);
      }
    })();
    inflightCatalogueRef.current = task;
    return task;
  }, [authHeaders]);

  const activeChartBrokerAccountId = useMemo(() => {
    if (marketBrokerFilter === 'reference') return null;
    const clean = selectedSymbol.trim().toUpperCase();
    const list = unifiedCatalogue?.instruments || [];
    if (marketRouteAccountId) {
      const matchRoute = list.find((i) => i.accountId === marketRouteAccountId && i.symbol === clean);
      if (matchRoute) return matchRoute.accountId;
    }
    if (marketBrokerFilter === 'iq_option' || marketBrokerFilter === 'mt5') {
      const matchFilter = list.find((i) => i.brokerId === marketBrokerFilter && i.symbol === clean);
      if (matchFilter) return matchFilter.accountId;
    }
    return null;
  }, [unifiedCatalogue, marketRouteAccountId, marketBrokerFilter, selectedSymbol]);

  const loadCandles = useCallback(
    async (symbol: string, timeframe: Timeframe, accountIdOverride?: string | null) => {
      setCandleLoading(true);
      setCandleError(null);
      const acctParam = accountIdOverride !== undefined ? accountIdOverride : activeChartBrokerAccountId;
      try {
        const res = await apiRequest<CandleFeedResponse>(
          `/api/market/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}&limit=160${
            acctParam ? `&accountId=${encodeURIComponent(acctParam)}` : ''
          }`,
          { headers: authHeaders }
        );
        setCandleFeed(res);
      } catch (err) {
        if (acctParam) {
          try {
            const fallback = await apiRequest<CandleFeedResponse>(
              `/api/market/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}&limit=160`,
              { headers: authHeaders }
            );
            setCandleFeed(fallback);
            return;
          } catch {
            // Fall through to error message from broker feed
          }
        }
        setCandleError(err instanceof Error ? err.message : 'Failed to load candles.');
        setCandleFeed((prev) =>
          prev
            ? {
                ...prev,
                ok: false,
                streamStatus: 'DISCONNECTED',
                marketStatus: 'UNAVAILABLE',
                isStale: true,
                error: err instanceof Error ? err.message : 'Failed to load candles.',
              }
            : null
        );
      } finally {
        setCandleLoading(false);
      }
    },
    [authHeaders, activeChartBrokerAccountId]
  );

  useEffect(() => {
    if (!profile) return;
    void refreshPlatformState();
    const timer = setInterval(() => {
      void refreshPlatformState();
    }, 10_000);
    return () => clearInterval(timer);
  }, [profile?.id, refreshPlatformState]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!profile) return;
    if (activeNav === 'live-markets') {
      void loadMarketsCatalogue();
    }
  }, [profile?.id, activeNav, loadMarketsCatalogue]);

  const connectedBrokerKey = useMemo(
    () =>
      brokerAccounts
        .filter((a) => a?.connected)
        .map((a) => `${a.id}:${a.brokerId}:${a.externalAccountId || ''}:${a.accountType || ''}`)
        .sort()
        .join('|'),
    [brokerAccounts]
  );

  useEffect(() => {
    if (!profile) {
      prevConnectedBrokerKeyRef.current = '';
      return;
    }
    if (prevConnectedBrokerKeyRef.current !== connectedBrokerKey) {
      const hadPrev = prevConnectedBrokerKeyRef.current !== '';
      prevConnectedBrokerKeyRef.current = connectedBrokerKey;
      if (connectedBrokerKey || hadPrev) {
        void loadMarketsCatalogue();
      }
    }
  }, [profile?.id, connectedBrokerKey, loadMarketsCatalogue]);

  useEffect(() => {
    setMarketValidation(null);
  }, [selectedSymbol, marketRouteAccountId, manualStakeDraft, marketExpiryDraft]);

  const selectedAssetMeta = useMemo(() => {
    const clean = selectedSymbol.trim().toUpperCase();
    const matchedUnified =
      (activeChartBrokerAccountId
        ? unifiedCatalogue?.instruments.find((i) => i.accountId === activeChartBrokerAccountId && i.symbol === clean)
        : null) ||
      unifiedCatalogue?.instruments.find((i) => i.symbol === clean);
    if (matchedUnified) {
      return {
        symbol: matchedUnified.symbol,
        name: matchedUnified.name || matchedUnified.symbol,
        category: (
          matchedUnified.assetClass === 'COMMODITY'
            ? 'COMMODITY'
            : matchedUnified.assetClass === 'CRYPTO'
              ? 'CRYPTO'
              : matchedUnified.assetClass === 'STOCKS'
                ? 'STOCKS'
                : matchedUnified.assetClass === 'CFD'
                  ? 'CFD'
                  : 'FX'
        ) as AssetDefinition['category'],
        instrumentType: matchedUnified.assetClass,
        decimals: matchedUnified.digits ?? 5,
        binaryOptionsOfferedByBroker:
          matchedUnified.brokerId === 'iq_option' && matchedUnified.open,
        mt5OfferedByBroker:
          matchedUnified.brokerId === 'mt5' && matchedUnified.open,
      };
    }
    return (
      assets.find((a) => a.symbol === clean) || {
        symbol: clean,
        name: clean,
        category: 'FX' as const,
        instrumentType: 'FOREX' as const,
        decimals: clean.includes('JPY') ? 3 : 5,
      }
    );
  }, [assets, unifiedCatalogue, activeChartBrokerAccountId, selectedSymbol]);

  const groupedAssets = useMemo(() => {
    const list = assets.length > 0 ? assets : [selectedAssetMeta];
    return {
      FOREX: list.filter((a) => a.instrumentType === 'FOREX'),
      CRYPTO: list.filter((a) => a.instrumentType === 'CRYPTO'),
      COMMODITY: list.filter((a) => a.instrumentType === 'COMMODITY'),
      STOCKS: list.filter((a) => a.instrumentType === 'STOCKS'),
      CFD: list.filter((a) => a.instrumentType === 'CFD'),
    };
  }, [assets, selectedAssetMeta]);

  // Genuine real-time server-authoritative SSE market stream on Markets + initial sync on Overview/Scanner once ready
  useEffect(() => {
    if (!profile || !dashboardReady) return;

    if (activeNav !== 'live-markets') {
      if (activeNav === 'overview' || activeNav === 'scanner') {
        void loadCandles(selectedSymbol, selectedTimeframe, activeChartBrokerAccountId);
      }
      return;
    }

    let cancelled = false;
    let activeAbort: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    setCandleLoading(true);
    setCandleError(null);
    setCandleFeed((prev) =>
      prev && (prev.symbol !== selectedSymbol || prev.timeframe !== selectedTimeframe) ? null : prev
    );

    const apiBase = (import.meta.env.VITE_API_URL || '').trim().replace(/\/$/, '');
    const assetHint =
      selectedAssetMeta.instrumentType !== 'BINARY' ? `&assetClass=${encodeURIComponent(selectedAssetMeta.instrumentType)}` : '';
    const acctQuery = activeChartBrokerAccountId ? `&accountId=${encodeURIComponent(activeChartBrokerAccountId)}` : '';
    const streamUrl = `${apiBase}/api/market/stream?symbol=${encodeURIComponent(selectedSymbol)}&timeframe=${selectedTimeframe}&limit=160${acctQuery}${assetHint}`;

    const connectStream = async () => {
      if (cancelled) return;
      activeAbort = new AbortController();
      try {
        const session = await getActiveSession();
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          ...authHeaders,
        };
        if (session?.access_token) {
          headers.Authorization = `Bearer ${session.access_token}`;
        }

        const res = await fetch(streamUrl, {
          headers,
          signal: activeAbort.signal,
        });

        if (!res.ok || !res.body) {
          throw new Error(`Market stream unavailable (HTTP ${res.status})`);
        }

        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';
        let dataLines: string[] = [];

        const dispatchEvent = (evtName: string, rawJson: string) => {
          if (!rawJson.trim()) return;
          try {
            const payload = JSON.parse(rawJson) as Record<string, unknown>;
            if (evtName === 'snapshot') {
              const snap = payload as unknown as CandleFeedResponse;
              setCandleFeed(snap);
              setCandleLoading(false);
              setCandleError(snap.ok ? null : snap.error || 'Live market feed unavailable.');
            } else if (evtName === 'candle_update') {
              const bar = payload.candle as Candle | undefined;
              if (!bar) return;
              setCandleFeed((prev) => {
                const prevCandles = prev?.candles ? [...prev.candles] : [];
                const last = prevCandles[prevCandles.length - 1];
                if (!last || bar.time > last.time) {
                  prevCandles.push(bar);
                } else if (bar.time === last.time) {
                  prevCandles[prevCandles.length - 1] = bar;
                }
                const trimmed = prevCandles.slice(-180);
                return {
                  ...(prev ?? {
                    ok: true,
                    symbol: selectedSymbol,
                    instrumentType: selectedAssetMeta.instrumentType,
                    timeframe: selectedTimeframe,
                    latencyMs: 0,
                  }),
                  ok: true,
                  candles: trimmed,
                  currentPrice: typeof payload.currentPrice === 'number' ? payload.currentPrice : bar.close,
                  priceChangePct: typeof payload.priceChangePct === 'number' ? payload.priceChangePct : prev?.priceChangePct ?? null,
                  provider: typeof payload.provider === 'string' ? payload.provider : prev?.provider || 'Live Feed',
                  feedSourceKind: (payload.feedSourceKind as CandleFeedResponse['feedSourceKind']) ?? prev?.feedSourceKind,
                  executionSeparated: true,
                  marketStatus: (payload.marketStatus as CandleFeedResponse['marketStatus']) ?? 'LIVE',
                  streamStatus: (payload.streamStatus as CandleFeedResponse['streamStatus']) ?? 'LIVE',
                  isStale: Boolean(payload.isStale),
                  fetchedAt: typeof payload.fetchedAt === 'string' ? payload.fetchedAt : new Date().toISOString(),
                  lastBarAt: typeof payload.lastBarAt === 'string' ? payload.lastBarAt : prev?.lastBarAt ?? null,
                  lastUpdateAt: typeof payload.lastUpdateAt === 'string' ? payload.lastUpdateAt : new Date().toISOString(),
                  overlays: (payload.overlays as CandleFeedResponse['overlays']) ?? prev?.overlays,
                  srLevels: (payload.srLevels as CandleFeedResponse['srLevels']) ?? prev?.srLevels,
                  error: undefined,
                };
              });
              setCandleLoading(false);
              setCandleError(null);
            } else if (evtName === 'status') {
              const nextStreamStatus = (payload.streamStatus as CandleFeedResponse['streamStatus']) ?? 'DISCONNECTED';
              const errMsg = typeof payload.error === 'string' ? payload.error : undefined;
              setCandleFeed((prev) => ({
                ...(prev ?? {
                  ok: false,
                  symbol: selectedSymbol,
                  instrumentType: selectedAssetMeta.instrumentType,
                  timeframe: selectedTimeframe,
                  candles: [],
                  currentPrice: null,
                  priceChangePct: null,
                  lastBarAt: null,
                  latencyMs: 0,
                }),
                ok: Boolean(payload.ok),
                provider: typeof payload.provider === 'string' ? payload.provider : prev?.provider || 'unavailable',
                feedSourceKind: (payload.feedSourceKind as CandleFeedResponse['feedSourceKind']) ?? prev?.feedSourceKind,
                executionSeparated: true,
                marketStatus: (payload.marketStatus as CandleFeedResponse['marketStatus']) ?? 'UNAVAILABLE',
                streamStatus: nextStreamStatus,
                isStale: Boolean(payload.isStale ?? nextStreamStatus !== 'LIVE'),
                fetchedAt: typeof payload.fetchedAt === 'string' ? payload.fetchedAt : new Date().toISOString(),
                lastUpdateAt: typeof payload.lastUpdateAt === 'string' ? payload.lastUpdateAt : prev?.lastUpdateAt ?? null,
                error: errMsg,
              }));
              setCandleLoading(false);
              if (errMsg && nextStreamStatus === 'DISCONNECTED') {
                setCandleError(errMsg);
              }
            }
          } catch {
            // Ignore malformed SSE JSON payload
          }
        };

        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line === '') {
              if (dataLines.length > 0) {
                dispatchEvent(currentEvent, dataLines.join('\n'));
                currentEvent = 'message';
                dataLines = [];
              }
            } else if (line.startsWith(':')) {
              // SSE keepalive comment
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
        if (!cancelled) {
          throw new Error('Live stream connection closed.');
        }
      } catch (err) {
        if (cancelled || activeAbort?.signal.aborted) return;
        const msg = err instanceof Error ? err.message : 'Live market stream disconnected.';
        setCandleLoading(false);
        setCandleError(msg);
        setCandleFeed((prev) =>
          prev
            ? {
                ...prev,
                ok: false,
                streamStatus: 'DISCONNECTED',
                isStale: true,
                error: msg,
              }
            : {
                ok: false,
                symbol: selectedSymbol,
                instrumentType: selectedAssetMeta.instrumentType,
                timeframe: selectedTimeframe,
                candles: [],
                currentPrice: null,
                priceChangePct: null,
                provider: 'unavailable',
                marketStatus: 'UNAVAILABLE',
                streamStatus: 'DISCONNECTED',
                fetchedAt: new Date().toISOString(),
                lastBarAt: null,
                lastUpdateAt: null,
                latencyMs: 0,
                isStale: true,
                error: msg,
              }
        );
        const delayMs = Math.min(15_000, 1_000 * Math.pow(2, Math.min(4, attempt)));
        attempt += 1;
        reconnectTimer = setTimeout(() => {
          void connectStream();
        }, delayMs);
      }
    };

    void connectStream();

    return () => {
      cancelled = true;
      if (activeAbort) activeAbort.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [
    profile?.id,
    dashboardReady,
    activeNav,
    selectedSymbol,
    selectedTimeframe,
    activeChartBrokerAccountId,
    selectedAssetMeta.instrumentType,
    authHeaders,
    streamRestartNonce,
    loadCandles,
  ]);

  async function handleRunAnalysis() {
    setBusy(true);
    try {
      const res = await apiRequest<{ signal: SignalRecord; marketError?: string }>('/api/signals/analyse', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ symbol: selectedSymbol, timeframe: selectedTimeframe }),
      });
      setCurrentAnalysis(res.signal);
      if (profile?.authMode === 'supabase') {
        void persistSignalToSupabase(profile.id, res.signal).catch(() => undefined);
      }
      if (res.marketError) {
        pushToast('error', 'Market Feed Unavailable', res.marketError);
      } else {
        pushToast(
          res.signal.direction === 'WAIT' ? 'info' : 'success',
          `${res.signal.symbol} (${res.signal.timeframe}) · ${res.signal.direction}`,
          `Confidence ${res.signal.confidenceScore ?? res.signal.score}/100 · Risk ${res.signal.riskAssessment?.level || 'MODERATE'}`
        );
      }
      await refreshPlatformState();
      await loadCandles(selectedSymbol, selectedTimeframe);
    } catch (err) {
      pushToast('error', 'Analysis Failed', err instanceof Error ? err.message : 'Quantitative evaluation failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleModeChange(nextMode: OperatingMode) {
    setBusy(true);
    try {
      await apiRequest('/api/mode', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ mode: nextMode }),
      });
      setMode(nextMode);
      if (profile && isSupabaseConfigured && aiSettings && riskStatus) {
        void syncSupabaseSettings(
          profile.id,
          nextMode,
          riskStatus.limits,
          aiSettings,
          autoArmed,
          analytics?.startingVirtualBalance
        ).catch(() => undefined);
      }
      pushToast('info', 'Operating Mode Updated', `Switched to ${nextMode.toUpperCase()} mode.`);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Mode Switch Failed', err instanceof Error ? err.message : 'Could not change mode.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateAssistedProposal() {
    setBusy(true);
    try {
      const res = await apiRequest<{ analysis: SignalRecord; proposal: AssistedProposal | null; notice: string }>(
        '/api/assisted/propose',
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ symbol: selectedSymbol, timeframe: selectedTimeframe }),
        }
      );
      setCurrentAnalysis(res.analysis);
      pushToast(res.proposal ? 'warning' : 'info', 'Assisted Proposal', res.notice);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Assisted Analysis Failed', err instanceof Error ? err.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleApproveProposal(id: string) {
    setBusy(true);
    try {
      const res = await apiRequest<{ trade?: PaperTrade; notice: string }>(`/api/assisted/proposals/${id}/approve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      if (res.trade && profile?.authMode === 'supabase') {
        void persistPaperTradeToSupabase(profile.id, res.trade).catch(() => undefined);
      }
      pushToast('success', 'Paper Trade Approved', res.notice);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Approval Rejected', err instanceof Error ? err.message : 'Blocked by risk guard.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRejectProposal(id: string) {
    setBusy(true);
    try {
      await apiRequest(`/api/assisted/proposals/${id}/reject`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      pushToast('info', 'Proposal Rejected', 'No paper position opened.');
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  async function executeToggleAutoArm(targetArmed: boolean) {
    setBusy(true);
    try {
      const res = await apiRequest<{ armed: boolean; notice: string }>('/api/auto-paper/arm', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ enabled: targetArmed }),
      });
      setAutoArmed(res.armed);
      if (res.armed) setMode('automatic');
      if (profile && isSupabaseConfigured && aiSettings && riskStatus) {
        await syncSupabaseSettings(
          profile.id,
          res.armed ? 'automatic' : mode,
          riskStatus.limits,
          aiSettings,
          res.armed,
          analytics?.startingVirtualBalance
        ).catch(() => undefined);
      }
      pushToast(res.armed ? 'success' : 'info', res.armed ? 'Autonomous Mode Armed' : 'Autonomous Mode Paused', res.notice);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Autonomous Mode Blocked', err instanceof Error ? err.message : 'Risk guard blocked automatic mode.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRunAutoCycleNow() {
    setBusy(true);
    try {
      const res = await apiRequest<{ summary: string }>('/api/auto-paper/cycle', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      pushToast('info', 'Scheduler Cycle Complete', res.summary);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Scheduler Cycle Failed', err instanceof Error ? err.message : 'Cycle error.');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenManualPaperTrade(symbol: string, direction: 'CALL' | 'PUT', amount: number, expirySeconds?: number) {
    if (amount > 100) {
      pushToast('error', 'Stake Limit Exceeded', 'Maximum stake per individual trade is $100.');
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest<{ trade: PaperTrade; notice: string }>('/api/paper-trades', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          symbol,
          timeframe: selectedTimeframe,
          direction,
          amount,
          entryPrice: symbol === selectedSymbol ? candleFeed?.currentPrice ?? null : null,
          ...(expirySeconds ? { expirySeconds } : {}),
          mode,
        }),
      });
      if (res.trade && profile?.authMode === 'supabase') {
        void persistPaperTradeToSupabase(profile.id, res.trade).catch(() => undefined);
      }
      pushToast('success', `Paper ${direction} Opened`, `${symbol} · $${amount.toFixed(2)} (${res.notice})`);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Paper Trade Blocked', err instanceof Error ? err.message : 'Risk limits exceeded.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSettleTrade(id: string, outcome: 'win' | 'loss') {
    setBusy(true);
    try {
      const res = await apiRequest<{ trade: PaperTrade }>(`/api/paper-trades/${id}/settle`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ outcome }),
      });
      if (res.trade && profile?.authMode === 'supabase') {
        void persistPaperTradeToSupabase(profile.id, res.trade).catch(() => undefined);
      }
      pushToast(outcome === 'win' ? 'success' : 'warning', `Trade Settled (${outcome.toUpperCase()})`, `${res.trade.symbol} PnL ${res.trade.pnl ?? 0}`);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Settlement Failed', err instanceof Error ? err.message : 'Unable to settle.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelTrade(id: string) {
    setBusy(true);
    try {
      const res = await apiRequest<{ trade: PaperTrade }>(`/api/paper-trades/${id}/cancel`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      if (res.trade && profile?.authMode === 'supabase') {
        void persistPaperTradeToSupabase(profile.id, res.trade).catch(() => undefined);
      }
      pushToast('info', 'Paper Trade Cancelled', 'Position cancelled without PnL.');
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  /** Silent auto-save handler for starting virtual capital (throws on error for retry UI) */
  const handleUpdateStartingBalance = useCallback(
    async (startingVirtualBalance: number) => {
      await apiRequest('/api/virtual-balance', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ startingVirtualBalance }),
      });
      if (profile && isSupabaseConfigured && aiSettings && riskStatus) {
        await syncSupabaseSettings(profile.id, mode, riskStatus.limits, aiSettings, autoArmed, startingVirtualBalance);
      }
      setAnalytics((prev) =>
        prev
          ? {
              ...prev,
              startingVirtualBalance,
              currentVirtualBalance: startingVirtualBalance + prev.netPnl,
            }
          : prev
      );
    },
    [aiSettings, authHeaders, autoArmed, mode, profile, riskStatus]
  );

  async function handleProgressiveScan(symbols: string[]) {
    if (symbols.length === 0) return;
    setScanning(true);
    setScanProgress({
      active: true,
      completed: 0,
      total: symbols.length,
      currentSymbol: symbols[0],
      latestDirection: null,
    });
    const collected: ScannerRow[] = [];

    try {
      for (let i = 0; i < symbols.length; i++) {
        const sym = symbols[i];
        setScanProgress((prev) => ({ ...prev, currentSymbol: sym }));
        const res = await apiRequest<{ row: ScannerRow }>('/api/scanner/scan-one', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ symbol: sym, timeframe: selectedTimeframe }),
        });
        collected.push(res.row);
        setScannerRows([...collected]);
        setScanProgress({
          active: i + 1 < symbols.length,
          completed: i + 1,
          total: symbols.length,
          currentSymbol: sym,
          latestDirection: res.row.direction,
        });
      }
      pushToast('success', 'AI Market Scan Complete', `Evaluated ${collected.length} instruments on ${selectedTimeframe}.`);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Market Scan Interrupted', err instanceof Error ? err.message : 'Scan error.');
    } finally {
      setScanning(false);
    }
  }

  /** Silent auto-save handler for risk settings (throws on error for retry UI) */
  const handleSaveRisk = useCallback(
    async (settings: RiskSettings) => {
      const res = await apiRequest<{ settings: RiskSettings; status: RiskStatus }>('/api/risk/settings', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify(settings),
      });
      if (profile && isSupabaseConfigured && aiSettings) {
        await syncSupabaseSettings(
          profile.id,
          mode,
          settings,
          aiSettings,
          autoArmed,
          analytics?.startingVirtualBalance
        );
      }
      setRiskStatus(res.status);
      if (settings.emergencyStop) {
        setAutoBrokerExecution(false);
      }
    },
    [aiSettings, analytics?.startingVirtualBalance, authHeaders, autoArmed, mode, profile]
  );

  async function executeEmergencyStop(engaged: boolean) {
    setBusy(true);
    try {
      await apiRequest('/api/risk/emergency-stop', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ engaged }),
      });
      if (engaged) {
        setAutoBrokerExecution(false);
      }
      if (profile && isSupabaseConfigured && aiSettings && riskStatus) {
        void syncSupabaseSettings(
          profile.id,
          mode,
          { ...riskStatus.limits, emergencyStop: engaged },
          aiSettings,
          engaged ? false : autoArmed,
          analytics?.startingVirtualBalance
        ).catch(() => undefined);
      }
      pushToast(
        engaged ? 'error' : 'success',
        engaged ? 'Emergency Stop Engaged' : 'Emergency Stop Cleared',
        engaged ? 'All automatic paper and broker demo execution has been halted.' : 'Risk guard restored to normal checks.'
      );
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  async function executeResetDailyRisk() {
    setBusy(true);
    try {
      await apiRequest('/api/risk/reset-daily', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      pushToast('info', 'Daily Counters Reset', 'Simulated daily loss, profit, trade count, and loss streak cleared.');
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  /** Silent auto-save handler for AI & scheduler settings (throws on error for retry UI) */
  const handleSaveAiSettings = useCallback(
    async (settings: AiSettings) => {
      const res = await apiRequest<{ settings: AiSettings }>('/api/ai/settings', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify(settings),
      });
      if (profile && isSupabaseConfigured && riskStatus) {
        await syncSupabaseSettings(
          profile.id,
          mode,
          riskStatus.limits,
          settings,
          autoArmed,
          analytics?.startingVirtualBalance
        );
      }
      setAiSettings(res.settings);
    },
    [analytics?.startingVirtualBalance, authHeaders, autoArmed, mode, profile, riskStatus]
  );

  async function handleSaveBrokerAccount(
    input: {
      accountId?: string;
      brokerId: BrokerId;
      label: string;
      environment?: 'demo' | 'real';
      externalAccountId?: string | null;
      credentials: Record<string, string>;
    },
    options?: { skipRefresh?: boolean }
  ): Promise<ManagedBrokerAccountPublic> {
    setBusy(true);
    try {
      const targetEnv = input.environment === 'real' ? 'real' : 'demo';
      const res = await apiRequest<{ account?: ManagedBrokerAccountPublic; error?: string; message?: string }>('/api/brokers/accounts', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ ...input, environment: targetEnv }),
      });
      const account = res?.account;
      if (!account || typeof account !== 'object' || !account.id) {
        throw new Error(
          sanitizeErrorMessage(res?.error ?? res?.message, 'Unable to save broker account: invalid server response.')
        );
      }
      if (!options?.skipRefresh) {
        pushToast(
          'success',
          'Broker Account Saved',
          `${account.label || input.label || 'Broker Account'} saved securely (${account.environment.toUpperCase()}).`
        );
        await refreshPlatformState();
      }
      return account;
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteBrokerAccount(accountId: string) {
    setBusy(true);
    try {
      await apiRequest(`/api/brokers/accounts/${accountId}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      pushToast('info', 'Broker Account Removed', 'Account credentials purged from server vault.');
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  async function handleSelectActiveBrokerAccount(accountId: string | null) {
    setBusy(true);
    try {
      await apiRequest('/api/brokers/active', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ accountId }),
      });
      setActiveBrokerAccountId(accountId);
      const selected = accountId ? brokerAccounts.find((a) => a.id === accountId) : null;
      pushToast(
        'info',
        'Execution Target Updated',
        accountId
          ? `Routed orders to ${selected ? `${selected.label} (${selected.environment.toUpperCase()})` : 'selected broker account'}.`
          : 'Switched back to NovaTrade Paper Simulator.'
      );
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Target Switch Failed', err instanceof Error ? err.message : 'Unable to switch target.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConnectBrokerAccount(accountId: string) {
    if (!accountId) {
      const msg = 'Missing broker account identifier.';
      pushToast('error', 'Broker Connection Failed', msg);
      throw new Error(msg);
    }
    if (brokerActionInFlightRef.current) {
      const msg = 'Another broker connection request is already in progress. Please wait for it to finish and retry.';
      console.warn('[NovaTrade] broker_connect_skipped_in_flight');
      pushToast('warning', 'Connection Already Running', msg);
      throw new Error(msg);
    }
    const targetAccount = brokerAccounts.find((a) => a.id === accountId);
    const isIqAccount = targetAccount?.brokerId === 'iq_option';
    const fallbackError = isIqAccount
      ? 'IQ Option connector is offline or not configured. Your account has not been connected.'
      : targetAccount?.brokerId === 'mt5'
        ? 'MT5 gateway is offline / not configured. Your account has not been connected.'
        : 'Broker connector is offline / not configured. Your account has not been connected.';
    brokerActionInFlightRef.current = true;
    setBusy(true);
    console.info('[NovaTrade] broker_connect_request_start', {
      brokerId: targetAccount?.brokerId || 'unknown',
      route: '/api/brokers/accounts/:accountId/connect',
    });
    try {
      const res = await apiRequest<{
        account?: ManagedBrokerAccountPublic;
        connected?: boolean;
        status?: string;
        lastError?: string | null;
        error?: string;
        message?: string;
      }>(`/api/brokers/accounts/${accountId}/connect`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      const account = res?.account;
      if (!account || typeof account !== 'object') {
        throw new Error(sanitizeErrorMessage(res?.error ?? res?.message, fallbackError));
      }
      if (account.connected !== true) {
        throw new Error(sanitizeErrorMessage(account.lastError ?? res?.error ?? res?.message, fallbackError));
      }
      console.info('[NovaTrade] broker_connect_request_complete', {
        brokerId: account.brokerId,
        connected: account.connected,
        accountType: account.accountType,
      });
      pushToast(
        'success',
        account.brokerId === 'iq_option' ? 'IQ Option Connected' : 'Broker Demo Connected',
        `${account.label || 'Broker Account'} · ${account.accountType || 'DEMO'}`
      );
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
      void loadMarketsCatalogue();
    } catch (err) {
      const msg = sanitizeErrorMessage(err, fallbackError);
      const needsWalletSelection =
        isIqAccount &&
        /(select.*practice|wallet.*selection|dual_wallet_selection_required|multiple_practice_wallets|mode unverified)/i.test(msg);
      if (needsWalletSelection) {
        console.info('[NovaTrade] iq_connect_wallet_selection_required', {
          brokerId: targetAccount?.brokerId || 'iq_option',
        });
        pushToast(
          'info',
          'IQ Option Authenticated — Select PRACTICE Wallet',
          'Select your PRACTICE wallet below to verify your account and enable trading.'
        );
        brokerActionInFlightRef.current = false;
        await refreshPlatformState(true);
        return;
      }
      console.warn('[NovaTrade] broker_connect_request_failed', {
        brokerId: targetAccount?.brokerId || 'unknown',
        error: msg,
      });
      pushToast('error', isIqAccount ? 'IQ Option Connection Failed' : 'Broker Connection Failed', msg);
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
      throw new Error(msg);
    } finally {
      brokerActionInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function handleSelectIqWallet(
    accountId: string,
    balanceId: string,
    mode: 'PRACTICE' | 'REAL' = 'PRACTICE'
  ) {
    if (mode === 'REAL') {
      const msg = 'Real-money wallet selection and trading are disabled unconditionally. Select a PRACTICE wallet.';
      pushToast('error', 'REAL-Money Trading Blocked', msg);
      throw new Error(msg);
    }
    if (!accountId || !balanceId) {
      const msg = 'Missing IQ Option account or wallet identifier.';
      pushToast('error', 'Wallet Selection Failed', msg);
      throw new Error(msg);
    }
    if (brokerActionInFlightRef.current) {
      const msg = 'Another broker request is already in progress. Please wait for it to finish and retry.';
      pushToast('warning', 'Action Already Running', msg);
      throw new Error(msg);
    }
    brokerActionInFlightRef.current = true;
    setBusy(true);
    try {
      const res = await apiRequest<{ account?: ManagedBrokerAccountPublic; error?: string; message?: string }>(
        `/api/brokers/accounts/${accountId}/select-wallet`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ balanceId, mode: 'PRACTICE' }),
        }
      );
      const account = res?.account;
      pushToast(
        'success',
        'PRACTICE Wallet Verified',
        `${account?.label || 'IQ Option'} · PRACTICE wallet ready for analysis & demo execution.`
      );
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
      void loadMarketsCatalogue();
    } catch (err) {
      const msg = sanitizeErrorMessage(err, 'Unable to verify selected PRACTICE wallet.');
      pushToast('error', 'Wallet Verification Failed', msg);
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
      throw new Error(msg);
    } finally {
      brokerActionInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function handleDisconnectBrokerAccount(accountId: string) {
    if (brokerActionInFlightRef.current) return;
    brokerActionInFlightRef.current = true;
    setBusy(true);
    try {
      const res = await apiRequest<{ account?: ManagedBrokerAccountPublic; error?: string }>(
        `/api/brokers/accounts/${accountId}/disconnect`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        }
      );
      pushToast('info', 'Broker Disconnected', `${res?.account?.label || 'Broker account'} disconnected.`);
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
    } catch (err) {
      pushToast('error', 'Broker Disconnect Failed', sanitizeErrorMessage(err, 'Unable to disconnect.'));
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
    } finally {
      brokerActionInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function handleSyncBrokerAccount(accountId: string) {
    if (brokerActionInFlightRef.current) return;
    brokerActionInFlightRef.current = true;
    setBusy(true);
    try {
      const res = await apiRequest<{ account?: ManagedBrokerAccountPublic; error?: string; message?: string }>(
        `/api/brokers/accounts/${accountId}/sync`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        }
      );
      const account = res?.account;
      if (!account || typeof account !== 'object') {
        throw new Error(
          sanitizeErrorMessage(res?.error ?? res?.message, 'Broker health check did not return a valid account payload.')
        );
      }
      pushToast(
        account.connected === true ? 'success' : 'info',
        'Health & Balance Synced',
        `${account.label || 'Broker Account'}: ${account.status}${account.balance != null ? ` · ${account.balance.toFixed(2)} ${account.currency || 'USD'}` : ''}`
      );
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
      if (account.connected === true) {
        void loadMarketsCatalogue();
      }
    } catch (err) {
      pushToast('error', 'Health & Balance Sync Failed', sanitizeErrorMessage(err, 'Unable to sync broker account.'));
      brokerActionInFlightRef.current = false;
      await refreshPlatformState(true);
    } finally {
      brokerActionInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function handleUpdateBrokerAccountRisk(accountId: string, limits: BrokerAccountRiskLimits) {
    setBusy(true);
    try {
      await apiRequest(`/api/brokers/accounts/${accountId}/risk`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify(limits),
      });
      pushToast('success', 'Account Risk Limits Updated', 'Per-account risk limits saved on server.');
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  async function handleCheckBrokerCompatibility(
    accountId: string,
    symbol: string,
    orderType: BrokerOrderType
  ): Promise<InstrumentCompatibilityResult> {
    return apiRequest<InstrumentCompatibilityResult>(`/api/brokers/accounts/${accountId}/compatibility`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ symbol, orderType }),
    });
  }

  async function handleSyncBrokerHistory(accountId: string) {
    return apiRequest<{ supported: boolean; trades: Array<Record<string, unknown>>; note: string }>(
      `/api/brokers/accounts/${accountId}/history`,
      { headers: authHeaders }
    );
  }

  async function handleReconcileBrokerOrders(accountId?: string) {
    setBusy(true);
    try {
      lastAutoReconcileAtRef.current = Date.now();
      const res = await apiRequest<{ updatedCount: number; orders: BrokerOrderRecord[] }>('/api/brokers/orders/reconcile', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(accountId ? { accountId } : {}),
      });
      if (Array.isArray(res?.orders)) {
        setBrokerOrders(res.orders);
      }
      pushToast('info', 'Orders Reconciled', `Checked broker statuses (${res.updatedCount} updated).`);
      await refreshPlatformState();
      return res;
    } finally {
      setBusy(false);
    }
  }

  async function handlePairAndroidDevice(input: {
    deviceName: string;
    allowMt5: boolean;
    allowIqOption: boolean;
  }) {
    setBusy(true);
    try {
      const res = await apiRequest<{
        device: AndroidDevicePublic;
        pairingCode: string;
        expiresAt: string;
      }>('/api/android/devices/pair', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(input),
      });
      pushToast('info', 'Android Pairing Code Ready', `Code ${res.pairingCode} generated for ${res.device.deviceName}.`);
      await refreshPlatformState();
      return res;
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateAndroidPermissions(
    deviceId: string,
    patch: { status?: 'ACTIVE' | 'PAUSED'; allowMt5?: boolean; allowIqOption?: boolean }
  ) {
    setBusy(true);
    try {
      await apiRequest(`/api/android/devices/${deviceId}/permissions`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify(patch),
      });
      pushToast('info', 'Android Device Updated', 'Bridge permissions saved.');
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Device Update Failed', sanitizeErrorMessage(err, 'Unable to update Android device.'));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeAndroidDevice(deviceId: string) {
    setBusy(true);
    try {
      await apiRequest(`/api/android/devices/${deviceId}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      pushToast('info', 'Android Device Revoked', 'Device token and pending mobile actions revoked.');
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  async function handleAnalyzeAndroidScreenshot(input: {
    imageBase64: string;
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    appPackageHint?: string | null;
    notes?: string;
    deviceId?: string;
    createAssistedProposal?: boolean;
  }) {
    setBusy(true);
    try {
      const res = await apiRequest<{
        analysis: AndroidScreenAnalysisRecord;
        signal: SignalRecord;
      }>('/api/android/screen/analyze', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(input),
      });
      setCurrentAnalysis(res.signal);
      pushToast(
        res.analysis.recommendedAction === 'WAIT' ? 'info' : 'success',
        `${res.analysis.appName} Screen Analyzed`,
        `${res.analysis.normalizedSymbol || res.analysis.detectedSymbol || 'Symbol'} · ${res.analysis.recommendedAction} (${res.analysis.confidenceScore}/100)`
      );
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Screen Analysis Failed', sanitizeErrorMessage(err, 'Unable to analyze screenshot.'));
      throw err;
    } finally {
      setBusy(false);
    }
  }

  async function handleApproveAndroidAction(actionId: string) {
    setBusy(true);
    try {
      const res = await apiRequest<{ notice: string }>(`/api/android/actions/${actionId}/approve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      pushToast('success', 'Android Action Approved', res.notice);
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Approval Blocked', sanitizeErrorMessage(err, 'Unable to approve mobile action.'));
    } finally {
      setBusy(false);
    }
  }

  async function handleRejectAndroidAction(actionId: string) {
    setBusy(true);
    try {
      await apiRequest(`/api/android/actions/${actionId}/reject`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      pushToast('info', 'Android Action Rejected', 'Queued mobile proposal rejected.');
      await refreshPlatformState();
    } finally {
      setBusy(false);
    }
  }

  async function handleExecuteBrokerDemoOrder(
    accountId: string,
    symbol: string,
    direction: 'CALL' | 'PUT',
    amount: number,
    orderType: BrokerOrderType,
    expirySeconds?: number
  ) {
    if (amount > 100) {
      pushToast('error', 'Stake Limit Exceeded', 'Maximum stake per individual trade is $100.');
      return;
    }
    setBusy(true);
    try {
      const targetAcct = brokerAccounts.find((a) => a.id === accountId);
      const targetEnv = targetAcct?.environment || 'demo';
      const res = await apiRequest<{ order: BrokerOrderRecord; duplicatePrevented?: boolean }>('/api/brokers/orders', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          accountId,
          ...(targetAcct?.brokerId === 'mt5' ? { environment: targetEnv } : {}),
          symbol,
          direction,
          orderType,
          amount,
          entryPrice: symbol === selectedSymbol ? candleFeed?.currentPrice ?? null : null,
          ...(expirySeconds ? { expirySeconds } : {}),
          idempotencyKey: `${accountId}-${symbol}-${direction}-${Math.floor(Date.now() / 5000)}`,
          source: 'manual',
        }),
      });
      const resolvedMode =
        res.order.brokerId === 'iq_option'
          ? res.order.environment === 'real'
            ? 'REAL'
            : 'PRACTICE'
          : res.order.environment === 'real'
            ? 'Real'
            : 'Demo';
      const isRejected = res.order.status === 'REJECTED' || res.order.status === 'CANCELLED';
      const isPendingReconciliation = res.order.status === 'PENDING_RECONCILIATION';
      pushToast(
        isRejected ? 'error' : isPendingReconciliation || res.duplicatePrevented ? 'warning' : 'success',
        isRejected
          ? 'Broker Order Rejected'
          : isPendingReconciliation
            ? 'Pending Reconciliation'
            : res.duplicatePrevented
              ? 'Duplicate Order Prevented'
              : `${resolvedMode} ${direction} Sent`,
        `${res.order.brokerName}: ${res.order.mappedSymbol} (${res.order.status}) — ${res.order.note || 'No additional note'}`
      );
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Broker Order Blocked', err instanceof Error ? err.message : 'Order validation failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleAutoBrokerExecution(enabled: boolean) {
    setBusy(true);
    try {
      const res = await apiRequest<{ enabled: boolean; activeAccountId: string | null; reason: string }>('/api/brokers/auto-execution', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ enabled }),
      });
      setAutoBrokerExecution(res.enabled);
      pushToast(
        res.enabled ? 'info' : 'warning',
        res.enabled ? 'Auto Broker Routing Armed' : 'Auto Broker Routing Disarmed',
        res.reason
      );
      await refreshPlatformState();
    } catch (err) {
      pushToast('error', 'Auto Routing Toggle Failed', err instanceof Error ? err.message : 'Unable to update auto broker execution.');
    } finally {
      setBusy(false);
    }
  }

  async function handleValidateBrokerOrder(
    accountId: string,
    symbol: string,
    direction: 'CALL' | 'PUT',
    amount: number,
    orderType: BrokerOrderType,
    expirySeconds?: number
  ): Promise<BrokerOrderValidationResult> {
    const targetAcct = brokerAccounts.find((a) => a.id === accountId);
    const targetEnv = targetAcct?.environment || 'demo';
    const res = await apiRequest<{ validation: BrokerOrderValidationResult }>('/api/brokers/orders/validate', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        accountId,
        ...(targetAcct?.brokerId === 'mt5' ? { environment: targetEnv } : {}),
        symbol,
        direction,
        orderType,
        amount,
        ...(expirySeconds ? { expirySeconds } : {}),
      }),
    });
    return res.validation;
  }

  async function handleFetchBrokerQuote(accountId: string, symbol: string): Promise<BrokerQuote> {
    const res = await apiRequest<{ quote: BrokerQuote }>(`/api/brokers/accounts/${accountId}/quote?symbol=${encodeURIComponent(symbol)}`, {
      headers: authHeaders,
    });
    return res.quote;
  }

  async function handleFetchBrokerCandles(
    accountId: string,
    symbol: string,
    intervalSeconds = 60,
    count = 50
  ): Promise<{ candles: Candle[]; source: string; note?: string }> {
    return apiRequest<{ candles: Candle[]; source: string; note?: string }>(
      `/api/brokers/accounts/${accountId}/candles?symbol=${encodeURIComponent(symbol)}&interval=${intervalSeconds}&count=${count}`,
      { headers: authHeaders }
    );
  }

  async function handleFetchBrokerPositions(
    accountId: string
  ): Promise<{ supported: boolean; positions: BrokerPosition[]; source: string; note?: string }> {
    return apiRequest<{ supported: boolean; positions: BrokerPosition[]; source: string; note?: string }>(
      `/api/brokers/accounts/${accountId}/positions`,
      { headers: authHeaders }
    );
  }

  async function handleCloseBrokerPosition(
    accountId: string,
    ticket: string
  ): Promise<{ closed: boolean; ticket: string; mode?: string | null; realizedPnl?: number | null; message: string }> {
    setBusy(true);
    try {
      const res = await apiRequest<{ closed: boolean; ticket: string; mode?: string | null; realizedPnl?: number | null; message: string }>(
        `/api/brokers/accounts/${accountId}/positions/${encodeURIComponent(ticket)}/close`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        }
      );
      pushToast(res.closed ? 'success' : 'info', res.closed ? 'Position Closed' : 'Close Requested', res.message);
      await refreshPlatformState();
      if (iqAccount?.id === accountId) {
        const latest = await handleFetchBrokerPositions(accountId).catch(() => null);
        if (latest && Array.isArray(latest.positions)) {
          setIqPositions(latest.positions);
        }
      }
      return res;
    } catch (err) {
      pushToast('error', 'Close Position Failed', sanitizeErrorMessage(err, 'Unable to close open trade.'));
      throw err;
    } finally {
      setBusy(false);
    }
  }

  async function handleCleanupStaleIqDuplicates(): Promise<{ removedIds: string[]; keptAccountId: string | null }> {
    setBusy(true);
    try {
      const res = await apiRequest<{ removedIds: string[]; keptAccountId: string | null }>(
        '/api/brokers/accounts/cleanup-duplicates',
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        }
      );
      pushToast(
        res.removedIds.length > 0 ? 'success' : 'info',
        'Duplicate Cleanup Complete',
        res.removedIds.length > 0
          ? `Removed ${res.removedIds.length} stale IQ Option duplicate record(s). Active session preserved.`
          : 'No stale IQ Option duplicates to remove.'
      );
      await refreshPlatformState(true);
      return res;
    } finally {
      setBusy(false);
    }
  }

  async function handleFetchBrokerAssets(
    accountId: string
  ): Promise<{ assets: BrokerAssetInfo[]; count: number; source: string }> {
    return apiRequest<{ assets: BrokerAssetInfo[]; count: number; source: string }>(
      `/api/brokers/accounts/${accountId}/assets`,
      { headers: authHeaders }
    );
  }

  const handleSelectDashboardSource = useCallback((source: DashboardAccountSource) => {
    userTouchedDashboardSourceRef.current = true;
    setDashboardSource(source);
    try {
      localStorage.setItem('novatrade_dashboard_source', source);
    } catch {
      // Ignore storage errors
    }
    void apiRequest('/api/dashboard/source', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ source }),
    }).catch(() => {
      // Graceful background sync
    });
  }, [authHeaders]);

  // Detected MT5 account and mode
  const mt5Account = useMemo(() => {
    return (
      brokerAccounts.find((a) => a.brokerId === 'mt5' && a.connected) ||
      brokerAccounts.find((a) => a.brokerId === 'mt5') ||
      null
    );
  }, [brokerAccounts]);

  const mt5AccountMode: 'DEMO' | 'REAL' | 'DISCONNECTED' = useMemo(() => {
    if (!mt5Account || !mt5Account.connected) return 'DISCONNECTED';
    const env = (mt5Account.environment || '').toLowerCase();
    const type = (mt5Account.accountType || '').toLowerCase();
    if (env === 'real' || type === 'real') return 'REAL';
    return 'DEMO';
  }, [mt5Account]);

  const mt5AccountModeLabel =
    mt5AccountMode === 'DISCONNECTED'
      ? mt5Account
        ? 'Disconnected'
        : 'Not Configured'
      : mt5AccountMode;

  // Detected IQ Option account and mode (prefer authoritative, then connected)
  const iqAccount = useMemo(() => {
    return (
      brokerAccounts.find((a) => a.brokerId === 'iq_option' && a.isAuthoritative) ||
      brokerAccounts.find((a) => a.brokerId === 'iq_option' && a.connected) ||
      brokerAccounts.find((a) => a.brokerId === 'iq_option') ||
      null
    );
  }, [brokerAccounts]);

  const iqAccountMode: 'PRACTICE' | 'REAL' | 'UNVERIFIED' | 'DISCONNECTED' = useMemo(() => {
    const acctType = (iqAccount?.accountType || '').trim().toUpperCase();
    const statusType = (brokerStatus?.accountType || '').trim().toUpperCase();
    if (
      acctType === 'UNVERIFIED' ||
      statusType === 'UNVERIFIED' ||
      iqAccount?.status === 'MODE UNVERIFIED' ||
      brokerStatus?.accountVerified === false && Boolean(brokerStatus?.diagnostics?.authenticated)
    ) {
      return 'UNVERIFIED';
    }
    if (brokerStatus?.diagnostics?.rateLimited || iqAccount?.status === 'GATEWAY RATE LIMITED') {
      return 'DISCONNECTED';
    }
    // Prefer fresh connector snapshot when available so switching Practice <-> Real updates immediately
    if (brokerStatus?.connected && (statusType === 'PRACTICE' || statusType === 'REAL')) {
      return statusType;
    }
    if (iqAccount?.connected && (acctType === 'PRACTICE' || acctType === 'REAL')) {
      return acctType;
    }
    const isConnected = Boolean((iqAccount && iqAccount.connected) || brokerStatus?.connected);
    if (!isConnected) return 'DISCONNECTED';
    return 'UNVERIFIED';
  }, [iqAccount, brokerStatus]);

  const iqActiveAccountId = useMemo(() => {
    if (iqAccountMode !== 'PRACTICE' && iqAccountMode !== 'REAL') return null;
    if (brokerStatus?.connected && brokerStatus.externalAccountId) {
      return brokerStatus.externalAccountId;
    }
    if (iqAccount?.connected && iqAccount.externalAccountId) {
      return iqAccount.externalAccountId;
    }
    return null;
  }, [iqAccountMode, brokerStatus, iqAccount]);

  const iqAvailableWallets = useMemo(() => {
    if (Array.isArray(iqAccount?.availableWallets) && iqAccount.availableWallets.length > 0) {
      return iqAccount.availableWallets;
    }
    if (Array.isArray(brokerStatus?.availableWallets) && brokerStatus.availableWallets.length > 0) {
      return brokerStatus.availableWallets;
    }
    if (Array.isArray(iqAccount?.diagnostics?.availableWallets) && iqAccount.diagnostics.availableWallets.length > 0) {
      return iqAccount.diagnostics.availableWallets;
    }
    if (Array.isArray(brokerStatus?.diagnostics?.availableWallets) && brokerStatus.diagnostics.availableWallets.length > 0) {
      return brokerStatus.diagnostics.availableWallets;
    }
    return [];
  }, [iqAccount, brokerStatus]);

  const iqAccountModeLabel =
    iqAccountMode === 'UNVERIFIED'
      ? 'Account Not Verified'
      : iqAccountMode === 'REAL'
        ? 'REAL (Blocked)'
        : iqAccountMode === 'DISCONNECTED'
          ? iqAccount || brokerStatus?.connectorConfigured
            ? 'Disconnected'
            : 'Not Configured'
          : iqAccountMode;

  // MT5 and IQ Option specific order segmentation and metrics
  const mt5Orders = useMemo(() => {
    return brokerOrders.filter((o) => o.brokerId === 'mt5');
  }, [brokerOrders]);

  const todayMt5Orders = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    return mt5Orders.filter((o) => (o.createdAt || '').slice(0, 10) === today);
  }, [mt5Orders]);

  const mt5TodayPnl = useMemo(() => {
    return todayMt5Orders.reduce((acc, o) => acc + (typeof o.realizedPnl === 'number' ? o.realizedPnl : 0), 0);
  }, [todayMt5Orders]);

  const { mt5Wins, mt5Losses, mt5WinRatePct } = useMemo(() => {
    let wins = 0;
    let losses = 0;
    for (const o of mt5Orders) {
      if (typeof o.realizedPnl === 'number') {
        if (o.realizedPnl > 0) wins += 1;
        else if (o.realizedPnl < 0) losses += 1;
      }
    }
    const total = wins + losses;
    return {
      mt5Wins: wins,
      mt5Losses: losses,
      mt5WinRatePct: total > 0 ? Math.round((wins / total) * 100) : null,
    };
  }, [mt5Orders]);

  const iqOrders = useMemo(() => {
    return brokerOrders.filter((o) => o.brokerId === 'iq_option');
  }, [brokerOrders]);

  const todayIqOrders = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    return iqOrders.filter((o) => (o.createdAt || '').slice(0, 10) === today);
  }, [iqOrders]);

  const iqTodayPnl = useMemo(() => {
    return todayIqOrders.reduce((acc, o) => acc + (typeof o.realizedPnl === 'number' ? o.realizedPnl : 0), 0);
  }, [todayIqOrders]);

  const { iqWins, iqLosses, iqWinRatePct } = useMemo(() => {
    let wins = 0;
    let losses = 0;
    for (const o of iqOrders) {
      if (typeof o.realizedPnl === 'number') {
        if (o.realizedPnl > 0) wins += 1;
        else if (o.realizedPnl < 0) losses += 1;
      }
    }
    const total = wins + losses;
    return {
      iqWins: wins,
      iqLosses: losses,
      iqWinRatePct: total > 0 ? Math.round((wins / total) * 100) : null,
    };
  }, [iqOrders]);

  // Automatically fetch MT5 positions when MT5 dashboard is active
  useEffect(() => {
    if (dashboardSource === 'mt5' && mt5Account?.id && mt5Account.connected) {
      let cancelled = false;
      setMt5PositionsLoading(true);
      handleFetchBrokerPositions(mt5Account.id)
        .then((res) => {
          if (!cancelled && Array.isArray(res?.positions)) {
            setMt5Positions(res.positions);
          }
        })
        .catch((err) => {
          console.warn('Failed to fetch MT5 positions for dashboard:', err);
        })
        .finally(() => {
          if (!cancelled) setMt5PositionsLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }
  }, [dashboardSource, mt5Account?.id, mt5Account?.connected]);

  // Automatically fetch IQ Option open positions when IQ Option dashboard is active
  useEffect(() => {
    if (dashboardSource === 'iq_option' && iqAccount?.id && (iqAccount.connected || brokerStatus?.connected)) {
      let cancelled = false;
      setIqPositionsLoading(true);
      handleFetchBrokerPositions(iqAccount.id)
        .then((res) => {
          if (!cancelled && Array.isArray(res?.positions)) {
            setIqPositions(res.positions);
          }
        })
        .catch((err) => {
          console.warn('Failed to fetch IQ Option positions for dashboard:', err);
        })
        .finally(() => {
          if (!cancelled) setIqPositionsLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }
  }, [dashboardSource, iqAccount?.id, iqAccount?.connected, brokerStatus?.connected]);

  async function handleSignOut() {
    if (isSupabaseConfigured) {
      await signOutSupabase();
    } else {
      localStorage.removeItem(LOCAL_PROFILE_KEY);
    }
    setProfileMenuOpen(false);
    resetWorkspaceClientState();
    setProfile(null);
  }

  if (inAuthCallback) {
    return (
      <AuthCallbackView
        onComplete={async (session) => {
          if (session?.user) {
            setSupabaseAccessToken(session.access_token);
            authProfileUserIdRef.current = session.user.id;
            const p = await loadSupabaseProfile(session.user.id, session.user.email || '');
            setProfile(p);
          }
          setInAuthCallback(false);
        }}
      />
    );
  }

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#060A13] flex items-center justify-center p-4 transition-colors">
        <div role="status" className={`${CARD_SURFACE} max-w-sm w-full p-6 space-y-4 text-center`}>
          <div className="flex justify-center">
            <NovaLogo />
          </div>
          <div className="flex items-center justify-center gap-2.5 text-sm font-medium text-slate-700 dark:text-slate-200">
            <Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-indigo-400" />
            <span>Initializing NovaTrade IQ workspace...</span>
          </div>
        </div>
      </div>
    );
  }

  if (!profile) {
    return (
      <AuthGateView
        themePreference={themePreference}
        systemPrefersDark={systemPrefersDark}
        onChangeTheme={setThemePreference}
        onAuthenticatedLocal={(email, displayName) => {
          resetWorkspaceClientState();
          const local: UserProfile = {
            id: 'local-research-session',
            email,
            displayName,
            role: 'trader',
            preferredCurrency: 'USD',
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            authMode: 'local-preview',
          };
          localStorage.setItem(LOCAL_PROFILE_KEY, JSON.stringify(local));
          setProfile(local);
        }}
      />
    );
  }

  if (!dashboardReady) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#060A13] text-slate-900 dark:text-slate-100 flex items-center justify-center p-4 relative transition-colors">
        <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top_right,rgba(37,99,235,0.06),transparent_50%)] dark:bg-[radial-gradient(ellipse_at_top_right,rgba(79,70,229,0.14),transparent_48%),radial-gradient(ellipse_at_bottom_left,rgba(37,99,235,0.08),transparent_48%)]" />
        <div
          role={dashboardLoadError ? 'alert' : 'status'}
          aria-live="polite"
          className={`${CARD_SURFACE} relative z-10 max-w-md w-full p-6 sm:p-7 space-y-5`}
        >
          <div className="flex items-center justify-between gap-3">
            <NovaLogo />
            <span className="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {dashboardLoadError ? 'Load Error' : 'Syncing'}
            </span>
          </div>

          {dashboardLoadError ? (
            <div className="space-y-4">
              <div className="rounded-xl border border-red-300 dark:border-red-800/70 bg-red-50 dark:bg-red-950/35 p-4 flex items-start gap-3">
                <ShieldAlert className="h-5 w-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-red-900 dark:text-red-200">
                    Unable to Load Dashboard Data
                  </p>
                  <p className="text-xs text-red-700 dark:text-red-300 leading-relaxed">
                    {dashboardLoadError}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void refreshPlatformState()}
                  className="flex-1 min-h-11 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 px-4 py-2 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 transition-colors"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry Loading Dashboard
                </button>
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                >
                  Sign Out
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-start gap-3">
                <Loader2 className="h-5 w-5 animate-spin text-blue-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    Loading NovaTrade IQ Dashboard...
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    Retrieving verified account balances, risk limits, broker sessions, and order history before rendering your workspace.
                  </p>
                </div>
              </div>

              <div className="space-y-2 pt-1">
                {[
                  'Account Balances & Portfolio Analytics',
                  'Risk Guard Status & AI Engine State',
                  'Broker Sessions (IQ Option & MT5) & Orders',
                ].map((label) => (
                  <div
                    key={label}
                    className="flex items-center justify-between rounded-xl border border-slate-200/80 dark:border-slate-800/80 bg-slate-50/90 dark:bg-[#070C17] px-3.5 py-2.5 text-xs"
                  >
                    <span className="text-slate-700 dark:text-slate-300">{label}</span>
                    <span className="inline-block h-2 w-12 rounded-full bg-slate-200 dark:bg-slate-800 animate-pulse" />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const pendingProposals = proposals.filter((p) => p.status === 'PENDING_APPROVAL');
  const activeNavTitle = NAV_ITEMS.find((n) => n.id === activeNav)?.label || 'Overview';
  const unreadCount = Math.max(0, activity.length - lastSeenActivityCount);
  const actionableSignalsCount = signals.filter((s) => s.direction === 'CALL' || s.direction === 'PUT').length;
  const parsedManualStake = Math.max(1, Number(manualStakeDraft) || 1);
  const avatarInitials = (profile.displayName || profile.email || 'NT')
    .split(/\s+/)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase() || '')
    .join('');

  const ThemeIcon = themePreference === 'system' ? Monitor : themePreference === 'dark' ? Moon : Sun;
  const headerThemeAccent =
    themePreference === 'light'
      ? 'border-amber-300 dark:border-amber-400/50 bg-white dark:bg-white/10 text-slate-800 dark:text-amber-100'
      : themePreference === 'dark'
        ? 'border-indigo-500/60 bg-[#070C1A] text-white'
        : 'border-yellow-500/70 dark:border-yellow-400/60 bg-amber-50/90 dark:bg-[#191507] text-amber-950 dark:text-amber-100';
  const headerThemeIconColor =
    themePreference === 'light'
      ? 'text-amber-500'
      : themePreference === 'dark'
        ? 'text-indigo-400'
        : 'text-yellow-600 dark:text-yellow-400';
  const activeSidebarBroker = brokerAccounts.find((a) => a.id === activeBrokerAccountId) ?? null;
  const sidebarExecutionLabel = activeSidebarBroker?.connected
    ? activeSidebarBroker.brokerId === 'iq_option'
      ? `IQ ${activeSidebarBroker.accountType || activeSidebarBroker.environment.toUpperCase()}`
      : `MT5 ${activeSidebarBroker.environment.toUpperCase()}`
    : 'Paper Simulator';

  return (
    <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#060A13] text-slate-900 dark:text-slate-100 flex overflow-x-hidden relative transition-colors">
      {/* Subtle Ambient Background Gradient */}
      <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top_right,rgba(37,99,235,0.05),transparent_50%)] dark:bg-[radial-gradient(ellipse_at_top_right,rgba(79,70,229,0.12),transparent_48%),radial-gradient(ellipse_at_bottom_left,rgba(37,99,235,0.08),transparent_48%)]" />

      {/* Desktop Sidebar Navigation */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col border-r border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#090F1D] shrink-0 relative z-20">
        <div className="h-16 px-5 flex items-center border-b border-slate-200/80 dark:border-slate-800/80">
          <NovaLogo />
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
          {NAV_GROUPS.map((group) => (
            <div key={group.title}>
              <p className="px-3 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                {group.title}
              </p>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = activeNav === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setActiveNav(item.id)}
                      className={`w-full min-h-10 flex items-center gap-3 rounded-xl px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors ${
                        active
                          ? 'bg-blue-50 text-blue-700 dark:bg-indigo-500/15 dark:text-indigo-300 font-semibold'
                          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100/80 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-blue-600 dark:text-indigo-400' : 'text-slate-400 dark:text-slate-500'}`} />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="p-4 border-t border-slate-200/80 dark:border-slate-800/80 text-[11px] text-slate-500 dark:text-slate-400 space-y-1.5">
          <div className="flex items-center justify-between">
            <span>Execution</span>
            <span className="font-medium text-slate-700 dark:text-slate-200">{sidebarExecutionLabel}</span>
          </div>
          <div className="flex items-center justify-between">
            <span>AI Loop</span>
            <span className={`font-semibold ${autoArmed ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-300'}`}>
              {autoArmed ? 'Armed' : 'Standby'}
            </span>
          </div>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative w-72 max-w-[84vw] bg-white dark:bg-[#090F1D] border-r border-slate-200 dark:border-slate-800 flex flex-col z-10">
            <div className="flex items-center justify-between px-4 h-14 border-b border-slate-200 dark:border-slate-800">
              <NovaLogo />
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="min-h-11 min-w-11 flex items-center justify-center rounded-xl text-slate-500 hover:text-slate-900 dark:hover:text-white"
                aria-label="Close navigation"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto p-3 space-y-4">
              {NAV_GROUPS.map((group) => (
                <div key={group.title}>
                  <p className="px-3 mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    {group.title}
                  </p>
                  <div className="space-y-0.5">
                    {group.items.map((item) => {
                      const Icon = item.icon;
                      const active = activeNav === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setActiveNav(item.id);
                            setMobileMenuOpen(false);
                          }}
                          className={`w-full min-h-11 flex items-center gap-3 rounded-xl px-3 py-2 text-xs font-medium whitespace-nowrap ${
                            active
                              ? 'bg-blue-50 text-blue-700 dark:bg-indigo-500/15 dark:text-indigo-300 font-semibold'
                              : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                          }`}
                        >
                          <Icon className="h-4 w-4 shrink-0" />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </nav>
            <div className="p-3 border-t border-slate-200 dark:border-slate-800">
              <ThemeSwitcher compact value={themePreference} systemPrefersDark={systemPrefersDark} onChange={setThemePreference} />
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 relative z-10">
        {/* Compact Top Header (<= 7% mobile height) */}
        <header className="sticky top-0 z-30 h-14 sm:h-16 border-b border-slate-200/90 dark:border-slate-800/90 bg-white/90 dark:bg-[#090F1D]/90 backdrop-blur-xl px-3 sm:px-6 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden min-h-11 min-w-11 flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
              aria-label="Open navigation"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="min-w-0 flex items-center gap-2 text-sm">
              <span className="hidden sm:inline text-slate-400 dark:text-slate-500 font-medium">Workspace</span>
              <span className="hidden sm:inline text-slate-300 dark:text-slate-700">/</span>
              <h1 className="text-sm sm:text-base font-semibold text-slate-900 dark:text-white truncate">
                {activeNavTitle}
              </h1>
            </div>
          </div>

          <div className="hidden xl:flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
            <span>Mode: <strong className="text-slate-700 dark:text-slate-200">{mode.toUpperCase()}</strong></span>
            <span className="text-slate-300 dark:text-slate-700">·</span>
            <span>
              {activeBrokerAccountId
                ? `Target: ${brokerAccounts.find((a) => a?.id === activeBrokerAccountId)?.label || 'Demo Broker'}`
                : `Brokers Connected: ${brokerAccounts.filter((a) => Boolean(a?.connected)).length || (brokerStatus?.connected ? 1 : 0)}`}
            </span>
            <span className="text-slate-300 dark:text-slate-700">·</span>
            <span className={riskStatus?.allowed ? 'text-emerald-600 dark:text-emerald-400 font-medium' : 'text-red-600 dark:text-red-400 font-medium'}>
              Risk: {riskStatus?.allowed ? 'Clear' : 'Paused'}
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {/* Theme Switcher Dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setThemeMenuOpen((v) => !v);
                  setNotifOpen(false);
                  setProfileMenuOpen(false);
                }}
                className={`min-h-10 min-w-10 sm:px-2.5 inline-flex items-center justify-center gap-1.5 rounded-xl border transition-colors ${headerThemeAccent}`}
                aria-label="Theme preference"
                title="Switch Light / Dark / System theme"
              >
                <ThemeIcon className={`h-4 w-4 ${headerThemeIconColor}`} />
                <span className="hidden md:inline text-xs font-semibold capitalize">{themePreference}</span>
              </button>

              {themeMenuOpen && (
                <div className="absolute right-0 mt-2 w-64 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0C1322] p-2 shadow-2xl z-50 text-xs space-y-1">
                  <p className="px-2.5 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    Appearance
                  </p>
                  {(
                    [
                      {
                        id: 'light',
                        label: 'Light Mode',
                        sub: 'White appearance',
                        icon: Sun,
                        activeClass: 'bg-white text-slate-900 border-amber-400 ring-1 ring-amber-400/45 shadow-sm',
                        iconBoxClass: 'bg-white border-amber-300 text-amber-500',
                        checkClass: 'text-amber-500',
                      },
                      {
                        id: 'dark',
                        label: 'Dark Mode',
                        sub: 'Deep navy & obsidian',
                        icon: Moon,
                        activeClass: 'bg-[#060B18] text-white border-indigo-500 ring-1 ring-indigo-500/55 shadow-sm',
                        iconBoxClass: 'bg-[#050914] border-indigo-500/60 text-indigo-400',
                        checkClass: 'text-indigo-400',
                      },
                      {
                        id: 'system',
                        label: 'System Default',
                        sub: `Follows device (${systemPrefersDark ? 'Dark' : 'Light'})`,
                        icon: Monitor,
                        activeClass:
                          'bg-amber-50 text-amber-950 dark:bg-[#191507] dark:text-amber-50 border-yellow-500 dark:border-yellow-400 ring-1 ring-yellow-500/45 dark:ring-yellow-400/45 shadow-sm',
                        iconBoxClass:
                          'bg-gradient-to-br from-white via-amber-50 to-[#060B18] border-yellow-500/60 text-yellow-600 dark:text-yellow-400',
                        checkClass: 'text-yellow-600 dark:text-yellow-400',
                      },
                    ] as const
                  ).map((opt) => {
                    const Icon = opt.icon;
                    const active = themePreference === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setThemePreference(opt.id);
                          setThemeMenuOpen(false);
                        }}
                        className={`w-full min-h-11 flex items-center justify-between gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-all ${
                          active
                            ? `${opt.activeClass} font-semibold`
                            : 'border-transparent text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/70'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${opt.iconBoxClass}`}>
                            <Icon className="h-3.5 w-3.5" />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate">{opt.label}</span>
                            <span className={`block text-[10px] font-normal truncate ${active && opt.id === 'dark' ? 'text-slate-300' : 'text-slate-500 dark:text-slate-400'}`}>
                              {opt.sub}
                            </span>
                          </span>
                        </span>
                        {active && <Check className={`h-4 w-4 shrink-0 ${opt.checkClass}`} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Notification Center */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setNotifOpen((v) => !v);
                  setProfileMenuOpen(false);
                  setThemeMenuOpen(false);
                  setLastSeenActivityCount(activity.length);
                }}
                className="min-h-10 min-w-10 flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0C1322] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 relative transition-colors"
                aria-label="Notifications"
              >
                <Bell className="h-4 w-4" />
                {unreadCount > 0 && (
                  <span className="absolute -top-1 -right-1 h-4 min-w-4 rounded-full bg-blue-600 px-1 text-[10px] font-semibold text-white flex items-center justify-center">
                    {Math.min(9, unreadCount)}
                  </span>
                )}
              </button>

              {notifOpen && (
                <div className="absolute right-0 mt-2 w-80 max-w-[88vw] rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0C1322] p-4 shadow-2xl z-50">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-semibold text-slate-900 dark:text-white">Notification Center</span>
                    <button
                      type="button"
                      onClick={() => setNotifOpen(false)}
                      className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white"
                    >
                      Close
                    </button>
                  </div>
                  <div className="max-h-64 overflow-y-auto divide-y divide-slate-200/80 dark:divide-slate-800 text-xs">
                    {activity.length === 0 ? (
                      <p className="py-4 text-center text-slate-500">No recent events.</p>
                    ) : (
                      activity.slice(0, 10).map((ev) => (
                        <div key={ev.id} className="py-2.5">
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span className="font-medium text-blue-600 dark:text-indigo-300">{ev.eventType}</span>
                            <span className="font-mono">{new Date(ev.createdAt).toLocaleTimeString()}</span>
                          </div>
                          <p className="mt-0.5 text-slate-700 dark:text-slate-300">{ev.summary}</p>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* User Profile Menu */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setProfileMenuOpen((v) => !v);
                  setNotifOpen(false);
                  setThemeMenuOpen(false);
                }}
                className="min-h-10 inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0C1322] px-2 sm:px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-blue-600/15 dark:bg-indigo-500/20 text-[10px] font-bold text-blue-700 dark:text-indigo-300">
                  {avatarInitials || 'NT'}
                </span>
                <span className="hidden sm:inline max-w-[110px] truncate">{profile.displayName}</span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              </button>

              {profileMenuOpen && (
                <div className="absolute right-0 mt-2 w-64 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0C1322] p-2.5 shadow-2xl z-50 text-xs space-y-2">
                  <div className="px-2.5 py-2 border-b border-slate-200/80 dark:border-slate-800">
                    <p className="font-semibold text-slate-900 dark:text-white truncate">{profile.displayName}</p>
                    <p className="text-[11px] text-slate-500 truncate">{profile.email}</p>
                  </div>
                  <div className="px-1">
                    <p className="px-1.5 pb-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">Theme</p>
                    <ThemeSwitcher compact value={themePreference} systemPrefersDark={systemPrefersDark} onChange={setThemePreference} />
                  </div>
                  <div className="pt-1 border-t border-slate-200/80 dark:border-slate-800 space-y-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setActiveNav('settings');
                        setProfileMenuOpen(false);
                      }}
                      className="w-full min-h-10 flex items-center gap-2 rounded-xl px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <Sliders className="h-3.5 w-3.5" /> Settings &amp; Profile
                    </button>
                    <button
                      type="button"
                      onClick={handleSignOut}
                      className="w-full min-h-10 flex items-center gap-2 rounded-xl px-3 py-2 text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                    >
                      <LogOut className="h-3.5 w-3.5" /> Sign Out
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Emergency Stop CTA */}
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmState({ type: 'emergency-stop', payload: !riskStatus?.emergencyStop })}
              className={`min-h-10 rounded-xl px-3 py-2 text-xs font-semibold whitespace-nowrap transition-colors ${
                riskStatus?.emergencyStop
                  ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  : 'bg-red-600 hover:bg-red-500 text-white'
              }`}
            >
              {riskStatus?.emergencyStop ? 'Resume Guard' : 'Emergency Stop'}
            </button>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-6 pb-24 lg:pb-8 space-y-6 max-w-[1380px] w-full mx-auto">
          {!isSupabaseConfigured && (
            <div className="rounded-2xl border border-amber-300 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900 dark:text-amber-200">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>
                  Cloud sync unavailable (<code className="font-mono">VITE_SUPABASE_URL</code> /{' '}
                  <code className="font-mono">VITE_SUPABASE_ANON_KEY</code> pending). Running in local research mode.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveNav('settings')}
                className="text-amber-800 dark:text-amber-300 underline hover:opacity-80 whitespace-nowrap"
              >
                Account &amp; Settings
              </button>
            </div>
          )}

          {/* OVERVIEW (ACCOUNT-AWARE DASHBOARD) */}
          {activeNav === 'overview' && (
            <div className="space-y-6">
              {/* Top Title & Actions */}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-white">
                    Command Overview
                  </h2>
                  <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                    {dashboardSource === 'paper'
                      ? 'Simulated execution portfolio, live quantitative market intelligence, and server-side risk controls.'
                      : dashboardSource === 'mt5'
                        ? 'MetaTrader 5 broker dashboard with live balance, equity, open positions, and order history.'
                        : 'IQ Option connector dashboard with account balance, practice/real mode detection, and market synchronization.'}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveNav('scanner')}
                    className="min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0C1322] hover:bg-slate-50 dark:hover:bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap transition-colors"
                  >
                    Open AI Scanner
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveNav('live-markets')}
                    className="min-h-11 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shadow-sm shadow-blue-600/20 transition-colors"
                  >
                    Open Live Markets
                  </button>
                </div>
              </div>

              {/* THREE Dashboard Account Selections (Account-Aware Dashboard) */}
              <div className="flex flex-wrap items-center justify-between gap-3 p-1.5 rounded-xl border border-slate-200/90 dark:border-slate-800 bg-slate-100/90 dark:bg-[#070C17]">
                <div className="flex flex-wrap items-center gap-1.5">
                  {/* 1. Paper Trading */}
                  <button
                    type="button"
                    onClick={() => handleSelectDashboardSource('paper')}
                    className={`min-h-10 px-4 py-2 text-xs font-semibold rounded-lg transition-all flex items-center gap-2 ${
                      dashboardSource === 'paper'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm border border-slate-200/80 dark:border-slate-700'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white border border-transparent'
                    }`}
                  >
                    <span>1. Paper Trading</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-700/60 text-slate-700 dark:text-slate-300">
                      Simulated
                    </span>
                  </button>

                  {/* 2. MetaTrader 5 */}
                  <button
                    type="button"
                    onClick={() => handleSelectDashboardSource('mt5')}
                    className={`min-h-10 px-4 py-2 text-xs font-semibold rounded-lg transition-all flex items-center gap-2 ${
                      dashboardSource === 'mt5'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm border border-slate-200/80 dark:border-slate-700'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white border border-transparent'
                    }`}
                  >
                    <span>2. MetaTrader 5</span>
                    <span
                      className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded ${
                        mt5AccountMode === 'REAL'
                          ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 border border-amber-300/50 dark:border-amber-800/50'
                          : mt5AccountMode === 'DEMO'
                            ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 border border-emerald-300/50 dark:border-emerald-800/50'
                            : 'bg-slate-200/60 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {mt5AccountModeLabel}
                    </span>
                  </button>

                  {/* 3. IQ Option */}
                  <button
                    type="button"
                    onClick={() => handleSelectDashboardSource('iq_option')}
                    className={`min-h-10 px-4 py-2 text-xs font-semibold rounded-lg transition-all flex items-center gap-2 ${
                      dashboardSource === 'iq_option'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm border border-slate-200/80 dark:border-slate-700'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white border border-transparent'
                    }`}
                  >
                    <span>3. IQ Option</span>
                    <span
                      className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded ${
                        iqAccountMode === 'REAL'
                          ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 border border-amber-300/50 dark:border-amber-800/50'
                          : iqAccountMode === 'PRACTICE'
                            ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 border border-emerald-300/50 dark:border-emerald-800/50'
                            : iqAccountMode === 'UNVERIFIED'
                              ? 'bg-red-100 dark:bg-red-950/70 text-red-700 dark:text-red-300 border border-red-300/50 dark:border-red-800/50'
                              : 'bg-slate-200/60 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {iqAccountModeLabel}
                    </span>
                  </button>
                </div>

                <div className="text-[11px] text-slate-500 dark:text-slate-400 px-2 flex items-center gap-2">
                  <span>Dashboard Source:</span>
                  <span className="font-semibold text-slate-800 dark:text-slate-200">
                    {dashboardSource === 'paper'
                      ? 'Paper Trading (Simulated)'
                      : dashboardSource === 'mt5'
                        ? `MetaTrader 5 · ${mt5AccountModeLabel}`
                        : `IQ Option · ${iqAccountModeLabel}`}
                  </span>
                  {brokerSyncing && !brokerStatus && (dashboardSource === 'mt5' || dashboardSource === 'iq_option') && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-blue-600 dark:text-indigo-400">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Syncing live status...
                    </span>
                  )}
                </div>
              </div>

              {/* ========================================================================= */}
              {/* SOURCE 1: PAPER TRADING DASHBOARD */}
              {/* ========================================================================= */}
              {dashboardSource === 'paper' && (
                <>
                  {/* 6 Summary KPI Cards for Paper Trading */}
                  <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Account Balance</span>
                        <Wallet className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        ${(analytics?.currentVirtualBalance ?? 10000).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">Paper virtual equity</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Today&apos;s P&amp;L</span>
                        <TrendingUp className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p
                        className={`mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums ${
                          (analytics?.todayPnl ?? 0) >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {(analytics?.todayPnl ?? 0) >= 0 ? '+' : ''}
                        ${(analytics?.todayPnl ?? 0).toFixed(2)}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">{analytics?.todayTrades ?? 0} settled today</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Total Trades</span>
                        <Activity className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {analytics?.totalTrades ?? 0}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">{activeTrades.length} active open</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Win Rate</span>
                        <Target className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {analytics?.winRatePct != null ? `${analytics.winRatePct}%` : '—'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">
                        {analytics?.wins ?? 0}W / {analytics?.losses ?? 0}L settled
                      </p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Active Signals</span>
                        <Radar className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-blue-600 dark:text-indigo-400">
                        {actionableSignalsCount}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">{signals.length} total scanned</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>AI Status</span>
                        <Bot className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p
                        className={`mt-2 text-xl sm:text-2xl font-semibold ${
                          !riskStatus?.allowed
                            ? 'text-red-600 dark:text-red-400'
                            : autoArmed
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-blue-600 dark:text-indigo-400'
                        }`}
                      >
                        {!riskStatus?.allowed ? 'RISK PAUSED' : autoArmed ? (autoStatus || 'WAITING FOR OPPORTUNITY') : mode.toUpperCase()}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500 truncate">
                        {health?.scheduler.lastCycleSummary || `Interval ${aiSettings?.scanIntervalSeconds ?? 60}s`}
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                    <div className={`lg:col-span-2 ${CARD_SURFACE} p-5`}>
                      <div className="flex items-center justify-between mb-3">
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Paper Equity Performance</h3>
                        <button
                          type="button"
                          onClick={() => setActiveNav('analytics')}
                          className="text-xs font-medium text-blue-600 dark:text-indigo-400 hover:underline"
                        >
                          Daily / Weekly / Monthly Analytics
                        </button>
                      </div>
                      <EquityChart points={analytics?.equityCurve || []} />
                    </div>

                    <div className={`${CARD_SURFACE} p-5 flex flex-col justify-between`}>
                      <div>
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Quick Automation Control</h3>
                        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                          Server-side autonomous scheduler monitors {aiSettings?.enabledAssets.length ?? 6} enabled assets every{' '}
                          {aiSettings?.scanIntervalSeconds ?? 60}s and settles expired paper positions automatically.
                        </p>
                      </div>
                      <div className="space-y-2.5 mt-4">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmState({ type: 'arm-auto', payload: !autoArmed })}
                          className={`w-full min-h-11 rounded-xl py-2.5 px-4 text-xs font-semibold text-white transition-colors ${
                            autoArmed ? 'bg-amber-600 hover:bg-amber-500' : 'bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500'
                          }`}
                        >
                          {autoArmed ? 'Pause Automatic Mode' : 'Arm Automatic Mode'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={handleRunAutoCycleNow}
                          className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 py-2.5 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                        >
                          Trigger Autonomous Cycle Now
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveNav('paper-trading')}
                          className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 py-2.5 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                        >
                          Open Paper Trading Desk
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className={`${CARD_SURFACE} p-5`}>
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Latest Quantitative Signals</h3>
                      <button
                        type="button"
                        onClick={() => setActiveNav('signals')}
                        className="text-xs font-medium text-blue-600 dark:text-indigo-400 hover:underline"
                      >
                        View All ({signals.length})
                      </button>
                    </div>
                    {signals.length === 0 ? (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        No signals generated yet. Open Live Markets or AI Scanner to evaluate live candles.
                      </p>
                    ) : (
                      <div className="divide-y divide-slate-200/80 dark:divide-slate-800">
                        {signals.slice(0, 5).map((s) => (
                          <div key={s.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex items-center gap-3">
                              <span
                                className={`font-semibold ${
                                  s.direction === 'CALL'
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : s.direction === 'PUT'
                                      ? 'text-red-600 dark:text-red-400'
                                      : 'text-amber-600 dark:text-amber-400'
                                }`}
                              >
                                {s.direction}
                              </span>
                              <span className="font-semibold text-slate-900 dark:text-white">{s.symbol}</span>
                              <span className="text-slate-500 dark:text-slate-400">
                                {s.timeframe} · {s.provider}
                              </span>
                            </div>
                            <div className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                              Confidence {s.confidenceScore ?? s.score}/100 · {new Date(s.timestamp).toLocaleTimeString()}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* ========================================================================= */}
              {/* SOURCE 2: METATRADER 5 DASHBOARD */}
              {/* ========================================================================= */}
              {dashboardSource === 'mt5' && (
                <>
                  {/* 6 Summary KPI Cards for MetaTrader 5 (Strictly MT5 Data) */}
                  <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>MT5 Balance</span>
                        <Wallet className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {mt5Account?.balance != null
                          ? `$${mt5Account.balance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                          : mt5Account?.connected
                            ? '$0.00'
                            : '—'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">
                        {mt5Account?.connected ? `Connected ${mt5AccountMode} Balance (${mt5Account.currency || 'USD'})` : 'Account not connected'}
                      </p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>MT5 Equity</span>
                        <TrendingUp className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {(mt5Account?.equity ?? mt5Account?.balance) != null
                          ? `$${(mt5Account?.equity ?? mt5Account?.balance)!.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                          : mt5Account?.connected
                            ? '$0.00'
                            : '—'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">
                        {mt5Account?.connected ? `Live Equity (${mt5Account.currency || 'USD'})` : 'No active equity'}
                      </p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Today&apos;s MT5 P&amp;L</span>
                        <Activity className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p
                        className={`mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums ${
                          mt5TodayPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {mt5TodayPnl >= 0 ? '+' : ''}${mt5TodayPnl.toFixed(2)}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">{todayMt5Orders.length} MT5 orders today</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Total MT5 Orders</span>
                        <Target className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {mt5Orders.length}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">{mt5Positions.length} open broker positions</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>MT5 Win Rate</span>
                        <Target className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {mt5WinRatePct != null ? `${mt5WinRatePct}%` : '—'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">
                        {mt5Wins}W / {mt5Losses}L settled
                      </p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Bridge Status</span>
                        <Cable className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p
                        className={`mt-2 text-xl sm:text-2xl font-semibold ${
                          mt5Account?.connected ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {mt5Account?.connected ? 'CONNECTED' : 'DISCONNECTED'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500 truncate">
                        Mode: {mt5AccountModeLabel}
                      </p>
                    </div>
                  </div>

                  {/* MT5 Connection State Handling */}
                  {!mt5Account?.connected ? (
                    <div className={`${CARD_SURFACE} p-6 text-center space-y-3`}>
                      <div className="mx-auto w-12 h-12 rounded-2xl bg-blue-50 dark:bg-indigo-950/40 flex items-center justify-center text-blue-600 dark:text-indigo-400">
                        <Cable className="h-6 w-6" />
                      </div>
                      <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                        MetaTrader 5 is Not Connected
                      </h3>
                      <p className="text-xs text-slate-600 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                        Connect your MT5 account (Demo or Real) in the Broker Connections tab to inspect live account balances, monitor open positions, and review broker order executions.
                      </p>
                      <div className="pt-2">
                        <button
                          type="button"
                          onClick={() => setActiveNav('brokers')}
                          className="min-h-11 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 px-5 py-2 text-xs font-semibold text-white shadow-sm transition-colors"
                        >
                          Configure MT5 in Broker Connections
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {/* MT5 Open Positions & Action Panel */}
                      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                        <div className={`lg:col-span-2 ${CARD_SURFACE} p-5 space-y-4`}>
                          <div className="flex items-center justify-between">
                            <div>
                              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                                Open MetaTrader 5 Positions ({mt5Positions.length})
                              </h3>
                              <p className="text-xs text-slate-500 dark:text-slate-400">
                                Live broker positions synchronized from connected {mt5AccountMode} account.
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                if (mt5Account?.id) {
                                  setMt5PositionsLoading(true);
                                  handleFetchBrokerPositions(mt5Account.id)
                                    .then((res) => {
                                      if (res?.positions) setMt5Positions(res.positions);
                                    })
                                    .finally(() => setMt5PositionsLoading(false));
                                }
                              }}
                              disabled={mt5PositionsLoading}
                              className="text-xs font-medium text-blue-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                            >
                              <RefreshCw className={`h-3 w-3 ${mt5PositionsLoading ? 'animate-spin' : ''}`} />
                              Refresh Positions
                            </button>
                          </div>

                          {mt5Positions.length === 0 ? (
                            <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                              {mt5PositionsLoading ? 'Synchronizing broker positions...' : 'No open positions on connected MetaTrader 5 account.'}
                            </div>
                          ) : (
                            <div className="overflow-x-auto">
                              <table className="w-full text-xs">
                                <thead>
                                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                                    <th className="py-2 font-medium">Symbol</th>
                                    <th className="py-2 font-medium">Type</th>
                                    <th className="py-2 font-medium">Volume</th>
                                    <th className="py-2 font-medium">Open Price</th>
                                    <th className="py-2 font-medium">Current</th>
                                    <th className="py-2 font-medium text-right">Profit / Loss</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-mono tabular-nums">
                                  {mt5Positions.map((pos) => (
                                    <tr key={pos.ticket} className="text-slate-800 dark:text-slate-200">
                                      <td className="py-2.5 font-sans font-semibold text-slate-900 dark:text-white">{pos.symbol}</td>
                                      <td className={`py-2.5 font-bold ${pos.side === 'BUY' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                                        {pos.side}
                                      </td>
                                      <td className="py-2.5">{pos.volume}</td>
                                      <td className="py-2.5">{pos.openPrice.toFixed(5)}</td>
                                      <td className="py-2.5">{pos.currentPrice != null ? pos.currentPrice.toFixed(5) : '—'}</td>
                                      <td className={`py-2.5 text-right font-bold ${(pos.profit ?? 0) >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                                        {(pos.profit ?? 0) >= 0 ? '+' : ''}${(pos.profit ?? 0).toFixed(2)}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>

                        {/* MT5 Account Controls & Routing Summary */}
                        <div className={`${CARD_SURFACE} p-5 flex flex-col justify-between`}>
                          <div>
                            <div className="flex items-center justify-between">
                              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Account Details</h3>
                              <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300">
                                {mt5AccountMode}
                              </span>
                            </div>
                            <div className="mt-3 space-y-2 text-xs text-slate-600 dark:text-slate-400">
                              <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                                <span>Account Label</span>
                                <span className="font-semibold text-slate-900 dark:text-white">{mt5Account.label}</span>
                              </div>
                              <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                                <span>Account ID</span>
                                <span className="font-mono">{mt5Account.externalAccountId || 'Default'}</span>
                              </div>
                              <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                                <span>Currency</span>
                                <span>{mt5Account.currency || 'USD'}</span>
                              </div>
                              <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                                <span>Daily Loss Limit</span>
                                <span className="font-mono">${mt5Account.riskLimits.maxDailyLoss}</span>
                              </div>
                              <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                                <span>Execution Target</span>
                                <span className={activeBrokerAccountId === mt5Account.id ? 'font-bold text-emerald-600 dark:text-emerald-400' : 'text-slate-500'}>
                                  {activeBrokerAccountId === mt5Account.id ? 'Active Routed Target' : 'Paper Simulator Active'}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="space-y-2.5 mt-4 pt-3 border-t border-slate-100 dark:border-slate-800">
                            {activeBrokerAccountId !== mt5Account.id ? (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleSelectActiveBrokerAccount(mt5Account.id)}
                                className="w-full min-h-11 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 py-2.5 px-4 text-xs font-semibold text-white transition-colors"
                              >
                                Route Engine to MT5 ({mt5AccountMode})
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleSelectActiveBrokerAccount(null)}
                                className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 py-2.5 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                              >
                                Revert Engine to Paper Simulator
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleSyncBrokerAccount(mt5Account.id)}
                              className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 py-2.5 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                            >
                              Sync Balance &amp; History Now
                            </button>
                            <button
                              type="button"
                              onClick={() => setActiveNav('brokers')}
                              className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 py-2.5 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                            >
                              Open Broker Connections Workspace
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* MT5 Order History */}
                      <div className={`${CARD_SURFACE} p-5`}>
                        <div className="flex items-center justify-between mb-3">
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                            MetaTrader 5 Order History ({mt5Orders.length})
                          </h3>
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            Strictly broker-executed MT5 trades
                          </span>
                        </div>
                        {mt5Orders.length === 0 ? (
                          <p className="text-xs text-slate-500 dark:text-slate-400 py-4">
                            No MT5 broker orders recorded yet. Routed orders and external MT5 trade settlements will appear here.
                          </p>
                        ) : (
                          <div className="divide-y divide-slate-200/80 dark:divide-slate-800">
                            {mt5Orders.slice(0, 10).map((ord: BrokerOrderRecord) => (
                              <div key={ord.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                                <div className="flex items-center gap-3">
                                  <span
                                    className={`font-semibold ${
                                      ord.direction === 'CALL'
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : 'text-red-600 dark:text-red-400'
                                    }`}
                                  >
                                    {ord.direction}
                                  </span>
                                  <span className="font-semibold text-slate-900 dark:text-white">{ord.symbol}</span>
                                  <span className="text-slate-500 dark:text-slate-400 font-mono">
                                    ${ord.amount} · {ord.status}
                                  </span>
                                </div>
                                <div className="font-mono tabular-nums text-slate-600 dark:text-slate-300 flex items-center gap-3">
                                  {ord.realizedPnl != null && (
                                    <span className={ord.realizedPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400 font-bold' : 'text-red-600 dark:text-red-400 font-bold'}>
                                      {ord.realizedPnl >= 0 ? '+' : ''}${ord.realizedPnl.toFixed(2)}
                                    </span>
                                  )}
                                  <span>{new Date(ord.createdAt).toLocaleTimeString()}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}

              {/* ========================================================================= */}
              {/* SOURCE 3: IQ OPTION DASHBOARD */}
              {/* ========================================================================= */}
              {dashboardSource === 'iq_option' && (
                <>
                  {/* 6 Summary KPI Cards for IQ Option (Strictly IQ Option Data) */}
                  <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>IQ Option Balance</span>
                        <Wallet className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      {(() => {
                        const isVerifiedConnected =
                          (iqAccountMode === 'PRACTICE' || iqAccountMode === 'REAL') &&
                          Boolean(brokerStatus?.connected || iqAccount?.connected);
                        const rawBal = isVerifiedConnected
                          ? (brokerStatus?.connected ? brokerStatus.balance : null) ??
                            (iqAccount?.connected ? iqAccount.balance : null)
                          : null;
                        const validBal = typeof rawBal === 'number' && Number.isFinite(rawBal) ? rawBal : null;
                        return (
                          <>
                            <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                              {validBal != null
                                ? `$${validBal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                : iqAccountMode === 'UNVERIFIED'
                                  ? 'Not Verified'
                                  : isVerifiedConnected
                                    ? 'Unavailable'
                                    : '—'}
                            </p>
                            <p className="mt-1 text-[11px] text-slate-500">
                              {iqAccountMode === 'UNVERIFIED'
                                ? 'Account Not Verified'
                                : !isVerifiedConnected
                                  ? 'Account not connected'
                                  : validBal == null
                                    ? 'Broker balance unavailable'
                                    : `Connected ${iqAccountMode} Balance (${(brokerStatus?.connected ? brokerStatus.currency : null) ?? iqAccount?.currency ?? 'USD'})${iqActiveAccountId ? ` · Wallet ••••${iqActiveAccountId.slice(-4)}` : ''}`}
                            </p>
                          </>
                        );
                      })()}
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>IQ Option Equity</span>
                        <TrendingUp className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      {(() => {
                        const isVerifiedConnected =
                          (iqAccountMode === 'PRACTICE' || iqAccountMode === 'REAL') &&
                          Boolean(brokerStatus?.connected || iqAccount?.connected);
                        const rawEq = isVerifiedConnected
                          ? (brokerStatus?.connected ? (brokerStatus.equity ?? brokerStatus.balance) : null) ??
                            (iqAccount?.connected ? (iqAccount.equity ?? iqAccount.balance) : null)
                          : null;
                        const validEq = typeof rawEq === 'number' && Number.isFinite(rawEq) ? rawEq : null;
                        return (
                          <>
                            <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                              {validEq != null
                                ? `$${validEq.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                                : iqAccountMode === 'UNVERIFIED'
                                  ? 'Not Verified'
                                  : isVerifiedConnected
                                    ? 'Unavailable'
                                    : '—'}
                            </p>
                            <p className="mt-1 text-[11px] text-slate-500">
                              {iqAccountMode === 'UNVERIFIED'
                                ? 'Account Not Verified'
                                : !isVerifiedConnected
                                  ? 'No active equity'
                                  : validEq == null
                                    ? 'Broker equity unavailable'
                                    : `Synced Equity (${(brokerStatus?.connected ? brokerStatus.currency : null) ?? iqAccount?.currency ?? 'USD'})`}
                            </p>
                          </>
                        );
                      })()}
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Today&apos;s IQ P&amp;L</span>
                        <Activity className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p
                        className={`mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums ${
                          iqTodayPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {iqTodayPnl >= 0 ? '+' : ''}${iqTodayPnl.toFixed(2)}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">{todayIqOrders.length} IQ orders today</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Total IQ Orders</span>
                        <Target className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {iqOrders.length}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">Practice &amp; Real records</p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>IQ Win Rate</span>
                        <Target className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p className="mt-2 text-xl sm:text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {iqWinRatePct != null ? `${iqWinRatePct}%` : '—'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500">
                        {iqWins}W / {iqLosses}L settled
                      </p>
                    </div>

                    <div className={`${CARD_SURFACE} p-4`}>
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>Connector Status</span>
                        <Cable className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <p
                        className={`mt-2 text-xl sm:text-2xl font-semibold ${
                          iqAccountMode === 'UNVERIFIED'
                            ? 'text-red-600 dark:text-red-400'
                            : (iqAccountMode === 'PRACTICE' || iqAccountMode === 'REAL') &&
                                (brokerStatus?.connected || iqAccount?.connected)
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {iqAccountMode === 'UNVERIFIED'
                          ? 'NOT VERIFIED'
                          : (iqAccountMode === 'PRACTICE' || iqAccountMode === 'REAL') &&
                              (brokerStatus?.connected || iqAccount?.connected)
                            ? 'CONNECTED'
                            : 'DISCONNECTED'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-500 truncate">
                        {iqAccountMode === 'UNVERIFIED'
                          ? 'Account Not Verified'
                          : `Mode: ${iqAccountModeLabel}${iqActiveAccountId ? ` · Wallet ••••${iqActiveAccountId.slice(-4)}` : ''}`}
                      </p>
                    </div>
                  </div>

                  {/* IQ Option Connection State Handling */}
                  {!(brokerStatus?.connected || iqAccount?.connected) ||
                  iqAccountMode === 'UNVERIFIED' ||
                  iqAccountMode === 'DISCONNECTED' ? (
                    (() => {
                      const diagSource = iqAccount?.diagnostics || brokerStatus?.diagnostics || null;
                      const formattedDiag = describeIqVerificationDiagnostics(
                        diagSource,
                        iqAccount?.lastError || brokerStatus?.message || null
                      );
                      return (
                        <div className={`${CARD_SURFACE} p-6 text-center space-y-3`}>
                          <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-50 dark:bg-amber-950/40 flex items-center justify-center text-amber-600 dark:text-amber-400">
                            <Cable className="h-6 w-6" />
                          </div>
                          <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                            {iqAccountMode === 'UNVERIFIED'
                              ? `Account Not Verified — Orders Blocked (${formattedDiag.headline})`
                              : `IQ Option is Not Connected — ${formattedDiag.headline}`}
                          </h3>
                          <p className="text-xs text-slate-600 dark:text-slate-400 max-w-lg mx-auto leading-relaxed">
                            {formattedDiag.detail}
                          </p>
                          {(formattedDiag.failureCode || formattedDiag.connectCount !== null) && (
                            <div className="flex flex-wrap items-center justify-center gap-2 text-[11px] font-mono text-amber-800 dark:text-amber-300">
                              {formattedDiag.failureCode && (
                                <span className="rounded bg-amber-100 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800/70 px-2 py-0.5">
                                  reason: {formattedDiag.failureCode}
                                </span>
                              )}
                              {formattedDiag.connectCount !== null && (
                                <span className="rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-slate-700 dark:text-slate-300">
                                  connectRequests: {formattedDiag.connectCount}
                                </span>
                              )}
                            </div>
                          )}

                          {iqAccount?.id && iqAvailableWallets.length > 0 && (
                            <div className="max-w-xl mx-auto pt-3 text-left space-y-2 border-t border-slate-200/80 dark:border-slate-800">
                              <p className="text-xs font-semibold text-slate-900 dark:text-white">
                                Available IQ Option Wallets — Explicit PRACTICE Selection Required
                              </p>
                              <div className="space-y-2">
                                {iqAvailableWallets.map((w) => {
                                  const isRealWallet = w.mode === 'REAL';
                                  const isSelected = w.isActive && iqAccountMode === 'PRACTICE';
                                  return (
                                    <div
                                      key={`${w.mode}:${w.balanceId}`}
                                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-[#070C17] px-3 py-2 text-xs"
                                    >
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span
                                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                            isRealWallet
                                              ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                                              : 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                                          }`}
                                        >
                                          {w.mode}
                                        </span>
                                        <span className="font-mono text-slate-700 dark:text-slate-300">
                                          Wallet ••••{w.balanceId.slice(-4)}
                                        </span>
                                        <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                                          {typeof w.balance === 'number' && Number.isFinite(w.balance)
                                            ? `${w.balance.toFixed(2)} ${w.currency || 'USD'}`
                                            : w.currency || 'USD'}
                                        </span>
                                      </div>
                                      {isRealWallet ? (
                                        <span className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/35 px-2.5 py-1 text-[11px] font-semibold text-red-700 dark:text-red-300">
                                          Blocked (Real-Money Disabled)
                                        </span>
                                      ) : isSelected ? (
                                        <span className="rounded-lg border border-emerald-300 dark:border-emerald-800/70 bg-emerald-50 dark:bg-emerald-950/35 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                          Selected PRACTICE
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() => {
                                            void handleSelectIqWallet(iqAccount.id, w.balanceId, 'PRACTICE');
                                          }}
                                          className="rounded-lg bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 disabled:opacity-50 px-3 py-1 text-[11px] font-semibold text-white transition-colors"
                                        >
                                          Select PRACTICE Wallet
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          <div className="pt-2">
                            <button
                              type="button"
                              onClick={() => setActiveNav('brokers')}
                              className="min-h-11 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 px-5 py-2 text-xs font-semibold text-white shadow-sm transition-colors"
                            >
                              Configure IQ Option in Broker Connections
                            </button>
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <>
                      {/* IQ Option Live Positions & Execution Controls Grid */}
                      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                        <div className={`lg:col-span-2 ${CARD_SURFACE} p-5 space-y-4`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                                Active IQ Option Positions ({iqPositions.length})
                              </h3>
                              <p className="text-xs text-slate-500 dark:text-slate-400">
                                Direct Session Mode: <strong className="text-slate-900 dark:text-white">{iqAccountModeLabel}</strong> · Explicit PRACTICE wallet verification without Android Companion.
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              <span
                                className={`text-[10px] font-mono px-2 py-1 rounded font-bold border ${
                                  iqAccountMode === 'REAL'
                                    ? 'bg-red-100 dark:bg-red-950/70 text-red-800 dark:text-red-300 border-red-300/40'
                                    : 'bg-blue-100 dark:bg-blue-950/70 text-blue-800 dark:text-blue-300 border-blue-300/40'
                                }`}
                              >
                                {iqAccountMode === 'REAL' ? 'REAL: BLOCKED (SELECT PRACTICE)' : 'VERIFIED MODE: PRACTICE'}
                              </span>
                              {iqAccount?.id && (
                                <button
                                  type="button"
                                  disabled={iqPositionsLoading}
                                  onClick={() => {
                                    setIqPositionsLoading(true);
                                    handleFetchBrokerPositions(iqAccount.id)
                                      .then((res) => {
                                        if (Array.isArray(res?.positions)) setIqPositions(res.positions);
                                      })
                                      .finally(() => setIqPositionsLoading(false));
                                  }}
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                                >
                                  <RefreshCw className={`h-3 w-3 ${iqPositionsLoading ? 'animate-spin' : ''}`} />
                                  Refresh
                                </button>
                              )}
                            </div>
                          </div>

                          {iqPositions.length === 0 ? (
                            <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#070C17] border border-slate-200/80 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400 space-y-2">
                              <p>
                                {iqPositionsLoading
                                  ? 'Synchronizing active IQ Option positions...'
                                  : `No active IQ Option trades open in ${iqAccountMode} mode.`}
                              </p>
                              <p>
                                Select IQ Option as your execution target and open trades from the <strong>Trading Desk</strong>, or let the AI engine route validated signals automatically when armed.
                              </p>
                            </div>
                          ) : (
                            <div className="overflow-x-auto">
                              <table className="w-full text-left text-xs">
                                <thead>
                                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                                    <th className="py-2 pr-3 font-medium">Ticket</th>
                                    <th className="py-2 pr-3 font-medium">Symbol</th>
                                    <th className="py-2 pr-3 font-medium">Side</th>
                                    <th className="py-2 pr-3 font-medium text-right">Stake</th>
                                    <th className="py-2 pr-3 font-medium text-right">P&amp;L</th>
                                    <th className="py-2 font-medium text-right">Action</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
                                  {iqPositions.map((pos) => (
                                    <tr key={pos.ticket}>
                                      <td className="py-2.5 pr-3 font-mono text-slate-600 dark:text-slate-300">#{pos.ticket}</td>
                                      <td className="py-2.5 pr-3 font-semibold text-slate-900 dark:text-white">{pos.symbol}</td>
                                      <td
                                        className={`py-2.5 pr-3 font-semibold ${
                                          pos.side === 'BUY' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                                        }`}
                                      >
                                        {pos.side === 'BUY' ? 'CALL' : 'PUT'}
                                      </td>
                                      <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-slate-900 dark:text-white">
                                        ${pos.volume.toFixed(2)}
                                      </td>
                                      <td
                                        className={`py-2.5 pr-3 text-right font-mono tabular-nums font-semibold ${
                                          (pos.profit ?? 0) >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                                        }`}
                                      >
                                        {pos.profit != null ? `${pos.profit >= 0 ? '+' : ''}$${pos.profit.toFixed(2)}` : 'Open'}
                                      </td>
                                      <td className="py-2.5 text-right">
                                        {iqAccount?.id && pos.canClose !== false && (
                                          <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => handleCloseBrokerPosition(iqAccount.id, pos.ticket)}
                                            className="rounded-lg border border-red-300 dark:border-red-800/70 bg-red-50 dark:bg-red-950/40 px-2.5 py-1 text-[11px] font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/50 disabled:opacity-50"
                                          >
                                            Close Trade
                                          </button>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>

                        {/* IQ Option Controls */}
                        <div className={`${CARD_SURFACE} p-5 flex flex-col justify-between`}>
                          <div>
                            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">IQ Option Controls</h3>
                            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                              Explicit PRACTICE wallet selection required. REAL-money trading stays blocked unconditionally.
                            </p>
                            {iqAccount?.id && iqAvailableWallets.length > 0 && (
                              <div className="mt-3 space-y-1.5">
                                {iqAvailableWallets.map((w) => (
                                  <div
                                    key={`ctrl:${w.mode}:${w.balanceId}`}
                                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#070C17] px-2.5 py-1.5 text-[11px]"
                                  >
                                    <span className="font-mono text-slate-700 dark:text-slate-300">
                                      {w.mode} · ••••{w.balanceId.slice(-4)} (
                                      {typeof w.balance === 'number' && Number.isFinite(w.balance)
                                        ? `${w.balance.toFixed(2)} ${w.currency || 'USD'}`
                                        : w.currency || 'USD'}
                                      )
                                    </span>
                                    {w.mode === 'REAL' ? (
                                      <span className="text-[10px] font-semibold text-red-600 dark:text-red-400">
                                        Blocked
                                      </span>
                                    ) : w.isActive && iqAccountMode === 'PRACTICE' ? (
                                      <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                                        Selected
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void handleSelectIqWallet(iqAccount.id, w.balanceId, 'PRACTICE')}
                                        className="rounded bg-blue-600 hover:bg-blue-500 px-2 py-0.5 text-[10px] font-semibold text-white disabled:opacity-50"
                                      >
                                        Select
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                          <div className="space-y-2.5 mt-4">
                            {iqAccount?.id && iqAccountMode === 'PRACTICE' && activeBrokerAccountId !== iqAccount.id && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleSelectActiveBrokerAccount(iqAccount.id)}
                                className="w-full min-h-11 rounded-xl bg-emerald-600 hover:bg-emerald-500 py-2.5 px-4 text-xs font-semibold text-white transition-colors"
                              >
                                Set IQ Option (PRACTICE) as Execution Target
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setActiveNav('paper-trading')}
                              className="w-full min-h-11 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 py-2.5 px-4 text-xs font-semibold text-white transition-colors"
                            >
                              Open Trading Desk
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleReconcileBrokerOrders(iqAccount?.id)}
                              className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 py-2.5 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                            >
                              Sync Trades &amp; Balance
                            </button>
                            <button
                              type="button"
                              onClick={() => setActiveNav('brokers')}
                              className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#070C17] hover:bg-slate-50 dark:hover:bg-slate-800 py-2.5 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
                            >
                              Open Broker Connections Workspace
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* IQ Option Order History */}
                      <div className={`${CARD_SURFACE} p-5`}>
                        <div className="flex items-center justify-between mb-3">
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                            IQ Option Order History ({iqOrders.length})
                          </h3>
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            Strictly IQ Option records
                          </span>
                        </div>
                        {iqOrders.length === 0 ? (
                          <p className="text-xs text-slate-500 dark:text-slate-400 py-4">
                            No IQ Option orders recorded yet. Synchronized broker trades will appear here.
                          </p>
                        ) : (
                          <div className="divide-y divide-slate-200/80 dark:divide-slate-800">
                            {iqOrders.slice(0, 10).map((ord: BrokerOrderRecord) => (
                              <div key={ord.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                                <div className="space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-2.5">
                                    <span
                                      className={`font-semibold ${
                                        ord.direction === 'CALL'
                                          ? 'text-emerald-600 dark:text-emerald-400'
                                          : 'text-red-600 dark:text-red-400'
                                      }`}
                                    >
                                      {ord.direction}
                                    </span>
                                    <span className="font-semibold text-slate-900 dark:text-white">{ord.symbol}</span>
                                    <span
                                      className={`font-mono ${
                                        ord.status === 'PENDING_RECONCILIATION'
                                          ? 'text-amber-600 dark:text-amber-400 font-semibold'
                                          : ord.status === 'REJECTED' || ord.status === 'CANCELLED'
                                            ? 'text-red-600 dark:text-red-400 font-semibold'
                                            : ord.status === 'FILLED' || ord.status === 'CLOSED'
                                              ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                              : 'text-slate-500 dark:text-slate-400'
                                      }`}
                                    >
                                      ${ord.amount} · {ord.status === 'PENDING_RECONCILIATION' ? 'PENDING RECONCILIATION' : ord.status}
                                    </span>
                                    {ord.brokerOrderId ? (
                                      <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">
                                        #{ord.brokerOrderId}
                                      </span>
                                    ) : null}
                                  </div>
                                  {ord.note && (ord.status === 'PENDING_RECONCILIATION' || ord.status === 'REJECTED' || ord.status === 'CANCELLED' || ord.reconciledAt) ? (
                                    <p className="text-[11px] text-slate-500 dark:text-slate-400">{ord.note}</p>
                                  ) : null}
                                </div>
                                <div className="font-mono tabular-nums text-slate-600 dark:text-slate-300 flex items-center gap-3">
                                  {ord.realizedPnl != null && (
                                    <span className={ord.realizedPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400 font-bold' : 'text-red-600 dark:text-red-400 font-bold'}>
                                      {ord.realizedPnl >= 0 ? '+' : ''}${ord.realizedPnl.toFixed(2)}
                                    </span>
                                  )}
                                  <span>{new Date(ord.createdAt).toLocaleTimeString()}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {/* AI SCANNER */}
          {activeNav === 'scanner' && (
            <MarketScannerView
              assets={assets}
              rows={scannerRows}
              timeframe={selectedTimeframe}
              scanning={scanning}
              scanProgress={scanProgress}
              onTimeframeChange={setSelectedTimeframe}
              onRunScan={handleProgressiveScan}
              onSelectAsset={(sym) => {
                setSelectedSymbol(sym);
                setActiveNav('live-markets');
              }}
            />
          )}

          {/* LIVE MARKETS TERMINAL */}
          {activeNav === 'live-markets' && (() => {
            const brokerSummaries = unifiedCatalogue?.brokers || [];
            const rawBrokerInstruments: UnifiedMarketInstrument[] = unifiedCatalogue?.instruments || [];
            const executableAccounts = brokerAccounts.filter((a) =>
              Boolean(
                a?.connected &&
                  (a.environment === 'real'
                    ? a?.capabilities?.liveOrderPlacementSupported
                    : a?.capabilities?.demoOrderPlacementSupported)
              )
            );
            const selectedRouteAccount = marketRouteAccountId
              ? brokerAccounts.find((a) => a.id === marketRouteAccountId) || null
              : null;

            const searchClean = marketSearchQuery.trim().toLowerCase();
            const showReferenceCatalogue = marketBrokerFilter === 'reference';

            const relevantSummaries =
              marketBrokerFilter === 'iq_option' || marketBrokerFilter === 'mt5'
                ? brokerSummaries.filter((b) => b.brokerId === marketBrokerFilter)
                : brokerSummaries;
            const tabBrokerInstruments = rawBrokerInstruments.filter((inst) => {
              if (marketBrokerFilter === 'iq_option' || marketBrokerFilter === 'mt5') {
                return inst.brokerId === marketBrokerFilter;
              }
              return true;
            });
            const relevantBrokerErrors = relevantSummaries.filter(
              (b) => b.source === 'CATALOGUE_ERROR' || (b.connected && Boolean(b.error))
            );
            const combinedCatalogueError = [
              catalogueError,
              ...relevantBrokerErrors.map((b) => `${b.brokerName}: ${b.error || 'Market catalogue unavailable.'}`),
            ]
              .filter(Boolean)
              .join(' · ');
            const hasConnectedBrokerInFilter =
              relevantSummaries.some((b) => b.connected) ||
              brokerAccounts.some(
                (a) => a?.connected && (marketBrokerFilter === 'all' || a.brokerId === marketBrokerFilter)
              );

            const filteredBrokerInstruments = tabBrokerInstruments.filter((inst) => {
              if (marketCategoryFilter !== 'ALL' && inst.assetClass !== marketCategoryFilter) {
                return false;
              }
              if (marketStatusFilter === 'open' && !inst.open) return false;
              if (marketStatusFilter === 'closed' && inst.open) return false;
              if (searchClean) {
                const hay = `${inst.symbol} ${inst.name} ${inst.category} ${inst.categories.join(' ')} ${inst.brokerName}`.toLowerCase();
                if (!hay.includes(searchClean)) return false;
              }
              return true;
            });

            const filteredReferenceAssets = (assets.length > 0 ? assets : [selectedAssetMeta]).filter((a) => {
              if (marketCategoryFilter !== 'ALL' && a.instrumentType !== marketCategoryFilter) return false;
              if (searchClean) {
                const hay = `${a.symbol} ${a.name} ${a.category} ${a.instrumentType}`.toLowerCase();
                if (!hay.includes(searchClean)) return false;
              }
              return true;
            });

            // Smart Order Validation availability for currently chosen route account & selectedSymbol
            const cleanSelectedSym = selectedSymbol.trim().toUpperCase();
            const matchingRouteInstrument = selectedRouteAccount
              ? rawBrokerInstruments.find(
                  (i) => i.brokerId === selectedRouteAccount.brokerId && i.symbol === cleanSelectedSym
                ) || null
              : null;
            const routeBrokerSummary = selectedRouteAccount
              ? brokerSummaries.find((b) => b.brokerId === selectedRouteAccount.brokerId) || null
              : null;

            let routeAvailabilityReason: string | null = null;
            if (selectedRouteAccount) {
              if (!selectedRouteAccount.connected) {
                routeAvailabilityReason = `${selectedRouteAccount.label} is not connected. Connect the broker session first.`;
              } else if (selectedRouteAccount.brokerId === 'iq_option' && (selectedRouteAccount.accountType || '').toUpperCase() === 'REAL') {
                routeAvailabilityReason = 'Real-money IQ Option execution is disabled unconditionally. Switch to a verified PRACTICE wallet.';
              } else if (matchingRouteInstrument && !matchingRouteInstrument.open) {
                routeAvailabilityReason = `Unavailable for order: ${cleanSelectedSym} is currently ${matchingRouteInstrument.status} on ${selectedRouteAccount.brokerName} (${matchingRouteInstrument.categories.join(', ')}).`;
              } else if (
                routeBrokerSummary &&
                routeBrokerSummary.connected &&
                routeBrokerSummary.count > 0 &&
                !matchingRouteInstrument
              ) {
                routeAvailabilityReason = `Unavailable for order: ${cleanSelectedSym} is not listed in ${selectedRouteAccount.brokerName}'s live market catalogue.`;
              }
            }
            const routeOrderBlockedByAvailability = Boolean(selectedRouteAccount && routeAvailabilityReason);

            return (
            <div className="space-y-6">
              {/* Top Controls */}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    value={selectedSymbol}
                    onChange={(e) => setSelectedSymbol(e.target.value)}
                    className={`${SELECT_CLASS} sm:w-auto font-semibold`}
                  >
                    {groupedAssets.FOREX.length > 0 && (
                      <optgroup label="Forex Reference Feed">
                        {groupedAssets.FOREX.map((a) => (
                          <option key={a.symbol} value={a.symbol}>
                            {a.symbol} — {a.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {groupedAssets.CRYPTO.length > 0 && (
                      <optgroup label="Cryptocurrencies Reference">
                        {groupedAssets.CRYPTO.map((a) => (
                          <option key={a.symbol} value={a.symbol}>
                            {a.symbol} — {a.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {groupedAssets.COMMODITY.length > 0 && (
                      <optgroup label="Commodities Reference">
                        {groupedAssets.COMMODITY.map((a) => (
                          <option key={a.symbol} value={a.symbol}>
                            {a.symbol} — {a.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {groupedAssets.STOCKS.length > 0 && (
                      <optgroup label="Stocks Reference Feed">
                        {groupedAssets.STOCKS.map((a) => (
                          <option key={a.symbol} value={a.symbol}>
                            {a.symbol} — {a.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {groupedAssets.CFD.length > 0 && (
                      <optgroup label="Indices & CFDs Reference">
                        {groupedAssets.CFD.map((a) => (
                          <option key={a.symbol} value={a.symbol}>
                            {a.symbol} — {a.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {rawBrokerInstruments.some((i) => i.symbol === selectedSymbol) &&
                      !assets.some((a) => a.symbol === selectedSymbol) && (
                        <option value={selectedSymbol}>{selectedSymbol} — Broker Symbol</option>
                      )}
                  </select>

                  <div className="flex flex-wrap rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-[#070C17] p-1">
                    {(['1m', '5m', '15m', '30m', '1h', '4h'] as Timeframe[]).map((tf) => (
                      <button
                        key={tf}
                        type="button"
                        onClick={() => setSelectedTimeframe(tf)}
                        className={`min-h-9 px-2.5 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap transition-all ${
                          selectedTimeframe === tf
                            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm border border-slate-200/80 dark:border-slate-700'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white border border-transparent'
                        }`}
                      >
                        {tf}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={candleLoading || catalogueLoading}
                    onClick={() => {
                      void loadMarketsCatalogue();
                      setStreamRestartNonce((n) => n + 1);
                    }}
                    className="min-h-11 inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0C1322] hover:bg-slate-50 dark:hover:bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap transition-colors"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${candleLoading || catalogueLoading ? 'animate-spin' : ''}`} /> Refresh Markets
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleRunAnalysis}
                    className="min-h-11 inline-flex items-center gap-2 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shadow-sm shadow-blue-600/20 transition-colors"
                  >
                    <Play className="h-3.5 w-3.5" /> {busy ? 'Analysing...' : 'Run Quantitative Analysis'}
                  </button>
                </div>
              </div>

              {/* Unified Multi-Broker Market Catalogue Browser */}
              <div className={`${CARD_SURFACE} p-4 sm:p-5 space-y-4`}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Unified Broker Markets Catalogue
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Live instruments retrieved from connected IQ Option and MetaTrader 5 accounts with real market availability.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    {brokerSummaries.map((b) => {
                      const isCatError = b.source === 'CATALOGUE_ERROR' || (b.connected && Boolean(b.error));
                      return (
                        <span
                          key={b.brokerId}
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-medium ${
                            isCatError
                              ? 'border-red-500/35 bg-red-500/10 text-red-700 dark:text-red-300'
                              : b.connected
                                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                : 'border-slate-300 dark:border-slate-700 bg-slate-100/70 dark:bg-slate-900/60 text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              isCatError ? 'bg-red-500' : b.connected ? 'bg-emerald-500' : 'bg-slate-400'
                            }`}
                          />
                          {b.brokerName}:{' '}
                          {isCatError
                            ? 'Catalogue Error'
                            : b.connected
                              ? `${b.openCount} open / ${b.count} total`
                              : 'Disconnected'}
                        </span>
                      );
                    })}
                  </div>
                </div>

                {/* Broker Tabs + Search + Status Filter */}
                <div className="flex flex-col lg:flex-row lg:items-center gap-3">
                  <div className="flex flex-wrap rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-[#070C17] p-1 gap-1">
                    {[
                      { id: 'all' as const, label: `All Connected (${rawBrokerInstruments.length})` },
                      {
                        id: 'iq_option' as const,
                        label: `IQ Option (${rawBrokerInstruments.filter((i) => i.brokerId === 'iq_option').length})`,
                      },
                      {
                        id: 'mt5' as const,
                        label: `MetaTrader 5 (${rawBrokerInstruments.filter((i) => i.brokerId === 'mt5').length})`,
                      },
                      { id: 'reference' as const, label: `Chart Feed (${assets.length})` },
                    ].map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setMarketBrokerFilter(tab.id)}
                        className={`min-h-8 px-3 py-1 text-xs font-medium rounded-lg whitespace-nowrap transition-all ${
                          marketBrokerFilter === tab.id
                            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm border border-slate-200/80 dark:border-slate-700'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white border border-transparent'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <div className="relative flex-1 min-w-[200px]">
                    <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={marketSearchQuery}
                      onChange={(e) => setMarketSearchQuery(e.target.value)}
                      placeholder="Search symbol, category, or broker (e.g. EURUSD, US30, BTC)..."
                      className={`${INPUT_CLASS} pl-8 py-2 text-xs`}
                    />
                  </div>

                  <div className="flex items-center gap-1.5">
                    {(['all', 'open', 'closed'] as const).map((st) => (
                      <button
                        key={st}
                        type="button"
                        onClick={() => setMarketStatusFilter(st)}
                        className={`min-h-8 rounded-lg border px-2.5 py-1 text-[11px] font-medium capitalize transition-colors ${
                          marketStatusFilter === st
                            ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-indigo-300'
                            : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        {st === 'all' ? 'All Status' : st === 'open' ? 'Open Only' : 'Closed'}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Asset Class Category Tabs */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {(['ALL', 'FOREX', 'CRYPTO', 'COMMODITY', 'CFD', 'STOCKS', 'BINARY'] as const).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setMarketCategoryFilter(cat)}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        marketCategoryFilter === cat
                          ? 'border-slate-900 dark:border-indigo-400 bg-slate-900 dark:bg-indigo-500/20 text-white dark:text-indigo-200'
                          : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-700'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>

                {combinedCatalogueError && (tabBrokerInstruments.length > 0 || showReferenceCatalogue) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                    <span>{combinedCatalogueError}</span>
                    <button
                      type="button"
                      onClick={() => void loadMarketsCatalogue()}
                      className="rounded-lg border border-red-300 dark:border-red-800 px-2.5 py-1 text-[11px] font-medium hover:bg-red-100/70 dark:hover:bg-red-900/40"
                    >
                      Retry Catalogue
                    </button>
                  </div>
                )}

                {/* Broker Instrument Grid */}
                {showReferenceCatalogue ? (
                  <div className="space-y-2">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Public Chart Reference Feed — external market-data symbols only (not broker-supported execution instruments).
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2 max-h-56 overflow-y-auto pr-1">
                      {filteredReferenceAssets.map((a) => {
                        const isSelected = a.symbol === selectedSymbol;
                        return (
                          <button
                            key={a.symbol}
                            type="button"
                            onClick={() => setSelectedSymbol(a.symbol)}
                            className={`text-left rounded-xl border p-2.5 transition-all ${
                              isSelected
                                ? 'border-blue-500 dark:border-indigo-400 bg-blue-50/70 dark:bg-indigo-950/35'
                                : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#070C17] hover:border-slate-300 dark:hover:border-slate-700'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-mono text-xs font-semibold text-slate-900 dark:text-white truncate">
                                {a.symbol}
                              </span>
                              <span className="text-[10px] font-medium text-slate-500">FEED</span>
                            </div>
                            <p className="mt-0.5 text-[10px] text-slate-500 truncate">{a.instrumentType}</p>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : catalogueLoading && tabBrokerInstruments.length === 0 ? (
                  <div className="flex items-center gap-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#070C17] p-4 text-xs text-slate-600 dark:text-slate-300">
                    <RefreshCw className="h-4 w-4 animate-spin text-blue-600 dark:text-indigo-400 shrink-0" />
                    <div>
                      <p className="font-medium text-slate-900 dark:text-white">Loading broker market catalogue...</p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Retrieving live supported instruments from connected broker accounts.
                      </p>
                    </div>
                  </div>
                ) : combinedCatalogueError && tabBrokerInstruments.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 p-4 text-xs text-red-700 dark:text-red-300">
                    <div className="space-y-0.5">
                      <p className="font-semibold">Unable to load broker market catalogue</p>
                      <p className="text-[11px]">{combinedCatalogueError}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadMarketsCatalogue()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-800 bg-white/80 dark:bg-red-950/50 px-3 py-1.5 text-[11px] font-medium hover:bg-red-100/70 dark:hover:bg-red-900/50"
                    >
                      <RefreshCw className="h-3.5 w-3.5" /> Retry Catalogue
                    </button>
                  </div>
                ) : !hasConnectedBrokerInFilter && tabBrokerInstruments.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#070C17] p-4 text-xs text-slate-600 dark:text-slate-300">
                    <div className="space-y-0.5">
                      <p className="font-medium text-slate-900 dark:text-white">
                        {marketBrokerFilter === 'iq_option'
                          ? 'IQ Option is not connected'
                          : marketBrokerFilter === 'mt5'
                            ? 'MetaTrader 5 is not connected'
                            : 'No broker account is connected'}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Connect IQ Option or MetaTrader 5 in Brokers to load genuine broker-supported symbols, or switch to the Chart Feed tab for public reference charts.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setActiveNav('brokers')}
                        className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Open Brokers
                      </button>
                      <button
                        type="button"
                        onClick={() => setMarketBrokerFilter('reference')}
                        className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Chart Feed
                      </button>
                    </div>
                  </div>
                ) : tabBrokerInstruments.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-950/20 p-4 text-xs text-amber-800 dark:text-amber-300">
                    <div className="space-y-0.5">
                      <p className="font-medium">Broker returned an empty market catalogue</p>
                      <p className="text-[11px]">
                        Connected broker responded with 0 instruments. Try refreshing the catalogue.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadMarketsCatalogue()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-800 px-3 py-1.5 text-[11px] font-medium hover:bg-amber-100/70 dark:hover:bg-amber-900/40"
                    >
                      <RefreshCw className="h-3.5 w-3.5" /> Refresh Catalogue
                    </button>
                  </div>
                ) : filteredBrokerInstruments.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#070C17] p-4 text-xs text-slate-500 dark:text-slate-400">
                    <span>No instruments match the current broker, category, status, and search filters.</span>
                    <button
                      type="button"
                      onClick={() => {
                        setMarketCategoryFilter('ALL');
                        setMarketStatusFilter('all');
                        setMarketSearchQuery('');
                      }}
                      className="rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      Reset Filters
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2 max-h-64 overflow-y-auto pr-1">
                    {filteredBrokerInstruments.map((inst) => {
                      const isSelected =
                        inst.symbol === selectedSymbol &&
                        (!activeChartBrokerAccountId || inst.accountId === activeChartBrokerAccountId);
                      const statusBadgeClass = inst.open
                        ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border-emerald-500/30'
                        : inst.status === 'SUSPENDED' || inst.status === 'UNAVAILABLE'
                          ? 'text-red-700 dark:text-red-300 bg-red-500/10 border-red-500/30'
                          : 'text-amber-700 dark:text-amber-300 bg-amber-500/10 border-amber-500/30';
                      return (
                        <button
                          key={inst.id}
                          type="button"
                          onClick={() => {
                            setSelectedSymbol(inst.symbol);
                            if (inst.accountId) {
                              setMarketRouteAccountId(inst.accountId);
                            }
                          }}
                          className={`text-left rounded-xl border p-2.5 transition-all ${
                            isSelected
                              ? 'border-blue-500 dark:border-indigo-400 bg-blue-50/70 dark:bg-indigo-950/35'
                              : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#070C17] hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-xs font-semibold text-slate-900 dark:text-white truncate">
                              {inst.symbol}
                            </span>
                            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap ${statusBadgeClass}`}>
                              {inst.status}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-slate-500 dark:text-slate-400">
                            <span className="truncate">
                              {inst.brokerName} · {inst.assetClass}
                            </span>
                            <span className="font-mono truncate">{inst.categories.slice(0, 2).join('/')}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
                <div className="xl:col-span-2 space-y-6">
                  <div className={`${CARD_SURFACE} p-5`}>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                            {selectedAssetMeta.name} · {selectedAssetMeta.instrumentType}
                          </h2>
                          {/* MARKET TRADING STATUS BADGE */}
                          {(() => {
                            const mStatus = candleFeed?.marketStatus || 'LIVE';
                            const isClosed = mStatus === 'MARKET_CLOSED' || mStatus === 'CLOSED' || mStatus === 'UNAVAILABLE';
                            const mLabel = isClosed ? 'MARKET: CLOSED' : mStatus === 'DELAYED' ? 'MARKET: DELAYED' : 'MARKET: OPEN';
                            const mBadgeCls = isClosed
                              ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                              : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
                            return (
                              <span
                                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[10px] font-semibold tracking-wide ${mBadgeCls}`}
                              >
                                {mLabel}
                              </span>
                            );
                          })()}

                          {/* FEED CONNECTION STATUS BADGE */}
                          {(() => {
                            const sStatus = candleFeed?.streamStatus || (candleFeed ? 'LIVE' : 'DISCONNECTED');
                            const feedLabel = sStatus === 'LIVE' ? 'FEED: LIVE' : sStatus === 'DELAYED' ? 'FEED: DELAYED' : 'FEED: DISCONNECTED';
                            const feedBadgeCls =
                              sStatus === 'LIVE'
                                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                : sStatus === 'DELAYED'
                                  ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                  : 'border-red-500/35 bg-red-500/10 text-red-700 dark:text-red-300';
                            const dotCls =
                              sStatus === 'LIVE'
                                ? 'bg-emerald-500 animate-pulse'
                                : sStatus === 'DELAYED'
                                  ? 'bg-amber-500'
                                  : 'bg-red-500';
                            return (
                              <span
                                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[10px] font-semibold tracking-wide ${feedBadgeCls}`}
                              >
                                <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                                {feedLabel}
                              </span>
                            );
                          })()}
                        </div>
                        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                          Provider:{' '}
                          <strong className="font-medium text-slate-700 dark:text-slate-200">
                            {candleFeed?.provider || 'Connecting...'}
                          </strong>{' '}
                          · Last Update:{' '}
                          <span className="font-mono tabular-nums">
                            {candleFeed?.lastUpdateAt || candleFeed?.fetchedAt
                              ? new Date(candleFeed.lastUpdateAt || candleFeed.fetchedAt).toLocaleTimeString()
                              : '—'}
                          </span>
                        </p>
                        <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                          {activeChartBrokerAccountId || candleFeed?.feedSourceKind === 'BROKER_FEED'
                            ? 'Broker Market Feed — order execution availability is verified separately by the selected broker.'
                            : 'External Market-Data Feed Only — live quotes from external feeds do not imply IQ Option or MT5 tradability.'}
                        </p>
                      </div>
                      <div className="text-right font-mono tabular-nums">
                        <div className="text-xl font-semibold text-slate-900 dark:text-white">
                          {candleFeed?.currentPrice != null
                            ? candleFeed.currentPrice.toFixed(selectedAssetMeta.decimals)
                            : '—'}
                        </div>
                        {candleFeed?.priceChangePct != null && (
                          <div
                            className={`text-xs ${
                              candleFeed.priceChangePct >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {candleFeed.priceChangePct >= 0 ? '+' : ''}
                            {candleFeed.priceChangePct.toFixed(3)}% window
                          </div>
                        )}
                      </div>
                    </div>

                    <CandlestickChart
                      symbol={selectedSymbol}
                      timeframe={selectedTimeframe}
                      candles={candleFeed?.candles || []}
                      overlays={candleFeed?.overlays}
                      indicators={
                        currentAnalysis?.symbol === selectedSymbol && currentAnalysis?.timeframe === selectedTimeframe
                          ? currentAnalysis.indicators
                          : null
                      }
                      srLevels={candleFeed?.srLevels ?? null}
                      streamStatus={candleFeed?.streamStatus}
                      decimals={selectedAssetMeta.decimals}
                      loading={candleLoading}
                      error={candleError}
                    />
                  </div>

                  {/* Quantitative Breakdown */}
                  {(() => {
                    const activeAnalysis =
                      currentAnalysis &&
                      currentAnalysis.symbol === selectedSymbol &&
                      currentAnalysis.timeframe === selectedTimeframe
                        ? currentAnalysis
                        : signals.find((s) => s.symbol === selectedSymbol && s.timeframe === selectedTimeframe) ??
                          signals.find((s) => s.symbol === selectedSymbol) ??
                          null;
                    const displayedActionable =
                      activeAnalysis != null
                        ? activeAnalysis.actionableConfidence ?? activeAnalysis.confidenceScore ?? activeAnalysis.score ?? 0
                        : null;
                    const displayedRaw =
                      activeAnalysis != null
                        ? activeAnalysis.rawDirectionalConfidence ??
                          Math.max(
                            activeAnalysis.bullishScore || 0,
                            activeAnalysis.bearishScore || 0,
                            activeAnalysis.confidenceScore || 0,
                            activeAnalysis.score || 0
                          )
                        : null;

                    return (
                      <div className={`${CARD_SURFACE} p-5 space-y-4`}>
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <p className="text-xs text-slate-500 dark:text-slate-400">Quantitative Decision & Confidence Breakdown</p>
                            <div className="mt-1 flex items-center gap-3">
                              <span
                                className={`text-2xl font-bold ${
                                  activeAnalysis?.direction === 'CALL'
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : activeAnalysis?.direction === 'PUT'
                                      ? 'text-red-600 dark:text-red-400'
                                      : 'text-amber-600 dark:text-amber-400'
                                }`}
                              >
                                {activeAnalysis?.direction || 'WAIT'}
                              </span>
                              <div className="text-xs font-mono tabular-nums space-y-0.5">
                                <div>
                                  <span className="text-slate-500">Actionable Conf:</span>{' '}
                                  <strong className="text-slate-900 dark:text-white">
                                    {displayedActionable != null ? `${displayedActionable}/100` : '—/100'}
                                  </strong>
                                </div>
                                <div>
                                  <span className="text-slate-500">Raw Directional:</span>{' '}
                                  <span className="text-slate-600 dark:text-slate-400">
                                    {displayedRaw != null ? `${displayedRaw}/100` : '—/100'}
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>
                          <div className="text-right text-xs text-slate-500 dark:text-slate-400 space-y-0.5">
                            <div>
                              Effective Expiry:{' '}
                              <strong className="font-mono text-slate-900 dark:text-white">
                                {(() => {
                                  const eff = activeAnalysis?.effectiveExpirySeconds ?? activeAnalysis?.suggestedExpirySeconds ?? 180;
                                  return `${Math.round(eff / 60)}m (${eff}s)`;
                                })()}
                              </strong>
                            </div>
                            {activeAnalysis?.expiryAdjusted && activeAnalysis.requestedExpirySeconds != null && (
                              <div className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                                Requested {activeAnalysis.requestedExpirySeconds}s → adjusted to {activeAnalysis.effectiveExpirySeconds}s ({activeAnalysis.timeframe} fit)
                              </div>
                            )}
                            <div>
                              Feed Updated:{' '}
                              <span className="font-mono text-slate-700 dark:text-slate-300">
                                {activeAnalysis?.feedLastUpdateAt ? new Date(activeAnalysis.feedLastUpdateAt).toLocaleTimeString() : '—'}
                              </span>
                            </div>
                            <div>
                              Risk:{' '}
                              <span className="font-semibold text-slate-800 dark:text-slate-200">
                                {activeAnalysis?.riskAssessment?.level || 'MODERATE'}
                              </span>
                            </div>
                          </div>
                        </div>

                        {!activeAnalysis && (
                          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-800 p-3 text-xs text-slate-600 dark:text-slate-300">
                            No quantitative analysis calculated yet for <strong>{selectedSymbol}</strong> ({selectedTimeframe}). Click{' '}
                            <strong>Run Quantitative Analysis</strong> to compute RSI, MACD, EMA, Bollinger, and confidence scores from live OHLCV data.
                          </div>
                        )}

                        {/* Confidence State & Exact Reason banner */}
                        {activeAnalysis && (activeAnalysis.actionableConfidence === 0 || activeAnalysis.isStale || activeAnalysis.zeroConfidenceReason) && (
                          <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 p-3 text-xs text-amber-800 dark:text-amber-300 space-y-1">
                            <div className="flex items-center gap-1.5 font-semibold">
                              <span>
                                {(displayedRaw ?? 0) > 0 && activeAnalysis.actionableConfidence === 0
                                  ? `Actionable Execution Locked to 0 (Raw Directional Confluence: ${displayedRaw}/100 · State: ${activeAnalysis.confidenceState || 'STALE_OR_UNAVAILABLE'})`
                                  : `Confidence Unavailable (State: ${activeAnalysis.confidenceState || 'STALE_OR_UNAVAILABLE'})`}
                              </span>
                            </div>
                            <p className="text-[11px] opacity-90">
                              <strong>Reason:</strong> {activeAnalysis.zeroConfidenceReason || activeAnalysis.reasons?.[0] || 'Market data unavailable or invalid.'}
                            </p>
                            {activeAnalysis.isStale && (
                              <p className="text-[10px] text-red-600 dark:text-red-400 font-medium">
                                Warning: Market feed is delayed or closed. Delayed prices are not represented as live executable prices.
                              </p>
                            )}
                          </div>
                        )}

                        {activeAnalysis?.indicators && (
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 border-t border-slate-200/80 dark:border-slate-800 pt-4 text-xs">
                            <div>
                              <span className="text-slate-500">Trend</span>
                              <p className="mt-0.5 font-medium text-slate-900 dark:text-white">{activeAnalysis.indicators.trend}</p>
                            </div>
                            <div>
                              <span className="text-slate-500">RSI (14)</span>
                              <p className="mt-0.5 font-mono tabular-nums text-slate-900 dark:text-white">{activeAnalysis.indicators.rsi14}</p>
                            </div>
                            <div>
                              <span className="text-slate-500">MACD Hist</span>
                              <p className="mt-0.5 font-mono tabular-nums text-slate-900 dark:text-white">
                                {activeAnalysis.indicators.macdHistogram.toFixed(6)}
                              </p>
                            </div>
                            <div>
                              <span className="text-slate-500">Volatility</span>
                              <p className="mt-0.5 font-medium text-slate-900 dark:text-white">
                                {activeAnalysis.indicators.volatilityRegime} ({activeAnalysis.indicators.atrPct}%)
                              </p>
                            </div>
                            <div>
                              <span className="text-slate-500">EMA 9 / 21 / 50</span>
                              <p className="mt-0.5 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                {activeAnalysis.indicators.ema9.toFixed(4)} / {activeAnalysis.indicators.ema21.toFixed(4)}
                              </p>
                            </div>
                            <div>
                              <span className="text-slate-500">Bollinger %B</span>
                              <p className="mt-0.5 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                {activeAnalysis.indicators.bbPercentB} ({activeAnalysis.indicators.bbBandwidthPct}%)
                              </p>
                            </div>
                            <div>
                              <span className="text-slate-500">Nearest Support</span>
                              <p className="mt-0.5 font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                                {activeAnalysis.indicators.nearestSupport.toFixed(selectedAssetMeta.decimals)}
                              </p>
                            </div>
                            <div>
                              <span className="text-slate-500">Nearest Resistance</span>
                              <p className="mt-0.5 font-mono tabular-nums text-red-600 dark:text-red-400">
                                {activeAnalysis.indicators.nearestResistance.toFixed(selectedAssetMeta.decimals)}
                              </p>
                            </div>
                          </div>
                        )}

                        {activeAnalysis && (
                          <div className="border-t border-slate-200/80 dark:border-slate-800 pt-3 space-y-2">
                            <ul className="space-y-1 text-xs text-slate-700 dark:text-slate-300 list-disc pl-4">
                              {activeAnalysis.reasons.map((r, i) => (
                                <li key={i}>{r}</li>
                              ))}
                            </ul>
                            {activeAnalysis.aiExplanation?.summary && (
                              <div className="rounded-xl border border-indigo-200 dark:border-indigo-500/25 bg-indigo-50/70 dark:bg-indigo-950/30 p-3 text-xs">
                                <p className="font-semibold text-indigo-700 dark:text-indigo-300">Gemini Analyst Commentary</p>
                                <p className="mt-1 text-slate-700 dark:text-slate-300 leading-relaxed">{activeAnalysis.aiExplanation.summary}</p>
                                {activeAnalysis.aiExplanation.riskNote && (
                                  <p className="mt-1 text-slate-500 dark:text-slate-400">{activeAnalysis.aiExplanation.riskNote}</p>
                                )}
                              </div>
                            )}
                            <p className="text-[11px] text-slate-500">{activeAnalysis.warning}</p>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Right Column: Modes & Unified Execution Ticket */}
                <div className="space-y-6">
                  <div className={`${CARD_SURFACE} p-5 space-y-4`}>
                    <div>
                      <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Operating Mode</p>
                      <div className="mt-2 grid grid-cols-3 gap-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-[#070C17] p-1">
                        {(['signals', 'assisted', 'automatic'] as OperatingMode[]).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => handleModeChange(m)}
                            className={`min-h-10 rounded-lg py-2 text-xs font-semibold capitalize whitespace-nowrap transition-all ${
                              mode === m
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm border border-slate-200/80 dark:border-slate-700'
                                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white border border-transparent'
                            }`}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    </div>

                    {mode === 'signals' && (
                      <div className={`${SUBTLE_PANEL} p-3.5 text-xs text-slate-600 dark:text-slate-300 space-y-1.5`}>
                        <p className="font-semibold text-slate-900 dark:text-white">Mode A: Quantitative Signals</p>
                        <p className="leading-relaxed">
                          Evaluates multi-indicator confluence and higher-timeframe alignment to generate CALL, PUT, or WAIT signals.
                        </p>
                      </div>
                    )}

                    {mode === 'assisted' && (
                      <div className={`${SUBTLE_PANEL} p-3.5 text-xs space-y-3`}>
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-900 dark:text-white">Mode B: Assisted Trading</span>
                          <span className="text-slate-500">Approval Required</span>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={handleCreateAssistedProposal}
                          className="w-full min-h-11 rounded-xl bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500 disabled:opacity-50 py-2 px-3 text-xs font-semibold text-white transition-colors"
                        >
                          Generate Assisted Proposal
                        </button>

                        {pendingProposals.map((prop) => (
                          <div key={prop.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0C1322] p-3 space-y-2">
                            <div className="flex items-center justify-between font-medium">
                              <span className={prop.direction === 'CALL' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
                                {prop.direction} {prop.symbol} ({prop.timeframe})
                              </span>
                              <span className="font-mono tabular-nums text-slate-900 dark:text-white">${prop.recommendedAmount}</span>
                            </div>
                            <p className="text-[11px] text-slate-500">Confidence {prop.score}/100 · Entry {prop.entryPrice ?? '—'}</p>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleApproveProposal(prop.id)}
                                className="flex-1 min-h-10 inline-flex items-center justify-center gap-1 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleRejectProposal(prop.id)}
                                className="flex-1 min-h-10 inline-flex items-center justify-center gap-1 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300"
                              >
                                <XCircle className="h-3.5 w-3.5" /> Reject
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {mode === 'automatic' && (
                      <div className={`${SUBTLE_PANEL} p-3.5 text-xs space-y-3`}>
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                            <Bot className="h-4 w-4 text-blue-600 dark:text-indigo-400" /> Mode C: Autonomous Paper
                          </span>
                          <span className={autoArmed ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-amber-600 dark:text-amber-400 font-semibold'}>
                            {autoArmed ? (autoStatus || 'ARMED') : 'PAUSED'}
                          </span>
                        </div>
                        <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                          Continuously scans enabled instruments on the server, opens validated paper trades, and auto-settles expiries.
                        </p>
                        {riskStatus?.autoPausedReason && (
                          <p className="text-red-600 dark:text-red-400">Paused: {riskStatus.autoPausedReason}</p>
                        )}
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmState({ type: 'arm-auto', payload: !autoArmed })}
                            className={`flex-1 min-h-10 rounded-xl py-2 px-3 text-xs font-semibold text-white transition-colors ${
                              autoArmed ? 'bg-amber-600 hover:bg-amber-500' : 'bg-blue-600 hover:bg-blue-500 dark:bg-indigo-600 dark:hover:bg-indigo-500'
                            }`}
                          >
                            {autoArmed ? 'Pause Auto' : 'Arm Auto'}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={handleRunAutoCycleNow}
                            className="flex-1 min-h-10 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0C1322] py-2 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                          >
                            Run Cycle
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Unified Execution Routing & Smart Order Validation Ticket */}
                    <div className="border-t border-slate-200/80 dark:border-slate-800 pt-4 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                          {selectedRouteAccount
                            ? `${selectedRouteAccount.brokerName} Order Ticket`
                            : 'Paper Trade Ticket (Simulation Only)'}
                        </p>
                        <span className="font-mono text-[11px] font-semibold text-slate-900 dark:text-white">
                          {selectedSymbol}
                        </span>
                      </div>

                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">Execution Destination</label>
                        <select
                          value={marketRouteAccountId}
                          onChange={(e) => setMarketRouteAccountId(e.target.value)}
                          className={SELECT_CLASS}
                        >
                          <option value="">NovaTrade Paper Simulator</option>
                          {executableAccounts.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.label} ({a.brokerName} · {a.accountType || a.environment.toUpperCase()})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[11px] text-slate-500 mb-1">
                            Stake (Max ${selectedRouteAccount ? Math.min(100, selectedRouteAccount.riskLimits.maxOrderAmount) : riskStatus?.limits.maxTradeAmount ?? 100})
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={riskStatus?.limits.maxTradeAmount ?? 1000}
                            value={manualStakeDraft}
                            onChange={(e) => setManualStakeDraft(e.target.value)}
                            className={`${INPUT_CLASS} font-mono tabular-nums`}
                          />
                        </div>
                        {selectedRouteAccount?.brokerId === 'iq_option' && (
                          <div>
                            <label className="block text-[11px] text-slate-500 mb-1">Expiry</label>
                            <select
                              value={marketExpiryDraft}
                              onChange={(e) => setMarketExpiryDraft(e.target.value)}
                              className={SELECT_CLASS}
                            >
                              <option value="60">1m (60s)</option>
                              <option value="120">2m (120s)</option>
                              <option value="180">3m (180s)</option>
                              <option value="300">5m (300s)</option>
                              <option value="900">15m (900s)</option>
                            </select>
                          </div>
                        )}
                      </div>

                      {selectedRouteAccount && (
                        <div className="space-y-2">
                          <div
                            className={`rounded-xl border px-3 py-2 text-[11px] ${
                              routeAvailabilityReason
                                ? 'border-red-300 dark:border-red-800/70 bg-red-50/70 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                                : matchingRouteInstrument?.open
                                  ? 'border-emerald-300 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                                  : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {routeAvailabilityReason ? (
                              <span className="font-medium">{routeAvailabilityReason}</span>
                            ) : matchingRouteInstrument?.open ? (
                              <span>
                                <strong>{matchingRouteInstrument.symbol}</strong> is <strong>OPEN</strong> on{' '}
                                {selectedRouteAccount.brokerName} ({matchingRouteInstrument.categories.join(', ')}).
                              </span>
                            ) : (
                              <span>Run pre-flight availability check before sending an order.</span>
                            )}
                          </div>

                          <button
                            type="button"
                            disabled={busy || marketValidating || !manualStakeDraft.trim() || parsedManualStake < 1}
                            onClick={async () => {
                              setMarketValidating(true);
                              try {
                                const ordType: BrokerOrderType =
                                  selectedRouteAccount.brokerId === 'iq_option' ? 'BINARY_FIXED_EXPIRY' : 'MARKET';
                                const check = await handleValidateBrokerOrder(
                                  selectedRouteAccount.id,
                                  selectedSymbol,
                                  'CALL',
                                  parsedManualStake,
                                  ordType,
                                  Number(marketExpiryDraft) || 60
                                );
                                setMarketValidation(check);
                              } catch (err) {
                                setMarketValidation({
                                  valid: false,
                                  compatible: false,
                                  environment: selectedRouteAccount.environment,
                                  symbol: selectedSymbol,
                                  mappedSymbol: null,
                                  direction: 'CALL',
                                  orderType: selectedRouteAccount.brokerId === 'iq_option' ? 'BINARY_FIXED_EXPIRY' : 'MARKET',
                                  amount: parsedManualStake,
                                  normalizedVolume: null,
                                  estimatedMargin: null,
                                  freeMargin: null,
                                  reason: err instanceof Error ? err.message : 'Pre-flight broker validation failed.',
                                  source: 'CLIENT_VALIDATION',
                                });
                              } finally {
                                setMarketValidating(false);
                              }
                            }}
                            className="w-full min-h-9 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0C1322] px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                          >
                            {marketValidating ? 'Checking Broker Availability...' : 'Check Broker Availability & Margin'}
                          </button>

                          {marketValidation && (
                            <div
                              className={`rounded-xl border px-3 py-2 text-[11px] ${
                                marketValidation.valid
                                  ? 'border-emerald-300 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                                  : 'border-red-300 dark:border-red-800/70 bg-red-50/70 dark:bg-red-950/30 text-red-800 dark:text-red-300'
                              }`}
                            >
                              <p className="font-semibold">
                                [{marketValidation.source}] {marketValidation.valid ? 'VALIDATED' : 'REJECTED'}
                              </p>
                              <p>{marketValidation.reason}</p>
                            </div>
                          )}
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={
                            busy ||
                            !manualStakeDraft.trim() ||
                            parsedManualStake < 1 ||
                            routeOrderBlockedByAvailability ||
                            (selectedRouteAccount != null && parsedManualStake > 100) ||
                            (marketValidation != null && !marketValidation.valid)
                          }
                          onClick={() => {
                            if (selectedRouteAccount) {
                              const ordType: BrokerOrderType =
                                selectedRouteAccount.brokerId === 'iq_option' ? 'BINARY_FIXED_EXPIRY' : 'MARKET';
                              void handleExecuteBrokerDemoOrder(
                                selectedRouteAccount.id,
                                selectedSymbol,
                                'CALL',
                                parsedManualStake,
                                ordType,
                                selectedRouteAccount.brokerId === 'iq_option' ? Number(marketExpiryDraft) || 60 : undefined
                              );
                            } else {
                              void handleOpenManualPaperTrade(selectedSymbol, 'CALL', parsedManualStake);
                            }
                          }}
                          className="min-h-11 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 py-2.5 text-xs font-semibold text-white transition-colors"
                        >
                          {selectedRouteAccount ? `Broker BUY (${selectedRouteAccount.brokerId === 'iq_option' ? 'CALL' : 'MT5'})` : 'Paper CALL'}
                        </button>
                        <button
                          type="button"
                          disabled={
                            busy ||
                            !manualStakeDraft.trim() ||
                            parsedManualStake < 1 ||
                            routeOrderBlockedByAvailability ||
                            (selectedRouteAccount != null && parsedManualStake > 100) ||
                            (marketValidation != null && !marketValidation.valid)
                          }
                          onClick={() => {
                            if (selectedRouteAccount) {
                              const ordType: BrokerOrderType =
                                selectedRouteAccount.brokerId === 'iq_option' ? 'BINARY_FIXED_EXPIRY' : 'MARKET';
                              void handleExecuteBrokerDemoOrder(
                                selectedRouteAccount.id,
                                selectedSymbol,
                                'PUT',
                                parsedManualStake,
                                ordType,
                                selectedRouteAccount.brokerId === 'iq_option' ? Number(marketExpiryDraft) || 60 : undefined
                              );
                            } else {
                              void handleOpenManualPaperTrade(selectedSymbol, 'PUT', parsedManualStake);
                            }
                          }}
                          className="min-h-11 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-50 py-2.5 text-xs font-semibold text-white transition-colors"
                        >
                          {selectedRouteAccount ? `Broker SELL (${selectedRouteAccount.brokerId === 'iq_option' ? 'PUT' : 'MT5'})` : 'Paper PUT'}
                        </button>
                      </div>
                      <p className="text-[11px] text-slate-500">
                        IQ Option: {selectedAssetMeta.binaryOptionsOfferedByBroker ? 'Open' : 'Unavailable/Closed'} · MT5:{' '}
                        {selectedAssetMeta.mt5OfferedByBroker ? 'Open' : 'Unavailable/Closed'}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            );
          })()}

          {activeNav === 'signals' && (
            <SignalsView
              signals={signals}
              onSelectSymbol={(sym) => {
                setSelectedSymbol(sym);
                setActiveNav('live-markets');
              }}
            />
          )}

          {activeNav === 'paper-trading' && (
            <PaperTradingDeskView
              analytics={analytics}
              assets={assets}
              trades={activeTrades}
              proposals={proposals}
              mode={mode}
              autoArmed={autoArmed}
              riskStatus={riskStatus}
              selectedSymbol={selectedSymbol}
              selectedTimeframe={selectedTimeframe}
              brokerAccounts={brokerAccounts}
              activeBrokerAccountId={activeBrokerAccountId}
              busy={busy}
              onSelectSymbol={setSelectedSymbol}
              onSelectBrokerTarget={handleSelectActiveBrokerAccount}
              onValidateBrokerOrder={handleValidateBrokerOrder}
              onExecuteBrokerDemoOrder={handleExecuteBrokerDemoOrder}
              onModeChange={handleModeChange}
              onUpdateStartingBalance={handleUpdateStartingBalance}
              onOpenManualTrade={handleOpenManualPaperTrade}
              onCreateAssistedProposal={handleCreateAssistedProposal}
              onApproveProposal={handleApproveProposal}
              onRejectProposal={handleRejectProposal}
              onRequestArmAuto={() => setConfirmState({ type: 'arm-auto', payload: !autoArmed })}
              onRunAutoCycle={handleRunAutoCycleNow}
              onSettle={handleSettleTrade}
              onCancel={handleCancelTrade}
            />
          )}

          {activeNav === 'history' && <TradeHistoryView trades={paperTrades} />}

          {activeNav === 'analytics' && <AnalyticsView analytics={analytics} assets={assets} riskStatus={riskStatus} />}

          {activeNav === 'risk' && (
            <RiskManagementView
              riskStatus={riskStatus}
              busy={busy}
              onSaveRisk={handleSaveRisk}
              onRequestEmergencyStop={(engaged) => setConfirmState({ type: 'emergency-stop', payload: engaged })}
              onRequestResetDaily={() => setConfirmState({ type: 'reset-daily' })}
            />
          )}

          {activeNav === 'novapay' && (
            <NovaPayView
              accounts={brokerAccounts}
              busy={busy}
              onRefresh={refreshPlatformState}
              onConnectAccount={handleConnectBrokerAccount}
              onSyncAccount={handleSyncBrokerAccount}
              onNavigateBrokers={() => setActiveNav('brokers')}
            />
          )}

          {activeNav === 'brokers' && (
            <BrokerConnectionsView
              broker={brokerStatus}
              catalog={brokerCatalog}
              accounts={brokerAccounts}
              activeAccountId={activeBrokerAccountId}
              autoBrokerExecution={autoBrokerExecution}
              emergencyStop={Boolean(riskStatus?.emergencyStop)}
              brokerOrders={brokerOrders}
              assets={assets}
              busy={busy}
              onRefresh={refreshPlatformState}
              onSaveAccount={handleSaveBrokerAccount}
              onDeleteAccount={handleDeleteBrokerAccount}
              onSelectActiveAccount={handleSelectActiveBrokerAccount}
              onToggleAutoBrokerExecution={handleToggleAutoBrokerExecution}
              onConnectAccount={handleConnectBrokerAccount}
              onSelectIqWallet={handleSelectIqWallet}
              onDisconnectAccount={handleDisconnectBrokerAccount}
              onSyncAccount={handleSyncBrokerAccount}
              onUpdateAccountRisk={handleUpdateBrokerAccountRisk}
              onCheckCompatibility={handleCheckBrokerCompatibility}
              onValidateOrder={handleValidateBrokerOrder}
              onFetchQuote={handleFetchBrokerQuote}
              onFetchCandles={handleFetchBrokerCandles}
              onFetchPositions={handleFetchBrokerPositions}
              onClosePosition={handleCloseBrokerPosition}
              onCleanupStaleIqDuplicates={handleCleanupStaleIqDuplicates}
              onFetchAssets={handleFetchBrokerAssets}
              onSyncHistory={handleSyncBrokerHistory}
              onReconcileOrders={handleReconcileBrokerOrders}
              onConnectIq={async () => {
                if (brokerActionInFlightRef.current) {
                  pushToast(
                    'warning',
                    'Connection Already Running',
                    'Another broker connection request is already in progress. Please wait a moment.'
                  );
                  return;
                }
                brokerActionInFlightRef.current = true;
                setBusy(true);
                console.info('[NovaTrade] iq_legacy_connect_request_start', {
                  route: '/api/broker/iq/connect',
                });
                try {
                  const r = await apiRequest<{
                    connected?: boolean;
                    accountType?: string | null;
                    message?: string;
                    error?: string;
                  }>('/api/broker/iq/connect', {
                    method: 'POST',
                    headers: authHeaders,
                    body: JSON.stringify({}),
                  });
                  console.info('[NovaTrade] iq_legacy_connect_request_complete', {
                    connected: Boolean(r?.connected),
                    accountType: r?.accountType ?? null,
                  });
                  if (r?.connected === true) {
                    pushToast(
                      'success',
                      'IQ Option Connected',
                      r.message || `IQ Option session connected (${r.accountType || 'VERIFIED'}).`
                    );
                  } else {
                    pushToast(
                      'error',
                      'IQ Option Not Connected',
                      sanitizeErrorMessage(r?.message || r?.error, 'IQ Option session could not be verified.')
                    );
                  }
                  brokerActionInFlightRef.current = false;
                  await refreshPlatformState(true);
                } catch (err) {
                  const msg = sanitizeErrorMessage(err, 'Unable to connect to IQ Option connector.');
                  console.warn('[NovaTrade] iq_legacy_connect_request_failed', { error: msg });
                  pushToast('error', 'IQ Option Connection Failed', msg);
                  brokerActionInFlightRef.current = false;
                  await refreshPlatformState(true);
                } finally {
                  brokerActionInFlightRef.current = false;
                  setBusy(false);
                }
              }}
              onDisconnectIq={async () => {
                setBusy(true);
                try {
                  const r = await apiRequest<{ message: string }>('/api/broker/iq/disconnect', {
                    method: 'POST',
                    headers: authHeaders,
                    body: JSON.stringify({}),
                  });
                  pushToast('info', 'IQ Option Disconnected', r.message);
                  await refreshPlatformState();
                } finally {
                  setBusy(false);
                }
              }}
              onFetchIqAssets={async () => {
                const res = await apiRequest<{ assets: Array<{ symbol: string; category: string; open: boolean }> }>('/api/broker/iq/assets', {
                  headers: authHeaders,
                });
                return res.assets;
              }}
              onFetchIqHistory={async () => {
                return apiRequest<{ supported: boolean; trades: Array<Record<string, unknown>>; note: string }>('/api/broker/iq/history', {
                  headers: authHeaders,
                });
              }}
              androidDevices={androidDevices}
              androidAnalyses={androidAnalyses}
              androidActions={androidActions}
              onPairAndroidDevice={handlePairAndroidDevice}
              onUpdateAndroidPermissions={handleUpdateAndroidPermissions}
              onRevokeAndroidDevice={handleRevokeAndroidDevice}
              onAnalyzeAndroidScreenshot={handleAnalyzeAndroidScreenshot}
              onApproveAndroidAction={handleApproveAndroidAction}
              onRejectAndroidAction={handleRejectAndroidAction}
            />
          )}

          {activeNav === 'settings' && (
            <SettingsView
              aiSettings={aiSettings}
              assets={assets}
              profile={profile}
              activity={activity}
              themePreference={themePreference}
              systemPrefersDark={systemPrefersDark}
              onChangeTheme={setThemePreference}
              onSaveAiSettings={handleSaveAiSettings}
              onUpdateProfile={(p) => {
                setProfile(p);
                if (!isSupabaseConfigured) {
                  localStorage.setItem(LOCAL_PROFILE_KEY, JSON.stringify(p));
                }
              }}
              onSignOut={handleSignOut}
            />
          )}
        </main>
      </div>

      {/* Mobile Fixed Bottom Navigation Bar (h-16, <= 8% viewport height) */}
      <nav
        aria-label="Mobile primary navigation"
        className="lg:hidden fixed bottom-0 inset-x-0 z-40 h-16 pb-safe border-t border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-[#090F1D]/95 backdrop-blur-xl grid grid-cols-5"
      >
        {[
          { id: 'overview' as NavSection, label: 'Overview', icon: LayoutDashboard },
          { id: 'scanner' as NavSection, label: 'Scanner', icon: Radar },
          { id: 'live-markets' as NavSection, label: 'Markets', icon: CandleIcon },
          { id: 'paper-trading' as NavSection, label: 'Paper', icon: Wallet },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = activeNav === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveNav(tab.id);
                setMobileMoreOpen(false);
              }}
              className={`min-h-11 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                active ? 'text-blue-600 dark:text-indigo-400 font-semibold' : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setMobileMoreOpen((v) => !v)}
          className={`min-h-11 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
            ['signals', 'history', 'analytics', 'risk', 'brokers', 'settings'].includes(activeNav) || mobileMoreOpen
              ? 'text-blue-600 dark:text-indigo-400 font-semibold'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          <MoreHorizontal className="h-4 w-4" />
          <span>More</span>
        </button>
      </nav>

      {/* Mobile More Bottom Sheet */}
      {mobileMoreOpen && (
        <div className="lg:hidden fixed inset-0 z-40 flex items-end pb-16">
          <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm" onClick={() => setMobileMoreOpen(false)} />
          <div className="relative z-10 w-full rounded-t-3xl border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0C1322] p-4 space-y-3 shadow-2xl">
            <div className="w-10 h-1 bg-slate-300 dark:bg-slate-700 rounded-full mx-auto" />
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-semibold text-slate-900 dark:text-white">Terminal Modules</span>
              <button type="button" onClick={() => setMobileMoreOpen(false)} className="text-xs text-slate-500">
                Close
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {NAV_ITEMS.filter((n) => ['signals', 'history', 'analytics', 'risk', 'brokers', 'settings'].includes(n.id)).map((item) => {
                const Icon = item.icon;
                const active = activeNav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveNav(item.id);
                      setMobileMoreOpen(false);
                    }}
                    className={`min-h-11 flex items-center gap-2.5 rounded-xl border px-3 py-2 text-xs font-medium ${
                      active
                        ? 'border-blue-500 bg-blue-500/10 text-blue-600 dark:text-indigo-300'
                        : 'border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="pt-2 border-t border-slate-200/80 dark:border-slate-800">
              <ThemeSwitcher compact value={themePreference} systemPrefersDark={systemPrefersDark} onChange={setThemePreference} />
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification Stack */}
      {toasts.length > 0 && (
        <div className="fixed top-16 right-3 sm:right-6 z-50 w-80 max-w-[90vw] space-y-2 pointer-events-none">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto rounded-xl border p-3.5 shadow-xl backdrop-blur-xl text-xs transition-all ${
                t.kind === 'error'
                  ? 'border-red-300 dark:border-red-800/80 bg-white/95 dark:bg-[#1E1018]/95 text-red-800 dark:text-red-200'
                  : t.kind === 'success'
                    ? 'border-emerald-300 dark:border-emerald-800/80 bg-white/95 dark:bg-[#0D1E1B]/95 text-emerald-900 dark:text-emerald-200'
                    : t.kind === 'warning'
                      ? 'border-amber-300 dark:border-amber-800/80 bg-white/95 dark:bg-[#1E190E]/95 text-amber-900 dark:text-amber-200'
                      : 'border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-[#0C1322]/95 text-slate-800 dark:text-slate-200'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-semibold">{t.title}</p>
                  <p className="mt-0.5 opacity-85 leading-relaxed">{t.message}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setToasts((prev) => prev.filter((item) => item.id !== t.id))}
                  className="opacity-60 hover:opacity-100"
                  aria-label="Dismiss toast"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Confirmation Dialogs */}
      <ConfirmDialog
        open={confirmState.type === 'emergency-stop'}
        title={confirmState.payload ? 'Engage Emergency Stop?' : 'Clear Emergency Stop?'}
        description={
          confirmState.payload
            ? 'Immediately pauses the autonomous paper trading scheduler and blocks all new paper entries until you clear the emergency stop.'
            : 'Restores paper trading eligibility subject to all daily loss, daily trade count, and consecutive loss caps.'
        }
        confirmLabel={confirmState.payload ? 'Engage Emergency Stop' : 'Clear Emergency Stop'}
        tone={confirmState.payload ? 'danger' : 'primary'}
        busy={busy}
        onCancel={() => setConfirmState({ type: null })}
        onConfirm={async () => {
          const val = Boolean(confirmState.payload);
          setConfirmState({ type: null });
          await executeEmergencyStop(val);
        }}
      />

      <ConfirmDialog
        open={confirmState.type === 'reset-daily'}
        title="Reset Daily Risk Counters?"
        description="Resets today's simulated daily loss, daily profit, daily trade count, and consecutive loss streak counters back to zero."
        confirmLabel="Reset Daily Counters"
        tone="warning"
        busy={busy}
        onCancel={() => setConfirmState({ type: null })}
        onConfirm={async () => {
          setConfirmState({ type: null });
          await executeResetDailyRisk();
        }}
      />

      <ConfirmDialog
        open={confirmState.type === 'arm-auto'}
        title={confirmState.payload ? 'Arm Autonomous Paper Mode?' : 'Pause Autonomous Paper Mode?'}
        description={
          confirmState.payload
            ? `Starts the server-side autonomous scheduler scanning ${aiSettings?.enabledAssets.length ?? 6} instruments every ${aiSettings?.scanIntervalSeconds ?? 60}s within your risk limits${activeSidebarBroker?.connected ? ` (auto broker routing: ${sidebarExecutionLabel})` : ' (paper simulation)'}.`
            : 'Pauses autonomous paper trade scanning while keeping open trade expiry monitoring active.'
        }
        confirmLabel={confirmState.payload ? 'Arm Autonomous Mode' : 'Pause Autonomous Mode'}
        tone={confirmState.payload ? 'primary' : 'warning'}
        busy={busy}
        onCancel={() => setConfirmState({ type: null })}
        onConfirm={async () => {
          const val = Boolean(confirmState.payload);
          setConfirmState({ type: null });
          await executeToggleAutoArm(val);
        }}
      />
    </div>
  );
}
