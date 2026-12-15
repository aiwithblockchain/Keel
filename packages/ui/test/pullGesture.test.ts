import assert from "node:assert/strict";
import test from "node:test";

import { shouldUnlockOnClick } from "../src/lockGesture.ts";
import {
  INITIAL_PULL_GESTURE,
  pullGestureEvent,
  type PullGestureState,
} from "../src/pullGesture.ts";

function down(
  x: number,
  y: number,
  canPull = true,
  pointerId = 1,
  now = 0,
): PullGestureState {
  return pullGestureEvent(INITIAL_PULL_GESTURE, {
    type: "down",
    pointerId,
    x,
    y,
    canPull,
    now,
  }).state;
}

function move(
  state: PullGestureState,
  x: number,
  y: number,
  opts: { pointerId?: number; atTop?: boolean; cancelable?: boolean } = {},
) {
  return pullGestureEvent(state, {
    type: "move",
    pointerId: opts.pointerId ?? 1,
    x,
    y,
    atTop: opts.atTop ?? true,
    cancelable: opts.cancelable ?? true,
  });
}

function up(
  state: PullGestureState,
  y: number,
  now = 1000,
  pointerId = 1,
) {
  return pullGestureEvent(state, { type: "up", pointerId, y, now });
}

test("a press that never engages is an ordinary tap", () => {
  const pressed = down(0, 100);
  assert.equal(pressed.pointerId, 1);
  const released = up(pressed, 100);
  assert.equal(released.probe, false);
  assert.equal(released.state.pointerId, null);
  // No suppression window: the tap's own click must go through.
  assert.equal(released.state.lastPointerUpAt, null);
});

test("a press on a scrolled list never engages", () => {
  // `canPull` is judged once at pointerdown; here the list is not at its top.
  const pressed = down(0, 100, false);
  assert.equal(pressed.pointerId, null);
  const dragged = move(pressed, 0, 140);
  assert.equal(dragged.state.pointerId, null);
  assert.equal(dragged.state.rawPx, 0);
  const released = up(dragged.state, 140);
  assert.equal(released.probe, false);
  assert.equal(released.state.lastPointerUpAt, null);
});

test("a jitter under the start threshold does not engage", () => {
  const pressed = down(0, 100);
  const jittered = move(pressed, 2, 106);
  assert.equal(jittered.state.engaged, false);
  assert.equal(jittered.state.rawPx, 0);
  assert.equal(jittered.capture, false);
  const released = up(jittered.state, 106);
  assert.equal(released.probe, false);
});

test("the start threshold engages only past 8 px of downward travel", () => {
  const atLimit = move(down(0, 100), 0, 108);
  assert.equal(atLimit.state.engaged, false);
  const past = move(down(0, 100), 0, 109);
  assert.equal(past.state.engaged, true);
  assert.equal(past.state.rawPx, 9);
  assert.equal(past.capture, true);
});

test("an upward scroll abandons the pull for the rest of the gesture", () => {
  const pressed = down(0, 100);
  const scrolled = move(pressed, 0, 90);
  assert.equal(scrolled.state.abandoned, true);
  assert.equal(scrolled.state.engaged, false);
  // Coming back down does not revive it: the list has already scrolled.
  const backDown = move(scrolled.state, 0, 160);
  assert.equal(backDown.state.engaged, false);
  const released = up(backDown.state, 160);
  assert.equal(released.probe, false);
});

test("the pull engages only at the top and on a cancelable move", () => {
  const pressed = down(0, 100);
  const scrolledList = move(pressed, 0, 130, { atTop: false });
  assert.equal(scrolledList.state.engaged, false);
  const claimed = move(scrolledList.state, 0, 140, { cancelable: false });
  assert.equal(claimed.state.engaged, false);
  const ok = move(claimed.state, 0, 150);
  assert.equal(ok.state.engaged, true);
});

test("a horizontal-dominant drag never engages", () => {
  const pressed = down(0, 100);
  const sideways = move(pressed, 30, 110);
  assert.equal(sideways.state.engaged, false);
  assert.equal(sideways.capture, false);
  const more = move(sideways.state, 70, 140);
  assert.equal(more.state.engaged, false);
  const released = up(more.state, 140);
  assert.equal(released.probe, false);
  assert.equal(released.state.lastPointerUpAt, null);
});

test("an engaged pull under the trigger does not probe", () => {
  const pressed = down(0, 100);
  const dragged = move(pressed, 0, 130);
  assert.equal(dragged.state.engaged, true);
  const released = up(dragged.state, 130);
  assert.equal(released.probe, false);
  assert.equal(released.state.pointerId, null);
  // Even a released pull suppresses only its own click window.
  assert.equal(released.state.lastPointerUpAt, 1000);
});

test("an engaged pull past the trigger probes exactly once", () => {
  const pressed = down(0, 100);
  const dragged = move(pressed, 0, 160);
  assert.equal(dragged.state.rawPx, 60);
  const released = up(dragged.state, 160);
  assert.equal(released.probe, true);
  // Capture is implicitly lost after the pointerup; that must not probe again.
  const lost = pullGestureEvent(released.state, {
    type: "lost",
    pointerId: 1,
    self: true,
  });
  assert.equal(lost.probe, false);
  assert.deepEqual(lost.state, released.state);
});

test("pulling back under the trigger before release does not probe", () => {
  const pressed = down(0, 100);
  const dragged = move(pressed, 0, 160);
  assert.equal(dragged.state.engaged, true);
  const pulledBack = move(dragged.state, 0, 130);
  assert.equal(pulledBack.state.rawPx, 30);
  const released = up(pulledBack.state, 130);
  assert.equal(released.probe, false);
});

test("a child losing its capture to the page root is not a cancel", () => {
  const pressed = down(0, 100);
  const dragged = move(pressed, 0, 120);
  assert.equal(dragged.state.engaged, true);
  // The child's implicit capture moves to the root: the child's own
  // lostpointercapture bubbles up, with the child as its target.
  const transfer = pullGestureEvent(dragged.state, {
    type: "lost",
    pointerId: 1,
    self: false,
  });
  assert.equal(transfer.probe, false);
  assert.deepEqual(transfer.state, dragged.state);
  const farther = move(transfer.state, 0, 160);
  assert.equal(farther.state.rawPx, 60);
  const released = up(farther.state, 160);
  assert.equal(released.probe, true);
});

test("capture lost mid-drag cancels instead of probing", () => {
  const pressed = down(0, 100);
  const dragged = move(pressed, 0, 160);
  const lost = pullGestureEvent(dragged.state, {
    type: "lost",
    pointerId: 1,
    self: true,
  });
  assert.equal(lost.probe, false);
  assert.equal(lost.state.pointerId, null);
  assert.equal(lost.state.engaged, false);
  assert.equal(lost.state.rawPx, 0);
});

test("a lost capture for another pointer never cancels this pull", () => {
  const pressed = down(0, 100, true, 1);
  const dragged = move(pressed, 0, 120);
  // Another finger's capture loss (self or not) has a different pointerId and
  // must leave the owning gesture untouched.
  for (const self of [true, false]) {
    const other = pullGestureEvent(dragged.state, {
      type: "lost",
      pointerId: 2,
      self,
    });
    assert.equal(other.probe, false);
    assert.deepEqual(other.state, dragged.state);
  }
  const farther = move(dragged.state, 0, 160);
  const released = up(farther.state, 160);
  assert.equal(released.probe, true);
});

test("a reset (banner hidden) never leaves a gesture that can probe", () => {
  const pressed = down(0, 100);
  const dragged = move(pressed, 0, 160);
  const reset = pullGestureEvent(dragged.state, { type: "reset" });
  assert.equal(reset.state, INITIAL_PULL_GESTURE);
  const released = up(reset.state, 160);
  assert.equal(released.probe, false);
});

test("only an engaged gesture suppresses the click it produces", () => {
  const engaged = up(move(down(0, 100), 0, 160).state, 160, 5000);
  assert.equal(engaged.probe, true);
  assert.equal(
    shouldUnlockOnClick(engaged.state.lastPointerUpAt, 5300),
    false,
  );
  assert.equal(
    shouldUnlockOnClick(engaged.state.lastPointerUpAt, 5600),
    true,
  );
  // A fresh press closes that window. Start from the finished engaged state
  // (lastPointerUpAt = 5000) so the assertion cannot pass on a null default.
  const repress = pullGestureEvent(engaged.state, {
    type: "down",
    pointerId: 1,
    x: 0,
    y: 100,
    canPull: true,
    now: 5300,
  }).state;
  assert.equal(repress.lastPointerUpAt, null);
  assert.equal(shouldUnlockOnClick(repress.lastPointerUpAt, 5300), true);
  const onList = pullGestureEvent(engaged.state, {
    type: "down",
    pointerId: 1,
    x: 0,
    y: 100,
    canPull: false,
    now: 5300,
  }).state;
  assert.equal(onList.lastPointerUpAt, null);
  // An ordinary tap leaves no suppression window at all.
  const tap = up(down(0, 100), 100);
  assert.equal(shouldUnlockOnClick(tap.state.lastPointerUpAt, 1000), true);
});

test("a second finger never restarts the pull", () => {
  const pressed = down(0, 100, true, 1);
  const second = pullGestureEvent(pressed, {
    type: "down",
    pointerId: 2,
    x: 0,
    y: 60,
    canPull: true,
    now: 0,
  });
  assert.equal(second.state.pointerId, 1);
  assert.equal(second.state.startY, 100);
  const otherMove = move(second.state, 0, 250, { pointerId: 2 });
  assert.equal(otherMove.state.rawPx, 0);
  assert.equal(otherMove.capture, false);
  const farther = move(otherMove.state, 0, 160, { pointerId: 1 });
  const released = up(farther.state, 160, 1000, 1);
  assert.equal(released.probe, true);
});
