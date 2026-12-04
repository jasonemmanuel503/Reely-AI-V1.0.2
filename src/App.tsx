import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { ADMIN_TAB_LABEL_KEYS, AdminConsoleView } from './components/AdminConsoleView.tsx';
import { AppShell, type AppRoute as ShellRoute } from './components/AppShell.tsx';
import { AuthView } from './components/AuthView.tsx';
import { BillingView } from './components/BillingView.tsx';
import { CreateWizard, type CatalogBundle } from './components/CreateWizard.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { HomeView } from './components/HomeView.tsx';
import { LandingPage } from './components/LandingPage.tsx';
import { LibraryView } from './components/LibraryView.tsx';
import { OnboardingView } from './components/OnboardingView.tsx';
import { OfflineIndicator } from './components/PWAInstallButton.tsx';
import { PipelineProgress } from './components/PipelineProgress.tsx';
import { ReelStudioView } from './components/ReelStudioView.tsx';
import { HelpView, SettingsView } from './components/SettingsAndHelpView.tsx';
import { TalkingAvatarStudioView } from './components/TalkingAvatarStudioView.tsx';
import {
  VideoStudioView,
  type VideoCreateDraftState,
} from './components/VideoStudioView.tsx';
const UgcStudioView = lazy(() =>
  import('./components/UgcStudioView.tsx').then((m) => ({ default: m.UgcStudioView })),
);
import { Toast, type ToastData } from './components/ui/Toast.tsx';
import { ApiError, apiFetch, getAuthToken, setAuthToken } from './lib/api.ts';
import {
  clearLocalDraftSnapshot,
  clearLocalPrompt,
  loadLocalDraftSnapshot,
  reconcileServerDraftsWithLocal,
} from './lib/draftPersistence.ts';
import { t } from './lib/i18n.ts';
import { showForegroundJobNotification } from './lib/notifications.ts';
import {
  parseLocationToRoute,
  syncBrowserUrl,
  type AdminTab,
  type AppRoute as RouterRoute,
} from './lib/router.ts';
import type {
  BillingReturnOutcome,
  CreationDraft,
  CreditBalance,
  FlowSession,
  NotificationsBundle,
  ProjectItem,
  StudioActionPayload,
  UpgradeReason,
  UserProfile,
  WizardStatePayload,
} from './shared/types.ts';

type ScreenMode =
  | 'loading'
  | 'setup_required'
  | 'studio_error'
  | 'landing'
  | 'auth'
  | 'phone_verify'
  | 'onboarding'
  | 'studio';

function toRouterRoute(r: ShellRoute): RouterRoute {
  if (r === 'profile') return 'settings';
  if (r === 'reel') return 'studio';
  return r;
}

function toShellRoute(r: RouterRoute): ShellRoute {
  if (r === 'settings') return 'profile';
  if (r === 'studio') return 'reel';
  return r;
}

export default function App() {
  const initialParsed = parseLocationToRoute();

  const [screen, setScreen] = useState<ScreenMode>('loading');
  const [missingServerEnv, setMissingServerEnv] = useState<string[]>([]);
  const [missingTables, setMissingTables] = useState<string[]>([]);
  const [missingBuckets, setMissingBuckets] = useState<string[]>([]);
  const [studioErrorReason, setStudioErrorReason] = useState<string | null>(null);
  const [studioWarningItems, setStudioWarningItems] = useState<string[]>([]);
  const refreshFailureCountRef = useRef(0);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('signup');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [balance, setBalance] = useState<CreditBalance | null>(null);

  const [catalog, setCatalog] = useState<(CatalogBundle & { whatsappSupportUrl: string }) | null>(
    null
  );
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [drafts, setDrafts] = useState<CreationDraft[]>([]);
  const [draftRetentionDays, setDraftRetentionDays] = useState<number>(90);
  const [notificationsBundle, setNotificationsBundle] = useState<NotificationsBundle | null>(null);

  const [route, setRoute] = useState<ShellRoute>(() => toShellRoute(initialParsed.route));
  const [adminTab, setAdminTab] = useState<AdminTab>(() => initialParsed.adminTab ?? 'overview');
  const [activeProjectId, setActiveProjectId] = useState<string | null>(initialParsed.projectId);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(initialParsed.draftId);
  const [returnToFlowId, setReturnToFlowId] = useState<string | null>(initialParsed.returnTo);
  const defaultTitleRef = useRef<string>(
    typeof document !== 'undefined' ? document.title : 'Reely AI',
  );

  // Wizard restoration state (for drafts & upgrade-return flow)
  const [wizardKey, setWizardKey] = useState(1);
  const [wizardInitialNiche, setWizardInitialNiche] = useState<string | undefined>(undefined);
  const [wizardInitialStep, setWizardInitialStep] = useState<number>(initialParsed.step ?? 1);
  const [wizardInitialState, setWizardInitialState] = useState<Partial<WizardStatePayload> | null>(
    null
  );
  const [wizardReturnBanner, setWizardReturnBanner] = useState<BillingReturnOutcome | null>(null);

  // Studio & AI Video restoration state (for drafts & 402 upgrade-return flow)
  const [pendingStudioAction, setPendingStudioAction] = useState<StudioActionPayload | null>(null);
  const [studioUpgradeBanner, setStudioUpgradeBanner] = useState<BillingReturnOutcome | null>(null);
  const [videoStudioKey, setVideoStudioKey] = useState(1);
  const [videoDraftInitialState, setVideoDraftInitialState] =
    useState<Partial<VideoCreateDraftState> | null>(null);
  const [videoReturnBanner, setVideoReturnBanner] = useState<BillingReturnOutcome | null>(null);
  const [avatarStudioKey, setAvatarStudioKey] = useState(1);
  const [avatarDraftInitialState, setAvatarDraftInitialState] =
    useState<Record<string, unknown> | null>(null);
  const [ugcStudioKey, setUgcStudioKey] = useState(1);
  const [ugcDraftInitialState, setUgcDraftInitialState] =
    useState<Record<string, unknown> | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);

  const userIdRef = useRef<string>(user?.id ?? '');
  userIdRef.current = user?.id ?? '';
  const routeRef = useRef<ShellRoute>(route);
  routeRef.current = route;
  const wizardStepRef = useRef<number>(wizardInitialStep);
  wizardStepRef.current = wizardInitialStep;
  const hydratedUrlDraftRef = useRef<boolean>(false);

  const navigate = useCallback(
    (
      nextRoute: ShellRoute,
      opts?: {
        adminTab?: AdminTab | null;
        projectId?: string | null;
        draftId?: string | null;
        step?: number | null;
        returnTo?: string | null;
        replace?: boolean;
      }
    ) => {
      const nextProj = opts && 'projectId' in opts ? opts.projectId ?? null : activeProjectId;
      const isCreatorRoute =
        nextRoute === 'create' || nextRoute === 'video' || nextRoute === 'avatar' || nextRoute === 'ugc';
      const nextDraft =
        opts && 'draftId' in opts
          ? opts.draftId ?? null
          : isCreatorRoute && nextRoute === route
            ? activeDraftId
            : null;
      const nextReturn = opts && 'returnTo' in opts ? opts.returnTo ?? null : null;
      const nextAdminTab: AdminTab =
        nextRoute === 'admin'
          ? opts?.adminTab ?? (route === 'admin' ? adminTab : 'overview')
          : adminTab;
      setRoute(nextRoute);
      if (nextRoute === 'admin') {
        setAdminTab(nextAdminTab);
      }
      if (opts && 'projectId' in opts) setActiveProjectId(nextProj);
      setActiveDraftId(nextDraft);
      setReturnToFlowId(nextReturn);

      syncBrowserUrl(
        {
          route: toRouterRoute(nextRoute),
          adminTab: nextRoute === 'admin' ? nextAdminTab : null,
          projectId:
            nextRoute === 'reel' || nextRoute === 'progress' || nextRoute === 'ugc'
              ? nextProj
              : null,
          draftId: isCreatorRoute ? nextDraft : null,
          step: nextRoute === 'create' ? opts?.step ?? wizardInitialStep : null,
          returnTo: nextRoute === 'credits' ? nextReturn : null,
        },
        opts?.replace ? 'replace' : 'push'
      );
    },
    [activeDraftId, activeProjectId, adminTab, route, wizardInitialStep]
  );

  // Redirect bare /admin (or invalid /admin/* subpaths) cleanly to /admin/overview on initial mount
  useEffect(() => {
    if (initialParsed.route === 'admin') {
      const targetTab = initialParsed.adminTab ?? 'overview';
      syncBrowserUrl({ route: 'admin', adminTab: targetTab }, 'replace');
    }
  }, []);

  // Keep document.title and <meta name="robots" content="noindex"> synced on admin routes
  useEffect(() => {
    const isOnAdminRoute = screen === 'studio' && route === 'admin';
    if (isOnAdminRoute) {
      document.title = t('admin.tabTitlePattern', {
        tab: t(ADMIN_TAB_LABEL_KEYS[adminTab]),
      });
      let robotsMeta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
      let createdMeta = false;
      const prevContent = robotsMeta?.getAttribute('content') ?? null;
      if (!robotsMeta) {
        robotsMeta = document.createElement('meta');
        robotsMeta.setAttribute('name', 'robots');
        document.head.appendChild(robotsMeta);
        createdMeta = true;
      }
      robotsMeta.setAttribute('content', 'noindex, nofollow');
      return () => {
        document.title = defaultTitleRef.current;
        if (createdMeta) {
          robotsMeta?.remove();
        } else if (prevContent !== null) {
          robotsMeta?.setAttribute('content', prevContent);
        }
      };
    }
    document.title = defaultTitleRef.current;
    return undefined;
  }, [screen, route, adminTab]);

  // Handle browser Back / Forward buttons cleanly
  useEffect(() => {
    const onPopState = () => {
      const parsed = parseLocationToRoute();
      setRoute(toShellRoute(parsed.route));
      if (parsed.route === 'admin') {
        const resolvedTab = parsed.adminTab ?? 'overview';
        setAdminTab(resolvedTab);
        const clean = window.location.pathname.replace(/\/+$/, '') || '/';
        if (clean === '/admin' || clean !== `/admin/${resolvedTab}`) {
          syncBrowserUrl({ route: 'admin', adminTab: resolvedTab }, 'replace');
        }
      }
      setActiveProjectId(parsed.projectId);
      setActiveDraftId(parsed.draftId);
      setReturnToFlowId(parsed.returnTo);
      if (parsed.route === 'create' && parsed.step) {
        setWizardInitialStep(parsed.step);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const formatApiErrorReason = useCallback((err: unknown): string => {
    if (err instanceof ApiError) {
      const msg = t(err.errorKey);
      const suffix = err.code ? ` (${err.code}${err.status ? ` · ${err.status}` : ''})` : err.status ? ` (HTTP ${err.status})` : '';
      return `${msg}${suffix}`;
    }
    if (err instanceof Error && err.message) {
      return `${t('errors.serverUnavailable')} (${err.message})`;
    }
    return t('errors.serverUnavailable');
  }, []);

  const enterSetupRequired = useCallback(
    (info?: { missingEnv?: string[]; missingTables?: string[]; missingBuckets?: string[] }) => {
      setMissingServerEnv(
        info?.missingEnv && info.missingEnv.length > 0
          ? info.missingEnv
          : []
      );
      setMissingTables(info?.missingTables ?? []);
      setMissingBuckets(info?.missingBuckets ?? []);
      setScreen('setup_required');
    },
    []
  );

  const inspectSetupDiagnostics = useCallback(async () => {
    try {
      const res = await fetch('/api/health/deep?diag=1', { credentials: 'include' });
      const data = (await res.json()) as {
        ok?: boolean;
        missingEnv?: string[];
        missingTables?: string[];
        missingBuckets?: string[];
      };
      if (
        (Array.isArray(data.missingEnv) && data.missingEnv.length > 0) ||
        (Array.isArray(data.missingTables) && data.missingTables.length > 0) ||
        (Array.isArray(data.missingBuckets) && data.missingBuckets.length > 0)
      ) {
        return {
          missingEnv: data.missingEnv ?? [],
          missingTables: data.missingTables ?? [],
          missingBuckets: data.missingBuckets ?? [],
        };
      }
    } catch {
      // Ignore secondary diagnostic failure
    }
    return null;
  }, []);

  const isSupabaseMissingError = (err: unknown): err is ApiError =>
    err instanceof ApiError &&
    err.status === 503 &&
    (err.code === 'SUPABASE_NOT_CONFIGURED' || err.data?.code === 'SUPABASE_NOT_CONFIGURED');

  const loadStudioData = useCallback(async (uidOverride?: string) => {
    const [catResult, projResult, draftResult, notifResult] = await Promise.allSettled([
      apiFetch<CatalogBundle & { whatsappSupportUrl: string }>('/api/catalog'),
      apiFetch<ProjectItem[]>('/api/projects'),
      apiFetch<{ drafts: CreationDraft[]; retention_days?: number }>('/api/drafts'),
      apiFetch<NotificationsBundle>('/api/notifications'),
    ]);

    for (const r of [catResult, projResult, draftResult, notifResult]) {
      if (r.status === 'rejected' && isSupabaseMissingError(r.reason)) {
        throw r.reason;
      }
      if (r.status === 'rejected' && r.reason instanceof ApiError && r.reason.status === 401) {
        throw r.reason;
      }
    }

    if (catResult.status === 'rejected') {
      throw catResult.reason;
    }

    const warnings: string[] = [];
    setCatalog(catResult.value);

    if (projResult.status === 'fulfilled') {
      setProjects(projResult.value);
    } else {
      console.warn('[App] projects load degraded:', projResult.reason);
      setProjects([]);
      warnings.push('projects');
    }

    const uid = uidOverride ?? userIdRef.current;
    if (draftResult.status === 'fulfilled') {
      const serverDrafts = draftResult.value.drafts ?? [];
      const merged = uid ? reconcileServerDraftsWithLocal(uid, serverDrafts) : serverDrafts;
      setDrafts(merged);
      if (typeof draftResult.value.retention_days === 'number') {
        setDraftRetentionDays(draftResult.value.retention_days);
      }
    } else {
      console.warn('[App] drafts load degraded:', draftResult.reason);
      setDrafts(uid ? reconcileServerDraftsWithLocal(uid, []) : []);
      warnings.push('draft');
    }

    if (notifResult.status === 'fulfilled') {
      setNotificationsBundle(notifResult.value);
    }

    setStudioWarningItems(warnings);
    setStudioErrorReason(null);
  }, []);

  const handleStudioOrAuthFailure = useCallback(
    async (err: unknown, opts?: { countAsRefreshFailure?: boolean }) => {
      if (isSupabaseMissingError(err)) {
        refreshFailureCountRef.current = 0;
        const missing = Array.isArray(err.data?.missing)
          ? err.data.missing.map(String)
          : ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
        enterSetupRequired({ missingEnv: missing });
        return;
      }
      if (err instanceof ApiError && err.status === 401) {
        refreshFailureCountRef.current = 0;
        setAuthToken(null);
        setUser(null);
        setBalance(null);
        setScreen('landing');
        return;
      }
      if (opts?.countAsRefreshFailure) {
        refreshFailureCountRef.current += 1;
      }
      const diagnostics = await inspectSetupDiagnostics();
      if (diagnostics) {
        enterSetupRequired(diagnostics);
        return;
      }
      console.error('[App] studio or auth load failed:', err);
      setStudioErrorReason(formatApiErrorReason(err));
      setScreen('studio_error');
    },
    [enterSetupRequired, formatApiErrorReason, inspectSetupDiagnostics]
  );

  const refreshMe = useCallback(
    async (opts?: { manual?: boolean; attempt?: number }) => {
      const attempt = opts?.attempt ?? 0;
      if (opts?.manual && attempt === 0) {
        refreshFailureCountRef.current = 0;
      }
      if (!opts?.manual && attempt === 0 && refreshFailureCountRef.current >= 2) {
        setScreen('studio_error');
        return;
      }
      try {
        const me = await apiFetch<{ user: UserProfile | null; balance: CreditBalance | null }>(
          '/api/auth/me'
        );
        if (!me.user || !me.balance) {
          refreshFailureCountRef.current = 0;
          setUser(null);
          setBalance(null);
          setScreen('landing');
          return;
        }
        setUser(me.user);
        setBalance(me.balance);
        await loadStudioData(me.user.id);
        refreshFailureCountRef.current = 0;
        if (!me.user.onboarding_completed) {
          setScreen('onboarding');
        } else {
          setScreen('studio');
        }
      } catch (err) {
        const isTransient =
          err instanceof ApiError &&
          !(err.status === 503 && (err.code === 'SUPABASE_NOT_CONFIGURED' || err.data?.code === 'SUPABASE_NOT_CONFIGURED')) &&
          (err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504);

        if (isTransient && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 800 : 1500));
          return refreshMe({ manual: opts?.manual, attempt: attempt + 1 });
        }
        await handleStudioOrAuthFailure(err, { countAsRefreshFailure: true });
      }
    },
    [handleStudioOrAuthFailure, loadStudioData]
  );

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  const refreshProjectsAndNotifications = useCallback(async () => {
    try {
      const [nextProjects, nextNotifs] = await Promise.allSettled([
        apiFetch<ProjectItem[]>('/api/projects'),
        apiFetch<NotificationsBundle>('/api/notifications'),
      ]);
      if (nextProjects.status === 'fulfilled') {
        setProjects(nextProjects.value);
      }
      if (nextNotifs.status === 'fulfilled') {
        setNotificationsBundle(nextNotifs.value);
      }
    } catch {
      // Non-fatal background refresh
    }
  }, []);

  // User-level SSE stream for background job completion badges & desktop notifications
  useEffect(() => {
    if (screen !== 'studio' || !user?.id) return;
    let active = true;
    const abortController = new AbortController();

    const connect = async () => {
      try {
        const headers = new Headers();
        headers.set('X-Requested-With', 'ReelyAI');
        const token = getAuthToken();
        if (token) headers.set('Authorization', `Bearer ${token}`);

        const res = await fetch('/api/notifications/events', {
          method: 'GET',
          headers,
          credentials: 'include',
          signal: abortController.signal,
        });
        if (!res.ok || !res.body) return;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (active) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (eventName !== 'notification' || dataLines.length === 0) continue;
            try {
              const payload = JSON.parse(dataLines.join('\n')) as {
                kind?: string;
                projectId?: string;
                title?: string;
                body?: string;
                unreadCount?: number;
              };
              if (typeof payload.unreadCount === 'number') {
                const count = payload.unreadCount;
                setNotificationsBundle((curr) =>
                  curr ? { ...curr, unreadCount: count } : curr
                );
              }
              if (payload.kind && payload.kind !== 'unread_changed') {
                void refreshProjectsAndNotifications();
                void apiFetch<{ user: UserProfile | null; balance: CreditBalance | null }>(
                  '/api/auth/me'
                )
                  .then((me) => {
                    if (me.balance) setBalance(me.balance);
                  })
                  .catch(() => {});

                const viewingThisProgress =
                  route === 'progress' && activeProjectId === payload.projectId;
                if (!viewingThisProgress && payload.title) {
                  showForegroundJobNotification(
                    payload.title,
                    payload.body ?? '',
                    payload.projectId
                  );
                }
              }
            } catch {
              // Ignore malformed SSE JSON frame
            }
          }
        }
      } catch {
        // Non-fatal if SSE disconnects
      }
    };

    void connect();
    return () => {
      active = false;
      abortController.abort();
    };
  }, [screen, user?.id, route, activeProjectId, refreshProjectsAndNotifications]);

  // Live progress polling while on Home or Library if any project is currently generating
  const hasCreatingProjects = projects.some((p) => p.status === 'creating');
  useEffect(() => {
    if (screen !== 'studio' || !hasCreatingProjects) return;
    if (route !== 'home' && route !== 'library') return;

    const timer = setInterval(() => {
      void refreshProjectsAndNotifications();
    }, 4500);
    return () => clearInterval(timer);
  }, [screen, route, hasCreatingProjects, refreshProjectsAndNotifications]);

  const handleMarkProjectSeen = useCallback(async (projectId: string) => {
    setProjects((prev) =>
      prev.map((p) => (p.id === projectId ? { ...p, completed_unseen: false } : p))
    );
    try {
      const res = await apiFetch<{
        ok: boolean;
        unreadCount: number;
        unseenProjectsCount: number;
      }>(`/api/projects/${projectId}/mark-seen`, { method: 'POST' });
      setNotificationsBundle((curr) =>
        curr
          ? {
              ...curr,
              unreadCount: res.unreadCount,
              unseenProjectsCount: res.unseenProjectsCount,
              items: curr.items.map((item) =>
                item.project_id === projectId && !item.read_at
                  ? { ...item, read_at: new Date().toISOString() }
                  : item
              ),
            }
          : curr
      );
    } catch (err) {
      console.warn('[App] mark-seen failed:', err);
    }
  }, []);

  const handleMarkAllSeen = useCallback(async () => {
    const now = new Date().toISOString();
    setProjects((prev) => prev.map((p) => ({ ...p, completed_unseen: false })));
    setNotificationsBundle((curr) =>
      curr
        ? {
            ...curr,
            unreadCount: 0,
            unseenProjectsCount: 0,
            items: curr.items.map((item) => ({ ...item, read_at: item.read_at ?? now })),
          }
        : curr
    );
    try {
      await apiFetch('/api/notifications/mark-read', {
        method: 'POST',
        body: JSON.stringify({}),
      });
    } catch (err) {
      console.warn('[App] mark-read failed:', err);
    }
  }, []);

  const handleOpenNotificationProject = useCallback(
    (projectId: string) => {
      const proj = projects.find((p) => p.id === projectId);
      if (proj?.project_kind === 'ugc') {
        if (proj.status === 'ready' && proj.completed_unseen) {
          void handleMarkProjectSeen(projectId);
        }
        navigate('ugc', { projectId });
        return;
      }
      if (proj && proj.status === 'creating') {
        navigate('progress', { projectId: proj.id });
        return;
      }
      void handleMarkProjectSeen(projectId);
      navigate('reel', { projectId });
    },
    [projects, navigate, handleMarkProjectSeen]
  );

  const handleChangeDefaultLanguage = useCallback(
    async (nextLang: string) => {
      if (!user || nextLang === user.default_reel_language) return;
      const previousLang = user.default_reel_language;
      setUser((prev) => (prev ? { ...prev, default_reel_language: nextLang } : prev));
      try {
        const res = await apiFetch<{ user: UserProfile }>('/api/auth/profile', {
          method: 'PATCH',
          body: JSON.stringify({
            display_name: user.display_name,
            default_reel_language: nextLang,
          }),
        });
        setUser(res.user);
      } catch (err) {
        console.warn('[App] default language update failed:', err);
        setUser((prev) => (prev ? { ...prev, default_reel_language: previousLang } : prev));
        setToast({
          id: Date.now(),
          type: 'err',
          text: t('nav.languageUpdateFailed'),
        });
      }
    },
    [user]
  );

  const handleAuthenticated = async (
    u: UserProfile,
    bal: CreditBalance,
    authAction: 'login' | 'signup'
  ) => {
    refreshFailureCountRef.current = 0;
    setAuthMode(authAction);
    setUser(u);
    setBalance(bal);
    try {
      await loadStudioData(u.id);
      if (!u.phone_verified && authAction === 'signup') {
        setScreen('phone_verify');
      } else if (!u.onboarding_completed) {
        setScreen('onboarding');
      } else {
        setScreen('studio');
      }
    } catch (err) {
      await handleStudioOrAuthFailure(err, { countAsRefreshFailure: false });
    }
  };

  const applyDraftToCreatorState = useCallback(
    (draft: CreationDraft, opts?: { stepOverride?: number | null }) => {
      if (draft.kind === 'reel') {
        const p = (draft.payload ?? {}) as Partial<WizardStatePayload>;
        const stepToUse = opts?.stepOverride ?? draft.step ?? 1;
        setWizardInitialNiche(typeof p.nicheId === 'string' ? p.nicheId : undefined);
        setWizardInitialStep(stepToUse);
        setWizardInitialState(p);
        setWizardReturnBanner(null);
        setWizardKey((k) => k + 1);
        return;
      }
      if (draft.kind === 'video') {
        setVideoDraftInitialState((draft.payload ?? {}) as Partial<VideoCreateDraftState>);
        setVideoReturnBanner(null);
        setVideoStudioKey((k) => k + 1);
        return;
      }
      if (draft.kind === 'avatar') {
        setAvatarDraftInitialState(draft.payload ?? {});
        setAvatarStudioKey((k) => k + 1);
        return;
      }
      if (draft.kind === 'ugc') {
        setUgcDraftInitialState(draft.payload ?? {});
        setUgcStudioKey((k) => k + 1);
      }
    },
    [],
  );

  // Hydrate initial deep-linked ?draft=<id> on first load
  useEffect(() => {
    if (screen !== 'studio' || !user?.id || hydratedUrlDraftRef.current) return;
    hydratedUrlDraftRef.current = true;
    const urlDraftId = initialParsed.draftId;
    if (!urlDraftId) return;

    const existing = drafts.find((d) => d.id === urlDraftId);
    if (existing) {
      applyDraftToCreatorState(existing, { stepOverride: initialParsed.step });
      return;
    }

    void apiFetch<{ draft: CreationDraft }>(`/api/drafts/${encodeURIComponent(urlDraftId)}`)
      .then((res) => {
        const local = loadLocalDraftSnapshot(user.id, res.draft.kind, res.draft.id);
        const chosen =
          local && Date.parse(local.updated_at) > Date.parse(res.draft.updated_at)
            ? { ...res.draft, step: local.step, payload: local.payload, updated_at: local.updated_at }
            : res.draft;
        applyDraftToCreatorState(chosen, { stepOverride: initialParsed.step });
      })
      .catch(() => {
        // Fallback to localStorage draft if server unavailable
        const kinds: Array<'reel' | 'video' | 'avatar' | 'ugc'> = ['reel', 'video', 'avatar', 'ugc'];
        for (const k of kinds) {
          const local = loadLocalDraftSnapshot(user.id, k, urlDraftId);
          if (local) {
            applyDraftToCreatorState(
              {
                id: local.id,
                user_id: user.id,
                kind: local.kind,
                step: local.step,
                payload: local.payload,
                title: local.title,
                thumbnail_url: local.thumbnail_url,
                status: 'active',
                created_at: local.updated_at,
                updated_at: local.updated_at,
              },
              { stepOverride: initialParsed.step },
            );
            break;
          }
        }
      });
  }, [applyDraftToCreatorState, drafts, initialParsed.draftId, initialParsed.step, screen, user?.id]);

  const handleDraftIdAssigned = useCallback((expectedRoute: ShellRoute, nextDraftId: string) => {
    setActiveDraftId(nextDraftId);
    if (routeRef.current === expectedRoute) {
      syncBrowserUrl(
        {
          route: toRouterRoute(expectedRoute),
          draftId: nextDraftId,
          step: expectedRoute === 'create' ? wizardStepRef.current : null,
        },
        'replace',
      );
    }
  }, []);

  const handleDraftSaved = useCallback((saved: CreationDraft) => {
    setDrafts((prev) => {
      const idx = prev.findIndex((d) => d.id === saved.id);
      const next = idx >= 0 ? prev.map((d, i) => (i === idx ? saved : d)) : [saved, ...prev];
      return next.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    });
  }, []);

  const handleDraftConverted = useCallback((convertedId: string) => {
    setDrafts((prev) => prev.filter((d) => d.id !== convertedId));
    setActiveDraftId((curr) => (curr === convertedId ? null : curr));
  }, []);

  const handleStartFreshWizard = useCallback(
    (nicheId?: string) => {
      setWizardInitialNiche(nicheId);
      setWizardInitialStep(1);
      setWizardInitialState(null);
      setWizardReturnBanner(null);
      setWizardKey((k) => k + 1);
      navigate('create', { step: 1, draftId: null });
    },
    [navigate]
  );

  const handleStartTalkingReel = useCallback(() => {
    setWizardInitialNiche(undefined);
    setWizardInitialStep(1);
    setWizardInitialState({
      useCharacter: true,
      characterMode: 'key_scenes',
      characterIds: catalog?.characters?.[0] ? [catalog.characters[0].id] : [],
      talkingCharacterEnabled: true,
      lipsyncModel: catalog?.lipsync?.default_model_id,
    });
    setWizardReturnBanner(null);
    setWizardKey((k) => k + 1);
    navigate('create', { step: 1, draftId: null });
  }, [catalog, navigate]);

  const handleResumeDraft = useCallback(
    (draft: CreationDraft) => {
      applyDraftToCreatorState(draft);
      if (draft.kind === 'reel') {
        navigate('create', { step: draft.step || 1, draftId: draft.id });
        return;
      }
      if (draft.kind === 'video') {
        navigate('video', { draftId: draft.id });
        return;
      }
      if (draft.kind === 'avatar') {
        navigate('avatar', { draftId: draft.id });
        return;
      }
      const adId = typeof draft.payload?.adId === 'string' && draft.payload.adId ? draft.payload.adId : null;
      navigate('ugc', { projectId: adId, draftId: draft.id });
    },
    [applyDraftToCreatorState, navigate]
  );

  const handleDiscardDraft = useCallback(
    async (draft: CreationDraft) => {
      try {
        await apiFetch(`/api/drafts/${encodeURIComponent(draft.id)}`, { method: 'DELETE' });
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) {
          throw err;
        }
      }
      const uid = userIdRef.current;
      if (uid) {
        clearLocalDraftSnapshot(uid, draft.kind, draft.id);
        const slotMap: Record<CreationDraft['kind'], string[]> = {
          reel: ['topic', 'transcript'],
          video: ['prompt'],
          avatar: ['script', 'build', 'transcript', 'cue'],
          ugc: ['productName', 'voiceover', 'adCopy'],
        };
        for (const s of slotMap[draft.kind]) {
          clearLocalPrompt(uid, draft.kind, s);
        }
      }
      setDrafts((prev) => prev.filter((d) => d.id !== draft.id));
      setActiveDraftId((curr) => (curr === draft.id ? null : curr));
    },
    [],
  );

  const handleStartWizardUpgrade = useCallback(
    async (state: WizardStatePayload, step: number, reason: UpgradeReason) => {
      const session = await apiFetch<FlowSession>('/api/flow-sessions', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'create_wizard',
          route: '/create',
          step,
          payload: state,
          reason,
        }),
      });
      navigate('credits', { returnTo: session.id });
    },
    [navigate]
  );

  const handleStartStudioUpgrade = useCallback(
    async (payload: StudioActionPayload, reason: UpgradeReason) => {
      const session = await apiFetch<FlowSession>('/api/flow-sessions', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'studio_action',
          route: `/projects/${payload.projectId}`,
          step: 1,
          payload,
          reason,
        }),
      });
      navigate('credits', { returnTo: session.id });
    },
    [navigate]
  );

  const handleStartVideoUpgrade = useCallback(
    async (draft: VideoCreateDraftState, reason: UpgradeReason) => {
      const session = await apiFetch<FlowSession>('/api/flow-sessions', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'draft',
          route: '/video',
          step: 1,
          payload: draft,
          reason,
        }),
      });
      navigate('credits', { returnTo: session.id });
    },
    [navigate]
  );

  const handleReturnFromBilling = useCallback(
    (session: FlowSession, outcome: BillingReturnOutcome) => {
      if (session.kind === 'create_wizard') {
        const restored = (session.payload ?? {}) as Partial<WizardStatePayload>;
        setWizardInitialNiche(restored.nicheId);
        setWizardInitialStep(session.step || 1);
        setWizardInitialState(restored);
        setWizardReturnBanner(outcome);
        setWizardKey((k) => k + 1);
        navigate('create', { step: session.step || 1, returnTo: null });
        return;
      }

      if (session.kind === 'draft' && session.route === '/video') {
        const restored = (session.payload ?? {}) as Partial<VideoCreateDraftState>;
        setVideoDraftInitialState(restored);
        setVideoReturnBanner(outcome);
        setVideoStudioKey((k) => k + 1);
        navigate('video', { returnTo: null });
        return;
      }

      if (session.kind === 'studio_action') {
        const action = session.payload as StudioActionPayload;
        if (action?.projectId) {
          setStudioUpgradeBanner(outcome);
          if (outcome === 'paid') {
            setPendingStudioAction(action);
          } else {
            setPendingStudioAction(null);
          }
          navigate('reel', { projectId: action.projectId, returnTo: null });
          return;
        }
      }

      navigate('home', { returnTo: null });
    },
    [navigate]
  );

  if (screen === 'loading') {
    return (
      <div className="min-h-screen bg-[#FAFAF9] dark:bg-transparent flex items-center justify-center">
        <div className="w-10 h-10 rounded-2xl bg-[#FF6A1A] animate-pulse" />
      </div>
    );
  }

  if (screen === 'setup_required') {
    return (
      <div className="min-h-screen bg-[#FAFAF9] dark:bg-transparent flex items-center justify-center p-6">
        <div className="max-w-lg w-full p-6 sm:p-8 rounded-3xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-sm space-y-5">
          <div className="space-y-2">
            <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('errors.supabaseSetupTitle')}
            </h1>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
              {t('errors.supabaseSetupBody')}
            </p>
          </div>

          {missingServerEnv.length > 0 && (
            <div className="p-3.5 rounded-xl bg-[#DC2626]/10 border border-[#DC2626]/20 text-xs font-mono font-semibold text-[#DC2626] dark:text-[#F87171]">
              {t('errors.supabaseSetupMissing', { vars: missingServerEnv.join(', ') })}
            </div>
          )}

          {missingTables.length > 0 && (
            <div className="p-3.5 rounded-xl bg-[#DC2626]/10 border border-[#DC2626]/20 text-xs font-mono font-semibold text-[#DC2626] dark:text-[#F87171]">
              {t('errors.supabaseSetupMissingTables', { tables: missingTables.join(', ') })}
            </div>
          )}

          {missingBuckets.length > 0 && (
            <div className="p-3.5 rounded-xl bg-[#DC2626]/10 border border-[#DC2626]/20 text-xs font-mono font-semibold text-[#DC2626] dark:text-[#F87171]">
              {t('errors.supabaseSetupMissingBuckets', { buckets: missingBuckets.join(', ') })}
            </div>
          )}

          <div className="p-4 rounded-2xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2 text-xs text-[#1C1917] dark:text-[#FAF8F6] leading-relaxed">
            <p>{t('errors.supabaseSetupStep1')}</p>
            <p>{t('errors.supabaseSetupStep2')}</p>
            <p>{t('errors.supabaseSetupStep3')}</p>
          </div>

          <button
            type="button"
            onClick={() => {
              setScreen('loading');
              void refreshMe({ manual: true });
            }}
            className="w-full min-h-[44px] px-5 py-2.5 rounded-xl bg-[#E5540A] text-white text-sm font-semibold hover:bg-[#B8420A] transition-colors"
          >
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  }

  if (screen === 'studio_error') {
    return (
      <div className="min-h-screen bg-[#FAFAF9] dark:bg-transparent flex items-center justify-center p-6">
        <div className="max-w-md w-full p-6 sm:p-8 rounded-3xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-sm space-y-5">
          <div className="space-y-2">
            <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('errors.studioLoadTitle')}
            </h1>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
              {t('errors.studioLoadBody')}
            </p>
            {studioErrorReason && (
              <div className="p-3 rounded-xl bg-[#DC2626]/10 border border-[#DC2626]/20 text-xs font-medium text-[#DC2626] dark:text-[#F87171]">
                {t('errors.studioLoadReason', { reason: studioErrorReason })}
              </div>
            )}
          </div>
          <div className="flex flex-col sm:flex-row gap-3">
            <button
              type="button"
              onClick={() => {
                setScreen('loading');
                void refreshMe({ manual: true });
              }}
              className="flex-1 min-h-[44px] px-5 py-2.5 rounded-xl bg-[#E5540A] text-white text-sm font-semibold hover:bg-[#B8420A] transition-colors"
            >
              {t('common.retry')}
            </button>
            <button
              type="button"
              onClick={() => {
                refreshFailureCountRef.current = 0;
                setStudioErrorReason(null);
                void apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
                setAuthToken(null);
                setUser(null);
                setBalance(null);
                setScreen('landing');
              }}
              className="min-h-[44px] px-5 py-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#2A2421] transition-colors"
            >
              {t('nav.signOut')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <ErrorBoundary section="app-root">
      <OfflineIndicator />

      {screen === 'landing' && (
        <LandingPage
          onStartAuth={(mode) => {
            setAuthMode(mode);
            setScreen('auth');
          }}
        />
      )}

      {screen === 'auth' && (
        <AuthView
          initialMode={authMode}
          onBack={() => setScreen('landing')}
          onAuthenticated={(u, b, action) => handleAuthenticated(u, b, action)}
          onSetupRequired={(info) => enterSetupRequired(info)}
          onPhoneDone={(u, b) => {
            setUser(u);
            setBalance(b);
            setScreen(u.onboarding_completed ? 'studio' : 'onboarding');
          }}
        />
      )}

      {screen === 'phone_verify' && (
        <AuthView
          initialMode="phone"
          onSetupRequired={(info) => enterSetupRequired(info)}
          onAuthenticated={(u, b) => {
            setUser(u);
            setBalance(b);
          }}
          onPhoneDone={(u, b) => {
            setUser(u);
            setBalance(b);
            setScreen(u.onboarding_completed ? 'studio' : 'onboarding');
          }}
        />
      )}

      {screen === 'onboarding' && user && catalog && (
        <OnboardingView
          languages={catalog.languages}
          niches={catalog.niches}
          initialLang={user.default_reel_language}
          onComplete={(updated, startCreate) => {
            setUser(updated);
            if (startCreate) {
              handleStartFreshWizard(undefined);
            } else {
              navigate('home', { replace: true });
            }
            setScreen('studio');
          }}
        />
      )}

      {screen === 'studio' && user && balance && catalog && (
        <AppShell
          route={route}
          onNavigate={(next) => {
            if (next === 'create') {
              handleStartFreshWizard(undefined);
            } else {
              navigate(next);
            }
          }}
          user={user}
          balance={balance}
          isAdmin={user.role === 'admin'}
          adminTab={adminTab}
          onSelectAdminTab={(nextTab) => navigate('admin', { adminTab: nextTab })}
          languages={catalog.languages}
          activeLanguage={user.default_reel_language}
          onChangeLanguage={(code) => void handleChangeDefaultLanguage(code)}
          unreadCount={notificationsBundle?.unreadCount ?? 0}
          unseenProjectsCount={notificationsBundle?.unseenProjectsCount ?? 0}
          notifications={notificationsBundle?.items ?? []}
          onMarkAllNotificationsRead={() => void handleMarkAllSeen()}
          onOpenNotificationProject={handleOpenNotificationProject}
          videoEnabled={Boolean(catalog?.video?.enabled)}
          ugcAccessible={Boolean(
            catalog?.ugcAccessible ?? (catalog?.ugc?.enabled || user.role === 'admin')
          )}
        >
          {studioWarningItems.length > 0 && (
            <div className="mb-4 px-4 py-3 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C] flex items-center justify-between gap-3">
              <span>{t('errors.studioLoadWarning', { items: studioWarningItems.join(', ') })}</span>
              <button
                type="button"
                onClick={() => setStudioWarningItems([])}
                className="text-xs font-semibold underline shrink-0"
              >
                {t('common.dismiss')}
              </button>
            </div>
          )}

          {route === 'home' && (
            <HomeView
              user={user}
              balance={balance}
              niches={catalog.niches}
              projects={projects}
              characters={catalog.characters}
              lipsyncConfig={catalog.lipsync}
              videoCatalog={catalog.video}
              ugcCatalog={catalog.ugc}
              ugcAccessible={Boolean(
                catalog?.ugcAccessible ?? (catalog?.ugc?.enabled || user.role === 'admin')
              )}
              activeDrafts={drafts}
              onResumeDraft={handleResumeDraft}
              onDiscardDraft={(d) => void handleDiscardDraft(d).catch((err) => console.warn('[App] discard draft failed:', err))}
              onMarkAllSeen={() => void handleMarkAllSeen()}
              onStartCreate={(nId) => handleStartFreshWizard(nId)}
              onStartTalkingReel={handleStartTalkingReel}
              onOpenAvatarStudio={() => navigate('avatar', { draftId: null })}
              onOpenUgcStudio={() => navigate('ugc', { projectId: null, draftId: null })}
              onOpenVideoStudio={() => {
                setVideoDraftInitialState(null);
                setVideoReturnBanner(null);
                setVideoStudioKey((k) => k + 1);
                navigate('video', { draftId: null });
              }}
              onOpenProject={(proj) => {
                if (proj.status === 'ready' && proj.completed_unseen) {
                  void handleMarkProjectSeen(proj.id);
                }
                if (proj.project_kind === 'ugc') {
                  navigate('ugc', { projectId: proj.id });
                  return;
                }
                navigate(proj.status === 'creating' ? 'progress' : 'reel', {
                  projectId: proj.id,
                });
              }}
              onGoCredits={() => navigate('credits')}
              onGoLibrary={() => navigate('library')}
              onVerifyPhone={() => setScreen('phone_verify')}
            />
          )}

          {route === 'create' && (
            <ErrorBoundary section="create-wizard">
              <CreateWizard
                key={wizardKey}
                userId={user.id}
                draftId={activeDraftId}
                draftUpdatedAt={drafts.find((d) => d.id === activeDraftId)?.updated_at ?? null}
                onDraftIdAssigned={(nextId) => handleDraftIdAssigned('create', nextId)}
                onDraftSaved={handleDraftSaved}
                onDraftConverted={handleDraftConverted}
                catalog={catalog}
                balance={balance}
                isAdmin={user.role === 'admin'}
                defaultLanguage={user.default_reel_language}
                interestedNiches={user.interested_niches}
                initialNicheId={wizardInitialNiche}
                initialStep={wizardInitialStep}
                initialState={wizardInitialState}
                returnBanner={wizardReturnBanner}
                onDismissReturnBanner={() => setWizardReturnBanner(null)}
                onStepChange={(nextStep) => {
                  setWizardInitialStep(nextStep);
                  syncBrowserUrl({ route: 'create', step: nextStep, draftId: activeDraftId }, 'replace');
                }}
                onCancel={() => {
                  void loadStudioData();
                  navigate('home');
                }}
                onGoBilling={() => navigate('credits')}
                onRequestUpgradeFlow={handleStartWizardUpgrade}
                onCharacterAdded={(c) =>
                  setCatalog((prev) =>
                    prev ? { ...prev, characters: [c, ...prev.characters] } : prev
                  )
                }
                onCharacterUpdated={(c) =>
                  setCatalog((prev) =>
                    prev
                      ? {
                          ...prev,
                          characters: prev.characters.map((item) => (item.id === c.id ? c : item)),
                        }
                      : prev
                  )
                }
                onCharacterDeleted={(id) =>
                  setCatalog((prev) =>
                    prev
                      ? {
                          ...prev,
                          characters: prev.characters.filter((item) => item.id !== id),
                        }
                      : prev
                  )
                }
                onMusicUploaded={(m) =>
                  setCatalog((prev) =>
                    prev ? { ...prev, musicTracks: [m, ...prev.musicTracks] } : prev
                  )
                }
                onCreated={(projectId, nextBalance) => {
                  setBalance(nextBalance);
                  void loadStudioData();
                  navigate('progress', { projectId });
                }}
              />
            </ErrorBoundary>
          )}

          {route === 'video' && (
            <ErrorBoundary section="video-studio">
              <VideoStudioView
                key={videoStudioKey}
                userId={user.id}
                draftId={activeDraftId}
                draftUpdatedAt={drafts.find((d) => d.id === activeDraftId)?.updated_at ?? null}
                onDraftIdAssigned={(nextId) => handleDraftIdAssigned('video', nextId)}
                onDraftSaved={handleDraftSaved}
                onDraftConverted={handleDraftConverted}
                videoCatalog={catalog.video}
                styles={catalog.styles}
                characters={catalog.characters}
                voices={catalog.voices}
                languages={catalog.languages}
                addons={catalog.addons}
                defaultLanguage={user.default_reel_language}
                balance={balance}
                isAdmin={user.role === 'admin'}
                initialDraft={videoDraftInitialState}
                returnBanner={videoReturnBanner}
                onDismissReturnBanner={() => setVideoReturnBanner(null)}
                onBack={() => navigate('home')}
                onBalanceChange={setBalance}
                onRequestCreateUpgrade={handleStartVideoUpgrade}
                onCreated={(projectId, nextBalance) => {
                  setBalance(nextBalance);
                  setVideoDraftInitialState(null);
                  setVideoReturnBanner(null);
                  void loadStudioData();
                  navigate('progress', { projectId });
                }}
              />
            </ErrorBoundary>
          )}

          {route === 'avatar' && (
            <ErrorBoundary section="talking-avatar-studio">
              <TalkingAvatarStudioView
                key={avatarStudioKey}
                userId={user.id}
                draftId={activeDraftId}
                initialDraft={avatarDraftInitialState}
                draftUpdatedAt={drafts.find((d) => d.id === activeDraftId)?.updated_at ?? null}
                onDraftIdAssigned={(nextId) => handleDraftIdAssigned('avatar', nextId)}
                onDraftSaved={handleDraftSaved}
                onDraftConverted={handleDraftConverted}
                catalog={catalog}
                balance={balance}
                projects={projects}
                isAdmin={user.role === 'admin'}
                defaultLanguage={user.default_reel_language}
                onCharacterAdded={(c) =>
                  setCatalog((prev) =>
                    prev ? { ...prev, characters: [c, ...prev.characters] } : prev
                  )
                }
                onBalanceChange={setBalance}
                onProjectsRefresh={() => void refreshProjectsAndNotifications()}
                onOpenProject={(proj) => {
                  if (proj.status === 'ready' && proj.completed_unseen) {
                    void handleMarkProjectSeen(proj.id);
                  }
                  navigate(proj.status === 'creating' ? 'progress' : 'reel', {
                    projectId: proj.id,
                  });
                }}
                onGoCredits={() => navigate('credits')}
              />
            </ErrorBoundary>
          )}

          {route === 'ugc' && (
            <ErrorBoundary section="ugc-studio">
              <Suspense fallback={<div className="py-12 text-center text-sm text-zinc-400">{t('common.loading')}</div>}>
                <UgcStudioView
                  key={ugcStudioKey}
                  userId={user.id}
                  draftId={activeDraftId}
                  initialDraftPayload={ugcDraftInitialState}
                  draftUpdatedAt={drafts.find((d) => d.id === activeDraftId)?.updated_at ?? null}
                  onDraftIdAssigned={(nextId) => handleDraftIdAssigned('ugc', nextId)}
                  onDraftSaved={handleDraftSaved}
                  onDraftConverted={handleDraftConverted}
                  initialAdId={activeProjectId}
                  ugcCatalog={catalog.ugc}
                  ugcAccessible={Boolean(
                    catalog?.ugcAccessible ?? (catalog?.ugc?.enabled || user.role === 'admin')
                  )}
                  languages={catalog.languages}
                  voices={catalog.voices}
                  addons={catalog.addons}
                  balance={balance}
                  isAdmin={user.role === 'admin'}
                  onBalanceRefresh={() => void refreshMe()}
                  onProjectsRefresh={() => void refreshProjectsAndNotifications()}
                  onAdSelected={(adId) => {
                    setActiveProjectId(adId);
                    syncBrowserUrl({ route: 'ugc', projectId: adId, draftId: activeDraftId }, 'replace');
                  }}
                  onBackHome={() => navigate('home', { projectId: null })}
                  onGoCredits={() => navigate('credits')}
                />
              </Suspense>
            </ErrorBoundary>
          )}

          {route === 'progress' && activeProjectId && (
            <PipelineProgress
              projectId={activeProjectId}
              onFinished={(proj) => {
                setProjects((prev) =>
                  prev.some((item) => item.id === proj.id)
                    ? prev.map((item) => (item.id === proj.id ? { ...item, ...proj } : item))
                    : [proj, ...prev]
                );
                void handleMarkProjectSeen(proj.id);
                void loadStudioData();
                void refreshMe();
                navigate('reel', { projectId: proj.id, replace: true });
              }}
              onOpenProject={(proj) => {
                setProjects((prev) =>
                  prev.some((item) => item.id === proj.id)
                    ? prev.map((item) => (item.id === proj.id ? { ...item, ...proj } : item))
                    : [proj, ...prev]
                );
                void loadStudioData();
                navigate('reel', { projectId: proj.id });
              }}
              onResumed={() => {
                void loadStudioData();
                void refreshProjectsAndNotifications();
              }}
              onLeaveToLibrary={() => {
                void loadStudioData();
                navigate('library');
              }}
              onRequestUpgrade={handleStartStudioUpgrade}
            />
          )}

          {route === 'reel' && activeProjectId && (
            projects.find((p) => p.id === activeProjectId)?.project_kind === 'video' ? (
              <ErrorBoundary section="video-studio-detail">
                <VideoStudioView
                  projectId={activeProjectId}
                  videoCatalog={catalog.video}
                  styles={catalog.styles}
                  characters={catalog.characters}
                  voices={catalog.voices}
                  languages={catalog.languages}
                  addons={catalog.addons}
                  defaultLanguage={user.default_reel_language}
                  balance={balance}
                  isAdmin={user.role === 'admin'}
                  returnBanner={studioUpgradeBanner}
                  onDismissReturnBanner={() => setStudioUpgradeBanner(null)}
                  pendingStudioAction={pendingStudioAction}
                  onConsumePendingAction={() => setPendingStudioAction(null)}
                  onBack={() => {
                    void loadStudioData();
                    navigate('library');
                  }}
                  onBalanceChange={setBalance}
                  onProjectsRefresh={() => void loadStudioData()}
                  onOpenProgress={(pid) => navigate('progress', { projectId: pid })}
                  onRequestStudioUpgrade={handleStartStudioUpgrade}
                />
              </ErrorBoundary>
            ) : (
              <ReelStudioView
                projectId={activeProjectId}
                musicTracks={catalog.musicTracks}
                voices={catalog.voices}
                languages={catalog.languages}
                prices={catalog.prices}
                lipsyncConfig={catalog.lipsync}
                addonsConfig={catalog.addons}
                onBack={() => {
                  void loadStudioData();
                  navigate('library');
                }}
                onDeleted={() => {
                  void loadStudioData();
                  navigate('library');
                }}
                onBalanceChange={setBalance}
                onRequestUpgrade={handleStartStudioUpgrade}
                pendingStudioAction={pendingStudioAction}
                onConsumePendingAction={() => setPendingStudioAction(null)}
                upgradeBanner={studioUpgradeBanner}
                onDismissBanner={() => setStudioUpgradeBanner(null)}
                onResumed={(resumedProjId) => {
                  void loadStudioData();
                  navigate('progress', { projectId: resumedProjId });
                }}
              />
            )
          )}

          {route === 'library' && (
            <LibraryView
              projects={projects}
              drafts={drafts}
              draftRetentionDays={draftRetentionDays}
              characters={catalog.characters}
              styles={catalog.styles}
              onOpenProject={(proj) => {
                if (proj.status === 'ready' && proj.completed_unseen) {
                  void handleMarkProjectSeen(proj.id);
                }
                if (proj.project_kind === 'ugc') {
                  navigate('ugc', { projectId: proj.id });
                  return;
                }
                navigate(proj.status === 'creating' ? 'progress' : 'reel', {
                  projectId: proj.id,
                });
              }}
              onResumeDraft={handleResumeDraft}
              onDeleteDraft={handleDiscardDraft}
              onRefreshProjects={() => void loadStudioData()}
              onCharactersChanged={() => loadStudioData()}
              onStartCreate={() => handleStartFreshWizard(undefined)}
            />
          )}

          {route === 'credits' && (
            <BillingView
              onBalanceUpdate={setBalance}
              returnToFlowId={returnToFlowId}
              onReturnToFlow={handleReturnFromBilling}
            />
          )}

          {route === 'profile' && (
            <SettingsView
              user={user}
              languages={catalog.languages}
              onUpdated={setUser}
              onVerifyPhone={() => setScreen('phone_verify')}
              onSignedOut={() => {
                setAuthToken(null);
                setUser(null);
                setBalance(null);
                setDrafts([]);
                setActiveDraftId(null);
                setNotificationsBundle(null);
                setScreen('landing');
              }}
              onOpenAdmin={() => navigate('admin')}
              onOpenHelp={() => navigate('help')}
            />
          )}

          {route === 'help' && <HelpView whatsappUrl={catalog.whatsappSupportUrl} />}

          {route === 'admin' && (
            <AdminConsoleView
              niches={catalog.niches}
              languages={catalog.languages}
              activeTab={adminTab}
              onTabChange={(nextTab) => navigate('admin', { adminTab: nextTab })}
              showInlineTabs={false}
              onAdminClaimed={setUser}
              onCatalogMutated={() => void loadStudioData()}
            />
          )}
        </AppShell>
      )}

      <Toast
        toast={toast}
        onDismiss={() => setToast(null)}
        hasStickyBar={screen === 'studio' && route === 'create'}
      />
    </ErrorBoundary>
  );
}
