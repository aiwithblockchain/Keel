import assert from "node:assert/strict";
import test from "node:test";

import {
  POINTER_UP_CLICK_SUPPRESS_MS,
  isPointInRect,
  shouldActivateOnClick,
  shouldActivateOnPointerUp,
  startPressGesture,
} from "../src/clickGuard.ts";

test("the suppression window stays inside the measured band", () => {
  // Measured on the iOS shell: short enough that a deliberate re-tap works,
  // long enough to cover the synthesized click that trails pointerup.
  assert.ok(
    POINTER_UP_CLICK_SUPPRESS_MS >= 500 &&
      POINTER_UP_CLICK_SUPPRESS_MS <= 700,
  );
});

test("a click trailing a pointerup activation is suppressed", () => {
  const firedAt = 1_000;
  assert.equal(shouldActivateOnClick(firedAt, firedAt + 50), false);
  assert.equal(
    shouldActivateOnClick(firedAt, firedAt + POINTER_UP_CLICK_SUPPRESS_MS - 1),
    false,
  );
});

test("a click after the window is a new gesture", () => {
  const firedAt = 1_000;
  assert.equal(
    shouldActivateOnClick(firedAt, firedAt + POINTER_UP_CLICK_SUPPRESS_MS),
    true,
  );
  assert.equal(shouldActivateOnClick(firedAt, firedAt + 5_000), true);
});

test("the first click (keyboard or assistive activation) always activates", () => {
  assert.equal(shouldActivateOnClick(null, 1_000), true);
});

test("a press gesture matches only its pointer and press rect", () => {
  const rect = { left: 100, top: 300, right: 300, bottom: 350 };
  const gesture = startPressGesture(7, rect);
  assert.equal(shouldActivateOnPointerUp(gesture, 7, 200, 330), true);
  // Layout shift after the keyboard closes does not change the press rect.
  assert.equal(shouldActivateOnPointerUp(gesture, 7, 200, 330), true);
  assert.equal(shouldActivateOnPointerUp(gesture, 7, 200, 520), false);
  assert.equal(shouldActivateOnPointerUp(gesture, 8, 200, 330), false);
  assert.equal(shouldActivateOnPointerUp(null, 7, 200, 330), false);
  assert.equal(isPointInRect(rect, 100, 300), true);
  assert.equal(isPointInRect(rect, 300, 350), true);
  assert.equal(isPointInRect(rect, 99, 300), false);
});
