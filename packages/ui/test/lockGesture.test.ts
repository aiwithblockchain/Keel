import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  UNLOCK_CLICK_SUPPRESS_MS,
  isPointInRect,
  shouldUnlockOnClick,
  shouldUnlockOnPointerUp,
  startUnlockGesture,
} from "../src/lockGesture.ts";

const lockScreen = readFileSync(
  new URL("../src/LockScreen.tsx", import.meta.url),
  "utf8",
);

const button = { left: 100, top: 300, right: 300, bottom: 350 };

test("a pointerup inside the live button rect unlocks once", () => {
  let gesture: ReturnType<typeof startUnlockGesture> | null =
    startUnlockGesture(7);
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, button, 200, 330),
    true,
  );
  // The handler consumes the record; a second pointerup cannot fire again.
  gesture = null;
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, button, 200, 330),
    false,
  );
});

test("a pointerup outside the button rect does not unlock", () => {
  const gesture = startUnlockGesture(7);
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, button, 150, 400),
    false,
  );
  // The rect is the button's current one: a page shift between down and up
  // still decides by where the release lands.
  const shifted = { left: 100, top: 500, right: 300, bottom: 550 };
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, shifted, 200, 330),
    false,
  );
});

test("a different pointer never completes the gesture", () => {
  const gesture = startUnlockGesture(7);
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 8, button, 200, 330),
    false,
  );
});

test("a click trailing a pointerup unlock is suppressed", () => {
  assert.ok(UNLOCK_CLICK_SUPPRESS_MS >= 500 && UNLOCK_CLICK_SUPPRESS_MS <= 700);
  const firedAt = 1_000;
  assert.equal(shouldUnlockOnClick(firedAt, firedAt + 50), false);
  assert.equal(
    shouldUnlockOnClick(firedAt, firedAt + UNLOCK_CLICK_SUPPRESS_MS - 1),
    false,
  );
  assert.equal(
    shouldUnlockOnClick(firedAt, firedAt + UNLOCK_CLICK_SUPPRESS_MS),
    true,
  );
});

test("keyboard and VoiceOver clicks (no pointer gesture) always unlock", () => {
  assert.equal(shouldUnlockOnClick(null, 1_000), true);
});

test("rect containment is inclusive on the edges", () => {
  assert.equal(isPointInRect(button, 100, 300), true);
  assert.equal(isPointInRect(button, 300, 350), true);
  assert.equal(isPointInRect(button, 99, 300), false);
});

test("LockScreen wires pointerup activation with cancel cleanup", () => {
  assert.match(lockScreen, /onPointerDown=\{onUnlockPointerDown\}/);
  assert.match(lockScreen, /onPointerUp=\{onUnlockPointerUp\}/);
  assert.match(lockScreen, /onPointerCancel=\{clearUnlockGesture\}/);
  assert.match(lockScreen, /onPointerLeave=\{clearUnlockGesture\}/);
  assert.match(lockScreen, /onClick=\{onUnlockClick\}/);
  assert.match(lockScreen, /event\.preventDefault\(\);/);
  assert.match(lockScreen, /getBoundingClientRect\(\)/);
  assert.match(lockScreen, /performance\.now\(\)/);
  // The cancelled-pointerdown handler is what the device measured dropping
  // the click; it must not come back as an activation path.
  assert.doesNotMatch(lockScreen, /onMouseDown=/);
  // Enter in the password field still unlocks through the same function.
  assert.match(lockScreen, /if \(event\.key === "Enter"\) \{\s*unlock\(\);/);
});
