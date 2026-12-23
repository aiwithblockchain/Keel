import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createDevCoreClient } from "../src/devCoreClient.ts";
import {
  PUSH_MESSAGE_ID_PATTERN,
  PUSH_TARGET_LOOKUP_WINDOW_MS,
  PUSH_TARGET_QUERY_TIMEOUT_MS,
  PUSH_TARGET_RETRY_BACKOFF_MS,
  PUSH_TARGET_TTL_MS,
  clearPushTargetState,
  disposePushLookup,
  enqueuePushTarget,
  expirePushTargetFallback,
  extractPushMessageId,
  handlePushTargetHandled,
  initialPushLookupState,
  initialPushTargetState,
  isPendingPushTargetExpired,
  isPushMessageReceivedForTarget,
  isValidPushMessageId,
  lockPushTargetState,
  nextPendingPushTarget,
  pushLookupTimeoutDelayMs,
  pushTargetExpiryDelayMs,
  requestPushRetryNow,
  resolvePushLookup,
  resolvePushTargetAction,
  retryPushLookup,
  startPushLookup,
  syncPushLookupTarget,
  syncPushTargetEnvironment,
  timeoutPushLookup,
  type PendingPushTarget,
  type PushTargetEnvironment,
  type PushTargetState,
} from "../src/pushTarget.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const VALID_MID = "A".repeat(22);
const OTHER_MID = "B_-9".repeat(5) + "CC";

const WORDS =
  "abandon ability able about above absent absorb abstract absurd abuse access accident".split(
    " ",
  );

test("message ids require exactly 22 base64url characters", () => {
  assert.equal(PUSH_MESSAGE_ID_PATTERN.test(VALID_MID), true);
  assert.equal(VALID_MID.length, 22);
  assert.equal(OTHER_MID.length, 22);
  assert.equal(isValidPushMessageId(VALID_MID), true);
  assert.equal(isValidPushMessageId(OTHER_MID), true);
  assert.equal(isValidPushMessageId("a".repeat(22)), true);
  for (const bad of [
    "",
    "A".repeat(21),
    "A".repeat(23),
    "A".repeat(21) + "/",
    "A".repeat(21) + "=",
    "A".repeat(21) + ".",
    "A".repeat(10) + " " + "A".repeat(11),
    `${VALID_MID}\n`,
    null,
    undefined,
    42,
    {},
    [VALID_MID],
  ]) {
    assert.equal(isValidPushMessageId(bad), false, `reject ${String(bad)}`);
  }
});

test("payload extraction ignores absent or invalid ids and never clears a current target", () => {
  const current: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 3,
    queuedAt: 1_000,
  };
  for (const payload of [
    {},
    null,
    undefined,
    "payload",
    { messageId: "short" },
    { messageId: 7 },
  ]) {
    assert.equal(extractPushMessageId(payload), null);
    assert.equal(
      nextPendingPushTarget({
        current,
        payload,
        nonce: 4,
        now: 2_000,
        allow: true,
      }),
      current,
      "refresh-only wakes leave the pending slot untouched",
    );
  }
  assert.equal(
    extractPushMessageId({ messageId: OTHER_MID }),
    OTHER_MID,
  );
});

test("latest valid click wins the single pending slot", () => {
  const first = nextPendingPushTarget({
    current: null,
    payload: { messageId: VALID_MID },
    nonce: 1,
    now: 1_000,
    allow: true,
  });
  assert.deepEqual(first, {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 1_000,
  });
  const second = nextPendingPushTarget({
    current: first,
    payload: { messageId: OTHER_MID },
    nonce: 2,
    now: 2_000,
    allow: true,
  });
  assert.deepEqual(second, {
    messageId: OTHER_MID,
    nonce: 2,
    queuedAt: 2_000,
  });
  const repeat = nextPendingPushTarget({
    current: second,
    payload: { messageId: OTHER_MID },
    nonce: 3,
    now: 3_000,
    allow: true,
  });
  assert.deepEqual(repeat, {
    messageId: OTHER_MID,
    nonce: 3,
    queuedAt: 3_000,
  });
  assert.equal(
    nextPendingPushTarget({
      current: repeat,
      payload: { messageId: VALID_MID },
      nonce: 4,
      now: 4_000,
      allow: false,
    }),
    null,
    "blocked gates discard new message ids instead of queueing them",
  );
});

test("pending target TTL matches Android: exact 10min valid, rollback and >TTL expired", () => {
  assert.equal(PUSH_TARGET_TTL_MS, 10 * 60 * 1000);
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 5_000,
  };
  assert.equal(isPendingPushTargetExpired(target, 5_000), false);
  assert.equal(
    isPendingPushTargetExpired(target, 5_000 + PUSH_TARGET_TTL_MS - 1),
    false,
  );
  assert.equal(
    isPendingPushTargetExpired(target, 5_000 + PUSH_TARGET_TTL_MS),
    false,
    "age == TTL is still valid",
  );
  assert.equal(
    isPendingPushTargetExpired(target, 5_000 + PUSH_TARGET_TTL_MS + 1),
    true,
  );
  assert.equal(
    isPendingPushTargetExpired(target, 4_000),
    true,
    "future queuedAt (clock rollback) is invalid",
  );
  assert.equal(
    isPendingPushTargetExpired({ ...target, queuedAt: 0 }, 1_000),
    true,
  );
  assert.equal(
    isPendingPushTargetExpired({ ...target, queuedAt: -1 }, 1_000),
    true,
  );
  assert.equal(
    isPendingPushTargetExpired({ ...target, queuedAt: Number.NaN }, 1_000),
    true,
  );
  assert.equal(
    isPendingPushTargetExpired(target, Number.NaN),
    true,
  );
  assert.equal(pushTargetExpiryDelayMs(target, 5_000), PUSH_TARGET_TTL_MS + 1);
  assert.equal(pushTargetExpiryDelayMs(target, 4_000), 0);
  assert.equal(
    pushTargetExpiryDelayMs(target, 5_000 + PUSH_TARGET_TTL_MS),
    1,
  );
  assert.equal(
    pushTargetExpiryDelayMs(target, 5_000 + PUSH_TARGET_TTL_MS + 1),
    0,
  );
});

test("resolvePushTargetAction opens only canonical accepted/blocked peers", () => {
  assert.deepEqual(
    resolvePushTargetAction({ address: "kl1alice", relation: "accepted" }),
    { kind: "open", address: "kl1alice", relation: "accepted" },
  );
  assert.deepEqual(
    resolvePushTargetAction({ address: "kl1alice", relation: "blocked" }),
    { kind: "open", address: "kl1alice", relation: "blocked" },
  );
  for (const response of [
    null,
    undefined,
    {},
    { relation: "accepted" },
    { address: "kl1alice" },
    { address: "", relation: "accepted" },
    { address: "KL1ALICE", relation: "accepted" },
    { address: " kl1alice", relation: "accepted" },
    { address: "kl1 alice", relation: "accepted" },
    { address: "kl1alice", relation: "requested" },
    { address: "kl1alice", relation: "rejected" },
    { address: "kl1alice", relation: "none" },
    { address: "kl1alice", relation: "unknown" },
    { address: 1, relation: "accepted" },
  ]) {
    assert.deepEqual(
      resolvePushTargetAction(response as never),
      { kind: "fallback" },
      `fallback for ${JSON.stringify(response)}`,
    );
  }
});

function pushEnv(
  overrides: Partial<PushTargetEnvironment> = {},
): PushTargetEnvironment {
  return {
    locked: false,
    deleteGateBlocking: false,
    termsStale: false,
    sessionInvalidated: false,
    vaultUninitialized: false,
    sessionAddress: "kl1alice",
    ...overrides,
  };
}

function queuedState(
  env: PushTargetEnvironment = pushEnv(),
  messageId = VALID_MID,
  now = 1_000,
): PushTargetState {
  return enqueuePushTarget(initialPushTargetState(env.locked), {
    payload: { messageId },
    now,
    env,
  });
}

test("runtime: click queued while locked survives that lock and opens once after unlock", () => {
  const lockedEnv = pushEnv({ locked: true, sessionAddress: null });
  let keel = queuedState(lockedEnv);
  assert.equal(keel.target?.messageId, VALID_MID);
  assert.equal(keel.lockGrace, true);

  // A lock event while already locked keeps the grace target.
  keel = lockPushTargetState(keel);
  assert.equal(keel.target?.messageId, VALID_MID);
  assert.equal(keel.lockGrace, true);

  // Unlock consumes the grace and adopts the now-signed-in address.
  keel = syncPushTargetEnvironment(
    keel,
    pushEnv({ locked: false, sessionAddress: "kl1alice" }),
  );
  assert.equal(keel.target?.messageId, VALID_MID);
  assert.equal(keel.lockGrace, false);
  assert.equal(keel.address, "kl1alice");
  assert.equal(keel.wasLocked, false);

  const target = keel.target!;
  let tabs = syncPushLookupTarget(initialPushLookupState(), target.nonce);
  const started = startPushLookup(tabs, {
    target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 2_000,
  });
  assert.equal(started.action.kind, "lookup");
  if (started.action.kind !== "lookup") return;
  assert.equal(started.action.messageId, VALID_MID);
  tabs = started.state;

  const resolved = resolvePushLookup(tabs, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1peer", relation: "accepted" },
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 2_001,
  });
  assert.deepEqual(resolved.action, {
    kind: "open",
    nonce: target.nonce,
    address: "kl1peer",
    relation: "accepted",
    messageId: VALID_MID,
  });
  tabs = resolved.state;

  const again = startPushLookup(tabs, {
    target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 2_001,
  });
  assert.equal(again.action.kind, "none", "target is consumed only once");

  keel = handlePushTargetHandled(keel, target.nonce);
  assert.equal(keel.target, null);
});

test("runtime: relocking after unlock clears the target; stale nonce cannot clear a newer one", () => {
  let keel = queuedState(pushEnv({ locked: true, sessionAddress: null }));
  const oldNonce = keel.target!.nonce;
  keel = syncPushTargetEnvironment(
    keel,
    pushEnv({ locked: false, sessionAddress: "kl1alice" }),
  );
  assert.ok(keel.target);

  const relocked = syncPushTargetEnvironment(
    keel,
    pushEnv({ locked: true, sessionAddress: "kl1alice" }),
  );
  assert.equal(relocked.target, null, "relock after unlock has no grace");
  assert.equal(relocked.wasLocked, true);

  const lockedNow = lockPushTargetState(keel);
  assert.equal(lockedNow.target, null, "app-locked after unlock clears immediately");

  // Latest click replaces the old target; an old handled callback is ignored.
  keel = enqueuePushTarget(keel, {
    payload: { messageId: OTHER_MID },
    now: 2_000,
    env: pushEnv(),
  });
  const latest = keel.target!;
  assert.notEqual(latest.nonce, oldNonce);
  assert.equal(handlePushTargetHandled(keel, oldNonce), keel);
  assert.equal(keel.target?.messageId, OTHER_MID);
});

test("runtime: cold start has no carried-over target; a pre-boot click gets lock grace", () => {
  const cold = initialPushTargetState(true);
  assert.equal(cold.target, null);
  const unlocked = syncPushTargetEnvironment(cold, pushEnv({ locked: false }));
  assert.equal(unlocked.target, null);
  const none = startPushLookup(initialPushLookupState(), {
    target: unlocked.target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 5_000,
  });
  assert.equal(none.action.kind, "none");

  // Cold-start click before the boot status read arrives (initial locked).
  let booting = enqueuePushTarget(cold, {
    payload: { messageId: VALID_MID },
    now: 1_000,
    env: pushEnv({ locked: true, sessionAddress: null }),
  });
  assert.equal(booting.target?.messageId, VALID_MID);
  booting = syncPushTargetEnvironment(
    booting,
    pushEnv({ locked: false, sessionAddress: "kl1alice" }),
  );
  assert.equal(booting.target?.messageId, VALID_MID);
});

test("runtime: consecutive clicks latest-wins and only the newest id is queried", () => {
  let keel = queuedState(pushEnv(), VALID_MID, 1_000);
  assert.equal(keel.target?.nonce, 1);
  keel = enqueuePushTarget(keel, {
    payload: { messageId: OTHER_MID },
    now: 2_000,
    env: pushEnv(),
  });
  assert.deepEqual(keel.target, {
    messageId: OTHER_MID,
    nonce: 2,
    queuedAt: 2_000,
  });
  const unchanged = enqueuePushTarget(keel, {
    payload: { messageId: "bad" },
    now: 3_000,
    env: pushEnv(),
  });
  assert.equal(unchanged, keel, "invalid or refresh-only wakes keep the slot");
  keel = enqueuePushTarget(keel, {
    payload: { messageId: VALID_MID },
    now: 4_000,
    env: pushEnv(),
  });
  assert.equal(keel.target?.messageId, VALID_MID);
  assert.equal(keel.target?.queuedAt, 4_000);

  const tabs = syncPushLookupTarget(
    initialPushLookupState(),
    keel.target!.nonce,
  );
  const started = startPushLookup(tabs, {
    target: keel.target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 4_100,
  });
  assert.equal(started.action.kind, "lookup");
  if (started.action.kind === "lookup") {
    assert.equal(started.action.messageId, VALID_MID);
  }
});

test("runtime: switching target or unmounting discards in-flight lookup responses", () => {
  const first: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 1_000,
  };
  const second: PendingPushTarget = {
    messageId: OTHER_MID,
    nonce: 2,
    queuedAt: 2_000,
  };
  let tabs = syncPushLookupTarget(initialPushLookupState(), first.nonce);
  const started = startPushLookup(tabs, {
    target: first,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_000,
  });
  assert.equal(started.action.kind, "lookup");
  if (started.action.kind !== "lookup") return;
  tabs = started.state;

  // Target switched while lookup 1 is in flight: epoch/nonce invalidate it.
  tabs = syncPushLookupTarget(tabs, second.nonce);
  const stale = resolvePushLookup(tabs, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1old", relation: "accepted" },
    failed: false,
    activeTargetNonce: second.nonce,
    vaultInteractive: true,
    now: 2_001,
  });
  assert.equal(stale.action.kind, "none");
  const secondStart = startPushLookup(tabs, {
    target: second,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 2_000,
  });
  assert.equal(secondStart.action.kind, "lookup");
  if (secondStart.action.kind !== "lookup") return;
  assert.equal(secondStart.action.messageId, OTHER_MID);
  tabs = secondStart.state;
  const secondResolved = resolvePushLookup(tabs, {
    nonce: secondStart.action.nonce,
    epoch: secondStart.action.epoch,
    response: { address: "kl1peer", relation: "blocked" },
    failed: false,
    activeTargetNonce: second.nonce,
    vaultInteractive: true,
    now: 2_001,
  });
  assert.deepEqual(secondResolved.action, {
    kind: "open",
    nonce: second.nonce,
    address: "kl1peer",
    relation: "blocked",
    messageId: OTHER_MID,
  });

  // Active target changed without syncing state still rejects the response.
  const noSync = resolvePushLookup(started.state, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1old", relation: "accepted" },
    failed: false,
    activeTargetNonce: second.nonce,
    vaultInteractive: true,
    now: 2_001,
  });
  assert.equal(noSync.action.kind, "none");

  // Unmount invalidates the epoch and clears the in-flight lookup.
  const disposed = disposePushLookup(started.state);
  assert.equal(disposed.lookup, null);
  assert.equal(disposed.epoch, started.action.epoch + 1);
  const afterUnmount = resolvePushLookup(disposed, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1old", relation: "accepted" },
    failed: false,
    activeTargetNonce: first.nonce,
    vaultInteractive: true,
    now: 2_001,
  });
  assert.equal(afterUnmount.action.kind, "none");
  const timeoutAfterUnmount = timeoutPushLookup(disposed, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    activeTargetNonce: first.nonce,
    vaultInteractive: true,
  });
  assert.equal(timeoutAfterUnmount.action.kind, "none");

  // Query timeout and lookup failures fall back once; late responses are ignored.
  const timedOut = timeoutPushLookup(started.state, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    activeTargetNonce: first.nonce,
    vaultInteractive: true,
  });
  assert.deepEqual(timedOut.action, { kind: "fallback", nonce: first.nonce });
  const late = resolvePushLookup(timedOut.state, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1peer", relation: "accepted" },
    failed: false,
    activeTargetNonce: first.nonce,
    vaultInteractive: true,
    now: 2_001,
  });
  assert.equal(late.action.kind, "none");
  const failed = resolvePushLookup(started.state, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    failed: true,
    activeTargetNonce: first.nonce,
    vaultInteractive: true,
    now: 2_001,
  });
  assert.deepEqual(failed.action, { kind: "fallback", nonce: first.nonce });
});

test("runtime: TTL expiry routes through the AppTabs fallback and refreshes once", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 1_000,
  };
  let tabs = syncPushLookupTarget(initialPushLookupState(), target.nonce);
  const exact = expirePushTargetFallback(tabs, {
    target,
    now: 1_000 + PUSH_TARGET_TTL_MS,
  });
  assert.equal(exact.action.kind, "none", "exact TTL is still valid");

  const started = startPushLookup(tabs, {
    target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_000,
  });
  assert.equal(started.action.kind, "lookup");
  tabs = started.state;
  const expired = expirePushTargetFallback(tabs, {
    target,
    now: 1_000 + PUSH_TARGET_TTL_MS + 1,
  });
  assert.deepEqual(expired.action, { kind: "fallback", nonce: target.nonce });
  assert.equal(expired.state.lookup, null);
  assert.equal(expired.state.handledNonce, target.nonce);
  tabs = expired.state;

  const repeat = expirePushTargetFallback(tabs, {
    target,
    now: 1_000 + PUSH_TARGET_TTL_MS + 2,
  });
  assert.equal(repeat.action.kind, "none", "fallback refresh fires once");

  // An expired target whose lookup never started still produces the fallback.
  const notStarted = expirePushTargetFallback(
    syncPushLookupTarget(initialPushLookupState(), target.nonce),
    { target, now: 1_000 + PUSH_TARGET_TTL_MS + 1 },
  );
  assert.deepEqual(notStarted.action, { kind: "fallback", nonce: target.nonce });

  // Rollback (queuedAt in the future) is treated as expired too.
  const future = expirePushTargetFallback(
    syncPushLookupTarget(initialPushLookupState(), target.nonce),
    { target, now: 500 },
  );
  assert.deepEqual(future.action, { kind: "fallback", nonce: target.nonce });

  // A late lookup response after expiry cannot reopen the chat.
  const late = resolvePushLookup(tabs, {
    nonce: started.action.kind === "lookup" ? started.action.nonce : -1,
    epoch: started.action.kind === "lookup" ? started.action.epoch : -1,
    response: { address: "kl1peer", relation: "accepted" },
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_000 + PUSH_TARGET_TTL_MS + 2,
  });
  assert.equal(late.action.kind, "none");
});

test("bounded lookup retry constants match approved window and backoff", () => {
  assert.equal(PUSH_TARGET_LOOKUP_WINDOW_MS, 8_000);
  assert.equal(PUSH_TARGET_QUERY_TIMEOUT_MS, 5_000);
  assert.deepEqual([...PUSH_TARGET_RETRY_BACKOFF_MS], [
    250, 500, 1_000, 1_500, 2_000, 2_000,
  ]);
});

function startLookup(
  target: PendingPushTarget,
  now = 1_000,
): PushLookupTransitionForTest {
  const synced = syncPushLookupTarget(initialPushLookupState(), target.nonce);
  const started = startPushLookup(synced, {
    target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now,
  });
  assert.equal(started.action.kind, "lookup");
  if (started.action.kind !== "lookup") {
    throw new Error("expected lookup action");
  }
  return { target, state: started.state, action: started.action, startedAt: now };
}

type PushLookupTransitionForTest = {
  target: PendingPushTarget;
  state: ReturnType<typeof initialPushLookupState>;
  action: { kind: "lookup"; nonce: number; epoch: number; messageId: string };
  startedAt: number;
};

test("runtime: first empty miss retries 250ms and accepted retry opens once", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  const started = startLookup(target, 1_000);
  assert.equal(started.state.deadline, 1_000 + PUSH_TARGET_LOOKUP_WINDOW_MS);
  assert.equal(started.state.attempt, 0);
  assert.equal(started.state.retry, null);

  const miss = resolvePushLookup(started.state, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.equal(miss.action.kind, "retry");
  assert.deepEqual(miss.action, {
    kind: "retry",
    nonce: target.nonce,
    epoch: started.action.epoch,
    messageId: VALID_MID,
    dueAt: 1_251,
    delayMs: 250,
  });
  assert.equal(miss.state.lookup, null);
  assert.equal(miss.state.retry?.dueAt, 1_251);
  assert.equal(miss.state.attempt, 1);
  assert.equal(miss.state.handledNonce, null);
  assert.equal(miss.state.deadline, 1_000 + PUSH_TARGET_LOOKUP_WINDOW_MS);
  assert.equal(miss.state.retryNow, false);

  // Same-nonce start while a retry is pending is idempotent: no deadline reset.
  const idempotent = startPushLookup(miss.state, {
    target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 2_000,
  });
  assert.equal(idempotent.action.kind, "none");
  assert.equal(idempotent.state, miss.state);
  assert.equal(idempotent.state.deadline, 9_000);

  const retried = retryPushLookup(miss.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_251,
  });
  assert.equal(retried.action.kind, "lookup");
  assert.equal(retried.state.lookup?.messageId, VALID_MID);
  assert.equal(retried.state.retry, null);
  assert.equal(retried.state.deadline, 9_000);
  assert.equal(retried.state.attempt, 1);

  const opened = resolvePushLookup(retried.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1peer", relation: "blocked" },
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_252,
  });
  assert.deepEqual(opened.action, {
    kind: "open",
    nonce: target.nonce,
    address: "kl1peer",
    relation: "blocked",
    messageId: VALID_MID,
  });
  assert.equal(opened.state.handledNonce, target.nonce);
  assert.equal(opened.state.lookup, null);
  assert.equal(opened.state.retry, null);
  assert.equal(opened.state.deadline, null);
  assert.equal(opened.state.attempt, 0);

  // Terminal open ignores any later start/retry/event attempt.
  assert.equal(
    startPushLookup(opened.state, {
      target,
      ready: true,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_300,
    }).action.kind,
    "none",
  );
  assert.equal(
    retryPushLookup(opened.state, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_251,
    }).action.kind,
    "none",
  );
  assert.equal(
    requestPushRetryNow(opened.state, {
      nonce: target.nonce,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_300,
    }).action.kind,
    "none",
  );
});

test("runtime: sustained misses retry within 8s window then fall back once", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  const started = startLookup(target, 1_000);
  let state = started.state;
  let now = 1_000;
  const delays: number[] = [];
  let fallback: ReturnType<typeof resolvePushLookup> | null = null;
  for (let step = 0; step < 20; step++) {
    const miss = resolvePushLookup(state, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      response: {},
      failed: false,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      now,
    });
    assert.equal(miss.action.kind, "retry");
    if (miss.action.kind !== "retry") break;
    delays.push(miss.action.delayMs);
    state = miss.state;
    now = miss.action.dueAt;
    const retried = retryPushLookup(state, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      lookupAvailable: true,
      now,
    });
    if (retried.action.kind === "fallback") {
      fallback = retried;
      break;
    }
    assert.equal(retried.action.kind, "lookup");
    state = retried.state;
  }
  assert.deepEqual(delays, [250, 500, 1_000, 1_500, 2_000, 2_000, 750]);
  assert.ok(fallback);
  assert.deepEqual(fallback.action, { kind: "fallback", nonce: target.nonce });
  assert.equal(fallback.state.handledNonce, target.nonce);
  assert.equal(fallback.state.lookup, null);
  assert.equal(fallback.state.retry, null);
  assert.equal(fallback.state.deadline, null);
  assert.equal(fallback.state.attempt, 0);

  const again = retryPushLookup(fallback.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 9_000,
  });
  assert.equal(again.action.kind, "none");
  const expired = expirePushTargetFallback(fallback.state, {
    target,
    now: 9_001,
  });
  assert.equal(expired.action.kind, "none");

  // A miss arriving at the window boundary falls back immediately.
  const boundary = startLookup(target, 1_000);
  const atDeadline = resolvePushLookup(boundary.state, {
    nonce: target.nonce,
    epoch: boundary.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_000 + PUSH_TARGET_LOOKUP_WINDOW_MS,
  });
  assert.deepEqual(atDeadline.action, { kind: "fallback", nonce: target.nonce });
});

test("runtime: only exact empty object is a retryable miss; invalid replies fail closed", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  const invalidResponses: unknown[] = [
    { address: "kl1peer", relation: "requested" },
    { address: "kl1peer", relation: "rejected" },
    { address: "kl1peer", relation: "none" },
    { address: "kl1peer", relation: "unknown" },
    { address: "KL1PEER", relation: "accepted" },
    { address: "", relation: "accepted" },
    { address: "kl1peer" },
    { relation: "accepted" },
    { extra: true },
    null,
    undefined,
    "response",
    42,
    [],
  ];
  for (const response of invalidResponses) {
    const started = startLookup(target, 1_000);
    const resolved = resolvePushLookup(started.state, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      response: response as never,
      failed: false,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      now: 1_001,
    });
    assert.deepEqual(
      resolved.action,
      { kind: "fallback", nonce: target.nonce },
      `fallback for ${JSON.stringify(response)}`,
    );
    assert.equal(resolved.state.retry, null);
    assert.equal(resolved.state.deadline, null);
    assert.equal(resolved.state.handledNonce, target.nonce);
  }
});

test("runtime: accepted and blocked responses at or after deadline fall back", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  const deadline = 1_000 + PUSH_TARGET_LOOKUP_WINDOW_MS;
  for (const relation of ["accepted", "blocked"] as const) {
    for (const now of [deadline, deadline + 1]) {
      const started = startLookup(target, 1_000);
      const late = resolvePushLookup(started.state, {
        nonce: target.nonce,
        epoch: started.action.epoch,
        response: { address: "kl1peer", relation },
        failed: false,
        activeTargetNonce: target.nonce,
        vaultInteractive: true,
        now,
      });
      assert.deepEqual(
        late.action,
        { kind: "fallback", nonce: target.nonce },
        `${relation} at ${now} must not open after the window`,
      );
      assert.equal(late.state.handledNonce, target.nonce);
      assert.equal(late.state.deadline, null);
      assert.equal(late.state.lookup, null);
      assert.equal(late.state.retry, null);
    }
    const justInside = startLookup(target, 1_000);
    const opened = resolvePushLookup(justInside.state, {
      nonce: target.nonce,
      epoch: justInside.action.epoch,
      response: { address: "kl1peer", relation },
      failed: false,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      now: deadline - 1,
    });
    assert.equal(opened.action.kind, "open");
  }
  // A missing deadline on an active lookup is also fail-closed.
  const started = startLookup(target, 1_000);
  const noDeadline = resolvePushLookup(
    { ...started.state, deadline: null },
    {
      nonce: target.nonce,
      epoch: started.action.epoch,
      response: { address: "kl1peer", relation: "accepted" },
      failed: false,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      now: 1_001,
    },
  );
  assert.deepEqual(noDeadline.action, {
    kind: "fallback",
    nonce: target.nonce,
  });
});

test("runtime: non-plain objects are not empty-object misses and fail closed", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  class EmptyMarker {}
  const nonPlain: Array<[string, unknown]> = [
    ["Date", new Date(0)],
    ["Map", new Map()],
    ["Set", new Set()],
    ["class instance", new EmptyMarker()],
    ["prototype object", Object.create({ inherited: true })],
    ["boxed string", new String("")],
    ["non-enumerable own key", Object.defineProperty({}, "hidden", { value: 1 })],
    ["symbol own key", { [Symbol("hidden")]: 1 }],
  ];
  for (const [label, response] of nonPlain) {
    const started = startLookup(target, 1_000);
    const resolved = resolvePushLookup(started.state, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      response: response as never,
      failed: false,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      now: 1_001,
    });
    assert.deepEqual(
      resolved.action,
      { kind: "fallback", nonce: target.nonce },
      `${label} must fall back immediately`,
    );
    assert.equal(resolved.state.retry, null);
    assert.equal(resolved.state.handledNonce, target.nonce);
  }

  // A null-prototype empty object is still an exact `{}` miss.
  const started = startLookup(target, 1_000);
  const nullProto = Object.create(null) as Record<string, never>;
  const missed = resolvePushLookup(started.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    response: nullProto,
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.equal(missed.action.kind, "retry");
  if (missed.action.kind === "retry") {
    assert.equal(missed.action.delayMs, 250);
  }
});

test("runtime: lookup reject, throw-equivalent failure and timeout fall back immediately", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  const started = startLookup(target, 1_000);
  const failed = resolvePushLookup(started.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    failed: true,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.deepEqual(failed.action, { kind: "fallback", nonce: target.nonce });
  assert.equal(failed.state.lookup, null);
  assert.equal(failed.state.retry, null);
  assert.equal(failed.state.deadline, null);
  assert.equal(failed.state.handledNonce, target.nonce);

  const timedOut = timeoutPushLookup(started.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
  });
  assert.deepEqual(timedOut.action, { kind: "fallback", nonce: target.nonce });
  assert.equal(timedOut.state.lookup, null);
  assert.equal(timedOut.state.retry, null);
  assert.equal(timedOut.state.deadline, null);
  assert.equal(timedOut.state.handledNonce, target.nonce);
  assert.equal(
    resolvePushLookup(timedOut.state, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      response: { address: "kl1peer", relation: "accepted" },
      failed: false,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      now: 1_002,
    }).action.kind,
    "none",
  );

  // Missing lookup method at retry time also falls back instead of looping.
  const miss = resolvePushLookup(started.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.equal(miss.action.kind, "retry");
  const unavailable = retryPushLookup(miss.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    lookupAvailable: false,
    now: 1_251,
  });
  assert.deepEqual(unavailable.action, {
    kind: "fallback",
    nonce: target.nonce,
  });
});

test("runtime: same-nonce start is idempotent and target switch clears retry window", () => {
  const first: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  const second: PendingPushTarget = {
    messageId: OTHER_MID,
    nonce: 2,
    queuedAt: 200,
  };
  const started = startLookup(first, 1_000);
  const repeated = startPushLookup(started.state, {
    target: first,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 4_000,
  });
  assert.equal(repeated.action.kind, "none");
  assert.equal(repeated.state, started.state);
  assert.equal(repeated.state.deadline, 9_000);

  const miss = resolvePushLookup(started.state, {
    nonce: first.nonce,
    epoch: started.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: first.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.equal(miss.action.kind, "retry");
  if (miss.action.kind !== "retry") return;

  const switched = syncPushLookupTarget(miss.state, second.nonce);
  assert.equal(switched.epoch, started.action.epoch + 1);
  assert.equal(switched.targetNonce, second.nonce);
  assert.equal(switched.lookup, null);
  assert.equal(switched.retry, null);
  assert.equal(switched.deadline, null);
  assert.equal(switched.attempt, 0);
  assert.equal(switched.retryNow, false);
  assert.equal(switched.handledNonce, null);

  assert.equal(
    retryPushLookup(switched, {
      nonce: first.nonce,
      epoch: started.action.epoch,
      activeTargetNonce: second.nonce,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_251,
    }).action.kind,
    "none",
  );
  assert.equal(
    requestPushRetryNow(switched, {
      nonce: first.nonce,
      activeTargetNonce: second.nonce,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_100,
    }).action.kind,
    "none",
  );

  const nextStarted = startPushLookup(switched, {
    target: second,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_100,
  });
  assert.equal(nextStarted.action.kind, "lookup");
  if (nextStarted.action.kind !== "lookup") return;
  assert.equal(nextStarted.action.messageId, OTHER_MID);
  assert.equal(nextStarted.state.deadline, 9_100);
  const nextOpened = resolvePushLookup(nextStarted.state, {
    nonce: second.nonce,
    epoch: nextStarted.action.epoch,
    response: { address: "kl1peer", relation: "accepted" },
    failed: false,
    activeTargetNonce: second.nonce,
    vaultInteractive: true,
    now: 1_101,
  });
  assert.equal(nextOpened.action.kind, "open");
  if (nextOpened.action.kind === "open") {
    assert.equal(nextOpened.action.messageId, OTHER_MID);
  }
});

test("runtime: nonce clear, unmount and TTL expiry clear lookup, retry and deadline", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 1_000,
  };
  const started = startLookup(target, 1_000);
  const miss = resolvePushLookup(started.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.equal(miss.action.kind, "retry");

  // Logout/gate/account switch clear makes target nonce null.
  const cleared = syncPushLookupTarget(miss.state, null);
  assert.equal(cleared.targetNonce, null);
  assert.equal(cleared.epoch, started.action.epoch + 1);
  assert.equal(cleared.lookup, null);
  assert.equal(cleared.retry, null);
  assert.equal(cleared.deadline, null);
  assert.equal(cleared.attempt, 0);
  assert.equal(
    retryPushLookup(cleared, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      activeTargetNonce: null,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_251,
    }).action.kind,
    "none",
  );

  // Lock/unmount disposes the state and invalidates in-flight timers.
  const disposed = disposePushLookup(miss.state);
  assert.equal(disposed.lookup, null);
  assert.equal(disposed.retry, null);
  assert.equal(disposed.deadline, null);
  assert.equal(disposed.attempt, 0);
  assert.equal(disposed.retryNow, false);
  assert.equal(
    requestPushRetryNow(disposed, {
      nonce: target.nonce,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_100,
    }).action.kind,
    "none",
  );

  // TTL expiry clears a scheduled retry and prevents a later fallback/retry.
  const expired = expirePushTargetFallback(miss.state, {
    target,
    now: 1_000 + PUSH_TARGET_TTL_MS + 1,
  });
  assert.deepEqual(expired.action, { kind: "fallback", nonce: target.nonce });
  assert.equal(expired.state.lookup, null);
  assert.equal(expired.state.retry, null);
  assert.equal(expired.state.deadline, null);
  assert.equal(expired.state.attempt, 0);
  assert.equal(
    retryPushLookup(expired.state, {
      nonce: target.nonce,
      epoch: started.action.epoch,
      activeTargetNonce: target.nonce,
      vaultInteractive: true,
      lookupAvailable: true,
      now: 1_251,
    }).action.kind,
    "none",
  );
  assert.equal(
    expirePushTargetFallback(expired.state, {
      target,
      now: 1_000 + PUSH_TARGET_TTL_MS + 2,
    }).action.kind,
    "none",
  );
});

test("runtime: message-received matches target id and triggers immediate retry", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  assert.equal(
    isPushMessageReceivedForTarget(target, {
      messageId: VALID_MID,
      serverSeq: 7,
    }),
    true,
  );
  assert.equal(
    isPushMessageReceivedForTarget(target, {
      messageId: VALID_MID,
      serverSeq: 7,
      unreadCount: 1,
    }),
    true,
  );
  for (const payload of [
    { messageId: OTHER_MID, serverSeq: 7 },
    { serverSeq: 7 },
    { messageId: 42, serverSeq: 7 },
    null,
    undefined,
    "payload",
  ]) {
    assert.equal(
      isPushMessageReceivedForTarget(target, payload),
      false,
      `mismatch ${JSON.stringify(payload)}`,
    );
  }
  assert.equal(isPushMessageReceivedForTarget(null, { messageId: VALID_MID }), false);

  // With a retry scheduled, a matching event issues the lookup immediately
  // without resetting the deadline or consuming another backoff slot.
  const started = startLookup(target, 1_000);
  const miss = resolvePushLookup(started.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.equal(miss.action.kind, "retry");
  const retriedNow = requestPushRetryNow(miss.state, {
    nonce: target.nonce,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_020,
  });
  assert.equal(retriedNow.action.kind, "lookup");
  if (retriedNow.action.kind === "lookup") {
    assert.equal(retriedNow.action.messageId, VALID_MID);
  }
  assert.equal(retriedNow.state.retry, null);
  assert.equal(retriedNow.state.deadline, 9_000);
  assert.equal(retriedNow.state.attempt, 1);
  const opened = resolvePushLookup(retriedNow.state, {
    nonce: target.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1peer", relation: "accepted" },
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_021,
  });
  assert.equal(opened.action.kind, "open");

  // In-flight lookup: the matching event sets retryNow; a subsequent miss
  // schedules a 0ms retry instead of waiting for the backoff.
  const inFlight = startLookup(target, 1_000);
  const marked = requestPushRetryNow(inFlight.state, {
    nonce: target.nonce,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_010,
  });
  assert.equal(marked.action.kind, "none");
  assert.equal(marked.state.retryNow, true);
  assert.equal(marked.state.lookup?.messageId, VALID_MID);
  assert.equal(marked.state.deadline, 9_000);
  const immediateMiss = resolvePushLookup(marked.state, {
    nonce: target.nonce,
    epoch: inFlight.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_011,
  });
  assert.deepEqual(immediateMiss.action, {
    kind: "retry",
    nonce: target.nonce,
    epoch: inFlight.action.epoch,
    messageId: VALID_MID,
    dueAt: 1_011,
    delayMs: 0,
  });
  assert.equal(immediateMiss.state.retryNow, false);
  const immediateRetry = retryPushLookup(immediateMiss.state, {
    nonce: target.nonce,
    epoch: inFlight.action.epoch,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_011,
  });
  assert.equal(immediateRetry.action.kind, "lookup");

  // Reaching the window deadline still falls back even on an event retry.
  const atDeadline = startLookup(target, 1_000);
  const deadlineMiss = resolvePushLookup(atDeadline.state, {
    nonce: target.nonce,
    epoch: atDeadline.action.epoch,
    response: {},
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 1_001,
  });
  assert.equal(deadlineMiss.action.kind, "retry");
  const expiredEvent = requestPushRetryNow(deadlineMiss.state, {
    nonce: target.nonce,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 1_000 + PUSH_TARGET_LOOKUP_WINDOW_MS,
  });
  assert.deepEqual(expiredEvent.action, {
    kind: "fallback",
    nonce: target.nonce,
  });
});

test("runtime: lookup timeout stays within the 5s query cap and 8s total window", () => {
  const target: PendingPushTarget = {
    messageId: VALID_MID,
    nonce: 1,
    queuedAt: 100,
  };
  const started = startLookup(target, 1_000);
  assert.equal(pushLookupTimeoutDelayMs(started.state, 1_000), 5_000);
  assert.equal(pushLookupTimeoutDelayMs(started.state, 5_000), 4_000);
  assert.equal(pushLookupTimeoutDelayMs(started.state, 8_999), 1);
  assert.equal(pushLookupTimeoutDelayMs(started.state, 9_000), 1);
  assert.equal(
    pushLookupTimeoutDelayMs(initialPushLookupState(), 1_000),
    5_000,
  );
});

test("runtime: gates, logout, 4409 and address change clear the pending target", () => {
  const gates: Array<[string, Partial<PushTargetEnvironment>]> = [
    ["deletion gate", { deleteGateBlocking: true }],
    ["TermsGate", { termsStale: true }],
    ["session invalidation (4409)", { sessionInvalidated: true }],
    ["Onboarding/uninitialized", { vaultUninitialized: true }],
  ];
  for (const [label, overrides] of gates) {
    const env = pushEnv(overrides);
    const existing = queuedState(pushEnv());
    const cleared = syncPushTargetEnvironment(existing, env);
    assert.equal(cleared.target, null, `${label} clears an existing target`);
    assert.equal(
      enqueuePushTarget(existing, {
        payload: { messageId: OTHER_MID },
        now: 2_000,
        env,
      }).target,
      null,
      `${label} discards a new message id instead of queueing it`,
    );
  }

  const existing = queuedState(pushEnv());
  assert.equal(
    clearPushTargetState(existing).target,
    null,
    "logout clear drops the target",
  );

  const addressBound = queuedState(pushEnv({ sessionAddress: "kl1alice" }));
  const switched = syncPushTargetEnvironment(
    addressBound,
    pushEnv({ sessionAddress: "kl1bob" }),
  );
  assert.equal(switched.target, null, "account/address change clears");
  const same = syncPushTargetEnvironment(
    addressBound,
    pushEnv({ sessionAddress: "kl1alice" }),
  );
  assert.equal(same.target?.messageId, VALID_MID, "same address retains");
});

test("runtime: click during NETWORK/RATE_LIMITED login failure is retained and consumed after login", () => {
  // Not yet signed in (address unknown, no logout/invalidation event): a
  // transient NETWORK/RATE_LIMITED login failure must not drop the target.
  const signedOutEnv = pushEnv({ sessionAddress: null });
  let keel = queuedState(signedOutEnv);
  assert.equal(keel.target?.messageId, VALID_MID);
  assert.equal(keel.address, null);

  // Repeated failed login attempts only re-sync the same environment.
  for (let attempt = 0; attempt < 3; attempt++) {
    keel = syncPushTargetEnvironment(keel, signedOutEnv);
    assert.equal(keel.target?.messageId, VALID_MID);
  }

  // Login succeeds: the address is adopted without clearing the target.
  keel = syncPushTargetEnvironment(keel, pushEnv({ sessionAddress: "kl1alice" }));
  assert.equal(keel.target?.messageId, VALID_MID);
  assert.equal(keel.address, "kl1alice");

  const target = keel.target!;
  let tabs = syncPushLookupTarget(initialPushLookupState(), target.nonce);
  const started = startPushLookup(tabs, {
    target,
    ready: true,
    vaultInteractive: true,
    lookupAvailable: true,
    now: 3_000,
  });
  assert.equal(started.action.kind, "lookup");
  if (started.action.kind !== "lookup") return;
  tabs = started.state;
  const resolved = resolvePushLookup(tabs, {
    nonce: started.action.nonce,
    epoch: started.action.epoch,
    response: { address: "kl1peer", relation: "accepted" },
    failed: false,
    activeTargetNonce: target.nonce,
    vaultInteractive: true,
    now: 3_001,
  });
  assert.equal(resolved.action.kind, "open");
  if (resolved.action.kind !== "open") return;
  assert.equal(resolved.action.messageId, VALID_MID);
  keel = handlePushTargetHandled(keel, target.nonce);
  assert.equal(keel.target, null);
});

test("KeelApp wires the pure push target lifecycle and clears on every security boundary", () => {
  const keel = source("../src/KeelApp.tsx");
  assert.match(
    keel,
    /return core\.subscribeUiEvent\("push-wake", \(payload\) => \{\s*queuePendingPushTarget\(payload\);\s*\}\);/,
  );
  const queueStart = keel.indexOf("const queuePendingPushTarget = useCallback");
  assert.ok(queueStart > 0);
  const queueBlock = keel.slice(
    queueStart,
    keel.indexOf("[applyPushTargetState],", queueStart),
  );
  assert.match(
    queueBlock,
    /enqueuePushTarget\(pushTargetStateRef\.current, \{\s*payload,\s*now: Date\.now\(\),\s*env: \{\s*\.\.\.env,\s*sessionInvalidated: env\.sessionInvalidated \|\| isSessionInvalidated\(\),\s*\},\s*\}\)/,
  );
  assert.ok(!queueBlock.includes("console."));
  assert.ok(!queueBlock.includes("localStorage"));
  assert.ok(!queueBlock.includes("sessionStorage"));

  const handledStart = keel.indexOf("const handlePendingPushTargetHandled = useCallback");
  const handledEnd = keel.indexOf("[applyPushTargetState],", handledStart);
  assert.match(
    keel.slice(handledStart, handledEnd),
    /handlePushTargetHandled\(pushTargetStateRef\.current, nonce\)/,
  );
  const clearStart = keel.indexOf("const clearPendingPushTarget = useCallback");
  assert.match(
    keel.slice(clearStart, keel.indexOf("[applyPushTargetState],", clearStart)),
    /clearPushTargetState\(pushTargetStateRef\.current\)/,
  );

  // Environment sync handles gates, address changes and relock in pure logic.
  assert.match(
    keel,
    /syncPushTargetEnvironment\(pushTargetStateRef\.current, pushTargetEnv\)/,
  );
  assert.match(
    keel,
    /locked: pushTargetVaultLocked,\s*deleteGateBlocking: deleteGateStateBlocking,\s*termsStale: pushTargetTermsStale,\s*sessionInvalidated,\s*vaultUninitialized: vaultUi\.vault === "uninitialized",\s*sessionAddress: sessionView\.address \|\| null,/,
  );
  assert.ok(
    !keel.includes("PUSH_TARGET_TTL_MS"),
    "KeelApp no longer owns a competing TTL timer",
  );
  assert.ok(!keel.includes("isPendingPushTargetExpired"));

  // Terminal ws-status, locks, session logout, invalidation cleanup.
  const wsStart = keel.indexOf('core.subscribeUiEvent("ws-status", (payload) => {');
  const wsEnd = keel.indexOf('core.subscribeUiEvent("app-locked"', wsStart);
  assert.match(
    keel.slice(wsStart, wsEnd),
    /clearSessionView\(\);\s*clearPendingPushTarget\(\);/,
  );
  const lockedStart = keel.indexOf('core.subscribeUiEvent("app-locked", (payload) => {');
  const lockedEnd = keel.indexOf('core.subscribeUiEvent("soft-locked"', lockedStart);
  assert.match(
    keel.slice(lockedStart, lockedEnd),
    /applyPushTargetState\(lockPushTargetState\(pushTargetStateRef\.current\)\);/,
  );
  const softStart = keel.indexOf('core.subscribeUiEvent("soft-locked", () => {');
  const softEnd = keel.indexOf('core.subscribeUiEvent("session-updated"', softStart);
  assert.match(
    keel.slice(softStart, softEnd),
    /applyPushTargetState\(lockPushTargetState\(pushTargetStateRef\.current\)\);/,
  );
  const sessionStart = keel.indexOf('core.subscribeUiEvent("session-updated", (payload)');
  const sessionEnd = keel.indexOf('core.subscribeUiEvent("bio-invalidated"', sessionStart);
  assert.match(
    keel.slice(sessionStart, sessionEnd),
    /if \(!payload\.loggedIn\) \{[\s\S]*?clearPendingPushTarget\(\);/,
  );
  const invalidatedCleanup = keel.slice(
    keel.indexOf("// A terminal session end closes every root overlay"),
    keel.indexOf("useEffect(() => () => stopScan(), [stopScan]);"),
  );
  assert.match(invalidatedCleanup, /clearPendingPushTarget\(\);/);

  // Erase, duress wipe, manual lock.
  const reset = keel.slice(
    keel.indexOf("function resetAfterErase() {"),
    keel.indexOf("return (", keel.indexOf("function resetAfterErase() {")),
  );
  assert.match(reset, /clearPendingPushTarget\(\);/);
  const duress = keel.slice(
    keel.indexOf("onResetToOnboarding={() => {"),
    keel.indexOf("onLockRetried", keel.indexOf("onResetToOnboarding={() => {")),
  );
  assert.match(duress, /clearPendingPushTarget\(\);/);
  assert.match(
    keel,
    /onLocked=\{\(\) => \{\s*clearPendingPushTarget\(\);\s*dispatch\(\{ type: "lock-self", reason: "manual", failed: false \}\);\s*\}\}/,
  );
  assert.match(
    keel,
    /pendingPushTarget=\{pendingPushTarget\}\s*onPendingPushTargetHandled=\{handlePendingPushTargetHandled\}\s*onAuthFailed=\{clearPendingPushTarget\}/,
  );
  const chatsScreen = source("../src/ChatsScreen.tsx");
  assert.match(chatsScreen, /onAuthFailed\?: \(\) => void;/);
  assert.equal(
    (chatsScreen.match(/onAuthFailedRef\.current\?\.\(\);/g) ?? []).length,
    3,
    "AUTH_FAILED paths in refreshList and bootstrap drop the target",
  );
});

test("push routing sources never log message ids or payloads", () => {
  for (const name of [
    "KeelApp.tsx",
    "AppTabs.tsx",
    "pushTarget.ts",
    "devCoreClient.ts",
  ]) {
    const text = source(`../src/${name}`);
    assert.ok(
      !/console\.(log|debug|info|warn|error)\([^)]*(payload|messageId)/.test(text),
      `${name} must not log push payloads or message ids`,
    );
  }
});

test("devCoreClient accepts only contract-shaped push-wake payloads", () => {
  const target = new EventTarget();
  const holder = globalThis as unknown as { window?: unknown };
  const previousWindow = holder.window;
  holder.window = target;
  const core = createDevCoreClient();
  try {
    const received: unknown[] = [];
    core.subscribeUiEvent("push-wake", (payload) => {
      received.push(payload);
    });
    const send = (payload: unknown) => {
      target.dispatchEvent(
        new CustomEvent("keel:dev-event", {
          detail: { name: "push-wake", payload },
        }),
      );
    };
    send({});
    send({ messageId: VALID_MID });
    send({ messageId: OTHER_MID });
    send({ messageId: "short" });
    send({ messageId: "A".repeat(22) + "/" });
    send({ messageId: 42 });
    send({ messageId: undefined });
    send({ messageId: VALID_MID, extra: true });
    send({ extra: true });
    send({ extra: true, messageId: VALID_MID });
    send(null);
    send([]);
    assert.deepEqual(received, [
      {},
      { messageId: VALID_MID },
      { messageId: OTHER_MID },
    ]);
  } finally {
    core.dispose();
    if (previousWindow === undefined) {
      delete holder.window;
    } else {
      holder.window = previousWindow;
    }
  }
});

test("devCoreClient messagePeerGet mirrors unlock, validation and unknown-id fallback", async () => {
  const core = createDevCoreClient();
  try {
    await assert.rejects(
      core.messagePeerGet({ messageId: VALID_MID }),
      (failure) => (failure as { code?: string }).code === "VAULT_LOCKED",
    );
    await core.vaultImport({ words: WORDS, password: "devpass123" });
    await assert.rejects(
      core.messagePeerGet({ messageId: "not-valid" }),
      (failure) => (failure as { code?: string }).code === "INVALID_INPUT",
    );
    assert.deepEqual(await core.messagePeerGet({ messageId: VALID_MID }), {});
  } finally {
    core.dispose();
  }
});
