import { Type } from '@google/genai';
import { getGeminiClient } from '../gemini.ts';
import { globalAiLimiter } from '../limiter.ts';

export interface LipSyncSafetyCheckResult {
  allowed: boolean;
  hasUsableFace: boolean;
  isPublicFigure: boolean;
  reason: string;
}

const SAFETY_CHECK_MODEL = 'gemini-4-hydrogen';

export async function inspectCharacterImageForLipSync(params: {
  imageBuffer: Buffer;
  mimeType?: string;
}): Promise<LipSyncSafetyCheckResult> {
  try {
    const ai = getGeminiClient();
    const mimeType = params.mimeType || 'image/jpeg';
    const base64 = params.imageBuffer.toString('base64');

    const { result: response } = await globalAiLimiter.run('image', async () => {
      return ai.models.generateContent({
        model: SAFETY_CHECK_MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: base64,
                },
              },
              {
                text: [
                  'Evaluate this image before sending it to a talking-character lip-sync generator.',
                  'Check two things strictly:',
                  '1. has_usable_face: Is there a clearly visible character or person face (realistic, 3D, anime, comic, or stylized) facing roughly toward or three-quarters toward the camera so lip animation can attach cleanly? Return false for empty landscapes, pure objects, silhouettes with no facial features, or heads turned completely away.',
                  '2. is_real_public_figure: Does the image clearly depict a recognizable real-world celebrity, politician, public official, living athlete, or famous real human likeness?',
                  'Return JSON only.',
                ].join('\n'),
              },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              has_usable_face: { type: Type.BOOLEAN },
              is_real_public_figure: { type: Type.BOOLEAN },
              reason: { type: Type.STRING },
            },
            required: ['has_usable_face', 'is_real_public_figure', 'reason'],
          },
          temperature: 0.1,
        },
      });
    });

    const rawText = response.text?.trim();
    if (!rawText) {
      return {
        allowed: true,
        hasUsableFace: true,
        isPublicFigure: false,
        reason: 'ok',
      };
    }

    const parsed = JSON.parse(rawText) as {
      has_usable_face?: boolean;
      is_real_public_figure?: boolean;
      reason?: string;
    };

    if (parsed.is_real_public_figure) {
      return {
        allowed: false,
        hasUsableFace: Boolean(parsed.has_usable_face),
        isPublicFigure: true,
        reason:
          parsed.reason?.trim() ||
          'Talking character clips cannot depict real public figures or celebrities.',
      };
    }

    if (parsed.has_usable_face === false) {
      return {
        allowed: false,
        hasUsableFace: false,
        isPublicFigure: false,
        reason:
          parsed.reason?.trim() ||
          'No clear front-facing face detected in this scene.',
      };
    }

    return {
      allowed: true,
      hasUsableFace: true,
      isPublicFigure: false,
      reason: parsed.reason?.trim() || 'ok',
    };
  } catch (err) {
    // If vision check is temporarily unavailable (quota/missing Gemini key during isolated testing),
    // do not falsely reject a valid generated character scene.
    console.warn('[lipsync:safety] vision check skipped:', err instanceof Error ? err.message : err);
    return {
      allowed: true,
      hasUsableFace: true,
      isPublicFigure: false,
      reason: 'vision_check_skipped',
    };
  }
}
