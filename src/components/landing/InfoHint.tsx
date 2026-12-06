import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const HINT_OPEN_EVENT = 'reely-landing-hint-open';

export const InfoHint: React.FC<{
  text: string;
  label: string;
}> = ({ text, label }) => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const instanceId = useId();
  const bubbleId = `${instanceId}-bubble`;
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 16,
    ready: false,
  });

  useEffect(() => {
    const onOtherOpen = (event: Event) => {
      const activeId = (event as CustomEvent<string>).detail;
      if (activeId !== instanceId) {
        setOpen(false);
      }
    };
    window.addEventListener(HINT_OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(HINT_OPEN_EVENT, onOtherOpen);
  }, [instanceId]);

  useEffect(() => {
    if (!open) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (bubbleRef.current?.contains(target)) return;
      setOpen(false);
    };

    const onScrollOrResize = () => {
      setOpen(false);
    };

    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !bubbleRef.current) {
      return;
    }

    const triggerRect = triggerRef.current.getBoundingClientRect();
    const bubbleRect = bubbleRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 16;
    const gap = 8;

    const spaceBelow = vh - triggerRect.bottom - margin;
    const spaceAbove = triggerRect.top - margin;
    const placeAbove = spaceBelow < bubbleRect.height + gap && spaceAbove >= spaceBelow;

    const top = placeAbove
      ? Math.max(margin, triggerRect.top - bubbleRect.height - gap)
      : Math.min(vh - bubbleRect.height - margin, triggerRect.bottom + gap);

    if (vw < 860) {
      setPos({ top, left: margin, ready: true });
      return;
    }

    const maxDesktopWidth = Math.min(260, vw - margin * 2);
    const triggerCenter = triggerRect.left + triggerRect.width / 2;
    const unclampedLeft = triggerCenter - Math.min(bubbleRect.width, maxDesktopWidth) / 2;
    const clampedLeft = Math.max(
      margin,
      Math.min(vw - Math.min(bubbleRect.width, maxDesktopWidth) - margin, unclampedLeft),
    );

    setPos({ top, left: clampedLeft, ready: true });
  }, [open, text]);

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        setPos((p) => ({ ...p, ready: false }));
        window.dispatchEvent(new CustomEvent<string>(HINT_OPEN_EVENT, { detail: instanceId }));
      }
      return next;
    });
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="landing-info-btn"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? bubbleId : undefined}
        onClick={toggle}
      >
        i
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={bubbleRef}
            id={bubbleId}
            role="tooltip"
            className="landing-info-bubble"
            style={{
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              visibility: pos.ready ? 'visible' : 'hidden',
            }}
          >
            {text}
          </div>,
          document.body,
        )}
    </>
  );
};
