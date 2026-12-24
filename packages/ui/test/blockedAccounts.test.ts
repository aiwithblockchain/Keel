import assert from "node:assert/strict";
import test from "node:test";

import {
  isBlockedRefreshCurrent,
  mergeBlockedRows,
  resolveBlockedListFailure,
} from "../src/blockedAccounts.ts";

const row = (address: string, blockedAt = 1) => ({ address, blockedAt });

test("network failure with local rows keeps them and offers an inline retry", () => {
  const localRows = [row("kl1a"), row("kl1protected")];
  const resolution = resolveBlockedListFailure({
    localRows,
    renderedRows: [],
    code: "NETWORK",
  });
  assert.deepEqual(resolution, {
    phase: "ready",
    rows: localRows,
    errorCode: "NETWORK",
    inlineError: true,
  });
});

test("network failure without local data fails closed to the error page", () => {
  for (const localRows of [[], null, undefined]) {
    const resolution = resolveBlockedListFailure({
      localRows,
      renderedRows: [],
      code: "NETWORK",
    });
    assert.deepEqual(resolution, {
      phase: "error",
      rows: [],
      errorCode: "NETWORK",
      inlineError: false,
    });
  }
  const fallbackCode = resolveBlockedListFailure({
    localRows: [],
    renderedRows: [],
    code: "",
  });
  assert.equal(fallbackCode.phase, "error");
  assert.equal(fallbackCode.errorCode, "INTERNAL");
});

test("previously rendered rows survive a failed calibration even if localOnly failed", () => {
  const renderedRows = [row("kl1protected")];
  const resolution = resolveBlockedListFailure({
    localRows: null,
    renderedRows,
    code: "INTERNAL",
  });
  assert.deepEqual(resolution, {
    phase: "ready",
    rows: renderedRows,
    errorCode: "INTERNAL",
    inlineError: true,
  });
  // Returned rows are copies; callers cannot mutate the rendered snapshot.
  resolution.rows[0].blockedAt = 99;
  assert.equal(renderedRows[0].blockedAt, 1);
});

test("merging local, remote and demo rows dedupes addresses case-insensitively", () => {
  const merged = mergeBlockedRows(
    [row("KL1A", 1), row("kl1b", 2)],
    [row("kl1a", 3), row("demo:erin", 4)],
  );
  assert.deepEqual(merged, [
    { address: "KL1A", blockedAt: 1 },
    { address: "kl1b", blockedAt: 2 },
    { address: "demo:erin", blockedAt: 4 },
  ]);
});

test("a stale or unmounted blocked refresh cannot repopulate rows", () => {
  assert.equal(isBlockedRefreshCurrent(1, 1, true), true);
  // A newer refresh or a local unblock bumped the sequence.
  assert.equal(isBlockedRefreshCurrent(1, 2, true), false);
  // Unmounted pages never write late responses.
  assert.equal(isBlockedRefreshCurrent(1, 1, false), false);
});
