import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateCreditQuote } from '../credits.ts';
import {
  buildPublicVideoCatalog,
  computeVideoPlanMarginStats,
  computeVideoPlanMinCreditsFloor,
  DEFAULT_PREMIUM_VOICES,
  DEFAULT_UGC_BLOCKED_CATEGORIES,
  DEFAULT_VIDEO_PRICING_SETTINGS,
  getAccountTier,
  getGeminiTextConfig,
  getMinVideoDurationSeconds,
  getPremiumVoiceElevenPricing,
  getSfxPricing,
  getVideoTierPricing,
  MIN_MARGIN_FLOOR,
  parseVideoPricingSettingsFromMap,
  planBilledSeconds,
  planClipsFromSceneDurations,
  planStoryScenes,
  quoteVideo,
  resolveGeminiAccountTier,
  sanitizeVideoQuoteForClient,
  UGC_MAX_DURATION_HARD_CAP_SECONDS,
  validateAdminSettingUpdate,
  VIDEO_TIERS,
} from '../videoPricing.ts';

test('default credits per second match expected values for Lite, Standard, Pro, SFX, and ElevenLabs voice', () => {
  assert.equal(getVideoTierPricing('lite').creditsPerSec, 26);
  assert.equal(getVideoTierPricing('standard').creditsPerSec, 39);
  assert.equal(getVideoTierPricing('pro').creditsPerSec, 50);

  const pv = getPremiumVoiceElevenPricing();
  assert.ok(
    Math.abs(pv.creditsPerMinute - 51.42857) < 0.05,
    `Expected ~51.4 credits/min, got ${pv.creditsPerMinute}`,
  );

  const sfx = getSfxPricing();
  assert.ok(
    Math.abs(sfx.creditsPerSec - 1.542857) < 0.01,
    `Expected ~1.54 credits/sec, got ${sfx.creditsPerSec}`,
  );
  assert.equal(sfx.minCredits, 10);
});

test('planBilledSeconds plans Lite (4/6/8s), Standard, and Pro clips accurately across durations', () => {
  // Minimum clip clamping on fractional seconds (3.3s animated fraction of 10s hybrid)
  const liteMin = planBilledSeconds('lite', 3.3);
  assert.deepEqual(liteMin.clips, [{ kind: 'generate', duration: 4 }]);
  assert.equal(liteMin.totalBilledSeconds, 4);

  const stdMin = planBilledSeconds('standard', 3.3);
  assert.deepEqual(stdMin.clips, [{ kind: 'generate', duration: 4 }]);
  assert.equal(stdMin.totalBilledSeconds, 4);

  const stdTiny = planBilledSeconds('standard', 2);
  assert.deepEqual(stdTiny.clips, [{ kind: 'generate', duration: 3 }]);
  assert.equal(stdTiny.totalBilledSeconds, 3);

  // Required durations: 4, 10, 15, 25, 30, 45, 180
  // Lite
  assert.equal(planBilledSeconds('lite', 4).totalBilledSeconds, 4);
  assert.equal(planBilledSeconds('lite', 10).totalBilledSeconds, 10); // 6 + 4
  assert.equal(planBilledSeconds('lite', 15).totalBilledSeconds, 16); // 8 + 8 (min overshoot = 1)
  assert.equal(planBilledSeconds('lite', 25).totalBilledSeconds, 26); // min overshoot = 1
  assert.equal(planBilledSeconds('lite', 30).totalBilledSeconds, 30); // 8+8+8+6
  assert.equal(planBilledSeconds('lite', 45).totalBilledSeconds, 46); // min overshoot = 1
  const lite180 = planBilledSeconds('lite', 180);
  assert.equal(lite180.totalBilledSeconds, 180);
  assert.ok(lite180.clips.every((c) => c.kind === 'generate' && [4, 6, 8].includes(c.duration)));

  // Standard and Pro (generate 3-15s, each extend 3-10s, max 30s/scene)
  for (const tier of ['standard', 'pro'] as const) {
    assert.deepEqual(planBilledSeconds(tier, 4).clips, [{ kind: 'generate', duration: 4 }]);
    assert.deepEqual(planBilledSeconds(tier, 10).clips, [{ kind: 'generate', duration: 10 }]);
    assert.deepEqual(planBilledSeconds(tier, 15).clips, [{ kind: 'generate', duration: 15 }]);
    assert.deepEqual(planBilledSeconds(tier, 16).clips, [
      { kind: 'generate', duration: 13 },
      { kind: 'extend', duration: 3 },
    ]);
    assert.deepEqual(planBilledSeconds(tier, 25).clips, [
      { kind: 'generate', duration: 15 },
      { kind: 'extend', duration: 10 },
    ]);
    assert.deepEqual(planBilledSeconds(tier, 26).clips, [
      { kind: 'generate', duration: 15 },
      { kind: 'extend', duration: 8 },
      { kind: 'extend', duration: 3 },
    ]);
    assert.deepEqual(planBilledSeconds(tier, 30).clips, [
      { kind: 'generate', duration: 15 },
      { kind: 'extend', duration: 10 },
      { kind: 'extend', duration: 5 },
    ]);
    assert.deepEqual(planBilledSeconds(tier, 45).clips, [
      { kind: 'generate', duration: 15 },
      { kind: 'generate', duration: 15 },
      { kind: 'generate', duration: 15 },
    ]);
    for (let d = 3; d <= 30; d++) {
      const p = planBilledSeconds(tier, d);
      assert.equal(p.totalBilledSeconds, d, `expected zero overshoot at ${d}s`);
      assert.ok(p.clips[0].kind === 'generate' && p.clips[0].duration >= 3 && p.clips[0].duration <= 15);
      for (const ext of p.clips.slice(1)) {
        assert.equal(ext.kind, 'extend');
        assert.ok(ext.duration >= 3 && ext.duration <= 10, `extend clip out of 3..10s bounds at ${d}s`);
      }
    }
    const p180 = planBilledSeconds(tier, 180);
    assert.equal(p180.clips.length, 12);
    assert.equal(p180.totalBilledSeconds, 180);
    assert.ok(p180.clips.every((c) => c.kind === 'generate' && c.duration === 15));
  }
});

test('quoteVideo handles 10, 15, 30, 60, 180s across all tiers, modes, SFX, keyframes, and premiumVoice', () => {
  const durations = [10, 15, 30, 60, 180];

  for (const tier of VIDEO_TIERS) {
    for (const durationSeconds of durations) {
      // Full text-to-video (no keyframes, no sfx, standard voice)
      const fullBase = quoteVideo({
        tier,
        durationSeconds,
        mode: 'full',
        orientation: '9:16',
        includeKeyframes: false,
        sfx: false,
        premiumVoice: false,
      });
      assert.ok(Number.isInteger(fullBase.total_credits));
      assert.equal(
        fullBase.lines.reduce((acc, l) => acc + l.credits, 0),
        fullBase.total_credits,
      );
      assert.equal(
        fullBase.total_xaf,
        Math.round(fullBase.total_credits * DEFAULT_VIDEO_PRICING_SETTINGS.credit_value_xaf),
      );
      assert.equal(fullBase.keyframe_credits, 0);
      assert.equal(fullBase.sfx_credits, 0);
      assert.equal(fullBase.premium_voice_credits, 0);
      assert.ok(fullBase.voice_credits >= 0);

      // Full with SFX (sfxApplyToAnimatedScenes: true) + ElevenLabs premiumVoice (replaces standard voice)
      const fullEnhanced = quoteVideo({
        tier,
        durationSeconds,
        mode: 'full',
        orientation: '9:16',
        includeKeyframes: false,
        sfx: true,
        sfxApplyToAnimatedScenes: true,
        premiumVoice: true,
      });
      assert.ok(Number.isInteger(fullEnhanced.total_credits));
      assert.equal(
        fullEnhanced.lines.reduce((acc, l) => acc + l.credits, 0),
        fullEnhanced.total_credits,
      );
      assert.equal(fullEnhanced.voice_credits, 0);
      assert.ok(fullEnhanced.premium_voice_credits > 0);
      assert.ok(fullEnhanced.sfx_credits >= 10);
      assert.ok(!fullEnhanced.lines.some((l) => l.key === 'voice_standard'));
      assert.ok(fullEnhanced.lines.some((l) => l.key === 'voice_eleven_v3'));

      // Full with SFX when sfxApplyToAnimatedScenes defaults to false has 0 eligible still scenes
      const fullSfxDefaultOff = quoteVideo({
        tier,
        durationSeconds,
        mode: 'full',
        orientation: '9:16',
        includeKeyframes: false,
        sfx: true,
        premiumVoice: false,
      });
      assert.equal(fullSfxDefaultOff.sfx_credits, 0);

      // Hybrid with keyframes + SFX + premiumVoice
      const hybridEnhanced = quoteVideo({
        tier,
        durationSeconds,
        mode: 'hybrid',
        orientation: '9:16',
        includeKeyframes: true,
        sfx: true,
        premiumVoice: true,
      });
      assert.ok(Number.isInteger(hybridEnhanced.total_credits));
      assert.equal(
        hybridEnhanced.lines.reduce((acc, l) => acc + l.credits, 0),
        hybridEnhanced.total_credits,
      );
      assert.ok(hybridEnhanced.keyframe_credits > 0);
      assert.ok(hybridEnhanced.ai_video_credits < fullBase.ai_video_credits);

      // Phase 2 native-audio full mode (narration: false) excludes script and voice while preserving AI video + render
      const nativeAudioOnly = quoteVideo({
        tier,
        durationSeconds,
        mode: 'full',
        orientation: '9:16',
        includeKeyframes: false,
        sfx: false,
        premiumVoice: false,
        narration: false,
      });
      assert.equal(nativeAudioOnly.narration, false);
      assert.equal(nativeAudioOnly.script_credits, 0);
      assert.equal(nativeAudioOnly.voice_credits, 0);
      assert.equal(nativeAudioOnly.premium_voice_credits, 0);
      assert.equal(nativeAudioOnly.ai_video_credits, fullBase.ai_video_credits);
      assert.equal(nativeAudioOnly.render_credits, fullBase.render_credits);
      assert.equal(
        nativeAudioOnly.lines.reduce((acc, l) => acc + l.credits, 0),
        nativeAudioOnly.total_credits,
      );
      assert.ok(nativeAudioOnly.total_credits < fullBase.total_credits);
    }
  }
});

test('quoteVideo rejects margins below 1.8 floor and enforces video_max_duration_seconds', () => {
  assert.throws(
    () =>
      quoteVideo({
        tier: 'lite',
        durationSeconds: 15,
        mode: 'full',
        includeKeyframes: false,
        sfx: false,
        premiumVoice: false,
        settings: { video_margin_lite: MIN_MARGIN_FLOOR - 0.1 },
      }),
    /minimum floor/i,
  );

  assert.throws(
    () =>
      quoteVideo({
        tier: 'standard',
        durationSeconds: 15,
        mode: 'full',
        includeKeyframes: false,
        sfx: true,
        premiumVoice: false,
        settings: { sfx_margin: 1.5 },
      }),
    /minimum floor/i,
  );

  assert.throws(
    () =>
      quoteVideo({
        tier: 'pro',
        durationSeconds: 15,
        mode: 'full',
        includeKeyframes: false,
        sfx: false,
        premiumVoice: true,
        settings: { voice_eleven_v3_margin: 1.79 },
      }),
    /minimum floor/i,
  );

  assert.throws(
    () =>
      quoteVideo({
        tier: 'lite',
        durationSeconds: 181,
        mode: 'full',
        includeKeyframes: false,
        sfx: false,
        premiumVoice: false,
      }),
    /video_max_duration_seconds/i,
  );

  // Raising setting above 900 still enforces hard cap of 900s
  assert.throws(
    () =>
      quoteVideo({
        tier: 'lite',
        durationSeconds: 901,
        mode: 'full',
        includeKeyframes: false,
        sfx: false,
        premiumVoice: false,
        settings: { video_max_duration_seconds: 1200 },
      }),
    /video_max_duration_seconds \(900s\)/i,
  );
});

test('getAccountTier distinguishes paid vs free including expired plans', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const futureIso = '2026-12-20T12:00:00Z';
  const pastIso = '2026-11-20T12:00:00Z';

  assert.equal(
    getAccountTier(
      {
        plan_credits: 500,
        topup_credits: 0,
        active_plan_code: 'creator',
        plan_expires_at: futureIso,
      },
      now,
    ),
    'paid',
  );

  assert.equal(
    getAccountTier(
      {
        plan_credits: 0,
        topup_credits: 100,
        active_plan_code: null,
        plan_expires_at: null,
      },
      now,
    ),
    'paid',
  );

  assert.equal(
    getAccountTier(
      {
        plan_credits: 0,
        topup_credits: 0,
        active_plan_code: 'starter',
        plan_expires_at: futureIso,
      },
      now,
    ),
    'paid',
  );

  // Expired plan with no paid credits remaining must return 'free'
  assert.equal(
    getAccountTier(
      {
        plan_credits: 0,
        topup_credits: 0,
        active_plan_code: 'starter',
        plan_expires_at: pastIso,
      },
      now,
    ),
    'free',
  );

  assert.equal(
    getAccountTier(
      {
        plan_credits: 0,
        topup_credits: 0,
        active_plan_code: null,
        plan_expires_at: null,
      },
      now,
    ),
    'free',
  );

  assert.equal(
    getAccountTier(
      {
        plan_credits: 0,
        topup_credits: 0,
        active_plan_code: 'free',
        plan_expires_at: futureIso,
      },
      now,
    ),
    'free',
  );
});

test('getGeminiTextConfig reads thinking level and script_model_pro settings', () => {
  assert.deepEqual(getGeminiTextConfig('free', 'script'), {
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'low',
  });
  assert.deepEqual(getGeminiTextConfig('paid', 'script'), {
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'low',
  });
  assert.deepEqual(getGeminiTextConfig('pro', 'script'), {
    model: 'gemini-4-carbon',
    thinkingLevel: 'high',
  });
  assert.deepEqual(
    getGeminiTextConfig('pro', 'editor', {
      thinking_level_pro: 'medium',
      script_model_pro: 'gemini-custom',
    }),
    {
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'medium',
    },
  );
});

test('validateAdminSettingUpdate enforces bounds, FX > 0, and 1.8 margin floor without blocking valid strings', () => {
  assert.equal(validateAdminSettingUpdate('credit_value_xaf', '0').ok, false);
  assert.equal(validateAdminSettingUpdate('usd_to_xaf', '-5').ok, false);
  assert.equal(validateAdminSettingUpdate('video_margin_lite', '1.79').ok, false);
  assert.equal(validateAdminSettingUpdate('sfx_margin', '1.5').ok, false);
  assert.equal(validateAdminSettingUpdate('voice_eleven_v3_margin', '1.0').ok, false);
  assert.equal(validateAdminSettingUpdate('video_max_duration_seconds', '901').ok, false);
  assert.equal(validateAdminSettingUpdate('video_max_duration_seconds', '10').ok, false);
  assert.equal(validateAdminSettingUpdate('video_enabled', 'maybe').ok, false);
  assert.equal(validateAdminSettingUpdate('admin_passcode_hash', 'abc').ok, false);
  assert.equal(validateAdminSettingUpdate('whatsapp_support_url', 'x'.repeat(2001)).ok, false);

  assert.deepEqual(validateAdminSettingUpdate('video_margin_lite', '1.8'), {
    ok: true,
    normalizedValue: '1.8',
  });
  assert.deepEqual(validateAdminSettingUpdate('video_enabled', 'true'), {
    ok: true,
    normalizedValue: 'true',
  });
  assert.deepEqual(
    validateAdminSettingUpdate('whatsapp_support_url', 'https://wa.me/237600000000'),
    {
      ok: true,
      normalizedValue: 'https://wa.me/237600000000',
    },
  );

  // Approved Decision 6: enhance_prompt_free_monthly_cap validation
  assert.equal(validateAdminSettingUpdate('enhance_prompt_free_monthly_cap', '-1').ok, false);
  assert.equal(validateAdminSettingUpdate('enhance_prompt_free_monthly_cap', '3.5').ok, false);
  assert.equal(validateAdminSettingUpdate('enhance_prompt_free_monthly_cap', '10001').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('enhance_prompt_free_monthly_cap', '0'), {
    ok: true,
    normalizedValue: '0',
  });
  assert.deepEqual(validateAdminSettingUpdate('enhance_prompt_free_monthly_cap', '45'), {
    ok: true,
    normalizedValue: '45',
  });
});

test('getMinVideoDurationSeconds allows min(10, video_free_clip_seconds) for free users and 10s for paid users', () => {
  assert.equal(
    getMinVideoDurationSeconds('free', { video_free_clip_seconds: 4, video_max_duration_seconds: 180 }),
    4,
  );
  assert.equal(
    getMinVideoDurationSeconds('free', { video_free_clip_seconds: 8, video_max_duration_seconds: 180 }),
    8,
  );
  assert.equal(
    getMinVideoDurationSeconds('free', { video_free_clip_seconds: 12, video_max_duration_seconds: 180 }),
    10,
  );

  assert.equal(
    getMinVideoDurationSeconds('paid', { video_free_clip_seconds: 4, video_max_duration_seconds: 180 }),
    10,
  );
  assert.equal(
    getMinVideoDurationSeconds('paid', { video_free_clip_seconds: 12, video_max_duration_seconds: 180 }),
    10,
  );
});

test('buildPublicVideoCatalog and sanitizeVideoQuoteForClient never expose wholesale costs, margins, or retry buffers', () => {
  const settings = {
    ...DEFAULT_VIDEO_PRICING_SETTINGS,
    video_enabled: true,
    video_free_clip_seconds: 6,
    enhance_prompt_free_monthly_cap: 30,
  };

  const freeCatalog = buildPublicVideoCatalog({
    settings,
    accountTier: 'free',
    freeClipsUsed: 0,
    freeBudgetAvailable: true,
    enhancePromptUsed: 5,
  });

  assert.equal(freeCatalog.enabled, true);
  assert.equal(freeCatalog.min_duration_seconds, 6);
  assert.equal(freeCatalog.max_duration_seconds, 180);
  assert.equal(freeCatalog.tiers.length, 3);
  assert.equal(freeCatalog.tiers[0].credits_per_sec, 26);
  assert.equal(freeCatalog.tiers[0].resolution, '720p');
  assert.equal(freeCatalog.free_limits.clip_seconds, 6);
  assert.equal(freeCatalog.free_limits.enhance_prompt_monthly_cap, 30);
  assert.equal(freeCatalog.allowance_remaining.free_clip_available, true);
  assert.equal(freeCatalog.allowance_remaining.enhance_prompt_limit, 30);
  assert.equal(freeCatalog.allowance_remaining.enhance_prompt_remaining, 25);

  const paidCatalog = buildPublicVideoCatalog({
    settings,
    accountTier: 'paid',
    freeClipsUsed: 0,
    freeBudgetAvailable: true,
    enhancePromptUsed: 5,
  });
  assert.equal(paidCatalog.min_duration_seconds, 10);
  assert.equal(paidCatalog.allowance_remaining.free_clip_available, false);
  assert.equal(paidCatalog.allowance_remaining.enhance_prompt_limit, null);
  assert.equal(paidCatalog.allowance_remaining.enhance_prompt_remaining, null);

  const fullQuote = quoteVideo({
    tier: 'standard',
    durationSeconds: 15,
    mode: 'full',
    orientation: '9:16',
    includeKeyframes: false,
    sfx: false,
    premiumVoice: false,
    narration: false,
    settings,
  });
  const sanitizedQuote = sanitizeVideoQuoteForClient(fullQuote);
  assert.equal(sanitizedQuote.total_credits, fullQuote.total_credits);
  assert.equal(sanitizedQuote.credits_per_sec_video, fullQuote.credits_per_sec_video);

  const serializedCatalog = JSON.stringify(freeCatalog);
  const serializedQuote = JSON.stringify(sanitizedQuote);
  const forbiddenTokens = [
    'wholesale',
    'margin',
    'retry_buffer',
    'retryBuffer',
    'budget_remaining_usd',
    'video_free_monthly_budget_usd',
    'credit_value_xaf',
    'usd_to_xaf',
    'estimated_wholesale',
    'estimated_margin',
    'api_cost_',
    'total_xaf',
  ];

  for (const token of forbiddenTokens) {
    assert.equal(
      serializedCatalog.includes(token),
      false,
      `Public video catalog must not contain "${token}"`,
    );
    assert.equal(
      serializedQuote.includes(token),
      false,
      `Sanitized video quote must not contain "${token}"`,
    );
  }
});

test('planStoryScenes splits Story Mode durations into multi-scene generate clips across tiers', () => {
  // Lite tier: 4s/6s/8s generate clips; 8s splits into 2x4s scenes for multi-scene story beats
  const lite4 = planStoryScenes('lite', 4);
  assert.deepEqual(lite4.clips, [{ kind: 'generate', duration: 4 }]);
  assert.equal(lite4.totalBilledSeconds, 4);

  const lite8 = planStoryScenes('lite', 8);
  assert.deepEqual(lite8.clips, [
    { kind: 'generate', duration: 4 },
    { kind: 'generate', duration: 4 },
  ]);
  assert.equal(lite8.totalBilledSeconds, 8);

  const lite14 = planStoryScenes('lite', 14);
  assert.deepEqual(lite14.clips, [
    { kind: 'generate', duration: 8 },
    { kind: 'generate', duration: 6 },
  ]);
  assert.equal(lite14.totalBilledSeconds, 14);

  // Standard and Pro tiers: multi-scene generate clips between 3s and 15s (zero extend clips)
  for (const tier of ['standard', 'pro'] as const) {
    const short = planStoryScenes(tier, 6);
    assert.deepEqual(short.clips, [{ kind: 'generate', duration: 6 }]);
    assert.equal(short.totalBilledSeconds, 6);

    for (const dur of [14, 20, 30]) {
      const plan = planStoryScenes(tier, dur);
      assert.equal(plan.totalBilledSeconds, dur);
      assert.equal(plan.overshootSeconds, 0);
      assert.ok(plan.clips.length >= 2, `Expected >=2 story scenes at ${dur}s`);
      assert.ok(
        plan.clips.every((c) => c.kind === 'generate' && c.duration >= 3 && c.duration <= 15),
        `Every story scene must be a 3..15s generate clip at ${dur}s`,
      );
    }
  }
});

test('quoteVideo supports Story Mode keyframes, character modes, style multipliers, and last-frame chaining', () => {
  const storyAllKeyframes = quoteVideo({
    tier: 'standard',
    durationSeconds: 20,
    mode: 'full',
    orientation: '16:9',
    includeKeyframes: true,
    sfx: false,
    premiumVoice: false,
    narration: false,
    storyMode: true,
    hasCharacter: true,
    characterMode: 'every_scene',
    chainLastFrame: false,
    styleMultiplier: 1.5,
  });

  assert.equal(storyAllKeyframes.story_mode, true);
  assert.equal(storyAllKeyframes.scene_count, 3);
  assert.equal(storyAllKeyframes.keyframe_count, 3);
  assert.ok(storyAllKeyframes.keyframe_credits > 0);
  assert.ok(storyAllKeyframes.script_credits > 0);
  assert.equal(
    storyAllKeyframes.lines.reduce((acc, l) => acc + l.credits, 0),
    storyAllKeyframes.total_credits,
  );

  // Chaining last frames only generates an initial scene keyframe (keyframe_count === 1)
  const storyChained = quoteVideo({
    tier: 'standard',
    durationSeconds: 20,
    mode: 'full',
    orientation: '16:9',
    includeKeyframes: true,
    sfx: false,
    premiumVoice: false,
    narration: false,
    storyMode: true,
    hasCharacter: true,
    characterMode: 'every_scene',
    chainLastFrame: true,
    styleMultiplier: 1.5,
  });
  assert.equal(storyChained.story_mode, true);
  assert.equal(storyChained.scene_count, 3);
  assert.equal(storyChained.keyframe_count, 1);
  assert.ok(storyChained.keyframe_credits > 0);
  assert.ok(storyChained.keyframe_credits < storyAllKeyframes.keyframe_credits);

  // Key-scenes mode uses fewer character keyframes than every-scene mode on 3 scenes
  const storyKeyScenes = quoteVideo({
    tier: 'standard',
    durationSeconds: 20,
    mode: 'full',
    orientation: '16:9',
    includeKeyframes: true,
    sfx: false,
    premiumVoice: false,
    narration: false,
    storyMode: true,
    hasCharacter: true,
    characterMode: 'key_scenes',
    chainLastFrame: false,
    styleMultiplier: 1.5,
  });
  assert.ok(storyKeyScenes.keyframe_credits < storyAllKeyframes.keyframe_credits);

  const sanitized = sanitizeVideoQuoteForClient(storyAllKeyframes);
  assert.equal(sanitized.story_mode, true);
  assert.equal(sanitized.scene_count, 3);
  assert.equal(sanitized.keyframe_count, 3);
  const sanitizedJson = JSON.stringify(sanitized);
  assert.equal(sanitizedJson.includes('wholesale'), false);
  assert.equal(sanitizedJson.includes('total_xaf'), false);
});

test('Phase 5 quoteVideo character-based Eleven v3 pricing and admin setting validation rules', () => {
  // Character-based Eleven v3 pricing scales with narrationCharacters
  const q500 = quoteVideo({
    tier: 'standard',
    durationSeconds: 30,
    mode: 'hybrid',
    includeKeyframes: true,
    sfx: false,
    premiumVoice: true,
    narrationCharacters: 500,
  });
  const q2000 = quoteVideo({
    tier: 'standard',
    durationSeconds: 30,
    mode: 'hybrid',
    includeKeyframes: true,
    sfx: false,
    premiumVoice: true,
    narrationCharacters: 2000,
  });
  assert.ok(q2000.premium_voice_credits > q500.premium_voice_credits);

  // Commercial terms guard enforced during settings parse
  const unconfirmedParsed = parseVideoPricingSettingsFromMap({
    premium_voice_enabled: 'true',
    premium_voice_terms_confirmed: 'false',
  });
  assert.equal(unconfirmedParsed.premium_voice_terms_confirmed, false);
  assert.equal(unconfirmedParsed.premium_voice_enabled, false);

  const confirmedParsed = parseVideoPricingSettingsFromMap({
    premium_voice_enabled: 'true',
    premium_voice_terms_confirmed: 'true',
  });
  assert.equal(confirmedParsed.premium_voice_terms_confirmed, true);
  assert.equal(confirmedParsed.premium_voice_enabled, true);

  // African/regional entries seeded disabled by default
  const regionalEntries = DEFAULT_PREMIUM_VOICES.filter((v) => v.category === 'african_regional');
  assert.equal(regionalEntries.length, 5);
  assert.ok(regionalEntries.every((v) => v.enabled === false));

  // New admin setting validations
  assert.equal(validateAdminSettingUpdate('sfx_mix_db', '-45').ok, false);
  assert.equal(validateAdminSettingUpdate('sfx_mix_db', '1').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('sfx_mix_db', '-18'), {
    ok: true,
    normalizedValue: '-18',
  });

  assert.equal(validateAdminSettingUpdate('admin_audio_test_usd_cap', '0').ok, false);
  assert.equal(validateAdminSettingUpdate('admin_audio_test_usd_cap', '51').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('admin_audio_test_usd_cap', '2.5'), {
    ok: true,
    normalizedValue: '2.5',
  });

  assert.equal(validateAdminSettingUpdate('premium_voice_terms_confirmed', 'yes').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('premium_voice_terms_confirmed', 'true'), {
    ok: true,
    normalizedValue: 'true',
  });

  // premium_voices JSON validation
  assert.equal(validateAdminSettingUpdate('premium_voices', 'not-json').ok, false);
  assert.equal(
    validateAdminSettingUpdate(
      'premium_voices',
      JSON.stringify([
        {
          id: 'bad_preset',
          fal_voice: 'UnverifiedCustomId123',
          label: 'Custom',
          language_code: 'en',
          accent: '',
          gender: 'female',
          category: 'premium',
          sample_ref: '',
          enabled: true,
        },
      ]),
    ).ok,
    false,
  );
  assert.equal(
    validateAdminSettingUpdate(
      'premium_voices',
      JSON.stringify([
        {
          id: 'ok_sw',
          fal_voice: 'Aria',
          label: 'Swahili — Aria',
          language_code: 'sw',
          accent: 'Standard',
          gender: 'female',
          category: 'african_regional',
          sample_ref: 'storage://generated_media/sample.wav',
          enabled: true,
        },
      ]),
    ).ok,
    true,
  );
});

test('Phase 4B-1 quotes with new options off remain identical to baseline and support plan fee, edited sceneDurations, and narration toggles', () => {
  // 1. Existing calculateCreditQuote stays untouched and matches baseline expectation
  const baseReel = calculateCreditQuote({
    durationSeconds: 30,
    aspectRatio: '9:16',
    visualDensity: 'rich',
    hasCharacter: false,
    voiceTier: 'standard',
  });
  assert.equal(baseReel.voice > 0, true);
  assert.equal(baseReel.export > 0, true);

  // 2. Full mode & Story mode without Phase 4B-1 plan/narration options match exact expected lines & totals
  for (const tier of VIDEO_TIERS) {
    for (const storyMode of [false, true]) {
      const legacyDefault = quoteVideo({
        tier,
        durationSeconds: 16,
        mode: 'full',
        orientation: '9:16',
        includeKeyframes: storyMode,
        sfx: false,
        premiumVoice: false,
        narration: false,
        storyMode,
      });
      const explicitZeroOptions = quoteVideo({
        tier,
        durationSeconds: 16,
        mode: 'full',
        orientation: '9:16',
        includeKeyframes: storyMode,
        sfx: false,
        premiumVoice: false,
        narration: false,
        storyMode,
        includePlanFee: false,
        sceneDurations: undefined,
        narrationCharacters: undefined,
      });
      assert.deepEqual(explicitZeroOptions, legacyDefault);
      assert.equal(legacyDefault.plan_credits, 0);
      assert.equal(legacyDefault.voice_credits, 0);
      assert.equal(legacyDefault.premium_voice_credits, 0);
      assert.equal(legacyDefault.lines.some((l) => l.key === 'plan'), false);
    }
  }

  // 3. Edited sceneDurations + includePlanFee + standard narration + Eleven v3 replacement
  const editedSchedule = planClipsFromSceneDurations('standard', [5, 7, 4]);
  assert.equal(editedSchedule.totalBilledSeconds, 16);
  assert.equal(editedSchedule.clips.length, 3);

  const qNoNarration = quoteVideo({
    tier: 'standard',
    durationSeconds: 16,
    mode: 'full',
    orientation: '16:9',
    includeKeyframes: true,
    storyMode: true,
    sceneDurations: [5, 7, 4],
    includePlanFee: false,
    sfx: false,
    premiumVoice: false,
    narration: false,
  });
  assert.equal(qNoNarration.scene_count, 3);
  assert.equal(qNoNarration.plan_credits, 0);
  assert.equal(qNoNarration.voice_credits, 0);

  const qWithPlanAndStdNarration = quoteVideo({
    tier: 'standard',
    durationSeconds: 16,
    mode: 'full',
    orientation: '16:9',
    includeKeyframes: true,
    storyMode: true,
    sceneDurations: [5, 7, 4],
    includePlanFee: true,
    sfx: false,
    premiumVoice: false,
    narration: true,
  });
  assert.equal(qWithPlanAndStdNarration.plan_credits, DEFAULT_VIDEO_PRICING_SETTINGS.video_plan_credits_flat);
  assert.ok(qWithPlanAndStdNarration.voice_credits > 0);
  assert.equal(qWithPlanAndStdNarration.premium_voice_credits, 0);
  assert.ok(qWithPlanAndStdNarration.lines.some((l) => l.key === 'plan'));
  assert.ok(qWithPlanAndStdNarration.lines.some((l) => l.key === 'voice_standard'));
  assert.equal(
    qWithPlanAndStdNarration.lines.reduce((s, l) => s + l.credits, 0),
    qWithPlanAndStdNarration.total_credits,
  );

  const qWithElevenV3 = quoteVideo({
    tier: 'standard',
    durationSeconds: 16,
    mode: 'full',
    orientation: '16:9',
    includeKeyframes: true,
    storyMode: true,
    sceneDurations: [5, 7, 4],
    includePlanFee: true,
    sfx: false,
    premiumVoice: true,
    narration: true,
    narrationCharacters: 320,
  });
  assert.equal(qWithElevenV3.voice_credits, 0);
  assert.ok(qWithElevenV3.premium_voice_credits > 0);
  assert.ok(qWithElevenV3.lines.some((l) => l.key === 'voice_eleven_v3'));
  assert.ok(!qWithElevenV3.lines.some((l) => l.key === 'voice_standard'));
  assert.equal(
    qWithElevenV3.lines.reduce((s, l) => s + l.credits, 0),
    qWithElevenV3.total_credits,
  );

  // 4. Plan flat fee margin floor & monthly cap validations
  const minPlanFloor = computeVideoPlanMinCreditsFloor();
  assert.ok(minPlanFloor >= 2);
  const statsOk = computeVideoPlanMarginStats({ video_plan_credits_flat: 5 });
  assert.equal(statsOk.belowFloor, false);
  const statsLow = computeVideoPlanMarginStats({ video_plan_credits_flat: 1 });
  assert.equal(statsLow.belowFloor, true);

  assert.equal(validateAdminSettingUpdate('video_plan_credits_flat', '1').ok, false);
  assert.equal(validateAdminSettingUpdate('video_plan_credits_flat', '0').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('video_plan_credits_flat', '5'), {
    ok: true,
    normalizedValue: '5',
  });

  assert.equal(validateAdminSettingUpdate('video_plan_free_monthly_cap', '-1').ok, false);
  assert.equal(validateAdminSettingUpdate('video_plan_free_monthly_cap', '2.5').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('video_plan_free_monthly_cap', '3'), {
    ok: true,
    normalizedValue: '3',
  });
});

test('Phase UGC-0 Gemini tier resolution, expanded tasks, and UGC admin settings validation', () => {
  const futureIso = new Date(Date.now() + 86_400_000).toISOString();
  const pastIso = new Date(Date.now() - 86_400_000).toISOString();

  const proBalance = {
    plan_credits: 500,
    topup_credits: 0,
    active_plan_code: 'studio_pro',
    plan_expires_at: futureIso,
  };
  const expiredProBalance = {
    plan_credits: 500,
    topup_credits: 0,
    active_plan_code: 'studio_pro',
    plan_expires_at: pastIso,
  };
  const starterBalance = {
    plan_credits: 200,
    topup_credits: 0,
    active_plan_code: 'starter',
    plan_expires_at: futureIso,
  };
  const freeBalance = {
    plan_credits: 0,
    topup_credits: 0,
    active_plan_code: 'free',
    plan_expires_at: null,
  };

  // getAccountTier remains strictly 'free' | 'paid'
  assert.equal(getAccountTier(proBalance), 'paid');
  assert.equal(getAccountTier(starterBalance), 'paid');
  assert.equal(getAccountTier(freeBalance), 'free');

  // resolveGeminiAccountTier promotes active unexpired plan codes in pro_plan_codes to 'pro'
  const settingsWithPro = {
    ...DEFAULT_VIDEO_PRICING_SETTINGS,
    pro_plan_codes: ['studio_pro', 'agency'],
  };
  assert.equal(resolveGeminiAccountTier(proBalance, settingsWithPro), 'pro');
  assert.equal(resolveGeminiAccountTier(expiredProBalance, settingsWithPro), 'paid');
  assert.equal(resolveGeminiAccountTier(starterBalance, settingsWithPro), 'paid');
  assert.equal(resolveGeminiAccountTier(freeBalance, settingsWithPro), 'free');
  assert.equal(resolveGeminiAccountTier(proBalance, DEFAULT_VIDEO_PRICING_SETTINGS), 'paid');

  // Task model + thinking level routing
  assert.deepEqual(getGeminiTextConfig('free', 'story_script'), {
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'low',
  });
  assert.deepEqual(getGeminiTextConfig('paid', 'ugc_analysis', { thinking_level_paid: 'medium' }), {
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'medium',
  });
  assert.deepEqual(
    getGeminiTextConfig('pro', 'ugc_script', {
      thinking_level_pro: 'high',
      script_model_pro: 'gemini-4-carbon',
    }),
    {
      model: 'gemini-4-carbon',
      thinkingLevel: 'high',
    },
  );
  assert.deepEqual(getGeminiTextConfig('pro', 'story_script'), {
    model: 'gemini-4-carbon',
    thinkingLevel: 'high',
  });
  assert.deepEqual(getGeminiTextConfig('pro', 'ugc_adcopy'), {
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'high',
  });
  assert.deepEqual(getGeminiTextConfig('paid', 'prompt_enhance'), {
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'low',
  });
  assert.deepEqual(getGeminiTextConfig('free', 'hook'), {
    model: 'gemini-3.1-flash-lite',
    thinkingLevel: 'low',
  });

  // Defaults & validation for UGC + pro_plan_codes + ref_analysis_model settings
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_enabled, true);
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ref_analysis_model, 'gemini-4-hydrogen');
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_photos, 4);
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_duration_seconds, 45);
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_variants_max, 3);
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_qa_pass_score, 75);
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_auto_retries, 2);
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_min_photo_px, 600);
  assert.deepEqual(DEFAULT_VIDEO_PRICING_SETTINGS.pro_plan_codes, []);
  assert.deepEqual(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_blocked_categories, DEFAULT_UGC_BLOCKED_CATEGORIES);

  assert.equal(validateAdminSettingUpdate('ugc_default_on_migrated', 'false').ok, false);
  assert.equal(validateAdminSettingUpdate('ref_analysis_model', '   ').ok, false);
  assert.equal(validateAdminSettingUpdate('ref_analysis_model', 'has spaces').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('ref_analysis_model', ' gemini-3.1-flash-lite '), {
    ok: true,
    normalizedValue: 'gemini-3.1-flash-lite',
  });

  assert.equal(validateAdminSettingUpdate('ugc_enabled', 'maybe').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('ugc_enabled', 'TRUE'), {
    ok: true,
    normalizedValue: 'true',
  });

  assert.equal(
    validateAdminSettingUpdate('ugc_max_duration_seconds', String(UGC_MAX_DURATION_HARD_CAP_SECONDS + 1)).ok,
    false,
  );
  assert.deepEqual(validateAdminSettingUpdate('ugc_max_duration_seconds', '60'), {
    ok: true,
    normalizedValue: '60',
  });
  assert.equal(validateAdminSettingUpdate('ugc_min_photo_px', '100').ok, false);
  assert.equal(validateAdminSettingUpdate('ugc_qa_pass_score', '101').ok, false);

  assert.equal(validateAdminSettingUpdate('pro_plan_codes', 'not-json').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('pro_plan_codes', '[" Studio_Pro ", "studio_pro", "agency"]'), {
    ok: true,
    normalizedValue: '["studio_pro","agency"]',
  });

  assert.equal(validateAdminSettingUpdate('ugc_blocked_categories', '[]').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('ugc_blocked_categories', '["weapons", "tobacco"]'), {
    ok: true,
    normalizedValue: '["weapons","tobacco"]',
  });
});

test('Phase 3 niche_match_confidence_threshold defaults, clamps, and validates 0.30..0.95', () => {
  assert.equal(DEFAULT_VIDEO_PRICING_SETTINGS.niche_match_confidence_threshold, 0.7);
  assert.equal(parseVideoPricingSettingsFromMap({}).niche_match_confidence_threshold, 0.7);
  assert.equal(
    parseVideoPricingSettingsFromMap({ niche_match_confidence_threshold: '0.85' })
      .niche_match_confidence_threshold,
    0.85,
  );
  assert.equal(
    parseVideoPricingSettingsFromMap({ niche_match_confidence_threshold: '0.1' })
      .niche_match_confidence_threshold,
    0.3,
  );
  assert.equal(
    parseVideoPricingSettingsFromMap({ niche_match_confidence_threshold: '0.99' })
      .niche_match_confidence_threshold,
    0.95,
  );

  assert.equal(validateAdminSettingUpdate('niche_match_confidence_threshold', '0.25').ok, false);
  assert.equal(validateAdminSettingUpdate('niche_match_confidence_threshold', '0.98').ok, false);
  assert.equal(validateAdminSettingUpdate('niche_match_confidence_threshold', 'abc').ok, false);
  assert.deepEqual(validateAdminSettingUpdate('niche_match_confidence_threshold', '0.75'), {
    ok: true,
    normalizedValue: '0.75',
  });
});






