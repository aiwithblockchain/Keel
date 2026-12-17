import assert from "node:assert/strict";
import test from "node:test";

import type { VoiceRouteEvent } from "@keel/contracts";

import { createIosPlatform } from "./platform.ts";
import {
  createVoiceRouteBridge,
  decodeVoiceRouteCapabilities,
  decodeVoiceRouteEvent,
  VOICE_ROUTE_EVENT,
  type VoiceRouteRuntime,
} from "./voiceRoute.ts";

const fallbackCapabilities = {
  supported: false,
  formFactor: "tablet",
  hasEarpiece: false,
  hasProximity: false,
  external: "none",
  audible: true,
} as const;

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function failingRuntime(): VoiceRouteRuntime {
  return {
    invoke: async <T>(
      _command: string,
      _args?: Record<string, unknown>,
    ): Promise<T> => {
      throw new Error("bridge unavailable");
    },
    listen: async <T>(
      _event: string,
      _handler: (event: { payload: T }) => void,
    ): Promise<() => void> => () => undefined,
  };
}

test("voice route capabilities decode a valid shell answer", () => {
  assert.deepEqual(
    decodeVoiceRouteCapabilities({
      supported: true,
      formFactor: "handset",
      hasEarpiece: true,
      hasProximity: false,
      external: "wired",
      audible: false,
    }),
    {
      supported: true,
      formFactor: "handset",
      hasEarpiece: true,
      hasProximity: false,
      external: "wired",
      audible: false,
    },
  );
});

test("malformed capabilities fail closed across Rust and TS fallbacks", () => {
  for (const raw of [
    null,
    undefined,
    [],
    {},
    { ...fallbackCapabilities, formFactor: "watch" },
    { ...fallbackCapabilities, external: "hdmi" },
    { ...fallbackCapabilities, hasEarpiece: "yes" },
    { ...fallbackCapabilities, audible: 1 },
    { ...fallbackCapabilities, supported: "true" },
  ]) {
    assert.deepEqual(decodeVoiceRouteCapabilities(raw), fallbackCapabilities);
  }
});

test("every contract event decodes", () => {
  const cases: [unknown, VoiceRouteEvent][] = [
    [{ type: "proximity", near: true }, { type: "proximity", near: true }],
    [
      { type: "externalRoute", external: "car" },
      { type: "externalRoute", external: "car" },
    ],
    [
      { type: "interruption", phase: "began" },
      { type: "interruption", phase: "began" },
    ],
    [
      { type: "interruption", phase: "ended" },
      { type: "interruption", phase: "ended" },
    ],
    [
      { type: "audibility", audible: false },
      { type: "audibility", audible: false },
    ],
    [{ type: "suspended" }, { type: "suspended" }],
    [
      { type: "routeApplied", route: "external", external: "bluetooth" },
      { type: "routeApplied", route: "external", external: "bluetooth" },
    ],
    [
      { type: "routeFailed", requested: "speaker", reason: "route" },
      { type: "routeFailed", requested: "speaker", reason: "route" },
    ],
  ];
  for (const [raw, expected] of cases) {
    assert.deepEqual(decodeVoiceRouteEvent(raw), expected);
  }
});

test("unknown or malformed events are dropped", () => {
  for (const raw of [
    null,
    [],
    { type: "route" },
    { type: "proximity", near: "true" },
    { type: "externalRoute", external: "hdmi" },
    { type: "interruption", phase: "paused" },
    { type: "audibility", audible: 0 },
    { type: "routeApplied", route: "external" },
    { type: "routeApplied", route: "bluetooth", external: "bluetooth" },
    { type: "routeFailed", requested: "speaker" },
    { type: "routeFailed", requested: "external", reason: "route" },
    { type: "routeFailed", requested: "speaker", reason: "unknown" },
  ]) {
    assert.equal(decodeVoiceRouteEvent(raw), null, JSON.stringify(raw));
  }
});

test("bridge failures fail closed and never reject", async () => {
  const bridge = createVoiceRouteBridge(failingRuntime());
  assert.deepEqual(await bridge.getCapabilities(), fallbackCapabilities);
  assert.equal(await bridge.setRoute("earpiece"), false);
  await bridge.setProximity(true);
  await bridge.release();
});

test("commands use the iOS shell names and payloads", async () => {
  const answers: unknown[] = [
    {
      supported: true,
      formFactor: "handset",
      hasEarpiece: true,
      hasProximity: true,
      external: "none",
      audible: true,
    },
    true,
    false,
    1,
    null,
    "true",
  ];
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const runtime: VoiceRouteRuntime = {
    invoke: async <T>(command: string, args?: Record<string, unknown>) => {
      calls.push([command, args]);
      return answers.shift() as T;
    },
    listen: async <T>(
      _event: string,
      _handler: (event: { payload: T }) => void,
    ): Promise<() => void> => () => undefined,
  };
  const bridge = createVoiceRouteBridge(runtime);
  assert.deepEqual(await bridge.getCapabilities(), {
    supported: true,
    formFactor: "handset",
    hasEarpiece: true,
    hasProximity: true,
    external: "none",
    audible: true,
  });
  assert.equal(await bridge.setRoute("earpiece"), true);
  assert.equal(await bridge.setRoute("speaker"), false);
  assert.equal(await bridge.setRoute("speaker"), false);
  assert.equal(await bridge.setRoute("speaker"), false);
  assert.equal(await bridge.setRoute("speaker"), false);
  await bridge.setProximity(true);
  await bridge.setProximity(false);
  await bridge.release();
  assert.deepEqual(calls[0], ["voice_route_capabilities", undefined]);
  assert.deepEqual(calls[1], ["voice_route_set_route", { route: "earpiece" }]);
  assert.deepEqual(calls[2], ["voice_route_set_route", { route: "speaker" }]);
  assert.deepEqual(calls[6], ["voice_route_set_proximity", { active: true }]);
  assert.deepEqual(calls[7], ["voice_route_set_proximity", { active: false }]);
  assert.deepEqual(calls[8], ["voice_route_release", undefined]);
});

test("subscribe delivers only valid shell events and unsubscribes synchronously", async () => {
  const listenCalls: string[] = [];
  const handlers: Array<(event: { payload: unknown }) => void> = [];
  let unlistened = 0;
  const runtime: VoiceRouteRuntime = {
    invoke: async <T>() => undefined as T,
    listen: async <T>(
      event: string,
      handler: (event: { payload: T }) => void,
    ) => {
      listenCalls.push(event);
      handlers.push(handler as (event: { payload: unknown }) => void);
      return () => {
        unlistened += 1;
      };
    },
  };
  const bridge = createVoiceRouteBridge(runtime);
  const events: VoiceRouteEvent[] = [];
  const stop = bridge.subscribe((event) => events.push(event));
  await flush();
  assert.deepEqual(listenCalls, [VOICE_ROUTE_EVENT]);
  assert.equal(VOICE_ROUTE_EVENT, "voice-route-event");
  assert.equal(handlers.length, 1);
  const deliver = (payload: unknown): void => {
    for (const handler of handlers) {
      handler({ payload });
    }
  };
  deliver({ type: "proximity", near: true });
  deliver({
    type: "routeFailed",
    requested: "speaker",
    reason: "route",
  });
  deliver({ type: "routeFailed", requested: "speaker" });
  deliver({ type: "bogus" });
  assert.deepEqual(events, [
    { type: "proximity", near: true },
    { type: "routeFailed", requested: "speaker", reason: "route" },
  ]);
  stop();
  deliver({ type: "suspended" });
  assert.equal(events.length, 2);
  assert.equal(unlistened, 1);
});

test("a listen resolved after detach unlistens immediately instead of leaking", async () => {
  const resolvers: Array<(unlisten: () => void) => void> = [];
  let unlistened = 0;
  const runtime: VoiceRouteRuntime = {
    invoke: async <T>() => undefined as T,
    listen: async <T>(
      _event: string,
      _handler: (event: { payload: T }) => void,
    ): Promise<() => void> =>
      new Promise<() => void>((resolve) => {
        resolvers.push(resolve);
      }),
  };
  const bridge = createVoiceRouteBridge(runtime);
  const stop = bridge.subscribe(() => undefined);
  stop();
  assert.equal(resolvers.length, 1);
  resolvers[0](() => {
    unlistened += 1;
  });
  await flush();
  assert.equal(unlistened, 1);
});

test("multiple subscribers share one listener until the last unsubscribes", async () => {
  let listenCount = 0;
  let unlistened = 0;
  const handlers: Array<(event: { payload: unknown }) => void> = [];
  const runtime: VoiceRouteRuntime = {
    invoke: async <T>() => undefined as T,
    listen: async <T>(
      _event: string,
      handler: (event: { payload: T }) => void,
    ) => {
      listenCount += 1;
      handlers.push(handler as (event: { payload: unknown }) => void);
      return () => {
        unlistened += 1;
      };
    },
  };
  const bridge = createVoiceRouteBridge(runtime);
  const first: VoiceRouteEvent[] = [];
  const second: VoiceRouteEvent[] = [];
  const stopFirst = bridge.subscribe((event) => first.push(event));
  const stopSecond = bridge.subscribe((event) => second.push(event));
  await flush();
  assert.equal(listenCount, 1);
  assert.equal(handlers.length, 1);
  const deliver = (payload: unknown): void => {
    for (const handler of handlers) {
      handler({ payload });
    }
  };
  deliver({ type: "audibility", audible: false });
  assert.deepEqual(first, [{ type: "audibility", audible: false }]);
  assert.deepEqual(second, [{ type: "audibility", audible: false }]);
  stopFirst();
  assert.equal(unlistened, 0);
  deliver({ type: "suspended" });
  assert.deepEqual(first, [{ type: "audibility", audible: false }]);
  assert.deepEqual(second, [
    { type: "audibility", audible: false },
    { type: "suspended" },
  ]);
  stopSecond();
  assert.equal(unlistened, 1);
  // Repeated unsubscribe stays harmless.
  stopSecond();
  assert.equal(unlistened, 1);
});

test("iOS platform adapter wires all five flat voice route members", () => {
  const platform = createIosPlatform();
  assert.equal(typeof platform.getVoiceRouteCapabilities, "function");
  assert.equal(typeof platform.setVoiceRoute, "function");
  assert.equal(typeof platform.proximityEnable, "function");
  assert.equal(typeof platform.releaseAudio, "function");
  assert.equal(typeof platform.subscribeVoiceRoute, "function");
});
