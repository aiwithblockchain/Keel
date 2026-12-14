import assert from "node:assert/strict";
import test from "node:test";

import {
  LOCATE_MAX_MESSAGES,
  LOCATE_MAX_PAGES,
  historyAfterRefresh,
  locateOutcome,
  messageDomId,
} from "../src/messageLocate.ts";

const row = (id: string) => ({ id });
const progress = (overrides: Partial<{
  pages: number;
  messages: number;
  historyComplete: boolean;
}> = {}) => ({
  pages: 0,
  messages: 20,
  historyComplete: false,
  ...overrides,
});

test("a loaded target is found immediately", () => {
  assert.equal(locateOutcome([row("a"), row("b")], "b", progress()), "found");
});

test("an absent target asks for older pages while history remains", () => {
  assert.equal(
    locateOutcome([row("a"), row("b")], "target", progress()),
    "need-more",
  );
  assert.equal(
    locateOutcome([row("a")], "target", progress({ historyComplete: true })),
    "exhausted",
  );
});

test("the page and row caps stop an unfindable target", () => {
  assert.equal(
    locateOutcome([row("a")], "target", progress({ pages: LOCATE_MAX_PAGES })),
    "exhausted",
  );
  assert.equal(
    locateOutcome(
      [row("a")],
      "target",
      progress({ pages: LOCATE_MAX_PAGES - 1 }),
    ),
    "need-more",
  );
  assert.equal(
    locateOutcome(
      [row("a")],
      "target",
      progress({ messages: LOCATE_MAX_MESSAGES }),
    ),
    "exhausted",
  );
  assert.equal(LOCATE_MAX_PAGES, 10);
  assert.equal(LOCATE_MAX_MESSAGES, 500);
});

test("a target found at the cap still wins", () => {
  assert.equal(
    locateOutcome(
      [row("target")],
      "target",
      progress({ pages: LOCATE_MAX_PAGES, messages: LOCATE_MAX_MESSAGES }),
    ),
    "found",
  );
});

test("message rows get a stable DOM id", () => {
  assert.equal(messageDomId("m-1"), "msg-m-1");
});

test("a finished history never comes back after a refresh", () => {
  // Once the reader reached the oldest row, a latest-page refresh (sync tick,
  // receipt, foreground) must not resurrect "load earlier".
  assert.deepEqual(
    historyAfterRefresh({
      initial: false,
      historyComplete: true,
      hasMore: true,
    }),
    { historyComplete: true, applyHasMore: null },
  );
});

test("the first page settles whether older history exists", () => {
  assert.deepEqual(
    historyAfterRefresh({
      initial: true,
      historyComplete: false,
      hasMore: true,
    }),
    { historyComplete: false, applyHasMore: true },
  );
  // A short conversation finishes on its first page; hasMore keeps its
  // initial false instead of being set twice.
  assert.deepEqual(
    historyAfterRefresh({
      initial: true,
      historyComplete: false,
      hasMore: false,
    }),
    { historyComplete: true, applyHasMore: null },
  );
});

test("a refresh while history is unfinished follows the page", () => {
  assert.deepEqual(
    historyAfterRefresh({
      initial: false,
      historyComplete: false,
      hasMore: true,
    }),
    { historyComplete: false, applyHasMore: true },
  );
});
