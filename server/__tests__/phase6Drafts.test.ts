import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import Database from 'better-sqlite3';
import express, { type Request, type Response, type NextFunction } from 'express';
import { ensureCreationDraftsTables, getDraftRetentionDays } from '../db.ts';
import { registerDraftRoutes } from '../routes/drafts.ts';
import {
  deleteCreationDraft,
  getCreationDraft,
  listCreationDrafts,
  markCreationDraftConverted,
  migrateWizardDraftsForUser,
  purgeExpiredDrafts,
  upsertCreationDraft,
} from '../store/creationDraftsStore.ts';
import {
  DEFAULT_DRAFT_RETENTION_DAYS,
  DRAFT_MAX_PAYLOAD_BYTES,
  deriveDraftTitle,
  isDraftMeaningful,
  reconcileDraftCandidate,
  sanitizeDraftPayload,
} from '../../src/shared/drafts.ts';
import { validateAdminSettingUpdate } from '../../src/shared/videoPricing.ts';
import {
  clearLocalPrompt,
  loadLocalPrompt,
  reconcileServerDraftsWithLocal,
  saveLocalDraftSnapshot,
  saveLocalPrompt,
} from '../../src/lib/draftPersistence.ts';
import { buildUrlForRoute, parseLocationToRoute } from '../../src/lib/router.ts';

function createIsolatedDraftDb(): Database.Database {
  const testDb = new Database(':memory:');
  testDb.pragma('foreign_keys = ON');
  testDb.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE uploads (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL
    );
    CREATE TABLE credit_lots (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      remaining INTEGER NOT NULL
    );
  `);
  ensureCreationDraftsTables(testDb);
  testDb.prepare("INSERT INTO app_settings (key, value) VALUES ('draft_retention_days', '90')").run();
  return testDb;
}

function insertTestUser(testDb: Database.Database, userId: string): void {
  const now = new Date().toISOString();
  testDb
    .prepare(
      `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
       VALUES (?, ?, 'hash', ?, 'user', ?, ?)`,
    )
    .run(userId, `${userId}@example.test`, userId, now, now);
}

test('creation_drafts migration from legacy wizard_drafts is idempotent and strips secrets', async () => {
  const testDb = createIsolatedDraftDb();
  const userId = 'user-migrate-1';
  insertTestUser(testDb, userId);

  const now = new Date().toISOString();
  const legacyPayload = {
    topic: 'Five sunrise habits for founders',
    customVoiceUploadId: 'up_voice_123',
    signed_url: 'https://cdn.example/storage/v1/object/sign/bucket/key?token=secret',
    access_token: 'super-secret-token',
    reference_attachments: [
      {
        upload_id: 'up_ref_1',
        url: 'https://cdn.example/storage/v1/object/sign/bucket/ref.png?token=abc',
        original_name: 'ref.png',
      },
    ],
  };

  testDb
    .prepare(
      `INSERT INTO wizard_drafts (id, user_id, step, payload_json, created_at, updated_at)
       VALUES (?, ?, 3, ?, ?, ?)`,
    )
    .run('legacy-row-1', userId, JSON.stringify(legacyPayload), now, now);

  await migrateWizardDraftsForUser(userId, { database: testDb, useSupabase: false });
  await migrateWizardDraftsForUser(userId, { database: testDb, useSupabase: false });

  const drafts = await listCreationDrafts(userId, { database: testDb, useSupabase: false });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].id, `legacy-wizard-${userId}`);
  assert.equal(drafts[0].kind, 'reel');
  assert.equal(drafts[0].step, 3);
  assert.equal(drafts[0].title, 'Five sunrise habits for founders');
  assert.equal(drafts[0].payload.customVoiceUploadId, 'up_voice_123');
  assert.equal('signed_url' in drafts[0].payload, false);
  assert.equal('access_token' in drafts[0].payload, false);

  const refs = drafts[0].payload.reference_attachments as Array<Record<string, unknown>>;
  assert.equal(refs.length, 1);
  assert.equal(refs[0].upload_id, 'up_ref_1');
  assert.equal('url' in refs[0], false);

  testDb.close();
});

test('draft store supports multi-kind drafts, conversion, delete isolation, and retention purge', async () => {
  const testDb = createIsolatedDraftDb();
  const userId = 'user-store-1';
  insertTestUser(testDb, userId);

  testDb.prepare("INSERT INTO projects (id, user_id, status) VALUES ('proj_keep', ?, 'ready')").run(userId);
  testDb.prepare("INSERT INTO uploads (id, user_id) VALUES ('up_keep', ?)").run(userId);
  testDb.prepare("INSERT INTO credit_lots (id, user_id, remaining) VALUES ('lot_keep', ?, 50)").run(userId);

  const opts = { database: testDb, useSupabase: false };

  const videoRes = await upsertCreationDraft(
    {
      id: 'draft_video_1',
      userId,
      kind: 'video',
      step: 1,
      payload: { prompt: 'Drone hyperlapse above neon Tokyo rain', tier: 'standard', sourceUploadId: 'up_keep' },
    },
    opts,
  );
  assert.equal(videoRes.ok, true);

  const avatarRes = await upsertCreationDraft(
    {
      id: 'draft_avatar_1',
      userId,
      kind: 'avatar',
      step: 1,
      payload: { scriptText: 'Welcome back to our weekly clinic update', clipTitle: 'Clinic Update' },
    },
    opts,
  );
  assert.equal(avatarRes.ok, true);

  const ugcRes = await upsertCreationDraft(
    {
      id: 'draft_ugc_1',
      userId,
      kind: 'ugc',
      step: 4,
      payload: { productName: 'Lumia Glow Serum', adId: 'ad_ugc_1' },
    },
    opts,
  );
  assert.equal(ugcRes.ok, true);

  let active = await listCreationDrafts(userId, opts);
  assert.equal(active.length, 3);

  // Convert avatar draft -> excluded from active drafts list
  const converted = await markCreationDraftConverted('draft_avatar_1', userId, opts);
  assert.equal(converted, true);
  active = await listCreationDrafts(userId, opts);
  assert.equal(active.length, 2);
  assert.equal(active.some((d) => d.id === 'draft_avatar_1'), false);

  // Delete video draft -> removes only that draft; projects/uploads/credit_lots remain intact
  const deleted = await deleteCreationDraft('draft_video_1', userId, opts);
  assert.equal(deleted, true);
  assert.equal((testDb.prepare('SELECT COUNT(*) as c FROM projects WHERE id = ?').get('proj_keep') as { c: number }).c, 1);
  assert.equal((testDb.prepare('SELECT COUNT(*) as c FROM uploads WHERE id = ?').get('up_keep') as { c: number }).c, 1);
  assert.equal((testDb.prepare('SELECT COUNT(*) as c FROM credit_lots WHERE id = ?').get('lot_keep') as { c: number }).c, 1);

  // Retention auto-cleanup: default 90 days; make draft_ugc_1 untouched for 95 days and verify purge
  assert.equal(getDraftRetentionDays(testDb), DEFAULT_DRAFT_RETENTION_DAYS);
  const oldIso = new Date(Date.now() - 95 * 86_400_000).toISOString();
  testDb.prepare('UPDATE creation_drafts SET updated_at = ? WHERE id = ?').run(oldIso, 'draft_ugc_1');

  await upsertCreationDraft(
    {
      id: 'draft_fresh_reel',
      userId,
      kind: 'reel',
      step: 2,
      payload: { topic: 'Fresh reel kept past cleanup' },
    },
    opts,
  );

  const purge = await purgeExpiredDrafts(undefined, opts);
  assert.equal(purge.retentionDays, 90);
  assert.equal(purge.deletedCount, 1);

  active = await listCreationDrafts(userId, opts);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'draft_fresh_reel');

  // Admin setting validation for draft_retention_days
  assert.equal(validateAdminSettingUpdate('draft_retention_days', '30').ok, true);
  assert.equal(validateAdminSettingUpdate('draft_retention_days', '0').ok, false);
  assert.equal(validateAdminSettingUpdate('draft_retention_days', '14.5').ok, false);

  testDb.close();
});

test('HTTP /api/drafts routes enforce auth, cross-user ownership, payload cap, and optimistic locking', async () => {
  const testDb = createIsolatedDraftDb();
  const userA = 'user-http-a';
  const userB = 'user-http-b';
  insertTestUser(testDb, userA);
  insertTestUser(testDb, userB);

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-user');
    if (!uid) return res.status(401).json({ errorKey: 'auth.unauthorized' });
    (req as Request & { user: { id: string } }).user = { id: uid };
    next();
  };
  const rateLimitByUser = () => (_req: Request, _res: Response, next: NextFunction) => next();

  registerDraftRoutes(app, {
    requireAuth,
    rateLimitByUser,
    storeOptions: { database: testDb, useSupabase: false },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/drafts`);
    assert.equal(unauth.status, 401);

    // 2. User A saves a draft -> 200
    const putA = await fetch(`${baseUrl}/api/drafts/draft_http_1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': userA },
      body: JSON.stringify({
        kind: 'reel',
        step: 2,
        payload: { topic: 'Morning focus ritual', durationMinutes: 2 },
      }),
    });
    assert.equal(putA.status, 200);
    const putABody = (await putA.json()) as { draft: { id: string; updated_at: string; title: string } };
    assert.equal(putABody.draft.id, 'draft_http_1');
    assert.equal(putABody.draft.title, 'Morning focus ritual');

    // 3. Cross-user ownership checks (User B)
    const getB = await fetch(`${baseUrl}/api/drafts/draft_http_1`, {
      headers: { 'x-test-user': userB },
    });
    assert.equal(getB.status, 404);

    const putB = await fetch(`${baseUrl}/api/drafts/draft_http_1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': userB },
      body: JSON.stringify({ kind: 'reel', step: 2, payload: { topic: 'Hijack' } }),
    });
    assert.equal(putB.status, 403);

    const delB = await fetch(`${baseUrl}/api/drafts/draft_http_1`, {
      method: 'DELETE',
      headers: { 'x-test-user': userB },
    });
    assert.equal(delB.status, 404);

    // 4. Optimistic updated_at conflict check -> 409 when stale expected_updated_at passed
    const newerTs = new Date(Date.parse(putABody.draft.updated_at) + 5000).toISOString();
    const staleTs = new Date(Date.parse(putABody.draft.updated_at) - 5000).toISOString();

    const putNewer = await fetch(`${baseUrl}/api/drafts/draft_http_1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': userA },
      body: JSON.stringify({
        kind: 'reel',
        step: 3,
        payload: { topic: 'Updated morning focus ritual' },
        updated_at: newerTs,
      }),
    });
    assert.equal(putNewer.status, 200);

    const putConflict = await fetch(`${baseUrl}/api/drafts/draft_http_1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': userA },
      body: JSON.stringify({
        kind: 'reel',
        step: 3,
        payload: { topic: 'Stale overwrite attempt' },
        expected_updated_at: staleTs,
      }),
    });
    assert.equal(putConflict.status, 409);

    // 5. Payload limit > 256 KB -> 413
    const oversizedText = 'a'.repeat(DRAFT_MAX_PAYLOAD_BYTES + 2048);
    const putTooBig = await fetch(`${baseUrl}/api/drafts/draft_http_big`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': userA },
      body: JSON.stringify({
        kind: 'video',
        step: 1,
        payload: { prompt: oversizedText },
      }),
    });
    assert.equal(putTooBig.status, 413);

    // 6. Convert & Delete own draft
    const listA = await fetch(`${baseUrl}/api/drafts`, { headers: { 'x-test-user': userA } });
    assert.equal(listA.status, 200);
    const listABody = (await listA.json()) as { drafts: Array<{ id: string }>; retention_days: number };
    assert.equal(listABody.drafts.length, 1);
    assert.equal(listABody.retention_days, 90);

    const delA = await fetch(`${baseUrl}/api/drafts/draft_http_1`, {
      method: 'DELETE',
      headers: { 'x-test-user': userA },
    });
    assert.equal(delA.status, 200);
    assert.equal(await getCreationDraft('draft_http_1', userA, { database: testDb, useSupabase: false }), null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    testDb.close();
  }
});

test('shared draft helpers, prompt persistence, reconciliation, and ?draft= routing', () => {
  // Meaningful check prevents blank drafts on step 1
  assert.equal(isDraftMeaningful('reel', { durationMinutes: 2, aspectRatio: '9:16' }, 1), false);
  assert.equal(isDraftMeaningful('reel', { topic: 'Quick reel idea' }, 1), true);
  assert.equal(isDraftMeaningful('reel', {}, 2), true);

  // Derive title fallbacks & auto-word clipping
  assert.equal(deriveDraftTitle('video', {}), 'Untitled video');
  assert.equal(
    deriveDraftTitle('reel', { topic: 'One two three four five six seven eight nine ten' }),
    'One two three four five six seven eight',
  );

  // Secret/signed URL sanitization
  const cleaned = sanitizeDraftPayload({
    prompt: 'Hello world',
    api_key: 'sk-123',
    uploadUrl: 'https://signed.example?token=xyz',
    uploadedPhotoId: 'up_photo_9',
  });
  assert.equal(cleaned.prompt, 'Hello world');
  assert.equal(cleaned.uploadedPhotoId, 'up_photo_9');
  assert.equal('api_key' in cleaned, false);
  assert.equal('uploadUrl' in cleaned, false);

  // Reconcile newest updated_at
  const olderServer = {
    id: 'd1',
    kind: 'reel' as const,
    step: 1,
    payload: { topic: 'Server older' },
    updated_at: '2026-10-01T10:00:00.000Z',
  };
  const newerLocal = {
    id: 'd1',
    kind: 'reel' as const,
    step: 2,
    payload: { topic: 'Local newer' },
    updated_at: '2026-10-01T10:05:00.000Z',
  };
  const rec = reconcileDraftCandidate(newerLocal, olderServer);
  assert.equal(rec.localIsNewer, true);
  assert.equal(rec.chosen?.payload.topic, 'Local newer');

  // Mock window.localStorage to verify user-scoped prompt persistence & reconciliation
  const backingStore = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return backingStore.size;
    },
    clear: () => backingStore.clear(),
    getItem: (k: string) => backingStore.get(k) ?? null,
    key: (idx: number) => Array.from(backingStore.keys())[idx] ?? null,
    removeItem: (k: string) => {
      backingStore.delete(k);
    },
    setItem: (k: string, v: string) => {
      backingStore.set(k, v);
    },
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window: unknown }).window = { localStorage: mockStorage };

  try {
    saveLocalPrompt('u1', 'video', 'prompt', 'Cinematic ocean dusk flyover', 'd_v_local');
    saveLocalPrompt('u2', 'video', 'prompt', 'Other user prompt', null);

    // User isolation
    assert.equal(loadLocalPrompt('u1', 'video', 'prompt')?.text, 'Cinematic ocean dusk flyover');
    assert.equal(loadLocalPrompt('u2', 'video', 'prompt')?.text, 'Other user prompt');

    // Persists until explicit clear
    assert.equal(loadLocalPrompt('u1', 'video', 'prompt')?.draftId, 'd_v_local');
    clearLocalPrompt('u1', 'video', 'prompt');
    assert.equal(loadLocalPrompt('u1', 'video', 'prompt'), null);
    assert.equal(loadLocalPrompt('u2', 'video', 'prompt')?.text, 'Other user prompt');

    // Local snapshot overrides stale server snapshot on reconciliation
    const localTs = new Date(Date.now() + 10_000).toISOString();
    saveLocalDraftSnapshot({
      id: 'd_rec_1',
      userId: 'u1',
      kind: 'avatar',
      step: 1,
      title: 'Local newest avatar',
      thumbnail_url: null,
      payload: { scriptText: 'Local newest avatar text' },
      updated_at: localTs,
    });

    const merged = reconcileServerDraftsWithLocal('u1', [
      {
        id: 'd_rec_1',
        user_id: 'u1',
        kind: 'avatar',
        step: 1,
        title: 'Older server avatar',
        thumbnail_url: null,
        payload: { scriptText: 'Older server avatar text' },
        status: 'active',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].payload.scriptText, 'Local newest avatar text');
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = prevWindow;
    }
  }

  // Router deep links for all 4 studio kinds
  assert.equal(parseLocationToRoute('/create', `?draft=${crypto.randomUUID().slice(0, 8)}&step=4`).step, 4);
  assert.equal(buildUrlForRoute({ route: 'ugc', draftId: 'd_ugc_7' }), '/ugc?draft=d_ugc_7');
  assert.equal(buildUrlForRoute({ route: 'avatar', draftId: 'd_av_7' }), '/avatar?draft=d_av_7');
});
