import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Loader2,
  Lock,
  Pencil,
  RectangleHorizontal,
  RectangleVertical,
  Sparkles,
  Trash2,
  Upload,
  UserPlus,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { ApiError, apiFetch } from '../lib/api.ts';
import {
  clearLocalPrompt,
  loadLocalDraftSnapshot,
  loadLocalPrompt,
  placeCaretAtEnd,
  useDraftAutosave,
} from '../lib/draftPersistence.ts';
import { t } from '../lib/i18n.ts';
import { reconcileDraftCandidate } from '../shared/drafts.ts';
import {
  DEFAULT_CAPTION_FONT,
  normalizeCaptionFont,
} from '../shared/renderSpec.ts';
import { CaptionFontPicker } from './CaptionFontPicker.tsx';
import { CaptionStylePicker } from './CaptionStylePicker.tsx';
import { VoicePicker } from './VoicePicker.tsx';
import {
  calculateCreditQuote,
  clampDurationSeconds,
  DEFAULT_KEY_SCENES_CHARACTER_SHARE,
  durationSecondsToSliderIndex,
  formatDurationReadable,
  formatXaf,
  getDurationSliderStops,
  getSceneCountForDuration,
  getSceneCountForLength,
  LONG_REEL_KEY_SCENES_THRESHOLD_S,
  MAX_DURATION_MINUTES,
  MAX_DURATION_SECONDS,
  MAX_PROJECT_CHARACTERS,
  maxDurationMinutesToSeconds,
  migrateSavedDraftDurationSeconds,
  MIN_DURATION_SECONDS,
  normalizeVisualDensity,
  parseDurationInput,
  sliderIndexToDurationSeconds,
} from '../shared/credits.ts';
import { quoteReelWithAddons } from '../shared/reelAddonsPricing.ts';
import {
  CUSTOM_NARRATION_CONFIG,
  formatMegabytes,
  getReferenceCategoryForMime,
  inferCustomNarrationMime,
  inferReferenceMime,
  REFERENCE_UPLOAD_CONFIG,
} from '../shared/referenceConfig.ts';
import {
  DEFAULT_LIPSYNC_MAX_CLIP_SECONDS,
  DEFAULT_LIPSYNC_MODEL_ID,
  getLipSyncCreditsPerSec,
  LIPSYNC_MODELS,
  normalizeLipSyncModelId,
} from '../shared/lipsyncModels.ts';
import type {
  AddonsCatalogConfig,
  AspectRatio,
  BillingReturnOutcome,
  CaptionPreset,
  CharacterConsistencyMode,
  CharacterItem,
  ClassifyNicheMatch,
  ClassifyNicheResponse,
  ClassifyNicheSuggestion,
  CreditBalance,
  CreationDraft,
  CustomNicheSpec,
  Language,
  LengthTier,
  LipSyncCatalogConfig,
  LipSyncModelId,
  MusicTrack,
  NarrationIngestItem,
  NarrationSource,
  Niche,
  PromptAttachment,
  ReferenceImageMode,
  ServerQuoteResponse,
  StyleItem,
  UgcPublicCatalog,
  UpgradeReason,
  UploadItem,
  VideoPublicCatalog,
  VisualDensity,
  VoiceItem,
  VoiceProvider,
  WizardStatePayload,
} from '../shared/types.ts';
import { formatUploadApiError, MediaUploader, uploadSignedFile } from './MediaUploader.tsx';
import { PromptComposer } from './PromptComposer.tsx';
import { UpgradePromptModal } from './UpgradePromptModal.tsx';
import {
  FancySlider,
  ModalSheet,
  PrimaryButton,
  SecondaryButton,
  SegmentedControl,
  SelectField,
  TextInput,
} from './ui/Primitives.tsx';
import { LanguagePicker } from './ui/LanguagePicker.tsx';
import { StyleCoverPreview } from './ui/StyleCoverPreview.tsx';

export interface CatalogBundle {
  languages: Language[];
  niches: Niche[];
  styles: StyleItem[];
  characters: CharacterItem[];
  voices: VoiceItem[];
  musicTracks: MusicTrack[];
  prices: Record<string, number>;
  keyScenesCharacterShare?: number;
  maxDurationMinutes?: number;
  visualDensitySeconds?: Record<VisualDensity, number>;
  lipsync?: LipSyncCatalogConfig;
  addons?: AddonsCatalogConfig;
  videoEnabled?: boolean;
  video?: VideoPublicCatalog;
  ugc?: UgcPublicCatalog;
  ugcAccessible?: boolean;
}

function formatDurationClock(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function pickDefaultVoiceId(
  voices: VoiceItem[],
  lang: string,
  onlyFreeCredits: boolean,
  preferredId?: string | null
): string {
  const inLang = voices.filter((v) => v.language === lang);
  const pool = inLang.length ? inLang : voices;
  if (preferredId) {
    const found = pool.find((v) => v.id === preferredId);
    if (found && (!onlyFreeCredits || found.tier === 'standard')) {
      return found.id;
    }
  }
  if (onlyFreeCredits) {
    const std = pool.find((v) => v.tier === 'standard');
    if (std) return std.id;
  }
  return pool[0]?.id ?? '';
}

export const CreateWizard: React.FC<{
  catalog: CatalogBundle;
  balance: CreditBalance;
  isAdmin?: boolean;
  defaultLanguage: string;
  interestedNiches?: string[];
  initialNicheId?: string;
  initialStep?: number;
  initialState?: Partial<WizardStatePayload> | null;
  userId?: string;
  draftId?: string | null;
  draftUpdatedAt?: string | null;
  onDraftIdAssigned?: (draftId: string) => void;
  onDraftSaved?: (draft: CreationDraft) => void;
  onDraftConverted?: (draftId: string) => void;
  returnBanner?: BillingReturnOutcome | null;
  onDismissReturnBanner?: () => void;
  onStepChange?: (step: number) => void;
  onCancel: () => void;
  onGoBilling: () => void;
  onRequestUpgradeFlow?: (
    state: WizardStatePayload,
    step: number,
    reason: UpgradeReason,
    needed?: number,
    available?: number
  ) => Promise<void>;
  onCreated: (projectId: string, balance: CreditBalance) => void;
  onCharacterAdded: (c: CharacterItem) => void;
  onCharacterUpdated?: (c: CharacterItem) => void;
  onCharacterDeleted?: (id: string) => void;
  onMusicUploaded: (track: MusicTrack) => void;
}> = ({
  catalog,
  balance,
  isAdmin = false,
  defaultLanguage,
  interestedNiches = [],
  initialNicheId,
  initialStep = 1,
  initialState = null,
  userId = '',
  draftId = null,
  draftUpdatedAt = null,
  onDraftIdAssigned,
  onDraftSaved,
  onDraftConverted,
  returnBanner = null,
  onDismissReturnBanner,
  onStepChange,
  onCancel,
  onGoBilling,
  onRequestUpgradeFlow,
  onCreated,
  onCharacterAdded,
  onCharacterUpdated,
  onCharacterDeleted,
  onMusicUploaded,
}) => {
  const reconciledSeed = useMemo(() => {
    const localDraft = userId ? loadLocalDraftSnapshot(userId, 'reel', draftId) : null;
    const serverCandidate = initialState
      ? {
          id: draftId || 'server',
          kind: 'reel' as const,
          step: initialStep || 1,
          payload: initialState as Record<string, unknown>,
          updated_at: draftUpdatedAt || new Date(0).toISOString(),
        }
      : null;
    const localCandidate = localDraft
      ? {
          id: localDraft.id,
          kind: 'reel' as const,
          step: localDraft.step,
          payload: localDraft.payload,
          updated_at: localDraft.updated_at,
        }
      : null;
    // Only merge local draft if either no explicit initialState was supplied or the local draft matches this draftId (or newest)
    const shouldCompareLocal =
      !initialState || !draftId || !localDraft || localDraft.id === draftId;
    const rec = shouldCompareLocal
      ? reconcileDraftCandidate(localCandidate, serverCandidate)
      : { chosen: serverCandidate, source: 'server' as const, localIsNewer: false };

    const mergedState = (rec.chosen?.payload ?? initialState ?? {}) as Partial<WizardStatePayload>;
    const mergedStep = rec.chosen?.step ?? initialStep ?? 1;
    const resolvedDraftId = draftId ?? (rec.source === 'local' && localDraft ? localDraft.id : null);
    const localTopic = userId ? loadLocalPrompt(userId, 'reel', 'topic') : null;
    const localTranscript = userId ? loadLocalPrompt(userId, 'reel', 'transcript') : null;
    const baseUpdatedTs = rec.chosen?.updated_at ? Date.parse(rec.chosen.updated_at) : 0;
    const topicText =
      localTopic &&
      (!localTopic.draftId || !resolvedDraftId || localTopic.draftId === resolvedDraftId) &&
      Date.parse(localTopic.updated_at) > baseUpdatedTs
        ? localTopic.text
        : (mergedState.topic ?? '');
    const transcriptText =
      localTranscript &&
      (!localTranscript.draftId || !resolvedDraftId || localTranscript.draftId === resolvedDraftId) &&
      Date.parse(localTranscript.updated_at) > baseUpdatedTs
        ? localTranscript.text
        : (mergedState.narrationTranscript ?? '');
    return {
      state: mergedState,
      step: mergedStep,
      draftId: resolvedDraftId,
      topicText,
      transcriptText,
    };
    // Intentionally compute once on mount per wizard key
  }, []);

  const effectiveInitialState = reconciledSeed.state;
  const onlyFreeCredits =
    balance.plan_credits === 0 && balance.topup_credits === 0 && balance.free_credits > 0;
  const maxDurationSeconds = maxDurationMinutesToSeconds(
    catalog.maxDurationMinutes ?? MAX_DURATION_MINUTES,
  );
  const maxDurationMinutes = Math.round(maxDurationSeconds / 60);

  const [step, setStep] = useState<number>(() => Math.max(1, Math.min(5, reconciledSeed.step || 1)));

  const seedNicheId = effectiveInitialState?.nicheId || initialNicheId || '';
  const seedNiche = seedNicheId ? catalog.niches.find((n) => n.id === seedNicheId) ?? null : null;
  const seedCustomNiche =
    !seedNiche && effectiveInitialState?.customNiche?.name ? effectiveInitialState.customNiche : null;
  const [nicheId, setNicheId] = useState(seedNiche?.id ?? '');
  const [customNiche, setCustomNiche] = useState<CustomNicheSpec | null>(seedCustomNiche);
  const activeNiche = catalog.niches.find((n) => n.id === nicheId) ?? null;
  const [subNicheId, setSubNicheId] = useState(
    effectiveInitialState?.subNicheId || seedNiche?.sub_niches?.[0]?.id || ''
  );

  const activeSubNiche =
    activeNiche?.sub_niches?.find((s) => s.id === subNicheId) ?? activeNiche?.sub_niches?.[0] ?? null;
  const recipe = activeSubNiche?.recipe;

  const [inferredNicheId, setInferredNicheId] = useState<string | null>(
    effectiveInitialState?.nicheMatch?.niche_id ?? null
  );
  const [nicheMatch, setNicheMatch] = useState<ClassifyNicheMatch | null>(
    effectiveInitialState?.nicheMatch ?? null
  );
  const [nicheSuggestion, setNicheSuggestion] = useState<ClassifyNicheSuggestion | null>(
    effectiveInitialState?.nicheSuggestion ?? null
  );
  const [nicheDecision, setNicheDecision] = useState<
    'pending' | 'accepted_match' | 'accepted_custom' | 'declined' | null
  >(effectiveInitialState?.nicheDecision ?? null);
  const [declinedSuggestionName, setDeclinedSuggestionName] = useState<string | null>(
    effectiveInitialState?.declinedSuggestionName ?? null
  );
  const [lastClassifiedIdea, setLastClassifiedIdea] = useState<string | null>(
    effectiveInitialState?.lastClassifiedIdea ?? null
  );
  const [classifyingNiche, setClassifyingNiche] = useState(false);
  const [disabledTapHint, setDisabledTapHint] = useState<string | null>(null);

  const [topic, setTopic] = useState(reconciledSeed.topicText);
  const [language, setLanguage] = useState(
    effectiveInitialState?.reelLanguage || defaultLanguage || 'en'
  );
  const prevDefaultLanguageRef = useRef(defaultLanguage);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>(
    effectiveInitialState?.aspect_ratio ?? '9:16'
  );
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const submitRequestIdRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
  );
  const [rightsConfirmed, setRightsConfirmed] = useState<boolean>(() =>
    Boolean(effectiveInitialState?.reference_attachments && effectiveInitialState.reference_attachments.length > 0)
  );
  const [trainingConsent, setTrainingConsent] = useState<boolean>(false);
  const [attachErrorText, setAttachErrorText] = useState<string | null>(null);
  const attachmentFilesRef = useRef<Map<string, File>>(new Map());
  const attachmentXhrsRef = useRef<Map<string, XMLHttpRequest>>(new Map());
  const attachmentsRef = useRef<PromptAttachment[]>(attachments);
  attachmentsRef.current = attachments;

  const [styleId, setStyleId] = useState(effectiveInitialState?.styleId || catalog.styles[0]?.id || '');
  const [characterIds, setCharacterIds] = useState<string[]>(() => {
    if (Array.isArray(effectiveInitialState?.characterIds) && effectiveInitialState.characterIds.length > 0) {
      return effectiveInitialState.characterIds.slice(0, MAX_PROJECT_CHARACTERS);
    }
    if (effectiveInitialState?.characterId) {
      return [effectiveInitialState.characterId];
    }
    if ((recipe?.character_required || effectiveInitialState?.talkingCharacterEnabled) && catalog.characters[0]) {
      return [catalog.characters[0].id];
    }
    return [];
  });
  const [characterMode, setCharacterMode] = useState<CharacterConsistencyMode>(() => {
    if (effectiveInitialState?.characterMode) return effectiveInitialState.characterMode;
    if (effectiveInitialState?.useCharacter || effectiveInitialState?.talkingCharacterEnabled) return 'key_scenes';
    if (recipe?.character_required) return 'every_scene';
    return 'off';
  });
  const [charLimitHint, setCharLimitHint] = useState(false);
  const [charModalOpen, setCharModalOpen] = useState(false);

  const useCharacter = characterMode !== 'off';
  const characterId = characterIds[0] ?? null;

  const lipSyncCatalogModels = useMemo(
    () =>
      catalog.lipsync?.models ??
      LIPSYNC_MODELS.map((m) => ({
        ...m,
        credits_per_sec: getLipSyncCreditsPerSec(m.id, catalog.prices),
      })),
    [catalog.lipsync?.models, catalog.prices]
  );
  const lipSyncMaxClipSec = catalog.lipsync?.max_clip_seconds ?? DEFAULT_LIPSYNC_MAX_CLIP_SECONDS;
  const [talkingCharacterEnabled, setTalkingCharacterEnabled] = useState<boolean>(() =>
    Boolean(effectiveInitialState?.talkingCharacterEnabled)
  );
  const [lipsyncModel, setLipsyncModel] = useState<LipSyncModelId>(() =>
    normalizeLipSyncModelId(
      effectiveInitialState?.lipsyncModel,
      catalog.lipsync?.default_model_id ?? DEFAULT_LIPSYNC_MODEL_ID
    )
  );
  const [lipsyncConsentConfirmed, setLipsyncConsentConfirmed] = useState<boolean>(() =>
    Boolean(effectiveInitialState?.lipsyncConsentConfirmed)
  );

  // Character builder form
  const [editingCharacterId, setEditingCharacterId] = useState<string | null>(null);
  const [charName, setCharName] = useState('');
  const [charStyle, setCharStyle] = useState(catalog.styles[0]?.id ?? '');
  const [charAge, setCharAge] = useState('25-32');
  const [charGender, setCharGender] = useState('Female');
  const [charHair, setCharHair] = useState('Braided dark hair');
  const [charOutfit, setCharOutfit] = useState('Terracotta jacket over dark shirt');
  const [charMood, setCharMood] = useState('Focused and calm');
  const [charSignature, setCharSignature] = useState('Brass pocket compass');
  const [charSaving, setCharSaving] = useState(false);
  const [charErrorKey, setCharErrorKey] = useState<string | null>(null);
  const [charNoticeKey, setCharNoticeKey] = useState<string | null>(null);

  const voicesForLang = useMemo(
    () => catalog.voices.filter((v) => v.language === language),
    [catalog.voices, language]
  );

  const [voiceId, setVoiceId] = useState<string>(() => {
    const preferred =
      !onlyFreeCredits && effectiveInitialState?.pendingVoiceId
        ? effectiveInitialState.pendingVoiceId
        : effectiveInitialState?.voiceId;
    return pickDefaultVoiceId(catalog.voices, effectiveInitialState?.reelLanguage || defaultLanguage || 'en', onlyFreeCredits, preferred);
  });

  const addons = catalog.addons;
  const premiumVoiceAvailable = Boolean(addons?.premium_voice_enabled);
  const sfxAvailable = Boolean(addons?.sfx_enabled);
  const enabledPremiumVoices = useMemo(
    () => (addons?.premium_voices ?? []).filter((v) => v.enabled),
    [addons?.premium_voices]
  );

  const [voiceProvider, setVoiceProvider] = useState<VoiceProvider>(() =>
    !onlyFreeCredits &&
    Boolean(catalog.addons?.premium_voice_enabled) &&
    effectiveInitialState?.voiceProvider === 'eleven_v3'
      ? 'eleven_v3'
      : 'gemini'
  );
  const [premiumVoiceId, setPremiumVoiceId] = useState<string | null>(() =>
    !onlyFreeCredits &&
    Boolean(catalog.addons?.premium_voice_enabled) &&
    effectiveInitialState?.premiumVoiceId
      ? effectiveInitialState.premiumVoiceId
      : null
  );
  const [sfxEnabled, setSfxEnabled] = useState<boolean>(() =>
    !onlyFreeCredits && Boolean(catalog.addons?.sfx_enabled) && Boolean(effectiveInitialState?.sfxEnabled)
  );

  useEffect(() => {
    if (defaultLanguage && defaultLanguage !== prevDefaultLanguageRef.current) {
      prevDefaultLanguageRef.current = defaultLanguage;
      setLanguage(defaultLanguage);
      const nextVoice = pickDefaultVoiceId(catalog.voices, defaultLanguage, onlyFreeCredits);
      if (nextVoice) setVoiceId(nextVoice);
      if (!captionFontTouched) {
        const langFont = catalog.languages.find((l) => l.code === defaultLanguage)?.caption_font;
        setCaptionFont(normalizeCaptionFont(langFont ?? DEFAULT_CAPTION_FONT));
      }
    }
  }, [defaultLanguage, catalog.voices, catalog.languages, onlyFreeCredits]);
  const [voiceSpeed, setVoiceSpeed] = useState<number>(() => {
    const raw = effectiveInitialState?.voiceSpeed ?? 1.0;
    return Math.max(0.85, Math.min(1.15, raw));
  });

  // Narration source: AI voice, custom recording, or no voice
  const [narrationSource, setNarrationSource] = useState<NarrationSource>(() =>
    effectiveInitialState?.narrationSource === 'custom'
      ? 'custom'
      : effectiveInitialState?.narrationSource === 'none'
        ? 'none'
        : 'ai'
  );
  const [customVoiceUploadId, setCustomVoiceUploadId] = useState<string | null>(
    effectiveInitialState?.customVoiceUploadId ?? null
  );
  const [customVoiceFilename, setCustomVoiceFilename] = useState<string>('');
  const [customVoiceRightsChecked, setCustomVoiceRightsChecked] = useState<boolean>(() =>
    Boolean(effectiveInitialState?.customVoiceUploadId)
  );
  const [customVoiceUploading, setCustomVoiceUploading] = useState(false);
  const [customVoiceProgress, setCustomVoiceProgress] = useState(0);
  const [customVoiceError, setCustomVoiceError] = useState<string | null>(null);
  const [narrationIngest, setNarrationIngest] = useState<NarrationIngestItem | null>(null);
  const [narrationTranscript, setNarrationTranscript] = useState<string>(
    reconciledSeed.transcriptText
  );
  const transcriptTouchedRef = useRef<boolean>(Boolean(reconciledSeed.transcriptText));
  const customVoiceInputRef = useRef<HTMLInputElement | null>(null);
  const customVoiceXhrRef = useRef<XMLHttpRequest | null>(null);

  const [musicId, setMusicId] = useState<string | null>(() => {
    if (effectiveInitialState && 'musicTrackId' in effectiveInitialState) {
      return effectiveInitialState.musicTrackId ?? null;
    }
    return catalog.musicTracks[0]?.id ?? null;
  });
  const [showAllMusic, setShowAllMusic] = useState(false);
  const [musicRightsChecked, setMusicRightsChecked] = useState(false);

  const [captionPreset, setCaptionPreset] = useState<CaptionPreset>(
    effectiveInitialState?.captionPreset ?? recipe?.caption_style ?? 'bold_pop'
  );
  const [captionTouched, setCaptionTouched] = useState<boolean>(() =>
    Boolean(effectiveInitialState?.captionTouched)
  );
  const [captionFont, setCaptionFont] = useState<string>(() => {
    if (effectiveInitialState?.captionFont) {
      return normalizeCaptionFont(effectiveInitialState.captionFont);
    }
    const initLang = effectiveInitialState?.reelLanguage || defaultLanguage || 'en';
    const langFont = catalog.languages.find((l) => l.code === initLang)?.caption_font;
    return normalizeCaptionFont(langFont ?? DEFAULT_CAPTION_FONT);
  });
  const [captionFontTouched, setCaptionFontTouched] = useState<boolean>(() =>
    Boolean(effectiveInitialState?.captionFontTouched)
  );
  const [captionsEnabled, setCaptionsEnabled] = useState<boolean>(() => {
    if (effectiveInitialState?.captionsEnabled !== undefined) {
      return Boolean(effectiveInitialState.captionsEnabled);
    }
    return effectiveInitialState?.narrationSource !== 'none';
  });
  const [captionsTouched, setCaptionsTouched] = useState<boolean>(() =>
    Boolean(effectiveInitialState?.captionsTouched)
  );
  const [visualDensity, setVisualDensity] = useState<VisualDensity>(() =>
    normalizeVisualDensity(effectiveInitialState?.visual_density)
  );
  const [lengthTier, setLengthTier] = useState<LengthTier>(() => {
    const migratedPending = migrateSavedDraftDurationSeconds(
      effectiveInitialState?.pendingLengthTier,
      maxDurationMinutes,
    );
    const migratedSaved = migrateSavedDraftDurationSeconds(
      effectiveInitialState?.lengthTier,
      maxDurationMinutes,
    );
    const raw =
      !onlyFreeCredits && migratedPending !== null
        ? migratedPending
        : migratedSaved !== null
          ? onlyFreeCredits
            ? Math.min(30, migratedSaved)
            : migratedSaved
          : onlyFreeCredits
            ? 30
            : 120;
    return clampDurationSeconds(raw, maxDurationMinutes).durationSeconds;
  });
  const [durationTextInput, setDurationTextInput] = useState<string>(() =>
    formatDurationReadable(onlyFreeCredits ? Math.min(30, lengthTier) : lengthTier),
  );
  const [durationValidationMsg, setDurationValidationMsg] = useState<string | null>(null);
  const [durationClampedNotice, setDurationClampedNotice] = useState(false);
  const [title, setTitle] = useState(effectiveInitialState?.title ?? '');

  const [submitting, setSubmitting] = useState(false);
  const [errorMsgKey, setErrorMsgKey] = useState<string | null>(null);

  // Authoritative server quote state
  const [serverQuote, setServerQuote] = useState<ServerQuoteResponse | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState(false);
  const quoteSeqRef = useRef(0);

  // Draft autosave indicator
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const didMountRef = useRef(false);

  // Upgrade modal state
  const [upgradeModal, setUpgradeModal] = useState<{
    reason: UpgradeReason;
    needed?: number;
    available?: number;
    pendingVoiceId?: string | null;
    pendingLengthTier?: LengthTier | null;
    pendingVoiceProvider?: VoiceProvider;
    pendingPremiumVoiceId?: string | null;
    pendingSfxEnabled?: boolean;
  } | null>(null);
  const [upgradeBusy, setUpgradeBusy] = useState(false);

  // Abort any active reference or custom voice upload XHRs on unmount
  useEffect(() => {
    const xhrs = attachmentXhrsRef.current;
    return () => {
      for (const xhr of xhrs.values()) {
        try {
          xhr.abort();
        } catch {
          // ignore
        }
      }
      xhrs.clear();
      if (customVoiceXhrRef.current) {
        try {
          customVoiceXhrRef.current.abort();
        } catch {
          // ignore
        }
        customVoiceXhrRef.current = null;
      }
    };
  }, []);

  // Restore ready reference attachments & custom voice ingest when resuming a saved draft
  useEffect(() => {
    const savedRefs = effectiveInitialState?.reference_attachments;
    if (!savedRefs || savedRefs.length === 0) return;
    let cancelled = false;
    void apiFetch<UploadItem[]>('/api/uploads')
      .then((uploads) => {
        if (cancelled) return;
        const uploadMap = new Map(uploads.map((u) => [u.id, u]));
        const restored: PromptAttachment[] = [];
        let missingCount = 0;
        for (const ref of savedRefs) {
          const u = uploadMap.get(ref.upload_id);
          if (!u || u.status !== 'ready') {
            missingCount += 1;
            continue;
          }
          const cat = getReferenceCategoryForMime(u.mime);
          restored.push({
            id: `restored-${u.id}`,
            uploadId: u.id,
            name: u.filename,
            size: u.size,
            mimeType: u.mime,
            kind: cat ?? 'file',
            status: 'ready',
            progress: 100,
            imageMode: cat === 'image' ? (ref.image_mode ?? 'content') : undefined,
            brief: u.reference_brief ?? null,
            skippedFiles: u.skipped_files ?? u.reference_brief?.skipped_files ?? [],
          });
        }
        if (restored.length > 0) {
          setAttachments(restored);
          setRightsConfirmed(true);
        }
        if (missingCount > 0) {
          setAttachErrorText(t('prompt.missingUploadDropped'));
        }
      })
      .catch(() => {
        // non-fatal if uploads list unavailable
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveInitialState?.reference_attachments]);

  useEffect(() => {
    const savedVoiceUploadId = effectiveInitialState?.customVoiceUploadId;
    if (!savedVoiceUploadId) return;
    let cancelled = false;
    void apiFetch<{ ingest: NarrationIngestItem }>(`/api/narration/ingest/${encodeURIComponent(savedVoiceUploadId)}`)
      .then((res) => {
        if (cancelled) return;
        setNarrationIngest(res.ingest);
        if (res.ingest.status === 'ready' && !transcriptTouchedRef.current && res.ingest.transcript) {
          setNarrationTranscript(res.ingest.transcript);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [effectiveInitialState?.customVoiceUploadId]);

  useEffect(() => {
    if (!customVoiceUploadId || !narrationIngest) return;
    if (narrationIngest.status !== 'pending' && narrationIngest.status !== 'processing') return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void apiFetch<{ ingest: NarrationIngestItem }>(
        `/api/narration/ingest/${encodeURIComponent(customVoiceUploadId)}`
      )
        .then((res) => {
          if (cancelled) return;
          setNarrationIngest(res.ingest);
          if (res.ingest.status === 'ready' && (!transcriptTouchedRef.current || !narrationTranscript.trim())) {
            setNarrationTranscript(res.ingest.transcript);
          }
          if (res.ingest.status === 'failed') {
            setCustomVoiceError(t(res.ingest.error_key || 'uploads.voiceIngestFailed'));
          }
        })
        .catch(() => undefined);
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [customVoiceUploadId, narrationIngest?.status]);

  // Sync step changes up to router
  useEffect(() => {
    onStepChange?.(step);
  }, [step, onStepChange]);

  // Apply pending upgrade selection automatically if user returned after paying
  useEffect(() => {
    if (!onlyFreeCredits && returnBanner === 'paid') {
      if (effectiveInitialState?.pendingVoiceId) {
        setVoiceId(effectiveInitialState.pendingVoiceId);
      }
      if (effectiveInitialState?.pendingLengthTier) {
        const migrated =
          migrateSavedDraftDurationSeconds(effectiveInitialState.pendingLengthTier, maxDurationMinutes) ?? 120;
        const clamped = clampDurationSeconds(migrated, maxDurationMinutes);
        setLengthTier(clamped.durationSeconds);
        setDurationTextInput(formatDurationReadable(clamped.durationSeconds));
        setDurationValidationMsg(null);
        setDurationClampedNotice(clamped.clamped);
      }
    }
  }, [
    onlyFreeCredits,
    returnBanner,
    effectiveInitialState?.pendingVoiceId,
    effectiveInitialState?.pendingLengthTier,
    maxDurationMinutes,
  ]);

  const selectedStyle = catalog.styles.find((s) => s.id === styleId) ?? catalog.styles[0];
  const selectedVoice =
    voicesForLang.find((v) => v.id === voiceId) ??
    voicesForLang.find((v) => !onlyFreeCredits || v.tier === 'standard') ??
    voicesForLang[0] ??
    catalog.voices[0];
  const selectedPremiumVoice = useMemo(
    () => enabledPremiumVoices.find((v) => v.id === premiumVoiceId) ?? null,
    [enabledPremiumVoices, premiumVoiceId]
  );
  const effectiveVoiceProvider: VoiceProvider =
    !onlyFreeCredits &&
    premiumVoiceAvailable &&
    voiceProvider === 'eleven_v3' &&
    selectedPremiumVoice !== null
      ? 'eleven_v3'
      : 'gemini';
  const selectedMusic = catalog.musicTracks.find((m) => m.id === musicId) ?? null;

  const isCustomNarration = narrationSource === 'custom';
  const isNoVoice = narrationSource === 'none';
  const effectiveSfxEnabled = !onlyFreeCredits && sfxAvailable && sfxEnabled && !isCustomNarration;
  const customDurationSeconds =
    isCustomNarration && narrationIngest?.duration_ms
      ? clampDurationSeconds(
          Math.round(narrationIngest.duration_ms / 1000),
          maxDurationMinutes,
        ).durationSeconds
      : null;
  const effectiveLength: LengthTier =
    customDurationSeconds !== null
      ? customDurationSeconds
      : onlyFreeCredits
        ? Math.min(30, Math.max(MIN_DURATION_SECONDS, lengthTier))
        : lengthTier;
  const durationSliderStops = useMemo(
    () => getDurationSliderStops(maxDurationMinutes),
    [maxDurationMinutes],
  );
  const durationSliderIndex = useMemo(
    () => durationSecondsToSliderIndex(effectiveLength, maxDurationMinutes),
    [effectiveLength, maxDurationMinutes],
  );
  const effectiveVoiceTier = onlyFreeCredits ? 'standard' : selectedVoice?.tier ?? 'standard';
  const keyScenesShare = catalog.keyScenesCharacterShare ?? DEFAULT_KEY_SCENES_CHARACTER_SHARE;
  const activeCharacterIds = useMemo(
    () => (characterMode === 'off' ? [] : characterIds.slice(0, MAX_PROJECT_CHARACTERS)),
    [characterMode, characterIds]
  );

  // For reels > 5 minutes, default to Key scenes mode automatically
  useEffect(() => {
    if (effectiveLength > LONG_REEL_KEY_SCENES_THRESHOLD_S && characterMode === 'every_scene') {
      setCharacterMode('key_scenes');
    }
  }, [effectiveLength, characterMode]);

  const readyReferenceAttachments = useMemo(
    () =>
      attachments
        .filter((a) => a.status === 'ready' && Boolean(a.uploadId))
        .map((a) => ({
          upload_id: a.uploadId!,
          image_mode: (a.kind === 'image' ? (a.imageMode ?? 'content') : 'content') as ReferenceImageMode,
        })),
    [attachments]
  );
  const referenceCount = readyReferenceAttachments.length;
  const attachmentsBusy = attachments.some(
    (a) => a.status === 'uploading' || a.status === 'analyzing'
  );
  const hasFailedAttachments = attachments.some((a) => a.status === 'failed');

  const modeVisualQuotes = useMemo(() => {
    const build = (mode: CharacterConsistencyMode) =>
      calculateCreditQuote({
        durationSeconds: effectiveLength,
        aspectRatio,
        visualDensity,
        hasCharacter: mode !== 'off',
        characterMode: mode,
        keyScenesShare,
        styleMultiplier: selectedStyle?.image_cost_multiplier ?? 1,
        voiceTier: effectiveVoiceTier,
        userSuppliedMusic: selectedMusic?.source === 'user',
        userSuppliedVoice: isCustomNarration,
        noVoice: isNoVoice,
        narrationSource,
        referenceCount,
        prices: catalog.prices,
      });
    return {
      off: build('off'),
      key_scenes: build('key_scenes'),
      every_scene: build('every_scene'),
    };
  }, [
    effectiveLength,
    aspectRatio,
    visualDensity,
    keyScenesShare,
    selectedStyle,
    effectiveVoiceTier,
    selectedMusic,
    isCustomNarration,
    isNoVoice,
    narrationSource,
    referenceCount,
    catalog.prices,
  ]);

  const talkingActive =
    !isNoVoice && talkingCharacterEnabled && activeCharacterIds.length > 0 && characterMode !== 'off';

  const localFallbackQuote = useMemo(
    () =>
      quoteReelWithAddons({
        durationSeconds: effectiveLength,
        aspectRatio,
        visualDensity,
        hasCharacter: activeCharacterIds.length > 0 && characterMode !== 'off',
        characterMode,
        keyScenesShare,
        styleMultiplier: selectedStyle?.image_cost_multiplier ?? 1,
        voiceTier: effectiveVoiceTier,
        voiceProvider: isNoVoice ? 'gemini' : effectiveVoiceProvider,
        sfxEnabled: effectiveSfxEnabled,
        userSuppliedMusic: selectedMusic?.source === 'user',
        userSuppliedVoice: isCustomNarration,
        noVoice: isNoVoice,
        narrationSource,
        referenceCount,
        talkingCharacterEnabled: talkingActive,
        lipsyncModel,
        lipsyncMaxClipSeconds: lipSyncMaxClipSec,
        prices: catalog.prices,
        pricingSettings: addons
          ? {
              sfx_apply_to_animated_scenes: addons.sfx_apply_to_animated_scenes,
              sfx_min_credits: addons.sfx_min_credits,
              sfx_seconds_per_scene: addons.sfx_seconds_per_scene,
            }
          : undefined,
      }),
    [
      effectiveLength,
      aspectRatio,
      visualDensity,
      activeCharacterIds,
      characterMode,
      keyScenesShare,
      selectedStyle,
      effectiveVoiceTier,
      effectiveVoiceProvider,
      effectiveSfxEnabled,
      selectedMusic,
      isCustomNarration,
      isNoVoice,
      narrationSource,
      referenceCount,
      talkingActive,
      lipsyncModel,
      lipSyncMaxClipSec,
      catalog.prices,
      addons,
    ]
  );

  const quote = serverQuote?.quote ?? localFallbackQuote;

  // Fetch authoritative quote from POST /api/quote (debounced, never sending prices)
  const fetchAuthoritativeQuote = useCallback(async () => {
    const resolvedVoiceId = selectedVoice?.id ?? catalog.voices[0]?.id ?? '';
    if (!selectedStyle?.id || (!isNoVoice && !resolvedVoiceId)) return;
    const seq = ++quoteSeqRef.current;
    setQuoteLoading(true);
    setQuoteError(false);
    try {
      const res = await apiFetch<ServerQuoteResponse>('/api/quote', {
        method: 'POST',
        body: JSON.stringify({
          style_id: selectedStyle.id,
          voice_id: isNoVoice ? '' : resolvedVoiceId,
          voice_provider: isNoVoice ? 'gemini' : effectiveVoiceProvider,
          premium_voice_id:
            !isNoVoice && effectiveVoiceProvider === 'eleven_v3'
              ? (selectedPremiumVoice?.id ?? null)
              : null,
          sfx_enabled: effectiveSfxEnabled,
          duration_seconds: effectiveLength,
          aspect_ratio: aspectRatio,
          visual_density: visualDensity,
          character_id: activeCharacterIds[0] ?? null,
          character_ids: activeCharacterIds,
          character_mode: activeCharacterIds.length > 0 ? characterMode : 'off',
          user_supplied_music: selectedMusic?.source === 'user',
          user_supplied_voice: isCustomNarration,
          narration_source: narrationSource,
          no_voice: isNoVoice,
          reference_count: referenceCount,
          talking_character_enabled: talkingActive,
          lipsync_model: lipsyncModel,
        }),
      });
      if (seq === quoteSeqRef.current) {
        setServerQuote(res);
      }
    } catch {
      if (seq === quoteSeqRef.current) {
        setQuoteError(true);
      }
    } finally {
      if (seq === quoteSeqRef.current) {
        setQuoteLoading(false);
      }
    }
  }, [
    selectedStyle?.id,
    selectedVoice?.id,
    catalog.voices,
    effectiveVoiceProvider,
    selectedPremiumVoice?.id,
    effectiveSfxEnabled,
    effectiveLength,
    aspectRatio,
    visualDensity,
    activeCharacterIds,
    characterMode,
    selectedMusic?.source,
    isCustomNarration,
    isNoVoice,
    narrationSource,
    referenceCount,
    talkingActive,
    lipsyncModel,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchAuthoritativeQuote();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [fetchAuthoritativeQuote]);

  const buildWizardPayload = useCallback(
    (overrides?: {
      pendingVoiceId?: string | null;
      pendingLengthTier?: LengthTier | null;
      voiceProvider?: VoiceProvider;
      premiumVoiceId?: string | null;
      sfxEnabled?: boolean;
    }): WizardStatePayload => ({
      nicheId: activeNiche?.id ?? nicheId,
      subNicheId: activeSubNiche?.id ?? subNicheId,
      customNiche: !activeNiche && customNiche ? customNiche : null,
      nicheMatch,
      nicheSuggestion,
      nicheDecision,
      declinedSuggestionName,
      lastClassifiedIdea,
      topic,
      title,
      reelLanguage: language,
      styleId: selectedStyle?.id ?? styleId,
      useCharacter,
      characterId: characterId ?? '',
      characterMode,
      characterIds,
      talkingCharacterEnabled,
      lipsyncModel,
      lipsyncConsentConfirmed,
      voiceId: selectedVoice?.id ?? voiceId,
      voiceProvider: overrides?.voiceProvider ?? effectiveVoiceProvider,
      premiumVoiceId:
        overrides?.premiumVoiceId !== undefined
          ? overrides.premiumVoiceId
          : (selectedPremiumVoice?.id ?? null),
      sfxEnabled: overrides?.sfxEnabled ?? effectiveSfxEnabled,
      voiceSpeed,
      narrationSource,
      narrationTranscript: isCustomNarration ? narrationTranscript : undefined,
      customVoiceUploadId: isCustomNarration ? customVoiceUploadId : null,
      musicTrackId: musicId,
      captionPreset,
      captionFont,
      captionFontTouched,
      captionsEnabled,
      captionsTouched,
      captionTouched,
      lengthTier: effectiveLength,
      aspect_ratio: aspectRatio,
      visual_density: visualDensity,
      reference_attachments: readyReferenceAttachments,
      pendingVoiceId: overrides?.pendingVoiceId ?? null,
      pendingLengthTier: overrides?.pendingLengthTier ?? null,
    }),
    [
      activeNiche?.id,
      nicheId,
      activeSubNiche?.id,
      subNicheId,
      customNiche,
      nicheMatch,
      nicheSuggestion,
      nicheDecision,
      declinedSuggestionName,
      lastClassifiedIdea,
      topic,
      title,
      language,
      selectedStyle?.id,
      styleId,
      useCharacter,
      characterId,
      characterMode,
      characterIds,
      talkingCharacterEnabled,
      lipsyncModel,
      lipsyncConsentConfirmed,
      selectedVoice?.id,
      voiceId,
      effectiveVoiceProvider,
      selectedPremiumVoice?.id,
      effectiveSfxEnabled,
      voiceSpeed,
      narrationSource,
      isCustomNarration,
      narrationTranscript,
      customVoiceUploadId,
      musicId,
      captionPreset,
      captionFont,
      captionFontTouched,
      captionsEnabled,
      captionsTouched,
      captionTouched,
      effectiveLength,
      aspectRatio,
      visualDensity,
      readyReferenceAttachments,
    ]
  );

  const currentWizardPayload = useMemo(
    () => buildWizardPayload(),
    [buildWizardPayload],
  );
  const currentThumbUrl =
    selectedStyle?.cover_thumb_url ||
    selectedStyle?.cover_asset_url ||
    activeNiche?.cover_thumb_url ||
    null;

  const autosave = useDraftAutosave({
    userId,
    kind: 'reel',
    initialDraftId: reconciledSeed.draftId,
    initialUpdatedAt: draftUpdatedAt,
    step,
    payload: currentWizardPayload as unknown as Record<string, unknown>,
    title: title.trim() || undefined,
    thumbnailUrl: currentThumbUrl,
    promptSlots: [
      { slot: 'topic', text: topic },
      { slot: 'transcript', text: narrationTranscript },
    ],
    disabled: submitting,
    onDraftIdAssigned,
    onDraftSaved: (saved) => {
      setDraftSavedAt(Date.now());
      onDraftSaved?.(saved);
    },
  });

  const draftSaveStatusLabel =
    autosave.saveStatus === 'saving'
      ? t('drafts.statusSaving')
      : autosave.saveStatus === 'offline'
        ? t('drafts.statusOffline')
        : autosave.saveStatus === 'saved' || draftSavedAt || topic.trim().length > 0
          ? t('prompt.draftSavedHint')
          : null;

  const applyRecipeCharacterDefault = (required: boolean, nextLength?: LengthTier) => {
    const targetLen = nextLength ?? effectiveLength;
    if (required) {
      setCharacterMode(targetLen > LONG_REEL_KEY_SCENES_THRESHOLD_S ? 'key_scenes' : 'every_scene');
      setCharacterIds((prev) =>
        prev.length > 0 ? prev : catalog.characters[0] ? [catalog.characters[0].id] : []
      );
    } else if (!talkingCharacterEnabled) {
      setCharacterMode('off');
    }
  };

  const applyNicheSelection = (n: Niche, preferredSubId?: string | null) => {
    setNicheId(n.id);
    const chosenSub =
      (preferredSubId ? n.sub_niches?.find((s) => s.id === preferredSubId) : undefined) ??
      n.sub_niches?.[0];
    if (chosenSub) {
      setSubNicheId(chosenSub.id);
      if (chosenSub.recipe) {
        const nextLen = onlyFreeCredits
          ? Math.min(30, Math.max(MIN_DURATION_SECONDS, lengthTier))
          : clampDurationSeconds(lengthTier, maxDurationMinutes).durationSeconds;
        applyRecipeCharacterDefault(chosenSub.recipe.character_required, nextLen);
        if (!captionTouched) {
          setCaptionPreset(chosenSub.recipe.caption_style);
        }
        setLengthTier(nextLen);
        setDurationTextInput(formatDurationReadable(nextLen));
      }
    } else {
      setSubNicheId('');
    }
  };

  const runReferenceUpload = async (
    chipId: string,
    file: File,
    mime: string,
    kind: PromptAttachment['kind']
  ) => {
    setAttachments((prev) =>
      prev.map((a) =>
        a.id === chipId
          ? { ...a, status: 'uploading', progress: 2, errorText: undefined }
          : a
      )
    );

    try {
      const res = await uploadSignedFile({
        file,
        kind: 'reference',
        mime,
        rightsConfirmed: true,
        trainingConsent,
        onStageChange: (stage) => {
          setAttachments((prev) =>
            prev.map((a) =>
              a.id === chipId
                ? {
                    ...a,
                    status: stage === 'processing' ? 'analyzing' : 'uploading',
                  }
                : a
            )
          );
        },
        onProgress: (pct) => {
          setAttachments((prev) =>
            prev.map((a) => (a.id === chipId ? { ...a, progress: pct } : a))
          );
        },
        onXhrCreated: (xhr) => {
          if (xhr) {
            attachmentXhrsRef.current.set(chipId, xhr);
          } else {
            attachmentXhrsRef.current.delete(chipId);
          }
        },
      });

      const resolvedCat = getReferenceCategoryForMime(res.upload.mime) ?? kind;
      setAttachments((prev) =>
        prev.map((a) =>
          a.id === chipId
            ? {
                ...a,
                uploadId: res.upload.id,
                mimeType: res.upload.mime,
                kind: resolvedCat,
                status: 'ready',
                progress: 100,
                errorText: undefined,
                imageMode: resolvedCat === 'image' ? (a.imageMode ?? 'content') : undefined,
                brief: res.upload.reference_brief ?? null,
                skippedFiles:
                  res.upload.skipped_files ?? res.upload.reference_brief?.skipped_files ?? [],
              }
            : a
        )
      );
    } catch (err) {
      if (err instanceof Error && err.message === 'UPLOAD_CANCELLED') {
        return;
      }
      const message =
        err instanceof ApiError
          ? formatUploadApiError(err)
          : err instanceof Error && err.message === 'NETWORK_ERROR'
            ? t('uploads.errorNetwork')
            : t('uploads.failed');
      setAttachments((prev) =>
        prev.map((a) =>
          a.id === chipId
            ? { ...a, status: 'failed', progress: 0, errorText: message }
            : a
        )
      );
    }
  };

  const handleAttachFiles = (files: File[]) => {
    setAttachErrorText(null);
    if (!rightsConfirmed) {
      setAttachErrorText(t('uploads.rightsRequired'));
      return;
    }

    const current = attachmentsRef.current;
    let count = current.length;
    let totalBytes = current.reduce((sum, a) => sum + a.size, 0);

    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx];
      if (count >= REFERENCE_UPLOAD_CONFIG.maxFilesPerPrompt) {
        setAttachErrorText(t('uploads.errorMaxFiles'));
        break;
      }
      if (totalBytes + file.size > REFERENCE_UPLOAD_CONFIG.maxTotalBytes) {
        setAttachErrorText(t('uploads.errorMaxTotalSize'));
        continue;
      }

      const chipId = `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`;
      const mime = inferReferenceMime(file.name, file.type);
      const category = mime ? getReferenceCategoryForMime(mime) : null;

      if (!category || !mime) {
        const failedChip: PromptAttachment = {
          id: chipId,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          kind: 'file',
          status: 'failed',
          progress: 0,
          errorText: t('uploads.errorRefUnsupported'),
        };
        attachmentFilesRef.current.set(chipId, file);
        setAttachments((prev) => [...prev, failedChip]);
        count += 1;
        totalBytes += file.size;
        continue;
      }

      const maxForCat = REFERENCE_UPLOAD_CONFIG.limitsByCategory[category].maxBytes;
      if (file.size > maxForCat) {
        const failedChip: PromptAttachment = {
          id: chipId,
          name: file.name,
          size: file.size,
          mimeType: mime,
          kind: category,
          status: 'failed',
          progress: 0,
          errorText: t('uploads.errorRefTooLarge', { detail: formatMegabytes(maxForCat) }),
        };
        attachmentFilesRef.current.set(chipId, file);
        setAttachments((prev) => [...prev, failedChip]);
        count += 1;
        totalBytes += file.size;
        continue;
      }

      const pendingChip: PromptAttachment = {
        id: chipId,
        name: file.name,
        size: file.size,
        mimeType: mime,
        kind: category,
        status: 'uploading',
        progress: 2,
        imageMode: category === 'image' ? 'content' : undefined,
      };
      attachmentFilesRef.current.set(chipId, file);
      setAttachments((prev) => [...prev, pendingChip]);
      count += 1;
      totalBytes += file.size;

      void runReferenceUpload(chipId, file, mime, category);
    }
  };

  const handleRemoveAttachment = (id: string) => {
    setAttachErrorText(null);
    const activeXhr = attachmentXhrsRef.current.get(id);
    if (activeXhr) {
      try {
        activeXhr.abort();
      } catch {
        // ignore
      }
      attachmentXhrsRef.current.delete(id);
    }
    const existing = attachmentsRef.current.find((item) => item.id === id);
    attachmentFilesRef.current.delete(id);
    setAttachments((prev) => prev.filter((item) => item.id !== id));

    if (existing?.uploadId) {
      void apiFetch(`/api/uploads/${encodeURIComponent(existing.uploadId)}`, {
        method: 'DELETE',
      }).catch(() => undefined);
    }
  };

  const handleRetryAttachment = (id: string) => {
    setAttachErrorText(null);
    const file = attachmentFilesRef.current.get(id);
    if (!file) return;

    const mime = inferReferenceMime(file.name, file.type);
    const category = mime ? getReferenceCategoryForMime(mime) : null;
    if (!category || !mime) {
      setAttachments((prev) =>
        prev.map((a) =>
          a.id === id ? { ...a, status: 'failed', errorText: t('uploads.errorRefUnsupported') } : a
        )
      );
      return;
    }

    const maxForCat = REFERENCE_UPLOAD_CONFIG.limitsByCategory[category].maxBytes;
    if (file.size > maxForCat) {
      setAttachments((prev) =>
        prev.map((a) =>
          a.id === id
            ? {
                ...a,
                status: 'failed',
                errorText: t('uploads.errorRefTooLarge', { detail: formatMegabytes(maxForCat) }),
              }
            : a
        )
      );
      return;
    }

    void runReferenceUpload(id, file, mime, category);
  };

  const handleImageModeChange = (id: string, mode: ReferenceImageMode) => {
    setAttachments((prev) => {
      if (mode === 'visual_reference') {
        const currentVisualCount = prev.filter(
          (a) => a.id !== id && a.kind === 'image' && a.status === 'ready' && a.imageMode === 'visual_reference'
        ).length;
        if (currentVisualCount >= REFERENCE_UPLOAD_CONFIG.maxVisualReferences) {
          return prev;
        }
      }
      return prev.map((a) => (a.id === id ? { ...a, imageMode: mode } : a));
    });
  };

  const handleSubmitPrompt = async () => {
    if (topic.trim().length < 3 || classifyingNiche || attachmentsBusy || hasFailedAttachments) return;
    setErrorMsgKey(null);
    setClassifyingNiche(true);

    const trimmedIdea = topic.trim();
    const readyBriefs = attachments
      .filter((a) => a.status === 'ready' && a.brief)
      .map((a) => ({
        summary: a.brief?.summary,
        key_facts: a.brief?.key_facts,
        tone: a.brief?.tone,
      }));

    try {
      const res = await apiFetch<ClassifyNicheResponse>('/api/ai/classify-niche', {
        method: 'POST',
        timeoutMs: 45_000,
        body: JSON.stringify({
          idea: trimmedIdea,
          ...(readyBriefs.length > 0 ? { attachment_briefs: readyBriefs } : {}),
        }),
      });
      setLastClassifiedIdea(trimmedIdea);

      const resolvedMatch: ClassifyNicheMatch | null =
        res.match ??
        (res.niche_id
          ? {
              niche_id: res.niche_id,
              sub_niche_id: res.sub_niche_id,
              confidence: 1,
            }
          : null);
      const matchedNiche = resolvedMatch?.niche_id
        ? catalog.niches.find((n) => n.id === resolvedMatch.niche_id) ?? null
        : null;

      if (matchedNiche && resolvedMatch) {
        const sameDeclinedMatch =
          nicheDecision === 'declined' &&
          declinedSuggestionName === matchedNiche.id &&
          lastClassifiedIdea === trimmedIdea;

        setNicheMatch(resolvedMatch);
        setNicheSuggestion(null);
        setInferredNicheId(matchedNiche.id);

        if (sameDeclinedMatch) {
          // Keep user's explicit decline for this idea
        } else if (nicheDecision === 'accepted_match' && nicheId === matchedNiche.id) {
          applyNicheSelection(matchedNiche, resolvedMatch.sub_niche_id);
        } else {
          setCustomNiche(null);
          if (!initialNicheId && !effectiveInitialState?.nicheId) {
            setNicheId('');
            setSubNicheId('');
          }
          setNicheDecision('pending');
        }
      } else if (res.suggestion) {
        const sameDeclinedCustom =
          nicheDecision === 'declined' &&
          declinedSuggestionName?.toLowerCase() === res.suggestion.name.toLowerCase() &&
          lastClassifiedIdea === trimmedIdea;

        setNicheMatch(null);
        setInferredNicheId(null);
        setNicheSuggestion(res.suggestion);

        if (sameDeclinedCustom) {
          // Keep user's explicit decline for this idea
        } else if (
          nicheDecision === 'accepted_custom' &&
          customNiche?.name.toLowerCase() === res.suggestion.name.toLowerCase()
        ) {
          // Keep active accepted custom niche
        } else {
          if (!initialNicheId && !effectiveInitialState?.nicheId && !customNiche) {
            setNicheId('');
            setSubNicheId('');
          }
          setNicheDecision('pending');
        }
      } else {
        setInferredNicheId(null);
        setNicheMatch(null);
        setNicheSuggestion(null);
        if (!initialNicheId && !effectiveInitialState?.nicheId && !customNiche) {
          setNicheId('');
          setSubNicheId('');
        }
        setNicheDecision(null);
      }
    } catch {
      setInferredNicheId(null);
      setNicheMatch(null);
      setNicheSuggestion(null);
      if (!initialNicheId && !effectiveInitialState?.nicheId && !customNiche) {
        setNicheId('');
        setSubNicheId('');
      }
      setNicheDecision(null);
    } finally {
      setClassifyingNiche(false);
      setStep(2);
    }
  };

  const handleAcceptSuggestedMatch = () => {
    if (!nicheMatch) return;
    const matched = catalog.niches.find((n) => n.id === nicheMatch.niche_id);
    if (!matched) return;
    setCustomNiche(null);
    setInferredNicheId(matched.id);
    applyNicheSelection(matched, nicheMatch.sub_niche_id);
    setNicheDecision('accepted_match');
  };

  const handleDeclineSuggestedMatch = () => {
    if (nicheMatch) {
      setDeclinedSuggestionName(nicheMatch.niche_id);
    }
    setNicheDecision('declined');
    setInferredNicheId(null);
  };

  const handleAcceptCustomSuggestion = () => {
    if (!nicheSuggestion) return;
    const accepted: CustomNicheSpec = {
      name: nicheSuggestion.name,
      description: nicheSuggestion.description,
      parent_niche_id: nicheSuggestion.parent_niche_id ?? null,
      rationale: nicheSuggestion.rationale,
    };
    setCustomNiche(accepted);
    setNicheId('');
    setSubNicheId('');
    setInferredNicheId(null);
    setNicheDecision('accepted_custom');

    const parentNiche = accepted.parent_niche_id
      ? catalog.niches.find((n) => n.id === accepted.parent_niche_id)
      : undefined;
    const parentRecipe = parentNiche?.sub_niches?.[0]?.recipe;
    if (parentRecipe) {
      applyRecipeCharacterDefault(parentRecipe.character_required);
      if (!captionTouched) {
        setCaptionPreset(parentRecipe.caption_style);
      }
    }
  };

  const handleDeclineCustomSuggestion = () => {
    if (nicheSuggestion) {
      setDeclinedSuggestionName(nicheSuggestion.name);
    }
    setCustomNiche(null);
    setNicheDecision('declined');
  };

  const openNewCharacterModal = () => {
    setEditingCharacterId(null);
    setCharName('');
    setCharStyle(styleId || catalog.styles[0]?.id || '');
    setCharAge('25-32');
    setCharGender('Female');
    setCharHair('Braided dark hair');
    setCharOutfit('Terracotta jacket over dark shirt');
    setCharMood('Focused and calm');
    setCharSignature('Brass pocket compass');
    setCharErrorKey(null);
    setCharModalOpen(true);
  };

  const openEditCharacterModal = (ch: CharacterItem) => {
    setEditingCharacterId(ch.id);
    setCharName(ch.name);
    setCharStyle(ch.style_id || styleId || catalog.styles[0]?.id || '');
    setCharAge(ch.age_range);
    setCharGender(ch.gender);
    setCharHair(ch.hair);
    setCharOutfit(ch.outfit);
    setCharMood(ch.mood);
    setCharSignature(ch.signature_item);
    setCharErrorKey(null);
    setCharModalOpen(true);
  };

  const handleSaveCharacter = async (e: React.FormEvent) => {
    e.preventDefault();
    setCharErrorKey(null);
    setCharSaving(true);
    try {
      const payload = {
        name: charName.trim(),
        style_id: charStyle || styleId,
        age_range: charAge.trim(),
        gender: charGender.trim(),
        hair: charHair.trim(),
        outfit: charOutfit.trim(),
        mood: charMood.trim(),
        signature_item: charSignature.trim(),
      };
      if (editingCharacterId) {
        const updated = await apiFetch<CharacterItem>(`/api/characters/${editingCharacterId}`, {
          method: 'PATCH',
          timeoutMs: 60_000,
          body: JSON.stringify(payload),
        });
        onCharacterUpdated?.(updated);
        setCharacterIds((prev) => (prev.includes(updated.id) ? prev : [...prev, updated.id].slice(0, MAX_PROJECT_CHARACTERS)));
        setCharNoticeKey('wizard.characterUpdated');
      } else {
        const created = await apiFetch<CharacterItem>('/api/characters', {
          method: 'POST',
          timeoutMs: 60_000,
          body: JSON.stringify(payload),
        });
        onCharacterAdded(created);
        setCharacterIds((prev) =>
          prev.length < MAX_PROJECT_CHARACTERS ? [...prev, created.id] : [prev[0], created.id]
        );
        setCharNoticeKey('wizard.characterSaved');
      }
      if (characterMode === 'off') {
        setCharacterMode(effectiveLength > LONG_REEL_KEY_SCENES_THRESHOLD_S ? 'key_scenes' : 'every_scene');
      }
      setCharModalOpen(false);
    } catch (err) {
      setCharErrorKey(err instanceof ApiError ? err.errorKey : 'wizard.characterError');
    } finally {
      setCharSaving(false);
    }
  };

  const handleDeleteCharacter = async (id: string) => {
    setCharErrorKey(null);
    setCharSaving(true);
    try {
      await apiFetch(`/api/characters/${id}`, { method: 'DELETE' });
      onCharacterDeleted?.(id);
      setCharacterIds((prev) => prev.filter((cid) => cid !== id));
      setCharModalOpen(false);
      setCharNoticeKey('wizard.characterDeleted');
    } catch (err) {
      setCharErrorKey(err instanceof ApiError ? err.errorKey : 'wizard.characterError');
    } finally {
      setCharSaving(false);
    }
  };

  const handleSelectCharacterMode = (nextMode: CharacterConsistencyMode) => {
    setCharacterMode(nextMode);
    setCharLimitHint(false);
    if (nextMode !== 'off' && characterIds.length === 0 && catalog.characters[0]) {
      setCharacterIds([catalog.characters[0].id]);
    }
  };

  const handleToggleCharacterSelection = (id: string) => {
    setCharLimitHint(false);
    setCharacterIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((cid) => cid !== id);
      }
      if (prev.length >= MAX_PROJECT_CHARACTERS) {
        setCharLimitHint(true);
        return prev;
      }
      return [...prev, id];
    });
  };

  const handleConfirmUpgradeModal = async () => {
    if (!upgradeModal) return;
    if (!onRequestUpgradeFlow) {
      setUpgradeModal(null);
      onGoBilling();
      return;
    }
    setUpgradeBusy(true);
    try {
      const payload = buildWizardPayload({
        pendingVoiceId: upgradeModal.pendingVoiceId ?? null,
        pendingLengthTier: upgradeModal.pendingLengthTier ?? null,
        voiceProvider: upgradeModal.pendingVoiceProvider ?? effectiveVoiceProvider,
        premiumVoiceId:
          upgradeModal.pendingPremiumVoiceId !== undefined
            ? upgradeModal.pendingPremiumVoiceId
            : (selectedPremiumVoice?.id ?? null),
        sfxEnabled: upgradeModal.pendingSfxEnabled ?? effectiveSfxEnabled,
      });
      await onRequestUpgradeFlow(
        payload,
        step,
        upgradeModal.reason,
        upgradeModal.needed,
        upgradeModal.available
      );
      setUpgradeModal(null);
    } catch (err) {
      setErrorMsgKey(err instanceof ApiError ? err.errorKey : 'errors.networkError');
    } finally {
      setUpgradeBusy(false);
    }
  };

  useEffect(() => {
    submitRequestIdRef.current =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }, [topic, nicheId, subNicheId, customNiche?.name, language, aspectRatio]);

  const handleCustomVoiceFile = async (file: File) => {
    setCustomVoiceError(null);
    if (!customVoiceRightsChecked) {
      setCustomVoiceError(t('uploads.rightsRequired'));
      return;
    }
    if (file.size > CUSTOM_NARRATION_CONFIG.maxBytes) {
      setCustomVoiceError(
        t('uploads.errorVoiceTooLarge', { detail: formatMegabytes(CUSTOM_NARRATION_CONFIG.maxBytes) })
      );
      return;
    }
    const mime = inferCustomNarrationMime(file.name, file.type);
    if (!mime) {
      setCustomVoiceError(t('uploads.errorVoiceUnsupported'));
      return;
    }

    setCustomVoiceUploading(true);
    setCustomVoiceProgress(2);
    setCustomVoiceFilename(file.name);
    setNarrationIngest(null);
    transcriptTouchedRef.current = false;

    try {
      const res = await uploadSignedFile({
        file,
        kind: 'voice',
        mime,
        rightsConfirmed: true,
        trainingConsent,
        completeBody: { language_code: language },
        onProgress: (pct) => setCustomVoiceProgress(pct),
        onXhrCreated: (xhr) => {
          customVoiceXhrRef.current = xhr;
        },
      });
      setCustomVoiceUploadId(res.upload.id);
      setCustomVoiceFilename(res.upload.filename);
      if (res.ingest) {
        setNarrationIngest(res.ingest);
        if (res.ingest.status === 'ready' && res.ingest.transcript) {
          setNarrationTranscript(res.ingest.transcript);
        }
        if (res.ingest.status === 'failed') {
          setCustomVoiceError(t(res.ingest.error_key || 'uploads.voiceIngestFailed'));
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'UPLOAD_CANCELLED') {
        setCustomVoiceError(t('uploads.errorCancelled'));
      } else if (err instanceof ApiError) {
        setCustomVoiceError(formatUploadApiError(err));
      } else if (err instanceof Error && err.message === 'NETWORK_ERROR') {
        setCustomVoiceError(t('uploads.errorNetwork'));
      } else {
        setCustomVoiceError(t('uploads.voiceIngestFailed'));
      }
    } finally {
      setCustomVoiceUploading(false);
      if (customVoiceInputRef.current) {
        customVoiceInputRef.current.value = '';
      }
    }
  };

  const handleGenerate = async () => {
    if (submitting) return;
    if (hasFailedAttachments || attachmentsBusy) {
      setStep(1);
      return;
    }
    setErrorMsgKey(null);
    if (talkingActive && !lipsyncConsentConfirmed) {
      setErrorMsgKey('wizard.lipsyncConsentRequired');
      setStep(3);
      return;
    }
    if (onlyFreeCredits && effectiveLength > 30) {
      setUpgradeModal({
        reason: 'length_tier',
        pendingLengthTier: effectiveLength,
      });
      return;
    }
    const available = serverQuote?.availableCredits ?? balance.total;
    if (available < quote.total) {
      setUpgradeModal({
        reason: 'insufficient_credits',
        needed: quote.total,
        available,
      });
      return;
    }

    setSubmitting(true);
    try {
      const resolvedVoiceId = selectedVoice?.id ?? catalog.voices[0]?.id;
      const resolvedCustomNiche = !activeNiche && customNiche ? customNiche : null;
      const res = await apiFetch<{ projectId: string; balance: CreditBalance }>('/api/projects', {
        method: 'POST',
        timeoutMs: 60_000,
        body: JSON.stringify({
          request_id: submitRequestIdRef.current,
          title: title.trim() || undefined,
          niche_id: activeNiche?.id ?? '',
          sub_niche_id: activeSubNiche?.id ?? '',
          custom_niche: resolvedCustomNiche,
          reel_language: language,
          topic: topic.trim(),
          style_id: selectedStyle?.id,
          character_id: activeCharacterIds[0] ?? null,
          character_ids: activeCharacterIds,
          character_mode: activeCharacterIds.length > 0 ? characterMode : 'off',
          talking_character_enabled: talkingActive,
          lipsync_model: lipsyncModel,
          lipsync_consent_confirmed: talkingActive ? lipsyncConsentConfirmed : false,
          voice_id: isNoVoice ? '' : (resolvedVoiceId ?? ''),
          voice_provider: isNoVoice ? 'gemini' : effectiveVoiceProvider,
          premium_voice_id:
            !isNoVoice && effectiveVoiceProvider === 'eleven_v3'
              ? (selectedPremiumVoice?.id ?? null)
              : null,
          sfx_enabled: effectiveSfxEnabled,
          voice_speed: voiceSpeed,
          narration_source: narrationSource,
          narration_upload_id: isCustomNarration ? customVoiceUploadId : null,
          narration_transcript: isCustomNarration ? narrationTranscript.trim() : undefined,
          music_track_id: musicId,
          caption_preset: captionPreset,
          caption_font: captionFont,
          captions_enabled: captionsEnabled,
          length_tier: effectiveLength,
          duration_seconds: effectiveLength,
          aspect_ratio: aspectRatio,
          visual_density: visualDensity,
          user_supplied_music: selectedMusic?.source === 'user',
          reference_attachments: readyReferenceAttachments,
          draft_id: autosave.draftId ?? undefined,
        }),
      });
      autosave.markClearedOrConverted(true);
      if (autosave.draftId) {
        onDraftConverted?.(autosave.draftId);
      }
      onCreated(res.projectId, res.balance);
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        setUpgradeModal({
          reason: 'insufficient_credits',
          needed: Number(err.data.needed ?? quote.total),
          available: Number(err.data.available ?? balance.total),
        });
      } else if (err instanceof ApiError && err.status === 403 && err.data?.upgradeReason === 'length_tier') {
        setUpgradeModal({
          reason: 'length_tier',
          pendingLengthTier: effectiveLength,
        });
      } else {
        setErrorMsgKey(err instanceof ApiError ? err.errorKey : 'pipeline.errorGeneric');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const stepLabels = [
    t('wizard.step1'),
    t('wizard.step2'),
    t('wizard.step3'),
    t('wizard.step4'),
    t('wizard.step5'),
  ];

  const hasSelectedNiche = Boolean(activeNiche || customNiche);
  const stepDisabledReason: string | null = useMemo(() => {
    if (step === 1) {
      if (attachmentsBusy) return t('wizard.disabledWaitAttachments');
      if (hasFailedAttachments) return t('wizard.disabledFixAttachments');
      if (topic.trim().length < 3) return t('wizard.disabledEnterIdea');
      return null;
    }
    if (step === 2) {
      if (!hasSelectedNiche) return t('wizard.disabledPickNiche');
      return null;
    }
    if (step === 3) {
      if (talkingActive && !lipsyncConsentConfirmed) return t('wizard.disabledConfirmLipsync');
      return null;
    }
    if (step === 4) {
      if (isCustomNarration && narrationIngest?.status !== 'ready') return t('wizard.disabledWaitVoice');
      if (isCustomNarration && narrationTranscript.trim().length < 3) {
        return t('wizard.disabledTranscriptRequired');
      }
      return null;
    }
    if (attachmentsBusy) return t('wizard.disabledWaitAttachments');
    if (hasFailedAttachments) return t('wizard.disabledFixAttachments');
    if (!hasSelectedNiche) return t('wizard.disabledPickNiche');
    if (!isCustomNarration && topic.trim().length < 3) return t('wizard.disabledEnterIdea');
    if (isCustomNarration && narrationIngest?.status !== 'ready') return t('wizard.disabledWaitVoice');
    if (isCustomNarration && narrationTranscript.trim().length < 3) {
      return t('wizard.disabledTranscriptRequired');
    }
    if (talkingActive && !lipsyncConsentConfirmed) return t('wizard.disabledConfirmLipsync');
    return null;
  }, [
    step,
    attachmentsBusy,
    hasFailedAttachments,
    topic,
    hasSelectedNiche,
    talkingActive,
    lipsyncConsentConfirmed,
    isCustomNarration,
    narrationIngest?.status,
    narrationTranscript,
  ]);

  useEffect(() => {
    setDisabledTapHint(null);
  }, [step, stepDisabledReason]);

  const suggestedTracks = catalog.musicTracks.slice(0, 3);
  const displayedTracks = showAllMusic ? catalog.musicTracks : suggestedTracks;

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Return from billing banner */}
      {returnBanner && (
        <div
          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-sm font-medium ${
            returnBanner === 'paid'
              ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/25 dark:border-[#16A34A]/40 text-[#15803D] dark:text-[#4ADE80]'
              : 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#FFB27A] dark:border-[#8A3D19] text-[#B8420A] dark:text-[#FF8C4C]'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {returnBanner === 'paid'
              ? t('wizard.upgradeCompleteBanner')
              : t('wizard.upgradeNotCompletedBanner')}
          </span>
          {onDismissReturnBanner && (
            <button
              type="button"
              onClick={onDismissReturnBanner}
              className="text-xs font-semibold hover:underline"
            >
              {t('common.dismiss')}
            </button>
          )}
        </div>
      )}

      {/* Stepper Header */}
      <div className="space-y-2.5">
        <p className="sr-only" aria-live="polite">
          {t('wizard.stepAnnouncement', {
            current: step,
            total: stepLabels.length,
            label: stepLabels[step - 1] ?? '',
          })}
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <button
            type="button"
            onClick={step === 1 ? onCancel : () => setStep((s) => s - 1)}
            className="self-start inline-flex items-center gap-1.5 min-h-[44px] text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] shrink-0"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>{t('common.back')}</span>
          </button>

          <nav aria-label={t('wizard.stepperLabel')} className="w-full sm:w-auto sm:min-w-0">
            <div className="flex items-center justify-between gap-1 sm:gap-1.5 w-full">
              {stepLabels.map((lbl, idx) => {
                const n = idx + 1;
                const active = step === n;
                const done = step > n;
                const clickable = n < step;
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => clickable && setStep(n)}
                    disabled={n > step}
                    aria-current={active ? 'step' : undefined}
                    aria-label={`${n}. ${lbl}`}
                    className={`min-h-[44px] rounded-full text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors duration-200 ${
                      active
                        ? 'flex-1 sm:flex-initial min-w-0 px-2.5 sm:px-3 bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-[#B8420A] dark:text-[#FF8C4C]'
                        : done
                        ? 'min-w-[36px] sm:min-w-0 px-1.5 sm:px-2.5 text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#F5F2EE] dark:hover:bg-[#1F1B18] cursor-pointer'
                        : 'min-w-[36px] sm:min-w-0 px-1.5 sm:px-2.5 text-[#6B6560] dark:text-[#B0A8A2] opacity-75 cursor-default'
                    }`}
                  >
                    <span
                      key={active ? `badge-active-${n}-${step}` : done ? `badge-done-${n}` : `badge-idle-${n}`}
                      className={`w-6 h-6 rounded-full text-[11px] font-bold flex items-center justify-center shrink-0 leading-none transition-colors duration-200 ${
                        active
                          ? 'bg-[#FF6A1A] text-white wizard-step-pulse wizard-step-badge-pop'
                          : done
                          ? 'bg-[#16A34A]/15 dark:bg-[#16A34A]/25 text-[#15803D] dark:text-[#4ADE80]'
                          : 'bg-[#EAE7E3] dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2]'
                      }`}
                    >
                      {done ? (
                        <svg viewBox="0 0 16 16" fill="none" className="w-3.5 h-3.5" aria-hidden="true">
                          <path
                            d="M3.5 8.5L6.5 11.5L12.5 4.5"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="wizard-check-path"
                          />
                        </svg>
                      ) : (
                        n
                      )}
                    </span>
                    <span
                      className={`text-xs leading-none whitespace-nowrap ${
                        active ? 'inline font-semibold' : 'hidden sm:inline'
                      }`}
                    >
                      {lbl}
                    </span>
                  </button>
                );
              })}
            </div>
          </nav>
        </div>
        <div
          className="h-1.5 w-full rounded-full bg-[#EAE7E3] dark:bg-[#2D2724] overflow-hidden"
          aria-hidden="true"
        >
          <div
            className={`h-full w-full rounded-full bg-[#FF6A1A] origin-left transition-transform duration-300 ease-out ${
              ['scale-x-[0.2]', 'scale-x-[0.4]', 'scale-x-[0.6]', 'scale-x-[0.8]', 'scale-x-100'][
                Math.max(0, Math.min(4, step - 1))
              ]
            }`}
          />
        </div>
      </div>

      {errorMsgKey && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-sm font-medium flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{t(errorMsgKey)}</span>
        </div>
      )}

      {/* Step 1: Prompt-first Composer */}
      {step === 1 && (
        <PromptComposer
          value={topic}
          onChange={(nextVal) => {
            setTopic(nextVal);
            if (errorMsgKey) setErrorMsgKey(null);
          }}
          language={language}
          aspectRatio={aspectRatio}
          onAspectRatioChange={setAspectRatio}
          interestedNiches={interestedNiches}
          attachments={attachments}
          rightsConfirmed={rightsConfirmed}
          onRightsConfirmedChange={(checked) => {
            setRightsConfirmed(checked);
            if (checked) setAttachErrorText(null);
          }}
          trainingConsent={trainingConsent}
          onTrainingConsentChange={setTrainingConsent}
          attachErrorText={attachErrorText}
          onAttach={handleAttachFiles}
          onRemoveAttachment={handleRemoveAttachment}
          onRetryAttachment={handleRetryAttachment}
          onImageModeChange={handleImageModeChange}
          onSubmit={() => void handleSubmitPrompt()}
          submitting={classifyingNiche}
          externalErrorKey={null}
          saveStatusLabel={draftSaveStatusLabel}
          onClearPrompt={() => {
            setTopic('');
            if (userId) clearLocalPrompt(userId, 'reel', 'topic');
          }}
        />
      )}

      {/* Step 2: AI Niche Suggestion (Accept / Decline) + Catalog Cards */}
      {step === 2 && (() => {
        const matchedCatalogNiche = nicheMatch
          ? catalog.niches.find((n) => n.id === nicheMatch.niche_id) ?? null
          : null;
        const matchedCatalogSub =
          matchedCatalogNiche?.sub_niches?.find((sn) => sn.id === nicheMatch?.sub_niche_id) ??
          matchedCatalogNiche?.sub_niches?.[0] ??
          null;
        const suggestedParentNiche = nicheSuggestion?.parent_niche_id
          ? catalog.niches.find((n) => n.id === nicheSuggestion.parent_niche_id) ?? null
          : null;
        const activeCustomParentNiche = customNiche?.parent_niche_id
          ? catalog.niches.find((n) => n.id === customNiche.parent_niche_id) ?? null
          : null;

        const showPendingMatchCard = Boolean(
          matchedCatalogNiche && nicheMatch && nicheDecision === 'pending'
        );
        const showPendingCustomCard = Boolean(
          nicheSuggestion && !matchedCatalogNiche && nicheDecision === 'pending'
        );

        return (
          <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
            <div className="space-y-1.5">
              <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('wizard.nicheHeading')}
              </h1>
              {inferredNicheId && activeNiche && (
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('wizard.nicheTapToConfirm')}
                </p>
              )}
            </div>

            {/* Catalog match suggestion card */}
            {showPendingMatchCard && matchedCatalogNiche && nicheMatch && (
              <div className="p-4 sm:p-5 rounded-2xl border border-[#FFB27A] dark:border-[#8A3D19] bg-[#FFF8F4] dark:bg-[#241610] space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                    <Sparkles className="w-4 h-4 shrink-0" />
                    <span>{t('wizard.nicheAiMatch')}</span>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('wizard.nicheSuggestMatchConfidence', {
                      pct: Math.round(nicheMatch.confidence * 100),
                    })}
                  </span>
                </div>

                <div className="flex items-start gap-3">
                  <div className="w-12 rounded-lg overflow-hidden shrink-0 border border-[#FFB27A] dark:border-[#8A3D19]">
                    <StyleCoverPreview
                      coverUrl={matchedCatalogNiche.cover_thumb_url || matchedCatalogNiche.cover_asset_url}
                      placeholder={matchedCatalogNiche.cover_placeholder}
                      name={matchedCatalogNiche.name}
                      slug={matchedCatalogNiche.slug}
                      compact
                      fetchPriority="auto"
                    />
                  </div>
                  <div className="space-y-1 min-w-0">
                    <h2 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('wizard.nicheSuggestMatchTitle', { name: matchedCatalogNiche.name })}
                    </h2>
                    {matchedCatalogSub && (
                      <p className="text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]">
                        {matchedCatalogSub.name}
                      </p>
                    )}
                    <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                      {nicheMatch.rationale || matchedCatalogNiche.description}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <PrimaryButton
                    type="button"
                    onClick={handleAcceptSuggestedMatch}
                    className="min-h-[44px]"
                  >
                    <Check className="w-4 h-4" />
                    <span>{t('wizard.nicheSuggestMatchAccept')}</span>
                  </PrimaryButton>
                  <SecondaryButton
                    type="button"
                    onClick={handleDeclineSuggestedMatch}
                    className="min-h-[44px]"
                  >
                    <span>{t('wizard.nicheSuggestMatchDecline')}</span>
                  </SecondaryButton>
                </div>
              </div>
            )}

            {/* Outside-catalog new custom niche suggestion card */}
            {showPendingCustomCard && nicheSuggestion && (
              <div className="p-4 sm:p-5 rounded-2xl border border-[#FFB27A] dark:border-[#8A3D19] bg-[#FFF8F4] dark:bg-[#241610] space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                    <Sparkles className="w-4 h-4 shrink-0" />
                    <span>{t('wizard.nicheCustomBadge')}</span>
                  </div>
                  {suggestedParentNiche && (
                    <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('wizard.nicheClosestParentLabel', { name: suggestedParentNiche.name })}
                    </span>
                  )}
                </div>

                <div className="space-y-1">
                  <h2 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('wizard.nicheSuggestCustomTitle', { name: nicheSuggestion.name })}
                  </h2>
                  {nicheSuggestion.description && (
                    <p className="text-sm text-[#1C1917] dark:text-[#FAF8F6]">
                      {nicheSuggestion.description}
                    </p>
                  )}
                  {nicheSuggestion.rationale && (
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      {nicheSuggestion.rationale}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <PrimaryButton
                    type="button"
                    onClick={handleAcceptCustomSuggestion}
                    className="min-h-[44px]"
                  >
                    <Check className="w-4 h-4" />
                    <span>{t('wizard.nicheSuggestCustomAccept')}</span>
                  </PrimaryButton>
                  <SecondaryButton
                    type="button"
                    onClick={handleDeclineCustomSuggestion}
                    className="min-h-[44px]"
                  >
                    <span>{t('wizard.nicheSuggestCustomDecline')}</span>
                  </SecondaryButton>
                </div>
              </div>
            )}

            {/* Active accepted custom niche summary card */}
            {!activeNiche && customNiche && (
              <div className="p-4 rounded-xl border border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14] space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                      <Sparkles className="w-3 h-3" />
                      <span>{t('wizard.nicheCustomBadge')}</span>
                    </span>
                    <p className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                      {customNiche.name}
                    </p>
                    {customNiche.description && (
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                        {customNiche.description}
                      </p>
                    )}
                    {activeCustomParentNiche && (
                      <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('wizard.nicheClosestParentLabel', { name: activeCustomParentNiche.name })}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleDeclineCustomSuggestion}
                    className="min-h-[44px] px-2.5 text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:underline shrink-0"
                  >
                    {t('wizard.nicheCustomChange')}
                  </button>
                </div>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('wizard.nicheCustomActiveNote')}
                </p>
              </div>
            )}

            {(showPendingMatchCard || showPendingCustomCard) && (
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#6B6560] dark:text-[#B0A8A2]">
                {t('wizard.nicheBrowseOtherHeading')}
              </h2>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {catalog.niches.map((n, idx) => {
                const active = n.id === activeNiche?.id;
                const isAiMatch = n.id === inferredNicheId;
                return (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      setCustomNiche(null);
                      if (active) {
                        setStep(3);
                      } else {
                        applyNicheSelection(n);
                        setNicheDecision(isAiMatch ? 'accepted_match' : 'declined');
                      }
                    }}
                    className={`p-3.5 rounded-xl border text-left transition-all flex items-start gap-3 ${
                      active
                        ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                    }`}
                  >
                    <div className="w-12 rounded-lg overflow-hidden shrink-0 border border-[#EAE7E3] dark:border-[#2D2724]">
                      <StyleCoverPreview
                        coverUrl={n.cover_thumb_url || n.cover_asset_url}
                        placeholder={n.cover_placeholder}
                        name={n.name}
                        slug={n.slug}
                        compact
                        fetchPriority={idx < 4 ? 'auto' : 'low'}
                      />
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {n.name}
                        </p>
                        {isAiMatch && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FFE4D1] dark:bg-[#3D2114] text-[#B8420A] dark:text-[#FF8C4C] text-[10px] font-semibold shrink-0">
                            <Sparkles className="w-3 h-3" />
                            <span>{t('wizard.nicheAiMatch')}</span>
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{n.description}</p>
                    </div>
                  </button>
                );
              })}
            </div>

            {!hasSelectedNiche && !showPendingMatchCard && !showPendingCustomCard && (
              <p className="text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]">
                {t('wizard.nicheSelectPrompt')}
              </p>
            )}

            {activeNiche?.sub_niches && activeNiche.sub_niches.length > 0 && (
              <div className="space-y-2.5">
                <h2 className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('wizard.subNicheHeading')}
                </h2>
                <div className="flex flex-wrap gap-2">
                  {activeNiche.sub_niches.map((sn) => {
                    const active = sn.id === activeSubNiche?.id;
                    return (
                      <button
                        key={sn.id}
                        type="button"
                        onClick={() => {
                          setSubNicheId(sn.id);
                          if (sn.recipe) {
                            applyRecipeCharacterDefault(sn.recipe.character_required);
                            if (!captionTouched) {
                              setCaptionPreset(sn.recipe.caption_style);
                            }
                          }
                        }}
                        className={`min-h-[44px] px-4 py-2 rounded-xl border text-sm font-medium transition-colors ${
                          active
                            ? 'border-[#FF6A1A] bg-[#E5540A] text-white'
                            : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                        }`}
                      >
                        {sn.name}
                      </button>
                    );
                  })}
                </div>
                {activeSubNiche && (
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    {activeSubNiche.description}
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Step 3: Look & Character */}
      {step === 3 && (
        <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          <div className="space-y-1">
            <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('wizard.lookHeading')}
            </h1>
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('wizard.lookSubheading')}</p>
          </div>

          <div className="max-h-[440px] overflow-y-auto pr-1.5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {catalog.styles.map((st, idx) => {
              const active = st.id === selectedStyle?.id;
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
                      ? 'border-[#FF6A1A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                      : 'border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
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
                      <span
                        className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${diffBadgeStyle}`}
                      >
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

          <div className="pt-5 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('wizard.characterToggle')}
                </span>
                {recipe?.character_required && (
                  <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('wizard.characterRequiredNote')}
                  </span>
                )}
              </div>
              {effectiveLength > LONG_REEL_KEY_SCENES_THRESHOLD_S && (
                <p className="text-xs text-[#B8420A] dark:text-[#FF8C4C]">
                  {t('wizard.characterLongReelNote')}
                </p>
              )}
            </div>

            {/* 3-Mode Consistent Character Selector with Credit Cost Comparison */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {(
                [
                  {
                    mode: 'off' as const,
                    label: t('wizard.characterModeOff'),
                    desc: t('wizard.characterModeOffDesc'),
                    credits: modeVisualQuotes.off.images,
                    subNote: null as string | null,
                  },
                  {
                    mode: 'key_scenes' as const,
                    label: t('wizard.characterModeKeyScenes'),
                    desc: t('wizard.characterModeKeyScenesDesc', {
                      pct: Math.round(keyScenesShare * 100),
                    }),
                    credits: modeVisualQuotes.key_scenes.images,
                    subNote:
                      modeVisualQuotes.every_scene.images > modeVisualQuotes.key_scenes.images
                        ? t('wizard.characterModeSavingsNote', {
                            saved:
                              modeVisualQuotes.every_scene.images -
                              modeVisualQuotes.key_scenes.images,
                          })
                        : null,
                  },
                  {
                    mode: 'every_scene' as const,
                    label: t('wizard.characterModeEveryScene'),
                    desc: t('wizard.characterModeEverySceneDesc', {
                      count: getSceneCountForLength(effectiveLength, visualDensity),
                    }),
                    credits: modeVisualQuotes.every_scene.images,
                    subNote: null as string | null,
                  },
                ]
              ).map((opt) => {
                const active = characterMode === opt.mode;
                const diffFromOff = opt.credits - modeVisualQuotes.off.images;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    onClick={() => handleSelectCharacterMode(opt.mode)}
                    className={`p-3 rounded-xl border text-left transition-all flex flex-col justify-between gap-2 ${
                      active
                        ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] ring-1 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                    }`}
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {opt.label}
                        </span>
                        <span className="font-mono text-xs font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                          {diffFromOff > 0 ? `+${diffFromOff}` : `${opt.credits}`} cr
                        </span>
                      </div>
                      <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] leading-snug">
                        {opt.desc}
                      </p>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('wizard.characterModeCostNote', { credits: opt.credits })}
                      </span>
                      {opt.subNote && (
                        <span className="font-semibold text-[#15803D] dark:text-[#4ADE80]">
                          {opt.subNote}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {characterMode !== 'off' && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('wizard.characterSelect')}
                    </span>
                    <span className="ml-2 font-mono text-[11px] tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('wizard.characterSelectMaxHint', { count: characterIds.length })}
                    </span>
                  </div>
                  <SecondaryButton onClick={openNewCharacterModal}>
                    <UserPlus className="w-4 h-4" />
                    <span>{t('wizard.characterCreate')}</span>
                  </SecondaryButton>
                </div>

                {charLimitHint && (
                  <div className="p-2.5 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs text-[#B8420A] dark:text-[#FF8C4C] font-medium">
                    {t('wizard.characterMaxReached')}
                  </div>
                )}

                {charNoticeKey && (
                  <div className="p-3 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#16A34A] dark:text-[#4ADE80] text-xs font-medium flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      {t(charNoticeKey)}
                    </span>
                    <button
                      type="button"
                      onClick={() => setCharNoticeKey(null)}
                      className="font-semibold hover:underline"
                    >
                      {t('common.close')}
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {catalog.characters.map((ch, idx) => {
                    const selectedIdx = characterIds.indexOf(ch.id);
                    const active = selectedIdx !== -1;
                    return (
                      <div
                        key={ch.id}
                        className={`relative rounded-xl overflow-hidden border flex flex-col justify-between bg-white dark:bg-[#1F1B18] ${
                          active
                            ? 'border-[#FF6A1A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                            : 'border-[#EAE7E3] dark:border-[#2D2724]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => handleToggleCharacterSelection(ch.id)}
                          className="text-left flex-1"
                        >
                          <div className="relative aspect-[3/4] bg-[#FAFAF9] dark:bg-[#241F1C]">
                            <img
                              src={ch.master_asset_url}
                              alt={ch.name}
                              width={480}
                              height={640}
                              loading="lazy"
                              decoding="async"
                              fetchPriority={idx < 4 ? 'auto' : 'low'}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                            {active && (
                              <span className="absolute top-2 right-2 w-6 h-6 rounded-full bg-[#E5540A] text-white font-mono text-xs font-bold flex items-center justify-center shadow-xs">
                                {selectedIdx + 1}
                              </span>
                            )}
                          </div>
                          <div className="p-2 bg-white dark:bg-[#1F1B18]">
                            <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                              {ch.name}
                            </p>
                            <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] truncate">
                              {ch.mood}
                            </p>
                          </div>
                        </button>
                        {!ch.is_preset && (
                          <div className="px-2 pb-2 flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEditCharacterModal(ch)}
                              className="flex-1 min-h-[30px] rounded-lg bg-[#FAFAF9] dark:bg-[#241F1C] border border-[#EAE7E3] dark:border-[#2D2724] text-[11px] font-semibold text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] inline-flex items-center justify-center gap-1"
                            >
                              <Pencil className="w-3 h-3 text-[#E5540A]" />
                              <span>{t('library.editCharacter')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteCharacter(ch.id)}
                              className="min-h-[30px] min-w-[30px] rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15 inline-flex items-center justify-center"
                              aria-label={t('common.delete')}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Talking Character (Lip Sync) Paid Add-On */}
                <div className="mt-4 p-4 rounded-2xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('wizard.lipsyncHeading')}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[#B8420A] dark:text-[#FF8C4C] text-[11px] font-semibold">
                          {t('wizard.lipsyncBadge')}
                        </span>
                      </div>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                        {t('wizard.lipsyncDesc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={talkingCharacterEnabled}
                      aria-label={t('wizard.lipsyncToggle')}
                      onClick={() => {
                        setTalkingCharacterEnabled((prev) => !prev);
                        if (errorMsgKey === 'wizard.lipsyncConsentRequired') {
                          setErrorMsgKey(null);
                        }
                      }}
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
                        talkingCharacterEnabled ? 'bg-[#E5540A]' : 'bg-[#D6D3D1] dark:bg-[#2D2724]'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                          talkingCharacterEnabled ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>

                  {talkingCharacterEnabled && (
                    <div className="space-y-3 pt-1">
                      {isNoVoice && (
                        <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200">
                          {t('wizard.noVoiceLipsyncNote')}
                        </div>
                      )}
                      {catalog.lipsync && !catalog.lipsync.configured && (
                        <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200">
                          {t('wizard.lipsyncNotConfiguredNote')}
                        </div>
                      )}

                      <div className="space-y-2">
                        <span className="block text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('wizard.lipsyncModelLabel')}
                        </span>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {lipSyncCatalogModels.map((model) => {
                            const selected = lipsyncModel === model.id;
                            const ratePerSec =
                              typeof model.credits_per_sec === 'number'
                                ? model.credits_per_sec
                                : getLipSyncCreditsPerSec(model.id, catalog.prices);
                            const approxSceneSec = Math.min(lipSyncMaxClipSec, 8);
                            const estClipCr = Math.round(ratePerSec * approxSceneSec);
                            return (
                              <button
                                key={model.id}
                                type="button"
                                onClick={() => setLipsyncModel(model.id)}
                                className={`p-3 rounded-xl border text-left transition-all flex flex-col justify-between gap-2 ${
                                  selected
                                    ? 'border-[#FF6A1A] bg-white dark:bg-[#171412] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                                    : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                                }`}
                              >
                                <div className="space-y-1">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                                      {model.name}
                                    </span>
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
                                        model.recommended
                                          ? 'bg-[#E5540A] text-white'
                                          : 'bg-[#F5F2EC] dark:bg-[#241F1C] text-[#6B6560] dark:text-[#B0A8A2]'
                                      }`}
                                    >
                                      {model.badge}
                                    </span>
                                  </div>
                                  <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] leading-snug">
                                    {model.summary}
                                  </p>
                                </div>
                                <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#F5F2EC] dark:border-[#2D2724] text-[11px]">
                                  <span className="font-mono font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                                    {t('wizard.lipsyncRatePerSec', { credits: ratePerSec })}
                                  </span>
                                  <span className="font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                                    {t('wizard.lipsyncEstClipNote', {
                                      credits: estClipCr,
                                      sec: approxSceneSec,
                                    })}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] space-y-1">
                        <p>{t('wizard.lipsyncCapNote', { cap: lipSyncMaxClipSec })}</p>
                        <p>{t('wizard.lipsyncFallbackNotice')}</p>
                      </div>

                      <label
                        className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition-colors ${
                          lipsyncConsentConfirmed
                            ? 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724]'
                            : 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#FFB27A] dark:border-[#8A3D19]'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={lipsyncConsentConfirmed}
                          onChange={(e) => {
                            setLipsyncConsentConfirmed(e.target.checked);
                            if (e.target.checked && errorMsgKey === 'wizard.lipsyncConsentRequired') {
                              setErrorMsgKey(null);
                            }
                          }}
                          className="mt-0.5 w-4 h-4 accent-[#E5540A] shrink-0"
                        />
                        <div className="space-y-1 text-xs">
                          <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6] leading-snug block">
                            {t('wizard.lipsyncConsentLabel')}
                          </span>
                          <span className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] block">
                            {t('wizard.lipsyncSafetyNote')}
                          </span>
                        </div>
                      </label>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Step 4: Sound & Captions */}
      {step === 4 && (
        <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
            {t('wizard.soundHeading')}
          </h1>

          {/* Narration source toggle (AI voice vs My own narration vs No voice) */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="block text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('wizard.narrationModeLabel')}
              </label>
              <SegmentedControl<NarrationSource>
                value={narrationSource}
                onChange={(next) => {
                  setNarrationSource(next);
                  setCustomVoiceError(null);
                  if (!captionsTouched) {
                    setCaptionsEnabled(next !== 'none');
                  }
                }}
                options={[
                  { value: 'ai', label: t('wizard.narrationModeAi') },
                  { value: 'custom', label: t('wizard.narrationModeCustom') },
                  { value: 'none', label: t('wizard.narrationModeNone') },
                ]}
              />
            </div>

            {narrationSource === 'ai' ? (
              <VoicePicker
                voices={catalog.voices}
                languages={catalog.languages}
                addons={catalog.addons}
                language={language}
                onLanguageChange={(nextLang) => {
                  setLanguage(nextLang);
                  const fallbackVoice = pickDefaultVoiceId(
                    catalog.voices,
                    nextLang,
                    onlyFreeCredits
                  );
                  if (fallbackVoice) setVoiceId(fallbackVoice);
                  if (!captionFontTouched) {
                    const langFont = catalog.languages.find((l) => l.code === nextLang)?.caption_font;
                    setCaptionFont(normalizeCaptionFont(langFont ?? DEFAULT_CAPTION_FONT));
                  }
                }}
                voiceId={selectedVoice?.id ?? voiceId}
                onSelectStandardVoice={(nextVoiceId) => setVoiceId(nextVoiceId)}
                voiceProvider={effectiveVoiceProvider}
                onSelectVoiceProvider={(nextProvider) => setVoiceProvider(nextProvider)}
                premiumVoiceId={selectedPremiumVoice?.id ?? premiumVoiceId}
                onSelectPremiumVoice={(pv) => setPremiumVoiceId(pv.id)}
                onlyFreeCredits={onlyFreeCredits}
                onLockedStandardVoice={(lockedId) =>
                  setUpgradeModal({
                    reason: 'premium_voice',
                    pendingVoiceId: lockedId,
                  })
                }
                onLockedPremiumVoice={(pv) =>
                  setUpgradeModal({
                    reason: 'premium_voice',
                    pendingVoiceProvider: 'eleven_v3',
                    pendingPremiumVoiceId: pv.id,
                  })
                }
                voiceSpeed={voiceSpeed}
                onVoiceSpeedChange={setVoiceSpeed}
                showSpeedSlider
                sliderId="wizard-voice-speed"
                stopSignal={`${step}:${narrationSource}`}
              />
            ) : narrationSource === 'none' ? (
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-start gap-3">
                <div className="w-9 h-9 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] flex items-center justify-center shrink-0">
                  <VolumeX className="w-4 h-4 text-[#E5540A]" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('wizard.noVoiceHeading')}
                  </p>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                    {t('wizard.noVoiceDesc')}
                  </p>
                </div>
              </div>
            ) : (
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3.5">
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('wizard.customVoiceHeading')}
                  </p>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                    {t('wizard.customVoiceSubheading')}
                  </p>
                </div>

                <div className="space-y-2">
                  <label className="flex items-start gap-2.5 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={customVoiceRightsChecked}
                      onChange={(e) => {
                        setCustomVoiceRightsChecked(e.target.checked);
                        if (e.target.checked) setCustomVoiceError(null);
                      }}
                      className="mt-0.5 accent-[#E5540A]"
                    />
                    <span>{t('wizard.customVoiceRightsCheckbox')}</span>
                  </label>

                  <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]/80">
                    <input
                      type="checkbox"
                      checked={trainingConsent}
                      onChange={(e) => setTrainingConsent(e.target.checked)}
                      className="mt-0.5 accent-[#E5540A]"
                    />
                    <span className="leading-snug">{t('uploads.trainingConsentLabel')}</span>
                  </label>
                </div>

                <input
                  ref={customVoiceInputRef}
                  type="file"
                  accept={CUSTOM_NARRATION_CONFIG.acceptAttribute}
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleCustomVoiceFile(file);
                  }}
                />

                {customVoiceUploading ? (
                  <div className="p-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2">
                    <div className="flex items-center justify-between text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                      <span className="truncate">{customVoiceFilename}</span>
                      <span className="font-mono tabular-nums">{customVoiceProgress}%</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-[#EAE7E3] dark:bg-[#2D2724] overflow-hidden">
                      <div
                        className="h-full bg-[#E5540A] transition-all duration-200"
                        style={{ width: `${customVoiceProgress}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                      <span>{t('wizard.customVoiceUploading', { pct: customVoiceProgress })}</span>
                      <button
                        type="button"
                        onClick={() => customVoiceXhrRef.current?.abort()}
                        className="text-[#DC2626] dark:text-[#F87171] font-semibold hover:underline"
                      >
                        {t('uploads.cancelUpload')}
                      </button>
                    </div>
                  </div>
                ) : narrationIngest && (narrationIngest.status === 'pending' || narrationIngest.status === 'processing') ? (
                  <div className="p-3.5 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center gap-3 text-xs text-[#1C1917] dark:text-[#FAF8F6]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#E5540A] shrink-0" />
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{customVoiceFilename || t('wizard.narrationModeCustom')}</p>
                      <p className="text-[#6B6560] dark:text-[#B0A8A2]">{t('wizard.customVoiceProcessing')}</p>
                    </div>
                  </div>
                ) : narrationIngest?.status === 'ready' ? (
                  <div className="p-3.5 rounded-xl bg-white dark:bg-[#171412] border border-[#16A34A]/35 dark:border-[#16A34A]/45 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <CheckCircle2 className="w-4 h-4 text-[#16A34A] dark:text-[#4ADE80] shrink-0" />
                        <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {customVoiceFilename ||
                            t('wizard.customVoiceReady', {
                              duration: formatDurationClock(narrationIngest.duration_ms),
                            })}
                        </span>
                      </div>
                      <span className="px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] font-mono text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums">
                        {formatDurationClock(narrationIngest.duration_ms)}
                      </span>
                    </div>
                    {narrationIngest.audio_url && (
                      <audio controls src={narrationIngest.audio_url} className="w-full h-9" />
                    )}
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] truncate flex-1">
                        {narrationTranscript || narrationIngest.transcript}
                      </p>
                      <SecondaryButton
                        type="button"
                        onClick={() => customVoiceInputRef.current?.click()}
                        className="min-h-[36px] py-1.5 text-xs shrink-0"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>{t('wizard.customVoiceReplace')}</span>
                      </SecondaryButton>
                    </div>
                  </div>
                ) : (
                  <SecondaryButton
                    type="button"
                    disabled={!customVoiceRightsChecked}
                    onClick={() => customVoiceInputRef.current?.click()}
                    className="w-full justify-center"
                  >
                    <Upload className="w-4 h-4 text-[#E5540A]" />
                    <span>{t('wizard.customVoiceSelect')}</span>
                  </SecondaryButton>
                )}

                {customVoiceError && (
                  <div
                    role="alert"
                    className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-center justify-between gap-2 text-xs text-[#DC2626] dark:text-[#F87171]"
                  >
                    <span className="min-w-0">{customVoiceError}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setCustomVoiceError(null);
                        customVoiceInputRef.current?.click();
                      }}
                      className="font-semibold underline shrink-0"
                    >
                      {t('common.retry')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {sfxAvailable && !isCustomNarration && (
            <div className="pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724]">
              <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <Volume2 className="w-4 h-4 text-[#E5540A] shrink-0" aria-hidden="true" />
                      <span className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {t('wizard.sfxHeading')}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[10px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                        {t('wizard.sfxBadge')}
                      </span>
                    </div>
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                      {t('wizard.sfxDesc')}
                    </p>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={effectiveSfxEnabled}
                    aria-label={t('wizard.sfxToggle')}
                    onClick={() => {
                      if (onlyFreeCredits) {
                        setUpgradeModal({
                          reason: 'sfx_addon',
                          pendingSfxEnabled: true,
                        });
                        return;
                      }
                      setSfxEnabled((prev) => !prev);
                    }}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
                      effectiveSfxEnabled
                        ? 'bg-[#E5540A] border-[#E5540A]'
                        : 'bg-[#EAE7E3] dark:bg-[#2D2724] border-[#D6D3CE] dark:border-[#443C38]'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                        effectiveSfxEnabled ? 'translate-x-5.5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>

                {onlyFreeCredits ? (
                  <p className="text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                    {t('wizard.sfxLockedFree')}
                  </p>
                ) : effectiveSfxEnabled ? (
                  <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('wizard.sfxQuoteLine', {
                      credits: quote.sfx ?? 0,
                      sec: quote.sfx_seconds ?? 0,
                    })}{' '}
                    · {t('wizard.sfxPreviewNote')}
                  </p>
                ) : null}
              </div>
            </div>
          )}

          {/* Music */}
          <div className="pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('wizard.suggestedTracks')}
              </span>
              {catalog.musicTracks.length > 3 && (
                <button
                  type="button"
                  onClick={() => setShowAllMusic((s) => !s)}
                  className="text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:underline min-h-[36px]"
                >
                  {t('wizard.browseLibrary')}
                </button>
              )}
            </div>

            <div className="space-y-2">
              {/* Explicit No Music option */}
              <button
                type="button"
                onClick={() => setMusicId(null)}
                className={`w-full p-3 rounded-xl border text-left text-sm font-semibold transition-colors ${
                  musicId === null
                    ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                    : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                }`}
              >
                {t('wizard.musicNone')}
              </button>

              {catalog.musicTracks.length === 0 ? (
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
                  {t('wizard.musicLibraryEmpty')}
                </p>
              ) : (
                displayedTracks.map((track) => {
                  const active = track.id === musicId;
                  return (
                    <div
                      key={track.id}
                      className={`p-3 rounded-xl border flex items-center justify-between gap-3 ${
                        active
                          ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setMusicId(track.id)}
                        className="flex-1 text-left min-w-0"
                      >
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {track.title}
                        </p>
                        <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                          {track.bpm} BPM · {track.duration_s}s · {track.mood_tags.join(', ')}
                        </p>
                      </button>
                      <audio controls src={track.audio_url} className="h-8 max-w-[160px]" />
                    </div>
                  );
                })
              )}
            </div>

            {/* Direct-to-Supabase audio uploader */}
            <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
              <div className="space-y-2">
                <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={musicRightsChecked}
                    onChange={(e) => setMusicRightsChecked(e.target.checked)}
                    className="mt-0.5 accent-[#E5540A]"
                  />
                  <span>{t('wizard.rightsCheckbox')}</span>
                </label>

                <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]/80">
                  <input
                    type="checkbox"
                    checked={trainingConsent}
                    onChange={(e) => setTrainingConsent(e.target.checked)}
                    className="mt-0.5 accent-[#E5540A]"
                  />
                  <span className="leading-snug">{t('uploads.trainingConsentLabel')}</span>
                </label>
              </div>
              <MediaUploader
                kind="audio"
                compact
                rightsConfirmed={musicRightsChecked}
                trainingConsent={trainingConsent}
                label={t('wizard.uploadMusic')}
                onUploaded={({ musicTrack }) => {
                  if (musicTrack) {
                    onMusicUploaded(musicTrack);
                    setMusicId(musicTrack.id);
                  }
                }}
              />
            </div>
          </div>

          {/* Captions on/off switch + 5 live preview presets */}
          <div className="pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5 min-w-0">
                <label
                  htmlFor="wizard-captions-toggle"
                  className="block text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                >
                  {t('wizard.captionsToggleLabel')}
                </label>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {isNoVoice && !captionsEnabled
                    ? t('wizard.captionsOffNote')
                    : t('wizard.captionsToggleDesc')}
                </p>
              </div>
              <button
                id="wizard-captions-toggle"
                type="button"
                role="switch"
                aria-checked={captionsEnabled}
                aria-label={t('wizard.captionsToggleLabel')}
                onClick={() => {
                  setCaptionsTouched(true);
                  setCaptionsEnabled((prev) => !prev);
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
                  captionsEnabled
                    ? 'bg-[#E5540A] border-[#E5540A]'
                    : 'bg-[#EAE7E3] dark:bg-[#2D2724] border-[#D6D3CE] dark:border-[#443C38]'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                    captionsEnabled ? 'translate-x-5.5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            {captionsEnabled && (
              <div className="space-y-6">
                <CaptionStylePicker
                  value={captionPreset}
                  onChange={(next) => {
                    setCaptionTouched(true);
                    setCaptionPreset(next);
                  }}
                  language={language}
                  captionFont={captionFont}
                  sampleImageUrl={
                    selectedStyle?.cover_thumb_url || selectedStyle?.cover_asset_url || null
                  }
                  label={t('wizard.captionStyleLabel')}
                  idPrefix="wizard-caption"
                />
                <CaptionFontPicker
                  value={captionFont}
                  onChange={(nextFont) => {
                    setCaptionFontTouched(true);
                    setCaptionFont(nextFont);
                  }}
                  language={language}
                  label={t('wizard.captionFontLabel')}
                  idPrefix="wizard-caption-font"
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Step 5: Format, Duration, Density & Review */}
      {step === 5 && (
        <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
            {t('wizard.reviewHeading')}
          </h1>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="review-topic-input"
                className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
              >
                {isCustomNarration ? t('wizard.reviewIdeaOptionalLabel') : t('wizard.reviewIdeaLabel')}
              </label>
              {topic.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setTopic('');
                    if (userId) clearLocalPrompt(userId, 'reel', 'topic');
                  }}
                  className="text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
                >
                  {t('prompt.clearPrompt')}
                </button>
              )}
            </div>
            <textarea
              id="review-topic-input"
              rows={isCustomNarration ? 2 : 3}
              value={topic}
              onFocus={(e) => {
                if (e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
                  placeCaretAtEnd(e.currentTarget);
                }
              }}
              onChange={(e) => {
                setTopic(e.target.value);
                if (errorMsgKey) setErrorMsgKey(null);
              }}
              placeholder={t('wizard.topicPlaceholder')}
              className="w-full p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-sm text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/50 focus:bg-white dark:focus:bg-[#171412] focus:outline-none focus:border-[#E5540A] focus:ring-2 focus:ring-[#FFE4D1] dark:focus:ring-[#5C2B14]"
            />
          </div>

          {isCustomNarration && (
            <div className="space-y-2 p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="custom-narration-transcript"
                  className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                >
                  {t('wizard.customTranscriptLabel')}
                </label>
                <div className="flex items-center gap-3">
                  {narrationTranscript.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        transcriptTouchedRef.current = true;
                        setNarrationTranscript('');
                        if (userId) clearLocalPrompt(userId, 'reel', 'transcript');
                      }}
                      className="text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
                    >
                      {t('prompt.clearPrompt')}
                    </button>
                  )}
                  <span className="font-mono text-xs tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('wizard.customTranscriptWords', {
                      count: narrationTranscript.trim()
                        ? narrationTranscript.trim().split(/\s+/).length
                        : 0,
                    })}
                  </span>
                </div>
              </div>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {t('wizard.customTranscriptHint')}
              </p>
              <textarea
                id="custom-narration-transcript"
                rows={6}
                value={narrationTranscript}
                onFocus={(e) => {
                  if (e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
                    placeCaretAtEnd(e.currentTarget);
                  }
                }}
                onChange={(e) => {
                  transcriptTouchedRef.current = true;
                  setNarrationTranscript(e.target.value);
                  if (errorMsgKey) setErrorMsgKey(null);
                }}
                placeholder={t('wizard.customTranscriptPlaceholder')}
                className="w-full p-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-sm leading-relaxed text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/50 focus:outline-none focus:border-[#E5540A] focus:ring-2 focus:ring-[#FFE4D1] dark:focus:ring-[#5C2B14]"
              />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <TextInput
              id="project-title"
              label={t('wizard.titleLabel')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={(topic || narrationTranscript).slice(0, 40)}
            />

            <LanguagePicker
              id="review-reel-lang"
              label={t('wizard.languageLabel')}
              languages={catalog.languages}
              value={language}
              onChange={(nextLang) => {
                setLanguage(nextLang);
                const nextVoice = pickDefaultVoiceId(catalog.voices, nextLang, onlyFreeCredits);
                if (nextVoice) setVoiceId(nextVoice);
                if (!captionFontTouched) {
                  const langFont = catalog.languages.find((l) => l.code === nextLang)?.caption_font;
                  setCaptionFont(normalizeCaptionFont(langFont ?? DEFAULT_CAPTION_FONT));
                }
                if (
                  effectiveVoiceProvider === 'eleven_v3' &&
                  selectedPremiumVoice &&
                  selectedPremiumVoice.language_code !== nextLang
                ) {
                  const matchingPremium = enabledPremiumVoices.find(
                    (pv) => pv.language_code === nextLang
                  );
                  if (matchingPremium) {
                    setPremiumVoiceId(matchingPremium.id);
                  } else {
                    setVoiceProvider('gemini');
                    setPremiumVoiceId(null);
                  }
                }
              }}
              variant="field"
              closeSignal={step}
            />
          </div>

          {/* Video Format / Aspect Ratio Review & Switcher */}
          <div className="space-y-2">
            <span className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
              {t('wizard.reviewAspectLabel')}
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {(
                [
                  {
                    ratio: '9:16' as AspectRatio,
                    label: t('wizard.aspectVerticalFull'),
                    Icon: RectangleVertical,
                  },
                  {
                    ratio: '16:9' as AspectRatio,
                    label: t('wizard.aspectHorizontalFull'),
                    Icon: RectangleHorizontal,
                  },
                ]
              ).map(({ ratio, label, Icon }) => {
                const active = aspectRatio === ratio;
                return (
                  <button
                    key={ratio}
                    type="button"
                    onClick={() => setAspectRatio(ratio)}
                    aria-pressed={active}
                    className={`min-h-[44px] px-3.5 py-2.5 rounded-xl border flex items-center justify-between gap-2 text-sm font-semibold transition-colors ${
                      active
                        ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] ring-1 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2">
                      <Icon className="w-4 h-4 text-[#E5540A]" />
                      <span>{label}</span>
                    </span>
                    {active && <Check className="w-4 h-4 text-[#E5540A] shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Duration: Locked to Uploaded Recording in Custom Mode, Continuous Slider in AI Mode */}
          {isCustomNarration ? (
            <div className="space-y-2 p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  <Lock className="w-4 h-4 text-[#E5540A]" />
                  <span>{t('wizard.customVoiceDurationLabel')}</span>
                </span>
                <span className="font-mono text-xs font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                  {formatDurationClock(narrationIngest?.duration_ms ?? effectiveLength * 1000)} ·{' '}
                  {getSceneCountForDuration(effectiveLength, visualDensity)} scenes
                </span>
              </div>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                {t('wizard.customVoiceLockedDurationNote', {
                  duration: formatDurationClock(narrationIngest?.duration_ms ?? effectiveLength * 1000),
                })}
              </p>
              {onlyFreeCredits && effectiveLength > 30 && (
                <p className="text-xs text-[#B8420A] dark:text-[#FF8C4C]">{t('wizard.freeLimitNote')}</p>
              )}
            </div>
          ) : (
            <div className="space-y-3 p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('wizard.lengthLabel', {
                    min: formatDurationReadable(MIN_DURATION_SECONDS),
                    max: formatDurationReadable(maxDurationSeconds),
                  })}
                </span>
                <span className="font-mono text-xs tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('wizard.durationSummary', {
                    readable: formatDurationReadable(effectiveLength),
                    scenes: getSceneCountForDuration(effectiveLength, visualDensity),
                  })}
                </span>
              </div>

              {/* Quick Presets */}
              <div className="flex flex-wrap items-center gap-2">
                {[15, 30, 45, 60, 120, 180].map((presetSecRaw) => {
                  const clampedPreset = clampDurationSeconds(presetSecRaw, maxDurationMinutes);
                  const presetSec = clampedPreset.durationSeconds;
                  const lockedForFree = onlyFreeCredits && presetSec > 30;
                  const active =
                    (!onlyFreeCredits || presetSec <= 30) && effectiveLength === presetSec;
                  const label = formatDurationReadable(presetSec);
                  return (
                    <button
                      key={presetSecRaw}
                      type="button"
                      onClick={() => {
                        if (lockedForFree) {
                          setUpgradeModal({
                            reason: 'length_tier',
                            pendingLengthTier: presetSec,
                          });
                          return;
                        }
                        setDurationClampedNotice(clampedPreset.clamped);
                        setDurationValidationMsg(null);
                        setLengthTier(presetSec);
                        setDurationTextInput(formatDurationReadable(presetSec));
                      }}
                      className={`min-h-[36px] px-3 rounded-lg border text-xs font-semibold transition-colors ${
                        active
                          ? 'border-[#FF6A1A] bg-[#E5540A] text-white'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                      }`}
                    >
                      {lockedForFree ? `${label} ★` : label}
                    </button>
                  );
                })}
              </div>

              {/* Stepped Slider (5s under 2m, 30s above) + Seconds/Clock Text Input */}
              <div className="flex flex-col sm:flex-row sm:items-center gap-4 pt-1">
                <div className="flex-1 space-y-1.5">
                  <FancySlider
                    id="wizard-duration-slider"
                    ariaLabel={t('wizard.lengthLabel', {
                      min: formatDurationReadable(MIN_DURATION_SECONDS),
                      max: formatDurationReadable(maxDurationSeconds),
                    })}
                    min={0}
                    max={Math.max(0, durationSliderStops.length - 1)}
                    step={1}
                    value={durationSliderIndex}
                    formatValue={(idx) =>
                      formatDurationReadable(
                        sliderIndexToDurationSeconds(idx, maxDurationMinutes),
                      )
                    }
                    onChange={(idx) => {
                      const targetSec = sliderIndexToDurationSeconds(idx, maxDurationMinutes);
                      if (onlyFreeCredits && targetSec > 30) {
                        setUpgradeModal({
                          reason: 'length_tier',
                          pendingLengthTier: targetSec,
                        });
                        return;
                      }
                      const clamped = clampDurationSeconds(targetSec, maxDurationMinutes);
                      setDurationClampedNotice(clamped.clamped);
                      setDurationValidationMsg(null);
                      setLengthTier(clamped.durationSeconds);
                      setDurationTextInput(formatDurationReadable(clamped.durationSeconds));
                    }}
                  />
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                    <span>{formatDurationReadable(MIN_DURATION_SECONDS)}</span>
                    <span className="text-[#B8420A] dark:text-[#FF8C4C] font-semibold">
                      {t('wizard.durationScaleMaxCap', {
                        max: formatDurationReadable(maxDurationSeconds),
                      })}
                    </span>
                    <span>{formatDurationReadable(MAX_DURATION_SECONDS)}</span>
                  </div>
                </div>

                <div className="flex flex-col gap-1 shrink-0">
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="wizard-duration-input"
                      className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2]"
                    >
                      {t('wizard.durationSecondsLabel')}
                    </label>
                    <input
                      id="wizard-duration-input"
                      type="text"
                      inputMode="text"
                      placeholder={t('wizard.durationInputPlaceholder')}
                      value={durationTextInput}
                      onChange={(e) => {
                        const rawStr = e.target.value;
                        setDurationTextInput(rawStr);
                        if (!rawStr.trim()) {
                          setDurationValidationMsg(null);
                          setDurationClampedNotice(false);
                          return;
                        }
                        const parsedSec = parseDurationInput(rawStr);
                        if (parsedSec === null) {
                          setDurationValidationMsg(null);
                          setDurationClampedNotice(false);
                          return;
                        }
                        if (onlyFreeCredits && parsedSec > 30) {
                          setDurationValidationMsg(null);
                          setUpgradeModal({
                            reason: 'length_tier',
                            pendingLengthTier: clampDurationSeconds(parsedSec, maxDurationMinutes).durationSeconds,
                          });
                          return;
                        }
                        if (parsedSec < MIN_DURATION_SECONDS) {
                          setDurationClampedNotice(false);
                          setDurationValidationMsg(
                            t('wizard.durationBelowMin', {
                              min: formatDurationReadable(MIN_DURATION_SECONDS),
                            }),
                          );
                          return;
                        }
                        if (parsedSec > maxDurationSeconds) {
                          setDurationValidationMsg(
                            t('wizard.durationAboveMax', {
                              max: formatDurationReadable(maxDurationSeconds),
                            }),
                          );
                          setDurationClampedNotice(true);
                          setLengthTier(maxDurationSeconds);
                          return;
                        }
                        setDurationValidationMsg(null);
                        setDurationClampedNotice(false);
                        setLengthTier(parsedSec);
                      }}
                      onBlur={() => {
                        const parsedSec = parseDurationInput(durationTextInput);
                        if (parsedSec === null) {
                          if (durationTextInput.trim()) {
                            setDurationValidationMsg(t('wizard.durationInvalidFormat'));
                          } else {
                            setDurationValidationMsg(null);
                          }
                          setDurationTextInput(formatDurationReadable(effectiveLength));
                          return;
                        }
                        if (onlyFreeCredits && parsedSec > 30) {
                          setDurationTextInput(formatDurationReadable(effectiveLength));
                          setDurationValidationMsg(null);
                          setUpgradeModal({
                            reason: 'length_tier',
                            pendingLengthTier: clampDurationSeconds(parsedSec, maxDurationMinutes).durationSeconds,
                          });
                          return;
                        }
                        if (parsedSec < MIN_DURATION_SECONDS) {
                          const clampedMin = MIN_DURATION_SECONDS;
                          setLengthTier(clampedMin);
                          setDurationTextInput(formatDurationReadable(clampedMin));
                          setDurationClampedNotice(false);
                          setDurationValidationMsg(
                            t('wizard.durationClampedMin', {
                              min: formatDurationReadable(clampedMin),
                            }),
                          );
                          return;
                        }
                        const clamped = clampDurationSeconds(parsedSec, maxDurationMinutes);
                        setLengthTier(clamped.durationSeconds);
                        setDurationTextInput(formatDurationReadable(clamped.durationSeconds));
                        setDurationValidationMsg(null);
                        setDurationClampedNotice(clamped.clamped);
                      }}
                      className="w-28 min-h-[40px] px-2.5 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] font-mono text-sm tabular-nums text-center text-[#1C1917] dark:text-[#FAF8F6] focus:outline-none focus:border-[#E5540A]"
                    />
                  </div>
                  <span className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('wizard.durationInputHint')}
                  </span>
                </div>
              </div>

              {durationValidationMsg && (
                <div
                  role="alert"
                  className="p-2.5 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]"
                >
                  {durationValidationMsg}
                </div>
              )}

              {!durationValidationMsg && (durationClampedNotice || serverQuote?.clamped) && (
                <div
                  role="status"
                  className="p-2.5 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]"
                >
                  {t('wizard.durationClamped', {
                    max: formatDurationReadable(
                      maxDurationMinutesToSeconds(
                        serverQuote?.maxDurationMinutes ?? maxDurationMinutes,
                      ),
                    ),
                  })}
                </div>
              )}

              {onlyFreeCredits && (
                <p className="text-xs text-[#B8420A] dark:text-[#FF8C4C]">{t('wizard.freeLimitNote')}</p>
              )}
            </div>
          )}

          {/* Visual Density Selector */}
          <div className="space-y-2">
            <span className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
              {t('wizard.densityHeading')}
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {(
                [
                  {
                    id: 'rich' as VisualDensity,
                    label: t('wizard.densityRich'),
                    desc: t('wizard.densityRichDesc'),
                  },
                  {
                    id: 'balanced' as VisualDensity,
                    label: t('wizard.densityBalanced'),
                    desc: t('wizard.densityBalancedDesc'),
                  },
                  {
                    id: 'economy' as VisualDensity,
                    label: t('wizard.densityEconomy'),
                    desc: t('wizard.densityEconomyDesc'),
                  },
                ]
              ).map((opt) => {
                const active = visualDensity === opt.id;
                const scenesForOpt = getSceneCountForDuration(effectiveLength, opt.id);
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setVisualDensity(opt.id)}
                    aria-pressed={active}
                    className={`p-3 rounded-xl border text-left transition-all flex flex-col justify-between gap-1 ${
                      active
                        ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] ring-1 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                        : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {opt.label}
                      </span>
                      <span className="font-mono text-xs font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                        {scenesForOpt} scenes
                      </span>
                    </div>
                    <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">{opt.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {quoteError && (
            <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-center justify-between gap-2 text-xs text-red-700 dark:text-red-300">
              <span>{t('wizard.quoteError')}</span>
              <button
                type="button"
                onClick={() => void fetchAuthoritativeQuote()}
                className="font-semibold underline"
              >
                {t('common.retry')}
              </button>
            </div>
          )}

          {/* Authoritative Line-by-Line Server Credit Breakdown */}
          <div className="p-4 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5 text-sm">
            <div className="flex items-center justify-between">
              <p className="font-display font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('wizard.breakdownTitle')}
              </p>
              {quoteLoading && (
                <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('wizard.quoteLoading')}
                </span>
              )}
            </div>

            {quote.lines && quote.lines.length > 0 ? (
              quote.lines.map((line, idx) => (
                <div
                  key={`${line.key}-${idx}`}
                  className="flex justify-between gap-3 text-[#6B6560] dark:text-[#B0A8A2]"
                >
                  <span>
                    {line.label}
                    {line.quantity > 1 || line.unit === 'sec' || line.unit === 'min' || line.unit === 'chapters'
                      ? ` (${line.quantity} ${line.unit})`
                      : ''}
                  </span>
                  <span className="font-mono tabular-nums shrink-0">{line.credits}</span>
                </div>
              ))
            ) : (
              <>
                <div className="flex justify-between text-[#6B6560] dark:text-[#B0A8A2]">
                  <span>{t('wizard.breakdownScript')}</span>
                  <span className="font-mono tabular-nums">{quote.script}</span>
                </div>
                <div className="flex justify-between text-[#6B6560] dark:text-[#B0A8A2]">
                  <span>{t('wizard.breakdownImages', { count: quote.scene_count })}</span>
                  <span className="font-mono tabular-nums">{quote.images}</span>
                </div>
                <div className="flex justify-between text-[#6B6560] dark:text-[#B0A8A2]">
                  <span>{t('wizard.breakdownVoice', { seconds: effectiveLength })}</span>
                  <span className="font-mono tabular-nums">{quote.voice}</span>
                </div>
                <div className="flex justify-between text-[#6B6560] dark:text-[#B0A8A2]">
                  <span>{t('wizard.breakdownExport')}</span>
                  <span className="font-mono tabular-nums">{quote.export}</span>
                </div>
              </>
            )}

            <div className="pt-2.5 border-t border-[#EAE7E3] dark:border-[#2D2724] flex justify-between font-display font-bold text-base text-[#1C1917] dark:text-[#FAF8F6]">
              <span>{t('wizard.breakdownTotal')}</span>
              <span className="font-mono tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                {quote.total} {t('common.creditsSuffix')}
              </span>
            </div>
          </div>

          <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] px-1">
            {t('wizard.stopPolicyNote')}
          </p>

          {/* Admin-Only Estimated API Cost & Margin (never returned or shown to non-admin users) */}
          {isAdmin && serverQuote?.admin_cost_estimate && (
            <div className="p-4 rounded-xl bg-white dark:bg-[#171412] border border-[#FFB27A] dark:border-[#8A3D19] space-y-2 text-xs">
              <p className="font-display font-semibold text-sm text-[#B8420A] dark:text-[#FF8C4C]">
                {t('wizard.adminEstimateHeading')}
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                <div>
                  <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                    {t('wizard.adminEstApiCost')}
                  </span>
                  <span className="font-mono font-semibold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                    ${serverQuote.admin_cost_estimate.estimated_api_cost_usd.toFixed(4)} (
                    {formatXaf(serverQuote.admin_cost_estimate.estimated_api_cost_xaf)})
                  </span>
                </div>
                <div>
                  <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                    {t('wizard.adminEstRevenue')}
                  </span>
                  <span className="font-mono font-semibold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                    {formatXaf(serverQuote.admin_cost_estimate.estimated_revenue_xaf)}
                  </span>
                </div>
                <div>
                  <span className="text-[#6B6560] dark:text-[#B0A8A2] block">
                    {t('wizard.adminEstMargin')}
                  </span>
                  <span
                    className={`font-mono font-bold tabular-nums ${
                      serverQuote.admin_cost_estimate.estimated_margin_xaf >= 0
                        ? 'text-[#15803D] dark:text-[#4ADE80]'
                        : 'text-[#DC2626] dark:text-[#F87171]'
                    }`}
                  >
                    {formatXaf(serverQuote.admin_cost_estimate.estimated_margin_xaf)} (
                    {serverQuote.admin_cost_estimate.estimated_margin_pct}%)
                  </span>
                </div>
              </div>
              <p className="text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                {t('wizard.adminEstBreakdown', {
                  script: serverQuote.admin_cost_estimate.breakdown_usd.script_usd.toFixed(4),
                  images: serverQuote.admin_cost_estimate.breakdown_usd.images_usd.toFixed(4),
                  tts: serverQuote.admin_cost_estimate.breakdown_usd.tts_usd.toFixed(4),
                  refs: serverQuote.admin_cost_estimate.breakdown_usd.reference_analysis_usd.toFixed(4),
                  lipsync: (serverQuote.admin_cost_estimate.breakdown_usd.lipsync_usd ?? 0).toFixed(4),
                })}
                {(serverQuote.admin_cost_estimate.breakdown_usd.sfx_usd ?? 0) > 0
                  ? ` · SFX $${(serverQuote.admin_cost_estimate.breakdown_usd.sfx_usd ?? 0).toFixed(4)}`
                  : ''}
              </p>
            </div>
          )}
        </div>
      )}

      {/* Floating Live Quote & Primary Action Bar */}
      <div className="fixed z-30 left-3 right-3 sm:left-5 sm:right-5 lg:left-[calc(240px+1.5rem)] lg:right-6 bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] pointer-events-none">
        <div className="max-w-3xl mx-auto pointer-events-auto rounded-[20px] border border-[#EAE7E3]/90 dark:border-[#2D2724] bg-white/92 dark:bg-[#171412]/92 backdrop-blur-md shadow-[0_12px_32px_-8px_rgba(28,25,23,0.18)] dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.62)] px-3.5 sm:px-4 py-2.5 space-y-2">
          {disabledTapHint && (
            <div
              role="status"
              className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]"
            >
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{disabledTapHint}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <div className="min-w-0 flex items-center gap-2 sm:gap-3">
              <div className="min-w-0">
                <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('wizard.quoteFooter')}{' '}
                </span>
                <span className="font-mono text-sm sm:text-base font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6] whitespace-nowrap">
                  {quote.total} {t('common.creditsSuffix')}
                </span>
              </div>
              {(autosave.saveStatus !== 'idle' || draftSavedAt) && (
                <span className="hidden sm:inline-block text-[11px] text-[#6B6560] dark:text-[#B0A8A2] truncate">
                  ·{' '}
                  {autosave.saveStatus === 'saving'
                    ? t('drafts.statusSaving')
                    : autosave.saveStatus === 'offline'
                      ? t('drafts.statusOffline')
                      : t('drafts.statusSaved')}
                </span>
              )}
            </div>

            {(() => {
              const ctaBusy = step === 1 ? classifyingNiche : step === 5 ? submitting : false;
              const ctaDisabled = Boolean(stepDisabledReason);
              const ctaLabel =
                step === 1 && classifyingNiche
                  ? t('prompt.classifyingNiche')
                  : step === 5
                  ? `${t('wizard.generateButton')} · ${quote.total} ${t('common.creditsSuffix')}`
                  : t('common.next');

              const handleFloatingAction = () => {
                if (ctaBusy) return;
                if (ctaDisabled) {
                  setDisabledTapHint(stepDisabledReason);
                  return;
                }
                setDisabledTapHint(null);
                if (step === 1) {
                  void handleSubmitPrompt();
                } else if (step < 5) {
                  setStep((s) => s + 1);
                } else {
                  void handleGenerate();
                }
              };

              return (
                <button
                  type="button"
                  aria-disabled={ctaDisabled || ctaBusy}
                  onClick={handleFloatingAction}
                  className={`rounded-full min-h-[46px] px-5 sm:px-6 inline-flex items-center justify-center gap-2 text-sm font-semibold shrink-0 whitespace-nowrap transition-all duration-200 ${
                    ctaDisabled || ctaBusy
                      ? 'bg-[#EAE7E3] dark:bg-[#2D2724] text-[#6B6560] dark:text-[#9D958E] border border-[#D9D4CE] dark:border-[#3A322E] cursor-not-allowed opacity-85'
                      : 'bg-[#FF6A1A] hover:bg-[#E5540A] text-white shadow-sm wizard-action-press cursor-pointer'
                  }`}
                >
                  {ctaBusy ? (
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  ) : null}
                  <span>{ctaLabel}</span>
                  {!ctaBusy && <ArrowRight className="w-4 h-4 shrink-0" />}
                </button>
              );
            })()}
          </div>
        </div>
      </div>

      {/* Create / Edit Character Modal */}
      <ModalSheet
        open={charModalOpen}
        onClose={() => setCharModalOpen(false)}
        title={editingCharacterId ? t('wizard.characterEdit') : t('wizard.characterCreate')}
      >
        <form onSubmit={(e) => void handleSaveCharacter(e)} className="space-y-3.5">
          {charErrorKey && (
            <div className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-xs font-medium">
              {t(charErrorKey)}
            </div>
          )}

          <TextInput
            id="char-name"
            label={t('wizard.characterName')}
            value={charName}
            onChange={(e) => setCharName(e.target.value)}
            required
          />
          <SelectField
            id="char-style"
            label={t('wizard.lookHeading')}
            value={charStyle}
            onChange={(e) => setCharStyle(e.target.value)}
          >
            {catalog.styles.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </SelectField>
          <div className="grid grid-cols-2 gap-3">
            <TextInput
              id="char-age"
              label={t('wizard.characterAge')}
              value={charAge}
              onChange={(e) => setCharAge(e.target.value)}
              required
            />
            <TextInput
              id="char-gender"
              label={t('wizard.characterGender')}
              value={charGender}
              onChange={(e) => setCharGender(e.target.value)}
              required
            />
          </div>
          <TextInput
            id="char-hair"
            label={t('wizard.characterHair')}
            value={charHair}
            onChange={(e) => setCharHair(e.target.value)}
            required
          />
          <TextInput
            id="char-outfit"
            label={t('wizard.characterOutfit')}
            value={charOutfit}
            onChange={(e) => setCharOutfit(e.target.value)}
            required
          />
          <TextInput
            id="char-mood"
            label={t('wizard.characterMood')}
            value={charMood}
            onChange={(e) => setCharMood(e.target.value)}
            required
          />
          <TextInput
            id="char-sig"
            label={t('wizard.characterSignature')}
            value={charSignature}
            onChange={(e) => setCharSignature(e.target.value)}
            required
          />
          <div className="flex gap-2.5 pt-1">
            {editingCharacterId && (
              <SecondaryButton
                type="button"
                disabled={charSaving}
                onClick={() => void handleDeleteCharacter(editingCharacterId)}
                className="text-[#DC2626] dark:text-[#F87171] border-[#DC2626]/30 dark:border-[#DC2626]/40 hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15"
              >
                <Trash2 className="w-4 h-4" />
                <span>{t('common.delete')}</span>
              </SecondaryButton>
            )}
            <PrimaryButton type="submit" loading={charSaving} className="flex-1">
              <Check className="w-4 h-4" />
              <span>
                {charSaving
                  ? t('wizard.characterSaving')
                  : editingCharacterId
                  ? t('wizard.characterUpdate')
                  : t('wizard.characterSave')}
              </span>
            </PrimaryButton>
          </div>
        </form>
      </ModalSheet>

      {/* Upgrade & Return Flow Modal */}
      <UpgradePromptModal
        open={upgradeModal !== null}
        reason={upgradeModal?.reason ?? null}
        neededCredits={upgradeModal?.needed}
        availableCredits={upgradeModal?.available}
        busy={upgradeBusy}
        onConfirmUpgrade={() => void handleConfirmUpgradeModal()}
        onClose={() => setUpgradeModal(null)}
      />
    </div>
  );
};
