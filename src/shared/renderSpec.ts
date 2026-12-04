import {
  CAPTION_PRESETS,
  type AspectRatio,
  type CaptionPreset,
  type MotionPreset,
  type SceneItem,
} from './types.ts';

export const RENDER_FPS = 24;
export const BROWSER_EXPORT_MAX_SECONDS = 120;
export const WATERMARK_TEXT = 'Reely AI';

export const ENABLE_BROWSER_EXPORT_FALLBACK: boolean = (() => {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    return metaEnv?.VITE_ENABLE_BROWSER_EXPORT_FALLBACK === 'true';
  } catch {
    return false;
  }
})();

export const NOISE_GRID_WIDTH = 270;
export const NOISE_GRID_HEIGHT = 480;

export function getNoiseGridDimensions(aspectRatio: AspectRatio = '9:16'): {
  width: number;
  height: number;
} {
  return aspectRatio === '16:9'
    ? { width: NOISE_GRID_HEIGHT, height: NOISE_GRID_WIDTH }
    : { width: NOISE_GRID_WIDTH, height: NOISE_GRID_HEIGHT };
}

export function getRenderDimensions(aspectRatio: AspectRatio = '9:16'): {
  width: number;
  height: number;
} {
  return aspectRatio === '16:9'
    ? { width: 1920, height: 1080 }
    : { width: 1080, height: 1920 };
}

export const NOISE_COLOR_SWATCHES = [
  { id: 'black', labelKey: 'reel.noiseColorBlack', hex: '#000000' },
  { id: 'white', labelKey: 'reel.noiseColorWhite', hex: '#FFFFFF' },
  { id: 'warm_gray', labelKey: 'reel.noiseColorWarmGray', hex: '#A8A29E' },
  { id: 'brand_orange', labelKey: 'reel.noiseColorOrange', hex: '#FF6A1A' },
] as const;

export interface SceneEffectValues {
  noise_enabled: boolean;
  noise_color: string;
  noise_size: number;
  noise_intensity: number;
  noise_atmosphere: number;
  noise_opacity: number;
  shake_enabled: boolean;
  shake_intensity: number;
}

export const DEFAULT_SCENE_EFFECTS: SceneEffectValues = {
  noise_enabled: true,
  noise_color: '#000000',
  noise_size: 20,
  noise_intensity: 35,
  noise_atmosphere: 45,
  noise_opacity: 38,
  shake_enabled: true,
  shake_intensity: 35,
};

export const AUDIO_MIX_SPEC = {
  musicDuckedRatio: 0.62,
  fadeInMaxSec: 1.2,
  fadeInMaxFraction: 0.15,
  fadeOutMaxSec: 1.5,
  fadeOutMaxFraction: 0.2,
  defaultMusicVolume: 0.25,
  sampleRate: 48000,
} as const;

export function clampEffectPct(val: unknown, fallback = 35): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : fallback;
  return Math.max(0, Math.min(100, n));
}

export function normalizeHexColor(val: unknown, fallback = '#000000'): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return fallback;
}

export function parseHexRgb(hex: string): [number, number, number] {
  const normalized = normalizeHexColor(hex, '#000000');
  const r = parseInt(normalized.slice(1, 3), 16);
  const g = parseInt(normalized.slice(3, 5), 16);
  const b = parseInt(normalized.slice(5, 7), 16);
  return [
    Number.isFinite(r) ? r : 0,
    Number.isFinite(g) ? g : 0,
    Number.isFinite(b) ? b : 0,
  ];
}

export function normalizeSceneEffects(scene?: Partial<SceneItem> | null): SceneEffectValues {
  return {
    noise_enabled:
      scene?.noise_enabled !== undefined
        ? Boolean(scene.noise_enabled)
        : DEFAULT_SCENE_EFFECTS.noise_enabled,
    noise_color: normalizeHexColor(scene?.noise_color, DEFAULT_SCENE_EFFECTS.noise_color),
    noise_size: clampEffectPct(scene?.noise_size, DEFAULT_SCENE_EFFECTS.noise_size),
    noise_intensity: clampEffectPct(scene?.noise_intensity, DEFAULT_SCENE_EFFECTS.noise_intensity),
    noise_atmosphere: clampEffectPct(scene?.noise_atmosphere, DEFAULT_SCENE_EFFECTS.noise_atmosphere),
    noise_opacity: clampEffectPct(scene?.noise_opacity, DEFAULT_SCENE_EFFECTS.noise_opacity),
    shake_enabled:
      scene?.shake_enabled !== undefined
        ? Boolean(scene.shake_enabled)
        : DEFAULT_SCENE_EFFECTS.shake_enabled,
    shake_intensity: clampEffectPct(scene?.shake_intensity, DEFAULT_SCENE_EFFECTS.shake_intensity),
  };
}

export function getEffectiveEffects(
  scene: SceneItem,
  override?: Partial<SceneEffectValues> | null,
): SceneEffectValues {
  if (override) {
    return normalizeSceneEffects({ ...scene, ...override });
  }
  return normalizeSceneEffects(scene);
}

/**
 * CapCut-style organic subtle shake & breathing camera drift.
 * Canonical across live ReelPlayer, browser export, and server FFmpeg renderer.
 */
export function getCapCutShakeOffsets(
  timeSec: number,
  shakeIntensity: number,
  preset: MotionPreset,
  shakeEnabled = true,
): {
  dxPct: number;
  dyPct: number;
  rotDeg: number;
  extraScale: number;
} {
  if (!shakeEnabled) {
    return { dxPct: 0, dyPct: 0, rotDeg: 0, extraScale: 1 };
  }

  const effectiveStrength =
    shakeIntensity > 0 ? shakeIntensity : preset === 'shake_subtle' ? 28 : 0;

  if (effectiveStrength <= 0) {
    return { dxPct: 0, dyPct: 0, rotDeg: 0, extraScale: 1 };
  }

  const ratio = effectiveStrength / 100;
  const ampPct = 0.45 + ratio * 2.15;
  const dxPct =
    (Math.sin(timeSec * 1.45 + 0.3) * 0.55 +
      Math.sin(timeSec * 3.1 + 1.4) * 0.3 +
      Math.sin(timeSec * 6.4 + 2.2) * 0.15) *
    ampPct;

  const dyPct =
    (Math.cos(timeSec * 1.2 + 0.8) * 0.55 +
      Math.sin(timeSec * 2.75 + 2.1) * 0.3 +
      Math.cos(timeSec * 5.7 + 0.5) * 0.15) *
    ampPct;

  const rotDeg =
    (Math.sin(timeSec * 1.15 + 0.6) * 0.6 + Math.cos(timeSec * 2.6 + 1.9) * 0.4) *
    (0.2 + ratio * 0.95);

  const extraScale = 1.03 + ratio * 0.08;

  return { dxPct, dyPct, rotDeg, extraScale };
}

export interface SceneTransformValues {
  scale: number;
  translateXPct: number;
  translateYPct: number;
  rotateDeg: number;
}

export function computeSceneTransformValues(params: {
  preset: MotionPreset;
  progress: number;
  timeSec: number;
  shakeEnabled?: boolean;
  shakeIntensity: number;
  reducedMotion?: boolean;
}): SceneTransformValues {
  const p = Math.min(1, Math.max(0, params.progress));
  let baseScale = 1;
  let baseX = 0;
  let baseY = 0;

  switch (params.preset) {
    case 'slow_zoom_in':
      baseScale = 1 + p * 0.12;
      break;
    case 'slow_zoom_out':
      baseScale = 1.13 - p * 0.12;
      break;
    case 'push_in':
      baseScale = 1.02 + p * 0.13;
      break;
    case 'pan_left':
      baseScale = 1.12;
      baseX = 3 - p * 6;
      break;
    case 'pan_right':
      baseScale = 1.12;
      baseX = -3 + p * 6;
      break;
    case 'pan_up':
      baseScale = 1.12;
      baseY = 3 - p * 6;
      break;
    case 'pan_down':
      baseScale = 1.12;
      baseY = -3 + p * 6;
      break;
    case 'handheld_float':
      baseScale = 1.08;
      baseX = Math.sin(p * Math.PI * 2) * 1.3;
      baseY = Math.cos(p * Math.PI * 2) * 1.3;
      break;
    case 'shake_subtle':
      baseScale = 1.04 + p * 0.06;
      break;
    default:
      baseScale = 1 + p * 0.1;
      break;
  }

  if (params.reducedMotion) {
    return {
      scale: baseScale,
      translateXPct: baseX,
      translateYPct: baseY,
      rotateDeg: 0,
    };
  }

  const shake = getCapCutShakeOffsets(
    params.timeSec,
    params.shakeIntensity,
    params.preset,
    params.shakeEnabled ?? true,
  );

  return {
    scale: baseScale * shake.extraScale,
    translateXPct: baseX + shake.dxPct,
    translateYPct: baseY + shake.dyPct,
    rotateDeg: shake.rotDeg,
  };
}

export interface AtmosphereParams {
  brightnessFactor: number;
  contrastFactor: number;
  saturateFactor: number;
  ffmpegBrightness: number;
  centerAlpha: number;
  midAlpha: number;
  edgeAlpha: number;
}

export function getAtmosphereParams(atmosphere: number): AtmosphereParams {
  const a = clampEffectPct(atmosphere, 0) / 100;
  const brightnessFactor = 1 - a * 0.22;
  const contrastFactor = 1 + a * 0.22;
  const saturateFactor = 1 - a * 0.18;
  // FFmpeg eq filter brightness is additive in [-1..1]; CSS brightness(0.78) ~ -0.11 additive lift
  const ffmpegBrightness = -a * 0.12;
  const centerAlpha = a * 0.12;
  const midAlpha = a * 0.36;
  const edgeAlpha = Math.min(0.92, 0.25 + a * 0.62);
  return {
    brightnessFactor,
    contrastFactor,
    saturateFactor,
    ffmpegBrightness,
    centerAlpha,
    midAlpha,
    edgeAlpha,
  };
}

/**
 * Writes procedural film grain RGBA pixels directly into a byte buffer (usable by both
 * browser Canvas2D ImageData and Node PNG encoder).
 */
export function writeNoiseRgbaBuffer(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  effects: Pick<SceneEffectValues, 'noise_enabled' | 'noise_color' | 'noise_size' | 'noise_intensity'>,
  seedOffset: number,
  opacityScale = 1,
): void {
  data.fill(0);
  if (!effects.noise_enabled) return;

  const density = clampEffectPct(effects.noise_intensity, 0) / 100;
  if (density <= 0.01 || opacityScale <= 0.005) return;

  const sizePct = clampEffectPct(effects.noise_size, DEFAULT_SCENE_EFFECTS.noise_size) / 100;
  const refGridWidth = width > height ? NOISE_GRID_HEIGHT : NOISE_GRID_WIDTH;
  const blockSize = Math.max(1, Math.round((width / refGridWidth) * (1 + sizePct * 6)));
  const [r, g, b] = parseHexRgb(effects.noise_color);

  let state = (Math.floor(seedOffset * 9973) + 133791) | 0;
  if (state === 0) state = 2463534242;

  const speckleChance = 0.12 + density * 0.66;
  const maxDotAlpha = Math.round((70 + density * 185) * Math.max(0, Math.min(1, opacityScale)));

  for (let by = 0; by < height; by += blockSize) {
    const yEnd = Math.min(height, by + blockSize);
    for (let bx = 0; bx < width; bx += blockSize) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      const rand = (state >>> 0) / 4294967295;

      if (rand >= speckleChance) continue;

      const strength = Math.pow(rand / speckleChance, 0.75);
      const alpha = Math.round((0.35 + (1 - strength) * 0.65) * maxDotAlpha);
      const xEnd = Math.min(width, bx + blockSize);

      for (let py = by; py < yEnd; py++) {
        let idx = (py * width + bx) * 4;
        for (let px = bx; px < xEnd; px++) {
          data[idx] = r;
          data[idx + 1] = g;
          data[idx + 2] = b;
          data[idx + 3] = alpha;
          idx += 4;
        }
      }
    }
  }
}

/**
 * Generates radial atmosphere vignette + bottom caption readability scrim as raw RGBA pixels
 * so the FFmpeg server overlay matches Canvas2D preview stops identically.
 */
export function writeAtmosphereAndScrimRgbaBuffer(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  atmosphere: number,
  includeLegibilityScrim = true,
): void {
  const a = clampEffectPct(atmosphere, 0) / 100;
  const atm = getAtmosphereParams(atmosphere);
  const cx = width / 2;
  const cy = height / 2;
  const innerR = width * 0.18;
  const outerR = Math.hypot(width, height) * 0.56;
  const span = Math.max(1, outerR - innerR);
  const scrimTop = height * 0.62;
  const scrimSpan = Math.max(1, height - scrimTop);

  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const scrimAlpha =
      includeLegibilityScrim && y >= scrimTop
        ? ((y - scrimTop) / scrimSpan) * 0.65
        : 0;

    for (let x = 0; x < width; x++) {
      let vigAlpha = 0;
      if (a > 0.01) {
        const dx = x - cx;
        const dist = Math.hypot(dx, dy);
        const t = Math.max(0, Math.min(1, (dist - innerR) / span));
        if (t <= 0.26) {
          vigAlpha = (t / 0.26) * atm.centerAlpha;
        } else if (t <= 0.68) {
          const u = (t - 0.26) / 0.42;
          vigAlpha = atm.centerAlpha + u * (atm.midAlpha - atm.centerAlpha);
        } else {
          const u = (t - 0.68) / 0.32;
          vigAlpha = atm.midAlpha + u * (atm.edgeAlpha - atm.midAlpha);
        }
      }

      // Composite pure black vignette + bottom scrim: 1 - (1 - a1)(1 - a2)
      const combinedAlpha = 1 - (1 - vigAlpha) * (1 - scrimAlpha);
      const idx = (y * width + x) * 4;
      data[idx] = 0;
      data[idx + 1] = 0;
      data[idx + 2] = 0;
      data[idx + 3] = Math.round(Math.max(0, Math.min(1, combinedAlpha)) * 255);
    }
  }
}

// ---------------------------------------------------------------------------
// Canonical Caption Spec & Timing (used by Canvas2D Preview & Server ASS)
// ---------------------------------------------------------------------------

export interface CaptionPresetOption {
  id: CaptionPreset;
  labelKey: string;
}

export const CAPTION_PRESET_OPTIONS: CaptionPresetOption[] = [
  { id: 'bold_pop', labelKey: 'wizard.captionBoldPop' },
  { id: 'minimal', labelKey: 'wizard.captionMinimal' },
  { id: 'karaoke', labelKey: 'wizard.captionKaraoke' },
  { id: 'cinematic', labelKey: 'wizard.captionCinematic' },
  { id: 'neon_box', labelKey: 'wizard.captionNeonBox' },
  { id: 'word_pop', labelKey: 'wizard.captionWordPop' },
  { id: 'word_highlight', labelKey: 'wizard.captionWordHighlight' },
  { id: 'karaoke_fill', labelKey: 'wizard.captionKaraokeFill' },
  { id: 'viral_stroke', labelKey: 'wizard.captionViralStroke' },
  { id: 'typewriter', labelKey: 'wizard.captionTypewriter' },
  { id: 'word_bubble', labelKey: 'wizard.captionWordBubble' },
  { id: 'glow_word', labelKey: 'wizard.captionGlowWord' },
  { id: 'stacked_active', labelKey: 'wizard.captionStackedActive' },
];

export {
  CAPTION_FONTS,
  CAPTION_FONT_OPTIONS,
  DEFAULT_CAPTION_FONT,
  getCaptionFontOption,
  normalizeCaptionFont,
  resolveCaptionFontForScript,
  type CaptionFont,
  type CaptionFontOption,
  type ScriptFontResolution,
} from './captionFonts.ts';

export const PER_WORD_CAPTION_PRESETS = new Set<CaptionPreset>([
  'word_pop',
  'word_highlight',
  'karaoke_fill',
  'viral_stroke',
  'typewriter',
  'word_bubble',
  'glow_word',
  'stacked_active',
]);

export function getEffectiveCaptionPreset(
  scene: { caption_preset?: CaptionPreset | null } | null | undefined,
  project: { caption_preset?: CaptionPreset | null } | null | undefined,
): CaptionPreset {
  const candidate = scene?.caption_preset ?? project?.caption_preset;
  if (candidate && (CAPTION_PRESETS as readonly string[]).includes(candidate)) {
    return candidate as CaptionPreset;
  }
  return 'bold_pop';
}

export interface CaptionChunk {
  words: string[];
  startWordIdx: number;
}

export function cleanCaptionWords(narrationText: string): string[] {
  return (narrationText || '')
    .replace(/\[[^\]]+\]/g, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function getCaptionMaxWords(preset: CaptionPreset, aspectRatio: AspectRatio): number {
  const isLandscape = aspectRatio === '16:9';
  if (preset === 'word_pop') return 1;
  if (preset === 'word_highlight') return 4;
  if (preset === 'viral_stroke') return isLandscape ? 4 : 3;
  if (preset === 'word_bubble') return isLandscape ? 4 : 3;
  if (preset === 'glow_word') return isLandscape ? 5 : 3;
  if (preset === 'typewriter') return isLandscape ? 7 : 5;
  if (preset === 'stacked_active') return isLandscape ? 8 : 6;
  if (preset === 'karaoke_fill') return isLandscape ? 6 : 4;
  if (isLandscape) {
    if (preset === 'cinematic') return 8;
    if (preset === 'minimal') return 7;
    return 6;
  }
  if (preset === 'cinematic') return 6;
  if (preset === 'minimal') return 5;
  return 4;
}

export function buildCaptionChunks(narrationText: string, maxWordsPerChunk = 4): CaptionChunk[] {
  const words = cleanCaptionWords(narrationText);
  if (words.length === 0) return [];
  const chunks: CaptionChunk[] = [];
  for (let i = 0; i < words.length; i += maxWordsPerChunk) {
    chunks.push({
      words: words.slice(i, i + maxWordsPerChunk),
      startWordIdx: i,
    });
  }
  return chunks;
}

export interface CaptionLayoutMetrics {
  aspectRatio: AspectRatio;
  scale: number;
  maxLineWidth: number;
  safeMarginX: number;
  yAnchor: number;
}

export function getCaptionLayoutMetrics(
  width: number,
  height: number,
  aspectRatio?: AspectRatio,
): CaptionLayoutMetrics {
  const resolvedRatio: AspectRatio =
    aspectRatio ?? (width > height ? '16:9' : '9:16');
  const isLandscape = resolvedRatio === '16:9';
  const scale = isLandscape ? (height / 1080) * 0.88 : width / 1080;
  const maxLineRatio = isLandscape ? 0.78 : 0.86;
  const maxLineWidth = width * maxLineRatio;
  const safeMarginX = (width - maxLineWidth) / 2;
  const yAnchor = isLandscape ? height * 0.85 : height * 0.78;
  return {
    aspectRatio: resolvedRatio,
    scale,
    maxLineWidth,
    safeMarginX,
    yAnchor,
  };
}

export interface TimedCaptionEvent {
  startSec: number;
  endSec: number;
  words: string[];
  activeWordIdx: number;
  chunkIdx: number;
  totalChunks: number;
}

/**
 * Computes exact voice-timed caption cue slices for a scene so server ASS captions
 * advance word-by-word across spoken audio and hold cleanly across trailing pauses.
 * Per-word presets use real wordTimings when present and even timing otherwise.
 */
export function buildTimedCaptionEvents(params: {
  narrationText: string;
  durationMs: number;
  pauseAfterMs: number;
  preset: CaptionPreset;
  aspectRatio: AspectRatio;
  wordTimings?: Array<{ word: string; start_ms: number; end_ms: number }> | null;
}): TimedCaptionEvent[] {
  const timedWords = Array.isArray(params.wordTimings)
    ? params.wordTimings.filter((w) => w && typeof w.word === 'string' && w.word.trim().length > 0)
    : [];

  const maxWords = getCaptionMaxWords(params.preset, params.aspectRatio);
  const totalSec = Math.max(0.5, params.durationMs / 1000);

  if (timedWords.length > 0) {
    const words = timedWords.map((w) => w.word.trim());
    const chunks: CaptionChunk[] = [];
    for (let i = 0; i < words.length; i += maxWords) {
      chunks.push({
        words: words.slice(i, i + maxWords),
        startWordIdx: i,
      });
    }

    const events: TimedCaptionEvent[] = [];
    let prevEnd = 0;
    for (let g = 0; g < timedWords.length; g++) {
      const isFirstWord = g === 0;
      const isLastWord = g === timedWords.length - 1;
      const rawStart = Math.max(0, Number(timedWords[g].start_ms || 0) / 1000);
      const rawEnd = Math.max(rawStart + 0.06, Number(timedWords[g].end_ms || 0) / 1000);
      const nextRawStart = !isLastWord
        ? Math.max(rawEnd, Number(timedWords[g + 1].start_ms || 0) / 1000)
        : totalSec;

      const startSec = isFirstWord ? 0 : Math.min(totalSec - 0.06, Math.max(prevEnd, rawStart));
      const endSec = isLastWord
        ? totalSec
        : Math.min(totalSec, Math.max(startSec + 0.06, nextRawStart));
      prevEnd = endSec;

      const chunkIdx = Math.min(chunks.length - 1, Math.floor(g / maxWords));
      const chunk = chunks[chunkIdx];
      const activeWordIdx = Math.max(0, Math.min(chunk.words.length - 1, g - chunk.startWordIdx));

      events.push({
        startSec,
        endSec,
        words: chunk.words,
        activeWordIdx,
        chunkIdx,
        totalChunks: chunks.length,
      });
    }
    return events;
  }

  const words = cleanCaptionWords(params.narrationText);
  if (words.length === 0) return [];

  const chunks = buildCaptionChunks(params.narrationText, maxWords);
  const pauseSec = Math.max(0, Math.min(totalSec * 0.35, params.pauseAfterMs / 1000));
  const speechSec = Math.max(0.4, totalSec - pauseSec);

  const isPerWordPreset = PER_WORD_CAPTION_PRESETS.has(params.preset);
  const weights = isPerWordPreset
    ? words.map(() => 1)
    : words.map((w) => Math.max(2, w.length + 1));
  const weightSum = weights.reduce((a, b) => a + b, 0);

  const events: TimedCaptionEvent[] = [];
  let cursor = 0;

  for (let g = 0; g < words.length; g++) {
    const isLastWord = g === words.length - 1;
    const wordDur = (weights[g] / weightSum) * speechSec;
    const startSec = cursor;
    const endSec = isLastWord ? totalSec : Math.min(totalSec, cursor + wordDur);
    cursor += wordDur;

    const chunkIdx = Math.min(chunks.length - 1, Math.floor(g / maxWords));
    const chunk = chunks[chunkIdx];
    const activeWordIdx = Math.max(0, Math.min(chunk.words.length - 1, g - chunk.startWordIdx));

    events.push({
      startSec,
      endSec: Math.max(startSec + 0.06, endSec),
      words: chunk.words,
      activeWordIdx,
      chunkIdx,
      totalChunks: chunks.length,
    });
  }

  return events;
}
