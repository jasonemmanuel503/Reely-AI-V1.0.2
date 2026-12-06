import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { ChevronDown, Menu, Moon, Pause, Play, Sun, X } from 'lucide-react';
import { LANDING_TESTIMONIALS } from '../content/landingTestimonials.ts';
import { ENABLED_PAYMENT_METHODS } from '../content/landingPaymentMethods.ts';
import { t } from '../lib/i18n.ts';
import { useTheme } from '../lib/theme.ts';
import {
  BASE_PLAN_CURRENCY,
  convertFromBaseCurrency,
  CURRENCY_OPTIONS,
  formatLandingCurrency,
  getCurrencyName,
} from '../shared/landingCurrency.ts';
import { BrandMark } from './BrandMark.tsx';
import { InfoHint } from './landing/InfoHint.tsx';
import { ShowcaseCanvasPlayer, type ShowcaseCanvasReel } from './landing/ShowcaseCanvasPlayer.tsx';
import { PWAInstallButton } from './PWAInstallButton.tsx';
import { ModalSheet, SecondaryButton } from './ui/Primitives.tsx';
import { StyleCoverPreview } from './ui/StyleCoverPreview.tsx';
import './landing/landing.css';

gsap.registerPlugin(ScrollTrigger);

const CURRENCY_STORAGE_KEY = 'reely_landing_currency';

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

interface RatesResponse {
  base: string;
  planBaseCurrency: string;
  rates: Record<string, number>;
  detectedCurrency: string;
  updatedAt: string;
}

const SHOWCASE_TILE_TINTS = ['#FFD9C2', '#DCD7FF', '#FFE8A8', '#C9EFE2'];

const BUNDLED_SHOWCASE_REELS: ShowcaseCanvasReel[] = [
  {
    id: 'show_1',
    title: 'Silent Discipline',
    niche_label: 'Motivation & Discipline',
    style_label: 'Cinematic Film',
    language_label: 'English',
    duration_s: 60,
    cover_url: '/src/assets/images/psych_scene_window_1795356673101.jpg',
    hook_line: 'Nobody is coming to save your year.',
    captions: ['Nobody is coming', 'to save your year.', 'Start before sunrise.', 'Keep the promise.'],
  },
  {
    id: 'show_2',
    title: 'The Corridor Lantern',
    niche_label: 'Midnight Mystery',
    style_label: 'Graphic Comic',
    language_label: 'English',
    duration_s: 60,
    cover_url: '/src/assets/images/reel_sample_horror_1795353526303.jpg',
    hook_line: 'The footsteps stopped when I locked the door.',
    captions: ['The footsteps stopped', 'when I locked', 'the wooden door.', 'Then the lantern', 'lit by itself.'],
  },
  {
    id: 'show_3',
    title: 'Last Train Home',
    niche_label: 'Emotional Storytelling',
    style_label: 'Japanese Anime',
    language_label: 'French',
    duration_s: 60,
    cover_url: '/src/assets/images/reel_sample_anime_1795353526457.jpg',
    hook_line: 'Tu gardes toujours son dernier message.',
    captions: ['Tu gardes toujours', 'son dernier message', 'tout en haut', 'de ton écran.'],
  },
  {
    id: 'show_4',
    title: 'Bridge Above the Mist',
    niche_label: 'Character Fables',
    style_label: 'Ink & Gold Epic',
    language_label: 'English',
    duration_s: 60,
    cover_url: '/src/assets/images/reel_sample_chinese_epic_1795353526462.jpg',
    hook_line: 'He crossed the bridge with an empty compass.',
    captions: ['He crossed the bridge', 'above the mist', 'with nothing left', 'but patience.'],
  },
];

function formatTimer(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const LandingPage: React.FC<{
  onStartAuth: (mode: 'signup' | 'login') => void;
}> = ({ onStartAuth }) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const studioRef = useRef<HTMLDivElement | null>(null);
  const currencyRef = useRef<HTMLDivElement | null>(null);

  const [theme, setTheme, toggleTheme] = useTheme();
  const [data, setData] = useState<LandingData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [ratesData, setRatesData] = useState<RatesResponse | null>(null);
  const [ratesLoading, setRatesLoading] = useState(true);
  const [ratesError, setRatesError] = useState(false);
  const [selectedCurrency, setSelectedCurrency] = useState<string>(() => {
    if (typeof window === 'undefined') return 'USD';
    try {
      const saved = window.localStorage.getItem(CURRENCY_STORAGE_KEY);
      if (saved && /^[A-Z]{3}$/.test(saved)) return saved;
    } catch {
      // Ignore storage access errors
    }
    return 'USD';
  });
  const [currencyDropdownOpen, setCurrencyDropdownOpen] = useState(false);
  const [currencyQuery, setCurrencyQuery] = useState('');

  const [activeShowcaseIdx, setActiveShowcaseIdx] = useState(0);
  const [captionIdx, setCaptionIdx] = useState(0);
  const [demoCanvasOpen, setDemoCanvasOpen] = useState(false);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(true);
  const [failedShowcaseIds, setFailedShowcaseIds] = useState<Record<string, boolean>>({});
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

    let cancelled = false;
    setRatesLoading(true);
    setRatesError(false);
    void fetch('/api/public/rates')
      .then((r) => {
        if (!r.ok) throw new Error('Rates unavailable');
        return r.json();
      })
      .then((rData: RatesResponse) => {
        if (cancelled) return;
        setRatesData(rData);
        let storedCurrency: string | null = null;
        try {
          storedCurrency = window.localStorage.getItem(CURRENCY_STORAGE_KEY);
        } catch {
          storedCurrency = null;
        }
        const preferred = storedCurrency && rData.rates[storedCurrency]
          ? storedCurrency
          : rData.detectedCurrency && rData.rates[rData.detectedCurrency]
          ? rData.detectedCurrency
          : 'USD';
        setSelectedCurrency(preferred);
      })
      .catch(() => {
        if (!cancelled) setRatesError(true);
      })
      .finally(() => {
        if (!cancelled) setRatesLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isPreviewPlaying) return;
    const timer = window.setInterval(() => {
      setCaptionIdx((prev) => prev + 1);
    }, 1800);
    return () => window.clearInterval(timer);
  }, [isPreviewPlaying]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileMenuOpen]);

  useEffect(() => {
    if (!currencyDropdownOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (currencyRef.current && !currencyRef.current.contains(e.target as Node)) {
        setCurrencyDropdownOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCurrencyDropdownOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [currencyDropdownOpen]);

  // Phase 5: GSAP + ScrollTrigger subtle motion
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || typeof window === 'undefined') return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;

    const ctx = gsap.context(() => {
      const revealEls = gsap.utils.toArray<HTMLElement>('[data-reveal]', root);
      for (const el of revealEls) {
        gsap.from(el, {
          opacity: 0,
          y: 24,
          duration: 0.7,
          ease: 'power3.out',
          clearProps: 'opacity,transform',
          scrollTrigger: {
            trigger: el,
            start: 'top 85%',
            once: true,
          },
        });
      }

      const staggerGroups = gsap.utils.toArray<HTMLElement>('[data-stagger-group]', root);
      for (const group of staggerGroups) {
        const items = gsap.utils.toArray<HTMLElement>('[data-stagger-item]', group);
        if (items.length === 0) continue;
        gsap.from(items, {
          opacity: 0,
          y: 24,
          duration: 0.7,
          ease: 'power3.out',
          stagger: 0.08,
          clearProps: 'opacity,transform',
          scrollTrigger: {
            trigger: group,
            start: 'top 85%',
            once: true,
          },
        });
      }

      const statCounters = gsap.utils.toArray<HTMLElement>('[data-count]', root);
      for (const el of statCounters) {
        const rawTarget = Number(el.dataset.count || '0');
        const suffix = el.dataset.suffix || '';
        if (!Number.isFinite(rawTarget) || rawTarget <= 0) continue;
        const counter = { value: 0 };
        gsap.to(counter, {
          value: rawTarget,
          duration: 0.9,
          ease: 'power2.out',
          scrollTrigger: {
            trigger: el,
            start: 'top 90%',
            once: true,
          },
          onUpdate: () => {
            el.textContent = `${Math.round(counter.value)}${suffix}`;
          },
        });
      }

      const blobDrifts = gsap.utils.toArray<HTMLElement>('[data-blob-drift]', root);
      blobDrifts.forEach((blob, idx) => {
        const duration = 18 + (idx % 3) * 4;
        const xShift = idx % 2 === 0 ? 12 : -12;
        const yShift = idx % 2 === 0 ? -14 : 14;
        gsap.to(blob, {
          x: xShift,
          y: yShift,
          duration,
          repeat: -1,
          yoyo: true,
          ease: 'sine.inOut',
        });
      });

      const blobParallax = gsap.utils.toArray<HTMLElement>('[data-blob-parallax]', root);
      blobParallax.forEach((wrap, idx) => {
        const shift = idx % 2 === 0 ? 32 : -28;
        gsap.to(wrap, {
          y: shift,
          ease: 'none',
          scrollTrigger: {
            trigger: wrap.parentElement || root,
            start: 'top bottom',
            end: 'bottom top',
            scrub: true,
          },
        });
      });
    }, root);

    return () => {
      ctx.revert();
    };
  }, []);

  useEffect(() => {
    ScrollTrigger.refresh();
  }, [data, ratesData]);

  const showcaseList = useMemo(() => {
    const live = (data?.showcase ?? []).slice(0, 4);
    if (live.length > 0) return live;
    if (loadFailed) return BUNDLED_SHOWCASE_REELS;
    return [];
  }, [data?.showcase, loadFailed]);
  const safeShowcaseIdx = showcaseList.length > 0 ? activeShowcaseIdx % showcaseList.length : 0;
  const activeReel = showcaseList[safeShowcaseIdx];
  const activeCaptions = activeReel?.captions?.length
    ? activeReel.captions
    : activeReel?.hook_line
    ? [activeReel.hook_line]
    : [];
  const activeCaptionIdx = activeCaptions.length > 0 ? captionIdx % activeCaptions.length : 0;
  const activeCaption = activeCaptions[activeCaptionIdx] ?? '';
  const totalDuration = activeReel?.duration_s ?? 30;
  const captionStepFraction =
    activeCaptions.length > 0 ? (activeCaptionIdx + 1) / activeCaptions.length : 0.62;
  const elapsedSeconds = Math.max(1, Math.round(totalDuration * captionStepFraction));

  const availableCurrencies = useMemo(() => {
    const rateKeys = ratesData?.rates ? Object.keys(ratesData.rates) : [];
    const baseList = CURRENCY_OPTIONS.filter(
      (opt) => rateKeys.length === 0 || Boolean(ratesData?.rates[opt.code]),
    );
    const knownCodes = new Set(baseList.map((o) => o.code));
    if (ratesData?.detectedCurrency && !knownCodes.has(ratesData.detectedCurrency)) {
      baseList.unshift({
        code: ratesData.detectedCurrency,
        name: getCurrencyName(ratesData.detectedCurrency),
      });
    }
    const q = currencyQuery.trim().toLowerCase();
    if (!q) return baseList;
    return baseList.filter(
      (opt) => opt.code.toLowerCase().includes(q) || opt.name.toLowerCase().includes(q),
    );
  }, [ratesData, currencyQuery]);

  const handleSelectCurrency = (code: string) => {
    setSelectedCurrency(code);
    setCurrencyDropdownOpen(false);
    setCurrencyQuery('');
    try {
      window.localStorage.setItem(CURRENCY_STORAGE_KEY, code);
    } catch {
      // Ignore storage errors
    }
  };

  const handleWatchDemo = () => {
    setDemoCanvasOpen(true);
    setIsPreviewPlaying(true);
    setCaptionIdx(0);
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    studioRef.current?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
  };

  const plansList = useMemo(
    () => (data?.plans ?? []).filter((p) => p.code !== 'topup'),
    [data?.plans],
  );

  const hasSampleTestimonials = LANDING_TESTIMONIALS.some((item) => item.sample);

  const faqs = useMemo(() => {
    const extraMethods =
      ENABLED_PAYMENT_METHODS.length > 0
        ? ` (${ENABLED_PAYMENT_METHODS.map((m) => m.label).join(', ')})`
        : '';
    return [
      { q: t('landing.faq1Q'), a: t('landing.faq1A') },
      { q: t('landing.faq2Q'), a: t('landing.faq2A') },
      { q: t('landing.faq3Q'), a: t('landing.faq3A') },
      { q: t('landing.faq4Q'), a: `${t('landing.faq4A')}${extraMethods}` },
      { q: t('landing.faq5Q'), a: t('landing.faq5A') },
      { q: t('landing.faq6Q'), a: t('landing.faq6A') },
      { q: t('landing.faq7Q'), a: t('landing.faq7A') },
    ];
  }, []);

  const rawSupportUrl = data?.whatsappSupportUrl?.trim() ?? '';
  const showSupportLink = Boolean(rawSupportUrl && !rawSupportUrl.endsWith('600000000'));

  return (
    <div ref={rootRef} className="landing-root">
      {/* Header */}
      <header className="landing-header">
        <div className="landing-w landing-header-inner">
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
            <button
              type="button"
              className="landing-icon-btn landing-menu-btn"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={t('nav.openMenu')}
              aria-expanded={mobileMenuOpen}
            >
              <Menu className="w-[18px] h-[18px]" strokeWidth={2} />
            </button>
            <a href="#top" className="landing-brand-wrap" style={{ textDecoration: 'none' }}>
              <BrandMark />
            </a>
          </div>

          <nav className="landing-header-nav" aria-label="Primary navigation">
            <a href="#products">{t('landing.navProducts')}</a>
            <a href="#pricing">{t('landing.navPricing')}</a>
            <a href="#faq">{t('landing.navFaq')}</a>
            <button type="button" onClick={() => onStartAuth('login')}>
              {t('nav.signIn')}
            </button>
          </nav>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div className="landing-header-desktop-only">
              <PWAInstallButton variant="ghost" />
            </div>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={t('nav.themeToggle')}
              title={theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')}
              className="landing-icon-btn landing-header-desktop-only"
            >
              {theme === 'dark' ? (
                <Sun className="w-4 h-4 text-[#FF6A1A]" />
              ) : (
                <Moon className="w-4 h-4" />
              )}
            </button>
            <button
              type="button"
              className="landing-btn landing-btn-p landing-btn-sm"
              onClick={() => onStartAuth('signup')}
            >
              {t('nav.create')}
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 flex"
          role="dialog"
          aria-modal="true"
          aria-label={t('nav.menuTitle')}
        >
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div
            className="relative z-10 w-[min(86vw,340px)] h-full flex flex-col overflow-hidden"
            style={{
              backgroundColor: 'var(--l-card)',
              borderRight: '1px solid var(--l-line)',
              color: 'var(--l-ink)',
            }}
          >
            <div
              className="h-[68px] px-5 flex items-center justify-between gap-3 shrink-0"
              style={{ borderBottom: '1px solid var(--l-line)' }}
            >
              <a
                href="#top"
                onClick={() => setMobileMenuOpen(false)}
                className="landing-brand-wrap"
                style={{ textDecoration: 'none' }}
              >
                <BrandMark />
              </a>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label={t('nav.closeMenu')}
                className="landing-icon-btn"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <nav className="flex-1 overflow-y-auto p-4 flex flex-col gap-1">
              {[
                { href: '#products', label: t('landing.navProducts') },
                { href: '#pricing', label: t('landing.navPricing') },
                { href: '#faq', label: t('landing.navFaq') },
              ].map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="min-h-[44px] px-3 rounded-xl flex items-center text-[15px] font-medium"
                  style={{ color: 'var(--l-ink)', textDecoration: 'none' }}
                >
                  {link.label}
                </a>
              ))}

              <div
                className="pt-4 mt-3 flex flex-col gap-3"
                style={{ borderTop: '1px solid var(--l-line)' }}
              >
                <div
                  className="grid grid-cols-2 gap-1 p-1 rounded-xl"
                  style={{
                    backgroundColor: 'var(--l-bg)',
                    border: '1px solid var(--l-line)',
                  }}
                  role="group"
                  aria-label={t('nav.themeToggle')}
                >
                  <button
                    type="button"
                    onClick={() => setTheme('light')}
                    className="min-h-[38px] rounded-lg text-xs font-medium flex items-center justify-center gap-1.5"
                    style={{
                      backgroundColor: theme === 'light' ? 'var(--l-card)' : 'transparent',
                      color: theme === 'light' ? 'var(--l-ink)' : 'var(--l-mut)',
                      border: theme === 'light' ? '1px solid var(--l-line)' : '1px solid transparent',
                    }}
                  >
                    <Sun className="w-3.5 h-3.5" />
                    <span>{t('nav.themeLight')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTheme('dark')}
                    className="min-h-[38px] rounded-lg text-xs font-medium flex items-center justify-center gap-1.5"
                    style={{
                      backgroundColor: theme === 'dark' ? 'var(--l-ort)' : 'transparent',
                      color: theme === 'dark' ? 'var(--l-ort-ink)' : 'var(--l-mut)',
                      border: theme === 'dark' ? '1px solid var(--l-or)' : '1px solid transparent',
                    }}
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
                  className="landing-btn"
                  style={{ width: '100%' }}
                >
                  {t('nav.signIn')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onStartAuth('signup');
                  }}
                  className="landing-btn landing-btn-p"
                  style={{ width: '100%' }}
                >
                  {t('nav.create')}
                </button>
              </div>
            </nav>
          </div>
        </div>
      )}

      <main id="top" className="landing-main">
        {/* Hero */}
        <section className="landing-hero-section">
          <div
            data-blob-parallax
            className="landing-blob landing-blob-ambient"
            style={{ right: '-120px', top: '-60px', width: '620px', height: '560px' }}
          >
            <svg
              data-blob-drift
              width="620"
              height="560"
              viewBox="0 0 620 560"
              aria-hidden="true"
            >
              <path
                d="M380 40c110-30 220 50 210 170s-90 190-210 200-230-70-220-190S270 70 380 40z"
                fill="#FF6A1A"
                opacity=".16"
              />
            </svg>
          </div>

          <div
            data-blob-parallax
            className="landing-blob landing-blob-ambient"
            style={{ left: '-160px', top: '320px', width: '460px', height: '420px' }}
          >
            <svg
              data-blob-drift
              width="460"
              height="420"
              viewBox="0 0 460 420"
              aria-hidden="true"
            >
              <path
                d="M200 30c110-20 210 60 190 160s-100 180-200 170S10 280 30 180 100 50 200 30z"
                fill="#6C5CE7"
                opacity=".13"
              />
            </svg>
          </div>

          <div className="landing-w landing-hero">
            <div className="landing-hero-copy" data-reveal style={{ position: 'relative', zIndex: 1 }}>
              <span className="landing-pill">{t('landing.heroPill')}</span>
              <h1>{t('landing.heroTitle')}</h1>
              <p className="landing-lead">{t('landing.heroSubtitle')}</p>
              <div className="landing-row">
                <button
                  type="button"
                  className="landing-btn landing-btn-p"
                  onClick={() => onStartAuth('signup')}
                >
                  {t('landing.heroCtaPrimary')}
                </button>
                <button
                  type="button"
                  className="landing-btn"
                  onClick={handleWatchDemo}
                >
                  {t('landing.heroCtaSecondary')}
                </button>
              </div>
            </div>

            <div ref={studioRef} className="landing-studio" data-reveal>
              <div className="landing-prompt">
                <span className="landing-prompt-text">
                  {activeReel?.hook_line || activeReel?.title || t('landing.studioFallbackPrompt')}
                </span>
                <button
                  type="button"
                  className="landing-prompt-chip"
                  onClick={() => onStartAuth('signup')}
                >
                  {t('landing.studioGenerate')}
                </button>
              </div>

              {demoCanvasOpen ? (
                <ShowcaseCanvasPlayer
                  reels={showcaseList.length > 0 ? showcaseList : BUNDLED_SHOWCASE_REELS}
                  activeIdx={safeShowcaseIdx}
                  playing={isPreviewPlaying}
                  captionIdx={captionIdx}
                  onSelectReel={(idx) => {
                    setActiveShowcaseIdx(idx);
                    setCaptionIdx(0);
                    setIsPreviewPlaying(true);
                  }}
                  onCloseCanvas={() => setDemoCanvasOpen(false)}
                  closeLabel={t('landing.studioFramesBack')}
                />
              ) : showcaseList.length > 0 ? (
                <div className="landing-scenes">
                  {showcaseList.map((item, idx) => {
                    const isActive = idx === safeShowcaseIdx;
                    const tileCaption = isActive
                      ? activeCaption
                      : item.captions?.[0] || item.hook_line || item.title;
                    const tileFailed = failedShowcaseIds[item.id];
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setActiveShowcaseIdx(idx);
                          setCaptionIdx(0);
                          setDemoCanvasOpen(true);
                          setIsPreviewPlaying(true);
                        }}
                        aria-label={t('landing.playerSelectReelAria', { title: item.title })}
                        className={`landing-sc ${isActive ? 'is-active' : ''}`}
                        style={{
                          backgroundColor: SHOWCASE_TILE_TINTS[idx % SHOWCASE_TILE_TINTS.length],
                        }}
                      >
                        {item.cover_url && !tileFailed && (
                          <img
                            src={item.cover_url}
                            alt=""
                            referrerPolicy="no-referrer"
                            onError={() =>
                              setFailedShowcaseIds((prev) => ({ ...prev, [item.id]: true }))
                            }
                          />
                        )}
                        {tileCaption && <em>{tileCaption}</em>}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="landing-scenes" aria-hidden="true">
                  {[0, 1, 2, 3].map((k) => (
                    <div
                      key={k}
                      className="landing-sc landing-skel animate-pulse"
                    />
                  ))}
                </div>
              )}

              <div className="landing-tl">
                <button
                  type="button"
                  className="landing-tl-btn"
                  onClick={() => {
                    if (!demoCanvasOpen) {
                      setDemoCanvasOpen(true);
                      setIsPreviewPlaying(true);
                    } else {
                      setIsPreviewPlaying((p) => !p);
                    }
                  }}
                  aria-label={isPreviewPlaying && demoCanvasOpen ? t('landing.playerPause') : t('landing.playerPlay')}
                >
                  {isPreviewPlaying && demoCanvasOpen ? (
                    <Pause className="w-3 h-3 fill-current" />
                  ) : (
                    <Play className="w-3 h-3 fill-current ml-0.5" />
                  )}
                </button>
                <span className="landing-tl-bar">
                  <span
                    className="landing-tl-fill"
                    style={{ width: `${Math.round(captionStepFraction * 100)}%` }}
                  />
                </span>
                <span>
                  {formatTimer(elapsedSeconds)} / {formatTimer(totalDuration)}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* Stats Row */}
        <div className="landing-w" data-reveal>
          <div className="landing-stats">
            <div>
              <strong data-count="1080" data-suffix="p">
                {t('landing.statQualityValue')}
              </strong>
              <span className="landing-stat-label">
                {t('landing.statQualityLabel')}
                <InfoHint
                  text={t('landing.statQualityHint')}
                  label={t('landing.infoHintAria', { topic: t('landing.statQualityLabel') })}
                />
              </span>
            </div>

            <div>
              <strong data-count="15" data-suffix=" min">
                {t('landing.statLengthValue')}
              </strong>
              <span className="landing-stat-label">
                {t('landing.statLengthLabel')}
                <InfoHint
                  text={t('landing.statLengthHint')}
                  label={t('landing.infoHintAria', { topic: t('landing.statLengthLabel') })}
                />
              </span>
            </div>

            <div>
              <strong>{t('landing.statLanguagesValue')}</strong>
              <span className="landing-stat-label">
                {t('landing.statLanguagesLabel')}
                <InfoHint
                  text={t('landing.statLanguagesHint')}
                  label={t('landing.infoHintAria', { topic: t('landing.statLanguagesLabel') })}
                />
              </span>
            </div>

            <div>
              <strong data-count="3" data-suffix=" ratios">
                {t('landing.statRatiosValue')}
              </strong>
              <span className="landing-stat-label">
                {t('landing.statRatiosLabel')}
                <InfoHint
                  text={t('landing.statRatiosHint')}
                  label={t('landing.infoHintAria', { topic: t('landing.statRatiosLabel') })}
                />
              </span>
            </div>
          </div>
        </div>

        {/* Products (#products) */}
        <section id="products" className="landing-section scroll-mt-16">
          <div
            data-blob-parallax
            className="landing-blob landing-blob-ambient"
            style={{ right: '-140px', top: '40px', width: '420px', height: '420px' }}
          >
            <svg
              data-blob-drift
              width="420"
              height="420"
              viewBox="0 0 420 420"
              aria-hidden="true"
            >
              <path
                d="M210 20c100 0 190 80 180 180s-90 190-190 180S20 290 30 190 110 20 210 20z"
                fill="#6C5CE7"
                opacity=".1"
              />
            </svg>
          </div>

          <div className="landing-w">
            <div className="landing-head" data-reveal>
              <h2>{t('landing.productsHeading')}</h2>
              <p className="landing-lead">{t('landing.productsSubheading')}</p>
            </div>

            <div className="landing-grid2" data-stagger-group>
              {/* Reels */}
              <div className="landing-pc" data-stagger-item>
                <div className="landing-vis" style={{ backgroundColor: 'var(--l-ort)' }}>
                  <svg width="110" height="190" viewBox="0 0 110 190" aria-hidden="true">
                    <rect x="3" y="3" width="104" height="184" rx="18" fill="#fff" stroke="#14121F" strokeWidth="3" />
                    <rect x="14" y="16" width="82" height="110" rx="10" fill="#FFD9C2" />
                    <circle cx="55" cy="62" r="16" fill="#FF6A1A" />
                    <rect x="22" y="138" width="66" height="14" rx="7" fill="#14121F" />
                    <rect x="34" y="160" width="42" height="8" rx="4" fill="#E9E7F0" />
                  </svg>
                </div>
                <div className="landing-pc-title">
                  <h3>{t('landing.productReelsTitle')}</h3>
                  <InfoHint
                    text={t('landing.productReelsHint')}
                    label={t('landing.infoHintAria', { topic: t('landing.productReelsTitle') })}
                  />
                </div>
                <p className="landing-pc-desc">{t('landing.productReelsDesc')}</p>
              </div>

              {/* AI Video */}
              <div className="landing-pc" data-stagger-item>
                <div className="landing-vis" style={{ backgroundColor: 'var(--l-vit)' }}>
                  <svg width="250" height="150" viewBox="0 0 250 150" aria-hidden="true">
                    <rect x="3" y="3" width="244" height="120" rx="16" fill="#fff" stroke="#14121F" strokeWidth="3" />
                    <circle cx="125" cy="63" r="24" fill="#6C5CE7" />
                    <path d="M118 52l18 11-18 11z" fill="#fff" />
                    <rect x="20" y="136" width="210" height="6" rx="3" fill="#E9E7F0" />
                    <rect x="20" y="136" width="120" height="6" rx="3" fill="#6C5CE7" />
                  </svg>
                </div>
                <div className="landing-pc-title">
                  <h3>{t('landing.productVideoTitle')}</h3>
                  <InfoHint
                    text={t('landing.productVideoHint')}
                    label={t('landing.infoHintAria', { topic: t('landing.productVideoTitle') })}
                  />
                </div>
                <p className="landing-pc-desc">{t('landing.productVideoDesc')}</p>
              </div>

              {/* Talking Avatar */}
              <div className="landing-pc" data-stagger-item>
                <div className="landing-vis" style={{ backgroundColor: 'var(--l-mint)' }}>
                  <svg width="230" height="150" viewBox="0 0 230 150" aria-hidden="true">
                    <circle cx="70" cy="62" r="42" fill="#fff" stroke="#14121F" strokeWidth="3" />
                    <circle cx="56" cy="58" r="4" fill="#14121F" />
                    <circle cx="84" cy="58" r="4" fill="#14121F" />
                    <path d="M56 78q14 10 28 0" stroke="#14121F" strokeWidth="3" fill="none" strokeLinecap="round" />
                    <g fill="#1D9E75">
                      <rect x="130" y="54" width="8" height="20" rx="4" />
                      <rect x="146" y="40" width="8" height="48" rx="4" />
                      <rect x="162" y="48" width="8" height="32" rx="4" />
                      <rect x="178" y="34" width="8" height="60" rx="4" />
                      <rect x="194" y="52" width="8" height="24" rx="4" />
                    </g>
                  </svg>
                </div>
                <div className="landing-pc-title">
                  <h3>{t('landing.productAvatarTitle')}</h3>
                  <InfoHint
                    text={t('landing.productAvatarHint')}
                    label={t('landing.infoHintAria', { topic: t('landing.productAvatarTitle') })}
                  />
                </div>
                <p className="landing-pc-desc">{t('landing.productAvatarDesc')}</p>
              </div>

              {/* UGC Ads */}
              <div className="landing-pc" data-stagger-item>
                <div className="landing-vis" style={{ backgroundColor: 'var(--l-sun)' }}>
                  <svg width="250" height="150" viewBox="0 0 250 150" aria-hidden="true">
                    <rect x="20" y="30" width="80" height="100" rx="14" fill="#fff" stroke="#14121F" strokeWidth="3" />
                    <rect x="38" y="62" width="44" height="52" rx="8" fill="#FF6A1A" />
                    <rect x="118" y="20" width="44" height="78" rx="8" fill="#fff" stroke="#14121F" strokeWidth="2.5" />
                    <rect x="172" y="20" width="58" height="72" rx="8" fill="#fff" stroke="#14121F" strokeWidth="2.5" />
                    <rect x="118" y="108" width="52" height="30" rx="8" fill="#14121F" />
                  </svg>
                </div>
                <div className="landing-pc-title">
                  <h3>{t('landing.productUgcTitle')}</h3>
                  <InfoHint
                    text={t('landing.productUgcHint')}
                    label={t('landing.infoHintAria', { topic: t('landing.productUgcTitle') })}
                  />
                </div>
                <p className="landing-pc-desc">{t('landing.productUgcDesc')}</p>
              </div>
            </div>

            {/* Compact horizontal Visual styles strip */}
            {(data?.styles?.length ?? 0) > 0 && (
              <div className="landing-styles-strip-wrap" data-reveal>
                <div className="landing-styles-strip-header">
                  <h3>{t('landing.stylesStripTitle')}</h3>
                </div>
                <div className="landing-styles-strip">
                  {data?.styles.map((st, idx) => (
                    <div key={st.id} className="landing-style-tile">
                      <div className="landing-style-cover">
                        <StyleCoverPreview
                          coverUrl={st.cover_thumb_url || st.cover_asset_url}
                          placeholder={st.cover_placeholder}
                          name={st.name}
                          slug={st.slug}
                          compact
                          fetchPriority={idx < 4 ? 'auto' : 'low'}
                        />
                      </div>
                      <p className="landing-style-name">{st.name}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Voices & sound band */}
        <section className="landing-section landing-band">
          <div className="landing-w">
            <div className="landing-head" data-reveal>
              <h2>{t('landing.audioHeading')}</h2>
              <p className="landing-lead">{t('landing.audioSubheading')}</p>
            </div>
            <div className="landing-who" data-stagger-group>
              <div data-stagger-item>
                <h3>{t('landing.audioNarrationTitle')}</h3>
                <p className="landing-small">{t('landing.audioNarrationDesc')}</p>
              </div>
              <div data-stagger-item>
                <h3>{t('landing.audioMusicTitle')}</h3>
                <p className="landing-small">{t('landing.audioMusicDesc')}</p>
              </div>
              <div data-stagger-item>
                <h3>{t('landing.audioSfxTitle')}</h3>
                <p className="landing-small">{t('landing.audioSfxDesc')}</p>
              </div>
            </div>
          </div>
        </section>

        {/* Who it's for */}
        <section className="landing-section">
          <div className="landing-w">
            <div className="landing-head" data-reveal>
              <h2>{t('landing.whoHeading')}</h2>
            </div>
            <div className="landing-who" data-stagger-group>
              <div data-stagger-item>
                <h3>{t('landing.whoCreatorsTitle')}</h3>
                <p className="landing-small">{t('landing.whoCreatorsDesc')}</p>
              </div>
              <div data-stagger-item>
                <h3>{t('landing.whoSellersTitle')}</h3>
                <p className="landing-small">{t('landing.whoSellersDesc')}</p>
              </div>
              <div data-stagger-item>
                <h3>{t('landing.whoTeamsTitle')}</h3>
                <p className="landing-small">{t('landing.whoTeamsDesc')}</p>
              </div>
            </div>
          </div>
        </section>

        {/* Pricing (#pricing) */}
        <section id="pricing" className="landing-section landing-band scroll-mt-16">
          <div
            data-blob-parallax
            className="landing-blob landing-blob-ambient"
            style={{ left: '-120px', top: '0', width: '360px', height: '360px' }}
          >
            <svg
              data-blob-drift
              width="360"
              height="360"
              viewBox="0 0 360 360"
              aria-hidden="true"
            >
              <path
                d="M180 20c90 0 160 70 150 160s-70 160-160 150S20 260 30 170 90 20 180 20z"
                fill="#FF6A1A"
                opacity=".1"
              />
            </svg>
          </div>

          <div className="landing-w">
            <div className="landing-head" style={{ maxWidth: 'none' }} data-reveal>
              <h2>{t('landing.pricingHeading')}</h2>
              <p className="landing-lead" style={{ maxWidth: '520px' }}>
                {t('landing.pricingSubheading')}
              </p>

              {ratesData && !ratesError && (
                <div ref={currencyRef} className="landing-cur-wrap">
                  <div className="landing-cur">
                    <button
                      type="button"
                      className="landing-cur-trigger"
                      aria-label={t('landing.currencyChangeAria')}
                      aria-expanded={currencyDropdownOpen}
                      aria-haspopup="listbox"
                      onClick={() => setCurrencyDropdownOpen((prev) => !prev)}
                    >
                      <span>
                        {selectedCurrency} · {getCurrencyName(selectedCurrency)}
                      </span>
                      <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--l-mut)' }} />
                    </button>
                    <InfoHint
                      text={t('landing.currencyHint')}
                      label={t('landing.currencyHintAria')}
                    />
                  </div>

                  {currencyDropdownOpen && (
                    <div className="landing-cur-dropdown" role="dialog" aria-label={t('landing.currencyChangeAria')}>
                      <input
                        type="text"
                        value={currencyQuery}
                        onChange={(e) => setCurrencyQuery(e.target.value)}
                        placeholder={t('landing.currencySearchPlaceholder')}
                        aria-label={t('landing.currencySearchPlaceholder')}
                        className="landing-cur-search"
                        autoFocus
                      />
                      <div className="landing-cur-list" role="listbox">
                        {availableCurrencies.length === 0 ? (
                          <div className="px-2.5 py-2 text-[13px]" style={{ color: 'var(--l-mut)' }}>
                            {t('landing.currencyNoMatch')}
                          </div>
                        ) : (
                          availableCurrencies.map((opt) => {
                            const selected = opt.code === selectedCurrency;
                            return (
                              <button
                                key={opt.code}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                onClick={() => handleSelectCurrency(opt.code)}
                                className={`landing-cur-opt ${selected ? 'is-selected' : ''}`}
                              >
                                <span>{opt.name}</span>
                                <span style={{ color: 'var(--l-mut)', fontWeight: 500 }}>{opt.code}</span>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {(!data && !loadFailed) || ratesLoading ? (
              <div className="landing-price" aria-hidden="true">
                {[0, 1, 2, 3].map((k) => (
                  <div
                    key={k}
                    className="landing-pl landing-skel animate-pulse"
                    style={{ minHeight: '280px' }}
                  />
                ))}
              </div>
            ) : loadFailed ? (
              <div
                className="landing-pl"
                style={{
                  flexDirection: 'row',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <p className="landing-small">{t('billing.loadError')}</p>
                <SecondaryButton onClick={fetchLanding}>{t('common.retry')}</SecondaryButton>
              </div>
            ) : (
              <div className="landing-price" data-stagger-group>
                {plansList.map((plan) => {
                  const isFree = plan.price_xaf === 0 || plan.code === 'free';
                  const isFeatured = plan.code === 'creator';
                  const activeCurrency =
                    ratesData && !ratesError ? selectedCurrency : BASE_PLAN_CURRENCY;

                  let displayPrice: string;
                  if (isFree) {
                    displayPrice = formatLandingCurrency(0, activeCurrency, true);
                  } else if (ratesData && !ratesError) {
                    const converted = convertFromBaseCurrency(
                      plan.price_xaf,
                      selectedCurrency,
                      ratesData.rates,
                    );
                    displayPrice =
                      converted !== null
                        ? formatLandingCurrency(converted, selectedCurrency, true)
                        : formatLandingCurrency(plan.price_xaf, BASE_PLAN_CURRENCY, false);
                  } else {
                    displayPrice = formatLandingCurrency(plan.price_xaf, BASE_PLAN_CURRENCY, false);
                  }

                  const creditsStr = plan.credits.toLocaleString('en-US');
                  let bullets: string[];
                  if (isFree) {
                    bullets = [
                      t('landing.planStarterCredits', { credits: creditsStr }),
                      t('landing.planFreeBullet2'),
                      t('landing.planFreeBullet3'),
                    ];
                  } else if (plan.code === 'starter') {
                    bullets = [
                      t('landing.planCreditsLine', { credits: creditsStr }),
                      t('landing.planStarterBullet2'),
                      t('landing.planStarterBullet3'),
                    ];
                  } else if (plan.code === 'creator') {
                    bullets = [
                      t('landing.planCreditsLine', { credits: creditsStr }),
                      t('landing.planCreatorBullet2'),
                      t('landing.planCreatorBullet3'),
                    ];
                  } else {
                    bullets = [
                      t('landing.planCreditsLine', { credits: creditsStr }),
                      t('landing.planProBullet2'),
                      t('landing.planProBullet3'),
                    ];
                  }

                  return (
                    <div
                      key={plan.id}
                      data-stagger-item
                      className={`landing-pl ${isFeatured ? 'is-featured' : ''}`}
                    >
                      <h3>{plan.name}</h3>
                      <strong className="landing-pl-price">
                        {displayPrice}
                        {!isFree && <small> {t('landing.planPerMonth')}</small>}
                      </strong>
                      <ul>
                        {bullets.map((line) => (
                          <li key={line}>
                            <span className="landing-pl-check" aria-hidden="true">
                              ✓
                            </span>
                            <span>{line}</span>
                          </li>
                        ))}
                      </ul>
                      <button
                        type="button"
                        onClick={() => onStartAuth('signup')}
                        className={`landing-btn ${isFeatured ? 'landing-btn-p' : ''}`}
                      >
                        {isFree
                          ? t('landing.planStartFree')
                          : t('landing.planChoose', { name: plan.name })}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Reviews */}
        <section className="landing-section">
          <div className="landing-w">
            <div className="landing-head" data-reveal>
              <h2>{t('landing.reviewsHeading')}</h2>
              {hasSampleTestimonials && (
                <p className="landing-small" style={{ marginTop: '10px' }}>
                  {t('landing.reviewsSampleNote')}
                </p>
              )}
            </div>

            <div className="landing-q" data-stagger-group>
              {LANDING_TESTIMONIALS.map((item, idx) => {
                const avatarBg =
                  item.avatarTone === 'orange'
                    ? 'var(--l-av-1)'
                    : item.avatarTone === 'violet'
                    ? 'var(--l-av-2)'
                    : 'var(--l-av-3)';
                return (
                  <div key={`${item.role}-${idx}`} data-stagger-item>
                    <p>“{item.quote}”</p>
                    <span className="landing-av">
                      <span
                        className="landing-av-circle"
                        style={{ backgroundColor: avatarBg }}
                        aria-hidden="true"
                      />
                      <span className="landing-av-meta">
                        <b>{item.name}</b>
                        <span>{item.role}</span>
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* FAQ (#faq) */}
        <section id="faq" className="landing-section scroll-mt-16" style={{ paddingTop: 0 }}>
          <div className="landing-w">
            <div className="landing-head" data-reveal>
              <h2>{t('landing.faqHeading')}</h2>
            </div>

            <div className="landing-faq" data-reveal>
              {faqs.map((item, i) => {
                const isOpen = openFaq === i;
                return (
                  <div key={item.q} className="landing-faq-item">
                    <button
                      type="button"
                      className="landing-faq-btn"
                      aria-expanded={isOpen}
                      onClick={() => setOpenFaq(isOpen ? null : i)}
                    >
                      <h3>{item.q}</h3>
                      <span className="landing-faq-glyph" aria-hidden="true">
                        {isOpen ? '–' : '+'}
                      </span>
                    </button>
                    {isOpen && <p className="landing-faq-answer">{item.a}</p>}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Dark CTA panel */}
        <section className="landing-section" style={{ paddingTop: 0 }}>
          <div className="landing-w">
            <div className="landing-cta" data-reveal>
              <div
                data-blob-parallax
                className="landing-blob"
                style={{ left: '-60px', top: '-80px', width: '300px', height: '300px' }}
              >
                <svg
                  data-blob-drift
                  width="300"
                  height="300"
                  viewBox="0 0 300 300"
                  aria-hidden="true"
                >
                  <path
                    d="M150 20c80 0 140 60 130 130s-60 130-130 130S20 220 30 150 70 20 150 20z"
                    fill="#FF6A1A"
                    opacity=".35"
                  />
                </svg>
              </div>

              <div
                data-blob-parallax
                className="landing-blob"
                style={{ right: '-60px', bottom: '-90px', width: '320px', height: '320px' }}
              >
                <svg
                  data-blob-drift
                  width="320"
                  height="320"
                  viewBox="0 0 320 320"
                  aria-hidden="true"
                >
                  <path
                    d="M160 20c90 0 150 70 140 150s-70 140-150 130S20 240 30 160 70 20 160 20z"
                    fill="#6C5CE7"
                    opacity=".4"
                  />
                </svg>
              </div>

              <div style={{ position: 'relative', zIndex: 1 }}>
                <h2>{t('landing.finalCtaTitle')}</h2>
                <p>{t('landing.finalCtaSubtitle')}</p>
                <button
                  type="button"
                  className="landing-btn"
                  onClick={() => onStartAuth('signup')}
                >
                  {t('landing.finalCtaButton')}
                </button>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="landing-footer">
        <div className="landing-w landing-footer-inner">
          <div className="landing-brand-wrap">
            <BrandMark />
          </div>
          <nav className="landing-footer-nav" aria-label="Footer navigation">
            <button type="button" onClick={() => setLegalModal('terms')}>
              {t('landing.footerTerms')}
            </button>
            <button type="button" onClick={() => setLegalModal('privacy')}>
              {t('landing.footerPrivacy')}
            </button>
            {showSupportLink && (
              <a href={rawSupportUrl} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>
                {t('landing.footerContact')}
              </a>
            )}
          </nav>
          <span className="landing-footer-copy">{t('landing.footerCopy')}</span>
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
