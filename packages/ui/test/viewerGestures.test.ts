import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  TAP_MAX_MOVE_PX,
  VIEWER_TAP_CLOSE_DELAY_MS,
  isTapGesture,
  shouldCloseOnImageTap,
  shouldCloseOnStageTap,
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

test("a still single-finger tap on the image closes at 1x", () => {
  const image = gesture({ targetIsStage: false });
  assert.equal(shouldCloseOnImageTap({ scale: 1, gesture: image }), true);
  assert.equal(
    shouldCloseOnImageTap({ scale: 1, gesture: gesture({ targetIsStage: false, movedPx: 8 }) }),
    true,
  );
  assert.equal(
    shouldCloseOnImageTap({ scale: 1, gesture: gesture({ targetIsStage: false, movedPx: 9 }) }),
    false,
  );
});

test("zoom, pinch and drag never close from the image", () => {
  const image = gesture({ targetIsStage: false });
  assert.equal(shouldCloseOnImageTap({ scale: 2.5, gesture: image }), false);
  assert.equal(shouldCloseOnImageTap({ scale: 1.01, gesture: image }), false);
  assert.equal(
    shouldCloseOnImageTap({ scale: 1, gesture: gesture({ targetIsStage: false, maxPointers: 2 }) }),
    false,
  );
  assert.equal(
    shouldCloseOnImageTap({ scale: 1, gesture: gesture({ targetIsStage: false, movedPx: 40 }) }),
    false,
  );
  // Back at 1x the same tap closes again (WeChat-style).
  assert.equal(shouldCloseOnImageTap({ scale: 1, gesture: image }), true);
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
  assert.match(mediaViewer, /shouldCloseOnImageTap\(\{ scale, gesture: info \}\)/);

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
  assert.match(image![0], /mediaFlow\.phase === "sending"/);
});
