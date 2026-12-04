import {
  BUCKETS,
  supabase,
  toStorageRef,
  resolveSignedUrl,
  uploadBufferToStorage,
  uploadFileFromPathToStorage,
  downloadBufferFromStorage,
  deleteStorageObjects,
} from '../supabase.ts';
import { db } from '../db.ts';
import type {
  FlowSession,
  MusicTrack,
  ReferenceBrief,
  ReferenceSkippedFile,
  UploadItem,
  WizardDraft,
  WizardStatePayload,
} from '../../src/shared/types.ts';

// ---------------------------------------------------------------------------
// 1. Flow Sessions (upgrade-return persistence)
// ---------------------------------------------------------------------------

export async function createFlowSession(params: {
  userId: string;
  kind: 'create_wizard' | 'studio_action' | 'draft';
  route: string;
  step: number;
  payload: Record<string, any>;
  reason?: string | null;
}): Promise<FlowSession> {
  const { data, error } = await supabase
    .from('flow_sessions')
    .insert({
      user_id: params.userId,
      kind: params.kind,
      route: params.route,
      step: params.step,
      payload: params.payload,
      reason: params.reason ?? null,
      status: 'pending',
    })
    .select('*')
    .single();

  if (error || !data) {
    throw new Error(`Failed to create flow session: ${error?.message || 'unknown error'}`);
  }
  return data as FlowSession;
}

export async function getFlowSession(id: string, userId: string): Promise<FlowSession | null> {
  const { data, error } = await supabase
    .from('flow_sessions')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to fetch flow session: ${error.message}`);
  }
  if (!data) return null;

  const session = data as FlowSession;
  if (session.status === 'pending' && new Date(session.expires_at).getTime() < Date.now()) {
    const updated = await updateFlowSession(id, userId, { status: 'expired' });
    return updated ?? session;
  }
  return session;
}

export async function updateFlowSession(
  id: string,
  userId: string,
  patch: {
    status?: 'pending' | 'resumed' | 'expired' | 'cancelled';
    payment_id?: string | null;
    step?: number;
    payload?: Record<string, any>;
  },
): Promise<FlowSession | null> {
  const { data, error } = await supabase
    .from('flow_sessions')
    .update({
      ...patch,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .eq('user_id', userId)
    .select('*')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update flow session: ${error.message}`);
  }
  return (data as FlowSession | null) ?? null;
}

// ---------------------------------------------------------------------------
// 2. Autosaved Wizard Drafts
// ---------------------------------------------------------------------------

export async function getWizardDraft(userId: string): Promise<WizardDraft | null> {
  const { data, error } = await supabase
    .from('wizard_drafts')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to fetch wizard draft: ${error.message}`);
  }
  return (data as WizardDraft | null) ?? null;
}

export async function upsertWizardDraft(params: {
  userId: string;
  step: number;
  payload: Partial<WizardStatePayload>;
}): Promise<WizardDraft> {
  const { data, error } = await supabase
    .from('wizard_drafts')
    .upsert(
      {
        user_id: params.userId,
        step: params.step,
        payload: params.payload,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    )
    .select('*')
    .single();

  if (error || !data) {
    throw new Error(`Failed to save wizard draft: ${error?.message || 'unknown error'}`);
  }
  return data as WizardDraft;
}

export async function deleteWizardDraft(userId: string): Promise<void> {
  const { error } = await supabase.from('wizard_drafts').delete().eq('user_id', userId);
  if (error) {
    throw new Error(`Failed to delete wizard draft: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// 3. Uploads (direct-to-Storage signed uploads)
// ---------------------------------------------------------------------------

export interface UploadRow {
  id: string;
  user_id: string;
  kind: 'image' | 'audio' | 'voice' | 'reference';
  filename: string;
  mime: string;
  size: number;
  storage_bucket: string;
  storage_path: string;
  duration_s: number | null;
  rights_confirmed: boolean;
  status: 'pending' | 'ready' | 'failed';
  reference_brief?: ReferenceBrief | null;
  created_at: string;
}

function saveLocalReferenceBrief(params: {
  uploadId: string;
  userId: string;
  kind: string;
  mime: string;
  brief: ReferenceBrief | null;
  skippedFiles?: ReferenceSkippedFile[];
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO reference_upload_briefs
      (upload_id, user_id, kind, mime, brief_json, skipped_files_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.uploadId,
    params.userId,
    params.kind,
    params.mime,
    JSON.stringify(params.brief ?? null),
    JSON.stringify(params.skippedFiles ?? []),
    new Date().toISOString(),
  );
}

export function getLocalReferenceRecord(
  uploadId: string,
  userId: string,
): {
  kind: string;
  mime: string;
  brief: ReferenceBrief | null;
  skippedFiles: ReferenceSkippedFile[];
} | null {
  const row = db
    .prepare(
      'SELECT kind, mime, brief_json, skipped_files_json FROM reference_upload_briefs WHERE upload_id = ? AND user_id = ?',
    )
    .get(uploadId, userId) as
    | { kind: string; mime: string; brief_json: string; skipped_files_json: string }
    | undefined;
  if (!row) return null;
  try {
    return {
      kind: row.kind,
      mime: row.mime,
      brief: JSON.parse(row.brief_json || 'null') as ReferenceBrief | null,
      skippedFiles: JSON.parse(row.skipped_files_json || '[]') as ReferenceSkippedFile[],
    };
  } catch {
    return null;
  }
}

export async function createPendingUpload(params: {
  id?: string;
  userId: string;
  kind: 'image' | 'audio' | 'voice' | 'reference';
  filename: string;
  mime: string;
  size: number;
  storageBucket?: string;
  storagePath: string;
  rightsConfirmed: boolean;
}): Promise<UploadRow> {
  const basePayload = {
    ...(params.id ? { id: params.id } : {}),
    user_id: params.userId,
    kind: params.kind,
    filename: params.filename,
    mime: params.mime,
    size: params.size,
    storage_bucket: params.storageBucket || BUCKETS.USER_UPLOADS,
    storage_path: params.storagePath,
    rights_confirmed: params.rightsConfirmed,
    status: 'pending',
  };

  let { data, error } = await supabase
    .from('uploads')
    .insert(basePayload)
    .select('*')
    .single();

  // Compatibility fallback if Supabase DB still has the pre-Phase-3 uploads_kind_check constraint
  if (
    error &&
    params.kind === 'reference' &&
    (error.code === '23514' || error.message?.includes('uploads_kind_check'))
  ) {
    const fallbackKind = params.mime.startsWith('audio/') ? 'audio' : 'image';
    const retry = await supabase
      .from('uploads')
      .insert({ ...basePayload, kind: fallbackKind })
      .select('*')
      .single();
    data = retry.data;
    error = retry.error;
    if (data && !error) {
      saveLocalReferenceBrief({
        uploadId: (data as UploadRow).id,
        userId: params.userId,
        kind: 'reference',
        mime: params.mime,
        brief: null,
      });
    }
  }

  if (error || !data) {
    throw new Error(`Failed to create upload row: ${error?.message || 'unknown error'}`);
  }
  const row = data as UploadRow;
  if (params.kind === 'reference' && row.kind !== 'reference') {
    row.kind = 'reference';
  }
  return row;
}

export async function getUploadRow(id: string, userId: string): Promise<UploadRow | null> {
  const { data, error } = await supabase
    .from('uploads')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to fetch upload row: ${error.message}`);
  }
  if (!data) return null;
  const row = data as UploadRow;
  const local = getLocalReferenceRecord(row.id, userId);
  if (local) {
    if (local.kind === 'reference') row.kind = 'reference';
    if (!row.reference_brief && local.brief) row.reference_brief = local.brief;
  }
  return row;
}

export async function markUploadReady(params: {
  id: string;
  userId: string;
  mime: string;
  size: number;
  durationS: number | null;
  referenceBrief?: ReferenceBrief | null;
  skippedFiles?: ReferenceSkippedFile[];
}): Promise<UploadItem> {
  if (params.referenceBrief) {
    saveLocalReferenceBrief({
      uploadId: params.id,
      userId: params.userId,
      kind: 'reference',
      mime: params.mime,
      brief: params.referenceBrief,
      skippedFiles: params.skippedFiles ?? params.referenceBrief.skipped_files ?? [],
    });
  }

  const updatePayload: Record<string, unknown> = {
    mime: params.mime,
    size: params.size,
    duration_s: params.durationS,
    status: 'ready',
  };
  if (params.referenceBrief !== undefined) {
    updatePayload.reference_brief = params.referenceBrief;
  }

  let { data, error } = await supabase
    .from('uploads')
    .update(updatePayload)
    .eq('id', params.id)
    .eq('user_id', params.userId)
    .select('*')
    .single();

  // Compatibility fallback if `reference_brief` column is not yet added in Supabase
  if (
    error &&
    'reference_brief' in updatePayload &&
    (error.code === '42703' || error.code === 'PGRST204' || error.message?.includes('reference_brief'))
  ) {
    delete updatePayload.reference_brief;
    const retry = await supabase
      .from('uploads')
      .update(updatePayload)
      .eq('id', params.id)
      .eq('user_id', params.userId)
      .select('*')
      .single();
    data = retry.data;
    error = retry.error;
  }

  if (error || !data) {
    throw new Error(`Failed to finalize upload: ${error?.message || 'unknown error'}`);
  }
  const row = data as UploadRow;
  const local = getLocalReferenceRecord(row.id, params.userId);
  if (local?.kind === 'reference') row.kind = 'reference';
  const brief = params.referenceBrief ?? row.reference_brief ?? local?.brief ?? null;
  const skipped = params.skippedFiles ?? local?.skippedFiles ?? brief?.skipped_files ?? [];
  const url = await resolveSignedUrl(toStorageRef(row.storage_bucket, row.storage_path));
  return { ...row, url, reference_brief: brief, skipped_files: skipped };
}

export async function markUploadFailed(id: string, userId: string): Promise<void> {
  await supabase
    .from('uploads')
    .update({ status: 'failed' })
    .eq('id', id)
    .eq('user_id', userId);
}

export async function listUserUploadsWithSignedUrls(userId: string): Promise<UploadItem[]> {
  const { data, error } = await supabase
    .from('uploads')
    .select('*')
    .eq('user_id', userId)
    .eq('status', 'ready')
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(`Failed to list uploads: ${error.message}`);
  }
  const rows = (data || []) as UploadRow[];
  return Promise.all(
    rows.map(async (row) => {
      const local = getLocalReferenceRecord(row.id, userId);
      if (local?.kind === 'reference') row.kind = 'reference';
      const brief = row.reference_brief ?? local?.brief ?? null;
      const url = await resolveSignedUrl(toStorageRef(row.storage_bucket, row.storage_path));
      return {
        ...row,
        url,
        reference_brief: brief,
        skipped_files: local?.skippedFiles ?? brief?.skipped_files ?? [],
      };
    }),
  );
}

export async function deleteUserUpload(id: string, userId: string): Promise<boolean> {
  const row = await getUploadRow(id, userId);
  if (!row) return false;

  await deleteStorageObjects([toStorageRef(row.storage_bucket, row.storage_path)]);
  await supabase.from('uploads').delete().eq('id', id).eq('user_id', userId);
  // Also remove any music_tracks row linked to this upload id
  await supabase.from('music_tracks').delete().eq('id', `usr_${id}`).eq('user_id', userId);
  db.prepare('DELETE FROM reference_upload_briefs WHERE upload_id = ? AND user_id = ?').run(id, userId);
  return true;
}

export async function deleteAllUserSupabaseData(userId: string): Promise<void> {
  const { data: uploadRows } = await supabase
    .from('uploads')
    .select('storage_bucket, storage_path')
    .eq('user_id', userId);

  const { data: userTracks } = await supabase
    .from('music_tracks')
    .select('storage_bucket, storage_path')
    .eq('user_id', userId)
    .eq('source', 'user');

  const refs: string[] = [];
  for (const r of uploadRows || []) {
    refs.push(toStorageRef(r.storage_bucket, r.storage_path));
  }
  for (const t of userTracks || []) {
    refs.push(toStorageRef(t.storage_bucket, t.storage_path));
  }
  await deleteStorageObjects(refs);

  await supabase.from('uploads').delete().eq('user_id', userId);
  await supabase.from('music_tracks').delete().eq('user_id', userId).eq('source', 'user');
  await supabase.from('creation_drafts').delete().eq('user_id', userId);
  await supabase.from('wizard_drafts').delete().eq('user_id', userId);
  await supabase.from('flow_sessions').delete().eq('user_id', userId);
}

// ---------------------------------------------------------------------------
// 4. Music Tracks (library + user uploaded tracks in Supabase)
// ---------------------------------------------------------------------------

interface MusicTrackRow {
  id: string;
  title: string;
  mood_tags: string[];
  niche_tags: string[];
  ad_safe?: boolean;
  ad_moods?: string[];
  bpm: number;
  duration_s: number;
  storage_bucket: string;
  storage_path: string;
  source: 'library' | 'user';
  user_id: string | null;
  license_note: string;
  active: boolean;
  created_at: string;
}

async function safeSignedStorageUrl(bucket: string, storagePath: string): Promise<string> {
  try {
    return await resolveSignedUrl(toStorageRef(bucket, storagePath));
  } catch (err) {
    console.warn('[supabaseStore] safeSignedStorageUrl failed:', bucket, storagePath, err);
    return '';
  }
}

async function hydrateMusicRow(row: MusicTrackRow): Promise<MusicTrack> {
  const audioUrl = await safeSignedStorageUrl(row.storage_bucket, row.storage_path);
  return {
    id: row.id,
    title: row.title,
    mood_tags: Array.isArray(row.mood_tags) ? row.mood_tags : [],
    niche_tags: Array.isArray(row.niche_tags) ? row.niche_tags : [],
    ad_safe: Boolean(row.ad_safe),
    ad_moods: Array.isArray(row.ad_moods)
      ? row.ad_moods.filter((m): m is string => typeof m === 'string')
      : [],
    bpm: row.bpm,
    duration_s: row.duration_s,
    source: row.source,
    user_id: row.user_id,
    audio_url: audioUrl,
    storage_path: row.storage_path,
    license_note: row.license_note,
    active: row.active,
  };
}

export async function listMusicTracksForUser(userId?: string | null): Promise<MusicTrack[]> {
  try {
    let query = supabase
      .from('music_tracks')
      .select('*')
      .eq('active', true)
      .order('created_at', { ascending: false });

    if (userId) {
      query = query.or(`source.eq.library,user_id.eq.${userId}`);
    } else {
      query = query.eq('source', 'library');
    }

    const { data, error } = await query;
    if (error) {
      console.warn('[supabaseStore] listMusicTracksForUser query error:', error.message);
      return [];
    }
    const rows = (data || []) as MusicTrackRow[];
    return await Promise.all(rows.map(hydrateMusicRow));
  } catch (err) {
    console.warn('[supabaseStore] listMusicTracksForUser unexpected failure:', err);
    return [];
  }
}

export async function listAllMusicTracksAdmin(): Promise<MusicTrack[]> {
  const { data, error } = await supabase
    .from('music_tracks')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) {
    throw new Error(`Failed to list admin music tracks: ${error.message}`);
  }
  return Promise.all(((data || []) as MusicTrackRow[]).map(hydrateMusicRow));
}

export async function getMusicTrackById(id: string): Promise<MusicTrack | null> {
  const { data, error } = await supabase
    .from('music_tracks')
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to fetch music track ${id}: ${error.message}`);
  }
  if (!data) return null;
  return hydrateMusicRow(data as MusicTrackRow);
}

export async function upsertMusicTrack(params: {
  id: string;
  title: string;
  moodTags: string[];
  nicheTags: string[];
  bpm: number;
  durationS: number;
  storageBucket: string;
  storagePath: string;
  source: 'library' | 'user';
  userId: string | null;
  licenseNote: string;
  active?: boolean;
}): Promise<MusicTrack> {
  const { data, error } = await supabase
    .from('music_tracks')
    .upsert(
      {
        id: params.id,
        title: params.title,
        mood_tags: params.moodTags,
        niche_tags: params.nicheTags,
        bpm: params.bpm,
        duration_s: params.durationS,
        storage_bucket: params.storageBucket,
        storage_path: params.storagePath,
        source: params.source,
        user_id: params.userId,
        license_note: params.licenseNote,
        active: params.active ?? true,
      },
      { onConflict: 'id' },
    )
    .select('*')
    .single();

  if (error || !data) {
    throw new Error(`Failed to save music track: ${error?.message || 'unknown error'}`);
  }
  return hydrateMusicRow(data as MusicTrackRow);
}

export async function updateMusicTrackAdMetadataAdmin(
  id: string,
  patch: {
    adSafe?: boolean;
    adMoods?: string[];
  },
): Promise<MusicTrack | null> {
  const updates: Record<string, unknown> = {};
  if (patch.adSafe !== undefined) {
    updates.ad_safe = Boolean(patch.adSafe);
  }
  if (patch.adMoods !== undefined) {
    updates.ad_moods = Array.from(
      new Set(
        patch.adMoods
          .map((m) => m.trim().toLowerCase())
          .filter(Boolean),
      ),
    );
  }
  if (Object.keys(updates).length === 0) {
    return getMusicTrackById(id);
  }

  const { data, error } = await supabase
    .from('music_tracks')
    .update(updates)
    .eq('id', id)
    .select('*')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update music track ad metadata ${id}: ${error.message}`);
  }
  if (!data) return null;
  return hydrateMusicRow(data as MusicTrackRow);
}

export async function deleteMusicTrackAdmin(id: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('music_tracks')
    .select('storage_bucket, storage_path')
    .eq('id', id)
    .maybeSingle();
  if (error || !data) return false;

  await deleteStorageObjects([toStorageRef(data.storage_bucket, data.storage_path)]);
  await supabase.from('music_tracks').delete().eq('id', id);
  return true;
}

// ---------------------------------------------------------------------------
// 5. Voice Preview Cache (Supabase Storage bucket: voice-previews)
// ---------------------------------------------------------------------------

export async function getCachedVoicePreview(voiceId: string): Promise<Buffer | null> {
  return downloadBufferFromStorage(BUCKETS.VOICE_PREVIEWS, `${voiceId}.wav`);
}

export async function getCachedVoicePreviewStrict(voiceId: string): Promise<Buffer | null> {
  const cleanPath = `${voiceId}.wav`;
  const { data, error } = await supabase.storage.from(BUCKETS.VOICE_PREVIEWS).download(cleanPath);
  if (!error && data) {
    const ab = await data.arrayBuffer();
    return Buffer.from(ab);
  }

  const msg = String((error as { message?: string } | null)?.message ?? '');
  const statusCode = String(
    (error as { statusCode?: string | number; status?: number } | null)?.statusCode ??
      (error as { status?: number } | null)?.status ??
      '',
  );
  const lower = msg.toLowerCase();
  const isNotFound =
    statusCode === '404' ||
    (lower.includes('not found') && !lower.includes('bucket')) ||
    lower.includes('object not found') ||
    (!msg && !statusCode);
  if (isNotFound) {
    return null;
  }

  throw new Error(
    `Storage read failed (${BUCKETS.VOICE_PREVIEWS}/${cleanPath}): ${msg || statusCode || 'unknown error'}`,
  );
}

export async function saveCachedVoicePreview(voiceId: string, wavBuffer: Buffer): Promise<string> {
  return uploadBufferToStorage({
    bucket: BUCKETS.VOICE_PREVIEWS,
    storagePath: `${voiceId}.wav`,
    buffer: wavBuffer,
    contentType: 'audio/wav',
    upsert: true,
  });
}

// ---------------------------------------------------------------------------
// 6. Generated Media & Prompt-Hash Cache
// ---------------------------------------------------------------------------

export async function getCachedGeneratedMedia(promptHash: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('generated_media_cache')
    .select('storage_bucket, storage_path')
    .eq('prompt_hash', promptHash)
    .maybeSingle();

  if (error || !data) return null;
  return toStorageRef(data.storage_bucket, data.storage_path);
}

export async function saveCachedGeneratedMedia(params: {
  promptHash: string;
  kind: 'scene_image' | 'character_portrait';
  storagePath: string;
  buffer: Buffer;
  mime: string;
}): Promise<string> {
  const storageRef = await uploadBufferToStorage({
    bucket: BUCKETS.GENERATED_MEDIA,
    storagePath: params.storagePath,
    buffer: params.buffer,
    contentType: params.mime,
    upsert: true,
  });

  await supabase.from('generated_media_cache').upsert(
    {
      prompt_hash: params.promptHash,
      kind: params.kind,
      storage_bucket: BUCKETS.GENERATED_MEDIA,
      storage_path: params.storagePath,
      mime: params.mime,
    },
    { onConflict: 'prompt_hash' },
  );

  return storageRef;
}

export async function saveGeneratedAudioToStorage(
  storagePath: string,
  wavBuffer: Buffer,
): Promise<string> {
  return uploadBufferToStorage({
    bucket: BUCKETS.GENERATED_MEDIA,
    storagePath,
    buffer: wavBuffer,
    contentType: 'audio/wav',
    upsert: true,
  });
}

export async function saveGeneratedImageToStorage(
  storagePath: string,
  imgBuffer: Buffer,
  contentType = 'image/png',
): Promise<string> {
  return uploadBufferToStorage({
    bucket: BUCKETS.GENERATED_MEDIA,
    storagePath,
    buffer: imgBuffer,
    contentType,
    upsert: true,
  });
}

export async function saveGeneratedVideoToStorage(
  storagePath: string,
  mp4Buffer: Buffer,
): Promise<string> {
  return uploadBufferToStorage({
    bucket: BUCKETS.GENERATED_MEDIA,
    storagePath,
    buffer: mp4Buffer,
    contentType: 'video/mp4',
    upsert: true,
  });
}

export async function saveGeneratedVideoFromFile(
  storagePath: string,
  filePath: string,
): Promise<string> {
  return uploadFileFromPathToStorage({
    bucket: BUCKETS.GENERATED_MEDIA,
    storagePath,
    filePath,
    contentType: 'video/mp4',
    upsert: true,
  });
}

// ---------------------------------------------------------------------------
// 7. Client Error Logs
// ---------------------------------------------------------------------------

export async function insertClientError(params: {
  userId: string | null;
  route: string;
  message: string;
  stack?: string | null;
  userAgent?: string | null;
  meta?: Record<string, any>;
}): Promise<void> {
  const { error } = await supabase.from('client_errors').insert({
    user_id: params.userId,
    route: params.route.slice(0, 200),
    message: params.message.slice(0, 2000),
    stack: params.stack ? params.stack.slice(0, 8000) : null,
    user_agent: params.userAgent ? params.userAgent.slice(0, 400) : null,
    meta: params.meta ?? {},
  });
  if (error) {
    console.error('[supabase] failed to insert client_error:', error.message);
  }
}

export async function listRecentClientErrors(limit = 50): Promise<any[]> {
  const { data, error } = await supabase
    .from('client_errors')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('[supabase] failed to list client_errors:', error.message);
    return [];
  }
  return data || [];
}
