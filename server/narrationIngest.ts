import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getSceneCountForDuration, VISUAL_DENSITY_SECONDS } from '../src/shared/credits.ts';
import { CUSTOM_NARRATION_CONFIG } from '../src/shared/referenceConfig.ts';
import type { NarrationIngestItem, VisualDensity, WordTimestamp } from '../src/shared/types.ts';
import { db } from './db.ts';
import { classifyGeminiError, transcribeAudioChunkWithWordTimings } from './gemini.ts';
import { getUploadRow } from './store/supabaseStore.ts';
import { safeResolveMediaUrl } from './store/sqliteStore.ts';
import {
  BUCKETS,
  downloadBufferFromStorage,
  parseStorageRef,
  uploadBufferToStorage,
} from './supabase.ts';

const execFileAsync = promisify(execFile);

const activeIngests = new Set<string>();

interface NarrationIngestRow {
  upload_id: string;
  user_id: string;
  status: 'pending' | 'processing' | 'ready' | 'failed';
  normalized_audio_ref: string;
  duration_ms: number;
  transcript: string;
  word_timings_json: string;
  ffmpeg_used: number;
  error_key: string | null;
  error_detail: string | null;
  created_at: string;
  updated_at: string;
}

export async function isFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function hydrateNarrationIngestRow(
  row: NarrationIngestRow,
): Promise<NarrationIngestItem> {
  let wordTimings: WordTimestamp[] = [];
  try {
    const parsed = JSON.parse(row.word_timings_json || '[]');
    if (Array.isArray(parsed)) wordTimings = parsed;
  } catch {
    wordTimings = [];
  }

  const audioUrl = row.normalized_audio_ref
    ? await safeResolveMediaUrl(row.normalized_audio_ref)
    : '';

  return {
    upload_id: row.upload_id,
    status: row.status,
    duration_ms: Number(row.duration_ms || 0),
    transcript: row.transcript || '',
    word_timings: wordTimings,
    audio_url: audioUrl || null,
    ffmpeg_used: Boolean(row.ffmpeg_used),
    error_key: row.error_key || null,
    error_detail: row.error_detail || null,
  };
}

export function getNarrationIngestRow(uploadId: string): NarrationIngestRow | undefined {
  return db
    .prepare('SELECT * FROM narration_ingests WHERE upload_id = ?')
    .get(uploadId) as NarrationIngestRow | undefined;
}

async function probeDurationMs(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ],
    { timeout: 25_000 },
  );
  const sec = Number.parseFloat((stdout ?? '').trim());
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error('AUDIO_DURATION_UNREADABLE');
  }
  return Math.max(500, Math.round(sec * 1000));
}

function extFromMime(mime: string, filename = ''): string {
  const lowerMime = mime.toLowerCase();
  if (lowerMime.includes('wav')) return '.wav';
  if (lowerMime.includes('mp4') || lowerMime.includes('m4a')) return '.m4a';
  if (lowerMime.includes('ogg')) return '.ogg';
  if (lowerMime.includes('mpeg') || lowerMime.includes('mp3')) return '.mp3';
  const ext = path.extname(filename).toLowerCase();
  return ext || '.mp3';
}

export function startCustomNarrationIngestJob(params: {
  uploadId: string;
  userId: string;
  languageName?: string;
}): NarrationIngestRow {
  const now = new Date().toISOString();
  const existing = getNarrationIngestRow(params.uploadId);
  if (existing && (existing.status === 'processing' || existing.status === 'ready')) {
    return existing;
  }

  if (!existing) {
    db.prepare(
      `INSERT INTO narration_ingests (
        upload_id, user_id, status, normalized_audio_ref, duration_ms, transcript,
        word_timings_json, ffmpeg_used, error_key, error_detail, created_at, updated_at
      ) VALUES (?, ?, 'processing', '', 0, '', '[]', 1, NULL, NULL, ?, ?)`,
    ).run(params.uploadId, params.userId, now, now);
  } else {
    db.prepare(
      `UPDATE narration_ingests
       SET status = 'processing', error_key = NULL, error_detail = NULL, updated_at = ?
       WHERE upload_id = ?`,
    ).run(now, params.uploadId);
  }

  if (!activeIngests.has(params.uploadId)) {
    activeIngests.add(params.uploadId);
    void runCustomNarrationIngest(params).finally(() => {
      activeIngests.delete(params.uploadId);
    });
  }

  return getNarrationIngestRow(params.uploadId)!;
}

async function runCustomNarrationIngest(params: {
  uploadId: string;
  userId: string;
  languageName?: string;
}): Promise<void> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-ingest-'));

  try {
    const upload = await getUploadRow(params.uploadId, params.userId);
    if (!upload || upload.kind !== 'voice' || upload.status !== 'ready') {
      throw Object.assign(new Error('UPLOAD_NOT_READY'), { errorKey: 'uploads.failed' });
    }

    const parsedRef = upload.storage_bucket
      ? parseStorageRef(`storage://${upload.storage_bucket}/${upload.storage_path}`)
      : null;
    const bucket = parsedRef?.bucket || upload.storage_bucket || BUCKETS.USER_UPLOADS;
    const storagePath = parsedRef?.path || upload.storage_path;
    const rawBuffer = await downloadBufferFromStorage(bucket, storagePath);
    if (!rawBuffer || rawBuffer.length === 0) {
      throw Object.assign(new Error('UPLOAD_EMPTY'), { errorKey: 'uploads.failed' });
    }

    const ffmpegOk = await isFfmpegAvailable();
    const inExt = extFromMime(upload.mime, upload.filename);
    const inputPath = path.join(tmpDir, `source${inExt}`);
    await fsp.writeFile(inputPath, rawBuffer);

    let normalizedRef = `storage://${bucket}/${storagePath}`;
    let durationMs = Math.max(1000, Math.round((upload.duration_s ?? 5) * 1000));
    let ffmpegUsed = false;

    let chunkPaths: Array<{ path: string; mime: string; startMs: number; durationMs: number }> = [];

    if (ffmpegOk) {
      ffmpegUsed = true;
      const normWavPath = path.join(tmpDir, 'normalized.wav');
      const normMp3Path = path.join(tmpDir, 'normalized.mp3');

      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          inputPath,
          '-ac',
          '1',
          '-ar',
          '24000',
          '-af',
          'loudnorm=I=-16:TP=-1.5:LRA=11',
          '-c:a',
          'pcm_s16le',
          normWavPath,
        ],
        { timeout: 300_000 },
      );

      durationMs = await probeDurationMs(normWavPath);
      if (durationMs > CUSTOM_NARRATION_CONFIG.maxDurationSeconds * 1000) {
        throw Object.assign(new Error('CUSTOM_NARRATION_TOO_LONG'), {
          errorKey: 'uploads.voiceTooLong',
        });
      }

      // Encode normalized master MP3 (24kHz mono 128k fits 60 min into ~57 MB, plays universally in browsers)
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          normWavPath,
          '-ac',
          '1',
          '-ar',
          '24000',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          normMp3Path,
        ],
        { timeout: 300_000 },
      );

      const mp3Buf = await fsp.readFile(normMp3Path);
      normalizedRef = await uploadBufferToStorage({
        bucket: BUCKETS.USER_UPLOADS,
        storagePath: `${params.userId}/voice-normalized/${params.uploadId}.mp3`,
        buffer: mp3Buf,
        contentType: 'audio/mpeg',
        upsert: true,
      });

      const chunkSec = CUSTOM_NARRATION_CONFIG.chunkDurationSeconds;
      const totalSec = durationMs / 1000;
      const chunkCount = Math.max(1, Math.ceil(totalSec / chunkSec));

      for (let i = 0; i < chunkCount; i++) {
        const startSec = i * chunkSec;
        const remainingSec = Math.max(0.5, totalSec - startSec);
        const lenSec = Math.min(chunkSec, remainingSec);
        const chunkMp3 = path.join(tmpDir, `chunk_${i}.mp3`);
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            startSec.toFixed(3),
            '-t',
            lenSec.toFixed(3),
            '-i',
            normWavPath,
            '-ac',
            '1',
            '-ar',
            '16000',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '64k',
            chunkMp3,
          ],
          { timeout: 60_000 },
        );
        chunkPaths.push({
          path: chunkMp3,
          mime: 'audio/mpeg',
          startMs: Math.round(startSec * 1000),
          durationMs: Math.round(lenSec * 1000),
        });
      }
    } else {
      // Fallback when ffmpeg is missing: direct single-chunk transcription (wav/mp3 only)
      if (upload.mime !== 'audio/wav' && upload.mime !== 'audio/mpeg') {
        throw Object.assign(new Error('FFMPEG_REQUIRED_FOR_FORMAT'), {
          errorKey: 'uploads.ffmpegRequiredForFormat',
        });
      }
      chunkPaths = [{ path: inputPath, mime: upload.mime, startMs: 0, durationMs }];
    }

    const transcriptParts: string[] = [];
    const allWordTimings: WordTimestamp[] = [];
    let lastEndMs = 0;

    for (const chunk of chunkPaths) {
      const chunkBuf = await fsp.readFile(chunk.path);
      const res = await transcribeAudioChunkWithWordTimings({
        base64Audio: chunkBuf.toString('base64'),
        mimeType: chunk.mime,
        chunkDurationMs: chunk.durationMs,
        languageName: params.languageName,
      });

      if (res.transcript.trim()) {
        transcriptParts.push(res.transcript.trim());
      }
      for (const w of res.words) {
        const startMs = Math.max(lastEndMs, Math.min(durationMs - 40, chunk.startMs + w.start_ms));
        const endMs = Math.max(startMs + 40, Math.min(durationMs, chunk.startMs + w.end_ms));
        allWordTimings.push({ word: w.word, start_ms: startMs, end_ms: endMs });
        lastEndMs = endMs;
      }
    }

    const finalTranscript = transcriptParts.join(' ').replace(/\s+/g, ' ').trim();
    if (!finalTranscript) {
      throw Object.assign(new Error('EMPTY_TRANSCRIPT'), {
        errorKey: 'uploads.voiceNoSpeechDetected',
      });
    }

    db.prepare(
      `UPDATE narration_ingests
       SET status = 'ready',
           normalized_audio_ref = ?,
           duration_ms = ?,
           transcript = ?,
           word_timings_json = ?,
           ffmpeg_used = ?,
           error_key = NULL,
           error_detail = NULL,
           updated_at = ?
       WHERE upload_id = ?`,
    ).run(
      normalizedRef,
      durationMs,
      finalTranscript,
      JSON.stringify(allWordTimings),
      ffmpegUsed ? 1 : 0,
      new Date().toISOString(),
      params.uploadId,
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const classified = classifyGeminiError(err, 'text');
    const explicitKey = (err as { errorKey?: string } | null)?.errorKey;
    const errorKey =
      explicitKey ||
      (classified.code !== 'AI_FAILED' ? classified.errorKey : 'uploads.voiceIngestFailed');
    console.error(`[narration-ingest] upload=${params.uploadId} failed:`, rawMsg);
    db.prepare(
      `UPDATE narration_ingests
       SET status = 'failed',
           error_key = ?,
           error_detail = ?,
           updated_at = ?
       WHERE upload_id = ?`,
    ).run(errorKey, rawMsg.slice(0, 300), new Date().toISOString(), params.uploadId);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function normalizeTokenForMatch(word: string): string {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/**
 * Maps a user-edited transcript onto original ASR word timestamps using LCS word alignment,
 * preserving anchor timestamps and smoothly interpolating inserted/corrected spans.
 */
export function alignEditedTranscriptTimings(
  originalWords: WordTimestamp[],
  editedTranscript: string,
  durationMs: number,
): WordTimestamp[] {
  const editedTokens = editedTranscript
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (editedTokens.length === 0) return [];

  const safeDur = Math.max(500, Math.round(durationMs));
  if (originalWords.length === 0) {
    const weights = editedTokens.map((w) => Math.max(2, w.length + 1));
    const sum = weights.reduce((a, b) => a + b, 0);
    let cursor = 0;
    return editedTokens.map((word, i) => {
      const dur = (weights[i] / sum) * safeDur;
      const start_ms = Math.round(cursor);
      const end_ms = i === editedTokens.length - 1 ? safeDur : Math.max(start_ms + 50, Math.round(cursor + dur));
      cursor += dur;
      return { word, start_ms, end_ms };
    });
  }

  // If transcript was unmodified (same token count and normalized words), preserve original timings verbatim
  if (
    editedTokens.length === originalWords.length &&
    editedTokens.every((t, i) => normalizeTokenForMatch(t) === normalizeTokenForMatch(originalWords[i].word))
  ) {
    return editedTokens.map((word, i) => ({
      word,
      start_ms: originalWords[i].start_ms,
      end_ms: originalWords[i].end_ms,
    }));
  }

  const m = originalWords.length;
  const n = editedTokens.length;

  // Guard huge transcripts against O(mn) memory spike by aligning proportionally in windows if > 1800 words
  if (m * n > 2_500_000) {
    return editedTokens.map((word, i) => {
      const origIdx = Math.min(m - 1, Math.floor((i / n) * m));
      return {
        word,
        start_ms: originalWords[origIdx].start_ms,
        end_ms: originalWords[origIdx].end_ms,
      };
    });
  }

  const origNorm = originalWords.map((w) => normalizeTokenForMatch(w.word));
  const editNorm = editedTokens.map((w) => normalizeTokenForMatch(w));

  const dp = new Uint16Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (origNorm[i] && origNorm[i] === editNorm[j]) {
        dp[i * stride + j] = 1 + dp[(i + 1) * stride + (j + 1)];
      } else {
        const a = dp[(i + 1) * stride + j];
        const b = dp[i * stride + (j + 1)];
        dp[i * stride + j] = a >= b ? a : b;
      }
    }
  }

  const anchors: Array<{ editIdx: number; start_ms: number; end_ms: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (origNorm[i] && origNorm[i] === editNorm[j]) {
      anchors.push({
        editIdx: j,
        start_ms: originalWords[i].start_ms,
        end_ms: originalWords[i].end_ms,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      i += 1;
    } else {
      j += 1;
    }
  }

  const result: WordTimestamp[] = new Array(n);
  let prevEditIdx = -1;
  let prevMs = 0;

  for (let a = 0; a <= anchors.length; a++) {
    const anchor = anchors[a];
    const spanEndEditIdx = anchor ? anchor.editIdx : n;
    const spanEndMs = anchor ? anchor.start_ms : safeDur;
    const gapCount = spanEndEditIdx - (prevEditIdx + 1);

    if (gapCount > 0) {
      const spanWords = editedTokens.slice(prevEditIdx + 1, spanEndEditIdx);
      const weights = spanWords.map((w) => Math.max(2, w.length + 1));
      const weightSum = weights.reduce((acc, w) => acc + w, 0);
      const spanAvail = Math.max(gapCount * 40, spanEndMs - prevMs);
      let cursor = prevMs;

      for (let g = 0; g < gapCount; g++) {
        const editIdx = prevEditIdx + 1 + g;
        const sliceMs = (weights[g] / weightSum) * spanAvail;
        const start_ms = Math.min(safeDur - 40, Math.round(cursor));
        const end_ms = Math.min(
          safeDur,
          Math.max(start_ms + 40, Math.round(cursor + sliceMs)),
        );
        result[editIdx] = { word: editedTokens[editIdx], start_ms, end_ms };
        cursor += sliceMs;
      }
    }

    if (anchor) {
      const start_ms = Math.max(prevMs, anchor.start_ms);
      const end_ms = Math.max(start_ms + 40, Math.min(safeDur, anchor.end_ms));
      result[anchor.editIdx] = {
        word: editedTokens[anchor.editIdx],
        start_ms,
        end_ms,
      };
      prevEditIdx = anchor.editIdx;
      prevMs = end_ms;
    }
  }

  return result;
}

export interface TimedSceneSegment {
  idx: number;
  narration_text: string;
  audio_start_ms: number;
  audio_end_ms: number;
  duration_ms: number;
  pause_after_ms: number;
  word_timings: WordTimestamp[];
}

export function splitTimedTranscriptIntoScenes(params: {
  words: WordTimestamp[];
  transcript: string;
  durationMs: number;
  visualDensity: VisualDensity;
}): TimedSceneSegment[] {
  const safeDur = Math.max(1500, Math.round(params.durationMs));
  const words =
    params.words.length > 0
      ? params.words
      : alignEditedTranscriptTimings([], params.transcript, safeDur);

  if (words.length === 0) {
    return [
      {
        idx: 0,
        narration_text: params.transcript.trim() || 'Narration',
        audio_start_ms: 0,
        audio_end_ms: safeDur,
        duration_ms: safeDur,
        pause_after_ms: 0,
        word_timings: [],
      },
    ];
  }

  const targetCount = Math.min(
    words.length,
    Math.max(1, getSceneCountForDuration(Math.round(safeDur / 1000), params.visualDensity)),
  );
  if (targetCount === 1) {
    return [
      {
        idx: 0,
        narration_text: words.map((w) => w.word).join(' '),
        audio_start_ms: 0,
        audio_end_ms: safeDur,
        duration_ms: safeDur,
        pause_after_ms: 0,
        word_timings: words.map((w) => ({ ...w })),
      },
    ];
  }

  const idealSceneMs = (VISUAL_DENSITY_SECONDS[params.visualDensity] ?? 8) * 1000;
  const splitWordIndices: number[] = [];
  let prevSplitWordIdx = 0;

  for (let s = 1; s < targetCount; s++) {
    const remainingScenes = targetCount - s;
    const targetTimeMs = (safeDur * s) / targetCount;
    const minWordIdx = prevSplitWordIdx + 1;
    const maxWordIdx = words.length - remainingScenes;
    if (minWordIdx > maxWordIdx) break;

    let bestIdx = minWordIdx;
    let bestScore = Infinity;

    for (let wIdx = minWordIdx; wIdx <= maxWordIdx; wIdx++) {
      const prevWord = words[wIdx - 1];
      const nextWord = words[wIdx];
      const boundaryMs = Math.round((prevWord.end_ms + nextWord.start_ms) / 2);
      const timeDiff = Math.abs(boundaryMs - targetTimeMs);
      const isSentenceEnd = /[.!?…]["')\]”’]*$/.test(prevWord.word);
      const isClauseEnd = /[,;:—–-]["')\]”’]*$/.test(prevWord.word);
      const gapMs = Math.max(0, nextWord.start_ms - prevWord.end_ms);

      let bonus = 0;
      if (isSentenceEnd) bonus += idealSceneMs * 0.45;
      else if (isClauseEnd) bonus += idealSceneMs * 0.2;
      if (gapMs >= 320) bonus += Math.min(idealSceneMs * 0.3, gapMs);

      const score = timeDiff - bonus;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = wIdx;
      }
    }

    splitWordIndices.push(bestIdx);
    prevSplitWordIdx = bestIdx;
  }

  const rawBounds = [0, ...splitWordIndices, words.length];
  const segments: TimedSceneSegment[] = [];
  let prevAudioEndMs = 0;

  for (let i = 0; i < rawBounds.length - 1; i++) {
    const startWord = rawBounds[i];
    const endWord = rawBounds[i + 1];
    const sliceWords = words.slice(startWord, endWord);
    const isLast = i === rawBounds.length - 2;

    const audio_start_ms = i === 0 ? 0 : prevAudioEndMs;
    let audio_end_ms = safeDur;
    if (!isLast) {
      const lastW = sliceWords[sliceWords.length - 1];
      const nextW = words[endWord];
      const mid = Math.round((lastW.end_ms + nextW.start_ms) / 2);
      audio_end_ms = Math.max(audio_start_ms + 400, Math.min(safeDur - 400, mid));
    }
    prevAudioEndMs = audio_end_ms;

    const duration_ms = Math.max(400, audio_end_ms - audio_start_ms);
    const lastSpokenEnd = sliceWords[sliceWords.length - 1]?.end_ms ?? audio_end_ms;
    const pause_after_ms = Math.max(0, Math.min(Math.round(duration_ms * 0.4), audio_end_ms - lastSpokenEnd));

    const relativeTimings: WordTimestamp[] = sliceWords.map((w) => {
      const relStart = Math.max(0, Math.min(duration_ms - 40, w.start_ms - audio_start_ms));
      const relEnd = Math.max(relStart + 40, Math.min(duration_ms, w.end_ms - audio_start_ms));
      return {
        word: w.word,
        start_ms: relStart,
        end_ms: relEnd,
      };
    });

    segments.push({
      idx: i,
      narration_text: sliceWords.map((w) => w.word).join(' '),
      audio_start_ms,
      audio_end_ms,
      duration_ms,
      pause_after_ms,
      word_timings: relativeTimings,
    });
  }

  return segments;
}

export async function sliceAudioIntoSceneWavs(params: {
  audioBuffer: Buffer;
  audioExt: string;
  segments: Array<{ idx: number; audio_start_ms: number; audio_end_ms: number }>;
}): Promise<Map<number, Buffer>> {
  const ffmpegOk = await isFfmpegAvailable();
  if (!ffmpegOk) {
    throw new Error('FFMPEG_UNAVAILABLE');
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-slice-'));
  const cleanExt = params.audioExt.startsWith('.') ? params.audioExt : `.${params.audioExt}`;
  const inputPath = path.join(tmpDir, `master${cleanExt}`);
  const outMap = new Map<number, Buffer>();

  try {
    await fsp.writeFile(inputPath, params.audioBuffer);

    for (const seg of params.segments) {
      const startSec = Math.max(0, seg.audio_start_ms / 1000);
      const durSec = Math.max(0.4, (seg.audio_end_ms - seg.audio_start_ms) / 1000);
      const outPath = path.join(tmpDir, `scene_${seg.idx}.wav`);

      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          startSec.toFixed(3),
          '-t',
          durSec.toFixed(3),
          '-i',
          inputPath,
          '-ac',
          '1',
          '-ar',
          '24000',
          '-c:a',
          'pcm_s16le',
          outPath,
        ],
        { timeout: 60_000 },
      );

      outMap.set(seg.idx, await fsp.readFile(outPath));
    }

    return outMap;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
