import 'dotenv/config';
import { openAsBlob } from 'node:fs';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const BUCKETS = {
  VOICE_PREVIEWS: 'voice-previews',
  MUSIC_LIBRARY: 'music-library',
  USER_UPLOADS: 'user-uploads',
  GENERATED_MEDIA: 'generated-media',
} as const;

export type BucketName = (typeof BUCKETS)[keyof typeof BUCKETS];

const PLACEHOLDER_VALUES = new Set([
  '',
  'MY_SUPABASE_URL',
  'MY_SUPABASE_SERVICE_ROLE_KEY',
  'https://your-project-ref.supabase.co',
  'your-service-role-key',
]);

function cleanEnvValue(raw: string): string {
  let val = raw.trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function readRequiredEnv(name: string): string {
  let val = cleanEnvValue(process.env[name] || '');
  if (val.startsWith(`${name}=`)) {
    val = cleanEnvValue(val.slice(name.length + 1));
  }
  if (val.startsWith('=')) {
    val = cleanEnvValue(val.replace(/^=+/, ''));
  }
  if (!val || PLACEHOLDER_VALUES.has(val)) {
    return '';
  }
  return val;
}

function isValidHttpUrl(val: string): boolean {
  try {
    const parsed = new URL(val);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function getMissingSupabaseEnv(): string[] {
  const missing: string[] = [];
  const url = readRequiredEnv('SUPABASE_URL');
  if (!url || !isValidHttpUrl(url)) missing.push('SUPABASE_URL');
  if (!readRequiredEnv('SUPABASE_SERVICE_ROLE_KEY')) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  return missing;
}

export function isSupabaseConfigured(): boolean {
  return getMissingSupabaseEnv().length === 0;
}

export class SupabaseNotConfiguredError extends Error {
  missing: string[];
  constructor(missing: string[]) {
    super(`Mandatory Supabase configuration missing: ${missing.join(', ')}`);
    this.name = 'SupabaseNotConfiguredError';
    this.missing = missing;
  }
}

export function logSupabaseMissingBanner(missing: string[]): void {
  console.error(
    [
      '',
      '========================================================================',
      '[FATAL] Reely AI mandatory Supabase configuration is missing.',
      `Missing environment variable(s): ${missing.join(', ')}`,
      '',
      'Supabase Postgres & Storage are required for:',
      '  - flow_sessions, wizard_drafts, uploads, music_tracks, client_errors',
      '  - voice-previews, music-library, user-uploads, generated-media buckets',
      '',
      'Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in your server secrets',
      '(never prefix them with VITE_), run supabase/migrations/001_phase1_schema.sql',
      'and supabase/migrations/002_phase3_reference_uploads.sql in the SQL Editor,',
      'and restart the server. SQLite fallback is intentionally disabled.',
      '========================================================================',
      '',
    ].join('\n'),
  );
}

export function assertSupabaseConfigured(opts?: { exitOnMissing?: boolean }): {
  url: string;
  serviceRoleKey: string;
} {
  const missing = getMissingSupabaseEnv();
  if (missing.length > 0) {
    logSupabaseMissingBanner(missing);
    const shouldExit = opts?.exitOnMissing ?? process.env.NODE_ENV === 'production';
    if (shouldExit) {
      process.exit(1);
    }
    throw new SupabaseNotConfiguredError(missing);
  }

  return {
    url: readRequiredEnv('SUPABASE_URL'),
    serviceRoleKey: readRequiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
  };
}

let cachedClient: SupabaseClient | null = null;

function createBoundedSupabaseFetch(): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const isStorageTransfer = urlStr.includes('/storage/v1/object/');
    const timeoutMs = isStorageTransfer ? 60_000 : 25_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal
      ? typeof AbortSignal.any === 'function'
        ? AbortSignal.any([init.signal, timeoutSignal])
        : init.signal
      : timeoutSignal;
    return fetch(input, { ...init, signal });
  };
}

export function getSupabase(): SupabaseClient {
  if (!cachedClient) {
    const { url, serviceRoleKey } = assertSupabaseConfigured({ exitOnMissing: false });
    cachedClient = createClient(url, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        fetch: createBoundedSupabaseFetch(),
      },
    });
  }
  return cachedClient;
}

// Lazy proxy so dev server can bind port 3000 and serve an explicit 503 setup screen
// when SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY have not been configured yet.
export const supabase: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop, receiver) {
    const client = getSupabase() as unknown as Record<PropertyKey, unknown>;
    const value = Reflect.get(client, prop, receiver);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});

const STORAGE_REF_PREFIX = 'storage://';

export function toStorageRef(bucket: BucketName | string, storagePath: string): string {
  const cleanPath = storagePath.replace(/^\/+/, '');
  return `${STORAGE_REF_PREFIX}${bucket}/${cleanPath}`;
}

export function parseStorageRef(ref: string | null | undefined): { bucket: string; path: string } | null {
  if (!ref || !ref.startsWith(STORAGE_REF_PREFIX)) return null;
  const rest = ref.slice(STORAGE_REF_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return null;
  const bucket = rest.slice(0, slashIdx);
  const storagePath = rest.slice(slashIdx + 1);
  if (!bucket || !storagePath) return null;
  return { bucket, path: storagePath };
}

export async function resolveSignedUrl(
  urlOrRef: string | null | undefined,
  expiresInSeconds = 3600,
): Promise<string> {
  if (!urlOrRef) return '';
  const parsed = parseStorageRef(urlOrRef);
  if (!parsed) {
    return urlOrRef;
  }
  const { data, error } = await supabase.storage
    .from(parsed.bucket)
    .createSignedUrl(parsed.path, expiresInSeconds);
  if (error || !data?.signedUrl) {
    throw new Error(`Failed to sign storage object ${urlOrRef}: ${error?.message || 'unknown error'}`);
  }
  return data.signedUrl;
}

let userUploadsBucketChecked = false;

async function ensureUserUploadsBucketLimit(): Promise<void> {
  if (userUploadsBucketChecked) return;
  userUploadsBucketChecked = true;
  try {
    await supabase.storage.updateBucket(BUCKETS.USER_UPLOADS, {
      public: false,
      fileSizeLimit: 209_715_200,
    });
  } catch {
    // Non-fatal: bucket might already allow 200 MB or require storage policy check
  }
}

export async function createSignedUploadUrl(
  bucket: BucketName,
  storagePath: string,
): Promise<{ signedUrl: string; token: string; path: string }> {
  if (bucket === BUCKETS.USER_UPLOADS) {
    await ensureUserUploadsBucketLimit();
  }
  const cleanPath = storagePath.replace(/^\/+/, '');
  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUploadUrl(cleanPath, { upsert: true });
  if (error || !data) {
    throw new Error(`Failed to create signed upload URL for ${bucket}/${cleanPath}: ${error?.message || 'unknown error'}`);
  }
  return {
    signedUrl: data.signedUrl,
    token: data.token,
    path: data.path,
  };
}

export async function uploadBufferToStorage(params: {
  bucket: BucketName;
  storagePath: string;
  buffer: Buffer;
  contentType: string;
  upsert?: boolean;
}): Promise<string> {
  const cleanPath = params.storagePath.replace(/^\/+/, '');
  const { error } = await supabase.storage
    .from(params.bucket)
    .upload(cleanPath, params.buffer, {
      contentType: params.contentType,
      upsert: params.upsert ?? true,
    });
  if (error) {
    throw new Error(`Storage upload failed (${params.bucket}/${cleanPath}): ${error.message}`);
  }
  return toStorageRef(params.bucket, cleanPath);
}

let generatedMediaBucketChecked = false;

async function ensureGeneratedMediaBucketLimit(): Promise<void> {
  if (generatedMediaBucketChecked) return;
  generatedMediaBucketChecked = true;
  try {
    await supabase.storage.updateBucket(BUCKETS.GENERATED_MEDIA, {
      public: false,
      fileSizeLimit: 524_288_000,
    });
  } catch {
    // Non-fatal: bucket limit may already be large or managed externally
  }
}

export async function uploadFileFromPathToStorage(params: {
  bucket: BucketName;
  storagePath: string;
  filePath: string;
  contentType: string;
  upsert?: boolean;
}): Promise<string> {
  if (params.bucket === BUCKETS.GENERATED_MEDIA) {
    await ensureGeneratedMediaBucketLimit();
  }
  const cleanPath = params.storagePath.replace(/^\/+/, '');
  const blob = await openAsBlob(params.filePath, { type: params.contentType });
  const { error } = await supabase.storage
    .from(params.bucket)
    .upload(cleanPath, blob, {
      contentType: params.contentType,
      upsert: params.upsert ?? true,
    });
  if (error) {
    throw new Error(`Storage file upload failed (${params.bucket}/${cleanPath}): ${error.message}`);
  }
  return toStorageRef(params.bucket, cleanPath);
}

export async function downloadBufferFromStorage(
  bucket: BucketName | string,
  storagePath: string,
): Promise<Buffer | null> {
  const cleanPath = storagePath.replace(/^\/+/, '');
  const { data, error } = await supabase.storage.from(bucket).download(cleanPath);
  if (error || !data) {
    return null;
  }
  const ab = await data.arrayBuffer();
  return Buffer.from(ab);
}

export async function deleteStorageObjects(refs: Array<string | null | undefined>): Promise<void> {
  const byBucket = new Map<string, string[]>();
  for (const ref of refs) {
    const parsed = parseStorageRef(ref);
    if (!parsed) continue;
    const list = byBucket.get(parsed.bucket) || [];
    list.push(parsed.path);
    byBucket.set(parsed.bucket, list);
  }
  for (const [bucket, paths] of byBucket.entries()) {
    if (paths.length === 0) continue;
    const { error } = await supabase.storage.from(bucket).remove(paths);
    if (error) {
      console.error(`[supabase] failed removing ${paths.length} objects from ${bucket}:`, error.message);
    }
  }
}

const REQUIRED_BUCKET_CONFIGS: Array<{ name: BucketName; fileSizeLimit: number }> = [
  { name: BUCKETS.VOICE_PREVIEWS, fileSizeLimit: 10_485_760 },
  { name: BUCKETS.MUSIC_LIBRARY, fileSizeLimit: 26_214_400 },
  { name: BUCKETS.USER_UPLOADS, fileSizeLimit: 209_715_200 },
  { name: BUCKETS.GENERATED_MEDIA, fileSizeLimit: 524_288_000 },
];

export const REQUIRED_SUPABASE_TABLES = [
  'music_tracks',
  'flow_sessions',
  'wizard_drafts',
  'uploads',
] as const;

export async function ensureRequiredStorageBuckets(): Promise<{
  created: string[];
  existing: string[];
  errors: string[];
}> {
  const result = { created: [] as string[], existing: [] as string[], errors: [] as string[] };
  if (!isSupabaseConfigured()) {
    return result;
  }

  try {
    const client = getSupabase();
    const { data: existingBuckets, error: listErr } = await client.storage.listBuckets();
    if (listErr) {
      console.warn('[supabase:startup] could not list storage buckets:', listErr.message);
      result.errors.push(listErr.message);
      return result;
    }

    const existingNames = new Set((existingBuckets || []).map((b) => b.name || b.id));
    for (const cfg of REQUIRED_BUCKET_CONFIGS) {
      if (existingNames.has(cfg.name)) {
        if (cfg.name === BUCKETS.USER_UPLOADS) {
          await client.storage
            .updateBucket(cfg.name, { public: false, fileSizeLimit: cfg.fileSizeLimit })
            .catch(() => undefined);
        }
        result.existing.push(cfg.name);
        continue;
      }
      const { error: createErr } = await client.storage.createBucket(cfg.name, {
        public: false,
        fileSizeLimit: cfg.fileSizeLimit,
      });
      if (createErr) {
        const msg = createErr.message || 'unknown error';
        if (msg.toLowerCase().includes('already exists') || msg.toLowerCase().includes('duplicate')) {
          result.existing.push(cfg.name);
        } else {
          console.warn(`[supabase:startup] failed creating bucket ${cfg.name}:`, msg);
          result.errors.push(`${cfg.name}: ${msg}`);
        }
      } else {
        console.log(`[supabase:startup] created private storage bucket: ${cfg.name}`);
        result.created.push(cfg.name);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[supabase:startup] bucket verification error:', msg);
    result.errors.push(msg);
  }
  return result;
}

export async function checkSupabaseDeepHealth(): Promise<{
  envOk: boolean;
  missingEnv: string[];
  tables: Record<string, { ok: boolean; error?: string }>;
  missingTables: string[];
  buckets: Record<string, { ok: boolean; error?: string }>;
  missingBuckets: string[];
}> {
  const missingEnv = getMissingSupabaseEnv();
  const tables: Record<string, { ok: boolean; error?: string }> = {};
  const buckets: Record<string, { ok: boolean; error?: string }> = {};
  const missingTables: string[] = [];
  const missingBuckets: string[] = [];

  if (missingEnv.length > 0) {
    for (const tbl of REQUIRED_SUPABASE_TABLES) {
      tables[tbl] = { ok: false, error: 'Supabase env vars not configured' };
      missingTables.push(tbl);
    }
    for (const cfg of REQUIRED_BUCKET_CONFIGS) {
      buckets[cfg.name] = { ok: false, error: 'Supabase env vars not configured' };
      missingBuckets.push(cfg.name);
    }
    return { envOk: false, missingEnv, tables, missingTables, buckets, missingBuckets };
  }

  let client: SupabaseClient;
  try {
    client = getSupabase();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid Supabase configuration';
    for (const tbl of REQUIRED_SUPABASE_TABLES) {
      tables[tbl] = { ok: false, error: msg };
      missingTables.push(tbl);
    }
    for (const cfg of REQUIRED_BUCKET_CONFIGS) {
      buckets[cfg.name] = { ok: false, error: msg };
      missingBuckets.push(cfg.name);
    }
    return {
      envOk: false,
      missingEnv: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
      tables,
      missingTables,
      buckets,
      missingBuckets,
    };
  }

  await Promise.all(
    REQUIRED_SUPABASE_TABLES.map(async (tbl) => {
      try {
        const { error } = await client.from(tbl).select('*', { head: true, count: 'exact' });
        if (error) {
          tables[tbl] = { ok: false, error: error.message };
          missingTables.push(tbl);
        } else {
          tables[tbl] = { ok: true };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        tables[tbl] = { ok: false, error: msg };
        missingTables.push(tbl);
      }
    }),
  );

  try {
    const { data: bucketList, error: bucketErr } = await client.storage.listBuckets();
    if (bucketErr) {
      for (const cfg of REQUIRED_BUCKET_CONFIGS) {
        buckets[cfg.name] = { ok: false, error: bucketErr.message };
        missingBuckets.push(cfg.name);
      }
    } else {
      const present = new Set((bucketList || []).map((b) => b.name || b.id));
      for (const cfg of REQUIRED_BUCKET_CONFIGS) {
        if (present.has(cfg.name)) {
          buckets[cfg.name] = { ok: true };
        } else {
          buckets[cfg.name] = { ok: false, error: 'Bucket does not exist' };
          missingBuckets.push(cfg.name);
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    for (const cfg of REQUIRED_BUCKET_CONFIGS) {
      buckets[cfg.name] = { ok: false, error: msg };
      missingBuckets.push(cfg.name);
    }
  }

  return {
    envOk: true,
    missingEnv: [],
    tables,
    missingTables,
    buckets,
    missingBuckets,
  };
}

