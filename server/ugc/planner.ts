import { Type, type GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type {
  UgcAdBrief,
  UgcAdCopyData,
  UgcAngleSource,
  UgcBrandKitRecord,
  UgcCameraMove,
  UgcConceptItem,
  UgcLightingOption,
  UgcOverlaySpec,
  UgcProductSheet,
  UgcScriptData,
  UgcShotPlanItem,
  UgcShotRole,
} from '../../src/shared/types.ts';
import {
  UGC_CAMERA_MOVES,
  UGC_LIGHTING_OPTIONS,
  UGC_SHOT_ROLES,
} from '../../src/shared/types.ts';
import {
  DEFAULT_VIDEO_PRICING_SETTINGS,
  type AccountTier,
  type VideoPricingSettings,
} from '../../src/shared/videoPricing.ts';
import { getVideoPricingSettings } from '../db.ts';
import { generateWithModelFallback } from '../gemini.ts';
import type { UgcRecipe } from './recipes/schema.ts';

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

function normalizeLanguageName(code: string): string {
  return code.trim().toLowerCase() === 'fr' ? 'French (Français)' : 'English';
}

const UgcConceptListSchema = z.object({
  concepts: z
    .array(
      z.object({
        title: z.string().trim().min(2).max(120),
        hook: z.string().trim().min(4).max(260),
        angle: z.string().trim().min(4).max(260),
        lighting: z.enum(UGC_LIGHTING_OPTIONS),
        visual_direction: z.string().trim().min(5).max(400),
      }),
    )
    .min(3)
    .max(3),
});

export async function generateUgcConcepts(params: {
  recipe: UgcRecipe;
  language: string;
  productSheet: UgcProductSheet;
  brief: UgcAdBrief;
  lightingPreference?: UgcLightingOption;
  accountTier?: AccountTier | 'pro';
  textSettings?: Partial<VideoPricingSettings>;
  aiClient?: Pick<GoogleGenAI, 'models'>;
  abortSignal?: AbortSignal;
}): Promise<{ concepts: UgcConceptItem[]; model: string }> {
  const settings = params.textSettings
    ? { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...params.textSettings }
    : getVideoPricingSettings();

  const langLabel = normalizeLanguageName(params.language);
  const preferredLighting = params.lightingPreference ?? params.recipe.lighting_options[0] ?? 'clean_studio';

  const prompt = [
    `Create 3 distinct commercial Product Showcase hook concepts in ${langLabel} for a mobile video ad.`,
    `Category recipe: ${params.recipe.title} (${params.recipe.category}).`,
    `Product sheet: ${JSON.stringify(params.productSheet)}`,
    `Product brief: ${JSON.stringify(params.brief)}`,
    `Allowed lighting values: ${params.recipe.lighting_options.join(', ')}. Default preferred: ${preferredLighting}.`,
    'Rules:',
    `- Write ALL user-facing concept titles, hooks, and visual directions in ${langLabel}.`,
    '- Focus strictly on cinematic Product Showcase (product hero framing, craft/texture reveals, benefit demonstrations, zero fake people or fabricated testimonials).',
    '- Make all 3 concepts genuinely distinct angles (e.g., craftsmanship macro hook, crisp problem/solution benefit hook, lifestyle desire/offer hook).',
    '- Do NOT invent product claims not present in the product sheet or brief.',
  ].join('\n');

  const { resp, model } = await generateWithModelFallback(
    [{ role: 'user', parts: [{ text: prompt }] }],
    {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          concepts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                hook: { type: Type.STRING },
                angle: { type: Type.STRING },
                lighting: { type: Type.STRING },
                visual_direction: { type: Type.STRING },
              },
              required: ['title', 'hook', 'angle', 'lighting', 'visual_direction'],
            },
          },
        },
        required: ['concepts'],
      },
      temperature: 0.55,
      timeoutMs: 30_000,
      label: 'ugcConcepts',
      abortSignal: params.abortSignal,
      aiClient: params.aiClient,
      textConfig: {
        accountTier: params.accountTier ?? 'paid',
        task: 'ugc_script',
        settings,
      },
    },
  );

  const parsed = UgcConceptListSchema.parse(JSON.parse(stripJsonFences(resp.text || '')));
  const concepts: UgcConceptItem[] = parsed.concepts.map((c, idx) => ({
    index: idx,
    title: c.title,
    hook: c.hook,
    angle: c.angle,
    lighting: (params.recipe.lighting_options as readonly string[]).includes(c.lighting)
      ? c.lighting
      : preferredLighting,
    visual_direction: c.visual_direction,
  }));

  return { concepts, model };
}

export function allocateShotDurationsFromRecipe(
  recipe: UgcRecipe,
  targetDurationSeconds: number,
): Array<{
  shot_index: number;
  role: UgcShotRole;
  duration_seconds: number;
  camera_move: UgcCameraMove;
  composition_notes: string;
}> {
  const templates = recipe.shot_templates;
  const clampedTotal = Math.max(12, Math.min(45, Math.round(targetDurationSeconds || 15)));

  // Pick how many shots fit comfortably in 3–5s windows
  let shotCount = clampedTotal <= 16 ? 4 : clampedTotal <= 22 ? 5 : 6;
  shotCount = Math.min(templates.length, Math.max(3, shotCount));

  // Ensure cta_packshot is always last and hook_reveal is always first
  const first = templates.find((t) => t.role === 'hook_reveal') ?? templates[0];
  const last = templates.find((t) => t.role === 'cta_packshot') ?? templates[templates.length - 1];
  const middles = templates.filter((t) => t !== first && t !== last);
  const selectedTemplates = [first, ...middles.slice(0, Math.max(1, shotCount - 2)), last].slice(
    0,
    shotCount,
  );

  const durations = selectedTemplates.map((t) => t.default_seconds);
  let sum = durations.reduce((a, b) => a + b, 0);

  // Adjust up or down within template [min_seconds, max_seconds] (3..5s) to hit clampedTotal
  let guard = 0;
  while (sum !== clampedTotal && guard < 40) {
    guard++;
    let changed = false;
    for (let i = 0; i < selectedTemplates.length && sum !== clampedTotal; i++) {
      const t = selectedTemplates[i];
      if (sum < clampedTotal && durations[i] < t.max_seconds) {
        durations[i] += 1;
        sum += 1;
        changed = true;
      } else if (sum > clampedTotal && durations[i] > t.min_seconds) {
        durations[i] -= 1;
        sum -= 1;
        changed = true;
      }
    }
    if (!changed) break;
  }

  return selectedTemplates.map((tpl, idx) => ({
    shot_index: idx,
    role: tpl.role,
    duration_seconds: durations[idx],
    camera_move: tpl.recommended_camera,
    composition_notes: tpl.composition_notes,
  }));
}

const UgcPlanOutputSchema = z.object({
  title: z.string().trim().min(2).max(140),
  full_voiceover: z.string().trim().min(10).max(1500),
  shots: z
    .array(
      z.object({
        shot_index: z.number().int().min(0),
        visual_prompt: z.string().trim().min(10).max(800),
        narration_line: z.string().trim().min(2).max(400),
        on_screen_text: z.string().trim().max(80),
        sfx_prompt: z.string().trim().max(240),
        camera_move: z.enum(UGC_CAMERA_MOVES).optional(),
      }),
    )
    .min(3)
    .max(8),
  ad_copy: z.object({
    headline: z.string().trim().min(3).max(90),
    primary_text: z.string().trim().min(10).max(700),
    description: z.string().trim().min(3).max(160),
    cta_label: z.string().trim().min(2).max(40),
    whatsapp_prefill: z.string().trim().min(4).max(260),
  }),
});

export function buildDefaultUgcOverlaySpec(params: {
  recipe: UgcRecipe;
  language: string;
  durationSeconds: number;
  brief: UgcAdBrief;
  shots: UgcShotPlanItem[];
  brandKit?: UgcBrandKitRecord | null;
  adCopy?: UgcAdCopyData | null;
}): UgcOverlaySpec {
  const langKey = params.language.trim().toLowerCase() === 'fr' ? 'fr' : 'en';
  const defaultCta = params.recipe.overlay_defaults.cta_by_language[langKey];
  const productName = (params.brief.product_name || '').trim();
  const priceOffer = (params.brief.offer_text || params.brief.price_text || '').trim();
  const ctaText = (params.brief.cta_text || params.adCopy?.cta_label || defaultCta).trim();
  const contactText = (params.brief.contact_text || '').trim();

  const totalDur = Math.max(10, params.durationSeconds);
  const endCardDur = params.recipe.overlay_defaults.end_card_duration_sec;

  let cursor = 0;
  const callouts = params.shots
    .map((shot) => {
      const startSec = Number(cursor.toFixed(2));
      const endSec = Number(Math.min(totalDur - endCardDur, cursor + shot.duration_seconds).toFixed(2));
      cursor += shot.duration_seconds;
      if (!shot.on_screen_text.trim() || endSec <= startSec + 0.3) return null;
      return {
        text: shot.on_screen_text.trim(),
        startSec,
        endSec,
        position: 'lower' as const,
      };
    })
    .filter((c): c is NonNullable<typeof c> => Boolean(c));

  return {
    aspectRatio: '9:16',
    brandColors: {
      primary: params.brandKit?.primary_color || '#111827',
      secondary: params.brandKit?.secondary_color || '#F59E0B',
      text: '#FFFFFF',
    },
    animation: params.recipe.overlay_defaults.animation,
    productName: productName
      ? { text: productName, startSec: 0, endSec: totalDur - endCardDur }
      : undefined,
    priceOrOffer: priceOffer
      ? { text: priceOffer, startSec: 0.4, endSec: totalDur - endCardDur }
      : undefined,
    cta: ctaText ? { text: ctaText, startSec: Math.max(2, totalDur * 0.45), endSec: totalDur - endCardDur } : undefined,
    contact: contactText ? { text: contactText, startSec: Math.max(2, totalDur * 0.45), endSec: totalDur - endCardDur } : undefined,
    logo: params.brandKit?.logo_ref
      ? {
          ref: params.brandKit.logo_ref,
          position: 'top_right',
          maxWidthPx: 140,
          startSec: 0,
          endSec: totalDur,
        }
      : undefined,
    callouts,
    endCard: {
      enabled: true,
      durationSec: endCardDur,
      headline: productName || params.adCopy?.headline || undefined,
      subheadline: priceOffer || undefined,
      ctaText,
      contactText: contactText || undefined,
    },
  };
}

export async function generateUgcScriptAndPlan(params: {
  recipe: UgcRecipe;
  language: string;
  durationSeconds: number;
  lighting: UgcLightingOption;
  productSheet: UgcProductSheet;
  brief: UgcAdBrief;
  concept: UgcConceptItem;
  uploadedSlots?: string[];
  brandKit?: UgcBrandKitRecord | null;
  accountTier?: AccountTier | 'pro';
  textSettings?: Partial<VideoPricingSettings>;
  aiClient?: Pick<GoogleGenAI, 'models'>;
  abortSignal?: AbortSignal;
}): Promise<{
  script: UgcScriptData;
  shots: UgcShotPlanItem[];
  adCopy: UgcAdCopyData;
  overlays: UgcOverlaySpec;
  model: string;
}> {
  const settings = params.textSettings
    ? { ...DEFAULT_VIDEO_PRICING_SETTINGS, ...params.textSettings }
    : getVideoPricingSettings();

  const langKey = params.language.trim().toLowerCase() === 'fr' ? 'fr' : 'en';
  const langLabel = normalizeLanguageName(params.language);
  const slotLayout = allocateShotDurationsFromRecipe(params.recipe, params.durationSeconds);
  const effectiveDuration = slotLayout.reduce((s, a) => s + a.duration_seconds, 0);

  const visibleSidesLower = new Set(
    [
      ...(params.uploadedSlots ?? []),
      ...(params.productSheet.visible_sides ?? []),
    ].map((v) => v.trim().toLowerCase()),
  );

  const prompt = [
    `Produce a complete ${effectiveDuration}-second commercial Product Showcase video plan + Facebook/WhatsApp ad copy in ${langLabel}.`,
    `Recipe: ${params.recipe.title} | Voice style: ${params.recipe.voice_style_by_language[langKey]}`,
    `Selected hook concept: ${JSON.stringify(params.concept)}`,
    `Lighting setting: ${params.lighting}`,
    `Product sheet: ${JSON.stringify(params.productSheet)}`,
    `Product brief: ${JSON.stringify(params.brief)}`,
    `Exact shot slots (preserve shot_index 0..${slotLayout.length - 1}): ${JSON.stringify(slotLayout)}`,
    `Allowed camera moves: ${params.recipe.camera_moves.join(', ')}`,
    `Positive visual rules: ${params.recipe.positive_fragments.join('; ')}`,
    `Negative visual rules: ${params.recipe.negative_fragments.join('; ')}`,
    'STRICT INSTRUCTIONS:',
    `- Write ALL narration_line, full_voiceover, on_screen_text, title, and ALL ad_copy fields strictly in ${langLabel}.`,
    '- Target natural spoken pacing (~2.2 words/sec for this duration) so the voiceover finishes comfortably inside the video.',
    '- NEVER embed text, captions, prices, or watermarks inside visual_prompt (overlays are rendered cleanly on top afterwards).',
    '- NEVER fabricate reviews, statistics, medical claims, or first-person customer testimonials.',
    '- Write concise punchy on_screen_text (2 to 6 words per shot) and vivid visual_prompt for product photography/video choreography.',
  ].join('\n');

  const { resp, model } = await generateWithModelFallback(
    [{ role: 'user', parts: [{ text: prompt }] }],
    {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          full_voiceover: { type: Type.STRING },
          shots: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                shot_index: { type: Type.INTEGER },
                visual_prompt: { type: Type.STRING },
                narration_line: { type: Type.STRING },
                on_screen_text: { type: Type.STRING },
                sfx_prompt: { type: Type.STRING },
                camera_move: { type: Type.STRING },
              },
              required: [
                'shot_index',
                'visual_prompt',
                'narration_line',
                'on_screen_text',
                'sfx_prompt',
              ],
            },
          },
          ad_copy: {
            type: Type.OBJECT,
            properties: {
              headline: { type: Type.STRING },
              primary_text: { type: Type.STRING },
              description: { type: Type.STRING },
              cta_label: { type: Type.STRING },
              whatsapp_prefill: { type: Type.STRING },
            },
            required: [
              'headline',
              'primary_text',
              'description',
              'cta_label',
              'whatsapp_prefill',
            ],
          },
        },
        required: ['title', 'full_voiceover', 'shots', 'ad_copy'],
      },
      temperature: 0.4,
      timeoutMs: 40_000,
      label: 'ugcScriptAndCopy',
      abortSignal: params.abortSignal,
      aiClient: params.aiClient,
      textConfig: {
        accountTier: params.accountTier ?? 'paid',
        task: 'ugc_script',
        settings,
      },
    },
  );

  const parsed = UgcPlanOutputSchema.parse(JSON.parse(stripJsonFences(resp.text || '')));

  const shots: UgcShotPlanItem[] = slotLayout.map((slot, idx) => {
    const gen = parsed.shots.find((s) => s.shot_index === idx) ?? parsed.shots[idx];
    const requestedCamera =
      gen?.camera_move && (UGC_CAMERA_MOVES as readonly string[]).includes(gen.camera_move)
        ? (gen.camera_move as UgcCameraMove)
        : slot.camera_move;

    // Determine whether this shot likely uses an unseen/inferred angle vs uploaded front/side/detail view
    let angleSource: UgcAngleSource = 'uploaded';
    if (slot.role === 'orbit_360' && !visibleSidesLower.has('side') && !visibleSidesLower.has('back')) {
      angleSource = 'ai_inferred';
    } else if (slot.role === 'macro_detail' && !visibleSidesLower.has('detail') && visibleSidesLower.size < 2) {
      angleSource = 'ai_inferred';
    } else if (visibleSidesLower.size === 0) {
      angleSource = 'ai_inferred';
    }

    return {
      shot_index: idx,
      role: (UGC_SHOT_ROLES as readonly string[]).includes(slot.role) ? slot.role : 'feature_highlight',
      duration_seconds: slot.duration_seconds,
      camera_move: requestedCamera,
      lighting: params.lighting,
      visual_prompt: gen?.visual_prompt || slot.composition_notes,
      narration_line: gen?.narration_line || '',
      on_screen_text: gen?.on_screen_text || '',
      sfx_prompt: gen?.sfx_prompt || 'subtle studio shimmer transition',
      angle_source: angleSource,
      status: 'pending',
    };
  });

  const script: UgcScriptData = {
    title: parsed.title,
    full_voiceover: parsed.full_voiceover || shots.map((s) => s.narration_line).join(' '),
    duration_seconds: effectiveDuration,
    ad_copy: parsed.ad_copy,
  };

  const overlays = buildDefaultUgcOverlaySpec({
    recipe: params.recipe,
    language: params.language,
    durationSeconds: effectiveDuration,
    brief: params.brief,
    shots,
    brandKit: params.brandKit,
    adCopy: parsed.ad_copy,
  });

  return {
    script,
    shots,
    adCopy: parsed.ad_copy,
    overlays,
    model,
  };
}
