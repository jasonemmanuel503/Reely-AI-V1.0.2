import React, { useEffect, useState } from 'react';
import { ArrowRight, Check, ChevronDown, Film, Menu, Mic, Moon, Pause, Play, ShieldCheck, Sparkles, Sun, UserCheck, Video, X } from 'lucide-react';
import { t } from '../lib/i18n.ts';
import { useTheme } from '../lib/theme.ts';
import { formatXaf } from '../shared/credits.ts';
import { BrandMark } from './BrandMark.tsx';
import { PWAInstallButton } from './PWAInstallButton.tsx';
import { ModalSheet, PrimaryButton, SecondaryButton } from './ui/Primitives.tsx';
import { StyleCoverPreview } from './ui/StyleCoverPreview.tsx';

interface ShowcaseReel {
  id: string;
  title: string;
  niche_label: string;
  style_label: string;
  language_label: string;
  duration_s: number;
  aspect_ratio?: '9:16' | '16:9';
  cover_url: string;
  hook_line: string;
  captions: string[];
}

interface LandingData {
  showcase: ShowcaseReel[];
  niches: Array<{
    id: string;
    slug: string;
    name: string;
    description: string;
    cover_asset_url?: string;
    cover_thumb_url?: string;
    cover_placeholder?: string;
  }>;
  styles: Array<{
    id: string;
    slug: string;
    name: string;
    difficulty: string;
    cover_asset_url: string;
    cover_thumb_url?: string;
    cover_placeholder?: string;
  }>;
  plans: Array<{ id: string; code: string; name: string; price_xaf: number; credits: number }>;
  whatsappSupportUrl: string;
}

export const LandingPage: React.FC<{
  onStartAuth: (mode: 'signup' | 'login') => void;
}> = ({ onStartAuth }) => {
  const [theme, setTheme, toggleTheme] = useTheme();
  const [data, setData] = useState<LandingData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [activeShowcaseIdx, setActiveShowcaseIdx] = useState(0);
  const [captionIdx, setCaptionIdx] = useState(0);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(true);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [legalModal, setLegalModal] = useState<'terms' | 'privacy' | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const fetchLanding = () => {
    setLoadFailed(false);
    void fetch('/api/public/landing')
      .then((r) => {
        if (!r.ok) throw new Error('Landing fetch failed');
        return r.json();
      })
      .then((d: LandingData) => setData(d))
      .catch(() => setLoadFailed(true));
  };

  useEffect(() => {
    fetchLanding();
  }, []);

  useEffect(() => {
    if (!isPreviewPlaying) return;
    const timer = setInterval(() => {
      setCaptionIdx((prev) => prev + 1);
    }, 1600);
    return () => clearInterval(timer);
  }, [isPreviewPlaying]);

  const showcaseList = data?.showcase ?? [];
  const activeReel = showcaseList[activeShowcaseIdx];
  const activeCaptions = activeReel?.captions?.length ? activeReel.captions : activeReel?.hook_line ? [activeReel.hook_line] : [];
  const activeCaptionIdx = activeCaptions.length > 0 ? captionIdx % activeCaptions.length : 0;
  const activeCaption = activeCaptions[activeCaptionIdx] ?? '';

  const faqs = [
    { q: t('landing.faq1Q'), a: t('landing.faq1A') },
    { q: t('landing.faq2Q'), a: t('landing.faq2A') },
    { q: t('landing.faq3Q'), a: t('landing.faq3A') },
    { q: t('landing.faq4Q'), a: t('landing.faq4A') },
    { q: t('landing.faq5Q'), a: t('landing.faq5A') },
    { q: t('landing.faq6Q'), a: t('landing.faq6A') },
    { q: t('landing.faq7Q'), a: t('landing.faq7A') },
    { q: t('landing.faq8Q'), a: t('landing.faq8A') },
  ];

  return (
    <div className="min-h-screen bg-[#FAFAF9] dark:bg-transparent text-[#1C1917] dark:text-[#FAF8F6]">
      {/* Top Bar Contract: [Brand wordmark] — [4 nav links] — [1 primary CTA] */}
      <header className="sticky top-0 z-40 bg-white/90 dark:bg-[#141110]/90 backdrop-blur-md border-b border-[#EAE7E3] dark:border-[#2D2724]">
        <div className="max-w-[1200px] mx-auto px-4 md:px-6 h-16 flex items-center justify-between gap-4 lg:gap-8">
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={t('nav.openMenu')}
              aria-expanded={mobileMenuOpen}
              className="lg:hidden min-h-[44px] min-w-[44px] -ml-1.5 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center text-[#1C1917] dark:text-[#FAF8F6] transition-colors shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <a href="#top" className="whitespace-nowrap shrink-0">
              <BrandMark />
            </a>
          </div>

          <nav className="hidden lg:flex items-center gap-7 text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2]">
            <a href="#how" className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] transition-colors whitespace-nowrap shrink-0">
              {t('landing.navHow')}
            </a>
            <a href="#niches" className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] transition-colors whitespace-nowrap shrink-0">
              {t('landing.navNiches')}
            </a>
            <a href="#styles" className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] transition-colors whitespace-nowrap shrink-0">
              {t('landing.navStyles')}
            </a>
            <a href="#pricing" className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] transition-colors whitespace-nowrap shrink-0">
              {t('landing.navPricing')}
            </a>
            <a href="#faq" className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] transition-colors whitespace-nowrap shrink-0">
              {t('landing.navFaq')}
            </a>
          </nav>

          <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
            <div className="hidden lg:inline-flex">
              <PWAInstallButton variant="ghost" />
            </div>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={t('nav.themeToggle')}
              title={theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')}
              className="min-h-[44px] min-w-[44px] rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#171412] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center text-[#1C1917] dark:text-[#FAF8F6] transition-colors shrink-0"
            >
              {theme === 'dark' ? <Sun className="w-4 h-4 text-[#FF8C4C]" /> : <Moon className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={() => onStartAuth('login')}
              className="hidden sm:inline-flex min-h-[44px] px-3 items-center text-sm font-medium text-[#6B6560] dark:text-[#B0A8A2] hover:text-[#1C1917] dark:hover:text-[#FAF8F6] whitespace-nowrap shrink-0"
            >
              {t('nav.signIn')}
            </button>
            <PrimaryButton
              onClick={() => onStartAuth('signup')}
              className="px-3.5 sm:px-5 text-sm sm:text-base"
            >
              <Video className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{t('nav.create')}</span>
            </PrimaryButton>
          </div>
        </div>
      </header>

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
            <div className="h-16 px-4 border-b border-[#EAE7E3] dark:border-[#2D2724] flex items-center justify-between gap-3 shrink-0">
              <a
                href="#top"
                onClick={() => setMobileMenuOpen(false)}
                className="whitespace-nowrap shrink-0"
              >
                <BrandMark />
              </a>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label={t('nav.closeMenu')}
                className="min-h-[44px] min-w-[44px] -mr-1.5 rounded-xl text-[#6B6560] dark:text-[#B0A8A2] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] flex items-center justify-center"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <nav className="flex-1 overflow-y-auto p-3 space-y-1">
              {[
                { href: '#how', label: t('landing.navHow') },
                { href: '#niches', label: t('landing.navNiches') },
                { href: '#styles', label: t('landing.navStyles') },
                { href: '#pricing', label: t('landing.navPricing') },
                { href: '#faq', label: t('landing.navFaq') },
              ].map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="min-h-[44px] px-3.5 rounded-xl flex items-center text-sm font-medium text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#1F1B18] transition-colors"
                >
                  {link.label}
                </a>
              ))}

              <div className="pt-3 mt-3 border-t border-[#EAE7E3] dark:border-[#2D2724] space-y-2.5 px-1">
                <div
                  className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#FAFAF9] dark:bg-[#1F1B18] border border-[#EAE7E3] dark:border-[#2D2724]"
                  role="group"
                  aria-label={t('nav.themeToggle')}
                >
                  <button
                    type="button"
                    onClick={() => setTheme('light')}
                    className={`min-h-[38px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                      theme === 'light'
                        ? 'bg-white text-[#1C1917] shadow-xs border border-[#EAE7E3]'
                        : 'text-[#6B6560] dark:text-[#B0A8A2]'
                    }`}
                  >
                    <Sun className="w-3.5 h-3.5" />
                    <span>{t('nav.themeLight')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTheme('dark')}
                    className={`min-h-[38px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                      theme === 'dark'
                        ? 'bg-[#2A1810] text-[#FF8C4C] shadow-xs border border-[#8A3D19]'
                        : 'text-[#6B6560] dark:text-[#B0A8A2]'
                    }`}
                  >
                    <Moon className="w-3.5 h-3.5" />
                    <span>{t('nav.themeDark')}</span>
                  </button>
                </div>

                <PWAInstallButton variant="outline" />
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onStartAuth('login');
                  }}
                  className="w-full min-h-[44px] px-4 rounded-xl border border-[#EAE7E3] dark:border-[#2D2724] bg-white dark:bg-[#1F1B18] text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] hover:bg-[#FAFAF9] dark:hover:bg-[#2A2421] transition-colors text-left"
                >
                  {t('nav.signIn')}
                </button>
                <PrimaryButton
                  className="w-full"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onStartAuth('signup');
                  }}
                >
                  <Video className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{t('nav.create')}</span>
                </PrimaryButton>
              </div>
            </nav>
          </div>
        </div>
      )}

      <main id="top">
        {/* Hero Split */}
        <section className="max-w-[1200px] mx-auto px-4 md:px-6 pt-12 pb-16 md:pt-20 md:pb-24">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
            <div className="lg:col-span-6 space-y-6">
              <h1 className="font-display text-4xl sm:text-5xl lg:text-[52px] font-bold tracking-tight text-[#1C1917] dark:text-[#FAF8F6] leading-[1.08] [text-wrap:balance]">
                {t('landing.heroTitle')}
              </h1>
              <p className="text-lg text-[#6B6560] dark:text-[#B0A8A2] max-w-xl leading-relaxed">
                {t('landing.heroSubtitle')}
              </p>
              <div className="flex flex-wrap items-center gap-4 pt-2">
                <PrimaryButton onClick={() => onStartAuth('signup')} className="px-6 py-3">
                  <span>{t('landing.heroCtaPrimary')}</span>
                  <ArrowRight className="w-4 h-4" />
                </PrimaryButton>
                <a
                  href="#how"
                  className="inline-flex items-center justify-center min-h-[44px] px-5 py-2.5 rounded-xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6] hover:border-[#FFB27A] dark:hover:border-[#8A3D19] hover:bg-[#FFF4EC] dark:hover:bg-[#2A1810] transition-colors whitespace-nowrap shrink-0"
                >
                  {t('landing.heroCtaSecondary')}
                </a>
              </div>
              <div className="pt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
                <span>{t('landing.metaSpecResolution')}</span>
                <span aria-hidden="true">·</span>
                <span>{t('landing.metaSpecLanguages')}</span>
                <span aria-hidden="true">·</span>
                <span>{t('landing.metaSpecPayment')}</span>
              </div>
            </div>

            {/* Interactive Studio Player Window */}
            <div className="lg:col-span-6">
              {activeReel ? (
                <div className="w-full max-w-[560px] mx-auto rounded-2xl overflow-hidden bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] shadow-[0_24px_60px_-20px_rgba(28,25,23,0.14)] dark:shadow-[0_24px_60px_-15px_rgba(0,0,0,0.65)]">
                  {/* Studio Window Chrome */}
                  <div className="px-3.5 sm:px-4 py-2.5 border-b border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#141110] flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="hidden sm:flex items-center gap-1.5 shrink-0" aria-hidden="true">
                        <span className="w-2.5 h-2.5 rounded-full bg-[#E5E0DA] dark:bg-[#3A322D]" />
                        <span className="w-2.5 h-2.5 rounded-full bg-[#E5E0DA] dark:bg-[#3A322D]" />
                        <span className="w-2.5 h-2.5 rounded-full bg-[#E5E0DA] dark:bg-[#3A322D]" />
                      </div>
                      <span className="text-xs font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate">
                        {activeReel.title}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-[11px] font-medium px-2 py-0.5 rounded-md bg-white dark:bg-[#241F1C] border border-[#EAE7E3] dark:border-[#2D2724] text-[#6B6560] dark:text-[#B0A8A2] tabular-nums">
                        {activeReel.aspect_ratio ?? '9:16'} · {activeReel.duration_s}s
                      </span>
                    </div>
                  </div>

                  {/* Studio Stage */}
                  <div className="relative aspect-[4/3] sm:aspect-[16/10] bg-[#120F0E] overflow-hidden flex items-center justify-center p-4 sm:p-5">
                    <img
                      src={activeReel.cover_url}
                      alt=""
                      aria-hidden="true"
                      referrerPolicy="no-referrer"
                      className="absolute inset-0 w-full h-full object-cover opacity-30 blur-2xl scale-110 pointer-events-none"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/30 to-black/45 pointer-events-none" />

                    {/* Centered Output Frame (9:16 or 16:9) */}
                    <div
                      className={`relative z-10 rounded-xl overflow-hidden bg-[#1C1917] shadow-2xl ring-1 ring-white/15 ${
                        activeReel.aspect_ratio === '16:9' ? 'w-full aspect-video my-auto' : 'h-full aspect-[9/16]'
                      }`}
                    >
                      <img
                        src={activeReel.cover_url}
                        alt={activeReel.title}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover transition-transform duration-700 scale-[1.03]"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/10 to-black/20" />

                      <div className="absolute top-2.5 inset-x-2.5 flex items-center justify-between gap-2 text-[10px] text-white/85 font-medium">
                        <span className="truncate">{activeReel.niche_label}</span>
                      </div>

                      <div className="absolute inset-x-2.5 bottom-5 text-center">
                        <span className="inline-block px-2.5 py-1 rounded-lg bg-black/75 backdrop-blur-xs text-white font-display text-xs sm:text-[13px] font-bold leading-snug tracking-tight shadow-md">
                          {activeCaption}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Timeline Scrub Bar */}
                  <div className="px-3.5 sm:px-4 py-2 bg-[#181512] text-white border-t border-white/10 flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setIsPreviewPlaying((p) => !p)}
                      aria-label={isPreviewPlaying ? t('landing.playerPause') : t('landing.playerPlay')}
                      className="w-8 h-8 rounded-lg bg-[#E5540A] hover:bg-[#FF6A1A] text-white flex items-center justify-center shrink-0 transition-colors"
                    >
                      {isPreviewPlaying ? (
                        <Pause className="w-3.5 h-3.5 fill-current" />
                      ) : (
                        <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                      )}
                    </button>

                    <div className="flex-1 flex items-center gap-1.5 min-w-0">
                      {activeCaptions.map((cap, idx) => (
                        <button
                          key={`${activeReel.id}-cap-${idx}`}
                          type="button"
                          onClick={() => {
                            setCaptionIdx(idx);
                            setIsPreviewPlaying(false);
                          }}
                          aria-label={t('landing.playerSceneAria', { index: idx + 1 })}
                          title={cap}
                          className="flex-1 py-2.5 flex items-center group"
                        >
                          <span
                            className={`block w-full h-1.5 rounded-full transition-all ${
                              idx === activeCaptionIdx
                                ? 'bg-[#FF6A1A]'
                                : idx < activeCaptionIdx
                                ? 'bg-[#FF6A1A]/45 group-hover:bg-[#FF6A1A]/75'
                                : 'bg-white/20 group-hover:bg-white/35'
                            }`}
                          />
                        </button>
                      ))}
                    </div>

                    <span className="font-mono text-[11px] text-white/75 tabular-nums shrink-0">
                      {activeReel.language_label} · {String(activeCaptionIdx + 1).padStart(2, '0')}/
                      {String(Math.max(1, activeCaptions.length)).padStart(2, '0')}
                    </span>
                  </div>

                  {/* Sample Reel Selector Strip */}
                  <div className="p-2.5 bg-[#FAFAF9] dark:bg-[#141110] border-t border-[#EAE7E3] dark:border-[#2D2724] grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {showcaseList.map((item, idx) => {
                      const active = idx === activeShowcaseIdx;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setActiveShowcaseIdx(idx);
                            setCaptionIdx(0);
                          }}
                          className={`min-h-[48px] p-1.5 rounded-xl border text-left flex items-center gap-2 transition-all ${
                            active
                              ? 'border-[#FF6A1A] bg-white dark:bg-[#1F1B18] shadow-xs'
                              : 'border-transparent hover:border-[#EAE7E3] dark:hover:border-[#2D2724] hover:bg-white/70 dark:hover:bg-[#1F1B18]/70'
                          }`}
                        >
                          <div className="w-8 h-9 rounded-md overflow-hidden shrink-0 bg-[#EAE7E3] dark:bg-[#241F1C]">
                            <img
                              src={item.cover_url}
                              alt=""
                              aria-hidden="true"
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          </div>
                          <div className="min-w-0">
                            <p className="text-[11px] font-semibold text-[#1C1917] dark:text-[#FAF8F6] truncate leading-tight">
                              {item.title}
                            </p>
                            <p className="text-[10px] text-[#6B6560] dark:text-[#B0A8A2] truncate mt-0.5">
                              {item.style_label}
                            </p>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="w-full max-w-[560px] mx-auto aspect-[4/3] rounded-2xl bg-[#EAE7E3]/60 dark:bg-[#241F1C] border border-[#EAE7E3] dark:border-[#2D2724] animate-pulse" />
              )}
            </div>
          </div>
        </section>

        {/* How It Works */}
        <section id="how" className="scroll-mt-20 bg-white dark:bg-[#141110]/70 border-y border-[#EAE7E3] dark:border-[#2D2724] py-16 md:py-20">
          <div className="max-w-[1200px] mx-auto px-4 md:px-6">
            <h2 className="font-display text-2xl md:text-3xl font-bold text-[#1C1917] dark:text-[#FAF8F6] [text-wrap:balance]">
              {t('landing.howHeading')}
            </h2>
            <div className="mt-10 grid grid-cols-1 md:grid-cols-3 gap-8">
              <div className="p-6 rounded-2xl bg-[#FAFAF9] dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center">
                  <Sparkles className="w-5 h-5" />
                </div>
                <h3 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('landing.howStep1Title')}
                </h3>
                <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">{t('landing.howStep1Desc')}</p>
              </div>
              <div className="p-6 rounded-2xl bg-[#FAFAF9] dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center">
                  <Mic className="w-5 h-5" />
                </div>
                <h3 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('landing.howStep2Title')}
                </h3>
                <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">{t('landing.howStep2Desc')}</p>
              </div>
              <div className="p-6 rounded-2xl bg-[#FAFAF9] dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] space-y-3">
                <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center">
                  <Film className="w-5 h-5" />
                </div>
                <h3 className="font-display text-lg font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('landing.howStep3Title')}
                </h3>
                <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">{t('landing.howStep3Desc')}</p>
              </div>
            </div>
          </div>
        </section>

        {/* Niches & Features */}
        <section id="niches" className="scroll-mt-20 max-w-[1200px] mx-auto px-4 md:px-6 py-16 md:py-20 space-y-16">
          <div>
            <h2 className="font-display text-2xl md:text-3xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('landing.nichesHeading')}
            </h2>
            <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {(data?.niches ?? []).map((niche) => (
                <div
                  key={niche.id}
                  className="p-5 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex items-start gap-3.5"
                >
                  <div className="w-14 rounded-lg overflow-hidden shrink-0 border border-[#EAE7E3] dark:border-[#2D2724]">
                    <StyleCoverPreview
                      coverUrl={niche.cover_thumb_url || niche.cover_asset_url}
                      placeholder={niche.cover_placeholder}
                      name={niche.name}
                      slug={niche.slug}
                      compact
                      fetchPriority="low"
                    />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <h3 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">{niche.name}</h3>
                    <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">{niche.description}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex gap-4">
              <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center shrink-0">
                <Sparkles className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('landing.feature1Title')}
                </h3>
                <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('landing.feature1Desc')}</p>
              </div>
            </div>
            <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex gap-4">
              <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center shrink-0">
                <UserCheck className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('landing.feature2Title')}
                </h3>
                <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('landing.feature2Desc')}</p>
              </div>
            </div>
            <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex gap-4">
              <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center shrink-0">
                <Mic className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('landing.feature3Title')}
                </h3>
                <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('landing.feature3Desc')}</p>
              </div>
            </div>
            <div className="p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex gap-4">
              <div className="w-10 h-10 rounded-xl bg-[#FFF4EC] dark:bg-[#2A1810] text-[#FF6A1A] flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                  {t('landing.feature4Title')}
                </h3>
                <p className="mt-1 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('landing.feature4Desc')}</p>
              </div>
            </div>
          </div>
        </section>

        {/* Visual Styles */}
        <section id="styles" className="scroll-mt-20 bg-white dark:bg-[#141110]/70 border-y border-[#EAE7E3] dark:border-[#2D2724] py-16 md:py-20">
          <div className="max-w-[1200px] mx-auto px-4 md:px-6">
            <h2 className="font-display text-2xl md:text-3xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('landing.stylesHeading')}
            </h2>
            <div className="mt-8 grid grid-cols-2 sm:grid-cols-4 gap-4">
              {(data?.styles ?? []).map((st, idx) => (
                <div
                  key={st.id}
                  className="rounded-2xl overflow-hidden border border-[#EAE7E3] dark:border-[#2D2724] bg-[#FAFAF9] dark:bg-[#171412]"
                >
                  <div className="aspect-[3/4] overflow-hidden bg-[#EAE7E3] dark:bg-[#241F1C]">
                    <StyleCoverPreview
                      coverUrl={st.cover_thumb_url || st.cover_asset_url}
                      placeholder={st.cover_placeholder}
                      name={st.name}
                      slug={st.slug}
                      fetchPriority={idx < 4 ? 'auto' : 'low'}
                    />
                  </div>
                  <div className="p-3.5">
                    <p className="font-display text-sm font-semibold text-[#1C1917] dark:text-[#FAF8F6]">{st.name}</p>
                    <p className="text-xs text-[#6B6560] dark:text-[#B0A8A2] capitalize mt-0.5">{st.difficulty}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Pricing */}
        <section id="pricing" className="scroll-mt-20 max-w-[1200px] mx-auto px-4 md:px-6 py-16 md:py-20">
          <div className="max-w-xl">
            <h2 className="font-display text-2xl md:text-3xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('landing.pricingHeading')}
            </h2>
            <p className="mt-2 text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('landing.pricingSubheading')}</p>
          </div>
          {!data && !loadFailed ? (
            <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
              {[0, 1, 2, 3].map((k) => (
                <div
                  key={k}
                  className="h-64 rounded-2xl bg-[#EAE7E3]/60 dark:bg-[#241F1C] animate-pulse border border-[#EAE7E3] dark:border-[#2D2724]"
                />
              ))}
            </div>
          ) : loadFailed ? (
            <div className="mt-8 p-6 rounded-2xl bg-white dark:bg-[#171412] border border-[#EAE7E3] dark:border-[#2D2724] flex flex-wrap items-center justify-between gap-4">
              <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2]">{t('billing.loadError')}</p>
              <SecondaryButton onClick={fetchLanding}>{t('common.retry')}</SecondaryButton>
            </div>
          ) : (
            <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
              {(data?.plans ?? [])
                .filter((p) => p.code !== 'topup')
                .map((plan) => {
                  const approxReels = Math.max(1, Math.floor(plan.credits / 180));
                  const featured = plan.code === 'creator';
                  return (
                    <div
                      key={plan.id}
                      className={`p-6 rounded-2xl bg-white dark:bg-[#171412] border flex flex-col justify-between space-y-6 ${
                        featured ? 'border-[#FF6A1A] ring-2 ring-[#FFE4D1] dark:ring-[#5C2B14]' : 'border-[#EAE7E3] dark:border-[#2D2724]'
                      }`}
                    >
                      <div>
                        <h3 className="font-display text-lg font-bold text-[#1C1917] dark:text-[#FAF8F6]">{plan.name}</h3>
                        <p className="mt-3 font-display text-2xl font-bold tabular-nums text-[#1C1917] dark:text-[#FAF8F6]">
                          {plan.price_xaf === 0 ? t('common.freeLabel') : formatXaf(plan.price_xaf)}
                        </p>
                        <p className="mt-1 text-sm text-[#B8420A] dark:text-[#FF8C4C] font-semibold tabular-nums">
                          {plan.credits.toLocaleString('en-US')} {t('common.creditsSuffix')}
                        </p>
                        <ul className="mt-4 space-y-2 text-xs text-[#6B6560] dark:text-[#B0A8A2]">
                          <li className="flex items-center gap-2">
                            <Check className="w-3.5 h-3.5 text-[#16A34A] dark:text-[#4ADE80] shrink-0" />
                            <span>{t('landing.planApproxReels', { count: approxReels })}</span>
                          </li>
                          <li className="flex items-center gap-2">
                            <Check className="w-3.5 h-3.5 text-[#16A34A] dark:text-[#4ADE80] shrink-0" />
                            <span>
                              {plan.code === 'free'
                                ? t('landing.planFreePerks')
                                : t('landing.planPaidPerks')}
                            </span>
                          </li>
                        </ul>
                      </div>
                      {featured ? (
                        <PrimaryButton onClick={() => onStartAuth('signup')} className="w-full">
                          {t('landing.pricingCta')}
                        </PrimaryButton>
                      ) : (
                        <SecondaryButton onClick={() => onStartAuth('signup')} className="w-full">
                          {t('landing.pricingCta')}
                        </SecondaryButton>
                      )}
                    </div>
                  );
                })}
            </div>
          )}
        </section>

        {/* FAQ */}
        <section id="faq" className="scroll-mt-20 bg-white dark:bg-[#141110]/70 border-t border-[#EAE7E3] dark:border-[#2D2724] py-16 md:py-20">
          <div className="max-w-[820px] mx-auto px-4 md:px-6">
            <h2 className="font-display text-2xl md:text-3xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
              {t('landing.faqHeading')}
            </h2>
            <div className="mt-8 divide-y divide-[#EAE7E3] dark:divide-[#2D2724] border-y border-[#EAE7E3] dark:border-[#2D2724]">
              {faqs.map((item, i) => {
                const open = openFaq === i;
                return (
                  <div key={item.q}>
                    <button
                      type="button"
                      onClick={() => setOpenFaq(open ? null : i)}
                      className="w-full min-h-[56px] py-4 flex items-center justify-between gap-4 text-left"
                    >
                      <span className="font-display text-base font-semibold text-[#1C1917] dark:text-[#FAF8F6]">
                        {item.q}
                      </span>
                      <ChevronDown
                        className={`w-5 h-5 text-[#6B6560] dark:text-[#B0A8A2] transition-transform shrink-0 ${
                          open ? 'rotate-180' : ''
                        }`}
                      />
                    </button>
                    {open && (
                      <p className="pb-4 text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">{item.a}</p>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-14 p-8 rounded-2xl bg-[#FFF4EC] dark:bg-[#2A1810] border border-[#FFE4D1] dark:border-[#5C2B14] text-center space-y-4">
              <h3 className="font-display text-2xl font-bold text-[#1C1917] dark:text-[#FAF8F6]">
                {t('landing.finalCtaTitle')}
              </h3>
              <PrimaryButton onClick={() => onStartAuth('signup')}>
                {t('landing.finalCtaButton')}
              </PrimaryButton>
            </div>
          </div>
        </section>
      </main>

      {/* Quiet Footer */}
      <footer className="bg-[#FAFAF9] dark:bg-[#0B0A09]/70 border-t border-[#EAE7E3] dark:border-[#2D2724] py-8">
        <div className="max-w-[1200px] mx-auto px-4 md:px-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-sm text-[#6B6560] dark:text-[#B0A8A2]">
          <BrandMark />
          <div className="flex items-center gap-6">
            <button
              type="button"
              onClick={() => setLegalModal('terms')}
              className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] min-h-[44px]"
            >
              {t('landing.footerTerms')}
            </button>
            <button
              type="button"
              onClick={() => setLegalModal('privacy')}
              className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] min-h-[44px]"
            >
              {t('landing.footerPrivacy')}
            </button>
            <a
              href={data?.whatsappSupportUrl || 'https://wa.me/237600000000'}
              target="_blank"
              rel="noreferrer"
              className="hover:text-[#1C1917] dark:hover:text-[#FAF8F6] min-h-[44px] inline-flex items-center"
            >
              {t('landing.footerContact')}
            </a>
          </div>
          <p className="text-xs">{t('landing.footerCopy')}</p>
        </div>
      </footer>

      <ModalSheet
        open={legalModal !== null}
        onClose={() => setLegalModal(null)}
        title={legalModal === 'terms' ? t('legal.termsTitle') : t('legal.privacyTitle')}
      >
        <p className="text-sm text-[#6B6560] dark:text-[#B0A8A2] leading-relaxed">
          {legalModal === 'terms' ? t('legal.termsBody') : t('legal.privacyBody')}
        </p>
      </ModalSheet>
    </div>
  );
};
