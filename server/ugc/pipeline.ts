import crypto from 'node:crypto';
import type {
  UgcAdRecord,
  UgcAudioConfig,
  UgcFallbackNotice,
  UgcOutputsMap,
  UgcOverlaySpec,
  UgcScriptData,
  UgcShotPlanItem,
  VoiceProvider,
} from '../../src/shared/types.ts';
import { quoteUgcAd } from '../../src/shared/ugcPricing.ts';
import {
  DEFAULT_VIDEO_PRICING_SETTINGS,
  getSfxPricing,
  getVideoTierPricing,
  planBilledSeconds,
  type VideoTier,
} from '../../src/shared/videoPricing.ts';
import {
  defaultElevenV3VoiceProvider,
  ELEVEN_SFX_ENDPOINT_ID,
  ELEVEN_V3_ENDPOINT_ID,
  generateFalSoundEffect,
} from '../audio/falAudio.ts';
import {
  db,
  getPremiumVoiceById,
  getPriceMap,
  getVideoPricingSettings,
  recordVideoCostLedgerEntry,
  refundCreditsToOriginalLots,
  touchJobHeartbeat,
} from '../db.ts';
import {
  createJobAbortError,
  isCallerAbortError,
  synthesizeSceneVoiceWav,
} from '../gemini.ts';
import { updateJobAndEmit } from '../jobEvents.ts';
import { dispatchJobCompletionNotification } from '../notifications.ts';
import { getMusicTrackById, saveGeneratedAudioToStorage, saveGeneratedVideoFromFile } from '../store/supabaseStore.ts';
import { getActiveVoiceById } from '../store/sqliteStore.ts';
import { downloadBufferFromStorage, parseStorageRef, resolveSignedUrl } from '../supabase.ts';
import {
  generateOrResumeVideoClip,
  type VideoProviderOps,
} from '../video/provider.ts';
import { compareToProduct, shouldAutoRetryQa, type QaImageInput } from './qa.ts';
import { getUgcRecipeById } from './recipes/index.ts';
import { assembleUgcAdOutputs, renderAnimatedStillFallbackClip } from './renderer.ts';
import {
  getUgcAdByProjectId,
  getUgcBrandKit,
  listUgcAssets,
  replaceUgcAssetForShot,
  updateUgcAd,
} from './store.ts';

const activeUgcJobs = new Set<string>();
const activeUgcControllers = new Map<string, AbortController>();
const stopRequestedUgcJobs = new Set<string>();

export function releaseActiveUgcJob(jobId: string): void {
  const controller = activeUgcControllers.get(jobId);
  if (controller && !controller.signal.aborted) {
    controller.abort(createJobAbortError());
  }
  activeUgcControllers.delete(jobId);
  activeUgcJobs.delete(jobId);
  stopRequestedUgcJobs.delete(jobId);
}

export function requestStopUgcJob(projectId: string, jobId: string): void {
  stopRequestedUgcJobs.add(jobId);
  const controller = activeUgcControllers.get(jobId);
  if (controller && !controller.signal.aborted) {
    controller.abort(createJobAbortError());
  }
  const now = new Date().toISOString();
  db.prepare("UPDATE jobs SET status = 'stopping', updated_at = ? WHERE id = ? AND status IN ('queued', 'running')").run(
    now,
    jobId,
  );
  const ugc = getUgcAdByProjectId(projectId);
  if (ugc && ugc.stage === 'producing') {
    updateUgcAd(ugc.id, ugc.user_id, { stage: 'stopped', status: 'stopped' });
  }
}

function isUgcStopRequested(projectId: string, jobId: string): boolean {
  if (stopRequestedUgcJobs.has(jobId)) return true;
  if (activeUgcControllers.get(jobId)?.signal.aborted) return true;
  const row = db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId) as
    | { status: string }
    | undefined;
  return Boolean(row && (row.status === 'stopping' || row.status === 'stopped'));
}

export interface UgcPipelineDeps {
  videoProviderOps?: Partial<VideoProviderOps>;
  qaFn?: typeof compareToProduct;
  ttsFn?: typeof synthesizeSceneVoiceWav;
  elevenV3Provider?: typeof defaultElevenV3VoiceProvider;
  sfxFn?: typeof generateFalSoundEffect;
  saveVideoFileFn?: (storagePath: string, filePath: string) => Promise<string>;
  downloadBufferFn?: (ref: string) => Promise<Buffer>;
  resolveUrlFn?: (ref: string) => Promise<string>;
  renderFallbackClipFn?: typeof renderAnimatedStillFallbackClip;
  assembleOutputsFn?: typeof assembleUgcAdOutputs;
  getMusicTrackByIdFn?: typeof getMusicTrackById;
}

async function defaultDownloadRef(ref: string): Promise<Buffer> {
  const parsed = parseStorageRef(ref);
  if (parsed) {
    const buf = await downloadBufferFromStorage(parsed.bucket, parsed.path);
    if (!buf) throw new Error(`UGC_STORAGE_MISSING:${ref}`);
    return buf;
  }
  const res = await fetch(ref, { signal: AbortSignal.timeout(25_000) });
  if (!res.ok) throw new Error(`UGC_ASSET_FETCH_${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function defaultResolveUrl(ref: string): Promise<string> {
  if (ref.startsWith('http://') || ref.startsWith('https://')) return ref;
  return resolveSignedUrl(ref);
}

function makeTempClipRow(params: {
  projectId: string;
  shot: UgcShotPlanItem;
  tier: VideoTier;
  modelName: string;
  falJobHandle: string | null;
  billedSeconds: number;
  prompt: string;
  creditsCharged: number;
}) {
  const now = new Date().toISOString();
  return {
    id: `ugcclip_${params.shot.shot_index}_${crypto.randomUUID().slice(0, 6)}`,
    project_id: params.projectId,
    scene_id: null,
    clip_index: params.shot.shot_index,
    scene_index: params.shot.shot_index,
    kind: 'generate' as const,
    tier: params.tier,
    model: params.modelName,
    prompt: params.prompt,
    sfx_prompt: '',
    scene_narration: params.shot.narration_line,
    features_character: 0,
    used_last_frame_seed: 0,
    source_image_ref: params.shot.keyframe_ref ?? null,
    source_clip_id: null,
    requested_seconds: params.shot.duration_seconds,
    billed_seconds: params.billedSeconds,
    status: params.falJobHandle ? ('queued' as const) : ('pending' as const),
    fal_request_id: null,
    fal_job_handle: params.falJobHandle,
    storage_ref: null,
    actual_duration_s: 0,
    extend_includes_source: 0,
    attempts: 0,
    last_error: null,
    estimated_wholesale_usd: 0,
    credits_charged: params.creditsCharged,
    credits_refunded: 0,
    created_at: now,
    updated_at: now,
  };
}

function settleRemainingOnStopOrFail(params: {
  ugcAd: UgcAdRecord;
  projectId: string;
  jobId: string;
  shots: UgcShotPlanItem[];
  produceQuote: ReturnType<typeof quoteUgcAd>;
  alreadyRefundedCredits: number;
  status: 'stopped' | 'failed';
  errorMessage?: string;
}): void {
  const now = new Date().toISOString();
  const perShotVideoCredits = Math.max(
    1,
    Math.round(params.produceQuote.video_credits / Math.max(1, params.shots.length)),
  );
  // Sum reserved credits for shots that were never submitted/completed
  let refundableCredits = 0;
  const updatedShots = params.shots.map((s) => {
    if (s.status === 'ready' || s.status === 'fallback') return s;
    const charged = s.credits_charged ?? perShotVideoCredits;
    const alreadyRefunded = s.credits_refunded ?? 0;
    const owed = Math.max(0, charged - alreadyRefunded);
    if (owed > 0) {
      refundableCredits += owed;
    }
    return {
      ...s,
      status: params.status === 'stopped' ? ('stopped' as const) : ('failed' as const),
      credits_refunded: alreadyRefunded + owed,
    };
  });

  // Also refund unused voice/sfx/render reserve since final render did not complete
  refundableCredits +=
    params.produceQuote.voice_credits +
    params.produceQuote.sfx_credits +
    params.produceQuote.render_credits;

  if (refundableCredits > 0) {
    refundCreditsToOriginalLots({
      userId: params.ugcAd.user_id,
      amount: refundableCredits,
      projectId: params.projectId,
      jobId: params.jobId,
      meta: {
        reason: params.status === 'stopped' ? 'ugc_user_stopped' : 'ugc_job_failed',
        ugc_id: params.ugcAd.id,
      },
    });
  }

  const retained = Math.max(
    0,
    params.produceQuote.produce_credits - params.alreadyRefundedCredits - refundableCredits,
  );

  updateUgcAd(params.ugcAd.id, params.ugcAd.user_id, {
    shots: updatedShots,
    stage: params.status === 'stopped' ? 'stopped' : 'failed',
    status: params.status,
  });

  db.prepare(
    'UPDATE projects SET status = ?, credits_final = ?, updated_at = ? WHERE id = ?',
  ).run(params.status === 'stopped' ? 'stopped_partial' : 'failed', retained, now, params.projectId);

  updateJobAndEmit({
    jobId: params.jobId,
    projectId: params.projectId,
    type: 'generate_reel',
    step: params.status,
    messageKey: params.status === 'stopped' ? 'pipeline.step_stopped' : 'pipeline.errorGeneral',
    eventStatus: params.status,
    progressPct: 100,
    errorKey: params.status === 'failed' ? 'pipeline.errorGeneral' : null,
  });
}

export async function runGenerateUgcJob(
  projectId: string,
  jobId: string,
  deps?: UgcPipelineDeps,
): Promise<void> {
  if (activeUgcJobs.has(jobId)) return;

  const ugcAdInitial = getUgcAdByProjectId(projectId);
  if (!ugcAdInitial || !ugcAdInitial.product_sheet) {
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'failed',
      messageKey: 'pipeline.errorGeneral',
      eventStatus: 'failed',
      progressPct: 0,
      errorKey: 'pipeline.errorGeneral',
    });
    return;
  }

  const controller = new AbortController();
  activeUgcJobs.add(jobId);
  activeUgcControllers.set(jobId, controller);

  const downloadRef = deps?.downloadBufferFn ?? defaultDownloadRef;
  const resolveUrl = deps?.resolveUrlFn ?? defaultResolveUrl;
  const qaFn = deps?.qaFn ?? compareToProduct;
  const renderFallback = deps?.renderFallbackClipFn ?? renderAnimatedStillFallbackClip;
  const assembleOutputs = deps?.assembleOutputsFn ?? assembleUgcAdOutputs;
  const settings = getVideoPricingSettings();
  const prices = getPriceMap();

  let ugcAd = ugcAdInitial;
  const recipe = getUgcRecipeById(ugcAd.recipe_id);
  const tier: VideoTier = ugcAd.tier ?? 'standard';
  const tierPricing = getVideoTierPricing(tier, settings);
  const audioConfig: UgcAudioConfig = ugcAd.audio_config ?? {
    voice_id: 'en_warm_f',
    voice_provider: 'gemini',
    premium_voice_id: null,
    voice_speed: 1,
    music_track_id: ugcAd.music_track_id ?? null,
    sfx_enabled: false,
  };
  const scriptData = (ugcAd.script ?? {
    title: ugcAd.brief?.product_name || 'Product Showcase',
    full_voiceover: '',
    duration_seconds: ugcAd.duration_seconds,
  }) as unknown as UgcScriptData;

  let workingShots = ([...(ugcAd.shots ?? [])] as UgcShotPlanItem[]).sort(
    (a, b) => a.shot_index - b.shot_index,
  );
  const produceQuote = quoteUgcAd({
    tier,
    durationSeconds: ugcAd.duration_seconds,
    shotDurations: workingShots.map((s) => s.duration_seconds),
    voiceProvider: audioConfig.voice_provider,
    narrationCharacters: (scriptData.full_voiceover || '').length || undefined,
    sfxEnabled: audioConfig.sfx_enabled,
    includePlanFee: false,
    includeKeyframes: false,
    settings,
    prices,
  });

  let fallbackNotices: UgcFallbackNotice[] = [...(ugcAd.fallback_notices ?? [])];
  let totalRefundedDuringRun = 0;

  try {
    const nowStart = new Date().toISOString();
    updateUgcAd(ugcAd.id, ugcAd.user_id, { stage: 'producing', status: 'producing' });
    db.prepare("UPDATE projects SET status = 'generating', updated_at = ? WHERE id = ?").run(
      nowStart,
      projectId,
    );
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'clips',
      messageKey: 'pipeline.step_clips',
      eventStatus: 'running',
      progressPct: 5,
      totalUnits: workingShots.length + 2,
      completedUnits: 0,
    });

    // Download reference product photos once for video QA
    const allAssets = listUgcAssets(ugcAd.id, ugcAd.user_id);
    const productPhotos = allAssets.filter((a) => a.kind === 'product_photo');
    const qaRefs: QaImageInput[] = [];
    for (const p of productPhotos.slice(0, 3)) {
      try {
        const buf = await downloadRef(p.storage_ref);
        qaRefs.push({
          buffer: buf,
          mimeType: p.storage_ref.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
        });
      } catch {
        // Best-effort download
      }
    }

    const perShotVideoCredits = Math.max(
      1,
      Math.round(produceQuote.video_credits / Math.max(1, workingShots.length)),
    );
    const clipBuffers: Array<{ shot: UgcShotPlanItem; clipBuffer: Buffer }> = [];

    // ------------------------------------------------------------------
    // 1. Per-shot I2V clip generation / resume + QA + Decision 2 Fallback
    // ------------------------------------------------------------------
    for (let i = 0; i < workingShots.length; i++) {
      if (isUgcStopRequested(projectId, jobId)) {
        throw createJobAbortError();
      }
      touchJobHeartbeat(jobId);

      const shot = workingShots[i];
      const existingClipAsset = listUgcAssets(ugcAd.id, ugcAd.user_id).find(
        (a) => a.kind === 'clip' && a.shot_index === shot.shot_index,
      );

      // Resume: skip shots already ready or fallback
      if (
        (shot.status === 'ready' || shot.status === 'fallback') &&
        existingClipAsset?.storage_ref
      ) {
        const buf = await downloadRef(existingClipAsset.storage_ref);
        clipBuffers.push({ shot, clipBuffer: buf });
        continue;
      }

      const keyframeRef =
        shot.keyframe_ref ||
        allAssets.find((a) => a.kind === 'keyframe' && a.shot_index === shot.shot_index)
          ?.storage_ref;
      if (!keyframeRef) {
        throw new Error(`UGC_SHOT_MISSING_KEYFRAME:${shot.shot_index}`);
      }

      const keyframeBuffer = await downloadRef(keyframeRef);
      const sourceImageUrl = await resolveUrl(keyframeRef);
      const shotPlan = planBilledSeconds(tier, shot.duration_seconds);
      const shotCharged = shot.credits_charged ?? perShotVideoCredits;
      let existingHandle = existingClipAsset?.fal_job_handle ?? null;

      let readyClipBuffer: Buffer | null = null;
      let readyStorageRef: string | null = null;
      let readyQa: Awaited<ReturnType<typeof compareToProduct>> | null = null;
      let providerErrored = false;
      let qaFixHint = '';
      const maxRetries = Math.max(0, settings.ugc_max_auto_retries);

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (isUgcStopRequested(projectId, jobId)) {
          throw createJobAbortError();
        }
        const promptParts = [
          shot.visual_prompt.trim(),
          `Camera movement: ${shot.camera_move.replace(/_/g, ' ')}.`,
          ...(recipe?.positive_fragments ?? []),
          ...(qaFixHint ? [`Correction: ${qaFixHint}`] : []),
        ];
        const tempClip = makeTempClipRow({
          projectId,
          shot,
          tier,
          modelName: tierPricing.spec.modelName,
          falJobHandle: attempt === 0 ? existingHandle : null,
          billedSeconds: shotPlan.totalBilledSeconds,
          prompt: promptParts.join(' '),
          creditsCharged: shotCharged,
        });

        try {
          const execRes = await generateOrResumeVideoClip({
            clip: tempClip,
            orientation: '9:16',
            sourceImageUrl,
            sfxEnabled: false,
            wantNativeAudio: false, // Decision 3: UGC clips are always silent
            abortSignal: controller.signal,
            ops: deps?.videoProviderOps,
            onQueued: ({ jobHandle }) => {
              existingHandle = jobHandle;
              replaceUgcAssetForShot({
                ugc_id: ugcAd.id,
                user_id: ugcAd.user_id,
                kind: 'clip',
                shot_index: shot.shot_index,
                storage_ref: keyframeRef,
                attempts: attempt + 1,
                credits_charged: shotCharged,
                fal_job_handle: jobHandle,
                model_used: tierPricing.spec.modelName,
                fallback_used: false,
              });
            },
          });

          const downloadedClip = await downloadRef(execRes.storageRef);
          const qaResult =
            qaRefs.length > 0
              ? await qaFn({
                  referenceImages: qaRefs,
                  candidate: { kind: 'video', buffer: downloadedClip },
                  productSheet: ugcAd.product_sheet!,
                  abortSignal: controller.signal,
                })
              : {
                  status: 'qa_unavailable' as const,
                  score: null,
                  pass: true,
                  qaUnavailable: true,
                  issues: [],
                  fixHint: '',
                  framesChecked: 3,
                };

          if (qaResult.pass || qaResult.qaUnavailable) {
            readyClipBuffer = downloadedClip;
            readyStorageRef = execRes.storageRef;
            readyQa = qaResult;
            break;
          }

          readyQa = qaResult;
          existingHandle = null; // Fresh retry requires new FAL submit
          if (
            !shouldAutoRetryQa({
              qaResult,
              attemptsUsed: attempt,
              maxAutoRetries: maxRetries,
            })
          ) {
            break;
          }
          qaFixHint = qaResult.fixHint || qaResult.issues.join('; ');
        } catch (err) {
          if (isCallerAbortError(err)) throw err;
          console.warn(
            `[ugc:pipeline] shot ${shot.shot_index} provider error:`,
            err instanceof Error ? err.message : err,
          );
          providerErrored = true;
          existingHandle = null;
          break;
        }
      }

      if (readyClipBuffer && readyStorageRef) {
        replaceUgcAssetForShot({
          ugc_id: ugcAd.id,
          user_id: ugcAd.user_id,
          kind: 'clip',
          shot_index: shot.shot_index,
          storage_ref: readyStorageRef,
          qa_score: readyQa?.score ?? null,
          qa_json: readyQa,
          attempts: 1,
          credits_charged: shotCharged,
          credits_refunded: 0,
          fal_job_handle: existingHandle,
          model_used: tierPricing.spec.modelName,
          fallback_used: false,
        });

        const updatedShot: UgcShotPlanItem = {
          ...shot,
          status: 'ready',
          clip_ref: readyStorageRef,
          qa_score: readyQa?.score ?? null,
          qa_result: readyQa,
          fallback_used: false,
          credits_charged: shotCharged,
          credits_refunded: 0,
        };
        workingShots[i] = updatedShot;
        clipBuffers.push({ shot: updatedShot, clipBuffer: readyClipBuffer });

        const ugcClipWholesale =
          shotPlan.totalBilledSeconds *
          (tier === 'lite'
            ? settings.api_cost_video_lite_silent_usd_per_sec
            : tierPricing.wholesaleUsdPerSec);
        recordVideoCostLedgerEntry({
          project_id: projectId,
          user_id: ugcAd.user_id,
          tier,
          model: tierPricing.spec.modelName,
          kind: 'ugc_clip',
          billed_seconds: shotPlan.totalBilledSeconds,
          estimated_wholesale_usd: ugcClipWholesale,
          credits_charged: shotCharged,
          credits_refunded: 0,
          status: 'recorded',
        });
      } else {
        // Decision 2 Fallback!
        const reason: 'provider_error' | 'qa_failed' = providerErrored
          ? 'provider_error'
          : 'qa_failed';
        const refundPct = reason === 'provider_error' ? 100 : settings.ugc_fallback_refund_pct;
        const refundAmount = Math.round((shotCharged * refundPct) / 100);

        let actualRefunded = 0;
        if (refundAmount > 0) {
          const refRes = refundCreditsToOriginalLots({
            userId: ugcAd.user_id,
            amount: refundAmount,
            projectId,
            jobId,
            meta: {
              reason: `ugc_shot_${reason}_fallback`,
              ugc_id: ugcAd.id,
              shot_index: shot.shot_index,
              refund_pct: refundPct,
            },
          });
          actualRefunded = refRes.refunded;
          totalRefundedDuringRun += actualRefunded;
        }

        const fallbackRes = await renderFallback({
          imageBuffer: keyframeBuffer,
          imageMimeType: keyframeRef.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
          durationSec: shot.duration_seconds,
          cameraMove: shot.camera_move,
          aspectRatio: '9:16',
        });

        let fallbackStorageRef = keyframeRef;
        {
          const os = await import('node:os');
          const path = await import('node:path');
          const fsp = await import('node:fs/promises');
          const tmpFbPath = path.join(os.tmpdir(), `ugc_fb_${crypto.randomUUID()}.mp4`);
          try {
            await fsp.writeFile(tmpFbPath, fallbackRes.buffer);
            fallbackStorageRef = await (
              deps?.saveVideoFileFn ?? saveGeneratedVideoFromFile
            )(
              `ugc/${ugcAd.id}/clips/fallback_shot_${shot.shot_index}_${Date.now()}.mp4`,
              tmpFbPath,
            ).catch(() => keyframeRef);
          } finally {
            await fsp.unlink(tmpFbPath).catch(() => undefined);
          }
        }

        replaceUgcAssetForShot({
          ugc_id: ugcAd.id,
          user_id: ugcAd.user_id,
          kind: 'clip',
          shot_index: shot.shot_index,
          storage_ref: fallbackStorageRef,
          qa_score: readyQa?.score ?? null,
          qa_json: readyQa,
          attempts: 1,
          credits_charged: shotCharged,
          credits_refunded: actualRefunded,
          fal_job_handle: existingHandle,
          model_used: 'animated_still_fallback',
          fallback_used: true,
        });

        const notice: UgcFallbackNotice = {
          shot_index: shot.shot_index,
          reason,
          refund_pct: refundPct,
          credits_refunded: actualRefunded,
          message:
            reason === 'provider_error'
              ? `Shot ${shot.shot_index + 1} switched to animated keyframe due to a video generator error (${actualRefunded} cr refunded).`
              : `Shot ${shot.shot_index + 1} switched to animated keyframe because AI motion did not pass product fidelity QA (${actualRefunded} cr refunded).`,
        };
        fallbackNotices = [
          ...fallbackNotices.filter((n) => n.shot_index !== shot.shot_index),
          notice,
        ];

        const updatedShot: UgcShotPlanItem = {
          ...shot,
          status: 'fallback',
          clip_ref: fallbackStorageRef,
          qa_score: readyQa?.score ?? null,
          qa_result: readyQa,
          fallback_used: true,
          credits_charged: shotCharged,
          credits_refunded: actualRefunded,
        };
        workingShots[i] = updatedShot;
        clipBuffers.push({ shot: updatedShot, clipBuffer: fallbackRes.buffer });

        recordVideoCostLedgerEntry({
          project_id: projectId,
          user_id: ugcAd.user_id,
          tier,
          model: tierPricing.spec.modelName,
          kind: 'ugc_clip',
          billed_seconds: reason === 'qa_failed' ? shotPlan.totalBilledSeconds : 0,
          estimated_wholesale_usd:
            reason === 'qa_failed'
              ? shotPlan.totalBilledSeconds *
                (tier === 'lite'
                  ? settings.api_cost_video_lite_silent_usd_per_sec
                  : tierPricing.wholesaleUsdPerSec)
              : 0,
          credits_charged: shotCharged,
          credits_refunded: actualRefunded,
          status: actualRefunded >= shotCharged ? 'refunded' : 'recorded',
        });
      }

      updateUgcAd(ugcAd.id, ugcAd.user_id, {
        shots: workingShots,
        fallback_notices: fallbackNotices,
      });

      const progressPct = Math.min(72, Math.round(((i + 1) / workingShots.length) * 70));
      updateJobAndEmit({
        jobId,
        projectId,
        type: 'generate_reel',
        step: 'clips',
        messageKey: 'pipeline.step_clips',
        eventStatus: 'running',
        progressPct,
        completedUnits: i + 1,
        totalUnits: workingShots.length + 2,
      });
    }

    if (isUgcStopRequested(projectId, jobId)) {
      throw createJobAbortError();
    }

    // ------------------------------------------------------------------
    // 2. Voiceover Synthesis
    // ------------------------------------------------------------------
    touchJobHeartbeat(jobId);
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'voice',
      messageKey: 'pipeline.step_voice',
      eventStatus: 'running',
      progressPct: 76,
    });

    let voiceBuffer: Buffer | null = null;
    const narrationText = (scriptData.full_voiceover || '').trim();
    if (narrationText) {
      let synthesizedProvider: VoiceProvider = audioConfig.voice_provider;
      let voiceModelUsed = 'gemini-tts';
      const voiceMeta = getActiveVoiceById(audioConfig.voice_id);
      const prebuiltVoice = voiceMeta?.prebuilt_gemini_voice || 'Puck';

      if (audioConfig.voice_provider === 'eleven_v3' && audioConfig.premium_voice_id) {
        const pv = getPremiumVoiceById(audioConfig.premium_voice_id);
        if (pv && pv.enabled) {
          try {
            const elevenFn = deps?.elevenV3Provider ?? defaultElevenV3VoiceProvider;
            const elevenRes = await elevenFn.synthesize({
              text: narrationText,
              providerVoiceId: pv.fal_voice,
              languageCode: ugcAd.language || 'en',
              speed: audioConfig.voice_speed || 1,
              abortSignal: controller.signal,
            });
            voiceBuffer = elevenRes.wavBuffer;
            voiceModelUsed = ELEVEN_V3_ENDPOINT_ID;
          } catch (err) {
            if (isCallerAbortError(err)) throw err;
            synthesizedProvider = 'gemini';
          }
        } else {
          synthesizedProvider = 'gemini';
        }
      }

      if (!voiceBuffer) {
        const tts = deps?.ttsFn ?? synthesizeSceneVoiceWav;
        const langKey = ugcAd.language === 'fr' ? 'fr' : 'en';
        const narratorStyle =
          recipe?.voice_style_by_language?.[langKey] ||
          'Crisp, confident, warm commercial voiceover';
        const ttsRes = await tts({
          text: narrationText,
          prebuiltVoiceName: prebuiltVoice,
          narratorStyle,
          languageCode: ugcAd.language || 'en',
          voiceSpeed: audioConfig.voice_speed || 1,
          abortSignal: controller.signal,
        });
        voiceBuffer = ttsRes.wavBuffer;
      }

      if (voiceBuffer) {
        await saveGeneratedAudioToStorage(
          `ugc/${ugcAd.id}/voice_${Date.now()}.wav`,
          voiceBuffer,
        ).catch(() => undefined);
      }

      recordVideoCostLedgerEntry({
        project_id: projectId,
        user_id: ugcAd.user_id,
        tier: synthesizedProvider,
        model: voiceModelUsed,
        kind: 'ugc_voice',
        billed_seconds: ugcAd.duration_seconds,
        estimated_wholesale_usd:
          synthesizedProvider === 'eleven_v3'
            ? (narrationText.length / 1000) * settings.api_cost_voice_eleven_v3_per_1k_chars_usd
            : (narrationText.length / 1000) * 0.004,
        credits_charged: produceQuote.voice_credits,
        credits_refunded: 0,
        status: 'recorded',
      });
    }

    // ------------------------------------------------------------------
    // 3. Music (strictly ad_safe library track or graceful silence) & SFX
    // ------------------------------------------------------------------
    let musicBuffer: Buffer | null = null;
    if (audioConfig.music_track_id) {
      const getTrack = deps?.getMusicTrackByIdFn ?? getMusicTrackById;
      const track = await getTrack(audioConfig.music_track_id).catch(() => null);
      if (track && track.active && track.source === 'library' && track.ad_safe === true) {
        try {
          const refOrUrl = track.storage_path
            ? `storage://music/${track.storage_path}`
            : track.audio_url;
          musicBuffer = await downloadRef(refOrUrl);
        } catch {
          musicBuffer = null;
        }
      }
    }

    const sfxSegments: Array<{ offsetSec: number; buffer: Buffer }> = [];
    if (audioConfig.sfx_enabled && settings.sfx_enabled && produceQuote.sfx_credits > 0) {
      let cursorSec = 0;
      const sfxPricing = getSfxPricing(settings);
      const sfxDur = Math.min(3, Math.max(1.5, sfxPricing.secondsPerScene));
      let sfxSucceededCount = 0;

      for (const shot of workingShots) {
        if (isUgcStopRequested(projectId, jobId)) {
          throw createJobAbortError();
        }
        const prompt = (shot.sfx_prompt || '').trim();
        if (prompt) {
          try {
            const sfxFn = deps?.sfxFn ?? generateFalSoundEffect;
            const sfxRes = await sfxFn({
              prompt,
              durationSeconds: sfxDur,
              abortSignal: controller.signal,
            });
            const sfxBuf = await downloadRef(sfxRes.storageRef);
            sfxSegments.push({ offsetSec: cursorSec, buffer: sfxBuf });
            sfxSucceededCount++;
          } catch {
            // Skip failed SFX without failing the ad
          }
        }
        cursorSec += shot.duration_seconds;
      }

      if (sfxSucceededCount === 0 && produceQuote.sfx_credits > 0) {
        const refRes = refundCreditsToOriginalLots({
          userId: ugcAd.user_id,
          amount: produceQuote.sfx_credits,
          projectId,
          jobId,
          meta: { reason: 'ugc_sfx_unavailable', ugc_id: ugcAd.id },
        });
        totalRefundedDuringRun += refRes.refunded;
      } else {
        recordVideoCostLedgerEntry({
          project_id: projectId,
          user_id: ugcAd.user_id,
          tier: 'eleven_sfx',
          model: ELEVEN_SFX_ENDPOINT_ID,
          kind: 'ugc_sfx',
          billed_seconds: Math.round(sfxSucceededCount * sfxDur),
          estimated_wholesale_usd: sfxSucceededCount * sfxDur * sfxPricing.wholesaleUsdPerSec,
          credits_charged: produceQuote.sfx_credits,
          credits_refunded: 0,
          status: 'recorded',
        });
      }
    }

    // ------------------------------------------------------------------
    // 4. Final Multi-Aspect Render (9:16 + 4:5 + 1:1) & Safe-Zone Overlays
    // ------------------------------------------------------------------
    if (isUgcStopRequested(projectId, jobId)) {
      throw createJobAbortError();
    }
    touchJobHeartbeat(jobId);
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'render',
      messageKey: 'pipeline.step_rendering',
      eventStatus: 'running',
      progressPct: 86,
    });

    const brandKit = getUgcBrandKit(ugcAd.user_id);
    let logoBuffer: Buffer | null = null;
    if (brandKit?.logo_ref) {
      logoBuffer = await downloadRef(brandKit.logo_ref).catch(() => null);
    }

    const overlaySpec: UgcOverlaySpec = ugcAd.overlays ?? {
      aspectRatio: '9:16',
      brandColors: {
        primary: brandKit?.primary_color || '#111827',
        secondary: brandKit?.secondary_color || '#F59E0B',
        text: '#FFFFFF',
      },
      animation: 'fade',
      productName: ugcAd.brief?.product_name
        ? { text: ugcAd.brief.product_name }
        : undefined,
      priceOrOffer:
        ugcAd.brief?.offer_text || ugcAd.brief?.price_text
          ? { text: String(ugcAd.brief.offer_text || ugcAd.brief.price_text) }
          : undefined,
      cta: ugcAd.brief?.cta_text ? { text: ugcAd.brief.cta_text } : undefined,
      contact: ugcAd.brief?.contact_text ? { text: ugcAd.brief.contact_text } : undefined,
      logo: brandKit?.logo_ref ? { ref: brandKit.logo_ref, position: 'top_right' } : undefined,
    };

    const rendered = await assembleOutputs({
      ugcId: ugcAd.id,
      shots: clipBuffers,
      overlaySpec,
      voiceBuffer,
      musicBuffer,
      sfxSegments,
      logoBuffer,
      saveVideoFileFn: deps?.saveVideoFileFn,
    });

    replaceUgcAssetForShot({
      ugc_id: ugcAd.id,
      user_id: ugcAd.user_id,
      kind: 'final',
      shot_index: null,
      slot: '9:16',
      storage_ref: rendered.master916Ref,
    });
    replaceUgcAssetForShot({
      ugc_id: ugcAd.id,
      user_id: ugcAd.user_id,
      kind: 'final',
      shot_index: null,
      slot: '4:5',
      storage_ref: rendered.feed45Ref,
    });
    replaceUgcAssetForShot({
      ugc_id: ugcAd.id,
      user_id: ugcAd.user_id,
      kind: 'final',
      shot_index: null,
      slot: '1:1',
      storage_ref: rendered.square11Ref,
    });

    recordVideoCostLedgerEntry({
      project_id: projectId,
      user_id: ugcAd.user_id,
      tier,
      model: 'ffmpeg-ugc-render',
      kind: 'ugc_render',
      billed_seconds: Math.round(rendered.durationSec),
      estimated_wholesale_usd: 0,
      credits_charged: produceQuote.render_credits,
      credits_refunded: 0,
      status: 'recorded',
    });

    const outputs: UgcOutputsMap = {
      master_9_16_ref: rendered.master916Ref,
      feed_4_5_ref: rendered.feed45Ref,
      square_1_1_ref: rendered.square11Ref,
    };
    const finalCredits = Math.max(
      0,
      produceQuote.produce_credits - totalRefundedDuringRun,
    );
    const doneNow = new Date().toISOString();

    ugcAd = updateUgcAd(ugcAd.id, ugcAd.user_id, {
      stage: 'done',
      status: 'ready',
      shots: workingShots,
      outputs,
      fallback_notices: fallbackNotices,
    })!;

    db.prepare(
      `UPDATE projects
       SET status = 'ready',
           rendered_video_ref = ?,
           rendered_aspect_ratio = '9:16',
           rendered_at = ?,
           credits_final = ?,
           completed_unseen = 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(rendered.master916Ref, doneNow, finalCredits, doneNow, projectId);

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'render_video',
      step: 'finish',
      messageKey: 'pipeline.step_done',
      eventStatus: 'completed',
      progressPct: 100,
      completedUnits: workingShots.length + 2,
      totalUnits: workingShots.length + 2,
      resultRef: rendered.master916Ref,
    });

    await dispatchJobCompletionNotification({
      userId: ugcAd.user_id,
      projectId,
      jobId,
      jobType: 'render_video',
      status: 'completed',
      projectTitle: scriptData.title || ugcAd.brief?.product_name || 'UGC Ad',
    }).catch(() => undefined);
  } catch (err) {
    if (isCallerAbortError(err) || isUgcStopRequested(projectId, jobId)) {
      settleRemainingOnStopOrFail({
        ugcAd,
        projectId,
        jobId,
        shots: workingShots,
        produceQuote,
        alreadyRefundedCredits: totalRefundedDuringRun,
        status: 'stopped',
      });
    } else {
      console.error('[ugc:pipeline] fatal error:', err);
      settleRemainingOnStopOrFail({
        ugcAd,
        projectId,
        jobId,
        shots: workingShots,
        produceQuote,
        alreadyRefundedCredits: totalRefundedDuringRun,
        status: 'failed',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    activeUgcControllers.delete(jobId);
    activeUgcJobs.delete(jobId);
    stopRequestedUgcJobs.delete(jobId);
  }
}
