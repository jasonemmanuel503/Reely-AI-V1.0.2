import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  AUDIO_MIX_SPEC,
  buildTimedCaptionEvents,
  CAPTION_FONT_OPTIONS,
  clampEffectPct,
  DEFAULT_CAPTION_FONT,
  getAtmosphereParams,
  getCaptionFontOption,
  getCaptionLayoutMetrics,
  getCaptionMaxWords,
  getEffectiveCaptionPreset,
  getNoiseGridDimensions,
  getRenderDimensions,
  normalizeSceneEffects,
  RENDER_FPS,
  resolveCaptionFontForScript,
  type SceneEffectValues,
  WATERMARK_TEXT,
  writeAtmosphereAndScrimRgbaBuffer,
  writeNoiseRgbaBuffer,
} from '../src/shared/renderSpec.ts';
import type { AspectRatio, CaptionPreset, MotionPreset, SceneItem, WordTimestamp } from '../src/shared/types.ts';
import { db, getVideoPricingSettings, refundCreditsToOriginalLots, touchJobHeartbeat } from './db.ts';
import { updateJobAndEmit } from './jobEvents.ts';
import { dispatchJobCompletionNotification } from './notifications.ts';
import { getMusicTrackById, saveGeneratedVideoFromFile } from './store/supabaseStore.ts';
import { BUCKETS, downloadBufferFromStorage, parseStorageRef, uploadBufferToStorage } from './supabase.ts';

const execFileAsync = promisify(execFile);

const RENDER_TMP_ROOT = path.resolve(process.cwd(), 'data', 'render_tmp');
const SEGMENT_CONCURRENCY = 2;
const SEGMENT_TIMEOUT_MS = 120_000;
const FINAL_MUX_TIMEOUT_MS = 300_000;
const MAX_SEGMENT_ATTEMPTS = 3;
const NOISE_LOOP_FRAMES = 8;
const NOISE_LOOP_FPS = 8;

const activeRenderJobs = new Set<string>();
let cachedFfmpegAvailable: boolean | null = null;
let cachedVerifiedFontFamilies: Set<string> | null = null;

export function releaseActiveRenderJob(jobId: string): void {
  activeRenderJobs.delete(jobId);
}

// ---------------------------------------------------------------------------
// Bundled Caption Fonts Verification & Filter Helpers
// ---------------------------------------------------------------------------

export function getCaptionFontsDir(): string {
  const publicDir = path.resolve(process.cwd(), 'public', 'fonts');
  if (fs.existsSync(publicDir)) return publicDir;
  const distDir = path.resolve(process.cwd(), 'dist', 'fonts');
  if (fs.existsSync(distDir)) return distDir;
  return publicDir;
}

export interface CaptionFontsVerificationResult {
  ok: boolean;
  fontsDir: string;
  availableFamilies: string[];
  missingFiles: Array<{ family: string; fileName: string }>;
}

export function verifyBundledCaptionFonts(fontsDir?: string): CaptionFontsVerificationResult {
  const resolvedDir = fontsDir ? path.resolve(fontsDir) : getCaptionFontsDir();
  const availableFamilies: string[] = [];
  const missingFiles: Array<{ family: string; fileName: string }> = [];

  for (const opt of CAPTION_FONT_OPTIONS) {
    let allPresent = true;
    for (const fileSpec of opt.files) {
      const fullPath = path.join(resolvedDir, fileSpec.fileName);
      if (!fs.existsSync(fullPath)) {
        allPresent = false;
        missingFiles.push({ family: opt.family, fileName: fileSpec.fileName });
        console.warn(
          `[renderer] Missing bundled caption font file "${fileSpec.fileName}" for "${opt.family}" in ${resolvedDir}; falling back to Noto Sans when requested.`,
        );
      }
    }
    if (allPresent) {
      availableFamilies.push(opt.family);
    }
  }

  if (!fontsDir) {
    cachedVerifiedFontFamilies = new Set(availableFamilies);
  }

  return {
    ok: missingFiles.length === 0,
    fontsDir: resolvedDir,
    availableFamilies,
    missingFiles,
  };
}

function escapeFfmpegFilterPath(p: string): string {
  return p
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

export function buildAssFilterExpr(assFilename: string, fontsDir?: string): string {
  const resolvedDir = fontsDir ? path.resolve(fontsDir) : getCaptionFontsDir();
  return `ass=${escapeFfmpegFilterPath(assFilename)}:fontsdir=${escapeFfmpegFilterPath(resolvedDir)}`;
}

export function resolveAssCaptionFont(params: {
  requestedFont?: string | null;
  languageCode?: string | null;
  sampleText?: string | null;
  fontsDir?: string;
  availableFonts?: ReadonlySet<string>;
}): { fontName: string; fellBackToNoto: boolean; reason: 'none' | 'script_fallback' | 'missing_font_file' } {
  const scriptRes = resolveCaptionFontForScript({
    chosenFont: params.requestedFont,
    languageCode: params.languageCode,
    sampleText: params.sampleText,
  });

  if (scriptRes.fellBackToNoto) {
    return {
      fontName: scriptRes.effectiveFont,
      fellBackToNoto: true,
      reason: 'script_fallback',
    };
  }

  const targetOpt = getCaptionFontOption(scriptRes.effectiveFont);
  if (!targetOpt) {
    console.warn(`[renderer] Unknown caption font "${scriptRes.effectiveFont}"; falling back to Noto Sans.`);
    return {
      fontName: 'Noto Sans',
      fellBackToNoto: true,
      reason: 'missing_font_file',
    };
  }

  let isPresent = false;
  if (params.availableFonts) {
    isPresent = params.availableFonts.has(targetOpt.family);
  } else {
    const resolvedDir = params.fontsDir ? path.resolve(params.fontsDir) : getCaptionFontsDir();
    isPresent = targetOpt.files.every((f) => fs.existsSync(path.join(resolvedDir, f.fileName)));
  }

  if (!isPresent) {
    console.warn(
      `[renderer] Caption font "${targetOpt.family}" file(s) missing in font directory; falling back to Noto Sans.`,
    );
    return {
      fontName: 'Noto Sans',
      fellBackToNoto: true,
      reason: 'missing_font_file',
    };
  }

  return {
    fontName: targetOpt.family,
    fellBackToNoto: false,
    reason: 'none',
  };
}

// ---------------------------------------------------------------------------
// Path Safety & Availability
// ---------------------------------------------------------------------------

function safeSegmentId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) {
    throw new Error('INVALID_JOB_ID');
  }
  return cleaned;
}

function getSafeJobDir(jobId: string): string {
  const safeId = safeSegmentId(jobId);
  const resolved = path.resolve(RENDER_TMP_ROOT, safeId);
  if (!resolved.startsWith(RENDER_TMP_ROOT + path.sep)) {
    throw new Error('UNSAFE_RENDER_DIR');
  }
  return resolved;
}

function safeJobFile(jobDir: string, filename: string): string {
  const base = path.basename(filename);
  const resolved = path.resolve(jobDir, base);
  if (!resolved.startsWith(jobDir + path.sep)) {
    throw new Error(`UNSAFE_JOB_FILE:${filename}`);
  }
  return resolved;
}

export async function checkFfmpegAvailable(): Promise<boolean> {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    await execFileAsync('ffprobe', ['-version'], { timeout: 5000 });
    cachedFfmpegAvailable = true;
    return true;
  } catch {
    cachedFfmpegAvailable = false;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Minimal Pure-Node PNG Encoder (zero extra npm dependencies)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dstOffset = y * (stride + 1);
    raw[dstOffset] = 0; // filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), dstOffset + 1);
  }
  const compressed = zlib.deflateSync(raw, { level: 3 });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// ASS Subtitle Generator (matches all 13 caption presets in renderSpec.ts)
// ---------------------------------------------------------------------------

function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const totalCs = Math.round(clamped * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, ' ');
}

function resolveAssStyleDefinition(params: {
  width: number;
  height: number;
  aspectRatio: AspectRatio;
  preset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  sampleText?: string | null;
  fontsDir?: string;
  availableFonts?: ReadonlySet<string>;
}): { styleLine: string; useUpper: boolean; fontSize: number; resolvedFont: string } {
  const { width, height, aspectRatio, preset, captionFont, languageCode, sampleText, fontsDir, availableFonts } =
    params;
  const isLandscape = aspectRatio === '16:9';
  const metrics = getCaptionLayoutMetrics(width, height, aspectRatio);
  const scale = metrics.scale;
  const marginLR = Math.max(40, Math.round(metrics.safeMarginX));

  const hasExplicitFont = Boolean(captionFont && captionFont.trim().length > 0);
  const activeSet = availableFonts ?? cachedVerifiedFontFamilies ?? undefined;
  const fontResolution = resolveAssCaptionFont({
    requestedFont: hasExplicitFont ? captionFont : DEFAULT_CAPTION_FONT,
    languageCode,
    sampleText,
    fontsDir,
    availableFonts: activeSet,
  });

  // Preserve legacy Noto Sans / DejaVu Serif defaults for existing projects with no explicit caption_font,
  // except new Phase 5 presets always use the resolved font (or Noto fallback when missing/script-unsupported).
  const isLegacyPreset =
    preset === 'bold_pop' ||
    preset === 'minimal' ||
    preset === 'karaoke' ||
    preset === 'cinematic' ||
    preset === 'neon_box';

  let resolvedFont = fontResolution.fontName;
  if (!hasExplicitFont && !fontResolution.fellBackToNoto && isLegacyPreset) {
    resolvedFont = preset === 'cinematic' ? 'DejaVu Serif' : 'Noto Sans';
  }

  let styleLine = '';
  let useUpper = false;
  let fontSize = Math.round(54 * scale);

  if (preset === 'bold_pop') {
    useUpper = true;
    fontSize = Math.round(68 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.2));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H001A6AFF,&H000B0909,&HCC000000,1,0,0,0,100,100,2,0,1,7,3,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'minimal') {
    fontSize = Math.round(42 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.12 : 0.17));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H00FFFFFF,&H702A170F,&H00000000,0,0,0,0,100,100,0,0,3,18,0,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'karaoke') {
    fontSize = Math.round(52 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.2));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H000B9EF5,&H330B0909,&H00000000,1,0,0,0,100,100,1,0,3,22,0,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'cinematic') {
    fontSize = Math.round(44 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.1 : 0.12));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00C7F3FE,&H00C7F3FE,&H00000000,&HE0000000,0,1,0,0,100,100,1,0,1,3,3,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'neon_box') {
    useUpper = true;
    fontSize = Math.round(52 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.21));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FCFAF8,&H00F8BD38,&H1A0B0909,&H99EED322,1,0,0,0,100,100,2,0,3,22,3,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'word_pop') {
    useUpper = true;
    fontSize = Math.round(80 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.15 : 0.22));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H001A6AFF,&H000B0909,&HCC000000,1,0,0,0,100,100,2,0,1,8,3,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'word_highlight') {
    fontSize = Math.round(58 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.2));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H0015CCFA,&H000B0909,&HCC000000,1,0,0,0,100,100,1,0,1,6,2,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'karaoke_fill') {
    fontSize = Math.round(54 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.2));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00F8BD38,&H66FFFFFF,&H330B0909,&H00000000,1,0,0,0,100,100,1,0,3,16,0,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'viral_stroke') {
    useUpper = true;
    fontSize = Math.round(68 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.15 : 0.21));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H0047E0FD,&H00000000,&HE0000000,1,0,0,0,100,100,2,0,1,10,4,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'typewriter') {
    fontSize = Math.round(46 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.19));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H001A6AFF,&H380B0909,&H00000000,1,0,0,0,100,100,1,0,3,14,0,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'word_bubble') {
    fontSize = Math.round(48 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.2));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H001A6AFF,&H201B1818,&H80000000,1,0,0,0,100,100,1,0,3,12,2,2,${marginLR},${marginLR},${marginV},1`;
  } else if (preset === 'glow_word') {
    fontSize = Math.round(56 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.2));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00F8FAFC,&H00FFE66D,&H200B0909,&H00000000,1,0,0,0,100,100,1,0,1,5,0,2,${marginLR},${marginLR},${marginV},1`;
  } else {
    // stacked_active
    fontSize = Math.round(44 * scale);
    const marginV = Math.round(height * (isLandscape ? 0.14 : 0.2));
    styleLine = `Style: Default,${resolvedFont},${fontSize},&H00FFFFFF,&H001A6AFF,&H000B0909,&HCC000000,1,0,0,0,100,100,1,0,1,6,3,2,${marginLR},${marginLR},${marginV},1`;
  }

  return { styleLine, useUpper, fontSize, resolvedFont };
}

function buildAssTypewriterWordReveal(escapedWord: string, durationMs: number): string {
  const chars = Array.from(escapedWord);
  if (chars.length <= 1) {
    return escapedWord;
  }
  const safeDur = Math.max(80, Math.min(900, durationMs));
  const stepMs = safeDur / chars.length;
  return chars
    .map((ch, idx) => {
      const t0 = Math.round(idx * stepMs);
      const t1 = Math.max(t0 + 25, Math.round((idx + 1) * stepMs));
      return idx === 0 ? ch : `{\\alpha&HFF&\\t(${t0},${t1},\\alpha&H00&)}${ch}`;
    })
    .join('');
}

function buildAssDialogueLinesForWindow(params: {
  aspectRatio: AspectRatio;
  preset: CaptionPreset;
  useUpper: boolean;
  baseFontSize?: number;
  narrationText: string;
  offsetSec: number;
  durationMs: number;
  pauseAfterMs: number;
  wordTimings?: WordTimestamp[] | null;
}): string[] {
  const {
    aspectRatio,
    preset,
    useUpper,
    baseFontSize = 44,
    narrationText,
    offsetSec,
    durationMs,
    pauseAfterMs,
    wordTimings,
  } = params;
  const events = buildTimedCaptionEvents({
    narrationText,
    durationMs,
    pauseAfterMs,
    preset,
    aspectRatio,
    wordTimings,
  });

  const maxSec = Math.max(0.5, durationMs / 1000);
  const dialogueLines: string[] = [];

  if (preset === 'karaoke_fill') {
    const byChunk = new Map<number, typeof events>();
    for (const ev of events) {
      const list = byChunk.get(ev.chunkIdx) ?? [];
      list.push(ev);
      byChunk.set(ev.chunkIdx, list);
    }

    for (const chunkEvents of byChunk.values()) {
      chunkEvents.sort((a, b) => a.activeWordIdx - b.activeWordIdx);
      const firstEv = chunkEvents[0];
      const lastEv = chunkEvents[chunkEvents.length - 1];
      const localStart = Math.min(maxSec - 0.05, Math.max(0, firstEv.startSec));
      const localEnd = Math.min(maxSec, Math.max(localStart + 0.05, lastEv.endSec));
      if (localEnd <= localStart) continue;

      const words = firstEv.words;
      const chunkDurCs = Math.max(5, Math.round((localEnd - localStart) * 100));
      const defaultCs = Math.max(5, Math.round(chunkDurCs / Math.max(1, words.length)));

      const styledWords = words.map((rawWord, wi) => {
        const word = escapeAssText(useUpper ? rawWord.toUpperCase() : rawWord);
        const evForWord = chunkEvents.find((e) => e.activeWordIdx === wi);
        const kfCs = evForWord
          ? Math.max(5, Math.round(Math.max(0.05, evForWord.endSec - evForWord.startSec) * 100))
          : defaultCs;
        return `{\\kf${kfCs}}${word}`;
      });

      dialogueLines.push(
        `Dialogue: 0,${formatAssTime(offsetSec + localStart)},${formatAssTime(offsetSec + localEnd)},Default,,0,0,0,,${styledWords.join(' ')}`,
      );
    }

    return dialogueLines;
  }

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx];
    const localStart = Math.min(maxSec - 0.05, Math.max(0, ev.startSec));
    const localEnd = Math.min(maxSec, Math.max(localStart + 0.05, ev.endSec));
    if (localEnd <= localStart) continue;

    if (preset === 'word_pop') {
      const word = escapeAssText((ev.words[0] || '').toUpperCase());
      const tag = `{\\fscx76\\fscy76\\t(0,95,\\fscx118\\fscy118)\\t(95,210,\\fscx100\\fscy100)\\bord8\\shad3}${word}`;
      dialogueLines.push(
        `Dialogue: 0,${formatAssTime(offsetSec + localStart)},${formatAssTime(offsetSec + localEnd)},Default,,0,0,0,,${tag}`,
      );
      continue;
    }

    if (preset === 'typewriter') {
      const priorWords = ev.words.slice(0, ev.activeWordIdx).map((w) => escapeAssText(w));
      const activeRaw = escapeAssText(ev.words[ev.activeWordIdx] || '');
      const wordDurMs = Math.round((localEnd - localStart) * 1000);
      const revealedActive = buildAssTypewriterWordReveal(activeRaw, wordDurMs);
      const segments = [...priorWords, revealedActive].filter(Boolean).join(' ');
      const textWithCursor = `${segments}{\\c&H001A6AFF&}|{\\c&H00FFFFFF&}`;
      dialogueLines.push(
        `Dialogue: 0,${formatAssTime(offsetSec + localStart)},${formatAssTime(offsetSec + localEnd)},Default,,0,0,0,,${textWithCursor}`,
      );
      continue;
    }

    if (preset === 'stacked_active') {
      const mid = ev.words.length > 2 ? Math.ceil(ev.words.length / 2) : ev.words.length;
      const enlargedSize = Math.round(baseFontSize * 1.45);
      const formatStackedWord = (rawWord: string, wi: number) => {
        const word = escapeAssText(useUpper ? rawWord.toUpperCase() : rawWord);
        if (wi === ev.activeWordIdx) {
          return `{\\fs${enlargedSize}\\b1\\c&H001A6AFF&\\fscx108\\fscy108}${word}{\\fs${baseFontSize}\\c&H00FFFFFF&\\fscx100\\fscy100}`;
        }
        return word;
      };
      const topLine = ev.words.slice(0, mid).map((w, i) => formatStackedWord(w, i)).join(' ');
      const bottomLine =
        mid < ev.words.length
          ? ev.words.slice(mid).map((w, i) => formatStackedWord(w, mid + i)).join(' ')
          : '';
      const combined = bottomLine ? `${topLine}\\N${bottomLine}` : topLine;
      dialogueLines.push(
        `Dialogue: 0,${formatAssTime(offsetSec + localStart)},${formatAssTime(offsetSec + localEnd)},Default,,0,0,0,,${combined}`,
      );
      continue;
    }

    const styledWords = ev.words.map((rawWord, wi) => {
      const word = escapeAssText(useUpper ? rawWord.toUpperCase() : rawWord);
      if (preset === 'bold_pop') {
        return wi === ev.activeWordIdx
          ? `{\\c&H001A6AFF&\\fscx112\\fscy112}${word}{\\c&H00FFFFFF&\\fscx100\\fscy100}`
          : word;
      }
      if (preset === 'minimal') {
        if (wi === ev.activeWordIdx) return `{\\b1\\c&H00FFFFFF&}${word}{\\b0}`;
        if (wi < ev.activeWordIdx) return `{\\c&H00FFFFFF&}${word}`;
        return `{\\c&H00B5B5B5&}${word}`;
      }
      if (preset === 'karaoke') {
        if (wi === ev.activeWordIdx) return `{\\c&H000B9EF5&\\fscx106\\fscy106}${word}{\\c&H00FFFFFF&\\fscx100\\fscy100}`;
        if (wi < ev.activeWordIdx) return `{\\c&H00C7F3FE&}${word}`;
        return `{\\c&H00CCCCCC&}${word}`;
      }
      if (preset === 'cinematic') {
        return word;
      }
      if (preset === 'neon_box') {
        return wi === ev.activeWordIdx
          ? `{\\c&H00F8BD38&}${word}{\\c&H00FCFAF8&}`
          : word;
      }
      if (preset === 'word_highlight') {
        return wi === ev.activeWordIdx
          ? `{\\c&H0015CCFA&\\fscx108\\fscy108}${word}{\\c&H00FFFFFF&\\fscx100\\fscy100}`
          : word;
      }
      if (preset === 'viral_stroke') {
        return wi === ev.activeWordIdx
          ? `{\\c&H0047E0FD&\\bord10\\shad4\\fscx110\\fscy110}${word}{\\c&H00FFFFFF&\\fscx100\\fscy100}`
          : word;
      }
      if (preset === 'word_bubble') {
        return wi === ev.activeWordIdx
          ? `{\\3c&H001A6AFF&\\bord14}${word}{\\3c&H201B1818&\\bord11}`
          : `{\\3c&H201B1818&\\bord11}${word}`;
      }
      if (preset === 'glow_word') {
        return wi === ev.activeWordIdx
          ? `{\\blur8\\bord6\\3c&H00F8BD38&\\c&H00FFE66D&\\fscx108\\fscy108}${word}{\\blur0\\bord5\\3c&H200B0909&\\c&H00F8FAFC&\\fscx100\\fscy100}`
          : word;
      }
      return word;
    });

    const separator = preset === 'word_bubble' ? '  ' : ' ';
    dialogueLines.push(
      `Dialogue: 0,${formatAssTime(offsetSec + localStart)},${formatAssTime(offsetSec + localEnd)},Default,,0,0,0,,${styledWords.join(separator)}`,
    );
  }

  return dialogueLines;
}

function wrapAssDocument(width: number, height: number, styleLine: string, dialogueLines: string[]): string {
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    styleLine,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...dialogueLines,
    '',
  ].join('\n');
}

function buildSegmentAssContent(params: {
  width: number;
  height: number;
  aspectRatio: AspectRatio;
  preset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  fontsDir?: string;
  availableFonts?: ReadonlySet<string>;
  narrationText: string;
  durationMs: number;
  pauseAfterMs: number;
  wordTimings?: WordTimestamp[] | null;
}): string {
  const {
    width,
    height,
    aspectRatio,
    preset,
    captionFont,
    languageCode,
    fontsDir,
    availableFonts,
    narrationText,
    durationMs,
    pauseAfterMs,
    wordTimings,
  } = params;
  const { styleLine, useUpper, fontSize } = resolveAssStyleDefinition({
    width,
    height,
    aspectRatio,
    preset,
    captionFont,
    languageCode,
    sampleText: narrationText,
    fontsDir,
    availableFonts,
  });
  const dialogueLines = buildAssDialogueLinesForWindow({
    aspectRatio,
    preset,
    useUpper,
    baseFontSize: fontSize,
    narrationText,
    offsetSec: 0,
    durationMs,
    pauseAfterMs,
    wordTimings,
  });
  return wrapAssDocument(width, height, styleLine, dialogueLines);
}

export function buildMultiSceneAssContent(params: {
  width: number;
  height: number;
  aspectRatio: AspectRatio;
  preset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  fontsDir?: string;
  availableFonts?: ReadonlySet<string>;
  segments: Array<{
    startSec: number;
    durationSec: number;
    narrationText: string;
    voiceSeconds?: number | null;
    wordTimings?: WordTimestamp[] | null;
  }>;
}): string {
  const { width, height, aspectRatio, preset, captionFont, languageCode, fontsDir, availableFonts, segments } =
    params;
  const sampleText = segments.map((s) => s.narrationText || '').join(' ');
  const { styleLine, useUpper, fontSize } = resolveAssStyleDefinition({
    width,
    height,
    aspectRatio,
    preset,
    captionFont,
    languageCode,
    sampleText,
    fontsDir,
    availableFonts,
  });
  const dialogueLines: string[] = [];

  for (const seg of segments) {
    if (!seg.narrationText.trim() || seg.durationSec <= 0.1) continue;
    const durationMs = Math.max(500, Math.round(seg.durationSec * 1000));
    const voiceMs =
      seg.voiceSeconds && seg.voiceSeconds > 0
        ? Math.min(durationMs, Math.round(seg.voiceSeconds * 1000))
        : durationMs;
    const pauseAfterMs = seg.wordTimings?.length ? 0 : Math.max(0, durationMs - voiceMs);

    const lines = buildAssDialogueLinesForWindow({
      aspectRatio,
      preset,
      useUpper,
      baseFontSize: fontSize,
      narrationText: seg.narrationText,
      offsetSec: Math.max(0, seg.startSec),
      durationMs,
      pauseAfterMs,
      wordTimings: seg.wordTimings,
    });
    dialogueLines.push(...lines);
  }

  return wrapAssDocument(width, height, styleLine, dialogueLines);
}

// ---------------------------------------------------------------------------
// FFmpeg Motion & Filtergraph Expressions (from shared renderSpec.ts)
// ---------------------------------------------------------------------------

function buildMotionAndShakeExpr(params: {
  preset: MotionPreset;
  effects: SceneEffectValues;
  totalFrames: number;
  sceneStartSec: number;
}): {
  zoomExpr: string;
  xExpr: string;
  yExpr: string;
  rotExpr: string | null;
} {
  const { preset, effects, totalFrames, sceneStartSec } = params;
  const maxFrameIdx = Math.max(1, totalFrames - 1);
  const p = `(on/${maxFrameIdx})`;
  const t = `(${sceneStartSec.toFixed(3)}+on/${RENDER_FPS})`;

  let baseZoom = `1+${p}*0.12`;
  let baseXPct = '0';
  let baseYPct = '0';

  switch (preset) {
    case 'slow_zoom_in':
      baseZoom = `1+${p}*0.12`;
      break;
    case 'slow_zoom_out':
      baseZoom = `1.13-${p}*0.12`;
      break;
    case 'push_in':
      baseZoom = `1.02+${p}*0.13`;
      break;
    case 'pan_left':
      baseZoom = '1.12';
      baseXPct = `3-${p}*6`;
      break;
    case 'pan_right':
      baseZoom = '1.12';
      baseXPct = `-3+${p}*6`;
      break;
    case 'pan_up':
      baseZoom = '1.12';
      baseYPct = `3-${p}*6`;
      break;
    case 'pan_down':
      baseZoom = '1.12';
      baseYPct = `-3+${p}*6`;
      break;
    case 'handheld_float':
      baseZoom = '1.08';
      baseXPct = `sin(${p}*2*PI)*1.3`;
      baseYPct = `cos(${p}*2*PI)*1.3`;
      break;
    case 'shake_subtle':
      baseZoom = `1.04+${p}*0.06`;
      break;
    default:
      baseZoom = `1+${p}*0.10`;
      break;
  }

  const effectiveStrength = !effects.shake_enabled
    ? 0
    : effects.shake_intensity > 0
      ? effects.shake_intensity
      : preset === 'shake_subtle'
        ? 28
        : 0;

  if (effectiveStrength <= 0) {
    return {
      zoomExpr: baseZoom,
      xExpr: `(iw-iw/zoom)/2-(${baseXPct})/100*iw`,
      yExpr: `(ih-ih/zoom)/2-(${baseYPct})/100*ih`,
      rotExpr: null,
    };
  }

  const ratio = effectiveStrength / 100;
  const ampPct = 0.45 + ratio * 2.15;
  const extraScale = 1.03 + ratio * 0.08;
  const rotAmpRad = ((0.2 + ratio * 0.95) * Math.PI) / 180;

  const tRot = `(${sceneStartSec.toFixed(3)}+t)`;
  const dxPct = `(sin(${t}*1.45+0.3)*0.55+sin(${t}*3.1+1.4)*0.30+sin(${t}*6.4+2.2)*0.15)*${ampPct.toFixed(4)}`;
  const dyPct = `(cos(${t}*1.2+0.8)*0.55+sin(${t}*2.75+2.1)*0.30+cos(${t}*5.7+0.5)*0.15)*${ampPct.toFixed(4)}`;

  return {
    zoomExpr: `(${baseZoom})*${extraScale.toFixed(4)}`,
    xExpr: `(iw-iw/zoom)/2-((${baseXPct})+(${dxPct}))/100*iw`,
    yExpr: `(ih-ih/zoom)/2-((${baseYPct})+(${dyPct}))/100*ih`,
    rotExpr: `(sin(${tRot}*1.15+0.6)*0.60+cos(${tRot}*2.6+1.9)*0.40)*${rotAmpRad.toFixed(5)}`,
  };
}

export async function probeMediaStreams(filePath: string): Promise<{
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number;
  height: number;
  durationSec: number;
} | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,codec_name,width,height:format=duration',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 10_000 },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
      }>;
      format?: { duration?: string };
    };
    const video = parsed.streams?.find((s) => s.codec_type === 'video');
    const audio = parsed.streams?.find((s) => s.codec_type === 'audio');
    const durationSec = Number(parsed.format?.duration ?? 0);
    return {
      hasVideo: Boolean(video),
      hasAudio: Boolean(audio),
      videoCodec: video?.codec_name ?? null,
      audioCodec: audio?.codec_name ?? null,
      width: Number(video?.width ?? 0),
      height: Number(video?.height ?? 0),
      durationSec: Number.isFinite(durationSec) ? durationSec : 0,
    };
  } catch {
    return null;
  }
}

async function downloadAssetToBuffer(urlOrRef: string | null | undefined): Promise<Buffer | null> {
  if (!urlOrRef) return null;
  const trimmed = urlOrRef.trim();
  if (!trimmed) return null;

  try {
    const parsed = parseStorageRef(trimmed);
    if (parsed) {
      return await downloadBufferFromStorage(parsed.bucket, parsed.path);
    }

    if (trimmed.startsWith('/generated/')) {
      const genRoot = path.resolve(process.cwd(), 'data', 'generated');
      const target = path.resolve(genRoot, path.basename(trimmed));
      if (target.startsWith(genRoot + path.sep) && fs.existsSync(target)) {
        return await fsp.readFile(target);
      }
      return null;
    }

    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      const resp = await fetch(trimmed, { signal: AbortSignal.timeout(25_000) });
      if (!resp.ok) return null;
      const ab = await resp.arrayBuffer();
      return Buffer.from(ab);
    }
  } catch (err) {
    console.warn(`[renderer] asset download warning for ${trimmed}:`, err);
  }
  return null;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runner() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) break;
      results[i] = await worker(items[i], i);
    }
  }

  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, () => runner()));
  return results;
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts: number): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) throw err;
      const delayMs = 1000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

// ---------------------------------------------------------------------------
// Per-Scene Segment Renderer
// ---------------------------------------------------------------------------

export async function renderSingleSceneSegment(params: {
  jobDir: string;
  scene: SceneItem & { idx: number };
  sceneStartSec: number;
  width: number;
  height: number;
  aspectRatio: AspectRatio;
  captionPreset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  captionsEnabled?: boolean;
  isWatermarked: boolean;
}): Promise<string> {
  const {
    jobDir,
    scene,
    sceneStartSec,
    width,
    height,
    aspectRatio,
    captionPreset,
    captionFont,
    languageCode,
    captionsEnabled = true,
    isWatermarked,
  } = params;
  const segFilename = `seg_${scene.idx}.mp4`;
  const segPath = safeJobFile(jobDir, segFilename);
  const segTmpFilename = `seg_${scene.idx}.tmp.mp4`;
  const segTmpPath = safeJobFile(jobDir, segTmpFilename);

  // Resume check: if valid completed segment already exists on disk, skip re-rendering
  if (fs.existsSync(segPath)) {
    const probe = await probeMediaStreams(segPath);
    if (
      probe &&
      probe.hasVideo &&
      probe.hasAudio &&
      probe.width === width &&
      probe.height === height &&
      probe.durationSec > 0.2
    ) {
      return segFilename;
    }
    await fsp.rm(segPath, { force: true }).catch(() => {});
  }

  const durationMs = Math.max(1000, scene.duration_ms || 3500);
  const durationSec = durationMs / 1000;
  const totalFrames = Math.max(RENDER_FPS, Math.round(durationSec * RENDER_FPS));
  const effects = normalizeSceneEffects(scene);
  const grid = getNoiseGridDimensions(aspectRatio);

  // Download image + voiceover + optional lip-sync clip buffers if available
  const wantLipSyncVideo =
    scene.lipsync_status === 'ready' && Boolean(scene.lipsync_video_url && scene.lipsync_video_url.trim());
  const [imgBuf, audioBuf, lipBuf] = await Promise.all([
    scene.image_url ? downloadAssetToBuffer(scene.image_url) : Promise.resolve(null),
    scene.audio_url ? downloadAssetToBuffer(scene.audio_url) : Promise.resolve(null),
    wantLipSyncVideo && scene.lipsync_video_url
      ? downloadAssetToBuffer(scene.lipsync_video_url)
      : Promise.resolve(null),
  ]);

  let hasValidLipSyncVideo = false;
  const lipFilename = `lip_${scene.idx}.mp4`;
  const lipPath = safeJobFile(jobDir, lipFilename);
  if (lipBuf && lipBuf.length >= 4096) {
    await fsp.writeFile(lipPath, lipBuf);
    const lipProbe = await probeMediaStreams(lipPath);
    if (lipProbe?.hasVideo && lipProbe.durationSec > 0.2) {
      hasValidLipSyncVideo = true;
    } else {
      await fsp.rm(lipPath, { force: true }).catch(() => {});
    }
  }

  let hasValidImage = false;
  const imgFilename = `img_${scene.idx}.bin`;
  const imgPath = safeJobFile(jobDir, imgFilename);
  if (!hasValidLipSyncVideo && imgBuf && imgBuf.length >= 64) {
    await fsp.writeFile(imgPath, imgBuf);
    hasValidImage = true;
  }

  let hasValidAudio = false;
  const audFilename = `aud_${scene.idx}.wav`;
  const audPath = safeJobFile(jobDir, audFilename);
  if (audioBuf && audioBuf.length >= 44) {
    await fsp.writeFile(audPath, audioBuf);
    const audProbe = await probeMediaStreams(audPath);
    if (audProbe?.hasAudio) {
      hasValidAudio = true;
    }
  }

  // Write static atmosphere vignette + legibility scrim PNG at grid resolution
  const vigRgba = new Uint8Array(grid.width * grid.height * 4);
  writeAtmosphereAndScrimRgbaBuffer(
    vigRgba,
    grid.width,
    grid.height,
    effects.noise_atmosphere,
    true,
  );
  const vigFilename = `vig_${scene.idx}.png`;
  await fsp.writeFile(safeJobFile(jobDir, vigFilename), encodeRgbaPng(grid.width, grid.height, vigRgba));

  // Write 8 looping procedural grain PNGs if grain is active
  const useNoise =
    effects.noise_enabled &&
    clampEffectPct(effects.noise_intensity, 0) > 1 &&
    clampEffectPct(effects.noise_opacity, 0) > 1;
  const noisePattern = `noise_${scene.idx}_%d.png`;
  if (useNoise) {
    const opacityScale = clampEffectPct(effects.noise_opacity, 0) / 100;
    const noiseRgba = new Uint8Array(grid.width * grid.height * 4);
    for (let f = 0; f < NOISE_LOOP_FRAMES; f++) {
      writeNoiseRgbaBuffer(
        noiseRgba,
        grid.width,
        grid.height,
        effects,
        Math.round(sceneStartSec * 16) + f * 3 + scene.idx * 17,
        opacityScale,
      );
      await fsp.writeFile(
        safeJobFile(jobDir, `noise_${scene.idx}_${f}.png`),
        encodeRgbaPng(grid.width, grid.height, noiseRgba),
      );
    }
  }

  // Write ASS subtitle file for captions (empty when captionsEnabled === false)
  const assFilename = `sub_${scene.idx}.ass`;
  const assContent = buildSegmentAssContent({
    width,
    height,
    aspectRatio,
    preset: captionPreset,
    captionFont,
    languageCode,
    narrationText: captionsEnabled ? scene.narration_text || '' : '',
    durationMs,
    pauseAfterMs: scene.pause_after_ms ?? 400,
    wordTimings: captionsEnabled ? scene.word_timings : null,
  });
  await fsp.writeFile(safeJobFile(jobDir, assFilename), assContent, 'utf8');

  const motion = buildMotionAndShakeExpr({
    preset: scene.motion_preset || 'slow_zoom_in',
    effects,
    totalFrames,
    sceneStartSec,
  });

  // Oversample slightly above target resolution so zoompan & shake stay razor-sharp
  const oversampleW = Math.round((width * 1.32) / 2) * 2;
  const oversampleH = Math.round((height * 1.32) / 2) * 2;
  const shakePad = motion.rotExpr ? 48 : 0;
  const zpW = width + shakePad;
  const zpH = height + shakePad;

  const atm = getAtmosphereParams(effects.noise_atmosphere);
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];

  // Input 0: Lip-sync MP4 clip, Scene image, or solid #09090B canvas fallback
  if (hasValidLipSyncVideo) {
    args.push('-i', lipFilename);
  } else if (hasValidImage) {
    args.push('-i', imgFilename);
  } else {
    args.push('-f', 'lavfi', '-i', `color=c=#09090B:s=${width}x${height}:r=${RENDER_FPS}:d=${durationSec.toFixed(3)}`);
  }

  // Input 1: Vignette + bottom scrim PNG
  args.push('-loop', '1', '-t', durationSec.toFixed(3), '-i', vigFilename);

  // Input 2 (optional): Procedural film grain sequence
  let nextInputIdx = 2;
  const noiseInputIdx = useNoise ? nextInputIdx++ : -1;
  if (useNoise) {
    args.push('-framerate', String(NOISE_LOOP_FPS), '-stream_loop', '-1', '-i', noisePattern);
  }

  // Last input: Voiceover WAV (or stereo 48kHz silence)
  const audioInputIdx = nextInputIdx;
  if (hasValidAudio) {
    args.push('-i', audFilename);
  } else {
    args.push('-f', 'lavfi', '-t', durationSec.toFixed(3), '-i', `anullsrc=r=${AUDIO_MIX_SPEC.sampleRate}:cl=stereo`);
  }

  // Video filtergraph
  const vFilters: string[] = [];
  if (hasValidLipSyncVideo) {
    const padTailSec = Math.max(2, Math.ceil(durationSec));
    vFilters.push(
      `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,` +
        `crop=${width}:${height},setsar=1,fps=${RENDER_FPS},` +
        `tpad=stop_mode=clone:stop_duration=${padTailSec},` +
        `trim=duration=${durationSec.toFixed(3)},setpts=PTS-STARTPTS,` +
        `eq=brightness=${atm.ffmpegBrightness.toFixed(3)}:contrast=${atm.contrastFactor.toFixed(3)}:saturation=${atm.saturateFactor.toFixed(3)},format=rgba[bg]`,
    );
  } else if (hasValidImage) {
    vFilters.push(
      `[0:v]scale=${oversampleW}:${oversampleH}:force_original_aspect_ratio=increase,` +
        `crop=${oversampleW}:${oversampleH},setsar=1,` +
        `zoompan=z='${motion.zoomExpr}':x='${motion.xExpr}':y='${motion.yExpr}':d=${totalFrames}:s=${zpW}x${zpH}:fps=${RENDER_FPS}` +
        (motion.rotExpr
          ? `,rotate='${motion.rotExpr}':ow=${zpW}:oh=${zpH}:c=#09090B,crop=${width}:${height}:${shakePad / 2}:${shakePad / 2}`
          : '') +
        `,eq=brightness=${atm.ffmpegBrightness.toFixed(3)}:contrast=${atm.contrastFactor.toFixed(3)}:saturation=${atm.saturateFactor.toFixed(3)},format=rgba[bg]`,
    );
  } else {
    vFilters.push(`[0:v]format=rgba[bg]`);
  }

  vFilters.push(`[1:v]scale=${width}:${height}:flags=bilinear,format=rgba[vig]`);
  vFilters.push(`[bg][vig]overlay=0:0:shortest=1[lit]`);

  let currentLabel = 'lit';
  if (useNoise && noiseInputIdx >= 0) {
    vFilters.push(`[${noiseInputIdx}:v]scale=${width}:${height}:flags=neighbor,format=rgba[grain]`);
    vFilters.push(`[${currentLabel}][grain]overlay=0:0:shortest=1[noisy]`);
    currentLabel = 'noisy';
  }

  // Burn voice-timed captions (ASS with bundled fontsdir)
  vFilters.push(`[${currentLabel}]${buildAssFilterExpr(assFilename)}[captioned]`);
  currentLabel = 'captioned';

  // Free-tier watermark
  if (isWatermarked) {
    const s = Math.min(width, height) / 1080;
    const wmSize = Math.max(18, Math.round(28 * s));
    const wmPad = Math.max(20, Math.round(36 * s));
    vFilters.push(
      `[${currentLabel}]drawtext=text='${escapeDrawtext(WATERMARK_TEXT)}':font=Noto Sans:fontsize=${wmSize}:fontcolor=white@0.72:x=w-tw-${wmPad}:y=${wmPad}[watermarked]`,
    );
    currentLabel = 'watermarked';
  }

  vFilters.push(`[${currentLabel}]format=yuv420p[vout]`);

  // Audio filtergraph (normalize any voice WAV to 48kHz stereo and pad/trim to exact scene duration)
  const audioFilter = `[${audioInputIdx}:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${durationSec.toFixed(3)},atrim=0:${durationSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;

  args.push(
    '-filter_complex',
    `${vFilters.join(';')};${audioFilter}`,
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-t',
    durationSec.toFixed(3),
    '-r',
    String(RENDER_FPS),
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    String(AUDIO_MIX_SPEC.sampleRate),
    '-ac',
    '2',
    '-threads',
    '2',
    segTmpFilename,
  );

  await withRetry(async () => {
    await fsp.rm(segTmpPath, { force: true }).catch(() => {});
    await execFileAsync('ffmpeg', args, {
      cwd: jobDir,
      timeout: SEGMENT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const probe = await probeMediaStreams(segTmpPath);
    if (!probe || !probe.hasVideo || !probe.hasAudio || probe.durationSec < 0.2) {
      throw new Error(`SEGMENT_VALIDATION_FAILED_${scene.idx}`);
    }
    await fsp.rename(segTmpPath, segPath);
  }, MAX_SEGMENT_ATTEMPTS);

  // Clean per-scene scratch inputs immediately so temp disk usage stays bounded
  const scratchToRemove = [
    lipPath,
    imgPath,
    audPath,
    safeJobFile(jobDir, vigFilename),
    safeJobFile(jobDir, assFilename),
  ];
  if (useNoise) {
    for (let f = 0; f < NOISE_LOOP_FRAMES; f++) {
      scratchToRemove.push(safeJobFile(jobDir, `noise_${scene.idx}_${f}.png`));
    }
  }
  await Promise.all(scratchToRemove.map((p) => fsp.rm(p, { force: true }).catch(() => {})));

  return segFilename;
}

export interface ConcatSfxSceneInput {
  idx: number;
  sfxUrl?: string | null;
  startSec: number;
  durationSec: number;
}

export async function concatAndMixFinalMp4(params: {
  jobDir: string;
  segmentFiles: string[];
  totalSec: number;
  width: number;
  height: number;
  musicTrackId?: string | null;
  musicBuffer?: Buffer | null;
  sfxEnabled?: boolean;
  sfxMixDb?: number;
  scenes?: ConcatSfxSceneInput[];
}): Promise<{ finalFilename: string; finalPath: string; musicAdded: boolean; sfxAdded: number }> {
  const {
    jobDir,
    segmentFiles,
    totalSec,
    width,
    height,
    musicTrackId,
    musicBuffer,
    sfxEnabled = false,
    sfxMixDb = -18,
    scenes = [],
  } = params;
  const concatTxtPath = safeJobFile(jobDir, 'concat.txt');
  const concatContent = segmentFiles.map((f) => `file '${f}'`).join('\n') + '\n';
  await fsp.writeFile(concatTxtPath, concatContent, 'utf8');

  const concatRawFile = 'concat_raw.mp4';
  await execFileAsync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', 'concat.txt', '-c', 'copy', concatRawFile],
    { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );

  const finalFilename = 'final.mp4';
  const finalPath = safeJobFile(jobDir, finalFilename);

  let musicFilenameToUse: string | null = null;
  let resolvedMusicBuf = musicBuffer ?? null;
  if (!resolvedMusicBuf && musicTrackId) {
    try {
      const track = await getMusicTrackById(musicTrackId);
      resolvedMusicBuf = track?.audio_url ? await downloadAssetToBuffer(track.audio_url) : null;
    } catch (musicErr) {
      console.warn('[renderer] music lookup failed, keeping voice-only mix:', musicErr);
    }
  }
  if (resolvedMusicBuf && resolvedMusicBuf.length > 64) {
    try {
      const musicFilename = 'bg_music.bin';
      const musicPath = safeJobFile(jobDir, musicFilename);
      await fsp.writeFile(musicPath, resolvedMusicBuf);
      const musicProbe = await probeMediaStreams(musicPath);
      if (musicProbe?.hasAudio) {
        musicFilenameToUse = musicFilename;
      }
    } catch (musicErr) {
      console.warn('[renderer] music probe failed, skipping music layer:', musicErr);
    }
  }

  const readySfxInputs: Array<{
    filename: string;
    startSec: number;
    durationSec: number;
  }> = [];

  if (sfxEnabled && scenes.length > 0) {
    for (const sc of scenes) {
      if (!sc.sfxUrl || !sc.sfxUrl.trim()) continue;
      try {
        const sfxBuf = await downloadAssetToBuffer(sc.sfxUrl);
        if (!sfxBuf || sfxBuf.length <= 64) continue;
        const sfxFilename = `sfx_${sc.idx}.bin`;
        const sfxPath = safeJobFile(jobDir, sfxFilename);
        await fsp.writeFile(sfxPath, sfxBuf);
        const sfxProbe = await probeMediaStreams(sfxPath);
        if (sfxProbe?.hasAudio) {
          readySfxInputs.push({
            filename: sfxFilename,
            startSec: Math.max(0, sc.startSec),
            durationSec: Math.max(0.25, sc.durationSec),
          });
        }
      } catch (sfxErr) {
        console.warn(`[renderer] failed preparing SFX for scene ${sc.idx}, skipping SFX:`, sfxErr);
      }
    }
  }

  let musicAdded = false;
  let sfxAdded = 0;

  if (musicFilenameToUse || readySfxInputs.length > 0) {
    const mixWith = async (useMusic: boolean, useSfx: boolean): Promise<boolean> => {
      const ffmpegInputs: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', concatRawFile];
      let nextInputIdx = 1;
      let musicInputIdx = -1;
      const sfxIndexed: Array<{ inputIdx: number; startSec: number; durationSec: number }> = [];

      if (useMusic && musicFilenameToUse) {
        ffmpegInputs.push('-stream_loop', '-1', '-i', musicFilenameToUse);
        musicInputIdx = nextInputIdx++;
      }
      if (useSfx) {
        for (const sfxIn of readySfxInputs) {
          ffmpegInputs.push('-i', sfxIn.filename);
          sfxIndexed.push({
            inputIdx: nextInputIdx++,
            startSec: sfxIn.startSec,
            durationSec: sfxIn.durationSec,
          });
        }
      }

      const filters: string[] = [];
      const sidechainNeedsCount = (musicInputIdx >= 0 ? 1 : 0) + (sfxIndexed.length > 0 ? 1 : 0);
      const splitCount = 1 + sidechainNeedsCount;
      const splitLabels = ['[v_main]'];
      if (musicInputIdx >= 0) splitLabels.push('[v_sc_mus]');
      if (sfxIndexed.length > 0) splitLabels.push('[v_sc_sfx]');

      filters.push(
        `[0:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=${splitCount}${splitLabels.join('')}`,
      );

      const mixBusLabels = ['[v_main]'];

      if (musicInputIdx >= 0) {
        const fadeInSec = Math.min(
          AUDIO_MIX_SPEC.fadeInMaxSec,
          totalSec * AUDIO_MIX_SPEC.fadeInMaxFraction,
        );
        const fadeOutSec = Math.min(
          AUDIO_MIX_SPEC.fadeOutMaxSec,
          totalSec * AUDIO_MIX_SPEC.fadeOutMaxFraction,
        );
        const fadeOutStart = Math.max(fadeInSec, totalSec - fadeOutSec);
        const musicVol = AUDIO_MIX_SPEC.defaultMusicVolume;

        filters.push(
          `[${musicInputIdx}:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `atrim=0:${totalSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
            `volume=${musicVol.toFixed(3)},` +
            `afade=t=in:st=0:d=${Math.max(0.1, fadeInSec).toFixed(3)},` +
            `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${Math.max(0.1, fadeOutSec).toFixed(3)}[mus_faded]`,
        );
        filters.push(
          `[mus_faded][v_sc_mus]sidechaincompress=threshold=0.015:ratio=2.2:attack=50:release=200:makeup=1[mus_ducked]`,
        );
        mixBusLabels.push('[mus_ducked]');
      }

      if (sfxIndexed.length > 0) {
        const clampedMixDb = Math.max(-40, Math.min(0, Number.isFinite(sfxMixDb) ? sfxMixDb : -18));
        const sfxLayerLabels: string[] = [];
        sfxIndexed.forEach((s, idx) => {
          const trimDur = Math.max(0.25, s.durationSec);
          const fadeOutSt = Math.max(0, trimDur - 0.12);
          const delayMs = Math.max(0, Math.round(s.startSec * 1000));
          const lbl = `[sfx_layer_${idx}]`;
          filters.push(
            `[${s.inputIdx}:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
              `atrim=0:${trimDur.toFixed(3)},asetpts=PTS-STARTPTS,` +
              `afade=t=in:st=0:d=0.05,afade=t=out:st=${fadeOutSt.toFixed(3)}:d=0.12,` +
              `adelay=${delayMs}|${delayMs},apad=whole_dur=${totalSec.toFixed(3)},atrim=0:${totalSec.toFixed(3)}${lbl}`,
          );
          sfxLayerLabels.push(lbl);
        });

        if (sfxLayerLabels.length === 1) {
          filters.push(`${sfxLayerLabels[0]}volume=${clampedMixDb.toFixed(1)}dB[sfx_bus]`);
        } else {
          filters.push(
            `${sfxLayerLabels.join('')}amix=inputs=${sfxLayerLabels.length}:duration=first:normalize=0,volume=${clampedMixDb.toFixed(1)}dB[sfx_bus]`,
          );
        }
        filters.push(
          `[sfx_bus][v_sc_sfx]sidechaincompress=threshold=0.02:ratio=2.8:attack=35:release=180:makeup=1[sfx_ducked]`,
        );
        mixBusLabels.push('[sfx_ducked]');
      }

      filters.push(
        `${mixBusLabels.join('')}amix=inputs=${mixBusLabels.length}:duration=first:normalize=0,alimiter=limit=0.95[aout]`,
      );

      await execFileAsync(
        'ffmpeg',
        [
          ...ffmpegInputs,
          '-filter_complex',
          filters.join(';'),
          '-map',
          '0:v',
          '-map',
          '[aout]',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          '-shortest',
          finalFilename,
        ],
        { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      );
      return true;
    };

    try {
      await mixWith(Boolean(musicFilenameToUse), readySfxInputs.length > 0);
      musicAdded = Boolean(musicFilenameToUse);
      sfxAdded = readySfxInputs.length;
    } catch (combinedErr) {
      console.warn('[renderer] combined music+sfx audio mix failed, attempting fallback:', combinedErr);
      if (musicFilenameToUse && readySfxInputs.length > 0) {
        try {
          await mixWith(true, false);
          musicAdded = true;
          sfxAdded = 0;
        } catch {
          musicAdded = false;
          sfxAdded = 0;
        }
      }
    }
  }

  if (!musicAdded && sfxAdded === 0) {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', concatRawFile, '-c', 'copy', '-movflags', '+faststart', finalFilename],
      { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );
  }

  const finalProbe = await probeMediaStreams(finalPath);
  if (
    !finalProbe ||
    !finalProbe.hasVideo ||
    !finalProbe.hasAudio ||
    finalProbe.videoCodec !== 'h264' ||
    finalProbe.width !== width ||
    finalProbe.height !== height
  ) {
    throw new Error('FINAL_MP4_VALIDATION_FAILED');
  }

  return { finalFilename, finalPath, musicAdded, sfxAdded };
}

// ---------------------------------------------------------------------------
// Background Render Job Runner
// ---------------------------------------------------------------------------

function hasRenderRefundForJob(projectId: string, jobId: string): boolean {
  const row = db
    .prepare(
      `SELECT id FROM credit_ledger WHERE project_id = ? AND job_id = ? AND reason = 'refund' LIMIT 1`,
    )
    .get(projectId, jobId);
  return Boolean(row);
}

function parseJobReservedCredits(metaJson?: string | null): number {
  if (!metaJson) return 0;
  try {
    const parsed = JSON.parse(metaJson) as { credits_reserved?: unknown };
    const n = Number(parsed?.credits_reserved ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  } catch {
    return 0;
  }
}

export async function runRenderVideoJob(projectId: string, jobId: string): Promise<void> {
  if (activeRenderJobs.has(jobId)) return;
  activeRenderJobs.add(jobId);
  const heartbeatTimer = setInterval(() => {
    touchJobHeartbeat(jobId);
  }, 20_000);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }
  touchJobHeartbeat(jobId);

  let jobDir: string | null = null;
  let shouldCleanupDir = false;

  try {
    const jobRow = db
      .prepare('SELECT id, status, meta_json FROM jobs WHERE id = ? AND project_id = ?')
      .get(jobId, projectId) as { id: string; status: string; meta_json?: string | null } | undefined;

    if (!jobRow || jobRow.status === 'completed' || jobRow.status === 'failed') {
      return;
    }
    jobDir = getSafeJobDir(jobId);

    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
      | {
          id: string;
          user_id: string;
          title: string;
          reel_language?: string | null;
          aspect_ratio?: string | null;
          caption_preset?: string | null;
          caption_font?: string | null;
          captions_enabled?: number;
          music_track_id?: string | null;
          is_free_watermarked?: number;
          status: string;
        }
      | undefined;

    if (!project || project.status !== 'ready') {
      throw new Error('PROJECT_NOT_READY');
    }

    const ffmpegOk = await checkFfmpegAvailable();
    if (!ffmpegOk) {
      throw new Error('FFMPEG_UNAVAILABLE');
    }

    const rawScenes = db
      .prepare('SELECT * FROM scenes WHERE project_id = ? ORDER BY idx ASC')
      .all(projectId) as Array<Record<string, unknown>>;

    if (rawScenes.length === 0) {
      throw new Error('NO_SCENES_TO_RENDER');
    }

    const aspectRatio: AspectRatio = project.aspect_ratio === '16:9' ? '16:9' : '9:16';
    const { width, height } = getRenderDimensions(aspectRatio);
    const captionPreset = (project.caption_preset || 'bold_pop') as CaptionPreset;
    const captionFont = project.caption_font ?? null;
    const languageCode = project.reel_language ?? null;
    const captionsEnabled =
      project.captions_enabled === undefined ? true : Boolean(project.captions_enabled);
    const isWatermarked = Boolean(project.is_free_watermarked);

    const hydratedScenes: Array<SceneItem & { idx: number }> = rawScenes.map((r) => {
      let wordTimings: WordTimestamp[] | null = null;
      if (r.word_timings_json) {
        try {
          const parsed = JSON.parse(String(r.word_timings_json));
          if (Array.isArray(parsed) && parsed.length > 0) {
            wordTimings = parsed as WordTimestamp[];
          }
        } catch {
          wordTimings = null;
        }
      }
      return {
        id: String(r.id),
        project_id: String(r.project_id),
        idx: Number(r.idx),
        narration_text: String(r.narration_text ?? ''),
        delivery_tags: [],
        pause_after_ms: Number(r.pause_after_ms ?? 400),
        image_prompt: String(r.image_prompt ?? ''),
        image_url: String(r.image_url ?? ''),
        motion_preset: String(r.motion_preset ?? 'slow_zoom_in') as MotionPreset,
        transition_preset: String(r.transition_preset ?? 'crossfade') as SceneItem['transition_preset'],
        caption_preset: r.caption_preset ? (String(r.caption_preset) as CaptionPreset) : null,
        on_screen_text: String(r.on_screen_text ?? ''),
        audio_url: r.audio_url ? String(r.audio_url) : null,
        audio_start_ms: r.audio_start_ms != null ? Number(r.audio_start_ms) : null,
        audio_end_ms: r.audio_end_ms != null ? Number(r.audio_end_ms) : null,
        word_timings: wordTimings,
        duration_ms: Math.max(1000, Number(r.duration_ms ?? 3500)),
        status: (r.status === 'failed' ? 'failed' : 'ready') as SceneItem['status'],
        noise_enabled: r.noise_enabled === undefined ? true : Boolean(r.noise_enabled),
        noise_color: String(r.noise_color ?? '#000000'),
        noise_size: Number(r.noise_size ?? 20),
        noise_intensity: Number(r.noise_intensity ?? 35),
        noise_atmosphere: Number(r.noise_atmosphere ?? 45),
        noise_opacity: Number(r.noise_opacity ?? 38),
        shake_enabled: r.shake_enabled === undefined ? true : Boolean(r.shake_enabled),
        shake_intensity: Number(r.shake_intensity ?? 35),
        lipsync_video_url: r.lipsync_video_ref ? String(r.lipsync_video_ref) : null,
        lipsync_status: (r.lipsync_status ? String(r.lipsync_status) : 'off') as SceneItem['lipsync_status'],
        sfx_url: r.sfx_url ? String(r.sfx_url) : null,
      };
    });

    // Precompute timeline start offsets so CapCut shake matches player continuity
    let cursorSec = 0;
    const sceneInputs = hydratedScenes.map((sc) => {
      const startSec = cursorSec;
      cursorSec += sc.duration_ms / 1000;
      return { scene: sc, sceneStartSec: startSec };
    });
    const totalSec = Math.max(1, cursorSec);

    await fsp.mkdir(jobDir, { recursive: true });

    const totalUnits = sceneInputs.length;
    let completedUnits = 0;
    const renderStartMs = Date.now();
    let newlyRenderedCount = 0;
    let newlyRenderedStartMs = 0;

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'render_video',
      step: 'render_segments',
      messageKey: 'reel.renderStepSegments',
      eventStatus: 'running',
      progressPct: 5,
      completedUnits: 0,
      totalUnits,
    });

    const segmentFiles = await mapWithConcurrency(sceneInputs, SEGMENT_CONCURRENCY, async (entry) => {
      const preExisting = fs.existsSync(safeJobFile(jobDir!, `seg_${entry.scene.idx}.mp4`));
      if (!preExisting && newlyRenderedStartMs === 0) {
        newlyRenderedStartMs = Date.now();
      }

      const segFile = await renderSingleSceneSegment({
        jobDir: jobDir!,
        scene: entry.scene,
        sceneStartSec: entry.sceneStartSec,
        width,
        height,
        aspectRatio,
        captionPreset: getEffectiveCaptionPreset(entry.scene, { caption_preset: captionPreset }),
        captionFont,
        languageCode,
        captionsEnabled,
        isWatermarked,
      });

      completedUnits += 1;
      if (!preExisting) newlyRenderedCount += 1;

      const remaining = Math.max(0, totalUnits - completedUnits);
      const elapsedForEta =
        newlyRenderedCount > 0 && newlyRenderedStartMs > 0
          ? (Date.now() - newlyRenderedStartMs) / newlyRenderedCount
          : (Date.now() - renderStartMs) / Math.max(1, completedUnits);
      const etaSeconds =
        remaining > 0 ? Math.max(2, Math.round((remaining * elapsedForEta) / 1000) + 4) : 4;

      updateJobAndEmit({
        jobId,
        projectId,
        type: 'render_video',
        step: 'render_segments',
        messageKey: 'reel.renderStepSegments',
        eventStatus: 'running',
        progressPct: Math.min(82, Math.round(5 + (completedUnits / totalUnits) * 77)),
        completedUnits,
        totalUnits,
        etaSeconds,
        recordEvent: false,
      });

      return segFile;
    });

    // Concatenate segments
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'render_video',
      step: 'render_concat',
      messageKey: 'reel.renderStepConcat',
      eventStatus: 'running',
      progressPct: 86,
      completedUnits: totalUnits,
      totalUnits,
      etaSeconds: 4,
    });

    const pricingSettings = getVideoPricingSettings();
    const { finalPath } = await concatAndMixFinalMp4({
      jobDir,
      segmentFiles,
      totalSec,
      width,
      height,
      musicTrackId: project.music_track_id,
      sfxEnabled: Boolean((project as { sfx_enabled?: number }).sfx_enabled),
      sfxMixDb: pricingSettings.sfx_mix_db,
      scenes: sceneInputs.map(({ scene, sceneStartSec }) => ({
        idx: scene.idx,
        sfxUrl: scene.sfx_url,
        startSec: sceneStartSec,
        durationSec: scene.duration_ms / 1000,
      })),
    });

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'render_video',
      step: 'render_upload',
      messageKey: 'reel.renderStepUpload',
      eventStatus: 'running',
      progressPct: 95,
      completedUnits: totalUnits,
      totalUnits,
      etaSeconds: 2,
    });

    const storagePath = `projects/${projectId}/renders/${jobId}.mp4`;
    const storageRef = await saveGeneratedVideoFromFile(storagePath, finalPath);
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE projects SET
         rendered_video_ref = ?,
         rendered_aspect_ratio = ?,
         rendered_at = ?,
         updated_at = ?
       WHERE id = ?`,
    ).run(storageRef, aspectRatio, now, now, projectId);

    await dispatchJobCompletionNotification({
      userId: project.user_id,
      projectId,
      projectTitle: project.title,
      jobId,
      jobType: 'render_video',
      status: 'completed',
    });

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'render_video',
      step: 'finish',
      messageKey: 'reel.renderReady',
      eventStatus: 'completed',
      progressPct: 100,
      completedUnits: totalUnits,
      totalUnits,
      etaSeconds: 0,
      resultRef: storageRef,
    });

    shouldCleanupDir = true;
  } catch (err) {
    console.error(`[renderer] job ${jobId} failed:`, err);
    shouldCleanupDir = true;

    const jobRow = db
      .prepare('SELECT meta_json FROM jobs WHERE id = ?')
      .get(jobId) as { meta_json?: string | null } | undefined;
    const projectRow = db
      .prepare('SELECT user_id, title FROM projects WHERE id = ?')
      .get(projectId) as { user_id: string; title?: string } | undefined;

    const reserved = parseJobReservedCredits(jobRow?.meta_json);
    if (reserved > 0 && projectRow && !hasRenderRefundForJob(projectId, jobId)) {
      refundCreditsToOriginalLots({
        userId: projectRow.user_id,
        amount: reserved,
        projectId,
        jobId,
        meta: { reason: 'render_video_failed', error: err instanceof Error ? err.message : String(err) },
      });
    }

    if (projectRow) {
      await dispatchJobCompletionNotification({
        userId: projectRow.user_id,
        projectId,
        projectTitle: projectRow.title || 'Your reel',
        jobId,
        jobType: 'render_video',
        status: 'failed',
        errorKey: 'reel.renderFailed',
      });
    }

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'render_video',
      step: 'failed',
      messageKey: 'reel.renderFailed',
      eventStatus: 'failed',
      progressPct: 0,
      errorKey: 'reel.renderFailed',
    });
  } finally {
    clearInterval(heartbeatTimer);
    activeRenderJobs.delete(jobId);
    if (shouldCleanupDir && jobDir) {
      await fsp.rm(jobDir, { recursive: true, force: true }).catch((cleanupErr) => {
        console.warn(`[renderer] failed cleaning temp dir ${jobDir}:`, cleanupErr);
      });
    }
  }
}

export function getRenderJobSignature(projectId: string, jobId: string): string {
  return crypto.createHash('sha256').update(`${projectId}:${jobId}`).digest('hex').slice(0, 12);
}

/**
 * Renders a single- or multi-scene project inline (used by Talking Avatar Studio
 * so generated clips arrive pre-rendered and immediately playable/downloadable).
 */
export async function renderProjectAssetsInline(params: {
  projectId: string;
  renderKey: string;
}): Promise<{ storageRef: string; aspectRatio: AspectRatio }> {
  const { projectId, renderKey } = params;
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
    | {
        id: string;
        reel_language?: string | null;
        aspect_ratio?: string | null;
        caption_preset?: string | null;
        caption_font?: string | null;
        captions_enabled?: number;
        music_track_id?: string | null;
        is_free_watermarked?: number;
      }
    | undefined;
  if (!project) throw new Error('PROJECT_NOT_FOUND');

  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) throw new Error('FFMPEG_UNAVAILABLE');

  const rawScenes = db
    .prepare('SELECT * FROM scenes WHERE project_id = ? ORDER BY idx ASC')
    .all(projectId) as Array<Record<string, unknown>>;
  if (rawScenes.length === 0) throw new Error('NO_SCENES_TO_RENDER');

  const aspectRatio: AspectRatio = project.aspect_ratio === '16:9' ? '16:9' : '9:16';
  const { width, height } = getRenderDimensions(aspectRatio);
  const captionPreset = (project.caption_preset || 'bold_pop') as CaptionPreset;
  const captionFont = project.caption_font ?? null;
  const languageCode = project.reel_language ?? null;
  const captionsEnabled =
    project.captions_enabled === undefined ? true : Boolean(project.captions_enabled);
  const isWatermarked = Boolean(project.is_free_watermarked);

  const jobDir = getSafeJobDir(renderKey);
  await fsp.mkdir(jobDir, { recursive: true });

  try {
    let cursorSec = 0;
    const segmentFiles: string[] = [];
    for (const r of rawScenes) {
      let wordTimings: WordTimestamp[] | null = null;
      if (r.word_timings_json) {
        try {
          const parsed = JSON.parse(String(r.word_timings_json));
          if (Array.isArray(parsed) && parsed.length > 0) wordTimings = parsed as WordTimestamp[];
        } catch {
          wordTimings = null;
        }
      }
      const durationMs = Math.max(1000, Number(r.duration_ms ?? 3500));
      const scene: SceneItem & { idx: number } = {
        id: String(r.id),
        project_id: String(r.project_id),
        idx: Number(r.idx),
        narration_text: String(r.narration_text ?? ''),
        delivery_tags: [],
        pause_after_ms: Number(r.pause_after_ms ?? 0),
        image_prompt: String(r.image_prompt ?? ''),
        image_url: String(r.image_url ?? ''),
        motion_preset: String(r.motion_preset ?? 'slow_zoom_in') as MotionPreset,
        transition_preset: String(r.transition_preset ?? 'crossfade') as SceneItem['transition_preset'],
        caption_preset: r.caption_preset ? (String(r.caption_preset) as CaptionPreset) : null,
        on_screen_text: String(r.on_screen_text ?? ''),
        audio_url: r.audio_url ? String(r.audio_url) : null,
        audio_start_ms: r.audio_start_ms != null ? Number(r.audio_start_ms) : null,
        audio_end_ms: r.audio_end_ms != null ? Number(r.audio_end_ms) : null,
        word_timings: wordTimings,
        duration_ms: durationMs,
        status: (r.status === 'failed' ? 'failed' : 'ready') as SceneItem['status'],
        noise_enabled: r.noise_enabled === undefined ? false : Boolean(r.noise_enabled),
        noise_color: String(r.noise_color ?? '#000000'),
        noise_size: Number(r.noise_size ?? 20),
        noise_intensity: Number(r.noise_intensity ?? 0),
        noise_atmosphere: Number(r.noise_atmosphere ?? 20),
        noise_opacity: Number(r.noise_opacity ?? 0),
        shake_enabled: r.shake_enabled === undefined ? false : Boolean(r.shake_enabled),
        shake_intensity: Number(r.shake_intensity ?? 0),
        lipsync_video_url: r.lipsync_video_ref ? String(r.lipsync_video_ref) : null,
        lipsync_status: (r.lipsync_status ? String(r.lipsync_status) : 'off') as SceneItem['lipsync_status'],
      };

      const seg = await renderSingleSceneSegment({
        jobDir,
        scene,
        sceneStartSec: cursorSec,
        width,
        height,
        aspectRatio,
        captionPreset: getEffectiveCaptionPreset(scene, { caption_preset: captionPreset }),
        captionFont,
        languageCode,
        captionsEnabled,
        isWatermarked,
      });
      segmentFiles.push(seg);
      cursorSec += durationMs / 1000;
    }

    const pricingSettings = getVideoPricingSettings();
    let sfxCursorSec = 0;
    const inlineSfxScenes = rawScenes.map((r) => {
      const durSec = Math.max(1000, Number(r.duration_ms ?? 3500)) / 1000;
      const startSec = sfxCursorSec;
      sfxCursorSec += durSec;
      return {
        idx: Number(r.idx),
        sfxUrl: r.sfx_url ? String(r.sfx_url) : null,
        startSec,
        durationSec: durSec,
      };
    });

    const { finalPath } = await concatAndMixFinalMp4({
      jobDir,
      segmentFiles,
      totalSec: Math.max(1, cursorSec),
      width,
      height,
      musicTrackId: project.music_track_id,
      sfxEnabled: Boolean((project as { sfx_enabled?: number }).sfx_enabled),
      sfxMixDb: pricingSettings.sfx_mix_db,
      scenes: inlineSfxScenes,
    });

    const storagePath = `projects/${projectId}/renders/${renderKey}.mp4`;
    const storageRef = await saveGeneratedVideoFromFile(storagePath, finalPath);
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE projects
       SET rendered_video_ref = ?, rendered_aspect_ratio = ?, rendered_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(storageRef, aspectRatio, now, now, projectId);

    return { storageRef, aspectRatio };
  } finally {
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface FullModeStitchClipInput {
  clipIndex: number;
  sceneIndex: number;
  kind: 'generate' | 'extend';
  localPath: string;
  requestedSeconds: number;
  extendIncludesSource: boolean;
}

/**
 * Selects the minimal non-overlapping set of clips per scene.
 * When ffprobe confirms an extend clip contains the full source+continuation MP4,
 * preceding clips in that scene chain are replaced by the extended output so frames/audio are never duplicated.
 */
export function selectEffectiveFullModeClips<
  T extends {
    clipIndex: number;
    sceneIndex: number;
    kind: 'generate' | 'extend';
    requestedSeconds: number;
    extendIncludesSource: boolean;
  },
>(clips: T[]): Array<{ clip: T; sceneTargetSec: number }> {
  const byScene = new Map<number, T[]>();
  for (const clip of [...clips].sort((a, b) => a.clipIndex - b.clipIndex)) {
    const arr = byScene.get(clip.sceneIndex) ?? [];
    arr.push(clip);
    byScene.set(clip.sceneIndex, arr);
  }

  const selected: Array<{ clip: T; sceneTargetSec: number }> = [];
  const sceneIndices = Array.from(byScene.keys()).sort((a, b) => a - b);

  for (const sIdx of sceneIndices) {
    const chain = byScene.get(sIdx) ?? [];
    const sceneTargetSec = chain.reduce((sum, c) => sum + Math.max(1, c.requestedSeconds), 0);
    let activeChain: T[] = [];
    for (const c of chain) {
      if (c.kind === 'extend' && c.extendIncludesSource) {
        activeChain = [c];
      } else {
        activeChain.push(c);
      }
    }
    for (let i = 0; i < activeChain.length; i++) {
      // Only cap a collapsed whole-scene extend clip to sceneTargetSec; individual continuation clips keep their requested duration
      const targetForClip =
        activeChain.length === 1 ? sceneTargetSec : Math.max(1, activeChain[i].requestedSeconds);
      selected.push({ clip: activeChain[i], sceneTargetSec: targetForClip });
    }
  }

  return selected;
}

/**
 * Normalizes and stitches full-mode AI video clips in a local directory:
 * - Preserves native clip audio (adds stereo silence only if a clip lacks an audio stream)
 * - Trims any billing overshoot to targetTotalSec
 * - Applies free-tier watermark when isWatermarked is true
 * - Does NOT mix TTS narration, SFX, or background music (Phase 2 native-audio mode)
 */
export async function stitchFullModeVideoClipsLocal(params: {
  jobDir: string;
  clips: FullModeStitchClipInput[];
  width: number;
  height: number;
  targetTotalSec: number;
  isWatermarked: boolean;
}): Promise<{ finalPath: string; thumbnailPath: string | null; actualDurationSec: number }> {
  const { jobDir, clips, width, height, targetTotalSec, isWatermarked } = params;
  if (clips.length === 0) {
    throw new Error('NO_VIDEO_CLIPS_TO_STITCH');
  }
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    throw new Error('FFMPEG_UNAVAILABLE');
  }

  await fsp.mkdir(jobDir, { recursive: true });
  const selected = selectEffectiveFullModeClips(clips);
  const segmentFiles: string[] = [];
  let sumNormalizedSec = 0;

  for (let i = 0; i < selected.length; i++) {
    const { clip, sceneTargetSec } = selected[i];
    const probe = await probeMediaStreams(clip.localPath);
    if (!probe || !probe.hasVideo || probe.durationSec < 0.2) {
      throw new Error(`VIDEO_CLIP_PROBE_FAILED_${clip.clipIndex}`);
    }

    const trimSec =
      probe.durationSec > sceneTargetSec + 0.08
        ? sceneTargetSec
        : Math.max(0.25, probe.durationSec);
    sumNormalizedSec += trimSec;

    const segFilename = `vseg_${i}_${clip.clipIndex}.mp4`;
    const segTmpFilename = `vseg_${i}_${clip.clipIndex}.tmp.mp4`;
    const segPath = safeJobFile(jobDir, segFilename);
    const segTmpPath = safeJobFile(jobDir, segTmpFilename);

    const vFilters: string[] = [
      `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,` +
        `crop=${width}:${height},setsar=1,fps=${RENDER_FPS},trim=duration=${trimSec.toFixed(3)},setpts=PTS-STARTPTS`,
    ];
    let vLabel = 'vscaled';
    vFilters[0] = `${vFilters[0]}[${vLabel}]`;

    if (isWatermarked) {
      const s = Math.min(width, height) / 1080;
      const wmSize = Math.max(18, Math.round(28 * s));
      const wmPad = Math.max(20, Math.round(36 * s));
      vFilters.push(
        `[${vLabel}]drawtext=text='${escapeDrawtext(WATERMARK_TEXT)}':font=Noto Sans:fontsize=${wmSize}:fontcolor=white@0.72:x=w-tw-${wmPad}:y=${wmPad}[vwm]`,
      );
      vLabel = 'vwm';
    }
    vFilters.push(`[${vLabel}]format=yuv420p[vout]`);

    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', clip.localPath];
    let audioFilter = '';
    if (probe.hasAudio) {
      audioFilter = `[0:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${trimSec.toFixed(3)},atrim=0:${trimSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;
    } else {
      args.push(
        '-f',
        'lavfi',
        '-t',
        trimSec.toFixed(3),
        '-i',
        `anullsrc=r=${AUDIO_MIX_SPEC.sampleRate}:cl=stereo`,
      );
      audioFilter = `[1:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${trimSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;
    }

    args.push(
      '-filter_complex',
      `${vFilters.join(';')};${audioFilter}`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-t',
      trimSec.toFixed(3),
      '-r',
      String(RENDER_FPS),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      String(AUDIO_MIX_SPEC.sampleRate),
      '-ac',
      '2',
      '-threads',
      '2',
      segTmpFilename,
    );

    await fsp.rm(segTmpPath, { force: true }).catch(() => {});
    await execFileAsync('ffmpeg', args, {
      cwd: jobDir,
      timeout: SEGMENT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const segProbe = await probeMediaStreams(segTmpPath);
    if (!segProbe || !segProbe.hasVideo || !segProbe.hasAudio || segProbe.durationSec < 0.2) {
      throw new Error(`VIDEO_SEGMENT_VALIDATION_FAILED_${clip.clipIndex}`);
    }
    await fsp.rename(segTmpPath, segPath);
    segmentFiles.push(segFilename);
  }

  const concatTxtPath = safeJobFile(jobDir, 'vconcat.txt');
  await fsp.writeFile(
    concatTxtPath,
    segmentFiles.map((f) => `file '${f}'`).join('\n') + '\n',
    'utf8',
  );

  const concatRawFile = 'vconcat_raw.mp4';
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      'vconcat.txt',
      '-c',
      'copy',
      concatRawFile,
    ],
    { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );

  const finalFilename = 'final.mp4';
  const finalPath = safeJobFile(jobDir, finalFilename);
  const clampedTargetSec = Math.max(1, targetTotalSec);

  if (sumNormalizedSec > clampedTargetSec + 0.08) {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        concatRawFile,
        '-t',
        clampedTargetSec.toFixed(3),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '22',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        finalFilename,
      ],
      { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );
  } else {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        concatRawFile,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        finalFilename,
      ],
      { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );
  }

  const finalProbe = await probeMediaStreams(finalPath);
  if (
    !finalProbe ||
    !finalProbe.hasVideo ||
    !finalProbe.hasAudio ||
    finalProbe.videoCodec !== 'h264' ||
    finalProbe.width !== width ||
    finalProbe.height !== height
  ) {
    throw new Error('FINAL_VIDEO_MP4_VALIDATION_FAILED');
  }

  let thumbnailPath: string | null = null;
  try {
    const thumbFile = 'thumb.jpg';
    const thumbFull = safeJobFile(jobDir, thumbFile);
    const seekSec = Math.min(0.25, Math.max(0, finalProbe.durationSec * 0.1));
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seekSec.toFixed(3),
        '-i',
        finalFilename,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        thumbFile,
      ],
      { cwd: jobDir, timeout: 15_000 },
    );
    if (fs.existsSync(thumbFull)) {
      thumbnailPath = thumbFull;
    }
  } catch {
    thumbnailPath = null;
  }

  return {
    finalPath,
    thumbnailPath,
    actualDurationSec: Number(finalProbe.durationSec.toFixed(3)),
  };
}

export interface NarratedVideoSceneTrack {
  sceneIndex: number;
  narrationText: string;
  voiceStorageRef?: string | null;
  voiceLocalPath?: string | null;
  voiceSeconds?: number | null;
  wordTimings?: WordTimestamp[] | null;
}

/**
 * Stitches a narrated AI Video project locally:
 * - Preserves each clip's normalized ambient audio (or stereo silence if silent)
 * - Aligns each scene's narration audio to that scene's start offset via adelay
 * - Ducks native clip audio under narration using sidechaincompress
 * - Burns ASS captions aligned across the multi-scene timeline + optional free watermark
 * - Applies consistent loudness normalization (-16 LUFS) + limiter (0.95) to avoid clipping
 */
export async function stitchNarratedVideoProjectLocal(params: {
  jobDir: string;
  clips: FullModeStitchClipInput[];
  sceneAudioTracks: NarratedVideoSceneTrack[];
  width: number;
  height: number;
  aspectRatio: AspectRatio;
  targetTotalSec: number;
  captionsEnabled: boolean;
  captionPreset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  isWatermarked: boolean;
}): Promise<{ finalPath: string; thumbnailPath: string | null; actualDurationSec: number }> {
  const {
    jobDir,
    clips,
    sceneAudioTracks,
    width,
    height,
    aspectRatio,
    targetTotalSec,
    captionsEnabled,
    captionPreset,
    captionFont,
    languageCode,
    isWatermarked,
  } = params;
  if (clips.length === 0) {
    throw new Error('NO_VIDEO_CLIPS_TO_STITCH');
  }
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    throw new Error('FFMPEG_UNAVAILABLE');
  }

  await fsp.mkdir(jobDir, { recursive: true });
  const selected = selectEffectiveFullModeClips(clips);
  const segmentFiles: string[] = [];
  const sceneTimelineMap = new Map<number, { startSec: number; durationSec: number }>();
  let timelineCursorSec = 0;

  for (let i = 0; i < selected.length; i++) {
    const { clip, sceneTargetSec } = selected[i];
    const probe = await probeMediaStreams(clip.localPath);
    if (!probe || !probe.hasVideo || probe.durationSec < 0.2) {
      throw new Error(`VIDEO_CLIP_PROBE_FAILED_${clip.clipIndex}`);
    }

    const trimSec =
      probe.durationSec > sceneTargetSec + 0.08
        ? sceneTargetSec
        : Math.max(0.25, probe.durationSec);

    const existingSceneWindow = sceneTimelineMap.get(clip.sceneIndex);
    if (!existingSceneWindow) {
      sceneTimelineMap.set(clip.sceneIndex, {
        startSec: timelineCursorSec,
        durationSec: trimSec,
      });
    } else {
      existingSceneWindow.durationSec += trimSec;
    }
    timelineCursorSec += trimSec;

    const segFilename = `vnseg_${i}_${clip.clipIndex}.mp4`;
    const segTmpFilename = `vnseg_${i}_${clip.clipIndex}.tmp.mp4`;
    const segPath = safeJobFile(jobDir, segFilename);
    const segTmpPath = safeJobFile(jobDir, segTmpFilename);

    const vFilter =
      `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,` +
      `crop=${width}:${height},setsar=1,fps=${RENDER_FPS},trim=duration=${trimSec.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p[vout]`;

    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', clip.localPath];
    let audioFilter = '';
    if (probe.hasAudio) {
      audioFilter = `[0:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${trimSec.toFixed(3)},atrim=0:${trimSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;
    } else {
      args.push(
        '-f',
        'lavfi',
        '-t',
        trimSec.toFixed(3),
        '-i',
        `anullsrc=r=${AUDIO_MIX_SPEC.sampleRate}:cl=stereo`,
      );
      audioFilter = `[1:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${trimSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;
    }

    args.push(
      '-filter_complex',
      `${vFilter};${audioFilter}`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-t',
      trimSec.toFixed(3),
      '-r',
      String(RENDER_FPS),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      String(AUDIO_MIX_SPEC.sampleRate),
      '-ac',
      '2',
      '-threads',
      '2',
      segTmpFilename,
    );

    await fsp.rm(segTmpPath, { force: true }).catch(() => {});
    await execFileAsync('ffmpeg', args, {
      cwd: jobDir,
      timeout: SEGMENT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const segProbe = await probeMediaStreams(segTmpPath);
    if (!segProbe || !segProbe.hasVideo || !segProbe.hasAudio || segProbe.durationSec < 0.2) {
      throw new Error(`VIDEO_SEGMENT_VALIDATION_FAILED_${clip.clipIndex}`);
    }
    await fsp.rename(segTmpPath, segPath);
    segmentFiles.push(segFilename);
  }

  const concatTxtPath = safeJobFile(jobDir, 'vnconcat.txt');
  await fsp.writeFile(
    concatTxtPath,
    segmentFiles.map((f) => `file '${f}'`).join('\n') + '\n',
    'utf8',
  );

  const concatRawFile = 'vnconcat_raw.mp4';
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      'vnconcat.txt',
      '-c',
      'copy',
      concatRawFile,
    ],
    { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );

  const clampedTargetSec = Math.max(1, targetTotalSec);
  const finalDurSec =
    timelineCursorSec > clampedTargetSec + 0.08 ? clampedTargetSec : timelineCursorSec;

  // Resolve active scene windows in chronological order
  const orderedTracks = [...sceneAudioTracks].sort((a, b) => a.sceneIndex - b.sceneIndex);
  const timelineScenes: Array<{
    sceneIndex: number;
    startSec: number;
    durationSec: number;
    narrationText: string;
    voiceLocalPath: string | null;
    voiceSeconds: number | null;
    wordTimings: WordTimestamp[] | null;
  }> = [];

  for (const track of orderedTracks) {
    const win = sceneTimelineMap.get(track.sceneIndex);
    if (!win) continue;
    const remaining = Math.max(0, finalDurSec - win.startSec);
    if (remaining <= 0.1) continue;
    timelineScenes.push({
      sceneIndex: track.sceneIndex,
      startSec: win.startSec,
      durationSec: Math.min(win.durationSec, remaining),
      narrationText: track.narrationText || '',
      voiceLocalPath: track.voiceLocalPath ?? null,
      voiceSeconds: track.voiceSeconds ?? null,
      wordTimings: track.wordTimings ?? null,
    });
  }

  // Write timeline ASS subtitles if captions are enabled and dialogue exists
  const assFilename = 'narr_captions.ass';
  let hasAssCaptions = false;
  if (captionsEnabled && timelineScenes.some((s) => s.narrationText.trim().length > 0)) {
    const assContent = buildMultiSceneAssContent({
      width,
      height,
      aspectRatio,
      preset: captionPreset,
      captionFont,
      languageCode,
      segments: timelineScenes,
    });
    if (assContent.includes('Dialogue:')) {
      await fsp.writeFile(safeJobFile(jobDir, assFilename), assContent, 'utf8');
      hasAssCaptions = true;
    }
  }

  // Probe valid scene narration audio tracks
  const readyAudioTracks: Array<{
    inputIdx: number;
    localPath: string;
    startSec: number;
    durationSec: number;
  }> = [];

  const finalArgs: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', concatRawFile];
  let nextInputIdx = 1;
  for (const sc of timelineScenes) {
    if (!sc.voiceLocalPath || !fs.existsSync(sc.voiceLocalPath)) continue;
    const audProbe = await probeMediaStreams(sc.voiceLocalPath);
    if (!audProbe?.hasAudio || audProbe.durationSec < 0.05) continue;
    finalArgs.push('-i', sc.voiceLocalPath);
    readyAudioTracks.push({
      inputIdx: nextInputIdx++,
      localPath: sc.voiceLocalPath,
      startSec: sc.startSec,
      durationSec: sc.durationSec,
    });
  }

  // Video filtergraph (trim overshoot + ASS captions + free watermark)
  const vFilters: string[] = [];
  let vLabel = 'vbase';
  vFilters.push(`[0:v]trim=0:${finalDurSec.toFixed(3)},setpts=PTS-STARTPTS[${vLabel}]`);

  if (hasAssCaptions) {
    vFilters.push(`[${vLabel}]${buildAssFilterExpr(assFilename)}[vcap]`);
    vLabel = 'vcap';
  }

  if (isWatermarked) {
    const s = Math.min(width, height) / 1080;
    const wmSize = Math.max(18, Math.round(28 * s));
    const wmPad = Math.max(20, Math.round(36 * s));
    vFilters.push(
      `[${vLabel}]drawtext=text='${escapeDrawtext(WATERMARK_TEXT)}':font=Noto Sans:fontsize=${wmSize}:fontcolor=white@0.72:x=w-tw-${wmPad}:y=${wmPad}[vwm]`,
    );
    vLabel = 'vwm';
  }
  vFilters.push(`[${vLabel}]format=yuv420p[vout]`);

  // Audio filtergraph: per-scene narration aligned to sceneStartSec + native clip audio ducked via sidechaincompress + loudnorm + alimiter
  const aFilters: string[] = [];
  aFilters.push(
    `[0:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
      `apad=whole_dur=${finalDurSec.toFixed(3)},atrim=0:${finalDurSec.toFixed(3)},asetpts=PTS-STARTPTS[clip_base]`,
  );

  if (readyAudioTracks.length > 0) {
    const narLabels: string[] = [];
    readyAudioTracks.forEach((tr, idx) => {
      const capSec = Math.max(0.25, tr.durationSec);
      const delayMs = Math.max(0, Math.round(tr.startSec * 1000));
      const lbl = `[nar_${idx}]`;
      aFilters.push(
        `[${tr.inputIdx}:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
          `atrim=0:${capSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
          `afade=t=in:st=0:d=0.015,` +
          `adelay=${delayMs}|${delayMs},apad=whole_dur=${finalDurSec.toFixed(3)},atrim=0:${finalDurSec.toFixed(3)}${lbl}`,
      );
      narLabels.push(lbl);
    });

    if (narLabels.length === 1) {
      aFilters.push(`${narLabels[0]}asplit=2[nar_main][nar_sc]`);
    } else {
      aFilters.push(
        `${narLabels.join('')}amix=inputs=${narLabels.length}:duration=first:normalize=0,asplit=2[nar_main][nar_sc]`,
      );
    }

    aFilters.push(`[clip_base]volume=0.85[clip_pre]`);
    aFilters.push(
      `[clip_pre][nar_sc]sidechaincompress=threshold=0.015:ratio=2.8:attack=35:release=220:makeup=1[clip_ducked]`,
    );
    aFilters.push(
      `[nar_main][clip_ducked]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.95[aout]`,
    );
  } else {
    aFilters.push(`[clip_base]loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.95[aout]`);
  }

  const finalFilename = 'final.mp4';
  const finalPath = safeJobFile(jobDir, finalFilename);

  await execFileAsync(
    'ffmpeg',
    [
      ...finalArgs,
      '-filter_complex',
      `${vFilters.join(';')};${aFilters.join(';')}`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-t',
      finalDurSec.toFixed(3),
      '-r',
      String(RENDER_FPS),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      String(AUDIO_MIX_SPEC.sampleRate),
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      finalFilename,
    ],
    { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );

  const finalProbe = await probeMediaStreams(finalPath);
  if (
    !finalProbe ||
    !finalProbe.hasVideo ||
    !finalProbe.hasAudio ||
    finalProbe.videoCodec !== 'h264' ||
    finalProbe.width !== width ||
    finalProbe.height !== height
  ) {
    throw new Error('FINAL_NARRATED_VIDEO_MP4_VALIDATION_FAILED');
  }

  let thumbnailPath: string | null = null;
  try {
    const thumbFile = 'thumb.jpg';
    const thumbFull = safeJobFile(jobDir, thumbFile);
    const seekSec = Math.min(0.25, Math.max(0, finalProbe.durationSec * 0.1));
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seekSec.toFixed(3),
        '-i',
        finalFilename,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        thumbFile,
      ],
      { cwd: jobDir, timeout: 15_000 },
    );
    if (fs.existsSync(thumbFull)) {
      thumbnailPath = thumbFull;
    }
  } catch {
    thumbnailPath = null;
  }

  return {
    finalPath,
    thumbnailPath,
    actualDurationSec: Number(finalProbe.durationSec.toFixed(3)),
  };
}

export interface UnifiedTimelineSceneInput {
  sceneIndex: number;
  sourceType: 'ai_clip' | 'animated_image';
  targetSeconds: number;
  clips?: FullModeStitchClipInput[];
  imageLocalPath?: string | null;
  motionPreset?: MotionPreset;
  narrationText?: string;
  voiceLocalPath?: string | null;
  voiceSeconds?: number | null;
  wordTimings?: WordTimestamp[] | null;
  sfxLocalPath?: string | null;
  sfxDurationMs?: number;
  noiseEnabled?: boolean;
  noiseColor?: string;
  noiseSize?: number;
  noiseIntensity?: number;
  noiseAtmosphere?: number;
  noiseOpacity?: number;
  shakeEnabled?: boolean;
  shakeIntensity?: number;
}

/**
 * Unified timeline renderer for mixed `ai_clip` + `animated_image` video projects:
 * - Normalizes every segment (AI video clips or animated keyframe + existing motion/grain pipeline)
 *   to identical width x height, RENDER_FPS, yuv420p, 48kHz stereo fltp with short audio fades at joins.
 * - Concatenates into a single continuous timeline, burns unified multi-scene ASS captions + watermark.
 * - Mixes native clip audio + Phase 5 SFX (attenuated by sfxMixDb & fade-in/out) + narration with sidechain ducking,
 *   plus loudnorm (-16 LUFS) + alimiter.
 */
export async function renderUnifiedVideoProjectLocal(params: {
  jobDir: string;
  scenes: UnifiedTimelineSceneInput[];
  width: number;
  height: number;
  aspectRatio: AspectRatio;
  targetTotalSec: number;
  narration: boolean;
  captionsEnabled: boolean;
  captionPreset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  sfxEnabled?: boolean;
  sfxMixDb?: number;
  isWatermarked: boolean;
  joinAudioFadeSec?: number;
}): Promise<{ finalPath: string; thumbnailPath: string | null; actualDurationSec: number }> {
  const {
    jobDir,
    scenes,
    width,
    height,
    aspectRatio,
    targetTotalSec,
    narration,
    captionsEnabled,
    captionPreset,
    captionFont,
    languageCode,
    sfxEnabled = false,
    sfxMixDb = -18,
    isWatermarked,
    joinAudioFadeSec = 0.04,
  } = params;

  if (scenes.length === 0) {
    throw new Error('NO_SCENES_TO_RENDER');
  }
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    throw new Error('FFMPEG_UNAVAILABLE');
  }

  await fsp.mkdir(jobDir, { recursive: true });
  const orderedScenes = [...scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);
  const segmentFiles: string[] = [];
  const sceneTimelineMap = new Map<number, { startSec: number; durationSec: number }>();
  let timelineCursorSec = 0;

  const oversampleW = Math.round((width * 1.32) / 2) * 2;
  const oversampleH = Math.round((height * 1.32) / 2) * 2;
  const grid = getNoiseGridDimensions(aspectRatio);
  const fadeSec = Math.max(0.01, Math.min(0.2, joinAudioFadeSec));

  for (const sc of orderedScenes) {
    if (sc.sourceType === 'ai_clip') {
      const selectedClips = selectEffectiveFullModeClips(sc.clips ?? []);
      if (selectedClips.length === 0) {
        throw new Error(`MISSING_AI_CLIPS_FOR_SCENE_${sc.sceneIndex}`);
      }
      for (let i = 0; i < selectedClips.length; i++) {
        const { clip, sceneTargetSec } = selectedClips[i];
        const probe = await probeMediaStreams(clip.localPath);
        if (!probe || !probe.hasVideo || probe.durationSec < 0.2) {
          throw new Error(`VIDEO_CLIP_PROBE_FAILED_${clip.clipIndex}`);
        }

        const effectiveTarget = sc.targetSeconds > 0 ? Math.min(sc.targetSeconds, sceneTargetSec) : sceneTargetSec;
        const trimSec =
          probe.durationSec > effectiveTarget + 0.08
            ? effectiveTarget
            : Math.max(0.25, probe.durationSec);

        const existingWin = sceneTimelineMap.get(sc.sceneIndex);
        if (!existingWin) {
          sceneTimelineMap.set(sc.sceneIndex, {
            startSec: timelineCursorSec,
            durationSec: trimSec,
          });
        } else {
          existingWin.durationSec += trimSec;
        }
        timelineCursorSec += trimSec;

        const segFilename = `useg_clip_${sc.sceneIndex}_${i}_${clip.clipIndex}.mp4`;
        const segTmpFilename = `useg_clip_${sc.sceneIndex}_${i}_${clip.clipIndex}.tmp.mp4`;
        const segPath = safeJobFile(jobDir, segFilename);
        const segTmpPath = safeJobFile(jobDir, segTmpFilename);

        const vFilter =
          `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,` +
          `crop=${width}:${height},setsar=1,fps=${RENDER_FPS},trim=duration=${trimSec.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p[vout]`;

        const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', clip.localPath];
        let audioFilter = '';
        const fadeOutStart = Math.max(0, trimSec - fadeSec);
        if (probe.hasAudio) {
          audioFilter =
            `[0:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `apad=whole_dur=${trimSec.toFixed(3)},atrim=0:${trimSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
            `afade=t=in:st=0:d=${fadeSec.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeSec.toFixed(3)}[aout]`;
        } else {
          args.push(
            '-f',
            'lavfi',
            '-t',
            trimSec.toFixed(3),
            '-i',
            `anullsrc=r=${AUDIO_MIX_SPEC.sampleRate}:cl=stereo`,
          );
          audioFilter =
            `[1:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `atrim=0:${trimSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;
        }

        args.push(
          '-filter_complex',
          `${vFilter};${audioFilter}`,
          '-map',
          '[vout]',
          '-map',
          '[aout]',
          '-t',
          trimSec.toFixed(3),
          '-r',
          String(RENDER_FPS),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '22',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-ar',
          String(AUDIO_MIX_SPEC.sampleRate),
          '-ac',
          '2',
          '-threads',
          '2',
          segTmpFilename,
        );

        await fsp.rm(segTmpPath, { force: true }).catch(() => {});
        await execFileAsync('ffmpeg', args, {
          cwd: jobDir,
          timeout: SEGMENT_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
        });
        const segProbe = await probeMediaStreams(segTmpPath);
        if (!segProbe || !segProbe.hasVideo || !segProbe.hasAudio || segProbe.durationSec < 0.2) {
          throw new Error(`VIDEO_SEGMENT_VALIDATION_FAILED_${clip.clipIndex}`);
        }
        await fsp.rename(segTmpPath, segPath);
        segmentFiles.push(segFilename);
      }
    } else {
      // 'animated_image': keyframe rendered through the existing motion + atmosphere + optional grain pipeline
      const durationSec = Math.max(1, Number(sc.targetSeconds || 4));
      const totalFrames = Math.max(RENDER_FPS, Math.round(durationSec * RENDER_FPS));
      const sceneStartSec = timelineCursorSec;

      sceneTimelineMap.set(sc.sceneIndex, {
        startSec: sceneStartSec,
        durationSec,
      });
      timelineCursorSec += durationSec;

      const effects = normalizeSceneEffects({
        noise_enabled: sc.noiseEnabled,
        noise_color: sc.noiseColor,
        noise_size: sc.noiseSize,
        noise_intensity: sc.noiseIntensity,
        noise_atmosphere: sc.noiseAtmosphere,
        noise_opacity: sc.noiseOpacity,
        shake_enabled: sc.shakeEnabled,
        shake_intensity: sc.shakeIntensity,
      });
      const motion = buildMotionAndShakeExpr({
        preset: sc.motionPreset || 'slow_zoom_in',
        effects,
        totalFrames,
        sceneStartSec,
      });
      const shakePad = motion.rotExpr ? 48 : 0;
      const zpW = width + shakePad;
      const zpH = height + shakePad;
      const atm = getAtmosphereParams(effects.noise_atmosphere);

      const hasValidImage = Boolean(sc.imageLocalPath && fs.existsSync(sc.imageLocalPath));
      const vigFilename = `uvig_${sc.sceneIndex}.png`;
      const vigRgba = new Uint8Array(grid.width * grid.height * 4);
      writeAtmosphereAndScrimRgbaBuffer(
        vigRgba,
        grid.width,
        grid.height,
        effects.noise_atmosphere,
        true,
      );
      await fsp.writeFile(safeJobFile(jobDir, vigFilename), encodeRgbaPng(grid.width, grid.height, vigRgba));

      const useNoise =
        effects.noise_enabled &&
        clampEffectPct(effects.noise_intensity, 0) > 1 &&
        clampEffectPct(effects.noise_opacity, 0) > 1;
      const noisePattern = `unoise_${sc.sceneIndex}_%d.png`;
      if (useNoise) {
        const opacityScale = clampEffectPct(effects.noise_opacity, 0) / 100;
        const noiseRgba = new Uint8Array(grid.width * grid.height * 4);
        for (let f = 0; f < NOISE_LOOP_FRAMES; f++) {
          writeNoiseRgbaBuffer(
            noiseRgba,
            grid.width,
            grid.height,
            effects,
            Math.round(sceneStartSec * 16) + f * 3 + sc.sceneIndex * 17,
            opacityScale,
          );
          await fsp.writeFile(
            safeJobFile(jobDir, `unoise_${sc.sceneIndex}_${f}.png`),
            encodeRgbaPng(grid.width, grid.height, noiseRgba),
          );
        }
      }

      const segFilename = `useg_img_${sc.sceneIndex}.mp4`;
      const segTmpFilename = `useg_img_${sc.sceneIndex}.tmp.mp4`;
      const segPath = safeJobFile(jobDir, segFilename);
      const segTmpPath = safeJobFile(jobDir, segTmpFilename);

      const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
      if (hasValidImage && sc.imageLocalPath) {
        args.push('-i', sc.imageLocalPath);
      } else {
        args.push(
          '-f',
          'lavfi',
          '-i',
          `color=c=#09090B:s=${width}x${height}:r=${RENDER_FPS}:d=${durationSec.toFixed(3)}`,
        );
      }
      args.push('-loop', '1', '-t', durationSec.toFixed(3), '-i', vigFilename);

      let nextInputIdx = 2;
      const noiseInputIdx = useNoise ? nextInputIdx++ : -1;
      if (useNoise) {
        args.push('-framerate', String(NOISE_LOOP_FPS), '-stream_loop', '-1', '-i', noisePattern);
      }
      const silenceInputIdx = nextInputIdx;
      args.push(
        '-f',
        'lavfi',
        '-t',
        durationSec.toFixed(3),
        '-i',
        `anullsrc=r=${AUDIO_MIX_SPEC.sampleRate}:cl=stereo`,
      );

      const vFilters: string[] = [];
      if (hasValidImage) {
        vFilters.push(
          `[0:v]scale=${oversampleW}:${oversampleH}:force_original_aspect_ratio=increase,` +
            `crop=${oversampleW}:${oversampleH},setsar=1,` +
            `zoompan=z='${motion.zoomExpr}':x='${motion.xExpr}':y='${motion.yExpr}':d=${totalFrames}:s=${zpW}x${zpH}:fps=${RENDER_FPS}` +
            (motion.rotExpr
              ? `,rotate='${motion.rotExpr}':ow=${zpW}:oh=${zpH}:c=#09090B,crop=${width}:${height}:${shakePad / 2}:${shakePad / 2}`
              : '') +
            `,eq=brightness=${atm.ffmpegBrightness.toFixed(3)}:contrast=${atm.contrastFactor.toFixed(3)}:saturation=${atm.saturateFactor.toFixed(3)},format=rgba[bg]`,
        );
      } else {
        vFilters.push(`[0:v]format=rgba[bg]`);
      }

      vFilters.push(`[1:v]scale=${width}:${height}:flags=bilinear,format=rgba[vig]`);
      vFilters.push(`[bg][vig]overlay=0:0:shortest=1[lit]`);

      let curLabel = 'lit';
      if (useNoise && noiseInputIdx >= 0) {
        vFilters.push(`[${noiseInputIdx}:v]scale=${width}:${height}:flags=neighbor,format=rgba[grain]`);
        vFilters.push(`[${curLabel}][grain]overlay=0:0:shortest=1[noisy]`);
        curLabel = 'noisy';
      }
      vFilters.push(`[${curLabel}]trim=duration=${durationSec.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p[vout]`);

      const audioFilter = `[${silenceInputIdx}:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${durationSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;

      args.push(
        '-filter_complex',
        `${vFilters.join(';')};${audioFilter}`,
        '-map',
        '[vout]',
        '-map',
        '[aout]',
        '-t',
        durationSec.toFixed(3),
        '-r',
        String(RENDER_FPS),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '22',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        String(AUDIO_MIX_SPEC.sampleRate),
        '-ac',
        '2',
        '-threads',
        '2',
        segTmpFilename,
      );

      await fsp.rm(segTmpPath, { force: true }).catch(() => {});
      await execFileAsync('ffmpeg', args, {
        cwd: jobDir,
        timeout: SEGMENT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      });
      const segProbe = await probeMediaStreams(segTmpPath);
      if (!segProbe || !segProbe.hasVideo || !segProbe.hasAudio || segProbe.durationSec < 0.2) {
        throw new Error(`ANIMATED_IMAGE_SEGMENT_VALIDATION_FAILED_${sc.sceneIndex}`);
      }
      await fsp.rename(segTmpPath, segPath);
      segmentFiles.push(segFilename);
    }
  }

  const concatTxtPath = safeJobFile(jobDir, 'uconcat.txt');
  await fsp.writeFile(
    concatTxtPath,
    segmentFiles.map((f) => `file '${f}'`).join('\n') + '\n',
    'utf8',
  );

  const concatRawFile = 'uconcat_raw.mp4';
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      'uconcat.txt',
      '-c',
      'copy',
      concatRawFile,
    ],
    { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );

  const clampedTargetSec = Math.max(1, targetTotalSec);
  const finalDurSec =
    timelineCursorSec > clampedTargetSec + 0.08 ? clampedTargetSec : timelineCursorSec;

  const timelineScenes: Array<{
    sceneIndex: number;
    startSec: number;
    durationSec: number;
    narrationText: string;
    voiceLocalPath: string | null;
    voiceSeconds: number | null;
    wordTimings: WordTimestamp[] | null;
    sfxLocalPath: string | null;
    sfxDurationMs: number;
  }> = [];

  for (const sc of orderedScenes) {
    const win = sceneTimelineMap.get(sc.sceneIndex);
    if (!win) continue;
    const remaining = Math.max(0, finalDurSec - win.startSec);
    if (remaining <= 0.1) continue;
    timelineScenes.push({
      sceneIndex: sc.sceneIndex,
      startSec: win.startSec,
      durationSec: Math.min(win.durationSec, remaining),
      narrationText: sc.narrationText || '',
      voiceLocalPath: sc.voiceLocalPath ?? null,
      voiceSeconds: sc.voiceSeconds ?? null,
      wordTimings: sc.wordTimings ?? null,
      sfxLocalPath: sc.sfxLocalPath ?? null,
      sfxDurationMs: sc.sfxDurationMs ?? 0,
    });
  }

  const assFilename = 'u_captions.ass';
  let hasAssCaptions = false;
  if (
    narration &&
    captionsEnabled &&
    timelineScenes.some((s) => s.narrationText.trim().length > 0)
  ) {
    const assContent = buildMultiSceneAssContent({
      width,
      height,
      aspectRatio,
      preset: captionPreset,
      captionFont,
      languageCode,
      segments: timelineScenes,
    });
    if (assContent.includes('Dialogue:')) {
      await fsp.writeFile(safeJobFile(jobDir, assFilename), assContent, 'utf8');
      hasAssCaptions = true;
    }
  }

  const finalArgs: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', concatRawFile];
  let nextInputIdx = 1;

  const readyVoiceTracks: Array<{
    inputIdx: number;
    startSec: number;
    durationSec: number;
  }> = [];
  if (narration) {
    for (const sc of timelineScenes) {
      if (!sc.voiceLocalPath || !fs.existsSync(sc.voiceLocalPath)) continue;
      const audProbe = await probeMediaStreams(sc.voiceLocalPath);
      if (!audProbe?.hasAudio || audProbe.durationSec < 0.05) continue;
      finalArgs.push('-i', sc.voiceLocalPath);
      readyVoiceTracks.push({
        inputIdx: nextInputIdx++,
        startSec: sc.startSec,
        durationSec: sc.durationSec,
      });
    }
  }

  const readySfxTracks: Array<{
    inputIdx: number;
    startSec: number;
    durationSec: number;
  }> = [];
  if (sfxEnabled) {
    for (const sc of timelineScenes) {
      if (!sc.sfxLocalPath || !fs.existsSync(sc.sfxLocalPath)) continue;
      const sfxProbe = await probeMediaStreams(sc.sfxLocalPath);
      if (!sfxProbe?.hasAudio || sfxProbe.durationSec < 0.05) continue;
      finalArgs.push('-i', sc.sfxLocalPath);
      const maxSfxDur = sc.sfxDurationMs > 0 ? sc.sfxDurationMs / 1000 : sfxProbe.durationSec;
      readySfxTracks.push({
        inputIdx: nextInputIdx++,
        startSec: sc.startSec,
        durationSec: Math.max(0.4, Math.min(sc.durationSec, maxSfxDur)),
      });
    }
  }

  // Video filtergraph
  const vFilters: string[] = [];
  let vLabel = 'vbase';
  vFilters.push(`[0:v]trim=0:${finalDurSec.toFixed(3)},setpts=PTS-STARTPTS[${vLabel}]`);

  if (hasAssCaptions) {
    vFilters.push(`[${vLabel}]${buildAssFilterExpr(assFilename)}[vcap]`);
    vLabel = 'vcap';
  }
  if (isWatermarked) {
    const s = Math.min(width, height) / 1080;
    const wmSize = Math.max(18, Math.round(28 * s));
    const wmPad = Math.max(20, Math.round(36 * s));
    vFilters.push(
      `[${vLabel}]drawtext=text='${escapeDrawtext(WATERMARK_TEXT)}':font=Noto Sans:fontsize=${wmSize}:fontcolor=white@0.72:x=w-tw-${wmPad}:y=${wmPad}[vwm]`,
    );
    vLabel = 'vwm';
  }
  vFilters.push(`[${vLabel}]format=yuv420p[vout]`);

  // Unified Audio filtergraph: clip base + optional narration + optional SFX (ducked under narration at sfxMixDb)
  const aFilters: string[] = [];
  aFilters.push(
    `[0:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
      `apad=whole_dur=${finalDurSec.toFixed(3)},atrim=0:${finalDurSec.toFixed(3)},asetpts=PTS-STARTPTS[clip_base]`,
  );

  const hasNarTracks = readyVoiceTracks.length > 0;
  const hasSfxTracks = readySfxTracks.length > 0;

  if (hasNarTracks) {
    const narLabels: string[] = [];
    readyVoiceTracks.forEach((tr, idx) => {
      const capSec = Math.max(0.25, tr.durationSec);
      const delayMs = Math.max(0, Math.round(tr.startSec * 1000));
      const lbl = `[nar_${idx}]`;
      aFilters.push(
        `[${tr.inputIdx}:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
          `atrim=0:${capSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
          `afade=t=in:st=0:d=0.015,` +
          `adelay=${delayMs}|${delayMs},apad=whole_dur=${finalDurSec.toFixed(3)},atrim=0:${finalDurSec.toFixed(3)}${lbl}`,
      );
      narLabels.push(lbl);
    });

    if (hasSfxTracks) {
      if (narLabels.length === 1) {
        aFilters.push(`${narLabels[0]}asplit=3[nar_main][nar_sc_clip][nar_sc_sfx]`);
      } else {
        aFilters.push(
          `${narLabels.join('')}amix=inputs=${narLabels.length}:duration=first:normalize=0,asplit=3[nar_main][nar_sc_clip][nar_sc_sfx]`,
        );
      }
    } else if (narLabels.length === 1) {
      aFilters.push(`${narLabels[0]}asplit=2[nar_main][nar_sc_clip]`);
    } else {
      aFilters.push(
        `${narLabels.join('')}amix=inputs=${narLabels.length}:duration=first:normalize=0,asplit=2[nar_main][nar_sc_clip]`,
      );
    }

    aFilters.push(`[clip_base]volume=0.85[clip_pre]`);
    aFilters.push(
      `[clip_pre][nar_sc_clip]sidechaincompress=threshold=0.015:ratio=2.8:attack=35:release=220:makeup=1[clip_bus]`,
    );
  } else {
    aFilters.push(`[clip_base]acopy[clip_bus]`);
  }

  if (hasSfxTracks) {
    const clampedMixDb = Math.max(-40, Math.min(0, Number(sfxMixDb) || -18));
    const sfxLabels: string[] = [];
    readySfxTracks.forEach((tr, idx) => {
      const capSec = Math.max(0.4, tr.durationSec);
      const fadeOutSt = Math.max(0.05, capSec - 0.12);
      const delayMs = Math.max(0, Math.round(tr.startSec * 1000));
      const lbl = `[sfx_${idx}]`;
      aFilters.push(
        `[${tr.inputIdx}:a]aresample=${AUDIO_MIX_SPEC.sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
          `atrim=0:${capSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
          `afade=t=in:st=0:d=0.05,afade=t=out:st=${fadeOutSt.toFixed(3)}:d=0.12,` +
          `adelay=${delayMs}|${delayMs},apad=whole_dur=${finalDurSec.toFixed(3)},atrim=0:${finalDurSec.toFixed(3)}${lbl}`,
      );
      sfxLabels.push(lbl);
    });

    if (sfxLabels.length === 1) {
      aFilters.push(`${sfxLabels[0]}volume=${clampedMixDb}dB[sfx_pre]`);
    } else {
      aFilters.push(
        `${sfxLabels.join('')}amix=inputs=${sfxLabels.length}:duration=first:normalize=0,volume=${clampedMixDb}dB[sfx_pre]`,
      );
    }

    if (hasNarTracks) {
      aFilters.push(
        `[sfx_pre][nar_sc_sfx]sidechaincompress=threshold=0.02:ratio=2.6:attack=25:release=220:makeup=1[sfx_bus]`,
      );
    } else {
      aFilters.push(`[sfx_pre]acopy[sfx_bus]`);
    }
  }

  const mixInputs: string[] = ['[clip_bus]'];
  if (hasNarTracks) mixInputs.push('[nar_main]');
  if (hasSfxTracks) mixInputs.push('[sfx_bus]');

  if (mixInputs.length === 1) {
    aFilters.push(`${mixInputs[0]}loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.95[aout]`);
  } else {
    aFilters.push(
      `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.95[aout]`,
    );
  }

  const finalFilename = 'final.mp4';
  const finalPath = safeJobFile(jobDir, finalFilename);

  await execFileAsync(
    'ffmpeg',
    [
      ...finalArgs,
      '-filter_complex',
      `${vFilters.join(';')};${aFilters.join(';')}`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-t',
      finalDurSec.toFixed(3),
      '-r',
      String(RENDER_FPS),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      String(AUDIO_MIX_SPEC.sampleRate),
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      finalFilename,
    ],
    { cwd: jobDir, timeout: FINAL_MUX_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );

  const finalProbe = await probeMediaStreams(finalPath);
  if (
    !finalProbe ||
    !finalProbe.hasVideo ||
    !finalProbe.hasAudio ||
    finalProbe.videoCodec !== 'h264' ||
    finalProbe.width !== width ||
    finalProbe.height !== height
  ) {
    throw new Error('FINAL_UNIFIED_VIDEO_MP4_VALIDATION_FAILED');
  }

  let thumbnailPath: string | null = null;
  try {
    const thumbFile = 'thumb.jpg';
    const thumbFull = safeJobFile(jobDir, thumbFile);
    const seekSec = Math.min(0.25, Math.max(0, finalProbe.durationSec * 0.1));
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seekSec.toFixed(3),
        '-i',
        finalFilename,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        thumbFile,
      ],
      { cwd: jobDir, timeout: 15_000 },
    );
    if (fs.existsSync(thumbFull)) {
      thumbnailPath = thumbFull;
    }
  } catch {
    thumbnailPath = null;
  }

  return {
    finalPath,
    thumbnailPath,
    actualDurationSec: Number(finalProbe.durationSec.toFixed(3)),
  };
}

export async function stitchFullModeVideoClips(params: {
  projectId: string;
  renderKey: string;
  aspectRatio: AspectRatio;
  targetTotalSec: number;
  isWatermarked: boolean;
  narration?: boolean;
  captionsEnabled?: boolean;
  captionPreset?: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  sfxEnabled?: boolean;
  sfxMixDb?: number;
  sceneAudioTracks?: NarratedVideoSceneTrack[];
  unifiedScenes?: Array<{
    sceneIndex: number;
    sourceType: 'ai_clip' | 'animated_image';
    targetSeconds: number;
    imageStorageRef?: string | null;
    motionPreset?: MotionPreset;
    narrationText?: string;
    voiceStorageRef?: string | null;
    voiceLocalPath?: string | null;
    voiceSeconds?: number | null;
    wordTimings?: WordTimestamp[] | null;
    sfxStorageRef?: string | null;
    sfxLocalPath?: string | null;
    sfxDurationMs?: number;
    noiseEnabled?: boolean;
    shakeEnabled?: boolean;
  }>;
  clips: Array<{
    clipIndex: number;
    sceneIndex: number;
    kind: 'generate' | 'extend';
    storageRef: string;
    requestedSeconds: number;
    extendIncludesSource: boolean;
  }>;
}): Promise<{
  storageRef: string;
  thumbnailRef: string | null;
  actualDurationSec: number;
  aspectRatio: AspectRatio;
}> {
  const {
    projectId,
    renderKey,
    aspectRatio,
    targetTotalSec,
    isWatermarked,
    narration = false,
    captionsEnabled = true,
    captionPreset = 'bold_pop',
    captionFont = null,
    languageCode = null,
    sfxEnabled = false,
    sfxMixDb = -18,
    sceneAudioTracks = [],
    unifiedScenes,
    clips,
  } = params;
  const { width, height } = getRenderDimensions(aspectRatio);
  const jobDir = getSafeJobDir(renderKey);
  await fsp.mkdir(jobDir, { recursive: true });

  try {
    const localClips: FullModeStitchClipInput[] = [];
    for (const clip of [...clips].sort((a, b) => a.clipIndex - b.clipIndex)) {
      const buf = await downloadAssetToBuffer(clip.storageRef);
      if (!buf || buf.length < 4096) {
        throw new Error(`VIDEO_CLIP_DOWNLOAD_FAILED_${clip.clipIndex}`);
      }
      const localPath = safeJobFile(jobDir, `raw_clip_${clip.clipIndex}.mp4`);
      await fsp.writeFile(localPath, buf);
      localClips.push({
        clipIndex: clip.clipIndex,
        sceneIndex: clip.sceneIndex,
        kind: clip.kind,
        localPath,
        requestedSeconds: clip.requestedSeconds,
        extendIncludesSource: clip.extendIncludesSource,
      });
    }

    let finalPath: string;
    let thumbnailPath: string | null;
    let actualDurationSec: number;

    if (unifiedScenes && unifiedScenes.length > 0) {
      const clipsByScene = new Map<number, FullModeStitchClipInput[]>();
      for (const c of localClips) {
        const list = clipsByScene.get(c.sceneIndex) ?? [];
        list.push(c);
        clipsByScene.set(c.sceneIndex, list);
      }

      const localUnifiedScenes: UnifiedTimelineSceneInput[] = [];
      for (const sc of [...unifiedScenes].sort((a, b) => a.sceneIndex - b.sceneIndex)) {
        let imageLocalPath: string | null = null;
        if (sc.sourceType === 'animated_image' && sc.imageStorageRef) {
          const imgBuf = await downloadAssetToBuffer(sc.imageStorageRef);
          if (imgBuf && imgBuf.length >= 64) {
            imageLocalPath = safeJobFile(jobDir, `u_img_${sc.sceneIndex}.bin`);
            await fsp.writeFile(imageLocalPath, imgBuf);
          }
        }

        let voiceLocalPath: string | null = sc.voiceLocalPath ?? null;
        if (narration && !voiceLocalPath && sc.voiceStorageRef) {
          const audBuf = await downloadAssetToBuffer(sc.voiceStorageRef);
          if (audBuf && audBuf.length > 64) {
            voiceLocalPath = safeJobFile(jobDir, `u_voice_${sc.sceneIndex}.wav`);
            await fsp.writeFile(voiceLocalPath, audBuf);
          }
        }

        let sfxLocalPath: string | null = sc.sfxLocalPath ?? null;
        if (sfxEnabled && !sfxLocalPath && sc.sfxStorageRef) {
          const sfxBuf = await downloadAssetToBuffer(sc.sfxStorageRef);
          if (sfxBuf && sfxBuf.length > 64) {
            sfxLocalPath = safeJobFile(jobDir, `u_sfx_${sc.sceneIndex}.wav`);
            await fsp.writeFile(sfxLocalPath, sfxBuf);
          }
        }

        localUnifiedScenes.push({
          sceneIndex: sc.sceneIndex,
          sourceType: sc.sourceType,
          targetSeconds: sc.targetSeconds,
          clips: clipsByScene.get(sc.sceneIndex) ?? [],
          imageLocalPath,
          motionPreset: sc.motionPreset ?? 'slow_zoom_in',
          narrationText: sc.narrationText ?? '',
          voiceLocalPath,
          voiceSeconds: sc.voiceSeconds ?? null,
          wordTimings: sc.wordTimings ?? null,
          sfxLocalPath,
          sfxDurationMs: sc.sfxDurationMs ?? 0,
          noiseEnabled: sc.noiseEnabled,
          shakeEnabled: sc.shakeEnabled,
        });
      }

      const unifiedRes = await renderUnifiedVideoProjectLocal({
        jobDir,
        scenes: localUnifiedScenes,
        width,
        height,
        aspectRatio,
        targetTotalSec,
        narration,
        captionsEnabled,
        captionPreset,
        captionFont,
        languageCode,
        sfxEnabled,
        sfxMixDb,
        isWatermarked,
      });
      finalPath = unifiedRes.finalPath;
      thumbnailPath = unifiedRes.thumbnailPath;
      actualDurationSec = unifiedRes.actualDurationSec;
    } else if (narration) {
      const localTracks: NarratedVideoSceneTrack[] = [];
      for (const track of sceneAudioTracks) {
        let voiceLocalPath: string | null = track.voiceLocalPath ?? null;
        if (!voiceLocalPath && track.voiceStorageRef) {
          const audBuf = await downloadAssetToBuffer(track.voiceStorageRef);
          if (audBuf && audBuf.length > 64) {
            voiceLocalPath = safeJobFile(jobDir, `voice_scene_${track.sceneIndex}.wav`);
            await fsp.writeFile(voiceLocalPath, audBuf);
          }
        }
        localTracks.push({
          ...track,
          voiceLocalPath,
        });
      }

      const narratedRes = await stitchNarratedVideoProjectLocal({
        jobDir,
        clips: localClips,
        sceneAudioTracks: localTracks,
        width,
        height,
        aspectRatio,
        targetTotalSec,
        captionsEnabled,
        captionPreset,
        captionFont,
        languageCode,
        isWatermarked,
      });
      finalPath = narratedRes.finalPath;
      thumbnailPath = narratedRes.thumbnailPath;
      actualDurationSec = narratedRes.actualDurationSec;
    } else {
      const legacyRes = await stitchFullModeVideoClipsLocal({
        jobDir,
        clips: localClips,
        width,
        height,
        targetTotalSec,
        isWatermarked,
      });
      finalPath = legacyRes.finalPath;
      thumbnailPath = legacyRes.thumbnailPath;
      actualDurationSec = legacyRes.actualDurationSec;
    }

    const storagePath = `projects/${projectId}/renders/${renderKey}.mp4`;
    const storageRef = await saveGeneratedVideoFromFile(storagePath, finalPath);

    let thumbnailRef: string | null = null;
    if (thumbnailPath) {
      try {
        const thumbBuf = await fsp.readFile(thumbnailPath);
        if (thumbBuf.length > 64) {
          thumbnailRef = await uploadBufferToStorage({
            bucket: BUCKETS.GENERATED_MEDIA,
            storagePath: `projects/${projectId}/thumbnails/${renderKey}.jpg`,
            buffer: thumbBuf,
            contentType: 'image/jpeg',
            upsert: true,
          });
        }
      } catch (thumbErr) {
        console.warn('[renderer] video thumbnail upload warning:', thumbErr);
      }
    }

    return {
      storageRef,
      thumbnailRef,
      actualDurationSec,
      aspectRatio,
    };
  } finally {
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extracts the final clean video frame from a local MP4 file as a JPEG.
 * Used for Story Mode inter-scene last-frame chaining so characters & setting persist.
 */
export async function extractLastFrameFromVideoFileLocal(
  videoPath: string,
  outImagePath: string,
): Promise<string> {
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    throw new Error('FFMPEG_UNAVAILABLE');
  }
  const probe = await probeMediaStreams(videoPath);
  if (!probe || !probe.hasVideo || probe.durationSec < 0.1) {
    throw new Error('LAST_FRAME_SOURCE_VIDEO_INVALID');
  }

  await fsp.mkdir(path.dirname(outImagePath), { recursive: true });
  await fsp.rm(outImagePath, { force: true }).catch(() => {});

  const seekFallbackSec = Math.max(0, probe.durationSec - 0.12);
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-sseof',
        '-0.12',
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        outImagePath,
      ],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
    );
  } catch {
    await fsp.rm(outImagePath, { force: true }).catch(() => {});
  }

  const firstStat = await fsp.stat(outImagePath).catch(() => null);
  if (!firstStat || firstStat.size < 128) {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seekFallbackSec.toFixed(3),
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        outImagePath,
      ],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
    );
  }

  const stat = await fsp.stat(outImagePath).catch(() => null);
  if (!stat || stat.size < 128) {
    throw new Error('LAST_FRAME_EXTRACTION_FAILED');
  }
  return outImagePath;
}

export async function extractLastFrameFromStorageRef(
  projectId: string,
  clipIndex: number,
  videoStorageRef: string,
): Promise<string> {
  const buf = await downloadAssetToBuffer(videoStorageRef);
  if (!buf || buf.length < 1024) {
    throw new Error(`LAST_FRAME_DOWNLOAD_FAILED_${clipIndex}`);
  }
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-lastframe-'));
  try {
    const videoFile = path.join(tmpDir, `clip_${clipIndex}.mp4`);
    const frameFile = path.join(tmpDir, `frame_${clipIndex}.jpg`);
    await fsp.writeFile(videoFile, buf);
    await extractLastFrameFromVideoFileLocal(videoFile, frameFile);
    const frameBuf = await fsp.readFile(frameFile);
    return await uploadBufferToStorage({
      bucket: BUCKETS.GENERATED_MEDIA,
      storagePath: `projects/${projectId}/frames/lastframe_clip_${clipIndex}_${Date.now()}.jpg`,
      buffer: frameBuf,
      contentType: 'image/jpeg',
      upsert: true,
    });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

