import { z } from 'zod';
import {
  UGC_CAMERA_MOVES,
  UGC_CATEGORIES,
  UGC_LIGHTING_OPTIONS,
  UGC_SHOT_ROLES,
} from '../../../src/shared/types.ts';

export const UgcShotTemplateSchema = z.object({
  role: z.enum(UGC_SHOT_ROLES),
  min_seconds: z.number().int().min(3).max(5),
  max_seconds: z.number().int().min(3).max(5),
  default_seconds: z.number().int().min(3).max(5),
  recommended_camera: z.enum(UGC_CAMERA_MOVES),
  composition_notes: z.string().trim().min(5).max(300),
});

export const UgcRecipeSchema = z.object({
  id: z.string().trim().min(3).max(80),
  version: z.number().int().min(1),
  category: z.enum(UGC_CATEGORIES),
  ad_type: z.literal('showcase'),
  title: z.string().trim().min(2).max(120),
  enabled_by_default: z.boolean().default(true),
  duration_options: z.array(z.union([z.literal(15), z.literal(20), z.literal(30)])).min(1),
  shot_templates: z.array(UgcShotTemplateSchema).min(3).max(8),
  camera_moves: z.array(z.enum(UGC_CAMERA_MOVES)).min(3),
  lighting_options: z.array(z.enum(UGC_LIGHTING_OPTIONS)).min(2),
  positive_fragments: z.array(z.string().trim().min(2).max(200)).min(3),
  negative_fragments: z.array(z.string().trim().min(2).max(200)).min(3),
  overlay_defaults: z.object({
    animation: z.enum(['none', 'fade', 'slide']),
    end_card_duration_sec: z.number().min(1.5).max(4),
    cta_by_language: z.object({
      en: z.string().trim().min(2).max(60),
      fr: z.string().trim().min(2).max(60),
    }),
  }),
  voice_style_by_language: z.object({
    en: z.string().trim().min(5).max(240),
    fr: z.string().trim().min(5).max(240),
  }),
  music_mood_tags: z.array(z.string().trim().min(2).max(40)).min(1),
  qa_checklist_extra: z.array(z.string().trim().min(3).max(180)).min(1),
});

export type UgcRecipe = z.infer<typeof UgcRecipeSchema>;
