import type { CreationDraft, DraftKind } from './types.ts';

export const DRAFT_KINDS = ['reel', 'video', 'avatar', 'ugc'] as const;
export const DRAFT_STATUSES = ['active', 'converted'] as const;

/** Maximum allowed UTF-8 byte size for draft payloads (256 KB). */
export const DRAFT_MAX_PAYLOAD_BYTES = 256 * 1024;

/** Maximum character length preserved for individual prompt/script boxes. */
export const MAX_DRAFT_PROMPT_CHARS = 10_000;

/** Default number of days untouched drafts are kept before auto-cleanup. */
export const DEFAULT_DRAFT_RETENTION_DAYS = 90;

const SECRET_OR_VOLATILE_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'secret',
  'apisecret',
  'api_secret',
  'apikey',
  'api_key',
  'authorization',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'signedurl',
  'signed_url',
  'uploadurl',
  'upload_url',
  'service_role_key',
  'servicerolekey',
]);

function isSignedUrlString(val: string): boolean {
  if (!val.startsWith('http://') && !val.startsWith('https://')) return false;
  return (
    /[?&](token|signature|x-amz-signature|x-goog-signature)=/i.test(val) ||
    val.includes('/storage/v1/object/sign/')
  );
}

/**
 * Strips secrets, auth tokens, and signed URLs before storing draft payloads
 * in localStorage or the creation_drafts table. Keeps durable upload_ids and storage refs.
 */
export function sanitizeDraftValue(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === undefined) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return Number.isNaN(value) ? null : value;
  }
  if (typeof value === 'string') {
    if (isSignedUrlString(value)) return undefined;
    return value.length > 120_000 ? value.slice(0, 120_000) : value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = sanitizeDraftValue(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normKey = k.toLowerCase();
      if (SECRET_OR_VOLATILE_KEYS.has(normKey)) continue;
      if (normKey.endsWith('_token') || normKey.endsWith('_secret') || normKey.endsWith('signed_url')) {
        continue;
      }
      // Drop pure volatile signed preview URLs while preserving upload IDs and asset metadata
      if ((k === 'url' || k === 'audio_url' || k === 'image_url') && typeof v === 'string' && isSignedUrlString(v)) {
        continue;
      }
      const cleaned = sanitizeDraftValue(v, depth + 1);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return undefined;
}

export function sanitizeDraftPayload(payload: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const cleaned = sanitizeDraftValue(payload, 0);
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return {};
  return cleaned as Record<string, unknown>;
}

export function getPayloadByteSize(payload: unknown): number {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(json).length;
  }
  return Buffer.byteLength(json, 'utf8');
}

export function getFallbackDraftTitle(kind: DraftKind): string {
  switch (kind) {
    case 'video':
      return 'Untitled video';
    case 'avatar':
      return 'Untitled avatar clip';
    case 'ugc':
      return 'Untitled UGC ad';
    case 'reel':
    default:
      return 'Untitled reel';
  }
}

export function deriveDraftTitle(
  kind: DraftKind,
  payload: Record<string, unknown> | null | undefined,
  explicitTitle?: string | null,
): string {
  const rec = payload ?? {};
  const candidateStrings = [
    typeof explicitTitle === 'string' ? explicitTitle : '',
    typeof rec.title === 'string' ? rec.title : '',
    typeof rec.topic === 'string' ? rec.topic : '',
    typeof rec.prompt === 'string' ? rec.prompt : '',
    typeof rec.scriptText === 'string' ? rec.scriptText : '',
    typeof rec.narrationTranscript === 'string' ? rec.narrationTranscript : '',
    typeof rec.productName === 'string' ? rec.productName : '',
    typeof rec.clipTitle === 'string' ? rec.clipTitle : '',
    typeof rec.buildPrompt === 'string' ? rec.buildPrompt : '',
    typeof rec.editedTitle === 'string' ? rec.editedTitle : '',
  ];

  const firstNonEmpty = candidateStrings
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .find((s) => s.length > 0);

  if (!firstNonEmpty) {
    return getFallbackDraftTitle(kind);
  }

  const words = firstNonEmpty.split(' ').filter(Boolean);
  const sliced = words.slice(0, 8).join(' ');
  const clipped = sliced.length > 64 ? `${sliced.slice(0, 61).trimEnd()}...` : sliced;
  return clipped || getFallbackDraftTitle(kind);
}

/**
 * Prevents creating empty drafts before the user has typed or selected anything meaningful.
 */
export function isDraftMeaningful(
  kind: DraftKind,
  payload: Record<string, unknown> | null | undefined,
  step = 1,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (step > 1) return true;

  const textKeys = [
    'topic',
    'title',
    'prompt',
    'scriptText',
    'narrationTranscript',
    'lipsyncPrompt',
    'clipTitle',
    'buildPrompt',
    'productName',
    'offerText',
    'priceText',
    'claim1',
    'claim2',
    'claim3',
  ];
  for (const key of textKeys) {
    const val = payload[key];
    if (typeof val === 'string' && val.trim().length > 0) return true;
  }

  if (Array.isArray(payload.reference_attachments) && payload.reference_attachments.length > 0) {
    return true;
  }
  if (typeof payload.customVoiceUploadId === 'string' && payload.customVoiceUploadId.trim().length > 0) {
    return true;
  }
  if (typeof payload.sourceUploadId === 'string' && payload.sourceUploadId.trim().length > 0) {
    return true;
  }
  if (typeof payload.uploadedPhotoId === 'string' && payload.uploadedPhotoId.trim().length > 0) {
    return true;
  }
  if (typeof payload.customAudioUploadId === 'string' && payload.customAudioUploadId.trim().length > 0) {
    return true;
  }
  if (payload.customNiche && typeof payload.customNiche === 'object') {
    return true;
  }
  if (payload.planSnapshot && typeof payload.planSnapshot === 'object') {
    return true;
  }
  if (kind === 'ugc' && typeof payload.adId === 'string' && payload.adId.trim().length > 0) {
    return true;
  }
  return false;
}

export interface ReconcilableDraftLike {
  id: string;
  kind: DraftKind;
  step: number;
  payload: Record<string, unknown>;
  title?: string;
  updated_at: string;
}

/**
 * Reconciles a locally stored draft/prompt snapshot against the server copy by newest updated_at.
 */
export function reconcileDraftCandidate<T extends ReconcilableDraftLike>(
  local: T | null | undefined,
  server: T | null | undefined,
): { chosen: T | null; source: 'local' | 'server' | 'none'; localIsNewer: boolean } {
  if (!local && !server) {
    return { chosen: null, source: 'none', localIsNewer: false };
  }
  if (local && !server) {
    return { chosen: local, source: 'local', localIsNewer: true };
  }
  if (!local && server) {
    return { chosen: server, source: 'server', localIsNewer: false };
  }

  const localTs = Date.parse(local!.updated_at);
  const serverTs = Date.parse(server!.updated_at);
  const validLocal = Number.isFinite(localTs);
  const validServer = Number.isFinite(serverTs);

  if (validLocal && (!validServer || localTs > serverTs)) {
    return { chosen: local!, source: 'local', localIsNewer: true };
  }
  return { chosen: server!, source: 'server', localIsNewer: false };
}

export function getTotalStepsForDraftKind(kind: DraftKind): number {
  switch (kind) {
    case 'reel':
      return 5;
    case 'ugc':
      return 9;
    case 'video':
    case 'avatar':
    default:
      return 1;
  }
}

export function normalizeDraftRecord(raw: Record<string, unknown>): CreationDraft {
  const rawKind = String(raw.kind ?? 'reel');
  const kind: DraftKind =
    rawKind === 'video' || rawKind === 'avatar' || rawKind === 'ugc' ? rawKind : 'reel';
  const rawStatus = String(raw.status ?? 'active');
  const status = rawStatus === 'converted' ? 'converted' : 'active';
  const rawPayload =
    raw.payload !== undefined
      ? raw.payload
      : typeof raw.payload_json === 'string'
        ? (() => {
            try {
              return JSON.parse(raw.payload_json) as unknown;
            } catch {
              return {};
            }
          })()
        : raw.payload_json;
  const payload = sanitizeDraftPayload(
    rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : {},
  );
  const step = Math.max(1, Math.min(10, Math.round(Number(raw.step) || 1)));
  const title = deriveDraftTitle(
    kind,
    payload,
    typeof raw.title === 'string' ? raw.title : undefined,
  );
  const now = new Date().toISOString();
  return {
    id: String(raw.id),
    user_id: String(raw.user_id),
    kind,
    step,
    payload,
    title,
    thumbnail_url:
      typeof raw.thumbnail_url === 'string' && raw.thumbnail_url.trim()
        ? raw.thumbnail_url.trim()
        : null,
    status,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : now,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : now,
  };
}
