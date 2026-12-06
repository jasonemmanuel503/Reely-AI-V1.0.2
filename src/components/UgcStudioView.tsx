import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Film,
  ImagePlus,
  Loader2,
  Lock,
  Megaphone,
  Music,
  Palette,
  RefreshCw,
  RotateCcw,
  Share2,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
} from 'lucide-react';
import { ApiError, apiFetch } from '../lib/api.ts';
import {
  clearLocalPrompt,
  loadLocalDraftSnapshot,
  loadLocalPrompt,
  useDraftAutosave,
} from '../lib/draftPersistence.ts';
import { t } from '../lib/i18n.ts';
import { getAccountTier, VIDEO_TIERS, type VideoTier } from '../shared/videoPricing.ts';
import type {
  AddonsCatalogConfig,
  CreationDraft,
  CreditBalance,
  Language,
  MusicTrack,
  UgcAdBrief,
  UgcAdCopyData,
  UgcAdRecord,
  UgcAdType,
  UgcAssetRecord,
  UgcBrandKitRecord,
  UgcCategoryId,
  UgcConceptItem,
  UgcDurationOption,
  UgcLightingOption,
  UgcModerationResult,
  UgcProductSheet,
  UgcPublicCatalog,
  UgcQuoteBreakdown,
  UgcScriptData,
  UgcShotPlanItem,
  UpgradeReason,
  VoiceItem,
  VoiceProvider,
} from '../shared/types.ts';
import { formatUploadApiError, uploadSignedFile } from './MediaUploader.tsx';
import { UpgradePromptModal } from './UpgradePromptModal.tsx';
import { VoicePicker } from './VoicePicker.tsx';
import {
  ModalSheet,
  PrimaryButton,
  SecondaryButton,
  SelectField,
  TextArea,
  TextInput,
} from './ui/Primitives.tsx';

interface HydratedAsset extends UgcAssetRecord {
  url?: string;
}

interface UgcListItem extends UgcAdRecord {
  thumbnail_url?: string;
}

interface HydratedAdResponse {
  ad: UgcAdRecord;
  assets: HydratedAsset[];
  brand_kit: (UgcBrandKitRecord & { logo_url?: string | null }) | null;
  job: {
    id: string;
    project_id: string;
    status: string;
    current_step: string;
    message_key: string;
    progress_pct: number;
    error_key?: string | null;
    error?: string | null;
  } | null;
  moderation?: UgcModerationResult;
  charged_credits?: number;
  refunded_credits?: number;
  free_regens_remaining?: number;
}

export interface UgcStudioViewProps {
  userId?: string;
  draftId?: string | null;
  initialDraftPayload?: Record<string, unknown> | null;
  draftUpdatedAt?: string | null;
  onDraftIdAssigned?: (draftId: string) => void;
  onDraftSaved?: (draft: CreationDraft) => void;
  onDraftConverted?: (draftId: string) => void;
  initialAdId?: string | null;
  ugcCatalog?: UgcPublicCatalog;
  ugcAccessible: boolean;
  languages: Language[];
  voices: VoiceItem[];
  addons?: AddonsCatalogConfig;
  balance: CreditBalance;
  isAdmin?: boolean;
  onBalanceRefresh?: () => Promise<void> | void;
  onProjectsRefresh?: () => Promise<void> | void;
  onAdSelected?: (adId: string | null) => void;
  onBackHome: () => void;
  onGoCredits: () => void;
}

const TOTAL_STEPS = 9;

function inferInitialStepFromAd(ad: UgcAdRecord): number {
  if (ad.stage === 'done') return 9;
  if (ad.stage === 'producing' || ad.stage === 'stopped' || ad.stage === 'failed') return 8;
  if (ad.stage === 'keyframes_ready') return 7;
  const shots = (ad.shots ?? []) as UgcShotPlanItem[];
  if (shots.length > 0 && shots.every((s) => Boolean(s.keyframe_ref))) return 6;
  if (ad.script && shots.length > 0) return 6;
  if (ad.product_sheet) return 5;
  return 4;
}

function makeRequestId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export const UgcStudioView: React.FC<UgcStudioViewProps> = ({
  userId = '',
  draftId = null,
  initialDraftPayload = null,
  draftUpdatedAt = null,
  onDraftIdAssigned,
  onDraftSaved,
  onDraftConverted,
  initialAdId = null,
  ugcCatalog,
  ugcAccessible,
  languages,
  voices,
  addons,
  balance,
  onBalanceRefresh,
  onProjectsRefresh,
  onAdSelected,
  onBackHome,
  onGoCredits,
}) => {
  const isPaid = getAccountTier(balance) === 'paid';

  const reconciledSeed = useMemo(() => {
    const localSnap = userId ? loadLocalDraftSnapshot(userId, 'ugc', draftId) : null;
    const srvTs = draftUpdatedAt ? Date.parse(draftUpdatedAt) : 0;
    const localTs = localSnap?.updated_at ? Date.parse(localSnap.updated_at) : 0;
    const useLocal = Boolean(localSnap && (!initialDraftPayload || localTs > srvTs));
    const base: Record<string, unknown> = useLocal
      ? (localSnap?.payload ?? {})
      : (initialDraftPayload ?? localSnap?.payload ?? {});
    const chosenTs = Math.max(srvTs || 0, localTs || 0);

    const resolvePromptField = (slot: string, key: string): string => {
      const fromBase = typeof base[key] === 'string' ? (base[key] as string) : '';
      const lp = userId ? loadLocalPrompt(userId, 'ugc', slot) : null;
      if (lp && (Date.parse(lp.updated_at) >= chosenTs || !fromBase)) {
        return lp.text;
      }
      return fromBase;
    };

    return {
      base,
      useLocal,
      adId: !initialAdId && typeof base.adId === 'string' && base.adId ? base.adId : null,
      step:
        typeof base.step === 'number'
          ? Math.max(1, Math.min(9, Math.round(base.step)))
          : useLocal && localSnap
            ? localSnap.step
            : 1,
      productName: resolvePromptField('productName', 'productName'),
      fullVoiceover: resolvePromptField('voiceover', 'fullVoiceover'),
      adCopyPrimary: resolvePromptField('adCopy', 'adCopyPrimary'),
      draftId:
        draftId ??
        localSnap?.id ??
        (userId ? loadLocalPrompt(userId, 'ugc', 'productName')?.draftId ?? null : null),
      updatedAt: draftUpdatedAt ?? localSnap?.updated_at ?? null,
    };
  }, []);
  const sb = reconciledSeed.base;
  const preserveLocalBriefOnceRef = useRef(
    Boolean(reconciledSeed.adId && (reconciledSeed.useLocal || reconciledSeed.productName || reconciledSeed.fullVoiceover)),
  );
  const initialLoadAdId = initialAdId ?? reconciledSeed.adId;

  // List & active ad state
  const [recentAds, setRecentAds] = useState<UgcListItem[]>([]);
  const [showDraftsDrawer, setShowDraftsDrawer] = useState(false);
  const [ad, setAd] = useState<UgcAdRecord | null>(null);
  const [assets, setAssets] = useState<HydratedAsset[]>([]);
  const [brandKit, setBrandKit] = useState<(UgcBrandKitRecord & { logo_url?: string | null }) | null>(null);
  const [jobState, setJobState] = useState<HydratedAdResponse['job']>(null);
  const [loadingAd, setLoadingAd] = useState(Boolean(initialLoadAdId));

  // Stepper state
  const [step, setStep] = useState<number>(() => reconciledSeed.step);
  const [selectedCategory, setSelectedCategory] = useState<UgcCategoryId>(() =>
    typeof sb.category === 'string' ? (sb.category as UgcCategoryId) : 'fashion_shoes',
  );
  const [selectedLanguage, setSelectedLanguage] = useState<string>(() =>
    typeof sb.language === 'string' && sb.language ? sb.language : 'en',
  );
  const [selectedAdType, setSelectedAdType] = useState<UgcAdType>(() =>
    sb.adType === 'product_showcase' ? 'product_showcase' : 'product_showcase',
  );

  // Step 4: Product details & photos
  const [productName, setProductName] = useState(() => reconciledSeed.productName);
  const [claim1, setClaim1] = useState(() => (typeof sb.claim1 === 'string' ? sb.claim1 : ''));
  const [claim2, setClaim2] = useState(() => (typeof sb.claim2 === 'string' ? sb.claim2 : ''));
  const [claim3, setClaim3] = useState(() => (typeof sb.claim3 === 'string' ? sb.claim3 : ''));
  const [priceText, setPriceText] = useState(() => (typeof sb.priceText === 'string' ? sb.priceText : ''));
  const [offerText, setOfferText] = useState(() => (typeof sb.offerText === 'string' ? sb.offerText : ''));
  const [contactText, setContactText] = useState(() => (typeof sb.contactText === 'string' ? sb.contactText : ''));
  const [ctaText, setCtaText] = useState(() => (typeof sb.ctaText === 'string' ? sb.ctaText : ''));
  const [primaryColor, setPrimaryColor] = useState(() =>
    typeof sb.primaryColor === 'string' ? sb.primaryColor : '#111827',
  );
  const [secondaryColor, setSecondaryColor] = useState(() =>
    typeof sb.secondaryColor === 'string' ? sb.secondaryColor : '#F59E0B',
  );
  const [rightsConfirmed, setRightsConfirmed] = useState(() => Boolean(sb.rightsConfirmed));
  const [uploadingSlot, setUploadingSlot] = useState<string | null>(null);
  const [uploadPct, setUploadPct] = useState(0);
  const [moderationWarning, setModerationWarning] = useState<UgcModerationResult | null>(null);

  // Step 5: Editable Product Sheet + Concepts + Script/Copy
  const [sheetDraft, setSheetDraft] = useState<UgcProductSheet | null>(null);
  const [lighting, setLighting] = useState<UgcLightingOption>(() =>
    typeof sb.lighting === 'string' ? (sb.lighting as UgcLightingOption) : 'clean_studio',
  );
  const [durationSeconds, setDurationSeconds] = useState<UgcDurationOption>(() =>
    sb.durationSeconds === 20 || sb.durationSeconds === 30 ? sb.durationSeconds : 15,
  );
  const [selectedConceptIdx, setSelectedConceptIdx] = useState<number>(() =>
    typeof sb.selectedConceptIdx === 'number' ? sb.selectedConceptIdx : 0,
  );
  const [scriptDraft, setScriptDraft] = useState<Partial<UgcScriptData>>(() => ({
    title: typeof sb.scriptTitle === 'string' ? sb.scriptTitle : undefined,
    full_voiceover: reconciledSeed.fullVoiceover || undefined,
  }));
  const [adCopyDraft, setAdCopyDraft] = useState<Partial<UgcAdCopyData>>(() => ({
    headline: typeof sb.adCopyHeadline === 'string' ? sb.adCopyHeadline : undefined,
    primary_text: reconciledSeed.adCopyPrimary || undefined,
  }));
  const [shotsDraft, setShotsDraft] = useState<UgcShotPlanItem[]>([]);

  // Step 6: Keyframe prompt edit modal
  const [editKfShot, setEditKfShot] = useState<UgcShotPlanItem | null>(null);
  const [editKfPrompt, setEditKfPrompt] = useState('');
  const [replacingShotIdx, setReplacingShotIdx] = useState<number | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  // Step 7: Sound (voice + ad-safe music + SFX)
  const [voiceId, setVoiceId] = useState<string>(() =>
    typeof sb.voiceId === 'string' && sb.voiceId ? sb.voiceId : voices[0]?.id ?? 'en_warm_f',
  );
  const [voiceProvider, setVoiceProvider] = useState<VoiceProvider>(() =>
    sb.voiceProvider === 'eleven_v3' ? 'eleven_v3' : 'gemini',
  );
  const [premiumVoiceId, setPremiumVoiceId] = useState<string | null>(() =>
    typeof sb.premiumVoiceId === 'string' ? sb.premiumVoiceId : null,
  );
  const [voiceSpeed, setVoiceSpeed] = useState<number>(() =>
    typeof sb.voiceSpeed === 'number' ? sb.voiceSpeed : 1.0,
  );
  const [musicTrackId, setMusicTrackId] = useState<string | null>(() =>
    typeof sb.musicTrackId === 'string' ? sb.musicTrackId : null,
  );
  const [sfxEnabled, setSfxEnabled] = useState<boolean>(() => Boolean(sb.sfxEnabled));
  const [musicSuggestions, setMusicSuggestions] = useState<MusicTrack[]>([]);
  const [musicNotice, setMusicNotice] = useState<string | null>(null);
  const [musicLoading, setMusicLoading] = useState(false);

  // Step 8: Tier + Live Quote
  const [tier, setTier] = useState<VideoTier>(() =>
    sb.tier === 'lite' || sb.tier === 'pro' ? sb.tier : 'standard',
  );
  const [liveQuote, setLiveQuote] = useState<UgcQuoteBreakdown | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);

  // Step 9: Copy feedback
  const [copiedAdCopy, setCopiedAdCopy] = useState(false);

  // Busy & Error & Upgrade Modal
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [upgradeModal, setUpgradeModal] = useState<{
    open: boolean;
    reason: UpgradeReason | null;
    needed?: number;
    available?: number;
  }>({ open: false, reason: null });

  const hydrateFromPayload = useCallback(
    (res: HydratedAdResponse, syncStep = false) => {
      const nextAd = res.ad;
      const keepLocal = preserveLocalBriefOnceRef.current;
      preserveLocalBriefOnceRef.current = false;

      setAd(nextAd);
      setAssets(res.assets ?? []);
      setJobState(res.job ?? null);
      if (res.brand_kit && !keepLocal) {
        setBrandKit(res.brand_kit);
        if (res.brand_kit.primary_color) setPrimaryColor(res.brand_kit.primary_color);
        if (res.brand_kit.secondary_color) setSecondaryColor(res.brand_kit.secondary_color);
      } else if (res.brand_kit) {
        setBrandKit(res.brand_kit);
      }
      if (!keepLocal) {
        if (nextAd.category) setSelectedCategory(nextAd.category as UgcCategoryId);
        if (nextAd.language) setSelectedLanguage(nextAd.language);
        setLighting(nextAd.lighting ?? 'clean_studio');
        setDurationSeconds(([15, 20, 30].includes(nextAd.duration_seconds) ? nextAd.duration_seconds : 15) as UgcDurationOption);
        setTier(nextAd.tier ?? 'standard');
        setSelectedConceptIdx(nextAd.selected_concept ?? 0);
        if (nextAd.rights_confirmed_at) setRightsConfirmed(true);

        if (nextAd.brief) {
          setProductName(nextAd.brief.product_name ?? '');
          const claims = nextAd.brief.key_claims ?? [];
          setClaim1(claims[0] ?? '');
          setClaim2(claims[1] ?? '');
          setClaim3(claims[2] ?? '');
          setPriceText(nextAd.brief.price_text ?? '');
          setOfferText(nextAd.brief.offer_text ?? '');
          setContactText(nextAd.brief.contact_text ?? '');
          setCtaText(nextAd.brief.cta_text ?? '');
        }
        if (nextAd.script) {
          setScriptDraft(nextAd.script as Partial<UgcScriptData>);
        }
        if (nextAd.ad_copy) {
          setAdCopyDraft(nextAd.ad_copy as Partial<UgcAdCopyData>);
        }
        if (nextAd.audio_config) {
          setVoiceId(nextAd.audio_config.voice_id || voices[0]?.id || 'en_warm_f');
          setVoiceProvider(nextAd.audio_config.voice_provider || 'gemini');
          setPremiumVoiceId(nextAd.audio_config.premium_voice_id ?? null);
          setVoiceSpeed(nextAd.audio_config.voice_speed ?? 1.0);
          setMusicTrackId(nextAd.audio_config.music_track_id ?? null);
          setSfxEnabled(Boolean(nextAd.audio_config.sfx_enabled));
        }
      } else {
        if (nextAd.script) {
          setScriptDraft((prev) => ({
            ...(nextAd.script as Partial<UgcScriptData>),
            ...(prev.title ? { title: prev.title } : {}),
            ...(prev.full_voiceover ? { full_voiceover: prev.full_voiceover } : {}),
          }));
        }
        if (nextAd.ad_copy) {
          setAdCopyDraft((prev) => ({
            ...(nextAd.ad_copy as Partial<UgcAdCopyData>),
            ...(prev.headline ? { headline: prev.headline } : {}),
            ...(prev.primary_text ? { primary_text: prev.primary_text } : {}),
          }));
        }
      }
      if (nextAd.product_sheet) {
        setSheetDraft(nextAd.product_sheet);
      }
      setShotsDraft((nextAd.shots ?? []) as UgcShotPlanItem[]);

      if (syncStep) {
        setStep(inferInitialStepFromAd(nextAd));
      }
    },
    [voices],
  );

  const loadRecentAds = useCallback(async () => {
    try {
      const res = await apiFetch<{ ads: UgcListItem[] }>('/api/ugc/ads');
      setRecentAds(res.ads ?? []);
    } catch {
      // Non-fatal
    }
  }, []);

  const loadAdById = useCallback(
    async (id: string) => {
      setLoadingAd(true);
      setErrorText(null);
      try {
        const res = await apiFetch<HydratedAdResponse>(`/api/ugc/ads/${encodeURIComponent(id)}`);
        hydrateFromPayload(res, true);
        onAdSelected?.(res.ad.id);
      } catch (err) {
        setErrorText(err instanceof ApiError ? err.message : t('ugc.loadError'));
      } finally {
        setLoadingAd(false);
      }
    },
    [hydrateFromPayload, onAdSelected],
  );

  useEffect(() => {
    void loadRecentAds();
    if (initialLoadAdId && initialLoadAdId !== ad?.id && initialLoadAdId !== ad?.project_id) {
      void loadAdById(initialLoadAdId);
    }
  }, [initialLoadAdId, ad?.id, ad?.project_id, loadAdById, loadRecentAds]);

  // Poll live job state while producing
  useEffect(() => {
    if (!ad || ad.stage !== 'producing') return;
    let active = true;
    const timer = window.setInterval(() => {
      void apiFetch<HydratedAdResponse>(`/api/ugc/ads/${encodeURIComponent(ad.id)}`)
        .then((res) => {
          if (!active) return;
          hydrateFromPayload(res, false);
          if (res.ad.stage === 'done') {
            setStep(9);
            void onBalanceRefresh?.();
            void onProjectsRefresh?.();
            void loadRecentAds();
          } else if (res.ad.stage === 'stopped' || res.ad.stage === 'failed') {
            void onBalanceRefresh?.();
            void onProjectsRefresh?.();
            void loadRecentAds();
          }
        })
        .catch(() => undefined);
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [ad?.id, ad?.stage, hydrateFromPayload, loadRecentAds, onBalanceRefresh, onProjectsRefresh]);

  // Fetch 3 suggested ad_safe tracks when reaching Sound step (7)
  useEffect(() => {
    if (step !== 7 || !ad) return;
    const catInfo = ugcCatalog?.categories.find((c) => c.id === ad.category);
    const mood = catInfo?.music_mood_tags?.[0] ?? '';
    setMusicLoading(true);
    void apiFetch<{ tracks: MusicTrack[]; notice: string | null }>(
      `/api/ugc/music/suggestions?mood=${encodeURIComponent(mood)}&durationS=${ad.duration_seconds || 15}`,
    )
      .then((res) => {
        setMusicSuggestions(res.tracks ?? []);
        setMusicNotice(res.notice ?? null);
        if (!musicTrackId && res.tracks?.length > 0) {
          setMusicTrackId(res.tracks[0].id);
        }
      })
      .catch(() => {
        setMusicSuggestions([]);
      })
      .finally(() => setMusicLoading(false));
  }, [step, ad?.id, ad?.category, ad?.duration_seconds, ugcCatalog]);

  // Refresh live Produce quote on Step 8 when tier / voiceProvider / sfxEnabled changes
  useEffect(() => {
    if (step !== 8 || !ad) return;
    const shots = (ad.shots ?? []) as UgcShotPlanItem[];
    setQuoteLoading(true);
    void apiFetch<{ quote: UgcQuoteBreakdown }>('/api/ugc/quote', {
      method: 'POST',
      body: JSON.stringify({
        tier,
        duration_seconds: ad.duration_seconds || durationSeconds,
        shot_durations: shots.map((s) => s.duration_seconds),
        shot_count: shots.length || undefined,
        voice_provider: voiceProvider,
        narration_characters: String((scriptDraft.full_voiceover ?? '')).length || undefined,
        sfx_enabled: sfxEnabled,
        include_plan_fee: false,
        include_keyframes: false,
      }),
    })
      .then((res) => setLiveQuote(res.quote))
      .catch(() => undefined)
      .finally(() => setQuoteLoading(false));
  }, [step, ad?.id, tier, voiceProvider, sfxEnabled, durationSeconds, scriptDraft.full_voiceover]);

  const handleApiError = (err: unknown, fallback: string) => {
    if (err instanceof ApiError) {
      if (err.status === 402) {
        const reason =
          (err.data?.reason as UpgradeReason | undefined) ??
          (err.code === 'UGC_PAID_ONLY' ? 'ugc_paid_only' : 'ugc_insufficient');
        setUpgradeModal({
          open: true,
          reason,
          needed: Number(err.data?.required ?? 0) || undefined,
          available: Number(err.data?.available ?? balance.total),
        });
        return;
      }
      const serverMsg = typeof err.data?.error === 'string' ? err.data.error : '';
      setErrorText(serverMsg || t(err.errorKey) || fallback);
      return;
    }
    setErrorText(fallback);
  };

  const photoAssets = useMemo(
    () => assets.filter((a) => a.kind === 'product_photo'),
    [assets],
  );
  const logoAsset = useMemo(
    () => assets.find((a) => a.kind === 'logo') ?? null,
    [assets],
  );

  const ugcDraftPayload = useMemo(
    () => ({
      adId: ad?.id ?? null,
      step,
      category: selectedCategory,
      language: selectedLanguage,
      adType: selectedAdType,
      productName,
      claim1,
      claim2,
      claim3,
      priceText,
      offerText,
      contactText,
      ctaText,
      primaryColor,
      secondaryColor,
      rightsConfirmed,
      lighting,
      durationSeconds,
      selectedConceptIdx,
      scriptTitle: scriptDraft.title ?? '',
      fullVoiceover: scriptDraft.full_voiceover ?? '',
      adCopyHeadline: adCopyDraft.headline ?? '',
      adCopyPrimary: adCopyDraft.primary_text ?? '',
      voiceId,
      voiceProvider,
      premiumVoiceId,
      voiceSpeed,
      musicTrackId,
      sfxEnabled,
      tier,
    }),
    [
      ad?.id,
      step,
      selectedCategory,
      selectedLanguage,
      selectedAdType,
      productName,
      claim1,
      claim2,
      claim3,
      priceText,
      offerText,
      contactText,
      ctaText,
      primaryColor,
      secondaryColor,
      rightsConfirmed,
      lighting,
      durationSeconds,
      selectedConceptIdx,
      scriptDraft.title,
      scriptDraft.full_voiceover,
      adCopyDraft.headline,
      adCopyDraft.primary_text,
      voiceId,
      voiceProvider,
      premiumVoiceId,
      voiceSpeed,
      musicTrackId,
      sfxEnabled,
      tier,
    ],
  );

  const autosave = useDraftAutosave({
    userId,
    kind: 'ugc',
    initialDraftId: reconciledSeed.draftId,
    initialUpdatedAt: reconciledSeed.updatedAt,
    step,
    payload: ugcDraftPayload,
    title: productName.trim() || scriptDraft.title?.trim() || undefined,
    promptSlots: [
      { slot: 'productName', text: productName },
      { slot: 'voiceover', text: scriptDraft.full_voiceover ?? '' },
      { slot: 'adCopy', text: adCopyDraft.primary_text ?? '' },
    ],
    disabled: !ugcAccessible || !isPaid || busyAction === 'produce' || ad?.stage === 'done',
    onDraftIdAssigned,
    onDraftSaved,
  });

  const draftSaveStatusLabel =
    autosave.saveStatus === 'saving'
      ? t('drafts.statusSaving')
      : autosave.saveStatus === 'offline'
        ? t('drafts.statusOffline')
        : autosave.saveStatus === 'saved' ||
            productName.trim().length > 0 ||
            step > 1
          ? t('prompt.draftSavedHint')
          : null;

  const handleStartNewAd = () => {
    setAd(null);
    setAssets([]);
    setJobState(null);
    setSheetDraft(null);
    setScriptDraft({});
    setAdCopyDraft({});
    setShotsDraft([]);
    setModerationWarning(null);
    setErrorText(null);
    setNoticeText(null);
    onAdSelected?.(null);
    setStep(1);
  };

  const handleCreateOrContinueDraft = async () => {
    if (!isPaid) {
      setUpgradeModal({ open: true, reason: 'ugc_paid_only' });
      return;
    }
    if (selectedAdType !== 'product_showcase') return;
    if (ad && ad.category === selectedCategory && ad.language === selectedLanguage) {
      setStep(4);
      return;
    }
    setBusyAction('create');
    setErrorText(null);
    try {
      const catRecipe = ugcCatalog?.categories.find((c) => c.id === selectedCategory);
      const defaultDur = (catRecipe?.duration_options?.[0] as UgcDurationOption) ?? 15;
      const defaultLight = (catRecipe?.lighting_options?.[0] as UgcLightingOption) ?? 'clean_studio';
      const created = await apiFetch<HydratedAdResponse>('/api/ugc/ads', {
        method: 'POST',
        timeoutMs: 30_000,
        body: JSON.stringify({
          request_id: makeRequestId('create'),
          category: selectedCategory,
          language: selectedLanguage === 'fr' ? 'fr' : 'en',
          ad_type: 'product_showcase',
          duration_seconds: defaultDur,
          lighting: defaultLight,
          tier: 'standard',
        }),
      });
      hydrateFromPayload(created, false);
      onAdSelected?.(created.ad.id);
      void loadRecentAds();
      setStep(4);
    } catch (err) {
      handleApiError(err, t('ugc.createError'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleUploadSlotPhoto = async (
    slot: 'front' | 'side' | 'detail' | 'logo',
    file: File,
  ) => {
    if (!ad) return;
    if (!rightsConfirmed) {
      setErrorText(t('ugc.rightsRequired'));
      return;
    }
    const lower = file.name.toLowerCase();
    const mime =
      file.type ||
      (lower.endsWith('.png')
        ? 'image/png'
        : lower.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg');

    setUploadingSlot(slot);
    setUploadPct(2);
    setErrorText(null);
    try {
      const uploaded = await uploadSignedFile({
        file,
        kind: 'image',
        mime,
        rightsConfirmed: true,
        completeBody: slot === 'logo' ? undefined : { purpose: 'ugc_product' },
        onProgress: setUploadPct,
      });
      const attached = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/photos`,
        {
          method: 'POST',
          timeoutMs: 45_000,
          body: JSON.stringify({
            slot,
            upload_id: uploaded.upload.id,
            rights_confirmed: true,
            primary_color: primaryColor,
            secondary_color: secondaryColor,
          }),
        },
      );
      hydrateFromPayload(attached, false);
      setNoticeText(t('ugc.photoUploaded'));
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorText(formatUploadApiError(err) || (typeof err.data?.error === 'string' ? err.data.error : t('uploads.failed')));
      } else {
        setErrorText(t('uploads.failed'));
      }
    } finally {
      setUploadingSlot(null);
      setUploadPct(0);
    }
  };

  const handleAnalyzeProduct = async () => {
    if (!ad) return;
    const claims = [claim1, claim2, claim3].map((s) => s.trim()).filter(Boolean);
    if (!productName.trim() || claims.length === 0) {
      setErrorText(t('ugc.productRequiredError'));
      return;
    }
    if (!rightsConfirmed) {
      setErrorText(t('ugc.rightsRequired'));
      return;
    }
    if (photoAssets.length === 0) {
      setErrorText(t('ugc.photoRequiredError'));
      return;
    }
    setBusyAction('analyze');
    setErrorText(null);
    setNoticeText(null);
    setModerationWarning(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/analyze`,
        {
          method: 'POST',
          timeoutMs: 120_000,
          body: JSON.stringify({
            request_id: makeRequestId('analyze'),
            product_name: productName.trim(),
            key_claims: claims,
            price_text: priceText.trim(),
            offer_text: offerText.trim(),
            contact_text: contactText.trim(),
            cta_text: ctaText.trim(),
            primary_color: primaryColor,
            secondary_color: secondaryColor,
            rights_confirmed: true,
          }),
        },
      );
      hydrateFromPayload(res, false);
      if (res.moderation?.warnings?.length) {
        setModerationWarning(res.moderation);
      }
      setStep(5);
    } catch (err) {
      if (err instanceof ApiError && err.data?.moderation) {
        setModerationWarning(err.data.moderation as UgcModerationResult);
      }
      handleApiError(err, t('ugc.analyzeFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSheet = async () => {
    if (!ad || !sheetDraft) return;
    setBusyAction('save_sheet');
    setErrorText(null);
    try {
      const claims = [claim1, claim2, claim3].map((s) => s.trim()).filter(Boolean);
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/sheet`,
        {
          method: 'PATCH',
          timeoutMs: 45_000,
          body: JSON.stringify({
            product_sheet: sheetDraft,
            brief: {
              product_name: productName.trim() || undefined,
              key_claims: claims.length > 0 ? claims : undefined,
              price_text: priceText.trim(),
              offer_text: offerText.trim(),
              contact_text: contactText.trim(),
              cta_text: ctaText.trim(),
            },
            duration_seconds: durationSeconds,
            lighting,
            primary_color: primaryColor,
            secondary_color: secondaryColor,
          }),
        },
      );
      hydrateFromPayload(res, false);
      setNoticeText(t('ugc.sheetSavedNotice'));
    } catch (err) {
      handleApiError(err, t('ugc.saveFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateConcepts = async () => {
    if (!ad) return;
    setBusyAction('concepts');
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/concepts`,
        {
          method: 'POST',
          timeoutMs: 90_000,
          body: JSON.stringify({ request_id: makeRequestId('concepts') }),
        },
      );
      hydrateFromPayload(res, false);
      void onBalanceRefresh?.();
      setNoticeText(
        res.charged_credits && res.charged_credits > 0
          ? t('ugc.conceptsGeneratedPaid', { credits: res.charged_credits })
          : t('ugc.conceptsGeneratedFree', { remaining: res.free_regens_remaining ?? 0 }),
      );
    } catch (err) {
      handleApiError(err, t('ugc.conceptsFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateScriptAndCopy = async () => {
    if (!ad) return;
    setBusyAction('script');
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/script`,
        {
          method: 'POST',
          timeoutMs: 90_000,
          body: JSON.stringify({
            request_id: makeRequestId('script'),
            concept_index: selectedConceptIdx,
            duration_seconds: durationSeconds,
            lighting,
          }),
        },
      );
      hydrateFromPayload(res, false);
      setNoticeText(t('ugc.scriptReadyNotice'));
    } catch (err) {
      handleApiError(err, t('ugc.scriptFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveScriptAndCopy = async () => {
    if (!ad) return;
    setBusyAction('save_script');
    setErrorText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/script`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            script: {
              title: scriptDraft.title,
              full_voiceover: scriptDraft.full_voiceover,
            },
            ad_copy: {
              headline: adCopyDraft.headline,
              primary_text: adCopyDraft.primary_text,
              description: adCopyDraft.description,
              cta_label: adCopyDraft.cta_label,
              whatsapp_prefill: adCopyDraft.whatsapp_prefill,
            },
            shots: shotsDraft.map((s) => ({
              shot_index: s.shot_index,
              visual_prompt: s.visual_prompt,
              narration_line: s.narration_line,
              on_screen_text: s.on_screen_text,
              camera_move: s.camera_move,
              lighting: s.lighting,
            })),
          }),
        },
      );
      hydrateFromPayload(res, false);
      setNoticeText(t('ugc.scriptSavedNotice'));
    } catch (err) {
      handleApiError(err, t('ugc.saveFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateKeyframes = async () => {
    if (!ad) return;
    setBusyAction('keyframes');
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/keyframes`,
        {
          method: 'POST',
          timeoutMs: 180_000,
          body: JSON.stringify({ request_id: makeRequestId('keyframes') }),
        },
      );
      hydrateFromPayload(res, false);
      void onBalanceRefresh?.();
      setNoticeText(t('ugc.keyframesReadyNotice', { credits: res.charged_credits ?? 0 }));
    } catch (err) {
      handleApiError(err, t('ugc.keyframesFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRegenerateKeyframe = async (shotIndex: number, prompt?: string) => {
    if (!ad) return;
    setBusyAction(`kf_regen_${shotIndex}`);
    setErrorText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/keyframes/${shotIndex}/regenerate`,
        {
          method: 'POST',
          timeoutMs: 90_000,
          body: JSON.stringify({
            request_id: makeRequestId(`kf_${shotIndex}`),
            ...(prompt?.trim() ? { prompt: prompt.trim() } : {}),
          }),
        },
      );
      hydrateFromPayload(res, false);
      setEditKfShot(null);
      void onBalanceRefresh?.();
    } catch (err) {
      handleApiError(err, t('ugc.keyframesFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReplaceKeyframeFile = async (shotIndex: number, file: File) => {
    if (!ad) return;
    const lower = file.name.toLowerCase();
    const mime =
      file.type ||
      (lower.endsWith('.png')
        ? 'image/png'
        : lower.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg');
    setBusyAction(`kf_replace_${shotIndex}`);
    setErrorText(null);
    try {
      const uploaded = await uploadSignedFile({
        file,
        kind: 'image',
        mime,
        rightsConfirmed: true,
        completeBody: { purpose: 'ugc_product' },
      });
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/keyframes/${shotIndex}/regenerate`,
        {
          method: 'POST',
          timeoutMs: 90_000,
          body: JSON.stringify({
            request_id: makeRequestId(`kfr_${shotIndex}`),
            replacement_upload_id: uploaded.upload.id,
          }),
        },
      );
      hydrateFromPayload(res, false);
      setNoticeText(t('ugc.keyframeReplacedNotice'));
    } catch (err) {
      handleApiError(err, t('uploads.failed'));
    } finally {
      setBusyAction(null);
      setReplacingShotIdx(null);
    }
  };

  const handleApproveAndSaveSound = async () => {
    if (!ad) return;
    setBusyAction('approve');
    setErrorText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/approve`,
        {
          method: 'POST',
          timeoutMs: 45_000,
          body: JSON.stringify({
            tier,
            voice_id: voiceId,
            voice_provider: voiceProvider,
            premium_voice_id: voiceProvider === 'eleven_v3' ? premiumVoiceId : null,
            voice_speed: voiceSpeed,
            music_track_id: musicTrackId,
            sfx_enabled: sfxEnabled,
          }),
        },
      );
      hydrateFromPayload(res, false);
      setStep(8);
    } catch (err) {
      handleApiError(err, t('ugc.approveFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleProduceAd = async () => {
    if (!ad) return;
    setBusyAction('produce');
    setErrorText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/produce`,
        {
          method: 'POST',
          timeoutMs: 60_000,
          body: JSON.stringify({
            request_id: makeRequestId('produce'),
            tier,
            voice_id: voiceId,
            voice_provider: voiceProvider,
            premium_voice_id: voiceProvider === 'eleven_v3' ? premiumVoiceId : null,
            voice_speed: voiceSpeed,
            music_track_id: musicTrackId,
            sfx_enabled: sfxEnabled,
            draft_id: autosave.draftId ?? undefined,
          }),
        },
      );
      const convertedDraftId = autosave.draftId;
      autosave.markClearedOrConverted(true);
      if (convertedDraftId) {
        onDraftConverted?.(convertedDraftId);
      }
      autosave.resetForNextDraft();
      hydrateFromPayload(res, false);
      void onBalanceRefresh?.();
      void onProjectsRefresh?.();
    } catch (err) {
      handleApiError(err, t('ugc.produceFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopProduce = async () => {
    if (!ad) return;
    setBusyAction('stop');
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/stop`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      hydrateFromPayload(res, false);
    } catch (err) {
      handleApiError(err, t('ugc.stopFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetryProduce = async () => {
    if (!ad) return;
    setBusyAction('retry');
    setErrorText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/retry`,
        { method: 'POST', timeoutMs: 45_000, body: JSON.stringify({}) },
      );
      hydrateFromPayload(res, false);
      void onBalanceRefresh?.();
    } catch (err) {
      handleApiError(err, t('ugc.produceFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRegenerateMotionShot = async (shotIndex: number) => {
    if (!ad) return;
    setBusyAction(`shot_${shotIndex}`);
    setErrorText(null);
    try {
      const res = await apiFetch<HydratedAdResponse>(
        `/api/ugc/ads/${encodeURIComponent(ad.id)}/shots/${shotIndex}/regenerate`,
        { method: 'POST', timeoutMs: 60_000, body: JSON.stringify({}) },
      );
      hydrateFromPayload(res, false);
      setStep(8);
      void onBalanceRefresh?.();
    } catch (err) {
      handleApiError(err, t('ugc.produceFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteAd = async (targetId: string) => {
    setBusyAction(`delete_${targetId}`);
    try {
      await apiFetch(`/api/ugc/ads/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
      if (ad?.id === targetId) {
        handleStartNewAd();
      }
      await loadRecentAds();
      void onProjectsRefresh?.();
    } catch (err) {
      handleApiError(err, t('ugc.deleteFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  if (!ugcAccessible) {
    return (
      <div className="max-w-lg mx-auto py-12 text-center space-y-4">
        <Lock className="w-8 h-8 text-[#E5540A] mx-auto" />
        <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
          {t('ugc.title')}
        </h1>
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('ugc.disabledNotice')}</p>
        <SecondaryButton onClick={onBackHome}>{t('video.backToHome')}</SecondaryButton>
      </div>
    );
  }

  if (loadingAd) {
    return (
      <div className="py-16 flex flex-col items-center justify-center gap-3 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
        <Loader2 className="w-6 h-6 animate-spin text-[#E5540A]" />
        <span>{t('common.loading')}</span>
      </div>
    );
  }

  // Paid account requirement card
  if (!isPaid) {
    return (
      <div className="max-w-xl mx-auto py-8 space-y-6">
        <button
          type="button"
          onClick={onBackHome}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>{t('video.backToHome')}</span>
        </button>

        <div className="p-6 sm:p-8 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
          <div className="w-11 h-11 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#E5540A] flex items-center justify-center">
            <Lock className="w-5 h-5" />
          </div>
          <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
            {t('ugc.paidOnlyTitle')}
          </h1>
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
            {t('ugc.paidOnlyBody')}
          </p>
          <PrimaryButton onClick={onGoCredits} className="w-full sm:w-auto">
            {t('home.buyCredits')}
          </PrimaryButton>
        </div>
      </div>
    );
  }

  const shots = (ad?.shots ?? []) as UgcShotPlanItem[];
  const concepts = (ad?.concepts ?? []) as UgcConceptItem[];
  const allKeyframesReady = shots.length > 0 && shots.every((s) => Boolean(s.keyframe_ref));
  const freeRegensLeft = ad
    ? Math.max(0, (ugcCatalog?.free_concept_regens ?? 2) - (ad.free_concept_regens_used ?? 0))
    : 2;

  const activeCategoryMeta = ugcCatalog?.categories.find((c) => c.id === selectedCategory);
  const lightingOptions = activeCategoryMeta?.lighting_options ?? [
    'clean_studio',
    'warm_lifestyle',
    'dark_premium',
    'bright_outdoor',
  ];
  const durationOptions = activeCategoryMeta?.duration_options ?? [15, 20, 30];

  const adCopyFormatted = [
    adCopyDraft.headline || '',
    '',
    adCopyDraft.primary_text || '',
    '',
    adCopyDraft.description || '',
    adCopyDraft.cta_label ? `CTA: ${adCopyDraft.cta_label}` : '',
  ]
    .filter((v, idx, arr) => v !== '' || (idx > 0 && arr[idx - 1] !== ''))
    .join('\n')
    .trim();

  const whatsappShareText =
    adCopyDraft.whatsapp_prefill ||
    [adCopyDraft.headline, adCopyDraft.primary_text].filter(Boolean).join('\n\n');

  const stepLabels = [
    t('ugc.stepLabel1'),
    t('ugc.stepLabel2'),
    t('ugc.stepLabel3'),
    t('ugc.stepLabel4'),
    t('ugc.stepLabel5'),
    t('ugc.stepLabel6'),
    t('ugc.stepLabel7'),
    t('ugc.stepLabel8'),
    t('ugc.stepLabel9'),
  ];

  const canJumpToStep = (target: number): boolean => {
    if (target <= step) return true;
    if (!ad) return target <= 3;
    if (target === 4) return true;
    if (target === 5) return Boolean(ad.product_sheet);
    if (target === 6) return Boolean(ad.script && shots.length > 0);
    if (target === 7) return allKeyframesReady;
    if (target === 8) return allKeyframesReady;
    if (target === 9) return ad.stage === 'done';
    return false;
  };

  return (
    <div className="space-y-6 pb-10">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Megaphone className="w-5 h-5 text-[#E5540A]" />
            <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.title')}
            </h1>
            {ugcCatalog && !ugcCatalog.enabled && (
              <span className="text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                · {t('home.ugcAdminPreview')}
              </span>
            )}
          </div>
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">
            {t('ugc.subtitle')}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {draftSaveStatusLabel && (
            <span className="text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2] mr-1">
              {draftSaveStatusLabel}
            </span>
          )}
          {recentAds.length > 0 && (
            <SecondaryButton onClick={() => setShowDraftsDrawer((prev) => !prev)}>
              <Film className="w-4 h-4" />
              <span className="tabular-nums">
                {t('ugc.myAdsCount', { count: recentAds.length })}
              </span>
            </SecondaryButton>
          )}
          {ad && (
            <SecondaryButton onClick={handleStartNewAd}>
              <RotateCcw className="w-4 h-4" />
              <span>{t('ugc.newAdBtn')}</span>
            </SecondaryButton>
          )}
        </div>
      </div>

      {/* Saved / Recent UGC Ads Switcher */}
      {showDraftsDrawer && recentAds.length > 0 && (
        <div className="p-4 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.myAdsHeading')}
            </h2>
            <button
              type="button"
              onClick={() => setShowDraftsDrawer(false)}
              className="text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917]"
            >
              {t('common.close')}
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {recentAds.map((item) => {
              const title = item.brief?.product_name || t(`ugc.cat_${item.category}`);
              const active = ad?.id === item.id;
              return (
                <div
                  key={item.id}
                  className={`p-3 rounded-xl border flex items-center gap-3 ${
                    active
                      ? 'border-[#E5540A] bg-[#FFF4EC]/50 dark:bg-[#2A1810]'
                      : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setShowDraftsDrawer(false);
                      void loadAdById(item.id);
                    }}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left"
                  >
                    <div className="w-10 h-14 rounded-lg bg-[#1C1917] overflow-hidden shrink-0 flex items-center justify-center">
                      {item.thumbnail_url ? (
                        <img
                          src={item.thumbnail_url}
                          alt={title}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <Megaphone className="w-4 h-4 text-white/60" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                        {title}
                      </p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate tabular-nums">
                        {item.duration_seconds}s · {item.language.toUpperCase()} · {item.stage}
                      </p>
                    </div>
                  </button>
                  {item.stage !== 'producing' && (
                    <button
                      type="button"
                      disabled={busyAction === `delete_${item.id}`}
                      onClick={() => void handleDeleteAd(item.id)}
                      aria-label={t('common.delete')}
                      className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/10"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Guided Mobile-First Stepper */}
      <nav
        aria-label={t('ugc.stepperAria')}
        className="p-2 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-x-auto"
      >
        <ol className="flex items-center gap-1 min-w-max">
          {stepLabels.map((lbl, idx) => {
            const num = idx + 1;
            const current = step === num;
            const enabled = canJumpToStep(num);
            return (
              <li key={num}>
                <button
                  type="button"
                  disabled={!enabled}
                  onClick={() => {
                    if (enabled) setStep(num);
                  }}
                  className={`min-h-[40px] px-3 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap tabular-nums ${
                    current
                      ? 'bg-[#E5540A] text-white'
                      : enabled
                        ? 'text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]'
                        : 'text-[#6B6560]/45 dark:text-[#B0A8A2]/40 cursor-not-allowed'
                  }`}
                >
                  <span>{num}.</span>
                  <span>{lbl}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {/* Global Alerts */}
      {errorText && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/25 text-[#DC2626] dark:text-[#F87171] text-sm font-medium flex items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {errorText}
          </span>
          <button
            type="button"
            onClick={() => setErrorText(null)}
            className="text-xs font-semibold underline shrink-0"
          >
            {t('common.dismiss')}
          </button>
        </div>
      )}

      {noticeText && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 border border-[#16A34A]/25 text-[#15803D] dark:text-[#4ADE80] text-sm font-medium flex items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {noticeText}
          </span>
          <button
            type="button"
            onClick={() => setNoticeText(null)}
            className="text-xs font-semibold underline shrink-0"
          >
            {t('common.dismiss')}
          </button>
        </div>
      )}

      {/* ================================================================= */}
      {/* STEP 1: CATEGORY GRID                                             */}
      {/* ================================================================= */}
      {step === 1 && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
          <div>
            <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.step1Title')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
              {t('ugc.step1Desc')}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
            {(
              [
                'fashion_shoes',
                'beauty_skincare',
                'food_drinks',
                'phones_electronics',
                'home_kitchen',
                'vehicles_scooters',
              ] as UgcCategoryId[]
            ).map((catId) => {
              const catInfo = ugcCatalog?.categories.find((c) => c.id === catId);
              const disabled = catInfo ? !catInfo.enabled : false;
              const selected = selectedCategory === catId;
              return (
                <button
                  key={catId}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    setSelectedCategory(catId);
                    setStep(2);
                  }}
                  className={`p-4 rounded-xl border text-left transition-all min-h-[84px] flex flex-col justify-between gap-2 ${
                    disabled
                      ? 'opacity-50 cursor-not-allowed bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724]'
                      : selected
                        ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t(`ugc.cat_${catId}`)}
                    </span>
                    {selected && !disabled && <Check className="w-4 h-4 text-[#E5540A] shrink-0" />}
                  </div>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    {disabled ? t('ugc.recipeDisabledLabel') : t(`ugc.catDesc_${catId}`)}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP 2: AD LANGUAGE                                               */}
      {/* ================================================================= */}
      {step === 2 && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
          <div>
            <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.step2Title')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
              {t('ugc.step2Desc')}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 max-w-xl">
            {(ugcCatalog?.languages ?? [
              { code: 'en', name: 'English', nativeName: 'English' },
              { code: 'fr', name: 'French', nativeName: 'Français' },
            ]).map((lang) => {
              const selected = selectedLanguage === lang.code;
              return (
                <button
                  key={lang.code}
                  type="button"
                  onClick={() => {
                    setSelectedLanguage(lang.code);
                    setStep(3);
                  }}
                  className={`p-4 rounded-xl border text-left transition-all min-h-[76px] flex items-center justify-between gap-3 ${
                    selected
                      ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                      : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A]'
                  }`}
                >
                  <div>
                    <p className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {lang.nativeName}
                    </p>
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{lang.name}</p>
                  </div>
                  {selected && <Check className="w-4 h-4 text-[#E5540A]" />}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-3">
            <SecondaryButton onClick={() => setStep(1)}>
              <ArrowLeft className="w-4 h-4" />
              <span>{t('common.back')}</span>
            </SecondaryButton>
            <PrimaryButton onClick={() => setStep(3)}>
              <span>{t('common.next')}</span>
              <ArrowRight className="w-4 h-4" />
            </PrimaryButton>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP 3: AD TYPE CARDS                                             */}
      {/* ================================================================= */}
      {step === 3 && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
          <div>
            <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.step3Title')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
              {t('ugc.step3Desc')}
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Enabled: Product Showcase */}
            <button
              type="button"
              onClick={() => setSelectedAdType('product_showcase')}
              className={`p-5 rounded-2xl border text-left space-y-2.5 transition-all ${
                selectedAdType === 'product_showcase'
                  ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                  : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
              }`}
            >
              <div className="flex items-center justify-between">
                <Camera className="w-5 h-5 text-[#E5540A]" />
                <Check className="w-4 h-4 text-[#E5540A]" />
              </div>
              <p className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('ugc.adTypeShowcaseTitle')}
              </p>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                {t('ugc.adTypeShowcaseDesc')}
              </p>
            </button>

            {/* Disabled Coming soon: In-Use Demo */}
            <div
              aria-disabled="true"
              className="p-5 rounded-2xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] opacity-60 space-y-2.5 cursor-not-allowed"
            >
              <div className="flex items-center justify-between text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2]">
                <Film className="w-5 h-5" />
                <span>{t('ugc.comingSoon')}</span>
              </div>
              <p className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('ugc.adTypeInUseTitle')}
              </p>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                {t('ugc.adTypeInUseDesc')}
              </p>
            </div>

            {/* Disabled Coming soon: Presenter */}
            <div
              aria-disabled="true"
              className="p-5 rounded-2xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] opacity-60 space-y-2.5 cursor-not-allowed"
            >
              <div className="flex items-center justify-between text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2]">
                <Sparkles className="w-5 h-5" />
                <span>{t('ugc.comingSoon')}</span>
              </div>
              <p className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('ugc.adTypePresenterTitle')}
              </p>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                {t('ugc.adTypePresenterDesc')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <SecondaryButton onClick={() => setStep(2)}>
              <ArrowLeft className="w-4 h-4" />
              <span>{t('common.back')}</span>
            </SecondaryButton>
            <PrimaryButton
              loading={busyAction === 'create'}
              onClick={() => void handleCreateOrContinueDraft()}
            >
              <span>{t('ugc.startShowcaseCta')}</span>
              <ArrowRight className="w-4 h-4" />
            </PrimaryButton>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP 4: PRODUCT DETAILS & PHOTOS                                  */}
      {/* ================================================================= */}
      {step === 4 && ad && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          <div>
            <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.step4Title')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
              {t('ugc.unseenAnglesNotice')}
            </p>
          </div>

          {/* Rights confirmation placed clearly before uploads */}
          <label className="flex items-start gap-2.5 p-3.5 rounded-xl bg-[#FFF4EC]/70 dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-sm text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
            <input
              type="checkbox"
              checked={rightsConfirmed}
              onChange={(e) => setRightsConfirmed(e.target.checked)}
              className="mt-1 accent-[#E5540A]"
            />
            <span>{t('ugc.rightsCheckbox')}</span>
          </label>

          {/* 3 Product Photo Slots */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {(
              [
                { slot: 'front', title: t('ugc.slotFrontTitle'), hint: t('ugc.slotFrontHint') },
                { slot: 'side', title: t('ugc.slotSideTitle'), hint: t('ugc.slotSideHint') },
                { slot: 'detail', title: t('ugc.slotDetailTitle'), hint: t('ugc.slotDetailHint') },
              ] as const
            ).map(({ slot, title, hint }) => {
              const existing = photoAssets.find((a) => a.slot === slot);
              const isUploading = uploadingSlot === slot;
              return (
                <div
                  key={slot}
                  className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3 flex flex-col justify-between"
                >
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">{title}</p>
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{hint}</p>
                  </div>
                  {existing?.url && (
                    <img
                      src={existing.url}
                      alt={title}
                      referrerPolicy="no-referrer"
                      className="w-full aspect-square rounded-lg object-cover bg-white dark:bg-[#120F0E]"
                    />
                  )}
                  <label className="block">
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      disabled={!rightsConfirmed || Boolean(uploadingSlot)}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleUploadSlotPhoto(slot, f);
                        e.target.value = '';
                      }}
                      className="sr-only"
                    />
                    <span
                      className={`w-full min-h-[44px] px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 transition-colors ${
                        !rightsConfirmed || Boolean(uploadingSlot)
                          ? 'opacity-50 cursor-not-allowed border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560]'
                          : 'cursor-pointer border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#E5540A]'
                      }`}
                    >
                      {isUploading ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                          <span className="tabular-nums">{uploadPct}%</span>
                        </>
                      ) : (
                        <>
                          <ImagePlus className="w-4 h-4 text-[#E5540A]" />
                          <span>{existing ? t('ugc.replacePhotoBtn') : t('ugc.uploadPhotoBtn')}</span>
                        </>
                      )}
                    </span>
                  </label>
                </div>
              );
            })}
          </div>

          {/* Product Details Form */}
          <div className="flex items-center justify-end">
            {(productName || priceText || contactText || offerText || claim1 || claim2 || claim3) && (
              <button
                type="button"
                aria-label={t('prompt.clearPromptAria')}
                onClick={() => {
                  setProductName('');
                  setPriceText('');
                  setContactText('');
                  setOfferText('');
                  setClaim1('');
                  setClaim2('');
                  setClaim3('');
                  if (userId) clearLocalPrompt(userId, 'ugc', 'productName');
                }}
                className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
              >
                {t('prompt.clearPrompt')}
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <TextInput
              id="ugc-product-name"
              label={t('ugc.productNameLabel')}
              placeholder={t('ugc.productNamePlaceholder')}
              value={productName}
              onChange={(e) => setProductName(e.target.value)}
              required
            />
            <TextInput
              id="ugc-price-text"
              label={t('ugc.priceOfferLabel')}
              placeholder={t('ugc.priceOfferPlaceholder')}
              value={priceText}
              onChange={(e) => setPriceText(e.target.value)}
            />
            <TextInput
              id="ugc-contact-text"
              label={t('ugc.contactLabel')}
              placeholder={t('ugc.contactPlaceholder')}
              value={contactText}
              onChange={(e) => setContactText(e.target.value)}
            />
            <TextInput
              id="ugc-offer-text"
              label={t('ugc.promoBadgeLabel')}
              placeholder={t('ugc.promoBadgePlaceholder')}
              value={offerText}
              onChange={(e) => setOfferText(e.target.value)}
            />
          </div>

          <div className="space-y-3">
            <p className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.keyBenefitsLabel')}
            </p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <TextInput
                id="ugc-claim-1"
                placeholder={t('ugc.benefitPlaceholder1')}
                value={claim1}
                onChange={(e) => setClaim1(e.target.value)}
              />
              <TextInput
                id="ugc-claim-2"
                placeholder={t('ugc.benefitPlaceholder2')}
                value={claim2}
                onChange={(e) => setClaim2(e.target.value)}
              />
              <TextInput
                id="ugc-claim-3"
                placeholder={t('ugc.benefitPlaceholder3')}
                value={claim3}
                onChange={(e) => setClaim3(e.target.value)}
              />
            </div>
          </div>

          {/* Brand Kit (Logo + Brand Colors) */}
          <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="flex items-center gap-2">
              <Palette className="w-4 h-4 text-[#E5540A]" />
              <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('ugc.brandKitHeading')}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-5">
              <label className="flex items-center gap-2 text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                <input
                  type="color"
                  value={primaryColor}
                  onChange={(e) => setPrimaryColor(e.target.value)}
                  className="w-10 h-10 rounded-lg border border-[#EAE7E3] cursor-pointer bg-transparent"
                />
                <span>{t('ugc.brandPrimaryColor')}</span>
                <span className="font-mono text-[#6B6560] dark:text-[#B0A8A2]">{primaryColor}</span>
              </label>
              <label className="flex items-center gap-2 text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                <input
                  type="color"
                  value={secondaryColor}
                  onChange={(e) => setSecondaryColor(e.target.value)}
                  className="w-10 h-10 rounded-lg border border-[#EAE7E3] cursor-pointer bg-transparent"
                />
                <span>{t('ugc.brandSecondaryColor')}</span>
                <span className="font-mono text-[#6B6560] dark:text-[#B0A8A2]">{secondaryColor}</span>
              </label>
              <div className="flex items-center gap-3">
                {(logoAsset?.url || brandKit?.logo_url) && (
                  <img
                    src={logoAsset?.url || brandKit?.logo_url || ''}
                    alt={t('ugc.brandLogoAlt')}
                    referrerPolicy="no-referrer"
                    className="w-10 h-10 rounded-lg object-contain bg-white border border-[#EAE7E3]"
                  />
                )}
                <label className="cursor-pointer">
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    disabled={!rightsConfirmed || Boolean(uploadingSlot)}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUploadSlotPhoto('logo', f);
                      e.target.value = '';
                    }}
                    className="sr-only"
                  />
                  <span className="min-h-[40px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] inline-flex items-center gap-1.5">
                    <Upload className="w-3.5 h-3.5 text-[#E5540A]" />
                    <span>
                      {uploadingSlot === 'logo' ? `${uploadPct}%` : t('ugc.uploadLogoOptional')}
                    </span>
                  </span>
                </label>
              </div>
            </div>
          </div>

          {moderationWarning && moderationWarning.warnings.length > 0 && (
            <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 space-y-1.5 text-xs text-amber-900 dark:text-amber-200">
              {moderationWarning.warnings.map((w, i) => (
                <p key={i}>
                  <strong>{w.field}:</strong> {w.message} — {w.suggestion}
                </p>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <SecondaryButton onClick={() => setStep(3)}>
              <ArrowLeft className="w-4 h-4" />
              <span>{t('common.back')}</span>
            </SecondaryButton>
            <PrimaryButton
              loading={busyAction === 'analyze'}
              onClick={() => void handleAnalyzeProduct()}
            >
              <Sparkles className="w-4 h-4" />
              <span>{t('ugc.analyzeBtn')}</span>
            </PrimaryButton>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP 5: PLAN REVIEW (SHEET -> 3 CONCEPTS -> SCRIPT/SHOTS/COPY)    */}
      {/* ================================================================= */}
      {step === 5 && ad && (
        <div className="space-y-6">
          {/* 5A: Product Sheet + Format Options + Generate Concepts */}
          <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('ugc.step5SheetTitle')}
                </h2>
                <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('ugc.step5SheetDesc')}
                </p>
              </div>
              <SecondaryButton
                disabled={busyAction === 'save_sheet'}
                onClick={() => void handleSaveSheet()}
              >
                {busyAction === 'save_sheet' ? t('common.loading') : t('ugc.saveSheetBtn')}
              </SecondaryButton>
            </div>

            {sheetDraft && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <TextInput
                  id="sheet-type"
                  label={t('ugc.sheetProductType')}
                  value={sheetDraft.suggested_category}
                  onChange={(e) =>
                    setSheetDraft((prev) =>
                      prev ? { ...prev, suggested_category: e.target.value } : prev,
                    )
                  }
                />
                <TextInput
                  id="sheet-logo"
                  label={t('ugc.sheetBrandText')}
                  value={sheetDraft.visible_text_and_logos.join(', ')}
                  onChange={(e) =>
                    setSheetDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            visible_text_and_logos: e.target.value
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          }
                        : prev,
                    )
                  }
                />
                <TextInput
                  id="sheet-colors"
                  label={t('ugc.sheetColors')}
                  value={sheetDraft.dominant_colors.join(', ')}
                  onChange={(e) =>
                    setSheetDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            dominant_colors: e.target.value
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          }
                        : prev,
                    )
                  }
                />
                <TextInput
                  id="sheet-materials"
                  label={t('ugc.sheetMaterials')}
                  value={sheetDraft.materials.join(', ')}
                  onChange={(e) =>
                    setSheetDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            materials: e.target.value
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          }
                        : prev,
                    )
                  }
                />
                <div className="md:col-span-2">
                  <TextArea
                    id="sheet-features"
                    label={t('ugc.sheetFeatures')}
                    value={sheetDraft.key_parts_and_features.join(', ')}
                    onChange={(e) =>
                      setSheetDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              key_parts_and_features: e.target.value
                                .split(',')
                                .map((s) => s.trim())
                                .filter(Boolean),
                            }
                          : prev,
                      )
                    }
                  />
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-[#EAE7E3] dark:border-[#2D2724]">
              <SelectField
                id="ugc-duration"
                label={t('ugc.durationLabel')}
                value={String(durationSeconds)}
                onChange={(e) => setDurationSeconds(Number(e.target.value) as UgcDurationOption)}
              >
                {durationOptions.map((d) => (
                  <option key={d} value={String(d)}>
                    {d}s
                  </option>
                ))}
              </SelectField>

              <SelectField
                id="ugc-lighting"
                label={t('ugc.lightingLabel')}
                value={lighting}
                onChange={(e) => setLighting(e.target.value as UgcLightingOption)}
              >
                {lightingOptions.map((l) => (
                  <option key={l} value={l}>
                    {t(`ugc.light_${l}`)}
                  </option>
                ))}
              </SelectField>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                {ad.plan_credits_charged <= 0
                  ? t('ugc.planChargeInfo', { credits: ugcCatalog?.plan_credits ?? 30 })
                  : freeRegensLeft > 0
                    ? t('ugc.freeRegensInfo', { count: freeRegensLeft })
                    : t('ugc.planChargeInfo', { credits: ugcCatalog?.plan_credits ?? 30 })}
              </p>
              <PrimaryButton
                loading={busyAction === 'concepts'}
                onClick={() => void handleGenerateConcepts()}
              >
                <Sparkles className="w-4 h-4" />
                <span>
                  {concepts.length > 0 ? t('ugc.regenConceptsBtn') : t('ugc.genConceptsBtn')}
                </span>
              </PrimaryButton>
            </div>
          </section>

          {/* 5B: 3 Hook Concepts */}
          {concepts.length > 0 && (
            <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
              <div>
                <h3 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('ugc.step5ConceptsTitle')}
                </h3>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('ugc.step5ConceptsDesc')}
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {concepts.map((c) => {
                  const chosen = selectedConceptIdx === c.index;
                  return (
                    <button
                      key={c.index}
                      type="button"
                      onClick={() => {
                        setSelectedConceptIdx(c.index);
                        setLighting(c.lighting);
                      }}
                      className={`p-4 rounded-xl border text-left space-y-2 transition-all flex flex-col justify-between ${
                        chosen
                          ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A]'
                      }`}
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                            {c.title}
                          </span>
                          {chosen && <Check className="w-4 h-4 text-[#E5540A] shrink-0" />}
                        </div>
                        <p className="text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]">
                          “{c.hook}”
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{c.angle}</p>
                      </div>
                      <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] pt-2 border-t border-[#EAE7E3]/70 dark:border-[#2D2724]">
                        {t(`ugc.light_${c.lighting}`)} · {c.visual_direction}
                      </p>
                    </button>
                  );
                })}
              </div>

              <div className="flex justify-end">
                <PrimaryButton
                  loading={busyAction === 'script'}
                  onClick={() => void handleGenerateScriptAndCopy()}
                >
                  <Sparkles className="w-4 h-4" />
                  <span>{shots.length > 0 ? t('ugc.rebuildScriptBtn') : t('ugc.buildScriptBtn')}</span>
                </PrimaryButton>
              </div>
            </section>
          )}

          {/* 5C: Editable Script, Shot List, and Facebook/WhatsApp Ad Copy */}
          {shots.length > 0 && (
            <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('ugc.step5ScriptTitle')}
                  </h3>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('ugc.step5ScriptDesc')}
                  </p>
                </div>
                <SecondaryButton
                  disabled={busyAction === 'save_script'}
                  onClick={() => void handleSaveScriptAndCopy()}
                >
                  {busyAction === 'save_script' ? t('common.loading') : t('ugc.saveScriptBtn')}
                </SecondaryButton>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <TextInput
                  id="ugc-script-title"
                  label={t('ugc.scriptTitleLabel')}
                  value={scriptDraft.title ?? ''}
                  onChange={(e) => setScriptDraft((p) => ({ ...p, title: e.target.value }))}
                />
                <TextInput
                  id="ugc-copy-headline"
                  label={t('ugc.adCopyHeadlineLabel')}
                  value={adCopyDraft.headline ?? ''}
                  onChange={(e) => setAdCopyDraft((p) => ({ ...p, headline: e.target.value }))}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="ugc-script-vo"
                    className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                  >
                    {t('ugc.fullVoiceoverLabel')}
                  </label>
                  {Boolean(scriptDraft.full_voiceover) && (
                    <button
                      type="button"
                      aria-label={t('prompt.clearPromptAria')}
                      onClick={() => {
                        setScriptDraft((p) => ({ ...p, full_voiceover: '' }));
                        if (userId) clearLocalPrompt(userId, 'ugc', 'voiceover');
                      }}
                      className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
                    >
                      {t('prompt.clearPrompt')}
                    </button>
                  )}
                </div>
                <TextArea
                  id="ugc-script-vo"
                  value={scriptDraft.full_voiceover ?? ''}
                  onChange={(e) => setScriptDraft((p) => ({ ...p, full_voiceover: e.target.value }))}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="ugc-copy-primary"
                    className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                  >
                    {t('ugc.adCopyPrimaryLabel')}
                  </label>
                  {Boolean(adCopyDraft.primary_text) && (
                    <button
                      type="button"
                      aria-label={t('prompt.clearPromptAria')}
                      onClick={() => {
                        setAdCopyDraft((p) => ({ ...p, primary_text: '' }));
                        if (userId) clearLocalPrompt(userId, 'ugc', 'adCopy');
                      }}
                      className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
                    >
                      {t('prompt.clearPrompt')}
                    </button>
                  )}
                </div>
                <TextArea
                  id="ugc-copy-primary"
                  value={adCopyDraft.primary_text ?? ''}
                  onChange={(e) => setAdCopyDraft((p) => ({ ...p, primary_text: e.target.value }))}
                />
              </div>

              <div className="space-y-3">
                <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                  {t('ugc.shotListHeading', { count: shotsDraft.length, sec: durationSeconds })}
                </p>
                <div className="space-y-3">
                  {shotsDraft.map((shot, idx) => (
                    <div
                      key={shot.shot_index}
                      className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                        <span>
                          Shot {shot.shot_index + 1} · {shot.role} · {shot.duration_seconds}s · {shot.camera_move}
                        </span>
                        {shot.angle_source === 'ai_inferred' && (
                          <span className="text-[#B8420A] dark:text-[#FF8C4C]">
                            {t('ugc.aiInferredLabel')}
                          </span>
                        )}
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <TextInput
                          label={t('ugc.shotOnScreenLabel')}
                          value={shot.on_screen_text}
                          onChange={(e) => {
                            const val = e.target.value;
                            setShotsDraft((prev) =>
                              prev.map((item, j) => (j === idx ? { ...item, on_screen_text: val } : item)),
                            );
                          }}
                        />
                        <TextInput
                          label={t('ugc.shotNarrationLabel')}
                          value={shot.narration_line}
                          onChange={(e) => {
                            const val = e.target.value;
                            setShotsDraft((prev) =>
                              prev.map((item, j) => (j === idx ? { ...item, narration_line: val } : item)),
                            );
                          }}
                        />
                      </div>
                      <TextArea
                        label={t('ugc.shotVisualPromptLabel')}
                        value={shot.visual_prompt}
                        onChange={(e) => {
                          const val = e.target.value;
                          setShotsDraft((prev) =>
                            prev.map((item, j) => (j === idx ? { ...item, visual_prompt: val } : item)),
                          );
                        }}
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 pt-2">
                <SecondaryButton onClick={() => setStep(4)}>
                  <ArrowLeft className="w-4 h-4" />
                  <span>{t('common.back')}</span>
                </SecondaryButton>
                <PrimaryButton onClick={() => setStep(6)}>
                  <span>{t('ugc.continueKeyframesBtn')}</span>
                  <ArrowRight className="w-4 h-4" />
                </PrimaryButton>
              </div>
            </section>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* STEP 6: KEYFRAME APPROVAL STORYBOARD                              */}
      {/* ================================================================= */}
      {step === 6 && ad && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('ugc.step6Title')}
              </h2>
              <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
                {t('ugc.step6Desc')}
              </p>
            </div>
            <PrimaryButton
              loading={busyAction === 'keyframes'}
              onClick={() => void handleGenerateKeyframes()}
            >
              <Sparkles className="w-4 h-4" />
              <span>
                {allKeyframesReady ? t('ugc.regenAllKeyframesBtn') : t('ugc.genKeyframesBtn')}
              </span>
            </PrimaryButton>
          </div>

          <input
            ref={replaceInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file && replacingShotIdx !== null) {
                void handleReplaceKeyframeFile(replacingShotIdx, file);
              }
              e.target.value = '';
            }}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {shots.map((shot) => {
              const qa = shot.qa_result;
              const isBusy =
                busyAction === `kf_regen_${shot.shot_index}` ||
                busyAction === `kf_replace_${shot.shot_index}`;
              return (
                <div
                  key={shot.shot_index}
                  className="p-3.5 rounded-2xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3 flex flex-col justify-between"
                >
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                      <span>
                        Shot {shot.shot_index + 1} · {shot.duration_seconds}s · {shot.role}
                      </span>
                      {qa && (
                        <span
                          className={
                            qa.qaUnavailable
                              ? 'text-[#6B6560] dark:text-[#B0A8A2]'
                              : qa.pass
                                ? 'text-[#15803D] dark:text-[#4ADE80]'
                                : 'text-amber-700 dark:text-amber-300'
                          }
                        >
                          {qa.qaUnavailable
                            ? t('ugc.qaUnavailableLabel')
                            : `QA ${qa.score ?? 0}/100 · ${qa.pass ? t('ugc.qaPassed') : t('ugc.qaNeedsReview')}`}
                        </span>
                      )}
                    </div>

                    <div className="aspect-[9/16] rounded-xl bg-[#1C1917] overflow-hidden flex items-center justify-center">
                      {shot.keyframe_url ? (
                        <img
                          src={shot.keyframe_url}
                          alt={`Shot ${shot.shot_index + 1}`}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <span className="text-xs text-white/60 px-3 text-center">
                          {t('ugc.keyframePending')}
                        </span>
                      )}
                    </div>

                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-snug">
                      {shot.angle_source === 'ai_inferred' ? `${t('ugc.aiInferredLabel')} · ` : ''}
                      {shot.camera_move}
                      {shot.on_screen_text ? ` · "${shot.on_screen_text}"` : ''}
                    </p>
                  </div>

                  {shot.keyframe_url && (
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <SecondaryButton
                        disabled={isBusy}
                        onClick={() => {
                          setEditKfShot(shot);
                          setEditKfPrompt(shot.visual_prompt);
                        }}
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>{t('ugc.editRegenShot')}</span>
                      </SecondaryButton>
                      <SecondaryButton
                        disabled={isBusy}
                        onClick={() => {
                          setReplacingShotIdx(shot.shot_index);
                          replaceInputRef.current?.click();
                        }}
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>{t('ugc.replaceShotPhoto')}</span>
                      </SecondaryButton>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <SecondaryButton onClick={() => setStep(5)}>
              <ArrowLeft className="w-4 h-4" />
              <span>{t('common.back')}</span>
            </SecondaryButton>
            <PrimaryButton
              disabled={!allKeyframesReady}
              onClick={() => setStep(7)}
            >
              <span>{t('ugc.approveStoryboardBtn')}</span>
              <ArrowRight className="w-4 h-4" />
            </PrimaryButton>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP 7: SOUND (VOICE, AD-SAFE MUSIC, SFX)                         */}
      {/* ================================================================= */}
      {step === 7 && ad && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          <div>
            <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.step7Title')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
              {t('ugc.step7Desc')}
            </p>
          </div>

          <VoicePicker
            voices={voices}
            languages={languages}
            addons={addons}
            language={ad.language}
            voiceId={voiceId}
            onSelectStandardVoice={(nextId) => {
              setVoiceProvider('gemini');
              setVoiceId(nextId);
              setPremiumVoiceId(null);
            }}
            voiceProvider={voiceProvider}
            onSelectVoiceProvider={setVoiceProvider}
            premiumVoiceId={premiumVoiceId}
            onSelectPremiumVoice={(pv) => {
              setVoiceProvider('eleven_v3');
              setPremiumVoiceId(pv.id);
            }}
            onlyFreeCredits={false}
            voiceSpeed={voiceSpeed}
            onVoiceSpeedChange={setVoiceSpeed}
            showSpeedSlider
            sliderId="ugc-voice-speed"
            label={t('wizard.voiceLabel')}
          />

          {/* 3 Suggested Ad-Safe Music Tracks */}
          <div className="space-y-3 pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724]">
            <div className="flex items-center gap-2">
              <Music className="w-4 h-4 text-[#E5540A]" />
              <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('ugc.adSafeMusicHeading')}
              </p>
            </div>

            {musicLoading ? (
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('common.loading')}</p>
            ) : (
              <div className="space-y-2.5">
                {musicNotice && (
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{musicNotice}</p>
                )}

                <button
                  type="button"
                  onClick={() => setMusicTrackId(null)}
                  className={`w-full p-3.5 rounded-xl border text-left text-sm flex items-center justify-between ${
                    musicTrackId === null
                      ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                      : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
                  }`}
                >
                  <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('wizard.musicNone')}
                  </span>
                  {musicTrackId === null && <Check className="w-4 h-4 text-[#E5540A]" />}
                </button>

                {musicSuggestions.map((track) => {
                  const chosen = musicTrackId === track.id;
                  return (
                    <div
                      key={track.id}
                      className={`p-3.5 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        chosen
                          ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setMusicTrackId(track.id)}
                        className="text-left flex-1 min-w-0"
                      >
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {track.title}
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                          {track.bpm} BPM · {track.license_note}
                        </p>
                      </button>
                      <div className="flex items-center gap-2.5 shrink-0">
                        {track.audio_url && (
                          <audio controls src={track.audio_url} className="h-8 max-w-[190px]" />
                        )}
                        {chosen && <Check className="w-4 h-4 text-[#E5540A]" />}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sound Effects Toggle */}
          <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Volume2 className="w-4 h-4 text-[#E5540A]" />
                <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('ugc.sfxToggleTitle')}
                </p>
              </div>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {addons?.sfx_enabled ? t('ugc.sfxToggleDesc') : t('wizard.sfxDisabled')}
              </p>
            </div>
            <input
              type="checkbox"
              disabled={!addons?.sfx_enabled}
              checked={Boolean(sfxEnabled && addons?.sfx_enabled)}
              onChange={(e) => setSfxEnabled(e.target.checked)}
              className="w-5 h-5 mt-1 accent-[#E5540A]"
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <SecondaryButton onClick={() => setStep(6)}>
              <ArrowLeft className="w-4 h-4" />
              <span>{t('common.back')}</span>
            </SecondaryButton>
            <PrimaryButton
              loading={busyAction === 'approve'}
              onClick={() => void handleApproveAndSaveSound()}
            >
              <span>{t('ugc.continueQuoteBtn')}</span>
              <ArrowRight className="w-4 h-4" />
            </PrimaryButton>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP 8: QUOTE & PRODUCE PROGRESS                                  */}
      {/* ================================================================= */}
      {step === 8 && ad && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          <div>
            <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('ugc.step8Title')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
              {t('ugc.step8Desc')}
            </p>
          </div>

          {ad.stage !== 'producing' ? (
            <>
              {/* Video Tier Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                {(ugcCatalog?.tiers ??
                  VIDEO_TIERS.map((id) => ({
                    id,
                    label: id.charAt(0).toUpperCase() + id.slice(1),
                    description: '',
                    credits_per_sec: id === 'lite' ? 3 : id === 'standard' ? 6 : 12,
                  }))).map((tOpt) => {
                  const chosen = tier === tOpt.id;
                  const rec = tOpt.id === 'standard';
                  return (
                    <button
                      key={tOpt.id}
                      type="button"
                      onClick={() => setTier(tOpt.id as VideoTier)}
                      className={`p-4 rounded-xl border text-left space-y-1.5 transition-all ${
                        chosen
                          ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                          {tOpt.label}
                          {rec ? ` · ${t('ugc.recommendedLabel')}` : ''}
                        </span>
                        {chosen && <Check className="w-4 h-4 text-[#E5540A]" />}
                      </div>
                      <p className="text-xs font-mono font-semibold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums">
                        {t('ugc.tierRateMeta', {
                          credits:
                            tOpt.id === 'lite' && 'credits_per_sec' in tOpt
                              ? tOpt.credits_per_sec
                              : tOpt.credits_per_sec,
                        })}
                      </p>
                    </button>
                  );
                })}
              </div>

              {/* Itemized Stage Cost Breakdown */}
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('ugc.quoteBreakdownTitle')}
                  </p>
                  {quoteLoading && (
                    <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('wizard.quoteLoading')}
                    </span>
                  )}
                </div>

                {liveQuote && (
                  <div className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724] text-sm">
                    <div className="py-2 flex items-center justify-between text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      <span>{t('ugc.alreadySettledLabel')}</span>
                      <span className="font-mono tabular-nums">
                        {t('ugc.settledSummary', { plan: ad.plan_credits_charged })}
                      </span>
                    </div>
                    {liveQuote.lines.map((line) => (
                      <div
                        key={line.key}
                        className="py-2.5 flex items-center justify-between gap-3"
                      >
                        <div>
                          <p className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                            {line.label}
                          </p>
                          <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                            {line.quantity} {line.unit}
                          </p>
                        </div>
                        <span className="font-mono font-semibold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                          {line.credits} cr
                        </span>
                      </div>
                    ))}
                    <div className="pt-3 flex items-center justify-between font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                      <span>{t('ugc.produceReserveTotal')}</span>
                      <span className="font-mono tabular-nums text-[#E5540A]">
                        {liveQuote.produce_credits} {t('common.creditsSuffix')}
                      </span>
                    </div>
                  </div>
                )}

                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('ugc.refundGuaranteeNote')}
                </p>
              </div>

              {(ad.stage === 'stopped' || ad.stage === 'failed') && (
                <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 flex flex-wrap items-center justify-between gap-3">
                  <p className="text-xs font-medium text-amber-900 dark:text-amber-200">
                    {ad.stage === 'stopped' ? t('ugc.stoppedNotice') : t('ugc.failedNotice')}
                  </p>
                  <SecondaryButton
                    disabled={busyAction === 'retry'}
                    onClick={() => void handleRetryProduce()}
                  >
                    <RefreshCw className="w-4 h-4" />
                    <span>{t('ugc.retryProduceBtn')}</span>
                  </SecondaryButton>
                </div>
              )}

              <div className="flex items-center justify-between gap-3">
                <SecondaryButton onClick={() => setStep(7)}>
                  <ArrowLeft className="w-4 h-4" />
                  <span>{t('common.back')}</span>
                </SecondaryButton>
                <PrimaryButton
                  loading={busyAction === 'produce'}
                  onClick={() => void handleProduceAd()}
                >
                  <Sparkles className="w-4 h-4" />
                  <span>{t('ugc.generateAdBtn')}</span>
                </PrimaryButton>
              </div>
            </>
          ) : (
            <div className="space-y-5">
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                    <span>{t('ugc.producingHeading')}</span>
                  </div>
                  <span className="font-mono text-xs font-bold tabular-nums text-[#E5540A]">
                    {jobState?.progress_pct ?? 5}%
                  </span>
                </div>
                <div className="h-2 rounded-full bg-[#EAE7E3] dark:bg-[#2D2724] overflow-hidden">
                  <div
                    className="h-full bg-[#E5540A] transition-all duration-500"
                    style={{ width: `${jobState?.progress_pct ?? 5}%` }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {shots.map((shot) => (
                  <div
                    key={shot.shot_index}
                    className="p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between text-xs"
                  >
                    <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                      Shot {shot.shot_index + 1} ({shot.duration_seconds}s)
                    </span>
                    <span className="text-[#6B6560] dark:text-[#B0A8A2]">
                      {shot.status ?? 'pending'}
                    </span>
                  </div>
                ))}
              </div>

              <div className="flex justify-end">
                <SecondaryButton
                  disabled={busyAction === 'stop'}
                  onClick={() => void handleStopProduce()}
                >
                  <Square className="w-4 h-4" />
                  <span>{t('pipeline.stopButton')}</span>
                </SecondaryButton>
              </div>
            </div>
          )}
        </section>
      )}

      {/* ================================================================= */}
      {/* STEP 9: RESULT, MULTI-ASPECT DOWNLOADS & WHATSAPP SHARE           */}
      {/* ================================================================= */}
      {step === 9 && ad && (
        <div className="space-y-6">
          <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* 9:16 Video Player */}
            <div className="lg:col-span-5 space-y-2">
              <div className="aspect-[9/16] max-w-[320px] mx-auto rounded-2xl overflow-hidden bg-black border border-[#EAE7E3] dark:border-[#2D2724]">
                {ad.outputs?.master_9_16_url ? (
                  <video
                    controls
                    playsInline
                    src={ad.outputs.master_9_16_url}
                    className="w-full h-full object-contain"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-white/60 text-xs">
                    {t('ugc.videoNotReadyYet')}
                  </div>
                )}
              </div>
              <p className="text-center text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {t('ugc.aiAssistedLabel')}
              </p>
            </div>

            {/* Downloads, Ad Copy & WhatsApp Share */}
            <div className="lg:col-span-7 space-y-5">
              <div>
                <h2 className="font-display text-xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {scriptDraft.title || productName || t('ugc.resultHeading')}
                </h2>
                <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">
                  {t('ugc.resultSubheading')}
                </p>
              </div>

              {/* 9:16, 4:5, 1:1 Downloads */}
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('ugc.downloadsHeading')}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {(
                    [
                      { label: '9:16 Stories / Reels', url: ad.outputs?.master_9_16_url, file: 'ad-9x16.mp4' },
                      { label: '4:5 Meta Feed', url: ad.outputs?.feed_4_5_url, file: 'ad-4x5.mp4' },
                      { label: '1:1 Square', url: ad.outputs?.square_1_1_url, file: 'ad-1x1.mp4' },
                    ] as const
                  ).map((dl) =>
                    dl.url ? (
                      <a
                        key={dl.file}
                        href={dl.url}
                        download={dl.file}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[44px] px-3.5 py-2.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#E5540A] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] flex items-center justify-center gap-2 transition-colors"
                      >
                        <Download className="w-4 h-4 text-[#E5540A]" />
                        <span>{dl.label}</span>
                      </a>
                    ) : null,
                  )}
                </div>
              </div>

              {/* Ad Copy + Copy + Share to WhatsApp */}
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('ugc.adCopyBoxTitle')}
                  </p>
                  <div className="flex items-center gap-2">
                    <SecondaryButton
                      onClick={() => {
                        void navigator.clipboard?.writeText(adCopyFormatted);
                        setCopiedAdCopy(true);
                        window.setTimeout(() => setCopiedAdCopy(false), 2500);
                      }}
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>{copiedAdCopy ? t('ugc.copiedAdCopy') : t('ugc.copyAdCopyBtn')}</span>
                    </SecondaryButton>

                    <a
                      href={`https://wa.me/?text=${encodeURIComponent(whatsappShareText)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-[#E5540A] text-white text-sm font-semibold hover:bg-[#B8420A] transition-colors"
                    >
                      <Share2 className="w-4 h-4" />
                      <span>{t('ugc.shareWhatsappBtn')}</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                </div>
                <pre className="whitespace-pre-wrap text-xs text-[#44403C] dark:text-[#D6CFC9] font-sans leading-relaxed">
                  {adCopyFormatted}
                </pre>
              </div>
            </div>
          </section>

          {/* Fallback Notices + Single-Shot Motion Regen */}
          {ad.fallback_notices && ad.fallback_notices.length > 0 && (
            <section className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
              <h3 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('ugc.fallbackNoticesHeading')}
              </h3>
              <div className="space-y-2.5">
                {ad.fallback_notices.map((fn) => (
                  <div
                    key={fn.shot_index}
                    className="p-3.5 rounded-xl bg-[#FFF4EC]/70 dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] flex flex-wrap items-center justify-between gap-3 text-xs"
                  >
                    <p className="text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                      <strong>Shot {fn.shot_index + 1}:</strong> {fn.message} ({fn.credits_refunded} cr refunded)
                    </p>
                    <SecondaryButton
                      disabled={busyAction === `shot_${fn.shot_index}`}
                      onClick={() => void handleRegenerateMotionShot(fn.shot_index)}
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{t('ugc.regenShotMotionBtn')}</span>
                    </SecondaryButton>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* Keyframe Prompt Edit Modal */}
      <ModalSheet
        open={editKfShot !== null}
        onClose={() => setEditKfShot(null)}
        title={t('ugc.editKfModalTitle', { num: (editKfShot?.shot_index ?? 0) + 1 })}
      >
        <div className="space-y-4">
          <TextArea
            id="ugc-edit-kf-prompt"
            label={t('ugc.shotVisualPromptLabel')}
            value={editKfPrompt}
            onChange={(e) => setEditKfPrompt(e.target.value)}
          />
          <div className="flex gap-3">
            <SecondaryButton onClick={() => setEditKfShot(null)} className="flex-1">
              {t('common.cancel')}
            </SecondaryButton>
            <PrimaryButton
              loading={busyAction === `kf_regen_${editKfShot?.shot_index}`}
              onClick={() => {
                if (editKfShot) {
                  void handleRegenerateKeyframe(editKfShot.shot_index, editKfPrompt);
                }
              }}
              className="flex-1"
            >
              {t('ugc.regenKeyframeConfirmBtn')}
            </PrimaryButton>
          </div>
        </div>
      </ModalSheet>

      <UpgradePromptModal
        open={upgradeModal.open}
        reason={upgradeModal.reason}
        neededCredits={upgradeModal.needed}
        availableCredits={upgradeModal.available}
        onConfirmUpgrade={() => {
          setUpgradeModal({ open: false, reason: null });
          onGoCredits();
        }}
        onClose={() => setUpgradeModal({ open: false, reason: null })}
      />
    </div>
  );
};
