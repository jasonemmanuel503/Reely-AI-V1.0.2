import crypto from 'node:crypto';
import type {
  UgcAdRecord,
  UgcAngleSource,
  UgcLightingOption,
  UgcProductSheet,
  UgcQaResult,
  UgcShotPlanItem,
} from '../../src/shared/types.ts';
import { getPriceMap, getVideoPricingSettings, refundCreditsToOriginalLots } from '../db.ts';
import { generateVisualImage } from '../imageGen.ts';
import { saveGeneratedImageToStorage } from '../store/supabaseStore.ts';
import { downloadBufferFromStorage, parseStorageRef } from '../supabase.ts';
import { getUgcKeyframeUnitCredits } from '../../src/shared/ugcPricing.ts';
import { compareToProduct, shouldAutoRetryQa, type QaImageInput } from './qa.ts';
import type { UgcRecipe } from './recipes/schema.ts';
import {
  deleteUgcAssetsByKind,
  listUgcAssets,
  replaceUgcAssetForShot,
  updateUgcAd,
} from './store.ts';

const LIGHTING_DESCRIPTIONS: Record<UgcLightingOption, string> = {
  clean_studio: 'crisp softbox commercial studio lighting on seamless neutral pedestal background',
  warm_lifestyle: 'warm natural golden-hour interior window light on organic stone and oak surface',
  dark_premium: 'moody dark matte slate pedestal with dramatic rim lighting and subtle specular glow',
  bright_outdoor: 'fresh bright architectural daylight with clean soft natural shadow depth',
};

function buildKeyframePrompt(params: {
  shot: UgcShotPlanItem;
  recipe: UgcRecipe;
  productSheet: UgcProductSheet;
  lighting: UgcLightingOption;
  userEditInstruction?: string;
  qaFixHint?: string;
}): string {
  const lightingDesc = LIGHTING_DESCRIPTIONS[params.lighting] ?? LIGHTING_DESCRIPTIONS.clean_studio;
  const parts = [
    `Commercial product showcase still photograph for "${params.productSheet.name_guess}" (${params.productSheet.suggested_category}).`,
    `Shot role: ${params.shot.role.replace(/_/g, ' ')}.`,
    params.shot.visual_prompt.trim(),
    `Lighting & environment: ${lightingDesc}.`,
    `Product fidelity: ${params.productSheet.shape_description}; colors ${params.productSheet.dominant_colors.join(', ')}; materials ${params.productSheet.materials.join(', ')}.`,
    `Visible markings: ${params.productSheet.visible_text_and_logos.join(', ') || 'none'}.`,
    `Quality cues: ${params.recipe.positive_fragments.join(', ')}.`,
    `Avoid strictly: ${params.recipe.negative_fragments.join(', ')}.`,
  ];

  if (params.userEditInstruction?.trim()) {
    parts.push(`Requested adjustment: ${params.userEditInstruction.trim()}.`);
  }
  if (params.qaFixHint?.trim()) {
    parts.push(`QA correction required: ${params.qaFixHint.trim()}.`);
  }

  return parts.join(' ');
}

async function downloadProductPhotoRefs(
  ugcId: string,
  userId: string,
  downloadBufferFn?: (ref: string) => Promise<Buffer>,
): Promise<{
  productRefs: Array<{ role?: string; mimeType: string; data: string }>;
  qaRefs: QaImageInput[];
  uploadedSlots: Set<string>;
}> {
  const assets = listUgcAssets(ugcId, userId).filter((a) => a.kind === 'product_photo');
  const productRefs: Array<{ role?: string; mimeType: string; data: string }> = [];
  const qaRefs: QaImageInput[] = [];
  const uploadedSlots = new Set<string>();

  for (const asset of assets.slice(0, 3)) {
    if (asset.slot) uploadedSlots.add(asset.slot.toLowerCase());
    if (asset.angle_source) uploadedSlots.add(asset.angle_source.toLowerCase());
    try {
      let buf: Buffer;
      let extHint = asset.storage_ref.toLowerCase();
      if (downloadBufferFn) {
        buf = await downloadBufferFn(asset.storage_ref);
      } else {
        const parsed = parseStorageRef(asset.storage_ref);
        if (!parsed) continue;
        const downloaded = await downloadBufferFromStorage(parsed.bucket, parsed.path);
        if (!downloaded) continue;
        buf = downloaded;
        extHint = parsed.path.toLowerCase();
      }
      const ext = extHint.endsWith('.png') ? 'image/png' : 'image/jpeg';
      productRefs.push({
        role: asset.slot || 'front',
        mimeType: ext,
        data: buf.toString('base64'),
      });
      qaRefs.push({ buffer: buf, mimeType: ext });
    } catch (err) {
      console.warn('[ugc:keyframes] failed downloading product reference:', asset.storage_ref, err);
    }
  }

  return { productRefs, qaRefs, uploadedSlots };
}

export interface KeyframeDeps {
  imageGenFn?: typeof generateVisualImage;
  qaFn?: typeof compareToProduct;
  downloadBufferFn?: (ref: string) => Promise<Buffer>;
  saveImageFn?: (storagePath: string, buf: Buffer, mimeType: string) => Promise<string>;
}

async function generateSingleKeyframeWithQa(params: {
  ugcAd: UgcAdRecord;
  recipe: UgcRecipe;
  shot: UgcShotPlanItem;
  productRefs: Array<{ role?: string; mimeType: string; data: string }>;
  qaRefs: QaImageInput[];
  uploadedSlots: Set<string>;
  perShotCreditsCharged: number;
  userEditInstruction?: string;
  deps?: KeyframeDeps;
  abortSignal?: AbortSignal;
}): Promise<{
  shot: UgcShotPlanItem;
  storageRef: string | null;
  qaResult: UgcQaResult | null;
  attempts: number;
  failedZeroUsable: boolean;
}> {
  const settings = getVideoPricingSettings();
  const maxAutoRetries = Math.max(0, settings.ugc_max_auto_retries);
  const imageGen = params.deps?.imageGenFn ?? generateVisualImage;
  const qaFn = params.deps?.qaFn ?? compareToProduct;

  const downloadCandidate = async (ref: string): Promise<Buffer> => {
    if (params.deps?.downloadBufferFn) return params.deps.downloadBufferFn(ref);
    const parsed = parseStorageRef(ref);
    if (!parsed) throw new Error(`INVALID_STORAGE_REF:${ref}`);
    const downloaded = await downloadBufferFromStorage(parsed.bucket, parsed.path);
    if (!downloaded) throw new Error(`UGC_STORAGE_MISSING:${ref}`);
    return downloaded;
  };

  let angleSource: UgcAngleSource = params.shot.angle_source ?? 'uploaded';
  if (params.shot.role === 'orbit_360' && !params.uploadedSlots.has('side')) {
    angleSource = 'ai_inferred';
  } else if (params.shot.role === 'macro_detail' && !params.uploadedSlots.has('detail') && params.uploadedSlots.size < 2) {
    angleSource = 'ai_inferred';
  }

  let bestStorageRef: string | null = null;
  let bestQa: UgcQaResult | null = null;
  let bestScore = -1;
  let qaFixHint = '';
  let attempts = 0;

  // 1 initial attempt + up to maxAutoRetries platform-paid QA retries
  const totalBudget = 1 + maxAutoRetries;

  for (let i = 0; i < totalBudget; i++) {
    attempts++;
    try {
      const prompt = buildKeyframePrompt({
        shot: params.shot,
        recipe: params.recipe,
        productSheet: params.ugcAd.product_sheet!,
        lighting: params.shot.lighting ?? params.ugcAd.lighting ?? 'clean_studio',
        userEditInstruction: params.userEditInstruction,
        qaFixHint,
      });

      const genRes = await imageGen({
        prompt,
        kind: 'scene_image',
        aspectRatio: '9:16',
        storagePrefix: `ugc/${params.ugcAd.id}/keyframes/shot_${params.shot.shot_index}`,
        bypassCache: i > 0 || Boolean(params.userEditInstruction),
        productReferences: params.productRefs,
        abortSignal: params.abortSignal,
      });

      let qaResult: UgcQaResult;
      if (params.qaRefs.length > 0) {
        const candBuf = await downloadCandidate(genRes.storageRef);
        qaResult = await qaFn({
          referenceImages: params.qaRefs,
          candidate: { kind: 'image', buffer: candBuf, mimeType: genRes.mimeType },
          productSheet: params.ugcAd.product_sheet!,
          abortSignal: params.abortSignal,
        });
      } else {
        qaResult = {
          status: 'qa_unavailable',
          score: null,
          pass: true,
          qaUnavailable: true,
          issues: ['No uploaded reference image to score against.'],
          fixHint: '',
          framesChecked: 1,
        };
      }

      const candidateScore = qaResult.score ?? (qaResult.pass ? 85 : 0);
      if (bestStorageRef === null || candidateScore >= bestScore) {
        bestStorageRef = genRes.storageRef;
        bestQa = qaResult;
        bestScore = candidateScore;
      }

      if (
        !shouldAutoRetryQa({
          qaResult,
          attemptsUsed: i,
          maxAutoRetries,
        })
      ) {
        break;
      }
      qaFixHint = qaResult.fixHint || qaResult.issues.join('; ');
    } catch (err) {
      console.warn(
        `[ugc:keyframes] shot ${params.shot.shot_index} attempt ${attempts} failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  if (!bestStorageRef) {
    return {
      shot: {
        ...params.shot,
        angle_source: angleSource,
        status: 'failed',
        keyframe_ref: null,
        qa_score: null,
        qa_result: null,
      },
      storageRef: null,
      qaResult: null,
      attempts,
      failedZeroUsable: true,
    };
  }

  replaceUgcAssetForShot({
    ugc_id: params.ugcAd.id,
    user_id: params.ugcAd.user_id,
    kind: 'keyframe',
    shot_index: params.shot.shot_index,
    storage_ref: bestStorageRef,
    qa_score: bestQa?.score ?? null,
    qa_json: bestQa,
    attempts,
    angle_source: angleSource,
    credits_charged: params.perShotCreditsCharged,
    credits_refunded: 0,
  });

  const updatedShot: UgcShotPlanItem = {
    ...params.shot,
    angle_source: angleSource,
    status: 'pending',
    keyframe_ref: bestStorageRef,
    qa_score: bestQa?.score ?? null,
    qa_result: bestQa,
  };

  return {
    shot: updatedShot,
    storageRef: bestStorageRef,
    qaResult: bestQa,
    attempts,
    failedZeroUsable: false,
  };
}

export async function generateAllUgcKeyframes(params: {
  ugcAd: UgcAdRecord;
  recipe: UgcRecipe;
  perShotCreditsCharged: number;
  reserveJobId: string;
  deps?: KeyframeDeps;
  abortSignal?: AbortSignal;
}): Promise<{
  ugcAd: UgcAdRecord;
  refundedCredits: number;
  failedShotIndexes: number[];
}> {
  if (!params.ugcAd.product_sheet) {
    throw new Error('UGC_PRODUCT_SHEET_REQUIRED');
  }
  const shots = (params.ugcAd.shots ?? []) as UgcShotPlanItem[];
  if (shots.length === 0) {
    throw new Error('UGC_SHOTS_REQUIRED');
  }

  const { productRefs, qaRefs, uploadedSlots } = await downloadProductPhotoRefs(
    params.ugcAd.id,
    params.ugcAd.user_id,
    params.deps?.downloadBufferFn,
  );

  const nextShots: UgcShotPlanItem[] = [];
  const failedShotIndexes: number[] = [];

  for (const shot of shots) {
    const res = await generateSingleKeyframeWithQa({
      ugcAd: params.ugcAd,
      recipe: params.recipe,
      shot,
      productRefs,
      qaRefs,
      uploadedSlots,
      perShotCreditsCharged: params.perShotCreditsCharged,
      deps: params.deps,
      abortSignal: params.abortSignal,
    });
    nextShots.push(res.shot);
    if (res.failedZeroUsable) {
      failedShotIndexes.push(shot.shot_index);
    }
  }

  // Refund keyframe credits ONLY for shots that ended with zero usable image after all retries (Decision 1)
  let refundedCredits = 0;
  if (failedShotIndexes.length > 0 && params.perShotCreditsCharged > 0) {
    const refundAmt = failedShotIndexes.length * params.perShotCreditsCharged;
    const refRes = refundCreditsToOriginalLots({
      userId: params.ugcAd.user_id,
      amount: refundAmt,
      projectId: params.ugcAd.project_id ?? params.ugcAd.id,
      jobId: params.reserveJobId,
      meta: {
        reason: 'ugc_keyframe_zero_usable_image',
        ugc_id: params.ugcAd.id,
        failed_shots: failedShotIndexes,
      },
    });
    refundedCredits = refRes.refunded;
  }

  const allUsable = failedShotIndexes.length === 0;
  const updated = updateUgcAd(params.ugcAd.id, params.ugcAd.user_id, {
    shots: nextShots,
    stage: allUsable ? 'keyframes_ready' : params.ugcAd.stage,
    status: allUsable ? 'keyframes_ready' : 'partial_keyframes',
  });

  return {
    ugcAd: updated!,
    refundedCredits,
    failedShotIndexes,
  };
}

export async function regenerateOrReplaceUgcKeyframe(params: {
  ugcAd: UgcAdRecord;
  recipe: UgcRecipe;
  shotIndex: number;
  perShotCreditsCharged: number;
  reserveJobId?: string | null;
  editPrompt?: string;
  replacementImage?: { buffer: Buffer; mimeType: string };
  deps?: KeyframeDeps;
  abortSignal?: AbortSignal;
}): Promise<{
  ugcAd: UgcAdRecord;
  shot: UgcShotPlanItem;
  refundedCredits: number;
}> {
  if (!params.ugcAd.product_sheet) {
    throw new Error('UGC_PRODUCT_SHEET_REQUIRED');
  }
  const shots = ([...(params.ugcAd.shots ?? [])] as UgcShotPlanItem[]).sort(
    (a, b) => a.shot_index - b.shot_index,
  );
  const idx = shots.findIndex((s) => s.shot_index === params.shotIndex);
  if (idx < 0) {
    throw new Error('UGC_SHOT_NOT_FOUND');
  }
  const targetShot = shots[idx];

  const { productRefs, qaRefs, uploadedSlots } = await downloadProductPhotoRefs(
    params.ugcAd.id,
    params.ugcAd.user_id,
    params.deps?.downloadBufferFn,
  );

  // Path A: User replaced keyframe directly with an uploaded photo
  if (params.replacementImage) {
    const ext = params.replacementImage.mimeType.includes('png') ? 'png' : 'jpg';
    const saveImg = params.deps?.saveImageFn ?? saveGeneratedImageToStorage;
    const storageRef = await saveImg(
      `ugc/${params.ugcAd.id}/keyframes/custom_shot_${params.shotIndex}_${crypto.randomUUID().slice(0, 8)}.${ext}`,
      params.replacementImage.buffer,
      params.replacementImage.mimeType,
    );

    const qaFn = params.deps?.qaFn ?? compareToProduct;
    const qaResult =
      qaRefs.length > 0
        ? await qaFn({
            referenceImages: qaRefs,
            candidate: {
              kind: 'image',
              buffer: params.replacementImage.buffer,
              mimeType: params.replacementImage.mimeType,
            },
            productSheet: params.ugcAd.product_sheet,
            abortSignal: params.abortSignal,
          })
        : null;

    replaceUgcAssetForShot({
      ugc_id: params.ugcAd.id,
      user_id: params.ugcAd.user_id,
      kind: 'keyframe',
      shot_index: params.shotIndex,
      storage_ref: storageRef,
      qa_score: qaResult?.score ?? 100,
      qa_json: qaResult,
      attempts: 1,
      angle_source: 'uploaded',
      credits_charged: 0,
      credits_refunded: 0,
    });

    const updatedShot: UgcShotPlanItem = {
      ...targetShot,
      keyframe_ref: storageRef,
      angle_source: 'uploaded',
      qa_score: qaResult?.score ?? 100,
      qa_result: qaResult,
    };
    shots[idx] = updatedShot;

    const updated = updateUgcAd(params.ugcAd.id, params.ugcAd.user_id, {
      shots,
      stage: 'keyframes_ready',
    });

    return { ugcAd: updated!, shot: updatedShot, refundedCredits: 0 };
  }

  // Path B: AI regenerate (optionally with edited prompt)
  const editedShot: UgcShotPlanItem = params.editPrompt?.trim()
    ? { ...targetShot, visual_prompt: params.editPrompt.trim() }
    : targetShot;

  const res = await generateSingleKeyframeWithQa({
    ugcAd: params.ugcAd,
    recipe: params.recipe,
    shot: editedShot,
    productRefs,
    qaRefs,
    uploadedSlots,
    perShotCreditsCharged: params.perShotCreditsCharged,
    userEditInstruction: params.editPrompt,
    deps: params.deps,
    abortSignal: params.abortSignal,
  });

  let refundedCredits = 0;
  if (res.failedZeroUsable && params.perShotCreditsCharged > 0 && params.reserveJobId) {
    const refRes = refundCreditsToOriginalLots({
      userId: params.ugcAd.user_id,
      amount: params.perShotCreditsCharged,
      projectId: params.ugcAd.project_id ?? params.ugcAd.id,
      jobId: params.reserveJobId,
      meta: {
        reason: 'ugc_keyframe_regen_zero_usable_image',
        ugc_id: params.ugcAd.id,
        shot_index: params.shotIndex,
      },
    });
    refundedCredits = refRes.refunded;
  }

  shots[idx] = res.shot;
  const updated = updateUgcAd(params.ugcAd.id, params.ugcAd.user_id, {
    shots,
  });

  return {
    ugcAd: updated!,
    shot: res.shot,
    refundedCredits,
  };
}

export function invalidateUgcKeyframes(ugcId: string, userId: string): UgcAdRecord | null {
  deleteUgcAssetsByKind(ugcId, userId, 'keyframe');
  const existing = listUgcAssets(ugcId, userId);
  void existing;
  return updateUgcAd(ugcId, userId, {
    shots: [],
    stage: 'product_ready',
    status: 'product_ready',
  });
}

export function computeKeyframeBatchReserveCredits(shotCount: number): {
  perShotCredits: number;
  totalCredits: number;
} {
  const settings = getVideoPricingSettings();
  const prices = getPriceMap();
  const unit = getUgcKeyframeUnitCredits(prices);
  const perShotCredits = Math.max(1, Math.ceil(unit * Math.max(1, settings.ugc_retry_buffer_image)));
  return {
    perShotCredits,
    totalCredits: perShotCredits * Math.max(1, shotCount),
  };
}
