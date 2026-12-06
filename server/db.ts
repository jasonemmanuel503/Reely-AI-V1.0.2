import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CreditBalance,
  PremiumVoiceEntry,
  RecipeConfig,
  VideoPlanStatus,
  VideoSceneSourceType,
  VoiceProvider,
} from '../src/shared/types.ts';
import {
  DEFAULT_ADMIN_UNIT_COSTS,
  MAX_DURATION_MINUTES,
  MIN_ADMIN_MAX_DURATION_MINUTES,
  normalizeKeyScenesShare,
  type AdminUnitCostSettings,
} from '../src/shared/credits.ts';
import {
  clampLipSyncMaxSeconds,
  DEFAULT_LIPSYNC_MODEL_ID,
  LIPSYNC_MODELS,
  normalizeLipSyncModelId,
  type LipSyncModelId,
} from '../src/shared/lipsyncModels.ts';
import {
  AFRICAN_REGIONAL_LANGUAGES,
  parsePremiumVoicesJson,
  parseVideoPricingSettingsFromMap,
  VIDEO_APP_SETTING_DEFAULTS,
  type VideoPricingSettings,
  type VideoTier,
} from '../src/shared/videoPricing.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const GENERATED_DIR = path.resolve(DATA_DIR, 'generated');
if (!fs.existsSync(GENERATED_DIR)) {
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
}

const DB_PATH = path.resolve(DATA_DIR, 'reely.db');
export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      default_reel_language TEXT NOT NULL DEFAULT 'en',
      phone TEXT,
      phone_verified INTEGER NOT NULL DEFAULT 0,
      free_credits_granted INTEGER NOT NULL DEFAULT 0,
      country TEXT NOT NULL DEFAULT 'CM',
      onboarding_completed INTEGER NOT NULL DEFAULT 0,
      interested_niches_json TEXT NOT NULL DEFAULT '[]',
      suspended INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS phone_otps (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      phone TEXT NOT NULL,
      code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS languages (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      native_name TEXT NOT NULL,
      premium_voice_supported INTEGER NOT NULL DEFAULT 1,
      standard_voice_supported INTEGER NOT NULL DEFAULT 1,
      caption_font TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      price_xaf INTEGER NOT NULL,
      credits INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      sort INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      status TEXT NOT NULL,
      current_period_start TEXT NOT NULL,
      current_period_end TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (plan_id) REFERENCES plans(id)
    );

    CREATE TABLE IF NOT EXISTS credit_lots (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source TEXT NOT NULL,
      amount INTEGER NOT NULL,
      remaining INTEGER NOT NULL,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS credit_ledger (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      project_id TEXT,
      job_id TEXT,
      balance_after INTEGER NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_ref TEXT,
      method TEXT NOT NULL,
      phone_number TEXT NOT NULL,
      amount_base_xaf INTEGER NOT NULL,
      fee_xaf INTEGER NOT NULL,
      total_xaf INTEGER NOT NULL,
      status TEXT NOT NULL,
      purpose TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      idempotency_key TEXT UNIQUE NOT NULL,
      raw_payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS price_table (
      key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      credits_value REAL NOT NULL,
      unit TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS niches (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      sort INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      cover_asset_url TEXT NOT NULL DEFAULT '',
      cover_thumb_url TEXT NOT NULL DEFAULT '',
      cover_placeholder TEXT NOT NULL DEFAULT '',
      cover_status TEXT NOT NULL DEFAULT 'missing',
      cover_version INTEGER NOT NULL DEFAULT 0,
      cover_prompt_used TEXT NOT NULL DEFAULT '',
      cover_scores_json TEXT,
      cover_pending_url TEXT NOT NULL DEFAULT '',
      cover_pending_thumb_url TEXT NOT NULL DEFAULT '',
      cover_pending_placeholder TEXT NOT NULL DEFAULT '',
      cover_pending_version INTEGER NOT NULL DEFAULT 0,
      cover_pending_scores_json TEXT,
      cover_pending_prompt TEXT NOT NULL DEFAULT '',
      cover_last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS sub_niches (
      id TEXT PRIMARY KEY,
      niche_id TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (niche_id) REFERENCES niches(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS recipes (
      id TEXT PRIMARY KEY,
      sub_niche_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (sub_niche_id) REFERENCES sub_niches(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS styles (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      difficulty TEXT NOT NULL,
      style_card TEXT NOT NULL,
      cover_asset_url TEXT NOT NULL,
      cover_thumb_url TEXT NOT NULL DEFAULT '',
      cover_placeholder TEXT NOT NULL DEFAULT '',
      cover_status TEXT NOT NULL DEFAULT 'missing',
      cover_version INTEGER NOT NULL DEFAULT 0,
      cover_prompt_used TEXT NOT NULL DEFAULT '',
      cover_scores_json TEXT,
      cover_pending_url TEXT NOT NULL DEFAULT '',
      cover_pending_thumb_url TEXT NOT NULL DEFAULT '',
      cover_pending_placeholder TEXT NOT NULL DEFAULT '',
      cover_pending_version INTEGER NOT NULL DEFAULT 0,
      cover_pending_scores_json TEXT,
      cover_pending_prompt TEXT NOT NULL DEFAULT '',
      cover_last_error TEXT,
      image_cost_multiplier REAL NOT NULL DEFAULT 1.0,
      consistency_pass_rate INTEGER NOT NULL DEFAULT 90,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS style_references (
      id TEXT PRIMARY KEY,
      style_id TEXT NOT NULL,
      url TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (style_id) REFERENCES styles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS characters (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      name TEXT NOT NULL,
      style_id TEXT NOT NULL,
      age_range TEXT NOT NULL,
      gender TEXT NOT NULL,
      hair TEXT NOT NULL,
      outfit TEXT NOT NULL,
      mood TEXT NOT NULL,
      signature_item TEXT NOT NULL,
      description_card TEXT NOT NULL,
      master_asset_url TEXT NOT NULL,
      is_preset INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS voices (
      id TEXT PRIMARY KEY,
      provider_voice_id TEXT NOT NULL,
      name TEXT NOT NULL,
      language TEXT NOT NULL,
      gender TEXT NOT NULL,
      tone_tags_json TEXT NOT NULL,
      tier TEXT NOT NULL,
      prebuilt_gemini_voice TEXT NOT NULL,
      description TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS music_tracks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      mood_tags_json TEXT NOT NULL,
      niche_tags_json TEXT NOT NULL,
      duration_s INTEGER NOT NULL,
      bpm INTEGER NOT NULL,
      source TEXT NOT NULL,
      user_id TEXT,
      audio_url TEXT NOT NULL,
      license_note TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      url TEXT NOT NULL,
      rights_confirmed INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS upload_consents (
      upload_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      training_consent INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      niche_id TEXT NOT NULL,
      sub_niche_id TEXT NOT NULL,
      recipe_version INTEGER NOT NULL DEFAULT 1,
      reel_language TEXT NOT NULL DEFAULT 'en',
      topic TEXT NOT NULL,
      style_id TEXT NOT NULL,
      character_id TEXT,
      character_ids_json TEXT NOT NULL DEFAULT '[]',
      character_mode TEXT NOT NULL DEFAULT 'off',
      voice_id TEXT NOT NULL,
      voice_speed REAL NOT NULL DEFAULT 1.0,
      narration_source TEXT NOT NULL DEFAULT 'ai',
      narration_upload_id TEXT,
      narration_audio_ref TEXT NOT NULL DEFAULT '',
      narration_duration_ms INTEGER NOT NULL DEFAULT 0,
      narration_transcript TEXT NOT NULL DEFAULT '',
      narration_word_timings_json TEXT NOT NULL DEFAULT '[]',
      music_track_id TEXT,
      caption_preset TEXT NOT NULL DEFAULT 'bold_pop',
      caption_font TEXT,
      length_tier INTEGER NOT NULL DEFAULT 60,
      aspect_ratio TEXT NOT NULL DEFAULT '9:16',
      visual_density TEXT NOT NULL DEFAULT 'rich',
      status TEXT NOT NULL DEFAULT 'creating',
      credits_quoted INTEGER NOT NULL DEFAULT 0,
      credits_final INTEGER NOT NULL DEFAULT 0,
      thumbnail_url TEXT NOT NULL DEFAULT '',
      is_free_watermarked INTEGER NOT NULL DEFAULT 0,
      references_json TEXT NOT NULL DEFAULT '[]',
      generation_state_json TEXT NOT NULL DEFAULT '{}',
      rendered_video_ref TEXT NOT NULL DEFAULT '',
      rendered_aspect_ratio TEXT NOT NULL DEFAULT '',
      rendered_at TEXT,
      custom_niche_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS custom_niche_suggestions (
      id TEXT PRIMARY KEY,
      normalized_name TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      parent_niche_id TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      last_idea TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      last_used_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS narration_ingests (
      upload_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      normalized_audio_ref TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      transcript TEXT NOT NULL DEFAULT '',
      word_timings_json TEXT NOT NULL DEFAULT '[]',
      ffmpeg_used INTEGER NOT NULL DEFAULT 1,
      error_key TEXT,
      error_detail TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reference_upload_briefs (
      upload_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'reference',
      mime TEXT NOT NULL,
      brief_json TEXT NOT NULL,
      skipped_files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scenes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      narration_text TEXT NOT NULL,
      delivery_tags_json TEXT NOT NULL DEFAULT '[]',
      pause_after_ms INTEGER NOT NULL DEFAULT 400,
      image_prompt TEXT NOT NULL,
      image_url TEXT NOT NULL,
      motion_preset TEXT NOT NULL,
      transition_preset TEXT NOT NULL,
      caption_preset TEXT,
      on_screen_text TEXT NOT NULL DEFAULT '',
      audio_url TEXT,
      audio_start_ms INTEGER,
      audio_end_ms INTEGER,
      word_timings_json TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 3500,
      noise_enabled INTEGER NOT NULL DEFAULT 1,
      noise_color TEXT NOT NULL DEFAULT '#000000',
      noise_size INTEGER NOT NULL DEFAULT 20,
      noise_intensity INTEGER NOT NULL DEFAULT 35,
      noise_atmosphere INTEGER NOT NULL DEFAULT 45,
      noise_opacity INTEGER NOT NULL DEFAULT 38,
      shake_enabled INTEGER NOT NULL DEFAULT 1,
      shake_intensity INTEGER NOT NULL DEFAULT 35,
      features_character INTEGER NOT NULL DEFAULT 0,
      voice_outdated INTEGER NOT NULL DEFAULT 0,
      voice_status TEXT NOT NULL DEFAULT 'pending',
      image_attempts INTEGER NOT NULL DEFAULT 0,
      voice_attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      status TEXT NOT NULL DEFAULT 'ready',
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'generate_reel',
      type TEXT NOT NULL DEFAULT 'generate_reel',
      status TEXT NOT NULL,
      current_step TEXT NOT NULL,
      message_key TEXT NOT NULL,
      progress_pct INTEGER NOT NULL DEFAULT 0,
      progress INTEGER NOT NULL DEFAULT 0,
      error_key TEXT,
      error TEXT,
      completed_units INTEGER NOT NULL DEFAULT 0,
      total_units INTEGER NOT NULL DEFAULT 0,
      eta_seconds INTEGER,
      result_ref TEXT,
      meta_json TEXT NOT NULL DEFAULT '{}',
      attempts INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS job_events (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      step TEXT NOT NULL,
      message_key TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS generation_costs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      step TEXT NOT NULL,
      units REAL NOT NULL,
      cost_usd REAL NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      details TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS showcase_reels (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      niche_label TEXT NOT NULL,
      style_label TEXT NOT NULL,
      language_label TEXT NOT NULL,
      duration_s INTEGER NOT NULL,
      cover_url TEXT NOT NULL,
      hook_line TEXT NOT NULL,
      captions_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      project_id TEXT,
      job_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      read_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS video_cost_ledger (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      tier TEXT NOT NULL,
      model TEXT NOT NULL,
      kind TEXT NOT NULL,
      billed_seconds INTEGER NOT NULL,
      estimated_wholesale_usd REAL NOT NULL,
      credits_charged INTEGER NOT NULL,
      credits_refunded INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'recorded',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sfx_cache (
      cache_key TEXT PRIMARY KEY,
      prompt TEXT NOT NULL,
      duration_seconds REAL NOT NULL,
      storage_ref TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL DEFAULT 'fal-ai/elevenlabs/sound-effects/v2',
      created_at TEXT NOT NULL,
      last_used_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS voice_feedback (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      project_id TEXT,
      voice_id TEXT NOT NULL,
      voice_provider TEXT NOT NULL DEFAULT 'gemini',
      language TEXT NOT NULL,
      rating TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS video_free_usage (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      month_key TEXT NOT NULL,
      clips_used INTEGER NOT NULL DEFAULT 0,
      estimated_usd REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, month_key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS prompt_enhance_usage (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      month_key TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, month_key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS video_plans (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      project_id TEXT,
      params_json TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'expired')),
      plan_cost_credits INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS video_scenes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scene_index INTEGER NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'ai_clip' CHECK (source_type IN ('ai_clip', 'animated_image', 'footage', 'card')),
      prompt TEXT NOT NULL,
      narration_text TEXT NOT NULL DEFAULT '',
      sfx_prompt TEXT NOT NULL DEFAULT '',
      features_character INTEGER NOT NULL DEFAULT 0,
      planned_seconds INTEGER NOT NULL DEFAULT 4,
      image_ref TEXT,
      motion_preset TEXT NOT NULL DEFAULT 'slow_zoom_in',
      transition_preset TEXT NOT NULL DEFAULT 'crossfade',
      voice_audio_ref TEXT,
      voice_seconds REAL NOT NULL DEFAULT 0,
      word_timings_json TEXT,
      voice_provider TEXT NOT NULL DEFAULT 'gemini',
      voice_fallback_from TEXT,
      sfx_url TEXT,
      sfx_duration_ms INTEGER NOT NULL DEFAULT 0,
      sfx_error TEXT,
      duration_mismatch INTEGER NOT NULL DEFAULT 0,
      credits_charged INTEGER NOT NULL DEFAULT 0,
      credits_refunded INTEGER NOT NULL DEFAULT 0,
      image_credits INTEGER NOT NULL DEFAULT 0,
      image_refunded INTEGER NOT NULL DEFAULT 0,
      sfx_credits INTEGER NOT NULL DEFAULT 0,
      sfx_refunded INTEGER NOT NULL DEFAULT 0,
      estimated_wholesale_usd REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      voice_status TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS video_clips (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scene_id TEXT,
      clip_index INTEGER NOT NULL,
      scene_index INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL,
      tier TEXT NOT NULL,
      model TEXT NOT NULL,
      prompt TEXT NOT NULL,
      sfx_prompt TEXT NOT NULL DEFAULT '',
      scene_narration TEXT NOT NULL DEFAULT '',
      features_character INTEGER NOT NULL DEFAULT 0,
      used_last_frame_seed INTEGER NOT NULL DEFAULT 0,
      source_image_ref TEXT,
      source_clip_id TEXT,
      requested_seconds INTEGER NOT NULL,
      billed_seconds INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      fal_request_id TEXT,
      fal_job_handle TEXT,
      storage_ref TEXT,
      actual_duration_s REAL NOT NULL DEFAULT 0,
      extend_includes_source INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      estimated_wholesale_usd REAL NOT NULL DEFAULT 0,
      credits_charged INTEGER NOT NULL DEFAULT 0,
      credits_refunded INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ugc_ads (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      user_id TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'draft' CHECK (stage IN ('draft', 'product_ready', 'plan_ready', 'keyframes_ready', 'producing', 'done', 'failed', 'stopped')),
      status TEXT NOT NULL DEFAULT 'draft',
      category TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT 'en',
      ad_type TEXT NOT NULL DEFAULT 'product_showcase',
      platform TEXT NOT NULL DEFAULT 'tiktok',
      recipe_id TEXT,
      recipe_version INTEGER NOT NULL DEFAULT 1,
      product_sheet_json TEXT,
      brief_json TEXT,
      concepts_json TEXT NOT NULL DEFAULT '[]',
      selected_concept INTEGER,
      script_json TEXT,
      shots_json TEXT NOT NULL DEFAULT '[]',
      overlays_json TEXT,
      ad_copy_json TEXT,
      music_track_id TEXT,
      voice_json TEXT,
      quote_json TEXT,
      rights_confirmed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ugc_assets (
      id TEXT PRIMARY KEY,
      ugc_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('product_photo', 'hero_shot', 'keyframe', 'clip', 'logo', 'final')),
      shot_index INTEGER,
      storage_ref TEXT NOT NULL,
      qa_score REAL,
      qa_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      angle_source TEXT CHECK (angle_source IS NULL OR angle_source IN ('uploaded', 'ai_inferred')),
      created_at TEXT NOT NULL,
      FOREIGN KEY (ugc_id) REFERENCES ugc_ads(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ugc_brand_kits (
      user_id TEXT PRIMARY KEY,
      logo_ref TEXT,
      primary_color TEXT NOT NULL DEFAULT '#111827',
      secondary_color TEXT NOT NULL DEFAULT '#F59E0B',
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS wizard_drafts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      step INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS creation_drafts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('reel', 'video', 'avatar', 'ugc')),
      step INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL DEFAULT '{}',
      title TEXT NOT NULL DEFAULT 'Untitled reel',
      thumbnail_url TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'converted')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_creation_drafts_user_status_updated
      ON creation_drafts (user_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_creation_drafts_status_updated
      ON creation_drafts (status, updated_at);
  `);

  // Safe column migration for existing SQLite databases
  const sceneCols = db.prepare('PRAGMA table_info(scenes)').all() as Array<{ name: string }>;
  const colNames = new Set(sceneCols.map((c) => c.name));
  if (!colNames.has('noise_enabled')) {
    db.exec('ALTER TABLE scenes ADD COLUMN noise_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!colNames.has('noise_color')) {
    db.exec("ALTER TABLE scenes ADD COLUMN noise_color TEXT NOT NULL DEFAULT '#000000'");
  }
  if (!colNames.has('noise_size')) {
    db.exec('ALTER TABLE scenes ADD COLUMN noise_size INTEGER NOT NULL DEFAULT 20');
  }
  if (!colNames.has('noise_intensity')) {
    db.exec('ALTER TABLE scenes ADD COLUMN noise_intensity INTEGER NOT NULL DEFAULT 35');
  }
  if (!colNames.has('noise_atmosphere')) {
    db.exec('ALTER TABLE scenes ADD COLUMN noise_atmosphere INTEGER NOT NULL DEFAULT 45');
  }
  if (!colNames.has('noise_opacity')) {
    db.exec('ALTER TABLE scenes ADD COLUMN noise_opacity INTEGER NOT NULL DEFAULT 38');
  }
  if (!colNames.has('shake_enabled')) {
    db.exec('ALTER TABLE scenes ADD COLUMN shake_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!colNames.has('shake_intensity')) {
    db.exec('ALTER TABLE scenes ADD COLUMN shake_intensity INTEGER NOT NULL DEFAULT 35');
  }
  if (!colNames.has('voice_outdated')) {
    db.exec('ALTER TABLE scenes ADD COLUMN voice_outdated INTEGER NOT NULL DEFAULT 0');
  }
  if (!colNames.has('features_character')) {
    db.exec('ALTER TABLE scenes ADD COLUMN features_character INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      UPDATE scenes
      SET features_character = 1
      WHERE project_id IN (
        SELECT id FROM projects WHERE character_id IS NOT NULL AND TRIM(character_id) != ''
      )
    `);
  }
  if (!colNames.has('voice_status')) {
    db.exec("ALTER TABLE scenes ADD COLUMN voice_status TEXT NOT NULL DEFAULT 'pending'");
    db.exec("UPDATE scenes SET voice_status = 'ready' WHERE audio_url IS NOT NULL AND TRIM(audio_url) != ''");
  }
  if (!colNames.has('image_attempts')) {
    db.exec('ALTER TABLE scenes ADD COLUMN image_attempts INTEGER NOT NULL DEFAULT 0');
  }
  if (!colNames.has('voice_attempts')) {
    db.exec('ALTER TABLE scenes ADD COLUMN voice_attempts INTEGER NOT NULL DEFAULT 0');
  }
  if (!colNames.has('last_error')) {
    db.exec('ALTER TABLE scenes ADD COLUMN last_error TEXT');
  }
  if (!colNames.has('caption_preset')) {
    db.exec('ALTER TABLE scenes ADD COLUMN caption_preset TEXT');
  }
  if (!colNames.has('audio_start_ms')) {
    db.exec('ALTER TABLE scenes ADD COLUMN audio_start_ms INTEGER');
  }
  if (!colNames.has('audio_end_ms')) {
    db.exec('ALTER TABLE scenes ADD COLUMN audio_end_ms INTEGER');
  }
  if (!colNames.has('word_timings_json')) {
    db.exec('ALTER TABLE scenes ADD COLUMN word_timings_json TEXT');
  }
  if (!colNames.has('lipsync_video_ref')) {
    db.exec("ALTER TABLE scenes ADD COLUMN lipsync_video_ref TEXT NOT NULL DEFAULT ''");
  }
  if (!colNames.has('lipsync_status')) {
    db.exec("ALTER TABLE scenes ADD COLUMN lipsync_status TEXT NOT NULL DEFAULT 'off'");
  }
  if (!colNames.has('lipsync_model')) {
    db.exec('ALTER TABLE scenes ADD COLUMN lipsync_model TEXT');
  }
  if (!colNames.has('lipsync_fallback_reason')) {
    db.exec('ALTER TABLE scenes ADD COLUMN lipsync_fallback_reason TEXT');
  }
  if (!colNames.has('lipsync_request_id')) {
    db.exec('ALTER TABLE scenes ADD COLUMN lipsync_request_id TEXT');
  }
  if (!colNames.has('lipsync_duration_s')) {
    db.exec('ALTER TABLE scenes ADD COLUMN lipsync_duration_s REAL NOT NULL DEFAULT 0');
  }
  if (!colNames.has('sfx_prompt')) {
    db.exec("ALTER TABLE scenes ADD COLUMN sfx_prompt TEXT NOT NULL DEFAULT ''");
  }
  if (!colNames.has('sfx_url')) {
    db.exec('ALTER TABLE scenes ADD COLUMN sfx_url TEXT');
  }
  if (!colNames.has('sfx_duration_ms')) {
    db.exec('ALTER TABLE scenes ADD COLUMN sfx_duration_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!colNames.has('sfx_error')) {
    db.exec('ALTER TABLE scenes ADD COLUMN sfx_error TEXT');
  }
  if (!colNames.has('voice_fallback_from')) {
    db.exec('ALTER TABLE scenes ADD COLUMN voice_fallback_from TEXT');
  }

  const styleCols = db.prepare('PRAGMA table_info(styles)').all() as Array<{ name: string }>;
  const styleColNames = new Set(styleCols.map((c) => c.name));
  if (!styleColNames.has('cover_status')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_status TEXT NOT NULL DEFAULT 'missing'");
  }
  if (!styleColNames.has('cover_version')) {
    db.exec('ALTER TABLE styles ADD COLUMN cover_version INTEGER NOT NULL DEFAULT 0');
  }
  if (!styleColNames.has('cover_prompt_used')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_prompt_used TEXT NOT NULL DEFAULT ''");
  }
  if (!styleColNames.has('cover_scores_json')) {
    db.exec('ALTER TABLE styles ADD COLUMN cover_scores_json TEXT');
  }
  if (!styleColNames.has('cover_pending_url')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_pending_url TEXT NOT NULL DEFAULT ''");
  }
  if (!styleColNames.has('cover_pending_version')) {
    db.exec('ALTER TABLE styles ADD COLUMN cover_pending_version INTEGER NOT NULL DEFAULT 0');
  }
  if (!styleColNames.has('cover_pending_scores_json')) {
    db.exec('ALTER TABLE styles ADD COLUMN cover_pending_scores_json TEXT');
  }
  if (!styleColNames.has('cover_pending_prompt')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_pending_prompt TEXT NOT NULL DEFAULT ''");
  }
  if (!styleColNames.has('cover_last_error')) {
    db.exec('ALTER TABLE styles ADD COLUMN cover_last_error TEXT');
  }
  if (!styleColNames.has('cover_thumb_url')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_thumb_url TEXT NOT NULL DEFAULT ''");
  }
  if (!styleColNames.has('cover_placeholder')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_placeholder TEXT NOT NULL DEFAULT ''");
  }
  if (!styleColNames.has('cover_pending_thumb_url')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_pending_thumb_url TEXT NOT NULL DEFAULT ''");
  }
  if (!styleColNames.has('cover_pending_placeholder')) {
    db.exec("ALTER TABLE styles ADD COLUMN cover_pending_placeholder TEXT NOT NULL DEFAULT ''");
  }

  const nicheCols = db.prepare('PRAGMA table_info(niches)').all() as Array<{ name: string }>;
  const nicheColNames = new Set(nicheCols.map((c) => c.name));
  if (!nicheColNames.has('cover_asset_url')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_asset_url TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_thumb_url')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_thumb_url TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_placeholder')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_placeholder TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_status')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_status TEXT NOT NULL DEFAULT 'missing'");
  }
  if (!nicheColNames.has('cover_version')) {
    db.exec('ALTER TABLE niches ADD COLUMN cover_version INTEGER NOT NULL DEFAULT 0');
  }
  if (!nicheColNames.has('cover_prompt_used')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_prompt_used TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_scores_json')) {
    db.exec('ALTER TABLE niches ADD COLUMN cover_scores_json TEXT');
  }
  if (!nicheColNames.has('cover_pending_url')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_pending_url TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_pending_thumb_url')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_pending_thumb_url TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_pending_placeholder')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_pending_placeholder TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_pending_version')) {
    db.exec('ALTER TABLE niches ADD COLUMN cover_pending_version INTEGER NOT NULL DEFAULT 0');
  }
  if (!nicheColNames.has('cover_pending_scores_json')) {
    db.exec('ALTER TABLE niches ADD COLUMN cover_pending_scores_json TEXT');
  }
  if (!nicheColNames.has('cover_pending_prompt')) {
    db.exec("ALTER TABLE niches ADD COLUMN cover_pending_prompt TEXT NOT NULL DEFAULT ''");
  }
  if (!nicheColNames.has('cover_last_error')) {
    db.exec('ALTER TABLE niches ADD COLUMN cover_last_error TEXT');
  }

  const videoClipCols = db.prepare('PRAGMA table_info(video_clips)').all() as Array<{ name: string }>;
  const videoClipColNames = new Set(videoClipCols.map((c) => c.name));
  if (!videoClipColNames.has('sfx_prompt')) {
    db.exec("ALTER TABLE video_clips ADD COLUMN sfx_prompt TEXT NOT NULL DEFAULT ''");
  }
  if (!videoClipColNames.has('scene_narration')) {
    db.exec("ALTER TABLE video_clips ADD COLUMN scene_narration TEXT NOT NULL DEFAULT ''");
  }
  if (!videoClipColNames.has('features_character')) {
    db.exec('ALTER TABLE video_clips ADD COLUMN features_character INTEGER NOT NULL DEFAULT 0');
  }
  if (!videoClipColNames.has('used_last_frame_seed')) {
    db.exec('ALTER TABLE video_clips ADD COLUMN used_last_frame_seed INTEGER NOT NULL DEFAULT 0');
  }
  if (!videoClipColNames.has('sfx_url')) {
    db.exec('ALTER TABLE video_clips ADD COLUMN sfx_url TEXT');
  }
  if (!videoClipColNames.has('sfx_duration_ms')) {
    db.exec('ALTER TABLE video_clips ADD COLUMN sfx_duration_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!videoClipColNames.has('sfx_error')) {
    db.exec('ALTER TABLE video_clips ADD COLUMN sfx_error TEXT');
  }
  if (!videoClipColNames.has('scene_id')) {
    db.exec('ALTER TABLE video_clips ADD COLUMN scene_id TEXT');
  }

  const ledgerCols = db.prepare('PRAGMA table_info(video_cost_ledger)').all() as Array<{ name: string }>;
  const ledgerColNames = new Set(ledgerCols.map((c) => c.name));
  if (!ledgerColNames.has('credits_refunded')) {
    db.exec('ALTER TABLE video_cost_ledger ADD COLUMN credits_refunded INTEGER NOT NULL DEFAULT 0');
  }

  const projectCols = db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>;
  const projectColNames = new Set(projectCols.map((c) => c.name));
  if (!projectColNames.has('references_json')) {
    db.exec("ALTER TABLE projects ADD COLUMN references_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!projectColNames.has('character_ids_json')) {
    db.exec("ALTER TABLE projects ADD COLUMN character_ids_json TEXT NOT NULL DEFAULT '[]'");
    db.exec(`
      UPDATE projects
      SET character_ids_json = json_array(character_id)
      WHERE character_id IS NOT NULL AND TRIM(character_id) != ''
    `);
  }
  if (!projectColNames.has('character_mode')) {
    db.exec("ALTER TABLE projects ADD COLUMN character_mode TEXT NOT NULL DEFAULT 'off'");
    db.exec(`
      UPDATE projects
      SET character_mode = 'every_scene'
      WHERE character_id IS NOT NULL AND TRIM(character_id) != ''
    `);
  }
  if (!projectColNames.has('aspect_ratio')) {
    db.exec("ALTER TABLE projects ADD COLUMN aspect_ratio TEXT NOT NULL DEFAULT '9:16'");
  }
  if (!projectColNames.has('visual_density')) {
    db.exec("ALTER TABLE projects ADD COLUMN visual_density TEXT NOT NULL DEFAULT 'rich'");
  }
  if (!projectColNames.has('generation_state_json')) {
    db.exec("ALTER TABLE projects ADD COLUMN generation_state_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!projectColNames.has('rendered_video_ref')) {
    db.exec("ALTER TABLE projects ADD COLUMN rendered_video_ref TEXT NOT NULL DEFAULT ''");
  }
  if (!projectColNames.has('rendered_aspect_ratio')) {
    db.exec("ALTER TABLE projects ADD COLUMN rendered_aspect_ratio TEXT NOT NULL DEFAULT ''");
  }
  if (!projectColNames.has('rendered_at')) {
    db.exec('ALTER TABLE projects ADD COLUMN rendered_at TEXT');
  }
  if (!projectColNames.has('request_id')) {
    db.exec('ALTER TABLE projects ADD COLUMN request_id TEXT');
  }
  if (!projectColNames.has('completed_unseen')) {
    db.exec('ALTER TABLE projects ADD COLUMN completed_unseen INTEGER NOT NULL DEFAULT 0');
  }
  if (!projectColNames.has('narration_source')) {
    db.exec("ALTER TABLE projects ADD COLUMN narration_source TEXT NOT NULL DEFAULT 'ai'");
  }
  if (!projectColNames.has('narration_upload_id')) {
    db.exec('ALTER TABLE projects ADD COLUMN narration_upload_id TEXT');
  }
  if (!projectColNames.has('narration_audio_ref')) {
    db.exec("ALTER TABLE projects ADD COLUMN narration_audio_ref TEXT NOT NULL DEFAULT ''");
  }
  if (!projectColNames.has('narration_duration_ms')) {
    db.exec('ALTER TABLE projects ADD COLUMN narration_duration_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!projectColNames.has('narration_transcript')) {
    db.exec("ALTER TABLE projects ADD COLUMN narration_transcript TEXT NOT NULL DEFAULT ''");
  }
  if (!projectColNames.has('narration_word_timings_json')) {
    db.exec("ALTER TABLE projects ADD COLUMN narration_word_timings_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!projectColNames.has('talking_character_enabled')) {
    db.exec('ALTER TABLE projects ADD COLUMN talking_character_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (!projectColNames.has('lipsync_model')) {
    db.exec(`ALTER TABLE projects ADD COLUMN lipsync_model TEXT NOT NULL DEFAULT '${DEFAULT_LIPSYNC_MODEL_ID}'`);
  }
  if (!projectColNames.has('lipsync_consent_confirmed')) {
    db.exec('ALTER TABLE projects ADD COLUMN lipsync_consent_confirmed INTEGER NOT NULL DEFAULT 0');
  }
  if (!projectColNames.has('project_kind')) {
    db.exec("ALTER TABLE projects ADD COLUMN project_kind TEXT NOT NULL DEFAULT 'reel'");
  }
  if (!projectColNames.has('avatar_upload_id')) {
    db.exec('ALTER TABLE projects ADD COLUMN avatar_upload_id TEXT');
  }
  if (!projectColNames.has('captions_enabled')) {
    db.exec('ALTER TABLE projects ADD COLUMN captions_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!projectColNames.has('lipsync_prompt')) {
    db.exec("ALTER TABLE projects ADD COLUMN lipsync_prompt TEXT NOT NULL DEFAULT ''");
  }
  if (!projectColNames.has('video_tier')) {
    db.exec('ALTER TABLE projects ADD COLUMN video_tier TEXT');
  }
  if (!projectColNames.has('video_mode')) {
    db.exec('ALTER TABLE projects ADD COLUMN video_mode TEXT');
  }
  if (!projectColNames.has('video_source_upload_id')) {
    db.exec('ALTER TABLE projects ADD COLUMN video_source_upload_id TEXT');
  }
  if (!projectColNames.has('video_options_json')) {
    db.exec("ALTER TABLE projects ADD COLUMN video_options_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!projectColNames.has('sfx_enabled')) {
    db.exec('ALTER TABLE projects ADD COLUMN sfx_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (!projectColNames.has('premium_voice_id')) {
    db.exec('ALTER TABLE projects ADD COLUMN premium_voice_id TEXT');
  }
  if (!projectColNames.has('voice_provider')) {
    db.exec("ALTER TABLE projects ADD COLUMN voice_provider TEXT NOT NULL DEFAULT 'gemini'");
  }
  if (!projectColNames.has('custom_niche_json')) {
    db.exec('ALTER TABLE projects ADD COLUMN custom_niche_json TEXT');
  }
  if (!projectColNames.has('caption_font')) {
    db.exec('ALTER TABLE projects ADD COLUMN caption_font TEXT');
  }
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_user_request_id ON projects(user_id, request_id) WHERE request_id IS NOT NULL',
  );

  const jobCols = db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>;
  const jobColNames = new Set(jobCols.map((c) => c.name));
  if (!jobColNames.has('type')) {
    db.exec("ALTER TABLE jobs ADD COLUMN type TEXT NOT NULL DEFAULT 'generate_reel'");
    db.exec("UPDATE jobs SET type = kind WHERE type = 'generate_reel' AND kind != 'generate_reel'");
  }
  if (!jobColNames.has('progress')) {
    db.exec('ALTER TABLE jobs ADD COLUMN progress INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE jobs SET progress = progress_pct');
  }
  if (!jobColNames.has('error')) {
    db.exec('ALTER TABLE jobs ADD COLUMN error TEXT');
    db.exec('UPDATE jobs SET error = error_key WHERE error IS NULL AND error_key IS NOT NULL');
  }
  if (!jobColNames.has('completed_units')) {
    db.exec('ALTER TABLE jobs ADD COLUMN completed_units INTEGER NOT NULL DEFAULT 0');
  }
  if (!jobColNames.has('total_units')) {
    db.exec('ALTER TABLE jobs ADD COLUMN total_units INTEGER NOT NULL DEFAULT 0');
  }
  if (!jobColNames.has('eta_seconds')) {
    db.exec('ALTER TABLE jobs ADD COLUMN eta_seconds INTEGER');
  }
  if (!jobColNames.has('result_ref')) {
    db.exec('ALTER TABLE jobs ADD COLUMN result_ref TEXT');
  }
  if (!jobColNames.has('meta_json')) {
    db.exec("ALTER TABLE jobs ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!jobColNames.has('last_heartbeat_at')) {
    db.exec('ALTER TABLE jobs ADD COLUMN last_heartbeat_at TEXT');
    db.exec('UPDATE jobs SET last_heartbeat_at = COALESCE(updated_at, created_at)');
  }

  const videoSceneCols = db.prepare('PRAGMA table_info(video_scenes)').all() as Array<{ name: string }>;
  const videoSceneColNames = new Set(videoSceneCols.map((c) => c.name));
  if (!videoSceneColNames.has('image_ref')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN image_ref TEXT');
  }
  if (!videoSceneColNames.has('motion_preset')) {
    db.exec("ALTER TABLE video_scenes ADD COLUMN motion_preset TEXT NOT NULL DEFAULT 'slow_zoom_in'");
  }
  if (!videoSceneColNames.has('transition_preset')) {
    db.exec("ALTER TABLE video_scenes ADD COLUMN transition_preset TEXT NOT NULL DEFAULT 'crossfade'");
  }
  if (!videoSceneColNames.has('sfx_url')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN sfx_url TEXT');
  }
  if (!videoSceneColNames.has('sfx_duration_ms')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN sfx_duration_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!videoSceneColNames.has('sfx_error')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN sfx_error TEXT');
  }
  if (!videoSceneColNames.has('image_credits')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN image_credits INTEGER NOT NULL DEFAULT 0');
  }
  if (!videoSceneColNames.has('image_refunded')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN image_refunded INTEGER NOT NULL DEFAULT 0');
  }
  if (!videoSceneColNames.has('sfx_credits')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN sfx_credits INTEGER NOT NULL DEFAULT 0');
  }
  if (!videoSceneColNames.has('sfx_refunded')) {
    db.exec('ALTER TABLE video_scenes ADD COLUMN sfx_refunded INTEGER NOT NULL DEFAULT 0');
  }

  db.exec('CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_cost_ledger_user_created ON video_cost_ledger(user_id, created_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_cost_ledger_project ON video_cost_ledger(project_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_free_usage_month ON video_free_usage(month_key)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_clips_project_idx ON video_clips(project_id, clip_index)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_clips_status ON video_clips(status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_clips_scene ON video_clips(scene_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_plans_user_created ON video_plans(user_id, created_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_plans_status_exp ON video_plans(status, expires_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_video_scenes_project_idx ON video_scenes(project_id, scene_index)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sfx_cache_last_used ON sfx_cache(last_used_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_voice_feedback_voice ON voice_feedback(voice_id, created_at DESC)');
  // Migrate ugc_ads CHECK constraint / ugc_assets FK if an earlier draft schema exists
  const ugcTableMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ugc_ads'")
    .get() as { sql?: string } | undefined;
  const ugcAssetsTableMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ugc_assets'")
    .get() as { sql?: string } | undefined;
  const needsUgcAdsRebuild = Boolean(ugcTableMeta?.sql && ugcTableMeta.sql.includes("'intake'"));
  const needsUgcAssetsRebuild =
    needsUgcAdsRebuild || Boolean(ugcAssetsTableMeta?.sql && ugcAssetsTableMeta.sql.includes('ugc_ads_old'));

  if (needsUgcAdsRebuild || needsUgcAssetsRebuild) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('PRAGMA legacy_alter_table = ON;');
    try {
      const migrateUgcTx = db.transaction(() => {
        if (needsUgcAdsRebuild) {
          db.exec('DROP TABLE IF EXISTS ugc_ads_old;');
          db.exec('ALTER TABLE ugc_ads RENAME TO ugc_ads_old;');
          db.exec(`
            CREATE TABLE ugc_ads (
              id TEXT PRIMARY KEY,
              project_id TEXT,
              user_id TEXT NOT NULL,
              stage TEXT NOT NULL DEFAULT 'draft' CHECK (stage IN ('draft', 'product_ready', 'plan_ready', 'keyframes_ready', 'producing', 'done', 'failed', 'stopped')),
              status TEXT NOT NULL DEFAULT 'draft',
              category TEXT NOT NULL DEFAULT '',
              language TEXT NOT NULL DEFAULT 'en',
              ad_type TEXT NOT NULL DEFAULT 'product_showcase',
              platform TEXT NOT NULL DEFAULT 'tiktok',
              recipe_id TEXT,
              recipe_version INTEGER NOT NULL DEFAULT 1,
              product_sheet_json TEXT,
              brief_json TEXT,
              concepts_json TEXT NOT NULL DEFAULT '[]',
              selected_concept INTEGER,
              script_json TEXT,
              shots_json TEXT NOT NULL DEFAULT '[]',
              overlays_json TEXT,
              ad_copy_json TEXT,
              music_track_id TEXT,
              voice_json TEXT,
              quote_json TEXT,
              rights_confirmed_at TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
              FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            INSERT INTO ugc_ads (
              id, project_id, user_id, stage, status, category, language, ad_type, platform,
              recipe_id, recipe_version, product_sheet_json, brief_json, concepts_json, selected_concept,
              script_json, shots_json, overlays_json, ad_copy_json, music_track_id, voice_json, quote_json,
              rights_confirmed_at, created_at, updated_at
            )
            SELECT
              id, project_id, user_id,
              CASE stage
                WHEN 'analysis' THEN 'product_ready'
                WHEN 'concepts' THEN 'plan_ready'
                WHEN 'studio' THEN 'keyframes_ready'
                WHEN 'review' THEN 'plan_ready'
                WHEN 'generating' THEN 'producing'
                WHEN 'rendered' THEN 'done'
                WHEN 'failed' THEN 'failed'
                ELSE 'draft'
              END,
              status, category, language, ad_type, platform,
              recipe_id, recipe_version, product_sheet_json, brief_json, concepts_json, selected_concept,
              script_json, shots_json, overlays_json, ad_copy_json, music_track_id, voice_json, quote_json,
              rights_confirmed_at, created_at, updated_at
            FROM ugc_ads_old;
            DROP TABLE ugc_ads_old;
          `);
        }

        if (needsUgcAssetsRebuild) {
          db.exec('DROP TABLE IF EXISTS ugc_assets_old;');
          db.exec('ALTER TABLE ugc_assets RENAME TO ugc_assets_old;');
          db.exec(`
            CREATE TABLE ugc_assets (
              id TEXT PRIMARY KEY,
              ugc_id TEXT NOT NULL,
              kind TEXT NOT NULL CHECK (kind IN ('product_photo', 'hero_shot', 'keyframe', 'clip', 'logo', 'final')),
              shot_index INTEGER,
              storage_ref TEXT NOT NULL,
              qa_score REAL,
              qa_json TEXT,
              attempts INTEGER NOT NULL DEFAULT 0,
              angle_source TEXT CHECK (angle_source IS NULL OR angle_source IN ('uploaded', 'ai_inferred')),
              created_at TEXT NOT NULL,
              FOREIGN KEY (ugc_id) REFERENCES ugc_ads(id) ON DELETE CASCADE
            );
            INSERT INTO ugc_assets (
              id, ugc_id, kind, shot_index, storage_ref, qa_score, qa_json, attempts, angle_source, created_at
            )
            SELECT
              id, ugc_id, kind, shot_index, storage_ref, qa_score, qa_json, attempts, angle_source, created_at
            FROM ugc_assets_old;
            DROP TABLE ugc_assets_old;
          `);
        }
      });
      migrateUgcTx();
    } finally {
      db.exec('PRAGMA legacy_alter_table = OFF;');
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  db.exec('CREATE INDEX IF NOT EXISTS idx_ugc_ads_user_created ON ugc_ads(user_id, created_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_ugc_ads_project ON ugc_ads(project_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_ugc_assets_ugc_kind ON ugc_assets(ugc_id, kind, shot_index)');

  // UGC-1 idempotent column extensions on ugc_ads & ugc_assets
  const ugcAdsColNames = new Set(
    (db.prepare('PRAGMA table_info(ugc_ads)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!ugcAdsColNames.has('request_id')) {
    db.exec('ALTER TABLE ugc_ads ADD COLUMN request_id TEXT');
  }
  if (!ugcAdsColNames.has('duration_seconds')) {
    db.exec('ALTER TABLE ugc_ads ADD COLUMN duration_seconds INTEGER NOT NULL DEFAULT 15');
  }
  if (!ugcAdsColNames.has('tier')) {
    db.exec("ALTER TABLE ugc_ads ADD COLUMN tier TEXT NOT NULL DEFAULT 'standard'");
  }
  if (!ugcAdsColNames.has('lighting')) {
    db.exec("ALTER TABLE ugc_ads ADD COLUMN lighting TEXT NOT NULL DEFAULT 'clean_studio'");
  }
  if (!ugcAdsColNames.has('free_concept_regens_used')) {
    db.exec('ALTER TABLE ugc_ads ADD COLUMN free_concept_regens_used INTEGER NOT NULL DEFAULT 0');
  }
  if (!ugcAdsColNames.has('plan_credits_charged')) {
    db.exec('ALTER TABLE ugc_ads ADD COLUMN plan_credits_charged INTEGER NOT NULL DEFAULT 0');
  }
  if (!ugcAdsColNames.has('fallback_notices_json')) {
    db.exec("ALTER TABLE ugc_ads ADD COLUMN fallback_notices_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!ugcAdsColNames.has('audio_config_json')) {
    db.exec('ALTER TABLE ugc_ads ADD COLUMN audio_config_json TEXT');
  }
  if (!ugcAdsColNames.has('outputs_json')) {
    db.exec('ALTER TABLE ugc_ads ADD COLUMN outputs_json TEXT');
  }
  if (!ugcAdsColNames.has('produce_job_id')) {
    db.exec('ALTER TABLE ugc_ads ADD COLUMN produce_job_id TEXT');
  }

  const ugcAssetColNames = new Set(
    (db.prepare('PRAGMA table_info(ugc_assets)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!ugcAssetColNames.has('slot')) {
    db.exec('ALTER TABLE ugc_assets ADD COLUMN slot TEXT');
  }
  if (!ugcAssetColNames.has('credits_charged')) {
    db.exec('ALTER TABLE ugc_assets ADD COLUMN credits_charged INTEGER NOT NULL DEFAULT 0');
  }
  if (!ugcAssetColNames.has('credits_refunded')) {
    db.exec('ALTER TABLE ugc_assets ADD COLUMN credits_refunded INTEGER NOT NULL DEFAULT 0');
  }
  if (!ugcAssetColNames.has('fal_job_handle')) {
    db.exec('ALTER TABLE ugc_assets ADD COLUMN fal_job_handle TEXT');
  }
  if (!ugcAssetColNames.has('model_used')) {
    db.exec('ALTER TABLE ugc_assets ADD COLUMN model_used TEXT');
  }
  if (!ugcAssetColNames.has('fallback_used')) {
    db.exec('ALTER TABLE ugc_assets ADD COLUMN fallback_used INTEGER NOT NULL DEFAULT 0');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ugc_recipes (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      category TEXT NOT NULL,
      ad_type TEXT NOT NULL DEFAULT 'showcase',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ugc_analysis_usage (
      user_id TEXT NOT NULL,
      day_key TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day_key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ugc_idempotency (
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      request_id TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, endpoint, request_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  seedInitialData();
  migrateExistingVideoClipsToScenes();

  // Fix C: Clean deprecated /src/assets/ paths & sync cover_status, plus rename third-party studio style/character names
  db.exec(`
    UPDATE styles
    SET cover_asset_url = '',
        cover_thumb_url = '',
        cover_placeholder = ''
    WHERE cover_asset_url LIKE '/src/assets/%'
  `);
  db.exec(`
    UPDATE styles
    SET cover_status = CASE
      WHEN cover_pending_url IS NOT NULL AND TRIM(cover_pending_url) != '' THEN 'generated'
      WHEN cover_asset_url IS NOT NULL AND TRIM(cover_asset_url) != '' THEN 'approved'
      ELSE 'missing'
    END
  `);
  db.exec(`
    UPDATE niches
    SET cover_status = CASE
      WHEN cover_pending_url IS NOT NULL AND TRIM(cover_pending_url) != '' THEN 'generated'
      WHEN cover_asset_url IS NOT NULL AND TRIM(cover_asset_url) != '' THEN 'approved'
      ELSE 'missing'
    END
  `);
  db.prepare(`
    UPDATE styles
    SET name = 'Hand-painted Pastoral Anime',
        style_card = 'Hand-painted pastoral animated film still, sunlit green hillside meadows, billowing gouache clouds, soft cel shading, nostalgic warm breeze.'
    WHERE id = 'style_ghibli' AND (name LIKE '%Ghibli%' OR style_card LIKE '%Ghibli%')
  `).run();
  db.prepare(`
    UPDATE characters
    SET name = 'Hana (Pastoral)',
        description_card = 'Hand-painted pastoral-style traveler in a sunlit green hillside meadow, windswept chestnut bob with red bow, cream vest over sage shirt, holding a leather sketchbook.'
    WHERE id = 'char_ghibli_hana' AND (name LIKE '%Ghibli%' OR description_card LIKE '%Ghibli%')
  `).run();

  // Ensure Phase 3 & Phase 5 price_table keys exist even on pre-existing databases
  const upsertPriceIgnore = db.prepare(
    `INSERT OR IGNORE INTO price_table (key, label, credits_value, unit, active, notes, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
  );
  const migrationNow = new Date().toISOString();
  upsertPriceIgnore.run(
    'reference_analysis_per_file',
    'Reference file analysis',
    0,
    'per file',
    'Optional per-attachment brief extraction fee (default 0)',
    migrationNow,
  );
  upsertPriceIgnore.run(
    'landscape_multiplier',
    'Landscape 16:9 image multiplier',
    1.2,
    'multiplier',
    'Applied to scene image credits when aspect ratio is 16:9',
    migrationNow,
  );
  upsertPriceIgnore.run(
    'render_per_minute',
    'Long-form HD render',
    20,
    'per minute',
    'Export & render cost per minute for videos over 90 seconds',
    migrationNow,
  );
  upsertPriceIgnore.run(
    'long_form_script_per_chapter',
    'Long-form script chapter',
    15,
    'per chapter',
    'Two-stage outline & chapter narration cost for videos over 5 minutes',
    migrationNow,
  );
  upsertPriceIgnore.run(
    'narration_transcription_per_minute',
    'Custom narration transcription',
    0,
    'per minute',
    'Transcription & timing alignment for user-uploaded narration audio (default 0)',
    migrationNow,
  );
  upsertPriceIgnore.run(
    'lipsync_per_second',
    'Talking character default rate',
    20,
    'per second',
    'Fallback talking character rate per second',
    migrationNow,
  );
  for (const modelSpec of LIPSYNC_MODELS) {
    upsertPriceIgnore.run(
      modelSpec.priceKey,
      `Talking character (${modelSpec.shortLabel})`,
      modelSpec.defaultCreditsPerSec,
      'per second',
      `Per-second credit charge for ${modelSpec.name} (${modelSpec.endpointId})`,
      migrationNow,
    );
  }

  // Ensure configurable settings exist even on pre-existing databases
  const insertSettingIgnore = db.prepare(
    `INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)`,
  );
  insertSettingIgnore.run('key_scenes_character_share', '0.4');
  insertSettingIgnore.run('max_duration_minutes', String(MAX_DURATION_MINUTES));
  const phase6LimitMigrated = db
    .prepare("SELECT value FROM app_settings WHERE key = 'phase6_duration_limit_raised'")
    .get() as { value: string } | undefined;
  if (!phase6LimitMigrated) {
    db.prepare(
      "UPDATE app_settings SET value = ? WHERE key = 'max_duration_minutes' AND value = '10'",
    ).run(String(MAX_DURATION_MINUTES));
    insertSettingIgnore.run('phase6_duration_limit_raised', '1');
  }
  insertSettingIgnore.run('api_cost_image_usd', String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_image_usd));
  insertSettingIgnore.run(
    'api_cost_tts_per_1k_chars_usd',
    String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_tts_per_1k_chars_usd),
  );
  insertSettingIgnore.run(
    'api_cost_script_per_chapter_usd',
    String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_script_per_chapter_usd),
  );
  insertSettingIgnore.run(
    'api_cost_ref_analysis_usd',
    String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_ref_analysis_usd),
  );
  insertSettingIgnore.run(
    'api_cost_lipsync_kling_v2_std_usd',
    String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_kling_v2_std_usd),
  );
  insertSettingIgnore.run(
    'api_cost_lipsync_veed_fabric_480_usd',
    String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_veed_fabric_480_usd),
  );
  insertSettingIgnore.run(
    'api_cost_lipsync_omnihuman_v2_usd',
    String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_omnihuman_v2_usd),
  );
  insertSettingIgnore.run(
    'api_cost_lipsync_kling_v2_pro_usd',
    String(DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_kling_v2_pro_usd),
  );
  insertSettingIgnore.run(
    'lipsync_max_clip_seconds',
    String(clampLipSyncMaxSeconds(process.env.LIPSYNC_MAX_CLIP_SECONDS ?? DEFAULT_ADMIN_UNIT_COSTS.lipsync_max_clip_seconds)),
  );
  insertSettingIgnore.run(
    'lipsync_default_model',
    normalizeLipSyncModelId(process.env.LIPSYNC_DEFAULT_MODEL ?? DEFAULT_LIPSYNC_MODEL_ID),
  );
  insertSettingIgnore.run('credit_value_xaf', String(DEFAULT_ADMIN_UNIT_COSTS.credit_value_xaf));
  insertSettingIgnore.run('usd_to_xaf', String(DEFAULT_ADMIN_UNIT_COSTS.usd_to_xaf));
  for (const [key, defaultVal] of VIDEO_APP_SETTING_DEFAULTS) {
    insertSettingIgnore.run(key, defaultVal);
  }
  insertSettingIgnore.run('draft_retention_days', '90');
  migrateUgcDefaultOn(db);
}

export function migrateUgcDefaultOn(database: Database.Database = db): void {
  const alreadyMigrated = database
    .prepare("SELECT value FROM app_settings WHERE key = 'ugc_default_on_migrated'")
    .get() as { value: string } | undefined;
  if (!alreadyMigrated) {
    database
      .prepare("UPDATE app_settings SET value = 'true' WHERE key = 'ugc_enabled' AND value = 'false'")
      .run();
    database
      .prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('ugc_enabled', 'true')")
      .run();
    database
      .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('ugc_default_on_migrated', 'true')")
      .run();
  }
}

function seedInitialData() {
  const now = new Date().toISOString();

  // Languages
  const langCount = (db.prepare('SELECT COUNT(*) as c FROM languages').get() as { c: number }).c;
  if (langCount === 0) {
    const insertLang = db.prepare(`
      INSERT INTO languages (code, name, native_name, premium_voice_supported, standard_voice_supported, caption_font, active)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `);
    const langs = [
      ['en', 'English', 'English', 1, 1, 'Plus Jakarta Sans'],
      ['fr', 'French', 'Français', 1, 1, 'Plus Jakarta Sans'],
      ['es', 'Spanish', 'Español', 1, 1, 'Plus Jakarta Sans'],
      ['it', 'Italian', 'Italiano', 1, 1, 'Plus Jakarta Sans'],
      ['de', 'German', 'Deutsch', 1, 1, 'Plus Jakarta Sans'],
      ['pt', 'Portuguese', 'Português', 1, 1, 'Plus Jakarta Sans'],
    ];
    for (const l of langs) insertLang.run(...l);
  }

  // Phase 5: Ensure Eleven v3 regional languages exist on both fresh & pre-existing DBs
  const insertRegionalLang = db.prepare(`
    INSERT OR IGNORE INTO languages (code, name, native_name, premium_voice_supported, standard_voice_supported, caption_font, active)
    VALUES (?, ?, ?, 1, 0, 'Plus Jakarta Sans', 1)
  `);
  for (const rl of AFRICAN_REGIONAL_LANGUAGES) {
    if (rl.code === 'fr') continue; // French already seeded with both standard + premium support
    insertRegionalLang.run(rl.code, rl.name, rl.native_name);
  }

  // Plans
  const planCount = (db.prepare('SELECT COUNT(*) as c FROM plans').get() as { c: number }).c;
  if (planCount === 0) {
    const insertPlan = db.prepare(`
      INSERT INTO plans (id, code, name, price_xaf, credits, active, sort)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `);
    insertPlan.run('plan_free', 'free', 'Free Starter', 0, 120, 1);
    insertPlan.run('plan_starter', 'starter', 'Starter', 3500, 1000, 2);
    insertPlan.run('plan_creator', 'creator', 'Creator', 9000, 2700, 3);
    insertPlan.run('plan_pro', 'pro', 'Pro', 20000, 6300, 4);
    insertPlan.run('plan_topup', 'topup', 'Top-up Pack', 4000, 1000, 5);
  }

  // Price table
  const hasBasePrice = Boolean(
    db.prepare("SELECT 1 FROM price_table WHERE key = 'script_flat'").get(),
  );
  if (!hasBasePrice) {
    const insertPrice = db.prepare(`
      INSERT OR IGNORE INTO price_table (key, label, credits_value, unit, active, notes, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `);
    const items: Array<[string, string, number, string, string, string]> = [
      ['script_flat', 'Script and retention edit', 20, 'per reel', 'Flat cost for hook + script + editor + split', now],
      ['image_standard', 'Standard scene visual', 15, 'per scene', 'Multiplied by style difficulty multiplier', now],
      ['image_character', 'Character-consistent visual', 30, 'per scene', 'Multiplied by style difficulty multiplier', now],
      ['voice_premium_per_sec', 'Premium narrator voice', 1.2, 'per second', 'Expressive delivery with audio tags', now],
      ['voice_standard_per_sec', 'Standard narrator voice', 0.3, 'per second', 'Fast natural narration', now],
      ['export_per_30s_block', 'Vertical 1080x1920 export', 10, 'per 30s block', 'Rounded up to 30-second blocks', now],
      ['captions_flat', 'Animated captions', 0, 'per reel', 'Included at no extra charge', now],
      ['music_library_flat', 'Library background music', 0, 'per reel', 'Included at no extra charge', now],
      ['reference_analysis_per_file', 'Reference file analysis', 0, 'per file', 'Optional per-attachment brief extraction fee (default 0)', now],
      ['landscape_multiplier', 'Landscape 16:9 image multiplier', 1.2, 'multiplier', 'Applied to scene image credits when aspect ratio is 16:9', now],
      ['render_per_minute', 'Long-form HD render', 20, 'per minute', 'Export & render cost per minute for videos over 90 seconds', now],
      ['long_form_script_per_chapter', 'Long-form script chapter', 15, 'per chapter', 'Two-stage outline & chapter narration cost for videos over 5 minutes', now],
    ];
    for (const [k, label, val, unit, notes, ts] of items) {
      insertPrice.run(k, label, val, unit, notes, ts);
    }
  }

  // App settings
  const hasBaseSetting = Boolean(
    db.prepare("SELECT 1 FROM app_settings WHERE key = 'free_grant_amount'").get(),
  );
  if (!hasBaseSetting) {
    const insertSetting = db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)');
    insertSetting.run('daily_cost_alert_usd', '25');
    insertSetting.run('free_grant_amount', '120');
    insertSetting.run('topup_expiry_days', '90');
    insertSetting.run('whatsapp_support_url', process.env.WHATSAPP_SUPPORT_URL || 'https://wa.me/237600000000');
    insertSetting.run('admin_passcode_hash', '');
  }

  // Niches, Sub-Niches & Recipes (Part B3)
  const nicheCount = (db.prepare('SELECT COUNT(*) as c FROM niches').get() as { c: number }).c;
  const subNicheCount = (db.prepare('SELECT COUNT(*) as c FROM sub_niches').get() as { c: number }).c;
  const recipeCount = (db.prepare('SELECT COUNT(*) as c FROM recipes').get() as { c: number }).c;
  if (nicheCount === 0 || subNicheCount === 0 || recipeCount === 0) {
    const seedNichesAndRecipes = db.transaction(() => {
    const insertNiche = db.prepare('INSERT OR IGNORE INTO niches (id, slug, name, description, sort, active) VALUES (?, ?, ?, ?, ?, 1)');
    const insertSub = db.prepare('INSERT OR IGNORE INTO sub_niches (id, niche_id, slug, name, description, active) VALUES (?, ?, ?, ?, ?, ?)');
    const insertRecipe = db.prepare('INSERT OR IGNORE INTO recipes (id, sub_niche_id, version, config_json, active, updated_at) VALUES (?, ?, 1, ?, 1, ?)');

    insertNiche.run('niche_psych', 'psychology-mind', 'Psychology & Mind', 'High-retention reflections on discipline, feelings, and human behavior.', 1);
    insertNiche.run('niche_stoic', 'stoic-quotes', 'Stoic & Motivational', 'Timeless philosophy and sharp modern takeaways.', 2);
    insertNiche.run('niche_horror', 'horror-mystery', 'Horror & Mystery', 'Slow-burn suspense stories with recurring characters and atmospheric silence.', 3);
    insertNiche.run('niche_animated', 'short-animated', 'Short Animated Stories', 'Crisis-first character narratives built for emotional twists.', 4);
    insertNiche.run('niche_faith', 'bible-verses', 'Bible Stories & Verses', 'Reverent scripture storytelling and grounded modern reflections.', 5);

    const makeRecipe = (r: RecipeConfig) => JSON.stringify(r);

    // 1. Motivation and quotes
    insertSub.run('sub_motivation', 'niche_psych', 'motivation-quotes', 'Motivation & Discipline', 'Firm truths, reframes, and momentum-building stories.', 1);
    insertRecipe.run('rec_motivation', 'sub_motivation', makeRecipe({
      hook_styles: [
        { name: 'Hard truth', pattern: 'Direct reality check under 10 words', examples: ['Nobody is coming to save your year.', 'Comfort is quietly costing you your sharpest years.'] },
        { name: 'Reframe', pattern: 'Flip a familiar belief on its head', examples: ['You are not tired, you are unchallenged.', 'Discipline is not punishment, it is self-respect.'] },
      ],
      structure_beats: [
        { name: 'Hook', purpose: 'Stop the scroll with an undeniable line', share_pct: 12 },
        { name: 'Truth', purpose: 'State the uncomfortable pattern clearly', share_pct: 20 },
        { name: 'Example', purpose: 'Show a concrete everyday moment', share_pct: 24 },
        { name: 'Turn', purpose: 'Shift perspective toward agency', share_pct: 22 },
        { name: 'Action & Loop', purpose: 'One clear move echoing the opening hook', share_pct: 22 },
      ],
      pacing: { words_per_second: 2.5, sentence_length_min: 5, sentence_length_max: 12, seconds_per_scene: 3.2 },
      narrator: {
        persona: 'Calm, firm mentor',
        tone: 'Firm rising energy, crisp articulation, zero hype fluff',
        energy_curve: 'steady_to_strong',
        pause_map: { after_hook_ms: 450, after_emotional_line_ms: 500, before_reveal_ms: 600, final_beat_ms: 500 },
      },
      voice_tags: ['[firmly]', '[calmly]', '[emphatically]'],
      visual_mood: {
        palette: ['#1C1917', '#FF6A1A', '#F59E0B', '#334155'],
        lighting: 'Golden dawn rim light against deep urban shadows',
        camera_language: 'Wide rooftops, lonely staircases, morning rain on glass',
        symbolic_motifs: ['lone figure at dawn', 'rain-slicked city street', 'ascending stone stairs'],
      },
      allowed_styles: ['cinematic_realistic', '3d_animated', 'japanese_anime', 'stickman'],
      character_required: false,
      max_characters: 1,
      music_mood: 'building cinematic',
      caption_style: 'bold_pop',
      motion_defaults: ['slow_zoom_in', 'push_in', 'pan_up'],
      ending_types: ['loop-back', 'action-challenge'],
      forbidden: ['cliché hustle jargon', 'medical claims', 'greetings like hey guys'],
      length_defaults: 60,
    }), now);

    // 2. Emotional storytelling
    insertSub.run('sub_emotional', 'niche_psych', 'emotional-storytelling', 'Emotional Storytelling', 'Intimate moments, quiet realizations, and warm close.', 1);
    insertRecipe.run('rec_emotional', 'sub_emotional', makeRecipe({
      hook_styles: [
        { name: 'In the middle of a feeling', pattern: 'Begin inside a quiet specific scene', examples: ['You still keep their message thread pinned at the top.', 'The house only feels loud after everyone leaves.'] },
      ],
      structure_beats: [
        { name: 'Moment', purpose: 'Drop straight into the emotional scene', share_pct: 15 },
        { name: 'Backstory', purpose: 'Two concrete lines explaining how we got here', share_pct: 25 },
        { name: 'Turning point', purpose: 'The small detail that changed everything', share_pct: 25 },
        { name: 'Quiet realization', purpose: 'Name the hidden truth gently', share_pct: 20 },
        { name: 'Gentle close', purpose: 'Warm loop back to the opening image', share_pct: 15 },
      ],
      pacing: { words_per_second: 2.2, sentence_length_min: 6, sentence_length_max: 12, seconds_per_scene: 3.5 },
      narrator: {
        persona: 'Close trusted friend',
        tone: 'Warm, intimate, unhurried',
        energy_curve: 'soft_reflective',
        pause_map: { after_hook_ms: 600, after_emotional_line_ms: 900, before_reveal_ms: 800, final_beat_ms: 700 },
      },
      voice_tags: ['[softly]', '[warmly]', '[sighs]'],
      visual_mood: {
        palette: ['#292524', '#D97706', '#FDE68A', '#57534E'],
        lighting: 'Soft twilight window glow and warm interior lamps',
        camera_language: 'Intimate close framing, shallow focus, gentle stillness',
        symbolic_motifs: ['rain on windowpane', 'two tea cups on wooden table', 'warm hallway doorway'],
      },
      allowed_styles: ['cinematic_realistic', 'japanese_anime', 'flat_illustration', '3d_animated'],
      character_required: false,
      max_characters: 2,
      music_mood: 'warm piano',
      caption_style: 'cinematic',
      motion_defaults: ['slow_zoom_in', 'handheld_float', 'slow_zoom_out'],
      ending_types: ['loop-back', 'save'],
      forbidden: ['melodrama clichés', 'medical diagnosis'],
      length_defaults: 60,
    }), now);

    // 3. Human relationships
    insertSub.run('sub_relationships', 'niche_psych', 'human-relationships', 'Human Relationships', 'Honest patterns in trust, boundaries, and connection.', 1);
    insertRecipe.run('rec_relationships', 'sub_relationships', makeRecipe({
      hook_styles: [
        { name: 'Signs and patterns', pattern: 'Point out a specific unspoken behavior', examples: ['If they only call when things fall apart, watch closely.', 'Notice who claps quietly when you win.'] },
        { name: 'Direct question', pattern: 'Short relatable question', examples: ['Why do we confuse intensity with care?'] },
      ],
      structure_beats: [
        { name: 'Hook', purpose: 'Name the recognizable pattern', share_pct: 15 },
        { name: 'Three signs', purpose: 'Three crisp everyday clues', share_pct: 35 },
        { name: 'Why it happens', purpose: 'Explain the human motive simply', share_pct: 25 },
        { name: 'What to do', purpose: 'Clear practical boundary or close', share_pct: 25 },
      ],
      pacing: { words_per_second: 2.4, sentence_length_min: 6, sentence_length_max: 12, seconds_per_scene: 3.0 },
      narrator: {
        persona: 'Honest observant friend',
        tone: 'Conversational, grounded, clear',
        energy_curve: 'conversational_clear',
        pause_map: { after_hook_ms: 500, after_emotional_line_ms: 700, before_reveal_ms: 600, final_beat_ms: 500 },
      },
      voice_tags: ['[calmly]', '[gently]', '[emphatically]'],
      visual_mood: {
        palette: ['#1E293B', '#EA580C', '#E2E8F0', '#94A3B8'],
        lighting: 'Warm café tungsten against cool evening streets',
        camera_language: 'Symbolic two-object compositions, eye-level framing',
        symbolic_motifs: ['empty chair across café table', 'phone screen face down', 'two paths diverging in park'],
      },
      allowed_styles: ['flat_illustration', 'cinematic_realistic', 'comic_book', 'stickman'],
      character_required: false,
      max_characters: 2,
      music_mood: 'minimal ambient',
      caption_style: 'minimal',
      motion_defaults: ['pan_left', 'pan_right', 'slow_zoom_in'],
      ending_types: ['share', 'question'],
      forbidden: ['therapy diagnoses', 'gender generalizations'],
      length_defaults: 60,
    }), now);

    // 4. Loneliness & inner life
    insertSub.run('sub_loneliness', 'niche_psych', 'loneliness-inner-life', 'Loneliness & Inner Life', 'Quiet reflections on solitude and steadying the mind.', 1);
    insertRecipe.run('rec_loneliness', 'sub_loneliness', makeRecipe({
      hook_styles: [
        { name: 'Quiet you statement', pattern: 'Second-person observation of inner solitude', examples: ['There is a kind of silence you feel in a full room.', 'Some evenings feel heavier before you even know why.'] },
      ],
      structure_beats: [
        { name: 'Name the feeling', purpose: 'Acknowledge the quiet feeling without judgment', share_pct: 20 },
        { name: 'Show it', purpose: 'Concrete sensory scene', share_pct: 25 },
        { name: 'Explain gently', purpose: 'Normalize solitude as a signal, not a flaw', share_pct: 25 },
        { name: 'One small step', purpose: 'One grounded, caring action toward connection', share_pct: 30 },
      ],
      pacing: { words_per_second: 2.0, sentence_length_min: 5, sentence_length_max: 11, seconds_per_scene: 3.6 },
      narrator: {
        persona: 'Gentle reassuring voice',
        tone: 'Soft, slow, unhurried',
        energy_curve: 'quiet_warm',
        pause_map: { after_hook_ms: 700, after_emotional_line_ms: 1000, before_reveal_ms: 800, final_beat_ms: 800 },
      },
      voice_tags: ['[softly]', '[gently]'],
      visual_mood: {
        palette: ['#0F172A', '#3B82F6', '#CBD5E1', '#F59E0B'],
        lighting: 'Blue twilight with a single warm interior glow',
        camera_language: 'Still architectural spaces, windows, rain, dusk',
        symbolic_motifs: ['quiet sunlit window', 'steaming mug by rainy glass', 'lantern on porch'],
      },
      allowed_styles: ['japanese_anime', 'flat_illustration', 'cinematic_realistic'],
      character_required: false,
      max_characters: 0,
      music_mood: 'soft piano ambient',
      caption_style: 'cinematic',
      motion_defaults: ['slow_zoom_in', 'slow_zoom_out'],
      ending_types: ['save', 'loop-back'],
      forbidden: ['medical claims', 'diagnosis', 'self-harm', 'suicide', 'hopelessness'],
      length_defaults: 60,
    }), now);

    // 5. Stoic & Motivational Quotes
    insertSub.run('sub_stoic_wisdom', 'niche_stoic', 'stoic-wisdom', 'Stoic Philosophy', 'Public-domain wisdom translated into everyday strength.', 1);
    insertRecipe.run('rec_stoic', 'sub_stoic_wisdom', makeRecipe({
      hook_styles: [
        { name: 'Modern twist on ancient quote', pattern: 'Open with a sharp quote or paradox', examples: ['We suffer more in imagination than in reality.', 'You control the effort, never the applause.'] },
      ],
      structure_beats: [
        { name: 'Quote', purpose: 'Deliver a crisp public-domain quote or paraphrase', share_pct: 18 },
        { name: 'Meaning', purpose: 'Unpack what it truly means today', share_pct: 25 },
        { name: 'Everyday example', purpose: 'Place it in modern work or life', share_pct: 32 },
        { name: 'One action', purpose: 'Leave one durable habit', share_pct: 25 },
      ],
      pacing: { words_per_second: 2.3, sentence_length_min: 5, sentence_length_max: 12, seconds_per_scene: 3.3 },
      narrator: {
        persona: 'Measured philosopher',
        tone: 'Steady, resonant, unshakeable',
        energy_curve: 'grounded_authoritative',
        pause_map: { after_hook_ms: 600, after_emotional_line_ms: 650, before_reveal_ms: 700, final_beat_ms: 600 },
      },
      voice_tags: ['[calmly]', '[firmly]'],
      visual_mood: {
        palette: ['#1C1917', '#D6D3D1', '#B45309', '#78716C'],
        lighting: 'Warm dusk sunbeams through stone colonnades',
        camera_language: 'Classical marble statues, desert dusk, quiet courtyards',
        symbolic_motifs: ['marble sculpture in sunbeam', 'ancient stone archway', 'hourglass on stone'],
      },
      allowed_styles: ['cinematic_realistic', 'chinese_animation', '3d_animated'],
      character_required: false,
      max_characters: 1,
      music_mood: 'epic strings calm',
      caption_style: 'minimal',
      motion_defaults: ['slow_zoom_in', 'pan_up', 'slow_zoom_out'],
      ending_types: ['save', 'loop-back'],
      forbidden: ['invented quotes', 'fake attributions'],
      length_defaults: 60,
    }), now);

    // 6. Horror & Mystery Stories
    insertSub.run('sub_horror', 'niche_horror', 'midnight-mystery', 'Midnight Mystery', 'Atmospheric suspense with a recurring character and late twist.', 1);
    insertRecipe.run('rec_horror', 'sub_horror', makeRecipe({
      hook_styles: [
        { name: 'Middle of something wrong', pattern: 'Start at the unsettling detail', examples: ['The footsteps upstairs stopped the second I locked my door.', 'My father left one rule: never answer the back gate after midnight.'] },
      ],
      structure_beats: [
        { name: 'Cold open', purpose: 'Drop straight into the anomaly', share_pct: 12 },
        { name: 'Normal world', purpose: 'Establish the quiet setting briefly', share_pct: 15 },
        { name: 'First wrong detail', purpose: 'Small sensory clue', share_pct: 18 },
        { name: 'Escalation', purpose: 'Tension climbs twice', share_pct: 25 },
        { name: 'Silence & Reveal', purpose: 'Pause then deliver the final sting', share_pct: 30 },
      ],
      pacing: { words_per_second: 2.1, sentence_length_min: 4, sentence_length_max: 11, seconds_per_scene: 3.2 },
      narrator: {
        persona: 'Hushed storyteller',
        tone: 'Low whisper settling into eerie calm',
        energy_curve: 'tense_whisper',
        pause_map: { after_hook_ms: 700, after_emotional_line_ms: 800, before_reveal_ms: 1200, final_beat_ms: 900 },
      },
      voice_tags: ['[whispers]', '[softly]', '[tense]'],
      visual_mood: {
        palette: ['#09090B', '#27272A', '#D97706', '#52525B'],
        lighting: 'Low-key lantern glow, thick fog, deep silhouettes',
        camera_language: 'Long narrow corridors, dutch angles, mist',
        symbolic_motifs: ['flickering lantern', 'foggy forest path', 'ajar wooden door'],
      },
      allowed_styles: ['cinematic_realistic', 'comic_book', 'japanese_anime', '3d_animated'],
      character_required: true,
      max_characters: 2,
      music_mood: 'low suspense drone',
      caption_style: 'bold_pop',
      motion_defaults: ['push_in', 'handheld_float', 'shake_subtle'],
      ending_types: ['twist-sting', 'loop-back'],
      forbidden: ['graphic gore', 'sexual content', 'real people', 'harm to children'],
      length_defaults: 60,
    }), now);

    // 7. Short Animated Stories
    insertSub.run('sub_animated', 'niche_animated', 'character-fables', 'Character Fables', 'Crisis-first animated storytelling with heart and a memorable twist.', 1);
    insertRecipe.run('rec_animated', 'sub_animated', makeRecipe({
      hook_styles: [
        { name: 'Crisis flash', pattern: 'Start at the dramatic climax, then rewind', examples: ['She held the last train ticket while the clock hit zero.', 'Everyone laughed at his broken bicycle until the flood arrived.'] },
      ],
      structure_beats: [
        { name: 'Crisis flash', purpose: 'High-stakes opening image', share_pct: 12 },
        { name: 'Setup & Goal', purpose: 'Who our character is and what they need', share_pct: 22 },
        { name: 'Two obstacles', purpose: 'Two escalating setbacks', share_pct: 32 },
        { name: 'Twist & Moral', purpose: 'Unexpected resolution echoing the start', share_pct: 34 },
      ],
      pacing: { words_per_second: 2.5, sentence_length_min: 5, sentence_length_max: 12, seconds_per_scene: 2.9 },
      narrator: {
        persona: 'Expressive fable narrator',
        tone: 'Warm, vivid, dynamic emotion',
        energy_curve: 'dramatic_arc',
        pause_map: { after_hook_ms: 500, after_emotional_line_ms: 700, before_reveal_ms: 750, final_beat_ms: 550 },
      },
      voice_tags: ['[warmly]', '[excited]', '[softly]'],
      visual_mood: {
        palette: ['#FFF4EC', '#FF6A1A', '#1E293B', '#0D9488'],
        lighting: 'Expressive animated cinema lighting',
        camera_language: 'Dynamic character framing, close reactions, wide payoffs',
        symbolic_motifs: ['character on journey', 'golden sunset bridge', 'workshop lantern'],
      },
      allowed_styles: ['3d_animated', 'japanese_anime', 'chinese_animation', 'comic_book', 'flat_illustration'],
      character_required: true,
      max_characters: 2,
      music_mood: 'uplifting adventure',
      caption_style: 'karaoke',
      motion_defaults: ['pan_right', 'push_in', 'slow_zoom_out'],
      ending_types: ['moral-echo', 'share'],
      forbidden: ['real politicians', 'copyrighted superheroes'],
      length_defaults: 60,
    }), now);

    // 8. Bible Stories & Verses
    insertSub.run('sub_bible', 'niche_faith', 'scripture-reflections', 'Scripture & Reflections', 'Faithful biblical events paired with respectful modern reflection.', 1);
    insertRecipe.run('rec_bible', 'sub_bible', makeRecipe({
      hook_styles: [
        { name: 'Surprising detail from the text', pattern: 'Highlight an overlooked biblical moment', examples: ['Before David faced Goliath, he quietly chose five smooth stones.', 'In the middle of the storm, the boat was still moving forward.'] },
      ],
      structure_beats: [
        { name: 'Setting', purpose: 'Anchor the true biblical scene', share_pct: 18 },
        { name: 'Event & Turning point', purpose: 'Retell faithfully without inventing quotes', share_pct: 37 },
        { name: 'Modern reflection', purpose: 'Clearly labeled reflection for daily life', share_pct: 30 },
        { name: 'Closing blessing', purpose: 'Peaceful closing line', share_pct: 15 },
      ],
      pacing: { words_per_second: 2.2, sentence_length_min: 6, sentence_length_max: 12, seconds_per_scene: 3.4 },
      narrator: {
        persona: 'Reverent warm storyteller',
        tone: 'Reverent, steady, warm',
        energy_curve: 'steady_uplifting',
        pause_map: { after_hook_ms: 600, after_emotional_line_ms: 800, before_reveal_ms: 700, final_beat_ms: 700 },
      },
      voice_tags: ['[warmly]', '[calmly]'],
      visual_mood: {
        palette: ['#FEF3C7', '#B45309', '#1C1917', '#78350F'],
        lighting: 'Warm golden oil-lamp and desert sunrise illumination',
        camera_language: 'Painterly wide landscapes, calm dramatic skies',
        symbolic_motifs: ['golden hills at dawn', 'open parchment scroll', 'calm sea at sunrise'],
      },
      allowed_styles: ['cinematic_realistic', 'chinese_animation', '3d_animated'],
      character_required: false,
      max_characters: 1,
      music_mood: 'reverent acoustic',
      caption_style: 'cinematic',
      motion_defaults: ['slow_zoom_in', 'pan_up'],
      ending_types: ['blessing', 'save'],
      forbidden: ['invented scripture quotes', 'mocking any faith'],
      length_defaults: 60,
    }), now);
    });
    seedNichesAndRecipes();
  }

  // Styles (Part B5) - idempotent upsert/seed with clean storage covers & non-trademarked naming
  const insertStyle = db.prepare(`
    INSERT OR IGNORE INTO styles (id, slug, name, difficulty, style_card, cover_asset_url, cover_status, image_cost_multiplier, consistency_pass_rate, active)
    VALUES (?, ?, ?, ?, ?, ?, 'missing', ?, ?, 1)
  `);
  const stylesData: Array<[string, string, string, string, string, string, number, number]> = [
    ['style_stickman', 'stickman', 'Stickman Animation', 'easy', 'Iconic 2D stickman animation film frame, clean crisp white round head and expressive black-ink stick body, flowing warm amber scarf, kinetic motion lines, moody minimalist storytelling backdrop.', '', 1.0, 96],
    ['style_flat', 'flat_illustration', 'Flat Editorial', 'easy', 'Modern editorial flat vector illustration, warm terracotta and slate palette, clean geometric shapes, subtle grain texture, uncluttered composition.', '', 1.0, 94],
    ['style_comic', 'comic_book', 'Graphic Comic', 'medium', 'Bold graphic novel illustration, crisp ink hatching, dramatic chiaroscuro lighting, rich amber and charcoal tones, cinematic panel framing.', '', 1.0, 91],
    ['style_anime', 'japanese_anime', 'Japanese Anime', 'medium', 'Japanese anime film still, clean line art, soft cel shading, expressive eyes, painted skies, warm cinematic lighting, shallow depth of field.', '', 1.0, 92],
    ['style_ghibli', 'ghibli_anime', 'Hand-painted Pastoral Anime', 'medium', 'Hand-painted pastoral animated film still, sunlit green hillside meadows, billowing gouache clouds, soft cel shading, nostalgic warm breeze.', '', 1.0, 94],
    ['style_cyberpunk', 'cyberpunk_neon', 'Cyberpunk Neon', 'medium', 'Cyberpunk anime film still, rain-slicked futuristic megalopolis rooftop at night, glowing amber visor and neon cyan street reflections, deep sci-fi atmosphere.', '', 1.2, 91],
    ['style_halloween', 'halloween_dark', 'Halloween Night', 'medium', 'Dark Halloween fantasy animation, harvest moonlight through gnarled trees, carved glowing pumpkins and cursed orchard fruits, gothic fog and warm lantern ember light.', '', 1.1, 92],
    ['style_chinese', 'chinese_animation', 'Ink & Gold Epic', 'medium', 'Chinese animated epic, ink-wash textures with gold highlights, flowing fabric, misty mountains, dramatic wide framing, rich red and jade palette.', '', 1.0, 89],
    ['style_3d', '3d_animated', '3D Animated', 'medium', 'Stylized 3D animated film frame, warm subsurface scattering, soft studio rim light, expressive proportions, vibrant sunlit depth of field.', '', 1.0, 93],
    ['style_cinematic', 'cinematic_realistic', 'Cinematic Film', 'hard', 'Cinematic 35mm documentary film still, natural golden-hour light, shallow depth of field, atmospheric haze, rich organic contrast.', '', 1.5, 88],
    ['style_realistic_human', 'realistic_human', 'Realistic Portrait', 'hard', 'Photorealistic editorial cinematography, natural skin texture, 35mm lens depth, soft directional window light, grounded realism.', '', 1.5, 86],
    ['style_watercolor', 'watercolor_storybook', 'Watercolor Storybook', 'medium', 'Hand-painted watercolor storybook illustration on textured cold-press cotton paper, translucent layered pigment washes, delicate sepia ink contours, sunlit warm highlights, poetic atmosphere.', '', 1.0, 92],
    ['style_claymation', 'claymation', 'Claymation', 'medium', 'Tactile stop-motion claymation diorama, sculpted matte polymer clay figures with subtle thumbprint textures, miniature handcrafted sets, soft studio key lighting, shallow tilt-shift lens.', '', 1.1, 90],
    ['style_papercut', 'paper_cutout', 'Paper Cut-out', 'easy', 'Layered cut-paper shadowbox craft art, crisp overlapping matte cardstock planes with soft depth shadows, warm sunlit silhouette layers, tactile handmade paper grain.', '', 1.0, 94],
    ['style_synthwave', 'retro_synthwave', 'Retro Synthwave', 'medium', '1980s retro synthwave illustration, glowing magenta and electric cyan horizon grid, chrome geometric accents, warm sunset airbrush gradients, analog VHS bloom.', '', 1.1, 93],
    ['style_noir_comic', 'noir_comic', 'Noir Comic', 'medium', 'High-contrast monochrome noir graphic novel frame, dramatic chiaroscuro ink shadows, rain-streaked alleys, halftone screen dots, single sharp amber accent highlight.', '', 1.0, 91],
    ['style_pixel_art', 'pixel_art', 'Pixel Art', 'easy', 'Crisp 16-bit handcrafted pixel art scene, clean dithered color ramps, atmospheric parallax depth, warm glowing lantern pixels, nostalgic retro adventure aesthetic.', '', 1.0, 95],
    ['style_low_poly', 'low_poly_3d', 'Low-poly 3D', 'easy', 'Stylized low-poly 3D faceted geometric diorama, clean flat-shaded polygonal surfaces, soft atmospheric fog, crisp directional sunlight and bounce shadows.', '', 1.0, 95],
    ['style_vintage_8mm', 'vintage_8mm_film', 'Vintage 8mm Film', 'hard', 'Authentic vintage 8mm celluloid film still, warm nostalgic color fade, soft halation around sunlight, subtle organic emulsion grain, handheld documentary framing.', '', 1.3, 88],
    ['style_oil_painting', 'oil_painting', 'Oil Painting', 'medium', 'Classical expressive impasto oil painting on woven canvas, rich directional brushstrokes, warm golden chiaroscuro illumination, deep amber and ultramarine shadows.', '', 1.1, 90],
    ['style_neon_line', 'neon_line_art', 'Neon Line Art', 'easy', 'Minimalist luminous neon line art on deep obsidian backdrop, crisp glowing vector strokes in warm amber and cool cyan, clean atmospheric bloom, modern graphic balance.', '', 1.0, 94],
  ];
  for (const s of stylesData) insertStyle.run(...s);
  db.prepare(
    `UPDATE styles SET name = ?, style_card = ? WHERE id = 'style_stickman'`
  ).run(
    'Stickman Animation',
    stylesData[0][4],
  );

  // Preset Characters (idempotent so newly added styles & Halloween characters always appear)
  const insertChar = db.prepare(`
    INSERT OR IGNORE INTO characters (id, user_id, name, style_id, age_range, gender, hair, outfit, mood, signature_item, description_card, master_asset_url, is_preset, created_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `);
  insertChar.run(
    'char_amara',
    'Amara',
    'style_3d',
    '20-25',
    'Female',
    'Natural curly puffs with gold beads',
    'Warm terracotta corduroy overshirt over charcoal tee',
    'Curious and determined',
    'Round brass spectacles and spiral notebook',
    'Young African creative in her early twenties, warm brown eyes, round brass glasses, curly dark hair with small gold beads, terracotta corduroy jacket, carrying a small spiral notebook.',
    '/src/assets/images/style_preview_3d_1795353526103.jpg',
    now
  );
  insertChar.run(
    'char_kofi',
    'Kofi',
    'style_anime',
    '25-30',
    'Male',
    'Short fade with sharp line-up',
    'Olive trench coat over cream knit sweater',
    'Calm and observant',
    'Vintage silver wristwatch',
    'Young man in his late twenties, short dark fade, calm observant gaze, olive trench coat over cream knit sweater, wearing a vintage silver wristwatch.',
    '/src/assets/images/reel_sample_anime_1795353526457.jpg',
    now
  );
  insertChar.run(
    'char_lin',
    'Master Lin',
    'style_chinese',
    '35-45',
    'Male',
    'Long dark hair tied with jade pin',
    'Flowing jade and crimson silk traveler robes',
    'Stoic and serene',
    'Carved bronze ink compass',
    'Seasoned traveler in flowing jade and crimson robes, long dark hair bound with a jade pin, calm stoic expression, carrying a carved bronze compass.',
    '/src/assets/images/reel_sample_chinese_epic_1795353526462.jpg',
    now
  );
  insertChar.run(
    'char_claire',
    'Claire',
    'style_cinematic',
    '26-32',
    'Female',
    'Braided crown',
    'Camel wool coat and scarf',
    'Reflective',
    'Brass lantern',
    'Woman in her late twenties with a braided crown, camel wool coat, calm focused expression, carrying a warm brass lantern in misty light.',
    '/src/assets/images/reel_sample_horror_1795353526303.jpg',
    now
  );
  insertChar.run(
    'char_stickman_kai',
    'Kai (Stickman)',
    'style_stickman',
    'Timeless',
    'Neutral',
    'Smooth white round animated head',
    'Black ink stick silhouette with flowing amber scarf',
    'Determined and kinetic',
    'Flowing amber scarf',
    'Iconic 2D animated stickman hero with crisp round white head, bold black ink limbs, white gloves, and a flowing warm amber scarf in dynamic action stance.',
    '/src/assets/images/stickman_anime_style_1795355967506.jpg',
    now
  );
  insertChar.run(
    'char_ghibli_hana',
    'Hana (Pastoral)',
    'style_ghibli',
    '18-22',
    'Female',
    'Windswept chestnut bob with red bow ribbon',
    'Cream linen vest over sage cotton shirt and dark trousers',
    'Warm and wondrous',
    'Weathered leather sketchbook',
    'Hand-painted pastoral-style traveler in a sunlit green hillside meadow, windswept chestnut bob with red bow, cream vest over sage shirt, holding a leather sketchbook.',
    '/src/assets/images/ghibli_character_portrait_1795355968900.jpg',
    now
  );
  insertChar.run(
    'char_cyber_nova',
    'Nova-9 (Cyberpunk)',
    'style_cyberpunk',
    '24-28',
    'Female',
    'Sleek midnight bob under hooded collar',
    'Charcoal rainproof techwear coat with amber LED trim',
    'Sharp and focused',
    'Glowing amber tactical visor',
    'Cyberpunk rooftop courier in rain-drenched neon city, glowing amber visor, high-collar charcoal techwear coat, carrying an illuminated encrypted case.',
    '/src/assets/images/cyberpunk_character_portrait_1795355968518.jpg',
    now
  );
  insertChar.run(
    'char_halloween_pipkin',
    'Pipkin (Halloween Fruit)',
    'style_halloween',
    'Ancient',
    'Neutral',
    'Carved glowing pumpkin & autumn vine crown',
    'Patched midnight cloak woven with gnarled vines and berries',
    'Eerie and mischievous',
    'Cursed crimson orchard apples & wooden staff',
    'Halloween harvest pumpkin-fruit spirit with glowing ember eyes, gnarled vine collar, tattered midnight cloak, surrounded by cursed dark crimson apples in misty October woods.',
    '/src/assets/images/halloween_fruit_character_1795355968887.jpg',
    now
  );
  insertChar.run(
    'char_halloween_vespera',
    'Vespera (Halloween Dark)',
    'style_halloween',
    'Timeless',
    'Neutral',
    'Shadowed cowl beneath pale harvest moonlight',
    'Tattered obsidian gothic velvet cloak with silver clasp',
    'Chilling and mysterious',
    'Ornate glowing amber brass lantern',
    'Dark Halloween gothic phantom standing in misty moonlit woods wearing a hooded obsidian velvet cloak with silver clasp and holding a glowing brass lantern.',
    '/src/assets/images/halloween_dark_character_1795355968336.jpg',
    now
  );

  // Voices (6 voices per language: 3 female, 3 male mapped to Gemini 3.8 TTS prebuilt voices)
  const voiceCount = (db.prepare('SELECT COUNT(*) as c FROM voices').get() as { c: number }).c;
  if (voiceCount === 0) {
    const insertVoice = db.prepare(`
      INSERT INTO voices (id, provider_voice_id, name, language, gender, tone_tags_json, tier, prebuilt_gemini_voice, description, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);
    const langVoices: Array<[string, string, string, string, 'female' | 'male', string[], 'standard' | 'premium', string, string]> = [
      // English
      ['v_en_1', 'en_kore_prem', 'Amina (Warm Storyteller)', 'en', 'female', ['warm', 'intimate', 'clear'], 'premium', 'Kore', 'Rich, calm storyteller ideal for emotional and faith stories.'],
      ['v_en_2', 'en_zephyr_std', 'Claire (Crisp Narrator)', 'en', 'female', ['crisp', 'modern', 'steady'], 'standard', 'Zephyr', 'Clean everyday narration for psychology and quick tips.'],
      ['v_en_3', 'en_kore_soft', 'Nadia (Gentle Calm)', 'en', 'female', ['soft', 'soothing'], 'standard', 'Kore', 'Soft reflective voice for quiet late-night stories.'],
      ['v_en_4', 'en_charon_prem', 'Marcus (Deep Mentor)', 'en', 'male', ['firm', 'deep', 'cinematic'], 'premium', 'Charon', 'Authoritative baritone built for stoic and motivational hooks.'],
      ['v_en_5', 'en_fenrir_prem', 'Samuel (Midnight Mystery)', 'en', 'male', ['tense', 'hushed', 'dramatic'], 'premium', 'Fenrir', 'Low resonant cadence crafted for horror and mystery.'],
      ['v_en_6', 'en_puck_std', 'Leo (Upbeat Fable)', 'en', 'male', ['bright', 'energetic'], 'standard', 'Puck', 'Engaging energetic tone for short animated fables.'],
      // French
      ['v_fr_1', 'fr_kore_prem', 'Camille (Douce et Claire)', 'fr', 'female', ['warm', 'intimate'], 'premium', 'Kore', 'Voix chaleureuse et posée pour récits émotionnels.'],
      ['v_fr_2', 'fr_zephyr_std', 'Chloé (Moderne)', 'fr', 'female', ['crisp', 'modern'], 'standard', 'Zephyr', 'Narration fluide pour psychologie et relations.'],
      ['v_fr_3', 'fr_kore_std', 'Inès (Calme)', 'fr', 'female', ['soft', 'calm'], 'standard', 'Kore', 'Ton doux pour réflexions nocturnes.'],
      ['v_fr_4', 'fr_charon_prem', 'Olivier (Mentor Stoïque)', 'fr', 'male', ['firm', 'cinematic'], 'premium', 'Charon', 'Voix grave et assurée pour motivation et stoïcisme.'],
      ['v_fr_5', 'fr_fenrir_prem', 'Théo (Mystère)', 'fr', 'male', ['tense', 'whisper'], 'premium', 'Fenrir', 'Idéal pour suspense et mystères de minuit.'],
      ['v_fr_6', 'fr_puck_std', 'Lucas (Dynamique)', 'fr', 'male', ['bright', 'story'], 'standard', 'Puck', 'Rythme vivant pour fables animées.'],
      // Spanish
      ['v_es_1', 'es_kore_prem', 'Sofía (Narradora)', 'es', 'female', ['warm', 'clear'], 'premium', 'Kore', 'Voz cálida para historias de vida y fe.'],
      ['v_es_2', 'es_zephyr_std', 'Lucía (Clara)', 'es', 'female', ['crisp', 'modern'], 'standard', 'Zephyr', 'Narración directa y natural.'],
      ['v_es_3', 'es_kore_std', 'Elena (Serena)', 'es', 'female', ['soft', 'calm'], 'standard', 'Kore', 'Tono suave para reflexión interior.'],
      ['v_es_4', 'es_charon_prem', 'Mateo (Profundo)', 'es', 'male', ['firm', 'cinematic'], 'premium', 'Charon', 'Voz firme para disciplina y estoicismo.'],
      ['v_es_5', 'es_fenrir_prem', 'Diego (Suspenso)', 'es', 'male', ['tense', 'mystery'], 'premium', 'Fenrir', 'Ritmo pausado para misterio.'],
      ['v_es_6', 'es_puck_std', 'Carlos (Fábula)', 'es', 'male', ['bright', 'story'], 'standard', 'Puck', 'Narración ágil para relatos animados.'],
      // Italian
      ['v_it_1', 'it_kore_prem', 'Giulia (Calda)', 'it', 'female', ['warm'], 'premium', 'Kore', 'Voce espressiva per racconti emotivi.'],
      ['v_it_2', 'it_zephyr_std', 'Chiara (Chiara)', 'it', 'female', ['crisp'], 'standard', 'Zephyr', 'Narrazione moderna e limpida.'],
      ['v_it_3', 'it_kore_std', 'Sofia (Calma)', 'it', 'female', ['soft'], 'standard', 'Kore', 'Tono intimo e pacato.'],
      ['v_it_4', 'it_charon_prem', 'Lorenzo (Profondo)', 'it', 'male', ['firm'], 'premium', 'Charon', 'Voce autorevole per filosofia stoica.'],
      ['v_it_5', 'it_fenrir_prem', 'Marco (Mistero)', 'it', 'male', ['tense'], 'premium', 'Fenrir', 'Atmosfera sospesa per misteri.'],
      ['v_it_6', 'it_puck_std', 'Matteo (Vivace)', 'it', 'male', ['bright'], 'standard', 'Puck', 'Ritmo dinamico per storie brevi.'],
      // German
      ['v_de_1', 'de_kore_prem', 'Hannah (Warm)', 'de', 'female', ['warm'], 'premium', 'Kore', 'Ruhige Erzählstimme für Psychologie.'],
      ['v_de_2', 'de_zephyr_std', 'Lena (Klar)', 'de', 'female', ['crisp'], 'standard', 'Zephyr', 'Klare Stimme für Alltagsthemen.'],
      ['v_de_3', 'de_kore_std', 'Mia (Sanft)', 'de', 'female', ['soft'], 'standard', 'Kore', 'Sanfte Stimme für innere Ruhe.'],
      ['v_de_4', 'de_charon_prem', 'Lukas (Stoisch)', 'de', 'male', ['firm'], 'premium', 'Charon', 'Tiefe Stimme für Motivation.'],
      ['v_de_5', 'de_fenrir_prem', 'Jonas (Spannung)', 'de', 'male', ['tense'], 'premium', 'Fenrir', 'Dunkle Erzählung für Mystery.'],
      ['v_de_6', 'de_puck_std', 'Felix (Lebhaft)', 'de', 'male', ['bright'], 'standard', 'Puck', 'Lebhafte Erzählung für Fabeln.'],
      // Portuguese
      ['v_pt_1', 'pt_kore_prem', 'Beatriz (Calorosa)', 'pt', 'female', ['warm'], 'premium', 'Kore', 'Voz envolvente para histórias emocionais.'],
      ['v_pt_2', 'pt_zephyr_std', 'Mariana (Clara)', 'pt', 'female', ['crisp'], 'standard', 'Zephyr', 'Narração direta para relacionamentos.'],
      ['v_pt_3', 'pt_kore_std', 'Lara (Suave)', 'pt', 'female', ['soft'], 'standard', 'Kore', 'Tom calmo para reflexões.'],
      ['v_pt_4', 'pt_charon_prem', 'Rafael (Firme)', 'pt', 'male', ['firm'], 'premium', 'Charon', 'Voz marcante para disciplina e estoicismo.'],
      ['v_pt_5', 'pt_fenrir_prem', 'Tiago (Mistério)', 'pt', 'male', ['tense'], 'premium', 'Fenrir', 'Cadência sombria para suspense.'],
      ['v_pt_6', 'pt_puck_std', 'Lucas (Fábula)', 'pt', 'male', ['bright'], 'standard', 'Puck', 'Energia leve para histórias animadas.'],
    ];
    for (const v of langVoices) {
      insertVoice.run(v[0], v[1], v[2], v[3], v[4], JSON.stringify(v[5]), v[6], v[7], v[8]);
    }
  }

  // Music tracks are stored in Supabase Postgres (`music_tracks`) + Storage (`music-library`).
  // Synthesized sine-wave tracks have been removed.

  // Showcase reels for public landing page
  const showcaseCount = (db.prepare('SELECT COUNT(*) as c FROM showcase_reels').get() as { c: number }).c;
  if (showcaseCount === 0) {
    const insertShowcase = db.prepare(`
      INSERT INTO showcase_reels (id, title, niche_label, style_label, language_label, duration_s, cover_url, hook_line, captions_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertShowcase.run(
      'show_1',
      'Silent Discipline',
      'Motivation & Discipline',
      'Cinematic Film',
      'English',
      60,
      '/src/assets/images/reel_sample_motivation_1795353526355.jpg',
      'Nobody is coming to save your year.',
      JSON.stringify(['Nobody is coming', 'to save your year.', 'Start before sunrise.', 'Keep the promise.'])
    );
    insertShowcase.run(
      'show_2',
      'The Corridor Lantern',
      'Midnight Mystery',
      'Graphic Comic',
      'English',
      60,
      '/src/assets/images/reel_sample_horror_1795353526303.jpg',
      'The footsteps stopped when I locked the door.',
      JSON.stringify(['The footsteps stopped', 'when I locked', 'the wooden door.', 'Then the lantern', 'lit by itself.'])
    );
    insertShowcase.run(
      'show_3',
      'Last Train Home',
      'Emotional Storytelling',
      'Japanese Anime',
      'French',
      60,
      '/src/assets/images/reel_sample_anime_1795353526457.jpg',
      'Tu gardes toujours son dernier message.',
      JSON.stringify(['Tu gardes toujours', 'son dernier message', 'tout en haut', 'de ton écran.'])
    );
    insertShowcase.run(
      'show_4',
      'Bridge Above the Mist',
      'Character Fables',
      'Ink & Gold Epic',
      'English',
      60,
      '/src/assets/images/reel_sample_chinese_epic_1795353526462.jpg',
      'He crossed the bridge with an empty compass.',
      JSON.stringify(['He crossed the bridge', 'above the mist', 'with nothing left', 'but patience.'])
    );
  }

  // Upgrade show_1 cover to rich 35mm psychology scene still for immediate preview fidelity
  db.prepare(`UPDATE showcase_reels SET cover_url = ? WHERE id = 'show_1'`).run(
    '/src/assets/images/psych_scene_window_1795356673101.jpg'
  );
}

export function getPriceMap(): Record<string, number> {
  const rows = db.prepare('SELECT key, credits_value FROM price_table WHERE active = 1').all() as Array<{
    key: string;
    credits_value: number;
  }>;
  const map: Record<string, number> = {};
  for (const r of rows) {
    map[r.key] = r.credits_value;
  }
  return map;
}

export function getKeyScenesCharacterShare(): number {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'key_scenes_character_share'")
    .get() as { value: string } | undefined;
  return normalizeKeyScenesShare(row?.value);
}

export function getMaxDurationMinutes(): number {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'max_duration_minutes'")
    .get() as { value: string } | undefined;
  const parsed = Number(row?.value);
  if (!Number.isFinite(parsed) || parsed < MIN_ADMIN_MAX_DURATION_MINUTES) {
    return MAX_DURATION_MINUTES;
  }
  return Math.min(MAX_DURATION_MINUTES, Math.round(parsed));
}

export function getLipSyncMaxClipSeconds(): number {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'lipsync_max_clip_seconds'")
    .get() as { value: string } | undefined;
  return clampLipSyncMaxSeconds(row?.value ?? process.env.LIPSYNC_MAX_CLIP_SECONDS);
}

export function getLipSyncDefaultModelId(): LipSyncModelId {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'lipsync_default_model'")
    .get() as { value: string } | undefined;
  return normalizeLipSyncModelId(row?.value ?? process.env.LIPSYNC_DEFAULT_MODEL);
}

export function getAdminUnitCostSettings(): AdminUnitCostSettings {
  const rows = db
    .prepare(
      `SELECT key, value FROM app_settings WHERE key IN (
        'api_cost_image_usd',
        'api_cost_tts_per_1k_chars_usd',
        'api_cost_script_per_chapter_usd',
        'api_cost_ref_analysis_usd',
        'api_cost_lipsync_kling_v2_std_usd',
        'api_cost_lipsync_veed_fabric_480_usd',
        'api_cost_lipsync_omnihuman_v2_usd',
        'api_cost_lipsync_kling_v2_pro_usd',
        'lipsync_max_clip_seconds',
        'credit_value_xaf',
        'usd_to_xaf'
      )`,
    )
    .all() as Array<{ key: string; value: string }>;

  const map: Record<string, number> = {};
  for (const r of rows) {
    const n = Number(r.value);
    if (Number.isFinite(n) && n >= 0) map[r.key] = n;
  }

  return {
    api_cost_image_usd: map.api_cost_image_usd ?? DEFAULT_ADMIN_UNIT_COSTS.api_cost_image_usd,
    api_cost_tts_per_1k_chars_usd:
      map.api_cost_tts_per_1k_chars_usd ?? DEFAULT_ADMIN_UNIT_COSTS.api_cost_tts_per_1k_chars_usd,
    api_cost_script_per_chapter_usd:
      map.api_cost_script_per_chapter_usd ?? DEFAULT_ADMIN_UNIT_COSTS.api_cost_script_per_chapter_usd,
    api_cost_ref_analysis_usd:
      map.api_cost_ref_analysis_usd ?? DEFAULT_ADMIN_UNIT_COSTS.api_cost_ref_analysis_usd,
    api_cost_lipsync_kling_v2_std_usd:
      map.api_cost_lipsync_kling_v2_std_usd ??
      DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_kling_v2_std_usd,
    api_cost_lipsync_veed_fabric_480_usd:
      map.api_cost_lipsync_veed_fabric_480_usd ??
      DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_veed_fabric_480_usd,
    api_cost_lipsync_omnihuman_v2_usd:
      map.api_cost_lipsync_omnihuman_v2_usd ??
      DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_omnihuman_v2_usd,
    api_cost_lipsync_kling_v2_pro_usd:
      map.api_cost_lipsync_kling_v2_pro_usd ??
      DEFAULT_ADMIN_UNIT_COSTS.api_cost_lipsync_kling_v2_pro_usd,
    lipsync_max_clip_seconds: clampLipSyncMaxSeconds(
      map.lipsync_max_clip_seconds ?? DEFAULT_ADMIN_UNIT_COSTS.lipsync_max_clip_seconds,
    ),
    credit_value_xaf: map.credit_value_xaf ?? DEFAULT_ADMIN_UNIT_COSTS.credit_value_xaf,
    usd_to_xaf: map.usd_to_xaf ?? DEFAULT_ADMIN_UNIT_COSTS.usd_to_xaf,
  };
}

export function getUserCreditBalance(userId: string): CreditBalance {
  const now = new Date().toISOString();
  const lots = db
    .prepare(
      `SELECT source, remaining, expires_at FROM credit_lots
       WHERE user_id = ? AND remaining > 0 AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY expires_at ASC`
    )
    .all(userId, now) as Array<{ source: string; remaining: number; expires_at: string | null }>;

  let plan_credits = 0;
  let topup_credits = 0;
  let free_credits = 0;
  let plan_expires_at: string | null = null;
  let topup_expires_at: string | null = null;

  for (const lot of lots) {
    if (lot.source === 'plan') {
      plan_credits += lot.remaining;
      if (lot.expires_at && (!plan_expires_at || lot.expires_at < plan_expires_at)) {
        plan_expires_at = lot.expires_at;
      }
    } else if (lot.source === 'topup' || lot.source === 'admin') {
      topup_credits += lot.remaining;
      if (lot.expires_at && (!topup_expires_at || lot.expires_at < topup_expires_at)) {
        topup_expires_at = lot.expires_at;
      }
    } else if (lot.source === 'free') {
      free_credits += lot.remaining;
    }
  }

  const sub = db
    .prepare(
      `SELECT s.current_period_end, p.code, p.name
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.user_id = ? AND s.status = 'active'
       ORDER BY s.current_period_end DESC LIMIT 1`
    )
    .get(userId) as { current_period_end: string; code: string; name: string } | undefined;

  let renewal_due_soon = false;
  if (sub?.current_period_end) {
    const msLeft = new Date(sub.current_period_end).getTime() - Date.now();
    renewal_due_soon = msLeft > 0 && msLeft <= 3 * 24 * 60 * 60 * 1000;
  }

  return {
    total: plan_credits + topup_credits + free_credits,
    plan_credits,
    topup_credits,
    free_credits,
    plan_expires_at,
    topup_expires_at,
    active_plan_code: sub?.code ?? null,
    active_plan_name: sub?.name ?? null,
    renewal_due_soon,
  };
}

export interface LotDeduction {
  lot_id: string;
  amount: number;
  source: string;
  expires_at: string | null;
}

/**
 * Atomically reserve credits spending expiring lots first.
 * Records exact lot deductions in credit_ledger.meta_json so refunds return to original lots.
 * Never allows a negative balance.
 */
export function reserveCredits(
  userId: string,
  amount: number,
  projectId: string,
  jobId: string
): { ok: true; balanceAfter: number; lotDeductions: LotDeduction[] } | { ok: false; available: number } {
  const tx = db.transaction(() => {
    const bal = getUserCreditBalance(userId);
    if (bal.total < amount) {
      return { ok: false as const, available: bal.total };
    }
    const now = new Date().toISOString();
    // Order: expiring earliest first, non-expiring (NULL) last
    const lots = db
      .prepare(
        `SELECT id, source, remaining, expires_at FROM credit_lots
         WHERE user_id = ? AND remaining > 0 AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC, expires_at ASC, created_at ASC`
      )
      .all(userId, now) as Array<{ id: string; source: string; remaining: number; expires_at: string | null }>;

    let needed = amount;
    const lotDeductions: LotDeduction[] = [];
    const updateLot = db.prepare('UPDATE credit_lots SET remaining = remaining - ? WHERE id = ?');
    for (const lot of lots) {
      if (needed <= 0) break;
      const take = Math.min(needed, lot.remaining);
      updateLot.run(take, lot.id);
      lotDeductions.push({
        lot_id: lot.id,
        amount: take,
        source: lot.source,
        expires_at: lot.expires_at,
      });
      needed -= take;
    }

    const newBal = getUserCreditBalance(userId).total;
    db.prepare(
      `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
       VALUES (?, ?, ?, 'reserve', ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      userId,
      -amount,
      projectId,
      jobId,
      newBal,
      JSON.stringify({ lot_deductions: lotDeductions }),
      now
    );

    return { ok: true as const, balanceAfter: newBal, lotDeductions };
  });

  return tx();
}

/**
 * Refunds credits back to the exact original credit_lots debited during reserveCredits,
 * preserving each lot's original source ('free' | 'plan' | 'topup' | 'admin') and expiry date.
 * Caps refunds so total refunded for a given reservation can never exceed the reserved amount.
 */
export function refundCreditsToOriginalLots(params: {
  userId: string;
  amount: number;
  projectId: string;
  jobId?: string | null;
  meta?: Record<string, unknown>;
}): { refunded: number; balanceAfter: number } {
  const tx = db.transaction(() => {
    const requested = Math.max(0, Math.round(params.amount));
    if (requested === 0) {
      return { refunded: 0, balanceAfter: getUserCreditBalance(params.userId).total };
    }

    const reserveEntry = params.jobId
      ? (db
          .prepare(
            `SELECT delta, meta_json FROM credit_ledger
             WHERE user_id = ? AND project_id = ? AND job_id = ? AND reason = 'reserve'
             ORDER BY created_at DESC LIMIT 1`
          )
          .get(params.userId, params.projectId, params.jobId) as { delta: number; meta_json: string } | undefined)
      : (db
          .prepare(
            `SELECT delta, meta_json FROM credit_ledger
             WHERE user_id = ? AND project_id = ? AND reason = 'reserve'
             ORDER BY created_at DESC LIMIT 1`
          )
          .get(params.userId, params.projectId) as { delta: number; meta_json: string } | undefined);

    const priorRefundRow = params.jobId
      ? (db
          .prepare(
            `SELECT COALESCE(SUM(delta), 0) as total FROM credit_ledger
             WHERE user_id = ? AND project_id = ? AND job_id = ? AND reason = 'refund' AND delta > 0`
          )
          .get(params.userId, params.projectId, params.jobId) as { total: number })
      : (db
          .prepare(
            `SELECT COALESCE(SUM(delta), 0) as total FROM credit_ledger
             WHERE user_id = ? AND project_id = ? AND reason = 'refund' AND delta > 0`
          )
          .get(params.userId, params.projectId) as { total: number });

    const reservedAmt = reserveEntry ? Math.abs(reserveEntry.delta) : requested;
    const alreadyRefunded = priorRefundRow?.total ?? 0;
    const maxRefundable = Math.max(0, reservedAmt - alreadyRefunded);
    const toRefund = Math.min(requested, maxRefundable);

    if (toRefund <= 0) {
      return { refunded: 0, balanceAfter: getUserCreditBalance(params.userId).total };
    }

    let deductions: LotDeduction[] = [];
    if (reserveEntry?.meta_json) {
      try {
        const parsed = JSON.parse(reserveEntry.meta_json) as { lot_deductions?: LotDeduction[] };
        if (Array.isArray(parsed.lot_deductions)) {
          deductions = parsed.lot_deductions;
        }
      } catch {
        deductions = [];
      }
    }

    const now = new Date().toISOString();
    let remainingToRestore = toRefund;
    const restoredLots: Array<{ lot_id: string; amount: number; source: string }> = [];

    // Restore in reverse order (non-expiring or later-expiring lots restored cleanly, preserving original lots)
    const reversed = [...deductions].reverse();
    const checkLot = db.prepare('SELECT id, amount, remaining FROM credit_lots WHERE id = ? AND user_id = ?');
    const restoreLot = db.prepare('UPDATE credit_lots SET remaining = remaining + ? WHERE id = ?');

    for (const d of reversed) {
      if (remainingToRestore <= 0) break;
      const existing = checkLot.get(d.lot_id, params.userId) as
        | { id: string; amount: number; remaining: number }
        | undefined;
      if (existing) {
        const capacity = Math.max(0, existing.amount - existing.remaining);
        const putBack = Math.min(remainingToRestore, d.amount, capacity > 0 ? capacity : d.amount);
        if (putBack > 0) {
          restoreLot.run(putBack, existing.id);
          restoredLots.push({ lot_id: existing.id, amount: putBack, source: d.source });
          remainingToRestore -= putBack;
        }
      } else {
        // Original lot row missing; recreate with original source and expiry
        const putBack = Math.min(remainingToRestore, d.amount);
        const newLotId = crypto.randomUUID();
        db.prepare(
          `INSERT INTO credit_lots (id, user_id, source, amount, remaining, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(newLotId, params.userId, d.source, putBack, putBack, d.expires_at, now);
        restoredLots.push({ lot_id: newLotId, amount: putBack, source: d.source });
        remainingToRestore -= putBack;
      }
    }

    // Legacy reserve rows without lot_deductions metadata
    if (remainingToRestore > 0) {
      const fallbackLotId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO credit_lots (id, user_id, source, amount, remaining, expires_at, created_at)
         VALUES (?, ?, 'topup', ?, ?, NULL, ?)`
      ).run(fallbackLotId, params.userId, remainingToRestore, remainingToRestore, now);
      restoredLots.push({ lot_id: fallbackLotId, amount: remainingToRestore, source: 'topup' });
      remainingToRestore = 0;
    }

    const balanceAfter = getUserCreditBalance(params.userId).total;
    db.prepare(
      `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
       VALUES (?, ?, ?, 'refund', ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      params.userId,
      toRefund,
      params.projectId,
      params.jobId ?? null,
      balanceAfter,
      JSON.stringify({ ...(params.meta ?? {}), lot_restorations: restoredLots }),
      now
    );

    return { refunded: toRefund, balanceAfter };
  });

  return tx();
}

export function grantCredits(params: {
  userId: string;
  amount: number;
  source: 'plan' | 'topup' | 'free' | 'admin';
  reason: 'plan_grant' | 'topup' | 'free_grant' | 'refund' | 'admin_adjust';
  expiresAt: string | null;
  projectId?: string | null;
  jobId?: string | null;
  meta?: Record<string, unknown>;
}): number {
  const tx = db.transaction(() => {
    const now = new Date().toISOString();
    let actualDelta = params.amount;

    if (params.amount >= 0) {
      db.prepare(
        `INSERT INTO credit_lots (id, user_id, source, amount, remaining, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        crypto.randomUUID(),
        params.userId,
        params.source,
        params.amount,
        params.amount,
        params.expiresAt,
        now
      );
    } else {
      // Negative admin adjustment: deduct down to zero safely and log the ACTUAL deducted delta
      const current = getUserCreditBalance(params.userId).total;
      const deduct = Math.min(current, Math.abs(params.amount));
      const lots = db
        .prepare(
          `SELECT id, remaining FROM credit_lots
           WHERE user_id = ? AND remaining > 0 AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC, expires_at ASC`
        )
        .all(params.userId, now) as Array<{ id: string; remaining: number }>;
      let left = deduct;
      const updateLot = db.prepare('UPDATE credit_lots SET remaining = remaining - ? WHERE id = ?');
      for (const lot of lots) {
        if (left <= 0) break;
        const take = Math.min(left, lot.remaining);
        updateLot.run(take, lot.id);
        left -= take;
      }
      const actuallyDeducted = deduct - left;
      actualDelta = -actuallyDeducted;
    }

    const balanceAfter = getUserCreditBalance(params.userId).total;
    db.prepare(
      `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      params.userId,
      actualDelta,
      params.reason,
      params.projectId ?? null,
      params.jobId ?? null,
      balanceAfter,
      JSON.stringify(params.meta ?? {}),
      now
    );

    return balanceAfter;
  });

  return tx();
}

const MAX_RESUME_ATTEMPTS = 5;
export const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

export interface JobResumeHandlers {
  generate_reel?: (projectId: string, jobId: string) => Promise<void>;
  render_video?: (projectId: string, jobId: string) => Promise<void>;
  releaseStaleLock?: (jobId: string, jobType: 'generate_reel' | 'render_video') => void;
  onJobPermanentlyFailed?: (params: {
    userId: string;
    projectId: string;
    jobId: string;
    jobType: 'generate_reel' | 'render_video';
    reasonKey: string;
  }) => void;
}

export function touchJobHeartbeat(jobId: string): void {
  try {
    const now = new Date().toISOString();
    db.prepare(
      "UPDATE jobs SET last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running')",
    ).run(now, now, jobId);
  } catch (err) {
    console.warn(`[heartbeat] failed touching job ${jobId}:`, err);
  }
}

function failAndRefundAbandonedJob(params: {
  job: {
    job_id: string;
    project_id: string;
    job_type: string;
    meta_json: string;
    user_id: string;
    credits_quoted: number;
  };
  reasonKey: string;
  ledgerReason: string;
  handlers?: JobResumeHandlers;
}) {
  const { job, reasonKey, ledgerReason, handlers } = params;
  const now = new Date().toISOString();
  const jobType = job.job_type === 'render_video' ? 'render_video' : 'generate_reel';

  // Never fail or refund a job that the user stopped
  const freshJob = db.prepare('SELECT status FROM jobs WHERE id = ?').get(job.job_id) as
    | { status: string }
    | undefined;
  const freshProj = db.prepare('SELECT status FROM projects WHERE id = ?').get(job.project_id) as
    | { status: string }
    | undefined;
  if (
    !freshJob ||
    freshJob.status === 'stopping' ||
    freshJob.status === 'stopped' ||
    freshProj?.status === 'stopped_partial'
  ) {
    return;
  }

  let reservedForJob = job.credits_quoted;
  try {
    const meta = JSON.parse(job.meta_json || '{}') as { credits_reserved?: number };
    if (meta.credits_reserved !== undefined && Number.isFinite(Number(meta.credits_reserved))) {
      reservedForJob = Math.max(0, Number(meta.credits_reserved));
    } else if (jobType === 'render_video') {
      reservedForJob = 0;
    }
  } catch {
    reservedForJob = jobType === 'render_video' ? 0 : job.credits_quoted;
  }

  const alreadyRefunded = Boolean(
    db
      .prepare("SELECT id FROM credit_ledger WHERE project_id = ? AND job_id = ? AND reason IN ('refund', 'settle') LIMIT 1")
      .get(job.project_id, job.job_id),
  );

  if (reservedForJob > 0 && !alreadyRefunded) {
    refundCreditsToOriginalLots({
      userId: job.user_id,
      amount: reservedForJob,
      projectId: job.project_id,
      jobId: job.job_id,
      meta: { reason: ledgerReason },
    });
  }

  db.prepare(
    `UPDATE jobs SET status = 'failed', current_step = 'failed', message_key = ?,
     error_key = ?, error = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
  ).run(reasonKey, reasonKey, reasonKey, now, now, job.job_id);
  db.prepare(
    `INSERT INTO job_events (id, job_id, step, message_key, status, created_at)
     VALUES (?, ?, 'failed', ?, 'failed', ?)`,
  ).run(crypto.randomUUID(), job.job_id, reasonKey, now);
  if (jobType === 'generate_reel') {
    db.prepare(
      `UPDATE video_clips
       SET status = CASE WHEN status = 'ready' THEN 'ready' ELSE 'failed' END,
           credits_refunded = CASE WHEN ? > 0 AND ? = 0 THEN credits_charged ELSE credits_refunded END,
           updated_at = ?
       WHERE project_id = ?`,
    ).run(reservedForJob, alreadyRefunded ? 1 : 0, now, job.project_id);
    db.prepare(
      `UPDATE projects SET status = 'failed', credits_final = 0, updated_at = ? WHERE id = ?`,
    ).run(now, job.project_id);
  }

  handlers?.onJobPermanentlyFailed?.({
    userId: job.user_id,
    projectId: job.project_id,
    jobId: job.job_id,
    jobType,
    reasonKey,
  });
}

function finalizeInterruptedStoppingJob(job: {
  job_id: string;
  project_id: string;
  job_type: string;
  project_kind?: string | null;
  user_id: string;
  credits_quoted: number;
  credits_final: number;
  project_status: string;
  generation_state_json: string | null;
}) {
  const now = new Date().toISOString();
  if (job.project_kind === 'video') {
    settleStoppedVideoProjectCredits({
      projectId: job.project_id,
      userId: job.user_id,
      jobId: job.job_id,
      reason: 'user_stopped_on_restart',
    });
    return;
  }
  if (job.project_kind === 'ugc') {
    db.prepare(`UPDATE projects SET status = 'stopped_partial', updated_at = ? WHERE id = ? AND status != 'ready'`).run(
      now,
      job.project_id,
    );
    db.prepare(`UPDATE ugc_ads SET stage = CASE WHEN stage NOT IN ('done', 'failed', 'stopped') THEN 'stopped' ELSE stage END, status = 'stopped', updated_at = ? WHERE project_id = ? AND status NOT IN ('done', 'ready')`).run(
      now,
      job.project_id,
    );
    return;
  }

  const tx = db.transaction(() => {
    if (job.job_type === 'generate_reel' && job.project_status !== 'ready') {
      db.prepare("UPDATE scenes SET status = 'stopped', last_error = NULL WHERE project_id = ? AND status != 'ready'").run(
        job.project_id,
      );
      db.prepare("UPDATE scenes SET voice_status = 'stopped', last_error = NULL WHERE project_id = ? AND voice_status != 'ready'").run(
        job.project_id,
      );
      const firstThumb = db
        .prepare("SELECT image_url FROM scenes WHERE project_id = ? AND status = 'ready' AND image_url != '' ORDER BY idx ASC LIMIT 1")
        .get(job.project_id) as { image_url?: string } | undefined;

      const retainedCredits = Math.max(job.credits_quoted || 0, job.credits_final || 0);
      let nextState: Record<string, unknown> = {};
      try {
        nextState = job.generation_state_json ? JSON.parse(job.generation_state_json) : {};
      } catch {
        nextState = {};
      }
      nextState.creditsSettled = true;

      db.prepare(
        `UPDATE projects SET status = 'stopped_partial', credits_final = ?,
         thumbnail_url = CASE WHEN thumbnail_url = '' AND ? != '' THEN ? ELSE thumbnail_url END,
         generation_state_json = ?, updated_at = ?
         WHERE id = ? AND status != 'ready'`,
      ).run(
        retainedCredits,
        firstThumb?.image_url ?? '',
        firstThumb?.image_url ?? '',
        JSON.stringify(nextState),
        now,
        job.project_id,
      );

      const settledRow = db
        .prepare("SELECT id FROM credit_ledger WHERE project_id = ? AND job_id = ? AND reason IN ('settle', 'refund') LIMIT 1")
        .get(job.project_id, job.job_id);
      if (!settledRow) {
        const bal = getUserCreditBalance(job.user_id).total;
        db.prepare(
          `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
           VALUES (?, ?, 0, 'settle', ?, ?, ?, ?, ?)`,
        ).run(
          crypto.randomUUID(),
          job.user_id,
          job.project_id,
          job.job_id,
          bal,
          JSON.stringify({ reason: 'user_stopped_on_restart' }),
          now,
        );
      }
    }

    db.prepare(
      `UPDATE jobs SET status = 'stopped', current_step = 'stopped', message_key = 'pipeline.step_stopped',
       error_key = NULL, error = NULL, updated_at = ? WHERE id = ? AND status = 'stopping'`,
    ).run(now, job.job_id);
    db.prepare(
      `INSERT INTO job_events (id, job_id, step, message_key, status, created_at)
       VALUES (?, ?, 'stopped', 'pipeline.step_stopped', 'stopped', ?)`,
    ).run(crypto.randomUUID(), job.job_id, now);
  });

  tx();
}

/**
 * Resumes interrupted 'queued' / 'running' background jobs on server startup without discarding
 * finished scenes/segments or double-charging credits.
 * Explicitly ignores 'stopped' jobs and finalizes any in-flight 'stopping' jobs as 'stopped'.
 * Video projects refund unsubmitted clips immediately & idempotently; classic reels keep prior behavior.
 */
export function resumePendingJobsOnStartup(handlers?: JobResumeHandlers): number {
  const stoppingJobs = db
    .prepare(
      `SELECT j.id as job_id, j.project_id, COALESCE(NULLIF(j.type, ''), j.kind) as job_type,
              p.project_kind, p.user_id, p.credits_quoted, p.credits_final, p.status as project_status,
              p.generation_state_json
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       WHERE j.status = 'stopping'
       ORDER BY j.created_at ASC`,
    )
    .all() as Array<{
      job_id: string;
      project_id: string;
      job_type: string;
      project_kind: string | null;
      user_id: string;
      credits_quoted: number;
      credits_final: number;
      project_status: string;
      generation_state_json: string | null;
    }>;

  for (const sj of stoppingJobs) {
    try {
      finalizeInterruptedStoppingJob(sj);
    } catch (err) {
      console.error(`[startup] failed finalizing stopping job ${sj.job_id}:`, err);
    }
  }

  const stuckJobs = db
    .prepare(
      `SELECT j.id as job_id, j.project_id, COALESCE(NULLIF(j.type, ''), j.kind) as job_type,
              j.attempts, j.meta_json, p.user_id, p.credits_quoted
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       WHERE j.status IN ('queued', 'running')
       ORDER BY j.created_at ASC`
    )
    .all() as Array<{
      job_id: string;
      project_id: string;
      job_type: string;
      attempts: number;
      meta_json: string;
      user_id: string;
      credits_quoted: number;
    }>;

  if (stuckJobs.length === 0) return 0;

  const now = new Date().toISOString();
  let resumed = 0;

  for (const job of stuckJobs) {
    const jobType = job.job_type === 'render_video' ? 'render_video' : 'generate_reel';
    const handler = handlers?.[jobType];

    if (job.attempts >= MAX_RESUME_ATTEMPTS || !handler) {
      failAndRefundAbandonedJob({
        job,
        reasonKey: 'pipeline.errorServerRestart',
        ledgerReason: 'server_restart_max_attempts',
        handlers,
      });
      continue;
    }

    db.prepare(
      `UPDATE jobs SET status = 'queued', attempts = attempts + 1, last_heartbeat_at = ?, updated_at = ? WHERE id = ?`
    ).run(now, now, job.job_id);
    db.prepare(
      `INSERT INTO job_events (id, job_id, step, message_key, status, created_at)
       VALUES (?, ?, 'resume', 'pipeline.step_resuming', 'running', ?)`
    ).run(crypto.randomUUID(), job.job_id, now);

    resumed += 1;
    setImmediate(() => {
      void handler(job.project_id, job.job_id);
    });
  }

  console.log(`[startup] resumed ${resumed} interrupted background job(s).`);
  return resumed;
}

/**
 * Checks for running/queued jobs whose heartbeat has not updated for more than staleThresholdMs
 * (default 5 minutes). Releases any stalled in-memory lock and retries pending scenes cleanly,
 * or refunds credits permanently once MAX_RESUME_ATTEMPTS is reached.
 */
export function checkStaleJobHeartbeats(
  handlers?: JobResumeHandlers,
  staleThresholdMs = HEARTBEAT_STALE_MS,
): { retried: number; refunded: number } {
  const cutoffIso = new Date(Date.now() - staleThresholdMs).toISOString();
  const staleJobs = db
    .prepare(
      `SELECT j.id as job_id, j.project_id, COALESCE(NULLIF(j.type, ''), j.kind) as job_type,
              j.attempts, j.meta_json, COALESCE(j.last_heartbeat_at, j.updated_at, j.created_at) as last_hb,
              p.user_id, p.credits_quoted
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       WHERE j.status IN ('queued', 'running')
         AND COALESCE(j.last_heartbeat_at, j.updated_at, j.created_at) < ?
       ORDER BY j.created_at ASC`,
    )
    .all(cutoffIso) as Array<{
      job_id: string;
      project_id: string;
      job_type: string;
      attempts: number;
      meta_json: string;
      last_hb: string;
      user_id: string;
      credits_quoted: number;
    }>;

  if (staleJobs.length === 0) return { retried: 0, refunded: 0 };

  const now = new Date().toISOString();
  let retried = 0;
  let refunded = 0;

  for (const job of staleJobs) {
    const jobType = job.job_type === 'render_video' ? 'render_video' : 'generate_reel';
    const handler = handlers?.[jobType];

    handlers?.releaseStaleLock?.(job.job_id, jobType);

    if (job.attempts >= MAX_RESUME_ATTEMPTS || !handler) {
      failAndRefundAbandonedJob({
        job,
        reasonKey: jobType === 'render_video' ? 'reel.renderFailed' : 'pipeline.errorHeartbeatTimeout',
        ledgerReason: 'heartbeat_timeout_max_attempts',
        handlers,
      });
      refunded += 1;
      console.warn(`[heartbeat] job ${job.job_id} stalled repeatedly (${job.attempts} attempts); failed & refunded.`);
      continue;
    }

    // Reset failed scenes/clips back to pending so the retry pass attempts them again cleanly
    // (preserving fal_job_handle for queued/processing video_clips so resume polls instead of re-submitting).
    if (jobType === 'generate_reel') {
      db.prepare("UPDATE scenes SET status = 'pending' WHERE project_id = ? AND status = 'failed'").run(
        job.project_id,
      );
      db.prepare("UPDATE scenes SET voice_status = 'pending' WHERE project_id = ? AND voice_status = 'failed'").run(
        job.project_id,
      );
      db.prepare(
        "UPDATE video_clips SET status = 'pending', updated_at = ? WHERE project_id = ? AND status = 'failed' AND (fal_job_handle IS NULL OR fal_job_handle = '')",
      ).run(now, job.project_id);
      db.prepare(
        "UPDATE video_scenes SET status = 'pending', updated_at = ? WHERE project_id = ? AND status = 'failed'",
      ).run(now, job.project_id);
      db.prepare(
        "UPDATE video_scenes SET voice_status = 'pending', updated_at = ? WHERE project_id = ? AND voice_status = 'failed'",
      ).run(now, job.project_id);
    }

    db.prepare(
      `UPDATE jobs SET status = 'queued', attempts = attempts + 1, last_heartbeat_at = ?, updated_at = ? WHERE id = ?`,
    ).run(now, now, job.job_id);
    db.prepare(
      `INSERT INTO job_events (id, job_id, step, message_key, status, created_at)
       VALUES (?, ?, 'resume', 'pipeline.step_resuming', 'running', ?)`,
    ).run(crypto.randomUUID(), job.job_id, now);

    retried += 1;
    console.warn(
      `[heartbeat] job ${job.job_id} silent since ${job.last_hb}; resuming attempt ${job.attempts + 1}/${MAX_RESUME_ATTEMPTS}`,
    );
    setImmediate(() => {
      void handler(job.project_id, job.job_id);
    });
  }

  return { retried, refunded };
}

export function startJobHeartbeatWatchdog(
  handlers: JobResumeHandlers,
  intervalMs = 60_000,
  staleThresholdMs = HEARTBEAT_STALE_MS,
): () => void {
  const timer = setInterval(() => {
    try {
      checkStaleJobHeartbeats(handlers, staleThresholdMs);
    } catch (err) {
      console.error('[heartbeat] watchdog check failed:', err);
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  return () => clearInterval(timer);
}

export function recoverStuckJobsOnStartup(): number {
  return resumePendingJobsOnStartup();
}

export interface VideoCostLedgerRow {
  id: string;
  project_id: string;
  user_id: string;
  tier: VideoTier | string;
  model: string;
  kind: string;
  billed_seconds: number;
  estimated_wholesale_usd: number;
  credits_charged: number;
  credits_refunded: number;
  status: string;
  created_at: string;
}

export interface VideoCostLedgerSummary {
  total_entries: number;
  total_billed_seconds: number;
  total_wholesale_usd: number;
  total_credits_charged: number;
  total_credits_refunded: number;
  net_credits: number;
  total_revenue_xaf: number;
  total_cost_xaf: number;
  net_margin_xaf: number;
  margin_pct: number;
  by_tier: Array<{
    tier: string;
    entries: number;
    billed_seconds: number;
    wholesale_usd: number;
    credits_charged: number;
    credits_refunded: number;
  }>;
  by_kind: Array<{
    kind: string;
    entries: number;
    billed_seconds: number;
    wholesale_usd: number;
    credits_charged: number;
    credits_refunded: number;
  }>;
}

export function getVideoPricingSettings(): VideoPricingSettings {
  const rows = db.prepare('SELECT key, value FROM app_settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return parseVideoPricingSettingsFromMap(map);
}

export function isVideoEnabled(): boolean {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'video_enabled'")
    .get() as { value: string } | undefined;
  return row?.value === 'true';
}

export function isPremiumVoiceEnabled(): boolean {
  const settings = getVideoPricingSettings();
  return Boolean(settings.premium_voice_enabled && settings.premium_voice_terms_confirmed);
}

export function isSfxEnabled(): boolean {
  const settings = getVideoPricingSettings();
  return Boolean(settings.sfx_enabled);
}

export function getPremiumVoices(): PremiumVoiceEntry[] {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'premium_voices'")
    .get() as { value: string } | undefined;
  return parsePremiumVoicesJson(row?.value);
}

export function getEnabledPremiumVoices(): PremiumVoiceEntry[] {
  return getPremiumVoices().filter((v) => v.enabled);
}

export function getPremiumVoiceById(id: string | null | undefined): PremiumVoiceEntry | undefined {
  if (!id || !id.trim()) return undefined;
  return getPremiumVoices().find((v) => v.id === id.trim());
}

export function getCurrentYearMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function recordVideoCostLedgerEntry(params: {
  id?: string;
  project_id: string;
  user_id: string;
  tier: VideoTier | string;
  model: string;
  kind: string;
  billed_seconds: number;
  estimated_wholesale_usd: number;
  credits_charged: number;
  credits_refunded?: number;
  status?: string;
  created_at?: string;
}): VideoCostLedgerRow {
  const row: VideoCostLedgerRow = {
    id: params.id ?? crypto.randomUUID(),
    project_id: params.project_id,
    user_id: params.user_id,
    tier: params.tier,
    model: params.model,
    kind: params.kind,
    billed_seconds: Math.max(0, Math.round(params.billed_seconds)),
    estimated_wholesale_usd: Number(Math.max(0, params.estimated_wholesale_usd).toFixed(6)),
    credits_charged: Math.max(0, Math.round(params.credits_charged)),
    credits_refunded: Math.max(0, Math.round(params.credits_refunded ?? 0)),
    status: params.status ?? 'recorded',
    created_at: params.created_at ?? new Date().toISOString(),
  };

  db.prepare(
    `INSERT INTO video_cost_ledger (
      id, project_id, user_id, tier, model, kind,
      billed_seconds, estimated_wholesale_usd, credits_charged, credits_refunded, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.project_id,
    row.user_id,
    row.tier,
    row.model,
    row.kind,
    row.billed_seconds,
    row.estimated_wholesale_usd,
    row.credits_charged,
    row.credits_refunded,
    row.status,
    row.created_at,
  );
  return row;
}

export function updateVideoCostLedgerEntry(
  id: string,
  patch: Partial<{ credits_refunded: number; status: string; estimated_wholesale_usd: number }>,
): void {
  const fields: string[] = [];
  const vals: unknown[] = [];
  if (patch.credits_refunded !== undefined) {
    fields.push('credits_refunded = ?');
    vals.push(Math.max(0, Math.round(patch.credits_refunded)));
  }
  if (patch.status !== undefined) {
    fields.push('status = ?');
    vals.push(patch.status);
  }
  if (patch.estimated_wholesale_usd !== undefined) {
    fields.push('estimated_wholesale_usd = ?');
    vals.push(Number(Math.max(0, patch.estimated_wholesale_usd).toFixed(6)));
  }
  if (fields.length === 0) return;
  vals.push(id);
  db.prepare(`UPDATE video_cost_ledger SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
}

export function listVideoCostLedger(filters?: {
  projectId?: string;
  userId?: string;
  status?: string;
  limit?: number;
}): VideoCostLedgerRow[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filters?.projectId) {
    clauses.push('project_id = ?');
    params.push(filters.projectId);
  }
  if (filters?.userId) {
    clauses.push('user_id = ?');
    params.push(filters.userId);
  }
  if (filters?.status) {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(500, Math.max(1, Math.round(filters?.limit ?? 100)));
  params.push(limit);

  return db
    .prepare(
      `SELECT id, project_id, user_id, tier, model, kind, billed_seconds,
              estimated_wholesale_usd, credits_charged, credits_refunded, status, created_at
       FROM video_cost_ledger
       ${whereSql}
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(...params) as VideoCostLedgerRow[];
}

export function getVideoCostLedgerSummary(): VideoCostLedgerSummary {
  const settings = getVideoPricingSettings();
  const agg = db
    .prepare(
      `SELECT COUNT(*) as total_entries,
              COALESCE(SUM(billed_seconds), 0) as total_billed_seconds,
              COALESCE(SUM(estimated_wholesale_usd), 0) as total_wholesale_usd,
              COALESCE(SUM(credits_charged), 0) as total_credits_charged,
              COALESCE(SUM(credits_refunded), 0) as total_credits_refunded
       FROM video_cost_ledger
       WHERE status != 'refunded' AND status != 'cancelled'`,
    )
    .get() as {
      total_entries: number;
      total_billed_seconds: number;
      total_wholesale_usd: number;
      total_credits_charged: number;
      total_credits_refunded: number;
    };

  const refundedTotalRow = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN status IN ('refunded', 'cancelled') THEN credits_charged ELSE credits_refunded END), 0) as all_refunded
       FROM video_cost_ledger`,
    )
    .get() as { all_refunded: number };

  const byTier = db
    .prepare(
      `SELECT tier,
              COUNT(*) as entries,
              COALESCE(SUM(billed_seconds), 0) as billed_seconds,
              COALESCE(SUM(estimated_wholesale_usd), 0) as wholesale_usd,
              COALESCE(SUM(credits_charged), 0) as credits_charged,
              COALESCE(SUM(credits_refunded), 0) as credits_refunded
       FROM video_cost_ledger
       WHERE status != 'refunded' AND status != 'cancelled'
       GROUP BY tier
       ORDER BY credits_charged DESC`,
    )
    .all() as Array<{
      tier: string;
      entries: number;
      billed_seconds: number;
      wholesale_usd: number;
      credits_charged: number;
      credits_refunded: number;
    }>;

  const byKind = db
    .prepare(
      `SELECT kind,
              COUNT(*) as entries,
              COALESCE(SUM(billed_seconds), 0) as billed_seconds,
              COALESCE(SUM(estimated_wholesale_usd), 0) as wholesale_usd,
              COALESCE(SUM(credits_charged), 0) as credits_charged,
              COALESCE(SUM(credits_refunded), 0) as credits_refunded
       FROM video_cost_ledger
       WHERE status != 'refunded' AND status != 'cancelled'
       GROUP BY kind
       ORDER BY credits_charged DESC`,
    )
    .all() as Array<{
      kind: string;
      entries: number;
      billed_seconds: number;
      wholesale_usd: number;
      credits_charged: number;
      credits_refunded: number;
    }>;

  const netCredits = Math.max(0, agg.total_credits_charged - agg.total_credits_refunded);
  const totalRevenueXaf = Math.round(netCredits * settings.credit_value_xaf);
  const totalCostXaf = Math.round(agg.total_wholesale_usd * settings.usd_to_xaf);
  const netMarginXaf = totalRevenueXaf - totalCostXaf;
  const marginPct =
    totalRevenueXaf > 0 ? Number(((netMarginXaf / totalRevenueXaf) * 100).toFixed(1)) : 0;

  return {
    total_entries: agg.total_entries,
    total_billed_seconds: agg.total_billed_seconds,
    total_wholesale_usd: Number(agg.total_wholesale_usd.toFixed(4)),
    total_credits_charged: agg.total_credits_charged,
    total_credits_refunded: refundedTotalRow.all_refunded,
    net_credits: netCredits,
    total_revenue_xaf: totalRevenueXaf,
    total_cost_xaf: totalCostXaf,
    net_margin_xaf: netMarginXaf,
    margin_pct: marginPct,
    by_tier: byTier.map((row) => ({
      ...row,
      wholesale_usd: Number(row.wholesale_usd.toFixed(4)),
    })),
    by_kind: byKind.map((row) => ({
      ...row,
      wholesale_usd: Number(row.wholesale_usd.toFixed(4)),
    })),
  };
}

export interface SfxCacheRow {
  cache_key: string;
  prompt: string;
  duration_seconds: number;
  storage_ref: string;
  duration_ms: number;
  model: string;
  created_at: string;
  last_used_at: string;
}

export function getCachedSfxEntry(cacheKey: string): SfxCacheRow | undefined {
  const row = db
    .prepare('SELECT * FROM sfx_cache WHERE cache_key = ?')
    .get(cacheKey) as SfxCacheRow | undefined;
  if (row) {
    db.prepare('UPDATE sfx_cache SET last_used_at = ? WHERE cache_key = ?').run(
      new Date().toISOString(),
      cacheKey,
    );
  }
  return row;
}

export function saveCachedSfxEntry(params: {
  cacheKey: string;
  prompt: string;
  durationSeconds: number;
  storageRef: string;
  durationMs: number;
  model?: string;
}): SfxCacheRow {
  const now = new Date().toISOString();
  const row: SfxCacheRow = {
    cache_key: params.cacheKey,
    prompt: params.prompt,
    duration_seconds: params.durationSeconds,
    storage_ref: params.storageRef,
    duration_ms: Math.max(0, Math.round(params.durationMs)),
    model: params.model ?? 'fal-ai/elevenlabs/sound-effects/v2',
    created_at: now,
    last_used_at: now,
  };
  db.prepare(
    `INSERT INTO sfx_cache (cache_key, prompt, duration_seconds, storage_ref, duration_ms, model, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       storage_ref = excluded.storage_ref,
       duration_ms = excluded.duration_ms,
       last_used_at = excluded.last_used_at`,
  ).run(
    row.cache_key,
    row.prompt,
    row.duration_seconds,
    row.storage_ref,
    row.duration_ms,
    row.model,
    row.created_at,
    row.last_used_at,
  );
  return row;
}

export interface VoiceFeedbackRow {
  id: string;
  user_id: string;
  project_id: string | null;
  voice_id: string;
  voice_provider: VoiceProvider;
  language: string;
  rating: 'up' | 'down';
  comment: string;
  created_at: string;
}

export function insertVoiceFeedback(params: {
  userId: string;
  projectId?: string | null;
  voiceId: string;
  voiceProvider: VoiceProvider;
  language: string;
  rating: 'up' | 'down';
  comment?: string;
}): VoiceFeedbackRow {
  const row: VoiceFeedbackRow = {
    id: crypto.randomUUID(),
    user_id: params.userId,
    project_id: params.projectId ?? null,
    voice_id: params.voiceId,
    voice_provider: params.voiceProvider,
    language: params.language,
    rating: params.rating,
    comment: String(params.comment ?? '').trim().slice(0, 500),
    created_at: new Date().toISOString(),
  };
  db.prepare(
    `INSERT INTO voice_feedback (id, user_id, project_id, voice_id, voice_provider, language, rating, comment, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.user_id,
    row.project_id,
    row.voice_id,
    row.voice_provider,
    row.language,
    row.rating,
    row.comment,
    row.created_at,
  );
  return row;
}

export function getFreeBudgetRemainingUsd(monthKey = getCurrentYearMonth()): {
  month_key: string;
  monthly_budget_usd: number;
  used_usd: number;
  remaining_usd: number;
} {
  const settings = getVideoPricingSettings();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(estimated_usd), 0) as used_usd
       FROM video_free_usage
       WHERE month_key = ?`,
    )
    .get(monthKey) as { used_usd: number };
  const budget = Math.max(0, settings.video_free_monthly_budget_usd);
  const used = Math.max(0, Number(row?.used_usd ?? 0));
  const remaining = Math.max(0, Number((budget - used).toFixed(4)));
  return {
    month_key: monthKey,
    monthly_budget_usd: budget,
    used_usd: Number(used.toFixed(4)),
    remaining_usd: remaining,
  };
}

export function canUseFreeVideo(
  userId: string,
  estimatedClipUsd = 0,
  monthKey = getCurrentYearMonth(),
): {
  allowed: boolean;
  reason: 'video_disabled' | 'monthly_user_limit' | 'monthly_budget_exhausted' | null;
  clips_used: number;
  clips_limit: number;
  max_clip_seconds: number;
  budget_remaining_usd: number;
} {
  const settings = getVideoPricingSettings();
  const usageRow = db
    .prepare(
      `SELECT clips_used, estimated_usd
       FROM video_free_usage
       WHERE user_id = ? AND month_key = ?`,
    )
    .get(userId, monthKey) as { clips_used: number; estimated_usd: number } | undefined;

  const clipsUsed = Math.max(0, Number(usageRow?.clips_used ?? 0));
  const clipsLimit = Math.max(0, settings.video_free_clips_per_account_month);
  const budgetInfo = getFreeBudgetRemainingUsd(monthKey);
  const neededUsd = Math.max(0, estimatedClipUsd);

  if (!settings.video_enabled) {
    return {
      allowed: false,
      reason: 'video_disabled',
      clips_used: clipsUsed,
      clips_limit: clipsLimit,
      max_clip_seconds: settings.video_free_clip_seconds,
      budget_remaining_usd: budgetInfo.remaining_usd,
    };
  }
  if (clipsUsed >= clipsLimit) {
    return {
      allowed: false,
      reason: 'monthly_user_limit',
      clips_used: clipsUsed,
      clips_limit: clipsLimit,
      max_clip_seconds: settings.video_free_clip_seconds,
      budget_remaining_usd: budgetInfo.remaining_usd,
    };
  }
  if (budgetInfo.remaining_usd <= 0 || budgetInfo.remaining_usd < neededUsd) {
    return {
      allowed: false,
      reason: 'monthly_budget_exhausted',
      clips_used: clipsUsed,
      clips_limit: clipsLimit,
      max_clip_seconds: settings.video_free_clip_seconds,
      budget_remaining_usd: budgetInfo.remaining_usd,
    };
  }
  return {
    allowed: true,
    reason: null,
    clips_used: clipsUsed,
    clips_limit: clipsLimit,
    max_clip_seconds: settings.video_free_clip_seconds,
    budget_remaining_usd: budgetInfo.remaining_usd,
  };
}

export function recordFreeVideoUsage(
  userId: string,
  clipsIncrement: number,
  estimatedUsdDelta: number,
  monthKey = getCurrentYearMonth(),
): { clips_used: number; estimated_usd: number } {
  const safeClips = Math.max(0, Math.round(clipsIncrement));
  const safeUsd = Math.max(0, estimatedUsdDelta);
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO video_free_usage (id, user_id, month_key, clips_used, estimated_usd, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, month_key) DO UPDATE SET
       clips_used = clips_used + excluded.clips_used,
       estimated_usd = estimated_usd + excluded.estimated_usd,
       updated_at = excluded.updated_at`,
  ).run(crypto.randomUUID(), userId, monthKey, safeClips, safeUsd, now);

  const row = db
    .prepare('SELECT clips_used, estimated_usd FROM video_free_usage WHERE user_id = ? AND month_key = ?')
    .get(userId, monthKey) as { clips_used: number; estimated_usd: number };
  return {
    clips_used: row.clips_used,
    estimated_usd: Number(row.estimated_usd.toFixed(4)),
  };
}

export type VideoClipStatus = 'pending' | 'queued' | 'processing' | 'ready' | 'failed' | 'stopped';

export interface VideoClipRow {
  id: string;
  project_id: string;
  scene_id: string | null;
  clip_index: number;
  scene_index: number;
  kind: 'generate' | 'extend';
  tier: VideoTier;
  model: string;
  prompt: string;
  sfx_prompt: string;
  scene_narration: string;
  features_character: number;
  used_last_frame_seed: number;
  source_image_ref: string | null;
  source_clip_id: string | null;
  requested_seconds: number;
  billed_seconds: number;
  status: VideoClipStatus;
  fal_request_id: string | null;
  fal_job_handle: string | null;
  storage_ref: string | null;
  actual_duration_s: number;
  extend_includes_source: number;
  attempts: number;
  last_error: string | null;
  estimated_wholesale_usd: number;
  credits_charged: number;
  credits_refunded: number;
  created_at: string;
  updated_at: string;
}

export function insertVideoClipRow(params: {
  id?: string;
  project_id: string;
  scene_id?: string | null;
  clip_index: number;
  scene_index: number;
  kind: 'generate' | 'extend';
  tier: VideoTier;
  model: string;
  prompt: string;
  sfx_prompt?: string;
  scene_narration?: string;
  features_character?: number;
  used_last_frame_seed?: number;
  source_image_ref?: string | null;
  source_clip_id?: string | null;
  requested_seconds: number;
  billed_seconds: number;
  status?: VideoClipStatus;
  credits_charged?: number;
  estimated_wholesale_usd?: number;
}): VideoClipRow {
  const now = new Date().toISOString();
  const row: VideoClipRow = {
    id: params.id ?? crypto.randomUUID(),
    project_id: params.project_id,
    scene_id: params.scene_id ?? null,
    clip_index: params.clip_index,
    scene_index: params.scene_index,
    kind: params.kind,
    tier: params.tier,
    model: params.model,
    prompt: params.prompt,
    sfx_prompt: params.sfx_prompt ?? '',
    scene_narration: params.scene_narration ?? '',
    features_character: params.features_character ? 1 : 0,
    used_last_frame_seed: params.used_last_frame_seed ? 1 : 0,
    source_image_ref: params.source_image_ref ?? null,
    source_clip_id: params.source_clip_id ?? null,
    requested_seconds: Math.max(1, Math.round(params.requested_seconds)),
    billed_seconds: Math.max(1, Math.round(params.billed_seconds)),
    status: params.status ?? 'pending',
    fal_request_id: null,
    fal_job_handle: null,
    storage_ref: null,
    actual_duration_s: 0,
    extend_includes_source: 0,
    attempts: 0,
    last_error: null,
    estimated_wholesale_usd: Number((params.estimated_wholesale_usd ?? 0).toFixed(6)),
    credits_charged: Math.max(0, Math.round(params.credits_charged ?? 0)),
    credits_refunded: 0,
    created_at: now,
    updated_at: now,
  };

  db.prepare(
    `INSERT INTO video_clips (
      id, project_id, scene_id, clip_index, scene_index, kind, tier, model, prompt,
      sfx_prompt, scene_narration, features_character, used_last_frame_seed,
      source_image_ref, source_clip_id, requested_seconds, billed_seconds,
      status, fal_request_id, fal_job_handle, storage_ref, actual_duration_s,
      extend_includes_source, attempts, last_error, estimated_wholesale_usd,
      credits_charged, credits_refunded, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.project_id,
    row.scene_id,
    row.clip_index,
    row.scene_index,
    row.kind,
    row.tier,
    row.model,
    row.prompt,
    row.sfx_prompt,
    row.scene_narration,
    row.features_character,
    row.used_last_frame_seed,
    row.source_image_ref,
    row.source_clip_id,
    row.requested_seconds,
    row.billed_seconds,
    row.status,
    row.fal_request_id,
    row.fal_job_handle,
    row.storage_ref,
    row.actual_duration_s,
    row.extend_includes_source,
    row.attempts,
    row.last_error,
    row.estimated_wholesale_usd,
    row.credits_charged,
    row.credits_refunded,
    row.created_at,
    row.updated_at,
  );
  return row;
}

export function listVideoClipsForProject(projectId: string): VideoClipRow[] {
  return db
    .prepare('SELECT * FROM video_clips WHERE project_id = ? ORDER BY clip_index ASC')
    .all(projectId) as VideoClipRow[];
}

export function getVideoClipByIndex(projectId: string, clipIndex: number): VideoClipRow | undefined {
  return db
    .prepare('SELECT * FROM video_clips WHERE project_id = ? AND clip_index = ? LIMIT 1')
    .get(projectId, clipIndex) as VideoClipRow | undefined;
}

export function updateVideoClipRow(
  clipId: string,
  patch: Partial<{
    scene_id: string | null;
    model: string;
    prompt: string;
    sfx_prompt: string;
    scene_narration: string;
    features_character: number;
    used_last_frame_seed: number;
    source_image_ref: string | null;
    source_clip_id: string | null;
    requested_seconds: number;
    billed_seconds: number;
    status: VideoClipStatus;
    fal_request_id: string | null;
    fal_job_handle: string | null;
    storage_ref: string | null;
    actual_duration_s: number;
    extend_includes_source: number;
    attempts: number;
    last_error: string | null;
    estimated_wholesale_usd: number;
    credits_charged: number;
    credits_refunded: number;
  }>,
): void {
  const entries: Array<[string, unknown]> = [];
  if (patch.scene_id !== undefined) entries.push(['scene_id', patch.scene_id]);
  if (patch.model !== undefined) entries.push(['model', patch.model]);
  if (patch.prompt !== undefined) entries.push(['prompt', patch.prompt]);
  if (patch.sfx_prompt !== undefined) entries.push(['sfx_prompt', patch.sfx_prompt]);
  if (patch.scene_narration !== undefined) entries.push(['scene_narration', patch.scene_narration]);
  if (patch.features_character !== undefined) {
    entries.push(['features_character', patch.features_character]);
  }
  if (patch.used_last_frame_seed !== undefined) {
    entries.push(['used_last_frame_seed', patch.used_last_frame_seed]);
  }
  if (patch.source_image_ref !== undefined) entries.push(['source_image_ref', patch.source_image_ref]);
  if (patch.source_clip_id !== undefined) entries.push(['source_clip_id', patch.source_clip_id]);
  if (patch.requested_seconds !== undefined) {
    entries.push(['requested_seconds', Math.max(1, Math.round(patch.requested_seconds))]);
  }
  if (patch.billed_seconds !== undefined) {
    entries.push(['billed_seconds', Math.max(1, Math.round(patch.billed_seconds))]);
  }
  if (patch.status !== undefined) entries.push(['status', patch.status]);
  if (patch.fal_request_id !== undefined) entries.push(['fal_request_id', patch.fal_request_id]);
  if (patch.fal_job_handle !== undefined) entries.push(['fal_job_handle', patch.fal_job_handle]);
  if (patch.storage_ref !== undefined) entries.push(['storage_ref', patch.storage_ref]);
  if (patch.actual_duration_s !== undefined) entries.push(['actual_duration_s', patch.actual_duration_s]);
  if (patch.extend_includes_source !== undefined) {
    entries.push(['extend_includes_source', patch.extend_includes_source]);
  }
  if (patch.attempts !== undefined) entries.push(['attempts', patch.attempts]);
  if (patch.last_error !== undefined) entries.push(['last_error', patch.last_error]);
  if (patch.estimated_wholesale_usd !== undefined) {
    entries.push(['estimated_wholesale_usd', Number(patch.estimated_wholesale_usd.toFixed(6))]);
  }
  if (patch.credits_charged !== undefined) {
    entries.push(['credits_charged', Math.max(0, Math.round(patch.credits_charged))]);
  }
  if (patch.credits_refunded !== undefined) {
    entries.push(['credits_refunded', Math.max(0, Math.round(patch.credits_refunded))]);
  }
  if (entries.length === 0) return;

  entries.push(['updated_at', new Date().toISOString()]);
  const setSql = entries.map(([k]) => `${k} = ?`).join(', ');
  const values = entries.map(([, v]) => v);
  db.prepare(`UPDATE video_clips SET ${setSql} WHERE id = ?`).run(...values, clipId);
}

// ---------------------------------------------------------------------------
// Phase 4B-1 — Video Plans & Video Scenes
// ---------------------------------------------------------------------------

export interface VideoPlanRow {
  id: string;
  user_id: string;
  project_id: string | null;
  params_json: string;
  plan_json: string;
  status: VideoPlanStatus;
  plan_cost_credits: number;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export function expireStaleVideoPlans(nowIso = new Date().toISOString()): number {
  const res = db
    .prepare(
      "UPDATE video_plans SET status = 'expired', updated_at = ? WHERE status = 'draft' AND expires_at <= ?",
    )
    .run(nowIso, nowIso);
  return Number(res.changes ?? 0);
}

export function getMonthlyVideoPlanCount(
  userId: string,
  monthKey = getCurrentYearMonth(),
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) as c
       FROM video_plans
       WHERE user_id = ? AND substr(created_at, 1, 7) = ? AND plan_cost_credits = 0`,
    )
    .get(userId, monthKey) as { c: number } | undefined;
  return Math.max(0, Number(row?.c ?? 0));
}

export function insertVideoPlanRow(params: {
  id?: string;
  user_id: string;
  project_id?: string | null;
  params_json: string;
  plan_json: string;
  status?: VideoPlanStatus;
  plan_cost_credits?: number;
  created_at?: string;
  expires_at?: string;
}): VideoPlanRow {
  const now = params.created_at ?? new Date().toISOString();
  const expiresAt =
    params.expires_at ?? new Date(Date.parse(now) + 24 * 60 * 60 * 1000).toISOString();
  const row: VideoPlanRow = {
    id: params.id ?? crypto.randomUUID(),
    user_id: params.user_id,
    project_id: params.project_id ?? null,
    params_json: params.params_json,
    plan_json: params.plan_json,
    status: params.status ?? 'draft',
    plan_cost_credits: Math.max(0, Math.round(params.plan_cost_credits ?? 0)),
    created_at: now,
    updated_at: now,
    expires_at: expiresAt,
  };
  db.prepare(
    `INSERT INTO video_plans (
      id, user_id, project_id, params_json, plan_json, status, plan_cost_credits, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.user_id,
    row.project_id,
    row.params_json,
    row.plan_json,
    row.status,
    row.plan_cost_credits,
    row.created_at,
    row.updated_at,
    row.expires_at,
  );
  return row;
}

export function getVideoPlanById(planId: string): VideoPlanRow | undefined {
  expireStaleVideoPlans();
  return db.prepare('SELECT * FROM video_plans WHERE id = ? LIMIT 1').get(planId) as
    | VideoPlanRow
    | undefined;
}

export function updateVideoPlanRow(
  planId: string,
  patch: Partial<{
    project_id: string | null;
    params_json: string;
    plan_json: string;
    status: VideoPlanStatus;
    plan_cost_credits: number;
    expires_at: string;
  }>,
): void {
  const entries: Array<[string, unknown]> = [];
  if (patch.project_id !== undefined) entries.push(['project_id', patch.project_id]);
  if (patch.params_json !== undefined) entries.push(['params_json', patch.params_json]);
  if (patch.plan_json !== undefined) entries.push(['plan_json', patch.plan_json]);
  if (patch.status !== undefined) entries.push(['status', patch.status]);
  if (patch.plan_cost_credits !== undefined) {
    entries.push(['plan_cost_credits', Math.max(0, Math.round(patch.plan_cost_credits))]);
  }
  if (patch.expires_at !== undefined) entries.push(['expires_at', patch.expires_at]);
  if (entries.length === 0) return;

  entries.push(['updated_at', new Date().toISOString()]);
  const setSql = entries.map(([k]) => `${k} = ?`).join(', ');
  const values = entries.map(([, v]) => v);
  db.prepare(`UPDATE video_plans SET ${setSql} WHERE id = ?`).run(...values, planId);
}

export type VideoSceneStatus = 'pending' | 'ready' | 'failed' | 'stopped';

export interface VideoSceneRow {
  id: string;
  project_id: string;
  scene_index: number;
  source_type: VideoSceneSourceType;
  prompt: string;
  narration_text: string;
  sfx_prompt: string;
  features_character: number;
  planned_seconds: number;
  image_ref: string | null;
  motion_preset: string;
  transition_preset: string;
  voice_audio_ref: string | null;
  voice_seconds: number;
  word_timings_json: string | null;
  voice_provider: VoiceProvider;
  voice_fallback_from: string | null;
  sfx_url: string | null;
  sfx_duration_ms: number;
  sfx_error: string | null;
  duration_mismatch: number;
  credits_charged: number;
  credits_refunded: number;
  image_credits: number;
  image_refunded: number;
  sfx_credits: number;
  sfx_refunded: number;
  estimated_wholesale_usd: number;
  status: VideoSceneStatus;
  voice_status: VideoSceneStatus;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export function insertVideoSceneRow(params: {
  id?: string;
  project_id: string;
  scene_index: number;
  source_type?: VideoSceneSourceType;
  prompt: string;
  narration_text?: string;
  sfx_prompt?: string;
  features_character?: number | boolean;
  planned_seconds?: number;
  image_ref?: string | null;
  motion_preset?: string;
  transition_preset?: string;
  voice_audio_ref?: string | null;
  voice_seconds?: number;
  word_timings_json?: string | null;
  voice_provider?: VoiceProvider;
  voice_fallback_from?: string | null;
  sfx_url?: string | null;
  sfx_duration_ms?: number;
  sfx_error?: string | null;
  duration_mismatch?: number | boolean;
  credits_charged?: number;
  credits_refunded?: number;
  image_credits?: number;
  image_refunded?: number;
  sfx_credits?: number;
  sfx_refunded?: number;
  estimated_wholesale_usd?: number;
  status?: VideoSceneStatus;
  voice_status?: VideoSceneStatus;
  last_error?: string | null;
  created_at?: string;
}): VideoSceneRow {
  const now = params.created_at ?? new Date().toISOString();
  const row: VideoSceneRow = {
    id: params.id ?? crypto.randomUUID(),
    project_id: params.project_id,
    scene_index: Math.max(0, Math.round(params.scene_index)),
    source_type: params.source_type ?? 'ai_clip',
    prompt: params.prompt,
    narration_text: params.narration_text ?? '',
    sfx_prompt: params.sfx_prompt ?? '',
    features_character: params.features_character ? 1 : 0,
    planned_seconds: Math.max(1, Math.round(params.planned_seconds ?? 4)),
    image_ref: params.image_ref ?? null,
    motion_preset: params.motion_preset ?? 'slow_zoom_in',
    transition_preset: params.transition_preset ?? 'crossfade',
    voice_audio_ref: params.voice_audio_ref ?? null,
    voice_seconds: Number((params.voice_seconds ?? 0).toFixed(3)),
    word_timings_json: params.word_timings_json ?? null,
    voice_provider: params.voice_provider ?? 'gemini',
    voice_fallback_from: params.voice_fallback_from ?? null,
    sfx_url: params.sfx_url ?? null,
    sfx_duration_ms: Math.max(0, Math.round(params.sfx_duration_ms ?? 0)),
    sfx_error: params.sfx_error ?? null,
    duration_mismatch: params.duration_mismatch ? 1 : 0,
    credits_charged: Math.max(0, Math.round(params.credits_charged ?? 0)),
    credits_refunded: Math.max(0, Math.round(params.credits_refunded ?? 0)),
    image_credits: Math.max(0, Math.round(params.image_credits ?? 0)),
    image_refunded: Math.max(0, Math.round(params.image_refunded ?? 0)),
    sfx_credits: Math.max(0, Math.round(params.sfx_credits ?? 0)),
    sfx_refunded: Math.max(0, Math.round(params.sfx_refunded ?? 0)),
    estimated_wholesale_usd: Number((params.estimated_wholesale_usd ?? 0).toFixed(6)),
    status: params.status ?? 'pending',
    voice_status: params.voice_status ?? 'pending',
    last_error: params.last_error ?? null,
    created_at: now,
    updated_at: now,
  };

  db.prepare(
    `INSERT INTO video_scenes (
      id, project_id, scene_index, source_type, prompt, narration_text, sfx_prompt,
      features_character, planned_seconds, image_ref, motion_preset, transition_preset,
      voice_audio_ref, voice_seconds, word_timings_json,
      voice_provider, voice_fallback_from, sfx_url, sfx_duration_ms, sfx_error,
      duration_mismatch, credits_charged, credits_refunded,
      image_credits, image_refunded, sfx_credits, sfx_refunded,
      estimated_wholesale_usd, status, voice_status, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.project_id,
    row.scene_index,
    row.source_type,
    row.prompt,
    row.narration_text,
    row.sfx_prompt,
    row.features_character,
    row.planned_seconds,
    row.image_ref,
    row.motion_preset,
    row.transition_preset,
    row.voice_audio_ref,
    row.voice_seconds,
    row.word_timings_json,
    row.voice_provider,
    row.voice_fallback_from,
    row.sfx_url,
    row.sfx_duration_ms,
    row.sfx_error,
    row.duration_mismatch,
    row.credits_charged,
    row.credits_refunded,
    row.image_credits,
    row.image_refunded,
    row.sfx_credits,
    row.sfx_refunded,
    row.estimated_wholesale_usd,
    row.status,
    row.voice_status,
    row.last_error,
    row.created_at,
    row.updated_at,
  );
  return row;
}

export function listVideoScenesForProject(projectId: string): VideoSceneRow[] {
  return db
    .prepare('SELECT * FROM video_scenes WHERE project_id = ? ORDER BY scene_index ASC')
    .all(projectId) as VideoSceneRow[];
}

export function getVideoSceneById(sceneId: string): VideoSceneRow | undefined {
  return db.prepare('SELECT * FROM video_scenes WHERE id = ? LIMIT 1').get(sceneId) as
    | VideoSceneRow
    | undefined;
}

export function updateVideoSceneRow(
  sceneId: string,
  patch: Partial<{
    source_type: VideoSceneSourceType;
    prompt: string;
    narration_text: string;
    sfx_prompt: string;
    features_character: number | boolean;
    planned_seconds: number;
    image_ref: string | null;
    motion_preset: string;
    transition_preset: string;
    voice_audio_ref: string | null;
    voice_seconds: number;
    word_timings_json: string | null;
    voice_provider: VoiceProvider;
    voice_fallback_from: string | null;
    sfx_url: string | null;
    sfx_duration_ms: number;
    sfx_error: string | null;
    duration_mismatch: number | boolean;
    credits_charged: number;
    credits_refunded: number;
    image_credits: number;
    image_refunded: number;
    sfx_credits: number;
    sfx_refunded: number;
    estimated_wholesale_usd: number;
    status: VideoSceneStatus;
    voice_status: VideoSceneStatus;
    last_error: string | null;
  }>,
): void {
  const entries: Array<[string, unknown]> = [];
  if (patch.source_type !== undefined) entries.push(['source_type', patch.source_type]);
  if (patch.prompt !== undefined) entries.push(['prompt', patch.prompt]);
  if (patch.narration_text !== undefined) entries.push(['narration_text', patch.narration_text]);
  if (patch.sfx_prompt !== undefined) entries.push(['sfx_prompt', patch.sfx_prompt]);
  if (patch.features_character !== undefined) {
    entries.push(['features_character', patch.features_character ? 1 : 0]);
  }
  if (patch.planned_seconds !== undefined) {
    entries.push(['planned_seconds', Math.max(1, Math.round(patch.planned_seconds))]);
  }
  if (patch.image_ref !== undefined) entries.push(['image_ref', patch.image_ref]);
  if (patch.motion_preset !== undefined) entries.push(['motion_preset', patch.motion_preset]);
  if (patch.transition_preset !== undefined) {
    entries.push(['transition_preset', patch.transition_preset]);
  }
  if (patch.voice_audio_ref !== undefined) entries.push(['voice_audio_ref', patch.voice_audio_ref]);
  if (patch.voice_seconds !== undefined) {
    entries.push(['voice_seconds', Number(patch.voice_seconds.toFixed(3))]);
  }
  if (patch.word_timings_json !== undefined) {
    entries.push(['word_timings_json', patch.word_timings_json]);
  }
  if (patch.voice_provider !== undefined) entries.push(['voice_provider', patch.voice_provider]);
  if (patch.voice_fallback_from !== undefined) {
    entries.push(['voice_fallback_from', patch.voice_fallback_from]);
  }
  if (patch.sfx_url !== undefined) entries.push(['sfx_url', patch.sfx_url]);
  if (patch.sfx_duration_ms !== undefined) {
    entries.push(['sfx_duration_ms', Math.max(0, Math.round(patch.sfx_duration_ms))]);
  }
  if (patch.sfx_error !== undefined) entries.push(['sfx_error', patch.sfx_error]);
  if (patch.duration_mismatch !== undefined) {
    entries.push(['duration_mismatch', patch.duration_mismatch ? 1 : 0]);
  }
  if (patch.credits_charged !== undefined) {
    entries.push(['credits_charged', Math.max(0, Math.round(patch.credits_charged))]);
  }
  if (patch.credits_refunded !== undefined) {
    entries.push(['credits_refunded', Math.max(0, Math.round(patch.credits_refunded))]);
  }
  if (patch.image_credits !== undefined) {
    entries.push(['image_credits', Math.max(0, Math.round(patch.image_credits))]);
  }
  if (patch.image_refunded !== undefined) {
    entries.push(['image_refunded', Math.max(0, Math.round(patch.image_refunded))]);
  }
  if (patch.sfx_credits !== undefined) {
    entries.push(['sfx_credits', Math.max(0, Math.round(patch.sfx_credits))]);
  }
  if (patch.sfx_refunded !== undefined) {
    entries.push(['sfx_refunded', Math.max(0, Math.round(patch.sfx_refunded))]);
  }
  if (patch.estimated_wholesale_usd !== undefined) {
    entries.push(['estimated_wholesale_usd', Number(patch.estimated_wholesale_usd.toFixed(6))]);
  }
  if (patch.status !== undefined) entries.push(['status', patch.status]);
  if (patch.voice_status !== undefined) entries.push(['voice_status', patch.voice_status]);
  if (patch.last_error !== undefined) entries.push(['last_error', patch.last_error]);
  if (entries.length === 0) return;

  entries.push(['updated_at', new Date().toISOString()]);
  const setSql = entries.map(([k]) => `${k} = ?`).join(', ');
  const values = entries.map(([, v]) => v);
  db.prepare(`UPDATE video_scenes SET ${setSql} WHERE id = ?`).run(...values, sceneId);
}

/**
 * Idempotently migrates existing `video` projects' `video_clips` rows into `video_scenes`
 * without altering or removing any `video_clips` data, backfilling `video_clips.scene_id`.
 */
export function migrateExistingVideoClipsToScenes(): {
  migratedProjects: number;
  createdScenes: number;
  linkedClips: number;
} {
  const tx = db.transaction(() => {
    const candidateProjects = db
      .prepare(
        `SELECT DISTINCT vc.project_id
         FROM video_clips vc
         JOIN projects p ON p.id = vc.project_id
         WHERE p.project_kind = 'video'
           AND NOT EXISTS (SELECT 1 FROM video_scenes vs WHERE vs.project_id = vc.project_id)`,
      )
      .all() as Array<{ project_id: string }>;

    let migratedProjects = 0;
    let createdScenes = 0;
    let linkedClips = 0;

    for (const { project_id } of candidateProjects) {
      const clips = listVideoClipsForProject(project_id);
      if (clips.length === 0) continue;

      const byScene = new Map<number, VideoClipRow[]>();
      for (const c of clips) {
        const sIdx = Math.max(0, Number(c.scene_index ?? 0));
        const list = byScene.get(sIdx) ?? [];
        list.push(c);
        byScene.set(sIdx, list);
      }

      const sortedSceneIndexes = Array.from(byScene.keys()).sort((a, b) => a - b);
      for (const sIdx of sortedSceneIndexes) {
        const group = byScene.get(sIdx) ?? [];
        const primary = group[0];
        const plannedSeconds = Math.max(
          1,
          group.reduce(
            (sum, c) => sum + Math.max(1, Number(c.requested_seconds || c.billed_seconds || 4)),
            0,
          ),
        );
        const allReady = group.every((c) => c.status === 'ready');
        const anyFailed = group.some((c) => c.status === 'failed');
        const anyStopped = group.some((c) => c.status === 'stopped');
        const derivedStatus: VideoSceneStatus = allReady
          ? 'ready'
          : anyStopped
            ? 'stopped'
            : anyFailed
              ? 'failed'
              : 'pending';

        const insertedScene = insertVideoSceneRow({
          project_id,
          scene_index: sIdx,
          source_type: 'ai_clip',
          prompt: primary.prompt,
          narration_text: primary.scene_narration ?? '',
          sfx_prompt: primary.sfx_prompt ?? '',
          features_character: group.some((c) => Boolean(c.features_character)) ? 1 : 0,
          planned_seconds: plannedSeconds,
          status: derivedStatus,
          voice_status: 'ready',
          created_at: primary.created_at,
        });
        createdScenes += 1;

        for (const c of group) {
          db.prepare('UPDATE video_clips SET scene_id = ? WHERE id = ?').run(insertedScene.id, c.id);
          linkedClips += 1;
        }
      }
      migratedProjects += 1;
    }

    // Backfill scene_id on any video_clips rows whose project already has video_scenes
    const unlinkedClips = db
      .prepare(
        `SELECT vc.id as clip_id, vs.id as scene_id
         FROM video_clips vc
         JOIN video_scenes vs ON vs.project_id = vc.project_id AND vs.scene_index = vc.scene_index
         WHERE vc.scene_id IS NULL`,
      )
      .all() as Array<{ clip_id: string; scene_id: string }>;
    for (const u of unlinkedClips) {
      db.prepare('UPDATE video_clips SET scene_id = ? WHERE id = ?').run(u.scene_id, u.clip_id);
      linkedClips += 1;
    }

    return { migratedProjects, createdScenes, linkedClips };
  });

  return tx();
}

/**
 * Approved Decision 6:
 * Tracks monthly usage for POST /api/ai/enhance-prompt.
 * Free accounts are capped at enhance_prompt_free_monthly_cap (default 30/month); paid accounts are unlimited.
 */
export function getPromptEnhanceUsage(
  userId: string,
  accountTier: 'free' | 'paid',
  monthKey = getCurrentYearMonth(),
): {
  used: number;
  limit: number | null;
  remaining: number | null;
  allowed: boolean;
} {
  const settings = getVideoPricingSettings();
  const row = db
    .prepare('SELECT count FROM prompt_enhance_usage WHERE user_id = ? AND month_key = ?')
    .get(userId, monthKey) as { count: number } | undefined;
  const used = Math.max(0, Number(row?.count ?? 0));
  if (accountTier !== 'free') {
    return {
      used,
      limit: null,
      remaining: null,
      allowed: true,
    };
  }
  const cap = Math.max(0, Math.round(settings.enhance_prompt_free_monthly_cap));
  const remaining = Math.max(0, cap - used);
  return {
    used,
    limit: cap,
    remaining,
    allowed: used < cap,
  };
}

export function recordPromptEnhanceUsage(
  userId: string,
  monthKey = getCurrentYearMonth(),
): number {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO prompt_enhance_usage (id, user_id, month_key, count, updated_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(user_id, month_key) DO UPDATE SET
       count = count + 1,
       updated_at = excluded.updated_at`,
  ).run(crypto.randomUUID(), userId, monthKey, now);

  const row = db
    .prepare('SELECT count FROM prompt_enhance_usage WHERE user_id = ? AND month_key = ?')
    .get(userId, monthKey) as { count: number } | undefined;
  return Math.max(0, Number(row?.count ?? 1));
}

/**
 * Approved Decision 5 (+ Phase 4B-1 scene voice refund):
 * On Stop, immediately and idempotently refund every clip NOT yet submitted to fal
 * (no fal_job_handle and no fal_request_id, status !== 'ready') and every unready
 * narrated video_scene voice charge via refundCreditsToOriginalLots.
 * Clips/voices already submitted/synthesized stay charged.
 */
export function settleStoppedVideoProjectCredits(params: {
  projectId: string;
  userId: string;
  jobId?: string | null;
  reason?: string;
}): {
  refundedCredits: number;
  retainedCredits: number;
  refundedClipIndexes: number[];
} {
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    const project = db
      .prepare('SELECT id, user_id, status, is_free_watermarked, generation_state_json FROM projects WHERE id = ?')
      .get(params.projectId) as
      | {
          id: string;
          user_id: string;
          status: string;
          is_free_watermarked: number;
          generation_state_json: string | null;
        }
      | undefined;
    if (!project) {
      return { refundedCredits: 0, retainedCredits: 0, refundedClipIndexes: [] as number[] };
    }

    const clips = listVideoClipsForProject(params.projectId);
    const unsubmittedRefundable = clips.filter(
      (c) =>
        c.status !== 'ready' &&
        (!c.fal_job_handle || !c.fal_job_handle.trim()) &&
        (!c.fal_request_id || !c.fal_request_id.trim()) &&
        c.credits_charged > c.credits_refunded,
    );

    const scenes = listVideoScenesForProject(params.projectId);
    const unreadyVoiceScenes = scenes.filter(
      (s) => s.voice_status !== 'ready' && s.credits_charged > s.credits_refunded,
    );
    const unreadyAnimatedImageScenes = scenes.filter(
      (s) =>
        s.source_type === 'animated_image' &&
        s.status !== 'ready' &&
        !s.image_ref &&
        (s.image_credits ?? 0) > (s.image_refunded ?? 0),
    );
    const unreadySfxScenes = scenes.filter(
      (s) =>
        !s.sfx_url &&
        (s.sfx_credits ?? 0) > (s.sfx_refunded ?? 0),
    );

    const totalUnsubmittedClipCredits = project.is_free_watermarked
      ? 0
      : unsubmittedRefundable.reduce(
          (sum, c) => sum + Math.max(0, c.credits_charged - c.credits_refunded),
          0,
        );
    const totalUnreadyVoiceCredits = project.is_free_watermarked
      ? 0
      : unreadyVoiceScenes.reduce(
          (sum, s) => sum + Math.max(0, s.credits_charged - s.credits_refunded),
          0,
        );
    const totalUnreadyImageCredits = project.is_free_watermarked
      ? 0
      : unreadyAnimatedImageScenes.reduce(
          (sum, s) => sum + Math.max(0, (s.image_credits ?? 0) - (s.image_refunded ?? 0)),
          0,
        );
    const totalUnreadySfxCredits = project.is_free_watermarked
      ? 0
      : unreadySfxScenes.reduce(
          (sum, s) => sum + Math.max(0, (s.sfx_credits ?? 0) - (s.sfx_refunded ?? 0)),
          0,
        );
    const totalUnsubmittedCredits =
      totalUnsubmittedClipCredits +
      totalUnreadyVoiceCredits +
      totalUnreadyImageCredits +
      totalUnreadySfxCredits;

    let actualRefunded = 0;
    const refundedClipIndexes: number[] = [];

    if (totalUnsubmittedCredits > 0) {
      const refResult = refundCreditsToOriginalLots({
        userId: params.userId,
        amount: totalUnsubmittedCredits,
        projectId: params.projectId,
        jobId: params.jobId ?? null,
        meta: {
          reason: params.reason ?? 'user_stopped_video',
          unsubmitted_clips: unsubmittedRefundable.map((c) => c.clip_index),
          unready_voice_scenes: unreadyVoiceScenes.map((s) => s.scene_index),
          unready_image_scenes: unreadyAnimatedImageScenes.map((s) => s.scene_index),
          unready_sfx_scenes: unreadySfxScenes.map((s) => s.scene_index),
        },
      });
      actualRefunded = refResult.refunded;

      let remainingToMark = actualRefunded;
      for (const uc of unsubmittedRefundable) {
        const owed = Math.max(0, uc.credits_charged - uc.credits_refunded);
        if (owed > 0 && remainingToMark > 0) {
          const markAmt = Math.min(owed, remainingToMark);
          updateVideoClipRow(uc.id, {
            credits_refunded: uc.credits_refunded + markAmt,
          });
          remainingToMark -= markAmt;
          refundedClipIndexes.push(uc.clip_index);
        }
      }
      for (const vs of unreadyVoiceScenes) {
        const owed = Math.max(0, vs.credits_charged - vs.credits_refunded);
        if (owed > 0 && remainingToMark > 0) {
          const markAmt = Math.min(owed, remainingToMark);
          updateVideoSceneRow(vs.id, {
            credits_refunded: vs.credits_refunded + markAmt,
          });
          remainingToMark -= markAmt;
        }
      }
      for (const im of unreadyAnimatedImageScenes) {
        const owed = Math.max(0, (im.image_credits ?? 0) - (im.image_refunded ?? 0));
        if (owed > 0 && remainingToMark > 0) {
          const markAmt = Math.min(owed, remainingToMark);
          updateVideoSceneRow(im.id, {
            image_refunded: (im.image_refunded ?? 0) + markAmt,
          });
          remainingToMark -= markAmt;
        }
      }
      for (const sf of unreadySfxScenes) {
        const owed = Math.max(0, (sf.sfx_credits ?? 0) - (sf.sfx_refunded ?? 0));
        if (owed > 0 && remainingToMark > 0) {
          const markAmt = Math.min(owed, remainingToMark);
          updateVideoSceneRow(sf.id, {
            sfx_refunded: (sf.sfx_refunded ?? 0) + markAmt,
          });
          remainingToMark -= markAmt;
        }
      }
    }

    db.prepare(
      "UPDATE video_clips SET status = 'stopped', last_error = NULL, updated_at = ? WHERE project_id = ? AND status != 'ready'",
    ).run(now, params.projectId);
    db.prepare(
      "UPDATE video_scenes SET status = CASE WHEN status = 'ready' THEN 'ready' ELSE 'stopped' END, voice_status = CASE WHEN voice_status = 'ready' THEN 'ready' ELSE 'stopped' END, last_error = NULL, updated_at = ? WHERE project_id = ? AND (status != 'ready' OR voice_status != 'ready')",
    ).run(now, params.projectId);

    const refreshedClips = listVideoClipsForProject(params.projectId);
    const refreshedScenes = listVideoScenesForProject(params.projectId);
    const retainedCredits = project.is_free_watermarked
      ? 0
      : refreshedClips.reduce((sum, c) => sum + Math.max(0, c.credits_charged - c.credits_refunded), 0) +
        refreshedScenes.reduce(
          (sum, s) =>
            sum +
            Math.max(0, s.credits_charged - s.credits_refunded) +
            Math.max(0, (s.image_credits ?? 0) - (s.image_refunded ?? 0)) +
            Math.max(0, (s.sfx_credits ?? 0) - (s.sfx_refunded ?? 0)),
          0,
        );

    let nextState: Record<string, unknown> = {};
    try {
      nextState = project.generation_state_json ? JSON.parse(project.generation_state_json) : {};
    } catch {
      nextState = {};
    }
    nextState.creditsSettled = true;

    db.prepare(
      `UPDATE projects
       SET status = 'stopped_partial',
           credits_final = ?,
           generation_state_json = ?,
           updated_at = ?
       WHERE id = ? AND status != 'ready'`,
    ).run(retainedCredits, JSON.stringify(nextState), now, params.projectId);

    if (params.jobId) {
      if (actualRefunded === 0) {
        const existingSettleOrRefund = db
          .prepare(
            "SELECT id FROM credit_ledger WHERE project_id = ? AND job_id = ? AND reason IN ('settle', 'refund') LIMIT 1",
          )
          .get(params.projectId, params.jobId);
        if (!existingSettleOrRefund) {
          const bal = getUserCreditBalance(params.userId).total;
          db.prepare(
            `INSERT INTO credit_ledger (id, user_id, delta, reason, project_id, job_id, balance_after, meta_json, created_at)
             VALUES (?, ?, 0, 'settle', ?, ?, ?, ?, ?)`,
          ).run(
            crypto.randomUUID(),
            params.userId,
            params.projectId,
            params.jobId,
            bal,
            JSON.stringify({ reason: params.reason ?? 'user_stopped_video' }),
            now,
          );
        }
      }

      db.prepare(
        `UPDATE jobs
         SET status = 'stopped',
             current_step = 'stopped',
             message_key = 'pipeline.step_stopped',
             error_key = NULL,
             error = NULL,
             updated_at = ?
         WHERE id = ? AND status IN ('queued', 'running', 'stopping')`,
      ).run(now, params.jobId);

      db.prepare(
        `INSERT INTO job_events (id, job_id, step, message_key, status, created_at)
         VALUES (?, ?, 'stopped', 'pipeline.step_stopped', 'stopped', ?)`,
      ).run(crypto.randomUUID(), params.jobId, now);
    }

    return {
      refundedCredits: actualRefunded,
      retainedCredits,
      refundedClipIndexes,
    };
  });

  return tx();
}

export function ensureCustomNicheSuggestionsTable(targetDb: Database.Database = db): void {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS custom_niche_suggestions (
      id TEXT PRIMARY KEY,
      normalized_name TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      parent_niche_id TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      last_idea TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      last_used_at TEXT NOT NULL
    );
  `);
}

export function normalizeCustomNicheName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 80);
}

export function recordAcceptedCustomNicheSuggestion(
  params: {
    name: string;
    description: string;
    parent_niche_id?: string | null;
    idea?: string;
  },
  targetDb: Database.Database = db,
): void {
  const cleanName = params.name.trim().slice(0, 60);
  const normalizedName = normalizeCustomNicheName(cleanName);
  if (!normalizedName) return;

  ensureCustomNicheSuggestionsTable(targetDb);

  const cleanDesc = params.description.trim().slice(0, 240);
  const cleanParent = params.parent_niche_id?.trim() || null;
  const cleanIdea = (params.idea ?? '').trim().slice(0, 240);
  const now = new Date().toISOString();

  targetDb
    .prepare(
      `INSERT INTO custom_niche_suggestions (
         id, normalized_name, name, description, parent_niche_id, count, last_idea, created_at, last_used_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(normalized_name) DO UPDATE SET
         name = excluded.name,
         description = CASE WHEN LENGTH(excluded.description) > 0 THEN excluded.description ELSE custom_niche_suggestions.description END,
         parent_niche_id = COALESCE(excluded.parent_niche_id, custom_niche_suggestions.parent_niche_id),
         last_idea = CASE WHEN LENGTH(excluded.last_idea) > 0 THEN excluded.last_idea ELSE custom_niche_suggestions.last_idea END,
         count = custom_niche_suggestions.count + 1,
         last_used_at = excluded.last_used_at`,
    )
    .run(crypto.randomUUID(), normalizedName, cleanName, cleanDesc, cleanParent, cleanIdea, now, now);
}

export function listCustomNicheSuggestions(
  limit = 100,
  targetDb: Database.Database = db,
): Array<{
  id: string;
  normalized_name: string;
  name: string;
  description: string;
  parent_niche_id: string | null;
  parent_niche_name: string | null;
  count: number;
  last_idea: string;
  created_at: string;
  last_used_at: string;
}> {
  ensureCustomNicheSuggestionsTable(targetDb);
  const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
  return targetDb
    .prepare(
      `SELECT c.*, n.name as parent_niche_name
       FROM custom_niche_suggestions c
       LEFT JOIN niches n ON n.id = c.parent_niche_id
       ORDER BY c.count DESC, c.last_used_at DESC
       LIMIT ?`,
    )
    .all(safeLimit) as Array<{
    id: string;
    normalized_name: string;
    name: string;
    description: string;
    parent_niche_id: string | null;
    parent_niche_name: string | null;
    count: number;
    last_idea: string;
    created_at: string;
    last_used_at: string;
  }>;
}

export function ensureCreationDraftsTables(targetDb: Database.Database = db): void {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS wizard_drafts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      step INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS creation_drafts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('reel', 'video', 'avatar', 'ugc')),
      step INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL DEFAULT '{}',
      title TEXT NOT NULL DEFAULT 'Untitled reel',
      thumbnail_url TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'converted')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_creation_drafts_user_status_updated
      ON creation_drafts (user_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_creation_drafts_status_updated
      ON creation_drafts (status, updated_at);
  `);
}

export function getDraftRetentionDays(targetDb: Database.Database = db): number {
  try {
    const row = targetDb
      .prepare("SELECT value FROM app_settings WHERE key = 'draft_retention_days'")
      .get() as { value: string } | undefined;
    const parsed = Number(row?.value ?? '90');
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 3650) {
      return Math.round(parsed);
    }
  } catch {
    // app_settings may not exist in isolated test DBs
  }
  return 90;
}
