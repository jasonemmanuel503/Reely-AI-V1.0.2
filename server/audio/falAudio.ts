import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WordTimestamp } from '../../src/shared/types.ts';
import { FAL_ELEVEN_V3_PRESET_SET } from '../../src/shared/videoPricing.ts';
import {
  getCachedSfxEntry,
  getVideoPricingSettings,
  saveCachedSfxEntry,
} from '../db.ts';
import {
  ensureValidWavBuffer,
  parseWavInfo,
  probeAudioDurationMsWithFfprobe,
  timeStretchWav,
  type AllowedMime,
} from '../mediaValidate.ts';
import { saveGeneratedAudioToStorage } from '../store/supabaseStore.ts';
import {
  assertSafeFalControlUrl,
  assertSafeFalMediaUrl,
  decodeFalQueueHandle,
  getSharedFalApiKey,
  isTransientFalHttpStatus,
  submitFalQueueJob,
} from '../video/falClient.ts';
import type {
  PremiumVoiceProvider,
  SynthesizeVoiceRequest,
  SynthesizeVoiceResult,
} from './voiceProvider.ts';

const execFileAsync = promisify(execFile);

export const ELEVEN_V3_ENDPOINT_ID = 'fal-ai/elevenlabs/tts/eleven-v3';
export const ELEVEN_SFX_ENDPOINT_ID = 'fal-ai/elevenlabs/sound-effects/v2';

export const ELEVEN_V3_WHOLESALE_USD_PER_1K_CHARS = 0.1;
export const ELEVEN_SFX_WHOLESALE_USD_PER_SEC = 0.002;

const MAX_ELEVEN_V3_TEXT_CHARS = 4500;
const MAX_SFX_PROMPT_CHARS = 450;
const MIN_SFX_DURATION_S = 0.5;
const MAX_SFX_DURATION_S = 22;
const DEFAULT_POLL_INTERVAL_MS = 1200;
const DEFAULT_POLL_TIMEOUT_MS = 120_000;

export function isFalAudioMockEnabled(): boolean {
  return process.env.FAL_AUDIO_MOCK === '1' || process.env.FAL_AUDIO_MOCK === 'true';
}

export function estimateElevenV3WholesaleUsd(characterCount: number): number {
  const safeChars = Math.max(0, characterCount);
  return Number(((safeChars / 1000) * ELEVEN_V3_WHOLESALE_USD_PER_1K_CHARS).toFixed(6));
}

export function estimateSfxWholesaleUsd(durationSeconds: number): number {
  const clamped = Math.max(MIN_SFX_DURATION_S, Math.min(MAX_SFX_DURATION_S, durationSeconds));
  return Number((clamped * ELEVEN_SFX_WHOLESALE_USD_PER_SEC).toFixed(6));
}

export function buildSfxCacheKey(prompt: string, durationSeconds: number): string {
  const normalizedPrompt = prompt.trim().replace(/\s+/g, ' ').toLowerCase();
  const clampedDuration = Math.max(
    MIN_SFX_DURATION_S,
    Math.min(MAX_SFX_DURATION_S, Number.isFinite(durationSeconds) ? durationSeconds : 4),
  );
  return crypto
    .createHash('sha256')
    .update(`${normalizedPrompt}|${clampedDuration.toFixed(1)}`)
    .digest('hex');
}

export function normalizeSfxPrompt(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').slice(0, MAX_SFX_PROMPT_CHARS);
}

export function clampSfxDurationSeconds(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 3;
  return Number(Math.max(MIN_SFX_DURATION_S, Math.min(MAX_SFX_DURATION_S, raw)).toFixed(1));
}

export function chunkTextForElevenV3(text: string, maxChars = MAX_ELEVEN_V3_TEXT_CHARS): string[] {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const chunks: string[] = [];
  let remaining = cleaned;

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let splitIdx = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('; '),
    );
    if (splitIdx < Math.floor(maxChars * 0.4)) {
      splitIdx = window.lastIndexOf(' ');
    }
    if (splitIdx <= 0) {
      splitIdx = maxChars;
    } else {
      splitIdx += 1;
    }
    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

function toMsFromTimestampNumber(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return Math.round(val * 1000);
}

/**
 * Defensively parses fal Eleven v3 timestamps array when present.
 * Returns null cleanly when absent or unrecognized so the caller falls back
 * to the existing duration-proportional word estimation.
 */
export function parseFalElevenV3Timestamps(rawTimestamps: unknown): WordTimestamp[] | null {
  if (!Array.isArray(rawTimestamps) || rawTimestamps.length === 0) {
    return null;
  }

  const parsed: WordTimestamp[] = [];
  for (const entry of rawTimestamps) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;

    // Case 1: word-level objects { word/text, start/start_time/start_ms, end/end_time/end_ms }
    const rawWord =
      typeof obj.word === 'string'
        ? obj.word
        : typeof obj.text === 'string'
          ? obj.text
          : null;
    if (rawWord && rawWord.trim()) {
      const startMs =
        typeof obj.start_ms === 'number' && Number.isFinite(obj.start_ms)
          ? Math.max(0, Math.round(obj.start_ms))
          : toMsFromTimestampNumber(obj.start ?? obj.start_time ?? obj.start_seconds);
      const endMs =
        typeof obj.end_ms === 'number' && Number.isFinite(obj.end_ms)
          ? Math.max(0, Math.round(obj.end_ms))
          : toMsFromTimestampNumber(obj.end ?? obj.end_time ?? obj.end_seconds);
      if (startMs !== null && endMs !== null && endMs >= startMs) {
        parsed.push({
          word: rawWord.trim(),
          start_ms: startMs,
          end_ms: Math.max(startMs + 20, endMs),
        });
      }
      continue;
    }

    // Case 2: ElevenLabs character alignment object inside timestamps array
    if (
      Array.isArray(obj.characters) &&
      Array.isArray(obj.character_start_times_seconds) &&
      Array.isArray(obj.character_end_times_seconds)
    ) {
      const chars = obj.characters as unknown[];
      const starts = obj.character_start_times_seconds as unknown[];
      const ends = obj.character_end_times_seconds as unknown[];
      let currentWord = '';
      let wordStartSec: number | null = null;
      let wordEndSec: number | null = null;

      for (let i = 0; i < chars.length; i++) {
        const ch = typeof chars[i] === 'string' ? (chars[i] as string) : '';
        const st = typeof starts[i] === 'number' ? (starts[i] as number) : null;
        const en = typeof ends[i] === 'number' ? (ends[i] as number) : null;
        if (/\s/.test(ch)) {
          if (currentWord && wordStartSec !== null && wordEndSec !== null) {
            parsed.push({
              word: currentWord,
              start_ms: Math.max(0, Math.round(wordStartSec * 1000)),
              end_ms: Math.max(Math.round(wordStartSec * 1000) + 20, Math.round(wordEndSec * 1000)),
            });
          }
          currentWord = '';
          wordStartSec = null;
          wordEndSec = null;
        } else if (ch) {
          if (!currentWord) wordStartSec = st;
          currentWord += ch;
          if (en !== null) wordEndSec = en;
        }
      }
      if (currentWord && wordStartSec !== null && wordEndSec !== null) {
        parsed.push({
          word: currentWord,
          start_ms: Math.max(0, Math.round(wordStartSec * 1000)),
          end_ms: Math.max(Math.round(wordStartSec * 1000) + 20, Math.round(wordEndSec * 1000)),
        });
      }
    }
  }

  return parsed.length > 0 ? parsed : null;
}

export function buildMockSpeechWavBuffer(durationSec = 2.0): Buffer {
  const sampleRate = 24000;
  const clampedSec = Math.max(0.5, Math.min(22, durationSec));
  const numSamples = Math.max(12000, Math.round(sampleRate * clampedSec));
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    // Low-amplitude 220Hz tone modulated softly so real waveform & ffprobe succeed
    const sample = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 2400);
    pcm.writeInt16LE(sample, i * 2);
  }
  return ensureValidWavBuffer(pcm, sampleRate, 1, 16);
}

export function buildMockWordTimings(text: string, durationMs: number): WordTimestamp[] | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const safeDur = Math.max(300, durationMs);
  const step = safeDur / words.length;
  return words.map((word, idx) => ({
    word,
    start_ms: Math.round(idx * step),
    end_ms: Math.round((idx + 1) * step),
  }));
}

export async function transcodeAudioBufferToPipelineWav(
  inputBuf: Buffer,
  inputExt = '.mp3',
): Promise<Buffer> {
  // Fast-path when already valid 24kHz mono 16-bit WAV
  const existing = parseWavInfo(inputBuf);
  if (
    existing &&
    existing.sampleRate === 24000 &&
    existing.numChannels === 1 &&
    existing.bitsPerSample === 16
  ) {
    return inputBuf;
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-audio-conv-'));
  const inPath = path.join(tmpDir, `in${inputExt}`);
  const outPath = path.join(tmpDir, 'out.wav');
  try {
    await fsp.writeFile(inPath, inputBuf);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inPath,
        '-ac',
        '1',
        '-ar',
        '24000',
        '-acodec',
        'pcm_s16le',
        outPath,
      ],
      { timeout: 30_000 },
    );
    const wavRaw = await fsp.readFile(outPath);
    return ensureValidWavBuffer(wavRaw, 24000, 1, 16);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function mergePcmWavBuffers(wavBuffers: Buffer[]): Buffer {
  if (wavBuffers.length === 0) {
    return buildMockSpeechWavBuffer(0.5);
  }
  if (wavBuffers.length === 1) {
    return ensureValidWavBuffer(wavBuffers[0], 24000, 1, 16);
  }

  const pcmChunks: Buffer[] = [];
  for (const buf of wavBuffers) {
    const info = parseWavInfo(buf);
    if (info) {
      pcmChunks.push(buf.subarray(info.dataOffset, info.dataOffset + info.dataLength));
    } else if (buf.length > 44) {
      pcmChunks.push(buf.subarray(44));
    }
  }
  return ensureValidWavBuffer(Buffer.concat(pcmChunks), 24000, 1, 16);
}

export interface FalAudioTransport {
  runQueueJson(params: {
    endpointId: string;
    modelId: string;
    input: Record<string, unknown>;
    abortSignal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  downloadMedia(url: string, abortSignal?: AbortSignal): Promise<{ buffer: Buffer; mime: AllowedMime }>;
}

async function pollGenericFalQueueResult(
  jobHandle: string,
  abortSignal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const apiKey = getSharedFalApiKey();
  if (!apiKey) {
    throw new Error('FAL_API_KEY_MISSING');
  }

  const handle = decodeFalQueueHandle(jobHandle);
  const startedAt = Date.now();

  while (Date.now() - startedAt < DEFAULT_POLL_TIMEOUT_MS) {
    if (abortSignal?.aborted) {
      throw abortSignal.reason ?? new Error('ABORTED');
    }

    const statusRes = await fetch(`${assertSafeFalControlUrl(handle.statusUrl)}?logs=0`, {
      method: 'GET',
      headers: {
        Authorization: `Key ${apiKey}`,
        Accept: 'application/json',
      },
      signal: abortSignal,
    });

    if (!statusRes.ok) {
      const errText = await statusRes.text().catch(() => '');
      const err = new Error(
        `fal_audio_status_http_${statusRes.status}:${errText.slice(0, 180)}`,
      ) as Error & { transient?: boolean };
      err.transient = isTransientFalHttpStatus(statusRes.status);
      throw err;
    }

    const statusPayload = (await statusRes.json()) as {
      status?: string;
      error?: string;
    };
    const falStatus = String(statusPayload.status || '').toUpperCase();

    if (falStatus === 'IN_QUEUE' || falStatus === 'IN_PROGRESS') {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, DEFAULT_POLL_INTERVAL_MS);
        if (abortSignal) {
          const onAbort = () => {
            clearTimeout(timer);
            reject(abortSignal.reason ?? new Error('ABORTED'));
          };
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }
      });
      continue;
    }

    if (falStatus !== 'COMPLETED') {
      const err = new Error(
        statusPayload.error || `fal_audio_failed:${falStatus || 'UNKNOWN'}`,
      ) as Error & { transient?: boolean };
      err.transient = falStatus === '' || falStatus === 'FAILED';
      throw err;
    }

    const resultRes = await fetch(assertSafeFalControlUrl(handle.responseUrl), {
      method: 'GET',
      headers: {
        Authorization: `Key ${apiKey}`,
        Accept: 'application/json',
      },
      signal: abortSignal,
    });

    if (!resultRes.ok) {
      const errText = await resultRes.text().catch(() => '');
      const err = new Error(
        `fal_audio_result_http_${resultRes.status}:${errText.slice(0, 180)}`,
      ) as Error & { transient?: boolean };
      err.transient = isTransientFalHttpStatus(resultRes.status);
      throw err;
    }

    return (await resultRes.json()) as Record<string, unknown>;
  }

  const err = new Error('fal_audio_poll_timeout') as Error & { transient?: boolean };
  err.transient = true;
  throw err;
}

export const defaultFalAudioTransport: FalAudioTransport = {
  async runQueueJson(params) {
    const submitted = await submitFalQueueJob({
      endpointId: params.endpointId,
      modelId: params.modelId,
      maxSeconds: 60,
      input: params.input,
      signal: params.abortSignal,
    });
    return pollGenericFalQueueResult(submitted.jobHandle, params.abortSignal);
  },

  async downloadMedia(rawUrl, abortSignal) {
    const safeUrl = assertSafeFalMediaUrl(rawUrl);
    const res = await fetch(safeUrl, { method: 'GET', signal: abortSignal });
    if (!res.ok) {
      const err = new Error(`fal_audio_download_http_${res.status}`) as Error & {
        transient?: boolean;
      };
      err.transient = isTransientFalHttpStatus(res.status);
      throw err;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const mime: AllowedMime = ct.includes('wav')
      ? 'audio/wav'
      : ct.includes('mp4') || ct.includes('m4a')
        ? 'audio/mp4'
        : ct.includes('ogg')
          ? 'audio/ogg'
          : 'audio/mpeg';
    return { buffer: buf, mime };
  },
};

async function withAudioRetries<T>(
  fn: (attempt: number) => Promise<T>,
  opts: { maxAttempts?: number; abortSignal?: AbortSignal } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.abortSignal?.aborted) {
      throw opts.abortSignal.reason ?? new Error('ABORTED');
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const e = err as { transient?: boolean; message?: string };
      const isTransient =
        Boolean(e?.transient) ||
        /timeout|network|ECONNRESET|429|500|502|503|504/i.test(String(e?.message || err));
      if (attempt >= maxAttempts || !isTransient || opts.abortSignal?.aborted) {
        throw err;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 600 * attempt));
    }
  }
  throw lastError;
}

export class FalElevenV3VoiceProvider implements PremiumVoiceProvider {
  readonly id = 'eleven_v3';
  readonly modelId = ELEVEN_V3_ENDPOINT_ID;
  private readonly transport: FalAudioTransport;

  constructor(transport: FalAudioTransport = defaultFalAudioTransport) {
    this.transport = transport;
  }

  async synthesize(request: SynthesizeVoiceRequest): Promise<SynthesizeVoiceResult> {
    const trimmed = request.text.trim();
    if (!trimmed) {
      throw new Error('eleven_v3_empty_text');
    }
    if (!FAL_ELEVEN_V3_PRESET_SET.has(request.providerVoiceId)) {
      throw new Error(`eleven_v3_invalid_voice:${request.providerVoiceId}`);
    }

    const chunks = chunkTextForElevenV3(trimmed);
    const totalChars = chunks.reduce((sum, c) => sum + c.length, 0);
    const speed = Math.max(0.85, Math.min(1.15, Number(request.speed ?? 1.0) || 1.0));
    const stability = Math.max(0, Math.min(1, Number(request.stability ?? 0.5)));

    if (isFalAudioMockEnabled()) {
      const words = trimmed.split(/\s+/).filter(Boolean).length;
      const mockSec = Math.max(1.2, Math.min(20, (words / 2.6) / speed));
      const wavBuffer = buildMockSpeechWavBuffer(mockSec);
      const probed = await probeAudioDurationMsWithFfprobe(wavBuffer, 'audio/wav');
      const durationMs = probed ?? Math.round(mockSec * 1000);
      return {
        wavBuffer,
        durationMs,
        wordTimings: buildMockWordTimings(trimmed, durationMs),
        charactersBilled: totalChars,
        estimatedWholesaleUsd: estimateElevenV3WholesaleUsd(totalChars),
        modelId: this.modelId,
      };
    }

    const chunkWavs: Buffer[] = [];
    const mergedTimings: WordTimestamp[] = [];
    let hasAllChunkTimings = true;
    let offsetMs = 0;

    for (const chunkText of chunks) {
      const { wavBuf, chunkDurationMs, chunkTimings } = await withAudioRetries(
        async () => {
          const payload: Record<string, unknown> = {
            text: chunkText,
            voice: request.providerVoiceId,
            stability,
            timestamps: true,
            apply_text_normalization: 'auto',
            output_format: 'mp3_44100_128',
            enable_safety_checker: true,
          };
          if (request.languageCode && request.languageCode.trim()) {
            payload.language_code = request.languageCode.trim().toLowerCase();
          }

          const result = await this.transport.runQueueJson({
            endpointId: ELEVEN_V3_ENDPOINT_ID,
            modelId: ELEVEN_V3_ENDPOINT_ID,
            input: payload,
            abortSignal: request.abortSignal,
          });

          const audioObj = result.audio as { url?: unknown } | undefined;
          const rawUrl = typeof audioObj?.url === 'string' ? audioObj.url : '';
          if (!rawUrl) {
            const err = new Error('eleven_v3_missing_audio_url') as Error & {
              transient?: boolean;
            };
            err.transient = true;
            throw err;
          }

          const downloaded = await this.transport.downloadMedia(rawUrl, request.abortSignal);
          const inputExt =
            downloaded.mime === 'audio/wav'
              ? '.wav'
              : downloaded.mime === 'audio/mp4'
                ? '.m4a'
                : downloaded.mime === 'audio/ogg'
                  ? '.ogg'
                  : '.mp3';
          let wavBuf = await transcodeAudioBufferToPipelineWav(downloaded.buffer, inputExt);

          if (Math.abs(speed - 1.0) >= 0.01) {
            const stretched = timeStretchWav(wavBuf, speed);
            wavBuf = stretched.buffer;
          }

          const probedDurationMs = await probeAudioDurationMsWithFfprobe(wavBuf, 'audio/wav');
          const parsedWav = parseWavInfo(wavBuf);
          const chunkDurationMs = probedDurationMs ?? parsedWav?.durationMs ?? 2000;

          let chunkTimings = parseFalElevenV3Timestamps(result.timestamps);
          if (chunkTimings && Math.abs(speed - 1.0) >= 0.01) {
            chunkTimings = chunkTimings.map((wt) => ({
              word: wt.word,
              start_ms: Math.round(wt.start_ms / speed),
              end_ms: Math.max(Math.round(wt.start_ms / speed) + 20, Math.round(wt.end_ms / speed)),
            }));
          }

          return { wavBuf, chunkDurationMs, chunkTimings };
        },
        { maxAttempts: 3, abortSignal: request.abortSignal },
      );

      chunkWavs.push(wavBuf);
      if (chunkTimings && hasAllChunkTimings) {
        for (const wt of chunkTimings) {
          mergedTimings.push({
            word: wt.word,
            start_ms: offsetMs + wt.start_ms,
            end_ms: offsetMs + wt.end_ms,
          });
        }
      } else {
        hasAllChunkTimings = false;
      }
      offsetMs += chunkDurationMs;
    }

    const finalWav = mergePcmWavBuffers(chunkWavs);
    const finalProbed = await probeAudioDurationMsWithFfprobe(finalWav, 'audio/wav');
    const finalParsed = parseWavInfo(finalWav);
    const totalDurationMs = finalProbed ?? finalParsed?.durationMs ?? Math.max(500, offsetMs);

    return {
      wavBuffer: finalWav,
      durationMs: totalDurationMs,
      wordTimings: hasAllChunkTimings && mergedTimings.length > 0 ? mergedTimings : null,
      charactersBilled: totalChars,
      estimatedWholesaleUsd: estimateElevenV3WholesaleUsd(totalChars),
      modelId: this.modelId,
    };
  }
}

export const defaultElevenV3VoiceProvider = new FalElevenV3VoiceProvider();

export interface GenerateSfxResult {
  storageRef: string;
  durationMs: number;
  cacheHit: boolean;
  cacheKey: string;
  estimatedWholesaleUsd: number;
  modelId: string;
}

export async function generateFalSoundEffect(params: {
  prompt: string;
  durationSeconds: number;
  abortSignal?: AbortSignal;
  transport?: FalAudioTransport;
  skipCache?: boolean;
  saveAudioFn?: (storagePath: string, wavBuffer: Buffer) => Promise<string>;
}): Promise<GenerateSfxResult> {
  const prompt = normalizeSfxPrompt(params.prompt);
  if (!prompt) {
    throw new Error('sfx_empty_prompt');
  }
  const durationSeconds = clampSfxDurationSeconds(params.durationSeconds);
  const cacheKey = buildSfxCacheKey(prompt, durationSeconds);

  if (!params.skipCache) {
    const cached = getCachedSfxEntry(cacheKey);
    if (cached && cached.storage_ref) {
      return {
        storageRef: cached.storage_ref,
        durationMs: cached.duration_ms || Math.round(durationSeconds * 1000),
        cacheHit: true,
        cacheKey,
        estimatedWholesaleUsd: 0,
        modelId: ELEVEN_SFX_ENDPOINT_ID,
      };
    }
  }

  let wavBuffer: Buffer;
  let durationMs: number;

  if (isFalAudioMockEnabled()) {
    wavBuffer = buildMockSpeechWavBuffer(durationSeconds);
    const probed = await probeAudioDurationMsWithFfprobe(wavBuffer, 'audio/wav');
    durationMs = probed ?? Math.round(durationSeconds * 1000);
  } else {
    const transport = params.transport ?? defaultFalAudioTransport;
    const result = await withAudioRetries(
      async () => {
        const resJson = await transport.runQueueJson({
          endpointId: ELEVEN_SFX_ENDPOINT_ID,
          modelId: ELEVEN_SFX_ENDPOINT_ID,
          input: {
            text: prompt,
            duration_seconds: durationSeconds,
            prompt_influence: 0.3,
            loop: false,
            output_format: 'mp3_44100_128',
            enable_safety_checker: true,
          },
          abortSignal: params.abortSignal,
        });

        const audioObj = resJson.audio as { url?: unknown } | undefined;
        const rawUrl = typeof audioObj?.url === 'string' ? audioObj.url : '';
        if (!rawUrl) {
          const err = new Error('sfx_missing_audio_url') as Error & { transient?: boolean };
          err.transient = true;
          throw err;
        }

        const downloaded = await transport.downloadMedia(rawUrl, params.abortSignal);
        const inputExt =
          downloaded.mime === 'audio/wav'
            ? '.wav'
            : downloaded.mime === 'audio/mp4'
              ? '.m4a'
              : downloaded.mime === 'audio/ogg'
                ? '.ogg'
                : '.mp3';
        const converted = await transcodeAudioBufferToPipelineWav(downloaded.buffer, inputExt);
        const probed = await probeAudioDurationMsWithFfprobe(converted, 'audio/wav');
        const parsed = parseWavInfo(converted);
        return {
          wav: converted,
          ms: probed ?? parsed?.durationMs ?? Math.round(durationSeconds * 1000),
        };
      },
      { maxAttempts: 2, abortSignal: params.abortSignal },
    );
    wavBuffer = result.wav;
    durationMs = result.ms;
  }

  const saveFn = params.saveAudioFn ?? saveGeneratedAudioToStorage;
  const storageRef = await saveFn(
    `sfx_cache/${cacheKey}.wav`,
    wavBuffer,
  );
  saveCachedSfxEntry({
    cacheKey,
    prompt,
    durationSeconds,
    storageRef,
    durationMs,
    model: ELEVEN_SFX_ENDPOINT_ID,
  });

  return {
    storageRef,
    durationMs,
    cacheHit: false,
    cacheKey,
    estimatedWholesaleUsd: estimateSfxWholesaleUsd(durationSeconds),
    modelId: ELEVEN_SFX_ENDPOINT_ID,
  };
}

export interface AdminAudioTestResponse {
  dry_run: boolean;
  spent: boolean;
  estimated_wholesale_usd: number;
  cap_usd: number;
  duration_ms?: number;
  sample_ref?: string;
  cache_hit?: boolean;
  message: string;
}

export function assertAdminSpendAuthorized(params: {
  confirmSpend?: boolean;
  estimatedUsd: number;
  capUsd?: number;
}): { ok: true; dryRun: boolean; capUsd: number } | { ok: false; error: string; capUsd: number } {
  const settings = getVideoPricingSettings();
  const capUsd = params.capUsd ?? settings.admin_audio_test_usd_cap;
  if (!params.confirmSpend) {
    return { ok: true, dryRun: true, capUsd };
  }
  if (params.estimatedUsd > capUsd) {
    return {
      ok: false,
      error: `Estimated cost ($${params.estimatedUsd.toFixed(4)}) exceeds admin_audio_test_usd_cap ($${capUsd.toFixed(2)}).`,
      capUsd,
    };
  }
  return { ok: true, dryRun: false, capUsd };
}
