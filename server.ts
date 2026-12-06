import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import {
  calculateAdminApiCostEstimate,
  calculateAvatarClipQuote,
  calculateCreditQuote,
  clampDurationSeconds,
  getRenderCreditCost,
  MAX_DURATION_MINUTES,
  MAX_DURATION_SECONDS,
  MAX_PROJECT_CHARACTERS,
  MIN_DURATION_SECONDS,
  normalizeAspectRatio,
  normalizeVisualDensity,
  VISUAL_DENSITY_SECONDS,
} from './src/shared/credits.ts';
import { BASE_PLAN_CURRENCY, currencyFromCountry } from './src/shared/landingCurrency.ts';
import { LIPSYNC_MODEL_IDS, normalizeLipSyncModelId } from './src/shared/lipsyncModels.ts';
import {
  allocatePerSceneVoiceCredits,
  clampSfxSceneDurationSec,
  quoteReelWithAddons,
} from './src/shared/reelAddonsPricing.ts';
import {
  AFRICAN_REGIONAL_LANGUAGES,
  buildPublicVideoCatalog,
  FAL_ELEVEN_V3_PRESET_SET,
  getAccountTier,
  getMinVideoDurationSeconds,
  getPremiumVoiceElevenPricing,
  getSfxPricing,
  MAX_VIDEO_PROMPT_CHARS,
  planBilledSeconds,
  planStoryScenes,
  proposeHybridSceneTypes,
  quoteVideo,
  resolveGeminiAccountTier,
  sanitizeVideoQuoteForClient,
  validateAdminSettingUpdate,
  VIDEO_MAX_DURATION_HARD_CAP_SECONDS,
  VIDEO_TIERS,
  VIDEO_TIER_SPECS,
  type VideoTier,
} from './src/shared/videoPricing.ts';
import {
  CUSTOM_NARRATION_CONFIG,
  formatMegabytes,
  getReferenceCategoryForFilename,
  getReferenceCategoryForMime,
  inferCustomNarrationMime,
  inferReferenceMime,
  REFERENCE_UPLOAD_CONFIG,
} from './src/shared/referenceConfig.ts';
import {
  DEFAULT_CAPTION_FONT,
  getCaptionFontOption,
  normalizeCaptionFont,
} from './src/shared/renderSpec.ts';
import {
  CAPTION_PRESETS,
  MOTION_PRESETS,
  TRANSITION_PRESETS,
  type AddonsCatalogConfig,
  type CharacterConsistencyMode,
  type CustomNicheSpec,
  type MotionPreset,
  type NarrationSource,
  type RecipeConfig,
  type ReferenceImageMode,
  type TransitionPreset,
  type UpgradeReason,
  type VideoClipItem,
  type VideoMode,
  type VideoSceneItem,
  type VoiceProvider,
  type VoiceTier,
  type WordTimestamp,
} from './src/shared/types.ts';
// Mandatory Supabase client — fails loudly at startup if SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY are missing
import {
  BUCKETS,
  checkSupabaseDeepHealth,
  createSignedUploadUrl,
  deleteStorageObjects,
  downloadBufferFromStorage,
  ensureRequiredStorageBuckets,
  getMissingSupabaseEnv,
  isSupabaseConfigured,
  logSupabaseMissingBanner,
  parseStorageRef,
  resolveSignedUrl,
  SupabaseNotConfiguredError,
  uploadBufferToStorage,
} from './server/supabase.ts';
import {
  canUseFreeVideo,
  db,
  GENERATED_DIR,
  getAdminUnitCostSettings,
  getEnabledPremiumVoices,
  getKeyScenesCharacterShare,
  getLipSyncDefaultModelId,
  getLipSyncMaxClipSeconds,
  getMaxDurationMinutes,
  getMonthlyVideoPlanCount,
  getPremiumVoiceById,
  getPremiumVoices,
  getPriceMap,
  getPromptEnhanceUsage,
  getUserCreditBalance,
  getVideoCostLedgerSummary,
  getVideoPlanById,
  getVideoPricingSettings,
  grantCredits,
  initDatabase,
  insertVideoClipRow,
  insertVideoSceneRow,
  insertVoiceFeedback,
  isPremiumVoiceEnabled,
  isSfxEnabled,
  isVideoEnabled,
  listCustomNicheSuggestions,
  listVideoClipsForProject,
  listVideoCostLedger,
  listVideoScenesForProject,
  recordAcceptedCustomNicheSuggestion,
  recordPromptEnhanceUsage,
  refundCreditsToOriginalLots,
  reserveCredits,
  resumePendingJobsOnStartup,
  startJobHeartbeatWatchdog,
  updateVideoClipRow,
} from './server/db.ts';
import {
  classifyGeminiError,
  classifyIdeaNiche,
  enhanceVideoPrompt,
  generateBestHook,
  generateIdeaSuggestions,
  generateLyriaTrack,
  generateSurpriseTopic,
  runRetentionEditor,
  splitScriptIntoScenes,
  synthesizeSceneVoiceWav,
  transcribeVoiceAudio,
  writeNativeScript,
} from './server/gemini.ts';
import { generateVisualImage } from './server/imageGen.ts';
import {
  subscribeJobEvents,
  subscribeProjectJobEvents,
  subscribeProjectStoppedEvents,
  subscribeUserEvents,
  type JobProgressPayload,
} from './server/jobEvents.ts';
import {
  detectRealFileType,
  detectReferenceFileType,
  MAX_AUDIO_DURATION_S,
  MAX_UPLOAD_BYTES,
  measureAudioDurationSec,
  measureVideoDurationSec,
  probeAudioDurationMsWithFfprobe,
} from './server/mediaValidate.ts';
import {
  alignEditedTranscriptTimings,
  getNarrationIngestRow,
  hydrateNarrationIngestRow,
  startCustomNarrationIngestJob,
} from './server/narrationIngest.ts';
import {
  dispatchJobCompletionNotification,
  getVapidPublicKey,
  isValidPushEndpoint,
  listUserNotifications,
  markAllNotificationsReadForUser,
  markProjectSeenForUser,
} from './server/notifications.ts';
import { ingestAndAnalyzeReferenceUpload, ReferenceIngestError } from './server/referenceIngest.ts';
import { getPaymentProvider, processPaymentWebhook } from './server/payments.ts';
import {
  createVideoStoryPlanRecord,
  hydrateVideoPlanRow,
  updateVideoStoryPlanRecord,
} from './server/video/plans.ts';
import { getLipSyncCatalogConfig, getLipSyncProvider } from './server/lipsync/index.ts';
import { inspectCharacterImageForLipSync } from './server/lipsync/safety.ts';
import { runGenerateAvatarClipJob } from './server/avatarStudio.ts';
import {
  addVoiceToProject,
  getProjectSceneCounts,
  quoteAddVoiceForProject,
  regenerateSceneLipSync,
  regenerateSceneSfx,
  regenerateSingleScene,
  releaseActiveGenerationJob,
  requestStopGenerationJob,
  resumeStoppedGenerationJob,
  runGenerateReelJob,
} from './server/pipeline.ts';
import {
  assertAdminSpendAuthorized,
  defaultElevenV3VoiceProvider,
  ELEVEN_SFX_ENDPOINT_ID,
  ELEVEN_V3_ENDPOINT_ID,
  estimateElevenV3WholesaleUsd,
  estimateSfxWholesaleUsd,
  generateFalSoundEffect,
  isFalAudioMockEnabled,
} from './server/audio/falAudio.ts';
import {
  checkFfmpegAvailable,
  releaseActiveRenderJob,
  runRenderVideoJob,
  verifyBundledCaptionFonts,
} from './server/renderer.ts';
import {
  getSharedFalApiKey,
  testFalQueueConnection,
} from './server/video/falClient.ts';
import {
  buildFalVideoInput,
  normalizeExplicitOrientation,
  resolveVideoFalEndpoint,
} from './server/video/provider.ts';
import {
  inspectUploadedImageForVideo,
  moderateVideoPrompt,
} from './server/video/safety.ts';
import {
  quoteAnimatedVideoSceneRegen,
  quoteVideoClipRegenChain,
  regenerateAnimatedVideoScene,
  regenerateSingleVideoClip,
  releaseActiveVideoGenerationJob,
  requestStopVideoGenerationJob,
  retryVideoGenerationProject,
  runGenerateVideoJob,
} from './server/video/pipeline.ts';
import {
  approveNicheCover,
  approveStyleCover,
  buildThumbnailStoragePath,
  createCoverThumbnailAndPlaceholder,
  getStyleCoverJobStatus,
  queueMissingCoversInBackground,
  regenerateExistingCoverThumbnails,
  startStyleCoverBatchJob,
} from './server/styleCovers.ts';
import {
  getActiveStyleById,
  getActiveVoiceById,
  getAllUserMediaRefs,
  getProjectMediaRefs,
  hasActiveJobForProject,
  hydrateCharacterRow,
  hydrateNicheRows,
  hydrateProjectSummary,
  hydrateSceneRow,
  hydrateStyleRows,
} from './server/store/sqliteStore.ts';
import {
  createFlowSession,
  createPendingUpload,
  deleteAllUserSupabaseData,
  deleteMusicTrackAdmin,
  deleteUserUpload,
  getCachedVoicePreview,
  getCachedVoicePreviewStrict,
  getFlowSession,
  getLocalReferenceRecord,
  getMusicTrackById,
  getUploadRow,
  insertClientError,
  listAllMusicTracksAdmin,
  listMusicTracksForUser,
  listRecentClientErrors,
  listUserUploadsWithSignedUrls,
  markUploadFailed,
  markUploadReady,
  saveCachedVoicePreview,
  saveGeneratedAudioToStorage,
  updateFlowSession,
  updateMusicTrackAdMetadataAdmin,
  upsertMusicTrack,
} from './server/store/supabaseStore.ts';
import {
  deleteLegacyReelDraft,
  getLegacyReelDraft,
  markCreationDraftConverted,
  upsertLegacyReelDraft,
} from './server/store/creationDraftsStore.ts';
import { registerDraftRoutes } from './server/routes/drafts.ts';
import { CURATED_LYRIA_SPECS } from './scripts/generate-music-library.ts';
import { buildPublicUgcCatalog } from './src/shared/ugcPricing.ts';
import { listUgcRecipeSummaries } from './server/ugc/recipes/index.ts';
import { releaseActiveUgcJob, runGenerateUgcJob } from './server/ugc/pipeline.ts';
import { registerUgcRoutes } from './server/ugc/routes.ts';

process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandledRejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[process] uncaughtException:', err);
});

initDatabase();

const jobRecoveryHandlers = {
  generate_reel: (projectId: string, jobId: string) => {
    const row = db
      .prepare('SELECT project_kind FROM projects WHERE id = ?')
      .get(projectId) as { project_kind?: string } | undefined;
    if (row?.project_kind === 'talking_avatar') {
      return runGenerateAvatarClipJob(projectId, jobId);
    }
    if (row?.project_kind === 'video') {
      return runGenerateVideoJob(projectId, jobId);
    }
    if (row?.project_kind === 'ugc') {
      return runGenerateUgcJob(projectId, jobId);
    }
    return runGenerateReelJob(projectId, jobId);
  },
  render_video: runRenderVideoJob,
  releaseStaleLock: (jobId: string, jobType: 'generate_reel' | 'render_video') => {
    if (jobType === 'render_video') {
      releaseActiveRenderJob(jobId);
    } else {
      releaseActiveGenerationJob(jobId);
      releaseActiveVideoGenerationJob(jobId);
      releaseActiveUgcJob(jobId);
    }
  },
  onJobPermanentlyFailed: ({
    userId,
    projectId,
    jobId,
    jobType,
    reasonKey,
  }: {
    userId: string;
    projectId: string;
    jobId: string;
    jobType: 'generate_reel' | 'render_video';
    reasonKey: string;
  }) => {
    const row = db.prepare('SELECT title FROM projects WHERE id = ?').get(projectId) as
      | { title?: string }
      | undefined;
    void dispatchJobCompletionNotification({
      userId,
      projectId,
      projectTitle: row?.title || 'Your reel',
      jobId,
      jobType,
      status: 'failed',
      errorKey: reasonKey,
    });
  },
};

resumePendingJobsOnStartup(jobRecoveryHandlers);
startJobHeartbeatWatchdog(jobRecoveryHandlers, 60_000);

const app = express();
const isProd = process.env.NODE_ENV === 'production';

function resolveServerPort(): number {
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = Number(process.argv[portFlagIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const eqFlag = process.argv.find((arg) => arg.startsWith('--port='));
  if (eqFlag) {
    const parsed = Number(eqFlag.slice('--port='.length));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (isProd && process.env.PORT) {
    const envPort = Number(process.env.PORT);
    if (Number.isFinite(envPort) && envPort > 0) return envPort;
  }
  return 3000;
}

const PORT = resolveServerPort();

// Mandatory Supabase check: log loud fatal banner when missing and let /api return
// explicit 503 SUPABASE_NOT_CONFIGURED (never crash-loop the HTTP server with 502).
if (!isSupabaseConfigured()) {
  logSupabaseMissingBanner(getMissingSupabaseEnv());
}

app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));

app.get('/api/health', (_req, res) => {
  const missing = getMissingSupabaseEnv();
  if (missing.length > 0) {
    return res.status(503).json({
      ok: false,
      supabaseConfigured: false,
      code: 'SUPABASE_NOT_CONFIGURED',
      errorKey: 'errors.supabaseNotConfigured',
      missing,
    });
  }
  res.json({ ok: true, supabaseConfigured: true });
});

app.get('/api/health/deep', async (req, res) => {
  try {
    let sqliteOk = false;
    let sqliteError: string | undefined;
    try {
      db.prepare('SELECT 1 as ok').get();
      sqliteOk = true;
    } catch (err) {
      sqliteError = err instanceof Error ? err.message : 'SQLite check failed';
    }

    const deep = await checkSupabaseDeepHealth();
    const ok =
      sqliteOk &&
      deep.envOk &&
      deep.missingTables.length === 0 &&
      deep.missingBuckets.length === 0;

    const isDiagMode = req.query.diag === '1';
    res.status(ok || isDiagMode ? 200 : 503).json({
      ok,
      checks: {
        env: { ok: deep.envOk, missing: deep.missingEnv },
        sqlite: sqliteOk ? { ok: true } : { ok: false, error: sqliteError },
        tables: deep.tables,
        buckets: deep.buckets,
      },
      missingEnv: deep.missingEnv,
      missingTables: deep.missingTables,
      missingBuckets: deep.missingBuckets,
      migrationsHint:
        deep.missingTables.length > 0
          ? 'Run supabase/migrations/001_phase1_schema.sql and supabase/migrations/002_phase3_reference_uploads.sql in your Supabase SQL Editor.'
          : null,
    });
  } catch (err) {
    console.error('[health:deep]', err);
    res.status(500).json({
      ok: false,
      errorKey: 'errors.serverUnavailable',
      code: 'HEALTH_CHECK_ERROR',
    });
  }
});

app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/health/deep' || req.path === '/public/rates') return next();
  const missing = getMissingSupabaseEnv();
  if (missing.length > 0) {
    return res.status(503).json({
      code: 'SUPABASE_NOT_CONFIGURED',
      errorKey: 'errors.supabaseNotConfigured',
      missing,
    });
  }
  next();
});

// Simple per-IP / per-user in-memory rate limiter
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(maxPerMin: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      return next();
    }
    if (bucket.count >= maxPerMin) {
      return res.status(429).json({ errorKey: 'errors.tooManyAttempts', code: 'RATE_LIMITED' });
    }
    bucket.count += 1;
    next();
  };
}

function rateLimitByUser(maxPerMin: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as Request & { user?: { id?: string } }).user;
    const actorKey = user?.id ? `user:${user.id}` : `ip:${req.ip}`;
    const key = `${actorKey}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      return next();
    }
    if (bucket.count >= maxPerMin) {
      return res.status(429).json({ errorKey: 'errors.tooManyAttempts', code: 'RATE_LIMITED' });
    }
    bucket.count += 1;
    next();
  };
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(hashHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const k = pair.slice(0, idx).trim();
      const v = decodeURIComponent(pair.slice(idx + 1).trim());
      out[k] = v;
    }
  }
  return out;
}

function setSessionCookie(res: Response, req: Request, token: string) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    `reely_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'Max-Age=2592000',
    isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax',
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res: Response, req: Request) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    'reely_session=',
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax',
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

interface AuthedUser {
  id: string;
  email: string;
  display_name: string;
  role: 'user' | 'admin';
  default_reel_language: string;
  phone: string | null;
  phone_verified: boolean;
  free_credits_granted: boolean;
  country: string;
  onboarding_completed: boolean;
  interested_niches: string[];
  suspended: boolean;
  created_at: string;
}

function getAuthedUser(req: Request): AuthedUser | null {
  let token: string | undefined;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  }
  if (!token) {
    const cookies = parseCookies(req.headers.cookie);
    token = cookies.reely_session;
  }
  if (!token) return null;

  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ?`
    )
    .get(token, now) as Record<string, unknown> | undefined;

  if (!row || Number(row.suspended) === 1) return null;

  return {
    id: String(row.id),
    email: String(row.email),
    display_name: String(row.display_name),
    role: row.role === 'admin' ? 'admin' : 'user',
    default_reel_language: String(row.default_reel_language),
    phone: row.phone ? String(row.phone) : null,
    phone_verified: Boolean(row.phone_verified),
    free_credits_granted: Boolean(row.free_credits_granted),
    country: String(row.country),
    onboarding_completed: Boolean(row.onboarding_completed),
    interested_niches: JSON.parse(String(row.interested_niches_json || '[]')) as string[],
    suspended: Boolean(row.suspended),
    created_at: String(row.created_at),
  };
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const hasBearer = req.headers.authorization?.startsWith('Bearer ');
    const hasXhr = req.headers['x-requested-with'] === 'ReelyAI';
    if (!hasBearer && !hasXhr) {
      return res.status(403).json({ errorKey: 'auth.errorGeneric' });
    }
  }
  const user = getAuthedUser(req);
  if (!user) {
    return res.status(401).json({ errorKey: 'auth.errorGeneric' });
  }
  (req as Request & { user: AuthedUser }).user = user;
  next();
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  requireAuth(req, res, () => {
    const user = (req as Request & { user: AuthedUser }).user;
    if (user.role !== 'admin') {
      return res.status(403).json({ errorKey: 'auth.errorGeneric' });
    }
    next();
  });
}

function handleRouteError(
  res: Response,
  logTag: string,
  err: unknown,
  fallbackErrorKey = 'pipeline.errorGeneric',
) {
  if (err instanceof SupabaseNotConfiguredError) {
    return res.status(503).json({
      code: 'SUPABASE_NOT_CONFIGURED',
      errorKey: 'errors.supabaseNotConfigured',
      missing: err.missing,
    });
  }
  console.error(`[${logTag}]`, err);
  if (res.headersSent) return;
  return res.status(500).json({ errorKey: fallbackErrorKey, code: 'SERVER_ERROR' });
}

function writeAudit(actorId: string, action: string, targetType: string, targetId: string, reason: string, meta: Record<string, unknown> = {}) {
  db.prepare(
    `INSERT INTO audit_log (id, actor_user_id, action, target_type, target_id, reason, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(crypto.randomUUID(), actorId, action, targetType, targetId, reason, JSON.stringify(meta), new Date().toISOString());
}

// Legacy local generated file fallback (all new generated media lives in Supabase Storage)
app.get('/generated/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  const resolved = path.resolve(GENERATED_DIR, filename);
  if (!resolved.startsWith(GENERATED_DIR + path.sep) || !fs.existsSync(resolved)) {
    return res.status(404).end();
  }
  if (filename.endsWith('.wav')) res.type('audio/wav');
  else if (filename.endsWith('.mp3')) res.type('audio/mpeg');
  else if (filename.endsWith('.png')) res.type('image/png');
  else if (filename.endsWith('.jpg') || filename.endsWith('.jpeg')) res.type('image/jpeg');
  res.sendFile(resolved);
});

const COVER_RESPONSE_CACHE = new Map<string, { buffer: Buffer; contentType: string }>();
const COVER_RESPONSE_CACHE_MAX = 96;

function setCoverCacheEntry(key: string, value: { buffer: Buffer; contentType: string }) {
  if (COVER_RESPONSE_CACHE.has(key)) {
    COVER_RESPONSE_CACHE.delete(key);
  }
  COVER_RESPONSE_CACHE.set(key, value);
  while (COVER_RESPONSE_CACHE.size > COVER_RESPONSE_CACHE_MAX) {
    const oldestKey = COVER_RESPONSE_CACHE.keys().next().value;
    if (!oldestKey) break;
    COVER_RESPONSE_CACHE.delete(oldestKey);
  }
}

function getContentTypeForCoverExt(extOrVariant: string): string {
  const lower = extOrVariant.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'image/webp';
}

app.get('/api/covers/:kind/:slug/v:version/:variant', async (req, res) => {
  const kind = req.params.kind === 'niche' ? 'niche' : req.params.kind === 'style' ? 'style' : null;
  const slug = String(req.params.slug || '').trim();
  const version = Number(req.params.version);
  const variant = String(req.params.variant || '').trim();

  if (!kind || !slug || !Number.isInteger(version) || version < 1) {
    return res.status(404).end();
  }

  const allowedVariants = new Set([
    'full.webp',
    'full.png',
    'full.jpg',
    'thumb.webp',
    'thumb.png',
    'thumb.jpg',
    'pending-full.webp',
    'pending-full.png',
    'pending-full.jpg',
    'pending-thumb.webp',
    'pending-thumb.png',
    'pending-thumb.jpg',
  ]);
  if (!allowedVariants.has(variant)) {
    return res.status(404).end();
  }

  const isPending = variant.startsWith('pending-');
  const isThumb = variant.includes('thumb.');
  const table = kind === 'niche' ? 'niches' : 'styles';

  const row = db
    .prepare(
      `SELECT id, slug, cover_asset_url, cover_thumb_url, cover_version,
              cover_pending_url, cover_pending_thumb_url, cover_pending_version
       FROM ${table} WHERE slug = ? LIMIT 1`,
    )
    .get(slug) as
    | {
        id: string;
        slug: string;
        cover_asset_url: string;
        cover_thumb_url: string;
        cover_version: number;
        cover_pending_url: string;
        cover_pending_thumb_url: string;
        cover_pending_version: number;
      }
    | undefined;

  if (!row) {
    return res.status(404).end();
  }

  const expectedVersion = isPending
    ? Math.max(1, Number(row.cover_pending_version || Number(row.cover_version || 0) + 1))
    : Math.max(1, Number(row.cover_version || 1));

  if (version !== expectedVersion) {
    return res.status(404).end();
  }

  const cacheKey = `${kind}:${slug}:v${version}:${variant}`;
  const cached = COVER_RESPONSE_CACHE.get(cacheKey);
  if (cached) {
    setCoverCacheEntry(cacheKey, cached);
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(cached.buffer);
  }

  const fullRef = (isPending ? row.cover_pending_url : row.cover_asset_url || '').trim();
  const thumbRef = (isPending ? row.cover_pending_thumb_url : row.cover_thumb_url || '').trim();
  let targetRef = isThumb ? thumbRef : fullRef;

  if (isThumb && !targetRef && fullRef.startsWith('storage://')) {
    // Lazy resize-only thumbnail backfill from existing full cover
    const parsedFull = parseStorageRef(fullRef);
    if (parsedFull) {
      try {
        const fullBuf = await downloadBufferFromStorage(parsedFull.bucket, parsedFull.path);
        if (fullBuf && fullBuf.length > 0) {
          const { thumb, placeholderDataUri } = await createCoverThumbnailAndPlaceholder(
            fullBuf,
            getContentTypeForCoverExt(parsedFull.path),
          );
          const thumbStoragePath = buildThumbnailStoragePath(fullRef, thumb.ext);
          const newThumbRef = await uploadBufferToStorage({
            bucket: BUCKETS.GENERATED_MEDIA,
            storagePath: thumbStoragePath,
            buffer: thumb.buffer,
            contentType: thumb.mimeType,
            upsert: true,
          });
          if (isPending) {
            db.prepare(
              `UPDATE ${table} SET cover_pending_thumb_url = ?, cover_pending_placeholder = ? WHERE id = ?`,
            ).run(newThumbRef, placeholderDataUri, row.id);
          } else {
            db.prepare(
              `UPDATE ${table} SET cover_thumb_url = ?, cover_placeholder = ? WHERE id = ?`,
            ).run(newThumbRef, placeholderDataUri, row.id);
          }
          const entry = { buffer: thumb.buffer, contentType: thumb.mimeType };
          setCoverCacheEntry(cacheKey, entry);
          res.setHeader('Content-Type', entry.contentType);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          return res.send(entry.buffer);
        }
      } catch (err) {
        console.warn(`[covers] lazy thumbnail backfill failed for ${cacheKey}:`, err);
      }
    }
    targetRef = fullRef;
  }

  const parsedTarget = parseStorageRef(targetRef);
  if (!parsedTarget) {
    return res.status(404).end();
  }

  try {
    const buf = await downloadBufferFromStorage(parsedTarget.bucket, parsedTarget.path);
    if (!buf || buf.length === 0) {
      return res.status(404).end();
    }
    const contentType = getContentTypeForCoverExt(parsedTarget.path);
    setCoverCacheEntry(cacheKey, { buffer: buf, contentType });
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(buf);
  } catch (err) {
    console.warn(`[covers] failed serving ${cacheKey}:`, err);
    return res.status(404).end();
  }
});

// Public landing & catalog data
app.get('/api/public/landing', async (_req, res) => {
  const showcase = db.prepare('SELECT * FROM showcase_reels').all().map((r) => {
    const row = r as Record<string, unknown>;
    return {
      ...row,
      captions: JSON.parse(String(row.captions_json || '[]')),
    };
  });
  const rawNiches = db.prepare('SELECT * FROM niches WHERE active = 1 ORDER BY sort ASC').all();
  let niches: any[] = [];
  try {
    niches = await hydrateNicheRows(rawNiches);
  } catch (err) {
    console.warn('[landing:niches] hydration failed, returning base niches:', err);
    niches = rawNiches.map((r: any) => ({ ...r, active: Boolean(r.active) }));
  }
  const rawStyles = db.prepare('SELECT * FROM styles WHERE active = 1').all();
  let styles: any[] = [];
  try {
    styles = await hydrateStyleRows(rawStyles);
  } catch (err) {
    console.warn('[landing:styles] hydration failed, returning base styles:', err);
    styles = rawStyles.map((r: any) => ({ ...r, active: Boolean(r.active), references: [] }));
  }
  queueMissingCoversInBackground();
  const plans = db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort ASC').all();
  const whatsappSetting = db.prepare("SELECT value FROM app_settings WHERE key = 'whatsapp_support_url'").get() as { value: string } | undefined;
  res.json({
    showcase,
    niches,
    styles,
    plans,
    whatsappSupportUrl: whatsappSetting?.value || 'https://wa.me/237600000000',
  });
});

interface CachedExchangeRates {
  rates: Record<string, number>;
  updatedAt: string;
  fetchedAtMs: number;
}

const EXCHANGE_RATES_TTL_MS = 6 * 60 * 60 * 1000;
let cachedExchangeRates: CachedExchangeRates | null = null;
let pendingRatesFetch: Promise<CachedExchangeRates> | null = null;

function extractVisitorCountryCode(req: Request): string | null {
  const headerNames = ['cf-ipcountry', 'x-vercel-ip-country', 'x-appengine-country', 'x-country-code'];
  for (const name of headerNames) {
    const raw = req.headers[name];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim().toUpperCase();
    if (value && /^[A-Z]{2}$/.test(value) && value !== 'XX' && value !== 'T1' && value !== 'ZZ') {
      return value;
    }
  }
  const acceptLang = req.headers['accept-language'];
  const rawLang = Array.isArray(acceptLang) ? acceptLang[0] : acceptLang;
  if (rawLang) {
    const primary = rawLang.split(',')[0]?.trim();
    if (primary) {
      const regionMatch = primary.match(/[-_]([A-Za-z]{2})\b/);
      if (regionMatch?.[1]) {
        return regionMatch[1].toUpperCase();
      }
    }
  }
  return null;
}

async function fetchExchangeRatesWithCache(): Promise<{ entry: CachedExchangeRates; stale: boolean }> {
  const now = Date.now();
  if (cachedExchangeRates && now - cachedExchangeRates.fetchedAtMs < EXCHANGE_RATES_TTL_MS) {
    return { entry: cachedExchangeRates, stale: false };
  }

  if (!pendingRatesFetch) {
    pendingRatesFetch = (async () => {
      const configuredUrl = (process.env.EXCHANGE_RATES_URL || '').trim();
      const targetUrl = configuredUrl || 'https://open.er-api.com/v6/latest/USD';
      const parsedUrl = new URL(targetUrl);
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new Error('Invalid EXCHANGE_RATES_URL protocol');
      }

      const headers: Record<string, string> = { Accept: 'application/json' };
      const apiKey = (process.env.EXCHANGE_RATES_API_KEY || '').trim();
      if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
        headers['apikey'] = apiKey;
      }

      const upstream = await fetch(parsedUrl.toString(), {
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!upstream.ok) {
        throw new Error(`Exchange rates upstream failed: ${upstream.status}`);
      }
      const payload = (await upstream.json()) as {
        rates?: Record<string, unknown>;
        conversion_rates?: Record<string, unknown>;
      };
      const rawRates = payload.rates ?? payload.conversion_rates;
      if (!rawRates || typeof rawRates !== 'object') {
        throw new Error('Exchange rates payload missing rates object');
      }

      const sanitized: Record<string, number> = { USD: 1 };
      for (const [code, val] of Object.entries(rawRates)) {
        if (/^[A-Z]{3}$/.test(code) && typeof val === 'number' && Number.isFinite(val) && val > 0) {
          sanitized[code] = val;
        }
      }
      if (!sanitized[BASE_PLAN_CURRENCY]) {
        throw new Error(`Exchange rates payload missing ${BASE_PLAN_CURRENCY}`);
      }

      const nextEntry: CachedExchangeRates = {
        rates: sanitized,
        updatedAt: new Date().toISOString(),
        fetchedAtMs: Date.now(),
      };
      cachedExchangeRates = nextEntry;
      return nextEntry;
    })().finally(() => {
      pendingRatesFetch = null;
    });
  }

  try {
    const entry = await pendingRatesFetch;
    return { entry, stale: false };
  } catch (err) {
    if (cachedExchangeRates) {
      console.warn('[rates] serving stale cached exchange rates:', err);
      return { entry: cachedExchangeRates, stale: true };
    }
    throw err;
  }
}

app.get('/api/public/rates', async (req, res) => {
  try {
    const { entry, stale } = await fetchExchangeRatesWithCache();
    const country = extractVisitorCountryCode(req);
    const preferred = currencyFromCountry(country);
    const detectedCurrency = entry.rates[preferred] ? preferred : 'USD';
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.json({
      base: 'USD',
      planBaseCurrency: BASE_PLAN_CURRENCY,
      rates: entry.rates,
      detectedCurrency,
      updatedAt: entry.updatedAt,
      stale,
    });
  } catch (err) {
    console.warn('[rates] unavailable:', err);
    return res.status(503).json({ error: 'Exchange rates unavailable' });
  }
});

// Auth endpoints
app.post('/api/auth/register', rateLimit(15), (req, res) => {
  const schema = z.object({
    email: z.string().trim().email().max(160),
    password: z.string().min(6).max(128),
    display_name: z.string().trim().min(1).max(80),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    const firstField = parsed.error.issues[0]?.path[0];
    if (firstField === 'email') {
      return res.status(400).json({ errorKey: 'auth.errorInvalidEmail', code: 'INVALID_EMAIL' });
    }
    if (firstField === 'password') {
      return res.status(400).json({ errorKey: 'auth.errorPasswordTooShort', code: 'PASSWORD_TOO_SHORT' });
    }
    if (firstField === 'display_name') {
      return res.status(400).json({ errorKey: 'auth.errorNameRequired', code: 'NAME_REQUIRED' });
    }
    return res.status(400).json({ errorKey: 'auth.errorGeneric', code: 'VALIDATION_ERROR' });
  }

  const email = parsed.data.email.trim().toLowerCase();
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (exists) {
    return res.status(409).json({ errorKey: 'auth.errorEmailExists', code: 'EMAIL_EXISTS' });
  }

  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  const passwordHash = hashPassword(parsed.data.password);

  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, default_reel_language, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'user', 'en', ?, ?)`
  ).run(userId, email, passwordHash, parsed.data.display_name.trim(), now, now);

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
    token,
    userId,
    expiresAt,
    now
  );

  setSessionCookie(res, req, token);
  const user = getAuthedUser({ ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } } as Request);
  if (!user) {
    return res.status(500).json({ errorKey: 'errors.serverUnavailable', code: 'SESSION_CREATE_FAILED' });
  }
  res.json({ token, user, balance: getUserCreditBalance(userId) });
});

app.post('/api/auth/login', rateLimit(20), (req, res) => {
  const schema = z.object({
    email: z.string().trim().email().max(160),
    password: z.string().min(1).max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    const firstField = parsed.error.issues[0]?.path[0];
    if (firstField === 'email') {
      return res.status(400).json({ errorKey: 'auth.errorInvalidEmail', code: 'INVALID_EMAIL' });
    }
    if (firstField === 'password') {
      return res.status(400).json({ errorKey: 'auth.errorPasswordRequired', code: 'PASSWORD_REQUIRED' });
    }
    return res.status(400).json({ errorKey: 'auth.errorInvalidCredentials', code: 'VALIDATION_ERROR' });
  }

  const email = parsed.data.email.trim().toLowerCase();
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as {
    id: string;
    password_hash: string;
    suspended: number;
  } | undefined;

  if (!row || !verifyPassword(parsed.data.password, row.password_hash) || row.suspended) {
    return res.status(401).json({ errorKey: 'auth.errorInvalidCredentials', code: 'INVALID_CREDENTIALS' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
    token,
    row.id,
    expiresAt,
    now
  );

  setSessionCookie(res, req, token);
  const user = getAuthedUser({ ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } } as Request);
  if (!user) {
    return res.status(500).json({ errorKey: 'errors.serverUnavailable', code: 'SESSION_CREATE_FAILED' });
  }
  res.json({ token, user, balance: getUserCreditBalance(row.id) });
});

app.post('/api/auth/reset-password', rateLimit(10), (req, res) => {
  const schema = z.object({
    email: z.string().trim().email().max(160),
    new_password: z.string().min(6).max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    const firstField = parsed.error.issues[0]?.path[0];
    if (firstField === 'email') {
      return res.status(400).json({ errorKey: 'auth.errorInvalidEmail', code: 'INVALID_EMAIL' });
    }
    if (firstField === 'new_password') {
      return res.status(400).json({ errorKey: 'auth.errorPasswordTooShort', code: 'PASSWORD_TOO_SHORT' });
    }
    return res.status(400).json({ errorKey: 'auth.errorGeneric', code: 'VALIDATION_ERROR' });
  }
  const email = parsed.data.email.trim().toLowerCase();
  const row = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string } | undefined;
  if (row) {
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      hashPassword(parsed.data.new_password),
      new Date().toISOString(),
      row.id
    );
  }
  res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : undefined;
  const tok = bearer || cookies.reely_session;
  if (tok) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(tok);
  }
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const user = getAuthedUser(req);
  if (!user) {
    return res.json({ user: null, balance: null });
  }
  res.json({ user, balance: getUserCreditBalance(user.id) });
});

app.post('/api/auth/phone/send-otp', requireAuth, rateLimit(10), (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    country: z.string().min(2).max(4),
    phone: z.string().min(6).max(20),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'auth.errorGeneric' });
  }

  const cleanPhone = parsed.data.phone.replace(/[^\d+]/g, '');
  const alreadyUsed = db
    .prepare('SELECT id FROM users WHERE phone = ? AND phone_verified = 1 AND id != ?')
    .get(cleanPhone, user.id);
  if (alreadyUsed) {
    return res.status(409).json({ errorKey: 'auth.errorPhoneAlreadyClaimed' });
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO phone_otps (id, user_id, phone, code, expires_at, used) VALUES (?, ?, ?, ?, ?, 0)').run(
    crypto.randomUUID(),
    user.id,
    cleanPhone,
    code,
    expiresAt
  );
  db.prepare('UPDATE users SET country = ?, phone = ?, updated_at = ? WHERE id = ?').run(
    parsed.data.country,
    cleanPhone,
    new Date().toISOString(),
    user.id
  );

  // Return devPreviewCode only in non-production for preview testing
  res.json({
    ok: true,
    devPreviewCode: isProd ? undefined : code,
  });
});

app.post('/api/auth/phone/verify-otp', requireAuth, rateLimit(10), (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    phone: z.string().min(6).max(20),
    code: z.string().length(6),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'auth.errorGeneric' });
  }

  const cleanPhone = parsed.data.phone.replace(/[^\d+]/g, '');
  const now = new Date().toISOString();
  const otp = db
    .prepare(
      `SELECT * FROM phone_otps WHERE user_id = ? AND phone = ? AND code = ? AND used = 0 AND expires_at > ?
       ORDER BY rowid DESC LIMIT 1`
    )
    .get(user.id, cleanPhone, parsed.data.code, now) as { id: string } | undefined;

  if (!otp) {
    return res.status(400).json({ errorKey: 'auth.errorGeneric' });
  }

  const alreadyUsed = db
    .prepare('SELECT id FROM users WHERE phone = ? AND free_credits_granted = 1 AND id != ?')
    .get(cleanPhone, user.id);
  if (alreadyUsed) {
    return res.status(409).json({ errorKey: 'auth.errorPhoneAlreadyClaimed' });
  }

  db.prepare('UPDATE phone_otps SET used = 1 WHERE id = ?').run(otp.id);

  let granted = false;
  if (!user.free_credits_granted) {
    const grantRow = db.prepare("SELECT value FROM app_settings WHERE key = 'free_grant_amount'").get() as { value: string } | undefined;
    const freeAmount = Number(grantRow?.value ?? '120');
    grantCredits({
      userId: user.id,
      amount: freeAmount,
      source: 'free',
      reason: 'free_grant',
      expiresAt: null,
      meta: { phone: cleanPhone },
    });
    granted = true;
  }

  db.prepare(
    'UPDATE users SET phone = ?, phone_verified = 1, free_credits_granted = 1, updated_at = ? WHERE id = ?'
  ).run(cleanPhone, now, user.id);

  const updated = getAuthedUser(req);
  res.json({
    ok: true,
    granted,
    user: updated,
    balance: getUserCreditBalance(user.id),
  });
});

app.post('/api/auth/onboarding', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    default_reel_language: z.string().min(2).max(5).optional(),
    interested_niches: z.array(z.string()).max(3).optional(),
    completed: z.boolean(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  db.prepare(
    `UPDATE users SET
      default_reel_language = COALESCE(?, default_reel_language),
      interested_niches_json = COALESCE(?, interested_niches_json),
      onboarding_completed = ?,
      updated_at = ?
     WHERE id = ?`
  ).run(
    parsed.data.default_reel_language ?? null,
    parsed.data.interested_niches ? JSON.stringify(parsed.data.interested_niches) : null,
    parsed.data.completed ? 1 : 0,
    new Date().toISOString(),
    user.id
  );

  res.json({ user: getAuthedUser(req) });
});

app.patch('/api/auth/profile', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    display_name: z.string().min(1).max(80),
    default_reel_language: z.string().min(2).max(5),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  db.prepare(
    'UPDATE users SET display_name = ?, default_reel_language = ?, updated_at = ? WHERE id = ?'
  ).run(parsed.data.display_name.trim(), parsed.data.default_reel_language, new Date().toISOString(), user.id);

  res.json({ user: getAuthedUser(req) });
});

app.delete('/api/auth/account', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const mediaRefs = getAllUserMediaRefs(user.id);
    await deleteStorageObjects(mediaRefs);
    await deleteAllUserSupabaseData(user.id);

    // Also clean any legacy /generated/ files if present
    for (const u of mediaRefs) {
      if (u && u.startsWith('/generated/')) {
        const target = path.resolve(GENERATED_DIR, path.basename(u));
        if (target.startsWith(GENERATED_DIR + path.sep) && fs.existsSync(target)) {
          fs.unlinkSync(target);
        }
      }
    }

    db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  } catch (err) {
    console.error('[account-delete]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

// Client error reporting endpoint (authenticated)
app.post('/api/client-errors', requireAuth, rateLimit(30), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    route: z.string().min(1).max(200),
    message: z.string().min(1).max(2000),
    stack: z.string().max(8000).optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false });

  await insertClientError({
    userId: user.id,
    route: parsed.data.route,
    message: parsed.data.message,
    stack: parsed.data.stack ?? null,
    userAgent: req.headers['user-agent'] ?? null,
    meta: parsed.data.meta ?? {},
  });
  res.json({ ok: true });
});

// Flow sessions (upgrade-return persistence in Supabase)
app.post('/api/flow-sessions', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    kind: z.enum(['create_wizard', 'studio_action', 'draft']),
    route: z.string().min(1).max(160),
    step: z.number().int().min(1).max(10).default(1),
    payload: z.record(z.string(), z.unknown()).default({}),
    reason: z.string().max(80).nullable().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });

  try {
    const session = await createFlowSession({
      userId: user.id,
      kind: parsed.data.kind,
      route: parsed.data.route,
      step: parsed.data.step,
      payload: parsed.data.payload,
      reason: parsed.data.reason ?? null,
    });
    res.json(session);
  } catch (err) {
    console.error('[flow-sessions:create]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.get('/api/flow-sessions/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const session = await getFlowSession(req.params.id, user.id);
    if (!session) return res.status(404).json({ errorKey: 'pipeline.errorGeneric' });
    res.json(session);
  } catch (err) {
    console.error('[flow-sessions:get]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.patch('/api/flow-sessions/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    status: z.enum(['pending', 'resumed', 'expired', 'cancelled']).optional(),
    payment_id: z.string().nullable().optional(),
    step: z.number().int().min(1).max(10).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });

  try {
    const updated = await updateFlowSession(req.params.id, user.id, parsed.data);
    if (!updated) return res.status(404).json({ errorKey: 'pipeline.errorGeneric' });
    res.json(updated);
  } catch (err) {
    console.error('[flow-sessions:patch]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

// Multi-draft routes (/api/drafts, /api/drafts/:id)
registerDraftRoutes(app, { requireAuth, rateLimitByUser });

// Legacy single-draft endpoints aliased cleanly to creation_drafts (kind='reel')
app.get('/api/wizard-draft', requireAuth, rateLimitByUser(60), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const draft = await getLegacyReelDraft(user.id);
    res.json({ draft });
  } catch (err) {
    console.error('[wizard-draft:get]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.put('/api/wizard-draft', requireAuth, rateLimitByUser(60), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    step: z.number().int().min(1).max(5),
    payload: z.record(z.string(), z.unknown()),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });

  try {
    const draft = await upsertLegacyReelDraft({
      userId: user.id,
      step: parsed.data.step,
      payload: parsed.data.payload,
    });
    res.json({ draft });
  } catch (err) {
    console.error('[wizard-draft:put]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.delete('/api/wizard-draft', requireAuth, rateLimitByUser(30), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    await deleteLegacyReelDraft(user.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('[wizard-draft:delete]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

// Authenticated studio catalog
app.get('/api/catalog', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const languages = db.prepare('SELECT * FROM languages WHERE active = 1').all();
    const rawNiches = db.prepare('SELECT * FROM niches WHERE active = 1 ORDER BY sort ASC').all();
    let niches: any[] = [];
    try {
      niches = await hydrateNicheRows(rawNiches);
    } catch (err) {
      console.warn('[catalog:niches] niche hydration failed, returning unhydrated niches:', err);
      niches = rawNiches.map((r: any) => ({ ...r, active: Boolean(r.active) }));
    }
    const subNiches = db
      .prepare(
        `SELECT sn.*, r.config_json FROM sub_niches sn
         JOIN recipes r ON r.sub_niche_id = sn.id AND r.active = 1
         WHERE sn.active = 1`
      )
      .all()
      .map((s) => {
        const row = s as Record<string, unknown>;
        return {
          ...row,
          recipe: JSON.parse(String(row.config_json)) as RecipeConfig,
        };
      });

    const rawStyles = db.prepare('SELECT * FROM styles WHERE active = 1').all();
    let styles: any[] = [];
    try {
      styles = await hydrateStyleRows(rawStyles);
    } catch (err) {
      console.warn('[catalog:styles] style hydration failed, returning unhydrated styles:', err);
      styles = rawStyles.map((r: any) => ({ ...r, active: Boolean(r.active), references: [] }));
    }
    queueMissingCoversInBackground();

    const rawCharacters = db
      .prepare('SELECT * FROM characters WHERE is_preset = 1 OR user_id = ? ORDER BY is_preset DESC, created_at DESC')
      .all(user.id);
    let characters: any[] = [];
    try {
      characters = await Promise.all(
        rawCharacters.map(async (c: any) => {
          try {
            return await hydrateCharacterRow(c);
          } catch (rowErr) {
            console.warn('[catalog:characters] row hydration failed:', rowErr);
            return { ...c, master_asset_url: c.master_asset_url || '', is_preset: Boolean(c.is_preset) };
          }
        }),
      );
    } catch (err) {
      console.warn('[catalog:characters] character hydration failed, returning unhydrated characters:', err);
      characters = rawCharacters.map((c: any) => ({
        ...c,
        master_asset_url: c.master_asset_url || '',
        is_preset: Boolean(c.is_preset),
      }));
    }

    const voices = db.prepare('SELECT * FROM voices WHERE active = 1').all().map((v) => {
      const row = v as Record<string, unknown>;
      return {
        ...row,
        tone_tags: JSON.parse(String(row.tone_tags_json || '[]')),
      };
    });

    let musicTracks: any[] = [];
    try {
      musicTracks = await listMusicTracksForUser(user.id);
    } catch (err) {
      console.warn('[catalog:music] music track lookup failed, returning empty list:', err);
      musicTracks = [];
    }

    const plans = db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort ASC').all();
    const priceMap = getPriceMap();
    const keyScenesCharacterShare = getKeyScenesCharacterShare();
    const maxDurationMinutes = getMaxDurationMinutes();
    const whatsappSetting = db.prepare("SELECT value FROM app_settings WHERE key = 'whatsapp_support_url'").get() as { value: string } | undefined;

    const videoSettings = getVideoPricingSettings();
    const userBalance = getUserCreditBalance(user.id);
    const accountTier = getAccountTier(userBalance);
    const freeEligibility = canUseFreeVideo(user.id, 0);
    const enhanceUsage = getPromptEnhanceUsage(user.id, accountTier);
    const videoPlansUsed = getMonthlyVideoPlanCount(user.id);
    const publicVideoCatalog = buildPublicVideoCatalog({
      settings: videoSettings,
      accountTier,
      freeClipsUsed: freeEligibility.clips_used,
      freeBudgetAvailable: freeEligibility.budget_remaining_usd > 0,
      enhancePromptUsed: enhanceUsage.used,
      videoPlansUsed,
    });

    const sfxPricing = getSfxPricing(videoSettings);
    const voicePricing = getPremiumVoiceElevenPricing(videoSettings);
    const creditValueUsd =
      videoSettings.credit_value_xaf > 0 && videoSettings.usd_to_xaf > 0
        ? videoSettings.credit_value_xaf / videoSettings.usd_to_xaf
        : 3.5 / 600;
    const premiumVoiceCreditsPer1kChars = Math.max(
      1,
      Math.ceil(
        (voicePricing.wholesaleUsdPer1kChars * voicePricing.margin) / creditValueUsd,
      ),
    );
    const addonsConfig: AddonsCatalogConfig = {
      premium_voice_enabled: isPremiumVoiceEnabled(),
      sfx_enabled: isSfxEnabled(),
      sfx_apply_to_animated_scenes: videoSettings.sfx_apply_to_animated_scenes,
      sfx_mix_db: videoSettings.sfx_mix_db,
      sfx_min_credits: sfxPricing.minCredits,
      sfx_seconds_per_scene: sfxPricing.secondsPerScene,
      sfx_credits_per_sec: sfxPricing.creditsPerSec,
      premium_voice_credits_per_1k_chars: premiumVoiceCreditsPer1kChars,
      premium_voices: getEnabledPremiumVoices(),
      african_regional_languages: AFRICAN_REGIONAL_LANGUAGES,
    };

    const ugcRecipes = listUgcRecipeSummaries();
    const ugcCatalog = buildPublicUgcCatalog({
      settings: videoSettings,
      categories: ugcRecipes.map((r) => ({
        id: r.category,
        recipe_id: r.id,
        recipe_version: r.version,
        enabled: r.enabled,
        duration_options: r.duration_options,
        lighting_options: r.lighting_options,
        music_mood_tags: r.music_mood_tags,
      })),
    });

    res.json({
      languages,
      niches: niches.map((n) => ({
        ...(n as Record<string, unknown>),
        sub_niches: subNiches.filter((sn) => (sn as Record<string, unknown>).niche_id === (n as Record<string, unknown>).id),
      })),
      styles,
      characters,
      voices,
      musicTracks,
      plans,
      prices: priceMap,
      keyScenesCharacterShare,
      maxDurationMinutes,
      visualDensitySeconds: VISUAL_DENSITY_SECONDS,
      lipsync: getLipSyncCatalogConfig(),
      addons: addonsConfig,
      videoEnabled: publicVideoCatalog.enabled,
      video: publicVideoCatalog,
      ugc: ugcCatalog,
      ugcAccessible: Boolean(ugcCatalog.enabled) || user.role === 'admin',
      whatsappSupportUrl: whatsappSetting?.value || 'https://wa.me/237600000000',
    });
  } catch (err) {
    console.error('[catalog]', err);
    res.status(500).json({ errorKey: 'errors.serverUnavailable', code: 'CATALOG_ERROR' });
  }
});

// Enhance video prompt (0 credits; moderated; per-user rate limit; monthly free-tier cap)
app.post('/api/ai/enhance-prompt', requireAuth, rateLimitByUser(12), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    prompt: z.string().trim().min(3).max(MAX_VIDEO_PROMPT_CHARS),
    orientation: z.enum(['9:16', '16:9']).optional(),
    tier: z.enum(VIDEO_TIERS).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'video.enhancePromptTooShort' });
  }

  try {
    const settings = getVideoPricingSettings();
    if (!settings.video_enabled && user.role !== 'admin') {
      return res.status(403).json({ errorKey: 'video.disabled' });
    }

    const mod = await moderateVideoPrompt(parsed.data.prompt);
    if (!mod.allowed) {
      return res.status(400).json({
        errorKey: mod.reasonKey || 'pipeline.errorModeration',
        retryable: mod.retryable,
        error: mod.message,
      });
    }

    const balance = getUserCreditBalance(user.id);
    const accountTier = getAccountTier(balance);
    const usageBefore = getPromptEnhanceUsage(user.id, accountTier);
    if (!usageBefore.allowed) {
      return res.status(429).json({
        errorKey: 'video.enhanceCapReached',
        upgradeReason: 'enhance_prompt_cap',
        used: usageBefore.used,
        limit: usageBefore.limit,
        remaining: 0,
      });
    }

    const geminiAccountTier = resolveGeminiAccountTier(balance, settings);
    const result = await enhanceVideoPrompt({
      prompt: parsed.data.prompt,
      orientation: parsed.data.orientation,
      tier: parsed.data.tier,
      accountTier: geminiAccountTier,
      textSettings: settings,
    });
    const nextCount = recordPromptEnhanceUsage(user.id);
    const limit = accountTier === 'free' ? settings.enhance_prompt_free_monthly_cap : null;
    const remaining = limit === null ? null : Math.max(0, limit - nextCount);

    res.json({
      prompt: result.enhancedPrompt,
      used: nextCount,
      limit,
      remaining,
    });
  } catch (err) {
    const classified = classifyGeminiError(err, 'text');
    res.status(classified.httpStatus).json({ errorKey: 'video.enhanceError' });
  }
});

// Surprise me topic
app.post('/api/ai/surprise-topic', requireAuth, rateLimit(20), async (req, res) => {
  const schema = z.object({
    sub_niche_id: z.string().optional(),
    niche_id: z.string().optional(),
    language_code: z.string().min(2).max(5).default('en'),
    previous_topic: z.string().max(500).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'wizard.surpriseError' });

  let sn: { name: string; description: string } | undefined;
  if (parsed.data.sub_niche_id) {
    sn = db
      .prepare('SELECT name, description FROM sub_niches WHERE id = ?')
      .get(parsed.data.sub_niche_id) as { name: string; description: string } | undefined;
  }
  if (!sn && parsed.data.niche_id) {
    sn = db
      .prepare('SELECT name, description FROM sub_niches WHERE niche_id = ? AND active = 1 LIMIT 1')
      .get(parsed.data.niche_id) as { name: string; description: string } | undefined;
    if (!sn) {
      sn = db
        .prepare('SELECT name, description FROM niches WHERE id = ?')
        .get(parsed.data.niche_id) as { name: string; description: string } | undefined;
    }
  }

  const lang =
    (db.prepare('SELECT name FROM languages WHERE code = ?').get(parsed.data.language_code) as {
      name: string;
    } | undefined) ?? { name: 'English' };

  const contextName = sn?.name ?? 'Short Motivational & Storytelling Reels';

  try {
    const idea = await generateSurpriseTopic(contextName, lang.name, {
      description: sn?.description,
      previousTopic: parsed.data.previous_topic,
    });
    res.json({
      topic: idea.combined,
      title_suggestion: idea.titleSuggestion,
      concept: idea.concept,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[surprise-topic]', message);
    if (message === 'GEMINI_API_KEY_MISSING') {
      return res.status(503).json({ errorKey: 'wizard.surpriseKeyMissing' });
    }
    res.status(502).json({ errorKey: 'wizard.surpriseError' });
  }
});

// 5 magic reel idea suggestions tailored to user's onboarding niches
app.post('/api/ai/idea-suggestions', requireAuth, rateLimit(20), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    language_code: z.string().min(2).max(5).default('en'),
    previous_ideas: z.array(z.string().max(300)).max(10).optional(),
    interested_niches: z.array(z.string().max(80)).max(10).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ errorKey: 'wizard.surpriseError' });

  const lang =
    (db.prepare('SELECT name FROM languages WHERE code = ?').get(parsed.data.language_code) as {
      name: string;
    } | undefined) ?? { name: 'English' };

  const nicheIds =
    user.interested_niches && user.interested_niches.length > 0
      ? user.interested_niches
      : parsed.data.interested_niches ?? [];

  let nicheContexts: Array<{ name: string; description?: string }> = [];
  if (nicheIds.length > 0) {
    const placeholders = nicheIds.map(() => '?').join(', ');
    nicheContexts = db
      .prepare(`SELECT name, description FROM niches WHERE id IN (${placeholders}) AND active = 1`)
      .all(...nicheIds) as Array<{ name: string; description?: string }>;
  }

  try {
    const ideas = await generateIdeaSuggestions({
      languageName: lang.name,
      nicheContexts,
      previousIdeas: parsed.data.previous_ideas,
    });
    res.json({ ideas });
  } catch (err) {
    const classified = classifyGeminiError(err, 'text');
    console.error('[idea-suggestions]', classified.message);
    if (classified.code === 'AI_NOT_CONFIGURED') {
      return res.status(503).json({ errorKey: 'wizard.surpriseKeyMissing' });
    }
    res.status(classified.httpStatus).json({ errorKey: 'wizard.surpriseError' });
  }
});

// Infer best niche_id and sub_niche_id from a reel idea prompt, or propose a new custom niche
app.post('/api/ai/classify-niche', requireAuth, rateLimit(30), async (req, res) => {
  const schema = z.object({
    idea: z.string().max(1000).optional().default(''),
    instructions: z.string().max(500).optional(),
    attachment_briefs: z
      .array(
        z.object({
          summary: z.string().max(500).optional(),
          key_facts: z.array(z.string().max(240)).max(8).optional(),
          tone: z.string().max(120).optional(),
        }),
      )
      .max(6)
      .optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ niche_id: null, sub_niche_id: null, match: null, suggestion: null });
  }

  const trimmedIdea = parsed.data.idea.trim();
  const hasBriefs = Boolean(
    parsed.data.attachment_briefs?.some((b) => Boolean(b.summary?.trim()) || (b.key_facts?.length ?? 0) > 0),
  );
  if (trimmedIdea.length < 2 && !hasBriefs) {
    return res.status(400).json({ niche_id: null, sub_niche_id: null, match: null, suggestion: null });
  }

  const niches = db
    .prepare('SELECT id, name, description FROM niches WHERE active = 1 ORDER BY sort ASC')
    .all() as Array<{ id: string; name: string; description: string }>;
  const subNiches = db
    .prepare('SELECT id, niche_id, name, description FROM sub_niches WHERE active = 1')
    .all() as Array<{ id: string; niche_id: string; name: string; description: string }>;

  if (niches.length === 0) {
    return res.json({ niche_id: null, sub_niche_id: null, match: null, suggestion: null });
  }

  const catalogForAi = niches.map((n) => ({
    id: n.id,
    name: n.name,
    description: n.description,
    sub_niches: subNiches
      .filter((sn) => sn.niche_id === n.id)
      .map((sn) => ({ id: sn.id, name: sn.name, description: sn.description })),
  }));

  const confidenceThreshold = getVideoPricingSettings().niche_match_confidence_threshold;

  try {
    const raw = await classifyIdeaNiche({
      idea: trimmedIdea,
      attachment_briefs: parsed.data.attachment_briefs,
      instructions: parsed.data.instructions,
      niches: catalogForAi,
      confidenceThreshold,
    });

    if (raw.match) {
      const validSub = raw.match.sub_niche_id
        ? subNiches.find((sn) => sn.id === raw.match?.sub_niche_id)
        : undefined;
      const validNiche = niches.find((n) => n.id === (validSub?.niche_id ?? raw.match?.niche_id));
      if (validNiche) {
        const firstSub = validSub ?? subNiches.find((sn) => sn.niche_id === validNiche.id);
        return res.json({
          niche_id: validNiche.id,
          sub_niche_id: firstSub?.id ?? null,
          match: {
            niche_id: validNiche.id,
            sub_niche_id: firstSub?.id ?? null,
            confidence: raw.match.confidence,
            rationale: raw.match.rationale,
          },
          suggestion: null,
        });
      }
    }

    if (raw.suggestion) {
      const validParent = raw.suggestion.parent_niche_id
        ? niches.find((n) => n.id === raw.suggestion?.parent_niche_id)
        : undefined;
      return res.json({
        niche_id: null,
        sub_niche_id: null,
        match: null,
        suggestion: {
          name: raw.suggestion.name,
          description: raw.suggestion.description,
          parent_niche_id: validParent?.id ?? null,
          rationale: raw.suggestion.rationale,
        },
      });
    }

    return res.json({ niche_id: null, sub_niche_id: null, match: null, suggestion: null });
  } catch (err) {
    console.warn('[classify-niche] fallback to no preselection:', err instanceof Error ? err.message : String(err));
    return res.json({ niche_id: null, sub_niche_id: null, match: null, suggestion: null });
  }
});

// Fallback audio transcription via Gemini audio input (when browser SpeechRecognition is unavailable)
const ALLOWED_TRANSCRIBE_MIMES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/aac',
  'audio/x-m4a',
  'audio/m4a',
]);

app.post('/api/ai/transcribe', requireAuth, rateLimit(20), async (req, res) => {
  const schema = z.object({
    audioBase64: z.string().min(16).max(4_800_000),
    mimeType: z.string().min(3).max(120).default('audio/webm'),
    language_code: z.string().min(2).max(5).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'prompt.micTranscribeError' });
  }

  const baseMime = parsed.data.mimeType.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_TRANSCRIBE_MIMES.has(baseMime)) {
    return res.status(400).json({ errorKey: 'prompt.micTranscribeError' });
  }
  const normalizedMime =
    baseMime === 'audio/mp3'
      ? 'audio/mpeg'
      : baseMime === 'audio/x-m4a' || baseMime === 'audio/m4a'
        ? 'audio/mp4'
        : baseMime;

  const langRow = parsed.data.language_code
    ? (db.prepare('SELECT name FROM languages WHERE code = ?').get(parsed.data.language_code) as {
        name: string;
      } | undefined)
    : undefined;

  try {
    const text = await transcribeVoiceAudio({
      base64Audio: parsed.data.audioBase64,
      mimeType: normalizedMime,
      languageName: langRow?.name,
    });
    res.json({ text });
  } catch (err) {
    const classified = classifyGeminiError(err, 'text');
    console.error('[transcribe]', classified.message);
    res.status(classified.httpStatus).json({ errorKey: 'prompt.micTranscribeError' });
  }
});

// Voice preview synthesis (cached persistently in Supabase Storage `voice-previews/{id}.wav`, deduplicated in-flight)
const VOICE_PREVIEW_SAMPLES: Record<string, string> = {
  en: 'Nobody is coming to save your year, so start quietly before sunrise.',
  fr: 'Personne ne viendra sauver ton année, alors commence avant le lever du jour.',
  es: 'Nadie vendrá a salvar tu año, así que empieza en silencio antes del amanecer.',
  it: 'Nessuno verrà a salvare il tuo anno, quindi inizia prima dell’alba.',
  de: 'Niemand wird dein Jahr retten, also beginne still vor Sonnenaufgang.',
  pt: 'Ninguém virá salvar o seu ano, então comece em silêncio antes do amanhecer.',
};

const inFlightVoicePreviews = new Map<string, Promise<Buffer>>();
const voiceSynthUserBuckets = new Map<string, { count: number; resetAt: number }>();

function sanitizeVoiceLogError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, 'AIza[REDACTED]')
    .replace(/eyJ[0-9A-Za-z_-]+\.[0-9A-Za-z._-]+/g, '[REDACTED_JWT]')
    .replace(/Bearer\s+[0-9A-Za-z._-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 220);
}

function consumeVoiceSynthQuota(userId: string, maxPerMin = 12): boolean {
  const key = `voice-synth:${userId}`;
  const now = Date.now();
  const bucket = voiceSynthUserBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    voiceSynthUserBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (bucket.count >= maxPerMin) return false;
  bucket.count += 1;
  return true;
}

async function getOrCreateVoicePreviewBuffer(
  voice: {
    id: string;
    language: string;
    prebuilt_gemini_voice: string;
    description: string;
  },
  opts?: { userId?: string; isAdmin?: boolean }
): Promise<Buffer> {
  // 1. Cache read (always prefer cached audio for 0 API cost)
  let cached: Buffer | null = null;
  try {
    cached = await getCachedVoicePreviewStrict(voice.id);
  } catch (err) {
    console.warn(`[voice-preview:cache-read] ${voice.id}:`, sanitizeVoiceLogError(err));
  }
  if (cached) return cached;

  const existingPromise = inFlightVoicePreviews.get(voice.id);
  if (existingPromise) return existingPromise;

  if (opts?.userId && !opts.isAdmin && !consumeVoiceSynthQuota(opts.userId, 12)) {
    throw Object.assign(new Error('429 RESOURCE_EXHAUSTED: voice preview rate limit reached'), {
      isQuota: true,
    });
  }

  const genPromise = (async () => {
    // 2. Gemini TTS synthesis
    let wavBuffer: Buffer;
    try {
      const synth = await synthesizeSceneVoiceWav({
        text: VOICE_PREVIEW_SAMPLES[voice.language] ?? VOICE_PREVIEW_SAMPLES.en,
        prebuiltVoiceName: voice.prebuilt_gemini_voice,
        narratorStyle: voice.description,
        languageCode: voice.language,
        voiceSpeed: 1.0,
      });
      wavBuffer = synth.wavBuffer;
    } catch (err) {
      console.error(`[voice-preview:synthesize] ${voice.id}:`, sanitizeVoiceLogError(err));
      throw err;
    }

    // 3. Cache write (non-fatal: never fail preview request if storage write fails)
    try {
      await saveCachedVoicePreview(voice.id, wavBuffer);
    } catch (err) {
      console.warn(`[voice-preview:cache-write] ${voice.id}:`, sanitizeVoiceLogError(err));
    }

    return wavBuffer;
  })();

  inFlightVoicePreviews.set(voice.id, genPromise);
  try {
    return await genPromise;
  } finally {
    inFlightVoicePreviews.delete(voice.id);
  }
}

app.get('/api/voices/:id/preview', requireAuth, rateLimitByUser(30), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const voice = db.prepare('SELECT * FROM voices WHERE id = ? AND active = 1').get(req.params.id) as
    | {
        id: string;
        language: string;
        prebuilt_gemini_voice: string;
        description: string;
      }
    | undefined;
  if (!voice) return res.status(404).json({ code: 'TTS_FAILED', errorKey: 'wizard.previewErrorFailed' });

  try {
    const wavBuffer = await getOrCreateVoicePreviewBuffer(voice, {
      userId: user.id,
      isAdmin: user.role === 'admin',
    });
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(wavBuffer);
  } catch (err) {
    const classified = classifyGeminiError(err, 'tts');
    console.error(`[voice-preview] ${voice.id} failed (${classified.code}):`, sanitizeVoiceLogError(classified.message));
    res.status(classified.httpStatus).json({
      code: classified.code,
      errorKey: classified.errorKey,
    });
  }
});

// Zero-spend audio sample playback for ElevenLabs Eleven v3 preset voices (reads admin pre-stored sample_ref)
app.get('/api/premium-voices/:id/sample', requireAuth, rateLimitByUser(30), async (req, res) => {
  const voice = getPremiumVoiceById(req.params.id);
  if (!voice || !voice.sample_ref) {
    return res.status(404).json({ code: 'SAMPLE_NOT_FOUND', errorKey: 'wizard.previewErrorFailed' });
  }
  const parsedRef = parseStorageRef(voice.sample_ref);
  if (!parsedRef) {
    return res.status(404).json({ code: 'SAMPLE_NOT_FOUND', errorKey: 'wizard.previewErrorFailed' });
  }
  try {
    const buf = await downloadBufferFromStorage(parsedRef.bucket, parsedRef.path);
    if (!buf || buf.length === 0) {
      return res.status(404).json({ code: 'SAMPLE_NOT_FOUND', errorKey: 'wizard.previewErrorFailed' });
    }
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  } catch (err) {
    console.warn(`[premium-voice-sample] failed loading stored sample for ${voice.id}:`, err);
    res.status(404).json({ code: 'SAMPLE_NOT_FOUND', errorKey: 'wizard.previewErrorFailed' });
  }
});

// Post-generation voice rating feedback (thumbs up/down + optional comment)
app.post('/api/voices/feedback', requireAuth, rateLimitByUser(30), (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    project_id: z.string().max(80).nullable().optional(),
    voice_id: z.string().trim().min(1).max(120),
    voice_provider: z.enum(['gemini', 'eleven_v3']),
    language: z.string().trim().min(2).max(10),
    rating: z.enum(['up', 'down']),
    comment: z.string().max(500).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'reel.actionError' });
  }

  let verifiedProjectId: string | null = null;
  if (parsed.data.project_id) {
    const proj = db
      .prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?')
      .get(parsed.data.project_id, user.id) as { id: string } | undefined;
    if (!proj) {
      return res.status(404).json({ errorKey: 'reel.projectNotFound' });
    }
    verifiedProjectId = proj.id;
  }

  const row = insertVoiceFeedback({
    userId: user.id,
    projectId: verifiedProjectId,
    voiceId: parsed.data.voice_id,
    voiceProvider: parsed.data.voice_provider,
    language: parsed.data.language,
    rating: parsed.data.rating,
    comment: parsed.data.comment,
  });

  res.json({ ok: true, feedback: row });
});

// Characters CRUD (real generated portraits stored in Supabase Storage `generated-media`)
app.get('/api/characters', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const raw = db
      .prepare('SELECT * FROM characters WHERE is_preset = 1 OR user_id = ? ORDER BY is_preset DESC, created_at DESC')
      .all(user.id);
    const rows = await Promise.all(raw.map((r) => hydrateCharacterRow(r)));
    res.json(rows);
  } catch (err) {
    console.error('[characters:list]', err);
    res.status(500).json({ errorKey: 'library.characterError' });
  }
});

app.get('/api/characters/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const row = db
    .prepare('SELECT * FROM characters WHERE id = ? AND (is_preset = 1 OR user_id = ?)')
    .get(req.params.id, user.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json({ errorKey: 'library.characterNotFound' });
  res.json(await hydrateCharacterRow(row));
});

app.post('/api/characters', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    name: z.string().trim().min(1).max(60),
    style_id: z.string().min(1),
    custom_prompt: z.string().trim().min(6).max(600).optional(),
    age_range: z.string().trim().min(1).max(30).optional().default('Adult'),
    gender: z.string().trim().min(1).max(30).optional().default('Neutral'),
    hair: z.string().trim().min(1).max(80).optional().default('Natural'),
    outfit: z.string().trim().min(1).max(120).optional().default('Studio attire'),
    mood: z.string().trim().min(1).max(60).optional().default('Confident and warm'),
    signature_item: z.string().trim().min(1).max(80).optional().default('None'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'library.characterValidationError' });

  const style = getActiveStyleById(parsed.data.style_id);
  if (!style) return res.status(400).json({ errorKey: 'wizard.submitErrorStyleInactive' });

  const id = crypto.randomUUID();
  const d = parsed.data;
  const descriptionCard = d.custom_prompt
    ? d.custom_prompt
    : `${d.age_range} ${d.gender}, ${d.hair}, wearing ${d.outfit}, ${d.mood} expression, signature item: ${d.signature_item}.`;

  const imagePrompt = d.custom_prompt
    ? `Front-facing talking avatar studio portrait of ${d.name}: ${d.custom_prompt}. Looking directly at the camera with natural facial symmetry, clear mouth and eyes, chest-up framing. Visual style: ${style.style_card}`
    : `Character reference portrait of ${d.name}: ${descriptionCard}. Visual style: ${style.style_card}`;

  try {
    const portrait = await generateVisualImage({
      prompt: imagePrompt,
      kind: 'character_portrait',
      aspectRatio: '3:4',
      storagePrefix: `characters/${user.id}`,
    });

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO characters (id, user_id, name, style_id, age_range, gender, hair, outfit, mood, signature_item, description_card, master_asset_url, is_preset, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(id, user.id, d.name, d.style_id, d.age_range, d.gender, d.hair, d.outfit, d.mood, d.signature_item, descriptionCard, portrait.storageRef, now);

    const created = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as Record<string, unknown>;
    res.json(await hydrateCharacterRow(created));
  } catch (err) {
    const classified = classifyGeminiError(err, 'image');
    console.error('[characters:create] image gen failed:', classified.message);
    res.status(classified.httpStatus).json({ errorKey: classified.errorKey, code: classified.code });
  }
});

app.post('/api/characters/from-upload', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    name: z.string().trim().min(1).max(60),
    upload_id: z.string().min(1).max(80),
    style_id: z.string().min(1).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'library.characterValidationError' });

  try {
    const uploadRow = await getUploadRow(parsed.data.upload_id, user.id);
    if (!uploadRow || uploadRow.kind !== 'image' || uploadRow.status !== 'ready' || !uploadRow.rights_confirmed) {
      return res.status(400).json({ errorKey: 'uploads.failed' });
    }

    const buffer = await downloadBufferFromStorage(uploadRow.storage_bucket, uploadRow.storage_path);
    if (!buffer || buffer.length === 0) {
      return res.status(400).json({ errorKey: 'uploads.failed' });
    }
    const safety = await inspectCharacterImageForLipSync({
      imageBuffer: buffer,
      mimeType: uploadRow.mime || 'image/jpeg',
    });
    if (!safety.allowed) {
      return res.status(400).json({
        errorKey: 'avatarStudio.errorPortraitUnsafeFace',
        errorDetail: safety.reason,
      });
    }

    const fallbackStyle = db
      .prepare('SELECT id FROM styles WHERE active = 1 ORDER BY rowid ASC LIMIT 1')
      .get() as { id: string } | undefined;
    const styleId =
      (parsed.data.style_id && getActiveStyleById(parsed.data.style_id)?.id) ||
      fallbackStyle?.id ||
      'realistic_human';

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const storageRef = `storage://${uploadRow.storage_bucket}/${uploadRow.storage_path}`;
    db.prepare(
      `INSERT INTO characters (id, user_id, name, style_id, age_range, gender, hair, outfit, mood, signature_item, description_card, master_asset_url, is_preset, created_at)
       VALUES (?, ?, ?, ?, 'Custom', 'Custom', 'Uploaded portrait', 'Uploaded portrait', 'Natural', 'None', ?, ?, 0, ?)`
    ).run(id, user.id, parsed.data.name, styleId, `Uploaded talking avatar portrait (${parsed.data.name})`, storageRef, now);

    const created = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as Record<string, unknown>;
    res.json(await hydrateCharacterRow(created));
  } catch (err) {
    return handleRouteError(res, 'characters:from-upload', err, 'library.characterError');
  }
});

app.patch('/api/characters/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const existing = db.prepare('SELECT * FROM characters WHERE id = ?').get(req.params.id) as
    | {
        id: string;
        user_id: string | null;
        name: string;
        style_id: string;
        age_range: string;
        gender: string;
        hair: string;
        outfit: string;
        mood: string;
        signature_item: string;
        master_asset_url: string;
        is_preset: number;
      }
    | undefined;

  if (!existing) return res.status(404).json({ errorKey: 'library.characterNotFound' });
  if (existing.is_preset || existing.user_id !== user.id) {
    return res.status(403).json({ errorKey: 'library.characterForbidden' });
  }

  const schema = z.object({
    name: z.string().trim().min(1).max(60).optional(),
    style_id: z.string().min(1).optional(),
    age_range: z.string().trim().min(1).max(30).optional(),
    gender: z.string().trim().min(1).max(30).optional(),
    hair: z.string().trim().min(1).max(80).optional(),
    outfit: z.string().trim().min(1).max(120).optional(),
    mood: z.string().trim().min(1).max(60).optional(),
    signature_item: z.string().trim().min(1).max(80).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'library.characterValidationError' });

  const d = parsed.data;
  const nextName = d.name ?? existing.name;
  const nextStyle = d.style_id ?? existing.style_id;
  const nextAge = d.age_range ?? existing.age_range;
  const nextGender = d.gender ?? existing.gender;
  const nextHair = d.hair ?? existing.hair;
  const nextOutfit = d.outfit ?? existing.outfit;
  const nextMood = d.mood ?? existing.mood;
  const nextSig = d.signature_item ?? existing.signature_item;

  const style = getActiveStyleById(nextStyle);
  if (!style) return res.status(400).json({ errorKey: 'wizard.submitErrorStyleInactive' });

  const descriptionCard = `${nextAge} ${nextGender}, ${nextHair}, wearing ${nextOutfit}, ${nextMood} expression, signature item: ${nextSig}.`;

  try {
    const portrait = await generateVisualImage({
      prompt: `Character reference portrait of ${nextName}: ${descriptionCard}. Visual style: ${style.style_card}`,
      kind: 'character_portrait',
      aspectRatio: '3:4',
      storagePrefix: `characters/${user.id}`,
    });

    const oldUrl = existing.master_asset_url;
    db.prepare(
      `UPDATE characters
       SET name = ?, style_id = ?, age_range = ?, gender = ?, hair = ?, outfit = ?, mood = ?, signature_item = ?, description_card = ?, master_asset_url = ?
       WHERE id = ? AND user_id = ? AND is_preset = 0`
    ).run(
      nextName,
      nextStyle,
      nextAge,
      nextGender,
      nextHair,
      nextOutfit,
      nextMood,
      nextSig,
      descriptionCard,
      portrait.storageRef,
      existing.id,
      user.id
    );

    if (oldUrl && oldUrl !== portrait.storageRef) {
      await deleteStorageObjects([oldUrl]);
    }

    const updated = db.prepare('SELECT * FROM characters WHERE id = ?').get(existing.id) as Record<string, unknown>;
    res.json(await hydrateCharacterRow(updated));
  } catch (err) {
    const classified = classifyGeminiError(err, 'image');
    console.error('[characters:patch] image gen failed:', classified.message);
    res.status(classified.httpStatus).json({ errorKey: classified.errorKey, code: classified.code });
  }
});

app.delete('/api/characters/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const existing = db
    .prepare('SELECT id, user_id, master_asset_url, is_preset FROM characters WHERE id = ?')
    .get(req.params.id) as
    | { id: string; user_id: string | null; master_asset_url: string; is_preset: number }
    | undefined;

  if (!existing) return res.status(404).json({ errorKey: 'library.characterNotFound' });
  if (existing.is_preset || existing.user_id !== user.id) {
    return res.status(403).json({ errorKey: 'library.characterForbidden' });
  }

  db.prepare('UPDATE projects SET character_id = NULL WHERE character_id = ? AND user_id = ?').run(existing.id, user.id);
  db.prepare('DELETE FROM characters WHERE id = ? AND user_id = ? AND is_preset = 0').run(existing.id, user.id);
  await deleteStorageObjects([existing.master_asset_url]);

  res.json({ ok: true, id: existing.id });
});

// User uploads — direct-to-Supabase Storage signed upload flow with magic-byte + duration verification
const ALLOWED_UPLOAD_EXT_BY_MIME: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/ogg': '.ogg',
  'application/ogg': '.ogg',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'multipart/x-zip': '.zip',
};

const MAX_ANY_REFERENCE_BYTES = Math.max(
  REFERENCE_UPLOAD_CONFIG.limitsByCategory.pdf.maxBytes,
  REFERENCE_UPLOAD_CONFIG.limitsByCategory.image.maxBytes,
  REFERENCE_UPLOAD_CONFIG.limitsByCategory.audio.maxBytes,
  REFERENCE_UPLOAD_CONFIG.limitsByCategory.video.maxBytes,
  REFERENCE_UPLOAD_CONFIG.limitsByCategory.zip.maxBytes,
);

app.get('/api/uploads', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const items = await listUserUploadsWithSignedUrls(user.id);
    res.json(items);
  } catch (err) {
    console.error('[uploads:list]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.post('/api/uploads/init', requireAuth, rateLimit(30), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    kind: z.enum(['image', 'audio', 'voice', 'reference']),
    filename: z.string().trim().min(1).max(160),
    mime: z.string().min(1).max(80),
    size: z.number().int().min(1),
    rights_confirmed: z.boolean(),
    training_consent: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'uploads.errorInvalidType' });
  }

  const { kind, filename, mime, size, rights_confirmed, training_consent } = parsed.data;
  if (rights_confirmed !== true) {
    return res.status(400).json({ errorKey: 'uploads.rightsRequired' });
  }

  const cleanMime = mime.split(';')[0].trim().toLowerCase();
  let normalizedMime = cleanMime;

  if (kind === 'reference') {
    const resolvedMime =
      getReferenceCategoryForMime(cleanMime)
        ? cleanMime
        : cleanMime === 'application/octet-stream' && getReferenceCategoryForFilename(filename)
          ? inferReferenceMime(filename, '')
          : '';
    const refCategory = resolvedMime ? getReferenceCategoryForMime(resolvedMime) : null;
    if (!refCategory || !ALLOWED_UPLOAD_EXT_BY_MIME[resolvedMime]) {
      return res.status(400).json({ errorKey: 'uploads.errorRefUnsupported' });
    }
    const maxForCategory = REFERENCE_UPLOAD_CONFIG.limitsByCategory[refCategory].maxBytes;
    if (size > maxForCategory) {
      return res.status(413).json({
        errorKey: 'uploads.errorRefTooLarge',
        errorDetail: formatMegabytes(maxForCategory),
      });
    }
    normalizedMime = resolvedMime;
  } else if (kind === 'voice') {
    if (size > CUSTOM_NARRATION_CONFIG.maxBytes) {
      return res.status(413).json({
        errorKey: 'uploads.errorVoiceTooLarge',
        errorDetail: formatMegabytes(CUSTOM_NARRATION_CONFIG.maxBytes),
      });
    }
    const resolvedMime =
      CUSTOM_NARRATION_CONFIG.mimes.includes(cleanMime)
        ? cleanMime
        : inferCustomNarrationMime(filename, cleanMime);
    if (!resolvedMime || !ALLOWED_UPLOAD_EXT_BY_MIME[resolvedMime]) {
      return res.status(400).json({ errorKey: 'uploads.errorVoiceUnsupported' });
    }
    normalizedMime = resolvedMime;
  } else {
    if (size > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ errorKey: 'uploads.errorTooLarge' });
    }
    const extCheck = ALLOWED_UPLOAD_EXT_BY_MIME[cleanMime];
    const isMediaOk = cleanMime.startsWith('image/') || cleanMime.startsWith('audio/');
    if (!extCheck || !isMediaOk) {
      return res.status(400).json({ errorKey: 'uploads.errorInvalidType' });
    }
    const isImageMime = cleanMime.startsWith('image/');
    if ((kind === 'image' && !isImageMime) || (kind !== 'image' && isImageMime)) {
      return res.status(400).json({ errorKey: 'uploads.errorInvalidType' });
    }
  }

  const ext = ALLOWED_UPLOAD_EXT_BY_MIME[normalizedMime];
  if (!ext) {
    return res.status(400).json({
      errorKey:
        kind === 'reference'
          ? 'uploads.errorRefUnsupported'
          : kind === 'voice'
            ? 'uploads.errorVoiceUnsupported'
            : 'uploads.errorInvalidType',
    });
  }

  try {
    const uploadId = crypto.randomUUID();
    const storagePath = `${user.id}/${kind}/${uploadId}${ext}`;
    const row = await createPendingUpload({
      id: uploadId,
      userId: user.id,
      kind,
      filename,
      mime: normalizedMime,
      size,
      storageBucket: BUCKETS.USER_UPLOADS,
      storagePath,
      rightsConfirmed: true,
    });
    const signed = await createSignedUploadUrl(BUCKETS.USER_UPLOADS, storagePath);
    try {
      db.prepare(
        `INSERT OR REPLACE INTO upload_consents (upload_id, user_id, training_consent, updated_at)
         VALUES (?, ?, ?, ?)`,
      ).run(row.id, user.id, training_consent ? 1 : 0, new Date().toISOString());
    } catch (consentErr) {
      console.warn('[uploads:init] failed storing training_consent:', consentErr);
    }
    res.json({
      uploadId: row.id,
      signedUrl: signed.signedUrl,
      token: signed.token,
      storagePath,
    });
  } catch (err) {
    console.error('[uploads:init]', err);
    res.status(500).json({ errorKey: 'uploads.errorNetwork' });
  }
});

app.post('/api/uploads/:id/complete', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const row = await getUploadRow(req.params.id, user.id);
    if (!row) return res.status(404).json({ errorKey: 'uploads.failed' });

    const buffer = await downloadBufferFromStorage(row.storage_bucket, row.storage_path);
    if (!buffer || buffer.length === 0) {
      await markUploadFailed(row.id, user.id);
      return res.status(400).json({ errorKey: 'uploads.failed' });
    }

    if (row.kind === 'reference') {
      if (buffer.length > MAX_ANY_REFERENCE_BYTES) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(413).json({
          errorKey: 'uploads.errorRefTooLarge',
          errorDetail: formatMegabytes(MAX_ANY_REFERENCE_BYTES),
        });
      }

      const detected = detectReferenceFileType(buffer, row.mime);
      if (!detected) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(400).json({ errorKey: 'uploads.errorRefUnsupported' });
      }

      const maxForCat = REFERENCE_UPLOAD_CONFIG.limitsByCategory[detected.category].maxBytes;
      if (buffer.length > maxForCat) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(413).json({
          errorKey: 'uploads.errorRefTooLarge',
          errorDetail: formatMegabytes(maxForCat),
        });
      }

      let durationS: number | null = null;
      if (detected.category === 'video') {
        durationS = measureVideoDurationSec(
          buffer,
          detected.mime as 'video/mp4' | 'video/quicktime' | 'video/webm',
        );
        if (
          durationS !== null &&
          durationS > REFERENCE_UPLOAD_CONFIG.videoMaxDurationSeconds
        ) {
          await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
          await markUploadFailed(row.id, user.id);
          return res.status(400).json({
            errorKey: 'uploads.errorVideoTooLong',
            errorDetail: String(REFERENCE_UPLOAD_CONFIG.videoMaxDurationSeconds),
          });
        }
      } else if (detected.category === 'audio') {
        durationS = measureAudioDurationSec(
          buffer,
          detected.mime as 'audio/mpeg' | 'audio/wav' | 'audio/mp4',
        );
        if (
          durationS !== null &&
          durationS > REFERENCE_UPLOAD_CONFIG.audioMaxDurationSeconds
        ) {
          await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
          await markUploadFailed(row.id, user.id);
          return res.status(400).json({ errorKey: 'uploads.errorAudioTooLong' });
        }
      }

      try {
        const { brief, skippedFiles } = await ingestAndAnalyzeReferenceUpload({
          buffer,
          mime: detected.mime,
          category: detected.category,
          filename: row.filename,
        });

        const readyUpload = await markUploadReady({
          id: row.id,
          userId: user.id,
          mime: detected.mime,
          size: buffer.length,
          durationS,
          referenceBrief: brief,
          skippedFiles,
        });

        return res.json({ upload: readyUpload, musicTrack: null });
      } catch (ingestErr) {
        if (ingestErr instanceof ReferenceIngestError) {
          await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
          await markUploadFailed(row.id, user.id);
          return res.status(400).json({
            errorKey: ingestErr.errorKey,
            errorDetail: ingestErr.details || ingestErr.message,
          });
        }
        await markUploadFailed(row.id, user.id);
        const classified = classifyGeminiError(ingestErr, 'upload');
        const rawErrMsg = (ingestErr instanceof Error ? ingestErr.message : String(ingestErr))
          .replace(/AIza[0-9A-Za-z\-_]+/g, '[redacted-key]')
          .slice(0, 240);
        console.error('[uploads:complete] reference analysis failed:', {
          uploadId: row.id,
          category: detected.category,
          mime: detected.mime,
          size: buffer.length,
          code: classified.code,
          errorKey: classified.errorKey,
          raw: rawErrMsg,
        });
        return res.status(classified.httpStatus).json({
          errorKey: classified.errorKey,
          code: classified.code,
        });
      }
    }

    if (row.kind === 'voice') {
      if (buffer.length > CUSTOM_NARRATION_CONFIG.maxBytes) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(413).json({
          errorKey: 'uploads.errorVoiceTooLarge',
          errorDetail: formatMegabytes(CUSTOM_NARRATION_CONFIG.maxBytes),
        });
      }

      const detectedMime = detectRealFileType(buffer);
      if (!detectedMime || !detectedMime.startsWith('audio/')) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(400).json({ errorKey: 'uploads.errorVoiceUnsupported' });
      }

      const durationMs = await probeAudioDurationMsWithFfprobe(buffer, detectedMime);
      if (durationMs !== null && durationMs > CUSTOM_NARRATION_CONFIG.maxDurationSeconds * 1000) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(400).json({ errorKey: 'uploads.voiceTooLong' });
      }

      const durationS = durationMs !== null ? Math.max(1, Math.round(durationMs / 1000)) : null;
      const readyUpload = await markUploadReady({
        id: row.id,
        userId: user.id,
        mime: detectedMime,
        size: buffer.length,
        durationS,
      });

      const languageCode = typeof req.body?.language_code === 'string' ? req.body.language_code.trim() : '';
      const langRow = languageCode
        ? (db.prepare('SELECT name FROM languages WHERE code = ?').get(languageCode) as { name: string } | undefined)
        : undefined;

      const ingestRow = startCustomNarrationIngestJob({
        uploadId: row.id,
        userId: user.id,
        languageName: langRow?.name,
      });
      const ingest = await hydrateNarrationIngestRow(ingestRow);
      return res.json({ upload: readyUpload, musicTrack: null, ingest });
    }

    if (buffer.length > MAX_UPLOAD_BYTES) {
      await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
      await markUploadFailed(row.id, user.id);
      return res.status(413).json({ errorKey: 'uploads.errorTooLarge' });
    }

    const detectedMime = detectRealFileType(buffer);
    const expectsImage = row.kind === 'image';
    const isDetectedImage = detectedMime?.startsWith('image/') ?? false;
    if (!detectedMime || expectsImage !== isDetectedImage) {
      await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
      await markUploadFailed(row.id, user.id);
      return res.status(400).json({ errorKey: 'uploads.errorInvalidType' });
    }

    let durationS: number | null = null;
    if (!expectsImage) {
      durationS = measureAudioDurationSec(buffer, detectedMime);
      if (durationS !== null && durationS > MAX_AUDIO_DURATION_S) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(400).json({ errorKey: 'uploads.errorAudioTooLong' });
      }
    }

    const uploadPurpose = String(req.body?.purpose ?? req.query?.purpose ?? '').trim().toLowerCase();
    if (expectsImage && uploadPurpose === 'ugc_product') {
      if (!row.rights_confirmed) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(400).json({
          errorKey: 'uploads.rightsRequired',
          code: 'VIDEO_IMAGE_CONSENT_REQUIRED',
          retryable: false,
          error: 'You must confirm rights before uploading a UGC product photo.',
        });
      }
      const { inspectUploadedImageForUgc } = await import('./server/ugc/productSheet.ts');
      const ugcCheck = await inspectUploadedImageForUgc({
        imageBuffer: buffer,
        mimeType: detectedMime,
        rightsConfirmed: Boolean(row.rights_confirmed),
      });
      if (!ugcCheck.allowed) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(400).json({
          errorKey: ugcCheck.retryable ? 'uploads.tryAgain' : 'uploads.failed',
          code: ugcCheck.code,
          retryable: ugcCheck.retryable,
          error: ugcCheck.reason,
        });
      }
    } else if (expectsImage && uploadPurpose === 'video') {
      const safety = await inspectUploadedImageForVideo({
        imageBuffer: buffer,
        mimeType: detectedMime,
        rightsConfirmed: Boolean(row.rights_confirmed),
      });
      if (!safety.allowed) {
        await deleteStorageObjects([`storage://${row.storage_bucket}/${row.storage_path}`]);
        await markUploadFailed(row.id, user.id);
        return res.status(400).json({
          errorKey: safety.retryable ? 'uploads.tryAgain' : 'uploads.failed',
          code: safety.code,
          retryable: safety.retryable,
          error: safety.reason,
        });
      }
    }

    const readyUpload = await markUploadReady({
      id: row.id,
      userId: user.id,
      mime: detectedMime,
      size: buffer.length,
      durationS,
    });

    let musicTrack = null;
    if (row.kind === 'audio') {
      const cleanTitle = row.filename.replace(/\.[^/.]+$/, '').slice(0, 80) || 'Uploaded Track';
      musicTrack = await upsertMusicTrack({
        id: `usr_${row.id}`,
        title: cleanTitle,
        moodTags: ['uploaded'],
        nicheTags: [],
        bpm: 90,
        durationS: durationS ?? 30,
        storageBucket: row.storage_bucket,
        storagePath: row.storage_path,
        source: 'user',
        userId: user.id,
        licenseNote: 'User uploaded audio (rights confirmed)',
        active: true,
      });
    }

    res.json({ upload: readyUpload, musicTrack });
  } catch (err) {
    console.error('[uploads:complete]', err);
    res.status(500).json({ errorKey: 'uploads.failed' });
  }
});

app.post('/api/narration/ingest', requireAuth, rateLimit(20), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    upload_id: z.string().min(1).max(80),
    language_code: z.string().min(2).max(10).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'uploads.failed' });
  }

  try {
    const upload = await getUploadRow(parsed.data.upload_id, user.id);
    if (!upload || upload.kind !== 'voice' || upload.status !== 'ready' || !upload.rights_confirmed) {
      return res.status(404).json({ errorKey: 'uploads.failed' });
    }
    const langRow = parsed.data.language_code
      ? (db.prepare('SELECT name FROM languages WHERE code = ?').get(parsed.data.language_code) as { name: string } | undefined)
      : undefined;

    const row = startCustomNarrationIngestJob({
      uploadId: upload.id,
      userId: user.id,
      languageName: langRow?.name,
    });
    res.json({ ingest: await hydrateNarrationIngestRow(row) });
  } catch (err) {
    console.error('[narration:ingest]', err);
    res.status(500).json({ errorKey: 'uploads.voiceIngestFailed' });
  }
});

app.get('/api/narration/ingest/:uploadId', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const row = getNarrationIngestRow(req.params.uploadId);
    if (!row || row.user_id !== user.id) {
      return res.status(404).json({ errorKey: 'uploads.failed' });
    }
    res.json({ ingest: await hydrateNarrationIngestRow(row) });
  } catch (err) {
    console.error('[narration:ingest:get]', err);
    res.status(500).json({ errorKey: 'uploads.voiceIngestFailed' });
  }
});

app.delete('/api/uploads/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    await deleteUserUpload(req.params.id, user.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('[uploads:delete]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

function normalizeSelectedCharacterSelection(input: {
  character_id?: string | null;
  character_ids?: string[];
  character_mode?: CharacterConsistencyMode;
}): { characterIds: string[]; characterMode: CharacterConsistencyMode } {
  let ids: string[] = [];
  if (Array.isArray(input.character_ids)) {
    ids = input.character_ids.map((s) => s.trim()).filter(Boolean);
  } else if (input.character_id && input.character_id.trim()) {
    ids = [input.character_id.trim()];
  }
  const uniqueIds = Array.from(new Set(ids)).slice(0, MAX_PROJECT_CHARACTERS);
  const mode: CharacterConsistencyMode =
    uniqueIds.length === 0
      ? 'off'
      : input.character_mode ?? 'every_scene';
  return { characterIds: mode === 'off' ? [] : uniqueIds, characterMode: mode };
}

// Authoritative server-side credit quote & free-plan restriction check
// Ignores any client-sent prices/totals and strips admin cost estimates for normal users.
function handleAuthoritativeQuote(req: Request, res: Response) {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    style_id: z.string().min(1),
    voice_id: z.string().optional().default(''),
    voice_provider: z.enum(['gemini', 'eleven_v3']).optional().default('gemini'),
    premium_voice_id: z.string().nullable().optional(),
    sfx_enabled: z.boolean().optional().default(false),
    length_tier: z.number().min(MIN_DURATION_SECONDS).max(MAX_DURATION_SECONDS).optional(),
    duration_seconds: z.number().min(MIN_DURATION_SECONDS).max(MAX_DURATION_SECONDS).optional(),
    duration_minutes: z
      .number()
      .min(MIN_DURATION_SECONDS / 60)
      .max(MAX_DURATION_MINUTES)
      .optional(),
    aspect_ratio: z.enum(['9:16', '16:9']).default('9:16'),
    visual_density: z.enum(['rich', 'balanced', 'economy']).default('rich'),
    character_id: z.string().nullable().optional(),
    character_ids: z.array(z.string()).max(MAX_PROJECT_CHARACTERS).optional(),
    character_mode: z.enum(['off', 'key_scenes', 'every_scene']).optional(),
    user_supplied_music: z.boolean().optional(),
    user_supplied_voice: z.boolean().optional(),
    narration_source: z.enum(['ai', 'custom', 'none']).optional(),
    no_voice: z.boolean().optional(),
    reference_count: z.number().int().min(0).max(REFERENCE_UPLOAD_CONFIG.maxFilesPerPrompt).optional().default(0),
    talking_character_enabled: z.boolean().optional().default(false),
    lipsync_model: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'wizard.quoteError' });

  const d = parsed.data;
  const rawRequestedSeconds =
    d.duration_seconds ??
    (d.duration_minutes !== undefined ? Math.round(d.duration_minutes * 60) : undefined) ??
    d.length_tier;
  if (rawRequestedSeconds === undefined || !Number.isFinite(rawRequestedSeconds)) {
    return res.status(400).json({ errorKey: 'wizard.quoteError' });
  }

  const style = getActiveStyleById(d.style_id);
  if (!style) return res.status(400).json({ errorKey: 'wizard.submitErrorStyleInactive' });

  const isNoVoice = Boolean(d.no_voice) || d.narration_source === 'none';
  const isCustomVoice = !isNoVoice && (Boolean(d.user_supplied_voice) || d.narration_source === 'custom');
  const narrationSource: NarrationSource = isNoVoice ? 'none' : isCustomVoice ? 'custom' : 'ai';

  const voice = isNoVoice ? null : (d.voice_id ? getActiveVoiceById(d.voice_id) : undefined);
  if (!isNoVoice && !voice) return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });

  const useElevenV3 = !isNoVoice && !isCustomVoice && d.voice_provider === 'eleven_v3';
  const useSfx = Boolean(d.sfx_enabled);

  if (useElevenV3) {
    if (!isPremiumVoiceEnabled()) {
      return res.status(400).json({ errorKey: 'wizard.premiumVoiceDisabled' });
    }
    const premiumVoice = d.premium_voice_id ? getPremiumVoiceById(d.premium_voice_id) : undefined;
    if (!premiumVoice || !premiumVoice.enabled) {
      return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });
    }
  }
  if (useSfx && !isSfxEnabled()) {
    return res.status(400).json({ errorKey: 'wizard.sfxDisabled' });
  }

  const maxDurationMinutes = getMaxDurationMinutes();
  const { durationSeconds, clamped } = clampDurationSeconds(
    rawRequestedSeconds,
    maxDurationMinutes,
  );

  const bal = getUserCreditBalance(user.id);
  const onlyFreeCredits = bal.plan_credits === 0 && bal.topup_credits === 0 && bal.free_credits > 0;
  const accountTier = getAccountTier(bal);
  const isPaidAccount = accountTier === 'paid' && !onlyFreeCredits;
  const { characterIds, characterMode } = normalizeSelectedCharacterSelection(d);
  const talkingEnabled = !isNoVoice && Boolean(d.talking_character_enabled) && characterIds.length > 0 && characterMode !== 'off';
  const pricingSettings = getVideoPricingSettings();

  const quote = quoteReelWithAddons({
    durationSeconds,
    aspectRatio: normalizeAspectRatio(d.aspect_ratio),
    visualDensity: normalizeVisualDensity(d.visual_density),
    hasCharacter: characterIds.length > 0,
    characterMode,
    keyScenesShare: getKeyScenesCharacterShare(),
    styleMultiplier: style.image_cost_multiplier,
    voiceTier: voice?.tier ?? 'standard',
    userSuppliedMusic: d.user_supplied_music,
    userSuppliedVoice: isCustomVoice,
    noVoice: isNoVoice,
    narrationSource,
    referenceCount: d.reference_count,
    talkingCharacterEnabled: talkingEnabled,
    lipsyncModel: normalizeLipSyncModelId(d.lipsync_model, getLipSyncDefaultModelId()),
    lipsyncMaxClipSeconds: getLipSyncMaxClipSeconds(),
    prices: getPriceMap(),
    voiceProvider: useElevenV3 ? 'eleven_v3' : 'gemini',
    sfxEnabled: useSfx,
    pricingSettings,
  });

  let blockedReason: UpgradeReason | null = null;
  let blockedErrorKey: string | null = null;
  if (useElevenV3 && !isPaidAccount) {
    blockedReason = 'premium_voice';
    blockedErrorKey = 'wizard.submitErrorFreeVoice';
  } else if (useSfx && !isPaidAccount) {
    blockedReason = 'sfx_addon';
    blockedErrorKey = 'wizard.submitErrorFreeSfx';
  } else if (onlyFreeCredits && !isNoVoice && !isCustomVoice && voice && voice.tier === 'premium') {
    blockedReason = 'premium_voice';
    blockedErrorKey = 'wizard.submitErrorFreeVoice';
  } else if (onlyFreeCredits && durationSeconds > 30) {
    blockedReason = 'length_tier';
    blockedErrorKey = 'wizard.submitErrorFreeLength';
  } else if (bal.total < quote.total) {
    blockedReason = 'insufficient_credits';
    blockedErrorKey = 'wizard.insufficientTitle';
  }

  const payload: Record<string, unknown> = {
    quote,
    onlyFreeCredits,
    allowed: blockedReason === null,
    blockedReason,
    blockedErrorKey,
    shortfall: Math.max(0, quote.total - bal.total),
    availableCredits: bal.total,
    durationSeconds,
    requestedDurationSeconds: Math.round(rawRequestedSeconds),
    clamped,
    maxDurationMinutes,
    clampMessageKey: clamped ? 'wizard.durationClamped' : null,
  };

  if (user.role === 'admin') {
    const unitCosts = getAdminUnitCostSettings();
    const adminEst = calculateAdminApiCostEstimate({
      quote,
      unitCosts,
    });
    if (useElevenV3 || useSfx) {
      const ttsUsd = useElevenV3
        ? estimateElevenV3WholesaleUsd(quote.eleven_v3_chars ?? 0)
        : adminEst.breakdown_usd.tts_usd;
      const sfxUsd = useSfx
        ? estimateSfxWholesaleUsd(quote.sfx_seconds ?? 0)
        : 0;
      const nextApiUsd = Number(
        (
          adminEst.breakdown_usd.script_usd +
          adminEst.breakdown_usd.images_usd +
          ttsUsd +
          adminEst.breakdown_usd.reference_analysis_usd +
          (adminEst.breakdown_usd.lipsync_usd ?? 0) +
          sfxUsd
        ).toFixed(4),
      );
      const nextCostXaf = Math.round(nextApiUsd * unitCosts.usd_to_xaf);
      const nextMarginXaf = adminEst.estimated_revenue_xaf - nextCostXaf;
      adminEst.breakdown_usd.tts_usd = Number(ttsUsd.toFixed(4));
      adminEst.breakdown_usd.sfx_usd = Number(sfxUsd.toFixed(4));
      adminEst.estimated_api_cost_usd = nextApiUsd;
      adminEst.estimated_api_cost_xaf = nextCostXaf;
      adminEst.estimated_margin_xaf = nextMarginXaf;
      adminEst.estimated_margin_pct =
        adminEst.estimated_revenue_xaf > 0
          ? Number(((nextMarginXaf / adminEst.estimated_revenue_xaf) * 100).toFixed(1))
          : 0;
    }
    payload.admin_cost_estimate = adminEst;
  }

  res.json(payload);
}

app.post('/api/quote', requireAuth, handleAuthoritativeQuote);
app.post('/api/projects/quote', requireAuth, handleAuthoritativeQuote);

// Projects & Generation
app.get('/api/projects', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const rows = db
      .prepare(
        `SELECT p.*, n.name as niche_name, sn.name as sub_niche_name, st.name as style_name, st.image_cost_multiplier as style_multiplier, v.name as voice_name, c.name as character_name
         FROM projects p
         LEFT JOIN niches n ON n.id = p.niche_id
         LEFT JOIN sub_niches sn ON sn.id = p.sub_niche_id
         LEFT JOIN styles st ON st.id = p.style_id
         LEFT JOIN voices v ON v.id = p.voice_id
         LEFT JOIN characters c ON c.id = p.character_id
         WHERE p.user_id = ?
         ORDER BY p.created_at DESC`
      )
      .all(user.id);

    const activeJobsRows = db
      .prepare(
        `SELECT j.*
         FROM jobs j
         JOIN projects p ON p.id = j.project_id
         WHERE p.user_id = ? AND (j.type = 'generate_reel' OR j.kind = 'generate_reel')
           AND (j.status IN ('queued', 'running', 'stopping') OR p.status = 'creating')
         ORDER BY j.created_at DESC`,
      )
      .all(user.id) as Array<Record<string, unknown>>;

    const jobByProject = new Map<string, Record<string, unknown>>();
    for (const jr of activeJobsRows) {
      const pid = String(jr.project_id);
      if (!jobByProject.has(pid)) {
        jobByProject.set(pid, jr);
      }
    }

    const tracks = await listMusicTracksForUser(user.id).catch((err) => {
      console.warn('[projects:list] music track lookup failed:', err);
      return [];
    });
    const trackMap = new Map(tracks.map((t) => [t.id, t]));

    const hydrated = await Promise.all(
      rows.map(async (r: any) => {
        const base = await hydrateProjectSummary(r);
        const track = base.music_track_id ? trackMap.get(base.music_track_id) : null;
        return {
          ...base,
          music_title: track?.title ?? null,
          job: jobByProject.get(String(r.id)) ?? null,
        };
      })
    );
    res.json(hydrated);
  } catch (err) {
    console.error('[projects:list]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.get('/api/projects/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const project = db
      .prepare(
        `SELECT p.*, n.name as niche_name, sn.name as sub_niche_name, st.name as style_name, st.image_cost_multiplier as style_multiplier, v.name as voice_name, c.name as character_name
         FROM projects p
         LEFT JOIN niches n ON n.id = p.niche_id
         LEFT JOIN sub_niches sn ON sn.id = p.sub_niche_id
         LEFT JOIN styles st ON st.id = p.style_id
         LEFT JOIN voices v ON v.id = p.voice_id
         LEFT JOIN characters c ON c.id = p.character_id
         WHERE p.id = ? AND p.user_id = ?`
      )
      .get(req.params.id, user.id) as Record<string, unknown> | undefined;

    if (!project) return res.status(404).json({ errorKey: 'reel.loadError' });

    const rawScenes = db.prepare('SELECT * FROM scenes WHERE project_id = ? ORDER BY idx ASC').all(req.params.id);
    const scenes = await Promise.all(rawScenes.map((s) => hydrateSceneRow(s)));
    const hydratedProject = await hydrateProjectSummary(project);

    let resolvedCharacterName = hydratedProject.character_name as string | null | undefined;
    if (Array.isArray(hydratedProject.character_ids) && hydratedProject.character_ids.length > 1) {
      const names = (hydratedProject.character_ids as string[])
        .map((cid: string) => (db.prepare('SELECT name FROM characters WHERE id = ?').get(cid) as { name: string } | undefined)?.name)
        .filter((name: string | undefined): name is string => Boolean(name));
      if (names.length > 0) resolvedCharacterName = names.join(' & ');
    }

    const musicTrack = hydratedProject.music_track_id
      ? await getMusicTrackById(String(hydratedProject.music_track_id))
      : null;

    const job = db
      .prepare(
        "SELECT * FROM jobs WHERE project_id = ? AND (type = 'generate_reel' OR kind = 'generate_reel') ORDER BY created_at DESC LIMIT 1"
      )
      .get(req.params.id) as Record<string, unknown> | undefined;
    const events = job
      ? db.prepare('SELECT * FROM job_events WHERE job_id = ? ORDER BY created_at ASC').all(String(job.id))
      : [];

    const rawRenderJob = db
      .prepare(
        "SELECT * FROM jobs WHERE project_id = ? AND (type = 'render_video' OR kind = 'render_video') ORDER BY created_at DESC LIMIT 1"
      )
      .get(req.params.id) as Record<string, unknown> | undefined;
    const renderJob = rawRenderJob ? await hydrateJobRow(rawRenderJob, project.rendered_video_ref as string | undefined) : null;
    const renderCost = getRenderCreditCost(Number(hydratedProject.length_tier ?? 60), getPriceMap());
    const renderedVideoUrl =
      typeof project.rendered_video_ref === 'string' && project.rendered_video_ref.trim()
        ? await resolveSignedUrl(project.rendered_video_ref.trim(), 3600).catch(() => null)
        : null;

    res.json({
      ...hydratedProject,
      character_name: resolvedCharacterName ?? null,
      music_title: musicTrack?.title ?? null,
      music_audio_url: musicTrack?.audio_url ?? null,
      rendered_video_url: renderedVideoUrl,
      scenes,
      job: job ? { ...job, events } : null,
      render_job: renderJob,
      render_cost: renderCost,
    });
  } catch (err) {
    console.error('[projects:get]', err);
    res.status(500).json({ errorKey: 'reel.loadError' });
  }
});

app.post('/api/projects', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    request_id: z.string().min(8).max(120).optional(),
    draft_id: z.string().min(1).max(120).optional(),
    title: z.string().max(100).optional(),
    niche_id: z.string().max(80).optional().default(''),
    sub_niche_id: z.string().max(80).optional().default(''),
    custom_niche: z
      .object({
        name: z.string().trim().min(2).max(60),
        description: z.string().trim().max(240).optional().default(''),
        parent_niche_id: z.string().max(80).nullable().optional(),
        rationale: z.string().trim().max(240).optional(),
      })
      .nullable()
      .optional(),
    reel_language: z.string().min(2).max(5),
    topic: z.string().max(500).optional().default(''),
    style_id: z.string(),
    character_id: z.string().nullable().optional(),
    character_ids: z.array(z.string()).max(MAX_PROJECT_CHARACTERS).optional(),
    character_mode: z.enum(['off', 'key_scenes', 'every_scene']).optional(),
    voice_id: z.string().optional().default(''),
    voice_provider: z.enum(['gemini', 'eleven_v3']).optional().default('gemini'),
    premium_voice_id: z.string().nullable().optional(),
    sfx_enabled: z.boolean().optional().default(false),
    voice_speed: z.number().min(0.85).max(1.15).default(1.0),
    music_track_id: z.string().nullable().optional(),
    caption_preset: z.enum(CAPTION_PRESETS).default('bold_pop'),
    caption_font: z.string().max(80).nullable().optional(),
    captions_enabled: z.boolean().optional(),
    length_tier: z.number().min(MIN_DURATION_SECONDS).max(MAX_DURATION_SECONDS).optional(),
    duration_seconds: z.number().min(MIN_DURATION_SECONDS).max(MAX_DURATION_SECONDS).optional(),
    aspect_ratio: z.enum(['9:16', '16:9']).default('9:16'),
    visual_density: z.enum(['rich', 'balanced', 'economy']).default('rich'),
    user_supplied_music: z.boolean().optional(),
    narration_source: z.enum(['ai', 'custom', 'none']).default('ai'),
    narration_upload_id: z.string().min(1).max(80).nullable().optional(),
    narration_transcript: z.string().max(120000).optional(),
    talking_character_enabled: z.boolean().optional().default(false),
    lipsync_model: z.enum(LIPSYNC_MODEL_IDS).optional(),
    lipsync_consent_confirmed: z.boolean().optional().default(false),
    reference_attachments: z
      .array(
        z.object({
          upload_id: z.string().min(1).max(80),
          image_mode: z.enum(['content', 'visual_reference']).optional(),
        }),
      )
      .max(REFERENCE_UPLOAD_CONFIG.maxFilesPerPrompt)
      .optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });

  try {
  const d = parsed.data;
  const isCustomNarration = d.narration_source === 'custom';
  const isNoVoice = d.narration_source === 'none';
  if (!isCustomNarration && d.topic.trim().length < 3) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  let resolvedNicheId = d.niche_id.trim();
  let resolvedSubNicheId = d.sub_niche_id.trim();
  let sanitizedCustomNiche: CustomNicheSpec | null = null;

  if (d.custom_niche && (!resolvedNicheId || !resolvedSubNicheId)) {
    const parentCandidate = d.custom_niche.parent_niche_id?.trim() || null;
    const validParent = parentCandidate
      ? (db.prepare('SELECT id FROM niches WHERE id = ? AND active = 1').get(parentCandidate) as { id: string } | undefined)
      : undefined;
    sanitizedCustomNiche = {
      name: d.custom_niche.name.trim(),
      description: d.custom_niche.description?.trim() ?? '',
      parent_niche_id: validParent?.id ?? null,
      rationale: d.custom_niche.rationale?.trim(),
    };
    resolvedNicheId = '';
    resolvedSubNicheId = '';
  } else {
    if (!resolvedNicheId || !resolvedSubNicheId) {
      return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
    }
    const validSub = db
      .prepare('SELECT id, niche_id FROM sub_niches WHERE id = ? AND active = 1')
      .get(resolvedSubNicheId) as { id: string; niche_id: string } | undefined;
    if (!validSub) {
      return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
    }
    resolvedNicheId = validSub.niche_id;
    resolvedSubNicheId = validSub.id;
  }
  const clientRequestId = d.request_id?.trim() || null;

  const findExistingByRequestId = () => {
    if (!clientRequestId) return null;
    return db
      .prepare(
        `SELECT p.id as project_id, j.id as job_id
         FROM projects p
         LEFT JOIN jobs j ON j.project_id = p.id AND (j.type = 'generate_reel' OR j.kind = 'generate_reel')
         WHERE p.user_id = ? AND p.request_id = ?
         ORDER BY j.created_at DESC
         LIMIT 1`,
      )
      .get(user.id, clientRequestId) as { project_id: string; job_id: string | null } | undefined;
  };

  // Idempotent replay before touching credits or active-job limit
  const existingReplay = findExistingByRequestId();
  if (existingReplay) {
    return res.json({
      projectId: existingReplay.project_id,
      jobId: existingReplay.job_id,
      balance: getUserCreditBalance(user.id),
      deduplicated: true,
    });
  }

  let narrationAudioRef: string | null = null;
  let narrationDurationMs: number | null = null;
  let narrationTranscript: string | null = null;
  let narrationWordsJson: string | null = null;
  let durationSeconds = 60;

  if (isCustomNarration) {
    if (!d.narration_upload_id) {
      return res.status(400).json({ errorKey: 'uploads.failed' });
    }
    const uploadRow = await getUploadRow(d.narration_upload_id, user.id);
    if (!uploadRow || uploadRow.kind !== 'voice' || uploadRow.status !== 'ready' || !uploadRow.rights_confirmed) {
      return res.status(400).json({ errorKey: 'uploads.failed' });
    }
    const ingestRow = getNarrationIngestRow(d.narration_upload_id);
    if (!ingestRow || ingestRow.user_id !== user.id || ingestRow.status !== 'ready' || !ingestRow.normalized_audio_ref) {
      return res.status(400).json({ errorKey: 'uploads.voiceIngestNotReady' });
    }

    const finalTranscript = (d.narration_transcript?.trim() || ingestRow.transcript || '').trim();
    if (finalTranscript.length < 3) {
      return res.status(400).json({ errorKey: 'uploads.voiceNoSpeechDetected' });
    }

    let origWords: WordTimestamp[] = [];
    try {
      const parsedWords = JSON.parse(ingestRow.word_timings_json || '[]');
      if (Array.isArray(parsedWords)) origWords = parsedWords as WordTimestamp[];
    } catch {
      origWords = [];
    }

    const alignedWords = alignEditedTranscriptTimings(origWords, finalTranscript, ingestRow.duration_ms);
    narrationAudioRef = ingestRow.normalized_audio_ref;
    narrationDurationMs = ingestRow.duration_ms;
    narrationTranscript = finalTranscript;
    narrationWordsJson = JSON.stringify(alignedWords);

    durationSeconds = clampDurationSeconds(
      Math.round(ingestRow.duration_ms / 1000),
      getMaxDurationMinutes(),
    ).durationSeconds;
  } else {
    const rawDurationSeconds = d.duration_seconds ?? d.length_tier;
    if (rawDurationSeconds === undefined || !Number.isFinite(rawDurationSeconds)) {
      return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
    }
    durationSeconds = clampDurationSeconds(rawDurationSeconds, getMaxDurationMinutes()).durationSeconds;
  }

  const aspectRatio = normalizeAspectRatio(d.aspect_ratio);
  const visualDensity = normalizeVisualDensity(d.visual_density);

  // Enforce max 2 simultaneous jobs per user
  const activeJobs = (
    db
      .prepare("SELECT COUNT(*) as c FROM jobs j JOIN projects p ON p.id = j.project_id WHERE p.user_id = ? AND j.status IN ('queued', 'running')")
      .get(user.id) as { c: number }
  ).c;
  if (activeJobs >= 2) {
    return res.status(429).json({ errorKey: 'pipeline.errorGeneric' });
  }

  // Verify style exists AND is active; verify voice only when AI/custom narration uses a voice row
  const style = getActiveStyleById(d.style_id);
  if (!style) return res.status(400).json({ errorKey: 'wizard.submitErrorStyleInactive' });
  const voice = isNoVoice ? null : (d.voice_id ? getActiveVoiceById(d.voice_id) : undefined);
  if (!isNoVoice && !voice) return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });

  const { characterIds: requestedCharIds, characterMode: rawCharMode } = normalizeSelectedCharacterSelection(d);
  const verifiedCharIds: string[] = [];
  for (const cid of requestedCharIds) {
    const ch = db
      .prepare('SELECT id FROM characters WHERE id = ? AND (is_preset = 1 OR user_id = ?)')
      .get(cid, user.id) as { id: string } | undefined;
    if (ch) verifiedCharIds.push(ch.id);
  }
  const characterMode: CharacterConsistencyMode = verifiedCharIds.length > 0 ? rawCharMode : 'off';

  // Server-side free-plan and Phase 5 add-on enforcement
  const bal = getUserCreditBalance(user.id);
  const onlyFree = bal.plan_credits === 0 && bal.topup_credits === 0 && bal.free_credits > 0;
  const accountTier = getAccountTier(bal);
  const isPaidAccount = accountTier === 'paid' && !onlyFree;

  const useElevenV3 = !isNoVoice && !isCustomNarration && d.voice_provider === 'eleven_v3';
  const useSfx = Boolean(d.sfx_enabled);
  let resolvedPremiumVoiceId: string | null = null;
  let effectiveReelLanguage = d.reel_language;

  if (useElevenV3) {
    if (!isPremiumVoiceEnabled()) {
      return res.status(400).json({ errorKey: 'wizard.premiumVoiceDisabled' });
    }
    const premiumVoice = d.premium_voice_id ? getPremiumVoiceById(d.premium_voice_id) : undefined;
    if (!premiumVoice || !premiumVoice.enabled) {
      return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });
    }
    if (!isPaidAccount) {
      return res.status(403).json({
        errorKey: 'wizard.submitErrorFreeVoice',
        upgradeReason: 'premium_voice',
      });
    }
    resolvedPremiumVoiceId = premiumVoice.id;
    effectiveReelLanguage = premiumVoice.language_code;
  }

  if (useSfx) {
    if (!isSfxEnabled()) {
      return res.status(400).json({ errorKey: 'wizard.sfxDisabled' });
    }
    if (!isPaidAccount) {
      return res.status(403).json({
        errorKey: 'wizard.submitErrorFreeSfx',
        upgradeReason: 'sfx_addon',
      });
    }
  }

  if (onlyFree && durationSeconds > 30) {
    return res.status(403).json({
      errorKey: 'wizard.submitErrorFreeLength',
      upgradeReason: 'length_tier',
    });
  }
  if (onlyFree && !isNoVoice && !isCustomNarration && voice && voice.tier === 'premium') {
    return res.status(403).json({
      errorKey: 'wizard.submitErrorFreeVoice',
      upgradeReason: 'premium_voice',
    });
  }

  // Validate and resolve attached reference files & briefs
  const resolvedRefs: Array<{
    upload_id: string;
    filename: string;
    mime: string;
    storage_bucket: string;
    storage_path: string;
    image_mode: ReferenceImageMode;
    brief: Record<string, unknown> | object | null;
  }> = [];

  if (d.reference_attachments && d.reference_attachments.length > 0) {
    const seenIds = new Set<string>();
    let totalRefBytes = 0;
    let visualRefCount = 0;

    for (const att of d.reference_attachments) {
      if (seenIds.has(att.upload_id)) continue;
      seenIds.add(att.upload_id);

      const uploadRow = await getUploadRow(att.upload_id, user.id);
      if (!uploadRow || uploadRow.status !== 'ready' || !uploadRow.rights_confirmed) {
        return res.status(400).json({ errorKey: 'uploads.failed' });
      }

      totalRefBytes += uploadRow.size;
      if (totalRefBytes > REFERENCE_UPLOAD_CONFIG.maxTotalBytes) {
        return res.status(413).json({ errorKey: 'uploads.errorMaxTotalSize' });
      }

      const isImage = uploadRow.mime.startsWith('image/');
      let mode: ReferenceImageMode = isImage && att.image_mode === 'visual_reference'
        ? 'visual_reference'
        : 'content';
      if (mode === 'visual_reference') {
        visualRefCount += 1;
        if (visualRefCount > REFERENCE_UPLOAD_CONFIG.maxVisualReferences) {
          mode = 'content';
        }
      }

      const brief =
        uploadRow.reference_brief ?? getLocalReferenceRecord(uploadRow.id, user.id)?.brief ?? null;

      resolvedRefs.push({
        upload_id: uploadRow.id,
        filename: uploadRow.filename,
        mime: uploadRow.mime,
        storage_bucket: uploadRow.storage_bucket,
        storage_path: uploadRow.storage_path,
        image_mode: mode,
        brief,
      });
    }
  }

  const talkingCharacterEnabled =
    !isNoVoice && Boolean(d.talking_character_enabled) && verifiedCharIds.length > 0 && characterMode !== 'off';
  const resolvedLipSyncModel = normalizeLipSyncModelId(d.lipsync_model, getLipSyncDefaultModelId());
  if (talkingCharacterEnabled && !d.lipsync_consent_confirmed) {
    return res.status(400).json({ errorKey: 'wizard.lipsyncConsentRequired' });
  }
  const captionsEnabled = d.captions_enabled !== undefined ? Boolean(d.captions_enabled) : !isNoVoice;
  if (d.caption_font && !getCaptionFontOption(d.caption_font)) {
    return res.status(400).json({ errorKey: 'reel.invalidCaptionFont' });
  }
  const langFontRow = db
    .prepare('SELECT caption_font FROM languages WHERE code = ?')
    .get(effectiveReelLanguage) as { caption_font?: string } | undefined;
  const resolvedCaptionFont = normalizeCaptionFont(
    d.caption_font ?? langFontRow?.caption_font ?? DEFAULT_CAPTION_FONT,
  );

  const pricingSettings = getVideoPricingSettings();
  const quote = quoteReelWithAddons({
    durationSeconds,
    aspectRatio,
    visualDensity,
    hasCharacter: verifiedCharIds.length > 0,
    characterMode,
    keyScenesShare: getKeyScenesCharacterShare(),
    styleMultiplier: style.image_cost_multiplier,
    voiceTier: voice?.tier ?? 'standard',
    userSuppliedMusic: d.user_supplied_music,
    userSuppliedVoice: isCustomNarration,
    noVoice: isNoVoice,
    narrationSource: d.narration_source,
    referenceCount: resolvedRefs.length,
    talkingCharacterEnabled,
    lipsyncModel: resolvedLipSyncModel,
    lipsyncMaxClipSeconds: getLipSyncMaxClipSeconds(),
    prices: getPriceMap(),
    voiceProvider: useElevenV3 ? 'eleven_v3' : 'gemini',
    sfxEnabled: useSfx,
    pricingSettings,
  });

  const projectId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  const effectiveTopic =
    d.topic.trim() ||
    (narrationTranscript ? narrationTranscript.slice(0, 400) : 'Custom Narration Reel');
  const derivedTitle =
    d.title?.trim() || effectiveTopic.split('\n')[0].slice(0, 60);

  let createOutcome:
    | { ok: true; deduplicated: false; projectId: string; jobId: string | null }
    | { ok: true; deduplicated: true; projectId: string; jobId: string | null }
    | { ok: false; available: number };

  try {
    const createTx = db.transaction(() => {
      const replay = findExistingByRequestId();
      if (replay) {
        return {
          ok: true as const,
          deduplicated: true as const,
          projectId: replay.project_id,
          jobId: replay.job_id,
        };
      }

      const reserved = reserveCredits(user.id, quote.total, projectId, jobId);
      if (!reserved.ok) {
        return { ok: false as const, available: reserved.available };
      }

      const resolvedVoiceProvider: VoiceProvider = useElevenV3 ? 'eleven_v3' : 'gemini';
      db.prepare(
        `INSERT INTO projects (
          id, user_id, title, niche_id, sub_niche_id, custom_niche_json, recipe_version, reel_language, topic,
          style_id, character_id, character_ids_json, character_mode, voice_id, voice_provider,
          premium_voice_id, sfx_enabled, voice_speed,
          music_track_id, caption_preset, caption_font, captions_enabled, length_tier, aspect_ratio, visual_density, status,
          credits_quoted, credits_final, thumbnail_url, is_free_watermarked, references_json,
          request_id, completed_unseen, narration_source, narration_upload_id, narration_audio_ref,
          narration_duration_ms, narration_transcript, narration_word_timings_json,
          talking_character_enabled, lipsync_model, lipsync_consent_confirmed, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'creating', ?, ?, '', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        projectId,
        user.id,
        derivedTitle,
        resolvedNicheId,
        resolvedSubNicheId,
        sanitizedCustomNiche ? JSON.stringify(sanitizedCustomNiche) : null,
        effectiveReelLanguage,
        effectiveTopic,
        d.style_id,
        verifiedCharIds[0] ?? null,
        JSON.stringify(verifiedCharIds),
        characterMode,
        isNoVoice ? '' : d.voice_id,
        resolvedVoiceProvider,
        resolvedPremiumVoiceId,
        useSfx ? 1 : 0,
        d.voice_speed,
        d.music_track_id ?? null,
        d.caption_preset,
        resolvedCaptionFont,
        captionsEnabled ? 1 : 0,
        durationSeconds,
        aspectRatio,
        visualDensity,
        quote.total,
        quote.total,
        onlyFree ? 1 : 0,
        JSON.stringify(resolvedRefs),
        clientRequestId,
        isNoVoice ? 'none' : isCustomNarration ? 'custom' : 'ai',
        isCustomNarration ? (d.narration_upload_id ?? null) : null,
        narrationAudioRef ?? '',
        narrationDurationMs ?? 0,
        narrationTranscript ?? '',
        narrationWordsJson ?? '[]',
        talkingCharacterEnabled ? 1 : 0,
        resolvedLipSyncModel,
        d.lipsync_consent_confirmed ? 1 : 0,
        now,
        now
      );

      if (sanitizedCustomNiche) {
        recordAcceptedCustomNicheSuggestion({
          name: sanitizedCustomNiche.name,
          description: sanitizedCustomNiche.description,
          parent_niche_id: sanitizedCustomNiche.parent_niche_id ?? null,
          idea: effectiveTopic,
        });
      }

      db.prepare(
        `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, attempts, last_heartbeat_at, created_at, updated_at)
         VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, 0, ?, 1, ?, ?, ?)`
      ).run(jobId, projectId, quote.scene_count * (isCustomNarration || isNoVoice ? 1 : 2), now, now, now);

      return { ok: true as const, deduplicated: false as const, projectId, jobId };
    });

    createOutcome = createTx();
  } catch (err: any) {
    if (String(err?.code || '').startsWith('SQLITE_CONSTRAINT')) {
      const replay = findExistingByRequestId();
      if (replay) {
        return res.json({
          projectId: replay.project_id,
          jobId: replay.job_id,
          balance: getUserCreditBalance(user.id),
          deduplicated: true,
        });
      }
    }
    throw err;
  }

  if (!createOutcome.ok) {
    return res.status(402).json({
      errorKey: 'wizard.insufficientTitle',
      upgradeReason: 'insufficient_credits',
      needed: quote.total,
      available: createOutcome.available,
    });
  }

  if (createOutcome.deduplicated) {
    return res.json({
      projectId: createOutcome.projectId,
      jobId: createOutcome.jobId,
      balance: getUserCreditBalance(user.id),
      deduplicated: true,
    });
  }

  // Mark creation draft converted once project creation succeeds
  if (d.draft_id) {
    void markCreationDraftConverted(d.draft_id, user.id).catch((e) =>
      console.warn('[creation-drafts] convert after reel create failed:', e),
    );
  } else {
    void deleteLegacyReelDraft(user.id).catch((e) =>
      console.warn('[wizard-draft] clear after create failed:', e),
    );
  }

  // Run pipeline asynchronously in background
  setImmediate(() => {
    void runGenerateReelJob(projectId, jobId);
  });

  res.json({
    projectId,
    jobId,
    balance: getUserCreditBalance(user.id),
    deduplicated: false,
  });
  } catch (err) {
    return handleRouteError(res, 'projects:create', err);
  }
});

// Talking Avatar Studio — standalone quote, creation, and regeneration endpoints
app.post('/api/avatar-clips/quote', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    voice_id: z.string().min(1),
    duration_seconds: z.number().min(1).max(60),
    aspect_ratio: z.enum(['9:16', '16:9']).default('9:16'),
    user_supplied_voice: z.boolean().optional().default(false),
    lipsync_model: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'wizard.quoteError' });

  const d = parsed.data;
  const voice = getActiveVoiceById(d.voice_id);
  if (!voice) return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });

  const bal = getUserCreditBalance(user.id);
  const onlyFreeCredits = bal.plan_credits === 0 && bal.topup_credits === 0 && bal.free_credits > 0;
  const maxClipSec = getLipSyncMaxClipSeconds();
  const resolvedModel = normalizeLipSyncModelId(d.lipsync_model, getLipSyncDefaultModelId());

  const quote = calculateAvatarClipQuote({
    durationSeconds: d.duration_seconds,
    aspectRatio: d.aspect_ratio,
    voiceTier: voice.tier,
    userSuppliedVoice: d.user_supplied_voice,
    lipsyncModel: resolvedModel,
    lipsyncMaxClipSeconds: maxClipSec,
    prices: getPriceMap(),
  });

  let blockedReason: UpgradeReason | null = null;
  let blockedErrorKey: string | null = null;
  if (onlyFreeCredits && !d.user_supplied_voice && voice.tier === 'premium') {
    blockedReason = 'premium_voice';
    blockedErrorKey = 'wizard.submitErrorFreeVoice';
  } else if (bal.total < quote.total) {
    blockedReason = 'insufficient_credits';
    blockedErrorKey = 'wizard.insufficientTitle';
  }

  const payload: Record<string, unknown> = {
    quote,
    onlyFreeCredits,
    allowed: blockedReason === null,
    blockedReason,
    blockedErrorKey,
    shortfall: Math.max(0, quote.total - bal.total),
    availableCredits: bal.total,
    durationSeconds: quote.duration_seconds ?? d.duration_seconds,
    maxClipSeconds: maxClipSec,
  };

  if (user.role === 'admin') {
    payload.admin_cost_estimate = calculateAdminApiCostEstimate({
      quote,
      unitCosts: getAdminUnitCostSettings(),
    });
  }

  res.json(payload);
});

app.post('/api/avatar-clips', requireAuth, rateLimit(12), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    request_id: z.string().min(8).max(120).optional(),
    draft_id: z.string().min(1).max(120).optional(),
    title: z.string().trim().max(100).optional(),
    character_id: z.string().nullable().optional(),
    avatar_upload_id: z.string().min(1).max(80).nullable().optional(),
    reel_language: z.string().min(2).max(5).default('en'),
    script_text: z.string().max(4000).optional().default(''),
    lipsync_prompt: z.string().max(400).optional().default(''),
    voice_id: z.string().min(1),
    voice_speed: z.number().min(0.85).max(1.15).default(1.0),
    narration_source: z.enum(['ai', 'custom']).default('ai'),
    narration_upload_id: z.string().min(1).max(80).nullable().optional(),
    narration_transcript: z.string().max(12000).optional(),
    aspect_ratio: z.enum(['9:16', '16:9']).default('9:16'),
    captions_enabled: z.boolean().optional().default(true),
    caption_preset: z.enum(CAPTION_PRESETS).optional().default('bold_pop'),
    lipsync_model: z.enum(LIPSYNC_MODEL_IDS).optional(),
    lipsync_consent_confirmed: z.boolean(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'avatarStudio.validationError' });
  }

  try {
  const d = parsed.data;
  if (!d.lipsync_consent_confirmed) {
    return res.status(400).json({ errorKey: 'wizard.lipsyncConsentRequired' });
  }

  const clientRequestId = d.request_id?.trim() || null;
  const findExistingByRequestId = () => {
    if (!clientRequestId) return null;
    return db
      .prepare(
        `SELECT p.id as project_id, j.id as job_id
         FROM projects p
         LEFT JOIN jobs j ON j.project_id = p.id AND (j.type = 'generate_reel' OR j.kind = 'generate_reel')
         WHERE p.user_id = ? AND p.request_id = ?
         ORDER BY j.created_at DESC
         LIMIT 1`,
      )
      .get(user.id, clientRequestId) as { project_id: string; job_id: string | null } | undefined;
  };

  const existingReplay = findExistingByRequestId();
  if (existingReplay) {
    return res.json({
      projectId: existingReplay.project_id,
      jobId: existingReplay.job_id,
      balance: getUserCreditBalance(user.id),
      deduplicated: true,
    });
  }

  const activeJobs = (
    db
      .prepare("SELECT COUNT(*) as c FROM jobs j JOIN projects p ON p.id = j.project_id WHERE p.user_id = ? AND j.status IN ('queued', 'running')")
      .get(user.id) as { c: number }
  ).c;
  if (activeJobs >= 2) {
    return res.status(429).json({ errorKey: 'pipeline.errorGeneric' });
  }

  let verifiedCharId: string | null = null;
  let verifiedAvatarUploadId: string | null = null;
  if (d.character_id) {
    const ch = db
      .prepare('SELECT id FROM characters WHERE id = ? AND (is_preset = 1 OR user_id = ?)')
      .get(d.character_id, user.id) as { id: string } | undefined;
    if (!ch) return res.status(400).json({ errorKey: 'avatarStudio.errorPortraitMissing' });
    verifiedCharId = ch.id;
  } else if (d.avatar_upload_id) {
    const uploadRow = await getUploadRow(d.avatar_upload_id, user.id);
    if (!uploadRow || uploadRow.kind !== 'image' || uploadRow.status !== 'ready' || !uploadRow.rights_confirmed) {
      return res.status(400).json({ errorKey: 'avatarStudio.errorPortraitMissing' });
    }
    verifiedAvatarUploadId = uploadRow.id;
  } else {
    return res.status(400).json({ errorKey: 'avatarStudio.errorPortraitMissing' });
  }

  const voice = getActiveVoiceById(d.voice_id);
  if (!voice) return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });

  const isCustomNarration = d.narration_source === 'custom';
  const maxClipSec = getLipSyncMaxClipSeconds();
  let narrationAudioRef: string | null = null;
  let narrationDurationMs: number | null = null;
  let narrationTranscript = '';
  let narrationWordsJson = '[]';
  let estimatedDurationSec = 5;

  if (isCustomNarration) {
    if (!d.narration_upload_id) return res.status(400).json({ errorKey: 'uploads.failed' });
    const uploadRow = await getUploadRow(d.narration_upload_id, user.id);
    if (!uploadRow || uploadRow.kind !== 'voice' || uploadRow.status !== 'ready' || !uploadRow.rights_confirmed) {
      return res.status(400).json({ errorKey: 'uploads.failed' });
    }
    const ingestRow = getNarrationIngestRow(d.narration_upload_id);
    if (!ingestRow || ingestRow.user_id !== user.id || ingestRow.status !== 'ready' || !ingestRow.normalized_audio_ref) {
      return res.status(400).json({ errorKey: 'uploads.voiceIngestNotReady' });
    }

    narrationTranscript = (d.narration_transcript?.trim() || ingestRow.transcript || '').trim();
    let origWords: WordTimestamp[] = [];
    try {
      const parsedWords = JSON.parse(ingestRow.word_timings_json || '[]');
      if (Array.isArray(parsedWords)) origWords = parsedWords as WordTimestamp[];
    } catch {
      origWords = [];
    }
    const alignedWords = narrationTranscript
      ? alignEditedTranscriptTimings(origWords, narrationTranscript, ingestRow.duration_ms)
      : origWords;

    narrationAudioRef = ingestRow.normalized_audio_ref;
    narrationDurationMs = ingestRow.duration_ms;
    narrationWordsJson = JSON.stringify(alignedWords);
    estimatedDurationSec = Math.min(
      maxClipSec,
      Math.max(1, Math.ceil((ingestRow.duration_ms || 3000) / 1000)),
    );
  } else {
    const cleanScript = d.script_text.trim();
    if (cleanScript.length < 2) {
      return res.status(400).json({ errorKey: 'avatarStudio.errorScriptRequired' });
    }
    const wordCount = cleanScript.split(/\s+/).filter(Boolean).length;
    estimatedDurationSec = Math.min(
      maxClipSec,
      Math.max(2, Math.ceil(wordCount / (2.4 * (d.voice_speed || 1)))),
    );
  }

  const bal = getUserCreditBalance(user.id);
  const onlyFree = bal.plan_credits === 0 && bal.topup_credits === 0 && bal.free_credits > 0;
  if (onlyFree && !isCustomNarration && voice.tier === 'premium') {
    return res.status(403).json({
      errorKey: 'wizard.submitErrorFreeVoice',
      upgradeReason: 'premium_voice',
    });
  }

  const resolvedModel = normalizeLipSyncModelId(d.lipsync_model, getLipSyncDefaultModelId());
  const quote = calculateAvatarClipQuote({
    durationSeconds: estimatedDurationSec,
    aspectRatio: d.aspect_ratio,
    voiceTier: voice.tier,
    userSuppliedVoice: isCustomNarration,
    lipsyncModel: resolvedModel,
    lipsyncMaxClipSeconds: maxClipSec,
    prices: getPriceMap(),
  });

  const defaultNiche = db
    .prepare('SELECT id FROM niches WHERE active = 1 ORDER BY sort ASC LIMIT 1')
    .get() as { id: string } | undefined;
  const defaultSub = defaultNiche
    ? (db
        .prepare('SELECT id FROM sub_niches WHERE niche_id = ? AND active = 1 LIMIT 1')
        .get(defaultNiche.id) as { id: string } | undefined)
    : undefined;
  const defaultStyle = db
    .prepare('SELECT id FROM styles WHERE active = 1 ORDER BY rowid ASC LIMIT 1')
    .get() as { id: string } | undefined;

  const projectId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  const effectiveScript = isCustomNarration ? narrationTranscript : d.script_text.trim();
  const derivedTitle =
    d.title?.trim() ||
    (effectiveScript ? effectiveScript.slice(0, 56) : 'Talking Avatar Clip');

  const createTx = db.transaction(() => {
    const replay = findExistingByRequestId();
    if (replay) {
      return {
        ok: true as const,
        deduplicated: true as const,
        projectId: replay.project_id,
        jobId: replay.job_id,
      };
    }

    const reserved = reserveCredits(user.id, quote.total, projectId, jobId);
    if (!reserved.ok) {
      return { ok: false as const, available: reserved.available };
    }

    db.prepare(
      `INSERT INTO projects (
        id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
        style_id, character_id, character_ids_json, character_mode, avatar_upload_id,
        voice_id, voice_speed, music_track_id, caption_preset, captions_enabled,
        length_tier, aspect_ratio, visual_density, status, credits_quoted, credits_final,
        thumbnail_url, is_free_watermarked, references_json, request_id, completed_unseen,
        narration_source, narration_upload_id, narration_audio_ref, narration_duration_ms,
        narration_transcript, narration_word_timings_json,
        talking_character_enabled, lipsync_model, lipsync_prompt, lipsync_consent_confirmed,
        created_at, updated_at
      )
      VALUES (?, ?, 'talking_avatar', ?, ?, ?, 1, ?, ?, ?, ?, ?, 'every_scene', ?, ?, ?, NULL, ?, ?, ?, ?, 'rich', 'creating', ?, ?, '', ?, '[]', ?, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?)`
    ).run(
      projectId,
      user.id,
      derivedTitle,
      defaultNiche?.id ?? 'niche_storytelling',
      defaultSub?.id ?? 'sub_storytelling',
      d.reel_language,
      effectiveScript || 'Talking Avatar Clip',
      defaultStyle?.id ?? 'realistic_human',
      verifiedCharId,
      JSON.stringify(verifiedCharId ? [verifiedCharId] : []),
      verifiedAvatarUploadId,
      d.voice_id,
      d.voice_speed,
      d.caption_preset,
      d.captions_enabled ? 1 : 0,
      estimatedDurationSec,
      d.aspect_ratio,
      quote.total,
      quote.total,
      onlyFree ? 1 : 0,
      clientRequestId,
      isCustomNarration ? 'custom' : 'ai',
      isCustomNarration ? (d.narration_upload_id ?? null) : null,
      narrationAudioRef ?? '',
      narrationDurationMs ?? 0,
      narrationTranscript,
      narrationWordsJson,
      resolvedModel,
      d.lipsync_prompt.trim(),
      now,
      now
    );

    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, meta_json, attempts, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'avatarStudio.stepValidate', 8, 8, 0, 4, ?, 1, ?, ?, ?)`
    ).run(jobId, projectId, JSON.stringify({ credits_reserved: quote.total }), now, now, now);

    return { ok: true as const, deduplicated: false as const, projectId, jobId };
  });

  const outcome = createTx();
  if (!outcome.ok) {
    return res.status(402).json({
      errorKey: 'wizard.insufficientTitle',
      upgradeReason: 'insufficient_credits',
      needed: quote.total,
      available: outcome.available,
    });
  }

  if (!outcome.deduplicated) {
    if (d.draft_id) {
      void markCreationDraftConverted(d.draft_id, user.id).catch((e) =>
        console.warn('[creation-drafts] convert after avatar create failed:', e),
      );
    }
    setImmediate(() => {
      void runGenerateAvatarClipJob(projectId, jobId);
    });
  }

  res.json({
    projectId: outcome.projectId,
    jobId: outcome.jobId,
    balance: getUserCreditBalance(user.id),
    quote,
    deduplicated: outcome.deduplicated,
  });
  } catch (err) {
    return handleRouteError(res, 'avatar-clips:create', err);
  }
});

// ---------------------------------------------------------------------------
// Phase 2 & 4B-1 — Full-Mode & Story-Plan AI Video Generation Endpoints
// ---------------------------------------------------------------------------

app.post('/api/videos/plan', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    prompt: z.string().trim().min(3).max(MAX_VIDEO_PROMPT_CHARS),
    tier: z.enum(VIDEO_TIERS).default('standard'),
    mode: z.enum(['hybrid', 'full']).optional().default('hybrid'),
    duration_seconds: z.number().min(1).max(VIDEO_MAX_DURATION_HARD_CAP_SECONDS),
    orientation: z.enum(['9:16', '16:9']).default('9:16'),
    style_id: z.string().min(1).max(80).optional(),
    character_ids: z.array(z.string().min(1).max(80)).max(MAX_PROJECT_CHARACTERS).optional(),
    character_mode: z.enum(['off', 'key_scenes', 'every_scene']).optional(),
    chain_last_frame: z.boolean().optional().default(false),
    language: z.string().min(2).max(10).optional().default('en'),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  try {
    const result = await createVideoStoryPlanRecord({
      userId: user.id,
      userRole: user.role,
      prompt: parsed.data.prompt,
      tier: parsed.data.tier,
      mode: parsed.data.mode,
      durationSeconds: parsed.data.duration_seconds,
      orientation: parsed.data.orientation,
      styleId: parsed.data.style_id,
      characterIds: parsed.data.character_ids,
      characterMode: parsed.data.character_mode,
      chainLastFrame: parsed.data.chain_last_frame,
      language: parsed.data.language,
    });
    res.json(result);
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus === 402) {
      return res.status(402).json({
        errorKey: err.errorKey || 'wizard.insufficientTitle',
        upgradeReason: err.upgradeReason || 'insufficient_credits',
        needed: err.needed,
        available: err.available,
        plansUsed: err.plansUsed,
        plansLimit: err.plansLimit,
        error: err.message,
      });
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({
        errorKey: err.errorKey || 'pipeline.errorGeneric',
        retryable: err.retryable,
        minDuration: err.minDuration,
        error: err.message,
      });
    }
    console.error('[videos:plan:create]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.patch('/api/videos/plan/:id', requireAuth, rateLimit(20), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    mode: z.enum(['hybrid', 'full']).optional(),
    title: z.string().trim().min(1).max(100).optional(),
    full_script: z.string().trim().min(1).max(12000).optional(),
    scenes: z
      .array(
        z.object({
          source_type: z.enum(['ai_clip', 'animated_image']).optional(),
          motion_preset: z.enum(MOTION_PRESETS).optional(),
          prompt: z.string().trim().min(3).max(MAX_VIDEO_PROMPT_CHARS),
          narration_text: z.string().max(1200).optional().default(''),
          sfx_prompt: z.string().max(400).optional().default(''),
          duration_seconds: z.number().int().min(1).max(60),
          features_character: z.boolean().optional().default(false),
        }),
      )
      .min(1)
      .max(60)
      .optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  try {
    const plan = await updateVideoStoryPlanRecord({
      planId: req.params.id,
      userId: user.id,
      mode: parsed.data.mode,
      title: parsed.data.title,
      fullScript: parsed.data.full_script,
      scenes: parsed.data.scenes,
    });
    res.json({ plan });
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({
        errorKey: err.errorKey || 'pipeline.errorGeneric',
        retryable: err.retryable,
        minDuration: err.minDuration,
        error: err.message,
      });
    }
    console.error('[videos:plan:patch]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.post('/api/videos/quote', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    plan_id: z.string().min(1).max(80).optional(),
    tier: z.enum(VIDEO_TIERS).optional(),
    duration_seconds: z.number().min(1).max(VIDEO_MAX_DURATION_HARD_CAP_SECONDS).optional(),
    orientation: z.enum(['9:16', '16:9']).optional(),
    mode: z.enum(['hybrid', 'full']).optional(),
    story_mode: z.boolean().optional(),
    style_id: z.string().min(1).max(80).optional(),
    character_ids: z.array(z.string().min(1).max(80)).max(MAX_PROJECT_CHARACTERS).optional(),
    character_mode: z.enum(['off', 'key_scenes', 'every_scene']).optional(),
    chain_last_frame: z.boolean().optional(),
    narration: z.boolean().optional().default(false),
    sfx: z.boolean().optional().default(false),
    voice_provider: z.enum(['gemini', 'eleven_v3']).optional().default('gemini'),
    voice_id: z.string().min(1).max(80).optional(),
    premium_voice_id: z.string().min(1).max(80).optional(),
    include_plan_fee: z.boolean().optional().default(false),
    scenes: z
      .array(
        z.object({
          source_type: z.enum(['ai_clip', 'animated_image']),
          duration_seconds: z.number().int().min(1).max(60),
          sfx_prompt: z.string().max(400).optional(),
          features_character: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(60)
      .optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  const settings = getVideoPricingSettings();
  if (!settings.video_enabled && user.role !== 'admin') {
    return res.status(403).json({
      errorKey: 'video.disabled',
      error: 'Video generation is currently disabled.',
    });
  }

  let planRow: ReturnType<typeof getVideoPlanById> = undefined;
  let hydratedPlan: ReturnType<typeof hydrateVideoPlanRow> | null = null;
  if (parsed.data.plan_id) {
    planRow = getVideoPlanById(parsed.data.plan_id);
    if (!planRow) {
      return res.status(404).json({ errorKey: 'reel.loadError' });
    }
    if (planRow.user_id !== user.id) {
      return res.status(403).json({ errorKey: 'reel.actionError' });
    }
    if (planRow.status === 'expired' || Date.parse(planRow.expires_at) <= Date.now()) {
      return res.status(410).json({
        errorKey: 'video.planExpired',
        error: 'Story plan expired after 24 hours.',
      });
    }
    hydratedPlan = hydrateVideoPlanRow(planRow);
  } else if (parsed.data.duration_seconds === undefined && !parsed.data.scenes) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  const effectiveTier = hydratedPlan?.params.tier ?? parsed.data.tier ?? 'standard';
  const effectiveOrientation = hydratedPlan?.params.orientation ?? parsed.data.orientation ?? '9:16';
  const storyMode = hydratedPlan ? true : Boolean(parsed.data.story_mode);
  const effectiveMode: VideoMode =
    parsed.data.mode ??
    hydratedPlan?.params.mode ??
    (storyMode ? 'hybrid' : 'full');

  const sceneDurations = parsed.data.scenes
    ? parsed.data.scenes.map((s) => Math.max(1, Math.round(s.duration_seconds)))
    : hydratedPlan
      ? hydratedPlan.plan.scenes.map((s) => s.duration_seconds)
      : undefined;
  const durationSeconds = sceneDurations
    ? sceneDurations.reduce((sum, sec) => sum + sec, 0)
    : Math.ceil(parsed.data.duration_seconds!);

  const balance = getUserCreditBalance(user.id);
  const accountTier = getAccountTier(balance);
  const minDuration = getMinVideoDurationSeconds(accountTier, settings);

  if (durationSeconds < minDuration) {
    return res.status(400).json({
      errorKey: 'video.durationTooShort',
      minDuration,
      error: `Minimum video duration for your account is ${minDuration}s.`,
    });
  }
  if (durationSeconds > settings.video_max_duration_seconds) {
    return res.status(400).json({
      errorKey: 'pipeline.errorGeneric',
      error: `Requested duration (${durationSeconds}s) exceeds maximum allowed (${settings.video_max_duration_seconds}s).`,
    });
  }

  const effectiveStyleId = hydratedPlan?.params.style_id ?? parsed.data.style_id;
  const resolvedStyle = effectiveStyleId ? getActiveStyleById(effectiveStyleId) : undefined;
  const charSelection = normalizeSelectedCharacterSelection({
    character_ids: hydratedPlan?.params.character_ids ?? parsed.data.character_ids,
    character_mode: hydratedPlan?.params.character_mode ?? parsed.data.character_mode,
  });

  const narrationEnabled = Boolean(parsed.data.narration);
  const useSfx = Boolean(parsed.data.sfx);
  if (useSfx && !settings.sfx_enabled) {
    return res.status(400).json({ errorKey: 'wizard.sfxDisabled' });
  }

  const useElevenV3 = narrationEnabled && parsed.data.voice_provider === 'eleven_v3';
  if (useElevenV3) {
    if (!isPremiumVoiceEnabled()) {
      return res.status(400).json({ errorKey: 'wizard.premiumVoiceDisabled' });
    }
    if (parsed.data.premium_voice_id) {
      const pv = getPremiumVoiceById(parsed.data.premium_voice_id);
      if (!pv || !pv.enabled) {
        return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });
      }
    }
  }

  const narrationCharacters = hydratedPlan && narrationEnabled
    ? hydratedPlan.plan.scenes.reduce((sum, s) => sum + s.narration_text.trim().length, 0)
    : undefined;

  const quoteScenes = parsed.data.scenes
    ? parsed.data.scenes.map((s) => ({
        source_type: effectiveMode === 'full' ? ('ai_clip' as const) : s.source_type,
        duration_seconds: Math.max(1, Math.round(s.duration_seconds)),
        features_character: s.features_character,
        sfx_prompt: s.sfx_prompt,
      }))
    : hydratedPlan
      ? hydratedPlan.plan.scenes.map((s) => ({
          source_type:
            effectiveMode === 'full'
              ? ('ai_clip' as const)
              : (s.source_type ?? ('animated_image' as const)),
          duration_seconds: s.duration_seconds,
          features_character: s.features_character,
          sfx_prompt: s.sfx_prompt,
        }))
      : undefined;

  try {
    const quote = quoteVideo({
      tier: effectiveTier,
      durationSeconds,
      mode: effectiveMode,
      orientation: effectiveOrientation,
      storyMode,
      includeKeyframes: storyMode,
      hasCharacter: charSelection.characterIds.length > 0 && charSelection.characterMode !== 'off',
      characterMode: charSelection.characterMode,
      chainLastFrame:
        storyMode &&
        Boolean(
          hydratedPlan ? hydratedPlan.params.chain_last_frame : parsed.data.chain_last_frame,
        ),
      styleMultiplier: Number(resolvedStyle?.image_cost_multiplier ?? 1),
      sfx: useSfx,
      premiumVoice: useElevenV3,
      narration: narrationEnabled,
      narrationCharacters,
      sceneDurations: quoteScenes ? undefined : sceneDurations,
      scenes: quoteScenes,
      includePlanFee: Boolean(parsed.data.include_plan_fee),
      settings,
      prices: getPriceMap(),
    });
    const freeEligibility =
      accountTier === 'free' ? canUseFreeVideo(user.id, quote.estimated_wholesale_usd) : null;
    const isFreeClipEligible =
      accountTier === 'free' &&
      !useSfx &&
      durationSeconds <= settings.video_free_clip_seconds &&
      Boolean(freeEligibility?.allowed);

    const safeFreeEligibility = freeEligibility
      ? {
          allowed: freeEligibility.allowed,
          reason: freeEligibility.reason,
          clips_used: freeEligibility.clips_used,
          clips_limit: freeEligibility.clips_limit,
          max_clip_seconds: freeEligibility.max_clip_seconds,
          ...(user.role === 'admin' ? { budget_remaining_usd: freeEligibility.budget_remaining_usd } : {}),
        }
      : null;

    const premiumBlockedForFree = useElevenV3 && accountTier === 'free';
    const sfxBlockedForFree = useSfx && accountTier === 'free';
    const blockedReason: UpgradeReason | undefined = premiumBlockedForFree
      ? 'premium_voice'
      : sfxBlockedForFree
        ? 'sfx_addon'
        : undefined;
    res.json({
      quote: user.role === 'admin' ? quote : sanitizeVideoQuoteForClient(quote),
      accountTier,
      minDuration,
      isFreeClipEligible,
      freeEligibility: safeFreeEligibility,
      balance,
      plan_already_paid_credits: planRow ? planRow.plan_cost_credits : 0,
      blockedReason,
      canAfford:
        !premiumBlockedForFree &&
        !sfxBlockedForFree &&
        (isFreeClipEligible || balance.total >= quote.total_credits),
    });
  } catch (err) {
    return res.status(400).json({
      errorKey: 'pipeline.errorGeneric',
      error: err instanceof Error ? err.message : 'Invalid video quote parameters.',
    });
  }
});

app.post('/api/videos', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    request_id: z.string().min(8).max(120).optional(),
    draft_id: z.string().min(1).max(120).optional(),
    plan_id: z.string().min(1).max(80).optional(),
    title: z.string().trim().max(100).optional(),
    prompt: z.string().trim().max(MAX_VIDEO_PROMPT_CHARS).optional(),
    tier: z.enum(VIDEO_TIERS).optional(),
    duration_seconds: z.number().min(1).max(VIDEO_MAX_DURATION_HARD_CAP_SECONDS).optional(),
    orientation: z.enum(['9:16', '16:9']).optional(),
    mode: z.enum(['hybrid', 'full']).optional(),
    source_upload_id: z.string().min(1).max(80).nullable().optional(),
    rights_confirmed: z.boolean().optional(),
    story_mode: z.boolean().optional(),
    style_id: z.string().min(1).max(80).optional(),
    character_id: z.string().min(1).max(80).nullable().optional(),
    character_ids: z.array(z.string().min(1).max(80)).max(MAX_PROJECT_CHARACTERS).optional(),
    character_mode: z.enum(['off', 'key_scenes', 'every_scene']).optional(),
    chain_last_frame: z.boolean().optional(),
    narration: z.boolean().optional().default(false),
    sfx: z.boolean().optional().default(false),
    native_audio: z.boolean().optional(),
    language: z.string().min(2).max(10).optional(),
    voice_id: z.string().min(1).max(80).optional(),
    voice_provider: z.enum(['gemini', 'eleven_v3']).optional().default('gemini'),
    premium_voice_id: z.string().min(1).max(80).nullable().optional(),
    voice_speed: z.number().min(0.75).max(1.5).optional().default(1.0),
    captions_enabled: z.boolean().optional(),
    caption_preset: z.enum(CAPTION_PRESETS).optional().default('bold_pop'),
    caption_font: z.string().max(80).nullable().optional(),
  });

  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  try {
  const d = parsed.data;
  const settings = getVideoPricingSettings();
  if (!settings.video_enabled && user.role !== 'admin') {
    return res.status(403).json({
      errorKey: 'video.disabled',
      error: 'Video generation is currently disabled.',
    });
  }

  let planRow: ReturnType<typeof getVideoPlanById> = undefined;
  let hydratedPlan: ReturnType<typeof hydrateVideoPlanRow> | null = null;
  if (d.plan_id) {
    planRow = getVideoPlanById(d.plan_id);
    if (!planRow) {
      return res.status(404).json({ errorKey: 'reel.loadError' });
    }
    if (planRow.user_id !== user.id) {
      return res.status(403).json({ errorKey: 'reel.actionError' });
    }
    if (planRow.status === 'expired' || Date.parse(planRow.expires_at) <= Date.now()) {
      return res.status(410).json({
        errorKey: 'video.planExpired',
        error: 'Story plan expired after 24 hours.',
      });
    }
    if (planRow.status !== 'draft') {
      return res.status(409).json({
        errorKey: 'video.planAlreadyConfirmed',
        error: 'This story plan has already been used.',
      });
    }
    hydratedPlan = hydrateVideoPlanRow(planRow);
  } else {
    if (!d.prompt || d.prompt.trim().length < 3 || d.duration_seconds === undefined) {
      return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
    }
  }

  const storyMode = hydratedPlan ? true : Boolean(d.story_mode);
  const effectiveMode: VideoMode =
    d.mode ?? hydratedPlan?.params.mode ?? (storyMode ? 'hybrid' : 'full');
  const effectiveTier = hydratedPlan?.params.tier ?? d.tier ?? 'standard';
  const effectiveOrientation = hydratedPlan?.params.orientation ?? d.orientation ?? '9:16';
  const effectivePrompt = hydratedPlan ? hydratedPlan.params.prompt : d.prompt!.trim();
  const sceneDurations = hydratedPlan
    ? hydratedPlan.plan.scenes.map((s) => s.duration_seconds)
    : undefined;
  const durationSeconds = hydratedPlan
    ? sceneDurations!.reduce((sum, sec) => sum + sec, 0)
    : Math.ceil(d.duration_seconds!);

  const balance = getUserCreditBalance(user.id);
  const accountTier = getAccountTier(balance);
  const minDuration = getMinVideoDurationSeconds(accountTier, settings);

  if (durationSeconds < minDuration) {
    return res.status(400).json({
      errorKey: 'video.durationTooShort',
      minDuration,
      error: `Minimum video duration for your account is ${minDuration}s.`,
    });
  }
  if (durationSeconds > settings.video_max_duration_seconds) {
    return res.status(400).json({
      errorKey: 'pipeline.errorGeneric',
      error: `Requested duration (${durationSeconds}s) exceeds maximum allowed (${settings.video_max_duration_seconds}s).`,
    });
  }

  const sfxEnabled = Boolean(d.sfx);
  if (sfxEnabled) {
    if (!settings.sfx_enabled) {
      return res.status(400).json({ errorKey: 'wizard.sfxDisabled' });
    }
    if (accountTier === 'free') {
      return res.status(402).json({
        errorKey: 'wizard.submitErrorFreeSfx',
        upgradeReason: 'sfx_addon',
      });
    }
  }

  const clientRequestId = d.request_id?.trim() || null;
  const findExistingByRequestId = () => {
    if (!clientRequestId) return null;
    return db
      .prepare(
        `SELECT p.id as project_id, j.id as job_id
         FROM projects p
         LEFT JOIN jobs j ON j.project_id = p.id AND (j.type = 'generate_reel' OR j.kind = 'generate_reel')
         WHERE p.user_id = ? AND p.request_id = ? AND p.project_kind = 'video'
         ORDER BY j.created_at DESC
         LIMIT 1`,
      )
      .get(user.id, clientRequestId) as { project_id: string; job_id: string | null } | undefined;
  };

  const existingReplay = findExistingByRequestId();
  if (existingReplay) {
    return res.json({
      projectId: existingReplay.project_id,
      jobId: existingReplay.job_id,
      balance: getUserCreditBalance(user.id),
      deduplicated: true,
    });
  }

  const activeJobs = (
    db
      .prepare(
        "SELECT COUNT(*) as c FROM jobs j JOIN projects p ON p.id = j.project_id WHERE p.user_id = ? AND j.status IN ('queued', 'running')",
      )
      .get(user.id) as { c: number }
  ).c;
  if (activeJobs >= 2) {
    return res.status(429).json({ errorKey: 'pipeline.errorGeneric' });
  }

  const chainLastFrame = Boolean(
    storyMode && (hydratedPlan ? hydratedPlan.params.chain_last_frame : d.chain_last_frame),
  );

  const effectiveStyleId = hydratedPlan?.params.style_id ?? d.style_id;
  let resolvedStyle = effectiveStyleId ? getActiveStyleById(effectiveStyleId) : undefined;
  if (effectiveStyleId && !resolvedStyle) {
    return res.status(400).json({ errorKey: 'wizard.submitErrorStyleInactive' });
  }
  if (!resolvedStyle) {
    resolvedStyle = db
      .prepare('SELECT * FROM styles WHERE active = 1 ORDER BY rowid ASC LIMIT 1')
      .get() as ReturnType<typeof getActiveStyleById>;
  }

  const charSelection = storyMode
    ? normalizeSelectedCharacterSelection({
        character_id: hydratedPlan ? undefined : d.character_id,
        character_ids: hydratedPlan?.params.character_ids ?? d.character_ids,
        character_mode: hydratedPlan?.params.character_mode ?? d.character_mode,
      })
    : { characterIds: [], characterMode: 'off' as CharacterConsistencyMode };

  if (charSelection.characterIds.length > 0 && charSelection.characterMode !== 'off') {
    for (const cid of charSelection.characterIds) {
      const charRow = db
        .prepare('SELECT id FROM characters WHERE id = ? AND (is_preset = 1 OR user_id = ?)')
        .get(cid, user.id) as { id: string } | undefined;
      if (!charRow) {
        return res.status(400).json({ errorKey: 'wizard.submitErrorCharacterInvalid' });
      }
    }
  }

  const narrationEnabled = Boolean(d.narration);
  const resolvedLanguage = (
    d.language ??
    hydratedPlan?.params.language ??
    'en'
  )
    .trim()
    .toLowerCase() || 'en';
  const useElevenV3 = narrationEnabled && d.voice_provider === 'eleven_v3';
  let resolvedPremiumVoiceId: string | null = null;
  if (useElevenV3) {
    if (!isPremiumVoiceEnabled()) {
      return res.status(400).json({ errorKey: 'wizard.premiumVoiceDisabled' });
    }
    if (accountTier === 'free') {
      return res.status(402).json({
        errorKey: 'wizard.submitErrorFreeVoice',
        upgradeReason: 'premium_voice',
      });
    }
    const pv = d.premium_voice_id
      ? getPremiumVoiceById(d.premium_voice_id)
      : getEnabledPremiumVoices()[0];
    if (!pv || !pv.enabled) {
      return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });
    }
    resolvedPremiumVoiceId = pv.id;
  }

  let resolvedVoiceId = 'v_en_2';
  if (d.voice_id) {
    const pickedVoice = getActiveVoiceById(d.voice_id);
    if (!pickedVoice) {
      return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });
    }
    resolvedVoiceId = pickedVoice.id;
  } else {
    const stdVoice =
      (db
        .prepare(
          "SELECT id FROM voices WHERE active = 1 AND language = ? AND tier = 'standard' ORDER BY rowid ASC LIMIT 1",
        )
        .get(resolvedLanguage) as { id: string } | undefined) ??
      (db
        .prepare("SELECT id FROM voices WHERE active = 1 AND tier = 'standard' ORDER BY rowid ASC LIMIT 1")
        .get() as { id: string } | undefined) ??
      (db.prepare('SELECT id FROM voices WHERE active = 1 ORDER BY rowid ASC LIMIT 1').get() as
        | { id: string }
        | undefined);
    if (stdVoice?.id) resolvedVoiceId = stdVoice.id;
  }

  let verifiedSourceUploadId: string | null = null;
  let initialThumbnailRef = '';

  const verifySourceUploadTask = async (): Promise<
    | { ok: true; uploadId: string | null; thumbnailRef: string }
    | { ok: false; status: number; body: Record<string, unknown> }
  > => {
    if (!d.source_upload_id) {
      return { ok: true, uploadId: null, thumbnailRef: '' };
    }
    const uploadRow = await getUploadRow(d.source_upload_id, user.id);
    if (!uploadRow || uploadRow.kind !== 'image' || uploadRow.status !== 'ready') {
      return { ok: false, status: 400, body: { errorKey: 'uploads.failed' } };
    }
    const imageBuffer = await downloadBufferFromStorage(
      uploadRow.storage_bucket,
      uploadRow.storage_path,
    ).catch(() => null);
    if (!imageBuffer || imageBuffer.length === 0) {
      return { ok: false, status: 400, body: { errorKey: 'uploads.failed' } };
    }
    const safety = await inspectUploadedImageForVideo({
      imageBuffer,
      mimeType: uploadRow.mime,
      rightsConfirmed: d.rights_confirmed ?? Boolean(uploadRow.rights_confirmed),
    });
    if (!safety.allowed) {
      return {
        ok: false,
        status: 400,
        body: {
          errorKey: safety.retryable ? 'uploads.tryAgain' : 'uploads.failed',
          code: safety.code,
          retryable: safety.retryable,
          error: safety.reason,
        },
      };
    }
    return {
      ok: true,
      uploadId: uploadRow.id,
      thumbnailRef: `storage://${uploadRow.storage_bucket}/${uploadRow.storage_path}`,
    };
  };

  const moderatePromptTask = async (): Promise<
    | { ok: true }
    | { ok: false; status: number; body: Record<string, unknown> }
  > => {
    if (hydratedPlan) return { ok: true };
    const mod = await moderateVideoPrompt(effectivePrompt);
    if (!mod.allowed) {
      return {
        ok: false,
        status: 400,
        body: {
          errorKey: mod.reasonKey || 'pipeline.errorModeration',
          retryable: mod.retryable,
          error: mod.message,
        },
      };
    }
    return { ok: true };
  };

  const [sourceResult, modResult] = await Promise.all([
    verifySourceUploadTask(),
    moderatePromptTask(),
  ]);
  if (!sourceResult.ok) {
    return res.status(sourceResult.status).json(sourceResult.body);
  }
  if (!modResult.ok) {
    return res.status(modResult.status).json(modResult.body);
  }
  verifiedSourceUploadId = sourceResult.uploadId;
  initialThumbnailRef = sourceResult.thumbnailRef;

  const narrationCharacters = hydratedPlan && narrationEnabled
    ? hydratedPlan.plan.scenes.reduce((sum, s) => sum + s.narration_text.trim().length, 0)
    : undefined;

  const defaultMotionCycle: MotionPreset[] = [
    'slow_zoom_in',
    'push_in',
    'slow_zoom_out',
    'pan_right',
    'pan_left',
  ];

  // Build explicit scene specs for Hydrated Plans OR un-planned Hybrid mode.
  // Keep Full-mode without a plan identical to pre-4B-2 clip-extend grouping.
  interface PreparedSceneSpec {
    sceneIndex: number;
    sourceType: 'ai_clip' | 'animated_image';
    motionPreset: MotionPreset;
    prompt: string;
    narrationText: string;
    sfxPrompt: string;
    featuresCharacter: boolean;
    plannedSeconds: number;
  }

  let preparedScenes: PreparedSceneSpec[] | null = null;
  if (hydratedPlan) {
    preparedScenes = hydratedPlan.plan.scenes.map((s, idx) => ({
      sceneIndex: idx,
      sourceType:
        effectiveMode === 'full'
          ? 'ai_clip'
          : (s.source_type ?? 'ai_clip'),
      motionPreset:
        s.motion_preset && MOTION_PRESETS.includes(s.motion_preset)
          ? s.motion_preset
          : defaultMotionCycle[idx % defaultMotionCycle.length],
      prompt: s.prompt,
      narrationText: s.narration_text,
      sfxPrompt: s.sfx_prompt,
      featuresCharacter: Boolean(s.features_character),
      plannedSeconds: s.duration_seconds,
    }));
  } else if (effectiveMode === 'hybrid') {
    const hybridSchedule = storyMode
      ? planStoryScenes(effectiveTier, durationSeconds)
      : planBilledSeconds(effectiveTier, durationSeconds);
    const durations = hybridSchedule.clips.map((c) => c.duration);
    const sourceTypes = proposeHybridSceneTypes(
      durations.length,
      settings.video_animated_fraction,
    );
    const hasEverySceneChars =
      charSelection.characterIds.length > 0 && charSelection.characterMode === 'every_scene';
    preparedScenes = durations.map((dur, idx) => ({
      sceneIndex: idx,
      sourceType: sourceTypes[idx] ?? 'animated_image',
      motionPreset: defaultMotionCycle[idx % defaultMotionCycle.length],
      prompt: effectivePrompt,
      narrationText: narrationEnabled ? effectivePrompt : '',
      sfxPrompt: '',
      featuresCharacter:
        hasEverySceneChars ||
        (charSelection.characterIds.length > 0 &&
          charSelection.characterMode === 'key_scenes' &&
          (sourceTypes[idx] === 'ai_clip' || idx === 0)),
      plannedSeconds: dur,
    }));
  }

  const quoteScenes = preparedScenes
    ? preparedScenes.map((s) => ({
        source_type: s.sourceType,
        duration_seconds: s.plannedSeconds,
        features_character: s.featuresCharacter,
        ...(hydratedPlan ? { sfx_prompt: s.sfxPrompt } : {}),
      }))
    : undefined;

  const quote = quoteVideo({
    tier: effectiveTier,
    durationSeconds,
    mode: effectiveMode,
    orientation: effectiveOrientation,
    storyMode,
    includeKeyframes: storyMode,
    hasCharacter: charSelection.characterIds.length > 0 && charSelection.characterMode !== 'off',
    characterMode: charSelection.characterMode,
    chainLastFrame,
    styleMultiplier: Number(resolvedStyle?.image_cost_multiplier ?? 1),
    sfx: sfxEnabled,
    premiumVoice: useElevenV3,
    narration: narrationEnabled,
    narrationCharacters,
    sceneDurations: quoteScenes ? undefined : sceneDurations,
    scenes: quoteScenes,
    includePlanFee: false,
    settings,
    prices: getPriceMap(),
  });

  const freeCheck =
    accountTier === 'free' ? canUseFreeVideo(user.id, quote.estimated_wholesale_usd) : null;
  const useFreeClip =
    accountTier === 'free' &&
    !sfxEnabled &&
    durationSeconds <= settings.video_free_clip_seconds &&
    Boolean(freeCheck?.allowed);

  if (accountTier === 'free' && !useFreeClip && balance.total < quote.total_credits) {
    if (freeCheck && !freeCheck.allowed && durationSeconds <= settings.video_free_clip_seconds) {
      return res.status(402).json({
        errorKey: 'wizard.insufficientTitle',
        upgradeReason: 'insufficient_credits',
        freeLimitReason: freeCheck.reason,
        needed: quote.total_credits,
        available: balance.total,
      });
    }
  }

  const creditsToReserve = useFreeClip ? 0 : quote.total_credits;
  const defaultNiche = db.prepare('SELECT id FROM niches ORDER BY rowid ASC LIMIT 1').get() as
    | { id: string }
    | undefined;
  const defaultSub = db.prepare('SELECT id FROM sub_niches ORDER BY rowid ASC LIMIT 1').get() as
    | { id: string }
    | undefined;

  const projectId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  const hasCustomTitle = Boolean(d.title && d.title.trim().length > 0) || Boolean(hydratedPlan?.plan.title);
  const derivedTitle =
    d.title?.trim() ||
    hydratedPlan?.plan.title?.trim() ||
    effectivePrompt.slice(0, 56) ||
    'AI Video';
  const hasSourceImage = Boolean(verifiedSourceUploadId);

  const plannedClips = quote.clip_plan.clips;
  const totalBilled = Math.max(1, quote.clip_plan.totalBilledSeconds);
  const overshootRemaining = quote.clip_plan.overshootSeconds;

  let allocatedCredits = 0;
  const perClipCredits = plannedClips.map((c, idx) => {
    if (creditsToReserve === 0) return 0;
    if (idx === plannedClips.length - 1) {
      return Math.max(0, quote.ai_video_credits - allocatedCredits);
    }
    const share = Math.round((quote.ai_video_credits * c.duration) / totalBilled);
    allocatedCredits += share;
    return share;
  });

  interface ClipInsertSpec {
    clipIndex: number;
    sceneIndex: number;
    kind: 'generate' | 'extend';
    duration: number;
    requestedSeconds: number;
    creditsCharged: number;
    prevOfChain: boolean;
  }

  const finalSceneSpecs: PreparedSceneSpec[] = preparedScenes
    ? preparedScenes
    : (() => {
        const groups = new Map<number, (typeof plannedClips)[number][]>();
        let scCursor = -1;
        for (const pc of plannedClips) {
          if (pc.kind === 'generate') scCursor += 1;
          const arr = groups.get(scCursor) ?? [];
          arr.push(pc);
          groups.set(scCursor, arr);
        }
        return Array.from(groups.keys())
          .sort((a, b) => a - b)
          .map((sIdx) => {
            const grp = groups.get(sIdx) ?? [];
            const sec = Math.max(
              1,
              grp.reduce((sum, item) => sum + item.duration, 0),
            );
            return {
              sceneIndex: sIdx,
              sourceType: 'ai_clip' as const,
              motionPreset: 'slow_zoom_in' as MotionPreset,
              prompt: effectivePrompt,
              narrationText: narrationEnabled && !storyMode ? effectivePrompt : '',
              sfxPrompt: '',
              featuresCharacter:
                charSelection.characterIds.length > 0 && charSelection.characterMode === 'every_scene',
              plannedSeconds: sec,
            };
          });
      })();

  const clipInsertSpecs: ClipInsertSpec[] = [];
  if (preparedScenes) {
    let globalClipIdx = 0;
    const aiScenes = finalSceneSpecs.filter((s) => s.sourceType === 'ai_clip');
    aiScenes.forEach((sc, aiPos) => {
      const subPlan = planBilledSeconds(effectiveTier, sc.plannedSeconds);
      const isLastAiScene = aiPos === aiScenes.length - 1;
      subPlan.clips.forEach((subClip, subPos) => {
        const isVeryLastClip = isLastAiScene && subPos === subPlan.clips.length - 1;
        clipInsertSpecs.push({
          clipIndex: globalClipIdx,
          sceneIndex: sc.sceneIndex,
          kind: subClip.kind,
          duration: subClip.duration,
          requestedSeconds: isVeryLastClip
            ? Math.max(1, subClip.duration - overshootRemaining)
            : subClip.duration,
          creditsCharged: perClipCredits[globalClipIdx] ?? 0,
          prevOfChain: subClip.kind === 'extend',
        });
        globalClipIdx += 1;
      });
    });
  } else {
    let scCursor = -1;
    for (let i = 0; i < plannedClips.length; i++) {
      const pc = plannedClips[i];
      if (pc.kind === 'generate') scCursor += 1;
      const isLastClip = i === plannedClips.length - 1;
      clipInsertSpecs.push({
        clipIndex: i,
        sceneIndex: scCursor,
        kind: pc.kind,
        duration: pc.duration,
        requestedSeconds: isLastClip ? Math.max(1, pc.duration - overshootRemaining) : pc.duration,
        creditsCharged: perClipCredits[i] ?? 0,
        prevOfChain: pc.kind === 'extend',
      });
    }
  }

  const totalVoiceCredits =
    creditsToReserve === 0 || !narrationEnabled
      ? 0
      : Math.max(0, quote.voice_credits + quote.premium_voice_credits);
  const perSceneVoiceCredits = allocatePerSceneVoiceCredits({
    totalVoiceCredits,
    scenes: finalSceneSpecs.map((s) => ({
      sceneIndex: s.sceneIndex,
      narrationText: s.narrationText,
      plannedSeconds: s.plannedSeconds,
    })),
  });

  // Allocate animated_image_credits across animated_image scenes
  const totalAnimImageCredits = creditsToReserve === 0 ? 0 : (quote.animated_image_credits ?? 0);
  const animSceneCreditsByIndex = new Map<number, number>();
  const animSceneList = finalSceneSpecs.filter((s) => s.sourceType === 'animated_image');
  if (animSceneList.length > 0 && totalAnimImageCredits > 0) {
    const charWeight =
      charSelection.characterIds.length > 0 && charSelection.characterMode !== 'off' ? 2 : 1;
    const weights = animSceneList.map((s) => (s.featuresCharacter ? charWeight : 1));
    const totalWeight = Math.max(1, weights.reduce((a, b) => a + b, 0));
    let animAllocated = 0;
    animSceneList.forEach((sc, idx) => {
      if (idx === animSceneList.length - 1) {
        animSceneCreditsByIndex.set(sc.sceneIndex, Math.max(0, totalAnimImageCredits - animAllocated));
      } else {
        const share = Math.round((totalAnimImageCredits * weights[idx]) / totalWeight);
        animAllocated += share;
        animSceneCreditsByIndex.set(sc.sceneIndex, share);
      }
    });
  }

  // Allocate sfx_credits across eligible scenes (skip scenes with explicitly cleared sfx_prompt in a plan)
  const sfxCreditsByIndex = new Map<number, number>();
  const totalSfxCredits = creditsToReserve === 0 || !sfxEnabled ? 0 : quote.sfx_credits;
  if (totalSfxCredits > 0) {
    const eligibleForSfx = finalSceneSpecs.filter((s) => {
      const eligibleSource =
        s.sourceType === 'animated_image' || settings.sfx_apply_to_animated_scenes;
      if (!eligibleSource) return false;
      if (hydratedPlan && s.sfxPrompt.trim() === '') return false;
      return true;
    });
    const weights = eligibleForSfx.map((s) =>
      clampSfxSceneDurationSec(s.plannedSeconds, settings.sfx_seconds_per_scene),
    );
    const totalWeight = Math.max(1, weights.reduce((a, b) => a + b, 0));
    let sfxAllocated = 0;
    eligibleForSfx.forEach((sc, idx) => {
      if (idx === eligibleForSfx.length - 1) {
        sfxCreditsByIndex.set(sc.sceneIndex, Math.max(0, totalSfxCredits - sfxAllocated));
      } else {
        const share = Math.round((totalSfxCredits * weights[idx]) / totalWeight);
        sfxAllocated += share;
        sfxCreditsByIndex.set(sc.sceneIndex, share);
      }
    });
  }

  const resolvedVoiceProvider: VoiceProvider = useElevenV3 ? 'eleven_v3' : 'gemini';
  const captionsEnabledFlag = narrationEnabled ? (d.captions_enabled !== false ? 1 : 0) : 0;

  const createTx = db.transaction(() => {
    const replay = findExistingByRequestId();
    if (replay) {
      return {
        ok: true as const,
        deduplicated: true as const,
        projectId: replay.project_id,
        jobId: replay.job_id,
      };
    }

    if (planRow) {
      const confirmRes = db
        .prepare(
          "UPDATE video_plans SET status = 'confirmed', project_id = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
        )
        .run(projectId, now, planRow.id);
      if (confirmRes.changes === 0) {
        return { ok: false as const, conflict: true as const, available: balance.total };
      }
      db.prepare("UPDATE video_cost_ledger SET project_id = ? WHERE project_id = ? AND kind = 'plan'").run(
        projectId,
        planRow.id,
      );
    }

    if (creditsToReserve > 0) {
      const reserved = reserveCredits(user.id, creditsToReserve, projectId, jobId);
      if (!reserved.ok) {
        return { ok: false as const, conflict: false as const, available: reserved.available };
      }
    }

    db.prepare(
      `INSERT INTO projects (
        id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
        style_id, character_id, character_ids_json, character_mode,
        voice_id, voice_speed, voice_provider, premium_voice_id, sfx_enabled, music_track_id, caption_preset, caption_font, captions_enabled,
        length_tier, aspect_ratio, visual_density, status, credits_quoted, credits_final,
        thumbnail_url, is_free_watermarked, references_json, request_id, completed_unseen,
        video_tier, video_mode, video_source_upload_id, video_options_json, generation_state_json,
        created_at, updated_at
      )
      VALUES (?, ?, 'video', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'rich', 'creating', ?, 0, ?, ?, '[]', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      projectId,
      user.id,
      derivedTitle,
      defaultNiche?.id ?? 'niche_storytelling',
      defaultSub?.id ?? 'sub_storytelling',
      resolvedLanguage,
      effectivePrompt,
      resolvedStyle?.id ?? 'realistic_human',
      charSelection.characterIds[0] ?? null,
      JSON.stringify(charSelection.characterIds),
      charSelection.characterMode,
      resolvedVoiceId,
      d.voice_speed ?? 1.0,
      resolvedVoiceProvider,
      resolvedPremiumVoiceId,
      sfxEnabled ? 1 : 0,
      d.caption_preset ?? 'bold_pop',
      d.caption_font ? normalizeCaptionFont(d.caption_font) : null,
      captionsEnabledFlag,
      durationSeconds,
      effectiveOrientation,
      creditsToReserve,
      initialThumbnailRef,
      useFreeClip ? 1 : 0,
      clientRequestId,
      effectiveTier,
      effectiveMode,
      verifiedSourceUploadId,
      JSON.stringify({
        orientation: effectiveOrientation,
        mode: effectiveMode,
        narration: narrationEnabled,
        sfx: sfxEnabled,
        nativeAudio: d.native_audio !== false,
        storyMode,
        chainLastFrame,
        hasCustomTitle,
        planId: planRow?.id ?? null,
        overshootSeconds: overshootRemaining,
      }),
      JSON.stringify({
        moderated: true,
        ...(hydratedPlan
          ? {
              storyPlanned: true,
              storyScript: hydratedPlan.plan.full_script,
              planId: hydratedPlan.id,
            }
          : {}),
      }),
      now,
      now,
    );

    const useOmniR2vOnInit =
      effectiveTier !== 'lite' &&
      charSelection.characterIds.length > 0 &&
      charSelection.characterMode === 'every_scene';

    const sceneIdByIndex = new Map<number, string>();
    const sceneSpecByIndex = new Map<number, PreparedSceneSpec>();
    for (let sIdxPos = 0; sIdxPos < finalSceneSpecs.length; sIdxPos++) {
      const sc = finalSceneSpecs[sIdxPos];
      sceneSpecByIndex.set(sc.sceneIndex, sc);
      const sceneRow = insertVideoSceneRow({
        project_id: projectId,
        scene_index: sc.sceneIndex,
        source_type: sc.sourceType,
        prompt: sc.prompt,
        narration_text: sc.narrationText,
        sfx_prompt: sc.sfxPrompt,
        features_character: sc.featuresCharacter,
        planned_seconds: sc.plannedSeconds,
        motion_preset: sc.motionPreset,
        image_ref:
          sc.sourceType === 'animated_image' && sc.sceneIndex === 0 && initialThumbnailRef
            ? initialThumbnailRef
            : null,
        voice_provider: resolvedVoiceProvider,
        credits_charged: perSceneVoiceCredits[sIdxPos] ?? 0,
        image_credits: animSceneCreditsByIndex.get(sc.sceneIndex) ?? 0,
        sfx_credits: sfxCreditsByIndex.get(sc.sceneIndex) ?? 0,
        voice_status: narrationEnabled ? 'pending' : 'ready',
        status: 'pending',
      });
      sceneIdByIndex.set(sc.sceneIndex, sceneRow.id);
    }

    let prevClipId: string | null = null;
    for (const cSpec of clipInsertSpecs) {
      if (cSpec.kind === 'generate') {
        prevClipId = null;
      }
      const scSpec = sceneSpecByIndex.get(cSpec.sceneIndex);
      const endpointModel = resolveVideoFalEndpoint(
        effectiveTier,
        cSpec.kind,
        storyMode || (cSpec.kind === 'generate' && cSpec.sceneIndex === 0 && hasSourceImage),
        useOmniR2vOnInit,
      );
      const inserted = insertVideoClipRow({
        project_id: projectId,
        scene_id: sceneIdByIndex.get(cSpec.sceneIndex) ?? null,
        clip_index: cSpec.clipIndex,
        scene_index: cSpec.sceneIndex,
        kind: cSpec.kind,
        tier: effectiveTier,
        model: endpointModel,
        prompt: scSpec?.prompt ?? effectivePrompt,
        sfx_prompt: scSpec?.sfxPrompt ?? '',
        scene_narration: scSpec?.narrationText ?? '',
        features_character: scSpec?.featuresCharacter ? 1 : 0,
        used_last_frame_seed: 0,
        source_image_ref:
          cSpec.kind === 'generate' && cSpec.sceneIndex === 0 && initialThumbnailRef
            ? initialThumbnailRef
            : null,
        source_clip_id: cSpec.prevOfChain ? prevClipId : null,
        requested_seconds: cSpec.requestedSeconds,
        billed_seconds: cSpec.duration,
        status: 'pending',
        credits_charged: cSpec.creditsCharged,
      });
      prevClipId = inserted.id;
    }

    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, meta_json, attempts, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, 0, ?, ?, 1, ?, ?, ?)`,
    ).run(
      jobId,
      projectId,
      clipInsertSpecs.length + animSceneList.length + 1,
      JSON.stringify({ credits_reserved: creditsToReserve, is_free_clip: useFreeClip }),
      now,
      now,
      now,
    );

    return { ok: true as const, deduplicated: false as const, projectId, jobId };
  });

  const outcome = createTx();
  if (!outcome.ok) {
    if ('conflict' in outcome && outcome.conflict) {
      return res.status(409).json({
        errorKey: 'video.planAlreadyConfirmed',
        error: 'This story plan has already been used.',
      });
    }
    return res.status(402).json({
      errorKey: 'wizard.insufficientTitle',
      upgradeReason: 'insufficient_credits',
      needed: creditsToReserve,
      available: outcome.available,
    });
  }

  if (!outcome.deduplicated) {
    if (d.draft_id) {
      void markCreationDraftConverted(d.draft_id, user.id).catch((e) =>
        console.warn('[creation-drafts] convert after video create failed:', e),
      );
    }
    setImmediate(() => {
      void runGenerateVideoJob(projectId, jobId);
    });
  }

  res.json({
    projectId: outcome.projectId,
    jobId: outcome.jobId,
    isFreeClip: useFreeClip,
    quote: user.role === 'admin' ? quote : sanitizeVideoQuoteForClient(quote),
    balance: getUserCreditBalance(user.id),
    deduplicated: outcome.deduplicated,
  });
  } catch (err) {
    return handleRouteError(res, 'videos:create', err);
  }
});

app.get('/api/videos/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const project = db
      .prepare("SELECT * FROM projects WHERE id = ? AND user_id = ? AND project_kind = 'video'")
      .get(req.params.id, user.id) as Record<string, unknown> | undefined;
    if (!project) {
      return res.status(404).json({ errorKey: 'reel.loadError' });
    }

    const hydratedProject = await hydrateProjectSummary(project);
    const clipRows = listVideoClipsForProject(req.params.id);
    const clips: VideoClipItem[] = await Promise.all(
      clipRows.map(async (c) => ({
        id: c.id,
        project_id: c.project_id,
        clip_index: c.clip_index,
        scene_index: c.scene_index,
        kind: c.kind,
        tier: c.tier,
        model: c.model,
        prompt: c.prompt,
        sfx_prompt: c.sfx_prompt ?? '',
        scene_narration: c.scene_narration ?? '',
        features_character: Boolean(c.features_character),
        used_last_frame_seed: Boolean(c.used_last_frame_seed),
        source_image_url: c.source_image_ref
          ? await resolveSignedUrl(c.source_image_ref, 3600).catch(() => null)
          : null,
        source_clip_id: c.source_clip_id,
        requested_seconds: c.requested_seconds,
        billed_seconds: c.billed_seconds,
        status: c.status,
        fal_request_id: c.fal_request_id,
        video_url: c.storage_ref
          ? await resolveSignedUrl(c.storage_ref, 3600).catch(() => null)
          : null,
        actual_duration_s: c.actual_duration_s,
        attempts: c.attempts,
        last_error: c.last_error,
        ...(user.role === 'admin' ? { estimated_wholesale_usd: c.estimated_wholesale_usd } : {}),
        credits_charged: c.credits_charged,
        credits_refunded: c.credits_refunded,
        created_at: c.created_at,
        updated_at: c.updated_at,
      })),
    );

    const sceneRows = listVideoScenesForProject(req.params.id);
    const videoScenes: VideoSceneItem[] = await Promise.all(
      sceneRows.map(async (s) => {
        let wordTimings: WordTimestamp[] | null = null;
        if (s.word_timings_json) {
          try {
            const parsedTimings = JSON.parse(s.word_timings_json);
            if (Array.isArray(parsedTimings)) wordTimings = parsedTimings;
          } catch {
            wordTimings = null;
          }
        }
        return {
          id: s.id,
          project_id: s.project_id,
          scene_index: s.scene_index,
          source_type: s.source_type,
          prompt: s.prompt,
          narration_text: s.narration_text,
          sfx_prompt: s.sfx_prompt,
          features_character: Boolean(s.features_character),
          planned_seconds: s.planned_seconds,
          image_ref: s.image_ref,
          image_url: s.image_ref
            ? await resolveSignedUrl(s.image_ref, 3600).catch(() => null)
            : null,
          motion_preset: s.motion_preset as MotionPreset,
          transition_preset: s.transition_preset as TransitionPreset,
          voice_audio_ref: s.voice_audio_ref,
          voice_audio_url: s.voice_audio_ref
            ? await resolveSignedUrl(s.voice_audio_ref, 3600).catch(() => null)
            : null,
          voice_seconds: s.voice_seconds,
          word_timings: wordTimings,
          voice_provider: s.voice_provider,
          voice_fallback_from:
            s.voice_fallback_from === 'eleven_v3' ? 'eleven_v3' : null,
          sfx_url: s.sfx_url
            ? await resolveSignedUrl(s.sfx_url, 3600).catch(() => null)
            : null,
          sfx_duration_ms: s.sfx_duration_ms ?? 0,
          sfx_error: s.sfx_error ?? null,
          duration_mismatch: Boolean(s.duration_mismatch),
          credits_charged: s.credits_charged,
          credits_refunded: s.credits_refunded,
          image_credits: s.image_credits ?? 0,
          sfx_credits: s.sfx_credits ?? 0,
          sfx_refunded: s.sfx_refunded ?? 0,
          status: s.status,
          voice_status: s.voice_status,
          last_error: s.last_error,
          created_at: s.created_at,
          updated_at: s.updated_at,
        };
      }),
    );

    const job = db
      .prepare(
        "SELECT * FROM jobs WHERE project_id = ? AND (type = 'generate_reel' OR kind = 'generate_reel') ORDER BY created_at DESC LIMIT 1",
      )
      .get(req.params.id) as Record<string, unknown> | undefined;
    const events = job
      ? db.prepare('SELECT * FROM job_events WHERE job_id = ? ORDER BY created_at ASC').all(String(job.id))
      : [];

    const renderedVideoUrl =
      typeof project.rendered_video_ref === 'string' && project.rendered_video_ref.trim()
        ? await resolveSignedUrl(project.rendered_video_ref.trim(), 3600).catch(() => null)
        : null;

    let sourceImageUrl: string | null = null;
    if (typeof project.video_source_upload_id === 'string' && project.video_source_upload_id.trim()) {
      const uploadRow = await getUploadRow(project.video_source_upload_id, user.id).catch(() => null);
      if (uploadRow && uploadRow.status === 'ready') {
        sourceImageUrl = await resolveSignedUrl(
          `storage://${uploadRow.storage_bucket}/${uploadRow.storage_path}`,
          3600,
        ).catch(() => null);
      }
    }

    const videoOpts = (hydratedProject.video_options ?? {}) as Record<string, unknown>;
    const storyMode = Boolean(videoOpts.storyMode);
    const chainLastFrame = Boolean(videoOpts.chainLastFrame);
    const narrationEnabled = Boolean(videoOpts.narration);

    let storyScript = '';
    let planId: string | null =
      typeof videoOpts.planId === 'string' ? videoOpts.planId : null;
    let durationMismatches: Array<{
      scene_index: number;
      voice_seconds: number;
      scene_seconds: number;
    }> = [];
    if (typeof project.generation_state_json === 'string' && project.generation_state_json.trim()) {
      try {
        const gs = JSON.parse(project.generation_state_json) as {
          storyScript?: string;
          planId?: string;
          durationMismatches?: Array<{
            scene_index: number;
            voice_seconds: number;
            scene_seconds: number;
          }>;
        };
        storyScript = typeof gs.storyScript === 'string' ? gs.storyScript : '';
        if (!planId && typeof gs.planId === 'string') planId = gs.planId;
        if (Array.isArray(gs.durationMismatches)) durationMismatches = gs.durationMismatches;
      } catch {
        storyScript = '';
      }
    }

    const styleRow =
      typeof project.style_id === 'string' && project.style_id
        ? (db.prepare('SELECT name FROM styles WHERE id = ?').get(project.style_id) as
            | { name: string }
            | undefined)
        : undefined;

    const charIds = Array.isArray(hydratedProject.character_ids) ? hydratedProject.character_ids : [];
    const storyCharacters = await Promise.all(
      charIds.map(async (cid: string) => {
        const ch = db
          .prepare('SELECT id, name, master_asset_url FROM characters WHERE id = ?')
          .get(cid) as { id: string; name: string; master_asset_url: string } | undefined;
        if (!ch) return null;
        return {
          id: ch.id,
          name: ch.name,
          master_asset_url: ch.master_asset_url
            ? await resolveSignedUrl(ch.master_asset_url, 3600).catch(() => '')
            : '',
        };
      }),
    );

    const settings = getVideoPricingSettings();
    const fallbackThumb =
      hydratedProject.thumbnail_url ||
      sourceImageUrl ||
      videoScenes.find((s) => Boolean(s.image_url))?.image_url ||
      clips[0]?.source_image_url ||
      '';

    res.json({
      ...hydratedProject,
      thumbnail_url: fallbackThumb,
      style_name: styleRow?.name ?? null,
      video_mode:
        (hydratedProject.video_mode === 'hybrid' || hydratedProject.video_mode === 'full'
          ? hydratedProject.video_mode
          : videoOpts.mode === 'hybrid'
            ? 'hybrid'
            : 'full') as VideoMode,
      sfx_enabled: Boolean(hydratedProject.sfx_enabled || videoOpts.sfx),
      sfx_apply_to_animated_scenes: settings.sfx_apply_to_animated_scenes,
      story_mode: storyMode,
      chain_last_frame: chainLastFrame,
      narration_enabled: narrationEnabled,
      plan_id: planId,
      story_script: storyScript || undefined,
      duration_mismatches: durationMismatches.length > 0 ? durationMismatches : undefined,
      story_characters: storyCharacters.filter(Boolean),
      video_source_image_url: sourceImageUrl,
      rendered_video_url: renderedVideoUrl,
      video_scenes: videoScenes,
      clips,
      job: job ? { ...job, events } : null,
    });
  } catch (err) {
    console.error('[videos:get]', err);
    res.status(500).json({ errorKey: 'reel.loadError' });
  }
});

app.post('/api/videos/:id/stop', requireAuth, rateLimit(20), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const outcome = await requestStopVideoGenerationJob(req.params.id, user.id);
    return res.json({ ok: true, ...outcome });
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus === 404) return res.status(404).json({ errorKey: 'reel.loadError' });
    if (httpStatus === 403) return res.status(403).json({ errorKey: 'reel.actionError' });
    console.error('[videos:stop]', err);
    return res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.post('/api/videos/:id/retry', requireAuth, rateLimit(10), (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const outcome = retryVideoGenerationProject({
      projectId: req.params.id,
      userId: user.id,
    });
    res.json(outcome);
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus === 402) {
      return res.status(402).json({
        errorKey: err.errorKey || 'wizard.insufficientTitle',
        upgradeReason: 'insufficient_credits',
        needed: err.needed,
        available: err.available,
      });
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({ errorKey: err.errorKey || 'pipeline.errorGeneric' });
    }
    console.error('[videos:retry]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.get('/api/videos/:id/clips/:index/regenerate/quote', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const clipIndex = Number(req.params.index);
  if (!Number.isInteger(clipIndex) || clipIndex < 0) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }
  try {
    const quote = quoteVideoClipRegenChain({
      projectId: req.params.id,
      userId: user.id,
      clipIndex,
    });
    res.json(quote);
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({ errorKey: err.errorKey || 'pipeline.errorGeneric' });
    }
    console.error('[videos:clips:regenerate:quote]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.post('/api/videos/:id/clips/:index/regenerate', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const clipIndex = Number(req.params.index);
  if (!Number.isInteger(clipIndex) || clipIndex < 0) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }
  if (hasActiveJobForProject(req.params.id)) {
    return res.status(409).json({ errorKey: 'reel.deleteWhileCreatingError' });
  }

  const schema = z.object({
    prompt: z.string().trim().min(3).max(MAX_VIDEO_PROMPT_CHARS).optional(),
    sfx_prompt: z.string().trim().max(400).optional(),
    regenerate_keyframe: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  try {
    const result = await regenerateSingleVideoClip({
      projectId: req.params.id,
      userId: user.id,
      clipIndex,
      promptOverride: parsed.data.prompt,
      sfxPromptOverride: parsed.data.sfx_prompt,
      regenerateKeyframe: parsed.data.regenerate_keyframe,
    });
    const renderedVideoUrl = result.renderedVideoRef
      ? await resolveSignedUrl(result.renderedVideoRef, 3600).catch(() => null)
      : null;
    const thumbnailUrl = result.thumbnailRef
      ? await resolveSignedUrl(result.thumbnailRef, 3600).catch(() => null)
      : null;
    const hydratedClips = await Promise.all(
      result.clips.map(async (c) => ({
        ...c,
        features_character: Boolean(c.features_character),
        used_last_frame_seed: Boolean(c.used_last_frame_seed),
        ...(user.role === 'admin' ? {} : { estimated_wholesale_usd: undefined }),
        source_image_url: c.source_image_ref
          ? await resolveSignedUrl(c.source_image_ref, 3600).catch(() => null)
          : null,
        video_url: c.storage_ref
          ? await resolveSignedUrl(c.storage_ref, 3600).catch(() => null)
          : null,
      })),
    );
    res.json({
      ok: result.ok,
      clip: hydratedClips.find((c) => c.clip_index === clipIndex) ?? result.clip,
      clips: hydratedClips,
      regeneratedClipIndexes: result.regeneratedClipIndexes,
      renderedVideoRef: result.renderedVideoRef,
      rendered_video_url: renderedVideoUrl,
      thumbnailRef: result.thumbnailRef,
      thumbnail_url: thumbnailUrl,
      creditsCharged: result.creditsCharged,
      balance: result.balance,
    });
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus === 402) {
      return res.status(402).json({
        errorKey: err.errorKey || 'wizard.insufficientTitle',
        upgradeReason: 'insufficient_credits',
        needed: err.needed,
        available: err.available,
      });
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({
        errorKey: err.errorKey || 'pipeline.errorGeneric',
        error: err.message,
      });
    }
    console.error('[videos:clips:regenerate]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.get('/api/videos/:id/scenes/:index/regenerate/quote', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const sceneIndex = Number(req.params.index);
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }
  try {
    const quote = quoteAnimatedVideoSceneRegen({
      projectId: req.params.id,
      userId: user.id,
      sceneIndex,
      sfxPromptOverride:
        typeof req.query.sfx_prompt === 'string' ? req.query.sfx_prompt : undefined,
    });
    res.json(quote);
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({ errorKey: err.errorKey || 'pipeline.errorGeneric' });
    }
    console.error('[videos:scenes:regenerate:quote]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.post('/api/videos/:id/scenes/:index/regenerate', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const sceneIndex = Number(req.params.index);
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }
  if (hasActiveJobForProject(req.params.id)) {
    return res.status(409).json({ errorKey: 'reel.deleteWhileCreatingError' });
  }

  const schema = z.object({
    prompt: z.string().trim().min(3).max(MAX_VIDEO_PROMPT_CHARS).optional(),
    sfx_prompt: z.string().trim().max(400).optional(),
    motion_preset: z.enum(MOTION_PRESETS).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  try {
    const result = await regenerateAnimatedVideoScene({
      projectId: req.params.id,
      userId: user.id,
      sceneIndex,
      promptOverride: parsed.data.prompt,
      sfxPromptOverride: parsed.data.sfx_prompt,
      motionPreset: parsed.data.motion_preset,
    });
    const renderedVideoUrl = result.renderedVideoRef
      ? await resolveSignedUrl(result.renderedVideoRef, 3600).catch(() => null)
      : null;
    const thumbnailUrl = result.thumbnailRef
      ? await resolveSignedUrl(result.thumbnailRef, 3600).catch(() => null)
      : null;
    const hydratedScenes: VideoSceneItem[] = await Promise.all(
      result.scenes.map(async (s) => ({
        id: s.id,
        project_id: s.project_id,
        scene_index: s.scene_index,
        source_type: s.source_type,
        prompt: s.prompt,
        narration_text: s.narration_text,
        sfx_prompt: s.sfx_prompt,
        features_character: Boolean(s.features_character),
        planned_seconds: s.planned_seconds,
        image_ref: s.image_ref,
        image_url: s.image_ref
          ? await resolveSignedUrl(s.image_ref, 3600).catch(() => null)
          : null,
        motion_preset: s.motion_preset as MotionPreset,
        transition_preset: s.transition_preset as TransitionPreset,
        voice_audio_ref: s.voice_audio_ref,
        voice_audio_url: s.voice_audio_ref
          ? await resolveSignedUrl(s.voice_audio_ref, 3600).catch(() => null)
          : null,
        voice_seconds: s.voice_seconds,
        voice_provider: s.voice_provider,
        voice_status: s.voice_status,
        sfx_url: s.sfx_url
          ? await resolveSignedUrl(s.sfx_url, 3600).catch(() => null)
          : null,
        sfx_duration_ms: s.sfx_duration_ms ?? 0,
        sfx_error: s.sfx_error ?? null,
        duration_mismatch: Boolean(s.duration_mismatch),
        credits_charged: s.credits_charged,
        credits_refunded: s.credits_refunded,
        image_credits: s.image_credits ?? 0,
        sfx_credits: s.sfx_credits ?? 0,
        sfx_refunded: s.sfx_refunded ?? 0,
        last_error: s.last_error,
        status: s.status,
        created_at: s.created_at,
        updated_at: s.updated_at,
      })),
    );
    res.json({
      ok: result.ok,
      scene: hydratedScenes.find((s) => s.scene_index === sceneIndex) ?? hydratedScenes[0],
      scenes: hydratedScenes,
      renderedVideoRef: result.renderedVideoRef,
      rendered_video_url: renderedVideoUrl,
      thumbnailRef: result.thumbnailRef,
      thumbnail_url: thumbnailUrl,
      creditsCharged: result.creditsCharged,
      balance: result.balance,
    });
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus === 402) {
      return res.status(402).json({
        errorKey: err.errorKey || 'wizard.insufficientTitle',
        upgradeReason: 'insufficient_credits',
        needed: err.needed,
        available: err.available,
      });
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({
        errorKey: err.errorKey || 'pipeline.errorGeneric',
        error: err.message,
      });
    }
    console.error('[videos:scenes:regenerate]', err);
    res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.post('/api/avatar-clips/:id/regenerate', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    lipsync_model: z.enum(LIPSYNC_MODEL_IDS).optional(),
    lipsync_prompt: z.string().max(400).optional(),
    aspect_ratio: z.enum(['9:16', '16:9']).optional(),
    captions_enabled: z.boolean().optional(),
    caption_preset: z.enum(CAPTION_PRESETS).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ errorKey: 'avatarStudio.validationError' });

  try {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as Record<string, any> | undefined;

  if (!project || project.project_kind !== 'talking_avatar') {
    return res.status(404).json({ errorKey: 'reel.loadError' });
  }
  if (hasActiveJobForProject(project.id, 'generate_reel')) {
    return res.status(409).json({ errorKey: 'pipeline.errorGeneric' });
  }

  const voice = getActiveVoiceById(String(project.voice_id));
  if (!voice) return res.status(400).json({ errorKey: 'wizard.submitErrorVoiceInactive' });

  const isCustomNarration = project.narration_source === 'custom';
  const maxClipSec = getLipSyncMaxClipSeconds();
  const estSec = Math.min(maxClipSec, Math.max(1, Number(project.length_tier || 5)));
  const nextModel = normalizeLipSyncModelId(
    parsed.data.lipsync_model ?? project.lipsync_model,
    getLipSyncDefaultModelId(),
  );
  const nextAspect = parsed.data.aspect_ratio ?? normalizeAspectRatio(project.aspect_ratio);
  const nextCaptions =
    parsed.data.captions_enabled !== undefined
      ? parsed.data.captions_enabled
      : Boolean(project.captions_enabled ?? 1);
  const nextCaptionPreset = parsed.data.caption_preset ?? project.caption_preset ?? 'bold_pop';
  const nextPrompt =
    parsed.data.lipsync_prompt !== undefined
      ? parsed.data.lipsync_prompt.trim()
      : String(project.lipsync_prompt ?? '');

  const quote = calculateAvatarClipQuote({
    durationSeconds: estSec,
    aspectRatio: nextAspect,
    voiceTier: voice.tier,
    userSuppliedVoice: isCustomNarration,
    lipsyncModel: nextModel,
    lipsyncMaxClipSeconds: maxClipSec,
    prices: getPriceMap(),
  });

  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();

  const txResult = db.transaction(() => {
    const reserved = reserveCredits(user.id, quote.total, project.id, jobId);
    if (!reserved.ok) {
      return { ok: false as const, available: reserved.available };
    }

    db.prepare(
      `UPDATE projects
       SET status = 'creating',
           lipsync_model = ?,
           lipsync_prompt = ?,
           aspect_ratio = ?,
           captions_enabled = ?,
           caption_preset = ?,
           credits_quoted = ?,
           rendered_video_ref = '',
           completed_unseen = 0,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextModel,
      nextPrompt,
      nextAspect,
      nextCaptions ? 1 : 0,
      nextCaptionPreset,
      quote.total,
      now,
      project.id,
    );

    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, meta_json, attempts, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'avatarStudio.stepValidate', 8, 8, 0, 4, ?, 1, ?, ?, ?)`,
    ).run(jobId, project.id, JSON.stringify({ credits_reserved: quote.total }), now, now, now);

    return { ok: true as const };
  })();

  if (!txResult.ok) {
    return res.status(402).json({
      errorKey: 'wizard.insufficientTitle',
      upgradeReason: 'insufficient_credits',
      needed: quote.total,
      available: txResult.available,
    });
  }

  setImmediate(() => {
    void runGenerateAvatarClipJob(project.id, jobId);
  });

  res.json({
    projectId: project.id,
    jobId,
    balance: getUserCreditBalance(user.id),
    quote,
  });
  } catch (err) {
    return handleRouteError(res, 'avatar-clips:regenerate', err);
  }
});

app.post('/api/projects/:id/mark-seen', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db
    .prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as { id: string } | undefined;
  if (!project) return res.status(404).json({ errorKey: 'reel.loadError' });

  markProjectSeenForUser(user.id, project.id);
  const { unreadCount, unseenProjectsCount } = listUserNotifications(user.id, 1);
  res.json({ ok: true, unreadCount, unseenProjectsCount });
});

// User-initiated stop generation (no credit refund; preserves finished assets)
app.post('/api/projects/:id/generation/stop', requireAuth, rateLimit(20), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({}).strict().optional();
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  try {
    const outcome = await requestStopGenerationJob(req.params.id, user.id);
    return res.json({
      ok: true,
      ...outcome,
    });
  } catch (err: any) {
    const httpStatus = Number(err?.httpStatus);
    if (httpStatus === 404) {
      return res.status(404).json({ errorKey: 'reel.loadError' });
    }
    if (httpStatus === 403) {
      return res.status(403).json({ errorKey: 'reel.actionError' });
    }
    console.error('[generation:stop]', err);
    return res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

// Resume a stopped generation from unfinished steps/scenes
app.post('/api/projects/:id/generation/resume', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z
    .object({
      confirm_extra_cost: z.boolean().optional(),
    })
    .default({});
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  try {
    const outcome = await resumeStoppedGenerationJob(
      req.params.id,
      user.id,
      parsed.data.confirm_extra_cost === true,
    );
    if (!outcome.ok) {
      return res.status(outcome.httpStatus).json(outcome);
    }
    return res.json(outcome);
  } catch (err) {
    console.error('[generation:resume]', err);
    return res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
  }
});

app.post('/api/projects/:id/retry', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const project = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, user.id) as
      | {
          id: string;
          credits_quoted: number;
          status: string;
        }
      | undefined;
    if (!project || project.status === 'creating' || hasActiveJobForProject(project.id)) {
      return res.status(409).json({ errorKey: 'reel.deleteWhileCreatingError' });
    }

    if (project.status === 'ready' && req.body?.confirm_overwrite !== true) {
      return res.status(409).json({
        errorKey: 'reel.retryConfirmOverwrite',
        requiresConfirm: true,
      });
    }

    const jobId = crypto.randomUUID();
    const reserved = reserveCredits(user.id, project.credits_quoted, project.id, jobId);
    if (!reserved.ok) {
      return res.status(402).json({
        errorKey: 'wizard.insufficientTitle',
        needed: project.credits_quoted,
        available: reserved.available,
      });
    }

    // Delete prior storage assets before retrying (best effort so transient storage blips do not strand reserved credits)
    await deleteStorageObjects(getProjectMediaRefs(project.id)).catch((err) => {
      console.warn('[projects:retry] prior storage cleanup warning:', err);
    });

    const existingSceneCount = (
      db.prepare('SELECT COUNT(*) as c FROM scenes WHERE project_id = ?').get(project.id) as { c: number }
    ).c;

    const now = new Date().toISOString();
    db.prepare("UPDATE projects SET status = 'creating', updated_at = ? WHERE id = ?").run(now, project.id);
    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, attempts, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, 0, ?, 1, ?, ?)`
    ).run(jobId, project.id, existingSceneCount, now, now);

    setImmediate(() => {
      void runGenerateReelJob(project.id, jobId);
    });
    res.json({ ok: true, jobId, balance: getUserCreditBalance(user.id) });
  } catch (err) {
    return handleRouteError(res, 'projects:retry', err);
  }
});

app.patch('/api/projects/:id', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db
    .prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as { id: string } | undefined;
  if (!project) return res.status(404).json({ errorKey: 'reel.projectNotFound' });

  const schema = z.object({
    title: z.string().min(1).max(100).optional(),
    music_track_id: z.string().nullable().optional(),
    caption_preset: z.enum(CAPTION_PRESETS).optional(),
    caption_font: z.string().max(80).nullable().optional(),
    captions_enabled: z.boolean().optional(),
    apply_caption_to_all_scenes: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.actionError' });

  if (parsed.data.caption_font !== undefined && parsed.data.caption_font !== null && !getCaptionFontOption(parsed.data.caption_font)) {
    return res.status(400).json({ errorKey: 'reel.invalidCaptionFont' });
  }

  const now = new Date().toISOString();
  const sets: string[] = ['updated_at = ?'];
  const vals: unknown[] = [now];

  if (parsed.data.title !== undefined) {
    sets.push('title = ?');
    vals.push(parsed.data.title.trim());
  }
  if ('music_track_id' in parsed.data) {
    // Explicit null clears music_track_id properly (no COALESCE bug)
    sets.push('music_track_id = ?');
    vals.push(parsed.data.music_track_id ?? null);
  }
  if (parsed.data.caption_preset !== undefined) {
    sets.push('caption_preset = ?');
    vals.push(parsed.data.caption_preset);
  }
  if (parsed.data.caption_font !== undefined) {
    sets.push('caption_font = ?');
    vals.push(
      parsed.data.caption_font === null
        ? null
        : normalizeCaptionFont(parsed.data.caption_font),
    );
  }
  if (parsed.data.captions_enabled !== undefined) {
    sets.push('captions_enabled = ?');
    vals.push(parsed.data.captions_enabled ? 1 : 0);
  }

  vals.push(req.params.id, user.id);
  db.transaction(() => {
    db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...vals);
    if (parsed.data.apply_caption_to_all_scenes) {
      db.prepare('UPDATE scenes SET caption_preset = NULL WHERE project_id = ?').run(req.params.id);
    }
  })();

  res.json({ ok: true, updated_at: now });
});

function normalizeSceneNarrationServer(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

const bulkSceneUpdateItemSchema = z.object({
  id: z.string().min(1),
  narration_text: z
    .string()
    .transform((s) => normalizeSceneNarrationServer(s))
    .pipe(z.string().min(1, 'reel.sceneNarrationRequired').max(500, 'reel.sceneNarrationTooLong'))
    .optional(),
  sfx_prompt: z
    .string()
    .transform((s) => s.replace(/[\r\n]+/g, ' ').trim())
    .pipe(z.string().max(400, 'reel.sceneSfxPromptTooLong'))
    .optional(),
  motion_preset: z.enum(MOTION_PRESETS, { message: 'reel.invalidPreset' }).optional(),
  transition_preset: z.enum(TRANSITION_PRESETS, { message: 'reel.invalidPreset' }).optional(),
});

app.patch('/api/projects/:id/scenes', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db
    .prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as { id: string } | undefined;
  if (!project) {
    return res.status(404).json({ errorKey: 'reel.projectNotFound' });
  }

  const outerSchema = z.object({
    scenes: z.array(z.unknown()).min(1).max(100),
  });
  const outerParsed = outerSchema.safeParse(req.body);
  if (!outerParsed.success) {
    return res.status(400).json({ errorKey: 'reel.scenesValidationError', failed: [] });
  }

  const failed: Array<{ id: string; errorKey: string }> = [];
  const seenIds = new Set<string>();
  const validItems: Array<z.infer<typeof bulkSceneUpdateItemSchema>> = [];

  for (const rawItem of outerParsed.data.scenes) {
    const rawId =
      rawItem && typeof rawItem === 'object' && 'id' in rawItem && typeof (rawItem as { id: unknown }).id === 'string'
        ? (rawItem as { id: string }).id
        : '';

    const itemParsed = bulkSceneUpdateItemSchema.safeParse(rawItem);
    if (!itemParsed.success) {
      const firstIssue = itemParsed.error.issues[0];
      const msgKey =
        firstIssue?.message && firstIssue.message.startsWith('reel.')
          ? firstIssue.message
          : firstIssue?.path.includes('motion_preset') || firstIssue?.path.includes('transition_preset')
            ? 'reel.invalidPreset'
            : 'reel.scenesValidationError';
      if (rawId) {
        failed.push({ id: rawId, errorKey: msgKey });
      } else {
        failed.push({ id: '', errorKey: 'reel.scenesValidationError' });
      }
      continue;
    }

    const item = itemParsed.data;
    if (seenIds.has(item.id)) {
      failed.push({ id: item.id, errorKey: 'reel.scenesDuplicateId' });
      continue;
    }
    seenIds.add(item.id);

    if (
      item.narration_text === undefined &&
      item.sfx_prompt === undefined &&
      item.motion_preset === undefined &&
      item.transition_preset === undefined
    ) {
      failed.push({ id: item.id, errorKey: 'reel.sceneNoChanges' });
      continue;
    }

    validItems.push(item);
  }

  if (failed.length > 0) {
    return res.status(400).json({
      errorKey: failed.length === 1 ? failed[0].errorKey : 'reel.scenesValidationError',
      failed,
    });
  }

  const existingRows = db
    .prepare(
      'SELECT id, narration_text, sfx_prompt, motion_preset, transition_preset, voice_outdated FROM scenes WHERE project_id = ?',
    )
    .all(req.params.id) as Array<{
    id: string;
    narration_text: string;
    sfx_prompt: string | null;
    motion_preset: MotionPreset;
    transition_preset: TransitionPreset;
    voice_outdated: number;
  }>;

  const existingMap = new Map(existingRows.map((r) => [r.id, r]));
  const missingFailed: Array<{ id: string; errorKey: string }> = [];
  for (const item of validItems) {
    if (!existingMap.has(item.id)) {
      missingFailed.push({ id: item.id, errorKey: 'reel.sceneNotFound' });
    }
  }
  if (missingFailed.length > 0) {
    return res.status(404).json({
      errorKey: 'reel.sceneNotFound',
      failed: missingFailed,
    });
  }

  const now = new Date().toISOString();
  const updateSceneStmt = db.prepare(
    `UPDATE scenes
     SET narration_text = ?, sfx_prompt = ?, motion_preset = ?, transition_preset = ?, voice_outdated = ?
     WHERE id = ? AND project_id = ?`,
  );
  const updateProjectStmt = db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?');

  const updatedScenes = db.transaction(() => {
    const results: Array<{
      id: string;
      narration_text: string;
      sfx_prompt: string;
      motion_preset: MotionPreset;
      transition_preset: TransitionPreset;
      voice_outdated: boolean;
    }> = [];

    for (const item of validItems) {
      const existing = existingMap.get(item.id)!;
      const nextNarration = item.narration_text ?? existing.narration_text;
      const nextSfxPrompt = item.sfx_prompt ?? (existing.sfx_prompt ?? '');
      const nextMotion = item.motion_preset ?? existing.motion_preset;
      const nextTransition = item.transition_preset ?? existing.transition_preset;
      const narrationChanged =
        item.narration_text !== undefined &&
        item.narration_text !== normalizeSceneNarrationServer(existing.narration_text);
      const nextVoiceOutdated = narrationChanged ? 1 : existing.voice_outdated;

      updateSceneStmt.run(
        nextNarration,
        nextSfxPrompt,
        nextMotion,
        nextTransition,
        nextVoiceOutdated,
        item.id,
        req.params.id,
      );

      results.push({
        id: item.id,
        narration_text: nextNarration,
        sfx_prompt: nextSfxPrompt,
        motion_preset: nextMotion,
        transition_preset: nextTransition,
        voice_outdated: Boolean(nextVoiceOutdated),
      });
    }

    updateProjectStmt.run(now, req.params.id);
    return results;
  })();

  res.json({ ok: true, scenes: updatedScenes, updated_at: now });
});

app.patch('/api/projects/:id/scenes/:sceneId', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, user.id);
  if (!project) return res.status(404).json({ errorKey: 'reel.projectNotFound' });

  const existingScene = db
    .prepare('SELECT narration_text, voice_outdated FROM scenes WHERE id = ? AND project_id = ?')
    .get(req.params.sceneId, req.params.id) as { narration_text: string; voice_outdated: number } | undefined;
  if (!existingScene) return res.status(404).json({ errorKey: 'reel.sceneNotFound' });

  const schema = z.object({
    narration_text: z
      .string()
      .transform((s) => normalizeSceneNarrationServer(s))
      .pipe(z.string().min(1).max(500))
      .optional(),
    sfx_prompt: z
      .string()
      .transform((s) => s.replace(/[\r\n]+/g, ' ').trim())
      .pipe(z.string().max(400))
      .optional(),
    motion_preset: z.enum(MOTION_PRESETS).optional(),
    transition_preset: z.enum(TRANSITION_PRESETS).optional(),
    noise_enabled: z.boolean().optional(),
    noise_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    noise_size: z.number().int().min(0).max(100).optional(),
    noise_intensity: z.number().int().min(0).max(100).optional(),
    noise_atmosphere: z.number().int().min(0).max(100).optional(),
    noise_opacity: z.number().int().min(0).max(100).optional(),
    shake_enabled: z.boolean().optional(),
    shake_intensity: z.number().int().min(0).max(100).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.invalidPreset' });

  const trimmedNarration = parsed.data.narration_text;
  const narrationChanged = Boolean(
    trimmedNarration && trimmedNarration !== normalizeSceneNarrationServer(existingScene.narration_text),
  );
  const nextVoiceOutdated = narrationChanged ? 1 : existingScene.voice_outdated;

  db.prepare(
    `UPDATE scenes SET
      narration_text = COALESCE(?, narration_text),
      sfx_prompt = COALESCE(?, sfx_prompt),
      motion_preset = COALESCE(?, motion_preset),
      transition_preset = COALESCE(?, transition_preset),
      noise_enabled = COALESCE(?, noise_enabled),
      noise_color = COALESCE(?, noise_color),
      noise_size = COALESCE(?, noise_size),
      noise_intensity = COALESCE(?, noise_intensity),
      noise_atmosphere = COALESCE(?, noise_atmosphere),
      noise_opacity = COALESCE(?, noise_opacity),
      shake_enabled = COALESCE(?, shake_enabled),
      shake_intensity = COALESCE(?, shake_intensity),
      voice_outdated = ?
     WHERE id = ? AND project_id = ?`
  ).run(
    trimmedNarration ?? null,
    parsed.data.sfx_prompt ?? null,
    parsed.data.motion_preset ?? null,
    parsed.data.transition_preset ?? null,
    parsed.data.noise_enabled === undefined ? null : parsed.data.noise_enabled ? 1 : 0,
    parsed.data.noise_color ? parsed.data.noise_color.toUpperCase() : null,
    parsed.data.noise_size ?? null,
    parsed.data.noise_intensity ?? null,
    parsed.data.noise_atmosphere ?? null,
    parsed.data.noise_opacity ?? null,
    parsed.data.shake_enabled === undefined ? null : parsed.data.shake_enabled ? 1 : 0,
    parsed.data.shake_intensity ?? null,
    nextVoiceOutdated,
    req.params.sceneId,
    req.params.id
  );
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), req.params.id);

  res.json({ ok: true, voice_outdated: Boolean(nextVoiceOutdated) });
});

app.patch('/api/projects/:id/scenes/:sceneId/caption', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db
    .prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as { id: string } | undefined;
  if (!project) return res.status(404).json({ errorKey: 'reel.projectNotFound' });

  const existingScene = db
    .prepare('SELECT id FROM scenes WHERE id = ? AND project_id = ?')
    .get(req.params.sceneId, req.params.id) as { id: string } | undefined;
  if (!existingScene) return res.status(404).json({ errorKey: 'reel.sceneNotFound' });

  const schema = z.object({
    caption_preset: z.enum(CAPTION_PRESETS).nullable(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.invalidCaptionPreset' });

  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare('UPDATE scenes SET caption_preset = ? WHERE id = ? AND project_id = ?').run(
      parsed.data.caption_preset,
      req.params.sceneId,
      req.params.id,
    );
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, req.params.id);
  })();

  res.json({
    ok: true,
    id: req.params.sceneId,
    caption_preset: parsed.data.caption_preset,
    updated_at: now,
  });
});

app.post('/api/projects/:id/scenes/apply-effects', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, user.id);
  if (!project) return res.status(404).json({ errorKey: 'reel.actionError' });

  const schema = z.object({
    noise_enabled: z.boolean().optional().default(true),
    noise_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().default('#000000'),
    noise_size: z.number().int().min(0).max(100).optional().default(20),
    noise_intensity: z.number().int().min(0).max(100),
    noise_atmosphere: z.number().int().min(0).max(100),
    noise_opacity: z.number().int().min(0).max(100),
    shake_enabled: z.boolean().optional().default(true),
    shake_intensity: z.number().int().min(0).max(100),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.actionError' });

  db.prepare(
    `UPDATE scenes SET
      noise_enabled = ?,
      noise_color = ?,
      noise_size = ?,
      noise_intensity = ?,
      noise_atmosphere = ?,
      noise_opacity = ?,
      shake_enabled = ?,
      shake_intensity = ?
     WHERE project_id = ?`
  ).run(
    parsed.data.noise_enabled ? 1 : 0,
    parsed.data.noise_color.toUpperCase(),
    parsed.data.noise_size,
    parsed.data.noise_intensity,
    parsed.data.noise_atmosphere,
    parsed.data.noise_opacity,
    parsed.data.shake_enabled ? 1 : 0,
    parsed.data.shake_intensity,
    req.params.id
  );
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), req.params.id);

  res.json({ ok: true });
});

app.post('/api/projects/:id/scenes/:sceneId/regenerate', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    narration_text: z.string().max(500).optional(),
    regenerate_visual: z.boolean().default(true),
    regenerate_voice: z.boolean().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.actionError' });

  try {
    const result = await regenerateSingleScene({
      projectId: req.params.id,
      sceneId: req.params.sceneId,
      userId: user.id,
      narrationText: parsed.data.narration_text,
      regenerateVisual: parsed.data.regenerate_visual,
      regenerateVoice: parsed.data.regenerate_voice,
    });

    if (!result.ok) {
      return res.status(result.needed ? 402 : 400).json(result);
    }
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), req.params.id);
    res.json({ ok: true, cost: result.cost, balance: getUserCreditBalance(user.id) });
  } catch (err) {
    return handleRouteError(res, 'projects:scenes:regenerate', err, 'reel.actionError');
  }
});

app.post('/api/projects/:id/scenes/:sceneId/sfx/regenerate', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    sfx_prompt: z.string().trim().max(400).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.actionError' });

  try {
    const result = await regenerateSceneSfx({
      projectId: req.params.id,
      sceneId: req.params.sceneId,
      userId: user.id,
      sfxPrompt: parsed.data.sfx_prompt,
    });

    if (!result.ok) {
      const statusCode = result.needed ? 402 : 400;
      return res.status(statusCode).json({
        ...result,
        balance: getUserCreditBalance(user.id),
      });
    }

    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), req.params.id);
    const signedSfxUrl = await resolveSignedUrl(result.sfx_url, 3600).catch(() => result.sfx_url);
    res.json({
      ok: true,
      cost: result.cost,
      sfx_prompt: result.sfx_prompt,
      sfx_duration_ms: result.sfx_duration_ms,
      sfx_url: signedSfxUrl,
      balance: getUserCreditBalance(user.id),
    });
  } catch (err) {
    return handleRouteError(res, 'projects:scenes:sfx:regenerate', err, 'reel.actionError');
  }
});

app.post('/api/projects/:id/scenes/:sceneId/lipsync/regenerate', requireAuth, rateLimit(8), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    lipsync_model: z.enum(LIPSYNC_MODEL_IDS).optional(),
    consent_confirmed: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.actionError' });

  try {
    const result = await regenerateSceneLipSync({
      projectId: req.params.id,
      sceneId: req.params.sceneId,
      userId: user.id,
      lipsyncModel: parsed.data.lipsync_model,
      consentConfirmed: parsed.data.consent_confirmed,
    });

    if (!result.ok) {
      const statusCode = result.needed ? 402 : 400;
      return res.status(statusCode).json({
        ...result,
        balance: getUserCreditBalance(user.id),
      });
    }

    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), req.params.id);
    res.json({
      ok: true,
      cost: result.cost,
      duration_s: result.durationSec,
      model_id: result.modelId,
      balance: getUserCreditBalance(user.id),
    });
  } catch (err) {
    return handleRouteError(res, 'projects:scenes:lipsync:regenerate', err, 'reel.actionError');
  }
});

async function hydrateJobRow(
  rawJob: Record<string, unknown>,
  fallbackResultRef?: string | null,
) {
  const { meta_json: _metaJson, ...safeJob } = rawJob;
  const resolvedRef =
    typeof rawJob.result_ref === 'string' && rawJob.result_ref.trim().length > 0
      ? rawJob.result_ref
      : typeof fallbackResultRef === 'string' && fallbackResultRef.trim().length > 0
        ? fallbackResultRef
        : null;
  let downloadUrl: string | null = null;
  if (rawJob.status === 'completed' && resolvedRef) {
    try {
      downloadUrl = await resolveSignedUrl(resolvedRef, 600);
    } catch {
      downloadUrl = null;
    }
  }
  return {
    ...safeJob,
    type: (rawJob.type as string) || (rawJob.kind as string) || 'generate_reel',
    progress: Number(rawJob.progress ?? rawJob.progress_pct ?? 0),
    error: (rawJob.error as string | null) ?? (rawJob.error_key as string | null) ?? null,
    completed_units: Number(rawJob.completed_units ?? 0),
    total_units: Number(rawJob.total_units ?? 0),
    eta_seconds: rawJob.eta_seconds !== null && rawJob.eta_seconds !== undefined ? Number(rawJob.eta_seconds) : null,
    download_url: downloadUrl,
  };
}

function serializeJobSnapshotPayload(
  rawJob: Record<string, unknown>,
  projectStatus?: string,
  counts?: { completedScenes: number; totalScenes: number },
): JobProgressPayload {
  const jobType =
    rawJob.type === 'render_video' || rawJob.kind === 'render_video'
      ? 'render_video'
      : 'generate_reel';
  return {
    jobId: String(rawJob.id),
    projectId: String(rawJob.project_id),
    type: jobType,
    status: (rawJob.status as JobProgressPayload['status']) || 'queued',
    step: String(rawJob.current_step || 'validate'),
    messageKey: String(rawJob.message_key || 'pipeline.step_validate'),
    progress: Number(rawJob.progress ?? rawJob.progress_pct ?? 0),
    errorKey: (rawJob.error_key as string | null) ?? (rawJob.error as string | null) ?? null,
    completedUnits: Number(rawJob.completed_units ?? 0),
    totalUnits: Number(rawJob.total_units ?? 0),
    finishedScenes: counts?.completedScenes,
    totalScenes: counts?.totalScenes,
    etaSeconds:
      rawJob.eta_seconds !== null && rawJob.eta_seconds !== undefined
        ? Number(rawJob.eta_seconds)
        : null,
    resultRef: (rawJob.result_ref as string | null) ?? null,
    projectStatus,
    updatedAt: String(rawJob.updated_at || new Date().toISOString()),
  };
}

function setupSseStream(res: Response) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const keepAlive = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, 15_000);

  return { sendEvent, keepAlive };
}

// SSE stream for all background generation & render events on a project
app.get('/api/projects/:id/events', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db
    .prepare('SELECT id, status FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as { id: string; status: string } | undefined;

  if (!project) return res.status(404).json({ errorKey: 'reel.loadError' });

  const { sendEvent, keepAlive } = setupSseStream(res);
  const sceneCounts = getProjectSceneCounts(project.id);

  const genJob = db
    .prepare(
      "SELECT * FROM jobs WHERE project_id = ? AND (type = 'generate_reel' OR kind = 'generate_reel') ORDER BY created_at DESC LIMIT 1"
    )
    .get(project.id) as Record<string, unknown> | undefined;
  if (genJob) {
    const snap = serializeJobSnapshotPayload(genJob, project.status, {
      completedScenes: sceneCounts.completedScenes,
      totalScenes: sceneCounts.totalScenes,
    });
    sendEvent('job', snap);
    if (snap.status === 'stopped') {
      sendEvent('job_stopped', snap);
    }
  }

  const renderJob = db
    .prepare(
      "SELECT * FROM jobs WHERE project_id = ? AND (type = 'render_video' OR kind = 'render_video') ORDER BY created_at DESC LIMIT 1"
    )
    .get(project.id) as Record<string, unknown> | undefined;
  if (renderJob) {
    sendEvent('job', serializeJobSnapshotPayload(renderJob, project.status));
  }

  const unsubscribe = subscribeProjectJobEvents(project.id, (payload) => {
    sendEvent('job', payload);
  });
  const unsubscribeStopped = subscribeProjectStoppedEvents(project.id, (payload) => {
    sendEvent('job_stopped', payload);
  });

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
    unsubscribeStopped();
    if (!res.writableEnded) res.end();
  });
});

// User-level notifications, Web Push subscription & live completion SSE
app.get('/api/notifications', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const data = listUserNotifications(user.id, 25);
    res.json({
      ...data,
      vapidPublicKey: getVapidPublicKey(),
    });
  } catch (err) {
    console.error('[notifications:list]', err);
    res.status(500).json({ errorKey: 'errors.serverUnavailable' });
  }
});

app.post('/api/notifications/mark-read', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    notification_ids: z.array(z.string().min(1).max(80)).max(50).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  markAllNotificationsReadForUser(user.id, parsed.data.notification_ids);
  const data = listUserNotifications(user.id, 1);
  res.json({
    ok: true,
    unreadCount: data.unreadCount,
    unseenProjectsCount: data.unseenProjectsCount,
  });
});

app.get('/api/notifications/events', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const { sendEvent, keepAlive } = setupSseStream(res);

  const summary = listUserNotifications(user.id, 1);
  sendEvent('notification', {
    kind: 'unread_changed',
    projectId: '',
    unreadCount: summary.unreadCount,
    createdAt: new Date().toISOString(),
  });

  const unsubscribe = subscribeUserEvents(user.id, (payload) => {
    sendEvent('notification', payload);
  });

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
    if (!res.writableEnded) res.end();
  });
});

app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    endpoint: z.string().min(10).max(2048),
    keys: z.object({
      p256dh: z.string().min(10).max(512),
      auth: z.string().min(6).max(256),
    }),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || !isValidPushEndpoint(parsed.data.endpoint)) {
    return res.status(400).json({ errorKey: 'notifications.pushInvalidSubscription' });
  }

  const now = new Date().toISOString();
  const ua = String(req.headers['user-agent'] || '').slice(0, 240);
  db.prepare(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       user_id = excluded.user_id,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       user_agent = excluded.user_agent,
       updated_at = excluded.updated_at`,
  ).run(
    crypto.randomUUID(),
    user.id,
    parsed.data.endpoint,
    parsed.data.keys.p256dh,
    parsed.data.keys.auth,
    ua,
    now,
    now,
  );

  res.json({ ok: true });
});

app.delete('/api/push/subscribe', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
  if (endpoint) {
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(
      user.id,
      endpoint,
    );
  } else {
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(user.id);
  }
  res.json({ ok: true });
});

// Start a server-side MP4 render job (idempotent if one is already active)
app.post('/api/projects/:id/render', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  try {
    const project = db
      .prepare('SELECT id, user_id, status, length_tier FROM projects WHERE id = ? AND user_id = ?')
      .get(req.params.id, user.id) as
      | { id: string; user_id: string; status: string; length_tier: number }
      | undefined;

    if (!project) return res.status(404).json({ errorKey: 'reel.loadError' });
    if (project.status !== 'ready') {
      return res.status(409).json({ errorKey: 'reel.loadError' });
    }

    if (hasActiveJobForProject(project.id, 'render_video')) {
      const activeJob = db
        .prepare(
          "SELECT * FROM jobs WHERE project_id = ? AND (type = 'render_video' OR kind = 'render_video') AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1"
        )
        .get(project.id) as Record<string, unknown> | undefined;
      return res.json({
        alreadyActive: true,
        jobId: activeJob ? String(activeJob.id) : null,
        job: activeJob ? await hydrateJobRow(activeJob) : null,
        cost: 0,
        balance: getUserCreditBalance(user.id),
      });
    }

    const sceneCount = (
      db.prepare('SELECT COUNT(*) as c FROM scenes WHERE project_id = ?').get(project.id) as { c: number }
    ).c;
    if (sceneCount === 0) {
      return res.status(400).json({ errorKey: 'reel.loadError' });
    }

    const cost = getRenderCreditCost(Number(project.length_tier || 60), getPriceMap());
    const jobId = crypto.randomUUID();
    if (cost > 0) {
      const reserved = reserveCredits(user.id, cost, project.id, jobId);
      if (!reserved.ok) {
        return res.status(402).json({
          errorKey: 'wizard.insufficientTitle',
          upgradeReason: 'render_video',
          needed: cost,
          available: reserved.available,
        });
      }
    }

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, eta_seconds, meta_json, attempts, created_at, updated_at)
       VALUES (?, ?, 'render_video', 'render_video', 'queued', 'render_prep', 'reel.renderStepSegments', 2, 2, 0, ?, NULL, ?, 1, ?, ?)`
    ).run(jobId, project.id, sceneCount, JSON.stringify({ credits_reserved: cost }), now, now);

    setImmediate(() => {
      void runRenderVideoJob(project.id, jobId);
    });

    const createdRow = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
    res.json({
      alreadyActive: false,
      jobId,
      job: await hydrateJobRow(createdRow),
      cost,
      balance: getUserCreditBalance(user.id),
    });
  } catch (err) {
    return handleRouteError(res, 'projects:render', err, 'reel.actionError');
  }
});

// Quote and add AI voiceover to an existing "no voice" reel from Reel Studio
app.post('/api/projects/:id/add-voice/quote', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    voice_id: z.string().nullable().optional(),
    voice_provider: z.enum(['gemini', 'eleven_v3']).optional().default('gemini'),
    premium_voice_id: z.string().nullable().optional(),
    render_after: z.boolean().optional().default(true),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.actionError' });

  const result = quoteAddVoiceForProject({
    projectId: req.params.id,
    userId: user.id,
    voiceId: parsed.data.voice_id,
    voiceProvider: parsed.data.voice_provider,
    premiumVoiceId: parsed.data.premium_voice_id,
    renderAfter: parsed.data.render_after,
  });

  if (!result.ok) {
    return res.status(result.httpStatus).json({
      errorKey: result.errorKey,
      upgradeReason: result.upgradeReason,
    });
  }

  const bal = getUserCreditBalance(user.id);
  res.json({
    ...result,
    availableCredits: bal.total,
    canAfford: bal.total >= result.totalCredits,
    shortfall: Math.max(0, result.totalCredits - bal.total),
  });
});

app.post('/api/projects/:id/add-voice', requireAuth, rateLimit(10), async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    voice_id: z.string().nullable().optional(),
    voice_provider: z.enum(['gemini', 'eleven_v3']).optional().default('gemini'),
    premium_voice_id: z.string().nullable().optional(),
    voice_speed: z.number().min(0.85).max(1.15).optional().default(1.0),
    enable_captions: z.boolean().optional(),
    render_after: z.boolean().optional().default(true),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ errorKey: 'reel.actionError' });

  try {
    const result = await addVoiceToProject({
      projectId: req.params.id,
      userId: user.id,
      voiceId: parsed.data.voice_id,
      voiceProvider: parsed.data.voice_provider,
      premiumVoiceId: parsed.data.premium_voice_id,
      voiceSpeed: parsed.data.voice_speed,
      enableCaptions: parsed.data.enable_captions,
      renderAfter: parsed.data.render_after,
    });

    if (!result.ok) {
      return res.status(result.httpStatus).json({
        ...result,
        balance: getUserCreditBalance(user.id),
      });
    }

    let renderJob: unknown = null;
    if (result.renderJobId) {
      const rRow = db.prepare('SELECT * FROM jobs WHERE id = ?').get(result.renderJobId) as Record<string, unknown> | undefined;
      if (rRow) {
        renderJob = await hydrateJobRow(rRow);
      }
    }

    res.json({
      ...result,
      job: renderJob,
    });
  } catch (err) {
    return handleRouteError(res, 'projects:add-voice', err, 'reel.actionError');
  }
});

app.get('/api/render-jobs/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const row = db
    .prepare(
      `SELECT j.*, p.rendered_video_ref
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       WHERE j.id = ? AND p.user_id = ? AND (j.type = 'render_video' OR j.kind = 'render_video')`
    )
    .get(req.params.id, user.id) as (Record<string, unknown> & { rendered_video_ref?: string }) | undefined;

  if (!row) return res.status(404).json({ errorKey: 'reel.loadError' });
  const { rendered_video_ref, ...jobRow } = row;
  res.json({ job: await hydrateJobRow(jobRow, rendered_video_ref) });
});

app.get('/api/render-jobs/:id/events', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const row = db
    .prepare(
      `SELECT j.*, p.status as project_status
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       WHERE j.id = ? AND p.user_id = ? AND (j.type = 'render_video' OR j.kind = 'render_video')`
    )
    .get(req.params.id, user.id) as (Record<string, unknown> & { project_status?: string }) | undefined;

  if (!row) return res.status(404).json({ errorKey: 'reel.loadError' });
  const { project_status, ...jobRow } = row;
  const { sendEvent, keepAlive } = setupSseStream(res);
  sendEvent('job', serializeJobSnapshotPayload(jobRow, project_status));

  const unsubscribe = subscribeJobEvents(String(row.id), (payload) => {
    sendEvent('job', payload);
  });

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
    if (!res.writableEnded) res.end();
  });
});

async function buildSignedRenderDownload(ref: string, title: string) {
  const downloadUrl = await resolveSignedUrl(ref, 600);
  const safeSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'reely';
  return {
    downloadUrl,
    filename: `${safeSlug}.mp4`,
    expiresInSeconds: 600,
  };
}

app.get('/api/projects/:id/render/download', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db
    .prepare('SELECT id, title, rendered_video_ref FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as { id: string; title: string; rendered_video_ref?: string | null } | undefined;

  if (!project) return res.status(404).json({ errorKey: 'reel.loadError' });
  let ref = project.rendered_video_ref?.trim() || '';
  if (!ref) {
    const completedRender = db
      .prepare(
        "SELECT result_ref FROM jobs WHERE project_id = ? AND (type = 'render_video' OR kind = 'render_video') AND status = 'completed' AND result_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1"
      )
      .get(project.id) as { result_ref?: string } | undefined;
    ref = completedRender?.result_ref?.trim() || '';
  }
  if (!ref) return res.status(404).json({ errorKey: 'reel.loadError' });

  try {
    res.json(await buildSignedRenderDownload(ref, project.title));
  } catch (err) {
    console.error('[render:download]', err);
    res.status(500).json({ errorKey: 'reel.actionError' });
  }
});

app.get('/api/render-jobs/:id/download', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const row = db
    .prepare(
      `SELECT j.result_ref, p.title, p.rendered_video_ref
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       WHERE j.id = ? AND p.user_id = ? AND (j.type = 'render_video' OR j.kind = 'render_video')`
    )
    .get(req.params.id, user.id) as
    | { result_ref?: string | null; title: string; rendered_video_ref?: string | null }
    | undefined;

  if (!row) return res.status(404).json({ errorKey: 'reel.loadError' });
  const ref = row.result_ref?.trim() || row.rendered_video_ref?.trim() || '';
  if (!ref) return res.status(404).json({ errorKey: 'reel.loadError' });

  try {
    res.json(await buildSignedRenderDownload(ref, row.title));
  } catch (err) {
    console.error('[render-job:download]', err);
    res.status(500).json({ errorKey: 'reel.actionError' });
  }
});

app.delete('/api/projects/:id', requireAuth, async (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const project = db
    .prepare('SELECT id, status FROM projects WHERE id = ? AND user_id = ?')
    .get(req.params.id, user.id) as { id: string; status: string } | undefined;

  if (!project) return res.status(404).json({ errorKey: 'reel.loadError' });
  if (project.status === 'creating' || hasActiveJobForProject(project.id)) {
    return res.status(409).json({ errorKey: 'reel.deleteWhileCreatingError' });
  }

  const refs = getProjectMediaRefs(project.id);
  await deleteStorageObjects(refs);
  db.prepare('DELETE FROM projects WHERE id = ? AND user_id = ?').run(project.id, user.id);
  res.json({ ok: true });
});

app.post('/api/projects/:id/report', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    reason: z.string().min(2).max(120),
    details: z.string().max(1000).default(''),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });

  db.prepare(
    'INSERT INTO reports (id, user_id, project_id, reason, details, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(crypto.randomUUID(), user.id, req.params.id, parsed.data.reason, parsed.data.details, 'open', new Date().toISOString());
  res.json({ ok: true });
});

// Billing & Payments
app.get('/api/billing/summary', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const balance = getUserCreditBalance(user.id);
  const plans = db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort ASC').all();
  const ledger = db
    .prepare('SELECT * FROM credit_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 40')
    .all(user.id);
  const payments = db
    .prepare(
      `SELECT pay.*, pl.name as plan_name, pl.credits as plan_credits
       FROM payments pay
       LEFT JOIN plans pl ON pl.id = pay.plan_id
       WHERE pay.user_id = ?
       ORDER BY pay.created_at DESC LIMIT 30`
    )
    .all(user.id);
  const priceTable = db
    .prepare('SELECT key, label, credits_value, unit, notes FROM price_table WHERE active = 1 ORDER BY key ASC')
    .all();
  res.json({ balance, plans, ledger, payments, priceTable });
});

app.post('/api/billing/checkout', requireAuth, rateLimit(15), (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    plan_id: z.string(),
    method: z.enum(['mtn_momo', 'orange_money']),
    phone_number: z.string().min(6).max(20),
    idempotency_key: z.string().min(8).max(80),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  try {
    const provider = getPaymentProvider();
    const session = provider.createCheckout({
      userId: user.id,
      planId: parsed.data.plan_id,
      method: parsed.data.method,
      phoneNumber: parsed.data.phone_number,
      idempotencyKey: parsed.data.idempotency_key,
    });
    res.json({
      ...session,
      isMockMode: !isProd && (process.env.PAYMENT_PROVIDER ?? 'mock') === 'mock',
    });
  } catch {
    res.status(400).json({ errorKey: 'auth.errorGeneric' });
  }
});

app.get('/api/billing/payments/:id', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const pay = db
    .prepare(
      `SELECT pay.*, pl.name as plan_name, pl.credits as plan_credits
       FROM payments pay
       LEFT JOIN plans pl ON pl.id = pay.plan_id
       WHERE pay.id = ? AND pay.user_id = ?`
    )
    .get(req.params.id, user.id) as Record<string, unknown> | undefined;
  if (!pay) return res.status(404).json({ errorKey: 'billing.loadError' });
  res.json({
    payment: pay,
    balance: getUserCreditBalance(user.id),
  });
});

app.post('/api/billing/payments/:id/confirm-mock', requireAuth, (req, res) => {
  if (isProd || (process.env.PAYMENT_PROVIDER ?? 'mock') !== 'mock') {
    return res.status(404).end();
  }
  const user = (req as Request & { user: AuthedUser }).user;
  const pay = db.prepare('SELECT * FROM payments WHERE id = ? AND user_id = ?').get(req.params.id, user.id) as {
    id: string;
    total_xaf: number;
  } | undefined;
  if (!pay) return res.status(404).end();

  const outcome = req.body?.outcome === 'failed' ? 'failed' : 'paid';
  const result = processPaymentWebhook({
    paymentId: pay.id,
    status: outcome,
    paidTotalXaf: outcome === 'paid' ? pay.total_xaf : undefined,
    rawPayload: { simulated: true, outcome },
  });
  res.json({ ...result, balance: getUserCreditBalance(user.id) });
});

app.post('/api/webhooks/payment', (req, res) => {
  const provider = getPaymentProvider();
  const sig = req.headers['x-webhook-signature'] as string | undefined;
  if (!provider.verifyWebhook(sig, JSON.stringify(req.body))) {
    return res.status(401).json({ ok: false });
  }
  const schema = z.object({
    provider_ref: z.string(),
    status: z.enum(['paid', 'failed', 'expired']),
    total_xaf: z.number().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false });

  const result = processPaymentWebhook({
    providerRef: parsed.data.provider_ref,
    status: parsed.data.status,
    paidTotalXaf: parsed.data.total_xaf,
    rawPayload: req.body,
  });
  res.json(result);
});

// Admin claim / unlock & console endpoints
app.get('/api/admin/status', requireAuth, (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const envPasscode = process.env.ADMIN_PASSCODE?.trim();
  const stored = db.prepare("SELECT value FROM app_settings WHERE key = 'admin_passcode_hash'").get() as { value: string } | undefined;
  const isClaimed = Boolean(envPasscode || (stored?.value && stored.value.length > 0));
  res.json({
    isAdmin: user.role === 'admin',
    isClaimed,
  });
});

app.post('/api/admin/claim', requireAuth, rateLimit(10), (req, res) => {
  const user = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({ passcode: z.string().min(4).max(64) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  const envPasscode = process.env.ADMIN_PASSCODE?.trim();
  const stored = db.prepare("SELECT value FROM app_settings WHERE key = 'admin_passcode_hash'").get() as { value: string } | undefined;

  if (envPasscode) {
    const a = Buffer.from(parsed.data.passcode);
    const b = Buffer.from(envPasscode);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({ errorKey: 'auth.errorInvalidCredentials' });
    }
  } else if (stored?.value && stored.value.length > 0) {
    if (!verifyPassword(parsed.data.passcode, stored.value)) {
      return res.status(403).json({ errorKey: 'auth.errorInvalidCredentials' });
    }
  } else {
    // First-run atomic bootstrap: claim admin passcode
    const hashed = hashPassword(parsed.data.passcode);
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('admin_passcode_hash', ?)").run(hashed);
  }

  db.prepare("UPDATE users SET role = 'admin', updated_at = ? WHERE id = ?").run(new Date().toISOString(), user.id);
  writeAudit(user.id, 'admin_unlock', 'user', user.id, 'Unlocked admin console');
  res.json({ ok: true, user: getAuthedUser(req) });
});

app.get('/api/admin/overview', requireAdmin, async (_req, res) => {
  try {
    const totalRevenue = (db.prepare("SELECT COALESCE(SUM(amount_base_xaf), 0) as s FROM payments WHERE status = 'paid'").get() as { s: number }).s;
    const totalFees = (db.prepare("SELECT COALESCE(SUM(fee_xaf), 0) as s FROM payments WHERE status = 'paid'").get() as { s: number }).s;
    const userCount = (db.prepare('SELECT COUNT(*) as c FROM users WHERE suspended = 0').get() as { c: number }).c;
    const reelCount = (db.prepare("SELECT COUNT(*) as c FROM projects WHERE status = 'ready'").get() as { c: number }).c;
    const totalJobs = (db.prepare('SELECT COUNT(*) as c FROM jobs').get() as { c: number }).c;
    const failedJobs = (db.prepare("SELECT COUNT(*) as c FROM jobs WHERE status = 'failed'").get() as { c: number }).c;
    const providerCostUsd = (db.prepare('SELECT COALESCE(SUM(cost_usd), 0) as s FROM generation_costs').get() as { s: number }).s;

    const users = db.prepare('SELECT id, email, display_name, role, phone, phone_verified, suspended, created_at FROM users ORDER BY created_at DESC').all().map((u) => {
      const row = u as Record<string, unknown>;
      return {
        ...row,
        balance: getUserCreditBalance(String(row.id)),
      };
    });

    const payments = db
      .prepare(
        `SELECT pay.*, u.email as user_email, pl.name as plan_name
         FROM payments pay
         LEFT JOIN users u ON u.id = pay.user_id
         LEFT JOIN plans pl ON pl.id = pay.plan_id
         ORDER BY pay.created_at DESC LIMIT 50`
      )
      .all();

    const priceTable = db.prepare('SELECT * FROM price_table ORDER BY key ASC').all();
    const plans = db.prepare('SELECT * FROM plans ORDER BY sort ASC').all();
    const rawStyles = db.prepare('SELECT * FROM styles').all();
    const styles = await hydrateStyleRows(rawStyles, { includeAdminPending: true });
    const rawNiches = db.prepare('SELECT * FROM niches ORDER BY sort ASC').all();
    const niches = await hydrateNicheRows(rawNiches, { includeAdminPending: true });
    const voices = db.prepare('SELECT * FROM voices').all();
    const music = await listAllMusicTracksAdmin().catch((musicErr) => {
      console.warn('[admin:overview] listAllMusicTracksAdmin failed:', musicErr);
      return [];
    });
    const clientErrors = await listRecentClientErrors(30);
    const jobs = db
      .prepare(
        `SELECT j.*, p.title as project_title, u.email as user_email
         FROM jobs j
         JOIN projects p ON p.id = j.project_id
         JOIN users u ON u.id = p.user_id
         ORDER BY j.created_at DESC LIMIT 50`
      )
      .all();
    const reports = db
      .prepare(
        `SELECT r.*, p.title as project_title, u.email as user_email
         FROM reports r
         LEFT JOIN projects p ON p.id = r.project_id
         LEFT JOIN users u ON u.id = r.user_id
         ORDER BY r.created_at DESC`
      )
      .all();
    const settings = db.prepare("SELECT key, value FROM app_settings WHERE key != 'admin_passcode_hash'").all();
    const auditLog = db
      .prepare(
        `SELECT a.*, u.email as actor_email
         FROM audit_log a
         LEFT JOIN users u ON u.id = a.actor_user_id
         ORDER BY a.created_at DESC LIMIT 100`
      )
      .all();

    const lipsyncProviderCostUsd = (
      db
        .prepare("SELECT COALESCE(SUM(cost_usd), 0) as s FROM generation_costs WHERE operation IN ('lipsync_clip', 'regen_lipsync_clip')")
        .get() as { s: number }
    ).s;
    const unitCosts = getAdminUnitCostSettings();

    res.json({
      metrics: {
        totalRevenue,
        totalFees,
        userCount,
        reelCount,
        failRate: totalJobs > 0 ? Math.round((failedJobs / totalJobs) * 100) : 0,
        providerCostUsd: Number(providerCostUsd.toFixed(4)),
        lipsyncProviderCostUsd: Number(lipsyncProviderCostUsd.toFixed(4)),
      },
      users,
      payments,
      priceTable,
      plans,
      styles,
      niches,
      coverJob: getStyleCoverJobStatus(),
      voices,
      music,
      jobs,
      reports,
      clientErrors,
      settings,
      auditLog,
      customNicheSuggestions: listCustomNicheSuggestions(),
      lipsync: getLipSyncCatalogConfig({
        includeWholesale: true,
        unitCosts: unitCosts as unknown as Record<string, number>,
      }),
      videoCostSummary: getVideoCostLedgerSummary(),
      recentVideoLedger: listVideoCostLedger({ limit: 30 }),
    });
  } catch (err) {
    console.error('[admin:overview]', err);
    res.status(500).json({ errorKey: 'admin.loadFailed' });
  }
});

app.post('/api/admin/lipsync/test', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  try {
    const provider = getLipSyncProvider();
    const result = await provider.testConnection();
    writeAudit(
      actor.id,
      'test_lipsync_connection',
      'lipsync',
      provider.id,
      result.ok ? `Connected (${result.latencyMs}ms)` : result.message,
    );
    res.json({
      provider: provider.id,
      configured: provider.isConfigured(),
      ...result,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      provider: 'unknown',
      configured: false,
      latencyMs: 0,
      message: err instanceof Error ? err.message : 'Lip sync diagnostic failed.',
    });
  }
});

// Admin-only: diagnose Gemini TTS key, synthesis, and Supabase voice-previews storage roundtrip
app.post('/api/admin/voices/diagnose', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const steps: Array<{
    id: 'key_present' | 'tts_call' | 'storage_roundtrip';
    pass: boolean;
    code?: string;
    message: string;
  }> = [];

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const keyOk = Boolean(apiKey) && apiKey !== 'MY_GEMINI_API_KEY';
  steps.push({
    id: 'key_present',
    pass: keyOk,
    code: keyOk ? undefined : 'AI_NOT_CONFIGURED',
    message: keyOk
      ? 'GEMINI_API_KEY is configured in server environment.'
      : 'GEMINI_API_KEY is missing or set to a placeholder.',
  });

  let synthBuffer: Buffer | null = null;
  if (!keyOk) {
    steps.push({
      id: 'tts_call',
      pass: false,
      code: 'AI_NOT_CONFIGURED',
      message: 'Skipped TTS test because GEMINI_API_KEY is not configured.',
    });
  } else {
    try {
      const result = await synthesizeSceneVoiceWav({
        text: 'Voice check.',
        prebuiltVoiceName: 'Kore',
        narratorStyle: 'Clear and natural',
        languageCode: 'en',
        voiceSpeed: 1.0,
        maxRetries: 0,
      });
      const hasRiffHeader =
        result.wavBuffer.length > 44 &&
        result.wavBuffer.toString('ascii', 0, 4) === 'RIFF' &&
        result.wavBuffer.toString('ascii', 8, 12) === 'WAVE';
      if (!hasRiffHeader) {
        steps.push({
          id: 'tts_call',
          pass: false,
          code: 'TTS_NO_AUDIO',
          message: 'TTS returned invalid or empty WAV data.',
        });
      } else {
        synthBuffer = result.wavBuffer;
        steps.push({
          id: 'tts_call',
          pass: true,
          message: `TTS synthesized ${result.wavBuffer.length} bytes of WAV audio (${result.durationMs}ms).`,
        });
      }
    } catch (err) {
      const classified = classifyGeminiError(err, 'tts');
      const safeMsg = sanitizeVoiceLogError(classified.message);
      console.error(`[voice-preview:diagnose:tts] failed (${classified.code}):`, safeMsg);
      steps.push({
        id: 'tts_call',
        pass: false,
        code: classified.code,
        message: safeMsg,
      });
    }
  }

  const probePath = `_diagnose/${crypto.randomUUID()}.wav`;
  const probePayload = synthBuffer ?? Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00', 'binary');
  try {
    await uploadBufferToStorage({
      bucket: BUCKETS.VOICE_PREVIEWS,
      storagePath: probePath,
      buffer: probePayload,
      contentType: 'audio/wav',
      upsert: true,
    });
    const downloaded = await downloadBufferFromStorage(BUCKETS.VOICE_PREVIEWS, probePath);
    if (!downloaded || downloaded.length !== probePayload.length) {
      steps.push({
        id: 'storage_roundtrip',
        pass: false,
        code: 'STORAGE_FAILED',
        message: 'Uploaded diagnostic audio could not be downloaded back from voice-previews.',
      });
    } else {
      steps.push({
        id: 'storage_roundtrip',
        pass: true,
        message: `Uploaded and verified ${downloaded.length} bytes in voice-previews bucket.`,
      });
    }
  } catch (err) {
    const safeMsg = sanitizeVoiceLogError(err);
    console.error('[voice-preview:diagnose:storage] failed:', safeMsg);
    steps.push({
      id: 'storage_roundtrip',
      pass: false,
      code: 'STORAGE_FAILED',
      message: safeMsg,
    });
  } finally {
    await deleteStorageObjects([`storage://${BUCKETS.VOICE_PREVIEWS}/${probePath}`]).catch(() => {});
  }

  const ok = steps.every((s) => s.pass);
  writeAudit(actor.id, 'diagnose_voice_previews', 'voices', 'diagnostics', ok ? 'Passed' : 'Failed', {
    steps: steps.map((s) => ({ id: s.id, pass: s.pass, code: s.code ?? null })),
  });
  res.json({ ok, steps });
});

// Admin-only: pre-generate all missing voice previews into Supabase Storage
app.post('/api/admin/voices/pregenerate', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const bodySchema = z
    .object({
      voice_id: z.string().min(1).optional(),
    })
    .optional();
  const parsedBody = bodySchema.safeParse(req.body);
  const targetVoiceId = parsedBody.success ? parsedBody.data?.voice_id : undefined;

  const voices = (
    targetVoiceId
      ? db
          .prepare('SELECT id, name, language, prebuilt_gemini_voice, description FROM voices WHERE id = ? AND active = 1')
          .all(targetVoiceId)
      : db
          .prepare('SELECT id, name, language, prebuilt_gemini_voice, description FROM voices WHERE active = 1')
          .all()
  ) as Array<{
    id: string;
    name: string;
    language: string;
    prebuilt_gemini_voice: string;
    description: string;
  }>;

  let generated = 0;
  let cached = 0;
  let failed = 0;
  const failures: Array<{ id: string; name: string; code: string; message: string }> = [];

  for (const voice of voices) {
    let existing: Buffer | null = null;
    try {
      existing = await getCachedVoicePreview(voice.id);
    } catch {
      existing = null;
    }
    if (existing) {
      cached += 1;
      continue;
    }
    try {
      await getOrCreateVoicePreviewBuffer(voice, { userId: actor.id, isAdmin: true });
      generated += 1;
    } catch (err) {
      failed += 1;
      const classified = classifyGeminiError(err, 'tts');
      const safeMsg = sanitizeVoiceLogError(classified.message);
      failures.push({
        id: voice.id,
        name: voice.name,
        code: classified.code,
        message: safeMsg,
      });
      console.error(`[admin:pregen-voices] failed ${voice.id} (${classified.code}):`, safeMsg);
    }
  }

  if (!targetVoiceId) {
    writeAudit(actor.id, 'pregenerate_voice_previews', 'voices', 'all', 'Pre-generated missing voice previews', {
      total: voices.length,
      generated,
      cached,
      failed,
    });
  }
  res.json({ ok: true, total: voices.length, generated, cached, failed, failures });
});

// Admin-only: upload a real licensed library music track into Supabase `music-library`
app.post('/api/admin/music/init', requireAdmin, async (req, res) => {
  const schema = z.object({
    filename: z.string().trim().min(1).max(160),
    mime: z.string().min(1).max(80),
    size: z.number().int().min(1),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'uploads.errorInvalidType' });
  if (parsed.data.size > MAX_UPLOAD_BYTES) return res.status(413).json({ errorKey: 'uploads.errorTooLarge' });

  const ext = ALLOWED_UPLOAD_EXT_BY_MIME[parsed.data.mime.toLowerCase()];
  if (!ext || !parsed.data.mime.toLowerCase().startsWith('audio/')) {
    return res.status(400).json({ errorKey: 'uploads.errorInvalidType' });
  }

  try {
    const trackId = `mus_${crypto.randomUUID().slice(0, 12)}`;
    const storagePath = `library/${trackId}${ext}`;
    const signed = await createSignedUploadUrl(BUCKETS.MUSIC_LIBRARY, storagePath);
    res.json({ trackId, storagePath, signedUrl: signed.signedUrl, token: signed.token });
  } catch (err) {
    console.error('[admin:music:init]', err);
    res.status(500).json({ errorKey: 'uploads.errorNetwork' });
  }
});

app.post('/api/admin/music/complete', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    trackId: z.string().min(3).max(80),
    storagePath: z.string().min(3).max(240),
    title: z.string().trim().min(1).max(100),
    mood_tags: z.array(z.string()).default([]),
    niche_tags: z.array(z.string()).default([]),
    bpm: z.number().int().min(40).max(220).default(90),
    license_note: z.string().trim().max(240).default('Owner licensed library track'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'uploads.failed' });

  try {
    const buf = await downloadBufferFromStorage(BUCKETS.MUSIC_LIBRARY, parsed.data.storagePath);
    if (!buf || buf.length === 0) return res.status(400).json({ errorKey: 'uploads.failed' });

    const detected = detectRealFileType(buf);
    if (!detected || !detected.startsWith('audio/')) {
      await deleteStorageObjects([`storage://${BUCKETS.MUSIC_LIBRARY}/${parsed.data.storagePath}`]);
      return res.status(400).json({ errorKey: 'uploads.errorInvalidType' });
    }
    const durationS = measureAudioDurationSec(buf, detected) ?? 30;
    const track = await upsertMusicTrack({
      id: parsed.data.trackId,
      title: parsed.data.title,
      moodTags: parsed.data.mood_tags,
      nicheTags: parsed.data.niche_tags,
      bpm: parsed.data.bpm,
      durationS,
      storageBucket: BUCKETS.MUSIC_LIBRARY,
      storagePath: parsed.data.storagePath,
      source: 'library',
      userId: null,
      licenseNote: parsed.data.license_note,
      active: true,
    });

    writeAudit(actor.id, 'upload_library_music', 'music_tracks', track.id, `Uploaded ${track.title}`);
    res.json({ track });
  } catch (err) {
    console.error('[admin:music:complete]', err);
    res.status(500).json({ errorKey: 'uploads.failed' });
  }
});

// Admin-only: generate missing curated instrumental tracks via Lyria once (never per reel)
app.post('/api/admin/music/generate-lyria', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const limit = Math.min(CURATED_LYRIA_SPECS.length, Math.max(1, Number(req.body?.limit ?? 4)));

  let generated = 0;
  let skipped = 0;
  let failed = 0;

  for (const spec of CURATED_LYRIA_SPECS) {
    if (generated >= limit) break;
    const existing = await getMusicTrackById(spec.id);
    if (existing) {
      skipped += 1;
      continue;
    }
    try {
      const { buffer, mimeType, model } = await generateLyriaTrack({
        prompt: spec.prompt,
        fullLength: false,
      });
      const detected = detectRealFileType(buffer) || (mimeType.includes('wav') ? 'audio/wav' : 'audio/mpeg');
      const durationS = measureAudioDurationSec(buffer, detected) ?? 30;
      const ext = detected === 'audio/wav' ? 'wav' : 'mp3';
      const storagePath = `library/${spec.id}.${ext}`;

      await uploadBufferToStorage({
        bucket: BUCKETS.MUSIC_LIBRARY,
        storagePath,
        buffer,
        contentType: detected,
        upsert: true,
      });

      await upsertMusicTrack({
        id: spec.id,
        title: spec.title,
        moodTags: spec.moodTags,
        nicheTags: spec.nicheTags,
        bpm: spec.bpm,
        durationS,
        storageBucket: BUCKETS.MUSIC_LIBRARY,
        storagePath,
        source: 'library',
        userId: null,
        licenseNote: `Generated once with ${model} for Reely AI library`,
        active: true,
      });
      generated += 1;
    } catch (err) {
      failed += 1;
      console.error(`[admin:music:lyria] failed ${spec.id}:`, err);
    }
  }

  writeAudit(actor.id, 'generate_lyria_library', 'music_tracks', 'batch', 'Generated library music via Lyria', {
    generated,
    skipped,
    failed,
  });
  res.json({ ok: true, generated, skipped, failed });
});

app.patch('/api/admin/music/:id', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    ad_safe: z.boolean().optional(),
    ad_moods: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'admin.invalidSetting' });
  }
  try {
    const track = await updateMusicTrackAdMetadataAdmin(req.params.id, {
      adSafe: parsed.data.ad_safe,
      adMoods: parsed.data.ad_moods,
    });
    if (!track) {
      return res.status(404).json({ errorKey: 'admin.saveFailed' });
    }
    writeAudit(actor.id, 'update_music_ad_metadata', 'music_tracks', track.id, `Updated ad_safe=${track.ad_safe}`, {
      ad_safe: track.ad_safe,
      ad_moods: track.ad_moods,
    });
    res.json({ track });
  } catch (err) {
    console.error('[admin:music:patch]', err);
    res.status(500).json({ errorKey: 'admin.saveFailed' });
  }
});

app.delete('/api/admin/music/:id', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  try {
    await deleteMusicTrackAdmin(req.params.id);
    writeAudit(actor.id, 'delete_library_music', 'music_tracks', req.params.id, 'Deleted music track');
    res.json({ ok: true });
  } catch (err) {
    console.error('[admin:music:delete]', err);
    res.status(500).json({ errorKey: 'admin.saveFailed' });
  }
});

app.post('/api/admin/users/:id/adjust-credits', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    delta: z.number().int().min(-100000).max(100000),
    reason: z.string().min(3).max(200),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  const newBal = grantCredits({
    userId: req.params.id,
    amount: parsed.data.delta,
    source: 'admin',
    reason: 'admin_adjust',
    expiresAt: null,
    meta: { reason: parsed.data.reason, actor_id: actor.id },
  });
  writeAudit(actor.id, 'adjust_credits', 'user', req.params.id, parsed.data.reason, {
    delta: parsed.data.delta,
    balance_after: newBal,
  });
  res.json({ ok: true, balance: getUserCreditBalance(req.params.id) });
});

app.post('/api/admin/users/:id/suspend', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const suspended = Boolean(req.body?.suspended);
  db.prepare('UPDATE users SET suspended = ?, updated_at = ? WHERE id = ?').run(
    suspended ? 1 : 0,
    new Date().toISOString(),
    req.params.id
  );
  writeAudit(actor.id, suspended ? 'suspend_user' : 'unsuspend_user', 'user', req.params.id, 'Admin status toggle');
  res.json({ ok: true });
});

app.patch('/api/admin/pricing/:key', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({ credits_value: z.number().min(0).max(10000) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  db.prepare('UPDATE price_table SET credits_value = ?, updated_at = ? WHERE key = ?').run(
    parsed.data.credits_value,
    new Date().toISOString(),
    req.params.key
  );
  writeAudit(actor.id, 'update_price_table', 'price_table', req.params.key, `Set to ${parsed.data.credits_value}`);
  res.json({ ok: true });
});

app.patch('/api/admin/plans/:id', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    price_xaf: z.number().int().min(0).optional(),
    credits: z.number().int().min(0).optional(),
    active: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  db.prepare(
    `UPDATE plans SET
      price_xaf = COALESCE(?, price_xaf),
      credits = COALESCE(?, credits),
      active = COALESCE(?, active)
     WHERE id = ?`
  ).run(
    parsed.data.price_xaf ?? null,
    parsed.data.credits ?? null,
    parsed.data.active === undefined ? null : parsed.data.active ? 1 : 0,
    req.params.id
  );
  writeAudit(actor.id, 'update_plan', 'plan', req.params.id, 'Updated plan settings');
  res.json({ ok: true });
});

app.post('/api/admin/payments/:id/refund', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const pay = db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id) as {
    id: string;
    user_id: string;
    plan_id: string;
    status: string;
  } | undefined;
  if (!pay || pay.status !== 'paid') return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  const plan = db.prepare('SELECT credits FROM plans WHERE id = ?').get(pay.plan_id) as { credits: number } | undefined;
  if (plan) {
    grantCredits({
      userId: pay.user_id,
      amount: -plan.credits,
      source: 'admin',
      reason: 'admin_adjust',
      expiresAt: null,
      meta: { refund_payment_id: pay.id },
    });
  }
  db.prepare("UPDATE payments SET status = 'refunded', updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    pay.id
  );
  writeAudit(actor.id, 'refund_payment', 'payment', pay.id, 'Admin refunded payment');
  res.json({ ok: true });
});

app.patch('/api/admin/styles/:id', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    active: z.boolean().optional(),
    image_cost_multiplier: z.number().min(0.5).max(5).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  db.prepare(
    `UPDATE styles SET
      active = COALESCE(?, active),
      image_cost_multiplier = COALESCE(?, image_cost_multiplier)
     WHERE id = ?`
  ).run(
    parsed.data.active === undefined ? null : parsed.data.active ? 1 : 0,
    parsed.data.image_cost_multiplier ?? null,
    req.params.id
  );
  writeAudit(actor.id, 'update_style', 'style', req.params.id, 'Updated style configuration');
  res.json({ ok: true });
});

app.get('/api/admin/styles/covers/status', requireAdmin, (_req, res) => {
  res.json(getStyleCoverJobStatus());
});

app.post('/api/admin/styles/generate-covers', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const force = req.query.force === 'true' || req.body?.force === true;
  const onlyMissing =
    force ? false : req.query.only_missing !== 'false' && req.body?.only_missing !== false;
  const includeNiches =
    req.query.include_niches !== 'false' && req.body?.include_niches !== false;

  const { started, state } = startStyleCoverBatchJob({
    onlyMissing,
    force,
    includeNiches,
  });

  if (started) {
    writeAudit(
      actor.id,
      'generate_style_covers',
      'styles',
      'batch',
      force ? 'Force regenerated all style & niche covers' : 'Generated missing style & niche covers',
      { onlyMissing, force, includeNiches, total: state.total },
    );
  }
  res.json({ started, ...state });
});

app.post('/api/admin/styles/regenerate-thumbnails', requireAdmin, async (_req, res) => {
  const actor = (_req as Request & { user: AuthedUser }).user;
  try {
    const out = await regenerateExistingCoverThumbnails();
    COVER_RESPONSE_CACHE.clear();
    writeAudit(
      actor.id,
      'regenerate_cover_thumbnails',
      'styles',
      'batch',
      `Regenerated cover thumbnails (${out.updated} updated, ${out.skipped} skipped, ${out.failed} failed)`,
      { updated: out.updated, skipped: out.skipped, failed: out.failed },
    );
    res.json(out);
  } catch (err) {
    console.error('[admin:styles:regenerate-thumbnails]', err);
    res.status(500).json({ errorKey: 'admin.saveFailed' });
  }
});

app.post('/api/admin/styles/:id/regenerate-cover', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const styleRow = db.prepare('SELECT id, name FROM styles WHERE id = ?').get(req.params.id) as
    | { id: string; name: string }
    | undefined;
  if (!styleRow) {
    return res.status(404).json({ errorKey: 'admin.saveFailed' });
  }

  const { started, state } = startStyleCoverBatchJob({
    onlyMissing: false,
    force: true,
    styleIds: [styleRow.id],
    includeNiches: false,
  });
  if (!started) {
    return res.status(409).json({ errorKey: 'admin.coverJobBusy', state });
  }

  writeAudit(
    actor.id,
    'regenerate_style_cover',
    'style',
    styleRow.id,
    `Queued cover regeneration for ${styleRow.name}`,
  );
  res.json({ started, ...state });
});

app.post('/api/admin/styles/:id/approve-cover', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  try {
    const approved = await approveStyleCover(req.params.id);
    COVER_RESPONSE_CACHE.clear();
    const rawStyle = db.prepare('SELECT * FROM styles WHERE id = ?').get(req.params.id);
    const hydrated = rawStyle
      ? (await hydrateStyleRows([rawStyle], { includeAdminPending: true }))[0]
      : null;

    writeAudit(
      actor.id,
      'approve_style_cover',
      'style',
      req.params.id,
      `Approved style cover v${approved.coverVersion}`,
    );
    res.json({ ...approved, style: hydrated });
  } catch (err) {
    console.error('[admin:styles:approve-cover]', err);
    res.status(400).json({ errorKey: 'admin.saveFailed' });
  }
});

app.post('/api/admin/niches/:id/regenerate-cover', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const nicheRow = db.prepare('SELECT id, name FROM niches WHERE id = ?').get(req.params.id) as
    | { id: string; name: string }
    | undefined;
  if (!nicheRow) {
    return res.status(404).json({ errorKey: 'admin.saveFailed' });
  }

  const { started, state } = startStyleCoverBatchJob({
    onlyMissing: false,
    force: true,
    nicheIds: [nicheRow.id],
    includeNiches: true,
  });
  if (!started) {
    return res.status(409).json({ errorKey: 'admin.coverJobBusy', state });
  }

  writeAudit(
    actor.id,
    'regenerate_niche_cover',
    'niche',
    nicheRow.id,
    `Queued cover regeneration for niche ${nicheRow.name}`,
  );
  res.json({ started, ...state });
});

app.post('/api/admin/niches/:id/approve-cover', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  try {
    const approved = await approveNicheCover(req.params.id);
    COVER_RESPONSE_CACHE.clear();
    const rawNiche = db.prepare('SELECT * FROM niches WHERE id = ?').get(req.params.id);
    const hydrated = rawNiche
      ? (await hydrateNicheRows([rawNiche], { includeAdminPending: true }))[0]
      : null;

    writeAudit(
      actor.id,
      'approve_niche_cover',
      'niche',
      req.params.id,
      `Approved niche cover v${approved.coverVersion}`,
    );
    res.json({ ...approved, niche: hydrated });
  } catch (err) {
    console.error('[admin:niches:approve-cover]', err);
    res.status(400).json({ errorKey: 'admin.saveFailed' });
  }
});

app.post('/api/admin/styles/:id/references', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    url: z.string().min(1).max(600),
    sort_order: z.number().int().min(0).max(10).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  const url = parsed.data.url.trim();
  const validScheme =
    url.startsWith('storage://') || url.startsWith('/src/assets/') || url.startsWith('https://');
  if (!validScheme) return res.status(400).json({ errorKey: 'auth.errorGeneric' });

  const existingCount = (
    db.prepare('SELECT COUNT(*) as c FROM style_references WHERE style_id = ?').get(req.params.id) as { c: number }
  ).c;
  if (existingCount >= 3) {
    return res.status(400).json({ errorKey: 'admin.styleRefMaxReached' });
  }

  const refId = crypto.randomUUID();
  const sortOrder = parsed.data.sort_order ?? existingCount;
  db.prepare(
    'INSERT INTO style_references (id, style_id, url, sort_order, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(refId, req.params.id, url, sortOrder, new Date().toISOString());
  writeAudit(actor.id, 'add_style_reference', 'style', req.params.id, `Added style reference ${refId}`);
  res.json({ id: refId, style_id: req.params.id, url, sort_order: sortOrder });
});

app.delete('/api/admin/styles/:id/references/:refId', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  db.prepare('DELETE FROM style_references WHERE id = ? AND style_id = ?').run(
    req.params.refId,
    req.params.id
  );
  writeAudit(actor.id, 'delete_style_reference', 'style', req.params.id, `Removed style reference ${req.params.refId}`);
  res.json({ ok: true });
});

app.post('/api/admin/test-recipe', requireAdmin, async (req, res) => {
  const schema = z.object({
    sub_niche_id: z.string(),
    topic: z.string().min(3),
    language_code: z.string().min(2).max(5),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });

  const sn = db
    .prepare(
      `SELECT sn.*, r.config_json FROM sub_niches sn
       JOIN recipes r ON r.sub_niche_id = sn.id AND r.active = 1
       WHERE sn.id = ? ORDER BY r.version DESC LIMIT 1`
    )
    .get(parsed.data.sub_niche_id) as { name: string; config_json: string } | undefined;
  const lang = db.prepare('SELECT name FROM languages WHERE code = ?').get(parsed.data.language_code) as { name: string } | undefined;
  if (!sn || !lang) return res.status(404).json({ errorKey: 'pipeline.errorGeneric' });

  const recipe = JSON.parse(sn.config_json) as RecipeConfig;
  try {
    const { bestHook, candidates } = await generateBestHook({
      topic: parsed.data.topic,
      subNicheName: sn.name,
      languageName: lang.name,
      recipe,
    });
    const draftResult = await writeNativeScript({
      hook: bestHook,
      topic: parsed.data.topic,
      durationSeconds: 30,
      languageName: lang.name,
      recipe,
    });
    const edited = await runRetentionEditor({
      script: draftResult.script,
      languageName: lang.name,
      recipe,
      durationSeconds: 30,
    });
    const split = await splitScriptIntoScenes({
      script: edited.script,
      sceneCount: 5,
      styleCard: 'Cinematic 35mm documentary still',
      characterCard: null,
      characterLabel: null,
      isHorror: false,
      recipe,
    });
    res.json({
      bestHook,
      candidates,
      edited,
      split,
    });
  } catch (err) {
    const classified = classifyGeminiError(err, 'text');
    res.status(classified.httpStatus).json({ errorKey: classified.errorKey, code: classified.code });
  }
});

app.post('/api/admin/videos/test', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    tier: z.enum(VIDEO_TIERS).default('lite'),
    orientation: z.enum(['9:16', '16:9']).default('9:16'),
    duration_seconds: z.number().min(3).max(30).default(4),
    confirm_spend: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
  }

  const d = parsed.data;
  const hasFalKey = Boolean(getSharedFalApiKey());
  const probeEndpoint = resolveVideoFalEndpoint(d.tier, 'generate', false);
  const samplePayload = buildFalVideoInput({
    tier: d.tier,
    kind: 'generate',
    prompt: 'Diagnostic dry-run prompt',
    durationSeconds: d.duration_seconds,
    orientation: normalizeExplicitOrientation(d.orientation),
  });
  const [falConn, ffmpegAvailable] = await Promise.all([
    testFalQueueConnection(probeEndpoint),
    checkFfmpegAvailable(),
  ]);
  const settings = getVideoPricingSettings();
  const quotePreview = quoteVideo({
    tier: d.tier,
    durationSeconds: d.duration_seconds,
    mode: 'full',
    orientation: d.orientation,
    includeKeyframes: false,
    sfx: false,
    premiumVoice: false,
    narration: false,
    settings,
    prices: getPriceMap(),
  });

  // Never spend money unless confirm_spend === true; Phase 2 keeps admin diagnostic zero-spend by default
  writeAudit(
    actor.id,
    'admin_video_test',
    'video',
    d.tier,
    `Ran zero-spend video diagnostic (${probeEndpoint}, falOk=${falConn.ok})`,
  );

  res.json({
    ok: falConn.ok && ffmpegAvailable,
    dryRun: true,
    spentUsd: 0,
    confirmSpendRequested: d.confirm_spend,
    hasFalKey,
    probeEndpoint,
    falConnectivity: falConn,
    ffmpegAvailable,
    tierSpec: VIDEO_TIER_SPECS[d.tier],
    samplePayload,
    quotePreview,
  });
});

app.post('/api/admin/premium-voices/:id/sample', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    confirm_spend: z.boolean().optional().default(false),
    sample_text: z.string().trim().min(5).max(300).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'admin.invalidSetting', message: 'Invalid sample request.' });
  }

  const voices = getPremiumVoices();
  const idx = voices.findIndex((v) => v.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ errorKey: 'admin.loadFailed', message: 'Premium voice entry not found.' });
  }
  const voice = voices[idx];
  const sampleText =
    parsed.data.sample_text ||
    `Welcome to ${voice.label}. Clear narration crafted for memorable storytelling.`;
  const estimatedUsd = estimateElevenV3WholesaleUsd(sampleText.length);
  const authz = assertAdminSpendAuthorized({
    confirmSpend: parsed.data.confirm_spend,
    estimatedUsd,
  });

  if (authz.ok === false) {
    return res.status(400).json({
      ok: false,
      dry_run: false,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      message: authz.error,
    });
  }

  if (authz.dryRun) {
    return res.json({
      ok: true,
      dry_run: true,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      voice_id: voice.id,
      sample_ref: voice.sample_ref,
      message: `Dry run only ($0 spent). Estimated sample spend: $${estimatedUsd.toFixed(4)} (cap $${authz.capUsd.toFixed(2)}). Confirm spend to generate and cache.`,
    });
  }

  try {
    const synth = await defaultElevenV3VoiceProvider.synthesize({
      text: sampleText,
      providerVoiceId: voice.fal_voice,
      languageCode: voice.language_code,
    });
    const sampleRef = await saveGeneratedAudioToStorage(
      `premium_voice_samples/${voice.id}.wav`,
      synth.wavBuffer,
    );
    const updatedVoices = voices.map((v, i) => (i === idx ? { ...v, sample_ref: sampleRef } : v));
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(
      'premium_voices',
      JSON.stringify(updatedVoices),
    );
    writeAudit(
      actor.id,
      'generate_premium_voice_sample',
      'premium_voices',
      voice.id,
      `Generated stored sample for ${voice.label}`,
      { estimated_wholesale_usd: synth.estimatedWholesaleUsd, duration_ms: synth.durationMs },
    );
    res.json({
      ok: true,
      dry_run: false,
      spent: !isFalAudioMockEnabled(),
      estimated_wholesale_usd: synth.estimatedWholesaleUsd,
      cap_usd: authz.capUsd,
      duration_ms: synth.durationMs,
      sample_ref: sampleRef,
      voice: updatedVoices[idx],
      message: 'Stored audio sample ready.',
    });
  } catch (err) {
    console.error('[admin:premium-voices:sample]', err);
    res.status(500).json({
      ok: false,
      dry_run: false,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      message: err instanceof Error ? err.message : 'Failed to generate premium voice sample.',
    });
  }
});

app.post('/api/admin/audio/test-voice', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    voice_id: z.string().min(1).optional(),
    fal_voice: z.string().optional(),
    language_code: z.string().trim().min(2).max(5).default('en'),
    text: z.string().trim().min(3).max(500).default('Testing studio voice synthesis quality.'),
    confirm_spend: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'admin.invalidSetting', message: 'Invalid test voice parameters.' });
  }
  const d = parsed.data;
  const fromCatalog = d.voice_id ? getPremiumVoiceById(d.voice_id) : undefined;
  const falVoice = fromCatalog?.fal_voice ?? d.fal_voice?.trim() ?? 'Rachel';
  const languageCode = fromCatalog?.language_code ?? d.language_code.toLowerCase();
  if (!FAL_ELEVEN_V3_PRESET_SET.has(falVoice)) {
    return res.status(400).json({ errorKey: 'admin.invalidSetting', message: `Unsupported preset voice "${falVoice}".` });
  }

  const estimatedUsd = estimateElevenV3WholesaleUsd(d.text.length);
  const authz = assertAdminSpendAuthorized({
    confirmSpend: d.confirm_spend,
    estimatedUsd,
  });
  if (authz.ok === false) {
    return res.status(400).json({
      ok: false,
      dry_run: false,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      message: authz.error,
    });
  }
  if (authz.dryRun) {
    return res.json({
      ok: true,
      dry_run: true,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      endpoint: ELEVEN_V3_ENDPOINT_ID,
      fal_voice: falVoice,
      language_code: languageCode,
      message: `Dry run only ($0 spent). Estimated cost: $${estimatedUsd.toFixed(4)} (cap $${authz.capUsd.toFixed(2)}).`,
    });
  }

  try {
    const synth = await defaultElevenV3VoiceProvider.synthesize({
      text: d.text,
      providerVoiceId: falVoice,
      languageCode,
    });
    writeAudit(actor.id, 'admin_audio_test_voice', 'audio', falVoice, `Tested Eleven v3 (${languageCode})`, {
      estimated_wholesale_usd: synth.estimatedWholesaleUsd,
      duration_ms: synth.durationMs,
    });
    res.json({
      ok: true,
      dry_run: false,
      spent: !isFalAudioMockEnabled(),
      estimated_wholesale_usd: synth.estimatedWholesaleUsd,
      cap_usd: authz.capUsd,
      duration_ms: synth.durationMs,
      characters_billed: synth.charactersBilled,
      word_timings_count: synth.wordTimings?.length ?? 0,
      message: `Synthesized ${synth.charactersBilled} chars (${synth.durationMs}ms).`,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      dry_run: false,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      message: err instanceof Error ? err.message : 'Eleven v3 voice test failed.',
    });
  }
});

app.post('/api/admin/audio/test-sfx', requireAdmin, async (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({
    prompt: z.string().trim().min(3).max(400).default('Soft cinematic ambient wind and distant city hum'),
    duration_seconds: z.number().min(0.5).max(22).default(3),
    skip_cache: z.boolean().optional().default(false),
    confirm_spend: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ errorKey: 'admin.invalidSetting', message: 'Invalid test SFX parameters.' });
  }
  const d = parsed.data;
  const estimatedUsd = estimateSfxWholesaleUsd(d.duration_seconds);
  const authz = assertAdminSpendAuthorized({
    confirmSpend: d.confirm_spend,
    estimatedUsd,
  });
  if (authz.ok === false) {
    return res.status(400).json({
      ok: false,
      dry_run: false,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      message: authz.error,
    });
  }
  if (authz.dryRun) {
    return res.json({
      ok: true,
      dry_run: true,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      endpoint: ELEVEN_SFX_ENDPOINT_ID,
      message: `Dry run only ($0 spent). Estimated SFX cost: $${estimatedUsd.toFixed(4)} (cap $${authz.capUsd.toFixed(2)}).`,
    });
  }

  try {
    const out = await generateFalSoundEffect({
      prompt: d.prompt,
      durationSeconds: d.duration_seconds,
      skipCache: d.skip_cache,
    });
    writeAudit(actor.id, 'admin_audio_test_sfx', 'audio', ELEVEN_SFX_ENDPOINT_ID, 'Tested ElevenLabs SFX', {
      cache_hit: out.cacheHit,
      estimated_wholesale_usd: out.estimatedWholesaleUsd,
    });
    res.json({
      ok: true,
      dry_run: false,
      spent: !out.cacheHit && !isFalAudioMockEnabled(),
      estimated_wholesale_usd: out.estimatedWholesaleUsd,
      cap_usd: authz.capUsd,
      duration_ms: out.durationMs,
      sample_ref: out.storageRef,
      cache_hit: out.cacheHit,
      message: out.cacheHit
        ? `Returned cached SFX (${out.durationMs}ms, $0 spend).`
        : `Generated and cached SFX (${out.durationMs}ms).`,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      dry_run: false,
      spent: false,
      estimated_wholesale_usd: estimatedUsd,
      cap_usd: authz.capUsd,
      message: err instanceof Error ? err.message : 'ElevenLabs SFX test failed.',
    });
  }
});

app.patch('/api/admin/settings', requireAdmin, (req, res) => {
  const actor = (req as Request & { user: AuthedUser }).user;
  const schema = z.object({ key: z.string(), value: z.string() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      errorKey: 'admin.invalidSetting',
      error: 'Both key and value must be strings.',
    });
  }
  const unitCosts = getAdminUnitCostSettings();
  const validation = validateAdminSettingUpdate(parsed.data.key, parsed.data.value, {
    credit_value_xaf: unitCosts.credit_value_xaf,
    usd_to_xaf: unitCosts.usd_to_xaf,
    api_cost_script_per_chapter_usd: unitCosts.api_cost_script_per_chapter_usd,
    api_cost_ref_analysis_usd: unitCosts.api_cost_ref_analysis_usd,
  });
  if (validation.ok === false) {
    return res.status(400).json({
      errorKey: 'admin.invalidSetting',
      error: validation.error,
    });
  }

  if (parsed.data.key === 'premium_voice_enabled' && validation.normalizedValue === 'true') {
    const termsRow = db
      .prepare("SELECT value FROM app_settings WHERE key = 'premium_voice_terms_confirmed'")
      .get() as { value: string } | undefined;
    if (termsRow?.value !== 'true') {
      return res.status(400).json({
        errorKey: 'admin.invalidSetting',
        error: 'Confirm ElevenLabs commercial terms before enabling premium voices.',
      });
    }
  }

  let disabledPremiumVoice = false;
  db.transaction(() => {
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(
      parsed.data.key,
      validation.normalizedValue,
    );
    if (parsed.data.key === 'premium_voice_terms_confirmed' && validation.normalizedValue === 'false') {
      db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(
        'premium_voice_enabled',
        'false',
      );
      disabledPremiumVoice = true;
    }
  })();

  writeAudit(actor.id, 'update_setting', 'app_settings', parsed.data.key, `Updated ${parsed.data.key}`);
  res.json({
    ok: true,
    key: parsed.data.key,
    value: validation.normalizedValue,
    ...(disabledPremiumVoice ? { disabledPremiumVoice: true } : {}),
  });
});

registerUgcRoutes(app, {
  requireAuth,
  requireAdmin,
  writeAudit,
});

async function startServer() {
  verifyBundledCaptionFonts();
  if (isSupabaseConfigured()) {
    void ensureRequiredStorageBuckets();
  }

  // Ensure unknown /api/* paths always return JSON instead of Vite/SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ errorKey: 'errors.serverUnavailable', code: 'NOT_FOUND' });
  });

  if (!isProd) {
    const vitePromise = createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    vitePromise.catch((err) => {
      console.error('[vite] dev server initialization failed:', err);
    });
    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const distIndex = path.resolve(distDir, 'index.html');
    if (fs.existsSync(distIndex)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(distIndex);
      });
    } else {
      console.warn('[server] dist/index.html missing in production mode; falling back to Vite middleware');
      const vitePromise = createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(async (req, res, next) => {
        try {
          const vite = await vitePromise;
          vite.middlewares(req, res, next);
        } catch (err) {
          next(err);
        }
      });
    }
  }

  // Final Express error-handling middleware: log and always return structured JSON for API errors
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    console.error(`[express] unhandled error on ${req.method} ${req.originalUrl}:`, err);
    if (res.headersSent) {
      return next(err);
    }
    if (req.originalUrl.startsWith('/api')) {
      return res.status(500).json({ errorKey: 'errors.serverUnavailable', code: 'SERVER_ERROR' });
    }
    res.status(500).send('Application error');
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Reely AI server running on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
