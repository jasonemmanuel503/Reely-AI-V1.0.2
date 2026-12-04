import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  db,
  getUserCreditBalance,
  grantCredits,
  initDatabase,
  reserveCredits,
} from '../db.ts';
import { calculateCreditQuote } from '../../src/shared/credits.ts';
import { quoteReelWithAddons } from '../../src/shared/reelAddonsPricing.ts';
import { quoteVideo } from '../../src/shared/videoPricing.ts';
import { buildMockSpeechWavBuffer } from '../audio/falAudio.ts';
import {
  addVoiceToProject,
  allocatePlannedSceneDurationsMs,
  quoteAddVoiceForProject,
  runGenerateReelJob,
  type GenerateReelPipelineDeps,
} from '../pipeline.ts';
import { hydrateProjectSummary, hydrateSceneRow } from '../store/sqliteStore.ts';

function cleanupTestProjectAndUser(projectIds: string[], userId: string) {
  for (const projectId of projectIds) {
    db.prepare('DELETE FROM job_events WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ?)').run(projectId);
    db.prepare('DELETE FROM jobs WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM scenes WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM generation_costs WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM video_cost_ledger WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM credit_ledger WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  }
  db.prepare('DELETE FROM credit_ledger WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM credit_lots WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
}

test('Quote calculations with and without voice charge 0 TTS/lip-sync for "none" while preserving SFX and scene pricing', () => {
  const aiQuote = calculateCreditQuote({
    durationSeconds: 30,
    aspectRatio: '9:16',
    visualDensity: 'rich',
    hasCharacter: true,
    characterMode: 'every_scene',
    styleMultiplier: 1,
    voiceTier: 'standard',
    narrationSource: 'ai',
    talkingCharacterEnabled: true,
    lipsyncModel: 'kling_v2_std',
  });

  const noVoiceQuote = calculateCreditQuote({
    durationSeconds: 30,
    aspectRatio: '9:16',
    visualDensity: 'rich',
    hasCharacter: true,
    characterMode: 'every_scene',
    styleMultiplier: 1,
    voiceTier: 'standard',
    narrationSource: 'none',
    noVoice: true,
    talkingCharacterEnabled: true,
    lipsyncModel: 'kling_v2_std',
  });

  assert.ok(aiQuote.voice > 0);
  const aiLipsync = aiQuote.lipsync ?? 0;
  assert.ok(aiLipsync > 0);
  assert.equal(noVoiceQuote.voice, 0);
  assert.equal(noVoiceQuote.transcription, 0);
  assert.equal(noVoiceQuote.lipsync, 0);
  assert.equal(noVoiceQuote.images, aiQuote.images);
  assert.equal(noVoiceQuote.script, aiQuote.script);
  assert.equal(noVoiceQuote.export, aiQuote.export);
  assert.equal(
    noVoiceQuote.total,
    aiQuote.total - aiQuote.voice - aiLipsync,
  );
  const voiceNoneLine = noVoiceQuote.lines?.find((l) => l.key === 'voice_none');
  assert.ok(voiceNoneLine);
  assert.equal(voiceNoneLine.credits, 0);
  const lineSum = (noVoiceQuote.lines ?? []).reduce((acc, l) => acc + l.credits, 0);
  assert.equal(lineSum, noVoiceQuote.total);

  // quoteReelWithAddons must ignore Eleven v3 voice add-on when narrationSource === 'none', while still pricing SFX
  const addonNoVoice = quoteReelWithAddons({
    durationSeconds: 30,
    aspectRatio: '9:16',
    visualDensity: 'rich',
    hasCharacter: false,
    styleMultiplier: 1,
    voiceTier: 'standard',
    narrationSource: 'none',
    noVoice: true,
    voiceProvider: 'eleven_v3',
    sfxEnabled: true,
  });
  assert.equal(addonNoVoice.voice, 0);
  assert.ok((addonNoVoice.sfx ?? 0) > 0);
  assert.equal(
    (addonNoVoice.lines ?? []).reduce((acc, l) => acc + l.credits, 0),
    addonNoVoice.total,
  );

  // quoteVideo in videoPricing.ts also zeroes narration cost when narration: false
  const videoWithNarration = quoteVideo({
    tier: 'lite',
    mode: 'full',
    durationSeconds: 12,
    orientation: '9:16',
    narration: true,
    includeKeyframes: false,
    sfx: false,
    premiumVoice: false,
  });
  const videoNoNarration = quoteVideo({
    tier: 'lite',
    mode: 'full',
    durationSeconds: 12,
    orientation: '9:16',
    narration: false,
    includeKeyframes: false,
    sfx: false,
    premiumVoice: false,
  });
  assert.equal(videoWithNarration.narration, true);
  assert.equal(videoNoNarration.narration, false);
  assert.ok(videoWithNarration.voice_credits > 0);
  assert.equal(videoNoNarration.voice_credits, 0);
  assert.equal(videoNoNarration.premium_voice_credits, 0);
  assert.ok(videoWithNarration.total_credits > videoNoNarration.total_credits);
});

test('allocatePlannedSceneDurationsMs matches target duration tier and respects 1500ms floor', () => {
  const durations = allocatePlannedSceneDurationsMs([12, 24, 18, 10, 16], [400, 400, 400, 400, 500], 30);
  assert.equal(durations.length, 5);
  assert.ok(durations.every((d) => d >= 1500));
  assert.equal(
    durations.reduce((sum, d) => sum + d, 0),
    30_000,
  );
  // Longer scene word count receives strictly more time than shorter scene
  assert.ok(durations[1] > durations[3]);
});

test('runGenerateReelJob with narration_source="none" skips TTS, keeps captions OFF when configured, and sets planned scene durations', async () => {
  initDatabase();
  const userId = `novoice-user-${crypto.randomUUID()}`;
  const projectId = `novoice-proj-${crypto.randomUUID()}`;
  const jobId = `novoice-job-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  const subNiche = db.prepare('SELECT id, niche_id FROM sub_niches WHERE active = 1 ORDER BY rowid ASC LIMIT 1').get() as {
    id: string;
    niche_id: string;
  };
  const style = db.prepare('SELECT id FROM styles WHERE active = 1 ORDER BY rowid ASC LIMIT 1').get() as {
    id: string;
  };

  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'hash', 'NoVoice Tester', 'user', ?, ?)`,
  ).run(userId, `${userId}@example.test`, now, now);

  grantCredits({
    userId,
    amount: 400,
    source: 'plan',
    reason: 'plan_grant',
    expiresAt: '2099-01-01T00:00:00.000Z',
  });

  try {
    const quote = quoteReelWithAddons({
      durationSeconds: 30,
      aspectRatio: '9:16',
      visualDensity: 'rich',
      hasCharacter: false,
      styleMultiplier: 1,
      voiceTier: 'standard',
      narrationSource: 'none',
      noVoice: true,
    });

    db.prepare(
      `INSERT INTO projects (
        id, user_id, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
        style_id, character_id, character_ids_json, character_mode,
        voice_id, voice_speed, narration_source, music_track_id, caption_preset,
        captions_enabled, sfx_enabled, length_tier, aspect_ratio, visual_density,
        status, credits_quoted, credits_final, created_at, updated_at
      ) VALUES (?, ?, 'Silent Mountain Sunrise', ?, ?, 1, 'en', 'Morning fog over alpine peaks', ?, NULL, '[]', 'off', '', 1.0, 'none', NULL, 'bold_pop', 0, 0, 30, '9:16', 'rich', 'creating', ?, ?, ?, ?)`,
    ).run(projectId, userId, subNiche.niche_id, subNiche.id, style.id, quote.total, quote.total, now, now);

    const reserved = reserveCredits(userId, quote.total, projectId, jobId);
    assert.equal(reserved.ok, true);

    db.prepare(
      `INSERT INTO jobs (id, project_id, kind, type, status, current_step, message_key, progress_pct, progress, completed_units, total_units, meta_json, attempts, created_at, updated_at)
       VALUES (?, ?, 'generate_reel', 'generate_reel', 'queued', 'validate', 'pipeline.step_validate', 5, 5, 0, 5, ?, 1, ?, ?)`,
    ).run(jobId, projectId, JSON.stringify({ credits_reserved: quote.total }), now, now);

    let ttsCalls = 0;
    let imageCalls = 0;
    const dummyUsage = {
      promptTokens: 10,
      candidatesTokens: 10,
      totalTokens: 20,
      model: 'gemini-3.1-flash-lite',
      isEstimate: true,
    };

    const deps: GenerateReelPipelineDeps = {
      moderateTopic: async () => ({
        decision: 'allow',
        reasonKey: 'ok',
        usage: dummyUsage,
      }),
      generateBestHook: async () => ({
        bestHook: 'Look at how silent peaks wake up before dawn.',
        candidates: [],
        usage: [dummyUsage],
      }),
      writeNativeScript: async () => ({
        script: 'Silence rules the ridge. Mist drifts through pine valleys. First amber light warms granite. Clouds open wide below. The day begins calmly.',
        usage: dummyUsage,
      }),
      runRetentionEditor: async ({ script }) => ({
        script,
        changes: 'none',
        hook_score: 9,
        ending_score: 9,
        usage: [dummyUsage],
      }),
      splitScriptIntoScenes: async ({ sceneCount }) => ({
        title: 'Silent Mountain Sunrise',
        scenes: Array.from({ length: sceneCount }, (_, idx) => ({
          narration_text: `Scene ${idx + 1} calm mountain light opens over stone peaks`,
          delivery_tags: [],
          pause_after_ms: 400,
          image_prompt: `Cinematic alpine peak scene ${idx + 1}`,
          motion_preset: 'slow_zoom_in',
          transition_preset: 'crossfade',
          on_screen_text: `Peak ${idx + 1}`,
          features_character: false,
        })),
        usage: [dummyUsage],
      }),
      generateVisualImage: async () => {
        imageCalls += 1;
        return {
          storageRef: `/generated/mock_scene_${imageCalls}.png`,
          cacheHit: true,
          model: 'gemini-3.1-flash-lite-image',
          mimeType: 'image/png',
          timings: { apiMs: 5, uploadMs: 1, totalMs: 6 },
        };
      },
      synthesizeSceneVoiceWav: async () => {
        ttsCalls += 1;
        throw new Error('TTS_MUST_NOT_BE_CALLED_WHEN_NO_VOICE');
      },
    };

    await runGenerateReelJob(projectId, jobId, deps);

    assert.equal(ttsCalls, 0);
    assert.equal(imageCalls, 5);

    const rawProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as Record<string, unknown>;
    const hydratedProject = await hydrateProjectSummary(rawProject);
    assert.equal(hydratedProject.status, 'ready');
    assert.equal(hydratedProject.narration_source, 'none');
    assert.equal(hydratedProject.captions_enabled, false);
    assert.equal(hydratedProject.credits_final, quote.total);

    const sceneRows = db
      .prepare('SELECT * FROM scenes WHERE project_id = ? ORDER BY idx ASC')
      .all(projectId) as Array<Record<string, unknown>>;
    assert.equal(sceneRows.length, 5);

    const hydratedScenes = await Promise.all(sceneRows.map((r) => hydrateSceneRow(r)));
    for (const sc of hydratedScenes) {
      assert.equal(sc.voice_status, 'none');
      assert.equal(sc.voice_error, false);
      assert.equal(sc.audio_url, null);
      assert.ok(sc.duration_ms >= 1500);
    }
    const totalDur = hydratedScenes.reduce((sum, s) => sum + s.duration_ms, 0);
    assert.equal(totalDur, 30_000);

    // Confirm no stray balance deduction beyond quote.total
    assert.equal(getUserCreditBalance(userId).total, 400 - quote.total);
  } finally {
    cleanupTestProjectAndUser([projectId], userId);
  }
});

test('addVoiceToProject quotes, enforces free-tier/insufficient-credit guards, refunds 100% on total TTS failure, and partially refunds on partial failure or shorter duration', async () => {
  initDatabase();
  const userId = `addv-user-${crypto.randomUUID()}`;
  const projectId = `addv-proj-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  const subNiche = db.prepare('SELECT id, niche_id FROM sub_niches WHERE active = 1 ORDER BY rowid ASC LIMIT 1').get() as {
    id: string;
    niche_id: string;
  };
  const style = db.prepare('SELECT id FROM styles WHERE active = 1 ORDER BY rowid ASC LIMIT 1').get() as {
    id: string;
  };
  const stdVoice = db.prepare("SELECT id FROM voices WHERE active = 1 AND tier = 'standard' ORDER BY rowid ASC LIMIT 1").get() as {
    id: string;
  };
  const premVoice = db.prepare("SELECT id FROM voices WHERE active = 1 AND tier = 'premium' ORDER BY rowid ASC LIMIT 1").get() as
    | { id: string }
    | undefined;

  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'hash', 'AddVoice Tester', 'user', ?, ?)`,
  ).run(userId, `${userId}@example.test`, now, now);

  // Start with free-only credits so we can also test free-tier premium gating
  grantCredits({
    userId,
    amount: 100,
    source: 'free',
    reason: 'free_grant',
    expiresAt: null,
  });

  try {
    db.prepare(
      `INSERT INTO projects (
        id, user_id, title, niche_id, sub_niche_id, recipe_version, reel_language, topic,
        style_id, character_id, character_ids_json, character_mode,
        voice_id, voice_speed, narration_source, music_track_id, caption_preset,
        captions_enabled, sfx_enabled, length_tier, aspect_ratio, visual_density,
        status, credits_quoted, credits_final, created_at, updated_at
      ) VALUES (?, ?, 'Add Voice Target', ?, ?, 1, 'en', 'Ocean horizons', ?, NULL, '[]', 'off', '', 1.0, 'none', NULL, 'bold_pop', 0, 0, 30, '9:16', 'rich', 'ready', 100, 100, ?, ?)`,
    ).run(projectId, userId, subNiche.niche_id, subNiche.id, style.id, now, now);

    const insertScene = db.prepare(`
      INSERT INTO scenes (
        id, project_id, idx, narration_text, delivery_tags_json, pause_after_ms,
        image_prompt, image_url, motion_preset, transition_preset, on_screen_text,
        audio_url, duration_ms, features_character, voice_outdated, voice_status, status
      ) VALUES (?, ?, ?, ?, '[]', 400, 'Ocean waves', '/generated/test_img.png', 'slow_zoom_in', 'crossfade', '', NULL, 15000, 0, 0, 'none', 'ready')
    `);
    const s0Id = crypto.randomUUID();
    const s1Id = crypto.randomUUID();
    insertScene.run(s0Id, projectId, 0, 'Waves break gently along the sunlit shore.');
    insertScene.run(s1Id, projectId, 1, 'Seagulls glide above deep blue water.');

    // Free-only user cannot pick a premium standard-engine voice
    if (premVoice) {
      const gated = quoteAddVoiceForProject({
        projectId,
        userId,
        voiceId: premVoice.id,
        voiceProvider: 'gemini',
        renderAfter: true,
      });
      assert.equal(gated.ok, false);
      if (!gated.ok) {
        assert.equal(gated.httpStatus, 403);
        assert.equal(gated.upgradeReason, 'premium_voice');
      }
    }

    // Quote for standard voice works
    const quote = quoteAddVoiceForProject({
      projectId,
      userId,
      voiceId: stdVoice.id,
      voiceProvider: 'gemini',
      renderAfter: true,
    });
    assert.equal(quote.ok, true);
    if (!quote.ok) throw new Error('expected quote ok');
    assert.ok(quote.voiceCredits > 0);
    assert.ok(quote.renderCredits > 0);
    assert.equal(quote.totalCredits, quote.voiceCredits + quote.renderCredits);

    // Insufficient credits returns 402 before reserving anything
    // Drain down to 1 credit first
    grantCredits({
      userId,
      amount: -99,
      source: 'admin',
      reason: 'admin_adjust',
      expiresAt: null,
    });
    const lowBalRes = await addVoiceToProject({
      projectId,
      userId,
      voiceId: stdVoice.id,
      renderAfter: true,
    });
    assert.equal(lowBalRes.ok, false);
    if (!lowBalRes.ok) {
      assert.equal(lowBalRes.httpStatus, 402);
      assert.equal(lowBalRes.upgradeReason, 'insufficient_credits');
    }

    // Grant paid plan credits for full tests
    grantCredits({
      userId,
      amount: 300,
      source: 'plan',
      reason: 'plan_grant',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const balanceBeforeFail = getUserCreditBalance(userId).total;
    assert.equal(balanceBeforeFail, 301);

    // 1) Total TTS failure across all scenes -> 502, 100% refund of reserved voiceCredits, project stays 'none'
    const allFailRes = await addVoiceToProject(
      {
        projectId,
        userId,
        voiceId: stdVoice.id,
        voiceProvider: 'gemini',
        renderAfter: true,
      },
      {
        synthesizeGemini: async () => {
          throw new Error('GEMINI_TTS_503');
        },
        saveAudio: async () => {
          throw new Error('SHOULD_NOT_SAVE_ON_FAIL');
        },
        enqueueRender: () => {
          throw new Error('SHOULD_NOT_RENDER_ON_FAIL');
        },
      },
    );
    assert.equal(allFailRes.ok, false);
    if (!allFailRes.ok) {
      assert.equal(allFailRes.httpStatus, 502);
      assert.equal(allFailRes.refundedCredits, quote.voiceCredits);
    }
    assert.equal(getUserCreditBalance(userId).total, balanceBeforeFail);
    const projAfterAllFail = db
      .prepare('SELECT narration_source, credits_final FROM projects WHERE id = ?')
      .get(projectId) as { narration_source: string; credits_final: number };
    assert.equal(projAfterAllFail.narration_source, 'none');
    assert.equal(projAfterAllFail.credits_final, 100);

    // 2) Partial TTS failure (1 succeeds with short 2s clip, 1 fails) -> partial refund + project flips to 'ai' + render queued
    let synthCallIdx = 0;
    const renderCalls: Array<{ projectId: string; jobId: string }> = [];
    const partialRes = await addVoiceToProject(
      {
        projectId,
        userId,
        voiceId: stdVoice.id,
        voiceProvider: 'gemini',
        voiceSpeed: 1.05,
        enableCaptions: true,
        renderAfter: true,
      },
      {
        synthesizeGemini: async () => {
          synthCallIdx += 1;
          if (synthCallIdx === 1) {
            return {
              wavBuffer: buildMockSpeechWavBuffer(2.0),
              durationMs: 2000,
              characters: 41,
            };
          }
          throw new Error('SCENE_2_TTS_TRANSIENT_FAILURE');
        },
        saveAudio: async (storagePath) => `/generated/mock_${storagePath.split('/').pop()}`,
        enqueueRender: (pid, rjId) => {
          renderCalls.push({ projectId: pid, jobId: rjId });
        },
      },
    );

    assert.equal(partialRes.ok, true);
    if (!partialRes.ok) throw new Error('expected partial add-voice success');
    assert.equal(partialRes.succeededScenes, 1);
    assert.equal(partialRes.failedScenes, 1);
    assert.ok(partialRes.voiceCreditsRefunded > 0);
    assert.equal(partialRes.renderCredits, quote.renderCredits);
    assert.ok(partialRes.renderJobId);
    assert.equal(renderCalls.length, 1);

    const expectedRemaining =
      balanceBeforeFail - partialRes.voiceCreditsCharged - partialRes.renderCredits;
    assert.equal(partialRes.balance.total, expectedRemaining);
    assert.equal(getUserCreditBalance(userId).total, expectedRemaining);

    const updatedProj = db
      .prepare('SELECT narration_source, voice_id, captions_enabled, credits_final FROM projects WHERE id = ?')
      .get(projectId) as {
      narration_source: string;
      voice_id: string;
      captions_enabled: number;
      credits_final: number;
    };
    assert.equal(updatedProj.narration_source, 'ai');
    assert.equal(updatedProj.voice_id, stdVoice.id);
    assert.equal(updatedProj.captions_enabled, 1);
    assert.equal(updatedProj.credits_final, 100 + partialRes.voiceCreditsCharged);

    const sc0 = db.prepare('SELECT voice_status, audio_url, duration_ms FROM scenes WHERE id = ?').get(s0Id) as {
      voice_status: string;
      audio_url: string | null;
      duration_ms: number;
    };
    const sc1 = db.prepare('SELECT voice_status, audio_url, duration_ms FROM scenes WHERE id = ?').get(s1Id) as {
      voice_status: string;
      audio_url: string | null;
      duration_ms: number;
    };
    assert.equal(sc0.voice_status, 'ready');
    assert.ok(sc0.audio_url);
    assert.equal(sc0.duration_ms, 2400); // 2000ms + 400ms pause
    assert.equal(sc1.voice_status, 'failed');
    assert.equal(sc1.audio_url, null);

    // Calling quoteAddVoiceForProject after voice is added rejects with 409
    // Clear queued render job first so we test the narration_source guard rather than active-job guard
    db.prepare('DELETE FROM jobs WHERE project_id = ?').run(projectId);
    const secondQuote = quoteAddVoiceForProject({
      projectId,
      userId,
      voiceId: stdVoice.id,
    });
    assert.equal(secondQuote.ok, false);
    if (!secondQuote.ok) {
      assert.equal(secondQuote.httpStatus, 409);
      assert.equal(secondQuote.errorKey, 'reel.addVoiceAlreadyHasVoice');
    }
  } finally {
    cleanupTestProjectAndUser([projectId], userId);
  }
});
