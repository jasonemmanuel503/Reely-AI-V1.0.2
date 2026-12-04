import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  Contrast,
  Layers,
  Maximize2,
  Mic,
  PauseCircle,
  Play,
  RefreshCw,
  Scissors,
  Sparkles,
  Square,
  Sun,
  Volume2,
  Waves,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { t } from '../lib/i18n.ts';
import {
  computeCombinedSceneTransform,
  getAtmosphereImageFilter,
  getAtmosphereVignetteBackground,
  getNoiseGridDimensions,
  renderNoiseToCanvas,
  type SceneEffectValues,
} from '../lib/sceneEffects.ts';
import {
  CAPTION_PRESET_OPTIONS,
  getEffectiveCaptionPreset,
} from '../lib/captions.ts';
import {
  DEFAULT_LIPSYNC_MAX_CLIP_SECONDS,
  DEFAULT_LIPSYNC_MODEL_ID,
  getLipSyncCreditsPerSec,
  LIPSYNC_MODELS,
  normalizeLipSyncModelId,
} from '../shared/lipsyncModels.ts';
import {
  MOTION_PRESETS,
  TRANSITION_PRESETS,
  type AspectRatio,
  type CaptionPreset,
  type LipSyncModelCatalogItem,
  type LipSyncModelId,
  type LipSyncSceneStatus,
  type MotionPreset,
  type NarrationSource,
  type SceneItem,
  type TransitionPreset,
} from '../shared/types.ts';
import { type OptionPickerOption, OptionPickerTrigger } from './ui/OptionPicker.tsx';
import { SecondaryButton, TextArea } from './ui/Primitives.tsx';

export const MAX_NARRATION_CHARS = 500;

export interface SceneDraft {
  narration_text?: string;
  sfx_prompt?: string;
  motion_preset?: MotionPreset;
  transition_preset?: TransitionPreset;
}

export function normalizeNarrationInput(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

export function normalizeNarrationForCompare(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

export function isSceneDirty(scene: SceneItem, draft?: SceneDraft): boolean {
  if (!draft) return false;
  if (
    draft.narration_text !== undefined &&
    normalizeNarrationForCompare(draft.narration_text) !==
      normalizeNarrationForCompare(scene.narration_text)
  ) {
    return true;
  }
  if (
    draft.sfx_prompt !== undefined &&
    normalizeNarrationForCompare(draft.sfx_prompt) !==
      normalizeNarrationForCompare(scene.sfx_prompt ?? '')
  ) {
    return true;
  }
  if (draft.motion_preset !== undefined && draft.motion_preset !== scene.motion_preset) {
    return true;
  }
  if (
    draft.transition_preset !== undefined &&
    draft.transition_preset !== scene.transition_preset
  ) {
    return true;
  }
  return false;
}

function getMotionIcon(preset: MotionPreset): React.ReactNode {
  switch (preset) {
    case 'slow_zoom_in':
      return <ZoomIn className="w-4 h-4" />;
    case 'slow_zoom_out':
      return <ZoomOut className="w-4 h-4" />;
    case 'pan_left':
      return <ArrowLeft className="w-4 h-4" />;
    case 'pan_right':
      return <ArrowRight className="w-4 h-4" />;
    case 'pan_up':
      return <ArrowUp className="w-4 h-4" />;
    case 'pan_down':
      return <ArrowDown className="w-4 h-4" />;
    case 'push_in':
      return <Maximize2 className="w-4 h-4" />;
    case 'handheld_float':
      return <Waves className="w-4 h-4" />;
    case 'shake_subtle':
      return <Activity className="w-4 h-4" />;
  }
}

function getMotionHintClass(preset: MotionPreset): string {
  switch (preset) {
    case 'slow_zoom_in':
      return 'group-hover:scale-105';
    case 'slow_zoom_out':
      return 'group-hover:scale-95';
    case 'pan_left':
      return 'group-hover:-translate-x-0.5';
    case 'pan_right':
      return 'group-hover:translate-x-0.5';
    case 'pan_up':
      return 'group-hover:-translate-y-0.5';
    case 'pan_down':
      return 'group-hover:translate-y-0.5';
    case 'push_in':
      return 'group-hover:scale-110';
    case 'handheld_float':
      return 'group-hover:-rotate-3';
    case 'shake_subtle':
      return 'group-hover:rotate-3';
  }
}

function getTransitionIcon(preset: TransitionPreset): React.ReactNode {
  switch (preset) {
    case 'crossfade':
      return <Layers className="w-4 h-4" />;
    case 'dip_to_black':
      return <Contrast className="w-4 h-4" />;
    case 'slide':
      return <ArrowRightLeft className="w-4 h-4" />;
    case 'whip_pan':
      return <Zap className="w-4 h-4" />;
    case 'light_leak':
      return <Sun className="w-4 h-4" />;
    case 'glitch_cut':
      return <Scissors className="w-4 h-4" />;
  }
}

export function getMotionLabel(preset: MotionPreset): string {
  return t(`reel.motion_${preset}`);
}

export function getTransitionLabel(preset: TransitionPreset): string {
  return t(`reel.transition_${preset}`);
}

export function getMotionPickerOptions(): Array<OptionPickerOption<MotionPreset>> {
  return MOTION_PRESETS.map((preset) => ({
    value: preset,
    label: t(`reel.motion_${preset}`),
    description: t(`reel.motion_${preset}_desc`),
    icon: getMotionIcon(preset),
    hintClassName: getMotionHintClass(preset),
  }));
}

export function getTransitionPickerOptions(): Array<OptionPickerOption<TransitionPreset>> {
  return TRANSITION_PRESETS.map((preset) => ({
    value: preset,
    label: t(`reel.transition_${preset}`),
    description: t(`reel.transition_${preset}_desc`),
    icon: getTransitionIcon(preset),
  }));
}

export const SceneEditorPreview: React.FC<{
  imageUrl: string;
  imageError?: boolean;
  isStopped?: boolean;
  lipsyncVideoUrl?: string | null;
  lipsyncStatus?: LipSyncSceneStatus;
  alt: string;
  aspectRatio: AspectRatio;
  motionPreset: MotionPreset;
  effects: SceneEffectValues;
  retryingImage?: boolean;
  onRetryImage?: () => void;
  onExpand?: (triggerEl: HTMLButtonElement) => void;
}> = ({
  imageUrl,
  imageError,
  isStopped,
  lipsyncVideoUrl,
  lipsyncStatus,
  alt,
  aspectRatio,
  motionPreset,
  effects,
  retryingImage = false,
  onRetryImage,
  onExpand,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [imgState, setImgState] = useState<'loading' | 'loaded' | 'error'>(() =>
    imageUrl ? 'loading' : 'error'
  );
  const [playingMotion, setPlayingMotion] = useState(false);
  const [motionTransform, setMotionTransform] = useState<string | undefined>(undefined);
  const noiseDims = getNoiseGridDimensions(aspectRatio);
  const hasTalkingClip = Boolean(lipsyncVideoUrl && lipsyncStatus === 'ready');

  useEffect(() => {
    setImgState(imageUrl ? 'loading' : 'error');
  }, [imageUrl]);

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

  useEffect(() => {
    const vid = videoRef.current;
    if (hasTalkingClip && vid) {
      if (playingMotion) {
        vid.currentTime = 0;
        void vid.play().catch(() => setPlayingMotion(false));
      } else {
        vid.pause();
        vid.currentTime = 0;
      }
      setMotionTransform(undefined);
      return;
    }
    if (!playingMotion) {
      setMotionTransform(undefined);
      return;
    }

    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      setPlayingMotion(false);
      setMotionTransform(undefined);
      return;
    }

    let rafId = 0;
    const startMs = performance.now();
    const durationMs = 2400;

    const tick = (now: number) => {
      const elapsed = now - startMs;
      const progress = Math.min(1, elapsed / durationMs);
      setMotionTransform(
        computeCombinedSceneTransform({
          preset: motionPreset,
          progress,
          timeSec: elapsed / 1000,
          shakeEnabled: effects.shake_enabled,
          shakeIntensity: effects.shake_intensity,
        })
      );
      if (progress < 1) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        setPlayingMotion(false);
        setMotionTransform(undefined);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [playingMotion, motionPreset, effects.shake_enabled, effects.shake_intensity]);

  const filterCss = getAtmosphereImageFilter(effects.noise_atmosphere);
  const vignetteCss = getAtmosphereVignetteBackground(effects.noise_atmosphere);
  const showImage = Boolean(imageUrl) && !imageError && imgState !== 'error';

  const sizeClasses =
    aspectRatio === '16:9'
      ? 'w-full sm:w-[300px] lg:w-[380px] aspect-video mx-auto lg:mx-0'
      : 'w-full max-w-[min(240px,calc(70dvh*9/16))] sm:w-[min(220px,calc(70dvh*9/16))] lg:w-[min(260px,calc(70dvh*9/16))] aspect-[9/16] mx-auto md:mx-0';

  return (
    <div
      className={`relative rounded-xl overflow-hidden bg-[#1C1917] border border-[#EAE7E3] dark:border-[#2D2724] min-w-0 ${sizeClasses}`}
    >
      {hasTalkingClip && lipsyncVideoUrl ? (
        <>
          <video
            key={lipsyncVideoUrl}
            ref={videoRef}
            src={lipsyncVideoUrl}
            poster={imageUrl || undefined}
            playsInline
            preload="metadata"
            onEnded={() => setPlayingMotion(false)}
            className="w-full h-full object-contain"
            style={{
              filter: filterCss,
            }}
          />
          {vignetteCss !== 'none' && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ background: vignetteCss }}
            />
          )}
          <canvas
            ref={canvasRef}
            width={noiseDims.width}
            height={noiseDims.height}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 w-full h-full"
            style={{
              opacity: effects.noise_enabled ? effects.noise_opacity / 100 : 0,
              imageRendering: 'pixelated',
            }}
          />
          <div className="absolute bottom-2 right-2 z-10 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPlayingMotion((p) => !p)}
              aria-label={playingMotion ? t('reel.stopMotionPreview') : t('reel.previewMotion')}
              title={playingMotion ? t('reel.stopMotionPreview') : t('reel.previewMotion')}
              className="min-h-[36px] min-w-[36px] px-2 rounded-lg bg-black/65 hover:bg-black/85 text-white backdrop-blur-xs flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
            >
              {playingMotion ? (
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              )}
            </button>
          </div>
        </>
      ) : showImage ? (
        <>
          {imgState === 'loading' && (
            <div
              aria-hidden="true"
              className="absolute inset-0 animate-pulse bg-[#292524]"
            />
          )}
          <img
            src={imageUrl}
            alt={alt}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={() => setImgState('loaded')}
            onError={() => setImgState('error')}
            className={`w-full h-full object-contain transition-opacity duration-200 ${
              imgState === 'loaded' ? 'opacity-100' : 'opacity-0'
            }`}
            style={{
              filter: filterCss,
              transform: motionTransform,
              willChange: playingMotion ? 'transform' : undefined,
            }}
          />
          {vignetteCss !== 'none' && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ background: vignetteCss }}
            />
          )}
          <canvas
            ref={canvasRef}
            width={noiseDims.width}
            height={noiseDims.height}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 w-full h-full"
            style={{
              opacity: effects.noise_enabled ? effects.noise_opacity / 100 : 0,
              imageRendering: 'pixelated',
            }}
          />
          <div className="absolute bottom-2 right-2 z-10 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPlayingMotion((p) => !p)}
              aria-label={playingMotion ? t('reel.stopMotionPreview') : t('reel.previewMotion')}
              title={playingMotion ? t('reel.stopMotionPreview') : t('reel.previewMotion')}
              className="min-h-[36px] min-w-[36px] px-2 rounded-lg bg-black/65 hover:bg-black/85 text-white backdrop-blur-xs flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
            >
              {playingMotion ? (
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              )}
            </button>
            {onExpand && (
              <button
                type="button"
                onClick={(e) => onExpand(e.currentTarget)}
                aria-label={t('reel.expandImage')}
                title={t('reel.expandImage')}
                className="min-h-[36px] min-w-[36px] px-2 rounded-lg bg-black/65 hover:bg-black/85 text-white backdrop-blur-xs flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
              >
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </>
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center p-4 text-center gap-3">
          {isStopped ? (
            <PauseCircle className="w-7 h-7 text-amber-300 shrink-0" aria-hidden="true" />
          ) : (
            <AlertCircle className="w-7 h-7 text-red-300 shrink-0" aria-hidden="true" />
          )}
          <span className="text-sm font-medium leading-snug text-white/90">
            {isStopped ? t('reel.sceneImageStopped') : t('reel.sceneImageFailed')}
          </span>
          {onRetryImage && (
            <button
              type="button"
              onClick={onRetryImage}
              disabled={retryingImage}
              className="inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 text-white border border-white/25 text-xs font-semibold transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${retryingImage ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{t('reel.sceneImageRetry')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export const ExpandedImageOverlay: React.FC<{
  image: { url: string; alt: string } | null;
  returnFocusTo: HTMLElement | null;
  onClose: () => void;
}> = ({ image, returnFocusTo, onClose }) => {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!image) return;

    const prevOverflow = document.body.style.overflow;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevPosition = document.body.style.position;
    const prevTop = document.body.style.top;
    const prevWidth = document.body.style.width;
    const scrollY = window.scrollY;

    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.width = '100%';

    const rafId = window.requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        closeBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', onKeyDown);
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevOverflow;
      document.body.style.position = prevPosition;
      document.body.style.top = prevTop;
      document.body.style.width = prevWidth;
      window.scrollTo(0, scrollY);
      if (returnFocusTo && typeof returnFocusTo.focus === 'function') {
        window.requestAnimationFrame(() => returnFocusTo.focus());
      }
    };
  }, [image, onClose, returnFocusTo]);

  if (!image || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={image.alt}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4"
      onClick={onClose}
    >
      <button
        ref={closeBtnRef}
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        className="fixed top-4 right-4 z-10 min-h-[44px] min-w-[44px] rounded-xl bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
      >
        <X className="w-5 h-5" aria-hidden="true" />
      </button>
      <img
        src={image.url}
        alt={image.alt}
        referrerPolicy="no-referrer"
        onClick={(e) => e.stopPropagation()}
        className="max-w-full max-h-[90dvh] object-contain rounded-xl shadow-2xl"
      />
    </div>,
    document.body
  );
};

export interface SceneCardProps {
  scene: SceneItem;
  draft?: SceneDraft;
  aspectRatio: AspectRatio;
  projectCaptionPreset?: CaptionPreset;
  narrationSource?: NarrationSource;
  effects: SceneEffectValues;
  visualCost: number;
  voiceCost: number;
  lipsyncModels?: LipSyncModelCatalogItem[];
  defaultLipSyncModel?: LipSyncModelId;
  lipsyncMaxClipSeconds?: number;
  lipsyncPrices?: Record<string, number>;
  projectLipSyncConsentConfirmed?: boolean;
  isRegeneratingVisual: boolean;
  isRegeneratingVoice: boolean;
  isRegeneratingLipSync?: boolean;
  sfxEnabled?: boolean;
  sfxCost?: number;
  isRegeneratingSfx?: boolean;
  hasSaveError: boolean;
  activePickerField: 'motion' | 'transition' | null;
  pickerDialogId?: string;
  onRegisterRef: (sceneId: string, el: HTMLDivElement | null) => void;
  onNarrationChange: (sceneId: string, value: string) => void;
  onSfxPromptChange?: (sceneId: string, value: string) => void;
  onOpenPicker: (
    sceneId: string,
    field: 'motion' | 'transition',
    triggerEl: HTMLButtonElement
  ) => void;
  onOpenCaptionPicker?: (sceneId: string, triggerEl: HTMLButtonElement) => void;
  onRegenerate: (
    sceneId: string,
    opts: { regenerateVisual: boolean; regenerateVoice: boolean }
  ) => void;
  onRegenerateSfx?: (sceneId: string, sfxPrompt: string) => void;
  onRegenerateLipSync?: (
    sceneId: string,
    modelId: LipSyncModelId,
    consentConfirmed: boolean
  ) => void;
  onExpandImage: (imageUrl: string, alt: string, triggerEl: HTMLButtonElement) => void;
}

export const SceneCard = React.memo<SceneCardProps>(
  ({
    scene,
    draft,
    aspectRatio,
    projectCaptionPreset = 'bold_pop',
    narrationSource = 'ai',
    effects,
    visualCost,
    voiceCost,
    lipsyncModels,
    defaultLipSyncModel = DEFAULT_LIPSYNC_MODEL_ID,
    lipsyncMaxClipSeconds = DEFAULT_LIPSYNC_MAX_CLIP_SECONDS,
    lipsyncPrices,
    projectLipSyncConsentConfirmed = false,
    isRegeneratingVisual,
    isRegeneratingVoice,
    isRegeneratingLipSync = false,
    sfxEnabled = false,
    sfxCost = 1,
    isRegeneratingSfx = false,
    hasSaveError,
    activePickerField,
    pickerDialogId,
    onRegisterRef,
    onNarrationChange,
    onSfxPromptChange,
    onOpenPicker,
    onOpenCaptionPicker,
    onRegenerate,
    onRegenerateSfx,
    onRegenerateLipSync,
    onExpandImage,
  }) => {
    const isLandscape = aspectRatio === '16:9';
    const currentNarration = draft?.narration_text ?? scene.narration_text;
    const currentSfxPrompt = draft?.sfx_prompt ?? scene.sfx_prompt ?? '';
    const currentMotion = draft?.motion_preset ?? scene.motion_preset;
    const currentTransition = draft?.transition_preset ?? scene.transition_preset;
    const [selectedLipSyncModel, setSelectedLipSyncModel] = useState<LipSyncModelId>(() =>
      normalizeLipSyncModelId(scene.lipsync_model, defaultLipSyncModel)
    );
    const [inlineLipSyncConsent, setInlineLipSyncConsent] = useState<boolean>(
      Boolean(projectLipSyncConsentConfirmed)
    );
    useEffect(() => {
      if (projectLipSyncConsentConfirmed) {
        setInlineLipSyncConsent(true);
      }
    }, [projectLipSyncConsentConfirmed]);
    useEffect(() => {
      if (scene.lipsync_model) {
        setSelectedLipSyncModel(normalizeLipSyncModelId(scene.lipsync_model, defaultLipSyncModel));
      }
    }, [scene.lipsync_model, defaultLipSyncModel]);

    const narrationDirty =
      draft?.narration_text !== undefined &&
      normalizeNarrationForCompare(draft.narration_text) !==
        normalizeNarrationForCompare(scene.narration_text);
    const sfxDirty =
      draft?.sfx_prompt !== undefined &&
      normalizeNarrationForCompare(draft.sfx_prompt) !==
        normalizeNarrationForCompare(scene.sfx_prompt ?? '');
    const motionDirty =
      draft?.motion_preset !== undefined && draft.motion_preset !== scene.motion_preset;
    const transitionDirty =
      draft?.transition_preset !== undefined &&
      draft.transition_preset !== scene.transition_preset;
    const dirty = narrationDirty || sfxDirty || motionDirty || transitionDirty;

    const charCount = currentNarration.length;
    const counterToneClass =
      charCount >= MAX_NARRATION_CHARS
        ? 'text-[#DC2626] dark:text-[#F87171] font-semibold'
        : charCount >= Math.floor(MAX_NARRATION_CHARS * 0.9)
          ? 'text-[#D97706] dark:text-[#FBBF24] font-semibold'
          : 'text-[#6B6560] dark:text-[#B0A8A2]';

    const countId = `nar-count-${scene.id}`;
    const imageAlt = t('reel.sceneImageAlt', { num: scene.idx + 1 });

    const motionIcon = useMemo(() => getMotionIcon(currentMotion), [currentMotion]);
    const transitionIcon = useMemo(
      () => getTransitionIcon(currentTransition),
      [currentTransition]
    );

    return (
      <div
        ref={(el) => onRegisterRef(scene.id, el)}
        className={`p-4 sm:p-5 rounded-2xl border grid gap-4 items-start transition-colors ${
          isLandscape
            ? 'grid-cols-1 lg:grid-cols-[auto_minmax(0,1fr)]'
            : 'grid-cols-1 md:grid-cols-[auto_minmax(0,1fr)]'
        } ${
          hasSaveError
            ? 'bg-[#FEF2F2]/40 dark:bg-red-950/30 border-[#DC2626] dark:border-red-500/70 ring-2 ring-[#DC2626]/25'
            : dirty
              ? 'bg-white dark:bg-[#171412] border-[#FFB27A] dark:border-[#8A3D19] border-l-4 border-l-[#E5540A]'
              : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724]'
        }`}
      >
        <SceneEditorPreview
          imageUrl={scene.image_url}
          imageError={scene.image_error}
          isStopped={scene.status === 'stopped'}
          lipsyncVideoUrl={scene.lipsync_video_url}
          lipsyncStatus={scene.lipsync_status}
          alt={imageAlt}
          aspectRatio={aspectRatio}
          motionPreset={currentMotion}
          effects={effects}
          retryingImage={isRegeneratingVisual}
          onRetryImage={() =>
            onRegenerate(scene.id, {
              regenerateVisual: true,
              regenerateVoice: false,
            })
          }
          onExpand={
            scene.image_url && !scene.image_error
              ? (triggerEl) => onExpandImage(scene.image_url, imageAlt, triggerEl)
              : undefined
          }
        />

        <div className="flex-1 min-w-0 space-y-4">
          <div className="space-y-1.5 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor={`nar-${scene.id}`}
                className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
              >
                {t('reel.sceneEditNarration')} #{scene.idx + 1}
              </label>
              {dirty && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[#B8420A] dark:text-[#FF8C4C] text-[11px] font-semibold">
                  <Sparkles className="w-3 h-3" aria-hidden="true" />
                  {t('reel.unsavedBadge')}
                </span>
              )}
            </div>

            <TextArea
              id={`nar-${scene.id}`}
              value={currentNarration}
              maxLength={MAX_NARRATION_CHARS}
              aria-describedby={countId}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                }
              }}
              onChange={(e) => {
                const collapsed = normalizeNarrationInput(e.target.value).slice(
                  0,
                  MAX_NARRATION_CHARS
                );
                onNarrationChange(scene.id, collapsed);
              }}
            />

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span
                id={countId}
                aria-live="polite"
                className={`font-mono tabular-nums ${counterToneClass}`}
              >
                {t('reel.sceneNarrationLimit', { count: charCount })}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {scene.features_character && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[#B8420A] dark:text-[#FF8C4C] font-semibold">
                    {t('reel.sceneCharacterBadge')}
                  </span>
                )}
                {scene.voice_fallback_from && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 font-semibold">
                    {t('reel.sceneVoiceFallbackBadge')}
                  </span>
                )}
                {narrationSource === 'none' && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[#F5F2EC] dark:bg-[#241F1C] text-[#6B6560] dark:text-[#B0A8A2] font-semibold">
                    {t('reel.sceneNoVoiceBadge')}
                  </span>
                )}
                {narrationSource !== 'none' && scene.voice_outdated && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 font-semibold">
                    <Mic className="w-3 h-3 shrink-0" aria-hidden="true" />
                    <span>
                      {t('reel.sceneVoiceOutdated')} — {t('reel.sceneVoiceOutdatedHint')}
                    </span>
                  </span>
                )}
              </div>
            </div>
          </div>

          {sfxEnabled && (
            <div className="p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor={`sfx-${scene.id}`}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]"
                >
                  <Volume2 className="w-3.5 h-3.5 text-[#E5540A]" aria-hidden="true" />
                  <span>{t('reel.sfxPromptLabel')}</span>
                </label>
                {scene.sfx_error ? (
                  <span className="px-2 py-0.5 rounded-md bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300 text-[11px] font-semibold">
                    {t('reel.sfxErrorBadge')}
                  </span>
                ) : scene.sfx_url ? (
                  <span className="px-2 py-0.5 rounded-md bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] text-[11px] font-semibold">
                    {t('reel.sfxReadyBadge')}
                    {scene.sfx_duration_ms ? ` · ${(scene.sfx_duration_ms / 1000).toFixed(1)}s` : ''}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  id={`sfx-${scene.id}`}
                  type="text"
                  maxLength={400}
                  value={currentSfxPrompt}
                  placeholder={t('reel.sfxPromptPlaceholder')}
                  onChange={(e) => onSfxPromptChange?.(scene.id, e.target.value.slice(0, 400))}
                  className="flex-1 min-h-[40px] px-3 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-xs text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/50 focus:outline-none focus:border-[#E5540A]"
                />
                {onRegenerateSfx && (
                  <SecondaryButton
                    onClick={() => onRegenerateSfx(scene.id, currentSfxPrompt)}
                    disabled={isRegeneratingSfx || !currentSfxPrompt.trim()}
                    className="shrink-0"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${isRegeneratingSfx ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>
                      {isRegeneratingSfx
                        ? t('reel.sfxRegenerating')
                        : t('reel.sfxRegenerate', { cost: sfxCost })}
                    </span>
                  </SecondaryButton>
                )}
              </div>
            </div>
          )}

          <div
            className={`grid grid-cols-1 gap-3 ${
              isLandscape ? 'sm:grid-cols-2' : 'lg:grid-cols-2'
            }`}
          >
            <OptionPickerTrigger
              id={`mot-${scene.id}`}
              label={t('reel.sceneMotion')}
              valueLabel={getMotionLabel(currentMotion)}
              icon={motionIcon}
              open={activePickerField === 'motion'}
              controlsId={pickerDialogId}
              dirty={motionDirty}
              onOpen={(triggerEl) => onOpenPicker(scene.id, 'motion', triggerEl)}
            />

            <OptionPickerTrigger
              id={`trn-${scene.id}`}
              label={t('reel.sceneTransition')}
              valueLabel={getTransitionLabel(currentTransition)}
              icon={transitionIcon}
              open={activePickerField === 'transition'}
              controlsId={pickerDialogId}
              dirty={transitionDirty}
              onOpen={(triggerEl) => onOpenPicker(scene.id, 'transition', triggerEl)}
            />
          </div>

          {onOpenCaptionPicker && (() => {
            const effectiveCap = getEffectiveCaptionPreset(scene, {
              caption_preset: projectCaptionPreset,
            });
            const capOpt = CAPTION_PRESET_OPTIONS.find((o) => o.id === effectiveCap);
            const capLabel = capOpt ? t(capOpt.labelKey) : effectiveCap;
            const hasCustomCaption = Boolean(scene.caption_preset);
            return (
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2]">
                    {t('reel.captionPreset')}:
                  </span>
                  <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                    {capLabel}
                  </span>
                  {hasCustomCaption && (
                    <span className="px-1.5 py-0.5 rounded bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[#B8420A] dark:text-[#FF8C4C] text-[10px] font-semibold">
                      {t('reel.captionOverrideBadge')}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={(e) => onOpenCaptionPicker(scene.id, e.currentTarget)}
                  className="min-h-[44px] px-3 rounded-lg border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] transition-colors shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
                >
                  {t('reel.captionPreset')}
                </button>
              </div>
            );
          })()}

          <div className="flex flex-wrap gap-2.5 pt-1">
            <SecondaryButton
              onClick={() =>
                onRegenerate(scene.id, {
                  regenerateVisual: true,
                  regenerateVoice: false,
                })
              }
              disabled={isRegeneratingVisual}
              className="!whitespace-normal text-left"
            >
              <RefreshCw
                className={`w-4 h-4 shrink-0 ${isRegeneratingVisual ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>
                {scene.image_error || !scene.image_url
                  ? t('reel.sceneImageRetry')
                  : t('reel.sceneRegenerateVisual', { cost: visualCost })}
              </span>
            </SecondaryButton>
            {narrationSource !== 'none' && (
              <SecondaryButton
                onClick={() =>
                  onRegenerate(scene.id, {
                    regenerateVisual: false,
                    regenerateVoice: true,
                  })
                }
                disabled={isRegeneratingVoice}
                className={`!whitespace-normal text-left ${
                  scene.voice_error || scene.voice_status === 'failed'
                    ? 'border-red-300 dark:border-red-800/70 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950/60'
                    : scene.voice_outdated
                      ? 'border-amber-400 dark:border-amber-700/70 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-950/60'
                      : ''
                }`}
              >
                <Mic className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>
                  {scene.voice_error || scene.voice_status === 'failed'
                    ? t('reel.sceneVoiceRetry')
                    : t('reel.sceneRegenerateVoice', { cost: voiceCost })}
                </span>
              </SecondaryButton>
            )}
          </div>

          {onRegenerateLipSync &&
            (scene.features_character || (scene.lipsync_status && scene.lipsync_status !== 'off')) &&
            (() => {
              const lipStatus: LipSyncSceneStatus = scene.lipsync_status ?? 'off';
              const modelOptions =
                lipsyncModels && lipsyncModels.length > 0
                  ? lipsyncModels
                  : LIPSYNC_MODELS.map((m) => ({
                      ...m,
                      credits_per_sec: getLipSyncCreditsPerSec(m.id, lipsyncPrices),
                    }));
              const activeRate = getLipSyncCreditsPerSec(selectedLipSyncModel, lipsyncPrices);
              const cappedSec = Math.min(
                lipsyncMaxClipSeconds,
                Math.max(1, Math.ceil((scene.duration_ms || 3500) / 1000))
              );
              const lipCost = Math.max(1, Math.round(cappedSec * activeRate));
              const consentReady = Boolean(projectLipSyncConsentConfirmed || inlineLipSyncConsent);
              const mediaReady =
                Boolean(scene.image_url && scene.audio_url) &&
                !scene.image_error &&
                !scene.voice_error;
              const statusBadgeStyle =
                lipStatus === 'ready'
                  ? 'bg-[#16A34A]/10 dark:bg-[#16A34A]/20 text-[#15803D] dark:text-[#4ADE80] border-[#16A34A]/25 dark:border-[#16A34A]/40'
                  : lipStatus === 'fallback'
                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-800/60'
                    : lipStatus === 'processing' || lipStatus === 'queued'
                      ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] border-[#FFE4D1] dark:border-[#5C2B14]'
                      : 'bg-white dark:bg-[#171412] text-[#6B6560] dark:text-[#B0A8A2] border-[#EAE7E3] dark:border-[#2D2724]';

              return (
                <div className="p-3 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('reel.lipsyncSectionTitle')}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${statusBadgeStyle}`}
                    >
                      {t(`reel.lipsyncStatus_${lipStatus}`)}
                    </span>
                  </div>

                  {lipStatus === 'fallback' && scene.lipsync_fallback_reason && (
                    <p className="text-[11px] text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 rounded-lg px-2.5 py-1.5">
                      {scene.lipsync_fallback_reason}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={t('wizard.lipsyncModelLabel')}
                      value={selectedLipSyncModel}
                      onChange={(e) =>
                        setSelectedLipSyncModel(normalizeLipSyncModelId(e.target.value))
                      }
                      disabled={isRegeneratingLipSync}
                      className="flex-1 min-w-[180px] min-h-[40px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                    >
                      {modelOptions.map((m) => {
                        const r =
                          typeof m.credits_per_sec === 'number'
                            ? m.credits_per_sec
                            : getLipSyncCreditsPerSec(m.id, lipsyncPrices);
                        return (
                          <option key={m.id} value={m.id}>
                            {m.shortLabel} ({r} cr/s)
                          </option>
                        );
                      })}
                    </select>

                    <SecondaryButton
                      onClick={() =>
                        onRegenerateLipSync(scene.id, selectedLipSyncModel, consentReady)
                      }
                      disabled={
                        isRegeneratingLipSync ||
                        isRegeneratingVisual ||
                        isRegeneratingVoice ||
                        !mediaReady ||
                        !consentReady
                      }
                      className="!whitespace-normal text-left"
                    >
                      <Sparkles
                        className={`w-4 h-4 shrink-0 text-[#E5540A] ${
                          isRegeneratingLipSync ? 'animate-spin' : ''
                        }`}
                        aria-hidden="true"
                      />
                      <span>
                        {isRegeneratingLipSync
                          ? t('reel.lipsyncGenerating')
                          : lipStatus === 'ready'
                            ? t('reel.lipsyncRegenerate', { cost: lipCost })
                            : t('reel.lipsyncGenerate', { cost: lipCost })}
                      </span>
                    </SecondaryButton>
                  </div>

                  {!projectLipSyncConsentConfirmed && (
                    <label className="flex items-start gap-2 text-[11px] text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={inlineLipSyncConsent}
                        onChange={(e) => setInlineLipSyncConsent(e.target.checked)}
                        className="mt-0.5 w-3.5 h-3.5 accent-[#E5540A] shrink-0"
                      />
                      <span>{t('reel.lipsyncConsentInline')}</span>
                    </label>
                  )}
                </div>
              );
            })()}
        </div>
      </div>
    );
  }
);

SceneCard.displayName = 'SceneCard';
