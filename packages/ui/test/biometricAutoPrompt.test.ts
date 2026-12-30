import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  clearSoftLockAttempt,
  createAttemptStore,
  createBiometricLockoutStore,
  readBiometricLockoutUntil,
  readSoftLockAttempt,
  softLockAttemptStore,
  writeBiometricLockoutUntil,
  type AttemptStore,
  type BiometricStorageLike,
} from "../src/biometricAttempts.ts";
import {
  AutoBiometricController,
  type AutoBiometricOutcome,
} from "../src/biometricAutoPrompt.ts";

interface Harness {
  controller: AutoBiometricController;
  prompts: number[];
  entries: Array<{ check: () => void; cancelled: boolean; ran: boolean }>;
  pendingCount(): number;
  setForeground(value: boolean): void;
  setForegroundSilently(value: boolean): void;
  runLatest(): void;
  snapshot(): ReturnType<AutoBiometricController["snapshot"]>;
}

function harness(
  initialForeground = false,
  store?: AttemptStore,
): Harness {
  let foreground = initialForeground;
  const prompts: number[] = [];
  const entries: Array<{ check: () => void; cancelled: boolean; ran: boolean }> =
    [];
  let controller!: AutoBiometricController;
  controller = new AutoBiometricController({
    isForeground: () => foreground,
    scheduleCheck: (check) => {
      const entry = { check, cancelled: false, ran: false };
      entries.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    onPrompt: (attemptId) => prompts.push(attemptId),
    onChange: () => undefined,
    store,
  });
  return {
    controller,
    prompts,
    entries,
    pendingCount: () =>
      entries.filter((entry) => !entry.cancelled && !entry.ran).length,
    setForeground(value) {
      foreground = value;
      controller.refreshForeground();
    },
    setForegroundSilently(value) {
      foreground = value;
    },
    runLatest() {
      const entry = entries.at(-1);
      assert.ok(entry, "expected a scheduled stable check");
      if (!entry.cancelled && !entry.ran) {
        entry.ran = true;
        entry.check();
      }
    },
    snapshot: () => controller.snapshot(),
  };
}

function fakeStorage(): {
  storage: BiometricStorageLike;
  values: Map<string, string>;
} {
  const values = new Map<string, string>();
  return {
    values,
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    },
  };
}

test("prompts only after a stable foreground check and not during waiting/background", () => {
  const h = harness(false);
  h.controller.attach();
  h.controller.configure(true, "soft");
  assert.deepEqual(h.prompts, []);
  assert.equal(h.entries.length, 0);
  assert.equal(h.snapshot().phase, "waiting");

  h.setForeground(true);
  assert.equal(h.entries.length, 1);
  assert.equal(h.snapshot().phase, "checking");
  assert.deepEqual(h.prompts, [], "must wait for the stable-active recheck");

  h.runLatest();
  assert.deepEqual(h.prompts, [1]);
  assert.equal(h.snapshot().phase, "prompting");
  assert.equal(h.snapshot().prompting, true);
});

test("background or hidden during the stable check abandons it without consuming", () => {
  const h = harness(true);
  h.controller.attach();
  h.controller.configure(true, "soft");
  assert.equal(h.entries.length, 1);

  h.setForeground(false);
  assert.equal(h.entries[0].cancelled, true);
  assert.equal(h.snapshot().phase, "waiting");
  assert.deepEqual(h.prompts, []);

  h.setForeground(true);
  assert.equal(h.entries.length, 2);
  // Hidden between schedule and callback without a refresh event: the
  // callback's re-check must still refuse to prompt.
  h.setForegroundSilently(false);
  h.runLatest();
  assert.deepEqual(h.prompts, []);
  assert.equal(h.snapshot().phase, "waiting");
  assert.equal(h.snapshot().consumed, false);
});

test("re-renders, StrictMode effect replay and enabled toggles do not double prompt", () => {
  const h = harness(true);
  h.controller.attach();
  h.controller.configure(true, "soft");
  h.controller.configure(true, "soft");
  assert.equal(h.entries.length, 1);

  // StrictMode: cleanup detach then setup attach/config again.
  h.controller.detach();
  assert.equal(h.entries[0].cancelled, true);
  h.controller.attach();
  h.controller.configure(true, "soft");
  assert.equal(h.pendingCount(), 1);
  h.runLatest();
  assert.deepEqual(h.prompts, [1]);

  // Extra renders/dependency churn after the prompt started do nothing.
  h.controller.configure(true, "soft");
  h.controller.configure(false, "soft");
  h.controller.configure(true, "soft");
  assert.deepEqual(h.prompts, [1]);
  assert.equal(h.entries.length, 2);
});

test("enabled toggles during a prompt keep the attempt current; a new key makes it stale", () => {
  const h = harness(true);
  h.controller.attach();
  h.controller.configure(true, "soft");
  h.runLatest();
  assert.deepEqual(h.prompts, [1]);
  assert.equal(h.snapshot().phase, "prompting");
  assert.equal(h.snapshot().attemptId, 1);

  // A transient status refresh disabling then re-enabling the hook must not
  // clear the in-flight prompt or schedule another automatic attempt.
  h.controller.configure(false, "soft");
  assert.equal(h.snapshot().phase, "prompting");
  assert.equal(h.snapshot().attemptId, 1);
  h.controller.configure(true, "soft");
  assert.deepEqual(h.prompts, [1]);
  assert.equal(h.entries.length, 1);
  assert.equal(h.pendingCount(), 0);
  assert.equal(h.controller.settle(99, "failed"), "stale");
  assert.equal(h.snapshot().phase, "prompting");
  assert.equal(h.controller.settle(1, "failed"), "consumed");
  assert.equal(h.snapshot().phase, "consumed");
  assert.equal(h.snapshot().consumed, true);

  // A genuinely new key (openVerify) retires the old attempt: its late result
  // is stale and cannot consume or mutate the new attempt.
  const n = harness(true);
  n.controller.attach();
  n.controller.configure(true, "event:1");
  n.runLatest();
  assert.deepEqual(n.prompts, [1]);
  n.controller.configure(true, "event:2");
  assert.equal(n.controller.settle(1, "unlocked"), "stale");
  assert.equal(n.snapshot().consumed, false);
  assert.equal(n.snapshot().phase, "checking");
  n.runLatest();
  assert.deepEqual(n.prompts, [1, 2]);
  assert.equal(n.controller.settle(2, "failed"), "consumed");
  assert.equal(n.snapshot().consumed, true);
});

test("a consumed attempt never prompts again for the same key, across remounts", () => {
  const h = harness(true);
  h.controller.attach();
  h.controller.configure(true, "event:1");
  h.runLatest();
  assert.deepEqual(h.prompts, [1]);
  assert.equal(h.controller.settle(1, "failed"), "consumed");
  assert.equal(h.snapshot().consumed, true);

  h.controller.configure(true, "event:1");
  h.controller.configure(false, "event:1");
  h.controller.configure(true, "event:1");
  h.controller.detach();
  h.controller.attach();
  h.controller.configure(true, "event:1");
  assert.deepEqual(h.prompts, [1]);

  // A new key (e.g. openVerify) resets the attempt.
  h.controller.configure(true, "event:2");
  assert.equal(h.pendingCount(), 1);
  h.runLatest();
  assert.deepEqual(h.prompts, [1, 2]);
});

test("every non-retryable result consumes exactly once; only unlocked is success", () => {
  for (const outcome of [
    "unlocked",
    "failed",
    "lockout",
    "invalidated",
    "uninitialized",
  ] as AutoBiometricOutcome[]) {
    const h = harness(true);
    h.controller.attach();
    h.controller.configure(true, "k");
    h.runLatest();
    assert.equal(h.controller.settle(1, outcome), "consumed", outcome);
    assert.equal(h.controller.settle(1, "cancelled"), "stale", outcome);
    assert.equal(h.snapshot().consumed, true, outcome);
    h.controller.configure(true, "k");
    assert.deepEqual(h.prompts, [1], outcome);
  }
});

test("leaving the foreground during a prompt makes cancellation retryable", () => {
  const { storage, values } = fakeStorage();
  const store = createAttemptStore("test.retryable", storage);
  const h = harness(true, store);
  h.controller.attach();
  h.controller.configure(true, "soft");
  h.runLatest();
  assert.deepEqual(h.prompts, [1]);
  assert.equal(store.read(), "attempting");

  h.setForeground(false);
  assert.equal(h.controller.settle(1, "cancelled"), "retryable");
  assert.equal(h.snapshot().consumed, false);
  assert.equal(h.snapshot().phase, "waiting");
  assert.equal(store.read(), null);
  assert.equal(values.has("test.retryable"), false);
  assert.deepEqual(h.prompts, [1], "must not prompt while still background");

  h.setForeground(true);
  h.runLatest();
  assert.deepEqual(h.prompts, [1, 2]);

  // Foreground cancellation is a real user choice and consumes the attempt.
  assert.equal(h.controller.settle(2, "cancelled"), "consumed");
  assert.equal(store.read(), "consumed");
  assert.equal(h.snapshot().consumed, true);
  h.setForeground(false);
  h.setForeground(true);
  assert.equal(h.pendingCount(), 0);
  assert.deepEqual(h.prompts, [1, 2]);
});

test("cancellation while the app is not foreground at settle time is retryable", () => {
  const h = harness(true);
  h.controller.attach();
  h.controller.configure(true, "k");
  h.runLatest();
  h.setForegroundSilently(false);
  assert.equal(h.controller.settle(1, "cancelled"), "retryable");
  assert.equal(h.snapshot().consumed, false);
  assert.equal(h.pendingCount(), 0);
});

test("persisted attempt survives a remount/WebView reload and starts on fallback", () => {
  const { storage } = fakeStorage();
  const key = "test.persisted";

  const first = harness(true, createAttemptStore(key, storage));
  first.controller.attach();
  first.controller.configure(true, "soft");
  first.runLatest();
  assert.deepEqual(first.prompts, [1]);
  assert.equal(createAttemptStore(key, storage).read(), "attempting");
  // Reload while the prompt is still unresolved: the marker keeps the next
  // mount from firing a second prompt.
  first.controller.detach();

  const reloaded = harness(true, createAttemptStore(key, storage));
  reloaded.controller.attach();
  reloaded.controller.configure(true, "soft");
  assert.equal(reloaded.snapshot().consumed, true);
  assert.equal(reloaded.snapshot().restored, true);
  assert.equal(reloaded.entries.length, 0);
  assert.deepEqual(reloaded.prompts, []);

  // Once consumed, a new mount also stays on the password fallback.
  const second = harness(true, createAttemptStore("test.persisted2", storage));
  second.controller.attach();
  second.controller.configure(true, "soft");
  second.runLatest();
  second.controller.settle(1, "invalidated");
  second.controller.detach();
  const next = harness(true, createAttemptStore("test.persisted2", storage));
  next.controller.attach();
  next.controller.configure(true, "soft");
  assert.equal(next.snapshot().consumed, true);
  assert.deepEqual(next.prompts, []);
  assert.equal(next.entries.length, 0);
});

test("consume while disabled blocks a later enable after late status or cooldown", () => {
  const h = harness(true);
  h.controller.attach();
  h.controller.configure(false, "event:1");
  assert.equal(h.entries.length, 0);
  h.controller.consume();
  assert.equal(h.snapshot().consumed, true);
  h.controller.configure(true, "event:1");
  assert.deepEqual(h.prompts, []);
  assert.equal(h.entries.length, 0);
  h.controller.configure(false, "event:1");
  h.controller.configure(true, "event:1");
  assert.deepEqual(h.prompts, []);
  assert.equal(h.entries.length, 0);
});

test("manual consume invalidates an in-flight prompt and blocks future auto prompts", () => {
  const { storage } = fakeStorage();
  const store = createAttemptStore("test.consume", storage);
  const h = harness(true, store);
  h.controller.attach();
  h.controller.configure(true, "soft");
  h.runLatest();
  assert.deepEqual(h.prompts, [1]);
  h.controller.consume();
  assert.equal(h.snapshot().consumed, true);
  assert.equal(store.read(), "consumed");
  assert.equal(h.controller.settle(1, "unlocked"), "stale");
  h.controller.configure(true, "soft");
  assert.equal(h.pendingCount(), 0);
});

test("detach cancels scheduled checks and makes late results stale", () => {
  const h = harness(true);
  h.controller.attach();
  h.controller.configure(true, "k");
  assert.equal(h.entries.length, 1);
  h.controller.detach();
  assert.equal(h.entries[0].cancelled, true);
  h.setForeground(false);
  h.setForeground(true);
  assert.equal(h.entries.length, 1);
  assert.deepEqual(h.prompts, []);

  const running = harness(true);
  running.controller.attach();
  running.controller.configure(true, "k");
  running.runLatest();
  assert.deepEqual(running.prompts, [1]);
  running.controller.detach();
  assert.equal(running.controller.settle(1, "unlocked"), "stale");
});

test("attempt store persists via storage and falls back to memory", () => {
  const { storage, values } = fakeStorage();
  const first = createAttemptStore("test.slot", storage);
  assert.equal(first.read(), null);
  first.write("attempting");
  assert.equal(values.get("test.slot"), "attempting");
  const second = createAttemptStore("test.slot", storage);
  assert.equal(second.read(), "attempting");
  second.write("consumed");
  assert.equal(first.read(), "consumed");
  first.clear();
  assert.equal(second.read(), null);
  assert.equal(values.has("test.slot"), false);

  const memoryKey = "test.memory-slot";
  const memoryStore = createAttemptStore(memoryKey, null);
  memoryStore.write("consumed");
  assert.equal(createAttemptStore(memoryKey, null).read(), "consumed");
  memoryStore.clear();
  assert.equal(createAttemptStore(memoryKey, null).read(), null);
});

test("localStorage-backed attempt and lockout survive a new JS context", () => {
  const storageOver = (values: Map<string, string>): BiometricStorageLike => ({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  });

  const attemptBacking = new Map<string, string>();
  const key = "test.local-context";
  const first = harness(true, createAttemptStore(key, storageOver(attemptBacking)));
  first.controller.attach();
  first.controller.configure(true, "soft");
  first.runLatest();
  assert.equal(first.controller.settle(1, "invalidated"), "consumed");
  first.controller.detach();
  assert.equal(attemptBacking.get(key), "consumed");

  // Destroy the first context's in-memory fallback without touching the
  // persistent backing, then build a fresh store/controller on that backing.
  createAttemptStore(key, fakeStorage().storage).clear();
  assert.equal(attemptBacking.get(key), "consumed");
  const newStore = createAttemptStore(key, storageOver(attemptBacking));
  assert.equal(newStore.read(), "consumed");
  const next = harness(true, newStore);
  next.controller.attach();
  next.controller.configure(true, "soft");
  assert.equal(next.snapshot().consumed, true);
  assert.equal(next.snapshot().restored, true);
  assert.deepEqual(next.prompts, []);
  assert.equal(next.entries.length, 0);

  // Clearing on an explicit unlock/hard lock/onboarding reset lets the next
  // soft lock prompt automatically again.
  newStore.clear();
  const fresh = harness(true, createAttemptStore(key, storageOver(attemptBacking)));
  fresh.controller.attach();
  fresh.controller.configure(true, "soft");
  assert.equal(fresh.snapshot().consumed, false);
  assert.equal(fresh.pendingCount(), 1);
  fresh.runLatest();
  assert.deepEqual(fresh.prompts, [1]);

  const lockoutBacking = new Map<string, string>();
  const until = Date.now() + 45_000;
  const firstLockout = createBiometricLockoutStore(
    storageOver(lockoutBacking),
  );
  firstLockout.writeUntil(until);
  assert.equal([...lockoutBacking.values()][0], String(until));

  // Wipe only the in-memory fallback for the lockout slot.
  createBiometricLockoutStore(fakeStorage().storage).writeUntil(null);
  assert.equal(lockoutBacking.size, 1);
  const freshLockout = createBiometricLockoutStore(
    storageOver(lockoutBacking),
  );
  assert.equal(freshLockout.readUntil(), until);
  freshLockout.writeUntil(null);
  assert.equal(freshLockout.readUntil(), null);
});

test("biometric persistence uses localStorage with a memory fallback, never sessionStorage", () => {
  const source = readFileSync(
    new URL("../src/biometricAttempts.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /function browserLocalStorage\(\): BiometricStorageLike \| null \{[\s\S]*?window\.localStorage/,
  );
  assert.match(
    source,
    /storage: BiometricStorageLike \| null = browserLocalStorage\(\),/,
  );
  assert.doesNotMatch(source, /sessionStorage/);
});

test("soft lock store helpers read and clear the shared slot", () => {
  clearSoftLockAttempt();
  assert.equal(readSoftLockAttempt(), null);
  softLockAttemptStore.write("attempting");
  assert.equal(readSoftLockAttempt(), "attempting");
  softLockAttemptStore.write("consumed");
  assert.equal(readSoftLockAttempt(), "consumed");
  clearSoftLockAttempt();
  assert.equal(readSoftLockAttempt(), null);
});

test("lockout deadline persists and clears", () => {
  writeBiometricLockoutUntil(null);
  assert.equal(readBiometricLockoutUntil(), null);
  const until = Date.now() + 45_000;
  writeBiometricLockoutUntil(until);
  assert.equal(readBiometricLockoutUntil(), until);
  writeBiometricLockoutUntil(null);
  assert.equal(readBiometricLockoutUntil(), null);
});
