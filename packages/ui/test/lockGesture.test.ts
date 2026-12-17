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

test("a pointerup inside the press rect unlocks once", () => {
  let gesture: ReturnType<typeof startUnlockGesture> | null =
    startUnlockGesture(7, button);
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, 200, 330),
    true,
  );
  // The handler consumes the record; a second pointerup cannot fire again.
  gesture = null;
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, 200, 330),
    false,
  );
});

test("a pointerup outside the press rect does not unlock", () => {
  const gesture = startUnlockGesture(7, button);
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, 150, 400),
    false,
  );
});

test("a keyboard-driven layout shift between down and up keeps the first tap", () => {
  // SEC-04: the first tap on Unlock while the keyboard is open can close the
  // keyboard and move the button before the finger lifts. Touch pointerup is
  // still delivered to the button (implicit capture); the release point stays
  // inside the rect captured at pointerdown.
  const gesture = startUnlockGesture(7, button);
  assert.equal(shouldUnlockOnPointerUp(gesture, 7, 200, 330), true);
  // A release outside the original press rect (even if it would now land in
  // a shifted rect) still cancels.
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 7, 200, 520),
    false,
  );
});

test("a different pointer never completes the gesture", () => {
  const gesture = startUnlockGesture(7, button);
  assert.equal(
    shouldUnlockOnPointerUp(gesture, 8, 200, 330),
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

test("LockScreen wires pointerup activation against the captured press rect", () => {
  assert.match(lockScreen, /onPointerDown=\{onUnlockPointerDown\}/);
  assert.match(lockScreen, /onPointerUp=\{onUnlockPointerUp\}/);
  assert.match(lockScreen, /onPointerCancel=\{clearUnlockGesture\}/);
  // The layout shift on the first tap must not clear the armed gesture via
  // pointerleave before the pointerup arrives.
  assert.doesNotMatch(lockScreen, /onPointerLeave=\{clearUnlockGesture\}/);
  assert.match(lockScreen, /onClick=\{onUnlockClick\}/);
  assert.match(lockScreen, /event\.preventDefault\(\);/);
  assert.match(
    lockScreen,
    /unlockGesture\.current = startUnlockGesture\(\s*event\.pointerId,\s*event\.currentTarget\.getBoundingClientRect\(\),\s*\);/,
  );
  assert.match(
    lockScreen,
    /shouldUnlockOnPointerUp\(\s*gesture,\s*event\.pointerId,\s*event\.clientX,\s*event\.clientY,\s*\)/,
  );
  assert.match(lockScreen, /performance\.now\(\)/);
  // The last-pointerup suppression only stamps after a valid activation, so a
  // rejected pointerup leaves the click fallback available.
  assert.match(
    lockScreen,
    /lastUnlockPointerUp\.current = performance\.now\(\);\s*unlock\(\);/,
  );
  // The cancelled-pointerdown handler is what the device measured dropping
  // the click; it must not come back as an activation path.
  assert.doesNotMatch(lockScreen, /onMouseDown=/);
  // Enter in the password field still unlocks through the same function.
  assert.match(lockScreen, /if \(event\.key === "Enter"\) \{\s*unlock\(\);/);
});
