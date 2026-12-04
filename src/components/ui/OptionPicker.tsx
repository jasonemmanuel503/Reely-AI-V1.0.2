import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, X } from 'lucide-react';
import { t } from '../../lib/i18n.ts';

export interface OptionPickerOption<T extends string> {
  value: T;
  label: string;
  description: string;
  icon: React.ReactNode;
  hintClassName?: string;
}

export const OptionPickerTrigger: React.FC<{
  id: string;
  label: string;
  valueLabel: string;
  icon?: React.ReactNode;
  open: boolean;
  controlsId?: string;
  dirty?: boolean;
  onOpen: (triggerEl: HTMLButtonElement) => void;
}> = ({ id, label, valueLabel, icon, open, controlsId, dirty = false, onOpen }) => {
  const labelId = `${id}-label`;

  return (
    <div className="space-y-1.5 min-w-0">
      <label id={labelId} htmlFor={id} className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
        {label}
      </label>
      <button
        id={id}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? controlsId : undefined}
        aria-labelledby={`${labelId} ${id}-value`}
        onClick={(e) => onOpen(e.currentTarget)}
        className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#120F0E] border text-sm text-[#1C1917] dark:text-[#FAF8F6] flex items-center justify-between gap-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
          open || dirty
            ? 'border-[#E5540A] dark:border-[#FF6A1A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
            : 'border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
        }`}
      >
        <span className="flex items-center gap-2 min-w-0">
          {icon && (
            <span className="text-[#E5540A] dark:text-[#FF8C4C] shrink-0" aria-hidden="true">
              {icon}
            </span>
          )}
          <span id={`${id}-value`} className="truncate font-medium">
            {valueLabel}
          </span>
        </span>
        <ChevronDown
          className={`w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        />
      </button>
    </div>
  );
};

export function OptionPickerOverlay<T extends string>({
  open,
  title,
  dialogId,
  options,
  selectedValue,
  returnFocusTo,
  onSelect,
  onClose,
}: {
  open: boolean;
  title: string;
  dialogId?: string;
  options: Array<OptionPickerOption<T>>;
  selectedValue: T | null;
  returnFocusTo: HTMLElement | null;
  onSelect: (value: T) => void;
  onClose: () => void;
}) {
  const generatedTitleId = useId();
  const titleId = `${generatedTitleId}-title`;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [entered, setEntered] = useState(false);
  const [animating, setAnimating] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const selectedIndex = options.findIndex((o) => o.value === selectedValue);

  // Sync activeIndex and animate entrance on open
  useEffect(() => {
    if (!open) {
      setEntered(false);
      setAnimating(false);
      return;
    }

    const initialIdx = selectedIndex >= 0 ? selectedIndex : 0;
    setActiveIndex(initialIdx);
    setAnimating(true);

    const rafId = window.requestAnimationFrame(() => {
      setEntered(true);
    });
    const doneTimer = window.setTimeout(() => {
      setAnimating(false);
    }, 240);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(doneTimer);
    };
  }, [open, selectedIndex]);

  // Body scroll lock (iOS-safe) and focus restoration
  useEffect(() => {
    if (!open) return;

    const prevOverflow = document.body.style.overflow;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevPosition = document.body.style.position;
    const prevTop = document.body.style.top;
    const prevWidth = document.body.style.width;
    const scrollY = window.scrollY;

    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.width = '100%';

    return () => {
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevOverflow;
      document.body.style.position = prevPosition;
      document.body.style.top = prevTop;
      document.body.style.width = prevWidth;
      window.scrollTo(0, scrollY);

      if (returnFocusTo && typeof returnFocusTo.focus === 'function') {
        window.requestAnimationFrame(() => {
          returnFocusTo.focus();
        });
      }
    };
  }, [open, returnFocusTo]);

  // Focus selected option on mount
  useEffect(() => {
    if (!open) return;
    const initialIdx = selectedIndex >= 0 ? selectedIndex : 0;
    const rafId = window.requestAnimationFrame(() => {
      const target = optionRefs.current[initialIdx] ?? closeBtnRef.current;
      target?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, selectedIndex]);

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  // Escape & focus trap
  useEffect(() => {
    if (!open) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }

      if (e.key === 'Tab') {
        const panel = panelRef.current;
        if (!panel) return;
        const focusables = Array.from(
          panel.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (e.shiftKey) {
          if (!active || active === first || !panel.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (!active || active === last || !panel.contains(active)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, handleClose]);

  const handleListboxKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (options.length === 0) return;

    let nextIdx: number | null = null;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      nextIdx = (activeIndex + 1) % options.length;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      nextIdx = (activeIndex - 1 + options.length) % options.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = options.length - 1;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      setActiveIndex(nextIdx);
      optionRefs.current[nextIdx]?.focus();
      optionRefs.current[nextIdx]?.scrollIntoView({ block: 'nearest' });
    }
  };

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center p-0 md:p-4"
      role="presentation"
    >
      {/* Backdrop */}
      <div
        aria-hidden="true"
        onClick={handleClose}
        className={`fixed inset-0 bg-black/45 transition-opacity duration-200 ${
          entered ? 'opacity-100' : 'opacity-0'
        }`}
      />

      {/* Responsive surface: bottom sheet < md, centered dialog >= md */}
      <div
        ref={panelRef}
        id={dialogId}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`relative z-10 w-full md:max-w-md bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-2xl rounded-t-3xl md:rounded-2xl max-h-[85dvh] md:max-h-[80dvh] flex flex-col overflow-hidden transition-[transform,opacity] duration-200 ease-out ${
          animating ? 'will-change-transform' : ''
        } ${
          entered
            ? 'opacity-100 translate-y-0 md:scale-100'
            : 'opacity-0 translate-y-6 md:translate-y-2 md:scale-[0.98]'
        }`}
      >
        {/* Mobile bottom-sheet handle bar */}
        <div className="md:hidden pt-2.5 pb-1 flex justify-center shrink-0" aria-hidden="true">
          <span className="w-10 h-1 rounded-full bg-[#D6D3CE] dark:bg-[#3A322D]" />
        </div>

        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 md:py-4 border-b border-[#EAE7E3] dark:border-[#2D2724] shrink-0">
          <h3 id={titleId} className="font-display text-base sm:text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
            {title}
          </h3>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={handleClose}
            aria-label={t('common.close')}
            className="min-h-[44px] min-w-[44px] -mr-2 flex items-center justify-center rounded-xl text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A]"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable options list */}
        <div
          role="listbox"
          aria-labelledby={titleId}
          onKeyDown={handleListboxKeyDown}
          className="flex-1 overflow-y-auto overscroll-contain p-3 sm:p-4 pb-[max(env(safe-area-inset-bottom,0px),16px)] space-y-2"
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === selectedValue;
            const isRovingFocus = idx === activeIndex;
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                tabIndex={isRovingFocus ? 0 : -1}
                onFocus={() => setActiveIndex(idx)}
                onClick={() => {
                  onSelect(opt.value);
                  onClose();
                }}
                className={`group w-full min-h-[54px] p-3 rounded-xl border text-left flex items-center gap-3 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
                  isSelected
                    ? 'border-[#E5540A] dark:border-[#FF6A1A] bg-[#FFF4EC]/75 dark:bg-[#2A1810]'
                    : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FAFAF9] dark:hover:bg-[#25201D]'
                }`}
              >
                <div
                  className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 transition-transform duration-200 ${
                    opt.hintClassName ?? ''
                  } ${
                    isSelected
                      ? 'bg-[#E5540A] border-[#E5540A] text-white'
                      : 'bg-[#FAFAF9] dark:bg-[#120F0E] border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2] group-hover:text-[#E5540A] dark:group-hover:text-[#FF8C4C]'
                  }`}
                  aria-hidden="true"
                >
                  {opt.icon}
                </div>

                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] leading-snug">
                    {opt.label}
                  </div>
                  <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] leading-snug mt-0.5 break-words">
                    {opt.description}
                  </p>
                </div>

                {isSelected && (
                  <span
                    className="w-6 h-6 rounded-full bg-[#E5540A] text-white flex items-center justify-center shrink-0"
                    aria-hidden="true"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>,
    document.body
  );
}
