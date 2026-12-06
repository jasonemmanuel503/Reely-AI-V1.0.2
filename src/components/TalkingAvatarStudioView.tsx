import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  Film,
  Loader2,
  Mic,
  Play,
  RefreshCw,
  Square,
  Upload,
  User,
  UserPlus,
  Volume2,
} from 'lucide-react';
import { ApiError, apiFetch, apiFetchBlob, getAuthToken } from '../lib/api.ts';
import {
  clearLocalPrompt,
  loadLocalDraftSnapshot,
  loadLocalPrompt,
  useDraftAutosave,
} from '../lib/draftPersistence.ts';
import { t } from '../lib/i18n.ts';
import { formatDurationSeconds, formatXaf } from '../shared/credits.ts';
import {
  DEFAULT_LIPSYNC_MAX_CLIP_SECONDS,
  DEFAULT_LIPSYNC_MODEL_ID,
  getLipSyncModelSpec,
  LIPSYNC_MODELS,
  normalizeLipSyncModelId,
} from '../shared/lipsyncModels.ts';
import {
  CUSTOM_NARRATION_CONFIG,
  inferCustomNarrationMime,
} from '../shared/referenceConfig.ts';
import {
  CAPTION_PRESETS,
  type AdminCostEstimate,
  type AspectRatio,
  type CaptionPreset,
  type CharacterItem,
  type CreationDraft,
  type CreditBalance,
  type CreditQuote,
  type LipSyncModelCatalogItem,
  type LipSyncModelId,
  type NarrationIngestItem,
  type ProjectItem,
  type UpgradeReason,
  type UploadItem,
} from '../shared/types.ts';
import type { CatalogBundle } from './CreateWizard.tsx';
import { formatUploadApiError, uploadSignedFile } from './MediaUploader.tsx';
import { AvatarSpeakIcon } from './ui/AvatarSpeakIcon.tsx';
import { LanguagePicker } from './ui/LanguagePicker.tsx';
import {
  PrimaryButton,
  SecondaryButton,
  SegmentedControl,
  SelectField,
  TextArea,
  TextInput,
} from './ui/Primitives.tsx';

type AvatarSourceTab = 'choose' | 'build' | 'upload';
type AvatarBuildMode = 'prompt' | 'guided';
type SpeechMode = 'ai' | 'custom';

interface AvatarClipQuoteResponse {
  quote: CreditQuote;
  onlyFreeCredits: boolean;
  allowed: boolean;
  blockedReason: UpgradeReason | null;
  blockedErrorKey: string | null;
  shortfall: number;
  availableCredits: number;
  durationSeconds: number;
  maxClipSeconds: number;
  admin_cost_estimate?: AdminCostEstimate;
}

function encodeAudioBufferToWavFile(buffer: AudioBuffer, filename: string): File {
  const numChannels = 1;
  const targetSampleRate = buffer.sampleRate;
  const source = buffer.getChannelData(0);
  const dataLength = source.length * 2;
  const arrayBuffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(arrayBuffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < source.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, source[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new File([arrayBuffer], filename, { type: 'audio/wav' });
}

async function convertRecordedBlobToWav(blob: Blob): Promise<File> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('AUDIO_CONTEXT_UNSUPPORTED');
  }
  const ctx = new AudioCtx();
  try {
    const rawBuf = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(rawBuf);
    return encodeAudioBufferToWavFile(decoded, `avatar-voice-${Date.now()}.wav`);
  } finally {
    void ctx.close().catch(() => {});
  }
}

const CAPTION_PRESET_LABELS: Record<CaptionPreset, string> = {
  bold_pop: 'wizard.captionBoldPop',
  minimal: 'wizard.captionMinimal',
  karaoke: 'wizard.captionKaraoke',
  cinematic: 'wizard.captionCinematic',
  neon_box: 'wizard.captionNeonBox',
  word_pop: 'wizard.captionWordPop',
  word_highlight: 'wizard.captionWordHighlight',
  karaoke_fill: 'wizard.captionKaraokeFill',
  viral_stroke: 'wizard.captionViralStroke',
  typewriter: 'wizard.captionTypewriter',
  word_bubble: 'wizard.captionWordBubble',
  glow_word: 'wizard.captionGlowWord',
  stacked_active: 'wizard.captionStackedActive',
};

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `av_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export const TalkingAvatarStudioView: React.FC<{
  userId?: string;
  draftId?: string | null;
  initialDraft?: Record<string, unknown> | null;
  draftUpdatedAt?: string | null;
  onDraftIdAssigned?: (draftId: string) => void;
  onDraftSaved?: (draft: CreationDraft) => void;
  onDraftConverted?: (draftId: string) => void;
  catalog: CatalogBundle;
  balance: CreditBalance;
  projects: ProjectItem[];
  isAdmin?: boolean;
  defaultLanguage: string;
  onCharacterAdded: (c: CharacterItem) => void;
  onBalanceChange: (bal: CreditBalance) => void;
  onProjectsRefresh: () => Promise<void> | void;
  onOpenProject: (proj: ProjectItem) => void;
  onGoCredits: () => void;
}> = ({
  userId = '',
  draftId = null,
  initialDraft = null,
  draftUpdatedAt = null,
  onDraftIdAssigned,
  onDraftSaved,
  onDraftConverted,
  catalog,
  balance,
  projects,
  isAdmin = false,
  defaultLanguage,
  onCharacterAdded,
  onBalanceChange,
  onProjectsRefresh,
  onOpenProject,
  onGoCredits,
}) => {
  const lipSyncModels: LipSyncModelCatalogItem[] = useMemo(() => {
    if (catalog.lipsync?.models?.length) return catalog.lipsync.models;
    return LIPSYNC_MODELS.map((m) => ({ ...m, credits_per_sec: m.defaultCreditsPerSec }));
  }, [catalog.lipsync]);

  const maxClipSec = catalog.lipsync?.max_clip_seconds ?? DEFAULT_LIPSYNC_MAX_CLIP_SECONDS;
  const defaultLipSyncModel = normalizeLipSyncModelId(
    catalog.lipsync?.default_model_id,
    DEFAULT_LIPSYNC_MODEL_ID,
  );
  const lipSyncConfigured = catalog.lipsync?.configured !== false;

  const reconciledSeed = useMemo(() => {
    const localSnap = userId ? loadLocalDraftSnapshot(userId, 'avatar', draftId) : null;
    const srvTs = draftUpdatedAt ? Date.parse(draftUpdatedAt) : 0;
    const localTs = localSnap?.updated_at ? Date.parse(localSnap.updated_at) : 0;
    const useLocal = Boolean(localSnap && (!initialDraft || localTs > srvTs));
    const base: Record<string, unknown> = useLocal
      ? (localSnap?.payload ?? {})
      : (initialDraft ?? localSnap?.payload ?? {});
    const chosenTs = Math.max(srvTs || 0, localTs || 0);

    const resolveText = (slot: string, field: string): string => {
      const fromBase = typeof base[field] === 'string' ? (base[field] as string) : '';
      const lp = userId ? loadLocalPrompt(userId, 'avatar', slot) : null;
      if (lp && (Date.parse(lp.updated_at) >= chosenTs || !fromBase)) {
        return lp.text;
      }
      return fromBase;
    };

    return {
      base,
      scriptText: resolveText('script', 'scriptText'),
      buildPrompt: resolveText('build', 'buildPrompt'),
      narrationTranscript: resolveText('transcript', 'narrationTranscript'),
      lipsyncPrompt: resolveText('cue', 'lipsyncPrompt'),
      draftId:
        draftId ??
        localSnap?.id ??
        (userId ? loadLocalPrompt(userId, 'avatar', 'script')?.draftId ?? null : null),
      updatedAt: draftUpdatedAt ?? localSnap?.updated_at ?? null,
    };
  }, []);
  const sb = reconciledSeed.base;

  // Section 1: Avatar source state
  const [sourceTab, setSourceTab] = useState<AvatarSourceTab>(() => {
    const raw = sb.sourceTab;
    if (raw === 'choose' || raw === 'build' || raw === 'upload') return raw;
    return catalog.characters.length > 0 ? 'choose' : 'build';
  });
  const [selectedCharacterId, setSelectedCharacterId] = useState<string | null>(() => {
    if (typeof sb.selectedCharacterId === 'string') return sb.selectedCharacterId;
    if (sb.selectedCharacterId === null && typeof sb.uploadedPhotoId === 'string') return null;
    return catalog.characters[0]?.id ?? null;
  });
  const [failedCharImages, setFailedCharImages] = useState<Record<string, boolean>>({});

  // Build avatar from scratch
  const [buildMode, setBuildMode] = useState<AvatarBuildMode>(() =>
    sb.buildMode === 'guided' ? 'guided' : 'prompt',
  );
  const [buildName, setBuildName] = useState(() =>
    typeof sb.buildName === 'string' ? sb.buildName : '',
  );
  const [buildStyleId, setBuildStyleId] = useState(() =>
    typeof sb.buildStyleId === 'string' && sb.buildStyleId
      ? sb.buildStyleId
      : catalog.styles.find((s) => s.slug === 'realistic_human')?.id ?? catalog.styles[0]?.id ?? '',
  );
  const [buildPrompt, setBuildPrompt] = useState(() => reconciledSeed.buildPrompt);
  const [buildAge, setBuildAge] = useState(() =>
    typeof sb.buildAge === 'string' ? sb.buildAge : '28-34',
  );
  const [buildGender, setBuildGender] = useState(() =>
    typeof sb.buildGender === 'string' ? sb.buildGender : 'Woman',
  );
  const [buildHair, setBuildHair] = useState(() =>
    typeof sb.buildHair === 'string' ? sb.buildHair : 'Shoulder-length dark waves',
  );
  const [buildOutfit, setBuildOutfit] = useState(() =>
    typeof sb.buildOutfit === 'string'
      ? sb.buildOutfit
      : 'Tailored charcoal blazer over cream tee',
  );
  const [buildMood, setBuildMood] = useState(() =>
    typeof sb.buildMood === 'string' ? sb.buildMood : 'Warm and confident',
  );
  const [buildSig, setBuildSig] = useState(() =>
    typeof sb.buildSig === 'string' ? sb.buildSig : 'Minimalist gold hoop earrings',
  );
  const [buildingAvatar, setBuildingAvatar] = useState(false);
  const [buildError, setBuildError] = useState<string | null>(null);

  // Upload portrait photo
  const [photoRightsConfirmed, setPhotoRightsConfirmed] = useState(() =>
    Boolean(sb.photoRightsConfirmed),
  );
  const [uploadedPhoto, setUploadedPhoto] = useState<UploadItem | null>(null);
  const restoredPhotoUploadIdRef = useRef<string | null>(
    typeof sb.uploadedPhotoId === 'string' && sb.uploadedPhotoId ? sb.uploadedPhotoId : null,
  );
  const [photoUploading, setPhotoUploading] = useState(false);
  const [photoUploadPct, setPhotoUploadPct] = useState(0);
  const [photoUploadError, setPhotoUploadError] = useState<string | null>(null);
  const [saveUploadName, setSaveUploadName] = useState('');
  const [savingUploadAvatar, setSavingUploadAvatar] = useState(false);
  const [savedUploadNotice, setSavedUploadNotice] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  // Section 2: Script, voice & model prompt box state
  const [speechMode, setSpeechMode] = useState<SpeechMode>(() =>
    sb.speechMode === 'custom' ? 'custom' : 'ai',
  );
  const [clipTitle, setClipTitle] = useState(() =>
    typeof sb.clipTitle === 'string' ? sb.clipTitle : '',
  );
  const [scriptText, setScriptText] = useState(() => reconciledSeed.scriptText);
  const [lipsyncPrompt, setLipsyncPrompt] = useState(() => reconciledSeed.lipsyncPrompt);
  const [reelLanguage, setReelLanguage] = useState(() =>
    typeof sb.reelLanguage === 'string' && sb.reelLanguage ? sb.reelLanguage : defaultLanguage || 'en',
  );
  const prevDefaultLanguageRef = useRef(defaultLanguage);

  useEffect(() => {
    if (defaultLanguage && defaultLanguage !== prevDefaultLanguageRef.current) {
      prevDefaultLanguageRef.current = defaultLanguage;
      setReelLanguage(defaultLanguage);
    }
  }, [defaultLanguage]);

  const onlyFreeCredits =
    balance.plan_credits === 0 && balance.topup_credits === 0 && balance.free_credits > 0;

  const voicesForLang = useMemo(() => {
    const matched = catalog.voices.filter((v) => v.active && v.language === reelLanguage);
    if (matched.length > 0) return matched;
    return catalog.voices.filter((v) => v.active);
  }, [catalog.voices, reelLanguage]);

  const [voiceId, setVoiceId] = useState<string>(() => {
    if (typeof sb.voiceId === 'string' && catalog.voices.some((v) => v.id === sb.voiceId)) {
      return sb.voiceId;
    }
    const langCode = typeof sb.reelLanguage === 'string' && sb.reelLanguage ? sb.reelLanguage : defaultLanguage || 'en';
    const active = catalog.voices.filter((v) => v.active && v.language === langCode);
    const pool = active.length > 0 ? active : catalog.voices.filter((v) => v.active);
    const std = pool.find((v) => v.tier === 'standard');
    return (onlyFreeCredits && std ? std.id : pool[0]?.id) ?? catalog.voices[0]?.id ?? '';
  });
  const [voiceSpeed, setVoiceSpeed] = useState<number>(() =>
    typeof sb.voiceSpeed === 'number' && sb.voiceSpeed >= 0.5 && sb.voiceSpeed <= 2
      ? sb.voiceSpeed
      : 1.0,
  );

  // Voice preview playback
  const [previewingVoice, setPreviewingVoice] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  // Keep voice valid when language changes
  useEffect(() => {
    if (voicesForLang.length === 0) return;
    if (!voicesForLang.some((v) => v.id === voiceId)) {
      const preferred =
        (onlyFreeCredits ? voicesForLang.find((v) => v.tier === 'standard') : null) ??
        voicesForLang[0];
      if (preferred) setVoiceId(preferred.id);
    }
  }, [voicesForLang, voiceId, onlyFreeCredits]);

  // Custom voice upload & mic recording
  const [audioRightsConfirmed, setAudioRightsConfirmed] = useState(() =>
    Boolean(sb.audioRightsConfirmed),
  );
  const [customAudioUpload, setCustomAudioUpload] = useState<UploadItem | null>(null);
  const restoredAudioUploadIdRef = useRef<string | null>(
    typeof sb.customAudioUploadId === 'string' && sb.customAudioUploadId
      ? sb.customAudioUploadId
      : null,
  );
  const [narrationIngest, setNarrationIngest] = useState<NarrationIngestItem | null>(null);
  const [narrationTranscript, setNarrationTranscript] = useState(
    () => reconciledSeed.narrationTranscript,
  );
  const transcriptTouchedRef = useRef(Boolean(reconciledSeed.narrationTranscript));
  const [audioUploading, setAudioUploading] = useState(false);
  const [audioUploadPct, setAudioUploadPct] = useState(0);
  const [audioError, setAudioError] = useState<string | null>(null);
  const audioFileInputRef = useRef<HTMLInputElement | null>(null);

  // Mic recording
  const [recording, setRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);

  // Model & format controls inside prompt box
  const [lipsyncModel, setLipsyncModel] = useState<LipSyncModelId>(() =>
    typeof sb.lipsyncModel === 'string'
      ? normalizeLipSyncModelId(sb.lipsyncModel, defaultLipSyncModel)
      : defaultLipSyncModel,
  );
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>(() =>
    sb.aspectRatio === '16:9' ? '16:9' : '9:16',
  );
  const [captionsEnabled, setCaptionsEnabled] = useState<boolean>(() =>
    typeof sb.captionsEnabled === 'boolean' ? sb.captionsEnabled : true,
  );
  const [captionPreset, setCaptionPreset] = useState<CaptionPreset>(() =>
    typeof sb.captionPreset === 'string' && (CAPTION_PRESETS as readonly string[]).includes(sb.captionPreset)
      ? (sb.captionPreset as CaptionPreset)
      : 'bold_pop',
  );
  const [consentConfirmed, setConsentConfirmed] = useState<boolean>(() =>
    Boolean(sb.consentConfirmed),
  );
  const [trainingConsent, setTrainingConsent] = useState<boolean>(() =>
    Boolean(sb.trainingConsent),
  );
  const [audioRightsNudge, setAudioRightsNudge] = useState<boolean>(false);
  const [consentNudge, setConsentNudge] = useState<boolean>(false);

  // Authoritative quote
  const [quoteResp, setQuoteResp] = useState<AvatarClipQuoteResponse | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);

  // Generation submission & preview state
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const requestIdRef = useRef<string>(makeRequestId());

  // Re-validate restored upload IDs on mount so deleted files are reported cleanly
  useEffect(() => {
    const photoId = restoredPhotoUploadIdRef.current;
    const audioId = restoredAudioUploadIdRef.current;
    if (!photoId && !audioId) return;
    restoredPhotoUploadIdRef.current = null;
    restoredAudioUploadIdRef.current = null;
    let cancelled = false;
    void apiFetch<UploadItem[]>('/api/uploads')
      .then((items) => {
        if (cancelled) return;
        let dropped = false;
        if (photoId) {
          const match = items.find((u) => u.id === photoId);
          if (match) {
            setUploadedPhoto(match);
            setSelectedCharacterId(null);
          } else {
            dropped = true;
          }
        }
        if (audioId) {
          const match = items.find((u) => u.id === audioId);
          if (match) {
            setCustomAudioUpload(match);
            void apiFetch<{ ingest: NarrationIngestItem }>(
              `/api/narration/ingest/${encodeURIComponent(audioId)}`,
            )
              .then((r) => {
                if (!cancelled && r.ingest) {
                  setNarrationIngest(r.ingest);
                }
              })
              .catch(() => {});
          } else {
            dropped = true;
          }
        }
        if (dropped) {
          setPhotoUploadError((prev) => prev || t('prompt.missingUploadDropped'));
        }
      })
      .catch(() => {
        // Non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const avatarDraftPayload = useMemo(
    () => ({
      sourceTab,
      selectedCharacterId,
      uploadedPhotoId: uploadedPhoto?.id ?? null,
      photoRightsConfirmed,
      buildMode,
      buildName,
      buildStyleId,
      buildPrompt,
      buildAge,
      buildGender,
      buildHair,
      buildOutfit,
      buildMood,
      buildSig,
      speechMode,
      clipTitle,
      scriptText,
      lipsyncPrompt,
      reelLanguage,
      voiceId,
      voiceSpeed,
      audioRightsConfirmed,
      customAudioUploadId: customAudioUpload?.id ?? null,
      narrationTranscript,
      lipsyncModel,
      aspectRatio,
      captionsEnabled,
      captionPreset,
      consentConfirmed,
      trainingConsent,
    }),
    [
      sourceTab,
      selectedCharacterId,
      uploadedPhoto?.id,
      photoRightsConfirmed,
      buildMode,
      buildName,
      buildStyleId,
      buildPrompt,
      buildAge,
      buildGender,
      buildHair,
      buildOutfit,
      buildMood,
      buildSig,
      speechMode,
      clipTitle,
      scriptText,
      lipsyncPrompt,
      reelLanguage,
      voiceId,
      voiceSpeed,
      audioRightsConfirmed,
      customAudioUpload?.id,
      narrationTranscript,
      lipsyncModel,
      aspectRatio,
      captionsEnabled,
      captionPreset,
      consentConfirmed,
      trainingConsent,
    ],
  );

  const autosave = useDraftAutosave({
    userId,
    kind: 'avatar',
    initialDraftId: reconciledSeed.draftId,
    initialUpdatedAt: reconciledSeed.updatedAt,
    step: 1,
    payload: avatarDraftPayload,
    title: clipTitle.trim() || undefined,
    promptSlots: [
      { slot: 'script', text: scriptText },
      { slot: 'build', text: buildPrompt },
      { slot: 'transcript', text: narrationTranscript },
      { slot: 'cue', text: lipsyncPrompt },
    ],
    disabled: submitting,
    onDraftIdAssigned,
    onDraftSaved,
  });

  const draftSaveStatusLabel =
    autosave.saveStatus === 'saving'
      ? t('drafts.statusSaving')
      : autosave.saveStatus === 'offline'
        ? t('drafts.statusOffline')
        : autosave.saveStatus === 'saved' ||
            scriptText.trim().length > 0 ||
            buildPrompt.trim().length > 0
          ? t('prompt.draftSavedHint')
          : null;

  const avatarProjects = useMemo(
    () => projects.filter((p) => p.project_kind === 'talking_avatar'),
    [projects],
  );
  const [activeClipId, setActiveClipId] = useState<string | null>(
    () => avatarProjects[0]?.id ?? null,
  );
  const [activeClip, setActiveClip] = useState<ProjectItem | null>(null);
  const [loadingClip, setLoadingClip] = useState(false);
  const [downloadingMp4, setDownloadingMp4] = useState(false);

  // Regenerate with another model state
  const [regenModel, setRegenModel] = useState<LipSyncModelId>(defaultLipSyncModel);
  const [regenerating, setRegenerating] = useState(false);
  const [regenError, setRegenError] = useState<string | null>(null);

  // Clean up audio preview & mic on unmount
  useEffect(() => {
    return () => {
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current = null;
      }
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
      if (recordTimerRef.current) {
        window.clearInterval(recordTimerRef.current);
      }
      if (mediaStreamRef.current) {
        for (const tr of mediaStreamRef.current.getTracks()) tr.stop();
      }
    };
  }, []);

  // Poll custom narration ingest until ready or failed
  useEffect(() => {
    const uploadId = customAudioUpload?.id;
    if (!uploadId || !narrationIngest) return;
    if (narrationIngest.status !== 'pending' && narrationIngest.status !== 'processing') return;

    let cancelled = false;
    const timer = window.setInterval(() => {
      void apiFetch<{ ingest: NarrationIngestItem }>(
        `/api/narration/ingest/${encodeURIComponent(uploadId)}`,
      )
        .then((res) => {
          if (cancelled) return;
          setNarrationIngest(res.ingest);
          if (
            res.ingest.status === 'ready' &&
            (!transcriptTouchedRef.current || !narrationTranscript.trim())
          ) {
            setNarrationTranscript(res.ingest.transcript);
          }
          if (res.ingest.status === 'failed') {
            setAudioError(t(res.ingest.error_key || 'uploads.voiceIngestFailed'));
          }
        })
        .catch(() => undefined);
    }, 1200);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [customAudioUpload?.id, narrationIngest?.status, narrationTranscript]);

  // Estimate duration in seconds
  const estimatedSpeechSec = useMemo(() => {
    if (speechMode === 'custom') {
      if (narrationIngest?.duration_ms) {
        return Math.min(maxClipSec, Math.max(1, Math.ceil(narrationIngest.duration_ms / 1000)));
      }
      return 5;
    }
    const words = scriptText.trim().split(/\s+/).filter(Boolean).length;
    if (words === 0) return 5;
    return Math.min(maxClipSec, Math.max(2, Math.ceil(words / (2.4 * (voiceSpeed || 1)))));
  }, [speechMode, narrationIngest?.duration_ms, scriptText, voiceSpeed, maxClipSec]);

  const rawEstimatedWordSec = useMemo(() => {
    if (speechMode === 'custom') {
      return narrationIngest?.duration_ms ? Math.ceil(narrationIngest.duration_ms / 1000) : 0;
    }
    const words = scriptText.trim().split(/\s+/).filter(Boolean).length;
    if (words === 0) return 0;
    return Math.max(2, Math.ceil(words / (2.4 * (voiceSpeed || 1))));
  }, [speechMode, narrationIngest?.duration_ms, scriptText, voiceSpeed]);

  // Fetch authoritative quote
  useEffect(() => {
    if (!voiceId) return;
    let cancelled = false;
    setQuoteLoading(true);
    const timer = window.setTimeout(() => {
      void apiFetch<AvatarClipQuoteResponse>('/api/avatar-clips/quote', {
        method: 'POST',
        body: JSON.stringify({
          voice_id: voiceId,
          duration_seconds: estimatedSpeechSec,
          aspect_ratio: aspectRatio,
          user_supplied_voice: speechMode === 'custom',
          lipsync_model: lipsyncModel,
        }),
      })
        .then((res) => {
          if (!cancelled) setQuoteResp(res);
        })
        .catch(() => {
          // ignore transient quote debounce failures
        })
        .finally(() => {
          if (!cancelled) setQuoteLoading(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [voiceId, estimatedSpeechSec, aspectRatio, speechMode, lipsyncModel]);

  const loadClipDetail = useCallback(async (projectId: string) => {
    setLoadingClip(true);
    try {
      const detail = await apiFetch<ProjectItem>(`/api/projects/${encodeURIComponent(projectId)}`);
      setActiveClip(detail);
      if (detail.lipsync_model) {
        setRegenModel(normalizeLipSyncModelId(detail.lipsync_model, defaultLipSyncModel));
      }
    } catch {
      // non-fatal
    } finally {
      setLoadingClip(false);
    }
  }, [defaultLipSyncModel]);

  // Load selected clip detail
  useEffect(() => {
    if (!activeClipId) {
      setActiveClip(null);
      return;
    }
    void loadClipDetail(activeClipId);
  }, [activeClipId, loadClipDetail]);

  // Live SSE + fallback poll while active clip is creating
  useEffect(() => {
    if (!activeClipId || activeClip?.status !== 'creating') return;
    let active = true;
    const abortController = new AbortController();

    const refreshDetailAndBalance = async () => {
      try {
        const detail = await apiFetch<ProjectItem>(`/api/projects/${encodeURIComponent(activeClipId)}`);
        if (!active) return;
        setActiveClip(detail);
        if (detail.status !== 'creating') {
          void onProjectsRefresh();
          void apiFetch<{ balance: CreditBalance | null }>('/api/auth/me')
            .then((me) => {
              if (me.balance) onBalanceChange(me.balance);
            })
            .catch(() => {});
        }
      } catch {
        // ignore transient poll error
      }
    };

    const connectSse = async () => {
      try {
        const headers = new Headers();
        headers.set('X-Requested-With', 'ReelyAI');
        const token = getAuthToken();
        if (token) headers.set('Authorization', `Bearer ${token}`);
        const res = await fetch(`/api/projects/${encodeURIComponent(activeClipId)}/events`, {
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
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length === 0) continue;
            try {
              const payload = JSON.parse(dataLines.join('\n')) as {
                status?: string;
                step?: string;
                messageKey?: string;
                progress?: number;
                errorKey?: string | null;
                projectStatus?: string;
              };

              setActiveClip((curr) =>
                curr
                  ? {
                      ...curr,
                      status: (payload.projectStatus as ProjectItem['status']) ?? curr.status,
                      job: curr.job
                        ? {
                            ...curr.job,
                            status:
                              (payload.status as NonNullable<ProjectItem['job']>['status']) ??
                              curr.job.status,
                            current_step: payload.step ?? curr.job.current_step,
                            message_key: payload.messageKey ?? curr.job.message_key,
                            progress_pct: payload.progress ?? curr.job.progress_pct,
                            progress: payload.progress ?? curr.job.progress,
                            error_key:
                              payload.errorKey !== undefined
                                ? payload.errorKey
                                : curr.job.error_key,
                          }
                        : curr.job,
                    }
                  : curr,
              );

              if (
                payload.status === 'completed' ||
                payload.status === 'failed' ||
                payload.projectStatus === 'ready' ||
                payload.projectStatus === 'failed'
              ) {
                void refreshDetailAndBalance();
              }
            } catch {
              // ignore malformed frame
            }
          }
        }
      } catch {
        // fallback poller below handles updates
      }
    };

    void connectSse();
    const pollTimer = window.setInterval(() => {
      void refreshDetailAndBalance();
    }, 3500);

    return () => {
      active = false;
      abortController.abort();
      window.clearInterval(pollTimer);
    };
  }, [activeClipId, activeClip?.status, onProjectsRefresh, onBalanceChange]);

  const handleToggleVoicePreview = async () => {
    if (!voiceId) return;
    if (previewingVoice && previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
      setPreviewingVoice(false);
      return;
    }

    setPreviewLoading(true);
    try {
      const blob = await apiFetchBlob(`/api/voices/${encodeURIComponent(voiceId)}/preview`);
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      const url = URL.createObjectURL(blob);
      previewUrlRef.current = url;
      const audio = new Audio(url);
      previewAudioRef.current = audio;
      audio.onended = () => setPreviewingVoice(false);
      audio.onerror = () => setPreviewingVoice(false);
      setPreviewingVoice(true);
      await audio.play();
    } catch {
      setPreviewingVoice(false);
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleBuildAvatar = async (e: React.FormEvent) => {
    e.preventDefault();
    setBuildError(null);
    if (!buildName.trim()) {
      setBuildError(t('library.characterValidationError'));
      return;
    }
    if (buildMode === 'prompt' && buildPrompt.trim().length < 6) {
      setBuildError(t('library.characterValidationError'));
      return;
    }

    setBuildingAvatar(true);
    try {
      const bodyPayload =
        buildMode === 'prompt'
          ? {
              name: buildName.trim(),
              style_id: buildStyleId,
              custom_prompt: buildPrompt.trim(),
            }
          : {
              name: buildName.trim(),
              style_id: buildStyleId,
              age_range: buildAge.trim() || 'Adult',
              gender: buildGender.trim() || 'Neutral',
              hair: buildHair.trim() || 'Natural',
              outfit: buildOutfit.trim() || 'Studio attire',
              mood: buildMood.trim() || 'Confident',
              signature_item: buildSig.trim() || 'None',
            };

      const created = await apiFetch<CharacterItem>('/api/characters', {
        method: 'POST',
        timeoutMs: 60_000,
        body: JSON.stringify(bodyPayload),
      });
      onCharacterAdded(created);
      setSelectedCharacterId(created.id);
      setUploadedPhoto(null);
      setSourceTab('choose');
      setBuildName('');
      setBuildPrompt('');
    } catch (err) {
      setBuildError(err instanceof ApiError ? t(err.errorKey) : t('library.characterError'));
    } finally {
      setBuildingAvatar(false);
    }
  };

  const handlePhotoFileChange = async (file: File) => {
    setPhotoUploadError(null);
    setSavedUploadNotice(null);
    if (!photoRightsConfirmed) {
      setPhotoUploadError(t('uploads.rightsRequired'));
      if (photoInputRef.current) photoInputRef.current.value = '';
      return;
    }

    const mime =
      file.type && ['image/png', 'image/jpeg', 'image/webp'].includes(file.type.toLowerCase())
        ? file.type.toLowerCase()
        : file.name.toLowerCase().endsWith('.png')
        ? 'image/png'
        : file.name.toLowerCase().endsWith('.webp')
        ? 'image/webp'
        : file.name.toLowerCase().match(/\.jpe?g$/)
        ? 'image/jpeg'
        : '';

    if (!mime) {
      setPhotoUploadError(t('uploads.errorInvalidType'));
      if (photoInputRef.current) photoInputRef.current.value = '';
      return;
    }

    setPhotoUploading(true);
    setPhotoUploadPct(4);
    try {
      const res = await uploadSignedFile({
        file,
        kind: 'image',
        mime,
        rightsConfirmed: true,
        trainingConsent,
        onProgress: setPhotoUploadPct,
      });
      setUploadedPhoto(res.upload);
      setSelectedCharacterId(null);
      const baseName = file.name.replace(/\.[^/.]+$/, '').slice(0, 40) || 'My Avatar';
      setSaveUploadName(baseName);
    } catch (err) {
      setPhotoUploadError(
        err instanceof ApiError ? formatUploadApiError(err) : t('uploads.failed'),
      );
    } finally {
      setPhotoUploading(false);
      if (photoInputRef.current) photoInputRef.current.value = '';
    }
  };

  const handleSaveUploadedPhotoAsAvatar = async () => {
    if (!uploadedPhoto) return;
    const cleanName = saveUploadName.trim() || 'Custom Avatar';
    setPhotoUploadError(null);
    setSavedUploadNotice(null);
    setSavingUploadAvatar(true);
    try {
      const created = await apiFetch<CharacterItem>('/api/characters/from-upload', {
        method: 'POST',
        timeoutMs: 60_000,
        body: JSON.stringify({
          name: cleanName,
          upload_id: uploadedPhoto.id,
          style_id: buildStyleId || undefined,
        }),
      });
      onCharacterAdded(created);
      setSelectedCharacterId(created.id);
      setUploadedPhoto(null);
      setSavedUploadNotice(t('avatarStudio.savedAvatarNotice'));
      setSourceTab('choose');
    } catch (err) {
      if (err instanceof ApiError) {
        const detail = typeof err.data?.errorDetail === 'string' ? err.data.errorDetail : '';
        setPhotoUploadError(detail ? `${t(err.errorKey)} (${detail})` : t(err.errorKey));
      } else {
        setPhotoUploadError(t('library.characterError'));
      }
    } finally {
      setSavingUploadAvatar(false);
    }
  };

  const uploadVoiceFile = async (file: File, mime: string) => {
    setAudioError(null);
    setAudioUploading(true);
    setAudioUploadPct(4);
    transcriptTouchedRef.current = false;
    try {
      const res = await uploadSignedFile({
        file,
        kind: 'voice',
        mime,
        rightsConfirmed: true,
        trainingConsent,
        completeBody: { language_code: reelLanguage },
        onProgress: setAudioUploadPct,
      });
      setCustomAudioUpload(res.upload);
      if (res.ingest) {
        setNarrationIngest(res.ingest);
        if (res.ingest.status === 'ready' && res.ingest.transcript) {
          setNarrationTranscript(res.ingest.transcript);
        }
      } else {
        const ingestRes = await apiFetch<{ ingest: NarrationIngestItem }>('/api/narration/ingest', {
          method: 'POST',
          timeoutMs: 45_000,
          body: JSON.stringify({
            upload_id: res.upload.id,
            language_code: reelLanguage,
          }),
        });
        setNarrationIngest(ingestRes.ingest);
      }
    } catch (err) {
      setAudioError(err instanceof ApiError ? formatUploadApiError(err) : t('uploads.failed'));
    } finally {
      setAudioUploading(false);
      if (audioFileInputRef.current) audioFileInputRef.current.value = '';
    }
  };

  const handleAudioFilePicked = async (file: File) => {
    setAudioError(null);
    if (!audioRightsConfirmed) {
      setAudioRightsNudge(true);
      setAudioError(t('uploads.rightsRequired'));
      if (audioFileInputRef.current) audioFileInputRef.current.value = '';
      return;
    }
    const mime = inferCustomNarrationMime(file.name, file.type);
    if (!mime) {
      setAudioError(t('uploads.errorVoiceUnsupported'));
      if (audioFileInputRef.current) audioFileInputRef.current.value = '';
      return;
    }
    await uploadVoiceFile(file, mime);
  };

  const stopRecording = () => {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setRecording(false);
  };

  const startRecording = async () => {
    setAudioError(null);
    if (!audioRightsConfirmed) {
      setAudioRightsNudge(true);
      setAudioError(t('uploads.rightsRequired'));
      return;
    }
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function' ||
      typeof MediaRecorder === 'undefined'
    ) {
      setAudioError(t('avatarStudio.micUnsupported'));
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      recordChunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordChunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        for (const tr of stream.getTracks()) tr.stop();
        mediaStreamRef.current = null;
        const rawBlob = new Blob(recordChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        recordChunksRef.current = [];
        if (rawBlob.size === 0) return;

        void convertRecordedBlobToWav(rawBlob)
          .then((wavFile) => uploadVoiceFile(wavFile, 'audio/wav'))
          .catch(() => {
            setAudioError(t('avatarStudio.micUnsupported'));
          });
      };

      recorder.start();
      setRecordingSec(0);
      setRecording(true);
      recordTimerRef.current = window.setInterval(() => {
        setRecordingSec((prev) => {
          const next = prev + 1;
          if (next >= maxClipSec) {
            stopRecording();
          }
          return next;
        });
      }, 1000);
    } catch {
      setAudioError(t('avatarStudio.micDenied'));
      setRecording(false);
    }
  };

  const selectedCharacter = useMemo(
    () => catalog.characters.find((c) => c.id === selectedCharacterId) ?? null,
    [catalog.characters, selectedCharacterId],
  );

  const hasPortraitSelected = Boolean(selectedCharacterId || uploadedPhoto?.id);
  const customAudioReady =
    speechMode === 'custom' &&
    Boolean(customAudioUpload?.id) &&
    narrationIngest?.status === 'ready';
  const aiScriptReady = speechMode === 'ai' && scriptText.trim().length >= 2;
  const hasSpeechReady = speechMode === 'custom' ? customAudioReady : aiScriptReady;

  const activeModelSpec = useMemo(() => {
    return (
      lipSyncModels.find((m) => m.id === lipsyncModel) ?? {
        ...getLipSyncModelSpec(lipsyncModel),
        credits_per_sec: getLipSyncModelSpec(lipsyncModel).defaultCreditsPerSec,
      }
    );
  }, [lipSyncModels, lipsyncModel]);

  const handleGenerateClip = async () => {
    setSubmitError(null);

    if (!hasPortraitSelected) {
      setSubmitError(t('avatarStudio.errorPortraitMissing'));
      return;
    }
    if (speechMode === 'ai' && !aiScriptReady) {
      setSubmitError(t('avatarStudio.errorScriptRequired'));
      return;
    }
    if (speechMode === 'custom' && !customAudioReady) {
      setSubmitError(t('uploads.voiceIngestNotReady'));
      return;
    }
    if (!consentConfirmed) {
      setConsentNudge(true);
      setSubmitError(t('wizard.lipsyncConsentRequired'));
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<{
        projectId: string;
        jobId: string;
        balance: CreditBalance;
      }>('/api/avatar-clips', {
        method: 'POST',
        timeoutMs: 60_000,
        body: JSON.stringify({
          request_id: requestIdRef.current,
          title: clipTitle.trim() || undefined,
          character_id: selectedCharacterId || null,
          avatar_upload_id: selectedCharacterId ? null : uploadedPhoto?.id ?? null,
          reel_language: reelLanguage,
          script_text: speechMode === 'ai' ? scriptText.trim() : '',
          lipsync_prompt: lipsyncPrompt.trim(),
          voice_id: voiceId,
          voice_speed: voiceSpeed,
          narration_source: speechMode,
          narration_upload_id: speechMode === 'custom' ? customAudioUpload?.id ?? null : null,
          narration_transcript:
            speechMode === 'custom' ? narrationTranscript.trim() : undefined,
          aspect_ratio: aspectRatio,
          captions_enabled: captionsEnabled,
          caption_preset: captionPreset,
          lipsync_model: lipsyncModel,
          lipsync_consent_confirmed: true,
          draft_id: autosave.draftId ?? undefined,
        }),
      });

      requestIdRef.current = makeRequestId();
      const convertedDraftId = autosave.draftId;
      autosave.markClearedOrConverted(true);
      if (convertedDraftId) {
        onDraftConverted?.(convertedDraftId);
      }
      autosave.resetForNextDraft();
      setScriptText('');
      setClipTitle('');
      setLipsyncPrompt('');
      setNarrationTranscript('');
      onBalanceChange(res.balance);
      setActiveClipId(res.projectId);
      void onProjectsRefresh();
      await loadClipDetail(res.projectId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        const needed = Number(err.data?.needed ?? quoteResp?.quote.total ?? 0);
        const available = Number(err.data?.available ?? balance.total);
        setSubmitError(
          t('avatarStudio.insufficientCredits', { needed, available }),
        );
      } else if (err instanceof ApiError) {
        setSubmitError(t(err.errorKey));
      } else {
        setSubmitError(t('errors.network'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegenerateClip = async () => {
    if (!activeClip) return;
    setRegenError(null);
    setRegenerating(true);
    try {
      const res = await apiFetch<{
        projectId: string;
        jobId: string;
        balance: CreditBalance;
      }>(`/api/avatar-clips/${encodeURIComponent(activeClip.id)}/regenerate`, {
        method: 'POST',
        timeoutMs: 60_000,
        body: JSON.stringify({
          lipsync_model: regenModel,
          lipsync_prompt: lipsyncPrompt.trim() || activeClip.lipsync_prompt || '',
          aspect_ratio: aspectRatio,
          captions_enabled: captionsEnabled,
          caption_preset: captionPreset,
        }),
      });
      onBalanceChange(res.balance);
      void onProjectsRefresh();
      await loadClipDetail(activeClip.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        const needed = Number(err.data?.needed ?? 0);
        const available = Number(err.data?.available ?? balance.total);
        setRegenError(t('avatarStudio.insufficientCredits', { needed, available }));
      } else {
        setRegenError(err instanceof ApiError ? t(err.errorKey) : t('pipeline.errorGeneric'));
      }
    } finally {
      setRegenerating(false);
    }
  };

  const handleDownloadMp4 = async () => {
    if (!activeClip) return;
    setDownloadingMp4(true);
    try {
      const blob = await apiFetchBlob(
        `/api/projects/${encodeURIComponent(activeClip.id)}/render/download`,
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safeName = (activeClip.title || 'talking-avatar')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48);
      a.download = `${safeName || 'talking-avatar'}.mp4`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch {
      // ignore or fallback
    } finally {
      setDownloadingMp4(false);
    }
  };

  const activeClipVideoUrl =
    activeClip?.rendered_video_url || activeClip?.scenes?.[0]?.lipsync_video_url || null;
  const activeClipProgressPct =
    activeClip?.job?.progress ?? activeClip?.job?.progress_pct ?? 12;
  const activeClipStepKey = activeClip?.job?.message_key ?? 'avatarStudio.stepValidate';

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3.5 min-w-0">
          <div className="w-11 h-11 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[#E5540A] dark:text-[#FF8C4C] flex items-center justify-center shrink-0">
            <AvatarSpeakIcon className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6] tracking-tight">
                {t('avatarStudio.title')}
              </h1>
              <span className="px-2 py-0.5 rounded-md bg-[#E5540A] text-white text-[11px] font-bold uppercase tracking-wide shrink-0">
                {t('home.newBadge')}
              </span>
            </div>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">{t('avatarStudio.subtitle')}</p>
          </div>
        </div>

        <div className="text-right shrink-0">
          <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('home.balanceLabel')}</p>
          <p className="font-display text-lg font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
            {balance.total.toLocaleString('en-US')} cr
          </p>
        </div>
      </div>

      {!lipSyncConfigured && (
        <div className="p-3.5 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C] flex items-center gap-2.5">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{t('wizard.lipsyncNotConfiguredNote')}</span>
        </div>
      )}

      {/* Main 12-column Studio Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN (7 cols): Avatar Builder + Unified Script & Model Prompt Box */}
        <div className="lg:col-span-7 space-y-6 min-w-0">
          {/* 1. Avatar Source Card */}
          <section className="bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('avatarStudio.sourceSectionTitle')}
              </h2>
              <SegmentedControl<AvatarSourceTab>
                value={sourceTab}
                onChange={setSourceTab}
                options={[
                  { value: 'choose', label: t('avatarStudio.tabChoose') },
                  { value: 'build', label: t('avatarStudio.tabBuild') },
                  { value: 'upload', label: t('avatarStudio.tabUpload') },
                ]}
              />
            </div>

            {savedUploadNotice && (
              <div className="p-3 rounded-xl bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] text-xs font-medium flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{savedUploadNotice}</span>
              </div>
            )}

            {sourceTab === 'choose' && (
              <div className="space-y-3">
                {catalog.characters.length === 0 ? (
                  <div className="p-6 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-center space-y-3">
                    <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('avatarStudio.noCharacters')}</p>
                    <SecondaryButton onClick={() => setSourceTab('build')}>
                      <UserPlus className="w-4 h-4" />
                      <span>{t('avatarStudio.tabBuild')}</span>
                    </SecondaryButton>
                  </div>
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-3">
                    {catalog.characters.map((char) => {
                      const active = selectedCharacterId === char.id;
                      const imgBroken = Boolean(failedCharImages[char.id]);
                      return (
                        <button
                          key={char.id}
                          type="button"
                          onClick={() => {
                            setSelectedCharacterId(char.id);
                            setUploadedPhoto(null);
                          }}
                          className={`group relative rounded-xl overflow-hidden border text-left transition-all ${
                            active
                              ? 'border-[#E5540A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                              : 'border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                          }`}
                        >
                          <div className="aspect-[3/4] bg-[#FAFAF9] dark:bg-[#1F1B18] flex items-center justify-center overflow-hidden">
                            {char.master_asset_url && !imgBroken ? (
                              <img
                                src={char.master_asset_url}
                                alt={char.name}
                                referrerPolicy="no-referrer"
                                onError={() =>
                                  setFailedCharImages((prev) => ({ ...prev, [char.id]: true }))
                                }
                                className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300"
                              />
                            ) : (
                              <User className="w-7 h-7 text-[#A8A29E] dark:text-[#78716C]" />
                            )}
                          </div>
                          <div className="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-black/75 via-black/35 to-transparent">
                            <p className="text-xs font-semibold text-white truncate">
                              {char.name}
                            </p>
                          </div>
                          {active && (
                            <span className="absolute top-2 right-2 w-5 h-5 rounded-full bg-[#E5540A] text-white flex items-center justify-center shadow-xs">
                              <Check className="w-3 h-3" />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                {selectedCharacter && (
                  <div className="p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center gap-3">
                    <div className="w-10 h-12 rounded-lg overflow-hidden bg-[#EAE7E3] dark:bg-[#2D2724] shrink-0 flex items-center justify-center">
                      {selectedCharacter.master_asset_url &&
                      !failedCharImages[selectedCharacter.id] ? (
                        <img
                          src={selectedCharacter.master_asset_url}
                          alt={selectedCharacter.name}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <User className="w-4 h-4 text-[#78716C] dark:text-[#B0A8A2]" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                        {selectedCharacter.name}
                      </p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] line-clamp-2">
                        {selectedCharacter.description_card}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}

            {sourceTab === 'build' && (
              <form onSubmit={(e) => void handleBuildAvatar(e)} className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SegmentedControl<AvatarBuildMode>
                    value={buildMode}
                    onChange={setBuildMode}
                    options={[
                      { value: 'prompt', label: t('avatarStudio.buildModePrompt') },
                      { value: 'guided', label: t('avatarStudio.buildModeGuided') },
                    ]}
                  />
                </div>

                {buildError && (
                  <div className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-xs font-medium flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{buildError}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <TextInput
                    id="av-build-name"
                    label={t('avatarStudio.avatarNameLabel')}
                    placeholder={t('avatarStudio.avatarNamePlaceholder')}
                    value={buildName}
                    onChange={(e) => setBuildName(e.target.value)}
                    required
                  />
                  <SelectField
                    id="av-build-style"
                    label={t('avatarStudio.avatarStyleLabel')}
                    value={buildStyleId}
                    onChange={(e) => setBuildStyleId(e.target.value)}
                  >
                    {catalog.styles.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.name}
                      </option>
                    ))}
                  </SelectField>
                </div>

                {buildMode === 'prompt' ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="av-build-prompt"
                        className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                      >
                        {t('avatarStudio.avatarPromptLabel')}
                      </label>
                      {buildPrompt.length > 0 && (
                        <button
                          type="button"
                          aria-label={t('prompt.clearPromptAria')}
                          onClick={() => {
                            setBuildPrompt('');
                            if (userId) clearLocalPrompt(userId, 'avatar', 'build');
                          }}
                          className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
                        >
                          {t('prompt.clearPrompt')}
                        </button>
                      )}
                    </div>
                    <TextArea
                      id="av-build-prompt"
                      placeholder={t('avatarStudio.avatarPromptPlaceholder')}
                      value={buildPrompt}
                      onChange={(e) => setBuildPrompt(e.target.value)}
                      rows={3}
                    />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <TextInput
                      id="av-build-age"
                      label={t('wizard.characterAge')}
                      value={buildAge}
                      onChange={(e) => setBuildAge(e.target.value)}
                    />
                    <TextInput
                      id="av-build-gender"
                      label={t('wizard.characterGender')}
                      value={buildGender}
                      onChange={(e) => setBuildGender(e.target.value)}
                    />
                    <TextInput
                      id="av-build-hair"
                      label={t('wizard.characterHair')}
                      value={buildHair}
                      onChange={(e) => setBuildHair(e.target.value)}
                    />
                    <TextInput
                      id="av-build-outfit"
                      label={t('wizard.characterOutfit')}
                      value={buildOutfit}
                      onChange={(e) => setBuildOutfit(e.target.value)}
                    />
                    <TextInput
                      id="av-build-mood"
                      label={t('wizard.characterMood')}
                      value={buildMood}
                      onChange={(e) => setBuildMood(e.target.value)}
                    />
                    <TextInput
                      id="av-build-sig"
                      label={t('wizard.characterSignature')}
                      value={buildSig}
                      onChange={(e) => setBuildSig(e.target.value)}
                    />
                  </div>
                )}

                <div className="flex justify-end">
                  <PrimaryButton type="submit" loading={buildingAvatar}>
                    {buildingAvatar ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>{t('avatarStudio.generatingAvatar')}</span>
                      </>
                    ) : (
                      <>
                        <UserPlus className="w-4 h-4" />
                        <span>{t('avatarStudio.generateAvatarBtn')}</span>
                      </>
                    )}
                  </PrimaryButton>
                </div>
              </form>
            )}

            {sourceTab === 'upload' && (
              <div className="space-y-4">
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('avatarStudio.uploadPhotoTitle')}
                  </p>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('avatarStudio.uploadPhotoHint')}</p>
                </div>

                <div className="space-y-2">
                  <label className="flex items-start gap-2.5 text-xs text-[#44403C] dark:text-[#D6CFC9] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={photoRightsConfirmed}
                      onChange={(e) => setPhotoRightsConfirmed(e.target.checked)}
                      className="mt-0.5 accent-[#E5540A]"
                    />
                    <span>{t('avatarStudio.uploadPhotoRights')}</span>
                  </label>

                  <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]">
                    <input
                      type="checkbox"
                      checked={trainingConsent}
                      onChange={(e) => setTrainingConsent(e.target.checked)}
                      className="mt-0.5 accent-[#E5540A]"
                    />
                    <span className="leading-snug">{t('uploads.trainingConsentLabel')}</span>
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <label
                    className={`inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] transition-colors ${
                      photoUploading
                        ? 'opacity-60 pointer-events-none'
                        : 'cursor-pointer hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810]'
                    }`}
                  >
                    {photoUploading ? (
                      <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                    ) : (
                      <Upload className="w-4 h-4 text-[#E5540A]" />
                    )}
                    <span>
                      {photoUploading
                        ? t('uploads.uploading', { pct: photoUploadPct })
                        : t('wizard.uploadImage')}
                    </span>
                    <input
                      ref={photoInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      className="hidden"
                      disabled={photoUploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handlePhotoFileChange(f);
                      }}
                    />
                  </label>
                </div>

                {photoUploadError && (
                  <div className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-xs font-medium flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{photoUploadError}</span>
                  </div>
                )}

                {uploadedPhoto && (
                  <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col sm:flex-row sm:items-center gap-4">
                    <div className="w-20 aspect-[3/4] rounded-xl overflow-hidden bg-[#1C1917] shrink-0">
                      <img
                        src={uploadedPhoto.url}
                        alt={uploadedPhoto.filename}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="flex-1 min-w-0 space-y-2.5">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-[#15803D] dark:text-[#4ADE80]">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>{t('avatarStudio.uploadPhotoSelected')}</span>
                      </div>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <div className="flex-1 min-w-0">
                          <TextInput
                            id="av-save-upload-name"
                            value={saveUploadName}
                            onChange={(e) => setSaveUploadName(e.target.value)}
                            placeholder={t('avatarStudio.avatarNamePlaceholder')}
                          />
                        </div>
                        <SecondaryButton
                          onClick={() => void handleSaveUploadedPhotoAsAvatar()}
                          disabled={savingUploadAvatar}
                        >
                          {savingUploadAvatar
                            ? t('avatarStudio.savingAvatar')
                            : t('avatarStudio.saveAvatarToLibrary')}
                        </SecondaryButton>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* 2. Unified Script / Audio & Model Prompt Box */}
          <section className="bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] rounded-2xl overflow-hidden">
            {/* Prompt Box Header */}
            <div className="px-5 py-4 border-b border-[#EAE7E3] dark:border-[#2D2724] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('avatarStudio.speechSectionTitle')}
                </h2>
                {draftSaveStatusLabel && (
                  <span className="text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                    {draftSaveStatusLabel}
                  </span>
                )}
              </div>
              <SegmentedControl<SpeechMode>
                value={speechMode}
                onChange={setSpeechMode}
                options={[
                  { value: 'ai', label: t('avatarStudio.tabTypeScript') },
                  { value: 'custom', label: t('avatarStudio.tabCustomAudio') },
                ]}
              />
            </div>

            {/* Prompt Box Body */}
            <div className="p-5 space-y-4">
              <TextInput
                id="av-clip-title"
                value={clipTitle}
                onChange={(e) => setClipTitle(e.target.value)}
                placeholder={t('avatarStudio.clipTitlePlaceholder')}
              />

              {speechMode === 'ai' ? (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <TextArea
                      id="av-script-text"
                      rows={4}
                      maxRows={10}
                      value={scriptText}
                      onChange={(e) => setScriptText(e.target.value)}
                      placeholder={t('avatarStudio.scriptPlaceholder')}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      <span className="tabular-nums font-medium">
                        {t('avatarStudio.estimatedDuration', {
                          seconds: estimatedSpeechSec,
                          cap: maxClipSec,
                        })}
                      </span>
                      <div className="flex items-center gap-3">
                        {scriptText.length > 0 && (
                          <button
                            type="button"
                            aria-label={t('prompt.clearPromptAria')}
                            onClick={() => {
                              setScriptText('');
                              if (userId) clearLocalPrompt(userId, 'avatar', 'script');
                            }}
                            className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
                          >
                            {t('prompt.clearPrompt')}
                          </button>
                        )}
                        {rawEstimatedWordSec > maxClipSec && (
                          <span className="text-[#B8420A] dark:text-[#FF8C4C] font-medium">
                            {t('avatarStudio.durationCappedHint', { cap: maxClipSec })}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Language, AI Voice & Pace Row */}
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                    <div className="sm:col-span-3">
                      <LanguagePicker
                        id="av-lang"
                        label={t('avatarStudio.languageLabel')}
                        languages={catalog.languages.filter((l) => l.active)}
                        value={reelLanguage}
                        onChange={setReelLanguage}
                        variant="field"
                      />
                    </div>
                    <div className="sm:col-span-6">
                      <div className="flex items-end gap-2">
                        <div className="flex-1 min-w-0">
                          <SelectField
                            id="av-voice"
                            label={t('avatarStudio.voiceLabel')}
                            value={voiceId}
                            onChange={(e) => setVoiceId(e.target.value)}
                          >
                            {voicesForLang.map((v) => {
                              const locked = onlyFreeCredits && v.tier === 'premium';
                              return (
                                <option key={v.id} value={v.id} disabled={locked}>
                                  {v.name} ({v.tier}){locked ? ' — Paid plan' : ''}
                                </option>
                              );
                            })}
                          </SelectField>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleToggleVoicePreview()}
                          disabled={previewLoading || !voiceId}
                          title={t('wizard.previewVoice')}
                          className="min-h-[44px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
                        >
                          {previewLoading ? (
                            <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                          ) : previewingVoice ? (
                            <Square className="w-3.5 h-3.5 text-[#E5540A]" />
                          ) : (
                            <Volume2 className="w-4 h-4 text-[#E5540A]" />
                          )}
                          <span>
                            {previewingVoice ? t('wizard.previewStop') : t('wizard.previewVoice')}
                          </span>
                        </button>
                      </div>
                    </div>
                    <div className="sm:col-span-3">
                      <SelectField
                        id="av-speed"
                        label={t('avatarStudio.speedLabel')}
                        value={String(voiceSpeed)}
                        onChange={(e) => setVoiceSpeed(Number(e.target.value))}
                      >
                        <option value="0.9">0.9x</option>
                        <option value="1">1.0x</option>
                        <option value="1.05">1.05x</option>
                        <option value="1.1">1.1x</option>
                      </SelectField>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center gap-3">
                    {recording ? (
                      <button
                        type="button"
                        onClick={stopRecording}
                        className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-[#DC2626] text-white text-sm font-semibold hover:bg-[#B91C1C]"
                      >
                        <Square className="w-4 h-4 fill-current" />
                        <span className="tabular-nums">
                          {t('avatarStudio.stopRecordingBtn', { seconds: recordingSec })}
                        </span>
                      </button>
                    ) : (
                      <SecondaryButton
                        onClick={() => void startRecording()}
                        disabled={audioUploading}
                      >
                        <Mic className="w-4 h-4 text-[#E5540A]" />
                        <span>{t('avatarStudio.recordAudioBtn')}</span>
                      </SecondaryButton>
                    )}

                    <label
                      className={`inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] transition-colors ${
                        audioUploading || recording
                          ? 'opacity-60 pointer-events-none'
                          : 'cursor-pointer hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810]'
                      }`}
                    >
                      {audioUploading ? (
                        <Loader2 className="w-4 h-4 animate-spin text-[#E5540A]" />
                      ) : (
                        <Upload className="w-4 h-4 text-[#E5540A]" />
                      )}
                      <span>
                        {audioUploading
                          ? t('uploads.uploading', { pct: audioUploadPct })
                          : t('avatarStudio.uploadAudioBtn')}
                      </span>
                      <input
                        ref={audioFileInputRef}
                        type="file"
                        accept={CUSTOM_NARRATION_CONFIG.acceptAttribute}
                        className="hidden"
                        disabled={audioUploading || recording}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void handleAudioFilePicked(f);
                        }}
                      />
                    </label>
                  </div>

                  {audioError && (
                    <div className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-xs font-medium flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{audioError}</span>
                    </div>
                  )}

                  {narrationIngest &&
                    (narrationIngest.status === 'pending' ||
                      narrationIngest.status === 'processing') && (
                      <div className="p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#6B6560] dark:text-[#B0A8A2] flex items-center gap-2">
                        <Loader2 className="w-4 h-4 animate-spin text-[#E5540A] shrink-0" />
                        <span>{t('avatarStudio.audioProcessing')}</span>
                      </div>
                    )}

                  {narrationIngest?.status === 'ready' && (
                    <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#15803D] dark:text-[#4ADE80] tabular-nums">
                          <CheckCircle2 className="w-4 h-4 shrink-0" />
                          <span>
                            {t('avatarStudio.audioReadySummary', {
                              seconds: Math.max(
                                1,
                                Math.round(narrationIngest.duration_ms / 1000),
                              ),
                            })}
                          </span>
                        </span>
                        {narrationIngest.duration_ms > maxClipSec * 1000 && (
                          <span className="text-xs font-medium text-[#B8420A] dark:text-[#FF8C4C]">
                            {t('avatarStudio.durationCappedHint', { cap: maxClipSec })}
                          </span>
                        )}
                      </div>

                      {narrationIngest.audio_url && (
                        <audio controls src={narrationIngest.audio_url} className="w-full h-9" />
                      )}

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor="av-custom-transcript"
                            className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                          >
                            {t('avatarStudio.transcriptEditLabel')}
                          </label>
                          {narrationTranscript.length > 0 && (
                            <button
                              type="button"
                              aria-label={t('prompt.clearPromptAria')}
                              onClick={() => {
                                transcriptTouchedRef.current = true;
                                setNarrationTranscript('');
                                if (userId) clearLocalPrompt(userId, 'avatar', 'transcript');
                              }}
                              className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2"
                            >
                              {t('prompt.clearPrompt')}
                            </button>
                          )}
                        </div>
                        <TextArea
                          id="av-custom-transcript"
                          value={narrationTranscript}
                          onChange={(e) => {
                            transcriptTouchedRef.current = true;
                            setNarrationTranscript(e.target.value);
                          }}
                          rows={2}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Delivery / Expression Cue */}
              <TextInput
                id="av-lipsync-cue"
                label={t('avatarStudio.expressionCueLabel')}
                placeholder={t('avatarStudio.expressionCuePlaceholder')}
                value={lipsyncPrompt}
                onChange={(e) => setLipsyncPrompt(e.target.value)}
              />
            </div>

            {/* IN-PROMPT BOTTOM TOOLBAR: Select Lip-Sync Model + Format + Captions directly inside the Prompt Box */}
            <div className="bg-[#FAFAF9] dark:bg-[#1F1B18] border-t border-[#EAE7E3] dark:border-[#2D2724] p-5 space-y-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('avatarStudio.modelSelectorLabel')}
                  </span>
                  <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                    {activeModelSpec.summary} · {activeModelSpec.bestFor}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {lipSyncModels.map((model) => {
                    const selected = model.id === lipsyncModel;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        onClick={() => setLipsyncModel(model.id)}
                        className={`p-3 rounded-xl border text-left transition-all flex items-center justify-between gap-3 ${
                          selected
                            ? 'bg-white dark:bg-[#171412] border-[#E5540A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                            : 'bg-white/75 dark:bg-[#171412]/80 border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-bold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                              {model.shortLabel}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] text-[10px] font-semibold shrink-0">
                              {model.badge}
                            </span>
                          </div>
                          <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] truncate mt-0.5">
                            {model.bestFor}
                          </p>
                        </div>
                        <span className="text-xs font-bold tabular-nums text-[#E5540A] dark:text-[#FF8C4C] shrink-0">
                          {model.credits_per_sec} cr/s
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Inline Format & Captions Row inside Prompt Box */}
              <div className="flex flex-wrap items-center gap-4 pt-1 border-t border-[#EAE7E3] dark:border-[#2D2724]">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('avatarStudio.aspectLabel')}
                  </span>
                  <SegmentedControl<AspectRatio>
                    value={aspectRatio}
                    onChange={setAspectRatio}
                    options={[
                      { value: '9:16', label: '9:16' },
                      { value: '16:9', label: '16:9' },
                    ]}
                  />
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('avatarStudio.captionsLabel')}
                  </span>
                  <SegmentedControl<'on' | 'off'>
                    value={captionsEnabled ? 'on' : 'off'}
                    onChange={(v) => setCaptionsEnabled(v === 'on')}
                    options={[
                      { value: 'on', label: t('avatarStudio.captionsOn') },
                      { value: 'off', label: t('avatarStudio.captionsOff') },
                    ]}
                  />
                </div>

                {captionsEnabled && (
                  <div className="min-w-[150px]">
                    <select
                      aria-label={t('wizard.captionStyleLabel')}
                      value={captionPreset}
                      onChange={(e) => setCaptionPreset(e.target.value as CaptionPreset)}
                      className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] focus:outline-none focus:border-[#E5540A]"
                    >
                      {CAPTION_PRESETS.map((preset) => (
                        <option key={preset} value={preset}>
                          {t(CAPTION_PRESET_LABELS[preset])}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {/* Quote + Generate Footer */}
              <div className="pt-3 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                {quoteResp && (
                  <div className="p-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                        {quoteResp.quote.lines?.map((line) => (
                          <span key={line.key} className="tabular-nums">
                            {line.label}: <strong className="text-[#1C1917] dark:text-[#FAF8F6]">{line.credits}</strong>
                          </span>
                        ))}
                      </div>
                      <span className="font-display text-sm font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6] shrink-0">
                        {quoteLoading ? '...' : t('avatarStudio.quoteBreakdown', { total: quoteResp.quote.total })}
                      </span>
                    </div>
                    {quoteResp.onlyFreeCredits && (
                      <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('avatarStudio.quoteFreeWatermarked')}
                      </p>
                    )}
                    {isAdmin && quoteResp.admin_cost_estimate && (
                      <p className="text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                        Admin est: ${quoteResp.admin_cost_estimate.estimated_api_cost_usd.toFixed(4)} ·{' '}
                        {formatXaf(quoteResp.admin_cost_estimate.estimated_revenue_xaf)} rev ·{' '}
                        {quoteResp.admin_cost_estimate.estimated_margin_pct}% margin
                      </p>
                    )}
                  </div>
                )}

                {submitError && (
                  <div
                    role="alert"
                    className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-xs font-medium flex items-center justify-between gap-3"
                  >
                    <span className="inline-flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{submitError}</span>
                    </span>
                    {quoteResp && !quoteResp.allowed && (
                      <button
                        type="button"
                        onClick={onGoCredits}
                        className="text-xs font-bold underline shrink-0"
                      >
                        {t('home.buyCredits')}
                      </button>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3">
                  {quoteResp && quoteResp.blockedReason === 'insufficient_credits' ? (
                    <SecondaryButton onClick={onGoCredits}>
                      <span>{t('home.buyCredits')}</span>
                    </SecondaryButton>
                  ) : (
                    <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('wizard.lipsyncCapNote', { cap: maxClipSec })}
                    </span>
                  )}

                  <PrimaryButton
                    onClick={() => void handleGenerateClip()}
                    disabled={
                      submitting ||
                      !hasPortraitSelected ||
                      !hasSpeechReady
                    }
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>{t('avatarStudio.generatingClipBtn')}</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-4 h-4" />
                        <span>
                          {quoteResp
                            ? `${t('avatarStudio.generateClipBtn')} (${quoteResp.quote.total} cr)`
                            : t('avatarStudio.generateClipBtn')}
                        </span>
                      </>
                    )}
                  </PrimaryButton>
                </div>
              </div>
            </div>
          </section>

          {/* Rights & Model Training Consent (outside below prompt box) */}
          <div
            className={`rounded-2xl px-4 py-3.5 border transition-colors space-y-2.5 ${
              (consentNudge && !consentConfirmed) || (speechMode === 'custom' && audioRightsNudge && !audioRightsConfirmed)
                ? 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#FF6A1A]'
                : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724]'
            }`}
          >
            {speechMode === 'custom' && (
              <div className="space-y-1">
                <label className="flex items-start gap-2.5 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={audioRightsConfirmed}
                    onChange={(e) => {
                      setAudioRightsConfirmed(e.target.checked);
                      if (e.target.checked) {
                        setAudioRightsNudge(false);
                        setAudioError(null);
                      }
                    }}
                    className="mt-0.5 accent-[#E5540A]"
                  />
                  <span className="leading-snug">{t('avatarStudio.audioRightsLabel')}</span>
                </label>
                {audioRightsNudge && !audioRightsConfirmed && (
                  <p className="text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C] pl-6">
                    {t('uploads.rightsRequired')}
                  </p>
                )}
              </div>
            )}

            <div className={`space-y-1 ${speechMode === 'custom' ? 'pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]' : ''}`}>
              <label className="flex items-start gap-2.5 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
                <input
                  type="checkbox"
                  checked={consentConfirmed}
                  onChange={(e) => {
                    setConsentConfirmed(e.target.checked);
                    if (e.target.checked) {
                      setConsentNudge(false);
                      if (submitError === t('wizard.lipsyncConsentRequired')) {
                        setSubmitError(null);
                      }
                    }
                  }}
                  className="mt-0.5 accent-[#E5540A]"
                />
                <span className="leading-snug">{t('avatarStudio.consentLabel')}</span>
              </label>
              {consentNudge && !consentConfirmed && (
                <p className="text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C] pl-6">
                  {t('avatarStudio.consentNeededHint')}
                </p>
              )}
            </div>

            <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]">
              <input
                type="checkbox"
                checked={trainingConsent}
                onChange={(e) => setTrainingConsent(e.target.checked)}
                className="mt-0.5 accent-[#E5540A]"
              />
              <span className="leading-snug">{t('uploads.trainingConsentLabel')}</span>
            </label>
          </div>
        </div>

        {/* RIGHT COLUMN (5 cols): Preview & Export + Recent Talking Avatar Clips */}
        <div className="lg:col-span-5 space-y-6 min-w-0">
          {/* Preview & Export Card */}
          <section className="bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('avatarStudio.previewTitle')}
              </h2>
              {activeClip && (
                <span className="text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                  {activeClip.aspect_ratio ?? '9:16'} ·{' '}
                  {getLipSyncModelSpec(activeClip.lipsync_model).shortLabel}
                </span>
              )}
            </div>

            {!activeClip && !loadingClip && (
              <div className="p-6 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-center space-y-2.5">
                <div className="w-11 h-11 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#E5540A] dark:text-[#FF8C4C] mx-auto flex items-center justify-center">
                  <AvatarSpeakIcon className="w-5 h-5" />
                </div>
                <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('avatarStudio.previewEmptyTitle')}
                </p>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                  {t('avatarStudio.previewEmptyBody')}
                </p>
              </div>
            )}

            {loadingClip && !activeClip && (
              <div className="p-8 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#E5540A]" />
              </div>
            )}

            {activeClip && (
              <div className="space-y-4">
                <div className="space-y-1">
                  <p className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                    {activeClip.title}
                  </p>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                    {activeClip.length_tier}s · {activeClip.credits_final} cr · {activeClip.status}
                  </p>
                </div>

                {activeClip.status === 'creating' && (
                  <div className="p-5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                    <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                      <span className="inline-flex items-center gap-2">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>{t(activeClipStepKey)}</span>
                      </span>
                      <span className="font-mono tabular-nums">{activeClipProgressPct}%</span>
                    </div>
                    <div className="h-2 rounded-full bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden">
                      <div
                        className="h-full bg-[#FF6A1A] transition-all duration-500"
                        style={{ width: `${activeClipProgressPct}%` }}
                      />
                    </div>
                  </div>
                )}

                {activeClip.status === 'failed' && (
                  <div className="p-3.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/20 text-[#DC2626] dark:text-[#F87171] text-xs font-medium space-y-1">
                    <div className="flex items-center gap-2 font-semibold">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>
                        {activeClip.job?.error_key
                          ? t(activeClip.job.error_key)
                          : t('avatarStudio.lipsyncFailed')}
                      </span>
                    </div>
                    <p>{t('avatarStudio.failedNotice')}</p>
                  </div>
                )}

                {activeClip.status === 'ready' && activeClipVideoUrl && (
                  <div className="space-y-3">
                    <div
                      className={`rounded-xl overflow-hidden bg-[#1C1917] mx-auto ${
                        activeClip.aspect_ratio === '16:9'
                          ? 'aspect-video w-full'
                          : 'aspect-[9/16] max-h-[460px]'
                      }`}
                    >
                      <video
                        key={activeClipVideoUrl}
                        src={activeClipVideoUrl}
                        poster={activeClip.thumbnail_url || undefined}
                        controls
                        playsInline
                        className="w-full h-full object-contain"
                      />
                    </div>

                    {activeClip.scenes?.[0]?.lipsync_status === 'fallback' && (
                      <div className="p-3 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs text-[#B8420A] dark:text-[#FF8C4C]">
                        {t('wizard.lipsyncFallbackNotice')}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2.5">
                      <PrimaryButton
                        onClick={() => void handleDownloadMp4()}
                        disabled={downloadingMp4}
                        className="flex-1"
                      >
                        {downloadingMp4 ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Download className="w-4 h-4" />
                        )}
                        <span>{t('avatarStudio.downloadMp4')}</span>
                      </PrimaryButton>
                      <SecondaryButton onClick={() => onOpenProject(activeClip)}>
                        <ExternalLink className="w-4 h-4" />
                        <span>{t('avatarStudio.openInStudio')}</span>
                      </SecondaryButton>
                    </div>
                  </div>
                )}

                {/* Regenerate with another model */}
                {activeClip.status !== 'creating' && (
                  <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5">
                    <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('avatarStudio.regenerateHeading')}
                    </p>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <div className="flex-1 min-w-0">
                        <select
                          aria-label={t('avatarStudio.modelSelectorLabel')}
                          value={regenModel}
                          onChange={(e) => setRegenModel(e.target.value as LipSyncModelId)}
                          className="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] focus:outline-none focus:border-[#E5540A]"
                        >
                          {lipSyncModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.shortLabel} ({m.credits_per_sec} cr/s)
                            </option>
                          ))}
                        </select>
                      </div>
                      <SecondaryButton
                        onClick={() => void handleRegenerateClip()}
                        disabled={regenerating}
                      >
                        {regenerating ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <RefreshCw className="w-4 h-4" />
                        )}
                        <span>{t('avatarStudio.regenerateBtn')}</span>
                      </SecondaryButton>
                    </div>
                    {regenError && (
                      <p className="text-xs font-medium text-[#DC2626] dark:text-[#F87171]">{regenError}</p>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Recent Talking Avatar Clips */}
          <section className="bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] rounded-2xl p-5 space-y-3.5">
            <h2 className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('avatarStudio.recentClipsTitle')}
            </h2>

            {avatarProjects.length === 0 ? (
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('avatarStudio.recentClipsEmpty')}</p>
            ) : (
              <div className="space-y-2.5">
                {avatarProjects.slice(0, 8).map((clip) => {
                  const selected = clip.id === activeClipId;
                  const modelLabel = clip.lipsync_model
                    ? getLipSyncModelSpec(clip.lipsync_model).shortLabel
                    : '';
                  return (
                    <button
                      key={clip.id}
                      type="button"
                      onClick={() => setActiveClipId(clip.id)}
                      className={`w-full p-2.5 rounded-xl border text-left flex items-center gap-3 transition-colors ${
                        selected
                          ? 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#E5540A]'
                          : 'bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                      }`}
                    >
                      <div className="w-11 h-14 rounded-lg overflow-hidden bg-[#1C1917] shrink-0 flex items-center justify-center">
                        {clip.thumbnail_url ? (
                          <img
                            src={clip.thumbnail_url}
                            alt={clip.title}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <Film className="w-4 h-4 text-white/60" />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {clip.title}
                        </p>
                        <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] truncate tabular-nums mt-0.5">
                          {[
                            clip.length_tier > 90
                              ? formatDurationSeconds(clip.length_tier * 1000)
                              : `${clip.length_tier}s`,
                            clip.aspect_ratio ?? '9:16',
                            modelLabel,
                            clip.status,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
