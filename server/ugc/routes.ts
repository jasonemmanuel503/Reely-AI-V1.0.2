import crypto from 'node:crypto';
import type { Express, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import {
  UGC_AD_TYPES,
  UGC_CAMERA_MOVES,
  UGC_CATEGORIES,
  UGC_LIGHTING_OPTIONS,
  type UgcAdBrief,
  type UgcAdCopyData,
  type UgcAdRecord,
  type UgcAudioConfig,
  type UgcCategoryId,
  type UgcConceptItem,
  type UgcLightingOption,
  type UgcOverlaySpec,
  type UgcProductSheet,
  type UgcScriptData,
  type UgcShotPlanItem,
  type UpgradeReason,
} from '../../src/shared/types.ts';
import {
  buildPublicUgcCatalog,
  quoteUgcAd,
  sanitizeUgcQuoteForClient,
  UGC_FREE_CONCEPT_REGENS,
} from '../../src/shared/ugcPricing.ts';
import {
  getAccountTier,
  VIDEO_TIERS,
  type VideoTier,
} from '../../src/shared/videoPricing.ts';
import {
  db,
  getPriceMap,
  getUserCreditBalance,
  getVideoPricingSettings,
  recordVideoCostLedgerEntry,
  refundCreditsToOriginalLots,
  reserveCredits,
} from '../db.ts';
import {
  getMusicTrackById,
  getUploadRow,
  listMusicTracksForUser,
} from '../store/supabaseStore.ts';
import {
  deleteStorageObjects,
  downloadBufferFromStorage,
  parseStorageRef,
  SupabaseNotConfiguredError,
} from '../supabase.ts';
import { safeResolveMediaUrl } from '../store/sqliteStore.ts';
import { markCreationDraftConverted } from '../store/creationDraftsStore.ts';
import {
  computeKeyframeBatchReserveCredits,
  generateAllUgcKeyframes,
  invalidateUgcKeyframes,
  regenerateOrReplaceUgcKeyframe,
  type KeyframeDeps,
} from './keyframes.ts';
import { moderateUgcProduct } from './moderation.ts';
import { pickAdMusic } from './music.ts';
import { requestStopUgcJob, runGenerateUgcJob, type UgcPipelineDeps } from './pipeline.ts';
import { generateUgcConcepts, generateUgcScriptAndPlan } from './planner.ts';
import { extractProductSheetFromPhotos, UgcProductSheetSchema } from './productSheet.ts';
import {
  getUgcRecipeByCategory,
  getUgcRecipeById,
  listUgcRecipeSummaries,
  setUgcRecipeEnabled,
} from './recipes/index.ts';
import {
  createUgcAd,
  deleteUgcAd,
  deleteUgcAssetsByKind,
  getUgcAdById,
  getUgcAdByProjectId,
  getUgcAnalysisUsageToday,
  getUgcBrandKit,
  getUgcIdempotencyResult,
  incrementUgcAnalysisUsageToday,
  listUgcAdsForUser,
  listUgcAssets,
  saveUgcIdempotencyResult,
  updateUgcAd,
  upsertUgcAsset,
  upsertUgcBrandKit,
} from './store.ts';

export interface UgcRouteUser {
  id: string;
  email: string;
  display_name: string;
  role: 'user' | 'admin';
}

export interface UgcRouteHandlersDeps {
  requireAuth: RequestHandler;
  requireAdmin: RequestHandler;
  writeAudit: (
    actorId: string,
    action: string,
    targetType: string,
    targetId: string,
    reason: string,
    meta?: Record<string, unknown>,
  ) => void;
  plannerOps?: {
    extractSheetFn?: typeof extractProductSheetFromPhotos;
    moderateFn?: typeof moderateUgcProduct;
    conceptsFn?: typeof generateUgcConcepts;
    scriptPlanFn?: typeof generateUgcScriptAndPlan;
  };
  keyframeDeps?: KeyframeDeps;
  pipelineDeps?: UgcPipelineDeps;
  downloadBufferFn?: (ref: string) => Promise<Buffer>;
  uploadOps?: {
    getUploadRowFn?: typeof getUploadRow;
    listMusicTracksFn?: typeof listMusicTracksForUser;
    getMusicTrackByIdFn?: typeof getMusicTrackById;
  };
}

function getReqUser(req: Request): UgcRouteUser {
  return (req as Request & { user: UgcRouteUser }).user;
}

function canUserAccessUgc(user: UgcRouteUser): boolean {
  const settings = getVideoPricingSettings();
  return Boolean(settings.ugc_enabled) || user.role === 'admin';
}

function isPaidAccount(userId: string): boolean {
  const bal = getUserCreditBalance(userId);
  return getAccountTier(bal) === 'paid';
}

async function defaultDownloadStorage(ref: string): Promise<Buffer> {
  const parsed = parseStorageRef(ref);
  if (parsed) {
    const buf = await downloadBufferFromStorage(parsed.bucket, parsed.path);
    if (!buf) throw new Error(`UGC_STORAGE_MISSING:${ref}`);
    return buf;
  }
  const res = await fetch(ref, { signal: AbortSignal.timeout(25_000) });
  if (!res.ok) throw new Error(`UGC_STORAGE_FETCH_${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function hydrateUgcAdPayload(ad: UgcAdRecord, userId: string) {
  const assets = listUgcAssets(ad.id, userId);
  const resolvedAssets = await Promise.all(
    assets.map(async (a) => ({
      ...a,
      url: await safeResolveMediaUrl(a.storage_ref),
    })),
  );

  const rawShots = (ad.shots ?? []) as UgcShotPlanItem[];
  const hydratedShots = await Promise.all(
    rawShots.map(async (shot) => {
      const kfAsset = resolvedAssets.find(
        (a) => a.kind === 'keyframe' && a.shot_index === shot.shot_index,
      );
      const clipAsset = resolvedAssets.find(
        (a) => a.kind === 'clip' && a.shot_index === shot.shot_index,
      );
      const keyframeRef = shot.keyframe_ref || kfAsset?.storage_ref || null;
      const clipRef = shot.clip_ref || clipAsset?.storage_ref || null;
      return {
        ...shot,
        keyframe_ref: keyframeRef,
        keyframe_url: kfAsset?.url || (keyframeRef ? await safeResolveMediaUrl(keyframeRef) : null),
        clip_ref: clipRef,
        clip_url: clipAsset?.url || (clipRef ? await safeResolveMediaUrl(clipRef) : null),
      };
    }),
  );

  const outputs = ad.outputs
    ? {
        ...ad.outputs,
        master_9_16_url: ad.outputs.master_9_16_ref
          ? await safeResolveMediaUrl(ad.outputs.master_9_16_ref)
          : null,
        feed_4_5_url: ad.outputs.feed_4_5_ref
          ? await safeResolveMediaUrl(ad.outputs.feed_4_5_ref)
          : null,
        square_1_1_url: ad.outputs.square_1_1_ref
          ? await safeResolveMediaUrl(ad.outputs.square_1_1_ref)
          : null,
      }
    : null;

  const brandKit = getUgcBrandKit(userId);
  const resolvedLogoUrl = brandKit?.logo_ref
    ? await safeResolveMediaUrl(brandKit.logo_ref)
    : null;

  const jobRow = ad.produce_job_id
    ? (db
        .prepare('SELECT id, project_id, status, current_step, message_key, progress_pct, error_key, error, updated_at FROM jobs WHERE id = ?')
        .get(ad.produce_job_id) as Record<string, unknown> | undefined)
    : undefined;

  const sanitizedQuote = ad.quote
    ? sanitizeUgcQuoteForClient(ad.quote as unknown as ReturnType<typeof quoteUgcAd>)
    : null;

  return {
    ad: {
      ...ad,
      shots: hydratedShots,
      outputs,
      quote: sanitizedQuote,
    },
    assets: resolvedAssets,
    brand_kit: brandKit
      ? {
          ...brandKit,
          logo_url: resolvedLogoUrl,
        }
      : null,
    job: jobRow ?? null,
  };
}

function sendPaidOnlyError(res: Response) {
  const reason: UpgradeReason = 'ugc_paid_only';
  return res.status(402).json({
    code: 'UGC_PAID_ONLY',
    reason,
    error: 'UGC Ads Studio is available exclusively on paid credit plans and packs.',
  });
}

function sendInsufficientCreditsError(res: Response, required: number, available: number) {
  const reason: UpgradeReason = 'ugc_insufficient';
  return res.status(402).json({
    code: 'UGC_INSUFFICIENT_CREDITS',
    reason,
    required,
    available,
    shortfall: Math.max(1, required - available),
    error: `Need ${required} credits (you have ${available}).`,
  });
}

function getActiveUgcJobCount(userId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) as c
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       WHERE p.user_id = ? AND p.project_kind = 'ugc' AND j.status IN ('queued', 'running', 'stopping')`,
    )
    .get(userId) as { c?: number } | undefined;
  return Number(row?.c ?? 0);
}

function sendUgcAsyncRouteError(
  res: Response,
  logTag: string,
  err: unknown,
  fallbackError: string,
) {
  if (err instanceof SupabaseNotConfiguredError) {
    return res.status(503).json({
      code: 'SUPABASE_NOT_CONFIGURED',
      errorKey: 'errors.supabaseNotConfigured',
      missing: err.missing,
      error: err.message,
    });
  }
  console.error(`[${logTag}]`, err);
  if (res.headersSent) return;
  return res.status(500).json({
    error: fallbackError,
    errorKey: 'pipeline.errorGeneric',
  });
}

function withUgcErrorBoundary(
  logTag: string,
  fallbackError: string,
  handler: (req: Request, res: Response) => Promise<unknown>,
): RequestHandler {
  return (req, res) => {
    void handler(req, res).catch((err) => {
      sendUgcAsyncRouteError(res, logTag, err, fallbackError);
    });
  };
}

export function registerUgcRoutes(app: Express, deps: UgcRouteHandlersDeps): void {
  const { requireAuth, requireAdmin, writeAudit } = deps;
  const downloadBuf = deps.downloadBufferFn ?? defaultDownloadStorage;
  const getUploadRowFn = deps.uploadOps?.getUploadRowFn ?? getUploadRow;
  const listMusicTracksFn = deps.uploadOps?.listMusicTracksFn ?? listMusicTracksForUser;
  const getMusicTrackByIdFn = deps.uploadOps?.getMusicTrackByIdFn ?? getMusicTrackById;

  // -------------------------------------------------------------------
  // Catalog, Music Suggestions & Quote Preview
  // -------------------------------------------------------------------
  app.get('/api/ugc/catalog', requireAuth, (req, res) => {
    const user = getReqUser(req);
    const settings = getVideoPricingSettings();
    const recipes = listUgcRecipeSummaries();
    const catalog = buildPublicUgcCatalog({
      settings,
      categories: recipes.map((r) => ({
        id: r.category,
        recipe_id: r.id,
        recipe_version: r.version,
        enabled: r.enabled,
        duration_options: r.duration_options,
        lighting_options: r.lighting_options,
        music_mood_tags: r.music_mood_tags,
      })),
    });
    const kit = getUgcBrandKit(user.id);
    const bal = getUserCreditBalance(user.id);
    res.json({
      catalog,
      accessible: Boolean(settings.ugc_enabled) || user.role === 'admin',
      is_paid_account: getAccountTier(bal) === 'paid',
      brand_kit: kit,
      analyses_used_today: getUgcAnalysisUsageToday(user.id),
    });
  });

  app.get('/api/ugc/music/suggestions', requireAuth, async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    const mood = typeof req.query.mood === 'string' ? req.query.mood.trim() : '';
    const durationS = req.query.durationS ? Number(req.query.durationS) : 15;
    try {
      const tracks = await listMusicTracksFn(null);
      const adSafePool = tracks.filter(
        (t) => t.active && t.source === 'library' && t.ad_safe === true,
      );
      if (adSafePool.length === 0) {
        return res.json({
          tracks: [],
          notice:
            'No library track is currently marked ad-safe for commercial ads. You can proceed with voiceover & SFX only.',
        });
      }
      const picked: typeof adSafePool = [];
      let remaining = [...adSafePool];
      for (let i = 0; i < 3 && remaining.length > 0; i++) {
        const resPick = await pickAdMusic({
          mood: mood || undefined,
          durationS,
          tracks: remaining,
        });
        if (!resPick.track) break;
        picked.push(resPick.track);
        remaining = remaining.filter((t) => t.id !== resPick.track!.id);
      }
      const hydrated = await Promise.all(
        picked.map(async (t) => ({
          ...t,
          audio_url: t.storage_path
            ? await safeResolveMediaUrl(`storage://music/${t.storage_path}`)
            : t.audio_url,
        })),
      );
      res.json({ tracks: hydrated, notice: null });
    } catch (err) {
      console.error('[ugc:music]', err);
      res.status(500).json({ error: 'Could not load ad-safe music suggestions.' });
    }
  });

  app.post('/api/ugc/quote', requireAuth, (req, res) => {
    const schema = z.object({
      tier: z.enum(VIDEO_TIERS).default('standard'),
      duration_seconds: z.number().int().min(10).max(60).default(15),
      shot_durations: z.array(z.number().int().min(3).max(8)).optional(),
      shot_count: z.number().int().min(1).max(10).optional(),
      voice_provider: z.enum(['gemini', 'eleven_v3']).default('gemini'),
      narration_characters: z.number().int().min(0).max(3000).optional(),
      sfx_enabled: z.boolean().default(false),
      include_plan_fee: z.boolean().optional(),
      include_keyframes: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid UGC quote parameters.' });
    }
    const settings = getVideoPricingSettings();
    const prices = getPriceMap();
    const fullQuote = quoteUgcAd({
      tier: parsed.data.tier,
      durationSeconds: parsed.data.duration_seconds,
      shotDurations: parsed.data.shot_durations,
      shotCount: parsed.data.shot_count,
      voiceProvider: parsed.data.voice_provider,
      narrationCharacters: parsed.data.narration_characters,
      sfxEnabled: parsed.data.sfx_enabled,
      includePlanFee: parsed.data.include_plan_fee,
      includeKeyframes: parsed.data.include_keyframes,
      settings,
      prices,
    });
    res.json({ quote: sanitizeUgcQuoteForClient(fullQuote) });
  });

  // -------------------------------------------------------------------
  // CRUD: List, Create, Get, Delete
  // -------------------------------------------------------------------
  app.get('/api/ugc/ads', requireAuth, withUgcErrorBoundary('ugc:list', 'Could not load UGC ads.', async (req, res) => {
    const user = getReqUser(req);
    const list = listUgcAdsForUser(user.id);
    const hydrated = await Promise.all(
      list.map(async (ad) => {
        const assets = listUgcAssets(ad.id, user.id);
        const thumbAsset =
          assets.find((a) => a.kind === 'keyframe') ??
          assets.find((a) => a.kind === 'product_photo');
        const thumbUrl = thumbAsset ? await safeResolveMediaUrl(thumbAsset.storage_ref) : '';
        return {
          ...ad,
          thumbnail_url: thumbUrl,
          quote: ad.quote
            ? sanitizeUgcQuoteForClient(ad.quote as unknown as ReturnType<typeof quoteUgcAd>)
            : null,
        };
      }),
    );
    res.json({ ads: hydrated });
  }));

  app.get('/api/ugc/ads/:id', requireAuth, withUgcErrorBoundary('ugc:get', 'Could not load UGC ad.', async (req, res) => {
    const user = getReqUser(req);
    const ad =
      getUgcAdById(req.params.id, user.id) ??
      getUgcAdByProjectId(req.params.id, user.id);
    if (!ad) {
      return res.status(404).json({ error: 'UGC ad not found.' });
    }
    const payload = await hydrateUgcAdPayload(ad, user.id);
    res.json(payload);
  }));

  app.post('/api/ugc/ads', requireAuth, withUgcErrorBoundary('ugc:create', 'Could not create UGC ad.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }

    const schema = z.object({
      request_id: z.string().trim().min(1).max(120).optional(),
      category: z.enum(UGC_CATEGORIES),
      language: z.enum(['en', 'fr']).default('en'),
      ad_type: z.enum(UGC_AD_TYPES).default('product_showcase'),
      duration_seconds: z.union([z.literal(15), z.literal(20), z.literal(30)]).default(15),
      lighting: z.enum(UGC_LIGHTING_OPTIONS).default('clean_studio'),
      tier: z.enum(VIDEO_TIERS).default('standard'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid UGC ad configuration.' });
    }

    if (parsed.data.ad_type !== 'product_showcase') {
      return res.status(400).json({
        code: 'UGC_AD_TYPE_COMING_SOON',
        error: 'Only Product Showcase is available right now. In-Use Demo and Presenter are coming soon.',
      });
    }

    if (parsed.data.request_id) {
      const cached = getUgcIdempotencyResult(user.id, 'create_ad', parsed.data.request_id);
      if (cached) return res.json(cached);
    }

    const recipe = getUgcRecipeByCategory(parsed.data.category);
    if (!recipe || !recipe.enabled) {
      return res.status(400).json({
        code: 'UGC_RECIPE_DISABLED',
        error: 'Selected category recipe is currently unavailable.',
      });
    }

    const ad = createUgcAd({
      user_id: user.id,
      category: parsed.data.category,
      language: parsed.data.language,
      ad_type: 'product_showcase',
      platform: 'meta_reels',
      recipe_id: recipe.id,
      recipe_version: recipe.version,
      duration_seconds: parsed.data.duration_seconds,
      lighting: parsed.data.lighting,
      tier: parsed.data.tier,
      request_id: parsed.data.request_id ?? null,
    });

    const payload = await hydrateUgcAdPayload(ad, user.id);
    if (parsed.data.request_id) {
      saveUgcIdempotencyResult(user.id, 'create_ad', parsed.data.request_id, payload);
    }
    res.status(201).json(payload);
  }));

  app.delete('/api/ugc/ads/:id', requireAuth, withUgcErrorBoundary('ugc:delete', 'Could not delete UGC ad.', async (req, res) => {
    const user = getReqUser(req);
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) {
      return res.status(404).json({ error: 'UGC ad not found.' });
    }
    if (ad.produce_job_id) {
      const jobRow = db
        .prepare('SELECT status FROM jobs WHERE id = ?')
        .get(ad.produce_job_id) as { status: string } | undefined;
      if (jobRow && ['queued', 'running', 'stopping'].includes(jobRow.status)) {
        return res.status(409).json({ error: 'Stop active generation before deleting this ad.' });
      }
    }

    const refs = listUgcAssets(ad.id, user.id).map((a) => a.storage_ref);
    if (refs.length > 0) {
      await deleteStorageObjects(refs).catch(() => undefined);
    }
    deleteUgcAd(ad.id, user.id);
    res.json({ ok: true });
  }));

  // -------------------------------------------------------------------
  // Photos & Brand Kit Attachment
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/photos', requireAuth, withUgcErrorBoundary('ugc:photos', 'Could not attach product photo.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });

    const schema = z.object({
      slot: z.enum(['front', 'side', 'detail', 'logo']),
      upload_id: z.string().trim().min(1),
      rights_confirmed: z.boolean(),
      primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      secondary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid photo attachment payload.' });
    }
    if (!parsed.data.rights_confirmed) {
      return res.status(400).json({
        code: 'VIDEO_IMAGE_CONSENT_REQUIRED',
        error: 'You must confirm product & commercial rights first.',
      });
    }

    const upload = await getUploadRowFn(parsed.data.upload_id, user.id);
    if (!upload || upload.status !== 'ready' || upload.kind !== 'image') {
      return res.status(400).json({ error: 'Uploaded photo is invalid or not verified.' });
    }
    if (!upload.rights_confirmed) {
      return res.status(400).json({
        code: 'VIDEO_IMAGE_CONSENT_REQUIRED',
        error: 'Upload was not confirmed with rights.',
      });
    }

    const storageRef = `storage://${upload.storage_bucket}/${upload.storage_path}`;
    const existingAssets = listUgcAssets(ad.id, user.id);

    if (parsed.data.slot === 'logo') {
      const existingLogo = existingAssets.find((a) => a.kind === 'logo');
      upsertUgcAsset({
        id: existingLogo?.id,
        ugc_id: ad.id,
        user_id: user.id,
        kind: 'logo',
        slot: 'logo',
        storage_ref: storageRef,
      });
      const prevKit = getUgcBrandKit(user.id);
      upsertUgcBrandKit({
        user_id: user.id,
        logo_ref: storageRef,
        primary_color: parsed.data.primary_color || prevKit?.primary_color || '#111827',
        secondary_color: parsed.data.secondary_color || prevKit?.secondary_color || '#F59E0B',
      });
    } else {
      const settings = getVideoPricingSettings();
      const existingPhotos = existingAssets.filter((a) => a.kind === 'product_photo');
      const sameSlot = existingPhotos.find((a) => a.slot === parsed.data.slot);
      if (!sameSlot && existingPhotos.length >= settings.ugc_max_photos) {
        return res.status(400).json({
          error: `Maximum of ${settings.ugc_max_photos} product photos allowed.`,
        });
      }
      upsertUgcAsset({
        id: sameSlot?.id,
        ugc_id: ad.id,
        user_id: user.id,
        kind: 'product_photo',
        slot: parsed.data.slot,
        storage_ref: storageRef,
        angle_source: 'uploaded',
      });
      if (parsed.data.primary_color || parsed.data.secondary_color) {
        const prevKit = getUgcBrandKit(user.id);
        upsertUgcBrandKit({
          user_id: user.id,
          logo_ref: prevKit?.logo_ref ?? null,
          primary_color: parsed.data.primary_color || prevKit?.primary_color || '#111827',
          secondary_color: parsed.data.secondary_color || prevKit?.secondary_color || '#F59E0B',
        });
      }
    }

    updateUgcAd(ad.id, user.id, {
      rights_confirmed_at: ad.rights_confirmed_at ?? new Date().toISOString(),
    });

    // Invalidate downstream keyframes whenever product photos change
    if ((ad.shots ?? []).length > 0 && parsed.data.slot !== 'logo') {
      invalidateUgcKeyframes(ad.id, user.id);
    }

    const updated = getUgcAdById(ad.id, user.id)!;
    res.json(await hydrateUgcAdPayload(updated, user.id));
  }));

  // -------------------------------------------------------------------
  // Analyze Photos -> Product Sheet + Moderation (daily limit, fail-closed)
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/analyze', requireAuth, withUgcErrorBoundary('ugc:analyze', 'Could not analyze product photos. Please try again.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });

    const schema = z.object({
      request_id: z.string().trim().min(1).max(120).optional(),
      product_name: z.string().trim().min(1).max(120),
      key_claims: z.array(z.string().trim().min(1).max(160)).min(1).max(5),
      price_text: z.string().trim().max(80).optional(),
      offer_text: z.string().trim().max(120).optional(),
      contact_text: z.string().trim().max(120).optional(),
      cta_text: z.string().trim().max(80).optional(),
      brand_name: z.string().trim().max(100).optional(),
      primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      secondary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      rights_confirmed: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Please provide product name and key benefits.' });
    }
    if (!parsed.data.rights_confirmed) {
      return res.status(400).json({
        code: 'VIDEO_IMAGE_CONSENT_REQUIRED',
        error: 'You must confirm product rights before analysis.',
      });
    }

    if (parsed.data.request_id) {
      const cached = getUgcIdempotencyResult(user.id, `analyze:${ad.id}`, parsed.data.request_id);
      if (cached) return res.json(cached);
    }

    const settings = getVideoPricingSettings();
    const usedToday = getUgcAnalysisUsageToday(user.id);
    if (usedToday >= settings.ugc_analyses_per_user_per_day) {
      return res.status(429).json({
        code: 'UGC_DAILY_ANALYSIS_CAP',
        error: `Daily limit of ${settings.ugc_analyses_per_user_per_day} product analyses reached. Try again tomorrow.`,
      });
    }

    const photoAssets = listUgcAssets(ad.id, user.id).filter((a) => a.kind === 'product_photo');
    if (photoAssets.length === 0) {
      return res.status(400).json({ error: 'Upload at least 1 product photo before analyzing.' });
    }

    // Save brand colors if sent
    if (parsed.data.primary_color || parsed.data.secondary_color) {
      const prevKit = getUgcBrandKit(user.id);
      upsertUgcBrandKit({
        user_id: user.id,
        logo_ref: prevKit?.logo_ref ?? null,
        primary_color: parsed.data.primary_color || prevKit?.primary_color || '#111827',
        secondary_color: parsed.data.secondary_color || prevKit?.secondary_color || '#F59E0B',
      });
    }

    const photoInputs: Array<{ buffer: Buffer; mimeType: string }> = [];
    for (const a of photoAssets.slice(0, settings.ugc_max_photos)) {
      const buffer = await downloadBuf(a.storage_ref);
      const mimeType = a.storage_ref.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
      photoInputs.push({ buffer, mimeType });
    }

    const extractFn = deps.plannerOps?.extractSheetFn ?? extractProductSheetFromPhotos;
    const { productSheet } = await extractFn({
      photos: photoInputs,
      language: ad.language,
      categoryHint: ad.category,
      accountTier: 'paid',
      textSettings: settings,
      maxPhotos: settings.ugc_max_photos,
    });

    const brief: UgcAdBrief = {
      product_name: parsed.data.product_name,
      key_claims: parsed.data.key_claims,
      price_text: parsed.data.price_text ?? '',
      offer_text: parsed.data.offer_text ?? '',
      contact_text: parsed.data.contact_text ?? '',
      cta_text: parsed.data.cta_text ?? '',
      brand_name: parsed.data.brand_name ?? parsed.data.product_name,
    };

    const moderateFn = deps.plannerOps?.moderateFn ?? moderateUgcProduct;
    const moderation = await moderateFn(productSheet, brief);
    if (!moderation.allowed) {
      return res.status(400).json({
        code: moderation.failClosedReason ? 'UGC_MODERATION_UNAVAILABLE' : 'UGC_CONTENT_BLOCKED',
        moderation,
        error: moderation.blockedReason || 'Product blocked by ad safety guidelines.',
      });
    }

    incrementUgcAnalysisUsageToday(user.id);

    const updated = updateUgcAd(ad.id, user.id, {
      product_sheet: productSheet,
      brief,
      rights_confirmed_at: ad.rights_confirmed_at ?? new Date().toISOString(),
      stage: 'product_ready',
      status: 'product_ready',
    })!;

    const response = {
      ...(await hydrateUgcAdPayload(updated, user.id)),
      moderation,
    };
    if (parsed.data.request_id) {
      saveUgcIdempotencyResult(user.id, `analyze:${ad.id}`, parsed.data.request_id, response);
    }
    res.json(response);
  }));

  // -------------------------------------------------------------------
  // Edit Product Sheet & Brief (invalidates keyframes on sheet change)
  // -------------------------------------------------------------------
  app.patch('/api/ugc/ads/:id/sheet', requireAuth, withUgcErrorBoundary('ugc:sheet', 'Could not save product sheet edits.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });

    const schema = z.object({
      product_sheet: UgcProductSheetSchema.partial().optional(),
      brief: z
        .object({
          product_name: z.string().trim().min(1).max(120).optional(),
          offer_text: z.string().trim().max(120).optional(),
          price_text: z.string().trim().max(80).optional(),
          cta_text: z.string().trim().max(80).optional(),
          contact_text: z.string().trim().max(120).optional(),
          brand_name: z.string().trim().max(100).optional(),
          key_claims: z.array(z.string().trim().min(1).max(160)).max(5).optional(),
        })
        .optional(),
      duration_seconds: z.union([z.literal(15), z.literal(20), z.literal(30)]).optional(),
      lighting: z.enum(UGC_LIGHTING_OPTIONS).optional(),
      language: z.enum(['en', 'fr']).optional(),
      primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      secondary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid product sheet edit payload.' });
    }

    let nextSheet: UgcProductSheet | null = ad.product_sheet;
    if (ad.product_sheet && parsed.data.product_sheet) {
      const sheetCheck = UgcProductSheetSchema.safeParse({
        ...ad.product_sheet,
        ...parsed.data.product_sheet,
      });
      if (!sheetCheck.success) {
        return res.status(400).json({ error: 'Invalid product sheet field values.' });
      }
      nextSheet = sheetCheck.data;
    }

    const nextBrief: UgcAdBrief = {
      ...(ad.brief ?? {}),
      ...(parsed.data.brief ?? {}),
    };

    if (nextSheet) {
      const moderateFn = deps.plannerOps?.moderateFn ?? moderateUgcProduct;
      const moderation = await moderateFn(nextSheet, nextBrief);
      if (!moderation.allowed) {
        return res.status(400).json({
          code: moderation.failClosedReason ? 'UGC_MODERATION_UNAVAILABLE' : 'UGC_CONTENT_BLOCKED',
          moderation,
          error: moderation.blockedReason || 'Product edit blocked by ad safety guidelines.',
        });
      }
    }

    if (parsed.data.primary_color || parsed.data.secondary_color) {
      const prevKit = getUgcBrandKit(user.id);
      upsertUgcBrandKit({
        user_id: user.id,
        logo_ref: prevKit?.logo_ref ?? null,
        primary_color: parsed.data.primary_color || prevKit?.primary_color || '#111827',
        secondary_color: parsed.data.secondary_color || prevKit?.secondary_color || '#F59E0B',
      });
    }

    // Invalidate keyframes if product sheet changed
    if (parsed.data.product_sheet && (ad.shots ?? []).length > 0) {
      invalidateUgcKeyframes(ad.id, user.id);
    }

    const updated = updateUgcAd(ad.id, user.id, {
      product_sheet: nextSheet,
      brief: nextBrief,
      ...(parsed.data.duration_seconds !== undefined
        ? { duration_seconds: parsed.data.duration_seconds }
        : {}),
      ...(parsed.data.lighting !== undefined ? { lighting: parsed.data.lighting } : {}),
      ...(parsed.data.language !== undefined ? { language: parsed.data.language } : {}),
    })!;

    res.json(await hydrateUgcAdPayload(updated, user.id));
  }));

  // -------------------------------------------------------------------
  // Concepts Generation (Plan fee + 2 free regens)
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/concepts', requireAuth, async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });
    if (!ad.product_sheet || !ad.brief) {
      return res.status(400).json({ error: 'Analyze product photos before generating concepts.' });
    }

    const requestId = typeof req.body?.request_id === 'string' ? req.body.request_id.trim() : '';
    if (requestId) {
      const cached = getUgcIdempotencyResult(user.id, `concepts:${ad.id}`, requestId);
      if (cached) return res.json(cached);
    }

    const recipe = getUgcRecipeById(ad.recipe_id) ?? getUgcRecipeByCategory(ad.category);
    if (!recipe || !recipe.enabled) {
      return res.status(400).json({ error: 'Category recipe is unavailable.' });
    }

    const settings = getVideoPricingSettings();
    const isInitialPlanCharge = ad.plan_credits_charged <= 0;
    const isFreeRegen = !isInitialPlanCharge && ad.free_concept_regens_used < UGC_FREE_CONCEPT_REGENS;
    const chargeCredits = isFreeRegen ? 0 : settings.ugc_plan_credits;
    const reserveJobId = `ugc_plan_${crypto.randomUUID()}`;

    if (chargeCredits > 0) {
      const bal = getUserCreditBalance(user.id);
      if (bal.total < chargeCredits) {
        return sendInsufficientCreditsError(res, chargeCredits, bal.total);
      }
      const resv = reserveCredits(user.id, chargeCredits, ad.project_id ?? ad.id, reserveJobId);
      if (!resv.ok) {
        return sendInsufficientCreditsError(res, chargeCredits, resv.available);
      }
    }

    try {
      const conceptsFn = deps.plannerOps?.conceptsFn ?? generateUgcConcepts;
      const { concepts } = await conceptsFn({
        recipe,
        language: ad.language,
        productSheet: ad.product_sheet,
        brief: ad.brief,
        lightingPreference: ad.lighting,
        accountTier: 'paid',
        textSettings: settings,
      });

      if (chargeCredits > 0) {
        recordVideoCostLedgerEntry({
          project_id: ad.project_id ?? ad.id,
          user_id: user.id,
          tier: ad.tier,
          model: 'gemini-ugc-plan',
          kind: 'ugc_plan',
          billed_seconds: 0,
          estimated_wholesale_usd: 0.015,
          credits_charged: chargeCredits,
          credits_refunded: 0,
          status: 'recorded',
        });
      }

      const nextPlanCharged = ad.plan_credits_charged + chargeCredits;
      const nextFreeRegens = isInitialPlanCharge
        ? 0
        : isFreeRegen
          ? ad.free_concept_regens_used + 1
          : 0; // Reset 2 free regens when user pays for a fresh plan cycle

      const updated = updateUgcAd(ad.id, user.id, {
        concepts,
        selected_concept: 0,
        plan_credits_charged: nextPlanCharged,
        free_concept_regens_used: nextFreeRegens,
        stage: 'plan_ready',
        status: 'plan_ready',
      })!;

      const payload = {
        ...(await hydrateUgcAdPayload(updated, user.id)),
        charged_credits: chargeCredits,
        free_regens_remaining: Math.max(0, UGC_FREE_CONCEPT_REGENS - nextFreeRegens),
      };
      if (requestId) {
        saveUgcIdempotencyResult(user.id, `concepts:${ad.id}`, requestId, payload);
      }
      res.json(payload);
    } catch (err) {
      if (chargeCredits > 0) {
        refundCreditsToOriginalLots({
          userId: user.id,
          amount: chargeCredits,
          projectId: ad.project_id ?? ad.id,
          jobId: reserveJobId,
          meta: { reason: 'ugc_concepts_failed', ugc_id: ad.id },
        });
      }
      console.error('[ugc:concepts]', err);
      res.status(500).json({ error: 'Could not generate hook concepts. Any charge was refunded.' });
    }
  });

  // -------------------------------------------------------------------
  // Select Concept & Generate Script + Shot List + Ad Copy
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/script', requireAuth, withUgcErrorBoundary('ugc:script', 'Could not generate script and shot list.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });
    if (!ad.product_sheet || !ad.brief || (ad.concepts ?? []).length === 0) {
      return res.status(400).json({ error: 'Generate concepts first.' });
    }

    const schema = z.object({
      request_id: z.string().trim().min(1).max(120).optional(),
      concept_index: z.number().int().min(0).max(5).default(0),
      duration_seconds: z.union([z.literal(15), z.literal(20), z.literal(30)]).optional(),
      lighting: z.enum(UGC_LIGHTING_OPTIONS).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid concept selection.' });
    }

    if (parsed.data.request_id) {
      const cached = getUgcIdempotencyResult(user.id, `script:${ad.id}`, parsed.data.request_id);
      if (cached) return res.json(cached);
    }

    const concepts = ad.concepts as UgcConceptItem[];
    const chosenConcept = concepts[parsed.data.concept_index] ?? concepts[0];
    const recipe = getUgcRecipeById(ad.recipe_id) ?? getUgcRecipeByCategory(ad.category);
    if (!recipe || !recipe.enabled) {
      return res.status(400).json({ error: 'Category recipe unavailable.' });
    }

    const settings = getVideoPricingSettings();
    const prices = getPriceMap();
    const durationSec = parsed.data.duration_seconds ?? ad.duration_seconds ?? 15;
    const lighting: UgcLightingOption =
      parsed.data.lighting ?? chosenConcept.lighting ?? ad.lighting ?? 'clean_studio';

    const uploadedSlots = listUgcAssets(ad.id, user.id)
      .filter((a) => a.kind === 'product_photo' && a.slot)
      .map((a) => String(a.slot));
    const brandKit = getUgcBrandKit(user.id);

    const scriptPlanFn = deps.plannerOps?.scriptPlanFn ?? generateUgcScriptAndPlan;
    const planRes = await scriptPlanFn({
      recipe,
      language: ad.language,
      durationSeconds: durationSec,
      lighting,
      productSheet: ad.product_sheet,
      brief: ad.brief,
      concept: chosenConcept,
      uploadedSlots,
      brandKit,
      accountTier: 'paid',
      textSettings: settings,
    });

    const quote = quoteUgcAd({
      tier: ad.tier,
      durationSeconds: durationSec,
      shotDurations: planRes.shots.map((s) => s.duration_seconds),
      voiceProvider: ad.audio_config?.voice_provider ?? 'gemini',
      narrationCharacters: planRes.script.full_voiceover.length,
      sfxEnabled: Boolean(ad.audio_config?.sfx_enabled),
      includePlanFee: false,
      includeKeyframes: true,
      settings,
      prices,
    });

    const updated = updateUgcAd(ad.id, user.id, {
      selected_concept: chosenConcept.index,
      duration_seconds: durationSec,
      lighting,
      script: planRes.script as unknown as Record<string, unknown>,
      shots: planRes.shots,
      ad_copy: planRes.adCopy as unknown as Record<string, unknown>,
      overlays: planRes.overlays,
      quote: quote as unknown as Record<string, unknown>,
      stage: 'plan_ready',
      status: 'plan_ready',
    })!;

    const payload = await hydrateUgcAdPayload(updated, user.id);
    if (parsed.data.request_id) {
      saveUgcIdempotencyResult(user.id, `script:${ad.id}`, parsed.data.request_id, payload);
    }
    res.json(payload);
  }));

  // -------------------------------------------------------------------
  // Edit Script, Shot List, Overlays & Facebook Ad Copy
  // -------------------------------------------------------------------
  app.patch('/api/ugc/ads/:id/script', requireAuth, withUgcErrorBoundary('ugc:script:patch', 'Could not save script edits.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });

    const schema = z.object({
      script: z
        .object({
          title: z.string().trim().min(1).max(160).optional(),
          full_voiceover: z.string().trim().min(5).max(2000).optional(),
        })
        .optional(),
      ad_copy: z
        .object({
          headline: z.string().trim().min(1).max(120).optional(),
          primary_text: z.string().trim().min(1).max(1200).optional(),
          description: z.string().trim().max(240).optional(),
          cta_label: z.string().trim().max(60).optional(),
          whatsapp_prefill: z.string().trim().max(400).optional(),
        })
        .optional(),
      shots: z
        .array(
          z.object({
            shot_index: z.number().int().min(0),
            visual_prompt: z.string().trim().min(3).max(1000).optional(),
            narration_line: z.string().trim().max(500).optional(),
            on_screen_text: z.string().trim().max(100).optional(),
            camera_move: z.enum(UGC_CAMERA_MOVES).optional(),
            lighting: z.enum(UGC_LIGHTING_OPTIONS).optional(),
          }),
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid script or shot edit payload.' });
    }

    const nextScript: Record<string, unknown> = {
      ...(ad.script ?? {}),
      ...(parsed.data.script ?? {}),
    };
    const nextAdCopy: Record<string, unknown> = {
      ...(ad.ad_copy ?? {}),
      ...(parsed.data.ad_copy ?? {}),
    };

    const currentShots = [...((ad.shots ?? []) as UgcShotPlanItem[])];
    if (parsed.data.shots) {
      for (const patchShot of parsed.data.shots) {
        const idx = currentShots.findIndex((s) => s.shot_index === patchShot.shot_index);
        if (idx >= 0) {
          currentShots[idx] = {
            ...currentShots[idx],
            ...(patchShot.visual_prompt !== undefined
              ? { visual_prompt: patchShot.visual_prompt }
              : {}),
            ...(patchShot.narration_line !== undefined
              ? { narration_line: patchShot.narration_line }
              : {}),
            ...(patchShot.on_screen_text !== undefined
              ? { on_screen_text: patchShot.on_screen_text }
              : {}),
            ...(patchShot.camera_move !== undefined
              ? { camera_move: patchShot.camera_move }
              : {}),
            ...(patchShot.lighting !== undefined ? { lighting: patchShot.lighting } : {}),
          };
        }
      }
    }

    const updated = updateUgcAd(ad.id, user.id, {
      script: nextScript,
      ad_copy: nextAdCopy,
      shots: currentShots,
    })!;
    res.json(await hydrateUgcAdPayload(updated, user.id));
  }));

  // -------------------------------------------------------------------
  // Keyframes Generation, Single-Shot Regen/Edit/Replace
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/keyframes', requireAuth, async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });
    if (!ad.product_sheet || (ad.shots ?? []).length === 0) {
      return res.status(400).json({ error: 'Generate script and shot list before keyframes.' });
    }

    const requestId = typeof req.body?.request_id === 'string' ? req.body.request_id.trim() : '';
    if (requestId) {
      const cached = getUgcIdempotencyResult(user.id, `keyframes:${ad.id}`, requestId);
      if (cached) return res.json(cached);
    }

    const recipe = getUgcRecipeById(ad.recipe_id) ?? getUgcRecipeByCategory(ad.category);
    if (!recipe || !recipe.enabled) {
      return res.status(400).json({ error: 'Category recipe unavailable.' });
    }

    const { perShotCredits, totalCredits } = computeKeyframeBatchReserveCredits(
      (ad.shots ?? []).length,
    );
    const bal = getUserCreditBalance(user.id);
    if (bal.total < totalCredits) {
      return sendInsufficientCreditsError(res, totalCredits, bal.total);
    }

    const reserveJobId = `ugc_kf_${crypto.randomUUID()}`;
    const resv = reserveCredits(user.id, totalCredits, ad.project_id ?? ad.id, reserveJobId);
    if (!resv.ok) {
      return sendInsufficientCreditsError(res, totalCredits, resv.available);
    }

    try {
      const settings = getVideoPricingSettings();
      const result = await generateAllUgcKeyframes({
        ugcAd: ad,
        recipe,
        perShotCreditsCharged: perShotCredits,
        reserveJobId,
        deps: deps.keyframeDeps,
      });

      recordVideoCostLedgerEntry({
        project_id: ad.project_id ?? ad.id,
        user_id: user.id,
        tier: ad.tier,
        model: 'gemini-ugc-keyframe',
        kind: 'ugc_keyframe',
        billed_seconds: 0,
        estimated_wholesale_usd:
          (ad.shots ?? []).length * 0.02 * settings.ugc_retry_buffer_image,
        credits_charged: totalCredits,
        credits_refunded: result.refundedCredits,
        status: 'recorded',
      });

      const payload = {
        ...(await hydrateUgcAdPayload(result.ugcAd, user.id)),
        charged_credits: totalCredits - result.refundedCredits,
        refunded_credits: result.refundedCredits,
        failed_shots: result.failedShotIndexes,
      };
      if (requestId) {
        saveUgcIdempotencyResult(user.id, `keyframes:${ad.id}`, requestId, payload);
      }
      res.json(payload);
    } catch (err) {
      refundCreditsToOriginalLots({
        userId: user.id,
        amount: totalCredits,
        projectId: ad.project_id ?? ad.id,
        jobId: reserveJobId,
        meta: { reason: 'ugc_keyframes_batch_failed', ugc_id: ad.id },
      });
      console.error('[ugc:keyframes]', err);
      res.status(500).json({ error: 'Could not generate keyframes. Credits were refunded.' });
    }
  });

  app.post('/api/ugc/ads/:id/keyframes/:shotIndex/regenerate', requireAuth, async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });

    const shotIndex = Number.parseInt(req.params.shotIndex, 10);
    if (!Number.isFinite(shotIndex) || shotIndex < 0) {
      return res.status(400).json({ error: 'Invalid shot index.' });
    }

    const schema = z.object({
      request_id: z.string().trim().min(1).max(120).optional(),
      prompt: z.string().trim().max(1000).optional(),
      replacement_upload_id: z.string().trim().min(1).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid keyframe regenerate request.' });
    }

    if (parsed.data.request_id) {
      const cached = getUgcIdempotencyResult(
        user.id,
        `kf_regen:${ad.id}:${shotIndex}`,
        parsed.data.request_id,
      );
      if (cached) return res.json(cached);
    }

    const recipe = getUgcRecipeById(ad.recipe_id) ?? getUgcRecipeByCategory(ad.category);
    if (!recipe || !recipe.enabled) {
      return res.status(400).json({ error: 'Category recipe unavailable.' });
    }

    let replacementImage: { buffer: Buffer; mimeType: string } | undefined;
    if (parsed.data.replacement_upload_id) {
      const upload = await getUploadRowFn(parsed.data.replacement_upload_id, user.id);
      if (!upload || upload.status !== 'ready' || upload.kind !== 'image' || !upload.rights_confirmed) {
        return res.status(400).json({ error: 'Replacement upload is invalid or lacks rights confirmation.' });
      }
      const ref = `storage://${upload.storage_bucket}/${upload.storage_path}`;
      const buf = await downloadBuf(ref);
      replacementImage = {
        buffer: buf,
        mimeType: upload.mime || 'image/png',
      };
    }

    // Custom photo replacement costs 0 AI keyframe credits; AI regen recharges single-shot keyframe price
    const { perShotCredits } = computeKeyframeBatchReserveCredits(1);
    const chargeCredits = replacementImage ? 0 : perShotCredits;
    const reserveJobId = `ugc_kfr_${crypto.randomUUID()}`;

    if (chargeCredits > 0) {
      const bal = getUserCreditBalance(user.id);
      if (bal.total < chargeCredits) {
        return sendInsufficientCreditsError(res, chargeCredits, bal.total);
      }
      const resv = reserveCredits(user.id, chargeCredits, ad.project_id ?? ad.id, reserveJobId);
      if (!resv.ok) {
        return sendInsufficientCreditsError(res, chargeCredits, resv.available);
      }
    }

    try {
      const result = await regenerateOrReplaceUgcKeyframe({
        ugcAd: ad,
        recipe,
        shotIndex,
        perShotCreditsCharged: chargeCredits,
        reserveJobId,
        editPrompt: parsed.data.prompt,
        replacementImage,
        deps: deps.keyframeDeps,
      });

      if (chargeCredits > 0) {
        recordVideoCostLedgerEntry({
          project_id: ad.project_id ?? ad.id,
          user_id: user.id,
          tier: ad.tier,
          model: 'gemini-ugc-keyframe',
          kind: 'ugc_keyframe',
          billed_seconds: 0,
          estimated_wholesale_usd: 0.02 * getVideoPricingSettings().ugc_retry_buffer_image,
          credits_charged: chargeCredits,
          credits_refunded: result.refundedCredits,
          status: result.refundedCredits >= chargeCredits ? 'refunded' : 'recorded',
        });
      }

      const payload = {
        ...(await hydrateUgcAdPayload(result.ugcAd, user.id)),
        charged_credits: chargeCredits - result.refundedCredits,
        refunded_credits: result.refundedCredits,
      };
      if (parsed.data.request_id) {
        saveUgcIdempotencyResult(
          user.id,
          `kf_regen:${ad.id}:${shotIndex}`,
          parsed.data.request_id,
          payload,
        );
      }
      res.json(payload);
    } catch (err) {
      if (chargeCredits > 0) {
        refundCreditsToOriginalLots({
          userId: user.id,
          amount: chargeCredits,
          projectId: ad.project_id ?? ad.id,
          jobId: reserveJobId,
          meta: { reason: 'ugc_keyframe_regen_error', ugc_id: ad.id, shot_index: shotIndex },
        });
      }
      console.error('[ugc:kf_regen]', err);
      res.status(500).json({ error: 'Could not regenerate keyframe.' });
    }
  });

  // -------------------------------------------------------------------
  // Approve Keyframes + Save Sound Selection + Produce Quote
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/approve', requireAuth, withUgcErrorBoundary('ugc:approve', 'Could not approve keyframes.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });

    const shots = (ad.shots ?? []) as UgcShotPlanItem[];
    if (shots.length === 0 || shots.some((s) => !s.keyframe_ref)) {
      return res.status(400).json({ error: 'All shot keyframes must be generated before approving.' });
    }

    const schema = z.object({
      tier: z.enum(VIDEO_TIERS).default(ad.tier ?? 'standard'),
      voice_id: z.string().trim().min(1).default('en_warm_f'),
      voice_provider: z.enum(['gemini', 'eleven_v3']).default('gemini'),
      premium_voice_id: z.string().trim().nullable().optional(),
      voice_speed: z.number().min(0.75).max(1.3).default(1),
      music_track_id: z.string().trim().nullable().optional(),
      sfx_enabled: z.boolean().default(false),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid sound selection.' });
    }

    const settings = getVideoPricingSettings();
    const prices = getPriceMap();

    if (parsed.data.music_track_id) {
      const track = await getMusicTrackByIdFn(parsed.data.music_track_id).catch(() => null);
      if (!track || !track.active || track.source !== 'library' || track.ad_safe !== true) {
        return res.status(400).json({
          error: 'Selected music track is not active or not marked ad-safe for commercial ads.',
        });
      }
    }

    const sfxAllowed = Boolean(parsed.data.sfx_enabled && settings.sfx_enabled);
    const audioConfig: UgcAudioConfig = {
      voice_id: parsed.data.voice_id,
      voice_provider:
        parsed.data.voice_provider === 'eleven_v3' && settings.premium_voice_enabled
          ? 'eleven_v3'
          : 'gemini',
      premium_voice_id: parsed.data.premium_voice_id ?? null,
      voice_speed: parsed.data.voice_speed,
      music_track_id: parsed.data.music_track_id ?? null,
      sfx_enabled: sfxAllowed,
    };

    const scriptData = (ad.script ?? {}) as Partial<UgcScriptData>;
    const fullQuote = quoteUgcAd({
      tier: parsed.data.tier,
      durationSeconds: ad.duration_seconds,
      shotDurations: shots.map((s) => s.duration_seconds),
      voiceProvider: audioConfig.voice_provider,
      narrationCharacters: (scriptData.full_voiceover || '').length || undefined,
      sfxEnabled: audioConfig.sfx_enabled,
      includePlanFee: false,
      includeKeyframes: false,
      settings,
      prices,
    });

    const updated = updateUgcAd(ad.id, user.id, {
      tier: parsed.data.tier,
      music_track_id: audioConfig.music_track_id,
      audio_config: audioConfig,
      quote: fullQuote as unknown as Record<string, unknown>,
      stage: 'keyframes_ready',
      status: 'keyframes_ready',
    })!;

    res.json(await hydrateUgcAdPayload(updated, user.id));
  }));

  // -------------------------------------------------------------------
  // Produce Video Job (reserves Produce stage credits & runs async pipeline)
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/produce', requireAuth, withUgcErrorBoundary('ugc:produce', 'Could not start UGC ad production.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }

    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });

    const schema = z.object({
      request_id: z.string().trim().min(1).max(120).optional(),
      tier: z.enum(VIDEO_TIERS).optional(),
      voice_id: z.string().trim().min(1).optional(),
      voice_provider: z.enum(['gemini', 'eleven_v3']).optional(),
      premium_voice_id: z.string().trim().nullable().optional(),
      voice_speed: z.number().min(0.75).max(1.3).optional(),
      music_track_id: z.string().trim().nullable().optional(),
      sfx_enabled: z.boolean().optional(),
      draft_id: z.string().trim().min(1).max(120).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid produce request.' });
    }

    if (parsed.data.request_id) {
      const cached = getUgcIdempotencyResult(user.id, `produce:${ad.id}`, parsed.data.request_id);
      if (cached) return res.json(cached);
    }

    const shots = (ad.shots ?? []) as UgcShotPlanItem[];
    if (shots.length === 0 || shots.some((s) => !s.keyframe_ref)) {
      return res.status(400).json({ error: 'Approve all shot keyframes before producing.' });
    }

    const settings = getVideoPricingSettings();
    const prices = getPriceMap();

    if (getActiveUgcJobCount(user.id) >= settings.ugc_concurrent_jobs_per_user) {
      return res.status(429).json({
        code: 'UGC_CONCURRENCY_LIMIT',
        error: `You already have ${settings.ugc_concurrent_jobs_per_user} UGC ads producing. Wait for one to finish.`,
      });
    }

    const tier: VideoTier = parsed.data.tier ?? ad.tier ?? 'standard';
    const prevAudio: UgcAudioConfig = ad.audio_config ?? {
      voice_id: 'en_warm_f',
      voice_provider: 'gemini',
      premium_voice_id: null,
      voice_speed: 1,
      music_track_id: ad.music_track_id ?? null,
      sfx_enabled: false,
    };
    const nextAudio: UgcAudioConfig = {
      voice_id: parsed.data.voice_id ?? prevAudio.voice_id,
      voice_provider:
        (parsed.data.voice_provider ?? prevAudio.voice_provider) === 'eleven_v3' &&
        settings.premium_voice_enabled
          ? 'eleven_v3'
          : 'gemini',
      premium_voice_id:
        parsed.data.premium_voice_id !== undefined
          ? parsed.data.premium_voice_id
          : prevAudio.premium_voice_id,
      voice_speed: parsed.data.voice_speed ?? prevAudio.voice_speed,
      music_track_id:
        parsed.data.music_track_id !== undefined
          ? parsed.data.music_track_id
          : prevAudio.music_track_id,
      sfx_enabled:
        (parsed.data.sfx_enabled ?? prevAudio.sfx_enabled) && settings.sfx_enabled,
    };

    const scriptData = (ad.script ?? {}) as Partial<UgcScriptData>;
    const produceQuote = quoteUgcAd({
      tier,
      durationSeconds: ad.duration_seconds,
      shotDurations: shots.map((s) => s.duration_seconds),
      voiceProvider: nextAudio.voice_provider,
      narrationCharacters: (scriptData.full_voiceover || '').length || undefined,
      sfxEnabled: nextAudio.sfx_enabled,
      includePlanFee: false,
      includeKeyframes: false,
      settings,
      prices,
    });

    const existingKfCredits = listUgcAssets(ad.id, user.id)
      .filter((a) => a.kind === 'keyframe')
      .reduce((sum, a) => sum + Math.max(0, (a.credits_charged ?? 0) - (a.credits_refunded ?? 0)), 0);
    const projectedTotalCredits =
      ad.plan_credits_charged + existingKfCredits + produceQuote.produce_credits;
    if (projectedTotalCredits > settings.ugc_max_project_credits_cap) {
      return res.status(400).json({
        code: 'UGC_MAX_PROJECT_CREDITS_CAP',
        cap: settings.ugc_max_project_credits_cap,
        projected: projectedTotalCredits,
        error: `Projected ad cost (${projectedTotalCredits} cr) exceeds the platform cap (${settings.ugc_max_project_credits_cap} cr). Try Lite/Standard tier or shorter duration.`,
      });
    }

    const bal = getUserCreditBalance(user.id);
    if (bal.total < produceQuote.produce_credits) {
      return sendInsufficientCreditsError(res, produceQuote.produce_credits, bal.total);
    }

    const projectId = ad.project_id || crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const resv = reserveCredits(user.id, produceQuote.produce_credits, projectId, jobId);
    if (!resv.ok) {
      return sendInsufficientCreditsError(res, produceQuote.produce_credits, resv.available);
    }

    const now = new Date().toISOString();
    const title =
      String(scriptData.title || ad.brief?.product_name || 'UGC Product Showcase').slice(0, 120);

    db.transaction(() => {
      const existingProj = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
      if (!existingProj) {
        db.prepare(
          `INSERT INTO projects (
            id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version,
            reel_language, topic, style_id, character_id, voice_id, voice_provider,
            premium_voice_id, voice_speed, music_track_id, caption_preset, captions_enabled,
            sfx_enabled, length_tier, aspect_ratio, visual_density, video_tier,
            credits_quoted, credits_final, is_free_watermarked, status, created_at, updated_at
          ) VALUES (?, ?, 'ugc', ?, ?, ?, ?, ?, ?, 'ugc_showcase', NULL, ?, ?, ?, ?, ?, 'minimal', 0, ?, ?, '9:16', 'rich', ?, ?, 0, 0, 'generating', ?, ?)`,
        ).run(
          projectId,
          user.id,
          title,
          ad.category || 'fashion_shoes',
          ad.recipe_id || 'showcase_fashion_shoes_v1',
          ad.recipe_version || 1,
          ad.language || 'en',
          title,
          nextAudio.voice_id,
          nextAudio.voice_provider,
          nextAudio.premium_voice_id,
          nextAudio.voice_speed,
          nextAudio.music_track_id,
          nextAudio.sfx_enabled ? 1 : 0,
          ad.duration_seconds,
          tier,
          produceQuote.produce_credits,
          now,
          now,
        );
      } else {
        db.prepare(
          `UPDATE projects SET title = ?, video_tier = ?, credits_quoted = ?, status = 'generating', updated_at = ? WHERE id = ?`,
        ).run(title, tier, produceQuote.produce_credits, now, projectId);
      }

      db.prepare(
        `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, last_heartbeat_at, created_at, updated_at)
         VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'queued', 'pipeline.step_queued', 0, ?, ?, ?)`,
      ).run(jobId, projectId, now, now, now);
    })();

    const resetShots = shots.map((s) => ({
      ...s,
      status: 'pending' as const,
      fallback_used: false,
      credits_charged: Math.max(1, Math.round(produceQuote.video_credits / shots.length)),
      credits_refunded: 0,
    }));

    const updated = updateUgcAd(ad.id, user.id, {
      project_id: projectId,
      produce_job_id: jobId,
      tier,
      audio_config: nextAudio,
      music_track_id: nextAudio.music_track_id,
      quote: produceQuote as unknown as Record<string, unknown>,
      shots: resetShots,
      fallback_notices: [],
      stage: 'producing',
      status: 'producing',
    })!;

    setImmediate(() => {
      void runGenerateUgcJob(projectId, jobId, deps.pipelineDeps);
    });

    if (parsed.data.draft_id) {
      void markCreationDraftConverted(parsed.data.draft_id, user.id).catch(() => {});
    }

    const payload = {
      ...(await hydrateUgcAdPayload(updated, user.id)),
      project_id: projectId,
      job_id: jobId,
    };
    if (parsed.data.request_id) {
      saveUgcIdempotencyResult(user.id, `produce:${ad.id}`, parsed.data.request_id, payload);
    }
    res.status(201).json(payload);
  }));

  // -------------------------------------------------------------------
  // Stop, Retry & Single-Shot Regenerate
  // -------------------------------------------------------------------
  app.post('/api/ugc/ads/:id/stop', requireAuth, withUgcErrorBoundary('ugc:stop', 'Could not stop UGC ad production.', async (req, res) => {
    const user = getReqUser(req);
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad) return res.status(404).json({ error: 'UGC ad not found.' });
    if (ad.project_id && ad.produce_job_id) {
      requestStopUgcJob(ad.project_id, ad.produce_job_id);
    }
    const updated = getUgcAdById(ad.id, user.id)!;
    res.json(await hydrateUgcAdPayload(updated, user.id));
  }));

  app.post('/api/ugc/ads/:id/retry', requireAuth, withUgcErrorBoundary('ugc:retry', 'Could not retry UGC ad production.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad || !ad.project_id) {
      return res.status(404).json({ error: 'UGC ad or job project not found.' });
    }
    if (!['failed', 'stopped'].includes(ad.stage)) {
      return res.status(400).json({ error: 'Only stopped or failed UGC ads can be retried.' });
    }

    const shots = (ad.shots ?? []) as UgcShotPlanItem[];
    const unreadyShots = shots.filter((s) => s.status !== 'ready' && s.status !== 'fallback');
    const settings = getVideoPricingSettings();
    const prices = getPriceMap();
    const audio = ad.audio_config ?? {
      voice_id: 'en_warm_f',
      voice_provider: 'gemini' as const,
      premium_voice_id: null,
      voice_speed: 1,
      music_track_id: ad.music_track_id ?? null,
      sfx_enabled: false,
    };

    const fullQuote = quoteUgcAd({
      tier: ad.tier,
      durationSeconds: ad.duration_seconds,
      shotDurations: shots.map((s) => s.duration_seconds),
      voiceProvider: audio.voice_provider,
      narrationCharacters: ((ad.script?.full_voiceover as string) || '').length || undefined,
      sfxEnabled: audio.sfx_enabled,
      includePlanFee: false,
      includeKeyframes: false,
      settings,
      prices,
    });
    const perShotCredits = Math.max(1, Math.round(fullQuote.video_credits / Math.max(1, shots.length)));
    const reserveAmt =
      unreadyShots.length * perShotCredits +
      fullQuote.voice_credits +
      fullQuote.sfx_credits +
      fullQuote.render_credits;

    const bal = getUserCreditBalance(user.id);
    if (bal.total < reserveAmt) {
      return sendInsufficientCreditsError(res, reserveAmt, bal.total);
    }

    const jobId = crypto.randomUUID();
    const resv = reserveCredits(user.id, reserveAmt, ad.project_id, jobId);
    if (!resv.ok) {
      return sendInsufficientCreditsError(res, reserveAmt, resv.available);
    }

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'queued', 'pipeline.step_resuming', 0, ?, ?, ?)`,
    ).run(jobId, ad.project_id, now, now, now);

    const updated = updateUgcAd(ad.id, user.id, {
      produce_job_id: jobId,
      stage: 'producing',
      status: 'producing',
    })!;

    setImmediate(() => {
      void runGenerateUgcJob(ad.project_id!, jobId, deps.pipelineDeps);
    });

    res.json({
      ...(await hydrateUgcAdPayload(updated, user.id)),
      job_id: jobId,
    });
  }));

  app.post('/api/ugc/ads/:id/shots/:shotIndex/regenerate', requireAuth, withUgcErrorBoundary('ugc:shot_regen', 'Could not regenerate UGC shot.', async (req, res) => {
    const user = getReqUser(req);
    if (!canUserAccessUgc(user)) {
      return res.status(403).json({ code: 'UGC_DISABLED', error: 'UGC Ads Studio is not enabled yet.' });
    }
    if (!isPaidAccount(user.id)) {
      return sendPaidOnlyError(res);
    }
    const ad = getUgcAdById(req.params.id, user.id);
    if (!ad || !ad.project_id) {
      return res.status(404).json({ error: 'UGC ad not found.' });
    }
    const shotIndex = Number.parseInt(req.params.shotIndex, 10);
    const shots = [...((ad.shots ?? []) as UgcShotPlanItem[])];
    const targetIdx = shots.findIndex((s) => s.shot_index === shotIndex);
    if (targetIdx < 0) {
      return res.status(404).json({ error: 'Shot not found.' });
    }

    const settings = getVideoPricingSettings();
    const prices = getPriceMap();
    const shotQuote = quoteUgcAd({
      tier: ad.tier,
      durationSeconds: shots[targetIdx].duration_seconds,
      shotDurations: [shots[targetIdx].duration_seconds],
      voiceProvider: ad.audio_config?.voice_provider ?? 'gemini',
      sfxEnabled: false,
      includePlanFee: false,
      includeKeyframes: false,
      settings,
      prices,
    });
    const reserveAmt = shotQuote.video_credits + shotQuote.render_credits;
    const bal = getUserCreditBalance(user.id);
    if (bal.total < reserveAmt) {
      return sendInsufficientCreditsError(res, reserveAmt, bal.total);
    }

    const jobId = crypto.randomUUID();
    const resv = reserveCredits(user.id, reserveAmt, ad.project_id, jobId);
    if (!resv.ok) {
      return sendInsufficientCreditsError(res, reserveAmt, resv.available);
    }

    deleteUgcAssetsByKind(ad.id, user.id, 'clip', shotIndex);
    shots[targetIdx] = {
      ...shots[targetIdx],
      status: 'pending',
      clip_ref: null,
      fallback_used: false,
      credits_charged: shotQuote.video_credits,
      credits_refunded: 0,
    };

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'queued', 'pipeline.step_clips', 0, ?, ?, ?)`,
    ).run(jobId, ad.project_id, now, now, now);

    const updated = updateUgcAd(ad.id, user.id, {
      shots,
      fallback_notices: (ad.fallback_notices ?? []).filter((n) => n.shot_index !== shotIndex),
      produce_job_id: jobId,
      stage: 'producing',
      status: 'producing',
    })!;

    setImmediate(() => {
      void runGenerateUgcJob(ad.project_id!, jobId, deps.pipelineDeps);
    });

    res.json({
      ...(await hydrateUgcAdPayload(updated, user.id)),
      job_id: jobId,
      charged_credits: reserveAmt,
    });
  }));

  // -------------------------------------------------------------------
  // Admin UGC Overview & Recipe Enable/Disable
  // -------------------------------------------------------------------
  app.get('/api/admin/ugc/overview', requireAdmin, (_req, res) => {
    const recipes = listUgcRecipeSummaries();
    const adsByCategory = db
      .prepare(
        `SELECT category,
                COUNT(*) as total_ads,
                SUM(CASE WHEN stage = 'done' THEN 1 ELSE 0 END) as completed_ads,
                SUM(CASE WHEN stage = 'failed' THEN 1 ELSE 0 END) as failed_ads
         FROM ugc_ads
         GROUP BY category`,
      )
      .all() as Array<{
      category: string;
      total_ads: number;
      completed_ads: number;
      failed_ads: number;
    }>;

    const qaStatsByCat = db
      .prepare(
        `SELECT u.category,
                COUNT(a.id) as scored_assets,
                AVG(a.qa_score) as avg_qa_score,
                SUM(CASE WHEN a.fallback_used = 1 THEN 1 ELSE 0 END) as fallback_count
         FROM ugc_assets a
         JOIN ugc_ads u ON u.id = a.ugc_id
         WHERE a.kind IN ('keyframe', 'clip')
         GROUP BY u.category`,
      )
      .all() as Array<{
      category: string;
      scored_assets: number;
      avg_qa_score: number | null;
      fallback_count: number;
    }>;

    const recentAds = db
      .prepare(
        `SELECT u.id, u.user_id, us.email as user_email, u.category, u.language,
                u.stage, u.tier, u.duration_seconds, u.created_at, u.updated_at
         FROM ugc_ads u
         LEFT JOIN users us ON us.id = u.user_id
         ORDER BY u.created_at DESC
         LIMIT 30`,
      )
      .all();

    const perRecipeStats = recipes.map((r) => {
      const adStat = adsByCategory.find((x) => x.category === r.category);
      const qaStat = qaStatsByCat.find((x) => x.category === r.category);
      return {
        ...r,
        total_ads: Number(adStat?.total_ads ?? 0),
        completed_ads: Number(adStat?.completed_ads ?? 0),
        failed_ads: Number(adStat?.failed_ads ?? 0),
        avg_qa_score:
          qaStat?.avg_qa_score !== null && qaStat?.avg_qa_score !== undefined
            ? Number(Number(qaStat.avg_qa_score).toFixed(1))
            : null,
        fallback_count: Number(qaStat?.fallback_count ?? 0),
      };
    });

    res.json({
      recipes: perRecipeStats,
      recentAds,
    });
  });

  app.patch('/api/admin/ugc/recipes/:id', requireAdmin, (req, res) => {
    const actor = getReqUser(req);
    const schema = z.object({ enabled: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid recipe update payload.' });
    }
    const updated = setUgcRecipeEnabled(req.params.id, parsed.data.enabled);
    if (!updated) {
      return res.status(404).json({ error: 'UGC recipe not found.' });
    }
    writeAudit(
      actor.id,
      'update_ugc_recipe',
      'ugc_recipes',
      updated.id,
      `${parsed.data.enabled ? 'Enabled' : 'Disabled'} UGC recipe ${updated.id}`,
    );
    res.json({ ok: true, recipe: updated });
  });
}
