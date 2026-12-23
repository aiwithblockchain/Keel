import assert from "node:assert/strict";
import test from "node:test";

import type {
  PlatformAdapter,
  VoiceRouteCapabilities,
  VoiceRouteChoice,
  VoiceRouteEvent,
} from "@keel/contracts";

import {
  VoiceRouteSession,
  createVoiceRouteSession,
  type VoiceRouteSessionCallbacks,
} from "../src/voiceRouteSession.ts";

const DEFAULT_CAPS: VoiceRouteCapabilities = {
  supported: true,
  formFactor: "handset",
  hasEarpiece: true,
  hasProximity: true,
  external: "none",
  audible: true,
};

interface FakeOptions {
  kind?: string;
  caps?: Partial<VoiceRouteCapabilities> | "missing" | "reject";
  capabilitiesImpl?: () => Promise<VoiceRouteCapabilities>;
  setRouteMissing?: boolean;
  setRoute?: (route: VoiceRouteChoice) => Promise<boolean>;
  subscribeMissing?: boolean;
  proximityReject?: boolean;
}

function createFake(options: FakeOptions = {}) {
  const setCalls: VoiceRouteChoice[] = [];
  const proximityCalls: boolean[] = [];
  const listeners = new Set<(event: VoiceRouteEvent) => void>();
  let subscriptionCount = 0;
  let unsubscribed = 0;
  let releaseCalls = 0;
  let capabilitiesCalls = 0;

  const platform: Record<string, unknown> = { kind: options.kind ?? "ios" };
  if (options.capabilitiesImpl) {
    const capabilitiesImpl = options.capabilitiesImpl;
    platform.getVoiceRouteCapabilities = async () => {
      capabilitiesCalls += 1;
      return capabilitiesImpl();
    };
  } else if (options.caps !== "missing") {
    platform.getVoiceRouteCapabilities = async () => {
      capabilitiesCalls += 1;
      const caps = options.caps;
      if (caps === "reject") {
        throw new Error("capabilities unavailable");
      }
      return {
        ...DEFAULT_CAPS,
        ...(caps === undefined || caps === "missing" ? {} : caps),
      };
    };
  }
  if (options.setRouteMissing !== true) {
    platform.setVoiceRoute = async (input: { route: VoiceRouteChoice }) => {
      setCalls.push(input.route);
      if (options.setRoute) {
        return options.setRoute(input.route);
      }
      return true;
    };
  }
  platform.proximityEnable = async (active: boolean) => {
    proximityCalls.push(active);
    if (active && options.proximityReject === true) {
      throw new Error("proximity rejected");
    }
  };
  platform.releaseAudio = async () => {
    releaseCalls += 1;
  };
  if (options.subscribeMissing !== true) {
    platform.subscribeVoiceRoute = (
      handler: (event: VoiceRouteEvent) => void,
    ) => {
      subscriptionCount += 1;
      listeners.add(handler);
      return () => {
        unsubscribed += 1;
        listeners.delete(handler);
      };
    };
  }

  const emit = (event: VoiceRouteEvent) => {
    for (const listener of [...listeners]) {
      listener(event);
    }
  };

  return {
    platform: platform as unknown as PlatformAdapter,
    emit,
    setCalls,
    proximityCalls,
    get subscriptionCount() {
      return subscriptionCount;
    },
    get unsubscribed() {
      return unsubscribed;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    get capabilitiesCalls() {
      return capabilitiesCalls;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeSession(
  fake: ReturnType<typeof createFake>,
  callbacks: VoiceRouteSessionCallbacks = {},
) {
  return new VoiceRouteSession(fake.platform, callbacks);
}

test("missing capabilities degrade to speaker-only without route calls", async () => {
  const fake = createFake({ caps: "missing", subscribeMissing: true });
  const session = makeSession(fake);
  await session.start();
  const snap = session.getSnapshot();
  assert.equal(snap.supported, false);
  assert.equal(snap.formFactor, "tablet");
  assert.equal(snap.hasEarpiece, false);
  assert.equal(snap.hasProximity, false);
  assert.equal(snap.external, "none");
  assert.equal(snap.audible, true);
  assert.equal(snap.toggleVisible, false);
  const attempt = await session.beginAttempt({ resume: false });
  assert.deepEqual(attempt, { ok: true, route: "speaker" });
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);
  assert.deepEqual(await session.toggleRoute(), {
    applied: false,
    hintKey: null,
  });
});

test("Android without voice routing plays on speaker with controls hidden", async () => {
  const fake = createFake({ kind: "android", caps: { supported: false } });
  const session = makeSession(fake);
  await session.start();
  let snap = session.getSnapshot();
  assert.equal(snap.supported, false);
  assert.equal(snap.formFactor, "handset");
  assert.equal(snap.hasEarpiece, true);
  assert.equal(snap.hasProximity, true);
  assert.equal(snap.audible, true);
  assert.equal(snap.route, null);
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.proximityEnabled, false);
  assert.equal(snap.shieldVisible, false);
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: true,
    route: "speaker",
  });
  assert.equal(session.getSnapshot().route, "speaker");
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);
  session.markPlaying();
  snap = session.getSnapshot();
  assert.equal(snap.route, "speaker");
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.proximityEnabled, false);
  assert.deepEqual(await session.toggleRoute(), {
    applied: false,
    hintKey: null,
  });
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);
});

test("supported=false keeps real capabilities and audibility updates without setRoute", async () => {
  const fake = createFake({
    kind: "android",
    caps: {
      supported: false,
      formFactor: "handset",
      hasEarpiece: true,
      hasProximity: true,
      external: "none",
      audible: false,
    },
  });
  const session = makeSession(fake);
  await session.start();
  let snap = session.getSnapshot();
  assert.equal(snap.supported, false);
  assert.equal(snap.formFactor, "handset");
  assert.equal(snap.hasEarpiece, true);
  assert.equal(snap.hasProximity, true);
  assert.equal(snap.audible, false);
  assert.equal(snap.mutedHintKey, "chat.voiceMutedHint");
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.proximityEnabled, false);
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: false,
    hintKey: "chat.voiceMutedHint",
  });
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);

  fake.emit({ type: "audibility", audible: true });
  snap = session.getSnapshot();
  assert.equal(snap.audible, true);
  assert.equal(snap.mutedHintKey, null);
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: true,
    route: "speaker",
  });
  session.markPlaying();
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);

  fake.emit({ type: "audibility", audible: false });
  snap = session.getSnapshot();
  assert.equal(snap.route, "speaker");
  assert.equal(snap.mutedHintKey, "chat.voiceMutedHint");
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.proximityEnabled, false);
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);

  fake.emit({ type: "audibility", audible: true });
  snap = session.getSnapshot();
  assert.equal(snap.mutedHintKey, null);
  assert.equal(snap.route, "speaker");
});

test("supported=false routes to external on connect and back to speaker on disconnect", async () => {
  const fake = createFake({
    kind: "android",
    caps: {
      supported: false,
      formFactor: "tablet",
      hasEarpiece: false,
      hasProximity: false,
      external: "none",
      audible: true,
    },
  });
  const session = makeSession(fake);
  await session.start();
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: true,
    route: "speaker",
  });
  session.markPlaying();
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);

  fake.emit({ type: "externalRoute", external: "wired" });
  fake.emit({ type: "routeApplied", route: "external", external: "wired" });
  let snap = session.getSnapshot();
  assert.equal(snap.external, "wired");
  assert.equal(snap.route, "external");
  assert.equal(snap.reportedRoute, "external");
  assert.equal(snap.externalLineVisible, true);
  assert.equal(snap.externalLineKey, "chat.playingThroughHeadphones");
  assert.equal(snap.toggleVisible, false);
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);

  fake.emit({ type: "audibility", audible: false });
  snap = session.getSnapshot();
  assert.equal(snap.mutedHintKey, null);

  fake.emit({ type: "externalRoute", external: "none" });
  fake.emit({ type: "routeApplied", route: "speaker", external: "none" });
  snap = session.getSnapshot();
  assert.equal(snap.external, "none");
  assert.equal(snap.route, "speaker");
  assert.equal(snap.reportedRoute, "speaker");
  assert.equal(snap.externalLineVisible, false);
  assert.equal(snap.mutedHintKey, "chat.voiceMutedHint");
  assert.equal(snap.toggleVisible, false);
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);
});

test("malformed capabilities fall back to the safe unsupported default", async () => {
  // The fallback snapshot reports tablet (formerly desktop-web); both behave
  // speaker-only, so only this snapshot formFactor value changed.
  const malformed = [
    { supported: false, formFactor: "handset" },
    { ...DEFAULT_CAPS, formFactor: "invalid" },
    { ...DEFAULT_CAPS, external: "unknown" },
    { ...DEFAULT_CAPS, supported: "false" },
    { ...DEFAULT_CAPS, hasEarpiece: 1 },
    { ...DEFAULT_CAPS, audible: "yes" },
  ];
  for (const raw of malformed) {
    const fake = createFake({
      capabilitiesImpl: async () =>
        raw as unknown as VoiceRouteCapabilities,
    });
    const session = makeSession(fake);
    await session.start();
    const snap = session.getSnapshot();
    assert.equal(snap.supported, false);
    assert.equal(snap.formFactor, "tablet");
    assert.equal(snap.hasEarpiece, false);
    assert.equal(snap.hasProximity, false);
    assert.equal(snap.external, "none");
    assert.equal(snap.audible, true);
    assert.deepEqual(await session.beginAttempt({ resume: false }), {
      ok: true,
      route: "speaker",
    });
    assert.equal(fake.setCalls.length, 0);
    assert.equal(fake.proximityCalls.length, 0);
    session.dispose();
  }
});

test("capability failure falls back but still subscribes and unsubscribes", async () => {
  const fake = createFake({ caps: "reject" });
  const session = makeSession(fake);
  await session.start();
  assert.equal(fake.capabilitiesCalls, 1);
  assert.equal(fake.subscriptionCount, 1);
  const snap = session.getSnapshot();
  assert.equal(snap.supported, false);
  assert.equal(snap.formFactor, "tablet");
  assert.equal(snap.hasEarpiece, false);
  assert.equal(snap.hasProximity, false);
  assert.equal(snap.external, "none");
  assert.equal(snap.audible, true);
  session.dispose();
  assert.equal(fake.unsubscribed, 1);
  session.dispose();
  assert.equal(fake.unsubscribed, 1);
  assert.equal(fake.releaseCalls, 1);
});

test("supported without setVoiceRoute fails closed", async () => {
  const fake = createFake({ setRouteMissing: true });
  const session = makeSession(fake);
  await session.start();
  assert.equal(session.getSnapshot().supported, false);
  const attempt = await session.beginAttempt({ resume: false });
  assert.deepEqual(attempt, { ok: true, route: "speaker" });
  assert.equal(fake.proximityCalls.length, 0);
});

test("serial route queue: latest intent supersedes the pending toggle", async () => {
  const held: Array<ReturnType<typeof deferred<boolean>>> = [];
  let hold = false;
  const fake = createFake({
    setRoute: () => {
      if (!hold) {
        return Promise.resolve(true);
      }
      const next = deferred<boolean>();
      held.push(next);
      return next.promise;
    },
  });
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  hold = true;

  const firstToggle = session.toggleRoute(); // speaker in flight
  await flush();
  const secondToggle = session.toggleRoute(); // earpiece queued
  await flush();
  assert.deepEqual(fake.setCalls, ["earpiece", "speaker"]);
  assert.equal(held.length, 1);

  held[0].resolve(true);
  await flush();
  assert.deepEqual(fake.setCalls, ["earpiece", "speaker", "earpiece"]);
  assert.equal(held.length, 2);
  held[1].resolve(true);

  const [firstResult, secondResult] = await Promise.all([
    firstToggle,
    secondToggle,
  ]);
  assert.deepEqual(firstResult, { applied: false, hintKey: null });
  assert.deepEqual(secondResult, { applied: true, hintKey: null });
  assert.equal(session.getSnapshot().manualRoute, "default");
});

test("awaited route failure rolls back once and returns the hint without onHint", async () => {
  let mode: "ok" | "false" | "reject" = "ok";
  const hints: string[] = [];
  const fake = createFake({
    setRoute: async () => {
      if (mode === "false") {
        mode = "ok";
        return false;
      }
      if (mode === "reject") {
        mode = "ok";
        throw new Error("route rejected");
      }
      return true;
    },
  });
  const session = makeSession(fake, {
    onHint: (key) => hints.push(key),
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();

  mode = "false";
  const failed = await session.toggleRoute();
  assert.deepEqual(failed, { applied: false, hintKey: "chat.voiceRouteFailed" });
  assert.deepEqual(hints, []);
  let snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.phase, "playing");

  mode = "reject";
  const rejected = await session.toggleRoute();
  assert.deepEqual(rejected, {
    applied: false,
    hintKey: "chat.voiceRouteFailed",
  });
  assert.deepEqual(hints, []);
  snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.phase, "playing");
});

test("routeFailed events are diagnostic only: no second rollback or hint", async () => {
  const hints: string[] = [];
  const fake = createFake();
  const session = makeSession(fake, {
    onHint: (key) => hints.push(key),
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute();
  const callsBefore = fake.setCalls.length;
  fake.emit({ type: "routeFailed", requested: "earpiece", reason: "route" });
  assert.equal(hints.length, 0);
  assert.equal(fake.setCalls.length, callsBefore);
  const snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "speaker");
  assert.deepEqual(snap.lastRouteFailure, {
    requested: "earpiece",
    reason: "route",
  });
});

test("an external change during an in-flight apply recomputes and re-sends", async () => {
  const held: Array<ReturnType<typeof deferred<boolean>>> = [];
  let hold = false;
  const fake = createFake({
    setRoute: () => {
      if (!hold) {
        return Promise.resolve(true);
      }
      const next = deferred<boolean>();
      held.push(next);
      return next.promise;
    },
  });
  const session = makeSession(fake);
  await session.start();
  hold = true;
  const attempt = session.beginAttempt({ resume: false });
  assert.equal(held.length, 1);
  assert.deepEqual(fake.setCalls, ["earpiece"]);

  fake.emit({ type: "externalRoute", external: "wired" });
  fake.emit({ type: "routeApplied", route: "external", external: "wired" });
  held[0].resolve(true);
  await flush();
  assert.deepEqual(fake.setCalls, ["earpiece", "earpiece"]);
  assert.equal(held.length, 2);
  held[1].resolve(true);

  assert.deepEqual(await attempt, { ok: true, route: "external" });
  const snap = session.getSnapshot();
  assert.equal(snap.external, "wired");
  assert.equal(snap.route, "external");
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.externalLineVisible, true);
  assert.equal(snap.externalLineKey, "chat.playingThroughHeadphones");
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.reportedRoute, "external");
  assert.deepEqual(fake.proximityCalls, [true, false]);
});

test("external connect resets the manual choice; disconnect falls back per device", async () => {
  const fake = createFake();
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker
  assert.equal(session.getSnapshot().manualRoute, "speaker");

  fake.emit({ type: "externalRoute", external: "bluetooth" });
  fake.emit({
    type: "routeApplied",
    route: "external",
    external: "bluetooth",
  });
  await flush();
  let snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.external, "bluetooth");
  assert.equal(snap.route, "external");
  assert.equal(snap.externalLineKey, "chat.playingThroughBluetooth");
  assert.equal(snap.toggleVisible, false);
  assert.equal(fake.setCalls.at(-1), "earpiece");

  fake.emit({ type: "externalRoute", external: "none" });
  fake.emit({ type: "routeApplied", route: "earpiece", external: "none" });
  await flush();
  snap = session.getSnapshot();
  assert.equal(snap.external, "none");
  assert.equal(snap.externalLineVisible, false);
  assert.equal(snap.route, "earpiece");
  assert.equal(snap.toggleVisible, true);
  assert.equal(fake.setCalls.at(-1), "earpiece");

  // Devices without an earpiece never show the line and fall back to speaker.
  const tablet = createFake({
    caps: {
      formFactor: "tablet",
      hasEarpiece: false,
      hasProximity: false,
    },
  });
  const tabletSession = makeSession(tablet);
  await tabletSession.start();
  assert.deepEqual(await tabletSession.beginAttempt({ resume: false }), {
    ok: true,
    route: "speaker",
  });
  tablet.emit({ type: "externalRoute", external: "car" });
  tablet.emit({ type: "routeApplied", route: "external", external: "car" });
  await flush();
  assert.equal(tabletSession.getSnapshot().route, "external");
  assert.equal(tabletSession.getSnapshot().externalLineVisible, false);
  tablet.emit({ type: "externalRoute", external: "none" });
  tablet.emit({ type: "routeApplied", route: "speaker", external: "none" });
  await flush();
  assert.equal(tabletSession.getSnapshot().route, "speaker");
  assert.equal(tabletSession.getSnapshot().manualRoute, "default");
});

test("default earpiece: near/far keeps earpiece, shows shield, never re-routes", async () => {
  const fake = createFake();
  const session = makeSession(fake);
  await session.start();
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: true,
    route: "earpiece",
  });
  assert.equal(session.getSnapshot().phase, "starting");
  session.markPlaying();
  assert.equal(session.getSnapshot().phase, "playing");
  assert.deepEqual(fake.proximityCalls, [true]);

  fake.emit({ type: "proximity", near: true });
  let snap = session.getSnapshot();
  assert.equal(snap.shieldVisible, true);
  assert.equal(snap.route, "earpiece");
  assert.equal(snap.manualRoute, "default");
  await flush();
  assert.deepEqual(fake.setCalls, ["earpiece"]);

  fake.emit({ type: "proximity", near: false });
  snap = session.getSnapshot();
  assert.equal(snap.shieldVisible, false);
  assert.equal(snap.route, "earpiece");
  assert.deepEqual(fake.setCalls, ["earpiece"]);
  assert.deepEqual(fake.proximityCalls, [true]);
});

test("manual speaker: near switches to earpiece, far restores speaker, preference kept", async () => {
  const fake = createFake();
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute();
  assert.deepEqual(fake.setCalls, ["earpiece", "speaker"]);

  fake.emit({ type: "proximity", near: true });
  await flush();
  assert.deepEqual(fake.setCalls, ["earpiece", "speaker", "earpiece"]);
  let snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "speaker");
  assert.equal(snap.route, "earpiece");
  assert.equal(snap.shieldVisible, true);
  assert.equal(snap.toggleVisible, true);

  fake.emit({ type: "proximity", near: false });
  await flush();
  assert.deepEqual(fake.setCalls, [
    "earpiece",
    "speaker",
    "earpiece",
    "speaker",
  ]);
  snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "speaker");
  assert.equal(snap.route, "speaker");
  assert.equal(snap.shieldVisible, false);
});

test("proximity enables only when supported with a sensor and is deduped", async () => {
  const fake = createFake();
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  session.markPlaying();
  assert.deepEqual(fake.proximityCalls, [true]);
  session.pause();
  assert.deepEqual(fake.proximityCalls, [true, false]);
  session.suspend();
  assert.deepEqual(fake.proximityCalls, [true, false]);

  const noSensor = createFake({ caps: { hasProximity: false } });
  const noSensorSession = makeSession(noSensor);
  await noSensorSession.start();
  await noSensorSession.beginAttempt({ resume: false });
  noSensorSession.markPlaying();
  assert.equal(noSensorSession.getSnapshot().proximityEnabled, false);
  assert.deepEqual(noSensor.proximityCalls, []);
  noSensor.emit({ type: "proximity", near: true });
  assert.equal(noSensorSession.getSnapshot().shieldVisible, false);
});

test("pause keeps the manual route and releases; resume re-applies speaker", async () => {
  const fake = createFake();
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker
  session.pause();
  let snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.manualRoute, "speaker");
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.proximityEnabled, false);
  assert.equal(fake.releaseCalls, 1);
  assert.deepEqual(fake.proximityCalls, [true, false]);

  const resumed = await session.beginAttempt({ resume: true });
  assert.deepEqual(resumed, { ok: true, route: "speaker" });
  assert.equal(fake.setCalls.at(-1), "speaker");
  snap = session.getSnapshot();
  assert.equal(snap.phase, "starting");
  assert.equal(snap.manualRoute, "speaker");
  assert.equal(snap.proximityEnabled, true);
  assert.deepEqual(fake.proximityCalls, [true, false, true]);
});

test("interruption pauses in place and resets the next resume to earpiece", async () => {
  let pauses = 0;
  const fake = createFake();
  const session = makeSession(fake, {
    onPauseRequested: () => {
      pauses += 1;
    },
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker

  fake.emit({ type: "interruption", phase: "began" });
  assert.equal(pauses, 1);
  let snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.interrupted, true);
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.proximityEnabled, false);
  assert.equal(fake.releaseCalls, 1);
  assert.deepEqual(fake.proximityCalls, [true, false]);

  fake.emit({ type: "interruption", phase: "ended" });
  snap = session.getSnapshot();
  assert.equal(snap.interrupted, false);
  assert.equal(snap.phase, "paused");
  assert.equal(fake.releaseCalls, 1);

  const resumed = await session.beginAttempt({ resume: true });
  assert.deepEqual(resumed, { ok: true, route: "earpiece" });
  assert.equal(fake.setCalls.at(-1), "earpiece");
  assert.equal(session.getSnapshot().manualRoute, "default");
});

test("system audio pause follows the interruption path and is idempotent", async () => {
  let pauses = 0;
  const fake = createFake();
  const session = makeSession(fake, {
    onPauseRequested: () => {
      pauses += 1;
    },
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker
  assert.equal(session.getSnapshot().manualRoute, "speaker");

  session.handleAudioPaused();
  assert.equal(pauses, 1);
  let snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.interrupted, true);
  assert.equal(snap.toggleVisible, false);
  assert.equal(snap.proximityEnabled, false);
  assert.equal(snap.shieldVisible, false);
  assert.equal(fake.releaseCalls, 1);
  assert.deepEqual(fake.proximityCalls, [true, false]);
  assert.deepEqual(fake.setCalls, ["earpiece", "speaker"]);

  // Duplicate pause events are no-ops.
  session.handleAudioPaused();
  assert.equal(pauses, 1);
  assert.equal(fake.releaseCalls, 1);

  fake.emit({ type: "interruption", phase: "ended" });
  snap = session.getSnapshot();
  assert.equal(snap.interrupted, false);
  assert.equal(snap.phase, "paused");
  assert.equal(fake.releaseCalls, 1);
  assert.equal(fake.setCalls.length, 2);

  const resumed = await session.beginAttempt({ resume: true });
  assert.deepEqual(resumed, { ok: true, route: "earpiece" });
  assert.equal(fake.setCalls.at(-1), "earpiece");
  assert.equal(session.getSnapshot().manualRoute, "default");
});

test("system audio pause while starting cancels the attempt and pauses", async () => {
  const held = deferred<boolean>();
  let pauses = 0;
  const fake = createFake({ setRoute: () => held.promise });
  const session = makeSession(fake, {
    onPauseRequested: () => {
      pauses += 1;
    },
  });
  await session.start();
  const attempt = session.beginAttempt({ resume: false });
  assert.equal(session.getSnapshot().phase, "starting");

  session.handleAudioPaused();
  assert.equal(pauses, 1);
  assert.equal(fake.releaseCalls, 1);
  let snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.interrupted, true);
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.proximityEnabled, false);

  held.resolve(true);
  assert.deepEqual(await attempt, { ok: false, hintKey: null });
  await flush();
  snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.interrupted, true);
  assert.equal(fake.releaseCalls, 1);
  assert.equal(pauses, 1);
});

test("system audio pause is ignored for idle, user pause, ended and failed", async () => {
  for (const phase of ["idle", "paused", "ended", "failed"] as const) {
    let pauses = 0;
    const fake = createFake();
    const session = makeSession(fake, {
      onPauseRequested: () => {
        pauses += 1;
      },
    });
    await session.start();
    if (phase !== "idle") {
      await session.beginAttempt({ resume: false });
      session.markPlaying();
      await session.toggleRoute(); // speaker
      if (phase === "paused") {
        session.pause();
      } else if (phase === "ended") {
        session.end();
      } else {
        session.fail();
      }
    }
    const releasesBefore = fake.releaseCalls;
    const proximityBefore = fake.proximityCalls.length;
    const callsBefore = fake.setCalls.length;
    session.handleAudioPaused();
    assert.equal(pauses, 0, phase);
    assert.equal(fake.releaseCalls, releasesBefore, phase);
    assert.equal(fake.proximityCalls.length, proximityBefore, phase);
    assert.equal(fake.setCalls.length, callsBefore, phase);
    const snap = session.getSnapshot();
    assert.equal(snap.phase, phase, phase);
    assert.equal(snap.interrupted, false, phase);
    if (phase === "paused") {
      assert.equal(snap.manualRoute, "speaker", phase);
    }
  }
});

test("shell interruption and observed audio pause never double release", async () => {
  let pauses = 0;
  const fake = createFake();
  const session = makeSession(fake, {
    onPauseRequested: () => {
      pauses += 1;
    },
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker
  fake.emit({ type: "interruption", phase: "began" });
  assert.equal(pauses, 1);
  assert.equal(fake.releaseCalls, 1);
  let snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.interrupted, true);
  assert.equal(snap.manualRoute, "default");

  session.handleAudioPaused();
  fake.emit({ type: "interruption", phase: "began" });
  assert.equal(pauses, 1);
  assert.equal(fake.releaseCalls, 1);
  snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.interrupted, true);
  fake.emit({ type: "interruption", phase: "ended" });
  assert.equal(session.getSnapshot().interrupted, false);

  // Reverse order: the DOM pause arrives before the iOS shell event.
  let pauses2 = 0;
  const fake2 = createFake();
  const session2 = makeSession(fake2, {
    onPauseRequested: () => {
      pauses2 += 1;
    },
  });
  await session2.start();
  await session2.beginAttempt({ resume: false });
  session2.markPlaying();
  session2.handleAudioPaused();
  fake2.emit({ type: "interruption", phase: "began" });
  assert.equal(pauses2, 1);
  assert.equal(fake2.releaseCalls, 1);
  assert.equal(session2.getSnapshot().phase, "paused");
  assert.equal(session2.getSnapshot().interrupted, true);
});

test("pause keeps the subscription; release does not unregister external events", async () => {
  const fake = createFake();
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker
  session.pause();
  assert.equal(fake.releaseCalls, 1);
  assert.equal(fake.unsubscribed, 0);
  fake.emit({ type: "externalRoute", external: "wired" });
  assert.equal(session.getSnapshot().external, "wired");
  assert.equal(session.getSnapshot().manualRoute, "default");
  session.dispose();
  assert.equal(fake.unsubscribed, 1);
});

test("end, fail, suspend and switchMessage reset routing, release and disable proximity", async () => {
  for (const method of ["end", "fail", "suspend", "switchMessage"] as const) {
    const fake = createFake();
    const session = makeSession(fake);
    await session.start();
    await session.beginAttempt({ resume: false });
    session.markPlaying();
    await session.toggleRoute(); // speaker
    if (method === "end") {
      session.end();
    } else if (method === "fail") {
      session.fail();
    } else if (method === "suspend") {
      session.suspend();
    } else {
      session.switchMessage();
    }
    const snap = session.getSnapshot();
    assert.equal(snap.manualRoute, "default", method);
    assert.equal(snap.proximityEnabled, false, method);
    assert.equal(snap.shieldVisible, false, method);
    assert.equal(fake.releaseCalls, 1, method);
    assert.deepEqual(fake.proximityCalls, [true, false], method);
  }
});

test("shell suspended clears state, releases and invokes onSuspended", async () => {
  let suspended = 0;
  const fake = createFake();
  const session = makeSession(fake, {
    onSuspended: () => {
      suspended += 1;
    },
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute();
  fake.emit({ type: "suspended" });
  assert.equal(suspended, 1);
  const snap = session.getSnapshot();
  assert.equal(snap.phase, "idle");
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.proximityEnabled, false);
  assert.equal(fake.releaseCalls, 1);
  assert.deepEqual(fake.proximityCalls, [true, false]);
});

test("cold-start muted tablet stays idle and returns the muted hint", async () => {
  const fake = createFake({
    caps: {
      formFactor: "tablet",
      hasEarpiece: false,
      hasProximity: false,
      audible: false,
    },
  });
  const session = makeSession(fake);
  await session.start();
  assert.equal(session.getSnapshot().mutedHintKey, "chat.voiceMutedHint");
  const attempt = await session.beginAttempt({ resume: false });
  assert.deepEqual(attempt, { ok: false, hintKey: "chat.voiceMutedHint" });
  const snap = session.getSnapshot();
  assert.equal(snap.phase, "idle");
  assert.equal(snap.mutedHintKey, "chat.voiceMutedHint");
  assert.equal(fake.setCalls.length, 0);
  assert.equal(fake.proximityCalls.length, 0);
});

test("speaker muted mid-play never auto-switches; toggling to earpiece clears the hint", async () => {
  const fake = createFake();
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker
  assert.equal(fake.setCalls.length, 2);

  fake.emit({ type: "audibility", audible: false });
  let snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "speaker");
  assert.equal(snap.route, "speaker");
  assert.equal(snap.mutedHintKey, "chat.voiceMutedHint");
  assert.equal(fake.setCalls.length, 2);

  const toggled = await session.toggleRoute();
  assert.deepEqual(toggled, { applied: true, hintKey: null });
  snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.route, "earpiece");
  assert.equal(snap.mutedHintKey, null);
  assert.equal(snap.phase, "playing");
});

test("tapping toward a muted speaker is blocked without calling the shell", async () => {
  const fake = createFake({ caps: { audible: false } });
  const session = makeSession(fake);
  await session.start();
  const attempt = await session.beginAttempt({ resume: false });
  assert.deepEqual(attempt, { ok: true, route: "earpiece" });
  const callsBefore = fake.setCalls.length;
  const result = await session.toggleRoute();
  assert.deepEqual(result, { applied: false, hintKey: "chat.voiceMutedHint" });
  assert.equal(fake.setCalls.length, callsBefore);
  const snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.route, "earpiece");
});

test("toggle failure rolls back and keeps playback progress state", async () => {
  let fail = false;
  const hints: string[] = [];
  const fake = createFake({
    setRoute: async () => {
      if (fail) {
        fail = false;
        return false;
      }
      return true;
    },
  });
  const session = makeSession(fake, {
    onHint: (key) => hints.push(key),
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  fail = true;
  const result = await session.toggleRoute();
  assert.deepEqual(result, { applied: false, hintKey: "chat.voiceRouteFailed" });
  assert.deepEqual(hints, []);
  const snap = session.getSnapshot();
  assert.equal(snap.phase, "playing");
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.togglePressed, false);
});

test("dispose releases once, unsubscribes, and ignores later calls and events", async () => {
  let suspended = 0;
  const fake = createFake();
  const session = makeSession(fake, {
    onSuspended: () => {
      suspended += 1;
    },
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  fake.emit({ type: "proximity", near: true });
  session.dispose();
  assert.equal(fake.unsubscribed, 1);
  assert.equal(fake.releaseCalls, 1);
  assert.deepEqual(fake.proximityCalls, [true, false]);
  session.dispose();
  session.pause();
  session.end();
  session.fail();
  session.suspend();
  session.switchMessage();
  assert.equal(fake.releaseCalls, 1);
  assert.equal(fake.unsubscribed, 1);
  assert.equal(fake.proximityCalls.length, 2);
  fake.emit({ type: "suspended" });
  fake.emit({ type: "audibility", audible: false });
  assert.equal(suspended, 0);
  assert.equal(session.getSnapshot().phase, "idle");
  assert.deepEqual(await session.toggleRoute(), {
    applied: false,
    hintKey: null,
  });
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: false,
    hintKey: null,
  });
});

test("beginAttempt waits for start capabilities before choosing a route", async () => {
  const capsDeferred = deferred<VoiceRouteCapabilities>();
  const fake = createFake({ capabilitiesImpl: () => capsDeferred.promise });
  const session = makeSession(fake);
  const starting = session.start();
  const attempt = session.beginAttempt({ resume: false });
  await flush();
  // Not routed on the fallback speaker-only capabilities yet.
  assert.equal(session.getSnapshot().phase, "idle");
  assert.equal(fake.setCalls.length, 0);
  capsDeferred.resolve({ ...DEFAULT_CAPS });
  await starting;
  assert.deepEqual(await attempt, { ok: true, route: "earpiece" });
  assert.deepEqual(fake.setCalls, ["earpiece"]);
});

test("beginAttempt cancelled during route await never authorizes playback", async () => {
  for (const action of [
    "suspended",
    "interruption",
    "pause",
    "suspend",
    "dispose",
  ] as const) {
    const held = deferred<boolean>();
    let notifications = 0;
    let pauses = 0;
    let suspends = 0;
    const hints: string[] = [];
    const fake = createFake({ setRoute: () => held.promise });
    const session = makeSession(fake, {
      onStateChange: () => {
        notifications += 1;
      },
      onPauseRequested: () => {
        pauses += 1;
      },
      onSuspended: () => {
        suspends += 1;
      },
      onHint: (key) => hints.push(key),
    });
    await session.start();
    const attempt = session.beginAttempt({ resume: false });
    assert.equal(session.getSnapshot().phase, "starting");
    if (action === "suspended") {
      fake.emit({ type: "suspended" });
    } else if (action === "interruption") {
      fake.emit({ type: "interruption", phase: "began" });
    } else if (action === "pause") {
      session.pause();
    } else if (action === "suspend") {
      session.suspend();
    } else {
      session.dispose();
    }
    const afterCancel = notifications;
    held.resolve(true);
    const result = await attempt;
    await flush();
    assert.deepEqual(result, { ok: false, hintKey: null }, action);
    assert.equal(notifications, afterCancel, action);
    assert.deepEqual(hints, [], action);
    const snap = session.getSnapshot();
    if (action === "pause" || action === "interruption") {
      assert.equal(snap.phase, "paused", action);
    } else {
      assert.equal(snap.phase, "idle", action);
    }
    assert.equal(snap.manualRoute, "default", action);
    if (action === "interruption") {
      assert.equal(pauses, 1);
    }
    if (action === "suspended") {
      assert.equal(suspends, 1);
    }
  }
});

test("beginAttempt route failure restores phase and proximity, returns hint without onHint", async () => {
  for (const kind of ["false", "reject"] as const) {
    const hints: string[] = [];
    const fake = createFake({
      setRoute: async () => {
        if (kind === "false") {
          return false;
        }
        throw new Error("route failed");
      },
    });
    const session = makeSession(fake, {
      onHint: (key) => hints.push(key),
    });
    await session.start();
    const result = await session.beginAttempt({ resume: false });
    assert.deepEqual(result, {
      ok: false,
      hintKey: "chat.voiceRouteFailed",
    });
    assert.deepEqual(hints, []);
    const snap = session.getSnapshot();
    assert.equal(snap.phase, "idle");
    assert.equal(snap.manualRoute, "default");
    assert.equal(snap.proximityEnabled, false);
    assert.deepEqual(fake.proximityCalls, [true, false]);
  }
});

test("beginAttempt rejects concurrent attempts while starting or playing", async () => {
  const held = deferred<boolean>();
  let calls = 0;
  const fake = createFake({
    setRoute: () => {
      calls += 1;
      return calls === 1 ? held.promise : Promise.resolve(true);
    },
  });
  const session = makeSession(fake);
  await session.start();
  const first = session.beginAttempt({ resume: false });
  const second = await session.beginAttempt({ resume: true });
  assert.deepEqual(second, { ok: false, hintKey: null });
  assert.equal(fake.setCalls.length, 1);
  held.resolve(true);
  assert.deepEqual(await first, { ok: true, route: "earpiece" });
  session.markPlaying();
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: false,
    hintKey: null,
  });
});

test("onHint fires once only for failed fire-and-forget reapply", async () => {
  let failRoute = false;
  const hints: string[] = [];
  const fake = createFake({
    setRoute: async () => {
      if (failRoute) {
        failRoute = false;
        return false;
      }
      return true;
    },
  });
  const session = makeSession(fake, {
    onHint: (key) => hints.push(key),
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute();
  assert.deepEqual(hints, []);
  failRoute = true;
  fake.emit({ type: "externalRoute", external: "wired" });
  fake.emit({ type: "routeApplied", route: "external", external: "wired" });
  await flush();
  assert.deepEqual(hints, ["chat.voiceRouteFailed"]);
  const snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.external, "wired");
});

test("toggle in flight is discarded on pause or suspend for both outcomes", async () => {
  for (const action of ["pause", "suspend"] as const) {
    for (const answer of [false, true] as const) {
      const held = deferred<boolean>();
      let hold = false;
      const hints: string[] = [];
      let notifications = 0;
      const fake = createFake({
        setRoute: () => {
          if (!hold) {
            return Promise.resolve(true);
          }
          return held.promise;
        },
      });
      const session = makeSession(fake, {
        onHint: (key) => hints.push(key),
        onStateChange: () => {
          notifications += 1;
        },
      });
      await session.start();
      await session.beginAttempt({ resume: false });
      session.markPlaying();
      hold = true;
      const toggle = session.toggleRoute();
      assert.equal(session.getSnapshot().manualRoute, "speaker");
      if (action === "pause") {
        session.pause();
      } else {
        session.suspend();
      }
      const afterReset = notifications;
      held.resolve(answer);
      const result = await toggle;
      await flush();
      assert.deepEqual(result, { applied: false, hintKey: null }, action);
      assert.equal(notifications, afterReset, `${action} ${answer}`);
      assert.deepEqual(hints, [], `${action} ${answer}`);
      const snap = session.getSnapshot();
      assert.equal(snap.manualRoute, "default", `${action} ${answer}`);
      assert.equal(
        snap.phase,
        action === "pause" ? "paused" : "idle",
        `${action} ${answer}`,
      );
    }
  }
});

test("toggle in flight is discarded on external change; reapply sends the latest route", async () => {
  const held: Array<ReturnType<typeof deferred<boolean>>> = [];
  let hold = false;
  const hints: string[] = [];
  let notifications = 0;
  const fake = createFake({
    setRoute: () => {
      if (!hold) {
        return Promise.resolve(true);
      }
      const next = deferred<boolean>();
      held.push(next);
      return next.promise;
    },
  });
  const session = makeSession(fake, {
    onHint: (key) => hints.push(key),
    onStateChange: () => {
      notifications += 1;
    },
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  hold = true;
  const toggle = session.toggleRoute();
  await flush();
  assert.equal(held.length, 1);
  fake.emit({ type: "externalRoute", external: "wired" });
  fake.emit({ type: "routeApplied", route: "external", external: "wired" });
  const afterEvent = notifications;
  held[0].resolve(false);
  await flush();
  assert.equal(notifications, afterEvent);
  assert.deepEqual(fake.setCalls, ["earpiece", "speaker", "earpiece"]);
  assert.equal(held.length, 2);
  assert.deepEqual(await toggle, { applied: false, hintKey: null });
  held[1].resolve(true);
  await flush();
  assert.deepEqual(hints, []);
  const snap = session.getSnapshot();
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.external, "wired");
  assert.equal(snap.route, "external");
  assert.equal(snap.phase, "playing");
});

test("interruption is ignored in idle, ended and failed phases", async () => {
  for (const phase of ["idle", "ended", "failed"] as const) {
    let pauses = 0;
    const fake = createFake();
    const session = makeSession(fake, {
      onPauseRequested: () => {
        pauses += 1;
      },
    });
    await session.start();
    if (phase === "ended") {
      await session.beginAttempt({ resume: false });
      session.end();
    } else if (phase === "failed") {
      await session.beginAttempt({ resume: false });
      session.fail();
    }
    const releasesBefore = fake.releaseCalls;
    const proximityBefore = fake.proximityCalls.length;
    const callsBefore = fake.setCalls.length;
    fake.emit({ type: "interruption", phase: "began" });
    assert.equal(pauses, 0, phase);
    assert.equal(fake.releaseCalls, releasesBefore, phase);
    assert.equal(fake.proximityCalls.length, proximityBefore, phase);
    assert.equal(fake.setCalls.length, callsBefore, phase);
    assert.equal(session.getSnapshot().phase, phase);
    assert.equal(session.getSnapshot().interrupted, false);
  }
});

test("interruption while paused still notifies and resets", async () => {
  let pauses = 0;
  const fake = createFake();
  const session = makeSession(fake, {
    onPauseRequested: () => {
      pauses += 1;
    },
  });
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  await session.toggleRoute(); // speaker
  session.pause();
  assert.equal(fake.releaseCalls, 1);
  fake.emit({ type: "interruption", phase: "began" });
  assert.equal(pauses, 1);
  const snap = session.getSnapshot();
  assert.equal(snap.phase, "paused");
  assert.equal(snap.manualRoute, "default");
  assert.equal(snap.interrupted, true);
  assert.equal(fake.releaseCalls, 2);
});

test("proximity enable rejection fails closed and notifies", async () => {
  let notifications = 0;
  const fake = createFake({ proximityReject: true });
  const session = makeSession(fake, {
    onStateChange: () => {
      notifications += 1;
    },
  });
  await session.start();
  notifications = 0;
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: true,
    route: "earpiece",
  });
  await flush();
  let snap = session.getSnapshot();
  assert.equal(snap.proximityEnabled, false);
  assert.equal(snap.shieldVisible, false);
  assert.ok(notifications >= 1);
  fake.emit({ type: "proximity", near: true });
  snap = session.getSnapshot();
  assert.equal(snap.shieldVisible, false);
  session.pause();
  assert.deepEqual(fake.proximityCalls, [true]);
});

test("two queued toggles that both fail roll back to default with one hint", async () => {
  for (const failure of ["false", "reject"] as const) {
    const held: Array<ReturnType<typeof deferred<boolean>>> = [];
    let hold = false;
    const fake = createFake({
      setRoute: () => {
        if (!hold) {
          return Promise.resolve(true);
        }
        const next = deferred<boolean>();
        held.push(next);
        return next.promise;
      },
    });
    const hints: string[] = [];
    const session = makeSession(fake, {
      onHint: (key) => hints.push(key),
    });
    await session.start();
    await session.beginAttempt({ resume: false });
    session.markPlaying();
    hold = true;
    const first = session.toggleRoute(); // speaker, optimistic
    const second = session.toggleRoute(); // earpiece, queued
    await flush();
    assert.equal(held.length, 1);
    assert.deepEqual(fake.setCalls, ["earpiece", "speaker"]);
    if (failure === "false") {
      held[0].resolve(false);
    } else {
      held[0].reject(new Error("reject"));
    }
    await flush();
    assert.equal(held.length, 2);
    if (failure === "false") {
      held[1].resolve(false);
    } else {
      held[1].reject(new Error("reject"));
    }
    const [firstResult, secondResult] = await Promise.all([first, second]);
    await flush();
    assert.equal(firstResult.applied, false);
    assert.equal(secondResult.applied, false);
    const returnedHints = [firstResult.hintKey, secondResult.hintKey].filter(
      (key) => key !== null,
    );
    assert.equal(returnedHints.length, 1, failure);
    assert.equal(returnedHints[0], "chat.voiceRouteFailed");
    assert.deepEqual(hints, []);
    assert.equal(session.getSnapshot().manualRoute, "default", failure);
    assert.equal(session.getSnapshot().togglePressed, false, failure);
  }
});

test("starting toggle supersedes beginAttempt; toggle failure keeps startup going", async () => {
  const held = deferred<boolean>();
  let calls = 0;
  const fake = createFake({
    setRoute: () => {
      calls += 1;
      if (calls === 1) {
        return held.promise;
      }
      return Promise.resolve(false);
    },
  });
  const hints: string[] = [];
  const session = makeSession(fake, {
    onHint: (key) => hints.push(key),
  });
  await session.start();
  const attempt = session.beginAttempt({ resume: false });
  assert.equal(session.getSnapshot().phase, "starting");
  const toggle = session.toggleRoute();
  assert.equal(session.getSnapshot().manualRoute, "speaker");
  held.resolve(true);
  const attemptResult = await attempt;
  const toggleResult = await toggle;
  assert.deepEqual(attemptResult, { ok: true, route: "earpiece" });
  assert.deepEqual(toggleResult, {
    applied: false,
    hintKey: "chat.voiceRouteFailed",
  });
  assert.deepEqual(hints, []);
  const snap = session.getSnapshot();
  assert.equal(snap.phase, "starting");
  assert.equal(snap.manualRoute, "default");
  assert.deepEqual(fake.setCalls, ["earpiece", "speaker"]);
});

test("starting toggle succeeds: beginAttempt reports the current effective route", async () => {
  const held = deferred<boolean>();
  let calls = 0;
  const fake = createFake({
    setRoute: () => {
      calls += 1;
      if (calls === 1) {
        return held.promise;
      }
      return Promise.resolve(true);
    },
  });
  const session = makeSession(fake);
  await session.start();
  const attempt = session.beginAttempt({ resume: false });
  const toggle = session.toggleRoute();
  held.resolve(true);
  const [attemptResult, toggleResult] = await Promise.all([attempt, toggle]);
  assert.deepEqual(attemptResult, { ok: true, route: "speaker" });
  assert.deepEqual(toggleResult, { applied: true, hintKey: null });
  const snap = session.getSnapshot();
  assert.equal(snap.phase, "starting");
  assert.equal(snap.manualRoute, "speaker");
});

test("environment reapply failure during starting aborts with only onHint", async () => {
  const held = deferred<boolean>();
  let calls = 0;
  const hints: string[] = [];
  const fake = createFake({
    setRoute: () => {
      calls += 1;
      if (calls === 1) {
        return held.promise;
      }
      return Promise.resolve(false);
    },
  });
  const session = makeSession(fake, {
    onHint: (key) => hints.push(key),
  });
  await session.start();
  const attempt = session.beginAttempt({ resume: false });
  fake.emit({ type: "externalRoute", external: "wired" });
  fake.emit({ type: "routeApplied", route: "external", external: "wired" });
  held.resolve(true);
  const result = await attempt;
  await flush();
  assert.deepEqual(result, { ok: false, hintKey: null });
  assert.deepEqual(hints, ["chat.voiceRouteFailed"]);
  const snap = session.getSnapshot();
  assert.equal(snap.phase, "idle");
  assert.equal(snap.proximityEnabled, false);
});

test("queued toggle failure rolls back to the previous toggle's applied route", async () => {
  const held: Array<ReturnType<typeof deferred<boolean>>> = [];
  let hold = false;
  const fake = createFake({
    setRoute: () => {
      if (!hold) {
        return Promise.resolve(true);
      }
      const next = deferred<boolean>();
      held.push(next);
      return next.promise;
    },
  });
  const session = makeSession(fake);
  await session.start();
  await session.beginAttempt({ resume: false });
  session.markPlaying();
  hold = true;
  const first = session.toggleRoute(); // speaker
  const second = session.toggleRoute(); // earpiece, queued
  await flush();
  held[0].resolve(true);
  await flush();
  assert.equal(held.length, 2);
  held[1].resolve(false);
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult, { applied: false, hintKey: null });
  assert.deepEqual(secondResult, {
    applied: false,
    hintKey: "chat.voiceRouteFailed",
  });
  assert.equal(session.getSnapshot().manualRoute, "speaker");
  assert.equal(session.getSnapshot().togglePressed, true);
});

test("failed toggle superseded by a proximity reapply still rolls back manual", async () => {
  for (const reapplyApplies of [true, false] as const) {
    const held: Array<ReturnType<typeof deferred<boolean>>> = [];
    let hold = false;
    const hints: string[] = [];
    const fake = createFake({
      setRoute: () => {
        if (!hold) {
          return Promise.resolve(true);
        }
        const next = deferred<boolean>();
        held.push(next);
        return next.promise;
      },
    });
    const session = makeSession(fake, {
      onHint: (key) => hints.push(key),
    });
    await session.start();
    await session.beginAttempt({ resume: false });
    session.markPlaying();
    hold = true;
    const toggle = session.toggleRoute(); // speaker in flight
    await flush();
    assert.deepEqual(fake.setCalls, ["earpiece", "speaker"]);
    assert.equal(held.length, 1);
    // Proximity near queues an earpiece reapply behind the toggle.
    fake.emit({ type: "proximity", near: true });
    held[0].resolve(false);
    await flush();
    assert.equal(held.length, 2);
    assert.deepEqual(fake.setCalls, ["earpiece", "speaker", "earpiece"]);
    held[1].resolve(reapplyApplies);
    assert.deepEqual(await toggle, { applied: false, hintKey: null });
    await flush();
    let snap = session.getSnapshot();
    assert.equal(snap.manualRoute, "default", String(reapplyApplies));
    assert.equal(snap.togglePressed, false, String(reapplyApplies));
    if (reapplyApplies) {
      assert.deepEqual(hints, []);
    } else {
      assert.deepEqual(hints, ["chat.voiceRouteFailed"]);
    }
    // Confirmed state was not poisoned: pause then resume stays on earpiece.
    hold = false;
    session.pause();
    const resumed = await session.beginAttempt({ resume: true });
    assert.deepEqual(resumed, { ok: true, route: "earpiece" });
    assert.equal(fake.setCalls.at(-1), "earpiece");
    snap = session.getSnapshot();
    assert.equal(snap.manualRoute, "default");
  }
});

test("createVoiceRouteSession returns a working controller", async () => {
  const fake = createFake();
  const session = createVoiceRouteSession(fake.platform);
  await session.start();
  assert.deepEqual(await session.beginAttempt({ resume: false }), {
    ok: true,
    route: "earpiece",
  });
  session.dispose();
});
