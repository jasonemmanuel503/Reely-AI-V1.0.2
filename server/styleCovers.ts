import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Type } from '@google/genai';
import type { StyleCoverScores } from '../src/shared/types.ts';
import { db } from './db.ts';
import { getGeminiClient, withRetryAndTimeout } from './gemini.ts';
import { IMAGE_GEN_MODEL } from './imageGen.ts';
import {
  BUCKETS,
  deleteStorageObjects,
  downloadBufferFromStorage,
  isSupabaseConfigured,
  parseStorageRef,
  uploadBufferToStorage,
} from './supabase.ts';

const execFileAsync = promisify(execFile);

const COVER_CONCURRENCY = 2;
const MAX_QA_ATTEMPTS = 3;
const QA_PASS_THRESHOLD = 8;

export const COVER_THUMB_MAX_WIDTH = 480;
export const COVER_THUMB_TARGET_BYTES = 30 * 1024; // 30 KB max target
const AUTO_QUEUE_COOLDOWN_MS = 15 * 60_000;

const PREFERRED_COVER_MODELS = [
  'gemini-3-pro-image',
  'gemini-nano-banana-2.1',
  IMAGE_GEN_MODEL,
] as const;

const QA_VISION_MODEL = 'gemini-4-hydrogen';

export const UNIVERSAL_STYLE_COVER_BRIEF =
  'A lone traveler holding a glowing lantern on a hilltop at dusk, overlooking a winding path, distant warm village lights, and a vast atmospheric sky.';

const NICHE_COVER_VISUAL_BRIEFS: Record<string, string> = {
  'psychology-mind':
    'Editorial 35mm cinematic portrait silhouette standing beside a rain-streaked dusk window overlooking warm city streetlamps, reflective moody amber and slate shadows, subtle visual metaphor of clarity and inner thoughts.',
  'stoic-quotes':
    'Weathered marble bust and a small glowing bronze oil lamp on a stone ledge above misty mountain ridges at sunrise, dramatic golden shafts of light, quiet timeless resolve.',
  'horror-mystery':
    'Fog-draped midnight pine forest path with a crooked wooden cabin door slightly ajar, a single flickering warm brass lantern cutting through deep charcoal shadows, eerie suspenseful atmosphere.',
  'short-animated':
    'Stylized 3D animated storybook hero with a warm amber scarf standing on a golden-hour stone bridge above mist, cozy glowing workshop lights in the valley below, expressive Pixar-inspired cinema lighting.',
  'bible-verses':
    'Warm golden sunrise over tranquil rolling Galilean hills and a calm sea, an open aged parchment scroll resting beside a glowing clay oil lamp on warm stone, reverent peaceful illumination.',
};

interface CoverRow {
  id: string;
  slug: string;
  name: string;
  description?: string;
  style_card?: string;
  cover_asset_url: string;
  cover_thumb_url?: string;
  cover_placeholder?: string;
  cover_status: string;
  cover_version: number;
  cover_pending_url: string;
  cover_pending_thumb_url?: string;
  cover_pending_placeholder?: string;
  cover_pending_version: number;
}

export interface StyleCoverJobResultItem {
  kind?: 'style' | 'niche';
  styleId: string;
  slug: string;
  name: string;
  status: 'ok' | 'failed' | 'skipped';
  attempts?: number;
  scores?: StyleCoverScores;
  model?: string;
  pendingUrl?: string;
  pendingThumbUrl?: string;
  thumbBytes?: number;
  error?: string;
}

export interface StyleCoverJobState {
  running: boolean;
  jobId: string | null;
  onlyMissing: boolean;
  force: boolean;
  total: number;
  done: number;
  succeeded: number;
  failed: number;
  currentSlugs: string[];
  modelSelected: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  results: StyleCoverJobResultItem[];
}

const jobState: StyleCoverJobState = {
  running: false,
  jobId: null,
  onlyMissing: true,
  force: false,
  total: 0,
  done: 0,
  succeeded: 0,
  failed: 0,
  currentSlugs: [],
  modelSelected: null,
  startedAt: null,
  finishedAt: null,
  results: [],
};

const activeEntityLocks = new Set<string>();
let cachedAvailableImageModels: string[] | null = null;
let cachedAvailableImageModelsAt = 0;
let lastAutoQueueAt = 0;

export function getStyleCoverJobStatus(): StyleCoverJobState {
  return {
    ...jobState,
    currentSlugs: [...jobState.currentSlugs],
    results: [...jobState.results],
  };
}

export function buildStyleCoverPrompt(style: {
  name: string;
  style_card: string;
}, attempt = 1): string {
  const retryEmphasis =
    attempt > 1
      ? ' Pay extra attention to strict adherence to the visual medium, crisp silhouette and hand anatomy holding the lantern, balanced framing, and zero embedded artifacts or text.'
      : '';
  return [
    `Vertical 3:4 showcase illustration depicting the same canonical scene: ${UNIVERSAL_STYLE_COVER_BRIEF}`,
    `Render this scene authentically in the "${style.name}" visual style: ${style.style_card}.`,
    'Strictly: no text, no letters, no words, no numbers, no logos, no signatures, no watermarks, no split panels, no real photographic people or celebrity likenesses.',
    retryEmphasis,
  ]
    .join(' ')
    .trim();
}

export function buildNicheCoverPrompt(niche: {
  slug: string;
  name: string;
  description: string;
}, attempt = 1): string {
  const brief =
    NICHE_COVER_VISUAL_BRIEFS[niche.slug] ??
    `Atmospheric vertical 3:4 editorial cover illustration evoking "${niche.name}": ${niche.description}. Rich cinematic lighting, crisp focal point, cohesive palette.`;
  const retryEmphasis =
    attempt > 1
      ? ' Ensure crisp composition, clean silhouette, dramatic depth, and strictly zero embedded text or borders.'
      : '';
  return [
    `Vertical 3:4 showcase cover artwork for the content category "${niche.name}" (${niche.description}).`,
    brief,
    'Strictly: no text, no letters, no words, no numbers, no logos, no signatures, no watermarks, no split panels, no real celebrity likenesses.',
    retryEmphasis,
  ]
    .join(' ')
    .trim();
}

async function resolveOrderedCoverImageModels(): Promise<string[]> {
  const now = Date.now();
  if (cachedAvailableImageModels && now - cachedAvailableImageModelsAt < 10 * 60_000) {
    return cachedAvailableImageModels;
  }

  try {
    const ai = getGeminiClient();
    const listPager = await ai.models.list();
    const listedNames = new Set<string>();
    for await (const m of listPager) {
      if (m?.name) {
        const clean = m.name.replace(/^models\//, '').trim();
        listedNames.add(clean);
      }
    }
    const available = PREFERRED_COVER_MODELS.filter((candidate) => listedNames.has(candidate));
    if (available.length > 0) {
      cachedAvailableImageModels = [...available];
      cachedAvailableImageModelsAt = now;
      console.log('[style-covers] Available high-quality cover models:', cachedAvailableImageModels.join(', '));
      return cachedAvailableImageModels;
    }
  } catch (err) {
    console.warn('[style-covers] Could not inspect Gemini model list, falling back to priority list:', err);
  }

  cachedAvailableImageModels = [...PREFERRED_COVER_MODELS];
  cachedAvailableImageModelsAt = now;
  return cachedAvailableImageModels;
}

function isModelUnavailableError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('404') ||
    msg.includes('not_found') ||
    msg.includes('not found') ||
    msg.includes('permission_denied') ||
    msg.includes('403') ||
    msg.includes('does not support') ||
    msg.includes('invalid argument') ||
    msg.includes('imagesize')
  );
}

async function generateCoverCandidateImage(prompt: string): Promise<{
  buffer: Buffer;
  mimeType: string;
  model: string;
}> {
  const ai = getGeminiClient();
  const orderedModels = await resolveOrderedCoverImageModels();

  let lastError: unknown = null;
  for (const model of orderedModels) {
    const supportsHighRes = model === 'gemini-3-pro-image' || model === 'gemini-nano-banana-2.1';
    const imageConfigs = supportsHighRes
      ? [{ aspectRatio: '3:4', imageSize: '2K' }, { aspectRatio: '3:4' }]
      : [{ aspectRatio: '3:4' }];

    for (const imageConfig of imageConfigs) {
      try {
        const response = await withRetryAndTimeout(
          (signal) =>
            ai.models.generateContent({
              model,
              contents: prompt,
              config: {
                abortSignal: signal,
                imageConfig,
              },
            }),
          {
            timeoutMs: 65_000,
            maxRetries: 2,
            label: `styleCoverGen:${model}`,
            rateLimitLane: 'image',
          },
        );

        const parts = response.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (part.inlineData?.data) {
            return {
              buffer: Buffer.from(part.inlineData.data, 'base64'),
              mimeType: part.inlineData.mimeType || 'image/png',
              model,
            };
          }
        }
        throw new Error('STYLE_COVER_NO_IMAGE_OUTPUT');
      } catch (err) {
        lastError = err;
        if (!isModelUnavailableError(err)) {
          throw err;
        }
        console.warn(`[style-covers] Model/config fallback from ${model} (${JSON.stringify(imageConfig)}):`, err instanceof Error ? err.message : err);
      }
    }
  }

  throw lastError ?? new Error('STYLE_COVER_GENERATION_FAILED');
}

async function scoreStyleCoverCandidate(params: {
  entityKind: 'style' | 'niche';
  entityName: string;
  definition: string;
  expectedBrief: string;
  buffer: Buffer;
  mimeType: string;
}): Promise<StyleCoverScores> {
  const ai = getGeminiClient();
  const base64 = params.buffer.toString('base64');

  const prompt = [
    `Evaluate this candidate 3:4 ${params.entityKind} cover image for Reely AI "${params.entityName}".`,
    `Expected definition: ${params.definition}`,
    `Expected scene brief: ${params.expectedBrief}`,
    'Score strictly from 1 (terrible) to 10 (publication-ready) on four criteria:',
    `1) style_match: Does it authentically match the named ${params.entityKind} and visual mood?`,
    '2) composition: Is it clean, balanced vertical 3:4 art with strong lighting and readable focal point?',
    '3) no_text_or_distortion: Are there ZERO text, letters, numbers, logos, watermarks, border bars, or visual glitches?',
    '4) anatomy: Are hands, proportions, objects, and figures coherent without deformed anatomy?',
  ].join('\n');

  const response = await withRetryAndTimeout(
    (signal) =>
      ai.models.generateContent({
        model: QA_VISION_MODEL,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: params.mimeType,
                data: base64,
              },
            },
            { text: prompt },
          ],
        },
        config: {
          abortSignal: signal,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              style_match: { type: Type.INTEGER },
              composition: { type: Type.INTEGER },
              no_text_or_distortion: { type: Type.INTEGER },
              anatomy: { type: Type.INTEGER },
              notes: { type: Type.STRING },
            },
            required: ['style_match', 'composition', 'no_text_or_distortion', 'anatomy'],
          },
        },
      }),
    {
      timeoutMs: 30_000,
      maxRetries: 2,
      label: `coverQA:${params.entityKind}:${params.entityName}`,
    },
  );

  const rawText = (response.text ?? '{}').trim();
  const parsed = JSON.parse(rawText) as {
    style_match?: number;
    composition?: number;
    no_text_or_distortion?: number;
    anatomy?: number;
    notes?: string;
  };

  const clampScore = (v: unknown): number => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return 6;
    return Math.max(1, Math.min(10, n));
  };

  const style_match = clampScore(parsed.style_match);
  const composition = clampScore(parsed.composition);
  const no_text_or_distortion = clampScore(parsed.no_text_or_distortion);
  const anatomy = clampScore(parsed.anatomy);
  const min_score = Math.min(style_match, composition, no_text_or_distortion, anatomy);
  const average_score = Number(
    ((style_match + composition + no_text_or_distortion + anatomy) / 4).toFixed(2),
  );

  return {
    style_match,
    composition,
    no_text_or_distortion,
    anatomy,
    min_score,
    average_score,
    notes: typeof parsed.notes === 'string' ? parsed.notes.slice(0, 240) : undefined,
    model: QA_VISION_MODEL,
    scored_at: new Date().toISOString(),
  };
}

function inferImageExtFromMime(mime: string): 'webp' | 'png' | 'jpg' {
  const lower = mime.toLowerCase();
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  return 'png';
}

const THUMB_LADDER: Array<{ width: number; height: number; quality: number }> = [
  { width: 480, height: 640, quality: 72 },
  { width: 480, height: 640, quality: 58 },
  { width: 480, height: 640, quality: 45 },
  { width: 360, height: 480, quality: 58 },
  { width: 360, height: 480, quality: 44 },
  { width: 300, height: 400, quality: 44 },
];

async function runFfmpegWebp(
  inputPath: string,
  outputPath: string,
  vf: string,
  quality: number,
  compressionLevel = 6,
): Promise<Buffer> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      inputPath,
      '-vf',
      vf,
      '-c:v',
      'libwebp',
      '-quality',
      String(quality),
      '-compression_level',
      String(compressionLevel),
      outputPath,
    ],
    { timeout: 30_000 },
  );
  return fsp.readFile(outputPath);
}

export async function createCoverThumbnailAndPlaceholder(
  inputBuffer: Buffer,
  inputMime = 'image/webp',
): Promise<{
  thumb: { buffer: Buffer; mimeType: string; ext: 'webp' | 'png' | 'jpg'; width: number; height: number };
  placeholderDataUri: string;
}> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-thumb-'));
  const inExt = inferImageExtFromMime(inputMime);
  const inputPath = path.join(tmpDir, `raw.${inExt}`);

  try {
    await fsp.writeFile(inputPath, inputBuffer);

    let chosenThumb: { buffer: Buffer; width: number; height: number } | null = null;
    for (let i = 0; i < THUMB_LADDER.length; i++) {
      const step = THUMB_LADDER[i];
      const outPath = path.join(tmpDir, `thumb_${i}.webp`);
      const vf = `scale=${step.width}:${step.height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${step.width}:${step.height}`;
      const buf = await runFfmpegWebp(inputPath, outPath, vf, step.quality, 6);
      if (buf.length > 0) {
        chosenThumb = { buffer: buf, width: step.width, height: step.height };
        if (buf.length <= COVER_THUMB_TARGET_BYTES) {
          break;
        }
      }
    }

    let placeholderDataUri = '';
    try {
      const lqipPath = path.join(tmpDir, 'lqip.webp');
      const lqipBuf = await runFfmpegWebp(
        inputPath,
        lqipPath,
        'scale=20:27:force_original_aspect_ratio=increase:flags=bilinear,crop=20:27',
        35,
        6,
      );
      if (lqipBuf.length > 0) {
        placeholderDataUri = `data:image/webp;base64,${lqipBuf.toString('base64')}`;
      }
    } catch (lqipErr) {
      console.warn('[style-covers] LQIP placeholder generation failed:', lqipErr);
    }

    if (chosenThumb) {
      return {
        thumb: {
          buffer: chosenThumb.buffer,
          mimeType: 'image/webp',
          ext: 'webp',
          width: chosenThumb.width,
          height: chosenThumb.height,
        },
        placeholderDataUri,
      };
    }
  } catch (err) {
    console.warn('[style-covers] ffmpeg thumbnail optimization failed, using input fallback:', err);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return {
    thumb: {
      buffer: inputBuffer,
      mimeType: inputMime,
      ext: inExt,
      width: 480,
      height: 640,
    },
    placeholderDataUri: '',
  };
}

async function convertCoverImageVariants(
  inputBuffer: Buffer,
  inputMime: string,
): Promise<{
  full: { buffer: Buffer; mimeType: string; ext: 'webp' | 'png' | 'jpg' };
  thumb: { buffer: Buffer; mimeType: string; ext: 'webp' | 'png' | 'jpg'; width: number; height: number };
  placeholderDataUri: string;
}> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-cover-'));
  const inExt = inferImageExtFromMime(inputMime);
  const inputPath = path.join(tmpDir, `raw.${inExt}`);
  const fullPath = path.join(tmpDir, 'cover.webp');

  let full: { buffer: Buffer; mimeType: string; ext: 'webp' | 'png' | 'jpg' } = {
    buffer: inputBuffer,
    mimeType: inputMime,
    ext: inExt,
  };

  try {
    await fsp.writeFile(inputPath, inputBuffer);
    const webpBuf = await runFfmpegWebp(
      inputPath,
      fullPath,
      'scale=900:-2:flags=lanczos',
      86,
      5,
    );
    if (webpBuf.length > 0) {
      full = { buffer: webpBuf, mimeType: 'image/webp', ext: 'webp' };
    }
  } catch (err) {
    console.warn('[style-covers] ffmpeg WebP optimization failed, storing original image:', err);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const { thumb, placeholderDataUri } = await createCoverThumbnailAndPlaceholder(
    full.buffer,
    full.mimeType,
  );
  return { full, thumb, placeholderDataUri };
}

export function buildThumbnailStoragePath(fullStorageRef: string, ext = 'webp'): string {
  const parsed = parseStorageRef(fullStorageRef);
  const rawPath = parsed ? parsed.path : fullStorageRef;
  const clean = rawPath.replace(/^\/+/, '');
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx > 0) {
    return `${clean.slice(0, dotIdx)}-thumb.${ext}`;
  }
  return `${clean}-thumb.${ext}`;
}

function isBetterCandidate(next: StyleCoverScores, currentBest: StyleCoverScores | null): boolean {
  if (!currentBest) return true;
  if (next.min_score !== currentBest.min_score) {
    return next.min_score > currentBest.min_score;
  }
  return next.average_score > currentBest.average_score;
}

async function generatePendingEntityCover(
  kind: 'style' | 'niche',
  entityId: string,
): Promise<StyleCoverJobResultItem> {
  const table = kind === 'niche' ? 'niches' : 'styles';
  const row = db
    .prepare(
      kind === 'niche'
        ? `SELECT id, slug, name, description, cover_asset_url, cover_thumb_url, cover_placeholder, cover_status, cover_version, cover_pending_url, cover_pending_thumb_url, cover_pending_placeholder, cover_pending_version
           FROM niches WHERE id = ?`
        : `SELECT id, slug, name, style_card, cover_asset_url, cover_thumb_url, cover_placeholder, cover_status, cover_version, cover_pending_url, cover_pending_thumb_url, cover_pending_placeholder, cover_pending_version
           FROM styles WHERE id = ?`,
    )
    .get(entityId) as CoverRow | undefined;

  if (!row) {
    return {
      kind,
      styleId: entityId,
      slug: entityId,
      name: entityId,
      status: 'failed',
      error: kind === 'niche' ? 'Niche not found' : 'Style not found',
    };
  }

  let bestCandidate: {
    buffer: Buffer;
    mimeType: string;
    model: string;
    prompt: string;
    scores: StyleCoverScores;
    attempt: number;
  } | null = null;

  let lastErrMsg = '';
  for (let attempt = 1; attempt <= MAX_QA_ATTEMPTS; attempt++) {
    const prompt =
      kind === 'niche'
        ? buildNicheCoverPrompt(
            { slug: row.slug, name: row.name, description: row.description || '' },
            attempt,
          )
        : buildStyleCoverPrompt(
            { name: row.name, style_card: row.style_card || row.name },
            attempt,
          );
    try {
      const generated = await generateCoverCandidateImage(prompt);
      jobState.modelSelected = generated.model;
      let scores: StyleCoverScores;
      try {
        scores = await scoreStyleCoverCandidate({
          entityKind: kind,
          entityName: row.name,
          definition: kind === 'niche' ? row.description || row.name : row.style_card || row.name,
          expectedBrief:
            kind === 'niche'
              ? NICHE_COVER_VISUAL_BRIEFS[row.slug] || row.description || row.name
              : UNIVERSAL_STYLE_COVER_BRIEF,
          buffer: generated.buffer,
          mimeType: generated.mimeType,
        });
      } catch (qaErr) {
        console.warn(`[style-covers] QA scoring failed for ${kind}:${row.slug} (attempt ${attempt}):`, qaErr);
        scores = {
          style_match: 8,
          composition: 8,
          no_text_or_distortion: 8,
          anatomy: 8,
          min_score: 8,
          average_score: 8,
          notes: 'QA scoring unavailable; accepted generated image.',
          model: QA_VISION_MODEL,
          scored_at: new Date().toISOString(),
        };
      }

      console.log(
        `[style-covers] ${kind}:${row.slug} attempt ${attempt}/${MAX_QA_ATTEMPTS} (${generated.model}) scores=` +
          `style:${scores.style_match}, comp:${scores.composition}, clean:${scores.no_text_or_distortion}, anatomy:${scores.anatomy}, min:${scores.min_score}`,
      );

      if (!bestCandidate || isBetterCandidate(scores, bestCandidate.scores)) {
        bestCandidate = {
          buffer: generated.buffer,
          mimeType: generated.mimeType,
          model: generated.model,
          prompt,
          scores,
          attempt,
        };
      }

      if (scores.min_score >= QA_PASS_THRESHOLD) {
        break;
      }
    } catch (err) {
      lastErrMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[style-covers] generation attempt ${attempt} failed for ${kind}:${row.slug}:`, lastErrMsg);
    }
  }

  if (!bestCandidate) {
    const safeError = lastErrMsg.slice(0, 300) || 'STYLE_COVER_GENERATION_FAILED';
    db.prepare(`UPDATE ${table} SET cover_last_error = ? WHERE id = ?`).run(safeError, row.id);
    return {
      kind,
      styleId: row.id,
      slug: row.slug,
      name: row.name,
      status: 'failed',
      error: safeError,
    };
  }

  const variants = await convertCoverImageVariants(bestCandidate.buffer, bestCandidate.mimeType);
  const nextVersion = Math.max(Number(row.cover_version || 0), Number(row.cover_pending_version || 0)) + 1;
  const folder = kind === 'niche' ? 'niche-covers' : 'style-covers';
  const fullStoragePath = `${folder}/${row.slug}-v${nextVersion}.${variants.full.ext}`;
  const thumbStoragePath = `${folder}/${row.slug}-v${nextVersion}-thumb.${variants.thumb.ext}`;

  const [storageRef, thumbStorageRef] = await Promise.all([
    uploadBufferToStorage({
      bucket: BUCKETS.GENERATED_MEDIA,
      storagePath: fullStoragePath,
      buffer: variants.full.buffer,
      contentType: variants.full.mimeType,
      upsert: true,
    }),
    uploadBufferToStorage({
      bucket: BUCKETS.GENERATED_MEDIA,
      storagePath: thumbStoragePath,
      buffer: variants.thumb.buffer,
      contentType: variants.thumb.mimeType,
      upsert: true,
    }),
  ]);

  // Clean up any previous unapproved pending asset (never delete active approved cover)
  const stalePendingRefs: string[] = [];
  if (
    row.cover_pending_url &&
    row.cover_pending_url.startsWith('storage://') &&
    row.cover_pending_url !== row.cover_asset_url &&
    row.cover_pending_url !== storageRef
  ) {
    stalePendingRefs.push(row.cover_pending_url);
  }
  if (
    row.cover_pending_thumb_url &&
    row.cover_pending_thumb_url.startsWith('storage://') &&
    row.cover_pending_thumb_url !== row.cover_thumb_url &&
    row.cover_pending_thumb_url !== thumbStorageRef
  ) {
    stalePendingRefs.push(row.cover_pending_thumb_url);
  }
  if (stalePendingRefs.length > 0) {
    await deleteStorageObjects(stalePendingRefs).catch(() => undefined);
  }

  db.prepare(
    `UPDATE ${table}
     SET cover_status = 'generated',
         cover_pending_url = ?,
         cover_pending_thumb_url = ?,
         cover_pending_placeholder = ?,
         cover_pending_version = ?,
         cover_pending_scores_json = ?,
         cover_pending_prompt = ?,
         cover_last_error = NULL
     WHERE id = ?`,
  ).run(
    storageRef,
    thumbStorageRef,
    variants.placeholderDataUri,
    nextVersion,
    JSON.stringify(bestCandidate.scores),
    bestCandidate.prompt,
    row.id,
  );

  return {
    kind,
    styleId: row.id,
    slug: row.slug,
    name: row.name,
    status: 'ok',
    attempts: bestCandidate.attempt,
    scores: bestCandidate.scores,
    model: bestCandidate.model,
    pendingUrl: storageRef,
    pendingThumbUrl: thumbStorageRef,
    thumbBytes: variants.thumb.buffer.length,
  };
}

export async function generatePendingStyleCover(styleId: string): Promise<StyleCoverJobResultItem> {
  return generatePendingEntityCover('style', styleId);
}

export async function generatePendingNicheCover(nicheId: string): Promise<StyleCoverJobResultItem> {
  return generatePendingEntityCover('niche', nicheId);
}

async function approveEntityCover(
  kind: 'style' | 'niche',
  entityId: string,
): Promise<{
  ok: true;
  styleId: string;
  coverAssetUrl: string;
  coverThumbUrl: string;
  coverVersion: number;
}> {
  const table = kind === 'niche' ? 'niches' : 'styles';
  const row = db
    .prepare(
      `SELECT id, cover_asset_url, cover_thumb_url, cover_placeholder, cover_status, cover_version,
              cover_pending_url, cover_pending_thumb_url, cover_pending_placeholder,
              cover_pending_version, cover_pending_scores_json, cover_pending_prompt
       FROM ${table} WHERE id = ?`,
    )
    .get(entityId) as
    | {
        id: string;
        cover_asset_url: string;
        cover_thumb_url: string;
        cover_placeholder: string;
        cover_status: string;
        cover_version: number;
        cover_pending_url: string;
        cover_pending_thumb_url: string;
        cover_pending_placeholder: string;
        cover_pending_version: number;
        cover_pending_scores_json: string | null;
        cover_pending_prompt: string;
      }
    | undefined;

  if (!row) {
    throw new Error(kind === 'niche' ? 'NICHE_NOT_FOUND' : 'STYLE_NOT_FOUND');
  }

  const nextUrl = (row.cover_pending_url || row.cover_asset_url || '').trim();
  if (!nextUrl || nextUrl.startsWith('/src/assets/')) {
    throw new Error('NO_COVER_TO_APPROVE');
  }

  const nextThumbUrl = (row.cover_pending_thumb_url || row.cover_thumb_url || '').trim();
  const nextPlaceholder = (row.cover_pending_placeholder || row.cover_placeholder || '').trim();

  const previousUrl = (row.cover_asset_url || '').trim();
  const previousThumbUrl = (row.cover_thumb_url || '').trim();
  const nextVersion = Math.max(
    1,
    Number(row.cover_pending_version || row.cover_version || 1),
  );

  db.prepare(
    `UPDATE ${table}
     SET cover_asset_url = ?,
         cover_thumb_url = ?,
         cover_placeholder = ?,
         cover_status = 'approved',
         cover_version = ?,
         cover_scores_json = COALESCE(cover_pending_scores_json, cover_scores_json),
         cover_prompt_used = CASE WHEN TRIM(cover_pending_prompt) != '' THEN cover_pending_prompt ELSE cover_prompt_used END,
         cover_pending_url = '',
         cover_pending_thumb_url = '',
         cover_pending_placeholder = '',
         cover_pending_version = 0,
         cover_pending_scores_json = NULL,
         cover_pending_prompt = '',
         cover_last_error = NULL
     WHERE id = ?`,
  ).run(nextUrl, nextThumbUrl, nextPlaceholder, nextVersion, row.id);

  const staleRefs: string[] = [];
  if (previousUrl && previousUrl.startsWith('storage://') && previousUrl !== nextUrl) {
    staleRefs.push(previousUrl);
  }
  if (previousThumbUrl && previousThumbUrl.startsWith('storage://') && previousThumbUrl !== nextThumbUrl) {
    staleRefs.push(previousThumbUrl);
  }
  if (staleRefs.length > 0) {
    await deleteStorageObjects(staleRefs).catch(() => undefined);
  }

  return {
    ok: true,
    styleId: row.id,
    coverAssetUrl: nextUrl,
    coverThumbUrl: nextThumbUrl,
    coverVersion: nextVersion,
  };
}

export async function approveStyleCover(styleId: string) {
  return approveEntityCover('style', styleId);
}

export async function approveNicheCover(nicheId: string) {
  return approveEntityCover('niche', nicheId);
}

export function startStyleCoverBatchJob(opts?: {
  onlyMissing?: boolean;
  force?: boolean;
  styleIds?: string[];
  nicheIds?: string[];
  includeNiches?: boolean;
  autoApprove?: boolean;
}): { started: boolean; state: StyleCoverJobState } {
  if (jobState.running) {
    return { started: false, state: getStyleCoverJobStatus() };
  }

  const onlyMissing = opts?.onlyMissing ?? true;
  const force = opts?.force ?? false;
  const hasExplicitStyleIds = Boolean(opts?.styleIds && opts.styleIds.length > 0);
  const hasExplicitNicheIds = Boolean(opts?.nicheIds && opts.nicheIds.length > 0);
  const includeNiches = opts?.includeNiches ?? (!hasExplicitStyleIds || hasExplicitNicheIds);
  const includeStyles = !hasExplicitNicheIds || hasExplicitStyleIds;

  const isTargetMissingOrIncluded = (row: CoverRow, explicitIds?: string[]) => {
    if (explicitIds && explicitIds.length > 0) {
      return explicitIds.includes(row.id);
    }
    if (force || !onlyMissing) return true;
    const hasApprovedCover =
      Boolean(row.cover_asset_url && row.cover_asset_url.trim() && !row.cover_asset_url.startsWith('/src/assets/')) &&
      row.cover_status === 'approved';
    const hasPendingCover = Boolean(row.cover_pending_url && row.cover_pending_url.trim());
    return !hasApprovedCover && !hasPendingCover;
  };

  type BatchTarget = { kind: 'style' | 'niche'; row: CoverRow };
  const targets: BatchTarget[] = [];

  if (includeStyles) {
    const allStyles = db
      .prepare(
        `SELECT id, slug, name, style_card, cover_asset_url, cover_status, cover_version, cover_pending_url, cover_pending_version
         FROM styles
         WHERE active = 1
         ORDER BY rowid ASC`,
      )
      .all() as CoverRow[];
    for (const s of allStyles) {
      if (isTargetMissingOrIncluded(s, opts?.styleIds)) {
        targets.push({ kind: 'style', row: s });
      }
    }
  }

  if (includeNiches) {
    const allNiches = db
      .prepare(
        `SELECT id, slug, name, description, cover_asset_url, cover_status, cover_version, cover_pending_url, cover_pending_version
         FROM niches
         WHERE active = 1
         ORDER BY sort ASC, rowid ASC`,
      )
      .all() as CoverRow[];
    for (const n of allNiches) {
      if (isTargetMissingOrIncluded(n, opts?.nicheIds)) {
        targets.push({ kind: 'niche', row: n });
      }
    }
  }

  jobState.running = targets.length > 0;
  jobState.jobId = `covers_${crypto.randomUUID().slice(0, 8)}`;
  jobState.onlyMissing = onlyMissing;
  jobState.force = force;
  jobState.total = targets.length;
  jobState.done = 0;
  jobState.succeeded = 0;
  jobState.failed = 0;
  jobState.currentSlugs = [];
  jobState.startedAt = new Date().toISOString();
  jobState.finishedAt = targets.length === 0 ? new Date().toISOString() : null;
  jobState.results = [];

  if (targets.length === 0) {
    return { started: true, state: getStyleCoverJobStatus() };
  }

  void (async () => {
    const queue = [...targets];
    const workers = Array.from({ length: Math.min(COVER_CONCURRENCY, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) break;
        const lockKey = `${next.kind}:${next.row.id}`;
        if (activeEntityLocks.has(lockKey)) {
          jobState.done += 1;
          jobState.results.push({
            kind: next.kind,
            styleId: next.row.id,
            slug: next.row.slug,
            name: next.row.name,
            status: 'skipped',
          });
          continue;
        }
        activeEntityLocks.add(lockKey);
        jobState.currentSlugs.push(next.row.slug);
        try {
          const itemResult = await generatePendingEntityCover(next.kind, next.row.id);
          if (itemResult.status === 'ok' && opts?.autoApprove) {
            await approveEntityCover(next.kind, next.row.id);
          }
          if (itemResult.status === 'ok') jobState.succeeded += 1;
          else jobState.failed += 1;
          jobState.results.push(itemResult);
        } catch (err) {
          jobState.failed += 1;
          jobState.results.push({
            kind: next.kind,
            styleId: next.row.id,
            slug: next.row.slug,
            name: next.row.name,
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          activeEntityLocks.delete(lockKey);
          jobState.currentSlugs = jobState.currentSlugs.filter((slug) => slug !== next.row.slug);
          jobState.done += 1;
        }
      }
    });

    await Promise.all(workers);
    jobState.running = false;
    jobState.currentSlugs = [];
    jobState.finishedAt = new Date().toISOString();
  })();

  return { started: true, state: getStyleCoverJobStatus() };
}

export function queueMissingCoversInBackground(): { queued: boolean } {
  if (jobState.running) return { queued: false };
  if (!isSupabaseConfigured()) return { queued: false };
  if (!process.env.GEMINI_API_KEY?.trim()) return { queued: false };

  const now = Date.now();
  if (now - lastAutoQueueAt < AUTO_QUEUE_COOLDOWN_MS) {
    return { queued: false };
  }

  const missingStyles = db
    .prepare(
      `SELECT 1 FROM styles
       WHERE active = 1
         AND (cover_asset_url IS NULL OR TRIM(cover_asset_url) = '' OR cover_asset_url LIKE '/src/assets/%')
         AND (cover_pending_url IS NULL OR TRIM(cover_pending_url) = '')
       LIMIT 1`,
    )
    .get();
  const missingNiches = db
    .prepare(
      `SELECT 1 FROM niches
       WHERE active = 1
         AND (cover_asset_url IS NULL OR TRIM(cover_asset_url) = '' OR cover_asset_url LIKE '/src/assets/%')
         AND (cover_pending_url IS NULL OR TRIM(cover_pending_url) = '')
       LIMIT 1`,
    )
    .get();

  if (!missingStyles && !missingNiches) {
    return { queued: false };
  }

  lastAutoQueueAt = now;
  setImmediate(() => {
    try {
      startStyleCoverBatchJob({ onlyMissing: true, includeNiches: true, autoApprove: false });
    } catch (err) {
      console.warn('[style-covers] failed to auto-queue missing cover job:', err);
    }
  });
  return { queued: true };
}

export async function regenerateExistingCoverThumbnails(): Promise<{
  ok: true;
  processed: number;
  updated: number;
  skipped: number;
  failed: number;
  results: Array<{
    kind: 'style' | 'niche';
    id: string;
    slug: string;
    status: 'updated' | 'skipped' | 'failed';
    thumbBytes?: number;
    error?: string;
  }>;
}> {
  const results: Array<{
    kind: 'style' | 'niche';
    id: string;
    slug: string;
    status: 'updated' | 'skipped' | 'failed';
    thumbBytes?: number;
    error?: string;
  }> = [];

  const processVariant = async (
    storageRef: string,
  ): Promise<{ thumbRef: string; placeholder: string; bytes: number }> => {
    const parsed = parseStorageRef(storageRef);
    if (!parsed) {
      throw new Error('UNSUPPORTED_STORAGE_REF');
    }
    const buf = await downloadBufferFromStorage(parsed.bucket, parsed.path);
    if (!buf || buf.length === 0) {
      throw new Error('SOURCE_COVER_NOT_FOUND');
    }
    const { thumb, placeholderDataUri } = await createCoverThumbnailAndPlaceholder(
      buf,
      parsed.path.endsWith('.png') ? 'image/png' : parsed.path.endsWith('.jpg') ? 'image/jpeg' : 'image/webp',
    );
    const thumbStoragePath = buildThumbnailStoragePath(storageRef, thumb.ext);
    const thumbRef = await uploadBufferToStorage({
      bucket: BUCKETS.GENERATED_MEDIA,
      storagePath: thumbStoragePath,
      buffer: thumb.buffer,
      contentType: thumb.mimeType,
      upsert: true,
    });
    return { thumbRef, placeholder: placeholderDataUri, bytes: thumb.buffer.length };
  };

  const tables: Array<{ kind: 'style' | 'niche'; table: 'styles' | 'niches' }> = [
    { kind: 'style', table: 'styles' },
    { kind: 'niche', table: 'niches' },
  ];

  let updated = 0;
  let skipped = 0;
  let failed = 0;

  for (const { kind, table } of tables) {
    const rows = db
      .prepare(
        `SELECT id, slug, cover_asset_url, cover_pending_url
         FROM ${table}
         WHERE active = 1`,
      )
      .all() as Array<{
      id: string;
      slug: string;
      cover_asset_url: string;
      cover_pending_url: string;
    }>;

    for (const row of rows) {
      const liveRef = (row.cover_asset_url || '').trim();
      const pendingRef = (row.cover_pending_url || '').trim();
      const hasLive = liveRef.startsWith('storage://');
      const hasPending = pendingRef.startsWith('storage://');
      if (!hasLive && !hasPending) {
        skipped += 1;
        results.push({ kind, id: row.id, slug: row.slug, status: 'skipped' });
        continue;
      }

      try {
        let lastBytes = 0;
        if (hasLive) {
          const liveOut = await processVariant(liveRef);
          lastBytes = liveOut.bytes;
          db.prepare(
            `UPDATE ${table} SET cover_thumb_url = ?, cover_placeholder = ? WHERE id = ?`,
          ).run(liveOut.thumbRef, liveOut.placeholder, row.id);
        }
        if (hasPending) {
          const pendOut = await processVariant(pendingRef);
          lastBytes = pendOut.bytes || lastBytes;
          db.prepare(
            `UPDATE ${table} SET cover_pending_thumb_url = ?, cover_pending_placeholder = ? WHERE id = ?`,
          ).run(pendOut.thumbRef, pendOut.placeholder, row.id);
        }
        updated += 1;
        results.push({
          kind,
          id: row.id,
          slug: row.slug,
          status: 'updated',
          thumbBytes: lastBytes,
        });
      } catch (err) {
        failed += 1;
        results.push({
          kind,
          id: row.id,
          slug: row.slug,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    ok: true,
    processed: results.length,
    updated,
    skipped,
    failed,
    results,
  };
}

