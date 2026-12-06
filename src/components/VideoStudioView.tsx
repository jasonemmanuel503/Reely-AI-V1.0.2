import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Captions,
  Check,
  CheckCircle2,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Info,
  Layers,
  Loader2,
  Mic,
  Palette,
  PauseCircle,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Users,
  Video,
  Volume2,
  Wand2,
} from 'lucide-react';
import { ApiError, apiFetch } from '../lib/api.ts';
import {
  clearLocalPrompt,
  loadLocalDraftSnapshot,
  loadLocalPrompt,
  useDraftAutosave,
} from '../lib/draftPersistence.ts';
import { t } from '../lib/i18n.ts';
import { MAX_PROJECT_CHARACTERS } from '../shared/credits.ts';
import {
  MOTION_PRESETS,
  type AddonsCatalogConfig,
  type AspectRatio,
  type BillingReturnOutcome,
  type CaptionPreset,
  type CharacterConsistencyMode,
  type CharacterItem,
  type CreationDraft,
  type CreditBalance,
  type Language,
  type MotionPreset,
  type StudioActionPayload,
  type StyleItem,
  type UpgradeReason,
  type VideoClipItem,
  type VideoClipRegenQuote,
  type VideoMode,
  type VideoPlanItem,
  type VideoPlanScene,
  type VideoProjectDetail,
  type VideoPublicCatalog,
  type VideoSceneItem,
  type VideoSceneRegenQuote,
  type VoiceItem,
  type VoiceProvider,
} from '../shared/types.ts';
import {
  getAccountTier,
  MAX_VIDEO_PROMPT_CHARS,
  planBilledSeconds,
  planStoryScenes,
  proposeHybridSceneTypes,
  VIDEO_TIER_SPECS,
  type ClientVideoQuote,
  type VideoTier,
} from '../shared/videoPricing.ts';
import { CaptionFontPicker } from './CaptionFontPicker.tsx';
import { CaptionStylePicker } from './CaptionStylePicker.tsx';
import { DEFAULT_CAPTION_FONT, normalizeCaptionFont } from '../shared/renderSpec.ts';
import { formatUploadApiError, uploadSignedFile } from './MediaUploader.tsx';
import { UpgradePromptModal } from './UpgradePromptModal.tsx';
import { VoicePicker } from './VoicePicker.tsx';
import { LanguagePicker } from './ui/LanguagePicker.tsx';
import {
  FancySlider,
  ModalSheet,
  PrimaryButton,
  SecondaryButton,
  SegmentedControl,
  TextArea,
  TextInput,
} from './ui/Primitives.tsx';
import { StyleCoverPreview } from './ui/StyleCoverPreview.tsx';

const ALLOWED_VIDEO_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_DOC_BYTES = 512 * 1024; // 512 KB .txt / .md prompt attachment limit

export interface VideoCreateDraftState {
  prompt: string;
  tier: VideoTier;
  orientation: AspectRatio;
  durationSeconds: number;
  sourceUploadId: string | null;
  rightsConfirmed: boolean;
  storyMode?: boolean;
  videoMode?: VideoMode;
  sfxEnabled?: boolean;
  styleId?: string;
  characterIds?: string[];
  characterMode?: CharacterConsistencyMode;
  chainLastFrame?: boolean;
  planSnapshot?: VideoPlanItem | null;
  narration?: boolean;
  language?: string;
  voiceId?: string;
  voiceProvider?: VoiceProvider;
  premiumVoiceId?: string | null;
  voiceSpeed?: number;
  captionsEnabled?: boolean;
  captionPreset?: CaptionPreset;
  captionFont?: string;
}

interface VideoQuoteApiResponse {
  quote: ClientVideoQuote;
  accountTier: 'free' | 'paid';
  minDuration: number;
  isFreeClipEligible: boolean;
  freeEligibility: {
    allowed: boolean;
    reason?: string;
    clips_used: number;
    clips_limit: number;
    max_clip_seconds: number;
  } | null;
  balance: CreditBalance;
  plan_already_paid_credits?: number;
  blockedReason?: UpgradeReason;
  canAfford: boolean;
}

function pickDefaultStandardVoiceId(
  voices: VoiceItem[],
  lang: string,
  onlyFreeCredits: boolean,
  preferredId?: string | null,
): string {
  const inLang = voices.filter((v) => v.language === lang);
  const pool = inLang.length > 0 ? inLang : voices;
  if (preferredId) {
    const match = pool.find((v) => v.id === preferredId);
    if (match && (!onlyFreeCredits || match.tier === 'standard')) {
      return match.id;
    }
  }
  if (onlyFreeCredits) {
    const std = pool.find((v) => v.tier === 'standard');
    if (std) return std.id;
  }
  return pool[0]?.id ?? 'voice_en_1';
}

export const VideoStudioView: React.FC<{
  projectId?: string | null;
  userId?: string;
  draftId?: string | null;
  draftUpdatedAt?: string | null;
  onDraftIdAssigned?: (draftId: string) => void;
  onDraftSaved?: (draft: CreationDraft) => void;
  onDraftConverted?: (draftId: string) => void;
  videoCatalog?: VideoPublicCatalog;
  styles?: StyleItem[];
  characters?: CharacterItem[];
  voices?: VoiceItem[];
  languages?: Language[];
  addons?: AddonsCatalogConfig;
  defaultLanguage?: string;
  balance: CreditBalance;
  isAdmin?: boolean;
  initialDraft?: Partial<VideoCreateDraftState> | null;
  returnBanner?: BillingReturnOutcome | null;
  onDismissReturnBanner?: () => void;
  pendingStudioAction?: StudioActionPayload | null;
  onConsumePendingAction?: () => void;
  onBack?: () => void;
  onCreated?: (projectId: string, balance: CreditBalance) => void;
  onBalanceChange: (balance: CreditBalance) => void;
  onProjectsRefresh?: () => void;
  onOpenProgress?: (projectId: string) => void;
  onRequestCreateUpgrade?: (
    draft: VideoCreateDraftState,
    reason: UpgradeReason,
  ) => Promise<void> | void;
  onRequestStudioUpgrade?: (
    payload: StudioActionPayload,
    reason: UpgradeReason,
  ) => Promise<void> | void;
}> = ({
  projectId = null,
  userId = '',
  draftId = null,
  draftUpdatedAt = null,
  onDraftIdAssigned,
  onDraftSaved,
  onDraftConverted,
  videoCatalog,
  styles = [],
  characters = [],
  voices = [],
  languages = [],
  addons,
  defaultLanguage = 'en',
  balance,
  isAdmin = false,
  initialDraft = null,
  returnBanner = null,
  onDismissReturnBanner,
  pendingStudioAction = null,
  onConsumePendingAction,
  onBack,
  onCreated,
  onBalanceChange,
  onProjectsRefresh,
  onOpenProgress,
  onRequestCreateUpgrade,
  onRequestStudioUpgrade,
}) => {
  const isDetailMode = Boolean(projectId);
  const videoSfxAvailable = Boolean(videoCatalog?.sfx_enabled ?? addons?.sfx_enabled);
  const sfxApplyToAiClips = Boolean(
    videoCatalog?.sfx_apply_to_animated_scenes ?? addons?.sfx_apply_to_animated_scenes,
  );

  // ---------------------------------------------------------------------------
  // Create Mode State
  // ---------------------------------------------------------------------------
  const accountTier = getAccountTier(balance);
  const onlyFreeCredits = accountTier === 'free';
  const minDuration =
    (accountTier === 'free'
      ? videoCatalog?.min_duration_seconds_free
      : videoCatalog?.min_duration_seconds_paid) ??
    videoCatalog?.min_duration_seconds ??
    10;
  const maxDuration = videoCatalog?.max_duration_seconds ?? 180;

  const clampDur = useCallback(
    (raw: number) => Math.min(maxDuration, Math.max(minDuration, Math.round(raw))),
    [maxDuration, minDuration],
  );

  const reconciledSeed = useMemo(() => {
    if (isDetailMode) {
      return { state: {} as Partial<VideoCreateDraftState>, draftId: null as string | null, updatedAt: null as string | null };
    }
    const localSnap = userId ? loadLocalDraftSnapshot(userId, 'video', draftId) : null;
    const localPrompt = userId ? loadLocalPrompt(userId, 'video', 'prompt') : null;
    const srvTs = draftUpdatedAt ? Date.parse(draftUpdatedAt) : 0;
    const localTs = localSnap?.updated_at ? Date.parse(localSnap.updated_at) : 0;
    const useLocal = Boolean(localSnap && (!initialDraft || localTs > srvTs));
    const chosen: Partial<VideoCreateDraftState> = useLocal
      ? ((localSnap?.payload as Partial<VideoCreateDraftState>) ?? {})
      : (initialDraft ?? (localSnap?.payload as Partial<VideoCreateDraftState>) ?? {});
    const chosenTs = Math.max(srvTs || 0, localTs || 0);
    const promptTs = localPrompt?.updated_at ? Date.parse(localPrompt.updated_at) : 0;
    const resolvedPrompt =
      localPrompt && (promptTs >= chosenTs || !chosen.prompt)
        ? localPrompt.text
        : chosen.prompt ?? '';
    return {
      state: { ...chosen, prompt: resolvedPrompt },
      draftId: draftId ?? localPrompt?.draftId ?? localSnap?.id ?? null,
      updatedAt: draftUpdatedAt ?? localSnap?.updated_at ?? null,
    };
  }, []);
  const seed = reconciledSeed.state;

  const [prompt, setPrompt] = useState(() => seed.prompt ?? '');
  const [tier, setTier] = useState<VideoTier>(() => seed.tier ?? 'standard');
  const [orientation, setOrientation] = useState<AspectRatio>(
    () => seed.orientation ?? '9:16',
  );
  const [durationSeconds, setDurationSeconds] = useState<number>(() =>
    clampDur(
      seed.durationSeconds ??
        (accountTier === 'free' ? Math.max(minDuration, Math.min(10, videoCatalog?.free_limits.clip_seconds ?? 8)) : 10),
    ),
  );

  // Story Mode & Hybrid/Full Mode state
  const [storyMode, setStoryMode] = useState<boolean>(() => Boolean(seed.storyMode));
  const [videoMode, setVideoMode] = useState<VideoMode>(
    () =>
      seed.videoMode ??
      seed.planSnapshot?.params.mode ??
      (seed.storyMode ? 'hybrid' : 'full'),
  );
  const [sfxEnabled, setSfxEnabled] = useState<boolean>(
    () =>
      !onlyFreeCredits &&
      Boolean(videoCatalog?.sfx_enabled ?? addons?.sfx_enabled) &&
      Boolean(seed.sfxEnabled),
  );
  const [styleId, setStyleId] = useState<string>(
    () => seed.styleId ?? styles[0]?.id ?? '',
  );
  const [characterMode, setCharacterMode] = useState<CharacterConsistencyMode>(() => {
    if (seed.characterMode) return seed.characterMode;
    if (seed.characterIds && seed.characterIds.length > 0) return 'every_scene';
    return 'off';
  });
  const [characterIds, setCharacterIds] = useState<string[]>(() =>
    Array.isArray(seed.characterIds)
      ? seed.characterIds.slice(0, MAX_PROJECT_CHARACTERS)
      : [],
  );
  const [chainLastFrame, setChainLastFrame] = useState<boolean>(
    () => seed.chainLastFrame ?? true,
  );

  // Phase 4B-1 Story Plan & Review State
  const [draftPlan, setDraftPlan] = useState<VideoPlanItem | null>(
    () => seed.planSnapshot ?? null,
  );
  const [editedTitle, setEditedTitle] = useState<string>(
    () => seed.planSnapshot?.plan.title ?? '',
  );
  const [editedScript, setEditedScript] = useState<string>(
    () => seed.planSnapshot?.plan.full_script ?? '',
  );
  const [editedScenes, setEditedScenes] = useState<VideoPlanScene[]>(
    () => seed.planSnapshot?.plan.scenes ?? [],
  );
  const [planDirty, setPlanDirty] = useState(false);
  const [planWriting, setPlanWriting] = useState(false);
  const [planSaving, setPlanSaving] = useState(false);
  const [planSavedBadge, setPlanSavedBadge] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [plansRemainingOverride, setPlansRemainingOverride] = useState<number | null>(null);

  // Phase 4B-1 Optional Narration + Captions State (OFF by default)
  const [narrationEnabled, setNarrationEnabled] = useState<boolean>(() =>
    Boolean(seed.narration),
  );
  const [voiceLanguage, setVoiceLanguage] = useState<string>(
    () => seed.language ?? defaultLanguage ?? 'en',
  );
  const [voiceId, setVoiceId] = useState<string>(() =>
    pickDefaultStandardVoiceId(
      voices,
      seed.language ?? defaultLanguage ?? 'en',
      onlyFreeCredits,
      seed.voiceId,
    ),
  );
  const [voiceProvider, setVoiceProvider] = useState<VoiceProvider>(() =>
    !onlyFreeCredits &&
    Boolean(addons?.premium_voice_enabled) &&
    seed.voiceProvider === 'eleven_v3'
      ? 'eleven_v3'
      : 'gemini',
  );
  const [premiumVoiceId, setPremiumVoiceId] = useState<string | null>(() =>
    !onlyFreeCredits &&
    Boolean(addons?.premium_voice_enabled) &&
    seed.premiumVoiceId
      ? seed.premiumVoiceId
      : null,
  );
  const [voiceSpeed, setVoiceSpeed] = useState<number>(() => {
    const raw = seed.voiceSpeed ?? 1.0;
    return Math.max(0.85, Math.min(1.15, raw));
  });
  const [captionsEnabled, setCaptionsEnabled] = useState<boolean>(
    () => seed.captionsEnabled ?? true,
  );
  const [captionPreset, setCaptionPreset] = useState<CaptionPreset>(
    () => seed.captionPreset ?? 'bold_pop',
  );
  const [captionFont, setCaptionFont] = useState<string>(() =>
    normalizeCaptionFont(
      seed.captionFont ??
        languages.find((l) => l.code === (seed.language ?? 'en'))?.caption_font ??
        DEFAULT_CAPTION_FONT,
    ),
  );

  useEffect(() => {
    if (!styleId && styles.length > 0) {
      setStyleId(styles[0].id);
    }
  }, [styleId, styles]);

  useEffect(() => {
    if (voices.length > 0 && !voices.some((v) => v.id === voiceId)) {
      setVoiceId(pickDefaultStandardVoiceId(voices, voiceLanguage, onlyFreeCredits));
    }
  }, [voices, voiceId, voiceLanguage, onlyFreeCredits]);

  // First-frame image attachment
  const [rightsConfirmed, setRightsConfirmed] = useState(() =>
    Boolean(seed.rightsConfirmed),
  );
  const [sourceUploadId, setSourceUploadId] = useState<string | null>(
    () => seed.sourceUploadId ?? null,
  );
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string | null>(null);
  const [sourceFileName, setSourceFileName] = useState<string | null>(null);
  const [imageUploading, setImageUploading] = useState(false);
  const [imageUploadPct, setImageUploadPct] = useState(0);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const requestIdRef = useRef<string>(crypto.randomUUID());

  // Prompt enhance state
  const [enhancing, setEnhancing] = useState(false);
  const [enhanceRemaining, setEnhanceRemaining] = useState<number | null>(
    () => videoCatalog?.allowance_remaining?.enhance_prompt_remaining ?? null,
  );
  const [enhanceError, setEnhanceError] = useState<string | null>(null);

  // Quote & generate state
  const [quoteData, setQuoteData] = useState<VideoQuoteApiResponse | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Upgrade modal state (shared across create + enhance + regen)
  const [upgradeModal, setUpgradeModal] = useState<{
    open: boolean;
    reason: UpgradeReason;
    needed?: number;
    available?: number;
    studioPayload?: StudioActionPayload;
  } | null>(null);
  const [upgradeBusy, setUpgradeBusy] = useState(false);

  // ---------------------------------------------------------------------------
  // Detail / Timeline Mode State
  // ---------------------------------------------------------------------------
  const [detail, setDetail] = useState<VideoProjectDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(Boolean(projectId));
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailNotice, setDetailNotice] = useState<string | null>(null);
  const [retryingDetail, setRetryingDetail] = useState(false);

  // Regenerate chain modal state
  const [regenModalClip, setRegenModalClip] = useState<VideoClipItem | null>(null);
  const [regenQuote, setRegenQuote] = useState<VideoClipRegenQuote | null>(null);
  const [regenQuoteLoading, setRegenQuoteLoading] = useState(false);
  const [regenPrompt, setRegenPrompt] = useState('');
  const [regenSfxPrompt, setRegenSfxPrompt] = useState('');
  const [regenKeyframe, setRegenKeyframe] = useState(false);
  const [regenRunning, setRegenRunning] = useState(false);
  const [regenError, setRegenError] = useState<string | null>(null);

  // Regenerate animated-image scene modal state
  const [regenModalScene, setRegenModalScene] = useState<VideoSceneItem | null>(null);
  const [regenSceneQuote, setRegenSceneQuote] = useState<VideoSceneRegenQuote | null>(null);
  const [regenSceneQuoteLoading, setRegenSceneQuoteLoading] = useState(false);
  const [regenScenePrompt, setRegenScenePrompt] = useState('');
  const [regenSceneSfxPrompt, setRegenSceneSfxPrompt] = useState('');
  const [regenSceneMotion, setRegenSceneMotion] = useState<MotionPreset>('slow_zoom_in');
  const [regenSceneRunning, setRegenSceneRunning] = useState(false);
  const [regenSceneError, setRegenSceneError] = useState<string | null>(null);

  // Keep duration clamped when catalog bounds load/update
  useEffect(() => {
    setDurationSeconds((prev) => clampDur(prev));
  }, [clampDur]);

  useEffect(() => {
    if (videoCatalog?.allowance_remaining) {
      setEnhanceRemaining(videoCatalog.allowance_remaining.enhance_prompt_remaining);
    }
  }, [videoCatalog]);

  // Revoke object URL cleanly
  useEffect(() => {
    return () => {
      if (sourcePreviewUrl && sourcePreviewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(sourcePreviewUrl);
      }
    };
  }, [sourcePreviewUrl]);

  const effectiveCharacterIds = useMemo(
    () => (storyMode && characterMode !== 'off' ? characterIds.slice(0, MAX_PROJECT_CHARACTERS) : []),
    [storyMode, characterMode, characterIds],
  );
  const effectiveCharacterMode: CharacterConsistencyMode =
    storyMode && effectiveCharacterIds.length > 0 ? characterMode : 'off';

  const enabledPremiumVoices = useMemo(
    () => (addons?.premium_voices ?? []).filter((v) => v.enabled),
    [addons?.premium_voices],
  );
  const selectedPremiumVoice = useMemo(
    () => enabledPremiumVoices.find((v) => v.id === premiumVoiceId) ?? null,
    [enabledPremiumVoices, premiumVoiceId],
  );
  const effectiveVoiceProvider: VoiceProvider =
    !onlyFreeCredits &&
    Boolean(addons?.premium_voice_enabled) &&
    voiceProvider === 'eleven_v3' &&
    selectedPremiumVoice !== null
      ? 'eleven_v3'
      : 'gemini';
  const effectiveNarration = storyMode && narrationEnabled;
  const effectiveSfx = !onlyFreeCredits && videoSfxAvailable && sfxEnabled;

  // Verify restored uploaded image still exists in user uploads
  useEffect(() => {
    if (isDetailMode || !sourceUploadId || sourcePreviewUrl) return;
    let cancelled = false;
    void apiFetch<Array<{ id: string; url?: string; filename?: string }>>('/api/uploads')
      .then((items) => {
        if (cancelled) return;
        const match = items.find((u) => u.id === sourceUploadId);
        if (match && match.url) {
          setSourcePreviewUrl(match.url);
          setSourceFileName(match.filename || 'First frame');
        } else {
          setSourceUploadId(null);
          setAttachNotice(t('prompt.missingUploadDropped'));
        }
      })
      .catch(() => {
        // Non-fatal check
      });
    return () => {
      cancelled = true;
    };
  }, [isDetailMode, sourceUploadId, sourcePreviewUrl]);

  const draftSnapshotPayload = useMemo(
    () => ({
      prompt,
      tier,
      orientation,
      durationSeconds,
      sourceUploadId,
      rightsConfirmed,
      storyMode,
      videoMode,
      sfxEnabled,
      styleId,
      characterIds: effectiveCharacterIds,
      characterMode: effectiveCharacterMode,
      chainLastFrame,
      planSnapshot: draftPlan,
      narration: narrationEnabled,
      language: voiceLanguage,
      voiceId,
      voiceProvider: effectiveVoiceProvider,
      premiumVoiceId: selectedPremiumVoice?.id ?? premiumVoiceId,
      voiceSpeed,
      captionsEnabled,
      captionPreset,
      captionFont,
    }),
    [
      prompt,
      tier,
      orientation,
      durationSeconds,
      sourceUploadId,
      rightsConfirmed,
      storyMode,
      videoMode,
      sfxEnabled,
      styleId,
      effectiveCharacterIds,
      effectiveCharacterMode,
      chainLastFrame,
      draftPlan,
      narrationEnabled,
      voiceLanguage,
      voiceId,
      effectiveVoiceProvider,
      selectedPremiumVoice?.id,
      premiumVoiceId,
      voiceSpeed,
      captionsEnabled,
      captionPreset,
      captionFont,
    ],
  );

  const autosave = useDraftAutosave({
    userId,
    kind: 'video',
    initialDraftId: reconciledSeed.draftId,
    initialUpdatedAt: reconciledSeed.updatedAt,
    step: 1,
    payload: draftSnapshotPayload as unknown as Record<string, unknown>,
    title: editedTitle.trim() || undefined,
    promptSlots: [{ slot: 'prompt', text: prompt }],
    disabled: isDetailMode || generating,
    onDraftIdAssigned,
    onDraftSaved,
  });

  const draftSaveStatusLabel =
    autosave.saveStatus === 'saving'
      ? t('drafts.statusSaving')
      : autosave.saveStatus === 'offline'
        ? t('drafts.statusOffline')
        : autosave.saveStatus === 'saved' || prompt.trim().length > 0
          ? t('prompt.draftSavedHint')
          : null;

  // Reset deduplication request_id whenever generation inputs change
  useEffect(() => {
    requestIdRef.current = crypto.randomUUID();
  }, [
    prompt,
    tier,
    orientation,
    durationSeconds,
    sourceUploadId,
    storyMode,
    videoMode,
    effectiveSfx,
    styleId,
    effectiveCharacterIds,
    effectiveCharacterMode,
    chainLastFrame,
    draftPlan?.id,
    draftPlan?.updated_at,
    effectiveNarration,
    voiceLanguage,
    voiceId,
    effectiveVoiceProvider,
    selectedPremiumVoice?.id,
    voiceSpeed,
    captionsEnabled,
    captionPreset,
    captionFont,
  ]);

  // Fetch authoritative server quote in Create Mode
  useEffect(() => {
    if (isDetailMode) return;
    if (!videoCatalog?.enabled && !isAdmin) return;

    let cancelled = false;
    setQuoteLoading(true);
    const timer = window.setTimeout(() => {
      const hasDraftPlan = storyMode && Boolean(draftPlan?.id);
      const quotePayload = hasDraftPlan
        ? {
            plan_id: draftPlan!.id,
            mode: videoMode,
            narration: effectiveNarration,
            sfx: effectiveSfx,
            voice_provider: effectiveNarration ? effectiveVoiceProvider : 'gemini',
            voice_id: effectiveNarration ? voiceId : undefined,
            premium_voice_id:
              effectiveNarration && effectiveVoiceProvider === 'eleven_v3'
                ? selectedPremiumVoice?.id
                : undefined,
            scenes: editedScenes.map((s) => ({
              source_type:
                videoMode === 'full' ? ('ai_clip' as const) : (s.source_type ?? 'ai_clip'),
              duration_seconds: Math.max(1, Math.round(s.duration_seconds)),
              sfx_prompt: s.sfx_prompt,
              features_character: Boolean(s.features_character),
            })),
            include_plan_fee: false,
          }
        : {
            tier,
            duration_seconds: durationSeconds,
            orientation,
            mode: videoMode,
            story_mode: storyMode,
            style_id: storyMode && styleId ? styleId : undefined,
            character_ids: effectiveCharacterIds,
            character_mode: effectiveCharacterMode,
            chain_last_frame: storyMode ? chainLastFrame : false,
            narration: effectiveNarration,
            sfx: effectiveSfx,
            voice_provider: effectiveNarration ? effectiveVoiceProvider : 'gemini',
            voice_id: effectiveNarration ? voiceId : undefined,
            premium_voice_id:
              effectiveNarration && effectiveVoiceProvider === 'eleven_v3'
                ? selectedPremiumVoice?.id
                : undefined,
            include_plan_fee: storyMode,
          };

      void apiFetch<VideoQuoteApiResponse>('/api/videos/quote', {
        method: 'POST',
        body: JSON.stringify(quotePayload),
      })
        .then((res) => {
          if (!cancelled) {
            setQuoteData(res);
          }
        })
        .catch(() => {
          if (!cancelled) setQuoteData(null);
        })
        .finally(() => {
          if (!cancelled) setQuoteLoading(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    isDetailMode,
    videoCatalog?.enabled,
    isAdmin,
    tier,
    durationSeconds,
    orientation,
    storyMode,
    videoMode,
    effectiveSfx,
    styleId,
    effectiveCharacterIds,
    effectiveCharacterMode,
    chainLastFrame,
    draftPlan?.id,
    draftPlan?.updated_at,
    editedScenes,
    effectiveNarration,
    effectiveVoiceProvider,
    voiceId,
    selectedPremiumVoice?.id,
  ]);

  // Load detail project in Detail Mode
  const loadDetail = useCallback(async () => {
    if (!projectId) return;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const data = await apiFetch<VideoProjectDetail>(`/api/videos/${projectId}`);
      setDetail(data);
    } catch (err) {
      setDetailError(err instanceof ApiError ? t(err.errorKey) : t('reel.loadError'));
    } finally {
      setDetailLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (isDetailMode) {
      void loadDetail();
    }
  }, [isDetailMode, loadDetail]);

  const openRegenerateModal = useCallback(
    async (
      clip: VideoClipItem,
      initialPromptOverride?: string,
      initialSfxOverride?: string,
    ) => {
      if (!projectId) return;
      setRegenModalClip(clip);
      setRegenPrompt(initialPromptOverride ?? clip.prompt);
      setRegenSfxPrompt(initialSfxOverride ?? clip.sfx_prompt ?? '');
      setRegenKeyframe(false);
      setRegenQuote(null);
      setRegenError(null);
      setRegenQuoteLoading(true);
      try {
        const q = await apiFetch<VideoClipRegenQuote>(
          `/api/videos/${projectId}/clips/${clip.clip_index}/regenerate/quote`,
        );
        setRegenQuote(q);
        setRegenKeyframe(Boolean(q.willRegenerateKeyframe));
        if (initialPromptOverride === undefined) {
          setRegenPrompt(q.clipPrompt);
        }
        if (initialSfxOverride === undefined) {
          setRegenSfxPrompt(q.sfxPrompt ?? clip.sfx_prompt ?? '');
        }
      } catch (err) {
        setRegenError(
          err instanceof ApiError
            ? typeof err.data?.error === 'string'
              ? err.data.error
              : t(err.errorKey)
            : t('video.clipRegenFailed'),
        );
      } finally {
        setRegenQuoteLoading(false);
      }
    },
    [projectId],
  );

  const openRegenerateSceneModal = useCallback(
    async (
      scene: VideoSceneItem,
      initialPromptOverride?: string,
      initialSfxOverride?: string,
      initialMotionOverride?: MotionPreset,
    ) => {
      if (!projectId) return;
      setRegenModalScene(scene);
      setRegenScenePrompt(initialPromptOverride ?? scene.prompt);
      setRegenSceneSfxPrompt(initialSfxOverride ?? scene.sfx_prompt ?? '');
      setRegenSceneMotion(initialMotionOverride ?? scene.motion_preset ?? 'slow_zoom_in');
      setRegenSceneQuote(null);
      setRegenSceneError(null);
      setRegenSceneQuoteLoading(true);
      try {
        const qParam =
          initialSfxOverride !== undefined
            ? `?sfx_prompt=${encodeURIComponent(initialSfxOverride)}`
            : '';
        const q = await apiFetch<VideoSceneRegenQuote>(
          `/api/videos/${projectId}/scenes/${scene.scene_index}/regenerate/quote${qParam}`,
        );
        setRegenSceneQuote(q);
        if (initialPromptOverride === undefined) {
          setRegenScenePrompt(q.scenePrompt || q.prompt || scene.prompt);
        }
        if (initialSfxOverride === undefined) {
          setRegenSceneSfxPrompt(q.sfxPrompt ?? scene.sfx_prompt ?? '');
        }
        if (initialMotionOverride === undefined && q.motionPreset) {
          setRegenSceneMotion(q.motionPreset);
        }
      } catch (err) {
        setRegenSceneError(
          err instanceof ApiError
            ? typeof err.data?.error === 'string'
              ? err.data.error
              : t(err.errorKey)
            : t('video.sceneRegenFailed'),
        );
      } finally {
        setRegenSceneQuoteLoading(false);
      }
    },
    [projectId],
  );

  // Resume pending studio action (after returning from billing)
  useEffect(() => {
    if (!isDetailMode || !detail || !pendingStudioAction) return;
    if (pendingStudioAction.projectId !== detail.id) return;

    if (
      pendingStudioAction.action === 'regenerate_video_clip' &&
      typeof pendingStudioAction.clipIndex === 'number'
    ) {
      const target = detail.clips.find(
        (c) => c.clip_index === pendingStudioAction.clipIndex,
      );
      onConsumePendingAction?.();
      if (target) {
        void openRegenerateModal(
          target,
          pendingStudioAction.videoPrompt,
          pendingStudioAction.sfxPrompt,
        );
      }
    } else if (
      pendingStudioAction.action === 'regenerate_video_scene' &&
      typeof pendingStudioAction.sceneIndex === 'number'
    ) {
      const targetScene = detail.video_scenes?.find(
        (s) => s.scene_index === pendingStudioAction.sceneIndex,
      );
      onConsumePendingAction?.();
      if (targetScene) {
        void openRegenerateSceneModal(
          targetScene,
          pendingStudioAction.videoPrompt,
          pendingStudioAction.sfxPrompt,
          pendingStudioAction.motionPreset,
        );
      }
    } else if (pendingStudioAction.action === 'retry_video') {
      onConsumePendingAction?.();
      if (detail.status === 'stopped_partial' || detail.status === 'failed') {
        void handleRetryProject();
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Handlers: Prompt Enhance & Attachments
  // ---------------------------------------------------------------------------
  const handleEnhancePrompt = async () => {
    setEnhanceError(null);
    if (prompt.trim().length < 3) {
      setEnhanceError(t('video.enhancePromptTooShort'));
      return;
    }
    setEnhancing(true);
    try {
      const res = await apiFetch<{
        prompt: string;
        used: number;
        limit: number | null;
        remaining: number | null;
      }>('/api/ai/enhance-prompt', {
        method: 'POST',
        timeoutMs: 60_000,
        body: JSON.stringify({
          prompt: prompt.trim(),
          orientation,
          tier,
        }),
      });
      setPrompt(res.prompt.slice(0, MAX_VIDEO_PROMPT_CHARS));
      setEnhanceRemaining(res.remaining);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429 && err.data?.upgradeReason === 'enhance_prompt_cap') {
        setEnhanceRemaining(0);
        setUpgradeModal({
          open: true,
          reason: 'enhance_prompt_cap',
        });
      } else if (err instanceof ApiError) {
        setEnhanceError(
          typeof err.data?.error === 'string' && err.data.error
            ? err.data.error
            : t(err.errorKey),
        );
      } else {
        setEnhanceError(t('video.enhanceError'));
      }
    } finally {
      setEnhancing(false);
    }
  };

  const handleSelectImageFile = async (file: File) => {
    setAttachError(null);
    setAttachNotice(null);

    if (!rightsConfirmed) {
      setAttachError(t('video.rightsRequired'));
      return;
    }

    const mime =
      file.type && ALLOWED_VIDEO_IMAGE_MIMES.has(file.type.toLowerCase())
        ? file.type.toLowerCase()
        : file.name.toLowerCase().endsWith('.png')
          ? 'image/png'
          : file.name.toLowerCase().endsWith('.webp')
            ? 'image/webp'
            : file.name.toLowerCase().match(/\.(jpe?g)$/)
              ? 'image/jpeg'
              : '';

    if (!ALLOWED_VIDEO_IMAGE_MIMES.has(mime)) {
      setAttachError(t('uploads.errorInvalidType'));
      return;
    }

    setImageUploading(true);
    setImageUploadPct(5);
    try {
      const result = await uploadSignedFile({
        file,
        kind: 'image',
        mime,
        rightsConfirmed: true,
        completeBody: { purpose: 'video' },
        onProgress: setImageUploadPct,
      });

      if (sourcePreviewUrl && sourcePreviewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(sourcePreviewUrl);
      }
      setSourceUploadId(result.upload.id);
      setSourceFileName(result.upload.filename || file.name);
      setSourcePreviewUrl(result.upload.url || URL.createObjectURL(file));
    } catch (err) {
      if (err instanceof ApiError) {
        setAttachError(
          typeof err.data?.error === 'string' && err.data.error
            ? err.data.error
            : formatUploadApiError(err),
        );
      } else {
        setAttachError(t('uploads.failed'));
      }
    } finally {
      setImageUploading(false);
      setImageUploadPct(0);
      if (imageInputRef.current) imageInputRef.current.value = '';
    }
  };

  const handleSelectDocFile = async (file: File) => {
    setAttachError(null);
    setAttachNotice(null);

    const lower = file.name.toLowerCase();
    const isTxtOrMd = lower.endsWith('.txt') || lower.endsWith('.md');
    if (!isTxtOrMd) {
      setAttachError(t('video.attachDocUnsupported'));
      if (docInputRef.current) docInputRef.current.value = '';
      return;
    }
    if (file.size > MAX_DOC_BYTES) {
      setAttachError(t('video.attachDocTooLarge'));
      if (docInputRef.current) docInputRef.current.value = '';
      return;
    }

    try {
      const rawText = (await file.text()).trim();
      if (!rawText) {
        setAttachError(t('video.attachDocEmpty'));
        return;
      }

      const separator = prompt.trim().length > 0 ? '\n\n' : '';
      const combined = `${prompt.trimEnd()}${separator}${rawText}`;
      const wasTruncated = combined.length > MAX_VIDEO_PROMPT_CHARS;
      setPrompt(combined.slice(0, MAX_VIDEO_PROMPT_CHARS));
      setAttachNotice(
        wasTruncated
          ? t('video.attachDocTruncated')
          : t('video.attachDocAppended', { name: file.name }),
      );
    } catch {
      setAttachError(t('uploads.failed'));
    } finally {
      if (docInputRef.current) docInputRef.current.value = '';
    }
  };

  const handleToggleCharacter = (id: string) => {
    setCharacterIds((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((item) => item !== id);
        if (next.length === 0) setCharacterMode('off');
        return next;
      }
      if (prev.length >= MAX_PROJECT_CHARACTERS) {
        return [...prev.slice(1), id];
      }
      return [...prev, id];
    });
  };

  const handleSelectCharacterMode = (nextMode: CharacterConsistencyMode) => {
    setCharacterMode(nextMode);
    if (nextMode !== 'off' && characterIds.length === 0 && characters.length > 0) {
      setCharacterIds([characters[0].id]);
    }
  };

  const buildDraftSnapshot = (): VideoCreateDraftState => ({
    prompt,
    tier,
    orientation,
    durationSeconds,
    sourceUploadId,
    rightsConfirmed,
    storyMode,
    videoMode,
    sfxEnabled,
    styleId,
    characterIds: effectiveCharacterIds,
    characterMode: effectiveCharacterMode,
    chainLastFrame,
    planSnapshot: draftPlan,
    narration: narrationEnabled,
    language: voiceLanguage,
    voiceId,
    voiceProvider: effectiveVoiceProvider,
    premiumVoiceId: selectedPremiumVoice?.id ?? premiumVoiceId,
    voiceSpeed,
    captionsEnabled,
    captionPreset,
    captionFont,
  });

  const handleSwitchVideoMode = (nextMode: VideoMode) => {
    setVideoMode(nextMode);
    if (draftPlan && editedScenes.length > 0) {
      const proposedTypes =
        nextMode === 'hybrid'
          ? proposeHybridSceneTypes(
              editedScenes.length,
              videoCatalog?.video_animated_fraction ?? 0.3,
            )
          : editedScenes.map(() => 'ai_clip' as const);
      setEditedScenes((prev) =>
        prev.map((sc, idx) => ({
          ...sc,
          source_type: proposedTypes[idx] ?? 'ai_clip',
        })),
      );
      setPlanDirty(true);
      setPlanSavedBadge(false);
    }
  };

  const handleWritePlan = async () => {
    setPlanError(null);
    setCreateError(null);
    setPlanSavedBadge(false);
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length < 3 || trimmedPrompt.length > MAX_VIDEO_PROMPT_CHARS) {
      setPlanError(t('video.invalidPrompt'));
      return;
    }

    setPlanWriting(true);
    try {
      const res = await apiFetch<{
        plan: VideoPlanItem;
        balance: CreditBalance;
        freeCapInfo: {
          plansUsed: number;
          plansLimit: number | null;
          plansRemaining: number | null;
        };
      }>('/api/videos/plan', {
        method: 'POST',
        timeoutMs: 120_000,
        body: JSON.stringify({
          prompt: trimmedPrompt,
          tier,
          mode: videoMode,
          duration_seconds: durationSeconds,
          orientation,
          style_id: styleId || undefined,
          character_ids: effectiveCharacterIds,
          character_mode: effectiveCharacterMode,
          chain_last_frame: chainLastFrame,
          language: voiceLanguage,
        }),
      });
      setDraftPlan(res.plan);
      setEditedTitle(res.plan.plan.title);
      setEditedScript(res.plan.plan.full_script);
      setEditedScenes(res.plan.plan.scenes);
      if (res.plan.params.mode === 'hybrid' || res.plan.params.mode === 'full') {
        setVideoMode(res.plan.params.mode);
      }
      setPlanDirty(false);
      setPlansRemainingOverride(res.freeCapInfo?.plansRemaining ?? null);
      onBalanceChange(res.balance);
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        const capMessage =
          err.data?.errorKey === 'video.planCapReached'
            ? t('video.planCapReached', {
                limit: Number(
                  err.data?.plansLimit ?? videoCatalog?.plan_free_monthly_cap ?? 3,
                ),
              })
            : typeof err.data?.error === 'string' && err.data.error
              ? err.data.error
              : t(err.errorKey);
        setPlanError(capMessage);
        if (onRequestCreateUpgrade) {
          setUpgradeModal({
            open: true,
            reason: 'video_insufficient',
            needed: Number(err.data?.needed ?? videoCatalog?.plan_credits_flat ?? 5),
            available: Number(err.data?.available ?? balance.total),
          });
        }
      } else if (err instanceof ApiError) {
        setPlanError(
          typeof err.data?.error === 'string' && err.data.error
            ? err.data.error
            : t(err.errorKey),
        );
      } else {
        setPlanError(t('pipeline.errorGeneric'));
      }
    } finally {
      setPlanWriting(false);
    }
  };

  const handleSavePlanEdits = async (): Promise<VideoPlanItem | null> => {
    if (!draftPlan) return null;
    setPlanError(null);
    setPlanSavedBadge(false);

    const spec = VIDEO_TIER_SPECS[draftPlan.params.tier];
    for (let i = 0; i < editedScenes.length; i++) {
      const s = editedScenes[i];
      if (!s.prompt || s.prompt.trim().length < 3) {
        setPlanError(t('video.invalidPrompt'));
        return null;
      }
      const rounded = Math.round(s.duration_seconds);
      const isAnimated = videoMode === 'hybrid' && s.source_type === 'animated_image';
      if (isAnimated) {
        if (rounded < 1 || rounded > 30) {
          setPlanError(t('video.planDurationOutOfRange'));
          return null;
        }
      } else if (spec.allowedClipDurations) {
        if (!spec.allowedClipDurations.includes(rounded)) {
          setPlanError(t('video.planDurationOutOfRange'));
          return null;
        }
      } else if (rounded < spec.minClipSeconds || rounded > spec.maxClipSeconds) {
        setPlanError(t('video.planDurationOutOfRange'));
        return null;
      }
    }

    setPlanSaving(true);
    try {
      const res = await apiFetch<{ plan: VideoPlanItem }>(
        `/api/videos/plan/${encodeURIComponent(draftPlan.id)}`,
        {
          method: 'PATCH',
          timeoutMs: 60_000,
          body: JSON.stringify({
            mode: videoMode,
            title: editedTitle.trim() || undefined,
            full_script: editedScript.trim() || undefined,
            scenes: editedScenes.map((s) => ({
              source_type:
                videoMode === 'full' ? ('ai_clip' as const) : (s.source_type ?? 'ai_clip'),
              motion_preset: s.motion_preset ?? 'slow_zoom_in',
              prompt: s.prompt.trim(),
              narration_text: s.narration_text,
              sfx_prompt: s.sfx_prompt,
              duration_seconds: Math.round(s.duration_seconds),
              features_character: Boolean(s.features_character),
            })),
          }),
        },
      );
      setDraftPlan(res.plan);
      setEditedTitle(res.plan.plan.title);
      setEditedScript(res.plan.plan.full_script);
      setEditedScenes(res.plan.plan.scenes);
      setPlanDirty(false);
      setPlanSavedBadge(true);
      return res.plan;
    } catch (err) {
      if (err instanceof ApiError) {
        setPlanError(
          typeof err.data?.error === 'string' && err.data.error
            ? err.data.error
            : t(err.errorKey),
        );
      } else {
        setPlanError(t('pipeline.errorGeneric'));
      }
      return null;
    } finally {
      setPlanSaving(false);
    }
  };

  const handleMoveScene = (idx: number, direction: -1 | 1) => {
    const nextIdx = idx + direction;
    if (nextIdx < 0 || nextIdx >= editedScenes.length) return;
    setEditedScenes((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, item);
      return copy.map((scene, i) => ({ ...scene, scene_index: i }));
    });
    setPlanDirty(true);
    setPlanSavedBadge(false);
  };

  const handleDeleteScene = (idx: number) => {
    if (editedScenes.length <= 1) return;
    setEditedScenes((prev) =>
      prev
        .filter((_, i) => i !== idx)
        .map((scene, i) => ({ ...scene, scene_index: i })),
    );
    setPlanDirty(true);
    setPlanSavedBadge(false);
  };

  const handleUpdateSceneField = <K extends keyof VideoPlanScene>(
    idx: number,
    field: K,
    value: VideoPlanScene[K],
  ) => {
    setEditedScenes((prev) =>
      prev.map((scene, i) => (i === idx ? { ...scene, [field]: value } : scene)),
    );
    setPlanDirty(true);
    setPlanSavedBadge(false);
  };

  const handleSwitchSceneSource = (
    idx: number,
    nextSource: 'ai_clip' | 'animated_image',
    tierKey: VideoTier,
  ) => {
    const spec = VIDEO_TIER_SPECS[tierKey];
    setEditedScenes((prev) =>
      prev.map((scene, i) => {
        if (i !== idx) return scene;
        let nextDur = Math.round(scene.duration_seconds);
        if (nextSource === 'ai_clip') {
          if (spec.allowedClipDurations && spec.allowedClipDurations.length > 0) {
            if (!spec.allowedClipDurations.includes(nextDur)) {
              nextDur = spec.allowedClipDurations.reduce((best, cur) =>
                Math.abs(cur - nextDur) < Math.abs(best - nextDur) ? cur : best,
              );
            }
          } else {
            nextDur = Math.min(spec.maxClipSeconds, Math.max(spec.minClipSeconds, nextDur));
          }
        } else {
          nextDur = Math.min(30, Math.max(1, nextDur));
        }
        return {
          ...scene,
          source_type: nextSource,
          duration_seconds: nextDur,
          motion_preset: scene.motion_preset ?? 'slow_zoom_in',
        };
      }),
    );
    setPlanDirty(true);
    setPlanSavedBadge(false);
  };

  const handleGenerateVideo = async () => {
    setCreateError(null);
    const trimmedPrompt = prompt.trim();
    if (!draftPlan && (trimmedPrompt.length < 3 || trimmedPrompt.length > MAX_VIDEO_PROMPT_CHARS)) {
      setCreateError(t('video.invalidPrompt'));
      return;
    }
    if (sourceUploadId && !rightsConfirmed) {
      setCreateError(t('video.rightsRequired'));
      return;
    }

    if (storyMode && draftPlan && planDirty) {
      const saved = await handleSavePlanEdits();
      if (!saved) {
        setCreateError(t('pipeline.errorGeneric'));
        return;
      }
    }

    if (effectiveNarration && effectiveVoiceProvider === 'eleven_v3' && onlyFreeCredits) {
      setUpgradeModal({
        open: true,
        reason: 'premium_voice',
      });
      return;
    }

    if (sfxEnabled && onlyFreeCredits) {
      setUpgradeModal({
        open: true,
        reason: 'sfx_addon',
      });
      return;
    }

    setGenerating(true);
    try {
      const usePlanId = storyMode && Boolean(draftPlan?.id);
      const res = await apiFetch<{
        projectId: string;
        jobId: string;
        balance: CreditBalance;
      }>('/api/videos', {
        method: 'POST',
        timeoutMs: 90_000,
        body: JSON.stringify({
          request_id: requestIdRef.current,
          ...(usePlanId
            ? {
                plan_id: draftPlan!.id,
                mode: videoMode,
                title: editedTitle.trim() || undefined,
              }
            : {
                prompt: trimmedPrompt,
                tier,
                duration_seconds: durationSeconds,
                orientation,
                mode: videoMode,
                story_mode: storyMode,
                style_id: storyMode && styleId ? styleId : undefined,
                character_ids: effectiveCharacterIds,
                character_mode: effectiveCharacterMode,
                chain_last_frame: storyMode ? chainLastFrame : false,
              }),
          source_upload_id: sourceUploadId,
          rights_confirmed: rightsConfirmed,
          narration: effectiveNarration,
          sfx: effectiveSfx,
          language: voiceLanguage,
          voice_id: effectiveNarration ? voiceId : undefined,
          voice_provider: effectiveNarration ? effectiveVoiceProvider : 'gemini',
          premium_voice_id:
            effectiveNarration && effectiveVoiceProvider === 'eleven_v3'
              ? selectedPremiumVoice?.id ?? null
              : null,
          voice_speed: voiceSpeed,
          captions_enabled: effectiveNarration ? captionsEnabled : false,
          caption_preset: captionPreset,
          caption_font: captionFont,
          draft_id: autosave.draftId ?? undefined,
        }),
      });
      requestIdRef.current = crypto.randomUUID();
      const convertedDraftId = autosave.draftId;
      autosave.markClearedOrConverted(true);
      if (convertedDraftId) {
        onDraftConverted?.(convertedDraftId);
      }
      onBalanceChange(res.balance);
      onCreated?.(res.projectId, res.balance);
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        setUpgradeModal({
          open: true,
          reason: 'video_insufficient',
          needed: Number(err.data?.needed ?? quoteData?.quote.total_credits ?? 0),
          available: Number(err.data?.available ?? balance.total),
        });
      } else if (err instanceof ApiError) {
        setCreateError(
          typeof err.data?.error === 'string' && err.data.error
            ? err.data.error
            : t(err.errorKey),
        );
      } else {
        setCreateError(t('pipeline.errorGeneric'));
      }
    } finally {
      setGenerating(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Handlers: Detail Mode Retry & Chain Regenerate
  // ---------------------------------------------------------------------------
  const handleRetryProject = async () => {
    if (!detail) return;
    setDetailError(null);
    setDetailNotice(null);
    setRetryingDetail(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        balance: CreditBalance;
      }>(`/api/videos/${detail.id}/retry`, {
        method: 'POST',
        timeoutMs: 45_000,
        body: JSON.stringify({}),
      });
      onBalanceChange(res.balance);
      onProjectsRefresh?.();
      if (onOpenProgress) {
        onOpenProgress(detail.id);
      } else {
        await loadDetail();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        setUpgradeModal({
          open: true,
          reason: 'video_insufficient',
          needed: Number(err.data?.needed ?? 0),
          available: Number(err.data?.available ?? balance.total),
          studioPayload: {
            projectId: detail.id,
            action: 'retry_video',
          },
        });
      } else {
        setDetailError(err instanceof ApiError ? t(err.errorKey) : t('pipeline.errorGeneric'));
      }
    } finally {
      setRetryingDetail(false);
    }
  };

  const handleConfirmRegen = async () => {
    if (!detail || !regenModalClip || !regenQuote) return;
    setRegenError(null);
    const trimmedPrompt = regenPrompt.trim();
    if (trimmedPrompt.length < 3 || trimmedPrompt.length > MAX_VIDEO_PROMPT_CHARS) {
      setRegenError(t('video.invalidPrompt'));
      return;
    }
    const trimmedSfx = regenSfxPrompt.trim();

    if (!regenQuote.canAfford) {
      setUpgradeModal({
        open: true,
        reason: 'regenerate_video_clip',
        needed: regenQuote.creditsRequired,
        available: regenQuote.balance.total,
        studioPayload: {
          projectId: detail.id,
          action: 'regenerate_video_clip',
          clipIndex: regenModalClip.clip_index,
          videoPrompt: trimmedPrompt,
          sfxPrompt: trimmedSfx,
        },
      });
      return;
    }

    setRegenRunning(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        clips: VideoClipItem[];
        regeneratedClipIndexes: number[];
        rendered_video_url?: string | null;
        thumbnail_url?: string | null;
        creditsCharged: number;
        balance: CreditBalance;
      }>(`/api/videos/${detail.id}/clips/${regenModalClip.clip_index}/regenerate`, {
        method: 'POST',
        timeoutMs: 180_000,
        body: JSON.stringify({
          prompt: trimmedPrompt,
          ...(regenQuote.isStoryMode
            ? {
                sfx_prompt: trimmedSfx,
                regenerate_keyframe: regenKeyframe,
              }
            : {}),
        }),
      });

      setDetail((prev) =>
        prev
          ? {
              ...prev,
              clips: res.clips,
              rendered_video_url: res.rendered_video_url ?? prev.rendered_video_url,
              thumbnail_url: res.thumbnail_url ?? prev.thumbnail_url,
            }
          : prev,
      );
      onBalanceChange(res.balance);
      onProjectsRefresh?.();
      setRegenModalClip(null);
      setDetailNotice(
        t('video.regenSuccess', {
          list: res.regeneratedClipIndexes.map((idx) => `#${idx + 1}`).join(', '),
          credits: res.creditsCharged,
        }),
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        setUpgradeModal({
          open: true,
          reason: 'regenerate_video_clip',
          needed: Number(err.data?.needed ?? regenQuote.creditsRequired),
          available: Number(err.data?.available ?? balance.total),
          studioPayload: {
            projectId: detail.id,
            action: 'regenerate_video_clip',
            clipIndex: regenModalClip.clip_index,
            videoPrompt: trimmedPrompt,
            sfxPrompt: trimmedSfx,
          },
        });
      } else if (err instanceof ApiError) {
        setRegenError(
          typeof err.data?.error === 'string' && err.data.error
            ? err.data.error
            : t(err.errorKey),
        );
      } else {
        setRegenError(t('video.clipRegenFailed'));
      }
    } finally {
      setRegenRunning(false);
    }
  };

  const handleConfirmSceneRegen = async () => {
    if (!detail || !regenModalScene || !regenSceneQuote) return;
    setRegenSceneError(null);
    const trimmedPrompt = regenScenePrompt.trim();
    if (trimmedPrompt.length < 3 || trimmedPrompt.length > MAX_VIDEO_PROMPT_CHARS) {
      setRegenSceneError(t('video.invalidPrompt'));
      return;
    }
    const trimmedSfx = regenSceneSfxPrompt.trim();

    if (!regenSceneQuote.canAfford) {
      setUpgradeModal({
        open: true,
        reason: 'regenerate_video_scene',
        needed: regenSceneQuote.creditsRequired,
        available: regenSceneQuote.balance.total,
        studioPayload: {
          projectId: detail.id,
          action: 'regenerate_video_scene',
          sceneIndex: regenModalScene.scene_index,
          videoPrompt: trimmedPrompt,
          sfxPrompt: trimmedSfx,
          motionPreset: regenSceneMotion,
        },
      });
      return;
    }

    setRegenSceneRunning(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        scene: VideoSceneItem;
        scenes: VideoSceneItem[];
        rendered_video_url?: string | null;
        thumbnail_url?: string | null;
        creditsCharged: number;
        balance: CreditBalance;
      }>(`/api/videos/${detail.id}/scenes/${regenModalScene.scene_index}/regenerate`, {
        method: 'POST',
        timeoutMs: 120_000,
        body: JSON.stringify({
          prompt: trimmedPrompt,
          sfx_prompt: trimmedSfx,
          motion_preset: regenSceneMotion,
        }),
      });

      setDetail((prev) =>
        prev
          ? {
              ...prev,
              video_scenes: res.scenes,
              rendered_video_url: res.rendered_video_url ?? prev.rendered_video_url,
              thumbnail_url: res.thumbnail_url ?? prev.thumbnail_url,
            }
          : prev,
      );
      onBalanceChange(res.balance);
      onProjectsRefresh?.();
      setRegenModalScene(null);
      setDetailNotice(
        t('video.sceneRegenSuccess', {
          num: regenModalScene.scene_index + 1,
          credits: res.creditsCharged,
        }),
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        setUpgradeModal({
          open: true,
          reason: 'regenerate_video_scene',
          needed: Number(err.data?.needed ?? regenSceneQuote.creditsRequired),
          available: Number(err.data?.available ?? balance.total),
          studioPayload: {
            projectId: detail.id,
            action: 'regenerate_video_scene',
            sceneIndex: regenModalScene.scene_index,
            videoPrompt: trimmedPrompt,
            sfxPrompt: trimmedSfx,
            motionPreset: regenSceneMotion,
          },
        });
      } else if (err instanceof ApiError) {
        setRegenSceneError(
          typeof err.data?.error === 'string' && err.data.error
            ? err.data.error
            : t(err.errorKey),
        );
      } else {
        setRegenSceneError(t('video.sceneRegenFailed'));
      }
    } finally {
      setRegenSceneRunning(false);
    }
  };

  const handleDownloadMp4 = async () => {
    if (!detail) return;
    try {
      const res = await apiFetch<{ downloadUrl: string; filename: string }>(
        `/api/projects/${detail.id}/render/download`,
      );
      const a = document.createElement('a');
      a.href = res.downloadUrl;
      a.download = res.filename || 'video.mp4';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      if (detail.rendered_video_url) {
        const a = document.createElement('a');
        a.href = detail.rendered_video_url;
        a.download = 'reely-video.mp4';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    }
  };

  const handleConfirmUpgrade = () => {
    if (!upgradeModal) return;
    setUpgradeBusy(true);

    if (upgradeModal.studioPayload && onRequestStudioUpgrade) {
      Promise.resolve(onRequestStudioUpgrade(upgradeModal.studioPayload, upgradeModal.reason))
        .catch(() => {})
        .finally(() => {
          setUpgradeBusy(false);
          setUpgradeModal(null);
        });
      return;
    }

    if (onRequestCreateUpgrade) {
      Promise.resolve(
        onRequestCreateUpgrade(buildDraftSnapshot(), upgradeModal.reason),
      )
        .catch(() => {})
        .finally(() => {
          setUpgradeBusy(false);
          setUpgradeModal(null);
        });
      return;
    }

    setUpgradeBusy(false);
    setUpgradeModal(null);
  };

  // Planned clips summary for instant visual feedback before quote resolves
  const localPlan = useMemo(() => {
    try {
      return storyMode
        ? planStoryScenes(tier, durationSeconds)
        : planBilledSeconds(tier, durationSeconds);
    } catch {
      return null;
    }
  }, [tier, durationSeconds, storyMode]);

  const durationPresets = useMemo(() => {
    const raw = [minDuration, 10, 15, 30, 60, 120];
    return Array.from(
      new Set(raw.filter((s) => s >= minDuration && s <= maxDuration)),
    ).sort((a, b) => a - b);
  }, [minDuration, maxDuration]);

  // ---------------------------------------------------------------------------
  // Render: Detail / Timeline View
  // ---------------------------------------------------------------------------
  if (isDetailMode) {
    if (detailLoading) {
      return (
        <div className="max-w-4xl mx-auto py-16 flex flex-col items-center justify-center gap-3 text-[#6B6560] dark:text-[#B0A8A2]">
          <Loader2 className="w-7 h-7 animate-spin text-[#E5540A]" />
          <p className="text-sm">{t('common.loading')}</p>
        </div>
      );
    }

    if (!detail) {
      return (
        <div className="max-w-2xl mx-auto p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
          <p className="text-sm text-[#DC2626] dark:text-[#F87171]">
            {detailError ?? t('reel.loadError')}
          </p>
          {onBack && (
            <SecondaryButton onClick={onBack}>
              <ArrowLeft className="w-4 h-4" />
              <span>{t('video.backToLibrary')}</span>
            </SecondaryButton>
          )}
        </div>
      );
    }

    const posterSrc = detail.thumbnail_url || detail.video_source_image_url || undefined;
    const isLandscape = detail.aspect_ratio === '16:9';

    return (
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {onBack && (
              <SecondaryButton onClick={onBack}>
                <ArrowLeft className="w-4 h-4" />
                <span>{t('video.backToLibrary')}</span>
              </SecondaryButton>
            )}
            <div className="min-w-0">
              <h1 className="font-display text-xl sm:text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                {detail.title || t('video.detailTitle')}
              </h1>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                {t('nav.video')} · {detail.length_tier}s · {detail.aspect_ratio ?? '9:16'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {detail.status === 'creating' && onOpenProgress && (
              <PrimaryButton onClick={() => onOpenProgress(detail.id)}>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t('home.viewProgress')}</span>
              </PrimaryButton>
            )}
            {detail.rendered_video_url && (
              <PrimaryButton onClick={() => void handleDownloadMp4()}>
                <Download className="w-4 h-4" />
                <span>{t('video.downloadMp4')}</span>
              </PrimaryButton>
            )}
          </div>
        </div>

        {returnBanner === 'paid' && (
          <div className="p-3.5 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 border border-[#16A34A]/25 text-xs font-semibold text-[#15803D] dark:text-[#4ADE80] flex items-center justify-between gap-3">
            <span>{t('billing.paymentPaid')}</span>
            {onDismissReturnBanner && (
              <button type="button" onClick={onDismissReturnBanner} className="underline">
                {t('common.dismiss')}
              </button>
            )}
          </div>
        )}

        {detailNotice && (
          <div className="p-3.5 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 border border-[#16A34A]/25 text-xs font-semibold text-[#15803D] dark:text-[#4ADE80] flex items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{detailNotice}</span>
            </span>
            <button type="button" onClick={() => setDetailNotice(null)} className="underline">
              {t('common.dismiss')}
            </button>
          </div>
        )}

        {detailError && (
          <div
            role="alert"
            className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/25 text-xs font-semibold text-[#DC2626] dark:text-[#F87171] flex items-center gap-2"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{detailError}</span>
          </div>
        )}

        {(detail.status === 'stopped_partial' || detail.status === 'failed') && (
          <div className="p-4 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-sm text-[#1C1917] dark:text-[#FAF8F6]">
              {detail.status === 'stopped_partial' ? (
                <PauseCircle className="w-5 h-5 text-[#E5540A] shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-5 h-5 text-[#DC2626] shrink-0 mt-0.5" />
              )}
              <p>
                {detail.status === 'stopped_partial'
                  ? t('video.stoppedPartialBanner')
                  : t('video.failedBanner')}
              </p>
            </div>
            <PrimaryButton
              onClick={() => void handleRetryProject()}
              loading={retryingDetail}
              className="shrink-0"
            >
              <RefreshCw className="w-4 h-4" />
              <span>
                {retryingDetail ? t('video.retryingBtn') : t('video.retryRemainingBtn')}
              </span>
            </PrimaryButton>
          </div>
        )}

        {/* Main Player Card */}
        <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] grid grid-cols-1 md:grid-cols-12 gap-6 items-start">
          <div
            className={`${
              isLandscape ? 'md:col-span-7 aspect-video' : 'md:col-span-5 aspect-[9/16] max-h-[520px] mx-auto w-full max-w-[292px]'
            } rounded-2xl overflow-hidden bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-center`}
          >
            {detail.rendered_video_url ? (
              <video
                key={detail.rendered_video_url}
                src={detail.rendered_video_url}
                poster={posterSrc}
                controls
                playsInline
                className="w-full h-full object-contain bg-black"
              />
            ) : posterSrc ? (
              <img
                src={posterSrc}
                alt={detail.title}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              <Film className="w-10 h-10 text-white/40" />
            )}
          </div>

          <div className={`${isLandscape ? 'md:col-span-5' : 'md:col-span-7'} space-y-4`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                <Film className="w-3.5 h-3.5" />
                <span>
                  {t(
                    detail.video_mode === 'hybrid'
                      ? 'video.videoModeMeta_hybrid'
                      : 'video.videoModeMeta_full',
                  )}
                </span>
              </span>
              {detail.sfx_enabled && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-medium text-[#44403C] dark:text-[#D6CFC9]">
                  <Volume2 className="w-3.5 h-3.5 text-[#E5540A]" />
                  <span>{t('video.sfxEnabledMeta')}</span>
                </span>
              )}
              {detail.story_mode && detail.style_name && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                  <Palette className="w-3.5 h-3.5" />
                  <span>{t('video.storyMetaStyle', { name: detail.style_name })}</span>
                </span>
              )}
              {detail.story_mode && detail.chain_last_frame && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-medium text-[#44403C] dark:text-[#D6CFC9]">
                  <Layers className="w-3.5 h-3.5 text-[#E5540A]" />
                  <span>{t('video.storyMetaChain')}</span>
                </span>
              )}
            </div>

            {detail.story_mode &&
              detail.story_characters &&
              detail.story_characters.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('video.storyMetaChars')}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {detail.story_characters.map((ch) => (
                      <div
                        key={ch.id}
                        className="inline-flex items-center gap-2 pr-3 pl-1.5 py-1 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]"
                      >
                        {ch.master_asset_url ? (
                          <img
                            src={ch.master_asset_url}
                            alt={ch.name}
                            referrerPolicy="no-referrer"
                            className="w-7 h-7 rounded-lg object-cover"
                          />
                        ) : (
                          <Users className="w-4 h-4 text-[#6B6560]" />
                        )}
                        <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {ch.name}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

            <div className="space-y-1.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                {detail.story_mode ? t('video.storyPromptLabel') : t('video.promptLabel')}
              </p>
              <p className="text-sm text-[#1C1917] dark:text-[#FAF8F6] whitespace-pre-wrap leading-relaxed p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
                {detail.topic}
              </p>
            </div>

            {detail.story_script && (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2] inline-flex items-center gap-1.5">
                  <BookOpen className="w-3.5 h-3.5 text-[#E5540A]" />
                  <span>{t('video.storyScriptHeading')}</span>
                </p>
                <div className="max-h-48 overflow-y-auto text-xs text-[#44403C] dark:text-[#D6CFC9] whitespace-pre-wrap leading-relaxed p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
                  {detail.story_script}
                </div>
              </div>
            )}

            {detail.video_source_image_url && (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('video.attachImageBtn')}
                </p>
                <img
                  src={detail.video_source_image_url}
                  alt={detail.title}
                  referrerPolicy="no-referrer"
                  className="w-24 h-24 rounded-xl object-cover border border-[#EAE7E3] dark:border-[#2D2724]"
                />
              </div>
            )}
          </div>
        </div>

        {/* Unified Scene / Clip Timeline */}
        <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
          <h2 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
            {detail.video_mode === 'hybrid'
              ? t('video.timelineMixedHeading')
              : t('video.timelineHeading')}
          </h2>

          {detail.story_mode && (
            <div className="p-3.5 rounded-xl bg-[#FFF4EC]/70 dark:bg-[#2A1810]/70 border border-[#FFE4D1] dark:border-[#5C2B14] text-xs text-[#57534E] dark:text-[#D6CFC9] flex items-start gap-2.5 leading-relaxed">
              <Info className="w-4 h-4 text-[#E5540A] shrink-0 mt-0.5" />
              <span>{t('video.detailHonestNote')}</span>
            </div>
          )}

          {detail.duration_mismatches && detail.duration_mismatches.length > 0 && (
            <div
              role="status"
              className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5 leading-relaxed"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                {t('video.detailDurationMismatchBanner', {
                  list: detail.duration_mismatches
                    .map((m) => `#${m.scene_index + 1} (${m.voice_seconds.toFixed(1)}s / ${m.max_scene_seconds}s)`)
                    .join(', '),
                })}
              </span>
            </div>
          )}

          {detail.video_scenes && detail.video_scenes.length > 0 && (
            <div className="space-y-3">
              {detail.video_scenes.map((sc) => {
                const sceneClips = detail.clips.filter((c) => c.scene_index === sc.scene_index);
                if (sc.source_type === 'animated_image') {
                  const netSceneCredits = Math.max(
                    0,
                    (sc.image_credits ?? 0) +
                      (sc.sfx_credits ?? 0) -
                      (sc.sfx_refunded ?? 0) +
                      ((sc.credits_charged ?? 0) - (sc.credits_refunded ?? 0)),
                  );
                  return (
                    <div
                      key={sc.id}
                      className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="flex items-start gap-3.5 min-w-0 flex-1">
                        <div className="w-20 h-14 rounded-lg overflow-hidden bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724] shrink-0 flex items-center justify-center">
                          {sc.image_url ? (
                            <img
                              src={sc.image_url}
                              alt={sc.prompt}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <ImageIcon className="w-5 h-5 text-white/40" />
                          )}
                        </div>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t('video.sceneAnimatedCardTitle', { num: sc.scene_index + 1 })}
                            </span>
                            <span className="px-2 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                              {sc.voice_seconds > 0
                                ? t('video.scenePlannedVsVoice', {
                                    planned: sc.planned_seconds,
                                    voice: Number(sc.voice_seconds.toFixed(1)),
                                  })
                                : `${sc.planned_seconds}s`}
                            </span>
                            {sc.motion_preset && (
                              <span className="px-2 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                                {t('video.sceneMotionLabel', {
                                  motion: sc.motion_preset.replace(/_/g, ' '),
                                })}
                              </span>
                            )}
                            {sc.features_character && (
                              <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                                {t('video.clipCharBadge')}
                              </span>
                            )}
                            <span
                              className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                                sc.status === 'ready'
                                  ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80]'
                                  : sc.status === 'failed'
                                    ? 'bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171]'
                                    : 'bg-[#EAE7E3] dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                              }`}
                            >
                              {sc.status === 'ready'
                                ? t('pipeline.sceneImageReady')
                                : sc.status === 'failed'
                                  ? t('video.sceneImageFailedBadge')
                                  : t('video.sceneImagePendingBadge')}
                            </span>
                          </div>
                          {sc.narration_text && (
                            <p className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                              {sc.narration_text}
                            </p>
                          )}
                          <p className="text-xs text-[#44403C] dark:text-[#D6CFC9] line-clamp-2">
                            {sc.prompt}
                          </p>
                          {sc.sfx_prompt && (
                            <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] flex flex-wrap items-center gap-1.5">
                              <Volume2 className="w-3 h-3 text-[#E5540A] shrink-0" />
                              <span className="truncate">
                                {t('video.clipSfxLabel', { sfx: sc.sfx_prompt })}
                              </span>
                              {sc.sfx_url && (
                                <span className="px-1.5 py-0.5 rounded bg-[#16A34A]/10 text-[#15803D] dark:text-[#4ADE80] font-semibold">
                                  {t('video.sceneSfxReadyBadge')}
                                </span>
                              )}
                            </p>
                          )}
                          {sc.sfx_error && (
                            <p className="text-[11px] text-amber-800 dark:text-amber-300">
                              {t('video.sceneSfxRefundedNotice', {
                                credits: sc.sfx_refunded ?? 0,
                                error: sc.sfx_error,
                              })}
                            </p>
                          )}
                          <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                            {t('video.clipCreditsUsed', { credits: netSceneCredits })}
                            {(sc.sfx_refunded ?? 0) > 0
                              ? ` · ${t('video.clipCreditsRefunded', { credits: sc.sfx_refunded ?? 0 })}`
                              : ''}
                          </p>
                        </div>
                      </div>

                      <SecondaryButton
                        disabled={detail.status === 'creating'}
                        onClick={() => void openRegenerateSceneModal(sc)}
                        className="shrink-0"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>{t('video.regenerateSceneBtn')}</span>
                      </SecondaryButton>
                    </div>
                  );
                }

                return sceneClips.map((clip) => {
                  const statusKey = `pipeline.videoClipStatus_${clip.status}`;
                  const netCharged = Math.max(0, clip.credits_charged - clip.credits_refunded);
                  return (
                    <div
                      key={clip.id}
                      className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="flex items-start gap-3.5 min-w-0 flex-1">
                        <div className="w-20 h-14 rounded-lg overflow-hidden bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724] shrink-0 flex items-center justify-center">
                          {clip.video_url ? (
                            <video
                              src={clip.video_url}
                              muted
                              playsInline
                              className="w-full h-full object-cover"
                            />
                          ) : clip.source_image_url ? (
                            <img
                              src={clip.source_image_url}
                              alt={clip.prompt}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Video className="w-5 h-5 text-white/40" />
                          )}
                        </div>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                              {t('video.clipCardTitle', {
                                num: clip.clip_index + 1,
                                scene: clip.scene_index + 1,
                              })}
                            </span>
                            <span className="px-2 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                              {clip.kind === 'extend'
                                ? t('video.clipKindExtend')
                                : t('video.clipKindGenerate')}
                              {' · '}
                              {clip.billed_seconds}s
                            </span>
                            {detail.story_mode && clip.features_character && (
                              <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                                {t('video.clipCharBadge')}
                              </span>
                            )}
                            {detail.story_mode && clip.kind === 'generate' && (
                              <span className="px-2 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                                {clip.used_last_frame_seed
                                  ? t('video.clipLastFrameBadge')
                                  : t('video.clipKeyframeBadge')}
                              </span>
                            )}
                            <span
                              className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                                clip.status === 'ready'
                                  ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80]'
                                  : clip.status === 'failed'
                                    ? 'bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171]'
                                    : 'bg-[#EAE7E3] dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                              }`}
                            >
                              {t(statusKey)}
                            </span>
                          </div>
                          {clip.scene_narration && (
                            <p className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                              {clip.scene_narration}
                            </p>
                          )}
                          <p className="text-xs text-[#44403C] dark:text-[#D6CFC9] line-clamp-2">
                            {clip.prompt}
                          </p>
                          {(clip.sfx_prompt || sc.sfx_url) && (
                            <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] flex flex-wrap items-center gap-1.5">
                              <Volume2 className="w-3 h-3 text-[#E5540A] shrink-0" />
                              <span className="truncate">
                                {t('video.clipSfxLabel', { sfx: clip.sfx_prompt || sc.sfx_prompt })}
                              </span>
                              {sc.sfx_url && (
                                <span className="px-1.5 py-0.5 rounded bg-[#16A34A]/10 text-[#15803D] dark:text-[#4ADE80] font-semibold">
                                  {t('video.sceneSfxReadyBadge')}
                                </span>
                              )}
                            </p>
                          )}
                          {sc.sfx_error && (
                            <p className="text-[11px] text-amber-800 dark:text-amber-300">
                              {t('video.sceneSfxRefundedNotice', {
                                credits: sc.sfx_refunded ?? 0,
                                error: sc.sfx_error,
                              })}
                            </p>
                          )}
                          <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                            {t('video.clipCreditsUsed', { credits: netCharged })}
                            {clip.credits_refunded > 0
                              ? ` · ${t('video.clipCreditsRefunded', { credits: clip.credits_refunded })}`
                              : ''}
                          </p>
                        </div>
                      </div>

                      <SecondaryButton
                        disabled={detail.status === 'creating'}
                        onClick={() => void openRegenerateModal(clip)}
                        className="shrink-0"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>
                          {detail.story_mode
                            ? t('video.regenerateSceneBtn')
                            : t('video.regenerateClipBtn')}
                        </span>
                      </SecondaryButton>
                    </div>
                  );
                });
              })}
            </div>
          )}

          {(!detail.video_scenes || detail.video_scenes.length === 0) && (
            <div className="space-y-3">
              {detail.clips.map((clip) => {
                const statusKey = `pipeline.videoClipStatus_${clip.status}`;
                const netCharged = Math.max(0, clip.credits_charged - clip.credits_refunded);
                return (
                  <div
                    key={clip.id}
                    className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                  >
                    <div className="flex items-start gap-3.5 min-w-0 flex-1">
                      <div className="w-20 h-14 rounded-lg overflow-hidden bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724] shrink-0 flex items-center justify-center">
                        {clip.video_url ? (
                          <video
                            src={clip.video_url}
                            muted
                            playsInline
                            className="w-full h-full object-cover"
                          />
                        ) : clip.source_image_url ? (
                          <img
                            src={clip.source_image_url}
                            alt={clip.prompt}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <Video className="w-5 h-5 text-white/40" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                            {t('video.clipCardTitle', {
                              num: clip.clip_index + 1,
                              scene: clip.scene_index + 1,
                            })}
                          </span>
                          <span className="px-2 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                            {clip.kind === 'extend'
                              ? t('video.clipKindExtend')
                              : t('video.clipKindGenerate')}
                            {' · '}
                            {clip.billed_seconds}s
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                              clip.status === 'ready'
                                ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-[#15803D] dark:text-[#4ADE80]'
                                : clip.status === 'failed'
                                  ? 'bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171]'
                                  : 'bg-[#EAE7E3] dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                            }`}
                          >
                            {t(statusKey)}
                          </span>
                        </div>
                        <p className="text-xs text-[#44403C] dark:text-[#D6CFC9] line-clamp-2">
                          {clip.prompt}
                        </p>
                        <p className="text-[11px] font-mono text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                          {t('video.clipCreditsUsed', { credits: netCharged })}
                          {clip.credits_refunded > 0
                            ? ` · ${t('video.clipCreditsRefunded', { credits: clip.credits_refunded })}`
                            : ''}
                        </p>
                      </div>
                    </div>

                    <SecondaryButton
                      disabled={detail.status === 'creating'}
                      onClick={() => void openRegenerateModal(clip)}
                      className="shrink-0"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{t('video.regenerateClipBtn')}</span>
                    </SecondaryButton>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Regenerate Chain Modal (Decision 4 + Story Mode preservation) */}
        <ModalSheet
          open={Boolean(regenModalClip)}
          onClose={() => !regenRunning && setRegenModalClip(null)}
          title={
            regenModalClip
              ? t('video.regenModalTitle', { num: regenModalClip.clip_index + 1 })
              : ''
          }
        >
          <div className="space-y-4">
            {regenQuoteLoading ? (
              <div className="py-6 flex items-center justify-center gap-2 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                <span>{t('video.quoteLoading')}</span>
              </div>
            ) : regenQuote ? (
              <>
                {regenQuote.chainCount > 1 ? (
                  <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
                    {t('video.regenChainWarning', {
                      num: regenQuote.clipIndex + 1,
                      scene: regenQuote.sceneIndex + 1,
                      count: regenQuote.chainCount,
                      list: regenQuote.chainClipIndexes.map((idx) => `#${idx + 1}`).join(', '),
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                    {t('video.regenSingleNote', { num: regenQuote.clipIndex + 1 })}
                  </p>
                )}

                {regenQuote.hasRecurringCharacters &&
                  regenQuote.characterNames &&
                  regenQuote.characterNames.length > 0 && (
                    <div className="p-3 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C] flex items-start gap-2">
                      <Users className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>
                        {t('video.regenCharPreserved', {
                          names: regenQuote.characterNames.join(', '),
                        })}
                      </span>
                    </div>
                  )}

                {!regenQuote.parentReady && (
                  <div
                    role="alert"
                    className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-xs font-medium text-[#DC2626] dark:text-[#F87171]"
                  >
                    {t('video.parentClipNotReady')}
                  </div>
                )}

                <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('video.regenQuoteCost', {
                      credits: regenQuote.creditsRequired,
                      sec: regenQuote.totalBilledSeconds,
                    })}
                  </span>
                </div>

                {!regenQuote.canAfford && (
                  <p className="text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]">
                    {t('video.regenInsufficientNote', {
                      needed: regenQuote.creditsRequired,
                      available: regenQuote.balance.total,
                    })}
                  </p>
                )}
              </>
            ) : null}

            <TextArea
              id="regen-clip-prompt"
              label={t('video.regenPromptLabel')}
              value={regenPrompt}
              maxLength={MAX_VIDEO_PROMPT_CHARS}
              onChange={(e) => setRegenPrompt(e.target.value)}
              rows={4}
              maxRows={8}
            />

            {regenQuote?.isStoryMode && (
              <>
                <TextArea
                  id="regen-clip-sfx"
                  label={t('video.regenSfxLabel')}
                  value={regenSfxPrompt}
                  maxLength={400}
                  onChange={(e) => setRegenSfxPrompt(e.target.value)}
                  rows={2}
                  maxRows={4}
                />

                {regenModalClip?.kind === 'generate' && (
                  <label className="flex items-start gap-2.5 text-xs text-[#44403C] dark:text-[#D6CFC9] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={regenKeyframe}
                      onChange={(e) => setRegenKeyframe(e.target.checked)}
                      className="mt-0.5 accent-[#E5540A]"
                    />
                    <span>
                      {t('video.regenKeyframeToggle', {
                        credits: regenQuote.keyframeCredits || 1,
                      })}
                    </span>
                  </label>
                )}

                <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                  {t('video.regenHonestCostNote', {
                    credits: regenQuote.creditsRequired,
                  })}
                </p>
              </>
            )}

            {regenError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-xs font-medium text-[#DC2626] dark:text-[#F87171]"
              >
                {regenError}
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-3 pt-1">
              <SecondaryButton
                onClick={() => setRegenModalClip(null)}
                disabled={regenRunning}
                className="flex-1"
              >
                {t('common.cancel')}
              </SecondaryButton>
              <PrimaryButton
                onClick={() => void handleConfirmRegen()}
                loading={regenRunning}
                disabled={regenQuoteLoading || !regenQuote || !regenQuote.parentReady}
                className="flex-1"
              >
                {regenRunning
                  ? t('video.regenRunningBtn')
                  : regenQuote && !regenQuote.canAfford
                    ? t('upgrade.ctaButton')
                    : t('video.regenConfirmBtn', {
                        credits: regenQuote?.creditsRequired ?? 0,
                      })}
              </PrimaryButton>
            </div>
          </div>
        </ModalSheet>

        {/* Regenerate Animated-Image Scene Modal */}
        <ModalSheet
          open={Boolean(regenModalScene)}
          onClose={() => !regenSceneRunning && setRegenModalScene(null)}
          title={
            regenModalScene
              ? t('video.sceneRegenModalTitle', { num: regenModalScene.scene_index + 1 })
              : ''
          }
        >
          <div className="space-y-4">
            {regenSceneQuoteLoading ? (
              <div className="py-6 flex items-center justify-center gap-2 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                <span>{t('video.quoteLoading')}</span>
              </div>
            ) : regenSceneQuote ? (
              <>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                  {t('video.sceneRegenSingleNote', { num: regenSceneQuote.sceneIndex + 1 })}
                </p>

                {regenSceneQuote.hasRecurringCharacters &&
                  regenSceneQuote.characterNames &&
                  regenSceneQuote.characterNames.length > 0 && (
                    <div className="p-3 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C] flex items-start gap-2">
                      <Users className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>
                        {t('video.regenCharPreserved', {
                          names: regenSceneQuote.characterNames.join(', '),
                        })}
                      </span>
                    </div>
                  )}

                <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('video.regenQuoteCost', {
                      credits: regenSceneQuote.creditsRequired,
                      sec: regenSceneQuote.plannedSeconds,
                    })}
                  </span>
                </div>

                {!regenSceneQuote.canAfford && (
                  <p className="text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]">
                    {t('video.regenInsufficientNote', {
                      needed: regenSceneQuote.creditsRequired,
                      available: regenSceneQuote.balance.total,
                    })}
                  </p>
                )}
              </>
            ) : null}

            <TextArea
              id="regen-scene-prompt"
              label={t('video.planScenePromptLabel')}
              value={regenScenePrompt}
              maxLength={MAX_VIDEO_PROMPT_CHARS}
              onChange={(e) => setRegenScenePrompt(e.target.value)}
              rows={4}
              maxRows={8}
            />

            <div className="space-y-1.5">
              <label
                htmlFor="regen-scene-motion"
                className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
              >
                {t('video.sceneRegenMotionLabel')}
              </label>
              <select
                id="regen-scene-motion"
                value={regenSceneMotion}
                onChange={(e) => setRegenSceneMotion(e.target.value as MotionPreset)}
                className="w-full min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
              >
                {MOTION_PRESETS.map((mp) => (
                  <option key={mp} value={mp}>
                    {mp.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            </div>

            {detail.sfx_enabled && (
              <TextArea
                id="regen-scene-sfx"
                label={t('video.sceneRegenSfxIncluded')}
                value={regenSceneSfxPrompt}
                maxLength={400}
                onChange={(e) => setRegenSceneSfxPrompt(e.target.value)}
                rows={2}
                maxRows={4}
              />
            )}

            {regenSceneError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-xs font-medium text-[#DC2626] dark:text-[#F87171]"
              >
                {regenSceneError}
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-3 pt-1">
              <SecondaryButton
                onClick={() => setRegenModalScene(null)}
                disabled={regenSceneRunning}
                className="flex-1"
              >
                {t('common.cancel')}
              </SecondaryButton>
              <PrimaryButton
                onClick={() => void handleConfirmSceneRegen()}
                loading={regenSceneRunning}
                disabled={regenSceneQuoteLoading || !regenSceneQuote}
                className="flex-1"
              >
                {regenSceneRunning
                  ? t('video.regenRunningBtn')
                  : regenSceneQuote && !regenSceneQuote.canAfford
                    ? t('upgrade.ctaButton')
                    : t('video.regenConfirmBtn', {
                        credits: regenSceneQuote?.creditsRequired ?? 0,
                      })}
              </PrimaryButton>
            </div>
          </div>
        </ModalSheet>

        <UpgradePromptModal
          open={Boolean(upgradeModal?.open)}
          reason={upgradeModal?.reason ?? null}
          neededCredits={upgradeModal?.needed}
          availableCredits={upgradeModal?.available}
          busy={upgradeBusy}
          onClose={() => setUpgradeModal(null)}
          onConfirmUpgrade={handleConfirmUpgrade}
        />
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Render: Create Mode
  // ---------------------------------------------------------------------------
  if (!videoCatalog?.enabled && !isAdmin) {
    return (
      <div className="max-w-2xl mx-auto p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('video.disabled')}</p>
        {onBack && (
          <SecondaryButton onClick={onBack}>
            <ArrowLeft className="w-4 h-4" />
            <span>{t('video.backToHome')}</span>
          </SecondaryButton>
        )}
      </div>
    );
  }

  const tiers = videoCatalog?.tiers ?? [];
  const plannedClipCount = quoteData?.quote.clip_plan.clips.length ?? localPlan?.clips.length ?? 1;
  const isFreeEligible = Boolean(quoteData?.isFreeClipEligible);
  const totalCredits = quoteData?.quote.total_credits ?? 0;

  return (
    <div className="max-w-3xl mx-auto space-y-6 pb-8">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
            {t('video.studioTitle')}
          </h1>
          <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
            {t('video.studioSubtitle')}
          </p>
        </div>
        {onBack && (
          <SecondaryButton onClick={onBack} className="shrink-0">
            <ArrowLeft className="w-4 h-4" />
            <span>{t('video.backToHome')}</span>
          </SecondaryButton>
        )}
      </div>

      {returnBanner === 'paid' && (
        <div className="p-3.5 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 border border-[#16A34A]/25 text-xs font-semibold text-[#15803D] dark:text-[#4ADE80] flex items-center justify-between gap-3">
          <span>{t('billing.paymentPaid')}</span>
          {onDismissReturnBanner && (
            <button type="button" onClick={onDismissReturnBanner} className="underline">
              {t('common.dismiss')}
            </button>
          )}
        </div>
      )}

      {/* Free starter clip banner */}
      {videoCatalog?.allowance_remaining?.free_clip_available && (
        <div className="p-4 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-2 font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
            <Sparkles className="w-4 h-4 shrink-0" />
            <span>
              {t('video.freeEligibleBadge', {
                sec: videoCatalog.free_limits.clip_seconds,
                remaining: videoCatalog.allowance_remaining.free_clips_remaining,
                limit: videoCatalog.allowance_remaining.free_clips_limit,
              })}
            </span>
          </span>
          <span className="text-[#6B6560] dark:text-[#D6CFC9]">
            {t('video.freeNotePaidUnlock', { max: maxDuration })}
          </span>
        </div>
      )}

      {/* Direct vs Story Mode Switcher + Hybrid vs Full Selector */}
      <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
            {t('video.modeHeading')}
          </p>
          <SegmentedControl<'direct' | 'story'>
            value={storyMode ? 'story' : 'direct'}
            onChange={(val) => {
              const nextStory = val === 'story';
              setStoryMode(nextStory);
              handleSwitchVideoMode(nextStory ? 'hybrid' : 'full');
            }}
            options={[
              { value: 'direct', label: t('video.modeDirect') },
              { value: 'story', label: t('video.modeStory') },
            ]}
          />
        </div>

        {/* Hybrid vs Full mode selector */}
        <div className="pt-3 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
            {t('video.videoModeHeading')}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {(
              [
                {
                  id: 'hybrid' as const,
                  title: t('video.videoModeHybrid'),
                  hint: t('video.videoModeHybridHint'),
                },
                {
                  id: 'full' as const,
                  title: t('video.videoModeFull'),
                  hint: t('video.videoModeFullHint'),
                },
              ]
            ).map((opt) => {
              const active = videoMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleSwitchVideoMode(opt.id)}
                  className={`p-3 rounded-xl border text-left transition-all space-y-1 ${
                    active
                      ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                      : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A]'
                  }`}
                >
                  <p className="text-xs font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                    {opt.title}
                  </p>
                  <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] leading-snug">
                    {opt.hint}
                  </p>
                </button>
              );
            })}
          </div>
        </div>

        {storyMode && (
          <div className="space-y-2.5 pt-2">
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
              {t('video.modeStoryHint')}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span
                className={`px-2.5 py-1 rounded-lg font-semibold ${
                  !draftPlan
                    ? 'bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FF6A1A] text-[#B8420A] dark:text-[#FF8C4C]'
                    : 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border border-[#16A34A]/30 text-[#15803D] dark:text-[#4ADE80]'
                }`}
              >
                {t('video.planStepWrite')}
              </span>
              <span className="text-[#6B6560] dark:text-[#B0A8A2]">→</span>
              <span
                className={`px-2.5 py-1 rounded-lg font-semibold ${
                  draftPlan
                    ? 'bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FF6A1A] text-[#B8420A] dark:text-[#FF8C4C]'
                    : 'bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                }`}
              >
                {t('video.planStepReview')}
              </span>
            </div>
          </div>
        )}
      </section>

      {/* Prompt & Enhance Card */}
      <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor="video-studio-prompt"
            className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
          >
            {storyMode ? t('video.storyPromptLabel') : t('video.promptLabel')}
          </label>
          <div className="flex items-center gap-3">
            {draftSaveStatusLabel && (
              <span className="text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                {draftSaveStatusLabel}
              </span>
            )}
            {prompt.length > 0 && (
              <button
                type="button"
                aria-label={t('prompt.clearPromptAria')}
                onClick={() => {
                  setPrompt('');
                  if (userId) {
                    clearLocalPrompt(userId, 'video', 'prompt');
                  }
                }}
                className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
              >
                {t('prompt.clearPrompt')}
              </button>
            )}
            <span className="text-xs font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
              {t('video.promptCounter', { count: prompt.length, max: MAX_VIDEO_PROMPT_CHARS })}
            </span>
          </div>
        </div>

        <TextArea
          id="video-studio-prompt"
          value={prompt}
          maxLength={MAX_VIDEO_PROMPT_CHARS}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={storyMode ? t('video.storyPromptPlaceholder') : t('video.promptPlaceholder')}
          rows={5}
          maxRows={12}
        />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <SecondaryButton
              onClick={() => void handleEnhancePrompt()}
              disabled={enhancing || prompt.trim().length < 3}
            >
              {enhancing ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
              ) : (
                <Wand2 className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C]" />
              )}
              <span>{enhancing ? t('video.enhancingBtn') : t('video.enhanceBtn')}</span>
            </SecondaryButton>
            <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
              {enhanceRemaining !== null && videoCatalog?.free_limits
                ? t('video.enhanceQuotaNote', {
                    remaining: enhanceRemaining,
                    limit: videoCatalog.free_limits.enhance_prompt_monthly_cap,
                  })
                : t('video.enhanceUnlimitedNote')}
            </span>
          </div>
        </div>

        {enhanceError && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-xs font-medium text-[#DC2626] dark:text-[#F87171]"
          >
            {enhanceError}
          </div>
        )}

        {/* Attachments (First-frame image + .txt / .md) */}
        <div className="pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
            {t('video.attachTitle')}
          </p>

          <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer">
            <input
              type="checkbox"
              checked={rightsConfirmed}
              onChange={(e) => setRightsConfirmed(e.target.checked)}
              className="mt-0.5 accent-[#E5540A]"
            />
            <span>{t('video.rightsCheckbox')}</span>
          </label>

          <div className="flex flex-wrap items-center gap-2.5">
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleSelectImageFile(file);
              }}
            />
            <SecondaryButton
              disabled={imageUploading}
              onClick={() => {
                if (!rightsConfirmed) {
                  setAttachError(t('video.rightsRequired'));
                  return;
                }
                imageInputRef.current?.click();
              }}
            >
              {imageUploading ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
              ) : (
                <ImageIcon className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C]" />
              )}
              <span>
                {imageUploading
                  ? t('video.uploadingImage', { pct: imageUploadPct })
                  : t('video.attachImageBtn')}
              </span>
            </SecondaryButton>

            <input
              ref={docInputRef}
              type="file"
              accept=".txt,.md,text/plain,text/markdown"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleSelectDocFile(file);
              }}
            />
            <SecondaryButton onClick={() => docInputRef.current?.click()}>
              <FileText className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2]" />
              <span>{t('video.attachDocBtn')}</span>
            </SecondaryButton>
          </div>

          <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
            {t('video.attachImageHint')} · {t('video.attachDocHint')}
          </p>

          {sourceUploadId && sourcePreviewUrl && (
            <div className="p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <img
                  src={sourcePreviewUrl}
                  alt={sourceFileName || 'First frame'}
                  className="w-12 h-12 rounded-lg object-cover shrink-0 border border-[#EAE7E3] dark:border-[#2D2724]"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                    {sourceFileName || 'First frame'}
                  </p>
                  <p className="text-[11px] text-[#15803D] dark:text-[#4ADE80]">
                    {t('uploads.ready')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSourceUploadId(null);
                  setSourcePreviewUrl(null);
                  setSourceFileName(null);
                }}
                aria-label={t('video.removeImage')}
                className="min-h-[36px] px-2.5 rounded-lg text-xs font-semibold text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/10 inline-flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{t('video.removeImage')}</span>
              </button>
            </div>
          )}

          {attachNotice && (
            <div className="p-3 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/15 text-xs font-medium text-[#15803D] dark:text-[#4ADE80]">
              {attachNotice}
            </div>
          )}

          {attachError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-xs font-medium text-[#DC2626] dark:text-[#F87171]"
            >
              {attachError}
            </div>
          )}
        </div>
      </section>

      {/* Story Mode: Visual Style, Recurring Characters & Last-Frame Continuity */}
      {storyMode && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          {/* Style Grid */}
          <div className="space-y-3">
            <div>
              <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('video.storyStyleHeading')}
              </h2>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {t('video.storyStyleSubtitle')}
              </p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {styles.map((st, idx) => {
                const active = st.id === styleId;
                const diffLabel =
                  st.difficulty === 'easy'
                    ? t('wizard.styleDifficultyEasy')
                    : st.difficulty === 'hard'
                      ? t('wizard.styleDifficultyHard')
                      : t('wizard.styleDifficultyMedium');
                const diffBadgeStyle =
                  st.difficulty === 'easy'
                    ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80]'
                    : st.difficulty === 'hard'
                      ? 'bg-[#B45309]/10 dark:bg-amber-950/50 text-[#B45309] dark:text-amber-300'
                      : 'bg-[#F3F0EC] dark:bg-[#241F1C] text-[#57534E] dark:text-[#D6CFC9]';
                return (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => setStyleId(st.id)}
                    className={`rounded-xl overflow-hidden border text-left transition-all flex flex-col ${
                      active
                        ? 'border-[#E5540A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A]'
                    }`}
                  >
                    <div className="aspect-[3/4] w-full bg-[#EAE7E3] dark:bg-[#2D2724] overflow-hidden">
                      <StyleCoverPreview
                        coverUrl={st.cover_thumb_url || st.cover_asset_url}
                        placeholder={st.cover_placeholder}
                        name={st.name}
                        slug={st.slug}
                        fetchPriority={idx < 8 ? 'auto' : 'low'}
                      />
                    </div>
                    <div className="p-2.5 bg-white dark:bg-[#171412] space-y-1.5 flex-1 flex flex-col justify-between">
                      <p className="font-display text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] leading-snug line-clamp-2">
                        {st.name}
                      </p>
                      <div className="flex items-center justify-between gap-1.5">
                        <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${diffBadgeStyle}`}>
                          {diffLabel}
                        </span>
                        <span className="font-mono text-[11px] tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                          {st.image_cost_multiplier}x
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Recurring Character Selector */}
          <div className="pt-5 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('video.storyCharHeading')}
                </h2>
                <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                  {tier === 'lite'
                    ? t('video.storyCharKeyframeBadge')
                    : t('video.storyCharOmniBadge')}
                </span>
              </div>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {t('video.storyCharSub')}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {(
                [
                  {
                    mode: 'off' as const,
                    label: t('video.storyCharOff'),
                    desc: t('video.storyCharOffDesc'),
                  },
                  {
                    mode: 'every_scene' as const,
                    label: t('video.storyCharEveryScene'),
                    desc: t('video.storyCharEverySceneDesc'),
                  },
                  {
                    mode: 'key_scenes' as const,
                    label: t('video.storyCharKeyScenes'),
                    desc: t('video.storyCharKeyScenesDesc'),
                  },
                ]
              ).map((opt) => {
                const active = characterMode === opt.mode;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    onClick={() => handleSelectCharacterMode(opt.mode)}
                    className={`p-3 rounded-xl border text-left transition-all space-y-1 ${
                      active
                        ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A]'
                    }`}
                  >
                    <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {opt.label}
                    </p>
                    <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] leading-snug">
                      {opt.desc}
                    </p>
                  </button>
                );
              })}
            </div>

            {characterMode !== 'off' && (
              <div className="space-y-3">
                <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('video.storyCharSelectHint', {
                    max: MAX_PROJECT_CHARACTERS,
                    count: characterIds.length,
                  })}
                </p>
                {characters.length === 0 ? (
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('video.storyCharEmpty')}
                  </p>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {characters.map((ch) => {
                      const active = characterIds.includes(ch.id);
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => handleToggleCharacter(ch.id)}
                          className={`relative rounded-xl overflow-hidden border text-left transition-all flex flex-col bg-[#FAFAF9] dark:bg-[#1F1B18] ${
                            active
                              ? 'border-[#E5540A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                              : 'border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A]'
                          }`}
                        >
                          <div className="aspect-[3/4] w-full bg-[#EAE7E3] dark:bg-[#2D2724] overflow-hidden relative">
                            {ch.master_asset_url ? (
                              <img
                                src={ch.master_asset_url}
                                alt={ch.name}
                                referrerPolicy="no-referrer"
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center">
                                <Users className="w-6 h-6 text-[#6B6560]" />
                              </div>
                            )}
                            {active && (
                              <span className="absolute top-2 right-2 w-6 h-6 rounded-full bg-[#E5540A] text-white flex items-center justify-center shadow">
                                <Check className="w-3.5 h-3.5" />
                              </span>
                            )}
                          </div>
                          <div className="p-2.5 space-y-0.5">
                            <p className="font-display text-xs font-bold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                              {ch.name}
                            </p>
                            <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] truncate">
                              {ch.outfit || ch.mood}
                            </p>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Last-Frame Chaining Toggle + Honest Notice */}
          <div className="pt-5 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
            <label className="flex items-start gap-3 cursor-pointer p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
              <input
                type="checkbox"
                checked={chainLastFrame}
                onChange={(e) => setChainLastFrame(e.target.checked)}
                className="mt-0.5 accent-[#E5540A]"
              />
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('video.chainLastFrameToggle')}
                </p>
                <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                  {t('video.chainLastFrameDesc')}
                </p>
              </div>
            </label>

            <div className="p-3.5 rounded-xl bg-[#FFF4EC]/70 dark:bg-[#2A1810]/70 border border-[#FFE4D1] dark:border-[#5C2B14] text-xs text-[#57534E] dark:text-[#D6CFC9] flex items-start gap-2.5 leading-relaxed">
              <Info className="w-4 h-4 text-[#E5540A] shrink-0 mt-0.5" />
              <span>{t('video.storyHonestNotice')}</span>
            </div>
          </div>
        </section>
      )}

      {/* Tier, Orientation & Duration Controls */}
      <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
        <div className="space-y-3">
          <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
            {t('video.tierHeading')}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {tiers.map((item) => {
              const selected = item.id === tier;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTier(item.id)}
                  className={`p-3.5 rounded-xl border text-left transition-all space-y-2 ${
                    selected
                      ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                      : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                      {item.label}
                    </span>
                    <span className="text-xs font-mono font-semibold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums">
                      {t('video.tierRatePerSec', { credits: item.credits_per_sec })}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                    <span className="px-1.5 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
                      {item.resolution}
                    </span>
                    {item.includes_native_audio && (
                      <span className="px-1.5 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
                        {t('video.tierAudioBadge')}
                      </span>
                    )}
                    {item.supports_extend && (
                      <span className="px-1.5 py-0.5 rounded-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
                        {t('video.tierExtendBadge')}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 items-start">
          <div className="space-y-2">
            <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('video.orientationHeading')}
            </p>
            <SegmentedControl<AspectRatio>
              value={orientation}
              onChange={setOrientation}
              options={[
                { value: '9:16', label: t('video.orientationVertical') },
                { value: '16:9', label: t('video.orientationHorizontal') },
              ]}
            />
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('video.durationHeading')}
              </p>
              <span className="font-mono text-sm font-bold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums">
                {t('video.durationValue', { sec: durationSeconds })}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {durationPresets.map((sec) => {
                const active = durationSeconds === sec;
                return (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => setDurationSeconds(sec)}
                    className={`min-h-[34px] px-2.5 rounded-lg text-xs font-mono font-semibold tabular-nums border transition-colors ${
                      active
                        ? 'bg-[#E5540A] text-white border-[#E5540A]'
                        : 'bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2] hover:border-[#FFB27A]'
                    }`}
                  >
                    {sec}s
                  </button>
                );
              })}
            </div>

            <FancySlider
              id="video-duration-slider"
              ariaLabel={t('video.durationHeading')}
              min={minDuration}
              max={maxDuration}
              step={1}
              unit="s"
              value={durationSeconds}
              onChange={(val) => setDurationSeconds(clampDur(val))}
              showHeaderValue={false}
            />

            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
              {t('video.durationRangeHint', {
                min: minDuration,
                max: maxDuration,
                clips: plannedClipCount,
                clipWord: plannedClipCount === 1 ? t('video.clipSingular') : t('video.clipPlural'),
              })}
            </p>
          </div>
        </div>
      </section>

      {/* Story Mode Phase 4B-1: Plan-then-Review Step & Narration */}
      {storyMode && (() => {
        const planTierSpec = VIDEO_TIER_SPECS[draftPlan?.params.tier ?? tier];
        const plansRemaining =
          plansRemainingOverride ??
          videoCatalog?.allowance_remaining?.video_plans_remaining ??
          null;
        const plansLimit =
          videoCatalog?.allowance_remaining?.video_plans_limit ??
          videoCatalog?.plan_free_monthly_cap ??
          3;
        const planFlatCredits = videoCatalog?.plan_credits_flat ?? 5;
        const planSettingsDiffer =
          Boolean(draftPlan) &&
          (prompt.trim() !== draftPlan!.params.prompt ||
            tier !== draftPlan!.params.tier ||
            orientation !== draftPlan!.params.orientation);
        const totalPlannedSceneSec = editedScenes.reduce(
          (sum, sc) => sum + Math.max(0, Math.round(sc.duration_seconds)),
          0,
        );

        return (
          <>
            {/* Step 1 + Step 2: Write Plan & Editable Scene List */}
            <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                    {draftPlan ? t('video.planReviewHeading') : t('video.planStepWrite')}
                  </h2>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    {draftPlan
                      ? t('video.planReviewSubheading')
                      : onlyFreeCredits && plansRemaining !== null
                        ? t('video.planFreeAllowanceNote', {
                            remaining: plansRemaining,
                            limit: plansLimit,
                          })
                        : t('video.planFeeNote', { credits: planFlatCredits })}
                  </p>
                </div>

                <SecondaryButton
                  onClick={() => void handleWritePlan()}
                  disabled={planWriting || prompt.trim().length < 3}
                  className="shrink-0 min-h-[44px]"
                >
                  {planWriting ? (
                    <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                  ) : (
                    <Sparkles className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C]" />
                  )}
                  <span>
                    {planWriting
                      ? t('video.planWritingBtn')
                      : draftPlan
                        ? t('video.planRegenerateBtn')
                        : t('video.planWriteBtn')}
                  </span>
                </SecondaryButton>
              </div>

              {draftPlan && (
                <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('video.planRegenerateFeeNote')}
                </p>
              )}

              {planSettingsDiffer && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200">
                  {t('video.planSettingsMismatchNote')}
                </div>
              )}

              {planError && (
                <div
                  role="alert"
                  className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-xs font-medium text-[#DC2626] dark:text-[#F87171] flex items-center gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{planError}</span>
                </div>
              )}

              {draftPlan && (
                <div className="space-y-4 pt-3 border-t border-[#EAE7E3] dark:border-[#2D2724]">
                  <div className="grid grid-cols-1 gap-4">
                    <TextInput
                      id="video-plan-title"
                      label={t('video.planTitleLabel')}
                      value={editedTitle}
                      maxLength={100}
                      onChange={(e) => {
                        setEditedTitle(e.target.value);
                        setPlanDirty(true);
                        setPlanSavedBadge(false);
                      }}
                    />

                    <div className="space-y-1.5">
                      <label
                        htmlFor="video-plan-script"
                        className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                      >
                        {t('video.planScriptLabel')}
                      </label>
                      <TextArea
                        id="video-plan-script"
                        value={editedScript}
                        maxLength={12000}
                        rows={3}
                        maxRows={8}
                        onChange={(e) => {
                          setEditedScript(e.target.value);
                          setPlanDirty(true);
                          setPlanSavedBadge(false);
                        }}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('video.planTotalSummary', {
                        count: editedScenes.length,
                        seconds: totalPlannedSceneSec,
                      })}
                    </span>
                    <div className="flex items-center gap-2.5">
                      {planSavedBadge && !planDirty && (
                        <span className="text-xs font-semibold text-[#15803D] dark:text-[#4ADE80]">
                          {t('video.planEditsSavedBadge')}
                        </span>
                      )}
                      {planDirty && (
                        <SecondaryButton
                          onClick={() => void handleSavePlanEdits()}
                          disabled={planSaving}
                        >
                          {planSaving ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E5540A]" />
                          ) : (
                            <Save className="w-3.5 h-3.5 text-[#E5540A]" />
                          )}
                          <span>
                            {planSaving
                              ? t('video.planSavingEditsBtn')
                              : t('video.planSaveEditsBtn')}
                          </span>
                        </SecondaryButton>
                      )}
                    </div>
                  </div>

                  <div className="space-y-3">
                    {editedScenes.map((scene, idx) => {
                      const effectiveSource =
                        videoMode === 'full' ? 'ai_clip' : (scene.source_type ?? 'ai_clip');
                      const isAnimatedScene = effectiveSource === 'animated_image';
                      const sceneSfxCleared = effectiveSfx && scene.sfx_prompt.trim() === '';
                      const sceneSfxEligible =
                        effectiveSfx &&
                        !sceneSfxCleared &&
                        (isAnimatedScene || sfxApplyToAiClips);

                      return (
                        <div
                          key={`plan-scene-${idx}`}
                          className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                                {t('video.planSceneHeading', { num: idx + 1 })}
                              </span>
                              {scene.features_character && (
                                <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                                  {t('video.planSceneCharBadge')}
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={idx === 0}
                                onClick={() => handleMoveScene(idx, -1)}
                                aria-label={t('video.planMoveUpAria', { num: idx + 1 })}
                                className="min-h-[40px] min-w-[40px] rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] flex items-center justify-center text-[#44403C] dark:text-[#D6CFC9] disabled:opacity-40 hover:border-[#FFB27A]"
                              >
                                <ArrowUp className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                disabled={idx === editedScenes.length - 1}
                                onClick={() => handleMoveScene(idx, 1)}
                                aria-label={t('video.planMoveDownAria', { num: idx + 1 })}
                                className="min-h-[40px] min-w-[40px] rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] flex items-center justify-center text-[#44403C] dark:text-[#D6CFC9] disabled:opacity-40 hover:border-[#FFB27A]"
                              >
                                <ArrowDown className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                disabled={editedScenes.length <= 1}
                                onClick={() => handleDeleteScene(idx)}
                                aria-label={t('video.planDeleteSceneAria', { num: idx + 1 })}
                                className="min-h-[40px] min-w-[40px] rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] flex items-center justify-center text-[#DC2626] dark:text-[#F87171] disabled:opacity-40 hover:bg-[#DC2626]/10"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>

                          {/* Per-scene source toggle (AI video clip vs Animated image) + Motion preset */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                            <div className="space-y-1">
                              <span className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                                {t('video.planSceneSourceLabel')}
                              </span>
                              <div className="grid grid-cols-2 gap-2">
                                <button
                                  type="button"
                                  disabled={videoMode === 'full'}
                                  onClick={() =>
                                    handleSwitchSceneSource(
                                      idx,
                                      'ai_clip',
                                      draftPlan.params.tier,
                                    )
                                  }
                                  className={`min-h-[40px] px-2.5 rounded-xl border text-xs font-semibold transition-colors ${
                                    !isAnimatedScene
                                      ? 'bg-[#E5540A] text-white border-[#E5540A]'
                                      : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A]'
                                  } disabled:opacity-60`}
                                >
                                  {t('video.planSceneSourceAiClip')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (videoMode !== 'hybrid') setVideoMode('hybrid');
                                    handleSwitchSceneSource(
                                      idx,
                                      'animated_image',
                                      draftPlan.params.tier,
                                    );
                                  }}
                                  className={`min-h-[40px] px-2.5 rounded-xl border text-xs font-semibold transition-colors ${
                                    isAnimatedScene
                                      ? 'bg-[#E5540A] text-white border-[#E5540A]'
                                      : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A]'
                                  }`}
                                >
                                  {t('video.planSceneSourceAnimated')}
                                </button>
                              </div>
                            </div>

                            {isAnimatedScene && (
                              <div className="space-y-1">
                                <label
                                  htmlFor={`plan-scene-motion-${idx}`}
                                  className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                                >
                                  {t('video.planSceneMotionLabel')}
                                </label>
                                <select
                                  id={`plan-scene-motion-${idx}`}
                                  value={scene.motion_preset ?? 'slow_zoom_in'}
                                  onChange={(e) =>
                                    handleUpdateSceneField(
                                      idx,
                                      'motion_preset',
                                      e.target.value as MotionPreset,
                                    )
                                  }
                                  className="w-full min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                                >
                                  {MOTION_PRESETS.map((mp) => (
                                    <option key={mp} value={mp}>
                                      {mp.replace(/_/g, ' ')}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}
                          </div>

                          <div className="space-y-1.5">
                            <label
                              htmlFor={`plan-scene-prompt-${idx}`}
                              className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                            >
                              {t('video.planScenePromptLabel')}
                            </label>
                            <TextArea
                              id={`plan-scene-prompt-${idx}`}
                              value={scene.prompt}
                              maxLength={MAX_VIDEO_PROMPT_CHARS}
                              rows={2}
                              maxRows={6}
                              onChange={(e) => handleUpdateSceneField(idx, 'prompt', e.target.value)}
                            />
                          </div>

                          <div className="space-y-1.5">
                            <label
                              htmlFor={`plan-scene-narration-${idx}`}
                              className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                            >
                              {t('video.planSceneNarrationLabel')}
                            </label>
                            <TextArea
                              id={`plan-scene-narration-${idx}`}
                              value={scene.narration_text}
                              maxLength={1200}
                              rows={2}
                              maxRows={4}
                              placeholder={t('video.planSceneNarrationPlaceholder')}
                              onChange={(e) =>
                                handleUpdateSceneField(idx, 'narration_text', e.target.value)
                              }
                            />
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <label
                                  htmlFor={`plan-scene-sfx-${idx}`}
                                  className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                                >
                                  {t('video.planSceneSfxLabel')}
                                </label>
                                {scene.sfx_prompt.trim().length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => handleUpdateSceneField(idx, 'sfx_prompt', '')}
                                    className="text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:underline"
                                  >
                                    {t('video.sfxClearBtn')}
                                  </button>
                                )}
                              </div>
                              <input
                                id={`plan-scene-sfx-${idx}`}
                                type="text"
                                value={scene.sfx_prompt}
                                maxLength={400}
                                placeholder={t('video.planSceneSfxPlaceholder')}
                                onChange={(e) =>
                                  handleUpdateSceneField(idx, 'sfx_prompt', e.target.value)
                                }
                                className="w-full min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#1C1917] dark:text-[#FAF8F6]"
                              />
                              <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                                {!videoSfxAvailable
                                  ? t('video.sfxDisabledNote')
                                  : !effectiveSfx
                                    ? onlyFreeCredits
                                      ? t('video.sfxFreeLockedNote')
                                      : t('video.planSceneSfxAiSkippedNote')
                                    : sceneSfxCleared
                                      ? t('video.planSceneSfxClearedNote')
                                      : sceneSfxEligible
                                        ? t('video.planSceneSfxEligible')
                                        : t('video.planSceneSfxAiSkippedNote')}
                              </p>
                            </div>

                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <label
                                  htmlFor={`plan-scene-dur-${idx}`}
                                  className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                                >
                                  {t('video.planSceneDurationLabel')}
                                </label>
                                <span className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                                  {isAnimatedScene
                                    ? t('video.planSceneDurationRangeAny')
                                    : t('video.planSceneDurationRange', {
                                        min: planTierSpec.minClipSeconds,
                                        max: planTierSpec.maxClipSeconds,
                                      })}
                                </span>
                              </div>
                              {isAnimatedScene ? (
                                <select
                                  id={`plan-scene-dur-${idx}`}
                                  value={Math.min(30, Math.max(1, Math.round(scene.duration_seconds)))}
                                  onChange={(e) =>
                                    handleUpdateSceneField(
                                      idx,
                                      'duration_seconds',
                                      Number(e.target.value),
                                    )
                                  }
                                  className="w-full min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-mono font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                                >
                                  {Array.from({ length: 30 }, (_, offset) => offset + 1).map(
                                    (secOpt) => (
                                      <option key={secOpt} value={secOpt}>
                                        {secOpt}s
                                      </option>
                                    ),
                                  )}
                                </select>
                              ) : planTierSpec.allowedClipDurations ? (
                                <div className="flex items-center gap-2">
                                  {planTierSpec.allowedClipDurations.map((secOpt) => (
                                    <button
                                      key={secOpt}
                                      type="button"
                                      onClick={() =>
                                        handleUpdateSceneField(idx, 'duration_seconds', secOpt)
                                      }
                                      className={`flex-1 min-h-[40px] rounded-xl border text-xs font-mono font-semibold tabular-nums transition-colors ${
                                        scene.duration_seconds === secOpt
                                          ? 'bg-[#E5540A] text-white border-[#E5540A]'
                                          : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6]'
                                      }`}
                                    >
                                      {secOpt}s
                                    </button>
                                  ))}
                                </div>
                              ) : (
                                <select
                                  id={`plan-scene-dur-${idx}`}
                                  value={scene.duration_seconds}
                                  onChange={(e) =>
                                    handleUpdateSceneField(
                                      idx,
                                      'duration_seconds',
                                      Number(e.target.value),
                                    )
                                  }
                                  className="w-full min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-mono font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                                >
                                  {Array.from(
                                    {
                                      length:
                                        planTierSpec.maxClipSeconds - planTierSpec.minClipSeconds + 1,
                                    },
                                    (_, offset) => planTierSpec.minClipSeconds + offset,
                                  ).map((secOpt) => (
                                    <option key={secOpt} value={secOpt}>
                                      {secOpt}s
                                    </option>
                                  ))}
                                </select>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            {/* Optional Narration + VoicePicker + Caption Style (OFF by default) */}
            <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Mic className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C] shrink-0" />
                    <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('video.narrationHeading')}
                    </h2>
                  </div>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                    {t('video.narrationToggleDesc')}
                  </p>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={narrationEnabled}
                  aria-label={t('video.narrationToggleLabel')}
                  onClick={() => setNarrationEnabled((prev) => !prev)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
                    narrationEnabled
                      ? 'bg-[#E5540A] border-[#E5540A]'
                      : 'bg-[#EAE7E3] dark:bg-[#2D2724] border-[#D6D3CE] dark:border-[#443C38]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                      narrationEnabled ? 'translate-x-5.5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {narrationEnabled && (
                <div className="pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
                  {languages.length > 0 && (
                    <LanguagePicker
                      languages={languages}
                      value={voiceLanguage}
                      onChange={(nextLang) => {
                        setVoiceLanguage(nextLang);
                        setVoiceId(
                          pickDefaultStandardVoiceId(voices, nextLang, onlyFreeCredits),
                        );
                      }}
                      variant="field"
                      label={t('video.narrationLanguageLabel')}
                      id="video-narration-lang"
                    />
                  )}

                  {voices.length > 0 && (
                    <VoicePicker
                      voices={voices}
                      languages={languages}
                      addons={addons}
                      language={voiceLanguage}
                      onLanguageChange={(nextLang) => {
                        setVoiceLanguage(nextLang);
                        setVoiceId(
                          pickDefaultStandardVoiceId(voices, nextLang, onlyFreeCredits),
                        );
                      }}
                      voiceId={voiceId}
                      onSelectStandardVoice={setVoiceId}
                      voiceProvider={effectiveVoiceProvider}
                      onSelectVoiceProvider={setVoiceProvider}
                      premiumVoiceId={selectedPremiumVoice?.id ?? premiumVoiceId}
                      onSelectPremiumVoice={(pv) => setPremiumVoiceId(pv.id)}
                      onlyFreeCredits={onlyFreeCredits}
                      onLockedStandardVoice={() =>
                        setUpgradeModal({
                          open: true,
                          reason: 'premium_voice',
                        })
                      }
                      onLockedPremiumVoice={() =>
                        setUpgradeModal({
                          open: true,
                          reason: 'premium_voice',
                        })
                      }
                      voiceSpeed={voiceSpeed}
                      onVoiceSpeedChange={setVoiceSpeed}
                      showSpeedSlider
                      sliderId="video-voice-speed"
                    />
                  )}

                  <div className="pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="inline-flex items-center gap-2 text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        <Captions className="w-4 h-4 text-[#E5540A]" />
                        <span>{t('video.captionsToggleLabel')}</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={captionsEnabled}
                        onChange={(e) => setCaptionsEnabled(e.target.checked)}
                        className="accent-[#E5540A] h-4 w-4"
                      />
                    </label>

                    {captionsEnabled && (
                      <div className="space-y-4">
                        <CaptionStylePicker
                          value={captionPreset}
                          onChange={setCaptionPreset}
                          language={voiceLanguage}
                          captionFont={captionFont}
                          label={t('wizard.captionStyleLabel')}
                          idPrefix="video-caption"
                          compact
                        />
                        <CaptionFontPicker
                          value={captionFont}
                          onChange={setCaptionFont}
                          language={voiceLanguage}
                          label={t('wizard.captionFontLabel')}
                          idPrefix="video-caption-font"
                          compact
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          </>
        );
      })()}

      {/* Phase 4B-2: Project-level AI Sound Effects (SFX) Toggle (Paid only) */}
      <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Volume2 className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C] shrink-0" />
              <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('video.sfxHeading')}
              </h2>
              <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[10px] font-bold uppercase tracking-wide text-[#B8420A] dark:text-[#FF8C4C]">
                {t('video.sfxBadge')}
              </span>
            </div>
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
              {t('video.sfxToggleDesc')}
            </p>
            {!videoSfxAvailable ? (
              <p className="text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                {t('video.sfxDisabledNote')}
              </p>
            ) : onlyFreeCredits ? (
              <p className="text-[11px] font-medium text-[#B8420A] dark:text-[#FF8C4C]">
                {t('video.sfxFreeLockedNote')}
              </p>
            ) : (
              <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                {sfxApplyToAiClips ? t('video.sfxAppliesAiAlsoNote') : t('video.sfxAnimatedOnlyNote')}
              </p>
            )}
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={effectiveSfx}
            aria-label={t('video.sfxToggleLabel')}
            disabled={!videoSfxAvailable}
            onClick={() => {
              if (!videoSfxAvailable) return;
              if (onlyFreeCredits) {
                setUpgradeModal({
                  open: true,
                  reason: 'sfx_addon',
                });
                return;
              }
              setSfxEnabled((prev) => !prev);
            }}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45 ${
              effectiveSfx
                ? 'bg-[#E5540A] border-[#E5540A]'
                : 'bg-[#EAE7E3] dark:bg-[#2D2724] border-[#D6D3CE] dark:border-[#443C38]'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                effectiveSfx ? 'translate-x-5.5' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>
      </section>

      {/* Quote & Submit Footer */}
      <section className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
        {quoteData?.quote.lines && quoteData.quote.lines.length > 0 && (
          <div className="pb-3 border-b border-[#EAE7E3] dark:border-[#2D2724] space-y-1.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
              {t('video.quoteLinesHeading')}
            </p>
            <div className="space-y-1">
              {quoteData.quote.lines.map((line) => (
                <div
                  key={line.key}
                  className="flex items-center justify-between gap-2 text-xs text-[#44403C] dark:text-[#D6CFC9]"
                >
                  <span className="truncate">{line.label}</span>
                  <span className="font-mono font-semibold tabular-nums shrink-0 text-[#1C1917] dark:text-[#FAF8F6]">
                    {line.credits} cr
                  </span>
                </div>
              ))}
              {Boolean(quoteData.plan_already_paid_credits && quoteData.plan_already_paid_credits > 0) && (
                <p className="text-[11px] font-medium text-[#15803D] dark:text-[#4ADE80] pt-1">
                  {t('video.planAlreadyPaidNote', {
                    credits: quoteData.plan_already_paid_credits ?? 0,
                  })}
                </p>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <p className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
              {t('video.quoteHeading')}
            </p>
            {quoteLoading && !quoteData ? (
              <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                {t('video.quoteLoading')}
              </p>
            ) : isFreeEligible ? (
              <p className="font-display text-xl font-bold text-[#15803D] dark:text-[#4ADE80]">
                {t('video.freeEligibleCostZero')}
              </p>
            ) : (
              <>
                <p className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                  {t('video.quoteTotal', { credits: totalCredits })}
                </p>
                {quoteData && (
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                    {typeof quoteData.quote.animated_image_count === 'number' &&
                    quoteData.quote.animated_image_count > 0
                      ? t('video.storyHybridQuoteSummary', {
                          credits: quoteData.quote.credits_per_sec_video,
                          aiCount: quoteData.quote.ai_clip_count ?? 0,
                          animCount: quoteData.quote.animated_image_count,
                          billed: quoteData.quote.clip_plan.totalBilledSeconds,
                        })
                      : quoteData.quote.story_mode
                        ? t('video.storyQuoteSummary', {
                            credits: quoteData.quote.credits_per_sec_video,
                            scenes: quoteData.quote.scene_count ?? quoteData.quote.clip_plan.clips.length,
                            keyframes: quoteData.quote.keyframe_count ?? 1,
                            billed: quoteData.quote.clip_plan.totalBilledSeconds,
                          })
                        : t('video.quoteRateSummary', {
                            credits: quoteData.quote.credits_per_sec_video,
                            billed: quoteData.quote.clip_plan.totalBilledSeconds,
                            clips: quoteData.quote.clip_plan.clips.length,
                          })}
                  </p>
                )}
              </>
            )}
          </div>

          <PrimaryButton
            onClick={() =>
              storyMode && !draftPlan ? void handleWritePlan() : void handleGenerateVideo()
            }
            loading={storyMode && !draftPlan ? planWriting : generating || planSaving}
            disabled={
              imageUploading ||
              (!draftPlan && prompt.trim().length < 3) ||
              planWriting
            }
            className="min-h-[48px] px-6"
          >
            <Video className="w-4 h-4" />
            <span>
              {storyMode && !draftPlan
                ? planWriting
                  ? t('video.planWritingBtn')
                  : t('video.planWriteBtn')
                : storyMode && draftPlan
                  ? generating
                    ? t('video.generatingBtn')
                    : t('video.confirmAndGenerateBtn')
                  : generating
                    ? t('video.generatingBtn')
                    : t('video.generateBtn')}
            </span>
          </PrimaryButton>
        </div>

        {createError && (
          <div
            role="alert"
            className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-xs font-medium text-[#DC2626] dark:text-[#F87171] flex items-center gap-2"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{createError}</span>
          </div>
        )}
      </section>

      <UpgradePromptModal
        open={Boolean(upgradeModal?.open)}
        reason={upgradeModal?.reason ?? null}
        neededCredits={upgradeModal?.needed}
        availableCredits={upgradeModal?.available}
        busy={upgradeBusy}
        onClose={() => setUpgradeModal(null)}
        onConfirmUpgrade={handleConfirmUpgrade}
      />
    </div>
  );
};
