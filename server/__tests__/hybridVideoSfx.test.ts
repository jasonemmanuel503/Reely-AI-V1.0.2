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
  buildPublicVideoCatalog,
  getAccountTier,
  proposeHybridSceneTypes,
  quoteVideo,
  type VideoQuoteSceneInput,
} from '../../src/shared/videoPricing.ts';
import {
  db,
  getCachedSfxEntry,
  getUserCreditBalance,
  getVideoPricingSettings,
  grantCredits,
  initDatabase,
  insertVideoClipRow,
  insertVideoSceneRow,
  listVideoClipsForProject,
  listVideoScenesForProject,
  reserveCredits,
} from '../db.ts';
import {
  buildMockSpeechWavBuffer,
  buildSfxCacheKey,
  generateFalSoundEffect,
  type FalAudioTransport,
} from '../audio/falAudio.ts';
import { ensureValidWavBuffer } from '../mediaValidate.ts';
import {
  checkFfmpegAvailable,
  probeMediaStreams,
  renderUnifiedVideoProjectLocal,
} from '../renderer.ts';
import { createVideoStoryPlanRecord, updateVideoStoryPlanRecord } from '../video/plans.ts';
import { buildFalVideoInput, resolveVideoModelSfxInstruction } from '../video/provider.ts';
import {
  quoteAnimatedVideoSceneRegen,
  regenerateAnimatedVideoScene,
  regenerateSingleVideoClip,
  requestStopVideoGenerationJob,
  retryVideoGenerationProject,
  runGenerateVideoJob,
  type VideoPipelineOverrides,
} from '../video/pipeline.ts';

const execFileAsync = promisify(execFile);

function createTestUser(paid = true): string {
  initDatabase();
  const userId = `hybrid-u-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'hash', 'Hybrid Tester', 'user', ?, ?)`,
  ).run(userId, `${userId}@example.test`, now, now);
  if (paid) {
    grantCredits({
      userId,
      amount: 5000,
      source: 'topup',
      reason: 'topup',
      expiresAt: null,
      meta: { reason: 'hybrid_test_seed' },
    });
  } else {
    grantCredits({
      userId,
      amount: 120,
      source: 'free',
      reason: 'free_grant',
      expiresAt: null,
      meta: { reason: 'hybrid_free_seed' },
    });
  }
  return userId;
}

function getSettingValue(key: string): string | null {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : null;
}

function setSettingValue(key: string, value: string | null): void {
  if (value === null) {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  } else {
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(key, value);
  }
}

function withSettings(
  overrides: Record<string, string>,
  fn: () => Promise<void> | void,
): Promise<void> {
  initDatabase();
  const prev = new Map<string, string | null>();
  for (const key of Object.keys(overrides)) {
    prev.set(key, getSettingValue(key));
    setSettingValue(key, overrides[key]);
  }
  const restore = () => {
    for (const [k, v] of prev.entries()) {
      setSettingValue(k, v);
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return Promise.resolve();
  } catch (err) {
    restore();
    throw err;
  }
}

/** Minimal valid 1x1 PNG buffer (used cleanly in mock render tests) */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

test('Hybrid vs Full quoteVideo pricing: hybrid < full across 30/60/120s, live scene edits, cleared SFX, and Full baseline unchanged', () => {
  initDatabase();
  const settings = {
    ...getVideoPricingSettings(),
    sfx_enabled: true,
    sfx_apply_to_animated_scenes: false,
    video_animated_fraction: 0.35,
  };

  for (const tier of ['lite', 'standard', 'pro'] as const) {
    for (const durationSeconds of [30, 60, 120]) {
      for (const narration of [false, true]) {
        for (const sfx of [false, true]) {
          const fullQuote = quoteVideo({
            tier,
            mode: 'full',
            durationSeconds,
            storyMode: true,
            includeKeyframes: true,
            narration,
            sfx,
            premiumVoice: false,
            settings,
          });
          const hybridQuote = quoteVideo({
            tier,
            mode: 'hybrid',
            durationSeconds,
            storyMode: true,
            includeKeyframes: true,
            narration,
            sfx,
            premiumVoice: false,
            settings,
          });

          assert.equal(fullQuote.mode, 'full');
          assert.equal(hybridQuote.mode, 'hybrid');
          assert.ok(
            hybridQuote.total_credits < fullQuote.total_credits,
            `Expected hybrid (${hybridQuote.total_credits}) < full (${fullQuote.total_credits}) at tier=${tier}, ${durationSeconds}s, narration=${narration}, sfx=${sfx}`,
          );
          assert.ok((hybridQuote.animated_image_count ?? 0) >= 1);
          assert.ok((hybridQuote.ai_clip_count ?? 0) >= 1);
        }
      }
    }
  }

  // Switching one animated scene -> ai_clip updates total_credits live; clearing sfx_prompt excludes SFX charge
  const sceneEditsAnim: VideoQuoteSceneInput[] = [
    { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Thunder roll' },
    { source_type: 'animated_image', duration_seconds: 5, sfx_prompt: 'Rain on roof' },
    { source_type: 'animated_image', duration_seconds: 5, sfx_prompt: 'Footsteps' },
  ];
  const baseHybrid = quoteVideo({
    tier: 'standard',
    mode: 'hybrid',
    durationSeconds: 15,
    storyMode: true,
    includeKeyframes: true,
    narration: true,
    sfx: true,
    premiumVoice: false,
    scenes: sceneEditsAnim,
    settings,
  });
  const upgradedSceneHybrid = quoteVideo({
    tier: 'standard',
    mode: 'hybrid',
    durationSeconds: 15,
    storyMode: true,
    includeKeyframes: true,
    narration: true,
    sfx: true,
    premiumVoice: false,
    scenes: [
      sceneEditsAnim[0],
      { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Rain on roof' },
      sceneEditsAnim[2],
    ],
    settings,
  });
  assert.ok(
    upgradedSceneHybrid.total_credits > baseHybrid.total_credits,
    'Switching an animated scene to AI video clip must increase live price',
  );

  const clearedSfxHybrid = quoteVideo({
    tier: 'standard',
    mode: 'hybrid',
    durationSeconds: 15,
    storyMode: true,
    includeKeyframes: true,
    narration: true,
    sfx: true,
    premiumVoice: false,
    scenes: [
      sceneEditsAnim[0],
      { source_type: 'animated_image', duration_seconds: 5, sfx_prompt: '' },
      sceneEditsAnim[2],
    ],
    settings,
  });
  assert.ok(
    clearedSfxHybrid.sfx_credits < baseHybrid.sfx_credits,
    'Clearing sfx_prompt on an eligible scene must drop its SFX charge',
  );

  // Explicit SFX eligibility: sfx_apply_to_animated_scenes=false charges SFX only on animated_image scenes;
  // sfx_apply_to_animated_scenes=true adds SFX on ai_clip scenes too (default sfx_seconds_per_scene = 4s).
  assert.equal(baseHybrid.sfx_seconds, 2 * Math.min(5, settings.sfx_seconds_per_scene));
  const fullClipOnlyNoApply = quoteVideo({
    tier: 'standard',
    mode: 'full',
    durationSeconds: 15,
    storyMode: true,
    includeKeyframes: true,
    narration: false,
    sfx: true,
    premiumVoice: false,
    scenes: [
      { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Wind' },
      { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Fire' },
      { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Ocean' },
    ],
    settings: { ...settings, sfx_apply_to_animated_scenes: false },
  });
  assert.equal(fullClipOnlyNoApply.sfx_seconds, 0);
  assert.equal(fullClipOnlyNoApply.sfx_credits, 0);

  const fullClipOnlyWithApply = quoteVideo({
    tier: 'standard',
    mode: 'full',
    durationSeconds: 15,
    storyMode: true,
    includeKeyframes: true,
    narration: false,
    sfx: true,
    premiumVoice: false,
    scenes: [
      { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Wind' },
      { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Fire' },
      { source_type: 'ai_clip', duration_seconds: 5, sfx_prompt: 'Ocean' },
    ],
    settings: { ...settings, sfx_apply_to_animated_scenes: true },
  });
  assert.equal(fullClipOnlyWithApply.sfx_seconds, 3 * Math.min(5, settings.sfx_seconds_per_scene));
  assert.ok(fullClipOnlyWithApply.sfx_credits > 0);

  // Baseline invariance: Full mode without SFX matches explicit baseline formula
  const baselineFullDefault = quoteVideo({
    tier: 'standard',
    mode: 'full',
    durationSeconds: 30,
    storyMode: true,
    includeKeyframes: true,
    narration: true,
    sfx: false,
    premiumVoice: false,
    settings: { ...settings, sfx_enabled: false },
  });
  const explicitFullOff = quoteVideo({
    tier: 'standard',
    mode: 'full',
    durationSeconds: 30,
    storyMode: true,
    includeKeyframes: true,
    narration: true,
    sfx: false,
    premiumVoice: false,
    settings: { ...settings, sfx_enabled: false, sfx_apply_to_animated_scenes: true },
  });
  assert.deepEqual(baselineFullDefault, explicitFullOff);

  // Free-tier gating check via getAccountTier
  const freeUserId = createTestUser(false);
  const paidUserId = createTestUser(true);
  try {
    assert.equal(getAccountTier(getUserCreditBalance(freeUserId)), 'free');
    assert.equal(getAccountTier(getUserCreditBalance(paidUserId)), 'paid');
  } finally {
    db.prepare('DELETE FROM credit_ledger WHERE user_id IN (?, ?)').run(freeUserId, paidUserId);
    db.prepare('DELETE FROM credit_lots WHERE user_id IN (?, ?)').run(freeUserId, paidUserId);
    db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(freeUserId, paidUserId);
  }
});

test('Explicit video-model sfx_prompt rule & proposeHybridSceneTypes prioritization', () => {
  assert.equal(
    resolveVideoModelSfxInstruction({
      sfxEnabled: true,
      wantNativeAudio: true,
      sfxPrompt: 'Heavy thunder crash',
    }),
    undefined,
  );
  assert.equal(
    resolveVideoModelSfxInstruction({
      sfxEnabled: false,
      wantNativeAudio: false,
      sfxPrompt: 'Heavy thunder crash',
    }),
    undefined,
  );
  assert.equal(
    resolveVideoModelSfxInstruction({
      sfxEnabled: false,
      wantNativeAudio: true,
      sfxPrompt: 'Heavy thunder crash',
    }),
    'Heavy thunder crash',
  );

  const payloadWithSfxOff = buildFalVideoInput({
    tier: 'standard',
    kind: 'generate',
    prompt: 'Stormy coast at dusk',
    durationSeconds: 5,
    orientation: '16:9',
    sfxPrompt: 'Crashing ocean surf',
    sfxEnabled: false,
    wantNativeAudio: true,
  });
  assert.match(String(payloadWithSfxOff.prompt), /Crashing ocean surf/);

  const payloadWithPhase5SfxOn = buildFalVideoInput({
    tier: 'standard',
    kind: 'generate',
    prompt: 'Stormy coast at dusk',
    durationSeconds: 5,
    orientation: '16:9',
    sfxPrompt: 'Crashing ocean surf',
    sfxEnabled: true,
    wantNativeAudio: true,
  });
  assert.doesNotMatch(String(payloadWithPhase5SfxOn.prompt), /Crashing ocean surf/);

  // Hybrid beat prioritization: opening (0), turning point (mid), climax (n-2) first
  const twoBeat = proposeHybridSceneTypes(6, 0.35); // round(6 * 0.35) = 2 -> indices 0 and 3
  assert.equal(twoBeat.length, 6);
  assert.equal(twoBeat[0], 'ai_clip'); // opening
  assert.equal(twoBeat[3], 'ai_clip'); // turning point
  assert.ok(twoBeat.includes('animated_image'));

  const threeBeat = proposeHybridSceneTypes(6, 0.5); // round(6 * 0.5) = 3 -> opening (0), turning point (3), climax (4)
  assert.equal(threeBeat[0], 'ai_clip');
  assert.equal(threeBeat[3], 'ai_clip');
  assert.equal(threeBeat[4], 'ai_clip');

  const catalog = buildPublicVideoCatalog({
    settings: {
      ...getVideoPricingSettings(),
      sfx_enabled: true,
      sfx_apply_to_animated_scenes: true,
    },
    accountTier: 'paid',
    freeClipsUsed: 0,
    freeBudgetAvailable: true,
    enhancePromptUsed: 0,
    videoPlansUsed: 0,
  });
  assert.equal(typeof catalog.video_animated_fraction, 'number');
  assert.equal(catalog.sfx_enabled, true);
  assert.equal(catalog.sfx_apply_to_animated_scenes, true);
});

test('Mixed-scene server render (renderUnifiedVideoProjectLocal) outputs H264 + 48kHz stereo AAC with captions & watermark', async (t) => {
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    t.skip('ffmpeg not installed in test environment');
    return;
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-4b2-unified-'));
  try {
    const clipPath = path.join(tmpDir, 'ai_scene0.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=#1E293B:s=720x1280:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:sample_rate=44100:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      clipPath,
    ]);

    const imgPath = path.join(tmpDir, 'anim_scene1.png');
    await fsp.writeFile(imgPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

    const voice0 = path.join(tmpDir, 'voice0.wav');
    const voice1 = path.join(tmpDir, 'voice1.wav');
    const sfx1 = path.join(tmpDir, 'sfx1.wav');
    await fsp.writeFile(voice0, ensureValidWavBuffer(buildMockSpeechWavBuffer(1.6), 24000, 1, 16));
    await fsp.writeFile(voice1, ensureValidWavBuffer(buildMockSpeechWavBuffer(1.5), 24000, 1, 16));
    await fsp.writeFile(sfx1, ensureValidWavBuffer(buildMockSpeechWavBuffer(1.8), 24000, 1, 16));

    const res = await renderUnifiedVideoProjectLocal({
      jobDir: tmpDir,
      width: 720,
      height: 1280,
      aspectRatio: '9:16',
      targetTotalSec: 4,
      narration: true,
      captionsEnabled: true,
      captionPreset: 'bold_pop',
      sfxEnabled: true,
      sfxMixDb: -18,
      isWatermarked: true,
      joinAudioFadeSec: 0.04,
      scenes: [
        {
          sceneIndex: 0,
          sourceType: 'ai_clip',
          targetSeconds: 2,
          clips: [
            {
              clipIndex: 0,
              sceneIndex: 0,
              kind: 'generate',
              localPath: clipPath,
              requestedSeconds: 2,
              extendIncludesSource: false,
            },
          ],
          narrationText: 'First the storm breaks over the ridge.',
          voiceLocalPath: voice0,
          voiceSeconds: 1.6,
          wordTimings: [
            { word: 'First', start_ms: 0, end_ms: 350 },
            { word: 'storm', start_ms: 400, end_ms: 900 },
          ],
          sfxLocalPath: null,
          sfxDurationMs: 0,
        },
        {
          sceneIndex: 1,
          sourceType: 'animated_image',
          targetSeconds: 2,
          imageLocalPath: imgPath,
          motionPreset: 'slow_zoom_in',
          narrationText: 'Then quiet sunlight paints the valley gold.',
          voiceLocalPath: voice1,
          voiceSeconds: 1.5,
          wordTimings: [
            { word: 'Quiet', start_ms: 0, end_ms: 350 },
            { word: 'sunlight', start_ms: 400, end_ms: 950 },
          ],
          sfxLocalPath: sfx1,
          sfxDurationMs: 1800,
        },
      ],
    });

    assert.ok(fs.existsSync(res.finalPath));
    assert.ok(res.thumbnailPath && fs.existsSync(res.thumbnailPath));
    const probe = await probeMediaStreams(res.finalPath);
    assert.ok(probe);
    assert.equal(probe.hasVideo, true);
    assert.equal(probe.hasAudio, true);
    assert.equal(probe.videoCodec, 'h264');
    assert.equal(probe.audioCodec, 'aac');
    assert.equal(probe.width, 720);
    assert.equal(probe.height, 1280);
    assert.ok(
      probe.durationSec >= 3.5 && probe.durationSec <= 4.5,
      `Expected ~4s mixed output, got ${probe.durationSec}s`,
    );

    const { stdout: audioProbeOut } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=sample_rate,channels',
      '-of',
      'json',
      res.finalPath,
    ]);
    const audioParsed = JSON.parse(audioProbeOut) as {
      streams?: Array<{ sample_rate?: string; channels?: number }>;
    };
    assert.equal(Number(audioParsed.streams?.[0]?.sample_rate), 48000);
    assert.equal(Number(audioParsed.streams?.[0]?.channels), 2);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Hybrid Story Plan defaults to mode="hybrid", proposes ai_clip key scenes, and supports live scene toggling', async () => {
  await withSettings({ video_enabled: 'true' }, async () => {
    const userId = createTestUser(true);
    try {
      const created = await createVideoStoryPlanRecord(
        {
          userId,
          userRole: 'user',
          prompt: 'A lone mountaineer crosses a frozen bridge at dawn and finds a hidden lantern.',
          tier: 'lite',
          durationSeconds: 24,
          orientation: '9:16',
          language: 'en',
        },
        {
          moderatePromptFn: async () => ({
            allowed: true,
            retryable: false,
            reasonKey: '',
            message: '',
          }),
          storyPlanFn: async ({ sceneDurations }) => ({
            title: 'Frozen Lantern',
            full_script: sceneDurations.map((_, i) => `Narration beat ${i + 1}.`).join(' '),
            scenes: sceneDurations.map((_, idx) => ({
              scene_index: idx,
              visual_prompt: `Visual beat ${idx + 1}`,
              narration_beat: `Narration beat ${idx + 1}.`,
              sfx_prompt: `Crunch in snow beat ${idx + 1}`,
              features_character: false,
            })),
            usage: [],
          }),
        },
      );

      assert.equal(created.plan.params.mode, 'hybrid');
      const scenes = created.plan.plan.scenes;
      assert.ok(scenes.some((s) => s.source_type === 'ai_clip'));
      assert.ok(scenes.some((s) => s.source_type === 'animated_image'));
      assert.equal(scenes[0].source_type, 'ai_clip');

      // Update: toggle scene 0 -> animated_image with custom 5s duration (valid for animated_image even on lite tier),
      // and clear scene 1 sfx_prompt
      const updated = await updateVideoStoryPlanRecord(
        {
          planId: created.plan.id,
          userId,
          mode: 'hybrid',
          scenes: scenes.map((s, idx) =>
            idx === 0
              ? {
                  ...s,
                  source_type: 'animated_image',
                  duration_seconds: 5,
                  motion_preset: 'pan_right',
                }
              : idx === 1
                ? {
                    ...s,
                    source_type: 'ai_clip',
                    duration_seconds: 6,
                    sfx_prompt: '',
                  }
                : s,
          ),
        },
        {
          moderatePromptFn: async () => ({
            allowed: true,
            retryable: false,
            reasonKey: '',
            message: '',
          }),
        },
      );

      assert.equal(updated.plan.scenes[0].source_type, 'animated_image');
      assert.equal(updated.plan.scenes[0].duration_seconds, 5);
      assert.equal(updated.plan.scenes[0].motion_preset, 'pan_right');
      assert.equal(updated.plan.scenes[1].source_type, 'ai_clip');
      assert.equal(updated.plan.scenes[1].sfx_prompt, '');
    } finally {
      db.prepare('DELETE FROM video_plans WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM credit_ledger WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM credit_lots WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    }
  });
});

test('Hybrid job end-to-end: SFX eligibility (false & true), non-critical SFX refund, regenerate per scene type, and stop/retry', async () => {
  await withSettings(
    {
      sfx_enabled: 'true',
      sfx_apply_to_animated_scenes: 'false',
      sfx_seconds_per_scene: '3',
      sfx_mix_db: '-18',
    },
    async () => {
      const userId = createTestUser(true);
      const projectId = `proj-4b2-${crypto.randomUUID()}`;
      const jobId = `job-4b2-${crypto.randomUUID()}`;
      const now = new Date().toISOString();

      try {
        db.prepare(
          `INSERT INTO projects (
            id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
            style_id, voice_id, length_tier, aspect_ratio, status, credits_quoted, credits_final,
            video_tier, video_mode, sfx_enabled, video_options_json, generation_state_json, created_at, updated_at
          ) VALUES (?, ?, 'video', 'Hybrid Mountain', 'niche_storytelling', 'sub_storytelling', 1, 'en', 'A glowing lantern over icy peaks',
            'realistic_human', 'voice_aria', 10, '9:16', 'creating', 180, 0, 'standard', 'hybrid', 1, ?, '{"moderated":true,"storyPlanned":true}', ?, ?)`,
        ).run(
          projectId,
          userId,
          JSON.stringify({
            storyMode: true,
            narration: true,
            sfx: true,
            nativeAudio: false,
            mode: 'hybrid',
          }),
          now,
          now,
        );

        // Scene 0: ai_clip (5s) — ineligible for Phase 5 SFX when sfx_apply_to_animated_scenes=false
        // Scene 1: animated_image (5s) — eligible for Phase 5 SFX; mock failure to verify non-critical refund!
        insertVideoSceneRow({
          id: `sc0-${projectId}`,
          project_id: projectId,
          scene_index: 0,
          source_type: 'ai_clip',
          prompt: 'Wind sweeping snow off icy ridge',
          narration_text: 'High above the clouds, the wind never sleeps.',
          sfx_prompt: 'Howling alpine gale',
          features_character: 0,
          planned_seconds: 5,
          motion_preset: 'slow_zoom_in',
          credits_charged: 80,
          sfx_credits: 0,
        });
        insertVideoSceneRow({
          id: `sc1-${projectId}`,
          project_id: projectId,
          scene_index: 1,
          source_type: 'animated_image',
          prompt: 'Warm lantern glowing on wooden cabin porch',
          narration_text: 'A single lantern waits in the dark.',
          sfx_prompt: 'Crackling campfire embers',
          features_character: 0,
          planned_seconds: 5,
          motion_preset: 'pan_left',
          credits_charged: 0,
          image_credits: 5,
          sfx_credits: 12,
        });
        insertVideoClipRow({
          id: `cl0-${projectId}`,
          project_id: projectId,
          scene_id: `sc0-${projectId}`,
          clip_index: 0,
          scene_index: 0,
          kind: 'generate',
          tier: 'standard',
          model: 'google/gemini-omni-flash/v1.2/text-to-video',
          prompt: 'Wind sweeping snow off icy ridge',
          scene_narration: 'High above the clouds, the wind never sleeps.',
          sfx_prompt: 'Howling alpine gale',
          features_character: 0,
          requested_seconds: 5,
          billed_seconds: 5,
          credits_charged: 80,
        });

        db.prepare(
          `INSERT INTO jobs (id, project_id, kind, type, status, progress_pct, completed_units, total_units, current_step, message_key, created_at, updated_at)
           VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 0, 0, 3, 'queued', 'pipeline.step_queued', ?, ?)`,
        ).run(jobId, projectId, now, now);

        const reserveRes = reserveCredits(userId, 97, projectId, jobId);
        assert.equal(reserveRes.ok, true);
        const balAfterReserve = getUserCreditBalance(userId).total;

        const sfxAttemptedForSceneIndices: number[] = [];
        let seenVideoInputPrompt = '';
        let stitchUnifiedInput: Array<{ sceneIndex: number; sfxStorageRef?: string | null }> | undefined;

        const baseOverrides: VideoPipelineOverrides = {
          resolveUrlFn: async (ref) => `https://v3.fal.media/files/mock/${encodeURIComponent(ref)}`,
          saveAudioFn: async (storagePath) => `storage://generated_audio/${storagePath}`,
          synthesizeGeminiVoiceFn: async ({ text }) => ({
            wavBuffer: buildMockSpeechWavBuffer(1.8),
            durationMs: 1800,
            characters: text.length,
          }),
          probeAudioDurationMsFn: async () => 1800,
          generateImageFn: async () => ({
            storageRef: `storage://generated_media/mock_kf_${crypto.randomUUID()}.png`,
            cacheHit: false,
            model: 'gemini-mock-image',
            mimeType: 'image/png',
            timings: { apiMs: 1, uploadMs: 1, totalMs: 2 },
          }),
          generateSfxFn: async ({ prompt }) => {
            sfxAttemptedForSceneIndices.push(prompt.includes('Crackling') ? 1 : 0);
            throw new Error('SFX_PROVIDER_TIMEOUT_MOCK');
          },
          providerOps: {
            submitJob: async ({ input }) => {
              seenVideoInputPrompt = String(input.prompt ?? '');
              return {
                jobHandle: `mock-handle-${crypto.randomUUID()}`,
                externalRequestId: `mock-req-${crypto.randomUUID()}`,
              };
            },
            pollJob: async (handle) => ({
              jobHandle: handle,
              status: 'completed',
              videoUrl: 'https://v3.fal.media/files/mock/clip.mp4',
            }),
            cancelJob: async () => {},
            downloadVideoBuffer: async () => Buffer.alloc(8192, 0x41),
            probeVideoFile: async () => ({
              hasVideo: true,
              hasAudio: true,
              videoCodec: 'h264',
              audioCodec: 'aac',
              width: 720,
              height: 1280,
              durationSec: 5,
            }),
            saveClipFile: async (storagePath) => `storage://generated_videos/${storagePath}`,
          },
          stitchFn: async (p) => {
            stitchUnifiedInput = p.unifiedScenes;
            return {
              storageRef: `storage://generated_videos/mock_final_${projectId}.mp4`,
              thumbnailRef: `storage://generated_videos/mock_thumb_${projectId}.jpg`,
              actualDurationSec: 10,
              aspectRatio: p.aspectRatio,
            };
          },
        };

        await runGenerateVideoJob(projectId, jobId, baseOverrides);

        const projAfter = db.prepare('SELECT status, thumbnail_url FROM projects WHERE id = ?').get(projectId) as {
          status: string;
          thumbnail_url: string | null;
        };
        assert.equal(projAfter.status, 'ready');
        assert.ok(projAfter.thumbnail_url, 'Project should receive a thumbnail');

        // Rule check: Phase 5 SFX is on -> sfx_prompt NOT sent to AI video model
        assert.ok(seenVideoInputPrompt.length > 0);
        assert.doesNotMatch(seenVideoInputPrompt, /Howling alpine gale/);
        // Rule check: SFX only ran for animated_image scene 1 (skipped ai_clip scene 0)
        assert.deepEqual(sfxAttemptedForSceneIndices, [1]);

        const scenesAfter = listVideoScenesForProject(projectId);
        const sc1After = scenesAfter.find((s) => s.scene_index === 1)!;
        assert.equal(sc1After.status, 'ready');
        assert.ok(sc1After.image_ref);
        assert.equal(sc1After.sfx_url, null);
        assert.match(sc1After.sfx_error || '', /SFX_PROVIDER_TIMEOUT_MOCK/);
        assert.equal(sc1After.sfx_refunded, 12);

        // Non-critical SFX failure refunded 12 credits to user & recorded ledger refund
        const balAfterFailSfx = getUserCreditBalance(userId).total;
        assert.equal(balAfterFailSfx, balAfterReserve + 12);
        const refundedSfxLedger = db
          .prepare("SELECT * FROM video_cost_ledger WHERE project_id = ? AND kind = 'sfx' AND status = 'refunded'")
          .get(projectId) as { credits_refunded: number } | undefined;
        assert.ok(refundedSfxLedger);
        assert.equal(refundedSfxLedger.credits_refunded, 12);
        assert.ok(Array.isArray(stitchUnifiedInput) && stitchUnifiedInput.length === 2);

        // Animated-image scene regeneration (single scene, leaves AI clip untouched)
        const regenQuote = quoteAnimatedVideoSceneRegen({
          projectId,
          userId,
          sceneIndex: 1,
          sfxPromptOverride: 'Gentle snow footsteps crunching',
        });
        assert.equal(regenQuote.sourceType, 'animated_image');
        assert.ok(regenQuote.creditsRequired >= regenQuote.imageCredits);

        const origClipRef = listVideoClipsForProject(projectId)[0].storage_ref;
        const regenOut = await regenerateAnimatedVideoScene(
          {
            projectId,
            userId,
            sceneIndex: 1,
            promptOverride: 'Warm lantern glowing softly in falling snow',
            sfxPromptOverride: 'Gentle snow footsteps crunching',
            motionPreset: 'slow_zoom_out',
          },
          {
            ...baseOverrides,
            moderatePromptFn: async () => ({
              allowed: true,
              retryable: false,
              reasonKey: '',
              message: '',
            }),
            generateSfxFn: async () => ({
              storageRef: `storage://generated_audio/mock_sfx_${crypto.randomUUID()}.wav`,
              durationMs: 2500,
              cacheHit: false,
              cacheKey: 'mock-cache-regen',
              modelId: 'fal-ai/elevenlabs/sound-effects',
              estimatedWholesaleUsd: 0.005,
            }),
          },
        );
        assert.equal(regenOut.ok, true);
        assert.equal(regenOut.scene.motion_preset, 'slow_zoom_out');
        assert.ok(regenOut.scene.sfx_url);
        assert.equal(listVideoClipsForProject(projectId)[0].storage_ref, origClipRef);

        // AI clip regeneration still works on scene 0 without changing animated scene 1
        const sc1KeyBeforeClipRegen = listVideoScenesForProject(projectId).find(
          (s) => s.scene_index === 1,
        )!.image_ref;
        const clipRegenOut = await regenerateSingleVideoClip(
          {
            projectId,
            userId,
            clipIndex: 0,
            promptOverride: 'Blizzard gusting across jagged ice ridge',
          },
          {
            ...baseOverrides,
            moderatePromptFn: async () => ({
              allowed: true,
              retryable: false,
              reasonKey: '',
              message: '',
            }),
          },
        );
        assert.equal(clipRegenOut.ok, true);
        assert.notEqual(listVideoClipsForProject(projectId)[0].storage_ref, origClipRef);
        assert.equal(
          listVideoScenesForProject(projectId).find((s) => s.scene_index === 1)!.image_ref,
          sc1KeyBeforeClipRegen,
        );

        // Mixed stop/retry + sfx_apply_to_animated_scenes='true' verification:
        setSettingValue('sfx_apply_to_animated_scenes', 'true');
        const job2Id = `job2-${crypto.randomUUID()}`;
        const later = new Date(Date.now() + 2000).toISOString();
        db.prepare(
          "UPDATE projects SET status = 'creating', credits_quoted = 100, credits_final = 80 WHERE id = ?",
        ).run(projectId);
        db.prepare(
          "UPDATE video_scenes SET status = 'pending', image_ref = NULL, image_refunded = 0, sfx_refunded = 0, sfx_url = NULL WHERE project_id = ? AND scene_index = 1",
        ).run(projectId);
        db.prepare(
          `INSERT INTO jobs (id, project_id, kind, type, status, progress_pct, completed_units, total_units, current_step, message_key, created_at, updated_at)
           VALUES (?, ?, 'generate_reel', 'generate_reel', 'running', 50, 1, 2, 'generate_clips', 'pipeline.step_visuals', ?, ?)`,
        ).run(job2Id, projectId, later, later);

        const stopRes = await requestStopVideoGenerationJob(projectId, userId);
        assert.equal(stopRes.projectStatus, 'stopped_partial');
        assert.ok(stopRes.refundedCredits > 0);
        // Repeating stop does not double-refund
        const stopRes2 = await requestStopVideoGenerationJob(projectId, userId);
        assert.equal(stopRes2.refundedCredits, 0);

        const retryOut = retryVideoGenerationProject({
          projectId,
          userId,
          startBackground: false,
        });
        assert.ok(retryOut.jobId);
        assert.ok(retryOut.creditsCharged > 0);

        const sfxPromptsOnRetry: string[] = [];
        await runGenerateVideoJob(projectId, retryOut.jobId, {
          ...baseOverrides,
          generateSfxFn: async ({ prompt }) => {
            sfxPromptsOnRetry.push(prompt);
            return {
              storageRef: `storage://generated_audio/mock_sfx_retry_${crypto.randomUUID()}.wav`,
              durationMs: 2500,
              cacheHit: true,
              cacheKey: 'mock-cache-retry',
              modelId: 'fal-ai/elevenlabs/sound-effects',
              estimatedWholesaleUsd: 0,
            };
          },
        });
        const finalProj = db.prepare('SELECT status FROM projects WHERE id = ?').get(projectId) as {
          status: string;
        };
        assert.equal(finalProj.status, 'ready');
        // Now sfx_apply_to_animated_scenes=true -> both scene 0 (ai_clip) and scene 1 (animated_image) receive SFX
        assert.equal(sfxPromptsOnRetry.length, 2);
        const s0Unified = stitchUnifiedInput?.find((u) => u.sceneIndex === 0);
        const s1Unified = stitchUnifiedInput?.find((u) => u.sceneIndex === 1);
        assert.ok(s0Unified?.sfxStorageRef);
        assert.ok(s1Unified?.sfxStorageRef);
      } finally {
        db.prepare('DELETE FROM video_cost_ledger WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM credit_ledger WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM job_events WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ?)').run(projectId);
        db.prepare('DELETE FROM jobs WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM video_clips WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM video_scenes WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
        db.prepare('DELETE FROM credit_lots WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM users WHERE id = ?').run(userId);
      }
    },
  );
});

test('sfx_cache deduplicates repeated (prompt, duration) with $0 wholesale cost', async () => {
  initDatabase();
  const prompt = `Hybrid cache check sound ${crypto.randomUUID()}`;
  const cacheKey = buildSfxCacheKey(prompt, 3);
  try {
    let calls = 0;
    const mockTransport: FalAudioTransport = {
      async runQueueJson() {
        calls += 1;
        return { audio: { url: 'https://v3.fal.media/files/mock/sfx_cache.wav' } };
      },
      async downloadMedia() {
        return { buffer: buildMockSpeechWavBuffer(3), mime: 'audio/wav' };
      },
    };
    const prevMock = process.env.FAL_AUDIO_MOCK;
    process.env.FAL_AUDIO_MOCK = '0';
    try {
      const a = await generateFalSoundEffect({
        prompt,
        durationSeconds: 3,
        transport: mockTransport,
        saveAudioFn: async (p) => `storage://generated_audio/${p}`,
      });
      const b = await generateFalSoundEffect({
        prompt,
        durationSeconds: 3,
        transport: mockTransport,
        saveAudioFn: async () => {
          throw new Error('SHOULD_USE_SFX_CACHE');
        },
      });
      assert.equal(calls, 1);
      assert.equal(a.cacheHit, false);
      assert.equal(b.cacheHit, true);
      assert.equal(b.estimatedWholesaleUsd, 0);
      assert.ok(getCachedSfxEntry(cacheKey));
    } finally {
      if (prevMock === undefined) delete process.env.FAL_AUDIO_MOCK;
      else process.env.FAL_AUDIO_MOCK = prevMock;
    }
  } finally {
    db.prepare('DELETE FROM sfx_cache WHERE cache_key = ?').run(cacheKey);
  }
});
