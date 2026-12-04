import {
  calculateCreditQuote,
  getScriptWordTarget,
  normalizeVisualDensity,
  type QuoteInput,
} from './credits.ts';
import type { CreditQuote, VisualDensity, VoiceProvider } from './types.ts';
import {
  DEFAULT_VIDEO_PRICING_SETTINGS,
  getSfxPricing,
  type VideoPricingSettings,
} from './videoPricing.ts';

export const ELEVEN_V3_ESTIMATED_CHARS_PER_WORD = 6;
export const ELEVEN_V3_REFUND_UNDER_RATIO = 0.9; // refund if real chars < 90% of quoted (>10% below)
export const ELEVEN_V3_ABSORB_OVERSHOOT_RATIO = 1.15; // absorb up to +15%; shorten above that

export function estimateNarrationCharacters(
  durationSeconds: number,
  visualDensity: VisualDensity = 'rich',
): number {
  const safeDuration = Math.max(15, Math.round(durationSeconds));
  const wordTarget = getScriptWordTarget(safeDuration, 2.5, normalizeVisualDensity(visualDensity));
  return Math.max(60, Math.round(wordTarget * ELEVEN_V3_ESTIMATED_CHARS_PER_WORD));
}

export function calculateElevenV3Credits(params: {
  characters: number;
  settings?: Partial<VideoPricingSettings>;
}): { credits: number; wholesaleUsd: number; characters: number } {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...(params.settings ?? {}) };
  const safeChars = Math.max(1, Math.round(params.characters));
  const creditValueXaf = s.credit_value_xaf > 0 ? s.credit_value_xaf : 3.5;
  const usdToXaf = s.usd_to_xaf > 0 ? s.usd_to_xaf : 600;
  const creditValueUsd = creditValueXaf / usdToXaf;
  const wholesaleUsd = (safeChars / 1000) * s.api_cost_voice_eleven_v3_per_1k_chars_usd;
  const credits = Math.max(1, Math.ceil((wholesaleUsd * s.voice_eleven_v3_margin) / creditValueUsd));
  return {
    credits,
    wholesaleUsd: Number(wholesaleUsd.toFixed(6)),
    characters: safeChars,
  };
}

export function clampSfxSceneDurationSec(
  sceneDurationSec: number,
  maxSfxSecondsPerScene: number,
): number {
  const capped = Math.min(Math.max(0.5, sceneDurationSec), Math.max(0.5, maxSfxSecondsPerScene));
  return Math.max(0.5, Math.min(22, Number(capped.toFixed(2))));
}

export function calculateEligibleSfxQuote(params: {
  sceneDurationsSec: number[];
  animatedSceneFlags?: boolean[];
  sfxApplyToAnimatedScenes?: boolean;
  settings?: Partial<VideoPricingSettings>;
}): {
  eligibleSceneCount: number;
  sfxSeconds: number;
  credits: number;
  wholesaleUsd: number;
} {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...(params.settings ?? {}) };
  const sfxPricing = getSfxPricing(s);
  const applyAnimated = params.sfxApplyToAnimatedScenes ?? s.sfx_apply_to_animated_scenes;

  let eligibleCount = 0;
  let totalSec = 0;
  for (let i = 0; i < params.sceneDurationsSec.length; i++) {
    const isAnimated = Boolean(params.animatedSceneFlags?.[i]);
    if (isAnimated && !applyAnimated) continue;
    eligibleCount += 1;
    const rawDur = Math.max(0.5, Number(params.sceneDurationsSec[i] ?? sfxPricing.secondsPerScene));
    totalSec += clampSfxSceneDurationSec(rawDur, sfxPricing.secondsPerScene);
  }

  if (eligibleCount === 0 || totalSec <= 0) {
    return { eligibleSceneCount: 0, sfxSeconds: 0, credits: 0, wholesaleUsd: 0 };
  }

  const roundedSec = Number(totalSec.toFixed(2));
  const credits = Math.max(sfxPricing.minCredits, Math.ceil(roundedSec * sfxPricing.creditsPerSec));
  const wholesaleUsd = Number((roundedSec * sfxPricing.wholesaleUsdPerSec).toFixed(6));
  return {
    eligibleSceneCount: eligibleCount,
    sfxSeconds: Math.round(roundedSec),
    credits,
    wholesaleUsd,
  };
}

export interface ReelAddonsQuoteInput extends QuoteInput {
  voiceProvider?: VoiceProvider;
  sfxEnabled?: boolean;
  estimatedNarrationCharacters?: number;
  pricingSettings?: Partial<VideoPricingSettings>;
}

/**
 * Wraps `calculateCreditQuote` cleanly without altering its behavior.
 * When both add-ons are off (`voiceProvider !== 'eleven_v3'` and `!sfxEnabled`),
 * returns the exact `calculateCreditQuote(input)` output untouched.
 */
export function quoteReelWithAddons(input: ReelAddonsQuoteInput): CreditQuote {
  const base = calculateCreditQuote(input);
  const isNoVoice = Boolean(input.noVoice) || input.narrationSource === 'none';
  const useElevenV3 =
    !isNoVoice && input.voiceProvider === 'eleven_v3' && !input.userSuppliedVoice;
  const useSfx = Boolean(input.sfxEnabled);

  if (!useElevenV3 && !useSfx) {
    return base;
  }

  const settings = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...(input.pricingSettings ?? {}) };
  const durationSeconds = Math.max(
    15,
    Math.round(input.durationSeconds ?? input.lengthTier ?? base.duration_seconds ?? 60),
  );
  const visualDensity = normalizeVisualDensity(input.visualDensity);
  const lines = base.lines ? base.lines.map((l) => ({ ...l })) : [];

  let voiceCredits = base.voice;
  let elevenV3Chars: number | undefined;
  let totalDelta = 0;

  if (useElevenV3) {
    const estChars =
      typeof input.estimatedNarrationCharacters === 'number' && input.estimatedNarrationCharacters > 0
        ? Math.round(input.estimatedNarrationCharacters)
        : estimateNarrationCharacters(durationSeconds, visualDensity);
    const pv = calculateElevenV3Credits({ characters: estChars, settings });
    elevenV3Chars = pv.characters;
    totalDelta += pv.credits - base.voice;
    voiceCredits = pv.credits;

    const voiceIdx = lines.findIndex(
      (l) => l.key === 'voice_premium_per_sec' || l.key === 'voice_standard_per_sec',
    );
    const replacementLine = {
      key: 'voice_eleven_v3',
      label: 'Premium voice (Eleven v3)',
      unit: '1k chars',
      quantity: Number((estChars / 1000).toFixed(2)),
      unit_credits: Number(
        (pv.credits / Math.max(0.01, estChars / 1000)).toFixed(1),
      ),
      credits: pv.credits,
    };
    if (voiceIdx >= 0) {
      lines[voiceIdx] = replacementLine;
    } else {
      lines.push(replacementLine);
    }
  }

  let sfxCredits = 0;
  let sfxSeconds = 0;
  if (useSfx) {
    const sceneCount = Math.max(1, base.scene_count);
    const perSceneDur = durationSeconds / sceneCount;
    const isTalkingActive =
      Boolean(input.talkingCharacterEnabled) && (base.character_scene_count ?? 0) > 0;
    const animatedFlags = Array.from(
      { length: sceneCount },
      (_, idx) => isTalkingActive && idx < (base.character_scene_count ?? 0),
    );
    const sfxQuote = calculateEligibleSfxQuote({
      sceneDurationsSec: Array.from({ length: sceneCount }, () => perSceneDur),
      animatedSceneFlags: animatedFlags,
      settings,
    });
    sfxCredits = sfxQuote.credits;
    sfxSeconds = sfxQuote.sfxSeconds;
    totalDelta += sfxCredits;

    if (sfxCredits > 0) {
      lines.push({
        key: 'sfx',
        label: 'Sound effects (AI)',
        unit: 'sec',
        quantity: sfxSeconds,
        unit_credits: Number(
          (sfxSeconds > 0 ? sfxCredits / sfxSeconds : 0).toFixed(2),
        ),
        credits: sfxCredits,
      });
    }
  }

  return {
    ...base,
    voice: voiceCredits,
    sfx: sfxCredits,
    sfx_seconds: sfxSeconds,
    voice_provider: useElevenV3 ? 'eleven_v3' : 'gemini',
    ...(elevenV3Chars !== undefined ? { eleven_v3_chars: elevenV3Chars } : {}),
    total: Math.max(0, base.total + totalDelta),
    lines,
  };
}

/**
 * Truncates narration cleanly at a word or sentence boundary so it never exceeds +15% overshoot.
 */
export function shortenNarrationToCharBudget(text: string, maxChars: number): string {
  const clean = text.replace(/\[[^\]]+\]/g, ' ').replace(/\s+/g, ' ').trim();
  const limit = Math.max(24, Math.floor(maxChars));
  if (clean.length <= limit) return clean;

  const slice = clean.slice(0, limit);
  const lastSentence = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
  );
  if (lastSentence >= Math.floor(limit * 0.6)) {
    return slice.slice(0, lastSentence + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace >= Math.floor(limit * 0.5)) {
    return slice.slice(0, lastSpace).trim();
  }
  return slice.trim();
}

export function computeElevenV3PostSynthesisSettlement(params: {
  quotedVoiceCredits: number;
  estimatedChars: number;
  scenes: Array<{
    characters: number;
    durationSec: number;
    usedFallback: boolean;
  }>;
  fallbackGeminiRatePerSec?: number;
  settings?: Partial<VideoPricingSettings>;
}): {
  actualElevenV3Chars: number;
  refundCredits: number;
  characterUnderEstimateRefund: number;
  fallbackRefund: number;
  perFallbackSceneRefunds: number[];
} {
  const settings = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...(params.settings ?? {}) };
  const quotedVoiceCredits = Math.max(0, Math.round(params.quotedVoiceCredits));
  const estChars = Math.max(1, Math.round(params.estimatedChars));
  const fallbackRate = Math.max(0, Number(params.fallbackGeminiRatePerSec ?? 0.3));

  const totalCharsAll = params.scenes.reduce((sum, sc) => sum + Math.max(0, sc.characters), 0);
  const elevenScenes = params.scenes.filter((sc) => !sc.usedFallback);
  const actualElevenV3Chars = elevenScenes.reduce((sum, sc) => sum + Math.max(0, sc.characters), 0);

  // Per-fallback scene refund: price difference between Eleven v3 share and standard Gemini fallback cost
  const perFallbackSceneRefunds = params.scenes.map((sc) => {
    if (!sc.usedFallback) return 0;
    const shareOfQuote =
      totalCharsAll > 0
        ? Math.round(quotedVoiceCredits * (Math.max(1, sc.characters) / totalCharsAll))
        : Math.round(quotedVoiceCredits / Math.max(1, params.scenes.length));
    const fallbackCost = Math.ceil(Math.max(0.5, sc.durationSec) * fallbackRate);
    return Math.max(0, shareOfQuote - fallbackCost);
  });
  const fallbackRefund = perFallbackSceneRefunds.reduce((a, b) => a + b, 0);

  // If real synthesized characters across Eleven v3 + fallback came in >10% below estimate, refund difference
  let characterUnderEstimateRefund = 0;
  if (elevenScenes.length > 0 && actualElevenV3Chars > 0) {
    const remainingBudgetAfterFallback = Math.max(0, quotedVoiceCredits - fallbackRefund);
    const nonFallbackRatio = totalCharsAll > 0 ? actualElevenV3Chars / totalCharsAll : 1;
    const proRatedEstChars = Math.max(1, Math.round(estChars * nonFallbackRatio));
    if (actualElevenV3Chars < proRatedEstChars * ELEVEN_V3_REFUND_UNDER_RATIO) {
      const actualCost = calculateElevenV3Credits({
        characters: actualElevenV3Chars,
        settings,
      }).credits;
      const fallbackCostTotal = params.scenes
        .filter((sc) => sc.usedFallback)
        .reduce((sum, sc) => sum + Math.ceil(Math.max(0.5, sc.durationSec) * fallbackRate), 0);
      const expectedTotal = actualCost + fallbackCostTotal;
      characterUnderEstimateRefund = Math.max(
        0,
        Math.min(remainingBudgetAfterFallback, quotedVoiceCredits - fallbackRefund - expectedTotal),
      );
    }
  }

  const refundCredits = Math.min(quotedVoiceCredits, fallbackRefund + characterUnderEstimateRefund);
  return {
    actualElevenV3Chars,
    refundCredits,
    characterUnderEstimateRefund,
    fallbackRefund,
    perFallbackSceneRefunds,
  };
}

/**
 * Allocates total voice credits across scenes deterministically (by narration character length
 * or planned seconds) so per-scene failure/fallback refunds sum cleanly without rounding drift.
 */
export function allocatePerSceneVoiceCredits(params: {
  totalVoiceCredits: number;
  scenes: Array<{
    sceneIndex: number;
    narrationText?: string;
    plannedSeconds: number;
  }>;
}): number[] {
  const totalCredits = Math.max(0, Math.round(params.totalVoiceCredits));
  const count = params.scenes.length;
  if (count === 0) return [];
  if (totalCredits === 0) return params.scenes.map(() => 0);

  const weights = params.scenes.map((sc) => {
    const chars = (sc.narrationText ?? '').trim().length;
    return chars > 0 ? chars : Math.max(1, Math.round(sc.plannedSeconds * 14));
  });
  const totalWeight = Math.max(1, weights.reduce((s, w) => s + w, 0));

  let allocated = 0;
  return weights.map((w, idx) => {
    if (idx === count - 1) {
      return Math.max(0, totalCredits - allocated);
    }
    const share = Math.round((totalCredits * w) / totalWeight);
    allocated += share;
    return share;
  });
}

