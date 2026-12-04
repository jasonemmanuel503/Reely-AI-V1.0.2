import React, { useEffect, useState } from 'react';
import { Bell, BellOff, BellRing, CheckCircle2, ExternalLink, LogOut, MessageCircle, Moon, Sun, Trash2 } from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import { useTheme } from '../lib/theme.ts';
import {
  disablePushNotifications,
  enablePushNotifications,
  getActivePushSubscription,
  getBrowserNotificationPermission,
  isWebNotificationSupported,
  isWebPushSupported,
  type BrowserNotificationPermission,
} from '../lib/notifications.ts';
import type { Language, UserProfile } from '../shared/types.ts';
import { LanguagePicker } from './ui/LanguagePicker.tsx';
import {
  ModalSheet,
  PrimaryButton,
  SecondaryButton,
  TextInput,
} from './ui/Primitives.tsx';

export const SettingsView: React.FC<{
  user: UserProfile;
  languages: Language[];
  onUpdated: (u: UserProfile) => void;
  onVerifyPhone: () => void;
  onSignedOut: () => void;
  onOpenAdmin: () => void;
  onOpenHelp: () => void;
}> = ({
  user,
  languages,
  onUpdated,
  onVerifyPhone,
  onSignedOut,
  onOpenAdmin,
  onOpenHelp,
}) => {
  const [theme, setTheme] = useTheme();
  const [name, setName] = useState(user.display_name);
  const [lang, setLang] = useState(user.default_reel_language);
  useEffect(() => {
    setLang(user.default_reel_language);
  }, [user.default_reel_language]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [notifPerm, setNotifPerm] = useState<BrowserNotificationPermission>(() =>
    getBrowserNotificationPermission(),
  );
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void getActivePushSubscription().then((sub) => {
      if (active) setPushSubscribed(Boolean(sub));
    });
    return () => {
      active = false;
    };
  }, []);

  const handleEnablePush = async () => {
    setPushBusy(true);
    try {
      const res = await enablePushNotifications();
      setNotifPerm(res.permission);
      const sub = await getActivePushSubscription();
      setPushSubscribed(res.subscribed || Boolean(sub));
    } finally {
      setPushBusy(false);
    }
  };

  const handleDisablePush = async () => {
    setPushBusy(true);
    try {
      await disablePushNotifications();
      setPushSubscribed(false);
    } finally {
      setPushBusy(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    try {
      const res = await apiFetch<{ user: UserProfile }>('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ display_name: name, default_reel_language: lang }),
      });
      onUpdated(res.user);
      setSaved(true);
    } finally {
      setSaving(false);
    }
  };

  const handleSignOut = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    onSignedOut();
  };

  const handleDeleteAccount = async () => {
    await apiFetch('/api/auth/account', { method: 'DELETE' });
    onSignedOut();
  };

  const notificationsSupported = isWebNotificationSupported() && isWebPushSupported();

  return (
    <div className="max-w-xl space-y-6">
      <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">{t('settings.title')}</h1>

      <form
        onSubmit={handleSave}
        className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-4"
      >
        <h2 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
          {t('settings.profileHeading')}
        </h2>

        <TextInput
          id="set-name"
          label={t('settings.displayName')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />

        <LanguagePicker
          id="set-lang"
          label={t('settings.defaultLanguage')}
          languages={languages}
          value={lang}
          onChange={setLang}
          variant="field"
        />

        <div className="pt-2 flex items-center justify-between gap-4 border-t border-[#EAE7E3] dark:border-[#2D2724]">
          <div>
            <p className="text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6]">{t('settings.phoneStatus')}</p>
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">
              {user.phone_verified
                ? `${t('settings.verified')} (${user.phone})`
                : t('settings.unverified')}
            </p>
          </div>
          {!user.phone_verified && (
            <SecondaryButton onClick={onVerifyPhone}>{t('home.verifyPhoneAction')}</SecondaryButton>
          )}
        </div>

        {saved && (
          <p className="text-xs font-medium text-[#16A34A] dark:text-[#4ADE80] flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4" />
            <span>{t('settings.savedToast')}</span>
          </p>
        )}

        <PrimaryButton type="submit" loading={saving}>
          {t('settings.saveProfile')}
        </PrimaryButton>
      </form>

      {/* Appearance Theme Switcher */}
      <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('nav.theme')}
            </h2>
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">{t('nav.themeToggle')}</p>
          </div>
        </div>
        <div
          className="grid grid-cols-2 gap-2"
          role="group"
          aria-label={t('nav.themeToggle')}
        >
          <button
            type="button"
            onClick={() => setTheme('light')}
            aria-pressed={theme === 'light'}
            className={`min-h-[44px] px-4 rounded-xl border text-sm font-semibold flex items-center justify-center gap-2 transition-colors ${
              theme === 'light'
                ? 'border-[#FF6A1A] bg-[#FFF4EC] text-[#B8420A]'
                : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
            }`}
          >
            <Sun className="w-4 h-4" />
            <span>{t('nav.themeLight')}</span>
          </button>
          <button
            type="button"
            onClick={() => setTheme('dark')}
            aria-pressed={theme === 'dark'}
            className={`min-h-[44px] px-4 rounded-xl border text-sm font-semibold flex items-center justify-center gap-2 transition-colors ${
              theme === 'dark'
                ? 'border-[#FF6A1A] bg-[#2A1810] text-[#FF8C4C]'
                : 'border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19]'
            }`}
          >
            <Moon className="w-4 h-4" />
            <span>{t('nav.themeDark')}</span>
          </button>
        </div>
      </div>

      {/* Completion notifications (PWA Web Push + foreground alerts) */}
      <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#E5540A] dark:text-[#FF8C4C] flex items-center justify-center shrink-0">
            {pushSubscribed ? <BellRing className="w-4 h-4" /> : <Bell className="w-4 h-4" />}
          </div>
          <div className="min-w-0">
            <h2 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('settings.notificationsHeading')}
            </h2>
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">{t('settings.notificationsDesc')}</p>
          </div>
        </div>

        {!notificationsSupported ? (
          <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2]">{t('settings.notificationsUnsupported')}</p>
        ) : notifPerm === 'denied' ? (
          <p className="text-xs font-medium text-[#DC2626] dark:text-[#F87171]">{t('settings.notificationsBlocked')}</p>
        ) : pushSubscribed ? (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#16A34A] dark:text-[#4ADE80]">
              <CheckCircle2 className="w-4 h-4" />
              <span>{t('settings.notificationsActive')}</span>
            </span>
            <SecondaryButton onClick={() => void handleDisablePush()} disabled={pushBusy}>
              <BellOff className="w-4 h-4" />
              <span>{t('settings.notificationsDisable')}</span>
            </SecondaryButton>
          </div>
        ) : (
          <div className="pt-1">
            <PrimaryButton onClick={() => void handleEnablePush()} loading={pushBusy}>
              <Bell className="w-4 h-4" />
              <span>{t('settings.notificationsEnable')}</span>
            </PrimaryButton>
          </div>
        )}
      </div>

      {/* Mobile links to Help & Admin */}
      <div className="p-4 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-wrap gap-3">
        <SecondaryButton onClick={onOpenHelp}>{t('nav.help')}</SecondaryButton>
        {user.role === 'admin' && (
          <SecondaryButton onClick={onOpenAdmin}>{t('nav.admin')}</SecondaryButton>
        )}
        <SecondaryButton onClick={() => void handleSignOut()}>
          <LogOut className="w-4 h-4" />
          <span>{t('nav.signOut')}</span>
        </SecondaryButton>
      </div>

      {/* Danger Zone */}
      <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
        <h2 className="font-display text-base font-semibold text-[#DC2626] dark:text-[#F87171]">
          {t('settings.dangerHeading')}
        </h2>
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('settings.dangerDesc')}</p>
        <button
          type="button"
          onClick={() => setDeleteOpen(true)}
          className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl border border-[#DC2626]/40 dark:border-[#F87171]/40 text-sm font-semibold text-[#DC2626] dark:text-[#F87171] hover:bg-[#DC2626]/5 dark:hover:bg-[#DC2626]/10"
        >
          <Trash2 className="w-4 h-4" />
          <span>{t('settings.deleteAccount')}</span>
        </button>
      </div>

      <ModalSheet
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t('settings.deleteAccount')}
      >
        <div className="space-y-4">
          <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('settings.deleteConfirmPrompt')}</p>
          <div className="flex gap-3">
            <SecondaryButton onClick={() => setDeleteOpen(false)} className="flex-1">
              {t('common.cancel')}
            </SecondaryButton>
            <button
              type="button"
              onClick={() => void handleDeleteAccount()}
              className="flex-1 min-h-[44px] rounded-xl bg-[#DC2626] text-white text-sm font-semibold"
            >
              {t('settings.deleteAccount')}
            </button>
          </div>
        </div>
      </ModalSheet>
    </div>
  );
};

export const HelpView: React.FC<{ whatsappUrl: string }> = ({ whatsappUrl }) => {
  const faqs = [
    { q: t('landing.faq1Q'), a: t('landing.faq1A') },
    { q: t('landing.faq2Q'), a: t('landing.faq2A') },
    { q: t('landing.faq3Q'), a: t('landing.faq3A') },
    { q: t('landing.faq4Q'), a: t('landing.faq4A') },
  ];

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">{t('help.title')}</h1>
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">{t('help.subtitle')}</p>
      </div>

      <div className="p-6 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-white dark:bg-[#171412] text-[#E5540A] dark:text-[#FF8C4C] flex items-center justify-center shrink-0">
            <MessageCircle className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('help.whatsappTitle')}
            </h2>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-0.5">{t('help.whatsappDesc')}</p>
          </div>
        </div>
        <a
          href={whatsappUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-[#E5540A] text-white text-sm font-semibold hover:bg-[#B8420A] whitespace-nowrap shrink-0"
        >
          <span>{t('help.whatsappButton')}</span>
          <ExternalLink className="w-4 h-4" />
        </a>
      </div>

      <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
        {faqs.map((item) => (
          <div key={item.q} className="py-4 first:pt-0 last:pb-0">
            <h3 className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">{item.q}</h3>
            <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] mt-1">{item.a}</p>
          </div>
        ))}
      </div>
    </div>
  );
};
