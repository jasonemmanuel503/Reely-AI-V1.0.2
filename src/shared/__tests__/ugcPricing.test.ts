import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ADMIN_UNIT_COSTS, DEFAULT_PRICE_TABLE } from '../credits.ts';
import {
  buildPublicUgcCatalog,
  getUgcKeyframeUnitCredits,
  getUgcVideoTierCreditsPerSec,
  quoteUgcAd,
  sanitizeUgcQuoteForClient,
  UGC_FREE_CONCEPT_REGENS,
} from '../ugcPricing.ts';
import {
  computeUgcPlanMinCreditsFloor,
  DEFAULT_VIDEO_PRICING_SETTINGS,
  getVideoTierPricing,
  MIN_MARGIN_FLOOR,
  validateAdminSettingUpdate,
} from '../videoPricing.ts';

test('UGC silent Lite uses discounted silent wholesale rate without changing Video Studio Lite', () => {
  const s = DEFAULT_VIDEO_PRICING_SETTINGS;

  // Existing Video Studio Lite remains untouched (26 cr/s at $0.05/s)
  const studioLite = getVideoTierPricing('lite', s);
  assert.equal(studioLite.wholesaleUsdPerSec, 0.05);
  assert.equal(studioLite.creditsPerSec, 26);

  // UGC Silent Lite uses api_cost_video_lite_silent_usd_per_sec ($0.03/s)
  const ugcLite = getUgcVideoTierCreditsPerSec('lite', s);
  assert.equal(ugcLite.wholesaleUsdPerSec, 0.03);
  assert.ok(ugcLite.creditsPerSec < studioLite.creditsPerSec);
  assert.ok(ugcLite.creditsPerSec >= 10);

  // Standard and Pro use their tier rates identically
  assert.equal(
    getUgcVideoTierCreditsPerSec('standard', s).creditsPerSec,
    getVideoTierPricing('standard', s).creditsPerSec,
  );
  assert.equal(
    getUgcVideoTierCreditsPerSec('pro', s).creditsPerSec,
    getVideoTierPricing('pro', s).creditsPerSec,
  );
});

test('quoteUgcAd itemizes stage credits, respects buffers, SFX, ElevenLabs v3, and omits wholesale from client output', () => {
  const quote = quoteUgcAd({
    tier: 'standard',
    durationSeconds: 15,
    shotDurations: [4, 4, 4, 3],
    voiceProvider: 'eleven_v3',
    narrationCharacters: 260,
    sfxEnabled: true,
    includePlanFee: true,
    includeKeyframes: true,
    settings: {
      ...DEFAULT_VIDEO_PRICING_SETTINGS,
      premium_voice_enabled: true,
      sfx_enabled: true,
    },
    prices: DEFAULT_PRICE_TABLE,
  });

  assert.equal(quote.plan_credits, 30);
  assert.equal(quote.shot_count, 4);
  assert.equal(
    quote.keyframe_credits,
    Math.ceil(getUgcKeyframeUnitCredits(DEFAULT_PRICE_TABLE) * 1.25) * 4,
  );
  assert.ok(quote.video_credits > 0);
  assert.ok(quote.voice_credits > 0);
  assert.ok(quote.sfx_credits >= 10);
  assert.ok(quote.render_credits > 0);
  assert.equal(
    quote.produce_credits,
    quote.video_credits + quote.voice_credits + quote.sfx_credits + quote.render_credits,
  );
  assert.equal(
    quote.total_credits,
    quote.plan_credits + quote.keyframe_credits + quote.produce_credits,
  );

  // Fallback refund preview aligns with Decision 2
  assert.equal(quote.fallback_refund_each_qa_fail, Math.round(quote.fallback_refund_each_provider_err * 0.5));
  assert.ok((quote.estimated_wholesale_usd ?? 0) > 0);

  // Client sanitizer strips wholesale USD completely
  const clientSafe = sanitizeUgcQuoteForClient(quote) as Record<string, unknown>;
  assert.equal('estimated_wholesale_usd' in clientSafe, false);
  assert.equal(clientSafe.total_credits, quote.total_credits);
});

test('ugc_plan_credits enforces 1.8x margin floor via validateAdminSettingUpdate', () => {
  const minFloor = computeUgcPlanMinCreditsFloor({
    creditValueXaf: DEFAULT_ADMIN_UNIT_COSTS.credit_value_xaf,
    usdToXaf: DEFAULT_ADMIN_UNIT_COSTS.usd_to_xaf,
  });
  assert.ok(minFloor >= 1);

  const rejected = validateAdminSettingUpdate('ugc_plan_credits', '1', {
    ...DEFAULT_VIDEO_PRICING_SETTINGS,
    ...DEFAULT_ADMIN_UNIT_COSTS,
  });
  assert.equal(rejected.ok, false);

  const accepted = validateAdminSettingUpdate(
    'ugc_plan_credits',
    String(Math.max(minFloor, 30)),
    {
      ...DEFAULT_VIDEO_PRICING_SETTINGS,
      ...DEFAULT_ADMIN_UNIT_COSTS,
    },
  );
  assert.equal(accepted.ok, true);

  // Also check MIN_MARGIN_FLOOR constant invariant
  assert.equal(MIN_MARGIN_FLOOR, 1.8);
  assert.equal(UGC_FREE_CONCEPT_REGENS, 2);
});

test('buildPublicUgcCatalog exposes launch tiers with silent motion flag and zero admin costs', () => {
  const cat = buildPublicUgcCatalog({
    settings: DEFAULT_VIDEO_PRICING_SETTINGS,
    categories: [
      {
        id: 'fashion_shoes',
        recipe_id: 'showcase_fashion_shoes_v1',
        recipe_version: 1,
        enabled: true,
        duration_options: [15, 20, 30],
        lighting_options: ['clean_studio', 'warm_lifestyle'],
        music_mood_tags: ['upbeat', 'modern'],
      },
    ],
  });

  assert.equal(cat.enabled, false);
  assert.equal(cat.plan_credits, 30);
  assert.equal(cat.free_concept_regens, 2);
  assert.deepEqual(
    cat.ad_types,
    [
      { id: 'product_showcase', enabled: true },
      { id: 'in_use_demo', enabled: false },
      { id: 'presenter', enabled: false },
    ],
  );
  assert.equal(cat.tiers.length, 3);
  assert.ok(cat.tiers.every((t) => t.includes_native_audio === false));
  assert.equal('api_cost_video_lite_silent_usd_per_sec' in (cat as unknown as Record<string, unknown>), false);
});
