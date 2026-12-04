import {
  calculateCreditQuote,
  DEFAULT_ADMIN_UNIT_COSTS,
  DEFAULT_PRICE_TABLE,
  getCharacterSceneCount,
  getSceneCountForDuration,
  getScriptWordTarget,
} from './credits.ts';
import { isValidLipSyncModelId } from './lipsyncModels.ts';
import type {
  AspectRatio,
  CharacterConsistencyMode,
  CreditBalance,
  PremiumVoiceEntry,
  VideoPublicCatalog,
  VisualDensity,
} from './types.ts';

export const MIN_MARGIN_FLOOR = 1.8;
export const VIDEO_MARGIN_WARNING_THRESHOLD = 2.0;
export const VIDEO_MAX_DURATION_HARD_CAP_SECONDS = 900;
export const UGC_MAX_DURATION_HARD_CAP_SECONDS = 60;
export const MAX_ADMIN_SETTING_VALUE_LENGTH = 2000;
export const MAX_PREMIUM_VOICES_JSON_LENGTH = 65536;
export const MAX_VIDEO_PROMPT_CHARS = 4000;
export const PAID_MIN_VIDEO_DURATION_SECONDS = 10;

export const DEFAULT_UGC_BLOCKED_CATEGORIES = [
  'weapons',
  'adult content',
  'illegal drugs',
  'tobacco',
  'counterfeit or fake-brand goods',
  'gambling',
  'get-rich-quick schemes',
  'unverified medical cures',
] as const;

export const FAL_ELEVEN_V3_PRESET_VOICES = [
  'Rachel',
  'Aria',
  'Roger',
  'Sarah',
  'Laura',
  'Charlie',
  'George',
  'Callum',
  'River',
  'Liam',
  'Charlotte',
  'Alice',
  'Matilda',
  'Will',
  'Jessica',
  'Eric',
  'Chris',
  'Brian',
  'Daniel',
  'Lily',
  'Bill',
] as const;

export const FAL_ELEVEN_V3_PRESET_SET = new Set<string>(FAL_ELEVEN_V3_PRESET_VOICES);

export const AFRICAN_REGIONAL_LANGUAGES: Array<{
  code: string;
  name: string;
  native_name: string;
}> = [
  { code: 'sw', name: 'Swahili', native_name: 'Kiswahili' },
  { code: 'ha', name: 'Hausa', native_name: 'Hausa' },
  { code: 'af', name: 'Afrikaans', native_name: 'Afrikaans' },
  { code: 'so', name: 'Somali', native_name: 'Soomaali' },
  { code: 'fr', name: 'French', native_name: 'Français' },
];

export const DEFAULT_PREMIUM_VOICES: PremiumVoiceEntry[] = [
  // Verified fal Eleven v3 presets — Premium tier
  { id: 'pv_rachel_en', fal_voice: 'Rachel', label: 'Rachel (English)', language_code: 'en', accent: 'American', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_aria_en', fal_voice: 'Aria', label: 'Aria (English)', language_code: 'en', accent: 'American', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_roger_en', fal_voice: 'Roger', label: 'Roger (English)', language_code: 'en', accent: 'American', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_sarah_en', fal_voice: 'Sarah', label: 'Sarah (English)', language_code: 'en', accent: 'American', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_laura_en', fal_voice: 'Laura', label: 'Laura (English)', language_code: 'en', accent: 'American', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_charlie_en', fal_voice: 'Charlie', label: 'Charlie (English)', language_code: 'en', accent: 'Australian', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_george_en', fal_voice: 'George', label: 'George (English)', language_code: 'en', accent: 'British', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_callum_en', fal_voice: 'Callum', label: 'Callum (English)', language_code: 'en', accent: 'Transatlantic', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_river_en', fal_voice: 'River', label: 'River (English)', language_code: 'en', accent: 'American', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_liam_en', fal_voice: 'Liam', label: 'Liam (English)', language_code: 'en', accent: 'American', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_charlotte_fr', fal_voice: 'Charlotte', label: 'Charlotte (French)', language_code: 'fr', accent: 'European', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_alice_en', fal_voice: 'Alice', label: 'Alice (English)', language_code: 'en', accent: 'British', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_matilda_en', fal_voice: 'Matilda', label: 'Matilda (English)', language_code: 'en', accent: 'American', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_will_es', fal_voice: 'Will', label: 'Will (Spanish)', language_code: 'es', accent: 'Neutral', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_jessica_es', fal_voice: 'Jessica', label: 'Jessica (Spanish)', language_code: 'es', accent: 'Neutral', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_eric_de', fal_voice: 'Eric', label: 'Eric (German)', language_code: 'de', accent: 'Standard', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_chris_pt', fal_voice: 'Chris', label: 'Chris (Portuguese)', language_code: 'pt', accent: 'Neutral', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_brian_fr', fal_voice: 'Brian', label: 'Brian (French)', language_code: 'fr', accent: 'Standard', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_daniel_it', fal_voice: 'Daniel', label: 'Daniel (Italian)', language_code: 'it', accent: 'Standard', gender: 'male', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_lily_it', fal_voice: 'Lily', label: 'Lily (Italian)', language_code: 'it', accent: 'Standard', gender: 'female', category: 'premium', sample_ref: '', enabled: true },
  { id: 'pv_bill_pt', fal_voice: 'Bill', label: 'Bill (Portuguese)', language_code: 'pt', accent: 'Standard', gender: 'male', category: 'premium', sample_ref: '', enabled: true },

  // African and regional voices (beta) — seeded disabled until admin generates sample & enables
  { id: 'pv_reg_sw_aria', fal_voice: 'Aria', label: 'Swahili — Aria', language_code: 'sw', accent: 'Standard', gender: 'female', category: 'african_regional', sample_ref: '', enabled: false },
  { id: 'pv_reg_ha_roger', fal_voice: 'Roger', label: 'Hausa — Roger', language_code: 'ha', accent: 'Standard', gender: 'male', category: 'african_regional', sample_ref: '', enabled: false },
  { id: 'pv_reg_af_sarah', fal_voice: 'Sarah', label: 'Afrikaans — Sarah', language_code: 'af', accent: 'Standard', gender: 'female', category: 'african_regional', sample_ref: '', enabled: false },
  { id: 'pv_reg_so_liam', fal_voice: 'Liam', label: 'Somali — Liam', language_code: 'so', accent: 'Standard', gender: 'male', category: 'african_regional', sample_ref: '', enabled: false },
  { id: 'pv_reg_fr_charlotte', fal_voice: 'Charlotte', label: 'French — Charlotte', language_code: 'fr', accent: 'Standard', gender: 'female', category: 'african_regional', sample_ref: '', enabled: false },
];

export function parsePremiumVoicesJson(raw: string | undefined | null): PremiumVoiceEntry[] {
  if (!raw || !raw.trim()) {
    return DEFAULT_PREMIUM_VOICES.map((v) => ({ ...v }));
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return DEFAULT_PREMIUM_VOICES.map((v) => ({ ...v }));
    }
    const sanitized: PremiumVoiceEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const falVoice = typeof rec.fal_voice === 'string' ? rec.fal_voice.trim() : '';
      const label = typeof rec.label === 'string' ? rec.label.trim() : '';
      const languageCode = typeof rec.language_code === 'string' ? rec.language_code.trim().toLowerCase() : '';
      if (!id || !FAL_ELEVEN_V3_PRESET_SET.has(falVoice) || !label || !/^[a-z]{2}$/.test(languageCode)) {
        continue;
      }
      sanitized.push({
        id,
        fal_voice: falVoice,
        label,
        language_code: languageCode,
        accent: typeof rec.accent === 'string' ? rec.accent.trim() : '',
        gender: rec.gender === 'male' ? 'male' : 'female',
        category: rec.category === 'african_regional' ? 'african_regional' : 'premium',
        sample_ref: typeof rec.sample_ref === 'string' ? rec.sample_ref.trim() : '',
        enabled: Boolean(rec.enabled),
      });
    }
    return sanitized;
  } catch {
    return DEFAULT_PREMIUM_VOICES.map((v) => ({ ...v }));
  }
}

export function parseStringArrayJson(
  raw: string | undefined | null,
  fallback: readonly string[],
  options?: { lowercase?: boolean },
): string[] {
  if (!raw || !raw.trim()) {
    return [...fallback];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [...fallback];
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const norm = options?.lowercase ? trimmed.toLowerCase() : trimmed;
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  } catch {
    return [...fallback];
  }
}

export const VIDEO_TIERS = ['lite', 'standard', 'pro'] as const;
export type VideoTier = (typeof VIDEO_TIERS)[number];

export type VideoMode = 'hybrid' | 'full';
export type AccountTier = 'free' | 'paid';
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';
export type GeminiTextTask =
  | 'hook'
  | 'script'
  | 'editor'
  | 'split'
  | 'general'
  | 'story_script'
  | 'prompt_enhance'
  | 'ugc_analysis'
  | 'ugc_script'
  | 'ugc_adcopy';

export interface VideoTierSpec {
  id: VideoTier;
  label: string;
  modelName: string;
  resolution: string;
  includesNativeAudio: boolean;
  minClipSeconds: number;
  maxClipSeconds: number;
  supportsExtend: boolean;
  allowedClipDurations?: readonly number[];
  costSettingKey:
    | 'api_cost_video_lite_usd_per_sec'
    | 'api_cost_video_standard_usd_per_sec'
    | 'api_cost_video_pro_usd_per_sec';
  marginSettingKey:
    | 'video_margin_lite'
    | 'video_margin_standard'
    | 'video_margin_pro';
  defaultWholesaleUsdPerSec: number;
  defaultMargin: number;
}

export const VIDEO_TIER_SPECS: Record<VideoTier, VideoTierSpec> = {
  lite: {
    id: 'lite',
    label: 'Lite — Veo 3.1 Lite (720p, w/ audio)',
    modelName: 'veo-3.1-lite',
    resolution: '720p',
    includesNativeAudio: true,
    minClipSeconds: 4,
    maxClipSeconds: 8,
    supportsExtend: false,
    allowedClipDurations: [4, 6, 8],
    costSettingKey: 'api_cost_video_lite_usd_per_sec',
    marginSettingKey: 'video_margin_lite',
    defaultWholesaleUsdPerSec: 0.05,
    defaultMargin: 3.0,
  },
  standard: {
    id: 'standard',
    label: 'Standard — Gemini Omni Flash 1.2 (720p)',
    modelName: 'gemini-omni-flash-1.2-720p',
    resolution: '720p',
    includesNativeAudio: false,
    minClipSeconds: 3,
    maxClipSeconds: 15,
    supportsExtend: true,
    costSettingKey: 'api_cost_video_standard_usd_per_sec',
    marginSettingKey: 'video_margin_standard',
    defaultWholesaleUsdPerSec: 0.09,
    defaultMargin: 2.5,
  },
  pro: {
    id: 'pro',
    label: 'Pro — Gemini Omni Flash 1.2 (1080p)',
    modelName: 'gemini-omni-flash-1.2-1080p',
    resolution: '1080p',
    includesNativeAudio: false,
    minClipSeconds: 3,
    maxClipSeconds: 15,
    supportsExtend: true,
    costSettingKey: 'api_cost_video_pro_usd_per_sec',
    marginSettingKey: 'video_margin_pro',
    defaultWholesaleUsdPerSec: 0.13,
    defaultMargin: 2.2,
  },
};

export interface VideoPricingSettings {
  video_enabled: boolean;
  premium_voice_enabled: boolean;
  sfx_enabled: boolean;
  premium_voice_terms_confirmed: boolean;
  sfx_apply_to_animated_scenes: boolean;
  sfx_mix_db: number;
  admin_audio_test_usd_cap: number;
  premium_voices: PremiumVoiceEntry[];
  api_cost_video_lite_usd_per_sec: number;
  video_margin_lite: number;
  api_cost_video_standard_usd_per_sec: number;
  video_margin_standard: number;
  api_cost_video_pro_usd_per_sec: number;
  video_margin_pro: number;
  video_retry_buffer: number;
  video_max_duration_seconds: number;
  video_animated_fraction: number;
  video_free_clip_seconds: number;
  video_free_clips_per_account_month: number;
  video_free_monthly_budget_usd: number;
  video_plan_credits_flat: number;
  video_plan_free_monthly_cap: number;
  enhance_prompt_free_monthly_cap: number;
  api_cost_sfx_usd_per_sec: number;
  sfx_margin: number;
  sfx_min_credits: number;
  sfx_seconds_per_scene: number;
  api_cost_voice_eleven_v3_per_1k_chars_usd: number;
  voice_eleven_v3_margin: number;
  voice_eleven_v3_chars_per_minute: number;
  thinking_level_free: ThinkingLevel;
  thinking_level_paid: ThinkingLevel;
  thinking_level_pro: ThinkingLevel;
  script_model_pro: string;
  ref_analysis_model: string;
  pro_plan_codes: string[];
  ugc_enabled: boolean;
  ugc_max_photos: number;
  ugc_max_duration_seconds: number;
  ugc_variants_max: number;
  ugc_blocked_categories: string[];
  ugc_retry_buffer_image: number;
  ugc_retry_buffer_video: number;
  ugc_qa_pass_score: number;
  ugc_max_auto_retries: number;
  ugc_min_photo_px: number;
  ugc_plan_credits: number;
  ugc_concurrent_jobs_per_user: number;
  ugc_max_project_credits_cap: number;
  ugc_analyses_per_user_per_day: number;
  ugc_fallback_refund_pct: number;
  api_cost_video_lite_silent_usd_per_sec: number;
  niche_match_confidence_threshold: number;
  credit_value_xaf: number;
  usd_to_xaf: number;
}

export const DEFAULT_VIDEO_PRICING_SETTINGS: VideoPricingSettings = {
  video_enabled: false,
  premium_voice_enabled: false,
  sfx_enabled: false,
  premium_voice_terms_confirmed: false,
  sfx_apply_to_animated_scenes: false,
  sfx_mix_db: -18,
  admin_audio_test_usd_cap: 1.0,
  premium_voices: DEFAULT_PREMIUM_VOICES,
  api_cost_video_lite_usd_per_sec: 0.05,
  video_margin_lite: 3.0,
  api_cost_video_standard_usd_per_sec: 0.09,
  video_margin_standard: 2.5,
  api_cost_video_pro_usd_per_sec: 0.13,
  video_margin_pro: 2.2,
  video_retry_buffer: 1.0,
  video_max_duration_seconds: 180,
  video_animated_fraction: 0.33,
  video_free_clip_seconds: 4,
  video_free_clips_per_account_month: 1,
  video_free_monthly_budget_usd: 50,
  video_plan_credits_flat: 5,
  video_plan_free_monthly_cap: 3,
  enhance_prompt_free_monthly_cap: 30,
  api_cost_sfx_usd_per_sec: 0.002,
  sfx_margin: 4.5,
  sfx_min_credits: 10,
  sfx_seconds_per_scene: 4,
  api_cost_voice_eleven_v3_per_1k_chars_usd: 0.10,
  voice_eleven_v3_margin: 3.0,
  voice_eleven_v3_chars_per_minute: 1000,
  thinking_level_free: 'low',
  thinking_level_paid: 'low',
  thinking_level_pro: 'high',
  script_model_pro: 'gemini-4-carbon',
  ref_analysis_model: 'gemini-4-hydrogen',
  pro_plan_codes: [],
  ugc_enabled: true,
  ugc_max_photos: 4,
  ugc_max_duration_seconds: 45,
  ugc_variants_max: 3,
  ugc_blocked_categories: [...DEFAULT_UGC_BLOCKED_CATEGORIES],
  ugc_retry_buffer_image: 1.25,
  ugc_retry_buffer_video: 1.15,
  ugc_qa_pass_score: 75,
  ugc_max_auto_retries: 2,
  ugc_min_photo_px: 600,
  ugc_plan_credits: 30,
  ugc_concurrent_jobs_per_user: 2,
  ugc_max_project_credits_cap: 2500,
  ugc_analyses_per_user_per_day: 20,
  ugc_fallback_refund_pct: 50,
  api_cost_video_lite_silent_usd_per_sec: 0.03,
  niche_match_confidence_threshold: 0.7,
  credit_value_xaf: DEFAULT_ADMIN_UNIT_COSTS.credit_value_xaf,
  usd_to_xaf: DEFAULT_ADMIN_UNIT_COSTS.usd_to_xaf,
};

export const VIDEO_APP_SETTING_DEFAULTS: Array<[string, string]> = [
  ['video_enabled', 'false'],
  ['premium_voice_enabled', 'false'],
  ['sfx_enabled', 'false'],
  ['premium_voice_terms_confirmed', 'false'],
  ['sfx_apply_to_animated_scenes', 'false'],
  ['sfx_mix_db', String(DEFAULT_VIDEO_PRICING_SETTINGS.sfx_mix_db)],
  ['admin_audio_test_usd_cap', '1.00'],
  ['premium_voices', JSON.stringify(DEFAULT_PREMIUM_VOICES)],
  ['api_cost_video_lite_usd_per_sec', String(DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_lite_usd_per_sec)],
  ['video_margin_lite', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_margin_lite)],
  ['api_cost_video_standard_usd_per_sec', String(DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_standard_usd_per_sec)],
  ['video_margin_standard', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_margin_standard)],
  ['api_cost_video_pro_usd_per_sec', String(DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_pro_usd_per_sec)],
  ['video_margin_pro', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_margin_pro)],
  ['video_retry_buffer', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_retry_buffer)],
  ['video_max_duration_seconds', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_max_duration_seconds)],
  ['video_animated_fraction', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_animated_fraction)],
  ['video_free_clip_seconds', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_free_clip_seconds)],
  ['video_free_clips_per_account_month', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_free_clips_per_account_month)],
  ['video_free_monthly_budget_usd', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_free_monthly_budget_usd)],
  ['video_plan_credits_flat', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_plan_credits_flat)],
  ['video_plan_free_monthly_cap', String(DEFAULT_VIDEO_PRICING_SETTINGS.video_plan_free_monthly_cap)],
  ['enhance_prompt_free_monthly_cap', String(DEFAULT_VIDEO_PRICING_SETTINGS.enhance_prompt_free_monthly_cap)],
  ['api_cost_sfx_usd_per_sec', String(DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_sfx_usd_per_sec)],
  ['sfx_margin', String(DEFAULT_VIDEO_PRICING_SETTINGS.sfx_margin)],
  ['sfx_min_credits', String(DEFAULT_VIDEO_PRICING_SETTINGS.sfx_min_credits)],
  ['sfx_seconds_per_scene', String(DEFAULT_VIDEO_PRICING_SETTINGS.sfx_seconds_per_scene)],
  [
    'api_cost_voice_eleven_v3_per_1k_chars_usd',
    String(DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_voice_eleven_v3_per_1k_chars_usd),
  ],
  ['voice_eleven_v3_margin', String(DEFAULT_VIDEO_PRICING_SETTINGS.voice_eleven_v3_margin)],
  ['voice_eleven_v3_chars_per_minute', String(DEFAULT_VIDEO_PRICING_SETTINGS.voice_eleven_v3_chars_per_minute)],
  ['thinking_level_free', DEFAULT_VIDEO_PRICING_SETTINGS.thinking_level_free],
  ['thinking_level_paid', DEFAULT_VIDEO_PRICING_SETTINGS.thinking_level_paid],
  ['thinking_level_pro', DEFAULT_VIDEO_PRICING_SETTINGS.thinking_level_pro],
  ['script_model_pro', DEFAULT_VIDEO_PRICING_SETTINGS.script_model_pro],
  ['ref_analysis_model', DEFAULT_VIDEO_PRICING_SETTINGS.ref_analysis_model],
  ['pro_plan_codes', JSON.stringify(DEFAULT_VIDEO_PRICING_SETTINGS.pro_plan_codes)],
  ['ugc_enabled', 'true'],
  ['ugc_max_photos', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_photos)],
  ['ugc_max_duration_seconds', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_duration_seconds)],
  ['ugc_variants_max', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_variants_max)],
  ['ugc_blocked_categories', JSON.stringify(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_blocked_categories)],
  ['ugc_retry_buffer_image', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_retry_buffer_image)],
  ['ugc_retry_buffer_video', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_retry_buffer_video)],
  ['ugc_qa_pass_score', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_qa_pass_score)],
  ['ugc_max_auto_retries', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_auto_retries)],
  ['ugc_min_photo_px', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_min_photo_px)],
  ['ugc_plan_credits', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_plan_credits)],
  ['ugc_concurrent_jobs_per_user', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_concurrent_jobs_per_user)],
  ['ugc_max_project_credits_cap', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_project_credits_cap)],
  ['ugc_analyses_per_user_per_day', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_analyses_per_user_per_day)],
  ['ugc_fallback_refund_pct', String(DEFAULT_VIDEO_PRICING_SETTINGS.ugc_fallback_refund_pct)],
  [
    'api_cost_video_lite_silent_usd_per_sec',
    String(DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_lite_silent_usd_per_sec),
  ],
  [
    'niche_match_confidence_threshold',
    String(DEFAULT_VIDEO_PRICING_SETTINGS.niche_match_confidence_threshold),
  ],
];

function isThinkingLevel(raw: string | undefined | null): raw is ThinkingLevel {
  return raw === 'minimal' || raw === 'low' || raw === 'medium' || raw === 'high';
}

export function parseVideoPricingSettingsFromMap(
  rawMap: Record<string, string | undefined>,
): VideoPricingSettings {
  const num = (key: keyof VideoPricingSettings, fallback: number): number => {
    const raw = rawMap[key];
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const thinking = (key: 'thinking_level_free' | 'thinking_level_paid' | 'thinking_level_pro', fb: ThinkingLevel): ThinkingLevel => {
    const val = rawMap[key]?.trim().toLowerCase();
    return isThinkingLevel(val) ? val : fb;
  };

  const creditValueXaf = num('credit_value_xaf', DEFAULT_VIDEO_PRICING_SETTINGS.credit_value_xaf);
  const usdToXaf = num('usd_to_xaf', DEFAULT_VIDEO_PRICING_SETTINGS.usd_to_xaf);

  return {
    video_enabled: rawMap.video_enabled === 'true',
    premium_voice_enabled:
      rawMap.premium_voice_enabled === 'true' && rawMap.premium_voice_terms_confirmed === 'true',
    sfx_enabled: rawMap.sfx_enabled === 'true',
    premium_voice_terms_confirmed: rawMap.premium_voice_terms_confirmed === 'true',
    sfx_apply_to_animated_scenes: rawMap.sfx_apply_to_animated_scenes === 'true',
    sfx_mix_db: Math.max(-40, Math.min(0, num('sfx_mix_db', DEFAULT_VIDEO_PRICING_SETTINGS.sfx_mix_db))),
    admin_audio_test_usd_cap: Math.max(
      0.01,
      Math.min(50, num('admin_audio_test_usd_cap', DEFAULT_VIDEO_PRICING_SETTINGS.admin_audio_test_usd_cap)),
    ),
    premium_voices: parsePremiumVoicesJson(rawMap.premium_voices),
    api_cost_video_lite_usd_per_sec: num(
      'api_cost_video_lite_usd_per_sec',
      DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_lite_usd_per_sec,
    ),
    video_margin_lite: num('video_margin_lite', DEFAULT_VIDEO_PRICING_SETTINGS.video_margin_lite),
    api_cost_video_standard_usd_per_sec: num(
      'api_cost_video_standard_usd_per_sec',
      DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_standard_usd_per_sec,
    ),
    video_margin_standard: num(
      'video_margin_standard',
      DEFAULT_VIDEO_PRICING_SETTINGS.video_margin_standard,
    ),
    api_cost_video_pro_usd_per_sec: num(
      'api_cost_video_pro_usd_per_sec',
      DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_pro_usd_per_sec,
    ),
    video_margin_pro: num('video_margin_pro', DEFAULT_VIDEO_PRICING_SETTINGS.video_margin_pro),
    video_retry_buffer: num(
      'video_retry_buffer',
      DEFAULT_VIDEO_PRICING_SETTINGS.video_retry_buffer,
    ),
    video_max_duration_seconds: Math.min(
      VIDEO_MAX_DURATION_HARD_CAP_SECONDS,
      Math.max(15, Math.round(num('video_max_duration_seconds', DEFAULT_VIDEO_PRICING_SETTINGS.video_max_duration_seconds))),
    ),
    video_animated_fraction: num(
      'video_animated_fraction',
      DEFAULT_VIDEO_PRICING_SETTINGS.video_animated_fraction,
    ),
    video_free_clip_seconds: Math.max(
      1,
      Math.round(num('video_free_clip_seconds', DEFAULT_VIDEO_PRICING_SETTINGS.video_free_clip_seconds)),
    ),
    video_free_clips_per_account_month: Math.max(
      0,
      Math.round(
        num(
          'video_free_clips_per_account_month',
          DEFAULT_VIDEO_PRICING_SETTINGS.video_free_clips_per_account_month,
        ),
      ),
    ),
    video_free_monthly_budget_usd: Math.max(
      0,
      num(
        'video_free_monthly_budget_usd',
        DEFAULT_VIDEO_PRICING_SETTINGS.video_free_monthly_budget_usd,
      ),
    ),
    video_plan_credits_flat: Math.max(
      1,
      Math.round(
        num(
          'video_plan_credits_flat',
          DEFAULT_VIDEO_PRICING_SETTINGS.video_plan_credits_flat,
        ),
      ),
    ),
    video_plan_free_monthly_cap: Math.max(
      0,
      Math.round(
        num(
          'video_plan_free_monthly_cap',
          DEFAULT_VIDEO_PRICING_SETTINGS.video_plan_free_monthly_cap,
        ),
      ),
    ),
    enhance_prompt_free_monthly_cap: Math.max(
      0,
      Math.round(
        num(
          'enhance_prompt_free_monthly_cap',
          DEFAULT_VIDEO_PRICING_SETTINGS.enhance_prompt_free_monthly_cap,
        ),
      ),
    ),
    api_cost_sfx_usd_per_sec: num(
      'api_cost_sfx_usd_per_sec',
      DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_sfx_usd_per_sec,
    ),
    sfx_margin: num('sfx_margin', DEFAULT_VIDEO_PRICING_SETTINGS.sfx_margin),
    sfx_min_credits: Math.max(
      0,
      Math.round(num('sfx_min_credits', DEFAULT_VIDEO_PRICING_SETTINGS.sfx_min_credits)),
    ),
    sfx_seconds_per_scene: Math.max(
      1,
      num('sfx_seconds_per_scene', DEFAULT_VIDEO_PRICING_SETTINGS.sfx_seconds_per_scene),
    ),
    api_cost_voice_eleven_v3_per_1k_chars_usd: num(
      'api_cost_voice_eleven_v3_per_1k_chars_usd',
      DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_voice_eleven_v3_per_1k_chars_usd,
    ),
    voice_eleven_v3_margin: num(
      'voice_eleven_v3_margin',
      DEFAULT_VIDEO_PRICING_SETTINGS.voice_eleven_v3_margin,
    ),
    voice_eleven_v3_chars_per_minute: Math.max(
      100,
      Math.round(
        num(
          'voice_eleven_v3_chars_per_minute',
          DEFAULT_VIDEO_PRICING_SETTINGS.voice_eleven_v3_chars_per_minute,
        ),
      ),
    ),
    thinking_level_free: thinking('thinking_level_free', DEFAULT_VIDEO_PRICING_SETTINGS.thinking_level_free),
    thinking_level_paid: thinking('thinking_level_paid', DEFAULT_VIDEO_PRICING_SETTINGS.thinking_level_paid),
    thinking_level_pro: thinking('thinking_level_pro', DEFAULT_VIDEO_PRICING_SETTINGS.thinking_level_pro),
    script_model_pro:
      rawMap.script_model_pro?.trim() || DEFAULT_VIDEO_PRICING_SETTINGS.script_model_pro,
    ref_analysis_model:
      rawMap.ref_analysis_model?.trim() || DEFAULT_VIDEO_PRICING_SETTINGS.ref_analysis_model,
    pro_plan_codes: parseStringArrayJson(
      rawMap.pro_plan_codes,
      DEFAULT_VIDEO_PRICING_SETTINGS.pro_plan_codes,
      { lowercase: true },
    ),
    ugc_enabled:
      rawMap.ugc_enabled === undefined
        ? DEFAULT_VIDEO_PRICING_SETTINGS.ugc_enabled
        : rawMap.ugc_enabled.trim().toLowerCase() === 'true',
    ugc_max_photos: Math.min(
      8,
      Math.max(1, Math.round(num('ugc_max_photos', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_photos))),
    ),
    ugc_max_duration_seconds: Math.min(
      UGC_MAX_DURATION_HARD_CAP_SECONDS,
      Math.max(
        10,
        Math.round(
          num('ugc_max_duration_seconds', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_duration_seconds),
        ),
      ),
    ),
    ugc_variants_max: Math.min(
      10,
      Math.max(1, Math.round(num('ugc_variants_max', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_variants_max))),
    ),
    ugc_blocked_categories: parseStringArrayJson(
      rawMap.ugc_blocked_categories,
      DEFAULT_UGC_BLOCKED_CATEGORIES,
    ),
    ugc_retry_buffer_image: Math.min(
      5,
      Math.max(
        1,
        num('ugc_retry_buffer_image', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_retry_buffer_image),
      ),
    ),
    ugc_retry_buffer_video: Math.min(
      5,
      Math.max(
        1,
        num('ugc_retry_buffer_video', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_retry_buffer_video),
      ),
    ),
    ugc_qa_pass_score: Math.min(
      100,
      Math.max(0, Math.round(num('ugc_qa_pass_score', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_qa_pass_score))),
    ),
    ugc_max_auto_retries: Math.min(
      5,
      Math.max(
        0,
        Math.round(num('ugc_max_auto_retries', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_auto_retries)),
      ),
    ),
    ugc_min_photo_px: Math.min(
      4096,
      Math.max(200, Math.round(num('ugc_min_photo_px', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_min_photo_px))),
    ),
    ugc_plan_credits: Math.min(
      1000,
      Math.max(1, Math.round(num('ugc_plan_credits', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_plan_credits))),
    ),
    ugc_concurrent_jobs_per_user: Math.min(
      20,
      Math.max(
        1,
        Math.round(
          num('ugc_concurrent_jobs_per_user', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_concurrent_jobs_per_user),
        ),
      ),
    ),
    ugc_max_project_credits_cap: Math.min(
      100000,
      Math.max(
        50,
        Math.round(
          num('ugc_max_project_credits_cap', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_max_project_credits_cap),
        ),
      ),
    ),
    ugc_analyses_per_user_per_day: Math.min(
      500,
      Math.max(
        1,
        Math.round(
          num(
            'ugc_analyses_per_user_per_day',
            DEFAULT_VIDEO_PRICING_SETTINGS.ugc_analyses_per_user_per_day,
          ),
        ),
      ),
    ),
    ugc_fallback_refund_pct: Math.min(
      100,
      Math.max(
        0,
        Math.round(num('ugc_fallback_refund_pct', DEFAULT_VIDEO_PRICING_SETTINGS.ugc_fallback_refund_pct)),
      ),
    ),
    api_cost_video_lite_silent_usd_per_sec: Math.max(
      0.001,
      num(
        'api_cost_video_lite_silent_usd_per_sec',
        DEFAULT_VIDEO_PRICING_SETTINGS.api_cost_video_lite_silent_usd_per_sec,
      ),
    ),
    niche_match_confidence_threshold: Math.min(
      0.95,
      Math.max(
        0.3,
        num(
          'niche_match_confidence_threshold',
          DEFAULT_VIDEO_PRICING_SETTINGS.niche_match_confidence_threshold,
        ),
      ),
    ),
    credit_value_xaf:
      creditValueXaf > 0 ? creditValueXaf : DEFAULT_VIDEO_PRICING_SETTINGS.credit_value_xaf,
    usd_to_xaf: usdToXaf > 0 ? usdToXaf : DEFAULT_VIDEO_PRICING_SETTINGS.usd_to_xaf,
  };
}

export function computeCreditsPerSec(params: {
  wholesaleUsdPerSec: number;
  retryBuffer?: number;
  margin: number;
  creditValueXaf: number;
  usdToXaf: number;
}): number {
  const creditValueXaf = params.creditValueXaf;
  const usdToXaf = params.usdToXaf;
  if (!Number.isFinite(creditValueXaf) || creditValueXaf <= 0) {
    throw new Error('credit_value_xaf must be greater than 0.');
  }
  if (!Number.isFinite(usdToXaf) || usdToXaf <= 0) {
    throw new Error('usd_to_xaf must be greater than 0.');
  }
  const retryBuffer = params.retryBuffer ?? 1.0;
  const creditValueUsd = creditValueXaf / usdToXaf;
  const raw = (params.wholesaleUsdPerSec * retryBuffer * params.margin) / creditValueUsd;
  return Math.max(0, Math.ceil(raw));
}

export function computeFractionalCreditsPerSec(params: {
  wholesaleUsdPerSec: number;
  margin: number;
  creditValueXaf: number;
  usdToXaf: number;
}): number {
  if (!Number.isFinite(params.creditValueXaf) || params.creditValueXaf <= 0) {
    throw new Error('credit_value_xaf must be greater than 0.');
  }
  if (!Number.isFinite(params.usdToXaf) || params.usdToXaf <= 0) {
    throw new Error('usd_to_xaf must be greater than 0.');
  }
  const creditValueUsd = params.creditValueXaf / params.usdToXaf;
  return Math.max(0, (params.wholesaleUsdPerSec * params.margin) / creditValueUsd);
}

export function computeEffectiveMargin(params: {
  creditsPerSec: number;
  wholesaleUsdPerSec: number;
  retryBuffer?: number;
  creditValueXaf: number;
  usdToXaf: number;
}): {
  effectiveMargin: number;
  revenuePerSecUsd: number;
  costPerSecUsd: number;
  marginPct: number;
  belowFloor: boolean;
  belowWarning: boolean;
} {
  const retryBuffer = params.retryBuffer ?? 1.0;
  const creditValueUsd =
    params.creditValueXaf > 0 && params.usdToXaf > 0
      ? params.creditValueXaf / params.usdToXaf
      : DEFAULT_ADMIN_UNIT_COSTS.credit_value_xaf / DEFAULT_ADMIN_UNIT_COSTS.usd_to_xaf;
  const revenuePerSecUsd = params.creditsPerSec * creditValueUsd;
  const costPerSecUsd = params.wholesaleUsdPerSec * retryBuffer;
  const effectiveMargin =
    costPerSecUsd > 0 ? Number((revenuePerSecUsd / costPerSecUsd).toFixed(2)) : 0;
  const marginPct =
    revenuePerSecUsd > 0
      ? Number((((revenuePerSecUsd - costPerSecUsd) / revenuePerSecUsd) * 100).toFixed(1))
      : 0;
  return {
    effectiveMargin,
    revenuePerSecUsd,
    costPerSecUsd,
    marginPct,
    belowFloor: effectiveMargin < MIN_MARGIN_FLOOR,
    belowWarning: effectiveMargin < VIDEO_MARGIN_WARNING_THRESHOLD,
  };
}

export function getVideoTierPricing(
  tier: VideoTier,
  settings: Partial<VideoPricingSettings> = {},
): {
  spec: VideoTierSpec;
  wholesaleUsdPerSec: number;
  margin: number;
  retryBuffer: number;
  creditsPerSec: number;
  effectiveMargin: number;
} {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...settings };
  const spec = VIDEO_TIER_SPECS[tier];
  const wholesaleUsdPerSec = s[spec.costSettingKey];
  const margin = s[spec.marginSettingKey];
  const creditsPerSec = computeCreditsPerSec({
    wholesaleUsdPerSec,
    retryBuffer: s.video_retry_buffer,
    margin,
    creditValueXaf: s.credit_value_xaf,
    usdToXaf: s.usd_to_xaf,
  });
  const stats = computeEffectiveMargin({
    creditsPerSec,
    wholesaleUsdPerSec,
    retryBuffer: s.video_retry_buffer,
    creditValueXaf: s.credit_value_xaf,
    usdToXaf: s.usd_to_xaf,
  });
  return {
    spec,
    wholesaleUsdPerSec,
    margin,
    retryBuffer: s.video_retry_buffer,
    creditsPerSec,
    effectiveMargin: stats.effectiveMargin,
  };
}

export function getSfxPricing(settings: Partial<VideoPricingSettings> = {}): {
  wholesaleUsdPerSec: number;
  margin: number;
  minCredits: number;
  secondsPerScene: number;
  creditsPerSec: number;
} {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...settings };
  const creditsPerSec = computeFractionalCreditsPerSec({
    wholesaleUsdPerSec: s.api_cost_sfx_usd_per_sec,
    margin: s.sfx_margin,
    creditValueXaf: s.credit_value_xaf,
    usdToXaf: s.usd_to_xaf,
  });
  return {
    wholesaleUsdPerSec: s.api_cost_sfx_usd_per_sec,
    margin: s.sfx_margin,
    minCredits: Math.max(0, Math.round(s.sfx_min_credits)),
    secondsPerScene: s.sfx_seconds_per_scene,
    creditsPerSec,
  };
}

export function getPremiumVoiceElevenPricing(settings: Partial<VideoPricingSettings> = {}): {
  wholesaleUsdPer1kChars: number;
  margin: number;
  charsPerMinute: number;
  wholesaleUsdPerSec: number;
  creditsPerMinute: number;
  creditsPerSec: number;
} {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...settings };
  const wholesaleUsdPerSec =
    (s.voice_eleven_v3_chars_per_minute / 60 / 1000) * s.api_cost_voice_eleven_v3_per_1k_chars_usd;
  const creditsPerSec = computeFractionalCreditsPerSec({
    wholesaleUsdPerSec,
    margin: s.voice_eleven_v3_margin,
    creditValueXaf: s.credit_value_xaf,
    usdToXaf: s.usd_to_xaf,
  });
  return {
    wholesaleUsdPer1kChars: s.api_cost_voice_eleven_v3_per_1k_chars_usd,
    margin: s.voice_eleven_v3_margin,
    charsPerMinute: s.voice_eleven_v3_chars_per_minute,
    wholesaleUsdPerSec,
    creditsPerMinute: creditsPerSec * 60,
    creditsPerSec,
  };
}

export interface PlannedVideoClip {
  kind: 'generate' | 'extend';
  duration: number;
}

export interface PlannedVideoClipSchedule {
  tier: VideoTier;
  requestedSeconds: number;
  roundedSeconds: number;
  clips: PlannedVideoClip[];
  totalBilledSeconds: number;
  overshootSeconds: number;
}

/**
 * Plans AI video clip generation calls for a target duration.
 *
 * Verified fal limits:
 * - Veo 3.1 Lite: generate only, 4s / 6s / 8s.
 * - Gemini Omni Flash 1.2: generate 3-15s, extend 3-10s, total per scene <= 30s.
 *   For 16-30s: generate g + one or more extends (each 3-10s), minimum overshoot.
 *   Over 30s: separate generate scenes of at most 15s each.
 */
export function planBilledSeconds(
  tier: VideoTier,
  durationSeconds: number,
): PlannedVideoClipSchedule {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Video duration must be greater than 0 seconds.');
  }
  const roundedSeconds = Math.ceil(durationSeconds);
  const clips: PlannedVideoClip[] = [];

  if (tier === 'lite') {
    // Allowed clip durations: 4s, 6s, 8s — pick minimal overshoot & fewest clips.
    const targetEven =
      roundedSeconds <= 4 ? 4 : roundedSeconds % 2 === 1 ? roundedSeconds + 1 : roundedSeconds;

    if (targetEven <= 8) {
      clips.push({ kind: 'generate', duration: targetEven });
    } else {
      const remMod8 = targetEven % 8;
      let count8 = Math.floor(targetEven / 8);
      const tail: number[] = [];

      if (remMod8 === 6) {
        tail.push(6);
      } else if (remMod8 === 4) {
        tail.push(4);
      } else if (remMod8 === 2) {
        count8 = Math.max(0, count8 - 1);
        tail.push(6, 4);
      }

      for (let i = 0; i < count8; i++) {
        clips.push({ kind: 'generate', duration: 8 });
      }
      for (const dur of tail) {
        clips.push({ kind: 'generate', duration: dur });
      }
    }
  } else {
    // Standard and Pro: generate 3-15s, each extend 3-10s, max 30s per scene.
    if (roundedSeconds <= 15) {
      clips.push({ kind: 'generate', duration: Math.max(3, roundedSeconds) });
    } else if (roundedSeconds <= 25) {
      // 16..25s fits in 1 generate (3..15s) + 1 extend (3..10s) with 0 overshoot.
      const generateDur = Math.min(15, roundedSeconds - 3);
      const extendDur = roundedSeconds - generateDur;
      clips.push({ kind: 'generate', duration: generateDur });
      clips.push({ kind: 'extend', duration: extendDur });
    } else if (roundedSeconds <= 30) {
      // 26..30s needs 2 extends (each 3..10s): keep generate=15, first extend <=10 leaving >=3 for second extend.
      const remainder = roundedSeconds - 15; // 11..15
      const firstExtend = Math.min(10, remainder - 3); // 8..10
      const secondExtend = remainder - firstExtend; // 3..5
      clips.push({ kind: 'generate', duration: 15 });
      clips.push({ kind: 'extend', duration: firstExtend });
      clips.push({ kind: 'extend', duration: secondExtend });
    } else {
      let remaining = roundedSeconds;
      while (remaining > 0) {
        const chunk = remaining > 15 ? 15 : Math.max(3, remaining);
        clips.push({ kind: 'generate', duration: chunk });
        remaining -= remaining > 15 ? 15 : remaining;
      }
    }
  }

  const totalBilledSeconds = clips.reduce((acc, c) => acc + c.duration, 0);
  return {
    tier,
    requestedSeconds: durationSeconds,
    roundedSeconds,
    clips,
    totalBilledSeconds,
    overshootSeconds: Math.max(0, totalBilledSeconds - roundedSeconds),
  };
}

/**
 * Plans multi-scene clips for Story Mode.
 * Every clip is a distinct 'generate' scene (with its own keyframe or last-frame seed)
 * so per-scene style-locked prompts, sfx_prompt, and recurring characters apply per scene.
 */
export function planStoryScenes(
  tier: VideoTier,
  durationSeconds: number,
): PlannedVideoClipSchedule {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Video duration must be greater than 0 seconds.');
  }
  const roundedSeconds = Math.ceil(durationSeconds);
  const clips: PlannedVideoClip[] = [];

  if (tier === 'lite') {
    if (roundedSeconds === 8) {
      clips.push({ kind: 'generate', duration: 4 }, { kind: 'generate', duration: 4 });
    } else {
      const base = planBilledSeconds('lite', roundedSeconds);
      clips.push(...base.clips);
    }
  } else {
    if (roundedSeconds <= 7) {
      clips.push({ kind: 'generate', duration: Math.max(3, roundedSeconds) });
    } else {
      // Split into 2+ balanced generate scenes (typically ~6-8s each, bounded to 3..15s)
      const minScenes = Math.ceil(roundedSeconds / 15);
      const maxScenes = Math.floor(roundedSeconds / 3);
      const desiredScenes = Math.max(2, Math.round(roundedSeconds / 7));
      const sceneCount = Math.max(minScenes, Math.min(maxScenes, desiredScenes));
      const baseDur = Math.floor(roundedSeconds / sceneCount);
      const extra = roundedSeconds % sceneCount;
      for (let i = 0; i < sceneCount; i++) {
        clips.push({
          kind: 'generate',
          duration: baseDur + (i < extra ? 1 : 0),
        });
      }
    }
  }

  const totalBilledSeconds = clips.reduce((acc, c) => acc + c.duration, 0);
  return {
    tier,
    requestedSeconds: durationSeconds,
    roundedSeconds,
    clips,
    totalBilledSeconds,
    overshootSeconds: Math.max(0, totalBilledSeconds - roundedSeconds),
  };
}

export function computeVideoPlanWholesaleUsd(
  apiCostScriptPerChapterUsd = DEFAULT_ADMIN_UNIT_COSTS.api_cost_script_per_chapter_usd,
): number {
  const unit = Math.max(0.0005, Number(apiCostScriptPerChapterUsd) || 0.002);
  // Story planning performs 2 Gemini text calls (script + scenes breakdown)
  return Number((unit * 2).toFixed(6));
}

export function computeVideoPlanMinCreditsFloor(params?: {
  creditValueXaf?: number;
  usdToXaf?: number;
  apiCostScriptPerChapterUsd?: number;
}): number {
  const cv =
    params?.creditValueXaf && params.creditValueXaf > 0
      ? params.creditValueXaf
      : DEFAULT_VIDEO_PRICING_SETTINGS.credit_value_xaf;
  const fx =
    params?.usdToXaf && params.usdToXaf > 0
      ? params.usdToXaf
      : DEFAULT_VIDEO_PRICING_SETTINGS.usd_to_xaf;
  const creditValueUsd = cv / fx;
  const wholesaleUsd = computeVideoPlanWholesaleUsd(params?.apiCostScriptPerChapterUsd);
  return Math.max(1, Math.ceil((wholesaleUsd * MIN_MARGIN_FLOOR) / creditValueUsd));
}

export function computeVideoPlanMarginStats(
  settings: Partial<Pick<VideoPricingSettings, 'video_plan_credits_flat' | 'credit_value_xaf' | 'usd_to_xaf'>> = {},
  apiCostScriptPerChapterUsd = DEFAULT_ADMIN_UNIT_COSTS.api_cost_script_per_chapter_usd,
): {
  credits: number;
  minCreditsFloor: number;
  wholesaleUsd: number;
  revenueUsd: number;
  effectiveMargin: number;
  belowFloor: boolean;
} {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...settings };
  const cv = s.credit_value_xaf > 0 ? s.credit_value_xaf : DEFAULT_VIDEO_PRICING_SETTINGS.credit_value_xaf;
  const fx = s.usd_to_xaf > 0 ? s.usd_to_xaf : DEFAULT_VIDEO_PRICING_SETTINGS.usd_to_xaf;
  const creditValueUsd = cv / fx;
  const credits = Math.max(0, Math.round(s.video_plan_credits_flat));
  const wholesaleUsd = computeVideoPlanWholesaleUsd(apiCostScriptPerChapterUsd);
  const minCreditsFloor = computeVideoPlanMinCreditsFloor({
    creditValueXaf: cv,
    usdToXaf: fx,
    apiCostScriptPerChapterUsd,
  });
  const revenueUsd = Number((credits * creditValueUsd).toFixed(6));
  const effectiveMargin =
    wholesaleUsd > 0 ? Number((revenueUsd / wholesaleUsd).toFixed(2)) : 0;
  return {
    credits,
    minCreditsFloor,
    wholesaleUsd,
    revenueUsd,
    effectiveMargin,
    belowFloor: effectiveMargin < MIN_MARGIN_FLOOR,
  };
}

/**
 * UGC Plan stage covers: 1 photo analysis + up to 3 concepts passes (1 initial + 2 free regens) + script/shot list/ad copy.
 */
export function computeUgcPlanWholesaleUsd(
  apiCostScriptPerChapterUsd = DEFAULT_ADMIN_UNIT_COSTS.api_cost_script_per_chapter_usd,
  apiCostRefAnalysisUsd = DEFAULT_ADMIN_UNIT_COSTS.api_cost_ref_analysis_usd,
): number {
  const textUnit = Math.max(0.0005, Number(apiCostScriptPerChapterUsd) || 0.003);
  const visionUnit = Math.max(0.0005, Number(apiCostRefAnalysisUsd) || 0.002);
  // 1 vision sheet extraction + 3 concept passes (incl. 2 free regens) + 1 script/shot/adcopy call
  return Number((visionUnit + textUnit * 4).toFixed(6));
}

export function computeUgcPlanMinCreditsFloor(params?: {
  creditValueXaf?: number;
  usdToXaf?: number;
  apiCostScriptPerChapterUsd?: number;
  apiCostRefAnalysisUsd?: number;
}): number {
  const cv =
    params?.creditValueXaf && params.creditValueXaf > 0
      ? params.creditValueXaf
      : DEFAULT_VIDEO_PRICING_SETTINGS.credit_value_xaf;
  const fx =
    params?.usdToXaf && params.usdToXaf > 0
      ? params.usdToXaf
      : DEFAULT_VIDEO_PRICING_SETTINGS.usd_to_xaf;
  const creditValueUsd = cv / fx;
  const wholesaleUsd = computeUgcPlanWholesaleUsd(
    params?.apiCostScriptPerChapterUsd,
    params?.apiCostRefAnalysisUsd,
  );
  return Math.max(1, Math.ceil((wholesaleUsd * MIN_MARGIN_FLOOR) / creditValueUsd));
}

/**
 * Builds a PlannedVideoClipSchedule from explicit edited scene durations (Story mode draft edits).
 */
export function planClipsFromSceneDurations(
  tier: VideoTier,
  sceneDurations: number[],
): PlannedVideoClipSchedule {
  const safeDurations = sceneDurations
    .filter((d) => Number.isFinite(d) && d > 0)
    .map((d) => Math.max(1, Math.round(d)));
  if (safeDurations.length === 0) {
    throw new Error('At least one valid scene duration is required.');
  }
  const clips: PlannedVideoClip[] = [];
  for (const dur of safeDurations) {
    const sub = planBilledSeconds(tier, dur);
    clips.push(...sub.clips);
  }
  const requestedSeconds = safeDurations.reduce((sum, d) => sum + d, 0);
  const totalBilledSeconds = clips.reduce((sum, c) => sum + c.duration, 0);
  return {
    tier,
    requestedSeconds,
    roundedSeconds: requestedSeconds,
    clips,
    totalBilledSeconds,
    overshootSeconds: Math.max(0, totalBilledSeconds - requestedSeconds),
  };
}

export interface ProposedHybridSceneSpec {
  source_type: 'ai_clip' | 'animated_image';
}

/**
 * Selects key scenes for AI video ('ai_clip') using video_animated_fraction,
 * prioritizing opening, turning point, and climax first. Remaining scenes become
 * 'animated_image' scenes using the existing image + motion pipeline.
 */
export function proposeHybridSceneTypes(
  sceneCount: number,
  animatedFraction = DEFAULT_VIDEO_PRICING_SETTINGS.video_animated_fraction,
): Array<'ai_clip' | 'animated_image'> {
  if (!Number.isFinite(sceneCount) || sceneCount <= 0) {
    return [];
  }
  const n = Math.floor(sceneCount);
  if (n === 1) {
    return ['ai_clip'];
  }
  const fraction = Math.max(
    0.05,
    Math.min(1, Number.isFinite(animatedFraction) ? animatedFraction : DEFAULT_VIDEO_PRICING_SETTINGS.video_animated_fraction),
  );
  if (fraction >= 1) {
    return Array.from({ length: n }, () => 'ai_clip');
  }

  const targetAiCount = Math.max(1, Math.min(n - 1, Math.round(n * fraction)));

  // Priority order: opening (0), turning point (middle), climax (penultimate or final), finale (n - 1), then spread outward
  const priorityOrder: number[] = [];
  const pushUnique = (idx: number) => {
    if (idx >= 0 && idx < n && !priorityOrder.includes(idx)) {
      priorityOrder.push(idx);
    }
  };

  pushUnique(0); // Opening
  pushUnique(Math.floor(n / 2)); // Turning point
  pushUnique(n >= 5 ? n - 2 : n - 1); // Climax
  pushUnique(n - 1); // Finale / resolution peak

  // Fill remaining scenes deterministically by dramatic spread
  for (let step = 1; priorityOrder.length < n && step < n; step++) {
    pushUnique(Math.floor(n / 2) - step);
    pushUnique(Math.floor(n / 2) + step);
    pushUnique(step);
    pushUnique(n - 1 - step);
  }
  for (let i = 0; i < n; i++) {
    pushUnique(i);
  }

  const aiIndices = new Set(priorityOrder.slice(0, targetAiCount));
  return Array.from({ length: n }, (_, i) => (aiIndices.has(i) ? 'ai_clip' : 'animated_image'));
}

export interface VideoQuoteSceneInput {
  source_type?: 'ai_clip' | 'animated_image';
  duration_seconds: number;
  features_character?: boolean;
  sfx_prompt?: string;
}

export interface VideoQuoteInput {
  tier: VideoTier;
  durationSeconds: number;
  mode: VideoMode;
  orientation?: AspectRatio;
  visualDensity?: VisualDensity;
  includeKeyframes: boolean;
  sfx: boolean;
  premiumVoice: boolean;
  narration?: boolean;
  storyMode?: boolean;
  hasCharacter?: boolean;
  characterMode?: CharacterConsistencyMode;
  chainLastFrame?: boolean;
  styleMultiplier?: number;
  narrationCharacters?: number;
  sceneDurations?: number[];
  sceneTypes?: Array<'ai_clip' | 'animated_image'>;
  scenes?: VideoQuoteSceneInput[];
  includePlanFee?: boolean;
  planCreditsOverride?: number;
  sfxApplyToAnimatedScenes?: boolean;
  settings?: Partial<VideoPricingSettings>;
  prices?: Partial<Record<string, number>>;
}

export interface VideoQuoteLineItem {
  key: string;
  label: string;
  unit: string;
  quantity: number;
  credits: number;
  xaf: number;
}

export interface VideoQuoteBreakdown {
  tier: VideoTier;
  mode: VideoMode;
  orientation: AspectRatio;
  narration: boolean;
  story_mode?: boolean;
  scene_count?: number;
  keyframe_count?: number;
  ai_clip_count?: number;
  animated_image_count?: number;
  animated_image_credits?: number;
  ai_clip_seconds?: number;
  duration_seconds: number;
  max_duration_seconds: number;
  animated_target_seconds: number;
  clip_plan: PlannedVideoClipSchedule;
  credits_per_sec_video: number;
  effective_margin_video: number;
  credit_value_xaf: number;
  usd_to_xaf: number;
  ai_video_credits: number;
  script_credits: number;
  plan_credits: number;
  keyframe_credits: number;
  voice_credits: number;
  premium_voice_credits: number;
  render_credits: number;
  sfx_credits: number;
  sfx_seconds: number;
  captions_credits: number;
  music_credits: number;
  total_credits: number;
  total_xaf: number;
  estimated_wholesale_usd: number;
  estimated_margin_xaf: number;
  estimated_margin_pct: number;
  lines: VideoQuoteLineItem[];
}

export function assertVideoSettingsValidForQuote(
  tier: VideoTier,
  durationSeconds: number,
  settings: VideoPricingSettings,
  options: { sfx: boolean; premiumVoice: boolean },
): void {
  if (!Number.isFinite(settings.credit_value_xaf) || settings.credit_value_xaf <= 0) {
    throw new Error('credit_value_xaf must be greater than 0.');
  }
  if (!Number.isFinite(settings.usd_to_xaf) || settings.usd_to_xaf <= 0) {
    throw new Error('usd_to_xaf must be greater than 0.');
  }
  const tierSpec = VIDEO_TIER_SPECS[tier];
  const tierMargin = settings[tierSpec.marginSettingKey];
  if (!Number.isFinite(tierMargin) || tierMargin < MIN_MARGIN_FLOOR) {
    throw new Error(
      `${tierSpec.label} margin (${tierMargin}) is below the minimum floor of ${MIN_MARGIN_FLOOR}.`,
    );
  }
  if (options.sfx && (!Number.isFinite(settings.sfx_margin) || settings.sfx_margin < MIN_MARGIN_FLOOR)) {
    throw new Error(
      `Sound effects margin (${settings.sfx_margin}) is below the minimum floor of ${MIN_MARGIN_FLOOR}.`,
    );
  }
  if (
    options.premiumVoice &&
    (!Number.isFinite(settings.voice_eleven_v3_margin) ||
      settings.voice_eleven_v3_margin < MIN_MARGIN_FLOOR)
  ) {
    throw new Error(
      `ElevenLabs voice margin (${settings.voice_eleven_v3_margin}) is below the minimum floor of ${MIN_MARGIN_FLOOR}.`,
    );
  }

  const effectiveMax = Math.min(
    VIDEO_MAX_DURATION_HARD_CAP_SECONDS,
    Math.max(15, Math.round(settings.video_max_duration_seconds)),
  );
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Duration must be greater than 0 seconds.');
  }
  if (durationSeconds > effectiveMax) {
    throw new Error(
      `Requested duration (${durationSeconds}s) exceeds video_max_duration_seconds (${effectiveMax}s).`,
    );
  }
}

export function quoteVideo(input: VideoQuoteInput): VideoQuoteBreakdown {
  const settings: VideoPricingSettings = {
    ...DEFAULT_VIDEO_PRICING_SETTINGS,
    ...(input.settings ?? {}),
  };
  assertVideoSettingsValidForQuote(input.tier, input.durationSeconds, settings, {
    sfx: input.sfx,
    premiumVoice: input.premiumVoice,
  });

  const orientation: AspectRatio = input.orientation === '16:9' ? '16:9' : '9:16';
  const visualDensity: VisualDensity = input.visualDensity ?? 'rich';
  const effectiveMaxDuration = Math.min(
    VIDEO_MAX_DURATION_HARD_CAP_SECONDS,
    Math.max(15, Math.round(settings.video_max_duration_seconds)),
  );

  const baseQuote = calculateCreditQuote({
    durationSeconds: input.durationSeconds,
    aspectRatio: orientation,
    visualDensity,
    hasCharacter: false,
    voiceTier: 'standard',
    prices: input.prices,
  });

  const isStoryMode = Boolean(input.storyMode);
  const hasExplicitScenesObj = Array.isArray(input.scenes) && input.scenes.length > 0;
  const hasExplicitSceneDurs = Array.isArray(input.sceneDurations) && input.sceneDurations.length > 0;
  const hasExplicitScenes = hasExplicitScenesObj || hasExplicitSceneDurs;

  const charMode: CharacterConsistencyMode =
    input.hasCharacter && input.characterMode !== 'off'
      ? input.characterMode ?? 'every_scene'
      : 'off';
  const styleMult = Math.max(1, Number(input.styleMultiplier ?? 1));
  const landscapeMult =
    orientation === '16:9'
      ? Number(input.prices?.landscape_multiplier ?? DEFAULT_PRICE_TABLE.landscape_multiplier)
      : 1;
  const stdImageCredits = Number(input.prices?.image_standard ?? DEFAULT_PRICE_TABLE.image_standard);
  const charImageCredits = Number(input.prices?.image_character ?? DEFAULT_PRICE_TABLE.image_character);

  let resolvedScenes: Array<{
    source_type: 'ai_clip' | 'animated_image';
    duration_seconds: number;
    features_character?: boolean;
    sfx_prompt?: string;
  }> | null = null;

  if (hasExplicitScenesObj) {
    resolvedScenes = input.scenes!.map((s, idx) => ({
      source_type:
        s.source_type === 'animated_image'
          ? 'animated_image'
          : s.source_type === 'ai_clip'
            ? 'ai_clip'
            : input.sceneTypes?.[idx] ?? 'ai_clip',
      duration_seconds: Math.max(1, Math.round(Number(s.duration_seconds) || 1)),
      features_character: s.features_character,
      sfx_prompt: s.sfx_prompt,
    }));
  } else if (hasExplicitSceneDurs) {
    const proposed =
      input.mode === 'hybrid' && !input.sceneTypes
        ? proposeHybridSceneTypes(input.sceneDurations!.length, settings.video_animated_fraction)
        : null;
    resolvedScenes = input.sceneDurations!.map((dur, idx) => ({
      source_type: input.sceneTypes?.[idx] ?? proposed?.[idx] ?? 'ai_clip',
      duration_seconds: Math.max(1, Math.round(Number(dur) || 1)),
    }));
  } else if (isStoryMode && input.mode === 'hybrid') {
    const fullStorySchedule = planStoryScenes(input.tier, input.durationSeconds);
    const proposed = proposeHybridSceneTypes(
      fullStorySchedule.clips.length,
      settings.video_animated_fraction,
    );
    resolvedScenes = fullStorySchedule.clips.map((c, idx) => ({
      source_type: proposed[idx] ?? 'animated_image',
      duration_seconds: c.duration,
    }));
  }

  let animatedTargetSeconds =
    input.mode === 'hybrid'
      ? Math.max(1, input.durationSeconds * settings.video_animated_fraction)
      : input.durationSeconds;

  let clipPlan: PlannedVideoClipSchedule;
  if (resolvedScenes) {
    const aiDurations = resolvedScenes
      .filter((s) => s.source_type === 'ai_clip')
      .map((s) => s.duration_seconds);
    animatedTargetSeconds = aiDurations.reduce((sum, d) => sum + d, 0);
    clipPlan =
      aiDurations.length > 0
        ? planClipsFromSceneDurations(input.tier, aiDurations)
        : {
            tier: input.tier,
            requestedSeconds: 0,
            roundedSeconds: 0,
            clips: [],
            totalBilledSeconds: 0,
            overshootSeconds: 0,
          };
  } else if (isStoryMode) {
    clipPlan = planStoryScenes(input.tier, animatedTargetSeconds);
  } else {
    clipPlan = planBilledSeconds(input.tier, animatedTargetSeconds);
  }

  const tierPricing = getVideoTierPricing(input.tier, settings);
  const aiVideoCredits = Math.round(clipPlan.totalBilledSeconds * tierPricing.creditsPerSec);

  const storySceneCount = resolvedScenes ? resolvedScenes.length : clipPlan.clips.length;
  let aiClipCount = resolvedScenes
    ? resolvedScenes.filter((s) => s.source_type === 'ai_clip').length
    : clipPlan.clips.length;
  let animatedImageCount = resolvedScenes
    ? resolvedScenes.filter((s) => s.source_type === 'animated_image').length
    : 0;

  let keyframeCount = 0;
  let keyframeCredits = 0;
  let animatedImageCredits = 0;

  if (resolvedScenes) {
    const animatedScenes = resolvedScenes.filter((s) => s.source_type === 'animated_image');
    const aiKeyframesNeeded = resolvedScenes.filter((s, idx) => {
      if (s.source_type !== 'ai_clip' || !input.includeKeyframes) return false;
      if (!input.chainLastFrame) return true;
      return idx === 0 || resolvedScenes![idx - 1].source_type !== 'ai_clip';
    });

    const allAllAiClips = animatedScenes.length === 0;
    if (allAllAiClips) {
      if (input.includeKeyframes) {
        keyframeCount = input.chainLastFrame ? 1 : storySceneCount;
        const charKeyframes = getCharacterSceneCount(keyframeCount, charMode);
        const stdKeyframes = Math.max(0, keyframeCount - charKeyframes);
        keyframeCredits = Math.round(
          (charKeyframes * charImageCredits + stdKeyframes * stdImageCredits) *
            styleMult *
            landscapeMult,
        );
      }
    } else {
      // Hybrid or mixed explicit scenes: every animated_image scene pays for its still image,
      // plus any ai_clip keyframe scenes needed (when includeKeyframes is enabled).
      const stillScenesList = [
        ...animatedScenes.map((s) => ({ kind: 'animated_image' as const, scene: s })),
        ...aiKeyframesNeeded.map((s) => ({ kind: 'ai_clip' as const, scene: s })),
      ];
      keyframeCount = stillScenesList.length;
      if (keyframeCount > 0) {
        const hasExplicitFeaturesChar = stillScenesList.some(
          (item) => typeof item.scene.features_character === 'boolean',
        );
        let charAnimated = 0;
        let stdAnimated = 0;
        let charAiKf = 0;
        let stdAiKf = 0;

        if (charMode === 'off') {
          stdAnimated = animatedScenes.length;
          stdAiKf = aiKeyframesNeeded.length;
        } else if (charMode === 'every_scene' && hasExplicitFeaturesChar) {
          for (const item of stillScenesList) {
            const usesChar = item.scene.features_character !== false;
            if (item.kind === 'animated_image') {
              if (usesChar) charAnimated++;
              else stdAnimated++;
            } else {
              if (usesChar) charAiKf++;
              else stdAiKf++;
            }
          }
        } else {
          const totalChar = getCharacterSceneCount(keyframeCount, charMode);
          // Allocate character images to animated scenes + ai keyframes proportionally
          charAnimated = Math.min(animatedScenes.length, totalChar);
          charAiKf = Math.min(aiKeyframesNeeded.length, Math.max(0, totalChar - charAnimated));
          stdAnimated = animatedScenes.length - charAnimated;
          stdAiKf = aiKeyframesNeeded.length - charAiKf;
        }

        animatedImageCredits = Math.round(
          (charAnimated * charImageCredits + stdAnimated * stdImageCredits) *
            styleMult *
            landscapeMult,
        );
        const aiKeyframeCredits = Math.round(
          (charAiKf * charImageCredits + stdAiKf * stdImageCredits) * styleMult * landscapeMult,
        );
        keyframeCredits = animatedImageCredits + aiKeyframeCredits;
      }
    }
  } else if (isStoryMode) {
    if (input.includeKeyframes) {
      keyframeCount = input.chainLastFrame ? 1 : storySceneCount;
      const charKeyframes = getCharacterSceneCount(keyframeCount, charMode);
      const stdKeyframes = Math.max(0, keyframeCount - charKeyframes);
      keyframeCredits = Math.round(
        (charKeyframes * charImageCredits + stdKeyframes * stdImageCredits) *
          styleMult *
          landscapeMult,
      );
    }
  } else {
    if (input.mode === 'hybrid') {
      const totalScenes = Math.max(2, baseQuote.scene_count);
      const proposedAiCount = Math.max(
        1,
        Math.min(totalScenes - 1, Math.round(totalScenes * settings.video_animated_fraction)),
      );
      aiClipCount = clipPlan.clips.length;
      animatedImageCount = Math.max(1, totalScenes - proposedAiCount);
      if (input.includeKeyframes) {
        keyframeCredits = baseQuote.images;
        keyframeCount = baseQuote.scene_count;
      } else {
        keyframeCount = animatedImageCount;
        animatedImageCredits = Math.round(
          animatedImageCount * stdImageCredits * styleMult * landscapeMult,
        );
        keyframeCredits = animatedImageCredits;
      }
    } else {
      keyframeCredits = input.includeKeyframes ? baseQuote.images : 0;
      keyframeCount = input.includeKeyframes ? baseQuote.scene_count : 0;
    }
  }

  const includeNarration = input.narration !== false;
  let voiceCredits = 0;
  let premiumVoiceCredits = 0;
  let premiumVoiceWholesaleUsd = 0;
  if (includeNarration) {
    if (input.premiumVoice) {
      const estChars =
        typeof input.narrationCharacters === 'number' && input.narrationCharacters > 0
          ? Math.round(input.narrationCharacters)
          : getScriptWordTarget(input.durationSeconds, 2.5, visualDensity) * 6;
      const creditValueUsd = settings.credit_value_xaf / settings.usd_to_xaf;
      premiumVoiceWholesaleUsd =
        (estChars / 1000) * settings.api_cost_voice_eleven_v3_per_1k_chars_usd;
      premiumVoiceCredits = Math.max(
        1,
        Math.ceil((premiumVoiceWholesaleUsd * settings.voice_eleven_v3_margin) / creditValueUsd),
      );
    } else {
      voiceCredits = baseQuote.voice;
    }
  }

  let sfxCredits = 0;
  let sfxSeconds = 0;
  let sfxWholesaleUsd = 0;
  if (input.sfx) {
    const sfxPricing = getSfxPricing(settings);
    const applyAnimated =
      input.sfxApplyToAnimatedScenes ?? settings.sfx_apply_to_animated_scenes;
    let eligibleSfxScenes = 0;
    let totalEligibleSfxSec = 0;

    if (resolvedScenes) {
      for (const sc of resolvedScenes) {
        // Explicit empty string means user cleared sfx_prompt in plan review -> skip
        if (typeof sc.sfx_prompt === 'string' && sc.sfx_prompt.trim() === '') {
          continue;
        }
        const isEligible =
          sc.source_type === 'animated_image' ||
          (sc.source_type === 'ai_clip' && applyAnimated);
        if (!isEligible) continue;
        eligibleSfxScenes += 1;
        totalEligibleSfxSec += Math.max(
          0.5,
          Math.min(22, Math.min(sc.duration_seconds, sfxPricing.secondsPerScene)),
        );
      }
    } else if (input.mode === 'full' && !isStoryMode) {
      if (applyAnimated) {
        for (const clip of clipPlan.clips) {
          eligibleSfxScenes += 1;
          totalEligibleSfxSec += Math.max(
            0.5,
            Math.min(22, Math.min(clip.duration, sfxPricing.secondsPerScene)),
          );
        }
      }
    } else if (isStoryMode) {
      if (applyAnimated) {
        for (const clip of clipPlan.clips) {
          eligibleSfxScenes += 1;
          totalEligibleSfxSec += Math.max(
            0.5,
            Math.min(22, Math.min(clip.duration, sfxPricing.secondsPerScene)),
          );
        }
      }
    } else {
      // Hybrid direct mode: animated_image scenes always eligible for SFX; ai_clip scenes only if applyAnimated
      const totalScenes = Math.max(2, baseQuote.scene_count);
      const animatedScenes = Math.max(
        1,
        Math.min(totalScenes - 1, Math.round(totalScenes * settings.video_animated_fraction)),
      );
      const stillScenes = Math.max(0, totalScenes - animatedScenes);
      eligibleSfxScenes = applyAnimated ? totalScenes : stillScenes;
      const avgSceneSec = input.durationSeconds / totalScenes;
      const perSceneSec = Math.max(
        0.5,
        Math.min(22, Math.min(avgSceneSec, sfxPricing.secondsPerScene)),
      );
      totalEligibleSfxSec = eligibleSfxScenes * perSceneSec;
    }

    if (eligibleSfxScenes > 0 && totalEligibleSfxSec > 0) {
      sfxSeconds = Math.max(1, Math.round(totalEligibleSfxSec));
      sfxCredits = Math.max(
        sfxPricing.minCredits,
        Math.ceil(totalEligibleSfxSec * sfxPricing.creditsPerSec),
      );
      sfxWholesaleUsd = totalEligibleSfxSec * sfxPricing.wholesaleUsdPerSec;
    }
  }

  const planCredits = input.includePlanFee
    ? Math.max(0, Math.round(input.planCreditsOverride ?? settings.video_plan_credits_flat))
    : 0;
  const scriptCredits = includeNarration || isStoryMode ? baseQuote.script : 0;
  const renderCredits = baseQuote.export;
  const captionsCredits = baseQuote.captions;
  const musicCredits = baseQuote.music;

  const toXaf = (credits: number) => Math.round(credits * settings.credit_value_xaf);

  const lines: VideoQuoteLineItem[] = [
    {
      key: `video_${input.tier}`,
      label: `${tierPricing.spec.label} (${clipPlan.clips.length} ${clipPlan.clips.length === 1 ? 'clip' : 'clips'})`,
      unit: 'sec',
      quantity: clipPlan.totalBilledSeconds,
      credits: aiVideoCredits,
      xaf: toXaf(aiVideoCredits),
    },
  ];

  if (planCredits > 0) {
    lines.push({
      key: 'plan',
      label: 'Story plan fee',
      unit: 'plan',
      quantity: 1,
      credits: planCredits,
      xaf: toXaf(planCredits),
    });
  }

  if (includeNarration || isStoryMode) {
    lines.push({
      key: 'script',
      label: isStoryMode ? 'Story script & scene prompts' : 'Script & retention edit',
      unit: 'reel',
      quantity: 1,
      credits: scriptCredits,
      xaf: toXaf(scriptCredits),
    });
  }

  if (keyframeCredits > 0) {
    lines.push({
      key: 'keyframes',
      label:
        animatedImageCount > 0
          ? orientation === '16:9'
            ? 'Scene visuals & keyframes (16:9)'
            : 'Scene visuals & keyframes'
          : orientation === '16:9'
            ? 'Keyframe visuals (16:9)'
            : 'Keyframe visuals',
      unit: 'scenes',
      quantity: isStoryMode
        ? keyframeCount
        : Math.max(keyframeCount, getSceneCountForDuration(input.durationSeconds, visualDensity)),
      credits: keyframeCredits,
      xaf: toXaf(keyframeCredits),
    });
  }

  if (includeNarration) {
    if (input.premiumVoice) {
      lines.push({
        key: 'voice_eleven_v3',
        label: 'ElevenLabs Eleven v3 voice',
        unit: 'sec',
        quantity: Math.round(input.durationSeconds),
        credits: premiumVoiceCredits,
        xaf: toXaf(premiumVoiceCredits),
      });
    } else {
      lines.push({
        key: 'voice_standard',
        label: 'Standard narrator voice',
        unit: 'sec',
        quantity: Math.round(input.durationSeconds),
        credits: voiceCredits,
        xaf: toXaf(voiceCredits),
      });
    }
  }

  if (sfxCredits > 0) {
    lines.push({
      key: 'sfx',
      label: 'AI sound effects',
      unit: 'sec',
      quantity: sfxSeconds,
      credits: sfxCredits,
      xaf: toXaf(sfxCredits),
    });
  }

  lines.push({
    key: 'render',
    label: orientation === '16:9' ? '1920x1080 HD render' : '1080x1920 HD render',
    unit: input.durationSeconds <= 90 ? '30s block' : 'min',
    quantity: input.durationSeconds <= 90 ? Math.ceil(input.durationSeconds / 30) : Math.ceil(input.durationSeconds / 60),
    credits: renderCredits,
    xaf: toXaf(renderCredits),
  });

  const totalCredits = Math.round(
    aiVideoCredits +
      planCredits +
      scriptCredits +
      keyframeCredits +
      voiceCredits +
      premiumVoiceCredits +
      sfxCredits +
      renderCredits +
      captionsCredits +
      musicCredits,
  );
  const totalXaf = Math.round(totalCredits * settings.credit_value_xaf);

  // Wholesale USD estimate across active lines
  const aiVideoWholesaleUsd =
    clipPlan.totalBilledSeconds * tierPricing.wholesaleUsdPerSec * settings.video_retry_buffer;
  const planWholesaleUsd = planCredits > 0 ? computeVideoPlanWholesaleUsd() : 0;
  const scriptStages = (baseQuote.chapters_count ?? 0) > 0 ? (baseQuote.chapters_count ?? 0) + 2 : 3;
  const scriptWholesaleUsd =
    includeNarration || isStoryMode
      ? scriptStages * DEFAULT_ADMIN_UNIT_COSTS.api_cost_script_per_chapter_usd
      : 0;
  const keyframesWholesaleUsd =
    keyframeCredits > 0
      ? (isStoryMode || resolvedScenes ? keyframeCount : baseQuote.scene_count) *
        DEFAULT_ADMIN_UNIT_COSTS.api_cost_image_usd *
        (orientation === '16:9' ? 1.05 : 1)
      : 0;
  const stdVoiceWholesaleUsd =
    !includeNarration || input.premiumVoice
      ? 0
      : ((input.durationSeconds * 13.8) / 1000) * DEFAULT_ADMIN_UNIT_COSTS.api_cost_tts_per_1k_chars_usd;

  const estimatedWholesaleUsd = Number(
    (
      aiVideoWholesaleUsd +
      planWholesaleUsd +
      scriptWholesaleUsd +
      keyframesWholesaleUsd +
      stdVoiceWholesaleUsd +
      premiumVoiceWholesaleUsd +
      sfxWholesaleUsd
    ).toFixed(4),
  );
  const estimatedCostXaf = Math.round(estimatedWholesaleUsd * settings.usd_to_xaf);
  const estimatedMarginXaf = totalXaf - estimatedCostXaf;
  const estimatedMarginPct =
    totalXaf > 0 ? Number(((estimatedMarginXaf / totalXaf) * 100).toFixed(1)) : 0;

  return {
    tier: input.tier,
    mode: input.mode,
    orientation,
    narration: includeNarration,
    ...(isStoryMode
      ? {
          story_mode: true,
          scene_count: storySceneCount,
          keyframe_count: keyframeCount,
        }
      : {}),
    ...(input.mode === 'hybrid' || resolvedScenes
      ? {
          ai_clip_count: aiClipCount,
          animated_image_count: animatedImageCount,
          animated_image_credits: animatedImageCredits,
          ai_clip_seconds: clipPlan.totalBilledSeconds,
        }
      : {}),
    duration_seconds: Math.round(input.durationSeconds),
    max_duration_seconds: effectiveMaxDuration,
    animated_target_seconds: Number(animatedTargetSeconds.toFixed(2)),
    clip_plan: clipPlan,
    credits_per_sec_video: tierPricing.creditsPerSec,
    effective_margin_video: tierPricing.effectiveMargin,
    credit_value_xaf: settings.credit_value_xaf,
    usd_to_xaf: settings.usd_to_xaf,
    ai_video_credits: aiVideoCredits,
    script_credits: scriptCredits,
    plan_credits: planCredits,
    keyframe_credits: keyframeCredits,
    voice_credits: voiceCredits,
    premium_voice_credits: premiumVoiceCredits,
    render_credits: renderCredits,
    sfx_credits: sfxCredits,
    sfx_seconds: sfxSeconds,
    captions_credits: captionsCredits,
    music_credits: musicCredits,
    total_credits: totalCredits,
    total_xaf: totalXaf,
    estimated_wholesale_usd: estimatedWholesaleUsd,
    estimated_margin_xaf: estimatedMarginXaf,
    estimated_margin_pct: estimatedMarginPct,
    lines,
  };
}

/**
 * Classifies account tier strictly from a CreditBalance payload without changing getUserCreditBalance.
 * Paid if plan_credits > 0, topup_credits > 0, or a non-free active plan that has not expired.
 */
export function getAccountTier(
  balance: Pick<
    CreditBalance,
    'plan_credits' | 'topup_credits' | 'active_plan_code' | 'plan_expires_at'
  >,
  nowMs = Date.now(),
): AccountTier {
  if ((balance.plan_credits ?? 0) > 0 || (balance.topup_credits ?? 0) > 0) {
    return 'paid';
  }
  const planCode = (balance.active_plan_code ?? '').trim().toLowerCase();
  if (planCode && planCode !== 'free') {
    if (!balance.plan_expires_at) {
      return 'paid';
    }
    const expMs = Date.parse(balance.plan_expires_at);
    if (Number.isFinite(expMs) && expMs > nowMs) {
      return 'paid';
    }
  }
  return 'free';
}

export function resolveGeminiAccountTier(
  balance: Pick<
    CreditBalance,
    'plan_credits' | 'topup_credits' | 'active_plan_code' | 'plan_expires_at'
  >,
  settings: Partial<Pick<VideoPricingSettings, 'pro_plan_codes'>> = {},
  nowMs = Date.now(),
): AccountTier | 'pro' {
  const baseTier = getAccountTier(balance, nowMs);
  if (baseTier !== 'paid') return 'free';
  const planCode = (balance.active_plan_code ?? '').trim().toLowerCase();
  if (!planCode) return 'paid';
  if (balance.plan_expires_at) {
    const expMs = Date.parse(balance.plan_expires_at);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return 'paid';
    }
  }
  const proCodes = Array.isArray(settings.pro_plan_codes)
    ? settings.pro_plan_codes.map((c) => c.trim().toLowerCase()).filter(Boolean)
    : [];
  return proCodes.includes(planCode) ? 'pro' : 'paid';
}

export function getGeminiTextConfig(
  accountTier: AccountTier | 'pro',
  task: GeminiTextTask,
  settings: Partial<
    Pick<
      VideoPricingSettings,
      'thinking_level_free' | 'thinking_level_paid' | 'thinking_level_pro' | 'script_model_pro'
    >
  > = {},
): { model: string; thinkingLevel: ThinkingLevel } {
  const s = { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...settings };
  const thinkingLevel: ThinkingLevel =
    accountTier === 'pro'
      ? s.thinking_level_pro
      : accountTier === 'paid'
        ? s.thinking_level_paid
        : s.thinking_level_free;

  if (
    accountTier === 'pro' &&
    (task === 'script' || task === 'story_script' || task === 'ugc_script')
  ) {
    return {
      model: s.script_model_pro || DEFAULT_VIDEO_PRICING_SETTINGS.script_model_pro,
      thinkingLevel,
    };
  }
  if (task === 'hook') {
    return { model: 'gemini-3.1-flash-lite', thinkingLevel };
  }
  return { model: 'gemini-4-hydrogen', thinkingLevel };
}

export type AdminSettingValidationResult =
  | { ok: true; normalizedValue: string }
  | { ok: false; error: string };

const NUMERIC_SETTING_BOUNDS: Record<
  string,
  { min: number; max: number; exclusiveMin?: boolean; integer?: boolean; label: string }
> = {
  credit_value_xaf: { min: 0, exclusiveMin: true, max: 100000, label: 'Credit value (XAF)' },
  usd_to_xaf: { min: 0, exclusiveMin: true, max: 100000, label: 'USD to XAF rate' },
  max_duration_minutes: { min: 2, max: 60, integer: true, label: 'Max duration (minutes)' },
  key_scenes_character_share: { min: 0.1, max: 1, label: 'Key scenes character share' },
  lipsync_max_clip_seconds: { min: 3, max: 30, integer: true, label: 'Lip-sync max clip (s)' },
  free_grant_amount: { min: 0, max: 100000, integer: true, label: 'Free grant amount' },
  topup_expiry_days: { min: 1, max: 3650, integer: true, label: 'Top-up expiry days' },
  draft_retention_days: { min: 1, max: 3650, integer: true, label: 'Untouched draft retention (days)' },
  daily_cost_alert_usd: { min: 0, max: 100000, label: 'Daily cost alert (USD)' },
  api_cost_image_usd: { min: 0, max: 100, label: 'Image unit cost (USD)' },
  api_cost_tts_per_1k_chars_usd: { min: 0, max: 100, label: 'TTS unit cost (USD/1k chars)' },
  api_cost_script_per_chapter_usd: { min: 0, max: 100, label: 'Script chapter cost (USD)' },
  api_cost_ref_analysis_usd: { min: 0, max: 100, label: 'Reference analysis cost (USD)' },
  api_cost_lipsync_kling_v2_std_usd: { min: 0, max: 100, label: 'Kling v2 Standard cost (USD/s)' },
  api_cost_lipsync_veed_fabric_480_usd: { min: 0, max: 100, label: 'VEED Fabric cost (USD/s)' },
  api_cost_lipsync_omnihuman_v2_usd: { min: 0, max: 100, label: 'OmniHuman v2 cost (USD/s)' },
  api_cost_lipsync_kling_v2_pro_usd: { min: 0, max: 100, label: 'Kling v2 Pro cost (USD/s)' },

  // Phase 1 video & audio settings
  api_cost_video_lite_usd_per_sec: { min: 0, exclusiveMin: true, max: 100, label: 'Lite video wholesale (USD/s)' },
  video_margin_lite: { min: MIN_MARGIN_FLOOR, max: 50, label: 'Lite video margin' },
  api_cost_video_standard_usd_per_sec: { min: 0, exclusiveMin: true, max: 100, label: 'Standard video wholesale (USD/s)' },
  video_margin_standard: { min: MIN_MARGIN_FLOOR, max: 50, label: 'Standard video margin' },
  api_cost_video_pro_usd_per_sec: { min: 0, exclusiveMin: true, max: 100, label: 'Pro video wholesale (USD/s)' },
  video_margin_pro: { min: MIN_MARGIN_FLOOR, max: 50, label: 'Pro video margin' },
  video_retry_buffer: { min: 1.0, max: 5.0, label: 'Video retry buffer' },
  video_max_duration_seconds: {
    min: 15,
    max: VIDEO_MAX_DURATION_HARD_CAP_SECONDS,
    integer: true,
    label: 'Video max duration (s)',
  },
  video_animated_fraction: { min: 0.05, max: 1.0, label: 'Video animated fraction' },
  video_free_clip_seconds: { min: 1, max: 30, integer: true, label: 'Free video clip length (s)' },
  video_free_clips_per_account_month: {
    min: 0,
    max: 100,
    integer: true,
    label: 'Free video clips / account / month',
  },
  video_free_monthly_budget_usd: { min: 0, max: 100000, label: 'Free video monthly budget (USD)' },
  video_plan_credits_flat: { min: 1, max: 500, integer: true, label: 'Story plan flat charge (credits)' },
  video_plan_free_monthly_cap: {
    min: 0,
    max: 1000,
    integer: true,
    label: 'Free story plans / account / month',
  },
  enhance_prompt_free_monthly_cap: {
    min: 0,
    max: 10000,
    integer: true,
    label: 'Free enhance prompt cap / account / month',
  },
  api_cost_sfx_usd_per_sec: { min: 0, exclusiveMin: true, max: 100, label: 'Sound effects wholesale (USD/s)' },
  sfx_margin: { min: MIN_MARGIN_FLOOR, max: 50, label: 'Sound effects margin' },
  sfx_min_credits: { min: 0, max: 1000, integer: true, label: 'Sound effects minimum charge (credits)' },
  sfx_seconds_per_scene: { min: 1, max: 60, label: 'Sound effects seconds per scene' },
  sfx_mix_db: { min: -40, max: 0, label: 'Sound effects mix level (dB)' },
  admin_audio_test_usd_cap: {
    min: 0,
    exclusiveMin: true,
    max: 50,
    label: 'Admin audio test cap (USD)',
  },
  api_cost_voice_eleven_v3_per_1k_chars_usd: {
    min: 0,
    exclusiveMin: true,
    max: 100,
    label: 'ElevenLabs voice wholesale (USD/1k chars)',
  },
  voice_eleven_v3_margin: { min: MIN_MARGIN_FLOOR, max: 50, label: 'ElevenLabs voice margin' },
  voice_eleven_v3_chars_per_minute: {
    min: 100,
    max: 5000,
    integer: true,
    label: 'ElevenLabs characters per minute',
  },
  ugc_max_photos: { min: 1, max: 8, integer: true, label: 'UGC max product photos' },
  ugc_max_duration_seconds: {
    min: 10,
    max: UGC_MAX_DURATION_HARD_CAP_SECONDS,
    integer: true,
    label: 'UGC max duration (s)',
  },
  ugc_variants_max: { min: 1, max: 10, integer: true, label: 'UGC max ad variants' },
  ugc_retry_buffer_image: { min: 1.0, max: 5.0, label: 'UGC image retry buffer' },
  ugc_retry_buffer_video: { min: 1.0, max: 5.0, label: 'UGC video retry buffer' },
  ugc_qa_pass_score: { min: 0, max: 100, integer: true, label: 'UGC Vision QA pass score' },
  ugc_max_auto_retries: { min: 0, max: 5, integer: true, label: 'UGC max auto QA retries' },
  ugc_min_photo_px: { min: 200, max: 4096, integer: true, label: 'UGC min photo shorter side (px)' },
  ugc_plan_credits: { min: 1, max: 1000, integer: true, label: 'UGC plan credits' },
  ugc_concurrent_jobs_per_user: {
    min: 1,
    max: 20,
    integer: true,
    label: 'UGC concurrent jobs per user',
  },
  ugc_max_project_credits_cap: {
    min: 50,
    max: 100000,
    integer: true,
    label: 'UGC max project credits cap',
  },
  ugc_analyses_per_user_per_day: {
    min: 1,
    max: 500,
    integer: true,
    label: 'UGC analyses per user per day',
  },
  ugc_fallback_refund_pct: {
    min: 0,
    max: 100,
    integer: true,
    label: 'UGC fallback refund percentage',
  },
  api_cost_video_lite_silent_usd_per_sec: {
    min: 0,
    exclusiveMin: true,
    max: 100,
    label: 'Lite silent video wholesale (USD/s)',
  },
  niche_match_confidence_threshold: {
    min: 0.3,
    max: 0.95,
    label: 'AI niche match confidence threshold',
  },
};

const BOOLEAN_ADMIN_SETTING_KEYS = new Set([
  'video_enabled',
  'premium_voice_enabled',
  'sfx_enabled',
  'premium_voice_terms_confirmed',
  'sfx_apply_to_animated_scenes',
  'ugc_enabled',
]);

export function validateAdminSettingUpdate(
  key: unknown,
  value: unknown,
  contextSettings?: Partial<{
    credit_value_xaf: number;
    usd_to_xaf: number;
    api_cost_script_per_chapter_usd: number;
    api_cost_ref_analysis_usd: number;
  }>,
): AdminSettingValidationResult {
  if (typeof key !== 'string' || !key.trim() || key.length > 100) {
    return { ok: false, error: 'Setting key must be a non-empty string up to 100 characters.' };
  }
  if (key === 'admin_passcode_hash' || key === 'ugc_default_on_migrated') {
    return { ok: false, error: 'This setting cannot be modified via settings update.' };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: 'Setting value must be a string.' };
  }

  // Dedicated JSON validation branch for premium_voices BEFORE MAX_ADMIN_SETTING_VALUE_LENGTH
  if (key === 'premium_voices') {
    if (value.length > MAX_PREMIUM_VOICES_JSON_LENGTH) {
      return {
        ok: false,
        error: `premium_voices must not exceed ${MAX_PREMIUM_VOICES_JSON_LENGTH} characters.`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return { ok: false, error: 'premium_voices must be valid JSON.' };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, error: 'premium_voices must be a JSON array.' };
    }
    const normalized: PremiumVoiceEntry[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== 'object') {
        return { ok: false, error: `premium_voices[${i}] must be an object.` };
      }
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const falVoice = typeof rec.fal_voice === 'string' ? rec.fal_voice.trim() : '';
      const label = typeof rec.label === 'string' ? rec.label.trim() : '';
      const languageCode =
        typeof rec.language_code === 'string' ? rec.language_code.trim().toLowerCase() : '';
      const accent = typeof rec.accent === 'string' ? rec.accent.trim() : '';
      const gender = rec.gender === 'male' ? 'male' : rec.gender === 'female' ? 'female' : null;
      const category =
        rec.category === 'african_regional'
          ? 'african_regional'
          : rec.category === 'premium'
            ? 'premium'
            : null;
      const sampleRef = typeof rec.sample_ref === 'string' ? rec.sample_ref.trim() : '';
      if (!id || id.length > 80 || /\s/.test(id)) {
        return { ok: false, error: `premium_voices[${i}].id must be 1-80 non-space characters.` };
      }
      if (seenIds.has(id)) {
        return { ok: false, error: `Duplicate premium voice id: ${id}.` };
      }
      seenIds.add(id);
      if (!FAL_ELEVEN_V3_PRESET_SET.has(falVoice)) {
        return {
          ok: false,
          error: `premium_voices[${i}].fal_voice "${falVoice}" is not a verified fal Eleven v3 preset voice.`,
        };
      }
      if (!label || label.length > 100) {
        return { ok: false, error: `premium_voices[${i}].label must be 1-100 characters.` };
      }
      if (!/^[a-z]{2}$/.test(languageCode)) {
        return {
          ok: false,
          error: `premium_voices[${i}].language_code must be a 2-letter ISO code.`,
        };
      }
      if (!gender) {
        return { ok: false, error: `premium_voices[${i}].gender must be "female" or "male".` };
      }
      if (!category) {
        return {
          ok: false,
          error: `premium_voices[${i}].category must be "premium" or "african_regional".`,
        };
      }
      normalized.push({
        id,
        fal_voice: falVoice,
        label,
        language_code: languageCode,
        accent: accent.slice(0, 60),
        gender,
        category,
        sample_ref: sampleRef.slice(0, 500),
        enabled: Boolean(rec.enabled),
      });
    }
    return { ok: true, normalizedValue: JSON.stringify(normalized) };
  }

  if (value.length > MAX_ADMIN_SETTING_VALUE_LENGTH) {
    return {
      ok: false,
      error: `Setting value must not exceed ${MAX_ADMIN_SETTING_VALUE_LENGTH} characters.`,
    };
  }

  const trimmed = value.trim();

  if (BOOLEAN_ADMIN_SETTING_KEYS.has(key)) {
    const lower = trimmed.toLowerCase();
    if (lower !== 'true' && lower !== 'false') {
      return { ok: false, error: `${key} must be "true" or "false".` };
    }
    return { ok: true, normalizedValue: lower };
  }

  if (key === 'thinking_level_free' || key === 'thinking_level_paid' || key === 'thinking_level_pro') {
    const lower = trimmed.toLowerCase();
    if (!isThinkingLevel(lower)) {
      return {
        ok: false,
        error: `${key} must be one of: minimal, low, medium, high.`,
      };
    }
    return { ok: true, normalizedValue: lower };
  }

  if (key === 'script_model_pro' || key === 'ref_analysis_model') {
    if (!trimmed || trimmed.length > 120 || /\s/.test(trimmed)) {
      return {
        ok: false,
        error: `${key} must be a valid model identifier (1-120 chars, no spaces).`,
      };
    }
    return { ok: true, normalizedValue: trimmed };
  }

  if (key === 'pro_plan_codes') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'pro_plan_codes must be a valid JSON array.' };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, error: 'pro_plan_codes must be a JSON array.' };
    }
    if (parsed.length > 50) {
      return { ok: false, error: 'pro_plan_codes must not exceed 50 entries.' };
    }
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < parsed.length; i++) {
      const entry = parsed[i];
      if (typeof entry !== 'string') {
        return { ok: false, error: `pro_plan_codes[${i}] must be a string.` };
      }
      const code = entry.trim().toLowerCase();
      if (!code || code.length > 40 || /\s/.test(code)) {
        return {
          ok: false,
          error: `pro_plan_codes[${i}] must be 1-40 non-space characters.`,
        };
      }
      if (!seen.has(code)) {
        seen.add(code);
        normalized.push(code);
      }
    }
    return { ok: true, normalizedValue: JSON.stringify(normalized) };
  }

  if (key === 'ugc_blocked_categories') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'ugc_blocked_categories must be a valid JSON array.' };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, error: 'ugc_blocked_categories must be a JSON array.' };
    }
    if (parsed.length === 0 || parsed.length > 100) {
      return { ok: false, error: 'ugc_blocked_categories must contain 1 to 100 entries.' };
    }
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < parsed.length; i++) {
      const entry = parsed[i];
      if (typeof entry !== 'string') {
        return { ok: false, error: `ugc_blocked_categories[${i}] must be a string.` };
      }
      const clean = entry.trim();
      if (!clean || clean.length > 120) {
        return { ok: false, error: `ugc_blocked_categories[${i}] must be 1-120 characters.` };
      }
      const lower = clean.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        normalized.push(clean);
      }
    }
    return { ok: true, normalizedValue: JSON.stringify(normalized) };
  }

  if (key === 'lipsync_default_model') {
    if (!isValidLipSyncModelId(trimmed)) {
      return { ok: false, error: 'Invalid lip-sync model identifier.' };
    }
    return { ok: true, normalizedValue: trimmed };
  }

  const bounds = NUMERIC_SETTING_BOUNDS[key];
  if (bounds) {
    if (trimmed === '') {
      return { ok: false, error: `${bounds.label} must be a valid number.` };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: `${bounds.label} must be a finite number.` };
    }
    if (bounds.integer && !Number.isInteger(parsed)) {
      return { ok: false, error: `${bounds.label} must be a whole integer.` };
    }
    if (bounds.exclusiveMin ? parsed <= bounds.min : parsed < bounds.min) {
      if (bounds.min === MIN_MARGIN_FLOOR) {
        return {
          ok: false,
          error: `${bounds.label} must be at least ${MIN_MARGIN_FLOOR} (hard margin floor).`,
        };
      }
      return {
        ok: false,
        error: `${bounds.label} must be ${bounds.exclusiveMin ? 'greater than' : 'at least'} ${bounds.min}.`,
      };
    }
    if (parsed > bounds.max) {
      return {
        ok: false,
        error: `${bounds.label} must not exceed ${bounds.max}.`,
      };
    }
    if (key === 'video_plan_credits_flat') {
      const minPlanCredits = computeVideoPlanMinCreditsFloor({
        creditValueXaf: contextSettings?.credit_value_xaf,
        usdToXaf: contextSettings?.usd_to_xaf,
        apiCostScriptPerChapterUsd: contextSettings?.api_cost_script_per_chapter_usd,
      });
      if (parsed < minPlanCredits) {
        return {
          ok: false,
          error: `${bounds.label} must be at least ${minPlanCredits} credits to preserve the ${MIN_MARGIN_FLOOR}x minimum margin floor.`,
        };
      }
    }
    if (key === 'ugc_plan_credits') {
      const minUgcPlanCredits = computeUgcPlanMinCreditsFloor({
        creditValueXaf: contextSettings?.credit_value_xaf,
        usdToXaf: contextSettings?.usd_to_xaf,
        apiCostScriptPerChapterUsd: contextSettings?.api_cost_script_per_chapter_usd,
        apiCostRefAnalysisUsd: contextSettings?.api_cost_ref_analysis_usd,
      });
      if (parsed < minUgcPlanCredits) {
        return {
          ok: false,
          error: `${bounds.label} must be at least ${minUgcPlanCredits} credits to preserve the ${MIN_MARGIN_FLOOR}x minimum margin floor.`,
        };
      }
    }
    return { ok: true, normalizedValue: String(parsed) };
  }

  // Non-numeric / legacy settings (e.g., whatsapp_support_url): length-checked above, preserve value.
  return { ok: true, normalizedValue: value };
}

/**
 * Approved Decision 1:
 * Free users may go down to min(10, video_free_clip_seconds) seconds; paid users have a 10s minimum.
 */
export function getMinVideoDurationSeconds(
  accountTier: AccountTier,
  settings: Partial<
    Pick<VideoPricingSettings, 'video_free_clip_seconds' | 'video_max_duration_seconds'>
  > = {},
): number {
  const freeClipSeconds = Math.max(
    1,
    Math.round(
      settings.video_free_clip_seconds ??
        DEFAULT_VIDEO_PRICING_SETTINGS.video_free_clip_seconds,
    ),
  );
  const maxDuration = Math.min(
    VIDEO_MAX_DURATION_HARD_CAP_SECONDS,
    Math.max(
      15,
      Math.round(
        settings.video_max_duration_seconds ??
          DEFAULT_VIDEO_PRICING_SETTINGS.video_max_duration_seconds,
      ),
    ),
  );
  if (accountTier === 'free') {
    return Math.min(maxDuration, Math.min(PAID_MIN_VIDEO_DURATION_SECONDS, freeClipSeconds));
  }
  return Math.min(maxDuration, PAID_MIN_VIDEO_DURATION_SECONDS);
}

/**
 * Approved Decision 7:
 * Strictly user-facing video catalog returned to clients. Never exposes wholesale costs,
 * margins, retry buffer, USD budget figures, or any api_cost_* setting.
 */
export function buildPublicVideoCatalog(params: {
  settings: VideoPricingSettings;
  accountTier: AccountTier;
  freeClipsUsed: number;
  freeBudgetAvailable: boolean;
  enhancePromptUsed: number;
  videoPlansUsed?: number;
}): VideoPublicCatalog {
  const { settings, accountTier } = params;
  const maxDuration = Math.min(
    VIDEO_MAX_DURATION_HARD_CAP_SECONDS,
    Math.max(15, Math.round(settings.video_max_duration_seconds)),
  );
  const minFree = getMinVideoDurationSeconds('free', settings);
  const minPaid = getMinVideoDurationSeconds('paid', settings);
  const clipsUsed = Math.max(0, Math.round(params.freeClipsUsed));
  const clipsLimit = Math.max(0, Math.round(settings.video_free_clips_per_account_month));
  const clipsRemaining = Math.max(0, clipsLimit - clipsUsed);
  const enhanceUsed = Math.max(0, Math.round(params.enhancePromptUsed));
  const enhanceCap = Math.max(0, Math.round(settings.enhance_prompt_free_monthly_cap));
  const plansUsed = Math.max(0, Math.round(params.videoPlansUsed ?? 0));
  const planCap = Math.max(0, Math.round(settings.video_plan_free_monthly_cap));
  const planCreditsFlat = Math.max(1, Math.round(settings.video_plan_credits_flat));

  const tiers = VIDEO_TIERS.map((tierId) => {
    const tp = getVideoTierPricing(tierId, settings);
    return {
      id: tierId,
      name: tp.spec.modelName,
      label: tp.spec.label,
      resolution: tp.spec.resolution,
      includes_native_audio: tp.spec.includesNativeAudio,
      supports_extend: tp.spec.supportsExtend,
      min_clip_seconds: tp.spec.minClipSeconds,
      max_clip_seconds: tp.spec.maxClipSeconds,
      ...(tp.spec.allowedClipDurations
        ? { allowed_clip_durations: [...tp.spec.allowedClipDurations] }
        : {}),
      credits_per_sec: tp.creditsPerSec,
    };
  });

  return {
    enabled: Boolean(settings.video_enabled),
    tiers,
    max_duration_seconds: maxDuration,
    min_duration_seconds: accountTier === 'free' ? minFree : minPaid,
    min_duration_seconds_free: minFree,
    min_duration_seconds_paid: minPaid,
    plan_credits_flat: planCreditsFlat,
    plan_free_monthly_cap: planCap,
    video_animated_fraction: settings.video_animated_fraction,
    sfx_enabled: Boolean(settings.sfx_enabled),
    sfx_apply_to_animated_scenes: Boolean(settings.sfx_apply_to_animated_scenes),
    free_limits: {
      clip_seconds: settings.video_free_clip_seconds,
      clips_per_month: clipsLimit,
      enhance_prompt_monthly_cap: enhanceCap,
      plan_free_monthly_cap: planCap,
    },
    allowance_remaining: {
      account_tier: accountTier,
      free_clips_used: clipsUsed,
      free_clips_limit: clipsLimit,
      free_clips_remaining: clipsRemaining,
      free_clip_available:
        accountTier === 'free' &&
        Boolean(settings.video_enabled) &&
        clipsRemaining > 0 &&
        Boolean(params.freeBudgetAvailable),
      enhance_prompt_used: enhanceUsed,
      enhance_prompt_limit: accountTier === 'free' ? enhanceCap : null,
      enhance_prompt_remaining:
        accountTier === 'free' ? Math.max(0, enhanceCap - enhanceUsed) : null,
      video_plans_used: plansUsed,
      video_plans_limit: accountTier === 'free' ? planCap : null,
      video_plans_remaining:
        accountTier === 'free' ? Math.max(0, planCap - plansUsed) : null,
      video_plan_free_available:
        accountTier === 'free' && Boolean(settings.video_enabled) && plansUsed < planCap,
    },
  };
}

export interface ClientVideoQuote {
  tier: VideoTier;
  mode: VideoMode;
  orientation: AspectRatio;
  narration: boolean;
  story_mode?: boolean;
  scene_count?: number;
  keyframe_count?: number;
  ai_clip_count?: number;
  animated_image_count?: number;
  animated_image_credits?: number;
  ai_clip_seconds?: number;
  duration_seconds: number;
  max_duration_seconds: number;
  animated_target_seconds: number;
  clip_plan: PlannedVideoClipSchedule;
  credits_per_sec_video: number;
  ai_video_credits: number;
  script_credits: number;
  plan_credits: number;
  keyframe_credits: number;
  voice_credits: number;
  premium_voice_credits: number;
  render_credits: number;
  sfx_credits: number;
  sfx_seconds: number;
  captions_credits: number;
  music_credits: number;
  total_credits: number;
  lines: Array<{
    key: string;
    label: string;
    unit: string;
    quantity: number;
    credits: number;
  }>;
}

export function sanitizeVideoQuoteForClient(quote: VideoQuoteBreakdown): ClientVideoQuote {
  return {
    tier: quote.tier,
    mode: quote.mode,
    orientation: quote.orientation,
    narration: quote.narration,
    ...(quote.story_mode
      ? {
          story_mode: quote.story_mode,
          scene_count: quote.scene_count,
          keyframe_count: quote.keyframe_count,
        }
      : {}),
    ...(typeof quote.ai_clip_count === 'number'
      ? {
          ai_clip_count: quote.ai_clip_count,
          animated_image_count: quote.animated_image_count,
          animated_image_credits: quote.animated_image_credits,
          ai_clip_seconds: quote.ai_clip_seconds,
        }
      : {}),
    duration_seconds: quote.duration_seconds,
    max_duration_seconds: quote.max_duration_seconds,
    animated_target_seconds: quote.animated_target_seconds,
    clip_plan: quote.clip_plan,
    credits_per_sec_video: quote.credits_per_sec_video,
    ai_video_credits: quote.ai_video_credits,
    script_credits: quote.script_credits,
    plan_credits: quote.plan_credits,
    keyframe_credits: quote.keyframe_credits,
    voice_credits: quote.voice_credits,
    premium_voice_credits: quote.premium_voice_credits,
    render_credits: quote.render_credits,
    sfx_credits: quote.sfx_credits,
    sfx_seconds: quote.sfx_seconds,
    captions_credits: quote.captions_credits,
    music_credits: quote.music_credits,
    total_credits: quote.total_credits,
    lines: quote.lines.map((l) => ({
      key: l.key,
      label: l.label,
      unit: l.unit,
      quantity: l.quantity,
      credits: l.credits,
    })),
  };
}


