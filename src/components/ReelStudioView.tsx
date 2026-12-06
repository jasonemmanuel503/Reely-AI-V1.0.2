import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Flag,
  Loader2,
  Mic,
  Palette,
  PauseCircle,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus.ts';
import { ApiError, apiFetch, getAuthToken, saveScenesBulk, updateSceneCaptionPreset } from '../lib/api.ts';
import { CAPTION_PRESET_OPTIONS, getEffectiveCaptionPreset } from '../lib/captions.ts';
import { t } from '../lib/i18n.ts';
import { DEFAULT_CAPTION_FONT, normalizeCaptionFont } from '../shared/renderSpec.ts';
import { CaptionFontPicker } from './CaptionFontPicker.tsx';
import { CaptionStylePicker } from './CaptionStylePicker.tsx';
import { VoicePicker } from './VoicePicker.tsx';
import {
  computeCombinedSceneTransform,
  DEFAULT_SCENE_EFFECTS,
  getAtmosphereImageFilter,
  getAtmosphereVignetteBackground,
  getNoiseGridDimensions,
  NOISE_COLOR_SWATCHES,
  normalizeHexColor,
  normalizeSceneEffects,
  renderNoiseToCanvas,
  type SceneEffectValues,
} from '../lib/sceneEffects.ts';
import { formatDurationSeconds, getRenderCreditCost } from '../shared/credits.ts';
import { clampSfxSceneDurationSec } from '../shared/reelAddonsPricing.ts';
import type {
  AddonsCatalogConfig,
  AspectRatio,
  BillingReturnOutcome,
  BulkSceneUpdateItem,
  CaptionPreset,
  CreditBalance,
  JobItem,
  Language,
  LipSyncCatalogConfig,
  LipSyncModelId,
  MotionPreset,
  MusicTrack,
  NarrationSource,
  ProjectItem,
  SceneItem,
  StudioActionPayload,
  TransitionPreset,
  UpgradeReason,
  VoiceFeedbackPayload,
  VoiceItem,
  VoiceProvider,
} from '../shared/types.ts';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { ReelPlayer } from './ReelPlayer.tsx';
import {
  ExpandedImageOverlay,
  getMotionPickerOptions,
  getTransitionPickerOptions,
  isSceneDirty,
  MAX_NARRATION_CHARS,
  normalizeNarrationForCompare,
  SceneCard,
  type SceneDraft,
} from './SceneEditorCard.tsx';
import { UpgradePromptModal } from './UpgradePromptModal.tsx';
import { OptionPickerOverlay } from './ui/OptionPicker.tsx';
import {
  FancySlider,
  ModalSheet,
  PrimaryButton,
  SecondaryButton,
  SegmentedControl,
  SelectField,
  TextInput,
} from './ui/Primitives.tsx';
import { Toast, type ToastData } from './ui/Toast.tsx';

const SceneEffectThumb: React.FC<{
  imageUrl: string;
  imageError?: boolean;
  isStopped?: boolean;
  alt: string;
  aspectRatio?: AspectRatio;
  motionPreset: MotionPreset;
  effects: SceneEffectValues;
}> = ({ imageUrl, imageError, isStopped, alt, aspectRatio = '9:16', motionPreset, effects }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const noiseDims = getNoiseGridDimensions(aspectRatio);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    renderNoiseToCanvas(ctx, canvas.width, canvas.height, effects, 17);
  }, [
    effects.noise_enabled,
    effects.noise_color,
    effects.noise_size,
    effects.noise_intensity,
    noiseDims.width,
    noiseDims.height,
  ]);

  const filterCss = getAtmosphereImageFilter(effects.noise_atmosphere);
  const vignetteCss = getAtmosphereVignetteBackground(effects.noise_atmosphere);
  const transformCss = computeCombinedSceneTransform({
    preset: motionPreset,
    progress: 0,
    timeSec: 0,
    shakeEnabled: effects.shake_enabled,
    shakeIntensity: effects.shake_intensity,
  });

  return (
    <div
      className={`relative rounded-xl overflow-hidden bg-[#1C1917] border border-[#EAE7E3] dark:border-[#2D2724] shrink-0 ${
        aspectRatio === '16:9' ? 'w-36 aspect-video' : 'w-24 aspect-[9/16]'
      }`}
    >
      {imageUrl && !imageError ? (
        <>
          <img
            src={imageUrl}
            alt={alt}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover"
            style={{ filter: filterCss, transform: transformCss }}
          />
          {vignetteCss !== 'none' && (
            <div
              className="pointer-events-none absolute inset-0"
              style={{ background: vignetteCss }}
            />
          )}
          <canvas
            ref={canvasRef}
            width={noiseDims.width}
            height={noiseDims.height}
            className="pointer-events-none absolute inset-0 w-full h-full"
            style={{
              opacity: effects.noise_enabled ? effects.noise_opacity / 100 : 0,
              imageRendering: 'pixelated',
            }}
          />
        </>
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center p-2 text-center text-red-300 gap-1">
          {isStopped ? (
            <PauseCircle className="w-5 h-5 text-amber-300" />
          ) : (
            <AlertCircle className="w-5 h-5" />
          )}
          <span className="text-[10px] leading-tight text-white/85">
            {isStopped ? t('reel.sceneImageStopped') : t('reel.sceneImageFailed')}
          </span>
        </div>
      )}
    </div>
  );
};

const ToggleSwitch: React.FC<{
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}> = ({ id, label, checked, onChange }) => (
  <button
    id={id}
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
      checked
        ? 'bg-[#E5540A] border-[#E5540A]'
        : 'bg-[#EAE7E3] dark:bg-[#2D2724] border-[#D6D3CE] dark:border-[#443C38]'
    }`}
  >
    <span
      className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
        checked ? 'translate-x-5.5' : 'translate-x-0.5'
      }`}
    />
  </button>
);

export const ReelStudioView: React.FC<{
  projectId: string;
  musicTracks: MusicTrack[];
  voices?: VoiceItem[];
  languages?: Language[];
  prices: Record<string, number>;
  lipsyncConfig?: LipSyncCatalogConfig;
  addonsConfig?: AddonsCatalogConfig;
  onBack: () => void;
  onDeleted: () => void;
  onBalanceChange: (b: CreditBalance) => void;
  onRequestUpgrade?: (
    payload: StudioActionPayload,
    reason: UpgradeReason,
    needed?: number,
    available?: number
  ) => Promise<void>;
  pendingStudioAction?: StudioActionPayload | null;
  onConsumePendingAction?: () => void;
  upgradeBanner?: BillingReturnOutcome | null;
  onDismissBanner?: () => void;
  onResumed?: (projectId: string) => void;
}> = ({
  projectId,
  musicTracks,
  voices = [],
  languages = [],
  prices,
  lipsyncConfig,
  addonsConfig,
  onBack,
  onDeleted,
  onBalanceChange,
  onRequestUpgrade,
  pendingStudioAction = null,
  onConsumePendingAction,
  upgradeBanner = null,
  onDismissBanner,
  onResumed,
}) => {
  const isOnline = useOnlineStatus();
  const pickerDialogId = useId();
  const [project, setProject] = useState<(ProjectItem & { music_audio_url?: string }) | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [tab, setTab] = useState<'preview' | 'scenes' | 'details'>('preview');
  const [sceneDrafts, setSceneDrafts] = useState<Record<string, SceneDraft>>({});
  const [savingAll, setSavingAll] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [failedSceneIds, setFailedSceneIds] = useState<Set<string>>(() => new Set());
  const [openPicker, setOpenPicker] = useState<{
    sceneId: string;
    field: 'motion' | 'transition';
  } | null>(null);
  const [expandedImage, setExpandedImage] = useState<{ url: string; alt: string } | null>(null);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);
  const [stickyBarEntered, setStickyBarEntered] = useState(false);
  const [projectEffects, setProjectEffects] = useState<SceneEffectValues>(DEFAULT_SCENE_EFFECTS);
  const [effectsPanelOpenMobile, setEffectsPanelOpenMobile] = useState(false);
  const [effectsSaveState, setEffectsSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [activeSceneId, setActiveSceneId] = useState<string>('');
  const [captionPickerState, setCaptionPickerState] = useState<{
    sceneId: string;
    scope: 'all' | 'scene';
  } | null>(null);
  const [savingCaption, setSavingCaption] = useState(false);
  const [regenSceneId, setRegenSceneId] = useState<string | null>(null);
  const [regenVoiceSceneId, setRegenVoiceSceneId] = useState<string | null>(null);
  const [regenSfxSceneId, setRegenSfxSceneId] = useState<string | null>(null);
  const [regenLipSyncSceneId, setRegenLipSyncSceneId] = useState<string | null>(null);
  const [voiceFeedbackRating, setVoiceFeedbackRating] = useState<'up' | 'down' | null>(null);
  const [voiceFeedbackComment, setVoiceFeedbackComment] = useState('');
  const [voiceFeedbackBusy, setVoiceFeedbackBusy] = useState(false);
  const [voiceFeedbackSent, setVoiceFeedbackSent] = useState(false);
  const [resumingStopped, setResumingStopped] = useState(false);
  const [confirmResumeExtraCost, setConfirmResumeExtraCost] = useState<number | null>(null);
  const [startingRender, setStartingRender] = useState(false);
  const [downloadingMp4, setDownloadingMp4] = useState(false);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportReason, setReportReason] = useState('');
  const [reportSent, setReportSent] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [upgradeModal, setUpgradeModal] = useState<{
    reason: UpgradeReason;
    payload: StudioActionPayload;
    needed: number;
    available: number;
  } | null>(null);
  const [upgradeBusy, setUpgradeBusy] = useState(false);

  // Add voice modal state for "no voice" reels
  const [addVoiceOpen, setAddVoiceOpen] = useState(false);
  const [addVoiceLanguage, setAddVoiceLanguage] = useState('en');
  const [addVoiceId, setAddVoiceId] = useState('');
  const [addVoiceProvider, setAddVoiceProvider] = useState<VoiceProvider>('gemini');
  const [addVoicePremiumId, setAddVoicePremiumId] = useState<string | null>(null);
  const [addVoiceSpeed, setAddVoiceSpeed] = useState(1.0);
  const [addVoiceEnableCaptions, setAddVoiceEnableCaptions] = useState(true);
  const [addVoiceRenderAfter, setAddVoiceRenderAfter] = useState(true);
  const [addVoiceBusy, setAddVoiceBusy] = useState(false);
  const [addVoiceQuoteLoading, setAddVoiceQuoteLoading] = useState(false);
  const [addVoiceQuote, setAddVoiceQuote] = useState<{
    voiceCredits: number;
    renderCredits: number;
    totalCredits: number;
    sceneCount: number;
  } | null>(null);

  const sceneDraftsRef = useRef<Record<string, SceneDraft>>(sceneDrafts);
  sceneDraftsRef.current = sceneDrafts;
  const projectRef = useRef<(ProjectItem & { music_audio_url?: string }) | null>(project);
  projectRef.current = project;
  const sceneCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const pickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const expandTriggerRef = useRef<HTMLButtonElement | null>(null);
  const toastCounterRef = useRef(0);
  const dirtyEffectsRef = useRef(false);
  const saveDebounceRef = useRef<number | null>(null);
  const savedFadeRef = useRef<number | null>(null);
  const resumedActionRef = useRef(false);

  const showNotice = useCallback(
    (
      type: 'ok' | 'err',
      text: string,
      opts?: { actionLabel?: string; onAction?: () => void }
    ) => {
      toastCounterRef.current += 1;
      setToast({
        id: toastCounterRef.current,
        type,
        text,
        actionLabel: opts?.actionLabel,
        onAction: opts?.onAction,
      });
    },
    []
  );

  const dismissToast = useCallback(() => {
    setToast(null);
  }, []);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const data = await apiFetch<ProjectItem & { music_audio_url?: string }>(
        `/api/projects/${projectId}`
      );
      setProject(data);

      if (!dirtyEffectsRef.current) {
        setProjectEffects(normalizeSceneEffects(data.scenes?.[0]));
      }

      setActiveSceneId((prev) => {
        if (prev && (data.scenes ?? []).some((s) => s.id === prev)) return prev;
        return data.scenes?.[0]?.id ?? '';
      });
    } catch {
      setLoadError(true);
    }
  }, [projectId]);

  useEffect(() => {
    setSceneDrafts({});
    setFailedSceneIds(new Set());
    setConfirmDiscard(false);
    setOpenPicker(null);
    setExpandedImage(null);
    setPendingLeaveAction(null);
    setVoiceFeedbackRating(null);
    setVoiceFeedbackComment('');
    setVoiceFeedbackSent(false);
    dirtyEffectsRef.current = false;
    setEffectsSaveState('idle');
    resumedActionRef.current = false;
    void load();
    return () => {
      if (saveDebounceRef.current) window.clearTimeout(saveDebounceRef.current);
      if (savedFadeRef.current) window.clearTimeout(savedFadeRef.current);
    };
  }, [load]);

  const computeSceneVoiceCost = useCallback(
    (sc: SceneItem): number => {
      const durationSec = Math.max(1, Math.ceil((sc.duration_ms || 3500) / 1000));
      const rate = prices.voice_standard_per_sec ?? 0.5;
      return Math.max(1, Math.ceil(durationSec * rate));
    },
    [prices]
  );

  const computeSceneSfxCost = useCallback(
    (sc: SceneItem): number => {
      const maxSec = addonsConfig?.sfx_seconds_per_scene ?? 4;
      const rate = addonsConfig?.sfx_credits_per_sec ?? 0.5;
      const minCredits = addonsConfig?.sfx_min_credits ?? 1;
      const sfxDur = clampSfxSceneDurationSec(Math.max(0.5, (sc.duration_ms || 3500) / 1000), maxSec);
      return Math.max(minCredits, Math.ceil(sfxDur * rate));
    },
    [addonsConfig]
  );

  const handleRegenerate = useCallback(
    async (
      sceneId: string,
      opts: { regenerateVisual: boolean; regenerateVoice: boolean; narrationOverride?: string }
    ) => {
      const currProject = projectRef.current;
      if (!currProject) return;
      if (opts.regenerateVisual) setRegenSceneId(sceneId);
      if (opts.regenerateVoice) setRegenVoiceSceneId(sceneId);
      const serverNarration =
        currProject.scenes?.find((s) => s.id === sceneId)?.narration_text ?? '';
      const rawNarration =
        opts.narrationOverride ??
        sceneDraftsRef.current[sceneId]?.narration_text ??
        serverNarration;
      const narration = normalizeNarrationForCompare(rawNarration).slice(0, MAX_NARRATION_CHARS);
      try {
        const res = await apiFetch<{ balance: CreditBalance }>(
          `/api/projects/${currProject.id}/scenes/${sceneId}/regenerate`,
          {
            method: 'POST',
            timeoutMs: 120_000,
            body: JSON.stringify({
              narration_text: narration || undefined,
              regenerate_visual: opts.regenerateVisual,
              regenerate_voice: opts.regenerateVoice,
            }),
          }
        );
        setSceneDrafts((prev) => {
          const existing = prev[sceneId];
          if (!existing || existing.narration_text === undefined) return prev;
          const next = { ...prev };
          const updatedSceneDraft: SceneDraft = { ...existing };
          delete updatedSceneDraft.narration_text;
          if (
            updatedSceneDraft.sfx_prompt === undefined &&
            updatedSceneDraft.motion_preset === undefined &&
            updatedSceneDraft.transition_preset === undefined
          ) {
            delete next[sceneId];
          } else {
            next[sceneId] = updatedSceneDraft;
          }
          return next;
        });
        onBalanceChange(res.balance);
        await load();
        showNotice('ok', t('reel.sceneSaved'));
      } catch (err) {
        if (err instanceof ApiError && err.status === 402) {
          const reason: UpgradeReason = opts.regenerateVoice
            ? 'regenerate_voice'
            : 'regenerate_scene';
          setUpgradeModal({
            reason,
            needed: Number(err.data.needed ?? 0),
            available: Number(err.data.available ?? 0),
            payload: {
              projectId: currProject.id,
              action: opts.regenerateVoice ? 'regenerate_voice' : 'regenerate_scene',
              sceneId,
              narrationText: narration,
              regenerateVisual: opts.regenerateVisual,
              regenerateVoice: opts.regenerateVoice,
            },
          });
        } else {
          showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
        }
      } finally {
        setRegenSceneId(null);
        setRegenVoiceSceneId(null);
      }
    },
    [onBalanceChange, load, showNotice]
  );

  const handleRegenerateLipSync = useCallback(
    async (sceneId: string, modelId: LipSyncModelId, consentConfirmed: boolean) => {
      const currProject = projectRef.current;
      if (!currProject) return;
      setRegenLipSyncSceneId(sceneId);
      try {
        const res = await apiFetch<{
          ok: boolean;
          cost: number;
          duration_s: number;
          model_id: LipSyncModelId;
          balance: CreditBalance;
        }>(`/api/projects/${currProject.id}/scenes/${sceneId}/lipsync/regenerate`, {
          method: 'POST',
          timeoutMs: 180_000,
          body: JSON.stringify({
            lipsync_model: modelId,
            consent_confirmed: consentConfirmed,
          }),
        });
        onBalanceChange(res.balance);
        await load();
        showNotice('ok', t('reel.lipsyncGeneratedNotice', { cost: res.cost }));
      } catch (err) {
        if (err instanceof ApiError && err.status === 402) {
          setUpgradeModal({
            reason: 'regenerate_lipsync',
            needed: Number(err.data.needed ?? 0),
            available: Number(err.data.available ?? 0),
            payload: {
              projectId: currProject.id,
              action: 'regenerate_lipsync',
              sceneId,
              lipsyncModel: modelId,
            },
          });
        } else if (err instanceof ApiError) {
          if (err.data?.balance) {
            onBalanceChange(err.data.balance as CreditBalance);
          }
          await load();
          const fallbackReason =
            typeof err.data?.fallbackReason === 'string' ? err.data.fallbackReason : '';
          if (fallbackReason) {
            showNotice(
              'err',
              t('reel.lipsyncRefundedNotice', {
                refunded: Number(err.data?.refunded ?? 0),
                reason: fallbackReason,
              })
            );
          } else {
            showNotice('err', t(err.errorKey));
          }
        } else {
          showNotice('err', t('reel.actionError'));
        }
      } finally {
        setRegenLipSyncSceneId(null);
      }
    },
    [onBalanceChange, load, showNotice]
  );

  const handleRegenerateSfx = useCallback(
    async (sceneId: string, sfxPromptOverride?: string) => {
      const currProject = projectRef.current;
      if (!currProject) return;
      setRegenSfxSceneId(sceneId);
      const serverPrompt =
        currProject.scenes?.find((s) => s.id === sceneId)?.sfx_prompt ?? '';
      const rawPrompt =
        sfxPromptOverride ??
        sceneDraftsRef.current[sceneId]?.sfx_prompt ??
        serverPrompt;
      const cleanPrompt = normalizeNarrationForCompare(rawPrompt).slice(0, 400);
      try {
        const res = await apiFetch<{
          ok: boolean;
          cost: number;
          sfx_prompt: string;
          sfx_duration_ms: number;
          sfx_url: string | null;
          balance: CreditBalance;
        }>(`/api/projects/${currProject.id}/scenes/${sceneId}/sfx/regenerate`, {
          method: 'POST',
          timeoutMs: 90_000,
          body: JSON.stringify({ sfx_prompt: cleanPrompt || undefined }),
        });
        setSceneDrafts((prev) => {
          const existing = prev[sceneId];
          if (!existing || existing.sfx_prompt === undefined) return prev;
          const next = { ...prev };
          const updatedDraft: SceneDraft = { ...existing };
          delete updatedDraft.sfx_prompt;
          if (
            updatedDraft.narration_text === undefined &&
            updatedDraft.motion_preset === undefined &&
            updatedDraft.transition_preset === undefined
          ) {
            delete next[sceneId];
          } else {
            next[sceneId] = updatedDraft;
          }
          return next;
        });
        onBalanceChange(res.balance);
        await load();
        showNotice('ok', t('reel.sfxRegeneratedNotice', { cost: res.cost }));
      } catch (err) {
        if (err instanceof ApiError && err.status === 402) {
          setUpgradeModal({
            reason: 'insufficient_credits',
            needed: Number(err.data.needed ?? 0),
            available: Number(err.data.available ?? 0),
            payload: {
              projectId: currProject.id,
              action: 'regenerate_sfx',
              sceneId,
              sfxPrompt: cleanPrompt,
            },
          });
        } else {
          showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
        }
      } finally {
        setRegenSfxSceneId(null);
      }
    },
    [onBalanceChange, load, showNotice]
  );

  const handleSubmitVoiceFeedback = useCallback(async () => {
    const currProject = projectRef.current;
    if (!currProject || !voiceFeedbackRating || voiceFeedbackBusy) return;
    setVoiceFeedbackBusy(true);
    try {
      const payload: VoiceFeedbackPayload = {
        project_id: currProject.id,
        voice_id:
          currProject.voice_provider === 'eleven_v3'
            ? currProject.premium_voice_id || currProject.voice_id
            : currProject.voice_id,
        voice_provider: currProject.voice_provider ?? 'gemini',
        language: currProject.reel_language,
        rating: voiceFeedbackRating,
        comment: voiceFeedbackComment.trim() || undefined,
      };
      await apiFetch('/api/voices/feedback', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setVoiceFeedbackSent(true);
    } catch (err) {
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    } finally {
      setVoiceFeedbackBusy(false);
    }
  }, [voiceFeedbackRating, voiceFeedbackComment, voiceFeedbackBusy, showNotice]);

  const refreshBalance = useCallback(async () => {
    try {
      const me = await apiFetch<{ balance: CreditBalance }>('/api/auth/me');
      if (me?.balance) {
        onBalanceChange(me.balance);
      }
    } catch {
      // Non-fatal
    }
  }, [onBalanceChange]);

  const activeRenderJobId =
    project?.render_job &&
    (project.render_job.status === 'queued' || project.render_job.status === 'running')
      ? project.render_job.id
      : null;

  // Live SSE + fallback polling while a server render job is active
  useEffect(() => {
    if (!activeRenderJobId) return;
    let active = true;
    const abortController = new AbortController();

    const refreshOnTerminal = async () => {
      await load();
      await refreshBalance();
    };

    const pollRenderJob = async () => {
      try {
        const res = await apiFetch<{ job: JobItem }>(`/api/render-jobs/${activeRenderJobId}`);
        if (!active || !res.job) return;
        setProject((curr) => (curr ? { ...curr, render_job: res.job } : curr));
        if (res.job.status === 'completed' || res.job.status === 'failed') {
          await refreshOnTerminal();
        }
      } catch {
        // Retry on next interval
      }
    };

    const connectSse = async () => {
      try {
        const headers = new Headers();
        headers.set('X-Requested-With', 'ReelyAI');
        const token = getAuthToken();
        if (token) headers.set('Authorization', `Bearer ${token}`);

        const res = await fetch(`/api/render-jobs/${activeRenderJobId}/events`, {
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
            if (eventName !== 'job' || dataLines.length === 0) continue;
            try {
              const payload = JSON.parse(dataLines.join('\n')) as {
                jobId: string;
                projectId: string;
                type: 'generate_reel' | 'render_video';
                status: 'queued' | 'running' | 'completed' | 'failed';
                step: string;
                messageKey: string;
                progress: number;
                errorKey: string | null;
                completedUnits?: number;
                totalUnits?: number;
                etaSeconds?: number | null;
                updatedAt: string;
              };
              if (payload.type !== 'render_video') continue;

              setProject((curr) =>
                curr
                  ? {
                      ...curr,
                      render_job: {
                        id: payload.jobId,
                        project_id: payload.projectId,
                        kind: 'render_video',
                        type: 'render_video',
                        status: payload.status,
                        current_step: payload.step,
                        message_key: payload.messageKey,
                        progress_pct: payload.progress,
                        progress: payload.progress,
                        error_key: payload.errorKey,
                        error: payload.errorKey,
                        completed_units: payload.completedUnits,
                        total_units: payload.totalUnits,
                        eta_seconds: payload.etaSeconds ?? null,
                        attempts: curr.render_job?.attempts ?? 1,
                        created_at: curr.render_job?.created_at ?? payload.updatedAt,
                        updated_at: payload.updatedAt,
                      },
                    }
                  : curr
              );

              if (payload.status === 'completed' || payload.status === 'failed') {
                await refreshOnTerminal();
              }
            } catch {
              // Ignore malformed SSE JSON frame
            }
          }
        }
      } catch {
        // Polling fallback keeps UI synced
      }
    };

    void connectSse();
    const interval = setInterval(() => {
      void pollRenderJob();
    }, 3000);

    return () => {
      active = false;
      abortController.abort();
      clearInterval(interval);
    };
  }, [activeRenderJobId, load, refreshBalance]);

  const handleStartRender = useCallback(async () => {
    if (!project || startingRender) return;
    setStartingRender(true);
    try {
      const res = await apiFetch<{
        job: JobItem | null;
        balance?: CreditBalance;
      }>(`/api/projects/${project.id}/render`, { method: 'POST', timeoutMs: 60_000 });
      if (res.balance) {
        onBalanceChange(res.balance);
      }
      if (res.job) {
        setProject((curr) => (curr ? { ...curr, render_job: res.job } : curr));
      } else {
        await load();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        setUpgradeModal({
          reason: 'render_video',
          needed: Number(err.data.needed ?? 0),
          available: Number(err.data.available ?? 0),
          payload: {
            projectId: project.id,
            action: 'render_video',
          },
        });
      } else {
        showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
      }
    } finally {
      setStartingRender(false);
    }
  }, [project, startingRender, onBalanceChange, load, showNotice]);

  const handleDownloadRenderedMp4 = useCallback(async () => {
    if (!project || downloadingMp4) return;
    setDownloadingMp4(true);
    try {
      const res = await apiFetch<{ downloadUrl: string; filename: string }>(
        `/api/projects/${project.id}/render/download`
      );
      const a = document.createElement('a');
      a.href = res.downloadUrl;
      a.download = res.filename;
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (err) {
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    } finally {
      setDownloadingMp4(false);
    }
  }, [project, downloadingMp4, showNotice]);

  const pickFallbackVoiceForLanguage = useCallback(
    (langCode: string) => {
      const pool = voices.filter((v) => v.language === langCode);
      const list = pool.length > 0 ? pool : voices;
      return (list.find((v) => v.tier === 'standard') ?? list[0])?.id ?? '';
    },
    [voices]
  );

  const openAddVoiceModal = useCallback(() => {
    const curr = projectRef.current;
    if (!curr) return;
    const lang = curr.reel_language || 'en';
    setAddVoiceLanguage(lang);
    setAddVoiceId(pickFallbackVoiceForLanguage(lang));
    setAddVoiceProvider('gemini');
    setAddVoicePremiumId(null);
    setAddVoiceSpeed(1.0);
    setAddVoiceEnableCaptions(true);
    setAddVoiceRenderAfter(true);
    setAddVoiceOpen(true);
  }, [pickFallbackVoiceForLanguage]);

  useEffect(() => {
    if (!addVoiceOpen || !project || project.narration_source !== 'none') return;
    let cancelled = false;
    setAddVoiceQuoteLoading(true);
    void apiFetch<{
      ok: boolean;
      voiceCredits: number;
      renderCredits: number;
      totalCredits: number;
      sceneCount: number;
    }>(`/api/projects/${project.id}/add-voice/quote`, {
      method: 'POST',
      body: JSON.stringify({
        voice_id: addVoiceId || null,
        voice_provider: addVoiceProvider,
        premium_voice_id: addVoiceProvider === 'eleven_v3' ? addVoicePremiumId : null,
        render_after: addVoiceRenderAfter,
      }),
    })
      .then((res) => {
        if (!cancelled) {
          setAddVoiceQuote({
            voiceCredits: res.voiceCredits,
            renderCredits: res.renderCredits,
            totalCredits: res.totalCredits,
            sceneCount: res.sceneCount,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setAddVoiceQuote(null);
      })
      .finally(() => {
        if (!cancelled) setAddVoiceQuoteLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    addVoiceOpen,
    project,
    addVoiceId,
    addVoiceProvider,
    addVoicePremiumId,
    addVoiceRenderAfter,
  ]);

  const handleExecuteAddVoice = useCallback(
    async (overrides?: {
      voiceId?: string;
      voiceProvider?: VoiceProvider;
      premiumVoiceId?: string | null;
      voiceSpeed?: number;
      enableCaptions?: boolean;
      renderAfter?: boolean;
    }) => {
      const currProject = projectRef.current;
      if (!currProject || addVoiceBusy) return;
      const vId = overrides?.voiceId ?? addVoiceId;
      const vProv = overrides?.voiceProvider ?? addVoiceProvider;
      const vPrem = overrides?.premiumVoiceId !== undefined ? overrides.premiumVoiceId : addVoicePremiumId;
      const vSpeed = overrides?.voiceSpeed ?? addVoiceSpeed;
      const vCap = overrides?.enableCaptions ?? addVoiceEnableCaptions;
      const vRender = overrides?.renderAfter ?? addVoiceRenderAfter;

      setAddVoiceBusy(true);
      try {
        const res = await apiFetch<{
          ok: boolean;
          voiceCreditsCharged: number;
          voiceCreditsRefunded: number;
          renderCredits: number;
          renderJobId: string | null;
          succeededScenes: number;
          failedScenes: number;
          balance: CreditBalance;
        }>(`/api/projects/${currProject.id}/add-voice`, {
          method: 'POST',
          timeoutMs: 120_000,
          body: JSON.stringify({
            voice_id: vId || null,
            voice_provider: vProv,
            premium_voice_id: vProv === 'eleven_v3' ? vPrem : null,
            voice_speed: vSpeed,
            enable_captions: vCap,
            render_after: vRender,
          }),
        });
        setAddVoiceOpen(false);
        onBalanceChange(res.balance);
        await load();
        if (res.failedScenes > 0) {
          showNotice(
            'ok',
            t('reel.addVoicePartialNotice', {
              succeeded: res.succeededScenes,
              failed: res.failedScenes,
              refunded: res.voiceCreditsRefunded,
            })
          );
        } else {
          showNotice('ok', t('reel.addVoiceSuccessNotice', { count: res.succeededScenes }));
        }
      } catch (err) {
        if (err instanceof ApiError && (err.status === 402 || err.status === 403)) {
          const reason: UpgradeReason =
            err.status === 403 ? 'premium_voice' : 'insufficient_credits';
          setAddVoiceOpen(false);
          setUpgradeModal({
            reason,
            needed: Number(err.data.needed ?? 0),
            available: Number(err.data.available ?? 0),
            payload: {
              projectId: currProject.id,
              action: 'add_voice',
              voiceId: vId,
              voiceProvider: vProv,
              premiumVoiceId: vPrem,
              voiceSpeed: vSpeed,
              enableCaptions: vCap,
            },
          });
        } else {
          if (err instanceof ApiError && err.data?.balance) {
            onBalanceChange(err.data.balance as CreditBalance);
          }
          showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
        }
      } finally {
        setAddVoiceBusy(false);
      }
    },
    [
      addVoiceBusy,
      addVoiceId,
      addVoiceProvider,
      addVoicePremiumId,
      addVoiceSpeed,
      addVoiceEnableCaptions,
      addVoiceRenderAfter,
      onBalanceChange,
      load,
      showNotice,
    ]
  );

  // Resume pending studio action automatically after returning from successful upgrade
  useEffect(() => {
    if (
      !project ||
      !pendingStudioAction ||
      pendingStudioAction.projectId !== project.id ||
      resumedActionRef.current
    ) {
      return;
    }
    resumedActionRef.current = true;
    if (pendingStudioAction.action === 'render_video') {
      void handleStartRender();
    } else if (pendingStudioAction.action === 'add_voice') {
      void handleExecuteAddVoice({
        voiceId: pendingStudioAction.voiceId,
        voiceProvider: pendingStudioAction.voiceProvider,
        premiumVoiceId: pendingStudioAction.premiumVoiceId,
        voiceSpeed: pendingStudioAction.voiceSpeed,
        enableCaptions: pendingStudioAction.enableCaptions,
      });
    } else if (
      pendingStudioAction.action === 'regenerate_sfx' &&
      pendingStudioAction.sceneId
    ) {
      void handleRegenerateSfx(pendingStudioAction.sceneId, pendingStudioAction.sfxPrompt);
    } else if (
      pendingStudioAction.action === 'regenerate_lipsync' &&
      pendingStudioAction.sceneId
    ) {
      void handleRegenerateLipSync(
        pendingStudioAction.sceneId,
        pendingStudioAction.lipsyncModel ?? project.lipsync_model ?? 'kling_v2_std',
        true
      );
    } else if (
      pendingStudioAction.sceneId &&
      (pendingStudioAction.regenerateVisual || pendingStudioAction.regenerateVoice)
    ) {
      if (pendingStudioAction.narrationText) {
        const targetSceneId = pendingStudioAction.sceneId!;
        const resumedText = pendingStudioAction.narrationText;
        setSceneDrafts((prev) => ({
          ...prev,
          [targetSceneId]: {
            ...prev[targetSceneId],
            narration_text: resumedText,
          },
        }));
      }
      void handleRegenerate(pendingStudioAction.sceneId, {
        regenerateVisual: Boolean(pendingStudioAction.regenerateVisual),
        regenerateVoice: Boolean(pendingStudioAction.regenerateVoice),
        narrationOverride: pendingStudioAction.narrationText,
      });
    }
    onConsumePendingAction?.();
  }, [
    project,
    pendingStudioAction,
    handleRegenerate,
    handleRegenerateSfx,
    handleRegenerateLipSync,
    handleStartRender,
    handleExecuteAddVoice,
    onConsumePendingAction,
  ]);

  const activeScene = useMemo(() => {
    if (!project?.scenes?.length) return null;
    return project.scenes.find((s) => s.id === activeSceneId) ?? project.scenes[0];
  }, [project, activeSceneId]);

  const dirtyIds = useMemo(() => {
    const scenes = project?.scenes ?? [];
    return scenes.filter((sc) => isSceneDirty(sc, sceneDrafts[sc.id])).map((sc) => sc.id);
  }, [project?.scenes, sceneDrafts]);

  useEffect(() => {
    if (dirtyIds.length === 0) {
      setConfirmDiscard(false);
      setStickyBarEntered(false);
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      setStickyBarEntered(true);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [dirtyIds.length]);

  // Warn browser tab close/reload only when unsaved scene edits exist
  useEffect(() => {
    if (dirtyIds.length === 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirtyIds.length]);

  const motionPickerOptions = useMemo(() => getMotionPickerOptions(), []);
  const transitionPickerOptions = useMemo(() => getTransitionPickerOptions(), []);

  const handleRegisterCardRef = useCallback((sceneId: string, el: HTMLDivElement | null) => {
    if (el) {
      sceneCardRefs.current.set(sceneId, el);
    } else {
      sceneCardRefs.current.delete(sceneId);
    }
  }, []);

  const handleNarrationChange = useCallback((sceneId: string, value: string) => {
    setSceneDrafts((prev) => ({
      ...prev,
      [sceneId]: {
        ...prev[sceneId],
        narration_text: value,
      },
    }));
    setFailedSceneIds((prev) => {
      if (!prev.has(sceneId)) return prev;
      const next = new Set(prev);
      next.delete(sceneId);
      return next;
    });
  }, []);

  const handleSfxPromptChange = useCallback((sceneId: string, value: string) => {
    setSceneDrafts((prev) => ({
      ...prev,
      [sceneId]: {
        ...prev[sceneId],
        sfx_prompt: value,
      },
    }));
    setFailedSceneIds((prev) => {
      if (!prev.has(sceneId)) return prev;
      const next = new Set(prev);
      next.delete(sceneId);
      return next;
    });
  }, []);

  const handleOpenPicker = useCallback(
    (sceneId: string, field: 'motion' | 'transition', triggerEl: HTMLButtonElement) => {
      pickerTriggerRef.current = triggerEl;
      setOpenPicker({ sceneId, field });
    },
    []
  );

  const handleClosePicker = useCallback(() => {
    setOpenPicker(null);
  }, []);

  const handleSelectPickerValue = useCallback(
    (val: string) => {
      if (!openPicker) return;
      const { sceneId, field } = openPicker;
      setSceneDrafts((prev) => ({
        ...prev,
        [sceneId]: {
          ...prev[sceneId],
          ...(field === 'motion'
            ? { motion_preset: val as MotionPreset }
            : { transition_preset: val as TransitionPreset }),
        },
      }));
      setFailedSceneIds((prev) => {
        if (!prev.has(sceneId)) return prev;
        const next = new Set(prev);
        next.delete(sceneId);
        return next;
      });
    },
    [openPicker]
  );

  const handleExpandImage = useCallback(
    (url: string, alt: string, triggerEl: HTMLButtonElement) => {
      expandTriggerRef.current = triggerEl;
      setExpandedImage({ url, alt });
    },
    []
  );

  const handleCloseExpandedImage = useCallback(() => {
    setExpandedImage(null);
  }, []);

  const handleCardRegenerate = useCallback(
    (sceneId: string, opts: { regenerateVisual: boolean; regenerateVoice: boolean }) => {
      void handleRegenerate(sceneId, opts);
    },
    [handleRegenerate]
  );

  const requestLeaveIfDirty = useCallback(
    (action: () => void) => {
      if (dirtyIds.length > 0) {
        setPendingLeaveAction(() => action);
        return;
      }
      action();
    },
    [dirtyIds.length]
  );

  const handleDiscardAll = useCallback(() => {
    setSceneDrafts({});
    setFailedSceneIds(new Set());
    setConfirmDiscard(false);
  }, []);

  const handleSaveAll = useCallback(async () => {
    const currProject = projectRef.current;
    if (!currProject || savingAll) return;

    const scenes = currProject.scenes ?? [];
    const draftsSnapshot = sceneDraftsRef.current;
    const items: BulkSceneUpdateItem[] = [];

    for (const sc of scenes) {
      const draft = draftsSnapshot[sc.id];
      if (!draft) continue;
      const item: BulkSceneUpdateItem = { id: sc.id };
      let hasField = false;

      if (draft.narration_text !== undefined) {
        const normalizedDraft = normalizeNarrationForCompare(draft.narration_text);
        if (normalizedDraft !== normalizeNarrationForCompare(sc.narration_text)) {
          item.narration_text = normalizedDraft;
          hasField = true;
        }
      }
      if (draft.sfx_prompt !== undefined) {
        const normalizedSfx = normalizeNarrationForCompare(draft.sfx_prompt).slice(0, 400);
        if (normalizedSfx !== normalizeNarrationForCompare(sc.sfx_prompt ?? '')) {
          item.sfx_prompt = normalizedSfx;
          hasField = true;
        }
      }
      if (draft.motion_preset !== undefined && draft.motion_preset !== sc.motion_preset) {
        item.motion_preset = draft.motion_preset;
        hasField = true;
      }
      if (
        draft.transition_preset !== undefined &&
        draft.transition_preset !== sc.transition_preset
      ) {
        item.transition_preset = draft.transition_preset;
        hasField = true;
      }

      if (hasField) {
        items.push(item);
      }
    }

    if (items.length === 0) return;

    if (!isOnline) {
      const attemptedIds = items.map((i) => i.id);
      setFailedSceneIds(new Set(attemptedIds));
      showNotice('err', t('reel.saveOfflineError'), {
        actionLabel: t('common.retry'),
        onAction: () => void handleSaveAll(),
      });
      return;
    }

    setSavingAll(true);
    setFailedSceneIds(new Set());

    try {
      const res = await saveScenesBulk(currProject.id, items);
      const updatedMap = new Map(res.scenes.map((s) => [s.id, s]));

      setProject((curr) => {
        if (!curr) return curr;
        return {
          ...curr,
          updated_at: res.updated_at ?? new Date().toISOString(),
          scenes: (curr.scenes ?? []).map((sc) => {
            const updated = updatedMap.get(sc.id);
            if (!updated) return sc;
            return {
              ...sc,
              narration_text: updated.narration_text,
              sfx_prompt: updated.sfx_prompt ?? sc.sfx_prompt,
              motion_preset: updated.motion_preset,
              transition_preset: updated.transition_preset,
              voice_outdated: updated.voice_outdated,
            };
          }),
        };
      });

      setSceneDrafts((prev) => {
        const next = { ...prev };
        for (const sentItem of items) {
          const currentDraft = next[sentItem.id];
          if (!currentDraft) continue;
          const remaining: SceneDraft = { ...currentDraft };
          if (
            sentItem.narration_text !== undefined &&
            remaining.narration_text !== undefined &&
            normalizeNarrationForCompare(remaining.narration_text) === sentItem.narration_text
          ) {
            delete remaining.narration_text;
          }
          if (
            sentItem.sfx_prompt !== undefined &&
            remaining.sfx_prompt !== undefined &&
            normalizeNarrationForCompare(remaining.sfx_prompt) === sentItem.sfx_prompt
          ) {
            delete remaining.sfx_prompt;
          }
          if (
            sentItem.motion_preset !== undefined &&
            remaining.motion_preset === sentItem.motion_preset
          ) {
            delete remaining.motion_preset;
          }
          if (
            sentItem.transition_preset !== undefined &&
            remaining.transition_preset === sentItem.transition_preset
          ) {
            delete remaining.transition_preset;
          }
          if (
            remaining.narration_text === undefined &&
            remaining.sfx_prompt === undefined &&
            remaining.motion_preset === undefined &&
            remaining.transition_preset === undefined
          ) {
            delete next[sentItem.id];
          } else {
            next[sentItem.id] = remaining;
          }
        }
        return next;
      });

      setConfirmDiscard(false);
      showNotice(
        'ok',
        res.scenes.length === 1
          ? t('reel.sceneSaved')
          : t('reel.scenesSavedCount', { count: res.scenes.length })
      );
    } catch (err) {
      let failedIds: string[] = [];
      let errorMessage = t('reel.actionError');

      if (!isOnline || (err instanceof ApiError && err.code === 'NETWORK_ERROR')) {
        errorMessage = !isOnline ? t('reel.saveOfflineError') : t('errors.network');
      } else if (err instanceof ApiError) {
        errorMessage = t(err.errorKey);
        const rawFailed = err.data?.failed;
        if (Array.isArray(rawFailed)) {
          failedIds = rawFailed
            .map((entry) =>
              entry && typeof entry === 'object' && 'id' in entry && typeof entry.id === 'string'
                ? entry.id
                : ''
            )
            .filter(Boolean);
        }
      }

      if (failedIds.length === 0) {
        failedIds = items.map((i) => i.id);
      }

      setFailedSceneIds(new Set(failedIds));
      const firstFailedEl = sceneCardRefs.current.get(failedIds[0]);
      if (firstFailedEl) {
        const prefersReduced =
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        firstFailedEl.scrollIntoView({
          behavior: prefersReduced ? 'auto' : 'smooth',
          block: 'center',
        });
      }

      showNotice('err', errorMessage, {
        actionLabel: t('common.retry'),
        onAction: () => void handleSaveAll(),
      });
    } finally {
      setSavingAll(false);
    }
  }, [isOnline, savingAll, showNotice]);

  const scheduleEffectsSave = useCallback(
    (nextEffects: SceneEffectValues, delayMs = 300) => {
      if (saveDebounceRef.current) window.clearTimeout(saveDebounceRef.current);
      if (savedFadeRef.current) window.clearTimeout(savedFadeRef.current);
      dirtyEffectsRef.current = true;
      setEffectsSaveState('saving');

      saveDebounceRef.current = window.setTimeout(async () => {
        try {
          await apiFetch(`/api/projects/${projectId}/scenes/apply-effects`, {
            method: 'POST',
            body: JSON.stringify(nextEffects),
          });
          dirtyEffectsRef.current = false;
          setProject((curr) =>
            curr
              ? {
                  ...curr,
                  scenes: (curr.scenes ?? []).map((sc) => ({
                    ...sc,
                    ...nextEffects,
                  })),
                }
              : curr
          );
          setEffectsSaveState('saved');
          savedFadeRef.current = window.setTimeout(() => {
            setEffectsSaveState((s) => (s === 'saved' ? 'idle' : s));
          }, 3000);
        } catch (err) {
          setEffectsSaveState('error');
          showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
        }
      }, delayMs);
    },
    [projectId, showNotice]
  );

  const updateEffects = useCallback(
    (
      patch: Partial<SceneEffectValues>,
      commitMode: 'live' | 'debounced' | 'immediate' = 'live'
    ) => {
      setProjectEffects((prev) => {
        const next = normalizeSceneEffects({ ...prev, ...patch });
        if (commitMode === 'debounced') {
          scheduleEffectsSave(next, 280);
        } else if (commitMode === 'immediate') {
          scheduleEffectsSave(next, 60);
        }
        return next;
      });
    },
    [scheduleEffectsSave]
  );

  if (loadError && !project) {
    return (
      <div className="py-12 max-w-md mx-auto text-center space-y-4">
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.loadError')}</p>
        <div className="flex justify-center gap-3">
          <SecondaryButton onClick={onBack}>{t('common.back')}</SecondaryButton>
          <PrimaryButton onClick={() => void load()}>{t('common.retry')}</PrimaryButton>
        </div>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="py-12 text-center text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('common.loading')}</div>
    );
  }

  const projectAspectRatio: AspectRatio = project.aspect_ratio === '16:9' ? '16:9' : '9:16';
  const isLandscape = projectAspectRatio === '16:9';
  const formattedDuration =
    project.length_tier > 90
      ? formatDurationSeconds(project.length_tier * 1000)
      : `${project.length_tier}s`;

  const computeSceneVisualCost = (sc: SceneItem) => {
    const hasChars = Boolean(project.character_id || (project.character_ids && project.character_ids.length > 0));
    const usesChar =
      sc.features_character !== undefined
        ? Boolean(sc.features_character) && hasChars && project.character_mode !== 'off'
        : hasChars;
    const base = usesChar ? (prices.image_character ?? 30) : (prices.image_standard ?? 15);
    const landscapeMult = isLandscape ? (prices.landscape_multiplier ?? 1.2) : 1;
    return Math.round(base * (project.style_multiplier ?? 1) * landscapeMult);
  };

  const activeMusic =
    project.music_track_id === null
      ? null
      : musicTracks.find((m) => m.id === project.music_track_id)?.audio_url ??
        project.music_audio_url ??
        null;

  const handleUpdateProjectMeta = async (patch: {
    music_track_id?: string | null;
    caption_preset?: CaptionPreset;
    captions_enabled?: boolean;
    apply_caption_to_all_scenes?: boolean;
  }) => {
    const prevProject = project;
    setProject((curr) => {
      if (!curr) return curr;
      return {
        ...curr,
        ...patch,
        scenes: patch.apply_caption_to_all_scenes
          ? (curr.scenes ?? []).map((sc) => ({ ...sc, caption_preset: null }))
          : curr.scenes,
      };
    });
    try {
      const res = await apiFetch<{ ok: true; updated_at?: string }>(`/api/projects/${project.id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      if (res?.updated_at) {
        setProject((curr) => (curr ? { ...curr, updated_at: res.updated_at! } : curr));
      } else {
        await load();
      }
    } catch (err) {
      setProject(prevProject);
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    }
  };

  const handleSelectStudioCaption = async (nextPreset: CaptionPreset) => {
    if (!project || !captionPickerState || savingCaption) return;
    setSavingCaption(true);
    const prevProject = project;
    const targetScene =
      (project.scenes ?? []).find((s) => s.id === captionPickerState.sceneId) ?? activeScene;

    try {
      if (captionPickerState.scope === 'all') {
        setProject((curr) =>
          curr
            ? {
                ...curr,
                caption_preset: nextPreset,
                scenes: (curr.scenes ?? []).map((sc) => ({ ...sc, caption_preset: null })),
              }
            : curr
        );
        const res = await apiFetch<{ ok: true; updated_at?: string }>(
          `/api/projects/${project.id}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              caption_preset: nextPreset,
              apply_caption_to_all_scenes: true,
            }),
          }
        );
        if (res?.updated_at) {
          setProject((curr) => (curr ? { ...curr, updated_at: res.updated_at! } : curr));
        }
        setCaptionPickerState(null);
        showNotice('ok', t('reel.captionSavedAll'));
      } else if (targetScene) {
        setProject((curr) =>
          curr
            ? {
                ...curr,
                scenes: (curr.scenes ?? []).map((sc) =>
                  sc.id === targetScene.id ? { ...sc, caption_preset: nextPreset } : sc
                ),
              }
            : curr
        );
        const res = await updateSceneCaptionPreset(project.id, targetScene.id, nextPreset);
        setProject((curr) =>
          curr ? { ...curr, updated_at: res.updated_at } : curr
        );
        setCaptionPickerState(null);
        showNotice('ok', t('reel.captionSavedScene', { num: targetScene.idx + 1 }));
      }
    } catch (err) {
      setProject(prevProject);
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    } finally {
      setSavingCaption(false);
    }
  };

  const handleSelectStudioCaptionFont = async (nextFont: string) => {
    if (!project || savingCaption) return;
    const normalizedFont = normalizeCaptionFont(nextFont);
    setSavingCaption(true);
    const prevProject = project;
    try {
      setProject((curr) => (curr ? { ...curr, caption_font: normalizedFont } : curr));
      const res = await apiFetch<{ ok: true; updated_at?: string }>(
        `/api/projects/${project.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ caption_font: normalizedFont }),
        }
      );
      if (res?.updated_at) {
        setProject((curr) => (curr ? { ...curr, updated_at: res.updated_at! } : curr));
      }
      showNotice('ok', t('reel.captionFontSaved'));
    } catch (err) {
      setProject(prevProject);
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    } finally {
      setSavingCaption(false);
    }
  };

  const handleResetSceneCaption = async (sceneId: string) => {
    if (!project || savingCaption) return;
    const targetScene = (project.scenes ?? []).find((s) => s.id === sceneId);
    if (!targetScene) return;
    setSavingCaption(true);
    const prevProject = project;
    try {
      setProject((curr) =>
        curr
          ? {
              ...curr,
              scenes: (curr.scenes ?? []).map((sc) =>
                sc.id === sceneId ? { ...sc, caption_preset: null } : sc
              ),
            }
          : curr
      );
      const res = await updateSceneCaptionPreset(project.id, sceneId, null);
      setProject((curr) =>
        curr ? { ...curr, updated_at: res.updated_at } : curr
      );
      setCaptionPickerState(null);
      showNotice('ok', t('reel.captionResetDone', { num: targetScene.idx + 1 }));
    } catch (err) {
      setProject(prevProject);
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    } finally {
      setSavingCaption(false);
    }
  };

  const handleReportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch(`/api/projects/${project.id}/report`, {
        method: 'POST',
        body: JSON.stringify({ reason: reportReason, details: '' }),
      });
      setReportSent(true);
      setReportReason('');
    } catch (err) {
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await apiFetch(`/api/projects/${project.id}`, { method: 'DELETE' });
      setDeleteOpen(false);
      onDeleted();
    } catch (err) {
      setDeleteOpen(false);
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    } finally {
      setDeleting(false);
    }
  };

  const handleResumeStopped = async (confirmExtra = false) => {
    if (!project || resumingStopped) return;
    setResumingStopped(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        balance?: CreditBalance;
      }>(`/api/projects/${project.id}/generation/resume`, {
        method: 'POST',
        timeoutMs: 45_000,
        body: JSON.stringify(confirmExtra ? { confirm_extra_cost: true } : {}),
      });
      setConfirmResumeExtraCost(null);
      if (res.balance) {
        onBalanceChange(res.balance);
      }
      onResumed?.(project.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.requiresConfirm) {
        setConfirmResumeExtraCost(Number(err.data.extraCost ?? 0));
      } else {
        showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('pipeline.errorGeneric'));
      }
    } finally {
      setResumingStopped(false);
    }
  };

  const handleConfirmUpgrade = async () => {
    if (!upgradeModal || !onRequestUpgrade) {
      setUpgradeModal(null);
      return;
    }
    setUpgradeBusy(true);
    try {
      await onRequestUpgrade(
        upgradeModal.payload,
        upgradeModal.reason,
        upgradeModal.needed,
        upgradeModal.available
      );
      setUpgradeModal(null);
    } catch (err) {
      showNotice('err', err instanceof ApiError ? t(err.errorKey) : t('reel.actionError'));
    } finally {
      setUpgradeBusy(false);
    }
  };

  const studioScenes = project.scenes ?? [];
  const projectNarrationSource: NarrationSource = project.narration_source ?? 'ai';
  const isNoVoice = projectNarrationSource === 'none';
  const captionsEnabled = project.captions_enabled !== false;
  const completedScenesCount = studioScenes.filter(
    (s) =>
      s.status === 'ready' &&
      Boolean(s.image_url) &&
      (isNoVoice ||
        s.voice_status === 'none' ||
        s.voice_status === 'off' ||
        (s.voice_status === 'ready' && Boolean(s.audio_url))),
  ).length;
  const isStoppedPartial = project.status === 'stopped_partial';

  return (
    <div className="space-y-6">
      {upgradeBanner && (
        <div
          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-sm font-medium ${
            upgradeBanner === 'paid'
              ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 border-[#16A34A]/25 dark:border-[#16A34A]/40 text-[#15803D] dark:text-[#4ADE80]'
              : 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#FFB27A] dark:border-[#8A3D19] text-[#B8420A] dark:text-[#FF8C4C]'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {upgradeBanner === 'paid'
              ? t('reel.studioUpgradeResumed')
              : t('wizard.upgradeNotCompletedBanner')}
          </span>
          {onDismissBanner && (
            <button
              type="button"
              onClick={onDismissBanner}
              className="text-xs font-semibold hover:underline"
            >
              {t('common.dismiss')}
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => requestLeaveIfDirty(onBack)}
            className="min-h-[44px] min-w-[44px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] flex items-center justify-center text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]"
            aria-label={t('common.back')}
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <h1 className="font-display text-xl sm:text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6] truncate">
              {project.title}
            </h1>
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
              {project.sub_niche_name} · {project.style_name} · {formattedDuration} ·{' '}
              <span className="font-mono">{projectAspectRatio}</span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <SecondaryButton onClick={() => setReportOpen(true)}>
            <Flag className="w-4 h-4" />
            <span>{t('reel.reportProblem')}</span>
          </SecondaryButton>
          <button
            type="button"
            onClick={() => setDeleteOpen(true)}
            className="min-h-[44px] min-w-[44px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] flex items-center justify-center text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/15"
            aria-label={t('common.delete')}
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {isStoppedPartial && (
        <div className="p-4 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFB27A] dark:border-[#8A3D19] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <PauseCircle className="w-5 h-5 text-[#E5540A] shrink-0 mt-0.5" />
            <p className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
              {studioScenes.length > 0
                ? t('reel.stoppedPartialBanner', {
                    completed: completedScenesCount,
                    total: studioScenes.length,
                  })
                : t('reel.stoppedPartialBannerNoScenes')}
            </p>
          </div>
          <PrimaryButton
            onClick={() => void handleResumeStopped(false)}
            loading={resumingStopped}
            className="shrink-0"
          >
            <Play className="w-4 h-4" />
            <span>{t('reel.continueGenerating')}</span>
          </PrimaryButton>
        </div>
      )}

      {studioScenes.some((s) => Boolean(s.voice_fallback_from)) && (
        <div
          role="status"
          className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            {t('reel.voiceFallbackBanner', {
              count: studioScenes.filter((s) => Boolean(s.voice_fallback_from)).length,
            })}
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<'preview' | 'scenes' | 'details'>
          value={tab}
          onChange={(nextTab) => {
            if (nextTab === tab) return;
            requestLeaveIfDirty(() => setTab(nextTab));
          }}
          options={[
            { value: 'preview', label: t('reel.tabPreview') },
            { value: 'scenes', label: t('reel.tabScenes') },
            { value: 'details', label: t('reel.tabDetails') },
          ]}
        />
      </div>

      {tab === 'preview' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          <div className={isLandscape ? 'lg:col-span-7' : 'lg:col-span-5'}>
            <ErrorBoundary section="reel-player">
              <ReelPlayer
                title={project.title}
                scenes={project.scenes ?? []}
                captionPreset={project.caption_preset}
                captionFont={project.caption_font ?? null}
                languageCode={project.reel_language}
                captionsEnabled={captionsEnabled}
                aspectRatio={projectAspectRatio}
                musicAudioUrl={activeMusic}
                isFreeWatermarked={project.is_free_watermarked}
                liveEffectOverride={projectEffects}
                selectedSceneId={activeScene?.id ?? null}
                onActiveSceneChange={(_idx, sceneId) => setActiveSceneId(sceneId)}
                retryingSceneId={regenSceneId}
                onRetrySceneImage={(sceneId) =>
                  void handleRegenerate(sceneId, { regenerateVisual: true, regenerateVoice: false })
                }
                renderCost={
                  project.render_cost ?? getRenderCreditCost(project.length_tier, prices)
                }
                renderJob={project.render_job ?? null}
                hasRenderedVideo={Boolean(project.has_rendered_video)}
                sfxEnabled={Boolean(project.sfx_enabled)}
                isRenderOutdated={Boolean(
                  project.rendered_at &&
                    ((project.rendered_aspect_ratio &&
                      project.rendered_aspect_ratio !== projectAspectRatio) ||
                      (project.updated_at &&
                        new Date(project.updated_at).getTime() >
                          new Date(project.rendered_at).getTime() + 1500))
                )}
                startingRender={startingRender}
                downloadingMp4={downloadingMp4}
                onStartServerRender={
                  project.status === 'ready' ? () => void handleStartRender() : undefined
                }
                onDownloadRenderedMp4={() => void handleDownloadRenderedMp4()}
              />
            </ErrorBoundary>
          </div>

          <div className={`${isLandscape ? 'lg:col-span-5' : 'lg:col-span-7'} space-y-5`}>
            {/* Single Reel-Wide Effects Panel (collapsible on mobile, open on desktop) */}
            <div className="rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden">
              <div className="px-5 py-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <SlidersHorizontal className="w-4 h-4 text-[#E5540A] shrink-0" />
                  <h2 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('reel.effectsHeading')}
                  </h2>
                  {effectsSaveState === 'saving' && (
                    <span className="text-[11px] font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('reel.effectsSaving')}
                    </span>
                  )}
                  {effectsSaveState === 'saved' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] text-[11px] font-semibold">
                      <Check className="w-3 h-3" />
                      {t('reel.effectsSaved')}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => updateEffects(DEFAULT_SCENE_EFFECTS, 'immediate')}
                    className="inline-flex items-center gap-1.5 min-h-[36px] px-2.5 py-1 rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{t('reel.effectsReset')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setEffectsPanelOpenMobile((open) => !open)}
                    aria-expanded={effectsPanelOpenMobile}
                    aria-label={t('reel.effectsHeading')}
                    className="lg:hidden min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAF8F5] dark:hover:bg-[#1F1B18]"
                  >
                    {effectsPanelOpenMobile ? (
                      <ChevronUp className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              <div
                className={`${
                  effectsPanelOpenMobile ? 'block' : 'hidden'
                } lg:block px-5 pb-5 pt-1 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-5`}
              >
                {/* Group 1: Noise */}
                <div className="space-y-4 pt-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('reel.effectsNoiseGroup')}
                    </span>
                    <div className="flex items-center gap-2">
                      <label htmlFor="eff-noise-toggle" className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                        {t('reel.noiseToggle')}
                      </label>
                      <ToggleSwitch
                        id="eff-noise-toggle"
                        label={t('reel.noiseToggle')}
                        checked={projectEffects.noise_enabled}
                        onChange={(checked) => updateEffects({ noise_enabled: checked }, 'immediate')}
                      />
                    </div>
                  </div>

                  {/* Color swatches + Custom color picker */}
                  <div
                    className={`flex flex-wrap items-center justify-between gap-3 ${
                      !projectEffects.noise_enabled ? 'opacity-50 pointer-events-none' : ''
                    }`}
                  >
                    <span className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('reel.noiseColor')}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {NOISE_COLOR_SWATCHES.map((swatch) => {
                        const selected =
                          projectEffects.noise_color.toUpperCase() === swatch.hex.toUpperCase();
                        return (
                          <button
                            key={swatch.id}
                            type="button"
                            title={t(swatch.labelKey)}
                            aria-label={t(swatch.labelKey)}
                            aria-pressed={selected}
                            onClick={() => updateEffects({ noise_color: swatch.hex }, 'immediate')}
                            className={`w-7 h-7 rounded-full border transition-transform ${
                              selected
                                ? 'ring-2 ring-[#E5540A] ring-offset-2 dark:ring-offset-[#171412] scale-105 border-[#1C1917]/30 dark:border-white/40'
                                : 'border-[#D6D3CE] dark:border-[#443C38] hover:scale-105'
                            }`}
                            style={{ backgroundColor: swatch.hex }}
                          />
                        );
                      })}

                      <label
                        className={`relative inline-flex items-center gap-1.5 h-7 px-2 rounded-full border text-[11px] font-mono cursor-pointer transition-colors ${
                          !NOISE_COLOR_SWATCHES.some(
                            (s) => s.hex.toUpperCase() === projectEffects.noise_color.toUpperCase()
                          )
                            ? 'border-[#E5540A] bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] font-semibold'
                            : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#6B6560] dark:text-[#B0A8A2] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                        }`}
                        title={t('reel.noiseColorCustom')}
                      >
                        <Palette className="w-3.5 h-3.5" />
                        <span>{normalizeHexColor(projectEffects.noise_color)}</span>
                        <input
                          type="color"
                          aria-label={t('reel.noiseColorCustom')}
                          value={normalizeHexColor(projectEffects.noise_color)}
                          onChange={(e) =>
                            updateEffects(
                              { noise_color: normalizeHexColor(e.target.value) },
                              'debounced'
                            )
                          }
                          className="sr-only"
                        />
                      </label>
                    </div>
                  </div>

                  {/* Noise sliders: Size, Density, Opacity */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <FancySlider
                      id="eff-noise-size"
                      label={t('reel.noiseSize')}
                      value={projectEffects.noise_size}
                      disabled={!projectEffects.noise_enabled}
                      onChange={(val) => updateEffects({ noise_size: val }, 'live')}
                      onCommit={(val) => updateEffects({ noise_size: val }, 'debounced')}
                    />
                    <FancySlider
                      id="eff-noise-density"
                      label={t('reel.noiseIntensity')}
                      value={projectEffects.noise_intensity}
                      disabled={!projectEffects.noise_enabled}
                      onChange={(val) => updateEffects({ noise_intensity: val }, 'live')}
                      onCommit={(val) => updateEffects({ noise_intensity: val }, 'debounced')}
                    />
                    <FancySlider
                      id="eff-noise-opacity"
                      label={t('reel.noiseOpacity')}
                      value={projectEffects.noise_opacity}
                      disabled={!projectEffects.noise_enabled}
                      onChange={(val) => updateEffects({ noise_opacity: val }, 'live')}
                      onCommit={(val) => updateEffects({ noise_opacity: val }, 'debounced')}
                    />
                  </div>
                </div>

                {/* Group 2: Camera & Atmosphere */}
                <div className="space-y-4 pt-4 border-t border-[#EAE7E3] dark:border-[#2D2724]">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                      {t('reel.effectsCameraGroup')}
                    </span>
                    <div className="flex items-center gap-2">
                      <label htmlFor="eff-shake-toggle" className="text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                        {t('reel.shakeToggle')}
                      </label>
                      <ToggleSwitch
                        id="eff-shake-toggle"
                        label={t('reel.shakeToggle')}
                        checked={projectEffects.shake_enabled}
                        onChange={(checked) => updateEffects({ shake_enabled: checked }, 'immediate')}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <FancySlider
                      id="eff-shake-intensity"
                      label={t('reel.shakeIntensity')}
                      value={projectEffects.shake_intensity}
                      disabled={!projectEffects.shake_enabled}
                      onChange={(val) => updateEffects({ shake_intensity: val }, 'live')}
                      onCommit={(val) => updateEffects({ shake_intensity: val }, 'debounced')}
                    />
                    <FancySlider
                      id="eff-atmosphere"
                      label={t('reel.noiseAtmosphere')}
                      value={projectEffects.noise_atmosphere}
                      onChange={(val) => updateEffects({ noise_atmosphere: val }, 'live')}
                      onCommit={(val) => updateEffects({ noise_atmosphere: val }, 'debounced')}
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-5">
              <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('reel.tabScenes')}
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <SelectField
                  id="studio-music"
                  label={t('reel.musicTrack')}
                  value={project.music_track_id ?? ''}
                  onChange={(e) =>
                    void handleUpdateProjectMeta({
                      music_track_id: e.target.value ? e.target.value : null,
                    })
                  }
                >
                  <option value="">{t('reel.musicNoneOption')}</option>
                  {musicTracks.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title}
                    </option>
                  ))}
                </SelectField>

                {(() => {
                  const currentCaption = getEffectiveCaptionPreset(activeScene, project);
                  const currentCaptionOpt = CAPTION_PRESET_OPTIONS.find(
                    (o) => o.id === currentCaption
                  );
                  const currentCaptionLabel = currentCaptionOpt
                    ? t(currentCaptionOpt.labelKey)
                    : currentCaption;
                  const isSceneOverride = Boolean(activeScene?.caption_preset);
                  return (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
                          {t('reel.captionPreset')}
                        </span>
                        <div className="flex items-center gap-2">
                          <label
                            htmlFor="studio-captions-toggle"
                            className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2]"
                          >
                            {t('reel.captionsEnabledLabel')}
                          </label>
                          <ToggleSwitch
                            id="studio-captions-toggle"
                            label={t('reel.captionsEnabledLabel')}
                            checked={captionsEnabled}
                            onChange={(checked) =>
                              void handleUpdateProjectMeta({ captions_enabled: checked })
                            }
                          />
                        </div>
                      </div>
                      <button
                        id="studio-caption"
                        type="button"
                        disabled={!captionsEnabled}
                        onClick={() =>
                          setCaptionPickerState({
                            sceneId: activeScene?.id ?? studioScenes[0]?.id ?? '',
                            scope: isSceneOverride ? 'scene' : 'all',
                          })
                        }
                        className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC]/40 dark:hover:bg-[#2A1810]/60 text-left flex items-center justify-between gap-2 transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
                      >
                        <span className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {captionsEnabled ? currentCaptionLabel : t('reel.captionsDisabledLabel')}
                        </span>
                        {captionsEnabled && (
                          <span className="shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded bg-[#FAFAF9] dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-[#B8420A] dark:text-[#FF8C4C]">
                            {isSceneOverride
                              ? `${t('reel.captionOverrideBadge')} · #${(activeScene?.idx ?? 0) + 1}`
                              : t('reel.captionProjectDefault')}
                          </span>
                        )}
                      </button>
                    </div>
                  );
                })()}
              </div>

              <div className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
                {(project.scenes ?? []).map((sc) => {
                  const isActive = sc.id === activeScene?.id;
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      onClick={() => setActiveSceneId(sc.id)}
                      className={`w-full text-left py-3 px-2 rounded-lg flex items-start gap-3 transition-colors ${
                        isActive ? 'bg-[#FFF4EC] dark:bg-[#2A1810]' : 'hover:bg-[#FAF8F5] dark:hover:bg-[#1F1B18]'
                      }`}
                    >
                      <span className="font-mono text-xs text-[#6B6560] dark:text-[#B0A8A2] pt-0.5 w-6 shrink-0 tabular-nums">
                        {sc.idx + 1}.
                      </span>
                      <div className="flex-1 min-w-0 space-y-1">
                        <p className="text-sm text-[#1C1917] dark:text-[#FAF8F6] leading-relaxed break-words whitespace-pre-wrap">
                          {sc.narration_text}
                        </p>
                        {(sc.caption_preset ||
                          sc.voice_outdated ||
                          sc.image_error ||
                          sc.status === 'stopped' ||
                          sc.voice_error ||
                          sc.voice_status === 'failed' ||
                          sc.voice_status === 'stopped' ||
                          sc.lipsync_status === 'ready' ||
                          sc.lipsync_status === 'fallback') && (
                          <div className="flex flex-wrap gap-1.5">
                            {sc.lipsync_status === 'ready' && (
                              <span className="px-2 py-0.5 rounded bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] text-[11px] font-semibold">
                                {t('reel.lipsyncStatus_ready')}
                              </span>
                            )}
                            {sc.lipsync_status === 'fallback' && (
                              <span className="px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 text-[11px] font-semibold">
                                {t('reel.lipsyncStatus_fallback')}
                              </span>
                            )}
                            {sc.caption_preset && (
                              <span className="px-2 py-0.5 rounded bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[#B8420A] dark:text-[#FF8C4C] text-[11px] font-semibold">
                                {t('reel.captionOverrideBadge')}:{' '}
                                {t(
                                  CAPTION_PRESET_OPTIONS.find((o) => o.id === sc.caption_preset)
                                    ?.labelKey ?? 'wizard.captionBoldPop'
                                )}
                              </span>
                            )}
                            {sc.voice_outdated && (
                              <span className="px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 text-[11px] font-semibold">
                                {t('reel.sceneVoiceOutdated')}
                              </span>
                            )}
                            {sc.image_error && (
                              <span className="px-2 py-0.5 rounded bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300 text-[11px] font-semibold">
                                {t('reel.sceneImageFailed')}
                              </span>
                            )}
                            {sc.status === 'stopped' && !sc.image_error && (
                              <span className="px-2 py-0.5 rounded bg-[#EAE7E3] dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2] text-[11px] font-semibold">
                                {t('reel.sceneImageStopped')}
                              </span>
                            )}
                            {(sc.voice_error || sc.voice_status === 'failed') && (
                              <span className="px-2 py-0.5 rounded bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300 text-[11px] font-semibold">
                                {t('reel.sceneVoiceFailed')}
                              </span>
                            )}
                            {sc.voice_status === 'stopped' && !sc.voice_error && (
                              <span className="px-2 py-0.5 rounded bg-[#EAE7E3] dark:bg-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2] text-[11px] font-semibold">
                                {t('reel.sceneVoiceStopped')}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {project.status === 'ready' && isNoVoice && (
              <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <Mic className="w-4 h-4 text-[#E5540A] shrink-0" aria-hidden="true" />
                    <h3 className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('reel.noVoiceStudioCardTitle')}
                    </h3>
                  </div>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
                    {t('reel.noVoiceStudioCardDesc')}
                  </p>
                </div>
                <PrimaryButton onClick={openAddVoiceModal} className="shrink-0">
                  <Sparkles className="w-4 h-4" aria-hidden="true" />
                  <span>{t('reel.addVoiceButton')}</span>
                </PrimaryButton>
              </div>
            )}

            {project.status === 'ready' && project.narration_source === 'ai' && (
              <div className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                <div>
                  <h3 className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    {t('reel.voiceFeedbackHeading')}
                  </h3>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('reel.voiceFeedbackSubheading')}
                  </p>
                </div>

                {voiceFeedbackSent ? (
                  <p className="text-xs font-semibold text-[#15803D] dark:text-[#4ADE80] inline-flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{t('reel.voiceFeedbackThanks')}</span>
                  </p>
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setVoiceFeedbackRating('up')}
                        className={`min-h-[40px] px-3.5 py-2 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                          voiceFeedbackRating === 'up'
                            ? 'border-[#16A34A] bg-[#16A34A]/10 text-[#15803D] dark:text-[#4ADE80]'
                            : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A]'
                        }`}
                      >
                        <ThumbsUp className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{t('reel.voiceFeedbackUp')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setVoiceFeedbackRating('down')}
                        className={`min-h-[40px] px-3.5 py-2 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                          voiceFeedbackRating === 'down'
                            ? 'border-[#DC2626] bg-[#DC2626]/10 text-[#DC2626] dark:text-[#F87171]'
                            : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A]'
                        }`}
                      >
                        <ThumbsDown className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{t('reel.voiceFeedbackDown')}</span>
                      </button>
                    </div>

                    {voiceFeedbackRating && (
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          maxLength={500}
                          value={voiceFeedbackComment}
                          onChange={(e) => setVoiceFeedbackComment(e.target.value)}
                          placeholder={t('reel.voiceFeedbackCommentPlaceholder')}
                          className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#1C1917] dark:text-[#FAF8F6]"
                        />
                        <PrimaryButton
                          onClick={() => void handleSubmitVoiceFeedback()}
                          loading={voiceFeedbackBusy}
                          className="shrink-0"
                        >
                          {t('reel.voiceFeedbackSubmit')}
                        </PrimaryButton>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'scenes' && (
        <div className="space-y-4">
          <div className="space-y-4 pb-4">
            {studioScenes.map((sc) => (
              <SceneCard
                key={sc.id}
                scene={sc}
                draft={sceneDrafts[sc.id]}
                aspectRatio={projectAspectRatio}
                projectCaptionPreset={project.caption_preset}
                narrationSource={projectNarrationSource}
                effects={projectEffects}
                visualCost={computeSceneVisualCost(sc)}
                voiceCost={computeSceneVoiceCost(sc)}
                sfxEnabled={Boolean(project.sfx_enabled)}
                sfxCost={computeSceneSfxCost(sc)}
                isRegeneratingSfx={regenSfxSceneId === sc.id}
                lipsyncModels={lipsyncConfig?.models}
                defaultLipSyncModel={project.lipsync_model ?? lipsyncConfig?.default_model_id}
                lipsyncMaxClipSeconds={lipsyncConfig?.max_clip_seconds}
                lipsyncPrices={prices}
                projectLipSyncConsentConfirmed={Boolean(project.lipsync_consent_confirmed)}
                isRegeneratingVisual={regenSceneId === sc.id}
                isRegeneratingVoice={regenVoiceSceneId === sc.id}
                isRegeneratingLipSync={regenLipSyncSceneId === sc.id}
                hasSaveError={failedSceneIds.has(sc.id)}
                activePickerField={
                  openPicker?.sceneId === sc.id ? openPicker.field : null
                }
                pickerDialogId={pickerDialogId}
                onRegisterRef={handleRegisterCardRef}
                onNarrationChange={handleNarrationChange}
                onSfxPromptChange={handleSfxPromptChange}
                onOpenPicker={handleOpenPicker}
                onOpenCaptionPicker={(sceneId) =>
                  setCaptionPickerState({ sceneId, scope: 'scene' })
                }
                onRegenerate={handleCardRegenerate}
                onRegenerateSfx={(sceneId, sfxPrompt) =>
                  void handleRegenerateSfx(sceneId, sfxPrompt)
                }
                onRegenerateLipSync={(sceneId, modelId, consentConfirmed) =>
                  void handleRegenerateLipSync(sceneId, modelId, consentConfirmed)
                }
                onExpandImage={handleExpandImage}
              />
            ))}
          </div>

          {dirtyIds.length > 0 && (
            <div
              className={`sticky bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] md:bottom-0 z-20 pt-2 pb-[max(env(safe-area-inset-bottom,0px),12px)] transition-[transform,opacity] duration-200 ease-out ${
                stickyBarEntered
                  ? 'opacity-100 translate-y-0'
                  : 'opacity-0 translate-y-3'
              }`}
            >
              <div className="rounded-2xl bg-white/95 dark:bg-[#171412]/95 backdrop-blur-md border border-[#EAE7E3] dark:border-[#2D2724] shadow-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-[#E5540A] shrink-0" aria-hidden="true" />
                  <span className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] tabular-nums">
                    {dirtyIds.length === 1
                      ? t('reel.unsavedChangesOne')
                      : t('reel.unsavedChangesMany', { count: dirtyIds.length })}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {confirmDiscard ? (
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('reel.discardConfirm')}
                      </span>
                      <button
                        type="button"
                        onClick={handleDiscardAll}
                        disabled={savingAll}
                        className="min-h-[44px] px-3.5 py-2 rounded-xl bg-[#DC2626] text-white text-sm font-semibold hover:opacity-90 disabled:opacity-50 transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
                      >
                        {t('reel.discardConfirmAction')}
                      </button>
                      <SecondaryButton
                        onClick={() => setConfirmDiscard(false)}
                        disabled={savingAll}
                      >
                        {t('common.cancel')}
                      </SecondaryButton>
                    </div>
                  ) : (
                    <>
                      <SecondaryButton
                        onClick={() => setConfirmDiscard(true)}
                        disabled={savingAll}
                      >
                        {t('common.discard')}
                      </SecondaryButton>
                      <PrimaryButton
                        onClick={() => void handleSaveAll()}
                        disabled={savingAll}
                        aria-busy={savingAll}
                      >
                        {savingAll ? t('reel.savingAll') : t('reel.saveAll')}
                      </PrimaryButton>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          <OptionPickerOverlay
            open={openPicker !== null}
            dialogId={pickerDialogId}
            title={
              openPicker?.field === 'transition'
                ? t('reel.pickerChooseTransition')
                : t('reel.pickerChooseMotion')
            }
            options={
              openPicker?.field === 'transition'
                ? transitionPickerOptions
                : motionPickerOptions
            }
            selectedValue={
              openPicker
                ? (() => {
                    const target = studioScenes.find((s) => s.id === openPicker.sceneId);
                    if (!target) return null;
                    const draft = sceneDrafts[target.id];
                    return openPicker.field === 'motion'
                      ? (draft?.motion_preset ?? target.motion_preset)
                      : (draft?.transition_preset ?? target.transition_preset);
                  })()
                : null
            }
            returnFocusTo={pickerTriggerRef.current}
            onSelect={handleSelectPickerValue}
            onClose={handleClosePicker}
          />

          <ExpandedImageOverlay
            image={expandedImage}
            returnFocusTo={expandTriggerRef.current}
            onClose={handleCloseExpandedImage}
          />
        </div>
      )}

      {tab === 'details' && (
        <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] max-w-lg space-y-3 text-sm">
          <div className="flex justify-between py-2 border-b border-[#EAE7E3] dark:border-[#2D2724]">
            <span className="text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.detailsNiche')}</span>
            <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">{project.sub_niche_name}</span>
          </div>
          <div className="flex justify-between py-2 border-b border-[#EAE7E3] dark:border-[#2D2724]">
            <span className="text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.detailsStyle')}</span>
            <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">{project.style_name}</span>
          </div>
          <div className="flex justify-between py-2 border-b border-[#EAE7E3] dark:border-[#2D2724]">
            <span className="text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.detailsLanguage')}</span>
            <span className="font-medium text-[#1C1917] dark:text-[#FAF8F6] uppercase">{project.reel_language}</span>
          </div>
          <div className="flex justify-between py-2 border-b border-[#EAE7E3] dark:border-[#2D2724]">
            <span className="text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.detailsLength')}</span>
            <span className="font-mono tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">{formattedDuration}</span>
          </div>
          <div className="flex justify-between py-2 border-b border-[#EAE7E3] dark:border-[#2D2724]">
            <span className="text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.detailsAspectRatio')}</span>
            <span className="font-mono tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
              {isLandscape ? '16:9 (1920x1080)' : '9:16 (1080x1920)'}
            </span>
          </div>
          <div className="flex justify-between py-2">
            <span className="text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.detailsCredits')}</span>
            <span className="font-mono font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
              {project.credits_final} {t('common.creditsSuffix')}
            </span>
          </div>
        </div>
      )}

      {/* Report Modal */}
      <ModalSheet
        open={reportOpen}
        onClose={() => {
          setReportOpen(false);
          setReportSent(false);
        }}
        title={t('reel.reportProblem')}
      >
        {reportSent ? (
          <p className="text-sm text-[#16A34A] dark:text-[#4ADE80] font-medium">{t('reel.reportSent')}</p>
        ) : (
          <form onSubmit={(e) => void handleReportSubmit(e)} className="space-y-4">
            <TextInput
              id="report-reason"
              label={t('reel.reportReason')}
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value)}
              required
            />
            <PrimaryButton type="submit" className="w-full">
              {t('reel.reportSubmit')}
            </PrimaryButton>
          </form>
        )}
      </ModalSheet>

      {/* Delete Confirm Modal */}
      <ModalSheet
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t('common.delete')}
      >
        <div className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('reel.deleteConfirm')}</p>
          <div className="flex gap-3">
            <SecondaryButton onClick={() => setDeleteOpen(false)} className="flex-1">
              {t('common.cancel')}
            </SecondaryButton>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleDelete()}
              className="flex-1 min-h-[44px] rounded-xl bg-[#DC2626] text-white text-sm font-semibold hover:opacity-90 disabled:opacity-60"
            >
              {t('common.delete')}
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* Upgrade Return Modal on 402 Insufficient Credits */}
      <UpgradePromptModal
        open={upgradeModal !== null}
        reason={upgradeModal?.reason ?? null}
        neededCredits={upgradeModal?.needed}
        availableCredits={upgradeModal?.available}
        busy={upgradeBusy}
        onConfirmUpgrade={() => void handleConfirmUpgrade()}
        onClose={() => setUpgradeModal(null)}
      />

      {/* Confirm Extra Credits on Resume (only shown if price table increased) */}
      <ModalSheet
        open={confirmResumeExtraCost !== null}
        onClose={() => !resumingStopped && setConfirmResumeExtraCost(null)}
        title={t('reel.resumeExtraCostTitle')}
      >
        <div className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
            {t('reel.resumeExtraCostBody', { credits: confirmResumeExtraCost ?? 0 })}
          </p>
          <div className="flex gap-3">
            <SecondaryButton
              onClick={() => setConfirmResumeExtraCost(null)}
              disabled={resumingStopped}
              className="flex-1"
            >
              {t('common.cancel')}
            </SecondaryButton>
            <PrimaryButton
              onClick={() => void handleResumeStopped(true)}
              loading={resumingStopped}
              className="flex-1"
            >
              {t('common.confirm')}
            </PrimaryButton>
          </div>
        </div>
      </ModalSheet>

      {/* Unsaved Changes Navigation Guard */}
      <ModalSheet
        open={pendingLeaveAction !== null}
        onClose={() => setPendingLeaveAction(null)}
        title={t('reel.unsavedLeaveTitle')}
      >
        <div className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
            {t('reel.unsavedLeaveBody', { count: dirtyIds.length })}
          </p>
          <div className="flex flex-col sm:flex-row gap-3">
            <SecondaryButton
              onClick={() => setPendingLeaveAction(null)}
              className="flex-1"
            >
              {t('reel.unsavedLeaveStay')}
            </SecondaryButton>
            <button
              type="button"
              onClick={() => {
                const action = pendingLeaveAction;
                setPendingLeaveAction(null);
                handleDiscardAll();
                action?.();
              }}
              className="flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-[#DC2626] text-white text-sm font-semibold hover:opacity-90 transition-opacity"
            >
              {t('reel.unsavedLeaveDiscard')}
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* Caption Style Picker Modal (bottom sheet on mobile, dialog on desktop) */}
      <ModalSheet
        open={captionPickerState !== null}
        onClose={() => !savingCaption && setCaptionPickerState(null)}
        title={t('reel.captionPickerTitle')}
      >
        {captionPickerState && (() => {
          const targetScene =
            studioScenes.find((s) => s.id === captionPickerState.sceneId) ??
            activeScene ??
            studioScenes[0] ??
            null;
          const pickerValue =
            captionPickerState.scope === 'scene' && targetScene
              ? getEffectiveCaptionPreset(targetScene, project)
              : project.caption_preset;
          const sampleImageUrl =
            (targetScene?.image_url && !targetScene.image_error ? targetScene.image_url : null) ??
            studioScenes.find((s) => Boolean(s.image_url) && !s.image_error)?.image_url ??
            null;

          return (
            <div className="space-y-4">
              {targetScene && (
                <div className="space-y-2">
                  <span className="block text-xs font-semibold uppercase tracking-wide text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('reel.captionScopeLabel')}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setCaptionPickerState((prev) =>
                          prev ? { ...prev, scope: 'all' } : prev
                        )
                      }
                      className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs font-semibold transition-colors ${
                        captionPickerState.scope === 'all'
                          ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                      }`}
                    >
                      {t('reel.captionScopeAll')}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setCaptionPickerState((prev) =>
                          prev ? { ...prev, scope: 'scene' } : prev
                        )
                      }
                      className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs font-semibold transition-colors ${
                        captionPickerState.scope === 'scene'
                          ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                      }`}
                    >
                      {t('reel.captionScopeScene', { num: targetScene.idx + 1 })}
                    </button>
                  </div>
                </div>
              )}

              <CaptionStylePicker
                value={pickerValue}
                onChange={(next) => void handleSelectStudioCaption(next)}
                language={project.reel_language}
                captionFont={project.caption_font ?? null}
                sampleImageUrl={sampleImageUrl}
                idPrefix="studio-caption-picker"
                compact
              />

              <CaptionFontPicker
                value={
                  project.caption_font ??
                  languages.find((l) => l.code === project.reel_language)?.caption_font ??
                  DEFAULT_CAPTION_FONT
                }
                onChange={(nextFont) => void handleSelectStudioCaptionFont(nextFont)}
                language={project.reel_language}
                label={t('reel.captionFontLabel')}
                idPrefix="studio-caption-font-picker"
                compact
              />

              {captionPickerState.scope === 'scene' &&
                targetScene &&
                Boolean(targetScene.caption_preset) && (
                  <div className="pt-2 border-t border-[#EAE7E3] dark:border-[#2D2724] flex justify-end">
                    <SecondaryButton
                      onClick={() => void handleResetSceneCaption(targetScene.id)}
                      disabled={savingCaption}
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>{t('reel.captionResetProject')}</span>
                    </SecondaryButton>
                  </div>
                )}
            </div>
          );
        })()}
      </ModalSheet>

      {/* Add Voice Modal for "no voice" reels */}
      <ModalSheet
        open={addVoiceOpen}
        onClose={() => !addVoiceBusy && setAddVoiceOpen(false)}
        title={t('reel.addVoiceModalTitle')}
      >
        <div className="space-y-4">
          <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
            {t('reel.addVoiceModalDesc')}
          </p>

          <VoicePicker
            voices={voices}
            languages={languages}
            addons={addonsConfig}
            language={addVoiceLanguage}
            onLanguageChange={(nextLang) => {
              setAddVoiceLanguage(nextLang);
              const fallback = pickFallbackVoiceForLanguage(nextLang);
              if (fallback) setAddVoiceId(fallback);
            }}
            voiceId={addVoiceId}
            onSelectStandardVoice={(nextVoiceId) => setAddVoiceId(nextVoiceId)}
            voiceProvider={addVoiceProvider}
            onSelectVoiceProvider={(nextProv) => setAddVoiceProvider(nextProv)}
            premiumVoiceId={addVoicePremiumId}
            onSelectPremiumVoice={(pv) => setAddVoicePremiumId(pv.id)}
            onlyFreeCredits={false}
            voiceSpeed={addVoiceSpeed}
            onVoiceSpeedChange={setAddVoiceSpeed}
            showSpeedSlider
            sliderId="studio-add-voice-speed"
            stopSignal={addVoiceOpen}
          />

          <div className="space-y-2 pt-2 border-t border-[#EAE7E3] dark:border-[#2D2724]">
            <label className="flex items-center gap-2.5 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
              <input
                type="checkbox"
                checked={addVoiceEnableCaptions}
                onChange={(e) => setAddVoiceEnableCaptions(e.target.checked)}
                className="accent-[#E5540A]"
              />
              <span>{t('reel.addVoiceEnableCaptions')}</span>
            </label>
            <label className="flex items-center gap-2.5 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
              <input
                type="checkbox"
                checked={addVoiceRenderAfter}
                onChange={(e) => setAddVoiceRenderAfter(e.target.checked)}
                className="accent-[#E5540A]"
              />
              <span>{t('reel.addVoiceRenderAfter')}</span>
            </label>
          </div>

          <div className="p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-1.5 text-xs">
            {addVoiceQuoteLoading ? (
              <div className="flex items-center gap-2 text-[#6B6560] dark:text-[#B0A8A2]">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{t('wizard.quoteLoading')}</span>
              </div>
            ) : addVoiceQuote ? (
              <>
                <div className="flex justify-between text-[#6B6560] dark:text-[#B0A8A2]">
                  <span>{t('reel.addVoiceQuoteVoice', { scenes: addVoiceQuote.sceneCount })}</span>
                  <span className="font-mono tabular-nums">{addVoiceQuote.voiceCredits}</span>
                </div>
                {addVoiceQuote.renderCredits > 0 && (
                  <div className="flex justify-between text-[#6B6560] dark:text-[#B0A8A2]">
                    <span>{t('reel.addVoiceQuoteRender')}</span>
                    <span className="font-mono tabular-nums">{addVoiceQuote.renderCredits}</span>
                  </div>
                )}
                <div className="pt-1.5 border-t border-[#EAE7E3] dark:border-[#2D2724] flex justify-between font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  <span>{t('reel.addVoiceQuoteTotal')}</span>
                  <span className="font-mono tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                    {addVoiceQuote.totalCredits} {t('common.creditsSuffix')}
                  </span>
                </div>
              </>
            ) : null}
          </div>

          <div className="flex gap-3">
            <SecondaryButton
              onClick={() => setAddVoiceOpen(false)}
              disabled={addVoiceBusy}
              className="flex-1"
            >
              {t('common.cancel')}
            </SecondaryButton>
            <PrimaryButton
              onClick={() => void handleExecuteAddVoice()}
              loading={addVoiceBusy}
              disabled={addVoiceBusy || addVoiceQuoteLoading || !addVoiceQuote}
              className="flex-1"
            >
              {addVoiceBusy
                ? t('reel.addVoiceSubmitting')
                : t('reel.addVoiceSubmit', { credits: addVoiceQuote?.totalCredits ?? 0 })}
            </PrimaryButton>
          </div>
        </div>
      </ModalSheet>

      <Toast
        toast={toast}
        onDismiss={dismissToast}
        hasStickyBar={tab === 'scenes' && dirtyIds.length > 0}
      />
    </div>
  );
};
