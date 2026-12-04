import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { calculateAvatarClipQuote } from '../src/shared/credits.ts';
import {
  clampLipSyncMaxSeconds,
  normalizeLipSyncModelId,
} from '../src/shared/lipsyncModels.ts';
import type { AspectRatio, VoiceTier, WordTimestamp } from '../src/shared/types.ts';
import {
  db,
  getLipSyncMaxClipSeconds,
  getPriceMap,
  getUserCreditBalance,
  refundCreditsToOriginalLots,
  touchJobHeartbeat,
} from './db.ts';
import {
  classifyGeminiError,
  createJobAbortError,
  isCallerAbortError,
  synthesizeSceneVoiceWav,
} from './gemini.ts';
import { updateJobAndEmit } from './jobEvents.ts';
import { globalAiLimiter } from './limiter.ts';
import { getLipSyncProviderName, runLipSyncForScene } from './lipsync/index.ts';
import { dispatchJobCompletionNotification } from './notifications.ts';
import { renderProjectAssetsInline } from './renderer.ts';
import { getUploadRow, saveGeneratedAudioToStorage } from './store/supabaseStore.ts';
import { downloadBufferFromStorage, parseStorageRef } from './supabase.ts';

const execFileAsync = promisify(execFile);
const activeAvatarJobs = new Set<string>();
const activeAvatarControllers = new Map<string, AbortController>();

function hasJobSettlementOrRefund(projectId: string, jobId: string): boolean {
  const row = db
    .prepare(
      "SELECT id FROM credit_ledger WHERE project_id = ? AND job_id = ? AND reason IN ('refund', 'settle') LIMIT 1",
    )
    .get(projectId, jobId);
  return Boolean(row);
}

function logAvatarCost(
  projectId: string,
  provider: string,
  model: string,
  step: string,
  units: number,
  estimatedUsd: number,
) {
  try {
    db.prepare(
      'INSERT INTO cost_logs (id, project_id, provider, model, step, units, estimated_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      crypto.randomUUID(),
      projectId,
      provider,
      model,
      step,
      units,
      estimatedUsd,
      new Date().toISOString(),
    );
  } catch (err) {
    console.warn('[avatarStudio:cost_logs] write failed:', err);
  }
}

async function trimAndNormalizeWav(wavBuffer: Buffer, maxSeconds: number): Promise<{
  buffer: Buffer;
  durationMs: number;
}> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reely-avatar-aud-'));
  const inPath = path.join(tmpDir, 'in.wav');
  const outPath = path.join(tmpDir, 'out.wav');
  try {
    await fs.writeFile(inPath, wavBuffer);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inPath,
        '-t',
        String(Math.max(1, maxSeconds)),
        '-ar',
        '24000',
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        outPath,
      ],
      { timeout: 25_000 },
    );
    const outBuf = await fs.readFile(outPath);
    const pcmBytes = Math.max(0, outBuf.length - 44);
    const durationMs = Math.max(1000, Math.round((pcmBytes / (24000 * 2)) * 1000));
    return { buffer: outBuf, durationMs };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function stopAvatarClipJob(jobId: string): void {
  const ctrl = activeAvatarControllers.get(jobId);
  if (ctrl && !ctrl.signal.aborted) {
    ctrl.abort(createJobAbortError());
  }
}

export async function runGenerateAvatarClipJob(projectId: string, jobId: string): Promise<void> {
  if (activeAvatarJobs.has(jobId)) return;
  activeAvatarJobs.add(jobId);

  const controller = new AbortController();
  activeAvatarControllers.set(jobId, controller);
  const heartbeatTimer = setInterval(() => touchJobHeartbeat(jobId), 20_000);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  touchJobHeartbeat(jobId);

  let creditsReserved = 0;

  try {
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
      | {
          id: string;
          user_id: string;
          title: string;
          topic: string;
          voice_id: string;
          voice_speed: number;
          character_id: string | null;
          avatar_upload_id?: string | null;
          aspect_ratio?: string | null;
          caption_preset?: string | null;
          captions_enabled?: number | null;
          narration_source?: string | null;
          narration_audio_ref?: string | null;
          narration_duration_ms?: number | null;
          narration_transcript?: string | null;
          narration_word_timings_json?: string | null;
          lipsync_model?: string | null;
          lipsync_prompt?: string | null;
          lipsync_consent_confirmed?: number | null;
          credits_quoted: number;
          is_free_watermarked?: number;
          status: string;
        }
      | undefined;

    if (!project) return;

    const jobRow = db.prepare('SELECT status, meta_json FROM jobs WHERE id = ?').get(jobId) as
      | { status: string; meta_json?: string | null }
      | undefined;
    if (!jobRow || jobRow.status === 'completed' || jobRow.status === 'failed' || jobRow.status === 'stopped') {
      return;
    }

    try {
      const meta = jobRow.meta_json ? (JSON.parse(jobRow.meta_json) as { credits_reserved?: number }) : {};
      creditsReserved =
        meta.credits_reserved !== undefined && Number.isFinite(Number(meta.credits_reserved))
          ? Math.max(0, Number(meta.credits_reserved))
          : project.credits_quoted;
    } catch {
      creditsReserved = project.credits_quoted;
    }

    const aspectRatio: AspectRatio = project.aspect_ratio === '16:9' ? '16:9' : '9:16';
    const maxClipSec = clampLipSyncMaxSeconds(getLipSyncMaxClipSeconds());
    const selectedLipSyncModel = normalizeLipSyncModelId(project.lipsync_model);
    const isCustomNarration = project.narration_source === 'custom';

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'validate',
      messageKey: 'avatarStudio.stepValidate',
      eventStatus: 'running',
      progressPct: 12,
      completedUnits: 0,
      totalUnits: 4,
    });

    // 1. Resolve portrait reference (character or user upload)
    let portraitRef = '';
    if (project.character_id) {
      const charRow = db
        .prepare('SELECT id, master_asset_url FROM characters WHERE id = ?')
        .get(project.character_id) as { id: string; master_asset_url: string } | undefined;
      if (charRow?.master_asset_url) {
        portraitRef = charRow.master_asset_url;
      }
    } else if (project.avatar_upload_id) {
      const uploadRow = await getUploadRow(project.avatar_upload_id, project.user_id);
      if (uploadRow && uploadRow.kind === 'image' && uploadRow.status === 'ready') {
        portraitRef = `storage://${uploadRow.storage_bucket}/${uploadRow.storage_path}`;
      }
    }

    if (!portraitRef) {
      throw Object.assign(new Error('AVATAR_PORTRAIT_MISSING'), {
        errorKey: 'avatarStudio.errorPortraitMissing',
      });
    }

    db.prepare('UPDATE projects SET thumbnail_url = ?, updated_at = ? WHERE id = ?').run(
      portraitRef,
      new Date().toISOString(),
      projectId,
    );

    // 2. Prepare audio track (AI TTS or custom narration audio trimmed to maxClipSec)
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'voice',
      messageKey: 'avatarStudio.stepVoice',
      eventStatus: 'running',
      progressPct: 30,
      completedUnits: 1,
      totalUnits: 4,
    });

    const voice = db.prepare('SELECT id, tier, prebuilt_gemini_voice, name FROM voices WHERE id = ?').get(
      project.voice_id,
    ) as
      | { id: string; tier: VoiceTier; prebuilt_gemini_voice: string; name: string }
      | undefined;

    if (!voice) {
      throw Object.assign(new Error('VOICE_MISSING'), { errorKey: 'wizard.submitErrorVoiceInactive' });
    }

    const sceneId = crypto.randomUUID();
    let audioRef = '';
    let durationMs = 4000;
    let narrationText = '';
    let wordTimings: WordTimestamp[] | null = null;

    if (isCustomNarration) {
      if (!project.narration_audio_ref) {
        throw Object.assign(new Error('AUDIO_MISSING'), { errorKey: 'uploads.voiceIngestNotReady' });
      }
      const parsedAudioRef = parseStorageRef(project.narration_audio_ref);
      const rawWav = parsedAudioRef
        ? await downloadBufferFromStorage(parsedAudioRef.bucket, parsedAudioRef.path)
        : null;
      if (!rawWav || rawWav.length === 0) {
        throw Object.assign(new Error('AUDIO_MISSING'), { errorKey: 'uploads.voiceIngestNotReady' });
      }
      const trimmed = await trimAndNormalizeWav(rawWav, maxClipSec);
      audioRef = await saveGeneratedAudioToStorage(
        `projects/${projectId}/voice_${sceneId}.wav`,
        trimmed.buffer,
      );
      durationMs = trimmed.durationMs;
      narrationText = (project.narration_transcript || '').trim();
      try {
        const parsedWords = JSON.parse(project.narration_word_timings_json || '[]');
        if (Array.isArray(parsedWords)) {
          wordTimings = (parsedWords as WordTimestamp[]).filter((w) => w.start_ms < durationMs);
        }
      } catch {
        wordTimings = null;
      }
    } else {
      narrationText = (project.topic || '').trim();
      if (narrationText.length < 2) {
        throw Object.assign(new Error('SCRIPT_MISSING'), { errorKey: 'avatarStudio.errorScriptRequired' });
      }

      const styleNote = project.lipsync_prompt?.trim()
        ? `Natural expressive studio presenter delivery (${project.lipsync_prompt.trim()})`
        : 'Clear, natural, warm camera-facing presenter delivery';

      const { result: synth } = await globalAiLimiter.run(
        'voice',
        () =>
          synthesizeSceneVoiceWav({
            text: narrationText,
            prebuiltVoiceName: voice.prebuilt_gemini_voice,
            narratorStyle: styleNote,
            voiceSpeed: project.voice_speed || 1.0,
            maxRetries: 2,
            rateLimitLane: 'voice',
            abortSignal: controller.signal,
          }),
        controller.signal,
      );

      let finalWav = synth.wavBuffer;
      durationMs = synth.durationMs;
      if (durationMs > maxClipSec * 1000) {
        const trimmed = await trimAndNormalizeWav(synth.wavBuffer, maxClipSec);
        finalWav = trimmed.buffer;
        durationMs = trimmed.durationMs;
      }

      audioRef = await saveGeneratedAudioToStorage(
        `projects/${projectId}/voice_${sceneId}.wav`,
        finalWav,
      );

      logAvatarCost(
        projectId,
        'gemini',
        'gemini-3.8-flash-lite-tts',
        'avatar_voice',
        synth.characters,
        Number(((synth.characters / 1000) * 0.004).toFixed(5)),
      );
    }

    // Replace any prior scene rows (for clean regeneration)
    db.prepare('DELETE FROM scenes WHERE project_id = ?').run(projectId);
    db.prepare(
      `INSERT INTO scenes (
        id, project_id, idx, narration_text, delivery_tags_json, pause_after_ms,
        image_prompt, image_url, motion_preset, transition_preset, on_screen_text,
        audio_url, word_timings_json, duration_ms,
        noise_enabled, noise_intensity, noise_atmosphere, noise_opacity, shake_enabled, shake_intensity,
        features_character, voice_outdated, voice_status, status,
        lipsync_status, lipsync_model
      )
      VALUES (?, ?, 0, ?, '[]', 0, ?, ?, 'slow_zoom_in', 'crossfade', '', ?, ?, ?, 0, 0, 15, 0, 0, 0, 1, 0, 'ready', 'ready', 'queued', ?)`,
    ).run(
      sceneId,
      projectId,
      narrationText,
      project.lipsync_prompt || 'Talking avatar portrait',
      portraitRef,
      audioRef,
      wordTimings ? JSON.stringify(wordTimings) : null,
      durationMs,
      selectedLipSyncModel,
    );

    // 3. Submit + poll fal.ai lip sync
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'lipsync',
      messageKey: 'avatarStudio.stepLipsync',
      eventStatus: 'running',
      progressPct: 52,
      completedUnits: 2,
      totalUnits: 4,
      etaSeconds: 25,
    });

    const outcome = await runLipSyncForScene({
      projectId,
      sceneId,
      imageRef: portraitRef,
      audioRef,
      aspectRatio,
      speechDurationMs: durationMs,
      modelId: selectedLipSyncModel,
      maxClipSeconds: maxClipSec,
      prompt: project.lipsync_prompt || undefined,
      signal: controller.signal,
      onStatusUpdate: (nextStatus) => {
        db.prepare('UPDATE scenes SET lipsync_status = ?, lipsync_model = ? WHERE id = ?').run(
          nextStatus,
          selectedLipSyncModel,
          sceneId,
        );
      },
    });

    if (!outcome.ok) {
      db.prepare(
        `UPDATE scenes
         SET lipsync_status = 'fallback', lipsync_model = ?, lipsync_fallback_reason = ?
         WHERE id = ?`,
      ).run(outcome.modelId, outcome.fallbackReason, sceneId);

      throw Object.assign(new Error(outcome.fallbackReason), {
        errorKey: 'avatarStudio.lipsyncFailed',
        readableReason: outcome.fallbackReason,
      });
    }

    db.prepare(
      `UPDATE scenes
       SET lipsync_video_ref = ?,
           lipsync_status = 'ready',
           lipsync_model = ?,
           lipsync_fallback_reason = NULL,
           lipsync_request_id = ?,
           lipsync_duration_s = ?
       WHERE id = ?`,
    ).run(
      outcome.storageRef,
      outcome.modelId,
      outcome.externalRequestId,
      outcome.durationSec,
      sceneId,
    );

    logAvatarCost(
      projectId,
      getLipSyncProviderName(),
      outcome.modelId,
      'avatar_lipsync_clip',
      Math.max(1, Math.round(outcome.durationSec)),
      outcome.costUsd,
    );

    // 4. Render final packaged MP4 (aspect-ratio fitted, optional captions & free-tier watermark)
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'render',
      messageKey: 'avatarStudio.stepRender',
      eventStatus: 'running',
      progressPct: 86,
      completedUnits: 3,
      totalUnits: 4,
      etaSeconds: 6,
    });

    const rendered = await renderProjectAssetsInline({
      projectId,
      renderKey: jobId,
    });

    // 5. Settle exact credits based on delivered speech/lip-sync duration
    const prices = getPriceMap();
    const deliveredSec = Math.min(
      maxClipSec,
      Math.max(1, Math.round(outcome.durationSec || durationMs / 1000)),
    );
    const actualQuote = calculateAvatarClipQuote({
      durationSeconds: deliveredSec,
      aspectRatio,
      voiceTier: voice.tier,
      userSuppliedVoice: isCustomNarration,
      lipsyncModel: selectedLipSyncModel,
      lipsyncMaxClipSeconds: maxClipSec,
      prices,
    });
    const actualCredits = Math.min(creditsReserved, actualQuote.total);
    const refundDiff = Math.max(0, creditsReserved - actualCredits);

    db.transaction(() => {
      if (!hasJobSettlementOrRefund(projectId, jobId)) {
        if (refundDiff > 0) {
          refundCreditsToOriginalLots({
            userId: project.user_id,
            amount: refundDiff,
            projectId,
            jobId,
            meta: {
              reason: 'avatar_duration_settlement',
              delivered_seconds: deliveredSec,
              lipsync_model: selectedLipSyncModel,
            },
          });
        } else {
          const bal = getUserCreditBalance(project.user_id).total;
          db.prepare(
            `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
             VALUES (?, ?, 0, 'settle', ?, ?, ?, ?, ?)`,
          ).run(
            crypto.randomUUID(),
            project.user_id,
            projectId,
            jobId,
            bal,
            JSON.stringify({
              actual_credits: actualCredits,
              delivered_seconds: deliveredSec,
              lipsync_model: selectedLipSyncModel,
            }),
            new Date().toISOString(),
          );
        }
      }

      db.prepare(
        `UPDATE projects
         SET status = 'ready',
             length_tier = ?,
             credits_final = ?,
             completed_unseen = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(deliveredSec, actualCredits, new Date().toISOString(), projectId);
    })();

    await dispatchJobCompletionNotification({
      userId: project.user_id,
      projectId,
      projectTitle: project.title,
      jobId,
      jobType: 'generate_reel',
      status: 'completed',
    });

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'finish',
      messageKey: 'avatarStudio.stepFinish',
      eventStatus: 'completed',
      progressPct: 100,
      completedUnits: 4,
      totalUnits: 4,
      etaSeconds: 0,
      resultRef: rendered.storageRef,
      projectStatus: 'ready',
    });
  } catch (err: any) {
    const project = db
      .prepare('SELECT user_id, title FROM projects WHERE id = ?')
      .get(projectId) as { user_id: string; title: string } | undefined;

    const aborted = isCallerAbortError(err, controller.signal);
    const errorKey = aborted
      ? 'pipeline.stoppedTitle'
      : err?.errorKey || classifyGeminiError(err, 'tts').errorKey || 'avatarStudio.lipsyncFailed';
    const readableReason =
      typeof err?.readableReason === 'string' && err.readableReason.trim()
        ? err.readableReason.trim()
        : err instanceof Error
          ? err.message
          : String(err);

    if (project && creditsReserved > 0 && !hasJobSettlementOrRefund(projectId, jobId)) {
      refundCreditsToOriginalLots({
        userId: project.user_id,
        amount: creditsReserved,
        projectId,
        jobId,
        meta: { reason: 'avatar_clip_failed', error: readableReason },
      });
    }

    db.prepare(
      `UPDATE projects SET status = ?, credits_final = 0, updated_at = ? WHERE id = ?`,
    ).run(aborted ? 'stopped_partial' : 'failed', new Date().toISOString(), projectId);

    if (project && !aborted) {
      await dispatchJobCompletionNotification({
        userId: project.user_id,
        projectId,
        projectTitle: project.title,
        jobId,
        jobType: 'generate_reel',
        status: 'failed',
        errorKey,
      });
    }

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'failed',
      messageKey: errorKey,
      eventStatus: aborted ? 'stopped' : 'failed',
      progressPct: 0,
      errorKey,
      projectStatus: aborted ? 'stopped_partial' : 'failed',
    });
  } finally {
    clearInterval(heartbeatTimer);
    activeAvatarControllers.delete(jobId);
    activeAvatarJobs.delete(jobId);
  }
}
