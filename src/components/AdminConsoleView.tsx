import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  Music,
  Play,
  RotateCcw,
  Shield,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  XCircle,
} from 'lucide-react';
import { ApiError, apiFetch } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import type { AdminTab } from '../lib/router.ts';
import {
  clampDurationSeconds,
  DEFAULT_ADMIN_UNIT_COSTS,
  formatDurationReadable,
  formatXaf,
  parseDurationInput,
} from '../shared/credits.ts';
import {
  computeLipSyncMarginStats,
  DEFAULT_LIPSYNC_MODEL_ID,
  LIPSYNC_MODELS,
  normalizeLipSyncModelId,
} from '../shared/lipsyncModels.ts';
import {
  computeEffectiveMargin,
  computeUgcPlanMinCreditsFloor,
  computeVideoPlanMarginStats,
  FAL_ELEVEN_V3_PRESET_VOICES,
  getPremiumVoiceElevenPricing,
  getSfxPricing,
  getVideoTierPricing,
  MIN_MARGIN_FLOOR,
  parsePremiumVoicesJson,
  parseVideoPricingSettingsFromMap,
  VIDEO_MARGIN_WARNING_THRESHOLD,
  VIDEO_TIERS,
} from '../shared/videoPricing.ts';
import type {
  AspectRatio,
  CustomNicheSuggestionStats,
  Language,
  LipSyncCatalogConfig,
  LipSyncModelId,
  Niche,
  PremiumVoiceEntry,
  ServerQuoteResponse,
  StyleCoverScores,
  StyleCoverStatus,
  UserProfile,
  VisualDensity,
} from '../shared/types.ts';
import {
  ModalSheet,
  PrimaryButton,
  SecondaryButton,
  SelectField,
  TextInput,
} from './ui/Primitives.tsx';
import { StyleCoverPreview } from './ui/StyleCoverPreview.tsx';

export const ADMIN_TAB_LABEL_KEYS: Record<AdminTab, string> = {
  overview: 'admin.tabOverview',
  users: 'admin.tabUsers',
  payments: 'admin.tabPayments',
  pricing: 'admin.tabPricing',
  recipes: 'admin.tabRecipes',
  styles: 'admin.tabStyles',
  voices: 'admin.tabVoicesMusic',
  jobs: 'admin.tabJobs',
  reports: 'admin.tabReports',
  settings: 'admin.tabSettings',
  audit: 'admin.tabAudit',
};

type AdminViewState = 'loading' | 'locked' | 'error' | 'ready';

function formatAdminLoadReason(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 0) {
      return t('admin.loadReasonNetwork');
    }
    if (err.status === 401 || err.status === 403) {
      return t('admin.loadReasonForbidden');
    }
    if (err.status >= 500) {
      return t('admin.loadReasonServer', { status: err.status });
    }
    return t(err.errorKey);
  }
  return t('admin.loadFailed');
}

interface AdminOverviewData {
  metrics: {
    totalRevenue: number;
    totalFees: number;
    userCount: number;
    reelCount: number;
    failRate: number;
    providerCostUsd: number;
    lipsyncProviderCostUsd?: number;
  };
  users: Array<{
    id: string;
    email: string;
    display_name: string;
    role: string;
    phone_verified: number;
    suspended: number;
    balance: { total: number };
  }>;
  payments: Array<{
    id: string;
    user_email: string;
    plan_name: string;
    total_xaf: number;
    status: string;
    method: string;
    created_at: string;
  }>;
  priceTable: Array<{
    key: string;
    label: string;
    credits_value: number;
    unit: string;
  }>;
  plans: Array<{
    id: string;
    code: string;
    name: string;
    price_xaf: number;
    credits: number;
    active: number;
  }>;
  styles: Array<{
    id: string;
    slug: string;
    name: string;
    difficulty: string;
    cover_asset_url?: string;
    cover_thumb_url?: string;
    cover_placeholder?: string;
    cover_status?: StyleCoverStatus;
    cover_version?: number;
    cover_scores?: StyleCoverScores | null;
    cover_pending_url?: string;
    cover_pending_thumb_url?: string;
    cover_pending_placeholder?: string;
    cover_pending_version?: number;
    cover_pending_scores?: StyleCoverScores | null;
    cover_last_error?: string | null;
    image_cost_multiplier: number;
    consistency_pass_rate: number;
    active: number;
    references?: Array<{ id: string; style_id: string; url: string; sort_order: number }>;
  }>;
  niches?: Array<{
    id: string;
    slug: string;
    name: string;
    description: string;
    cover_asset_url?: string;
    cover_thumb_url?: string;
    cover_placeholder?: string;
    cover_status?: StyleCoverStatus;
    cover_version?: number;
    cover_scores?: StyleCoverScores | null;
    cover_pending_url?: string;
    cover_pending_thumb_url?: string;
    cover_pending_placeholder?: string;
    cover_pending_version?: number;
    cover_pending_scores?: StyleCoverScores | null;
    cover_last_error?: string | null;
    active: number;
  }>;
  coverJob?: {
    running: boolean;
    jobId: string | null;
    onlyMissing: boolean;
    force: boolean;
    total: number;
    done: number;
    succeeded: number;
    failed: number;
    currentSlugs: string[];
    modelSelected: string | null;
    startedAt: string | null;
    finishedAt: string | null;
  };
  voices: Array<{
    id: string;
    name: string;
    language: string;
    tier: string;
    active: number;
  }>;
  music: Array<{
    id: string;
    title: string;
    bpm: number;
    duration_s?: number;
    audio_url?: string;
    license_note: string;
    source?: string;
    ad_safe?: boolean;
    ad_moods?: string[];
  }>;
  jobs: Array<{
    id: string;
    project_title: string;
    user_email: string;
    status: string;
    current_step: string;
    progress_pct: number;
  }>;
  reports: Array<{
    id: string;
    project_title: string;
    user_email: string;
    reason: string;
    status: string;
    created_at: string;
  }>;
  settings: Array<{ key: string; value: string }>;
  auditLog: Array<{
    id: string;
    actor_email: string;
    action: string;
    target_type: string;
    reason: string;
    created_at: string;
  }>;
  customNicheSuggestions?: CustomNicheSuggestionStats[];
  lipsync?: LipSyncCatalogConfig;
  videoCostSummary?: {
    total_entries: number;
    total_billed_seconds: number;
    total_wholesale_usd: number;
    total_credits_charged: number;
    total_credits_refunded?: number;
    total_revenue_xaf: number;
    total_cost_xaf: number;
    net_margin_xaf: number;
    margin_pct: number;
    by_tier: Array<{
      tier: string;
      entries: number;
      billed_seconds: number;
      wholesale_usd: number;
      credits_charged: number;
      credits_refunded?: number;
    }>;
    by_kind?: Array<{
      kind: string;
      entries: number;
      billed_seconds: number;
      wholesale_usd: number;
      credits_charged: number;
      credits_refunded: number;
    }>;
  };
  recentVideoLedger?: Array<{
    id: string;
    project_id: string;
    user_id: string;
    tier: string;
    model: string;
    kind: string;
    billed_seconds: number;
    estimated_wholesale_usd: number;
    credits_charged: number;
    credits_refunded: number;
    status: string;
    created_at: string;
  }>;
}

interface UgcAdminOverviewData {
  recipes: Array<{
    id: string;
    version: number;
    category: string;
    ad_type: string;
    enabled: boolean;
    duration_options: number[];
    lighting_options: string[];
    music_mood_tags: string[];
    total_ads: number;
    completed_ads: number;
    failed_ads: number;
    avg_qa_score: number | null;
    fallback_count: number;
  }>;
  recentAds: Array<{
    id: string;
    user_id: string;
    user_email: string | null;
    category: string;
    language: string;
    stage: string;
    tier: string;
    duration_seconds: number;
    created_at: string;
    updated_at: string;
  }>;
}

export const AdminConsoleView: React.FC<{
  niches: Niche[];
  languages: Language[];
  activeTab?: AdminTab;
  onTabChange?: (tab: AdminTab) => void;
  showInlineTabs?: boolean;
  onAdminClaimed: (u: UserProfile) => void;
  onCatalogMutated: () => void;
}> = ({
  niches,
  languages,
  activeTab,
  onTabChange,
  showInlineTabs = true,
  onAdminClaimed,
  onCatalogMutated,
}) => {
  const [status, setStatus] = useState<{ isAdmin: boolean; isClaimed: boolean } | null>(null);
  const [viewState, setViewState] = useState<AdminViewState>('loading');
  const [loadErrorMessage, setLoadErrorMessage] = useState<string>('');
  const loadingRef = useRef(false);
  const [passcode, setPasscode] = useState('');
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [localTab, setLocalTab] = useState<AdminTab>('overview');
  const tab: AdminTab = activeTab ?? localTab;
  const setTab = useCallback(
    (next: AdminTab) => {
      setLocalTab(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );
  const [data, setData] = useState<AdminOverviewData | null>(null);

  const [adjustUser, setAdjustUser] = useState<{ id: string; email: string } | null>(null);
  const [adjustDelta, setAdjustDelta] = useState('100');
  const [adjustReason, setAdjustReason] = useState('');

  // Recipe script test state
  const allSubs = niches.flatMap((n) => n.sub_niches ?? []);
  const [testSubId, setTestSubId] = useState(allSubs[0]?.id ?? '');
  const [testLang, setTestLang] = useState(languages[0]?.code ?? 'en');
  const [testTopic, setTestTopic] = useState('Why silent discipline beats loud announcements');
  const [testResult, setTestResult] = useState<{
    bestHook: string;
    edited: { script: string; hook_score: number; ending_score: number };
    split: { title: string; scenes: Array<{ narration_text: string; image_prompt: string }> };
  } | null>(null);
  const [testingRecipe, setTestingRecipe] = useState(false);

  const [adminNotice, setAdminNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [draftPrices, setDraftPrices] = useState<Record<string, string>>({});
  const [draftPlans, setDraftPlans] = useState<
    Record<string, { price_xaf: string; credits: string; active: boolean }>
  >({});
  const [savingPricingKey, setSavingPricingKey] = useState<string | null>(null);
  const [savedPricingKey, setSavedPricingKey] = useState<string | null>(null);
  const [pricingError, setPricingError] = useState<string | null>(null);
  const [draftUnitSettings, setDraftUnitSettings] = useState<Record<string, string>>({});
  const [simDurationSeconds, setSimDurationSeconds] = useState<number>(300);
  const [simDurationInput, setSimDurationInput] = useState<string>('5m');
  const [simRatio, setSimRatio] = useState<AspectRatio>('16:9');
  const [simDensity, setSimDensity] = useState<VisualDensity>('rich');
  const [simTalking, setSimTalking] = useState<boolean>(false);
  const [simLipSyncModel, setSimLipSyncModel] = useState<LipSyncModelId>(DEFAULT_LIPSYNC_MODEL_ID);
  const [simResult, setSimResult] = useState<ServerQuoteResponse | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  const [lipsyncTesting, setLipsyncTesting] = useState(false);
  const [lipsyncTestResult, setLipsyncTestResult] = useState<{
    ok: boolean;
    provider: string;
    configured: boolean;
    latencyMs: number;
    message: string;
  } | null>(null);

  // Voice pregen & diagnostics + Music library admin state
  const [pregenRunning, setPregenRunning] = useState(false);
  const [pregenProgress, setPregenProgress] = useState<{
    done: number;
    total: number;
    generated: number;
    cached: number;
    failed: number;
    failures: Array<{ id: string; name: string; code: string; message: string }>;
  } | null>(null);
  const [diagRunning, setDiagRunning] = useState(false);
  const [diagResult, setDiagResult] = useState<{
    ok: boolean;
    steps: Array<{
      id: 'key_present' | 'tts_call' | 'storage_roundtrip';
      pass: boolean;
      code?: string;
      message: string;
    }>;
  } | null>(null);
  const [lyriaRunning, setLyriaRunning] = useState(false);
  const [musicTitle, setMusicTitle] = useState('');
  const [musicMoods, setMusicMoods] = useState('dramatic, cinematic');
  const [musicNiches, setMusicNiches] = useState('psychology, stoicism');
  const [musicBpm, setMusicBpm] = useState('90');
  const [musicLicense, setMusicLicense] = useState('Owner licensed library track');
  const [musicFile, setMusicFile] = useState<File | null>(null);
  const [musicUploading, setMusicUploading] = useState(false);
  const [musicUploadPct, setMusicUploadPct] = useState(0);

  const [coverJob, setCoverJob] = useState<AdminOverviewData['coverJob'] | null>(null);
  const [coverActionBusyId, setCoverActionBusyId] = useState<string | null>(null);
  const [regenThumbsRunning, setRegenThumbsRunning] = useState(false);

  // Phase 5 audio add-ons admin state
  const [premiumVoicesDraft, setPremiumVoicesDraft] = useState<PremiumVoiceEntry[]>([]);
  const [audioConfirmSpend, setAudioConfirmSpend] = useState(false);
  const [audioSampleBusyId, setAudioSampleBusyId] = useState<string | null>(null);
  const [audioSampleResult, setAudioSampleResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [audioDiagBusy, setAudioDiagBusy] = useState<'voice' | 'sfx' | null>(null);
  const [audioDiagResult, setAudioDiagResult] = useState<{
    ok: boolean;
    dry_run?: boolean;
    spent?: boolean;
    estimated_wholesale_usd?: number;
    cap_usd?: number;
    cache_hit?: boolean;
    message: string;
  } | null>(null);

  const [ugcOverview, setUgcOverview] = useState<UgcAdminOverviewData | null>(null);
  const [togglingUgcRecipeId, setTogglingUgcRecipeId] = useState<string | null>(null);

  useEffect(() => {
    setAdminNotice(null);
  }, [tab]);

  const loadStatus = async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoadErrorMessage('');
    setViewState((prev) => (prev === 'ready' && data ? 'ready' : 'loading'));
    try {
      const st = await apiFetch<{ isAdmin: boolean; isClaimed: boolean }>('/api/admin/status');
      setStatus(st);
      if (!st.isAdmin) {
        setViewState('locked');
        return;
      }
      const [ov, ugcOv] = await Promise.all([
        apiFetch<AdminOverviewData>('/api/admin/overview'),
        apiFetch<UgcAdminOverviewData>('/api/admin/ugc/overview').catch(() => null),
      ]);
      setData(ov);
      if (ugcOv) {
        setUgcOverview(ugcOv);
      }
      if (ov.coverJob) {
        setCoverJob(ov.coverJob);
      }
      const nextPrices: Record<string, string> = {};
      for (const r of ov.priceTable) nextPrices[r.key] = String(r.credits_value);
      setDraftPrices(nextPrices);

      const nextUnitSettings: Record<string, string> = {};
      for (const s of ov.settings) nextUnitSettings[s.key] = s.value;
      setDraftUnitSettings(nextUnitSettings);
      setPremiumVoicesDraft(parsePremiumVoicesJson(nextUnitSettings.premium_voices));

      const nextPlans: Record<string, { price_xaf: string; credits: string; active: boolean }> = {};
      for (const p of ov.plans) {
        nextPlans[p.id] = {
          price_xaf: String(p.price_xaf),
          credits: String(p.credits),
          active: Boolean(p.active),
        };
      }
      setDraftPlans(nextPlans);
      setViewState('ready');
    } catch (err) {
      setLoadErrorMessage(formatAdminLoadReason(err));
      setViewState('error');
    } finally {
      loadingRef.current = false;
    }
  };

  const handleToggleUgcRecipe = async (recipeId: string, enabled: boolean) => {
    setAdminNotice(null);
    setTogglingUgcRecipeId(recipeId);
    try {
      await apiFetch(`/api/admin/ugc/recipes/${encodeURIComponent(recipeId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      });
      onCatalogMutated();
      await loadStatus();
      setAdminNotice({ type: 'ok', text: t('admin.savedBadge') });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setTogglingUgcRecipeId(null);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  useEffect(() => {
    if (!coverJob?.running) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void apiFetch<NonNullable<AdminOverviewData['coverJob']>>('/api/admin/styles/covers/status')
        .then((nextJob) => {
          if (cancelled) return;
          setCoverJob(nextJob);
          if (!nextJob.running) {
            void loadStatus();
            onCatalogMutated();
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [coverJob?.running]);

  const handleClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    setUnlockError(null);
    try {
      const res = await apiFetch<{ user: UserProfile }>('/api/admin/claim', {
        method: 'POST',
        body: JSON.stringify({ passcode }),
      });
      onAdminClaimed(res.user);
      await loadStatus();
    } catch (err) {
      setUnlockError(err instanceof ApiError ? err.errorKey : 'auth.errorGeneric');
    }
  };

  const handleAdjustCredits = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustUser) return;
    setAdminNotice(null);
    try {
      await apiFetch(`/api/admin/users/${adjustUser.id}/adjust-credits`, {
        method: 'POST',
        body: JSON.stringify({ delta: Number(adjustDelta), reason: adjustReason }),
      });
      setAdjustUser(null);
      setAdjustReason('');
      await loadStatus();
      setAdminNotice({ type: 'ok', text: t('admin.savedBadge') });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    }
  };

  const handlePriceUpdate = async (key: string, overrideVal?: number) => {
    const val = overrideVal !== undefined ? overrideVal : Number(draftPrices[key]);
    if (!Number.isFinite(val) || val < 0) {
      setPricingError(t('admin.saveFailed'));
      return;
    }
    if (overrideVal !== undefined) {
      setDraftPrices((prev) => ({ ...prev, [key]: String(val) }));
    }
    setPricingError(null);
    setSavingPricingKey(key);
    try {
      await apiFetch(`/api/admin/pricing/${key}`, {
        method: 'PATCH',
        body: JSON.stringify({ credits_value: val }),
      });
      onCatalogMutated();
      await loadStatus();
      setSavedPricingKey(key);
    } catch {
      setPricingError(t('admin.saveFailed'));
    } finally {
      setSavingPricingKey(null);
    }
  };

  const extractSettingError = (err: unknown): string => {
    if (err instanceof ApiError) {
      const serverMessage =
        typeof err.data?.error === 'string' ? err.data.error.trim() : '';
      if (serverMessage) return serverMessage;
      return t(err.errorKey);
    }
    return t('admin.saveFailed');
  };

  const handleUnitSettingUpdate = async (key: string) => {
    const raw = (draftUnitSettings[key] ?? '').trim();
    const val = Number(raw);
    if (!raw || !Number.isFinite(val)) {
      setPricingError(t('admin.invalidSetting'));
      return;
    }
    setPricingError(null);
    setSavingPricingKey(key);
    try {
      await apiFetch('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({ key, value: raw }),
      });
      onCatalogMutated();
      await loadStatus();
      setSavedPricingKey(key);
    } catch (err) {
      setPricingError(extractSettingError(err));
    } finally {
      setSavingPricingKey(null);
    }
  };

  const handleStringSettingUpdate = async (key: string, value: string) => {
    setPricingError(null);
    setSavingPricingKey(key);
    try {
      await apiFetch('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({ key, value }),
      });
      setDraftUnitSettings((prev) => ({ ...prev, [key]: value }));
      onCatalogMutated();
      await loadStatus();
      setSavedPricingKey(key);
    } catch (err) {
      setPricingError(extractSettingError(err));
    } finally {
      setSavingPricingKey(null);
    }
  };

  const handleSavePremiumVoices = async () => {
    await handleStringSettingUpdate('premium_voices', JSON.stringify(premiumVoicesDraft));
  };

  const handleGeneratePremiumVoiceSample = async (voiceId: string) => {
    setAudioSampleBusyId(voiceId);
    setAudioSampleResult(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        dry_run?: boolean;
        spent?: boolean;
        sample_ref?: string;
        message: string;
      }>(`/api/admin/premium-voices/${encodeURIComponent(voiceId)}/sample`, {
        method: 'POST',
        body: JSON.stringify({ confirm_spend: audioConfirmSpend }),
      });
      setAudioSampleResult({ ok: Boolean(res.ok), message: res.message });
      if (!res.dry_run && res.sample_ref) {
        onCatalogMutated();
        await loadStatus();
      }
    } catch (err) {
      setAudioSampleResult({ ok: false, message: extractSettingError(err) });
    } finally {
      setAudioSampleBusyId(null);
    }
  };

  const handleAudioTestVoice = async () => {
    setAudioDiagBusy('voice');
    setAudioDiagResult(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        dry_run?: boolean;
        spent?: boolean;
        estimated_wholesale_usd?: number;
        cap_usd?: number;
        message: string;
      }>('/api/admin/audio/test-voice', {
        method: 'POST',
        body: JSON.stringify({ confirm_spend: audioConfirmSpend }),
      });
      setAudioDiagResult(res);
    } catch (err) {
      setAudioDiagResult({ ok: false, message: extractSettingError(err) });
    } finally {
      setAudioDiagBusy(null);
    }
  };

  const handleAudioTestSfx = async () => {
    setAudioDiagBusy('sfx');
    setAudioDiagResult(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        dry_run?: boolean;
        spent?: boolean;
        estimated_wholesale_usd?: number;
        cap_usd?: number;
        cache_hit?: boolean;
        message: string;
      }>('/api/admin/audio/test-sfx', {
        method: 'POST',
        body: JSON.stringify({ confirm_spend: audioConfirmSpend }),
      });
      setAudioDiagResult(res);
    } catch (err) {
      setAudioDiagResult({ ok: false, message: extractSettingError(err) });
    } finally {
      setAudioDiagBusy(null);
    }
  };

  const handleTestLipSyncConnection = async () => {
    setLipsyncTesting(true);
    setLipsyncTestResult(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        provider: string;
        configured: boolean;
        latencyMs: number;
        message: string;
      }>('/api/admin/lipsync/test', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setLipsyncTestResult(res);
    } catch (err) {
      setLipsyncTestResult({
        ok: false,
        provider: 'fal',
        configured: Boolean(data?.lipsync?.configured),
        latencyMs: 0,
        message: err instanceof ApiError ? t(err.errorKey) : 'Connection test failed.',
      });
    } finally {
      setLipsyncTesting(false);
    }
  };

  const handleRunMarginSim = async () => {
    if (!data?.styles?.length || !data?.voices?.length) return;
    setSimBusy(true);
    setPricingError(null);
    try {
      const styleId = data.styles[0].id;
      const voiceId = data.voices[0].id;
      const res = await apiFetch<ServerQuoteResponse>('/api/quote', {
        method: 'POST',
        body: JSON.stringify({
          style_id: styleId,
          voice_id: voiceId,
          duration_seconds: clampDurationSeconds(simDurationSeconds).durationSeconds,
          aspect_ratio: simRatio,
          visual_density: simDensity,
          character_mode: simTalking ? 'key_scenes' : 'off',
          talking_character_enabled: simTalking,
          lipsync_model: simLipSyncModel,
        }),
      });
      setSimResult(res);
    } catch {
      setPricingError(t('wizard.quoteError'));
    } finally {
      setSimBusy(false);
    }
  };

  const handlePlanUpdate = async (planId: string) => {
    const draft = draftPlans[planId];
    if (!draft) return;
    const priceXaf = Math.round(Number(draft.price_xaf));
    const credits = Math.round(Number(draft.credits));
    if (!Number.isFinite(priceXaf) || priceXaf < 0 || !Number.isFinite(credits) || credits < 0) {
      setPricingError(t('admin.saveFailed'));
      return;
    }
    setPricingError(null);
    setSavingPricingKey(planId);
    try {
      await apiFetch(`/api/admin/plans/${planId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          price_xaf: priceXaf,
          credits,
          active: draft.active,
        }),
      });
      onCatalogMutated();
      await loadStatus();
      setSavedPricingKey(planId);
    } catch {
      setPricingError(t('admin.saveFailed'));
    } finally {
      setSavingPricingKey(null);
    }
  };

  const [styleRefDraft, setStyleRefDraft] = useState<Record<string, string>>({});

  const handleStyleToggle = async (id: string, active: boolean) => {
    setAdminNotice(null);
    try {
      await apiFetch(`/api/admin/styles/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ active }),
      });
      onCatalogMutated();
      await loadStatus();
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    }
  };

  const handleAddStyleReference = async (styleId: string) => {
    const url = (styleRefDraft[styleId] ?? '').trim();
    if (!url) return;
    setAdminNotice(null);
    try {
      await apiFetch(`/api/admin/styles/${styleId}/references`, {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      setStyleRefDraft((prev) => ({ ...prev, [styleId]: '' }));
      onCatalogMutated();
      await loadStatus();
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    }
  };

  const handleDeleteStyleReference = async (styleId: string, refId: string) => {
    setAdminNotice(null);
    try {
      await apiFetch(`/api/admin/styles/${styleId}/references/${refId}`, {
        method: 'DELETE',
      });
      onCatalogMutated();
      await loadStatus();
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    }
  };

  const handleGenerateStyleCovers = async (force: boolean) => {
    setAdminNotice(null);
    try {
      const res = await apiFetch<NonNullable<AdminOverviewData['coverJob']> & { started?: boolean }>(
        `/api/admin/styles/generate-covers?only_missing=${force ? 'false' : 'true'}&force=${force ? 'true' : 'false'}&include_niches=true`,
        { method: 'POST' },
      );
      setCoverJob(res);
      if (!res.running && res.total === 0) {
        setAdminNotice({ type: 'ok', text: t('admin.coverNoMissing') });
      }
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    }
  };

  const handleRegenerateThumbnails = async () => {
    setAdminNotice(null);
    setRegenThumbsRunning(true);
    try {
      const res = await apiFetch<{ updated: number; skipped: number; failed: number }>(
        '/api/admin/styles/regenerate-thumbnails',
        { method: 'POST' },
      );
      onCatalogMutated();
      await loadStatus();
      setAdminNotice({
        type: res.failed > 0 ? 'err' : 'ok',
        text: t('admin.coverThumbsRegeneratedNotice', {
          updated: res.updated,
          skipped: res.skipped,
          failed: res.failed,
        }),
      });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setRegenThumbsRunning(false);
    }
  };

  const handleRegenerateStyleCover = async (styleId: string) => {
    setAdminNotice(null);
    setCoverActionBusyId(styleId);
    try {
      const res = await apiFetch<NonNullable<AdminOverviewData['coverJob']> & { started?: boolean }>(
        `/api/admin/styles/${encodeURIComponent(styleId)}/regenerate-cover`,
        { method: 'POST' },
      );
      setCoverJob(res);
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setCoverActionBusyId(null);
    }
  };

  const handleApproveStyleCover = async (styleId: string) => {
    setAdminNotice(null);
    setCoverActionBusyId(styleId);
    try {
      await apiFetch(`/api/admin/styles/${encodeURIComponent(styleId)}/approve-cover`, {
        method: 'POST',
      });
      onCatalogMutated();
      await loadStatus();
      setAdminNotice({ type: 'ok', text: t('admin.coverApprovedNotice') });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setCoverActionBusyId(null);
    }
  };

  const handleRegenerateNicheCover = async (nicheId: string) => {
    setAdminNotice(null);
    setCoverActionBusyId(nicheId);
    try {
      const res = await apiFetch<NonNullable<AdminOverviewData['coverJob']> & { started?: boolean }>(
        `/api/admin/niches/${encodeURIComponent(nicheId)}/regenerate-cover`,
        { method: 'POST' },
      );
      setCoverJob(res);
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setCoverActionBusyId(null);
    }
  };

  const handleApproveNicheCover = async (nicheId: string) => {
    setAdminNotice(null);
    setCoverActionBusyId(nicheId);
    try {
      await apiFetch(`/api/admin/niches/${encodeURIComponent(nicheId)}/approve-cover`, {
        method: 'POST',
      });
      onCatalogMutated();
      await loadStatus();
      setAdminNotice({ type: 'ok', text: t('admin.nicheCoverApprovedNotice') });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setCoverActionBusyId(null);
    }
  };

  const handleRunRecipeTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminNotice(null);
    setTestingRecipe(true);
    try {
      const res = await apiFetch<typeof testResult>('/api/admin/test-recipe', {
        method: 'POST',
        body: JSON.stringify({
          sub_niche_id: testSubId,
          topic: testTopic,
          language_code: testLang,
        }),
      });
      setTestResult(res);
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('pipeline.errorGeneric'),
      });
    } finally {
      setTestingRecipe(false);
    }
  };

  const handleDiagnoseVoices = async () => {
    setAdminNotice(null);
    setDiagRunning(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        steps: Array<{
          id: 'key_present' | 'tts_call' | 'storage_roundtrip';
          pass: boolean;
          code?: string;
          message: string;
        }>;
      }>('/api/admin/voices/diagnose', { method: 'POST' });
      setDiagResult(res);
      setAdminNotice({
        type: res.ok ? 'ok' : 'err',
        text: res.ok ? t('admin.diagnoseVoicesPassed') : t('admin.diagnoseVoicesFailed'),
      });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setDiagRunning(false);
    }
  };

  const handlePregenerateVoices = async () => {
    setAdminNotice(null);
    setPregenRunning(true);
    const activeVoices = (data?.voices ?? []).filter((v) => Boolean(v.active));

    try {
      if (activeVoices.length === 0) {
        const res = await apiFetch<{
          generated: number;
          cached: number;
          failed: number;
          failures?: Array<{ id: string; name: string; code: string; message: string }>;
        }>('/api/admin/voices/pregenerate', { method: 'POST' });
        setPregenProgress({
          done: res.generated + res.cached + res.failed,
          total: res.generated + res.cached + res.failed,
          generated: res.generated,
          cached: res.cached,
          failed: res.failed,
          failures: res.failures ?? [],
        });
        setAdminNotice({
          type: res.failed > 0 ? 'err' : 'ok',
          text: t('admin.pregenVoicesDone', {
            generated: res.generated,
            cached: res.cached,
            failed: res.failed,
          }),
        });
        return;
      }

      let generated = 0;
      let cached = 0;
      let failed = 0;
      const failures: Array<{ id: string; name: string; code: string; message: string }> = [];
      setPregenProgress({
        done: 0,
        total: activeVoices.length,
        generated: 0,
        cached: 0,
        failed: 0,
        failures: [],
      });

      for (let i = 0; i < activeVoices.length; i++) {
        const voice = activeVoices[i];
        try {
          const res = await apiFetch<{
            generated: number;
            cached: number;
            failed: number;
            failures?: Array<{ id: string; name: string; code: string; message: string }>;
          }>('/api/admin/voices/pregenerate', {
            method: 'POST',
            body: JSON.stringify({ voice_id: voice.id }),
          });
          generated += res.generated;
          cached += res.cached;
          failed += res.failed;
          if (res.failures && res.failures.length > 0) {
            failures.push(...res.failures);
          }
        } catch (err) {
          failed += 1;
          failures.push({
            id: voice.id,
            name: voice.name,
            code: err instanceof ApiError ? err.code || 'TTS_FAILED' : 'TTS_FAILED',
            message: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
          });
        }
        setPregenProgress({
          done: i + 1,
          total: activeVoices.length,
          generated,
          cached,
          failed,
          failures: [...failures],
        });
      }

      setAdminNotice({
        type: failed > 0 ? 'err' : 'ok',
        text: t('admin.pregenVoicesDone', { generated, cached, failed }),
      });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setPregenRunning(false);
    }
  };

  const handleGenerateLyriaLibrary = async () => {
    setAdminNotice(null);
    setLyriaRunning(true);
    try {
      const res = await apiFetch<{ generated: number; skipped: number; failed: number }>(
        '/api/admin/music/generate-lyria',
        {
          method: 'POST',
          body: JSON.stringify({ limit: 4 }),
        }
      );
      onCatalogMutated();
      await loadStatus();
      setAdminNotice({
        type: 'ok',
        text: t('admin.musicGenerateLyriaDone', { count: res.generated }),
      });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setLyriaRunning(false);
    }
  };

  const handleUploadLibraryTrack = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!musicFile || !musicTitle.trim()) return;
    setAdminNotice(null);
    setMusicUploading(true);
    setMusicUploadPct(5);
    try {
      const mime =
        musicFile.type ||
        (musicFile.name.toLowerCase().endsWith('.wav')
          ? 'audio/wav'
          : musicFile.name.toLowerCase().endsWith('.m4a')
          ? 'audio/mp4'
          : 'audio/mpeg');

      const init = await apiFetch<{
        trackId: string;
        storagePath: string;
        signedUrl: string;
      }>('/api/admin/music/init', {
        method: 'POST',
        body: JSON.stringify({
          filename: musicFile.name,
          mime,
          size: musicFile.size,
        }),
      });

      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            setMusicUploadPct(Math.max(10, Math.min(92, Math.round((ev.loaded / ev.total) * 90))));
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new Error(`Storage upload error ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error('Network error during upload'));
        xhr.open('PUT', init.signedUrl, true);
        xhr.setRequestHeader('Content-Type', mime);
        xhr.send(musicFile);
      });

      setMusicUploadPct(96);
      await apiFetch('/api/admin/music/complete', {
        method: 'POST',
        body: JSON.stringify({
          trackId: init.trackId,
          storagePath: init.storagePath,
          title: musicTitle.trim(),
          mood_tags: musicMoods
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          niche_tags: musicNiches
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          bpm: Math.max(40, Math.min(220, Number(musicBpm) || 90)),
          license_note: musicLicense.trim() || 'Owner licensed library track',
        }),
      });

      setMusicTitle('');
      setMusicFile(null);
      setMusicUploadPct(100);
      onCatalogMutated();
      await loadStatus();
      setAdminNotice({ type: 'ok', text: t('admin.savedBadge') });
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('uploads.failed'),
      });
    } finally {
      setMusicUploading(false);
    }
  };

  const [updatingMusicId, setUpdatingMusicId] = useState<string | null>(null);

  const handleUpdateMusicAdMetadata = async (
    id: string,
    patch: { ad_safe?: boolean; ad_moods?: string[] },
  ) => {
    setAdminNotice(null);
    setUpdatingMusicId(id);
    try {
      await apiFetch(`/api/admin/music/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      onCatalogMutated();
      await loadStatus();
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    } finally {
      setUpdatingMusicId(null);
    }
  };

  const handleDeleteMusicTrack = async (id: string) => {
    setAdminNotice(null);
    try {
      await apiFetch(`/api/admin/music/${encodeURIComponent(id)}`, { method: 'DELETE' });
      onCatalogMutated();
      await loadStatus();
    } catch (err) {
      setAdminNotice({
        type: 'err',
        text: err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
      });
    }
  };

  if (viewState === 'loading') {
    return (
      <div className="py-16 text-center space-y-3">
        <div className="w-8 h-8 mx-auto rounded-full border-2 border-[#EAE7E3] dark:border-[#2D2724] border-t-[#E5540A] animate-spin" />
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('common.loading')}</p>
      </div>
    );
  }

  if (viewState === 'error') {
    return (
      <div className="max-w-md mx-auto py-12">
        <div
          role="alert"
          className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-center space-y-4"
        >
          <div className="w-10 h-10 mx-auto rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] flex items-center justify-center">
            <AlertCircle className="w-5 h-5" />
          </div>
          <div className="space-y-1.5">
            <h1 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('admin.loadFailed')}
            </h1>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">
              {loadErrorMessage || t('admin.loadReasonNetwork')}
            </p>
          </div>
          <PrimaryButton onClick={() => void loadStatus()} className="min-h-[44px]">
            <RotateCcw className="w-4 h-4" />
            <span>{t('common.retry')}</span>
          </PrimaryButton>
        </div>
      </div>
    );
  }

  if (viewState === 'locked' || !status?.isAdmin) {
    return (
      <div className="max-w-md mx-auto py-10">
        <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
          <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center">
            <Shield className="w-5 h-5" />
          </div>
          <div>
            <h1 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('admin.unlockTitle')}
            </h1>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">{t('admin.unlockDesc')}</p>
          </div>

          {unlockError && (
            <p className="text-sm text-[#DC2626] dark:text-[#F87171] font-medium">{t(unlockError)}</p>
          )}

          <form onSubmit={(e) => void handleClaim(e)} className="space-y-4">
            <TextInput
              id="admin-passcode"
              type="password"
              label={t('admin.passcodeLabel')}
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              minLength={4}
              required
            />
            <PrimaryButton type="submit" className="w-full min-h-[44px]">
              {status?.isClaimed ? t('admin.unlockButton') : t('admin.claimButton')}
            </PrimaryButton>
          </form>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="max-w-md mx-auto py-12 text-center space-y-4">
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('admin.loadFailed')}</p>
        <PrimaryButton onClick={() => void loadStatus()} className="min-h-[44px]">
          {t('common.retry')}
        </PrimaryButton>
      </div>
    );
  }

  const tabs: Array<{ id: AdminTab; label: string }> = [
    { id: 'overview', label: t(ADMIN_TAB_LABEL_KEYS.overview) },
    { id: 'users', label: t(ADMIN_TAB_LABEL_KEYS.users) },
    { id: 'payments', label: t(ADMIN_TAB_LABEL_KEYS.payments) },
    { id: 'pricing', label: t(ADMIN_TAB_LABEL_KEYS.pricing) },
    { id: 'recipes', label: t(ADMIN_TAB_LABEL_KEYS.recipes) },
    { id: 'styles', label: t(ADMIN_TAB_LABEL_KEYS.styles) },
    { id: 'voices', label: t(ADMIN_TAB_LABEL_KEYS.voices) },
    { id: 'jobs', label: t(ADMIN_TAB_LABEL_KEYS.jobs) },
    { id: 'reports', label: t(ADMIN_TAB_LABEL_KEYS.reports) },
    { id: 'settings', label: t(ADMIN_TAB_LABEL_KEYS.settings) },
    { id: 'audit', label: t(ADMIN_TAB_LABEL_KEYS.audit) },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
          {showInlineTabs ? t('admin.title') : t(ADMIN_TAB_LABEL_KEYS[tab])}
        </h1>
      </div>

      {showInlineTabs && (
        <div className="flex flex-wrap gap-1.5 p-1 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
          {tabs.map((tb) => (
            <button
              key={tb.id}
              type="button"
              onClick={() => {
                setAdminNotice(null);
                setTab(tb.id);
              }}
              className={`min-h-[44px] px-3 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                tab === tb.id
                  ? 'bg-[#E5540A] text-white'
                  : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]'
              }`}
            >
              {tb.label}
            </button>
          ))}
        </div>
      )}

      {adminNotice && (
        <div
          role={adminNotice.type === 'err' ? 'alert' : 'status'}
          className={`p-3.5 rounded-xl border text-sm font-medium flex items-center justify-between gap-3 ${
            adminNotice.type === 'ok'
              ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/25 dark:border-[#16A34A]/40 text-[#15803D] dark:text-[#4ADE80]'
              : 'bg-[#DC2626]/10 dark:bg-[#DC2626]/20 border-[#DC2626]/25 dark:border-[#DC2626]/40 text-[#DC2626] dark:text-[#F87171]'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            {adminNotice.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            {adminNotice.text}
          </span>
          <button
            type="button"
            onClick={() => setAdminNotice(null)}
            className="text-xs font-semibold underline"
          >
            {t('common.dismiss')}
          </button>
        </div>
      )}

      {tab === 'overview' && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('admin.metricRevenue')}</p>
            <p className="mt-1 font-display text-xl font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
              {formatXaf(data.metrics.totalRevenue)}
            </p>
          </div>
          <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('admin.metricUsers')}</p>
            <p className="mt-1 font-display text-xl font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
              {data.metrics.userCount}
            </p>
          </div>
          <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('admin.metricReels')}</p>
            <p className="mt-1 font-display text-xl font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
              {data.metrics.reelCount}
            </p>
          </div>
          <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('admin.metricProviderCost')}</p>
            <p className="mt-1 font-display text-xl font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
              ${data.metrics.providerCostUsd.toFixed(4)}
            </p>
          </div>
          <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('admin.metricFailRate')}</p>
            <p className="mt-1 font-display text-xl font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
              {data.metrics.failRate}%
            </p>
          </div>
        </div>
      )}

      {tab === 'users' && (
        <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#6B6560] dark:text-[#B0A8A2]">
              <tr>
                <th className="p-4">{t('admin.colEmail')}</th>
                <th className="p-4">{t('admin.colRole')}</th>
                <th className="p-4 text-right">{t('admin.colCredits')}</th>
                <th className="p-4 text-right">{t('admin.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
              {data.users.map((u) => (
                <tr key={u.id}>
                  <td className="p-4 font-medium text-[#1C1917] dark:text-[#FAF8F6]">{u.email}</td>
                  <td className="p-4 text-[#6B6560] dark:text-[#B0A8A2]">{u.role}</td>
                  <td className="p-4 text-right font-mono tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                    {u.balance.total}
                  </td>
                  <td className="p-4 text-right">
                    <SecondaryButton onClick={() => setAdjustUser({ id: u.id, email: u.email })}>
                      {t('admin.adjustCredits')}
                    </SecondaryButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'payments' && (
        <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#6B6560] dark:text-[#B0A8A2]">
              <tr>
                <th className="p-4">{t('admin.colUser')}</th>
                <th className="p-4">{t('admin.colPlan')}</th>
                <th className="p-4">{t('admin.colStatus')}</th>
                <th className="p-4 text-right">{t('admin.colTotal')}</th>
                <th className="p-4 text-right">{t('admin.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
              {data.payments.map((p) => (
                <tr key={p.id}>
                  <td className="p-4 text-[#1C1917] dark:text-[#FAF8F6]">{p.user_email}</td>
                  <td className="p-4 text-[#1C1917] dark:text-[#FAF8F6]">{p.plan_name}</td>
                  <td className="p-4 text-[#6B6560] dark:text-[#B0A8A2]">{p.status}</td>
                  <td className="p-4 text-right font-mono tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                    {formatXaf(p.total_xaf)}
                  </td>
                  <td className="p-4 text-right">
                    {p.status === 'paid' && (
                      <SecondaryButton
                        onClick={() => {
                          setAdminNotice(null);
                          void apiFetch(`/api/admin/payments/${p.id}/refund`, {
                            method: 'POST',
                          })
                            .then(() => loadStatus())
                            .catch((err) =>
                              setAdminNotice({
                                type: 'err',
                                text:
                                  err instanceof ApiError ? t(err.errorKey) : t('admin.saveFailed'),
                              })
                            );
                        }}
                      >
                        {t('admin.refundButton')}
                      </SecondaryButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'pricing' && (
        <div className="space-y-6">
          {pricingError && (
            <div className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-sm font-medium">
              {pricingError}
            </div>
          )}

          <section className="space-y-3">
            <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('admin.pricingPlansHeading')}
            </h2>
            <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  <tr>
                    <th className="p-4">{t('admin.colPlan')}</th>
                    <th className="p-4">{t('admin.colPriceXaf')}</th>
                    <th className="p-4">{t('admin.colPlanCredits')}</th>
                    <th className="p-4">{t('admin.colActive')}</th>
                    <th className="p-4 text-right">{t('admin.colActions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                  {data.plans.map((plan) => {
                    const draft = draftPlans[plan.id] ?? {
                      price_xaf: String(plan.price_xaf),
                      credits: String(plan.credits),
                      active: Boolean(plan.active),
                    };
                    const isSaving = savingPricingKey === plan.id;
                    const isSaved = savedPricingKey === plan.id;
                    return (
                      <tr key={plan.id}>
                        <td className="p-4 font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {plan.name}
                        </td>
                        <td className="p-4">
                          <input
                            type="number"
                            min={0}
                            step={100}
                            value={draft.price_xaf}
                            onChange={(e) => {
                              setSavedPricingKey(null);
                              setDraftPlans((prev) => ({
                                ...prev,
                                [plan.id]: { ...draft, price_xaf: e.target.value },
                              }));
                            }}
                            className="w-28 min-h-[38px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-sm tabular-nums"
                          />
                        </td>
                        <td className="p-4">
                          <input
                            type="number"
                            min={0}
                            step={50}
                            value={draft.credits}
                            onChange={(e) => {
                              setSavedPricingKey(null);
                              setDraftPlans((prev) => ({
                                ...prev,
                                [plan.id]: { ...draft, credits: e.target.value },
                              }));
                            }}
                            className="w-28 min-h-[38px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-sm tabular-nums"
                          />
                        </td>
                        <td className="p-4">
                          <input
                            type="checkbox"
                            checked={draft.active}
                            onChange={(e) => {
                              setSavedPricingKey(null);
                              setDraftPlans((prev) => ({
                                ...prev,
                                [plan.id]: { ...draft, active: e.target.checked },
                              }));
                            }}
                            className="w-5 h-5 accent-[#E5540A]"
                          />
                        </td>
                        <td className="p-4 text-right">
                          <div className="inline-flex items-center gap-2.5">
                            {isSaved && (
                              <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                            <SecondaryButton
                              disabled={isSaving}
                              onClick={() => void handlePlanUpdate(plan.id)}
                            >
                              {isSaving ? t('common.loading') : t('common.save')}
                            </SecondaryButton>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="space-y-3">
            <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('admin.pricingRatesHeading')}
            </h2>
            {data.priceTable.length === 0 ? (
              <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                {t('admin.noPricingRows')}
              </div>
            ) : (
              <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                {data.priceTable.map((row) => {
                  const val = draftPrices[row.key] ?? String(row.credits_value);
                  const isSaving = savingPricingKey === row.key;
                  const isSaved = savedPricingKey === row.key;
                  return (
                    <div
                      key={row.key}
                      className="p-4 flex flex-wrap items-center justify-between gap-4"
                    >
                      <div>
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {row.label}
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{row.unit}</p>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <input
                          type="number"
                          step="0.1"
                          min={0}
                          value={val}
                          onChange={(e) => {
                            setSavedPricingKey(null);
                            setDraftPrices((prev) => ({ ...prev, [row.key]: e.target.value }));
                          }}
                          className="w-24 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-sm tabular-nums"
                        />
                        <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                          {t('common.creditsSuffix')}
                        </span>
                        {isSaved && (
                          <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                            {t('admin.savedBadge')}
                          </span>
                        )}
                        <SecondaryButton
                          disabled={isSaving}
                          onClick={() => void handlePriceUpdate(row.key)}
                        >
                          {isSaving ? t('common.loading') : t('common.save')}
                        </SecondaryButton>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('admin.lipsyncHeading')}
                  </h2>
                  <span
                    className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${
                      data.lipsync?.configured
                        ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/25 dark:border-[#16A34A]/40 text-[#15803D] dark:text-[#4ADE80]'
                        : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
                    }`}
                  >
                    {data.lipsync?.configured
                      ? t('admin.lipsyncConfiguredBadge')
                      : t('admin.lipsyncMissingBadge')}
                  </span>
                </div>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('admin.lipsyncSubheading')}
                </p>
              </div>
              <SecondaryButton
                disabled={lipsyncTesting}
                onClick={() => void handleTestLipSyncConnection()}
              >
                {lipsyncTesting ? t('admin.lipsyncTesting') : t('admin.lipsyncTestButton')}
              </SecondaryButton>
            </div>

            {lipsyncTestResult && (
              <div
                className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-3 ${
                  lipsyncTestResult.ok
                    ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/25 dark:border-[#16A34A]/40 text-[#15803D] dark:text-[#4ADE80]'
                    : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
                }`}
              >
                <span>{lipsyncTestResult.message}</span>
                {lipsyncTestResult.latencyMs > 0 && (
                  <span className="font-mono tabular-nums shrink-0">
                    {lipsyncTestResult.latencyMs} ms
                  </span>
                )}
              </div>
            )}

            <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] p-4 flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-3">
                <div>
                  <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('admin.lipsyncMaxClipLabel')}
                  </p>
                  <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                    lipsync_max_clip_seconds
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={3}
                    max={30}
                    step={1}
                    value={draftUnitSettings.lipsync_max_clip_seconds ?? '15'}
                    onChange={(e) => {
                      setSavedPricingKey(null);
                      setDraftUnitSettings((prev) => ({
                        ...prev,
                        lipsync_max_clip_seconds: e.target.value,
                      }));
                    }}
                    className="w-20 min-h-[38px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-sm tabular-nums"
                  />
                  {savedPricingKey === 'lipsync_max_clip_seconds' && (
                    <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                      {t('admin.savedBadge')}
                    </span>
                  )}
                  <SecondaryButton
                    disabled={savingPricingKey === 'lipsync_max_clip_seconds'}
                    onClick={() => void handleUnitSettingUpdate('lipsync_max_clip_seconds')}
                  >
                    {savingPricingKey === 'lipsync_max_clip_seconds'
                      ? t('common.loading')
                      : t('common.save')}
                  </SecondaryButton>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor="admin-lipsync-default-model"
                  className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                >
                  Default model:
                </label>
                <select
                  id="admin-lipsync-default-model"
                  value={normalizeLipSyncModelId(
                    draftUnitSettings.lipsync_default_model ?? data.lipsync?.default_model_id
                  )}
                  onChange={(e) =>
                    void handleStringSettingUpdate('lipsync_default_model', e.target.value)
                  }
                  disabled={savingPricingKey === 'lipsync_default_model'}
                  className="min-h-[38px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                >
                  {LIPSYNC_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
                {savedPricingKey === 'lipsync_default_model' && (
                  <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                    {t('admin.savedBadge')}
                  </span>
                )}
              </div>
            </div>

            <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  <tr>
                    <th className="p-4">{t('admin.lipsyncColModel')}</th>
                    <th className="p-4">{t('admin.lipsyncColWholesale')}</th>
                    <th className="p-4">{t('admin.lipsyncColCharge')}</th>
                    <th className="p-4">{t('admin.lipsyncColMargin')}</th>
                    <th className="p-4 text-right">{t('admin.lipsyncColRecommended50')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                  {LIPSYNC_MODELS.map((model) => {
                    const catalogEntry = data.lipsync?.models.find((m) => m.id === model.id);
                    const rawCost =
                      draftUnitSettings[model.costSettingKey] ??
                      String(
                        catalogEntry?.wholesale_usd_per_sec ?? model.defaultWholesaleUsdPerSec
                      );
                    const rawCharge =
                      draftPrices[model.priceKey] ??
                      String(catalogEntry?.credits_per_sec ?? model.defaultCreditsPerSec);
                    const parsedCreditXaf = Number(draftUnitSettings.credit_value_xaf);
                    const creditValueXaf =
                      Number.isFinite(parsedCreditXaf) && parsedCreditXaf > 0
                        ? parsedCreditXaf
                        : DEFAULT_ADMIN_UNIT_COSTS.credit_value_xaf;
                    const parsedUsdXaf = Number(draftUnitSettings.usd_to_xaf);
                    const usdToXaf =
                      Number.isFinite(parsedUsdXaf) && parsedUsdXaf > 0
                        ? parsedUsdXaf
                        : DEFAULT_ADMIN_UNIT_COSTS.usd_to_xaf;
                    const stats = computeLipSyncMarginStats({
                      creditsPerSec: Number(rawCharge) || 0,
                      wholesaleUsdPerSec: Number(rawCost) || 0,
                      creditValueXaf,
                      usdToXaf,
                    });
                    const marginBadgeClass =
                      stats.marginPct >= 45
                        ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80]'
                        : stats.marginPct >= 20
                          ? 'bg-amber-100 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200'
                          : 'bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300';

                    return (
                      <tr key={model.id}>
                        <td className="p-4 align-top">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                              {model.name}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[10px] font-semibold text-[#6B6560] dark:text-[#B0A8A2]">
                              {model.badge}
                            </span>
                          </div>
                          <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">
                            {model.endpointId}
                          </p>
                        </td>
                        <td className="p-4 align-top">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              step="0.001"
                              min={0}
                              value={rawCost}
                              onChange={(e) => {
                                setSavedPricingKey(null);
                                setDraftUnitSettings((prev) => ({
                                  ...prev,
                                  [model.costSettingKey]: e.target.value,
                                }));
                              }}
                              className="w-24 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                            />
                            <SecondaryButton
                              disabled={savingPricingKey === model.costSettingKey}
                              onClick={() => void handleUnitSettingUpdate(model.costSettingKey)}
                            >
                              {savingPricingKey === model.costSettingKey
                                ? t('common.loading')
                                : t('common.save')}
                            </SecondaryButton>
                          </div>
                          {savedPricingKey === model.costSettingKey && (
                            <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                              {t('admin.savedBadge')}
                            </span>
                          )}
                        </td>
                        <td className="p-4 align-top">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              step="1"
                              min={0}
                              value={rawCharge}
                              onChange={(e) => {
                                setSavedPricingKey(null);
                                setDraftPrices((prev) => ({
                                  ...prev,
                                  [model.priceKey]: e.target.value,
                                }));
                              }}
                              className="w-20 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                            />
                            <SecondaryButton
                              disabled={savingPricingKey === model.priceKey}
                              onClick={() => void handlePriceUpdate(model.priceKey)}
                            >
                              {savingPricingKey === model.priceKey
                                ? t('common.loading')
                                : t('common.save')}
                            </SecondaryButton>
                          </div>
                          {savedPricingKey === model.priceKey && (
                            <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                              {t('admin.savedBadge')}
                            </span>
                          )}
                        </td>
                        <td className="p-4 align-top">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-md font-mono text-xs font-bold tabular-nums ${marginBadgeClass}`}
                          >
                            {stats.marginPct}%
                          </span>
                          <p className="text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2] mt-1">
                            {formatXaf(stats.netMarginPerSecXaf)} / s
                          </p>
                        </td>
                        <td className="p-4 align-top text-right">
                          <button
                            type="button"
                            disabled={savingPricingKey === model.priceKey}
                            onClick={() =>
                              void handlePriceUpdate(
                                model.priceKey,
                                stats.minCreditsFor50PctMargin
                              )
                            }
                            className="min-h-[36px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] font-mono text-xs font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C] transition-colors"
                          >
                            Set {stats.minCreditsFor50PctMargin} cr/s
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="space-y-3">
            <div>
              <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('admin.unitCostsHeading')}
              </h2>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {t('admin.unitCostsSubheading')}
              </p>
            </div>
            <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
              {[
                'max_duration_minutes',
                'api_cost_image_usd',
                'api_cost_tts_per_1k_chars_usd',
                'api_cost_script_per_chapter_usd',
                'api_cost_ref_analysis_usd',
                'credit_value_xaf',
                'usd_to_xaf',
              ].map((settingKey) => {
                const val = draftUnitSettings[settingKey] ?? '';
                const isSaving = savingPricingKey === settingKey;
                const isSaved = savedPricingKey === settingKey;
                return (
                  <div
                    key={settingKey}
                    className="p-4 flex flex-wrap items-center justify-between gap-4"
                  >
                    <div>
                      <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {t(`admin.setting_${settingKey}`)}
                      </p>
                      <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                        {settingKey}
                      </p>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <input
                        type="number"
                        step="0.001"
                        min={0}
                        value={val}
                        onChange={(e) => {
                          setSavedPricingKey(null);
                          setDraftUnitSettings((prev) => ({
                            ...prev,
                            [settingKey]: e.target.value,
                          }));
                        }}
                        className="w-28 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-sm tabular-nums"
                      />
                      {isSaved && (
                        <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                          {t('admin.savedBadge')}
                        </span>
                      )}
                      <SecondaryButton
                        disabled={isSaving}
                        onClick={() => void handleUnitSettingUpdate(settingKey)}
                      >
                        {isSaving ? t('common.loading') : t('common.save')}
                      </SecondaryButton>
                    </div>
                  </div>
                );
              })}
            </div>

            {(() => {
              const videoSettings = parseVideoPricingSettingsFromMap(draftUnitSettings);
              const sfxPricing = getSfxPricing(videoSettings);
              const sfxMarginStats = computeEffectiveMargin({
                creditsPerSec: sfxPricing.creditsPerSec,
                wholesaleUsdPerSec: sfxPricing.wholesaleUsdPerSec,
                retryBuffer: 1,
                creditValueXaf: videoSettings.credit_value_xaf,
                usdToXaf: videoSettings.usd_to_xaf,
              });
              const voicePricing = getPremiumVoiceElevenPricing(videoSettings);
              const voiceMarginStats = computeEffectiveMargin({
                creditsPerSec: voicePricing.creditsPerSec,
                wholesaleUsdPerSec: voicePricing.wholesaleUsdPerSec,
                retryBuffer: 1,
                creditValueXaf: videoSettings.credit_value_xaf,
                usdToXaf: videoSettings.usd_to_xaf,
              });
              const renderMarginBadge = (configuredMargin: number, effectiveMargin: number) => {
                const belowFloor =
                  configuredMargin < MIN_MARGIN_FLOOR || effectiveMargin < MIN_MARGIN_FLOOR;
                const belowWarn =
                  configuredMargin < VIDEO_MARGIN_WARNING_THRESHOLD ||
                  effectiveMargin < VIDEO_MARGIN_WARNING_THRESHOLD;
                const cls = belowFloor
                  ? 'bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300'
                  : belowWarn
                    ? 'bg-amber-100 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200'
                    : 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80]';
                const statusText = belowFloor
                  ? t('admin.videoMarginBelowFloor')
                  : belowWarn
                    ? t('admin.videoMarginWarning')
                    : t('admin.videoMarginHealthy');
                return (
                  <div>
                    <span className={`inline-block px-2 py-0.5 rounded-md font-mono text-xs font-bold tabular-nums ${cls}`}>
                      {effectiveMargin.toFixed(2)}x
                    </span>
                    <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] mt-1">
                      {statusText}
                    </p>
                  </div>
                );
              };

              return (
                <div className="pt-4 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h3 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {t('admin.videoAudioHeading')}
                      </h3>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('admin.videoAudioSubheading')}
                      </p>
                    </div>
                  </div>

                  {/* Admin-only video_enabled toggle */}
                  <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] p-4 flex flex-wrap items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {t('admin.videoToggleLabel')}
                      </p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('admin.videoToggleDesc')}
                      </p>
                    </div>
                    <div className="flex items-center gap-2.5">
                      {savedPricingKey === 'video_enabled' && (
                        <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                          {t('admin.savedBadge')}
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={savingPricingKey === 'video_enabled'}
                        onClick={() =>
                          void handleStringSettingUpdate(
                            'video_enabled',
                            videoSettings.video_enabled ? 'false' : 'true',
                          )
                        }
                        className={`min-h-[40px] px-4 rounded-xl border text-xs font-semibold transition-colors ${
                          videoSettings.video_enabled
                            ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                            : 'bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                        }`}
                      >
                        {videoSettings.video_enabled
                          ? t('admin.videoToggleOn')
                          : t('admin.videoToggleOff')}
                      </button>
                    </div>
                  </div>

                  {/* Phase 5 Audio Add-ons Flags & Commercial Terms Guard */}
                  <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] p-4 space-y-3">
                    <p className="text-xs font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('admin.addonsFlagsTitle')}
                    </p>

                    <label className="flex items-start gap-2.5 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={videoSettings.premium_voice_terms_confirmed}
                        disabled={savingPricingKey === 'premium_voice_terms_confirmed'}
                        onChange={(e) =>
                          void handleStringSettingUpdate(
                            'premium_voice_terms_confirmed',
                            e.target.checked ? 'true' : 'false',
                          )
                        }
                        className="mt-0.5 rounded border-[#EAE7E3] dark:border-[#2D2724] accent-[#E85C3A]"
                      />
                      <span>{t('admin.premiumVoiceTermsLabel')}</span>
                    </label>

                    {!videoSettings.premium_voice_terms_confirmed && (
                      <p className="text-[11px] text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 rounded-lg px-2.5 py-1.5">
                        {t('admin.premiumVoiceTermsWarning')}
                      </p>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                      <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]">
                        <span className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('admin.premiumVoiceEnabledLabel')}
                        </span>
                        <button
                          type="button"
                          disabled={
                            !videoSettings.premium_voice_terms_confirmed ||
                            savingPricingKey === 'premium_voice_enabled'
                          }
                          onClick={() =>
                            void handleStringSettingUpdate(
                              'premium_voice_enabled',
                              videoSettings.premium_voice_enabled ? 'false' : 'true',
                            )
                          }
                          className={`min-h-[34px] px-3 rounded-lg border text-xs font-semibold transition-colors disabled:opacity-45 ${
                            videoSettings.premium_voice_enabled
                              ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                              : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                          }`}
                        >
                          {videoSettings.premium_voice_enabled ? t('admin.videoToggleOn') : 'Off'}
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]">
                        <span className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('admin.sfxEnabledLabel')}
                        </span>
                        <button
                          type="button"
                          disabled={savingPricingKey === 'sfx_enabled'}
                          onClick={() =>
                            void handleStringSettingUpdate(
                              'sfx_enabled',
                              videoSettings.sfx_enabled ? 'false' : 'true',
                            )
                          }
                          className={`min-h-[34px] px-3 rounded-lg border text-xs font-semibold transition-colors ${
                            videoSettings.sfx_enabled
                              ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                              : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                          }`}
                        >
                          {videoSettings.sfx_enabled ? t('admin.videoToggleOn') : 'Off'}
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]">
                        <span className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('admin.sfxApplyAnimatedLabel')}
                        </span>
                        <button
                          type="button"
                          disabled={savingPricingKey === 'sfx_apply_to_animated_scenes'}
                          onClick={() =>
                            void handleStringSettingUpdate(
                              'sfx_apply_to_animated_scenes',
                              videoSettings.sfx_apply_to_animated_scenes ? 'false' : 'true',
                            )
                          }
                          className={`min-h-[34px] px-3 rounded-lg border text-xs font-semibold transition-colors ${
                            videoSettings.sfx_apply_to_animated_scenes
                              ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                              : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                          }`}
                        >
                          {videoSettings.sfx_apply_to_animated_scenes ? t('admin.videoToggleOn') : 'Off'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Per-tier Video + Audio Margin & Computed Credits Table */}
                  <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-x-auto">
                    <table className="w-full text-sm text-left">
                      <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                        <tr>
                          <th className="p-4">{t('admin.videoColTier')}</th>
                          <th className="p-4">{t('admin.videoColWholesale')}</th>
                          <th className="p-4">{t('admin.videoColMargin')}</th>
                          <th className="p-4">{t('admin.videoColComputedRate')}</th>
                          <th className="p-4">{t('admin.videoColEffectiveMargin')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                        {VIDEO_TIERS.map((tierId) => {
                          const pricing = getVideoTierPricing(tierId, videoSettings);
                          const costKey = pricing.spec.costSettingKey;
                          const marginKey = pricing.spec.marginSettingKey;
                          const rawCost =
                            draftUnitSettings[costKey] ?? String(pricing.wholesaleUsdPerSec);
                          const rawMargin =
                            draftUnitSettings[marginKey] ?? String(pricing.margin);
                          return (
                            <tr key={tierId}>
                              <td className="p-4 align-top">
                                <p className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                                  {pricing.spec.label}
                                </p>
                                <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">
                                  {pricing.spec.modelName}
                                </p>
                              </td>
                              <td className="p-4 align-top">
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="number"
                                    step="0.001"
                                    min={0}
                                    value={rawCost}
                                    onChange={(e) => {
                                      setSavedPricingKey(null);
                                      setDraftUnitSettings((prev) => ({
                                        ...prev,
                                        [costKey]: e.target.value,
                                      }));
                                    }}
                                    className="w-24 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                                  />
                                  <SecondaryButton
                                    disabled={savingPricingKey === costKey}
                                    onClick={() => void handleUnitSettingUpdate(costKey)}
                                  >
                                    {savingPricingKey === costKey
                                      ? t('common.loading')
                                      : t('common.save')}
                                  </SecondaryButton>
                                </div>
                                {savedPricingKey === costKey && (
                                  <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                                    {t('admin.savedBadge')}
                                  </span>
                                )}
                              </td>
                              <td className="p-4 align-top">
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="number"
                                    step="0.1"
                                    min={0}
                                    value={rawMargin}
                                    onChange={(e) => {
                                      setSavedPricingKey(null);
                                      setDraftUnitSettings((prev) => ({
                                        ...prev,
                                        [marginKey]: e.target.value,
                                      }));
                                    }}
                                    className="w-20 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                                  />
                                  <SecondaryButton
                                    disabled={savingPricingKey === marginKey}
                                    onClick={() => void handleUnitSettingUpdate(marginKey)}
                                  >
                                    {savingPricingKey === marginKey
                                      ? t('common.loading')
                                      : t('common.save')}
                                  </SecondaryButton>
                                </div>
                                {savedPricingKey === marginKey && (
                                  <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                                    {t('admin.savedBadge')}
                                  </span>
                                )}
                              </td>
                              <td className="p-4 align-top font-mono text-xs font-semibold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                                {t('admin.videoRatePerSec', {
                                  credits: String(pricing.creditsPerSec),
                                })}
                              </td>
                              <td className="p-4 align-top">
                                {renderMarginBadge(
                                  Number(rawMargin) || pricing.margin,
                                  pricing.effectiveMargin,
                                )}
                              </td>
                            </tr>
                          );
                        })}

                        {/* SFX row */}
                        <tr>
                          <td className="p-4 align-top">
                            <p className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t('admin.videoAudioSfxLabel')}
                            </p>
                            <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">
                              USD / sec
                            </p>
                          </td>
                          <td className="p-4 align-top">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                step="0.0005"
                                min={0}
                                value={
                                  draftUnitSettings.api_cost_sfx_usd_per_sec ??
                                  String(sfxPricing.wholesaleUsdPerSec)
                                }
                                onChange={(e) => {
                                  setSavedPricingKey(null);
                                  setDraftUnitSettings((prev) => ({
                                    ...prev,
                                    api_cost_sfx_usd_per_sec: e.target.value,
                                  }));
                                }}
                                className="w-24 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                              />
                              <SecondaryButton
                                disabled={savingPricingKey === 'api_cost_sfx_usd_per_sec'}
                                onClick={() =>
                                  void handleUnitSettingUpdate('api_cost_sfx_usd_per_sec')
                                }
                              >
                                {savingPricingKey === 'api_cost_sfx_usd_per_sec'
                                  ? t('common.loading')
                                  : t('common.save')}
                              </SecondaryButton>
                            </div>
                            {savedPricingKey === 'api_cost_sfx_usd_per_sec' && (
                              <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                          </td>
                          <td className="p-4 align-top">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                step="0.1"
                                min={0}
                                value={
                                  draftUnitSettings.sfx_margin ?? String(sfxPricing.margin)
                                }
                                onChange={(e) => {
                                  setSavedPricingKey(null);
                                  setDraftUnitSettings((prev) => ({
                                    ...prev,
                                    sfx_margin: e.target.value,
                                  }));
                                }}
                                className="w-20 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                              />
                              <SecondaryButton
                                disabled={savingPricingKey === 'sfx_margin'}
                                onClick={() => void handleUnitSettingUpdate('sfx_margin')}
                              >
                                {savingPricingKey === 'sfx_margin'
                                  ? t('common.loading')
                                  : t('common.save')}
                              </SecondaryButton>
                            </div>
                            {savedPricingKey === 'sfx_margin' && (
                              <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                          </td>
                          <td className="p-4 align-top font-mono text-xs font-semibold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                            {t('admin.videoFracRatePerSec', {
                              rate: sfxPricing.creditsPerSec.toFixed(2),
                            })}
                          </td>
                          <td className="p-4 align-top">
                            {renderMarginBadge(
                              Number(draftUnitSettings.sfx_margin) || sfxPricing.margin,
                              sfxMarginStats.effectiveMargin,
                            )}
                          </td>
                        </tr>

                        {/* ElevenLabs Eleven v3 row */}
                        <tr>
                          <td className="p-4 align-top">
                            <p className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t('admin.videoAudioVoiceLabel')}
                            </p>
                            <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">
                              USD / 1k chars
                            </p>
                          </td>
                          <td className="p-4 align-top">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                step="0.005"
                                min={0}
                                value={
                                  draftUnitSettings.api_cost_voice_eleven_v3_per_1k_chars_usd ??
                                  String(voicePricing.wholesaleUsdPer1kChars)
                                }
                                onChange={(e) => {
                                  setSavedPricingKey(null);
                                  setDraftUnitSettings((prev) => ({
                                    ...prev,
                                    api_cost_voice_eleven_v3_per_1k_chars_usd: e.target.value,
                                  }));
                                }}
                                className="w-24 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                              />
                              <SecondaryButton
                                disabled={
                                  savingPricingKey ===
                                  'api_cost_voice_eleven_v3_per_1k_chars_usd'
                                }
                                onClick={() =>
                                  void handleUnitSettingUpdate(
                                    'api_cost_voice_eleven_v3_per_1k_chars_usd',
                                  )
                                }
                              >
                                {savingPricingKey ===
                                'api_cost_voice_eleven_v3_per_1k_chars_usd'
                                  ? t('common.loading')
                                  : t('common.save')}
                              </SecondaryButton>
                            </div>
                            {savedPricingKey ===
                              'api_cost_voice_eleven_v3_per_1k_chars_usd' && (
                              <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                          </td>
                          <td className="p-4 align-top">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                step="0.1"
                                min={0}
                                value={
                                  draftUnitSettings.voice_eleven_v3_margin ??
                                  String(voicePricing.margin)
                                }
                                onChange={(e) => {
                                  setSavedPricingKey(null);
                                  setDraftUnitSettings((prev) => ({
                                    ...prev,
                                    voice_eleven_v3_margin: e.target.value,
                                  }));
                                }}
                                className="w-20 min-h-[38px] px-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs tabular-nums"
                              />
                              <SecondaryButton
                                disabled={savingPricingKey === 'voice_eleven_v3_margin'}
                                onClick={() =>
                                  void handleUnitSettingUpdate('voice_eleven_v3_margin')
                                }
                              >
                                {savingPricingKey === 'voice_eleven_v3_margin'
                                  ? t('common.loading')
                                  : t('common.save')}
                              </SecondaryButton>
                            </div>
                            {savedPricingKey === 'voice_eleven_v3_margin' && (
                              <span className="text-[11px] font-semibold text-[#16A34A] dark:text-[#4ADE80] block mt-1">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                          </td>
                          <td className="p-4 align-top font-mono text-xs font-semibold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                            <span>
                              {t('admin.videoFracRatePerMin', {
                                rate: voicePricing.creditsPerMinute.toFixed(1),
                              })}
                            </span>
                            <span className="block text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                              {t('admin.videoFracRatePerSec', {
                                rate: voicePricing.creditsPerSec.toFixed(2),
                              })}
                            </span>
                          </td>
                          <td className="p-4 align-top">
                            {renderMarginBadge(
                              Number(draftUnitSettings.voice_eleven_v3_margin) ||
                                voicePricing.margin,
                              voiceMarginStats.effectiveMargin,
                            )}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>

                  {/* Additional Video/Audio numeric limits & Gemini thinking/model settings */}
                  <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                    <div className="p-4">
                      <p className="text-xs font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('admin.videoConfigGroupTitle')}
                      </p>
                    </div>
                    {[
                      { key: 'video_retry_buffer', step: '0.05' },
                      { key: 'video_max_duration_seconds', step: '1' },
                      { key: 'video_animated_fraction', step: '0.01' },
                      { key: 'video_free_clip_seconds', step: '1' },
                      { key: 'video_free_clips_per_account_month', step: '1' },
                      { key: 'video_free_monthly_budget_usd', step: '1' },
                      { key: 'video_plan_credits_flat', step: '1' },
                      { key: 'video_plan_free_monthly_cap', step: '1' },
                      { key: 'enhance_prompt_free_monthly_cap', step: '1' },
                      { key: 'sfx_min_credits', step: '1' },
                      { key: 'sfx_seconds_per_scene', step: '1' },
                      { key: 'sfx_mix_db', step: '1' },
                      { key: 'admin_audio_test_usd_cap', step: '0.1' },
                      { key: 'voice_eleven_v3_chars_per_minute', step: '50' },
                    ].map(({ key: settingKey, step }) => {
                      const val = draftUnitSettings[settingKey] ?? '';
                      const isSaving = savingPricingKey === settingKey;
                      const isSaved = savedPricingKey === settingKey;
                      const planStats =
                        settingKey === 'video_plan_credits_flat'
                          ? computeVideoPlanMarginStats(
                              {
                                ...videoSettings,
                                video_plan_credits_flat:
                                  Number(val) || videoSettings.video_plan_credits_flat,
                              },
                              Number(draftUnitSettings.api_cost_script_per_chapter_usd) ||
                                DEFAULT_ADMIN_UNIT_COSTS.api_cost_script_per_chapter_usd,
                            )
                          : null;
                      return (
                        <div
                          key={settingKey}
                          className="p-4 flex flex-wrap items-center justify-between gap-4"
                        >
                          <div>
                            <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t(`admin.setting_${settingKey}`)}
                            </p>
                            <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                              {settingKey}
                            </p>
                            {planStats && (
                              <p
                                className={`text-[11px] font-mono mt-0.5 ${
                                  planStats.belowFloor
                                    ? 'text-red-700 dark:text-red-300 font-semibold'
                                    : 'text-[#15803D] dark:text-[#4ADE80]'
                                }`}
                              >
                                {t('admin.videoPlanMarginHint', {
                                  minCredits: planStats.minCreditsFloor,
                                  margin: planStats.effectiveMargin.toFixed(2),
                                })}
                                {planStats.belowFloor ? ` — ${t('admin.videoMarginBelowFloor')}` : ''}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-2.5">
                            <input
                              type="number"
                              step={step}
                              value={val}
                              onChange={(e) => {
                                setSavedPricingKey(null);
                                setDraftUnitSettings((prev) => ({
                                  ...prev,
                                  [settingKey]: e.target.value,
                                }));
                              }}
                              className="w-28 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-sm tabular-nums"
                            />
                            {isSaved && (
                              <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                            <SecondaryButton
                              disabled={isSaving}
                              onClick={() => void handleUnitSettingUpdate(settingKey)}
                            >
                              {isSaving ? t('common.loading') : t('common.save')}
                            </SecondaryButton>
                          </div>
                        </div>
                      );
                    })}

                    <div className="p-4">
                      <p className="text-xs font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('admin.videoTextModelsGroupTitle')}
                      </p>
                    </div>
                    {(
                      [
                        'thinking_level_free',
                        'thinking_level_paid',
                        'thinking_level_pro',
                      ] as const
                    ).map((thinkingKey) => {
                      const val =
                        draftUnitSettings[thinkingKey] ?? videoSettings[thinkingKey];
                      const isSaving = savingPricingKey === thinkingKey;
                      const isSaved = savedPricingKey === thinkingKey;
                      return (
                        <div
                          key={thinkingKey}
                          className="p-4 flex flex-wrap items-center justify-between gap-4"
                        >
                          <div>
                            <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t(`admin.setting_${thinkingKey}`)}
                            </p>
                            <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                              {thinkingKey}
                            </p>
                          </div>
                          <div className="flex items-center gap-2.5">
                            <select
                              value={val}
                              disabled={isSaving}
                              onChange={(e) =>
                                void handleStringSettingUpdate(thinkingKey, e.target.value)
                              }
                              className="min-h-[40px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                            >
                              <option value="minimal">minimal</option>
                              <option value="low">low</option>
                              <option value="medium">medium</option>
                              <option value="high">high</option>
                            </select>
                            {isSaved && (
                              <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    <div className="p-4 flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('admin.setting_script_model_pro')}
                        </p>
                        <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                          script_model_pro
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <input
                          type="text"
                          value={
                            draftUnitSettings.script_model_pro ??
                            videoSettings.script_model_pro
                          }
                          onChange={(e) => {
                            setSavedPricingKey(null);
                            setDraftUnitSettings((prev) => ({
                              ...prev,
                              script_model_pro: e.target.value,
                            }));
                          }}
                          className="w-44 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs"
                        />
                        {savedPricingKey === 'script_model_pro' && (
                          <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                            {t('admin.savedBadge')}
                          </span>
                        )}
                        <SecondaryButton
                          disabled={savingPricingKey === 'script_model_pro'}
                          onClick={() =>
                            void handleStringSettingUpdate(
                              'script_model_pro',
                              draftUnitSettings.script_model_pro ??
                                videoSettings.script_model_pro,
                            )
                          }
                        >
                          {savingPricingKey === 'script_model_pro'
                            ? t('common.loading')
                            : t('common.save')}
                        </SecondaryButton>
                      </div>
                    </div>

                    <div className="p-4 flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('admin.setting_ref_analysis_model')}
                        </p>
                        <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                          ref_analysis_model
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <input
                          type="text"
                          value={
                            draftUnitSettings.ref_analysis_model ??
                            videoSettings.ref_analysis_model
                          }
                          onChange={(e) => {
                            setSavedPricingKey(null);
                            setDraftUnitSettings((prev) => ({
                              ...prev,
                              ref_analysis_model: e.target.value,
                            }));
                          }}
                          className="w-44 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs"
                        />
                        {savedPricingKey === 'ref_analysis_model' && (
                          <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                            {t('admin.savedBadge')}
                          </span>
                        )}
                        <SecondaryButton
                          disabled={savingPricingKey === 'ref_analysis_model'}
                          onClick={() =>
                            void handleStringSettingUpdate(
                              'ref_analysis_model',
                              draftUnitSettings.ref_analysis_model ??
                                videoSettings.ref_analysis_model,
                            )
                          }
                        >
                          {savingPricingKey === 'ref_analysis_model'
                            ? t('common.loading')
                            : t('common.save')}
                        </SecondaryButton>
                      </div>
                    </div>

                    <div className="p-4">
                      <p className="text-xs font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('admin.ugcSettingsGroupTitle')}
                      </p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">
                        {t('admin.ugcSettingsGroupDesc')}
                      </p>
                    </div>

                    <div className="p-4 flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('admin.setting_ugc_enabled')}
                        </p>
                        <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                          ugc_enabled
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5">
                        {savedPricingKey === 'ugc_enabled' && (
                          <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                            {t('admin.savedBadge')}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={savingPricingKey === 'ugc_enabled'}
                          onClick={() =>
                            void handleStringSettingUpdate(
                              'ugc_enabled',
                              videoSettings.ugc_enabled ? 'false' : 'true',
                            )
                          }
                          className={`min-h-[40px] px-4 rounded-xl border text-xs font-semibold transition-colors ${
                            videoSettings.ugc_enabled
                              ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                              : 'bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                          }`}
                        >
                          {videoSettings.ugc_enabled
                            ? t('admin.videoToggleOn')
                            : t('admin.videoToggleOff')}
                        </button>
                      </div>
                    </div>

                    {(
                      [
                        { key: 'ugc_plan_credits', step: '1' },
                        { key: 'ugc_concurrent_jobs_per_user', step: '1' },
                        { key: 'ugc_max_project_credits_cap', step: '50' },
                        { key: 'ugc_analyses_per_user_per_day', step: '1' },
                        { key: 'ugc_fallback_refund_pct', step: '5' },
                        { key: 'api_cost_video_lite_silent_usd_per_sec', step: '0.005' },
                        { key: 'ugc_max_photos', step: '1' },
                        { key: 'ugc_max_duration_seconds', step: '1' },
                        { key: 'ugc_variants_max', step: '1' },
                        { key: 'ugc_retry_buffer_image', step: '0.05' },
                        { key: 'ugc_retry_buffer_video', step: '0.05' },
                        { key: 'ugc_qa_pass_score', step: '1' },
                        { key: 'ugc_max_auto_retries', step: '1' },
                        { key: 'ugc_min_photo_px', step: '50' },
                      ] as const
                    ).map(({ key: ugcNumKey, step }) => {
                      const val =
                        draftUnitSettings[ugcNumKey] ?? String(videoSettings[ugcNumKey]);
                      const isSaving = savingPricingKey === ugcNumKey;
                      const isSaved = savedPricingKey === ugcNumKey;
                      const minPlanFloor =
                        ugcNumKey === 'ugc_plan_credits'
                          ? computeUgcPlanMinCreditsFloor({
                              creditValueXaf: videoSettings.credit_value_xaf,
                              usdToXaf: videoSettings.usd_to_xaf,
                              apiCostScriptPerChapterUsd: Number(
                                draftUnitSettings.api_cost_script_per_chapter_usd ?? 0.003,
                              ),
                              apiCostRefAnalysisUsd: Number(
                                draftUnitSettings.api_cost_ref_analysis_usd ?? 0.002,
                              ),
                            })
                          : null;
                      return (
                        <div
                          key={ugcNumKey}
                          className="p-4 flex flex-wrap items-center justify-between gap-4"
                        >
                          <div>
                            <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t(`admin.setting_${ugcNumKey}`)}
                            </p>
                            <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                              {ugcNumKey}
                              {minPlanFloor !== null ? ` · min floor: ${minPlanFloor} cr (1.8x)` : ''}
                            </p>
                          </div>
                          <div className="flex items-center gap-2.5">
                            <input
                              type="number"
                              step={step}
                              value={val}
                              onChange={(e) => {
                                setSavedPricingKey(null);
                                setDraftUnitSettings((prev) => ({
                                  ...prev,
                                  [ugcNumKey]: e.target.value,
                                }));
                              }}
                              className="w-28 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-sm tabular-nums"
                            />
                            {isSaved && (
                              <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                            <SecondaryButton
                              disabled={isSaving}
                              onClick={() => void handleUnitSettingUpdate(ugcNumKey)}
                            >
                              {isSaving ? t('common.loading') : t('common.save')}
                            </SecondaryButton>
                          </div>
                        </div>
                      );
                    })}

                    {(
                      [
                        {
                          key: 'pro_plan_codes',
                          fallback: JSON.stringify(videoSettings.pro_plan_codes),
                        },
                        {
                          key: 'ugc_blocked_categories',
                          fallback: JSON.stringify(videoSettings.ugc_blocked_categories),
                        },
                      ] as const
                    ).map(({ key: jsonKey, fallback }) => {
                      const val = draftUnitSettings[jsonKey] ?? fallback;
                      const isSaving = savingPricingKey === jsonKey;
                      const isSaved = savedPricingKey === jsonKey;
                      return (
                        <div
                          key={jsonKey}
                          className="p-4 flex flex-wrap items-start justify-between gap-4"
                        >
                          <div className="max-w-md">
                            <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t(`admin.setting_${jsonKey}`)}
                            </p>
                            <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                              {jsonKey}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2.5">
                            <input
                              type="text"
                              value={val}
                              onChange={(e) => {
                                setSavedPricingKey(null);
                                setDraftUnitSettings((prev) => ({
                                  ...prev,
                                  [jsonKey]: e.target.value,
                                }));
                              }}
                              className="w-72 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] font-mono text-xs"
                            />
                            {isSaved && (
                              <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                                {t('admin.savedBadge')}
                              </span>
                            )}
                            <SecondaryButton
                              disabled={isSaving}
                              onClick={() => void handleStringSettingUpdate(jsonKey, val)}
                            >
                              {isSaving ? t('common.loading') : t('common.save')}
                            </SecondaryButton>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Phase 5 Audio Provider Diagnostics (Dry-run by default) */}
                  <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <h4 className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {t('admin.audioDiagnosticsTitle')}
                      </h4>
                      <label className="inline-flex items-center gap-2 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={audioConfirmSpend}
                          onChange={(e) => setAudioConfirmSpend(e.target.checked)}
                          className="rounded border-[#EAE7E3] dark:border-[#2D2724] accent-[#E85C3A]"
                        />
                        <span>{t('admin.audioConfirmSpendLabel')}</span>
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <SecondaryButton
                        disabled={audioDiagBusy !== null}
                        onClick={() => void handleAudioTestVoice()}
                      >
                        {audioDiagBusy === 'voice'
                          ? t('common.loading')
                          : t('admin.audioTestVoiceButton')}
                      </SecondaryButton>
                      <SecondaryButton
                        disabled={audioDiagBusy !== null}
                        onClick={() => void handleAudioTestSfx()}
                      >
                        {audioDiagBusy === 'sfx'
                          ? t('common.loading')
                          : t('admin.audioTestSfxButton')}
                      </SecondaryButton>
                    </div>
                    {audioDiagResult && (
                      <div
                        className={`rounded-xl p-3 text-xs border ${
                          audioDiagResult.ok
                            ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                            : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-300'
                        }`}
                      >
                        {audioDiagResult.message}
                      </div>
                    )}
                  </div>

                  {/* Phase 5 Premium Voices JSON Catalog Editor */}
                  <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h4 className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('admin.premiumVoicesEditorTitle')}
                        </h4>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                          {t('admin.premiumVoicesEditorSubheading')}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {savedPricingKey === 'premium_voices' && (
                          <span className="text-xs font-semibold text-[#16A34A] dark:text-[#4ADE80]">
                            {t('admin.savedBadge')}
                          </span>
                        )}
                        <SecondaryButton
                          disabled={savingPricingKey === 'premium_voices'}
                          onClick={() => void handleSavePremiumVoices()}
                        >
                          {savingPricingKey === 'premium_voices'
                            ? t('common.loading')
                            : t('common.save')}
                        </SecondaryButton>
                      </div>
                    </div>

                    {audioSampleResult && (
                      <div
                        className={`rounded-xl p-2.5 text-xs border ${
                          audioSampleResult.ok
                            ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                            : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-300'
                        }`}
                      >
                        {audioSampleResult.message}
                      </div>
                    )}

                    <div className="overflow-x-auto">
                      <table className="w-full text-xs text-left">
                        <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]">
                          <tr>
                            <th className="py-2 pr-2">{t('admin.premiumVoiceColVoice')}</th>
                            <th className="py-2 px-2">{t('admin.premiumVoiceColLanguage')}</th>
                            <th className="py-2 px-2">{t('admin.premiumVoiceColAccent')}</th>
                            <th className="py-2 px-2">{t('admin.premiumVoiceColCategory')}</th>
                            <th className="py-2 px-2">{t('admin.premiumVoiceColEnabled')}</th>
                            <th className="py-2 pl-2">{t('admin.premiumVoiceColSample')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                          {premiumVoicesDraft.map((pv, idx) => (
                            <tr key={pv.id}>
                              <td className="py-2 pr-2 space-y-1">
                                <input
                                  type="text"
                                  value={pv.label}
                                  maxLength={100}
                                  onChange={(e) => {
                                    const next = [...premiumVoicesDraft];
                                    next[idx] = { ...next[idx], label: e.target.value };
                                    setPremiumVoicesDraft(next);
                                  }}
                                  className="w-40 min-h-[32px] px-2 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6]"
                                />
                                <select
                                  value={pv.fal_voice}
                                  onChange={(e) => {
                                    const next = [...premiumVoicesDraft];
                                    next[idx] = { ...next[idx], fal_voice: e.target.value };
                                    setPremiumVoicesDraft(next);
                                  }}
                                  className="block w-40 min-h-[28px] px-2 rounded-lg bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2]"
                                >
                                  {FAL_ELEVEN_V3_PRESET_VOICES.map((preset) => (
                                    <option key={preset} value={preset}>
                                      {preset}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-2 px-2">
                                <input
                                  type="text"
                                  value={pv.language_code}
                                  maxLength={2}
                                  onChange={(e) => {
                                    const next = [...premiumVoicesDraft];
                                    next[idx] = {
                                      ...next[idx],
                                      language_code: e.target.value.toLowerCase(),
                                    };
                                    setPremiumVoicesDraft(next);
                                  }}
                                  className="w-12 min-h-[32px] px-2 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] font-mono text-[#1C1917] dark:text-[#FAF8F6]"
                                />
                              </td>
                              <td className="py-2 px-2">
                                <input
                                  type="text"
                                  value={pv.accent}
                                  maxLength={60}
                                  onChange={(e) => {
                                    const next = [...premiumVoicesDraft];
                                    next[idx] = { ...next[idx], accent: e.target.value };
                                    setPremiumVoicesDraft(next);
                                  }}
                                  className="w-24 min-h-[32px] px-2 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6]"
                                />
                              </td>
                              <td className="py-2 px-2">
                                <select
                                  value={pv.category}
                                  onChange={(e) => {
                                    const next = [...premiumVoicesDraft];
                                    next[idx] = {
                                      ...next[idx],
                                      category:
                                        e.target.value === 'african_regional'
                                          ? 'african_regional'
                                          : 'premium',
                                    };
                                    setPremiumVoicesDraft(next);
                                  }}
                                  className="min-h-[32px] px-2 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6]"
                                >
                                  <option value="premium">premium</option>
                                  <option value="african_regional">african_regional</option>
                                </select>
                              </td>
                              <td className="py-2 px-2">
                                <input
                                  type="checkbox"
                                  checked={pv.enabled}
                                  onChange={(e) => {
                                    const next = [...premiumVoicesDraft];
                                    next[idx] = { ...next[idx], enabled: e.target.checked };
                                    setPremiumVoicesDraft(next);
                                  }}
                                  className="rounded border-[#EAE7E3] dark:border-[#2D2724] accent-[#E85C3A]"
                                />
                              </td>
                              <td className="py-2 pl-2">
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`text-[11px] font-medium ${
                                      pv.sample_ref
                                        ? 'text-[#15803D] dark:text-[#4ADE80]'
                                        : 'text-[#6B6560] dark:text-[#B0A8A2]'
                                    }`}
                                  >
                                    {pv.sample_ref ? 'Stored' : 'None'}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={audioSampleBusyId === pv.id}
                                    onClick={() => void handleGeneratePremiumVoiceSample(pv.id)}
                                    className="px-2.5 py-1 rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[11px] font-medium text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#E85C3A] transition-colors disabled:opacity-50"
                                  >
                                    {audioSampleBusyId === pv.id
                                      ? t('common.loading')
                                      : audioConfirmSpend
                                        ? t('admin.premiumVoiceGenerateSample')
                                        : t('admin.premiumVoiceSampleDryRun')}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Video Margin Summary reading video_cost_ledger */}
                  <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                    <h4 className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('admin.videoLedgerSummaryTitle')}
                    </h4>
                    {!data.videoCostSummary || data.videoCostSummary.total_entries === 0 ? (
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('admin.videoLedgerEmpty')}
                      </p>
                    ) : (
                      <div className="space-y-3">
                        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
                          <div>
                            <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                              {t('admin.videoLedgerEntries')}
                            </span>
                            <span className="font-mono font-bold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                              {data.videoCostSummary.total_entries}
                            </span>
                          </div>
                          <div>
                            <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                              {t('admin.videoLedgerSeconds')}
                            </span>
                            <span className="font-mono font-bold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                              {data.videoCostSummary.total_billed_seconds}s
                            </span>
                          </div>
                          <div>
                            <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                              {t('admin.videoLedgerWholesale')}
                            </span>
                            <span className="font-mono font-bold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                              ${data.videoCostSummary.total_wholesale_usd.toFixed(4)}
                            </span>
                          </div>
                          <div>
                            <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                              {t('admin.videoLedgerRefunded')}
                            </span>
                            <span className="font-mono font-bold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                              {data.videoCostSummary.total_credits_refunded ?? 0} cr
                            </span>
                          </div>
                          <div>
                            <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                              {t('admin.videoLedgerMargin')}
                            </span>
                            <span className="font-mono font-bold text-[#15803D] dark:text-[#4ADE80] tabular-nums">
                              {formatXaf(data.videoCostSummary.net_margin_xaf)} (
                              {data.videoCostSummary.margin_pct}%)
                            </span>
                          </div>
                        </div>

                        {data.videoCostSummary.by_kind && data.videoCostSummary.by_kind.length > 0 && (
                          <div className="pt-2 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-1.5">
                            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                              {t('admin.videoLedgerByKindTitle')}
                            </p>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                              {data.videoCostSummary.by_kind.map((k) => {
                                const knownKinds = new Set([
                                  'plan',
                                  'voice',
                                  'clip',
                                  'keyframe',
                                  'sfx',
                                  'ugc_plan',
                                  'ugc_keyframe',
                                  'ugc_clip',
                                  'ugc_voice',
                                  'ugc_render',
                                  'ugc_sfx',
                                ]);
                                const kindLabel = knownKinds.has(k.kind)
                                  ? `${t(`admin.videoLedgerKind_${k.kind}`)} (${k.kind})`
                                  : k.kind;
                                return (
                                  <div
                                    key={k.kind}
                                    className="px-3 py-2 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-2"
                                  >
                                    <span className="font-mono font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                                      {kindLabel} ({k.entries})
                                    </span>
                                    <span className="font-mono text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                                      ${k.wholesale_usd.toFixed(4)} · {k.credits_charged}cr
                                      {k.credits_refunded > 0 ? ` (-${k.credits_refunded}cr)` : ''}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}
          </section>

          <section className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('admin.marginSimulatorHeading')}
              </h2>
              <PrimaryButton onClick={() => void handleRunMarginSim()} loading={simBusy}>
                {t('admin.marginSimulatorHeading')}
              </PrimaryButton>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <TextInput
                id="sim-mins"
                type="text"
                inputMode="text"
                placeholder="15s, 1m 30s, 5m"
                label={t('admin.simDurationLabel')}
                value={simDurationInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setSimDurationInput(val);
                  const parsed = parseDurationInput(val);
                  if (parsed !== null && parsed >= 15) {
                    setSimDurationSeconds(clampDurationSeconds(parsed).durationSeconds);
                  }
                }}
                onBlur={() => {
                  const parsed = parseDurationInput(simDurationInput);
                  const resolved = clampDurationSeconds(parsed ?? simDurationSeconds).durationSeconds;
                  setSimDurationSeconds(resolved);
                  setSimDurationInput(formatDurationReadable(resolved));
                }}
              />
              <SelectField
                id="sim-ratio"
                label={t('wizard.reviewAspectLabel')}
                value={simRatio}
                onChange={(e) => setSimRatio(e.target.value as AspectRatio)}
              >
                <option value="9:16">9:16</option>
                <option value="16:9">16:9</option>
              </SelectField>
              <SelectField
                id="sim-density"
                label={t('wizard.densityHeading')}
                value={simDensity}
                onChange={(e) => setSimDensity(e.target.value as VisualDensity)}
              >
                <option value="rich">{t('wizard.densityRich')}</option>
                <option value="balanced">{t('wizard.densityBalanced')}</option>
                <option value="economy">{t('wizard.densityEconomy')}</option>
              </SelectField>
            </div>
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
                <input
                  type="checkbox"
                  checked={simTalking}
                  onChange={(e) => setSimTalking(e.target.checked)}
                  className="w-4 h-4 accent-[#E5540A]"
                />
                <span>{t('wizard.lipsyncHeading')}</span>
              </label>
              {simTalking && (
                <select
                  aria-label={t('wizard.lipsyncModelLabel')}
                  value={simLipSyncModel}
                  onChange={(e) => setSimLipSyncModel(normalizeLipSyncModelId(e.target.value))}
                  className="min-h-[38px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                >
                  {LIPSYNC_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {simResult?.admin_cost_estimate && (
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5 text-xs">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div>
                    <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                      {t('wizard.breakdownTotal')}
                    </span>
                    <span className="font-mono font-bold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                      {simResult.quote.total} cr ({simResult.quote.scene_count} scenes)
                    </span>
                  </div>
                  <div>
                    <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                      {t('wizard.adminEstApiCost')}
                    </span>
                    <span className="font-mono font-semibold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                      ${simResult.admin_cost_estimate.estimated_api_cost_usd.toFixed(4)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                      {t('wizard.adminEstRevenue')}
                    </span>
                    <span className="font-mono font-semibold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                      {formatXaf(simResult.admin_cost_estimate.estimated_revenue_xaf)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                      {t('wizard.adminEstMargin')}
                    </span>
                    <span
                      className={`font-mono font-bold tabular-nums ${
                        simResult.admin_cost_estimate.estimated_margin_xaf >= 0
                          ? 'text-[#15803D] dark:text-[#4ADE80]'
                          : 'text-[#DC2626] dark:text-[#F87171]'
                      }`}
                    >
                      {formatXaf(simResult.admin_cost_estimate.estimated_margin_xaf)} (
                      {simResult.admin_cost_estimate.estimated_margin_pct}%)
                    </span>
                  </div>
                </div>
                <p className="text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('wizard.adminEstBreakdown', {
                    script: simResult.admin_cost_estimate.breakdown_usd.script_usd.toFixed(4),
                    images: simResult.admin_cost_estimate.breakdown_usd.images_usd.toFixed(4),
                    tts: simResult.admin_cost_estimate.breakdown_usd.tts_usd.toFixed(4),
                    refs: simResult.admin_cost_estimate.breakdown_usd.reference_analysis_usd.toFixed(4),
                    lipsync: (simResult.admin_cost_estimate.breakdown_usd.lipsync_usd ?? 0).toFixed(4),
                  })}
                </p>
              </div>
            )}
          </section>
        </div>
      )}

      {tab === 'recipes' && (
        <div className="space-y-6">
          {ugcOverview && (
            <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
              <div>
                <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('admin.ugcOverviewHeading')}
                </h2>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">
                  {t('admin.ugcOverviewSubheading')}
                </p>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    <tr>
                      <th className="py-2.5 pr-4">Recipe & Category</th>
                      <th className="py-2.5 pr-4">Version</th>
                      <th className="py-2.5 pr-4 text-right">Ads</th>
                      <th className="py-2.5 pr-4 text-right">Done / Failed</th>
                      <th className="py-2.5 pr-4 text-right">Avg QA</th>
                      <th className="py-2.5 pr-4 text-right">Fallbacks</th>
                      <th className="py-2.5 text-right">{t('admin.colActions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                    {ugcOverview.recipes.map((rec) => (
                      <tr key={rec.id}>
                        <td className="py-3 pr-4">
                          <p className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                            {rec.category}
                          </p>
                          <p className="text-xs font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                            {rec.id}
                          </p>
                        </td>
                        <td className="py-3 pr-4 font-mono text-xs tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                          v{rec.version}
                        </td>
                        <td className="py-3 pr-4 text-right font-mono tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                          {rec.total_ads}
                        </td>
                        <td className="py-3 pr-4 text-right font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                          {rec.completed_ads} / {rec.failed_ads}
                        </td>
                        <td className="py-3 pr-4 text-right font-mono tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                          {rec.avg_qa_score !== null ? `${rec.avg_qa_score}/100` : '—'}
                        </td>
                        <td className="py-3 pr-4 text-right font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                          {rec.fallback_count}
                        </td>
                        <td className="py-3 text-right">
                          <button
                            type="button"
                            disabled={togglingUgcRecipeId === rec.id}
                            onClick={() => void handleToggleUgcRecipe(rec.id, !rec.enabled)}
                            className={`min-h-[36px] px-3 rounded-xl border text-xs font-semibold transition-colors ${
                              rec.enabled
                                ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                                : 'bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                            }`}
                          >
                            {togglingUgcRecipeId === rec.id
                              ? t('common.loading')
                              : rec.enabled
                                ? t('admin.videoToggleOn')
                                : 'Disabled'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {ugcOverview.recentAds.length > 0 && (
                <div className="pt-3 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('admin.ugcRecentAdsHeading')}
                  </h3>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]">
                        <tr>
                          <th className="py-2 pr-3">{t('admin.colUser')}</th>
                          <th className="py-2 pr-3">Category</th>
                          <th className="py-2 pr-3">Lang / Tier</th>
                          <th className="py-2 pr-3">Stage</th>
                          <th className="py-2 text-right">Duration</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                        {ugcOverview.recentAds.map((ua) => (
                          <tr key={ua.id}>
                            <td className="py-2 pr-3 font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                              {ua.user_email ?? ua.user_id}
                            </td>
                            <td className="py-2 pr-3 text-[#6B6560] dark:text-[#B0A8A2]">
                              {ua.category}
                            </td>
                            <td className="py-2 pr-3 font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                              {ua.language} · {ua.tier}
                            </td>
                            <td className="py-2 pr-3 font-mono text-[#1C1917] dark:text-[#FAF8F6]">
                              {ua.stage}
                            </td>
                            <td className="py-2 text-right font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                              {ua.duration_seconds}s
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="space-y-1">
              <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('admin.customNichesHeading')}
              </h2>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {t('admin.customNichesSubheading')}
              </p>
            </div>
            {(data.customNicheSuggestions ?? []).length === 0 ? (
              <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                {t('admin.customNichesEmpty')}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="border-b border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]">
                    <tr>
                      <th className="py-2 pr-3">{t('admin.customNichesColName')}</th>
                      <th className="py-2 pr-3">{t('admin.customNichesColParent')}</th>
                      <th className="py-2 pr-3">{t('admin.customNichesColIdea')}</th>
                      <th className="py-2 pr-3 text-right">{t('admin.customNichesColCount')}</th>
                      <th className="py-2 text-right">{t('admin.customNichesColLastUsed')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                    {(data.customNicheSuggestions ?? []).map((item) => (
                      <tr key={item.id}>
                        <td className="py-2.5 pr-3 align-top">
                          <p className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                            {item.name}
                          </p>
                          {item.description && (
                            <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] max-w-xs">
                              {item.description}
                            </p>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 align-top text-[#6B6560] dark:text-[#B0A8A2]">
                          {item.parent_niche_name || '—'}
                        </td>
                        <td className="py-2.5 pr-3 align-top text-[#6B6560] dark:text-[#B0A8A2] max-w-xs truncate">
                          {item.last_idea || '—'}
                        </td>
                        <td className="py-2.5 pr-3 align-top text-right font-mono font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                          {item.count}
                        </td>
                        <td className="py-2.5 align-top text-right font-mono text-[#6B6560] dark:text-[#B0A8A2] whitespace-nowrap">
                          {new Date(item.last_used_at).toLocaleDateString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
            <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('admin.testScriptEngine')}
            </h2>
            <form
              onSubmit={(e) => void handleRunRecipeTest(e)}
              className="grid grid-cols-1 sm:grid-cols-3 gap-4"
            >
              <SelectField
                id="test-sub"
                label={t('wizard.subNicheHeading')}
                value={testSubId}
                onChange={(e) => setTestSubId(e.target.value)}
              >
                {allSubs.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </SelectField>
              <SelectField
                id="test-lang"
                label={t('wizard.languageLabel')}
                value={testLang}
                onChange={(e) => setTestLang(e.target.value)}
              >
                {languages.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.name}
                  </option>
                ))}
              </SelectField>
              <TextInput
                id="test-topic"
                label={t('wizard.topicLabel')}
                value={testTopic}
                onChange={(e) => setTestTopic(e.target.value)}
                required
              />
              <div className="sm:col-span-3">
                <PrimaryButton type="submit" loading={testingRecipe}>
                  <Play className="w-4 h-4" />
                  <span>{t('admin.runScriptTest')}</span>
                </PrimaryButton>
              </div>
            </form>

            {testResult && (
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3 text-sm text-[#1C1917] dark:text-[#FAF8F6]">
                <p>
                  <strong>{t('admin.hookLabel')}</strong> {testResult.bestHook}
                </p>
                <p className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('admin.scoresSummary', {
                    hook: testResult.edited.hook_score,
                    ending: testResult.edited.ending_score,
                  })}
                </p>
                <p className="whitespace-pre-line text-[#1C1917] dark:text-[#D6CFC9]">
                  {testResult.edited.script}
                </p>
                <div className="pt-2 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-1.5">
                  {testResult.split.scenes.map((sc, i) => (
                    <p key={i} className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      {i + 1}. {sc.narration_text}
                    </p>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'styles' && (
        <div className="space-y-6">
          {/* Style Covers Management Grid */}
          <section className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('admin.styleCoversHeading')}
                </h2>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('admin.styleCoversSubheading')}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <PrimaryButton
                  disabled={Boolean(coverJob?.running) || regenThumbsRunning}
                  loading={Boolean(coverJob?.running && !coverJob.force)}
                  onClick={() => void handleGenerateStyleCovers(false)}
                >
                  <Sparkles className="w-4 h-4" />
                  <span>{t('admin.coverGenerateMissing')}</span>
                </PrimaryButton>
                <SecondaryButton
                  disabled={Boolean(coverJob?.running) || regenThumbsRunning}
                  onClick={() => void handleRegenerateThumbnails()}
                >
                  <RotateCcw className={`w-4 h-4 ${regenThumbsRunning ? 'animate-spin' : ''}`} />
                  <span>{t('admin.coverRegenerateThumbs')}</span>
                </SecondaryButton>
                <SecondaryButton
                  disabled={Boolean(coverJob?.running) || regenThumbsRunning}
                  onClick={() => void handleGenerateStyleCovers(true)}
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>{t('admin.coverRegenerateAll')}</span>
                </SecondaryButton>
              </div>
            </div>

            {coverJob && (coverJob.running || coverJob.total > 0) && (
              <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {coverJob.running
                      ? t('admin.coverJobProgress', {
                          done: coverJob.done,
                          total: coverJob.total,
                        })
                      : t('admin.coverJobDone', {
                          succeeded: coverJob.succeeded,
                          failed: coverJob.failed,
                        })}
                  </span>
                  {coverJob.modelSelected && (
                    <span className="font-mono text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                      {coverJob.modelSelected}
                    </span>
                  )}
                </div>
                {coverJob.total > 0 && (
                  <div className="h-1.5 w-full rounded-full bg-[#EAE7E3] dark:bg-[#2D2724] overflow-hidden">
                    <div
                      className="h-full bg-[#E5540A] transition-all duration-300"
                      style={{
                        width: `${Math.min(100, Math.round((coverJob.done / Math.max(1, coverJob.total)) * 100))}%`,
                      }}
                    />
                  </div>
                )}
                {coverJob.running && coverJob.currentSlugs.length > 0 && (
                  <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] font-mono">
                    {coverJob.currentSlugs.join(', ')}
                  </p>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {data.styles.map((st) => {
                const statusVal: StyleCoverStatus =
                  st.cover_status ??
                  (st.cover_asset_url && !st.cover_asset_url.startsWith('/src/assets/')
                    ? 'approved'
                    : 'missing');
                const hasPending = Boolean(st.cover_pending_url);
                const activeScores = st.cover_pending_scores ?? st.cover_scores ?? null;
                const isBusy =
                  coverActionBusyId === st.id ||
                  Boolean(coverJob?.running && coverJob.currentSlugs.includes(st.slug));

                const statusBadgeClass =
                  statusVal === 'approved'
                    ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] border-[#16A34A]/25 dark:border-[#16A34A]/40'
                    : statusVal === 'generated'
                      ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] border-[#FFB27A] dark:border-[#8A3D19]'
                      : 'bg-red-50 dark:bg-red-950/40 text-[#DC2626] dark:text-[#F87171] border-red-200 dark:border-red-900/60';

                const statusLabel =
                  statusVal === 'approved'
                    ? t('admin.coverStatusApproved')
                    : statusVal === 'generated'
                      ? t('admin.coverStatusGenerated')
                      : t('admin.coverStatusMissing');

                return (
                  <div
                    key={`cover-${st.id}`}
                    className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                            {st.name}
                          </p>
                          <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                            v{st.cover_version ?? 0}
                            {hasPending ? ` -> v${st.cover_pending_version ?? (st.cover_version ?? 0) + 1}` : ''}
                          </p>
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold shrink-0 ${statusBadgeClass}`}
                        >
                          {statusLabel}
                        </span>
                      </div>

                      <div className={`grid gap-2 ${hasPending ? 'grid-cols-2' : 'grid-cols-1'}`}>
                        <div className="space-y-1">
                          {hasPending && (
                            <span className="block text-[10px] font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                              {t('admin.coverLiveLabel')}
                            </span>
                          )}
                          <div className="rounded-lg overflow-hidden border border-[#EAE7E3] dark:border-[#2D2724] max-w-[160px]">
                            <StyleCoverPreview
                              coverUrl={st.cover_thumb_url || st.cover_asset_url}
                              placeholder={st.cover_placeholder}
                              name={st.name}
                              slug={st.slug}
                            />
                          </div>
                        </div>
                        {hasPending && (
                          <div className="space-y-1">
                            <span className="block text-[10px] font-semibold uppercase tracking-wide text-[#B8420A] dark:text-[#FF8C4C]">
                              {t('admin.coverPendingLabel')}
                            </span>
                            <div className="rounded-lg overflow-hidden border-2 border-[#FF6A1A] max-w-[160px]">
                              <StyleCoverPreview
                                coverUrl={st.cover_pending_thumb_url || st.cover_pending_url}
                                placeholder={st.cover_pending_placeholder}
                                name={st.name}
                                slug={st.slug}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      {activeScores && (
                        <div className="p-2 rounded-lg bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] grid grid-cols-2 gap-1 text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                          <span>
                            {t('admin.coverScoreStyle')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.style_match}/10</strong>
                          </span>
                          <span>
                            {t('admin.coverScoreComp')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.composition}/10</strong>
                          </span>
                          <span>
                            {t('admin.coverScoreClean')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.no_text_or_distortion}/10</strong>
                          </span>
                          <span>
                            {t('admin.coverScoreAnatomy')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.anatomy}/10</strong>
                          </span>
                        </div>
                      )}

                      {st.cover_last_error && (
                        <p className="text-[11px] text-[#DC2626] dark:text-[#F87171] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg px-2.5 py-1.5 break-words">
                          {st.cover_last_error}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <SecondaryButton
                        disabled={isBusy || Boolean(coverJob?.running)}
                        onClick={() => void handleRegenerateStyleCover(st.id)}
                        className="flex-1 min-h-[38px] text-xs py-1.5"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{t('admin.coverRegenerate')}</span>
                      </SecondaryButton>
                      {(hasPending || statusVal === 'generated') && (
                        <PrimaryButton
                          disabled={isBusy}
                          onClick={() => void handleApproveStyleCover(st.id)}
                          className="flex-1 min-h-[38px] text-xs py-1.5"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>{t('admin.coverApprove')}</span>
                        </PrimaryButton>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Niche Covers Management Grid */}
          {(data.niches ?? niches).length > 0 && (
            <section className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
              <div>
                <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('admin.nicheCoversHeading')}
                </h2>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('admin.nicheCoversSubheading')}
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {(data.niches ?? []).map((niche) => {
                  const statusVal: StyleCoverStatus =
                    niche.cover_status ??
                    (niche.cover_asset_url && !niche.cover_asset_url.startsWith('/src/assets/')
                      ? 'approved'
                      : 'missing');
                  const hasPending = Boolean(niche.cover_pending_url);
                  const activeScores = niche.cover_pending_scores ?? niche.cover_scores ?? null;
                  const isBusy =
                    coverActionBusyId === niche.id ||
                    Boolean(coverJob?.running && coverJob.currentSlugs.includes(niche.slug));

                  const statusBadgeClass =
                    statusVal === 'approved'
                      ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] border-[#16A34A]/25 dark:border-[#16A34A]/40'
                      : statusVal === 'generated'
                        ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] border-[#FFB27A] dark:border-[#8A3D19]'
                        : 'bg-red-50 dark:bg-red-950/40 text-[#DC2626] dark:text-[#F87171] border-red-200 dark:border-red-900/60';

                  const statusLabel =
                    statusVal === 'approved'
                      ? t('admin.coverStatusApproved')
                      : statusVal === 'generated'
                        ? t('admin.coverStatusGenerated')
                        : t('admin.coverStatusMissing');

                  return (
                    <div
                      key={`niche-cover-${niche.id}`}
                      className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col justify-between gap-3"
                    >
                      <div className="space-y-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                              {niche.name}
                            </p>
                            <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                              v{niche.cover_version ?? 0}
                              {hasPending ? ` -> v${niche.cover_pending_version ?? (niche.cover_version ?? 0) + 1}` : ''}
                            </p>
                          </div>
                          <span
                            className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold shrink-0 ${statusBadgeClass}`}
                          >
                            {statusLabel}
                          </span>
                        </div>

                        <div className={`grid gap-2 ${hasPending ? 'grid-cols-2' : 'grid-cols-1'}`}>
                          <div className="space-y-1">
                            {hasPending && (
                              <span className="block text-[10px] font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                                {t('admin.coverLiveLabel')}
                              </span>
                            )}
                            <div className="rounded-lg overflow-hidden border border-[#EAE7E3] dark:border-[#2D2724] max-w-[160px]">
                              <StyleCoverPreview
                                coverUrl={niche.cover_thumb_url || niche.cover_asset_url}
                                placeholder={niche.cover_placeholder}
                                name={niche.name}
                                slug={niche.slug}
                              />
                            </div>
                          </div>
                          {hasPending && (
                            <div className="space-y-1">
                              <span className="block text-[10px] font-semibold uppercase tracking-wide text-[#B8420A] dark:text-[#FF8C4C]">
                                {t('admin.coverPendingLabel')}
                              </span>
                              <div className="rounded-lg overflow-hidden border-2 border-[#FF6A1A] max-w-[160px]">
                                <StyleCoverPreview
                                  coverUrl={niche.cover_pending_thumb_url || niche.cover_pending_url}
                                  placeholder={niche.cover_pending_placeholder}
                                  name={niche.name}
                                  slug={niche.slug}
                                />
                              </div>
                            </div>
                          )}
                        </div>

                        {activeScores && (
                          <div className="p-2 rounded-lg bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] grid grid-cols-2 gap-1 text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                            <span>
                              {t('admin.coverScoreStyle')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.style_match}/10</strong>
                            </span>
                            <span>
                              {t('admin.coverScoreComp')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.composition}/10</strong>
                            </span>
                            <span>
                              {t('admin.coverScoreClean')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.no_text_or_distortion}/10</strong>
                            </span>
                            <span>
                              {t('admin.coverScoreAnatomy')}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{activeScores.anatomy}/10</strong>
                            </span>
                          </div>
                        )}

                        {niche.cover_last_error && (
                          <p className="text-[11px] text-[#DC2626] dark:text-[#F87171] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg px-2.5 py-1.5 break-words">
                            {niche.cover_last_error}
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <SecondaryButton
                          disabled={isBusy || Boolean(coverJob?.running)}
                          onClick={() => void handleRegenerateNicheCover(niche.id)}
                          className="flex-1 min-h-[38px] text-xs py-1.5"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>{t('admin.coverRegenerate')}</span>
                        </SecondaryButton>
                        {(hasPending || statusVal === 'generated') && (
                          <PrimaryButton
                            disabled={isBusy}
                            onClick={() => void handleApproveNicheCover(niche.id)}
                            className="flex-1 min-h-[38px] text-xs py-1.5"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>{t('admin.coverApprove')}</span>
                          </PrimaryButton>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
            {data.styles.map((st) => {
              const refs = st.references ?? [];
              return (
                <div key={st.id} className="p-4 space-y-3">
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {st.name}
                      </p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] capitalize">
                        {st.difficulty} · {st.image_cost_multiplier}x · {st.consistency_pass_rate}%{' '}
                        {t('admin.passRateSuffix')}
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(st.active)}
                      onChange={(e) => void handleStyleToggle(st.id, e.target.checked)}
                      className="w-5 h-5 accent-[#E5540A]"
                    />
                  </div>
                  <div className="space-y-2 pt-1">
                    <p className="text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('admin.styleRefsLabel')} ({refs.length}/3)
                    </p>
                    {refs.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {refs.map((r) => (
                          <div
                            key={r.id}
                            className="inline-flex items-center gap-2 px-2 py-1 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs"
                          >
                            <img
                              src={r.url}
                              alt=""
                              referrerPolicy="no-referrer"
                              className="w-6 h-6 rounded object-cover bg-[#EAE7E3] dark:bg-[#2D2724]"
                            />
                            <span className="max-w-[160px] truncate font-mono text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                              {r.url}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleDeleteStyleReference(st.id, r.id)}
                              className="text-[#DC2626] dark:text-[#F87171] hover:underline text-[11px] font-semibold"
                            >
                              {t('common.delete')}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    {refs.length < 3 && (
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={styleRefDraft[st.id] ?? ''}
                          onChange={(e) =>
                            setStyleRefDraft((prev) => ({ ...prev, [st.id]: e.target.value }))
                          }
                          placeholder={t('admin.styleRefUrlPlaceholder')}
                          className="flex-1 min-h-[36px] px-3 py-1.5 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/50"
                        />
                        <SecondaryButton
                          onClick={() => void handleAddStyleReference(st.id)}
                          disabled={!styleRefDraft[st.id]?.trim()}
                          className="min-h-[36px] py-1.5 text-xs"
                        >
                          {t('admin.styleRefAdd')}
                        </SecondaryButton>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'voices' && (
        <div className="space-y-6">
          {/* Voice Diagnostics, Pre-generation & Lyria Music Library Batch Controls */}
          <div className="p-4 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <PrimaryButton
                onClick={() => void handlePregenerateVoices()}
                loading={pregenRunning}
                disabled={diagRunning}
              >
                <Volume2 className="w-4 h-4" />
                <span>
                  {pregenRunning ? t('admin.pregenVoicesRunning') : t('admin.pregenVoicesButton')}
                </span>
              </PrimaryButton>

              <SecondaryButton
                onClick={() => void handleDiagnoseVoices()}
                disabled={diagRunning || pregenRunning}
              >
                <Activity className={`w-4 h-4 ${diagRunning ? 'animate-pulse text-[#E5540A]' : ''}`} />
                <span>
                  {diagRunning ? t('admin.diagnoseVoicesRunning') : t('admin.diagnoseVoicesButton')}
                </span>
              </SecondaryButton>

              <SecondaryButton
                onClick={() => void handleGenerateLyriaLibrary()}
                disabled={lyriaRunning}
              >
                <Sparkles className={`w-4 h-4 ${lyriaRunning ? 'animate-spin' : ''}`} />
                <span>
                  {lyriaRunning
                    ? t('admin.musicGenerateLyriaRunning')
                    : t('admin.musicGenerateLyriaButton')}
                </span>
              </SecondaryButton>
            </div>

            {pregenProgress && (
              <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                  <span>
                    {pregenRunning
                      ? t('admin.pregenVoicesProgress', {
                          done: pregenProgress.done,
                          total: pregenProgress.total,
                          generated: pregenProgress.generated,
                          cached: pregenProgress.cached,
                          failed: pregenProgress.failed,
                        })
                      : t('admin.pregenVoicesDone', {
                          generated: pregenProgress.generated,
                          cached: pregenProgress.cached,
                          failed: pregenProgress.failed,
                        })}
                  </span>
                  <span className="font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                    {pregenProgress.done}/{pregenProgress.total}
                  </span>
                </div>
                <div className="h-2 rounded-full bg-[#EAE7E3] dark:bg-[#2D2724] overflow-hidden">
                  <div
                    className={`h-full transition-all ${
                      pregenProgress.failed > 0 ? 'bg-amber-500' : 'bg-[#E5540A]'
                    }`}
                    style={{
                      width: `${
                        pregenProgress.total > 0
                          ? Math.round((pregenProgress.done / pregenProgress.total) * 100)
                          : 0
                      }%`,
                    }}
                  />
                </div>
                {pregenProgress.failures.length > 0 && (
                  <div className="pt-1 space-y-1">
                    <p className="font-semibold text-[#DC2626] dark:text-[#F87171]">
                      {t('admin.pregenVoicesFailuresTitle', {
                        count: pregenProgress.failures.length,
                      })}
                    </p>
                    <ul className="space-y-1 text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                      {pregenProgress.failures.map((f) => (
                        <li key={f.id} className="break-words">
                          <span className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">{f.name}</span> ({f.code}):{' '}
                          {f.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {diagResult && (
              <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2">
                {diagResult.steps.map((step) => {
                  const label =
                    step.id === 'key_present'
                      ? t('admin.diagnoseStepKey')
                      : step.id === 'tts_call'
                        ? t('admin.diagnoseStepTts')
                        : t('admin.diagnoseStepStorage');
                  return (
                    <div
                      key={step.id}
                      className="flex items-start gap-2.5 text-xs border-b last:border-b-0 border-[#EAE7E3] dark:border-[#2D2724] pb-2 last:pb-0"
                    >
                      {step.pass ? (
                        <CheckCircle2 className="w-4 h-4 text-[#15803D] dark:text-[#4ADE80] shrink-0 mt-0.5" />
                      ) : (
                        <XCircle className="w-4 h-4 text-[#DC2626] dark:text-[#F87171] shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                            {label}
                          </span>
                          {step.code && (
                            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300">
                              {step.code}
                            </span>
                          )}
                        </div>
                        <p className="text-[#6B6560] dark:text-[#B0A8A2] break-words">{step.message}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            {/* Voices list */}
            <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
              {data.voices.map((v) => (
                <div key={v.id} className="p-3.5 flex justify-between text-sm">
                  <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">{v.name}</span>
                  <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2] uppercase">
                    {v.language} · {v.tier}
                  </span>
                </div>
              ))}
            </div>

            {/* Licensed Music Library Upload + Existing Tracks */}
            <div className="space-y-5">
              <form
                onSubmit={(e) => void handleUploadLibraryTrack(e)}
                className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3.5"
              >
                <div className="flex items-center gap-2">
                  <Music className="w-4 h-4 text-[#E5540A]" />
                  <h2 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('admin.musicUploadHeading')}
                  </h2>
                </div>
                <TextInput
                  id="adm-music-title"
                  label={t('admin.musicTitleLabel')}
                  value={musicTitle}
                  onChange={(e) => setMusicTitle(e.target.value)}
                  required
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <TextInput
                    id="adm-music-moods"
                    label={t('admin.musicMoodsLabel')}
                    value={musicMoods}
                    onChange={(e) => setMusicMoods(e.target.value)}
                  />
                  <TextInput
                    id="adm-music-niches"
                    label={t('admin.musicNichesLabel')}
                    value={musicNiches}
                    onChange={(e) => setMusicNiches(e.target.value)}
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <TextInput
                    id="adm-music-bpm"
                    type="number"
                    min={40}
                    max={220}
                    label={t('admin.musicBpmLabel')}
                    value={musicBpm}
                    onChange={(e) => setMusicBpm(e.target.value)}
                  />
                  <TextInput
                    id="adm-music-license"
                    label={t('admin.musicLicenseLabel')}
                    value={musicLicense}
                    onChange={(e) => setMusicLicense(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <input
                    type="file"
                    accept="audio/mpeg,audio/wav,audio/mp4,.mp3,.wav,.m4a"
                    onChange={(e) => setMusicFile(e.target.files?.[0] ?? null)}
                    className="block w-full text-xs text-[#6B6560] dark:text-[#B0A8A2]"
                    required
                  />
                  {musicUploading && (
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('uploads.uploading', { pct: musicUploadPct })}
                    </p>
                  )}
                </div>
                <PrimaryButton
                  type="submit"
                  loading={musicUploading}
                  disabled={!musicFile || !musicTitle.trim()}
                >
                  <Upload className="w-4 h-4" />
                  <span>{t('library.uploadAsset')}</span>
                </PrimaryButton>
              </form>

              <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                {data.music.length === 0 ? (
                  <p className="p-4 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('wizard.musicLibraryEmpty')}
                  </p>
                ) : (
                  data.music.map((m) => {
                    const adMoods = Array.isArray(m.ad_moods) ? m.ad_moods : [];
                    const isUpdating = updatingMusicId === m.id;
                    return (
                      <div
                        key={m.id}
                        className="p-3.5 space-y-2.5 text-sm"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="font-medium text-[#1C1917] dark:text-[#FAF8F6] truncate">
                              {m.title}
                            </p>
                            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                              {m.bpm} BPM{m.duration_s ? ` · ${m.duration_s}s` : ''} ·{' '}
                              <span className="font-medium text-[#1C1917] dark:text-[#D6CFC9]">
                                {m.license_note}
                              </span>
                            </p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {m.audio_url && (
                              <audio controls src={m.audio_url} className="h-8 max-w-[150px]" />
                            )}
                            <button
                              type="button"
                              onClick={() => void handleDeleteMusicTrack(m.id)}
                              className="min-h-[36px] min-w-[36px] rounded-xl flex items-center justify-center text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15"
                              aria-label={t('common.delete')}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#EAE7E3]/60 dark:border-[#2D2724]/60">
                          <label className="inline-flex items-center gap-2 text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={Boolean(m.ad_safe)}
                              disabled={isUpdating}
                              onChange={(e) =>
                                void handleUpdateMusicAdMetadata(m.id, {
                                  ad_safe: e.target.checked,
                                })
                              }
                              className="rounded border-[#EAE7E3] dark:border-[#2D2724] accent-[#E5540A]"
                            />
                            <span>{t('admin.musicAdSafeLabel')}</span>
                          </label>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] mr-1">
                              {t('admin.musicAdMoodsLabel')}:
                            </span>
                            {(['upbeat', 'premium', 'warm', 'energetic', 'calm'] as const).map(
                              (mood) => {
                                const selected = adMoods.includes(mood);
                                return (
                                  <button
                                    key={mood}
                                    type="button"
                                    disabled={isUpdating}
                                    onClick={() => {
                                      const nextMoods = selected
                                        ? adMoods.filter((item) => item !== mood)
                                        : [...adMoods, mood];
                                      void handleUpdateMusicAdMetadata(m.id, {
                                        ad_moods: nextMoods,
                                      });
                                    }}
                                    className={`px-2 py-0.5 rounded-lg border text-[11px] font-medium transition-colors ${
                                      selected
                                        ? 'bg-[#E5540A]/12 border-[#E5540A]/40 text-[#E5540A]'
                                        : 'bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                                    }`}
                                  >
                                    {mood}
                                  </button>
                                );
                              },
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'jobs' && (
        <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
          {data.jobs.map((j) => (
            <div key={j.id} className="p-4 flex items-center justify-between text-sm">
              <div>
                <p className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {j.project_title}
                </p>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {j.user_email} · {j.current_step}
                </p>
              </div>
              <span className="font-mono text-xs tabular-nums text-[#1C1917] dark:text-[#D6CFC9]">
                {j.status} ({j.progress_pct}%)
              </span>
            </div>
          ))}
        </div>
      )}

      {tab === 'reports' && (
        <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
          {data.reports.length === 0 ? (
            <p className="p-6 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('admin.noReports')}</p>
          ) : (
            data.reports.map((r) => (
              <div key={r.id} className="p-4 text-sm">
                <p className="font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {r.project_title}
                </p>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {r.user_email} · {r.reason}
                </p>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'settings' && (
        <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
          {data.settings.map((s) => {
            const settingLabel =
              s.key === 'niche_match_confidence_threshold'
                ? t('admin.setting_niche_match_confidence_threshold')
                : s.key === 'draft_retention_days'
                  ? t('admin.setting_draft_retention_days')
                  : s.key;
            return (
              <div key={s.key} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4">
                <div className="space-y-0.5">
                  <span className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6] block">
                    {settingLabel}
                  </span>
                  {settingLabel !== s.key && (
                    <span className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2]">
                      {s.key}
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  defaultValue={s.value}
                  aria-label={settingLabel}
                  onBlur={(e) => {
                    setAdminNotice(null);
                    void apiFetch('/api/admin/settings', {
                      method: 'PATCH',
                      body: JSON.stringify({ key: s.key, value: e.target.value }),
                    }).catch((err) =>
                      setAdminNotice({
                        type: 'err',
                        text: extractSettingError(err),
                      })
                    );
                  }}
                  className="w-full sm:w-64 min-h-[44px] px-3 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-sm text-[#1C1917] dark:text-[#FAF8F6]"
                />
              </div>
            );
          })}
        </div>
      )}

      {tab === 'audit' && (
        <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
          {data.auditLog.map((a) => (
            <div key={a.id} className="p-4 flex items-center justify-between gap-4 text-sm">
              <div>
                <p className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                  {a.action} · {a.target_type}
                </p>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {a.actor_email} · {a.reason}
                </p>
              </div>
              <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {new Date(a.created_at).toLocaleString()}
              </span>
            </div>
          ))}
        </div>
      )}

      <ModalSheet
        open={adjustUser !== null}
        onClose={() => setAdjustUser(null)}
        title={t('admin.adjustCredits')}
      >
        <form onSubmit={(e) => void handleAdjustCredits(e)} className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{adjustUser?.email}</p>
          <TextInput
            id="adj-delta"
            type="number"
            label={t('admin.adjustDelta')}
            value={adjustDelta}
            onChange={(e) => setAdjustDelta(e.target.value)}
            required
          />
          <TextInput
            id="adj-reason"
            label={t('admin.adjustReason')}
            value={adjustReason}
            onChange={(e) => setAdjustReason(e.target.value)}
            minLength={3}
            required
          />
          <PrimaryButton type="submit" className="w-full">
            {t('common.save')}
          </PrimaryButton>
        </form>
      </ModalSheet>
    </div>
  );
};
