import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateCreditQuote,
  clampDurationSeconds,
  durationSecondsToSliderIndex,
  formatDurationReadable,
  getDurationSliderStops,
  getSceneCountForDuration,
  getScriptWordTarget,
  MAX_DURATION_SECONDS,
  maxDurationMinutesToSeconds,
  migrateSavedDraftDurationSeconds,
  MIN_ADMIN_MAX_DURATION_MINUTES,
  MIN_DURATION_SECONDS,
  MIN_SCENE_PAUSE_MS,
  parseDurationInput,
  SHORT_REEL_DEFAULT_SCENE_PAUSE_S,
  SHORT_REEL_PAUSES_THRESHOLD_S,
  shortenScenePausesToFitDuration,
  sliderIndexToDurationSeconds,
} from '../credits.ts';

test('parseDurationInput parses seconds, mm:ss, and Xm Ys formats', () => {
  assert.equal(parseDurationInput('15'), 15);
  assert.equal(parseDurationInput('45'), 45);
  assert.equal(parseDurationInput('45s'), 45);
  assert.equal(parseDurationInput('45 sec'), 45);
  assert.equal(parseDurationInput('0:15'), 15);
  assert.equal(parseDurationInput('1:30'), 90);
  assert.equal(parseDurationInput('1m 30s'), 90);
  assert.equal(parseDurationInput('1m30s'), 90);
  assert.equal(parseDurationInput('2m'), 120);
  assert.equal(parseDurationInput('5m'), 300);

  assert.equal(parseDurationInput(''), null);
  assert.equal(parseDurationInput('   '), null);
  assert.equal(parseDurationInput('abc'), null);
  assert.equal(parseDurationInput('1:60'), null);
  assert.equal(parseDurationInput('-15'), null);
});

test('formatDurationReadable formats seconds and minutes cleanly', () => {
  assert.equal(formatDurationReadable(15), '15s');
  assert.equal(formatDurationReadable(30), '30s');
  assert.equal(formatDurationReadable(45), '45s');
  assert.equal(formatDurationReadable(60), '1m');
  assert.equal(formatDurationReadable(90), '1m 30s');
  assert.equal(formatDurationReadable(120), '2m');
  assert.equal(formatDurationReadable(180), '3m');
  assert.equal(formatDurationReadable(300), '5m');
});

test('clampDurationSeconds enforces 15s floor and admin max cap in seconds', () => {
  assert.equal(MIN_DURATION_SECONDS, 15);
  assert.equal(MIN_ADMIN_MAX_DURATION_MINUTES, 2);

  assert.deepEqual(clampDurationSeconds(0), {
    durationSeconds: 15,
    clamped: false,
    maxDurationSeconds: MAX_DURATION_SECONDS,
  });
  assert.deepEqual(clampDurationSeconds(10), {
    durationSeconds: 15,
    clamped: false,
    maxDurationSeconds: MAX_DURATION_SECONDS,
  });
  assert.deepEqual(clampDurationSeconds(14), {
    durationSeconds: 15,
    clamped: false,
    maxDurationSeconds: MAX_DURATION_SECONDS,
  });

  for (const dur of [15, 30, 45, 60, 120, 180, 300]) {
    assert.deepEqual(clampDurationSeconds(dur), {
      durationSeconds: dur,
      clamped: false,
      maxDurationSeconds: MAX_DURATION_SECONDS,
    });
  }

  assert.deepEqual(clampDurationSeconds(400, 5), {
    durationSeconds: 300,
    clamped: true,
    maxDurationSeconds: 300,
  });

  // Admin max_duration_minutes keeps >= 2 min floor while projects can still be 15s
  assert.equal(maxDurationMinutesToSeconds(1), 120);
  assert.deepEqual(clampDurationSeconds(15, 1), {
    durationSeconds: 15,
    clamped: false,
    maxDurationSeconds: 120,
  });
});

test('migrateSavedDraftDurationSeconds migrates legacy minute drafts without altering second drafts', () => {
  assert.equal(migrateSavedDraftDurationSeconds(2), 120);
  assert.equal(migrateSavedDraftDurationSeconds(5), 300);
  assert.equal(migrateSavedDraftDurationSeconds(30), 30);
  assert.equal(migrateSavedDraftDurationSeconds(45), 45);
  assert.equal(migrateSavedDraftDurationSeconds(120), 120);
  assert.equal(migrateSavedDraftDurationSeconds(0), null);
  assert.equal(migrateSavedDraftDurationSeconds(null), null);
});

test('stepped slider uses 5s steps under 2 minutes and 30s steps at/above 2 minutes', () => {
  const stops = getDurationSliderStops(5);
  assert.equal(stops[0], 15);
  assert.equal(stops[1], 20);
  assert.equal(stops[stops.indexOf(115) + 1], 120);
  assert.equal(stops[stops.indexOf(120) + 1], 150);
  assert.equal(stops[stops.length - 1], 300);

  for (const preset of [15, 30, 45, 60, 120, 180, 300]) {
    const idx = durationSecondsToSliderIndex(preset, 60);
    assert.equal(sliderIndexToDurationSeconds(idx, 60), preset);
  }
});

test('calculateCreditQuote preserves exact regression baselines across 30, 60, 90, 120, 180, 300s and prices 15, 45s consistently', () => {
  const expectedBaselines: Array<{
    seconds: number;
    scenes: number;
    standardTotal: number;
    premiumTotal: number;
  }> = [
    { seconds: 15, scenes: 3, standardTotal: 80, premiumTotal: 93 },
    { seconds: 30, scenes: 5, standardTotal: 114, premiumTotal: 141 },
    { seconds: 45, scenes: 6, standardTotal: 144, premiumTotal: 184 },
    { seconds: 60, scenes: 8, standardTotal: 178, premiumTotal: 232 },
    { seconds: 90, scenes: 12, standardTotal: 257, premiumTotal: 338 },
    { seconds: 120, scenes: 15, standardTotal: 321, premiumTotal: 429 },
    { seconds: 180, scenes: 23, standardTotal: 479, premiumTotal: 641 },
    { seconds: 300, scenes: 38, standardTotal: 780, premiumTotal: 1050 },
  ];

  for (const row of expectedBaselines) {
    const stdQuote = calculateCreditQuote({
      durationSeconds: row.seconds,
      aspectRatio: '9:16',
      visualDensity: 'rich',
      hasCharacter: false,
      voiceTier: 'standard',
    });
    assert.equal(stdQuote.duration_seconds, row.seconds);
    assert.equal(stdQuote.scene_count, row.scenes);
    assert.equal(stdQuote.total, row.standardTotal);
    assert.ok(stdQuote.lines && stdQuote.lines.length > 0);
    assert.equal(
      stdQuote.lines.reduce((acc, line) => acc + line.credits, 0),
      stdQuote.total,
    );

    const premQuote = calculateCreditQuote({
      durationSeconds: row.seconds,
      aspectRatio: '9:16',
      visualDensity: 'rich',
      hasCharacter: false,
      voiceTier: 'premium',
    });
    assert.equal(premQuote.duration_seconds, row.seconds);
    assert.equal(premQuote.scene_count, row.scenes);
    assert.equal(premQuote.total, row.premiumTotal);
    assert.ok(premQuote.lines && premQuote.lines.length > 0);
    assert.equal(
      premQuote.lines.reduce((acc, line) => acc + line.credits, 0),
      premQuote.total,
    );
  }
});

test('short-reel pacing budgets pauses under 60s without altering 60s+ reels', () => {
  // >= 60s reels keep exact durationSeconds * wps target and untouched pauses
  assert.equal(getScriptWordTarget(60, 2.5, 'rich'), 150);
  assert.equal(getScriptWordTarget(120, 2.5, 'rich'), 300);

  const sixtySecScenes = Array.from({ length: 8 }, () => ({
    duration_ms: 8200,
    pause_after_ms: 450,
  }));
  const untrimmed60 = shortenScenePausesToFitDuration(sixtySecScenes, SHORT_REEL_PAUSES_THRESHOLD_S);
  assert.deepEqual(untrimmed60, sixtySecScenes);

  // < 60s reels subtract default scene pause budget (0.45s * scenes) from speech word target
  assert.equal(
    getScriptWordTarget(15, 2.5, 'rich'),
    Math.round((15 - getSceneCountForDuration(15, 'rich') * SHORT_REEL_DEFAULT_SCENE_PAUSE_S) * 2.5),
  );

  // Simulated short-reel synthesis across 15s, 30s, 45s stays within ±15% of target duration
  for (const targetSec of [15, 30, 45]) {
    const scenesCount = getSceneCountForDuration(targetSec, 'rich');
    const wordTarget = getScriptWordTarget(targetSec, 2.5, 'rich');
    for (const actualTtsWps of [2.1, 2.3, 2.5]) {
      const totalSpeechMs = Math.round((wordTarget / actualTtsWps) * 1000);
      const perSceneSpeechMs = Math.round(totalSpeechMs / scenesCount);
      const initialScenes = Array.from({ length: scenesCount }, () => ({
        duration_ms: perSceneSpeechMs + 450,
        pause_after_ms: 450,
      }));
      const trimmed = shortenScenePausesToFitDuration(initialScenes, targetSec);
      const renderedMs = trimmed.reduce((acc, s) => acc + s.duration_ms, 0);
      const renderedSec = renderedMs / 1000;
      const pctError = Math.abs(renderedSec - targetSec) / targetSec;

      for (const s of trimmed) {
        assert.ok(s.pause_after_ms >= MIN_SCENE_PAUSE_MS);
        assert.ok(s.pause_after_ms <= 450);
      }
      assert.ok(
        pctError <= 0.15,
        `Expected ${targetSec}s reel at ${actualTtsWps} wps to stay within 15%, got ${renderedSec.toFixed(2)}s (${(pctError * 100).toFixed(1)}%)`,
      );
    }
  }
});
