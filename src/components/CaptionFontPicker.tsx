import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Info } from 'lucide-react';
import { ensureCaptionFontLoaded } from '../lib/captionFonts.ts';
import { t } from '../lib/i18n.ts';
import {
  CAPTION_FONT_OPTIONS,
  normalizeCaptionFont,
  resolveCaptionFontForScript,
} from '../shared/renderSpec.ts';

export interface CaptionFontPickerProps {
  value: string;
  onChange: (font: string) => void;
  language?: string;
  label?: string;
  idPrefix?: string;
  compact?: boolean;
}

export const CaptionFontPicker: React.FC<CaptionFontPickerProps> = ({
  value,
  onChange,
  language = 'en',
  label,
  idPrefix,
  compact = false,
}) => {
  const autoId = useId();
  const groupLabelId = `${idPrefix ?? autoId}-label`;
  const normalizedValue = normalizeCaptionFont(value);

  const cardRefs = useRef<Partial<Record<string, HTMLButtonElement | null>>>({});
  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  const [, setFontRevision] = useState(0);

  const scriptInfo = useMemo(
    () =>
      resolveCaptionFontForScript({
        chosenFont: normalizedValue,
        languageCode: language,
      }),
    [normalizedValue, language],
  );

  // Load currently selected font on demand immediately
  useEffect(() => {
    let cancelled = false;
    void ensureCaptionFontLoaded(normalizedValue).then((loaded) => {
      if (!cancelled && loaded) {
        setFontRevision((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [normalizedValue]);

  // Lazy-load each font card only when it becomes visible inside the scrollable font list
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      void ensureCaptionFontLoaded(normalizedValue);
      return;
    }

    let cancelled = false;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const family = (entry.target as HTMLElement).dataset.captionFont;
          if (!family) continue;
          observer.unobserve(entry.target);
          void ensureCaptionFontLoaded(family).then((loaded) => {
            if (!cancelled && loaded) {
              setFontRevision((n) => n + 1);
            }
          });
        }
      },
      {
        root: scrollRootRef.current,
        rootMargin: '40px',
        threshold: 0.05,
      },
    );

    for (const opt of CAPTION_FONT_OPTIONS) {
      const el = cardRefs.current[opt.family];
      if (el) observer.observe(el);
    }

    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [normalizedValue]);

  const handleRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const count = CAPTION_FONT_OPTIONS.length;
    let nextIdx: number | null = null;

    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % count;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + count) % count;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = count - 1;
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      onChange(CAPTION_FONT_OPTIONS[idx].family);
      return;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      const nextFont = CAPTION_FONT_OPTIONS[nextIdx].family;
      void ensureCaptionFontLoaded(nextFont);
      onChange(nextFont);
      cardRefs.current[nextFont]?.focus();
    }
  };

  return (
    <div className="space-y-2.5 min-w-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span id={groupLabelId} className="block text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
          {label ?? t('wizard.captionFontLabel')}
        </span>
        <span className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
          {t('wizard.captionFontCountHint', { count: CAPTION_FONT_OPTIONS.length })}
        </span>
      </div>

      <div
        ref={scrollRootRef}
        role="radiogroup"
        aria-labelledby={groupLabelId}
        className={`grid gap-2 overflow-y-auto pr-1 ${
          compact
            ? 'max-h-[220px] grid-cols-2 sm:grid-cols-3'
            : 'max-h-[268px] grid-cols-1 sm:grid-cols-2 md:grid-cols-3'
        }`}
      >
        {CAPTION_FONT_OPTIONS.map((opt, idx) => {
          const selected = opt.family === normalizedValue;
          const fontStyle = {
            fontFamily: `"${opt.family}", "Noto Sans", ${opt.cssFallback}`,
          };
          return (
            <button
              key={opt.family}
              ref={(el) => {
                cardRefs.current[opt.family] = el;
              }}
              data-caption-font={opt.family}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => {
                void ensureCaptionFontLoaded(opt.family);
                onChange(opt.family);
              }}
              onKeyDown={(e) => handleRadioKeyDown(e, idx)}
              className={`relative flex flex-col justify-between gap-1 rounded-xl border px-3 py-2.5 text-left min-h-[56px] min-w-0 transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
                selected
                  ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                  : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <span
                  style={{ ...fontStyle, fontWeight: opt.defaultBoldWeight }}
                  className="text-sm sm:text-[15px] leading-tight text-[#1C1917] dark:text-[#FAF8F6] truncate"
                >
                  {opt.family}
                </span>
                {selected && (
                  <span
                    aria-hidden="true"
                    className="shrink-0 w-5 h-5 rounded-full bg-[#E5540A] text-white flex items-center justify-center"
                  >
                    <Check className="w-3 h-3 stroke-[2.5]" />
                  </span>
                )}
              </div>
              <p
                style={fontStyle}
                className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-snug truncate"
              >
                {t('wizard.captionFontSampleLine')}
              </p>
            </button>
          );
        })}
      </div>

      {scriptInfo.fellBackToNoto && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-[#F59E0B]/35 bg-[#FEF3C7]/60 dark:bg-[#3D2B10]/50 px-3 py-2 text-xs text-[#92400E] dark:text-[#FDE68A]"
        >
          <Info className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            {t('wizard.captionFontScriptFallbackNotice', {
              font: normalizedValue,
              fallbackFont: scriptInfo.effectiveFont,
              script: scriptInfo.scriptName || 'non-Latin',
            })}
          </span>
        </div>
      )}
    </div>
  );
};
