import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express, { type Request, type Response, type NextFunction } from 'express';
import type {
  MusicTrack,
  UgcAdCopyData,
  UgcConceptItem,
  UgcOverlaySpec,
  UgcProductSheet,
  UgcScriptData,
  UgcShotPlanItem,
} from '../../src/shared/types.ts';
import { computeKeyframeBatchReserveCredits } from '../ugc/keyframes.ts';
import { db, getUserCreditBalance, grantCredits, initDatabase, reserveCredits } from '../db.ts';
import { runGenerateUgcJob } from '../ugc/pipeline.ts';
import { listUgcRecipes, setUgcRecipeEnabled } from '../ugc/recipes/index.ts';
import { registerUgcRoutes, type UgcRouteUser } from '../ugc/routes.ts';
import { createUgcAd, listUgcAssets, updateUgcAd, upsertUgcAsset } from '../ugc/store.ts';
import { buildFalVideoInput } from '../video/provider.ts';

const execFileAsync = promisify(execFile);

const TEST_SHEET: UgcProductSheet = {
  suggested_category: 'Vehicles & Scooters',
  name_guess: 'AeroVolt City Scooter X2',
  dominant_colors: ['matte obsidian', 'copper orange'],
  materials: ['aircraft aluminum frame', 'pneumatic rubber tires'],
  shape_description: 'Foldable two-wheel electric commuter scooter with LED deck',
  visible_text_and_logos: ['AEROVOLT'],
  key_parts_and_features: ['2 wheels', 'disc brake', 'digital handlebar display'],
  scale_hints: 'Full adult standing commuter scooter',
  visible_sides: ['front', 'side'],
  unseen_sides: ['back'],
  photo_quality_issues: [],
  restricted_product_flags: [],
};

function makeFakePngBuffer(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

async function generateSyntheticPngBuffer(width = 360, height = 640): Promise<Buffer> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ugc-test-png-'));
  const out = path.join(dir, 'kf.png');
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${width}x${height}:rate=1:duration=1`,
      '-frames:v',
      '1',
      out,
    ]);
    return await fsp.readFile(out);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function generateSyntheticMp4Buffer(width = 360, height = 640, durationSec = 2): Promise<Buffer> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ugc-test-clip-'));
  const out = path.join(dir, 'clip.mp4');
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${width}x${height}:rate=24:duration=${durationSec}`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      out,
    ]);
    return await fsp.readFile(out);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function generateSyntheticWavBuffer(durationSec = 2): Promise<Buffer> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ugc-test-wav-'));
  const out = path.join(dir, 'voice.wav');
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSec}`,
      '-ar',
      '24000',
      '-ac',
      '1',
      out,
    ]);
    return await fsp.readFile(out);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function startTestApp(opts?: {
  users: Record<string, UgcRouteUser>;
  mockImages?: Map<string, Buffer>;
  plannerMockState?: {
    moderationMode?: 'allow' | 'block' | 'unavailable';
    languagesSeen: string[];
  };
  kfFailShotIndexes?: Set<number>;
  kfRetryOnceShotIndexes?: Set<number>;
  musicTracks?: MusicTrack[];
}) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const attachUser = (req: Request, res: Response, next: NextFunction) => {
    const uid = String(req.header('x-test-user') || '');
    const user = opts?.users[uid];
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    (req as Request & { user: UgcRouteUser }).user = user;
    next();
  };
  const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
    attachUser(req, res, () => {
      const u = (req as Request & { user: UgcRouteUser }).user;
      if (u.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
      next();
    });
  };

  const mockImages = opts?.mockImages ?? new Map<string, Buffer>();
  const kfAttempts = new Map<number, number>();
  const pngBuf = makeFakePngBuffer();

  registerUgcRoutes(app, {
    requireAuth: attachUser,
    requireAdmin,
    writeAudit: () => undefined,
    downloadBufferFn: async (ref: string) => mockImages.get(ref) ?? pngBuf,
    uploadOps: {
      getUploadRowFn: async (id: string, userId: string) => ({
        id,
        user_id: userId,
        kind: 'image',
        status: 'ready',
        rights_confirmed: true,
        storage_bucket: 'user-uploads',
        storage_path: `${userId}/${id}.png`,
        filename: `${id}.png`,
        mime: 'image/png',
        size: pngBuf.length,
        size_bytes: pngBuf.length,
        width: 1024,
        height: 1024,
        duration_s: null,
        sha256: 'abc',
        created_at: new Date().toISOString(),
        moderation_status: 'passed',
        moderation_reason: null,
      }),
      listMusicTracksFn: async () => opts?.musicTracks ?? [],
      getMusicTrackByIdFn: async (id: string) =>
        (opts?.musicTracks ?? []).find((t) => t.id === id) ?? null,
    },
    plannerOps: {
      extractSheetFn: async ({ language }) => {
        opts?.plannerMockState?.languagesSeen.push(language ?? 'en');
        return {
          productSheet: TEST_SHEET,
          model: 'mock-vision',
        };
      },
      moderateFn: async () => {
        const mode = opts?.plannerMockState?.moderationMode ?? 'allow';
        if (mode === 'unavailable') {
          return {
            allowed: false,
            blockedCategories: [],
            blockedReason: 'Moderation service temporarily unavailable.',
            failClosedReason: 'GEMINI_UNAVAILABLE',
            warnings: [],
            requiresUserEdit: false,
          };
        }
        if (mode === 'block') {
          return {
            allowed: false,
            blockedCategories: ['weapons'],
            blockedReason: 'Blocked product category.',
            warnings: [],
            requiresUserEdit: false,
          };
        }
        return {
          allowed: true,
          blockedCategories: [],
          blockedReason: null,
          warnings: [],
          requiresUserEdit: false,
        };
      },
      conceptsFn: async ({ language }) => {
        opts?.plannerMockState?.languagesSeen.push(language);
        const isFr = language === 'fr';
        const concepts: UgcConceptItem[] = [0, 1, 2].map((index) => ({
          index,
          title: isFr ? `Concept FR ${index + 1}` : `Concept EN ${index + 1}`,
          hook: isFr ? 'Roulez sans effort en ville !' : 'Glide past morning traffic.',
          angle: isFr ? 'Vue studio dynamique' : 'Dynamic studio orbit',
          lighting: 'clean_studio',
          visual_direction: isFr ? 'Plan rapproché propre' : 'Clean studio macro & orbit',
        }));
        return {
          concepts,
          model: 'mock-text',
        };
      },
      scriptPlanFn: async ({ language, durationSeconds }) => {
        opts?.plannerMockState?.languagesSeen.push(language);
        const isFr = language === 'fr';
        const shots: UgcShotPlanItem[] = [0, 1, 2].map((shot_index) => ({
          shot_index,
          role: shot_index === 0 ? 'hook_reveal' : shot_index === 1 ? 'orbit_360' : 'cta_packshot',
          duration_seconds: Math.round(durationSeconds / 3),
          camera_move: shot_index === 0 ? 'push_in' : shot_index === 1 ? 'orbit_left' : 'pull_back_reveal',
          lighting: 'clean_studio',
          visual_prompt: `Shot ${shot_index + 1} commercial showcase of AeroVolt scooter`,
          narration_line: isFr ? `Plan ${shot_index + 1} en français.` : `Shot ${shot_index + 1} narration.`,
          on_screen_text: shot_index === 0 ? (isFr ? 'Nouveau X2' : 'Meet X2') : '',
          sfx_prompt: 'subtle swoosh',
          angle_source: shot_index === 1 ? 'ai_inferred' : 'uploaded',
          status: 'pending',
        }));
        const adCopy: UgcAdCopyData = {
          headline: isFr ? 'Le scooter urbain X2' : 'Glide Past Traffic With X2',
          primary_text: isFr ? 'Autonomie et confort.' : 'Built for daily riders.',
          description: isFr ? 'Livraison rapide' : 'Order today',
          cta_label: isFr ? 'Commander' : 'Shop Now',
          whatsapp_prefill: isFr ? 'Bonjour, je veux AeroVolt X2' : 'Hi, tell me about AeroVolt X2',
        };
        const script: UgcScriptData = {
          title: isFr ? 'AeroVolt X2 Pub' : 'AeroVolt X2 Showcase',
          full_voiceover: shots.map((s) => s.narration_line).join(' '),
          duration_seconds: durationSeconds,
          ad_copy: adCopy,
        };
        const overlays: UgcOverlaySpec = {
          aspectRatio: '9:16',
          brandColors: { primary: '#111827', secondary: '#F59E0B', text: '#FFFFFF' },
          animation: 'fade',
          productName: { text: 'AeroVolt X2' },
          cta: { text: adCopy.cta_label },
        };
        return {
          script,
          shots,
          adCopy,
          overlays,
          model: 'mock-text',
        };
      },
    },
    keyframeDeps: {
      downloadBufferFn: async () => pngBuf,
      saveImageFn: async (storagePath: string) => {
        const ref = `storage://generated-media/${storagePath}`;
        mockImages.set(ref, pngBuf);
        return ref;
      },
      imageGenFn: async (params) => {
        const match = /Shot\s+(\d+)/i.exec(params.prompt);
        const shotIdx = match ? Number(match[1]) - 1 : 0;
        const attempt = (kfAttempts.get(shotIdx) ?? 0) + 1;
        kfAttempts.set(shotIdx, attempt);
        if (opts?.kfFailShotIndexes?.has(shotIdx)) {
          throw new Error('MOCK_KF_FAIL');
        }
        const ref = `storage://generated-media/mock_kf_${shotIdx}_${attempt}.png`;
        mockImages.set(ref, pngBuf);
        return {
          storageRef: ref,
          cacheHit: false,
          model: 'mock-img',
          mimeType: 'image/png',
          timings: { apiMs: 1, uploadMs: 1, totalMs: 2 },
        };
      },
      qaFn: async () => {
        // Trigger a single QA fail+retry when configured
        if (opts?.kfRetryOnceShotIndexes && opts.kfRetryOnceShotIndexes.size > 0) {
          const [first] = Array.from(opts.kfRetryOnceShotIndexes);
          opts.kfRetryOnceShotIndexes.delete(first);
          return {
            status: 'evaluated',
            score: 42,
            pass: false,
            qaUnavailable: false,
            issues: ['Wheel alignment slightly off'],
            fixHint: 'Keep both wheels centered cleanly',
            framesChecked: 1,
          };
        }
        return {
          status: 'evaluated',
          score: 92,
          pass: true,
          qaUnavailable: false,
          issues: [],
          fixHint: '',
          framesChecked: 1,
        };
      },
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function reqJson(
    method: string,
    urlPath: string,
    userId: string,
    body?: unknown,
  ): Promise<{ status: number; data: any }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-test-user': userId,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  return {
    server,
    reqJson,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function seedTestUser(role: 'user' | 'admin', paidCredits = 0): UgcRouteUser {
  const id = `ugc-p1-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'h', ?, ?, ?, ?)`,
  ).run(id, `${id}@example.test`, role === 'admin' ? 'Admin Tester' : 'Paid Tester', role, now, now);

  if (paidCredits > 0) {
    grantCredits({
      userId: id,
      amount: paidCredits,
      source: 'plan',
      reason: 'plan_grant',
      expiresAt: null,
    });
  }
  return {
    id,
    email: `${id}@example.test`,
    display_name: role === 'admin' ? 'Admin Tester' : 'Paid Tester',
    role,
  };
}

function setAppSetting(key: string, value: string): string | undefined {
  const prev = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  db.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
  return prev?.value;
}

function restoreAppSetting(key: string, prevValue: string | undefined) {
  if (prevValue === undefined) {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  } else {
    setAppSetting(key, prevValue);
  }
}

test('UGC recipes cover all 6 launch categories with vehicle QA checklist & admin toggle', async () => {
  initDatabase();
  const recipes = listUgcRecipes();
  assert.equal(recipes.length, 6);
  const categories = new Set(recipes.map((r) => r.category));
  for (const expected of [
    'fashion_shoes',
    'beauty_skincare',
    'food_drinks',
    'phones_electronics',
    'home_kitchen',
    'vehicles_scooters',
  ]) {
    assert.ok(categories.has(expected as any), `Missing category recipe: ${expected}`);
  }
  const vehicles = recipes.find((r) => r.category === 'vehicles_scooters')!;
  assert.ok(
    vehicles.qa_checklist_extra.some((item) => item.toLowerCase().includes('wheel')),
    'Vehicles recipe must inspect wheel count & proportions',
  );

  const admin = seedTestUser('admin', 200);
  const prevEnabled = setAppSetting('ugc_enabled', 'true');
  const srv = await startTestApp({ users: { [admin.id]: admin } });

  try {
    const offRes = await srv.reqJson('PATCH', `/api/admin/ugc/recipes/${vehicles.id}`, admin.id, {
      enabled: false,
    });
    assert.equal(offRes.status, 200);
    assert.equal(offRes.data.recipe.enabled, false);

    const blockedCreate = await srv.reqJson('POST', '/api/ugc/ads', admin.id, {
      category: 'vehicles_scooters',
      language: 'en',
      duration_seconds: 15,
    });
    assert.equal(blockedCreate.status, 400);
    assert.equal(blockedCreate.data.code, 'UGC_RECIPE_DISABLED');

    const onRes = await srv.reqJson('PATCH', `/api/admin/ugc/recipes/${vehicles.id}`, admin.id, {
      enabled: true,
    });
    assert.equal(onRes.status, 200);
    assert.equal(onRes.data.recipe.enabled, true);
  } finally {
    setUgcRecipeEnabled(vehicles.id, true);
    await srv.close();
    restoreAppSetting('ugc_enabled', prevEnabled);
    db.prepare('DELETE FROM users WHERE id = ?').run(admin.id);
  }
});

test('UGC gates: ugc_enabled hides from non-admins, paid-only blocks free users, coming-soon types rejected', async () => {
  initDatabase();
  const freeUser = seedTestUser('user', 0);
  const paidUser = seedTestUser('user', 300);
  const adminUser = seedTestUser('admin', 300);
  const prevEnabled = setAppSetting('ugc_enabled', 'false');

  const srv = await startTestApp({
    users: {
      [freeUser.id]: freeUser,
      [paidUser.id]: paidUser,
      [adminUser.id]: adminUser,
    },
  });

  try {
    // 1. When ugc_enabled=false, regular user is blocked (403) while admin succeeds
    const hiddenPaid = await srv.reqJson('POST', '/api/ugc/ads', paidUser.id, {
      category: 'beauty_skincare',
      language: 'en',
    });
    assert.equal(hiddenPaid.status, 403);
    assert.equal(hiddenPaid.data.code, 'UGC_DISABLED');

    const adminCreate = await srv.reqJson('POST', '/api/ugc/ads', adminUser.id, {
      category: 'beauty_skincare',
      language: 'en',
    });
    assert.equal(adminCreate.status, 201);

    // 2. When ugc_enabled=true, free user gets paid-only 402
    setAppSetting('ugc_enabled', 'true');
    const freeRes = await srv.reqJson('POST', '/api/ugc/ads', freeUser.id, {
      category: 'beauty_skincare',
      language: 'en',
    });
    assert.equal(freeRes.status, 402);
    assert.equal(freeRes.data.reason, 'ugc_paid_only');

    // 3. Coming-soon ad types rejected cleanly
    const comingSoon = await srv.reqJson('POST', '/api/ugc/ads', paidUser.id, {
      category: 'beauty_skincare',
      language: 'en',
      ad_type: 'presenter',
    });
    assert.equal(comingSoon.status, 400);
    assert.equal(comingSoon.data.code, 'UGC_AD_TYPE_COMING_SOON');
  } finally {
    await srv.close();
    restoreAppSetting('ugc_enabled', prevEnabled);
    db.prepare('DELETE FROM users WHERE id IN (?, ?, ?)').run(freeUser.id, paidUser.id, adminUser.id);
  }
});

test('Decision 3: buildFalVideoInput forces generate_audio=false for UGC Lite while preserving true for Video Studio Lite', () => {
  const ugcLiteInput = buildFalVideoInput({
    tier: 'lite',
    kind: 'generate',
    prompt: 'Smooth 360 orbit around AeroVolt scooter',
    durationSeconds: 4,
    orientation: '9:16',
    sourceImageUrl: 'https://example.test/kf.png',
    wantNativeAudio: false,
  });
  assert.equal(ugcLiteInput.generate_audio, false);

  const videoStudioLiteInput = buildFalVideoInput({
    tier: 'lite',
    kind: 'generate',
    prompt: 'Cinematic city street',
    durationSeconds: 4,
    orientation: '9:16',
    sourceImageUrl: 'https://example.test/scene.png',
  });
  assert.equal(videoStudioLiteInput.generate_audio, true);
});

test('UGC full funnel: analyze cap & moderation fail-closed, 2 free concept regens, idempotency, keyframes retry & refund, ad_safe music', async () => {
  initDatabase();
  const paidUser = seedTestUser('user', 1000);
  const prevEnabled = setAppSetting('ugc_enabled', 'true');
  const prevCap = setAppSetting('ugc_analyses_per_user_per_day', '1');
  const prevPlan = setAppSetting('ugc_plan_credits', '30');

  const safeTrack: MusicTrack = {
    id: 'trk-safe-1',
    title: 'Clear Ad Groove',
    mood_tags: ['upbeat'],
    niche_tags: [],
    ad_safe: true,
    ad_moods: ['upbeat', 'premium'],
    bpm: 112,
    duration_s: 30,
    source: 'library',
    user_id: null,
    audio_url: 'https://example.test/safe.mp3',
    license_note: 'Commercial safe',
    active: true,
  };
  const unsafeTrack: MusicTrack = {
    ...safeTrack,
    id: 'trk-unsafe-1',
    title: 'Unsafe Track',
    ad_safe: false,
  };

  const plannerState = {
    moderationMode: 'unavailable' as 'allow' | 'block' | 'unavailable',
    languagesSeen: [] as string[],
  };
  const kfRetrySet = new Set<number>([0]);
  const kfFailSet = new Set<number>([2]);

  const srv = await startTestApp({
    users: { [paidUser.id]: paidUser },
    plannerMockState: plannerState,
    kfRetryOnceShotIndexes: kfRetrySet,
    kfFailShotIndexes: kfFailSet,
    musicTracks: [unsafeTrack, safeTrack],
  });

  try {
    const startBal = getUserCreditBalance(paidUser.id).total;
    assert.equal(startBal, 1000);

    // 1. Create French ad & confirm request_id idempotency
    const create1 = await srv.reqJson('POST', '/api/ugc/ads', paidUser.id, {
      request_id: 'create-req-1',
      category: 'vehicles_scooters',
      language: 'fr',
      duration_seconds: 15,
    });
    assert.equal(create1.status, 201);
    const adId = create1.data.ad.id as string;

    const createDup = await srv.reqJson('POST', '/api/ugc/ads', paidUser.id, {
      request_id: 'create-req-1',
      category: 'vehicles_scooters',
      language: 'fr',
      duration_seconds: 15,
    });
    assert.equal(createDup.status, 200);
    assert.equal(createDup.data.ad.id, adId);

    // 2. Attach photo + logo brand kit
    const upPhoto = await srv.reqJson('POST', `/api/ugc/ads/${adId}/photos`, paidUser.id, {
      slot: 'front',
      upload_id: 'up-front-1',
      rights_confirmed: true,
      primary_color: '#1E293B',
      secondary_color: '#F97316',
    });
    assert.equal(upPhoto.status, 200);
    assert.equal(upPhoto.data.brand_kit.primary_color, '#1E293B');

    // 3. Analyze fail-closed when moderation unavailable (does NOT consume daily cap)
    const analyzeFail = await srv.reqJson('POST', `/api/ugc/ads/${adId}/analyze`, paidUser.id, {
      product_name: 'AeroVolt X2',
      key_claims: ['25km range', 'Folds in 3s', 'Dual disc brake'],
      price_text: '$399',
      contact_text: 'wa.me/15551234',
      rights_confirmed: true,
    });
    assert.equal(analyzeFail.status, 400);
    assert.equal(analyzeFail.data.code, 'UGC_MODERATION_UNAVAILABLE');

    // 4. Moderation allow succeeds and consumes the 1/day cap
    plannerState.moderationMode = 'allow';
    const analyzeOk = await srv.reqJson('POST', `/api/ugc/ads/${adId}/analyze`, paidUser.id, {
      product_name: 'AeroVolt X2',
      key_claims: ['25km range', 'Folds in 3s', 'Dual disc brake'],
      price_text: '$399',
      contact_text: 'wa.me/15551234',
      rights_confirmed: true,
    });
    assert.equal(analyzeOk.status, 200);
    assert.equal(analyzeOk.data.ad.stage, 'product_ready');
    assert.ok(plannerState.languagesSeen.includes('fr'));

    // Second analysis hits daily cap (429)
    const analyzeCap = await srv.reqJson('POST', `/api/ugc/ads/${adId}/analyze`, paidUser.id, {
      product_name: 'AeroVolt X2',
      key_claims: ['25km range'],
      rights_confirmed: true,
    });
    assert.equal(analyzeCap.status, 429);
    assert.equal(analyzeCap.data.code, 'UGC_DAILY_ANALYSIS_CAP');

    // 5. Concepts: initial charge 30 cr -> 2 free regens -> 4th charges 30 cr again; request_id idempotent
    const c1 = await srv.reqJson('POST', `/api/ugc/ads/${adId}/concepts`, paidUser.id, {
      request_id: 'concepts-req-1',
    });
    assert.equal(c1.status, 200);
    assert.equal(c1.data.charged_credits, 30);
    assert.equal(c1.data.free_regens_remaining, 2);
    assert.equal(getUserCreditBalance(paidUser.id).total, 970);

    // Same request_id replays with 0 deduction
    const c1Dup = await srv.reqJson('POST', `/api/ugc/ads/${adId}/concepts`, paidUser.id, {
      request_id: 'concepts-req-1',
    });
    assert.equal(c1Dup.status, 200);
    assert.equal(getUserCreditBalance(paidUser.id).total, 970);

    // Free regen #1
    const c2 = await srv.reqJson('POST', `/api/ugc/ads/${adId}/concepts`, paidUser.id, {
      request_id: 'concepts-req-2',
    });
    assert.equal(c2.data.charged_credits, 0);
    assert.equal(c2.data.free_regens_remaining, 1);
    assert.equal(getUserCreditBalance(paidUser.id).total, 970);

    // Free regen #2
    const c3 = await srv.reqJson('POST', `/api/ugc/ads/${adId}/concepts`, paidUser.id, {
      request_id: 'concepts-req-3',
    });
    assert.equal(c3.data.charged_credits, 0);
    assert.equal(c3.data.free_regens_remaining, 0);
    assert.equal(getUserCreditBalance(paidUser.id).total, 970);

    // 4th call (past 2 free regens) charges 30 cr again
    const c4 = await srv.reqJson('POST', `/api/ugc/ads/${adId}/concepts`, paidUser.id, {
      request_id: 'concepts-req-4',
    });
    assert.equal(c4.data.charged_credits, 30);
    assert.equal(getUserCreditBalance(paidUser.id).total, 940);

    // 6. Generate script & shot list + edit script
    const scriptRes = await srv.reqJson('POST', `/api/ugc/ads/${adId}/script`, paidUser.id, {
      concept_index: 1,
      duration_seconds: 15,
    });
    assert.equal(scriptRes.status, 200);
    assert.equal(scriptRes.data.ad.shots.length, 3);
    assert.ok(scriptRes.data.ad.quote.produce_credits > 0);
    // Security: quote returned to client must never contain wholesale USD fields
    assert.equal(scriptRes.data.ad.quote.estimated_wholesale_usd, undefined);

    const editScriptRes = await srv.reqJson('PATCH', `/api/ugc/ads/${adId}/script`, paidUser.id, {
      ad_copy: { headline: 'AeroVolt X2 Édition Ville' },
      shots: [{ shot_index: 0, on_screen_text: 'Nouveau X2!' }],
    });
    assert.equal(editScriptRes.status, 200);
    assert.equal(editScriptRes.data.ad.ad_copy.headline, 'AeroVolt X2 Édition Ville');

    // 7. Generate keyframes: shot 0 auto-retries once inside buffer ($0 extra); shot 2 fails all retries -> 1 shot refunded
    const expectedBatch = computeKeyframeBatchReserveCredits(3);
    const balBeforeKf = getUserCreditBalance(paidUser.id).total;
    const kfRes = await srv.reqJson('POST', `/api/ugc/ads/${adId}/keyframes`, paidUser.id, {
      request_id: 'kf-batch-1',
    });
    assert.equal(kfRes.status, 200);
    assert.equal(kfRes.data.refunded_credits, expectedBatch.perShotCredits);
    assert.deepEqual(kfRes.data.failed_shots, [2]);
    assert.equal(
      getUserCreditBalance(paidUser.id).total,
      balBeforeKf - (expectedBatch.totalCredits - expectedBatch.perShotCredits),
    );
    // Shot 1 requires AI-inferred angle marker
    assert.equal(kfRes.data.ad.shots[1].angle_source, 'ai_inferred');

    // Replace failed shot 2 with custom uploaded photo -> 0 AI credits charged!
    const balBeforeReplace = getUserCreditBalance(paidUser.id).total;
    const replaceRes = await srv.reqJson(
      'POST',
      `/api/ugc/ads/${adId}/keyframes/2/regenerate`,
      paidUser.id,
      { replacement_upload_id: 'up-custom-shot2' },
    );
    assert.equal(replaceRes.status, 200);
    assert.equal(replaceRes.data.charged_credits, 0);
    assert.equal(getUserCreditBalance(paidUser.id).total, balBeforeReplace);
    assert.equal(replaceRes.data.ad.shots[2].angle_source, 'uploaded');

    // 8. Music suggestions strictly ad_safe=true & approve blocks unsafe track
    const musicRes = await srv.reqJson('GET', '/api/ugc/music/suggestions?mood=upbeat', paidUser.id);
    assert.equal(musicRes.status, 200);
    assert.equal(musicRes.data.tracks.length, 1);
    assert.equal(musicRes.data.tracks[0].id, 'trk-safe-1');

    const badApprove = await srv.reqJson('POST', `/api/ugc/ads/${adId}/approve`, paidUser.id, {
      music_track_id: 'trk-unsafe-1',
      tier: 'standard',
    });
    assert.equal(badApprove.status, 400);

    const okApprove = await srv.reqJson('POST', `/api/ugc/ads/${adId}/approve`, paidUser.id, {
      music_track_id: 'trk-safe-1',
      tier: 'standard',
      sfx_enabled: false,
    });
    assert.equal(okApprove.status, 200);
    assert.equal(okApprove.data.ad.stage, 'keyframes_ready');

    // 9. Sheet edit invalidates keyframes cleanly
    const sheetEdit = await srv.reqJson('PATCH', `/api/ugc/ads/${adId}/sheet`, paidUser.id, {
      product_sheet: { name_guess: 'AeroVolt City Scooter X2 Pro' },
    });
    assert.equal(sheetEdit.status, 200);
    assert.equal(sheetEdit.data.ad.stage, 'product_ready');
    assert.deepEqual(sheetEdit.data.ad.shots, []);
  } finally {
    await srv.close();
    restoreAppSetting('ugc_enabled', prevEnabled);
    restoreAppSetting('ugc_analyses_per_user_per_day', prevCap);
    restoreAppSetting('ugc_plan_credits', prevPlan);
    db.prepare('DELETE FROM users WHERE id = ?').run(paidUser.id);
  }
});

test('UGC produce pipeline: Decision 2 fallbacks (100% provider err + 50% QA fail), resume fal_job_handle, real 9:16/4:5/1:1 render', async () => {
  initDatabase();
  const paidUser = seedTestUser('user', 1000);
  const adminUser = seedTestUser('admin', 200);
  const prevFallbackPct = setAppSetting('ugc_fallback_refund_pct', '50');
  const prevRetries = setAppSetting('ugc_max_auto_retries', '1');

  const syntheticClipBuf = await generateSyntheticMp4Buffer(360, 640, 2);
  const syntheticWavBuf = await generateSyntheticWavBuffer(4);
  const pngBuf = await generateSyntheticPngBuffer(360, 640);
  const renderedFiles = new Map<string, Buffer>();
  const tmpOutDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ugc-p1-render-'));

  const projId = `ugc-proj-p1-${crypto.randomUUID()}`;
  const jobId = `ugc-job-p1-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  try {
    db.prepare(
      `INSERT INTO projects (
        id, user_id, project_kind, title, niche_id, sub_niche_id, recipe_version,
        reel_language, topic, style_id, voice_id, video_tier, credits_quoted, status, created_at, updated_at
      ) VALUES (?, ?, 'ugc', 'AeroVolt Showcase', 'vehicles_scooters', 'showcase_vehicles_scooters_v1', 1, 'en', 'AeroVolt', 'ugc_showcase', 'en_warm_f', 'standard', 240, 'generating', ?, ?)`,
    ).run(projId, paidUser.id, now, now);

    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, last_heartbeat_at, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'queued', 'pipeline.step_queued', 0, ?, ?, ?)`,
    ).run(jobId, projId, now, now, now);

    const resv = reserveCredits(paidUser.id, 240, projId, jobId);
    assert.equal(resv.ok, true);
    assert.equal(getUserCreditBalance(paidUser.id).total, 760);

    const shots: UgcShotPlanItem[] = [
      {
        shot_index: 0,
        role: 'hook_reveal',
        duration_seconds: 3,
        camera_move: 'push_in',
        lighting: 'clean_studio',
        visual_prompt: 'Shot 0 provider error test',
        narration_line: 'Shot one.',
        on_screen_text: 'AeroVolt',
        sfx_prompt: '',
        angle_source: 'uploaded',
        keyframe_ref: 'storage://generated-media/kf0.png',
        status: 'pending',
        credits_charged: 60,
        credits_refunded: 0,
      },
      {
        shot_index: 1,
        role: 'orbit_360',
        duration_seconds: 3,
        camera_move: 'orbit_left',
        lighting: 'clean_studio',
        visual_prompt: 'Shot 1 qa fail fallback test',
        narration_line: 'Shot two.',
        on_screen_text: '',
        sfx_prompt: '',
        angle_source: 'ai_inferred',
        keyframe_ref: 'storage://generated-media/kf1.png',
        status: 'pending',
        credits_charged: 60,
        credits_refunded: 0,
      },
      {
        shot_index: 2,
        role: 'cta_packshot',
        duration_seconds: 3,
        camera_move: 'pull_back_reveal',
        lighting: 'clean_studio',
        visual_prompt: 'Shot 2 crash resume test',
        narration_line: 'Shot three.',
        on_screen_text: 'Order Now',
        sfx_prompt: '',
        angle_source: 'uploaded',
        keyframe_ref: 'storage://generated-media/kf2.png',
        status: 'pending',
        credits_charged: 60,
        credits_refunded: 0,
      },
    ];

    const ad = createUgcAd({
      user_id: paidUser.id,
      project_id: projId,
      category: 'vehicles_scooters',
      language: 'en',
      recipe_id: 'showcase_vehicles_scooters_v1',
      recipe_version: 1,
      duration_seconds: 15,
      tier: 'standard',
      product_sheet: TEST_SHEET,
      brief: { product_name: 'AeroVolt X2', cta_text: 'Shop Now', price_text: '$399' },
      script: {
        title: 'AeroVolt Showcase',
        full_voiceover: 'Glide past morning traffic with AeroVolt X2.',
        duration_seconds: 15,
      },
      shots,
      stage: 'producing',
      status: 'producing',
    });
    updateUgcAd(ad.id, paidUser.id, { produce_job_id: jobId });

    upsertUgcAsset({
      ugc_id: ad.id,
      user_id: paidUser.id,
      kind: 'product_photo',
      slot: 'front',
      storage_ref: 'storage://user-uploads/front.png',
      angle_source: 'uploaded',
    });
    // Seed existing fal_job_handle on Shot 2 to verify crash/restart resume skips submitJob!
    upsertUgcAsset({
      ugc_id: ad.id,
      user_id: paidUser.id,
      kind: 'clip',
      shot_index: 2,
      storage_ref: 'storage://generated-media/kf2.png',
      fal_job_handle: 'fal_resume_handle_shot2',
    });

    const submittedPrompts: string[] = [];
    const polledHandles: string[] = [];

    await runGenerateUgcJob(projId, jobId, {
      downloadBufferFn: async (ref: string) => {
        if (ref.includes('kf') || ref.includes('front')) return pngBuf;
        return renderedFiles.get(ref) ?? syntheticClipBuf;
      },
      resolveUrlFn: async (ref: string) => `https://example.test/${encodeURIComponent(ref)}`,
      saveVideoFileFn: async (storagePath: string, filePath: string) => {
        const buf = await fsp.readFile(filePath);
        const ref = `storage://generated-media/${storagePath}`;
        renderedFiles.set(ref, buf);
        await fsp.writeFile(path.join(tmpOutDir, path.basename(storagePath)), buf);
        return ref;
      },
      ttsFn: async () => ({
        wavBuffer: syntheticWavBuf,
        durationMs: 4000,
        characters: 44,
      }),
      videoProviderOps: {
        submitJob: async ({ input }) => {
          const p = String(input.prompt || '');
          submittedPrompts.push(p);
          if (p.includes('Shot 0 provider error')) {
            throw new Error('FAL_PROVIDER_ERROR');
          }
          return { jobHandle: `handle_${submittedPrompts.length}`, externalRequestId: 'ext_1' };
        },
        pollJob: async (jobHandle) => {
          polledHandles.push(jobHandle);
          return {
            jobHandle,
            status: 'completed',
            videoUrl: 'https://fal.media/files/mock-clip.mp4',
            durationSec: 3,
          };
        },
        downloadVideoBuffer: async () => syntheticClipBuf,
        probeVideoFile: async () => ({
          hasVideo: true,
          hasAudio: true,
          videoCodec: 'h264',
          audioCodec: 'aac',
          durationSec: 3,
          width: 360,
          height: 640,
        }),
        saveClipFile: async (storagePath: string) => `storage://generated-media/${storagePath}`,
      },
      qaFn: async ({ candidate }) => {
        assert.equal(candidate.kind, 'video');
        // Fail QA whenever shot 1 (no resume handle) is being checked
        if (!polledHandles.includes('fal_resume_handle_shot2')) {
          return {
            status: 'evaluated',
            score: 35,
            pass: false,
            qaUnavailable: false,
            issues: ['Wheel missing'],
            fixHint: 'Preserve 2 wheels',
            framesChecked: 3,
          };
        }
        return {
          status: 'evaluated',
          score: 94,
          pass: true,
          qaUnavailable: false,
          issues: [],
          fixHint: '',
          framesChecked: 3,
        };
      },
    });

    // Crash/restart resume check: Shot 2 MUST use existing handle and NOT submitJob
    assert.ok(polledHandles.includes('fal_resume_handle_shot2'));
    assert.ok(!submittedPrompts.some((p) => p.includes('Shot 2 crash resume test')));

    // Verify refunds & fallback notices: Shot 0 -> 100% (60 cr), Shot 1 -> 50% (30 cr), 760 + 90 = 850 cr
    assert.equal(getUserCreditBalance(paidUser.id).total, 850);

    let finalOutputs: {
      master_9_16_ref?: string;
      feed_4_5_ref?: string;
      square_1_1_ref?: string;
    } | null = null;
    const srv = await startTestApp({
      users: { [paidUser.id]: paidUser, [adminUser.id]: adminUser },
    });
    try {
      // Verify opening via project_id (as Home/Library do) returns hydrated UGC ad
      const viaProj = await srv.reqJson('GET', `/api/ugc/ads/${projId}`, paidUser.id);
      assert.equal(viaProj.status, 200);
      assert.equal(viaProj.data.ad.stage, 'done');
      assert.equal(viaProj.data.ad.fallback_notices.length, 2);
      assert.equal(viaProj.data.ad.fallback_notices[0].refund_pct, 100);
      assert.equal(viaProj.data.ad.fallback_notices[1].refund_pct, 50);
      finalOutputs = viaProj.data.ad.outputs;

      // Verify Admin UGC overview telemetry
      const ov = await srv.reqJson('GET', '/api/admin/ugc/overview', adminUser.id);
      assert.equal(ov.status, 200);
      const vehStat = ov.data.recipes.find((r: any) => r.category === 'vehicles_scooters');
      assert.ok(vehStat.completed_ads >= 1);
      assert.ok(vehStat.fallback_count >= 2);
      assert.ok(ov.data.recentAds.some((r: any) => r.id === ad.id));
    } finally {
      await srv.close();
    }

    // Probe real rendered 9:16, 4:5, and 1:1 MP4s produced by assembleUgcAdOutputs
    const rendered916 = finalOutputs?.master_9_16_ref ? renderedFiles.get(finalOutputs.master_9_16_ref) : undefined;
    const rendered45 = finalOutputs?.feed_4_5_ref ? renderedFiles.get(finalOutputs.feed_4_5_ref) : undefined;
    const rendered11 = finalOutputs?.square_1_1_ref ? renderedFiles.get(finalOutputs.square_1_1_ref) : undefined;
    assert.ok(rendered916 && rendered916.length > 4096);
    assert.ok(rendered45 && rendered45.length > 4096);
    assert.ok(rendered11 && rendered11.length > 4096);

    const filesToProbe = [
      { key: '9:16', w: 1080, h: 1920, buf: rendered916! },
      { key: '4:5', w: 1080, h: 1350, buf: rendered45! },
      { key: '1:1', w: 1080, h: 1080, buf: rendered11! },
    ];
    for (const item of filesToProbe) {
      const pFile = path.join(tmpOutDir, `probe_${item.key.replace(':', '_')}.mp4`);
      await fsp.writeFile(pFile, item.buf);
      const probe = await execFileAsync('ffprobe', [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height',
        '-of',
        'json',
        pFile,
      ]);
      const parsed = JSON.parse(probe.stdout);
      const vStream = parsed.streams.find((s: any) => s.codec_type === 'video');
      const aStream = parsed.streams.find((s: any) => s.codec_type === 'audio');
      assert.equal(vStream.width, item.w);
      assert.equal(vStream.height, item.h);
      assert.ok(aStream, `Missing audio stream in ${item.key}`);
    }
  } finally {
    await fsp.rm(tmpOutDir, { recursive: true, force: true }).catch(() => undefined);
    restoreAppSetting('ugc_fallback_refund_pct', prevFallbackPct);
    restoreAppSetting('ugc_max_auto_retries', prevRetries);
    db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(paidUser.id, adminUser.id);
  }
});
