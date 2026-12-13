import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  SCROLL_DISMISS_THRESHOLD_PX,
  STICK_TO_BOTTOM_PX,
  arrivalDecision,
  distanceFromBottom,
  followHeightChange,
  isFollowingBottom,
  newMessagesAfterScroll,
  pinOnViewportResize,
  scrollGestureDismissesKeyboard,
} from "../src/chatScroll.ts";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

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

test("a viewport resize re-pins only while the reader is following", () => {
  assert.equal(pinOnViewportResize(true), true);
  assert.equal(pinOnViewportResize(false), false);
});

test("a user scroll with an editor focused dismisses the keyboard past 8px", () => {
  assert.equal(SCROLL_DISMISS_THRESHOLD_PX, 8);
  const touch = (deltaY: number, editableFocused = true) =>
    scrollGestureDismissesKeyboard({
      source: "touch",
      deltaY,
      editableFocused,
      coarsePointer: true,
    });
  assert.equal(touch(9), true);
  assert.equal(touch(-9), true);
  assert.equal(touch(8), false);
  assert.equal(touch(3), false);
  assert.equal(touch(80, false), false);
  assert.equal(
    scrollGestureDismissesKeyboard({
      source: "wheel",
      deltaY: 40,
      editableFocused: true,
      coarsePointer: true,
    }),
    true,
  );
});

test("wheel dismissal needs a coarse pointer; touch is unchanged", () => {
  const wheel = (coarsePointer: boolean) =>
    scrollGestureDismissesKeyboard({
      source: "wheel",
      deltaY: 40,
      editableFocused: true,
      coarsePointer,
    });
  assert.equal(wheel(false), false, "desktop wheel keeps the keyboard");
  assert.equal(wheel(true), true, "touchscreen wheel still dismisses");
  assert.equal(
    scrollGestureDismissesKeyboard({
      source: "touch",
      deltaY: 40,
      editableFocused: true,
      coarsePointer: false,
    }),
    true,
    "touch stays as-is",
  );
});

test("programmatic scrollTop never dismisses the keyboard", () => {
  assert.equal(
    scrollGestureDismissesKeyboard({
      source: "programmatic",
      deltaY: 400,
      editableFocused: true,
      coarsePointer: true,
    }),
    false,
  );
});

test("ChatScreen wires the scroll dismissal and the viewport pin", () => {
  assert.match(chatScreen, /onScroll=\{onMessagesScroll\}/);
  // Touch and wheel handlers reach the shared decision, and a cancelled touch
  // drops the recorded origin.
  assert.match(chatScreen, /onTouchStart=\{\(event\) => \{/);
  assert.match(chatScreen, /onTouchMove=\{\(event\) => \{/);
  assert.match(
    chatScreen,
    /dismissKeyboardForUserScroll\("touch", current - start\)/,
  );
  assert.match(chatScreen, /onTouchEnd=\{\(\) => \{/);
  assert.match(chatScreen, /onTouchCancel=\{\(\) => \{/);
  assert.match(
    chatScreen,
    /onWheel=\{\(event\) =>[\s\S]{0,60}dismissKeyboardForUserScroll\("wheel", event\.deltaY\)/,
  );
  // Wheel dismissal is gated by the cached coarse-pointer query.
  assert.match(chatScreen, /matchMedia\("\(pointer: coarse\)"\)\.matches/);
  assert.match(chatScreen, /coarsePointer: COARSE_POINTER/);
  // Dismissal stops following before blurring, so the IME resize cannot pull
  // the thread back to the bottom.
  assert.match(
    chatScreen,
    /stickToBottom\.current = false;\s*followSuppressedUntil\.current = performance\.now\(\) \+ FOLLOW_SUPPRESSION_MS;\s*const active = document\.activeElement;/,
  );
  // The viewport pin listens to both keyboard signals and is gated by the
  // shared following decision.
  assert.match(chatScreen, /window\.addEventListener\("resize", pin\)/);
  assert.match(chatScreen, /viewport\?\.addEventListener\("resize", pin\)/);
  assert.match(chatScreen, /pinOnViewportResize\(stickToBottom\.current\)/);
  // A scroll event inside the suppression window must not resume following.
  assert.match(
    chatScreen,
    /stickToBottom\.current =\s*following && performance\.now\(\) >= followSuppressedUntil\.current;/,
  );
});
