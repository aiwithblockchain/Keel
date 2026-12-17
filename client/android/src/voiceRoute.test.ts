import assert from "node:assert/strict";
import test from "node:test";

import type { VoiceRouteEvent } from "@keel/contracts";

import {
  createVoiceRouteBridge,
  decodeVoiceRouteCapabilities,
  decodeVoiceRouteEvent,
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

function failingRuntime(): VoiceRouteRuntime {
  return {
    invoke: async <T>() => {
      throw new Error("bridge unavailable");
    },
    listen: async <T>() => () => undefined,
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

test("malformed capabilities fail closed across both Rust and TS fallbacks", () => {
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
    [{ type: "audibility", audible: false }, { type: "audibility", audible: false }],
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

test("setRoute resolves true only when the shell answers true", async () => {
  const answers: unknown[] = [true, false, 1, null, "true"];
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const runtime: VoiceRouteRuntime = {
    invoke: async <T>(command: string, args?: Record<string, unknown>) => {
      calls.push([command, args]);
      return answers.shift() as T;
    },
    listen: async <T>() => () => undefined,
  };
  const bridge = createVoiceRouteBridge(runtime);
  assert.equal(await bridge.setRoute("earpiece"), true);
  assert.equal(await bridge.setRoute("speaker"), false);
  assert.equal(await bridge.setRoute("speaker"), false);
  assert.equal(await bridge.setRoute("speaker"), false);
  assert.equal(await bridge.setRoute("speaker"), false);
  assert.deepEqual(calls[0], ["voice_route_set", { route: "earpiece" }]);
  assert.deepEqual(calls[1], ["voice_route_set", { route: "speaker" }]);
});

test("subscribe delivers only valid events and unsubscribes synchronously", async () => {
  let delivered: ((event: { payload: unknown }) => void) | null = null;
  let unlistened = 0;
  const runtime: VoiceRouteRuntime = {
    invoke: async <T>() => undefined as T,
    listen: async <T>(
      _event: string,
      handler: (event: { payload: T }) => void,
    ) => {
      delivered = handler as (event: { payload: unknown }) => void;
      return () => {
        unlistened += 1;
      };
    },
  };
  const bridge = createVoiceRouteBridge(runtime);
  const events: VoiceRouteEvent[] = [];
  const stop = bridge.subscribe((event) => events.push(event));
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(delivered);
  delivered({ payload: { type: "proximity", near: true } });
  delivered({ payload: { type: "routeFailed", requested: "speaker", reason: "route" } });
  delivered({ payload: { type: "routeFailed", requested: "speaker" } });
  delivered({ payload: { type: "bogus" } });
  assert.deepEqual(events, [
    { type: "proximity", near: true },
    { type: "routeFailed", requested: "speaker", reason: "route" },
  ]);
  stop();
  delivered({ payload: { type: "suspended" } });
  assert.equal(events.length, 2);
  assert.equal(unlistened, 1);
});
