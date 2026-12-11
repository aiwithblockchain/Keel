import assert from "node:assert/strict";
import test from "node:test";

import {
  STICK_TO_BOTTOM_PX,
  arrivalDecision,
  distanceFromBottom,
  followHeightChange,
  isFollowingBottom,
  newMessagesAfterScroll,
} from "../src/chatScroll.ts";

/** Metrics whose distance from the bottom is `distance` px. */
function viewport(distance: number) {
  return {
    scrollHeight: 1000,
    clientHeight: 500,
    scrollTop: 500 - distance,
  };
}

test("distanceFromBottom is the unread height below the viewport", () => {
  assert.equal(distanceFromBottom(viewport(0)), 0);
  assert.equal(distanceFromBottom(viewport(320)), 320);
  // Rubber-band overscroll can put the bottom above the viewport edge.
  assert.equal(distanceFromBottom(viewport(-12)), -12);
});

test("following means ≤120 px from the bottom", () => {
  assert.equal(STICK_TO_BOTTOM_PX, 120);
  assert.equal(isFollowingBottom(viewport(0)), true);
  assert.equal(isFollowingBottom(viewport(120)), true);
  assert.equal(isFollowingBottom(viewport(121)), false);
  assert.equal(isFollowingBottom(viewport(900)), false);
});

test("a new row while following scrolls to the bottom", () => {
  const decision = arrivalDecision({
    previousNewestId: "m1",
    nextNewestId: "m2",
    following: isFollowingBottom(viewport(40)),
  });
  assert.equal(decision, "follow");
});

test("a new row while reading history raises the pill instead of scrolling", () => {
  assert.equal(isFollowingBottom(viewport(300)), false);
  assert.equal(
    arrivalDecision({
      previousNewestId: "m1",
      nextNewestId: "m2",
      following: false,
    }),
    "prompt",
  );
});

test("first load and older-page prepends never prompt", () => {
  assert.equal(
    arrivalDecision({
      previousNewestId: "",
      nextNewestId: "m1",
      following: false,
    }),
    "none",
  );
  // Loading earlier pages keeps the newest id, so history can't trigger it.
  assert.equal(
    arrivalDecision({
      previousNewestId: "m9",
      nextNewestId: "m9",
      following: false,
    }),
    "none",
  );
  // An emptied list is not an arrival either.
  assert.equal(
    arrivalDecision({
      previousNewestId: "m9",
      nextNewestId: "",
      following: false,
    }),
    "none",
  );
});

test("tapping the pill and returning to the bottom clears it", () => {
  // The pill is up while the reader is away…
  assert.equal(newMessagesAfterScroll(false, true), true);
  // …and the jump leaves the viewport following, which dismisses it.
  const afterJump = isFollowingBottom(viewport(0));
  assert.equal(afterJump, true);
  assert.equal(newMessagesAfterScroll(afterJump, true), false);
});

test("an own send follows from any position", () => {
  // `send()` marks the thread as following before its refresh rows land, even
  // when the reader had scrolled up.
  const wasAway = isFollowingBottom(viewport(400));
  assert.equal(wasAway, false);
  assert.equal(
    arrivalDecision({
      previousNewestId: "m1",
      nextNewestId: "m2",
      following: true,
    }),
    "follow",
  );
});

test("media height growth follows only while at the bottom", () => {
  assert.equal(
    followHeightChange({ following: true, restoringOlderPage: false }),
    true,
  );
  assert.equal(
    followHeightChange({ following: false, restoringOlderPage: false }),
    false,
  );
  // Restoring an older page must win over a stale "following" flag.
  assert.equal(
    followHeightChange({ following: true, restoringOlderPage: true }),
    false,
  );
});
