import assert from "node:assert/strict";
import test from "node:test";

import {
  TAP_MAX_MOVE_PX,
  isTapGesture,
  shouldCloseOnStageTap,
} from "../src/viewerGestures.ts";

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
  assert.equal(TAP_MAX_MOVE_PX, 10);
  assert.equal(shouldCloseOnStageTap(gesture()), true);
});

test("taps on the image never close, so double-click zoom keeps working", () => {
  assert.equal(shouldCloseOnStageTap(gesture({ targetIsStage: false })), false);
  // Even a still finger is not a backdrop tap when it landed on the image.
  assert.equal(isTapGesture(gesture({ targetIsStage: false })), true);
});

test("movement past the threshold is a pan, not a tap", () => {
  assert.equal(shouldCloseOnStageTap(gesture({ movedPx: 10 })), true);
  assert.equal(shouldCloseOnStageTap(gesture({ movedPx: 11 })), false);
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
