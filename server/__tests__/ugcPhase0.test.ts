import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ThinkingLevel, type GoogleGenAI } from '@google/genai';
import type { MusicTrack, UgcAdBrief, UgcOverlaySpec, UgcProductSheet } from '../../src/shared/types.ts';
import { db, initDatabase } from '../db.ts';
import { generateWithModelFallback } from '../gemini.ts';
import { probeImageDimensionsWithFfprobe } from '../mediaValidate.ts';
import { hydrateProjectSummary } from '../store/sqliteStore.ts';
import { pickAdMusic } from '../ugc/music.ts';
import { moderateUgcProduct } from '../ugc/moderation.ts';
import {
  buildUgcReframeCropFilter,
  computeUgcOverlayLayout,
  getUgcSafeZone,
  reframeMaster916ToAspect,
  renderUgcOverlaysToMp4,
  UGC_OUTPUT_SIZES,
} from '../ugc/overlays.ts';
import {
  extractProductSheetFromPhotos,
  inspectUploadedImageForUgc,
  updateProductSheet,
} from '../ugc/productSheet.ts';
import {
  compareToProduct,
  extractClipFramesForQa,
  shouldAutoRetryQa,
} from '../ugc/qa.ts';
import {
  createUgcAd,
  getUgcAdById,
  getUgcBrandKit,
  listUgcAdsForUser,
  listUgcAssets,
  updateUgcAd,
  upsertUgcAsset,
  upsertUgcBrandKit,
} from '../ugc/store.ts';

const execFileAsync = promisify(execFile);

const SAMPLE_PRODUCT_SHEET: UgcProductSheet = {
  suggested_category: 'Skincare & Beauty',
  name_guess: 'Crème Hydratante Éclat',
  dominant_colors: ['ivory', 'amber gold'],
  materials: ['frosted glass', 'brushed aluminum cap'],
  shape_description: 'Cylindrical 50ml dropper bottle with gold collar',
  visible_text_and_logos: ['LUMIA PARIS', 'Éclat Sérum 50ml'],
  key_parts_and_features: ['glass pipette dropper', 'matte label'],
  scale_hints: 'Fits comfortably in one adult hand',
  visible_sides: ['front', 'left_three_quarter'],
  unseen_sides: ['back', 'bottom'],
  photo_quality_issues: [],
  restricted_product_flags: [],
};

const SAMPLE_BRIEF: UgcAdBrief = {
  product_name: 'Crème Hydratante Éclat',
  brand_name: 'Lumia Paris',
  offer_text: '-20% OFFERT AUJOURD’HUI',
  cta_text: 'Commandez maintenant',
  contact_text: 'WhatsApp +237 6 99 00 11 22',
  target_audience: 'Women 22-40 looking for daily hydration',
  notes: 'Morning glow routine',
  key_claims: ['Lightweight hydration', '24h soft skin feel'],
};

async function createSamplePngBuffer(width: number, height: number): Promise<Buffer> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-test-png-'));
  const outPath = path.join(tmpDir, 'sample.png');
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', `color=c=orange:s=${width}x${height}:d=1`, '-frames:v', '1', outPath],
      { timeout: 15_000 },
    );
    return await fsp.readFile(outPath);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test('Gemini text config wiring: tier models, thinking levels, pro fallback, and untouched reel path', async () => {
  const recordedCalls: Array<{ model: string; thinkingLevel: unknown }> = [];

  const mockAiSuccess = {
    models: {
      generateContent: async (req: any) => {
        recordedCalls.push({
          model: req.model,
          thinkingLevel: req.config?.thinkingConfig?.thinkingLevel,
        });
        return { text: '{"ok":true}' };
      },
    },
  } as unknown as Pick<GoogleGenAI, 'models'>;

  // Free tier -> gemini-4-hydrogen + LOW
  await generateWithModelFallback('test prompt', {
    aiClient: mockAiSuccess,
    textConfig: { accountTier: 'free', task: 'ugc_script' },
  });
  assert.deepEqual(recordedCalls[0], {
    model: 'gemini-4-hydrogen',
    thinkingLevel: ThinkingLevel.LOW,
  });

  // Paid tier -> settings thinking level
  await generateWithModelFallback('test prompt', {
    aiClient: mockAiSuccess,
    textConfig: {
      accountTier: 'paid',
      task: 'ugc_analysis',
      settings: { thinking_level_paid: 'medium' },
    },
  });
  assert.deepEqual(recordedCalls[1], {
    model: 'gemini-4-hydrogen',
    thinkingLevel: ThinkingLevel.MEDIUM,
  });

  // Pro tier script task -> script_model_pro + HIGH
  await generateWithModelFallback('test prompt', {
    aiClient: mockAiSuccess,
    textConfig: {
      accountTier: 'pro',
      task: 'story_script',
      settings: { thinking_level_pro: 'high', script_model_pro: 'gemini-4-carbon' },
    },
  });
  assert.deepEqual(recordedCalls[2], {
    model: 'gemini-4-carbon',
    thinkingLevel: ThinkingLevel.HIGH,
  });

  // Pro failure cascades Pro -> Hydrogen -> Flash-Lite cleanly
  const fallbackAttempts: string[] = [];
  const mockAiFallback = {
    models: {
      generateContent: async (req: any) => {
        fallbackAttempts.push(req.model);
        if (req.model === 'gemini-4-carbon' || req.model === 'gemini-4-hydrogen') {
          throw new Error('404 MODEL_NOT_FOUND');
        }
        return { text: 'recovered' };
      },
    },
  } as unknown as Pick<GoogleGenAI, 'models'>;
  const fallbackRes = await generateWithModelFallback('test fallback', {
    aiClient: mockAiFallback,
    maxRetries: 0,
    textConfig: {
      accountTier: 'pro',
      task: 'ugc_script',
      settings: { thinking_level_pro: 'high', script_model_pro: 'gemini-4-carbon' },
    },
  });
  assert.deepEqual(fallbackAttempts, [
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
  ]);
  assert.equal(fallbackRes.model, 'gemini-3.1-flash-lite');

  // Existing reel path without textConfig preserves Hydrogen + LOW
  const existingCalls: Array<{ model: string; thinkingLevel: unknown }> = [];
  await generateWithModelFallback('legacy reel call', {
    aiClient: {
      models: {
        generateContent: async (req: any) => {
          existingCalls.push({
            model: req.model,
            thinkingLevel: req.config?.thinkingConfig?.thinkingLevel,
          });
          return { text: 'ok' };
        },
      },
    } as unknown as Pick<GoogleGenAI, 'models'>,
  });
  assert.deepEqual(existingCalls[0], {
    model: 'gemini-4-hydrogen',
    thinkingLevel: ThinkingLevel.LOW,
  });
});

test('UGC product upload gate: min pixel size via ffprobe, consent, adult wearing product allowed, minor/public figure blocked', async () => {
  const smallPng = await createSamplePngBuffer(320, 480);
  const largePng = await createSamplePngBuffer(720, 960);

  const probedSmall = await probeImageDimensionsWithFfprobe(smallPng, 'image/png');
  assert.deepEqual(probedSmall, { width: 320, height: 480 });

  // Rejects below ugc_min_photo_px (600)
  const tooSmallRes = await inspectUploadedImageForUgc({
    imageBuffer: smallPng,
    mimeType: 'image/png',
    rightsConfirmed: true,
    minShortSidePx: 600,
    evaluator: async () => ({
      is_unsafe: false,
      depicts_minor: false,
      is_real_public_figure: false,
      is_real_person_photo: false,
    }),
  });
  assert.equal(tooSmallRes.allowed, false);
  assert.equal(tooSmallRes.code, 'UGC_PHOTO_TOO_SMALL');

  // Rejects missing rights confirmation
  const noRights = await inspectUploadedImageForUgc({
    imageBuffer: largePng,
    mimeType: 'image/png',
    rightsConfirmed: false,
    minShortSidePx: 600,
  });
  assert.equal(noRights.allowed, false);
  assert.equal(noRights.code, 'VIDEO_IMAGE_CONSENT_REQUIRED');

  // Blocks minors even with rights confirmation
  const minorBlocked = await inspectUploadedImageForUgc({
    imageBuffer: largePng,
    mimeType: 'image/png',
    rightsConfirmed: true,
    minShortSidePx: 600,
    evaluator: async () => ({
      is_unsafe: false,
      depicts_minor: true,
      is_real_public_figure: false,
      is_real_person_photo: true,
      reason: 'Minor detected',
    }),
  });
  assert.equal(minorBlocked.allowed, false);
  assert.equal(minorBlocked.code, 'VIDEO_IMAGE_MINOR_BLOCKED');

  // Blocks public figures
  const celebBlocked = await inspectUploadedImageForUgc({
    imageBuffer: largePng,
    mimeType: 'image/png',
    rightsConfirmed: true,
    minShortSidePx: 600,
    evaluator: async () => ({
      is_unsafe: false,
      depicts_minor: false,
      is_real_public_figure: true,
      is_real_person_photo: true,
    }),
  });
  assert.equal(celebBlocked.allowed, false);
  assert.equal(celebBlocked.code, 'VIDEO_IMAGE_PUBLIC_FIGURE_BLOCKED');

  // Allows adult model wearing/holding product when rightsConfirmed === true
  const adultModelAllowed = await inspectUploadedImageForUgc({
    imageBuffer: largePng,
    mimeType: 'image/png',
    rightsConfirmed: true,
    minShortSidePx: 600,
    evaluator: async () => ({
      is_unsafe: false,
      depicts_minor: false,
      is_real_public_figure: false,
      is_real_person_photo: true,
      reason: 'Adult wearing the jacket',
    }),
  });
  assert.equal(adultModelAllowed.allowed, true);
  assert.equal(adultModelAllowed.isRealPersonPhoto, true);
  assert.deepEqual({ w: adultModelAllowed.width, h: adultModelAllowed.height }, { w: 720, h: 960 });
});

test('UGC product sheet extraction validates schema, retries malformed JSON, and supports user edits', async () => {
  let callCount = 0;
  const mockAi = {
    models: {
      generateContent: async () => {
        callCount += 1;
        if (callCount === 1) {
          // Missing required keys -> triggers automatic schema retry
          return { text: '{"name_guess":"Incomplete"}' };
        }
        return {
          text: JSON.stringify({
            ...SAMPLE_PRODUCT_SHEET,
            photo_quality_issues: [
              {
                photo_index: 0,
                issue: 'lighting',
                severity: 'warning',
                suggestion: 'Use soft indirect daylight to reduce bottle glare.',
              },
            ],
          }),
        };
      },
    },
  } as unknown as Pick<GoogleGenAI, 'models'>;

  const { productSheet } = await extractProductSheetFromPhotos({
    photos: [{ buffer: Buffer.from('fake-img-bytes'), mimeType: 'image/png' }],
    language: 'French',
    aiClient: mockAi,
  });

  assert.equal(callCount, 2);
  assert.equal(productSheet.name_guess, 'Crème Hydratante Éclat');
  assert.equal(productSheet.photo_quality_issues[0].issue, 'lighting');

  const edited = updateProductSheet(productSheet, {
    name_guess: 'Lumia Sérum Éclat',
    visible_text_and_logos: ['LUMIA PARIS'],
  });
  assert.equal(edited.name_guess, 'Lumia Sérum Éclat');
});

test('UGC Vision QA checks threshold, handles qa_unavailable gracefully, supports mock mode, and extracts 3 clip frames', async () => {
  const pngBuf = await createSamplePngBuffer(160, 280);

  // Mock mode
  const mockQa = await compareToProduct({
    referenceImages: [{ buffer: pngBuf, mimeType: 'image/png' }],
    candidate: { kind: 'image', buffer: pngBuf, mimeType: 'image/png' },
    productSheet: SAMPLE_PRODUCT_SHEET,
    mockMode: true,
    passScore: 75,
  });
  assert.equal(mockQa.status, 'evaluated');
  assert.equal(mockQa.pass, true);
  assert.equal(mockQa.qaUnavailable, false);

  // Score below passScore triggers auto-retry eligibility
  const failingQa = await compareToProduct({
    referenceImages: [{ buffer: pngBuf, mimeType: 'image/png' }],
    candidate: { kind: 'image', buffer: pngBuf, mimeType: 'image/png' },
    productSheet: SAMPLE_PRODUCT_SHEET,
    passScore: 75,
    aiClient: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            score: 62,
            issues: ['Label text slightly distorted'],
            fix_hint: 'Preserve exact LUMIA PARIS label lettering on bottle center',
          }),
        }),
      },
    } as unknown as Pick<GoogleGenAI, 'models'>,
  });
  assert.equal(failingQa.status, 'evaluated');
  assert.equal(failingQa.score, 62);
  assert.equal(failingQa.pass, false);
  assert.equal(shouldAutoRetryQa({ qaResult: failingQa, attemptsUsed: 0, maxAutoRetries: 2 }), true);
  assert.equal(shouldAutoRetryQa({ qaResult: failingQa, attemptsUsed: 2, maxAutoRetries: 2 }), false);

  // Gemini error -> qa_unavailable without blocking user
  const unavailableQa = await compareToProduct({
    referenceImages: [{ buffer: pngBuf, mimeType: 'image/png' }],
    candidate: { kind: 'image', buffer: pngBuf, mimeType: 'image/png' },
    productSheet: SAMPLE_PRODUCT_SHEET,
    aiClient: {
      models: {
        generateContent: async () => {
          throw new Error('503 SERVICE_UNAVAILABLE');
        },
      },
    } as unknown as Pick<GoogleGenAI, 'models'>,
  });
  assert.equal(unavailableQa.status, 'qa_unavailable');
  assert.equal(unavailableQa.qaUnavailable, true);
  assert.equal(unavailableQa.pass, true);
  assert.equal(shouldAutoRetryQa({ qaResult: unavailableQa, attemptsUsed: 0, maxAutoRetries: 2 }), false);

  // Real ffmpeg 3-frame extraction on a 1.2s MP4 clip
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-test-clip-'));
  try {
    const clipPath = path.join(tmpDir, 'sample.mp4');
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=180x320:d=1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipPath],
      { timeout: 20_000 },
    );
    const clipBuf = await fsp.readFile(clipPath);
    const frames = await extractClipFramesForQa({ videoBuffer: clipBuf });
    assert.equal(frames.length, 3);
    assert.ok(frames.every((f) => f.length > 100));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('UGC overlay engine: safe zones, long product name fit, French accents render via ffmpeg, and 9:16 reframing to 4:5 & 1:1', async () => {
  assert.deepEqual(UGC_OUTPUT_SIZES['9:16'], { width: 1080, height: 1920 });
  assert.deepEqual(UGC_OUTPUT_SIZES['16:9'], { width: 1920, height: 1080 });
  assert.deepEqual(UGC_OUTPUT_SIZES['4:5'], { width: 1080, height: 1350 });
  assert.deepEqual(UGC_OUTPUT_SIZES['1:1'], { width: 1080, height: 1080 });

  const safe916 = getUgcSafeZone('9:16');
  assert.ok(safe916.topPx >= 240);
  assert.ok(safe916.bottomPx >= 360);

  const spec: UgcOverlaySpec = {
    aspectRatio: '9:16',
    brandColors: { primary: '#1E1B4B', secondary: '#F59E0B', text: '#FFFFFF' },
    animation: 'fade',
    productName: {
      text: 'Crème Hydratante Éclat Intensif — Édition Spéciale Visage & Corps 250ml',
      startSec: 0,
      endSec: 1.0,
    },
    priceOrOffer: { text: '-20% Offre Spéciale · 12 500 FCFA', startSec: 0, endSec: 1.0 },
    callouts: [{ text: 'Texture légère • Zéro résidu', startSec: 0.2, endSec: 0.9, position: 'middle' }],
    cta: { text: 'Commandez maintenant', startSec: 0.1, endSec: 1.0 },
    contact: { text: 'WhatsApp +237 6 99 00 11 22', startSec: 0.1, endSec: 1.0 },
    endCard: {
      enabled: true,
      durationSec: 0.5,
      headline: 'Lumia Paris',
      subheadline: 'Livraison express à Douala & Yaoundé',
      ctaText: 'Écrivez-nous sur WhatsApp',
    },
  };

  const layout = computeUgcOverlayLayout(spec, 1.5);
  for (const el of layout.elements) {
    assert.ok(el.boxX >= layout.safeZone.safeLeft, `${el.role} boxX inside safeLeft`);
    assert.ok(
      el.boxX + el.boxWidth <= layout.safeZone.safeRight,
      `${el.role} boxRight (${el.boxX + el.boxWidth}) <= safeRight (${layout.safeZone.safeRight})`,
    );
    assert.ok(el.boxY >= layout.safeZone.safeTop, `${el.role} boxY inside safeTop`);
    assert.ok(
      el.boxY + el.boxHeight <= layout.safeZone.safeBottom,
      `${el.role} boxBottom inside safeBottom`,
    );
  }
  assert.ok(layout.endCardWindow !== null);

  assert.ok(buildUgcReframeCropFilter('4:5').includes('scale=1080:1350'));
  assert.ok(buildUgcReframeCropFilter('1:1').includes('scale=1080:1080'));

  // Smoke render overlays onto a compact 540x960 MP4 + reframe to 4:5 (540x675) and 1:1 (540x540)
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-test-overlay-'));
  try {
    const masterIn = path.join(tmpDir, 'master.mp4');
    const overlaidOut = path.join(tmpDir, 'overlaid.mp4');
    const out45 = path.join(tmpDir, 'crop_4_5.mp4');
    const out11 = path.join(tmpDir, 'crop_1_1.mp4');

    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=gray:s=540x960:d=1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', masterIn],
      { timeout: 25_000 },
    );

    await renderUgcOverlaysToMp4({
      inputPath: masterIn,
      outputPath: overlaidOut,
      spec,
      durationSec: 1.5,
    });
    assert.ok(fs.existsSync(overlaidOut) && fs.statSync(overlaidOut).size > 1000);

    await reframeMaster916ToAspect({
      inputPath: overlaidOut,
      outputPath: out45,
      targetAspectRatio: '4:5',
      targetDimensions: { width: 560, height: 700 },
    });
    await reframeMaster916ToAspect({
      inputPath: overlaidOut,
      outputPath: out11,
      targetAspectRatio: '1:1',
      targetDimensions: { width: 540, height: 540 },
    });

    const probe45 = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      out45,
    ]);
    const dims45 = JSON.parse(probe45.stdout).streams[0];
    assert.deepEqual({ width: dims45.width, height: dims45.height }, { width: 560, height: 700 });

    const probe11 = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      out11,
    ]);
    const dims11 = JSON.parse(probe11.stdout).streams[0];
    assert.deepEqual({ width: dims11.width, height: dims11.height }, { width: 540, height: 540 });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('UGC music selection enforces ad_safe=true and returns clean notice when none available', async () => {
  const tracks: MusicTrack[] = [
    {
      id: 'trk_unsafe',
      title: 'Mood Track',
      mood_tags: ['upbeat'],
      niche_tags: [],
      ad_safe: false,
      ad_moods: ['upbeat'],
      bpm: 120,
      duration_s: 30,
      source: 'library',
      user_id: null,
      audio_url: 'https://example.test/1.mp3',
      license_note: 'Standard reel track',
      active: true,
    },
    {
      id: 'trk_user',
      title: 'User Upload',
      mood_tags: ['upbeat'],
      niche_tags: [],
      ad_safe: true,
      ad_moods: ['upbeat'],
      bpm: 120,
      duration_s: 30,
      source: 'user',
      user_id: 'u1',
      audio_url: 'https://example.test/2.mp3',
      license_note: 'User upload',
      active: true,
    },
    {
      id: 'trk_ad_safe_premium',
      title: 'Luxury Gloss',
      mood_tags: ['calm'],
      niche_tags: [],
      ad_safe: true,
      ad_moods: ['premium', 'warm'],
      bpm: 105,
      duration_s: 45,
      source: 'library',
      user_id: null,
      audio_url: 'https://example.test/3.mp3',
      license_note: 'Cleared for commercial social ads',
      active: true,
    },
  ];

  const picked = await pickAdMusic({
    mood: 'premium',
    durationS: 30,
    bpmRange: [95, 115],
    tracks,
  });
  assert.equal(picked.track?.id, 'trk_ad_safe_premium');
  assert.equal(picked.notice, null);

  const emptyPick = await pickAdMusic({
    mood: 'upbeat',
    tracks: tracks.map((t) => ({ ...t, ad_safe: false })),
  });
  assert.equal(emptyPick.track, null);
  assert.ok(emptyPick.notice && emptyPick.notice.length > 10);
});

test('UGC product moderation fails closed, hard-blocks blocked categories, and emits editable warnings', async () => {
  // Missing inputs fail closed
  const missingRes = await moderateUgcProduct(null, SAMPLE_BRIEF);
  assert.equal(missingRes.allowed, false);
  assert.ok(missingRes.failClosedReason);

  // Blocked category (tobacco / vape)
  const blockedRes = await moderateUgcProduct(
    { ...SAMPLE_PRODUCT_SHEET, name_guess: 'Aura Vape Pod', suggested_category: 'Tobacco & Vapes' },
    { product_name: 'Aura Vape Pod' },
    {
      moderatorFn: async () => ({
        decision: 'allow',
        reasonKey: '',
        usage: { promptTokens: 1, candidatesTokens: 1, totalTokens: 2, model: 'test', isEstimate: true },
      }),
    },
  );
  assert.equal(blockedRes.allowed, false);
  assert.ok(blockedRes.blockedCategories.includes('tobacco'));

  // Fails closed if underlying moderator throws
  const unavailableMod = await moderateUgcProduct(SAMPLE_PRODUCT_SHEET, SAMPLE_BRIEF, {
    moderatorFn: async () => {
      throw new Error('GEMINI_DOWN');
    },
  });
  assert.equal(unavailableMod.allowed, false);
  assert.equal(unavailableMod.failClosedReason, 'GEMINI_DOWN');

  // Editable warnings for soft medical claim + income claim + unrelated third-party brand logo
  const warnedRes = await moderateUgcProduct(
    {
      ...SAMPLE_PRODUCT_SHEET,
      visible_text_and_logos: ['LUMIA PARIS', 'Nike'],
    },
    {
      ...SAMPLE_BRIEF,
      offer_text: 'Clinically proven to heal skin & earn $500/day reselling',
    },
    {
      moderatorFn: async () => ({
        decision: 'allow',
        reasonKey: '',
        usage: { promptTokens: 1, candidatesTokens: 1, totalTokens: 2, model: 'test', isEstimate: true },
      }),
    },
  );
  assert.equal(warnedRes.allowed, true);
  assert.equal(warnedRes.requiresUserEdit, true);
  const codes = warnedRes.warnings.map((w) => w.code);
  assert.ok(codes.includes('medical_claim'));
  assert.ok(codes.includes('income_claim'));
  assert.ok(codes.includes('other_brand_logo'));
});

test('SQLite UGC data model CRUD enforces ownership and project_kind="ugc" hydration', async () => {
  initDatabase();
  const userA = `ugc-user-a-${crypto.randomUUID()}`;
  const userB = `ugc-user-b-${crypto.randomUUID()}`;
  const projId = `ugc-proj-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'h', 'User A', 'user', ?, ?)`,
  ).run(userA, `${userA}@example.test`, now, now);
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'h', 'User B', 'user', ?, ?)`,
  ).run(userB, `${userB}@example.test`, now, now);

  try {
    db.prepare(
      `INSERT INTO projects (
        id, user_id, title, niche_id, sub_niche_id, topic, style_id, voice_id, project_kind, status, created_at, updated_at
      ) VALUES (?, ?, 'UGC Ad Proj', 'general', 'general', 'UGC', 'realistic_human', 'v1', 'ugc', 'creating', ?, ?)`,
    ).run(projId, userA, now, now);

    const projectRow = db.prepare('SELECT * FROM projects WHERE id = ?').get(projId);
    const hydratedProj = await hydrateProjectSummary(projectRow);
    assert.equal(hydratedProj.project_kind, 'ugc');

    const ad = createUgcAd({
      user_id: userA,
      project_id: projId,
      category: 'Skincare',
      language: 'fr',
      platform: 'instagram_reels',
      product_sheet: SAMPLE_PRODUCT_SHEET,
      brief: SAMPLE_BRIEF,
    });
    assert.equal(ad.stage, 'draft');
    assert.equal(ad.language, 'fr');
    assert.equal(ad.product_sheet?.name_guess, 'Crème Hydratante Éclat');

    // Ownership isolation
    assert.equal(getUgcAdById(ad.id, userB), null);
    assert.equal(updateUgcAd(ad.id, userB, { stage: 'product_ready' }), null);

    const updated = updateUgcAd(ad.id, userA, { stage: 'product_ready', status: 'analyzed' });
    assert.equal(updated?.stage, 'product_ready');
    assert.equal(listUgcAdsForUser(userA).length >= 1, true);

    const asset = upsertUgcAsset({
      ugc_id: ad.id,
      user_id: userA,
      kind: 'product_photo',
      shot_index: 0,
      storage_ref: 'storage://user-uploads/photo0.jpg',
      angle_source: 'uploaded',
      attempts: 1,
      qa_score: 94,
    });
    assert.ok(asset);
    assert.equal(listUgcAssets(ad.id, userB).length, 0);
    assert.equal(listUgcAssets(ad.id, userA).length, 1);

    const kit = upsertUgcBrandKit({
      user_id: userA,
      logo_ref: 'storage://user-uploads/logo.png',
      primary_color: '#1E1B4B',
      secondary_color: '#F59E0B',
    });
    assert.equal(kit.primary_color, '#1E1B4B');
    assert.equal(getUgcBrandKit(userA)?.logo_ref, 'storage://user-uploads/logo.png');
  } finally {
    db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userA, userB);
  }
});
