import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Type, type GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type {
  UgcProductSheet,
  UgcQaChecklistKey,
  UgcQaResult,
} from '../../src/shared/types.ts';
import { DEFAULT_VIDEO_PRICING_SETTINGS } from '../../src/shared/videoPricing.ts';
import { getVideoPricingSettings } from '../db.ts';
import { generateWithModelFallback } from '../gemini.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_UGC_QA_CHECKLIST: readonly UgcQaChecklistKey[] = [
  'shape_and_proportions',
  'colors',
  'logo_and_text_fidelity',
  'extra_or_missing_parts',
  'other_brands',
  'hands_or_people_anatomy',
  'visual_artifacts',
  'composition_safe_area',
] as const;

const UgcQaModelResponseSchema = z.object({
  score: z.number().min(0).max(100),
  issues: z.array(z.string().trim().min(1).max(300)).max(20),
  fix_hint: z.string().trim().max(400),
  checklist_scores: z
    .object({
      shape_and_proportions: z.number().min(0).max(100).optional(),
      colors: z.number().min(0).max(100).optional(),
      logo_and_text_fidelity: z.number().min(0).max(100).optional(),
      extra_or_missing_parts: z.number().min(0).max(100).optional(),
      other_brands: z.number().min(0).max(100).optional(),
      hands_or_people_anatomy: z.number().min(0).max(100).optional(),
      visual_artifacts: z.number().min(0).max(100).optional(),
      composition_safe_area: z.number().min(0).max(100).optional(),
    })
    .optional(),
});

export interface QaImageInput {
  buffer: Buffer;
  mimeType?: string;
}

export type QaCandidateInput =
  | {
      kind: 'image';
      buffer: Buffer;
      mimeType?: string;
    }
  | {
      kind: 'video';
      buffer?: Buffer;
      filePath?: string;
      mimeType?: string;
    };

async function probeVideoDurationSec(filePath: string): Promise<number> {
  try {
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
      { timeout: 15_000 },
    );
    const parsed = Number.parseFloat((stdout || '').trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  } catch {
    // Fallback below
  }
  return 1.0;
}

/**
 * Extracts first, middle, and last frame (PNG buffers) from an MP4 clip via ffmpeg.
 */
export async function extractClipFramesForQa(params: {
  videoBuffer?: Buffer;
  videoPath?: string;
}): Promise<Buffer[]> {
  if (!params.videoBuffer && !params.videoPath) {
    throw new Error('extractClipFramesForQa requires videoBuffer or videoPath.');
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-ugc-qa-frames-'));
  try {
    let inputPath = params.videoPath;
    if (!inputPath && params.videoBuffer) {
      inputPath = path.join(tmpDir, 'clip.mp4');
      await fsp.writeFile(inputPath, params.videoBuffer);
    }
    if (!inputPath) {
      throw new Error('Invalid clip path for frame extraction.');
    }

    const durationSec = await probeVideoDurationSec(inputPath);
    const firstTs = 0;
    const middleTs = Math.max(0, Number((durationSec * 0.5).toFixed(3)));
    const lastTs = Math.max(0, Number(Math.max(0, durationSec - 0.12).toFixed(3)));
    const timestamps = [firstTs, middleTs, lastTs];

    const frames: Buffer[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const outPath = path.join(tmpDir, `frame_${i}.png`);
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-ss',
            String(timestamps[i]),
            '-i',
            inputPath,
            '-frames:v',
            '1',
            '-f',
            'image2',
            outPath,
          ],
          { timeout: 20_000 },
        );
        const buf = await fsp.readFile(outPath);
        if (buf.length > 0) {
          frames.push(buf);
        }
      } catch {
        // Retry without -ss seek in case keyframe is strictly at start/end
        if (i === timestamps.length - 1 && durationSec <= 0.3 && frames.length > 0) {
          frames.push(frames[frames.length - 1]);
        }
      }
    }

    if (frames.length === 0) {
      throw new Error('FFMPEG_FRAME_EXTRACTION_EMPTY');
    }
    return frames;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function compareToProduct(params: {
  referenceImages: QaImageInput[];
  candidate: QaCandidateInput;
  productSheet: UgcProductSheet;
  checklist?: readonly UgcQaChecklistKey[];
  passScore?: number;
  mockMode?: boolean;
  mockResult?: Partial<UgcQaResult>;
  frameExtractorFn?: typeof extractClipFramesForQa;
  aiClient?: Pick<GoogleGenAI, 'models'>;
  abortSignal?: AbortSignal;
}): Promise<UgcQaResult> {
  let configuredPassScore = DEFAULT_VIDEO_PRICING_SETTINGS.ugc_qa_pass_score;
  try {
    configuredPassScore = getVideoPricingSettings().ugc_qa_pass_score;
  } catch {
    configuredPassScore = DEFAULT_VIDEO_PRICING_SETTINGS.ugc_qa_pass_score;
  }
  const threshold = Math.max(0, Math.min(100, Math.round(params.passScore ?? configuredPassScore)));
  const checklist = params.checklist && params.checklist.length > 0
    ? params.checklist
    : DEFAULT_UGC_QA_CHECKLIST;

  const isMock = params.mockMode ?? process.env.UGC_QA_MOCK === '1';
  if (isMock) {
    const score =
      typeof params.mockResult?.score === 'number'
        ? Math.max(0, Math.min(100, Math.round(params.mockResult.score)))
        : 92;
    return {
      status: params.mockResult?.status ?? 'evaluated',
      score,
      pass: params.mockResult?.pass ?? score >= threshold,
      qaUnavailable: params.mockResult?.qaUnavailable ?? false,
      issues: params.mockResult?.issues ?? [],
      fixHint: params.mockResult?.fixHint ?? '',
      checklistScores: params.mockResult?.checklistScores,
      framesChecked: params.mockResult?.framesChecked ?? (params.candidate.kind === 'video' ? 3 : 1),
    };
  }

  let candidateFrames: QaImageInput[] = [];
  try {
    if (params.candidate.kind === 'video') {
      const extractor = params.frameExtractorFn ?? extractClipFramesForQa;
      const buffers = await extractor({
        videoBuffer: params.candidate.buffer,
        videoPath: params.candidate.filePath,
      });
      candidateFrames = buffers.map((buf) => ({ buffer: buf, mimeType: 'image/png' }));
    } else {
      candidateFrames = [
        {
          buffer: params.candidate.buffer,
          mimeType: params.candidate.mimeType || 'image/png',
        },
      ];
    }
  } catch (err) {
    console.warn('[ugc:qa] candidate frame preparation failed, marking qa_unavailable:', err);
    return {
      status: 'qa_unavailable',
      score: null,
      pass: true,
      qaUnavailable: true,
      issues: ['Vision QA could not inspect frames; continuing without blocking.'],
      fixHint: '',
      framesChecked: 0,
    };
  }

  try {
    const refParts = params.referenceImages.slice(0, 4).map((ref) => ({
      inlineData: {
        mimeType: ref.mimeType || 'image/jpeg',
        data: ref.buffer.toString('base64'),
      },
    }));

    const candidateParts = candidateFrames.slice(0, 3).map((frame) => ({
      inlineData: {
        mimeType: frame.mimeType || 'image/png',
        data: frame.buffer.toString('base64'),
      },
    }));

    const prompt = [
      `Compare the candidate ${params.candidate.kind === 'video' ? 'video frames (first, middle, last)' : 'generated image'} against the reference product photos and product sheet.`,
      `Product sheet JSON: ${JSON.stringify(params.productSheet)}`,
      `Evaluate strictly on this checklist (${checklist.join(', ')}):`,
      '1. shape_and_proportions: matches reference silhouette and dimensions',
      '2. colors: matches dominant_colors without color drift',
      '3. logo_and_text_fidelity: visible_text_and_logos are crisp and faithful, NO garbled or invented text',
      '4. extra_or_missing_parts: no hallucinated knobs/straps/caps or missing components',
      '5. other_brands: NO competing or unrelated brand logos appear',
      '6. hands_or_people_anatomy: natural fingers, hands, faces if present (100 if no people)',
      '7. visual_artifacts: no melting, warping, or AI glitches',
      '8. composition_safe_area: product cleanly framed inside the center safe area',
      'Return JSON with overall score (0-100), issues array, fix_hint (short regeneration prompt correction), and checklist_scores.',
    ].join('\n');

    const { resp } = await generateWithModelFallback(
      [
        {
          role: 'user',
          parts: [...refParts, ...candidateParts, { text: prompt }],
        },
      ],
      {
        models: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            score: { type: Type.NUMBER },
            issues: { type: Type.ARRAY, items: { type: Type.STRING } },
            fix_hint: { type: Type.STRING },
            checklist_scores: {
              type: Type.OBJECT,
              properties: {
                shape_and_proportions: { type: Type.NUMBER },
                colors: { type: Type.NUMBER },
                logo_and_text_fidelity: { type: Type.NUMBER },
                extra_or_missing_parts: { type: Type.NUMBER },
                other_brands: { type: Type.NUMBER },
                hands_or_people_anatomy: { type: Type.NUMBER },
                visual_artifacts: { type: Type.NUMBER },
                composition_safe_area: { type: Type.NUMBER },
              },
            },
          },
          required: ['score', 'issues', 'fix_hint'],
        },
        temperature: 0.1,
        maxRetries: 1,
        timeoutMs: 30_000,
        label: 'ugcVisionQa',
        abortSignal: params.abortSignal,
        aiClient: params.aiClient,
      },
    );

    const rawText = (resp.text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    const parsed = UgcQaModelResponseSchema.parse(JSON.parse(rawText));
    const score = Math.max(0, Math.min(100, Math.round(parsed.score)));

    return {
      status: 'evaluated',
      score,
      pass: score >= threshold,
      qaUnavailable: false,
      issues: parsed.issues,
      fixHint: parsed.fix_hint,
      checklistScores: parsed.checklist_scores,
      framesChecked: candidateFrames.length,
    };
  } catch (err) {
    console.warn(
      '[ugc:qa] Gemini Vision QA call failed; returning qa_unavailable without blocking user:',
      err instanceof Error ? err.message : err,
    );
    return {
      status: 'qa_unavailable',
      score: null,
      pass: true,
      qaUnavailable: true,
      issues: ['Vision QA was temporarily unavailable; continuing without blocking.'],
      fixHint: '',
      framesChecked: candidateFrames.length,
    };
  }
}

export function shouldAutoRetryQa(params: {
  qaResult: UgcQaResult;
  attemptsUsed: number;
  maxAutoRetries?: number;
}): boolean {
  let maxRetries = DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_auto_retries;
  try {
    maxRetries = getVideoPricingSettings().ugc_max_auto_retries;
  } catch {
    maxRetries = DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_auto_retries;
  }
  const limit = Math.max(0, Math.round(params.maxAutoRetries ?? maxRetries));
  if (params.qaResult.qaUnavailable) return false;
  if (params.qaResult.pass) return false;
  return params.attemptsUsed < limit;
}
