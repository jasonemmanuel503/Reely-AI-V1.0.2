import type {
  AdminCostEstimate,
  AspectRatio,
  CharacterConsistencyMode,
  CreditQuote,
  LengthTier,
  NarrationSource,
  QuoteLineItem,
  VisualDensity,
  VoiceTier,
} from './types.ts';
import {
  clampLipSyncMaxSeconds,
  DEFAULT_LIPSYNC_MAX_CLIP_SECONDS,
  getLipSyncCreditsPerSec,
  getLipSyncModelSpec,
  getLipSyncWholesaleUsdPerSec,
  normalizeLipSyncModelId,
  type LipSyncModelId,
} from './lipsyncModels.ts';

export const DEFAULT_PRICE_TABLE = {
  script_flat: 20,
  image_standard: 15,
  image_character: 30,
  voice_premium_per_sec: 1.2,
  voice_standard_per_sec: 0.3,
  export_per_30s_block: 10,
  captions_flat: 0,
  music_library_flat: 0,
  reference_analysis_per_file: 0,
  landscape_multiplier: 1.2,
  render_per_minute: 20,
  long_form_script_per_chapter: 15,
  narration_transcription_per_minute: 0,
  lipsync_per_second: 20,
  lipsync_kling_v2_std_per_sec: 20,
  lipsync_veed_fabric_480_per_sec: 28,
  lipsync_omnihuman_v2_per_sec: 36,
  lipsync_kling_v2_pro_per_sec: 40,
} as const;

export const PROCESSING_FEE_RATE = 0.03;
export const DEFAULT_KEY_SCENES_CHARACTER_SHARE = 0.4;
export const LONG_REEL_KEY_SCENES_THRESHOLD_S = 300;
export const LONG_SCRIPT_THRESHOLD_S = 300;
export const MAX_PROJECT_CHARACTERS = 2;

export const MIN_DURATION_SECONDS = 15;
export const MAX_DURATION_MINUTES = 60;
export const MAX_DURATION_SECONDS = MAX_DURATION_MINUTES * 60;
export const MIN_ADMIN_MAX_DURATION_MINUTES = 2;

export const VISUAL_DENSITY_SECONDS: Record<VisualDensity, number> = {
  rich: 8,
  balanced: 12,
  economy: 18,
};

export interface AdminUnitCostSettings {
  api_cost_image_usd: number;
  api_cost_tts_per_1k_chars_usd: number;
  api_cost_script_per_chapter_usd: number;
  api_cost_ref_analysis_usd: number;
  api_cost_lipsync_kling_v2_std_usd: number;
  api_cost_lipsync_veed_fabric_480_usd: number;
  api_cost_lipsync_omnihuman_v2_usd: number;
  api_cost_lipsync_kling_v2_pro_usd: number;
  lipsync_max_clip_seconds: number;
  credit_value_xaf: number;
  usd_to_xaf: number;
}

export const DEFAULT_ADMIN_UNIT_COSTS: AdminUnitCostSettings = {
  api_cost_image_usd: 0.02,
  api_cost_tts_per_1k_chars_usd: 0.004,
  api_cost_script_per_chapter_usd: 0.003,
  api_cost_ref_analysis_usd: 0.002,
  api_cost_lipsync_kling_v2_std_usd: 0.0562,
  api_cost_lipsync_veed_fabric_480_usd: 0.08,
  api_cost_lipsync_omnihuman_v2_usd: 0.105,
  api_cost_lipsync_kling_v2_pro_usd: 0.115,
  lipsync_max_clip_seconds: DEFAULT_LIPSYNC_MAX_CLIP_SECONDS,
  credit_value_xaf: 3.5,
  usd_to_xaf: 600,
};

export function normalizeVisualDensity(raw?: string | null): VisualDensity {
  if (raw === 'balanced' || raw === 'economy' || raw === 'rich') return raw;
  return 'rich';
}

export function normalizeAspectRatio(raw?: string | null): AspectRatio {
  return raw === '16:9' ? '16:9' : '9:16';
}

export function getSceneCountForDuration(
  durationSeconds: number,
  visualDensity: VisualDensity = 'rich',
): number {
  const safeSec = Math.max(15, Math.round(durationSeconds));
  if (visualDensity === 'rich') {
    if (safeSec === 30) return 5;
    if (safeSec === 60) return 8;
    if (safeSec === 90) return 12;
  }
  const interval = VISUAL_DENSITY_SECONDS[visualDensity] ?? VISUAL_DENSITY_SECONDS.rich;
  return Math.max(3, Math.round(safeSec / interval));
}

export function getSceneCountForLength(
  lengthTier: LengthTier,
  visualDensity: VisualDensity = 'rich',
): number {
  return getSceneCountForDuration(lengthTier, visualDensity);
}

export function getChapterCountForDuration(durationSeconds: number): number {
  if (durationSeconds <= LONG_SCRIPT_THRESHOLD_S) return 0;
  return Math.max(3, Math.ceil(durationSeconds / 90));
}

export function maxDurationMinutesToSeconds(
  maxDurationMinutes = MAX_DURATION_MINUTES,
): number {
  const safeMaxMinutes = Number.isFinite(maxDurationMinutes)
    ? Math.min(
        MAX_DURATION_MINUTES,
        Math.max(MIN_ADMIN_MAX_DURATION_MINUTES, Math.round(maxDurationMinutes)),
      )
    : MAX_DURATION_MINUTES;
  return safeMaxMinutes * 60;
}

export function clampDurationSeconds(
  requestedSeconds: number,
  maxDurationMinutes = MAX_DURATION_MINUTES,
): { durationSeconds: number; clamped: boolean; maxDurationSeconds: number } {
  const maxDurationSeconds = maxDurationMinutesToSeconds(maxDurationMinutes);
  const safeRequested = Number.isFinite(requestedSeconds)
    ? Math.round(requestedSeconds)
    : MIN_DURATION_SECONDS;
  const rounded = Math.max(MIN_DURATION_SECONDS, safeRequested);
  if (rounded > maxDurationSeconds) {
    return {
      durationSeconds: maxDurationSeconds,
      clamped: true,
      maxDurationSeconds,
    };
  }
  return {
    durationSeconds: rounded,
    clamped: false,
    maxDurationSeconds,
  };
}

export function migrateSavedDraftDurationSeconds(
  raw: unknown,
  maxDurationMinutes = MAX_DURATION_MINUTES,
): number | null {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const secondsCandidate = num < MIN_DURATION_SECONDS ? Math.round(num * 60) : num;
  return clampDurationSeconds(secondsCandidate, maxDurationMinutes).durationSeconds;
}

export function parseDurationInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Plain integer/decimal number -> seconds (e.g. "45")
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) ? Math.round(val) : null;
  }

  // Seconds with unit suffix (e.g. "45s", "45 sec", "45 seconds")
  const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)$/i);
  if (secMatch) {
    const val = Number(secMatch[1]);
    return Number.isFinite(val) ? Math.round(val) : null;
  }

  // Clock format mm:ss (e.g. "1:30", "0:45")
  const clockMatch = trimmed.match(/^(\d+)\s*:\s*(\d{1,2})$/);
  if (clockMatch) {
    const mins = Number(clockMatch[1]);
    const secs = Number(clockMatch[2]);
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs >= 60) {
      return null;
    }
    return mins * 60 + secs;
  }

  // Minute/second format (e.g. "1m", "1m 30s", "1m30s", "2 min 15 sec")
  const minSecMatch = trimmed.match(
    /^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)(?:\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)?)?$/i,
  );
  if (minSecMatch) {
    const mins = Number(minSecMatch[1]);
    const secs = minSecMatch[2] !== undefined ? Number(minSecMatch[2]) : 0;
    if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;
    return Math.round(mins * 60 + secs);
  }

  return null;
}

export function formatDurationReadable(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) {
    return `${total}s`;
  }
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (secs === 0) {
    return `${mins}m`;
  }
  return `${mins}m ${secs}s`;
}

export function getDurationSliderStops(maxDurationMinutes = MAX_DURATION_MINUTES): number[] {
  const maxSeconds = maxDurationMinutesToSeconds(maxDurationMinutes);
  const stops: number[] = [];
  for (let s = MIN_DURATION_SECONDS; s < 120 && s <= maxSeconds; s += 5) {
    stops.push(s);
  }
  for (let s = 120; s <= maxSeconds; s += 30) {
    stops.push(s);
  }
  if (stops[stops.length - 1] !== maxSeconds) {
    stops.push(maxSeconds);
  }
  return stops;
}

export function sliderIndexToDurationSeconds(
  index: number,
  maxDurationMinutes = MAX_DURATION_MINUTES,
): number {
  const stops = getDurationSliderStops(maxDurationMinutes);
  const clampedIdx = Math.max(0, Math.min(stops.length - 1, Math.round(index)));
  return stops[clampedIdx] ?? MIN_DURATION_SECONDS;
}

export function durationSecondsToSliderIndex(
  seconds: number,
  maxDurationMinutes = MAX_DURATION_MINUTES,
): number {
  const stops = getDurationSliderStops(maxDurationMinutes);
  const target = Math.round(seconds);
  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < stops.length; i++) {
    const diff = Math.abs(stops[i] - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export const SHORT_REEL_PAUSES_THRESHOLD_S = 60;
export const SHORT_REEL_DEFAULT_SCENE_PAUSE_S = 0.45;
export const MIN_SCENE_PAUSE_MS = 200;

export function getScriptWordTarget(
  durationSeconds: number,
  wordsPerSecond: number,
  visualDensity: VisualDensity = 'rich',
): number {
  if (durationSeconds >= SHORT_REEL_PAUSES_THRESHOLD_S) {
    return Math.round(durationSeconds * wordsPerSecond);
  }
  const sceneCount = getSceneCountForDuration(durationSeconds, visualDensity);
  const pauseBudgetSec = sceneCount * SHORT_REEL_DEFAULT_SCENE_PAUSE_S;
  const speechBudgetSec = Math.max(8, durationSeconds - pauseBudgetSec);
  return Math.max(15, Math.round(speechBudgetSec * wordsPerSecond));
}

export function shortenScenePausesToFitDuration<
  T extends { duration_ms: number; pause_after_ms: number },
>(
  scenes: T[],
  targetDurationSeconds: number,
): Array<{ pause_after_ms: number; duration_ms: number }> {
  if (targetDurationSeconds >= SHORT_REEL_PAUSES_THRESHOLD_S || scenes.length === 0) {
    return scenes.map((s) => ({
      pause_after_ms: s.pause_after_ms,
      duration_ms: s.duration_ms,
    }));
  }

  const targetMs = Math.max(MIN_DURATION_SECONDS, Math.round(targetDurationSeconds)) * 1000;
  const totalMs = scenes.reduce((acc, s) => acc + Math.max(0, Math.round(s.duration_ms)), 0);
  let excessMs = totalMs - targetMs;
  if (excessMs <= 0) {
    return scenes.map((s) => ({
      pause_after_ms: s.pause_after_ms,
      duration_ms: s.duration_ms,
    }));
  }

  const adjusted = scenes.map((s) => {
    const speechMs = Math.max(0, Math.round(s.duration_ms) - Math.round(s.pause_after_ms));
    const currentPause = Math.max(0, Math.round(s.pause_after_ms));
    const minPause = Math.min(currentPause, MIN_SCENE_PAUSE_MS);
    return {
      speechMs,
      pause_after_ms: currentPause,
      minPause,
      reducible: Math.max(0, currentPause - minPause),
    };
  });

  const totalReducible = adjusted.reduce((acc, a) => acc + a.reducible, 0);
  if (totalReducible <= 0) {
    return scenes.map((s) => ({
      pause_after_ms: s.pause_after_ms,
      duration_ms: s.duration_ms,
    }));
  }

  const targetTrim = Math.min(excessMs, totalReducible);
  const ratio = targetTrim / totalReducible;
  let trimmedSoFar = 0;

  for (const item of adjusted) {
    if (item.reducible <= 0) continue;
    const cut = Math.min(item.reducible, Math.floor(item.reducible * ratio));
    item.pause_after_ms -= cut;
    item.reducible -= cut;
    trimmedSoFar += cut;
  }

  // Distribute any remainder milliseconds cleanly across scenes with remaining headroom
  let rem = targetTrim - trimmedSoFar;
  for (const item of adjusted) {
    if (rem <= 0) break;
    if (item.reducible <= 0) continue;
    const cut = Math.min(item.reducible, rem);
    item.pause_after_ms -= cut;
    item.reducible -= cut;
    rem -= cut;
  }

  return adjusted.map((item) => ({
    pause_after_ms: item.pause_after_ms,
    duration_ms: item.speechMs + item.pause_after_ms,
  }));
}

export function normalizeKeyScenesShare(raw?: number | string | null): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_KEY_SCENES_CHARACTER_SHARE;
  if (num > 1 && num <= 100) return Math.min(1, Math.max(0.1, num / 100));
  return Math.min(1, Math.max(0.1, num));
}

export function getCharacterSceneCount(
  sceneCount: number,
  mode: CharacterConsistencyMode,
  keyScenesShare = DEFAULT_KEY_SCENES_CHARACTER_SHARE,
): number {
  if (sceneCount <= 0 || mode === 'off') return 0;
  if (mode === 'every_scene') return sceneCount;
  const share = normalizeKeyScenesShare(keyScenesShare);
  return Math.max(1, Math.min(sceneCount, Math.round(sceneCount * share)));
}

export function getRenderCreditCost(
  durationSeconds: number,
  customPrices?: Partial<Record<string, number>>,
): number {
  const prices = { ...DEFAULT_PRICE_TABLE, ...(customPrices ?? {}) };
  const safeDuration = Math.max(15, Math.round(durationSeconds));
  const isLegacyShort = safeDuration <= 90;
  const exportUnits = isLegacyShort
    ? Math.ceil(safeDuration / 30)
    : Math.ceil(safeDuration / 60);
  const exportUnitPrice = isLegacyShort
    ? prices.export_per_30s_block
    : (prices.render_per_minute ?? DEFAULT_PRICE_TABLE.render_per_minute);
  return Math.max(0, Math.round(exportUnits * exportUnitPrice));
}

export interface QuoteInput {
  lengthTier?: LengthTier;
  durationSeconds?: number;
  aspectRatio?: AspectRatio;
  visualDensity?: VisualDensity;
  hasCharacter: boolean;
  characterMode?: CharacterConsistencyMode;
  keyScenesShare?: number;
  styleMultiplier?: number;
  voiceTier: VoiceTier;
  userSuppliedImages?: boolean;
  userSuppliedVoice?: boolean;
  noVoice?: boolean;
  narrationSource?: NarrationSource;
  userSuppliedMusic?: boolean;
  referenceCount?: number;
  talkingCharacterEnabled?: boolean;
  lipsyncModel?: LipSyncModelId | string | null;
  lipsyncMaxClipSeconds?: number;
  prices?: Partial<Record<string, number>>;
}

/**
 * Authoritative credit quote calculation supporting:
 * - Legacy 30/60/90s short reels (exact historical 9:16 totals preserved: 141, 232, 277, 178, 352, 338)
 * - Continuous duration (15s..60m, clamped to MAX_DURATION_MINUTES)
 * - Visual density (rich ~8s, balanced ~12s, economy ~18s)
 * - Landscape 16:9 multiplier (`landscape_multiplier`) applied to image cost
 * - Two-stage long-form chapters (`long_form_script_per_chapter`) for >5 min scripts
 * - Per-minute render (`render_per_minute`) for >90s videos vs 30s block export for legacy shorts
 * - Line-by-line breakdown summing cleanly to `total`
 */
export function calculateCreditQuote(input: QuoteInput): CreditQuote {
  const prices = { ...DEFAULT_PRICE_TABLE, ...(input.prices ?? {}) };
  const durationSeconds = Math.max(
    15,
    Math.round(input.durationSeconds ?? input.lengthTier ?? 60),
  );
  const aspectRatio: AspectRatio = normalizeAspectRatio(input.aspectRatio);
  const visualDensity: VisualDensity = normalizeVisualDensity(input.visualDensity);

  const sceneCount = getSceneCountForDuration(durationSeconds, visualDensity);
  const chaptersCount = getChapterCountForDuration(durationSeconds);
  const styleMultiplier = input.styleMultiplier ?? 1;
  const landscapeMultiplier =
    aspectRatio === '16:9' ? (prices.landscape_multiplier ?? DEFAULT_PRICE_TABLE.landscape_multiplier) : 1;

  const scriptBase = prices.script_flat;
  const longFormChaptersCost =
    chaptersCount * (prices.long_form_script_per_chapter ?? DEFAULT_PRICE_TABLE.long_form_script_per_chapter);
  const script = Math.round(scriptBase + longFormChaptersCost);

  const effectiveMode: CharacterConsistencyMode = !input.hasCharacter
    ? 'off'
    : input.characterMode ?? 'every_scene';
  const characterSceneCount = getCharacterSceneCount(
    sceneCount,
    effectiveMode,
    input.keyScenesShare ?? DEFAULT_KEY_SCENES_CHARACTER_SHARE,
  );
  const standardSceneCount = Math.max(0, sceneCount - characterSceneCount);

  const characterImages = input.userSuppliedImages
    ? 0
    : Math.round(characterSceneCount * prices.image_character * styleMultiplier * landscapeMultiplier);
  const images = input.userSuppliedImages
    ? 0
    : Math.round(
        (characterSceneCount * prices.image_character +
          standardSceneCount * prices.image_standard) *
          styleMultiplier *
          landscapeMultiplier,
      );
  const standardImages = Math.max(0, images - characterImages);

  const isNoVoice = Boolean(input.noVoice) || input.narrationSource === 'none';
  const isCustomVoice = !isNoVoice && (Boolean(input.userSuppliedVoice) || input.narrationSource === 'custom');

  const voiceRate =
    input.voiceTier === 'premium'
      ? prices.voice_premium_per_sec
      : prices.voice_standard_per_sec;
  const voice =
    isNoVoice || isCustomVoice ? 0 : Math.round(durationSeconds * voiceRate);
  const transcriptionMinutes = isCustomVoice
    ? Math.max(1, Math.ceil(durationSeconds / 60))
    : 0;
  const transcriptionRate =
    prices.narration_transcription_per_minute ??
    DEFAULT_PRICE_TABLE.narration_transcription_per_minute ??
    0;
  const transcription = isCustomVoice
    ? Math.round(transcriptionMinutes * transcriptionRate)
    : 0;

  const isLegacyShort = durationSeconds <= 90;
  const exportUnits = isLegacyShort
    ? Math.ceil(durationSeconds / 30)
    : Math.ceil(durationSeconds / 60);
  const exportUnitPrice = isLegacyShort
    ? prices.export_per_30s_block
    : (prices.render_per_minute ?? DEFAULT_PRICE_TABLE.render_per_minute);
  const exportCost = Math.round(exportUnits * exportUnitPrice);

  const captions = Math.round(prices.captions_flat);
  const music = input.userSuppliedMusic ? 0 : Math.round(prices.music_library_flat);

  const referenceCount = Math.max(0, Math.round(input.referenceCount ?? 0));
  const referenceRate = prices.reference_analysis_per_file ?? 0;
  const referenceAnalysis = Math.round(referenceCount * referenceRate);

  const talkingEnabled =
    !isNoVoice && Boolean(input.talkingCharacterEnabled) && characterSceneCount > 0;
  const resolvedLipSyncModel = talkingEnabled ? normalizeLipSyncModelId(input.lipsyncModel) : null;
  const lipSyncCapSec = clampLipSyncMaxSeconds(input.lipsyncMaxClipSeconds);
  const avgSceneSpeechSeconds =
    sceneCount > 0 ? Math.max(1, Math.round(durationSeconds / sceneCount)) : 0;
  const perClipLipSyncSec = talkingEnabled ? Math.min(lipSyncCapSec, avgSceneSpeechSeconds) : 0;
  const lipsyncSeconds = talkingEnabled ? characterSceneCount * perClipLipSyncSec : 0;
  const lipsyncRatePerSec = resolvedLipSyncModel
    ? getLipSyncCreditsPerSec(resolvedLipSyncModel, prices)
    : 0;
  const lipsync = talkingEnabled ? Math.round(lipsyncSeconds * lipsyncRatePerSec) : 0;

  const total =
    script +
    images +
    voice +
    transcription +
    lipsync +
    exportCost +
    captions +
    music +
    referenceAnalysis;

  const lines: QuoteLineItem[] = [
    {
      key: chaptersCount > 0 ? 'script_long_form' : 'script_flat',
      label:
        chaptersCount > 0
          ? `Script & outline (${chaptersCount} chapters)`
          : 'Script & retention edit',
      unit: chaptersCount > 0 ? 'chapters' : 'reel',
      quantity: chaptersCount > 0 ? chaptersCount : 1,
      unit_credits:
        chaptersCount > 0
          ? prices.long_form_script_per_chapter ?? DEFAULT_PRICE_TABLE.long_form_script_per_chapter
          : prices.script_flat,
      credits: script,
    },
  ];

  if (characterSceneCount > 0) {
    lines.push({
      key: 'image_character',
      label:
        aspectRatio === '16:9'
          ? 'Character scenes (16:9 landscape)'
          : 'Character-consistent scenes',
      unit: 'scenes',
      quantity: characterSceneCount,
      unit_credits: Number((prices.image_character * styleMultiplier * landscapeMultiplier).toFixed(1)),
      credits: characterImages,
    });
  }

  if (standardSceneCount > 0) {
    lines.push({
      key: 'image_standard',
      label:
        aspectRatio === '16:9'
          ? 'Standard scenes (16:9 landscape)'
          : 'Standard scene visuals',
      unit: 'scenes',
      quantity: standardSceneCount,
      unit_credits: Number((prices.image_standard * styleMultiplier * landscapeMultiplier).toFixed(1)),
      credits: standardImages,
    });
  }

  if (isNoVoice) {
    lines.push({
      key: 'voice_none',
      label: 'No narrator voice',
      unit: 'sec',
      quantity: durationSeconds,
      unit_credits: 0,
      credits: 0,
    });
  } else if (isCustomVoice) {
    lines.push({
      key: 'narration_transcription_per_minute',
      label: 'Custom narration transcription',
      unit: 'min',
      quantity: transcriptionMinutes,
      unit_credits: transcriptionRate,
      credits: transcription,
    });
  } else {
    lines.push({
      key: input.voiceTier === 'premium' ? 'voice_premium_per_sec' : 'voice_standard_per_sec',
      label:
        input.voiceTier === 'premium'
          ? 'Premium narrator voice'
          : 'Standard narrator voice',
      unit: 'sec',
      quantity: durationSeconds,
      unit_credits: voiceRate,
      credits: voice,
    });
  }

  lines.push({
    key: isLegacyShort ? 'export_per_30s_block' : 'render_per_minute',
    label:
      aspectRatio === '16:9'
        ? '1920x1080 HD render & export'
        : '1080x1920 HD render & export',
    unit: isLegacyShort ? '30s block' : 'min',
    quantity: exportUnits,
    unit_credits: exportUnitPrice,
    credits: exportCost,
  });

  if (referenceCount > 0 || referenceAnalysis > 0) {
    lines.push({
      key: 'reference_analysis_per_file',
      label: 'Reference brief analysis',
      unit: 'files',
      quantity: referenceCount,
      unit_credits: referenceRate,
      credits: referenceAnalysis,
    });
  }

  if (talkingEnabled && resolvedLipSyncModel) {
    const modelSpec = getLipSyncModelSpec(resolvedLipSyncModel);
    lines.push({
      key: modelSpec.priceKey,
      label: `Talking character (${modelSpec.shortLabel}, ${characterSceneCount} scenes × ~${perClipLipSyncSec}s)`,
      unit: 'sec',
      quantity: lipsyncSeconds,
      unit_credits: lipsyncRatePerSec,
      credits: lipsync,
    });
  }

  lines.push({
    key: 'captions_flat',
    label: 'Animated captions',
    unit: 'reel',
    quantity: 1,
    unit_credits: captions,
    credits: captions,
  });

  lines.push({
    key: 'music_library_flat',
    label: 'Background music',
    unit: 'reel',
    quantity: 1,
    unit_credits: music,
    credits: music,
  });

  return {
    script,
    images,
    voice,
    transcription,
    lipsync,
    lipsync_seconds: lipsyncSeconds,
    lipsync_model: resolvedLipSyncModel,
    lipsync_rate_per_sec: lipsyncRatePerSec,
    export: exportCost,
    captions,
    music,
    reference_analysis: referenceAnalysis,
    reference_count: referenceCount,
    total,
    scene_count: sceneCount,
    character_scene_count: characterSceneCount,
    standard_scene_count: standardSceneCount,
    duration_seconds: durationSeconds,
    aspect_ratio: aspectRatio,
    visual_density: visualDensity,
    chapters_count: chaptersCount,
    landscape_multiplier: landscapeMultiplier,
    processing_fee_rate: PROCESSING_FEE_RATE,
    lines,
  };
}

export interface AvatarClipQuoteInput {
  durationSeconds: number;
  aspectRatio?: AspectRatio;
  voiceTier: VoiceTier;
  userSuppliedVoice?: boolean;
  lipsyncModel?: LipSyncModelId | string | null;
  lipsyncMaxClipSeconds?: number;
  prices?: Partial<Record<string, number>>;
}

export function calculateAvatarClipQuote(input: AvatarClipQuoteInput): CreditQuote {
  const prices = { ...DEFAULT_PRICE_TABLE, ...(input.prices ?? {}) };
  const aspectRatio: AspectRatio = normalizeAspectRatio(input.aspectRatio);
  const lipSyncCapSec = clampLipSyncMaxSeconds(input.lipsyncMaxClipSeconds);
  const billedSeconds = Math.min(lipSyncCapSec, Math.max(1, Math.round(input.durationSeconds || 5)));

  const voiceRate =
    input.voiceTier === 'premium'
      ? prices.voice_premium_per_sec
      : prices.voice_standard_per_sec;
  const voice = input.userSuppliedVoice ? 0 : Math.round(billedSeconds * voiceRate);

  const resolvedLipSyncModel = normalizeLipSyncModelId(input.lipsyncModel);
  const modelSpec = getLipSyncModelSpec(resolvedLipSyncModel);
  const lipsyncRatePerSec = getLipSyncCreditsPerSec(resolvedLipSyncModel, prices);
  const lipsync = Math.round(billedSeconds * lipsyncRatePerSec);

  const exportCost = Math.round(prices.export_per_30s_block ?? DEFAULT_PRICE_TABLE.export_per_30s_block);
  const total = voice + lipsync + exportCost;

  const lines: QuoteLineItem[] = [];
  if (!input.userSuppliedVoice) {
    lines.push({
      key: input.voiceTier === 'premium' ? 'voice_premium_per_sec' : 'voice_standard_per_sec',
      label: input.voiceTier === 'premium' ? 'Premium AI voice' : 'Standard AI voice',
      unit: 'sec',
      quantity: billedSeconds,
      unit_credits: voiceRate,
      credits: voice,
    });
  } else {
    lines.push({
      key: 'custom_audio',
      label: 'Your uploaded / recorded voice',
      unit: 'sec',
      quantity: billedSeconds,
      unit_credits: 0,
      credits: 0,
    });
  }

  lines.push({
    key: modelSpec.priceKey,
    label: `Talking avatar (${modelSpec.shortLabel}, ${billedSeconds}s)`,
    unit: 'sec',
    quantity: billedSeconds,
    unit_credits: lipsyncRatePerSec,
    credits: lipsync,
  });

  lines.push({
    key: 'export_per_30s_block',
    label: aspectRatio === '16:9' ? '1920x1080 MP4 render & captions' : '1080x1920 MP4 render & captions',
    unit: 'clip',
    quantity: 1,
    unit_credits: exportCost,
    credits: exportCost,
  });

  return {
    script: 0,
    images: 0,
    voice,
    transcription: 0,
    lipsync,
    lipsync_seconds: billedSeconds,
    lipsync_model: resolvedLipSyncModel,
    lipsync_rate_per_sec: lipsyncRatePerSec,
    export: exportCost,
    captions: 0,
    music: 0,
    reference_analysis: 0,
    reference_count: 0,
    total,
    scene_count: 1,
    character_scene_count: 1,
    standard_scene_count: 0,
    duration_seconds: billedSeconds,
    aspect_ratio: aspectRatio,
    visual_density: 'rich',
    chapters_count: 0,
    landscape_multiplier: 1,
    processing_fee_rate: PROCESSING_FEE_RATE,
    lines,
  };
}

export function calculateAdminApiCostEstimate(params: {
  quote: CreditQuote;
  unitCosts?: Partial<AdminUnitCostSettings>;
}): AdminCostEstimate {
  const costs = { ...DEFAULT_ADMIN_UNIT_COSTS, ...(params.unitCosts ?? {}) };
  const durationSec = Math.max(1, params.quote.duration_seconds ?? 60);
  const chapters = params.quote.chapters_count ?? 0;
  const scriptStages = params.quote.script > 0 ? (chapters > 0 ? chapters + 2 : 3) : 0;
  const script_usd = Number((scriptStages * costs.api_cost_script_per_chapter_usd).toFixed(4));

  const isLandscape = params.quote.aspect_ratio === '16:9';
  const imageCount = params.quote.images > 0 ? Math.max(0, params.quote.scene_count) : 0;
  const images_usd = Number(
    (imageCount * costs.api_cost_image_usd * (isLandscape ? 1.05 : 1)).toFixed(4),
  );

  // Average ~13.8 narration characters per spoken second (0 if user supplied audio)
  const estTtsChars = params.quote.voice > 0 ? durationSec * 13.8 : 0;
  const tts_usd = Number(((estTtsChars / 1000) * costs.api_cost_tts_per_1k_chars_usd).toFixed(4));

  const refCount = params.quote.reference_count ?? 0;
  const reference_analysis_usd = Number((refCount * costs.api_cost_ref_analysis_usd).toFixed(4));

  const lipsyncSec = Math.max(0, params.quote.lipsync_seconds ?? 0);
  const lipsyncWholesalePerSec =
    lipsyncSec > 0 && params.quote.lipsync_model
      ? getLipSyncWholesaleUsdPerSec(
          params.quote.lipsync_model,
          costs as unknown as Record<string, number>,
        )
      : 0;
  const lipsync_usd = Number((lipsyncSec * lipsyncWholesalePerSec).toFixed(4));

  const estimated_api_cost_usd = Number(
    (script_usd + images_usd + tts_usd + reference_analysis_usd + lipsync_usd).toFixed(4),
  );
  const estimated_revenue_xaf = Math.round(params.quote.total * costs.credit_value_xaf);
  const estimated_api_cost_xaf = Math.round(estimated_api_cost_usd * costs.usd_to_xaf);
  const estimated_margin_xaf = estimated_revenue_xaf - estimated_api_cost_xaf;
  const estimated_margin_pct =
    estimated_revenue_xaf > 0
      ? Number(((estimated_margin_xaf / estimated_revenue_xaf) * 100).toFixed(1))
      : 0;

  return {
    estimated_api_cost_usd,
    estimated_revenue_xaf,
    estimated_api_cost_xaf,
    estimated_margin_xaf,
    estimated_margin_pct,
    credit_value_xaf: costs.credit_value_xaf,
    breakdown_usd: {
      script_usd,
      images_usd,
      tts_usd,
      reference_analysis_usd,
      lipsync_usd,
    },
  };
}

export function calculateCheckoutTotal(baseAmountXaf: number): {
  base_xaf: number;
  fee_xaf: number;
  total_xaf: number;
} {
  const safeBase = Math.max(0, Math.round(baseAmountXaf));
  const fee_xaf = Math.ceil(safeBase * PROCESSING_FEE_RATE);
  return {
    base_xaf: safeBase,
    fee_xaf,
    total_xaf: safeBase + fee_xaf,
  };
}

export function formatXaf(amount: number): string {
  const rounded = Math.round(amount);
  return `${rounded.toLocaleString('en-US')} XAF`;
}

export function formatDurationSeconds(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

