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

test("a failing enable retries on the schedule, then reports once", async () => {
  let calls = 0;
  const failures: unknown[] = [];
  const statuses: string[] = [];
  const waits: number[] = [];
  const gate = createHomeNetworkGate(
    async () => {
      calls += 1;
      throw new Error("vault read failed");
    },
    (failure) => failures.push(failure),
    (status) => statuses.push(status),
    {
      retryDelaysMs: [2_000, 5_000, 10_000],
      wait: async (ms) => {
        waits.push(ms);
      },
    },
  );
  await gate.enterHome();
  assert.equal(calls, 4);
  assert.deepEqual(waits, [2_000, 5_000, 10_000]);
  assert.equal(failures.length, 1);
  assert.ok(failures[0] instanceof Error);
  assert.deepEqual(statuses, ["pending", "failed"]);
});

test("a retry that succeeds stops the schedule and reports ready", async () => {
  let calls = 0;
  const failures: unknown[] = [];
  const statuses: string[] = [];
  const waits: number[] = [];
  const gate = createHomeNetworkGate(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("first attempt fails");
      }
      return { enabled: true };
    },
    (failure) => failures.push(failure),
    (status) => statuses.push(status),
    {
      retryDelaysMs: [2_000, 5_000, 10_000],
      wait: async (ms) => {
        waits.push(ms);
      },
    },
  );
  await gate.enterHome();
  assert.equal(calls, 2);
  assert.deepEqual(waits, [2_000]);
  assert.deepEqual(failures, []);
  assert.deepEqual(statuses, ["pending", "failed", "ready"]);
});

test("the manual entry appears on the first failure while the backoff continues", async () => {
  let releaseWait: () => void = () => undefined;
  const statuses: string[] = [];
  const gate = createHomeNetworkGate(
    async () => {
      throw new Error("offline");
    },
    () => undefined,
    (status) => statuses.push(status),
    {
      retryDelaysMs: [10_000],
      wait: () =>
        new Promise<void>((resolve) => {
          releaseWait = resolve;
        }),
    },
  );
  const cycle = gate.enterHome();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(statuses, ["pending", "failed"]);
  releaseWait();
  await cycle;
  assert.deepEqual(statuses, ["pending", "failed"]);
});

test("a manual click during the backoff joins the running cycle", async () => {
  let calls = 0;
  let releaseWait: () => void = () => undefined;
  const statuses: string[] = [];
  const gate = createHomeNetworkGate(
    async () => {
      calls += 1;
      throw new Error("offline");
    },
    () => undefined,
    (status) => statuses.push(status),
    {
      retryDelaysMs: [10_000],
      wait: () =>
        new Promise<void>((resolve) => {
          releaseWait = resolve;
        }),
    },
  );
  const cycle = gate.enterHome();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const manual = gate.retry();
  assert.equal(calls, 1);
  releaseWait();
  await Promise.all([cycle, manual]);
  assert.deepEqual(statuses, ["pending", "failed"]);
});

test("a background retry that succeeds clears the entry", async () => {
  let calls = 0;
  const statuses: string[] = [];
  const gate = createHomeNetworkGate(
    async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error("offline");
      }
    },
    () => undefined,
    (status) => statuses.push(status),
    { retryDelaysMs: [0, 0], wait: async () => undefined },
  );
  await gate.enterHome();
  assert.deepEqual(statuses, ["pending", "failed", "ready"]);
});


test("after the schedule is exhausted a manual retry starts a new cycle", async () => {
  let calls = 0;
  const failures: unknown[] = [];
  const statuses: string[] = [];
  const gate = createHomeNetworkGate(
    async () => {
      calls += 1;
      throw new Error("still offline");
    },
    (failure) => failures.push(failure),
    (status) => statuses.push(status),
    { retryDelaysMs: [0, 0, 0], wait: async () => undefined },
  );
  await gate.enterHome();
  assert.equal(calls, 4);
  await gate.retry();
  assert.equal(calls, 8);
  assert.equal(failures.length, 2);
  assert.deepEqual(statuses, ["pending", "failed", "pending", "failed"]);
});

test("manual retry joins a cycle that is still backing off", async () => {
  let calls = 0;
  let releaseWait: () => void = () => undefined;
  const gate = createHomeNetworkGate(
    async () => {
      calls += 1;
      throw new Error("offline");
    },
    () => undefined,
    () => undefined,
    {
      retryDelaysMs: [2_000],
      wait: () =>
        new Promise<void>((resolve) => {
          releaseWait = resolve;
        }),
    },
  );
  const cycle = gate.enterHome();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 1);
  const manual = gate.retry();
  releaseWait();
  await Promise.all([cycle, manual]);
  assert.equal(calls, 2);
});
