export type ReferenceFileCategory = 'pdf' | 'image' | 'audio' | 'video' | 'zip';

export const REFERENCE_UPLOAD_CONFIG = {
  maxFilesPerPrompt: 5,
  maxTotalBytes: 100 * 1024 * 1024, // 100 MB across all attachments
  maxVisualReferences: 2,
  videoMaxDurationSeconds: 60,
  audioMaxDurationSeconds: 180,
  inlineGeminiMaxBytes: 15 * 1024 * 1024, // Use Gemini Files API above 15 MB
  limitsByCategory: {
    pdf: {
      maxBytes: 25 * 1024 * 1024, // 25 MB
      mimes: ['application/pdf'] as readonly string[],
      extensions: ['.pdf'] as readonly string[],
    },
    image: {
      maxBytes: 10 * 1024 * 1024, // 10 MB each
      mimes: ['image/png', 'image/jpeg', 'image/webp'] as readonly string[],
      extensions: ['.png', '.jpg', '.jpeg', '.webp'] as readonly string[],
    },
    audio: {
      maxBytes: 20 * 1024 * 1024, // 20 MB
      mimes: [
        'audio/mpeg',
        'audio/mp3',
        'audio/wav',
        'audio/x-wav',
        'audio/mp4',
        'audio/m4a',
        'audio/x-m4a',
      ] as readonly string[],
      extensions: ['.mp3', '.wav', '.m4a'] as readonly string[],
    },
    video: {
      maxBytes: 50 * 1024 * 1024, // 50 MB
      mimes: ['video/mp4', 'video/quicktime', 'video/webm'] as readonly string[],
      extensions: ['.mp4', '.mov', '.webm'] as readonly string[],
    },
    zip: {
      maxBytes: 50 * 1024 * 1024, // 50 MB
      mimes: [
        'application/zip',
        'application/x-zip-compressed',
        'multipart/x-zip',
      ] as readonly string[],
      extensions: ['.zip'] as readonly string[],
    },
  },
  zip: {
    maxEntries: 50,
    maxUncompressedBytes: 100 * 1024 * 1024, // 100 MB uncompressed total
    maxCompressionRatio: 50, // Reject > 50:1 uncompressed/compressed ratio
    ratioMinUncompressedBytes: 512 * 1024, // Only enforce ratio check above 512 KB uncompressed
  },
} as const;

export const REFERENCE_ACCEPT_ATTRIBUTE = [
  '.pdf',
  'application/pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  'image/png',
  'image/jpeg',
  'image/webp',
  '.mp3',
  '.wav',
  '.m4a',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  '.mp4',
  '.mov',
  '.webm',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  '.zip',
  'application/zip',
].join(',');

export function getReferenceCategoryForMime(mime: string): ReferenceFileCategory | null {
  const clean = mime.split(';')[0].trim().toLowerCase();
  const entries = Object.entries(REFERENCE_UPLOAD_CONFIG.limitsByCategory) as Array<
    [ReferenceFileCategory, { mimes: readonly string[] }]
  >;
  for (const [category, cfg] of entries) {
    if (cfg.mimes.includes(clean)) return category;
  }
  return null;
}

export function getReferenceCategoryForFilename(filename: string): ReferenceFileCategory | null {
  const lower = filename.trim().toLowerCase();
  const entries = Object.entries(REFERENCE_UPLOAD_CONFIG.limitsByCategory) as Array<
    [ReferenceFileCategory, { extensions: readonly string[] }]
  >;
  for (const [category, cfg] of entries) {
    if (cfg.extensions.some((ext) => lower.endsWith(ext))) return category;
  }
  return null;
}

export function inferReferenceMime(filename: string, browserMime?: string): string {
  const cleanBrowser = (browserMime || '').split(';')[0].trim().toLowerCase();
  if (cleanBrowser && getReferenceCategoryForMime(cleanBrowser)) {
    if (cleanBrowser === 'audio/mp3') return 'audio/mpeg';
    if (cleanBrowser === 'audio/x-wav') return 'audio/wav';
    if (cleanBrowser === 'audio/m4a' || cleanBrowser === 'audio/x-m4a') return 'audio/mp4';
    if (cleanBrowser === 'application/x-zip-compressed' || cleanBrowser === 'multipart/x-zip') {
      return 'application/zip';
    }
    return cleanBrowser;
  }

  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.zip')) return 'application/zip';
  return '';
}

export function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export const CUSTOM_NARRATION_CONFIG = {
  maxBytes: 200 * 1024 * 1024, // 200 MB
  maxDurationSeconds: 60 * 60, // 60 minutes
  chunkDurationSeconds: 240, // 4-minute chunks for Gemini transcription
  mimes: [
    'audio/mpeg',
    'audio/mp3',
    'audio/wav',
    'audio/x-wav',
    'audio/mp4',
    'audio/m4a',
    'audio/x-m4a',
    'audio/ogg',
    'application/ogg',
  ] as readonly string[],
  extensions: ['.mp3', '.wav', '.m4a', '.ogg'] as readonly string[],
  acceptAttribute: '.mp3,.wav,.m4a,.ogg,audio/mpeg,audio/wav,audio/mp4,audio/ogg',
} as const;

export function inferCustomNarrationMime(filename: string, browserMime?: string): string {
  const cleanBrowser = (browserMime || '').split(';')[0].trim().toLowerCase();
  if (cleanBrowser && CUSTOM_NARRATION_CONFIG.mimes.includes(cleanBrowser)) {
    if (cleanBrowser === 'audio/mp3') return 'audio/mpeg';
    if (cleanBrowser === 'audio/x-wav') return 'audio/wav';
    if (cleanBrowser === 'audio/m4a' || cleanBrowser === 'audio/x-m4a') return 'audio/mp4';
    if (cleanBrowser === 'application/ogg') return 'audio/ogg';
    return cleanBrowser;
  }

  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  return '';
}

