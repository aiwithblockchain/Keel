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
  preGateRefresh,
  refreshMembership,
  shouldRefreshOnForeground,
  startMembershipRefreshLoop,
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
test("CoreProvider feeds the session address into switchAccount", () => {
  assert.match(
    coreProvider,
    /useMembership\(\)|createMembershipStore\(\)/,
    "the provider owns the shared membership store",
  );
  assert.match(
    coreProvider,
    /switchAccount\(\s*getSessionView\(\)\.address\s*\)/,
    "every read of the session view is forwarded to switchAccount",
  );
  assert.match(
    coreProvider,
    /subscribeSessionView\(/,
    "address changes are subscribed, not polled",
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
    /usePlatform\(\)/,
    "the provider reads the adapter from PlatformProvider, not KeelApp",
  );
});

test("switchAccount clears only when the address actually changes", () => {
  const guard = membershipSource.indexOf("address === this.#address");
  assert.notEqual(guard, -1, "the address guard must stay in place");
  const clearCall = membershipSource.indexOf("this.clear()", guard);
  assert.notEqual(clearCall, -1, "a changed address clears the cache");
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
    /platform !== "ios" \? \(/,
    "the non-iOS note keys off platform, not canPurchase",
  );
  assert.doesNotMatch(
    paywallSource,
    /!canPurchase \? <p className="membership-note">/,
    "canPurchase must not decide the note",
  );
});

// S5: the paywall gates only the purchase. Restore purchases stays reachable
// (and honest about missing wiring) whether or not the host can sell yet, and
// one-time memberships have no Manage action at all.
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
    "one-time purchases have no Manage action",
  );
  assert.doesNotMatch(
    paywallSource,
    /showRestore = canPurchase/,
    "the old one-gate shape is gone",
  );
  assert.match(
    paywallSource,
    /disabled=\{busy \|\| typeof onRestore !== "function"\}/,
    "a missing restore adapter renders disabled, not missing",
  );
  assert.match(
    paywallSource,
    /\{typeof onRestore !== "function" \? \(\s*<p className="membership-note">\{t\.restoreUnavailable\}/,
    "the disabled Restore button explains itself",
  );
});

test("the membership copy covers both one-time plans", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(en.plusTitle, "Plus membership");
  assert.equal(en.badgeFree, "FREE");
  assert.equal(en.badgePlus, "PLUS");
  assert.equal(en.planQuarterlyLabel, "3 months");
  assert.equal(en.planAnnualLabel, "12 months");
  assert.equal(en.planQuarterlySub, "90 days, one-time");
  assert.equal(en.planAnnualSub, "365 days, one-time");
  assert.equal(en.bestValue, "Best value");
  assert.equal(en.priceQuarterly("$90"), "$90 / 3 months");
  assert.equal(en.priceAnnual("$300"), "$300 / year");
  assert.equal(en.memberUntil("2027-12-07"), "Member until 2027-12-07");
  assert.equal(en.endsInDays(1), "Ends in 1 day");
  assert.equal(en.endsInDays(3), "Ends in 3 days");
  assert.equal(
    en.paywallBody,
    "Sending photos or voice messages requires membership. It is a one-time purchase; it does not auto-renew.",
  );
  assert.equal(en.buyWithPrice("3 months", "$90"), "Buy 3 months — $90");
  assert.equal(en.addWithPrice("12 months", "$300"), "Add 12 months — $300");
  assert.equal(
    en.oneTimeNote,
    "One-time purchase, no auto-renewal. Buying again before it ends adds time.",
  );
  assert.equal(
    en.offlineNote,
    "Offline — purchases and Restore need a connection.",
  );
  assert.equal(
    en.lede,
    "Send photos and voice messages. Receiving is always free. Membership follows this address.",
  );
  assert.equal(zh.plusTitle, "Plus 会员");
  assert.equal(zh.priceAnnual("¥198"), "¥198 / 年");
  assert.equal(zh.badgePlus, "PLUS");
  assert.equal(zh.oneTimeNote, "一次性购买，不会自动续订；到期前再次购买会顺延时长。");
});

test("the membership page starts on the annual plan with two cards", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /useState<MembershipPlan>\("annual"\)/);
  assert.match(page, /aria-label=\{t\.planGroup\}/);
  assert.match(page, /aria-pressed=\{selected\}/);
  assert.doesNotMatch(
    page,
    /role="radiogroup"|role="radio"/,
    "plan cards are toggle buttons, not half radio semantics",
  );
  assert.match(
    page,
    /disabled=\{purchasing\}/,
    "plan cards lock while a purchase is in flight",
  );
  assert.match(
    page,
    /!restoring && !purchasing/,
    "Restore waits for the purchase to settle",
  );
  assert.match(page, /id: "quarterly"/);
  assert.match(page, /id: "annual"/);
  assert.match(page, /t\.bestValue/);
  assert.match(page, /t\.buyWithPrice\(planLabel, price\)/);
  assert.match(page, /t\.addWithPrice\(planLabel, price\)/);
  assert.match(page, /onPurchase\?\.\(plan\)/, "purchases carry the plan");
  assert.doesNotMatch(page, /\$90|¥\d/, "the page never hardcodes a price");
});

test("membership styles keep brass for values and Signal for doc links", () => {
  const css = readFileSync(
    new URL("../src/membership.css", import.meta.url),
    "utf8",
  );
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.equal(
    css.match(/--signal/g)?.length,
    1,
    "Signal appears only on the footer doc links",
  );
  assert.match(
    css,
    /\.membership-link\s*\{[^}]*color:\s*var\(--signal\);/,
    "the footer links keep the Signal link color",
  );
  assert.match(
    css,
    /\.membership-card\.plus\s*\{\s*border-color:\s*var\(--brass\);\s*background:\s*var\(--brass-dim\);/,
    "the Plus card takes the brass border and tint",
  );
  assert.match(
    css,
    /\.membership-badge\.plus\s*\{[^}]*color:\s*var\(--brass\);/,
    "the PLUS badge is brass",
  );
  assert.match(
    css,
    /\.plan-card\.selected\s*\{\s*border-color:\s*var\(--brass\);/,
    "the selected plan takes the brass border",
  );
  assert.doesNotMatch(
    page,
    /\$300|¥\d/,
    "the page never hardcodes a price",
  );
  assert.doesNotMatch(page, /membershipManageUrl|onManage/);
});

test("the membership footer renders the one-time note and doc links", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  // The one-time note and doc links live in the footer (landed before 0.3.1).
  const footerAt = page.indexOf('<div className="membership-footer">');
  assert.ok(footerAt > 0, "membership footer exists");
  const footer = page.slice(footerAt);
  assert.match(footer, /t\.oneTimeNote/);
  assert.match(footer, /\{onOpenDoc \? \(/);
  assert.match(footer, /onOpenDoc\("terms"\)/);
  assert.match(footer, /onOpenDoc\("privacy"\)/);
  assert.match(footer, /t\.termsLink/);
  assert.match(footer, /t\.privacyLink/);
  assert.match(
    settings,
    /<MembershipPage[\s\S]*?onOpenDoc=\{openDoc\}/,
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

test("S6 paywall Buy is the primary button", () => {
  const upgradeButton = sliceBetween(
    paywallSource,
    "{show.upgrade ? (",
    ") : null}",
  );
  assert.match(upgradeButton, /className="primary"/);
  assert.match(
    upgradeButton,
    /t\.buyWithPrice\(t\.planAnnualLabel, price\)/,
    "the single plan is named on the button",
  );
  assert.doesNotMatch(paywallSource, /paywallPrice|membership-price/);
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

test("S6 unknown entitlement keeps Free but blocks the purchase", () => {
  const page = readFileSync(
    new URL("../src/MembershipPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /const phase = membershipPhase\(snapshot, Date\.now\(\)\)/);
  assert.match(page, /const active = phase === "active"/);
  assert.match(page, /phase !== "unknown"/, "the purchase waits for a real answer");
});



