import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { WsStatusPayload } from "@keel/contracts";

import {
  CONNECTING_DEBOUNCE_MS,
  RETRY_PROBE_DELAYS_MS,
  connectionBanner,
  createConnectionMonitor,
  createNetworkProbe,
  reduceConnection,
  remainingRetrySeconds,
  type ConnectionMonitorDeps,
} from "../src/connection.ts";

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function fakeClock() {
  let now = 0;
  const tasks: { at: number; callback: () => void }[] = [];
  return {
    now: () => now,
    schedule(callback: () => void, ms: number) {
      const task = { at: now + ms, callback };
      tasks.push(task);
      return () => {
        const index = tasks.indexOf(task);
        if (index >= 0) {
          tasks.splice(index, 1);
        }
      };
    },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = tasks
          .filter((task) => task.at <= now)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) {
          return;
        }
        tasks.splice(tasks.indexOf(due), 1);
        due.callback();
      }
    },
  };
}

function setup(extra: Partial<ConnectionMonitorDeps> = {}) {
  const clock = fakeClock();
  let wsHandler: ((payload: WsStatusPayload) => void) | null = null;
  let connected = 0;
  const monitor = createConnectionMonitor({
    probe: async () => true,
    subscribeWs(handler) {
      wsHandler = handler;
      return () => {
        wsHandler = null;
      };
    },
    onConnected: () => {
      connected += 1;
    },
    schedule: clock.schedule,
    ...extra,
  });
  return {
    clock,
    monitor,
    connected: () => connected,
    ws(payload: WsStatusPayload) {
      wsHandler?.(payload);
    },
    wsSubscribed: () => wsHandler !== null,
  };
}

test("the banner waits for the debounce window before connecting", () => {
  const { clock, monitor } = setup();
  monitor.start();
  assert.equal(monitor.getView().state, "initial");
  assert.equal(connectionBanner(monitor.getView()), null);

  clock.advance(CONNECTING_DEBOUNCE_MS - 1);
  assert.equal(monitor.getView().state, "initial");

  clock.advance(1);
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(connectionBanner(monitor.getView()), "retrying");
  monitor.stop();
});

test("a ws connected event clears the banner and resumes the outbox", () => {
  const { monitor, connected, ws } = setup();
  monitor.start();
  ws({ state: "connected" });
  assert.equal(monitor.getView().state, "connected");
  assert.equal(connectionBanner(monitor.getView()), null);
  assert.equal(connected(), 1);
  ws({ state: "connected" });
  assert.equal(connected(), 1, "repeated connected events resume once");
  monitor.stop();
});

test("disconnected carries the kernel countdown into the view", () => {
  const view = reduceConnection(
    { state: "connecting" },
    { type: "ws", payload: { state: "disconnected", attempt: 3, retryInMs: 8000 } },
  );
  assert.deepEqual(view, {
    state: "disconnected",
    attempt: 3,
    retryInMs: 8000,
  });
  assert.equal(connectionBanner(view), "retrying");
  assert.equal(remainingRetrySeconds(view, 1_000, 1_000), 8);
  assert.equal(remainingRetrySeconds(view, 10_000, 1_000), 0);
});

test("stopped renders the blocked banner", () => {
  const { monitor, ws } = setup();
  monitor.start();
  ws({ state: "stopped", closeCode: 4401 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, 4401);
  assert.equal(connectionBanner(monitor.getView()), "blocked");
  monitor.stop();
});

test("the snapshot seeds a cold start while no event arrived", async () => {
  const { monitor } = setup({
    readSnapshot: async () => ({ state: "disconnected", attempt: 1, retryInMs: 5000 }),
  });
  monitor.start();
  await flush();
  assert.equal(monitor.getView().state, "disconnected");
  monitor.stop();
});

test("a failed probe is not retried before the delay elapses", async () => {
  let probeCalls = 0;
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { clock, monitor, ws } = setup({
    probe: () => {
      probeCalls += 1;
      return new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      });
    },
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4401 });

  clock.advance(RETRY_PROBE_DELAYS_MS[0] - 1);
  assert.equal(probeCalls, 0);

  clock.advance(1);
  assert.equal(probeCalls, 1);
  resolveProbe(false);
  await flush();
  assert.equal(monitor.getView().state, "offline");

  // The next attempt waits the next step; a failure never loops on its own.
  clock.advance(RETRY_PROBE_DELAYS_MS[1] - 1);
  assert.equal(probeCalls, 1);
  clock.advance(1);
  assert.equal(probeCalls, 2);
  monitor.stop();
});

test("concurrent probes share one request", async () => {
  let enableCalls = 0;
  let probeCalls = 0;
  let resolveProbe: (value: { reachable: boolean }) => void = () => {};
  const probe = createNetworkProbe({
    networkEnable: async () => {
      enableCalls += 1;
    },
    networkProbe: () => {
      probeCalls += 1;
      return new Promise((resolve) => {
        resolveProbe = resolve;
      });
    },
  });

  const first = probe();
  const second = probe();
  await flush();
  assert.equal(enableCalls, 1);
  assert.equal(probeCalls, 1);
  resolveProbe({ reachable: true });
  assert.equal(await first, true);
  assert.equal(await second, true);

  // A later call starts a fresh attempt.
  const third = probe();
  await flush();
  assert.equal(probeCalls, 2);
  resolveProbe({ reachable: false });
  assert.equal(await third, false);
});

test("an unanswered probe keeps the current view", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { monitor, ws } = setup({
    probe: () =>
      new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      }),
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4401 });
  const tapped = monitor.probeNow();
  resolveProbe(null);
  await tapped;
  assert.equal(monitor.getView().state, "offline");
  monitor.stop();
});

test("a late snapshot never overwrites an event that arrived first", async () => {
  let resolveSnapshot: (payload: WsStatusPayload | undefined) => void =
    () => {};
  const { monitor, ws } = setup({
    readSnapshot: () =>
      new Promise<WsStatusPayload | undefined>((resolve) => {
        resolveSnapshot = resolve;
      }),
  });
  monitor.start();
  ws({ state: "connected" });
  assert.equal(monitor.getView().state, "connected");

  resolveSnapshot({ state: "disconnected", attempt: 1, retryInMs: 5000 });
  await flush();
  assert.equal(
    monitor.getView().state,
    "connected",
    "the live event is authoritative over the seeded snapshot",
  );
  monitor.stop();
});

test("stop clears the view to initial and notifies subscribers", () => {
  const { monitor, ws } = setup();
  const states: string[] = [];
  const off = monitor.subscribe(() => {
    states.push(monitor.getView().state);
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4401 });
  assert.deepEqual(states, ["offline"]);
  monitor.stop();
  assert.equal(monitor.getView().state, "initial");
  assert.deepEqual(states, ["offline", "initial"]);
  off();
});

test("returning to a visible page probes at once, then retries stay gated", async () => {
  let visible = true;
  let probes = 0;
  const { clock, monitor, ws } = setup({
    probe: async () => {
      probes += 1;
      return false;
    },
    isVisible: () => visible,
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4401 });

  visible = false;
  monitor.noteHidden();
  clock.advance(RETRY_PROBE_DELAYS_MS[0]);
  assert.equal(probes, 0, "a hidden page never probes");

  visible = true;
  monitor.noteVisible();
  await flush();
  assert.equal(probes, 1, "the first transition back probes immediately");

  // The failed probe re-armed the next step, but only a visible page runs it.
  visible = false;
  monitor.noteHidden();
  clock.advance(RETRY_PROBE_DELAYS_MS[1]);
  assert.equal(probes, 1);
  monitor.stop();
});

test("a repeated visible notice leaves the scheduled probe alone", () => {
  let probes = 0;
  const { clock, monitor, ws } = setup({
    probe: async () => {
      probes += 1;
      return false;
    },
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4401 });

  monitor.noteVisible();
  assert.equal(probes, 0, "an already-visible page does not probe on notice");
  clock.advance(RETRY_PROBE_DELAYS_MS[0] - 1);
  assert.equal(probes, 0);
  clock.advance(1);
  assert.equal(probes, 1, "the scheduled step still runs");
  monitor.stop();
});

test("a NETWORK business failure never downgrades a connected view", () => {
  const { monitor, ws } = setup();
  monitor.start();
  ws({ state: "connected" });
  monitor.noteNetworkFailure();
  assert.equal(
    monitor.getView().state,
    "connected",
    "the live stream outranks one failed request",
  );
  monitor.stop();
});

test("a failed probe never downgrades a connected view", () => {
  assert.deepEqual(reduceConnection({ state: "connected" }, { type: "probe-failed" }), {
    state: "connected",
  });
});

test("a reachable probe never downgrades a connected view", () => {
  assert.deepEqual(reduceConnection({ state: "connected" }, { type: "probe-ok" }), {
    state: "connected",
  });
});

test("failures still report offline while the stream is down", () => {
  assert.deepEqual(
    reduceConnection({ state: "connecting" }, { type: "network-failure" }),
    { state: "offline" },
  );
  assert.deepEqual(
    reduceConnection(
      { state: "disconnected", attempt: 1, retryInMs: 5000 },
      { type: "probe-failed" },
    ),
    { state: "offline" },
  );
});

test("an account switch stops the old stream and starts clean", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { monitor, ws } = setup({
    probe: () =>
      new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      }),
  });
  monitor.start();
  ws({ state: "connected" });
  assert.equal(monitor.getView().state, "connected");

  const pending = monitor.probeNow();
  monitor.stop(); // Lock / logout: the previous account's state is gone.
  assert.equal(monitor.getView().state, "initial");

  resolveProbe(true);
  await pending;
  assert.equal(
    monitor.getView().state,
    "initial",
    "a probe from the previous account cannot revive the view",
  );

  monitor.start(); // The next account starts from the same clean state.
  assert.equal(monitor.getView().state, "initial");
  monitor.stop();
});

test("the connection banner never shares the screen with another network prompt", () => {
  const source = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  const banner = source.slice(source.indexOf("connectionBanner(connectionView)"));
  const condition = banner.slice(0, banner.indexOf("return null;"));
  assert.match(
    condition,
    /networkPermissionView\.dialogOpen/,
    "the neutral prompt suppresses the banner",
  );
  assert.match(
    condition,
    /homeVisible && networkFailed/,
    "the home network notice suppresses the banner",
  );
});
