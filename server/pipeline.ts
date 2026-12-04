import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  calculateCreditQuote,
  getRenderCreditCost,
  getSceneCountForDuration,
  LONG_SCRIPT_THRESHOLD_S,
  MAX_PROJECT_CHARACTERS,
  normalizeAspectRatio,
  normalizeVisualDensity,
  SHORT_REEL_PAUSES_THRESHOLD_S,
  shortenScenePausesToFitDuration,
} from '../src/shared/credits.ts';
import {
  getLipSyncCreditsPerSec,
  normalizeLipSyncModelId,
} from '../src/shared/lipsyncModels.ts';
import {
  calculateElevenV3Credits,
  clampSfxSceneDurationSec,
  computeElevenV3PostSynthesisSettlement,
  estimateNarrationCharacters,
  quoteReelWithAddons,
  shortenNarrationToCharBudget,
} from '../src/shared/reelAddonsPricing.ts';
import { getAccountTier, getSfxPricing } from '../src/shared/videoPricing.ts';
import { REFERENCE_UPLOAD_CONFIG } from '../src/shared/referenceConfig.ts';
import type {
  CharacterConsistencyMode,
  CustomNicheSpec,
  LengthTier,
  NarrationSource,
  RecipeConfig,
  ReferenceBrief,
  ReferenceImageMode,
  VoiceProvider,
  VoiceTier,
  WordTimestamp,
} from '../src/shared/types.ts';
import {
  defaultElevenV3VoiceProvider,
  ELEVEN_SFX_ENDPOINT_ID,
  ELEVEN_V3_ENDPOINT_ID,
  generateFalSoundEffect,
} from './audio/falAudio.ts';
import {
  db,
  getKeyScenesCharacterShare,
  getLipSyncMaxClipSeconds,
  getPremiumVoiceById,
  getPriceMap,
  getUserCreditBalance,
  getVideoPricingSettings,
  isPremiumVoiceEnabled,
  recordVideoCostLedgerEntry,
  refundCreditsToOriginalLots,
  reserveCredits,
  touchJobHeartbeat,
  updateVideoCostLedgerEntry,
} from './db.ts';
import {
  buildReferenceDataPromptBlock,
  classifyGeminiError,
  createJobAbortError,
  generateBestHook,
  generateLongFormScript,
  generateSceneSfxPrompts,
  generateVisualsForCustomScenes,
  isCallerAbortError,
  moderateTopic,
  runRetentionEditor,
  splitScriptIntoScenes,
  synthesizeSceneVoiceWav,
  type TokenUsage,
  writeNativeScript,
} from './gemini.ts';
import { generateVisualImage, IMAGE_GEN_MODEL } from './imageGen.ts';
import { updateJobAndEmit } from './jobEvents.ts';
import {
  getImageConcurrency,
  getVoiceConcurrency,
  globalAiLimiter,
  isRateLimitOrQuotaError,
} from './limiter.ts';
import { getLipSyncProviderName, runLipSyncForScene } from './lipsync/index.ts';
import {
  sliceAudioIntoSceneWavs,
  splitTimedTranscriptIntoScenes,
} from './narrationIngest.ts';
import { dispatchJobCompletionNotification } from './notifications.ts';
import { runRenderVideoJob } from './renderer.ts';
import { getActiveVoiceById, hasActiveJobForProject } from './store/sqliteStore.ts';
import {
  getLocalReferenceRecord,
  getUploadRow,
  saveGeneratedAudioToStorage,
} from './store/supabaseStore.ts';
import {
  deleteStorageObjects,
  downloadBufferFromStorage,
  parseStorageRef,
} from './supabase.ts';

const activeGenerationJobs = new Set<string>();
const activeJobControllers = new Map<string, AbortController>();
const stopRequestedJobs = new Set<string>();
const activeJobPromises = new Map<string, Promise<void>>();

export function releaseActiveGenerationJob(jobId: string): void {
  const controller = activeJobControllers.get(jobId);
  if (controller && !controller.signal.aborted) {
    controller.abort(createJobAbortError());
  }
  activeJobControllers.delete(jobId);
  activeGenerationJobs.delete(jobId);
  stopRequestedJobs.delete(jobId);
}

function isUserStopRequested(projectId: string, jobId: string): boolean {
  if (stopRequestedJobs.has(jobId)) return true;
  const ctrl = activeJobControllers.get(jobId);
  if (ctrl?.signal.aborted) return true;
  const jobRow = db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId) as
    | { status: string }
    | undefined;
  if (jobRow && (jobRow.status === 'stopping' || jobRow.status === 'stopped')) {
    return true;
  }
  const projRow = db.prepare('SELECT status FROM projects WHERE id = ?').get(projectId) as
    | { status: string }
    | undefined;
  return Boolean(projRow && projRow.status === 'stopped_partial');
}

export interface ProjectSceneCounts {
  totalScenes: number;
  completedScenes: number;
  completedVisuals: number;
  completedVoices: number;
}

export function getProjectSceneCounts(projectId: string): ProjectSceneCounts {
  const rows = db
    .prepare(
      'SELECT status, image_url, voice_status, audio_url FROM scenes WHERE project_id = ?',
    )
    .all(projectId) as Array<{
    status: string;
    image_url: string | null;
    voice_status: string | null;
    audio_url: string | null;
  }>;

  let completedVisuals = 0;
  let completedVoices = 0;
  let completedScenes = 0;

  for (const r of rows) {
    const imgDone = r.status === 'ready' && Boolean(r.image_url && r.image_url.trim().length > 0);
    const voiceDone =
      r.voice_status === 'none' ||
      r.voice_status === 'off' ||
      (r.voice_status === 'ready' && Boolean(r.audio_url && r.audio_url.trim().length > 0));
    if (imgDone) completedVisuals += 1;
    if (voiceDone) completedVoices += 1;
    if (imgDone && voiceDone) completedScenes += 1;
  }

  return {
    totalScenes: rows.length,
    completedScenes,
    completedVisuals,
    completedVoices,
  };
}

/**
 * Computes planned per-scene durations (in ms) from script word counts and pauses
 * so a silent ("No voice") reel matches the requested duration tier accurately.
 */
export function allocatePlannedSceneDurationsMs(
  wordCounts: number[],
  pausesMs: number[],
  targetTotalSeconds: number,
): number[] {
  const n = wordCounts.length;
  if (n === 0) return [];
  const minSceneMs = 1500;
  const targetTotalMs = Math.max(n * minSceneMs, Math.round(targetTotalSeconds * 1000));
  const rawWeights = wordCounts.map((wc, idx) =>
    Math.max(minSceneMs, Math.round((Math.max(1, wc) / 2.3) * 1000) + Math.max(0, pausesMs[idx] ?? 0)),
  );
  const rawSum = Math.max(1, rawWeights.reduce((acc, w) => acc + w, 0));

  const durations = rawWeights.map((w) => Math.max(minSceneMs, Math.round((w / rawSum) * targetTotalMs)));
  let diff = targetTotalMs - durations.reduce((acc, d) => acc + d, 0);

  // Adjust excess/deficit on scenes without dropping any scene below minSceneMs
  let cursor = n - 1;
  let guard = 0;
  while (diff !== 0 && guard < n * 4) {
    guard += 1;
    if (diff > 0) {
      durations[cursor] += diff;
      diff = 0;
    } else {
      const availableToCut = durations[cursor] - minSceneMs;
      if (availableToCut > 0) {
        const cut = Math.min(availableToCut, -diff);
        durations[cursor] -= cut;
        diff += cut;
      }
      cursor = cursor === 0 ? n - 1 : cursor - 1;
    }
  }
  return durations;
}

function logPipelineTiming(entry: {
  projectId: string;
  jobId: string;
  step: string;
  sceneIdx?: number;
  queueWaitMs: number;
  apiMs: number;
  uploadMs: number;
  totalMs: number;
  cacheHit?: boolean;
}) {
  console.log('[pipeline:timing]', JSON.stringify(entry));
}

interface GenerationCheckpointState {
  moderated?: boolean;
  hook?: string;
  rawScript?: string;
  finalScript?: string;
  scenesCreated?: boolean;
  creditsSettled?: boolean;
}

function readGenerationState(rawJson?: string | null): GenerationCheckpointState {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' ? (parsed as GenerationCheckpointState) : {};
  } catch {
    return {};
  }
}

function saveGenerationState(projectId: string, patch: Partial<GenerationCheckpointState>): GenerationCheckpointState {
  const row = db.prepare('SELECT generation_state_json FROM projects WHERE id = ?').get(projectId) as
    | { generation_state_json?: string | null }
    | undefined;
  const next = { ...readGenerationState(row?.generation_state_json), ...patch };
  db.prepare('UPDATE projects SET generation_state_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(next),
    new Date().toISOString(),
    projectId,
  );
  return next;
}

function hasJobSettlementOrRefund(projectId: string, jobId: string): boolean {
  const row = db
    .prepare(
      `SELECT id FROM credit_ledger
       WHERE project_id = ? AND job_id = ? AND reason IN ('settle', 'refund')
       LIMIT 1`,
    )
    .get(projectId, jobId);
  return Boolean(row);
}

function sleepAbortable(ms: number, abortSignal?: AbortSignal): Promise<void> {
  if (abortSignal?.aborted) {
    return Promise.reject(createJobAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createJobAbortError());
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withSceneRetry<T>(
  fn: (attempt: number) => Promise<T>,
  maxAttempts = 3,
  abortSignal?: AbortSignal,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (abortSignal?.aborted) {
      throw createJobAbortError();
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (isCallerAbortError(err, abortSignal)) {
        throw err;
      }
      const classified = classifyGeminiError(err, 'image');
      if (
        classified.code === 'AI_NOT_CONFIGURED' ||
        classified.code === 'AI_PERMISSION_DENIED' ||
        classified.code === 'AI_FILE_TOO_LARGE' ||
        attempt >= maxAttempts
      ) {
        throw err;
      }
      const rateLimited = isRateLimitOrQuotaError(err);
      const baseMs = rateLimited ? 1800 : 900;
      const delayMs = baseMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 600);
      await sleepAbortable(delayMs, abortSignal);
    }
  }
  throw lastErr;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function runner() {
    while (true) {
      if (shouldStop?.()) break;
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => runner()));
  return results;
}

function recordJobEvent(
  projectId: string,
  jobId: string,
  step: string,
  messageKey: string,
  status: 'running' | 'stopping' | 'stopped' | 'completed' | 'failed',
  progressPct: number,
  errorKey: string | null = null,
  extra?: {
    completedUnits?: number;
    totalUnits?: number;
    finishedScenes?: number;
    totalScenes?: number;
    etaSeconds?: number | null;
    recordEvent?: boolean;
    projectStatus?: string;
    sceneId?: string;
    sceneIdx?: number;
    mediaKind?: 'image' | 'voice';
    sceneStatus?: string;
    voiceStatus?: string;
  },
) {
  updateJobAndEmit({
    jobId,
    projectId,
    type: 'generate_reel',
    step,
    messageKey,
    eventStatus: status,
    progressPct,
    errorKey,
    completedUnits: extra?.completedUnits,
    totalUnits: extra?.totalUnits,
    finishedScenes: extra?.finishedScenes,
    totalScenes: extra?.totalScenes,
    etaSeconds: extra?.etaSeconds,
    recordEvent: extra?.recordEvent,
    projectStatus: extra?.projectStatus,
    sceneId: extra?.sceneId,
    sceneIdx: extra?.sceneIdx,
    mediaKind: extra?.mediaKind,
    sceneStatus: extra?.sceneStatus,
    voiceStatus: extra?.voiceStatus,
  });
}

function logCost(
  projectId: string,
  provider: string,
  model: string,
  step: string,
  units: number,
  costUsd: number,
) {
  try {
    db.prepare(
      `INSERT INTO generation_costs (id, project_id, provider, model, step, units, cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      crypto.randomUUID(),
      projectId,
      provider,
      model,
      step,
      units,
      Number(costUsd.toFixed(6)),
      new Date().toISOString(),
    );
  } catch (err) {
    console.error('[pipeline] failed to log generation cost:', err);
  }
}

function estimateTextTokenCostUsd(usage: TokenUsage): number {
  const isLite = usage.model.includes('flash-lite');
  const inRate = isLite ? 0.075 / 1_000_000 : 0.3 / 1_000_000;
  const outRate = isLite ? 0.3 / 1_000_000 : 1.2 / 1_000_000;
  return usage.promptTokens * inRate + usage.candidatesTokens * outRate;
}

function isProjectStillActive(projectId: string): boolean {
  const row = db.prepare('SELECT id, status FROM projects WHERE id = ?').get(projectId) as
    | { id: string; status: string }
    | undefined;
  return Boolean(row && row.status === 'creating');
}

interface StoredProjectReference {
  upload_id: string;
  filename: string;
  mime: string;
  storage_bucket: string;
  storage_path: string;
  image_mode?: ReferenceImageMode;
  brief?: ReferenceBrief | null;
}

async function loadProjectReferenceData(
  userId: string,
  rawJson?: string | null,
  includeVisualBuffers = true,
): Promise<{
  referenceContext: string;
  visualReferences: Array<{ mimeType: string; data: string }>;
  referenceCount: number;
}> {
  if (!rawJson) {
    return { referenceContext: '', visualReferences: [], referenceCount: 0 };
  }
  let parsed: StoredProjectReference[] = [];
  try {
    const arr = JSON.parse(rawJson);
    if (Array.isArray(arr)) parsed = arr;
  } catch {
    return { referenceContext: '', visualReferences: [], referenceCount: 0 };
  }
  if (parsed.length === 0) {
    return { referenceContext: '', visualReferences: [], referenceCount: 0 };
  }

  const resolvedBriefs: Array<{
    filename: string;
    brief: ReferenceBrief;
    imageMode?: ReferenceImageMode;
  }> = [];

  for (const item of parsed) {
    let brief = item.brief ?? null;
    if (!brief) {
      brief = getLocalReferenceRecord(item.upload_id, userId)?.brief ?? null;
    }
    if (!brief) {
      try {
        brief = (await getUploadRow(item.upload_id, userId))?.reference_brief ?? null;
      } catch {
        // non-fatal if upload row removed
      }
    }
    if (brief) {
      resolvedBriefs.push({
        filename: item.filename,
        brief,
        imageMode: item.image_mode,
      });
    }
  }

  const referenceContext = buildReferenceDataPromptBlock(resolvedBriefs);

  const visualReferences: Array<{ mimeType: string; data: string }> = [];
  if (includeVisualBuffers) {
    const visualItems = parsed
      .filter((r) => r.image_mode === 'visual_reference' && r.mime?.startsWith('image/'))
      .slice(0, REFERENCE_UPLOAD_CONFIG.maxVisualReferences);

    for (const item of visualItems) {
      try {
        const buf = await downloadBufferFromStorage(item.storage_bucket, item.storage_path);
        if (buf && buf.length > 0) {
          visualReferences.push({
            mimeType: item.mime,
            data: buf.toString('base64'),
          });
        }
      } catch (err) {
        console.warn(`[pipeline] failed downloading visual reference ${item.upload_id}:`, err);
      }
    }
  }

  return {
    referenceContext,
    visualReferences,
    referenceCount: parsed.length,
  };
}

function guessImageMime(refOrPath: string): string {
  const lower = refOrPath.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'image/png';
}

export async function loadImageBufferAsBase64(
  urlOrRef: string | null | undefined,
): Promise<{ mimeType: string; data: string } | null> {
  if (!urlOrRef) return null;
  const trimmed = urlOrRef.trim();
  if (!trimmed) return null;

  try {
    const parsed = parseStorageRef(trimmed);
    if (parsed) {
      const buf = await downloadBufferFromStorage(parsed.bucket, parsed.path);
      if (buf && buf.length > 0) {
        return { mimeType: guessImageMime(parsed.path), data: buf.toString('base64') };
      }
      return null;
    }

    if (trimmed.startsWith('/src/assets/')) {
      const assetsRoot = path.resolve(process.cwd(), 'src', 'assets');
      const rel = trimmed.replace(/^\/src\/assets\//, '');
      const resolved = path.resolve(assetsRoot, rel);
      if (resolved.startsWith(assetsRoot + path.sep)) {
        const buf = await fs.readFile(resolved);
        if (buf.length > 0) {
          return { mimeType: guessImageMime(resolved), data: buf.toString('base64') };
        }
      }
      return null;
    }

    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      const resp = await fetch(trimmed, { signal: AbortSignal.timeout(10_000) });
      if (!resp.ok) return null;
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length === 0 || buf.length > 10 * 1024 * 1024) return null;
      const ct = resp.headers.get('content-type')?.split(';')[0]?.trim();
      const mimeType = ct && ct.startsWith('image/') ? ct : guessImageMime(trimmed);
      return { mimeType, data: buf.toString('base64') };
    }
  } catch (err) {
    console.warn(`[pipeline] could not load reference image ${trimmed}:`, err);
  }
  return null;
}

export async function loadStyleReferenceBuffers(
  styleId: string,
): Promise<Array<{ mimeType: string; data: string }>> {
  const rows = db
    .prepare(
      'SELECT url FROM style_references WHERE style_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 3',
    )
    .all(styleId) as Array<{ url: string }>;

  const buffers: Array<{ mimeType: string; data: string }> = [];
  for (const r of rows) {
    const img = await loadImageBufferAsBase64(r.url);
    if (img) buffers.push(img);
  }
  return buffers;
}

interface LoadedCharacterRow {
  id: string;
  name: string;
  description_card: string;
  master_asset_url: string;
}

function resolveProjectCharacterIds(project: {
  character_id?: string | null;
  character_ids_json?: string | null;
}): string[] {
  let ids: string[] = [];
  if (project.character_ids_json) {
    try {
      const parsed = JSON.parse(project.character_ids_json);
      if (Array.isArray(parsed)) {
        ids = parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
      }
    } catch {
      ids = [];
    }
  }
  if (ids.length === 0 && project.character_id) {
    ids = [project.character_id];
  }
  return Array.from(new Set(ids)).slice(0, MAX_PROJECT_CHARACTERS);
}

function resolveProjectCharacterMode(
  project: { character_mode?: string | null },
  hasCharacters: boolean,
): CharacterConsistencyMode {
  if (!hasCharacters) return 'off';
  if (project.character_mode === 'key_scenes' || project.character_mode === 'every_scene') {
    return project.character_mode;
  }
  if (project.character_mode === 'off') return 'off';
  return 'every_scene';
}

export async function loadProjectCharactersAndRefs(project: {
  character_id?: string | null;
  character_ids_json?: string | null;
  character_mode?: string | null;
}): Promise<{
  characters: LoadedCharacterRow[];
  characterReferences: Array<{ name: string; mimeType: string; data: string }>;
  characterMode: CharacterConsistencyMode;
}> {
  const charIds = resolveProjectCharacterIds(project);
  const characters: LoadedCharacterRow[] = [];
  for (const id of charIds) {
    const row = db
      .prepare('SELECT id, name, description_card, master_asset_url FROM characters WHERE id = ?')
      .get(id) as LoadedCharacterRow | undefined;
    if (row) characters.push(row);
  }

  const characterMode = resolveProjectCharacterMode(project, characters.length > 0);
  const characterReferences: Array<{ name: string; mimeType: string; data: string }> = [];

  if (characterMode !== 'off') {
    for (const ch of characters) {
      const img = await loadImageBufferAsBase64(ch.master_asset_url);
      if (img) {
        characterReferences.push({
          name: ch.name,
          mimeType: img.mimeType,
          data: img.data,
        });
      }
    }
  }

  return { characters, characterReferences, characterMode };
}

export function finalizeUserStoppedJob(
  projectId: string,
  jobId: string,
  actorUserId?: string,
): ProjectSceneCounts {
  const now = new Date().toISOString();
  let finalCounts: ProjectSceneCounts = {
    totalScenes: 0,
    completedScenes: 0,
    completedVisuals: 0,
    completedVoices: 0,
  };
  let progressPct = 0;
  let shouldEmitStopped = false;
  let metricsPayload: Record<string, unknown> | null = null;

  const tx = db.transaction(() => {
    const project = db
      .prepare(
        'SELECT id, user_id, credits_quoted, credits_final, status, generation_state_json FROM projects WHERE id = ?',
      )
      .get(projectId) as
      | {
          id: string;
          user_id: string;
          credits_quoted: number;
          credits_final: number;
          status: string;
          generation_state_json: string | null;
        }
      | undefined;

    const job = db
      .prepare('SELECT id, status, progress_pct, progress, created_at FROM jobs WHERE id = ?')
      .get(jobId) as
      | {
          id: string;
          status: string;
          progress_pct: number | null;
          progress: number | null;
          created_at: string;
        }
      | undefined;

    if (!project || !job || project.status === 'ready' || job.status === 'completed') {
      finalCounts = getProjectSceneCounts(projectId);
      return;
    }

    // Keep finished scene visuals and finished scene voices; mark only unfinished ones as 'stopped'.
    db.prepare(
      "UPDATE scenes SET status = 'stopped', last_error = NULL WHERE project_id = ? AND (status != 'ready' OR image_url = '')",
    ).run(projectId);
    db.prepare(
      "UPDATE scenes SET voice_status = 'stopped', last_error = NULL WHERE project_id = ? AND (voice_status != 'ready' OR audio_url IS NULL OR audio_url = '')",
    ).run(projectId);

    finalCounts = getProjectSceneCounts(projectId);

    const firstThumb = db
      .prepare(
        "SELECT image_url FROM scenes WHERE project_id = ? AND status = 'ready' AND image_url != '' ORDER BY idx ASC LIMIT 1",
      )
      .get(projectId) as { image_url?: string } | undefined;

    // Never issue a credit refund on user stop; retain all reserved/quoted credits.
    const retainedCredits = Math.max(project.credits_quoted || 0, project.credits_final || 0);
    const nextState = {
      ...readGenerationState(project.generation_state_json),
      creditsSettled: true,
    };

    db.prepare(
      `UPDATE projects SET status = 'stopped_partial', credits_final = ?,
       thumbnail_url = CASE WHEN thumbnail_url = '' AND ? != '' THEN ? ELSE thumbnail_url END,
       generation_state_json = ?, updated_at = ?
       WHERE id = ? AND status != 'ready'`,
    ).run(
      retainedCredits,
      firstThumb?.image_url ?? '',
      firstThumb?.image_url ?? '',
      JSON.stringify(nextState),
      now,
      projectId,
    );

    if (!hasJobSettlementOrRefund(projectId, jobId)) {
      const bal = getUserCreditBalance(project.user_id).total;
      db.prepare(
        `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
         VALUES (?, ?, 0, 'settle', ?, ?, ?, ?, ?)`,
      ).run(
        crypto.randomUUID(),
        project.user_id,
        projectId,
        jobId,
        bal,
        JSON.stringify({
          reason: 'user_stopped',
          completed_scenes: finalCounts.completedScenes,
          total_scenes: finalCounts.totalScenes,
          credits_retained: retainedCredits,
        }),
        now,
      );
    }

    const jobCreatedMs = Date.parse(job.created_at);
    const elapsedMs = Number.isFinite(jobCreatedMs) ? Math.max(0, Date.now() - jobCreatedMs) : 0;
    const stoppedWithinFirstMinute = elapsedMs <= 60_000;

    const existingAudit = db
      .prepare(
        `SELECT id FROM audit_log WHERE action = 'stop_generation' AND target_type = 'job' AND target_id = ? LIMIT 1`,
      )
      .get(jobId);

    if (!existingAudit) {
      const meta = {
        projectId,
        jobId,
        stoppedAt: now,
        elapsedMs,
        stoppedWithinFirstMinute,
        completedScenes: finalCounts.completedScenes,
        completedVisuals: finalCounts.completedVisuals,
        completedVoices: finalCounts.completedVoices,
        totalScenes: finalCounts.totalScenes,
        creditsRetained: retainedCredits,
      };
      db.prepare(
        `INSERT INTO audit_log (id, actor_user_id, action, target_type, target_id, reason, meta_json, created_at)
         VALUES (?, ?, 'stop_generation', 'job', ?, 'user_stop_no_refund', ?, ?)`,
      ).run(
        crypto.randomUUID(),
        actorUserId ?? project.user_id,
        jobId,
        JSON.stringify(meta),
        now,
      );
      metricsPayload = { userId: actorUserId ?? project.user_id, ...meta };
    }

    progressPct = Number(job.progress_pct ?? job.progress ?? 0);
    shouldEmitStopped = job.status !== 'stopped';
  });

  tx();

  if (metricsPayload) {
    console.log('[metrics:user_stop]', JSON.stringify(metricsPayload));
  }

  if (shouldEmitStopped) {
    recordJobEvent(projectId, jobId, 'stopped', 'pipeline.step_stopped', 'stopped', progressPct, null, {
      completedUnits: finalCounts.completedVisuals + finalCounts.completedVoices,
      totalUnits: finalCounts.totalScenes * 2,
      finishedScenes: finalCounts.completedScenes,
      totalScenes: finalCounts.totalScenes,
      etaSeconds: 0,
      projectStatus: 'stopped_partial',
    });
  }

  return finalCounts;
}

export async function requestStopGenerationJob(
  projectId: string,
  userId: string,
): Promise<{
  status: 'stopping' | 'stopped' | 'already_completed' | 'failed';
  alreadyCompleted: boolean;
  projectId: string;
  jobId: string | null;
  projectStatus: string;
  completedScenes: number;
  completedVisuals: number;
  completedVoices: number;
  totalScenes: number;
}> {
  const project = db
    .prepare('SELECT id, user_id, status FROM projects WHERE id = ?')
    .get(projectId) as { id: string; user_id: string; status: string } | undefined;

  if (!project) {
    throw Object.assign(new Error('PROJECT_NOT_FOUND'), { httpStatus: 404 });
  }
  if (project.user_id !== userId) {
    throw Object.assign(new Error('FORBIDDEN'), { httpStatus: 403 });
  }

  const job = db
    .prepare(
      "SELECT id, status, progress_pct, progress FROM jobs WHERE project_id = ? AND (type = 'generate_reel' OR kind = 'generate_reel') ORDER BY created_at DESC LIMIT 1",
    )
    .get(projectId) as
    | { id: string; status: string; progress_pct: number | null; progress: number | null }
    | undefined;

  const currentCounts = getProjectSceneCounts(projectId);

  if (project.status === 'ready' || job?.status === 'completed') {
    return {
      status: 'already_completed',
      alreadyCompleted: true,
      projectId,
      jobId: job?.id ?? null,
      projectStatus: 'ready',
      ...currentCounts,
    };
  }

  if (!job) {
    db.prepare("UPDATE projects SET status = 'stopped_partial', updated_at = ? WHERE id = ? AND status = 'creating'").run(
      new Date().toISOString(),
      projectId,
    );
    return {
      status: 'stopped',
      alreadyCompleted: false,
      projectId,
      jobId: null,
      projectStatus: 'stopped_partial',
      ...currentCounts,
    };
  }

  if (job.status === 'stopped') {
    return {
      status: 'stopped',
      alreadyCompleted: false,
      projectId,
      jobId: job.id,
      projectStatus: project.status === 'ready' ? 'ready' : 'stopped_partial',
      ...currentCounts,
    };
  }

  if (job.status === 'failed' || project.status === 'failed') {
    return {
      status: 'failed',
      alreadyCompleted: false,
      projectId,
      jobId: job.id,
      projectStatus: project.status,
      ...currentCounts,
    };
  }

  stopRequestedJobs.add(job.id);
  const wasAlreadyStopping = job.status === 'stopping';
  if (!wasAlreadyStopping) {
    const pct = Number(job.progress_pct ?? job.progress ?? 0);
    recordJobEvent(projectId, job.id, 'stopping', 'pipeline.step_stopping', 'stopping', pct, null, {
      completedUnits: currentCounts.completedVisuals + currentCounts.completedVoices,
      totalUnits: currentCounts.totalScenes * 2,
      finishedScenes: currentCounts.completedScenes,
      totalScenes: currentCounts.totalScenes,
    });
  }

  const controller = activeJobControllers.get(job.id);
  if (controller && !controller.signal.aborted) {
    controller.abort(createJobAbortError());
  }

  const runningPromise = activeJobPromises.get(job.id);
  if (runningPromise) {
    await Promise.race([
      runningPromise.catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 3500)),
    ]);
  } else {
    finalizeUserStoppedJob(projectId, job.id, userId);
  }

  const afterProj = db.prepare('SELECT status FROM projects WHERE id = ?').get(projectId) as
    | { status: string }
    | undefined;
  const afterJob = db.prepare('SELECT status FROM jobs WHERE id = ?').get(job.id) as
    | { status: string }
    | undefined;
  const afterCounts = getProjectSceneCounts(projectId);

  if (afterProj?.status === 'ready' || afterJob?.status === 'completed') {
    return {
      status: 'already_completed',
      alreadyCompleted: true,
      projectId,
      jobId: job.id,
      projectStatus: 'ready',
      ...afterCounts,
    };
  }

  return {
    status: afterJob?.status === 'stopped' ? 'stopped' : 'stopping',
    alreadyCompleted: false,
    projectId,
    jobId: job.id,
    projectStatus: afterProj?.status ?? 'creating',
    ...afterCounts,
  };
}

export async function resumeStoppedGenerationJob(
  projectId: string,
  userId: string,
  confirmExtraCost = false,
): Promise<
  | {
      ok: true;
      projectId: string;
      jobId: string;
      extraCost: number;
      alreadyActive: boolean;
      balance: ReturnType<typeof getUserCreditBalance>;
    }
  | {
      ok: false;
      httpStatus: 402 | 409 | 404 | 403;
      errorKey: string;
      requiresConfirm?: boolean;
      extraCost?: number;
      needed?: number;
      available?: number;
    }
> {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
    | {
        id: string;
        user_id: string;
        status: string;
        length_tier: number;
        aspect_ratio?: string | null;
        visual_density?: string | null;
        style_id: string;
        voice_id: string;
        character_id: string | null;
        character_ids_json?: string | null;
        character_mode?: string | null;
        credits_quoted: number;
        credits_final: number;
        references_json?: string | null;
        generation_state_json?: string | null;
        narration_source?: string | null;
        talking_character_enabled?: number | null;
        lipsync_model?: string | null;
        voice_provider?: string | null;
        premium_voice_id?: string | null;
        sfx_enabled?: number | null;
      }
    | undefined;

  if (!project) {
    return { ok: false, httpStatus: 404, errorKey: 'reel.loadError' };
  }
  if (project.user_id !== userId) {
    return { ok: false, httpStatus: 403, errorKey: 'reel.actionError' };
  }

  const activeJob = db
    .prepare(
      `SELECT id, status FROM jobs
       WHERE project_id = ? AND (type = 'generate_reel' OR kind = 'generate_reel')
         AND status IN ('queued', 'running', 'stopping')
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(projectId) as { id: string; status: string } | undefined;

  if (activeJob) {
    if (activeJob.status === 'stopping') {
      return { ok: false, httpStatus: 409, errorKey: 'pipeline.step_stopping' };
    }
    return {
      ok: true,
      projectId,
      jobId: activeJob.id,
      extraCost: 0,
      alreadyActive: true,
      balance: getUserCreditBalance(userId),
    };
  }

  if (project.status === 'ready') {
    return { ok: false, httpStatus: 409, errorKey: 'pipeline.alreadyCompleted' };
  }

  const style = db
    .prepare('SELECT image_cost_multiplier FROM styles WHERE id = ?')
    .get(project.style_id) as { image_cost_multiplier: number } | undefined;
  const voice = db
    .prepare('SELECT tier FROM voices WHERE id = ?')
    .get(project.voice_id) as { tier: VoiceTier } | undefined;

  const isNoVoice = project.narration_source === 'none';
  const isCustomNarration = project.narration_source === 'custom';

  const alreadyPaid = Math.max(project.credits_quoted || 0, project.credits_final || 0);
  const counts = getProjectSceneCounts(projectId);

  let extraCost = 0;
  if (style && (voice || isNoVoice)) {
    let refCount = 0;
    try {
      const parsedRefs = project.references_json ? JSON.parse(project.references_json) : [];
      if (Array.isArray(parsedRefs)) refCount = parsedRefs.length;
    } catch {
      refCount = 0;
    }

    const charIds = resolveProjectCharacterIds(project);
    const charMode = resolveProjectCharacterMode(project, charIds.length > 0);
    const pricingSettings = getVideoPricingSettings();
    const resumeVoiceProvider: VoiceProvider =
      !isNoVoice && project.voice_provider === 'eleven_v3' && project.premium_voice_id
        ? 'eleven_v3'
        : 'gemini';
    const currentQuote = quoteReelWithAddons({
      durationSeconds: project.length_tier,
      aspectRatio: normalizeAspectRatio(project.aspect_ratio),
      visualDensity: normalizeVisualDensity(project.visual_density),
      hasCharacter: charIds.length > 0,
      characterMode: charMode,
      keyScenesShare: getKeyScenesCharacterShare(),
      styleMultiplier: style.image_cost_multiplier,
      voiceTier: voice?.tier ?? 'standard',
      userSuppliedVoice: isCustomNarration,
      noVoice: isNoVoice,
      narrationSource: isNoVoice ? 'none' : isCustomNarration ? 'custom' : 'ai',
      referenceCount: refCount,
      talkingCharacterEnabled: !isNoVoice && Boolean(project.talking_character_enabled),
      lipsyncModel: project.lipsync_model,
      lipsyncMaxClipSeconds: getLipSyncMaxClipSeconds(),
      prices: getPriceMap(),
      voiceProvider: resumeVoiceProvider,
      sfxEnabled: Boolean(project.sfx_enabled),
      pricingSettings,
    });

    if (currentQuote.total > alreadyPaid) {
      const deltaTotal = currentQuote.total - alreadyPaid;
      if (counts.totalScenes > 0) {
        const remainingUnits = isNoVoice
          ? Math.max(0, counts.totalScenes - counts.completedVisuals)
          : Math.max(0, counts.totalScenes - counts.completedVisuals) +
            Math.max(0, counts.totalScenes - counts.completedVoices);
        const totalUnits = counts.totalScenes * (isNoVoice ? 1 : 2);
        extraCost = remainingUnits > 0 ? Math.ceil(deltaTotal * (remainingUnits / Math.max(1, totalUnits))) : 0;
      } else {
        extraCost = deltaTotal;
      }
    }
  }

  if (extraCost > 0 && !confirmExtraCost) {
    const bal = getUserCreditBalance(userId);
    return {
      ok: false,
      httpStatus: 409,
      errorKey: 'reel.resumeExtraCostBody',
      requiresConfirm: true,
      extraCost,
      available: bal.total,
    };
  }

  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();

  const txOutcome = db.transaction(() => {
    if (extraCost > 0) {
      const reserved = reserveCredits(userId, extraCost, projectId, jobId);
      if (!reserved.ok) {
        return { ok: false as const, available: reserved.available };
      }
    }

    db.prepare(
      "UPDATE scenes SET status = 'pending', last_error = NULL WHERE project_id = ? AND (status != 'ready' OR image_url = '')",
    ).run(projectId);
    if (!isNoVoice) {
      db.prepare(
        "UPDATE scenes SET voice_status = 'pending', voice_outdated = 0, last_error = NULL WHERE project_id = ? AND voice_status NOT IN ('none', 'off') AND (voice_status != 'ready' OR audio_url IS NULL OR audio_url = '')",
      ).run(projectId);
    }
    if (!isNoVoice && project.talking_character_enabled) {
      db.prepare(
        "UPDATE scenes SET lipsync_status = 'queued' WHERE project_id = ? AND features_character = 1 AND lipsync_status NOT IN ('ready', 'fallback')",
      ).run(projectId);
    }

    const nextState = {
      ...readGenerationState(project.generation_state_json),
      creditsSettled: false,
    };

    const nextTotalCredits = alreadyPaid + extraCost;
    db.prepare(
      `UPDATE projects
       SET status = 'creating',
           credits_quoted = ?,
           credits_final = ?,
           generation_state_json = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextTotalCredits, nextTotalCredits, JSON.stringify(nextState), now, projectId);

    const unitFactor = isNoVoice ? 1 : 2;
    const completedUnits = counts.completedVisuals + (isNoVoice ? 0 : counts.completedVoices);
    const totalUnits = Math.max(1, counts.totalScenes * unitFactor);
    const initialPct = counts.totalScenes > 0 ? Math.min(92, Math.max(10, Math.round(58 + (completedUnits / totalUnits) * 34))) : 8;

    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, meta_json, attempts, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'resume', 'pipeline.step_resuming', ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      jobId,
      projectId,
      initialPct,
      initialPct,
      completedUnits,
      counts.totalScenes > 0 ? counts.totalScenes * unitFactor : 1,
      JSON.stringify({
        credits_reserved: extraCost,
        resumed_from_stopped: true,
        previous_paid_credits: alreadyPaid,
      }),
      now,
      now,
      now,
    );

    return { ok: true as const };
  })();

  if (!txOutcome.ok) {
    return {
      ok: false,
      httpStatus: 402,
      errorKey: 'wizard.insufficientTitle',
      needed: extraCost,
      available: txOutcome.available,
    };
  }

  setImmediate(() => {
    void runGenerateReelJob(projectId, jobId);
  });

  return {
    ok: true,
    projectId,
    jobId,
    extraCost,
    alreadyActive: false,
    balance: getUserCreditBalance(userId),
  };
}

export const GENERIC_CUSTOM_NICHE_RECIPE: RecipeConfig = {
  hook_styles: [
    {
      name: 'Bold curiosity opening',
      pattern: 'Open with a crisp, counter-intuitive observation or vivid scene in the first 3 seconds.',
      examples: [
        'Most people walk right past this every day without noticing.',
        'Here is what actually changes the outcome in the first 10 seconds.',
      ],
    },
  ],
  structure_beats: [
    { name: 'Hook', purpose: 'Stop scroll with a clear premise', share_pct: 15 },
    { name: 'Setup', purpose: 'Establish stakes and concrete detail', share_pct: 25 },
    { name: 'Development', purpose: 'Deliver crisp, visual escalating points', share_pct: 40 },
    { name: 'Payoff', purpose: 'Land a memorable takeaway or twist', share_pct: 20 },
  ],
  pacing: {
    words_per_second: 2.5,
    sentence_length_min: 6,
    sentence_length_max: 16,
    seconds_per_scene: 4.5,
  },
  narrator: {
    persona: 'Clear, engaging storyteller tailored cleanly to the topic',
    tone: 'Confident, grounded, conversational',
    energy_curve: 'Brisk hook -> focused clarity -> memorable final beat',
    pause_map: {
      after_hook_ms: 450,
      after_emotional_line_ms: 500,
      before_reveal_ms: 550,
      final_beat_ms: 600,
    },
  },
  voice_tags: ['conversational', 'clear', 'warm'],
  visual_mood: {
    palette: ['rich warm highlights', 'deep balanced contrast', 'natural tones'],
    lighting: 'Crisp editorial lighting matching the subject matter',
    camera_language: 'Purposeful framing alternating close details and wide context',
    symbolic_motifs: ['concrete subject detail', 'clean motion cues'],
  },
  allowed_styles: [],
  character_required: false,
  max_characters: 2,
  music_mood: 'Subtle modern cinematic underscore',
  caption_style: 'bold_pop',
  motion_defaults: ['slow_zoom_in', 'pan_right', 'slow_zoom_out'],
  ending_types: ['Sharp reflection', 'Unexpected takeaway'],
  forbidden: ['cliche filler', 'empty clickbait without payoff'],
  length_defaults: 60,
};

export function parseCustomNicheSpec(
  raw: string | CustomNicheSpec | null | undefined,
): CustomNicheSpec | null {
  if (!raw) return null;
  if (typeof raw === 'object') {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) return null;
    return {
      name,
      description: typeof raw.description === 'string' ? raw.description.trim() : '',
      parent_niche_id:
        typeof raw.parent_niche_id === 'string' && raw.parent_niche_id.trim()
          ? raw.parent_niche_id.trim()
          : null,
      rationale: typeof raw.rationale === 'string' ? raw.rationale.trim() : undefined,
    };
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CustomNicheSpec>;
    if (!parsed || typeof parsed !== 'object') return null;
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    if (!name) return null;
    return {
      name,
      description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
      parent_niche_id:
        typeof parsed.parent_niche_id === 'string' && parsed.parent_niche_id.trim()
          ? parsed.parent_niche_id.trim()
          : null,
      rationale: typeof parsed.rationale === 'string' ? parsed.rationale.trim() : undefined,
    };
  } catch {
    return null;
  }
}

export function resolveRecipeForProject(
  project: {
    sub_niche_id?: string | null;
    niche_id?: string | null;
    custom_niche_json?: string | null;
  },
  customNicheInput?: CustomNicheSpec | null,
  targetDb: Pick<typeof db, 'prepare'> = db,
): {
  subNiche: { id: string; slug: string; name: string; config_json: string } | undefined;
  customNiche: CustomNicheSpec | null;
  recipe: RecipeConfig | null;
} {
  const customNiche = customNicheInput ?? parseCustomNicheSpec(project.custom_niche_json);

  const subId = (project.sub_niche_id ?? '').trim();
  if (subId) {
    const subNiche = targetDb
      .prepare(
        `SELECT sn.*, r.config_json FROM sub_niches sn
         JOIN recipes r ON r.sub_niche_id = sn.id AND r.active = 1
         WHERE sn.id = ? ORDER BY r.version DESC LIMIT 1`,
      )
      .get(subId) as { id: string; slug: string; name: string; config_json: string } | undefined;
    if (subNiche) {
      return {
        subNiche,
        customNiche,
        recipe: JSON.parse(subNiche.config_json) as RecipeConfig,
      };
    }
  }

  if (customNiche) {
    const parentNicheId = (customNiche.parent_niche_id ?? project.niche_id ?? '').trim();
    if (parentNicheId) {
      const parentSub = targetDb
        .prepare(
          `SELECT sn.id, sn.slug, sn.name, r.config_json
           FROM sub_niches sn
           JOIN recipes r ON r.sub_niche_id = sn.id AND r.active = 1
           WHERE sn.niche_id = ? AND sn.active = 1
           ORDER BY r.version DESC LIMIT 1`,
        )
        .get(parentNicheId) as { id: string; slug: string; name: string; config_json: string } | undefined;
      if (parentSub) {
        return {
          subNiche: {
            id: '',
            slug: 'custom',
            name: customNiche.name,
            config_json: parentSub.config_json,
          },
          customNiche,
          recipe: JSON.parse(parentSub.config_json) as RecipeConfig,
        };
      }
    }

    return {
      subNiche: {
        id: '',
        slug: 'custom',
        name: customNiche.name,
        config_json: JSON.stringify(GENERIC_CUSTOM_NICHE_RECIPE),
      },
      customNiche,
      recipe: GENERIC_CUSTOM_NICHE_RECIPE,
    };
  }

  return { subNiche: undefined, customNiche: null, recipe: null };
}

export interface GenerateReelPipelineDeps {
  moderateTopic?: typeof moderateTopic;
  generateBestHook?: typeof generateBestHook;
  writeNativeScript?: typeof writeNativeScript;
  generateLongFormScript?: typeof generateLongFormScript;
  runRetentionEditor?: typeof runRetentionEditor;
  splitScriptIntoScenes?: typeof splitScriptIntoScenes;
  generateVisualImage?: typeof generateVisualImage;
  synthesizeSceneVoiceWav?: typeof synthesizeSceneVoiceWav;
}

export async function runGenerateReelJob(
  projectId: string,
  jobId: string,
  deps?: GenerateReelPipelineDeps,
) {
  const callModerateTopic = deps?.moderateTopic ?? moderateTopic;
  const callGenerateBestHook = deps?.generateBestHook ?? generateBestHook;
  const callWriteNativeScript = deps?.writeNativeScript ?? writeNativeScript;
  const callGenerateLongFormScript = deps?.generateLongFormScript ?? generateLongFormScript;
  const callRunRetentionEditor = deps?.runRetentionEditor ?? runRetentionEditor;
  const callSplitScriptIntoScenes = deps?.splitScriptIntoScenes ?? splitScriptIntoScenes;
  const callGenerateVisualImage = deps?.generateVisualImage ?? generateVisualImage;
  const callSynthesizeSceneVoiceWav = deps?.synthesizeSceneVoiceWav ?? synthesizeSceneVoiceWav;

  if (activeGenerationJobs.has(jobId)) {
    return;
  }
  activeGenerationJobs.add(jobId);
  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const jobStartedAt = Date.now();
  const heartbeatTimer = setInterval(() => {
    touchJobHeartbeat(jobId);
  }, 20_000);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }
  touchJobHeartbeat(jobId);

  const runner = (async () => {
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
      | {
          id: string;
          user_id: string;
          title: string;
          niche_id: string;
          sub_niche_id: string;
          reel_language: string;
          topic: string;
          style_id: string;
          character_id: string | null;
          character_ids_json?: string | null;
          character_mode?: string | null;
          voice_id: string;
          voice_speed: number;
          music_track_id: string | null;
          caption_preset: string;
          length_tier: LengthTier;
          aspect_ratio?: string | null;
          visual_density?: string | null;
          credits_quoted: number;
          references_json?: string | null;
          generation_state_json?: string | null;
          narration_source?: string | null;
          narration_upload_id?: string | null;
          narration_audio_ref?: string | null;
          narration_duration_ms?: number | null;
          narration_transcript?: string | null;
          narration_word_timings_json?: string | null;
          talking_character_enabled?: number | null;
          lipsync_model?: string | null;
          lipsync_consent_confirmed?: number | null;
          voice_provider?: string | null;
          premium_voice_id?: string | null;
          sfx_enabled?: number | null;
          custom_niche_json?: string | null;
          status: string;
        }
      | undefined;

    if (!project) return;
    const narrationSource: NarrationSource =
      project.narration_source === 'custom'
        ? 'custom'
        : project.narration_source === 'none'
          ? 'none'
          : 'ai';
    const isCustomNarration = narrationSource === 'custom';
    const isNoVoice = narrationSource === 'none';
    if (project.status === 'ready') {
      recordJobEvent(projectId, jobId, 'finish', 'pipeline.step_finish', 'completed', 100, null, {
        projectStatus: 'ready',
      });
      return;
    }

    const existingJob = db.prepare('SELECT status, meta_json FROM jobs WHERE id = ?').get(jobId) as
      | { status: string; meta_json?: string | null }
      | undefined;
    if (!existingJob || existingJob.status === 'completed' || existingJob.status === 'failed' || existingJob.status === 'stopped') {
      return;
    }
    if (existingJob.status === 'stopping' || isUserStopRequested(projectId, jobId)) {
      finalizeUserStoppedJob(projectId, jobId);
      return;
    }

    let jobMeta: {
      credits_reserved?: number;
      resumed_from_stopped?: boolean;
      previous_paid_credits?: number;
    } = {};
    try {
      if (existingJob.meta_json) {
        jobMeta = JSON.parse(existingJob.meta_json);
      }
    } catch {
      jobMeta = {};
    }

    const resumedFromStopped = Boolean(jobMeta.resumed_from_stopped);
    const previousPaidCredits = resumedFromStopped
      ? Math.max(0, Number(jobMeta.previous_paid_credits ?? 0))
      : 0;
    let creditsReserved =
      jobMeta.credits_reserved !== undefined && Number.isFinite(Number(jobMeta.credits_reserved))
        ? Math.max(0, Number(jobMeta.credits_reserved))
        : project.credits_quoted;

    const { subNiche, customNiche, recipe } = resolveRecipeForProject(project);

    const style = db.prepare('SELECT * FROM styles WHERE id = ?').get(project.style_id) as
      | {
          id: string;
          slug: string;
          style_card: string;
          image_cost_multiplier: number;
        }
      | undefined;

    const voice = project.voice_id
      ? (db.prepare('SELECT * FROM voices WHERE id = ?').get(project.voice_id) as
          | {
              id: string;
              tier: VoiceTier;
              prebuilt_gemini_voice: string;
              name: string;
            }
          | undefined)
      : undefined;
    const effectiveVoice = voice ?? {
      id: project.voice_id || '',
      tier: 'standard' as VoiceTier,
      prebuilt_gemini_voice: 'Kore',
      name: 'No voice',
    };

    const pricingSettings = getVideoPricingSettings();
    const premiumVoice =
      !isNoVoice && project.voice_provider === 'eleven_v3' && project.premium_voice_id
        ? getPremiumVoiceById(project.premium_voice_id)
        : undefined;
    const usingElevenV3 = Boolean(!isCustomNarration && !isNoVoice && project.voice_provider === 'eleven_v3' && premiumVoice);
    const sfxEnabled = Boolean(project.sfx_enabled && pricingSettings.sfx_enabled);

    let lang = db.prepare('SELECT * FROM languages WHERE code = ?').get(project.reel_language) as
      | {
          code: string;
          name: string;
        }
      | undefined;

    // Language match requirement: script language must match chosen Eleven v3 voice language
    if (usingElevenV3 && premiumVoice && lang && lang.code.toLowerCase() !== premiumVoice.language_code.toLowerCase()) {
      const targetLang = db
        .prepare('SELECT code, name FROM languages WHERE LOWER(code) = LOWER(?) LIMIT 1')
        .get(premiumVoice.language_code) as { code: string; name: string } | undefined;
      if (targetLang) {
        lang = targetLang;
        db.prepare('UPDATE projects SET reel_language = ?, updated_at = ? WHERE id = ?').run(
          targetLang.code,
          new Date().toISOString(),
          projectId,
        );
      } else {
        lang = {
          code: premiumVoice.language_code,
          name: premiumVoice.label || premiumVoice.language_code,
        };
      }
    }

    if (!subNiche || !recipe || !style || (!isNoVoice && !voice) || !lang) {
      if (creditsReserved > 0 && !hasJobSettlementOrRefund(projectId, jobId)) {
        refundCreditsToOriginalLots({
          userId: project.user_id,
          amount: creditsReserved,
          projectId,
          jobId,
          meta: { reason: 'missing_catalog_entity' },
        });
      }
      recordJobEvent(projectId, jobId, 'validate', 'pipeline.errorGeneric', 'failed', 0, 'pipeline.errorGeneric', {
        projectStatus: 'failed',
      });
      if (!resumedFromStopped) {
        db.prepare('UPDATE projects SET status = ?, credits_final = 0, updated_at = ? WHERE id = ?').run(
          'failed',
          new Date().toISOString(),
          projectId,
        );
      } else {
        db.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?').run(
          'failed',
          new Date().toISOString(),
          projectId,
        );
      }
      return;
    }

    let state = readGenerationState(project.generation_state_json);
    let geminiCallCount = 0;

    const logUsages = (step: string, usages: TokenUsage[]) => {
      for (const u of usages) {
        geminiCallCount += 1;
        logCost(projectId, 'gemini', u.model, step, u.totalTokens, estimateTextTokenCostUsd(u));
      }
    };

    try {
      // 1. Validate
      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }
      recordJobEvent(projectId, jobId, 'validate', 'pipeline.step_validate', 'running', 8);

      const effectiveParentNicheId = project.niche_id || customNiche?.parent_niche_id || '';
      const isPsychOrHorror =
        effectiveParentNicheId === 'niche_psych' || effectiveParentNicheId === 'niche_horror';
      const aspectRatio = normalizeAspectRatio(project.aspect_ratio);
      const visualDensity = normalizeVisualDensity(project.visual_density);
      const sceneCount = getSceneCountForDuration(project.length_tier, visualDensity);
      const refData = await loadProjectReferenceData(project.user_id, project.references_json, true);
      const refContext = refData.referenceContext || undefined;

      // 2. Moderate (checkpointed)
      if (!state.moderated) {
        if (isUserStopRequested(projectId, jobId)) {
          finalizeUserStoppedJob(projectId, jobId);
          return;
        }
        const stepStart = Date.now();
        recordJobEvent(projectId, jobId, 'moderate', 'pipeline.step_moderate', 'running', 14);
        const moderationInput = isCustomNarration
          ? [project.topic, (project.narration_transcript || '').slice(0, 600)]
              .filter(Boolean)
              .join(' — ')
          : project.topic;
        const mod = await callModerateTopic(moderationInput, subNiche.slug, controller.signal);
        logPipelineTiming({
          projectId,
          jobId,
          step: 'moderate',
          queueWaitMs: 0,
          apiMs: Date.now() - stepStart,
          uploadMs: 0,
          totalMs: Date.now() - stepStart,
        });
        logUsages('moderate', [mod.usage]);

        if (mod.decision === 'refuse') {
          if (creditsReserved > 0 && !hasJobSettlementOrRefund(projectId, jobId)) {
            refundCreditsToOriginalLots({
              userId: project.user_id,
              amount: creditsReserved,
              projectId,
              jobId,
              meta: { reason: mod.reasonKey },
            });
            creditsReserved = 0;
          }
          recordJobEvent(projectId, jobId, 'moderate', mod.reasonKey, 'failed', 14, mod.reasonKey, {
            projectStatus: 'failed',
          });
          db.prepare('UPDATE projects SET status = ?, credits_final = ?, updated_at = ? WHERE id = ?').run(
            'failed',
            previousPaidCredits,
            new Date().toISOString(),
            projectId,
          );
          await dispatchJobCompletionNotification({
            userId: project.user_id,
            projectId,
            projectTitle: project.title,
            jobId,
            jobType: 'generate_reel',
            status: 'failed',
            errorKey: mod.reasonKey,
          });
          return;
        }
        state = saveGenerationState(projectId, { moderated: true });
      }

      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }
      if (!isProjectStillActive(projectId)) return;

      // 3-5. Hooks, Script, and Retention Editor (skipped for custom narration)
      let finalScript = isCustomNarration
        ? (project.narration_transcript || '').trim()
        : (state.finalScript ?? '');

      if (!isCustomNarration) {
        let bestHook = state.hook ?? '';
        if (!bestHook) {
          const stepStart = Date.now();
          recordJobEvent(projectId, jobId, 'hooks', 'pipeline.step_hooks', 'running', 24);
          const customNichePrompt = customNiche
            ? { name: customNiche.name, description: customNiche.description }
            : null;
          const hookResult = await callGenerateBestHook({
            topic: project.topic,
            subNicheName: subNiche.name,
            languageName: lang.name,
            recipe,
            customNiche: customNichePrompt,
            referenceContext: refContext,
            abortSignal: controller.signal,
          });
          logPipelineTiming({
            projectId,
            jobId,
            step: 'hooks',
            queueWaitMs: 0,
            apiMs: Date.now() - stepStart,
            uploadMs: 0,
            totalMs: Date.now() - stepStart,
          });
          logUsages('hooks', hookResult.usage);
          bestHook = hookResult.bestHook;
          state = saveGenerationState(projectId, { hook: bestHook });
        }

        if (isUserStopRequested(projectId, jobId)) {
          finalizeUserStoppedJob(projectId, jobId);
          return;
        }

        let generatedScript = state.rawScript ?? '';
        if (!generatedScript) {
          const stepStart = Date.now();
          recordJobEvent(projectId, jobId, 'script', 'pipeline.step_script', 'running', 36);
          const customNichePrompt = customNiche
            ? { name: customNiche.name, description: customNiche.description }
            : null;
          if (project.length_tier > LONG_SCRIPT_THRESHOLD_S) {
            const longForm = await callGenerateLongFormScript({
              hook: bestHook,
              topic: project.topic,
              durationSeconds: project.length_tier,
              languageName: lang.name,
              recipe,
              customNiche: customNichePrompt,
              aspectRatio,
              referenceContext: refContext,
              abortSignal: controller.signal,
            });
            generatedScript = longForm.script;
            logUsages('long_form_script', longForm.usage);
          } else {
            const scriptResult = await callWriteNativeScript({
              hook: bestHook,
              topic: project.topic,
              durationSeconds: project.length_tier,
              languageName: lang.name,
              recipe,
              customNiche: customNichePrompt,
              aspectRatio,
              visualDensity,
              referenceContext: refContext,
              abortSignal: controller.signal,
            });
            generatedScript = scriptResult.script;
            logUsages('script', [scriptResult.usage]);
          }
          logPipelineTiming({
            projectId,
            jobId,
            step: 'script',
            queueWaitMs: 0,
            apiMs: Date.now() - stepStart,
            uploadMs: 0,
            totalMs: Date.now() - stepStart,
          });
          state = saveGenerationState(projectId, { rawScript: generatedScript });
        }

        if (isUserStopRequested(projectId, jobId)) {
          finalizeUserStoppedJob(projectId, jobId);
          return;
        }

        if (!finalScript) {
          const stepStart = Date.now();
          recordJobEvent(projectId, jobId, 'editor', 'pipeline.step_editor', 'running', 48);
          if (project.length_tier <= LONG_SCRIPT_THRESHOLD_S) {
            const edited = await callRunRetentionEditor({
              script: generatedScript,
              languageName: lang.name,
              recipe,
              durationSeconds: project.length_tier,
              visualDensity,
              abortSignal: controller.signal,
            });
            finalScript = edited.script || generatedScript;
            logUsages('editor', edited.usage);
            logPipelineTiming({
              projectId,
              jobId,
              step: 'editor',
              queueWaitMs: 0,
              apiMs: Date.now() - stepStart,
              uploadMs: 0,
              totalMs: Date.now() - stepStart,
            });
          } else {
            finalScript = generatedScript;
          }
          state = saveGenerationState(projectId, { finalScript });
        }

        if (isUserStopRequested(projectId, jobId)) {
          finalizeUserStoppedJob(projectId, jobId);
          return;
        }
      }

      const keyScenesShare = getKeyScenesCharacterShare();
      const {
        characters: projectCharacters,
        characterReferences,
        characterMode,
      } = await loadProjectCharactersAndRefs(project);
      const styleReferences = await loadStyleReferenceBuffers(style.id);

      // 6. Scene Split (checkpointed & resumable — never overwrites already-created scenes on restart!)
      type DbSceneRecord = {
        id: string;
        idx: number;
        narration_text: string;
        delivery_tags_json: string;
        pause_after_ms: number;
        image_prompt: string;
        image_url: string;
        audio_url: string | null;
        duration_ms: number;
        status: string;
        voice_status?: string;
        features_character?: number;
        lipsync_video_ref?: string | null;
        lipsync_status?: string | null;
        lipsync_duration_s?: number | null;
      };

      let existingScenes = db
        .prepare('SELECT * FROM scenes WHERE project_id = ? ORDER BY idx ASC')
        .all(projectId) as DbSceneRecord[];

      if (!state.scenesCreated || existingScenes.length === 0) {
        if (isUserStopRequested(projectId, jobId)) {
          finalizeUserStoppedJob(projectId, jobId);
          return;
        }
        const stepStart = Date.now();
        recordJobEvent(projectId, jobId, 'scenes', 'pipeline.step_scenes', 'running', 56);

        const defaultNoiseIntensity = isPsychOrHorror ? 42 : 20;
        const defaultNoiseAtmosphere = isPsychOrHorror ? 52 : 25;
        const defaultNoiseOpacity = isPsychOrHorror ? 38 : 20;
        const defaultShakeIntensity = isPsychOrHorror ? 36 : 24;

        if (isCustomNarration) {
          let wordTimings: WordTimestamp[] = [];
          try {
            const parsedWords = project.narration_word_timings_json
              ? JSON.parse(project.narration_word_timings_json)
              : [];
            if (Array.isArray(parsedWords)) wordTimings = parsedWords;
          } catch {
            wordTimings = [];
          }

          const totalDurationMs = Math.max(
            1500,
            Number(project.narration_duration_ms || project.length_tier * 1000),
          );
          const segments = splitTimedTranscriptIntoScenes({
            words: wordTimings,
            transcript: finalScript || project.topic,
            durationMs: totalDurationMs,
            visualDensity,
          });

          const visualPlan = await generateVisualsForCustomScenes({
            topic: project.topic,
            scenes: segments.map((seg) => ({
              idx: seg.idx,
              narration_text: seg.narration_text,
              duration_ms: seg.duration_ms,
            })),
            aspectRatio,
            styleCard: style.style_card,
            characters: projectCharacters.map((c) => ({
              name: c.name,
              description_card: c.description_card,
            })),
            characterMode,
            keyScenesShare,
            isHorror: subNiche.slug === 'midnight-mystery' || effectiveParentNicheId === 'niche_horror',
            isPsychology: effectiveParentNicheId === 'niche_psych',
            recipe,
            referenceContext: refContext,
            abortSignal: controller.signal,
          });
          logUsages('scene_split', visualPlan.usage);
          logPipelineTiming({
            projectId,
            jobId,
            step: 'scenes',
            queueWaitMs: 0,
            apiMs: Date.now() - stepStart,
            uploadMs: 0,
            totalMs: Date.now() - stepStart,
          });

          if (isUserStopRequested(projectId, jobId)) {
            finalizeUserStoppedJob(projectId, jobId);
            return;
          }
          if (!isProjectStillActive(projectId)) return;

          const audioRef = (project.narration_audio_ref || '').trim();
          const parsedAudioRef = parseStorageRef(audioRef);
          if (!parsedAudioRef) {
            throw Object.assign(new Error('CUSTOM_NARRATION_AUDIO_MISSING'), {
              errorKey: 'uploads.failed',
            });
          }
          const masterAudioBuf = await downloadBufferFromStorage(
            parsedAudioRef.bucket,
            parsedAudioRef.path,
          );
          if (!masterAudioBuf || masterAudioBuf.length === 0) {
            throw Object.assign(new Error('CUSTOM_NARRATION_AUDIO_MISSING'), {
              errorKey: 'uploads.failed',
            });
          }
          const audioExt = path.extname(parsedAudioRef.path) || '.mp3';
          const slicedWavs = await sliceAudioIntoSceneWavs({
            audioBuffer: masterAudioBuf,
            audioExt,
            segments,
          });

          const sceneIds = segments.map(() => crypto.randomUUID());
          const audioRefs = await mapWithConcurrency(
            segments,
            6,
            async (seg, idx) => {
              const wavBuf = slicedWavs.get(seg.idx);
              if (!wavBuf || wavBuf.length < 44) {
                throw Object.assign(new Error(`CUSTOM_NARRATION_SLICE_EMPTY_${seg.idx}`), {
                  errorKey: 'uploads.failed',
                });
              }
              return await saveGeneratedAudioToStorage(
                `projects/${projectId}/voice_${sceneIds[idx]}.wav`,
                wavBuf,
              );
            },
            () => isUserStopRequested(projectId, jobId),
          );

          if (isUserStopRequested(projectId, jobId)) {
            finalizeUserStoppedJob(projectId, jobId);
            return;
          }

          if (existingScenes.length > 0) {
            await deleteStorageObjects(
              existingScenes.flatMap((s) => [s.image_url, s.audio_url, s.lipsync_video_ref]),
            );
            db.prepare('DELETE FROM scenes WHERE project_id = ?').run(projectId);
          }

          const visualByIdx = new Map(visualPlan.scenes.map((v) => [v.idx, v]));
          const projectLipSyncModel = normalizeLipSyncModelId(project.lipsync_model);
          const talkingEnabledOnProject =
            Boolean(project.talking_character_enabled) &&
            Boolean(project.lipsync_consent_confirmed) &&
            projectCharacters.length > 0 &&
            characterMode !== 'off';
          const insertCustomScene = db.prepare(`
            INSERT INTO scenes (
              id, project_id, idx, narration_text, delivery_tags_json, pause_after_ms,
              image_prompt, image_url, motion_preset, transition_preset, on_screen_text,
              audio_url, audio_start_ms, audio_end_ms, word_timings_json,
              duration_ms, noise_intensity, noise_atmosphere, noise_opacity, shake_intensity,
              features_character, voice_outdated, voice_status, status,
              lipsync_status, lipsync_model
            )
            VALUES (?, ?, ?, ?, '[]', ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ready', 'pending', ?, ?)
          `);

          const insertCustomTx = db.transaction(() => {
            segments.forEach((seg, i) => {
              const sid = sceneIds[i];
              const vis = visualByIdx.get(seg.idx);
              const featuresChar =
                Boolean(vis?.features_character) && projectCharacters.length > 0 && characterMode !== 'off';
              const initialLipStatus = talkingEnabledOnProject && featuresChar ? 'queued' : 'off';
              insertCustomScene.run(
                sid,
                projectId,
                seg.idx,
                seg.narration_text,
                seg.pause_after_ms,
                vis?.image_prompt || `${seg.narration_text}. ${style.style_card}`,
                vis?.motion_preset || 'slow_zoom_in',
                vis?.transition_preset || 'crossfade',
                vis?.on_screen_text || seg.narration_text.split(/\s+/).slice(0, 3).join(' '),
                audioRefs[i],
                seg.audio_start_ms,
                seg.audio_end_ms,
                JSON.stringify(seg.word_timings),
                seg.duration_ms,
                defaultNoiseIntensity,
                defaultNoiseAtmosphere,
                defaultNoiseOpacity,
                defaultShakeIntensity,
                featuresChar ? 1 : 0,
                initialLipStatus,
                initialLipStatus === 'queued' ? projectLipSyncModel : null,
              );
            });
          });
          insertCustomTx();

          if (
            visualPlan.title &&
            (!project.title ||
              project.title.trim() === project.topic.trim().slice(0, 60) ||
              project.title.trim() === (project.narration_transcript || '').trim().slice(0, 60))
          ) {
            db.prepare('UPDATE projects SET title = ?, updated_at = ? WHERE id = ?').run(
              visualPlan.title.slice(0, 120),
              new Date().toISOString(),
              projectId,
            );
          }
        } else {
          const split = await callSplitScriptIntoScenes({
            script: finalScript,
            sceneCount,
            aspectRatio,
            styleCard: style.style_card,
            characters: projectCharacters.map((c) => ({
              name: c.name,
              description_card: c.description_card,
            })),
            characterMode,
            keyScenesShare,
            isHorror: subNiche.slug === 'midnight-mystery' || effectiveParentNicheId === 'niche_horror',
            isPsychology: effectiveParentNicheId === 'niche_psych',
            recipe,
            referenceContext: refContext,
            abortSignal: controller.signal,
          });
          logPipelineTiming({
            projectId,
            jobId,
            step: 'scenes',
            queueWaitMs: 0,
            apiMs: Date.now() - stepStart,
            uploadMs: 0,
            totalMs: Date.now() - stepStart,
          });
          logUsages('scene_split', split.usage);

          if (isUserStopRequested(projectId, jobId)) {
            finalizeUserStoppedJob(projectId, jobId);
            return;
          }
          if (!isProjectStillActive(projectId)) return;

          if (existingScenes.length > 0) {
            await deleteStorageObjects(
              existingScenes.flatMap((s) => [s.image_url, s.audio_url, s.lipsync_video_ref]),
            );
            db.prepare('DELETE FROM scenes WHERE project_id = ?').run(projectId);
          }

          const projectLipSyncModel = normalizeLipSyncModelId(project.lipsync_model);
          const talkingEnabledOnProject =
            !isNoVoice &&
            Boolean(project.talking_character_enabled) &&
            Boolean(project.lipsync_consent_confirmed) &&
            projectCharacters.length > 0 &&
            characterMode !== 'off';

          const plannedNoVoiceDurationsMs = isNoVoice
            ? allocatePlannedSceneDurationsMs(
                split.scenes.map((sc) => sc.narration_text.split(/\s+/).filter(Boolean).length),
                split.scenes.map((sc) => sc.pause_after_ms),
                project.length_tier,
              )
            : null;
          const initialSceneVoiceStatus = isNoVoice ? 'none' : 'pending';

          const insertScene = db.prepare(`
            INSERT INTO scenes (
              id, project_id, idx, narration_text, delivery_tags_json, pause_after_ms,
              image_prompt, image_url, motion_preset, transition_preset, on_screen_text,
              audio_url, duration_ms, noise_intensity, noise_atmosphere, noise_opacity, shake_intensity,
              features_character, voice_outdated, voice_status, status,
              lipsync_status, lipsync_model
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 0, ?, 'pending', ?, ?)
          `);

          const insertAllTx = db.transaction(() => {
            split.scenes.forEach((sc, idx) => {
              const sid = crypto.randomUUID();
              const featuresChar =
                Boolean(sc.features_character) && projectCharacters.length > 0 && characterMode !== 'off';
              const initialLipStatus = talkingEnabledOnProject && featuresChar ? 'queued' : 'off';
              const sceneDurationMs = plannedNoVoiceDurationsMs
                ? plannedNoVoiceDurationsMs[idx]
                : Math.round((sc.narration_text.split(/\s+/).length / 2.3) * 1000) + sc.pause_after_ms;
              insertScene.run(
                sid,
                projectId,
                idx,
                sc.narration_text,
                JSON.stringify(sc.delivery_tags),
                sc.pause_after_ms,
                sc.image_prompt,
                sc.motion_preset,
                sc.transition_preset,
                sc.on_screen_text,
                sceneDurationMs,
                defaultNoiseIntensity,
                defaultNoiseAtmosphere,
                defaultNoiseOpacity,
                defaultShakeIntensity,
                featuresChar ? 1 : 0,
                initialSceneVoiceStatus,
                initialLipStatus,
                initialLipStatus === 'queued' ? projectLipSyncModel : null,
              );
            });
          });
          insertAllTx();

          if (split.title && (!project.title || project.title.trim() === project.topic.trim().slice(0, 60))) {
            db.prepare('UPDATE projects SET title = ?, updated_at = ? WHERE id = ?').run(
              split.title.slice(0, 120),
              new Date().toISOString(),
              projectId,
            );
          }
        }

        state = saveGenerationState(projectId, { scenesCreated: true });
        existingScenes = db
          .prepare('SELECT * FROM scenes WHERE project_id = ? ORDER BY idx ASC')
          .all(projectId) as DbSceneRecord[];
      }

      const totalScenes = existingScenes.length;
      if (totalScenes === 0) {
        throw Object.assign(new Error('SCENE_SPLIT_INVALID'), { errorKey: 'pipeline.errorSceneSplitFailed' });
      }

      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }

      // 7 & 8. Scene Visuals + Voiceover in PARALLEL via Global Adaptive Limiter
      const pendingVisualScenes = existingScenes.filter(
        (sc) => !sc.image_url || sc.status !== 'ready',
      );
      const pendingVoiceScenes = isNoVoice
        ? []
        : existingScenes.filter((sc) => !sc.audio_url || sc.voice_status !== 'ready');

      let completedVisuals = totalScenes - pendingVisualScenes.length;
      let completedVoice = isNoVoice ? 0 : totalScenes - pendingVoiceScenes.length;
      const totalCombinedUnits = isNoVoice ? totalScenes : totalScenes * 2;
      const pendingCombinedTotal = pendingVisualScenes.length + pendingVoiceScenes.length;
      let combinedRunFinished = 0;
      const parallelStartMs = Date.now();

      const computeParallelProgressPct = () =>
        Math.round(58 + ((completedVisuals + completedVoice) / Math.max(1, totalCombinedUnits)) * 34);

      const computeParallelEtaSeconds = () => {
        const remaining = Math.max(0, pendingCombinedTotal - combinedRunFinished);
        if (remaining <= 0) return 0;
        const avgMs = (Date.now() - parallelStartMs) / Math.max(1, combinedRunFinished);
        return Math.max(1, Math.round((remaining * avgMs) / 1000));
      };

      recordJobEvent(
        projectId,
        jobId,
        'visuals',
        isNoVoice ? 'pipeline.step_visuals' : 'pipeline.step_visuals_and_voice',
        'running',
        computeParallelProgressPct(),
        null,
        {
          completedUnits: completedVisuals + completedVoice,
          totalUnits: totalCombinedUnits,
        },
      );

      let lastImageError: unknown = null;
      let lastTtsError: unknown = null;

      const runVisualsPhase = async () => {
        const imageWorkerCap = Math.max(12, getImageConcurrency() * 2);
        await mapWithConcurrency(
          pendingVisualScenes,
          imageWorkerCap,
          async (sc) => {
            if (isUserStopRequested(projectId, jobId) || !isProjectStillActive(projectId)) return;
            const sceneStart = Date.now();
            let totalQueueWaitMs = 0;
            let lastApiMs = 0;
            let lastUploadMs = 0;
            let cacheHit = false;
            let sceneFailed = false;
            let aborted = false;
            const useCharacterRefs = Boolean(sc.features_character) && characterReferences.length > 0;

            try {
              const imgRes = await withSceneRetry(
                async (attempt) => {
                  if (isUserStopRequested(projectId, jobId)) {
                    throw createJobAbortError();
                  }
                  db.prepare('UPDATE scenes SET image_attempts = ? WHERE id = ?').run(attempt, sc.id);
                  const { result, queueWaitMs } = await globalAiLimiter.run(
                    'image',
                    async () => {
                      return await callGenerateVisualImage({
                        prompt: sc.image_prompt,
                        kind: 'scene_image',
                        aspectRatio,
                        storagePrefix: `projects/${projectId}/scenes`,
                        styleCard: style.style_card,
                        styleReferences,
                        characterReferences: useCharacterRefs ? characterReferences : undefined,
                        visualReferences: refData.visualReferences,
                        maxRetries: 0,
                        rateLimitLane: 'image',
                        abortSignal: controller.signal,
                      });
                    },
                    controller.signal,
                  );
                  totalQueueWaitMs += queueWaitMs;
                  return result;
                },
                3,
                controller.signal,
              );

              lastApiMs = imgRes.timings.apiMs;
              lastUploadMs = imgRes.timings.uploadMs;
              cacheHit = imgRes.cacheHit;

              if (!imgRes.cacheHit) {
                geminiCallCount += 1;
                logCost(projectId, 'gemini', IMAGE_GEN_MODEL, 'scene_image', 1, 0.02);
              }

              // Keep already-generated image asset even if stop was triggered right after upload
              db.prepare("UPDATE scenes SET image_url = ?, status = 'ready', last_error = NULL WHERE id = ?").run(
                imgRes.storageRef,
                sc.id,
              );
              if (sc.idx === 0) {
                db.prepare('UPDATE projects SET thumbnail_url = ?, updated_at = ? WHERE id = ?').run(
                  imgRes.storageRef,
                  new Date().toISOString(),
                  projectId,
                );
              }
            } catch (imgErr) {
              if (isUserStopRequested(projectId, jobId) || isCallerAbortError(imgErr, controller.signal)) {
                aborted = true;
                return;
              }
              sceneFailed = true;
              lastImageError = imgErr;
              const classified = classifyGeminiError(imgErr, 'image');
              console.error(`[pipeline] scene ${sc.idx} image generation failed after retries:`, imgErr);
              db.prepare("UPDATE scenes SET image_url = '', status = 'failed', last_error = ? WHERE id = ?").run(
                classified.errorKey,
                sc.id,
              );
            } finally {
              if (!aborted) {
                completedVisuals += 1;
                combinedRunFinished += 1;
                logPipelineTiming({
                  projectId,
                  jobId,
                  step: 'scene_image',
                  sceneIdx: sc.idx,
                  queueWaitMs: totalQueueWaitMs,
                  apiMs: lastApiMs,
                  uploadMs: lastUploadMs,
                  totalMs: Date.now() - sceneStart,
                  cacheHit,
                });
                if (!isUserStopRequested(projectId, jobId)) {
                  const stepName = completedVisuals >= totalScenes && completedVoice < totalScenes ? 'voice' : 'visuals';
                  recordJobEvent(
                    projectId,
                    jobId,
                    stepName,
                    'pipeline.step_visuals_and_voice',
                    'running',
                    computeParallelProgressPct(),
                    null,
                    {
                      completedUnits: completedVisuals + completedVoice,
                      totalUnits: totalCombinedUnits,
                      etaSeconds: computeParallelEtaSeconds(),
                      recordEvent: false,
                      sceneId: sc.id,
                      sceneIdx: sc.idx,
                      mediaKind: 'image',
                      sceneStatus: sceneFailed ? 'failed' : 'ready',
                    },
                  );
                }
              }
            }
          },
          () => isUserStopRequested(projectId, jobId),
        );
      };

      const estimatedTotalChars = estimateNarrationCharacters(project.length_tier, visualDensity);
      const sceneEstCharBudget = Math.max(40, Math.round(estimatedTotalChars / Math.max(1, totalScenes)));
      const elevenV3SceneStats = new Map<
        string,
        { charsBilled: number; durationSec: number; ledgerId: string | null; fallback: boolean }
      >();

      const runVoiceoverPhase = async () => {
        if (isNoVoice || pendingVoiceScenes.length === 0) return;
        const voiceWorkerCap = Math.max(12, getVoiceConcurrency() * 2);
        await mapWithConcurrency(
          pendingVoiceScenes,
          voiceWorkerCap,
          async (sc) => {
            if (isUserStopRequested(projectId, jobId) || !isProjectStillActive(projectId)) return;
            const sceneStart = Date.now();
            let totalQueueWaitMs = 0;
            let apiMs = 0;
            let uploadMs = 0;
            let voiceFailed = false;
            let aborted = false;

            let tags: string[] = [];
            try {
              tags = JSON.parse(sc.delivery_tags_json || '[]') as string[];
            } catch {
              tags = [];
            }
            const stylePrompt = `${recipe.narrator.tone}. ${tags.join(' ')}`.trim();

            try {
              if (usingElevenV3 && premiumVoice) {
                let textToSynthesize = sc.narration_text.trim();
                const maxBeforeShorten = Math.floor(sceneEstCharBudget * 1.15);
                if (textToSynthesize.length > maxBeforeShorten) {
                  const shortened = shortenNarrationToCharBudget(textToSynthesize, maxBeforeShorten);
                  if (shortened && shortened !== textToSynthesize) {
                    textToSynthesize = shortened;
                    db.prepare('UPDATE scenes SET narration_text = ? WHERE id = ?').run(
                      textToSynthesize,
                      sc.id,
                    );
                  }
                }

                try {
                  const synth = await withSceneRetry(
                    async (attempt) => {
                      if (isUserStopRequested(projectId, jobId)) {
                        throw createJobAbortError();
                      }
                      db.prepare('UPDATE scenes SET voice_attempts = ? WHERE id = ?').run(attempt, sc.id);
                      const ttsStart = Date.now();
                      const out = await defaultElevenV3VoiceProvider.synthesize({
                        text: textToSynthesize,
                        providerVoiceId: premiumVoice.fal_voice,
                        languageCode: premiumVoice.language_code,
                        speed: project.voice_speed,
                        abortSignal: controller.signal,
                      });
                      apiMs = Date.now() - ttsStart;
                      return out;
                    },
                    2,
                    controller.signal,
                  );

                  if (isUserStopRequested(projectId, jobId)) {
                    throw createJobAbortError();
                  }

                  const uploadStart = Date.now();
                  const audioRef = await saveGeneratedAudioToStorage(
                    `projects/${projectId}/voice_${sc.id}.wav`,
                    synth.wavBuffer,
                  );
                  uploadMs = Date.now() - uploadStart;
                  const totalDurationMs = synth.durationMs + sc.pause_after_ms;

                  db.prepare(
                    `UPDATE scenes
                     SET audio_url = ?,
                         word_timings_json = ?,
                         duration_ms = ?,
                         voice_outdated = 0,
                         voice_status = 'ready',
                         voice_fallback_from = NULL,
                         last_error = NULL
                     WHERE id = ?`,
                  ).run(
                    audioRef,
                    synth.wordTimings ? JSON.stringify(synth.wordTimings) : null,
                    totalDurationMs,
                    sc.id,
                  );

                  const sceneCreditsCharged = calculateElevenV3Credits({
                    characters: synth.charactersBilled,
                    settings: pricingSettings,
                  }).credits;
                  const ledgerRow = recordVideoCostLedgerEntry({
                    project_id: projectId,
                    user_id: project.user_id,
                    tier: 'eleven_v3',
                    model: ELEVEN_V3_ENDPOINT_ID,
                    kind: 'voice_eleven_v3',
                    billed_seconds: Math.max(1, Math.round(synth.durationMs / 1000)),
                    estimated_wholesale_usd: synth.estimatedWholesaleUsd,
                    credits_charged: sceneCreditsCharged,
                  });

                  elevenV3SceneStats.set(sc.id, {
                    charsBilled: synth.charactersBilled,
                    durationSec: Math.max(0.5, synth.durationMs / 1000),
                    ledgerId: ledgerRow.id,
                    fallback: false,
                  });
                  return;
                } catch (elevenErr) {
                  if (
                    isUserStopRequested(projectId, jobId) ||
                    isCallerAbortError(elevenErr, controller.signal)
                  ) {
                    throw elevenErr;
                  }
                  console.warn(
                    `[pipeline] scene ${sc.idx} Eleven v3 failed after retries, falling back to Gemini:`,
                    elevenErr,
                  );
                  const fallbackSynth = await withSceneRetry(
                    async () => {
                      if (isUserStopRequested(projectId, jobId)) {
                        throw createJobAbortError();
                      }
                      const { result, queueWaitMs } = await globalAiLimiter.run(
                        'voice',
                        async () => {
                          const ttsStart = Date.now();
                          const out = await callSynthesizeSceneVoiceWav({
                            text: textToSynthesize,
                            prebuiltVoiceName: effectiveVoice.prebuilt_gemini_voice,
                            narratorStyle: stylePrompt,
                            voiceSpeed: project.voice_speed,
                            maxRetries: 0,
                            rateLimitLane: 'voice',
                            abortSignal: controller.signal,
                          });
                          apiMs = Date.now() - ttsStart;
                          return out;
                        },
                        controller.signal,
                      );
                      totalQueueWaitMs += queueWaitMs;
                      return result;
                    },
                    2,
                    controller.signal,
                  );

                  if (isUserStopRequested(projectId, jobId)) {
                    throw createJobAbortError();
                  }

                  geminiCallCount += 1;
                  const uploadStart = Date.now();
                  const audioRef = await saveGeneratedAudioToStorage(
                    `projects/${projectId}/voice_${sc.id}.wav`,
                    fallbackSynth.wavBuffer,
                  );
                  uploadMs = Date.now() - uploadStart;
                  const totalDurationMs = fallbackSynth.durationMs + sc.pause_after_ms;

                  db.prepare(
                    `UPDATE scenes
                     SET audio_url = ?,
                         word_timings_json = NULL,
                         duration_ms = ?,
                         voice_outdated = 0,
                         voice_status = 'ready',
                         voice_fallback_from = ?,
                         last_error = NULL
                     WHERE id = ?`,
                  ).run(audioRef, totalDurationMs, premiumVoice.id, sc.id);

                  logCost(
                    projectId,
                    'gemini',
                    'gemini-3.8-flash-lite-tts',
                    'voice_fallback',
                    fallbackSynth.characters,
                    (fallbackSynth.characters / 1000) * 0.004,
                  );

                  const sceneQuotedCredits = calculateElevenV3Credits({
                    characters: sceneEstCharBudget,
                    settings: pricingSettings,
                  }).credits;
                  const fallbackCredits = Math.ceil(
                    Math.max(1, fallbackSynth.durationMs / 1000) * (prices.voice_standard_per_sec ?? 0.3),
                  );
                  const priceDiff = Math.max(0, sceneQuotedCredits - fallbackCredits);

                  recordVideoCostLedgerEntry({
                    project_id: projectId,
                    user_id: project.user_id,
                    tier: 'eleven_v3',
                    model: ELEVEN_V3_ENDPOINT_ID,
                    kind: 'voice_eleven_v3',
                    billed_seconds: Math.max(1, Math.round(fallbackSynth.durationMs / 1000)),
                    estimated_wholesale_usd: 0,
                    credits_charged: fallbackCredits,
                    credits_refunded: priceDiff,
                    status: 'recorded',
                  });

                  elevenV3SceneStats.set(sc.id, {
                    charsBilled: textToSynthesize.length,
                    durationSec: Math.max(0.5, fallbackSynth.durationMs / 1000),
                    ledgerId: null,
                    fallback: true,
                  });
                  return;
                }
              }

              const synth = await withSceneRetry(
                async (attempt) => {
                  if (isUserStopRequested(projectId, jobId)) {
                    throw createJobAbortError();
                  }
                  db.prepare('UPDATE scenes SET voice_attempts = ? WHERE id = ?').run(attempt, sc.id);
                  const { result, queueWaitMs } = await globalAiLimiter.run(
                    'voice',
                    async () => {
                      const ttsStart = Date.now();
                      const out = await callSynthesizeSceneVoiceWav({
                        text: sc.narration_text,
                        prebuiltVoiceName: effectiveVoice.prebuilt_gemini_voice,
                        narratorStyle: stylePrompt,
                        voiceSpeed: project.voice_speed,
                        maxRetries: 0,
                        rateLimitLane: 'voice',
                        abortSignal: controller.signal,
                      });
                      apiMs = Date.now() - ttsStart;
                      return out;
                    },
                    controller.signal,
                  );
                  totalQueueWaitMs += queueWaitMs;
                  return result;
                },
                3,
                controller.signal,
              );

              if (isUserStopRequested(projectId, jobId)) {
                throw createJobAbortError();
              }

              geminiCallCount += 1;
              const uploadStart = Date.now();
              const audioRef = await saveGeneratedAudioToStorage(
                `projects/${projectId}/voice_${sc.id}.wav`,
                synth.wavBuffer,
              );
              uploadMs = Date.now() - uploadStart;
              const totalDurationMs = synth.durationMs + sc.pause_after_ms;

              db.prepare(
                "UPDATE scenes SET audio_url = ?, duration_ms = ?, voice_outdated = 0, voice_status = 'ready', voice_fallback_from = NULL, last_error = NULL WHERE id = ?",
              ).run(audioRef, totalDurationMs, sc.id);

              logCost(
                projectId,
                'gemini',
                'gemini-3.8-flash-lite-tts',
                'voice',
                synth.characters,
                (synth.characters / 1000) * 0.004,
              );
            } catch (ttsErr) {
              if (isUserStopRequested(projectId, jobId) || isCallerAbortError(ttsErr, controller.signal)) {
                aborted = true;
                return;
              }
              voiceFailed = true;
              lastTtsError = ttsErr;
              const classified = classifyGeminiError(ttsErr, 'tts');
              console.error(`[pipeline] scene ${sc.idx} TTS failed after retries:`, ttsErr);
              db.prepare("UPDATE scenes SET voice_status = 'failed', last_error = ? WHERE id = ?").run(
                classified.errorKey,
                sc.id,
              );
            } finally {
              if (!aborted) {
                completedVoice += 1;
                combinedRunFinished += 1;
                logPipelineTiming({
                  projectId,
                  jobId,
                  step: 'scene_voice',
                  sceneIdx: sc.idx,
                  queueWaitMs: totalQueueWaitMs,
                  apiMs,
                  uploadMs,
                  totalMs: Date.now() - sceneStart,
                });
                if (!isUserStopRequested(projectId, jobId)) {
                  const stepName = completedVoice >= totalScenes && completedVisuals < totalScenes ? 'visuals' : 'voice';
                  recordJobEvent(
                    projectId,
                    jobId,
                    stepName,
                    'pipeline.step_visuals_and_voice',
                    'running',
                    computeParallelProgressPct(),
                    null,
                    {
                      completedUnits: completedVisuals + completedVoice,
                      totalUnits: totalCombinedUnits,
                      etaSeconds: computeParallelEtaSeconds(),
                      recordEvent: false,
                      sceneId: sc.id,
                      sceneIdx: sc.idx,
                      mediaKind: 'voice',
                      voiceStatus: voiceFailed ? 'failed' : 'ready',
                    },
                  );
                }
              }
            }
          },
          () => isUserStopRequested(projectId, jobId),
        );
      };

      await Promise.all([runVisualsPhase(), runVoiceoverPhase()]);

      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }

      logPipelineTiming({
        projectId,
        jobId,
        step: 'parallel_visuals_and_voice',
        queueWaitMs: 0,
        apiMs: Date.now() - parallelStartMs,
        uploadMs: 0,
        totalMs: Date.now() - parallelStartMs,
      });

      const refreshedAfterVisuals = db
        .prepare('SELECT id, idx, image_url, status, features_character FROM scenes WHERE project_id = ? ORDER BY idx ASC')
        .all(projectId) as Array<{
          id: string;
          idx: number;
          image_url: string;
          status: string;
          features_character: number;
        }>;

      const failedVisualRows = refreshedAfterVisuals.filter((s) => s.status !== 'ready' || !s.image_url);
      if (failedVisualRows.length === refreshedAfterVisuals.length) {
        const classified = classifyGeminiError(lastImageError, 'image');
        throw Object.assign(new Error('ALL_SCENE_IMAGES_FAILED'), { errorKey: classified.errorKey });
      }

      const firstThumb =
        refreshedAfterVisuals.find((s) => Boolean(s.image_url) && s.status === 'ready')?.image_url ?? '';
      if (firstThumb) {
        db.prepare('UPDATE projects SET thumbnail_url = ?, updated_at = ? WHERE id = ?').run(
          firstThumb,
          new Date().toISOString(),
          projectId,
        );
      }

      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }
      if (!isProjectStillActive(projectId)) return;

      if (!isCustomNarration && !isNoVoice && project.length_tier < SHORT_REEL_PAUSES_THRESHOLD_S) {
        const preTrimScenes = db
          .prepare(
            'SELECT id, duration_ms, pause_after_ms FROM scenes WHERE project_id = ? ORDER BY idx ASC',
          )
          .all(projectId) as Array<{ id: string; duration_ms: number; pause_after_ms: number }>;
        const adjustedPauses = shortenScenePausesToFitDuration(preTrimScenes, project.length_tier);
        const updatePauseStmt = db.prepare(
          'UPDATE scenes SET pause_after_ms = ?, duration_ms = ? WHERE id = ?',
        );
        const applyPauseTrimTx = db.transaction(() => {
          for (let i = 0; i < preTrimScenes.length; i++) {
            const orig = preTrimScenes[i];
            const next = adjustedPauses[i];
            if (
              next &&
              (next.pause_after_ms !== orig.pause_after_ms || next.duration_ms !== orig.duration_ms)
            ) {
              updatePauseStmt.run(next.pause_after_ms, next.duration_ms, orig.id);
            }
          }
        });
        applyPauseTrimTx();
      }

      const finalScenes = db
        .prepare(
          'SELECT id, idx, image_url, audio_url, duration_ms, pause_after_ms, status, voice_status, features_character FROM scenes WHERE project_id = ? ORDER BY idx ASC',
        )
        .all(projectId) as Array<{
          id: string;
          idx: number;
          image_url: string;
          audio_url: string | null;
          duration_ms: number;
          pause_after_ms: number;
          status: string;
          voice_status: string;
          features_character: number;
        }>;

      const failedVoiceRows = isNoVoice
        ? []
        : finalScenes.filter((s) => !s.audio_url || s.voice_status !== 'ready');
      if (!isNoVoice && failedVoiceRows.length === finalScenes.length) {
        const classified = classifyGeminiError(lastTtsError, 'tts');
        const errKey =
          classified.code === 'AI_NOT_CONFIGURED'
            ? 'pipeline.errorAiNotConfigured'
            : classified.code === 'AI_PERMISSION_DENIED'
              ? 'pipeline.errorAiPermissionDenied'
              : classified.code === 'QUOTA_EXCEEDED'
                ? 'pipeline.errorQuotaExceeded'
                : 'pipeline.errorTtsFailed';
        throw Object.assign(new Error('ALL_SCENE_TTS_FAILED'), { errorKey: errKey });
      }

      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }

      // 8b. Talking Character (Lip Sync) stage for flagged character scenes
      const maxLipSyncClipSec = getLipSyncMaxClipSeconds();
      const selectedLipSyncModel = normalizeLipSyncModelId(project.lipsync_model);
      const talkingCharacterActive =
        !isNoVoice &&
        Boolean(project.talking_character_enabled) &&
        Boolean(project.lipsync_consent_confirmed) &&
        projectCharacters.length > 0 &&
        characterMode !== 'off';

      if (talkingCharacterActive) {
        const pendingLipSyncScenes = finalScenes.filter(
          (s) =>
            Boolean(s.features_character) &&
            s.status === 'ready' &&
            Boolean(s.image_url) &&
            s.voice_status === 'ready' &&
            Boolean(s.audio_url),
        );

        const queuedOrProcessing = db
          .prepare(
            `SELECT id, idx, image_url, audio_url, duration_ms, pause_after_ms, lipsync_status
             FROM scenes
             WHERE project_id = ?
               AND features_character = 1
               AND status = 'ready'
               AND image_url != ''
               AND voice_status = 'ready'
               AND audio_url IS NOT NULL
               AND audio_url != ''
               AND lipsync_status NOT IN ('ready', 'fallback')
             ORDER BY idx ASC`,
          )
          .all(projectId) as Array<{
          id: string;
          idx: number;
          image_url: string;
          audio_url: string;
          duration_ms: number;
          pause_after_ms: number;
          lipsync_status: string;
        }>;

        if (queuedOrProcessing.length > 0 && pendingLipSyncScenes.length > 0) {
          recordJobEvent(
            projectId,
            jobId,
            'lipsync',
            'pipeline.step_lipsync',
            'running',
            92,
            null,
            {
              completedUnits: 0,
              totalUnits: queuedOrProcessing.length,
            },
          );

          let lipCompleted = 0;
          await mapWithConcurrency(
            queuedOrProcessing,
            2,
            async (sc) => {
              if (isUserStopRequested(projectId, jobId) || !isProjectStillActive(projectId)) {
                return;
              }
              const outcome = await runLipSyncForScene({
                projectId,
                sceneId: sc.id,
                imageRef: sc.image_url,
                audioRef: sc.audio_url,
                aspectRatio,
                speechDurationMs: Math.max(1000, sc.duration_ms - sc.pause_after_ms),
                modelId: selectedLipSyncModel,
                maxClipSeconds: maxLipSyncClipSec,
                signal: controller.signal,
                onStatusUpdate: (nextLipStatus) => {
                  if (isUserStopRequested(projectId, jobId)) return;
                  db.prepare('UPDATE scenes SET lipsync_status = ?, lipsync_model = ? WHERE id = ?').run(
                    nextLipStatus,
                    selectedLipSyncModel,
                    sc.id,
                  );
                },
              });

              if (isUserStopRequested(projectId, jobId)) return;

              if (outcome.ok) {
                db.prepare(
                  `UPDATE scenes
                   SET lipsync_video_ref = ?,
                       lipsync_status = 'ready',
                       lipsync_model = ?,
                       lipsync_fallback_reason = NULL,
                       lipsync_request_id = ?,
                       lipsync_duration_s = ?
                   WHERE id = ?`,
                ).run(
                  outcome.storageRef,
                  outcome.modelId,
                  outcome.externalRequestId,
                  outcome.durationSec,
                  sc.id,
                );
                logCost(
                  projectId,
                  getLipSyncProviderName(),
                  outcome.modelId,
                  'lipsync_clip',
                  Math.max(1, Math.round(outcome.durationSec)),
                  outcome.costUsd,
                );
              } else {
                db.prepare(
                  `UPDATE scenes
                   SET lipsync_status = 'fallback',
                       lipsync_model = ?,
                       lipsync_fallback_reason = ?
                   WHERE id = ?`,
                ).run(outcome.modelId, outcome.fallbackReason, sc.id);
              }

              lipCompleted += 1;
              const lipPct = Math.min(96, 92 + Math.round((lipCompleted / queuedOrProcessing.length) * 4));
              recordJobEvent(
                projectId,
                jobId,
                'lipsync',
                'pipeline.step_lipsync',
                'running',
                lipPct,
                null,
                {
                  completedUnits: lipCompleted,
                  totalUnits: queuedOrProcessing.length,
                  recordEvent: false,
                  sceneId: sc.id,
                  sceneIdx: sc.idx,
                },
              );
            },
            () => isUserStopRequested(projectId, jobId),
          );
        }

        // Any character scene whose visual or voice failed cannot run lip sync -> mark fallback cleanly
        db.prepare(
          `UPDATE scenes
           SET lipsync_status = 'fallback',
               lipsync_fallback_reason = 'Visual or narration audio missing for talking clip.'
           WHERE project_id = ?
             AND features_character = 1
             AND lipsync_status = 'queued'
             AND (status != 'ready' OR image_url = '' OR voice_status != 'ready' OR audio_url IS NULL OR audio_url = '')`,
        ).run(projectId);
      }

      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }

      // 8c. Sound Effects (SFX) stage — post-script Gemini SFX prompt call + ElevenLabs SFX v2
      let failedSfxScenes = 0;
      let failedSfxRefundCredits = 0;
      let eligibleSfxSceneCount = 0;
      if (sfxEnabled) {
        recordJobEvent(projectId, jobId, 'sfx', 'pipeline.step_sfx', 'running', 95);
        const sfxSceneRows = db
          .prepare(
            `SELECT id, idx, narration_text, image_prompt, duration_ms, features_character, sfx_prompt, sfx_url
             FROM scenes WHERE project_id = ? ORDER BY idx ASC`,
          )
          .all(projectId) as Array<{
          id: string;
          idx: number;
          narration_text: string;
          image_prompt: string;
          duration_ms: number;
          features_character: number;
          sfx_prompt: string;
          sfx_url: string | null;
        }>;

        const eligibleSfxScenes = sfxSceneRows.filter((sc) => {
          const isAnimatedScene = Boolean(talkingCharacterActive && sc.features_character);
          return !isAnimatedScene || pricingSettings.sfx_apply_to_animated_scenes;
        });
        eligibleSfxSceneCount = eligibleSfxScenes.length;

        const scenesNeedingPrompts = eligibleSfxScenes.filter((sc) => !sc.sfx_prompt?.trim());
        if (scenesNeedingPrompts.length > 0) {
          try {
            const promptRes = await generateSceneSfxPrompts({
              topic: project.topic,
              languageName: lang.name,
              scenes: scenesNeedingPrompts.map((sc) => ({
                idx: sc.idx,
                narration_text: sc.narration_text,
                image_prompt: sc.image_prompt,
                features_character: Boolean(sc.features_character),
              })),
              abortSignal: controller.signal,
            });
            logUsages('sfx_prompts', [promptRes.usage]);
            const byIdx = new Map(promptRes.prompts.map((p) => [p.idx, p.sfx_prompt]));
            const updPrompt = db.prepare('UPDATE scenes SET sfx_prompt = ? WHERE id = ?');
            for (const sc of scenesNeedingPrompts) {
              const p = byIdx.get(sc.idx) || 'Subtle ambient environmental room tone';
              sc.sfx_prompt = p;
              updPrompt.run(p, sc.id);
            }
          } catch (promptErr) {
            if (isCallerAbortError(promptErr, controller.signal)) {
              throw promptErr;
            }
            console.warn('[pipeline] SFX prompt generation failed; using safe fallback prompts:', promptErr);
            const updPrompt = db.prepare('UPDATE scenes SET sfx_prompt = ? WHERE id = ?');
            for (const sc of scenesNeedingPrompts) {
              sc.sfx_prompt = 'Subtle ambient room tone and gentle atmospheric texture';
              updPrompt.run(sc.sfx_prompt, sc.id);
            }
          }
        }

        const pendingSfxScenes = eligibleSfxScenes.filter((sc) => !sc.sfx_url && Boolean(sc.sfx_prompt?.trim()));
        await mapWithConcurrency(
          pendingSfxScenes,
          4,
          async (sc) => {
            if (isUserStopRequested(projectId, jobId) || !isProjectStillActive(projectId)) return;
            const sfxDurSec = clampSfxSceneDurationSec(
              sc.duration_ms / 1000,
              pricingSettings.sfx_seconds_per_scene,
            );
            const sfxPricing = getSfxPricing(pricingSettings);
            const sfxSceneCredits = Math.max(1, Math.ceil(sfxDurSec * sfxPricing.creditsPerSec));
            try {
              const sfxOut = await generateFalSoundEffect({
                prompt: sc.sfx_prompt,
                durationSeconds: sfxDurSec,
                abortSignal: controller.signal,
              });
              db.prepare(
                'UPDATE scenes SET sfx_url = ?, sfx_duration_ms = ?, sfx_error = NULL WHERE id = ?',
              ).run(sfxOut.storageRef, sfxOut.durationMs, sc.id);
              recordVideoCostLedgerEntry({
                project_id: projectId,
                user_id: project.user_id,
                tier: 'sfx',
                model: ELEVEN_SFX_ENDPOINT_ID,
                kind: 'sfx',
                billed_seconds: sfxOut.cacheHit ? 0 : Math.max(1, Math.round(sfxDurSec)),
                estimated_wholesale_usd: sfxOut.estimatedWholesaleUsd,
                credits_charged: sfxSceneCredits,
              });
            } catch (sfxErr) {
              if (
                isUserStopRequested(projectId, jobId) ||
                isCallerAbortError(sfxErr, controller.signal)
              ) {
                throw sfxErr;
              }
              failedSfxScenes += 1;
              failedSfxRefundCredits += sfxSceneCredits;
              const errMsg = sfxErr instanceof Error ? sfxErr.message : 'SFX generation failed';
              console.warn(`[pipeline] non-critical SFX failed for scene ${sc.idx}:`, errMsg);
              db.prepare('UPDATE scenes SET sfx_url = NULL, sfx_error = ? WHERE id = ?').run(
                errMsg.slice(0, 160),
                sc.id,
              );
              recordVideoCostLedgerEntry({
                project_id: projectId,
                user_id: project.user_id,
                tier: 'sfx',
                model: ELEVEN_SFX_ENDPOINT_ID,
                kind: 'sfx',
                billed_seconds: 0,
                estimated_wholesale_usd: 0,
                credits_charged: 0,
                credits_refunded: sfxSceneCredits,
                status: 'refunded',
              });
            }
          },
          () => isUserStopRequested(projectId, jobId),
        );
      }

      if (isUserStopRequested(projectId, jobId)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }

      // 9. Timeline & 10. Render prep
      recordJobEvent(projectId, jobId, 'timeline', 'pipeline.step_timeline', 'running', 97);
      recordJobEvent(projectId, jobId, 'render', 'pipeline.step_render', 'running', 98);

      logCost(projectId, 'gemini', 'summary', 'total_api_calls', geminiCallCount, 0);

      const settledScenes = db
        .prepare(
          `SELECT id, idx, image_url, audio_url, duration_ms, pause_after_ms,
                  status, voice_status, features_character, lipsync_status, lipsync_duration_s,
                  voice_fallback_from
           FROM scenes WHERE project_id = ? ORDER BY idx ASC`,
        )
        .all(projectId) as Array<{
          id: string;
          idx: number;
          image_url: string;
          audio_url: string | null;
          duration_ms: number;
          pause_after_ms: number;
          status: string;
          voice_status: string;
          features_character: number;
          lipsync_status: string;
          lipsync_duration_s: number;
          voice_fallback_from: string | null;
        }>;

      // 11. Idempotent Credit Settlement based on REAL delivered output across ALL scenes
      const prices = getPriceMap();
      const activeVoiceProvider: VoiceProvider = usingElevenV3 ? 'eleven_v3' : 'gemini';
      const fullQuote = quoteReelWithAddons({
        durationSeconds: project.length_tier,
        aspectRatio,
        visualDensity,
        hasCharacter: projectCharacters.length > 0,
        characterMode,
        keyScenesShare,
        styleMultiplier: style.image_cost_multiplier,
        voiceTier: effectiveVoice.tier,
        userSuppliedVoice: isCustomNarration,
        noVoice: isNoVoice,
        narrationSource,
        userSuppliedMusic: undefined,
        referenceCount: refData.referenceCount,
        talkingCharacterEnabled: talkingCharacterActive,
        lipsyncModel: selectedLipSyncModel,
        lipsyncMaxClipSeconds: maxLipSyncClipSec,
        prices,
        voiceProvider: activeVoiceProvider,
        sfxEnabled,
        pricingSettings,
      });

      const failedImageScenes = settledScenes.filter((s) => s.status !== 'ready' || !s.image_url).length;
      const failedCharacterImageScenes = settledScenes.filter(
        (s) => (s.status !== 'ready' || !s.image_url) && Boolean(s.features_character),
      ).length;
      const failedStandardImageScenes = Math.max(0, failedImageScenes - failedCharacterImageScenes);

      const landscapeMult =
        aspectRatio === '16:9' ? (prices.landscape_multiplier ?? 1.2) : 1;
      const perCharacterImageCredit = Math.round(
        (prices.image_character ?? 30) * style.image_cost_multiplier * landscapeMult,
      );
      const perStandardImageCredit = Math.round(
        (prices.image_standard ?? 15) * style.image_cost_multiplier * landscapeMult,
      );
      const failedImageRefund =
        failedCharacterImageScenes * perCharacterImageCredit +
        failedStandardImageScenes * perStandardImageCredit;

      const totalDeliveredVoiceSec = settledScenes
        .filter((s) => Boolean(s.audio_url) && s.voice_status === 'ready')
        .reduce((acc, s) => acc + Math.max(0, (s.duration_ms - s.pause_after_ms) / 1000), 0);

      let voiceRefund = 0;
      if (!isCustomNarration && !isNoVoice) {
        if (usingElevenV3) {
          const deliveredVoiceScenes = settledScenes.filter(
            (s) => Boolean(s.audio_url) && s.voice_status === 'ready',
          );
          if (deliveredVoiceScenes.length === 0) {
            voiceRefund = fullQuote.voice;
          } else {
            const perSceneShare = Math.round(fullQuote.voice / Math.max(1, settledScenes.length));
            const failedCompletelyRefund = failedVoiceRows.length * perSceneShare;
            const deliveredBudget = Math.max(0, fullQuote.voice - failedCompletelyRefund);
            const estCharsForDelivered = Math.max(
              1,
              Math.round(
                (fullQuote.eleven_v3_chars ?? estimatedTotalChars) *
                  (deliveredVoiceScenes.length / Math.max(1, settledScenes.length)),
              ),
            );
            const settlement = computeElevenV3PostSynthesisSettlement({
              quotedVoiceCredits: deliveredBudget,
              estimatedChars: estCharsForDelivered,
              scenes: deliveredVoiceScenes.map((s) => {
                const st = elevenV3SceneStats.get(s.id);
                const speechDurSec = Math.max(0.5, (s.duration_ms - s.pause_after_ms) / 1000);
                return {
                  characters: st?.charsBilled ?? sceneEstCharBudget,
                  durationSec: st?.durationSec ?? speechDurSec,
                  usedFallback: Boolean(s.voice_fallback_from) || Boolean(st?.fallback),
                };
              }),
              fallbackGeminiRatePerSec: prices.voice_standard_per_sec ?? 0.3,
              settings: pricingSettings,
            });
            voiceRefund = Math.min(
              fullQuote.voice,
              Math.max(0, failedCompletelyRefund + settlement.refundCredits),
            );
            if (settlement.characterUnderEstimateRefund > 0) {
              const nonFallbackLedgers = Array.from(elevenV3SceneStats.values()).filter(
                (v) => !v.fallback && v.ledgerId,
              );
              if (nonFallbackLedgers.length > 0) {
                const firstId = nonFallbackLedgers[0].ledgerId!;
                updateVideoCostLedgerEntry(firstId, {
                  credits_refunded: settlement.characterUnderEstimateRefund,
                });
              }
            }
          }
        } else {
          const voiceRate =
            effectiveVoice.tier === 'premium'
              ? (prices.voice_premium_per_sec ?? 1.2)
              : (prices.voice_standard_per_sec ?? 0.3);
          const actualVoiceCredits =
            failedVoiceRows.length === settledScenes.length
              ? 0
              : Math.min(fullQuote.voice, Math.ceil(totalDeliveredVoiceSec * voiceRate));
          voiceRefund = Math.max(0, fullQuote.voice - actualVoiceCredits);
        }
      }

      let lipsyncRefund = 0;
      const quotedLipSyncCredits = fullQuote.lipsync ?? 0;
      const readyLipSyncScenes = settledScenes.filter(
        (s) => Boolean(s.features_character) && s.lipsync_status === 'ready',
      );
      if (quotedLipSyncCredits > 0) {
        const lipSyncRate = getLipSyncCreditsPerSec(selectedLipSyncModel, prices);
        const deliveredLipSyncSec = readyLipSyncScenes.reduce((acc, s) => {
          const speechSec = Math.max(1, Math.ceil((s.duration_ms - s.pause_after_ms) / 1000));
          const clipSec = Math.min(
            maxLipSyncClipSec,
            s.lipsync_duration_s > 0 ? Math.ceil(s.lipsync_duration_s) : speechSec,
          );
          return acc + clipSec;
        }, 0);
        const actualLipSyncCredits = Math.min(
          quotedLipSyncCredits,
          Math.round(deliveredLipSyncSec * lipSyncRate),
        );
        lipsyncRefund = Math.max(0, quotedLipSyncCredits - actualLipSyncCredits);
      }

      const quotedSfxCredits = fullQuote.sfx ?? 0;
      const sfxRefund =
        sfxEnabled && eligibleSfxSceneCount > 0 && failedSfxScenes >= eligibleSfxSceneCount
          ? quotedSfxCredits
          : Math.min(quotedSfxCredits, failedSfxRefundCredits);

      const totalBudget = previousPaidCredits + creditsReserved;
      const rawActualCredits = Math.max(
        0,
        Math.min(
          totalBudget,
          fullQuote.total - failedImageRefund - voiceRefund - lipsyncRefund - sfxRefund,
        ),
      );
      const rawRefundDiff = Math.max(0, totalBudget - rawActualCredits);
      // Never refund credits that were already retained by an earlier stopped job
      const refundDiff = Math.min(creditsReserved, rawRefundDiff);
      const actualCredits = previousPaidCredits + Math.max(0, creditsReserved - refundDiff);

      let stoppedAtFinish = false;
      const finishTx = db.transaction(() => {
        if (isUserStopRequested(projectId, jobId)) {
          stoppedAtFinish = true;
          return;
        }

        if (!state.creditsSettled && !hasJobSettlementOrRefund(projectId, jobId)) {
          if (refundDiff > 0) {
            refundCreditsToOriginalLots({
              userId: project.user_id,
              amount: refundDiff,
              projectId,
              jobId,
              meta: {
                settlement_refund: refundDiff,
                failed_image_scenes: failedImageScenes,
                failed_voice_scenes: failedVoiceRows.length,
                voice_refund: voiceRefund,
                sfx_refund: sfxRefund,
                failed_sfx_scenes: failedSfxScenes,
                lipsync_refund: lipsyncRefund,
                lipsync_ready_scenes: readyLipSyncScenes.length,
                actual_voice_seconds: Math.round(totalDeliveredVoiceSec),
                gemini_api_calls: geminiCallCount,
              },
            });
          } else {
            const bal = getUserCreditBalance(project.user_id).total;
            db.prepare(
              `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
               VALUES (?, ?, 0, 'settle', ?, ?, ?, ?, ?)`,
            ).run(
              crypto.randomUUID(),
              project.user_id,
              projectId,
              jobId,
              bal,
              JSON.stringify({
                actual_credits: actualCredits,
                voice_seconds: Math.round(totalDeliveredVoiceSec),
                gemini_api_calls: geminiCallCount,
              }),
              new Date().toISOString(),
            );
          }
          state = saveGenerationState(projectId, { creditsSettled: true });
        }

        db.prepare(
          `UPDATE projects SET status = 'ready', credits_final = ?, thumbnail_url = ?, updated_at = ? WHERE id = ?`,
        ).run(actualCredits, firstThumb, new Date().toISOString(), projectId);
      });
      finishTx();

      if (stoppedAtFinish) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }

      logPipelineTiming({
        projectId,
        jobId,
        step: 'job_total',
        queueWaitMs: 0,
        apiMs: 0,
        uploadMs: 0,
        totalMs: Date.now() - jobStartedAt,
      });

      const latestProjTitle =
        (db.prepare('SELECT title FROM projects WHERE id = ?').get(projectId) as { title?: string } | undefined)
          ?.title || project.title;

      await dispatchJobCompletionNotification({
        userId: project.user_id,
        projectId,
        projectTitle: latestProjTitle,
        jobId,
        jobType: 'generate_reel',
        status: 'completed',
      });

      recordJobEvent(projectId, jobId, 'finish', 'pipeline.step_finish', 'completed', 100, null, {
        completedUnits: finalScenes.length,
        totalUnits: finalScenes.length,
        finishedScenes: finalScenes.length,
        totalScenes: finalScenes.length,
        etaSeconds: 0,
        projectStatus: 'ready',
      });
    } catch (err: any) {
      if (isUserStopRequested(projectId, jobId) || isCallerAbortError(err, controller.signal)) {
        finalizeUserStoppedJob(projectId, jobId);
        return;
      }

      console.error('[pipeline] job failed:', err);

      let errorKey = err?.errorKey as string | undefined;
      if (!errorKey) {
        if (err instanceof Error && err.message === 'SCENE_SPLIT_INVALID') {
          errorKey = 'pipeline.errorSceneSplitFailed';
        } else {
          errorKey = classifyGeminiError(err, 'text').errorKey;
        }
      }

      if (creditsReserved > 0 && !state.creditsSettled && !hasJobSettlementOrRefund(projectId, jobId)) {
        refundCreditsToOriginalLots({
          userId: project.user_id,
          amount: creditsReserved,
          projectId,
          jobId,
          meta: { reason: 'pipeline_failure', error_key: errorKey },
        });
        saveGenerationState(projectId, { creditsSettled: true });
      }

      db.prepare('UPDATE projects SET status = ?, credits_final = ?, updated_at = ? WHERE id = ?').run(
        'failed',
        previousPaidCredits,
        new Date().toISOString(),
        projectId,
      );

      await dispatchJobCompletionNotification({
        userId: project.user_id,
        projectId,
        projectTitle: project.title,
        jobId,
        jobType: 'generate_reel',
        status: 'failed',
        errorKey,
      });

      recordJobEvent(projectId, jobId, 'failed', errorKey, 'failed', 0, errorKey, {
        projectStatus: 'failed',
      });
    }
  })();

  activeJobPromises.set(jobId, runner);
  try {
    await runner;
  } finally {
    clearInterval(heartbeatTimer);
    activeJobPromises.delete(jobId);
    activeJobControllers.delete(jobId);
    activeGenerationJobs.delete(jobId);
    stopRequestedJobs.delete(jobId);
  }
}

export async function regenerateSingleScene(params: {
  projectId: string;
  sceneId: string;
  userId: string;
  narrationText?: string;
  regenerateVisual?: boolean;
  regenerateVoice?: boolean;
}): Promise<{ ok: true; cost: number } | { ok: false; errorKey: string; available?: number; needed?: number }> {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as
    | {
        id: string;
        style_id: string;
        character_id: string | null;
        character_ids_json?: string | null;
        character_mode?: string | null;
        voice_id: string;
        voice_provider?: string | null;
        premium_voice_id?: string | null;
        narration_source?: string | null;
        voice_speed: number;
        aspect_ratio?: string | null;
        references_json?: string | null;
      }
    | undefined;

  const scene = db
    .prepare('SELECT * FROM scenes WHERE id = ? AND project_id = ?')
    .get(params.sceneId, params.projectId) as
    | {
        id: string;
        idx: number;
        narration_text: string;
        image_prompt: string;
        image_url: string;
        audio_url: string | null;
        duration_ms: number;
        pause_after_ms: number;
        features_character?: number;
        lipsync_video_ref?: string | null;
      }
    | undefined;

  if (!project || !scene) {
    return { ok: false, errorKey: 'pipeline.errorGeneric' };
  }

  if (params.regenerateVoice && project.narration_source === 'none') {
    return { ok: false, errorKey: 'reel.noVoiceAddFirst' };
  }

  const nextNarration = (params.narrationText?.trim() || scene.narration_text).slice(0, 500);
  if (!nextNarration) {
    return { ok: false, errorKey: 'pipeline.errorGeneric' };
  }

  const style = db.prepare('SELECT * FROM styles WHERE id = ?').get(project.style_id) as
    | {
        id: string;
        slug: string;
        style_card: string;
        image_cost_multiplier: number;
      }
    | undefined;
  const voice = project.voice_id
    ? (db.prepare('SELECT * FROM voices WHERE id = ?').get(project.voice_id) as
        | {
            tier: VoiceTier;
            prebuilt_gemini_voice: string;
          }
        | undefined)
    : undefined;

  if (!style || (params.regenerateVoice && !voice)) {
    return { ok: false, errorKey: 'pipeline.errorGeneric' };
  }

  const pricingSettings = getVideoPricingSettings();
  const premiumVoice =
    project.voice_provider === 'eleven_v3' && project.premium_voice_id
      ? getPremiumVoiceById(project.premium_voice_id)
      : undefined;
  const useElevenV3 = Boolean(project.voice_provider === 'eleven_v3' && premiumVoice);

  const projectCharIds = resolveProjectCharacterIds(project);
  const effectiveMode = resolveProjectCharacterMode(project, projectCharIds.length > 0);
  const sceneUsesCharacter =
    Boolean(scene.features_character) && projectCharIds.length > 0 && effectiveMode !== 'off';

  const projectAspectRatio = normalizeAspectRatio(project.aspect_ratio);
  const prices = getPriceMap();
  let cost = 0;
  if (params.regenerateVisual) {
    const baseImg = sceneUsesCharacter ? (prices.image_character ?? 30) : (prices.image_standard ?? 15);
    const landscapeMult =
      projectAspectRatio === '16:9' ? (prices.landscape_multiplier ?? 1.2) : 1;
    cost += Math.round(baseImg * (style.image_cost_multiplier ?? 1) * landscapeMult);
  }
  let quotedVoiceCost = 0;
  if (params.regenerateVoice) {
    if (useElevenV3) {
      quotedVoiceCost = calculateElevenV3Credits({
        characters: nextNarration.length,
        settings: pricingSettings,
      }).credits;
    } else {
      const words = nextNarration.split(/\s+/).filter(Boolean).length;
      const estVoiceSec = Math.max(
        1,
        Math.ceil(
          params.narrationText && params.narrationText.trim() !== scene.narration_text.trim()
            ? words / 2.3
            : Math.max(1000, scene.duration_ms - scene.pause_after_ms) / 1000,
        ),
      );
      const rate =
        voice?.tier === 'premium'
          ? (prices.voice_premium_per_sec ?? 1.2)
          : (prices.voice_standard_per_sec ?? 0.3);
      quotedVoiceCost = Math.max(1, Math.ceil(estVoiceSec * rate));
    }
    cost += quotedVoiceCost;
  }

  const regenJobId = `regen_${scene.id}_${Date.now()}`;
  if (cost > 0) {
    const res = reserveCredits(params.userId, cost, params.projectId, regenJobId);
    if (!res.ok) {
      return { ok: false, errorKey: 'wizard.insufficientTitle', available: res.available, needed: cost };
    }
  }

  const narrationChanged = nextNarration !== scene.narration_text;
  db.prepare('UPDATE scenes SET narration_text = ?, voice_outdated = ? WHERE id = ?').run(
    nextNarration,
    narrationChanged && !params.regenerateVoice ? 1 : 0,
    scene.id,
  );

  const refsToDeleteAfterSuccess: Array<string | null> = [];

  try {
    if (params.regenerateVisual) {
      const [refData, styleReferences, charBundle] = await Promise.all([
        loadProjectReferenceData(params.userId, project.references_json, true),
        loadStyleReferenceBuffers(style.id),
        sceneUsesCharacter
          ? loadProjectCharactersAndRefs(project)
          : Promise.resolve({ characterReferences: [] as Array<{ name: string; mimeType: string; data: string }> }),
      ]);
      const imgRes = await generateVisualImage({
        prompt: `${scene.image_prompt}. Fresh framing variation.`,
        kind: 'scene_image',
        aspectRatio: projectAspectRatio,
        storagePrefix: `projects/${params.projectId}/scenes`,
        bypassCache: true,
        styleCard: style.style_card,
        styleReferences,
        characterReferences: sceneUsesCharacter ? charBundle.characterReferences : undefined,
        visualReferences: refData.visualReferences,
      });
      if (scene.image_url) refsToDeleteAfterSuccess.push(scene.image_url);
      db.prepare("UPDATE scenes SET image_url = ?, status = 'ready', last_error = NULL WHERE id = ?").run(
        imgRes.storageRef,
        scene.id,
      );
      if (scene.idx === 0) {
        db.prepare('UPDATE projects SET thumbnail_url = ?, updated_at = ? WHERE id = ?').run(
          imgRes.storageRef,
          new Date().toISOString(),
          params.projectId,
        );
      }
      logCost(params.projectId, 'gemini', IMAGE_GEN_MODEL, 'regen_scene_image', 1, 0.02);
    }

    if (params.regenerateVoice) {
      if (useElevenV3 && premiumVoice) {
        try {
          const synth = await defaultElevenV3VoiceProvider.synthesize({
            text: nextNarration,
            providerVoiceId: premiumVoice.fal_voice,
            languageCode: premiumVoice.language_code,
            speed: project.voice_speed,
          });
          const audioRef = await saveGeneratedAudioToStorage(
            `projects/${params.projectId}/voice_${scene.id}_${Date.now()}.wav`,
            synth.wavBuffer,
          );
          if (scene.audio_url) refsToDeleteAfterSuccess.push(scene.audio_url);
          const totalDurationMs = synth.durationMs + scene.pause_after_ms;
          db.prepare(
            `UPDATE scenes
             SET audio_url = ?,
                 word_timings_json = ?,
                 duration_ms = ?,
                 voice_outdated = 0,
                 voice_status = 'ready',
                 voice_fallback_from = NULL,
                 last_error = NULL
             WHERE id = ?`,
          ).run(
            audioRef,
            synth.wordTimings ? JSON.stringify(synth.wordTimings) : null,
            totalDurationMs,
            scene.id,
          );
          recordVideoCostLedgerEntry({
            project_id: params.projectId,
            user_id: params.userId,
            tier: 'eleven_v3',
            model: ELEVEN_V3_ENDPOINT_ID,
            kind: 'voice_eleven_v3',
            billed_seconds: Math.max(1, Math.round(synth.durationMs / 1000)),
            estimated_wholesale_usd: synth.estimatedWholesaleUsd,
            credits_charged: quotedVoiceCost,
          });
        } catch (elevenErr) {
          console.warn('[pipeline] regen Eleven v3 failed, falling back to Gemini:', elevenErr);
          const { wavBuffer, durationMs, characters } = await synthesizeSceneVoiceWav({
            text: nextNarration,
            prebuiltVoiceName: voice?.prebuilt_gemini_voice ?? 'Kore',
            narratorStyle: 'Clear, natural storyteller',
            voiceSpeed: project.voice_speed,
          });
          const audioRef = await saveGeneratedAudioToStorage(
            `projects/${params.projectId}/voice_${scene.id}_${Date.now()}.wav`,
            wavBuffer,
          );
          if (scene.audio_url) refsToDeleteAfterSuccess.push(scene.audio_url);
          const totalDurationMs = durationMs + scene.pause_after_ms;
          db.prepare(
            `UPDATE scenes
             SET audio_url = ?,
                 word_timings_json = NULL,
                 duration_ms = ?,
                 voice_outdated = 0,
                 voice_status = 'ready',
                 voice_fallback_from = ?,
                 last_error = NULL
             WHERE id = ?`,
          ).run(audioRef, totalDurationMs, premiumVoice.id, scene.id);

          const fallbackVoiceCredits = Math.ceil(
            Math.max(1, durationMs / 1000) * (prices.voice_standard_per_sec ?? 0.3),
          );
          const voiceDiffRefund = Math.max(0, quotedVoiceCost - fallbackVoiceCredits);
          if (voiceDiffRefund > 0) {
            refundCreditsToOriginalLots({
              userId: params.userId,
              amount: voiceDiffRefund,
              projectId: params.projectId,
              jobId: `${regenJobId}_fallback`,
              meta: { reason: 'eleven_v3_regen_fallback_diff' },
            });
            cost = Math.max(0, cost - voiceDiffRefund);
          }
          recordVideoCostLedgerEntry({
            project_id: params.projectId,
            user_id: params.userId,
            tier: 'eleven_v3',
            model: ELEVEN_V3_ENDPOINT_ID,
            kind: 'voice_eleven_v3',
            billed_seconds: Math.max(1, Math.round(durationMs / 1000)),
            estimated_wholesale_usd: 0,
            credits_charged: fallbackVoiceCredits,
            credits_refunded: voiceDiffRefund,
          });
          logCost(
            params.projectId,
            'gemini',
            'gemini-3.8-flash-lite-tts',
            'regen_voice_fallback',
            characters,
            (characters / 1000) * 0.004,
          );
        }
      } else {
        const { wavBuffer, durationMs, characters } = await synthesizeSceneVoiceWav({
          text: nextNarration,
          prebuiltVoiceName: voice?.prebuilt_gemini_voice ?? 'Kore',
          narratorStyle: 'Clear, natural storyteller',
          voiceSpeed: project.voice_speed,
        });
        const audioRef = await saveGeneratedAudioToStorage(
          `projects/${params.projectId}/voice_${scene.id}_${Date.now()}.wav`,
          wavBuffer,
        );
        if (scene.audio_url) refsToDeleteAfterSuccess.push(scene.audio_url);
        const totalDurationMs = durationMs + scene.pause_after_ms;
        db.prepare(
          "UPDATE scenes SET audio_url = ?, duration_ms = ?, voice_outdated = 0, voice_status = 'ready', voice_fallback_from = NULL, last_error = NULL WHERE id = ?",
        ).run(audioRef, totalDurationMs, scene.id);
        logCost(
          params.projectId,
          'gemini',
          'gemini-3.8-flash-lite-tts',
          'regen_voice',
          characters,
          (characters / 1000) * 0.004,
        );
      }
    }

    if ((params.regenerateVisual || params.regenerateVoice) && scene.lipsync_video_ref) {
      refsToDeleteAfterSuccess.push(scene.lipsync_video_ref);
      db.prepare(
        "UPDATE scenes SET lipsync_video_ref = '', lipsync_status = 'off', lipsync_fallback_reason = NULL, lipsync_duration_s = 0 WHERE id = ?",
      ).run(scene.id);
    }

    if (refsToDeleteAfterSuccess.length > 0) {
      await deleteStorageObjects(refsToDeleteAfterSuccess);
    }
    return { ok: true, cost };
  } catch (err) {
    console.error('[pipeline] regenerateSingleScene failed:', err);
    if (cost > 0) {
      refundCreditsToOriginalLots({
        userId: params.userId,
        amount: cost,
        projectId: params.projectId,
        jobId: regenJobId,
        meta: { reason: 'regen_scene_failed' },
      });
    }
    const classified = classifyGeminiError(err, params.regenerateVoice ? 'tts' : 'image');
    const errorKey =
      classified.code === 'AI_NOT_CONFIGURED'
        ? 'pipeline.errorAiNotConfigured'
        : classified.code === 'AI_PERMISSION_DENIED'
          ? 'pipeline.errorAiPermissionDenied'
          : classified.code === 'AI_MODEL_UNAVAILABLE'
            ? 'pipeline.errorModelUnavailable'
            : classified.code === 'AI_FILE_TOO_LARGE'
              ? 'pipeline.errorFileTooLarge'
              : classified.code === 'QUOTA_EXCEEDED'
                ? 'pipeline.errorQuotaExceeded'
                : params.regenerateVisual
                  ? 'pipeline.errorImageFailed'
                  : 'pipeline.errorTtsFailed';
    return { ok: false, errorKey };
  }
}

export async function regenerateSceneSfx(params: {
  projectId: string;
  sceneId: string;
  userId: string;
  sfxPrompt?: string;
}): Promise<
  | { ok: true; cost: number; sfx_url: string; sfx_duration_ms: number; sfx_prompt: string }
  | { ok: false; errorKey: string; detail?: string; available?: number; needed?: number }
> {
  const project = db
    .prepare('SELECT id, user_id, sfx_enabled FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as
    | { id: string; user_id: string; sfx_enabled?: number }
    | undefined;
  const scene = db
    .prepare('SELECT id, idx, duration_ms, sfx_prompt FROM scenes WHERE id = ? AND project_id = ?')
    .get(params.sceneId, params.projectId) as
    | { id: string; idx: number; duration_ms: number; sfx_prompt?: string }
    | undefined;

  if (!project || !scene) {
    return { ok: false, errorKey: 'pipeline.errorGeneric' };
  }

  const pricingSettings = getVideoPricingSettings();
  if (!pricingSettings.sfx_enabled || !project.sfx_enabled) {
    return { ok: false, errorKey: 'pipeline.errorGeneric', detail: 'SFX add-on is not enabled for this project.' };
  }

  const prompt = (params.sfxPrompt?.trim() || scene.sfx_prompt?.trim() || 'Subtle ambient room tone').slice(0, 400);
  const sfxDurSec = clampSfxSceneDurationSec(
    Math.max(1000, scene.duration_ms || 3500) / 1000,
    pricingSettings.sfx_seconds_per_scene,
  );
  const sfxPricing = getSfxPricing(pricingSettings);
  const cost = Math.max(1, Math.ceil(sfxDurSec * sfxPricing.creditsPerSec));
  const jobId = `regen_sfx_${scene.id}_${Date.now()}`;

  if (cost > 0) {
    const res = reserveCredits(params.userId, cost, params.projectId, jobId);
    if (!res.ok) {
      return { ok: false, errorKey: 'wizard.insufficientTitle', available: res.available, needed: cost };
    }
  }

  try {
    const out = await generateFalSoundEffect({
      prompt,
      durationSeconds: sfxDurSec,
    });
    db.prepare(
      'UPDATE scenes SET sfx_prompt = ?, sfx_url = ?, sfx_duration_ms = ?, sfx_error = NULL WHERE id = ?',
    ).run(prompt, out.storageRef, out.durationMs, scene.id);

    recordVideoCostLedgerEntry({
      project_id: params.projectId,
      user_id: params.userId,
      tier: 'sfx',
      model: ELEVEN_SFX_ENDPOINT_ID,
      kind: 'sfx',
      billed_seconds: out.cacheHit ? 0 : Math.max(1, Math.round(sfxDurSec)),
      estimated_wholesale_usd: out.estimatedWholesaleUsd,
      credits_charged: cost,
    });

    return {
      ok: true,
      cost,
      sfx_url: out.storageRef,
      sfx_duration_ms: out.durationMs,
      sfx_prompt: prompt,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'SFX generation failed';
    if (cost > 0) {
      refundCreditsToOriginalLots({
        userId: params.userId,
        amount: cost,
        projectId: params.projectId,
        jobId,
        meta: { reason: 'regen_sfx_failed', detail },
      });
    }
    recordVideoCostLedgerEntry({
      project_id: params.projectId,
      user_id: params.userId,
      tier: 'sfx',
      model: ELEVEN_SFX_ENDPOINT_ID,
      kind: 'sfx',
      billed_seconds: 0,
      estimated_wholesale_usd: 0,
      credits_charged: 0,
      credits_refunded: cost,
      status: 'refunded',
    });
    db.prepare('UPDATE scenes SET sfx_prompt = ?, sfx_error = ? WHERE id = ?').run(
      prompt,
      detail.slice(0, 160),
      scene.id,
    );
    return { ok: false, errorKey: 'pipeline.errorGeneric', detail };
  }
}

export async function regenerateSceneLipSync(params: {
  projectId: string;
  sceneId: string;
  userId: string;
  lipsyncModel?: string | null;
  consentConfirmed?: boolean;
}): Promise<
  | { ok: true; cost: number; durationSec: number; modelId: string }
  | {
      ok: false;
      errorKey: string;
      detail?: string;
      available?: number;
      needed?: number;
      refunded?: number;
    }
> {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as
    | {
        id: string;
        aspect_ratio?: string | null;
        lipsync_model?: string | null;
        lipsync_consent_confirmed?: number | null;
      }
    | undefined;

  const scene = db
    .prepare('SELECT * FROM scenes WHERE id = ? AND project_id = ?')
    .get(params.sceneId, params.projectId) as
    | {
        id: string;
        image_url: string;
        audio_url: string | null;
        duration_ms: number;
        pause_after_ms: number;
        status: string;
        voice_status: string;
        features_character?: number;
        lipsync_video_ref?: string | null;
      }
    | undefined;

  if (!project || !scene) {
    return { ok: false, errorKey: 'pipeline.errorGeneric' };
  }

  if (
    scene.status !== 'ready' ||
    !scene.image_url ||
    scene.voice_status !== 'ready' ||
    !scene.audio_url
  ) {
    return { ok: false, errorKey: 'pipeline.errorLipSyncRequiresMedia' };
  }

  const consentOk = Boolean(params.consentConfirmed) || Boolean(project.lipsync_consent_confirmed);
  if (!consentOk) {
    return { ok: false, errorKey: 'wizard.lipsyncConsentRequired' };
  }

  const modelId = normalizeLipSyncModelId(params.lipsyncModel ?? project.lipsync_model);
  const maxClipSec = getLipSyncMaxClipSeconds();
  const speechMs = Math.max(1000, (scene.duration_ms || 4000) - (scene.pause_after_ms || 0));
  const quotedSec = Math.min(maxClipSec, Math.max(1, Math.ceil(speechMs / 1000)));
  const prices = getPriceMap();
  const ratePerSec = getLipSyncCreditsPerSec(modelId, prices);
  const cost = Math.max(1, Math.round(quotedSec * ratePerSec));

  const jobId = `lipsync_${scene.id}_${Date.now()}`;
  const reserved = reserveCredits(params.userId, cost, params.projectId, jobId);
  if (!reserved.ok) {
    return {
      ok: false,
      errorKey: 'wizard.insufficientTitle',
      available: reserved.available,
      needed: cost,
    };
  }

  db.prepare(
    "UPDATE scenes SET lipsync_status = 'processing', lipsync_model = ?, lipsync_fallback_reason = NULL WHERE id = ?",
  ).run(modelId, scene.id);

  try {
    const outcome = await runLipSyncForScene({
      projectId: params.projectId,
      sceneId: scene.id,
      imageRef: scene.image_url,
      audioRef: scene.audio_url,
      aspectRatio: normalizeAspectRatio(project.aspect_ratio),
      speechDurationMs: speechMs,
      modelId,
      maxClipSeconds: maxClipSec,
      onStatusUpdate: (nextStatus) => {
        db.prepare('UPDATE scenes SET lipsync_status = ? WHERE id = ?').run(nextStatus, scene.id);
      },
    });

    if (!outcome.ok) {
      refundCreditsToOriginalLots({
        userId: params.userId,
        amount: cost,
        projectId: params.projectId,
        jobId,
        meta: { reason: 'regen_lipsync_fallback', detail: outcome.fallbackReason },
      });
      db.prepare(
        `UPDATE scenes
         SET lipsync_status = 'fallback',
             lipsync_model = ?,
             lipsync_fallback_reason = ?
         WHERE id = ?`,
      ).run(outcome.modelId, outcome.fallbackReason, scene.id);
      return {
        ok: false,
        errorKey: 'pipeline.errorLipSyncFallback',
        detail: outcome.fallbackReason,
        refunded: cost,
      };
    }

    if (scene.lipsync_video_ref) {
      await deleteStorageObjects([scene.lipsync_video_ref]).catch(() => {});
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE scenes
       SET lipsync_video_ref = ?,
           lipsync_status = 'ready',
           lipsync_model = ?,
           lipsync_fallback_reason = NULL,
           lipsync_request_id = ?,
           lipsync_duration_s = ?,
           features_character = 1
       WHERE id = ?`,
    ).run(
      outcome.storageRef,
      outcome.modelId,
      outcome.externalRequestId,
      outcome.durationSec,
      scene.id,
    );

    db.prepare(
      `UPDATE projects
       SET talking_character_enabled = 1,
           lipsync_model = ?,
           lipsync_consent_confirmed = 1,
           credits_final = COALESCE(credits_final, 0) + ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(outcome.modelId, cost, now, params.projectId);

    logCost(
      params.projectId,
      getLipSyncProviderName(),
      outcome.modelId,
      'regen_lipsync_clip',
      Math.max(1, Math.round(outcome.durationSec)),
      outcome.costUsd,
    );

    return {
      ok: true,
      cost,
      durationSec: outcome.durationSec,
      modelId: outcome.modelId,
    };
  } catch (err) {
    console.error('[pipeline] regenerateSceneLipSync failed:', err);
    refundCreditsToOriginalLots({
      userId: params.userId,
      amount: cost,
      projectId: params.projectId,
      jobId,
      meta: { reason: 'regen_lipsync_exception' },
    });
    const detail = err instanceof Error ? err.message : 'Lip sync failed';
    db.prepare(
      "UPDATE scenes SET lipsync_status = 'fallback', lipsync_fallback_reason = ? WHERE id = ?",
    ).run(detail.slice(0, 160), scene.id);
    return {
      ok: false,
      errorKey: 'pipeline.errorLipSyncFallback',
      detail,
      refunded: cost,
    };
  }
}

export interface AddVoiceQuoteResult {
  ok: true;
  voiceCredits: number;
  renderCredits: number;
  totalCredits: number;
  sceneCount: number;
  estimatedDurationSec: number;
  estimatedCharacters: number;
  voiceProvider: VoiceProvider;
  voiceId: string;
  premiumVoiceId: string | null;
}

export type AddVoiceQuoteFailure = {
  ok: false;
  httpStatus: number;
  errorKey: string;
  upgradeReason?: 'premium_voice';
};

export interface AddVoiceDeps {
  synthesizeGemini?: typeof synthesizeSceneVoiceWav;
  synthesizeElevenV3?: typeof defaultElevenV3VoiceProvider.synthesize;
  saveAudio?: typeof saveGeneratedAudioToStorage;
  enqueueRender?: (projectId: string, jobId: string) => void;
}

export function quoteAddVoiceForProject(params: {
  projectId: string;
  userId: string;
  voiceId?: string | null;
  voiceProvider?: VoiceProvider;
  premiumVoiceId?: string | null;
  renderAfter?: boolean;
}): AddVoiceQuoteResult | AddVoiceQuoteFailure {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as
    | {
        id: string;
        user_id: string;
        project_kind?: string | null;
        status: string;
        narration_source?: string | null;
        reel_language?: string | null;
        length_tier: number;
      }
    | undefined;

  if (!project) {
    return { ok: false, httpStatus: 404, errorKey: 'reel.projectNotFound' };
  }
  if (project.project_kind && project.project_kind !== 'reel') {
    return { ok: false, httpStatus: 400, errorKey: 'reel.actionError' };
  }
  if (project.narration_source !== 'none') {
    return { ok: false, httpStatus: 409, errorKey: 'reel.addVoiceAlreadyHasVoice' };
  }
  if (project.status !== 'ready' || hasActiveJobForProject(project.id)) {
    return { ok: false, httpStatus: 409, errorKey: 'reel.actionError' };
  }

  const scenes = db
    .prepare('SELECT id, idx, narration_text, duration_ms, pause_after_ms FROM scenes WHERE project_id = ? ORDER BY idx ASC')
    .all(project.id) as Array<{
    id: string;
    idx: number;
    narration_text: string;
    duration_ms: number;
    pause_after_ms: number;
  }>;
  if (scenes.length === 0) {
    return { ok: false, httpStatus: 400, errorKey: 'reel.loadError' };
  }

  const bal = getUserCreditBalance(params.userId);
  const onlyFree = bal.plan_credits === 0 && bal.topup_credits === 0 && bal.free_credits > 0;
  const accountTier = getAccountTier(bal);
  const isPaidAccount = accountTier === 'paid' && !onlyFree;

  const requestedProvider: VoiceProvider =
    params.voiceProvider === 'eleven_v3' ? 'eleven_v3' : 'gemini';
  let resolvedStandardVoice = params.voiceId ? getActiveVoiceById(params.voiceId) : undefined;
  let resolvedPremiumVoice: ReturnType<typeof getPremiumVoiceById> = undefined;

  if (requestedProvider === 'eleven_v3') {
    if (!isPremiumVoiceEnabled()) {
      return { ok: false, httpStatus: 400, errorKey: 'wizard.premiumVoiceDisabled' };
    }
    if (!isPaidAccount) {
      return {
        ok: false,
        httpStatus: 403,
        errorKey: 'wizard.submitErrorFreeVoice',
        upgradeReason: 'premium_voice',
      };
    }
    resolvedPremiumVoice = params.premiumVoiceId
      ? getPremiumVoiceById(params.premiumVoiceId)
      : undefined;
    if (!resolvedPremiumVoice || !resolvedPremiumVoice.enabled) {
      return { ok: false, httpStatus: 400, errorKey: 'wizard.submitErrorVoiceInactive' };
    }
    if (!resolvedStandardVoice) {
      resolvedStandardVoice =
        (db
          .prepare(
            "SELECT * FROM voices WHERE active = 1 AND tier = 'standard' AND language = ? ORDER BY rowid ASC LIMIT 1",
          )
          .get(resolvedPremiumVoice.language_code) as typeof resolvedStandardVoice) ??
        (db
          .prepare("SELECT * FROM voices WHERE active = 1 AND tier = 'standard' ORDER BY rowid ASC LIMIT 1")
          .get() as typeof resolvedStandardVoice) ??
        (db.prepare('SELECT * FROM voices WHERE active = 1 ORDER BY rowid ASC LIMIT 1').get() as typeof resolvedStandardVoice);
    }
  } else {
    if (!resolvedStandardVoice) {
      resolvedStandardVoice =
        (db
          .prepare(
            "SELECT * FROM voices WHERE active = 1 AND tier = 'standard' AND language = ? ORDER BY rowid ASC LIMIT 1",
          )
          .get(project.reel_language || 'en') as typeof resolvedStandardVoice) ??
        (db
          .prepare("SELECT * FROM voices WHERE active = 1 AND tier = 'standard' ORDER BY rowid ASC LIMIT 1")
          .get() as typeof resolvedStandardVoice);
    }
    if (!resolvedStandardVoice) {
      return { ok: false, httpStatus: 400, errorKey: 'wizard.submitErrorVoiceInactive' };
    }
    if (onlyFree && resolvedStandardVoice.tier === 'premium') {
      return {
        ok: false,
        httpStatus: 403,
        errorKey: 'wizard.submitErrorFreeVoice',
        upgradeReason: 'premium_voice',
      };
    }
  }

  if (!resolvedStandardVoice) {
    return { ok: false, httpStatus: 400, errorKey: 'wizard.submitErrorVoiceInactive' };
  }

  const prices = getPriceMap();
  const pricingSettings = getVideoPricingSettings();
  const totalEstimatedSec = Math.max(
    1,
    Math.round(
      scenes.reduce((sum, s) => sum + Math.max(1500, Number(s.duration_ms || 3500)), 0) / 1000,
    ),
  );
  const totalEstimatedChars = scenes.reduce(
    (sum, s) => sum + Math.max(1, (s.narration_text || '').trim().length),
    0,
  );

  let voiceCredits = 0;
  if (requestedProvider === 'eleven_v3') {
    voiceCredits = calculateElevenV3Credits({
      characters: totalEstimatedChars,
      settings: pricingSettings,
    }).credits;
  } else {
    const rate =
      resolvedStandardVoice.tier === 'premium'
        ? (prices.voice_premium_per_sec ?? 1.2)
        : (prices.voice_standard_per_sec ?? 0.3);
    voiceCredits = Math.max(1, Math.round(totalEstimatedSec * rate));
  }

  const renderCredits =
    params.renderAfter === false
      ? 0
      : getRenderCreditCost(Number(project.length_tier || totalEstimatedSec || 60), prices);

  return {
    ok: true,
    voiceCredits,
    renderCredits,
    totalCredits: voiceCredits + renderCredits,
    sceneCount: scenes.length,
    estimatedDurationSec: totalEstimatedSec,
    estimatedCharacters: totalEstimatedChars,
    voiceProvider: requestedProvider,
    voiceId: resolvedStandardVoice.id,
    premiumVoiceId: resolvedPremiumVoice ? resolvedPremiumVoice.id : null,
  };
}

export async function addVoiceToProject(
  params: {
    projectId: string;
    userId: string;
    voiceId?: string | null;
    voiceProvider?: VoiceProvider;
    premiumVoiceId?: string | null;
    voiceSpeed?: number;
    enableCaptions?: boolean;
    renderAfter?: boolean;
  },
  deps?: AddVoiceDeps,
): Promise<
  | {
      ok: true;
      voiceCreditsCharged: number;
      voiceCreditsRefunded: number;
      renderCredits: number;
      renderJobId: string | null;
      succeededScenes: number;
      failedScenes: number;
      totalDurationMs: number;
      balance: ReturnType<typeof getUserCreditBalance>;
    }
  | {
      ok: false;
      httpStatus: number;
      errorKey: string;
      upgradeReason?: 'premium_voice' | 'insufficient_credits';
      needed?: number;
      available?: number;
      refundedCredits?: number;
    }
> {
  const quote = quoteAddVoiceForProject({
    projectId: params.projectId,
    userId: params.userId,
    voiceId: params.voiceId,
    voiceProvider: params.voiceProvider,
    premiumVoiceId: params.premiumVoiceId,
    renderAfter: params.renderAfter,
  });

  if (!quote.ok) {
    return quote;
  }

  const bal = getUserCreditBalance(params.userId);
  if (bal.total < quote.totalCredits) {
    return {
      ok: false,
      httpStatus: 402,
      errorKey: 'wizard.insufficientTitle',
      upgradeReason: 'insufficient_credits',
      needed: quote.totalCredits,
      available: bal.total,
    };
  }

  const ttsJobId = `add_voice_${crypto.randomUUID()}`;
  const reserveRes = reserveCredits(params.userId, quote.voiceCredits, params.projectId, ttsJobId);
  if (!reserveRes.ok) {
    return {
      ok: false,
      httpStatus: 402,
      errorKey: 'wizard.insufficientTitle',
      upgradeReason: 'insufficient_credits',
      needed: quote.totalCredits,
      available: reserveRes.available,
    };
  }

  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as
    | {
        id: string;
        user_id: string;
        sub_niche_id?: string | null;
        niche_id?: string | null;
        custom_niche_json?: string | null;
        reel_language?: string | null;
        length_tier: number;
        credits_final?: number | null;
        captions_enabled?: number | null;
      }
    | undefined;
  if (!project) {
    refundCreditsToOriginalLots({
      userId: params.userId,
      amount: quote.voiceCredits,
      projectId: params.projectId,
      jobId: ttsJobId,
      meta: { reason: 'add_voice_project_missing' },
    });
    return { ok: false, httpStatus: 404, errorKey: 'reel.projectNotFound', refundedCredits: quote.voiceCredits };
  }

  const standardVoice = getActiveVoiceById(quote.voiceId);
  const premiumVoice = quote.premiumVoiceId ? getPremiumVoiceById(quote.premiumVoiceId) : undefined;
  const usingElevenV3 = quote.voiceProvider === 'eleven_v3' && Boolean(premiumVoice);
  const safeSpeed = Math.min(1.15, Math.max(0.85, Number(params.voiceSpeed ?? 1.0) || 1.0));

  const { recipe } = resolveRecipeForProject(project);
  const narratorStyle = recipe?.narrator?.tone || 'Clear, natural storyteller';

  const scenes = db
    .prepare(
      'SELECT id, idx, narration_text, delivery_tags_json, pause_after_ms, duration_ms FROM scenes WHERE project_id = ? ORDER BY idx ASC',
    )
    .all(params.projectId) as Array<{
    id: string;
    idx: number;
    narration_text: string;
    delivery_tags_json: string;
    pause_after_ms: number;
    duration_ms: number;
  }>;

  const callGeminiTts = deps?.synthesizeGemini ?? synthesizeSceneVoiceWav;
  const callElevenTts =
    deps?.synthesizeElevenV3 ?? ((args) => defaultElevenV3VoiceProvider.synthesize(args));
  const callSaveAudio = deps?.saveAudio ?? saveGeneratedAudioToStorage;
  const callEnqueueRender =
    deps?.enqueueRender ??
    ((pid: string, rjId: string) => {
      setImmediate(() => {
        void runRenderVideoJob(pid, rjId);
      });
    });

  const prices = getPriceMap();
  const pricingSettings = getVideoPricingSettings();
  const speechRate =
    standardVoice?.tier === 'premium'
      ? (prices.voice_premium_per_sec ?? 1.2)
      : (prices.voice_standard_per_sec ?? 0.3);

  interface SceneSynthOutcome {
    sceneId: string;
    ok: boolean;
    audioRef?: string;
    wordTimings?: WordTimestamp[] | null;
    speechDurationMs: number;
    totalDurationMs: number;
    charactersBilled: number;
    usedFallback: boolean;
    voiceFallbackFrom: string | null;
    errorKey?: string;
  }

  const outcomes: SceneSynthOutcome[] = [];
  for (const sc of scenes) {
    const cleanText = (sc.narration_text || '').trim();
    if (!cleanText) {
      outcomes.push({
        sceneId: sc.id,
        ok: false,
        speechDurationMs: 0,
        totalDurationMs: sc.duration_ms,
        charactersBilled: 0,
        usedFallback: false,
        voiceFallbackFrom: null,
        errorKey: 'pipeline.errorTtsFailed',
      });
      continue;
    }

    let tags: string[] = [];
    try {
      tags = JSON.parse(sc.delivery_tags_json || '[]') as string[];
    } catch {
      tags = [];
    }
    const stylePrompt = `${narratorStyle}. ${tags.join(' ')}`.trim();

    try {
      if (usingElevenV3 && premiumVoice) {
        try {
          const synth = await callElevenTts({
            text: cleanText,
            providerVoiceId: premiumVoice.fal_voice,
            languageCode: premiumVoice.language_code,
            speed: safeSpeed,
          });
          const audioRef = await callSaveAudio(
            `projects/${params.projectId}/voice_${sc.id}_${Date.now()}.wav`,
            synth.wavBuffer,
          );
          const totalDurationMs = synth.durationMs + sc.pause_after_ms;
          outcomes.push({
            sceneId: sc.id,
            ok: true,
            audioRef,
            wordTimings: synth.wordTimings ?? null,
            speechDurationMs: synth.durationMs,
            totalDurationMs,
            charactersBilled: synth.charactersBilled,
            usedFallback: false,
            voiceFallbackFrom: null,
          });
          continue;
        } catch (elevenErr) {
          if (!standardVoice) throw elevenErr;
          const fallback = await callGeminiTts({
            text: cleanText,
            prebuiltVoiceName: standardVoice.prebuilt_gemini_voice,
            narratorStyle: stylePrompt,
            voiceSpeed: safeSpeed,
          });
          const audioRef = await callSaveAudio(
            `projects/${params.projectId}/voice_${sc.id}_${Date.now()}.wav`,
            fallback.wavBuffer,
          );
          const totalDurationMs = fallback.durationMs + sc.pause_after_ms;
          outcomes.push({
            sceneId: sc.id,
            ok: true,
            audioRef,
            wordTimings: null,
            speechDurationMs: fallback.durationMs,
            totalDurationMs,
            charactersBilled: fallback.characters,
            usedFallback: true,
            voiceFallbackFrom: premiumVoice.id,
          });
          continue;
        }
      }

      if (!standardVoice) {
        throw new Error('NO_STANDARD_VOICE');
      }
      const synth = await callGeminiTts({
        text: cleanText,
        prebuiltVoiceName: standardVoice.prebuilt_gemini_voice,
        narratorStyle: stylePrompt,
        voiceSpeed: safeSpeed,
      });
      const audioRef = await callSaveAudio(
        `projects/${params.projectId}/voice_${sc.id}_${Date.now()}.wav`,
        synth.wavBuffer,
      );
      const totalDurationMs = synth.durationMs + sc.pause_after_ms;
      outcomes.push({
        sceneId: sc.id,
        ok: true,
        audioRef,
        wordTimings: null,
        speechDurationMs: synth.durationMs,
        totalDurationMs,
        charactersBilled: synth.characters,
        usedFallback: false,
        voiceFallbackFrom: null,
      });
    } catch (err) {
      const classified = classifyGeminiError(err, 'tts');
      outcomes.push({
        sceneId: sc.id,
        ok: false,
        speechDurationMs: 0,
        totalDurationMs: sc.duration_ms,
        charactersBilled: 0,
        usedFallback: false,
        voiceFallbackFrom: null,
        errorKey: classified.errorKey,
      });
    }
  }

  const succeeded = outcomes.filter((o) => o.ok && o.audioRef);
  const failed = outcomes.filter((o) => !o.ok || !o.audioRef);

  if (succeeded.length === 0) {
    refundCreditsToOriginalLots({
      userId: params.userId,
      amount: quote.voiceCredits,
      projectId: params.projectId,
      jobId: ttsJobId,
      meta: { reason: 'add_voice_all_scenes_failed' },
    });
    return {
      ok: false,
      httpStatus: 502,
      errorKey: failed[0]?.errorKey || 'pipeline.errorTtsFailed',
      refundedCredits: quote.voiceCredits,
    };
  }

  // Calculate delivered TTS credits & refund any failed scenes or under-estimated duration
  let deliveredCredits = 0;
  if (usingElevenV3) {
    const elevenDeliveredChars = succeeded
      .filter((s) => !s.usedFallback)
      .reduce((sum, s) => sum + Math.max(0, s.charactersBilled), 0);
    const elevenCredits =
      elevenDeliveredChars > 0
        ? calculateElevenV3Credits({ characters: elevenDeliveredChars, settings: pricingSettings }).credits
        : 0;
    const fallbackDeliveredSec = succeeded
      .filter((s) => s.usedFallback)
      .reduce((sum, s) => sum + Math.max(0.5, s.speechDurationMs / 1000), 0);
    const fallbackCredits =
      fallbackDeliveredSec > 0
        ? Math.ceil(fallbackDeliveredSec * (prices.voice_standard_per_sec ?? 0.3))
        : 0;
    deliveredCredits = Math.min(quote.voiceCredits, elevenCredits + fallbackCredits);
  } else {
    const deliveredSpeechSec = succeeded.reduce(
      (sum, s) => sum + Math.max(0.5, s.speechDurationMs / 1000),
      0,
    );
    const proportionalCap = Math.round(quote.voiceCredits * (succeeded.length / Math.max(1, scenes.length)));
    deliveredCredits = Math.min(
      quote.voiceCredits,
      Math.max(1, Math.min(proportionalCap, Math.ceil(deliveredSpeechSec * speechRate))),
    );
  }

  const ttsRefund = Math.max(0, quote.voiceCredits - deliveredCredits);
  const netTtsCharged = quote.voiceCredits - ttsRefund;

  let totalDurationMs = 0;
  let renderJobId: string | null = null;
  let renderReserved = 0;
  const now = new Date().toISOString();

  const applyTx = db.transaction(() => {
    if (ttsRefund > 0) {
      refundCreditsToOriginalLots({
        userId: params.userId,
        amount: ttsRefund,
        projectId: params.projectId,
        jobId: ttsJobId,
        meta: {
          reason: failed.length > 0 ? 'add_voice_partial_failure_refund' : 'add_voice_duration_refund',
          succeeded_scenes: succeeded.length,
          failed_scenes: failed.length,
        },
      });
    }

    const updateOkScene = db.prepare(
      `UPDATE scenes
       SET audio_url = ?,
           word_timings_json = ?,
           duration_ms = ?,
           voice_status = 'ready',
           voice_outdated = 0,
           voice_fallback_from = ?,
           last_error = NULL
       WHERE id = ?`,
    );
    const updateFailScene = db.prepare(
      "UPDATE scenes SET voice_status = 'failed', voice_outdated = 0, last_error = ? WHERE id = ?",
    );

    for (const out of outcomes) {
      if (out.ok && out.audioRef) {
        updateOkScene.run(
          out.audioRef,
          out.wordTimings ? JSON.stringify(out.wordTimings) : null,
          out.totalDurationMs,
          out.voiceFallbackFrom,
          out.sceneId,
        );
      } else {
        updateFailScene.run(out.errorKey || 'pipeline.errorTtsFailed', out.sceneId);
      }
      totalDurationMs += out.totalDurationMs;
    }

    const nextCaptionsEnabled =
      params.enableCaptions !== undefined
        ? (params.enableCaptions ? 1 : 0)
        : (project.captions_enabled ?? 1);
    const newLengthTier = Math.max(15, Math.round(totalDurationMs / 1000));

    db.prepare(
      `UPDATE projects
       SET narration_source = 'ai',
           voice_id = ?,
           voice_provider = ?,
           premium_voice_id = ?,
           voice_speed = ?,
           captions_enabled = ?,
           length_tier = ?,
           credits_final = COALESCE(credits_final, 0) + ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      quote.voiceId,
      usingElevenV3 ? 'eleven_v3' : 'gemini',
      usingElevenV3 && premiumVoice ? premiumVoice.id : null,
      safeSpeed,
      nextCaptionsEnabled,
      newLengthTier,
      netTtsCharged,
      now,
      params.projectId,
    );

    if (params.renderAfter !== false && !hasActiveJobForProject(params.projectId, 'render_video')) {
      const candidateJobId = crypto.randomUUID();
      if (quote.renderCredits > 0) {
        const rRes = reserveCredits(
          params.userId,
          quote.renderCredits,
          params.projectId,
          candidateJobId,
        );
        if (rRes.ok) {
          renderReserved = quote.renderCredits;
          renderJobId = candidateJobId;
        }
      } else {
        renderJobId = candidateJobId;
      }

      if (renderJobId) {
        db.prepare(
          `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, eta_seconds, meta_json, attempts, created_at, updated_at)
           VALUES (?, ?, 'render_video', 'render_video', 'queued', 'render_prep', 'reel.renderStepSegments', 2, 2, 0, ?, NULL, ?, 1, ?, ?)`,
        ).run(
          renderJobId,
          params.projectId,
          scenes.length,
          JSON.stringify({ credits_reserved: renderReserved, trigger: 'add_voice' }),
          now,
          now,
        );
      }
    }
  });

  applyTx();

  if (renderJobId) {
    callEnqueueRender(params.projectId, renderJobId);
  }

  return {
    ok: true,
    voiceCreditsCharged: netTtsCharged,
    voiceCreditsRefunded: ttsRefund,
    renderCredits: renderReserved,
    renderJobId,
    succeededScenes: succeeded.length,
    failedScenes: failed.length,
    totalDurationMs,
    balance: getUserCreditBalance(params.userId),
  };
}
