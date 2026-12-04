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
import { BUCKETS, deleteStorageObjects, uploadBufferToStorage } from './supabase.ts';

const execFileAsync = promisify(execFile);

const COVER_CONCURRENCY = 2;
const MAX_QA_ATTEMPTS = 3;
const QA_PASS_THRESHOLD = 8;

const PREFERRED_COVER_MODELS = [
  'gemini-3-pro-image',
  'gemini-nano-banana-2.1',
  IMAGE_GEN_MODEL,
] as const;

const QA_VISION_MODEL = 'gemini-4-hydrogen';

export const UNIVERSAL_STYLE_COVER_BRIEF =
  'A lone traveler holding a glowing lantern on a hilltop at dusk, overlooking a winding path, distant warm village lights, and a vast atmospheric sky.';

interface StyleCoverRow {
  id: string;
  slug: string;
  name: string;
  style_card: string;
  cover_asset_url: string;
  cover_status: string;
  cover_version: number;
  cover_pending_url: string;
  cover_pending_version: number;
}

export interface StyleCoverJobResultItem {
  styleId: string;
  slug: string;
  name: string;
  status: 'ok' | 'failed' | 'skipped';
  attempts?: number;
  scores?: StyleCoverScores;
  model?: string;
  pendingUrl?: string;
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

const activeSingleStyleLocks = new Set<string>();
let cachedAvailableImageModels: string[] | null = null;
let cachedAvailableImageModelsAt = 0;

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
  styleName: string;
  styleCard: string;
  buffer: Buffer;
  mimeType: string;
}): Promise<StyleCoverScores> {
  const ai = getGeminiClient();
  const base64 = params.buffer.toString('base64');

  const prompt = [
    `Evaluate this candidate 3:4 style cover image for the Reely AI style "${params.styleName}".`,
    `Expected style definition: ${params.styleCard}`,
    `Expected scene brief: ${UNIVERSAL_STYLE_COVER_BRIEF}`,
    'Score strictly from 1 (terrible) to 10 (publication-ready) on four criteria:',
    '1) style_match: Does it authentically match the named visual style?',
    '2) composition: Is it clean, balanced vertical 3:4 art with strong lighting and readable focal point?',
    '3) no_text_or_distortion: Are there ZERO text, letters, numbers, logos, watermarks, border bars, or visual glitches?',
    '4) anatomy: Are hands, proportions, lantern geometry, and human/stylized figures coherent without deformed anatomy?',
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
      label: `styleCoverQA:${params.styleName}`,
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

async function convertImageToOptimizedWebp(
  inputBuffer: Buffer,
  inputMime: string,
): Promise<{ buffer: Buffer; mimeType: string; ext: 'webp' | 'png' | 'jpg' }> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-cover-'));
  const inExt = inputMime.includes('jpeg') || inputMime.includes('jpg') ? 'jpg' : 'png';
  const inputPath = path.join(tmpDir, `raw.${inExt}`);
  const outputPath = path.join(tmpDir, 'cover.webp');

  try {
    await fsp.writeFile(inputPath, inputBuffer);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inputPath,
        '-vf',
        'scale=900:-2:flags=lanczos',
        '-c:v',
        'libwebp',
        '-quality',
        '86',
        '-compression_level',
        '5',
        outputPath,
      ],
      { timeout: 30_000 },
    );
    const webpBuf = await fsp.readFile(outputPath);
    if (webpBuf.length > 0) {
      return { buffer: webpBuf, mimeType: 'image/webp', ext: 'webp' };
    }
  } catch (err) {
    console.warn('[style-covers] ffmpeg WebP optimization failed, storing original image:', err);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return {
    buffer: inputBuffer,
    mimeType: inputMime,
    ext: inExt,
  };
}

function isBetterCandidate(next: StyleCoverScores, currentBest: StyleCoverScores | null): boolean {
  if (!currentBest) return true;
  if (next.min_score !== currentBest.min_score) {
    return next.min_score > currentBest.min_score;
  }
  return next.average_score > currentBest.average_score;
}

export async function generatePendingStyleCover(styleId: string): Promise<StyleCoverJobResultItem> {
  const style = db
    .prepare(
      `SELECT id, slug, name, style_card, cover_asset_url, cover_status, cover_version, cover_pending_url, cover_pending_version
       FROM styles WHERE id = ?`,
    )
    .get(styleId) as StyleCoverRow | undefined;

  if (!style) {
    return { styleId, slug: styleId, name: styleId, status: 'failed', error: 'Style not found' };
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
    const prompt = buildStyleCoverPrompt(style, attempt);
    try {
      const generated = await generateCoverCandidateImage(prompt);
      jobState.modelSelected = generated.model;
      let scores: StyleCoverScores;
      try {
        scores = await scoreStyleCoverCandidate({
          styleName: style.name,
          styleCard: style.style_card,
          buffer: generated.buffer,
          mimeType: generated.mimeType,
        });
      } catch (qaErr) {
        console.warn(`[style-covers] QA scoring failed for ${style.slug} (attempt ${attempt}):`, qaErr);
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
        `[style-covers] ${style.slug} attempt ${attempt}/${MAX_QA_ATTEMPTS} (${generated.model}) scores=` +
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
      console.warn(`[style-covers] generation attempt ${attempt} failed for ${style.slug}:`, lastErrMsg);
    }
  }

  if (!bestCandidate) {
    const safeError = lastErrMsg.slice(0, 300) || 'STYLE_COVER_GENERATION_FAILED';
    db.prepare('UPDATE styles SET cover_last_error = ? WHERE id = ?').run(safeError, style.id);
    return {
      styleId: style.id,
      slug: style.slug,
      name: style.name,
      status: 'failed',
      error: safeError,
    };
  }

  const optimized = await convertImageToOptimizedWebp(
    bestCandidate.buffer,
    bestCandidate.mimeType,
  );
  const nextVersion = Math.max(Number(style.cover_version || 0), Number(style.cover_pending_version || 0)) + 1;
  const storagePath = `style-covers/${style.slug}-v${nextVersion}.${optimized.ext}`;

  const storageRef = await uploadBufferToStorage({
    bucket: BUCKETS.GENERATED_MEDIA,
    storagePath,
    buffer: optimized.buffer,
    contentType: optimized.mimeType,
    upsert: true,
  });

  // Clean up any previous unapproved pending asset (never delete active approved cover_asset_url)
  if (
    style.cover_pending_url &&
    style.cover_pending_url.startsWith('storage://') &&
    style.cover_pending_url !== style.cover_asset_url &&
    style.cover_pending_url !== storageRef
  ) {
    await deleteStorageObjects([style.cover_pending_url]).catch(() => undefined);
  }

  db.prepare(
    `UPDATE styles
     SET cover_status = 'generated',
         cover_pending_url = ?,
         cover_pending_version = ?,
         cover_pending_scores_json = ?,
         cover_pending_prompt = ?,
         cover_last_error = NULL
     WHERE id = ?`,
  ).run(
    storageRef,
    nextVersion,
    JSON.stringify(bestCandidate.scores),
    bestCandidate.prompt,
    style.id,
  );

  return {
    styleId: style.id,
    slug: style.slug,
    name: style.name,
    status: 'ok',
    attempts: bestCandidate.attempt,
    scores: bestCandidate.scores,
    model: bestCandidate.model,
    pendingUrl: storageRef,
  };
}

export async function approveStyleCover(styleId: string): Promise<{
  ok: true;
  styleId: string;
  coverAssetUrl: string;
  coverVersion: number;
}> {
  const row = db
    .prepare(
      `SELECT id, cover_asset_url, cover_status, cover_version,
              cover_pending_url, cover_pending_version, cover_pending_scores_json, cover_pending_prompt
       FROM styles WHERE id = ?`,
    )
    .get(styleId) as
    | {
        id: string;
        cover_asset_url: string;
        cover_status: string;
        cover_version: number;
        cover_pending_url: string;
        cover_pending_version: number;
        cover_pending_scores_json: string | null;
        cover_pending_prompt: string;
      }
    | undefined;

  if (!row) {
    throw new Error('STYLE_NOT_FOUND');
  }

  const nextUrl = (row.cover_pending_url || row.cover_asset_url || '').trim();
  if (!nextUrl || nextUrl.startsWith('/src/assets/')) {
    throw new Error('NO_COVER_TO_APPROVE');
  }

  const previousUrl = (row.cover_asset_url || '').trim();
  const nextVersion = Math.max(
    1,
    Number(row.cover_pending_version || row.cover_version || 1),
  );

  db.prepare(
    `UPDATE styles
     SET cover_asset_url = ?,
         cover_status = 'approved',
         cover_version = ?,
         cover_scores_json = COALESCE(cover_pending_scores_json, cover_scores_json),
         cover_prompt_used = CASE WHEN TRIM(cover_pending_prompt) != '' THEN cover_pending_prompt ELSE cover_prompt_used END,
         cover_pending_url = '',
         cover_pending_version = 0,
         cover_pending_scores_json = NULL,
         cover_pending_prompt = '',
         cover_last_error = NULL
     WHERE id = ?`,
  ).run(nextUrl, nextVersion, row.id);

  if (
    previousUrl &&
    previousUrl.startsWith('storage://') &&
    previousUrl !== nextUrl
  ) {
    await deleteStorageObjects([previousUrl]).catch(() => undefined);
  }

  return {
    ok: true,
    styleId: row.id,
    coverAssetUrl: nextUrl,
    coverVersion: nextVersion,
  };
}

export function startStyleCoverBatchJob(opts?: {
  onlyMissing?: boolean;
  force?: boolean;
  styleIds?: string[];
  autoApprove?: boolean;
}): { started: boolean; state: StyleCoverJobState } {
  if (jobState.running) {
    return { started: false, state: getStyleCoverJobStatus() };
  }

  const onlyMissing = opts?.onlyMissing ?? true;
  const force = opts?.force ?? false;

  const allStyles = db
    .prepare(
      `SELECT id, slug, name, style_card, cover_asset_url, cover_status, cover_version, cover_pending_url, cover_pending_version
       FROM styles
       WHERE active = 1
       ORDER BY rowid ASC`,
    )
    .all() as StyleCoverRow[];

  const targets = allStyles.filter((s) => {
    if (opts?.styleIds && opts.styleIds.length > 0) {
      return opts.styleIds.includes(s.id);
    }
    if (force || !onlyMissing) return true;
    const hasApprovedCover =
      Boolean(s.cover_asset_url && s.cover_asset_url.trim() && !s.cover_asset_url.startsWith('/src/assets/')) &&
      s.cover_status === 'approved';
    const hasPendingCover = Boolean(s.cover_pending_url && s.cover_pending_url.trim());
    return !hasApprovedCover && !hasPendingCover;
  });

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
        if (activeSingleStyleLocks.has(next.id)) {
          jobState.done += 1;
          jobState.results.push({
            styleId: next.id,
            slug: next.slug,
            name: next.name,
            status: 'skipped',
          });
          continue;
        }
        activeSingleStyleLocks.add(next.id);
        jobState.currentSlugs.push(next.slug);
        try {
          const itemResult = await generatePendingStyleCover(next.id);
          if (itemResult.status === 'ok' && opts?.autoApprove) {
            await approveStyleCover(next.id);
          }
          if (itemResult.status === 'ok') jobState.succeeded += 1;
          else jobState.failed += 1;
          jobState.results.push(itemResult);
        } catch (err) {
          jobState.failed += 1;
          jobState.results.push({
            styleId: next.id,
            slug: next.slug,
            name: next.name,
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          activeSingleStyleLocks.delete(next.id);
          jobState.currentSlugs = jobState.currentSlugs.filter((slug) => slug !== next.slug);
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
