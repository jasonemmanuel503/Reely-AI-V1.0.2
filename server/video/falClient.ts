const FAL_QUEUE_BASE = 'https://queue.fal.run';

const ALLOWED_FAL_CONTROL_HOSTS = new Set(['queue.fal.run', 'fal.run', 'rest.alpha.fal.ai']);
const ALLOWED_FAL_MEDIA_SUFFIXES = ['.fal.media', '.fal.run', '.googleapis.com'];

export interface EncodedFalQueueHandle {
  endpointId: string;
  requestId: string;
  statusUrl: string;
  responseUrl: string;
  cancelUrl: string;
  modelId: string;
  maxSeconds: number;
}

function cleanKeyCandidate(raw: string | undefined): string {
  const trimmed = (raw || '').trim();
  if (
    !trimmed ||
    trimmed === 'MY_FAL_API_KEY' ||
    trimmed === 'MY_LIPSYNC_API_KEY' ||
    trimmed === 'your-fal-key' ||
    trimmed.toLowerCase().includes('placeholder')
  ) {
    return '';
  }
  return trimmed;
}

/**
 * Shared fal.ai API key resolver.
 * Prefers FAL_API_KEY and falls back to LIPSYNC_API_KEY for backward compatibility.
 */
export function getSharedFalApiKey(): string {
  return cleanKeyCandidate(process.env.FAL_API_KEY) || cleanKeyCandidate(process.env.LIPSYNC_API_KEY);
}

export function assertSafeFalControlUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('fal_invalid_protocol');
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_FAL_CONTROL_HOSTS.has(host) && !host.endsWith('.fal.run')) {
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

export function encodeFalQueueHandle(payload: EncodedFalQueueHandle): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeFalQueueHandle(handle: string): EncodedFalQueueHandle {
  const parsed = JSON.parse(Buffer.from(handle, 'base64url').toString('utf8')) as EncodedFalQueueHandle;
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

export function encodeFalEndpointPath(endpointId: string): string {
  return endpointId
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function isTransientFalHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export async function submitFalQueueJob(params: {
  endpointId: string;
  modelId: string;
  maxSeconds: number;
  input: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{
  jobHandle: string;
  externalRequestId: string;
  queuePosition?: number;
}> {
  const apiKey = getSharedFalApiKey();
  if (!apiKey) {
    throw new Error('FAL_API_KEY_MISSING');
  }

  const endpointPath = encodeFalEndpointPath(params.endpointId);
  const url = `${FAL_QUEUE_BASE}/${endpointPath}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Key ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(params.input),
    signal: params.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const err = new Error(
      `fal_submit_http_${response.status}:${errText.slice(0, 240)}`,
    ) as Error & { transient?: boolean; httpStatus?: number };
    err.httpStatus = response.status;
    err.transient = isTransientFalHttpStatus(response.status);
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
    data.status_url ||
      `${FAL_QUEUE_BASE}/${endpointPath}/requests/${encodeURIComponent(data.request_id)}/status`,
  );
  const responseUrl = assertSafeFalControlUrl(
    data.response_url ||
      `${FAL_QUEUE_BASE}/${endpointPath}/requests/${encodeURIComponent(data.request_id)}`,
  );
  const cancelUrl = assertSafeFalControlUrl(
    data.cancel_url ||
      `${FAL_QUEUE_BASE}/${endpointPath}/requests/${encodeURIComponent(data.request_id)}/cancel`,
  );

  const jobHandle = encodeFalQueueHandle({
    endpointId: params.endpointId,
    requestId: data.request_id,
    statusUrl,
    responseUrl,
    cancelUrl,
    modelId: params.modelId,
    maxSeconds: params.maxSeconds,
  });

  return {
    jobHandle,
    externalRequestId: data.request_id,
    queuePosition: typeof data.queue_position === 'number' ? data.queue_position : undefined,
  };
}

export interface FalVideoPollResult {
  jobHandle: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  queuePosition?: number;
  videoUrl?: string;
  durationSec?: number;
  errorMessage?: string;
  transientError?: boolean;
}

export async function pollFalQueueJob(
  jobHandle: string,
  signal?: AbortSignal,
): Promise<FalVideoPollResult> {
  const apiKey = getSharedFalApiKey();
  if (!apiKey) {
    return {
      jobHandle,
      status: 'failed',
      errorMessage: 'fal.ai API key (FAL_API_KEY / LIPSYNC_API_KEY) is not configured.',
      transientError: false,
    };
  }

  const handle = decodeFalQueueHandle(jobHandle);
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
      jobHandle,
      status: 'failed',
      errorMessage: `fal status HTTP ${statusRes.status}: ${errText.slice(0, 180)}`,
      transientError: isTransientFalHttpStatus(statusRes.status),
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
      jobHandle,
      status: 'queued',
      queuePosition:
        typeof statusPayload.queue_position === 'number'
          ? statusPayload.queue_position
          : undefined,
    };
  }
  if (falStatus === 'IN_PROGRESS') {
    return {
      jobHandle,
      status: 'processing',
    };
  }
  if (falStatus !== 'COMPLETED') {
    return {
      jobHandle,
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
      jobHandle,
      status: 'failed',
      errorMessage: `fal result HTTP ${resultRes.status}: ${errText.slice(0, 180)}`,
      transientError: isTransientFalHttpStatus(resultRes.status),
    };
  }

  const resultPayload = (await resultRes.json()) as {
    video?: { url?: string; duration?: number };
    video_url?: string;
    duration?: number;
  };

  const rawVideoUrl = resultPayload.video?.url || resultPayload.video_url || '';
  if (!rawVideoUrl) {
    return {
      jobHandle,
      status: 'failed',
      errorMessage: 'fal.ai completed without returning a video URL.',
      transientError: true,
    };
  }

  const safeVideoUrl = assertSafeFalMediaUrl(rawVideoUrl);
  const rawDur = resultPayload.video?.duration ?? resultPayload.duration;
  const durationSec =
    typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0
      ? rawDur
      : undefined;

  return {
    jobHandle,
    status: 'completed',
    videoUrl: safeVideoUrl,
    durationSec,
  };
}

export async function cancelFalQueueJob(jobHandle: string): Promise<void> {
  const apiKey = getSharedFalApiKey();
  if (!apiKey) return;
  try {
    const handle = decodeFalQueueHandle(jobHandle);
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

export async function testFalQueueConnection(probeEndpointId = 'fal-ai/veo3.1/lite'): Promise<{
  ok: boolean;
  latencyMs: number;
  message: string;
  httpStatus?: number;
}> {
  const apiKey = getSharedFalApiKey();
  if (!apiKey) {
    return {
      ok: false,
      latencyMs: 0,
      message: 'FAL_API_KEY (or LIPSYNC_API_KEY) is not set in server Secrets.',
    };
  }

  const started = Date.now();
  try {
    const endpointPath = encodeFalEndpointPath(probeEndpointId);
    const probeUrl = `${FAL_QUEUE_BASE}/${endpointPath}/requests/00000000-0000-0000-0000-000000000000/status`;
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
        message: `fal.ai rejected the configured API key (HTTP ${res.status}). Check your key in Secrets.`,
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
