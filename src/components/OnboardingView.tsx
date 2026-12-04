import React, { useState } from 'react';
import { Check, Moon, Sun } from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import { useTheme } from '../lib/theme.ts';
import type { Language, Niche, UserProfile } from '../shared/types.ts';
import { BrandMark } from './BrandMark.tsx';
import { PrimaryButton, SecondaryButton } from './ui/Primitives.tsx';
import { StyleCoverPreview } from './ui/StyleCoverPreview.tsx';

export const OnboardingView: React.FC<{
  languages: Language[];
  niches: Niche[];
  initialLang: string;
  onComplete: (updated: UserProfile, startCreate: boolean) => void;
}> = ({ languages, niches, initialLang, onComplete }) => {
  const [theme, , toggleTheme] = useTheme();
  const [step, setStep] = useState(1);
  const [selectedLang, setSelectedLang] = useState(initialLang || 'en');
  const [selectedNiches, setSelectedNiches] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const toggleNiche = (id: string) => {
    setSelectedNiches((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 3) return prev;
      return [...prev, id];
    });
  };

  const finish = async (startCreate: boolean) => {
    setSaving(true);
    try {
      const res = await apiFetch<{ user: UserProfile }>('/api/auth/onboarding', {
        method: 'POST',
        body: JSON.stringify({
          default_reel_language: selectedLang,
          interested_niches: selectedNiches,
          completed: true,
        }),
      });
      onComplete(res.user, startCreate);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#FAFAF9] dark:bg-transparent flex flex-col justify-center px-4 py-10">
      <div className="w-full max-w-lg mx-auto space-y-6">
        <div className="flex items-center justify-between gap-3">
          <BrandMark />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={t('nav.themeToggle')}
              title={theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')}
              className="min-h-[44px] min-w-[44px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center text-[#1C1917] dark:text-[#FAF8F6] transition-colors"
            >
              {theme === 'dark' ? <Sun className="w-4 h-4 text-[#FF8C4C]" /> : <Moon className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={() => void finish(false)}
              className="min-h-[44px] px-2 text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]"
            >
              {t('onboarding.skip')}
            </button>
          </div>
        </div>

        <div className="p-6 sm:p-8 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-6">
          <div className="flex items-center gap-2">
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className={`h-1.5 flex-1 rounded-full ${
                  n <= step ? 'bg-[#FF6A1A]' : 'bg-[#EAE7E3] dark:bg-[#2D2724]'
                }`}
              />
            ))}
          </div>

          {step === 1 && (
            <div className="space-y-4">
              <div>
                <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('onboarding.step1Title')}
                </h1>
                <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('onboarding.step1Desc')}</p>
              </div>
              <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3">
                {(languages.some((l) => l.active) ? languages.filter((l) => l.active) : languages).map((lang) => {
                  const active = selectedLang === lang.code;
                  return (
                    <button
                      key={lang.code}
                      type="button"
                      onClick={() => setSelectedLang(lang.code)}
                      className={`p-4 rounded-xl border text-left transition-all min-h-[56px] ${
                        active
                          ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                      }`}
                    >
                      <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {lang.name}
                      </p>
                      <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{lang.native_name}</p>
                    </button>
                  );
                })}
              </div>
              <div className="pt-2 flex justify-end">
                <PrimaryButton onClick={() => setStep(2)}>{t('common.next')}</PrimaryButton>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              <div>
                <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('onboarding.step2Title')}
                </h1>
                <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('onboarding.step2Desc')}</p>
              </div>
              <div className="space-y-2.5">
                {niches.map((niche, idx) => {
                  const selected = selectedNiches.includes(niche.id);
                  return (
                    <button
                      key={niche.id}
                      type="button"
                      onClick={() => toggleNiche(niche.id)}
                      className={`w-full p-3.5 rounded-xl border flex items-center justify-between gap-3 text-left transition-all min-h-[68px] ${
                        selected
                          ? 'border-[#FF6A1A] bg-[#FFF4EC] dark:bg-[#2A1810]'
                          : 'border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-12 rounded-lg overflow-hidden shrink-0 border border-[#EAE7E3] dark:border-[#2D2724]">
                          <StyleCoverPreview
                            coverUrl={niche.cover_thumb_url || niche.cover_asset_url}
                            placeholder={niche.cover_placeholder}
                            name={niche.name}
                            slug={niche.slug}
                            compact
                            fetchPriority={idx < 3 ? 'auto' : 'low'}
                          />
                        </div>
                        <div className="min-w-0">
                          <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                            {niche.name}
                          </p>
                          <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] mt-0.5 line-clamp-2">
                            {niche.description}
                          </p>
                        </div>
                      </div>
                      {selected && (
                        <span className="w-6 h-6 rounded-full bg-[#FF6A1A] text-white flex items-center justify-center shrink-0">
                          <Check className="w-3.5 h-3.5" />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              <div className="pt-2 flex justify-between">
                <SecondaryButton onClick={() => setStep(1)}>{t('common.back')}</SecondaryButton>
                <PrimaryButton onClick={() => setStep(3)}>{t('common.next')}</PrimaryButton>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-5 text-center py-4">
              <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('onboarding.step3Title')}
              </h1>
              <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('onboarding.step3Desc')}</p>
              <div className="flex flex-col sm:flex-row gap-3 pt-2">
                <SecondaryButton
                  onClick={() => void finish(false)}
                  disabled={saving}
                  className="flex-1"
                >
                  {t('onboarding.goHome')}
                </SecondaryButton>
                <PrimaryButton
                  onClick={() => void finish(true)}
                  loading={saving}
                  className="flex-1"
                >
                  {t('onboarding.startFirstReel')}
                </PrimaryButton>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
