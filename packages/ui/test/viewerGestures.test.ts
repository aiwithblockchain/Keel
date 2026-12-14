import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  TAP_MAX_MOVE_PX,
  VIEWER_SLIDE_MS,
  VIEWER_SNAP_BACK_MS,
  VIEWER_SWIPE_MIN_PX,
  VIEWER_TAP_CLOSE_DELAY_MS,
  beginDrag,
  clampDrag,
  isTapGesture,
  resolveRelease,
  shouldCloseOnImageTap,
  shouldCloseOnStageTap,
  signForSlide,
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
  // Zoom no longer gates the tap; the 250ms delay protects the double-tap.
  assert.equal(shouldCloseOnImageTap(image), true);
});

test("the image tap waits briefly so a double-tap zoom can cancel it", () => {
  assert.equal(VIEWER_TAP_CLOSE_DELAY_MS, 250);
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

test("the viewer delays an image-tap close and dblclick cancels it", () => {
  assert.match(mediaViewer, /closeTimer\.current = window\.setTimeout\(/);
  assert.match(mediaViewer, /VIEWER_TAP_CLOSE_DELAY_MS/);
  assert.match(mediaViewer, /shouldCloseOnImageTap\(info\)/);
  // The tap no longer reads the zoom level.
  assert.doesNotMatch(mediaViewer, /shouldCloseOnImageTap\(\{ scale/);

  const dblclick = slice(
    mediaViewer,
    "onDoubleClick={() => {",
    "onPointerDown=",
  );
  assert.match(dblclick, /clearPendingClose\(\)/);
  assert.match(dblclick, /setScale\(2\.5\)/);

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
