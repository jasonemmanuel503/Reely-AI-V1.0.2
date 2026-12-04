import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle2, RotateCw, X } from 'lucide-react';
import { t } from '../../lib/i18n.ts';

export interface ToastData {
  id: number;
  type: 'ok' | 'err';
  text: string;
  actionLabel?: string;
  onAction?: () => void;
}

export const Toast: React.FC<{
  toast: ToastData | null;
  onDismiss: () => void;
  hasStickyBar?: boolean;
}> = ({ toast, onDismiss, hasStickyBar = false }) => {
  const [entered, setEntered] = useState(false);

  useEffect(() => {
    if (!toast) {
      setEntered(false);
      return;
    }

    const rafId = window.requestAnimationFrame(() => {
      setEntered(true);
    });

    const duration = toast.type === 'err' ? 8000 : 4000;
    const timer = window.setTimeout(() => {
      onDismiss();
    }, duration);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
    };
  }, [toast, onDismiss]);

  if (!toast || typeof document === 'undefined') return null;

  const isError = toast.type === 'err';
  const bottomClass = hasStickyBar
    ? 'bottom-[calc(9.5rem+env(safe-area-inset-bottom,0px))] md:bottom-[5.75rem]'
    : 'bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] md:bottom-6';

  return createPortal(
    <div
      className={`fixed inset-x-4 md:inset-x-auto md:right-6 z-50 flex justify-center md:justify-end pointer-events-none ${bottomClass}`}
    >
      <div
        role={isError ? 'alert' : 'status'}
        aria-live={isError ? 'assertive' : 'polite'}
        className={`pointer-events-auto w-full max-w-md rounded-2xl border shadow-lg px-4 py-3 flex items-center gap-3 transition-[transform,opacity] duration-200 ease-out ${
          entered ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
        } ${
          isError
            ? 'bg-white dark:bg-[#231615] border-[#DC2626]/35 dark:border-[#F87171]/40 text-[#1C1917] dark:text-[#FAF8F6]'
            : 'bg-[#1C1917] dark:bg-[#26201D] border-[#1C1917] dark:border-[#3A322D] text-white'
        }`}
      >
        {isError ? (
          <AlertCircle className="w-5 h-5 text-[#DC2626] dark:text-[#F87171] shrink-0" aria-hidden="true" />
        ) : (
          <CheckCircle2 className="w-5 h-5 text-[#4ADE80] shrink-0" aria-hidden="true" />
        )}

        <p className="flex-1 min-w-0 text-sm font-medium leading-snug break-words">{toast.text}</p>

        {toast.actionLabel && toast.onAction && (
          <button
            type="button"
            onClick={() => {
              toast.onAction?.();
            }}
            className={`inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1 rounded-lg text-xs font-semibold shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
              isError
                ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] border border-[#FFB27A] dark:border-[#8A3D19] hover:bg-[#FFE4D1] dark:hover:bg-[#3D2114]'
                : 'bg-white/15 text-white hover:bg-white/25'
            }`}
          >
            <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{toast.actionLabel}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onDismiss}
          aria-label={t('common.dismiss')}
          className={`min-h-[36px] min-w-[36px] -mr-1.5 rounded-lg flex items-center justify-center shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5540A] ${
            isError
              ? 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#2D2724]'
              : 'text-white/75 hover:text-white hover:bg-white/10'
          }`}
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
    </div>,
    document.body
  );
};
