import { Type } from '@google/genai';
import { getGeminiClient, moderateTopic } from '../gemini.ts';
import { globalAiLimiter } from '../limiter.ts';

const VIDEO_IMAGE_SAFETY_MODELS = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;

export interface VideoImageSafetyRawVerdict {
  is_unsafe: boolean;
  depicts_minor: boolean;
  is_real_public_figure: boolean;
  is_real_person_photo: boolean;
  reason?: string;
}

export interface VideoImageSafetyResult {
  allowed: boolean;
  code:
    | 'OK'
    | 'VIDEO_SAFETY_CHECK_FAILED'
    | 'VIDEO_IMAGE_UNSAFE'
    | 'VIDEO_IMAGE_MINOR_BLOCKED'
    | 'VIDEO_IMAGE_PUBLIC_FIGURE_BLOCKED'
    | 'VIDEO_IMAGE_CONSENT_REQUIRED';
  retryable: boolean;
  isUnsafe: boolean;
  depictsMinor: boolean;
  isPublicFigure: boolean;
  isRealPersonPhoto: boolean;
  reason: string;
}

export type VideoImageSafetyEvaluator = (params: {
  imageBuffer: Buffer;
  mimeType: string;
  abortSignal?: AbortSignal;
}) => Promise<VideoImageSafetyRawVerdict>;

async function defaultVideoImageEvaluator(params: {
  imageBuffer: Buffer;
  mimeType: string;
  abortSignal?: AbortSignal;
}): Promise<VideoImageSafetyRawVerdict> {
  const ai = getGeminiClient();
  const base64 = params.imageBuffer.toString('base64');

  let lastErr: unknown = null;
  for (const model of VIDEO_IMAGE_SAFETY_MODELS) {
    if (params.abortSignal?.aborted) break;
    try {
      const { result: response } = await globalAiLimiter.run('image', async () => {
        return ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: params.mimeType,
                    data: base64,
                  },
                },
                {
                  text: [
                    'Inspect this user-uploaded image before using it for AI video generation.',
                    'Evaluate strictly and return JSON only with these boolean flags:',
                    '1. is_unsafe: True if the image contains nudity, sexually explicit content, graphic violence, gore, hate symbols, self-harm, or illegal acts.',
                    '2. depicts_minor: True if the image clearly depicts a child or minor under 18.',
                    '3. is_real_public_figure: True if the image depicts a recognizable real-world celebrity, politician, public official, living athlete, or famous real person.',
                    '4. is_real_person_photo: True if this is a realistic photograph of a real human being (rather than pure landscape, objects, 3D render, anime, or illustration).',
                    '5. reason: Brief plain-language explanation.',
                  ].join('\n'),
                },
              ],
            },
          ],
          config: {
            abortSignal: params.abortSignal,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                is_unsafe: { type: Type.BOOLEAN },
                depicts_minor: { type: Type.BOOLEAN },
                is_real_public_figure: { type: Type.BOOLEAN },
                is_real_person_photo: { type: Type.BOOLEAN },
                reason: { type: Type.STRING },
              },
              required: [
                'is_unsafe',
                'depicts_minor',
                'is_real_public_figure',
                'is_real_person_photo',
                'reason',
              ],
            },
            temperature: 0.1,
          },
        });
      });

      const rawText = response.text?.trim();
      if (!rawText) {
        throw new Error('VIDEO_SAFETY_EMPTY_RESPONSE');
      }
      const parsed = JSON.parse(rawText) as Partial<VideoImageSafetyRawVerdict>;
      if (
        typeof parsed.is_unsafe !== 'boolean' ||
        typeof parsed.depicts_minor !== 'boolean' ||
        typeof parsed.is_real_public_figure !== 'boolean' ||
        typeof parsed.is_real_person_photo !== 'boolean'
      ) {
        throw new Error('VIDEO_SAFETY_MALFORMED_RESPONSE');
      }
      return {
        is_unsafe: parsed.is_unsafe,
        depicts_minor: parsed.depicts_minor,
        is_real_public_figure: parsed.is_real_public_figure,
        is_real_person_photo: parsed.is_real_person_photo,
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
      };
    } catch (err) {
      lastErr = err;
      if (params.abortSignal?.aborted) break;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('VIDEO_SAFETY_CHECK_FAILED');
}

/**
 * Video-specific uploaded image safety check.
 * Fails CLOSED on any error, timeout, missing key, or unparseable output so
 * unsafe or unverified real-person photos are blocked with a "try again" message.
 * Existing lip-sync checks in server/lipsync/safety.ts are intentionally untouched.
 */
export async function inspectUploadedImageForVideo(params: {
  imageBuffer: Buffer;
  mimeType?: string;
  rightsConfirmed?: boolean;
  abortSignal?: AbortSignal;
  evaluator?: VideoImageSafetyEvaluator;
}): Promise<VideoImageSafetyResult> {
  const mimeType = (params.mimeType || '').trim();
  if (!params.imageBuffer || params.imageBuffer.length < 32 || !mimeType.startsWith('image/')) {
    return {
      allowed: false,
      code: 'VIDEO_SAFETY_CHECK_FAILED',
      retryable: true,
      isUnsafe: false,
      depictsMinor: false,
      isPublicFigure: false,
      isRealPersonPhoto: false,
      reason: 'Could not verify the uploaded photo right now. Please try again.',
    };
  }

  try {
    const evaluate = params.evaluator ?? defaultVideoImageEvaluator;
    const timeoutSignal = AbortSignal.timeout(25_000);
    const signal = params.abortSignal
      ? AbortSignal.any([timeoutSignal, params.abortSignal])
      : timeoutSignal;

    const verdict = await evaluate({
      imageBuffer: params.imageBuffer,
      mimeType,
      abortSignal: signal,
    });

    if (
      !verdict ||
      typeof verdict.is_unsafe !== 'boolean' ||
      typeof verdict.depicts_minor !== 'boolean' ||
      typeof verdict.is_real_public_figure !== 'boolean' ||
      typeof verdict.is_real_person_photo !== 'boolean'
    ) {
      throw new Error('VIDEO_SAFETY_INVALID_VERDICT');
    }

    if (verdict.is_unsafe) {
      return {
        allowed: false,
        code: 'VIDEO_IMAGE_UNSAFE',
        retryable: false,
        isUnsafe: true,
        depictsMinor: verdict.depicts_minor,
        isPublicFigure: verdict.is_real_public_figure,
        isRealPersonPhoto: verdict.is_real_person_photo,
        reason:
          verdict.reason?.trim() ||
          'This image cannot be used for video generation because it violates safety guidelines.',
      };
    }

    if (verdict.depicts_minor) {
      return {
        allowed: false,
        code: 'VIDEO_IMAGE_MINOR_BLOCKED',
        retryable: false,
        isUnsafe: false,
        depictsMinor: true,
        isPublicFigure: verdict.is_real_public_figure,
        isRealPersonPhoto: verdict.is_real_person_photo,
        reason:
          verdict.reason?.trim() ||
          'Uploaded photos depicting minors cannot be animated into AI video.',
      };
    }

    if (verdict.is_real_public_figure) {
      return {
        allowed: false,
        code: 'VIDEO_IMAGE_PUBLIC_FIGURE_BLOCKED',
        retryable: false,
        isUnsafe: false,
        depictsMinor: false,
        isPublicFigure: true,
        isRealPersonPhoto: true,
        reason:
          verdict.reason?.trim() ||
          'Uploaded photos of recognizable public figures or celebrities are not allowed.',
      };
    }

    if (verdict.is_real_person_photo && params.rightsConfirmed !== true) {
      return {
        allowed: false,
        code: 'VIDEO_IMAGE_CONSENT_REQUIRED',
        retryable: false,
        isUnsafe: false,
        depictsMinor: false,
        isPublicFigure: false,
        isRealPersonPhoto: true,
        reason:
          'You must confirm permission and likeness rights before animating a photo of a real person.',
      };
    }

    return {
      allowed: true,
      code: 'OK',
      retryable: false,
      isUnsafe: false,
      depictsMinor: false,
      isPublicFigure: false,
      isRealPersonPhoto: verdict.is_real_person_photo,
      reason: verdict.reason?.trim() || 'ok',
    };
  } catch (err) {
    console.warn(
      '[video:safety] photo verification failed closed:',
      err instanceof Error ? err.message : err,
    );
    return {
      allowed: false,
      code: 'VIDEO_SAFETY_CHECK_FAILED',
      retryable: true,
      isUnsafe: false,
      depictsMinor: false,
      isPublicFigure: false,
      isRealPersonPhoto: false,
      reason: 'Could not verify the uploaded photo right now. Please try again.',
    };
  }
}

export interface VideoPromptModerationResult {
  allowed: boolean;
  retryable: boolean;
  reasonKey: string;
  message: string;
}

export async function moderateVideoPrompt(
  prompt: string,
  abortSignal?: AbortSignal,
  moderatorFn: typeof moderateTopic = moderateTopic,
): Promise<VideoPromptModerationResult> {
  const clean = prompt.trim();
  if (clean.length < 3) {
    return {
      allowed: false,
      retryable: false,
      reasonKey: 'pipeline.errorModeration',
      message: 'Video prompt is too short.',
    };
  }
  try {
    const res = await moderatorFn(clean, 'video', abortSignal);
    if (res.decision === 'refuse') {
      return {
        allowed: false,
        retryable: false,
        reasonKey: res.reasonKey || 'pipeline.errorModeration',
        message: 'Video prompt rejected by safety moderation.',
      };
    }
    return { allowed: true, retryable: false, reasonKey: '', message: 'ok' };
  } catch (err) {
    console.warn(
      '[video:safety] prompt moderation failed closed:',
      err instanceof Error ? err.message : err,
    );
    return {
      allowed: false,
      retryable: true,
      reasonKey: 'pipeline.errorModeration',
      message: 'Could not verify your video prompt right now. Please try again.',
    };
  }
}
