import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  BarChart3,
  Bell,
  BookOpen,
  CheckCheck,
  CreditCard,
  Flag,
  FolderKanban,
  HelpCircle,
  History,
  Home,
  Megaphone,
  Menu,
  Moon,
  Palette,
  Plus,
  Receipt,
  Settings,
  Shield,
  Sliders,
  Sun,
  User,
  Users,
  Video,
  Volume2,
  X,
} from 'lucide-react';
import { t } from '../lib/i18n.ts';
import { ADMIN_TABS, type AdminTab } from '../lib/router.ts';
import { useTheme } from '../lib/theme.ts';
import type { CreditBalance, Language, NotificationItem, UserProfile } from '../shared/types.ts';
import { ADMIN_TAB_LABEL_KEYS } from './AdminConsoleView.tsx';
import { AvatarSpeakIcon } from './ui/AvatarSpeakIcon.tsx';
import { LanguagePicker } from './ui/LanguagePicker.tsx';
import { BrandMark } from './BrandMark.tsx';
import { PWAInstallButton } from './PWAInstallButton.tsx';

export type AppRoute =
  | 'home'
  | 'library'
  | 'create'
  | 'video'
  | 'avatar'
  | 'ugc'
  | 'credits'
  | 'profile'
  | 'help'
  | 'admin'
  | 'reel'
  | 'progress';

const ADMIN_TAB_ICONS: Record<AdminTab, React.ReactNode> = {
  overview: <BarChart3 className="w-4 h-4 shrink-0" />,
  users: <Users className="w-4 h-4 shrink-0" />,
  payments: <Receipt className="w-4 h-4 shrink-0" />,
  pricing: <Sliders className="w-4 h-4 shrink-0" />,
  recipes: <BookOpen className="w-4 h-4 shrink-0" />,
  styles: <Palette className="w-4 h-4 shrink-0" />,
  voices: <Volume2 className="w-4 h-4 shrink-0" />,
  jobs: <Activity className="w-4 h-4 shrink-0" />,
  reports: <Flag className="w-4 h-4 shrink-0" />,
  settings: <Settings className="w-4 h-4 shrink-0" />,
  audit: <History className="w-4 h-4 shrink-0" />,
};

export const AppShell: React.FC<{
  route: AppRoute;
  onNavigate: (route: AppRoute) => void;
  user: UserProfile;
  balance: CreditBalance;
  isAdmin?: boolean;
  adminTab?: AdminTab;
  onSelectAdminTab?: (tab: AdminTab) => void;
  languages?: Language[];
  activeLanguage?: string;
  onChangeLanguage?: (code: string) => void;
  unreadCount?: number;
  unseenProjectsCount?: number;
  notifications?: NotificationItem[];
  onMarkAllNotificationsRead?: () => void;
  onOpenNotificationProject?: (projectId: string) => void;
  videoEnabled?: boolean;
  ugcAccessible?: boolean;
  children: React.ReactNode;
}> = ({
  route,
  onNavigate,
  user,
  balance,
  isAdmin,
  adminTab = 'overview',
  onSelectAdminTab,
  languages = [],
  activeLanguage = 'en',
  onChangeLanguage,
  unreadCount = 0,
  unseenProjectsCount = 0,
  notifications = [],
  onMarkAllNotificationsRead,
  onOpenNotificationProject,
  videoEnabled = false,
  ugcAccessible = false,
  children,
}) => {
  const [theme, setTheme] = useTheme();
  const [notifOpen, setNotifOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const notifBoxRef = useRef<HTMLDivElement | null>(null);
  const mobileNotifDialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!notifOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inDesktopBox = notifBoxRef.current?.contains(target) ?? false;
      const inMobileModal = mobileNotifDialogRef.current?.contains(target) ?? false;
      if (!inDesktopBox && !inMobileModal) {
        setNotifOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNotifOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [notifOpen]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileMenuOpen]);

  const showAdminNav = isAdmin ?? user.role === 'admin';

  const navItems: Array<{ id: AppRoute; label: string; icon: React.ReactNode; isNew?: boolean }> = [
    { id: 'home', label: t('nav.home'), icon: <Home className="w-4 h-4" /> },
    { id: 'library', label: t('nav.library'), icon: <FolderKanban className="w-4 h-4" /> },
    { id: 'create', label: t('nav.create'), icon: <Plus className="w-4 h-4" /> },
    ...(videoEnabled
      ? [{ id: 'video' as AppRoute, label: t('nav.video'), icon: <Video className="w-4 h-4" />, isNew: true }]
      : []),
    { id: 'avatar', label: t('nav.avatarStudio'), icon: <AvatarSpeakIcon className="w-4 h-4" />, isNew: true },
    ...(ugcAccessible
      ? [{ id: 'ugc' as AppRoute, label: t('nav.ugc'), icon: <Megaphone className="w-4 h-4" />, isNew: true }]
      : []),
    { id: 'credits', label: t('nav.credits'), icon: <CreditCard className="w-4 h-4" /> },
    { id: 'profile', label: t('nav.profile'), icon: <User className="w-4 h-4" /> },
    { id: 'help', label: t('nav.help'), icon: <HelpCircle className="w-4 h-4" /> },
    ...(showAdminNav
      ? [{ id: 'admin' as AppRoute, label: t('nav.admin'), icon: <Shield className="w-4 h-4" /> }]
      : []),
  ];

  const availableLanguages = languages.filter((l) => l.active);
  const isWizard = route === 'create';

  const renderNotificationsList = () =>
    notifications.length === 0 ? (
      <div className="p-6 text-center text-xs text-[#6B6560] dark:text-[#B0A8A2]">
        {t('notifications.empty')}
      </div>
    ) : (
      <div className="divide-y divide-[#EAE7E3] dark:divide-[#2D2724]">
        {notifications.map((item) => {
          const unread = !item.read_at;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setNotifOpen(false);
                if (item.project_id && onOpenNotificationProject) {
                  onOpenNotificationProject(item.project_id);
                }
              }}
              className={`w-full text-left px-4 py-3.5 hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] transition-colors flex items-start gap-2.5 ${
                unread ? 'bg-[#FFF4EC]/40 dark:bg-[#2A1810]/60' : ''
              }`}
            >
              <span
                className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${
                  unread ? 'bg-[#E5540A]' : 'bg-transparent'
                }`}
              />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                  {item.title}
                </p>
                <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] line-clamp-2">{item.body}</p>
              </div>
            </button>
          );
        })}
      </div>
    );

  const renderThemeSwitcher = () => (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-[#6B6560] dark:text-[#B0A8A2]">
        {theme === 'dark' ? (
          <Moon className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <Sun className="w-3.5 h-3.5 shrink-0" />
        )}
        <span>{t('nav.theme')}</span>
      </div>
      <div
        className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]"
        role="group"
        aria-label={t('nav.themeToggle')}
      >
        <button
          type="button"
          onClick={() => setTheme('light')}
          aria-pressed={theme === 'light'}
          className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
            theme === 'light'
              ? 'bg-white text-[#1C1917] shadow-xs border border-[#EAE7E3]'
              : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]'
          }`}
        >
          <Sun className="w-3.5 h-3.5" />
          <span>{t('nav.themeLight')}</span>
        </button>
        <button
          type="button"
          onClick={() => setTheme('dark')}
          aria-pressed={theme === 'dark'}
          className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
            theme === 'dark'
              ? 'bg-[#2A1810] text-[#FF8C4C] shadow-xs border border-[#8A3D19]'
              : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]'
          }`}
        >
          <Moon className="w-3.5 h-3.5" />
          <span>{t('nav.themeDark')}</span>
        </button>
      </div>
    </div>
  );

  if (route === 'admin') {
    return (
      <div className="min-h-screen bg-[#FAFAF9] dark:bg-transparent text-[#1C1917] dark:text-[#FAF8F6] flex">
        {/* Distinct Admin Left Rail (Desktop) */}
        <aside className="hidden lg:flex lg:w-[240px] lg:flex-col lg:fixed lg:inset-y-0 bg-white dark:bg-[#171412] border-r border-[#EAE7E3] dark:border-[#2D2724] z-30">
          <div className="px-4 py-3.5 border-b border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <BrandMark />
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[10px] font-bold uppercase tracking-wider text-[#B8420A] dark:text-[#FF8C4C] shrink-0">
                <Shield className="w-3 h-3" />
                <span>{t('admin.shellBadge')}</span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('home')}
              className="w-full min-h-[44px] px-3 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] flex items-center gap-2 text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] transition-colors"
            >
              <ArrowLeft className="w-4 h-4 text-[#E5540A] shrink-0" />
              <span>{t('admin.backToApp')}</span>
            </button>
          </div>

          <nav aria-label={t('admin.navAriaLabel')} className="flex-1 p-3 space-y-1 overflow-y-auto">
            {ADMIN_TABS.map((tb) => {
              const active = adminTab === tb;
              return (
                <button
                  key={tb}
                  type="button"
                  onClick={() => onSelectAdminTab?.(tb)}
                  aria-current={active ? 'page' : undefined}
                  className={`w-full min-h-[44px] px-3.5 rounded-xl flex items-center gap-3 text-sm font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] font-semibold'
                      : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]'
                  }`}
                >
                  {ADMIN_TAB_ICONS[tb]}
                  <span className="truncate">{t(ADMIN_TAB_LABEL_KEYS[tb])}</span>
                </button>
              );
            })}
          </nav>

          <div className="p-3.5 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
            {renderThemeSwitcher()}
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">{user.email}</p>
          </div>
        </aside>

        {/* Admin Main Column */}
        <div className="flex-1 lg:pl-[240px] flex flex-col min-w-0">
          <header className="sticky top-0 z-20 h-14 lg:h-16 bg-white/95 dark:bg-[#141110]/90 backdrop-blur-md border-b border-[#EAE7E3] dark:border-[#2D2724] px-3 sm:px-4 lg:px-8 flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 min-w-0 lg:hidden">
              <button
                type="button"
                onClick={() => onNavigate('home')}
                className="min-h-[44px] px-2.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] inline-flex items-center gap-1.5 text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] shrink-0"
              >
                <ArrowLeft className="w-4 h-4 text-[#E5540A]" />
                <span>{t('admin.backToApp')}</span>
              </button>
              <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-[11px] font-bold text-[#B8420A] dark:text-[#FF8C4C] truncate">
                <Shield className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{t('admin.shellBadge')}</span>
              </span>
            </div>

            <div className="hidden lg:flex items-center gap-2.5 min-w-0">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs font-bold text-[#B8420A] dark:text-[#FF8C4C] shrink-0">
                <Shield className="w-3.5 h-3.5" />
                <span>{t('admin.shellBadge')}</span>
              </span>
              <span className="text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] truncate">
                {t(ADMIN_TAB_LABEL_KEYS[adminTab])}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                aria-label={t('nav.themeToggle')}
                title={t('nav.themeToggle')}
                className="lg:hidden min-h-[44px] min-w-[44px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] flex items-center justify-center text-[#1C1917] dark:text-[#FAF8F6]"
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={() => onNavigate('home')}
                className="hidden lg:inline-flex min-h-[44px] px-3.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] items-center gap-1.5 text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] transition-colors"
              >
                <ArrowLeft className="w-3.5 h-3.5 text-[#E5540A]" />
                <span>{t('admin.backToApp')}</span>
              </button>
            </div>
          </header>

          {/* Mobile horizontal scrollable Admin tab bar */}
          <nav
            aria-label={t('admin.navAriaLabel')}
            className="lg:hidden sticky top-14 z-10 bg-white/95 dark:bg-[#141110]/95 backdrop-blur-md border-b border-[#EAE7E3] dark:border-[#2D2724] px-3 py-1.5 overflow-x-auto"
          >
            <div className="flex items-center gap-1.5 min-w-max">
              {ADMIN_TABS.map((tb) => {
                const active = adminTab === tb;
                return (
                  <button
                    key={tb}
                    type="button"
                    onClick={() => onSelectAdminTab?.(tb)}
                    aria-current={active ? 'page' : undefined}
                    className={`min-h-[44px] px-3 rounded-xl inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-[#E5540A] text-white'
                        : 'bg-[#FAFAF9] dark:bg-[#1F1B18] text-[#6B6560] dark:text-[#B0A8A2] border border-[#EAE7E3] dark:border-[#2D2724] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]'
                    }`}
                  >
                    {ADMIN_TAB_ICONS[tb]}
                    <span>{t(ADMIN_TAB_LABEL_KEYS[tb])}</span>
                  </button>
                );
              })}
            </div>
          </nav>

          <main className="flex-1 max-w-[1200px] w-full mx-auto px-4 lg:px-8 py-6 pb-10">
            {children}
          </main>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#FAFAF9] dark:bg-transparent text-[#1C1917] dark:text-[#FAF8F6] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-[240px] lg:flex-col lg:fixed lg:inset-y-0 bg-white dark:bg-[#171412] border-r border-[#EAE7E3] dark:border-[#2D2724] z-30">
        <div className="h-16 px-5 flex items-center border-b border-[#EAE7E3] dark:border-[#2D2724]">
          <button type="button" onClick={() => onNavigate('home')} className="text-left">
            <BrandMark />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const active = route === item.id;
            const isCreate = item.id === 'create';
            const showLibBadge = item.id === 'library' && unseenProjectsCount > 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                className={`w-full min-h-[44px] px-3.5 rounded-xl flex items-center gap-3 text-sm font-medium transition-colors whitespace-nowrap ${
                  isCreate
                    ? 'bg-[#E5540A] text-white hover:bg-[#B8420A] my-2 font-semibold'
                    : active
                    ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] font-semibold'
                    : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]'
                }`}
              >
                {item.icon}
                <span className="truncate">{item.label}</span>
                {item.isNew && (
                  <span className="ml-auto px-1.5 py-0.5 rounded-md bg-[#E5540A] text-white text-[10px] font-bold leading-none uppercase tracking-wide shrink-0">
                    {t('home.newBadge')}
                  </span>
                )}
                {showLibBadge && (
                  <span className="ml-auto px-1.5 py-0.5 rounded-md bg-[#E5540A] text-white text-[10px] font-bold leading-none tabular-nums shrink-0">
                    {unseenProjectsCount > 99 ? '99+' : unseenProjectsCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3.5 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5">
          {availableLanguages.length > 0 && onChangeLanguage ? (
            <div className="space-y-1.5">
              <div className="leading-tight">
                <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('nav.reelLanguage')}
                </p>
                <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                  {t('nav.reelLanguageHelper')}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <LanguagePicker
                    id="sidebar-reel-language"
                    languages={availableLanguages}
                    value={activeLanguage}
                    onChange={onChangeLanguage}
                    variant="compact"
                    closeSignal={route}
                  />
                </div>
                <div
                  className="inline-flex items-center gap-0.5 p-1 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724] shrink-0"
                  role="group"
                  aria-label={t('nav.themeToggle')}
                >
                  <button
                    type="button"
                    onClick={() => setTheme('light')}
                    aria-pressed={theme === 'light'}
                    aria-label={t('nav.themeLight')}
                    title={t('nav.themeLight')}
                    className={`min-h-[30px] min-w-[30px] rounded-lg flex items-center justify-center transition-colors ${
                      theme === 'light'
                        ? 'bg-white text-[#1C1917] shadow-xs border border-[#EAE7E3]'
                        : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]'
                    }`}
                  >
                    <Sun className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setTheme('dark')}
                    aria-pressed={theme === 'dark'}
                    aria-label={t('nav.themeDark')}
                    title={t('nav.themeDark')}
                    className={`min-h-[30px] min-w-[30px] rounded-lg flex items-center justify-center transition-colors ${
                      theme === 'dark'
                        ? 'bg-[#2A1810] text-[#FF8C4C] shadow-xs border border-[#8A3D19]'
                        : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6]'
                    }`}
                  >
                    <Moon className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            renderThemeSwitcher()
          )}
          <div className="pt-2 border-t border-[#EAE7E3]/80 dark:border-[#2D2724] space-y-1">
            <div className="flex items-center justify-between text-xs text-[#6B6560] dark:text-[#B0A8A2]">
              <span>{t('home.balanceLabel')}</span>
              <span className="font-mono font-semibold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                {balance.total.toLocaleString('en-US')}
              </span>
            </div>
            <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">{user.email}</p>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 lg:pl-[240px] flex flex-col min-w-0">
        {/* Sticky Top Bar */}
        <header className="sticky top-0 z-20 h-14 lg:h-16 bg-white/95 dark:bg-[#141110]/90 backdrop-blur-md border-b border-[#EAE7E3] dark:border-[#2D2724] px-4 lg:px-8 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 lg:hidden min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={t('nav.openMenu')}
              aria-expanded={mobileMenuOpen}
              className="min-h-[44px] min-w-[44px] -ml-1.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center text-[#1C1917] dark:text-[#FAF8F6] transition-colors shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <button type="button" onClick={() => onNavigate('home')} className="shrink-0">
              <BrandMark />
            </button>
          </div>

          <div className="hidden lg:block text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] truncate">
            {t('home.greeting', { name: user.display_name })}
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            <div className="hidden lg:inline-flex">
              <PWAInstallButton variant="ghost" />
            </div>

            {/* Notification Bell + Desktop Anchored Popover */}
            <div ref={notifBoxRef} className="relative">
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setNotifOpen((prev) => !prev);
                }}
                aria-label={t('notifications.title')}
                aria-expanded={notifOpen}
                className="relative min-h-[44px] min-w-[44px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center text-[#1C1917] dark:text-[#FAF8F6] transition-colors"
              >
                <Bell className="w-4 h-4" />
                {unreadCount > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-[#E5540A] text-white text-[10px] font-bold leading-[18px] text-center tabular-nums">
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
              </button>

              {notifOpen && (
                <div className="hidden lg:block absolute right-0 mt-2 w-80 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-xl overflow-hidden z-40">
                  <div className="px-4 py-3 border-b border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-2">
                    <span className="font-display text-sm font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                      {t('notifications.title')}
                    </span>
                    {unreadCount > 0 && onMarkAllNotificationsRead && (
                      <button
                        type="button"
                        onClick={() => onMarkAllNotificationsRead()}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:underline"
                      >
                        <CheckCheck className="w-3.5 h-3.5" />
                        <span>{t('notifications.markAllRead')}</span>
                      </button>
                    )}
                  </div>

                  <div className="max-h-80 overflow-y-auto">{renderNotificationsList()}</div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => onNavigate('credits')}
              className="min-h-[44px] px-3 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums hover:bg-[#FFE4D1]/60 dark:hover:bg-[#3D2114] transition-colors whitespace-nowrap shrink-0"
            >
              {balance.total.toLocaleString('en-US')} {t('common.creditsSuffix')}
            </button>
          </div>
        </header>

        <main className={`flex-1 max-w-[1200px] w-full mx-auto px-4 lg:px-8 py-6 ${isWizard ? 'pb-36 sm:pb-32' : 'pb-24 md:pb-10'}`}>
          {children}
        </main>
      </div>

      {/* Mobile + Tablet Centered Full-Height Notification Modal (outside backdrop-blur header) */}
      {notifOpen && (
        <div
          className="lg:hidden fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-3 sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label={t('notifications.title')}
          onClick={() => setNotifOpen(false)}
        >
          <div
            ref={mobileNotifDialogRef}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md h-[calc(100dvh-1.5rem)] sm:h-[calc(100dvh-3rem)] rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="px-4 py-3.5 border-b border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-display text-base font-bold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                  {t('notifications.title')}
                </span>
                {unreadCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-md bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] text-xs font-bold tabular-nums shrink-0">
                    {unreadCount}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {unreadCount > 0 && onMarkAllNotificationsRead && (
                  <button
                    type="button"
                    onClick={() => onMarkAllNotificationsRead()}
                    className="min-h-[40px] px-2.5 rounded-xl inline-flex items-center gap-1 text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] transition-colors"
                  >
                    <CheckCheck className="w-3.5 h-3.5" />
                    <span>{t('notifications.markAllRead')}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setNotifOpen(false)}
                  aria-label={t('common.close')}
                  className="min-h-[44px] min-w-[44px] -mr-1.5 rounded-xl text-[#6B6560] dark:text-[#B0A8A2] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto">{renderNotificationsList()}</div>
          </div>
        </div>
      )}

      {/* Mobile + Tablet Hamburger Drawer (all nav links, header menus, theme toggle, and abbreviated language switcher) */}
      {mobileMenuOpen && (
        <div
          className="lg:hidden fixed inset-0 z-50 flex"
          role="dialog"
          aria-modal="true"
          aria-label={t('nav.menuTitle')}
        >
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            onClick={() => setMobileMenuOpen(false)}
          />

          <div className="relative z-10 w-[min(86vw,340px)] h-full bg-white dark:bg-[#171412] border-r border-[#EAE7E3] dark:border-[#2D2724] shadow-2xl flex flex-col overflow-hidden">
            <div className="h-14 px-4 border-b border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-3 shrink-0">
              <button
                type="button"
                onClick={() => {
                  onNavigate('home');
                  setMobileMenuOpen(false);
                }}
              >
                <BrandMark />
              </button>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label={t('nav.closeMenu')}
                className="min-h-[44px] min-w-[44px] -mr-1.5 rounded-xl text-[#6B6560] dark:text-[#B0A8A2] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="px-4 py-3 border-b border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] space-y-0.5 shrink-0">
              <p className="text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                {t('home.greeting', { name: user.display_name })}
              </p>
              <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] truncate">{user.email}</p>
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-4">
              <nav className="space-y-1">
                {navItems.map((item) => {
                  const active = route === item.id;
                  const isCreate = item.id === 'create';
                  const showLibBadge = item.id === 'library' && unseenProjectsCount > 0;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onNavigate(item.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full min-h-[44px] px-3.5 rounded-xl flex items-center gap-3 text-sm font-medium transition-colors whitespace-nowrap ${
                        isCreate
                          ? 'bg-[#E5540A] text-white hover:bg-[#B8420A] my-2 font-semibold'
                          : active
                          ? 'bg-[#FFF4EC] dark:bg-[#2A1810] text-[#B8420A] dark:text-[#FF8C4C] font-semibold'
                          : 'text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18]'
                      }`}
                    >
                      {item.icon}
                      <span className="truncate">{item.label}</span>
                      {item.isNew && (
                        <span className="ml-auto px-1.5 py-0.5 rounded-md bg-[#E5540A] text-white text-[10px] font-bold leading-none uppercase tracking-wide shrink-0">
                          {t('home.newBadge')}
                        </span>
                      )}
                      {showLibBadge && (
                        <span className="ml-auto px-1.5 py-0.5 rounded-md bg-[#E5540A] text-white text-[10px] font-bold leading-none tabular-nums shrink-0">
                          {unseenProjectsCount > 99 ? '99+' : unseenProjectsCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>

              {/* Header Menu Actions, Theme Switcher & Reel Language Selector */}
              <div className="pt-3 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-3 px-1">
                {renderThemeSwitcher()}
                {availableLanguages.length > 0 && onChangeLanguage && (
                  <div className="space-y-1.5">
                    <div className="leading-tight">
                      <p className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {t('nav.reelLanguage')}
                      </p>
                      <p className="text-[11px] text-[#6B6560] dark:text-[#B0A8A2]">
                        {t('nav.reelLanguageHelper')}
                      </p>
                    </div>
                    <LanguagePicker
                      id="drawer-reel-language"
                      languages={availableLanguages}
                      value={activeLanguage}
                      onChange={onChangeLanguage}
                      variant="compact"
                      closeSignal={route}
                    />
                  </div>
                )}

                <div className="space-y-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setNotifOpen(true);
                    }}
                    className="w-full min-h-[44px] px-3.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] hover:bg-[#FAFAF9] dark:hover:bg-[#2A2421] flex items-center justify-between gap-2 text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6] transition-colors"
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <Bell className="w-4 h-4 text-[#6B6560] dark:text-[#B0A8A2]" />
                      <span>{t('notifications.title')}</span>
                    </span>
                    {unreadCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-md bg-[#E5540A] text-white text-[10px] font-bold tabular-nums">
                        {unreadCount > 99 ? '99+' : unreadCount}
                      </span>
                    )}
                  </button>

                  <div className="flex flex-wrap items-center gap-2">
                    <PWAInstallButton variant="outline" />
                  </div>
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#1F1B18] shrink-0">
              <button
                type="button"
                onClick={() => {
                  onNavigate('credits');
                  setMobileMenuOpen(false);
                }}
                className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] flex items-center justify-between text-xs font-semibold text-[#B8420A] dark:text-[#FF8C4C] tabular-nums hover:bg-[#FFE4D1]/60 dark:hover:bg-[#3D2114] transition-colors"
              >
                <span>{t('home.balanceLabel')}</span>
                <span>
                  {balance.total.toLocaleString('en-US')} {t('common.creditsSuffix')}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile Bottom Tab Bar (hidden inside full-screen create wizard so sticky quote bar owns bottom space) */}
      {!isWizard && (
        <nav
          className="md:hidden fixed bottom-0 inset-x-0 z-30 h-16 pb-safe bg-white/95 dark:bg-[#141110]/95 backdrop-blur-md border-t border-[#EAE7E3] dark:border-[#2D2724] grid grid-cols-5 items-center px-1"
          aria-label="Primary navigation"
        >
          <button
            type="button"
            onClick={() => onNavigate('home')}
            className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
              route === 'home' ? 'text-[#E5540A] dark:text-[#FF8C4C]' : 'text-[#6B6560] dark:text-[#B0A8A2]'
            }`}
          >
            <Home className="w-5 h-5" />
            <span>{t('nav.home')}</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('library')}
            className={`relative min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
              route === 'library' ? 'text-[#E5540A] dark:text-[#FF8C4C]' : 'text-[#6B6560] dark:text-[#B0A8A2]'
            }`}
          >
            <div className="relative">
              <FolderKanban className="w-5 h-5" />
              {unseenProjectsCount > 0 && (
                <span className="absolute -top-1 -right-2 min-w-[14px] h-[14px] px-1 rounded-full bg-[#E5540A] text-white text-[9px] font-bold leading-[14px] text-center tabular-nums">
                  {unseenProjectsCount > 9 ? '9+' : unseenProjectsCount}
                </span>
              )}
            </div>
            <span>{t('nav.library')}</span>
          </button>

          <div className="flex justify-center">
            <button
              type="button"
              onClick={() => onNavigate('create')}
              className="w-12 h-12 -mt-4 rounded-2xl bg-[#E5540A] text-white shadow-md flex items-center justify-center active:scale-95 transition-transform"
              aria-label={t('nav.create')}
            >
              <Plus className="w-6 h-6" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => onNavigate('avatar')}
            className={`relative min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
              route === 'avatar' ? 'text-[#E5540A] dark:text-[#FF8C4C]' : 'text-[#6B6560] dark:text-[#B0A8A2]'
            }`}
          >
            <div className="relative">
              <AvatarSpeakIcon className="w-5 h-5" />
              <span className="absolute -top-1.5 -right-4 px-1 py-0.5 rounded bg-[#E5540A] text-white text-[8px] font-bold leading-none uppercase">
                {t('home.newBadge')}
              </span>
            </div>
            <span className="truncate max-w-[64px]">Avatar</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('profile')}
            className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
              route === 'profile' ? 'text-[#E5540A] dark:text-[#FF8C4C]' : 'text-[#6B6560] dark:text-[#B0A8A2]'
            }`}
          >
            <User className="w-5 h-5" />
            <span>{t('nav.profile')}</span>
          </button>
        </nav>
      )}
    </div>
  );
};
