import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  db,
  getCachedSfxEntry,
  getUserCreditBalance,
  getVideoCostLedgerSummary,
  getVideoPricingSettings,
  grantCredits,
  initDatabase,
  insertVoiceFeedback,
  recordVideoCostLedgerEntry,
} from '../db.ts';
import {
  assertAdminSpendAuthorized,
  buildMockSpeechWavBuffer,
  buildSfxCacheKey,
  chunkTextForElevenV3,
  defaultFalAudioTransport,
  ELEVEN_SFX_ENDPOINT_ID,
  ELEVEN_V3_ENDPOINT_ID,
  FalElevenV3VoiceProvider,
  generateFalSoundEffect,
  parseFalElevenV3Timestamps,
  type FalAudioTransport,
} from '../audio/falAudio.ts';
import { ensureValidWavBuffer, parseWavInfo } from '../mediaValidate.ts';
import { checkFfmpegAvailable, concatAndMixFinalMp4, probeMediaStreams } from '../renderer.ts';
import { getAccountTier, validateAdminSettingUpdate } from '../../src/shared/videoPricing.ts';

const execFileAsync = promisify(execFile);

test('Phase 5 settings flags, commercial terms guard, spend cap, and paid-only gating enforce strict defaults', () => {
  initDatabase();
  const initialSettings = getVideoPricingSettings();
  assert.equal(initialSettings.premium_voice_enabled, false);
  assert.equal(initialSettings.sfx_enabled, false);
  assert.equal(initialSettings.premium_voice_terms_confirmed, false);
  assert.equal(initialSettings.sfx_apply_to_animated_scenes, false);
  assert.equal(initialSettings.sfx_mix_db, -18);
  assert.equal(initialSettings.admin_audio_test_usd_cap, 1.0);

  // Unconfirmed terms must block enabling premium_voice_enabled
  const prevTerms =
    (
      db.prepare("SELECT value FROM app_settings WHERE key = 'premium_voice_terms_confirmed'").get() as
        | { value: string }
        | undefined
    )?.value ?? 'false';
  const prevEnabled =
    (
      db.prepare("SELECT value FROM app_settings WHERE key = 'premium_voice_enabled'").get() as
        | { value: string }
        | undefined
    )?.value ?? 'false';

  try {
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('premium_voice_terms_confirmed', 'false')").run();
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('premium_voice_enabled', 'true')").run();
    // Parsing enforces safety guard even if DB row was edited directly
    assert.equal(getVideoPricingSettings().premium_voice_enabled, false);

    // Confirming terms unlocks premium_voice_enabled
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('premium_voice_terms_confirmed', 'true')").run();
    assert.equal(getVideoPricingSettings().premium_voice_enabled, true);

    // Admin spend authorization is dry-run by default and enforces cap
    const dry = assertAdminSpendAuthorized({ confirmSpend: false, estimatedUsd: 5.0, capUsd: 1.0 });
    assert.deepEqual(dry, { ok: true, dryRun: true, capUsd: 1.0 });

    const overCap = assertAdminSpendAuthorized({ confirmSpend: true, estimatedUsd: 1.25, capUsd: 1.0 });
    assert.equal(overCap.ok, false);

    const okSpend = assertAdminSpendAuthorized({ confirmSpend: true, estimatedUsd: 0.05, capUsd: 1.0 });
    assert.deepEqual(okSpend, { ok: true, dryRun: false, capUsd: 1.0 });

    // Paid-only gating
    const freeOnlyBal = {
      total: 120,
      free_credits: 120,
      plan_credits: 0,
      topup_credits: 0,
      active_plan_code: null,
      plan_expires_at: null,
      plan_name: 'Free',
      only_free_credits: true,
    };
    assert.equal(getAccountTier(freeOnlyBal), 'free');

    const paidBal = {
      total: 500,
      free_credits: 0,
      plan_credits: 500,
      topup_credits: 0,
      active_plan_code: 'creator',
      plan_expires_at: '2099-01-01T00:00:00.000Z',
      plan_name: 'Creator',
      only_free_credits: false,
    };
    assert.equal(getAccountTier(paidBal), 'paid');
  } finally {
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('premium_voice_terms_confirmed', ?)").run(prevTerms);
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('premium_voice_enabled', ?)").run(prevEnabled);
  }
});

test('falAudio SSRF guard rejects non-fal URLs and chunker/timestamp parser work reliably', async () => {
  await assert.rejects(
    () => defaultFalAudioTransport.downloadMedia('https://evil.example.com/audio.mp3'),
    /untrusted/i,
  );
  await assert.rejects(
    () => defaultFalAudioTransport.downloadMedia('http://127.0.0.1:8080/audio.mp3'),
    /protocol/i,
  );

  // Text chunking splits > 4500 chars along sentence boundaries
  const longSentence = 'Every sunrise brings a new discipline to master. ';
  const bigText = longSentence.repeat(120); // > 5800 chars
  const chunks = chunkTextForElevenV3(bigText, 1200);
  assert.ok(chunks.length >= 5);
  assert.ok(chunks.every((c) => c.length <= 1200));

  // Timestamps parsing handles both word array and ElevenLabs character alignment arrays
  const wordParsed = parseFalElevenV3Timestamps([
    { word: 'Hello', start: 0.0, end: 0.35 },
    { word: 'world', start: 0.4, end: 0.85 },
  ]);
  assert.deepEqual(wordParsed, [
    { word: 'Hello', start_ms: 0, end_ms: 350 },
    { word: 'world', start_ms: 400, end_ms: 850 },
  ]);

  const charParsed = parseFalElevenV3Timestamps([
    {
      characters: ['H', 'i', ' ', 'y', 'o'],
      character_start_times_seconds: [0.0, 0.1, 0.2, 0.25, 0.35],
      character_end_times_seconds: [0.1, 0.2, 0.25, 0.35, 0.5],
    },
  ]);
  assert.deepEqual(charParsed, [
    { word: 'Hi', start_ms: 0, end_ms: 200 },
    { word: 'yo', start_ms: 250, end_ms: 500 },
  ]);

  // Invalid setting bounds check
  assert.equal(validateAdminSettingUpdate('sfx_mix_db', '-12').ok, true);
  assert.equal(validateAdminSettingUpdate('sfx_mix_db', '5').ok, false);
});

test('FalElevenV3VoiceProvider synthesizes with injected transport (zero real spend), retries transient errors, and normalizes WAV', async () => {
  const prevMock = process.env.FAL_AUDIO_MOCK;
  try {
    process.env.FAL_AUDIO_MOCK = '0';
    let calls = 0;
    const sampleWav = buildMockSpeechWavBuffer(1.5);

    const mockTransport: FalAudioTransport = {
      async runQueueJson(params) {
        calls += 1;
        assert.equal(params.endpointId, ELEVEN_V3_ENDPOINT_ID);
        assert.equal(params.input.voice, 'Aria');
        assert.equal(params.input.language_code, 'sw');
        assert.equal(params.input.timestamps, true);
        if (calls === 1) {
          const err = new Error('transient 503') as Error & { transient?: boolean };
          err.transient = true;
          throw err;
        }
        return {
          audio: { url: 'https://v3.fal.media/files/test/mock.wav' },
          timestamps: [
            { word: 'Habari', start: 0.0, end: 0.5 },
            { word: 'dunia', start: 0.55, end: 1.1 },
          ],
        };
      },
      async downloadMedia(url) {
        assert.equal(url, 'https://v3.fal.media/files/test/mock.wav');
        return { buffer: sampleWav, mime: 'audio/wav' };
      },
    };

    const provider = new FalElevenV3VoiceProvider(mockTransport);
    const out = await provider.synthesize({
      text: 'Habari dunia',
      providerVoiceId: 'Aria',
      languageCode: 'sw',
    });

    assert.equal(calls, 2);
    assert.equal(out.charactersBilled, 'Habari dunia'.length);
    assert.ok(out.durationMs >= 1300 && out.durationMs <= 1800);
    assert.deepEqual(out.wordTimings, [
      { word: 'Habari', start_ms: 0, end_ms: 500 },
      { word: 'dunia', start_ms: 550, end_ms: 1100 },
    ]);
    const wavInfo = parseWavInfo(out.wavBuffer);
    assert.ok(wavInfo);
    assert.equal(wavInfo.sampleRate, 24000);
    assert.equal(wavInfo.numChannels, 1);
  } finally {
    if (prevMock === undefined) delete process.env.FAL_AUDIO_MOCK;
    else process.env.FAL_AUDIO_MOCK = prevMock;
  }
});

test('generateFalSoundEffect caches by (prompt, duration) in sfx_cache and charges $0 on cache hits', async () => {
  initDatabase();
  const prevMock = process.env.FAL_AUDIO_MOCK;
  const uniquePrompt = `Gentle bamboo wind chime ${crypto.randomUUID()}`;
  const cacheKey = buildSfxCacheKey(uniquePrompt, 2.0);
  let uploadCalls = 0;
  let transportCalls = 0;

  try {
    process.env.FAL_AUDIO_MOCK = '0';
    const sampleWav = buildMockSpeechWavBuffer(2.0);
    const mockTransport: FalAudioTransport = {
      async runQueueJson(params) {
        transportCalls += 1;
        assert.equal(params.endpointId, ELEVEN_SFX_ENDPOINT_ID);
        return { audio: { url: 'https://v3.fal.media/files/test/sfx.wav' } };
      },
      async downloadMedia() {
        return { buffer: sampleWav, mime: 'audio/wav' };
      },
    };

    const first = await generateFalSoundEffect({
      prompt: uniquePrompt,
      durationSeconds: 2.0,
      transport: mockTransport,
      saveAudioFn: async (storagePath) => {
        uploadCalls += 1;
        return `storage://generated_media/${storagePath}`;
      },
    });
    assert.equal(first.cacheHit, false);
    assert.equal(transportCalls, 1);
    assert.equal(uploadCalls, 1);
    assert.ok(first.estimatedWholesaleUsd > 0);

    const row = getCachedSfxEntry(cacheKey);
    assert.ok(row);
    assert.equal(row.storage_ref, first.storageRef);

    // Second call with different whitespace/casing hits SHA-256 cache with 0 transport calls & $0 spend
    const second = await generateFalSoundEffect({
      prompt: `  ${uniquePrompt.toUpperCase()}  `,
      durationSeconds: 2.0,
      transport: {
        async runQueueJson() {
          throw new Error('MUST_NOT_CALL_PROVIDER_ON_CACHE_HIT');
        },
        async downloadMedia() {
          throw new Error('MUST_NOT_DOWNLOAD_ON_CACHE_HIT');
        },
      },
      saveAudioFn: async () => {
        throw new Error('MUST_NOT_UPLOAD_ON_CACHE_HIT');
      },
    });
    assert.equal(second.cacheHit, true);
    assert.equal(second.estimatedWholesaleUsd, 0);
    assert.equal(second.storageRef, first.storageRef);
  } finally {
    db.prepare('DELETE FROM sfx_cache WHERE cache_key = ?').run(cacheKey);
    if (prevMock === undefined) delete process.env.FAL_AUDIO_MOCK;
    else process.env.FAL_AUDIO_MOCK = prevMock;
  }
});

test('voice_feedback persistence and video_cost_ledger Phase 5 kinds/refunds aggregate accurately', () => {
  initDatabase();
  const userId = `p5-user-${crypto.randomUUID()}`;
  const projectId = `p5-proj-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'hash', 'P5 Tester', 'user', ?, ?)`,
  ).run(userId, `${userId}@example.test`, now, now);

  const l1Id = `l1-${crypto.randomUUID()}`;
  const l2Id = `l2-${crypto.randomUUID()}`;
  try {
    const fb = insertVoiceFeedback({
      userId,
      projectId: null,
      voiceId: 'pv_aria_en',
      voiceProvider: 'eleven_v3',
      language: 'en',
      rating: 'up',
      comment: 'Crisp narration pacing',
    });
    const storedFb = db.prepare('SELECT * FROM voice_feedback WHERE id = ?').get(fb.id) as {
      rating: string;
      voice_provider: string;
      comment: string;
    };
    assert.equal(storedFb.rating, 'up');
    assert.equal(storedFb.voice_provider, 'eleven_v3');
    assert.equal(storedFb.comment, 'Crisp narration pacing');

    recordVideoCostLedgerEntry({
      id: l1Id,
      project_id: projectId,
      user_id: userId,
      tier: 'eleven_v3',
      model: ELEVEN_V3_ENDPOINT_ID,
      kind: 'voice_eleven_v3',
      billed_seconds: 12,
      estimated_wholesale_usd: 0.03,
      credits_charged: 30,
      credits_refunded: 6,
    });
    recordVideoCostLedgerEntry({
      id: l2Id,
      project_id: projectId,
      user_id: userId,
      tier: 'sfx',
      model: ELEVEN_SFX_ENDPOINT_ID,
      kind: 'sfx',
      billed_seconds: 4,
      estimated_wholesale_usd: 0.008,
      credits_charged: 10,
      credits_refunded: 0,
    });

    const summary = getVideoCostLedgerSummary();
    assert.ok((summary.by_kind ?? []).some((k) => k.kind === 'voice_eleven_v3'));
    assert.ok((summary.by_kind ?? []).some((k) => k.kind === 'sfx'));
    assert.ok(summary.total_credits_refunded >= 6);
  } finally {
    db.prepare('DELETE FROM voice_feedback WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM video_cost_ledger WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  }
});

test('concatAndMixFinalMp4 mixes scene SFX at configured dB with sidechain ducking and produces valid H264/AAC MP4', async (t) => {
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    t.skip('ffmpeg not installed in test environment');
    return;
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-p5-sfxmix-'));
  const genDir = path.resolve(process.cwd(), 'data', 'generated');
  await fsp.mkdir(genDir, { recursive: true });
  const sfxFileName = `test_sfx_${crypto.randomUUID()}.wav`;
  const sfxDiskPath = path.join(genDir, sfxFileName);

  try {
    const segPath = path.join(tmpDir, 'seg0.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=720x1280:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      segPath,
    ]);

    const sfxWav = ensureValidWavBuffer(buildMockSpeechWavBuffer(1.5), 24000, 1, 16);
    await fsp.writeFile(sfxDiskPath, sfxWav);

    const res = await concatAndMixFinalMp4({
      jobDir: tmpDir,
      segmentFiles: ['seg0.mp4'],
      totalSec: 2,
      width: 720,
      height: 1280,
      sfxEnabled: true,
      sfxMixDb: -18,
      scenes: [
        {
          idx: 0,
          sfxUrl: `/generated/${sfxFileName}`,
          startSec: 0,
          durationSec: 1.5,
        },
      ],
    });

    assert.equal(res.sfxAdded, 1);
    assert.ok(fs.existsSync(res.finalPath));
    const probed = await probeMediaStreams(res.finalPath);
    assert.ok(probed);
    assert.equal(probed.hasVideo, true);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.videoCodec, 'h264');
  } finally {
    await fsp.rm(sfxDiskPath, { force: true }).catch(() => undefined);
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
