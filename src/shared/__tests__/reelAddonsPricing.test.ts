import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateCreditQuote, getScriptWordTarget } from '../credits.ts';
import {
  allocatePerSceneVoiceCredits,
  calculateElevenV3Credits,
  calculateEligibleSfxQuote,
  computeElevenV3PostSynthesisSettlement,
  ELEVEN_V3_ESTIMATED_CHARS_PER_WORD,
  estimateNarrationCharacters,
  quoteReelWithAddons,
  shortenNarrationToCharBudget,
} from '../reelAddonsPricing.ts';

test('quoteReelWithAddons stays 100% identical to calculateCreditQuote when both add-ons are off', () => {
  const inputs = [
    {
      durationSeconds: 30,
      aspectRatio: '9:16' as const,
      visualDensity: 'rich' as const,
      hasCharacter: false,
      voiceTier: 'standard' as const,
    },
    {
      durationSeconds: 60,
      aspectRatio: '16:9' as const,
      visualDensity: 'balanced' as const,
      hasCharacter: true,
      characterMode: 'key_scenes' as const,
      styleMultiplier: 1.5,
      voiceTier: 'premium' as const,
      talkingCharacterEnabled: true,
      lipsyncModel: 'fal-ai/kling-video/lipsync/v2/standard' as const,
    },
  ];

  for (const input of inputs) {
    const base = calculateCreditQuote(input);
    const wrapped = quoteReelWithAddons({
      ...input,
      voiceProvider: 'gemini',
      sfxEnabled: false,
    });
    assert.deepEqual(wrapped, base);
  }
});

test('quoteReelWithAddons estimates Eleven v3 characters as wordTarget * 6 and computes character pricing', () => {
  const durationSeconds = 60;
  const wordTarget = getScriptWordTarget(durationSeconds, 2.5, 'rich');
  assert.equal(
    estimateNarrationCharacters(durationSeconds, 'rich'),
    Math.round(wordTarget * ELEVEN_V3_ESTIMATED_CHARS_PER_WORD),
  );

  const quote = quoteReelWithAddons({
    durationSeconds,
    aspectRatio: '9:16',
    visualDensity: 'rich',
    hasCharacter: false,
    voiceTier: 'standard',
    voiceProvider: 'eleven_v3',
    sfxEnabled: false,
  });

  assert.equal(quote.voice_provider, 'eleven_v3');
  assert.equal(quote.eleven_v3_chars, wordTarget * 6);
  assert.equal(
    quote.voice,
    calculateElevenV3Credits({ characters: wordTarget * 6 }).credits,
  );
  assert.equal(
    quote.lines?.reduce((s, l) => s + l.credits, 0),
    quote.total,
  );
});

test('shortenNarrationToCharBudget and computeElevenV3PostSynthesisSettlement enforce +15% absorb and >10% under-estimate refund rules', () => {
  const estChars = 1000;
  const quotedVoiceCredits = calculateElevenV3Credits({ characters: estChars }).credits;

  // Overshoot within +15% (1120 chars) -> absorbs overshoot with $0 refund and 0 shorten truncation needed
  const withinOvershoot = computeElevenV3PostSynthesisSettlement({
    quotedVoiceCredits,
    estimatedChars: estChars,
    scenes: [
      { characters: 560, durationSec: 18, usedFallback: false },
      { characters: 560, durationSec: 18, usedFallback: false },
    ],
  });
  assert.equal(withinOvershoot.refundCredits, 0);
  assert.equal(withinOvershoot.characterUnderEstimateRefund, 0);

  // Narrration exceeding +15% is cleanly shortened to maxChars budget on word/sentence boundary
  const longText =
    'First dramatic sentence grabs attention right away. Second sentence builds strong curiosity across scenes. Third sentence would push the character budget well past the allowed limit.';
  const shortened = shortenNarrationToCharBudget(longText, 110);
  assert.ok(shortened.length <= 110);
  assert.ok(shortened.endsWith('.'));

  // Under-estimate (>10% below estimate, e.g. 600 chars vs 1000 est) -> refunds price difference
  const underEst = computeElevenV3PostSynthesisSettlement({
    quotedVoiceCredits,
    estimatedChars: estChars,
    scenes: [
      { characters: 300, durationSec: 10, usedFallback: false },
      { characters: 300, durationSec: 10, usedFallback: false },
    ],
  });
  const expected600 = calculateElevenV3Credits({ characters: 600 }).credits;
  assert.equal(underEst.characterUnderEstimateRefund, quotedVoiceCredits - expected600);
  assert.equal(underEst.refundCredits, quotedVoiceCredits - expected600);

  // Partial fallback scene -> refunds price difference between Eleven v3 share and standard Gemini fallback rate
  const partialFallback = computeElevenV3PostSynthesisSettlement({
    quotedVoiceCredits,
    estimatedChars: estChars,
    scenes: [
      { characters: 500, durationSec: 15, usedFallback: false },
      { characters: 500, durationSec: 15, usedFallback: true },
    ],
    fallbackGeminiRatePerSec: 0.3,
  });
  assert.ok(partialFallback.fallbackRefund > 0);
  assert.equal(partialFallback.perFallbackSceneRefunds[0], 0);
  assert.equal(partialFallback.perFallbackSceneRefunds[1], partialFallback.fallbackRefund);
});

test('calculateEligibleSfxQuote respects sfx_apply_to_animated_scenes and min credits', () => {
  const skippedAnimated = calculateEligibleSfxQuote({
    sceneDurationsSec: [4, 4, 4, 4],
    animatedSceneFlags: [true, false, true, false],
    sfxApplyToAnimatedScenes: false,
  });
  assert.equal(skippedAnimated.eligibleSceneCount, 2);
  assert.equal(skippedAnimated.sfxSeconds, 8);
  assert.ok(skippedAnimated.credits >= 10);

  const includedAnimated = calculateEligibleSfxQuote({
    sceneDurationsSec: [4, 4, 4, 4],
    animatedSceneFlags: [true, false, true, false],
    sfxApplyToAnimatedScenes: true,
  });
  assert.equal(includedAnimated.eligibleSceneCount, 4);
  assert.equal(includedAnimated.sfxSeconds, 16);
  assert.ok(includedAnimated.credits >= skippedAnimated.credits);
});

test('allocatePerSceneVoiceCredits conserves exact credit totals across char weights and duration fallbacks', () => {
  assert.deepEqual(allocatePerSceneVoiceCredits({ totalVoiceCredits: 50, scenes: [] }), []);
  assert.deepEqual(
    allocatePerSceneVoiceCredits({
      totalVoiceCredits: 0,
      scenes: [
        { sceneIndex: 0, narrationText: 'Hello', plannedSeconds: 5 },
        { sceneIndex: 1, narrationText: 'World', plannedSeconds: 5 },
      ],
    }),
    [0, 0],
  );

  const weighted = allocatePerSceneVoiceCredits({
    totalVoiceCredits: 37,
    scenes: [
      { sceneIndex: 0, narrationText: 'Short beat.', plannedSeconds: 5 },
      { sceneIndex: 1, narrationText: 'This is a much longer narration beat spanning two sentences.', plannedSeconds: 10 },
      { sceneIndex: 2, narrationText: 'Ending beat.', plannedSeconds: 5 },
    ],
  });
  assert.equal(weighted.reduce((s, c) => s + c, 0), 37);
  assert.ok(weighted[1] > weighted[0] && weighted[1] > weighted[2]);

  const durationFallback = allocatePerSceneVoiceCredits({
    totalVoiceCredits: 25,
    scenes: [
      { sceneIndex: 0, narrationText: '', plannedSeconds: 4 },
      { sceneIndex: 1, narrationText: '', plannedSeconds: 8 },
    ],
  });
  assert.equal(durationFallback.reduce((s, c) => s + c, 0), 25);
  assert.ok(durationFallback[1] > durationFallback[0]);
});

