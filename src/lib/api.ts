import type { BulkSceneUpdateItem, BulkSceneUpdateResponse } from '../shared/types.ts';

let memoryToken: string | null = null;

export function setAuthToken(token: string | null) {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

const PRESERVED_5XX_ERROR_KEYS = new Set([
  'admin.loadFailed',
  'errors.supabaseNotConfigured',
  'pipeline.errorAiNotConfigured',
  'pipeline.errorAiPermissionDenied',
  'pipeline.errorModelUnavailable',
  'pipeline.errorFileTooLarge',
  'pipeline.errorQuotaExceeded',
  'uploads.errorAiNotConfigured',
  'uploads.errorAiPermissionDenied',
  'uploads.errorModelUnavailable',
  'uploads.errorRefAiTooLarge',
  'wizard.previewErrorAiNotConfigured',
  'wizard.previewErrorQuota',
  'wizard.previewErrorNoAudio',
  'wizard.previewErrorStorageFailed',
  'wizard.previewErrorFailed',
  'wizard.surpriseKeyMissing',
  'video.enhanceError',
  'video.clipRegenFailed',
]);

const DEFAULT_API_TIMEOUT_MS = 30_000;

export type ApiFetchOptions = RequestInit & {
  timeoutMs?: number;
};

const isDevEnv = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);

function logDevApiError(url: string, err: ApiError): void {
  if (isDevEnv) {
    console.error('[apiFetch]', {
      url,
      status: err.status,
      code: err.code,
      errorKey: err.errorKey,
    });
  }
}

export class ApiError extends Error {
  status: number;
  errorKey: string;
  code: string;
  data: Record<string, unknown>;

  constructor(
    status: number,
    errorKey: string,
    data: Record<string, unknown> = {},
    code = ''
  ) {
    super(errorKey);
    this.status = status;
    this.errorKey = errorKey;
    this.code = code || (typeof data.code === 'string' ? data.code : '');
    this.data = data;
  }
}

function mapHttpError(
  status: number,
  isJson: boolean,
  parsed: Record<string, unknown>,
  fallbackNonServerKey = 'errors.serverUnavailable'
): ApiError {
  const serverKey = typeof parsed.errorKey === 'string' ? parsed.errorKey : '';
  const serverCode = typeof parsed.code === 'string' ? parsed.code : '';

  if (status === 429) {
    return new ApiError(
      status,
      serverKey && serverKey !== 'auth.errorGeneric' ? serverKey : 'errors.tooManyAttempts',
      parsed,
      serverCode || 'RATE_LIMITED'
    );
  }

  if (status === 503 && serverCode === 'SUPABASE_NOT_CONFIGURED') {
    return new ApiError(
      status,
      serverKey || 'errors.supabaseNotConfigured',
      parsed,
      'SUPABASE_NOT_CONFIGURED'
    );
  }

  if (!isJson || status >= 500) {
    if (isJson && status >= 500 && PRESERVED_5XX_ERROR_KEYS.has(serverKey)) {
      return new ApiError(
        status,
        serverKey,
        parsed,
        serverCode || `HTTP_${status}`
      );
    }
    return new ApiError(
      status,
      'errors.serverUnavailable',
      parsed,
      serverCode || (!isJson ? 'NON_JSON_RESPONSE' : `HTTP_${status}`)
    );
  }

  if (status === 401) {
    return new ApiError(
      status,
      serverKey || 'auth.errorInvalidCredentials',
      parsed,
      serverCode || 'UNAUTHORIZED'
    );
  }

  return new ApiError(
    status,
    serverKey || fallbackNonServerKey,
    parsed,
    serverCode || `HTTP_${status}`
  );
}

export async function apiFetch<T = unknown>(
  url: string,
  options: ApiFetchOptions = {}
): Promise<T> {
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: callerSignal, ...restOptions } = options;
  const headers = new Headers(restOptions.headers);
  headers.set('X-Requested-With', 'ReelyAI');
  if (restOptions.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }

  const controller = new AbortController();
  let timedOut = false;
  let onCallerAbort: (() => void) | null = null;

  if (callerSignal) {
    if (callerSignal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    onCallerAbort = () => controller.abort();
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timeoutHandle =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  let res: Response;
  try {
    res = await fetch(url, {
      ...restOptions,
      headers,
      credentials: 'include',
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new ApiError(0, 'errors.requestTimeout', {}, 'REQUEST_TIMEOUT');
      logDevApiError(url, timeoutErr);
      throw timeoutErr;
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    const netErr = new ApiError(0, 'errors.network', {}, 'NETWORK_ERROR');
    logDevApiError(url, netErr);
    throw netErr;
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  let isJson = false;
  if (text) {
    try {
      const candidate = JSON.parse(text) as unknown;
      if (candidate && typeof candidate === 'object') {
        parsed = candidate as Record<string, unknown>;
        isJson = true;
      }
    } catch {
      parsed = {};
      isJson = false;
    }
  }

  if (!res.ok) {
    const apiErr = mapHttpError(res.status, isJson, parsed);
    logDevApiError(url, apiErr);
    throw apiErr;
  }

  if (text && !isJson) {
    const invalidErr = new ApiError(
      502,
      'errors.serverUnavailable',
      {},
      'NON_JSON_RESPONSE'
    );
    logDevApiError(url, invalidErr);
    throw invalidErr;
  }

  return parsed as T;
}

export async function apiFetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const headers = new Headers();
  headers.set('X-Requested-With', 'ReelyAI');
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers,
      credentials: 'include',
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    const netErr = new ApiError(0, 'errors.network', {}, 'NETWORK_ERROR');
    logDevApiError(url, netErr);
    throw netErr;
  }

  if (!res.ok) {
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    let isJson = false;
    if (text) {
      try {
        const candidate = JSON.parse(text) as unknown;
        if (candidate && typeof candidate === 'object') {
          parsed = candidate as Record<string, unknown>;
          isJson = true;
        }
      } catch {
        parsed = {};
        isJson = false;
      }
    }
    const apiErr = mapHttpError(res.status, isJson, parsed, 'wizard.previewErrorFailed');
    logDevApiError(url, apiErr);
    throw apiErr;
  }

  return await res.blob();
}

export function reportClientError(params: {
  route?: string;
  message: string;
  stack?: string;
  meta?: Record<string, unknown>;
}) {
  const payload = {
    route: params.route || `${window.location.pathname}${window.location.search}`,
    message: params.message.slice(0, 2000),
    stack: params.stack ? params.stack.slice(0, 8000) : undefined,
    meta: params.meta ?? {},
  };
  void apiFetch('/api/client-errors', {
    method: 'POST',
    body: JSON.stringify(payload),
  }).catch((err) => {
    console.warn('[client-error-report] failed to report:', err);
  });
}

export async function saveScenesBulk(
  projectId: string,
  items: BulkSceneUpdateItem[]
): Promise<BulkSceneUpdateResponse> {
  return apiFetch<BulkSceneUpdateResponse>(`/api/projects/${projectId}/scenes`, {
    method: 'PATCH',
    body: JSON.stringify({ scenes: items }),
  });
}

export async function updateSceneCaptionPreset(
  projectId: string,
  sceneId: string,
  captionPreset: string | null
): Promise<{ ok: true; id: string; caption_preset: string | null; updated_at: string }> {
  return apiFetch(`/api/projects/${projectId}/scenes/${sceneId}/caption`, {
    method: 'PATCH',
    body: JSON.stringify({ caption_preset: captionPreset }),
  });
}

