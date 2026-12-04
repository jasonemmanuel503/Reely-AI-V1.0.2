import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import type { GoogleGenAI } from '@google/genai';
import { classifyGeminiError } from '../gemini.ts';
import {
  analyzeSingleReferenceFile,
  getReferenceAnalysisModelCandidates,
} from '../referenceIngest.ts';
import { migrateUgcDefaultOn } from '../db.ts';

test('classifyGeminiError maps API key, permission, quota, payload size, and model unavailable distinctly by context', () => {
  const missingKey = classifyGeminiError(new Error('GEMINI_API_KEY_MISSING'), 'upload');
  assert.equal(missingKey.code, 'AI_NOT_CONFIGURED');
  assert.equal(missingKey.errorKey, 'uploads.errorAiNotConfigured');

  const invalidKey = classifyGeminiError(new Error('API_KEY_INVALID from upstream'), 'text');
  assert.equal(invalidKey.code, 'AI_NOT_CONFIGURED');
  assert.equal(invalidKey.errorKey, 'pipeline.errorAiNotConfigured');

  const permDeniedUpload = classifyGeminiError(new Error('403 PERMISSION_DENIED: project disabled'), 'upload');
  assert.equal(permDeniedUpload.code, 'AI_PERMISSION_DENIED');
  assert.equal(permDeniedUpload.errorKey, 'uploads.errorAiPermissionDenied');

  const serviceBlocked = classifyGeminiError(new Error('API_KEY_SERVICE_BLOCKED for this endpoint'), 'text');
  assert.equal(serviceBlocked.code, 'AI_PERMISSION_DENIED');
  assert.equal(serviceBlocked.errorKey, 'pipeline.errorAiPermissionDenied');

  const modelNotFoundUpload = classifyGeminiError(new Error('404 MODEL_NOT_FOUND: gemini-4-hydrogen'), 'upload');
  assert.equal(modelNotFoundUpload.code, 'AI_MODEL_UNAVAILABLE');
  assert.equal(modelNotFoundUpload.errorKey, 'uploads.errorModelUnavailable');

  const modelNotFoundText = classifyGeminiError(new Error('NOT_FOUND requested entity'), 'text');
  assert.equal(modelNotFoundText.code, 'AI_MODEL_UNAVAILABLE');
  assert.equal(modelNotFoundText.errorKey, 'pipeline.errorModelUnavailable');

  const quotaErr = classifyGeminiError(new Error('429 RESOURCE_EXHAUSTED'), 'upload');
  assert.equal(quotaErr.code, 'QUOTA_EXCEEDED');
  assert.equal(quotaErr.httpStatus, 429);

  const tooLargeUpload = classifyGeminiError(new Error('413 REQUEST_ENTITY_TOO_LARGE'), 'upload');
  assert.equal(tooLargeUpload.code, 'AI_FILE_TOO_LARGE');
  assert.equal(tooLargeUpload.errorKey, 'uploads.errorRefAiTooLarge');
});

test('referenceIngest fallback order tries configured -> gemini-4-hydrogen -> gemini-3.1-flash-lite and stops on permission errors', async () => {
  assert.deepEqual(
    getReferenceAnalysisModelCandidates('gemini-custom-test'),
    ['gemini-custom-test', 'gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
  );
  assert.deepEqual(
    getReferenceAnalysisModelCandidates('gemini-4-hydrogen'),
    ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
  );

  // Fallback on 404 MODEL_NOT_FOUND from gemini-4-hydrogen -> gemini-3.1-flash-lite
  const modelsTried: Array<{ model: string; hasThinkingConfig: boolean }> = [];
  const fallbackAi = {
    models: {
      generateContent: async (req: any) => {
        modelsTried.push({
          model: req.model,
          hasThinkingConfig: Boolean(req.config?.thinkingConfig),
        });
        if (req.model === 'gemini-4-hydrogen') {
          throw new Error('404 MODEL_NOT_FOUND: gemini-4-hydrogen');
        }
        return {
          text: JSON.stringify({
            summary: 'Product brochure summary',
            key_facts: ['Waterproof casing'],
            tone: 'Clean modern',
            visual_notes: 'Matte black finish',
            transcript: '',
          }),
        };
      },
    },
    files: {},
  } as unknown as Pick<GoogleGenAI, 'models' | 'files'>;

  const brief = await analyzeSingleReferenceFile({
    buffer: Buffer.from('fake-image-data'),
    mime: 'image/png',
    category: 'image',
    filename: 'product.png',
    preferredModel: 'gemini-4-hydrogen',
    aiClient: fallbackAi,
  });

  assert.equal(brief.summary, 'Product brochure summary');
  assert.deepEqual(modelsTried, [
    { model: 'gemini-4-hydrogen', hasThinkingConfig: true },
    { model: 'gemini-3.1-flash-lite', hasThinkingConfig: false },
  ]);

  // Do NOT fall back on PERMISSION_DENIED
  const permModelsTried: string[] = [];
  const permDeniedAi = {
    models: {
      generateContent: async (req: any) => {
        permModelsTried.push(req.model);
        throw new Error('403 PERMISSION_DENIED: Generative Language API disabled');
      },
    },
    files: {},
  } as unknown as Pick<GoogleGenAI, 'models' | 'files'>;

  await assert.rejects(
    () =>
      analyzeSingleReferenceFile({
        buffer: Buffer.from('fake-image-data'),
        mime: 'image/png',
        category: 'image',
        filename: 'product.png',
        preferredModel: 'gemini-4-hydrogen',
        aiClient: permDeniedAi,
      }),
    /PERMISSION_DENIED/,
  );
  assert.deepEqual(permModelsTried, ['gemini-4-hydrogen']);
});

test('migrateUgcDefaultOn enables UGC once for legacy DBs and preserves subsequent admin opt-out', () => {
  const memDb = new Database(':memory:');
  try {
    memDb.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

    // 1. Fresh DB without ugc_enabled -> inserts ugc_enabled='true' and migration marker
    migrateUgcDefaultOn(memDb);
    assert.equal(
      (memDb.prepare("SELECT value FROM app_settings WHERE key = 'ugc_enabled'").get() as { value: string }).value,
      'true',
    );
    assert.equal(
      (memDb.prepare("SELECT value FROM app_settings WHERE key = 'ugc_default_on_migrated'").get() as { value: string }).value,
      'true',
    );

    // 2. Simulate legacy DB where ugc_enabled='false' and migration has never run
    memDb.exec('DELETE FROM app_settings');
    memDb.prepare("INSERT INTO app_settings (key, value) VALUES ('ugc_enabled', 'false')").run();
    migrateUgcDefaultOn(memDb);
    assert.equal(
      (memDb.prepare("SELECT value FROM app_settings WHERE key = 'ugc_enabled'").get() as { value: string }).value,
      'true',
    );

    // 3. Admin toggles ugc_enabled back to 'false'; subsequent restarts/migrations must preserve 'false'
    memDb.prepare("UPDATE app_settings SET value = 'false' WHERE key = 'ugc_enabled'").run();
    migrateUgcDefaultOn(memDb);
    assert.equal(
      (memDb.prepare("SELECT value FROM app_settings WHERE key = 'ugc_enabled'").get() as { value: string }).value,
      'false',
    );
  } finally {
    memDb.close();
  }
});
