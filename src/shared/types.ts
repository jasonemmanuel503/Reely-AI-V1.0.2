export type UserRole = 'user' | 'admin';

export type LengthTier = number;

export type VisualDensity = 'rich' | 'balanced' | 'economy';

export type StyleDifficulty = 'easy' | 'medium' | 'hard';

export type VoiceTier = 'standard' | 'premium';

export type VoiceProvider = 'gemini' | 'eleven_v3';

export type PremiumVoiceCategory = 'premium' | 'african_regional';

export type VoicePickerTab = 'standard' | 'premium' | 'african_regional';

export interface PremiumVoiceEntry {
  id: string;
  fal_voice: string;
  label: string;
  language_code: string;
  accent: string;
  gender: 'female' | 'male';
  category: PremiumVoiceCategory;
  sample_ref: string;
  enabled: boolean;
}

export interface AddonsCatalogConfig {
  premium_voice_enabled: boolean;
  sfx_enabled: boolean;
  sfx_apply_to_animated_scenes: boolean;
  sfx_mix_db: number;
  sfx_min_credits: number;
  sfx_seconds_per_scene: number;
  sfx_credits_per_sec: number;
  premium_voice_credits_per_1k_chars: number;
  premium_voices?: PremiumVoiceEntry[];
  african_regional_languages: Array<{
    code: string;
    name: string;
    native_name: string;
  }>;
}

export interface VoiceFeedbackPayload {
  project_id?: string | null;
  voice_id: string;
  voice_provider: VoiceProvider;
  language: string;
  rating: 'up' | 'down';
  comment?: string;
}

export const CAPTION_PRESETS = [
  'bold_pop',
  'minimal',
  'karaoke',
  'cinematic',
  'neon_box',
  'word_pop',
  'word_highlight',
  'karaoke_fill',
  'viral_stroke',
  'typewriter',
  'word_bubble',
  'glow_word',
  'stacked_active',
] as const;

export type CaptionPreset = (typeof CAPTION_PRESETS)[number];

export {
  CAPTION_FONTS,
  CAPTION_FONT_OPTIONS,
  DEFAULT_CAPTION_FONT,
  type CaptionFont,
  type CaptionFontOption,
} from './captionFonts.ts';

export type AspectRatio = '9:16' | '16:9';

export type CharacterConsistencyMode = 'off' | 'key_scenes' | 'every_scene';

export type LipSyncSceneStatus = 'off' | 'queued' | 'processing' | 'ready' | 'fallback';

export type { LipSyncModelId, LipSyncModelSpec, LipSyncQualityTier } from './lipsyncModels.ts';
import type { LipSyncModelId, LipSyncModelSpec } from './lipsyncModels.ts';

export interface LipSyncModelCatalogItem extends LipSyncModelSpec {
  credits_per_sec: number;
  wholesale_usd_per_sec?: number;
}

export interface LipSyncCatalogConfig {
  configured: boolean;
  provider: string;
  default_model_id: LipSyncModelId;
  max_clip_seconds: number;
  models: LipSyncModelCatalogItem[];
}

export type ReferenceImageMode = 'content' | 'visual_reference';

export interface ReferenceSkippedFile {
  name: string;
  reason: string;
}

export interface ReferenceBrief {
  summary: string;
  key_facts: string[];
  tone: string;
  visual_notes: string;
  transcript: string;
  source_type: 'pdf' | 'image' | 'audio' | 'video' | 'zip';
  extracted_files?: Array<{ name: string; category: string }>;
  skipped_files?: ReferenceSkippedFile[];
}

export interface ProjectReferenceAttachment {
  upload_id: string;
  image_mode?: ReferenceImageMode;
}

export interface PromptAttachment {
  id: string;
  uploadId?: string;
  name: string;
  size: number;
  mimeType: string;
  kind: 'pdf' | 'image' | 'audio' | 'video' | 'zip' | 'file';
  status: 'uploading' | 'analyzing' | 'ready' | 'failed';
  progress: number;
  errorText?: string;
  imageMode?: ReferenceImageMode;
  brief?: ReferenceBrief | null;
  skippedFiles?: ReferenceSkippedFile[];
}

export const MOTION_PRESETS = [
  'slow_zoom_in',
  'slow_zoom_out',
  'pan_left',
  'pan_right',
  'pan_up',
  'pan_down',
  'push_in',
  'handheld_float',
  'shake_subtle',
] as const;

export type MotionPreset = (typeof MOTION_PRESETS)[number];

export const TRANSITION_PRESETS = [
  'crossfade',
  'dip_to_black',
  'slide',
  'whip_pan',
  'light_leak',
  'glitch_cut',
] as const;

export type TransitionPreset = (typeof TRANSITION_PRESETS)[number];

export interface BulkSceneUpdateItem {
  id: string;
  narration_text?: string;
  sfx_prompt?: string;
  motion_preset?: MotionPreset;
  transition_preset?: TransitionPreset;
}

export interface BulkSceneUpdatedItem {
  id: string;
  narration_text: string;
  sfx_prompt?: string;
  motion_preset: MotionPreset;
  transition_preset: TransitionPreset;
  voice_outdated: boolean;
}

export interface BulkSceneUpdateResponse {
  ok: true;
  scenes: BulkSceneUpdatedItem[];
  updated_at?: string;
}

export type PaymentMethod = 'mtn_momo' | 'orange_money';

export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'expired' | 'refunded';

export type ProjectStatus = 'draft' | 'creating' | 'ready' | 'stopped_partial' | 'failed';

export interface PriceTableItem {
  key: string;
  label: string;
  credits_value: number;
  unit: string;
  active: boolean;
  notes: string;
}

export interface Plan {
  id: string;
  code: 'free' | 'starter' | 'creator' | 'pro' | 'topup';
  name: string;
  price_xaf: number;
  credits: number;
  active: boolean;
  sort: number;
}

export interface Language {
  code: string;
  name: string;
  native_name: string;
  premium_voice_supported: boolean;
  standard_voice_supported: boolean;
  caption_font: string;
  active: boolean;
}

export interface RecipeConfig {
  hook_styles: Array<{
    name: string;
    pattern: string;
    examples: string[];
  }>;
  structure_beats: Array<{
    name: string;
    purpose: string;
    share_pct: number;
  }>;
  pacing: {
    words_per_second: number;
    sentence_length_min: number;
    sentence_length_max: number;
    seconds_per_scene: number;
  };
  narrator: {
    persona: string;
    tone: string;
    energy_curve: string;
    pause_map: {
      after_hook_ms: number;
      after_emotional_line_ms: number;
      before_reveal_ms: number;
      final_beat_ms: number;
    };
  };
  voice_tags: string[];
  visual_mood: {
    palette: string[];
    lighting: string;
    camera_language: string;
    symbolic_motifs: string[];
  };
  allowed_styles: string[];
  character_required: boolean;
  max_characters: number;
  music_mood: string;
  caption_style: CaptionPreset;
  motion_defaults: MotionPreset[];
  ending_types: string[];
  forbidden: string[];
  length_defaults: LengthTier;
}

export interface Niche {
  id: string;
  slug: string;
  name: string;
  description: string;
  sort: number;
  active: boolean;
  cover_asset_url?: string;
  cover_thumb_url?: string;
  cover_placeholder?: string;
  cover_status?: StyleCoverStatus;
  cover_version?: number;
  cover_prompt_used?: string;
  cover_scores?: StyleCoverScores | null;
  cover_pending_url?: string;
  cover_pending_thumb_url?: string;
  cover_pending_placeholder?: string;
  cover_pending_version?: number;
  cover_pending_scores?: StyleCoverScores | null;
  cover_pending_prompt?: string;
  cover_last_error?: string | null;
  sub_niches?: SubNiche[];
}

export interface SubNiche {
  id: string;
  niche_id: string;
  slug: string;
  name: string;
  description: string;
  active: boolean;
  recipe?: RecipeConfig;
}

export type StyleCoverStatus = 'missing' | 'generated' | 'approved';

export interface StyleCoverScores {
  style_match: number;
  composition: number;
  no_text_or_distortion: number;
  anatomy: number;
  min_score: number;
  average_score: number;
  notes?: string;
  model?: string;
  scored_at?: string;
}

export interface StyleReferenceItem {
  id: string;
  style_id: string;
  url: string;
  sort_order: number;
}

export interface StyleItem {
  id: string;
  slug: string;
  name: string;
  difficulty: StyleDifficulty;
  style_card: string;
  cover_asset_url: string;
  cover_thumb_url?: string;
  cover_placeholder?: string;
  cover_status?: StyleCoverStatus;
  cover_version?: number;
  cover_prompt_used?: string;
  cover_scores?: StyleCoverScores | null;
  cover_pending_url?: string;
  cover_pending_thumb_url?: string;
  cover_pending_placeholder?: string;
  cover_pending_version?: number;
  cover_pending_scores?: StyleCoverScores | null;
  cover_pending_prompt?: string;
  cover_last_error?: string | null;
  image_cost_multiplier: number;
  consistency_pass_rate: number;
  active: boolean;
  references?: StyleReferenceItem[];
}

export interface CharacterItem {
  id: string;
  user_id: string | null;
  name: string;
  style_id: string;
  age_range: string;
  gender: string;
  hair: string;
  outfit: string;
  mood: string;
  signature_item: string;
  description_card: string;
  master_asset_url: string;
  is_preset: boolean;
  created_at: string;
}

export interface VoiceItem {
  id: string;
  provider_voice_id: string;
  name: string;
  language: string;
  gender: 'female' | 'male';
  tone_tags: string[];
  tier: VoiceTier;
  prebuilt_gemini_voice: string;
  description: string;
  active: boolean;
}

export interface MusicTrack {
  id: string;
  title: string;
  mood_tags: string[];
  niche_tags: string[];
  duration_s: number;
  bpm: number;
  source: 'library' | 'user';
  user_id: string | null;
  audio_url: string;
  storage_path?: string;
  license_note: string;
  active: boolean;
  ad_safe?: boolean;
  ad_moods?: string[];
}

export interface WordTimestamp {
  word: string;
  start_ms: number;
  end_ms: number;
}

export type NarrationIngestStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface NarrationIngestItem {
  upload_id: string;
  status: NarrationIngestStatus;
  duration_ms: number;
  transcript: string;
  word_timings: WordTimestamp[];
  audio_url: string | null;
  ffmpeg_used: boolean;
  error_key: string | null;
  error_detail: string | null;
}

export interface SceneItem {
  id: string;
  project_id: string;
  idx: number;
  narration_text: string;
  delivery_tags: string[];
  pause_after_ms: number;
  image_prompt: string;
  image_url: string;
  motion_preset: MotionPreset;
  transition_preset: TransitionPreset;
  caption_preset?: CaptionPreset | null;
  on_screen_text: string;
  audio_url: string | null;
  audio_start_ms?: number | null;
  audio_end_ms?: number | null;
  word_timings?: WordTimestamp[] | null;
  duration_ms: number;
  status: 'pending' | 'ready' | 'stopped' | 'failed';
  voice_status?: 'pending' | 'ready' | 'stopped' | 'failed' | 'none' | 'off';
  features_character?: boolean;
  voice_outdated?: boolean;
  image_error?: boolean;
  voice_error?: boolean;
  noise_enabled?: boolean;
  noise_color?: string;
  noise_size?: number;
  noise_intensity?: number;
  noise_atmosphere?: number;
  noise_opacity?: number;
  shake_enabled?: boolean;
  shake_intensity?: number;
  lipsync_video_url?: string | null;
  lipsync_status?: LipSyncSceneStatus;
  lipsync_model?: LipSyncModelId | null;
  lipsync_fallback_reason?: string | null;
  lipsync_duration_s?: number | null;
  voice_fallback_from?: string | null;
  sfx_prompt?: string;
  sfx_url?: string | null;
  sfx_duration_ms?: number | null;
  sfx_error?: string | null;
}

export type ProjectKind = 'reel' | 'talking_avatar' | 'video' | 'ugc';

export interface VideoClipItem {
  id: string;
  project_id: string;
  clip_index: number;
  scene_index: number;
  kind: 'generate' | 'extend';
  tier: 'lite' | 'standard' | 'pro';
  model: string;
  prompt: string;
  sfx_prompt?: string;
  scene_narration?: string;
  features_character?: boolean;
  used_last_frame_seed?: boolean;
  source_image_url: string | null;
  source_clip_id: string | null;
  requested_seconds: number;
  billed_seconds: number;
  status: 'pending' | 'queued' | 'processing' | 'ready' | 'failed' | 'stopped';
  fal_request_id: string | null;
  video_url: string | null;
  actual_duration_s: number;
  attempts: number;
  last_error: string | null;
  estimated_wholesale_usd?: number;
  credits_charged: number;
  credits_refunded: number;
  created_at: string;
  updated_at: string;
}

export type VideoSceneSourceType = 'ai_clip' | 'animated_image' | 'footage' | 'card';

export type VideoMode = 'hybrid' | 'full';

export type VideoPlanStatus = 'draft' | 'confirmed' | 'expired';

export interface VideoPlanScene {
  scene_index: number;
  source_type?: 'ai_clip' | 'animated_image';
  motion_preset?: MotionPreset;
  prompt: string;
  narration_text: string;
  sfx_prompt: string;
  duration_seconds: number;
  features_character: boolean;
}

export interface VideoPlanData {
  title: string;
  full_script: string;
  scenes: VideoPlanScene[];
}

export interface VideoPlanParams {
  prompt: string;
  tier: 'lite' | 'standard' | 'pro';
  mode?: VideoMode;
  duration_seconds: number;
  orientation: AspectRatio;
  style_id: string;
  character_ids: string[];
  character_mode: CharacterConsistencyMode;
  chain_last_frame: boolean;
  language?: string;
}

export interface VideoPlanItem {
  id: string;
  user_id: string;
  params: VideoPlanParams;
  plan: VideoPlanData;
  status: VideoPlanStatus;
  plan_cost_credits: number;
  project_id: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface VideoSceneItem {
  id: string;
  project_id: string;
  scene_index: number;
  source_type: VideoSceneSourceType;
  prompt: string;
  narration_text: string;
  sfx_prompt: string;
  planned_seconds: number;
  image_ref?: string | null;
  image_url?: string | null;
  motion_preset?: MotionPreset;
  transition_preset?: TransitionPreset;
  voice_audio_ref: string | null;
  voice_audio_url?: string | null;
  voice_seconds: number;
  voice_provider?: VoiceProvider | null;
  voice_status?: 'pending' | 'ready' | 'failed' | 'stopped';
  sfx_url?: string | null;
  sfx_duration_ms?: number;
  sfx_error?: string | null;
  features_character?: boolean;
  duration_mismatch?: boolean;
  credits_charged?: number;
  credits_refunded?: number;
  image_credits?: number;
  sfx_credits?: number;
  sfx_refunded?: number;
  last_error?: string | null;
  status: 'pending' | 'queued' | 'processing' | 'ready' | 'failed' | 'stopped';
  created_at: string;
  updated_at: string;
}

export interface VideoPublicTierCatalog {
  id: 'lite' | 'standard' | 'pro';
  name: string;
  label: string;
  resolution: string;
  includes_native_audio: boolean;
  supports_extend: boolean;
  min_clip_seconds: number;
  max_clip_seconds: number;
  allowed_clip_durations?: number[];
  credits_per_sec: number;
}

export interface VideoPublicCatalog {
  enabled: boolean;
  tiers: VideoPublicTierCatalog[];
  max_duration_seconds: number;
  min_duration_seconds: number;
  min_duration_seconds_free: number;
  min_duration_seconds_paid: number;
  plan_credits_flat?: number;
  plan_free_monthly_cap?: number;
  video_animated_fraction?: number;
  sfx_enabled?: boolean;
  sfx_apply_to_animated_scenes?: boolean;
  free_limits: {
    clip_seconds: number;
    clips_per_month: number;
    enhance_prompt_monthly_cap: number;
    plan_free_monthly_cap?: number;
  };
  allowance_remaining: {
    account_tier: 'free' | 'paid';
    free_clips_used: number;
    free_clips_limit: number;
    free_clips_remaining: number;
    free_clip_available: boolean;
    enhance_prompt_used: number;
    enhance_prompt_limit: number | null;
    enhance_prompt_remaining: number | null;
    video_plans_used?: number;
    video_plans_limit?: number | null;
    video_plans_remaining?: number | null;
    video_plan_free_available?: boolean;
  };
}

export interface VideoClipRegenQuote {
  clipIndex: number;
  sceneIndex: number;
  chainClipIndexes: number[];
  chainCount: number;
  totalBilledSeconds: number;
  creditsRequired: number;
  keyframeCredits?: number;
  canAfford: boolean;
  balance: CreditBalance;
  clipPrompt: string;
  sfxPrompt?: string;
  parentReady: boolean;
  isStoryMode?: boolean;
  hasRecurringCharacters?: boolean;
  characterNames?: string[];
  willRegenerateKeyframe?: boolean;
  perClip: Array<{
    clipIndex: number;
    kind: 'generate' | 'extend';
    billedSeconds: number;
    credits: number;
  }>;
}

export interface VideoSceneRegenQuote {
  sceneIndex: number;
  sourceType: 'ai_clip' | 'animated_image';
  plannedSeconds: number;
  motionPreset: MotionPreset;
  creditsRequired: number;
  imageCredits: number;
  sfxCredits: number;
  canAfford: boolean;
  balance: CreditBalance;
  scenePrompt: string;
  prompt?: string;
  sfxPrompt?: string;
  isStoryMode?: boolean;
  sfxEnabled?: boolean;
  hasRecurringCharacters?: boolean;
  characterNames?: string[];
}

export interface VideoProjectDetail extends ProjectItem {
  clips: VideoClipItem[];
  video_scenes?: VideoSceneItem[];
  rendered_video_url?: string | null;
  video_source_image_url?: string | null;
  video_mode?: VideoMode | null;
  sfx_apply_to_animated_scenes?: boolean;
  story_mode?: boolean;
  chain_last_frame?: boolean;
  narration_enabled?: boolean;
  plan_id?: string | null;
  story_script?: string | null;
  duration_mismatches?: Array<{
    scene_index: number;
    voice_seconds: number;
    max_scene_seconds: number;
  }>;
  story_characters?: Array<{
    id: string;
    name: string;
    master_asset_url: string;
  }>;
  video_tier?: 'lite' | 'standard' | 'pro' | null;
}

export interface ProjectItem {
  id: string;
  user_id: string;
  project_kind?: ProjectKind;
  title: string;
  niche_id: string;
  sub_niche_id: string;
  niche_name?: string;
  sub_niche_name?: string;
  custom_niche?: CustomNicheSpec | null;
  recipe_version: number;
  reel_language: string;
  topic: string;
  style_id: string;
  style_name?: string;
  style_multiplier?: number;
  character_id: string | null;
  character_ids?: string[];
  character_mode?: CharacterConsistencyMode;
  character_name?: string | null;
  avatar_upload_id?: string | null;
  voice_id: string;
  voice_name?: string;
  voice_provider?: VoiceProvider;
  premium_voice_id?: string | null;
  sfx_enabled?: boolean;
  video_mode?: VideoMode | null;
  voice_speed: number;
  narration_source?: NarrationSource;
  narration_upload_id?: string | null;
  narration_audio_url?: string | null;
  narration_duration_ms?: number;
  narration_transcript?: string;
  music_track_id: string | null;
  music_title?: string | null;
  caption_preset: CaptionPreset;
  caption_font?: string | null;
  captions_enabled?: boolean;
  length_tier: LengthTier;
  aspect_ratio?: AspectRatio;
  visual_density?: VisualDensity;
  talking_character_enabled?: boolean;
  lipsync_model?: LipSyncModelId;
  lipsync_prompt?: string;
  lipsync_consent_confirmed?: boolean;
  status: ProjectStatus;
  credits_quoted: number;
  credits_final: number;
  thumbnail_url: string;
  is_free_watermarked: boolean;
  completed_unseen?: boolean;
  has_rendered_video?: boolean;
  rendered_video_url?: string | null;
  rendered_aspect_ratio?: string | null;
  rendered_at?: string | null;
  render_cost?: number;
  created_at: string;
  updated_at: string;
  scenes?: SceneItem[];
  job?: JobItem | null;
  render_job?: JobItem | null;
}

export interface JobEvent {
  id: string;
  job_id: string;
  step: string;
  message_key: string;
  status: 'running' | 'completed' | 'failed' | 'stopping' | 'stopped';
  created_at: string;
}

export interface JobItem {
  id: string;
  project_id: string;
  kind: string;
  type?: string;
  status: 'queued' | 'running' | 'stopping' | 'stopped' | 'completed' | 'failed';
  current_step: string;
  message_key: string;
  progress_pct: number;
  progress?: number;
  error_key: string | null;
  error?: string | null;
  completed_units?: number;
  total_units?: number;
  eta_seconds?: number | null;
  result_ref?: string | null;
  download_url?: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
  events?: JobEvent[];
}

export interface CreditBalance {
  total: number;
  plan_credits: number;
  topup_credits: number;
  free_credits: number;
  plan_expires_at: string | null;
  topup_expires_at: string | null;
  active_plan_code: string | null;
  active_plan_name: string | null;
  renewal_due_soon: boolean;
}

export interface UserProfile {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
  default_reel_language: string;
  phone: string | null;
  phone_verified: boolean;
  free_credits_granted: boolean;
  country: string;
  onboarding_completed: boolean;
  interested_niches: string[];
  suspended: boolean;
  created_at: string;
}

export interface QuoteLineItem {
  key: string;
  label: string;
  unit: string;
  quantity: number;
  unit_credits: number;
  credits: number;
}

export interface AdminCostEstimate {
  estimated_api_cost_usd: number;
  estimated_revenue_xaf: number;
  estimated_api_cost_xaf: number;
  estimated_margin_xaf: number;
  estimated_margin_pct: number;
  credit_value_xaf: number;
  breakdown_usd: {
    script_usd: number;
    images_usd: number;
    tts_usd: number;
    reference_analysis_usd: number;
    lipsync_usd?: number;
    sfx_usd?: number;
  };
}

export interface CreditQuote {
  script: number;
  images: number;
  voice: number;
  voice_provider?: VoiceProvider;
  eleven_v3_chars?: number;
  sfx?: number;
  sfx_seconds?: number;
  transcription?: number;
  lipsync?: number;
  lipsync_seconds?: number;
  lipsync_model?: LipSyncModelId | null;
  lipsync_rate_per_sec?: number;
  export: number;
  captions: number;
  music: number;
  reference_analysis: number;
  reference_count?: number;
  total: number;
  scene_count: number;
  character_scene_count?: number;
  standard_scene_count?: number;
  duration_seconds?: number;
  aspect_ratio?: AspectRatio;
  visual_density?: VisualDensity;
  chapters_count?: number;
  landscape_multiplier?: number;
  processing_fee_rate?: number;
  lines?: QuoteLineItem[];
}

export type UpgradeReason =
  | 'premium_voice'
  | 'sfx_addon'
  | 'length_tier'
  | 'insufficient_credits'
  | 'regenerate_scene'
  | 'regenerate_voice'
  | 'regenerate_lipsync'
  | 'regenerate_video_clip'
  | 'regenerate_video_scene'
  | 'video_insufficient'
  | 'enhance_prompt_cap'
  | 'render_video'
  | 'ugc_paid_only'
  | 'ugc_insufficient'
  | 'ugc_sfx_addon';

export interface CustomNicheSpec {
  name: string;
  description: string;
  parent_niche_id?: string | null;
  rationale?: string;
}

export interface ClassifyNicheMatch {
  niche_id: string;
  sub_niche_id: string | null;
  confidence: number;
  rationale?: string;
}

export interface ClassifyNicheSuggestion {
  name: string;
  description: string;
  parent_niche_id: string | null;
  rationale: string;
}

export interface ClassifyNicheResponse {
  niche_id: string | null;
  sub_niche_id: string | null;
  match: ClassifyNicheMatch | null;
  suggestion: ClassifyNicheSuggestion | null;
}

export interface CustomNicheSuggestionStats {
  id: string;
  normalized_name: string;
  name: string;
  description: string;
  parent_niche_id: string | null;
  parent_niche_name?: string | null;
  count: number;
  last_idea: string;
  created_at: string;
  last_used_at: string;
}

export interface WizardStatePayload {
  nicheId: string;
  subNicheId: string;
  customNiche?: CustomNicheSpec | null;
  nicheMatch?: ClassifyNicheMatch | null;
  nicheSuggestion?: ClassifyNicheSuggestion | null;
  nicheDecision?: 'pending' | 'accepted_match' | 'accepted_custom' | 'declined' | null;
  declinedSuggestionName?: string | null;
  lastClassifiedIdea?: string | null;
  topic: string;
  title: string;
  reelLanguage: string;
  styleId: string;
  useCharacter: boolean;
  characterId: string;
  characterMode?: CharacterConsistencyMode;
  characterIds?: string[];
  talkingCharacterEnabled?: boolean;
  lipsyncModel?: LipSyncModelId;
  lipsyncConsentConfirmed?: boolean;
  voiceId: string;
  voiceProvider?: VoiceProvider;
  premiumVoiceId?: string | null;
  sfxEnabled?: boolean;
  voiceSpeed: number;
  narrationSource?: NarrationSource;
  narrationTranscript?: string;
  musicTrackId: string | null;
  captionPreset: CaptionPreset;
  captionFont?: string;
  captionFontTouched?: boolean;
  captionsEnabled?: boolean;
  captionsTouched?: boolean;
  captionTouched?: boolean;
  lengthTier: LengthTier;
  aspect_ratio?: AspectRatio;
  visual_density?: VisualDensity;
  reference_attachments?: ProjectReferenceAttachment[];
  customVoiceUploadId?: string | null;
  pendingVoiceId?: string | null;
  pendingLengthTier?: LengthTier | null;
}

export type NarrationSource = 'ai' | 'custom' | 'none';

export interface StudioActionPayload {
  projectId: string;
  action:
    | 'regenerate_scene'
    | 'regenerate_voice'
    | 'add_voice'
    | 'regenerate_sfx'
    | 'regenerate_lipsync'
    | 'regenerate_video_clip'
    | 'regenerate_video_scene'
    | 'retry_project'
    | 'retry_video'
    | 'render_video';
  sceneId?: string;
  sceneIndex?: number;
  clipIndex?: number;
  videoPrompt?: string;
  sfxPrompt?: string;
  motionPreset?: MotionPreset;
  narrationText?: string;
  regenerateVisual?: boolean;
  regenerateVoice?: boolean;
  lipsyncModel?: LipSyncModelId;
  voiceId?: string;
  voiceProvider?: VoiceProvider;
  premiumVoiceId?: string | null;
  voiceSpeed?: number;
  enableCaptions?: boolean;
}

export interface FlowSession {
  id: string;
  user_id: string;
  kind: 'create_wizard' | 'studio_action' | 'draft';
  route: string;
  step: number;
  payload: Record<string, any>;
  reason: UpgradeReason | string | null;
  status: 'pending' | 'resumed' | 'expired' | 'cancelled';
  payment_id: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface WizardDraft {
  id: string;
  user_id: string;
  step: number;
  payload: Partial<WizardStatePayload>;
  created_at: string;
  updated_at: string;
}

export type DraftKind = 'reel' | 'video' | 'avatar' | 'ugc';

export type DraftStatus = 'active' | 'converted';

export interface CreationDraft<TPayload = Record<string, any>> {
  id: string;
  user_id: string;
  kind: DraftKind;
  step: number;
  payload: TPayload;
  title: string;
  thumbnail_url: string | null;
  status: DraftStatus;
  created_at: string;
  updated_at: string;
}

export interface UploadItem {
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
  url: string;
  reference_brief?: ReferenceBrief | null;
  skipped_files?: ReferenceSkippedFile[];
  created_at: string;
}

export interface ServerQuoteResponse {
  quote: CreditQuote;
  onlyFreeCredits: boolean;
  allowed: boolean;
  blockedReason: UpgradeReason | null;
  blockedErrorKey: string | null;
  shortfall: number;
  availableCredits: number;
  durationSeconds: number;
  requestedDurationSeconds?: number;
  clamped: boolean;
  maxDurationMinutes: number;
  clampMessageKey?: string | null;
  admin_cost_estimate?: AdminCostEstimate;
}

export type BillingReturnOutcome = 'paid' | 'failed' | 'cancelled';

export interface NotificationItem {
  id: string;
  user_id: string;
  project_id: string | null;
  job_id: string | null;
  kind: string;
  title: string;
  body: string;
  read_at: string | null;
  created_at: string;
}

export interface NotificationsBundle {
  items: NotificationItem[];
  unreadCount: number;
  unseenProjectsCount: number;
  vapidPublicKey: string;
}

// ---------------------------------------------------------------------------
// Phase UGC-0 Shared Types (backend & shared foundation)
// ---------------------------------------------------------------------------

export const UGC_STAGES = [
  'draft',
  'product_ready',
  'plan_ready',
  'keyframes_ready',
  'producing',
  'done',
  'failed',
  'stopped',
] as const;

export type UgcStage = (typeof UGC_STAGES)[number];

export const UGC_ASSET_KINDS = [
  'product_photo',
  'hero_shot',
  'keyframe',
  'clip',
  'logo',
  'final',
] as const;

export type UgcAssetKind = (typeof UGC_ASSET_KINDS)[number];
export type UgcAngleSource = 'uploaded' | 'ai_inferred';

export type UgcAspectRatio = '9:16' | '16:9' | '4:5' | '1:1';

export interface UgcPhotoQualityIssue {
  photo_index: number;
  issue: 'blur' | 'clutter' | 'lighting' | 'low_resolution' | 'framing';
  severity: 'warning' | 'blocking';
  suggestion: string;
}

export interface UgcProductSheet {
  suggested_category: string;
  name_guess: string;
  dominant_colors: string[];
  materials: string[];
  shape_description: string;
  visible_text_and_logos: string[];
  key_parts_and_features: string[];
  scale_hints: string;
  visible_sides: string[];
  unseen_sides: string[];
  photo_quality_issues: UgcPhotoQualityIssue[];
  restricted_product_flags: string[];
}

export interface UgcAdBrief {
  product_name?: string;
  offer_text?: string;
  price_text?: string;
  cta_text?: string;
  contact_text?: string;
  target_audience?: string;
  key_claims?: string[];
  brand_name?: string;
  notes?: string;
}

export interface UgcModerationWarning {
  code: 'medical_claim' | 'income_claim' | 'other_brand_logo' | 'safety_review';
  field: string;
  message: string;
  suggestion: string;
}

export interface UgcModerationResult {
  allowed: boolean;
  blockedCategories: string[];
  blockedReason: string | null;
  warnings: UgcModerationWarning[];
  requiresUserEdit: boolean;
  failClosedReason?: string | null;
}

export type UgcQaChecklistKey =
  | 'shape_and_proportions'
  | 'colors'
  | 'logo_and_text_fidelity'
  | 'extra_or_missing_parts'
  | 'other_brands'
  | 'hands_or_people_anatomy'
  | 'visual_artifacts'
  | 'composition_safe_area';

export interface UgcQaResult {
  status: 'evaluated' | 'qa_unavailable';
  score: number | null;
  pass: boolean;
  qaUnavailable: boolean;
  issues: string[];
  fixHint: string;
  checklistScores?: Partial<Record<UgcQaChecklistKey, number>>;
  framesChecked?: number;
}

export interface UgcOverlayTextSpec {
  text: string;
  startSec?: number;
  endSec?: number;
}

export interface UgcOverlayCalloutSpec {
  text: string;
  startSec: number;
  endSec: number;
  position?: 'upper' | 'middle' | 'lower';
}

export interface UgcOverlayEndCardSpec {
  enabled: boolean;
  durationSec?: number;
  headline?: string;
  subheadline?: string;
  ctaText?: string;
  contactText?: string;
}

export interface UgcOverlaySpec {
  aspectRatio: UgcAspectRatio;
  brandColors: {
    primary: string;
    secondary: string;
    text?: string;
  };
  animation?: 'none' | 'fade' | 'slide';
  productName?: UgcOverlayTextSpec;
  priceOrOffer?: UgcOverlayTextSpec & { badgeColor?: string };
  cta?: UgcOverlayTextSpec;
  contact?: UgcOverlayTextSpec;
  logo?: {
    path?: string;
    ref?: string;
    position?: 'top_left' | 'top_right';
    maxWidthPx?: number;
    startSec?: number;
    endSec?: number;
  };
  callouts?: UgcOverlayCalloutSpec[];
  endCard?: UgcOverlayEndCardSpec;
}

export interface UgcAdRecord {
  id: string;
  project_id: string | null;
  user_id: string;
  stage: UgcStage;
  status: string;
  category: string;
  language: string;
  ad_type: string;
  platform: string;
  recipe_id: string | null;
  recipe_version: number;
  duration_seconds: number;
  tier: 'lite' | 'standard' | 'pro';
  lighting: UgcLightingOption;
  free_concept_regens_used: number;
  plan_credits_charged: number;
  produce_job_id: string | null;
  product_sheet: UgcProductSheet | null;
  brief: UgcAdBrief | null;
  concepts: unknown[];
  selected_concept: number | null;
  script: Record<string, unknown> | null;
  shots: unknown[];
  overlays: UgcOverlaySpec | null;
  ad_copy: Record<string, unknown> | null;
  music_track_id: string | null;
  voice: Record<string, unknown> | null;
  audio_config: UgcAudioConfig | null;
  quote: Record<string, unknown> | null;
  outputs: UgcOutputsMap | null;
  fallback_notices: UgcFallbackNotice[];
  rights_confirmed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UgcAssetRecord {
  id: string;
  ugc_id: string;
  kind: UgcAssetKind;
  shot_index: number | null;
  slot?: string | null;
  storage_ref: string;
  qa_score: number | null;
  qa_json: UgcQaResult | null;
  attempts: number;
  angle_source: UgcAngleSource | null;
  credits_charged?: number;
  credits_refunded?: number;
  fal_job_handle?: string | null;
  model_used?: string | null;
  fallback_used?: boolean;
  created_at: string;
}

export interface UgcBrandKitRecord {
  user_id: string;
  logo_ref: string | null;
  primary_color: string;
  secondary_color: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Phase UGC-1 Shared Types (Product Showcase MVP)
// ---------------------------------------------------------------------------

export const UGC_CATEGORIES = [
  'fashion_shoes',
  'beauty_skincare',
  'food_drinks',
  'phones_electronics',
  'home_kitchen',
  'vehicles_scooters',
] as const;

export type UgcCategoryId = (typeof UGC_CATEGORIES)[number];

export const UGC_LANGUAGES = [
  { code: 'en', name: 'English', nativeName: 'English' },
  { code: 'fr', name: 'French', nativeName: 'Français' },
] as const;

export type UgcLanguageCode = (typeof UGC_LANGUAGES)[number]['code'] | string;

export const UGC_AD_TYPES = ['product_showcase', 'in_use_demo', 'presenter'] as const;
export type UgcAdType = (typeof UGC_AD_TYPES)[number];

export const UGC_LIGHTING_OPTIONS = [
  'clean_studio',
  'warm_lifestyle',
  'dark_premium',
  'bright_outdoor',
] as const;
export type UgcLightingOption = (typeof UGC_LIGHTING_OPTIONS)[number];

export const UGC_CAMERA_MOVES = [
  'orbit_left',
  'orbit_right',
  'push_in',
  'pull_back_reveal',
  'macro_slide',
  'top_down_tilt',
  'parallax',
] as const;
export type UgcCameraMove = (typeof UGC_CAMERA_MOVES)[number];

export const UGC_SHOT_ROLES = [
  'hook_reveal',
  'orbit_360',
  'macro_detail',
  'feature_highlight',
  'context_scene',
  'cta_packshot',
] as const;
export type UgcShotRole = (typeof UGC_SHOT_ROLES)[number];

export type UgcDurationOption = 15 | 20 | 30;

export interface UgcConceptItem {
  index: number;
  title: string;
  hook: string;
  angle: string;
  lighting: UgcLightingOption;
  visual_direction: string;
}

export interface UgcShotPlanItem {
  shot_index: number;
  role: UgcShotRole;
  duration_seconds: number;
  camera_move: UgcCameraMove;
  lighting: UgcLightingOption;
  visual_prompt: string;
  narration_line: string;
  on_screen_text: string;
  sfx_prompt?: string;
  angle_source?: UgcAngleSource;
  status?: 'pending' | 'generating' | 'ready' | 'fallback' | 'failed' | 'stopped';
  keyframe_ref?: string | null;
  keyframe_url?: string | null;
  clip_ref?: string | null;
  clip_url?: string | null;
  qa_score?: number | null;
  qa_result?: UgcQaResult | null;
  fallback_used?: boolean;
  credits_charged?: number;
  credits_refunded?: number;
}

export interface UgcAdCopyData {
  headline: string;
  primary_text: string;
  description: string;
  cta_label: string;
  whatsapp_prefill: string;
}

export interface UgcScriptData {
  title: string;
  full_voiceover: string;
  duration_seconds: number;
  ad_copy: UgcAdCopyData;
}

export interface UgcFallbackNotice {
  shot_index: number;
  reason: 'provider_error' | 'qa_failed';
  refund_pct: number;
  credits_refunded: number;
  message: string;
}

export interface UgcAudioConfig {
  voice_id: string;
  voice_provider: VoiceProvider;
  premium_voice_id: string | null;
  voice_speed: number;
  music_track_id: string | null;
  sfx_enabled: boolean;
}

export interface UgcOutputsMap {
  master_9_16_ref?: string | null;
  master_9_16_url?: string | null;
  feed_4_5_ref?: string | null;
  feed_4_5_url?: string | null;
  square_1_1_ref?: string | null;
  square_1_1_url?: string | null;
}

export interface UgcQuoteLineItem {
  stage: 'plan' | 'keyframes' | 'produce';
  key: string;
  label: string;
  unit: string;
  quantity: number;
  credits: number;
}

export interface UgcQuoteBreakdown {
  duration_seconds: number;
  shot_count: number;
  tier: 'lite' | 'standard' | 'pro';
  plan_credits: number;
  keyframe_unit_credits: number;
  keyframe_credits: number;
  video_credits: number;
  video_billed_seconds: number;
  voice_credits: number;
  sfx_credits: number;
  render_credits: number;
  produce_credits: number;
  total_credits: number;
  fallback_refund_each_provider_err: number;
  fallback_refund_each_qa_fail: number;
  lines: UgcQuoteLineItem[];
  estimated_wholesale_usd?: number;
}

export interface UgcRecipeSummary {
  id: string;
  version: number;
  category: UgcCategoryId;
  ad_type: 'showcase';
  title: string;
  duration_options: number[];
  lighting_options: UgcLightingOption[];
  music_mood_tags: string[];
  qa_checklist_extra: string[];
  enabled: boolean;
}

export interface UgcPublicCatalog {
  enabled: boolean;
  categories: Array<{
    id: UgcCategoryId;
    recipe_id: string;
    recipe_version: number;
    enabled: boolean;
    duration_options: number[];
    lighting_options: UgcLightingOption[];
    music_mood_tags: string[];
  }>;
  languages: Array<{ code: string; name: string; nativeName: string }>;
  ad_types: Array<{ id: UgcAdType; enabled: boolean }>;
  limits: {
    max_photos: number;
    max_duration_seconds: number;
    min_photo_px: number;
    max_auto_retries: number;
    fallback_refund_pct: number;
    max_project_credits_cap: number;
    analyses_per_user_per_day: number;
  };
  plan_credits: number;
  free_concept_regens: number;
  tiers: VideoPublicTierCatalog[];
}



