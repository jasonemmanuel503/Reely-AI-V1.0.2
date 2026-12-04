export const CAPTION_FONTS = [
  'Poppins',
  'Inter',
  'Montserrat',
  'Raleway',
  'Roboto',
  'Jost',
  'Oswald',
  'Bebas Neue',
  'Anton',
  'Lato',
  'Nunito',
  'DM Sans',
  'Plus Jakarta Sans',
  'Bangers',
  'Permanent Marker',
  'Playfair Display',
] as const;

export type CaptionFont = (typeof CAPTION_FONTS)[number];

export const DEFAULT_CAPTION_FONT: CaptionFont = 'Plus Jakarta Sans';

export interface CaptionFontFileSpec {
  fileName: string;
  weight: number;
  style: 'normal' | 'italic';
}

export interface CaptionFontOption {
  family: CaptionFont;
  category: 'geometric' | 'sans' | 'condensed' | 'display' | 'serif';
  license: 'OFL-1.1' | 'Apache-2.0';
  cssFallback: string;
  defaultBoldWeight: number;
  files: CaptionFontFileSpec[];
}

export const CAPTION_FONT_OPTIONS: CaptionFontOption[] = [
  {
    family: 'Poppins',
    category: 'geometric',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'Poppins-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Poppins-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'Poppins-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Poppins-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'Poppins-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Inter',
    category: 'sans',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'Inter-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Inter-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'Inter-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Inter-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'Inter-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Montserrat',
    category: 'geometric',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'Montserrat-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Montserrat-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'Montserrat-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Montserrat-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'Montserrat-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Raleway',
    category: 'sans',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'Raleway-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Raleway-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'Raleway-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Raleway-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'Raleway-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Roboto',
    category: 'sans',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 700,
    files: [
      { fileName: 'Roboto-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Roboto-500.ttf', weight: 500, style: 'normal' },
      { fileName: 'Roboto-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Roboto-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Jost',
    category: 'geometric',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'Jost-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Jost-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'Jost-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Jost-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'Jost-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Oswald',
    category: 'condensed',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 700,
    files: [
      { fileName: 'Oswald-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Oswald-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'Oswald-700.ttf', weight: 700, style: 'normal' },
    ],
  },
  {
    family: 'Bebas Neue',
    category: 'condensed',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 400,
    files: [{ fileName: 'BebasNeue-400.ttf', weight: 400, style: 'normal' }],
  },
  {
    family: 'Anton',
    category: 'condensed',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 400,
    files: [{ fileName: 'Anton-400.ttf', weight: 400, style: 'normal' }],
  },
  {
    family: 'Lato',
    category: 'sans',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 900,
    files: [
      { fileName: 'Lato-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Lato-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Lato-900.ttf', weight: 900, style: 'normal' },
    ],
  },
  {
    family: 'Nunito',
    category: 'sans',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'Nunito-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'Nunito-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'Nunito-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'Nunito-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'Nunito-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'DM Sans',
    category: 'geometric',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'DMSans-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'DMSans-500.ttf', weight: 500, style: 'normal' },
      { fileName: 'DMSans-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'DMSans-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'DMSans-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Plus Jakarta Sans',
    category: 'geometric',
    license: 'OFL-1.1',
    cssFallback: 'sans-serif',
    defaultBoldWeight: 800,
    files: [
      { fileName: 'PlusJakartaSans-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'PlusJakartaSans-500.ttf', weight: 500, style: 'normal' },
      { fileName: 'PlusJakartaSans-600.ttf', weight: 600, style: 'normal' },
      { fileName: 'PlusJakartaSans-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'PlusJakartaSans-800.ttf', weight: 800, style: 'normal' },
      { fileName: 'PlusJakartaSans-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
  {
    family: 'Bangers',
    category: 'display',
    license: 'OFL-1.1',
    cssFallback: 'cursive, sans-serif',
    defaultBoldWeight: 400,
    files: [{ fileName: 'Bangers-400.ttf', weight: 400, style: 'normal' }],
  },
  {
    family: 'Permanent Marker',
    category: 'display',
    license: 'Apache-2.0',
    cssFallback: 'cursive, sans-serif',
    defaultBoldWeight: 400,
    files: [{ fileName: 'PermanentMarker-400.ttf', weight: 400, style: 'normal' }],
  },
  {
    family: 'Playfair Display',
    category: 'serif',
    license: 'OFL-1.1',
    cssFallback: 'Georgia, serif',
    defaultBoldWeight: 700,
    files: [
      { fileName: 'PlayfairDisplay-400.ttf', weight: 400, style: 'normal' },
      { fileName: 'PlayfairDisplay-500.ttf', weight: 500, style: 'normal' },
      { fileName: 'PlayfairDisplay-700.ttf', weight: 700, style: 'normal' },
      { fileName: 'PlayfairDisplay-500Italic.ttf', weight: 500, style: 'italic' },
    ],
  },
];

const FONT_LOOKUP = new Map<string, CaptionFontOption>(
  CAPTION_FONT_OPTIONS.map((opt) => [opt.family.toLowerCase(), opt]),
);

export function getCaptionFontOption(font: string | null | undefined): CaptionFontOption | null {
  if (!font || typeof font !== 'string') return null;
  return FONT_LOOKUP.get(font.trim().toLowerCase()) ?? null;
}

export function normalizeCaptionFont(
  raw: string | null | undefined,
  fallback: string = DEFAULT_CAPTION_FONT,
): string {
  const matched = getCaptionFontOption(raw);
  if (matched) return matched.family;
  const fallbackMatch = getCaptionFontOption(fallback);
  if (fallbackMatch) return fallbackMatch.family;
  return DEFAULT_CAPTION_FONT;
}

const ARABIC_LANGS = new Set(['ar', 'ur', 'fa', 'ps', 'sd', 'ku']);
const DEVANAGARI_LANGS = new Set(['hi', 'mr', 'ne', 'sa', 'bh']);
const BENGALI_LANGS = new Set(['bn', 'as']);
const ETHIOPIC_LANGS = new Set(['am', 'ti']);
const HEBREW_LANGS = new Set(['he', 'iw', 'yi']);
const TAMIL_LANGS = new Set(['ta']);
const THAI_LANGS = new Set(['th']);
const CJK_LANGS = new Set(['zh', 'ja', 'ko', 'yue']);
const CYRILLIC_LANGS = new Set(['ru', 'uk', 'bg', 'sr', 'be', 'kk', 'ky', 'mk']);

const CYRILLIC_CAPABLE_FONTS = new Set<CaptionFont>([
  'Inter',
  'Montserrat',
  'Roboto',
  'Oswald',
  'Nunito',
  'Playfair Display',
]);

export interface ScriptFontResolution {
  requestedFont: string;
  effectiveFont: string;
  fellBackToNoto: boolean;
  scriptName: string | null;
}

/**
 * Checks whether the reel language or sample narration text uses a non-Latin script
 * that the chosen Latin Google Font does not cover, and returns the appropriate Noto fallback.
 */
export function resolveCaptionFontForScript(params: {
  chosenFont?: string | null;
  languageCode?: string | null;
  sampleText?: string | null;
}): ScriptFontResolution {
  const requestedFont = normalizeCaptionFont(params.chosenFont, DEFAULT_CAPTION_FONT);
  const lang = (params.languageCode || '').trim().toLowerCase().split(/[-_]/)[0];
  const text = params.sampleText || '';

  if (ARABIC_LANGS.has(lang) || /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans Arabic',
      fellBackToNoto: true,
      scriptName: 'Arabic',
    };
  }
  if (DEVANAGARI_LANGS.has(lang) || /[\u0900-\u097F]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans Devanagari',
      fellBackToNoto: true,
      scriptName: 'Devanagari',
    };
  }
  if (BENGALI_LANGS.has(lang) || /[\u0980-\u09FF]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans Bengali',
      fellBackToNoto: true,
      scriptName: 'Bengali',
    };
  }
  if (ETHIOPIC_LANGS.has(lang) || /[\u1200-\u137F]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans Ethiopic',
      fellBackToNoto: true,
      scriptName: 'Ethiopic',
    };
  }
  if (HEBREW_LANGS.has(lang) || /[\u0590-\u05FF]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans Hebrew',
      fellBackToNoto: true,
      scriptName: 'Hebrew',
    };
  }
  if (TAMIL_LANGS.has(lang) || /[\u0B80-\u0BFF]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans Tamil',
      fellBackToNoto: true,
      scriptName: 'Tamil',
    };
  }
  if (THAI_LANGS.has(lang) || /[\u0E00-\u0E7F]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans Thai',
      fellBackToNoto: true,
      scriptName: 'Thai',
    };
  }
  if (CJK_LANGS.has(lang) || /[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/.test(text)) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans',
      fellBackToNoto: true,
      scriptName: 'CJK',
    };
  }
  if (
    (CYRILLIC_LANGS.has(lang) || /[\u0400-\u04FF]/.test(text)) &&
    !CYRILLIC_CAPABLE_FONTS.has(requestedFont as CaptionFont)
  ) {
    return {
      requestedFont,
      effectiveFont: 'Noto Sans',
      fellBackToNoto: true,
      scriptName: 'Cyrillic',
    };
  }

  return {
    requestedFont,
    effectiveFont: requestedFont,
    fellBackToNoto: false,
    scriptName: null,
  };
}
