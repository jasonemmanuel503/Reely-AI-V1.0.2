import React from 'react';
import { Sparkles, X } from 'lucide-react';
import { t } from '../lib/i18n';
import type { UpgradeReason } from '../shared/types';

interface UpgradePromptModalProps {
  open: boolean;
  reason: UpgradeReason | null;
  neededCredits?: number;
  availableCredits?: number;
  busy?: boolean;
  onConfirmUpgrade: () => void;
  onClose: () => void;
}

export function UpgradePromptModal({
  open,
  reason,
  neededCredits,
  availableCredits,
  busy = false,
  onConfirmUpgrade,
  onClose,
}: UpgradePromptModalProps) {
  if (!open || !reason) return null;

  let bodyText = t('upgrade.insufficientCreditsBody', {
    needed: neededCredits ?? 0,
    available: availableCredits ?? 0,
  });

  if (reason === 'premium_voice') {
    bodyText = t('upgrade.premiumVoiceBody');
  } else if (reason === 'length_tier') {
    bodyText = t('upgrade.lengthTierBody');
  } else if (reason === 'regenerate_scene' || reason === 'regenerate_voice') {
    bodyText = t('upgrade.regenerateBody');
  } else if (reason === 'regenerate_lipsync') {
    bodyText = t('upgrade.regenerateLipSyncBody');
  } else if (reason === 'regenerate_video_clip') {
    bodyText = t('upgrade.regenerateVideoClipBody', {
      needed: neededCredits ?? 0,
      available: availableCredits ?? 0,
    });
  } else if (reason === 'regenerate_video_scene') {
    bodyText = t('upgrade.regenerateVideoSceneBody', {
      needed: neededCredits ?? 0,
      available: availableCredits ?? 0,
    });
  } else if (reason === 'video_insufficient') {
    bodyText = t('upgrade.videoInsufficientBody', {
      needed: neededCredits ?? 0,
      available: availableCredits ?? 0,
    });
  } else if (reason === 'enhance_prompt_cap') {
    bodyText = t('upgrade.enhancePromptCapBody');
  } else if (reason === 'render_video') {
    bodyText = t('upgrade.renderVideoBody');
  } else if (reason === 'sfx_addon' || reason === 'ugc_sfx_addon') {
    bodyText = t('upgrade.sfxAddonBody');
  } else if (reason === 'ugc_paid_only') {
    bodyText = t('upgrade.ugcPaidOnlyBody');
  } else if (reason === 'ugc_insufficient') {
    bodyText = t('upgrade.ugcInsufficientBody', {
      needed: neededCredits ?? 0,
      available: availableCredits ?? 0,
    });
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-md rounded-3xl border border-[#E7E2DA] dark:border-[#2D2724] bg-white dark:bg-[#171412] p-6 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[#FFF1E6] dark:bg-[#2A1810] text-[#FF6A1A]">
              <Sparkles className="h-5 w-5" />
            </div>
            <h2 className="text-lg font-bold text-[#111111] dark:text-[#FAF8F6]">{t('upgrade.modalTitle')}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-1.5 text-[#78716C] dark:text-[#B0A8A2] hover:bg-[#F5F2EC] dark:hover:bg-[#1F1B18] hover:text-[#111111] dark:hover:text-[#FAF8F6]"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="text-sm leading-relaxed text-[#57534E] dark:text-[#D6CFC9]">{bodyText}</p>

        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-xl border border-[#E7E2DA] dark:border-[#2D2724] px-4 py-2.5 text-sm font-semibold text-[#57534E] dark:text-[#D6CFC9] hover:bg-[#FAF7F2] dark:hover:bg-[#1F1B18] disabled:opacity-50"
          >
            {t('upgrade.stayHere')}
          </button>
          <button
            type="button"
            onClick={onConfirmUpgrade}
            disabled={busy}
            className="rounded-xl bg-[#FF6A1A] px-5 py-2.5 text-sm font-bold text-white hover:bg-[#E55A0F] disabled:opacity-60 transition-colors"
          >
            {t('upgrade.ctaButton')}
          </button>
        </div>
      </div>
    </div>
  );
}
