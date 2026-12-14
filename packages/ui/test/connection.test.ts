import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { WsStatusPayload } from "@keel/contracts";

import {
  CONNECTING_DEBOUNCE_MS,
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

test("a terminal stop never probes on its own", async () => {
  let probeCalls = 0;
  const { clock, monitor, ws } = setup({
    probe: async () => {
      probeCalls += 1;
      return false;
    },
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4400 });

  // No background retry schedule exists any more: the old 5/10/15/30 s
  // ladder must stay dead even when the clock runs far past it.
  for (const step of [5000, 5000, 5000, 15000, 30000, 300000]) {
    clock.advance(step);
    await flush();
    assert.equal(probeCalls, 0, "the UI never probes without a user action");
  }
  assert.equal(monitor.getView().state, "offline");
  assert.equal(connectionBanner(monitor.getView()), "blocked");
  monitor.stop();
});

test("a banner tap probes exactly once and a failure keeps it blocked", async () => {
  let probeCalls = 0;
  const { clock, monitor, ws } = setup({
    probe: async () => {
      probeCalls += 1;
      return false;
    },
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4400 });

  await monitor.probeNow();
  assert.equal(probeCalls, 1);
  assert.equal(monitor.getView().state, "offline");
  assert.equal(connectionBanner(monitor.getView()), "blocked");

  // The failed user probe does not arm anything behind the tap.
  clock.advance(60000);
  await flush();
  assert.equal(probeCalls, 1);
  monitor.stop();
});

test("the monitor offers no visibility-driven probe entry points", () => {
  const { monitor } = setup();
  assert.equal("noteVisible" in monitor, false);
  assert.equal("noteHidden" in monitor, false);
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
  assert.match(
    condition,
    /!sessionView\.loggedIn/,
    "a logged-out shell has no relay link to report on",
  );
  // The banner state comes from the shared session view, not a new IPC call.
  assert.match(source, /useSessionView\(\)/);
  // The one UI-side probe trigger is the banner tap.
  assert.match(
    source,
    /onClick=\{\(\) => void connectionMonitor\.probeNow\(\)\}/,
  );
});

test("the connection module schedules no probe of its own", () => {
  const source = readFileSync(
    new URL("../src/connection.ts", import.meta.url),
    "utf8",
  );
  assert.ok(!source.includes("RETRY_PROBE_DELAYS_MS"));
  assert.ok(!source.includes("armProbe"));
  assert.ok(!source.includes("noteVisible"));
  assert.ok(!source.includes("noteHidden"));
  // Foregrounding the page no longer touches the monitor at all.
  const app = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(!app.includes("connectionMonitor.noteVisible"));
  assert.ok(!app.includes("connectionMonitor.noteHidden"));
});

test("returning to the foreground reseeds from the snapshot without probing", async () => {
  let enables = 0;
  let probes = 0;
  let snapshot: WsStatusPayload | undefined = { state: "connected" };
  const probe = createNetworkProbe({
    networkEnable: async () => {
      enables += 1;
    },
    networkProbe: async () => {
      probes += 1;
      return { reachable: true };
    },
  });
  const { clock, monitor, ws } = setup({
    probe,
    readSnapshot: async () => snapshot,
  });
  monitor.start();
  ws({ state: "connected" });

  // The page is backgrounded and misses the terminal 4400 entirely.
  snapshot = { state: "stopped", closeCode: 4400 };
  clock.advance(60000);
  assert.equal(probes, 0, "background time never probes");

  await monitor.noteForeground();
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, 4400);
  assert.equal(connectionBanner(monitor.getView()), "blocked");

  clock.advance(60000);
  await flush();
  assert.equal(enables, 0, "the reseed never opens the network gate");
  assert.equal(probes, 0, "the reseed never probes");
  monitor.stop();
});

test("a foreground snapshot cannot overwrite a live event in flight", async () => {
  let resolveRead: (payload: WsStatusPayload | undefined) => void = () => {};
  const { monitor, ws } = setup({
    readSnapshot: () =>
      new Promise<WsStatusPayload | undefined>((resolve) => {
        resolveRead = resolve;
      }),
  });
  monitor.start();
  ws({ state: "connected" });
  const pending = monitor.noteForeground();
  // A live transition lands while the snapshot read is still in flight.
  ws({ state: "disconnected", attempt: 1, retryInMs: 5000 });
  resolveRead({ state: "stopped", closeCode: 4400 });
  await pending;
  assert.equal(
    monitor.getView().state,
    "disconnected",
    "the live event is authoritative over the stale snapshot",
  );
  monitor.stop();
});

test("a foreground return reseeds read-only from the app root", () => {
  const app = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    app,
    /setPageVisible\(visible\);\s*if \(visible\) \{[\s\S]{0,200}noteForeground\(\)/,
  );
  assert.match(app, /state === "active"[\s\S]{0,400}noteForeground\(\)/);
  const effect = app.slice(
    app.indexOf("const onVisibility"),
    app.indexOf("}, [platform, reconcile, networkPermission, connectionMonitor]"),
  );
  assert.ok(!effect.includes("probeNow"), "the foreground path never probes");
});
