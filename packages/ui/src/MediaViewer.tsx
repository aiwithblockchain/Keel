import { useCallback, useEffect, useRef, useState } from "react";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import { useSystemBarsSurface } from "./SystemBarsProvider.tsx";
import { formatBytes } from "./storage.ts";
import { stepIndex } from "./viewerPaging.ts";
import {
  TAP_MAX_MOVE_PX,
  VIEWER_SLIDE_MS,
  VIEWER_SNAP_BACK_MS,
  VIEWER_TAP_CLOSE_DELAY_MS,
  beginDrag,
  clampDrag,
  isDoubleTap,
  prefersReducedMotion,
  resolveRelease,
  shouldAnimateSnapBack,
  shouldCloseOnImageTap,
  shouldCloseOnStageTap,
  signForSlide,
  type StageGesture,
  type TapPoint,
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
  position,
  total,
  sizeBytes,
  fileName,
  failureNotice,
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
  /** 1-based page position and total count across the viewer's entry list. */
  position?: number;
  total?: number;
  /** Plaintext size of the shown original, formatted in the meta row. */
  sizeBytes?: number;
  /** Optional file name; falls back to the localized Photo label. */
  fileName?: string;
  /** Original failed while the preview is shown: retry bar inside the dialog. */
  failureNotice?: {
    message: string;
    retryLabel: string;
    onRetry: () => void;
  } | null;
  t: Strings;
  onClose: () => void;
  /** One page step: +1 newer, -1 older. */
  onNavigate?: (delta: -1 | 1) => void;
}) {
  const count = typeof total === "number" && total > 0 ? total : 1;
  const current = Math.min(count, Math.max(1, position ?? 1));
  useSystemBarsSurface("viewer");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [phase, setPhase] = useState<Phase>("idle");
  const [drag, setDrag] = useState(0);
  const [slideDir, setSlideDir] = useState<-1 | 1>(1);
  const phaseRef = useRef<Phase>("idle");
  const slideDirRef = useRef<-1 | 1>(1);
  const scaleRef = useRef(1);
  scaleRef.current = scale;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const lastTap = useRef<TapPoint | null>(null);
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
  const frameTimer = useRef<number | null>(null);
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;

  const hasPrev = prevUrl !== null;
  const hasNext = nextUrl !== null;
  const prevIndex = stepIndex(current - 1, -1, count);
  const nextIndex = stepIndex(current - 1, 1, count);
  const canPrev = hasPrev && prevIndex !== current - 1;
  const canNext = hasNext && nextIndex !== current - 1;
  const showNav = count > 1;

  function enterPhase(next: Phase) {
    phaseRef.current = next;
    setPhase(next);
  }

  const clampScale = (value: number) => Math.min(4, Math.max(1, value));

  function reducedMotion(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return prefersReducedMotion(
      window.matchMedia("(prefers-reduced-motion: reduce)"),
    );
  }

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
    if (frameTimer.current !== null) {
      cancelAnimationFrame(frameTimer.current);
      frameTimer.current = null;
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

  // Escape, initial focus and Tab trapping share the app's dialog contract.
  useDialogFocus(true, dialogRef, closeViewer);

  useEffect(() => clearPendingClose, [clearPendingClose]);
  useEffect(() => clearNavigationTimers, [clearNavigationTimers]);

  useEffect(() => {
    reset();
    clearNavigationTimers();
    clearPendingClose();
    lastTap.current = null;
    phaseRef.current = "idle";
    setPhase("idle");
    setDrag(0);
  }, [entryKey, reset, clearNavigationTimers, clearPendingClose]);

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
    if (pointers.current.size >= 2) {
      // Moves during the snap were ignored; re-baseline the pinch from where
      // the fingers are now so the next move cannot jump by the frozen
      // distance (a second finger held through the snap-back).
      const distance = pointersDistance();
      // Coincident fingers give no usable ratio; keep the last good baseline.
      if (distance > 0) {
        pinch.current = { distance, scale: scaleRef.current };
      }
      panStart.current = null;
    } else {
      pinch.current = null;
    }
  }

  function slideTo(delta: -1 | 1) {
    slideDirRef.current = delta;
    setSlideDir(delta);
    enterPhase("sliding");
    clearNavigationTimers();
    if (reducedMotion()) {
      // A 0ms transition fires no transitionend; commit on the next frame
      // instead of waiting for the fallback timer. The handle is tracked so
      // closing before the frame cannot still navigate.
      frameTimer.current = requestAnimationFrame(() => {
        frameTimer.current = null;
        finishSlide();
      });
      return;
    }
    // Fallback for a missing transitionend (throttled frame).
    commitTimer.current = window.setTimeout(finishSlide, VIEWER_SLIDE_MS);
  }

  function snapBack() {
    enterPhase("snapping");
    setDrag(0);
    clearNavigationTimers();
    if (reducedMotion()) {
      frameTimer.current = requestAnimationFrame(() => {
        frameTimer.current = null;
        finishSnap();
      });
      return;
    }
    snapTimer.current = window.setTimeout(finishSnap, VIEWER_SNAP_BACK_MS);
  }

  const trackTransform =
    phase === "drag"
      ? `translateX(${drag}px)`
      : phase === "sliding"
        ? `translateX(${signForSlide(slideDir) * 100}%)`
        : "translateX(0)";

  function stepBy(delta: -1 | 1) {
    if (
      !onNavigate ||
      phaseRef.current === "sliding" ||
      phaseRef.current === "snapping"
    ) {
      return;
    }
    const from = current - 1;
    if (stepIndex(from, delta, count) === from) {
      return;
    }
    slideTo(delta);
  }

  return (
    <div
      ref={dialogRef}
      className="viewer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="viewer-title"
    >
      <div className="viewer-bar">
        <button
          className="viewer-close icon-btn"
          type="button"
          aria-label={t.close}
          onClick={closeViewer}
        >
          ×
        </button>
        <h2 id="viewer-title" className="viewer-title">
          {alt || t.chat.photo}
        </h2>
        {count > 1 ? (
          <span className="viewer-count">{`${current} / ${count}`}</span>
        ) : null}
      </div>
      <div
        className="viewer-stage"
        ref={stageRef}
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
            // A pinch is never the second tap of a double-tap.
            lastTap.current = null;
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
          // Keep the stored positions fresh even while a snap/slide ignores
          // input: the pinch baseline re-samples from them when it ends.
          pointers.current.set(event.pointerId, {
            x: event.clientX,
            y: event.clientY,
          });
          if (phaseRef.current === "sliding" || phaseRef.current === "snapping") {
            return;
          }
          if (gesture.current && gestureStart.current) {
            gesture.current.movedPx = Math.max(
              gesture.current.movedPx,
              Math.hypot(
                event.clientX - gestureStart.current.x,
                event.clientY - gestureStart.current.y,
              ),
            );
            // Past the tap tolerance this gesture can no longer be a tap, so
            // an old tap must not make a later quick tap look like a double.
            if (gesture.current.movedPx > TAP_MAX_MOVE_PX) {
              lastTap.current = null;
            }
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
              const dx = event.clientX - start.x;
              if (!shouldAnimateSnapBack(dx, hasPrev, hasNext)) {
                // Pulled an end page outward: the track never moved, so do not
                // lock input behind an invisible snap-back.
                clearNavigationTimers();
                phaseRef.current = "idle";
                setPhase("idle");
                setDrag(0);
                return;
              }
              const delta = resolveRelease(dx, hasPrev, hasNext);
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
          // Double-tap zoom is judged from our own click stream: WKWebView
          // does not always synthesize dblclick, and the platform window is
          // not uniform across shells.
          const point: TapPoint = {
            time: Date.now(),
            x: event.clientX,
            y: event.clientY,
          };
          if (isDoubleTap(lastTap.current, point)) {
            lastTap.current = null;
            clearPendingClose();
            if (scaleRef.current > 1) {
              reset();
            } else {
              setScale(2.5);
            }
            return;
          }
          lastTap.current = point;
          // The image tap may be the first half of a double-tap zoom; the
          // second tap (or a new gesture) cancels this timer.
          clearPendingClose();
          closeTimer.current = window.setTimeout(() => {
            closeTimer.current = null;
            lastTap.current = null;
            closeViewer();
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
      <div className="viewer-meta">
        <span>{fileName || t.chat.photo}</span>
        {typeof sizeBytes === "number" && sizeBytes > 0 ? (
          <span>{formatBytes(sizeBytes)}</span>
        ) : null}
      </div>
      {showNav ? (
        <div className="viewer-actions">
          <button
            className="icon-btn"
            type="button"
            aria-label={t.chat.previousPhoto}
            disabled={!canPrev}
            onClick={() => stepBy(-1)}
          >
            ‹
          </button>
          <span className="hint">{t.chat.viewerPosition(current, count)}</span>
          <button
            className="icon-btn"
            type="button"
            aria-label={t.chat.nextPhoto}
            disabled={!canNext}
            onClick={() => stepBy(1)}
          >
            ›
          </button>
        </div>
      ) : null}
      <p className="viewer-hint">
        {count > 1 ? t.chat.zoomHintBrowse : t.chat.zoomHint}
      </p>
      <p className="viewer-note">{t.chat.viewerPrivacyNote}</p>
      {failureNotice ? (
        <div className="viewer-notice" role="alert">
          <span>{failureNotice.message}</span>
          <button
            className="secondary"
            type="button"
            onClick={failureNotice.onRetry}
          >
            {failureNotice.retryLabel}
          </button>
        </div>
      ) : null}
    </div>
  );
}
