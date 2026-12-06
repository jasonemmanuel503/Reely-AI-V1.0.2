import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  ArrowUp,
  Check,
  CheckCircle2,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Mic,
  Music,
  Plus,
  RectangleHorizontal,
  RectangleVertical,
  RotateCcw,
  Shuffle,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { ApiError, apiFetch } from '../lib/api.ts';
import { placeCaretAtEnd } from '../lib/draftPersistence.ts';
import { t } from '../lib/i18n.ts';
import { REFERENCE_ACCEPT_ATTRIBUTE, REFERENCE_UPLOAD_CONFIG } from '../shared/referenceConfig.ts';
import type {
  AspectRatio,
  PromptAttachment,
  ReferenceImageMode,
} from '../shared/types.ts';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onaudiostart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface IdeaSuggestion {
  title: string;
  idea: string;
}

const SPEECH_LANG_MAP: Record<string, string> = {
  en: 'en-US',
  fr: 'fr-FR',
  es: 'es-ES',
  it: 'it-IT',
  de: 'de-DE',
  pt: 'pt-PT',
};

const MAX_RECORDING_SECONDS = 60;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function getPreferredAudioMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg',
  ];
  return candidates.find((c) => MediaRecorder.isTypeSupported(c)) ?? '';
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Failed to encode audio'));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read audio'));
    reader.readAsDataURL(blob);
  });
}

function insertAtCaretPosition(
  source: string,
  insertion: string,
  start: number,
  end: number,
): { nextValue: string; nextCaret: number } {
  const cleanInsert = insertion.trim();
  if (!cleanInsert) return { nextValue: source, nextCaret: end };

  const clampedStart = Math.max(0, Math.min(source.length, start));
  const clampedEnd = Math.max(clampedStart, Math.min(source.length, end));
  const before = source.slice(0, clampedStart);
  const after = source.slice(clampedEnd);

  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailingSpace = after.length > 0 && !/^\s/.test(after);
  const prefix = needsLeadingSpace ? ' ' : '';
  const suffix = needsTrailingSpace ? ' ' : '';

  const nextValue = `${before}${prefix}${cleanInsert}${suffix}${after}`;
  const nextCaret = before.length + prefix.length + cleanInsert.length;
  return { nextValue, nextCaret };
}

function AttachmentIcon({ kind }: { kind: PromptAttachment['kind'] }) {
  if (kind === 'image') return <ImageIcon className="w-3.5 h-3.5 text-[#E5540A] shrink-0" />;
  if (kind === 'video') return <Film className="w-3.5 h-3.5 text-[#E5540A] shrink-0" />;
  if (kind === 'audio') return <Music className="w-3.5 h-3.5 text-[#E5540A] shrink-0" />;
  if (kind === 'zip') return <Archive className="w-3.5 h-3.5 text-[#E5540A] shrink-0" />;
  return <FileText className="w-3.5 h-3.5 text-[#6B6560] dark:text-[#B0A8A2] shrink-0" />;
}

export interface PromptComposerProps {
  value: string;
  onChange: (nextValue: string) => void;
  language: string;
  aspectRatio: AspectRatio;
  onAspectRatioChange: (next: AspectRatio) => void;
  interestedNiches?: string[];
  attachments: PromptAttachment[];
  rightsConfirmed: boolean;
  onRightsConfirmedChange: (checked: boolean) => void;
  trainingConsent?: boolean;
  onTrainingConsentChange?: (checked: boolean) => void;
  attachErrorText?: string | null;
  onAttach: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment: (id: string) => void;
  onImageModeChange: (id: string, mode: ReferenceImageMode) => void;
  onSubmit: () => void;
  submitting?: boolean;
  externalErrorKey?: string | null;
  saveStatusLabel?: string | null;
  onClearPrompt?: () => void;
}

export const PromptComposer: React.FC<PromptComposerProps> = ({
  value,
  onChange,
  language,
  aspectRatio,
  onAspectRatioChange,
  interestedNiches = [],
  attachments,
  rightsConfirmed,
  onRightsConfirmedChange,
  trainingConsent = false,
  onTrainingConsentChange,
  attachErrorText = null,
  onAttach,
  onRemoveAttachment,
  onRetryAttachment,
  onImageModeChange,
  onSubmit,
  submitting = false,
  externalErrorKey = null,
  saveStatusLabel = null,
  onClearPrompt,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const aspectWrapperRef = useRef<HTMLDivElement | null>(null);

  const [focused, setFocused] = useState(false);
  const [aspectMenuOpen, setAspectMenuOpen] = useState(false);
  const [rightsNudge, setRightsNudge] = useState(false);

  // Selection / caret tracking for committing speech at caret
  const caretRef = useRef<{ start: number; end: number }>({
    start: value.length,
    end: value.length,
  });
  const latestValueRef = useRef(value);
  latestValueRef.current = value;

  // Voice dictation state (primary SpeechRecognition + fallback MediaRecorder)
  const [voiceStatus, setVoiceStatus] = useState<'idle' | 'listening' | 'recording' | 'transcribing'>('idle');
  const [interimText, setInterimText] = useState('');
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [voiceErrorMsg, setVoiceErrorMsg] = useState<string | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const speechHadResultRef = useRef(false);
  const speechManualStopRef = useRef(false);
  const speechActivityTimerRef = useRef<number | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaChunksRef = useRef<BlobPart[]>([]);
  const mediaTimerRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const levelRafRef = useRef<number | null>(null);

  // Magic ideas drawer state
  const [magicOpen, setMagicOpen] = useState(false);
  const [magicLoading, setMagicLoading] = useState(false);
  const [magicErrorKey, setMagicErrorKey] = useState<string | null>(null);
  const [ideas, setIdeas] = useState<IdeaSuggestion[]>([]);
  const shownIdeasHistoryRef = useRef<string[]>([]);

  // Place caret at end when returning to an already-populated prompt
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !el.value) return;
    placeCaretAtEnd(el);
    caretRef.current = { start: el.value.length, end: el.value.length };
  }, []);

  // Auto-grow textarea height
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(260, Math.max(92, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [value, interimText]);

  // Close aspect-ratio popover on outside click or Escape
  useEffect(() => {
    if (!aspectMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (aspectWrapperRef.current && !aspectWrapperRef.current.contains(e.target as Node)) {
        setAspectMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAspectMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [aspectMenuOpen]);

  const syncCaretFromTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    caretRef.current = {
      start: el.selectionStart ?? latestValueRef.current.length,
      end: el.selectionEnd ?? latestValueRef.current.length,
    };
  };

  const commitTextAtCaret = useCallback(
    (spoken: string) => {
      const { nextValue, nextCaret } = insertAtCaretPosition(
        latestValueRef.current,
        spoken,
        caretRef.current.start,
        caretRef.current.end,
      );
      if (nextValue === latestValueRef.current) return;
      latestValueRef.current = nextValue;
      caretRef.current = { start: nextCaret, end: nextCaret };
      onChange(nextValue);

      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el && document.activeElement === el) {
          try {
            el.setSelectionRange(nextCaret, nextCaret);
          } catch {
            // ignore on non-focusable states
          }
        }
      });
    },
    [onChange],
  );

  const cleanupMediaResources = useCallback(() => {
    if (mediaTimerRef.current !== null) {
      window.clearInterval(mediaTimerRef.current);
      mediaTimerRef.current = null;
    }
    if (levelRafRef.current !== null) {
      window.cancelAnimationFrame(levelRafRef.current);
      levelRafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  }, []);

  const cleanupSpeechResources = useCallback(() => {
    if (speechActivityTimerRef.current !== null) {
      window.clearTimeout(speechActivityTimerRef.current);
      speechActivityTimerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onresult = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {
        // ignore stop errors when already stopped
      }
      recognitionRef.current = null;
    }
  }, []);

  // Unmount cleanup
  useEffect(() => {
    return () => {
      cleanupSpeechResources();
      cleanupMediaResources();
    };
  }, [cleanupSpeechResources, cleanupMediaResources]);

  const startMediaRecorderFallback = useCallback(async () => {
    setVoiceErrorMsg(null);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setVoiceErrorMsg(t('prompt.micUnavailable'));
      setVoiceStatus('idle');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      mediaChunksRef.current = [];

      // Real microphone volume meter via Web Audio AnalyserNode
      try {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioCtxRef.current = ctx;
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          src.connect(analyser);
          const data = new Uint8Array(analyser.frequencyBinCount);
          const tick = () => {
            analyser.getByteFrequencyData(data);
            let sum = 0;
            for (let i = 0; i < data.length; i++) sum += data[i];
            const avg = sum / data.length / 255;
            setVoiceLevel(Math.min(1, avg * 2.4));
            levelRafRef.current = window.requestAnimationFrame(tick);
          };
          levelRafRef.current = window.requestAnimationFrame(tick);
        }
      } catch {
        setVoiceLevel(0.45);
      }

      const preferredMime = getPreferredAudioMime();
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          mediaChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        const blobMime = recorder.mimeType || preferredMime || 'audio/webm';
        const blob = new Blob(mediaChunksRef.current, { type: blobMime });
        mediaChunksRef.current = [];
        cleanupMediaResources();
        setVoiceLevel(0);
        setRecordingSeconds(0);

        if (blob.size < 256) {
          setVoiceStatus('idle');
          return;
        }

        setVoiceStatus('transcribing');
        try {
          const audioBase64 = await blobToBase64(blob);
          const res = await apiFetch<{ text: string }>('/api/ai/transcribe', {
            method: 'POST',
            timeoutMs: 60_000,
            body: JSON.stringify({
              audioBase64,
              mimeType: blobMime,
              language_code: language,
            }),
          });
          if (res.text?.trim()) {
            commitTextAtCaret(res.text);
          }
        } catch (err) {
          setVoiceErrorMsg(
            err instanceof ApiError ? t(err.errorKey) : t('prompt.micTranscribeError'),
          );
        } finally {
          setVoiceStatus('idle');
        }
      };

      recorder.start(250);
      setVoiceStatus('recording');
      setRecordingSeconds(0);

      const startedAt = Date.now();
      mediaTimerRef.current = window.setInterval(() => {
        const elapsed = Math.min(
          MAX_RECORDING_SECONDS,
          Math.floor((Date.now() - startedAt) / 1000),
        );
        setRecordingSeconds(elapsed);
        if (elapsed >= MAX_RECORDING_SECONDS && mediaRecorderRef.current?.state === 'recording') {
          mediaRecorderRef.current.stop();
        }
      }, 400);
    } catch (err) {
      cleanupMediaResources();
      setVoiceLevel(0);
      setVoiceStatus('idle');
      const errName = err instanceof DOMException ? err.name : '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError' || errName === 'SecurityError') {
        setVoiceErrorMsg(t('prompt.micPermissionDenied'));
      } else {
        setVoiceErrorMsg(t('prompt.micUnavailable'));
      }
    }
  }, [cleanupMediaResources, commitTextAtCaret, language]);

  const stopVoiceInput = useCallback(() => {
    if (voiceStatus === 'listening') {
      speechManualStopRef.current = true;
      const pendingInterim = interimText.trim();
      setInterimText('');
      cleanupSpeechResources();
      if (pendingInterim) {
        commitTextAtCaret(pendingInterim);
      }
      setVoiceLevel(0);
      setVoiceStatus('idle');
      return;
    }

    if (voiceStatus === 'recording') {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.stop();
      } else {
        cleanupMediaResources();
        setVoiceLevel(0);
        setVoiceStatus('idle');
      }
    }
  }, [cleanupMediaResources, cleanupSpeechResources, commitTextAtCaret, interimText, voiceStatus]);

  const startVoiceInput = useCallback(() => {
    if (voiceStatus === 'transcribing') return;
    if (voiceStatus === 'listening' || voiceStatus === 'recording') {
      stopVoiceInput();
      return;
    }

    setVoiceErrorMsg(null);
    setInterimText('');

    const SpeechCtor = getSpeechRecognitionCtor();
    if (!SpeechCtor) {
      void startMediaRecorderFallback();
      return;
    }

    try {
      const recognition = new SpeechCtor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = SPEECH_LANG_MAP[language] || 'en-US';

      speechHadResultRef.current = false;
      speechManualStopRef.current = false;
      recognitionRef.current = recognition;

      recognition.onstart = () => {
        setVoiceStatus('listening');
        setVoiceLevel(0.28);
      };

      recognition.onaudiostart = () => {
        setVoiceLevel(0.4);
      };

      recognition.onspeechstart = () => {
        setVoiceLevel(0.85);
      };

      recognition.onresult = (ev) => {
        speechHadResultRef.current = true;
        let finalChunk = '';
        let interimChunk = '';

        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const result = ev.results[i];
          const text = result[0]?.transcript ?? '';
          if (result.isFinal) {
            finalChunk += text;
          } else {
            interimChunk += text;
          }
        }

        if (finalChunk.trim()) {
          commitTextAtCaret(finalChunk);
        }
        setInterimText(interimChunk.trim());

        setVoiceLevel(0.92);
        if (speechActivityTimerRef.current !== null) {
          window.clearTimeout(speechActivityTimerRef.current);
        }
        speechActivityTimerRef.current = window.setTimeout(() => {
          setVoiceLevel(0.32);
        }, 280);
      };

      recognition.onerror = (ev) => {
        const errCode = ev?.error || 'unknown';
        if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
          speechManualStopRef.current = true;
          cleanupSpeechResources();
          setInterimText('');
          setVoiceLevel(0);
          setVoiceStatus('idle');
          setVoiceErrorMsg(t('prompt.micPermissionDenied'));
          return;
        }

        if (errCode === 'no-speech') {
          // Ignore transient silence in continuous mode
          return;
        }

        // Non-permission SpeechRecognition failure: cleanly fall back to MediaRecorder -> /api/ai/transcribe
        cleanupSpeechResources();
        setInterimText('');
        setVoiceLevel(0);
        if (!speechHadResultRef.current) {
          void startMediaRecorderFallback();
        } else {
          setVoiceStatus('idle');
        }
      };

      recognition.onend = () => {
        if (!speechManualStopRef.current && recognitionRef.current === recognition) {
          setInterimText((prev) => {
            if (prev.trim()) commitTextAtCaret(prev);
            return '';
          });
          setVoiceLevel(0);
          setVoiceStatus('idle');
          recognitionRef.current = null;
        }
      };

      recognition.start();
    } catch {
      cleanupSpeechResources();
      void startMediaRecorderFallback();
    }
  }, [
    cleanupSpeechResources,
    commitTextAtCaret,
    language,
    startMediaRecorderFallback,
    stopVoiceInput,
    voiceStatus,
  ]);

  const fetchMagicIdeas = useCallback(async () => {
    setMagicErrorKey(null);
    setMagicLoading(true);
    try {
      const res = await apiFetch<{ ideas: IdeaSuggestion[] }>('/api/ai/idea-suggestions', {
        method: 'POST',
        timeoutMs: 45_000,
        body: JSON.stringify({
          language_code: language,
          previous_ideas: shownIdeasHistoryRef.current.slice(-10),
          interested_niches: interestedNiches,
        }),
      });
      const nextIdeas = Array.isArray(res.ideas) ? res.ideas : [];
      setIdeas(nextIdeas);
      for (const item of nextIdeas) {
        if (item.idea && !shownIdeasHistoryRef.current.includes(item.idea)) {
          shownIdeasHistoryRef.current.push(item.idea);
        }
      }
      if (shownIdeasHistoryRef.current.length > 20) {
        shownIdeasHistoryRef.current = shownIdeasHistoryRef.current.slice(-20);
      }
    } catch (err) {
      setMagicErrorKey(err instanceof ApiError ? err.errorKey : 'wizard.surpriseError');
    } finally {
      setMagicLoading(false);
    }
  }, [interestedNiches, language]);

  const handleToggleMagic = () => {
    const nextOpen = !magicOpen;
    setMagicOpen(nextOpen);
    if (nextOpen && ideas.length === 0 && !magicLoading) {
      void fetchMagicIdeas();
    }
  };

  const handleAttachClick = () => {
    if (!rightsConfirmed) {
      setRightsNudge(true);
      return;
    }
    setRightsNudge(false);
    fileInputRef.current?.click();
  };

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = e.target.files;
    if (list && list.length > 0) {
      onAttach(Array.from(list));
    }
    e.target.value = '';
  };

  const visualRefCount = attachments.filter(
    (a) => a.kind === 'image' && a.status === 'ready' && a.imageMode === 'visual_reference',
  ).length;
  const attachmentsBusy = attachments.some(
    (a) => a.status === 'uploading' || a.status === 'analyzing',
  );
  const hasFailedAttachment = attachments.some((a) => a.status === 'failed');
  const isListeningOrRecording = voiceStatus === 'listening' || voiceStatus === 'recording';
  const canSubmit =
    value.trim().length >= 3 &&
    !submitting &&
    !attachmentsBusy &&
    !hasFailedAttachment &&
    voiceStatus !== 'transcribing';

  // Live split preview at caret while SpeechRecognition interim words are streaming
  const caretPos = Math.max(0, Math.min(value.length, caretRef.current.start));
  const beforeCaret = value.slice(0, caretPos);
  const afterCaret = value.slice(Math.max(caretPos, caretRef.current.end));
  const interimNeedsLeading = Boolean(beforeCaret && !/\s$/.test(beforeCaret) && interimText);
  const interimNeedsTrailing = Boolean(afterCaret && !/^\s/.test(afterCaret) && interimText);

  const shellStateClass = isListeningOrRecording
    ? 'is-listening'
    : focused
      ? 'is-focused'
      : 'is-idle';

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="font-display text-2xl sm:text-[28px] font-bold tracking-tight text-[#1C1917] dark:text-[#FAF8F6] leading-tight [text-wrap:balance]">
          {t('prompt.heading')}
        </h1>
        {(saveStatusLabel || value.length > 0) && (
          <div className="flex items-center gap-2.5 text-xs">
            {saveStatusLabel && (
              <span className="text-[#6B6560] dark:text-[#B0A8A2] font-medium">
                {saveStatusLabel}
              </span>
            )}
            {value.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  if (onClearPrompt) {
                    onClearPrompt();
                  } else {
                    onChange('');
                  }
                  textareaRef.current?.focus();
                }}
                aria-label={t('prompt.clearPromptAria')}
                className="text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] underline underline-offset-2 transition-colors"
              >
                {t('prompt.clearPrompt')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Prompt Card with GPU-friendly animated border */}
      <div className={`prompt-border-shell ${shellStateClass}`}>
        <div className="prompt-border-wave" aria-hidden="true" />

        <div className="relative z-10 rounded-[22px] bg-white dark:bg-[#171412] p-3.5 sm:p-5 space-y-3">
          {/* Live text composition with lighter interim voice preview */}
          <div className="relative">
            {voiceStatus === 'listening' && interimText.length > 0 ? (
              <div
                onClick={() => textareaRef.current?.focus()}
                className="w-full min-h-[92px] max-h-[260px] overflow-y-auto text-[15px] leading-relaxed text-[#1C1917] dark:text-[#FAF8F6] whitespace-pre-wrap break-words cursor-text py-0.5"
              >
                <span>{beforeCaret}</span>
                <span
                  className="inline-block w-[2px] h-[1.05em] align-text-bottom bg-[#FF6A1A] mx-0.5 animate-pulse"
                  aria-hidden="true"
                />
                <span className="text-[#6B6560]/65 dark:text-[#B0A8A2]/75">
                  {interimNeedsLeading ? ' ' : ''}
                  {interimText}
                  {interimNeedsTrailing ? ' ' : ''}
                </span>
                <span>{afterCaret}</span>
              </div>
            ) : null}

            <textarea
              ref={textareaRef}
              id="prompt-composer-input"
              rows={3}
              value={value}
              onFocus={() => {
                setFocused(true);
                syncCaretFromTextarea();
              }}
              onBlur={() => setFocused(false)}
              onClick={syncCaretFromTextarea}
              onKeyUp={syncCaretFromTextarea}
              onSelect={syncCaretFromTextarea}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmit) {
                  e.preventDefault();
                  onSubmit();
                }
              }}
              onChange={(e) => {
                onChange(e.target.value);
                caretRef.current = {
                  start: e.target.selectionStart ?? e.target.value.length,
                  end: e.target.selectionEnd ?? e.target.value.length,
                };
              }}
              placeholder={t('prompt.placeholder')}
              className={`w-full min-h-[92px] max-h-[260px] resize-none bg-transparent text-[15px] leading-relaxed text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/60 focus:outline-none ${
                voiceStatus === 'listening' && interimText.length > 0 ? 'sr-only' : ''
              }`}
            />
          </div>

          {/* Reference attachment chips with progress, status, retry, and image mode toggle */}
          {attachments.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-[#EAE7E3]/70 dark:border-[#2D2724]">
              <div className="flex flex-col gap-2">
                {attachments.map((att) => {
                  const isBusy = att.status === 'uploading' || att.status === 'analyzing';
                  const isReady = att.status === 'ready';
                  const isFailed = att.status === 'failed';
                  const isImage = att.kind === 'image';
                  const mode = att.imageMode ?? 'content';
                  const visualRefDisabled =
                    mode !== 'visual_reference' &&
                    visualRefCount >= REFERENCE_UPLOAD_CONFIG.maxVisualReferences;

                  return (
                    <div
                      key={att.id}
                      className={`rounded-xl border px-3 py-2 text-xs space-y-1.5 ${
                        isFailed
                          ? 'bg-red-50/70 dark:bg-red-950/35 border-red-200 dark:border-red-900/60 text-[#1C1917] dark:text-[#FAF8F6]'
                          : isReady
                            ? 'bg-[#FAFAF9] dark:bg-[#1F1B18] border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6]'
                            : 'bg-[#FFF4EC]/60 dark:bg-[#2A1810] border-[#FFE4D1] dark:border-[#5C2B14] text-[#1C1917] dark:text-[#FAF8F6]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <AttachmentIcon kind={att.kind} />
                          <span className="truncate font-semibold">{att.name}</span>
                          <span className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] shrink-0">
                            {att.size >= 1024 * 1024
                              ? `${(att.size / (1024 * 1024)).toFixed(1)} MB`
                              : `${Math.max(1, Math.round(att.size / 1024))} KB`}
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {att.status === 'uploading' && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                              <Loader2 className="w-3 h-3 animate-spin" />
                              {t('prompt.statusUploading', { pct: att.progress })}
                            </span>
                          )}
                          {att.status === 'analyzing' && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                              <Loader2 className="w-3 h-3 animate-spin" />
                              {t('prompt.statusAnalyzing')}
                            </span>
                          )}
                          {isReady && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#15803D] dark:text-[#4ADE80]">
                              <CheckCircle2 className="w-3 h-3" />
                              {t('prompt.statusReady')}
                            </span>
                          )}
                          {isFailed && (
                            <button
                              type="button"
                              onClick={() => onRetryAttachment(att.id)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-[#1C1917] dark:bg-[#2A2421] text-white text-[11px] font-semibold hover:bg-[#292524] dark:hover:bg-[#362F2B]"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>{t('prompt.retryAttachment')}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onRemoveAttachment(att.id)}
                            aria-label={t('prompt.attachRemove', { name: att.name })}
                            className="p-1 rounded-lg text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#DC2626] dark:hover:text-[#F87171] hover:bg-white dark:hover:bg-[#2A2421] transition-colors"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {isBusy && (
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#FFE4D1] dark:bg-[#3D2114]">
                          <div
                            className="h-full rounded-full bg-[#FF6A1A] transition-all duration-150"
                            style={{ width: `${Math.max(8, att.progress)}%` }}
                          />
                        </div>
                      )}

                      {isFailed && att.errorText && (
                        <p className="text-[11px] font-medium text-[#DC2626] dark:text-[#F87171] leading-snug">
                          {att.errorText}
                        </p>
                      )}

                      {isReady && att.brief?.summary && (
                        <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] line-clamp-2 leading-snug">
                          {att.brief.summary}
                        </p>
                      )}

                      {isReady && att.skippedFiles && att.skippedFiles.length > 0 && (
                        <p className="text-[11px] text-[#B8420A] dark:text-[#FF8C4C] leading-snug">
                          {t('prompt.zipSkippedNote', {
                            names: att.skippedFiles.map((s) => s.name).join(', '),
                          })}
                        </p>
                      )}

                      {isReady && isImage && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          <button
                            type="button"
                            onClick={() => onImageModeChange(att.id, 'content')}
                            className={`px-2 py-0.5 rounded-lg border text-[11px] font-semibold transition-colors ${
                              mode === 'content'
                                ? 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#FF6A1A] text-[#B8420A] dark:text-[#FF8C4C]'
                                : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                            }`}
                          >
                            {t('prompt.imageModeContent')}
                          </button>
                          <button
                            type="button"
                            disabled={visualRefDisabled}
                            onClick={() => onImageModeChange(att.id, 'visual_reference')}
                            title={visualRefDisabled ? t('prompt.visualRefLimitNote') : undefined}
                            className={`px-2 py-0.5 rounded-lg border text-[11px] font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                              mode === 'visual_reference'
                                ? 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#FF6A1A] text-[#B8420A] dark:text-[#FF8C4C]'
                                : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                            }`}
                          >
                            {t('prompt.imageModeVisualRef')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {hasFailedAttachment && (
            <div
              role="alert"
              className="p-2.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/20 dark:border-[#DC2626]/30 text-xs font-medium text-[#DC2626] dark:text-[#F87171] flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{t('prompt.failedAttachmentHint')}</span>
            </div>
          )}

          {attachErrorText && (
            <div
              role="alert"
              className="p-2.5 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/20 dark:border-[#DC2626]/30 text-xs font-medium text-[#DC2626] dark:text-[#F87171] flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{attachErrorText}</span>
            </div>
          )}

          {/* Live voice status & level bar */}
          {voiceStatus !== 'idle' && (
            <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs text-[#B8420A] dark:text-[#FF8C4C]">
              <div className="flex items-center gap-2 min-w-0">
                {voiceStatus === 'transcribing' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <span className="w-2 h-2 rounded-full bg-[#E5540A] animate-pulse shrink-0" />
                )}
                <span className="font-semibold truncate">
                  {voiceStatus === 'transcribing'
                    ? t('prompt.micTranscribing')
                    : voiceStatus === 'recording'
                      ? t('prompt.micRecording', { seconds: recordingSeconds })
                      : t('prompt.micListening')}
                </span>
              </div>

              {voiceStatus !== 'transcribing' && (
                <div className="flex items-end gap-0.5 h-4 shrink-0" aria-hidden="true">
                  {[0.45, 0.75, 1, 0.65].map((mult, idx) => {
                    const barHeight = Math.max(20, Math.min(100, Math.round((0.18 + voiceLevel * mult) * 100)));
                    return (
                      <span
                        key={idx}
                        className="w-1 rounded-full bg-[#FF6A1A] transition-[height] duration-100"
                        style={{ height: `${barHeight}%` }}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Hidden file input for Plus button */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={REFERENCE_ACCEPT_ATTRIBUTE}
            className="hidden"
            onChange={handleFilesSelected}
          />

          {/* Bottom Toolbar: Plus | Magic | Aspect Ratio ---spacer--- Mic | Send */}
          <div className="flex items-center gap-1.5 sm:gap-2 pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]">
            {/* 1. Plus (Attachments) */}
            <button
              type="button"
              onClick={handleAttachClick}
              disabled={attachments.length >= REFERENCE_UPLOAD_CONFIG.maxFilesPerPrompt}
              aria-label={t('prompt.attachLabel')}
              title={t('prompt.attachLabel')}
              className="min-h-[40px] min-w-[40px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center transition-colors shrink-0"
            >
              <Plus className="w-4 h-4" />
            </button>

            {/* 2. Magic (5 Ideas) */}
            <button
              type="button"
              onClick={handleToggleMagic}
              aria-label={t('prompt.magicLabel')}
              aria-expanded={magicOpen}
              title={t('prompt.magicLabel')}
              className={`min-h-[40px] px-2.5 sm:px-3 rounded-xl border flex items-center justify-center gap-1.5 text-xs font-semibold transition-colors shrink-0 ${
                magicOpen
                  ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                  : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810]'
              }`}
            >
              <Sparkles className={`w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C] ${magicLoading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{t('prompt.magicButton')}</span>
            </button>

            {/* 3. Aspect Ratio Popover */}
            <div ref={aspectWrapperRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setAspectMenuOpen((o) => !o)}
                aria-label={t('prompt.aspectLabel')}
                aria-expanded={aspectMenuOpen}
                title={t('prompt.aspectLabel')}
                className={`min-h-[40px] px-2.5 rounded-xl border flex items-center gap-1.5 text-xs font-semibold transition-colors ${
                  aspectMenuOpen
                    ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                    : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810]'
                }`}
              >
                {aspectRatio === '16:9' ? (
                  <RectangleHorizontal className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C]" />
                ) : (
                  <RectangleVertical className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C]" />
                )}
                <span className="font-mono">{aspectRatio}</span>
              </button>

              {aspectMenuOpen && (
                <div
                  role="menu"
                  className="absolute left-0 bottom-12 z-30 w-52 p-1.5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-lg space-y-1"
                >
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={aspectRatio === '9:16'}
                    onClick={() => {
                      onAspectRatioChange('9:16');
                      setAspectMenuOpen(false);
                    }}
                    className={`w-full px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs font-semibold transition-colors ${
                      aspectRatio === '9:16'
                        ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                        : 'text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2">
                      <RectangleVertical className="w-4 h-4" />
                      <span>{t('prompt.aspectVertical')}</span>
                    </span>
                    {aspectRatio === '9:16' && <Check className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C]" />}
                  </button>

                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={aspectRatio === '16:9'}
                    onClick={() => {
                      onAspectRatioChange('16:9');
                      setAspectMenuOpen(false);
                    }}
                    className={`w-full px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs font-semibold transition-colors ${
                      aspectRatio === '16:9'
                        ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                        : 'text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2">
                      <RectangleHorizontal className="w-4 h-4" />
                      <span>{t('prompt.aspectHorizontal')}</span>
                    </span>
                    {aspectRatio === '16:9' && <Check className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C]" />}
                  </button>
                </div>
              )}
            </div>

            {/* Flexible Spacer */}
            <div className="flex-1 min-w-[4px]" />

            {/* 4. Mic (Live voice dictation / fallback recorder) */}
            <button
              type="button"
              onClick={startVoiceInput}
              disabled={voiceStatus === 'transcribing'}
              aria-label={isListeningOrRecording ? t('prompt.micStop') : t('prompt.micStart')}
              aria-pressed={isListeningOrRecording}
              title={isListeningOrRecording ? t('prompt.micStop') : t('prompt.micStart')}
              className={`min-h-[40px] min-w-[40px] rounded-full border flex items-center justify-center transition-all shrink-0 ${
                isListeningOrRecording
                  ? 'border-[#E5540A] bg-[#E5540A] text-white ring-4 ring-[#FFE4D1] dark:ring-[#5C2B14] animate-pulse'
                  : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810]'
              } disabled:opacity-60`}
            >
              {voiceStatus === 'transcribing' ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : isListeningOrRecording ? (
                <Square className="w-3.5 h-3.5 fill-current" />
              ) : (
                <Mic className="w-4 h-4" />
              )}
            </button>

            {/* 5. Round Send Button */}
            <button
              type="button"
              onClick={onSubmit}
              disabled={!canSubmit}
              aria-label={t('prompt.sendLabel')}
              title={t('prompt.sendLabel')}
              className="w-10 h-10 rounded-full bg-[#FF6A1A] hover:bg-[#E5540A] disabled:bg-[#EAE7E3] dark:disabled:bg-[#2D2724] disabled:text-[#6B6560]/60 dark:disabled:text-[#B0A8A2]/50 text-white flex items-center justify-center transition-colors shrink-0 shadow-xs"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <ArrowUp className="w-4 h-4 stroke-[2.4]" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Rights confirmation, upload limits & model-training consent (outside below prompt box) */}
      <div
        className={`rounded-2xl px-3.5 py-3 border transition-colors space-y-2 ${
          rightsNudge && !rightsConfirmed
            ? 'bg-[#FFF4EC] dark:bg-[#2A1810] border-[#FF6A1A]'
            : 'bg-white dark:bg-[#171412] border-[#EAE7E3] dark:border-[#2D2724]'
        }`}
      >
        <div className="space-y-1">
          <label className="flex items-start gap-2.5 text-xs text-[#1C1917] dark:text-[#FAF8F6] cursor-pointer">
            <input
              type="checkbox"
              checked={rightsConfirmed}
              onChange={(e) => {
                onRightsConfirmedChange(e.target.checked);
                if (e.target.checked) setRightsNudge(false);
              }}
              className="mt-0.5 accent-[#E5540A]"
            />
            <span className="leading-snug">{t('prompt.rightsCheckboxLabel')}</span>
          </label>
          {rightsNudge && !rightsConfirmed ? (
            <p className="text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C] pl-6">
              {t('prompt.rightsNeededHint')}
            </p>
          ) : (
            <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2] pl-6">{t('prompt.limitsHint')}</p>
          )}
        </div>

        {onTrainingConsentChange && (
          <label className="flex items-start gap-2.5 text-xs text-[#6B6560] dark:text-[#B0A8A2] cursor-pointer pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724]">
            <input
              type="checkbox"
              checked={Boolean(trainingConsent)}
              onChange={(e) => onTrainingConsentChange(e.target.checked)}
              className="mt-0.5 accent-[#E5540A]"
            />
            <span className="leading-snug">{t('uploads.trainingConsentLabel')}</span>
          </label>
        )}
      </div>

      {/* Inline voice / submission feedback */}
      {(voiceErrorMsg || externalErrorKey) && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 border border-[#DC2626]/20 dark:border-[#DC2626]/30 text-xs font-medium text-[#DC2626] dark:text-[#F87171] flex items-start gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{voiceErrorMsg || (externalErrorKey ? t(externalErrorKey) : '')}</span>
        </div>
      )}

      {/* Magic Ideas Panel (5 tappable idea cards + Shuffle) */}
      {magicOpen && (
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C] shrink-0" />
              <h2 className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                {t('prompt.magicTitle')}
              </h2>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void fetchMagicIdeas()}
                disabled={magicLoading}
                className="inline-flex items-center gap-1.5 min-h-[34px] px-3 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:bg-[#FFE4D1] dark:hover:bg-[#3D2114] disabled:opacity-60 transition-colors"
              >
                <Shuffle className={`w-3.5 h-3.5 ${magicLoading ? 'animate-spin' : ''}`} />
                <span>{t('prompt.magicShuffle')}</span>
              </button>
              <button
                type="button"
                onClick={() => setMagicOpen(false)}
                aria-label={t('common.close')}
                className="min-h-[34px] min-w-[34px] rounded-xl text-[#6B6560] dark:text-[#B0A8A2] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {magicErrorKey && (
            <div className="p-3 rounded-xl bg-[#DC2626]/10 dark:bg-[#DC2626]/15 text-[#DC2626] dark:text-[#F87171] text-xs font-medium">
              {t(magicErrorKey)}
            </div>
          )}

          {magicLoading ? (
            <div className="py-5 flex items-center justify-center gap-2 text-xs font-medium text-[#6B6560] dark:text-[#B0A8A2]">
              <Loader2 className="w-4 h-4 animate-spin text-[#E5540A] dark:text-[#FF8C4C]" />
              <span>{t('prompt.magicLoading')}</span>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {ideas.map((item, idx) => (
                <button
                  key={`${item.title}-${idx}`}
                  type="button"
                  onClick={() => {
                    onChange(item.idea);
                    latestValueRef.current = item.idea;
                    caretRef.current = { start: item.idea.length, end: item.idea.length };
                    textareaRef.current?.focus();
                  }}
                  className="p-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FF6A1A] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] text-left transition-colors space-y-1"
                >
                  <p className="font-display text-xs font-bold text-[#B8420A] dark:text-[#FF8C4C] leading-snug">
                    {item.title}
                  </p>
                  <p className="text-xs text-[#1C1917] dark:text-[#FAF8F6] leading-relaxed line-clamp-3">
                    {item.idea}
                  </p>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
