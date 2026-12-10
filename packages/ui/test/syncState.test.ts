import assert from "node:assert/strict";
import test from "node:test";

import type { SyncChange, SyncPullResponse } from "@keel/contracts";

import {
  SyncCursor,
  nextCursor,
  parseCursor,
  requiresRefresh,
} from "../src/syncState.ts";

function pull(overrides: Partial<SyncPullResponse> = {}): SyncPullResponse {
  return { changes: [], nextCursor: "0", resync: false, ...overrides };
}

function change(address: string, serverSeq: number): SyncChange {
  return { address, serverSeq, id: `m-${address}-${serverSeq}` };
}

test("cursors are trimmed decimal strings; anything else is missing", () => {
  assert.equal(parseCursor("42"), "42");
  assert.equal(parseCursor(" 007 "), "007");
  assert.equal(parseCursor("4.2"), null);
  assert.equal(parseCursor("-1"), null);
  assert.equal(parseCursor(""), null);
  assert.equal(parseCursor(null), null);
  assert.equal(parseCursor(undefined), null);
});

test("the cursor store validates writes and clears to a resync state", () => {
  const store = new SyncCursor();
  assert.equal(store.read(), null);
  store.write("12");
  assert.equal(store.read(), "12");
  store.write("not-a-seq");
  assert.equal(store.read(), null);
  store.write("13");
  store.clear();
  assert.equal(store.read(), null);
});

test("a malformed nextCursor never regresses a valid cursor", () => {
  assert.equal(nextCursor("9", pull({ nextCursor: "" })), "9");
  assert.equal(nextCursor("9", pull({ nextCursor: "junk" })), "9");
  assert.equal(nextCursor("9", pull({ nextCursor: " 10 " })), "10");
  assert.equal(nextCursor(null, pull({ nextCursor: "10" })), "10");
});

test("only changes or a resync ask data views to refresh", () => {
  assert.equal(requiresRefresh(pull({ resync: true })), true);
  assert.equal(
    requiresRefresh(pull({ changes: [change("keel1a", 3)] })),
    true,
  );
  assert.equal(requiresRefresh(pull()), false);
});
