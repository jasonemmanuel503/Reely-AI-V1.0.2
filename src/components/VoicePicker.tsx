import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Lock, Play, RotateCcw, Square, X } from 'lucide-react';
import { ApiError, apiFetchBlob } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import type {
  AddonsCatalogConfig,
  Language,
  PremiumVoiceEntry,
  VoiceItem,
  VoicePickerTab,
  VoiceProvider,
} from '../shared/types.ts';
import { FancySlider, SegmentedControl } from './ui/Primitives.tsx';

interface VoicePreviewState {
  status: 'idle' | 'loading' | 'playing' | 'error';
  errorKey?: string;
}

export interface VoicePickerProps {
  voices: VoiceItem[];
  languages: Language[];
  addons?: AddonsCatalogConfig;
  language: string;
  onLanguageChange?: (nextLanguage: string) => void;
  voiceId: string;
  onSelectStandardVoice: (voiceId: string) => void;
  voiceProvider: VoiceProvider;
  onSelectVoiceProvider: (provider: VoiceProvider) => void;
  premiumVoiceId: string | null;
  onSelectPremiumVoice: (voice: PremiumVoiceEntry) => void;
  onlyFreeCredits: boolean;
  onLockedStandardVoice?: (voiceId: string) => void;
  onLockedPremiumVoice?: (voice: PremiumVoiceEntry) => void;
  voiceSpeed?: number;
  onVoiceSpeedChange?: (speed: number) => void;
  showSpeedSlider?: boolean;
  sliderId?: string;
  label?: string;
  stopSignal?: unknown;
}

export const VoicePicker: React.FC<VoicePickerProps> = ({
  voices,
  languages,
  addons,
  language,
  onLanguageChange,
  voiceId,
  onSelectStandardVoice,
  voiceProvider,
  onSelectVoiceProvider,
  premiumVoiceId,
  onSelectPremiumVoice,
  onlyFreeCredits,
  onLockedStandardVoice,
  onLockedPremiumVoice,
  voiceSpeed = 1.0,
  onVoiceSpeedChange,
  showSpeedSlider = false,
  sliderId = 'voice-picker-speed',
  label,
  stopSignal,
}) => {
  const premiumVoiceAvailable = Boolean(addons?.premium_voice_enabled);
  const enabledPremiumVoices = useMemo(
    () => (addons?.premium_voices ?? []).filter((v) => v.enabled),
    [addons?.premium_voices],
  );

  const [voicePickerTab, setVoicePickerTab] = useState<VoicePickerTab>(() => {
    if (
      !onlyFreeCredits &&
      Boolean(addons?.premium_voice_enabled) &&
      voiceProvider === 'eleven_v3' &&
      premiumVoiceId
    ) {
      const matched = (addons?.premium_voices ?? []).find((v) => v.id === premiumVoiceId);
      if (matched?.category === 'african_regional') return 'african_regional';
      return 'premium';
    }
    return 'standard';
  });
  const [voiceLangFilter, setVoiceLangFilter] = useState<string>('all');
  const [voiceAccentFilter, setVoiceAccentFilter] = useState<string>('all');

  const [voicePreviews, setVoicePreviews] = useState<Record<string, VoicePreviewState>>({});
  const [voiceErrorHistory, setVoiceErrorHistory] = useState<Record<string, string[]>>({});
  const [collapsedErrorDismissed, setCollapsedErrorDismissed] = useState(false);

  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewBlobCacheRef = useRef<Map<string, string>>(new Map());
  const activePreviewIdRef = useRef<string | null>(null);
  const voiceErrorTimersRef = useRef<Map<string, number>>(new Map());

  const voicesForLang = useMemo(() => {
    const filtered = voices.filter((v) => v.language === language);
    return filtered.length > 0 ? filtered : voices;
  }, [voices, language]);

  const selectedVoice = useMemo(
    () =>
      voicesForLang.find((v) => v.id === voiceId) ??
      voicesForLang.find((v) => !onlyFreeCredits || v.tier === 'standard') ??
      voicesForLang[0] ??
      voices[0] ??
      null,
    [voicesForLang, voiceId, onlyFreeCredits, voices],
  );

  const selectedPremiumVoice = useMemo(
    () => enabledPremiumVoices.find((v) => v.id === premiumVoiceId) ?? null,
    [enabledPremiumVoices, premiumVoiceId],
  );

  const effectiveVoiceProvider: VoiceProvider =
    !onlyFreeCredits &&
    premiumVoiceAvailable &&
    voiceProvider === 'eleven_v3' &&
    selectedPremiumVoice !== null
      ? 'eleven_v3'
      : 'gemini';

  const clearVoiceError = useCallback((vId: string) => {
    const existingTimer = voiceErrorTimersRef.current.get(vId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      voiceErrorTimersRef.current.delete(vId);
    }
    setVoicePreviews((prev) => {
      if (prev[vId]?.status !== 'error') return prev;
      return { ...prev, [vId]: { status: 'idle' } };
    });
  }, []);

  const clearAllVoiceErrors = useCallback(() => {
    for (const timerId of voiceErrorTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    voiceErrorTimersRef.current.clear();
    setVoicePreviews((prev) => {
      let changed = false;
      const next: Record<string, VoicePreviewState> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (val.status === 'error') {
          next[key] = { status: 'idle' };
          changed = true;
        } else {
          next[key] = val;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const stopAllPreviews = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.currentTime = 0;
    }
    const prevId = activePreviewIdRef.current;
    activePreviewIdRef.current = null;
    if (prevId) {
      setVoicePreviews((prev) => ({ ...prev, [prevId]: { status: 'idle' } }));
    }
  }, []);

  useEffect(() => {
    if (stopSignal !== undefined) {
      stopAllPreviews();
    }
  }, [stopSignal, stopAllPreviews]);

  useEffect(() => {
    const cache = previewBlobCacheRef.current;
    const errorTimers = voiceErrorTimersRef.current;
    return () => {
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
      }
      for (const url of cache.values()) {
        URL.revokeObjectURL(url);
      }
      cache.clear();
      for (const timerId of errorTimers.values()) {
        window.clearTimeout(timerId);
      }
      errorTimers.clear();
    };
  }, []);

  const handlePlayVoicePreview = async (vId: string, customSampleUrl?: string) => {
    const current = voicePreviews[vId];
    if (current?.status === 'playing') {
      stopAllPreviews();
      return;
    }
    if (current?.status === 'loading') return;

    stopAllPreviews();
    clearAllVoiceErrors();
    activePreviewIdRef.current = vId;
    setVoicePreviews((prev) => ({ ...prev, [vId]: { status: 'loading' } }));

    try {
      let blobUrl = previewBlobCacheRef.current.get(vId);
      if (!blobUrl) {
        const endpoint = customSampleUrl || `/api/voices/${encodeURIComponent(vId)}/preview`;
        const blob = await apiFetchBlob(endpoint);
        blobUrl = URL.createObjectURL(blob);
        previewBlobCacheRef.current.set(vId, blobUrl);
      }

      if (activePreviewIdRef.current !== vId) return;
      const audio = previewAudioRef.current;
      if (!audio) throw new Error('Audio element unavailable');

      audio.src = blobUrl;
      audio.currentTime = 0;
      await audio.play();
      if (activePreviewIdRef.current === vId) {
        setVoicePreviews((prev) => ({ ...prev, [vId]: { status: 'playing' } }));
        setVoiceErrorHistory({});
        setCollapsedErrorDismissed(false);
      }
    } catch (err) {
      const errorKey =
        err instanceof ApiError ? err.errorKey : 'wizard.previewErrorFailed';
      if (activePreviewIdRef.current === vId) {
        activePreviewIdRef.current = null;
      }
      setVoicePreviews((prev) => ({
        ...prev,
        [vId]: { status: 'error', errorKey },
      }));
      setVoiceErrorHistory((prev) => {
        const existing = prev[errorKey] ?? [];
        if (existing.includes(vId)) return prev;
        const updated = [...existing, vId];
        if (updated.length >= 3) {
          setCollapsedErrorDismissed(false);
        }
        return { ...prev, [errorKey]: updated };
      });
      const existingTimer = voiceErrorTimersRef.current.get(vId);
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
      }
      const timerId = window.setTimeout(() => {
        voiceErrorTimersRef.current.delete(vId);
        clearVoiceError(vId);
      }, 8000);
      voiceErrorTimersRef.current.set(vId, timerId);
    }
  };

  const langDisplay = useCallback(
    (code: string) => {
      const fromCatalog = languages.find((l) => l.code === code);
      if (fromCatalog) return fromCatalog.name;
      const fromRegional = addons?.african_regional_languages.find((l) => l.code === code);
      return fromRegional?.name ?? code.toUpperCase();
    },
    [languages, addons?.african_regional_languages],
  );

  const collapsedEntry = Object.entries(voiceErrorHistory).find(([, ids]) => ids.length >= 3);
  const showCollapsedBanner = Boolean(collapsedEntry) && !collapsedErrorDismissed;

  return (
    <div className="space-y-3">
      <audio
        ref={previewAudioRef}
        onEnded={() => {
          const id = activePreviewIdRef.current;
          activePreviewIdRef.current = null;
          if (id) setVoicePreviews((prev) => ({ ...prev, [id]: { status: 'idle' } }));
        }}
        onError={() => {
          const id = activePreviewIdRef.current;
          activePreviewIdRef.current = null;
          if (id) {
            setVoicePreviews((prev) => ({
              ...prev,
              [id]: { status: 'error', errorKey: 'wizard.previewErrorFailed' },
            }));
          }
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="block text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
          {label ?? t('wizard.voiceLabel')}
        </span>
        {premiumVoiceAvailable && (
          <SegmentedControl<VoicePickerTab>
            value={voicePickerTab}
            onChange={(nextTab) => {
              stopAllPreviews();
              clearAllVoiceErrors();
              setVoicePickerTab(nextTab);
              setVoiceLangFilter('all');
              setVoiceAccentFilter('all');
              if (nextTab === 'standard') {
                onSelectVoiceProvider('gemini');
              }
            }}
            options={[
              { value: 'standard', label: t('wizard.voiceTabStandard') },
              { value: 'premium', label: t('wizard.voiceTabPremium') },
              {
                value: 'african_regional',
                label: t('wizard.voiceTabAfricanRegional'),
              },
            ]}
          />
        )}
      </div>

      {voicePickerTab === 'standard' || !premiumVoiceAvailable ? (
        <>
          {showCollapsedBanner && (
            <div
              role="alert"
              aria-live="polite"
              className="flex items-center justify-between gap-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
            >
              <span className="leading-snug min-w-0">
                {t('wizard.previewUnavailableBanner')}
              </span>
              <button
                type="button"
                onClick={() => {
                  setCollapsedErrorDismissed(true);
                  clearAllVoiceErrors();
                }}
                aria-label={t('common.close')}
                className="min-h-[44px] min-w-[44px] -mr-1.5 rounded-lg flex items-center justify-center text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {voicesForLang.map((v) => {
              const active = effectiveVoiceProvider === 'gemini' && v.id === selectedVoice?.id;
              const lockedPremium = onlyFreeCredits && v.tier === 'premium';
              const pState = voicePreviews[v.id] ?? { status: 'idle' };
              const isCollapsedError =
                pState.status === 'error' &&
                Boolean(pState.errorKey && (voiceErrorHistory[pState.errorKey]?.length ?? 0) >= 3);

              return (
                <div
                  key={v.id}
                  className={`p-3.5 rounded-xl border space-y-2 ${
                    active
                      ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                      : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        if (lockedPremium) {
                          onLockedStandardVoice?.(v.id);
                          return;
                        }
                        clearAllVoiceErrors();
                        onSelectVoiceProvider('gemini');
                        onSelectStandardVoice(v.id);
                      }}
                      className="flex-1 text-left min-w-0 min-h-[44px]"
                    >
                      <div className="flex items-center gap-1.5">
                        <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                          {v.name}
                        </p>
                        {lockedPremium && (
                          <Lock className="w-3.5 h-3.5 text-[#B8420A] dark:text-[#FF8C4C] shrink-0" />
                        )}
                      </div>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                        {v.gender} · {v.tier} · {v.tone_tags.join(', ')}
                      </p>
                      {lockedPremium && (
                        <p className="text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C] mt-0.5">
                          {t('wizard.freeLimitVoiceLocked')}
                        </p>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handlePlayVoicePreview(v.id)}
                      disabled={pState.status === 'loading'}
                      className="min-h-[44px] min-w-[44px] rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-center text-[#E5540A] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] disabled:opacity-60"
                      aria-label={
                        pState.status === 'playing'
                          ? t('wizard.previewStop')
                          : t('wizard.previewVoice')
                      }
                    >
                      {pState.status === 'loading' ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : pState.status === 'playing' ? (
                        <Square className="w-3.5 h-3.5 fill-current" />
                      ) : (
                        <Play className="w-4 h-4" />
                      )}
                    </button>
                  </div>

                  {pState.status === 'error' && !isCollapsedError && (
                    <div
                      role="alert"
                      aria-live="polite"
                      className="flex items-center justify-between gap-1.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 pl-2.5 pr-1 py-1 text-[11px] text-red-700 dark:text-red-300"
                    >
                      <span className="leading-snug min-w-0">
                        {t(pState.errorKey ?? 'wizard.previewErrorFailed')}
                      </span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handlePlayVoicePreview(v.id)}
                          className="min-h-[44px] px-2 inline-flex items-center gap-1 font-semibold underline rounded-md hover:bg-red-100/70 dark:hover:bg-red-900/40 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#E5540A]"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>{t('common.retry')}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => clearVoiceError(v.id)}
                          aria-label={t('common.close')}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-md text-red-700 dark:text-red-300 hover:bg-red-100/70 dark:hover:bg-red-900/40 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#E5540A]"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        (() => {
          const tabVoices = enabledPremiumVoices.filter((v) => v.category === voicePickerTab);
          const langCodes = Array.from(new Set(tabVoices.map((v) => v.language_code)));
          const accents = Array.from(
            new Set(tabVoices.map((v) => v.accent.trim()).filter(Boolean)),
          );
          const filtered = tabVoices.filter((v) => {
            if (voiceLangFilter !== 'all' && v.language_code !== voiceLangFilter) {
              return false;
            }
            if (voiceAccentFilter !== 'all' && v.accent.trim() !== voiceAccentFilter) {
              return false;
            }
            return true;
          });

          return (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                <span>
                  {t('wizard.voiceElevenV3CreditsNote', {
                    credits: addons?.premium_voice_credits_per_1k_chars ?? 15,
                  })}
                </span>
                {effectiveVoiceProvider === 'eleven_v3' && selectedPremiumVoice && (
                  <span className="font-semibold text-[#B8420A] dark:text-[#FF8C4C]">
                    {t('wizard.voiceLanguageSyncedNote', {
                      language: langDisplay(selectedPremiumVoice.language_code),
                    })}
                  </span>
                )}
              </div>

              {tabVoices.length > 0 && (
                <div className="flex flex-wrap gap-2.5">
                  {langCodes.length > 1 && (
                    <select
                      aria-label={t('wizard.voiceFilterLanguage')}
                      value={voiceLangFilter}
                      onChange={(e) => setVoiceLangFilter(e.target.value)}
                      className="min-h-[38px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                    >
                      <option value="all">{t('wizard.voiceFilterAllLanguages')}</option>
                      {langCodes.map((code) => (
                        <option key={code} value={code}>
                          {langDisplay(code)}
                        </option>
                      ))}
                    </select>
                  )}
                  {accents.length > 0 && (
                    <select
                      aria-label={t('wizard.voiceFilterAccent')}
                      value={voiceAccentFilter}
                      onChange={(e) => setVoiceAccentFilter(e.target.value)}
                      className="min-h-[38px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-xs font-medium text-[#1C1917] dark:text-[#FAF8F6]"
                    >
                      <option value="all">{t('wizard.voiceFilterAllAccents')}</option>
                      {accents.map((acc) => (
                        <option key={acc} value={acc}>
                          {acc}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}

              {tabVoices.length === 0 ? (
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
                  {voicePickerTab === 'african_regional'
                    ? t('wizard.voiceNoRegionalEnabled')
                    : t('wizard.voiceNoMatches')}
                </p>
              ) : filtered.length === 0 ? (
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] p-3.5 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]">
                  {t('wizard.voiceNoMatches')}
                </p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filtered.map((pv) => {
                    const active =
                      effectiveVoiceProvider === 'eleven_v3' &&
                      selectedPremiumVoice?.id === pv.id;
                    const previewKey = `pv:${pv.id}`;
                    const pState = voicePreviews[previewKey] ?? { status: 'idle' };
                    const hasSample = Boolean(pv.sample_ref);
                    const subtitleParts = [
                      pv.gender,
                      langDisplay(pv.language_code),
                      pv.accent.trim(),
                    ].filter(Boolean);

                    return (
                      <div
                        key={pv.id}
                        className={`p-3.5 rounded-xl border space-y-2 ${
                          active
                            ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                            : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <button
                            type="button"
                            onClick={() => {
                              if (onlyFreeCredits) {
                                onLockedPremiumVoice?.(pv);
                                return;
                              }
                              clearAllVoiceErrors();
                              onSelectVoiceProvider('eleven_v3');
                              onSelectPremiumVoice(pv);
                              if (pv.language_code && pv.language_code !== language) {
                                onLanguageChange?.(pv.language_code);
                              }
                            }}
                            className="flex-1 text-left min-w-0 min-h-[44px]"
                          >
                            <div className="flex items-center gap-1.5">
                              <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                                {pv.label}
                              </p>
                              {onlyFreeCredits && (
                                <Lock className="w-3.5 h-3.5 text-[#B8420A] dark:text-[#FF8C4C] shrink-0" />
                              )}
                            </div>
                            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">
                              {subtitleParts.join(' · ')}
                            </p>
                            {onlyFreeCredits && (
                              <p className="text-[11px] font-semibold text-[#B8420A] dark:text-[#FF8C4C] mt-0.5">
                                {t('wizard.freeLimitVoiceLocked')}
                              </p>
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={!hasSample || pState.status === 'loading'}
                            title={!hasSample ? t('wizard.voiceSampleUnavailable') : undefined}
                            onClick={() =>
                              void handlePlayVoicePreview(
                                previewKey,
                                `/api/premium-voices/${encodeURIComponent(pv.id)}/sample`,
                              )
                            }
                            className="min-h-[44px] min-w-[44px] rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-center text-[#E5540A] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] disabled:opacity-45"
                            aria-label={
                              pState.status === 'playing'
                                ? t('wizard.previewStop')
                                : t('wizard.previewVoice')
                            }
                          >
                            {pState.status === 'loading' ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : pState.status === 'playing' ? (
                              <Square className="w-3.5 h-3.5 fill-current" />
                            ) : (
                              <Play className="w-4 h-4" />
                            )}
                          </button>
                        </div>

                        {pState.status === 'error' && (
                          <div
                            role="alert"
                            className="flex items-center justify-between gap-1.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 px-2.5 py-1 text-[11px] text-red-700 dark:text-red-300"
                          >
                            <span>{t(pState.errorKey ?? 'wizard.previewErrorFailed')}</span>
                            <button
                              type="button"
                              onClick={() => clearVoiceError(previewKey)}
                              aria-label={t('common.close')}
                              className="p-1"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })()
      )}

      {showSpeedSlider && onVoiceSpeedChange && (
        <div className="pt-2">
          <FancySlider
            id={sliderId}
            label={t('wizard.speedLabel')}
            min={0.85}
            max={1.15}
            step={0.05}
            value={voiceSpeed}
            formatValue={(val) => `${val.toFixed(2)}x`}
            onChange={onVoiceSpeedChange}
          />
        </div>
      )}
    </div>
  );
};
