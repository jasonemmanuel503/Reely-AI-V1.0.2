import { Type, type GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type { UgcProductSheet } from '../../src/shared/types.ts';
import {
  DEFAULT_VIDEO_PRICING_SETTINGS,
  type AccountTier,
  type VideoPricingSettings,
} from '../../src/shared/videoPricing.ts';
import { getVideoPricingSettings } from '../db.ts';
import { generateWithModelFallback } from '../gemini.ts';
import { probeImageDimensionsWithFfprobe } from '../mediaValidate.ts';
import {
  inspectUploadedImageForVideo,
  type VideoImageSafetyEvaluator,
  type VideoImageSafetyResult,
} from '../video/safety.ts';

function normalizeQualityIssueType(raw: unknown): 'blur' | 'clutter' | 'lighting' | 'low_resolution' | 'framing' {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'blur') return 'blur';
  if (s === 'clutter') return 'clutter';
  if (s === 'lighting' || s === 'glare') return 'lighting';
  if (s === 'low_resolution' || s === 'resolution') return 'low_resolution';
  return 'framing';
}

function normalizeQualitySeverity(raw: unknown): 'warning' | 'blocking' {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'blocking' || s === 'high') return 'blocking';
  return 'warning';
}

export const UgcPhotoQualityIssueSchema = z.object({
  photo_index: z.number().int().min(0),
  issue: z.preprocess(
    normalizeQualityIssueType,
    z.enum(['blur', 'clutter', 'lighting', 'low_resolution', 'framing']),
  ),
  severity: z.preprocess(normalizeQualitySeverity, z.enum(['warning', 'blocking'])),
  suggestion: z.string().trim().min(1).max(300),
});

export const UgcProductSheetSchema = z.object({
  suggested_category: z.string().trim().min(1).max(120),
  name_guess: z.string().trim().min(1).max(160),
  dominant_colors: z.array(z.string().trim().min(1).max(60)).min(1).max(8),
  materials: z.array(z.string().trim().min(1).max(80)).max(10),
  shape_description: z.string().trim().min(1).max(500),
  visible_text_and_logos: z.array(z.string().trim().min(1).max(160)).max(30),
  key_parts_and_features: z.array(z.string().trim().min(1).max(180)).max(20),
  scale_hints: z.string().trim().max(300),
  visible_sides: z.array(z.string().trim().min(1).max(80)).max(10),
  unseen_sides: z.array(z.string().trim().min(1).max(80)).max(10),
  photo_quality_issues: z.array(UgcPhotoQualityIssueSchema).max(20),
  restricted_product_flags: z.array(z.string().trim().min(1).max(120)).max(20),
});

export interface UgcImageUploadCheckResult {
  allowed: boolean;
  code:
    | VideoImageSafetyResult['code']
    | 'UGC_PHOTO_TOO_SMALL'
    | 'UGC_PHOTO_DIMENSION_CHECK_FAILED';
  retryable: boolean;
  width: number | null;
  height: number | null;
  minShortSidePx: number;
  isRealPersonPhoto: boolean;
  reason: string;
}

/**
 * Fail-closed uploaded photo gate for UGC product photos ('ugc_product').
 * Enforces:
 * - explicit rights confirmation
 * - minimum pixel size on the shorter side via ffprobe (ugc_min_photo_px, default 600)
 * - video safety checks (blocks minors, unsafe imagery, public figures; allows ordinary
 *   product photos including adult models wearing/holding the product when rights are confirmed).
 */
export async function inspectUploadedImageForUgc(params: {
  imageBuffer: Buffer;
  mimeType?: string;
  rightsConfirmed?: boolean;
  minShortSidePx?: number;
  abortSignal?: AbortSignal;
  evaluator?: VideoImageSafetyEvaluator;
  dimensionProbeFn?: (
    buf: Buffer,
    mime: string,
  ) => Promise<{ width: number; height: number } | null>;
}): Promise<UgcImageUploadCheckResult> {
  const minShortSidePx = Math.max(
    1,
    Math.round(
      params.minShortSidePx ??
        getVideoPricingSettings().ugc_min_photo_px ??
        DEFAULT_VIDEO_PRICING_SETTINGS.ugc_min_photo_px,
    ),
  );
  const mimeType = (params.mimeType || '').trim();

  if (params.rightsConfirmed !== true) {
    return {
      allowed: false,
      code: 'VIDEO_IMAGE_CONSENT_REQUIRED',
      retryable: false,
      width: null,
      height: null,
      minShortSidePx,
      isRealPersonPhoto: false,
      reason: 'You must confirm product and likeness rights before uploading a UGC product photo.',
    };
  }

  if (!params.imageBuffer || params.imageBuffer.length < 32 || !mimeType.startsWith('image/')) {
    return {
      allowed: false,
      code: 'VIDEO_SAFETY_CHECK_FAILED',
      retryable: true,
      width: null,
      height: null,
      minShortSidePx,
      isRealPersonPhoto: false,
      reason: 'Could not verify the uploaded product photo right now. Please try again.',
    };
  }

  const probe = params.dimensionProbeFn ?? probeImageDimensionsWithFfprobe;
  let dims: { width: number; height: number } | null = null;
  try {
    dims = await probe(params.imageBuffer, mimeType);
  } catch {
    dims = null;
  }

  if (!dims || !Number.isFinite(dims.width) || !Number.isFinite(dims.height)) {
    return {
      allowed: false,
      code: 'UGC_PHOTO_DIMENSION_CHECK_FAILED',
      retryable: true,
      width: null,
      height: null,
      minShortSidePx,
      isRealPersonPhoto: false,
      reason: 'Could not measure image dimensions. Please upload a valid PNG, JPEG, or WebP photo.',
    };
  }

  const shorterSide = Math.min(dims.width, dims.height);
  if (shorterSide < minShortSidePx) {
    return {
      allowed: false,
      code: 'UGC_PHOTO_TOO_SMALL',
      retryable: false,
      width: dims.width,
      height: dims.height,
      minShortSidePx,
      isRealPersonPhoto: false,
      reason: `Product photo is too small (${dims.width}x${dims.height}px). The shorter side must be at least ${minShortSidePx}px.`,
    };
  }

  const safety = await inspectUploadedImageForVideo({
    imageBuffer: params.imageBuffer,
    mimeType,
    rightsConfirmed: params.rightsConfirmed,
    abortSignal: params.abortSignal,
    evaluator: params.evaluator,
  });

  return {
    allowed: safety.allowed,
    code: safety.code,
    retryable: safety.retryable,
    width: dims.width,
    height: dims.height,
    minShortSidePx,
    isRealPersonPhoto: safety.isRealPersonPhoto,
    reason: safety.reason,
  };
}

export interface ProductSheetInputPhoto {
  buffer: Buffer;
  mimeType: string;
}

const PRODUCT_SHEET_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    suggested_category: { type: Type.STRING },
    name_guess: { type: Type.STRING },
    dominant_colors: { type: Type.ARRAY, items: { type: Type.STRING } },
    materials: { type: Type.ARRAY, items: { type: Type.STRING } },
    shape_description: { type: Type.STRING },
    visible_text_and_logos: { type: Type.ARRAY, items: { type: Type.STRING } },
    key_parts_and_features: { type: Type.ARRAY, items: { type: Type.STRING } },
    scale_hints: { type: Type.STRING },
    visible_sides: { type: Type.ARRAY, items: { type: Type.STRING } },
    unseen_sides: { type: Type.ARRAY, items: { type: Type.STRING } },
    photo_quality_issues: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          photo_index: { type: Type.INTEGER },
          issue: { type: Type.STRING },
          severity: { type: Type.STRING },
          suggestion: { type: Type.STRING },
        },
        required: ['photo_index', 'issue', 'severity', 'suggestion'],
      },
    },
    restricted_product_flags: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: [
    'suggested_category',
    'name_guess',
    'dominant_colors',
    'materials',
    'shape_description',
    'visible_text_and_logos',
    'key_parts_and_features',
    'scale_hints',
    'visible_sides',
    'unseen_sides',
    'photo_quality_issues',
    'restricted_product_flags',
  ],
};

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

export async function extractProductSheetFromPhotos(params: {
  photos: ProductSheetInputPhoto[];
  language?: string;
  categoryHint?: string;
  accountTier?: AccountTier | 'pro';
  textSettings?: Partial<VideoPricingSettings>;
  maxPhotos?: number;
  aiClient?: Pick<GoogleGenAI, 'models'>;
  abortSignal?: AbortSignal;
}): Promise<{ productSheet: UgcProductSheet; model: string }> {
  const settings = params.textSettings
    ? { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...params.textSettings }
    : getVideoPricingSettings();
  const maxPhotos = Math.max(1, params.maxPhotos ?? settings.ugc_max_photos);

  if (!Array.isArray(params.photos) || params.photos.length === 0) {
    throw new Error('At least 1 product photo is required for product sheet analysis.');
  }
  if (params.photos.length > maxPhotos) {
    throw new Error(`At most ${maxPhotos} product photos are allowed.`);
  }

  const imageParts = params.photos.map((photo) => ({
    inlineData: {
      mimeType: photo.mimeType,
      data: photo.buffer.toString('base64'),
    },
  }));

  const languageNote = params.language?.trim() ? `Write descriptive text in ${params.language.trim()}, except visible_text_and_logos MUST remain verbatim as printed on the product.` : '';
  const hintNote = params.categoryHint?.trim() ? `Optional user category hint: "${params.categoryHint.trim()}".` : '';

  const basePrompt = [
    `Analyze these ${params.photos.length} product photo(s) (indexed 0 to ${params.photos.length - 1}) and return a strict JSON product sheet.`,
    languageNote,
    hintNote,
    'Rules:',
    '- Transcribe visible_text_and_logos VERBATIM (exact spelling/casing/accented characters). Never invent brand names or text that is not visible.',
    '- Describe dominant_colors, materials, shape_description, key_parts_and_features, scale_hints, visible_sides, and unseen_sides factually based ONLY on the photos.',
    '- List any photo_quality_issues with issue in (blur, clutter, lighting, low_resolution, framing), photo_index, severity (warning|blocking), and a friendly actionable fix suggestion.',
    '- Flag any restricted_product_flags if the product appears to depict weapons, adult content, illegal drugs, tobacco/vapes, counterfeit/fake-brand goods, gambling, get-rich-quick schemes, or unverified medical cure claims; otherwise return [].',
  ]
    .filter(Boolean)
    .join('\n');

  let lastValidationErr: Error | null = null;
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const repairSuffix =
      attempt === 1
        ? ''
        : `\n\nCRITICAL: Your previous response failed strict JSON schema validation (${lastValidationErr?.message || 'invalid schema'}). Return ONLY valid JSON matching every required key and exact enum values.`;

    const { resp, model } = await generateWithModelFallback(
      [
        {
          role: 'user',
          parts: [...imageParts, { text: `${basePrompt}${repairSuffix}` }],
        },
      ],
      {
        responseMimeType: 'application/json',
        responseSchema: PRODUCT_SHEET_RESPONSE_SCHEMA,
        temperature: 0.15,
        timeoutMs: 35_000,
        label: 'ugcProductSheet',
        abortSignal: params.abortSignal,
        aiClient: params.aiClient,
        textConfig: {
          accountTier: params.accountTier ?? 'paid',
          task: 'ugc_analysis',
          settings,
        },
      },
    );

    const rawText = stripJsonFences(resp.text || '');
    try {
      const parsedJson = JSON.parse(rawText);
      const validated = UgcProductSheetSchema.parse(parsedJson);
      return {
        productSheet: validated,
        model,
      };
    } catch (err) {
      lastValidationErr = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw new Error(
    `UGC_PRODUCT_SHEET_INVALID: Failed to validate product sheet JSON after retries (${lastValidationErr?.message || 'unknown error'}).`,
  );
}

export function updateProductSheet(
  existing: UgcProductSheet,
  patch: Partial<UgcProductSheet>,
): UgcProductSheet {
  return UgcProductSheetSchema.parse({
    ...existing,
    ...patch,
  });
}
