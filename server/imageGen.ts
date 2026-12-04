import crypto from 'node:crypto';
import { createJobAbortError, getGeminiClient, withRetryAndTimeout } from './gemini.ts';
import { getCachedGeneratedMedia, saveCachedGeneratedMedia } from './store/supabaseStore.ts';

export const IMAGE_GEN_MODEL = 'gemini-3.1-flash-lite-image';

export interface GeneratedImageResult {
  storageRef: string;
  cacheHit: boolean;
  model: string;
  mimeType: string;
  timings: {
    apiMs: number;
    uploadMs: number;
    totalMs: number;
  };
}

function hashPromptKey(
  model: string,
  aspectRatio: string,
  prompt: string,
  allRefs?: Array<{ mimeType: string; data: string }>,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${model}|${aspectRatio}|${prompt.trim()}`);
  if (allRefs && allRefs.length > 0) {
    for (const ref of allRefs) {
      hash.update(`|${ref.mimeType}|`).update(ref.data.slice(0, 2048));
    }
  }
  return hash.digest('hex');
}

/**
 * Generates a real 9:16 scene image (or 3:4 character portrait) via Gemini Image generation.
 * - Caches by SHA-256 prompt hash in Supabase `generated_media_cache` + Storage `generated-media`
 *   to preserve API quota on duplicate/retried prompts.
 * - Uses retry + timeout (38s, 2 retries).
 * - Never falls back to procedural SVG placeholders; throws on failure so callers handle & refund.
 */
export async function generateVisualImage(params: {
  prompt: string;
  kind: 'scene_image' | 'character_portrait';
  aspectRatio?: '9:16' | '16:9' | '3:4';
  storagePrefix: string;
  bypassCache?: boolean;
  styleCard?: string;
  productReferences?: Array<{ role?: string; mimeType: string; data: string }>;
  styleReferences?: Array<{ mimeType: string; data: string }>;
  characterReferences?: Array<{ name?: string; mimeType: string; data: string }>;
  visualReferences?: Array<{ mimeType: string; data: string }>;
  maxRetries?: number;
  rateLimitLane?: 'image';
  abortSignal?: AbortSignal;
}): Promise<GeneratedImageResult> {
  if (params.abortSignal?.aborted) {
    throw createJobAbortError();
  }
  const totalStart = Date.now();
  const aspectRatio = params.aspectRatio ?? (params.kind === 'character_portrait' ? '3:4' : '9:16');
  const productRefs = (params.productReferences ?? []).slice(0, 3);
  const styleRefs = (params.styleReferences ?? []).slice(0, 3);
  const charRefs = (params.characterReferences ?? []).slice(0, 2);
  const promptRefs = (params.visualReferences ?? []).slice(0, 2);
  const allRefs = [...productRefs, ...styleRefs, ...charRefs, ...promptRefs];

  const leadInstructions: string[] = [];
  if (productRefs.length > 0) {
    const roles = productRefs
      .map((p, idx) => p.role || `angle ${idx + 1}`)
      .join(', ');
    leadInstructions.push(
      `The first ${productRefs.length} attached reference image(s) are PRODUCT REFERENCE PHOTOS (${roles}): preserve the exact product shape, proportions, colors, material textures, hardware details, and visible logo/text branding without inventing extra parts or competing logos.`,
    );
  }
  if (styleRefs.length > 0) {
    leadInstructions.push(
      `The ${productRefs.length > 0 ? 'next' : 'first'} ${styleRefs.length} attached reference image(s) are STYLE REFERENCES: strictly match their artistic medium, linework, palette, lighting, and surface texture.`,
    );
  }
  if (charRefs.length > 0) {
    const names = charRefs
      .map((c, idx) => c.name || `Character ${idx + 1}`)
      .join(' and ');
    leadInstructions.push(
      `The next ${charRefs.length} attached reference image(s) are CHARACTER PORTRAITS (${names}): keep recurring character facial features, silhouette, wardrobe, and signature items consistent while placing them naturally in the scene.`,
    );
  }
  if (promptRefs.length > 0) {
    leadInstructions.push(
      `The final ${promptRefs.length} attached reference image(s) provide additional scene subject or mood guidance while generating a fresh original scene.`,
    );
  }

  let bodyPrompt = params.prompt.trim();
  const cleanStyle = (params.styleCard ?? '').trim();
  if (cleanStyle) {
    const snippet = cleanStyle.slice(0, 36).toLowerCase();
    if (!bodyPrompt.toLowerCase().includes(snippet)) {
      bodyPrompt = `${bodyPrompt}. Visual style: ${cleanStyle}`;
    }
  }

  const refLead = leadInstructions.length > 0 ? `${leadInstructions.join(' ')} ` : '';
  const framingNote =
    aspectRatio === '3:4'
      ? 'Clean vertical 3:4 portrait framing, zero embedded text, zero watermarks, high visual polish.'
      : aspectRatio === '16:9'
        ? 'Wide cinematic 16:9 horizontal landscape composition, rich depth across the widescreen frame, balanced rule-of-thirds placement, zero embedded text, zero watermarks, high visual polish.'
        : 'Clean vertical 9:16 portrait framing, zero embedded text, zero watermarks, high visual polish.';
  const fullPrompt = `${refLead}${bodyPrompt}. ${framingNote}`;
  const promptHash = hashPromptKey(IMAGE_GEN_MODEL, aspectRatio, fullPrompt, allRefs);

  if (!params.bypassCache) {
    const cachedRef = await getCachedGeneratedMedia(promptHash);
    if (cachedRef) {
      return {
        storageRef: cachedRef,
        cacheHit: true,
        model: IMAGE_GEN_MODEL,
        mimeType: 'image/png',
        timings: {
          apiMs: 0,
          uploadMs: 0,
          totalMs: Date.now() - totalStart,
        },
      };
    }
  }

  const ai = getGeminiClient();
  const contents =
    allRefs.length > 0
      ? {
          parts: [
            ...allRefs.map((r) => ({
              inlineData: {
                mimeType: r.mimeType,
                data: r.data,
              },
            })),
            { text: fullPrompt },
          ],
        }
      : fullPrompt;

  const apiStart = Date.now();
  const response = await withRetryAndTimeout(
    (signal) =>
      ai.models.generateContent({
        model: IMAGE_GEN_MODEL,
        contents,
        config: {
          abortSignal: signal,
          imageConfig: {
            aspectRatio,
          },
        },
      }),
    {
      timeoutMs: 38_000,
      maxRetries: params.maxRetries ?? 2,
      label: `imageGen:${params.kind}`,
      rateLimitLane: params.rateLimitLane ?? 'image',
      abortSignal: params.abortSignal,
    },
  );
  const apiMs = Date.now() - apiStart;

  if (params.abortSignal?.aborted) {
    throw createJobAbortError();
  }

  let imageBase64: string | null = null;
  let mimeType = 'image/png';

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  for (const part of parts) {
    if (part.inlineData?.data) {
      imageBase64 = part.inlineData.data;
      if (part.inlineData.mimeType) mimeType = part.inlineData.mimeType;
      break;
    }
  }

  if (!imageBase64) {
    throw new Error('IMAGE_GEN_NO_OUTPUT');
  }

  const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : 'png';
  const buffer = Buffer.from(imageBase64, 'base64');
  const storagePath = `${params.storagePrefix}/${promptHash.slice(0, 16)}_${Date.now()}.${ext}`;

  if (params.abortSignal?.aborted) {
    throw createJobAbortError();
  }

  const uploadStart = Date.now();
  const storageRef = await saveCachedGeneratedMedia({
    promptHash,
    kind: params.kind,
    storagePath,
    buffer,
    mime: mimeType,
  });
  const uploadMs = Date.now() - uploadStart;

  return {
    storageRef,
    cacheHit: false,
    model: IMAGE_GEN_MODEL,
    mimeType,
    timings: {
      apiMs,
      uploadMs,
      totalMs: Date.now() - totalStart,
    },
  };
}
