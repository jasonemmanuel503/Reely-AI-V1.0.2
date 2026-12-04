import React, { useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, RotateCcw, Upload, X } from 'lucide-react';
import { ApiError, apiFetch, reportClientError } from '../lib/api';
import { t } from '../lib/i18n';
import type { MusicTrack, NarrationIngestItem, UploadItem } from '../shared/types';

const MAX_BYTES = 20 * 1024 * 1024; // 20 MB

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
]);

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export type SignedUploadKind = 'audio' | 'voice' | 'image' | 'reference';

export interface SignedUploadParams {
  file: File;
  kind: SignedUploadKind;
  mime: string;
  rightsConfirmed: boolean;
  trainingConsent?: boolean;
  completeBody?: Record<string, unknown>;
  onProgress?: (pct: number) => void;
  onStageChange?: (stage: 'uploading' | 'processing') => void;
  onXhrCreated?: (xhr: XMLHttpRequest | null) => void;
}

export interface SignedUploadResult {
  upload: UploadItem;
  musicTrack?: MusicTrack | null;
  ingest?: NarrationIngestItem | null;
}

export function formatUploadApiError(err: ApiError): string {
  const detail = typeof err.data?.errorDetail === 'string' ? err.data.errorDetail : '';
  return detail ? t(err.errorKey, { detail }) : t(err.errorKey);
}

/**
 * Shared direct-to-Supabase Storage signed upload helper:
 * 1) POST /api/uploads/init (requires rights_confirmed: true)
 * 2) Direct PUT to Storage signedUrl with progress & abort support
 * 3) POST /api/uploads/:id/complete (server magic-byte validation + duration + optional Gemini analysis)
 */
export async function uploadSignedFile(params: SignedUploadParams): Promise<SignedUploadResult> {
  const { file, kind, mime, rightsConfirmed, trainingConsent = false, completeBody, onProgress, onStageChange, onXhrCreated } = params;

  if (!rightsConfirmed) {
    throw new ApiError(400, 'uploads.rightsRequired');
  }

  onStageChange?.('uploading');
  onProgress?.(2);

  const initRes = await apiFetch<{
    uploadId: string;
    signedUrl: string;
    token: string;
    storagePath: string;
  }>('/api/uploads/init', {
    method: 'POST',
    body: JSON.stringify({
      kind,
      filename: file.name,
      mime,
      size: file.size,
      rights_confirmed: true,
      training_consent: Boolean(trainingConsent),
    }),
  });

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    onXhrCreated?.(xhr);

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.max(5, Math.min(92, Math.round((ev.loaded / ev.total) * 90)));
        onProgress?.(pct);
      }
    };

    xhr.onload = () => {
      onXhrCreated?.(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`STORAGE_PUT_${xhr.status}`));
      }
    };

    xhr.onerror = () => {
      onXhrCreated?.(null);
      reject(new Error('NETWORK_ERROR'));
    };

    xhr.onabort = () => {
      onXhrCreated?.(null);
      reject(new Error('UPLOAD_CANCELLED'));
    };

    xhr.open('PUT', initRes.signedUrl, true);
    xhr.setRequestHeader('Content-Type', mime);
    xhr.send(file);
  });

  onStageChange?.('processing');
  onProgress?.(95);

  const completeRes = await apiFetch<SignedUploadResult>(
    `/api/uploads/${encodeURIComponent(initRes.uploadId)}/complete`,
    {
      method: 'POST',
      body: completeBody ? JSON.stringify(completeBody) : undefined,
      timeoutMs: 90_000,
    },
  );

  onProgress?.(100);
  return completeRes;
}

interface MediaUploaderProps {
  kind: 'audio' | 'voice' | 'image';
  rightsConfirmed: boolean;
  trainingConsent?: boolean;
  label?: string;
  compact?: boolean;
  onUploaded: (result: { upload: UploadItem; musicTrack?: MusicTrack | null }) => void;
}

type UploadState = 'idle' | 'uploading' | 'processing' | 'ready' | 'failed';

export function MediaUploader({
  kind,
  rightsConfirmed,
  trainingConsent = false,
  label,
  compact = false,
  onUploaded,
}: MediaUploaderProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const lastFileRef = useRef<File | null>(null);

  const [state, setState] = useState<UploadState>('idle');
  const [progress, setProgress] = useState(0);
  const [errorText, setErrorText] = useState('');
  const [uploadedName, setUploadedName] = useState('');

  const accept = kind === 'image' ? 'image/png,image/jpeg,image/webp' : 'audio/mpeg,audio/wav,audio/mp4,.mp3,.wav,.m4a';

  function inferMime(file: File): string {
    if (file.type) return file.type.toLowerCase();
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.mp3')) return 'audio/mpeg';
    if (lower.endsWith('.wav')) return 'audio/wav';
    if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    return '';
  }

  async function startUpload(file: File) {
    setErrorText('');
    setUploadedName('');
    lastFileRef.current = file;

    if (!rightsConfirmed) {
      setState('failed');
      setErrorText(t('uploads.rightsRequired'));
      return;
    }

    if (file.size > MAX_BYTES) {
      setState('failed');
      setErrorText(t('uploads.errorTooLarge'));
      return;
    }

    const mime = inferMime(file);
    const allowed = kind === 'image' ? ALLOWED_IMAGE_MIMES : ALLOWED_AUDIO_MIMES;
    if (!allowed.has(mime)) {
      setState('failed');
      setErrorText(t('uploads.errorInvalidType'));
      return;
    }

    try {
      const completeRes = await uploadSignedFile({
        file,
        kind,
        mime,
        rightsConfirmed: true,
        trainingConsent,
        onStageChange: (stage) => setState(stage),
        onProgress: (pct) => setProgress(pct),
        onXhrCreated: (xhr) => {
          xhrRef.current = xhr;
        },
      });

      setState('ready');
      setUploadedName(completeRes.upload.filename);
      onUploaded(completeRes);
    } catch (err) {
      if (err instanceof Error && err.message === 'UPLOAD_CANCELLED') {
        setState('idle');
        setProgress(0);
        setErrorText(t('uploads.errorCancelled'));
        return;
      }

      setState('failed');
      setProgress(0);

      if (err instanceof ApiError) {
        setErrorText(formatUploadApiError(err));
      } else if (err instanceof Error && err.message === 'NETWORK_ERROR') {
        setErrorText(t('uploads.errorNetwork'));
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorText(t('uploads.failed'));
        reportClientError({
          message: `Upload failed (${kind}): ${msg}`,
          meta: { kind, filename: file.name, size: file.size, mime },
        });
      }
    } finally {
      if (inputRef.current) {
        inputRef.current.value = '';
      }
    }
  }

  function handleCancel() {
    if (xhrRef.current) {
      xhrRef.current.abort();
    }
  }

  function handleRetry() {
    if (lastFileRef.current) {
      void startUpload(lastFileRef.current);
    } else {
      inputRef.current?.click();
    }
  }

  const isBusy = state === 'uploading' || state === 'processing';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label
          className={`inline-flex items-center gap-2 rounded-xl border border-[#E7E2DA] dark:border-[#2D2724] bg-white dark:bg-[#171412] font-semibold text-[#111111] dark:text-[#FAF8F6] transition-colors ${
            compact ? 'px-3 py-1.5 text-xs' : 'px-4 py-2 text-sm'
          } ${isBusy ? 'opacity-60 pointer-events-none' : 'cursor-pointer hover:bg-[#FAF7F2] dark:hover:bg-[#1F1B18]'}`}
        >
          {isBusy ? <Loader2 className="h-4 w-4 animate-spin text-[#FF6A1A]" /> : <Upload className="h-4 w-4 text-[#FF6A1A]" />}
          <span>{label || t('uploads.selectFile')}</span>
          <input
            ref={inputRef}
            type="file"
            accept={accept}
            className="hidden"
            disabled={isBusy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void startUpload(f);
            }}
          />
        </label>

        {state === 'uploading' && (
          <button
            type="button"
            onClick={handleCancel}
            className="inline-flex items-center gap-1 rounded-xl border border-[#E7E2DA] dark:border-[#2D2724] bg-white dark:bg-[#171412] px-3 py-1.5 text-xs font-medium text-[#57534E] dark:text-[#D6CFC9] hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-700 dark:hover:text-[#F87171]"
          >
            <X className="h-3.5 w-3.5" />
            {t('uploads.cancelUpload')}
          </button>
        )}

        {state === 'failed' && lastFileRef.current && (
          <button
            type="button"
            onClick={handleRetry}
            className="inline-flex items-center gap-1 rounded-xl bg-[#111111] dark:bg-[#2A2421] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#292524] dark:hover:bg-[#362F2B]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {t('uploads.retryUpload')}
          </button>
        )}
      </div>

      {isBusy && (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs text-[#57534E] dark:text-[#B0A8A2]">
            <span>
              {state === 'uploading'
                ? t('uploads.uploading', { pct: progress })
                : t('uploads.processing')}
            </span>
            <span className="font-mono font-semibold">{progress}%</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-[#ECE7DF] dark:bg-[#2D2724]">
            <div
              className="h-full rounded-full bg-[#FF6A1A] transition-all duration-150"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      {state === 'ready' && uploadedName && (
        <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-[#4ADE80]">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t('uploads.ready')}: {uploadedName}
          </span>
        </div>
      )}

      {errorText && (
        <div
          role="alert"
          className="flex items-start gap-1.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-[#F87171]"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{errorText}</span>
        </div>
      )}
    </div>
  );
}
