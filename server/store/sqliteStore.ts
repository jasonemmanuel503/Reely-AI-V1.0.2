import { db } from '../db.ts';
import { normalizeAspectRatio, normalizeVisualDensity } from '../../src/shared/credits.ts';
import type {
  CaptionPreset,
  CustomNicheSpec,
  LipSyncSceneStatus,
  SceneItem,
} from '../../src/shared/types.ts';
import { isValidLipSyncModelId, normalizeLipSyncModelId } from '../../src/shared/lipsyncModels.ts';
import { resolveSignedUrl } from '../supabase.ts';

/**
 * Clean SQLite repository helpers for core app tables that remain on SQLite
 * (users, catalog, projects, scenes, jobs, billing), plus storage:// URL hydration.
 */

export async function safeResolveMediaUrl(urlOrRef: string | null | undefined): Promise<string> {
  if (!urlOrRef) return '';
  try {
    return await resolveSignedUrl(urlOrRef);
  } catch (err) {
    console.warn('[sqliteStore] safeResolveMediaUrl failed:', err);
    return urlOrRef.startsWith('storage://') ? '' : urlOrRef;
  }
}

export async function hydrateSceneRow(row: any): Promise<SceneItem> {
  const [imageUrl, audioUrl, lipsyncVideoUrl, sfxUrl] = await Promise.all([
    row.image_url ? safeResolveMediaUrl(row.image_url) : Promise.resolve(''),
    row.audio_url ? safeResolveMediaUrl(row.audio_url) : Promise.resolve(''),
    row.lipsync_video_ref ? safeResolveMediaUrl(row.lipsync_video_ref) : Promise.resolve(''),
    row.sfx_url ? safeResolveMediaUrl(row.sfx_url) : Promise.resolve(''),
  ]);

  let wordTimings = null;
  if (typeof row.word_timings_json === 'string' && row.word_timings_json.trim()) {
    try {
      const parsed = JSON.parse(row.word_timings_json);
      if (Array.isArray(parsed)) {
        wordTimings = parsed;
      }
    } catch {
      wordTimings = null;
    }
  }

  return {
    id: row.id,
    project_id: row.project_id,
    idx: row.idx,
    narration_text: row.narration_text,
    delivery_tags: JSON.parse(row.delivery_tags_json || '[]'),
    pause_after_ms: row.pause_after_ms,
    image_prompt: row.image_prompt,
    image_url: imageUrl,
    motion_preset: row.motion_preset,
    transition_preset: row.transition_preset,
    caption_preset: row.caption_preset ? (row.caption_preset as CaptionPreset) : null,
    on_screen_text: row.on_screen_text,
    audio_url: audioUrl || null,
    audio_start_ms:
      row.audio_start_ms === undefined || row.audio_start_ms === null
        ? null
        : Number(row.audio_start_ms),
    audio_end_ms:
      row.audio_end_ms === undefined || row.audio_end_ms === null
        ? null
        : Number(row.audio_end_ms),
    word_timings: wordTimings,
    duration_ms: row.duration_ms,
    status: row.status,
    voice_status: row.voice_status ?? (row.audio_url ? 'ready' : 'pending'),
    features_character: Boolean(row.features_character),
    voice_outdated: Boolean(row.voice_outdated),
    voice_fallback_from: row.voice_fallback_from ? String(row.voice_fallback_from) : null,
    sfx_prompt: typeof row.sfx_prompt === 'string' ? row.sfx_prompt : '',
    sfx_url: sfxUrl || null,
    sfx_duration_ms:
      row.sfx_duration_ms !== undefined && row.sfx_duration_ms !== null
        ? Number(row.sfx_duration_ms)
        : 0,
    sfx_error: row.sfx_error ? String(row.sfx_error) : null,
    image_error: row.status === 'failed' || (!row.image_url && row.status !== 'pending' && row.status !== 'stopped'),
    voice_error:
      row.voice_status === 'failed' ||
      (!row.audio_url &&
        row.voice_status !== 'stopped' &&
        row.voice_status !== 'none' &&
        row.voice_status !== 'off' &&
        row.status !== 'pending'),
    noise_enabled:
      row.noise_enabled === undefined || row.noise_enabled === null
        ? true
        : Boolean(row.noise_enabled),
    noise_color:
      typeof row.noise_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(row.noise_color)
        ? row.noise_color.toUpperCase()
        : '#000000',
    noise_size: row.noise_size ?? 20,
    noise_intensity: row.noise_intensity ?? 35,
    noise_atmosphere: row.noise_atmosphere ?? 45,
    noise_opacity: row.noise_opacity ?? 38,
    shake_enabled:
      row.shake_enabled === undefined || row.shake_enabled === null
        ? true
        : Boolean(row.shake_enabled),
    shake_intensity: row.shake_intensity ?? 35,
    lipsync_video_url: lipsyncVideoUrl || null,
    lipsync_status: (['off', 'queued', 'processing', 'ready', 'fallback'].includes(
      String(row.lipsync_status),
    )
      ? row.lipsync_status
      : 'off') as LipSyncSceneStatus,
    lipsync_model: isValidLipSyncModelId(row.lipsync_model) ? row.lipsync_model : null,
    lipsync_fallback_reason: row.lipsync_fallback_reason ? String(row.lipsync_fallback_reason) : null,
    lipsync_duration_s:
      row.lipsync_duration_s !== undefined && row.lipsync_duration_s !== null
        ? Number(row.lipsync_duration_s)
        : null,
  };
}

export async function hydrateProjectSummary(row: any) {
  let thumbnailUrl = row.thumbnail_url ? await safeResolveMediaUrl(row.thumbnail_url) : '';
  if (!thumbnailUrl && row.project_kind === 'video' && typeof row.id === 'string') {
    const fallbackSceneRef = db
      .prepare(
        "SELECT image_ref as ref FROM video_scenes WHERE project_id = ? AND image_ref IS NOT NULL AND TRIM(image_ref) != '' ORDER BY scene_index ASC LIMIT 1",
      )
      .get(row.id) as { ref?: string } | undefined;
    const fallbackClipRef = !fallbackSceneRef?.ref
      ? (db
          .prepare(
            "SELECT source_image_ref as ref FROM video_clips WHERE project_id = ? AND source_image_ref IS NOT NULL AND TRIM(source_image_ref) != '' ORDER BY clip_index ASC LIMIT 1",
          )
          .get(row.id) as { ref?: string } | undefined)
      : undefined;
    const refToResolve = fallbackSceneRef?.ref || fallbackClipRef?.ref;
    if (refToResolve) {
      thumbnailUrl = await safeResolveMediaUrl(refToResolve);
    }
  }
  if (!thumbnailUrl && row.project_kind === 'ugc' && typeof row.id === 'string') {
    const fallbackUgcRef = db
      .prepare(
        `SELECT a.storage_ref as ref
         FROM ugc_assets a
         JOIN ugc_ads u ON u.id = a.ugc_id
         WHERE u.project_id = ? AND a.kind IN ('keyframe', 'product_photo', 'hero_shot')
         ORDER BY CASE a.kind WHEN 'keyframe' THEN 0 WHEN 'hero_shot' THEN 1 ELSE 2 END ASC,
                  COALESCE(a.shot_index, 0) ASC
         LIMIT 1`,
      )
      .get(row.id) as { ref?: string } | undefined;
    if (fallbackUgcRef?.ref) {
      thumbnailUrl = await safeResolveMediaUrl(fallbackUgcRef.ref);
    }
  }
  let characterIds: string[] = [];
  if (typeof row.character_ids_json === 'string' && row.character_ids_json.trim()) {
    try {
      const parsed = JSON.parse(row.character_ids_json);
      if (Array.isArray(parsed)) {
        characterIds = parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
      }
    } catch {
      characterIds = [];
    }
  }
  if (characterIds.length === 0 && typeof row.character_id === 'string' && row.character_id.trim()) {
    characterIds = [row.character_id];
  }
  const characterMode =
    row.character_mode === 'key_scenes' || row.character_mode === 'every_scene' || row.character_mode === 'off'
      ? row.character_mode
      : characterIds.length > 0
        ? 'every_scene'
        : 'off';

  const narrationAudioUrl = row.narration_audio_ref
    ? await safeResolveMediaUrl(row.narration_audio_ref)
    : '';

  let videoOptions: Record<string, unknown> | null = null;
  if (typeof row.video_options_json === 'string' && row.video_options_json.trim()) {
    try {
      const parsed = JSON.parse(row.video_options_json);
      if (parsed && typeof parsed === 'object') {
        videoOptions = parsed as Record<string, unknown>;
      }
    } catch {
      videoOptions = null;
    }
  }

  let customNiche: CustomNicheSpec | null = null;
  if (typeof row.custom_niche_json === 'string' && row.custom_niche_json.trim()) {
    try {
      const parsed = JSON.parse(row.custom_niche_json) as Partial<CustomNicheSpec>;
      if (parsed && typeof parsed === 'object' && typeof parsed.name === 'string' && parsed.name.trim()) {
        customNiche = {
          name: parsed.name.trim(),
          description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
          parent_niche_id: typeof parsed.parent_niche_id === 'string' && parsed.parent_niche_id.trim() ? parsed.parent_niche_id.trim() : null,
          rationale: typeof parsed.rationale === 'string' ? parsed.rationale.trim() : undefined,
        };
      }
    } catch {
      customNiche = null;
    }
  }

  const {
    generation_state_json: _ignoredGenState,
    rendered_video_ref,
    narration_audio_ref: _ignoredNarrationAudioRef,
    narration_word_timings_json: _ignoredNarrationTimings,
    video_options_json: _ignoredVideoOptionsJson,
    custom_niche_json: _ignoredCustomNicheJson,
    ...rest
  } = row;

  const projectKind =
    row.project_kind === 'talking_avatar'
      ? 'talking_avatar'
      : row.project_kind === 'video'
        ? 'video'
        : row.project_kind === 'ugc'
          ? 'ugc'
          : 'reel';

  return {
    ...rest,
    niche_name: row.niche_name || customNiche?.name || undefined,
    sub_niche_name: row.sub_niche_name || customNiche?.name || undefined,
    custom_niche: customNiche,
    project_kind: projectKind,
    video_tier: row.video_tier || null,
    video_mode: row.video_mode || null,
    video_source_upload_id: row.video_source_upload_id || null,
    video_options: videoOptions,
    avatar_upload_id: row.avatar_upload_id || null,
    aspect_ratio: normalizeAspectRatio(row.aspect_ratio),
    visual_density: normalizeVisualDensity(row.visual_density),
    talking_character_enabled: Boolean(row.talking_character_enabled),
    lipsync_model: normalizeLipSyncModelId(row.lipsync_model),
    lipsync_prompt: typeof row.lipsync_prompt === 'string' ? row.lipsync_prompt : '',
    lipsync_consent_confirmed: Boolean(row.lipsync_consent_confirmed),
    captions_enabled: row.captions_enabled === undefined ? true : Boolean(row.captions_enabled),
    sfx_enabled: Boolean(row.sfx_enabled),
    premium_voice_id: row.premium_voice_id ? String(row.premium_voice_id) : null,
    voice_provider: row.voice_provider === 'eleven_v3' ? 'eleven_v3' : 'gemini',
    character_ids: characterIds,
    character_mode: characterMode,
    narration_source:
      row.narration_source === 'custom'
        ? 'custom'
        : row.narration_source === 'none'
          ? 'none'
          : 'ai',
    narration_upload_id: row.narration_upload_id || null,
    narration_audio_url: narrationAudioUrl || null,
    narration_duration_ms: Number(row.narration_duration_ms || 0),
    narration_transcript: typeof row.narration_transcript === 'string' ? row.narration_transcript : '',
    thumbnail_url: thumbnailUrl,
    is_free_watermarked: Boolean(row.is_free_watermarked),
    completed_unseen: Boolean(row.completed_unseen),
    has_rendered_video: Boolean(rendered_video_ref && String(rendered_video_ref).trim().length > 0),
    rendered_aspect_ratio: row.rendered_aspect_ratio || null,
    rendered_at: row.rendered_at || null,
  };
}

export async function hydrateCharacterRow(row: any) {
  const masterUrl = row.master_asset_url ? await safeResolveMediaUrl(row.master_asset_url) : '';
  return {
    ...row,
    master_asset_url: masterUrl,
    is_preset: Boolean(row.is_preset),
  };
}

function safeParseJsonObject(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function buildVersionedCoverUrl(
  kind: 'style' | 'niche',
  slug: string,
  version: number,
  variant: 'full' | 'thumb' | 'pending-full' | 'pending-thumb',
  ext: 'webp' | 'png' | 'jpg' = 'webp',
): string {
  const safeVersion = Math.max(1, Math.round(version || 1));
  return `/api/covers/${kind}/${encodeURIComponent(slug)}/v${safeVersion}/${variant}.${ext}`;
}

function detectExtensionFromRef(ref: string): 'webp' | 'png' | 'jpg' {
  const lower = ref.toLowerCase();
  if (lower.endsWith('.png')) return 'png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'jpg';
  return 'webp';
}

async function resolveCoverUrlsForEntity(
  kind: 'style' | 'niche',
  row: any,
  opts?: { includeAdminPending?: boolean },
) {
  const slug = String(row.slug || row.id || '');
  const rawCover =
    typeof row.cover_asset_url === 'string' && !row.cover_asset_url.startsWith('/src/assets/')
      ? row.cover_asset_url.trim()
      : '';
  const rawThumb =
    typeof row.cover_thumb_url === 'string' && !row.cover_thumb_url.startsWith('/src/assets/')
      ? row.cover_thumb_url.trim()
      : '';
  const coverVersion = Math.max(0, Number(row.cover_version || 0));

  let coverUrl = '';
  let thumbUrl = '';
  if (rawCover) {
    if (rawCover.startsWith('storage://')) {
      const effectiveVer = Math.max(1, coverVersion || 1);
      coverUrl = buildVersionedCoverUrl(kind, slug, effectiveVer, 'full', detectExtensionFromRef(rawCover));
      thumbUrl = buildVersionedCoverUrl(
        kind,
        slug,
        effectiveVer,
        'thumb',
        rawThumb ? detectExtensionFromRef(rawThumb) : 'webp',
      );
    } else {
      coverUrl = await safeResolveMediaUrl(rawCover);
      thumbUrl = rawThumb ? await safeResolveMediaUrl(rawThumb) : coverUrl;
    }
  }

  const coverPlaceholder = typeof row.cover_placeholder === 'string' ? row.cover_placeholder : '';

  const rawPendingUrl = typeof row.cover_pending_url === 'string' ? row.cover_pending_url.trim() : '';
  const rawPendingThumb = typeof row.cover_pending_thumb_url === 'string' ? row.cover_pending_thumb_url.trim() : '';
  const pendingVersion = Math.max(0, Number(row.cover_pending_version || 0));

  let resolvedPendingUrl = '';
  let resolvedPendingThumbUrl = '';
  if (opts?.includeAdminPending && rawPendingUrl) {
    if (rawPendingUrl.startsWith('storage://')) {
      const effectivePendingVer = Math.max(1, pendingVersion || coverVersion + 1);
      resolvedPendingUrl = buildVersionedCoverUrl(
        kind,
        slug,
        effectivePendingVer,
        'pending-full',
        detectExtensionFromRef(rawPendingUrl),
      );
      resolvedPendingThumbUrl = buildVersionedCoverUrl(
        kind,
        slug,
        effectivePendingVer,
        'pending-thumb',
        rawPendingThumb ? detectExtensionFromRef(rawPendingThumb) : 'webp',
      );
    } else {
      resolvedPendingUrl = await safeResolveMediaUrl(rawPendingUrl);
      resolvedPendingThumbUrl = rawPendingThumb ? await safeResolveMediaUrl(rawPendingThumb) : resolvedPendingUrl;
    }
  }

  return {
    coverUrl,
    thumbUrl,
    coverPlaceholder,
    resolvedPendingUrl,
    resolvedPendingThumbUrl,
    pendingPlaceholder: typeof row.cover_pending_placeholder === 'string' ? row.cover_pending_placeholder : '',
  };
}

export async function hydrateStyleRows(
  rows: any[],
  opts?: { includeAdminPending?: boolean },
) {
  const allRefs = db
    .prepare('SELECT id, style_id, url, sort_order FROM style_references ORDER BY sort_order ASC, created_at ASC')
    .all() as Array<{ id: string; style_id: string; url: string; sort_order: number }>;

  const refsByStyle = new Map<string, Array<{ id: string; style_id: string; url: string; sort_order: number }>>();
  for (const r of allRefs) {
    const arr = refsByStyle.get(r.style_id) ?? [];
    if (arr.length < 3) {
      arr.push(r);
      refsByStyle.set(r.style_id, arr);
    }
  }

  return Promise.all(
    rows.map(async (row) => {
      const resolvedCovers = await resolveCoverUrlsForEntity('style', row, opts);
      const rawRefs = refsByStyle.get(String(row.id)) ?? [];
      const references = await Promise.all(
        rawRefs.map(async (r) => ({
          ...r,
          url: await safeResolveMediaUrl(r.url),
        })),
      );
      const {
        cover_scores_json,
        cover_pending_url,
        cover_pending_thumb_url,
        cover_pending_placeholder,
        cover_pending_version,
        cover_pending_scores_json,
        cover_pending_prompt,
        cover_last_error,
        cover_prompt_used,
        ...base
      } = row;

      const resolvedStatus =
        row.cover_status === 'approved' || row.cover_status === 'generated' || row.cover_status === 'missing'
          ? row.cover_status
          : resolvedCovers.coverUrl
            ? 'approved'
            : 'missing';

      if (!opts?.includeAdminPending) {
        return {
          ...base,
          active: Boolean(row.active),
          cover_asset_url: resolvedCovers.coverUrl,
          cover_thumb_url: resolvedCovers.thumbUrl,
          cover_placeholder: resolvedCovers.coverPlaceholder,
          cover_status: resolvedCovers.coverUrl ? 'approved' : 'missing',
          cover_version: Number(row.cover_version || 0),
          references,
        };
      }

      return {
        ...base,
        active: Boolean(row.active),
        cover_asset_url: resolvedCovers.coverUrl,
        cover_thumb_url: resolvedCovers.thumbUrl,
        cover_placeholder: resolvedCovers.coverPlaceholder,
        cover_status: resolvedStatus,
        cover_version: Number(row.cover_version || 0),
        cover_prompt_used: cover_prompt_used || '',
        cover_scores: safeParseJsonObject(cover_scores_json),
        cover_pending_url: resolvedCovers.resolvedPendingUrl,
        cover_pending_thumb_url: resolvedCovers.resolvedPendingThumbUrl,
        cover_pending_placeholder: resolvedCovers.pendingPlaceholder,
        cover_pending_version: Number(cover_pending_version || 0),
        cover_pending_scores: safeParseJsonObject(cover_pending_scores_json),
        cover_pending_prompt: cover_pending_prompt || '',
        cover_last_error: cover_last_error || null,
        references,
      };
    }),
  );
}

export async function hydrateNicheRows(
  rows: any[],
  opts?: { includeAdminPending?: boolean },
) {
  return Promise.all(
    rows.map(async (row) => {
      const resolvedCovers = await resolveCoverUrlsForEntity('niche', row, opts);
      const {
        cover_scores_json,
        cover_pending_url,
        cover_pending_thumb_url,
        cover_pending_placeholder,
        cover_pending_version,
        cover_pending_scores_json,
        cover_pending_prompt,
        cover_last_error,
        cover_prompt_used,
        ...base
      } = row;

      const resolvedStatus =
        row.cover_status === 'approved' || row.cover_status === 'generated' || row.cover_status === 'missing'
          ? row.cover_status
          : resolvedCovers.coverUrl
            ? 'approved'
            : 'missing';

      if (!opts?.includeAdminPending) {
        return {
          ...base,
          active: Boolean(row.active),
          cover_asset_url: resolvedCovers.coverUrl,
          cover_thumb_url: resolvedCovers.thumbUrl,
          cover_placeholder: resolvedCovers.coverPlaceholder,
          cover_status: resolvedCovers.coverUrl ? 'approved' : 'missing',
          cover_version: Number(row.cover_version || 0),
        };
      }

      return {
        ...base,
        active: Boolean(row.active),
        cover_asset_url: resolvedCovers.coverUrl,
        cover_thumb_url: resolvedCovers.thumbUrl,
        cover_placeholder: resolvedCovers.coverPlaceholder,
        cover_status: resolvedStatus,
        cover_version: Number(row.cover_version || 0),
        cover_prompt_used: cover_prompt_used || '',
        cover_scores: safeParseJsonObject(cover_scores_json),
        cover_pending_url: resolvedCovers.resolvedPendingUrl,
        cover_pending_thumb_url: resolvedCovers.resolvedPendingThumbUrl,
        cover_pending_placeholder: resolvedCovers.pendingPlaceholder,
        cover_pending_version: Number(cover_pending_version || 0),
        cover_pending_scores: safeParseJsonObject(cover_pending_scores_json),
        cover_pending_prompt: cover_pending_prompt || '',
        cover_last_error: cover_last_error || null,
      };
    }),
  );
}

export function getProjectMediaRefs(projectId: string): string[] {
  const project = db
    .prepare('SELECT thumbnail_url, rendered_video_ref, narration_audio_ref FROM projects WHERE id = ?')
    .get(projectId) as
    | { thumbnail_url: string; rendered_video_ref?: string; narration_audio_ref?: string }
    | undefined;
  const scenes = db
    .prepare('SELECT image_url, audio_url, lipsync_video_ref FROM scenes WHERE project_id = ?')
    .all(projectId) as Array<{ image_url: string; audio_url: string | null; lipsync_video_ref?: string | null }>;
  const clips = db
    .prepare('SELECT storage_ref, source_image_ref FROM video_clips WHERE project_id = ?')
    .all(projectId) as Array<{ storage_ref: string | null; source_image_ref: string | null }>;

  const refs: string[] = [];
  if (project?.thumbnail_url) refs.push(project.thumbnail_url);
  if (project?.rendered_video_ref) refs.push(project.rendered_video_ref);
  if (project?.narration_audio_ref) refs.push(project.narration_audio_ref);
  for (const s of scenes) {
    if (s.image_url) refs.push(s.image_url);
    if (s.audio_url) refs.push(s.audio_url);
    if (s.lipsync_video_ref) refs.push(s.lipsync_video_ref);
  }
  for (const c of clips) {
    if (c.storage_ref) refs.push(c.storage_ref);
  }
  const ugcAssets = db
    .prepare(
      `SELECT a.storage_ref FROM ugc_assets a
       JOIN ugc_ads u ON u.id = a.ugc_id
       WHERE u.project_id = ?`,
    )
    .all(projectId) as Array<{ storage_ref: string | null }>;
  for (const a of ugcAssets) {
    if (a.storage_ref) refs.push(a.storage_ref);
  }
  return refs;
}

export function getAllUserMediaRefs(userId: string): string[] {
  const projects = db
    .prepare('SELECT id, thumbnail_url, rendered_video_ref, narration_audio_ref FROM projects WHERE user_id = ?')
    .all(userId) as Array<{
    id: string;
    thumbnail_url: string;
    rendered_video_ref?: string;
    narration_audio_ref?: string;
  }>;
  const characters = db
    .prepare('SELECT master_asset_url FROM characters WHERE user_id = ? AND is_preset = 0')
    .all(userId) as Array<{ master_asset_url: string }>;

  const refs: string[] = [];
  for (const p of projects) {
    if (p.thumbnail_url) refs.push(p.thumbnail_url);
    if (p.rendered_video_ref) refs.push(p.rendered_video_ref);
    if (p.narration_audio_ref) refs.push(p.narration_audio_ref);
    const scenes = db
      .prepare('SELECT image_url, audio_url, lipsync_video_ref FROM scenes WHERE project_id = ?')
      .all(p.id) as Array<{ image_url: string; audio_url: string | null; lipsync_video_ref?: string | null }>;
    for (const s of scenes) {
      if (s.image_url) refs.push(s.image_url);
      if (s.audio_url) refs.push(s.audio_url);
      if (s.lipsync_video_ref) refs.push(s.lipsync_video_ref);
    }
    const clips = db
      .prepare('SELECT storage_ref FROM video_clips WHERE project_id = ?')
      .all(p.id) as Array<{ storage_ref: string | null }>;
    for (const c of clips) {
      if (c.storage_ref) refs.push(c.storage_ref);
    }
  }
  for (const c of characters) {
    if (c.master_asset_url) refs.push(c.master_asset_url);
  }
  const ugcUserAssets = db
    .prepare(
      `SELECT a.storage_ref FROM ugc_assets a
       JOIN ugc_ads u ON u.id = a.ugc_id
       WHERE u.user_id = ?`,
    )
    .all(userId) as Array<{ storage_ref: string | null }>;
  for (const a of ugcUserAssets) {
    if (a.storage_ref) refs.push(a.storage_ref);
  }
  return refs;
}

export function hasActiveJobForProject(projectId: string, jobType?: string): boolean {
  const row = jobType
    ? db
        .prepare("SELECT id FROM jobs WHERE project_id = ? AND (type = ? OR kind = ?) AND status IN ('queued', 'running', 'stopping') LIMIT 1")
        .get(projectId, jobType, jobType)
    : db
        .prepare("SELECT id FROM jobs WHERE project_id = ? AND status IN ('queued', 'running', 'stopping') LIMIT 1")
        .get(projectId);
  return Boolean(row);
}

export function getActiveVoiceById(voiceId: string) {
  return db
    .prepare('SELECT * FROM voices WHERE id = ? AND active = 1')
    .get(voiceId) as
    | {
        id: string;
        name: string;
        language: string;
        tier: 'standard' | 'premium';
        prebuilt_gemini_voice: string;
        active: number;
      }
    | undefined;
}

export function getActiveStyleById(styleId: string) {
  return db
    .prepare('SELECT * FROM styles WHERE id = ? AND active = 1')
    .get(styleId) as
    | {
        id: string;
        slug: string;
        name: string;
        style_card: string;
        image_cost_multiplier: number;
        active: number;
      }
    | undefined;
}
