import { useCallback, useEffect, useRef, useState } from "react";

import type { Strings } from "./i18n.ts";
import {
  VIEWER_TAP_CLOSE_DELAY_MS,
  shouldCloseOnImageTap,
  shouldCloseOnStageTap,
  type StageGesture,
} from "./viewerGestures.ts";

/**
 * Full-screen local image viewer (batch 1b: local files only, no download).
 * Pinch or wheel zooms, one finger pans while zoomed, double-click toggles,
 * Escape/close button or a single tap on the backdrop or the image at 1x
 * dismisses (the image tap waits briefly so a double-tap zoom can cancel it).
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
  // Gesture history for the stage's synthesized click: the backdrop tap must
  // be told apart from image taps, pans and pinches.
  const gesture = useRef<StageGesture | null>(null);
  const gestureStart = useRef<{ x: number; y: number } | null>(null);
  // Image taps close after a short delay so the first click of a double-tap
  // zoom does not dismiss the viewer before the dblclick arrives.
  const closeTimer = useRef<number | null>(null);

  const clampScale = (value: number) => Math.min(4, Math.max(1, value));

  const clearPendingClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  useEffect(() => clearPendingClose, [clearPendingClose]);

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
          // The first click of this double-tap already queued an image-tap
          // close; the gesture is a zoom, not a dismiss.
          clearPendingClose();
          if (scale > 1) {
            reset();
          } else {
            setScale(2.5);
          }
        }}
        onPointerDown={(event) => {
          if (pointers.current.size === 0) {
            // A new gesture (second tap of a double-tap, or a pinch) invalidates
            // a pending image-tap close.
            clearPendingClose();
            gestureStart.current = { x: event.clientX, y: event.clientY };
            gesture.current = {
              // Pointer capture retargets later events to the stage, so the
              // backdrop decision must remember the real down target.
              targetIsStage: event.target === event.currentTarget,
              movedPx: 0,
              maxPointers: 1,
            };
          }
          event.currentTarget.setPointerCapture?.(event.pointerId);
          pointers.current.set(event.pointerId, {
            x: event.clientX,
            y: event.clientY,
          });
          if (gesture.current) {
            gesture.current.maxPointers = Math.max(
              gesture.current.maxPointers,
              pointers.current.size,
            );
          }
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
          if (gesture.current && gestureStart.current) {
            gesture.current.movedPx = Math.max(
              gesture.current.movedPx,
              Math.hypot(
                event.clientX - gestureStart.current.x,
                event.clientY - gestureStart.current.y,
              ),
            );
            gesture.current.maxPointers = Math.max(
              gesture.current.maxPointers,
              pointers.current.size,
            );
          }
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
          gesture.current = null;
          gestureStart.current = null;
        }}
        onClick={(event) => {
          const history = gesture.current;
          gesture.current = null;
          gestureStart.current = null;
          const info = {
            targetIsStage: history
              ? history.targetIsStage
              : event.target === event.currentTarget,
            movedPx: history?.movedPx ?? 0,
            maxPointers: history?.maxPointers ?? 1,
          };
          // Keep a dismissing tap out of the chat underneath; a leaked click
          // there would immediately reopen the viewer.
          if (shouldCloseOnStageTap(info)) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (!shouldCloseOnImageTap({ scale, gesture: info })) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          // The image tap may be the first half of a double-tap zoom; the
          // dblclick (or a new gesture) cancels this timer.
          clearPendingClose();
          closeTimer.current = window.setTimeout(() => {
            closeTimer.current = null;
            onClose();
          }, VIEWER_TAP_CLOSE_DELAY_MS);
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
