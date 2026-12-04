import React, { useEffect, useState } from 'react';
import { Palette } from 'lucide-react';

interface StyleCoverTheme {
  bg: string;
  accent: string;
  ink: string;
  sub: string;
}

const STYLE_COVER_THEMES: Record<string, StyleCoverTheme> = {
  watercolor_storybook: {
    bg: 'from-[#FDE68A] via-[#FBCFE8] to-[#93C5FD]',
    accent: '#9A3412',
    ink: '#1C1917',
    sub: 'Wash & Ink',
  },
  claymation: {
    bg: 'from-[#FDBA74] via-[#FB923C] to-[#C2410C]',
    accent: '#FFF7ED',
    ink: '#FFFFFF',
    sub: 'Stop-Motion',
  },
  paper_cutout: {
    bg: 'from-[#FED7AA] via-[#FCA5A5] to-[#7C2D12]',
    accent: '#FFF4EC',
    ink: '#FFFFFF',
    sub: 'Layered Craft',
  },
  retro_synthwave: {
    bg: 'from-[#311042] via-[#9D174D] to-[#0E7490]',
    accent: '#22D3EE',
    ink: '#FFFFFF',
    sub: '1980s Neon',
  },
  noir_comic: {
    bg: 'from-[#18181B] via-[#27272A] to-[#09090B]',
    accent: '#FF6A1A',
    ink: '#FAFAF9',
    sub: 'Chiaroscuro',
  },
  pixel_art: {
    bg: 'from-[#1E1B4B] via-[#312E81] to-[#0F766E]',
    accent: '#FACC15',
    ink: '#FFFFFF',
    sub: '16-Bit Pixel',
  },
  low_poly_3d: {
    bg: 'from-[#0F766E] via-[#0284C7] to-[#1E293B]',
    accent: '#FDE047',
    ink: '#FFFFFF',
    sub: 'Faceted 3D',
  },
  vintage_8mm_film: {
    bg: 'from-[#78350F] via-[#B45309] to-[#292524]',
    accent: '#FEF3C7',
    ink: '#FFFBEB',
    sub: 'Celluloid 8mm',
  },
  oil_painting: {
    bg: 'from-[#1E3A8A] via-[#92400E] to-[#1C1917]',
    accent: '#FBBF24',
    ink: '#FFFBEB',
    sub: 'Impasto Canvas',
  },
  neon_line_art: {
    bg: 'from-[#09090B] via-[#111827] to-[#0F172A]',
    accent: '#FF6A1A',
    ink: '#F8FAFC',
    sub: 'Luminous Stroke',
  },
};

export const StyleCoverPreview: React.FC<{
  coverUrl?: string | null;
  name: string;
  slug: string;
  className?: string;
}> = ({ coverUrl, name, slug, className = '' }) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [coverUrl]);

  const cleanUrl = (coverUrl ?? '').trim();
  const isLegacyBundleAsset = cleanUrl.startsWith('/src/assets/');
  if (cleanUrl && !isLegacyBundleAsset && !imgFailed) {
    return (
      <div className={`relative w-full aspect-[3/4] bg-[#EAE7E3] dark:bg-[#241F1C] overflow-hidden ${className}`}>
        <img
          src={cleanUrl}
          alt={name}
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-cover"
        />
      </div>
    );
  }

  const theme = STYLE_COVER_THEMES[slug] ?? {
    bg: 'from-[#292524] via-[#44403C] to-[#1C1917]',
    accent: '#FF6A1A',
    ink: '#FAFAF9',
    sub: 'Visual Style',
  };
  const initial = (name.trim().charAt(0) || 'S').toUpperCase();

  return (
    <div
      className={`relative w-full aspect-[3/4] bg-gradient-to-br ${theme.bg} flex flex-col justify-between p-3 overflow-hidden select-none ${className}`}
    >
      <svg
        viewBox="0 0 120 160"
        aria-hidden="true"
        className="absolute inset-0 w-full h-full opacity-25 pointer-events-none"
      >
        <circle cx="92" cy="34" r="28" fill={theme.accent} />
        <path d="M0 125 L48 82 L88 112 L120 74 L120 160 L0 160 Z" fill={theme.accent} />
      </svg>

      <div className="relative z-10 flex items-center justify-between">
        <span
          className="w-7 h-7 rounded-lg flex items-center justify-center bg-black/25 backdrop-blur-xs text-xs font-display font-bold"
          style={{ color: theme.accent }}
        >
          {initial}
        </span>
        <span
          className="w-6 h-6 rounded-md flex items-center justify-center bg-black/15"
          style={{ color: theme.ink }}
        >
          <Palette className="w-3.5 h-3.5" />
        </span>
      </div>

      <div className="relative z-10 space-y-0.5">
        <p
          className="text-[10px] font-semibold uppercase tracking-wider opacity-85"
          style={{ color: theme.ink }}
        >
          {theme.sub}
        </p>
        <p
          className="font-display text-sm font-bold leading-tight line-clamp-2"
          style={{ color: theme.ink }}
        >
          {name}
        </p>
      </div>
    </div>
  );
};
