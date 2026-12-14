import { useCallback, useEffect, useRef, useState } from "react";

import type { Strings } from "./i18n.ts";
import {
  VIEWER_SLIDE_MS,
  VIEWER_SNAP_BACK_MS,
  VIEWER_TAP_CLOSE_DELAY_MS,
  beginDrag,
  clampDrag,
  resolveRelease,
  shouldCloseOnImageTap,
  shouldCloseOnStageTap,
  signForSlide,
  type StageGesture,
} from "./viewerGestures.ts";

type Phase = "idle" | "drag" | "snapping" | "sliding";

/**
 * Full-screen local image viewer (batch 1b: local files only, no download).
 * Pinch or wheel zooms, one finger pans while zoomed, double-click toggles,
 * Escape/close button or a single tap on the backdrop or the image (at any
 * zoom)
 * dismisses (the image tap waits briefly so a double-tap zoom can cancel it).
 * At 1x a single horizontal drag follows the finger across neighbouring
 * images; the page is committed only after the slide animation finishes, so a
 * key change never cuts it off.
 */
export function MediaViewer({
  url,
  alt,
  entryKey,
  prevUrl,
  nextUrl,
  t,
  onClose,
  onNavigate,
}: {
  url: string;
  alt: string;
  /** Changes when the viewer pages to another message; resets zoom/pan. */
  entryKey: string;
  /** Neighbouring page URLs, null at the ends of the list. */
  prevUrl: string | null;
  nextUrl: string | null;
  t: Strings;
  onClose: () => void;
  /** One page step: +1 newer, -1 older. */
  onNavigate?: (delta: -1 | 1) => void;
}) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [phase, setPhase] = useState<Phase>("idle");
  const [drag, setDrag] = useState(0);
  const [slideDir, setSlideDir] = useState<-1 | 1>(1);
  const phaseRef = useRef<Phase>("idle");
  const slideDirRef = useRef<-1 | 1>(1);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const pinch = useRef<{ distance: number; scale: number } | null>(null);
  const panStart = useRef<{ x: number; y: number; ox: number; oy: number } | null>(
    null,
  );
  // Gesture history for the stage's synthesized click: the backdrop tap must
  // be told apart from image taps, pans and pinches.
  const gesture = useRef<StageGesture | null>(null);
  const gestureStart = useRef<{ x: number; y: number } | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  // Image taps close after a short delay so the first click of a double-tap
  // zoom does not dismiss the viewer before the dblclick arrives.
  const closeTimer = useRef<number | null>(null);
  const commitTimer = useRef<number | null>(null);
  const snapTimer = useRef<number | null>(null);
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;

  const hasPrev = prevUrl !== null;
  const hasNext = nextUrl !== null;

  function enterPhase(next: Phase) {
    phaseRef.current = next;
    setPhase(next);
  }

  const clampScale = (value: number) => Math.min(4, Math.max(1, value));

  const clearPendingClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const clearNavigationTimers = useCallback(() => {
    if (commitTimer.current !== null) {
      window.clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
    if (snapTimer.current !== null) {
      window.clearTimeout(snapTimer.current);
      snapTimer.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const closeViewer = useCallback(() => {
    clearPendingClose();
    clearNavigationTimers();
    onClose();
  }, [clearPendingClose, clearNavigationTimers, onClose]);

  useEffect(() => clearPendingClose, [clearPendingClose]);
  useEffect(() => clearNavigationTimers, [clearNavigationTimers]);

  useEffect(() => {
    reset();
    clearNavigationTimers();
    phaseRef.current = "idle";
    setPhase("idle");
    setDrag(0);
  }, [entryKey, reset, clearNavigationTimers]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeViewer();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeViewer]);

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

  /** The slide finished: only now may the page index change. */
  function finishSlide() {
    if (phaseRef.current !== "sliding") {
      return;
    }
    clearNavigationTimers();
    phaseRef.current = "idle";
    setPhase("idle");
    setDrag(0);
    onNavigateRef.current?.(slideDirRef.current);
  }

  function finishSnap() {
    if (phaseRef.current !== "snapping") {
      return;
    }
    clearNavigationTimers();
    phaseRef.current = "idle";
    setPhase("idle");
    setDrag(0);
  }

  function slideTo(delta: -1 | 1) {
    slideDirRef.current = delta;
    setSlideDir(delta);
    enterPhase("sliding");
    clearNavigationTimers();
    // Fallback for a missing transitionend (reduced motion, throttled frame).
    commitTimer.current = window.setTimeout(finishSlide, VIEWER_SLIDE_MS);
  }

  function snapBack() {
    enterPhase("snapping");
    setDrag(0);
    clearNavigationTimers();
    snapTimer.current = window.setTimeout(finishSnap, VIEWER_SNAP_BACK_MS);
  }

  const trackTransform =
    phase === "drag"
      ? `translateX(${drag}px)`
      : phase === "sliding"
        ? `translateX(${signForSlide(slideDir) * 100}%)`
        : "translateX(0)";

  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label={alt}>
      <button
        className="viewer-close icon-btn"
        type="button"
        aria-label={t.close}
        onClick={closeViewer}
      >
        ×
      </button>
      <div
        className="viewer-stage"
        ref={stageRef}
        onDoubleClick={() => {
          if (phaseRef.current !== "idle") {
            return;
          }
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
          // While the track animates, presses are ignored; close/back stay
          // available and cancel the animation through their own handlers.
          if (phaseRef.current === "sliding" || phaseRef.current === "snapping") {
            return;
          }
          if (pointers.current.size === 0) {
            // A new gesture (second tap of a double-tap, or a pinch) invalidates
            // a pending image-tap close.
            clearPendingClose();
            dragStart.current = null;
            gestureStart.current = { x: event.clientX, y: event.clientY };
            gesture.current = {
              // Pointer capture retargets later events to the stage, so the
              // backdrop decision must remember the real down target.
              targetIsStage: !(event.target instanceof HTMLImageElement),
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
            if (phaseRef.current === "drag") {
              // A second finger cancels the follow-drag immediately.
              dragStart.current = null;
              snapBack();
            }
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
          if (phaseRef.current === "sliding" || phaseRef.current === "snapping") {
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
          if (phaseRef.current === "drag") {
            const start = dragStart.current;
            if (start) {
              setDrag(
                clampDrag(event.clientX - start.x, hasPrev, hasNext),
              );
            }
            return;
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
            return;
          }
          // At 1x a single finger that moves clearly sideways starts the
          // follow-drag; the page itself waits for the release.
          const start = gestureStart.current;
          if (
            phaseRef.current === "idle" &&
            pointers.current.size === 1 &&
            scale === 1 &&
            start
          ) {
            const dx = event.clientX - start.x;
            const dy = event.clientY - start.y;
            if (beginDrag(dx, dy)) {
              dragStart.current = { x: start.x, y: start.y };
              enterPhase("drag");
              setDrag(clampDrag(dx, hasPrev, hasNext));
            }
          }
        }}
        onPointerUp={(event) => {
          if (phaseRef.current === "drag") {
            const start = dragStart.current;
            pointers.current.delete(event.pointerId);
            pinch.current = null;
            panStart.current = null;
            dragStart.current = null;
            if (start) {
              const delta = resolveRelease(
                event.clientX - start.x,
                hasPrev,
                hasNext,
              );
              if (delta === 0) {
                snapBack();
              } else {
                slideTo(delta);
              }
            }
            return;
          }
          pointers.current.delete(event.pointerId);
          if (pointers.current.size < 2) {
            pinch.current = null;
          }
          panStart.current = null;
        }}
        onPointerCancel={(event) => {
          if (phaseRef.current === "drag") {
            dragStart.current = null;
            snapBack();
          }
          pointers.current.delete(event.pointerId);
          pinch.current = null;
          panStart.current = null;
          gesture.current = null;
          gestureStart.current = null;
        }}
        onClick={(event) => {
          if (phaseRef.current !== "idle") {
            return;
          }
          const history = gesture.current;
          gesture.current = null;
          gestureStart.current = null;
          const info = {
            targetIsStage: history
              ? history.targetIsStage
              : !(event.target instanceof HTMLImageElement),
            movedPx: history?.movedPx ?? 0,
            maxPointers: history?.maxPointers ?? 1,
          };
          // Keep a dismissing tap out of the chat underneath; a leaked click
          // there would immediately reopen the viewer.
          if (shouldCloseOnStageTap(info)) {
            event.preventDefault();
            event.stopPropagation();
            closeViewer();
            return;
          }
          if (!shouldCloseOnImageTap(info)) {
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
        <div
          className={`viewer-track ${phase}`}
          ref={trackRef}
          style={{ transform: trackTransform }}
          onTransitionEnd={(event) => {
            if (
              event.target !== trackRef.current ||
              event.propertyName !== "transform"
            ) {
              return;
            }
            if (phaseRef.current === "sliding") {
              finishSlide();
            } else if (phaseRef.current === "snapping") {
              finishSnap();
            }
          }}
        >
          <div className="viewer-frame frame-prev">
            {prevUrl ? (
              <img src={prevUrl} alt="" draggable={false} />
            ) : null}
          </div>
          <div className="viewer-frame frame-current">
            <img
              src={url}
              alt={alt}
              draggable={false}
              style={{
                transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
              }}
            />
          </div>
          <div className="viewer-frame frame-next">
            {nextUrl ? (
              <img src={nextUrl} alt="" draggable={false} />
            ) : null}
          </div>
        </div>
      </div>
      <div className="viewer-hint">{t.chat.zoomHint}</div>
    </div>
  );
}
