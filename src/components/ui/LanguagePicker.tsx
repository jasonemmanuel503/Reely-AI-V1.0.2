import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Globe, Search } from 'lucide-react';
import { t } from '../../lib/i18n.ts';
import type { Language } from '../../shared/types.ts';
import { ModalSheet } from './Primitives.tsx';

export interface LanguagePickerProps {
  languages: Language[];
  value: string;
  onChange: (code: string) => void;
  variant: 'compact' | 'field';
  label?: string;
  id?: string;
  disabled?: boolean;
  closeSignal?: unknown;
}

interface PopoverPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

export const LanguagePicker: React.FC<LanguagePickerProps> = ({
  languages,
  value,
  onChange,
  variant,
  label,
  id,
  disabled = false,
  closeSignal,
}) => {
  const generatedId = useId();
  const triggerId = id ?? `${generatedId}-trigger`;
  const labelId = `${triggerId}-label`;
  const listboxId = `${triggerId}-listbox`;

  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 768px)').matches
      : false
  );
  const [popoverPos, setPopoverPos] = useState<PopoverPosition>({
    left: 8,
    width: 288,
    top: 8,
    maxHeight: 320,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const wasOpenRef = useRef(false);

  const activeLanguages = useMemo(
    () => languages.filter((l) => l.active),
    [languages]
  );

  const selectedLanguage = useMemo(
    () =>
      activeLanguages.find((l) => l.code === value) ??
      languages.find((l) => l.code === value) ??
      null,
    [activeLanguages, languages, value]
  );

  const showSearch = activeLanguages.length > 8;

  const filteredLanguages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !showSearch) return activeLanguages;
    return activeLanguages.filter(
      (l) =>
        l.name.toLowerCase().includes(q) ||
        l.native_name.toLowerCase().includes(q) ||
        l.code.toLowerCase().includes(q)
    );
  }, [activeLanguages, searchQuery, showSearch]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const closePicker = useCallback(() => {
    setOpen(false);
  }, []);

  // Close on route changes (popstate, hashchange, or explicit closeSignal)
  useEffect(() => {
    setOpen(false);
  }, [closeSignal]);

  useEffect(() => {
    const handleRouteChange = () => setOpen(false);
    window.addEventListener('popstate', handleRouteChange);
    window.addEventListener('hashchange', handleRouteChange);
    return () => {
      window.removeEventListener('popstate', handleRouteChange);
      window.removeEventListener('hashchange', handleRouteChange);
    };
  }, []);

  // Reset search & initial active option when opening; restore focus to trigger on close
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      setSearchQuery('');
      const idx = activeLanguages.findIndex((l) => l.code === value);
      setActiveIndex(idx >= 0 ? idx : 0);
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      window.requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    }
  }, [open, activeLanguages, value]);

  const initialFocusIndexRef = useRef(0);
  initialFocusIndexRef.current = useMemo(() => {
    const idx = filteredLanguages.findIndex((l) => l.code === value);
    return idx >= 0 ? idx : 0;
  }, [filteredLanguages, value]);

  // Focus initial element when opening
  useEffect(() => {
    if (!open) return;
    const rafId = window.requestAnimationFrame(() => {
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus();
      } else {
        optionRefs.current[initialFocusIndexRef.current]?.focus();
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, showSearch, isDesktop]);

  // Clamp activeIndex when search filters list
  useEffect(() => {
    if (filteredLanguages.length === 0) {
      setActiveIndex(0);
    } else if (activeIndex >= filteredLanguages.length) {
      setActiveIndex(0);
    }
  }, [filteredLanguages.length, activeIndex]);

  // Calculate fixed portal coordinates for desktop popover (opens upward if near bottom)
  const updateDesktopPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(288, Math.max(200, window.innerWidth - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUpward = spaceBelow < 260 && spaceAbove > spaceBelow;

    if (openUpward) {
      setPopoverPos({
        left,
        width,
        bottom: Math.max(margin, window.innerHeight - rect.top + 6),
        maxHeight: Math.min(320, Math.max(160, spaceAbove - 6)),
      });
    } else {
      setPopoverPos({
        left,
        width,
        top: Math.max(margin, rect.bottom + 6),
        maxHeight: Math.min(320, Math.max(160, spaceBelow - 6)),
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open || !isDesktop) return;
    updateDesktopPosition();
  }, [open, isDesktop, updateDesktopPosition]);

  useEffect(() => {
    if (!open || !isDesktop) return;
    const onResizeOrScroll = () => updateDesktopPosition();
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        popoverRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      closePicker();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePicker();
      }
    };

    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, isDesktop, updateDesktopPosition, closePicker]);

  const selectLanguage = useCallback(
    (code: string) => {
      onChange(code);
      closePicker();
    },
    [onChange, closePicker]
  );

  const focusOption = (idx: number) => {
    setActiveIndex(idx);
    const btn = optionRefs.current[idx];
    if (btn) {
      btn.focus();
      btn.scrollIntoView({ block: 'nearest' });
    }
  };

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (filteredLanguages.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusOption((activeIndex + 1) % filteredLanguages.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusOption((activeIndex - 1 + filteredLanguages.length) % filteredLanguages.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusOption(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusOption(filteredLanguages.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      const target = filteredLanguages[activeIndex];
      if (target) {
        e.preventDefault();
        selectLanguage(target.code);
      }
    }
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
    }
  };

  const renderOptionsList = () => (
    <div className="flex flex-col">
      {showSearch && (
        <div className="p-2.5 border-b border-[#EAE7E3] dark:border-[#2D2724] sticky top-0 bg-white dark:bg-[#171412] z-10">
          <div className="relative">
            <Search
              className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && filteredLanguages.length > 0) {
                  e.preventDefault();
                  focusOption(0);
                } else if (e.key === 'Enter' && filteredLanguages.length === 1) {
                  e.preventDefault();
                  selectLanguage(filteredLanguages[0].code);
                }
              }}
              placeholder={t('nav.searchLanguages')}
              aria-label={t('nav.searchLanguages')}
              className="w-full min-h-[40px] pl-9 pr-3 py-1.5 rounded-xl bg-[#FAFAF9] dark:bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724] text-sm text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/60 focus:outline-none focus:border-[#E5540A] dark:focus:border-[#FF6A1A] focus:ring-2 focus:ring-[#FFE4D1] dark:focus:ring-[#5C2B14]"
            />
          </div>
        </div>
      )}

      <div
        id={listboxId}
        role="listbox"
        aria-label={label || t('nav.chooseReelLanguage')}
        onKeyDown={handleListKeyDown}
        className="p-1.5 space-y-1"
      >
        {filteredLanguages.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-[#6B6560] dark:text-[#B0A8A2]">
            {t('nav.noLanguagesFound')}
          </div>
        ) : (
          filteredLanguages.map((lang, idx) => {
            const isSelected = lang.code === value;
            const isRovingFocus = idx === activeIndex;
            return (
              <button
                key={lang.code}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                tabIndex={isRovingFocus ? 0 : -1}
                onFocus={() => setActiveIndex(idx)}
                onClick={() => selectLanguage(lang.code)}
                className={`w-full min-h-[48px] px-3 py-2 rounded-xl text-left flex items-center justify-between gap-3 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
                  isSelected
                    ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C]'
                    : 'text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold leading-snug truncate">{lang.name}</div>
                  <div
                    className={`text-xs leading-snug truncate ${
                      isSelected
                        ? 'text-[#B8420A]/80 dark:text-[#FF8C4C]/80'
                        : 'text-[#6B6560] dark:text-[#B0A8A2]'
                    }`}
                  >
                    {lang.native_name}
                  </div>
                </div>
                {isSelected && (
                  <Check
                    className="w-4 h-4 text-[#E5540A] dark:text-[#FF6A1A] shrink-0"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );

  const compactDisplay =
    selectedLanguage?.native_name || selectedLanguage?.name || value.toUpperCase();
  const compactAbbr = (selectedLanguage?.code || value).trim().toUpperCase();
  const fieldDisplay = selectedLanguage
    ? `${selectedLanguage.name} (${selectedLanguage.native_name})`
    : value;

  return (
    <div className={variant === 'field' ? 'space-y-1.5 min-w-0' : 'min-w-0'}>
      {label && (
        <label
          id={labelId}
          htmlFor={triggerId}
          className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]"
        >
          {label}
        </label>
      )}

      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-labelledby={label ? `${labelId} ${triggerId}-value` : undefined}
        aria-label={!label ? `${t('nav.reelLanguage')}: ${fieldDisplay}` : undefined}
        title={fieldDisplay}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
        className={
          variant === 'compact'
            ? `w-full min-h-[40px] px-2.5 py-2 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] flex items-center justify-between gap-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] disabled:opacity-50 disabled:pointer-events-none ${
                open
                  ? 'border-[#E5540A] dark:border-[#FF6A1A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                  : 'border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
              }`
            : `w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#120F0E] border text-sm text-[#1C1917] dark:text-[#FAF8F6] flex items-center justify-between gap-2 text-left transition-colors focus:outline-none focus:border-[#E5540A] dark:focus:border-[#FF6A1A] focus:ring-2 focus:ring-[#FFE4D1] dark:focus:ring-[#5C2B14] disabled:opacity-50 disabled:pointer-events-none ${
                open
                  ? 'border-[#E5540A] dark:border-[#FF6A1A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]'
                  : 'border-[#EAE7E3] dark:border-[#2D2724] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
              }`
        }
      >
        {variant === 'compact' ? (
          <span id={`${triggerId}-value`} className="flex items-center gap-1.5 min-w-0">
            <Globe
              className="w-3.5 h-3.5 text-[#E5540A] dark:text-[#FF8C4C] shrink-0"
              aria-hidden="true"
            />
            <span className="hidden min-[340px]:inline truncate">{compactDisplay}</span>
            <span className="min-[340px]:hidden truncate">{compactAbbr}</span>
          </span>
        ) : (
          <span id={`${triggerId}-value`} className="truncate">{fieldDisplay}</span>
        )}
        <ChevronDown
          className={`w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        />
      </button>

      {!isDesktop && (
        <ModalSheet
          open={open}
          onClose={closePicker}
          title={t('nav.chooseReelLanguage')}
          padded={false}
          closeOnBackdrop
          zIndexClass="z-[60]"
        >
          {renderOptionsList()}
        </ModalSheet>
      )}

      {isDesktop &&
        open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            style={{
              position: 'fixed',
              left: `${popoverPos.left}px`,
              width: `${popoverPos.width}px`,
              top: popoverPos.top !== undefined ? `${popoverPos.top}px` : undefined,
              bottom: popoverPos.bottom !== undefined ? `${popoverPos.bottom}px` : undefined,
              maxHeight: `${popoverPos.maxHeight}px`,
            }}
            className="z-[60] w-72 max-h-80 overflow-y-auto overscroll-contain rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-xl"
          >
            {renderOptionsList()}
          </div>,
          document.body
        )}
    </div>
  );
};
