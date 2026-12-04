import crypto from 'node:crypto';
import {
  DEFAULT_PRICE_TABLE,
  MAX_PROJECT_CHARACTERS,
} from '../../src/shared/credits.ts';
import {
  CAPTION_PRESETS,
  MOTION_PRESETS,
  type AspectRatio,
  type CaptionPreset,
  type CharacterConsistencyMode,
  type MotionPreset,
  type VideoClipRegenQuote,
  type VideoSceneRegenQuote,
  type VoiceProvider,
  type WordTimestamp,
} from '../../src/shared/types.ts';
import { clampSfxSceneDurationSec } from '../../src/shared/reelAddonsPricing.ts';
import {
  getSfxPricing,
  getVideoTierPricing,
  MAX_VIDEO_PROMPT_CHARS,
  resolveGeminiAccountTier,
  VIDEO_TIERS,
  VIDEO_TIER_SPECS,
  type VideoTier,
} from '../../src/shared/videoPricing.ts';

function normalizeVideoTier(raw: string | null | undefined): VideoTier {
  const clean = (raw || '').trim().toLowerCase();
  return (VIDEO_TIERS as readonly string[]).includes(clean)
    ? (clean as VideoTier)
    : 'standard';
}
import {
  db,
  getAdminUnitCostSettings,
  getKeyScenesCharacterShare,
  getPremiumVoiceById,
  getPriceMap,
  getUserCreditBalance,
  getVideoClipByIndex,
  getVideoPricingSettings,
  listVideoClipsForProject,
  listVideoScenesForProject,
  recordFreeVideoUsage,
  recordVideoCostLedgerEntry,
  refundCreditsToOriginalLots,
  reserveCredits,
  settleStoppedVideoProjectCredits,
  touchJobHeartbeat,
  updateVideoClipRow,
  updateVideoSceneRow,
  type VideoClipRow,
  type VideoSceneRow,
} from '../db.ts';
import {
  createJobAbortError,
  ensureStyleCardInPrompt,
  generateSceneSfxPrompts,
  generateVideoStoryPlan,
  isCallerAbortError,
  synthesizeSceneVoiceWav,
} from '../gemini.ts';
import { generateVisualImage } from '../imageGen.ts';
import { updateJobAndEmit } from '../jobEvents.ts';
import { probeAudioDurationMsWithFfprobe, type AllowedMime } from '../mediaValidate.ts';
import { dispatchJobCompletionNotification } from '../notifications.ts';
import { loadProjectCharactersAndRefs, loadStyleReferenceBuffers } from '../pipeline.ts';
import {
  extractLastFrameFromStorageRef,
  getRenderJobSignature,
  stitchFullModeVideoClips,
} from '../renderer.ts';
import { getActiveStyleById } from '../store/sqliteStore.ts';
import { getUploadRow, saveGeneratedAudioToStorage } from '../store/supabaseStore.ts';
import { resolveSignedUrl } from '../supabase.ts';
import {
  defaultElevenV3VoiceProvider,
  ELEVEN_SFX_ENDPOINT_ID,
  ELEVEN_V3_ENDPOINT_ID,
  generateFalSoundEffect,
} from '../audio/falAudio.ts';
import type { SynthesizeVoiceRequest, SynthesizeVoiceResult } from '../audio/voiceProvider.ts';
import {
  generateOrResumeVideoClip,
  normalizeExplicitOrientation,
  resolveVideoModelSfxInstruction,
  type VideoProviderOps,
} from './provider.ts';
import { moderateVideoPrompt } from './safety.ts';

const activeVideoJobs = new Set<string>();
const activeVideoControllers = new Map<string, AbortController>();
const stopRequestedVideoJobs = new Set<string>();

export function releaseActiveVideoGenerationJob(jobId: string): void {
  const controller = activeVideoControllers.get(jobId);
  if (controller && !controller.signal.aborted) {
    controller.abort(createJobAbortError());
  }
  activeVideoControllers.delete(jobId);
  activeVideoJobs.delete(jobId);
  stopRequestedVideoJobs.delete(jobId);
}

function isVideoStopRequested(projectId: string, jobId: string): boolean {
  if (stopRequestedVideoJobs.has(jobId)) return true;
  if (activeVideoControllers.get(jobId)?.signal.aborted) return true;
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

function hasJobSettlementOrRefund(projectId: string, jobId: string): boolean {
  const row = db
    .prepare(
      "SELECT id FROM credit_ledger WHERE project_id = ? AND job_id = ? AND reason IN ('settle', 'refund') LIMIT 1",
    )
    .get(projectId, jobId);
  return Boolean(row);
}

function logVideoCost(
  projectId: string,
  provider: string,
  model: string,
  step: string,
  units: number,
  estimatedUsd: number,
): void {
  try {
    db.prepare(
      'INSERT INTO cost_logs (id, project_id, provider, model, step, units, estimated_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      crypto.randomUUID(),
      projectId,
      provider,
      model,
      step,
      units,
      estimatedUsd,
      new Date().toISOString(),
    );
  } catch (err) {
    console.warn('[video:cost_logs] write failed:', err);
  }
}

interface VideoProjectRow {
  id: string;
  user_id: string;
  title: string;
  topic: string;
  project_kind: string;
  reel_language: string | null;
  style_id: string | null;
  character_id: string | null;
  character_ids_json: string | null;
  character_mode: string | null;
  voice_id: string | null;
  voice_speed: number | null;
  voice_provider: string | null;
  premium_voice_id: string | null;
  sfx_enabled?: number | null;
  caption_preset: string | null;
  caption_font?: string | null;
  captions_enabled: number | null;
  aspect_ratio: string | null;
  length_tier: number | null;
  video_tier: string | null;
  video_mode: string | null;
  video_source_upload_id: string | null;
  video_options_json: string | null;
  credits_quoted: number;
  credits_final: number;
  is_free_watermarked: number;
  status: string;
  generation_state_json: string | null;
  rendered_video_ref: string | null;
  thumbnail_url: string | null;
}

interface ParsedVideoOptions {
  storyMode: boolean;
  chainLastFrame: boolean;
  hasCustomTitle: boolean;
  narration: boolean;
  sfx: boolean;
  nativeAudio: boolean;
  planId: string | null;
}

function readVideoOptions(raw: string | null | undefined): ParsedVideoOptions {
  if (!raw) {
    return {
      storyMode: false,
      chainLastFrame: false,
      hasCustomTitle: false,
      narration: false,
      sfx: false,
      nativeAudio: true,
      planId: null,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const sfx = Boolean(parsed?.sfx);
    return {
      storyMode: Boolean(parsed?.storyMode),
      chainLastFrame: Boolean(parsed?.chainLastFrame),
      hasCustomTitle: Boolean(parsed?.hasCustomTitle),
      narration: Boolean(parsed?.narration),
      sfx,
      nativeAudio: parsed?.nativeAudio !== undefined ? Boolean(parsed.nativeAudio) : !sfx,
      planId: typeof parsed?.planId === 'string' && parsed.planId.trim() ? parsed.planId.trim() : null,
    };
  } catch {
    return {
      storyMode: false,
      chainLastFrame: false,
      hasCustomTitle: false,
      narration: false,
      sfx: false,
      nativeAudio: true,
      planId: null,
    };
  }
}

export const NARRATION_AMBIENT_PROMPT_SUFFIX =
  'ambient sound only, no speech, no dialogue, no music';

/**
 * When narration is enabled on a video project, instruct the underlying video generator
 * to produce ambient environmental audio without competing speech/dialogue/music.
 * When narration is off, prompt stays completely unchanged.
 */
export function applyNarrationAudioPromptRule(
  prompt: string,
  narrationEnabled: boolean,
): string {
  const clean = prompt.trim();
  if (!narrationEnabled) return prompt;
  if (/no speech,\s*no dialogue,\s*no music/i.test(clean)) {
    return clean;
  }
  const stripped = clean.replace(/[,\s]+$/, '');
  return stripped
    ? `${stripped}, ${NARRATION_AMBIENT_PROMPT_SUFFIX}`
    : NARRATION_AMBIENT_PROMPT_SUFFIX;
}

function trimNarrationToFitRatio(text: string, targetSec: number, actualSec: number): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!clean) return clean;
  const words = clean.split(' ');
  if (words.length <= 2) return clean;
  const ratio = Math.max(0.3, Math.min(0.92, (targetSec * 0.9) / Math.max(0.2, actualSec)));
  const targetWordCount = Math.max(2, Math.min(words.length - 1, Math.floor(words.length * ratio)));
  return words.slice(0, targetWordCount).join(' ').replace(/[,;:\-]+$/, '') + '.';
}

function extendSceneDurationWithinTierLimit(
  tier: VideoTier,
  currentPlannedSec: number,
  neededVoiceSec: number,
): number {
  const spec = VIDEO_TIER_SPECS[tier] ?? VIDEO_TIER_SPECS.standard;
  const desired = Math.ceil(neededVoiceSec);
  if (spec.allowedClipDurations && spec.allowedClipDurations.length > 0) {
    const sorted = [...spec.allowedClipDurations].sort((a, b) => a - b);
    const matching = sorted.find((d) => d >= desired && d >= currentPlannedSec);
    return matching ?? sorted[sorted.length - 1];
  }
  return Math.max(currentPlannedSec, Math.min(spec.maxClipSeconds, desired));
}

function normalizeCaptionPresetSafe(raw: string | null | undefined): CaptionPreset {
  if (raw && (CAPTION_PRESETS as readonly string[]).includes(raw)) {
    return raw as CaptionPreset;
  }
  return 'bold_pop';
}

function resolveProjectStyle(styleId: string | null | undefined): {
  id: string;
  name: string;
  style_card: string;
  image_cost_multiplier: number;
} | null {
  if (styleId) {
    const active = getActiveStyleById(styleId);
    if (active) return active;
    const anyMatch = db
      .prepare('SELECT id, name, style_card, image_cost_multiplier FROM styles WHERE id = ?')
      .get(styleId) as
      | { id: string; name: string; style_card: string; image_cost_multiplier: number }
      | undefined;
    if (anyMatch) return anyMatch;
  }
  const fallback = db
    .prepare('SELECT id, name, style_card, image_cost_multiplier FROM styles WHERE active = 1 ORDER BY rowid ASC LIMIT 1')
    .get() as
    | { id: string; name: string; style_card: string; image_cost_multiplier: number }
    | undefined;
  return fallback ?? null;
}

function loadProjectCharacterMetaSync(project: {
  character_id?: string | null;
  character_ids_json?: string | null;
  character_mode?: string | null;
}): {
  characters: Array<{ id: string; name: string; master_asset_url: string }>;
  characterMode: CharacterConsistencyMode;
} {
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
  const uniqueIds = Array.from(new Set(ids)).slice(0, MAX_PROJECT_CHARACTERS);
  const characters: Array<{ id: string; name: string; master_asset_url: string }> = [];
  for (const id of uniqueIds) {
    const row = db
      .prepare('SELECT id, name, master_asset_url FROM characters WHERE id = ?')
      .get(id) as { id: string; name: string; master_asset_url: string } | undefined;
    if (row) characters.push(row);
  }
  const characterMode: CharacterConsistencyMode =
    characters.length === 0
      ? 'off'
      : project.character_mode === 'key_scenes' || project.character_mode === 'every_scene'
        ? project.character_mode
        : project.character_mode === 'off'
          ? 'off'
          : 'every_scene';
  return { characters, characterMode };
}

function computeKeyframeCreditsForScene(params: {
  orientation: AspectRatio;
  styleMult: number;
  featuresCharacter: boolean;
  characterMode: CharacterConsistencyMode;
  prices: Record<string, number>;
}): number {
  const landscapeMult =
    params.orientation === '16:9'
      ? Number(params.prices.landscape_multiplier ?? DEFAULT_PRICE_TABLE.landscape_multiplier)
      : 1;
  const stdImageCredits = Number(params.prices.image_standard ?? DEFAULT_PRICE_TABLE.image_standard);
  const charImageCredits = Number(params.prices.image_character ?? DEFAULT_PRICE_TABLE.image_character);
  const unit =
    params.featuresCharacter && params.characterMode !== 'off'
      ? charImageCredits
      : stdImageCredits;
  return Math.max(1, Math.round(unit * Math.max(1, params.styleMult) * landscapeMult));
}

function readGenerationState(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function saveGenerationState(projectId: string, patch: Record<string, unknown>): void {
  const row = db
    .prepare('SELECT generation_state_json FROM projects WHERE id = ?')
    .get(projectId) as { generation_state_json?: string | null } | undefined;
  const next = { ...readGenerationState(row?.generation_state_json), ...patch };
  db.prepare('UPDATE projects SET generation_state_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(next),
    new Date().toISOString(),
    projectId,
  );
}

export interface VideoPipelineOverrides {
  providerOps?: Partial<VideoProviderOps>;
  moderatePromptFn?: typeof moderateVideoPrompt;
  storyPlanFn?: typeof generateVideoStoryPlan;
  generateImageFn?: typeof generateVisualImage;
  extractLastFrameFn?: typeof extractLastFrameFromStorageRef;
  stitchFn?: typeof stitchFullModeVideoClips;
  resolveUrlFn?: (ref: string) => Promise<string>;
  synthesizeGeminiVoiceFn?: typeof synthesizeSceneVoiceWav;
  synthesizeElevenV3Fn?: (req: SynthesizeVoiceRequest) => Promise<SynthesizeVoiceResult>;
  probeAudioDurationMsFn?: (buffer: Buffer, mime?: AllowedMime) => Promise<number | null>;
  saveAudioFn?: (storagePath: string, wavBuffer: Buffer) => Promise<string>;
  shortenNarrationFn?: (params: {
    text: string;
    targetSeconds: number;
    actualSeconds: number;
    languageName?: string;
  }) => Promise<string>;
  generateSfxPromptsFn?: typeof generateSceneSfxPrompts;
  generateSfxFn?: typeof generateFalSoundEffect;
}

/**
 * Background worker for full-mode & hybrid-mode AI video generation (Veo 3.1 Lite / Gemini Omni Flash 1.2 + animated images + Phase 5 SFX).
 * - Resumes queued/processing clips by polling their stored fal_job_handle (never re-submitting).
 * - Skips clips/scenes already in 'ready' status with media refs.
 * - Refunds unspent credits idempotently on permanent failure.
 */
export async function runGenerateVideoJob(
  projectId: string,
  jobId: string,
  overrides?: VideoPipelineOverrides,
): Promise<void> {
  if (activeVideoJobs.has(jobId)) return;
  activeVideoJobs.add(jobId);

  const controller = new AbortController();
  activeVideoControllers.set(jobId, controller);
  const heartbeatTimer = setInterval(() => touchJobHeartbeat(jobId), 20_000);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  touchJobHeartbeat(jobId);

  let creditsReserved = 0;
  let isFreeClip = false;

  try {
    const project = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as VideoProjectRow | undefined;
    if (!project || project.project_kind !== 'video') return;

    const jobRow = db.prepare('SELECT status, meta_json FROM jobs WHERE id = ?').get(jobId) as
      | { status: string; meta_json?: string | null }
      | undefined;
    if (!jobRow || jobRow.status === 'completed' || jobRow.status === 'failed' || jobRow.status === 'stopped') {
      return;
    }

    try {
      const meta = jobRow.meta_json
        ? (JSON.parse(jobRow.meta_json) as { credits_reserved?: number; is_free_clip?: boolean })
        : {};
      creditsReserved =
        meta.credits_reserved !== undefined && Number.isFinite(Number(meta.credits_reserved))
          ? Math.max(0, Number(meta.credits_reserved))
          : project.credits_quoted;
      isFreeClip = Boolean(meta.is_free_clip);
    } catch {
      creditsReserved = project.credits_quoted;
    }

    const tier: VideoTier = normalizeVideoTier(project.video_tier ?? 'standard');
    const orientation: AspectRatio = normalizeExplicitOrientation(project.aspect_ratio);
    const targetTotalSec = Math.max(1, Number(project.length_tier ?? 8));
    const isWatermarked = Boolean(project.is_free_watermarked);
    const settings = getVideoPricingSettings();
    const unitCosts = getAdminUnitCostSettings();
    const videoOptions = readVideoOptions(project.video_options_json);
    const storyMode = videoOptions.storyMode;
    const chainLastFrame = storyMode && videoOptions.chainLastFrame;
    const narrationEnabled = videoOptions.narration;
    const isProjectSfxEnabled =
      !isWatermarked && settings.sfx_enabled && (Boolean(project.sfx_enabled) || videoOptions.sfx);
    const wantNativeAudio = !isProjectSfxEnabled && videoOptions.nativeAudio;

    let clips = listVideoClipsForProject(projectId);
    let sceneRows = listVideoScenesForProject(projectId);
    const animatedSceneCountInitial = sceneRows.filter((s) => s.source_type === 'animated_image').length;
    const totalVisualUnits = Math.max(1, clips.length + animatedSceneCountInitial);

    if (clips.length === 0 && animatedSceneCountInitial === 0) {
      throw Object.assign(new Error('NO_VIDEO_CLIPS_PLANNED'), {
        errorKey: 'pipeline.errorGeneric',
      });
    }

    // 1. Prompt moderation (fail closed, checkpointed)
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'validate',
      messageKey: 'pipeline.step_validate',
      eventStatus: 'running',
      progressPct: 6,
      completedUnits: 0,
      totalUnits: totalVisualUnits + 1,
    });

    const genState = readGenerationState(project.generation_state_json);
    if (genState.moderated !== true) {
      const modFn = overrides?.moderatePromptFn ?? moderateVideoPrompt;
      const mod = await modFn(project.topic, controller.signal);
      if (!mod.allowed) {
        throw Object.assign(new Error(mod.message || 'VIDEO_PROMPT_MODERATED'), {
          errorKey: mod.reasonKey || 'pipeline.errorModeration',
        });
      }
      saveGenerationState(projectId, { moderated: true });
    }

    if (isVideoStopRequested(projectId, jobId)) {
      throw createJobAbortError();
    }

    // 2. Resolve first-frame source image + style + recurring character references
    const resolveUrl =
      overrides?.resolveUrlFn ??
      ((ref: string) => resolveSignedUrl(ref, 3600));

    let sourceImageUrl: string | null = null;
    if (project.video_source_upload_id) {
      const uploadRow = await getUploadRow(project.video_source_upload_id, project.user_id);
      if (!uploadRow || uploadRow.kind !== 'image' || uploadRow.status !== 'ready') {
        throw Object.assign(new Error('VIDEO_SOURCE_IMAGE_MISSING'), {
          errorKey: 'uploads.failed',
        });
      }
      sourceImageUrl = await resolveUrl(
        `storage://${uploadRow.storage_bucket}/${uploadRow.storage_path}`,
      );
    }

    const activeStyle = resolveProjectStyle(project.style_id);
    const styleReferences =
      (storyMode || animatedSceneCountInitial > 0) && activeStyle
        ? await loadStyleReferenceBuffers(activeStyle.id)
        : [];
    const {
      characters: projectCharacters,
      characterReferences,
      characterMode,
    } = await loadProjectCharactersAndRefs(project);
    const characterRefUrls =
      characterMode !== 'off' && projectCharacters.length > 0
        ? (
            await Promise.all(
              projectCharacters.map((c) =>
                c.master_asset_url ? resolveUrl(c.master_asset_url).catch(() => '') : Promise.resolve(''),
              ),
            )
          ).filter(Boolean)
        : [];

    // 2b. Story Mode Gemini planning: full script -> per-scene style-locked prompts + sfx_prompt
    if (storyMode && genState.storyPlanned !== true) {
      updateJobAndEmit({
        jobId,
        projectId,
        type: 'generate_reel',
        step: 'script',
        messageKey: 'pipeline.step_script',
        eventStatus: 'running',
        progressPct: 10,
        completedUnits: 0,
        totalUnits: totalVisualUnits + 1,
      });

      const sceneIndices =
        sceneRows.length > 0
          ? sceneRows.map((s) => s.scene_index).sort((a, b) => a - b)
          : Array.from(new Set(clips.map((c) => c.scene_index))).sort((a, b) => a - b);
      const sceneDurations = sceneIndices.map((idx) => {
        const scRow = sceneRows.find((s) => s.scene_index === idx);
        if (scRow) return Math.max(1, scRow.planned_seconds);
        return clips
          .filter((c) => c.scene_index === idx)
          .reduce((sum, c) => sum + Math.max(1, c.billed_seconds), 0);
      });
      const langRow = project.reel_language
        ? (db.prepare('SELECT name FROM languages WHERE code = ?').get(project.reel_language) as
            | { name: string }
            | undefined)
        : undefined;

      const storyBalance = getUserCreditBalance(project.user_id);
      const storyPlanFn = overrides?.storyPlanFn ?? generateVideoStoryPlan;
      const plan = await storyPlanFn({
        concept: project.topic,
        durationSeconds: targetTotalSec,
        sceneDurations,
        aspectRatio: orientation,
        styleName: activeStyle?.name ?? 'Cinematic Film',
        styleCard:
          activeStyle?.style_card ??
          'Rich cinematic lighting, natural filmic grain, grounded realistic textures.',
        characters: projectCharacters.map((c) => ({
          name: c.name,
          description_card: c.description_card,
        })),
        characterMode,
        keyScenesShare: getKeyScenesCharacterShare(),
        chainLastFrame,
        languageName: langRow?.name ?? 'English',
        accountTier: resolveGeminiAccountTier(storyBalance, settings),
        textSettings: settings,
        abortSignal: controller.signal,
      });

      const nowPlan = new Date().toISOString();
      const existingScenes = listVideoScenesForProject(projectId);
      db.transaction(() => {
        if (!videoOptions.hasCustomTitle && plan.title.trim()) {
          db.prepare('UPDATE projects SET title = ?, updated_at = ? WHERE id = ?').run(
            plan.title.trim().slice(0, 100),
            nowPlan,
            projectId,
          );
        }

        saveGenerationState(projectId, {
          storyPlanned: true,
          storyScript: plan.full_script,
        });

        for (const scRow of existingScenes) {
          const matchedScene =
            plan.scenes.find((s) => s.scene_index === scRow.scene_index) ??
            plan.scenes[scRow.scene_index] ??
            plan.scenes[0];
          if (matchedScene) {
            const lockedPrompt = activeStyle?.style_card
              ? ensureStyleCardInPrompt(
                  matchedScene.visual_prompt,
                  activeStyle.style_card,
                  matchedScene.narration_beat,
                )
              : matchedScene.visual_prompt;
            updateVideoSceneRow(scRow.id, {
              prompt: lockedPrompt,
              narration_text: matchedScene.narration_beat,
              sfx_prompt: matchedScene.sfx_prompt,
              features_character: matchedScene.features_character ? 1 : 0,
            });
          }
        }

        for (const clip of clips) {
          const matchedScene =
            plan.scenes.find((s) => s.scene_index === clip.scene_index) ??
            plan.scenes[clip.scene_index] ??
            plan.scenes[0];
          if (matchedScene) {
            const lockedPrompt = activeStyle?.style_card
              ? ensureStyleCardInPrompt(
                  matchedScene.visual_prompt,
                  activeStyle.style_card,
                  matchedScene.narration_beat,
                )
              : matchedScene.visual_prompt;
            updateVideoClipRow(clip.id, {
              prompt: lockedPrompt,
              sfx_prompt: matchedScene.sfx_prompt,
              scene_narration: matchedScene.narration_beat,
              features_character: matchedScene.features_character ? 1 : 0,
            });
          }
        }
      })();

      clips = listVideoClipsForProject(projectId);
      sceneRows = listVideoScenesForProject(projectId);
    }

    // 2c. Per-scene narration synthesis (optional, off by default)
    if (narrationEnabled) {
      const videoScenes = listVideoScenesForProject(projectId);
      const pricesMap = getPriceMap();
      const langRow = project.reel_language
        ? (db.prepare('SELECT name FROM languages WHERE code = ?').get(project.reel_language) as
            | { name: string }
            | undefined)
        : undefined;
      const voiceRow = project.voice_id
        ? (db
            .prepare('SELECT id, prebuilt_gemini_voice FROM voices WHERE id = ?')
            .get(project.voice_id) as { id: string; prebuilt_gemini_voice: string } | undefined)
        : undefined;
      const geminiVoiceName = voiceRow?.prebuilt_gemini_voice || 'Kore';
      const chosenPremiumVoice =
        project.voice_provider === 'eleven_v3' && project.premium_voice_id
          ? getPremiumVoiceById(project.premium_voice_id)
          : undefined;
      const usePremiumInitial = Boolean(
        project.voice_provider === 'eleven_v3' && chosenPremiumVoice?.enabled,
      );

      const synthGeminiFn = overrides?.synthesizeGeminiVoiceFn ?? synthesizeSceneVoiceWav;
      const synthElevenFn =
        overrides?.synthesizeElevenV3Fn ??
        ((req: SynthesizeVoiceRequest) => defaultElevenV3VoiceProvider.synthesize(req));
      const probeDurationMsFn =
        overrides?.probeAudioDurationMsFn ??
        ((buf: Buffer, mime: AllowedMime = 'audio/wav') => probeAudioDurationMsWithFfprobe(buf, mime));
      const saveAudioFn = overrides?.saveAudioFn ?? saveGeneratedAudioToStorage;

      const recordedMismatches: Array<{
        scene_index: number;
        voice_seconds: number;
        scene_seconds: number;
      }> = Array.isArray(genState.durationMismatches)
        ? [...(genState.durationMismatches as Array<{ scene_index: number; voice_seconds: number; scene_seconds: number }>)]
        : [];

      const synthesizeOnePass = async (params: {
        text: string;
        preferPremium: boolean;
        sceneRow: VideoSceneRow;
      }): Promise<{
        wavBuffer: Buffer;
        durationMs: number;
        characters: number;
        wholesaleUsd: number;
        wordTimings: WordTimestamp[] | null;
        providerUsed: VoiceProvider;
        fallbackFrom: string | null;
        fallbackRefundCredits: number;
        fallbackNetCredits: number;
      }> => {
        if (params.preferPremium && chosenPremiumVoice) {
          try {
            const out = await synthElevenFn({
              text: params.text,
              providerVoiceId: chosenPremiumVoice.fal_voice,
              languageCode: chosenPremiumVoice.language_code,
              speed: project.voice_speed ?? 1.0,
              abortSignal: controller.signal,
            });
            const probedMs = await probeDurationMsFn(out.wavBuffer, 'audio/wav').catch(
              () => out.durationMs,
            );
            const resolvedMs = probedMs && probedMs > 0 ? probedMs : out.durationMs;
            return {
              wavBuffer: out.wavBuffer,
              durationMs: resolvedMs,
              characters: out.charactersBilled || params.text.length,
              wholesaleUsd: out.estimatedWholesaleUsd,
              wordTimings: out.wordTimings,
              providerUsed: 'eleven_v3',
              fallbackFrom: null,
              fallbackRefundCredits: 0,
              fallbackNetCredits: params.sceneRow.credits_charged,
            };
          } catch (elevenErr) {
            if (isCallerAbortError(elevenErr, controller.signal) || isVideoStopRequested(projectId, jobId)) {
              throw elevenErr;
            }
            console.warn(
              `[video:pipeline] scene ${params.sceneRow.scene_index} Eleven v3 failed, falling back to Gemini:`,
              elevenErr,
            );
            const fallback = await synthGeminiFn({
              text: params.text,
              prebuiltVoiceName: geminiVoiceName,
              narratorStyle: activeStyle?.name || 'Clear expressive storyteller',
              languageCode: project.reel_language ?? undefined,
              voiceSpeed: project.voice_speed ?? 1.0,
              rateLimitLane: 'voice',
              abortSignal: controller.signal,
            });
            const probedMs = await probeDurationMsFn(fallback.wavBuffer, 'audio/wav').catch(
              () => fallback.durationMs,
            );
            const durationMs = probedMs && probedMs > 0 ? probedMs : fallback.durationMs;
            const stdRate = pricesMap.voice_standard_per_sec ?? DEFAULT_PRICE_TABLE.voice_standard_per_sec;
            const fallbackCredits = Math.min(
              params.sceneRow.credits_charged,
              Math.max(0, Math.ceil(Math.max(1, durationMs / 1000) * stdRate)),
            );
            const diffRefund = isWatermarked
              ? 0
              : Math.max(0, params.sceneRow.credits_charged - fallbackCredits - params.sceneRow.credits_refunded);
            return {
              wavBuffer: fallback.wavBuffer,
              durationMs,
              characters: fallback.characters || params.text.length,
              wholesaleUsd: Number(((params.text.length / 1000) * 0.004).toFixed(6)),
              wordTimings: null,
              providerUsed: 'gemini',
              fallbackFrom: chosenPremiumVoice.id,
              fallbackRefundCredits: diffRefund,
              fallbackNetCredits: fallbackCredits,
            };
          }
        }

        const std = await synthGeminiFn({
          text: params.text,
          prebuiltVoiceName: geminiVoiceName,
          narratorStyle: activeStyle?.name || 'Clear expressive storyteller',
          languageCode: project.reel_language ?? undefined,
          voiceSpeed: project.voice_speed ?? 1.0,
          rateLimitLane: 'voice',
          abortSignal: controller.signal,
        });
        const probedMs = await probeDurationMsFn(std.wavBuffer, 'audio/wav').catch(
          () => std.durationMs,
        );
        const resolvedStdMs = probedMs && probedMs > 0 ? probedMs : std.durationMs;
        return {
          wavBuffer: std.wavBuffer,
          durationMs: resolvedStdMs,
          characters: std.characters || params.text.length,
          wholesaleUsd: Number(((params.text.length / 1000) * 0.004).toFixed(6)),
          wordTimings: null,
          providerUsed: 'gemini',
          fallbackFrom: null,
          fallbackRefundCredits: 0,
          fallbackNetCredits: params.sceneRow.credits_charged,
        };
      };

      for (const scRow of videoScenes) {
        if (isVideoStopRequested(projectId, jobId)) {
          throw createJobAbortError();
        }
        if (scRow.voice_status === 'ready' && scRow.voice_audio_ref) {
          continue;
        }
        const initialText = scRow.narration_text.trim();
        if (!initialText) {
          updateVideoSceneRow(scRow.id, {
            voice_status: 'ready',
            voice_seconds: 0,
            last_error: null,
          });
          continue;
        }

        updateJobAndEmit({
          jobId,
          projectId,
          type: 'generate_reel',
          step: 'voice',
          messageKey: 'pipeline.step_voice',
          eventStatus: 'running',
          progressPct: 11,
          completedUnits: 0,
          totalUnits: totalVisualUnits + 1,
        });

        try {
          let activeText = initialText;
          let pass = await synthesizeOnePass({
            text: activeText,
            preferPremium: usePremiumInitial,
            sceneRow: scRow,
          });

          // Apply any Eleven v3 -> Gemini price difference refund idempotently right after fallback
          let refundedSoFar = scRow.credits_refunded;
          if (pass.fallbackFrom && pass.fallbackRefundCredits > 0) {
            const refRes = refundCreditsToOriginalLots({
              userId: project.user_id,
              amount: pass.fallbackRefundCredits,
              projectId,
              jobId,
              meta: {
                reason: 'eleven_v3_fallback_to_gemini',
                scene_index: scRow.scene_index,
                fallback_from: pass.fallbackFrom,
              },
            });
            refundedSoFar += refRes.refunded;
            updateVideoSceneRow(scRow.id, {
              credits_refunded: refundedSoFar,
              voice_fallback_from: pass.fallbackFrom,
              voice_provider: 'gemini',
            });
          }

          let voiceSec = Number((pass.durationMs / 1000).toFixed(3));
          let plannedSec = scRow.planned_seconds;

          // Step 1 of duration fit: if narration > planned scene duration, shorten narration first
          if (voiceSec > plannedSec + 0.15) {
            const shortened = overrides?.shortenNarrationFn
              ? (
                  await overrides.shortenNarrationFn({
                    text: activeText,
                    targetSeconds: plannedSec,
                    actualSeconds: voiceSec,
                    languageName: langRow?.name ?? 'English',
                  })
                ).trim()
              : trimNarrationToFitRatio(activeText, plannedSec, voiceSec);

            if (shortened && shortened !== activeText) {
              activeText = shortened;
              const rePass = await synthesizeOnePass({
                text: activeText,
                preferPremium: pass.providerUsed === 'eleven_v3',
                sceneRow: {
                  ...scRow,
                  credits_refunded: refundedSoFar,
                },
              });
              pass = {
                ...rePass,
                fallbackFrom: pass.fallbackFrom ?? rePass.fallbackFrom,
                fallbackRefundCredits: pass.fallbackRefundCredits + rePass.fallbackRefundCredits,
              };
              if (rePass.fallbackFrom && rePass.fallbackRefundCredits > 0 && !pass.fallbackFrom) {
                const refRes = refundCreditsToOriginalLots({
                  userId: project.user_id,
                  amount: rePass.fallbackRefundCredits,
                  projectId,
                  jobId,
                  meta: {
                    reason: 'eleven_v3_fallback_to_gemini',
                    scene_index: scRow.scene_index,
                  },
                });
                refundedSoFar += refRes.refunded;
                updateVideoSceneRow(scRow.id, { credits_refunded: refundedSoFar });
              }
              voiceSec = Number((pass.durationMs / 1000).toFixed(3));
            }
          }

          // Step 2 of duration fit: if still longer than planned scene, extend scene up to tier model limit (or 30s for animated_image)
          if (voiceSec > plannedSec + 0.15) {
            const isAnimScene = scRow.source_type === 'animated_image';
            const extendedSec = isAnimScene
              ? Math.max(plannedSec, Math.min(30, Math.ceil(voiceSec)))
              : extendSceneDurationWithinTierLimit(tier, plannedSec, voiceSec);
            if (extendedSec > plannedSec) {
              plannedSec = extendedSec;
              if (!isAnimScene) {
                const matchingPendingClips = clips.filter(
                  (c) =>
                    c.scene_index === scRow.scene_index &&
                    c.status === 'pending' &&
                    (!c.fal_job_handle || !c.fal_job_handle.trim()),
                );
                if (matchingPendingClips.length === 1) {
                  updateVideoClipRow(matchingPendingClips[0].id, {
                    requested_seconds: extendedSec,
                    billed_seconds: Math.max(matchingPendingClips[0].billed_seconds, extendedSec),
                  });
                }
              }
            }
          }

          // Step 3 of duration fit: report remaining mismatch cleanly
          const hasMismatch = voiceSec > plannedSec + 0.15;
          if (hasMismatch) {
            const existingMismatchIdx = recordedMismatches.findIndex(
              (m) => m.scene_index === scRow.scene_index,
            );
            const item = {
              scene_index: scRow.scene_index,
              voice_seconds: voiceSec,
              scene_seconds: plannedSec,
            };
            if (existingMismatchIdx >= 0) recordedMismatches[existingMismatchIdx] = item;
            else recordedMismatches.push(item);
            saveGenerationState(projectId, { durationMismatches: recordedMismatches });
          }

          const voiceRef = await saveAudioFn(
            `projects/${projectId}/voice_scene_${scRow.scene_index}.wav`,
            pass.wavBuffer,
          );

          updateVideoSceneRow(scRow.id, {
            narration_text: activeText,
            planned_seconds: plannedSec,
            voice_audio_ref: voiceRef,
            voice_seconds: voiceSec,
            word_timings_json: pass.wordTimings ? JSON.stringify(pass.wordTimings) : null,
            voice_provider: pass.providerUsed,
            voice_fallback_from: pass.fallbackFrom,
            duration_mismatch: hasMismatch ? 1 : 0,
            estimated_wholesale_usd: pass.wholesaleUsd,
            voice_status: 'ready',
            last_error: null,
          });

          for (const scClip of clips.filter((c) => c.scene_index === scRow.scene_index)) {
            updateVideoClipRow(scClip.id, { scene_narration: activeText });
          }

          recordVideoCostLedgerEntry({
            project_id: projectId,
            user_id: project.user_id,
            tier: pass.providerUsed === 'eleven_v3' ? 'eleven_v3' : tier,
            model:
              pass.providerUsed === 'eleven_v3'
                ? ELEVEN_V3_ENDPOINT_ID
                : 'gemini-3.8-flash-lite-tts',
            kind: 'voice',
            billed_seconds: Math.max(1, Math.round(voiceSec)),
            estimated_wholesale_usd: pass.wholesaleUsd,
            credits_charged: pass.fallbackNetCredits,
            credits_refunded: pass.fallbackRefundCredits,
            status: 'recorded',
          });
          logVideoCost(
            projectId,
            pass.providerUsed === 'eleven_v3' ? 'fal' : 'gemini',
            pass.providerUsed === 'eleven_v3'
              ? ELEVEN_V3_ENDPOINT_ID
              : 'gemini-3.8-flash-lite-tts',
            'video_voice',
            pass.characters,
            pass.wholesaleUsd,
          );
        } catch (voiceErr) {
          if (isCallerAbortError(voiceErr, controller.signal) || isVideoStopRequested(projectId, jobId)) {
            throw createJobAbortError();
          }
          const msg = voiceErr instanceof Error ? voiceErr.message : String(voiceErr);
          updateVideoSceneRow(scRow.id, {
            voice_status: 'failed',
            last_error: msg.slice(0, 400),
          });
          throw voiceErr;
        }
      }

      clips = listVideoClipsForProject(projectId);
    }

    // 3. Generate visuals per scene (both animated_image keyframes & ai_clip chains)
    const tierPricing = getVideoTierPricing(tier, settings);
    const generateImageFn = overrides?.generateImageFn ?? generateVisualImage;
    const extractLastFrameFn =
      overrides?.extractLastFrameFn ?? extractLastFrameFromStorageRef;
    sceneRows = listVideoScenesForProject(projectId);
    const scenesMap = new Map<number, VideoClipRow[]>();
    for (const c of clips) {
      const arr = scenesMap.get(c.scene_index) ?? [];
      arr.push(c);
      scenesMap.set(c.scene_index, arr);
    }
    const allSceneIndices = Array.from(
      new Set([...sceneRows.map((s) => s.scene_index), ...scenesMap.keys()]),
    ).sort((a, b) => a - b);
    const sceneRowByIndex = new Map<number, VideoSceneRow>(
      sceneRows.map((s) => [s.scene_index, s]),
    );
    const animatedScenes = sceneRows.filter((s) => s.source_type === 'animated_image');

    let completedCount =
      clips.filter((c) => c.status === 'ready' && Boolean(c.storage_ref)).length +
      animatedScenes.filter((s) => s.status === 'ready' && Boolean(s.image_ref)).length;
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'generate_clips',
      messageKey: 'pipeline.step_visuals',
      eventStatus: 'running',
      progressPct: Math.min(80, Math.round(12 + (completedCount / totalVisualUnits) * 66)),
      completedUnits: completedCount,
      totalUnits: totalVisualUnits + 1,
    });

    let projectThumbnailSet = Boolean(project.thumbnail_url && project.thumbnail_url.trim());

    const generateAnimatedImageScene = async (sc: VideoSceneRow): Promise<void> => {
      if (isVideoStopRequested(projectId, jobId)) {
        throw createJobAbortError();
      }
      if (sc.status === 'ready' && sc.image_ref) {
        return;
      }

      try {
        let imageRef = sc.image_ref;
        let imageWholesaleUsd = 0;

        if (!imageRef) {
          const useCharForScene =
            characterMode !== 'off' &&
            characterReferences.length > 0 &&
            (Boolean(sc.features_character) || characterMode === 'every_scene');

          const kf = await generateImageFn({
            prompt: sc.prompt,
            kind: 'scene_image',
            aspectRatio: orientation,
            storagePrefix: `projects/${projectId}/keyframes`,
            styleCard: activeStyle?.style_card,
            styleReferences,
            characterReferences: useCharForScene ? characterReferences : [],
            abortSignal: controller.signal,
          });
          imageRef = kf.storageRef;
          const styleMult = Math.max(1, Number(activeStyle?.image_cost_multiplier ?? 1));
          imageWholesaleUsd = Number((unitCosts.api_cost_image_usd * styleMult).toFixed(6));

          recordVideoCostLedgerEntry({
            project_id: projectId,
            user_id: project.user_id,
            tier: 'image',
            model: kf.model || 'gemini-image',
            kind: 'image',
            billed_seconds: 0,
            estimated_wholesale_usd: imageWholesaleUsd,
            credits_charged: sc.image_credits ?? 0,
            status: 'recorded',
          });
          logVideoCost(
            projectId,
            'gemini',
            kf.model || 'gemini-image',
            'video_animated_scene_image',
            1,
            imageWholesaleUsd,
          );
        }

        updateVideoSceneRow(sc.id, {
          image_ref: imageRef,
          status: 'ready',
          estimated_wholesale_usd: Number(
            ((sc.estimated_wholesale_usd || 0) + imageWholesaleUsd).toFixed(6),
          ),
          last_error: null,
        });

        if (
          !projectThumbnailSet &&
          imageRef &&
          (sc.scene_index === 0 || allSceneIndices[0] === sc.scene_index)
        ) {
          projectThumbnailSet = true;
          db.prepare('UPDATE projects SET thumbnail_url = ?, updated_at = ? WHERE id = ?').run(
            imageRef,
            new Date().toISOString(),
            projectId,
          );
        }

        completedCount += 1;
        updateJobAndEmit({
          jobId,
          projectId,
          type: 'generate_reel',
          step: 'generate_clips',
          messageKey: 'pipeline.step_visuals',
          eventStatus: 'running',
          progressPct: Math.min(80, Math.round(12 + (completedCount / totalVisualUnits) * 66)),
          completedUnits: completedCount,
          totalUnits: totalVisualUnits + 1,
        });
      } catch (imgErr) {
        if (isCallerAbortError(imgErr, controller.signal) || isVideoStopRequested(projectId, jobId)) {
          throw createJobAbortError();
        }
        const msg = imgErr instanceof Error ? imgErr.message : String(imgErr);
        updateVideoSceneRow(sc.id, {
          status: 'failed',
          last_error: msg.slice(0, 400),
        });
        throw imgErr;
      }
    };

    const runSceneChain = async (
      sceneIdx: number,
      chain: VideoClipRow[],
      incomingLastFrameRef: string | null,
    ): Promise<string | null> => {
      chain.sort((a, b) => a.clip_index - b.clip_index);
      let prevRawRef: string | null = null;
      let prevRawDurationSec = 0;

      for (const clip of chain) {
        if (isVideoStopRequested(projectId, jobId)) {
          throw createJobAbortError();
        }

        if (clip.status === 'ready' && clip.storage_ref) {
          prevRawRef = clip.storage_ref;
          prevRawDurationSec = clip.actual_duration_s || clip.requested_seconds;
          continue;
        }

        let sourceClipVideoUrl: string | null = null;
        if (clip.kind === 'extend') {
          if (!prevRawRef) {
            throw new Error(`EXTEND_MISSING_PREVIOUS_CLIP_${clip.clip_index}`);
          }
          sourceClipVideoUrl = await resolveUrl(prevRawRef);
        }

        let clipSourceImageUrl: string | null = null;
        let workingClip = clip;

        if (clip.kind === 'generate') {
          let seedImageRef: string | null = clip.source_image_ref || null;

          if (!seedImageRef && storyMode && chainLastFrame && incomingLastFrameRef) {
            seedImageRef = incomingLastFrameRef;
            updateVideoClipRow(clip.id, {
              source_image_ref: seedImageRef,
              used_last_frame_seed: 1,
            });
            workingClip = {
              ...workingClip,
              source_image_ref: seedImageRef,
              used_last_frame_seed: 1,
            };
          } else if (!seedImageRef && storyMode) {
            const useCharForKeyframe =
              characterMode !== 'off' &&
              characterReferences.length > 0 &&
              (Boolean(clip.features_character) || characterMode === 'every_scene');

            const kf = await generateImageFn({
              prompt: clip.prompt,
              kind: 'scene_image',
              aspectRatio: orientation,
              storagePrefix: `projects/${projectId}/keyframes`,
              styleCard: activeStyle?.style_card,
              styleReferences,
              characterReferences: useCharForKeyframe ? characterReferences : [],
              abortSignal: controller.signal,
            });
            seedImageRef = kf.storageRef;
            updateVideoClipRow(clip.id, {
              source_image_ref: seedImageRef,
              used_last_frame_seed: 0,
            });
            workingClip = {
              ...workingClip,
              source_image_ref: seedImageRef,
              used_last_frame_seed: 0,
            };

            if (!projectThumbnailSet && sceneIdx === 0 && seedImageRef) {
              projectThumbnailSet = true;
              db.prepare('UPDATE projects SET thumbnail_url = ?, updated_at = ? WHERE id = ?').run(
                seedImageRef,
                new Date().toISOString(),
                projectId,
              );
            }
          }

          if (seedImageRef) {
            clipSourceImageUrl = await resolveUrl(seedImageRef);
          } else if (clip.scene_index === 0 && sourceImageUrl) {
            clipSourceImageUrl = sourceImageUrl;
          }
        }

        const passCharRefsForOmni =
          tier !== 'lite' &&
          clip.kind === 'generate' &&
          characterMode !== 'off' &&
          characterRefUrls.length > 0 &&
          (characterMode === 'every_scene' || Boolean(clip.features_character) || !storyMode);

        const clipWithAudioRule: VideoClipRow = {
          ...workingClip,
          prompt: applyNarrationAudioPromptRule(workingClip.prompt, narrationEnabled),
        };

        const modelSfxInstruction = resolveVideoModelSfxInstruction({
          sfxEnabled: isProjectSfxEnabled,
          wantNativeAudio,
          sfxPrompt: storyMode ? clip.sfx_prompt : undefined,
        });

        try {
          const executed = await generateOrResumeVideoClip({
            clip: clipWithAudioRule,
            orientation,
            sourceImageUrl: clipSourceImageUrl,
            sourceClipVideoUrl,
            characterReferenceUrls: passCharRefsForOmni ? characterRefUrls : undefined,
            sfxPrompt: modelSfxInstruction,
            sfxEnabled: isProjectSfxEnabled,
            wantNativeAudio,
            prevRawDurationSec,
            abortSignal: controller.signal,
            ops: overrides?.providerOps,
            onQueued: ({ jobHandle, externalRequestId }) => {
              updateVideoClipRow(clip.id, {
                status: 'queued',
                fal_job_handle: jobHandle,
                fal_request_id: externalRequestId,
                attempts: clip.attempts + 1,
                last_error: null,
              });
              touchJobHeartbeat(jobId);
            },
            onStatusUpdate: (status) => {
              updateVideoClipRow(clip.id, { status });
              touchJobHeartbeat(jobId);
            },
          });

          const wholesaleUsd = Number(
            (clip.billed_seconds * tierPricing.wholesaleUsdPerSec).toFixed(6),
          );
          updateVideoClipRow(clip.id, {
            status: 'ready',
            fal_job_handle: executed.jobHandle,
            fal_request_id: executed.externalRequestId,
            storage_ref: executed.storageRef,
            actual_duration_s: executed.actualDurationSec,
            extend_includes_source: executed.extendIncludesSource ? 1 : 0,
            estimated_wholesale_usd: wholesaleUsd,
            last_error: null,
          });

          recordVideoCostLedgerEntry({
            project_id: projectId,
            user_id: project.user_id,
            tier,
            model: clip.model,
            kind: clip.kind,
            billed_seconds: clip.billed_seconds,
            estimated_wholesale_usd: wholesaleUsd,
            credits_charged: clip.credits_charged,
            status: 'recorded',
          });
          logVideoCost(
            projectId,
            'fal',
            clip.model,
            clip.kind === 'extend' ? 'video_extend' : 'video_generate',
            clip.billed_seconds,
            wholesaleUsd,
          );

          prevRawRef = executed.storageRef;
          prevRawDurationSec = executed.actualDurationSec;
          completedCount += 1;

          updateJobAndEmit({
            jobId,
            projectId,
            type: 'generate_reel',
            step: 'generate_clips',
            messageKey: 'pipeline.step_visuals',
            eventStatus: 'running',
            progressPct: Math.min(80, Math.round(12 + (completedCount / totalVisualUnits) * 66)),
            completedUnits: completedCount,
            totalUnits: totalVisualUnits + 1,
          });
        } catch (clipErr) {
          if (isCallerAbortError(clipErr, controller.signal) || isVideoStopRequested(projectId, jobId)) {
            throw createJobAbortError();
          }
          const msg = clipErr instanceof Error ? clipErr.message : String(clipErr);
          updateVideoClipRow(clip.id, {
            status: 'failed',
            last_error: msg.slice(0, 400),
          });
          throw clipErr;
        }
      }

      return prevRawRef;
    };

    if (chainLastFrame) {
      let prevSceneLastFrameRef: string | null = null;
      for (let idx = 0; idx < allSceneIndices.length; idx++) {
        const sceneIdx = allSceneIndices[idx];
        const scRow = sceneRowByIndex.get(sceneIdx);
        const chain = scenesMap.get(sceneIdx) ?? [];
        if (scRow?.source_type === 'animated_image' && chain.length === 0) {
          await generateAnimatedImageScene(scRow);
          prevSceneLastFrameRef = null;
          continue;
        }
        const finalSceneVideoRef = await runSceneChain(sceneIdx, chain, prevSceneLastFrameRef);
        const nextIdx = allSceneIndices[idx + 1];
        const nextRow = nextIdx !== undefined ? sceneRowByIndex.get(nextIdx) : undefined;
        const nextIsAiClip =
          nextIdx !== undefined && (!nextRow || nextRow.source_type === 'ai_clip');
        if (nextIsAiClip && finalSceneVideoRef) {
          const lastClipInScene = chain[chain.length - 1];
          try {
            prevSceneLastFrameRef = await extractLastFrameFn(
              projectId,
              lastClipInScene?.clip_index ?? sceneIdx,
              finalSceneVideoRef,
            );
          } catch (extractErr) {
            console.warn(
              `[video:pipeline] last-frame extraction skipped for scene ${sceneIdx}:`,
              extractErr,
            );
            prevSceneLastFrameRef = null;
          }
        } else {
          prevSceneLastFrameRef = null;
        }
      }
    } else {
      const tasks: Array<Promise<unknown>> = [];
      for (const scRow of animatedScenes) {
        tasks.push(generateAnimatedImageScene(scRow));
      }
      for (const [sceneIdx, chain] of Array.from(scenesMap.entries()).sort(([a], [b]) => a - b)) {
        tasks.push(runSceneChain(sceneIdx, chain, null));
      }
      await Promise.all(tasks);
    }

    if (isVideoStopRequested(projectId, jobId)) {
      throw createJobAbortError();
    }

    // 3b. Phase 5 Sound Effects (SFX) stage (paid only, non-critical failure refunds scene sfx_credits)
    if (isProjectSfxEnabled) {
      const refreshedForSfx = listVideoScenesForProject(projectId);
      const eligibleSfxScenes = refreshedForSfx.filter((sc) => {
        if (sc.source_type === 'animated_image') return true;
        return Boolean(settings.sfx_apply_to_animated_scenes);
      });

      const isFromConfirmedPlan = Boolean(videoOptions.planId);
      if (!isFromConfirmedPlan) {
        const scenesNeedingPrompts = eligibleSfxScenes.filter((sc) => !sc.sfx_prompt.trim());
        if (scenesNeedingPrompts.length > 0) {
          const langRow = project.reel_language
            ? (db.prepare('SELECT name FROM languages WHERE code = ?').get(project.reel_language) as
                | { name: string }
                | undefined)
            : undefined;
          const genSfxPromptsFn = overrides?.generateSfxPromptsFn ?? generateSceneSfxPrompts;
          try {
            const promptRes = await genSfxPromptsFn({
              topic: project.topic,
              languageName: langRow?.name ?? 'English',
              scenes: scenesNeedingPrompts.map((sc) => ({
                idx: sc.scene_index,
                narration_text: sc.narration_text || sc.prompt,
                image_prompt: sc.prompt,
                features_character: Boolean(sc.features_character),
              })),
              abortSignal: controller.signal,
            });
            const byIdx = new Map(promptRes.prompts.map((p) => [p.idx, p.sfx_prompt]));
            for (const sc of scenesNeedingPrompts) {
              const p = (byIdx.get(sc.scene_index) || 'Subtle ambient environmental room tone').trim();
              sc.sfx_prompt = p;
              updateVideoSceneRow(sc.id, { sfx_prompt: p });
            }
          } catch (promptErr) {
            if (isCallerAbortError(promptErr, controller.signal)) {
              throw promptErr;
            }
            console.warn('[video:pipeline] SFX prompt generation failed; using safe fallback:', promptErr);
            for (const sc of scenesNeedingPrompts) {
              sc.sfx_prompt = 'Subtle ambient environmental texture';
              updateVideoSceneRow(sc.id, { sfx_prompt: sc.sfx_prompt });
            }
          }
        }
      }

      const pendingSfxScenes = eligibleSfxScenes.filter(
        (sc) => !sc.sfx_url && Boolean(sc.sfx_prompt.trim()),
      );
      if (pendingSfxScenes.length > 0) {
        updateJobAndEmit({
          jobId,
          projectId,
          type: 'generate_reel',
          step: 'sfx',
          messageKey: 'pipeline.step_sfx',
          eventStatus: 'running',
          progressPct: 83,
          completedUnits: completedCount,
          totalUnits: totalVisualUnits + 1,
        });

        const generateSfxFn = overrides?.generateSfxFn ?? generateFalSoundEffect;
        const sfxPricing = getSfxPricing(settings);
        const batchSize = 4;
        for (let bStart = 0; bStart < pendingSfxScenes.length; bStart += batchSize) {
          const batch = pendingSfxScenes.slice(bStart, bStart + batchSize);
          await Promise.all(
            batch.map(async (sc) => {
              if (isVideoStopRequested(projectId, jobId)) {
                throw createJobAbortError();
              }
              const sfxDurSec = clampSfxSceneDurationSec(
                sc.planned_seconds,
                settings.sfx_seconds_per_scene,
              );
              const fallbackSceneCredits = Math.max(
                1,
                Math.ceil(sfxDurSec * sfxPricing.creditsPerSec),
              );
              const refundableSfxCredits = isWatermarked
                ? 0
                : Math.max(0, (sc.sfx_credits ?? fallbackSceneCredits) - (sc.sfx_refunded ?? 0));
              try {
                const sfxOut = await generateSfxFn({
                  prompt: sc.sfx_prompt,
                  durationSeconds: sfxDurSec,
                  abortSignal: controller.signal,
                  saveAudioFn: overrides?.saveAudioFn,
                });
                updateVideoSceneRow(sc.id, {
                  sfx_url: sfxOut.storageRef,
                  sfx_duration_ms: sfxOut.durationMs,
                  sfx_error: null,
                  estimated_wholesale_usd: Number(
                    ((sc.estimated_wholesale_usd || 0) + sfxOut.estimatedWholesaleUsd).toFixed(6),
                  ),
                });
                recordVideoCostLedgerEntry({
                  project_id: projectId,
                  user_id: project.user_id,
                  tier: 'sfx',
                  model: ELEVEN_SFX_ENDPOINT_ID,
                  kind: 'sfx',
                  billed_seconds: sfxOut.cacheHit ? 0 : Math.max(1, Math.round(sfxDurSec)),
                  estimated_wholesale_usd: sfxOut.estimatedWholesaleUsd,
                  credits_charged: sc.sfx_credits ?? fallbackSceneCredits,
                  status: 'recorded',
                });
              } catch (sfxErr) {
                if (
                  isCallerAbortError(sfxErr, controller.signal) ||
                  isVideoStopRequested(projectId, jobId)
                ) {
                  throw sfxErr;
                }
                const errMsg = sfxErr instanceof Error ? sfxErr.message : 'SFX generation failed';
                console.warn(
                  `[video:pipeline] non-critical SFX failed for scene ${sc.scene_index}:`,
                  errMsg,
                );
                let actualSfxRefunded = 0;
                if (refundableSfxCredits > 0) {
                  actualSfxRefunded = refundCreditsToOriginalLots({
                    userId: project.user_id,
                    amount: refundableSfxCredits,
                    projectId,
                    jobId,
                    meta: {
                      reason: 'sfx_scene_failed',
                      scene_index: sc.scene_index,
                      error: errMsg.slice(0, 160),
                    },
                  }).refunded;
                }
                updateVideoSceneRow(sc.id, {
                  sfx_url: null,
                  sfx_duration_ms: 0,
                  sfx_error: errMsg.slice(0, 160),
                  sfx_refunded: (sc.sfx_refunded ?? 0) + actualSfxRefunded,
                });
                recordVideoCostLedgerEntry({
                  project_id: projectId,
                  user_id: project.user_id,
                  tier: 'sfx',
                  model: ELEVEN_SFX_ENDPOINT_ID,
                  kind: 'sfx',
                  billed_seconds: 0,
                  estimated_wholesale_usd: 0,
                  credits_charged: 0,
                  credits_refunded: actualSfxRefunded,
                  status: 'refunded',
                });
              }
            }),
          );
        }
      }
    }

    if (isVideoStopRequested(projectId, jobId)) {
      throw createJobAbortError();
    }

    // 4. Unified timeline stitch (mixed ai_clip + animated_image + SFX + narration + captions + watermark)
    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'stitch',
      messageKey: 'reel.renderStepConcat',
      eventStatus: 'running',
      progressPct: 88,
      completedUnits: totalVisualUnits,
      totalUnits: totalVisualUnits + 1,
    });

    const readyClips = listVideoClipsForProject(projectId);
    const finalScenes = listVideoScenesForProject(projectId);
    const computedTotalSec =
      finalScenes.length > 0
        ? Math.max(
            targetTotalSec,
            finalScenes.reduce((s, sc) => s + Math.max(1, sc.planned_seconds), 0),
          )
        : targetTotalSec;
    const stitchFn = overrides?.stitchFn ?? stitchFullModeVideoClips;
    const renderKey = `vid_${getRenderJobSignature(projectId, jobId)}`;
    const sceneAudioTracks = narrationEnabled
      ? finalScenes.map((s) => {
          let wordTimings: WordTimestamp[] | null = null;
          if (s.word_timings_json) {
            try {
              const parsed = JSON.parse(s.word_timings_json);
              if (Array.isArray(parsed)) wordTimings = parsed;
            } catch {
              wordTimings = null;
            }
          }
          return {
            sceneIndex: s.scene_index,
            narrationText: s.narration_text,
            voiceStorageRef: s.voice_audio_ref,
            voiceSeconds: s.voice_seconds,
            wordTimings,
          };
        })
      : undefined;

    const useUnifiedTimeline =
      finalScenes.some((s) => s.source_type === 'animated_image') || isProjectSfxEnabled;
    const unifiedScenes = useUnifiedTimeline
      ? finalScenes.map((s) => {
          let wordTimings: WordTimestamp[] | null = null;
          if (s.word_timings_json) {
            try {
              const parsed = JSON.parse(s.word_timings_json);
              if (Array.isArray(parsed)) wordTimings = parsed;
            } catch {
              wordTimings = null;
            }
          }
          const sfxAllowedForScene =
            isProjectSfxEnabled &&
            (s.source_type === 'animated_image' || Boolean(settings.sfx_apply_to_animated_scenes));
          return {
            sceneIndex: s.scene_index,
            sourceType: (s.source_type === 'animated_image' ? 'animated_image' : 'ai_clip') as
              | 'ai_clip'
              | 'animated_image',
            targetSeconds: Math.max(1, s.planned_seconds),
            imageStorageRef: s.source_type === 'animated_image' ? s.image_ref : null,
            motionPreset: (MOTION_PRESETS.includes(s.motion_preset as MotionPreset)
              ? s.motion_preset
              : 'slow_zoom_in') as MotionPreset,
            narrationText: s.narration_text,
            voiceStorageRef: narrationEnabled ? s.voice_audio_ref : null,
            voiceSeconds: narrationEnabled ? s.voice_seconds : null,
            wordTimings,
            sfxStorageRef: sfxAllowedForScene ? s.sfx_url : null,
            sfxDurationMs: sfxAllowedForScene ? s.sfx_duration_ms : 0,
          };
        })
      : undefined;

    const stitched = await stitchFn({
      projectId,
      renderKey,
      aspectRatio: orientation,
      targetTotalSec: computedTotalSec,
      isWatermarked,
      narration: narrationEnabled,
      captionsEnabled: narrationEnabled ? Boolean(project.captions_enabled ?? 1) : false,
      captionPreset: normalizeCaptionPresetSafe(project.caption_preset),
      captionFont: project.caption_font ?? null,
      languageCode: project.reel_language ?? null,
      sfxEnabled: isProjectSfxEnabled,
      sfxMixDb: settings.sfx_mix_db,
      sceneAudioTracks,
      ...(unifiedScenes ? { unifiedScenes } : {}),
      clips: readyClips.map((c) => ({
        clipIndex: c.clip_index,
        sceneIndex: c.scene_index,
        kind: c.kind,
        storageRef: c.storage_ref || '',
        requestedSeconds: c.requested_seconds,
        extendIncludesSource: Boolean(c.extend_includes_source),
      })),
    });

    const now = new Date().toISOString();
    const totalWholesaleUsd =
      readyClips.reduce((sum, c) => sum + Number(c.estimated_wholesale_usd || 0), 0) +
      finalScenes.reduce((sum, s) => sum + Number(s.estimated_wholesale_usd || 0), 0);

    db.transaction(() => {
      for (const scRow of finalScenes) {
        if (scRow.source_type === 'ai_clip') {
          const sceneClips = readyClips.filter((c) => c.scene_index === scRow.scene_index);
          if (sceneClips.length > 0 && sceneClips.every((c) => c.status === 'ready')) {
            updateVideoSceneRow(scRow.id, { status: 'ready' });
          }
        }
      }

      if (isFreeClip && creditsReserved === 0) {
        recordFreeVideoUsage(project.user_id, 1, totalWholesaleUsd);
      }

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
            kind: project.video_mode === 'hybrid' ? 'video_hybrid' : 'video_full',
            tier,
            credits_reserved: creditsReserved,
            clips: readyClips.length,
            animated_scenes: animatedScenes.length,
            narration: narrationEnabled,
            sfx: isProjectSfxEnabled,
          }),
          now,
        );
      }

      const netCreditsFinal = isFreeClip
        ? 0
        : readyClips.reduce((sum, c) => sum + Math.max(0, c.credits_charged - c.credits_refunded), 0) +
          finalScenes.reduce(
            (sum, s) =>
              sum +
              Math.max(0, s.credits_charged - s.credits_refunded) +
              Math.max(0, (s.image_credits ?? 0) - (s.image_refunded ?? 0)) +
              Math.max(0, (s.sfx_credits ?? 0) - (s.sfx_refunded ?? 0)),
            0,
          );

      const latestStateRow = db
        .prepare('SELECT generation_state_json FROM projects WHERE id = ?')
        .get(projectId) as { generation_state_json?: string | null } | undefined;
      const nextState = {
        ...readGenerationState(latestStateRow?.generation_state_json ?? project.generation_state_json),
        creditsSettled: true,
      };
      db.prepare(
        `UPDATE projects
         SET status = 'ready',
             credits_final = ?,
             rendered_video_ref = ?,
             rendered_aspect_ratio = ?,
             rendered_at = ?,
             thumbnail_url = CASE WHEN ? != '' THEN ? ELSE thumbnail_url END,
             completed_unseen = 1,
             generation_state_json = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        netCreditsFinal,
        stitched.storageRef,
        stitched.aspectRatio,
        now,
        stitched.thumbnailRef ?? '',
        stitched.thumbnailRef ?? '',
        JSON.stringify(nextState),
        now,
        projectId,
      );
    })();

    await dispatchJobCompletionNotification({
      userId: project.user_id,
      projectId,
      projectTitle: project.title,
      jobId,
      jobType: 'generate_reel',
      status: 'completed',
    });

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'finish',
      messageKey: 'reel.renderReady',
      eventStatus: 'completed',
      progressPct: 100,
      completedUnits: totalVisualUnits + 1,
      totalUnits: totalVisualUnits + 1,
      etaSeconds: 0,
      resultRef: stitched.storageRef,
    });
  } catch (err) {
    const now = new Date().toISOString();
    const project = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as VideoProjectRow | undefined;

    if (isCallerAbortError(err, controller.signal) || isVideoStopRequested(projectId, jobId)) {
      if (project) {
        settleStoppedVideoProjectCredits({
          projectId,
          userId: project.user_id,
          jobId,
          reason: 'user_stopped_video',
        });
      }

      updateJobAndEmit({
        jobId,
        projectId,
        type: 'generate_reel',
        step: 'stopped',
        messageKey: 'pipeline.step_stopped',
        eventStatus: 'stopped',
        progressPct: 0,
        errorKey: null,
      });
      return;
    }

    console.error(`[video:pipeline] job ${jobId} failed:`, err);
    const errorKey =
      (err as { errorKey?: string })?.errorKey || 'pipeline.errorGeneric';

    const currentClips = listVideoClipsForProject(projectId);
    const currentScenes = listVideoScenesForProject(projectId);
    const totalClipCredits = currentClips.reduce(
      (sum, c) => sum + Math.max(0, c.credits_charged),
      0,
    );
    const totalSceneVoiceCredits = currentScenes.reduce(
      (sum, s) => sum + Math.max(0, s.credits_charged),
      0,
    );
    const totalSceneImageCredits = currentScenes.reduce(
      (sum, s) => sum + Math.max(0, s.image_credits ?? 0),
      0,
    );
    const totalSceneSfxCredits = currentScenes.reduce(
      (sum, s) => sum + Math.max(0, s.sfx_credits ?? 0),
      0,
    );
    const nonClipReserved = Math.max(
      0,
      creditsReserved -
        totalClipCredits -
        totalSceneVoiceCredits -
        totalSceneImageCredits -
        totalSceneSfxCredits,
    );
    const unreadyClips = currentClips.filter((c) => c.status !== 'ready');
    const unreadyVoiceScenes = currentScenes.filter((s) => s.voice_status !== 'ready');
    const unreadyAnimatedScenes = currentScenes.filter(
      (s) => s.source_type === 'animated_image' && s.status !== 'ready',
    );
    const unreadySfxScenes = currentScenes.filter(
      (s) => !s.sfx_url && (s.sfx_credits ?? 0) > (s.sfx_refunded ?? 0),
    );
    const unreadyClipsRefundable = unreadyClips.reduce(
      (sum, c) => sum + Math.max(0, c.credits_charged - c.credits_refunded),
      0,
    );
    const unreadyVoiceRefundable = unreadyVoiceScenes.reduce(
      (sum, s) => sum + Math.max(0, s.credits_charged - s.credits_refunded),
      0,
    );
    const unreadyImageRefundable = unreadyAnimatedScenes.reduce(
      (sum, s) => sum + Math.max(0, (s.image_credits ?? 0) - (s.image_refunded ?? 0)),
      0,
    );
    const unreadySfxRefundable = unreadySfxScenes.reduce(
      (sum, s) => sum + Math.max(0, (s.sfx_credits ?? 0) - (s.sfx_refunded ?? 0)),
      0,
    );
    const refundAmount = Math.min(
      creditsReserved,
      unreadyClipsRefundable +
        unreadyVoiceRefundable +
        unreadyImageRefundable +
        unreadySfxRefundable +
        nonClipReserved,
    );

    db.transaction(() => {
      let refundedActual = 0;
      if (project && refundAmount > 0 && !hasJobSettlementOrRefund(projectId, jobId)) {
        refundedActual = refundCreditsToOriginalLots({
          userId: project.user_id,
          amount: refundAmount,
          projectId,
          jobId,
          meta: {
            reason: 'video_job_failed',
            error: err instanceof Error ? err.message : String(err),
          },
        }).refunded;
      }

      let remainingToMark = refundedActual;
      for (const uc of unreadyClips) {
        const owed = Math.max(0, uc.credits_charged - uc.credits_refunded);
        const markAmt = Math.min(owed, remainingToMark);
        remainingToMark -= markAmt;
        updateVideoClipRow(uc.id, {
          status: 'failed',
          credits_refunded: uc.credits_refunded + markAmt,
        });
      }
      for (const us of unreadyVoiceScenes) {
        const owed = Math.max(0, us.credits_charged - us.credits_refunded);
        const markAmt = Math.min(owed, remainingToMark);
        remainingToMark -= markAmt;
        updateVideoSceneRow(us.id, {
          status: 'failed',
          voice_status: 'failed',
          credits_refunded: us.credits_refunded + markAmt,
        });
      }
      for (const ui of unreadyAnimatedScenes) {
        const owed = Math.max(0, (ui.image_credits ?? 0) - (ui.image_refunded ?? 0));
        const markAmt = Math.min(owed, remainingToMark);
        remainingToMark -= markAmt;
        updateVideoSceneRow(ui.id, {
          status: 'failed',
          image_refunded: (ui.image_refunded ?? 0) + markAmt,
        });
      }
      for (const usx of unreadySfxScenes) {
        const owed = Math.max(0, (usx.sfx_credits ?? 0) - (usx.sfx_refunded ?? 0));
        const markAmt = Math.min(owed, remainingToMark);
        remainingToMark -= markAmt;
        updateVideoSceneRow(usx.id, {
          sfx_refunded: (usx.sfx_refunded ?? 0) + markAmt,
        });
      }

      const refreshedClips = listVideoClipsForProject(projectId);
      const refreshedScenes = listVideoScenesForProject(projectId);
      const retainedCredits = project?.is_free_watermarked
        ? 0
        : refreshedClips.reduce((sum, c) => sum + Math.max(0, c.credits_charged - c.credits_refunded), 0) +
          refreshedScenes.reduce(
            (sum, s) =>
              sum +
              Math.max(0, s.credits_charged - s.credits_refunded) +
              Math.max(0, (s.image_credits ?? 0) - (s.image_refunded ?? 0)) +
              Math.max(0, (s.sfx_credits ?? 0) - (s.sfx_refunded ?? 0)),
            0,
          );
      db.prepare(
        "UPDATE projects SET status = 'failed', credits_final = ?, updated_at = ? WHERE id = ?",
      ).run(retainedCredits, now, projectId);
    })();

    if (project) {
      await dispatchJobCompletionNotification({
        userId: project.user_id,
        projectId,
        projectTitle: project.title,
        jobId,
        jobType: 'generate_reel',
        status: 'failed',
        errorKey,
      });
    }

    updateJobAndEmit({
      jobId,
      projectId,
      type: 'generate_reel',
      step: 'failed',
      messageKey: errorKey,
      eventStatus: 'failed',
      progressPct: 0,
      errorKey,
    });
  } finally {
    clearInterval(heartbeatTimer);
    activeVideoControllers.delete(jobId);
    activeVideoJobs.delete(jobId);
    stopRequestedVideoJobs.delete(jobId);
  }
}

export async function requestStopVideoGenerationJob(
  projectId: string,
  userId: string,
): Promise<{
  status: 'stopping' | 'stopped' | 'already_completed' | 'failed';
  projectId: string;
  jobId: string | null;
  projectStatus: string;
  completedClips: number;
  totalClips: number;
  refundedCredits: number;
  retainedCredits: number;
}> {
  const project = db
    .prepare('SELECT id, user_id, status, project_kind FROM projects WHERE id = ?')
    .get(projectId) as
    | { id: string; user_id: string; status: string; project_kind: string }
    | undefined;

  if (!project || project.project_kind !== 'video') {
    throw Object.assign(new Error('PROJECT_NOT_FOUND'), { httpStatus: 404 });
  }
  if (project.user_id !== userId) {
    throw Object.assign(new Error('FORBIDDEN'), { httpStatus: 403 });
  }

  const clips = listVideoClipsForProject(projectId);
  const scenes = listVideoScenesForProject(projectId);
  const animatedScenes = scenes.filter((s) => s.source_type === 'animated_image');
  const completedClips =
    clips.filter((c) => c.status === 'ready').length +
    animatedScenes.filter((s) => s.status === 'ready').length;
  const totalClips = clips.length + animatedScenes.length;

  const job = db
    .prepare(
      "SELECT id, status FROM jobs WHERE project_id = ? AND (type = 'generate_reel' OR kind = 'generate_reel') ORDER BY created_at DESC LIMIT 1",
    )
    .get(projectId) as { id: string; status: string } | undefined;

  const computeRetainedCredits = () =>
    clips.reduce((s, c) => s + Math.max(0, c.credits_charged - c.credits_refunded), 0) +
    scenes.reduce(
      (s, sc) =>
        s +
        Math.max(0, sc.credits_charged - sc.credits_refunded) +
        Math.max(0, (sc.image_credits ?? 0) - (sc.image_refunded ?? 0)) +
        Math.max(0, (sc.sfx_credits ?? 0) - (sc.sfx_refunded ?? 0)),
      0,
    );

  if (project.status === 'ready' || job?.status === 'completed') {
    const retained = computeRetainedCredits();
    return {
      status: 'already_completed',
      projectId,
      jobId: job?.id ?? null,
      projectStatus: 'ready',
      completedClips,
      totalClips,
      refundedCredits: 0,
      retainedCredits: retained,
    };
  }

  if (!job) {
    const settled = settleStoppedVideoProjectCredits({
      projectId,
      userId,
      jobId: null,
      reason: 'user_stopped_without_job',
    });
    return {
      status: 'stopped',
      projectId,
      jobId: null,
      projectStatus: 'stopped_partial',
      completedClips,
      totalClips,
      refundedCredits: settled.refundedCredits,
      retainedCredits: settled.retainedCredits,
    };
  }

  if (job.status === 'stopped') {
    const settled = settleStoppedVideoProjectCredits({
      projectId,
      userId,
      jobId: job.id,
      reason: 'user_stopped_idempotent',
    });
    return {
      status: 'stopped',
      projectId,
      jobId: job.id,
      projectStatus: 'stopped_partial',
      completedClips,
      totalClips,
      refundedCredits: settled.refundedCredits,
      retainedCredits: settled.retainedCredits,
    };
  }

  if (job.status === 'failed' || project.status === 'failed') {
    const retained = computeRetainedCredits();
    return {
      status: 'failed',
      projectId,
      jobId: job.id,
      projectStatus: project.status,
      completedClips,
      totalClips,
      refundedCredits: 0,
      retainedCredits: retained,
    };
  }

  stopRequestedVideoJobs.add(job.id);
  const ctrl = activeVideoControllers.get(job.id);
  if (ctrl && !ctrl.signal.aborted) {
    ctrl.abort(createJobAbortError());
  }

  // Approved Decision 5: Immediately & idempotently refund all unsubmitted clips on Stop.
  const settled = settleStoppedVideoProjectCredits({
    projectId,
    userId,
    jobId: job.id,
    reason: 'user_stopped_video',
  });

  const isRunningInMemory = activeVideoJobs.has(job.id);
  if (isRunningInMemory) {
    db.prepare("UPDATE jobs SET status = 'stopping', current_step = 'stopping', updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      job.id,
    );
    return {
      status: 'stopping',
      projectId,
      jobId: job.id,
      projectStatus: 'stopped_partial',
      completedClips,
      totalClips,
      refundedCredits: settled.refundedCredits,
      retainedCredits: settled.retainedCredits,
    };
  }

  return {
    status: 'stopped',
    projectId,
    jobId: job.id,
    projectStatus: 'stopped_partial',
    completedClips,
    totalClips,
    refundedCredits: settled.refundedCredits,
    retainedCredits: settled.retainedCredits,
  };
}

/**
 * Approved Decision 4:
 * Resolves a clip regeneration dependency chain within a single scene_index.
 * Extension clips depend on the clip before them, so regenerating clip X regenerates X
 * and every subsequent clip in the same scene_index chain.
 */
export function resolveVideoClipRegenChain(
  clips: VideoClipRow[],
  clipIndex: number,
): {
  targetClip: VideoClipRow | null;
  precedingClip: VideoClipRow | null;
  chain: VideoClipRow[];
} {
  const sorted = [...clips].sort((a, b) => a.clip_index - b.clip_index);
  const targetClip = sorted.find((c) => c.clip_index === clipIndex) ?? null;
  if (!targetClip) {
    return { targetClip: null, precedingClip: null, chain: [] };
  }
  const precedingClip =
    [...sorted]
      .reverse()
      .find((c) => c.scene_index === targetClip.scene_index && c.clip_index < targetClip.clip_index) ??
    null;
  const chain = sorted.filter(
    (c) => c.scene_index === targetClip.scene_index && c.clip_index >= targetClip.clip_index,
  );
  return { targetClip, precedingClip, chain };
}

export function quoteVideoClipRegenChain(params: {
  projectId: string;
  userId: string;
  clipIndex: number;
}): VideoClipRegenQuote {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as VideoProjectRow | undefined;
  if (!project || project.project_kind !== 'video') {
    throw Object.assign(new Error('PROJECT_NOT_FOUND'), { httpStatus: 404 });
  }

  const allClips = listVideoClipsForProject(params.projectId);
  const { targetClip, precedingClip, chain } = resolveVideoClipRegenChain(
    allClips,
    params.clipIndex,
  );
  if (!targetClip || chain.length === 0) {
    throw Object.assign(new Error('CLIP_NOT_FOUND'), { httpStatus: 404 });
  }

  const parentReady =
    targetClip.kind !== 'extend' ||
    Boolean(precedingClip && precedingClip.status === 'ready' && precedingClip.storage_ref);

  const settings = getVideoPricingSettings();
  const prices = getPriceMap();
  const videoOptions = readVideoOptions(project.video_options_json);
  const storyMode = videoOptions.storyMode;
  const activeStyle = resolveProjectStyle(project.style_id);
  const styleMult = Math.max(1, Number(activeStyle?.image_cost_multiplier ?? 1));
  const orientation = normalizeExplicitOrientation(project.aspect_ratio);
  const characterMeta = loadProjectCharacterMetaSync(project);

  const perClip = chain.map((c) => {
    const tierPricing = getVideoTierPricing(normalizeVideoTier(c.tier), settings);
    const credits = Math.max(1, Math.round(c.billed_seconds * tierPricing.creditsPerSec));
    return {
      clipIndex: c.clip_index,
      kind: c.kind,
      billedSeconds: c.billed_seconds,
      credits,
    };
  });

  const willRegenerateKeyframe = Boolean(
    storyMode && targetClip.kind === 'generate' && !targetClip.used_last_frame_seed,
  );
  const useCharForTarget =
    characterMeta.characterMode !== 'off' &&
    characterMeta.characters.length > 0 &&
    (Boolean(targetClip.features_character) || characterMeta.characterMode === 'every_scene');
  const keyframeCredits = willRegenerateKeyframe
    ? computeKeyframeCreditsForScene({
        orientation,
        styleMult,
        featuresCharacter: useCharForTarget,
        characterMode: characterMeta.characterMode,
        prices,
      })
    : 0;

  const totalBilledSeconds = perClip.reduce((s, item) => s + item.billedSeconds, 0);
  const creditsRequired = perClip.reduce((s, item) => s + item.credits, 0) + keyframeCredits;
  const balance = getUserCreditBalance(params.userId);
  const activeCharNames =
    characterMeta.characterMode !== 'off'
      ? characterMeta.characters.map((c) => c.name)
      : [];

  return {
    clipIndex: targetClip.clip_index,
    sceneIndex: targetClip.scene_index,
    chainClipIndexes: chain.map((c) => c.clip_index),
    chainCount: chain.length,
    totalBilledSeconds,
    creditsRequired,
    keyframeCredits,
    canAfford: balance.total >= creditsRequired,
    balance,
    clipPrompt: targetClip.prompt,
    sfxPrompt: targetClip.sfx_prompt ?? '',
    isStoryMode: storyMode,
    hasRecurringCharacters: activeCharNames.length > 0,
    characterNames: activeCharNames,
    willRegenerateKeyframe,
    parentReady,
    perClip,
  };
}

/**
 * Approved Decision 4:
 * Regenerates clipIndex and every subsequent clip in its same scene_index chain:
 * quotes & reserves total credits for the full chain (+ keyframe in Story Mode),
 * validates & moderates optional promptOverride/sfxPromptOverride, preserves style & character refs,
 * regenerates sequentially, refunds unused credits if interrupted/failed mid-chain,
 * and re-stitches final.mp4 + thumbnail.
 */
export async function regenerateSingleVideoClip(
  params: {
    projectId: string;
    userId: string;
    clipIndex: number;
    promptOverride?: string;
    sfxPromptOverride?: string;
    regenerateKeyframe?: boolean;
  },
  overrides?: VideoPipelineOverrides,
): Promise<{
  ok: true;
  clip: VideoClipRow;
  clips: VideoClipRow[];
  regeneratedClipIndexes: number[];
  renderedVideoRef: string;
  thumbnailRef: string | null;
  creditsCharged: number;
  balance: ReturnType<typeof getUserCreditBalance>;
}> {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as VideoProjectRow | undefined;
  if (!project || project.project_kind !== 'video') {
    throw Object.assign(new Error('PROJECT_NOT_FOUND'), { httpStatus: 404 });
  }
  if (project.status === 'creating') {
    throw Object.assign(new Error('PROJECT_BUSY'), { httpStatus: 409 });
  }

  const allClips = listVideoClipsForProject(params.projectId);
  const { targetClip, precedingClip, chain } = resolveVideoClipRegenChain(
    allClips,
    params.clipIndex,
  );
  if (!targetClip || chain.length === 0) {
    throw Object.assign(new Error('CLIP_NOT_FOUND'), { httpStatus: 404 });
  }

  const rawPromptOverride = params.promptOverride !== undefined ? params.promptOverride.trim() : undefined;
  if (rawPromptOverride !== undefined && (rawPromptOverride.length < 3 || rawPromptOverride.length > MAX_VIDEO_PROMPT_CHARS)) {
    throw Object.assign(new Error('INVALID_VIDEO_PROMPT'), {
      httpStatus: 400,
      errorKey: 'video.invalidPrompt',
    });
  }

  const rawSfxOverride =
    params.sfxPromptOverride !== undefined ? params.sfxPromptOverride.trim() : undefined;
  if (rawSfxOverride !== undefined && rawSfxOverride.length > 400) {
    throw Object.assign(new Error('INVALID_VIDEO_SFX_PROMPT'), {
      httpStatus: 400,
      errorKey: 'video.invalidPrompt',
    });
  }

  const videoOptions = readVideoOptions(project.video_options_json);
  const storyMode = videoOptions.storyMode;
  const settings = getVideoPricingSettings();
  const isProjectSfxEnabled =
    !project.is_free_watermarked &&
    settings.sfx_enabled &&
    (Boolean(project.sfx_enabled) || videoOptions.sfx);
  const wantNativeAudio = !isProjectSfxEnabled && videoOptions.nativeAudio;
  const activeStyle = resolveProjectStyle(project.style_id);

  let nextPrompt = (rawPromptOverride ?? targetClip.prompt).trim();
  if (storyMode && activeStyle?.style_card) {
    nextPrompt = ensureStyleCardInPrompt(
      nextPrompt,
      activeStyle.style_card,
      targetClip.scene_narration || targetClip.prompt,
    );
  }
  const nextSfxPrompt = (rawSfxOverride ?? targetClip.sfx_prompt ?? '').trim();

  const modFn = overrides?.moderatePromptFn ?? moderateVideoPrompt;
  const modTarget = nextSfxPrompt ? `${nextPrompt}\nSFX: ${nextSfxPrompt}` : nextPrompt;
  const mod = await modFn(modTarget);
  if (!mod.allowed) {
    throw Object.assign(new Error(mod.message || 'VIDEO_PROMPT_MODERATED'), {
      httpStatus: 400,
      errorKey: mod.reasonKey || 'pipeline.errorModeration',
    });
  }

  const resolveUrl =
    overrides?.resolveUrlFn ?? ((ref: string) => resolveSignedUrl(ref, 3600));

  let prevRef: string | null = precedingClip?.storage_ref ?? null;
  let prevRawDurationSec = precedingClip
    ? precedingClip.actual_duration_s || precedingClip.requested_seconds
    : 0;

  if (targetClip.kind === 'extend' && !prevRef) {
    throw Object.assign(new Error('PREVIOUS_CLIP_NOT_READY'), {
      httpStatus: 400,
      errorKey: 'video.parentClipNotReady',
    });
  }

  const styleReferences =
    storyMode && activeStyle ? await loadStyleReferenceBuffers(activeStyle.id) : [];
  const {
    characters: projectCharacters,
    characterReferences,
    characterMode,
  } = await loadProjectCharactersAndRefs(project);
  const characterRefUrls =
    characterMode !== 'off' && projectCharacters.length > 0
      ? (
          await Promise.all(
            projectCharacters.map((c) =>
              c.master_asset_url ? resolveUrl(c.master_asset_url).catch(() => '') : Promise.resolve(''),
            ),
          )
        ).filter(Boolean)
      : [];

  const prices = getPriceMap();
  const orientation = normalizeExplicitOrientation(project.aspect_ratio);
  const styleMult = Math.max(1, Number(activeStyle?.image_cost_multiplier ?? 1));
  const shouldRegenTargetKeyframe = Boolean(
    storyMode &&
      targetClip.kind === 'generate' &&
      (params.regenerateKeyframe ?? !targetClip.used_last_frame_seed),
  );

  const perClipPlans = chain.map((c) => {
    const tier = normalizeVideoTier(c.tier);
    const tierPricing = getVideoTierPricing(tier, settings);
    const clipCredits = Math.max(1, Math.round(c.billed_seconds * tierPricing.creditsPerSec));
    const regenKeyframeThisClip = c.clip_index === targetClip.clip_index && shouldRegenTargetKeyframe;
    const useChar =
      characterMode !== 'off' &&
      characterReferences.length > 0 &&
      (Boolean(c.features_character) || characterMode === 'every_scene');
    const kfCredits = regenKeyframeThisClip
      ? computeKeyframeCreditsForScene({
          orientation,
          styleMult,
          featuresCharacter: useChar,
          characterMode,
          prices,
        })
      : 0;
    const credits = clipCredits + kfCredits;
    const effectivePrompt =
      rawPromptOverride === undefined
        ? c.prompt
        : c.clip_index === targetClip.clip_index || c.prompt === targetClip.prompt
          ? nextPrompt
          : c.prompt;
    const effectiveSfxPrompt =
      rawSfxOverride !== undefined && c.clip_index === targetClip.clip_index
        ? nextSfxPrompt
        : c.sfx_prompt ?? '';
    return {
      clip: c,
      tier,
      tierPricing,
      credits,
      effectivePrompt,
      effectiveSfxPrompt,
      regenKeyframeThisClip,
    };
  });

  const regenCredits = perClipPlans.reduce((sum, p) => sum + p.credits, 0);
  const regenJobId = crypto.randomUUID();

  const reserved = reserveCredits(params.userId, regenCredits, params.projectId, regenJobId);
  if (!reserved.ok) {
    throw Object.assign(new Error('INSUFFICIENT_CREDITS'), {
      httpStatus: 402,
      errorKey: 'wizard.insufficientTitle',
      needed: regenCredits,
      available: reserved.available,
    });
  }

  let sourceImageUrl: string | null = null;
  const hasStartGenerate = chain.some((c) => c.kind === 'generate' && c.scene_index === 0);
  if (hasStartGenerate && project.video_source_upload_id) {
    const uploadRow = await getUploadRow(project.video_source_upload_id, project.user_id);
    if (uploadRow && uploadRow.kind === 'image' && uploadRow.status === 'ready') {
      sourceImageUrl = await resolveUrl(
        `storage://${uploadRow.storage_bucket}/${uploadRow.storage_path}`,
      );
    }
  }

  const generateImageFn = overrides?.generateImageFn ?? generateVisualImage;
  let completedChainCount = 0;
  let unspentCreditsRemaining = regenCredits;

  try {
    for (let i = 0; i < perClipPlans.length; i++) {
      const item = perClipPlans[i];
      const clipRow = item.clip;
      const sourceClipVideoUrl =
        clipRow.kind === 'extend' && prevRef ? await resolveUrl(prevRef) : null;

      if (clipRow.kind === 'extend' && !sourceClipVideoUrl) {
        throw Object.assign(new Error('PREVIOUS_CLIP_NOT_READY'), {
          httpStatus: 400,
          errorKey: 'video.parentClipNotReady',
        });
      }

      let nextSourceImageRef = clipRow.source_image_ref;
      let nextUsedLastFrameSeed = clipRow.used_last_frame_seed;

      if (item.regenKeyframeThisClip) {
        const useCharForKeyframe =
          characterMode !== 'off' &&
          characterReferences.length > 0 &&
          (Boolean(clipRow.features_character) || characterMode === 'every_scene');
        const kf = await generateImageFn({
          prompt: item.effectivePrompt,
          kind: 'scene_image',
          aspectRatio: orientation,
          storagePrefix: `projects/${params.projectId}/keyframes`,
          bypassCache: true,
          styleCard: activeStyle?.style_card,
          styleReferences,
          characterReferences: useCharForKeyframe ? characterReferences : [],
        });
        nextSourceImageRef = kf.storageRef;
        nextUsedLastFrameSeed = 0;
      }

      let clipSourceImageUrl: string | null = null;
      if (clipRow.kind === 'generate') {
        if (nextSourceImageRef) {
          clipSourceImageUrl = await resolveUrl(nextSourceImageRef);
        } else if (clipRow.scene_index === 0 && sourceImageUrl) {
          clipSourceImageUrl = sourceImageUrl;
        }
      }

      const freshClip: VideoClipRow = {
        ...clipRow,
        prompt: applyNarrationAudioPromptRule(item.effectivePrompt, videoOptions.narration),
        sfx_prompt: item.effectiveSfxPrompt,
        source_image_ref: nextSourceImageRef,
        used_last_frame_seed: nextUsedLastFrameSeed,
        status: 'pending',
        fal_job_handle: null,
        fal_request_id: null,
      };
      updateVideoClipRow(clipRow.id, {
        prompt: item.effectivePrompt,
        sfx_prompt: item.effectiveSfxPrompt,
        source_image_ref: nextSourceImageRef,
        used_last_frame_seed: nextUsedLastFrameSeed,
        status: 'pending',
        fal_job_handle: null,
        fal_request_id: null,
        last_error: null,
      });

      const passCharRefsForOmni =
        item.tier !== 'lite' &&
        clipRow.kind === 'generate' &&
        characterMode !== 'off' &&
        characterRefUrls.length > 0 &&
        (characterMode === 'every_scene' || Boolean(clipRow.features_character) || !storyMode);

      const regenModelSfxInstruction = resolveVideoModelSfxInstruction({
        sfxEnabled: isProjectSfxEnabled,
        wantNativeAudio,
        sfxPrompt: storyMode ? item.effectiveSfxPrompt : undefined,
      });

      const executed = await generateOrResumeVideoClip({
        clip: freshClip,
        orientation,
        sourceImageUrl: clipSourceImageUrl,
        sourceClipVideoUrl,
        characterReferenceUrls: passCharRefsForOmni ? characterRefUrls : undefined,
        sfxPrompt: regenModelSfxInstruction,
        sfxEnabled: isProjectSfxEnabled,
        wantNativeAudio,
        prevRawDurationSec,
        ops: overrides?.providerOps,
        onQueued: ({ jobHandle, externalRequestId }) => {
          updateVideoClipRow(clipRow.id, {
            status: 'queued',
            fal_job_handle: jobHandle,
            fal_request_id: externalRequestId,
            attempts: clipRow.attempts + 1,
          });
        },
        onStatusUpdate: (status) => {
          updateVideoClipRow(clipRow.id, { status });
        },
      });

      const wholesaleUsd = Number(
        (clipRow.billed_seconds * item.tierPricing.wholesaleUsdPerSec).toFixed(6),
      );
      updateVideoClipRow(clipRow.id, {
        status: 'ready',
        fal_job_handle: executed.jobHandle,
        fal_request_id: executed.externalRequestId,
        storage_ref: executed.storageRef,
        actual_duration_s: executed.actualDurationSec,
        extend_includes_source: executed.extendIncludesSource ? 1 : 0,
        estimated_wholesale_usd: wholesaleUsd,
        credits_charged: clipRow.credits_charged + item.credits,
        last_error: null,
      });

      recordVideoCostLedgerEntry({
        project_id: params.projectId,
        user_id: params.userId,
        tier: item.tier,
        model: clipRow.model,
        kind: `${clipRow.kind}_regen`,
        billed_seconds: clipRow.billed_seconds,
        estimated_wholesale_usd: wholesaleUsd,
        credits_charged: item.credits,
        status: 'recorded',
      });
      logVideoCost(
        params.projectId,
        'fal',
        clipRow.model,
        'video_clip_regenerate',
        clipRow.billed_seconds,
        wholesaleUsd,
      );

      prevRef = executed.storageRef;
      prevRawDurationSec = executed.actualDurationSec;
      completedChainCount += 1;
      unspentCreditsRemaining = Math.max(0, unspentCreditsRemaining - item.credits);
    }

    const updatedClips = listVideoClipsForProject(params.projectId);
    const regenScenesBeforeSfx = listVideoScenesForProject(params.projectId);
    const targetSceneRow = regenScenesBeforeSfx.find(
      (s) => s.scene_index === targetClip.scene_index,
    );
    if (targetSceneRow) {
      updateVideoSceneRow(targetSceneRow.id, {
        prompt: nextPrompt,
        sfx_prompt: nextSfxPrompt,
        status: 'ready',
      });
      if (
        isProjectSfxEnabled &&
        settings.sfx_apply_to_animated_scenes &&
        rawSfxOverride !== undefined
      ) {
        if (!nextSfxPrompt) {
          updateVideoSceneRow(targetSceneRow.id, {
            sfx_url: null,
            sfx_duration_ms: 0,
            sfx_error: null,
          });
        } else {
          const generateSfxFn = overrides?.generateSfxFn ?? generateFalSoundEffect;
          const sfxDurSec = clampSfxSceneDurationSec(
            targetSceneRow.planned_seconds,
            settings.sfx_seconds_per_scene,
          );
          try {
            const sfxOut = await generateSfxFn({
              prompt: nextSfxPrompt,
              durationSeconds: sfxDurSec,
              saveAudioFn: overrides?.saveAudioFn,
            });
            updateVideoSceneRow(targetSceneRow.id, {
              sfx_url: sfxOut.storageRef,
              sfx_duration_ms: sfxOut.durationMs,
              sfx_error: null,
            });
          } catch (sfxErr) {
            const errMsg = sfxErr instanceof Error ? sfxErr.message : 'SFX generation failed';
            updateVideoSceneRow(targetSceneRow.id, {
              sfx_url: null,
              sfx_duration_ms: 0,
              sfx_error: errMsg.slice(0, 160),
            });
          }
        }
      }
    }

    const regenScenes = listVideoScenesForProject(params.projectId);
    const stitchFn = overrides?.stitchFn ?? stitchFullModeVideoClips;
    const renderKey = `vid_regen_${getRenderJobSignature(params.projectId, regenJobId)}`;
    const useUnifiedTimeline =
      regenScenes.some((s) => s.source_type === 'animated_image') || isProjectSfxEnabled;
    const unifiedScenes = useUnifiedTimeline
      ? regenScenes.map((s) => {
          let wordTimings: WordTimestamp[] | null = null;
          if (s.word_timings_json) {
            try {
              const parsed = JSON.parse(s.word_timings_json);
              if (Array.isArray(parsed)) wordTimings = parsed;
            } catch {
              wordTimings = null;
            }
          }
          const sfxAllowedForScene =
            isProjectSfxEnabled &&
            (s.source_type === 'animated_image' || Boolean(settings.sfx_apply_to_animated_scenes));
          return {
            sceneIndex: s.scene_index,
            sourceType: (s.source_type === 'animated_image' ? 'animated_image' : 'ai_clip') as
              | 'ai_clip'
              | 'animated_image',
            targetSeconds: Math.max(1, s.planned_seconds),
            imageStorageRef: s.source_type === 'animated_image' ? s.image_ref : null,
            motionPreset: (MOTION_PRESETS.includes(s.motion_preset as MotionPreset)
              ? s.motion_preset
              : 'slow_zoom_in') as MotionPreset,
            narrationText: s.narration_text,
            voiceStorageRef: videoOptions.narration ? s.voice_audio_ref : null,
            voiceSeconds: videoOptions.narration ? s.voice_seconds : null,
            wordTimings,
            sfxStorageRef: sfxAllowedForScene ? s.sfx_url : null,
            sfxDurationMs: sfxAllowedForScene ? s.sfx_duration_ms : 0,
          };
        })
      : undefined;

    const computedTotalSec =
      regenScenes.length > 0
        ? Math.max(
            Number(project.length_tier ?? 8),
            regenScenes.reduce((s, sc) => s + Math.max(1, sc.planned_seconds), 0),
          )
        : Math.max(1, Number(project.length_tier ?? 8));

    const stitched = await stitchFn({
      projectId: params.projectId,
      renderKey,
      aspectRatio: orientation,
      targetTotalSec: computedTotalSec,
      isWatermarked: Boolean(project.is_free_watermarked),
      narration: videoOptions.narration,
      captionsEnabled: videoOptions.narration ? Boolean(project.captions_enabled ?? 1) : false,
      captionPreset: normalizeCaptionPresetSafe(project.caption_preset),
      captionFont: project.caption_font ?? null,
      languageCode: project.reel_language ?? null,
      sfxEnabled: isProjectSfxEnabled,
      sfxMixDb: settings.sfx_mix_db,
      sceneAudioTracks: videoOptions.narration
        ? regenScenes.map((s) => {
            let wordTimings: WordTimestamp[] | null = null;
            if (s.word_timings_json) {
              try {
                const parsed = JSON.parse(s.word_timings_json);
                if (Array.isArray(parsed)) wordTimings = parsed;
              } catch {
                wordTimings = null;
              }
            }
            return {
              sceneIndex: s.scene_index,
              narrationText: s.narration_text,
              voiceStorageRef: s.voice_audio_ref,
              voiceSeconds: s.voice_seconds,
              wordTimings,
            };
          })
        : undefined,
      ...(unifiedScenes ? { unifiedScenes } : {}),
      clips: updatedClips.map((c) => ({
        clipIndex: c.clip_index,
        sceneIndex: c.scene_index,
        kind: c.kind,
        storageRef: c.storage_ref || '',
        requestedSeconds: c.requested_seconds,
        extendIncludesSource: Boolean(c.extend_includes_source),
      })),
    });

    const now = new Date().toISOString();
    const bal = getUserCreditBalance(params.userId);
    const totalNetProjectCredits = project.is_free_watermarked
      ? updatedClips.reduce((s, c) => s + Math.max(0, c.credits_charged - c.credits_refunded), 0)
      : updatedClips.reduce((s, c) => s + Math.max(0, c.credits_charged - c.credits_refunded), 0) +
        regenScenes.reduce(
          (s, sc) =>
            s +
            Math.max(0, sc.credits_charged - sc.credits_refunded) +
            Math.max(0, (sc.image_credits ?? 0) - (sc.image_refunded ?? 0)) +
            Math.max(0, (sc.sfx_credits ?? 0) - (sc.sfx_refunded ?? 0)),
          0,
        );

    db.transaction(() => {
      db.prepare(
        `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
         VALUES (?, ?, 0, 'settle', ?, ?, ?, ?, ?)`,
      ).run(
        crypto.randomUUID(),
        params.userId,
        params.projectId,
        regenJobId,
        bal.total,
        JSON.stringify({
          kind: 'video_clip_regenerate',
          clip_index: params.clipIndex,
          chain_clip_indexes: chain.map((c) => c.clip_index),
        }),
        now,
      );

      db.prepare(
        `UPDATE projects
         SET rendered_video_ref = ?,
             rendered_aspect_ratio = ?,
             rendered_at = ?,
             thumbnail_url = CASE WHEN ? != '' THEN ? ELSE thumbnail_url END,
             credits_final = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        stitched.storageRef,
        stitched.aspectRatio,
        now,
        stitched.thumbnailRef ?? '',
        stitched.thumbnailRef ?? '',
        totalNetProjectCredits,
        now,
        params.projectId,
      );
    })();

    const finalClip = getVideoClipByIndex(params.projectId, params.clipIndex)!;
    return {
      ok: true,
      clip: finalClip,
      clips: updatedClips,
      regeneratedClipIndexes: chain.map((c) => c.clip_index),
      renderedVideoRef: stitched.storageRef,
      thumbnailRef: stitched.thumbnailRef,
      creditsCharged: regenCredits,
      balance: getUserCreditBalance(params.userId),
    };
  } catch (err) {
    const failedPlan = perClipPlans[completedChainCount];
    if (failedPlan) {
      updateVideoClipRow(failedPlan.clip.id, {
        status: 'failed',
        last_error: (err instanceof Error ? err.message : String(err)).slice(0, 400),
      });
    }
    const refundAmount = Math.max(0, unspentCreditsRemaining);
    if (refundAmount > 0) {
      refundCreditsToOriginalLots({
        userId: params.userId,
        amount: refundAmount,
        projectId: params.projectId,
        jobId: regenJobId,
        meta: {
          reason: 'video_clip_regenerate_failed',
          clip_index: params.clipIndex,
          completed_in_chain: completedChainCount,
        },
      });
    }
    throw err;
  }
}

export function quoteAnimatedVideoSceneRegen(params: {
  projectId: string;
  userId: string;
  sceneIndex: number;
  sfxPromptOverride?: string;
}): VideoSceneRegenQuote {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as VideoProjectRow | undefined;
  if (!project || project.project_kind !== 'video') {
    throw Object.assign(new Error('PROJECT_NOT_FOUND'), { httpStatus: 404 });
  }

  const scenes = listVideoScenesForProject(params.projectId);
  const targetScene = scenes.find((s) => s.scene_index === params.sceneIndex);
  if (!targetScene) {
    throw Object.assign(new Error('SCENE_NOT_FOUND'), { httpStatus: 404 });
  }
  if (targetScene.source_type !== 'animated_image') {
    throw Object.assign(new Error('SCENE_NOT_ANIMATED_IMAGE'), {
      httpStatus: 400,
      errorKey: 'pipeline.errorGeneric',
    });
  }

  const settings = getVideoPricingSettings();
  const prices = getPriceMap();
  const videoOptions = readVideoOptions(project.video_options_json);
  const activeStyle = resolveProjectStyle(project.style_id);
  const styleMult = Math.max(1, Number(activeStyle?.image_cost_multiplier ?? 1));
  const orientation = normalizeExplicitOrientation(project.aspect_ratio);
  const characterMeta = loadProjectCharacterMetaSync(project);
  const useChar =
    characterMeta.characterMode !== 'off' &&
    characterMeta.characters.length > 0 &&
    (Boolean(targetScene.features_character) || characterMeta.characterMode === 'every_scene');

  const imageCredits = computeKeyframeCreditsForScene({
    orientation,
    styleMult,
    featuresCharacter: useChar,
    characterMode: characterMeta.characterMode,
    prices,
  });

  const isProjectSfxEnabled =
    !project.is_free_watermarked &&
    settings.sfx_enabled &&
    (Boolean(project.sfx_enabled) || videoOptions.sfx);
  const candidateSfx =
    params.sfxPromptOverride !== undefined
      ? params.sfxPromptOverride.trim()
      : (targetScene.sfx_prompt ?? '').trim();
  const willRegenSfx = Boolean(
    isProjectSfxEnabled &&
      candidateSfx.length > 0 &&
      (params.sfxPromptOverride !== undefined
        ? candidateSfx !== (targetScene.sfx_prompt ?? '').trim() || !targetScene.sfx_url
        : !targetScene.sfx_url),
  );
  const sfxDurSec = clampSfxSceneDurationSec(
    targetScene.planned_seconds,
    settings.sfx_seconds_per_scene,
  );
  const sfxCredits = willRegenSfx
    ? Math.max(1, Math.ceil(sfxDurSec * getSfxPricing(settings).creditsPerSec))
    : 0;

  const creditsRequired = imageCredits + sfxCredits;
  const balance = getUserCreditBalance(params.userId);
  const activeCharNames =
    characterMeta.characterMode !== 'off'
      ? characterMeta.characters.map((c) => c.name)
      : [];

  return {
    sceneIndex: targetScene.scene_index,
    sourceType: targetScene.source_type,
    plannedSeconds: targetScene.planned_seconds,
    motionPreset: (MOTION_PRESETS.includes(targetScene.motion_preset as MotionPreset)
      ? targetScene.motion_preset
      : 'slow_zoom_in') as MotionPreset,
    creditsRequired,
    imageCredits,
    sfxCredits,
    canAfford: balance.total >= creditsRequired,
    balance,
    scenePrompt: targetScene.prompt,
    sfxPrompt: targetScene.sfx_prompt ?? '',
    isStoryMode: videoOptions.storyMode,
    sfxEnabled: isProjectSfxEnabled,
    hasRecurringCharacters: activeCharNames.length > 0,
    characterNames: activeCharNames,
  };
}

/**
 * Phase 4B-2: Regenerates a single `animated_image` scene individually
 * (keyframe image + optional motion preset + optional Phase 5 SFX) and re-stitches the unified timeline.
 */
export async function regenerateAnimatedVideoScene(
  params: {
    projectId: string;
    userId: string;
    sceneIndex: number;
    promptOverride?: string;
    sfxPromptOverride?: string;
    motionPreset?: MotionPreset;
  },
  overrides?: VideoPipelineOverrides,
): Promise<{
  ok: true;
  scene: VideoSceneRow;
  scenes: VideoSceneRow[];
  renderedVideoRef: string;
  thumbnailRef: string | null;
  creditsCharged: number;
  balance: ReturnType<typeof getUserCreditBalance>;
}> {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as VideoProjectRow | undefined;
  if (!project || project.project_kind !== 'video') {
    throw Object.assign(new Error('PROJECT_NOT_FOUND'), { httpStatus: 404 });
  }
  if (project.status === 'creating') {
    throw Object.assign(new Error('PROJECT_BUSY'), { httpStatus: 409 });
  }

  const allScenes = listVideoScenesForProject(params.projectId);
  const targetScene = allScenes.find((s) => s.scene_index === params.sceneIndex);
  if (!targetScene) {
    throw Object.assign(new Error('SCENE_NOT_FOUND'), { httpStatus: 404 });
  }
  if (targetScene.source_type !== 'animated_image') {
    throw Object.assign(new Error('SCENE_NOT_ANIMATED_IMAGE'), {
      httpStatus: 400,
      errorKey: 'pipeline.errorGeneric',
    });
  }

  const rawPromptOverride =
    params.promptOverride !== undefined ? params.promptOverride.trim() : undefined;
  if (
    rawPromptOverride !== undefined &&
    (rawPromptOverride.length < 3 || rawPromptOverride.length > MAX_VIDEO_PROMPT_CHARS)
  ) {
    throw Object.assign(new Error('INVALID_VIDEO_PROMPT'), {
      httpStatus: 400,
      errorKey: 'video.invalidPrompt',
    });
  }

  const rawSfxOverride =
    params.sfxPromptOverride !== undefined ? params.sfxPromptOverride.trim() : undefined;
  if (rawSfxOverride !== undefined && rawSfxOverride.length > 400) {
    throw Object.assign(new Error('INVALID_VIDEO_SFX_PROMPT'), {
      httpStatus: 400,
      errorKey: 'video.invalidPrompt',
    });
  }

  const nextMotionPreset: MotionPreset =
    params.motionPreset && MOTION_PRESETS.includes(params.motionPreset)
      ? params.motionPreset
      : ((MOTION_PRESETS.includes(targetScene.motion_preset as MotionPreset)
          ? targetScene.motion_preset
          : 'slow_zoom_in') as MotionPreset);

  const videoOptions = readVideoOptions(project.video_options_json);
  const storyMode = videoOptions.storyMode;
  const activeStyle = resolveProjectStyle(project.style_id);
  const settings = getVideoPricingSettings();
  const unitCosts = getAdminUnitCostSettings();
  const isProjectSfxEnabled =
    !project.is_free_watermarked &&
    settings.sfx_enabled &&
    (Boolean(project.sfx_enabled) || videoOptions.sfx);

  let nextPrompt = (rawPromptOverride ?? targetScene.prompt).trim();
  if (storyMode && activeStyle?.style_card) {
    nextPrompt = ensureStyleCardInPrompt(
      nextPrompt,
      activeStyle.style_card,
      targetScene.narration_text || targetScene.prompt,
    );
  }
  const nextSfxPrompt =
    rawSfxOverride !== undefined ? rawSfxOverride : (targetScene.sfx_prompt ?? '').trim();

  const modFn = overrides?.moderatePromptFn ?? moderateVideoPrompt;
  const modTarget = nextSfxPrompt ? `${nextPrompt}\nSFX: ${nextSfxPrompt}` : nextPrompt;
  const mod = await modFn(modTarget);
  if (!mod.allowed) {
    throw Object.assign(new Error(mod.message || 'VIDEO_PROMPT_MODERATED'), {
      httpStatus: 400,
      errorKey: mod.reasonKey || 'pipeline.errorModeration',
    });
  }

  const orientation = normalizeExplicitOrientation(project.aspect_ratio);
  const prices = getPriceMap();
  const styleMult = Math.max(1, Number(activeStyle?.image_cost_multiplier ?? 1));
  const styleReferences =
    activeStyle ? await loadStyleReferenceBuffers(activeStyle.id) : [];
  const { characterReferences, characterMode } = await loadProjectCharactersAndRefs(project);
  const useChar =
    characterMode !== 'off' &&
    characterReferences.length > 0 &&
    (Boolean(targetScene.features_character) || characterMode === 'every_scene');

  const imageCredits = computeKeyframeCreditsForScene({
    orientation,
    styleMult,
    featuresCharacter: useChar,
    characterMode,
    prices,
  });

  const shouldRegenSfx = Boolean(
    isProjectSfxEnabled &&
      nextSfxPrompt.length > 0 &&
      (rawSfxOverride !== undefined
        ? rawSfxOverride !== (targetScene.sfx_prompt ?? '').trim() || !targetScene.sfx_url
        : !targetScene.sfx_url),
  );
  const sfxDurSec = clampSfxSceneDurationSec(
    targetScene.planned_seconds,
    settings.sfx_seconds_per_scene,
  );
  const sfxCredits = shouldRegenSfx
    ? Math.max(1, Math.ceil(sfxDurSec * getSfxPricing(settings).creditsPerSec))
    : 0;

  const regenCredits = imageCredits + sfxCredits;
  const regenJobId = crypto.randomUUID();
  const reserved = reserveCredits(params.userId, regenCredits, params.projectId, regenJobId);
  if (!reserved.ok) {
    throw Object.assign(new Error('INSUFFICIENT_CREDITS'), {
      httpStatus: 402,
      errorKey: 'wizard.insufficientTitle',
      needed: regenCredits,
      available: reserved.available,
    });
  }

  let imageSpent = false;
  let sfxSettled = !shouldRegenSfx;
  let actualCharged = regenCredits;

  try {
    const generateImageFn = overrides?.generateImageFn ?? generateVisualImage;
    const kf = await generateImageFn({
      prompt: nextPrompt,
      kind: 'scene_image',
      aspectRatio: orientation,
      storagePrefix: `projects/${params.projectId}/keyframes`,
      bypassCache: true,
      styleCard: activeStyle?.style_card,
      styleReferences,
      characterReferences: useChar ? characterReferences : [],
    });
    const imageWholesaleUsd = Number((unitCosts.api_cost_image_usd * styleMult).toFixed(6));
    imageSpent = true;

    updateVideoSceneRow(targetScene.id, {
      prompt: nextPrompt,
      sfx_prompt: nextSfxPrompt,
      motion_preset: nextMotionPreset,
      image_ref: kf.storageRef,
      image_credits: (targetScene.image_credits ?? 0) + imageCredits,
      status: 'ready',
      estimated_wholesale_usd: Number(
        ((targetScene.estimated_wholesale_usd || 0) + imageWholesaleUsd).toFixed(6),
      ),
      last_error: null,
    });

    recordVideoCostLedgerEntry({
      project_id: params.projectId,
      user_id: params.userId,
      tier: 'image',
      model: kf.model || 'gemini-image',
      kind: 'image_regen',
      billed_seconds: 0,
      estimated_wholesale_usd: imageWholesaleUsd,
      credits_charged: imageCredits,
      status: 'recorded',
    });

    if (isProjectSfxEnabled) {
      if (!nextSfxPrompt) {
        updateVideoSceneRow(targetScene.id, {
          sfx_url: null,
          sfx_duration_ms: 0,
          sfx_error: null,
        });
        sfxSettled = true;
      } else if (shouldRegenSfx) {
        const generateSfxFn = overrides?.generateSfxFn ?? generateFalSoundEffect;
        try {
          const sfxOut = await generateSfxFn({
            prompt: nextSfxPrompt,
            durationSeconds: sfxDurSec,
            saveAudioFn: overrides?.saveAudioFn,
          });
          sfxSettled = true;
          updateVideoSceneRow(targetScene.id, {
            sfx_url: sfxOut.storageRef,
            sfx_duration_ms: sfxOut.durationMs,
            sfx_error: null,
            sfx_credits: (targetScene.sfx_credits ?? 0) + sfxCredits,
          });
          recordVideoCostLedgerEntry({
            project_id: params.projectId,
            user_id: params.userId,
            tier: 'sfx',
            model: ELEVEN_SFX_ENDPOINT_ID,
            kind: 'sfx_regen',
            billed_seconds: sfxOut.cacheHit ? 0 : Math.max(1, Math.round(sfxDurSec)),
            estimated_wholesale_usd: sfxOut.estimatedWholesaleUsd,
            credits_charged: sfxCredits,
            status: 'recorded',
          });
        } catch (sfxErr) {
          sfxSettled = true;
          const errMsg = sfxErr instanceof Error ? sfxErr.message : 'SFX generation failed';
          let refundedSfx = 0;
          if (sfxCredits > 0) {
            refundedSfx = refundCreditsToOriginalLots({
              userId: params.userId,
              amount: sfxCredits,
              projectId: params.projectId,
              jobId: regenJobId,
              meta: {
                reason: 'sfx_scene_regen_failed',
                scene_index: targetScene.scene_index,
                error: errMsg.slice(0, 160),
              },
            }).refunded;
            actualCharged = Math.max(0, actualCharged - refundedSfx);
          }
          updateVideoSceneRow(targetScene.id, {
            sfx_url: null,
            sfx_duration_ms: 0,
            sfx_error: errMsg.slice(0, 160),
          });
          recordVideoCostLedgerEntry({
            project_id: params.projectId,
            user_id: params.userId,
            tier: 'sfx',
            model: ELEVEN_SFX_ENDPOINT_ID,
            kind: 'sfx_regen',
            billed_seconds: 0,
            estimated_wholesale_usd: 0,
            credits_charged: 0,
            credits_refunded: refundedSfx,
            status: 'refunded',
          });
        }
      }
    }

    const updatedClips = listVideoClipsForProject(params.projectId);
    const updatedScenes = listVideoScenesForProject(params.projectId);
    const stitchFn = overrides?.stitchFn ?? stitchFullModeVideoClips;
    const renderKey = `vid_sc_regen_${getRenderJobSignature(params.projectId, regenJobId)}`;

    const computedTotalSec =
      updatedScenes.length > 0
        ? Math.max(
            Number(project.length_tier ?? 8),
            updatedScenes.reduce((s, sc) => s + Math.max(1, sc.planned_seconds), 0),
          )
        : Math.max(1, Number(project.length_tier ?? 8));

    const unifiedScenes = updatedScenes.map((s) => {
      let wordTimings: WordTimestamp[] | null = null;
      if (s.word_timings_json) {
        try {
          const parsed = JSON.parse(s.word_timings_json);
          if (Array.isArray(parsed)) wordTimings = parsed;
        } catch {
          wordTimings = null;
        }
      }
      const sfxAllowedForScene =
        isProjectSfxEnabled &&
        (s.source_type === 'animated_image' || Boolean(settings.sfx_apply_to_animated_scenes));
      return {
        sceneIndex: s.scene_index,
        sourceType: (s.source_type === 'animated_image' ? 'animated_image' : 'ai_clip') as
          | 'ai_clip'
          | 'animated_image',
        targetSeconds: Math.max(1, s.planned_seconds),
        imageStorageRef: s.source_type === 'animated_image' ? s.image_ref : null,
        motionPreset: (MOTION_PRESETS.includes(s.motion_preset as MotionPreset)
          ? s.motion_preset
          : 'slow_zoom_in') as MotionPreset,
        narrationText: s.narration_text,
        voiceStorageRef: videoOptions.narration ? s.voice_audio_ref : null,
        voiceSeconds: videoOptions.narration ? s.voice_seconds : null,
        wordTimings,
        sfxStorageRef: sfxAllowedForScene ? s.sfx_url : null,
        sfxDurationMs: sfxAllowedForScene ? s.sfx_duration_ms : 0,
      };
    });

    const stitched = await stitchFn({
      projectId: params.projectId,
      renderKey,
      aspectRatio: orientation,
      targetTotalSec: computedTotalSec,
      isWatermarked: Boolean(project.is_free_watermarked),
      narration: videoOptions.narration,
      captionsEnabled: videoOptions.narration ? Boolean(project.captions_enabled ?? 1) : false,
      captionPreset: normalizeCaptionPresetSafe(project.caption_preset),
      captionFont: project.caption_font ?? null,
      languageCode: project.reel_language ?? null,
      sfxEnabled: isProjectSfxEnabled,
      sfxMixDb: settings.sfx_mix_db,
      sceneAudioTracks: videoOptions.narration
        ? updatedScenes.map((s) => {
            let wordTimings: WordTimestamp[] | null = null;
            if (s.word_timings_json) {
              try {
                const parsed = JSON.parse(s.word_timings_json);
                if (Array.isArray(parsed)) wordTimings = parsed;
              } catch {
                wordTimings = null;
              }
            }
            return {
              sceneIndex: s.scene_index,
              narrationText: s.narration_text,
              voiceStorageRef: s.voice_audio_ref,
              voiceSeconds: s.voice_seconds,
              wordTimings,
            };
          })
        : undefined,
      unifiedScenes,
      clips: updatedClips.map((c) => ({
        clipIndex: c.clip_index,
        sceneIndex: c.scene_index,
        kind: c.kind,
        storageRef: c.storage_ref || '',
        requestedSeconds: c.requested_seconds,
        extendIncludesSource: Boolean(c.extend_includes_source),
      })),
    });

    const now = new Date().toISOString();
    const bal = getUserCreditBalance(params.userId);
    const totalNetProjectCredits = project.is_free_watermarked
      ? 0
      : updatedClips.reduce((s, c) => s + Math.max(0, c.credits_charged - c.credits_refunded), 0) +
        updatedScenes.reduce(
          (s, sc) =>
            s +
            Math.max(0, sc.credits_charged - sc.credits_refunded) +
            Math.max(0, (sc.image_credits ?? 0) - (sc.image_refunded ?? 0)) +
            Math.max(0, (sc.sfx_credits ?? 0) - (sc.sfx_refunded ?? 0)),
          0,
        );

    db.transaction(() => {
      db.prepare(
        `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
         VALUES (?, ?, 0, 'settle', ?, ?, ?, ?, ?)`,
      ).run(
        crypto.randomUUID(),
        params.userId,
        params.projectId,
        regenJobId,
        bal.total,
        JSON.stringify({
          kind: 'video_animated_scene_regenerate',
          scene_index: params.sceneIndex,
        }),
        now,
      );

      db.prepare(
        `UPDATE projects
         SET rendered_video_ref = ?,
             rendered_aspect_ratio = ?,
             rendered_at = ?,
             thumbnail_url = CASE WHEN ? != '' THEN ? ELSE thumbnail_url END,
             credits_final = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        stitched.storageRef,
        stitched.aspectRatio,
        now,
        stitched.thumbnailRef ?? (params.sceneIndex === 0 ? kf.storageRef : ''),
        stitched.thumbnailRef ?? (params.sceneIndex === 0 ? kf.storageRef : ''),
        totalNetProjectCredits,
        now,
        params.projectId,
      );
    })();

    const finalScene = listVideoScenesForProject(params.projectId).find(
      (s) => s.scene_index === params.sceneIndex,
    )!;
    return {
      ok: true,
      scene: finalScene,
      scenes: listVideoScenesForProject(params.projectId),
      renderedVideoRef: stitched.storageRef,
      thumbnailRef: stitched.thumbnailRef ?? kf.storageRef,
      creditsCharged: actualCharged,
      balance: getUserCreditBalance(params.userId),
    };
  } catch (err) {
    const unspentRefund =
      (!imageSpent ? imageCredits : 0) + (!sfxSettled ? sfxCredits : 0);
    if (unspentRefund > 0) {
      refundCreditsToOriginalLots({
        userId: params.userId,
        amount: unspentRefund,
        projectId: params.projectId,
        jobId: regenJobId,
        meta: {
          reason: 'video_animated_scene_regenerate_failed',
          scene_index: params.sceneIndex,
        },
      });
    }
    if (!imageSpent) {
      updateVideoSceneRow(targetScene.id, {
        status: 'failed',
        last_error: (err instanceof Error ? err.message : String(err)).slice(0, 400),
      });
    }
    throw err;
  }
}

/**
 * Approved Decision 5 (+ Phase 4B-2 animated_image & SFX retry):
 * Retries a stopped or failed video project.
 * Quotes and reserves credits ONLY for unready clips/scenes whose credits were refunded
 * (unsubmitted AI clips, unready voice/animated_image/SFX scenes).
 * Clips/scenes already ready or already submitted to fal stay paid and resume cleanly.
 */
export function retryVideoGenerationProject(params: {
  projectId: string;
  userId: string;
  overrides?: VideoPipelineOverrides;
  startBackground?: boolean;
}): {
  ok: true;
  jobId: string;
  creditsCharged: number;
  remainingClipCount: number;
  balance: ReturnType<typeof getUserCreditBalance>;
} {
  const project = db
    .prepare("SELECT * FROM projects WHERE id = ? AND user_id = ? AND project_kind = 'video'")
    .get(params.projectId, params.userId) as VideoProjectRow | undefined;
  if (!project) {
    throw Object.assign(new Error('PROJECT_NOT_FOUND'), {
      httpStatus: 404,
      errorKey: 'reel.loadError',
    });
  }

  const activeJob = db
    .prepare(
      "SELECT id FROM jobs WHERE project_id = ? AND status IN ('queued', 'running', 'stopping') LIMIT 1",
    )
    .get(project.id);
  if (project.status === 'creating' || activeJob) {
    throw Object.assign(new Error('PROJECT_BUSY'), {
      httpStatus: 409,
      errorKey: 'reel.deleteWhileCreatingError',
    });
  }

  const clips = listVideoClipsForProject(project.id);
  const scenes = listVideoScenesForProject(project.id);
  const unreadyClips = clips.filter((c) => c.status !== 'ready');
  const unreadyVoiceScenes = scenes.filter((s) => s.voice_status !== 'ready');
  const unreadyAnimatedScenes = scenes.filter(
    (s) => s.source_type === 'animated_image' && s.status !== 'ready',
  );
  if (
    unreadyClips.length === 0 &&
    unreadyVoiceScenes.length === 0 &&
    unreadyAnimatedScenes.length === 0 &&
    project.status === 'ready'
  ) {
    throw Object.assign(new Error('ALREADY_READY'), {
      httpStatus: 409,
      errorKey: 'reel.actionError',
    });
  }

  const neededCredits = project.is_free_watermarked
    ? 0
    : unreadyClips.reduce((sum, c) => sum + Math.max(0, c.credits_refunded), 0) +
      scenes.reduce(
        (sum, s) =>
          sum +
          (s.voice_status !== 'ready' ? Math.max(0, s.credits_refunded) : 0) +
          (s.source_type === 'animated_image' && s.status !== 'ready'
            ? Math.max(0, s.image_refunded ?? 0)
            : 0) +
          (!s.sfx_url ? Math.max(0, s.sfx_refunded ?? 0) : 0),
        0,
      );

  const newJobId = crypto.randomUUID();
  const now = new Date().toISOString();
  const totalVisualUnits = Math.max(
    1,
    clips.length + scenes.filter((s) => s.source_type === 'animated_image').length,
  );

  const retryTx = db.transaction(() => {
    if (neededCredits > 0) {
      const reserved = reserveCredits(params.userId, neededCredits, project.id, newJobId);
      if (!reserved.ok) {
        return { ok: false as const, available: reserved.available };
      }
    }

    for (const uc of unreadyClips) {
      if (uc.status === 'failed') {
        updateVideoClipRow(uc.id, {
          status: 'pending',
          fal_job_handle: null,
          fal_request_id: null,
          credits_refunded: 0,
          last_error: null,
        });
      } else {
        // Stopped clip: preserve fal_job_handle if it was already submitted to fal so worker resumes polling.
        updateVideoClipRow(uc.id, {
          status: uc.fal_job_handle ? 'queued' : 'pending',
          credits_refunded: 0,
          last_error: null,
        });
      }
    }

    for (const us of scenes) {
      if (us.status !== 'ready' || us.voice_status !== 'ready' || (!us.sfx_url && (us.sfx_refunded ?? 0) > 0)) {
        updateVideoSceneRow(us.id, {
          status: us.status === 'ready' ? 'ready' : 'pending',
          voice_status: us.voice_status === 'ready' ? 'ready' : 'pending',
          credits_refunded: 0,
          image_refunded: 0,
          sfx_refunded: 0,
          sfx_error: null,
          last_error: null,
        });
      }
    }

    db.prepare("UPDATE projects SET status = 'creating', updated_at = ? WHERE id = ?").run(
      now,
      project.id,
    );
    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, meta_json, attempts, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 8, 8, 0, ?, ?, 1, ?, ?, ?)`,
    ).run(
      newJobId,
      project.id,
      totalVisualUnits + 1,
      JSON.stringify({
        credits_reserved: neededCredits,
        is_free_clip: Boolean(project.is_free_watermarked),
      }),
      now,
      now,
      now,
    );

    return { ok: true as const };
  })();

  if (!retryTx.ok) {
    throw Object.assign(new Error('INSUFFICIENT_CREDITS'), {
      httpStatus: 402,
      errorKey: 'wizard.insufficientTitle',
      upgradeReason: 'insufficient_credits',
      needed: neededCredits,
      available: retryTx.available,
    });
  }

  if (params.startBackground !== false) {
    setImmediate(() => {
      void runGenerateVideoJob(project.id, newJobId, params.overrides);
    });
  }

  return {
    ok: true,
    jobId: newJobId,
    creditsCharged: neededCredits,
    remainingClipCount: unreadyClips.length + unreadyAnimatedScenes.length,
    balance: getUserCreditBalance(params.userId),
  };
}


