import React, { useEffect, useState } from 'react';
import { Palette } from 'lucide-react';

interface StyleCoverTheme {
  bg: string;
  accent: string;
  ink: string;
  sub: string;
  dominant: string;
}

const STYLE_COVER_THEMES: Record<string, StyleCoverTheme> = {
  stickman: {
    bg: 'from-[#18181B] via-[#27272A] to-[#B45309]',
    accent: '#FBBF24',
    ink: '#FAFAF9',
    sub: '2D Kinetic Ink',
    dominant: '#27272A',
  },
  flat_illustration: {
    bg: 'from-[#FDBA74] via-[#E07A5F] to-[#3D405B]',
    accent: '#FEF3C7',
    ink: '#FFFFFF',
    sub: 'Editorial Vector',
    dominant: '#E07A5F',
  },
  comic_book: {
    bg: 'from-[#292524] via-[#9A3412] to-[#0F172A]',
    accent: '#FACC15',
    ink: '#FFFBEB',
    sub: 'Graphic Novel',
    dominant: '#44403C',
  },
  japanese_anime: {
    bg: 'from-[#1E3A8A] via-[#DB2777] to-[#F59E0B]',
    accent: '#FDE68A',
    ink: '#FFFFFF',
    sub: 'Cel Shaded Anime',
    dominant: '#3B2F63',
  },
  ghibli_anime: {
    bg: 'from-[#BAE6FD] via-[#6EE7B7] to-[#15803D]',
    accent: '#FEF08A',
    ink: '#1C1917',
    sub: 'Pastoral Gouache',
    dominant: '#34D399',
  },
  cyberpunk_neon: {
    bg: 'from-[#09090B] via-[#4C1D95] to-[#0891B2]',
    accent: '#22D3EE',
    ink: '#F8FAFC',
    sub: 'Neon Megalopolis',
    dominant: '#1E1B4B',
  },
  halloween_dark: {
    bg: 'from-[#1E1B4B] via-[#581C87] to-[#C2410C]',
    accent: '#FB923C',
    ink: '#FFF7ED',
    sub: 'Harvest Gothic',
    dominant: '#311042',
  },
  chinese_animation: {
    bg: 'from-[#7F1D1D] via-[#B45309] to-[#065F46]',
    accent: '#FDE047',
    ink: '#FFFBEB',
    sub: 'Ink & Gold Epic',
    dominant: '#78350F',
  },
  '3d_animated': {
    bg: 'from-[#FDBA74] via-[#F97316] to-[#1E3A8A]',
    accent: '#FEF3C7',
    ink: '#FFFFFF',
    sub: 'Stylized 3D',
    dominant: '#C2410C',
  },
  cinematic_realistic: {
    bg: 'from-[#1C1917] via-[#78350F] to-[#0F172A]',
    accent: '#FCD34D',
    ink: '#FAFAF9',
    sub: '35mm Documentary',
    dominant: '#292524',
  },
  realistic_human: {
    bg: 'from-[#44403C] via-[#92400E] to-[#1C1917]',
    accent: '#FDE68A',
    ink: '#FAFAF9',
    sub: 'Editorial Portrait',
    dominant: '#44403C',
  },
  watercolor_storybook: {
    bg: 'from-[#FDE68A] via-[#FBCFE8] to-[#93C5FD]',
    accent: '#9A3412',
    ink: '#1C1917',
    sub: 'Wash & Ink',
    dominant: '#FBCFE8',
  },
  claymation: {
    bg: 'from-[#FDBA74] via-[#FB923C] to-[#C2410C]',
    accent: '#FFF7ED',
    ink: '#FFFFFF',
    sub: 'Stop-Motion',
    dominant: '#EA580C',
  },
  paper_cutout: {
    bg: 'from-[#FED7AA] via-[#FCA5A5] to-[#7C2D12]',
    accent: '#FFF4EC',
    ink: '#FFFFFF',
    sub: 'Layered Craft',
    dominant: '#C2410C',
  },
  retro_synthwave: {
    bg: 'from-[#311042] via-[#9D174D] to-[#0E7490]',
    accent: '#22D3EE',
    ink: '#FFFFFF',
    sub: '1980s Neon',
    dominant: '#4C1D95',
  },
  noir_comic: {
    bg: 'from-[#18181B] via-[#27272A] to-[#09090B]',
    accent: '#FF6A1A',
    ink: '#FAFAF9',
    sub: 'Chiaroscuro',
    dominant: '#18181B',
  },
  pixel_art: {
    bg: 'from-[#1E1B4B] via-[#312E81] to-[#0F766E]',
    accent: '#FACC15',
    ink: '#FFFFFF',
    sub: '16-Bit Pixel',
    dominant: '#312E81',
  },
  low_poly_3d: {
    bg: 'from-[#0F766E] via-[#0284C7] to-[#1E293B]',
    accent: '#FDE047',
    ink: '#FFFFFF',
    sub: 'Faceted 3D',
    dominant: '#0284C7',
  },
  vintage_8mm_film: {
    bg: 'from-[#78350F] via-[#B45309] to-[#292524]',
    accent: '#FEF3C7',
    ink: '#FFFBEB',
    sub: 'Celluloid 8mm',
    dominant: '#78350F',
  },
  oil_painting: {
    bg: 'from-[#1E3A8A] via-[#92400E] to-[#1C1917]',
    accent: '#FBBF24',
    ink: '#FFFBEB',
    sub: 'Impasto Canvas',
    dominant: '#451A03',
  },
  neon_line_art: {
    bg: 'from-[#09090B] via-[#111827] to-[#0F172A]',
    accent: '#FF6A1A',
    ink: '#F8FAFC',
    sub: 'Luminous Stroke',
    dominant: '#111827',
  },
  // Niche themes
  'psychology-mind': {
    bg: 'from-[#1E293B] via-[#475569] to-[#B45309]',
    accent: '#FCD34D',
    ink: '#F8FAFC',
    sub: 'Mind & Clarity',
    dominant: '#334155',
  },
  'stoic-quotes': {
    bg: 'from-[#292524] via-[#78350F] to-[#D97706]',
    accent: '#FEF3C7',
    ink: '#FFFBEB',
    sub: 'Timeless Resolve',
    dominant: '#44403C',
  },
  'horror-mystery': {
    bg: 'from-[#09090B] via-[#18181B] to-[#7F1D1D]',
    accent: '#F59E0B',
    ink: '#FAFAF9',
    sub: 'Midnight Suspense',
    dominant: '#18181B',
  },
  'short-animated': {
    bg: 'from-[#0D9488] via-[#1E293B] to-[#EA580C]',
    accent: '#FDE68A',
    ink: '#FFFFFF',
    sub: 'Character Fables',
    dominant: '#0F766E',
  },
  'bible-verses': {
    bg: 'from-[#78350F] via-[#D97706] to-[#FEF3C7]',
    accent: '#FFFBEB',
    ink: '#FFFFFF',
    sub: 'Scripture & Light',
    dominant: '#92400E',
  },
};

export const StyleCoverPreview: React.FC<{
  coverUrl?: string | null;
  thumbUrl?: string | null;
  placeholder?: string | null;
  name: string;
  slug: string;
  width?: number;
  height?: number;
  loading?: 'lazy' | 'eager';
  fetchPriority?: 'high' | 'low' | 'auto';
  compact?: boolean;
  subtitle?: string;
  className?: string;
}> = ({
  coverUrl,
  thumbUrl,
  placeholder,
  name,
  slug,
  width = 480,
  height = 640,
  loading = 'lazy',
  fetchPriority = 'low',
  compact = false,
  subtitle,
  className = '',
}) => {
  const cleanUrl = (thumbUrl ?? coverUrl ?? '').trim();
  const cleanPlaceholder = (placeholder ?? '').trim();
  const isDataPlaceholder = cleanPlaceholder.startsWith('data:image/');

  const [imgFailed, setImgFailed] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);

  useEffect(() => {
    setImgFailed(false);
    setImgLoaded(false);
  }, [cleanUrl]);

  const theme = STYLE_COVER_THEMES[slug] ?? {
    bg: 'from-[#292524] via-[#44403C] to-[#1C1917]',
    accent: '#FF6A1A',
    ink: '#FAFAF9',
    sub: subtitle || 'Visual Style',
    dominant: '#292524',
  };
  const initial = (name.trim().charAt(0) || 'S').toUpperCase();
  const isLegacyBundleAsset = cleanUrl.startsWith('/src/assets/');
  const showImage = Boolean(cleanUrl && !isLegacyBundleAsset && !imgFailed);

  return (
    <div
      className={`relative w-full aspect-[3/4] bg-gradient-to-br ${theme.bg} flex flex-col justify-between ${
        compact ? 'p-1.5' : 'p-3'
      } overflow-hidden select-none ${className}`}
    >
      {/* Gradient & decorative silhouette fallback — instant, zero-request, and serves as base while image loads */}
      <svg
        viewBox="0 0 120 160"
        aria-hidden="true"
        className="absolute inset-0 w-full h-full opacity-25 pointer-events-none"
      >
        <circle cx="92" cy="34" r="28" fill={theme.accent} />
        <path d="M0 125 L48 82 L88 112 L120 74 L120 160 L0 160 Z" fill={theme.accent} />
      </svg>

      {!imgLoaded && (
        <>
          <div className="relative z-10 flex items-center justify-between">
            <span
              className={`${
                compact ? 'w-5 h-5 text-[10px] rounded-md' : 'w-7 h-7 text-xs rounded-lg'
              } flex items-center justify-center bg-black/25 backdrop-blur-xs font-display font-bold`}
              style={{ color: theme.accent }}
            >
              {initial}
            </span>
            {!compact && (
              <span
                className="w-6 h-6 rounded-md flex items-center justify-center bg-black/15"
                style={{ color: theme.ink }}
              >
                <Palette className="w-3.5 h-3.5" />
              </span>
            )}
          </div>

          {!compact && (
            <div className="relative z-10 space-y-0.5">
              <p
                className="text-[10px] font-semibold uppercase tracking-wider opacity-85"
                style={{ color: theme.ink }}
              >
                {subtitle || theme.sub}
              </p>
              <p
                className="font-display text-sm font-bold leading-tight line-clamp-2"
                style={{ color: theme.ink }}
              >
                {name}
              </p>
            </div>
          )}
        </>
      )}

      {/* Tiny 20px blurred WebP LQIP placeholder while thumbnail loads */}
      {showImage && isDataPlaceholder && !imgLoaded && (
        <img
          src={cleanPlaceholder}
          alt=""
          aria-hidden="true"
          width={width}
          height={height}
          decoding="async"
          className="absolute inset-0 z-10 w-full h-full object-cover blur-md scale-110 pointer-events-none"
        />
      )}

      {showImage && (
        <img
          src={cleanUrl}
          alt={name}
          width={width}
          height={height}
          referrerPolicy="no-referrer"
          loading={loading}
          decoding="async"
          fetchPriority={fetchPriority}
          onLoad={() => setImgLoaded(true)}
          onError={() => setImgFailed(true)}
          className={`absolute inset-0 z-20 w-full h-full object-cover transition-opacity duration-200 ${
            imgLoaded ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}
    </div>
  );
};
