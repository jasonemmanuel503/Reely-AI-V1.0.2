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
  getUserCreditBalance,
  getVideoCostLedgerSummary,
  getVideoPlanById,
  grantCredits,
  initDatabase,
  insertVideoClipRow,
  insertVideoPlanRow,
  insertVideoSceneRow,
  listVideoClipsForProject,
  listVideoCostLedger,
  listVideoScenesForProject,
  migrateExistingVideoClipsToScenes,
  reserveCredits,
  updateVideoClipRow,
} from '../db.ts';
import { buildMockSpeechWavBuffer } from '../audio/falAudio.ts';
import {
  buildMultiSceneAssContent,
  checkFfmpegAvailable,
  probeMediaStreams,
  stitchNarratedVideoProjectLocal,
} from '../renderer.ts';
import { encodeFalQueueHandle } from '../video/falClient.ts';
import {
  applyNarrationAudioPromptRule,
  requestStopVideoGenerationJob,
  retryVideoGenerationProject,
  runGenerateVideoJob,
  type VideoPipelineOverrides,
} from '../video/pipeline.ts';
import {
  createVideoStoryPlanRecord,
  hydrateVideoPlanRow,
  updateVideoStoryPlanRecord,
} from '../video/plans.ts';

const execFileAsync = promisify(execFile);

function createTestUser(role: 'user' | 'admin' = 'user'): string {
  const userId = `v4b1-user-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'hash', 'Phase4B1 Tester', ?, ?, ?)`,
  ).run(userId, `${userId}@example.test`, role, now, now);
  return userId;
}

function getAppSettingValue(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

function setAppSettingValue(key: string, value: string | undefined): void {
  if (value === undefined) {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  } else {
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(key, value);
  }
}

test('Story plan create, edit, moderation on edits, 24h expiry, free-tier cap, and paid regeneration ledger work cleanly', async () => {
  initDatabase();
  const prevEnabled = getAppSettingValue('video_enabled');
  const prevFlat = getAppSettingValue('video_plan_credits_flat');
  const prevFreeCap = getAppSettingValue('video_plan_free_monthly_cap');
  setAppSettingValue('video_enabled', 'true');
  setAppSettingValue('video_plan_credits_flat', '5');
  setAppSettingValue('video_plan_free_monthly_cap', '2');

  const freeUserId = createTestUser('user');
  const paidUserId = createTestUser('user');
  grantCredits({
    userId: freeUserId,
    amount: 50,
    source: 'free',
    reason: 'free_grant',
    expiresAt: null,
  });
  grantCredits({
    userId: paidUserId,
    amount: 100,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  let geminiPlanCalls = 0;
  const mockStoryPlanFn = async (params: {
    concept: string;
    sceneDurations: number[];
    styleCard: string;
  }) => {
    geminiPlanCalls += 1;
    return {
      title: `Story ${geminiPlanCalls}: ${params.concept.slice(0, 24)}`,
      full_script: params.sceneDurations
        .map((_, idx) => `Scene ${idx + 1} narration beat.`)
        .join('\n\n'),
      scenes: params.sceneDurations.map((_, idx) => ({
        scene_index: idx,
        narration_beat: `Original narration ${idx + 1}`,
        visual_prompt: `${params.styleCard} Shot ${idx + 1} for ${params.concept}`,
        sfx_prompt: `Ambient wind ${idx + 1}`,
        features_character: false,
      })),
      usage: [],
    };
  };

  try {
    // 1. Moderation blocks unsafe prompt before charging or calling Gemini
    await assert.rejects(
      () =>
        createVideoStoryPlanRecord(
          {
            userId: paidUserId,
            userRole: 'user',
            prompt: 'Blocked unsafe concept',
            tier: 'standard',
            durationSeconds: 12,
            orientation: '9:16',
          },
          {
            moderatePromptFn: async () => ({
              allowed: false,
              retryable: false,
              reasonKey: 'pipeline.errorModeration',
              message: 'Prompt blocked by safety policy.',
            }),
            storyPlanFn: async () => {
              throw new Error('MUST_NOT_CALL_GEMINI_IF_MODERATED');
            },
          },
        ),
      (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400,
    );
    assert.equal(getUserCreditBalance(paidUserId).total, 100);
    assert.equal(geminiPlanCalls, 0);

    // 2. Paid user creates plan -> charged 5 credits, recorded in ledger as kind='plan'; regenerate charges again
    const paidPlan1 = await createVideoStoryPlanRecord(
      {
        userId: paidUserId,
        userRole: 'user',
        prompt: 'A baker opens a sunlit bakery before dawn',
        tier: 'standard',
        durationSeconds: 14,
        orientation: '9:16',
      },
      {
        moderatePromptFn: async () => ({ allowed: true, retryable: false, reasonKey: '', message: '' }),
        storyPlanFn: mockStoryPlanFn,
      },
    );
    assert.equal(paidPlan1.plan.status, 'draft');
    assert.equal(paidPlan1.plan.plan_cost_credits, 5);
    assert.equal(getUserCreditBalance(paidUserId).total, 95);
    const planLedger1 = listVideoCostLedger({ projectId: paidPlan1.plan.id });
    assert.equal(planLedger1.length, 1);
    assert.equal(planLedger1[0].kind, 'plan');
    assert.equal(planLedger1[0].credits_charged, 5);

    const paidPlan2 = await createVideoStoryPlanRecord(
      {
        userId: paidUserId,
        userRole: 'user',
        prompt: 'Regenerated bakery opening concept',
        tier: 'standard',
        durationSeconds: 14,
        orientation: '9:16',
      },
      {
        moderatePromptFn: async () => ({ allowed: true, retryable: false, reasonKey: '', message: '' }),
        storyPlanFn: mockStoryPlanFn,
      },
    );
    assert.equal(paidPlan2.plan.plan_cost_credits, 5);
    assert.equal(getUserCreditBalance(paidUserId).total, 90);

    // 3. PATCH edit: allows prompt, narration, clearing sfx_prompt, reordering, deleting, duration within limits
    const edited = await updateVideoStoryPlanRecord(
      {
        planId: paidPlan1.plan.id,
        userId: paidUserId,
        title: 'Sunlit Morning Bakery',
        scenes: [
          {
            prompt: 'Warm ovens glow as flour settles on wood table',
            narration_text: 'Before sunrise, the ovens glow warm.',
            sfx_prompt: '',
            duration_seconds: 8,
            features_character: false,
          },
          {
            prompt: 'Fresh golden croissants arranged in display trays',
            narration_text: 'Golden croissants line every tray.',
            sfx_prompt: 'Soft crisp crust',
            duration_seconds: 6,
            features_character: false,
          },
        ],
      },
      {
        moderatePromptFn: async () => ({ allowed: true, retryable: false, reasonKey: '', message: '' }),
      },
    );
    assert.equal(edited.plan.title, 'Sunlit Morning Bakery');
    assert.equal(edited.plan.scenes.length, 2);
    assert.equal(edited.plan.scenes[0].sfx_prompt, '');
    assert.equal(edited.params.duration_seconds, 14);

    // Rejects scene duration violating tier bounds (Standard max 15s) & Lite (only 4/6/8)
    await assert.rejects(
      () =>
        updateVideoStoryPlanRecord(
          {
            planId: paidPlan1.plan.id,
            userId: paidUserId,
            scenes: [
              {
                prompt: 'Too long scene duration test',
                narration_text: 'Still speaking.',
                sfx_prompt: '',
                duration_seconds: 22,
              },
            ],
          },
          {
            moderatePromptFn: async () => ({ allowed: true, retryable: false, reasonKey: '', message: '' }),
          },
        ),
      (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400,
    );

    // Moderation runs on every PATCH edit and leaves plan untouched when blocked
    await assert.rejects(
      () =>
        updateVideoStoryPlanRecord(
          {
            planId: paidPlan1.plan.id,
            userId: paidUserId,
            title: 'Disallowed Edited Title',
          },
          {
            moderatePromptFn: async () => ({
              allowed: false,
              retryable: false,
              reasonKey: 'pipeline.errorModeration',
              message: 'Unsafe edit',
            }),
          },
        ),
      (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400,
    );
    assert.equal(hydrateVideoPlanRow(getVideoPlanById(paidPlan1.plan.id)!).plan.title, 'Sunlit Morning Bakery');

    // 4. Expiry after 24h blocks further edits with HTTP 410
    const pastExpiry = new Date(Date.now() - 60_000).toISOString();
    db.prepare('UPDATE video_plans SET expires_at = ? WHERE id = ?').run(pastExpiry, paidPlan2.plan.id);
    await assert.rejects(
      () =>
        updateVideoStoryPlanRecord(
          {
            planId: paidPlan2.plan.id,
            userId: paidUserId,
            title: 'Should Fail Expired',
          },
          {
            moderatePromptFn: async () => ({ allowed: true, retryable: false, reasonKey: '', message: '' }),
          },
        ),
      (err: unknown) => (err as { httpStatus?: number }).httpStatus === 410,
    );
    assert.equal(getVideoPlanById(paidPlan2.plan.id)?.status, 'expired');

    // 5. Free account monthly cap enforcement (cap = 2)
    for (let i = 0; i < 2; i++) {
      const fp = await createVideoStoryPlanRecord(
        {
          userId: freeUserId,
          userRole: 'user',
          prompt: `Free story plan concept number ${i + 1}`,
          tier: 'lite',
          durationSeconds: 4,
          orientation: '9:16',
        },
        {
          moderatePromptFn: async () => ({ allowed: true, retryable: false, reasonKey: '', message: '' }),
          storyPlanFn: mockStoryPlanFn,
        },
      );
      assert.equal(fp.plan.plan_cost_credits, 0);
      assert.equal(fp.freeCapInfo.plansUsed, i + 1);
      assert.equal(fp.freeCapInfo.plansRemaining, 2 - (i + 1));
    }

    await assert.rejects(
      () =>
        createVideoStoryPlanRecord(
          {
            userId: freeUserId,
            userRole: 'user',
            prompt: 'Third free story plan should hit cap',
            tier: 'lite',
            durationSeconds: 4,
            orientation: '9:16',
          },
          {
            moderatePromptFn: async () => ({ allowed: true, retryable: false, reasonKey: '', message: '' }),
            storyPlanFn: mockStoryPlanFn,
          },
        ),
      (err: unknown) =>
        (err as { httpStatus?: number; errorKey?: string }).httpStatus === 402 &&
        (err as { errorKey?: string }).errorKey === 'video.planCapReached',
    );
  } finally {
    setAppSettingValue('video_enabled', prevEnabled);
    setAppSettingValue('video_plan_credits_flat', prevFlat);
    setAppSettingValue('video_plan_free_monthly_cap', prevFreeCap);
  }
});

test('migrateExistingVideoClipsToScenes idempotently backfills video_scenes and scene_id without losing clip data', () => {
  initDatabase();
  const userId = createTestUser();
  const projectId = `proj-migrate-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO projects (
      id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
      style_id, voice_id, length_tier, aspect_ratio, status, credits_quoted, credits_final,
      video_tier, video_mode, generation_state_json, created_at, updated_at
    ) VALUES (?, ?, 'video', 'Legacy Video', 'niche_storytelling', 'sub_storytelling', 1, 'en', 'Legacy ocean sunset',
      'realistic_human', 'v_en_2', 24, '9:16', 'ready', 900, 900, 'standard', 'full', '{"moderated":true}', ?, ?)`,
  ).run(projectId, userId, now, now);

  const c0 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Scene 0 opening waves',
    sfx_prompt: 'Ocean surf',
    scene_narration: 'Waves roll across quiet sand.',
    requested_seconds: 12,
    billed_seconds: 12,
    status: 'ready',
    credits_charged: 450,
  });
  const c1 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 1,
    scene_index: 0,
    kind: 'extend',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/extend',
    source_clip_id: c0.id,
    prompt: 'Scene 0 opening waves',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'ready',
    credits_charged: 225,
  });
  const c2 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 2,
    scene_index: 1,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Scene 1 lighthouse beam',
    sfx_prompt: 'Foghorn chime',
    scene_narration: 'The lighthouse wakes at dusk.',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'ready',
    credits_charged: 225,
  });

  const firstRun = migrateExistingVideoClipsToScenes();
  assert.ok(firstRun.migratedProjects >= 1);
  assert.ok(firstRun.createdScenes >= 2);
  assert.ok(firstRun.linkedClips >= 3);

  const scenes = listVideoScenesForProject(projectId);
  assert.equal(scenes.length, 2);
  assert.equal(scenes[0].source_type, 'ai_clip');
  assert.equal(scenes[0].planned_seconds, 18);
  assert.equal(scenes[0].prompt, 'Scene 0 opening waves');
  assert.equal(scenes[0].narration_text, 'Waves roll across quiet sand.');
  assert.equal(scenes[0].sfx_prompt, 'Ocean surf');
  assert.equal(scenes[0].status, 'ready');
  assert.equal(scenes[1].planned_seconds, 6);

  const clipsAfter = listVideoClipsForProject(projectId);
  assert.equal(clipsAfter.length, 3);
  assert.equal(clipsAfter.find((c) => c.id === c0.id)?.scene_id, scenes[0].id);
  assert.equal(clipsAfter.find((c) => c.id === c1.id)?.scene_id, scenes[0].id);
  assert.equal(clipsAfter.find((c) => c.id === c2.id)?.scene_id, scenes[1].id);

  // Second run is strictly idempotent
  const secondRun = migrateExistingVideoClipsToScenes();
  assert.equal(secondRun.createdScenes, 0);
  assert.equal(listVideoScenesForProject(projectId).length, 2);
});

test('applyNarrationAudioPromptRule appends ambient rule only when narration is enabled', () => {
  const base = 'Warm amber light over ancient stone pillars';
  assert.equal(applyNarrationAudioPromptRule(base, false), base);

  const withNarration = applyNarrationAudioPromptRule(base, true);
  assert.equal(
    withNarration,
    'Warm amber light over ancient stone pillars, ambient sound only, no speech, no dialogue, no music',
  );
  // Idempotent if called twice
  assert.equal(applyNarrationAudioPromptRule(withNarration, true), withNarration);
});

test('Confirmed plan_id skips storyPlanFn, while narration timing fit shortens/extends/records mismatch and Eleven v3 fallback refunds idempotently', async () => {
  initDatabase();
  const userId = createTestUser();
  grantCredits({
    userId,
    amount: 2000,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  const now = new Date().toISOString();
  const planId = `plan-${crypto.randomUUID()}`;
  const projectId = `proj-plan-nar-${crypto.randomUUID()}`;
  const jobId = `job-plan-nar-${crypto.randomUUID()}`;

  insertVideoPlanRow({
    id: planId,
    user_id: userId,
    project_id: projectId,
    status: 'confirmed',
    plan_cost_credits: 5,
    params_json: JSON.stringify({
      prompt: 'Solar lanterns across a desert canyon',
      tier: 'standard',
      duration_seconds: 23,
      orientation: '9:16',
      style_id: 'realistic_human',
      character_ids: [],
      character_mode: 'off',
      chain_last_frame: false,
      language: 'en',
    }),
    plan_json: JSON.stringify({
      title: 'Canyon Lanterns',
      full_script: 'Scene 1.\nScene 2.\nScene 3.',
      scenes: [
        {
          scene_index: 0,
          prompt: 'Edited visual prompt scene 0',
          narration_text: 'Initial overlong narration for scene zero that must be shortened.',
          sfx_prompt: '',
          duration_seconds: 5,
          features_character: false,
        },
        {
          scene_index: 1,
          prompt: 'Edited visual prompt scene 1',
          narration_text: 'Scene one narration still slightly long even after shortening.',
          sfx_prompt: '',
          duration_seconds: 4,
          features_character: false,
        },
        {
          scene_index: 2,
          prompt: 'Edited visual prompt scene 2',
          narration_text: 'Scene two epic narration exceeding even the model maximum clip cap.',
          sfx_prompt: '',
          duration_seconds: 14,
          features_character: false,
        },
      ],
    }),
  });

  // Confirmed plan cannot be edited (409 conflict)
  await assert.rejects(
    () =>
      updateVideoStoryPlanRecord({
        planId,
        userId,
        title: 'Mutated After Confirm',
      }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 409,
  );

  // Use total voice credits = 90 across 3 scenes (30 each) + 900 video credits = 990
  db.prepare(
    `INSERT INTO projects (
      id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
      style_id, voice_id, voice_speed, voice_provider, premium_voice_id, caption_preset, captions_enabled,
      length_tier, aspect_ratio, status, credits_quoted, credits_final, is_free_watermarked,
      video_tier, video_mode, video_options_json, generation_state_json, created_at, updated_at
    ) VALUES (?, ?, 'video', 'Canyon Lanterns', 'niche_storytelling', 'sub_storytelling', 1, 'en',
      'Solar lanterns across a desert canyon', 'realistic_human', 'v_en_2', 1.0, 'eleven_v3', 'pv_aria_en', 'bold_pop', 1,
      23, '9:16', 'creating', 990, 0, 0, 'standard', 'full', ?, ?, ?, ?)`,
  ).run(
    projectId,
    userId,
    JSON.stringify({
      storyMode: true,
      chainLastFrame: false,
      hasCustomTitle: true,
      narration: true,
      planId,
    }),
    JSON.stringify({
      moderated: true,
      storyPlanned: true,
      storyScript: 'Scene 1.\nScene 2.\nScene 3.',
      planId,
    }),
    now,
    now,
  );

  assert.equal(reserveCredits(userId, 990, projectId, jobId).ok, true);

  const scenePlanned = [5, 4, 14];
  const narrations = [
    'Initial overlong narration for scene zero that must be shortened.',
    'Scene one narration still slightly long even after shortening.',
    'Scene two epic narration exceeding even the model maximum clip cap.',
  ];
  for (let i = 0; i < 3; i++) {
    const sc = insertVideoSceneRow({
      project_id: projectId,
      scene_index: i,
      source_type: 'ai_clip',
      prompt: `Edited visual prompt scene ${i}`,
      narration_text: narrations[i],
      sfx_prompt: '',
      planned_seconds: scenePlanned[i],
      voice_provider: 'eleven_v3',
      credits_charged: 30,
      voice_status: 'pending',
      status: 'pending',
    });
    insertVideoClipRow({
      project_id: projectId,
      scene_id: sc.id,
      clip_index: i,
      scene_index: i,
      kind: 'generate',
      tier: 'standard',
      model: 'google/gemini-omni-flash/v1.2/text-to-video',
      prompt: `Edited visual prompt scene ${i}`,
      requested_seconds: scenePlanned[i],
      billed_seconds: scenePlanned[i],
      status: 'pending',
      credits_charged: 300,
    });
  }

  db.prepare(
    `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, meta_json, created_at, updated_at)
     VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, ?, ?, ?)`,
  ).run(jobId, projectId, JSON.stringify({ credits_reserved: 990 }), now, now);

  let storyPlanCalls = 0;
  let elevenCalls = 0;
  let geminiFallbackCalls = 0;
  const submittedPrompts: string[] = [];
  const capturedStitch: Array<Parameters<NonNullable<VideoPipelineOverrides['stitchFn']>>[0]> = [];

  const prevFalAudioMock = process.env.FAL_AUDIO_MOCK;
  process.env.FAL_AUDIO_MOCK = '1';
  try {
    await runGenerateVideoJob(projectId, jobId, {
      storyPlanFn: async () => {
        storyPlanCalls += 1;
        throw new Error('MUST_NOT_RECALL_STORY_PLAN_WHEN_CONFIRMED_PLAN_ID');
      },
      synthesizeElevenV3Fn: async (req) => {
        elevenCalls += 1;
        // Fail Scene 1 on Eleven v3 to verify fallback to Gemini + price-difference refund
        if (req.text.includes('Scene one')) {
          throw new Error('ELEVEN_RATE_LIMIT');
        }
        // Return duration > scene planned length before shortening, shorter after shortening on scene 0
        let durationMs = 4600;
        if (req.text.includes('Initial overlong')) durationMs = 6400;
        if (req.text.includes('SHORTENED_S0')) durationMs = 4500;
        if (req.text.includes('Scene two epic')) durationMs = 18500;
        if (req.text.includes('SHORTENED_S2')) durationMs = 18200;
        return {
          wavBuffer: buildMockSpeechWavBuffer(durationMs / 1000),
          durationMs,
          wordTimings: [
            { word: 'Lanterns', start_ms: 0, end_ms: 400 },
            { word: 'glow', start_ms: 420, end_ms: 900 },
          ],
          charactersBilled: req.text.length,
          estimatedWholesaleUsd: 0.005,
          modelId: 'fal-ai/elevenlabs/tts/eleven-v3',
        };
      },
      synthesizeGeminiVoiceFn: async (req) => {
        geminiFallbackCalls += 1;
        // Fallback audio for Scene 1: longer than 4s (initially 6.1s, after shorten 5.9s -> extends scene from 4s to 6s!)
        const durationMs = req.text.includes('SHORTENED_S1') ? 5900 : 6100;
        return {
          wavBuffer: buildMockSpeechWavBuffer(durationMs / 1000),
          durationMs,
          characters: req.text.length,
        };
      },
      shortenNarrationFn: async ({ text }) => {
        if (text.includes('Initial overlong')) return 'SHORTENED_S0 crisp beat.';
        if (text.includes('Scene one')) return 'SHORTENED_S1 crisp beat.';
        return 'SHORTENED_S2 still too long.';
      },
      probeAudioDurationMsFn: async (buf) => {
        // Parse sample duration from mock wav header (24kHz 16-bit mono = 48000 bytes/sec)
        const dataBytes = Math.max(0, buf.length - 44);
        return Math.round((dataBytes / 48000) * 1000);
      },
      saveAudioFn: async (storagePath) => `storage://generated_media/${storagePath}`,
      generateImageFn: async () => ({
        storageRef: 'storage://generated_media/kf_mock.jpg',
        model: 'gemini-image-mock',
        cacheHit: false,
        mimeType: 'image/jpeg',
        timings: { apiMs: 1, uploadMs: 0, totalMs: 1 },
      }),
      resolveUrlFn: async (ref) => `https://cdn.example.test/${encodeURIComponent(ref)}`,
      providerOps: {
        submitJob: async (input) => {
          submittedPrompts.push(String(input.input.prompt));
          const reqId = `req-p4b1-${submittedPrompts.length}`;
          return {
            jobHandle: encodeFalQueueHandle({
              endpointId: input.endpointId,
              requestId: reqId,
              statusUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}/status`,
              responseUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}`,
              cancelUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}/cancel`,
              modelId: input.endpointId,
              maxSeconds: input.maxSeconds,
            }),
            externalRequestId: reqId,
          };
        },
        pollJob: async (handle) => ({
          jobHandle: handle,
          status: 'completed',
          videoUrl: 'https://v3.fal.media/mock-clip.mp4',
          durationSec: 6,
        }),
        downloadVideoBuffer: async () => Buffer.alloc(4096, 5),
        probeVideoFile: async () => ({
          hasVideo: true,
          hasAudio: true,
          videoCodec: 'h264',
          audioCodec: 'aac',
          width: 720,
          height: 1280,
          durationSec: 6,
        }),
        saveClipFile: async (storagePath) => `storage://generated_media/${storagePath}`,
      },
      stitchFn: async (params) => {
        capturedStitch.push(params);
        return {
          storageRef: 'storage://rendered_reels/final_narrated.mp4',
          aspectRatio: '9:16',
          thumbnailRef: 'storage://generated_media/thumb_narrated.jpg',
          actualDurationSec: params.targetTotalSec,
        };
      },
    });
  } finally {
    if (prevFalAudioMock === undefined) delete process.env.FAL_AUDIO_MOCK;
    else process.env.FAL_AUDIO_MOCK = prevFalAudioMock;
  }

  // Confirmed plan must skip storyPlanFn
  assert.equal(storyPlanCalls, 0);
  assert.ok(elevenCalls >= 2);
  assert.ok(geminiFallbackCalls >= 1);

  // Every submitted prompt with narration=true includes the ambient-sound-only rule
  assert.equal(submittedPrompts.length, 3);
  for (const prompt of submittedPrompts) {
    assert.match(prompt, /ambient sound only, no speech, no dialogue, no music/);
  }

  // Verify scene duration fit & Eleven v3 fallback refund outcomes
  const finalScenes = listVideoScenesForProject(projectId);
  assert.equal(finalScenes.length, 3);

  // Scene 0: shortened -> fit within original 5s, no mismatch, no extension
  assert.equal(finalScenes[0].narration_text, 'SHORTENED_S0 crisp beat.');
  assert.equal(finalScenes[0].planned_seconds, 5);
  assert.equal(finalScenes[0].duration_mismatch, 0);
  assert.equal(finalScenes[0].voice_provider, 'eleven_v3');

  // Scene 1: Eleven v3 failed -> Gemini fallback + partial price refund + extended from 4s -> 6s
  assert.equal(finalScenes[1].voice_provider, 'gemini');
  assert.equal(finalScenes[1].voice_fallback_from, 'pv_aria_en');
  assert.ok(finalScenes[1].credits_refunded > 0, 'Expected price-difference refund on Eleven v3 fallback');
  assert.equal(finalScenes[1].planned_seconds, 6);
  assert.equal(finalScenes[1].duration_mismatch, 0);

  // Scene 2: Exceeded Standard 15s model limit -> extended from 14 -> 15, duration_mismatch = 1
  assert.equal(finalScenes[2].planned_seconds, 15);
  assert.equal(finalScenes[2].duration_mismatch, 1);

  // Credit balance includes the Eleven v3 -> Gemini price-difference refund (and only once!)
  const refundedDiff = finalScenes[1].credits_refunded;
  assert.equal(getUserCreditBalance(userId).total, 2000 - 990 + refundedDiff);

  // Stitch payload received narration flags & per-scene voice refs
  assert.equal(capturedStitch.length, 1);
  assert.equal(capturedStitch[0].narration, true);
  assert.equal(capturedStitch[0].captionsEnabled, true);
  assert.equal(capturedStitch[0].sceneAudioTracks?.length, 3);

  // Ledger recorded voice entries
  const voiceLedger = listVideoCostLedger({ projectId }).filter((e) => e.kind === 'voice');
  assert.equal(voiceLedger.length, 3);
  assert.ok((getVideoCostLedgerSummary().by_kind ?? []).some((k) => k.kind === 'voice'));

  // Generation state reports the remaining mismatch for scene 2
  const projRow = db
    .prepare('SELECT status, credits_final, generation_state_json FROM projects WHERE id = ?')
    .get(projectId) as { status: string; credits_final: number; generation_state_json: string };
  assert.equal(projRow.status, 'ready');
  assert.equal(projRow.credits_final, 990 - refundedDiff);
  const parsedState = JSON.parse(projRow.generation_state_json) as {
    durationMismatches?: Array<{ scene_index: number }>;
  };
  assert.equal(parsedState.durationMismatches?.length, 1);
  assert.equal(parsedState.durationMismatches?.[0].scene_index, 2);
});

test('buildMultiSceneAssContent syncs timestamps vs estimation, and stitchNarratedVideoProjectLocal renders narrated MP4 with ducking and captions', async (t) => {
  const ass = buildMultiSceneAssContent({
    width: 1080,
    height: 1920,
    aspectRatio: '9:16',
    preset: 'bold_pop',
    segments: [
      {
        startSec: 0,
        durationSec: 4,
        narrationText: 'First scene words',
        voiceSeconds: 2.0,
        wordTimings: [
          { word: 'First', start_ms: 0, end_ms: 400 },
          { word: 'scene', start_ms: 450, end_ms: 950 },
          { word: 'words', start_ms: 1000, end_ms: 1500 },
        ],
      },
      {
        startSec: 4,
        durationSec: 5,
        narrationText: 'Second scene estimated timing here',
        voiceSeconds: 3.0,
        wordTimings: null,
      },
    ],
  });

  const dialogueLines = ass.split('\n').filter((line) => line.startsWith('Dialogue:'));
  assert.ok(dialogueLines.length >= 2, 'Expected Dialogue lines from both timed and estimated scenes');
  // Second scene must start at >= 0:00:04.00
  assert.ok(
    dialogueLines.some((line) => /Dialogue:\s*\d+,0:00:04\./.test(line)),
    `Expected a Dialogue line starting at 0:00:04.xx in:\n${dialogueLines.join('\n')}`,
  );

  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    t.skip('ffmpeg not installed in test environment');
    return;
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-vnarr-render-'));
  try {
    const clip0Path = path.join(tmpDir, 'c0.mp4');
    const clip1SilentPath = path.join(tmpDir, 'c1_silent.mp4');
    const voice0Path = path.join(tmpDir, 'v0.wav');
    const voice1Path = path.join(tmpDir, 'v1.wav');

    // Clip 0 with native ambient sine audio; Clip 1 silent (tests missing native audio handling)
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=navy:s=720x1280:r=30:d=2.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=220:sample_rate=44100:duration=2.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      clip0Path,
    ]);
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=maroon:s=720x1280:r=30:d=2.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      clip1SilentPath,
    ]);

    await fsp.writeFile(voice0Path, buildMockSpeechWavBuffer(1.8));
    await fsp.writeFile(voice1Path, buildMockSpeechWavBuffer(1.6));

    const out = await stitchNarratedVideoProjectLocal({
      jobDir: path.join(tmpDir, 'out'),
      clips: [
        {
          clipIndex: 0,
          sceneIndex: 0,
          kind: 'generate',
          localPath: clip0Path,
          requestedSeconds: 2.5,
          extendIncludesSource: false,
        },
        {
          clipIndex: 1,
          sceneIndex: 1,
          kind: 'generate',
          localPath: clip1SilentPath,
          requestedSeconds: 2.5,
          extendIncludesSource: false,
        },
      ],
      sceneAudioTracks: [
        {
          sceneIndex: 0,
          narrationText: 'Warm mist rises over the valley.',
          voiceLocalPath: voice0Path,
          voiceSeconds: 1.8,
          wordTimings: null,
        },
        {
          sceneIndex: 1,
          narrationText: 'Golden light clears the ridge.',
          voiceLocalPath: voice1Path,
          voiceSeconds: 1.6,
          wordTimings: null,
        },
      ],
      width: 720,
      height: 1280,
      aspectRatio: '9:16',
      targetTotalSec: 5,
      captionsEnabled: true,
      captionPreset: 'bold_pop',
      isWatermarked: true,
    });

    assert.ok(fs.existsSync(out.finalPath));
    const probed = await probeMediaStreams(out.finalPath);
    assert.ok(probed);
    assert.equal(probed.hasVideo, true);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.videoCodec, 'h264');
    assert.ok(
      probed.durationSec >= 4.7 && probed.durationSec <= 5.3,
      `Expected ~5s narrated render, got ${probed.durationSec}s`,
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Stop/retry with narration prevents double refunds and charges only unready clips & unready scene voices on retry', async () => {
  initDatabase();
  const userId = createTestUser();
  grantCredits({
    userId,
    amount: 1000,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  const projectId = `proj-narr-stop-${crypto.randomUUID()}`;
  const jobId = `job-narr-stop-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO projects (
      id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
      style_id, voice_id, voice_provider, caption_preset, captions_enabled,
      length_tier, aspect_ratio, status, credits_quoted, credits_final, is_free_watermarked,
      video_tier, video_mode, video_options_json, generation_state_json, created_at, updated_at
    ) VALUES (?, ?, 'video', 'Narrated Stop Test', 'niche_storytelling', 'sub_storytelling', 1, 'en',
      'Forest lantern trail', 'realistic_human', 'v_en_2', 'gemini', 'bold_pop', 1,
      10, '9:16', 'creating', 460, 0, 0, 'standard', 'full', ?, '{"moderated":true,"storyPlanned":true}', ?, ?)`,
  ).run(projectId, userId, JSON.stringify({ storyMode: true, narration: true }), now, now);

  assert.equal(reserveCredits(userId, 460, projectId, jobId).ok, true);
  assert.equal(getUserCreditBalance(userId).total, 540);

  // Scene 0: both clip (200) and voice (30) already ready
  const sc0 = insertVideoSceneRow({
    project_id: projectId,
    scene_index: 0,
    prompt: 'Lantern trail entrance',
    narration_text: 'Scene zero narration ready.',
    planned_seconds: 5,
    voice_audio_ref: 'storage://generated_media/v0.wav',
    voice_seconds: 2.2,
    credits_charged: 30,
    status: 'ready',
    voice_status: 'ready',
  });
  const clip0 = insertVideoClipRow({
    project_id: projectId,
    scene_id: sc0.id,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Lantern trail entrance',
    requested_seconds: 5,
    billed_seconds: 5,
    status: 'ready',
    credits_charged: 200,
  });
  updateVideoClipRow(clip0.id, {
    storage_ref: 'storage://generated_media/c0.mp4',
    actual_duration_s: 5,
  });

  // Scene 1: neither clip (200, pending/unsubmitted) nor voice (30, pending) completed yet
  const sc1 = insertVideoSceneRow({
    project_id: projectId,
    scene_index: 1,
    prompt: 'Stream crossing',
    narration_text: 'Scene one narration still pending.',
    planned_seconds: 5,
    credits_charged: 30,
    status: 'pending',
    voice_status: 'pending',
  });
  insertVideoClipRow({
    project_id: projectId,
    scene_id: sc1.id,
    clip_index: 1,
    scene_index: 1,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Stream crossing',
    requested_seconds: 5,
    billed_seconds: 5,
    status: 'pending',
    credits_charged: 200,
  });

  db.prepare(
    `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, meta_json, created_at, updated_at)
     VALUES (?, ?, 'generate_reel', 'generate_reel', 'running', 'generate_clips', 'pipeline.step_visuals', 45, 45, ?, ?, ?)`,
  ).run(jobId, projectId, JSON.stringify({ credits_reserved: 460 }), now, now);

  // Stop refunds 200 (clip 1) + 30 (scene 1 voice) = 230
  const stop1 = await requestStopVideoGenerationJob(projectId, userId);
  assert.equal(stop1.refundedCredits, 230);
  assert.equal(stop1.retainedCredits, 230);
  assert.equal(getUserCreditBalance(userId).total, 770);

  // Double-stop guard: second stop MUST refund 0
  const stop2 = await requestStopVideoGenerationJob(projectId, userId);
  assert.equal(stop2.refundedCredits, 0);
  assert.equal(stop2.retainedCredits, 230);
  assert.equal(getUserCreditBalance(userId).total, 770);

  // Retry reserves ONLY the 230 refunded credits (200 clip + 30 voice) and finishes remaining work
  const retry = retryVideoGenerationProject({
    projectId,
    userId,
    startBackground: false,
  });
  assert.equal(retry.creditsCharged, 230);
  assert.equal(getUserCreditBalance(userId).total, 540);

  let synthesizedVoices = 0;
  let generatedClips = 0;
  await runGenerateVideoJob(projectId, retry.jobId, {
    synthesizeGeminiVoiceFn: async ({ text }) => {
      synthesizedVoices += 1;
      assert.equal(text, 'Scene one narration still pending.');
      return {
        wavBuffer: buildMockSpeechWavBuffer(2.0),
        durationMs: 2000,
        characters: text.length,
      };
    },
    probeAudioDurationMsFn: async () => 2000,
    saveAudioFn: async (storagePath) => `storage://generated_media/${storagePath}`,
    generateImageFn: async () => ({
      storageRef: 'storage://generated_media/retry_kf1.jpg',
      model: 'gemini-image-mock',
      cacheHit: false,
      mimeType: 'image/jpeg',
      timings: { apiMs: 1, uploadMs: 0, totalMs: 1 },
    }),
    resolveUrlFn: async (ref) => `https://cdn.example.test/${encodeURIComponent(ref)}`,
    providerOps: {
      submitJob: async (input) => {
        generatedClips += 1;
        const reqId = `req-narr-retry-${generatedClips}`;
        return {
          jobHandle: encodeFalQueueHandle({
            endpointId: input.endpointId,
            requestId: reqId,
            statusUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}/status`,
            responseUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}`,
            cancelUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}/cancel`,
            modelId: input.endpointId,
            maxSeconds: input.maxSeconds,
          }),
          externalRequestId: reqId,
        };
      },
      pollJob: async (handle) => ({
        jobHandle: handle,
        status: 'completed',
        videoUrl: 'https://v3.fal.media/retry-c1.mp4',
        durationSec: 5,
      }),
      downloadVideoBuffer: async () => Buffer.alloc(4096, 7),
      probeVideoFile: async () => ({
        hasVideo: true,
        hasAudio: true,
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 720,
        height: 1280,
        durationSec: 5,
      }),
      saveClipFile: async (storagePath) => `storage://generated_media/${storagePath}`,
    },
    stitchFn: async (params) => {
      assert.equal(params.narration, true);
      assert.equal(params.sceneAudioTracks?.length, 2);
      return {
        storageRef: 'storage://rendered_reels/final_narrated_retry.mp4',
        aspectRatio: '9:16',
        thumbnailRef: 'storage://generated_media/final_thumb_retry.jpg',
        actualDurationSec: 10,
      };
    },
  });

  // Only Scene 1 voice and Clip 1 were synthesized/generated (Scene 0 untouched)
  assert.equal(synthesizedVoices, 1);
  assert.equal(generatedClips, 1);
  const doneRow = db
    .prepare('SELECT status, credits_final FROM projects WHERE id = ?')
    .get(projectId) as { status: string; credits_final: number };
  assert.equal(doneRow.status, 'ready');
  assert.equal(doneRow.credits_final, 460);
});

test('Story Mode without plan_id preserves legacy behavior by running storyPlanFn and updating video_scenes', async () => {
  initDatabase();
  const userId = createTestUser();
  grantCredits({
    userId,
    amount: 1000,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  const projectId = `proj-no-planid-${crypto.randomUUID()}`;
  const jobId = `job-no-planid-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO projects (
      id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
      style_id, voice_id, voice_provider, caption_preset, captions_enabled,
      length_tier, aspect_ratio, status, credits_quoted, credits_final, is_free_watermarked,
      video_tier, video_mode, video_options_json, generation_state_json, created_at, updated_at
    ) VALUES (?, ?, 'video', 'No Plan Id Story', 'niche_storytelling', 'sub_storytelling', 1, 'en',
      'Coastal railway morning', 'realistic_human', 'v_en_2', 'gemini', 'bold_pop', 0,
      8, '9:16', 'creating', 400, 0, 0, 'standard', 'full', ?, '{"moderated":true}', ?, ?)`,
  ).run(projectId, userId, JSON.stringify({ storyMode: true, narration: false }), now, now);

  assert.equal(reserveCredits(userId, 400, projectId, jobId).ok, true);

  for (let i = 0; i < 2; i++) {
    const sc = insertVideoSceneRow({
      project_id: projectId,
      scene_index: i,
      prompt: 'Coastal railway morning',
      planned_seconds: 4,
      status: 'pending',
      voice_status: 'ready',
    });
    insertVideoClipRow({
      project_id: projectId,
      scene_id: sc.id,
      clip_index: i,
      scene_index: i,
      kind: 'generate',
      tier: 'standard',
      model: 'google/gemini-omni-flash/v1.2/text-to-video',
      prompt: 'Coastal railway morning',
      requested_seconds: 4,
      billed_seconds: 4,
      status: 'pending',
      credits_charged: 200,
    });
  }

  db.prepare(
    `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, meta_json, created_at, updated_at)
     VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, ?, ?, ?)`,
  ).run(jobId, projectId, JSON.stringify({ credits_reserved: 400 }), now, now);

  let storyPlanCalls = 0;
  const submittedPrompts: string[] = [];

  await runGenerateVideoJob(projectId, jobId, {
    storyPlanFn: async (params) => {
      storyPlanCalls += 1;
      return {
        title: 'Sunrise Express',
        full_script: 'Scene 1: Train leaves port.\n\nScene 2: Cliffs glow gold.',
        scenes: params.sceneDurations.map((_, idx) => ({
          scene_index: idx,
          narration_beat: `Planned beat ${idx + 1}`,
          visual_prompt: `Generated prompt ${idx + 1}`,
          sfx_prompt: `Train whistle ${idx + 1}`,
          features_character: false,
        })),
        usage: [],
      };
    },
    generateImageFn: async () => ({
      storageRef: 'storage://generated_media/no_plan_kf.jpg',
      model: 'gemini-image-mock',
      cacheHit: false,
      mimeType: 'image/jpeg',
      timings: { apiMs: 1, uploadMs: 0, totalMs: 1 },
    }),
    resolveUrlFn: async (ref) => `https://cdn.example.test/${encodeURIComponent(ref)}`,
    providerOps: {
      submitJob: async (input) => {
        submittedPrompts.push(String(input.input.prompt));
        const reqId = `req-no-plan-${submittedPrompts.length}`;
        return {
          jobHandle: encodeFalQueueHandle({
            endpointId: input.endpointId,
            requestId: reqId,
            statusUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}/status`,
            responseUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}`,
            cancelUrl: `https://queue.fal.run/${input.endpointId}/requests/${reqId}/cancel`,
            modelId: input.endpointId,
            maxSeconds: input.maxSeconds,
          }),
          externalRequestId: reqId,
        };
      },
      pollJob: async (handle) => ({
        jobHandle: handle,
        status: 'completed',
        videoUrl: 'https://v3.fal.media/no-plan.mp4',
        durationSec: 4,
      }),
      downloadVideoBuffer: async () => Buffer.alloc(4096, 8),
      probeVideoFile: async () => ({
        hasVideo: true,
        hasAudio: true,
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 720,
        height: 1280,
        durationSec: 4,
      }),
      saveClipFile: async (storagePath) => `storage://generated_media/${storagePath}`,
    },
    stitchFn: async (params) => {
      assert.equal(params.narration, false);
      return {
        storageRef: 'storage://rendered_reels/no_plan_final.mp4',
        aspectRatio: '9:16',
        thumbnailRef: 'storage://generated_media/no_plan_thumb.jpg',
        actualDurationSec: 8,
      };
    },
  });

  assert.equal(storyPlanCalls, 1);
  const scenes = listVideoScenesForProject(projectId);
  assert.equal(scenes.length, 2);
  assert.match(scenes[0].prompt, /Generated prompt 1/);
  assert.equal(scenes[0].narration_text, 'Planned beat 1');
  assert.equal(scenes[1].sfx_prompt, 'Train whistle 2');
  // Without narration=true, ambient prompt suffix must NOT be appended
  for (const p of submittedPrompts) {
    assert.equal(/ambient sound only, no speech/i.test(p), false);
  }
});

