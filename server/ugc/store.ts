import crypto from 'node:crypto';
import type {
  UgcAdBrief,
  UgcAdRecord,
  UgcAngleSource,
  UgcAssetKind,
  UgcAssetRecord,
  UgcAudioConfig,
  UgcBrandKitRecord,
  UgcFallbackNotice,
  UgcLightingOption,
  UgcOutputsMap,
  UgcOverlaySpec,
  UgcProductSheet,
  UgcQaResult,
  UgcStage,
} from '../../src/shared/types.ts';
import { db } from '../db.ts';

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function hydrateUgcAdRow(row: Record<string, any>): UgcAdRecord {
  const tierRaw = String(row.tier || 'standard');
  const tier: 'lite' | 'standard' | 'pro' =
    tierRaw === 'lite' || tierRaw === 'pro' ? tierRaw : 'standard';
  const lightingRaw = String(row.lighting || 'clean_studio');
  const lighting: UgcLightingOption =
    lightingRaw === 'warm_lifestyle' ||
    lightingRaw === 'dark_premium' ||
    lightingRaw === 'bright_outdoor'
      ? lightingRaw
      : 'clean_studio';

  return {
    id: String(row.id),
    project_id: row.project_id ? String(row.project_id) : null,
    user_id: String(row.user_id),
    stage: (row.stage || 'draft') as UgcStage,
    status: String(row.status || 'draft'),
    category: String(row.category || ''),
    language: String(row.language || 'en'),
    ad_type: String(row.ad_type || 'product_showcase'),
    platform: String(row.platform || 'tiktok'),
    recipe_id: row.recipe_id ? String(row.recipe_id) : null,
    recipe_version: Number(row.recipe_version ?? 1),
    duration_seconds: Number(row.duration_seconds ?? 15) || 15,
    tier,
    lighting,
    free_concept_regens_used: Number(row.free_concept_regens_used ?? 0) || 0,
    plan_credits_charged: Number(row.plan_credits_charged ?? 0) || 0,
    produce_job_id: row.produce_job_id ? String(row.produce_job_id) : null,
    product_sheet: safeParseJson<UgcProductSheet | null>(row.product_sheet_json, null),
    brief: safeParseJson<UgcAdBrief | null>(row.brief_json, null),
    concepts: safeParseJson<unknown[]>(row.concepts_json, []),
    selected_concept:
      row.selected_concept === null || row.selected_concept === undefined
        ? null
        : Number(row.selected_concept),
    script: safeParseJson<Record<string, unknown> | null>(row.script_json, null),
    shots: safeParseJson<unknown[]>(row.shots_json, []),
    overlays: safeParseJson<UgcOverlaySpec | null>(row.overlays_json, null),
    ad_copy: safeParseJson<Record<string, unknown> | null>(row.ad_copy_json, null),
    music_track_id: row.music_track_id ? String(row.music_track_id) : null,
    voice: safeParseJson<Record<string, unknown> | null>(row.voice_json, null),
    audio_config: safeParseJson<UgcAudioConfig | null>(row.audio_config_json, null),
    quote: safeParseJson<Record<string, unknown> | null>(row.quote_json, null),
    outputs: safeParseJson<UgcOutputsMap | null>(row.outputs_json, null),
    fallback_notices: safeParseJson<UgcFallbackNotice[]>(row.fallback_notices_json, []),
    rights_confirmed_at: row.rights_confirmed_at ? String(row.rights_confirmed_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function hydrateUgcAssetRow(row: Record<string, any>): UgcAssetRecord {
  return {
    id: String(row.id),
    ugc_id: String(row.ugc_id),
    kind: row.kind as UgcAssetKind,
    shot_index:
      row.shot_index === null || row.shot_index === undefined ? null : Number(row.shot_index),
    slot: row.slot ? String(row.slot) : null,
    storage_ref: String(row.storage_ref),
    qa_score: row.qa_score === null || row.qa_score === undefined ? null : Number(row.qa_score),
    qa_json: safeParseJson<UgcQaResult | null>(row.qa_json, null),
    attempts: Number(row.attempts ?? 0),
    angle_source: (row.angle_source || null) as UgcAngleSource | null,
    credits_charged: Number(row.credits_charged ?? 0),
    credits_refunded: Number(row.credits_refunded ?? 0),
    fal_job_handle: row.fal_job_handle ? String(row.fal_job_handle) : null,
    model_used: row.model_used ? String(row.model_used) : null,
    fallback_used: Boolean(row.fallback_used),
    created_at: String(row.created_at),
  };
}

export function createUgcAd(params: {
  id?: string;
  project_id?: string | null;
  user_id: string;
  stage?: UgcStage;
  status?: string;
  category?: string;
  language?: string;
  ad_type?: string;
  platform?: string;
  recipe_id?: string | null;
  recipe_version?: number;
  duration_seconds?: number;
  tier?: 'lite' | 'standard' | 'pro';
  lighting?: UgcLightingOption;
  request_id?: string | null;
  product_sheet?: UgcProductSheet | null;
  brief?: UgcAdBrief | null;
  concepts?: unknown[];
  selected_concept?: number | null;
  script?: Record<string, unknown> | null;
  shots?: unknown[];
  overlays?: UgcOverlaySpec | null;
  ad_copy?: Record<string, unknown> | null;
  music_track_id?: string | null;
  voice?: Record<string, unknown> | null;
  audio_config?: UgcAudioConfig | null;
  quote?: Record<string, unknown> | null;
  rights_confirmed_at?: string | null;
}): UgcAdRecord {
  const id = params.id?.trim() || `ugc_${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO ugc_ads (
      id, project_id, user_id, stage, status, category, language, ad_type, platform,
      recipe_id, recipe_version, duration_seconds, tier, lighting, request_id,
      product_sheet_json, brief_json, concepts_json, selected_concept,
      script_json, shots_json, overlays_json, ad_copy_json, music_track_id, voice_json,
      audio_config_json, quote_json, rights_confirmed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    params.project_id ?? null,
    params.user_id,
    params.stage ?? 'draft',
    params.status ?? 'draft',
    params.category ?? '',
    params.language ?? 'en',
    params.ad_type ?? 'product_showcase',
    params.platform ?? 'tiktok',
    params.recipe_id ?? null,
    params.recipe_version ?? 1,
    params.duration_seconds ?? 15,
    params.tier ?? 'standard',
    params.lighting ?? 'clean_studio',
    params.request_id ?? null,
    params.product_sheet ? JSON.stringify(params.product_sheet) : null,
    params.brief ? JSON.stringify(params.brief) : null,
    JSON.stringify(params.concepts ?? []),
    params.selected_concept ?? null,
    params.script ? JSON.stringify(params.script) : null,
    JSON.stringify(params.shots ?? []),
    params.overlays ? JSON.stringify(params.overlays) : null,
    params.ad_copy ? JSON.stringify(params.ad_copy) : null,
    params.music_track_id ?? null,
    params.voice ? JSON.stringify(params.voice) : null,
    params.audio_config ? JSON.stringify(params.audio_config) : null,
    params.quote ? JSON.stringify(params.quote) : null,
    params.rights_confirmed_at ?? null,
    now,
    now,
  );

  const created = getUgcAdById(id, params.user_id);
  if (!created) {
    throw new Error('Failed to read back created ugc_ad row');
  }
  return created;
}

export function getUgcAdById(id: string, userId: string): UgcAdRecord | null {
  const row = db
    .prepare('SELECT * FROM ugc_ads WHERE id = ? AND user_id = ?')
    .get(id, userId) as Record<string, any> | undefined;
  return row ? hydrateUgcAdRow(row) : null;
}

export function getUgcAdByIdAdmin(id: string): UgcAdRecord | null {
  const row = db
    .prepare('SELECT * FROM ugc_ads WHERE id = ?')
    .get(id) as Record<string, any> | undefined;
  return row ? hydrateUgcAdRow(row) : null;
}

export function getUgcAdByProjectId(projectId: string, userId?: string): UgcAdRecord | null {
  const row = userId
    ? (db
        .prepare('SELECT * FROM ugc_ads WHERE project_id = ? AND user_id = ? LIMIT 1')
        .get(projectId, userId) as Record<string, any> | undefined)
    : (db
        .prepare('SELECT * FROM ugc_ads WHERE project_id = ? LIMIT 1')
        .get(projectId) as Record<string, any> | undefined);
  return row ? hydrateUgcAdRow(row) : null;
}

export function listUgcAdsForUser(userId: string): UgcAdRecord[] {
  const rows = db
    .prepare('SELECT * FROM ugc_ads WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as Array<Record<string, any>>;
  return rows.map(hydrateUgcAdRow);
}

export function deleteUgcAd(id: string, userId: string): boolean {
  const existing = getUgcAdById(id, userId);
  if (!existing) return false;
  db.prepare('DELETE FROM ugc_ads WHERE id = ? AND user_id = ?').run(id, userId);
  if (existing.project_id) {
    db.prepare("DELETE FROM projects WHERE id = ? AND user_id = ? AND project_kind = 'ugc'").run(
      existing.project_id,
      userId,
    );
  }
  return true;
}

export function updateUgcAd(
  id: string,
  userId: string,
  patch: Partial<{
    project_id: string | null;
    stage: UgcStage;
    status: string;
    category: string;
    language: string;
    ad_type: string;
    platform: string;
    recipe_id: string | null;
    recipe_version: number;
    duration_seconds: number;
    tier: 'lite' | 'standard' | 'pro';
    lighting: UgcLightingOption;
    free_concept_regens_used: number;
    plan_credits_charged: number;
    produce_job_id: string | null;
    product_sheet: UgcProductSheet | null;
    brief: UgcAdBrief | null;
    concepts: unknown[];
    selected_concept: number | null;
    script: Record<string, unknown> | null;
    shots: unknown[];
    overlays: UgcOverlaySpec | null;
    ad_copy: Record<string, unknown> | null;
    music_track_id: string | null;
    voice: Record<string, unknown> | null;
    audio_config: UgcAudioConfig | null;
    quote: Record<string, unknown> | null;
    outputs: UgcOutputsMap | null;
    fallback_notices: UgcFallbackNotice[];
    rights_confirmed_at: string | null;
  }>,
): UgcAdRecord | null {
  const existing = getUgcAdById(id, userId);
  if (!existing) return null;

  const assignments: string[] = [];
  const values: unknown[] = [];

  if (patch.project_id !== undefined) {
    assignments.push('project_id = ?');
    values.push(patch.project_id);
  }
  if (patch.stage !== undefined) {
    assignments.push('stage = ?');
    values.push(patch.stage);
  }
  if (patch.status !== undefined) {
    assignments.push('status = ?');
    values.push(patch.status);
  }
  if (patch.category !== undefined) {
    assignments.push('category = ?');
    values.push(patch.category);
  }
  if (patch.language !== undefined) {
    assignments.push('language = ?');
    values.push(patch.language);
  }
  if (patch.ad_type !== undefined) {
    assignments.push('ad_type = ?');
    values.push(patch.ad_type);
  }
  if (patch.platform !== undefined) {
    assignments.push('platform = ?');
    values.push(patch.platform);
  }
  if (patch.recipe_id !== undefined) {
    assignments.push('recipe_id = ?');
    values.push(patch.recipe_id);
  }
  if (patch.recipe_version !== undefined) {
    assignments.push('recipe_version = ?');
    values.push(patch.recipe_version);
  }
  if (patch.duration_seconds !== undefined) {
    assignments.push('duration_seconds = ?');
    values.push(patch.duration_seconds);
  }
  if (patch.tier !== undefined) {
    assignments.push('tier = ?');
    values.push(patch.tier);
  }
  if (patch.lighting !== undefined) {
    assignments.push('lighting = ?');
    values.push(patch.lighting);
  }
  if (patch.free_concept_regens_used !== undefined) {
    assignments.push('free_concept_regens_used = ?');
    values.push(patch.free_concept_regens_used);
  }
  if (patch.plan_credits_charged !== undefined) {
    assignments.push('plan_credits_charged = ?');
    values.push(patch.plan_credits_charged);
  }
  if (patch.produce_job_id !== undefined) {
    assignments.push('produce_job_id = ?');
    values.push(patch.produce_job_id);
  }
  if (patch.product_sheet !== undefined) {
    assignments.push('product_sheet_json = ?');
    values.push(patch.product_sheet ? JSON.stringify(patch.product_sheet) : null);
  }
  if (patch.brief !== undefined) {
    assignments.push('brief_json = ?');
    values.push(patch.brief ? JSON.stringify(patch.brief) : null);
  }
  if (patch.concepts !== undefined) {
    assignments.push('concepts_json = ?');
    values.push(JSON.stringify(patch.concepts));
  }
  if (patch.selected_concept !== undefined) {
    assignments.push('selected_concept = ?');
    values.push(patch.selected_concept);
  }
  if (patch.script !== undefined) {
    assignments.push('script_json = ?');
    values.push(patch.script ? JSON.stringify(patch.script) : null);
  }
  if (patch.shots !== undefined) {
    assignments.push('shots_json = ?');
    values.push(JSON.stringify(patch.shots));
  }
  if (patch.overlays !== undefined) {
    assignments.push('overlays_json = ?');
    values.push(patch.overlays ? JSON.stringify(patch.overlays) : null);
  }
  if (patch.ad_copy !== undefined) {
    assignments.push('ad_copy_json = ?');
    values.push(patch.ad_copy ? JSON.stringify(patch.ad_copy) : null);
  }
  if (patch.music_track_id !== undefined) {
    assignments.push('music_track_id = ?');
    values.push(patch.music_track_id);
  }
  if (patch.voice !== undefined) {
    assignments.push('voice_json = ?');
    values.push(patch.voice ? JSON.stringify(patch.voice) : null);
  }
  if (patch.audio_config !== undefined) {
    assignments.push('audio_config_json = ?');
    values.push(patch.audio_config ? JSON.stringify(patch.audio_config) : null);
  }
  if (patch.quote !== undefined) {
    assignments.push('quote_json = ?');
    values.push(patch.quote ? JSON.stringify(patch.quote) : null);
  }
  if (patch.outputs !== undefined) {
    assignments.push('outputs_json = ?');
    values.push(patch.outputs ? JSON.stringify(patch.outputs) : null);
  }
  if (patch.fallback_notices !== undefined) {
    assignments.push('fallback_notices_json = ?');
    values.push(JSON.stringify(patch.fallback_notices));
  }
  if (patch.rights_confirmed_at !== undefined) {
    assignments.push('rights_confirmed_at = ?');
    values.push(patch.rights_confirmed_at);
  }

  if (assignments.length === 0) return existing;

  assignments.push('updated_at = ?');
  values.push(new Date().toISOString(), id, userId);

  db.prepare(`UPDATE ugc_ads SET ${assignments.join(', ')} WHERE id = ? AND user_id = ?`).run(
    ...values,
  );
  return getUgcAdById(id, userId);
}

export function upsertUgcAsset(params: {
  id?: string;
  ugc_id: string;
  user_id: string;
  kind: UgcAssetKind;
  shot_index?: number | null;
  slot?: string | null;
  storage_ref: string;
  qa_score?: number | null;
  qa_json?: UgcQaResult | null;
  attempts?: number;
  angle_source?: UgcAngleSource | null;
  credits_charged?: number;
  credits_refunded?: number;
  fal_job_handle?: string | null;
  model_used?: string | null;
  fallback_used?: boolean;
}): UgcAssetRecord | null {
  const parent = getUgcAdById(params.ugc_id, params.user_id);
  if (!parent) return null;

  const id = params.id?.trim() || `uga_${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO ugc_assets (
      id, ugc_id, kind, shot_index, slot, storage_ref, qa_score, qa_json, attempts, angle_source,
      credits_charged, credits_refunded, fal_job_handle, model_used, fallback_used, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      slot = excluded.slot,
      storage_ref = excluded.storage_ref,
      qa_score = excluded.qa_score,
      qa_json = excluded.qa_json,
      attempts = excluded.attempts,
      angle_source = excluded.angle_source,
      credits_charged = excluded.credits_charged,
      credits_refunded = excluded.credits_refunded,
      fal_job_handle = excluded.fal_job_handle,
      model_used = excluded.model_used,
      fallback_used = excluded.fallback_used`,
  ).run(
    id,
    params.ugc_id,
    params.kind,
    params.shot_index ?? null,
    params.slot ?? null,
    params.storage_ref,
    params.qa_score ?? null,
    params.qa_json ? JSON.stringify(params.qa_json) : null,
    params.attempts ?? 0,
    params.angle_source ?? null,
    params.credits_charged ?? 0,
    params.credits_refunded ?? 0,
    params.fal_job_handle ?? null,
    params.model_used ?? null,
    params.fallback_used ? 1 : 0,
    now,
  );

  const row = db
    .prepare('SELECT * FROM ugc_assets WHERE id = ? AND ugc_id = ?')
    .get(id, params.ugc_id) as Record<string, any> | undefined;
  return row ? hydrateUgcAssetRow(row) : null;
}

export function listUgcAssets(ugcId: string, userId: string): UgcAssetRecord[] {
  const parent = getUgcAdById(ugcId, userId);
  if (!parent) return [];
  const rows = db
    .prepare(
      'SELECT * FROM ugc_assets WHERE ugc_id = ? ORDER BY COALESCE(shot_index, -1) ASC, created_at ASC',
    )
    .all(ugcId) as Array<Record<string, any>>;
  return rows.map(hydrateUgcAssetRow);
}

export function deleteUgcAssetsByKind(
  ugcId: string,
  userId: string,
  kind: UgcAssetKind,
  shotIndex?: number,
): void {
  const parent = getUgcAdById(ugcId, userId);
  if (!parent) return;
  if (typeof shotIndex === 'number') {
    db.prepare('DELETE FROM ugc_assets WHERE ugc_id = ? AND kind = ? AND shot_index = ?').run(
      ugcId,
      kind,
      shotIndex,
    );
    return;
  }
  db.prepare('DELETE FROM ugc_assets WHERE ugc_id = ? AND kind = ?').run(ugcId, kind);
}

export function replaceUgcAssetForShot(params: {
  ugc_id: string;
  user_id: string;
  kind: 'keyframe' | 'clip' | 'final';
  shot_index: number | null;
  slot?: string | null;
  storage_ref: string;
  qa_score?: number | null;
  qa_json?: UgcQaResult | null;
  attempts?: number;
  angle_source?: UgcAngleSource | null;
  credits_charged?: number;
  credits_refunded?: number;
  fal_job_handle?: string | null;
  model_used?: string | null;
  fallback_used?: boolean;
}): UgcAssetRecord | null {
  const parent = getUgcAdById(params.ugc_id, params.user_id);
  if (!parent) return null;

  if (params.shot_index !== null) {
    db.prepare('DELETE FROM ugc_assets WHERE ugc_id = ? AND kind = ? AND shot_index = ?').run(
      params.ugc_id,
      params.kind,
      params.shot_index,
    );
  } else if (params.slot) {
    db.prepare('DELETE FROM ugc_assets WHERE ugc_id = ? AND kind = ? AND slot = ?').run(
      params.ugc_id,
      params.kind,
      params.slot,
    );
  }

  return upsertUgcAsset(params);
}

export function getUgcBrandKit(userId: string): UgcBrandKitRecord | null {
  const row = db
    .prepare('SELECT * FROM ugc_brand_kits WHERE user_id = ?')
    .get(userId) as Record<string, any> | undefined;
  if (!row) return null;
  return {
    user_id: String(row.user_id),
    logo_ref: row.logo_ref ? String(row.logo_ref) : null,
    primary_color: String(row.primary_color || '#111827'),
    secondary_color: String(row.secondary_color || '#F59E0B'),
    updated_at: String(row.updated_at),
  };
}

export function upsertUgcBrandKit(params: {
  user_id: string;
  logo_ref?: string | null;
  primary_color: string;
  secondary_color: string;
}): UgcBrandKitRecord {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO ugc_brand_kits (user_id, logo_ref, primary_color, secondary_color, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       logo_ref = excluded.logo_ref,
       primary_color = excluded.primary_color,
       secondary_color = excluded.secondary_color,
       updated_at = excluded.updated_at`,
  ).run(params.user_id, params.logo_ref ?? null, params.primary_color, params.secondary_color, now);

  const kit = getUgcBrandKit(params.user_id);
  if (!kit) {
    throw new Error('Failed to read back ugc_brand_kit row');
  }
  return kit;
}

export function getUgcAnalysisUsageToday(userId: string, now = new Date()): number {
  const dayKey = now.toISOString().slice(0, 10);
  const row = db
    .prepare('SELECT count FROM ugc_analysis_usage WHERE user_id = ? AND day_key = ?')
    .get(userId, dayKey) as { count?: number } | undefined;
  return Number(row?.count ?? 0);
}

export function incrementUgcAnalysisUsageToday(userId: string, now = new Date()): number {
  const dayKey = now.toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO ugc_analysis_usage (user_id, day_key, count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id, day_key) DO UPDATE SET count = count + 1`,
  ).run(userId, dayKey);
  return getUgcAnalysisUsageToday(userId, now);
}

export function getUgcIdempotencyResult<T = unknown>(
  userId: string,
  endpoint: string,
  requestId: string | null | undefined,
): T | null {
  const cleanId = typeof requestId === 'string' ? requestId.trim() : '';
  if (!cleanId) return null;
  const row = db
    .prepare(
      'SELECT response_json FROM ugc_idempotency WHERE user_id = ? AND endpoint = ? AND request_id = ?',
    )
    .get(userId, endpoint, cleanId) as { response_json?: string } | undefined;
  if (!row?.response_json) return null;
  return safeParseJson<T | null>(row.response_json, null);
}

export function saveUgcIdempotencyResult(
  userId: string,
  endpoint: string,
  requestId: string | null | undefined,
  response: unknown,
): void {
  const cleanId = typeof requestId === 'string' ? requestId.trim() : '';
  if (!cleanId) return;
  db.prepare(
    `INSERT OR REPLACE INTO ugc_idempotency (user_id, endpoint, request_id, response_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(userId, endpoint, cleanId, JSON.stringify(response), new Date().toISOString());
}
