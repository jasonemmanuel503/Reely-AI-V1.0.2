import React, { useEffect, useMemo, useRef, useState } from 'react';

export interface ShowcaseCanvasReel {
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

const SCENE_TINTS = ['#FF6A1A', '#6C5CE7', '#1D9E75', '#D97706'];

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

function wrapTextLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i += 1) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

export const ShowcaseCanvasPlayer: React.FC<{
  reels: ShowcaseCanvasReel[];
  activeIdx: number;
  playing: boolean;
  captionIdx: number;
  onSelectReel: (idx: number) => void;
  onCloseCanvas: () => void;
  closeLabel: string;
}> = ({ reels, activeIdx, playing, captionIdx, onSelectReel, onCloseCanvas, closeLabel }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const loadedImagesRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const animStartRef = useRef<number>(0);
  const [imageTick, setImageTick] = useState(0);

  const safeIdx = reels.length > 0 ? activeIdx % reels.length : 0;
  const activeReel = reels[safeIdx];

  const captions = useMemo(() => {
    if (!activeReel) return [];
    if (activeReel.captions?.length) return activeReel.captions;
    if (activeReel.hook_line) return [activeReel.hook_line];
    return [activeReel.title];
  }, [activeReel]);

  const currentCaptionIdx = captions.length > 0 ? captionIdx % captions.length : 0;

  // Preload cover images for smooth canvas drawing and cross-scene cuts
  useEffect(() => {
    let cancelled = false;
    reels.forEach((reel) => {
      const url = reel.cover_url?.trim();
      if (!url || loadedImagesRef.current.has(url)) return;
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.onload = () => {
        if (cancelled) return;
        loadedImagesRef.current.set(url, img);
        setImageTick((n) => n + 1);
      };
      img.src = url;
    });
    return () => {
      cancelled = true;
    };
  }, [reels]);

  useEffect(() => {
    animStartRef.current = performance.now();
  }, [safeIdx, currentCaptionIdx]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !activeReel) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let rafId = 0;

    const drawFrame = (now: number) => {
      const w = canvas.width;
      const h = canvas.height;
      const beatDurationMs = 1800;
      const elapsed = playing && !prefersReduced ? now - animStartRef.current : 450;
      const beatProgress = Math.min(1, Math.max(0, elapsed / beatDurationMs));

      // Background base
      ctx.fillStyle = '#14121F';
      ctx.fillRect(0, 0, w, h);

      // Select current scene image (rotate through available showcase images per beat or keep hero reel first)
      const primaryUrl = activeReel.cover_url?.trim();
      const beatReel = reels[(safeIdx + currentCaptionIdx) % Math.max(1, reels.length)];
      const frameUrl =
        currentCaptionIdx === 0
          ? primaryUrl
          : beatReel?.cover_url?.trim() || primaryUrl;
      const img = frameUrl ? loadedImagesRef.current.get(frameUrl) : undefined;

      if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        // Ken Burns motion: subtle smooth zoom + gentle pan per beat
        const dir = currentCaptionIdx % 2 === 0 ? 1 : -1;
        const zoom = prefersReduced ? 1.04 : 1.04 + beatProgress * 0.08;
        const panX = prefersReduced ? 0 : dir * (beatProgress - 0.5) * 14;
        const panY = prefersReduced ? 0 : (beatProgress - 0.5) * -8;

        const imgAspect = img.naturalWidth / img.naturalHeight;
        const boxAspect = w / h;
        let drawW = w;
        let drawH = h;
        if (imgAspect > boxAspect) {
          drawH = h * zoom;
          drawW = drawH * imgAspect;
        } else {
          drawW = w * zoom;
          drawH = drawW / imgAspect;
        }
        const dx = (w - drawW) / 2 + panX;
        const dy = (h - drawH) / 2 + panY;

        ctx.save();
        ctx.drawImage(img, dx, dy, drawW, drawH);
        ctx.restore();
      } else {
        // Flat architectural vector scene fallback if cover image has not loaded
        const accent = SCENE_TINTS[(safeIdx + currentCaptionIdx) % SCENE_TINTS.length];
        ctx.fillStyle = '#1E1B2E';
        ctx.fillRect(0, 0, w, h);

        const floatOffset = prefersReduced ? 0 : Math.sin(now / 700) * 8;
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(w * 0.5, h * 0.36 + floatOffset, w * 0.2, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
        ctx.beginPath();
        ctx.moveTo(0, h * 0.72);
        ctx.quadraticCurveTo(w * 0.5, h * 0.58 + floatOffset * 0.5, w, h * 0.72);
        ctx.lineTo(w, h);
        ctx.lineTo(0, h);
        ctx.closePath();
        ctx.fill();
      }

      // Subtle top meta strip
      ctx.fillStyle = 'rgba(20, 18, 31, 0.68)';
      drawRoundedRect(ctx, 14, 14, w - 28, 28, 9);
      ctx.fill();

      ctx.fillStyle = '#FFFFFF';
      ctx.font = '500 12px Inter, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(activeReel.style_label || activeReel.title, 24, 28, w - 95);

      ctx.fillStyle = '#FF6A1A';
      ctx.textAlign = 'right';
      ctx.fillText(`${currentCaptionIdx + 1}/${Math.max(1, captions.length)}`, w - 24, 28);

      // Animated lower-third caption box
      const activeLine = captions[currentCaptionIdx] || activeReel.title;
      if (activeLine) {
        ctx.font = '600 18px Inter, system-ui, sans-serif';
        const lines = wrapTextLines(ctx, activeLine, w - 64);
        const lineHeight = 24;
        const boxPadY = 12;
        const boxH = lines.length * lineHeight + boxPadY * 2;
        const slideLift = prefersReduced ? 0 : (1 - Math.min(1, beatProgress * 4)) * 8;
        const boxY = h - boxH - 22 + slideLift;

        ctx.fillStyle = 'rgba(20, 18, 31, 0.86)';
        drawRoundedRect(ctx, 18, boxY, w - 36, boxH, 12);
        ctx.fill();

        ctx.fillStyle = '#FFFFFF';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        lines.forEach((line, idx) => {
          ctx.fillText(line, w / 2, boxY + boxPadY + idx * lineHeight + lineHeight / 2);
        });
      }

      if (playing && !prefersReduced) {
        rafId = window.requestAnimationFrame(drawFrame);
      }
    };

    drawFrame(performance.now());
    if (playing && !prefersReduced) {
      rafId = window.requestAnimationFrame(drawFrame);
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [activeReel, captions, currentCaptionIdx, imageTick, playing, reels, safeIdx]);

  if (!activeReel) return null;

  return (
    <div className="landing-canvas-stage">
      <div className="landing-canvas-topbar">
        <span className="landing-canvas-title">
          {activeReel.title} · {activeReel.language_label}
        </span>
        <button
          type="button"
          className="landing-canvas-close"
          onClick={onCloseCanvas}
        >
          {closeLabel}
        </button>
      </div>

      <div className="landing-canvas-frame-wrap">
        <canvas
          ref={canvasRef}
          width={324}
          height={540}
          className="landing-canvas-el"
          aria-label={activeReel.title}
        />
      </div>

      <div className="landing-canvas-reels">
        {reels.map((item, idx) => {
          const active = idx === safeIdx;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectReel(idx)}
              className={`landing-canvas-chip ${active ? 'is-active' : ''}`}
            >
              {item.title}
            </button>
          );
        })}
      </div>
    </div>
  );
};
