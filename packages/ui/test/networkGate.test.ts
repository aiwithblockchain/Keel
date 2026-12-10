import assert from "node:assert/strict";
import test from "node:test";

import {
  createHomeNetworkGate,
  isNetworkGateHomeVisible,
  isNetworkGateUnlocked,
} from "../src/networkGate.ts";

test("every Home visit triggers one enable", async () => {
  let calls = 0;
  const gate = createHomeNetworkGate(async () => {
    calls += 1;
  });
  await gate.enterHome();
  await gate.enterHome();
  await gate.enterHome();
  assert.equal(calls, 3);
});

test("duplicate entries for the same visit share one in-flight enable", async () => {
  let calls = 0;
  let release: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate = createHomeNetworkGate(async () => {
    calls += 1;
    await pending;
  });
  const first = gate.enterHome();
  const second = gate.enterHome();
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test("the lock screen and onboarding never open the gate", () => {
  const base = {
    bootReady: true,
    vaultState: "unlocked" as const,
    locked: false,
    screen: "home" as const,
  };
  assert.equal(isNetworkGateHomeVisible(base), true);
  assert.equal(isNetworkGateHomeVisible({ ...base, locked: true }), false);
  assert.equal(
    isNetworkGateHomeVisible({ ...base, vaultState: "locked" }),
    false,
  );
  assert.equal(
    isNetworkGateHomeVisible({ ...base, vaultState: "uninitialized" }),
    false,
  );
  assert.equal(isNetworkGateHomeVisible({ ...base, bootReady: false }), false);
  assert.equal(isNetworkGateHomeVisible({ ...base, screen: "settings" }), false);
});

test("the unlock trigger ignores the current page", () => {
  const base = {
    bootReady: true,
    vaultState: "unlocked" as const,
    locked: false,
  };
  assert.equal(isNetworkGateUnlocked(base), true);
  assert.equal(isNetworkGateUnlocked({ ...base, locked: true }), false);
  assert.equal(
    isNetworkGateUnlocked({ ...base, vaultState: "locked" }),
    false,
  );
  assert.equal(isNetworkGateUnlocked({ ...base, bootReady: false }), false);
});

test("without a wire the gate is a resolved no-op", async () => {
  const gate = createHomeNetworkGate(undefined);
  await gate.enterHome();
  await gate.enterHome();
});

test("a closed gate response is a normal result, not a failure", async () => {
  const failures: unknown[] = [];
  const gate = createHomeNetworkGate(
    async () => ({ enabled: false }),
    (failure) => failures.push(failure),
  );
  await gate.enterHome();
  assert.deepEqual(failures, []);
});

test("a rejected enable (a real error) is reported and the next visit retries", async () => {
  let calls = 0;
  const failures: unknown[] = [];
  const gate = createHomeNetworkGate(
    async () => {
      calls += 1;
      throw new Error("vault read failed");
    },
    (failure) => failures.push(failure),
  );
  await gate.enterHome();
  await gate.enterHome();
  assert.equal(calls, 2);
  assert.equal(failures.length, 2);
  assert.ok(failures[0] instanceof Error);
});
