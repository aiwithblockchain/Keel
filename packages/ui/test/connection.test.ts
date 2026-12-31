import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { WsStatusPayload } from "@keel/contracts";

import {
  CONNECTING_DEBOUNCE_MS,
  NETWORK_PROBE_REUSE_MS,
  PROBE_UI_TIMEOUT_MS,
  PULL_MAX_PX,
  PULL_START_PX,
  PULL_TRIGGER_PX,
  RETRY_BANNER_ATTEMPT_THRESHOLD,
  SNAPSHOT_SEED_RETRY_MS,
  connectionBanner,
  createConnectionMonitor,
  createNetworkProbe,
  pullBannerState,
  pullRetryEnabled,
  reduceConnection,
  type ConnectionMonitorDeps,
  type ConnectionView,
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

test("the banner stays hidden while the cold start is still connecting", () => {
  const { clock, monitor } = setup();
  monitor.start();
  assert.equal(monitor.getView().state, "initial");
  assert.equal(connectionBanner(monitor.getView()), false);

  clock.advance(CONNECTING_DEBOUNCE_MS - 1);
  assert.equal(monitor.getView().state, "initial");

  clock.advance(1);
  assert.equal(monitor.getView().state, "connecting");
  // `connecting` is not a confirmed failure: a slow first login past the
  // window must not flash the banner.
  assert.equal(connectionBanner(monitor.getView()), false);
  monitor.stop();
});

test("a slow cold start shows the banner only after the kernel confirms failures", () => {
  const { clock, monitor, ws } = setup();
  monitor.start();
  // 4 s of silence settles to connecting, which renders no banner.
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().recovering, undefined);
  assert.equal(connectionBanner(monitor.getView()), false);

  // The kernel confirms a drop: below the threshold the banner stays hidden.
  ws({ state: "disconnected", attempt: 1, retryInMs: 5000 });
  assert.equal(connectionBanner(monitor.getView()), false);

  // Repeated failures past the threshold earn the banner.
  ws({ state: "disconnected", attempt: 3, retryInMs: 5000 });
  assert.equal(connectionBanner(monitor.getView()), true);

  // A live stream clears it again.
  ws({ state: "connected" });
  assert.equal(connectionBanner(monitor.getView()), false);
  monitor.stop();
});

test("a reachable probe keeps the banner and pull until the stream connects", async () => {
  let probeCalls = 0;
  const { monitor, ws } = setup({
    probe: async () => {
      probeCalls += 1;
      return true;
    },
  });
  monitor.start();
  // A recoverable offline (a normal close maps to no terminal code).
  ws({ state: "stopped", closeCode: 1000 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(connectionBanner(monitor.getView()), true);

  await monitor.probeNow();
  assert.equal(probeCalls, 1);
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().recovering, true);
  assert.equal(
    connectionBanner(monitor.getView()),
    true,
    "the banner stays until the stream connects",
  );
  assert.equal(
    pullRetryEnabled(monitor.getView()),
    true,
    "the pull stays available while recovering",
  );

  ws({ state: "connected" });
  assert.equal(monitor.getView().state, "connected");
  assert.equal(monitor.getView().recovering, undefined);
  assert.equal(
    connectionBanner(monitor.getView()),
    false,
    "the live stream clears the banner",
  );
  assert.equal(pullRetryEnabled(monitor.getView()), false);
  monitor.stop();
});

test("a recovering view keeps the banner across quiet disconnects and stops pulling only on a terminal code", async () => {
  const { monitor, ws } = setup({ probe: async () => true });
  monitor.start();
  ws({ state: "stopped", closeCode: 1000 });
  await monitor.probeNow();
  assert.equal(monitor.getView().recovering, true);

  for (const attempt of [0, 1, 3]) {
    ws({ state: "disconnected", attempt, retryInMs: 5000 });
    assert.equal(monitor.getView().state, "disconnected");
    assert.equal(
      monitor.getView().recovering,
      true,
      `attempt ${attempt} keeps recovering`,
    );
    assert.equal(
      connectionBanner(monitor.getView()),
      true,
      `attempt ${attempt} keeps the banner`,
    );
    assert.equal(pullRetryEnabled(monitor.getView()), true);
  }

  ws({ state: "stopped", closeCode: 4403 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().recovering, true);
  assert.equal(monitor.getView().closeCode, 4403);
  assert.equal(connectionBanner(monitor.getView()), true);
  assert.equal(
    pullRetryEnabled(monitor.getView()),
    false,
    "a terminal code blocks the pull",
  );
  monitor.stop();
});

test("a failed probe from either connecting view lands on the visible offline banner", async () => {
  let reachable = false;
  const { clock, monitor } = setup({
    probe: async () => reachable,
  });
  monitor.start();
  // Cold-start connecting (no recovering) + failed probe → offline banner.
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().recovering, undefined);
  await monitor.probeNow();
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().recovering, undefined);
  assert.equal(connectionBanner(monitor.getView()), true);
  assert.equal(pullRetryEnabled(monitor.getView()), true);

  // Recovering connecting + failed probe → offline keeps recovering + banner.
  reachable = true;
  await monitor.probeNow();
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().recovering, true);
  reachable = false;
  await monitor.probeNow();
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().recovering, true);
  assert.equal(connectionBanner(monitor.getView()), true);
  assert.equal(pullRetryEnabled(monitor.getView()), true);
  monitor.stop();
});

test("recovering survives a failed probe and a network failure but not connected", () => {
  assert.deepEqual(
    reduceConnection(
      { state: "connecting", recovering: true },
      { type: "probe-failed" },
    ),
    { state: "offline", recovering: true },
  );
  assert.deepEqual(
    reduceConnection(
      { state: "disconnected", attempt: 1, recovering: true },
      { type: "network-failure" },
    ),
    { state: "offline", recovering: true },
  );
  assert.deepEqual(
    reduceConnection(
      { state: "disconnected", recovering: true },
      { type: "ws", payload: { state: "connected" } },
    ),
    { state: "connected" },
  );
});

test("a seeded disconnected state stays quiet when the stream connects inside the window", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  await flush();
  // The snapshot still carries the previous disconnected state, but a seed
  // alone is not authoritative: the banner stays gated until a live event or
  // 4 s.
  assert.equal(monitor.getView().state, "disconnected");
  assert.equal(monitor.getView().settled, undefined);
  assert.equal(connectionBanner(monitor.getView()), true);

  clock.advance(1000);
  ws({ state: "connected" });
  assert.equal(monitor.getView().settled, true);
  assert.equal(monitor.getView().state, "connected");
  assert.equal(connectionBanner(monitor.getView()), false, "no banner ever shows");
  monitor.stop();
});

test("silence past the window settles the view and lets the banner speak", async () => {
  const { clock, monitor } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  await flush();
  assert.equal(monitor.getView().settled, undefined);

  clock.advance(CONNECTING_DEBOUNCE_MS - 1);
  assert.equal(monitor.getView().settled, undefined);
  clock.advance(1);
  assert.equal(monitor.getView().settled, true);
  assert.equal(
    monitor.getView().state,
    "disconnected",
    "the seed stays until a live event",
  );
  assert.equal(connectionBanner(monitor.getView()), true);
  monitor.stop();
});

test("a foreground reseed does not cancel the silence window", async () => {
  const { clock, monitor } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  await flush();
  // The app foregrounds immediately; the reseed is snapshot data, not a live
  // event, so the 4 s window must still be running.
  await monitor.noteForeground();
  assert.equal(monitor.getView().state, "disconnected");
  assert.equal(monitor.getView().settled, undefined);

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(
    monitor.getView().settled,
    true,
    "silence still settles the view at 4 s",
  );
  monitor.stop();
});

test("settled is sticky until a foreground return reopens the window", async () => {
  let snapshot: WsStatusPayload | undefined = { state: "connected" };
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => snapshot,
  });
  monitor.start();
  await flush();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  assert.equal(monitor.getView().state, "connected");

  // A later offline event cannot unset the gate.
  ws({ state: "stopped", closeCode: 4400 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().settled, true);

  // A foreground return starts a new window: only live data or another 4 s of
  // silence settles it again.
  snapshot = { state: "stopped", closeCode: 4400 };
  await monitor.noteForeground();
  assert.equal(monitor.getView().settled, undefined);
  assert.equal(monitor.getView().closeCode, 4400);

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);

  monitor.stop();
  assert.equal(monitor.getView().settled, undefined);
});

test("a normal close is a recoverable offline, not a terminal stop", () => {
  const { monitor, ws } = setup();
  monitor.start();
  ws({ state: "stopped", closeCode: 1000 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, undefined);
  assert.equal(pullRetryEnabled(monitor.getView()), true);

  // A real terminal code keeps its terminal meaning.
  ws({ state: "stopped", closeCode: 4403 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, 4403);
  assert.equal(pullRetryEnabled(monitor.getView()), false);
  monitor.stop();
});

test("a foreground return hides a terminal banner and reopens the window", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "stopped", closeCode: 4403 }),
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4403 });
  assert.equal(monitor.getView().settled, true);
  assert.equal(monitor.getView().closeCode, 4403);

  const pending = monitor.noteForeground();
  // Same frame: the settled flag is gone before the read resolves.
  assert.equal(monitor.getView().settled, undefined);
  await pending;
  // The snapshot may keep the terminal state; the window gates the banner.
  assert.equal(monitor.getView().closeCode, 4403);
  assert.equal(monitor.getView().settled, undefined);

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  monitor.stop();
});

test("a live connected event inside the grace window applies but does not settle it", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "stopped", closeCode: 4403 }),
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4403 });
  await monitor.noteForeground();
  assert.equal(monitor.getView().settled, undefined);

  // Foreground grace (增量 2): the event updates the view — connected shows no
  // banner — but it neither settles the gate nor cancels the 4 s timer.
  ws({ state: "connected" });
  assert.equal(monitor.getView().state, "connected");
  assert.equal(monitor.getView().settled, undefined);
  assert.equal(connectionBanner(monitor.getView()), false);

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true, "the grace timer still settles");
  assert.equal(connectionBanner(monitor.getView()), false);
  monitor.stop();
});

test("a grace window holds back a disconnected event until it closes", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  assert.equal(monitor.getView().state, "connecting");

  await monitor.noteForeground();
  assert.equal(monitor.getView().settled, undefined, "the window reopens at once");

  // The kernel reports the attempt it accumulated in the background; the
  // banner would be due (attempt >= threshold) but the gate keeps it hidden.
  ws({ state: "disconnected", attempt: 5 });
  assert.equal(monitor.getView().state, "disconnected");
  assert.equal(monitor.getView().settled, undefined, "live events do not settle");
  assert.equal(connectionBanner(monitor.getView()), true, "only the gate hides it");

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true, "silence settles at 4 s");
  assert.equal(connectionBanner(monitor.getView()), true, "the banner speaks now");
  monitor.stop();
});

test("repeated foreground returns reset the grace timer", async () => {
  const { clock, monitor } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);

  await monitor.noteForeground();
  clock.advance(3000);
  assert.equal(monitor.getView().settled, undefined);
  // The second return (the other of the two channels) restarts the 4 s.
  await monitor.noteForeground();
  clock.advance(3000);
  assert.equal(monitor.getView().settled, undefined, "the first timer was replaced");
  clock.advance(1000);
  assert.equal(monitor.getView().settled, true);
  monitor.stop();
});

test("a live event inside the grace window does not cancel its timer", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);

  await monitor.noteForeground();
  clock.advance(1000);
  ws({ state: "disconnected", attempt: 1 });
  assert.equal(monitor.getView().settled, undefined);
  // Unlike the cold-start window, the live event leaves the timer running.
  clock.advance(3000);
  assert.equal(monitor.getView().settled, true);
  monitor.stop();
});

test("stop cancels an open grace window", async () => {
  const { clock, monitor } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);

  await monitor.noteForeground();
  assert.equal(monitor.getView().settled, undefined);
  monitor.stop();
  assert.equal(monitor.getView().state, "initial");

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().state, "initial", "the grace timer is gone");
  assert.equal(monitor.getView().settled, undefined);
});

test("the startup seed settles a live event immediately", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "disconnected" }),
  });
  monitor.start();
  // The startup seed opts out of the grace window (spec 更正 bob): it still
  // strips the gate and arms the 4 s cold-start timer…
  await monitor.noteForeground({ grace: false });
  assert.equal(monitor.getView().settled, undefined);

  // …but a terminal live event settles at once: boot is not a return.
  ws({ state: "stopped", closeCode: 4403 });
  assert.equal(monitor.getView().settled, true);
  assert.equal(monitor.getView().closeCode, 4403);
  assert.equal(connectionBanner(monitor.getView()), true);

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(connectionBanner(monitor.getView()), true, "stays terminal");
  monitor.stop();
});

test("a stopped(1000) snapshot becomes a pullable offline after the window", async () => {
  const { clock, monitor } = setup({
    readSnapshot: async () => ({ state: "stopped", closeCode: 1000 }),
  });
  monitor.start();
  await flush();
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, undefined);
  assert.equal(monitor.getView().settled, undefined);

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  assert.equal(pullRetryEnabled(monitor.getView()), true);
  assert.equal(connectionBanner(monitor.getView()), true);
  monitor.stop();
});

test("a background self-stop does not show the banner while the foreground reconnect is slow", async () => {
  let snapshot: WsStatusPayload = { state: "connected" };
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => snapshot,
  });
  monitor.start();
  await flush();
  ws({ state: "connected" });

  // iOS suspends the app: the kernel stops the stream on its own.
  snapshot = { state: "stopped", closeCode: 1000 };
  ws({ state: "stopped", closeCode: 1000 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(connectionBanner(monitor.getView()), true);

  // Returning to the foreground starts a reconnect, not a failure: the stale
  // self-stop in the view and in the snapshot is held as connecting.
  await monitor.noteForeground();
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().settled, undefined);
  // The queued background event can still arrive inside the grace window.
  ws({ state: "stopped", closeCode: 1000 });
  assert.equal(monitor.getView().state, "connecting");

  // A slow cellular handshake outlives the 4 s window: no banner.
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(connectionBanner(monitor.getView()), false);

  ws({ state: "connected" });
  assert.equal(monitor.getView().state, "connected");
  assert.equal(connectionBanner(monitor.getView()), false);
  monitor.stop();
});

test("a foreground grace still shows the banner for confirmed failures", async () => {
  let snapshot: WsStatusPayload = { state: "stopped", closeCode: 1000 };
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => snapshot,
  });
  monitor.start();
  await flush();
  await monitor.noteForeground();
  assert.equal(monitor.getView().state, "connecting");

  // The new run reports repeated reconnect failures: the banner is due at 4 s.
  ws({ state: "disconnected", attempt: 3, retryInMs: 5000 });
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  assert.equal(connectionBanner(monitor.getView()), true);

  // A terminal stop or a real request failure also speaks after the window.
  snapshot = { state: "stopped", closeCode: 4403 };
  await monitor.noteForeground();
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, 4403);
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(connectionBanner(monitor.getView()), true);

  monitor.stop();
});

test("a network failure during the foreground grace keeps the offline banner", async () => {
  let snapshot: WsStatusPayload = { state: "stopped", closeCode: 1000 };
  const { clock, monitor } = setup({
    readSnapshot: async () => snapshot,
  });
  monitor.start();
  await flush();
  await monitor.noteForeground();
  monitor.noteNetworkFailure();
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().settled, undefined);

  // The stale self-stop after the real failure must not erase it.
  snapshot = { state: "stopped", closeCode: 1000 };
  await monitor.noteForeground();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  assert.equal(connectionBanner(monitor.getView()), true);
  monitor.stop();
});

test("two foreground returns reset one window without a flash", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "stopped", closeCode: 4403 }),
  });
  monitor.start();
  ws({ state: "stopped", closeCode: 4403 });
  assert.equal(monitor.getView().settled, true);
  const seen: (boolean | undefined)[] = [];
  monitor.subscribe(() => {
    seen.push(monitor.getView().settled);
  });

  const first = monitor.noteForeground();
  const second = monitor.noteForeground();
  await first;
  await second;
  assert.equal(monitor.getView().settled, undefined);
  assert.ok(
    seen.every((settled) => settled !== true),
    "the window never re-settles mid-flight",
  );

  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  monitor.stop();
});

test("stop resets the settled gate for the next start", () => {
  const { clock, monitor } = setup();
  monitor.start();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);

  monitor.stop();
  assert.equal(monitor.getView().settled, undefined);
  monitor.start();
  assert.equal(monitor.getView().settled, undefined, "a restart starts unsettled");
  monitor.stop();
});

test("a live connected event settles without ever showing the banner", () => {
  const { monitor, ws } = setup();
  const seen: boolean[] = [];
  monitor.subscribe(() => {
    seen.push(connectionBanner(monitor.getView()));
  });
  monitor.start();
  ws({ state: "connected" });
  assert.equal(monitor.getView().settled, true);
  assert.equal(monitor.getView().state, "connected");
  assert.ok(seen.every((visible) => visible === false));
  monitor.stop();
});

test("a ws connected event clears the banner and resumes the outbox", () => {
  const { monitor, connected, ws } = setup();
  monitor.start();
  ws({ state: "connected" });
  assert.equal(monitor.getView().state, "connected");
  assert.equal(connectionBanner(monitor.getView()), false);
  assert.equal(connected(), 1);
  ws({ state: "connected" });
  assert.equal(connected(), 1, "repeated connected events resume once");
  monitor.stop();
});

test("disconnected carries the kernel retry delay into the view", () => {
  const view = reduceConnection(
    { state: "connecting" },
    { type: "ws", payload: { state: "disconnected", attempt: 3, retryInMs: 8000 } },
  );
  assert.deepEqual(view, {
    state: "disconnected",
    attempt: 3,
    retryInMs: 8000,
  });
  assert.equal(connectionBanner(view), true);
});

test("stopped shows the terminal banner", () => {
  const { monitor, ws } = setup();
  monitor.start();
  ws({ state: "stopped", closeCode: 4401 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, 4401);
  assert.equal(connectionBanner(monitor.getView()), true);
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

test("a late snapshot still seeds after the debounce moved the view", async () => {
  let resolveRead: (payload: WsStatusPayload | undefined) => void = () => {};
  const { clock, monitor } = setup({
    readSnapshot: () =>
      new Promise<WsStatusPayload | undefined>((resolve) => {
        resolveRead = resolve;
      }),
  });
  monitor.start();
  // The cold-start debounce wins the race and shows "connecting".
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().state, "connecting");
  // The seed is no longer restricted to an untouched view: a terminal stop
  // that arrives late must still replace the placeholder.
  resolveRead({ state: "disconnected", attempt: 3, retryInMs: 5000 });
  await flush();
  assert.equal(monitor.getView().state, "disconnected");
  assert.equal(monitor.getView().attempt, 3);
  monitor.stop();
});

test("a snapshot read that throws retries exactly once", async () => {
  let reads = 0;
  const { clock, monitor } = setup({
    readSnapshot: async () => {
      reads += 1;
      if (reads === 1) {
        throw new Error("ipc not ready");
      }
      return { state: "disconnected", attempt: 3, retryInMs: 5000 };
    },
  });
  monitor.start();
  await flush();
  assert.equal(reads, 1);
  assert.equal(monitor.getView().state, "initial");

  clock.advance(SNAPSHOT_SEED_RETRY_MS);
  await flush();
  assert.equal(reads, 2);
  assert.equal(monitor.getView().state, "disconnected");

  // One retry only: nothing reads again, even long after.
  clock.advance(60_000);
  await flush();
  assert.equal(reads, 2);
  monitor.stop();
});

test("a live event that lands during the seed read wins", async () => {
  let resolveRead: (payload: WsStatusPayload | undefined) => void = () => {};
  const { monitor, ws } = setup({
    readSnapshot: () =>
      new Promise<WsStatusPayload | undefined>((resolve) => {
        resolveRead = resolve;
      }),
  });
  monitor.start();
  ws({ state: "connected" });
  resolveRead({ state: "stopped", closeCode: 4400 });
  await flush();
  assert.equal(monitor.getView().state, "connected");
  monitor.stop();
});

test("a stop during the seed retry reads and publishes nothing", async () => {
  let reads = 0;
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => {
      reads += 1;
      throw new Error("ipc not ready");
    },
  });
  monitor.start();
  await flush();
  assert.equal(reads, 1);

  // Give the monitor a non-initial view so stop()'s reset is observable.
  ws({ state: "connected" });
  const states: string[] = [];
  const off = monitor.subscribe(() => {
    states.push(monitor.getView().state);
  });
  monitor.stop();
  assert.deepEqual(states, ["initial"]);

  clock.advance(SNAPSHOT_SEED_RETRY_MS);
  await flush();
  assert.equal(reads, 1, "the canceled retry never reads again");
  assert.deepEqual(states, ["initial"]);
  off();
});

test("a retry after a live event never applies the snapshot", async () => {
  let reads = 0;
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => {
      reads += 1;
      if (reads === 1) {
        throw new Error("ipc not ready");
      }
      return { state: "stopped", closeCode: 4400 };
    },
  });
  monitor.start();
  await flush();
  assert.equal(reads, 1);

  // A live event lands before the retry fires; the retry reuses the event
  // count from the first attempt, so its snapshot stays powerless.
  ws({ state: "disconnected", attempt: 1, retryInMs: 5000 });
  clock.advance(SNAPSHOT_SEED_RETRY_MS);
  await flush();
  assert.equal(reads, 2);
  assert.equal(monitor.getView().state, "disconnected");
  assert.equal(monitor.getView().closeCode, undefined);
  monitor.stop();
});

test("a seed from an old generation never lands on a restarted monitor", async () => {
  let resolveRead: (payload: WsStatusPayload | undefined) => void = () => {};
  const { monitor } = setup({
    readSnapshot: () =>
      new Promise<WsStatusPayload | undefined>((resolve) => {
        resolveRead = resolve;
      }),
  });
  monitor.start();
  const firstRead = resolveRead;
  monitor.stop();
  // A new generation issues its own seed read.
  monitor.start();
  const secondRead = resolveRead;

  firstRead({ state: "stopped", closeCode: 4400 });
  await flush();
  assert.equal(
    monitor.getView().state,
    "initial",
    "the old generation's answer must not reach the new view",
  );

  secondRead({ state: "connected" });
  await flush();
  assert.equal(monitor.getView().state, "connected");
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
  assert.equal(connectionBanner(monitor.getView()), true);
  monitor.stop();
});

test("a page pull probes exactly once and a failure keeps the banner", async () => {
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
  assert.equal(connectionBanner(monitor.getView()), true);

  // The failed user probe does not arm anything behind the pull.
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

test("a fresh probe does not wait behind an older probe that has not settled", async () => {
  let probeCalls = 0;
  const resolvers: Array<(value: { reachable: boolean }) => void> = [];
  const probe = createNetworkProbe({
    networkEnable: async () => {},
    networkProbe: () => {
      probeCalls += 1;
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    },
  });

  const old = probe();
  await flush();
  assert.equal(probeCalls, 1);

  // Typing into the composer asks for a fresh answer immediately; it must not
  // inherit an older probe that may be stuck on a cold or suspended socket.
  const fresh = probe({ fresh: true });
  await flush();
  assert.equal(probeCalls, 2);
  assert.notEqual(fresh, old);

  // The older attempt settling late must not clear the newer in-flight probe.
  resolvers[0]({ reachable: false });
  assert.equal(await old, false);
  const joined = probe();
  await flush();
  assert.equal(probeCalls, 2, "the fresh probe is still the shared in-flight");
  resolvers[1]({ reachable: true });
  assert.equal(await fresh, true);
  assert.equal(await joined, true);
});

test("a hung probe older than the reuse window is superseded", async () => {
  let now = 0;
  let probeCalls = 0;
  const resolvers: Array<(value: { reachable: boolean }) => void> = [];
  const probe = createNetworkProbe(
    {
      networkEnable: async () => {},
      networkProbe: () => {
        probeCalls += 1;
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      },
    },
    () => now,
  );

  const first = probe();
  await flush();
  now = NETWORK_PROBE_REUSE_MS - 1;
  const second = probe();
  await flush();
  assert.equal(probeCalls, 1, "a recent probe is still shared");
  assert.equal(second, first);

  // Once the old attempt is past the reuse window it is treated as stuck.
  now = NETWORK_PROBE_REUSE_MS;
  const third = probe();
  await flush();
  assert.equal(probeCalls, 2);
  resolvers[1]({ reachable: true });
  assert.equal(await third, true);
  resolvers[0]({ reachable: false });
  assert.equal(await first, false);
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

test("a failed probe keeps a terminal stop terminal", () => {
  const stopped: ConnectionView = { state: "offline", closeCode: 4409 };
  const probeFailed = reduceConnection(stopped, { type: "probe-failed" });
  assert.equal(probeFailed.closeCode, 4409);
  assert.equal(pullRetryEnabled(probeFailed), false);
  const networkFailed = reduceConnection(stopped, { type: "network-failure" });
  assert.equal(networkFailed.closeCode, 4409);
  assert.equal(pullRetryEnabled(networkFailed), false);
  // A plain outage has no code to carry.
  assert.equal(
    reduceConnection({ state: "connecting" }, { type: "probe-failed" })
      .closeCode,
    undefined,
  );
});

test("a reachable probe keeps a terminal stop terminal", () => {
  const stopped: ConnectionView = { state: "offline", closeCode: 4409 };
  const probeOk = reduceConnection(stopped, { type: "probe-ok" });
  assert.equal(probeOk.state, "offline");
  assert.equal(probeOk.closeCode, 4409);
  assert.equal(pullRetryEnabled(probeOk), false);
  // Without a close code a reachable probe moves to recovering connecting.
  assert.deepEqual(
    reduceConnection({ state: "offline" }, { type: "probe-ok" }),
    { state: "connecting", recovering: true },
  );
  assert.deepEqual(
    reduceConnection({ state: "disconnected", attempt: 3 }, { type: "probe-ok" }),
    { state: "connecting", recovering: true },
  );
  // A connected stream stays connected.
  assert.deepEqual(
    reduceConnection({ state: "connected" }, { type: "probe-ok" }),
    { state: "connected" },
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
  const start = source.indexOf("const bannerVisible =");
  const condition = source.slice(
    start,
    source.indexOf("const [pullTier", start),
  );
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
    /sessionView\.loggedIn/,
    "a logged-out shell has no relay link to report on",
  );
  // A seeded offline snapshot alone must not flash the banner: the gate waits
  // for the first live event or the 4 s silence window.
  assert.match(condition, /connectionView\.settled === true/);
  // The banner state comes from the shared session view, not a new IPC call.
  assert.match(source, /useSessionView\(\)/);
  // UI-side probes stay on the page: both pull finishes probe off the
  // gesture outcome.
  assert.match(
    source,
    /if \(outcome\.probe\) \{\s*void connectionMonitor\.probeNow\(\);/,
  );
  // The banner has no retry button of its own; tapping the strip only opens
  // the neutral dialog, and the page pull remains the retry path.
  assert.ok(
    !source.includes("connection-banner-action"),
    "the banner has no retry button",
  );
  assert.ok(!source.includes("aria-disabled"), "no banner button to disable");
  assert.match(source, /className="connection-banner-trigger"/);
  assert.match(source, /onClick=\{\(\) => networkPermission\.open\(\)\}/);
  // Two probe sites: the touch finish and the pointer up.
  assert.equal(
    (source.match(/connectionMonitor\.probeNow\(\)/g) ?? []).length,
    2,
    "the touch finish and the pointer up probe",
  );
});

function readKeelAppSource(): string {
  return readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
}

function bannerVisibleCondition(source: string): string {
  const start = source.indexOf("const bannerVisible =");
  assert.ok(start >= 0, "bannerVisible declaration exists");
  return source.slice(start, source.indexOf("const [pullTier", start));
}

test("an inactive app suppresses the connection banner even while the page stays visible", () => {
  const source = readKeelAppSource();
  const condition = bannerVisibleCondition(source);
  assert.match(
    condition,
    /appActiveState &&\s*pageVisible/,
    "inactive covers keep visibilityState visible; appActiveState must gate the banner",
  );
  // The connection state alone would show the banner; only the app-active gate
  // hides it while the StoreKit/system cover is up.
  assert.equal(
    connectionBanner({ state: "offline", settled: true }),
    true,
  );
  assert.equal(
    connectionBanner({ state: "offline", settled: true, closeCode: 1000 }),
    true,
  );
  const gateAt = source.indexOf("if (!bannerVisible)");
  assert.ok(gateAt >= 0, "banner render gate exists");
  const renderGate = source.slice(gateAt, gateAt + 120);
  assert.match(renderGate, /return null;/);
  const bannerBlock = source.slice(
    source.indexOf("const probing = connectionView.probing"),
    source.indexOf("})()}", source.indexOf("const probing = connectionView.probing")),
  );
  assert.match(bannerBlock, /connection-banner/);
  assert.match(bannerBlock, /role="status"/);
});

test("an active app shows the connection banner from the real connection state", () => {
  const source = readKeelAppSource();
  assert.match(
    source,
    /const \[appActiveState, setAppActiveState\] = useState\(\s*\(\) => platform\.getAppState\(\) === "active",?\s*\);/,
    "appActiveState initializes from the authoritative platform AppState",
  );
  const setActiveAt = source.indexOf('setAppActiveState(state === "active")');
  assert.ok(setActiveAt >= 0, "appActiveState follows native AppState changes");
  const subscribeAt = source.lastIndexOf(
    "const stop = platform.subscribeAppState",
    setActiveAt,
  );
  assert.ok(subscribeAt >= 0, "appActiveState subscription exists");
  const appStateBlock = source.slice(
    subscribeAt,
    source.indexOf("});", setActiveAt) + 3,
  );
  assert.match(appStateBlock, /setAppActiveState\(state === "active"\)/);
  assert.match(
    source,
    /networkPermission\.onAppActive\(\);[\s\S]{0,80}void connectionMonitor\.noteForeground\(\);/,
    "active return also opens the foreground reconnect grace",
  );
  // With appActiveState true the existing state rules still decide: a real
  // offline stream shows the banner, while connected/cold-start does not.
  assert.equal(
    connectionBanner({ state: "offline", settled: true }),
    true,
  );
  assert.equal(
    connectionBanner({ state: "connected", settled: true }),
    false,
  );
  assert.equal(connectionBanner({ state: "initial" }), false);
});

test("the app-active banner gate preserves cold start and background recovery", () => {
  const source = readKeelAppSource();
  const condition = bannerVisibleCondition(source);
  const activeGate = condition.indexOf("appActiveState");
  const visibleGate = condition.indexOf("pageVisible");
  assert.ok(
    activeGate >= 0 && visibleGate > activeGate,
    "appActiveState is part of the foreground gate before pageVisible",
  );
  assert.match(condition, /connectionView\.settled === true/);
  assert.match(condition, /sessionView\.loggedIn/);
  // Cold-start seed and foreground return still hide the banner while the
  // reconnect window is open; no probe is added to the foreground path.
  assert.match(
    source,
    /void connectionMonitor\.noteForeground\(\{ grace: false \}\);/,
  );
  assert.match(source, /void connectionMonitor\.noteForeground\(\);/);
  assert.ok(
    !source.includes("connectionMonitor.noteVisible"),
    "no visibility-only foreground signal was introduced",
  );
  assert.ok(
    !source.includes("connectionMonitor.noteHidden"),
    "no visibility-only background signal was introduced",
  );
});

test("the connection banner is scoped to the Chats list root", () => {
  const source = readKeelAppSource();
  const condition = bannerVisibleCondition(source);
  assert.match(condition, /chatsRootActive/, "banner renders only on the Chats list");
  assert.match(source, /onChatsRootActiveChange=\{setChatsRootActive\}/);
  const tabs = readFileSync(
    new URL("../src/AppTabs.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    tabs,
    /const chatsRootActive =\s*tabs\.active === "chats" &&\s*atTabRoot\(tabs\)/,
  );
  assert.match(tabs, /onChatsRootActiveChangeRef\.current\?\.\(chatsRootActive\)/);
  assert.match(tabs, /onChatsRootActiveChangeRef\.current\?\.\(false\)/);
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
  assert.equal(connectionBanner(monitor.getView()), true);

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

test("a snapshot cannot overwrite an event that lands inside the publish", async () => {
  const { clock, monitor, ws } = setup({
    readSnapshot: async () => ({ state: "stopped", closeCode: 4400 }),
  });
  monitor.start();
  await flush();
  clock.advance(CONNECTING_DEBOUNCE_MS);
  assert.equal(monitor.getView().settled, true);
  // The foreground publish runs its listeners synchronously, and one of them
  // can deliver a live event. `gen`/`seen` are captured before that publish,
  // so the snapshot read that follows must be discarded (bob N5).
  let injected = false;
  const unsubscribe = monitor.subscribe(() => {
    if (!injected) {
      injected = true;
      ws({ state: "connected" });
    }
  });
  await monitor.noteForeground();
  unsubscribe();
  assert.equal(injected, true, "the listener ran inside the publish");
  assert.equal(monitor.getView().state, "connected");
  assert.equal(monitor.getView().closeCode, undefined);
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
  // The startup seed opts out of the grace window: boot is not a foreground
  // return, so a live event (a terminal stop included) settles at once.
  assert.match(
    app,
    /void connectionMonitor\.noteForeground\(\{ grace: false \}\);/,
  );
  const effect = app.slice(
    app.indexOf("const onVisibility"),
    app.indexOf("}, [platform, reconcile, networkPermission, connectionMonitor]"),
  );
  assert.ok(!effect.includes("probeNow"), "the foreground path never probes");
});

test("the banner waits for repeated kernel retries", () => {
  assert.equal(RETRY_BANNER_ATTEMPT_THRESHOLD, 3);
  // A missing attempt still means the stream is down: prompt rather than
  // stay silent.
  assert.equal(connectionBanner({ state: "disconnected" }), true);
  // A first drop is usually a kernel retry that succeeds; no banner yet.
  assert.equal(connectionBanner({ state: "disconnected", attempt: 0 }), false);
  assert.equal(connectionBanner({ state: "disconnected", attempt: 2 }), false);
  assert.equal(connectionBanner({ state: "disconnected", attempt: 3 }), true);
  assert.equal(connectionBanner({ state: "disconnected", attempt: 9 }), true);
  // A cold-start `connecting` is not a confirmed failure and shows no banner;
  // a recovering one keeps the banner until the ws connects.
  assert.equal(connectionBanner({ state: "connecting" }), false);
  assert.equal(connectionBanner({ state: "connecting", recovering: true }), true);
  // A recovering drop shows the banner even on attempt 0.
  assert.equal(
    connectionBanner({ state: "disconnected", attempt: 0, recovering: true }),
    true,
  );
  assert.equal(connectionBanner({ state: "offline" }), true);
  assert.equal(connectionBanner({ state: "initial" }), false);
  assert.equal(connectionBanner({ state: "connected" }), false);
});

test("a probe marks the banner as probing and joins one request", async () => {
  let probeCalls = 0;
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { monitor, ws } = setup({
    probe: () => {
      probeCalls += 1;
      return new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      });
    },
  });
  monitor.start();
  ws({ state: "disconnected", attempt: 3 });
  let publishes = 0;
  const off = monitor.subscribe(() => {
    publishes += 1;
  });

  const first = monitor.probeNow();
  assert.equal(publishes, 1, "going probing publishes");
  assert.equal(monitor.getView().probing, true);
  assert.equal(connectionBanner(monitor.getView()), true);
  // A second pull joins the same flight; there is one probe, not two.
  const second = monitor.probeNow();
  assert.equal(probeCalls, 1);
  assert.equal(publishes, 1, "the joined pull publishes nothing");

  resolveProbe(true);
  await first;
  await second;
  assert.equal(probeCalls, 1);
  assert.equal(monitor.getView().probing, undefined, "settling drops the flag");
  // The reachable probe moves the view to recovering — the banner stays until
  // the ws connects (2026-12-15 ruling).
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().recovering, true);
  assert.equal(connectionBanner(monitor.getView()), true);
  assert.equal(publishes, 3, "probing, the settle and the flag clear publish");
  off();
  monitor.stop();
});

test("a reachable probe moves a live-down view to connecting and resumes the outbox", async () => {
  let probeOnline = 0;
  const { monitor, ws } = setup({
    probe: async () => true,
    onProbeOnline: () => {
      probeOnline += 1;
    },
  });
  monitor.start();
  ws({ state: "disconnected", attempt: 3 });

  await monitor.probeNow();
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().recovering, true);
  assert.equal(probeOnline, 1, "the outbox resumes on a reachable probe");
  assert.equal(monitor.getView().probing, undefined);
  monitor.stop();
});

test("a null probe conclusion still clears the ring", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { monitor, ws } = setup({
    probe: () =>
      new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      }),
  });
  monitor.start();
  ws({ state: "disconnected", attempt: 3 });
  const flight = monitor.probeNow();
  assert.equal(monitor.getView().probing, true);

  resolveProbe(null);
  await flight;
  assert.equal(monitor.getView().probing, undefined);
  assert.equal(monitor.getView().state, "disconnected", "null keeps the view");
  monitor.stop();
});

test("stop clears an in-flight probe", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { monitor } = setup({
    probe: () =>
      new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      }),
  });
  monitor.start();
  const flight = monitor.probeNow();
  assert.equal(monitor.getView().probing, true);

  monitor.stop();
  assert.equal(monitor.getView().probing, undefined);

  // A late answer from the old generation is a no-op on the fresh view.
  resolveProbe(true);
  await flight;
  assert.equal(monitor.getView().probing, undefined);
  assert.equal(monitor.getView().state, "initial");
});

test("a live ws transition keeps the ring while the probe is in flight", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { monitor, ws } = setup({
    probe: () =>
      new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      }),
  });
  monitor.start();
  ws({ state: "disconnected", attempt: 3 });
  const flight = monitor.probeNow();

  ws({ state: "disconnected", attempt: 4, retryInMs: 3000 });
  assert.equal(monitor.getView().probing, true, "apply keeps the flag");
  assert.equal(monitor.getView().attempt, 4);

  resolveProbe(false);
  await flight;
  assert.equal(monitor.getView().probing, undefined);
  assert.equal(monitor.getView().state, "offline");
  monitor.stop();
});

test("a terminal stop while a probe is in flight stays terminal", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { monitor, ws } = setup({
    probe: () =>
      new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      }),
  });
  monitor.start();
  ws({ state: "disconnected", attempt: 3 });
  const flight = monitor.probeNow();
  assert.equal(monitor.getView().probing, true);

  // The terminal stop outranks the probe feedback: the view carries both the
  // close code and the still-in-flight flag, and the UI renders it with the
  // warning icon and `offlineTerminal` copy (the ring is suppressed).
  ws({ state: "stopped", closeCode: 4401 });
  assert.equal(monitor.getView().state, "offline");
  assert.equal(monitor.getView().closeCode, 4401);
  assert.equal(monitor.getView().probing, true, "apply keeps the flag");
  assert.equal(pullRetryEnabled(monitor.getView()), false, "the pull stays off");

  // Settling does not revive the ring, and even a late success cannot
  // downgrade the terminal stop (the reducer mirrors probe-failed here).
  resolveProbe(true);
  await flight;
  assert.equal(monitor.getView().probing, undefined);
  assert.equal(monitor.getView().closeCode, 4401);
  assert.equal(monitor.getView().state, "offline");
  assert.equal(connectionBanner(monitor.getView()), true);
  monitor.stop();
});

test("the UI drops the ring after the probe safety timeout", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  const { clock, monitor, ws } = setup({
    probe: () =>
      new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      }),
  });
  monitor.start();
  ws({ state: "disconnected", attempt: 3 });
  const flight = monitor.probeNow();
  assert.equal(monitor.getView().probing, true);

  clock.advance(PROBE_UI_TIMEOUT_MS - 1);
  assert.equal(monitor.getView().probing, true);
  clock.advance(1);
  assert.equal(
    monitor.getView().probing,
    undefined,
    "the ring cannot freeze forever",
  );
  assert.equal(monitor.getView().state, "disconnected");

  // A result that lands after the timeout must not revive the ring.
  resolveProbe(true);
  await flight;
  assert.equal(monitor.getView().probing, undefined);
  assert.equal(monitor.getView().state, "connecting");
  monitor.stop();
});

test("a probe that lands after stop leaves the new generation untouched", async () => {
  let resolveProbe: (value: boolean | null) => void = () => {};
  let probeCalls = 0;
  const { monitor } = setup({
    probe: () => {
      probeCalls += 1;
      return new Promise<boolean | null>((resolve) => {
        resolveProbe = resolve;
      });
    },
  });
  monitor.start();
  const stale = monitor.probeNow();
  assert.equal(monitor.getView().probing, true);
  monitor.stop();

  // A fresh generation starts clean; the old promise settling later must not
  // touch it, and the new generation's own probe applies normally.
  monitor.start();
  resolveProbe(true);
  await stale;
  assert.equal(monitor.getView().state, "initial");
  assert.equal(monitor.getView().probing, undefined);
  assert.equal(connectionBanner(monitor.getView()), false);

  const fresh = monitor.probeNow();
  assert.equal(probeCalls, 2);
  assert.equal(monitor.getView().probing, true);
  resolveProbe(true);
  await fresh;
  assert.equal(monitor.getView().probing, undefined);
  assert.equal(monitor.getView().state, "connecting");
  assert.equal(monitor.getView().recovering, true);
  assert.equal(connectionBanner(monitor.getView()), true);
  monitor.stop();
});

test("the page pull retries only recoverable states", () => {
  // A plain network outage (no closeCode) is what users pull for.
  assert.equal(pullRetryEnabled({ state: "offline" }), true);
  // A terminal kernel stop also maps to offline but carries a closeCode; the
  // kernel's own reconnect owns that case.
  assert.equal(pullRetryEnabled({ state: "offline", closeCode: 4409 }), false);
  assert.equal(pullRetryEnabled({ state: "offline", closeCode: 4401 }), false);
  // Retrying states qualify; a cold-start `connecting` and a quiet first drop
  // show no banner, and healthy states do not either. A recovering view keeps
  // the pull until a terminal close code or a live connection.
  assert.equal(pullRetryEnabled({ state: "connecting" }), false);
  assert.equal(pullRetryEnabled({ state: "connecting", recovering: true }), true);
  assert.equal(
    pullRetryEnabled({
      state: "connecting",
      recovering: true,
      closeCode: 4403,
    }),
    false,
  );
  assert.equal(pullRetryEnabled({ state: "disconnected" }), true);
  assert.equal(pullRetryEnabled({ state: "disconnected", attempt: 3 }), true);
  assert.equal(pullRetryEnabled({ state: "disconnected", attempt: 1 }), false);
  assert.equal(
    pullRetryEnabled({ state: "disconnected", attempt: 1, recovering: true }),
    true,
  );
  assert.equal(pullRetryEnabled({ state: "connected" }), false);
  assert.equal(pullRetryEnabled({ state: "initial" }), false);
});

test("pull travel maps to a damped, armed banner state", () => {
  assert.equal(PULL_START_PX, 8);
  assert.equal(PULL_TRIGGER_PX, 56);
  assert.equal(PULL_MAX_PX, 48);
  // The offset starts at zero once the start threshold is crossed, and the
  // cap lands exactly on the trigger (56 - 8 = 48).
  const cases = [
    [0, false, 0, false],
    [8, false, 0, false],
    [9, true, 1, false],
    [48, true, 40, false],
    [55, true, 47, false],
    [56, true, 48, true],
    [100, true, 48, true],
  ] as const;
  for (const [raw, active, offset, armed] of cases) {
    assert.deepEqual(pullBannerState(raw), { active, offset, armed });
  }
  // Upward travel never moves or arms the banner.
  assert.deepEqual(pullBannerState(-10), {
    active: false,
    offset: 0,
    armed: false,
  });
});

test("the page wires a pull without stealing taps or scrolling", () => {
  const app = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  const styles = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  for (const handler of [
    "onPointerDown",
    "onPointerMove",
    "onPointerUp",
    "onPointerCancel",
    "onLostPointerCapture",
  ]) {
    assert.ok(app.includes(handler), `missing ${handler}`);
  }
  // Every event goes through the pure gesture machine.
  assert.match(app, /pullGestureEvent\(pullRef\.current/);
  // Option A capture: the press itself never captures (an ordinary click
  // keeps its target); the root captures when the drag engages and when the
  // pointer leaves it mid-gesture.
  const downBlock = app.slice(
    app.indexOf("onPointerDown={"),
    app.indexOf("onPointerMove={"),
  );
  assert.ok(
    !downBlock.includes("setPointerCapture"),
    "the press itself never captures",
  );
  assert.match(
    app,
    /if \(outcome\.capture\) \{[\s\S]*?try \{\s*event\.currentTarget\.setPointerCapture\(event\.pointerId\);\s*\} catch \{/,
  );
  assert.match(
    app,
    /onPointerOut=\{\(event\) => \{[\s\S]*?pullRef\.current\.pointerId !== event\.pointerId[\s\S]*?event\.currentTarget\.contains\(to\)[\s\S]*?setPointerCapture\(event\.pointerId\)/,
  );
  // A press the page never saw released (mouse up over the window chrome) is
  // finished by the window listeners, as a cancel.
  assert.match(
    app,
    /window\.addEventListener\("pointerup", abandon\);\s*window\.addEventListener\("pointercancel", abandon\);/,
  );
  // Touch is driven by the native listeners, so pointer handlers bow out.
  assert.match(app, /if \(event\.pointerType === "touch"\) \{\s*return;\s*\}/);
  // Engage is the only moment the browser is denied the gesture.
  assert.match(
    app,
    /if \(outcome\.state\.engaged\) \{[\s\S]*?event\.preventDefault\(\);\s*syncPullVisual\(outcome\.state\.rawPx\);/,
  );
  assert.match(
    app,
    /addEventListener\("touchmove", onTouchMove, \{ passive: false \}\)/,
  );
  // The pullable condition is judged once at pointerdown, from the target's
  // scroll ancestor and the live banner state; engage re-reads the list top
  // and requires a cancelable move.
  assert.match(app, /function scrollableAncestor\(/);
  assert.match(app, /pullRetryEnabled\(connectionView\)/);
  assert.match(app, /canPull: single && canStartPull\(\)/);
  assert.match(app, /canPull: canStartPull\(\)/);
  assert.match(app, /atTop: atTopOf\(pullScrollRef\.current\)/);
  assert.match(app, /cancelable: event\.cancelable/);
  // Cancel and lost capture reset without probing (M3).
  assert.match(app, /type: "cancel"/);
  assert.match(app, /type: "lost"/);
  // Only a loss that targeted the page root cancels; a child's
  // lostpointercapture (its capture moving to the root) bubbles up with a
  // different target and must not reset the pull.
  assert.match(app, /self: event\.target === event\.currentTarget,/);
  // The click trailing an engaged pointerup is swallowed at the root; keyboard
  // activation (detail 0) and ordinary taps are untouched.
  const captureStart = app.indexOf("onClickCapture={");
  const captureBlock = app.slice(
    captureStart,
    app.indexOf("\n      }}", captureStart),
  );
  assert.match(
    captureBlock,
    /shouldActivateOnClick\(\s*pullRef\.current\.lastPointerUpAt,/,
  );
  assert.match(captureBlock, /event\.preventDefault\(\);/);
  assert.match(captureBlock, /event\.stopPropagation\(\);/);
  assert.match(app, /event\.detail > 0 &&/);
  // probeNow stays on the gesture completion only.
  assert.equal(
    (app.match(/connectionMonitor\.probeNow\(\)/g) ?? []).length,
    2,
    "the touch finish and the pointer up are the only probes",
  );
  // React carries only the tier; the drag writes the transform itself (S3).
  assert.match(app, /pageBodyRef\.current\.style\.transform =/);
  assert.ok(!app.includes("setPull("), "no per-frame pull state");
  // The release drops the tier before clearing the transform, so the CSS
  // transition is back and the body eases home instead of snapping (N1).
  assert.match(
    app,
    /setPullTier\(\(current\) =>[\s\S]*?requestAnimationFrame\(\(\) => \{/,
  );
  // A banner that disappears resets leftover pull state (M2).
  assert.match(
    app,
    /if \(bannerVisible\) \{\s*return;\s*\}\s*pullRef\.current = INITIAL_PULL_GESTURE;/,
  );
  // Hooks must run on every render: `boot` starts as "loading" and the
  // component returns early, so a hook declared after those early returns
  // would change the hook count between renders and crash on cold start.
  const pullTierAt = app.indexOf("const [pullTier");
  const failedReturnAt = app.indexOf('if (boot === "failed")');
  const loadingReturnAt = app.indexOf('if (boot === "loading")');
  const lockModeAt = app.indexOf("const lockMode =");
  assert.ok(pullTierAt > 0, "the pull-tier state anchor exists");
  assert.ok(
    failedReturnAt > 0 &&
      loadingReturnAt > failedReturnAt &&
      lockModeAt > loadingReturnAt,
    "both boot early returns and the lockMode anchor exist, in order",
  );
  assert.ok(
    pullTierAt < failedReturnAt && pullTierAt < loadingReturnAt,
    "pull state is declared before both boot early returns",
  );
  // No hook call may sit between an early return and the component's main
  // return: on the renders that return early it would not run, changing the
  // hook order (bob N1) — a slice that stopped at lockMode would miss a hook
  // declared between lockMode and the main return.
  const mainReturnAt = app.indexOf("\n  return (", lockModeAt);
  assert.ok(mainReturnAt > lockModeAt, "the main return follows lockMode");
  assert.doesNotMatch(
    app.slice(failedReturnAt, mainReturnAt),
    /\buse[A-Z][A-Za-z0-9_]*\(/,
  );
  // The banner is one fixed red line: one icon slot plus copy, no drag, no
  // button and no rail. Past the pull threshold that slot becomes a spinning
  // ring, and the same node carries the in-flight probe.
  const bannerStart = app.indexOf("const probing = connectionView.probing");
  const bannerBlock = app.slice(
    bannerStart,
    app.indexOf("})()}", bannerStart),
  );
  assert.match(bannerBlock, /role="status"/);
  assert.match(bannerBlock, /className=\{bannerClass\}/);
  assert.match(
    bannerBlock,
    /const bannerClass = `connection-banner\$\{[\s\S]*?terminal \? " is-terminal" : spinning \? " is-armed" : ""[\s\S]*?\}`/,
  );
  // A terminal stop short-circuits the pull copy before the tiers are read.
  assert.ok(
    bannerBlock.indexOf("closeCode") < bannerBlock.indexOf("pullTier.active"),
    "the terminal copy outranks the pull tiers",
  );
  // One svg node serves both the warning icon and the ring: no key, no second
  // svg, so armed -> probing keeps the same DOM node and rotation phase.
  assert.equal(
    (bannerBlock.match(/<svg/g) ?? []).length,
    1,
    "the icon slot is one svg",
  );
  assert.match(
    bannerBlock,
    /className=\{spinning \? "banner-spinner" : undefined\}/,
  );
  assert.ok(!bannerBlock.includes("key="), "no key remounts the spinner");
  assert.match(
    bannerBlock,
    /const spinning = !terminal && \(pullTier\.armed \|\| probing\);/,
  );
  assert.match(bannerBlock, /strokeDasharray="30 14"/);
  assert.match(bannerBlock, /cx=\{9\}\s*cy=\{9\}\s*r=\{7\}/);
  assert.match(bannerBlock, /aria-hidden="true"/);
  // Copy priority: terminal > probing > armed > pullHint > offline. A terminal
  // stop means no automatic reconnect, so it outranks the probe feedback.
  assert.match(
    bannerBlock,
    /const label = terminal\s*\?\s*t\.connection\.offlineTerminal\s*:\s*probing\s*\?\s*t\.connection\.reconnecting[\s\S]*?pullTier\.armed\s*\?\s*t\.connection\.releaseHint[\s\S]*?t\.connection\.pullHint[\s\S]*?t\.connection\.offline;/,
  );
  // A terminal window never resolves to the reconnecting copy: the terminal
  // branch sits between `terminal ?` and the probing branch.
  assert.match(
    bannerBlock,
    /terminal\s*\?\s*t\.connection\.offlineTerminal\s*:\s*probing/,
  );
  assert.match(bannerBlock, /<circle cx="12" cy="12" r="9" \/>/);
  assert.match(bannerBlock, /<path d="M12 10\.5v5" \/>/);
  assert.match(bannerBlock, /<path d="M12 7\.6h\.01" \/>/);
  assert.match(bannerBlock, /<span>\{label\}<\/span>/);
  // Tapping the strip opens the neutral dialog; it is not a retry button.
  assert.match(
    bannerBlock,
    /<button\s*className="connection-banner-trigger"\s*type="button"\s*onClick=\{\(\) => networkPermission\.open\(\)\}/,
  );
  // Nothing the old style-banner chrome survives.
  for (const gone of [
    "connection-banner-action",
    "connection-banner-rail",
    "connection-banner-spinner",
    "connection-banner-icon",
    "connection-banner-title",
    "aria-disabled",
    "onPointer",
    "transform",
  ]) {
    assert.ok(!bannerBlock.includes(gone), `the banner still has ${gone}`);
  }
  // role="status" announces the copy; no aria-live region is added.
  assert.doesNotMatch(bannerBlock, /aria-live=/);
  // Styles: the page body moves; the banner stays put.
  assert.match(styles, /\.page-body \{[^}]*transition: transform 160ms ease;/s);
  assert.match(
    styles,
    /\.page-body\.dragging \{\s*transition: none;\s*\}/,
  );
  assert.match(
    styles,
    /\.connection-banner \{[^}]*gap: 10px;[^}]*min-height: 52px;[^}]*color: var\(--warning-ink\);/s,
  );
  assert.match(
    styles,
    /\.connection-banner\.is-armed \{\s*background: var\(--warning-dim-armed\);\s*\}/,
  );
  assert.match(
    styles,
    /\.connection-banner\.is-terminal \{\s*background: var\(--warning-dim\);\s*\}/,
  );
  assert.match(
    styles,
    /\.connection-banner svg \{[^}]*width: 18px;[^}]*height: 18px;/s,
  );
  assert.match(
    styles,
    /\.connection-banner \.banner-spinner \{[^}]*animation: keel-banner-spin 0\.9s linear infinite;/s,
  );
  assert.match(
    styles,
    /@keyframes keel-banner-spin \{\s*to \{\s*transform: rotate\(360deg\);\s*\}\s*\}/,
  );
  assert.match(
    styles,
    /prefers-reduced-motion: reduce[\s\S]*?\.connection-banner \.banner-spinner \{\s*animation: none;/,
  );
  assert.match(styles, /--conn-bg: rgba\(248, 113, 113, 0\.12\);/);
  assert.match(styles, /--conn-bg-armed: rgba\(248, 113, 113, 0\.18\);/);
  assert.match(styles, /--conn-border: rgba\(248, 113, 113, 0\.35\);/);
  assert.match(styles, /--conn-text: #f87171;/);
  // None of the removed pieces linger in the stylesheet or the component.
  assert.doesNotMatch(
    styles,
    /connection-banner-(action|rail|spinner|icon|copy|title|detail)/,
  );
  assert.ok(!styles.includes("connection-banner-in"), "no entrance animation");
  assert.ok(!styles.includes("connection-spin"), "no spinner keyframes");
  assert.ok(!app.includes("railBarRef"), "the rail writes are gone");
  assert.ok(
    !/\.connection-banner \{[^}]*touch-action: none;/s.test(styles),
    "the banner no longer owns vertical drags",
  );
});

test("web page headers sit above the offline banner", () => {
  const styles = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  // Web-header platforms pin the banner below the header instead of above it.
  assert.match(
    styles,
    /html:not\(\.keel-native-nav-visible\) \.keel-app > \.connection-banner,\s*html:not\(\.keel-native-nav-visible\) \.keel-app > \.network-notice \{[^}]*position: absolute;[^}]*top: calc\(env\(safe-area-inset-top, 0px\) \+ 57px\);[^}]*left: 0;[^}]*right: 0;[^}]*z-index: 6;/s,
  );
  assert.match(
    styles,
    /html:not\(\.keel-native-nav-visible\)\s*\.keel-app:has\(\.chat-head\)\s*>\s*\.connection-banner,[\s\S]*?top: calc\(env\(safe-area-inset-top, 0px\) \+ 53px\);/,
  );
  assert.match(
    styles,
    /html:not\(\.keel-native-nav-visible\)\s*\.keel-app:has\(\.content > \.chats-head\)\s*>\s*\.connection-banner,[\s\S]*?top: calc\(env\(safe-area-inset-top, 0px\) \+ 73px\);/,
  );
  // The header reserves the banner height so content starts below the banner.
  assert.match(
    styles,
    /\.keel-app:has\(> \.connection-banner\)\s*\.chats-head,[\s\S]*?\.settings-head \{[^}]*padding-bottom: calc\(12px \+ 52px\);/,
  );
  assert.match(
    styles,
    /\.keel-app:has\(> \.connection-banner\)\s*\.chat-head \{[^}]*padding-bottom: calc\(7px \+ 52px\);/,
  );
  assert.match(
    styles,
    /\.keel-app:has\(> \.network-notice\)\s*\.chats-head,[\s\S]*?\.settings-head \{[^}]*padding-bottom: calc\(12px \+ 61px\);/,
  );
  assert.match(
    styles,
    /\.keel-app:has\(> \.network-notice\)\s*\.chat-head \{[^}]*padding-bottom: calc\(7px \+ 61px\);/,
  );
  // iOS native nav keeps its own below-bar layout.
  assert.match(
    styles,
    /html\.keel-native-nav-visible \.keel-app:has\(\.app-tabs\):has\(> \.connection-banner\)[\s\S]*?padding-top: var\(--keel-native-nav-h, 0px\);/,
  );
});
