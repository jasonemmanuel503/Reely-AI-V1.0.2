import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AspectRatio } from '../../src/shared/types.ts';
import { MAX_VIDEO_PROMPT_CHARS, type VideoTier } from '../../src/shared/videoPricing.ts';
import type { VideoClipRow } from '../db.ts';
import { globalAiLimiter } from '../limiter.ts';
import { probeMediaStreams } from '../renderer.ts';
import { saveGeneratedVideoFromFile } from '../store/supabaseStore.ts';
import {
  assertSafeFalMediaUrl,
  cancelFalQueueJob,
  getSharedFalApiKey,
  pollFalQueueJob,
  submitFalQueueJob,
  type FalVideoPollResult,
} from './falClient.ts';

export const FAL_VEO_LITE_T2V_ENDPOINT = 'fal-ai/veo3.1/lite';
export const FAL_VEO_LITE_I2V_ENDPOINT = 'fal-ai/veo3.1/lite/image-to-video';
export const FAL_OMNI_FLASH_T2V_ENDPOINT = 'google/gemini-omni-flash/v1.2/text-to-video';
export const FAL_OMNI_FLASH_I2V_ENDPOINT = 'google/gemini-omni-flash/v1.2/image-to-video';
export const FAL_OMNI_FLASH_R2V_ENDPOINT = 'google/gemini-omni-flash/v1.2/reference-to-video';
export const FAL_OMNI_FLASH_EXTEND_ENDPOINT = 'google/gemini-omni-flash/v1.2/extend';

const POLL_INTERVAL_MS = 3_000;
const MAX_POLL_WAIT_MS = 12 * 60 * 1000;
const MAX_CONSECUTIVE_TRANSIENT_POLL_ERRORS = 4;

export function resolveVideoFalEndpoint(
  tier: VideoTier,
  kind: 'generate' | 'extend',
  hasSourceImage: boolean,
  hasCharacterRefs = false,
): string {
  if (tier === 'lite') {
    if (kind === 'extend') {
      throw new Error('LITE_TIER_DOES_NOT_SUPPORT_EXTEND');
    }
    return hasSourceImage ? FAL_VEO_LITE_I2V_ENDPOINT : FAL_VEO_LITE_T2V_ENDPOINT;
  }

  if (kind === 'extend') {
    return FAL_OMNI_FLASH_EXTEND_ENDPOINT;
  }

  if (hasCharacterRefs) {
    return FAL_OMNI_FLASH_R2V_ENDPOINT;
  }

  return hasSourceImage ? FAL_OMNI_FLASH_I2V_ENDPOINT : FAL_OMNI_FLASH_T2V_ENDPOINT;
}

export function resolveVideoResolution(tier: VideoTier): '720p' | '1080p' {
  return tier === 'pro' ? '1080p' : '720p';
}

export function normalizeExplicitOrientation(orientation: string | null | undefined): AspectRatio {
  return orientation === '16:9' ? '16:9' : '9:16';
}

/**
 * Explicit video-model audio prompt rule:
 * Stop passing sfx_prompt to the video model as an audio instruction unless
 * Phase 5 SFX is off AND native AI video audio is wanted.
 */
export function resolveVideoModelSfxInstruction(params: {
  sfxEnabled?: boolean;
  wantNativeAudio?: boolean;
  sfxPrompt?: string | null;
}): string | undefined {
  if (params.sfxEnabled) return undefined;
  if (params.wantNativeAudio === false) return undefined;
  const clean = (params.sfxPrompt ?? '').trim();
  return clean ? clean : undefined;
}

/**
 * Builds verified request payloads for fal video endpoints.
 * - Never sends aspect_ratio="auto" (always "9:16" or "16:9").
 * - Lite (Veo 3.1 Lite): duration in {"4s","6s","8s"}, resolution="720p", generate_audio=true.
 * - Standard/Pro generate (Omni Flash 1.2): integer duration 3..15, resolution="720p"|"1080p",
 *   no audio toggle (native audio always enabled), first-frame image_url only (no reference images).
 * - Standard/Pro extend (Omni Flash 1.2 extend): video_url + integer duration 3..10 + resolution.
 *   Note: verify on live smoke test whether Omni extend output includes source or continuation only.
 */
export function buildFalVideoInput(params: {
  tier: VideoTier;
  kind: 'generate' | 'extend';
  prompt: string;
  durationSeconds: number;
  orientation: AspectRatio;
  sourceImageUrl?: string | null;
  sourceClipVideoUrl?: string | null;
  characterReferenceUrls?: string[] | null;
  sfxPrompt?: string | null;
  sfxEnabled?: boolean;
  wantNativeAudio?: boolean;
}): Record<string, unknown> {
  const aspectRatio = normalizeExplicitOrientation(params.orientation);
  const resolution = resolveVideoResolution(params.tier);
  const basePrompt = params.prompt.trim();
  if (!basePrompt) {
    throw new Error('VIDEO_PROMPT_EMPTY');
  }

  const cleanSfx =
    resolveVideoModelSfxInstruction({
      sfxEnabled: params.sfxEnabled,
      wantNativeAudio: params.wantNativeAudio,
      sfxPrompt: params.sfxPrompt,
    }) ?? '';
  const promptWithAudio = cleanSfx
    ? `${basePrompt}\nAudio & sound effects: ${cleanSfx}`
    : basePrompt;
  const cleanCharRefs = (params.characterReferenceUrls ?? [])
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter(Boolean)
    .slice(0, 8);

  if (params.tier === 'lite') {
    if (params.kind === 'extend') {
      throw new Error('LITE_TIER_DOES_NOT_SUPPORT_EXTEND');
    }
    const rounded = Math.ceil(params.durationSeconds);
    const liteDur = rounded <= 4 ? 4 : rounded <= 6 ? 6 : 8;
    const payload: Record<string, unknown> = {
      prompt: promptWithAudio.slice(0, MAX_VIDEO_PROMPT_CHARS),
      duration: `${liteDur}s`,
      aspect_ratio: aspectRatio,
      resolution: '720p',
      generate_audio: params.wantNativeAudio === false ? false : true,
    };
    if (params.sourceImageUrl) {
      payload.image_url = params.sourceImageUrl;
    }
    return payload;
  }

  if (params.kind === 'extend') {
    if (!params.sourceClipVideoUrl) {
      throw new Error('EXTEND_SOURCE_VIDEO_URL_MISSING');
    }
    const extDur = Math.min(10, Math.max(3, Math.round(params.durationSeconds)));
    return {
      prompt: promptWithAudio.slice(0, MAX_VIDEO_PROMPT_CHARS),
      video_url: params.sourceClipVideoUrl,
      duration: extDur,
      resolution,
    };
  }

  const genDur = Math.min(15, Math.max(3, Math.round(params.durationSeconds)));

  // Omni reference-to-video when recurring character reference images are passed
  if (cleanCharRefs.length > 0) {
    const hasStart = Boolean(params.sourceImageUrl && params.sourceImageUrl.trim());
    const imageUrls = [
      ...(hasStart ? [params.sourceImageUrl!.trim()] : []),
      ...cleanCharRefs,
    ].slice(0, 10);

    let refPrompt = promptWithAudio;
    if (!refPrompt.includes('<IMAGE_REF_')) {
      if (hasStart) {
        const charTags = cleanCharRefs.map((_, idx) => `<IMAGE_REF_${idx + 1}>`).join(' and ');
        refPrompt = `<IMAGE_REF_0> sets the opening scene composition, framing, and art style; ${charTags} show the recurring character reference likeness and wardrobe to keep consistent across the shot.\n${promptWithAudio}`;
      } else {
        const charTags = cleanCharRefs.map((_, idx) => `<IMAGE_REF_${idx}>`).join(' and ');
        refPrompt = `${charTags} show the recurring character reference likeness and wardrobe to keep consistent across the shot.\n${promptWithAudio}`;
      }
    }

    return {
      prompt: refPrompt.slice(0, MAX_VIDEO_PROMPT_CHARS),
      image_urls: imageUrls,
      duration: genDur,
      aspect_ratio: aspectRatio,
      resolution,
    };
  }

  const payload: Record<string, unknown> = {
    prompt: promptWithAudio.slice(0, MAX_VIDEO_PROMPT_CHARS),
    duration: genDur,
    aspect_ratio: aspectRatio,
    resolution,
  };
  if (params.sourceImageUrl) {
    payload.image_url = params.sourceImageUrl;
  }
  return payload;
}

/**
 * Determines dynamically via ffprobe whether an extend response MP4 contains the full
 * concatenated (source + continuation) video or continuation-only.
 */
export function detectExtendIncludesSource(params: {
  kind: 'generate' | 'extend';
  actualDurationSec: number;
  prevRawDurationSec: number;
  requestedSeconds: number;
}): boolean {
  if (params.kind !== 'extend') return false;
  if (!Number.isFinite(params.actualDurationSec) || params.actualDurationSec <= 0) return false;
  if (!Number.isFinite(params.prevRawDurationSec) || params.prevRawDurationSec <= 0) return false;

  const minAddedContinuation = Math.max(1.25, params.requestedSeconds * 0.45);
  return params.actualDurationSec >= params.prevRawDurationSec + minAddedContinuation;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('JOB_ABORTED_BY_USER'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('JOB_ABORTED_BY_USER'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface VideoProviderOps {
  submitJob: typeof submitFalQueueJob;
  pollJob: typeof pollFalQueueJob;
  cancelJob: typeof cancelFalQueueJob;
  downloadVideoBuffer: (safeUrl: string, signal?: AbortSignal) => Promise<Buffer>;
  probeVideoFile: typeof probeMediaStreams;
  saveClipFile: (storagePath: string, filePath: string) => Promise<string>;
}

async function defaultDownloadVideoBuffer(safeUrl: string, signal?: AbortSignal): Promise<Buffer> {
  const checkedUrl = assertSafeFalMediaUrl(safeUrl);
  const res = await fetch(checkedUrl, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    throw new Error(`fal_media_download_http_${res.status}`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

const DEFAULT_PROVIDER_OPS: VideoProviderOps = {
  submitJob: submitFalQueueJob,
  pollJob: pollFalQueueJob,
  cancelJob: cancelFalQueueJob,
  downloadVideoBuffer: defaultDownloadVideoBuffer,
  probeVideoFile: probeMediaStreams,
  saveClipFile: saveGeneratedVideoFromFile,
};

export interface ExecutedVideoClipResult {
  jobHandle: string;
  externalRequestId: string;
  storageRef: string;
  actualDurationSec: number;
  extendIncludesSource: boolean;
  hasAudio: boolean;
}

/**
 * Generates or resumes a single video clip via fal.ai Queue API.
 * If clip.fal_job_handle is already stored in SQLite, resumes polling that handle
 * and NEVER submits a duplicate paid request.
 */
export async function generateOrResumeVideoClip(params: {
  clip: VideoClipRow;
  orientation: AspectRatio;
  sourceImageUrl?: string | null;
  sourceClipVideoUrl?: string | null;
  characterReferenceUrls?: string[] | null;
  sfxPrompt?: string | null;
  sfxEnabled?: boolean;
  wantNativeAudio?: boolean;
  prevRawDurationSec?: number;
  abortSignal?: AbortSignal;
  onQueued?: (info: { jobHandle: string; externalRequestId: string; endpointId: string }) => void;
  onStatusUpdate?: (status: 'queued' | 'processing') => void;
  ops?: Partial<VideoProviderOps>;
  pollIntervalMs?: number;
}): Promise<ExecutedVideoClipResult> {
  const ops: VideoProviderOps = { ...DEFAULT_PROVIDER_OPS, ...params.ops };
  const pollIntervalMs = params.pollIntervalMs ?? POLL_INTERVAL_MS;
  const { clip } = params;

  if (!params.ops?.submitJob && !getSharedFalApiKey()) {
    throw new Error('FAL_API_KEY_MISSING');
  }

  const hasSourceImage = Boolean(params.sourceImageUrl && params.sourceImageUrl.trim());
  const charRefUrls = (params.characterReferenceUrls ?? [])
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter(Boolean);
  const hasCharacterRefs =
    clip.tier !== 'lite' && clip.kind === 'generate' && charRefUrls.length > 0;
  const endpointId = resolveVideoFalEndpoint(
    clip.tier,
    clip.kind,
    hasSourceImage,
    hasCharacterRefs,
  );

  const { result } = await globalAiLimiter.run('video', async () => {
    let jobHandle = (clip.fal_job_handle || '').trim();
    let externalRequestId = (clip.fal_request_id || '').trim();

    if (!jobHandle) {
      if (params.abortSignal?.aborted) {
        throw new Error('JOB_ABORTED_BY_USER');
      }
      const input = buildFalVideoInput({
        tier: clip.tier,
        kind: clip.kind,
        prompt: clip.prompt,
        durationSeconds: clip.requested_seconds,
        orientation: params.orientation,
        sourceImageUrl: params.sourceImageUrl,
        sourceClipVideoUrl: params.sourceClipVideoUrl,
        characterReferenceUrls: hasCharacterRefs ? charRefUrls : undefined,
        sfxPrompt: params.sfxPrompt,
        sfxEnabled: params.sfxEnabled,
        wantNativeAudio: params.wantNativeAudio,
      });

      const submitRes = await ops.submitJob({
        endpointId,
        modelId: clip.model,
        maxSeconds: clip.billed_seconds,
        input,
        signal: params.abortSignal,
      });

      jobHandle = submitRes.jobHandle;
      externalRequestId = submitRes.externalRequestId;
      params.onQueued?.({
        jobHandle,
        externalRequestId,
        endpointId,
      });
    } else {
      params.onStatusUpdate?.(clip.status === 'processing' ? 'processing' : 'queued');
    }

    const startedWait = Date.now();
    let transientErrors = 0;
    let lastStatus: 'queued' | 'processing' | null = null;
    let completed: FalVideoPollResult | null = null;

    while (Date.now() - startedWait < MAX_POLL_WAIT_MS) {
      if (params.abortSignal?.aborted) {
        void ops.cancelJob(jobHandle);
        throw new Error('JOB_ABORTED_BY_USER');
      }

      let poll: FalVideoPollResult;
      try {
        poll = await ops.pollJob(jobHandle, params.abortSignal);
      } catch (pollErr) {
        if (params.abortSignal?.aborted) {
          void ops.cancelJob(jobHandle);
          throw new Error('JOB_ABORTED_BY_USER');
        }
        transientErrors += 1;
        if (transientErrors >= MAX_CONSECUTIVE_TRANSIENT_POLL_ERRORS) {
          throw pollErr;
        }
        await sleepAbortable(pollIntervalMs, params.abortSignal);
        continue;
      }

      if (poll.status === 'queued' || poll.status === 'processing') {
        transientErrors = 0;
        if (poll.status !== lastStatus) {
          lastStatus = poll.status;
          params.onStatusUpdate?.(poll.status);
        }
        await sleepAbortable(pollIntervalMs, params.abortSignal);
        continue;
      }

      if (poll.status === 'failed') {
        if (poll.transientError && transientErrors < MAX_CONSECUTIVE_TRANSIENT_POLL_ERRORS) {
          transientErrors += 1;
          await sleepAbortable(pollIntervalMs, params.abortSignal);
          continue;
        }
        throw new Error(poll.errorMessage || 'FAL_VIDEO_GENERATION_FAILED');
      }

      if (poll.status === 'completed') {
        completed = poll;
        break;
      }
    }

    if (!completed || !completed.videoUrl) {
      throw new Error('FAL_VIDEO_POLL_TIMEOUT');
    }

    const buf = await ops.downloadVideoBuffer(completed.videoUrl, params.abortSignal);
    if (!buf || buf.length < 4096) {
      throw new Error('FAL_VIDEO_EMPTY_OUTPUT');
    }

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-fal-clip-'));
    const tmpFile = path.join(tmpDir, `clip_${clip.clip_index}_${crypto.randomUUID().slice(0, 8)}.mp4`);
    try {
      await fsp.writeFile(tmpFile, buf);
      const probe = await ops.probeVideoFile(tmpFile);
      if (!probe || !probe.hasVideo || probe.durationSec < 0.2) {
        throw new Error('FAL_VIDEO_INVALID_MEDIA');
      }

      const actualDurationSec = Number(
        (probe.durationSec > 0 ? probe.durationSec : completed.durationSec ?? clip.requested_seconds).toFixed(3),
      );
      const extendIncludesSource = detectExtendIncludesSource({
        kind: clip.kind,
        actualDurationSec,
        prevRawDurationSec: params.prevRawDurationSec ?? 0,
        requestedSeconds: clip.requested_seconds,
      });

      const storagePath = `projects/${clip.project_id}/clips/clip_${clip.clip_index}_${Date.now()}.mp4`;
      const storageRef = await ops.saveClipFile(storagePath, tmpFile);

      return {
        jobHandle,
        externalRequestId,
        storageRef,
        actualDurationSec,
        extendIncludesSource,
        hasAudio: probe.hasAudio,
      };
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  return result;
}
