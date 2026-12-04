import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  clampLipSyncMaxSeconds,
  getLipSyncCreditsPerSec,
  getLipSyncModelSpec,
  LIPSYNC_MODELS,
  normalizeLipSyncModelId,
  type LipSyncModelId,
} from '../../src/shared/lipsyncModels.ts';
import type { AspectRatio, LipSyncCatalogConfig } from '../../src/shared/types.ts';
import { getLipSyncDefaultModelId, getLipSyncMaxClipSeconds, getPriceMap } from '../db.ts';
import { saveGeneratedAudioToStorage, saveGeneratedVideoToStorage } from '../store/supabaseStore.ts';
import { BUCKETS, deleteStorageObjects, resolveSignedUrl } from '../supabase.ts';
import { assertSafeFalMediaUrl, FalLipSyncProvider } from './falProvider.ts';
import { inspectCharacterImageForLipSync } from './safety.ts';
import type { LipSyncProvider, LipSyncSceneOutcome } from './types.ts';

const execFileAsync = promisify(execFile);

const falProvider = new FalLipSyncProvider();

export function getLipSyncProviderName(): string {
  const configured = (process.env.LIPSYNC_PROVIDER || 'fal').trim().toLowerCase();
  if (!configured) return 'fal';
  return configured;
}

export function getLipSyncProvider(): LipSyncProvider {
  const name = getLipSyncProviderName();
  if (name === 'fal') {
    return falProvider;
  }
  throw new Error(`Unsupported LIPSYNC_PROVIDER: ${name}`);
}

export function isLipSyncConfigured(): boolean {
  try {
    return getLipSyncProvider().isConfigured();
  } catch {
    return false;
  }
}

export function getLipSyncCatalogConfig(opts?: {
  includeWholesale?: boolean;
  unitCosts?: Record<string, number>;
}): LipSyncCatalogConfig {
  const prices = getPriceMap();
  const maxClipSeconds = getLipSyncMaxClipSeconds();
  const defaultModelId = getLipSyncDefaultModelId();
  return {
    configured: isLipSyncConfigured(),
    provider: getLipSyncProviderName(),
    default_model_id: defaultModelId,
    max_clip_seconds: maxClipSeconds,
    models: LIPSYNC_MODELS.map((m) => ({
      ...m,
      credits_per_sec: getLipSyncCreditsPerSec(m.id, prices),
      ...(opts?.includeWholesale
        ? {
            wholesale_usd_per_sec:
              typeof opts.unitCosts?.[m.costSettingKey] === 'number'
                ? opts.unitCosts[m.costSettingKey]
                : m.defaultWholesaleUsdPerSec,
          }
        : {}),
    })),
  };
}

async function downloadRemoteBuffer(urlOrRef: string, timeoutMs = 45_000): Promise<{
  buffer: Buffer;
  contentType: string;
}> {
  const resolved = urlOrRef.startsWith('storage://')
    ? await resolveSignedUrl(urlOrRef, 3600)
    : urlOrRef;

  const res = await fetch(resolved, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) for ${resolved.slice(0, 80)}`);
  }
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const arrayBuf = await res.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuf),
    contentType,
  };
}

async function trimWavAudioBuffer(wavBuffer: Buffer, maxSeconds: number): Promise<Buffer> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reely-lip-aud-'));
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
    return await fs.readFile(outPath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function validateMp4Buffer(mp4Buffer: Buffer): Promise<{ valid: boolean; durationSec: number }> {
  if (mp4Buffer.length < 4096) {
    return { valid: false, durationSec: 0 };
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reely-lip-vid-'));
  const vidPath = path.join(tmpDir, 'clip.mp4');
  try {
    await fs.writeFile(vidPath, mp4Buffer);
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', vidPath],
      { timeout: 15_000 },
    );
    const parsed = JSON.parse(stdout || '{}') as {
      streams?: Array<{ codec_type?: string }>;
      format?: { duration?: string };
    };
    const hasVideo = Boolean(parsed.streams?.some((s) => s.codec_type === 'video'));
    const durationSec = Number(parsed.format?.duration || 0);
    return {
      valid: hasVideo && Number.isFinite(durationSec) && durationSec > 0.2,
      durationSec: Number.isFinite(durationSec) ? durationSec : 0,
    };
  } catch {
    return { valid: false, durationSec: 0 };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('USER_STOPPED'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error('USER_STOPPED'));
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatReadableFallbackReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'LIPSYNC_API_KEY_MISSING') {
    return 'Lip sync provider key is not configured yet.';
  }
  if (msg === 'USER_STOPPED' || msg.includes('abort')) {
    return 'Cancelled before lip-sync clip completed.';
  }
  if (msg.includes('fal_submit_http_401') || msg.includes('fal_submit_http_403')) {
    return 'Lip sync API key rejected by fal.ai.';
  }
  if (msg.includes('fal_submit_http_429') || msg.includes('429')) {
    return 'Lip sync provider is temporarily busy (rate limit).';
  }
  if (msg.includes('fal_submit_http_422')) {
    return 'Scene portrait or audio could not be processed by lip-sync model.';
  }
  if (msg.includes('timeout')) {
    return 'Lip sync generation timed out; kept animated still scene.';
  }
  return msg.length > 140 ? `${msg.slice(0, 137)}...` : msg;
}

export async function runLipSyncForScene(params: {
  projectId: string;
  sceneId: string;
  imageRef: string;
  audioRef: string;
  aspectRatio: AspectRatio;
  speechDurationMs: number;
  modelId: LipSyncModelId;
  maxClipSeconds?: number;
  prompt?: string;
  signal?: AbortSignal;
  onStatusUpdate?: (status: 'queued' | 'processing') => void;
}): Promise<LipSyncSceneOutcome> {
  const modelId = normalizeLipSyncModelId(params.modelId);
  const spec = getLipSyncModelSpec(modelId);
  const maxClipSec = clampLipSyncMaxSeconds(params.maxClipSeconds ?? getLipSyncMaxClipSeconds());
  const requestedSec = Math.min(
    maxClipSec,
    Math.max(1, Math.ceil((params.speechDurationMs || 4000) / 1000)),
  );

  let provider: LipSyncProvider;
  try {
    provider = getLipSyncProvider();
  } catch (err) {
    return {
      ok: false,
      modelId,
      costUsd: 0,
      fallbackReason: formatReadableFallbackReason(err),
    };
  }

  if (!provider.isConfigured()) {
    return {
      ok: false,
      modelId,
      costUsd: 0,
      fallbackReason: 'Lip sync API key (LIPSYNC_API_KEY) is not configured.',
    };
  }

  if (!params.imageRef || !params.audioRef) {
    return {
      ok: false,
      modelId,
      costUsd: 0,
      fallbackReason: 'Scene visual or voice audio is missing.',
    };
  }

  let tempTrimmedAudioRef: string | null = null;

  try {
    // 1. Download scene image & run safety / face-usability check
    const imgData = await downloadRemoteBuffer(params.imageRef, 30_000);
    const safety = await inspectCharacterImageForLipSync({
      imageBuffer: imgData.buffer,
      mimeType: imgData.contentType.startsWith('image/') ? imgData.contentType : 'image/jpeg',
    });

    if (!safety.allowed) {
      return {
        ok: false,
        modelId,
        costUsd: 0,
        fallbackReason: safety.reason,
      };
    }

    // 2. Prepare signed image URL + capped audio URL (trim WAV if longer than maxClipSec)
    const imageUrl = params.imageRef.startsWith('storage://')
      ? await resolveSignedUrl(params.imageRef, 3600)
      : params.imageRef;

    let audioRefToSign = params.audioRef;
    const rawSpeechSec = (params.speechDurationMs || 0) / 1000;
    if (rawSpeechSec > maxClipSec + 0.35) {
      const audData = await downloadRemoteBuffer(params.audioRef, 30_000);
      const trimmedBuf = await trimWavAudioBuffer(audData.buffer, maxClipSec);
      const tempPath = `temp/lipsync_audio_${params.sceneId}_${crypto.randomUUID()}.wav`;
      tempTrimmedAudioRef = await saveGeneratedAudioToStorage(tempPath, trimmedBuf);
      audioRefToSign = tempTrimmedAudioRef;
    }

    const audioUrl = audioRefToSign.startsWith('storage://')
      ? await resolveSignedUrl(audioRefToSign, 3600)
      : audioRefToSign;

    // 3. Submit + poll with 1 automatic retry on transient failure
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (params.signal?.aborted) {
        throw new Error('USER_STOPPED');
      }

      let activeJobId: string | null = null;
      try {
        params.onStatusUpdate?.('queued');
        const submitted = await provider.submit(
          {
            imageUrl,
            audioUrl,
            aspectRatio: params.aspectRatio,
            maxSeconds: requestedSec,
            modelId: spec.id,
            prompt: params.prompt,
          },
          params.signal,
        );
        activeJobId = submitted.jobId;

        const deadline = Date.now() + 240_000; // 4 minutes max per talking scene clip
        let pollDelayMs = 2_500;
        let lastNotified: 'queued' | 'processing' = 'queued';

        while (Date.now() < deadline) {
          if (params.signal?.aborted) {
            await provider.cancel(submitted.jobId);
            throw new Error('USER_STOPPED');
          }

          await sleep(pollDelayMs, params.signal);
          pollDelayMs = Math.min(7_000, Math.round(pollDelayMs * 1.25));

          const pollRes = await provider.poll(submitted.jobId, params.signal);
          if (pollRes.status === 'processing' && lastNotified !== 'processing') {
            lastNotified = 'processing';
            params.onStatusUpdate?.('processing');
          }

          if (pollRes.status === 'completed' && pollRes.videoUrl) {
            const safeUrl = assertSafeFalMediaUrl(pollRes.videoUrl);
            const downloaded = await downloadRemoteBuffer(safeUrl, 90_000);
            const check = await validateMp4Buffer(downloaded.buffer);
            if (!check.valid) {
              throw new Error('Provider returned an invalid MP4 video clip.');
            }

            const storagePath = `projects/${params.projectId}/lipsync_${params.sceneId}_${Date.now()}.mp4`;
            const storageRef = await saveGeneratedVideoToStorage(storagePath, downloaded.buffer);
            const durationSec = Number((check.durationSec || pollRes.durationSec || requestedSec).toFixed(2));
            const costUsd = Number(
              (pollRes.costUsdEstimate ?? durationSec * spec.defaultWholesaleUsdPerSec).toFixed(4),
            );

            return {
              ok: true,
              storageRef,
              durationSec,
              costUsd,
              modelId,
              externalRequestId: submitted.externalRequestId,
            };
          }

          if (pollRes.status === 'failed') {
            const err = new Error(pollRes.errorMessage || 'Lip sync job failed.') as Error & {
              transient?: boolean;
            };
            err.transient = Boolean(pollRes.transientError);
            throw err;
          }
        }

        await provider.cancel(submitted.jobId);
        const timeoutErr = new Error('Lip sync job timed out.') as Error & { transient?: boolean };
        timeoutErr.transient = true;
        throw timeoutErr;
      } catch (attemptErr) {
        if (activeJobId && params.signal?.aborted) {
          await provider.cancel(activeJobId);
        }
        lastError = attemptErr;
        const msg = attemptErr instanceof Error ? attemptErr.message : String(attemptErr);
        const isTransient = Boolean((attemptErr as { transient?: boolean })?.transient);
        if (msg === 'USER_STOPPED' || !isTransient || attempt >= 2) {
          break;
        }
        console.warn(`[lipsync] attempt ${attempt} failed transiently for scene ${params.sceneId}, retrying:`, msg);
        await sleep(2_000, params.signal);
      }
    }

    return {
      ok: false,
      modelId,
      costUsd: 0,
      fallbackReason: formatReadableFallbackReason(lastError),
    };
  } catch (err) {
    return {
      ok: false,
      modelId,
      costUsd: 0,
      fallbackReason: formatReadableFallbackReason(err),
    };
  } finally {
    if (tempTrimmedAudioRef) {
      await deleteStorageObjects([tempTrimmedAudioRef]).catch(() => {});
    }
  }
}
