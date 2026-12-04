import type { AspectRatio, CaptionPreset, WordTimestamp } from '../shared/types';
import {
  buildCaptionChunks,
  CAPTION_PRESET_OPTIONS,
  cleanCaptionWords,
  getCaptionFontOption,
  getCaptionLayoutMetrics,
  getCaptionMaxWords,
  getEffectiveCaptionPreset,
  resolveCaptionFontForScript,
  type CaptionChunk,
  type CaptionLayoutMetrics,
  type CaptionPresetOption,
} from '../shared/renderSpec';

export {
  buildCaptionChunks,
  CAPTION_PRESET_OPTIONS,
  getCaptionLayoutMetrics,
  getEffectiveCaptionPreset,
  type CaptionChunk,
  type CaptionLayoutMetrics,
  type CaptionPresetOption,
};

export interface DrawCaptionParams {
  width: number;
  height: number;
  narrationText: string;
  progress: number; // 0..1 within current scene
  preset: CaptionPreset;
  aspectRatio?: AspectRatio;
  wordTimings?: WordTimestamp[] | null;
  durationMs?: number;
  captionFont?: string | null;
  languageCode?: string | null;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function buildFontCss(
  weight: number | string,
  sizePx: number,
  familyStack: string,
  italic = false,
): string {
  return `${italic ? 'italic ' : ''}${weight} ${sizePx}px ${familyStack}`;
}

function resolveCanvasFontProfile(params: {
  preset: CaptionPreset;
  captionFont?: string | null;
  languageCode?: string | null;
  sampleText: string;
}): {
  effectiveFont: string;
  familyStack: string;
  boldWeight: number;
  regularWeight: number;
} {
  const { preset, captionFont, languageCode, sampleText } = params;
  const hasExplicitFont = Boolean(captionFont && captionFont.trim().length > 0);
  const resolved = resolveCaptionFontForScript({
    chosenFont: captionFont,
    languageCode,
    sampleText,
  });

  if (preset === 'cinematic' && !hasExplicitFont && !resolved.fellBackToNoto) {
    return {
      effectiveFont: 'Georgia',
      familyStack: 'Georgia, "Times New Roman", serif',
      boldWeight: 700,
      regularWeight: 500,
    };
  }

  const opt = getCaptionFontOption(resolved.effectiveFont);
  if (opt) {
    return {
      effectiveFont: opt.family,
      familyStack: `"${opt.family}", "Noto Sans", ${opt.cssFallback}`,
      boldWeight: opt.defaultBoldWeight,
      regularWeight: 400,
    };
  }

  // Fallback / Noto script font
  return {
    effectiveFont: resolved.effectiveFont,
    familyStack: `"${resolved.effectiveFont}", "Noto Sans", "Plus Jakarta Sans", sans-serif`,
    boldWeight: 700,
    regularWeight: 400,
  };
}

/**
 * Single shared caption renderer used by BOTH ReelPlayer live preview canvas
 * and fallback browser export canvas, plus step 4 live preview cards.
 */
export function drawCaptionOnCanvas(ctx: CanvasRenderingContext2D, params: DrawCaptionParams) {
  const { width, height, narrationText, preset } = params;
  const progress = Math.max(0, Math.min(0.9999, Number.isFinite(params.progress) ? params.progress : 0));

  const resolvedRatio: AspectRatio = params.aspectRatio ?? (width > height ? '16:9' : '9:16');
  const isLandscape = resolvedRatio === '16:9';
  const maxWords = getCaptionMaxWords(preset, resolvedRatio);

  const validTimings = Array.isArray(params.wordTimings)
    ? params.wordTimings.filter((w) => typeof w?.word === 'string' && w.word.trim().length > 0)
    : [];

  let words: string[];
  let chunks: CaptionChunk[];
  let activeWordGlobalIdx: number;
  let wordProgress: number;

  if (validTimings.length > 0) {
    words = validTimings.map((w) => w.word.trim());
    chunks = [];
    for (let i = 0; i < words.length; i += maxWords) {
      chunks.push({
        words: words.slice(i, i + maxWords),
        startWordIdx: i,
      });
    }
    const lastEnd = validTimings[validTimings.length - 1]?.end_ms ?? 3500;
    const durationMs = Math.max(500, params.durationMs ?? lastEnd);
    const currentMs = progress * durationMs;
    activeWordGlobalIdx = 0;
    for (let i = 0; i < validTimings.length; i++) {
      if (currentMs >= validTimings[i].start_ms) {
        activeWordGlobalIdx = i;
      } else {
        break;
      }
    }
    activeWordGlobalIdx = Math.max(0, Math.min(words.length - 1, activeWordGlobalIdx));
    const curTiming = validTimings[activeWordGlobalIdx];
    const startMs = Math.max(0, curTiming.start_ms);
    const endMs = Math.max(startMs + 60, curTiming.end_ms);
    wordProgress = Math.max(0, Math.min(1, (currentMs - startMs) / (endMs - startMs)));
  } else {
    words = cleanCaptionWords(narrationText);
    if (words.length === 0) return;
    chunks = buildCaptionChunks(narrationText, maxWords);
    if (chunks.length === 0) return;
    const wordFloat = progress * words.length;
    activeWordGlobalIdx = Math.min(words.length - 1, Math.floor(wordFloat));
    wordProgress = Math.max(0, Math.min(1, wordFloat - activeWordGlobalIdx));
  }

  const chunkIdx = Math.min(
    chunks.length - 1,
    Math.floor(activeWordGlobalIdx / maxWords),
  );
  const chunk = chunks[chunkIdx];
  const localActiveIdx = Math.max(0, Math.min(chunk.words.length - 1, activeWordGlobalIdx - chunk.startWordIdx));

  const layout = getCaptionLayoutMetrics(width, height, resolvedRatio);
  const { scale } = layout;
  const fontProfile = resolveCanvasFontProfile({
    preset,
    captionFont: params.captionFont,
    languageCode: params.languageCode,
    sampleText: words.join(' '),
  });
  const { familyStack, boldWeight, regularWeight } = fontProfile;

  ctx.save();
  ctx.textBaseline = 'middle';

  // -------------------------------------------------------------------------
  // 1. BOLD POP (legacy): Massive uppercase stroked typography, orange popping active word
  // -------------------------------------------------------------------------
  if (preset === 'bold_pop') {
    const baseSize = Math.round(68 * scale);
    const activeSize = Math.round(78 * scale);
    const gap = Math.round(18 * scale);
    const displayWords = chunk.words.map((w) => w.toUpperCase());

    const widths = displayWords.map((w, i) => {
      ctx.font = buildFontCss(boldWeight, i === localActiveIdx ? activeSize : baseSize, familyStack);
      return ctx.measureText(w).width;
    });
    const totalW = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, displayWords.length - 1);
    const maxLineW = isLandscape ? width * 0.78 : width * 0.88;
    const shrink = totalW > maxLineW ? maxLineW / totalW : 1;

    const y = isLandscape ? height * 0.84 : height * 0.78;
    let x = (width - totalW * shrink) / 2;

    for (let i = 0; i < displayWords.length; i++) {
      const isActive = i === localActiveIdx;
      const fontSize = Math.round((isActive ? activeSize : baseSize) * shrink);
      ctx.font = buildFontCss(boldWeight, fontSize, familyStack);
      ctx.textAlign = 'left';

      ctx.shadowColor = 'rgba(0,0,0,0.92)';
      ctx.shadowBlur = Math.round(16 * scale);
      ctx.shadowOffsetY = Math.round(6 * scale);
      ctx.lineWidth = Math.max(4, Math.round(14 * scale * shrink));
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#09090B';
      ctx.strokeText(displayWords[i], x, y - (isActive ? 6 * scale : 0));

      ctx.shadowColor = 'transparent';
      ctx.fillStyle = isActive ? '#FF6A1A' : '#FFFFFF';
      ctx.fillText(displayWords[i], x, y - (isActive ? 6 * scale : 0));

      x += (widths[i] + gap) * shrink;
    }
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 2. MINIMAL (legacy): Sleek frosted glass bar, refined sentence-case sans-serif
  // -------------------------------------------------------------------------
  if (preset === 'minimal') {
    const fontSize = Math.round(42 * scale);
    ctx.font = buildFontCss(regularWeight, fontSize, familyStack);
    const line = chunk.words.join(' ');
    const measured = ctx.measureText(line).width;
    const maxLineW = isLandscape ? width * 0.76 : width * 0.82;
    const shrink = measured > maxLineW ? maxLineW / measured : 1;
    const effSize = Math.round(fontSize * shrink);

    const padX = Math.round(34 * scale);
    const padY = Math.round(18 * scale);
    const boxW = Math.min(width * (isLandscape ? 0.82 : 0.9), measured * shrink + padX * 2);
    const boxH = effSize + padY * 2;
    const y = isLandscape ? height * 0.86 : height * 0.81;

    ctx.fillStyle = 'rgba(15, 23, 42, 0.58)';
    drawRoundedRect(ctx, (width - boxW) / 2, y - boxH / 2, boxW, boxH, Math.round(999 * scale));
    ctx.fill();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = Math.max(1, Math.round(2 * scale));
    ctx.stroke();

    const gap = Math.round(12 * scale * shrink);
    ctx.font = buildFontCss(regularWeight, effSize, familyStack);
    const wordWidths = chunk.words.map((w) => ctx.measureText(w).width);
    const totalW = wordWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chunk.words.length - 1);
    let x = (width - totalW) / 2;
    ctx.textAlign = 'left';

    for (let i = 0; i < chunk.words.length; i++) {
      ctx.font = buildFontCss(i === localActiveIdx ? boldWeight : regularWeight, effSize, familyStack);
      ctx.fillStyle = i <= localActiveIdx ? '#FFFFFF' : 'rgba(255, 255, 255, 0.62)';
      ctx.fillText(chunk.words[i], x, y);
      x += wordWidths[i] + gap;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 3. KARAOKE (legacy): Dark stage bar + glowing amber highlight pill behind active word + progress bar
  // -------------------------------------------------------------------------
  if (preset === 'karaoke') {
    const fontSize = Math.round(52 * scale);
    ctx.font = buildFontCss(boldWeight, fontSize, familyStack);
    const gap = Math.round(20 * scale);
    const rawWidths = chunk.words.map((w) => ctx.measureText(w).width);
    const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chunk.words.length - 1);
    const maxLineW = isLandscape ? width * 0.76 : width * 0.82;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;
    const effSize = Math.round(fontSize * shrink);

    ctx.font = buildFontCss(boldWeight, effSize, familyStack);
    const widths = chunk.words.map((w) => ctx.measureText(w).width);
    const effGap = gap * shrink;
    const totalW = widths.reduce((a, b) => a + b, 0) + effGap * Math.max(0, chunk.words.length - 1);

    const padX = Math.round(34 * scale);
    const padY = Math.round(24 * scale);
    const boxW = totalW + padX * 2;
    const boxH = effSize + padY * 2;
    const y = isLandscape ? height * 0.84 : height * 0.78;
    const boxX = (width - boxW) / 2;
    const boxY = y - boxH / 2;

    ctx.fillStyle = 'rgba(9, 9, 11, 0.80)';
    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, Math.round(24 * scale));
    ctx.fill();

    let x = (width - totalW) / 2;
    ctx.textAlign = 'left';
    for (let i = 0; i < chunk.words.length; i++) {
      const wWidth = widths[i];
      if (i === localActiveIdx) {
        const pillPadX = Math.round(14 * scale * shrink);
        const pillPadY = Math.round(10 * scale * shrink);
        ctx.fillStyle = '#F59E0B';
        drawRoundedRect(
          ctx,
          x - pillPadX,
          y - effSize / 2 - pillPadY,
          wWidth + pillPadX * 2,
          effSize + pillPadY * 2,
          Math.round(14 * scale),
        );
        ctx.fill();
        ctx.fillStyle = '#09090B';
      } else {
        ctx.fillStyle = i < localActiveIdx ? '#FEF3C7' : 'rgba(255,255,255,0.75)';
      }
      ctx.fillText(chunk.words[i], x, y);
      x += wWidth + effGap;
    }

    const barH = Math.max(3, Math.round(6 * scale));
    const barW = boxW - Math.round(36 * scale);
    const barX = boxX + Math.round(18 * scale);
    const barY = boxY + boxH - barH - Math.round(8 * scale);
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    drawRoundedRect(ctx, barX, barY, barW, barH, barH / 2);
    ctx.fill();

    const chunkProgress = (localActiveIdx + 1) / Math.max(1, chunk.words.length);
    ctx.fillStyle = '#F59E0B';
    drawRoundedRect(ctx, barX, barY, Math.max(barH, barW * chunkProgress), barH, barH / 2);
    ctx.fill();

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 4. CINEMATIC (legacy): Classic editorial film subtitle at lower edge
  // -------------------------------------------------------------------------
  if (preset === 'cinematic') {
    const gradTop = height * (isLandscape ? 0.72 : 0.76);
    const grad = ctx.createLinearGradient(0, gradTop, 0, height);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
    grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.52)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0.85)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, gradTop, width, height - gradTop);

    const fontSize = Math.round(44 * scale);
    const line = chunk.words.join(' ');
    ctx.font = buildFontCss(regularWeight, fontSize, familyStack, true);
    const measured = ctx.measureText(line).width;
    const maxLineW = isLandscape ? width * 0.78 : width * 0.84;
    const shrink = measured > maxLineW ? maxLineW / measured : 1;
    const effSize = Math.round(fontSize * shrink);

    const y = isLandscape ? height * 0.88 : height * 0.86;
    ctx.font = buildFontCss(regularWeight, effSize, familyStack, true);
    ctx.textAlign = 'center';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.95)';
    ctx.shadowBlur = Math.round(14 * scale);
    ctx.shadowOffsetY = Math.round(3 * scale);
    ctx.fillStyle = '#FEF3C7';
    ctx.fillText(line, width / 2, y);

    ctx.shadowColor = 'transparent';
    const ruleW = Math.round(96 * scale);
    ctx.fillStyle = 'rgba(251, 191, 36, 0.65)';
    ctx.fillRect((width - ruleW) / 2, y - effSize * 0.95, ruleW, Math.max(1, Math.round(2 * scale)));

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 5. NEON BOX (legacy): Obsidian card + cyan border + glowing active word
  // -------------------------------------------------------------------------
  if (preset === 'neon_box') {
    const fontSize = Math.round(54 * scale);
    const displayWords = chunk.words.map((w) => w.toUpperCase());
    ctx.font = buildFontCss(boldWeight, fontSize, familyStack);
    const gap = Math.round(18 * scale);
    const rawWidths = displayWords.map((w) => ctx.measureText(w).width);
    const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, displayWords.length - 1);
    const maxLineW = isLandscape ? width * 0.76 : width * 0.80;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;
    const effSize = Math.round(fontSize * shrink);

    ctx.font = buildFontCss(boldWeight, effSize, familyStack);
    const widths = displayWords.map((w) => ctx.measureText(w).width);
    const effGap = gap * shrink;
    const totalW = widths.reduce((a, b) => a + b, 0) + effGap * Math.max(0, displayWords.length - 1);

    const padX = Math.round(36 * scale);
    const padY = Math.round(24 * scale);
    const boxW = totalW + padX * 2;
    const boxH = effSize + padY * 2;
    const y = isLandscape ? height * 0.84 : height * 0.77;
    const boxX = (width - boxW) / 2;
    const boxY = y - boxH / 2;

    ctx.shadowColor = 'rgba(34, 211, 238, 0.65)';
    ctx.shadowBlur = Math.round(26 * scale);
    ctx.fillStyle = 'rgba(9, 9, 11, 0.90)';
    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, Math.round(18 * scale));
    ctx.fill();

    ctx.lineWidth = Math.max(2, Math.round(4 * scale));
    ctx.strokeStyle = '#22D3EE';
    ctx.stroke();

    let x = (width - totalW) / 2;
    ctx.textAlign = 'left';
    for (let i = 0; i < displayWords.length; i++) {
      const isActive = i === localActiveIdx;
      if (isActive) {
        ctx.shadowColor = 'rgba(56, 189, 248, 0.95)';
        ctx.shadowBlur = Math.round(18 * scale);
        ctx.fillStyle = '#38BDF8';
      } else {
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.fillStyle = '#F8FAFC';
      }
      ctx.fillText(displayWords[i], x, y);
      x += widths[i] + effGap;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 6. WORD POP (5B): One word at a time, crisp spring bounce scale-in
  // -------------------------------------------------------------------------
  if (preset === 'word_pop') {
    const word = (chunk.words[0] || '').toUpperCase();
    // Bounce curve: 0.76 -> 1.18 over [0..0.28], settle 1.18 -> 1.00 over [0.28..0.60]
    let popScale = 1;
    if (wordProgress < 0.28) {
      const t = wordProgress / 0.28;
      popScale = 0.76 + (1.18 - 0.76) * (1 - Math.pow(1 - t, 2));
    } else if (wordProgress < 0.6) {
      const t = (wordProgress - 0.28) / 0.32;
      popScale = 1.18 - (1.18 - 1.0) * t;
    }
    const baseSize = Math.round(84 * scale);
    ctx.font = buildFontCss(boldWeight, baseSize, familyStack);
    const measured = ctx.measureText(word).width;
    const maxLineW = isLandscape ? width * 0.72 : width * 0.84;
    const shrink = measured * popScale > maxLineW ? maxLineW / (measured * popScale) : 1;
    const effSize = Math.round(baseSize * popScale * shrink);

    const y = isLandscape ? height * 0.82 : height * 0.76;
    ctx.font = buildFontCss(boldWeight, effSize, familyStack);
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(5, Math.round(16 * scale * shrink));
    ctx.strokeStyle = '#09090B';
    ctx.shadowColor = 'rgba(0,0,0,0.92)';
    ctx.shadowBlur = Math.round(18 * scale);
    ctx.shadowOffsetY = Math.round(6 * scale);
    ctx.strokeText(word, width / 2, y);

    ctx.shadowColor = 'transparent';
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(word, width / 2, y);

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 7. WORD HIGHLIGHT (5B): 3-4 words visible, active word shifts color & slight pop
  // -------------------------------------------------------------------------
  if (preset === 'word_highlight') {
    const baseSize = Math.round(58 * scale);
    const activeSize = Math.round(64 * scale);
    const gap = Math.round(16 * scale);

    const rawWidths = chunk.words.map((w, i) => {
      ctx.font = buildFontCss(boldWeight, i === localActiveIdx ? activeSize : baseSize, familyStack);
      return ctx.measureText(w).width;
    });
    const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chunk.words.length - 1);
    const maxLineW = isLandscape ? width * 0.78 : width * 0.88;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;

    const y = isLandscape ? height * 0.84 : height * 0.78;
    let x = (width - rawTotal * shrink) / 2;
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';

    for (let i = 0; i < chunk.words.length; i++) {
      const isActive = i === localActiveIdx;
      const effSize = Math.round((isActive ? activeSize : baseSize) * shrink);
      ctx.font = buildFontCss(boldWeight, effSize, familyStack);

      ctx.shadowColor = 'rgba(0,0,0,0.9)';
      ctx.shadowBlur = Math.round(12 * scale);
      ctx.shadowOffsetY = Math.round(4 * scale);
      ctx.lineWidth = Math.max(4, Math.round(11 * scale * shrink));
      ctx.strokeStyle = '#09090B';
      ctx.strokeText(chunk.words[i], x, y);

      ctx.shadowColor = 'transparent';
      ctx.fillStyle = isActive ? '#FACC15' : '#FFFFFF';
      ctx.fillText(chunk.words[i], x, y);

      x += (rawWidths[i] + gap) * shrink;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 8. KARAOKE FILL (5B): Progressive color sweep left-to-right per word
  // -------------------------------------------------------------------------
  if (preset === 'karaoke_fill') {
    const fontSize = Math.round(54 * scale);
    const gap = Math.round(18 * scale);
    ctx.font = buildFontCss(boldWeight, fontSize, familyStack);
    const rawWidths = chunk.words.map((w) => ctx.measureText(w).width);
    const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chunk.words.length - 1);
    const maxLineW = isLandscape ? width * 0.78 : width * 0.86;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;
    const effSize = Math.round(fontSize * shrink);

    ctx.font = buildFontCss(boldWeight, effSize, familyStack);
    const widths = chunk.words.map((w) => ctx.measureText(w).width);
    const effGap = gap * shrink;
    const totalW = widths.reduce((a, b) => a + b, 0) + effGap * Math.max(0, chunk.words.length - 1);

    const padX = Math.round(30 * scale);
    const padY = Math.round(18 * scale);
    const boxW = totalW + padX * 2;
    const boxH = effSize + padY * 2;
    const y = isLandscape ? height * 0.84 : height * 0.78;
    const boxX = (width - boxW) / 2;
    const boxY = y - boxH / 2;

    ctx.fillStyle = 'rgba(9, 9, 11, 0.72)';
    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, Math.round(18 * scale));
    ctx.fill();

    let x = (width - totalW) / 2;
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(3, Math.round(8 * scale * shrink));
    ctx.strokeStyle = '#09090B';

    for (let i = 0; i < chunk.words.length; i++) {
      const word = chunk.words[i];
      const wWidth = widths[i];

      ctx.strokeText(word, x, y);
      if (i < localActiveIdx) {
        ctx.fillStyle = '#38BDF8';
        ctx.fillText(word, x, y);
      } else if (i > localActiveIdx) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
        ctx.fillText(word, x, y);
      } else {
        // Base muted color + left-to-right clipped sweep fill
        ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
        ctx.fillText(word, x, y);

        ctx.save();
        ctx.beginPath();
        ctx.rect(x - 4, boxY, (wWidth + 6) * wordProgress, boxH);
        ctx.clip();
        ctx.fillStyle = '#38BDF8';
        ctx.fillText(word, x, y);
        ctx.restore();
      }
      x += wWidth + effGap;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 9. VIRAL STROKE (5B): Bold uppercase + heavy stroke + vibrant yellow active word
  // -------------------------------------------------------------------------
  if (preset === 'viral_stroke') {
    const baseSize = Math.round(68 * scale);
    const activeSize = Math.round(76 * scale);
    const gap = Math.round(18 * scale);
    const displayWords = chunk.words.map((w) => w.toUpperCase());

    const rawWidths = displayWords.map((w, i) => {
      ctx.font = buildFontCss(boldWeight, i === localActiveIdx ? activeSize : baseSize, familyStack);
      return ctx.measureText(w).width;
    });
    const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, displayWords.length - 1);
    const maxLineW = isLandscape ? width * 0.78 : width * 0.88;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;

    const y = isLandscape ? height * 0.83 : height * 0.77;
    let x = (width - rawTotal * shrink) / 2;
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';

    for (let i = 0; i < displayWords.length; i++) {
      const isActive = i === localActiveIdx;
      const effSize = Math.round((isActive ? activeSize : baseSize) * shrink);
      ctx.font = buildFontCss(boldWeight, effSize, familyStack);

      ctx.shadowColor = 'rgba(0,0,0,0.96)';
      ctx.shadowBlur = Math.round(18 * scale);
      ctx.shadowOffsetY = Math.round(8 * scale);
      ctx.lineWidth = Math.max(6, Math.round(20 * scale * shrink));
      ctx.strokeStyle = '#000000';
      ctx.strokeText(displayWords[i], x, y - (isActive ? 4 * scale : 0));

      ctx.shadowColor = 'transparent';
      ctx.fillStyle = isActive ? '#FDE047' : '#FFFFFF';
      ctx.fillText(displayWords[i], x, y - (isActive ? 4 * scale : 0));

      x += (rawWidths[i] + gap) * shrink;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 10. TYPEWRITER (5B): Progressive word/char reveal + crisp accent cursor
  // -------------------------------------------------------------------------
  if (preset === 'typewriter') {
    const activeWord = chunk.words[localActiveIdx] || '';
    const charsVisible = Math.max(1, Math.ceil(activeWord.length * wordProgress));
    const revealedWords = [
      ...chunk.words.slice(0, localActiveIdx),
      activeWord.slice(0, charsVisible),
    ];
    const lineText = `${revealedWords.join(' ')}|`;

    const fontSize = Math.round(46 * scale);
    ctx.font = buildFontCss(boldWeight, fontSize, familyStack);
    const fullLine = `${chunk.words.join(' ')}|`;
    const maxMeasure = ctx.measureText(fullLine).width;
    const maxLineW = isLandscape ? width * 0.76 : width * 0.84;
    const shrink = maxMeasure > maxLineW ? maxLineW / maxMeasure : 1;
    const effSize = Math.round(fontSize * shrink);

    ctx.font = buildFontCss(boldWeight, effSize, familyStack);
    const drawnWidth = ctx.measureText(lineText).width;
    const padX = Math.round(30 * scale);
    const padY = Math.round(18 * scale);
    const boxW = drawnWidth + padX * 2;
    const boxH = effSize + padY * 2;
    const y = isLandscape ? height * 0.84 : height * 0.79;

    ctx.fillStyle = 'rgba(9, 9, 11, 0.78)';
    drawRoundedRect(ctx, (width - boxW) / 2, y - boxH / 2, boxW, boxH, Math.round(14 * scale));
    ctx.fill();

    const textOnly = revealedWords.join(' ');
    const textW = ctx.measureText(textOnly).width;
    const startX = (width - drawnWidth) / 2;
    ctx.textAlign = 'left';

    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(textOnly, startX, y);

    ctx.fillStyle = '#FF6A1A';
    ctx.fillText('|', startX + textW, y);

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 11. WORD BUBBLE (5B): Rounded pill/bubble behind every individual word
  // -------------------------------------------------------------------------
  if (preset === 'word_bubble') {
    const fontSize = Math.round(48 * scale);
    ctx.font = buildFontCss(boldWeight, fontSize, familyStack);
    const padX = Math.round(22 * scale);
    const padY = Math.round(14 * scale);
    const bubbleGap = Math.round(14 * scale);

    const rawWidths = chunk.words.map((w) => ctx.measureText(w).width);
    const rawTotal =
      rawWidths.reduce((sum, w) => sum + w + padX * 2, 0) +
      bubbleGap * Math.max(0, chunk.words.length - 1);
    const maxLineW = isLandscape ? width * 0.80 : width * 0.88;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;
    const effSize = Math.round(fontSize * shrink);
    const effPadX = padX * shrink;
    const effPadY = padY * shrink;
    const effGap = bubbleGap * shrink;

    ctx.font = buildFontCss(boldWeight, effSize, familyStack);
    const widths = chunk.words.map((w) => ctx.measureText(w).width);
    const totalW =
      widths.reduce((sum, w) => sum + w + effPadX * 2, 0) +
      effGap * Math.max(0, chunk.words.length - 1);

    const y = isLandscape ? height * 0.84 : height * 0.78;
    let x = (width - totalW) / 2;
    ctx.textAlign = 'left';

    for (let i = 0; i < chunk.words.length; i++) {
      const isActive = i === localActiveIdx;
      const bw = widths[i] + effPadX * 2;
      const bh = effSize + effPadY * 2;
      const radius = Math.round(20 * scale * shrink);

      ctx.shadowColor = isActive ? 'rgba(255, 106, 26, 0.50)' : 'rgba(0, 0, 0, 0.45)';
      ctx.shadowBlur = Math.round((isActive ? 18 : 10) * scale);
      ctx.fillStyle = isActive ? '#FF6A1A' : 'rgba(24, 24, 27, 0.88)';
      drawRoundedRect(ctx, x, y - bh / 2, bw, bh, radius);
      ctx.fill();

      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      if (!isActive) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
        ctx.lineWidth = Math.max(1, Math.round(2 * scale));
        ctx.stroke();
      }

      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(chunk.words[i], x + effPadX, y);
      x += bw + effGap;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 12. GLOW WORD (5B): Gradient fill + radiant neon glow on active word
  // -------------------------------------------------------------------------
  if (preset === 'glow_word') {
    const baseSize = Math.round(56 * scale);
    const activeSize = Math.round(62 * scale);
    const gap = Math.round(18 * scale);

    const rawWidths = chunk.words.map((w, i) => {
      ctx.font = buildFontCss(boldWeight, i === localActiveIdx ? activeSize : baseSize, familyStack);
      return ctx.measureText(w).width;
    });
    const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chunk.words.length - 1);
    const maxLineW = isLandscape ? width * 0.78 : width * 0.88;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;

    const y = isLandscape ? height * 0.84 : height * 0.78;
    let x = (width - rawTotal * shrink) / 2;
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';

    for (let i = 0; i < chunk.words.length; i++) {
      const isActive = i === localActiveIdx;
      const effSize = Math.round((isActive ? activeSize : baseSize) * shrink);
      ctx.font = buildFontCss(boldWeight, effSize, familyStack);
      const wWidth = rawWidths[i] * shrink;

      ctx.lineWidth = Math.max(3, Math.round(9 * scale * shrink));
      ctx.strokeStyle = 'rgba(9, 9, 11, 0.88)';
      ctx.shadowColor = isActive ? 'rgba(56, 189, 248, 0.95)' : 'rgba(0, 0, 0, 0.75)';
      ctx.shadowBlur = Math.round((isActive ? 26 : 10) * scale);
      ctx.strokeText(chunk.words[i], x, y);

      if (isActive) {
        const grad = ctx.createLinearGradient(x, y - effSize * 0.5, x + Math.max(20, wWidth), y + effSize * 0.5);
        grad.addColorStop(0, '#38BDF8');
        grad.addColorStop(0.55, '#FDE68A');
        grad.addColorStop(1, '#F472B6');
        ctx.fillStyle = grad;
      } else {
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.fillStyle = '#F8FAFC';
      }
      ctx.fillText(chunk.words[i], x, y);

      x += (rawWidths[i] + gap) * shrink;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 13. STACKED ACTIVE (5B): Two-line stacked layout with active word enlarged
  // -------------------------------------------------------------------------
  const baseSize = Math.round(44 * scale);
  const activeSize = Math.round(66 * scale);
  const gap = Math.round(16 * scale);
  const mid = chunk.words.length > 2 ? Math.ceil(chunk.words.length / 2) : chunk.words.length;
  const lineGroups: Array<{ words: Array<{ text: string; isActive: boolean }> }> = [
    {
      words: chunk.words.slice(0, mid).map((text, i) => ({
        text,
        isActive: i === localActiveIdx,
      })),
    },
  ];
  if (mid < chunk.words.length) {
    lineGroups.push({
      words: chunk.words.slice(mid).map((text, i) => ({
        text,
        isActive: mid + i === localActiveIdx,
      })),
    });
  }

  const maxLineW = isLandscape ? width * 0.78 : width * 0.86;
  const lineMetrics = lineGroups.map((lg) => {
    const widths = lg.words.map((item) => {
      ctx.font = buildFontCss(boldWeight, item.isActive ? activeSize : baseSize, familyStack);
      return ctx.measureText(item.text).width;
    });
    const rawTotal = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, lg.words.length - 1);
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;
    return { widths, rawTotal, shrink };
  });

  const baseAnchorY = isLandscape ? height * 0.80 : height * 0.75;
  const lineSpacing = Math.round(70 * scale);
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';

  for (let li = 0; li < lineGroups.length; li++) {
    const lg = lineGroups[li];
    const m = lineMetrics[li];
    const lineY =
      lineGroups.length === 1
        ? baseAnchorY + lineSpacing * 0.35
        : baseAnchorY + (li === 0 ? -lineSpacing * 0.45 : lineSpacing * 0.6);
    let x = (width - m.rawTotal * m.shrink) / 2;

    for (let wi = 0; wi < lg.words.length; wi++) {
      const item = lg.words[wi];
      const effSize = Math.round((item.isActive ? activeSize : baseSize) * m.shrink);
      ctx.font = buildFontCss(boldWeight, effSize, familyStack);

      ctx.shadowColor = 'rgba(0,0,0,0.92)';
      ctx.shadowBlur = Math.round(14 * scale);
      ctx.shadowOffsetY = Math.round(5 * scale);
      ctx.lineWidth = Math.max(4, Math.round((item.isActive ? 14 : 10) * scale * m.shrink));
      ctx.strokeStyle = '#09090B';
      ctx.strokeText(item.text, x, lineY);

      ctx.shadowColor = 'transparent';
      ctx.fillStyle = item.isActive ? '#FF6A1A' : '#FFFFFF';
      ctx.fillText(item.text, x, lineY);

      x += (m.widths[wi] + gap) * m.shrink;
    }
  }

  ctx.restore();
}

