import type { AspectRatio, CaptionPreset, WordTimestamp } from '../shared/types';
import {
  buildCaptionChunks,
  CAPTION_PRESET_OPTIONS,
  cleanCaptionWords,
  getCaptionLayoutMetrics,
  getCaptionMaxWords,
  getEffectiveCaptionPreset,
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

/**
 * Single shared caption renderer used by BOTH ReelPlayer live preview canvas
 * and fallback browser export canvas. All 5 presets are unmistakably distinct.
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
  } else {
    words = cleanCaptionWords(narrationText);
    if (words.length === 0) return;
    chunks = buildCaptionChunks(narrationText, maxWords);
    if (chunks.length === 0) return;
    activeWordGlobalIdx = Math.min(words.length - 1, Math.floor(progress * words.length));
  }

  const chunkIdx = Math.min(
    chunks.length - 1,
    Math.floor(activeWordGlobalIdx / maxWords),
  );
  const chunk = chunks[chunkIdx];
  const localActiveIdx = Math.max(0, Math.min(chunk.words.length - 1, activeWordGlobalIdx - chunk.startWordIdx));

  const layout = getCaptionLayoutMetrics(width, height, resolvedRatio);
  const { scale } = layout;
  ctx.save();
  ctx.textBaseline = 'middle';

  // -------------------------------------------------------------------------
  // 1. BOLD POP: Massive uppercase stroked typography, orange popping active word
  // -------------------------------------------------------------------------
  if (preset === 'bold_pop') {
    const baseSize = Math.round(68 * scale);
    const activeSize = Math.round(78 * scale);
    const gap = Math.round(18 * scale);
    const displayWords = chunk.words.map((w) => w.toUpperCase());

    const widths = displayWords.map((w, i) => {
      ctx.font = `900 ${i === localActiveIdx ? activeSize : baseSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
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
      ctx.font = `900 ${fontSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
      ctx.textAlign = 'left';

      // Heavy comic/creator outline + drop shadow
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
  // 2. MINIMAL: Sleek frosted glass bar, refined sentence-case sans-serif
  // -------------------------------------------------------------------------
  if (preset === 'minimal') {
    const fontSize = Math.round(42 * scale);
    ctx.font = `500 ${fontSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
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

    // Draw words with subtle dimming on unspoken words
    const gap = Math.round(12 * scale * shrink);
    ctx.font = `500 ${effSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
    const wordWidths = chunk.words.map((w) => ctx.measureText(w).width);
    const totalW = wordWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chunk.words.length - 1);
    let x = (width - totalW) / 2;
    ctx.textAlign = 'left';

    for (let i = 0; i < chunk.words.length; i++) {
      ctx.font = `${i === localActiveIdx ? 700 : 400} ${effSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
      ctx.fillStyle = i <= localActiveIdx ? '#FFFFFF' : 'rgba(255, 255, 255, 0.62)';
      ctx.fillText(chunk.words[i], x, y);
      x += wordWidths[i] + gap;
    }

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 3. KARAOKE: Dark stage bar + glowing amber highlight pill behind active word + progress bar
  // -------------------------------------------------------------------------
  if (preset === 'karaoke') {
    const fontSize = Math.round(52 * scale);
    ctx.font = `800 ${fontSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
    const gap = Math.round(20 * scale);
    const rawWidths = chunk.words.map((w) => ctx.measureText(w).width);
    const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chunk.words.length - 1);
    const maxLineW = isLandscape ? width * 0.76 : width * 0.82;
    const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;
    const effSize = Math.round(fontSize * shrink);

    ctx.font = `800 ${effSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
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

    // Outer dark rounded container
    ctx.fillStyle = 'rgba(9, 9, 11, 0.80)';
    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, Math.round(24 * scale));
    ctx.fill();

    // Active word highlight pill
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

    // Bottom karaoke sweep progress bar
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
  // 4. CINEMATIC: Classic editorial serif gold-ivory film subtitle at lower edge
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
    ctx.font = `italic 500 ${fontSize}px Georgia, "Times New Roman", serif`;
    const measured = ctx.measureText(line).width;
    const maxLineW = isLandscape ? width * 0.78 : width * 0.84;
    const shrink = measured > maxLineW ? maxLineW / measured : 1;
    const effSize = Math.round(fontSize * shrink);

    const y = isLandscape ? height * 0.88 : height * 0.86;
    ctx.font = `italic 500 ${effSize}px Georgia, "Times New Roman", serif`;
    ctx.textAlign = 'center';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.95)';
    ctx.shadowBlur = Math.round(14 * scale);
    ctx.shadowOffsetY = Math.round(3 * scale);
    ctx.fillStyle = '#FEF3C7';
    ctx.fillText(line, width / 2, y);

    // Subtle thin amber cinematic hairline above subtitle
    ctx.shadowColor = 'transparent';
    const ruleW = Math.round(96 * scale);
    ctx.fillStyle = 'rgba(251, 191, 36, 0.65)';
    ctx.fillRect((width - ruleW) / 2, y - effSize * 0.95, ruleW, Math.max(1, Math.round(2 * scale)));

    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 5. NEON BOX: High-contrast obsidian card, electric cyan neon border + glowing active word
  // -------------------------------------------------------------------------
  const fontSize = Math.round(54 * scale);
  const displayWords = chunk.words.map((w) => w.toUpperCase());
  ctx.font = `800 ${fontSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
  const gap = Math.round(18 * scale);
  const rawWidths = displayWords.map((w) => ctx.measureText(w).width);
  const rawTotal = rawWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, displayWords.length - 1);
  const maxLineW = isLandscape ? width * 0.76 : width * 0.80;
  const shrink = rawTotal > maxLineW ? maxLineW / rawTotal : 1;
  const effSize = Math.round(fontSize * shrink);

  ctx.font = `800 ${effSize}px "Plus Jakarta Sans", "Inter", sans-serif`;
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

  // Neon outer glow + obsidian fill
  ctx.shadowColor = 'rgba(34, 211, 238, 0.65)';
  ctx.shadowBlur = Math.round(26 * scale);
  ctx.fillStyle = 'rgba(9, 9, 11, 0.90)';
  drawRoundedRect(ctx, boxX, boxY, boxW, boxH, Math.round(18 * scale));
  ctx.fill();

  ctx.lineWidth = Math.max(2, Math.round(4 * scale));
  ctx.strokeStyle = '#22D3EE';
  ctx.stroke();

  // Words inside neon card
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
}
