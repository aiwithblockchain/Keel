import { useCallback, useEffect, useRef, useState } from "react";

import type { Strings } from "./i18n.ts";

/**
 * Full-screen local image viewer (batch 1b: local files only, no download).
 * Pinch or wheel zooms, one finger pans while zoomed, double-click toggles,
 * Escape/close button or a click on the backdrop dismisses.
 */
export function MediaViewer({
  url,
  alt,
  t,
  onClose,
}: {
  url: string;
  alt: string;
  t: Strings;
  onClose: () => void;
}) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const stageRef = useRef<HTMLDivElement | null>(null);
  const pinch = useRef<{ distance: number; scale: number } | null>(null);
  const panStart = useRef<{ x: number; y: number; ox: number; oy: number } | null>(
    null,
  );

  const clampScale = (value: number) => Math.min(4, Math.max(1, value));

  const reset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // React registers wheel listeners as passive, so prevention needs a native
  // listener; otherwise the message list scrolls behind the overlay.
  useEffect(() => {
    const element = stageRef.current;
    if (!element) {
      return undefined;
    }
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      setScale((current) => {
        const next = clampScale(current - event.deltaY * 0.002);
        if (next === 1) {
          setOffset({ x: 0, y: 0 });
        }
        return next;
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  function pointersDistance(): number {
    const values = [...pointers.current.values()];
    if (values.length < 2) {
      return 0;
    }
    return Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
  }

  return (
    <div
      className="viewer"
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <button
        className="viewer-close icon-btn"
        type="button"
        aria-label={t.close}
        onClick={onClose}
      >
        ×
      </button>
      <div
        className="viewer-stage"
        ref={stageRef}
        onDoubleClick={() => {
          if (scale > 1) {
            reset();
          } else {
            setScale(2.5);
          }
        }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture?.(event.pointerId);
          pointers.current.set(event.pointerId, {
            x: event.clientX,
            y: event.clientY,
          });
          if (pointers.current.size === 2) {
            pinch.current = { distance: pointersDistance(), scale };
            panStart.current = null;
          } else if (scale > 1) {
            panStart.current = {
              x: event.clientX,
              y: event.clientY,
              ox: offset.x,
              oy: offset.y,
            };
          }
        }}
        onPointerMove={(event) => {
          if (!pointers.current.has(event.pointerId)) {
            return;
          }
          pointers.current.set(event.pointerId, {
            x: event.clientX,
            y: event.clientY,
          });
          if (pointers.current.size >= 2 && pinch.current) {
            const distance = pointersDistance();
            if (pinch.current.distance > 0) {
              const next = clampScale(
                pinch.current.scale * (distance / pinch.current.distance),
              );
              if (next === 1) {
                setOffset({ x: 0, y: 0 });
              }
              setScale(next);
            }
            return;
          }
          if (panStart.current && scale > 1) {
            setOffset({
              x: panStart.current.ox + (event.clientX - panStart.current.x),
              y: panStart.current.oy + (event.clientY - panStart.current.y),
            });
          }
        }}
        onPointerUp={(event) => {
          pointers.current.delete(event.pointerId);
          if (pointers.current.size < 2) {
            pinch.current = null;
          }
          panStart.current = null;
        }}
        onPointerCancel={(event) => {
          pointers.current.delete(event.pointerId);
          pinch.current = null;
          panStart.current = null;
        }}
      >
        <img
          src={url}
          alt={alt}
          draggable={false}
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }}
        />
      </div>
      <div className="viewer-hint">{t.chat.zoomHint}</div>
    </div>
  );
}
