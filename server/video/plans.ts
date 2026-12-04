import crypto from 'node:crypto';
import {
  MOTION_PRESETS,
  type AspectRatio,
  type CharacterConsistencyMode,
  type MotionPreset,
  type VideoMode,
  type VideoPlanData,
  type VideoPlanItem,
  type VideoPlanParams,
  type VideoPlanScene,
} from '../../src/shared/types.ts';
import { MAX_PROJECT_CHARACTERS } from '../../src/shared/credits.ts';
import {
  computeVideoPlanWholesaleUsd,
  getAccountTier,
  getMinVideoDurationSeconds,
  MAX_VIDEO_PROMPT_CHARS,
  planStoryScenes,
  proposeHybridSceneTypes,
  resolveGeminiAccountTier,
  VIDEO_TIERS,
  VIDEO_TIER_SPECS,
  type VideoTier,
} from '../../src/shared/videoPricing.ts';
import {
  db,
  expireStaleVideoPlans,
  getKeyScenesCharacterShare,
  getMonthlyVideoPlanCount,
  getUserCreditBalance,
  getVideoPlanById,
  getVideoPricingSettings,
  insertVideoPlanRow,
  recordVideoCostLedgerEntry,
  refundCreditsToOriginalLots,
  reserveCredits,
  updateVideoPlanRow,
  type VideoPlanRow,
} from '../db.ts';
import { ensureStyleCardInPrompt, generateVideoStoryPlan } from '../gemini.ts';
import { getActiveStyleById } from '../store/sqliteStore.ts';
import { moderateVideoPrompt } from './safety.ts';

export interface VideoPlanServiceOverrides {
  moderatePromptFn?: typeof moderateVideoPrompt;
  storyPlanFn?: typeof generateVideoStoryPlan;
}

export function hydrateVideoPlanRow(row: VideoPlanRow): VideoPlanItem {
  let params: VideoPlanParams;
  try {
    params = JSON.parse(row.params_json) as VideoPlanParams;
  } catch {
    params = {
      prompt: '',
      tier: 'standard',
      duration_seconds: 8,
      orientation: '9:16',
      style_id: 'realistic_human',
      character_ids: [],
      character_mode: 'off',
      chain_last_frame: false,
      language: 'en',
    };
  }
  let plan: VideoPlanData;
  try {
    plan = JSON.parse(row.plan_json) as VideoPlanData;
  } catch {
    plan = { title: '', full_script: '', scenes: [] };
  }
  return {
    id: row.id,
    user_id: row.user_id,
    project_id: row.project_id,
    params,
    plan,
    status: row.status,
    plan_cost_credits: row.plan_cost_credits,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
  };
}

export function validateSceneDurationForTier(
  tier: VideoTier,
  durationSeconds: number,
): { ok: true; seconds: number } | { ok: false; error: string } {
  const spec = VIDEO_TIER_SPECS[tier] ?? VIDEO_TIER_SPECS.standard;
  const rounded = Math.round(durationSeconds);
  if (!Number.isFinite(durationSeconds) || rounded !== durationSeconds) {
    return {
      ok: false,
      error: `${spec.label} scene duration must be a whole number of seconds.`,
    };
  }
  if (spec.allowedClipDurations && spec.allowedClipDurations.length > 0) {
    if (!spec.allowedClipDurations.includes(rounded)) {
      return {
        ok: false,
        error: `${spec.label} scenes must be ${spec.allowedClipDurations.join(', ')} seconds.`,
      };
    }
    return { ok: true, seconds: rounded };
  }
  if (rounded < spec.minClipSeconds || rounded > spec.maxClipSeconds) {
    return {
      ok: false,
      error: `${spec.label} scenes must be between ${spec.minClipSeconds} and ${spec.maxClipSeconds} seconds.`,
    };
  }
  return { ok: true, seconds: rounded };
}

export function normalizeVideoPlanCharacterSelection(input: {
  character_ids?: string[];
  character_mode?: CharacterConsistencyMode;
}): { characterIds: string[]; characterMode: CharacterConsistencyMode } {
  const rawIds = Array.isArray(input.character_ids)
    ? input.character_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const uniqueIds = Array.from(new Set(rawIds.map((s) => s.trim()))).slice(0, MAX_PROJECT_CHARACTERS);
  const mode: CharacterConsistencyMode =
    uniqueIds.length === 0
      ? 'off'
      : input.character_mode === 'off' ||
          input.character_mode === 'key_scenes' ||
          input.character_mode === 'every_scene'
        ? input.character_mode
        : 'every_scene';
  return {
    characterIds: mode === 'off' ? [] : uniqueIds,
    characterMode: mode,
  };
}

export async function createVideoStoryPlanRecord(
  params: {
    userId: string;
    userRole: 'user' | 'admin';
    prompt: string;
    tier: VideoTier;
    mode?: VideoMode;
    durationSeconds: number;
    orientation: AspectRatio;
    styleId?: string;
    characterIds?: string[];
    characterMode?: CharacterConsistencyMode;
    chainLastFrame?: boolean;
    language?: string;
  },
  overrides?: VideoPlanServiceOverrides,
): Promise<{
  plan: VideoPlanItem;
  balance: ReturnType<typeof getUserCreditBalance>;
  freeCapInfo: {
    plansUsed: number;
    plansLimit: number | null;
    plansRemaining: number | null;
  };
}> {
  const planMode: VideoMode = params.mode === 'full' ? 'full' : 'hybrid';
  const settings = getVideoPricingSettings();
  if (!settings.video_enabled && params.userRole !== 'admin') {
    throw Object.assign(new Error('VIDEO_DISABLED'), {
      httpStatus: 403,
      errorKey: 'video.disabled',
      message: 'Video generation is currently disabled.',
    });
  }

  const tier: VideoTier = (VIDEO_TIERS as readonly string[]).includes(params.tier)
    ? params.tier
    : 'standard';
  const durationSeconds = Math.ceil(params.durationSeconds);
  const balance = getUserCreditBalance(params.userId);
  const accountTier = getAccountTier(balance);
  const minDuration = getMinVideoDurationSeconds(accountTier, settings);

  if (durationSeconds < minDuration) {
    throw Object.assign(new Error('DURATION_TOO_SHORT'), {
      httpStatus: 400,
      errorKey: 'video.durationTooShort',
      minDuration,
      message: `Minimum video duration for your account is ${minDuration}s.`,
    });
  }
  if (durationSeconds > settings.video_max_duration_seconds) {
    throw Object.assign(new Error('DURATION_TOO_LONG'), {
      httpStatus: 400,
      errorKey: 'pipeline.errorGeneric',
      message: `Requested duration (${durationSeconds}s) exceeds maximum allowed (${settings.video_max_duration_seconds}s).`,
    });
  }

  let resolvedStyle = params.styleId ? getActiveStyleById(params.styleId) : undefined;
  if (params.styleId && !resolvedStyle) {
    throw Object.assign(new Error('STYLE_INACTIVE'), {
      httpStatus: 400,
      errorKey: 'wizard.submitErrorStyleInactive',
      message: 'Selected visual style is unavailable.',
    });
  }
  if (!resolvedStyle) {
    resolvedStyle = db
      .prepare('SELECT * FROM styles WHERE active = 1 ORDER BY rowid ASC LIMIT 1')
      .get() as ReturnType<typeof getActiveStyleById>;
  }

  const charSelection = normalizeVideoPlanCharacterSelection({
    character_ids: params.characterIds,
    character_mode: params.characterMode,
  });
  const projectCharacters: Array<{ id: string; name: string; description_card: string }> = [];
  if (charSelection.characterIds.length > 0 && charSelection.characterMode !== 'off') {
    for (const cid of charSelection.characterIds) {
      const charRow = db
        .prepare(
          'SELECT id, name, description_card FROM characters WHERE id = ? AND (is_preset = 1 OR user_id = ?)',
        )
        .get(cid, params.userId) as
        | { id: string; name: string; description_card: string }
        | undefined;
      if (!charRow) {
        throw Object.assign(new Error('CHARACTER_INVALID'), {
          httpStatus: 400,
          errorKey: 'wizard.submitErrorCharacterInvalid',
          message: 'Selected character is invalid.',
        });
      }
      projectCharacters.push(charRow);
    }
  }

  const languageCode = (params.language || 'en').trim().toLowerCase() || 'en';
  const langRow = db
    .prepare('SELECT name FROM languages WHERE code = ?')
    .get(languageCode) as { name: string } | undefined;

  // Enforce monthly cap for free accounts; flat planning fee for paid accounts
  const plansUsed = getMonthlyVideoPlanCount(params.userId);
  const freeCap = Math.max(0, Math.round(settings.video_plan_free_monthly_cap));
  const flatFee = Math.max(1, Math.round(settings.video_plan_credits_flat));

  let planCostCredits = 0;
  if (accountTier === 'free') {
    if (plansUsed >= freeCap) {
      throw Object.assign(new Error('VIDEO_PLAN_FREE_CAP_REACHED'), {
        httpStatus: 402,
        errorKey: 'video.planCapReached',
        upgradeReason: 'insufficient_credits',
        plansUsed,
        plansLimit: freeCap,
        message: `You have used all ${freeCap} free story plans for this month.`,
      });
    }
    planCostCredits = 0;
  } else {
    planCostCredits = flatFee;
    if (balance.total < planCostCredits) {
      throw Object.assign(new Error('INSUFFICIENT_CREDITS'), {
        httpStatus: 402,
        errorKey: 'wizard.insufficientTitle',
        upgradeReason: 'insufficient_credits',
        needed: planCostCredits,
        available: balance.total,
      });
    }
  }

  // Moderate prompt before charging or calling Gemini
  const modFn = overrides?.moderatePromptFn ?? moderateVideoPrompt;
  const mod = await modFn(params.prompt.trim());
  if (!mod.allowed) {
    throw Object.assign(new Error(mod.message || 'VIDEO_PROMPT_MODERATED'), {
      httpStatus: 400,
      errorKey: mod.reasonKey || 'pipeline.errorModeration',
      retryable: mod.retryable,
      message: mod.message,
    });
  }

  const planId = crypto.randomUUID();
  const planJobId = `plan_${planId}`;

  if (planCostCredits > 0) {
    const reserved = reserveCredits(params.userId, planCostCredits, planId, planJobId);
    if (!reserved.ok) {
      throw Object.assign(new Error('INSUFFICIENT_CREDITS'), {
        httpStatus: 402,
        errorKey: 'wizard.insufficientTitle',
        upgradeReason: 'insufficient_credits',
        needed: planCostCredits,
        available: reserved.available,
      });
    }
  }

  const initialClipSchedule = planStoryScenes(tier, durationSeconds);
  const sceneDurations = initialClipSchedule.clips.map((c) => c.duration);

  try {
    const storyPlanFn = overrides?.storyPlanFn ?? generateVideoStoryPlan;
    const styleCard =
      resolvedStyle?.style_card ??
      'Rich cinematic lighting, natural filmic grain, grounded realistic textures.';
    const geminiAccountTier = resolveGeminiAccountTier(balance, settings);
    const generated = await storyPlanFn({
      concept: params.prompt.trim(),
      durationSeconds,
      sceneDurations,
      aspectRatio: params.orientation,
      styleName: resolvedStyle?.name ?? 'Cinematic Film',
      styleCard,
      characters: projectCharacters.map((c) => ({
        name: c.name,
        description_card: c.description_card,
      })),
      characterMode: charSelection.characterMode,
      keyScenesShare: getKeyScenesCharacterShare(),
      chainLastFrame: Boolean(params.chainLastFrame),
      languageName: langRow?.name ?? 'English',
      accountTier: geminiAccountTier,
      textSettings: settings,
    });

    const proposedSourceTypes =
      planMode === 'hybrid'
        ? proposeHybridSceneTypes(sceneDurations.length, settings.video_animated_fraction)
        : sceneDurations.map(() => 'ai_clip' as const);
    const defaultMotionCycle: MotionPreset[] = [
      'slow_zoom_in',
      'push_in',
      'slow_zoom_out',
      'pan_right',
      'pan_left',
    ];

    const normalizedScenes: VideoPlanScene[] = sceneDurations.map((sec, idx) => {
      const src = generated.scenes.find((s) => s.scene_index === idx) ?? generated.scenes[idx];
      const narrationText = (src?.narration_beat ?? '').trim();
      const visualPrompt = ensureStyleCardInPrompt(
        (src?.visual_prompt ?? '').trim() || narrationText || params.prompt.trim(),
        styleCard,
        narrationText,
      ).slice(0, MAX_VIDEO_PROMPT_CHARS);
      return {
        scene_index: idx,
        source_type: proposedSourceTypes[idx] ?? 'animated_image',
        motion_preset: defaultMotionCycle[idx % defaultMotionCycle.length],
        prompt: visualPrompt,
        narration_text: narrationText.slice(0, 1200),
        sfx_prompt: (src?.sfx_prompt ?? '').trim().slice(0, 400),
        duration_seconds: sec,
        features_character: Boolean(src?.features_character),
      };
    });

    const planParams: VideoPlanParams = {
      prompt: params.prompt.trim(),
      tier,
      mode: planMode,
      duration_seconds: durationSeconds,
      orientation: params.orientation,
      style_id: resolvedStyle?.id ?? 'realistic_human',
      character_ids: charSelection.characterIds,
      character_mode: charSelection.characterMode,
      chain_last_frame: Boolean(params.chainLastFrame),
      language: languageCode,
    };

    const planData: VideoPlanData = {
      title: (generated.title || '').trim().slice(0, 100) || params.prompt.trim().slice(0, 56),
      full_script: (generated.full_script || '').trim() || params.prompt.trim(),
      scenes: normalizedScenes,
    };

    const wholesaleUsd = computeVideoPlanWholesaleUsd();
    const row = db.transaction(() => {
      const inserted = insertVideoPlanRow({
        id: planId,
        user_id: params.userId,
        params_json: JSON.stringify(planParams),
        plan_json: JSON.stringify(planData),
        status: 'draft',
        plan_cost_credits: planCostCredits,
      });

      const usedStoryModel = generated.usage?.[0]?.model || 'gemini-4-hydrogen';
      recordVideoCostLedgerEntry({
        project_id: planId,
        user_id: params.userId,
        tier,
        model: usedStoryModel,
        kind: 'plan',
        billed_seconds: 0,
        estimated_wholesale_usd: wholesaleUsd,
        credits_charged: planCostCredits,
        status: 'recorded',
      });

      return inserted;
    })();

    const updatedPlansUsed = accountTier === 'free' ? plansUsed + 1 : plansUsed;
    return {
      plan: hydrateVideoPlanRow(row),
      balance: getUserCreditBalance(params.userId),
      freeCapInfo: {
        plansUsed: updatedPlansUsed,
        plansLimit: accountTier === 'free' ? freeCap : null,
        plansRemaining:
          accountTier === 'free' ? Math.max(0, freeCap - updatedPlansUsed) : null,
      },
    };
  } catch (err) {
    if (planCostCredits > 0) {
      refundCreditsToOriginalLots({
        userId: params.userId,
        amount: planCostCredits,
        projectId: planId,
        jobId: planJobId,
        meta: {
          reason: 'video_plan_generation_failed',
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }
    throw err;
  }
}

export async function updateVideoStoryPlanRecord(
  params: {
    planId: string;
    userId: string;
    mode?: VideoMode;
    title?: string;
    fullScript?: string;
    scenes?: Array<{
      source_type?: 'ai_clip' | 'animated_image';
      motion_preset?: MotionPreset;
      prompt: string;
      narration_text?: string;
      sfx_prompt?: string;
      duration_seconds: number;
      features_character?: boolean;
    }>;
  },
  overrides?: VideoPlanServiceOverrides,
): Promise<VideoPlanItem> {
  expireStaleVideoPlans();
  const row = getVideoPlanById(params.planId);
  if (!row) {
    throw Object.assign(new Error('PLAN_NOT_FOUND'), {
      httpStatus: 404,
      errorKey: 'reel.loadError',
      message: 'Story plan not found.',
    });
  }
  if (row.user_id !== params.userId) {
    throw Object.assign(new Error('FORBIDDEN'), {
      httpStatus: 403,
      errorKey: 'reel.actionError',
      message: 'You do not have access to this story plan.',
    });
  }
  if (row.status === 'expired' || Date.parse(row.expires_at) <= Date.now()) {
    if (row.status === 'draft') {
      updateVideoPlanRow(row.id, { status: 'expired' });
    }
    throw Object.assign(new Error('PLAN_EXPIRED'), {
      httpStatus: 410,
      errorKey: 'video.planExpired',
      message: 'Story plan has expired after 24 hours. Please write a new plan.',
    });
  }
  if (row.status !== 'draft') {
    throw Object.assign(new Error('PLAN_ALREADY_CONFIRMED'), {
      httpStatus: 409,
      errorKey: 'video.planAlreadyConfirmed',
      message: 'This story plan has already been used to start video generation.',
    });
  }

  const hydrated = hydrateVideoPlanRow(row);
  const settings = getVideoPricingSettings();
  const balance = getUserCreditBalance(params.userId);
  const accountTier = getAccountTier(balance);
  const minTotalDuration = getMinVideoDurationSeconds(accountTier, settings);
  const tier = hydrated.params.tier;
  const nextMode: VideoMode =
    params.mode === 'full' || params.mode === 'hybrid'
      ? params.mode
      : hydrated.params.mode === 'full'
        ? 'full'
        : 'hybrid';

  const nextTitle =
    params.title !== undefined ? params.title.trim().slice(0, 100) : hydrated.plan.title;
  if (!nextTitle) {
    throw Object.assign(new Error('INVALID_TITLE'), {
      httpStatus: 400,
      errorKey: 'video.invalidPrompt',
      message: 'Plan title cannot be empty.',
    });
  }

  const nextFullScript =
    params.fullScript !== undefined
      ? params.fullScript.trim().slice(0, 12000)
      : hydrated.plan.full_script;

  let nextScenes: VideoPlanScene[] = hydrated.plan.scenes;
  if (params.scenes !== undefined) {
    if (!Array.isArray(params.scenes) || params.scenes.length === 0 || params.scenes.length > 60) {
      throw Object.assign(new Error('INVALID_SCENES'), {
        httpStatus: 400,
        errorKey: 'video.planScenesRequired',
        message: 'A story plan must keep at least 1 scene (max 60).',
      });
    }

    nextScenes = params.scenes.map((sc, idx) => {
      const prompt = String(sc.prompt ?? '').trim();
      if (prompt.length < 3 || prompt.length > MAX_VIDEO_PROMPT_CHARS) {
        throw Object.assign(new Error('INVALID_SCENE_PROMPT'), {
          httpStatus: 400,
          errorKey: 'video.invalidPrompt',
          message: `Scene ${idx + 1} visual prompt must be between 3 and ${MAX_VIDEO_PROMPT_CHARS} characters.`,
        });
      }
      const sourceType: 'ai_clip' | 'animated_image' =
        sc.source_type === 'animated_image' || sc.source_type === 'ai_clip'
          ? sc.source_type
          : hydrated.plan.scenes[idx]?.source_type ?? 'ai_clip';

      let validSeconds: number;
      if (sourceType === 'ai_clip') {
        const durValidation = validateSceneDurationForTier(tier, Number(sc.duration_seconds));
        if (durValidation.ok === false) {
          throw Object.assign(new Error('INVALID_SCENE_DURATION'), {
            httpStatus: 400,
            errorKey: 'video.invalidSceneDuration',
            message: `Scene ${idx + 1}: ${durValidation.error}`,
          });
        }
        validSeconds = durValidation.seconds;
      } else {
        const rawDur = Number(sc.duration_seconds);
        const rounded = Math.round(rawDur);
        if (!Number.isFinite(rawDur) || rounded !== rawDur || rounded < 1 || rounded > 30) {
          throw Object.assign(new Error('INVALID_SCENE_DURATION'), {
            httpStatus: 400,
            errorKey: 'video.invalidSceneDuration',
            message: `Scene ${idx + 1}: Animated image scenes must be whole integers between 1 and 30 seconds.`,
          });
        }
        validSeconds = rounded;
      }

      const rawMotion = sc.motion_preset ?? hydrated.plan.scenes[idx]?.motion_preset ?? 'slow_zoom_in';
      const motionPreset: MotionPreset = (MOTION_PRESETS as readonly string[]).includes(rawMotion)
        ? (rawMotion as MotionPreset)
        : 'slow_zoom_in';

      return {
        scene_index: idx,
        source_type: sourceType,
        motion_preset: motionPreset,
        prompt,
        narration_text: String(sc.narration_text ?? '').trim().slice(0, 1200),
        sfx_prompt: String(sc.sfx_prompt ?? '').trim().slice(0, 400),
        duration_seconds: validSeconds,
        features_character: Boolean(sc.features_character),
      };
    });
  } else if (params.mode && params.mode !== hydrated.params.mode) {
    // Switching mode without sending explicit scenes array updates source_type defaults cleanly
    const proposed =
      params.mode === 'hybrid'
        ? proposeHybridSceneTypes(nextScenes.length, settings.video_animated_fraction)
        : nextScenes.map(() => 'ai_clip' as const);
    nextScenes = nextScenes.map((s, idx) => ({
      ...s,
      source_type: proposed[idx] ?? 'ai_clip',
    }));
  }

  const totalDuration = nextScenes.reduce((sum, s) => sum + s.duration_seconds, 0);
  if (totalDuration < minTotalDuration) {
    throw Object.assign(new Error('DURATION_TOO_SHORT'), {
      httpStatus: 400,
      errorKey: 'video.durationTooShort',
      minDuration: minTotalDuration,
      message: `Total duration across scenes (${totalDuration}s) must be at least ${minTotalDuration}s.`,
    });
  }
  if (totalDuration > settings.video_max_duration_seconds) {
    throw Object.assign(new Error('DURATION_TOO_LONG'), {
      httpStatus: 400,
      errorKey: 'pipeline.errorGeneric',
      message: `Total duration (${totalDuration}s) exceeds maximum allowed (${settings.video_max_duration_seconds}s).`,
    });
  }

  // Run moderation on every edit before persisting
  const textToModerate = [
    nextTitle,
    nextFullScript,
    ...nextScenes.flatMap((s, i) => [
      `Scene ${i + 1}: ${s.prompt}`,
      s.narration_text ? `Narration: ${s.narration_text}` : '',
      s.sfx_prompt ? `SFX: ${s.sfx_prompt}` : '',
    ]),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);

  const modFn = overrides?.moderatePromptFn ?? moderateVideoPrompt;
  const mod = await modFn(textToModerate);
  if (!mod.allowed) {
    throw Object.assign(new Error(mod.message || 'VIDEO_PLAN_MODERATED'), {
      httpStatus: 400,
      errorKey: mod.reasonKey || 'pipeline.errorModeration',
      retryable: mod.retryable,
      message: mod.message,
    });
  }

  const nextPlanData: VideoPlanData = {
    title: nextTitle,
    full_script: nextFullScript,
    scenes: nextScenes,
  };
  const nextParams: VideoPlanParams = {
    ...hydrated.params,
    mode: nextMode,
    duration_seconds: totalDuration,
  };

  updateVideoPlanRow(row.id, {
    params_json: JSON.stringify(nextParams),
    plan_json: JSON.stringify(nextPlanData),
  });

  return hydrateVideoPlanRow(getVideoPlanById(row.id)!);
}
