import React, { useCallback, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { placeCaretAtEnd } from '../../lib/draftPersistence.ts';
import { t } from '../../lib/i18n.ts';

export const PrimaryButton: React.FC<
  React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean }
> = ({ children, className = '', loading, disabled, ...rest }) => (
  <button
    type="button"
    disabled={disabled || loading}
    className={`inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-[#E5540A] text-white text-base font-semibold hover:bg-[#B8420A] active:scale-[0.99] transition-all disabled:opacity-50 disabled:pointer-events-none whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${className}`}
    {...rest}
  >
    {loading ? t('common.loading') : children}
  </button>
);

export const SecondaryButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({
  children,
  className = '',
  ...rest
}) => (
  <button
    type="button"
    className={`inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl bg-white dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] text-[#1C1917] dark:text-[#FAF8F6] text-sm font-semibold hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] transition-colors disabled:opacity-50 disabled:pointer-events-none whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${className}`}
    {...rest}
  >
    {children}
  </button>
);

export const GhostButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({
  children,
  className = '',
  ...rest
}) => (
  <button
    type="button"
    className={`inline-flex items-center justify-center gap-2 min-h-[44px] px-3 py-2 rounded-xl text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${className}`}
    {...rest}
  >
    {children}
  </button>
);

export const TextInput: React.FC<
  React.InputHTMLAttributes<HTMLInputElement> & { label?: string }
> = ({ label, id, className = '', ...rest }) => (
  <div className="space-y-1.5">
    {label && (
      <label htmlFor={id} className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
        {label}
      </label>
    )}
    <input
      id={id}
      className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724] text-sm text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/60 focus:outline-none focus:border-[#E5540A] dark:focus:border-[#FF6A1A] focus:ring-2 focus:ring-[#FFE4D1] dark:focus:ring-[#5C2B14] transition-shadow ${className}`}
      {...rest}
    />
  </div>
);

const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('field-sizing', 'content');

export interface TextAreaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  error?: string;
  autoGrow?: boolean;
  maxRows?: number;
  ref?: React.Ref<HTMLTextAreaElement>;
}

export const TextArea: React.FC<TextAreaProps> = ({
  label,
  id,
  error,
  autoGrow = true,
  maxRows = 8,
  rows = 2,
  className = '',
  'aria-describedby': ariaDescribedBy,
  value,
  ref,
  ...rest
}) => {
  const generatedId = useId();
  const textareaId = id ?? generatedId;
  const errorId = `${textareaId}-error`;
  const innerRef = useRef<HTMLTextAreaElement | null>(null);
  const rafRef = useRef<number | null>(null);

  const setMergedRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      innerRef.current = node;
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref && typeof ref === 'object') {
        (ref as React.MutableRefObject<HTMLTextAreaElement | null>).current = node;
      }
    },
    [ref]
  );

  const syncHeight = useCallback(() => {
    if (!autoGrow || SUPPORTS_FIELD_SIZING) return;
    const el = innerRef.current;
    if (!el) return;
    const computed = window.getComputedStyle(el);
    const lineHeight = parseFloat(computed.lineHeight) || 22;
    const paddingY =
      (parseFloat(computed.paddingTop) || 0) + (parseFloat(computed.paddingBottom) || 0);
    const borderY =
      (parseFloat(computed.borderTopWidth) || 0) + (parseFloat(computed.borderBottomWidth) || 0);
    const minHeight = Math.ceil(lineHeight * rows + paddingY + borderY);
    const maxHeight = Math.ceil(lineHeight * maxRows + paddingY + borderY);

    el.style.height = 'auto';
    const nextHeight = Math.max(minHeight, Math.min(el.scrollHeight + borderY, maxHeight));
    el.style.height = `${nextHeight}px`;
  }, [autoGrow, maxRows, rows]);

  useLayoutEffect(() => {
    syncHeight();
  }, [syncHeight, value]);

  useEffect(() => {
    const el = innerRef.current;
    if (el && el.value) {
      placeCaretAtEnd(el);
    }
  }, []);

  useEffect(() => {
    if (!autoGrow || SUPPORTS_FIELD_SIZING || typeof ResizeObserver === 'undefined') return;
    const el = innerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        syncHeight();
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [autoGrow, syncHeight]);

  const describedBy = [ariaDescribedBy, error ? errorId : undefined].filter(Boolean).join(' ') || undefined;

  return (
    <div className="space-y-1.5 min-w-0">
      {label && (
        <label htmlFor={textareaId} className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
          {label}
        </label>
      )}
      <textarea
        ref={setMergedRef}
        id={textareaId}
        rows={rows}
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={`w-full min-w-0 min-h-[68px] max-h-52 px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#120F0E] border text-base sm:text-sm leading-relaxed text-[#1C1917] dark:text-[#FAF8F6] placeholder:text-[#6B6560]/60 dark:placeholder:text-[#B0A8A2]/60 resize-none whitespace-pre-wrap break-words overflow-y-auto focus:outline-none focus:ring-2 transition-shadow ${
          autoGrow && SUPPORTS_FIELD_SIZING ? '[field-sizing:content]' : ''
        } ${
          error
            ? 'border-[#DC2626] dark:border-[#F87171] focus:border-[#DC2626] focus:ring-[#DC2626]/15'
            : 'border-[#EAE7E3] dark:border-[#2D2724] focus:border-[#E5540A] dark:focus:border-[#FF6A1A] focus:ring-[#FFE4D1] dark:focus:ring-[#5C2B14]'
        } ${className}`}
        {...rest}
      />
      {error && (
        <p id={errorId} className="text-xs font-medium text-[#DC2626] dark:text-[#F87171]">
          {error}
        </p>
      )}
    </div>
  );
};

export const SelectField: React.FC<
  React.SelectHTMLAttributes<HTMLSelectElement> & { label?: string }
> = ({ label, id, className = '', children, ...rest }) => (
  <div className="space-y-1.5">
    {label && (
      <label htmlFor={id} className="block text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">
        {label}
      </label>
    )}
    <select
      id={id}
      className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724] text-sm text-[#1C1917] dark:text-[#FAF8F6] focus:outline-none focus:border-[#E5540A] dark:focus:border-[#FF6A1A] focus:ring-2 focus:ring-[#FFE4D1] dark:focus:ring-[#5C2B14] ${className}`}
      {...rest}
    >
      {children}
    </select>
  </div>
);

export function SegmentedControl<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#FAFAF9] dark:bg-[#120F0E] border border-[#EAE7E3] dark:border-[#2D2724]">
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap shrink-0 ${
              active
                ? 'bg-white dark:bg-[#241F1C] text-[#1C1917] dark:text-[#FAF8F6] shadow-xs border border-[#EAE7E3] dark:border-[#3A322D]'
                : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export const ModalSheet: React.FC<{
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  padded?: boolean;
  closeOnBackdrop?: boolean;
  zIndexClass?: string;
}> = ({
  open,
  onClose,
  title,
  children,
  padded = true,
  closeOnBackdrop = false,
  zIndexClass = 'z-50',
}) => {
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className={`fixed inset-0 ${zIndexClass} flex items-end md:items-center justify-center bg-black/45 dark:bg-black/70 p-0 md:p-4 backdrop-blur-xs`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={closeOnBackdrop ? () => onCloseRef.current() : undefined}
    >
      <div
        onClick={closeOnBackdrop ? (e) => e.stopPropagation() : undefined}
        className="w-full md:max-w-lg rounded-t-3xl md:rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-xl max-h-[85dvh] md:max-h-[90vh] flex flex-col overflow-hidden"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 bg-white dark:bg-[#171412] border-b border-[#EAE7E3] dark:border-[#2D2724] shrink-0">
          <h3 id={titleId} className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
            {title}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] -mr-2 flex items-center justify-center rounded-xl text-[#6B6560] dark:text-[#B0A8A2] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]"
            aria-label={t('common.close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div
          className={`overflow-y-auto overscroll-contain ${
            padded
              ? 'p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))]'
              : 'pb-[env(safe-area-inset-bottom,0px)]'
          }`}
        >
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
};

export const SkeletonBox: React.FC<{ className?: string }> = ({ className = 'h-24 w-full' }) => (
  <div className={`animate-pulse rounded-2xl bg-[#EAE7E3]/70 dark:bg-[#2D2724]/80 ${className}`} />
);

export const EmptyState: React.FC<{
  icon: React.ReactNode;
  title: string;
  body: string;
  action?: React.ReactNode;
}> = ({ icon, title, body, action }) => (
  <div className="flex flex-col items-center justify-center text-center py-12 px-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724]">
    <div className="w-12 h-12 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center mb-4">
      {icon}
    </div>
    <h3 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">{title}</h3>
    <p className="mt-1.5 text-sm text-[#6B6560] dark:text-[#B0A8A2] max-w-sm">{body}</p>
    {action && <div className="mt-5">{action}</div>}
  </div>
);

export interface FancySliderProps {
  id: string;
  label?: string;
  ariaLabel?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  formatValue?: (val: number) => string;
  disabled?: boolean;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  className?: string;
  trackVariant?: 'light' | 'dark';
  showHeaderValue?: boolean;
}

export const FancySlider: React.FC<FancySliderProps> = ({
  id,
  label,
  ariaLabel,
  value,
  min = 0,
  max = 100,
  step = 1,
  unit = '%',
  formatValue,
  disabled = false,
  onChange,
  onCommit,
  className = '',
  trackVariant = 'light',
  showHeaderValue = true,
}) => {
  const [dragging, setDragging] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const changedSinceStartRef = React.useRef(false);
  const latestValueRef = React.useRef(value);
  latestValueRef.current = value;

  const span = Math.max(0.0001, max - min);
  const clamped = Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
  const pct = Math.min(100, Math.max(0, ((clamped - min) / span) * 100));
  const displayValue = formatValue ? formatValue(clamped) : `${Math.round(clamped)}${unit}`;

  // Align visual 22px thumb center with native input[type=range] thumb travel
  const thumbLeftCss = `calc(${pct.toFixed(3)}% + ${(11 - (pct / 100) * 22).toFixed(2)}px)`;

  const commitIfNeeded = () => {
    if (changedSinceStartRef.current) {
      changedSinceStartRef.current = false;
      onCommit?.(latestValueRef.current);
    }
  };

  return (
    <div className={`space-y-1.5 ${disabled ? 'opacity-50' : ''} ${className}`}>
      {label && (
        <div className="flex items-center justify-between gap-2 text-xs">
          <label htmlFor={id} className="font-medium text-[#1C1917] dark:text-[#FAF8F6]">
            {label}
          </label>
          {showHeaderValue && (
            <span className="font-mono tabular-nums text-[#6B6560] dark:text-[#B0A8A2]">{displayValue}</span>
          )}
        </div>
      )}
      <div className="relative h-7 flex items-center select-none">
        {/* Rounded track + orange gradient fill */}
        <div
          className={`relative w-full h-2.5 rounded-full overflow-hidden ${
            trackVariant === 'dark' ? 'bg-white/25' : 'bg-[#EAE7E3] dark:bg-[#2D2724]'
          }`}
        >
          <div
            className="h-full rounded-full bg-gradient-to-r from-[#FF8C42] via-[#FF6A1A] to-[#E5540A]"
            style={{ width: `${pct}%` }}
          />
        </div>

        {/* Live value bubble while dragging or keyboard focusing */}
        {(dragging || focused) && !disabled && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute bottom-full mb-1.5 -translate-x-1/2 z-20 flex flex-col items-center"
            style={{ left: thumbLeftCss }}
          >
            <span className="px-2 py-0.5 rounded-lg bg-[#1C1917] dark:bg-[#2A2420] text-white text-[11px] font-mono font-semibold tabular-nums shadow-md whitespace-nowrap border border-transparent dark:border-[#3D3530]">
              {displayValue}
            </span>
            <span className="w-2 h-2 -mt-1 rotate-45 bg-[#1C1917] dark:bg-[#2A2420]" />
          </div>
        )}

        {/* Large round thumb */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-white border-[2.5px] border-[#E5540A] shadow-md transition-transform ${
            dragging ? 'scale-110 ring-4 ring-[#FF6A1A]/25' : ''
          } ${focused && !dragging ? 'ring-4 ring-[#FF6A1A]/30' : ''}`}
          style={{ left: thumbLeftCss }}
        />

        {/* Real input[type=range] underneath for full pointer, touch, and keyboard accessibility */}
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={clamped}
          disabled={disabled}
          aria-label={ariaLabel ?? (!label ? id : undefined)}
          aria-valuetext={displayValue}
          onPointerDown={() => {
            if (!disabled) setDragging(true);
          }}
          onPointerUp={() => {
            setDragging(false);
            commitIfNeeded();
          }}
          onPointerCancel={() => {
            setDragging(false);
            commitIfNeeded();
          }}
          onTouchStart={() => {
            if (!disabled) setDragging(true);
          }}
          onTouchEnd={() => {
            setDragging(false);
            commitIfNeeded();
          }}
          onMouseUp={() => {
            setDragging(false);
            commitIfNeeded();
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setDragging(false);
            commitIfNeeded();
          }}
          onKeyUp={(e) => {
            if (
              e.key === 'ArrowLeft' ||
              e.key === 'ArrowRight' ||
              e.key === 'ArrowUp' ||
              e.key === 'ArrowDown' ||
              e.key === 'Home' ||
              e.key === 'End' ||
              e.key === 'PageUp' ||
              e.key === 'PageDown'
            ) {
              commitIfNeeded();
            }
          }}
          onChange={(e) => {
            const nextVal = Number(e.target.value);
            latestValueRef.current = nextVal;
            changedSinceStartRef.current = true;
            onChange(nextVal);
          }}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed z-10 m-0"
        />
      </div>
    </div>
  );
};
