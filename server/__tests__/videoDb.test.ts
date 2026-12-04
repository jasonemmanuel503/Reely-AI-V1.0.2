import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  canUseFreeVideo,
  db,
  getFreeBudgetRemainingUsd,
  getVideoCostLedgerSummary,
  getVideoPricingSettings,
  initDatabase,
  listVideoCostLedger,
  recordFreeVideoUsage,
  recordVideoCostLedgerEntry,
} from '../db.ts';

test('video ledger and free-tier budget tracking persist and enforce monthly caps cleanly', () => {
  initDatabase();

  const settings = getVideoPricingSettings();
  assert.equal(settings.video_enabled, false);
  assert.equal(settings.video_max_duration_seconds, 180);
  assert.equal(settings.video_free_clip_seconds, 4);
  assert.equal(settings.video_free_clips_per_account_month, 1);
  assert.equal(settings.video_free_monthly_budget_usd, 50);

  const testUserId = `test-video-user-${crypto.randomUUID()}`;
  const testProjectId = `test-video-proj-${crypto.randomUUID()}`;
  const testLedgerId = `test-ledger-${crypto.randomUUID()}`;
  const monthKey = '2099-01';
  const prevEnabled =
    (
      db.prepare("SELECT value FROM app_settings WHERE key = 'video_enabled'").get() as
        | { value: string }
        | undefined
    )?.value ?? 'false';

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'test-hash', 'Test User', 'user', ?, ?)`,
  ).run(testUserId, `${testUserId}@example.test`, now, now);

  try {
    // 1. Ledger write + read + summary
    recordVideoCostLedgerEntry({
      id: testLedgerId,
      project_id: testProjectId,
      user_id: testUserId,
      tier: 'standard',
      model: 'gemini-omni-flash-1.2-720p',
      kind: 'generate',
      billed_seconds: 10,
      estimated_wholesale_usd: 0.9,
      credits_charged: 390,
      status: 'recorded',
    });

    const rows = listVideoCostLedger({ projectId: testProjectId, limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, testLedgerId);
    assert.equal(rows[0].billed_seconds, 10);
    assert.equal(rows[0].credits_charged, 390);

    const summary = getVideoCostLedgerSummary();
    assert.ok(summary.total_entries >= 1);
    assert.ok(summary.total_billed_seconds >= 10);

    // 2. While video_enabled = false, canUseFreeVideo returns video_disabled
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('video_enabled', 'false')").run();
    const disabledCheck = canUseFreeVideo(testUserId, 0.2, monthKey);
    assert.equal(disabledCheck.allowed, false);
    assert.equal(disabledCheck.reason, 'video_disabled');

    // 3. When video_enabled = true, user starts allowed with full remaining budget
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('video_enabled', 'true')").run();
    const initialBudget = getFreeBudgetRemainingUsd(monthKey);
    assert.equal(initialBudget.remaining_usd, settings.video_free_monthly_budget_usd);

    const allowedCheck = canUseFreeVideo(testUserId, 0.2, monthKey);
    assert.equal(allowedCheck.allowed, true);
    assert.equal(allowedCheck.clips_used, 0);

    // 4. After 1 clip used, monthly user limit blocks the 2nd clip
    recordFreeVideoUsage(testUserId, 1, 0.2, monthKey);
    const afterBudget = getFreeBudgetRemainingUsd(monthKey);
    assert.equal(afterBudget.used_usd, 0.2);
    assert.equal(afterBudget.remaining_usd, 49.8);

    const userLimitCheck = canUseFreeVideo(testUserId, 0.2, monthKey);
    assert.equal(userLimitCheck.allowed, false);
    assert.equal(userLimitCheck.reason, 'monthly_user_limit');

    // 5. Budget exhaustion check blocks even fresh user when remaining budget < clip estimate
    const freshUserId = `test-video-user-${crypto.randomUUID()}`;
    db.prepare(
      `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
       VALUES (?, ?, 'test-hash', 'Test User 2', 'user', ?, ?)`,
    ).run(freshUserId, `${freshUserId}@example.test`, now, now);
    try {
      const tooExpensive = canUseFreeVideo(freshUserId, 50, monthKey);
      assert.equal(tooExpensive.allowed, false);
      assert.equal(tooExpensive.reason, 'monthly_budget_exhausted');
    } finally {
      db.prepare('DELETE FROM users WHERE id = ?').run(freshUserId);
    }
  } finally {
    db.prepare('DELETE FROM video_cost_ledger WHERE id = ?').run(testLedgerId);
    db.prepare('DELETE FROM video_free_usage WHERE user_id = ?').run(testUserId);
    db.prepare('DELETE FROM users WHERE id = ?').run(testUserId);
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('video_enabled', ?)").run(
      prevEnabled,
    );
  }
});
