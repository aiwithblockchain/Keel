import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { AppState, MembershipStatus } from "@keel/contracts";

import {
  MEMBERSHIP_OFFLINE_GRACE_MS,
  MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS,
  MEMBERSHIP_REFRESH_BACKOFF_MS,
  MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
  MEMBERSHIP_REFRESH_TICK_MS,
  MembershipStore,
  createMembershipStore,
  gateMediaSend,
  mediaGateDecision,
  membershipEnforced,
  membershipPhase,
  membershipPlanForArrow,
  membershipRefreshFailed,
  preGateRefresh,
  refreshMembership,
  shouldPokeMembershipSession,
  shouldRefreshOnForeground,
  startMembershipRefreshLoop,
  syncMembershipSession,
} from "../src/membershipState.ts";
import {
  MEMBERSHIP_STRINGS,
  membershipErrorStrings,
  membershipStrings,
} from "../src/membershipI18n.ts";

function status(overrides: Partial<MembershipStatus> = {}): MembershipStatus {
  return { active: true, until: 0, tier: "annual", source: "ios", ...overrides };
}

function seeded(store: MembershipStore, until: number, checkedAt = 1_000) {
  store.apply(status({ until }), checkedAt);
}

/** Counts reads and replays one canned answer per call (reject when absent). */
function spyCore(answers: Array<MembershipStatus | "reject">) {
  let calls = 0;
  return {
    calls: () => calls,
    membershipStatus: () => {
      const next: MembershipStatus | "reject" | undefined =
        answers[Math.min(calls, answers.length - 1)];
      calls += 1;
      return next === undefined || next === "reject"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(next);
    },
  };
}

test("the media gate never reads off iOS", async () => {
  const store = createMembershipStore();
  store.apply(status({ until: 1, enforced: true }), 0);
  const core = spyCore([status({ enforced: true })]);

  for (const platform of ["android", "macos", "windows"] as const) {
    assert.equal(await gateMediaSend({ store, core, platform }), "allow");
  }
  assert.equal(core.calls(), 0);
});

test("iOS blocks an expired cache only while the server enforces", async () => {
  const now = Date.now();
  const enforced = createMembershipStore();
  enforced.apply(status({ until: now - 1, enforced: true }), now);
  const quiet = spyCore([]);
  assert.equal(
    await gateMediaSend({ store: enforced, core: quiet, platform: "ios" }),
    "block",
  );
  assert.equal(quiet.calls(), 0, "an expired enforced cache skips the network");

  // Without `enforced` (old server / kill switch closed) the same expired
  // cache passes; a stale one refreshes and its result never blocks.
  const relaxed = createMembershipStore();
  relaxed.apply(
    status({ until: now - 1 }),
    now - MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
  );
  const relaxedCore = spyCore([status({ until: now - 1 })]);
  assert.equal(
    await gateMediaSend({ store: relaxed, core: relaxedCore, platform: "ios" }),
    "allow",
  );
  assert.equal(relaxedCore.calls(), 1);
});

test("the gate falls back to the cache when the pre-gate read fails", async () => {
  const now = Date.now();
  const store = createMembershipStore();
  store.apply(
    status({ until: now + 60_000, enforced: true }),
    now - MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
  );
  const core = spyCore(["reject"]);
  assert.equal(
    await gateMediaSend({ store, core, platform: "ios" }),
    "allow",
    "an active cache survives a failed refresh",
  );
  assert.equal(core.calls(), 1, "a stale cache does refresh before deciding");
});

test("a fresh iOS cache answers the gate without a network read", async () => {
  const now = Date.now();
  const store = createMembershipStore();
  store.apply(status({ until: now + 60_000, enforced: true }), now);
  const core = spyCore([status({ until: now - 1, enforced: true })]);
  assert.equal(
    await gateMediaSend({ store, core, platform: "ios" }),
    "allow",
  );
  assert.equal(
    core.calls(),
    0,
    "the entry gate must not wait out a network read on a fresh cache",
  );
});

test("unknown passes, and the refreshed answer decides", async () => {
  const now = Date.now();

  // Unknown refreshes into an expired enforced answer → block.
  const blocked = createMembershipStore();
  const expiredCore = spyCore([status({ until: now - 1, enforced: true })]);
  assert.equal(
    await gateMediaSend({ store: blocked, core: expiredCore, platform: "ios" }),
    "block",
  );

  // Unknown with a failed refresh stays unknown → pass, server decides.
  const open = createMembershipStore();
  const offline = spyCore(["reject"]);
  assert.equal(
    await gateMediaSend({ store: open, core: offline, platform: "ios" }),
    "allow",
  );
});

test("switching accounts clears the enforced flag with the cache", () => {
  const store = createMembershipStore();
  store.switchAccount("kl1accounta");
  store.apply(status({ until: Date.now() + 60_000, enforced: true }), 0);
  assert.equal(membershipEnforced(store), true);

  store.switchAccount("kl1accountb");
  assert.equal(store.getSnapshot(), null);
  assert.equal(membershipEnforced(store), false);
});

test("phase is unknown without a cache, active strictly after until", () => {
  const store = createMembershipStore();
  assert.equal(store.phase(5_000), "unknown");

  seeded(store, 10_000, 1_000);
  assert.equal(store.phase(9_999), "active");
  // Strict comparison: the exact expiry instant already reads expired.
  assert.equal(store.phase(10_000), "expired");
  assert.equal(store.phase(20_000), "expired");
});

test("an explicit no-membership row reads expired, not unknown", () => {
  const store = createMembershipStore();
  store.apply(status({ active: false, until: 0, tier: "", source: "" }), 1_000);
  assert.equal(store.phase(1_000), "expired");
});

test("offline grace stays zero and the refresh constants keep their values", () => {
  assert.equal(MEMBERSHIP_OFFLINE_GRACE_MS, 0);
  assert.equal(MEMBERSHIP_REFRESH_MIN_INTERVAL_MS, 60_000);
  assert.equal(MEMBERSHIP_REFRESH_TICK_MS, 300_000);
  assert.equal(MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS, 3_000);
  assert.deepEqual([...MEMBERSHIP_REFRESH_BACKOFF_MS], [
    30_000, 60_000, 120_000, 300_000,
  ]);
});

test("only iOS blocks, and only on a definitively expired cache", () => {
  assert.equal(mediaGateDecision("ios", "expired"), "block");
  assert.equal(mediaGateDecision("ios", "active"), "allow");
  assert.equal(mediaGateDecision("ios", "unknown"), "allow");
  for (const platform of ["android", "macos", "windows"] as const) {
    assert.equal(mediaGateDecision(platform, "expired"), "allow");
  }
});

test("refresh failures back off 30/60/120/300 and cap at 300", () => {
  const store = createMembershipStore();
  assert.equal(store.retryDelayMs(), 0);
  assert.equal(store.noteFailure(), 30_000);
  assert.equal(store.noteFailure(), 60_000);
  assert.equal(store.noteFailure(), 120_000);
  assert.equal(store.noteFailure(), 300_000);
  assert.equal(store.noteFailure(), 300_000);

  // A successful read clears the streak.
  seeded(store, 99_999);
  assert.equal(store.retryDelayMs(), 0);
  assert.equal(store.noteFailure(), 30_000);
});

test("foreground refresh skips a read fresher than the minimum interval", () => {
  const store = createMembershipStore();
  assert.equal(shouldRefreshOnForeground(store, 1_000), true);

  seeded(store, 99_999, 1_000);
  assert.equal(shouldRefreshOnForeground(store, 1_000 + 59_999), false);
  assert.equal(shouldRefreshOnForeground(store, 1_000 + 60_000), true);
});

test("a failed refresh keeps the cached answer and counts the failure", async () => {
  const store = createMembershipStore();
  seeded(store, 50_000, 1_000);

  const offline = {
    membershipStatus: () => Promise.reject(new Error("offline")),
  };
  const phase = await refreshMembership(store, offline, 2_000);
  assert.equal(phase, "active");
  assert.equal(store.retryDelayMs(), 30_000);

  const online = {
    membershipStatus: () => Promise.resolve(status({ until: 80_000 })),
  };
  const next = await refreshMembership(store, online, 3_000);
  assert.equal(next, "active");
  assert.equal(store.getSnapshot()?.checkedAt, 3_000);
  assert.equal(store.retryDelayMs(), 0);
});

test("a core without membership commands leaves the phase unchanged", async () => {
  const store = createMembershipStore();
  seeded(store, 50_000, 1_000);
  assert.equal(await refreshMembership(store, {}, 2_000), "active");

  const bare = createMembershipStore();
  assert.equal(await refreshMembership(bare, {}, 2_000), "unknown");
});

test("a missing membership adapter counts as a failed first read and offers retry", async () => {
  const store = createMembershipStore();
  assert.equal(membershipRefreshFailed(store), false);
  assert.equal(await refreshMembership(store, {}, 2_000), "unknown");
  assert.equal(store.getSnapshot(), null, "no snapshot is fabricated");
  assert.equal(store.retryDelayMs(), 30_000);
  assert.equal(membershipRefreshFailed(store), true);

  // With a cached answer the missing adapter still leaves the cache intact.
  const seededStore = createMembershipStore();
  seeded(seededStore, 50_000, 1_000);
  assert.equal(await refreshMembership(seededStore, {}, 2_000), "active");
  assert.equal(membershipRefreshFailed(seededStore), false);
});

test("membership copy covers both locales with no empty or missing keys", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());

  for (const catalog of [en, zh]) {
    for (const [key, value] of Object.entries(catalog)) {
      if (typeof value === "string") {
        assert.ok(value.trim().length > 0, `${key} must not be empty`);
      } else {
        assert.equal(typeof value, "function", `${key} must be a string or fn`);
        assert.ok(
          String((value as (input: string) => string)("x")).length > 0,
          `${key} must render something`,
        );
      }
    }
  }

  assert.equal(membershipStrings("zh-CN"), zh);
  assert.equal(membershipStrings(undefined), en);
  assert.equal(membershipStrings("fr-FR"), en);
});

test("clear() drops the cache but keeps subscribers", () => {
  const store = createMembershipStore();
  let emitted = 0;
  store.subscribe(() => {
    emitted += 1;
  });
  store.apply(status({ until: Date.now() + 60_000 }), 1_000);
  assert.equal(emitted, 1);
  assert.equal(store.phase(Date.now()), "active");

  store.clear();
  assert.equal(emitted, 2);
  assert.equal(store.getSnapshot(), null);
  assert.equal(store.phase(Date.now()), "unknown");
  assert.equal(store.retryDelayMs(), 0);
});

test("a hard lock resets the address to \"\" and drops the cache", () => {
  const store = createMembershipStore();
  store.switchAccount("kl1accounta");
  seeded(store, Date.now() + 60_000, Date.now());
  assert.equal(store.phase(Date.now()), "active");

  // clearSessionView() resets the session address to "" on a hard lock; the
  // same switch path clears, and the phase stays unknown until the next read.
  store.switchAccount("");
  assert.equal(store.getSnapshot(), null);
  assert.equal(store.phase(Date.now()), "unknown");
});

test("a refresh that crosses an account switch never lands", async () => {
  const store = createMembershipStore();
  store.switchAccount("kl1accounta");
  seeded(store, Date.now() + 60_000, Date.now());

  let release: ((status: MembershipStatus) => void) | undefined;
  const slow = {
    membershipStatus: () =>
      new Promise<MembershipStatus>((resolve) => {
        release = resolve;
      }),
  };
  const pending = refreshMembership(store, slow);
  store.switchAccount("kl1accountb");
  release?.(status({ until: Date.now() + 60_000 }));
  await pending;
  assert.equal(store.getSnapshot(), null);
  assert.equal(store.retryDelayMs(), 0);

  // A failure from the stale read must not add backoff either.
  let fail: ((error: Error) => void) | undefined;
  const failing = {
    membershipStatus: () =>
      new Promise<MembershipStatus>((_, reject) => {
        fail = reject;
      }),
  };
  const pendingFail = refreshMembership(store, failing);
  store.switchAccount("kl1accounta");
  fail?.(new Error("offline"));
  await pendingFail;
  assert.equal(store.retryDelayMs(), 0);
});

test("preGateRefresh times out on the cache and a late success still lands", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = createMembershipStore();
  const cachedUntil = Date.now() + 600_000;
  seeded(store, cachedUntil, Date.now());

  let release: ((status: MembershipStatus) => void) | undefined;
  const slow = {
    membershipStatus: () =>
      new Promise<MembershipStatus>((resolve) => {
        release = resolve;
      }),
  };

  const gate = preGateRefresh(store, slow);
  t.mock.timers.tick(MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS);
  assert.equal(await gate, "active");
  assert.equal(store.getSnapshot()?.status.until, cachedUntil);

  // The timed-out read still lands in the cache once it resolves.
  release?.(status({ until: cachedUntil + 1_000 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.getSnapshot()?.status.until, cachedUntil + 1_000);
  t.mock.timers.reset();
});

/** Minimal app-state bus; the loop subscribes exactly as the hosts do. */
function fakeAppState() {
  const listeners = new Set<(state: AppState) => void>();
  return {
    subscribe: (listener: (state: AppState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (state: AppState) => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    size: () => listeners.size,
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("the refresh loop reads on activation and ticks only in the foreground", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const store = createMembershipStore();
  const core = spyCore([status({ until: 2_000_000 })]);
  const bus = fakeAppState();
  const loop = startMembershipRefreshLoop({
    store,
    core,
    subscribeAppState: bus.subscribe,
    now: () => clock,
  });
  await flush();
  assert.equal(core.calls(), 1, "mounting reads once");

  bus.emit("active");
  await flush();
  assert.equal(core.calls(), 1, "a fresh cache skips the activation pass");

  clock += MEMBERSHIP_REFRESH_TICK_MS;
  t.mock.timers.tick(MEMBERSHIP_REFRESH_TICK_MS);
  await flush();
  assert.equal(core.calls(), 2, "the foreground timer refreshes when due");

  bus.emit("background");
  clock += MEMBERSHIP_REFRESH_TICK_MS;
  t.mock.timers.tick(MEMBERSHIP_REFRESH_TICK_MS);
  await flush();
  assert.equal(core.calls(), 2, "the timer stops in the background");

  bus.emit("active");
  await flush();
  assert.equal(core.calls(), 3, "returning to the foreground reads again");

  loop.stop();
  assert.equal(bus.size(), 0, "stop unsubscribes from app state");
  t.mock.timers.reset();
});

test("a failed refresh backs off before the loop tries again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const store = createMembershipStore();
  const core = spyCore(["reject", status({ until: 2_000_000 })]);
  const loop = startMembershipRefreshLoop({
    store,
    core,
    subscribeAppState: fakeAppState().subscribe,
    now: () => clock,
  });
  await flush();
  assert.equal(core.calls(), 1);
  assert.equal(store.retryDelayMs(), MEMBERSHIP_REFRESH_BACKOFF_MS[0]);

  clock += MEMBERSHIP_REFRESH_BACKOFF_MS[0] - 1;
  loop.poke();
  await flush();
  assert.equal(core.calls(), 1, "the backoff window holds the next read");

  clock += 1;
  loop.poke();
  await flush();
  assert.equal(core.calls(), 2, "the loop retries once the backoff elapses");
  assert.equal(store.phase(clock), "active");
  loop.stop();
  t.mock.timers.reset();
});

test("a background poke is a no-op and activation resumes reads", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const clock = 1_000_000;
  const store = createMembershipStore();
  const core = spyCore([status({ until: 2_000_000 })]);
  const bus = fakeAppState();
  let appState: AppState = "background";
  const loop = startMembershipRefreshLoop({
    store,
    core,
    subscribeAppState: bus.subscribe,
    getAppState: () => appState,
    now: () => clock,
  });
  await flush();
  assert.equal(core.calls(), 0, "a background mount stays idle");

  loop.poke();
  await flush();
  assert.equal(core.calls(), 0, "a background poke never reads");
  assert.equal(store.retryDelayMs(), 0, "a background poke records no backoff");

  appState = "active";
  bus.emit("active");
  await flush();
  assert.equal(core.calls(), 1, "activation reads normally");
  assert.equal(store.phase(clock), "active");

  appState = "background";
  bus.emit("background");
  loop.poke();
  await flush();
  assert.equal(core.calls(), 1, "poking after backgrounding stays quiet");
  loop.stop();
  t.mock.timers.reset();
});

test("logged-out session sync clears the cache, epoch and backoff with a stale address", () => {
  const store = createMembershipStore();
  store.switchAccount("kl1accounta");
  seeded(store, Date.now() + 60_000);
  store.noteFailure();
  assert.equal(store.retryDelayMs(), 30_000);
  const epoch = store.epoch;

  syncMembershipSession(store, { loggedIn: false, address: "kl1accounta" });
  assert.equal(store.getSnapshot(), null);
  assert.equal(store.retryDelayMs(), 0);
  assert.equal(store.epoch, epoch + 1);
});

test("same-address re-login after logout clears backoff and pokes an immediate read", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const clock = 1_000_000;
  const store = createMembershipStore();
  syncMembershipSession(store, { loggedIn: true, address: "kl1accounta" });
  const core = spyCore(["reject", status({ until: 2_000_000 })]);
  const loop = startMembershipRefreshLoop({
    store,
    core,
    subscribeAppState: fakeAppState().subscribe,
    getAppState: () => "active",
    now: () => clock,
  });
  await flush();
  assert.equal(core.calls(), 1);
  assert.equal(store.retryDelayMs(), 30_000);

  // Logout with the stale address clears the snapshot, backoff and tracked
  // address; re-login to A switches again and the cleared backoff allows an
  // immediate poke.
  syncMembershipSession(store, { loggedIn: false, address: "kl1accounta" });
  assert.equal(store.getSnapshot(), null);
  assert.equal(store.retryDelayMs(), 0);
  syncMembershipSession(store, { loggedIn: true, address: "kl1accounta" });
  loop.poke();
  await flush();
  assert.equal(
    core.calls(),
    2,
    "the same-address re-login reads immediately after the logout clear",
  );
  assert.equal(store.phase(clock), "active");
  loop.stop();
  t.mock.timers.reset();
});

test("a failed lock-screen read does not block the same-address unlock poke", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const clock = 1_000_000;
  const store = createMembershipStore();
  syncMembershipSession(store, { loggedIn: true, address: "kl1accounta" });
  const core = spyCore(["reject", "reject", status({ until: 2_000_000 })]);
  const loop = startMembershipRefreshLoop({
    store,
    core,
    subscribeAppState: fakeAppState().subscribe,
    getAppState: () => "active",
    now: () => clock,
  });
  await flush();
  assert.equal(core.calls(), 1);
  assert.equal(store.retryDelayMs(), 30_000);

  // Hard lock: the logged-out view clears the cache and forgets the tracked
  // address. While still locked, one active foreground pass fails and records
  // a fresh 30s backoff.
  syncMembershipSession(store, { loggedIn: false, address: "kl1accounta" });
  assert.equal(store.retryDelayMs(), 0);
  loop.poke();
  await flush();
  assert.equal(core.calls(), 2);
  assert.equal(store.retryDelayMs(), 30_000);

  // Unlock within that 30s window returns to the same address A. The switch
  // clears the lock-screen backoff so the unlock poke reads immediately.
  syncMembershipSession(store, { loggedIn: true, address: "kl1accounta" });
  assert.equal(store.retryDelayMs(), 0);
  loop.poke();
  await flush();
  assert.equal(
    core.calls(),
    3,
    "the unlock poke is not blocked by the lock-screen backoff",
  );
  assert.equal(store.phase(clock), "active");
  loop.stop();
  t.mock.timers.reset();
});

test("a locked mount backoff is cleared by switchAccount and an immediate poke reads", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const clock = 1_000_000;
  const store = createMembershipStore();
  const core = spyCore(["reject", status({ until: 2_000_000 })]);
  const loop = startMembershipRefreshLoop({
    store,
    core,
    subscribeAppState: fakeAppState().subscribe,
    now: () => clock,
  });
  await flush();
  assert.equal(core.calls(), 1);
  assert.equal(store.retryDelayMs(), MEMBERSHIP_REFRESH_BACKOFF_MS[0]);

  // Unlock/auto-login delivers a logged-in non-empty session view. The
  // address switch resets the failure streak before the loop is poked.
  store.switchAccount("kl1accounta");
  loop.poke();
  await flush();
  assert.equal(
    core.calls(),
    2,
    "the unlock poke reads immediately without waiting for the 30s backoff",
  );
  assert.equal(store.phase(clock), "active");
  loop.stop();
  t.mock.timers.reset();
});

test("only a logged-in non-empty session view pokes membership", () => {
  assert.equal(
    shouldPokeMembershipSession({ loggedIn: true, address: "kl1accounta" }),
    true,
  );
  assert.equal(
    shouldPokeMembershipSession({ loggedIn: true, address: "" }),
    false,
  );
  assert.equal(
    shouldPokeMembershipSession({ loggedIn: false, address: "kl1accounta" }),
    false,
  );
  assert.equal(
    shouldPokeMembershipSession({ loggedIn: false, address: "" }),
    false,
  );

  // Logout/hard lock resets the session address to "" and clears both the
  // cached snapshot and any failure backoff.
  const store = createMembershipStore();
  store.switchAccount("kl1accounta");
  seeded(store, Date.now() + 60_000);
  store.noteFailure();
  assert.equal(store.retryDelayMs(), 30_000);
  store.switchAccount("");
  assert.equal(store.getSnapshot(), null);
  assert.equal(store.retryDelayMs(), 0);
});

test("switching accounts clears, pokes the loop and discards the old read", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 1_000_000;
  const store = createMembershipStore();
  store.switchAccount("kl1accounta");
  const pending: Array<(status: MembershipStatus) => void> = [];
  const core = {
    membershipStatus: () =>
      new Promise<MembershipStatus>((resolve) => {
        pending.push(resolve);
      }),
  };
  const loop = startMembershipRefreshLoop({
    store,
    core,
    subscribeAppState: fakeAppState().subscribe,
    now: () => clock,
  });
  await flush();
  assert.equal(pending.length, 1, "the mount read for account A is in flight");

  store.switchAccount("kl1accountb");
  assert.equal(store.getSnapshot(), null, "B starts from a clean cache");
  loop.poke();
  await flush();
  assert.equal(pending.length, 2, "B is read immediately after the switch");

  const bUntil = clock + 600_000;
  const aUntil = clock + 100_000;
  pending[1](status({ until: bUntil }));
  await flush();
  assert.equal(store.getSnapshot()?.status.until, bUntil);
  pending[0](status({ until: aUntil }));
  await flush();
  assert.equal(
    store.getSnapshot()?.status.until,
    bUntil,
    "A's late answer must not overwrite B",
  );
  loop.stop();
  t.mock.timers.reset();
});

test("only successful reads notify subscribers", async () => {
  const store = createMembershipStore();
  let emitted = 0;
  store.subscribe(() => {
    emitted += 1;
  });

  const offline = {
    membershipStatus: () => Promise.reject(new Error("offline")),
  };
  await refreshMembership(store, offline, 1_000);
  assert.equal(emitted, 0);

  const online = {
    membershipStatus: () => Promise.resolve(status({ until: 9_999 })),
  };
  await refreshMembership(store, online, 2_000);
  assert.equal(emitted, 1);
});

test("error codes map to their localized membership copy", () => {
  assert.equal(
    membershipErrorStrings("MEMBERSHIP_CONFLICT"),
    MEMBERSHIP_STRINGS.en.errorConflict,
  );
  assert.equal(
    membershipErrorStrings("APPSTORE_UNAVAILABLE"),
    MEMBERSHIP_STRINGS.en.errorUnavailable,
  );
  assert.equal(
    membershipErrorStrings("INTERNAL"),
    MEMBERSHIP_STRINGS.en.errorGeneric,
  );
  assert.equal(
    membershipErrorStrings("mystery"),
    MEMBERSHIP_STRINGS.en.errorGeneric,
  );
  assert.equal(
    membershipErrorStrings(undefined),
    MEMBERSHIP_STRINGS.en.errorGeneric,
  );
  assert.equal(
    membershipErrorStrings(null, "zh-Hans"),
    MEMBERSHIP_STRINGS["zh-Hans"].errorGeneric,
  );
  assert.equal(
    membershipErrorStrings("MEMBERSHIP_CONFLICT", "zh-CN"),
    MEMBERSHIP_STRINGS["zh-Hans"].errorConflict,
  );
});

test("membershipPhase handles a null snapshot directly", () => {
  assert.equal(membershipPhase(null, 1), "unknown");
  assert.equal(
    membershipPhase({ status: status({ until: 2 }), checkedAt: 1 }, 1),
    "active",
  );
});

test("switching accounts drops the cached entitlement", () => {
  const store = createMembershipStore();
  store.switchAccount("kl1accounta");
  seeded(store, 99_999, 1_000);
  assert.equal(store.phase(2_000), "active");

  // Account B must start from unknown, never from A's entitlement.
  store.switchAccount("kl1accountb");
  assert.equal(store.phase(2_000), "unknown");

  // Re-selecting the same address keeps the cache.
  seeded(store, 99_999, 1_000);
  store.switchAccount("kl1accountb");
  assert.equal(store.phase(2_000), "active");

  // Logout resets the address to ""; that is another change and clears.
  store.switchAccount("");
  assert.equal(store.phase(2_000), "unknown");
});

const coreProvider = readFileSync(
  new URL("../src/CoreProvider.tsx", import.meta.url),
  "utf8",
);
const membershipSource = readFileSync(
  new URL("../src/membershipState.ts", import.meta.url),
  "utf8",
);
const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const paywallSource = readFileSync(
  new URL("../src/MembershipPaywall.tsx", import.meta.url),
  "utf8",
);

/** The text between two anchors; both must exist. */
function sliceBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `missing anchor: ${start}`);
  const to = text.indexOf(end, from);
  assert.notEqual(to, -1, `missing anchor after ${start}: ${end}`);
  return text.slice(from, to);
}

// H1 shape contract: the shared store clears on an address change, and the
// provider is the single place that feeds it the session address. KeelApp is
// not involved, so a later edit there cannot break the isolation.
test("CoreProvider syncs the session view into the membership store", () => {
  assert.match(
    coreProvider,
    /useMembership\(\)|createMembershipStore\(\)/,
    "the provider owns the shared membership store",
  );
  assert.match(
    coreProvider,
    /const view = getSessionView\(\);\s*syncMembershipSession\(membership, view\);/,
    "the initial session view is synced into the store",
  );
  assert.match(
    coreProvider,
    /subscribeSessionView\(/,
    "address changes are subscribed, not polled",
  );
  assert.match(membershipSource, /export function syncMembershipSession\(/);
  assert.match(
    membershipSource,
    /if \(!view\.loggedIn\) \{\s*store\.clear\(\);\s*\} else \{\s*store\.switchAccount\(view\.address\);\s*\}/,
    "logged-out views clear (not just switchAccount), signed-in views switch",
  );
});

test("CoreProvider runs the foreground membership refresh loop", () => {
  assert.match(
    coreProvider,
    /startMembershipRefreshLoop\(/,
    "the provider is the loop's runtime consumer",
  );
  assert.match(
    coreProvider,
    /platform\.subscribeAppState\(/,
    "the loop follows the host app-state subscription",
  );
  assert.match(
    coreProvider,
    /getAppState: \(\) => platform\.getAppState\(\),/,
    "the loop reads the host's current app state for its active guard",
  );
  assert.match(
    coreProvider,
    /usePlatform\(\)/,
    "the provider reads the adapter from PlatformProvider, not KeelApp",
  );
  assert.match(
    membershipSource,
    /getAppState\?: \(\) => AppState;/,
    "the loop accepts an optional app-state getter",
  );
  assert.match(
    membershipSource,
    /let active = input\.getAppState \? input\.getAppState\(\) === "active" : true;/,
  );
  assert.match(membershipSource, /if \(stopped \|\| !active\) \{\s*return;\s*\}/);
});

test("CoreProvider pokes the loop only for a logged-in non-empty session", () => {
  const subscription = sliceBetween(
    coreProvider,
    "return subscribeSessionView(() => {",
    "});",
  );
  assert.match(subscription, /const next = getSessionView\(\);/);
  assert.match(subscription, /syncMembershipSession\(membership, next\);/);
  assert.ok(
    subscription.indexOf("syncMembershipSession(membership, next)") <
      subscription.indexOf("loopRef.current?.poke()"),
    "the session sync clears/updates the store before the poke",
  );
  assert.match(
    subscription,
    /if \(shouldPokeMembershipSession\(next\)\) \{\s*loopRef\.current\?\.poke\(\);\s*\}/,
    "the poke sits behind the loggedIn/non-empty-address guard",
  );
  assert.match(
    coreProvider,
    /const loopRef = useRef<\{ poke\(\): void \} \| null>\(null\);/,
  );
  const loopEffect = sliceBetween(
    coreProvider,
    "const loop = startMembershipRefreshLoop({",
    "}, [client, membership, platform]);",
  );
  const assign = loopEffect.indexOf("loopRef.current = loop;");
  const clear = loopEffect.indexOf("loopRef.current = null;");
  const stop = loopEffect.indexOf("loop.stop();");
  assert.notEqual(assign, -1, "loopRef is assigned after creating the loop");
  assert.ok(
    clear !== -1 && clear < stop,
    "cleanup clears loopRef before stopping the loop (StrictMode safe)",
  );
  assert.ok(assign < clear, "the assignment precedes cleanup");
  assert.match(
    membershipSource,
    /export function shouldPokeMembershipSession\(view: \{\s*loggedIn: boolean;\s*address: string;\s*\}\): boolean \{\s*return view\.loggedIn && view\.address !== "";\s*\}/,
  );
});

test("switchAccount clears only when the address actually changes", () => {
  const guard = membershipSource.indexOf("address === this.#address");
  assert.notEqual(guard, -1, "the address guard must stay in place");
  const clearCall = membershipSource.indexOf("this.clear()", guard);
  assert.notEqual(clearCall, -1, "a changed address clears the cache");
  const addressAfterClear = membershipSource.indexOf(
    "this.#address = address;",
    clearCall,
  );
  assert.ok(
    addressAfterClear > clearCall,
    "the new address is stored after clear() resets the tracker",
  );
});

// Ruling: the gate sits at the entry (before any system picker or the
// microphone) and is repeated before every enqueue as the fallback.
test("the gate runs before every enqueue and before any picker", () => {
  const startVoice = sliceBetween(
    chatScreen,
    "async function startVoice",
    "async function mediaGateAllows",
  );
  const voiceGate = startVoice.indexOf("mediaGateAllows()");
  assert.notEqual(voiceGate, -1, "startVoice is gated");
  assert.ok(
    voiceGate < startVoice.indexOf("startRecording()"),
    "a refused press never opens the microphone",
  );
  const voiceMounted = startVoice.indexOf("!mounted.current", voiceGate);
  assert.ok(
    voiceMounted !== -1 && voiceMounted < startVoice.indexOf("startRecording()"),
    "startVoice re-checks mount before opening the microphone",
  );

  const chooseSource = sliceBetween(
    chatScreen,
    "async function chooseSource",
    "function startDownload",
  );
  const entryGate = chooseSource.indexOf("mediaGateAllows()");
  assert.notEqual(entryGate, -1, "chooseSource is gated at entry");
  for (const opener of ["pickImages.call(", "session.pick("]) {
    const at = chooseSource.indexOf(opener);
    assert.notEqual(at, -1, `missing opener: ${opener}`);
    assert.ok(entryGate < at, `${opener} must come after the gate`);
  }
  assert.ok(
    entryGate < chooseSource.indexOf("enqueueImage("),
    "the batch gate precedes its enqueues",
  );
  const pickerMounted = chooseSource.indexOf("!mounted.current", entryGate);
  assert.ok(
    pickerMounted !== -1 &&
      pickerMounted < chooseSource.indexOf("pickImages.call("),
    "chooseSource re-checks mount before opening a picker",
  );

  const finishVoice = sliceBetween(
    chatScreen,
    "async function finishVoice",
    "function stopVoicePreview",
  );
  const finishGate = finishVoice.indexOf("mediaGateAllows()");
  assert.notEqual(finishGate, -1, "finishVoice keeps its fallback gate");
  assert.ok(
    finishGate < finishVoice.indexOf("enqueueVoice("),
    "a refused voice send must never enqueue",
  );

  const sendHeldVoice = sliceBetween(
    chatScreen,
    "async function sendHeldVoice",
    "async function sendImageDraft",
  );
  assert.ok(
    sendHeldVoice.indexOf("mediaGateAllows()") <
      sendHeldVoice.indexOf("enqueueVoice("),
    "resending a held clip re-runs the gate first",
  );

  const sendImage = sliceBetween(
    chatScreen,
    "async function sendImageDraft",
    "async function chooseSource",
  );
  assert.ok(
    sendImage.indexOf("mediaGateAllows()") <
      sendImage.indexOf("takeImageDraft()"),
    "a refused image send keeps the preview draft",
  );
  assert.ok(
    sendImage.indexOf("takeImageDraft()") < sendImage.indexOf("enqueueImage("),
    "the draft leaves the session only after the gate allows",
  );
});

// Ruling: iOS refusal opens the paywall; other platforms keep the notice.
test("a membership refusal branches by platform", () => {
  const handler = sliceBetween(
    chatScreen,
    "const handleMembershipRequired",
    "const membershipRequiredRef",
  );
  const iosAt = handler.indexOf('platform.kind === "ios"');
  const paywallAt = handler.indexOf("setPaywallOpen(true)");
  const noticeAt = handler.indexOf("setMembersOnly(true)");
  assert.notEqual(iosAt, -1, "the branch is on the platform");
  assert.ok(iosAt < paywallAt, "iOS opens the paywall");
  assert.ok(paywallAt < noticeAt, "everything else keeps the notice");
});

test("the notice and the paywall keep their platform conditions", () => {
  assert.match(
    chatScreen,
    /membersOnly && platform\.kind !== "ios"/,
    "the explanatory notice never shows on iOS",
  );
  assert.match(
    chatScreen,
    /<MembershipPaywall\s*\n?\s*platform=\{platform\.kind\}/,
    "the paywall receives the host platform",
  );
  assert.match(
    paywallSource,
    /const platformNote = membershipPlatformNote\(platform, t\);/,
    "the non-iOS note keys off platform, not canPurchase",
  );
  assert.match(
    paywallSource,
    /\{platformNote \? \(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\) : null\}/,
  );
  assert.doesNotMatch(
    paywallSource,
    /!canPurchase \? <p className="membership-note">/,
    "canPurchase must not decide the platform note",
  );
});

// S5: the paywall gates only the purchase. Restore purchases stays reachable
// (and honest about missing wiring) whether or not the host can sell yet.
test("the paywall gates only the purchase, never Restore", () => {
  assert.match(
    paywallSource,
    /upgrade: input\.canPurchase && input\.hasUpgrade/,
    "canPurchase gates the purchase only",
  );
  assert.match(
    paywallSource,
    /restore: true/,
    "Restore purchases is never hidden by canPurchase",
  );
  assert.doesNotMatch(
    paywallSource,
    /onManage|membershipManageUrl/,
    "the paywall leaves subscription management to Settings",
  );
  assert.doesNotMatch(
    paywallSource,
    /showRestore = canPurchase/,
    "the old one-gate shape is gone",
  );
  assert.match(
    paywallSource,
    /disabled=\{\s*busy \|\|\s*checking \|\|\s*offline \|\|\s*typeof onRestore !== "function"\s*\}/,
    "a missing restore adapter renders disabled, not missing",
  );
  assert.match(
    paywallSource,
    /\{!checking && typeof onRestore !== "function" \? \(\s*<p className="membership-note">\{t\.restoreUnavailable\}/,
    "the disabled Restore button explains itself",
  );
  assert.match(
    paywallSource,
    /\{checking \? \(\s*checkingFailed \? \([\s\S]*?\) : \(\s*<p className="membership-note" role="status">\s*\{t\.checkingStatus\}\s*<\/p>\s*\)\s*\) : \(/,
    "CHECKING explains why purchase and Restore are disabled",
  );
  assert.match(
    paywallSource,
    /\{offline \? \(\s*<p className="membership-note" role="status">\s*\{t\.offlineNote\}\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    paywallSource,
    /\{!canPurchase \? \(\s*<p className="membership-note" role="status">\s*\{t\.purchaseUnavailable\}\s*<\/p>\s*\) : null\}/,
  );
  // Closing returns focus to the control that opened the paywall; the opener
  // must be captured before useDialogFocus moves focus into the dialog.
  assert.match(paywallSource, /useLayoutEffect\(\(\) => \{/);
  assert.match(paywallSource, /const opener = document\.activeElement;/);
  assert.match(paywallSource, /opener !== document\.body/);
  assert.match(paywallSource, /opener !== document\.documentElement/);
  assert.match(paywallSource, /if \(opener instanceof HTMLElement && opener\.isConnected\) \{\s*opener\.focus\(\);/);
  const layoutAt = paywallSource.indexOf("useLayoutEffect(");
  const captureAt = paywallSource.indexOf("const opener = document.activeElement;");
  const dialogAt = paywallSource.indexOf("useDialogFocus(true, dialogRef, onClose)");
  assert.ok(layoutAt > 0 && captureAt > layoutAt && captureAt < dialogAt);
  assert.doesNotMatch(paywallSource, /const trigger = document\.activeElement;/);
});

test("membership copy includes checking failure and retry copy", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(
    en.checkingFailed,
    "Couldn’t check membership status. Check your connection and try again.",
  );
  assert.equal(en.checkingRetry, "Try again");
  assert.equal(en.checkingRetrying, "Checking…");
  assert.equal(zh.checkingFailed, "无法检查会员状态，请检查网络后重试。");
  assert.equal(zh.checkingRetry, "重试");
  assert.equal(zh.checkingRetrying, "正在检查…");
});

test("the membership copy covers both auto-renewing plans", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(en.plusTitle, "Plus membership");
  assert.equal(en.badgeFree, "FREE");
  assert.equal(en.badgePlus, "PLUS");
  assert.equal(en.badgeChecking, "CHECKING");
  assert.equal(en.checkingValue, "Checking…");
  assert.equal(
    en.checkingStatus,
    "Checking membership status… Purchases and Restore are unavailable until this finishes.",
  );
  assert.equal(en.planGroup, "Membership plan");
  assert.equal(en.planQuarterlyLabel, "3 months");
  assert.equal(en.planAnnualLabel, "12 months");
  assert.equal(en.planQuarterlySub, "Auto-renews every 3 months");
  assert.equal(en.planAnnualSub, "Auto-renews every 12 months");
  assert.equal(en.bestValue, "Best value");
  assert.equal(en.priceQuarterly("$105.99"), "$105.99 / 3 months");
  assert.equal(en.priceAnnual("$352.99"), "$352.99 / year");
  assert.equal(en.memberUntil("2027-12-07"), "Member until 2027-12-07");
  assert.equal(en.endsInDays(1), "Ends in 1 day");
  assert.equal(en.endsInDays(3), "Ends in 3 days");
  assert.equal(
    en.endingSoon(3),
    "Your membership ends in 3 days. Manage your plan below.",
  );
  assert.equal(en.subscribe, "Subscribe");
  assert.equal(en.subscribeWithPrice("$105.99"), "Subscribe — $105.99");
  assert.equal(en.switchTo("3 months"), "Switch to 3 months");
  assert.equal(
    en.switchWithPrice("3 months", "$105.99"),
    "Switch to 3 months — $105.99",
  );
  assert.equal(
    en.autoRenewNote,
    "Auto-renews each period unless cancelled in your App Store or Google Play settings. Cancelling keeps access until the end of the current paid period.",
  );
  assert.equal(
    en.offlineNote,
    "Offline — purchases and Restore need a connection.",
  );
  assert.equal(
    en.lede,
    "Send photos and voice messages. Receiving is always free. Membership follows this address.",
  );
  assert.equal(
    en.androidNote,
    "Membership is managed in Google Play. This device shows the current status only.",
  );
  assert.equal(
    en.desktopNote,
    "Membership is managed in the iOS or Android app. This device shows the current status only.",
  );
  assert.equal(en.manageSubscription, "Manage subscription");
  assert.equal(en.manageProduct, "Keel Plus");
  assert.equal(en.manageClose, "Close");
  assert.match(en.manageNote, /App Store or Google Play/);
  assert.equal(
    en.paywallBody,
    "Sending photos or voice messages requires membership. Membership is an auto-renewing subscription; manage or cancel it in your App Store or Google Play settings. Cancelling keeps access until the end of the current paid period.",
  );
  assert.equal(zh.plusTitle, "Plus 会员");
  assert.equal(zh.badgeChecking, "CHECKING");
  assert.equal(zh.checkingValue, "正在检查…");
  assert.equal(zh.checkingStatus, "正在检查会员状态… 完成前无法购买或恢复购买。");
  assert.equal(zh.endingSoon(3), "会员将在 3 天后到期，请在下方管理方案。");
  assert.equal(zh.planQuarterlySub, "每 3 个月自动续订");
  assert.equal(zh.planAnnualSub, "每 12 个月自动续订");
  assert.equal(zh.priceAnnual("¥198"), "¥198 / 年");
  assert.equal(zh.subscribeWithPrice("¥198"), "订阅 — ¥198");
  assert.equal(zh.switchWithPrice("12 个月", "¥198"), "切换到 12 个月 — ¥198");
  assert.equal(
    zh.autoRenewNote,
    "除非在 App Store 或 Google Play 设置中取消，否则每个周期自动续订；取消后当前已付费周期内仍可继续使用。",
  );
  assert.equal(zh.manageSubscription, "管理订阅");
  assert.equal(zh.paywallTitle, "需要会员");
  assert.ok(
    !("fromPrice" in en) &&
      !("buyWithPrice" in en) &&
      !("addWithPrice" in en) &&
      !("oneTimeNote" in en) &&
      !("nonIosNote" in en),
    "obsolete one-time copy is removed",
  );
});

test("the membership page starts on the annual plan with two radio cards", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /useState<MembershipPlan>\("annual"\)/);
  assert.match(page, /role="radiogroup"[\s\S]*?aria-label=\{t\.planGroup\}/);
  assert.match(page, /role="radio"/);
  assert.match(page, /aria-checked=\{selected\}/);
  assert.doesNotMatch(page, /aria-pressed=\{selected\}/);
  assert.match(
    page,
    /disabled=\{purchasing \|\| checking\}/,
    "plan cards lock while a purchase runs or status is checking",
  );
  assert.match(
    page,
    /!restoring &&\s*!purchasing &&\s*!offline &&\s*!checking/,
    "Restore waits for purchase, network and status",
  );
  assert.match(page, /id: "quarterly"/);
  assert.match(page, /id: "annual"/);
  assert.match(page, /t\.bestValue/);
  assert.match(page, /t\.subscribeWithPrice\(price\)/);
  assert.match(page, /t\.subscribe\b/);
  assert.match(page, /t\.switchWithPrice\(planLabel, price\)/);
  assert.match(page, /t\.switchTo\(planLabel\)/);
  assert.match(page, /onPurchase\?\.\(plan\)/, "purchases carry the plan");
  assert.doesNotMatch(page, /\$90|¥\d/, "the page never hardcodes a price");
  // MembershipStatus has no plan field, so no fabricated Current plan/Renew.
  assert.doesNotMatch(page, /t\.(currentPlan|renew)\b|"[^"\n]*Current plan[^"\n]*"/);
});

test("the membership page shows CHECKING, Manage subscription and platform modes", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const checking = phase === "unknown";/);
  assert.match(
    page,
    /checking \? t\.badgeChecking : active \? t\.badgePlus : t\.badgeFree/,
  );
  assert.match(
    page,
    /\{checking \? \(\s*checkFailed \? \([\s\S]*?role="alert">\s*\{t\.checkingFailed\}[\s\S]*?t\.checkingRetry[\s\S]*?\) : \(\s*<p className="membership-checking" role="status">\s*\{t\.checkingStatus\}\s*<\/p>\s*\)\s*\) : null\}/,
  );
  assert.match(page, /\{checking \? null : \(/);
  assert.match(page, /await refreshMembership\(store, core\)/);
  assert.match(page, /membershipRefreshFailed\(store\)/);
  assert.match(page, /const mobileStore = platform === "ios" \|\| platform === "android";/);
  assert.match(page, /t\.manageSubscription/);
  assert.match(page, /useDialogFocus\(manageOpen, manageDialogRef, closeManage\)/);
  assert.match(page, /t\.manageProduct/);
  assert.match(page, /t\.manageNote/);
  assert.match(page, /t\.memberUntil\(untilLabel\)/);
  assert.match(page, /t\.manageClose/);
  const manage = sliceBetween(
    page,
    "{manageOpen ? (",
    "    </div>\n  );\n}",
  );
  assert.doesNotMatch(
    manage,
    /planAnnualLabel|planQuarterlyLabel|planPrice/,
    "Manage dialog never invents the purchased plan",
  );
  assert.match(page, /t\.desktopNote/);
  assert.match(page, /t\.autoRenewNote/);
});

test("membership styles keep warn tokens for values and 44/48 doc link targets", () => {
  const css = readFileSync(
    new URL("../src/membership.css", import.meta.url),
    "utf8",
  );
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.equal(
    css.match(/--accent-ink/g)?.length,
    1,
    "Accent ink appears only on the footer doc links",
  );
  assert.match(
    css,
    /\.membership-link\s*\{[^}]*color:\s*var\(--accent-ink\);/,
    "the footer links keep the accent link color",
  );
  assert.match(css, /\.membership-link\s*\{[^}]*min-height:\s*44px;/);
  assert.match(
    css,
    /html\.keel-platform-android \.membership-link\s*\{\s*min-width:\s*48px;\s*min-height:\s*48px;\s*\}/,
  );
  assert.match(
    css,
    /\.membership-card\.plus\s*\{\s*border-color:\s*var\(--warn-ink\);\s*background:\s*var\(--warn-dim\);/,
    "the Plus card takes the warn border and tint",
  );
  assert.match(
    css,
    /\.membership-badge\.plus\s*\{[^}]*color:\s*var\(--warn-ink\);/,
    "the PLUS badge uses warn ink",
  );
  assert.match(
    css,
    /\.plan-card\.selected\s*\{\s*border-color:\s*var\(--warn-ink\);/,
    "the selected plan takes the warn border",
  );
  assert.doesNotMatch(
    page,
    /\$300|¥\d/,
    "the page never hardcodes a price",
  );
  assert.doesNotMatch(page, /membershipManageUrl|onManage/);
});

test("the membership footer renders the auto-renew note and doc links", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  const footerAt = page.indexOf('<div className="membership-footer">');
  assert.ok(footerAt > 0, "membership footer exists");
  const footer = page.slice(footerAt);
  assert.match(footer, /t\.autoRenewNote/);
  assert.match(footer, /\{onOpenDoc \? \(/);
  assert.match(footer, /onOpenDoc\("terms"\)/);
  assert.match(footer, /onOpenDoc\("privacy"\)/);
  assert.match(footer, /t\.termsLink/);
  assert.match(footer, /t\.privacyLink/);
  assert.match(
    settings,
    /<MembershipPage[\s\S]*?platform=\{platform\.kind\}[\s\S]*?onOpenDoc=\{openDoc\}/,
  );
});

test("S5 About renders version (build) and the page opens in-app docs", () => {
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  const appTabs = readFileSync(
    new URL("../src/AppTabs.tsx", import.meta.url),
    "utf8",
  );
  const keelApp = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    settings,
    /import \{ formatVersionLabel \} from "\.\/versionLabel\.ts";/,
  );
  assert.match(
    settings,
    /const versionLabel = formatVersionLabel\(appVersion, appBuild\);/,
    "the host build number joins the version when supplied",
  );
  assert.match(
    settings,
    /onOpenDoc=\{openDoc\}/,
    "membership docs open through the sheet focus wrapper",
  );
  assert.match(appTabs, /appBuild=\{appBuild\}/);
  assert.match(keelApp, /appBuild=\{appBuild\}/);
});

test("S6 paywall Subscribe is the primary button", () => {
  const upgradeButton = sliceBetween(
    paywallSource,
    "{show.upgrade ? (",
    ") : null}",
  );
  assert.match(upgradeButton, /className="primary"/);
  assert.match(upgradeButton, /t\.subscribeWithPrice\(price\)/);
  assert.match(upgradeButton, /t\.subscribe\b/);
  assert.doesNotMatch(paywallSource, /buyWithPrice|addWithPrice|paywallPrice|membership-price/);
});

test("S6 Dismiss hides only the failure on screen", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const lastErrorRef = useRef\(error\)/);
  assert.match(page, /if \(error !== lastErrorRef\.current\)/);
  assert.match(
    page,
    /if \(error !== lastErrorRef\.current\) \{\s*lastErrorRef\.current = error;\s*setDismissedError\(""\);/,
    "a new failure clears the previous dismissal",
  );
});

test("S6 unknown entitlement shows CHECKING and blocks purchase and Restore", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const phase = membershipPhase\(snapshot, Date\.now\(\)\)/);
  assert.match(page, /const checking = phase === "unknown";/);
  assert.match(page, /const active = phase === "active";/);
  assert.match(page, /!checking/);
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(settings, /const membershipChecking = membershipPhaseNow === "unknown";/);
  assert.match(settings, /membershipT\.badgeChecking/);
  assert.match(settings, /membershipT\.checkingValue/);
});


test("the paywall captures the opener before useDialogFocus and ignores body", () => {
  const paywall = readFileSync(
    new URL("../src/MembershipPaywall.tsx", import.meta.url),
    "utf8",
  );
  assert.match(paywall, /import \{ useLayoutEffect, useRef \} from "react";/);
  assert.match(paywall, /const openerRef = useRef<HTMLElement \| null>\(null\);/);
  assert.match(paywall, /const openerCapturedRef = useRef\(false\);/);
  assert.match(paywall, /if \(!openerCapturedRef\.current\) \{\s*openerCapturedRef\.current = true;/);
  assert.match(paywall, /opener instanceof HTMLElement &&\s*opener !== document\.body &&\s*opener !== document\.documentElement\s*\? opener\s*: null/);
  assert.match(paywall, /if \(opener instanceof HTMLElement && opener\.isConnected\) \{\s*opener\.focus\(\);/);
  assert.doesNotMatch(paywall, /trigger\./);
});

test("the Manage dialog restores focus, cleans up and consumes system back", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /function openManage\(trigger: HTMLElement\)/);
  assert.match(page, /onClick=\{\(event\) => openManage\(event\.currentTarget\)\}/);
  assert.match(page, /manageReturnRef\.current = trigger;/);
  assert.match(page, /function closeManage\(\) \{\s*setManageOpen\(false\);\s*restoreManageFocus\(\);/);
  assert.match(page, /requestAnimationFrame\(\(\) => \{\s*if \(returnTo\.isConnected\) \{\s*returnTo\.focus\(\);/);
  assert.match(page, /useEffect\(\s*\(\) => \(\) => \{\s*restoreManageFocus\(\);/);
  assert.match(page, /backRef\.current = \(\) => \{\s*if \(!manageOpen\) \{\s*return false;\s*\}\s*closeManage\(\);\s*return true;/);
  assert.match(settings, /const membershipBackRef = useRef<\(\(\) => boolean\) \| null>\(null\);/);
  assert.match(settings, /if \(membershipBackRef\.current\?\.\(\)\) \{\s*return true;\s*\}/);
  assert.match(settings, /backRef=\{membershipBackRef\}/);
  const backAt = settings.indexOf("if (membershipBackRef.current?.())");
  const docBackAt = settings.indexOf("if (docRef.current)");
  assert.ok(backAt > 0 && docBackAt > backAt, "Manage closes before Settings sheets/page back");
});

test("the plan radiogroup uses roving tabindex and arrow keys", () => {
  assert.equal(membershipPlanForArrow("ArrowLeft", "annual"), "quarterly");
  assert.equal(membershipPlanForArrow("ArrowUp", "annual"), "quarterly");
  assert.equal(membershipPlanForArrow("ArrowRight", "quarterly"), "annual");
  assert.equal(membershipPlanForArrow("ArrowDown", "quarterly"), "annual");
  assert.equal(membershipPlanForArrow("ArrowRight", "annual"), "quarterly");
  assert.equal(membershipPlanForArrow("ArrowDown", "annual"), "quarterly");
  assert.equal(membershipPlanForArrow("ArrowLeft", "quarterly"), "annual");
  assert.equal(membershipPlanForArrow("ArrowUp", "quarterly"), "annual");
  assert.equal(membershipPlanForArrow("Enter", "annual"), null);
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /onKeyDown=\{pickPlanFromKey\}/);
  assert.match(page, /tabIndex=\{selected \? 0 : -1\}/);
  assert.match(page, /data-plan=\{id\}/);
  assert.match(page, /membershipPlanForArrow\(event\.key, plan\)/);
  assert.match(page, /function pickPlanFromKey\(event: KeyboardEvent<HTMLDivElement>\) \{\s*if \(purchasing \|\| checking\) \{\s*return;\s*\}/);
  assert.match(page, /event\.preventDefault\(\);/);
  assert.match(page, /group\.querySelector<HTMLButtonElement>\(`\[data-plan="\$\{next\}"\]`\)\?\.focus\(\);/);
});

test("a failed first membership read offers retry instead of endless CHECKING", async () => {
  const store = createMembershipStore();
  assert.equal(membershipRefreshFailed(store), false);
  const offline = {
    membershipStatus: () => Promise.reject(new Error("offline")),
  };
  await refreshMembership(store, offline, 1_000);
  assert.equal(membershipRefreshFailed(store), true);

  const seededStore = createMembershipStore();
  seeded(seededStore, 50_000, 1_000);
  await refreshMembership(seededStore, offline, 2_000);
  assert.equal(
    membershipRefreshFailed(seededStore),
    false,
    "a cached answer is never replaced by a retry error",
  );

  const online = {
    membershipStatus: () => Promise.resolve(status({ until: 9_999 })),
  };
  await refreshMembership(store, online, 2_000);
  assert.equal(membershipRefreshFailed(store), false);

  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /membershipRefreshFailed/);
  assert.match(page, /t\.checkingFailed/);
  assert.match(page, /t\.checkingRetry/);
  assert.match(page, /t\.checkingRetrying/);
  assert.match(page, /onClick=\{\(\) => void runRefresh\(\)\}/);
  const paywall = readFileSync(
    new URL("../src/MembershipPaywall.tsx", import.meta.url),
    "utf8",
  );
  assert.match(paywall, /checkingFailed = false/);
  assert.match(paywall, /onRetry\?/);
  assert.match(paywall, /onRetry \? \(/);
  assert.match(paywall, /t\.checkingFailed/);
});

test("checking hides purchase wiring notes and touch targets cover 44/48", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  const paywall = readFileSync(
    new URL("../src/MembershipPaywall.tsx", import.meta.url),
    "utf8",
  );
  const membershipCss = readFileSync(
    new URL("../src/membership.css", import.meta.url),
    "utf8",
  );
  const stylesCss = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  assert.match(page, /\{!canPurchase && !checking \?/);
  assert.match(page, /\{!checking && typeof onRestore !== "function" \?/);
  assert.match(paywall, /\{!checking && typeof onRestore !== "function" \?/);
  assert.match(
    paywall,
    /\{checking \? \([\s\S]*?\) : \(\s*<>\s*\{offline \?/,
    "checking branch owns the only status note; wiring notes stay in non-checking",
  );
  assert.match(
    membershipCss,
    /\.membership-notice-actions > button \{\s*min-height: 44px;\s*\}/,
  );
  assert.match(
    membershipCss,
    /html\.keel-platform-android \.membership-actions > button,\s*html\.keel-platform-android \.membership-notice-actions > button \{\s*min-height: 48px;\s*\}/,
  );
  assert.match(
    membershipCss,
    /\.membership-paywall \.dialog-actions > button,\s*\.membership-manage \.dialog-actions > button \{\s*min-height: 44px;\s*width: 100%;\s*\}/,
  );
  assert.match(
    membershipCss,
    /html\.keel-platform-android \.membership-paywall \.dialog-actions > button,\s*html\.keel-platform-android \.membership-manage \.dialog-actions > button \{\s*min-height: 48px;\s*\}/,
  );
  assert.match(
    membershipCss,
    /html\.keel-platform-android \.membership-link \{\s*min-width: 48px;\s*min-height: 48px;\s*\}/,
  );
  assert.match(
    stylesCss,
    /html\.keel-platform-android \.sheet\.doc \.sheet-head \.ghost \{\s*min-width: 48px;\s*min-height: 48px;\s*\}/,
  );
});
