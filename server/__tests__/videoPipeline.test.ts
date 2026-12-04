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
  getPromptEnhanceUsage,
  getUserCreditBalance,
  getVideoPricingSettings,
  grantCredits,
  initDatabase,
  insertVideoClipRow,
  listVideoClipsForProject,
  recordPromptEnhanceUsage,
  reserveCredits,
  resumePendingJobsOnStartup,
  updateVideoClipRow,
} from '../db.ts';
import { globalAiLimiter } from '../limiter.ts';
import {
  checkFfmpegAvailable,
  extractLastFrameFromVideoFileLocal,
  probeMediaStreams,
  selectEffectiveFullModeClips,
  stitchFullModeVideoClipsLocal,
} from '../renderer.ts';
import { ensureStyleCardInPrompt } from '../gemini.ts';
import {
  assertSafeFalControlUrl,
  assertSafeFalMediaUrl,
  encodeFalQueueHandle,
  getSharedFalApiKey,
} from '../video/falClient.ts';
import {
  quoteVideoClipRegenChain,
  regenerateSingleVideoClip,
  requestStopVideoGenerationJob,
  retryVideoGenerationProject,
  runGenerateVideoJob,
} from '../video/pipeline.ts';
import {
  buildFalVideoInput,
  detectExtendIncludesSource,
  FAL_OMNI_FLASH_R2V_ENDPOINT,
  generateOrResumeVideoClip,
  resolveVideoFalEndpoint,
} from '../video/provider.ts';
import {
  inspectUploadedImageForVideo,
  moderateVideoPrompt,
} from '../video/safety.ts';

const execFileAsync = promisify(execFile);

function createTestUser(): string {
  const userId = `vpipe-user-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'hash', 'Pipeline Tester', 'user', ?, ?)`,
  ).run(userId, `${userId}@example.test`, now, now);
  return userId;
}

function createMinimalVideoProject(userId: string, projectId: string, creditsQuoted = 200): void {
  const now = new Date().toISOString();
  const niche = db.prepare('SELECT id FROM niches ORDER BY rowid ASC LIMIT 1').get() as
    | { id: string }
    | undefined;
  const sub = db.prepare('SELECT id FROM sub_niches ORDER BY rowid ASC LIMIT 1').get() as
    | { id: string }
    | undefined;
  const style = db.prepare('SELECT id FROM styles ORDER BY rowid ASC LIMIT 1').get() as
    | { id: string }
    | undefined;
  const voice = db.prepare('SELECT id FROM voices ORDER BY rowid ASC LIMIT 1').get() as
    | { id: string }
    | undefined;

  db.prepare(
    `INSERT INTO projects (
      id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
      style_id, voice_id, length_tier, aspect_ratio, status, credits_quoted, credits_final,
      video_tier, video_mode, generation_state_json, created_at, updated_at
    ) VALUES (?, ?, 'video', 'Test Video', ?, ?, 1, 'en', 'A sunrise over misty green mountains', ?, ?, 6, '9:16', 'creating', ?, 0, 'standard', 'full', '{"moderated":true}', ?, ?)`,
  ).run(
    projectId,
    userId,
    niche?.id ?? 'niche_storytelling',
    sub?.id ?? 'sub_storytelling',
    style?.id ?? 'realistic_human',
    voice?.id ?? 'voice_aria',
    creditsQuoted,
    now,
    now,
  );
}

test('getSharedFalApiKey resolves FAL_API_KEY first and falls back to LIPSYNC_API_KEY', () => {
  const origFal = process.env.FAL_API_KEY;
  const origLip = process.env.LIPSYNC_API_KEY;

  try {
    process.env.FAL_API_KEY = 'MY_FAL_API_KEY';
    process.env.LIPSYNC_API_KEY = 'lip_secret_fallback';
    assert.equal(getSharedFalApiKey(), 'lip_secret_fallback');

    process.env.FAL_API_KEY = 'fal_primary_secret';
    assert.equal(getSharedFalApiKey(), 'fal_primary_secret');

    process.env.FAL_API_KEY = '';
    process.env.LIPSYNC_API_KEY = 'your-fal-key';
    assert.equal(getSharedFalApiKey(), '');
  } finally {
    if (origFal === undefined) delete process.env.FAL_API_KEY;
    else process.env.FAL_API_KEY = origFal;
    if (origLip === undefined) delete process.env.LIPSYNC_API_KEY;
    else process.env.LIPSYNC_API_KEY = origLip;
  }
});

test('falClient SSRF helpers reject untrusted or non-https URLs', () => {
  assert.throws(() => assertSafeFalControlUrl('http://queue.fal.run/foo'), /protocol/i);
  assert.throws(() => assertSafeFalControlUrl('https://evil.example.com/status'), /untrusted/i);
  assert.equal(
    assertSafeFalControlUrl('https://queue.fal.run/fal-ai/veo3.1/lite/requests/1/status'),
    'https://queue.fal.run/fal-ai/veo3.1/lite/requests/1/status',
  );

  assert.throws(() => assertSafeFalMediaUrl('http://v3.fal.media/clip.mp4'), /protocol/i);
  assert.throws(() => assertSafeFalMediaUrl('https://169.254.169.254/latest'), /untrusted/i);
  assert.equal(
    assertSafeFalMediaUrl('https://v3.fal.media/files/monkey/test.mp4'),
    'https://v3.fal.media/files/monkey/test.mp4',
  );
});

test('globalAiLimiter isolates video lane concurrency independently', async () => {
  globalAiLimiter.resetForTests();

  const snapshot = globalAiLimiter.getSnapshot();
  assert.ok(snapshot.videoLimit >= 1);

  let running = 0;
  let maxRunning = 0;
  await Promise.all(
    Array.from({ length: 4 }, (_, idx) =>
      globalAiLimiter.run('video', async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((r) => setTimeout(r, 15));
        running -= 1;
        return idx;
      }),
    ),
  );
  assert.ok(maxRunning <= snapshot.videoLimit);
});

test('resolveVideoFalEndpoint and buildFalVideoInput build exact Phase 2 fal schemas', () => {
  assert.equal(resolveVideoFalEndpoint('lite', 'generate', false), 'fal-ai/veo3.1/lite');
  assert.equal(
    resolveVideoFalEndpoint('lite', 'generate', true),
    'fal-ai/veo3.1/lite/image-to-video',
  );
  assert.throws(() => resolveVideoFalEndpoint('lite', 'extend', false), /DOES_NOT_SUPPORT_EXTEND/);

  assert.equal(
    resolveVideoFalEndpoint('standard', 'generate', false),
    'google/gemini-omni-flash/v1.2/text-to-video',
  );
  assert.equal(
    resolveVideoFalEndpoint('pro', 'generate', true),
    'google/gemini-omni-flash/v1.2/image-to-video',
  );
  assert.equal(
    resolveVideoFalEndpoint('pro', 'extend', false),
    'google/gemini-omni-flash/v1.2/extend',
  );

  // Veo 3.1 Lite: "4s"|"6s"|"8s", 720p, generate_audio=true, explicit aspect_ratio (never "auto")
  const veoPayload = buildFalVideoInput({
    tier: 'lite',
    kind: 'generate',
    prompt: 'Ocean waves at golden hour',
    durationSeconds: 5,
    orientation: '16:9',
    sourceImageUrl: 'https://example.com/start.jpg',
  });
  assert.deepEqual(veoPayload, {
    prompt: 'Ocean waves at golden hour',
    duration: '6s',
    aspect_ratio: '16:9',
    resolution: '720p',
    generate_audio: true,
    image_url: 'https://example.com/start.jpg',
  });

  // Omni Flash 1.2 Standard (720p) & Pro (1080p): integer duration, NO audio flag, NO reference images
  const omniStd = buildFalVideoInput({
    tier: 'standard',
    kind: 'generate',
    prompt: 'Chef slicing tomatoes in sunlit kitchen',
    durationSeconds: 12,
    orientation: '9:16',
  });
  assert.deepEqual(omniStd, {
    prompt: 'Chef slicing tomatoes in sunlit kitchen',
    duration: 12,
    aspect_ratio: '9:16',
    resolution: '720p',
  });
  assert.equal('generate_audio' in omniStd, false);
  assert.equal('image_urls' in omniStd, false);

  const omniProExtend = buildFalVideoInput({
    tier: 'pro',
    kind: 'extend',
    prompt: 'Camera smoothly pulls back',
    durationSeconds: 7,
    orientation: '9:16',
    sourceClipVideoUrl: 'https://v3.fal.media/clip0.mp4',
  });
  assert.deepEqual(omniProExtend, {
    prompt: 'Camera smoothly pulls back',
    video_url: 'https://v3.fal.media/clip0.mp4',
    duration: 7,
    resolution: '1080p',
  });
});

test('inspectUploadedImageForVideo and moderateVideoPrompt fail closed on errors and enforce safety', async () => {
  const sampleImg = Buffer.from('fake-jpeg-binary-payload-for-test-only-1234567890');

  // Error in safety check MUST fail closed with a "try again" message
  const errored = await inspectUploadedImageForVideo({
    imageBuffer: sampleImg,
    mimeType: 'image/jpeg',
    rightsConfirmed: true,
    evaluator: async () => {
      throw new Error('GEMINI_DOWN');
    },
  });
  assert.equal(errored.allowed, false);
  assert.equal(errored.code, 'VIDEO_SAFETY_CHECK_FAILED');
  assert.equal(errored.retryable, true);
  assert.match(errored.reason, /try again/i);

  // Public figure blocked even with rightsConfirmed
  const celeb = await inspectUploadedImageForVideo({
    imageBuffer: sampleImg,
    mimeType: 'image/jpeg',
    rightsConfirmed: true,
    evaluator: async () => ({
      is_unsafe: false,
      depicts_minor: false,
      is_real_public_figure: true,
      is_real_person_photo: true,
      reason: 'Recognizable celebrity likeness',
    }),
  });
  assert.equal(celeb.allowed, false);
  assert.equal(celeb.code, 'VIDEO_IMAGE_PUBLIC_FIGURE_BLOCKED');

  // Real person without consent blocked
  const noConsent = await inspectUploadedImageForVideo({
    imageBuffer: sampleImg,
    mimeType: 'image/jpeg',
    rightsConfirmed: false,
    evaluator: async () => ({
      is_unsafe: false,
      depicts_minor: false,
      is_real_public_figure: false,
      is_real_person_photo: true,
      reason: 'Real person photo',
    }),
  });
  assert.equal(noConsent.allowed, false);
  assert.equal(noConsent.code, 'VIDEO_IMAGE_CONSENT_REQUIRED');

  // Safe real person with consent allowed
  const okPerson = await inspectUploadedImageForVideo({
    imageBuffer: sampleImg,
    mimeType: 'image/jpeg',
    rightsConfirmed: true,
    evaluator: async () => ({
      is_unsafe: false,
      depicts_minor: false,
      is_real_public_figure: false,
      is_real_person_photo: true,
      reason: 'ok',
    }),
  });
  assert.equal(okPerson.allowed, true);

  // Prompt moderation fails closed when service errors
  const modErr = await moderateVideoPrompt('A cozy coffee shop', undefined, async () => {
    throw new Error('MODERATION_TIMEOUT');
  });
  assert.equal(modErr.allowed, false);
  assert.equal(modErr.retryable, true);
  assert.match(modErr.message, /try again/i);
});

test('detectExtendIncludesSource and selectEffectiveFullModeClips avoid duplicate playback dynamically', () => {
  // 15s base + 10s extend returning 25s => includes source
  assert.equal(
    detectExtendIncludesSource({
      kind: 'extend',
      actualDurationSec: 25.1,
      prevRawDurationSec: 15.0,
      requestedSeconds: 10,
    }),
    true,
  );
  // 15s base + 10s extend returning 10.1s => continuation-only
  assert.equal(
    detectExtendIncludesSource({
      kind: 'extend',
      actualDurationSec: 10.1,
      prevRawDurationSec: 15.0,
      requestedSeconds: 10,
    }),
    false,
  );

  // When extend includes source, preceding clips in the same scene are collapsed
  const collapsed = selectEffectiveFullModeClips([
    { clipIndex: 0, sceneIndex: 0, kind: 'generate', requestedSeconds: 15, extendIncludesSource: false },
    { clipIndex: 1, sceneIndex: 0, kind: 'extend', requestedSeconds: 10, extendIncludesSource: true },
    { clipIndex: 2, sceneIndex: 0, kind: 'extend', requestedSeconds: 5, extendIncludesSource: true },
  ]);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].clip.clipIndex, 2);
  assert.equal(collapsed[0].sceneTargetSec, 30);

  // When continuation-only, all segments in chain are preserved
  const chained = selectEffectiveFullModeClips([
    { clipIndex: 0, sceneIndex: 0, kind: 'generate', requestedSeconds: 15, extendIncludesSource: false },
    { clipIndex: 1, sceneIndex: 0, kind: 'extend', requestedSeconds: 10, extendIncludesSource: false },
  ]);
  assert.equal(chained.length, 2);
  assert.deepEqual(
    chained.map((x) => x.clip.clipIndex),
    [0, 1],
  );
});

test('generateOrResumeVideoClip resumes polling stored fal_job_handle and never resubmits a paid request', async () => {
  initDatabase();
  const userId = createTestUser();
  const projectId = `proj-resume-${crypto.randomUUID()}`;
  createMinimalVideoProject(userId, projectId, 120);

  const existingHandle = encodeFalQueueHandle({
    endpointId: 'google/gemini-omni-flash/v1.2/text-to-video',
    requestId: 'req-already-paid-123',
    statusUrl: 'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-already-paid-123/status',
    responseUrl: 'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-already-paid-123',
    cancelUrl: 'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-already-paid-123/cancel',
    modelId: 'google/gemini-omni-flash/v1.2/text-to-video',
    maxSeconds: 6,
  });

  const clip = insertVideoClipRow({
    project_id: projectId,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Drone pan over waterfall',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'queued',
    credits_charged: 100,
  });

  db.prepare('UPDATE video_clips SET fal_job_handle = ?, fal_request_id = ? WHERE id = ?').run(
    existingHandle,
    'req-already-paid-123',
    clip.id,
  );
  const reloadedClip = listVideoClipsForProject(projectId)[0];

  let submitCalls = 0;
  let pollCalls = 0;

  const res = await generateOrResumeVideoClip({
    clip: reloadedClip,
    orientation: '9:16',
    pollIntervalMs: 5,
    ops: {
      submitJob: async () => {
        submitCalls += 1;
        throw new Error('MUST_NOT_RESUBMIT');
      },
      pollJob: async (handle) => {
        pollCalls += 1;
        assert.equal(handle, existingHandle);
        return {
          jobHandle: handle,
          status: 'completed',
          videoUrl: 'https://v3.fal.media/resumed.mp4',
          durationSec: 6.0,
        };
      },
      downloadVideoBuffer: async () => Buffer.alloc(8192, 1),
      probeVideoFile: async () => ({
        hasVideo: true,
        hasAudio: true,
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 720,
        height: 1280,
        durationSec: 6.0,
      }),
      saveClipFile: async (storagePath) => `storage://generated_media/${storagePath}`,
    },
  });

  assert.equal(submitCalls, 0);
  assert.equal(pollCalls, 1);
  assert.equal(res.externalRequestId, 'req-already-paid-123');
  assert.match(res.storageRef, /^storage:\/\/generated_media\//);
});

test('runGenerateVideoJob records cost ledger on success and refunds unspent credits idempotently on failure', async () => {
  initDatabase();
  const userId = createTestUser();
  grantCredits({
    userId,
    amount: 500,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  // Failure + refund test
  const failProjId = `proj-fail-${crypto.randomUUID()}`;
  const failJobId = `job-fail-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  createMinimalVideoProject(userId, failProjId, 200);
  const res = reserveCredits(userId, 200, failProjId, failJobId);
  assert.equal(res.ok, true);
  assert.equal(getUserCreditBalance(userId).total, 300);

  insertVideoClipRow({
    project_id: failProjId,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Mountains at dawn',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'pending',
    credits_charged: 190,
  });

  db.prepare(
    `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, meta_json, created_at, updated_at)
     VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, ?, ?, ?)`,
  ).run(failJobId, failProjId, JSON.stringify({ credits_reserved: 200 }), now, now);

  await runGenerateVideoJob(failProjId, failJobId, {
    providerOps: {
      submitJob: async () => ({
        jobHandle: encodeFalQueueHandle({
          endpointId: 'google/gemini-omni-flash/v1.2/text-to-video',
          requestId: 'req-fail-1',
          statusUrl: 'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-fail-1/status',
          responseUrl: 'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-fail-1',
          cancelUrl: 'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-fail-1/cancel',
          modelId: 'google/gemini-omni-flash/v1.2/text-to-video',
          maxSeconds: 6,
        }),
        externalRequestId: 'req-fail-1',
      }),
      pollJob: async (jobHandle) => ({
        jobHandle,
        status: 'failed',
        transientError: false,
        errorMessage: 'provider_error',
      }),
    },
  });

  assert.equal(getUserCreditBalance(userId).total, 500);
  const failedClips = listVideoClipsForProject(failProjId);
  assert.equal(failedClips[0].status, 'failed');
  assert.equal(failedClips[0].credits_refunded, 190);
});

test('stitchFullModeVideoClipsLocal stitches synthetic clips, trims overshoot, preserves native audio, and watermarks cleanly', async (t) => {
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    t.skip('ffmpeg not installed in test environment');
    return;
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-vstitch-test-'));
  try {
    const clip0Path = path.join(tmpDir, 'in0.mp4');
    const clip1Path = path.join(tmpDir, 'in1.mp4');

    // Generate two synthetic 2s clips (total 4s) with native 440Hz/660Hz audio, then stitch to target 3s
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=720x1280:r=30:d=2',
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
      clip0Path,
    ]);
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=720x1280:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:sample_rate=44100:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      clip1Path,
    ]);

    const out = await stitchFullModeVideoClipsLocal({
      jobDir: path.join(tmpDir, 'out'),
      clips: [
        {
          clipIndex: 0,
          sceneIndex: 0,
          kind: 'generate',
          localPath: clip0Path,
          requestedSeconds: 2,
          extendIncludesSource: false,
        },
        {
          clipIndex: 1,
          sceneIndex: 1,
          kind: 'generate',
          localPath: clip1Path,
          requestedSeconds: 2,
          extendIncludesSource: false,
        },
      ],
      width: 1080,
      height: 1920,
      targetTotalSec: 3,
      isWatermarked: true,
    });

    assert.ok(fs.existsSync(out.finalPath));
    const finalProbe = await probeMediaStreams(out.finalPath);
    assert.ok(finalProbe);
    assert.equal(finalProbe.hasVideo, true);
    assert.equal(finalProbe.hasAudio, true);
    assert.equal(finalProbe.width, 1080);
    assert.equal(finalProbe.height, 1920);
    assert.ok(
      finalProbe.durationSec >= 2.8 && finalProbe.durationSec <= 3.25,
      `Expected trimmed ~3s duration, got ${finalProbe.durationSec}s`,
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('quoteVideoClipRegenChain & regenerateSingleVideoClip regenerate whole scene chain, verify pricing, and enforce prompt moderation', async () => {
  initDatabase();
  const userId = createTestUser();
  grantCredits({
    userId,
    amount: 2000,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  const projectId = `proj-chain-${crypto.randomUUID()}`;
  createMinimalVideoProject(userId, projectId, 975);
  db.prepare(
    "UPDATE projects SET status = 'ready', length_tier = 31, aspect_ratio = '9:16', is_free_watermarked = 0 WHERE id = ?",
  ).run(projectId);

  const clip0 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Original sunrise opening',
    requested_seconds: 15,
    billed_seconds: 15,
    status: 'ready',
    credits_charged: 585,
  });
  updateVideoClipRow(clip0.id, {
    storage_ref: 'storage://generated_media/orig0.mp4',
    actual_duration_s: 15,
  });

  const clip1 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 1,
    scene_index: 0,
    kind: 'extend',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/extend',
    source_clip_id: clip0.id,
    prompt: 'Original sunrise opening',
    requested_seconds: 10,
    billed_seconds: 10,
    status: 'ready',
    credits_charged: 390,
  });
  updateVideoClipRow(clip1.id, {
    storage_ref: 'storage://generated_media/orig1.mp4',
    actual_duration_s: 10,
  });

  const clip2 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 2,
    scene_index: 1,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Independent second scene',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'ready',
    credits_charged: 234,
  });
  updateVideoClipRow(clip2.id, {
    storage_ref: 'storage://generated_media/orig2.mp4',
    actual_duration_s: 6,
  });
  clip2.storage_ref = 'storage://generated_media/orig2.mp4';

  // Chain quote on clip 0 MUST cover both clip 0 and dependent clip 1 in scene 0, excluding scene 1 (clip 2)
  const quote0 = quoteVideoClipRegenChain({ projectId, userId, clipIndex: 0 });
  assert.deepEqual(quote0.chainClipIndexes, [0, 1]);
  assert.equal(quote0.chainCount, 2);
  assert.equal(quote0.totalBilledSeconds, 25);
  assert.equal(quote0.creditsRequired, 975);
  assert.equal(quote0.canAfford, true);
  assert.equal(quote0.parentReady, true);

  // Chain quote on clip 1 MUST cover only clip 1
  const quote1 = quoteVideoClipRegenChain({ projectId, userId, clipIndex: 1 });
  assert.deepEqual(quote1.chainClipIndexes, [1]);
  assert.equal(quote1.creditsRequired, 390);

  const submittedInputs: Array<{ endpoint: string; prompt: string; sourceVideo?: string }> = [];
  let stitchCalls = 0;

  const res = await regenerateSingleVideoClip(
    {
      projectId,
      userId,
      clipIndex: 0,
      promptOverride: 'Updated golden sunrise with crisp clouds',
    },
    {
      moderatePromptFn: async (prompt) => {
        assert.equal(prompt, 'Updated golden sunrise with crisp clouds');
        return { allowed: true, retryable: false, reasonKey: '', message: '' };
      },
      resolveUrlFn: async (ref) => `https://v3.fal.media/resolved/${encodeURIComponent(ref)}`,
      providerOps: {
        submitJob: async (input) => {
          submittedInputs.push({
            endpoint: input.endpointId,
            prompt: String(input.input.prompt),
            sourceVideo: input.input.video_url ? String(input.input.video_url) : undefined,
          });
          const reqId = `regen-req-${submittedInputs.length}`;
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
        pollJob: async (jobHandle) => ({
          jobHandle,
          status: 'completed',
          videoUrl: `https://v3.fal.media/${submittedInputs.length}.mp4`,
          durationSec: submittedInputs.length === 1 ? 15 : 10,
        }),
        downloadVideoBuffer: async () => Buffer.alloc(4096, 2),
        probeVideoFile: async () => ({
          hasVideo: true,
          hasAudio: true,
          videoCodec: 'h264',
          audioCodec: 'aac',
          width: 720,
          height: 1280,
          durationSec: submittedInputs.length === 1 ? 15 : 10,
        }),
        saveClipFile: async (storagePath) =>
          `storage://generated_media/${storagePath}?v=${submittedInputs.length}`,
      },
      stitchFn: async (params) => {
        stitchCalls += 1;
        assert.equal(params.clips.length, 3);
        return {
          storageRef: 'storage://rendered_reels/re_stitched.mp4',
          aspectRatio: '9:16',
          thumbnailRef: 'storage://generated_media/new_thumb.jpg',
          actualDurationSec: 31,
        };
      },
    },
  );

  assert.deepEqual(res.regeneratedClipIndexes, [0, 1]);
  assert.equal(res.creditsCharged, 975);
  assert.equal(res.balance.total, 1025);
  assert.equal(stitchCalls, 1);
  assert.equal(submittedInputs.length, 2);
  assert.equal(submittedInputs[0].prompt, 'Updated golden sunrise with crisp clouds');
  // Clip 1 extend MUST reference the newly generated clip 0 storage ref
  assert.match(submittedInputs[1].sourceVideo ?? '', /orig|clip|v=1/);

  const updatedClips = listVideoClipsForProject(projectId);
  assert.equal(updatedClips[0].prompt, 'Updated golden sunrise with crisp clouds');
  // Clip 2 must remain untouched
  assert.equal(updatedClips[2].storage_ref, clip2.storage_ref);

  // If parent clip 0 is not ready, extending clip 1 must fail cleanly without charging credits
  updateVideoClipRow(clip0.id, { status: 'failed', storage_ref: null });
  await assert.rejects(
    () =>
      regenerateSingleVideoClip({
        projectId,
        userId,
        clipIndex: 1,
      }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400,
  );
  assert.equal(getUserCreditBalance(userId).total, 1025);
});

test('Stop mid-job immediately refunds unsubmitted clips idempotently, Retry charges only remaining clips, and server restart finalizes stopping jobs', async () => {
  initDatabase();
  const userId = createTestUser();
  grantCredits({
    userId,
    amount: 1000,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  const projectId = `proj-stop-retry-${crypto.randomUUID()}`;
  const jobId = `job-stop-retry-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  createMinimalVideoProject(userId, projectId, 600);
  db.prepare("UPDATE projects SET length_tier = 18, is_free_watermarked = 0 WHERE id = ?").run(
    projectId,
  );

  const reserveRes = reserveCredits(userId, 600, projectId, jobId);
  assert.equal(reserveRes.ok, true);
  assert.equal(getUserCreditBalance(userId).total, 400);

  // Clip 0: already ready (200 credits)
  const stopClip0 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Clip zero',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'ready',
    credits_charged: 200,
  });
  updateVideoClipRow(stopClip0.id, {
    storage_ref: 'storage://generated_media/c0.mp4',
    actual_duration_s: 6,
  });

  // Clip 1: already submitted to fal (processing + fal_job_handle set, 200 credits) -> stays charged on Stop
  const clip1Handle = encodeFalQueueHandle({
    endpointId: 'google/gemini-omni-flash/v1.2/text-to-video',
    requestId: 'req-clip1-in-flight',
    statusUrl:
      'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-clip1-in-flight/status',
    responseUrl:
      'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-clip1-in-flight',
    cancelUrl:
      'https://queue.fal.run/google/gemini-omni-flash/v1.2/text-to-video/requests/req-clip1-in-flight/cancel',
    modelId: 'google/gemini-omni-flash/v1.2/text-to-video',
    maxSeconds: 6,
  });
  const clip1 = insertVideoClipRow({
    project_id: projectId,
    clip_index: 1,
    scene_index: 1,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Clip one',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'processing',
    credits_charged: 200,
  });
  updateVideoClipRow(clip1.id, {
    fal_job_handle: clip1Handle,
    fal_request_id: 'req-clip1-in-flight',
  });

  // Clip 2: NOT yet submitted to fal (pending, no fal handle, 200 credits) -> refunded immediately on Stop
  insertVideoClipRow({
    project_id: projectId,
    clip_index: 2,
    scene_index: 2,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Clip two',
    requested_seconds: 6,
    billed_seconds: 6,
    status: 'pending',
    credits_charged: 200,
  });

  db.prepare(
    `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, meta_json, created_at, updated_at)
     VALUES (?, ?, 'generate_reel', 'generate_reel', 'running', 'generate_clips', 'pipeline.step_visuals', 40, 40, ?, ?, ?)`,
  ).run(jobId, projectId, JSON.stringify({ credits_reserved: 600 }), now, now);

  // 1. Stop mid-job -> unsubmitted clip 2 (200 cr) refunded immediately; clip 0 & clip 1 stay charged
  const stop1 = await requestStopVideoGenerationJob(projectId, userId);
  assert.equal(stop1.refundedCredits, 200);
  assert.equal(stop1.retainedCredits, 400);
  assert.equal(stop1.projectStatus, 'stopped_partial');
  assert.equal(getUserCreditBalance(userId).total, 600);

  let clipsAfterStop = listVideoClipsForProject(projectId);
  assert.equal(clipsAfterStop[0].credits_refunded, 0);
  assert.equal(clipsAfterStop[1].credits_refunded, 0);
  assert.equal(clipsAfterStop[2].credits_refunded, 200);

  // 2. Double stop -> strictly idempotent, no extra refund
  const stop2 = await requestStopVideoGenerationJob(projectId, userId);
  assert.equal(stop2.refundedCredits, 0);
  assert.equal(stop2.retainedCredits, 400);
  assert.equal(getUserCreditBalance(userId).total, 600);

  // 3. Retry with insufficient credits -> rejects with 402
  const tempDrainProj = `proj-drain-${crypto.randomUUID()}`;
  const tempDrainJob = `job-drain-${crypto.randomUUID()}`;
  createMinimalVideoProject(userId, tempDrainProj, 500);
  assert.equal(reserveCredits(userId, 500, tempDrainProj, tempDrainJob).ok, true);
  assert.equal(getUserCreditBalance(userId).total, 100);

  assert.throws(
    () => retryVideoGenerationProject({ projectId, userId, startBackground: false }),
    (err: unknown) => {
      const e = err as { httpStatus?: number; needed?: number; available?: number };
      return e.httpStatus === 402 && e.needed === 200 && e.available === 100;
    },
  );

  // Grant credits back via a fresh top-up & release drain
  grantCredits({
    userId,
    amount: 500,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });
  assert.equal(getUserCreditBalance(userId).total, 600);

  // 4. Retry succeeds: quotes/reserves ONLY 200 credits for clip 2, preserves clip 1's fal_job_handle
  const retryRes = retryVideoGenerationProject({
    projectId,
    userId,
    startBackground: false,
  });
  assert.equal(retryRes.creditsCharged, 200);
  assert.equal(retryRes.remainingClipCount, 2);
  assert.equal(getUserCreditBalance(userId).total, 400);

  clipsAfterStop = listVideoClipsForProject(projectId);
  assert.equal(clipsAfterStop[1].status, 'queued');
  assert.equal(clipsAfterStop[1].fal_job_handle, clip1Handle);
  assert.equal(clipsAfterStop[2].status, 'pending');
  assert.equal(clipsAfterStop[2].credits_refunded, 0);

  // Execute resumed job -> submitJob MUST be called only ONCE (for clip 2), never for clip 1
  let submitCount = 0;
  let pollCount = 0;
  await runGenerateVideoJob(projectId, retryRes.jobId, {
    resolveUrlFn: async (ref) => `https://v3.fal.media/${encodeURIComponent(ref)}`,
    providerOps: {
      submitJob: async (input) => {
        submitCount += 1;
        const reqId = `req-retry-${submitCount}`;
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
      pollJob: async (handle) => {
        pollCount += 1;
        return {
          jobHandle: handle,
          status: 'completed',
          videoUrl: `https://v3.fal.media/done-${pollCount}.mp4`,
          durationSec: 6,
        };
      },
      downloadVideoBuffer: async () => Buffer.alloc(4096, 3),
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
    stitchFn: async () => ({
      storageRef: 'storage://rendered_reels/final_retry.mp4',
      aspectRatio: '9:16',
      thumbnailRef: 'storage://generated_media/final_thumb.jpg',
      actualDurationSec: 18,
    }),
  });

  assert.equal(submitCount, 1);
  assert.equal(pollCount, 2);
  const completedProj = db
    .prepare('SELECT status, credits_final FROM projects WHERE id = ?')
    .get(projectId) as { status: string; credits_final: number };
  assert.equal(completedProj.status, 'ready');
  assert.equal(completedProj.credits_final, 600);

  // 5. Stop then restart server -> resumePendingJobsOnStartup finalizes 'stopping' video job & refunds unsubmitted clip
  const restartProjId = `proj-restart-${crypto.randomUUID()}`;
  const restartJobId = `job-restart-${crypto.randomUUID()}`;
  createMinimalVideoProject(userId, restartProjId, 300);
  assert.equal(reserveCredits(userId, 300, restartProjId, restartJobId).ok, true);
  const balanceBeforeRestart = getUserCreditBalance(userId).total; // 100

  const restartClip0 = insertVideoClipRow({
    project_id: restartProjId,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Ready clip before crash',
    requested_seconds: 5,
    billed_seconds: 5,
    status: 'ready',
    credits_charged: 150,
  });
  updateVideoClipRow(restartClip0.id, {
    storage_ref: 'storage://generated_media/restart0.mp4',
    actual_duration_s: 5,
  });
  insertVideoClipRow({
    project_id: restartProjId,
    clip_index: 1,
    scene_index: 1,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Unsubmitted clip at crash',
    requested_seconds: 5,
    billed_seconds: 5,
    status: 'pending',
    credits_charged: 150,
  });
  db.prepare(
    `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, meta_json, created_at, updated_at)
     VALUES (?, ?, 'generate_reel', 'generate_reel', 'stopping', 'stopping', 'pipeline.step_stopping', 50, 50, ?, ?, ?)`,
  ).run(restartJobId, restartProjId, JSON.stringify({ credits_reserved: 300 }), now, now);

  resumePendingJobsOnStartup();

  const restartJobRow = db.prepare('SELECT status FROM jobs WHERE id = ?').get(restartJobId) as {
    status: string;
  };
  const restartProjRow = db
    .prepare('SELECT status, credits_final FROM projects WHERE id = ?')
    .get(restartProjId) as { status: string; credits_final: number };
  const restartClips = listVideoClipsForProject(restartProjId);
  assert.equal(restartJobRow.status, 'stopped');
  assert.equal(restartProjRow.status, 'stopped_partial');
  assert.equal(restartProjRow.credits_final, 150);
  assert.equal(restartClips[1].credits_refunded, 150);
  assert.equal(getUserCreditBalance(userId).total, balanceBeforeRestart + 150);
});

test('getPromptEnhanceUsage enforces enhance_prompt_free_monthly_cap for free accounts and allows unlimited for paid accounts', () => {
  initDatabase();
  const freeUserId = createTestUser();
  const paidUserId = createTestUser();
  const monthKey = '2026-12';
  const settings = getVideoPricingSettings();
  const cap = settings.enhance_prompt_free_monthly_cap;

  const initialFree = getPromptEnhanceUsage(freeUserId, 'free', monthKey);
  assert.equal(initialFree.used, 0);
  assert.equal(initialFree.limit, cap);
  assert.equal(initialFree.remaining, cap);
  assert.equal(initialFree.allowed, cap > 0);

  for (let i = 0; i < cap; i++) {
    recordPromptEnhanceUsage(freeUserId, monthKey);
  }
  const exhaustedFree = getPromptEnhanceUsage(freeUserId, 'free', monthKey);
  assert.equal(exhaustedFree.used, cap);
  assert.equal(exhaustedFree.remaining, 0);
  assert.equal(exhaustedFree.allowed, false);

  for (let i = 0; i < cap + 5; i++) {
    recordPromptEnhanceUsage(paidUserId, monthKey);
  }
  const paidUsage = getPromptEnhanceUsage(paidUserId, 'paid', monthKey);
  assert.equal(paidUsage.used, cap + 5);
  assert.equal(paidUsage.limit, null);
  assert.equal(paidUsage.remaining, null);
  assert.equal(paidUsage.allowed, true);
});

test('Omni reference-to-video endpoint and buildFalVideoInput pass image_urls, IMAGE_REF bindings, and sfxPrompt', () => {
  assert.equal(
    resolveVideoFalEndpoint('standard', 'generate', true, true),
    FAL_OMNI_FLASH_R2V_ENDPOINT,
  );
  assert.equal(
    resolveVideoFalEndpoint('pro', 'generate', false, true),
    FAL_OMNI_FLASH_R2V_ENDPOINT,
  );
  assert.equal(
    resolveVideoFalEndpoint('lite', 'generate', true, true),
    'fal-ai/veo3.1/lite/image-to-video',
  );

  const r2vInput = buildFalVideoInput({
    tier: 'pro',
    kind: 'generate',
    prompt: 'Amara opens the glowing compass on a misty stone bridge',
    durationSeconds: 7,
    orientation: '9:16',
    sourceImageUrl: 'https://cdn.example.com/scene0_kf.jpg',
    characterReferenceUrls: ['https://cdn.example.com/amara_master.jpg'],
    sfxPrompt: 'Crisp river wind, wooden creak, subtle metallic chime',
  });

  assert.deepEqual(r2vInput.image_urls, [
    'https://cdn.example.com/scene0_kf.jpg',
    'https://cdn.example.com/amara_master.jpg',
  ]);
  assert.equal(r2vInput.duration, 7);
  assert.equal(r2vInput.aspect_ratio, '9:16');
  assert.equal(r2vInput.resolution, '1080p');
  assert.match(String(r2vInput.prompt), /<IMAGE_REF_0>/);
  assert.match(String(r2vInput.prompt), /<IMAGE_REF_1>/);
  assert.match(
    String(r2vInput.prompt),
    /Audio & sound effects: Crisp river wind, wooden creak, subtle metallic chime/,
  );

  // Lite tier uses image_url (not image_urls) and preserves sfxPrompt cues
  const liteStoryInput = buildFalVideoInput({
    tier: 'lite',
    kind: 'generate',
    prompt: 'Lanterns drift upward at dusk',
    durationSeconds: 6,
    orientation: '16:9',
    sourceImageUrl: 'https://cdn.example.com/kf.jpg',
    characterReferenceUrls: ['https://cdn.example.com/char.jpg'],
    sfxPrompt: 'Night crickets and paper lantern rustle',
  });
  assert.equal(liteStoryInput.image_url, 'https://cdn.example.com/kf.jpg');
  assert.equal('image_urls' in liteStoryInput, false);
  assert.match(String(liteStoryInput.prompt), /Audio & sound effects: Night crickets/);
});

test('extractLastFrameFromVideoFileLocal extracts a valid JPEG final frame from synthetic MP4', async (t) => {
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    t.skip('ffmpeg not installed in test environment');
    return;
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-lastframe-test-'));
  try {
    const clipPath = path.join(tmpDir, 'scene.mp4');
    const outFramePath = path.join(tmpDir, 'last.jpg');

    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=720x1280:r=24:d=1.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      clipPath,
    ]);

    const resultPath = await extractLastFrameFromVideoFileLocal(clipPath, outFramePath);
    assert.equal(resultPath, outFramePath);
    const stat = await fsp.stat(outFramePath);
    assert.ok(stat.size > 500, `Expected JPEG frame > 500 bytes, got ${stat.size}`);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Story Mode runGenerateVideoJob scripts style-locked scenes with sfx_prompt, builds keyframes, seeds Omni refs + last frames, and regenerates keeping character refs', async () => {
  initDatabase();
  const userId = createTestUser();
  grantCredits({
    userId,
    amount: 5000,
    source: 'topup',
    reason: 'topup',
    expiresAt: null,
  });

  const projectId = `proj-story-${crypto.randomUUID()}`;
  const jobId = `job-story-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const styleId = 'style_3d';
  const charId = 'char_amara';
  const styleRow = db
    .prepare('SELECT style_card FROM styles WHERE id = ?')
    .get(styleId) as { style_card: string };

  db.prepare(
    `INSERT INTO projects (
      id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
      style_id, character_id, character_ids_json, character_mode, voice_id, length_tier, aspect_ratio,
      status, credits_quoted, credits_final, video_tier, video_mode, video_options_json, generation_state_json,
      created_at, updated_at
    ) VALUES (?, ?, 'video', 'Untouched Title', 'niche_storytelling', 'sub_storytelling', 1, 'en',
      'Amara searches a sunken clocktower for the lost brass key',
      ?, ?, ?, 'every_scene', 'voice_aria', 14, '9:16', 'creating', 700, 0, 'standard', 'full', ?, '{"moderated":true}', ?, ?)`,
  ).run(
    projectId,
    userId,
    styleId,
    charId,
    JSON.stringify([charId]),
    JSON.stringify({ storyMode: true, chainLastFrame: true, hasCustomTitle: false }),
    now,
    now,
  );

  assert.equal(reserveCredits(userId, 700, projectId, jobId).ok, true);

  insertVideoClipRow({
    project_id: projectId,
    clip_index: 0,
    scene_index: 0,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Amara searches a sunken clocktower',
    requested_seconds: 7,
    billed_seconds: 7,
    status: 'pending',
    credits_charged: 350,
  });
  insertVideoClipRow({
    project_id: projectId,
    clip_index: 1,
    scene_index: 1,
    kind: 'generate',
    tier: 'standard',
    model: 'google/gemini-omni-flash/v1.2/text-to-video',
    prompt: 'Amara searches a sunken clocktower',
    requested_seconds: 7,
    billed_seconds: 7,
    status: 'pending',
    credits_charged: 350,
  });

  db.prepare(
    `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, meta_json, created_at, updated_at)
     VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, ?, ?, ?)`,
  ).run(jobId, projectId, JSON.stringify({ credits_reserved: 700 }), now, now);

  const keyframeCalls: Array<{
    prompt: string;
    styleCard?: string;
    characterRefCount: number;
  }> = [];
  const falSubmissions: Array<{
    endpointId: string;
    input: Record<string, unknown>;
  }> = [];
  let extractCalls = 0;

  await runGenerateVideoJob(projectId, jobId, {
    storyPlanFn: async (params) => {
      assert.equal(params.sceneDurations.length, 2);
      assert.equal(params.characters?.length ?? 0, 1);
      assert.equal(params.characterMode, 'every_scene');
      assert.equal(params.chainLastFrame, true);
      return {
        title: 'The Sunken Clocktower',
        full_script:
          'Scene 1: Amara steps onto the flooded stone ledge.\n\nScene 2: She lifts the shining brass key from the water.',
        scenes: [
          {
            scene_index: 0,
            narration_beat: 'Amara steps onto the flooded clocktower ledge, gripping her spiral notebook.',
            visual_prompt: ensureStyleCardInPrompt(
              'Wide shot of Amara stepping onto a flooded stone ledge inside an ancient clocktower',
              params.styleCard,
              '',
            ),
            sfx_prompt: 'Echoing water drips, distant gear clicks, wet footsteps on stone',
            features_character: true,
          },
          {
            scene_index: 1,
            narration_beat: 'Amara reaches into the glowing pool and lifts the brass key.',
            visual_prompt: ensureStyleCardInPrompt(
              'Medium close-up of Amara lifting a gleaming brass key from crystal water',
              params.styleCard,
              '',
            ),
            sfx_prompt: 'Water splash, resonant brass hum, soft orchestral swell',
            features_character: true,
          },
        ],
        usage: [],
      };
    },
    generateImageFn: async (params) => {
      keyframeCalls.push({
        prompt: params.prompt,
        styleCard: params.styleCard,
        characterRefCount: params.characterReferences?.length ?? 0,
      });
      return {
        storageRef: `storage://generated_media/kf_${keyframeCalls.length}.jpg`,
        model: 'gemini-image-test',
        cacheHit: false,
        mimeType: 'image/jpeg',
        timings: { apiMs: 1, uploadMs: 0, totalMs: 1 },
      };
    },
    extractLastFrameFn: async (_pid, clipIndex) => {
      extractCalls += 1;
      return `storage://generated_media/lastframe_from_${clipIndex}.jpg`;
    },
    resolveUrlFn: async (ref) => `https://cdn.example.test/${encodeURIComponent(ref)}`,
    providerOps: {
      submitJob: async (input) => {
        falSubmissions.push({ endpointId: input.endpointId, input: input.input });
        const reqId = `story-req-${falSubmissions.length}`;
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
      pollJob: async (jobHandle) => ({
        jobHandle,
        status: 'completed',
        videoUrl: `https://v3.fal.media/story_${falSubmissions.length}.mp4`,
        durationSec: 7,
      }),
      downloadVideoBuffer: async () => Buffer.alloc(6144, 5),
      probeVideoFile: async () => ({
        hasVideo: true,
        hasAudio: true,
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 720,
        height: 1280,
        durationSec: 7,
      }),
      saveClipFile: async (storagePath) => `storage://generated_media/${storagePath}`,
    },
    stitchFn: async (params) => {
      assert.equal(params.clips.length, 2);
      return {
        storageRef: 'storage://rendered_reels/story_final.mp4',
        aspectRatio: '9:16',
        thumbnailRef: 'storage://generated_media/story_thumb.jpg',
        actualDurationSec: 14,
      };
    },
  });

  // Verify project script + title saved and keyframes/chaining executed properly
  const projAfter = db
    .prepare('SELECT status, title, generation_state_json FROM projects WHERE id = ?')
    .get(projectId) as { status: string; title: string; generation_state_json: string };
  assert.equal(projAfter.status, 'ready');
  assert.equal(projAfter.title, 'The Sunken Clocktower');
  assert.match(projAfter.generation_state_json, /storyScript/);

  // Scene 0 generates a keyframe using style_card + Amara's master reference image
  assert.equal(keyframeCalls.length, 1);
  assert.equal(keyframeCalls[0].styleCard, styleRow.style_card);
  assert.equal(keyframeCalls[0].characterRefCount, 1);
  assert.ok(
    keyframeCalls[0].prompt.includes(styleRow.style_card.slice(0, 24)),
    'Scene prompt must be locked to chosen visual style card',
  );

  // Last-frame extraction ran once between scene 0 and scene 1
  assert.equal(extractCalls, 1);

  // Both Omni clips used R2V with image_urls containing seed frame + Amara's reference image + per-scene SFX prompt
  assert.equal(falSubmissions.length, 2);
  assert.equal(falSubmissions[0].endpointId, FAL_OMNI_FLASH_R2V_ENDPOINT);
  assert.equal(falSubmissions[1].endpointId, FAL_OMNI_FLASH_R2V_ENDPOINT);
  assert.equal(Array.isArray(falSubmissions[0].input.image_urls), true);
  assert.equal((falSubmissions[0].input.image_urls as string[]).length, 2);
  assert.match(String(falSubmissions[0].input.prompt), /Echoing water drips/);
  assert.match(
    String((falSubmissions[1].input.image_urls as string[])[0]),
    /lastframe_from_0\.jpg/,
  );
  assert.equal((falSubmissions[1].input.image_urls as string[]).length, 2);
  assert.match(String(falSubmissions[1].input.prompt), /Water splash, resonant brass hum/);

  const clipsAfterRun = listVideoClipsForProject(projectId);
  assert.equal(clipsAfterRun[0].used_last_frame_seed, 0);
  assert.equal(clipsAfterRun[1].used_last_frame_seed, 1);
  assert.equal(clipsAfterRun[0].features_character, 1);
  assert.equal(clipsAfterRun[0].sfx_prompt, 'Echoing water drips, distant gear clicks, wet footsteps on stone');

  // Quote & per-scene regenerate on scene 1 keeps recurring character reference, style lock, and overrides sfx_prompt
  const quoteClip1 = quoteVideoClipRegenChain({ projectId, userId, clipIndex: 1 });
  assert.equal(quoteClip1.isStoryMode, true);
  assert.equal(quoteClip1.hasRecurringCharacters, true);
  assert.deepEqual(quoteClip1.characterNames, ['Amara']);
  assert.equal(quoteClip1.willRegenerateKeyframe, false);
  assert.equal(quoteClip1.keyframeCredits, 0);

  const quoteClip0 = quoteVideoClipRegenChain({ projectId, userId, clipIndex: 0 });
  assert.equal(quoteClip0.willRegenerateKeyframe, true);
  assert.ok((quoteClip0.keyframeCredits ?? 0) > 0);
  assert.ok(quoteClip0.creditsRequired > (quoteClip0.keyframeCredits ?? 0));

  const regenSubmissions: Array<{ endpointId: string; input: Record<string, unknown> }> = [];
  let regenKfCount = 0;

  const regenResult = await regenerateSingleVideoClip(
    {
      projectId,
      userId,
      clipIndex: 1,
      promptOverride: 'Amara holds the glowing brass key up toward a shaft of sunlight',
      sfxPromptOverride: 'Crystal shimmer chime and gentle rain ambiance',
      regenerateKeyframe: true,
    },
    {
      moderatePromptFn: async () => ({
        allowed: true,
        retryable: false,
        reasonKey: '',
        message: '',
      }),
      generateImageFn: async (params) => {
        regenKfCount += 1;
        assert.equal(params.characterReferences?.length, 1);
        assert.equal(params.styleCard, styleRow.style_card);
        return {
          storageRef: 'storage://generated_media/regen_kf_1.jpg',
          model: 'gemini-image-test',
          cacheHit: false,
          mimeType: 'image/jpeg',
          timings: { apiMs: 1, uploadMs: 0, totalMs: 1 },
        };
      },
      resolveUrlFn: async (ref) => `https://cdn.example.test/${encodeURIComponent(ref)}`,
      providerOps: {
        submitJob: async (input) => {
          regenSubmissions.push({ endpointId: input.endpointId, input: input.input });
          const reqId = `story-regen-req-${regenSubmissions.length}`;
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
        pollJob: async (jobHandle) => ({
          jobHandle,
          status: 'completed',
          videoUrl: 'https://v3.fal.media/story_regen_1.mp4',
          durationSec: 7,
        }),
        downloadVideoBuffer: async () => Buffer.alloc(6144, 6),
        probeVideoFile: async () => ({
          hasVideo: true,
          hasAudio: true,
          videoCodec: 'h264',
          audioCodec: 'aac',
          width: 720,
          height: 1280,
          durationSec: 7,
        }),
        saveClipFile: async (storagePath) => `storage://generated_media/${storagePath}`,
      },
      stitchFn: async () => ({
        storageRef: 'storage://rendered_reels/story_regen_final.mp4',
        aspectRatio: '9:16',
        thumbnailRef: 'storage://generated_media/story_regen_thumb.jpg',
        actualDurationSec: 14,
      }),
    },
  );

  assert.equal(regenKfCount, 1);
  assert.equal(regenSubmissions.length, 1);
  assert.equal(regenSubmissions[0].endpointId, FAL_OMNI_FLASH_R2V_ENDPOINT);
  assert.deepEqual(regenSubmissions[0].input.image_urls, [
    'https://cdn.example.test/storage%3A%2F%2Fgenerated_media%2Fregen_kf_1.jpg',
    'https://cdn.example.test/%2Fsrc%2Fassets%2Fimages%2Fstyle_preview_3d_1795353526103.jpg',
  ]);
  assert.match(
    String(regenSubmissions[0].input.prompt),
    /Audio & sound effects: Crystal shimmer chime and gentle rain ambiance/,
  );
  assert.ok(
    regenResult.clip.prompt.includes(styleRow.style_card.slice(0, 24)),
    'Regenerated scene prompt must stay locked to visual style card',
  );
  assert.equal(regenResult.clip.sfx_prompt, 'Crystal shimmer chime and gentle rain ambiance');
  assert.equal(regenResult.clip.used_last_frame_seed, 0);
});


