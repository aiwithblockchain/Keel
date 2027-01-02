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
  hadMembership,
  mediaGateDecision,
  membershipEnforced,
  membershipPageState,
  membershipPhase,
  membershipPlanForArrow,
  membershipRefreshFailed,
  membershipTopState,
  preGateRefresh,
  refreshMembership,
  shouldPokeMembershipSession,
  shouldRefreshOnForeground,
  startMembershipRefreshLoop,
  syncMembershipSession,
} from "../src/membershipState.ts";
import type { MembershipTopState } from "../src/membershipState.ts";
import {
  MEMBERSHIP_STRINGS,
  membershipErrorStrings,
  membershipPlatformNote,
  membershipStrings,
} from "../src/membershipI18n.ts";
import { STRINGS } from "../src/i18n.ts";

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

test("the media gate never reads on desktop or web", async () => {
  const store = createMembershipStore();
  store.apply(status({ until: 1, enforced: true }), 0);
  const core = spyCore([status({ enforced: true })]);

  for (const platform of ["macos", "windows"] as const) {
    assert.equal(await gateMediaSend({ store, core, platform }), "allow");
  }
  assert.equal(core.calls(), 0);
});

test("iOS and Android block an expired cache only while the server enforces", async () => {
  const now = Date.now();
  for (const platform of ["ios", "android"] as const) {
    const enforced = createMembershipStore();
    enforced.apply(status({ until: now - 1, enforced: true }), now);
    const quiet = spyCore([]);
    assert.equal(
      await gateMediaSend({ store: enforced, core: quiet, platform }),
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
      await gateMediaSend({ store: relaxed, core: relaxedCore, platform }),
      "allow",
    );
    assert.equal(relaxedCore.calls(), 1);
  }
});

test("the gate falls back to the cache when the pre-gate read fails", async () => {
  const now = Date.now();
  for (const platform of ["ios", "android"] as const) {
    const store = createMembershipStore();
    store.apply(
      status({ until: now + 60_000, enforced: true }),
      now - MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
    );
    const core = spyCore(["reject"]);
    assert.equal(
      await gateMediaSend({ store, core, platform }),
      "allow",
      "an active cache survives a failed refresh",
    );
    assert.equal(core.calls(), 1, "a stale cache does refresh before deciding");
  }
});

test("a fresh iOS or Android cache answers the gate without a network read", async () => {
  const now = Date.now();
  for (const platform of ["ios", "android"] as const) {
    const store = createMembershipStore();
    store.apply(status({ until: now + 600_000, enforced: true }), now);
    const core = spyCore([status({ until: now - 1, enforced: true })]);
    assert.equal(
      await gateMediaSend({ store, core, platform }),
      "allow",
    );
    assert.equal(
      core.calls(),
      0,
      "the entry gate must not wait out a network read on a fresh cache",
    );
  }
});

test("unknown passes, and the refreshed answer decides on iOS and Android", async () => {
  const now = Date.now();
  for (const platform of ["ios", "android"] as const) {
    // Unknown refreshes into an expired enforced answer → block.
    const blocked = createMembershipStore();
    const expiredCore = spyCore([status({ until: now - 1, enforced: true })]);
    assert.equal(
      await gateMediaSend({ store: blocked, core: expiredCore, platform }),
      "block",
    );

    // Unknown with a failed refresh stays unknown → pass, server decides.
    const open = createMembershipStore();
    const offline = spyCore(["reject"]);
    assert.equal(
      await gateMediaSend({ store: open, core: offline, platform }),
      "allow",
    );
  }
});

test("a stale active cache refreshes before answering on iOS and Android", async () => {
  const now = Date.now();
  for (const platform of ["ios", "android"] as const) {
    const store = createMembershipStore();
    store.apply(
      status({ until: now + 600_000, enforced: true }),
      now - MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
    );
    const core = spyCore([status({ until: now - 1, enforced: true })]);
    assert.equal(
      await gateMediaSend({ store, core, platform }),
      "block",
    );
    assert.equal(core.calls(), 1, "the stale cache triggers pre-gate refresh");
  }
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

test("hadMembership distinguishes expired, revoked and never-subscribed rows", () => {
  assert.equal(
    hadMembership({ until: 1, tier: "quarterly", source: "ios" }),
    true,
  );
  assert.equal(hadMembership({ until: 0, tier: "", source: "ios" }), true);
  assert.equal(hadMembership({ until: 1, tier: "", source: "" }), true);
  assert.equal(hadMembership({ until: 0, tier: "quarterly", source: "" }), true);
  assert.equal(hadMembership({ until: 0, tier: "", source: "" }), false);
});

test("cold-start expired and revoked rows show the ended notice; never-subscribed FREE stays quiet", () => {
  const expired = createMembershipStore();
  expired.apply(
    status({ active: false, until: 900, tier: "quarterly", source: "ios" }),
    1_000,
  );
  assert.equal(membershipTopState(expired, 1_000), "FREE");
  assert.equal(expired.notice, "membershipEnded");
  assert.equal(expired.banner, null);

  const revoked = createMembershipStore();
  revoked.apply(
    status({ active: false, until: 0, tier: "", source: "ios" }),
    1_000,
  );
  assert.equal(membershipTopState(revoked, 1_000), "FREE");
  assert.equal(revoked.notice, "membershipEnded");
  assert.equal(revoked.banner, null);

  const never = createMembershipStore();
  never.apply(
    status({ active: false, until: 0, tier: "", source: "" }),
    1_000,
  );
  assert.equal(membershipTopState(never, 1_000), "FREE");
  assert.equal(never.notice, null);
  assert.equal(never.banner, null);
});

test("runtime active-to-inactive and expiry ticks preserve the ended notice behavior", () => {
  const runtime = createMembershipStore();
  runtime.apply(
    status({ until: 5_000, tier: "quarterly", source: "ios" }),
    1_000,
  );
  assert.equal(membershipTopState(runtime, 4_999), "PLUS");
  assert.equal(runtime.notice, null);
  runtime.apply(
    status({ active: false, until: 5_000, tier: "quarterly", source: "ios" }),
    6_000,
  );
  assert.equal(membershipTopState(runtime, 6_000), "FREE");
  assert.equal(runtime.notice, "membershipEnded");
  assert.equal(runtime.banner, null);

  const ticking = createMembershipStore();
  ticking.apply(
    status({ active: true, until: 5_000, tier: "annual", source: "ios" }),
    1_000,
  );
  assert.equal(ticking.expireIfDue(4_999), false);
  assert.equal(ticking.notice, null);
  assert.equal(ticking.expireIfDue(5_000), true);
  assert.equal(membershipTopState(ticking, 5_000), "FREE");
  assert.equal(ticking.notice, "membershipEnded");
  assert.equal(ticking.expireIfDue(6_000), false, "notice already visible");
  assert.equal(ticking.notice, "membershipEnded");

  const revokedTick = createMembershipStore();
  revokedTick.apply(
    status({ active: false, until: 0, tier: "", source: "ios" }),
    1_000,
  );
  revokedTick.setNotice(null);
  assert.equal(revokedTick.expireIfDue(1_000), true);
  assert.equal(revokedTick.notice, "membershipEnded");

  const freeTick = createMembershipStore();
  freeTick.apply(
    status({ active: false, until: 0, tier: "", source: "" }),
    1_000,
  );
  freeTick.setNotice("restoreNone");
  assert.equal(freeTick.expireIfDue(30_000), false);
  assert.equal(freeTick.notice, "restoreNone");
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

test("only iOS and Android block, and only on a definitively expired cache", () => {
  for (const platform of ["ios", "android"] as const) {
    assert.equal(mediaGateDecision(platform, "expired"), "block");
    assert.equal(mediaGateDecision(platform, "active"), "allow");
    assert.equal(mediaGateDecision(platform, "unknown"), "allow");
  }
  for (const platform of ["macos", "windows"] as const) {
    assert.equal(mediaGateDecision(platform, "expired"), "allow");
    assert.equal(mediaGateDecision(platform, "active"), "allow");
    assert.equal(mediaGateDecision(platform, "unknown"), "allow");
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

  const farUntil = 1_000 + 10 * MEMBERSHIP_REFRESH_MIN_INTERVAL_MS;
  seeded(store, farUntil, 1_000);
  assert.equal(shouldRefreshOnForeground(store, 1_000 + 59_999), false);
  assert.equal(shouldRefreshOnForeground(store, 1_000 + 60_000), true);

  // Within 60s of expiry the read is forced even inside the fresh interval;
  // exactly 60s before expiry is still fresh (gate fast-path).
  const near = createMembershipStore();
  near.apply(status({ until: 1_000_000 + 60_000 }), 1_000_000);
  assert.equal(shouldRefreshOnForeground(near, 1_000_000), false);
  const closer = createMembershipStore();
  closer.apply(status({ until: 1_000_000 + 59_999 }), 1_000_000);
  assert.equal(shouldRefreshOnForeground(closer, 1_000_000), true);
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
  assert.equal(
    membershipTopState(store, 2_000),
    "PLUS",
    "cached PLUS survives a failed refresh",
  );
  assert.equal(store.notice, null, "a failed refresh never fabricates an ended notice");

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

test("a failed first read notifies once when it settles, cached failures do not", async () => {
  const store = createMembershipStore();
  let emitted = 0;
  store.subscribe(() => {
    emitted += 1;
  });

  const offline = {
    membershipStatus: () => Promise.reject(new Error("offline")),
  };
  await refreshMembership(store, offline, 1_000);
  assert.equal(emitted, 1, "CHECKING -> CHECK_FAILED must re-render");
  assert.equal(membershipTopState(store, 1_000), "CHECK_FAILED");

  // A failed refresh with a cached answer keeps the snapshot and does not
  // emit again.
  seeded(store, 99_999, 1_000);
  emitted = 0;
  await refreshMembership(store, offline, 2_000);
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
    /if \(shouldPokeMembershipSession\(next\)\) \{\s*controller\.setLocked\(false\);\s*loopRef\.current\?\.poke\(\);\s*\}/,
    "the poke sits behind the loggedIn/non-empty-address guard",
  );
  assert.match(subscription, /controller\.syncSession\(next\);/);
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
    entryGate < chooseSource.indexOf("enqueuePickedImages("),
    "the batch gate precedes its enqueues",
  );
  const batchGate = chooseSource.indexOf("mediaGateAllows()", entryGate + 1);
  assert.ok(batchGate > entryGate, "the system picker batch keeps its gate");
  assert.ok(
    batchGate < chooseSource.indexOf("enqueuePickedImages("),
    "the system picker batch gate precedes its enqueues",
  );
  const pickerSend = sliceBetween(
    chatScreen,
    "async function sendPickedFromLibrary",
    "async function chooseSource",
  );
  const pickerGate = pickerSend.indexOf("mediaGateAllows()");
  assert.notEqual(pickerGate, -1, "in-app picker send is gated");
  assert.ok(
    pickerGate < pickerSend.indexOf("enqueuePickedImages("),
    "in-app picker send is gated before enqueue",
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

// Ruling (plan A): every platform opens the same explanatory paywall; the
// export/403 handler also closes the attach sheet first.
test("a membership refusal opens the unified paywall and closes the attach sheet", () => {
  const handler = sliceBetween(
    chatScreen,
    "const handleMembershipRequired",
    "const membershipRequiredRef",
  );
  assert.doesNotMatch(handler, /platform\.kind|setMembersOnly/);
  assert.match(handler, /void refreshMembership\(membership, core\);/);
  assert.match(handler, /setAttachMenu\(false\);/);
  assert.match(handler, /setPaywallOpen\(true\);/);
  assert.ok(
    handler.indexOf("setAttachMenu(false)") <
      handler.indexOf("setPaywallOpen(true)"),
    "the attach sheet closes before the paywall opens",
  );
});

test("ChatScreen gate unifies the paywall and keeps memberLocked entitlement", () => {
  const gateAllows = sliceBetween(
    chatScreen,
    "async function mediaGateAllows",
    "async function finishVoice",
  );
  assert.doesNotMatch(
    gateAllows,
    /if \(platform\.kind === "ios"\)|setMembersOnly/,
  );
  assert.match(gateAllows, /setAttachMenu\(false\);\s*setPaywallOpen\(true\);/);

  const locked = sliceBetween(chatScreen, "const memberLocked =", "const memberSuffix");
  assert.doesNotMatch(locked, /membersOnly/);
  assert.match(locked, /\(platform\.kind === "ios" \|\| platform\.kind === "android"\)/);
  assert.match(locked, /membershipSnapshot !== null/);
  assert.match(locked, /membershipEnforced\(membership\)/);
  assert.match(locked, /membership\.phase\(\) === "expired"/);

  const showGate = sliceBetween(
    chatScreen,
    "async function showMemberGate",
    "function permissionHint",
  );
  assert.match(showGate, /platform\.kind === "ios" \|\| platform\.kind === "android"/);
  assert.match(showGate, /await mediaGateAllows\(\)/);
});

test("the unified paywall keeps platform notes and the old inline notice is gone", () => {
  assert.doesNotMatch(
    chatScreen,
    /setMembersOnly|membersOnly && platform\.kind !== "ios"|media-members|membersOnlyTitle|membersOnlyBody/,
    "the Android inline notice and membersOnly state are removed",
  );
  assert.match(
    chatScreen,
    /<MembershipPaywall\s*\n?\s*platform=\{platform\.kind\}[\s\S]*?canViewPlans=\{membershipCanPurchase\}[\s\S]*?onOpenMembership=\{onOpenMembership\}[\s\S]*?onClose=\{\(\) => setPaywallOpen\(false\)\}/,
    "the paywall receives platform, plan capability, navigation and close",
  );
  assert.match(
    chatScreen,
    /\{attachMenu && media && !locked && !paywallOpen \? \(/,
    "the attach menu closes when the paywall is open",
  );
  assert.match(
    paywallSource,
    /const platformNote = membershipPlatformNote\(platform, t\);/,
    "the non-iOS note keys off platform, not canViewPlans",
  );
  assert.match(
    paywallSource,
    /\{!\(free && canViewPlans && onOpenMembership\) && platformNote \? \(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\) : null\}/,
  );
  assert.match(
    paywallSource,
    /\{platform === "ios" && !canViewPlans \? \(\s*<p className="membership-note">\{t\.purchaseUnavailable\}<\/p>\s*\) : null\}/,
  );
  assert.doesNotMatch(
    paywallSource,
    /!canPurchase \? <p className="membership-note">/,
  );
});

test("the paywall is read-only: no purchase, restore, product or price path", () => {
  assert.doesNotMatch(paywallSource, /export function paywallActions/);
  assert.doesNotMatch(
    paywallSource,
    /controller\s*\.(purchase|restore|loadProducts)\(|productsView\(|purchaseMembershipPlan\(|restoreMembershipPurchases\(/,
    "opening or using the paywall never starts transaction or product calls",
  );
  assert.doesNotMatch(
    paywallSource,
    /startedRef|sawProcessingRef|paywallRestore|onUpgrade|onRestore|onOpenDoc|offline|errorText|store\.purchaseBlocked/,
    "transaction, restore, error and product props are removed",
  );
  assert.doesNotMatch(
    paywallSource,
    /onManage|membershipManageUrl|showRestore = canPurchase|buyWithPrice|addWithPrice|paywallPrice|membership-price/,
  );
  assert.match(
    paywallSource,
    /const top = membershipTopState\(store, now\);/,
    "the paywall derives entitlement from the shared store",
  );
  assert.match(
    paywallSource,
    /const processing = top === "PROCESSING";/,
  );
  assert.match(
    paywallSource,
    /void controller\.refreshNow\(\);/,
    "opening the paywall forces a single-flight read-only refresh",
  );
  assert.match(
    paywallSource,
    /controller\.retryStatus\(\)/,
    "check-failed retry only queries status",
  );
  assert.match(
    paywallSource,
    /if \(event\.target === event\.currentTarget\) \{\s*onClose\(\);\s*\}/,
    "the scrim closes the dialog",
  );
  // No price, subscribe, restore or docs controls remain in the actions.
  assert.match(
    paywallSource,
    /\bfree \? \(\s*canViewPlans && onOpenMembership \? \([\s\S]*?t\.paywallViewPlans[\s\S]*?t\.paywallNotNow[\s\S]*?\) : \([\s\S]*?\{t\.close\}/,
    "FREE shows the plan CTA only with a plan page, otherwise a single Close",
  );
  assert.match(
    paywallSource,
    /\{\(processing \|\| active\) && onOpenMembership \? \([\s\S]*?t\.paywallViewStatus/,
    "PROCESSING/PLUS View status needs only onOpenMembership, not canViewPlans",
  );
  assert.match(
    paywallSource,
    /skipRestoreRef\.current = true;\s*onClose\(\);\s*onOpenMembership\?\.\(\);/,
    "CTA closes first and marks focus handoff",
  );
  assert.match(paywallSource, /useLayoutEffect\(\(\) => \{/);
  assert.match(paywallSource, /const opener = document\.activeElement;/);
  assert.match(paywallSource, /opener !== document\.body/);
  assert.match(paywallSource, /opener !== document\.documentElement/);
  assert.match(paywallSource, /const skipRestoreRef = useRef\(false\);/);
  assert.match(
    paywallSource,
    /if \(skipRestoreRef\.current\) \{\s*return;\s*\}\s*const opener = openerRef\.current;\s*if \(opener instanceof HTMLElement && opener\.isConnected\) \{\s*opener\.focus\(\);/,
    "CTA skips opener.focus; close/scrim/Esc/back restore it",
  );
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

test("the membership copy matches the high-fidelity table in both locales", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(en.plusTitle, "Plus membership");
  assert.equal(en.plusBenefit, "Send photos and voice messages. Receiving messages is always free.");
  assert.equal(en.badgeFree, "Free plan");
  assert.equal(en.badgePlus, "PLUS");
  assert.equal(en.badgeProcessing, "PROCESSING");
  assert.equal(en.badgeChecking, "CHECKING");
  assert.equal(en.checkingValue, "Checking…");
  assert.equal(en.checkingStatus, "Checking membership status…");
  assert.equal(en.processingValue, "Processing…");
  assert.equal(en.planGroup, "Membership plan");
  assert.equal(en.planQuarterlyLabel, "Quarterly");
  assert.equal(en.planAnnualLabel, "Annual");
  assert.equal(en.planQuarterlySub, "Auto-renews every 3 months");
  assert.equal(en.planAnnualSub, "Auto-renews every 12 months");
  assert.equal(en.bestValue, "Recommended");
  assert.equal(en.periodQuarterly, "/ 3 months");
  assert.equal(en.periodAnnual, "/ year");
  assert.equal(en.memberUntil("Jan 2, 2027, 11:38 AM"), "Valid until Jan 2, 2027, 11:38 AM");
  assert.equal(en.endsInDays(1), "1 day left");
  assert.equal(en.endsInDays(3), "3 days left");
  assert.equal(en.subscribe, "Subscribe");
  assert.equal(
    en.subscribeAnnualWithPrice("US$359.99"),
    "Subscribe to Annual · US$359.99 / year",
  );
  assert.equal(
    en.subscribeQuarterlyWithPrice("US$105.99"),
    "Subscribe to Quarterly · US$105.99 / 3 months",
  );
  assert.equal(
    en.switchToPlanWithPrice("Quarterly", "US$105.99 / 3 months"),
    "Switch to Quarterly · US$105.99 / 3 months",
  );
  assert.equal(
    en.switchRuleDowngrade,
    "Downgrades take effect at the end of the current period.",
  );
  assert.equal(
    en.switchRuleUpgrade,
    "Upgrades take effect immediately with proration.",
  );
  assert.equal(en.switchRulesToggle, "Change rules");
  assert.equal(
    en.switchRules,
    "Upgrades take effect immediately with proration; downgrades apply at the end of the current period. The App Store confirmation page is final.",
  );
  assert.equal(
    en.autoRenewNoteTerm("12 months"),
    "Auto-renews every 12 months. Cancel anytime in the App Store; access continues until the end of the current period.",
  );
  assert.equal(en.autoRenewOnLine, "Renews automatically on expiry");
  assert.equal(
    en.bindingNoteShortFree,
    "Membership is tied to this address. If you change addresses or delete your server account, it can’t be restored.",
  );
  assert.equal(
    en.bindingNoteShortPlus,
    "Your membership is tied to this address. If you change addresses or delete your server account, it can’t be restored. Manage your subscription in the App Store.",
  );
  assert.equal(en.detailsToggle, "Subscription details");
  assert.equal(
    en.renewUnknownNote,
    "Renewal and cancellation are managed by the App Store.",
  );
  assert.equal(
    en.offlineNote,
    "Offline — purchases and Restore need a connection.",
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
  assert.equal(en.manageInStore, "Manage in App Store");
  assert.equal(
    en.manageNote,
    "Keel Plus renews automatically unless cancelled. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period.",
  );
  assert.equal(
    en.manageNoteAutoRenewOff,
    "Auto-renew is off. Re-enable it in the App Store. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period.",
  );
  assert.equal(en.autoRenewing, "Auto-renewing");
  assert.equal(en.autoRenewOff, "Auto-renew off");
  assert.equal(en.confirmingTitle, "Membership activated. Syncing your access…");
  assert.equal(en.confirmingSub, "Confirming automatically. No need to purchase again.");
  assert.equal(
    en.confirmingLeave,
    "You can leave this page; syncing continues in the background.",
  );
  assert.equal(en.restored, "Membership restored.");
  assert.equal(en.restoreActive, "Membership active.");
  assert.equal(
    en.restoreNone,
    "No purchases to restore. If this subscription belongs to another Keel account, it can’t be restored to the current account. Manage it in the App Store or sign in with the original Keel account.",
  );
  assert.equal(
    en.restoreStagedNotice,
    "Restore started. Confirmation will retry automatically.",
  );
  assert.equal(
    en.restoreStagedSub,
    "Once confirmed, the active membership page opens automatically — no need to restore or purchase again.",
  );
  assert.equal(en.awaitingTitle, "Purchase pending approval");
  assert.equal(
    en.awaitingDismissHint,
    "Dismissing does not cancel the request; if it is approved later, membership still activates automatically. Don’t purchase again while waiting.",
  );
  assert.equal(
    en.awaitingNotApproved,
    "The pending request wasn’t approved. You weren’t charged; you can subscribe again.",
  );
  assert.equal(en.purchaseFailed, "Purchase didn’t complete. Please try again.");
  assert.equal(
    en.paywallTitle,
    "Plus membership required",
  );
  assert.equal(
    en.paywallBody,
    "Receiving messages and sending text are always free. Sending photos or voice messages requires Plus membership.",
  );
  assert.equal(en.paywallViewPlans, "View membership plans");
  assert.equal(en.paywallViewStatus, "View membership status");
  assert.equal(
    en.paywallRedirectNote,
    "Choose a plan or restore purchases on the membership page.",
  );
  assert.equal(en.paywallNotNow, "Not now");
  assert.equal(en.close, "Close");
  assert.ok(!("paywallRestore" in en));
  assert.equal(zh.plusTitle, "Plus 会员");
  assert.equal(zh.badgeChecking, "CHECKING");
  assert.equal(zh.checkingValue, "正在检查…");
  assert.equal(zh.checkingStatus, "正在检查会员状态…");
  assert.equal(zh.planQuarterlyLabel, "季度订阅");
  assert.equal(zh.planAnnualLabel, "年度订阅");
  assert.equal(zh.planQuarterlySub, "每 3 个月自动续订");
  assert.equal(zh.planAnnualSub, "每 12 个月自动续订");
  assert.equal(zh.periodAnnual, "/ 年");
  assert.equal(zh.periodQuarterly, "/ 3 个月");
  assert.equal(
    zh.subscribeQuarterlyWithPrice("US$105.99"),
    "订阅季度方案 · US$105.99 / 3 个月",
  );
  assert.equal(
    zh.switchToPlanWithPrice("季度订阅", "US$105.99 / 3 个月"),
    "切换到季度订阅 · US$105.99 / 3 个月",
  );
  assert.equal(
    zh.autoRenewNoteTerm("3 个月"),
    "每 3 个月自动续订，可随时在 App Store 取消；取消后当前周期结束前仍可使用。",
  );
  assert.equal(zh.manageSubscription, "管理订阅");
  assert.equal(zh.paywallTitle, "需要 Plus 会员");
  assert.equal(
    zh.paywallBody,
    "接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。",
  );
  assert.equal(zh.paywallViewPlans, "查看会员方案");
  assert.equal(zh.paywallViewStatus, "查看会员状态");
  assert.equal(zh.paywallRedirectNote, "可在会员页选择方案或恢复购买。");
  assert.equal(zh.paywallNotNow, "暂不");
  assert.equal(zh.close, "关闭");
  assert.ok(!("paywallRestore" in zh));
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
  assert.match(page, /const PLAN_ORDER: MembershipPlanName\[\] = \["annual", "quarterly"\];/);
  assert.match(page, /role="radiogroup"[\s\S]*?aria-label=\{t\.planGroup\}/);
  assert.match(page, /role="radio"/);
  assert.match(page, /aria-checked=\{selected\}/);
  assert.match(page, /tabIndex=\{selected \? 0 : -1\}/);
  assert.match(page, /disabled=\{!purchaseReady\}/);
  assert.match(page, /const purchaseReady =/);
  assert.match(page, /!store\.purchaseBlocked/);
  assert.match(page, /!selectedProductMissing/);
  assert.match(page, /t\.bestValue/);
  assert.match(page, /t\.subscribeAnnualWithPrice\(price\)/);
  assert.match(page, /t\.subscribeQuarterlyWithPrice\(price\)/);
  assert.match(page, /t\.subscribe\b/);
  assert.match(page, /controller\.purchase\(plan\)/);
  assert.doesNotMatch(page, /\$90|¥\d|\$300/, "the page never hardcodes a price");
});

test("the membership page shows checking, processing, current plan and platform modes", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const topRaw = membershipTopState\(store, now\);/);
  assert.match(page, /top === "CHECKING" \|\| top === "CHECK_FAILED"/);
  assert.match(page, /t\.checkingFailed/);
  assert.match(page, /t\.checkingRetry/);
  assert.match(page, /t\.checkingRetrying/);
  assert.match(page, /void controller\.refreshNow\(\);/);
  assert.match(page, /const mobileStore = platform === "ios" \|\| platform === "android";/);
  assert.match(page, /t\.manageSubscription/);
  assert.match(page, /useDialogFocus\(manageOpen, manageDialogRef, closeManage\)/);
  assert.match(page, /t\.manageProduct/);
  assert.match(page, /t\.manageNote/);
  assert.match(page, /t\.manageNoteAutoRenewOff/);
  assert.match(page, /const fullUntil = until > 0 \? formatMembershipDateLocal\(until, t\) : "";/);
  assert.match(page, /t\.memberUntil\(fullUntil\)/);
  assert.match(page, /t\.manageClose/);
  assert.match(page, /formatMembershipRemaining\(until - now, t\)/);
  const manage = sliceBetween(
    page,
    "{manageOpen && managed && !crossChannelReadOnly ? (",
    "    </div>\n  );\n}",
  );
  assert.doesNotMatch(manage, /planAnnualLabel|planQuarterlyLabel/);
  assert.match(page, /t\.desktopNote/);
  assert.match(page, /t\.autoRenewNoteTerm/);
  assert.match(page, /t\.renewUnknownNote/);
  assert.match(page, /t\.processingValue/);
  assert.match(page, /role="alert"/);
  assert.match(page, /store\.notice === "membershipEnded"/);
});

test("membership styles use accent for active states and keep 44/48 doc link targets", () => {
  const css = readFileSync(
    new URL("../src/membership.css", import.meta.url),
    "utf8",
  );
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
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
    /\.membership-account-card\s*\{[^}]*border:\s*1px solid var\(--accent-border-strong\);[^}]*background:\s*var\(--accent-dim\);/,
    "the merged Plus card takes the accent border and tint",
  );
  assert.match(
    css,
    /\.membership-badge\.plus\s*\{[^}]*color:\s*var\(--accent-ink\);/,
    "the PLUS badge uses accent ink",
  );
  assert.match(
    css,
    /\.plan-card\.selected\s*\{[^}]*border-color:\s*var\(--accent-ink\);/,
    "the selected plan takes the accent border",
  );
  assert.match(css, /\.membership-change-card\s*\{/);
  assert.match(
    css,
    /\.change-hint\s*\{\s*margin:\s*0;\s*font-size:\s*12px;\s*line-height:\s*1\.5;\s*color:\s*var\(--text-muted\);\s*\}/,
    "the pending hint uses the muted 12px inline hint style",
  );
  assert.doesNotMatch(css, /\.membership-change-card\s*>\s*button/);
  assert.match(css, /\.membership-sync-card\s*\{/);
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.membership-sync-ring\s*\{\s*animation:\s*none;/,
    "the sync ring respects reduced motion",
  );
  assert.doesNotMatch(page, /\$300|¥\d/, "the page never hardcodes a price");
  assert.doesNotMatch(page, /membershipManageUrl|onManage/);
});

test("the membership footer renders the footer note and doc links", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const footerNote =/);
  assert.match(page, /t\.renewUnknownNote/);
  assert.match(page, /t\.autoRenewNoteTerm/);
  const footerAt = page.indexOf('<div className="membership-footer">');
  assert.ok(footerAt > 0, "membership footer exists");
  const footer = page.slice(footerAt);
  assert.match(footer, /\{footerNote\}/);
  assert.match(footer, /t\.bindingNoteShortFree/);
  assert.match(footer, /t\.bindingNoteShortPlus/);
  assert.match(footer, /t\.detailsToggle/);
  assert.match(footer, /t\.addressBindingNotePurchasable/);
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

test("S6 paywall navigation CTAs are primary and not purchase buttons", () => {
  assert.match(
    paywallSource,
    /canViewPlans && onOpenMembership \? \([\s\S]*?className="primary"[\s\S]*?t\.paywallViewPlans/,
  );
  assert.match(
    paywallSource,
    /\{\(processing \|\| active\) && onOpenMembership \? \([\s\S]*?className="primary"[\s\S]*?t\.paywallViewStatus/,
  );
  assert.doesNotMatch(
    paywallSource,
    /t\.subscribeAnnualWithPrice|t\.subscribeQuarterlyWithPrice|t\.subscribe\b|t\.paywallRestore|buyWithPrice|addWithPrice|paywallPrice|membership-price/,
  );
});

test("S6 failures render as alerts from the shared store", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const errorText = store\.error/);
  assert.match(page, /membershipErrorStrings\(store\.error\.code, t\.locale\)/);
  assert.match(page, /role="alert"/);
  const store = createMembershipStore();
  store.setError({ scope: "purchase", code: "PURCHASE_FAILED" });
  assert.equal(store.error?.code, "PURCHASE_FAILED");
  assert.equal(store.purchaseBlocked, false);
});

test("unknown entitlement is CHECKING and blocks purchase and Restore", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const topRaw = membershipTopState\(store, now\);/);
  assert.match(page, /top === "CHECKING" \|\| top === "CHECK_FAILED"/);
  assert.match(page, /top === "FREE" && !neutralHero \?/);
  assert.match(page, /top === "PLUS" && status \?/);
  const store = createMembershipStore();
  assert.equal(membershipTopState(store, 10), "CHECKING");
  store.beginPendingHydration();
  store.apply(status({ active: false, until: 0, tier: "", source: "" }), 1_000);
  assert.equal(
    membershipTopState(store, 1_000),
    "CHECKING",
    "a cached FREE answer waits for the pending hydrate",
  );
  store.completePendingHydration({ pending: false, count: 0 });
  assert.equal(membershipTopState(store, 1_000), "FREE");
  store.failPendingHydration();
  assert.equal(membershipTopState(store, 1_000), "CHECK_FAILED");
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
  assert.match(paywall, /useLayoutEffect/);
  assert.match(paywall, /const openerRef = useRef<HTMLElement \| null>\(null\);/);
  assert.match(paywall, /const openerCapturedRef = useRef\(false\);/);
  assert.match(paywall, /if \(!openerCapturedRef\.current\) \{\s*openerCapturedRef\.current = true;/);
  assert.match(paywall, /opener instanceof HTMLElement &&\s*opener !== document\.body &&\s*opener !== document\.documentElement\s*\? opener\s*: null/);
  assert.match(paywall, /const skipRestoreRef = useRef\(false\);/);
  assert.match(
    paywall,
    /if \(skipRestoreRef\.current\) \{\s*return;\s*\}\s*const opener = openerRef\.current;\s*if \(opener instanceof HTMLElement && opener\.isConnected\) \{\s*opener\.focus\(\);/,
  );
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
  assert.match(page, /function pickPlanFromKey\(event: KeyboardEvent<HTMLDivElement>\) \{\s*if \(!purchaseReady \|\| top !== "FREE"\) \{\s*return;\s*\}/);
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
  assert.match(paywall, /if \(onRetry\) \{/);
  assert.match(paywall, /t\.checkingFailed/);
});

test("the paywall cuts over to navigation and keeps touch targets at 44/48", () => {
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
  assert.match(page, /\{!canPurchase \? \(\s*<p className="membership-note">\{t\.purchaseUnavailable\}/);
  // The restore entry is no longer rendered on the purchasable FREE page;
  // subscribe remains the primary FREE action.
  assert.doesNotMatch(page, /t\.restoreHint|membership-restore-link|membership-restore-hint|\bt\.restore\b/);
  assert.match(page, /onClick=\{\(\) => void controller\.purchase\(plan\)\}/);
  assert.match(
    paywall,
    /\{platform === "ios" && !canViewPlans \? \(\s*<p className="membership-note">\{t\.purchaseUnavailable\}/,
  );
  assert.doesNotMatch(paywall, /onRestore|restoreUnavailable|offlineNote/);
  assert.match(
    paywall,
    /\bchecking \? \(\s*checkFailed \? \([\s\S]*?\) : \(/,
    "checking branch owns the check copy",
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
    /\.membership-paywall \.dialog-actions > button,\s*\.membership-manage \.dialog-actions > button \{\s*min-height: 48px;\s*width: 100%;/,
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

test("Android and desktop FREE paywalls show the platform note and a single Close", () => {
  assert.equal(
    membershipPlatformNote("android", MEMBERSHIP_STRINGS.en),
    MEMBERSHIP_STRINGS.en.androidNote,
  );
  assert.equal(
    membershipPlatformNote("macos", MEMBERSHIP_STRINGS.en),
    MEMBERSHIP_STRINGS.en.desktopNote,
  );
  assert.match(
    paywallSource,
    /\{!\(free && canViewPlans && onOpenMembership\) && platformNote \? \(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\) : null\}/,
  );
  assert.match(
    paywallSource,
    /\{free && canViewPlans && onOpenMembership \? \(\s*<p className="membership-note">\{t\.paywallRedirectNote\}/,
    "redirect note only renders with the plan CTA",
  );
  assert.match(
    paywallSource,
    /\bfree \? \(\s*canViewPlans && onOpenMembership \? \([\s\S]*?t\.paywallViewPlans[\s\S]*?t\.paywallNotNow[\s\S]*?\) : \([\s\S]*?\{t\.close\}/,
    "the fallback FREE branch has only the Close button",
  );
  assert.match(paywallSource, /\{t\.close\}/);
  assert.equal(MEMBERSHIP_STRINGS.en.close, "Close");
  assert.equal(MEMBERSHIP_STRINGS["zh-Hans"].close, "关闭");
  assert.doesNotMatch(
    paywallSource,
    /platform\.purchases|purchases\.products|loadProducts|productsView\(|controller\.purchase|controller\.restore/,
    "opening the gate never touches store products or transactions",
  );
});

test("removed paywall restore and inline notice copy are gone, short lock copy stays", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.ok(!("paywallRestore" in MEMBERSHIP_STRINGS[locale]));
    assert.ok(!("membersOnlyTitle" in STRINGS[locale].chat));
    assert.ok(!("membersOnlyBody" in STRINGS[locale].chat));
    assert.ok(STRINGS[locale].chat.membersOnlyShort.length > 0);
  }
  assert.equal(STRINGS.en.chat.membersOnlyShort, "Members only");
  assert.equal(STRINGS["zh-Hans"].chat.membersOnlyShort, "仅限会员");
  const i18nSource = readFileSync(
    new URL("../src/i18n.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(i18nSource, /membersOnlyTitle|membersOnlyBody/);
  assert.match(i18nSource, /membersOnlyShort:/);
});

/* -------------------------------------------------------------------------- */
/* v3.4 ownership-preflight state model, page state and copy (batch 1)       */
/* -------------------------------------------------------------------------- */

test("membershipPhase requires active===true and until strictly after now", () => {
  const store = createMembershipStore();
  store.apply(status({ active: false, until: 50_000, tier: "annual", source: "ios" }), 1_000);
  assert.equal(store.phase(2_000), "expired", "until alone never grants PLUS");
  assert.equal(membershipTopState(store, 2_000), "FREE");

  const plus = createMembershipStore();
  plus.apply(status({ active: true, until: 50_000 }), 1_000);
  assert.equal(plus.phase(49_999), "active");
  assert.equal(plus.phase(50_000), "expired");
});

test("apply clears conflict/probe/unbound on PLUS and detects wasActive via status.active", () => {
  const store = createMembershipStore();
  store.switchAccount("kl1phaseaddress");
  store.apply(status({ active: false, until: 0, tier: "", source: "" }), 1_000);
  assert.equal(membershipPageState(store, 1_000, false), "FREE");

  // A downgrade apply from active:false (even with future until) is not "wasActive".
  store.apply(status({ active: false, until: 9_000, tier: "annual", source: "ios" }), 2_000);
  assert.equal(store.notice, null, "no ended notice without a real active state");
  assert.equal(membershipTopState(store, 2_000), "FREE");

  store.apply(status({ active: true, until: 9_000 }), 3_000);
  assert.equal(membershipTopState(store, 3_000), "PLUS");
  store.setOwnershipConflict({
    kind: "expired_other",
    detectedVia: "preflight",
    checkedAt: 3_000,
    confirmed: true,
  });
  store.setPurchaseConflict({
    kind: null,
    confirmed: false,
    detectedVia: "purchase",
    at: 3_000,
  });
  store.setUnboundState("active");
  store.setUnboundEnded(true);
  store.setLocalExpiredOwn(true);
  store.setConflictHint({ kind: "purchase", at: 3_000 });
  store.beginProbe({ sync: false });
  assert.equal(store.entitlementProbe.status, "checking");

  // An active authoritative answer supersedes every probe/conflict state.
  store.apply(status({ active: true, until: 9_000 }), 4_000);
  assert.equal(store.ownershipConflict, null);
  assert.equal(store.purchaseConflict, null);
  assert.equal(store.unboundState, null);
  assert.equal(store.unboundEnded, false);
  assert.equal(store.localExpiredOwn, false);
  assert.equal(store.conflictHint, null);
  assert.equal(store.entitlementProbe.status, "idle");
  assert.equal(store.entitlementProbe.inFlight, false);
});

test("membershipPageState falls back to the legacy top state when !canPurchase", () => {
  const cases: Array<{
    setup: (store: MembershipStore) => void;
    top: MembershipTopState;
  }> = [
    { setup: () => {}, top: "CHECKING" },
    {
      setup: (store) => {
        store.markReadSettled();
        store.noteFailure();
      },
      top: "CHECK_FAILED",
    },
    {
      setup: (store) => {
        store.completePendingHydration({ pending: false, count: 0 });
        store.apply(status({ active: false, until: 0, tier: "", source: "" }), 1_000);
      },
      top: "FREE",
    },
    {
      setup: (store) => {
        store.completePendingHydration({ pending: false, count: 0 });
        store.apply(status({ active: true, until: 9_000 }), 1_000);
      },
      top: "PLUS",
    },
  ];
  for (const entry of cases) {
    const store = createMembershipStore();
    store.switchAccount("kl1androidaddress");
    entry.setup(store);
    const top = membershipTopState(store, 1_000);
    assert.equal(top, entry.top);
    // Android/desktop/web: Android note renders from FREE even with probe idle.
    assert.equal(membershipPageState(store, 1_000, false), entry.top);
    assert.equal(membershipPageState(store, 1_000), entry.top);
  }
});

test("membershipPageState (canPurchase) follows the v3.4 priority order", () => {
  const now = 5_000_000;
  // 1. No snapshot: operation/pending → PROCESSING, failed → CHECK_FAILED.
  const empty = createMembershipStore();
  empty.switchAccount("kl1stateaddress");
  assert.equal(membershipPageState(empty, now, true), "CHECKING");
  empty.setOperation({
    kind: "purchase",
    phase: "PURCHASING",
    fromEntitlement: "free",
    startedAt: now,
  });
  assert.equal(membershipPageState(empty, now, true), "PROCESSING");
  empty.setOperation(null);
  empty.failPendingHydration();
  assert.equal(membershipPageState(empty, now, true), "CHECK_FAILED");

  const make = () => {
    const store = createMembershipStore();
    store.switchAccount("kl1stateaddress");
    store.completePendingHydration({ pending: false, count: 0 });
    store.apply(status({ active: false, until: 0, tier: "", source: "" }), now);
    return store;
  };
  // Cached FREE + probe idle: first frame must be CHECKING (fail-closed).
  const free = make();
  assert.equal(membershipPageState(free, now, true), "CHECKING");
  free.beginProbe({ sync: false });
  assert.equal(membershipPageState(free, now, true), "CHECKING");
  free.failProbe({ reason: "local", failedAt: now, sync: false });
  assert.equal(membershipPageState(free, now, true), "PROBE_FAILED");
  // probe failed outranks a stale pending summary.
  free.setPendingSummary({ pending: true, count: 1, startedAt: now });
  assert.equal(membershipPageState(free, now, true), "PROBE_FAILED");
  free.setPendingSummary({ pending: false, count: 0 });
  free.completeProbeDone({ checkedAt: now });
  assert.equal(membershipPageState(free, now, true), "FREE");
  // Elapsed time never expires a done probe; only the controller's
  // unlock/scope reset turns the answer back to CHECKING.
  assert.equal(
    membershipPageState(free, now + 24 * 60 * 60 * 1000, true),
    "FREE",
  );
  free.resetProbeState();
  assert.equal(membershipPageState(free, now, true), "CHECKING");
  free.completeProbeDone({ checkedAt: now });
  assert.equal(membershipPageState(free, now, true), "FREE");
  // ownedSubmitting (owned-current sync) outranks pending.
  free.setOwnedSubmitting(true);
  free.setPendingSummary({ pending: true, count: 1, startedAt: now });
  assert.equal(membershipPageState(free, now, true), "PROCESSING");
  free.setOwnedSubmitting(false);
  free.setPendingSummary({ pending: false, count: 0 });
  // Stale pending (without operation) drives PROCESSING in normal FREE.
  free.setPendingSummary({ pending: true, count: 1, startedAt: now });
  assert.equal(membershipPageState(free, now, true), "PROCESSING");
  free.setPendingSummary({ pending: false, count: 0 });

  // Confirmed block/unbound outrank stale pending.
  const blocked = make();
  blocked.setPendingSummary({ pending: true, count: 1, startedAt: now });
  blocked.setOwnershipConflict({
    kind: "expired_other",
    detectedVia: "preflight",
    checkedAt: now,
    confirmed: true,
  });
  assert.equal(membershipPageState(blocked, now, true), "BLOCKED");
  blocked.setOwnershipConflict(null);
  blocked.setUnboundState("active");
  assert.equal(membershipPageState(blocked, now, true), "BLOCKED_UNBOUND");
  blocked.setUnboundState("unknown");
  assert.equal(membershipPageState(blocked, now, true), "BLOCKED_UNBOUND");

  // pendingHydration failed on cached FREE → CHECK_FAILED.
  const hydration = make();
  hydration.failPendingHydration();
  assert.equal(membershipPageState(hydration, now, true), "CHECK_FAILED");

  // PLUS wins over everything.
  const plus = make();
  plus.apply(status({ active: true, until: now + 60_000 }), now);
  plus.setPendingSummary({ pending: true, count: 1, startedAt: now });
  assert.equal(membershipPageState(plus, now, true), "PLUS");
});

test("resetProbeState clears conflict, probe and hint state", () => {
  const store = createMembershipStore();
  store.switchAccount("kl1resetaddress");
  store.completePendingHydration({
    pending: false,
    count: 0,
    conflictHint: { kind: "switch", at: 1_000 },
  });
  assert.deepEqual(store.conflictHint, { kind: "switch", at: 1_000 });
  store.setUnboundEnded(true);
  store.setLocalExpiredOwn(true);
  store.setOwnershipConflict({
    kind: "active_other",
    detectedVia: "purchase",
    checkedAt: 1_000,
    confirmed: false,
  });
  store.beginProbe({ sync: true });
  store.resetProbeState();
  assert.equal(store.conflictHint, null);
  assert.equal(store.unboundEnded, false);
  assert.equal(store.localExpiredOwn, false);
  assert.equal(store.ownershipConflict, null);
  assert.equal(store.purchaseConflict, null);
  assert.equal(store.unboundState, null);
  assert.equal(store.entitlementProbe.status, "idle");
  assert.equal(store.entitlementProbe.sync, false);
});

test("own conflict copy (v3.4 §2.7) is complete in both locales with curly apostrophes", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.equal(en.conflictNeutralTitle, "Membership not active");
  assert.equal(zh.conflictNeutralTitle, "会员未生效");
  assert.equal(en.conflictActiveTitle, "Subscription active on another Keel account");
  assert.equal(zh.conflictActiveTitle, "订阅正在另一个 Keel 账号生效");
  assert.equal(en.conflictExpiredTitle, "Subscription linked to another Keel account");
  assert.equal(zh.conflictExpiredTitle, "订阅绑定在另一个 Keel 账号");
  assert.match(en.conflictActiveBody, /^This Apple ID’s subscription is active on another Keel account\./);
  assert.match(en.conflictExpiredBody, /Subscribing again would keep the same subscription record and won’t activate/);
  assert.match(en.conflictUnknownBody, /can’t be linked to the current Keel account/);
  assert.equal(en.unboundActiveTitle, "Subscription still active in the App Store");
  assert.equal(zh.unboundActiveTitle, "订阅仍在 App Store 生效");
  assert.equal(en.unboundUnknownTitle, "Subscription record in the App Store");
  assert.equal(en.unboundEndedNote, "Your previous subscription has ended. You can subscribe again.");
  assert.equal(zh.unboundEndedNote, "此前的订阅已结束，可重新订阅。");
  assert.equal(
    en.conflictRecentPurchaseNote,
    "If you recently completed a purchase in the App Store and membership isn’t active, manage the subscription in the App Store or contact support.",
  );
  assert.equal(en.conflictPurchaseTitle, "The App Store completed this transaction — membership not active");
  assert.equal(zh.conflictPurchaseTitle, "App Store 已完成此次交易，但会员未生效");
  assert.match(en.conflictPurchaseBodyUnconfirmed, /isn’t active on the current Keel account\. Don’t purchase again\./);
  assert.match(en.conflictPurchaseBody, /belongs to another Keel account and isn’t active/);
  assert.equal(en.conflictManageStore, "Manage subscription in the App Store");
  assert.equal(zh.conflictManageStore, "在 App Store 中管理订阅");
  assert.equal(en.conflictRecheck, "Check again");
  assert.equal(zh.conflictRecheck, "重新检查");
  assert.equal(en.conflictRechecking, "Checking…");
  assert.equal(zh.conflictRechecking, "正在检查…");
  assert.equal(en.conflictSupport, "Contact support");
  assert.equal(zh.conflictSupport, "联系支持");
  assert.equal(zh.checkingEntitlement, "正在检查订阅状态…");
  assert.equal(en.probeFailedTitle, "Couldn’t check your subscription status");
  assert.equal(zh.probeFailedTitle, "暂时无法确认订阅状态");
  assert.equal(en.probeFailedRetry, "Try again");
  assert.equal(zh.probeFailedRetry, "重试");
  assert.equal(
    en.expiredOwnNote("Jan 1, 2027, 7:19 AM"),
    "Plus ended on Jan 1, 2027, 7:19 AM. You can subscribe again.",
  );
  assert.equal(
    zh.expiredOwnNote("2027年1月1日 07:19"),
    "Plus 已于 2027年1月1日 07:19 到期，可重新订阅。",
  );
  // Rewritten legacy strings: no more "cancel then resubscribe" guidance.
  assert.equal(
    en.restoreNone,
    "No purchases to restore. If this subscription belongs to another Keel account, it can’t be restored to the current account. Manage it in the App Store or sign in with the original Keel account.",
  );
  assert.equal(
    zh.restoreNone,
    "没有可恢复的购买。若此订阅属于另一个 Keel 账号，无法在当前账号恢复；请在 App Store 管理订阅或使用原 Keel 账号登录。",
  );
  assert.equal(
    en.errorConflict,
    "This subscription is linked to another Keel account or can’t be linked to the current account. Manage it in the App Store, sign in with the original Keel account, or contact support.",
  );
  assert.equal(
    zh.errorConflict,
    "该订阅已绑定另一个 Keel 账号，或无法关联到当前账号。可在 App Store 管理订阅、使用原 Keel 账号登录，或联系支持。",
  );
  // Platform split: Android/desktop keep the generic store wording; only the
  // canPurchase/iOS variants mention the App Store.
  assert.equal(
    en.addressBindingNote,
    "Subscription benefits are bound to this address. After deleting your server account or changing addresses, the original subscription can’t be restored or used; cancel it in the store before subscribing again.",
  );
  assert.equal(
    zh.addressBindingNote,
    "订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法恢复或使用；再订阅前请先在商店取消当前订阅。",
  );
  assert.match(en.addressBindingNotePurchasable, /Manage it in the App Store/);
  assert.match(zh.addressBindingNotePurchasable, /可在 App Store 管理订阅/);
  assert.equal(en.membershipEnded, "Your membership has ended. You can subscribe again.");
  assert.equal(zh.membershipEnded, "会员已到期，可重新订阅。");
  // No stray straight apostrophes in the new copy.
  for (const key of [
    "conflictActiveBody",
    "conflictExpiredBody",
    "conflictUnknownBody",
    "unboundActiveBody",
    "unboundUnknownBody",
    "conflictRecentPurchaseNote",
    "conflictPurchaseBodyUnconfirmed",
    "conflictPurchaseBody",
    "conflictSupportGuide",
    "conflictLoginHint",
    "probeFailedTitle",
    "probeFailedBody",
    "restoreNone",
    "addressBindingNotePurchasable",
    "errorConflict",
  ] as const) {
    assert.doesNotMatch(en[key], /'/, `en.${key} uses curly apostrophes`);
  }
});
