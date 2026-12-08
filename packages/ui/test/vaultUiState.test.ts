import assert from "node:assert/strict";
import test from "node:test";

import {
  initialVaultUiState,
  reduce,
  type VaultUiAction,
  type VaultUiState,
} from "../src/vaultUiState.ts";

function run(...actions: VaultUiAction[]): VaultUiState {
  return actions.reduce(reduce, initialVaultUiState);
}

test("coreInit: locked, unlocked and uninitialized branches", () => {
  assert.deepEqual(run({ type: "status", state: "locked" }), {
    vault: "locked",
    lock: { kind: "hard", reason: "background" },
    softLocked: false,
    pendingReason: null,
  });
  assert.deepEqual(run({ type: "status", state: "unlocked" }), {
    vault: "unlocked",
    lock: null,
    softLocked: false,
    pendingReason: null,
  });
  assert.deepEqual(run({ type: "status", state: "uninitialized" }), {
    vault: "uninitialized",
    lock: null,
    softLocked: false,
    pendingReason: null,
  });
});

test("app-locked keeps every reason on the hard lock", () => {
  for (const reason of [
    "manual",
    "timeout",
    "background",
    "screenLock",
  ] as const) {
    const state = run({ type: "app-locked", reason });
    assert.deepEqual(state.lock, { kind: "hard", reason });
    assert.equal(state.vault, "locked");
  }
});

test("app-locked reason survives the following status reconciliation", () => {
  const state = run(
    { type: "status", state: "unlocked" },
    { type: "app-locked", reason: "timeout" },
    { type: "status", state: "locked" },
  );
  assert.deepEqual(state.lock, { kind: "hard", reason: "timeout" });
  assert.equal(state.pendingReason, null);
});

test("status locked falls back to background only when no reason is known", () => {
  assert.deepEqual(run({ type: "status", state: "locked" }).lock, {
    kind: "hard",
    reason: "background",
  });
});

test("a lost app-locked event is still locked by a status read", () => {
  const state = run(
    { type: "status", state: "unlocked" },
    { type: "status", state: "locked" },
  );
  assert.equal(state.vault, "locked");
  assert.deepEqual(state.lock, { kind: "hard", reason: "background" });
});

test("soft lock sticks through status reads until an explicit unlock", () => {
  const soft = run({ type: "soft-locked" });
  assert.equal(soft.softLocked, true);

  const afterStatus = run(
    { type: "status", state: "unlocked" },
    { type: "soft-locked" },
    { type: "status", state: "unlocked" },
  );
  assert.equal(afterStatus.vault, "unlocked");
  assert.equal(afterStatus.softLocked, true);
  assert.deepEqual(afterStatus.lock, { kind: "soft" });

  const afterUnlock = run(
    { type: "status", state: "unlocked" },
    { type: "soft-locked" },
    { type: "explicit-unlock" },
  );
  assert.deepEqual(afterUnlock, {
    vault: "unlocked",
    lock: null,
    softLocked: false,
    pendingReason: null,
  });
});

test("soft-locked arriving before coreInit unlocked is not cleared", () => {
  const state = run(
    { type: "soft-locked" },
    { type: "status", state: "unlocked" },
  );
  assert.equal(state.vault, "unlocked");
  assert.equal(state.softLocked, true);
  assert.deepEqual(state.lock, { kind: "soft" });
});

test("a hard lock is not downgraded by a later soft-locked event", () => {
  const state = run(
    { type: "app-locked", reason: "timeout" },
    { type: "soft-locked" },
  );
  assert.deepEqual(state.lock, { kind: "hard", reason: "timeout" });
  assert.equal(state.softLocked, true);
});

test("harden keeps the current reason and does not clear the soft lock", () => {
  const state = run(
    { type: "status", state: "unlocked" },
    { type: "soft-locked" },
    { type: "harden", fallback: "background" },
  );
  assert.deepEqual(state.lock, { kind: "hard", reason: "background" });
  assert.equal(state.softLocked, true);

  const fromEvent = run(
    { type: "app-locked", reason: "screenLock" },
    { type: "harden", fallback: "manual" },
  );
  assert.deepEqual(fromEvent.lock, { kind: "hard", reason: "screenLock" });
});

test("status unlocked does not downgrade a hardened password screen", () => {
  const state = run(
    { type: "status", state: "unlocked" },
    { type: "soft-locked" },
    { type: "harden", fallback: "background" },
    { type: "status", state: "unlocked" },
  );
  assert.deepEqual(state.lock, { kind: "hard", reason: "background" });
  assert.equal(state.softLocked, true);
});

test("status unlocked keeps a failed lock screen", () => {
  const state = run(
    { type: "lock-self", reason: "manual", failed: true },
    { type: "status", state: "unlocked" },
  );
  assert.deepEqual(state.lock, { kind: "failed", reason: "manual" });
});

test("explicit unlock clears a hard lock; a later unlocked status stays null", () => {
  const state = run(
    { type: "app-locked", reason: "timeout" },
    { type: "explicit-unlock" },
    { type: "status", state: "unlocked" },
  );
  assert.deepEqual(state, {
    vault: "unlocked",
    lock: null,
    softLocked: false,
    pendingReason: null,
  });
});

test("uninitialized clears the lock, soft flag and pending reason", () => {
  const state = run(
    { type: "app-locked", reason: "timeout" },
    { type: "soft-locked" },
    { type: "status", state: "uninitialized" },
  );
  assert.deepEqual(state, {
    vault: "uninitialized",
    lock: null,
    softLocked: false,
    pendingReason: null,
  });
});

test("repeated actions are idempotent", () => {
  const base = run(
    { type: "status", state: "unlocked" },
    { type: "soft-locked" },
  );
  const actions: VaultUiAction[] = [
    { type: "status", state: "locked" },
    { type: "status", state: "unlocked" },
    { type: "status", state: "uninitialized" },
    { type: "app-locked", reason: "manual" },
    { type: "soft-locked" },
    { type: "explicit-unlock" },
    { type: "harden", fallback: "manual" },
    { type: "lock-self", reason: "manual", failed: false },
    { type: "lock-self", reason: "manual", failed: true },
  ];
  for (const action of actions) {
    const once = reduce(base, action);
    assert.deepEqual(reduce(once, action), once);
  }
});
