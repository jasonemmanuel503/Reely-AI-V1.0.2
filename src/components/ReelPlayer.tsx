import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  Film,
  Image as ImageIcon,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { reportClientError } from '../lib/api.ts';
import { ensureCaptionFontLoaded } from '../lib/captionFonts.ts';
import { drawCaptionOnCanvas, getEffectiveCaptionPreset } from '../lib/captions.ts';
import { t } from '../lib/i18n.ts';
import {
  computeCombinedSceneTransform,
  DEFAULT_SCENE_EFFECTS,
  drawAtmosphereVignetteOnCanvas,
  drawNoiseOverlayToCanvas,
  getAtmosphereImageFilter,
  getAtmosphereVignetteBackground,
  getEffectiveEffects,
  getNoiseGridDimensions,
  renderNoiseToCanvas,
  type SceneEffectValues,
} from '../lib/sceneEffects.ts';
import { exportReelVideo } from '../lib/videoExport.ts';
import { formatDurationSeconds } from '../shared/credits.ts';
import {
  BROWSER_EXPORT_MAX_SECONDS,
  ENABLE_BROWSER_EXPORT_FALLBACK,
} from '../shared/renderSpec.ts';
import type { AspectRatio, CaptionPreset, JobItem, SceneItem } from '../shared/types.ts';
import { FancySlider, PrimaryButton, SecondaryButton } from './ui/Primitives.tsx';

interface ReelPlayerProps {
  title: string;
  scenes: SceneItem[];
  captionPreset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  captionsEnabled?: boolean;
  aspectRatio?: AspectRatio;
  musicAudioUrl?: string | null;
  isFreeWatermarked?: boolean;
  showExportButtons?: boolean;
  liveEffectOverride?: Partial<SceneEffectValues> | null;
  selectedSceneId?: string | null;
  onActiveSceneChange?: (sceneIdx: number, sceneId: string) => void;
  onRetrySceneImage?: (sceneId: string) => void;
  retryingSceneId?: string | null;
  renderCost?: number;
  renderJob?: JobItem | null;
  hasRenderedVideo?: boolean;
  isRenderOutdated?: boolean;
  sfxEnabled?: boolean;
  startingRender?: boolean;
  downloadingMp4?: boolean;
  onStartServerRender?: () => void;
  onDownloadRenderedMp4?: () => void;
}

export const ReelPlayer: React.FC<ReelPlayerProps> = ({
  title,
  scenes,
  captionPreset,
  captionFont = null,
  languageCode = null,
  captionsEnabled = true,
  aspectRatio = '9:16',
  musicAudioUrl,
  isFreeWatermarked = false,
  showExportButtons = true,
  liveEffectOverride = null,
  selectedSceneId = null,
  onActiveSceneChange,
  onRetrySceneImage,
  retryingSceneId = null,
  renderCost,
  renderJob = null,
  hasRenderedVideo = false,
  isRenderOutdated = false,
  sfxEnabled = false,
  startingRender = false,
  downloadingMp4 = false,
  onStartServerRender,
  onDownloadRenderedMp4,
}) => {
  const isLandscape = aspectRatio === '16:9';
  const noiseDims = getNoiseGridDimensions(aspectRatio);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [musicVolume, setMusicVolume] = useState(0.25);
  const [currentMs, setCurrentMs] = useState(0);
  const [ambientTimeSec, setAmbientTimeSec] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportError, setExportError] = useState<string | null>(null);
  const [fontRevision, setFontRevision] = useState(0);

  const voiceAudioRef = useRef<HTMLAudioElement | null>(null);
  const musicAudioRef = useRef<HTMLAudioElement | null>(null);
  const sceneVideoRef = useRef<HTMLVideoElement | null>(null);
  const noiseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const captionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastScenePlayedRef = useRef<number>(-1);
  const lastReportedSceneIdRef = useRef<string>('');
  const lastNoiseTickRef = useRef<number>(0);
  const lastNoiseEffectKeyRef = useRef<string>('');
  const rafRef = useRef<number | null>(null);
  const lastTickRef = useRef<number>(0);

  const prefersReducedMotion = useMemo(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }, []);

  const timeline = useMemo(() => {
    let cursor = 0;
    return scenes.map((sc) => {
      const start = cursor;
      const dur = Math.max(2000, sc.duration_ms || 3500);
      cursor += dur;
      return {
        scene: sc,
        startMs: start,
        endMs: cursor,
      };
    });
  }, [scenes]);

  const totalMs = timeline.length ? timeline[timeline.length - 1].endMs : 0;

  const activeEntry = useMemo(() => {
    return (
      timeline.find((item) => currentMs >= item.startMs && currentMs < item.endMs) ??
      timeline[timeline.length - 1]
    );
  }, [timeline, currentMs]);

  const activeIdx = activeEntry ? activeEntry.scene.idx : 0;
  const activeSceneId = activeEntry?.scene.id ?? '';
  const sceneProgress = activeEntry
    ? Math.max(
        0,
        Math.min(1, (currentMs - activeEntry.startMs) / Math.max(1, activeEntry.endMs - activeEntry.startMs))
      )
    : 0;

  const activeEffects = activeEntry
    ? getEffectiveEffects(activeEntry.scene, liveEffectOverride)
    : DEFAULT_SCENE_EFFECTS;

  // Report active scene index/id to parent Studio when scrubbing or playing
  useEffect(() => {
    if (activeSceneId && activeSceneId !== lastReportedSceneIdRef.current) {
      lastReportedSceneIdRef.current = activeSceneId;
      onActiveSceneChange?.(activeIdx, activeSceneId);
    }
  }, [activeIdx, activeSceneId, onActiveSceneChange]);

  // Jump timeline to selectedSceneId when clicked in parent storyboard list
  useEffect(() => {
    if (!selectedSceneId || selectedSceneId === lastReportedSceneIdRef.current) return;
    const target = timeline.find((tItem) => tItem.scene.id === selectedSceneId);
    if (target) {
      lastReportedSceneIdRef.current = selectedSceneId;
      lastScenePlayedRef.current = -1;
      setCurrentMs(target.startMs);
    }
  }, [selectedSceneId, timeline]);

  // Smooth fade-in and fade-out gain envelope for background music
  useEffect(() => {
    const el = musicAudioRef.current;
    if (!el) return;
    if (muted || !musicAudioUrl || musicVolume <= 0) {
      el.volume = 0;
      return;
    }
    const fadeInMs = Math.min(1200, totalMs * 0.15);
    const fadeOutMs = Math.min(1500, totalMs * 0.2);
    let envelope = 1;
    if (fadeInMs > 0 && currentMs < fadeInMs) {
      envelope = Math.max(0.05, currentMs / fadeInMs);
    } else if (fadeOutMs > 0 && totalMs - currentMs < fadeOutMs) {
      envelope = Math.max(0.05, (totalMs - currentMs) / fadeOutMs);
    }
    el.volume = Math.max(0, Math.min(1, musicVolume * envelope));
  }, [currentMs, totalMs, musicVolume, muted, musicAudioUrl]);

  // Continuous playback + CapCut subtle shake loop
  useEffect(() => {
    const hasShake =
      !prefersReducedMotion &&
      activeEffects.shake_enabled &&
      (activeEffects.shake_intensity > 0 || activeEntry?.scene.motion_preset === 'shake_subtle');

    if (playing && totalMs > 0) {
      lastTickRef.current = performance.now();
      const step = (now: number) => {
        const dt = now - lastTickRef.current;
        lastTickRef.current = now;
        setCurrentMs((prev) => {
          const next = prev + dt;
          if (next >= totalMs) {
            lastScenePlayedRef.current = -1;
            return 0;
          }
          return next;
        });
        setAmbientTimeSec((prev) => prev + dt / 1000);
        rafRef.current = requestAnimationFrame(step);
      };
      rafRef.current = requestAnimationFrame(step);

      if (musicAudioRef.current && musicAudioUrl && !muted) {
        musicAudioRef.current.loop = true;
        void musicAudioRef.current.play().catch((err) => {
          console.warn('[ReelPlayer] music playback prevented:', err);
        });
      }

      return () => {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
      };
    }

    voiceAudioRef.current?.pause();
    musicAudioRef.current?.pause();

    if (!hasShake) {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      return;
    }

    lastTickRef.current = performance.now();
    const idleStep = (now: number) => {
      const dt = Math.min(80, now - lastTickRef.current);
      lastTickRef.current = now;
      setAmbientTimeSec((prev) => prev + dt / 1000);
      rafRef.current = requestAnimationFrame(idleStep);
    };
    rafRef.current = requestAnimationFrame(idleStep);

    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [
    playing,
    totalMs,
    musicAudioUrl,
    muted,
    prefersReducedMotion,
    activeEffects.shake_enabled,
    activeEffects.shake_intensity,
    activeEntry?.scene.motion_preset,
  ]);

  // Trigger scene voiceover when entering a new scene
  useEffect(() => {
    if (!playing || !activeEntry) return;
    if (lastScenePlayedRef.current !== activeEntry.scene.idx) {
      lastScenePlayedRef.current = activeEntry.scene.idx;
      if (voiceAudioRef.current && activeEntry.scene.audio_url && !muted) {
        voiceAudioRef.current.src = activeEntry.scene.audio_url;
        voiceAudioRef.current.currentTime = 0;
        voiceAudioRef.current.volume = 1;
        void voiceAudioRef.current.play().catch((err) => {
          console.warn('[ReelPlayer] voiceover playback prevented:', err);
        });
      }
    }
  }, [playing, activeEntry, muted]);

  useEffect(() => {
    if (voiceAudioRef.current) voiceAudioRef.current.muted = muted;
    if (musicAudioRef.current) musicAudioRef.current.muted = muted;
  }, [muted]);

  const hasReadyLipSyncVideo = Boolean(
    activeEntry?.scene.lipsync_video_url && activeEntry?.scene.lipsync_status === 'ready'
  );

  // Sync muted talking-character <video> element with timeline playback & scrubbing
  useEffect(() => {
    const vid = sceneVideoRef.current;
    if (!vid || !hasReadyLipSyncVideo || !activeEntry) return;

    const targetSec = Math.max(0, (currentMs - activeEntry.startMs) / 1000);
    if (vid.readyState >= 1) {
      const clampedTarget =
        Number.isFinite(vid.duration) && vid.duration > 0
          ? Math.min(targetSec, Math.max(0, vid.duration - 0.04))
          : targetSec;
      const drift = Math.abs(vid.currentTime - clampedTarget);
      if (!playing || drift > 0.35) {
        try {
          vid.currentTime = clampedTarget;
        } catch {
          // Ignore seek failures before metadata
        }
      }
    }

    const pastVideoEnd =
      Number.isFinite(vid.duration) && vid.duration > 0 && targetSec >= vid.duration - 0.04;

    if (playing && !pastVideoEnd) {
      if (vid.paused) {
        void vid.play().catch(() => {
          // Browser autoplay policies are bypassed since video is muted
        });
      }
    } else if (!vid.paused) {
      vid.pause();
    }
  }, [playing, currentMs, activeEntry, hasReadyLipSyncVideo]);

  // Render procedural film noise grain onto overlay canvas
  useEffect(() => {
    const canvas = noiseCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const effectKey = `${activeEffects.noise_enabled}|${activeEffects.noise_color}|${activeEffects.noise_size}|${activeEffects.noise_intensity}|${activeIdx}`;
    const effectChanged = effectKey !== lastNoiseEffectKeyRef.current;
    const now = performance.now();
    if (playing && !effectChanged && now - lastNoiseTickRef.current < 62) {
      return;
    }
    lastNoiseTickRef.current = now;
    lastNoiseEffectKeyRef.current = effectKey;
    const seed = playing
      ? Math.floor(ambientTimeSec * 16)
      : Math.floor(ambientTimeSec * 4) + activeIdx * 17;
    renderNoiseToCanvas(ctx, canvas.width, canvas.height, activeEffects, seed);
  }, [
    activeEffects.noise_enabled,
    activeEffects.noise_color,
    activeEffects.noise_size,
    activeEffects.noise_intensity,
    activeIdx,
    ambientTimeSec,
    playing,
    noiseDims.width,
    noiseDims.height,
  ]);

  // Load selected caption font on demand so live canvas immediately reflects changes
  useEffect(() => {
    if (!captionsEnabled || !captionFont) return;
    let cancelled = false;
    void ensureCaptionFontLoaded(captionFont).then((loaded) => {
      if (!cancelled && loaded) {
        setFontRevision((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [captionsEnabled, captionFont]);

  // Render shared captions onto overlay canvas so preview matches exported MP4 100%
  useEffect(() => {
    const canvas = captionCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (!captionsEnabled || !activeEntry?.scene.narration_text) return;
    drawCaptionOnCanvas(ctx, {
      width: canvas.width,
      height: canvas.height,
      narrationText: activeEntry.scene.narration_text,
      progress: sceneProgress,
      preset: getEffectiveCaptionPreset(activeEntry.scene, { caption_preset: captionPreset }),
      captionFont,
      languageCode,
      aspectRatio,
      wordTimings: activeEntry.scene.word_timings,
      durationMs: activeEntry.scene.duration_ms,
    });
  }, [
    captionsEnabled,
    activeEntry?.scene.narration_text,
    activeEntry?.scene.caption_preset,
    activeEntry?.scene.word_timings,
    activeEntry?.scene.duration_ms,
    sceneProgress,
    captionPreset,
    captionFont,
    languageCode,
    fontRevision,
    aspectRatio,
  ]);

  const togglePlay = () => {
    if (!playing) {
      lastScenePlayedRef.current = -1;
    }
    setPlaying((p) => !p);
  };

  const handleDownloadThumbnail = async () => {
    setExportError(null);
    const first = scenes.find((s) => Boolean(s.image_url) && !s.image_error);
    if (!first?.image_url) {
      setExportError(t('reel.sceneImageFailed'));
      return;
    }
    try {
      const effects = getEffectiveEffects(first, liveEffectOverride);
      const thumbWidth = isLandscape ? 1920 : 1080;
      const thumbHeight = isLandscape ? 1080 : 1920;
      const canvas = document.createElement('canvas');
      canvas.width = thumbWidth;
      canvas.height = thumbHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');

      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Failed to load scene image'));
        img.src = first.image_url;
      });

      const imgRatio = img.width / Math.max(1, img.height);
      const targetRatio = thumbWidth / thumbHeight;
      let drawW = thumbWidth;
      let drawH = thumbHeight;
      let drawX = 0;
      let drawY = 0;
      if (imgRatio > targetRatio) {
        drawH = thumbHeight;
        drawW = thumbHeight * imgRatio;
        drawX = (thumbWidth - drawW) / 2;
      } else {
        drawW = thumbWidth;
        drawH = thumbWidth / imgRatio;
        drawY = (thumbHeight - drawH) / 2;
      }

      ctx.save();
      ctx.filter = getAtmosphereImageFilter(effects.noise_atmosphere);
      ctx.drawImage(img, drawX, drawY, drawW, drawH);
      ctx.restore();

      drawAtmosphereVignetteOnCanvas(ctx, thumbWidth, thumbHeight, effects.noise_atmosphere);
      drawNoiseOverlayToCanvas(ctx, thumbWidth, thumbHeight, effects, 42);

      const gradStart = Math.round(thumbHeight * 0.62);
      const grad = ctx.createLinearGradient(0, gradStart, 0, thumbHeight);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0.72)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, gradStart, thumbWidth, thumbHeight - gradStart);

      ctx.fillStyle = '#FFFFFF';
      ctx.font = `bold ${isLandscape ? 64 : 56}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(
        title.slice(0, isLandscape ? 46 : 32),
        thumbWidth / 2,
        Math.round(thumbHeight * 0.87),
      );

      const a = document.createElement('a');
      a.href = canvas.toDataURL('image/png');
      a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'reely'}-thumb.png`;
      a.click();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setExportError(t('reel.downloadExportFailed', { reason }));
      reportClientError({ message: `Thumbnail export failed: ${reason}` });
    }
  };

  const handleDownloadVideo = async () => {
    if (exporting || !timeline.length) return;
    setExportError(null);
    setExporting(true);
    setExportProgress(2);
    setPlaying(false);
    try {
      const scenesWithEffects = scenes.map((sc) => {
        const eff = getEffectiveEffects(sc, liveEffectOverride);
        return { ...sc, ...eff };
      });
      const result = await exportReelVideo({
        title,
        scenes: scenesWithEffects,
        captionPreset,
        captionFont,
        languageCode,
        captionsEnabled,
        aspectRatio,
        musicUrl: musicAudioUrl,
        musicVolume: muted ? 0 : musicVolume,
        isWatermarked: isFreeWatermarked,
        onProgress: (pct) => setExportProgress(pct),
      });

      const url = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.filename;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'UNSUPPORTED_BROWSER') {
        setExportError(t('reel.downloadUnsupported'));
      } else {
        setExportError(t('reel.downloadExportFailed', { reason: msg }));
      }
      reportClientError({
        message: `Video export failed: ${msg}`,
        meta: { sceneCount: scenes.length, captionPreset },
      });
    } finally {
      setExporting(false);
    }
  };

  if (!scenes.length) return null;

  const transformCss = activeEntry
    ? computeCombinedSceneTransform({
        preset: activeEntry.scene.motion_preset,
        progress: sceneProgress,
        timeSec: ambientTimeSec,
        shakeEnabled: activeEffects.shake_enabled,
        shakeIntensity: activeEffects.shake_intensity,
        reducedMotion: prefersReducedMotion,
      })
    : undefined;

  const atmosphereFilter = getAtmosphereImageFilter(activeEffects.noise_atmosphere);
  const vignetteBg = getAtmosphereVignetteBackground(activeEffects.noise_atmosphere);
  const hasImageFailure = Boolean(activeEntry?.scene.image_error || !activeEntry?.scene.image_url);

  return (
    <div className="flex flex-col items-center gap-4">
      <audio ref={voiceAudioRef} preload="auto" />
      {musicAudioUrl && <audio ref={musicAudioRef} src={musicAudioUrl} loop preload="auto" />}

      {/* Aspect-Ratio Responsive Viewport (9:16 Vertical or 16:9 Landscape) */}
      <div
        className={`relative w-full rounded-3xl overflow-hidden bg-[#1C1917] border border-[#EAE7E3] dark:border-[#2D2724] shadow-lg select-none ${
          isLandscape ? 'max-w-[600px] aspect-video' : 'max-w-[330px] aspect-[9/16]'
        }`}
      >
        {hasReadyLipSyncVideo && activeEntry?.scene.lipsync_video_url ? (
          <video
            key={`${activeEntry.scene.id}:${activeEntry.scene.lipsync_video_url}`}
            ref={sceneVideoRef}
            src={activeEntry.scene.lipsync_video_url}
            poster={activeEntry.scene.image_url || undefined}
            muted
            playsInline
            preload="auto"
            className="w-full h-full object-cover"
            style={{
              filter: atmosphereFilter,
            }}
          />
        ) : !hasImageFailure && activeEntry?.scene.image_url ? (
          <img
            src={activeEntry.scene.image_url}
            alt={activeEntry.scene.narration_text}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover will-change-transform transition-opacity duration-300"
            style={{
              transform: transformCss,
              filter: atmosphereFilter,
            }}
          />
        ) : (
          <div className="w-full h-full bg-gradient-to-b from-[#292524] to-[#1C1917] flex flex-col items-center justify-center p-6 text-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-red-500/15 text-red-300 flex items-center justify-center">
              <AlertCircle className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-white">
              {activeEntry?.scene.status === 'stopped'
                ? t('reel.sceneImageStopped')
                : t('reel.sceneImageFailed')}
            </p>
            {activeEntry && onRetrySceneImage && (
              <button
                type="button"
                disabled={retryingSceneId === activeEntry.scene.id}
                onClick={() => onRetrySceneImage(activeEntry.scene.id)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#E5540A] text-white text-xs font-semibold hover:bg-[#B8420A] disabled:opacity-60"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    retryingSceneId === activeEntry.scene.id ? 'animate-spin' : ''
                  }`}
                />
                <span>{t('reel.sceneImageRetry')}</span>
              </button>
            )}
          </div>
        )}

        {/* Atmosphere Vignette Overlay */}
        {!hasImageFailure && vignetteBg !== 'none' && (
          <div
            className="pointer-events-none absolute inset-0"
            style={{ background: vignetteBg }}
          />
        )}

        {/* Procedural Film Noise Grain Overlay */}
        {!hasImageFailure && (
          <canvas
            ref={noiseCanvasRef}
            width={noiseDims.width}
            height={noiseDims.height}
            className="pointer-events-none absolute inset-0 w-full h-full"
            style={{
              opacity: activeEffects.noise_enabled ? activeEffects.noise_opacity / 100 : 0,
              imageRendering: 'pixelated',
            }}
          />
        )}

        {/* Scrim for caption readability */}
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-black/25" />

        {/* Shared 5-preset Caption Canvas Overlay (exact match with MP4 export) */}
        <canvas
          ref={captionCanvasRef}
          width={isLandscape ? 960 : 540}
          height={isLandscape ? 540 : 960}
          className="pointer-events-none absolute inset-0 w-full h-full"
        />

        {/* Watermark inside safe area for free tier */}
        {isFreeWatermarked && (
          <div className="pointer-events-none absolute top-14 right-4 px-2 py-0.5 rounded bg-black/35 text-[11px] font-semibold text-white/85">
            {t('brand.name')}
          </div>
        )}

        {/* Top scene indicator */}
        <div className="absolute top-3 inset-x-3 flex items-center justify-between gap-2">
          <span className="px-2.5 py-1 rounded-lg bg-black/45 text-[11px] font-mono tabular-nums text-white">
            {activeIdx + 1}/{scenes.length}
          </span>
          <button
            type="button"
            onClick={() => setMuted((m) => !m)}
            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-black/45 text-white hover:bg-black/65"
            aria-label={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>
        </div>

        {/* Bottom scrub bar & play button */}
        <div className="absolute bottom-3 inset-x-3 space-y-2">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={togglePlay}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-[#E5540A] text-white shadow-md hover:bg-[#B8420A] transition-colors"
              aria-label={playing ? 'Pause' : 'Play'}
            >
              {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
            </button>
            <div className="flex-1">
              <FancySlider
                id="player-timeline"
                ariaLabel="Timeline"
                min={0}
                max={Math.max(1, totalMs)}
                step={100}
                value={currentMs}
                trackVariant="dark"
                formatValue={(val) => formatDurationSeconds(val)}
                onChange={(val) => {
                  lastScenePlayedRef.current = -1;
                  setCurrentMs(val);
                }}
              />
            </div>
            <span className="text-xs font-mono tabular-nums text-white bg-black/45 px-2 py-1 rounded-lg">
              {formatDurationSeconds(currentMs)} / {formatDurationSeconds(totalMs)}
            </span>
          </div>
        </div>
      </div>

      {/* Music Volume Control */}
      {musicAudioUrl && (
        <div
          className={`w-full px-3.5 py-2.5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center gap-3 ${
            isLandscape ? 'max-w-[600px]' : 'max-w-[330px]'
          }`}
        >
          <label
            htmlFor="player-music-vol"
            className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] whitespace-nowrap"
          >
            {t('reel.musicVolumeLabel')}
          </label>
          <div className="flex-1">
            <FancySlider
              id="player-music-vol"
              ariaLabel={t('reel.musicVolumeLabel')}
              min={0}
              max={1}
              step={0.05}
              value={musicVolume}
              formatValue={(val) => `${Math.round(val * 100)}%`}
              onChange={(val) => setMusicVolume(val)}
            />
          </div>
          <span className="text-xs font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2] w-9 text-right">
            {Math.round(musicVolume * 100)}%
          </span>
        </div>
      )}

      {/* Export Error Notice */}
      {exportError && (
        <div
          role="alert"
          className={`w-full p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/20 dark:border-[#DC2626]/30 text-xs font-medium text-[#DC2626] dark:text-[#F87171] flex items-start gap-2 ${
            isLandscape ? 'max-w-[600px]' : 'max-w-[330px]'
          }`}
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{exportError}</span>
        </div>
      )}

      {/* Export Controls */}
      {showExportButtons && (() => {
        const isRenderActive = renderJob?.status === 'queued' || renderJob?.status === 'running';
        const isRenderDone = hasRenderedVideo || renderJob?.status === 'completed';
        const isRenderFailed = renderJob?.status === 'failed';
        const renderPct = renderJob?.progress ?? renderJob?.progress_pct ?? 0;
        const completedUnits = renderJob?.completed_units ?? 0;
        const totalUnits = renderJob?.total_units ?? scenes.length;
        const canBrowserFallback =
          !sfxEnabled &&
          ENABLE_BROWSER_EXPORT_FALLBACK &&
          totalMs > 0 &&
          totalMs <= BROWSER_EXPORT_MAX_SECONDS * 1000;

        return (
          <div
            className={`w-full space-y-3 ${isLandscape ? 'max-w-[600px]' : 'max-w-[330px]'}`}
          >
            {sfxEnabled && (
              <div className="w-full px-3 py-2 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs text-[#B8420A] dark:text-[#FF8C4C] space-y-0.5">
                <p className="font-semibold">{t('reel.sfxPreviewNote')}</p>
                <p className="text-[11px] opacity-90">{t('reel.sfxServerRenderRequired')}</p>
              </div>
            )}

            {isRenderActive && (
              <div className="w-full p-4 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="inline-flex items-center gap-2 font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                    <Loader2 className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C] animate-spin" />
                    <span>{t(renderJob?.message_key || 'reel.renderStepSegments')}</span>
                  </span>
                  <span className="font-mono font-semibold tabular-nums text-[#B8420A] dark:text-[#FF8C4C]">
                    {renderPct}%
                  </span>
                </div>

                <div className="h-2 rounded-full bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] overflow-hidden">
                  <div
                    className="h-full bg-[#E5540A] transition-all duration-500"
                    style={{ width: `${Math.max(4, renderPct)}%` }}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">
                  <span>
                    {t('reel.renderUnitsProgress', {
                      completed: completedUnits,
                      total: totalUnits,
                    })}
                  </span>
                  {renderJob?.eta_seconds !== null &&
                    renderJob?.eta_seconds !== undefined &&
                    renderJob.eta_seconds > 0 && (
                      <span>
                        {t('reel.renderEta', {
                          time: formatDurationSeconds(renderJob.eta_seconds * 1000),
                        })}
                      </span>
                    )}
                </div>
              </div>
            )}

            {isRenderFailed && (
              <div
                role="alert"
                className="w-full p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/20 dark:border-[#DC2626]/30 text-xs font-medium text-[#DC2626] dark:text-[#F87171] flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{t('reel.renderFailed')}</span>
              </div>
            )}

            {isRenderDone && isRenderOutdated && !isRenderActive && (
              <p className="text-xs text-[#B8420A] dark:text-[#FF8C4C] font-medium text-center">
                {t('reel.renderOutdatedNote')}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-center gap-2.5 w-full">
              {onStartServerRender ? (
                <>
                  {isRenderDone && onDownloadRenderedMp4 && (
                    <PrimaryButton
                      onClick={onDownloadRenderedMp4}
                      loading={downloadingMp4}
                      className="flex-1"
                    >
                      <Download className="w-4 h-4" />
                      <span>{t('reel.renderDownloadMp4')}</span>
                    </PrimaryButton>
                  )}

                  {!isRenderActive && (
                    isRenderDone ? (
                      <SecondaryButton
                        onClick={onStartServerRender}
                        disabled={startingRender || exporting}
                      >
                        <Film className="w-4 h-4" />
                        <span>
                          {t('reel.rerenderButton', { cost: renderCost ?? 0 })}
                        </span>
                      </SecondaryButton>
                    ) : (
                      <PrimaryButton
                        onClick={onStartServerRender}
                        loading={startingRender}
                        className="flex-1"
                      >
                        <Film className="w-4 h-4" />
                        <span>
                          {t('reel.renderButton', { cost: renderCost ?? 0 })}
                        </span>
                      </PrimaryButton>
                    )
                  )}
                </>
              ) : (
                canBrowserFallback && (
                  <PrimaryButton
                    onClick={() => void handleDownloadVideo()}
                    disabled={exporting}
                    className="flex-1"
                  >
                    <Download className="w-4 h-4" />
                    <span>
                      {exporting
                        ? t('reel.downloadPreparing', { pct: exportProgress })
                        : t('reel.downloadVideo')}
                    </span>
                  </PrimaryButton>
                )
              )}

              <SecondaryButton onClick={() => void handleDownloadThumbnail()} disabled={exporting}>
                <ImageIcon className="w-4 h-4" />
                <span>{t('reel.downloadThumb')}</span>
              </SecondaryButton>
            </div>

            {onStartServerRender && canBrowserFallback && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => void handleDownloadVideo()}
                  disabled={exporting}
                  className="text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] underline underline-offset-2 disabled:opacity-50"
                >
                  {exporting
                    ? t('reel.downloadPreparing', { pct: exportProgress })
                    : t('reel.renderBrowserFallback')}
                </button>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
};
