import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { UgcAspectRatio, UgcOverlaySpec } from '../../src/shared/types.ts';

const execFileAsync = promisify(execFile);

export const UGC_OUTPUT_SIZES: Record<UgcAspectRatio, { width: number; height: number }> = {
  '9:16': { width: 1080, height: 1920 },
  '16:9': { width: 1920, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
  '1:1': { width: 1080, height: 1080 },
};

export interface UgcSafeZone {
  aspectRatio: UgcAspectRatio;
  width: number;
  height: number;
  topPx: number;
  bottomPx: number;
  leftPx: number;
  rightPx: number;
  safeLeft: number;
  safeTop: number;
  safeRight: number;
  safeBottom: number;
  safeWidth: number;
  safeHeight: number;
}

const NOTO_SANS_REGULAR_PATHS = [
  '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
  '/usr/share/fonts/opentype/noto/NotoSans-Regular.ttf',
];

const NOTO_SANS_BOLD_PATHS = [
  '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
  '/usr/share/fonts/opentype/noto/NotoSans-Bold.ttf',
];

export function resolveUgcFontPaths(): {
  regularFontFile: string | null;
  boldFontFile: string | null;
  fallbackFontFamily: string;
} {
  const regularFontFile = NOTO_SANS_REGULAR_PATHS.find((p) => fs.existsSync(p)) ?? null;
  const boldFontFile = NOTO_SANS_BOLD_PATHS.find((p) => fs.existsSync(p)) ?? regularFontFile;
  return {
    regularFontFile,
    boldFontFile,
    fallbackFontFamily: 'Noto Sans',
  };
}

/**
 * Defines safe areas so platform UI overlays (Reels/Stories top & bottom HUD, 4:5/1:1 feed chrome)
 * never obscure product badges, CTAs, or contact details.
 */
export function getUgcSafeZone(
  aspectRatio: UgcAspectRatio,
  dimensions?: { width: number; height: number },
): UgcSafeZone {
  const target = dimensions ?? UGC_OUTPUT_SIZES[aspectRatio];
  const width = Math.max(64, Math.round(target.width));
  const height = Math.max(64, Math.round(target.height));

  let topRatio = 0.06;
  let bottomRatio = 0.08;
  let sideRatio = 0.055;

  if (aspectRatio === '9:16') {
    // Reserve top header strip (~14%) and bottom Reels/TikTok/Stories caption+action strip (~20%)
    topRatio = 0.14;
    bottomRatio = 0.2;
    sideRatio = 0.06;
  } else if (aspectRatio === '4:5') {
    topRatio = 0.06;
    bottomRatio = 0.085;
    sideRatio = 0.055;
  } else if (aspectRatio === '1:1') {
    topRatio = 0.06;
    bottomRatio = 0.075;
    sideRatio = 0.055;
  } else if (aspectRatio === '16:9') {
    topRatio = 0.06;
    bottomRatio = 0.09;
    sideRatio = 0.055;
  }

  const topPx = Math.round(height * topRatio);
  const bottomPx = Math.round(height * bottomRatio);
  const leftPx = Math.round(width * sideRatio);
  const rightPx = Math.round(width * sideRatio);

  const safeLeft = leftPx;
  const safeTop = topPx;
  const safeRight = Math.max(safeLeft + 16, width - rightPx);
  const safeBottom = Math.max(safeTop + 16, height - bottomPx);

  return {
    aspectRatio,
    width,
    height,
    topPx,
    bottomPx,
    leftPx,
    rightPx,
    safeLeft,
    safeTop,
    safeRight,
    safeBottom,
    safeWidth: safeRight - safeLeft,
    safeHeight: safeBottom - safeTop,
  };
}

export interface FittedTextBlock {
  wrappedText: string;
  lines: string[];
  fontSize: number;
  lineHeight: number;
  estimatedWidth: number;
  estimatedHeight: number;
}

function wrapTextToWidth(text: string, maxCharsPerLine: number): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [''];
  const limit = Math.max(4, maxCharsPerLine);
  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (word.length > limit) {
      if (current) {
        lines.push(current);
        current = '';
      }
      for (let i = 0; i < word.length; i += limit) {
        lines.push(word.slice(i, i + limit));
      }
      continue;
    }

    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= limit) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Automatically wraps and shrinks text so long product names or French accented phrases
 * never overflow the platform safe zone.
 */
export function fitTextToWidth(params: {
  text: string;
  maxWidthPx: number;
  baseFontSize: number;
  minFontSize?: number;
  maxLines?: number;
  bold?: boolean;
}): FittedTextBlock {
  const maxLines = Math.max(1, params.maxLines ?? 2);
  const minFontSize = Math.max(12, Math.round(params.minFontSize ?? 18));
  const avgCharFactor = params.bold ? 0.58 : 0.54;
  let fontSize = Math.max(minFontSize, Math.round(params.baseFontSize));
  let lines = [params.text.trim()];

  while (fontSize >= minFontSize) {
    const maxChars = Math.max(4, Math.floor(params.maxWidthPx / (fontSize * avgCharFactor)));
    lines = wrapTextToWidth(params.text, maxChars);
    if (lines.length <= maxLines || fontSize === minFontSize) {
      break;
    }
    fontSize = Math.max(minFontSize, fontSize - 2);
  }

  // If even at minFontSize it exceeded maxLines, truncate the last line cleanly with ellipsis
  if (lines.length > maxLines) {
    const maxChars = Math.max(4, Math.floor(params.maxWidthPx / (fontSize * avgCharFactor)));
    lines = lines.slice(0, maxLines);
    const tail = lines[maxLines - 1];
    lines[maxLines - 1] =
      tail.length >= maxChars ? `${tail.slice(0, Math.max(1, maxChars - 1))}…` : `${tail}…`;
  }

  const longestLine = Math.max(1, ...lines.map((l) => l.length));
  const lineHeight = Math.round(fontSize * 1.24);
  const estimatedWidth = Math.min(params.maxWidthPx, Math.round(longestLine * fontSize * avgCharFactor));
  const estimatedHeight = lines.length * lineHeight;

  return {
    wrappedText: lines.join('\n'),
    lines,
    fontSize,
    lineHeight,
    estimatedWidth,
    estimatedHeight,
  };
}

export function normalizeHexColor(raw: string | undefined, fallback: string): string {
  const clean = (raw || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) return clean;
  if (/^#[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`;
  }
  return fallback;
}

export interface PositionedOverlayElement {
  role: 'productName' | 'priceOrOffer' | 'callout' | 'cta' | 'contact' | 'endCardHeadline' | 'endCardSubheadline' | 'endCardCta' | 'endCardContact';
  text: string;
  fitted: FittedTextBlock;
  x: number;
  y: number;
  boxX: number;
  boxY: number;
  boxWidth: number;
  boxHeight: number;
  startSec: number;
  endSec: number;
  fontWeight: 'bold' | 'regular';
  textColor: string;
  boxColor?: string;
}

export interface ComputedUgcOverlayLayout {
  safeZone: UgcSafeZone;
  animation: 'none' | 'fade' | 'slide';
  primaryColor: string;
  secondaryColor: string;
  textColor: string;
  durationSec: number;
  logo: {
    x: number;
    y: number;
    maxWidthPx: number;
    startSec: number;
    endSec: number;
  } | null;
  elements: PositionedOverlayElement[];
  endCardWindow: { startSec: number; endSec: number } | null;
}

export function computeUgcOverlayLayout(
  spec: UgcOverlaySpec,
  durationSec: number,
  dimensions?: { width: number; height: number },
): ComputedUgcOverlayLayout {
  const totalSec = Math.max(1, Number.isFinite(durationSec) ? durationSec : 15);
  const safeZone = getUgcSafeZone(spec.aspectRatio, dimensions);
  const scale = safeZone.width / 1080;
  const padX = Math.round(22 * scale);
  const padY = Math.round(12 * scale);

  const primaryColor = normalizeHexColor(spec.brandColors?.primary, '#111827');
  const secondaryColor = normalizeHexColor(spec.brandColors?.secondary, '#F59E0B');
  const textColor = normalizeHexColor(spec.brandColors?.text, '#FFFFFF');
  const animation = spec.animation ?? 'fade';

  const endCardEnabled = Boolean(spec.endCard?.enabled);
  const rawEndDur = endCardEnabled ? Math.max(0.8, Math.min(totalSec * 0.4, spec.endCard?.durationSec ?? 2.5)) : 0;
  const mainEndSec = endCardEnabled ? Math.max(0.5, Number((totalSec - rawEndDur).toFixed(3))) : totalSec;

  const clampWindow = (start?: number, end?: number): { startSec: number; endSec: number } => {
    const s = Math.max(0, Math.min(mainEndSec - 0.2, start ?? 0));
    const e = Math.max(s + 0.2, Math.min(mainEndSec, end ?? mainEndSec));
    return { startSec: Number(s.toFixed(3)), endSec: Number(e.toFixed(3)) };
  };

  let logoLayout: ComputedUgcOverlayLayout['logo'] = null;
  const logoMaxW = Math.min(
    Math.round(safeZone.safeWidth * 0.25),
    Math.round((spec.logo?.maxWidthPx ?? 160) * scale),
  );
  if (spec.logo && (spec.logo.path || spec.logo.ref)) {
    const w = clampWindow(spec.logo.startSec, spec.logo.endSec);
    const pos = spec.logo.position ?? 'top_right';
    logoLayout = {
      x: pos === 'top_left' ? safeZone.safeLeft : safeZone.safeRight - logoMaxW,
      y: safeZone.safeTop,
      maxWidthPx: logoMaxW,
      startSec: w.startSec,
      endSec: w.endSec,
    };
  }

  const elements: PositionedOverlayElement[] = [];
  let upperCursorY = safeZone.safeTop;

  const topAvailableWidth =
    logoLayout !== null
      ? Math.max(120, safeZone.safeWidth - logoLayout.maxWidthPx - Math.round(24 * scale))
      : safeZone.safeWidth;
  const topLeftX =
    logoLayout !== null && spec.logo?.position === 'top_left'
      ? safeZone.safeLeft + logoLayout.maxWidthPx + Math.round(20 * scale)
      : safeZone.safeLeft;

  if (spec.productName?.text?.trim()) {
    const w = clampWindow(spec.productName.startSec, spec.productName.endSec);
    const fitted = fitTextToWidth({
      text: spec.productName.text,
      maxWidthPx: Math.max(100, topAvailableWidth - padX * 2),
      baseFontSize: Math.round(44 * scale),
      minFontSize: Math.round(22 * scale),
      maxLines: 2,
      bold: true,
    });
    const boxW = Math.min(topAvailableWidth, fitted.estimatedWidth + padX * 2);
    const boxH = fitted.estimatedHeight + padY * 2;
    elements.push({
      role: 'productName',
      text: fitted.wrappedText,
      fitted,
      x: topLeftX + padX,
      y: upperCursorY + padY,
      boxX: topLeftX,
      boxY: upperCursorY,
      boxWidth: boxW,
      boxHeight: boxH,
      startSec: w.startSec,
      endSec: w.endSec,
      fontWeight: 'bold',
      textColor,
      boxColor: `${primaryColor}@0.75`,
    });
    upperCursorY += boxH + Math.round(14 * scale);
  }

  if (spec.priceOrOffer?.text?.trim()) {
    const w = clampWindow(spec.priceOrOffer.startSec, spec.priceOrOffer.endSec);
    const fitted = fitTextToWidth({
      text: spec.priceOrOffer.text,
      maxWidthPx: Math.max(100, safeZone.safeWidth - padX * 2),
      baseFontSize: Math.round(36 * scale),
      minFontSize: Math.round(20 * scale),
      maxLines: 1,
      bold: true,
    });
    const badgeHex = normalizeHexColor(spec.priceOrOffer.badgeColor, secondaryColor);
    const boxW = Math.min(safeZone.safeWidth, fitted.estimatedWidth + padX * 2);
    const boxH = fitted.estimatedHeight + padY * 2;
    elements.push({
      role: 'priceOrOffer',
      text: fitted.wrappedText,
      fitted,
      x: safeZone.safeLeft + padX,
      y: upperCursorY + padY,
      boxX: safeZone.safeLeft,
      boxY: upperCursorY,
      boxWidth: boxW,
      boxHeight: boxH,
      startSec: w.startSec,
      endSec: w.endSec,
      fontWeight: 'bold',
      textColor: '#111827',
      boxColor: `${badgeHex}@0.95`,
    });
    upperCursorY += boxH + Math.round(16 * scale);
  }

  // Bottom stack inside safe area (above Reels/Stories bottom HUD): contact sits at bottom, CTA right above it
  let bottomCursorY = safeZone.safeBottom;

  if (spec.contact?.text?.trim()) {
    const w = clampWindow(spec.contact.startSec, spec.contact.endSec);
    const fitted = fitTextToWidth({
      text: spec.contact.text,
      maxWidthPx: Math.max(100, safeZone.safeWidth - padX * 2),
      baseFontSize: Math.round(28 * scale),
      minFontSize: Math.round(16 * scale),
      maxLines: 1,
      bold: false,
    });
    const boxW = Math.min(safeZone.safeWidth, fitted.estimatedWidth + padX * 2);
    const boxH = fitted.estimatedHeight + padY * 2;
    const boxX = safeZone.safeLeft + Math.round((safeZone.safeWidth - boxW) / 2);
    const boxY = Math.max(safeZone.safeTop, bottomCursorY - boxH);
    elements.push({
      role: 'contact',
      text: fitted.wrappedText,
      fitted,
      x: boxX + padX,
      y: boxY + padY,
      boxX,
      boxY,
      boxWidth: boxW,
      boxHeight: boxH,
      startSec: w.startSec,
      endSec: w.endSec,
      fontWeight: 'regular',
      textColor,
      boxColor: `${primaryColor}@0.82`,
    });
    bottomCursorY = boxY - Math.round(12 * scale);
  }

  if (spec.cta?.text?.trim()) {
    const w = clampWindow(spec.cta.startSec, spec.cta.endSec);
    const fitted = fitTextToWidth({
      text: spec.cta.text,
      maxWidthPx: Math.max(100, safeZone.safeWidth - padX * 2),
      baseFontSize: Math.round(36 * scale),
      minFontSize: Math.round(18 * scale),
      maxLines: 2,
      bold: true,
    });
    const boxW = Math.min(safeZone.safeWidth, fitted.estimatedWidth + padX * 2);
    const boxH = fitted.estimatedHeight + padY * 2;
    const boxX = safeZone.safeLeft + Math.round((safeZone.safeWidth - boxW) / 2);
    const boxY = Math.max(safeZone.safeTop, bottomCursorY - boxH);
    elements.push({
      role: 'cta',
      text: fitted.wrappedText,
      fitted,
      x: boxX + padX,
      y: boxY + padY,
      boxX,
      boxY,
      boxWidth: boxW,
      boxHeight: boxH,
      startSec: w.startSec,
      endSec: w.endSec,
      fontWeight: 'bold',
      textColor: '#111827',
      boxColor: `${secondaryColor}@0.96`,
    });
    bottomCursorY = boxY - Math.round(16 * scale);
  }

  // Timed feature callouts placed strictly inside [upperCursorY, bottomCursorY]
  const callouts = Array.isArray(spec.callouts) ? spec.callouts : [];
  for (const callout of callouts) {
    if (!callout.text?.trim()) continue;
    const w = clampWindow(callout.startSec, callout.endSec);
    const fitted = fitTextToWidth({
      text: callout.text,
      maxWidthPx: Math.max(100, safeZone.safeWidth - padX * 2),
      baseFontSize: Math.round(32 * scale),
      minFontSize: Math.round(18 * scale),
      maxLines: 2,
      bold: true,
    });
    const boxW = Math.min(safeZone.safeWidth, fitted.estimatedWidth + padX * 2);
    const boxH = fitted.estimatedHeight + padY * 2;
    const bandTop = upperCursorY;
    const bandBottom = Math.max(bandTop + boxH, bottomCursorY);
    let boxY: number;
    if (callout.position === 'upper') {
      boxY = bandTop;
    } else if (callout.position === 'lower') {
      boxY = Math.max(safeZone.safeTop, bandBottom - boxH);
    } else {
      boxY = Math.round(bandTop + (bandBottom - bandTop - boxH) / 2);
    }
    boxY = Math.max(safeZone.safeTop, Math.min(safeZone.safeBottom - boxH, boxY));
    const boxX = safeZone.safeLeft;

    elements.push({
      role: 'callout',
      text: fitted.wrappedText,
      fitted,
      x: boxX + padX,
      y: boxY + padY,
      boxX,
      boxY,
      boxWidth: boxW,
      boxHeight: boxH,
      startSec: w.startSec,
      endSec: w.endSec,
      fontWeight: 'bold',
      textColor,
      boxColor: `${primaryColor}@0.78`,
    });
  }

  let endCardWindow: { startSec: number; endSec: number } | null = null;
  if (endCardEnabled && totalSec > mainEndSec) {
    endCardWindow = { startSec: mainEndSec, endSec: totalSec };
    const headlineText = spec.endCard?.headline?.trim() || spec.productName?.text?.trim() || '';
    const subText = spec.endCard?.subheadline?.trim() || spec.priceOrOffer?.text?.trim() || '';
    const ctaText = spec.endCard?.ctaText?.trim() || spec.cta?.text?.trim() || '';
    const contactText = spec.endCard?.contactText?.trim() || spec.contact?.text?.trim() || '';

    const items: Array<{
      role: PositionedOverlayElement['role'];
      text: string;
      baseSize: number;
      bold: boolean;
      boxColor?: string;
      txtColor: string;
    }> = [];
    if (headlineText) {
      items.push({
        role: 'endCardHeadline',
        text: headlineText,
        baseSize: Math.round(52 * scale),
        bold: true,
        txtColor: textColor,
      });
    }
    if (subText) {
      items.push({
        role: 'endCardSubheadline',
        text: subText,
        baseSize: Math.round(34 * scale),
        bold: false,
        txtColor: textColor,
      });
    }
    if (ctaText) {
      items.push({
        role: 'endCardCta',
        text: ctaText,
        baseSize: Math.round(38 * scale),
        bold: true,
        boxColor: `${secondaryColor}@0.98`,
        txtColor: '#111827',
      });
    }
    if (contactText) {
      items.push({
        role: 'endCardContact',
        text: contactText,
        baseSize: Math.round(30 * scale),
        bold: false,
        txtColor: textColor,
      });
    }

    const fittedItems = items.map((item) => {
      const fitted = fitTextToWidth({
        text: item.text,
        maxWidthPx: Math.max(100, safeZone.safeWidth - padX * 2),
        baseFontSize: item.baseSize,
        minFontSize: Math.round(18 * scale),
        maxLines: 2,
        bold: item.bold,
      });
      const boxW = Math.min(safeZone.safeWidth, fitted.estimatedWidth + padX * 2);
      const boxH = fitted.estimatedHeight + padY * 2;
      return { item, fitted, boxW, boxH };
    });

    const gap = Math.round(18 * scale);
    const totalBlockH =
      fittedItems.reduce((acc, f) => acc + f.boxH, 0) +
      Math.max(0, fittedItems.length - 1) * gap;
    let cursorY = Math.max(
      safeZone.safeTop,
      safeZone.safeTop + Math.round((safeZone.safeHeight - totalBlockH) / 2),
    );

    for (const entry of fittedItems) {
      const boxX = safeZone.safeLeft + Math.round((safeZone.safeWidth - entry.boxW) / 2);
      const boxY = Math.min(safeZone.safeBottom - entry.boxH, cursorY);
      elements.push({
        role: entry.item.role,
        text: entry.fitted.wrappedText,
        fitted: entry.fitted,
        x: boxX + padX,
        y: boxY + padY,
        boxX,
        boxY,
        boxWidth: entry.boxW,
        boxHeight: entry.boxH,
        startSec: endCardWindow.startSec,
        endSec: endCardWindow.endSec,
        fontWeight: entry.item.bold ? 'bold' : 'regular',
        textColor: entry.item.txtColor,
        boxColor: entry.item.boxColor,
      });
      cursorY = boxY + entry.boxH + gap;
    }
  }

  return {
    safeZone,
    animation,
    primaryColor,
    secondaryColor,
    textColor,
    durationSec: totalSec,
    logo: logoLayout,
    elements,
    endCardWindow,
  };
}

function escapeFfmpegExpr(expr: string): string {
  return expr.replace(/,/g, '\\,');
}

function escapeFfmpegFilterPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function buildAlphaExpression(
  startSec: number,
  endSec: number,
  animation: 'none' | 'fade' | 'slide',
): string {
  if (animation === 'none') {
    return escapeFfmpegExpr(`between(t,${startSec},${endSec})`);
  }
  const dur = Math.max(0.2, endSec - startSec);
  const fade = Math.min(0.25, dur * 0.35);
  const expr = `if(lt(t,${startSec}),0,if(gt(t,${endSec}),0,if(lt(t,${(startSec + fade).toFixed(3)}),(t-${startSec})/${fade.toFixed(3)},if(gt(t,${(endSec - fade).toFixed(3)}),max(0,(${endSec}-t)/${fade.toFixed(3)}),1))))`;
  return escapeFfmpegExpr(expr);
}

function buildSlideXExpression(
  targetX: number,
  startSec: number,
  animation: 'none' | 'fade' | 'slide',
): string {
  if (animation !== 'slide') return String(targetX);
  const slideDur = 0.28;
  const offset = 36;
  const expr = `if(lt(t,${(startSec + slideDur).toFixed(3)}),${targetX}-${offset}*(1-((t-${startSec})/${slideDur})),${targetX})`;
  return escapeFfmpegExpr(expr);
}

async function probeVideoStreams(filePath: string): Promise<{
  width: number;
  height: number;
  hasAudio: boolean;
}> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,width,height',
      '-of',
      'json',
      filePath,
    ],
    { timeout: 15_000 },
  );
  const parsed = JSON.parse(stdout || '{}') as {
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
  };
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  return {
    width: Math.max(64, Number(video?.width ?? 1080)),
    height: Math.max(64, Number(video?.height ?? 1920)),
    hasAudio,
  };
}

/**
 * Applies a UGC JSON overlay spec onto a rendered MP4 using Noto Sans UTF-8 textfiles,
 * safe-zone clamping, optional logo overlay, and end card backdrop.
 */
export async function renderUgcOverlaysToMp4(params: {
  inputPath: string;
  outputPath: string;
  spec: UgcOverlaySpec;
  durationSec: number;
  logoPath?: string | null;
}): Promise<{ layout: ComputedUgcOverlayLayout }> {
  const streamInfo = await probeVideoStreams(params.inputPath);
  const layout = computeUgcOverlayLayout(params.spec, params.durationSec, {
    width: streamInfo.width,
    height: streamInfo.height,
  });
  const fonts = resolveUgcFontPaths();

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reely-ugc-overlay-'));
  try {
    const resolvedLogoPath =
      params.logoPath && fs.existsSync(params.logoPath)
        ? params.logoPath
        : params.spec.logo?.path && fs.existsSync(params.spec.logo.path)
          ? params.spec.logo.path
          : null;

    const filterSteps: string[] = [];
    let currentVideoLabel = '0:v';
    let stepIdx = 0;

    // Optional full-frame end card backdrop
    if (layout.endCardWindow) {
      const nextLabel = `v${++stepIdx}`;
      const enableExpr = escapeFfmpegExpr(
        `between(t,${layout.endCardWindow.startSec},${layout.endCardWindow.endSec})`,
      );
      filterSteps.push(
        `[${currentVideoLabel}]drawbox=x=0:y=0:w=iw:h=ih:color=${layout.primaryColor}@0.92:t=fill:enable='${enableExpr}'[${nextLabel}]`,
      );
      currentVideoLabel = nextLabel;
    }

    // Optional brand logo image overlay inside safe zone
    const ffmpegInputs = ['-i', params.inputPath];
    if (resolvedLogoPath && layout.logo) {
      ffmpegInputs.push('-i', resolvedLogoPath);
      const scaledLogo = 'logo_scaled';
      const nextLabel = `v${++stepIdx}`;
      const enableExpr = escapeFfmpegExpr(
        `between(t,${layout.logo.startSec},${layout.logo.endSec})`,
      );
      filterSteps.push(
        `[1:v]scale=${layout.logo.maxWidthPx}:-1:flags=lanczos[${scaledLogo}]`,
      );
      filterSteps.push(
        `[${currentVideoLabel}][${scaledLogo}]overlay=x=${layout.logo.x}:y=${layout.logo.y}:enable='${enableExpr}'[${nextLabel}]`,
      );
      currentVideoLabel = nextLabel;
    }

    for (let i = 0; i < layout.elements.length; i++) {
      const el = layout.elements[i];
      if (el.boxColor) {
        const boxNext = `v${++stepIdx}`;
        const enableExpr = escapeFfmpegExpr(`between(t,${el.startSec},${el.endSec})`);
        const xExpr = buildSlideXExpression(el.boxX, el.startSec, layout.animation);
        filterSteps.push(
          `[${currentVideoLabel}]drawbox=x='${xExpr}':y=${el.boxY}:w=${el.boxWidth}:h=${el.boxHeight}:color=${el.boxColor}:t=fill:enable='${enableExpr}'[${boxNext}]`,
        );
        currentVideoLabel = boxNext;
      }

      const txtFile = path.join(tmpDir, `overlay_${i}.txt`);
      await fsp.writeFile(txtFile, el.text, 'utf8');

      const txtNext = `v${++stepIdx}`;
      const fontArg =
        el.fontWeight === 'bold' && fonts.boldFontFile
          ? `fontfile='${escapeFfmpegFilterPath(fonts.boldFontFile)}'`
          : fonts.regularFontFile
            ? `fontfile='${escapeFfmpegFilterPath(fonts.regularFontFile)}'`
            : `font='${fonts.fallbackFontFamily}'`;

      const alphaExpr = buildAlphaExpression(el.startSec, el.endSec, layout.animation);
      const xExpr = buildSlideXExpression(el.x, el.startSec, layout.animation);
      filterSteps.push(
        `[${currentVideoLabel}]drawtext=${fontArg}:textfile='${escapeFfmpegFilterPath(txtFile)}':fontsize=${el.fitted.fontSize}:fontcolor=${el.textColor}:line_spacing=${Math.round(el.fitted.fontSize * 0.22)}:x='${xExpr}':y=${el.y}:alpha='${alphaExpr}'[${txtNext}]`,
      );
      currentVideoLabel = txtNext;
    }

    if (filterSteps.length === 0) {
      await fsp.copyFile(params.inputPath, params.outputPath);
      return { layout };
    }

    const args = [
      '-y',
      ...ffmpegInputs,
      '-filter_complex',
      filterSteps.join(';'),
      '-map',
      `[${currentVideoLabel}]`,
      ...(streamInfo.hasAudio ? ['-map', '0:a?', '-c:a', 'copy'] : ['-an']),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      params.outputPath,
    ];

    await execFileAsync('ffmpeg', args, { timeout: 120_000 });
    return { layout };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function buildUgcReframeCropFilter(
  targetAspectRatio: '4:5' | '1:1',
  targetDimensions?: { width: number; height: number },
): string {
  const dims = targetDimensions ?? UGC_OUTPUT_SIZES[targetAspectRatio];
  const w = Math.max(2, Math.round(dims.width / 2) * 2);
  const h = Math.max(2, Math.round(dims.height / 2) * 2);
  // Centre crop that adapts dynamically to input resolution then scales cleanly to target dimensions
  return `crop=min(iw\\,ih*${w}/${h}):min(ih\\,iw*${h}/${w}):(iw-ow)/2:(ih-oh)/2,scale=${w}:${h}:flags=lanczos`;
}

/**
 * Reframes a 9:16 master render into 4:5 (1080x1350) or 1:1 (1080x1080) via centre crop.
 */
export async function reframeMaster916ToAspect(params: {
  inputPath: string;
  outputPath: string;
  targetAspectRatio: '4:5' | '1:1';
  targetDimensions?: { width: number; height: number };
}): Promise<{ width: number; height: number }> {
  const dims = params.targetDimensions ?? UGC_OUTPUT_SIZES[params.targetAspectRatio];
  const vf = buildUgcReframeCropFilter(params.targetAspectRatio, dims);
  const streamInfo = await probeVideoStreams(params.inputPath);

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      params.inputPath,
      '-vf',
      vf,
      ...(streamInfo.hasAudio ? ['-c:a', 'copy'] : ['-an']),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      params.outputPath,
    ],
    { timeout: 120_000 },
  );

  return { width: dims.width, height: dims.height };
}
