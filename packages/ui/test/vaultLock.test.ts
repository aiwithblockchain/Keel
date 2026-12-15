import assert from "node:assert/strict";
import test from "node:test";

import type { VaultLockReason } from "@keel/contracts";
import { lockVault } from "../src/vaultLock.ts";

function coreWith(outcomes: Array<"ok" | Error>) {
  const calls: VaultLockReason[] = [];
  let index = 0;
  return {
    calls,
    core: {
      async vaultLock(reason: VaultLockReason): Promise<unknown> {
        calls.push(reason);
        const outcome = outcomes[Math.min(index, outcomes.length - 1)];
        index += 1;
        if (outcome === "ok") {
          return { locked: true };
        }
        throw outcome;
      },
    },
  };
}

test("a failed lock is retried once and the retry succeeds", async () => {
  const { calls, core } = coreWith([new Error("first"), "ok"]);
  await lockVault(core);
  assert.deepEqual(calls, ["manual", "manual"]);
});

test("a lock that succeeds first time is not retried", async () => {
  const { calls, core } = coreWith(["ok"]);
  await lockVault(core);
  assert.deepEqual(calls, ["manual"]);
});

test("two failures in a row are surfaced to the caller", async () => {
  const second = new Error("second");
  const { calls, core } = coreWith([new Error("first"), second]);
  await assert.rejects(lockVault(core), (error: unknown) => error === second);
  assert.deepEqual(calls, ["manual", "manual"]);
});
