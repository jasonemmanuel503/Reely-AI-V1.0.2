import { getLipSyncModelSpec, getLipSyncWholesaleUsdPerSec } from '../../src/shared/lipsyncModels.ts';
import { getSharedFalApiKey } from '../video/falClient.ts';
import type {
  LipSyncPollResult,
  LipSyncProvider,
  LipSyncSubmitInput,
  LipSyncSubmitResult,
} from './types.ts';

const FAL_QUEUE_BASE = 'https://queue.fal.run';

const ALLOWED_FAL_CONTROL_HOSTS = new Set(['queue.fal.run', 'fal.run', 'rest.alpha.fal.ai']);
const ALLOWED_FAL_MEDIA_SUFFIXES = ['.fal.media', '.fal.run', '.googleapis.com'];

interface EncodedFalJobHandle {
  endpointId: string;
  requestId: string;
  statusUrl: string;
  responseUrl: string;
  cancelUrl: string;
  maxSeconds: number;
  modelId: string;
}

function getFalApiKey(): string {
  return getSharedFalApiKey();
}

function assertSafeFalControlUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('fal_invalid_protocol');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !ALLOWED_FAL_CONTROL_HOSTS.has(host) &&
    !host.endsWith('.fal.run')
  ) {
    throw new Error(`fal_untrusted_control_host:${host}`);
  }
  return parsed.toString();
}

export function assertSafeFalMediaUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('fal_invalid_media_protocol');
  }
  const host = parsed.hostname.toLowerCase();
  const allowed =
    host === 'fal.media' ||
    host === 'fal.run' ||
    ALLOWED_FAL_MEDIA_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (!allowed) {
    throw new Error(`fal_untrusted_media_host:${host}`);
  }
  return parsed.toString();
}

function encodeHandle(payload: EncodedFalJobHandle): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeHandle(jobId: string): EncodedFalJobHandle {
  const parsed = JSON.parse(Buffer.from(jobId, 'base64url').toString('utf8')) as EncodedFalJobHandle;
  if (!parsed?.endpointId || !parsed?.requestId || !parsed?.statusUrl || !parsed?.responseUrl) {
    throw new Error('fal_invalid_job_handle');
  }
  return {
    ...parsed,
    statusUrl: assertSafeFalControlUrl(parsed.statusUrl),
    responseUrl: assertSafeFalControlUrl(parsed.responseUrl),
    cancelUrl: parsed.cancelUrl ? assertSafeFalControlUrl(parsed.cancelUrl) : '',
  };
}

function encodeEndpointPath(endpointId: string): string {
  return endpointId
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export class FalLipSyncProvider implements LipSyncProvider {
  readonly id = 'fal';

  isConfigured(): boolean {
    return getFalApiKey().length > 0;
  }

  async submit(input: LipSyncSubmitInput, signal?: AbortSignal): Promise<LipSyncSubmitResult> {
    const apiKey = getFalApiKey();
    if (!apiKey) {
      throw new Error('LIPSYNC_API_KEY_MISSING');
    }

    const spec = getLipSyncModelSpec(input.modelId);
    const endpointPath = encodeEndpointPath(spec.endpointId);
    const url = `${FAL_QUEUE_BASE}/${endpointPath}`;

    const bodyPayload: Record<string, unknown> = {
      image_url: input.imageUrl,
      audio_url: input.audioUrl,
      ...(spec.extraInput ?? {}),
    };

    if (spec.id === 'kling_v2_std' || spec.id === 'kling_v2_pro') {
      bodyPayload.prompt =
        input.prompt?.trim() ||
        'Natural expressive speaking face, steady eye contact, subtle realistic head and breathing motion.';
    }

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Key ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(bodyPayload),
      signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const err = new Error(
        `fal_submit_http_${response.status}:${errText.slice(0, 240)}`,
      ) as Error & { transient?: boolean; httpStatus?: number };
      err.httpStatus = response.status;
      err.transient = isTransientHttpStatus(response.status);
      throw err;
    }

    const data = (await response.json()) as {
      request_id?: string;
      status_url?: string;
      response_url?: string;
      cancel_url?: string;
      queue_position?: number;
    };

    if (!data.request_id) {
      throw new Error('fal_submit_missing_request_id');
    }

    const statusUrl = assertSafeFalControlUrl(
      data.status_url || `${FAL_QUEUE_BASE}/${endpointPath}/requests/${encodeURIComponent(data.request_id)}/status`,
    );
    const responseUrl = assertSafeFalControlUrl(
      data.response_url || `${FAL_QUEUE_BASE}/${endpointPath}/requests/${encodeURIComponent(data.request_id)}`,
    );
    const cancelUrl = assertSafeFalControlUrl(
      data.cancel_url || `${FAL_QUEUE_BASE}/${endpointPath}/requests/${encodeURIComponent(data.request_id)}/cancel`,
    );

    const jobId = encodeHandle({
      endpointId: spec.endpointId,
      requestId: data.request_id,
      statusUrl,
      responseUrl,
      cancelUrl,
      maxSeconds: input.maxSeconds,
      modelId: spec.id,
    });

    return {
      jobId,
      externalRequestId: data.request_id,
      queuePosition: typeof data.queue_position === 'number' ? data.queue_position : undefined,
    };
  }

  async poll(jobId: string, signal?: AbortSignal): Promise<LipSyncPollResult> {
    const apiKey = getFalApiKey();
    if (!apiKey) {
      return {
        jobId,
        status: 'failed',
        errorMessage: 'Lip sync API key is not configured.',
        transientError: false,
      };
    }

    const handle = decodeHandle(jobId);
    const statusRes = await fetch(`${handle.statusUrl}?logs=0`, {
      method: 'GET',
      headers: {
        Authorization: `Key ${apiKey}`,
        Accept: 'application/json',
      },
      signal,
    });

    if (!statusRes.ok) {
      const errText = await statusRes.text().catch(() => '');
      return {
        jobId,
        status: 'failed',
        errorMessage: `fal status HTTP ${statusRes.status}: ${errText.slice(0, 180)}`,
        transientError: isTransientHttpStatus(statusRes.status),
      };
    }

    const statusPayload = (await statusRes.json()) as {
      status?: string;
      queue_position?: number;
      error?: string;
    };

    const falStatus = String(statusPayload.status || '').toUpperCase();
    if (falStatus === 'IN_QUEUE') {
      return {
        jobId,
        status: 'queued',
        queuePosition:
          typeof statusPayload.queue_position === 'number'
            ? statusPayload.queue_position
            : undefined,
      };
    }
    if (falStatus === 'IN_PROGRESS') {
      return {
        jobId,
        status: 'processing',
      };
    }
    if (falStatus !== 'COMPLETED') {
      return {
        jobId,
        status: 'failed',
        errorMessage: statusPayload.error || `fal job ended with status ${falStatus || 'UNKNOWN'}`,
        transientError: falStatus === '' || falStatus === 'FAILED',
      };
    }

    const resultRes = await fetch(handle.responseUrl, {
      method: 'GET',
      headers: {
        Authorization: `Key ${apiKey}`,
        Accept: 'application/json',
      },
      signal,
    });

    if (!resultRes.ok) {
      const errText = await resultRes.text().catch(() => '');
      return {
        jobId,
        status: 'failed',
        errorMessage: `fal result HTTP ${resultRes.status}: ${errText.slice(0, 180)}`,
        transientError: isTransientHttpStatus(resultRes.status),
      };
    }

    const resultPayload = (await resultRes.json()) as {
      video?: { url?: string };
      video_url?: string;
      duration?: number;
    };

    const rawVideoUrl = resultPayload.video?.url || resultPayload.video_url || '';
    if (!rawVideoUrl) {
      return {
        jobId,
        status: 'failed',
        errorMessage: 'fal.ai completed without returning a video URL.',
        transientError: true,
      };
    }

    const safeVideoUrl = assertSafeFalMediaUrl(rawVideoUrl);
    const durationSec =
      typeof resultPayload.duration === 'number' && Number.isFinite(resultPayload.duration)
        ? resultPayload.duration
        : handle.maxSeconds;
    const wholesalePerSec = getLipSyncWholesaleUsdPerSec(handle.modelId);

    return {
      jobId,
      status: 'completed',
      videoUrl: safeVideoUrl,
      durationSec,
      costUsdEstimate: Number((durationSec * wholesalePerSec).toFixed(4)),
    };
  }

  async cancel(jobId: string): Promise<void> {
    const apiKey = getFalApiKey();
    if (!apiKey) return;
    try {
      const handle = decodeHandle(jobId);
      if (!handle.cancelUrl) return;
      await fetch(handle.cancelUrl, {
        method: 'PUT',
        headers: {
          Authorization: `Key ${apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      // Best-effort cancellation
    }
  }

  async testConnection(): Promise<{
    ok: boolean;
    latencyMs: number;
    message: string;
    httpStatus?: number;
  }> {
    const apiKey = getFalApiKey();
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        message: 'LIPSYNC_API_KEY is not set in server Secrets.',
      };
    }

    const started = Date.now();
    try {
      const probeUrl = `${FAL_QUEUE_BASE}/fal-ai/kling-video/ai-avatar/v2/standard/requests/00000000-0000-0000-0000-000000000000/status`;
      const res = await fetch(probeUrl, {
        method: 'GET',
        headers: {
          Authorization: `Key ${apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });
      const latencyMs = Date.now() - started;

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs,
          httpStatus: res.status,
          message: `fal.ai rejected LIPSYNC_API_KEY (HTTP ${res.status}). Check your key in Secrets.`,
        };
      }

      if (res.status === 404 || res.status === 400 || res.status === 422 || res.ok) {
        return {
          ok: true,
          latencyMs,
          httpStatus: res.status,
          message: `Connected to fal.ai Queue API (${latencyMs}ms).`,
        };
      }

      return {
        ok: false,
        latencyMs,
        httpStatus: res.status,
        message: `fal.ai responded with HTTP ${res.status}.`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: err instanceof Error ? err.message : 'Network error connecting to fal.ai',
      };
    }
  }
}
