/**
 * Media validation, WAV header integrity, real OLA speed adjustment,
 * magic-byte inspection, and real audio duration parsing.
 */

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  REFERENCE_UPLOAD_CONFIG,
  type ReferenceFileCategory,
} from '../src/shared/referenceConfig.ts';

const execFileAsync = promisify(execFile);

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB (legacy audio/image endpoints)
export const MAX_AUDIO_DURATION_S = REFERENCE_UPLOAD_CONFIG.audioMaxDurationSeconds;

export type AllowedMime =
  | 'audio/mpeg'
  | 'audio/wav'
  | 'audio/mp4'
  | 'audio/ogg'
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp';

export type AllowedReferenceMime =
  | AllowedMime
  | 'application/pdf'
  | 'video/mp4'
  | 'video/quicktime'
  | 'video/webm'
  | 'application/zip';

/**
 * Ensures a WAV buffer has a valid 44-byte RIFF/WAVE PCM header.
 * Gemini TTS may return raw 24 kHz 16-bit mono PCM without a RIFF header.
 */
export function ensureValidWavBuffer(
  raw: Buffer,
  sampleRate = 24000,
  numChannels = 1,
  bitsPerSample = 16,
): Buffer {
  // Gemini unary TTS returns a complete RIFF/WAVE file; keep it untouched and wrap only raw PCM.
  if (
    raw.length >= 44 &&
    raw.toString('ascii', 0, 4) === 'RIFF' &&
    raw.toString('ascii', 8, 12) === 'WAVE'
  ) {
    return raw;
  }

  // Ensure even byte length for 16-bit PCM
  const pcmLen = bitsPerSample === 16 ? raw.length - (raw.length % 2) : raw.length;
  const pcmData = pcmLen === raw.length ? raw : raw.subarray(0, pcmLen);

  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format = 1
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmData.length, 40);

  return Buffer.concat([header, pcmData]);
}

export interface ParsedWav {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number;
  durationMs: number;
}

export function parseWavInfo(buf: Buffer): ParsedWav | null {
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let sampleRate = 24000;
  let numChannels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;

    if (chunkId === 'fmt ' && chunkSize >= 16 && chunkStart + 16 <= buf.length) {
      numChannels = buf.readUInt16LE(chunkStart + 2);
      sampleRate = buf.readUInt32LE(chunkStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = chunkStart;
      dataLength = Math.min(chunkSize, buf.length - chunkStart);
      break;
    }

    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || sampleRate <= 0 || numChannels <= 0 || bitsPerSample <= 0) {
    return null;
  }

  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const durationMs = Math.max(100, Math.round((dataLength / byteRate) * 1000));
  return {
    sampleRate,
    numChannels,
    bitsPerSample,
    dataOffset,
    dataLength,
    durationMs,
  };
}

/**
 * Overlap-Add (OLA) pitch-preserving time-stretch for 16-bit mono PCM WAV.
 * speed > 1.0 makes speech faster (shorter); speed < 1.0 makes speech slower (longer).
 * Clamped to [0.85, 1.15].
 */
export function timeStretchWav(
  wavBuf: Buffer,
  rawSpeed: number,
): { buffer: Buffer; durationMs: number } {
  const validWav = ensureValidWavBuffer(wavBuf);
  const info = parseWavInfo(validWav);
  if (!info) {
    return { buffer: validWav, durationMs: 3000 };
  }

  const speed = Math.max(0.85, Math.min(1.15, Number.isFinite(rawSpeed) ? rawSpeed : 1.0));
  if (Math.abs(speed - 1.0) < 0.01 || info.numChannels !== 1 || info.bitsPerSample !== 16) {
    return { buffer: validWav, durationMs: info.durationMs };
  }

  const numSamples = Math.floor(info.dataLength / 2);
  if (numSamples < 2048) {
    return { buffer: validWav, durationMs: info.durationMs };
  }

  const input = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    input[i] = validWav.readInt16LE(info.dataOffset + i * 2) / 32768;
  }

  // WSOLA-lite overlap-add with 40ms Hann window & 50% synthesis overlap
  const winSize = Math.round(info.sampleRate * 0.04); // 960 samples at 24kHz
  const synthHop = Math.floor(winSize / 2);
  const analysisHop = Math.max(1, Math.round(synthHop * speed));
  const searchRadius = Math.floor(info.sampleRate * 0.008); // +/- 8ms cross-correlation search

  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  const estOutLen = Math.ceil(numSamples / speed) + winSize;
  const output = new Float32Array(estOutLen);
  const weightSum = new Float32Array(estOutLen);

  let inPos = 0;
  let outPos = 0;

  while (inPos + winSize < numSamples && outPos + winSize < estOutLen) {
    let bestInPos = inPos;

    // Cross-correlate overlap region against already-written output to avoid phase glitches
    if (outPos > 0) {
      let bestCorr = -Infinity;
      const minStart = Math.max(0, inPos - searchRadius);
      const maxStart = Math.min(numSamples - winSize - 1, inPos + searchRadius);
      for (let cand = minStart; cand <= maxStart; cand += 4) {
        let corr = 0;
        for (let k = 0; k < synthHop; k += 4) {
          corr += output[outPos + k] * input[cand + k];
        }
        if (corr > bestCorr) {
          bestCorr = corr;
          bestInPos = cand;
        }
      }
    }

    for (let i = 0; i < winSize; i++) {
      const w = hann[i];
      output[outPos + i] += input[bestInPos + i] * w;
      weightSum[outPos + i] += w;
    }

    inPos += analysisHop;
    outPos += synthHop;
  }

  const finalLen = Math.max(1, outPos + synthHop);
  const outPcm = Buffer.alloc(finalLen * 2);
  for (let i = 0; i < finalLen; i++) {
    const norm = weightSum[i] > 1e-4 ? output[i] / weightSum[i] : 0;
    const clamped = Math.max(-1, Math.min(1, norm));
    outPcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }

  const stretchedWav = ensureValidWavBuffer(outPcm, info.sampleRate, 1, 16);
  const durationMs = Math.max(100, Math.round((finalLen / info.sampleRate) * 1000));
  return { buffer: stretchedWav, durationMs };
}

/**
 * Inspects file magic bytes to verify true MIME type (blocks renamed/spoofed files).
 */
export function detectRealFileType(buf: Buffer): AllowedMime | null {
  if (!buf || buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }

  // WEBP: RIFF....WEBP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }

  // WAV: RIFF....WAVE
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return 'audio/wav';
  }

  // MP4 / M4A: ....ftyp
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (['M4A ', 'M4B ', 'mp42', 'isom', 'iso2', 'mp41', 'qt  '].includes(brand)) {
      return 'audio/mp4';
    }
  }

  // OGG: OggS
  if (buf.toString('ascii', 0, 4) === 'OggS') {
    return 'audio/ogg';
  }

  // MP3: ID3 tag OR MPEG audio frame sync (FF FB / FF F3 / FF F2 / FF E3 / FF E2 / FF FA)
  if (buf.toString('ascii', 0, 3) === 'ID3') {
    return 'audio/mpeg';
  }
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    const versionBits = (buf[1] >> 3) & 0x03;
    const layerBits = (buf[1] >> 1) & 0x03;
    if (versionBits !== 1 && layerBits !== 0) {
      return 'audio/mpeg';
    }
  }

  return null;
}

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG1_SR = [44100, 48000, 32000, 0];
const MPEG2_SR = [22050, 24000, 16000, 0];
const MPEG25_SR = [11025, 12000, 8000, 0];

function measureMp3DurationSec(buf: Buffer): number | null {
  let offset = 0;

  // Skip ID3v2 header if present
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    const size =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    offset = 10 + size;
  }

  // Scan frames (handles both CBR and VBR accurately)
  let totalSeconds = 0;
  let framesFound = 0;
  const maxFrames = 60000;

  while (offset + 4 <= buf.length && framesFound < maxFrames) {
    if (buf[offset] !== 0xff || (buf[offset + 1] & 0xe0) !== 0xe0) {
      offset += 1;
      continue;
    }

    const b1 = buf[offset + 1];
    const b2 = buf[offset + 2];
    const versionBits = (b1 >> 3) & 0x03; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layerBits = (b1 >> 1) & 0x03; // 1 = Layer III
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const srIdx = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;

    if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
      offset += 1;
      continue;
    }

    const isMpeg1 = versionBits === 3;
    const bitrateKbps = isMpeg1 ? MPEG1_L3_BITRATES[bitrateIdx] : MPEG2_L3_BITRATES[bitrateIdx];
    const sampleRate = isMpeg1
      ? MPEG1_SR[srIdx]
      : versionBits === 2
        ? MPEG2_SR[srIdx]
        : MPEG25_SR[srIdx];

    if (!bitrateKbps || !sampleRate) {
      offset += 1;
      continue;
    }

    const samplesPerFrame = isMpeg1 ? 1152 : 576;
    const frameSize = Math.floor(((samplesPerFrame / 8) * bitrateKbps * 1000) / sampleRate) + padding;
    if (frameSize < 4) {
      offset += 1;
      continue;
    }

    // Check Xing / Info VBR header on the very first frame for instant exact duration
    if (framesFound === 0) {
      const xingOffset = offset + 4 + (isMpeg1 ? 32 : 17);
      if (xingOffset + 12 <= buf.length) {
        const tag = buf.toString('ascii', xingOffset, xingOffset + 4);
        if (tag === 'Xing' || tag === 'Info') {
          const flags = buf.readUInt32BE(xingOffset + 4);
          if (flags & 0x01) {
            const totalFrames = buf.readUInt32BE(xingOffset + 8);
            if (totalFrames > 0) {
              return Math.round((totalFrames * samplesPerFrame) / sampleRate);
            }
          }
        }
      }
    }

    totalSeconds += samplesPerFrame / sampleRate;
    framesFound += 1;
    offset += frameSize;
  }

  if (framesFound === 0) return null;
  return Math.max(1, Math.round(totalSeconds));
}

function measureMp4DurationSec(buf: Buffer): number | null {
  // Walk ISO BMFF boxes looking for moov -> mvhd
  function findBox(start: number, end: number, target: string): { dataStart: number; end: number } | null {
    let pos = start;
    while (pos + 8 <= end) {
      let size = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      let headerSize = 8;
      if (size === 1 && pos + 16 <= end) {
        size = Number(buf.readBigUInt64BE(pos + 8));
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;
      if (type === target) {
        return { dataStart: pos + headerSize, end: pos + size };
      }
      pos += size;
    }
    return null;
  }

  const moov = findBox(0, buf.length, 'moov');
  if (!moov) return null;
  const mvhd = findBox(moov.dataStart, moov.end, 'mvhd');
  if (!mvhd || mvhd.dataStart + 20 > mvhd.end) return null;

  const version = buf[mvhd.dataStart];
  if (version === 1 && mvhd.dataStart + 32 <= mvhd.end) {
    const timescale = buf.readUInt32BE(mvhd.dataStart + 20);
    const duration = Number(buf.readBigUInt64BE(mvhd.dataStart + 24));
    if (timescale > 0) return Math.max(1, Math.round(duration / timescale));
  } else if (version === 0 && mvhd.dataStart + 20 <= mvhd.end) {
    const timescale = buf.readUInt32BE(mvhd.dataStart + 12);
    const duration = buf.readUInt32BE(mvhd.dataStart + 16);
    if (timescale > 0) return Math.max(1, Math.round(duration / timescale));
  }
  return null;
}

export function measureAudioDurationSec(buf: Buffer, mime: AllowedMime): number | null {
  if (mime === 'audio/wav') {
    const info = parseWavInfo(buf);
    return info ? Math.max(1, Math.round(info.durationMs / 1000)) : null;
  }
  if (mime === 'audio/mpeg') {
    return measureMp3DurationSec(buf);
  }
  if (mime === 'audio/mp4') {
    return measureMp4DurationSec(buf);
  }
  return null;
}

export async function probeAudioDurationMsWithFfprobe(
  buf: Buffer,
  mime: AllowedMime,
): Promise<number | null> {
  const ext =
    mime === 'audio/wav'
      ? '.wav'
      : mime === 'audio/mp4'
        ? '.m4a'
        : mime === 'audio/ogg'
          ? '.ogg'
          : '.mp3';
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-probe-'));
  const filePath = path.join(tmpDir, `input${ext}`);
  try {
    await fsp.writeFile(filePath, buf);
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
      { timeout: 20_000 },
    );
    const sec = Number.parseFloat((stdout ?? '').trim());
    if (Number.isFinite(sec) && sec > 0) {
      return Math.max(500, Math.round(sec * 1000));
    }
  } catch {
    // Fallback to pure JS parser below
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const fallbackSec = measureAudioDurationSec(buf, mime);
  return fallbackSec !== null ? fallbackSec * 1000 : null;
}

function inspectMp4Handlers(buf: Buffer): { hasVideo: boolean; hasAudio: boolean } {
  let hasVideo = false;
  let hasAudio = false;
  // Quick scan of ISO BMFF 'hdlr' boxes inside moov for 'vide' vs 'soun'
  const limit = Math.min(buf.length, 4 * 1024 * 1024);
  for (let i = 0; i + 16 <= limit; i++) {
    if (
      buf[i] === 0x68 && // h
      buf[i + 1] === 0x64 && // d
      buf[i + 2] === 0x6c && // l
      buf[i + 3] === 0x72 // r
    ) {
      // hdlr payload: version(1)+flags(3)+pre_defined(4)+handler_type(4) => offset +12 from 'hdlr'
      const handler = buf.toString('ascii', i + 12, i + 16);
      if (handler === 'vide') hasVideo = true;
      if (handler === 'soun') hasAudio = true;
    }
  }
  return { hasVideo, hasAudio };
}

function readEbmlVint(buf: Buffer, offset: number, keepLeadingBit = false): { value: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buf.length) return null;

  let val = keepLeadingBit ? first : first & (mask - 1);
  for (let i = 1; i < length; i++) {
    val = val * 256 + buf[offset + i];
  }
  return { value: val, length };
}

function measureWebmDurationSec(buf: Buffer): number | null {
  if (buf.length < 16) return null;
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    return null;
  }

  let pos = 0;
  // Walk top-level EBML elements to find Segment (0x18538067)
  while (pos + 4 < buf.length) {
    const id = readEbmlVint(buf, pos, true);
    if (!id) break;
    const size = readEbmlVint(buf, pos + id.length, false);
    if (!size) break;
    const dataStart = pos + id.length + size.length;
    const dataEnd =
      size.value === Math.pow(2, 7 * size.length) - 1
        ? buf.length
        : Math.min(buf.length, dataStart + size.value);

    if (id.value === 0x18538067) {
      // Inside Segment: scan children for Info (0x1549A966)
      let segPos = dataStart;
      let checked = 0;
      while (segPos + 4 < dataEnd && checked < 64) {
        checked += 1;
        const childId = readEbmlVint(buf, segPos, true);
        if (!childId) break;
        const childSize = readEbmlVint(buf, segPos + childId.length, false);
        if (!childSize) break;
        const childStart = segPos + childId.length + childSize.length;
        const childEnd = Math.min(dataEnd, childStart + childSize.value);

        if (childId.value === 0x1549a966) {
          // Inside Info: read TimecodeScale (0x2AD7B1) and Duration (0x4489)
          let timecodeScaleNs = 1_000_000;
          let rawDuration: number | null = null;
          let infoPos = childStart;
          while (infoPos + 3 < childEnd) {
            const propId = readEbmlVint(buf, infoPos, true);
            if (!propId) break;
            const propSize = readEbmlVint(buf, infoPos + propId.length, false);
            if (!propSize) break;
            const valStart = infoPos + propId.length + propSize.length;
            const valEnd = Math.min(childEnd, valStart + propSize.value);

            if (propId.value === 0x2ad7b1 && valEnd - valStart >= 1 && valEnd - valStart <= 8) {
              let v = 0;
              for (let k = valStart; k < valEnd; k++) v = v * 256 + buf[k];
              if (v > 0) timecodeScaleNs = v;
            } else if (propId.value === 0x4489) {
              if (valEnd - valStart === 4) {
                rawDuration = buf.readFloatBE(valStart);
              } else if (valEnd - valStart === 8) {
                rawDuration = buf.readDoubleBE(valStart);
              }
            }

            if (valEnd <= infoPos) break;
            infoPos = valEnd;
          }

          if (rawDuration !== null && Number.isFinite(rawDuration) && rawDuration > 0) {
            return Math.max(1, Math.round((rawDuration * timecodeScaleNs) / 1_000_000_000));
          }
          return null;
        }

        if (childEnd <= segPos) break;
        segPos = childEnd;
      }
      return null;
    }

    if (dataEnd <= pos) break;
    pos = dataEnd;
  }

  return null;
}

export function measureVideoDurationSec(
  buf: Buffer,
  mime: 'video/mp4' | 'video/quicktime' | 'video/webm',
): number | null {
  if (mime === 'video/webm') {
    return measureWebmDurationSec(buf);
  }
  return measureMp4DurationSec(buf);
}

export function detectReferenceFileType(
  buf: Buffer,
  mimeHint?: string,
): { mime: AllowedReferenceMime; category: ReferenceFileCategory } | null {
  if (!buf || buf.length < 4) return null;

  // PDF: "%PDF-" within first 1024 bytes (handles optional UTF-8 BOM / leading whitespace)
  const pdfHead = buf.subarray(0, Math.min(buf.length, 1024)).toString('ascii');
  if (pdfHead.includes('%PDF-')) {
    return { mime: 'application/pdf', category: 'pdf' };
  }

  // ZIP: PK\x03\x04, empty PK\x05\x06, or spanned PK\x07\x08
  if (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  ) {
    return { mime: 'application/zip', category: 'zip' };
  }

  if (buf.length < 12) return null;

  // WEBM: EBML 1A 45 DF A3 with "webm" DocType
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const headerAscii = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii').toLowerCase();
    if (headerAscii.includes('webm')) {
      return { mime: 'video/webm', category: 'video' };
    }
  }

  // ISO BMFF (MP4 / MOV / M4A): ....ftyp
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (brand === 'qt  ') {
      return { mime: 'video/quicktime', category: 'video' };
    }
    if (brand === 'M4A ' || brand === 'M4B ') {
      return { mime: 'audio/mp4', category: 'audio' };
    }
    if (['mp42', 'isom', 'iso2', 'mp41', 'avc1', 'M4V ', 'f4v '].includes(brand)) {
      const { hasVideo, hasAudio } = inspectMp4Handlers(buf);
      if (hasVideo) {
        return { mime: 'video/mp4', category: 'video' };
      }
      if (hasAudio) {
        return { mime: 'audio/mp4', category: 'audio' };
      }
      return mimeHint?.startsWith('audio/')
        ? { mime: 'audio/mp4', category: 'audio' }
        : { mime: 'video/mp4', category: 'video' };
    }
  }

  // Standard images and audio
  const baseDetected = detectRealFileType(buf);
  if (!baseDetected) return null;
  if (baseDetected.startsWith('image/')) {
    return { mime: baseDetected, category: 'image' };
  }
  return { mime: baseDetected, category: 'audio' };
}

export async function probeImageDimensionsWithFfprobe(
  buf: Buffer,
  mime: string,
): Promise<{ width: number; height: number } | null> {
  if (!buf || buf.length < 16) return null;
  const cleanMime = mime.split(';')[0].trim().toLowerCase();
  const ext =
    cleanMime === 'image/png'
      ? '.png'
      : cleanMime === 'image/webp'
        ? '.webp'
        : '.jpg';
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-img-probe-'));
  const filePath = path.join(tmpDir, `input${ext}`);
  try {
    await fsp.writeFile(filePath, buf);
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 15_000 },
    );
    const parsed = JSON.parse(stdout || '{}') as {
      streams?: Array<{ width?: number; height?: number }>;
    };
    const stream = parsed.streams?.[0];
    const width = Number(stream?.width ?? 0);
    const height = Number(stream?.height ?? 0);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      return { width: Math.round(width), height: Math.round(height) };
    }
    return null;
  } catch {
    return null;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}


