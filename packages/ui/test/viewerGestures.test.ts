import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  TAP_MAX_MOVE_PX,
  VIEWER_CLOSE_OPEN_GUARD_MS,
  VIEWER_DOUBLE_TAP_MS,
  VIEWER_DOUBLE_TAP_SLOP_PX,
  VIEWER_SLIDE_MS,
  VIEWER_SNAP_BACK_MS,
  VIEWER_SWIPE_MIN_PX,
  VIEWER_TAP_CLOSE_DELAY_MS,
  beginDrag,
  clampDrag,
  isDoubleTap,
  isTapGesture,
  prefersReducedMotion,
  resolveRelease,
  shouldAnimateSnapBack,
  shouldCloseOnImageTap,
  shouldCloseOnStageTap,
  signForSlide,
  type TapPoint,
} from "../src/viewerGestures.ts";

const mediaViewer = readFileSync(
  new URL("../src/MediaViewer.tsx", import.meta.url),
  "utf8",
);
const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

function gesture(
  overrides: Partial<{
    targetIsStage: boolean;
    movedPx: number;
    maxPointers: number;
  }> = {},
) {
  return {
    targetIsStage: true,
    movedPx: 0,
    maxPointers: 1,
    ...overrides,
  };
}

test("a still single-finger tap on the backdrop closes", () => {
  assert.equal(TAP_MAX_MOVE_PX, 8);
  assert.equal(shouldCloseOnStageTap(gesture()), true);
});

test("a backdrop decision never fires for image taps", () => {
  assert.equal(shouldCloseOnStageTap(gesture({ targetIsStage: false })), false);
  // Even a still finger is not a backdrop tap when it landed on the image.
  assert.equal(isTapGesture(gesture({ targetIsStage: false })), true);
});

test("a still single-finger tap on the image closes at any zoom", () => {
  const image = gesture({ targetIsStage: false });
  assert.equal(shouldCloseOnImageTap(image), true);
  assert.equal(
    shouldCloseOnImageTap(gesture({ targetIsStage: false, movedPx: 8 })),
    true,
  );
  assert.equal(
    shouldCloseOnImageTap(gesture({ targetIsStage: false, movedPx: 9 })),
    false,
  );
});

test("pinches, drags and backdrop taps never take the image-tap path", () => {
  const image = gesture({ targetIsStage: false });
  assert.equal(
    shouldCloseOnImageTap(gesture({ targetIsStage: false, maxPointers: 2 })),
    false,
  );
  assert.equal(
    shouldCloseOnImageTap(gesture({ targetIsStage: false, movedPx: 40 })),
    false,
  );
  assert.equal(shouldCloseOnImageTap(gesture({ targetIsStage: true })), false);
  // Zoom no longer gates the tap; the short delay protects the double-tap.
  assert.equal(shouldCloseOnImageTap(image), true);
});

test("the image tap waits briefly so a double-tap zoom can cancel it", () => {
  assert.equal(VIEWER_TAP_CLOSE_DELAY_MS, 300);
  // The close must not outlive the double-tap window, or a slow second tap
  // would arrive after the viewer already closed.
  assert.equal(VIEWER_TAP_CLOSE_DELAY_MS, VIEWER_DOUBLE_TAP_MS);
  assert.ok(VIEWER_TAP_CLOSE_DELAY_MS <= 350);
});

test("movement past the threshold is a pan, not a tap", () => {
  assert.equal(shouldCloseOnStageTap(gesture({ movedPx: 8 })), true);
  assert.equal(shouldCloseOnStageTap(gesture({ movedPx: 9 })), false);
  // A zoomed drag that happens to end back near its start still moved.
  assert.equal(shouldCloseOnStageTap(gesture({ movedPx: 40 })), false);
});

test("pinches never close, even with no net movement", () => {
  assert.equal(shouldCloseOnStageTap(gesture({ maxPointers: 2 })), false);
  assert.equal(
    shouldCloseOnStageTap(gesture({ maxPointers: 3, movedPx: 65 })),
    false,
  );
});

test("the movement threshold is configurable", () => {
  assert.equal(isTapGesture(gesture({ movedPx: 20 }), 24), true);
  assert.equal(isTapGesture(gesture({ movedPx: 25 }), 24), false);
});

test("the viewer delays an image-tap close and its own double-tap cancels it", () => {
  assert.match(mediaViewer, /closeTimer\.current = window\.setTimeout\(/);
  assert.match(mediaViewer, /VIEWER_TAP_CLOSE_DELAY_MS/);
  assert.match(mediaViewer, /shouldCloseOnImageTap\(info\)/);
  // The tap no longer reads the zoom level.
  assert.doesNotMatch(mediaViewer, /shouldCloseOnImageTap\(\{ scale/);

  // Double-tap zoom is judged from our own click stream, not the platform's
  // dblclick (WKWebView does not always synthesize one, and its window is not
  // uniform across shells).
  assert.doesNotMatch(mediaViewer, /onDoubleClick/);
  assert.match(mediaViewer, /isDoubleTap\(lastTap\.current, point\)/);
  const doubleTap = slice(
    mediaViewer,
    "if (isDoubleTap(lastTap.current, point)) {",
    "lastTap.current = point;",
  );
  assert.match(doubleTap, /clearPendingClose\(\)/);
  assert.match(doubleTap, /setScale\(2\.5\)/);
  assert.match(doubleTap, /reset\(\)/);

  // A new gesture (second tap / pinch) also cancels the pending close.
  const pointerdown = slice(
    mediaViewer,
    "onPointerDown={(event) => {",
    "onPointerMove=",
  );
  assert.match(pointerdown, /clearPendingClose\(\)/);
  // WKWebView swallows the click after a pointerdown preventDefault; the
  // dismiss path must not add one.
  assert.doesNotMatch(pointerdown, /preventDefault/);
});

test("a second tap within the window zooms; apart or far away does not", () => {
  const first: TapPoint = { time: 1000, x: 50, y: 50 };
  assert.equal(isDoubleTap(null, first), false);
  assert.equal(isDoubleTap(first, { time: 1100, x: 52, y: 51 }), true);
  // The window itself still counts; a millisecond past it does not.
  assert.equal(
    isDoubleTap(first, { time: 1000 + VIEWER_DOUBLE_TAP_MS, x: 50, y: 50 }),
    true,
  );
  assert.equal(
    isDoubleTap(first, { time: 1001 + VIEWER_DOUBLE_TAP_MS, x: 50, y: 50 }),
    false,
  );
  // Taps far apart are two separate taps (each would close), not a zoom.
  assert.equal(
    isDoubleTap(first, {
      time: 1100,
      x: 50 + VIEWER_DOUBLE_TAP_SLOP_PX + 1,
      y: 50,
    }),
    false,
  );
  assert.equal(
    isDoubleTap(first, {
      time: 1100,
      x: 50 + VIEWER_DOUBLE_TAP_SLOP_PX,
      y: 50,
    }),
    true,
  );
  // A clock that goes backwards is never a double-tap.
  assert.equal(isDoubleTap(first, { time: 999, x: 50, y: 50 }), false);
});

test("reduce-motion is read from the OS preference, missing means off", () => {
  assert.equal(prefersReducedMotion({ matches: true }), true);
  assert.equal(prefersReducedMotion({ matches: false }), false);
  assert.equal(prefersReducedMotion(null), false);
  assert.equal(prefersReducedMotion(undefined), false);
});

test("reduced motion commits on a frame instead of waiting for 220ms", () => {
  assert.match(
    mediaViewer,
    /window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)/,
  );
  const slide = slice(mediaViewer, "function slideTo(", "function snapBack(");
  assert.match(slide, /frameTimer\.current = requestAnimationFrame\(/);
  assert.match(slide, /finishSlide\(\);/);
  assert.match(slide, /window\.setTimeout\(finishSlide, VIEWER_SLIDE_MS\)/);
  const snap = slice(
    mediaViewer,
    "function snapBack(",
    "const trackTransform",
  );
  assert.match(snap, /frameTimer\.current = requestAnimationFrame\(/);
  assert.match(snap, /finishSnap\(\);/);
  assert.match(snap, /window\.setTimeout\(finishSnap, VIEWER_SNAP_BACK_MS\)/);
  // Both timers sit behind the reduced-motion branch: a 0ms transition fires
  // no transitionend, so the frame (not the fallback) finishes the move.
  assert.ok(
    slide.indexOf("reducedMotion()") <
      slide.indexOf("window.setTimeout(finishSlide"),
  );
  assert.ok(
    snap.indexOf("reducedMotion()") <
      snap.indexOf("window.setTimeout(finishSnap"),
  );
});

test("the reduced-motion frame is cancelled when the viewer closes", () => {
  assert.match(mediaViewer, /const frameTimer = useRef<number \| null>\(null\)/);
  const clear = slice(
    mediaViewer,
    "const clearNavigationTimers = useCallback(() => {",
    "}, []);",
  );
  assert.match(clear, /cancelAnimationFrame\(frameTimer\.current\)/);
  assert.match(clear, /frameTimer\.current = null;/);
  // Closing cancels it, so a closed viewer never calls onNavigate.
  const close = slice(
    mediaViewer,
    "const closeViewer = useCallback(() => {",
    "}, [clearPendingClose, clearNavigationTimers, onClose]);",
  );
  assert.match(close, /clearNavigationTimers\(\)/);
});

test("a pinch held through a snap-back re-baselines from live pointers", () => {
  // Positions are stored before the snap/slide early return, so the baseline
  // is measured where the fingers actually are now.
  const move = slice(mediaViewer, "onPointerMove={(event) => {", "onPointerUp=");
  assert.ok(
    move.indexOf("pointers.current.set(event.pointerId") <
      move.indexOf('phaseRef.current === "sliding"'),
  );
  const snap = slice(
    mediaViewer,
    "function finishSnap(",
    "function slideTo(",
  );
  assert.match(snap, /const distance = pointersDistance\(\);/);
  assert.match(
    snap,
    /if \(distance > 0\) \{\s*pinch\.current = \{ distance, scale: scaleRef\.current \}/,
  );
  // Coincident fingers leave the last good baseline in place.
  assert.doesNotMatch(snap, /pinch\.current = \{ distance: 0/);
  assert.match(snap, /else \{\s*pinch\.current = null;/);
});

test("a released drag with no displacement goes idle without a snap-back", () => {
  // Pulling an end page outward never moved the track.
  assert.equal(shouldAnimateSnapBack(40, false, true), false);
  assert.equal(shouldAnimateSnapBack(-40, true, false), false);
  assert.equal(shouldAnimateSnapBack(-40, false, false), false);
  // Any displacement, including a below-threshold one, animates back.
  assert.equal(shouldAnimateSnapBack(40, true, true), true);
  assert.equal(shouldAnimateSnapBack(-30, true, true), true);
  assert.equal(shouldAnimateSnapBack(0, true, true), false);

  const up = slice(mediaViewer, "onPointerUp={(event) => {", "onPointerCancel=");
  assert.match(up, /shouldAnimateSnapBack\(dx, hasPrev, hasNext\)/);
  assert.ok(
    up.indexOf("shouldAnimateSnapBack(dx, hasPrev, hasNext)") <
      up.indexOf("resolveRelease(dx, hasPrev, hasNext)"),
  );
  // The clamped-zero path clears input state directly, never calling snapBack.
  const clamped = slice(
    up,
    "if (!shouldAnimateSnapBack(dx, hasPrev, hasNext)) {",
    "const delta = resolveRelease(dx, hasPrev, hasNext);",
  );
  assert.doesNotMatch(clamped, /snapBack\(\)/);
  assert.match(clamped, /setPhase\("idle"\)/);
});

test("a moved or pinched gesture cannot be the second tap of a double-tap", () => {
  // A second finger down is a pinch, never a tap.
  const down = slice(
    mediaViewer,
    "onPointerDown={(event) => {",
    "onPointerMove=",
  );
  const pinchStart = slice(
    down,
    "if (pointers.current.size === 2) {",
    'if (phaseRef.current === "drag") {',
  );
  assert.match(pinchStart, /lastTap\.current = null;/);
  // Moving past the tap tolerance clears the remembered tap.
  const move = slice(mediaViewer, "onPointerMove={(event) => {", "onPointerUp=");
  assert.match(
    move,
    /if \(gesture\.current\.movedPx > TAP_MAX_MOVE_PX\) \{\s*lastTap\.current = null;/,
  );
});

test("the chat ignores bubble taps for a moment after the viewer closes", () => {
  assert.equal(VIEWER_CLOSE_OPEN_GUARD_MS, 350);
  // The viewer's own close path and the guard must not overlap in time.
  assert.ok(VIEWER_CLOSE_OPEN_GUARD_MS >= VIEWER_TAP_CLOSE_DELAY_MS);
  const closedAt = chatScreen.match(
    /const viewerClosedAt = useRef\(0\);/,
  );
  assert.ok(closedAt, "viewerClosedAt ref exists");
  // One guarded entry point for every open path, including the outbox.
  const opener = slice(
    chatScreen,
    "function openViewerEntries(",
    "function openImage(",
  );
  assert.match(
    opener,
    /Date\.now\(\) - viewerClosedAt\.current < VIEWER_CLOSE_OPEN_GUARD_MS/,
  );
  assert.match(opener, /setViewer\(\{ entries, index: index < 0 \? 0 : index \}\)/);
  const openImage = slice(
    chatScreen,
    "function openImage(",
    "const downloaded = downloads[attachment.mediaId];",
  );
  assert.match(openImage, /openViewerEntries\(entries, index\)/);
  assert.doesNotMatch(openImage, /setViewer\(/);
  const outbox = slice(
    chatScreen,
    "onOpenImage={(entry) => {",
    "\n              />",
  );
  assert.match(outbox, /openViewerEntries\(/);
  assert.doesNotMatch(outbox, /setViewer\(/);
  const close = slice(chatScreen, "onClose={() => {", "onNavigate=");
  assert.match(close, /viewerClosedAt\.current = Date\.now\(\);/);
  assert.match(close, /setViewer\(null\);/);
  // The back press closes the viewer and stamps the same moment.
  const back = slice(chatScreen, "if (viewerRef.current) {", "if (attachMenuRef.current) {");
  assert.match(back, /viewerClosedAt\.current = Date\.now\(\);/);
  assert.match(back, /setViewer\(null\);/);
});

test("a tap on the draft thumbnail cancels the attachment", () => {
  const image = chatScreen.match(
    /<img\s+className="media-draft-image"[\s\S]*?\/>/,
  );
  assert.ok(image, "the draft thumbnail exists");
  assert.match(image![0], /onClick=\{\(event\) => \{/);
  assert.match(image![0], /event\.stopPropagation\(\)/);
  assert.match(image![0], /sessionRef\.current\?\.cancel\(\)/);
});

test("a released drag pages one step only with a neighbour", () => {
  assert.equal(VIEWER_SWIPE_MIN_PX, 60);
  assert.equal(VIEWER_SLIDE_MS, 220);
  assert.equal(VIEWER_SNAP_BACK_MS, 180);
  // Left = newer (+1), right = older (-1).
  assert.equal(resolveRelease(-80, true, true), 1);
  assert.equal(resolveRelease(80, true, true), -1);
  assert.equal(resolveRelease(-30, true, true), 0);
  // The boundary itself pages.
  assert.equal(resolveRelease(-60, true, true), 1);
  assert.equal(resolveRelease(60, true, true), -1);
  // A side without a neighbour never pages.
  assert.equal(resolveRelease(-80, true, false), 0);
  assert.equal(resolveRelease(80, false, true), 0);
});

test("the track follows the finger but never past an end", () => {
  assert.equal(clampDrag(-40, true, true), -40);
  assert.equal(clampDrag(40, true, true), 40);
  // First image: dragging right does not move at all.
  assert.equal(clampDrag(40, false, true), 0);
  // Last image: dragging left does not move at all.
  assert.equal(clampDrag(-40, true, false), 0);
  assert.equal(clampDrag(-40, false, false), 0);
});

test("drag starts after 10px of clearly horizontal travel", () => {
  assert.equal(beginDrag(10, 0), false);
  assert.equal(beginDrag(11, 0), true);
  assert.equal(beginDrag(-11, 0), true);
  // Axis lock: vertical or equal travel never starts a page drag.
  assert.equal(beginDrag(40, 40), false);
  assert.equal(beginDrag(40, 30), true);
  assert.equal(beginDrag(5, 0), false);
});

test("the visual slide direction is opposite the page delta", () => {
  // Next sits to the right, so revealing it moves the track left.
  assert.equal(signForSlide(1), -1);
  assert.equal(signForSlide(-1), 1);
  assert.equal(signForSlide(0), 0);
  // Continuity: a leftward drag already sits negative and keeps going left.
  const next = resolveRelease(-80, true, true);
  assert.equal(next, 1);
  assert.equal(signForSlide(next), -1);
  const prev = resolveRelease(80, true, true);
  assert.equal(prev, -1);
  assert.equal(signForSlide(prev), 1);
});
