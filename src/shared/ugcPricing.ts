import {
  DEFAULT_ADMIN_UNIT_COSTS,
  DEFAULT_PRICE_TABLE,
} from './credits.ts';
import type {
  UgcAdType,
  UgcCategoryId,
  UgcPublicCatalog,
  UgcQuoteBreakdown,
  UgcQuoteLineItem,
  VoiceProvider,
} from './types.ts';
import { UGC_AD_TYPES, UGC_CATEGORIES, UGC_LANGUAGES } from './types.ts';
import {
  computeCreditsPerSec,
  DEFAULT_VIDEO_PRICING_SETTINGS,
  getPremiumVoiceElevenPricing,
  getSfxPricing,
  getVideoTierPricing,
  planBilledSeconds,
  VIDEO_TIERS,
  VIDEO_TIER_SPECS,
  type VideoPricingSettings,
  type VideoTier,
} from './videoPricing.ts';

export const UGC_FREE_CONCEPT_REGENS = 2;

export interface QuoteUgcAdInput {
  tier: VideoTier;
  durationSeconds: number;
  shotDurations?: number[];
  shotCount?: number;
  voiceProvider?: VoiceProvider;
  voiceTier?: 'standard' | 'premium';
  narrationCharacters?: number;
  sfxEnabled?: boolean;
  includePlanFee?: boolean;
  includeKeyframes?: boolean;
  aspectCount?: number;
  settings?: Partial<VideoPricingSettings>;
  prices?: Partial<Record<string, number>>;
}

export function getUgcVideoTierCreditsPerSec(
  tier: VideoTier,
  settings: Partial<VideoPricingSettings> = {},
): {
  creditsPerSec: number;
  wholesaleUsdPerSec: number;
  margin: number;
} {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...settings };
  if (tier === 'lite') {
    const silentWholesale = Math.max(
      0.001,
      s.api_cost_video_lite_silent_usd_per_sec ??
        DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_lite_silent_usd_per_sec,
    );
    const margin = Math.max(1.8, s.video_margin_lite);
    const creditsPerSec = computeCreditsPerSec({
      wholesaleUsdPerSec: silentWholesale,
      retryBuffer: 1.0,
      margin,
      creditValueXaf: s.credit_value_xaf,
      usdToXaf: s.usd_to_xaf,
    });
    return {
      creditsPerSec,
      wholesaleUsdPerSec: silentWholesale,
      margin,
    };
  }
  const tp = getVideoTierPricing(tier, s);
  return {
    creditsPerSec: tp.creditsPerSec,
    wholesaleUsdPerSec: tp.wholesaleUsdPerSec,
    margin: tp.margin,
  };
}

export function getUgcKeyframeUnitCredits(
  prices?: Partial<Record<string, number>>,
): number {
  const refPrice = prices?.image_reference ?? prices?.image_character;
  const stdPrice = prices?.image_standard ?? DEFAULT_PRICE_TABLE.image_character;
  return Math.max(1, Math.round(Number(refPrice ?? stdPrice)));
}

export function quoteUgcAd(input: QuoteUgcAdInput): UgcQuoteBreakdown {
  const s: VideoPricingSettings = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...input.settings };
  const prices = input.prices ?? {};
  const tier: VideoTier = (VIDEO_TIERS as readonly string[]).includes(input.tier)
    ? input.tier
    : 'standard';

  const durationSeconds = Math.max(
    10,
    Math.min(
      s.ugc_max_duration_seconds,
      Math.round(input.durationSeconds || 15),
    ),
  );

  const defaultShotCount = Math.max(
    1,
    Math.round(input.shotCount ?? Math.max(3, Math.round(durationSeconds / 4))),
  );
  const rawShotDurations =
    Array.isArray(input.shotDurations) && input.shotDurations.length > 0
      ? input.shotDurations.map((d) => Math.max(3, Math.min(8, Math.round(d || 4))))
      : Array.from({ length: defaultShotCount }, (_, i) => {
          const base = Math.floor(durationSeconds / defaultShotCount);
          const rem = durationSeconds % defaultShotCount;
          return Math.max(3, base + (i < rem ? 1 : 0));
        });

  const shotCount = rawShotDurations.length;
  const includePlan = input.includePlanFee !== false;
  const includeKeyframes = input.includeKeyframes !== false;

  // Stage 1: Plan stage (flat admin price ugc_plan_credits)
  const planCredits = includePlan ? Math.max(1, Math.round(s.ugc_plan_credits)) : 0;

  // Stage 2: Keyframe stage (unit price * ugc_retry_buffer_image per shot)
  const keyframeUnitCredits = getUgcKeyframeUnitCredits(prices);
  const perShotKeyframeCredits = Math.max(
    1,
    Math.ceil(keyframeUnitCredits * Math.max(1, s.ugc_retry_buffer_image)),
  );
  const keyframeCredits = includeKeyframes ? perShotKeyframeCredits * shotCount : 0;

  // Stage 3: Produce stage
  const tierPricing = getUgcVideoTierCreditsPerSec(tier, s);
  let totalBilledVideoSeconds = 0;
  let perShotBaseVideoCreditsSum = 0;
  for (const shotDur of rawShotDurations) {
    const plan = planBilledSeconds(tier, shotDur);
    totalBilledVideoSeconds += plan.totalBilledSeconds;
    perShotBaseVideoCreditsSum += Math.max(
      1,
      Math.ceil(plan.totalBilledSeconds * tierPricing.creditsPerSec * Math.max(1, s.ugc_retry_buffer_video)),
    );
  }
  const videoCredits = perShotBaseVideoCreditsSum;

  // Voiceover credits
  const voiceProvider: VoiceProvider = input.voiceProvider === 'eleven_v3' ? 'eleven_v3' : 'gemini';
  let voiceCredits = 0;
  let voiceWholesaleUsd = 0;
  if (voiceProvider === 'eleven_v3' && s.premium_voice_enabled) {
    const eleven = getPremiumVoiceElevenPricing(s);
    const chars = Math.max(
      50,
      Math.round(input.narrationCharacters ?? (durationSeconds / 60) * eleven.charsPerMinute),
    );
    const equivSec = (chars / eleven.charsPerMinute) * 60;
    voiceCredits = Math.max(1, Math.ceil(equivSec * eleven.creditsPerSec));
    voiceWholesaleUsd = (chars / 1000) * eleven.wholesaleUsdPer1kChars;
  } else {
    const voiceRate =
      input.voiceTier === 'premium'
        ? Number(prices.voice_premium_per_sec ?? DEFAULT_PRICE_TABLE.voice_premium_per_sec)
        : Number(prices.voice_standard_per_sec ?? DEFAULT_PRICE_TABLE.voice_standard_per_sec);
    voiceCredits = Math.max(1, Math.ceil(durationSeconds * voiceRate));
    voiceWholesaleUsd =
      ((durationSeconds * 13.8) / 1000) * DEFAULT_ADMIN_UNIT_COSTS.api_cost_tts_per_1k_chars_usd;
  }

  // SFX credits
  let sfxCredits = 0;
  let sfxWholesaleUsd = 0;
  if (input.sfxEnabled && s.sfx_enabled) {
    const sfxPricing = getSfxPricing(s);
    const sfxSec = Math.max(1, Math.round(shotCount * Math.min(4, sfxPricing.secondsPerScene)));
    sfxCredits = Math.max(sfxPricing.minCredits, Math.ceil(sfxSec * sfxPricing.creditsPerSec));
    sfxWholesaleUsd = sfxSec * sfxPricing.wholesaleUsdPerSec;
  }

  // Render + multi-aspect export (9:16 + 4:5 + 1:1)
  const blockCredits = Math.max(
    1,
    Math.round(Number(prices.export_per_30s_block ?? DEFAULT_PRICE_TABLE.export_per_30s_block)),
  );
  const aspectCount = Math.max(1, Math.round(input.aspectCount ?? 3));
  // Master 9:16 export block + lightweight 4:5 & 1:1 overlay re-encodes
  const renderCredits = blockCredits + Math.max(0, aspectCount - 1) * Math.max(2, Math.round(blockCredits * 0.3));

  const produceCredits = videoCredits + voiceCredits + sfxCredits + renderCredits;
  const totalCredits = planCredits + keyframeCredits + produceCredits;

  // Compute expected single-shot refund amounts under Decision 2
  const avgClipCredits = Math.max(1, Math.round(videoCredits / shotCount));
  const fallbackRefundEachProviderErr = avgClipCredits;
  const fallbackRefundEachQaFail = Math.round((avgClipCredits * s.ugc_fallback_refund_pct) / 100);

  const lines: UgcQuoteLineItem[] = [];
  if (planCredits > 0) {
    lines.push({
      stage: 'plan',
      key: 'ugc_plan',
      label: 'Product analysis, 3 concepts, script & ad copy',
      unit: 'plan',
      quantity: 1,
      credits: planCredits,
    });
  }
  if (keyframeCredits > 0) {
    lines.push({
      stage: 'keyframes',
      key: 'ugc_keyframe',
      label: 'Approved storyboard keyframes (incl. QA retry buffer)',
      unit: 'shot',
      quantity: shotCount,
      credits: keyframeCredits,
    });
  }
  lines.push({
    stage: 'produce',
    key: 'ugc_clip',
    label: `AI video shots (${tierPricing.creditsPerSec} cr/s × ${s.ugc_retry_buffer_video}x buffer)`,
    unit: 'sec',
    quantity: totalBilledVideoSeconds,
    credits: videoCredits,
  });
  lines.push({
    stage: 'produce',
    key: 'ugc_voice',
    label: voiceProvider === 'eleven_v3' ? 'ElevenLabs v3 voiceover' : 'Studio voiceover',
    unit: 'sec',
    quantity: durationSeconds,
    credits: voiceCredits,
  });
  if (sfxCredits > 0) {
    lines.push({
      stage: 'produce',
      key: 'ugc_sfx',
      label: 'AI product sound effects',
      unit: 'shot',
      quantity: shotCount,
      credits: sfxCredits,
    });
  }
  lines.push({
    stage: 'produce',
    key: 'ugc_render',
    label: '9:16 master + 4:5 & 1:1 ad exports',
    unit: 'formats',
    quantity: aspectCount,
    credits: renderCredits,
  });

  const planWholesale = includePlan ? 0.015 : 0;
  const keyframesWholesale = includeKeyframes
    ? shotCount * DEFAULT_ADMIN_UNIT_COSTS.api_cost_image_usd * s.ugc_retry_buffer_image
    : 0;
  const videoWholesale =
    totalBilledVideoSeconds * tierPricing.wholesaleUsdPerSec * s.ugc_retry_buffer_video;

  return {
    duration_seconds: durationSeconds,
    shot_count: shotCount,
    tier,
    plan_credits: planCredits,
    keyframe_unit_credits: perShotKeyframeCredits,
    keyframe_credits: keyframeCredits,
    video_credits: videoCredits,
    video_billed_seconds: totalBilledVideoSeconds,
    voice_credits: voiceCredits,
    sfx_credits: sfxCredits,
    render_credits: renderCredits,
    produce_credits: produceCredits,
    total_credits: totalCredits,
    fallback_refund_each_provider_err: fallbackRefundEachProviderErr,
    fallback_refund_each_qa_fail: fallbackRefundEachQaFail,
    lines,
    estimated_wholesale_usd: Number(
      (planWholesale + keyframesWholesale + videoWholesale + voiceWholesaleUsd + sfxWholesaleUsd).toFixed(4),
    ),
  };
}

export function sanitizeUgcQuoteForClient(
  quote: UgcQuoteBreakdown,
): Omit<UgcQuoteBreakdown, 'estimated_wholesale_usd'> {
  const { estimated_wholesale_usd: _omitted, ...clientSafe } = quote;
  return clientSafe;
}

export function buildPublicUgcCatalog(params: {
  settings: VideoPricingSettings;
  categories: Array<{
    id: UgcCategoryId;
    recipe_id: string;
    recipe_version: number;
    enabled: boolean;
    duration_options: number[];
    lighting_options: Array<'clean_studio' | 'warm_lifestyle' | 'dark_premium' | 'bright_outdoor'>;
    music_mood_tags: string[];
  }>;
}): UgcPublicCatalog {
  const { settings } = params;
  const tiers = VIDEO_TIERS.map((tierId) => {
    const spec = VIDEO_TIER_SPECS[tierId];
    const tp = getUgcVideoTierCreditsPerSec(tierId, settings);
    return {
      id: tierId,
      name: spec.modelName,
      label: spec.label.replace(', w/ audio', ' (silent ad clip)'),
      resolution: spec.resolution,
      includes_native_audio: false,
      supports_extend: spec.supportsExtend,
      min_clip_seconds: spec.minClipSeconds,
      max_clip_seconds: spec.maxClipSeconds,
      ...(spec.allowedClipDurations
        ? { allowed_clip_durations: [...spec.allowedClipDurations] }
        : {}),
      credits_per_sec: tp.creditsPerSec,
    };
  });

  const ad_types: Array<{ id: UgcAdType; enabled: boolean }> = UGC_AD_TYPES.map((id) => ({
    id,
    enabled: id === 'product_showcase',
  }));

  return {
    enabled: Boolean(settings.ugc_enabled),
    categories: params.categories.filter((c) => (UGC_CATEGORIES as readonly string[]).includes(c.id)),
    languages: UGC_LANGUAGES.map((l) => ({ ...l })),
    ad_types,
    limits: {
      max_photos: settings.ugc_max_photos,
      max_duration_seconds: settings.ugc_max_duration_seconds,
      min_photo_px: settings.ugc_min_photo_px,
      max_auto_retries: settings.ugc_max_auto_retries,
      fallback_refund_pct: settings.ugc_fallback_refund_pct,
      max_project_credits_cap: settings.ugc_max_project_credits_cap,
      analyses_per_user_per_day: settings.ugc_analyses_per_user_per_day,
    },
    plan_credits: settings.ugc_plan_credits,
    free_concept_regens: UGC_FREE_CONCEPT_REGENS,
    tiers,
  };
}
