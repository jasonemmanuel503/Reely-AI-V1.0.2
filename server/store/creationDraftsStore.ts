import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  db as defaultDb,
  ensureCreationDraftsTables,
  getDraftRetentionDays,
} from '../db.ts';
import { isSupabaseConfigured, supabase } from '../supabase.ts';
import {
  DRAFT_MAX_PAYLOAD_BYTES,
  deriveDraftTitle,
  getPayloadByteSize,
  normalizeDraftRecord,
  sanitizeDraftPayload,
} from '../../src/shared/drafts.ts';
import type {
  CreationDraft,
  DraftKind,
  WizardDraft,
  WizardStatePayload,
} from '../../src/shared/types.ts';

export interface CreationDraftsStoreOptions {
  database?: Database.Database;
  useSupabase?: boolean;
}

function getDb(opts?: CreationDraftsStoreOptions): Database.Database {
  const target = opts?.database ?? defaultDb;
  ensureCreationDraftsTables(target);
  return target;
}

function shouldUseSupabase(opts?: CreationDraftsStoreOptions): boolean {
  if (opts?.useSupabase !== undefined) return opts.useSupabase && isSupabaseConfigured();
  if (opts?.database && opts.database !== defaultDb) return false;
  return isSupabaseConfigured();
}

function isMissingSupabaseDraftsTableError(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? err ?? '').toLowerCase();
  return (
    msg.includes('creation_drafts') &&
    (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('not found'))
  );
}

/**
 * Idempotent migration of legacy single `wizard_drafts` row (SQLite and/or Supabase)
 * into `creation_drafts` with kind='reel'. Running twice never creates duplicates.
 */
export async function migrateWizardDraftsForUser(
  userId: string,
  opts?: CreationDraftsStoreOptions,
): Promise<void> {
  const targetDb = getDb(opts);
  const legacyId = `legacy-wizard-${userId}`;

  // 1. Check SQLite wizard_drafts if present
  try {
    const localRows = targetDb
      .prepare('SELECT id, user_id, step, payload_json, created_at, updated_at FROM wizard_drafts WHERE user_id = ?')
      .all(userId) as Array<{
      id: string;
      user_id: string;
      step: number;
      payload_json: string;
      created_at: string;
      updated_at: string;
    }>;

    for (const row of localRows) {
      let parsedPayload: Record<string, unknown> = {};
      try {
        parsedPayload = JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
      } catch {
        parsedPayload = {};
      }
      const cleanPayload = sanitizeDraftPayload(parsedPayload);
      const step = Math.max(1, Math.min(5, Number(row.step) || 1));
      const title = deriveDraftTitle('reel', cleanPayload);
      targetDb
        .prepare(
          `INSERT OR IGNORE INTO creation_drafts
            (id, user_id, kind, step, payload_json, title, thumbnail_url, status, created_at, updated_at)
           VALUES (?, ?, 'reel', ?, ?, ?, NULL, 'active', ?, ?)`,
        )
        .run(
          legacyId,
          userId,
          step,
          JSON.stringify(cleanPayload),
          title,
          row.created_at || new Date().toISOString(),
          row.updated_at || new Date().toISOString(),
        );
    }
  } catch (err) {
    console.warn('[creation_drafts] local wizard_drafts migration warning:', err);
  }

  // 2. Check Supabase wizard_drafts when configured
  if (!shouldUseSupabase(opts)) return;
  try {
    const { data: legacy, error } = await supabase
      .from('wizard_drafts')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error || !legacy) return;

    const cleanPayload = sanitizeDraftPayload(
      (legacy.payload && typeof legacy.payload === 'object'
        ? legacy.payload
        : {}) as Record<string, unknown>,
    );
    const step = Math.max(1, Math.min(5, Number(legacy.step) || 1));
    const title = deriveDraftTitle('reel', cleanPayload);
    const createdAt = typeof legacy.created_at === 'string' ? legacy.created_at : new Date().toISOString();
    const updatedAt = typeof legacy.updated_at === 'string' ? legacy.updated_at : createdAt;

    targetDb
      .prepare(
        `INSERT OR IGNORE INTO creation_drafts
          (id, user_id, kind, step, payload_json, title, thumbnail_url, status, created_at, updated_at)
         VALUES (?, ?, 'reel', ?, ?, ?, NULL, 'active', ?, ?)`,
      )
      .run(legacyId, userId, step, JSON.stringify(cleanPayload), title, createdAt, updatedAt);

    // Ensure Supabase creation_drafts row also exists idempotently
    const existingRemote = await supabase
      .from('creation_drafts')
      .select('id')
      .eq('id', legacyId)
      .maybeSingle();
    if (!existingRemote.error && !existingRemote.data) {
      await supabase.from('creation_drafts').upsert(
        {
          id: legacyId,
          user_id: userId,
          kind: 'reel',
          step,
          payload_json: cleanPayload,
          title,
          thumbnail_url: null,
          status: 'active',
          created_at: createdAt,
          updated_at: updatedAt,
        },
        { onConflict: 'id', ignoreDuplicates: true },
      );
    }
  } catch (err) {
    if (!isMissingSupabaseDraftsTableError(err)) {
      console.warn('[creation_drafts] Supabase wizard_drafts migration warning:', err);
    }
  }
}

export async function listCreationDrafts(
  userId: string,
  opts?: CreationDraftsStoreOptions,
): Promise<CreationDraft[]> {
  const targetDb = getDb(opts);
  await migrateWizardDraftsForUser(userId, opts);

  if (shouldUseSupabase(opts)) {
    try {
      const { data, error } = await supabase
        .from('creation_drafts')
        .select('*')
        .eq('user_id', userId)
        .eq('status', 'active')
        .order('updated_at', { ascending: false });
      if (!error && Array.isArray(data)) {
        const normalized = data.map((r) => normalizeDraftRecord(r as Record<string, unknown>));
        // Mirror active drafts into SQLite cleanly
        const upsertStmt = targetDb.prepare(
          `INSERT INTO creation_drafts
            (id, user_id, kind, step, payload_json, title, thumbnail_url, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             step = excluded.step,
             payload_json = excluded.payload_json,
             title = excluded.title,
             thumbnail_url = excluded.thumbnail_url,
             status = excluded.status,
             updated_at = excluded.updated_at
           WHERE excluded.updated_at >= creation_drafts.updated_at`,
        );
        const tx = targetDb.transaction(() => {
          for (const d of normalized) {
            upsertStmt.run(
              d.id,
              d.user_id,
              d.kind,
              d.step,
              JSON.stringify(d.payload),
              d.title,
              d.thumbnail_url,
              d.status,
              d.created_at,
              d.updated_at,
            );
          }
        });
        tx();
      } else if (error && !isMissingSupabaseDraftsTableError(error)) {
        console.warn('[creation_drafts] supabase list fallback to sqlite:', error.message);
      }
    } catch (err) {
      if (!isMissingSupabaseDraftsTableError(err)) {
        console.warn('[creation_drafts] supabase list error:', err);
      }
    }
  }

  const rows = targetDb
    .prepare(
      `SELECT * FROM creation_drafts
       WHERE user_id = ? AND status = 'active'
       ORDER BY updated_at DESC`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  return rows.map(normalizeDraftRecord);
}

export async function getCreationDraft(
  id: string,
  userId: string,
  opts?: CreationDraftsStoreOptions,
): Promise<CreationDraft | null> {
  const targetDb = getDb(opts);
  const localRow = targetDb
    .prepare('SELECT * FROM creation_drafts WHERE id = ? AND user_id = ?')
    .get(id, userId) as Record<string, unknown> | undefined;

  if (shouldUseSupabase(opts)) {
    try {
      const { data, error } = await supabase
        .from('creation_drafts')
        .select('*')
        .eq('id', id)
        .eq('user_id', userId)
        .maybeSingle();
      if (!error && data) {
        const remoteDraft = normalizeDraftRecord(data as Record<string, unknown>);
        if (!localRow || Date.parse(remoteDraft.updated_at) >= Date.parse(String(localRow.updated_at ?? ''))) {
          targetDb
            .prepare(
              `INSERT OR REPLACE INTO creation_drafts
                (id, user_id, kind, step, payload_json, title, thumbnail_url, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              remoteDraft.id,
              remoteDraft.user_id,
              remoteDraft.kind,
              remoteDraft.step,
              JSON.stringify(remoteDraft.payload),
              remoteDraft.title,
              remoteDraft.thumbnail_url,
              remoteDraft.status,
              remoteDraft.created_at,
              remoteDraft.updated_at,
            );
          return remoteDraft;
        }
      }
    } catch (err) {
      if (!isMissingSupabaseDraftsTableError(err)) {
        console.warn('[creation_drafts] supabase get error:', err);
      }
    }
  }

  return localRow ? normalizeDraftRecord(localRow) : null;
}

export type UpsertCreationDraftResult =
  | { ok: true; draft: CreationDraft }
  | { ok: false; code: 'FORBIDDEN' | 'PAYLOAD_TOO_LARGE' | 'CONFLICT'; existing?: CreationDraft };

export async function upsertCreationDraft(
  params: {
    id: string;
    userId: string;
    kind: DraftKind;
    step: number;
    payload: Record<string, unknown>;
    title?: string | null;
    thumbnailUrl?: string | null;
    expectedUpdatedAt?: string | null;
    updatedAt?: string | null;
  },
  opts?: CreationDraftsStoreOptions,
): Promise<UpsertCreationDraftResult> {
  const targetDb = getDb(opts);
  const cleanPayload = sanitizeDraftPayload(params.payload);
  const payloadJson = JSON.stringify(cleanPayload);

  if (getPayloadByteSize(payloadJson) > DRAFT_MAX_PAYLOAD_BYTES) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
  }

  // Ownership check across all users
  const ownerCheck = targetDb
    .prepare('SELECT * FROM creation_drafts WHERE id = ?')
    .get(params.id) as Record<string, unknown> | undefined;

  if (ownerCheck && String(ownerCheck.user_id) !== params.userId) {
    return { ok: false, code: 'FORBIDDEN' };
  }

  // Also check Supabase if local row didn't exist yet (multi-device or collision check)
  let existingDraft = ownerCheck ? normalizeDraftRecord(ownerCheck) : null;
  if (!existingDraft && shouldUseSupabase(opts)) {
    try {
      const { data, error } = await supabase
        .from('creation_drafts')
        .select('*')
        .eq('id', params.id)
        .maybeSingle();
      if (!error && data) {
        if (String(data.user_id) !== params.userId) {
          return { ok: false, code: 'FORBIDDEN' };
        }
        existingDraft = normalizeDraftRecord(data as Record<string, unknown>);
      }
    } catch {
      // Non-fatal
    }
  }

  if (existingDraft && params.expectedUpdatedAt) {
    const existingMs = Date.parse(existingDraft.updated_at);
    const expectedMs = Date.parse(params.expectedUpdatedAt);
    if (Number.isFinite(existingMs) && Number.isFinite(expectedMs) && existingMs > expectedMs) {
      return { ok: false, code: 'CONFLICT', existing: existingDraft };
    }
  }

  const now = new Date().toISOString();
  const candidateUpdatedAt =
    params.updatedAt && Number.isFinite(Date.parse(params.updatedAt))
      ? new Date(Math.min(Date.now() + 5000, Date.parse(params.updatedAt))).toISOString()
      : now;
  const createdAt = existingDraft?.created_at ?? now;
  const step = Math.max(1, Math.min(10, Math.round(params.step || 1)));
  const title = deriveDraftTitle(params.kind, cleanPayload, params.title);
  const thumbnailUrl =
    typeof params.thumbnailUrl === 'string' && params.thumbnailUrl.trim()
      ? params.thumbnailUrl.trim()
      : (existingDraft?.thumbnail_url ?? null);

  targetDb
    .prepare(
      `INSERT INTO creation_drafts
        (id, user_id, kind, step, payload_json, title, thumbnail_url, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind,
         step = excluded.step,
         payload_json = excluded.payload_json,
         title = excluded.title,
         thumbnail_url = excluded.thumbnail_url,
         status = 'active',
         updated_at = excluded.updated_at`,
    )
    .run(
      params.id,
      params.userId,
      params.kind,
      step,
      payloadJson,
      title,
      thumbnailUrl,
      createdAt,
      candidateUpdatedAt,
    );

  const saved: CreationDraft = {
    id: params.id,
    user_id: params.userId,
    kind: params.kind,
    step,
    payload: cleanPayload,
    title,
    thumbnail_url: thumbnailUrl,
    status: 'active',
    created_at: createdAt,
    updated_at: candidateUpdatedAt,
  };

  if (shouldUseSupabase(opts)) {
    try {
      const { error } = await supabase.from('creation_drafts').upsert(
        {
          id: saved.id,
          user_id: saved.user_id,
          kind: saved.kind,
          step: saved.step,
          payload_json: saved.payload,
          title: saved.title,
          thumbnail_url: saved.thumbnail_url,
          status: 'active',
          created_at: saved.created_at,
          updated_at: saved.updated_at,
        },
        { onConflict: 'id' },
      );
      if (error && !isMissingSupabaseDraftsTableError(error)) {
        console.warn('[creation_drafts] supabase upsert warning:', error.message);
      }
    } catch (err) {
      if (!isMissingSupabaseDraftsTableError(err)) {
        console.warn('[creation_drafts] supabase upsert error:', err);
      }
    }
  }

  return { ok: true, draft: saved };
}

export async function markCreationDraftConverted(
  id: string,
  userId: string,
  opts?: CreationDraftsStoreOptions,
): Promise<boolean> {
  if (!id || !userId) return false;
  const targetDb = getDb(opts);
  const now = new Date().toISOString();
  const res = targetDb
    .prepare(
      `UPDATE creation_drafts
       SET status = 'converted', updated_at = ?
       WHERE id = ? AND user_id = ?`,
    )
    .run(now, id, userId);

  if (id === `legacy-wizard-${userId}`) {
    targetDb.prepare('DELETE FROM wizard_drafts WHERE user_id = ?').run(userId);
  }

  if (shouldUseSupabase(opts)) {
    try {
      await supabase
        .from('creation_drafts')
        .update({ status: 'converted', updated_at: now })
        .eq('id', id)
        .eq('user_id', userId);
      if (id === `legacy-wizard-${userId}`) {
        await supabase.from('wizard_drafts').delete().eq('user_id', userId);
      }
    } catch (err) {
      if (!isMissingSupabaseDraftsTableError(err)) {
        console.warn('[creation_drafts] supabase mark converted warning:', err);
      }
    }
  }

  return res.changes > 0;
}

export async function deleteCreationDraft(
  id: string,
  userId: string,
  opts?: CreationDraftsStoreOptions,
): Promise<boolean> {
  const targetDb = getDb(opts);
  const existing = targetDb
    .prepare('SELECT id FROM creation_drafts WHERE id = ? AND user_id = ?')
    .get(id, userId) as { id: string } | undefined;

  let deleted = false;
  if (existing) {
    const res = targetDb
      .prepare('DELETE FROM creation_drafts WHERE id = ? AND user_id = ?')
      .run(id, userId);
    deleted = res.changes > 0;
  }

  if (id === `legacy-wizard-${userId}`) {
    targetDb.prepare('DELETE FROM wizard_drafts WHERE user_id = ?').run(userId);
  }

  if (shouldUseSupabase(opts)) {
    try {
      const { data } = await supabase
        .from('creation_drafts')
        .delete()
        .eq('id', id)
        .eq('user_id', userId)
        .select('id');
      if (Array.isArray(data) && data.length > 0) deleted = true;
      if (id === `legacy-wizard-${userId}`) {
        await supabase.from('wizard_drafts').delete().eq('user_id', userId);
      }
    } catch (err) {
      if (!isMissingSupabaseDraftsTableError(err)) {
        console.warn('[creation_drafts] supabase delete warning:', err);
      }
    }
  }

  return deleted;
}

export async function purgeExpiredDrafts(
  retentionDays?: number,
  opts?: CreationDraftsStoreOptions,
): Promise<{ deletedCount: number; retentionDays: number }> {
  const targetDb = getDb(opts);
  const days =
    retentionDays !== undefined && Number.isFinite(retentionDays) && retentionDays >= 1
      ? Math.round(retentionDays)
      : getDraftRetentionDays(targetDb);
  const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();

  const res = targetDb
    .prepare(
      `DELETE FROM creation_drafts
       WHERE status = 'active' AND updated_at < ?`,
    )
    .run(cutoffIso);

  let deletedCount = res.changes;

  if (shouldUseSupabase(opts)) {
    try {
      const { data } = await supabase
        .from('creation_drafts')
        .delete()
        .eq('status', 'active')
        .lt('updated_at', cutoffIso)
        .select('id');
      if (Array.isArray(data) && data.length > deletedCount) {
        deletedCount = data.length;
      }
    } catch (err) {
      if (!isMissingSupabaseDraftsTableError(err)) {
        console.warn('[creation_drafts] supabase purge warning:', err);
      }
    }
  }

  return { deletedCount, retentionDays: days };
}

// ---------------------------------------------------------------------------
// Backwards-compatible aliases for legacy /api/wizard-draft callers
// ---------------------------------------------------------------------------

function toLegacyWizardDraft(d: CreationDraft): WizardDraft {
  return {
    id: d.id,
    user_id: d.user_id,
    step: d.step,
    payload: d.payload as Partial<WizardStatePayload>,
    created_at: d.created_at,
    updated_at: d.updated_at,
  };
}

export async function getLegacyReelDraft(
  userId: string,
  opts?: CreationDraftsStoreOptions,
): Promise<WizardDraft | null> {
  const drafts = await listCreationDrafts(userId, opts);
  const latestReel = drafts.find((d) => d.kind === 'reel');
  return latestReel ? toLegacyWizardDraft(latestReel) : null;
}

export async function upsertLegacyReelDraft(
  params: { userId: string; step: number; payload: Partial<WizardStatePayload> },
  opts?: CreationDraftsStoreOptions,
): Promise<WizardDraft> {
  const legacyId = `legacy-wizard-${params.userId}`;
  const existingList = await listCreationDrafts(params.userId, opts);
  const targetId = existingList.find((d) => d.kind === 'reel')?.id ?? legacyId;

  const res = await upsertCreationDraft(
    {
      id: targetId,
      userId: params.userId,
      kind: 'reel',
      step: params.step,
      payload: (params.payload ?? {}) as Record<string, unknown>,
    },
    opts,
  );
  if (!res.ok) {
    if (res.code === 'PAYLOAD_TOO_LARGE') {
      throw new Error('Draft payload exceeds maximum allowed size (256 KB).');
    }
    if (res.existing) return toLegacyWizardDraft(res.existing);
    throw new Error(`Failed to upsert legacy reel draft: ${res.code}`);
  }
  return toLegacyWizardDraft(res.draft);
}

export async function deleteLegacyReelDraft(
  userId: string,
  opts?: CreationDraftsStoreOptions,
): Promise<void> {
  const drafts = await listCreationDrafts(userId, opts);
  for (const d of drafts) {
    if (d.kind === 'reel') {
      await markCreationDraftConverted(d.id, userId, opts);
    }
  }
}

export function generateDraftId(): string {
  return crypto.randomUUID();
}
