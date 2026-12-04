import React, { useState } from 'react';
import { Download, WifiOff, X } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus.ts';
import { usePWAInstall } from '../hooks/usePWAInstall.ts';
import { t } from '../lib/i18n.ts';

export const PWAInstallButton: React.FC<{ variant?: 'ghost' | 'outline' }> = ({ variant = 'outline' }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIosGuide, setShowIosGuide] = useState(false);

  if (isInstalled) return null;

  if (!isInstallable && !isIOS) return null;

  const btnClasses =
    variant === 'ghost'
      ? 'inline-flex items-center gap-2 px-3 py-2 min-h-[44px] rounded-xl text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] transition-colors whitespace-nowrap shrink-0'
      : 'inline-flex items-center gap-2 px-3.5 py-2 min-h-[44px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] transition-colors whitespace-nowrap shrink-0';

  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (isInstallable) {
            void install();
          } else {
            setShowIosGuide(true);
          }
        }}
        className={btnClasses}
      >
        <Download className="w-4 h-4 text-[#E5540A] dark:text-[#FF8C4C]" />
        <span>{t('common.installApp')}</span>
      </button>

      {showIosGuide && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#171412] p-6 border border-[#EAE7E3] dark:border-[#2D2724] shadow-lg">
            <div className="flex items-start justify-between gap-3">
              <h3 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('common.installIosTitle')}
              </h3>
              <button
                type="button"
                onClick={() => setShowIosGuide(false)}
                className="min-h-[44px] min-w-[44px] -mt-2 -mr-2 flex items-center justify-center rounded-xl text-[#6B6560] dark:text-[#B0A8A2] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]"
                aria-label={t('common.close')}
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <ol className="mt-4 space-y-2.5 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
              <li>1. {t('common.installIosStep1')}</li>
              <li>2. {t('common.installIosStep2')}</li>
            </ol>
            <button
              type="button"
              onClick={() => setShowIosGuide(false)}
              className="mt-6 w-full min-h-[44px] rounded-xl bg-[#E5540A] text-white text-sm font-semibold hover:bg-[#B8420A] transition-colors"
            >
              {t('common.close')}
            </button>
          </div>
        </div>
      )}
    </>
  );
};

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;
  return (
    <div className="fixed bottom-20 md:bottom-4 left-4 right-4 md:left-auto md:right-4 z-50 flex items-center gap-2.5 rounded-xl bg-[#1C1917] dark:bg-[#241F1C] dark:border dark:border-[#3A332F] px-4 py-2.5 text-xs font-medium text-white shadow-lg">
      <WifiOff className="w-4 h-4 text-[#FFB27A] shrink-0" />
      <span>{t('common.offlineBanner')}</span>
    </div>
  );
};
