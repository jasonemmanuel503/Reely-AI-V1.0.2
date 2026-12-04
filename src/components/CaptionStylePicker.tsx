import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { ensureCaptionFontLoaded } from '../lib/captionFonts.ts';
import { CAPTION_PRESET_OPTIONS, drawCaptionOnCanvas } from '../lib/captions.ts';
import { t } from '../lib/i18n.ts';
import type { CaptionPreset } from '../shared/types.ts';

const SAMPLE_CAPTIONS_BY_LANG: Record<string, string> = {
  en: 'Silent discipline beats loud announcements.',
  fr: 'La discipline silencieuse bat les grands discours.',
  es: 'La disciplina silenciosa vence los anuncios.',
  it: 'La disciplina silenziosa batte i grandi annunci.',
  de: 'Stille Disziplin schlagt laute Ankundigungen.',
  pt: 'A disciplina silenciosa vence anuncios ruidosos.',
};

const PRESET_HINT_KEYS: Record<CaptionPreset, string> = {
  bold_pop: 'wizard.captionBoldPopDesc',
  minimal: 'wizard.captionMinimalDesc',
  karaoke: 'wizard.captionKaraokeDesc',
  cinematic: 'wizard.captionCinematicDesc',
  neon_box: 'wizard.captionNeonBoxDesc',
  word_pop: 'wizard.captionWordPopDesc',
  word_highlight: 'wizard.captionWordHighlightDesc',
  karaoke_fill: 'wizard.captionKaraokeFillDesc',
  viral_stroke: 'wizard.captionViralStrokeDesc',
  typewriter: 'wizard.captionTypewriterDesc',
  word_bubble: 'wizard.captionWordBubbleDesc',
  glow_word: 'wizard.captionGlowWordDesc',
  stacked_active: 'wizard.captionStackedActiveDesc',
};

const CANVAS_WIDTH = 540;
const CANVAS_HEIGHT = 340;
const LOOP_DURATION_MS = 3200;
const MAX_FRAME_INTERVAL_MS = 45; // <= 24 fps cap
const STATIC_PREVIEW_PROGRESS = 0.42;

function drawBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  image: HTMLImageElement | null,
) {
  ctx.fillStyle = '#14110F';
  ctx.fillRect(0, 0, width, height);

  if (image && image.naturalWidth > 0 && image.naturalHeight > 0) {
    const imgRatio = image.naturalWidth / image.naturalHeight;
    const canvasRatio = width / height;
    let drawW = width;
    let drawH = height;
    let drawX = 0;
    let drawY = 0;
    if (imgRatio > canvasRatio) {
      drawH = height;
      drawW = height * imgRatio;
      drawX = (width - drawW) / 2;
    } else {
      drawW = width;
      drawH = width / imgRatio;
      drawY = (height - drawH) / 2;
    }
    ctx.drawImage(image, drawX, drawY, drawW, drawH);

    // Subtle dark editorial vignette for caption legibility
    const scrim = ctx.createLinearGradient(0, 0, 0, height);
    scrim.addColorStop(0, 'rgba(12, 10, 9, 0.25)');
    scrim.addColorStop(0.55, 'rgba(12, 10, 9, 0.35)');
    scrim.addColorStop(1, 'rgba(12, 10, 9, 0.72)');
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, width, height);
    return;
  }

  // Neutral dark editorial gradient fallback
  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  bgGrad.addColorStop(0, '#1E1A17');
  bgGrad.addColorStop(0.55, '#2A231E');
  bgGrad.addColorStop(1, '#12100E');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  const glow = ctx.createRadialGradient(
    width * 0.5,
    height * 0.32,
    12,
    width * 0.5,
    height * 0.32,
    width * 0.55,
  );
  glow.addColorStop(0, 'rgba(229, 84, 10, 0.22)');
  glow.addColorStop(1, 'rgba(229, 84, 10, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);
}

export interface CaptionStylePickerProps {
  value: CaptionPreset;
  onChange: (preset: CaptionPreset) => void;
  language?: string;
  captionFont?: string | null;
  sampleImageUrl?: string | null;
  label?: string;
  idPrefix?: string;
  compact?: boolean;
}

export const CaptionStylePicker: React.FC<CaptionStylePickerProps> = ({
  value,
  onChange,
  language = 'en',
  captionFont = null,
  sampleImageUrl = null,
  label,
  idPrefix,
  compact = false,
}) => {
  const autoId = useId();
  const groupLabelId = `${idPrefix ?? autoId}-label`;

  const cardRefs = useRef<Partial<Record<CaptionPreset, HTMLButtonElement | null>>>({});
  const canvasRefs = useRef<Partial<Record<CaptionPreset, HTMLCanvasElement | null>>>({});
  const visiblePresetsRef = useRef<Set<CaptionPreset>>(new Set());
  const loadedImageRef = useRef<HTMLImageElement | null>(null);
  const [imageReadyToken, setImageReadyToken] = useState(0);
  const [fontReadyToken, setFontReadyToken] = useState(0);
  const [hoveredPreset, setHoveredPreset] = useState<CaptionPreset | null>(null);
  const activeHoverRef = useRef<CaptionPreset | null>(null);
  const selectedRef = useRef<CaptionPreset>(value);

  selectedRef.current = value;
  activeHoverRef.current = hoveredPreset;

  const prefersReducedMotion = useMemo(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }, []);

  const sampleText = useMemo(() => {
    const code = (language || 'en').trim().toLowerCase().slice(0, 2);
    return SAMPLE_CAPTIONS_BY_LANG[code] ?? SAMPLE_CAPTIONS_BY_LANG.en;
  }, [language]);

  // Load selected caption font on demand so live previews update immediately
  useEffect(() => {
    let cancelled = false;
    if (!captionFont) return;
    void ensureCaptionFontLoaded(captionFont).then((loaded) => {
      if (!cancelled && loaded) {
        setFontReadyToken((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [captionFont]);

  // Preload optional sample scene image cleanly
  useEffect(() => {
    if (!sampleImageUrl) {
      loadedImageRef.current = null;
      setImageReadyToken((n) => n + 1);
      return;
    }

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      loadedImageRef.current = img;
      setImageReadyToken((n) => n + 1);
    };
    img.onerror = () => {
      if (cancelled) return;
      loadedImageRef.current = null;
      setImageReadyToken((n) => n + 1);
    };
    img.src = sampleImageUrl;

    return () => {
      cancelled = true;
    };
  }, [sampleImageUrl]);

  const drawPresetFrame = useCallback(
    (preset: CaptionPreset, progress: number) => {
      const canvas = canvasRefs.current[preset];
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      drawBackdrop(ctx, canvas.width, canvas.height, loadedImageRef.current);
      drawCaptionOnCanvas(ctx, {
        width: canvas.width,
        height: canvas.height,
        narrationText: sampleText,
        progress,
        preset,
        aspectRatio: '9:16',
        captionFont,
        languageCode: language,
      });
    },
    [sampleText, captionFont, language],
  );

  // Paint static frame for all presets whenever sample data, image, or font updates
  useEffect(() => {
    for (const opt of CAPTION_PRESET_OPTIONS) {
      drawPresetFrame(opt.id, STATIC_PREVIEW_PROGRESS);
    }
  }, [drawPresetFrame, imageReadyToken, fontReadyToken]);

  // Animate ONLY selected and hovered cards when visible on screen (<= 24 fps, paused offscreen)
  useEffect(() => {
    const visibleSet = visiblePresetsRef.current;
    let rafId = 0;
    let lastDrawMs = 0;
    let observer: IntersectionObserver | null = null;
    const startMs = performance.now();

    const getAnimatedTargets = (): CaptionPreset[] => {
      const targets: CaptionPreset[] = [];
      const sel = selectedRef.current;
      const hov = activeHoverRef.current;
      if (visibleSet.size === 0 || visibleSet.has(sel)) {
        targets.push(sel);
      }
      if (hov && hov !== sel && (visibleSet.size === 0 || visibleSet.has(hov))) {
        targets.push(hov);
      }
      return targets;
    };

    const tick = (now: number) => {
      if (typeof document !== 'undefined' && document.hidden) {
        rafId = 0;
        return;
      }
      const targets = getAnimatedTargets();
      if (targets.length === 0) {
        rafId = 0;
        return;
      }
      if (now - lastDrawMs >= MAX_FRAME_INTERVAL_MS) {
        lastDrawMs = now;
        const progress = ((now - startMs) % LOOP_DURATION_MS) / LOOP_DURATION_MS;
        for (const preset of targets) {
          drawPresetFrame(preset, progress);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const startTicker = () => {
      if (
        prefersReducedMotion ||
        rafId ||
        (typeof document !== 'undefined' && document.hidden) ||
        getAnimatedTargets().length === 0
      ) {
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const stopTicker = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const presetAttr = (entry.target as HTMLElement).dataset.captionPreset as
              | CaptionPreset
              | undefined;
            if (!presetAttr) continue;
            if (entry.isIntersecting) {
              visibleSet.add(presetAttr);
            } else {
              visibleSet.delete(presetAttr);
            }
          }
          if (getAnimatedTargets().length > 0) {
            startTicker();
          } else {
            stopTicker();
          }
        },
        { threshold: 0.05 },
      );

      for (const opt of CAPTION_PRESET_OPTIONS) {
        const el = cardRefs.current[opt.id];
        if (el) observer.observe(el);
      }
    } else {
      for (const opt of CAPTION_PRESET_OPTIONS) {
        visibleSet.add(opt.id);
      }
    }

    if (prefersReducedMotion) {
      return () => {
        observer?.disconnect();
        visibleSet.clear();
      };
    }

    const handleVisibility = () => {
      if (document.hidden) {
        stopTicker();
      } else {
        startTicker();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    startTicker();

    return () => {
      stopTicker();
      observer?.disconnect();
      visibleSet.clear();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [drawPresetFrame, prefersReducedMotion, imageReadyToken, fontReadyToken, value, hoveredPreset]);

  // Reset previously hovered/unselected cards back to a crisp static frame
  useEffect(() => {
    for (const opt of CAPTION_PRESET_OPTIONS) {
      if (opt.id !== value && opt.id !== hoveredPreset) {
        drawPresetFrame(opt.id, STATIC_PREVIEW_PROGRESS);
      }
    }
  }, [value, hoveredPreset, drawPresetFrame]);

  const handleRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const count = CAPTION_PRESET_OPTIONS.length;
    let nextIdx: number | null = null;

    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % count;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + count) % count;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = count - 1;
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      onChange(CAPTION_PRESET_OPTIONS[idx].id);
      return;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      const target = CAPTION_PRESET_OPTIONS[nextIdx];
      onChange(target.id);
      cardRefs.current[target.id]?.focus();
    }
  };

  return (
    <div className="space-y-2.5 min-w-0">
      {label && (
        <span id={groupLabelId} className="block text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
          {label}
        </span>
      )}

      <div
        role="radiogroup"
        aria-labelledby={label ? groupLabelId : undefined}
        aria-label={label ? undefined : t('wizard.captionStyleLabel')}
        className={`grid grid-rows-2 grid-flow-col auto-cols-[minmax(160px,46%)] gap-2.5 overflow-x-auto snap-x snap-mandatory pb-2 sm:pb-0 sm:overflow-visible sm:grid-rows-none sm:grid-flow-row sm:auto-cols-auto sm:gap-3 ${
          compact ? 'sm:grid-cols-3' : 'sm:grid-cols-2 md:grid-cols-3'
        }`}
      >
        {CAPTION_PRESET_OPTIONS.map((opt, idx) => {
          const selected = opt.id === value;
          return (
            <button
              key={opt.id}
              ref={(el) => {
                cardRefs.current[opt.id] = el;
              }}
              data-caption-preset={opt.id}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(opt.id)}
              onMouseEnter={() => setHoveredPreset(opt.id)}
              onMouseLeave={() => setHoveredPreset((cur) => (cur === opt.id ? null : cur))}
              onFocus={() => setHoveredPreset(opt.id)}
              onBlur={() => setHoveredPreset((cur) => (cur === opt.id ? null : cur))}
              onKeyDown={(e) => handleRadioKeyDown(e, idx)}
              className={`snap-start group relative flex flex-col rounded-xl border text-left overflow-hidden min-w-0 min-h-[44px] transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
                selected
                  ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                  : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
              }`}
            >
              <div className="relative w-full aspect-[16/10] bg-[#14110F] overflow-hidden">
                <canvas
                  ref={(el) => {
                    canvasRefs.current[opt.id] = el;
                  }}
                  width={CANVAS_WIDTH}
                  height={CANVAS_HEIGHT}
                  aria-hidden="true"
                  className="block w-full h-full object-cover"
                />
                {selected && (
                  <span
                    aria-hidden="true"
                    className="absolute top-2 right-2 w-6 h-6 rounded-full bg-[#E5540A] text-white flex items-center justify-center shadow-xs"
                  >
                    <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                  </span>
                )}
              </div>

              <div className="p-2.5 sm:p-3 space-y-0.5 min-w-0">
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  <span className="text-xs sm:text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                    {t(opt.labelKey)}
                  </span>
                  {selected && (
                    <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-[#B8420A] dark:text-[#FF8C4C] bg-[#FFE4D1] dark:bg-[#3D2114] px-1.5 py-0.5 rounded">
                      {t('wizard.captionSelected')}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] leading-snug line-clamp-1">
                  {t(PRESET_HINT_KEYS[opt.id])}
                </p>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};

