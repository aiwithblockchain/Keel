/**
 * Live-connection presentation state (1C).
 *
 * The kernel owns reconnection: it reports `ws-status` transitions
 * (connected / disconnected + countdown / stopped) and keeps the latest
 * snapshot in `SessionStatus.connection`. This module only turns those signals
 * (plus an explicit probe) into what the banner shows, and offers one
 * single-flight reachability probe shared by the banner, the outbox Retry and
 * the network-permission machine.
 *
 * Nothing here reads the vault, the database or the outbox; orchestration
 * (pausing/resuming outbox, mounting the banner) stays in `KeelApp`.
 */

import type { WsStatusPayload } from "@keel/contracts";

import type { VaultCoreClient } from "./types.ts";

export type ConnectionState =
  | "initial"
  | "connecting"
  | "connected"
  | "disconnected"
  | "offline";

/** What the banner shows above the tab shell. */
export type ConnectionBanner = "retrying" | "blocked" | null;

export interface ConnectionView {
  state: ConnectionState;
  /** Reconnect attempt reported by the kernel on `disconnected`. */
  attempt?: number;
  /** Kernel-reported delay until the next reconnect attempt. */
  retryInMs?: number;
  /** Close code of a terminal `stopped` state. */
  closeCode?: number;
}

export const INITIAL_CONNECTION_VIEW: ConnectionView = { state: "initial" };

/**
 * The banner stays hidden this long after the session expects a live stream:
 * a cold start routinely connects within two seconds, and a banner flashing
 * on every launch would be noise. Only silence past this window is a problem.
 */
export const CONNECTING_DEBOUNCE_MS = 4000;

/**
 * Foreground probes while the connection is down. The sequence restarts on
 * every downward transition and stays at the last step while it remains down;
 * probes are single-flight and only run while the page is visible.
 */
export const RETRY_PROBE_DELAYS_MS = [5000, 10000, 15000, 30000] as const;

export type ConnectionEvent =
  | { type: "ws"; payload: WsStatusPayload }
  | { type: "expected" }
  | { type: "probe-ok" }
  | { type: "probe-failed" }
  | { type: "network-failure" };

/** Pure transition; `ws` is authoritative over any probe conclusion. */
export function reduceConnection(
  view: ConnectionView,
  event: ConnectionEvent,
): ConnectionView {
  switch (event.type) {
    case "ws": {
      const payload = event.payload;
      if (payload.state === "connected") {
        return { state: "connected" };
      }
      if (payload.state === "disconnected") {
        return {
          state: "disconnected",
          ...(payload.attempt !== undefined ? { attempt: payload.attempt } : {}),
          ...(payload.retryInMs !== undefined
            ? { retryInMs: payload.retryInMs }
            : {}),
        };
      }
      return {
        state: "offline",
        ...(payload.closeCode !== undefined
          ? { closeCode: payload.closeCode }
          : {}),
      };
    }
    case "expected":
      return view.state === "initial" ? { state: "connecting" } : view;
    case "probe-ok":
      // A probe proves the relay is reachable, not that the stream is up.
      return view.state === "connected" ? view : { state: "connecting" };
    case "probe-failed":
    case "network-failure":
      // A failed request or probe proves the relay is unreachable, but it
      // must never downgrade a live stream: `ws-status` stays authoritative.
      return view.state === "connected" ? view : { state: "offline" };
  }
}

export function connectionBanner(view: ConnectionView): ConnectionBanner {
  switch (view.state) {
    case "disconnected":
    case "connecting":
      return "retrying";
    case "offline":
      return "blocked";
    default:
      return null;
  }
}

/** Whole seconds left before the kernel's retry, for the banner's countdown. */
export function remainingRetrySeconds(
  view: ConnectionView,
  nowMs: number,
  receivedAtMs: number | null,
): number | null {
  if (view.state !== "disconnected" || view.retryInMs === undefined) {
    return null;
  }
  const deadline = (receivedAtMs ?? nowMs) + view.retryInMs;
  return Math.max(0, Math.ceil((deadline - nowMs) / 1000));
}

/**
 * One reachability probe per client: `networkEnable` opens the gate first
 * (the gate is closed after lock), then `networkProbe` answers. Concurrent
 * callers share the in-flight promise, so a banner click, an automatic probe
 * and an outbox Retry never stack requests.
 *
 * `true` = reachable, `false` = clearly not, `null` = no conclusion (command
 * missing or errored).
 */
export function createNetworkProbe(
  core: Pick<VaultCoreClient, "networkEnable" | "networkProbe">,
): () => Promise<boolean | null> {
  let inFlight: Promise<boolean | null> | null = null;
  return () => {
    if (inFlight) {
      return inFlight;
    }
    const attempt = (async (): Promise<boolean | null> => {
      const enable = core.networkEnable;
      if (typeof enable === "function") {
        try {
          await enable.call(core);
        } catch {
          return false;
        }
      }
      const probe = core.networkProbe;
      if (typeof probe !== "function") {
        return null;
      }
      try {
        return (await probe.call(core)).reachable;
      } catch {
        return null;
      }
    })().finally(() => {
      if (inFlight === attempt) {
        inFlight = null;
      }
    });
    inFlight = attempt;
    return attempt;
  };
}

const probes = new WeakMap<
  object,
  () => Promise<boolean | null>
>();

/** The per-client probe shared by every caller (banner, outbox, KeelApp). */
export function networkProbeFor(
  core: Pick<VaultCoreClient, "networkEnable" | "networkProbe">,
): () => Promise<boolean | null> {
  const existing = probes.get(core);
  if (existing) {
    return existing;
  }
  const probe = createNetworkProbe(core);
  probes.set(core, probe);
  return probe;
}

export interface ConnectionMonitorDeps {
  /** The shared probe from {@link networkProbeFor}. */
  probe: () => Promise<boolean | null>;
  subscribeWs: (handler: (payload: WsStatusPayload) => void) => () => void;
  /** Seed from `SessionStatus.connection`; a late answer never overrides a newer event. */
  readSnapshot?: () => Promise<WsStatusPayload | undefined>;
  /** The live stream is up again: resume paused outbox work. */
  onConnected?: () => void;
  /** A probe said the relay is reachable while the stream is still down. */
  onProbeOnline?: () => void;
  isVisible?: () => boolean;
  /** Test seam; returns the cancel function. Defaults to `setTimeout`. */
  schedule?: (callback: () => void, ms: number) => () => void;
}

export interface ConnectionMonitor {
  subscribe(listener: () => void): () => void;
  getView(): ConnectionView;
  start(): void;
  stop(): void;
  /** Page became visible: re-arm the probe at the current step. */
  noteVisible(): void;
  /** Page went hidden: no probe runs until it is visible again. */
  noteHidden(): void;
  /** Banner tap: probe now (single-flight with any scheduled probe). */
  probeNow(): Promise<void>;
  /** A business request failed with NETWORK. */
  noteNetworkFailure(): void;
}

export function createConnectionMonitor(
  deps: ConnectionMonitorDeps,
): ConnectionMonitor {
  const schedule =
    deps.schedule ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    });
  const isVisible = deps.isVisible ?? (() => true);

  const listeners = new Set<() => void>();
  let view: ConnectionView = INITIAL_CONNECTION_VIEW;
  let started = false;
  let generation = 0;
  let stopWs: (() => void) | null = null;
  let cancelDebounce: (() => void) | null = null;
  let cancelProbe: (() => void) | null = null;
  let probeStep = 0;
  let probeInFlight = false;
  let pageHidden = false;

  function publish(next: ConnectionView): void {
    if (
      next.state === view.state &&
      next.attempt === view.attempt &&
      next.retryInMs === view.retryInMs &&
      next.closeCode === view.closeCode
    ) {
      return;
    }
    view = next;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function cancelProbeTimer(): void {
    if (cancelProbe) {
      cancelProbe();
      cancelProbe = null;
    }
  }

  function cancelDebounceTimer(): void {
    if (cancelDebounce) {
      cancelDebounce();
      cancelDebounce = null;
    }
  }

  function armDebounce(): void {
    cancelDebounceTimer();
    const gen = generation;
    cancelDebounce = schedule(() => {
      cancelDebounce = null;
      if (gen !== generation) {
        return;
      }
      apply({ type: "expected" });
    }, CONNECTING_DEBOUNCE_MS);
  }

  function armProbe(): void {
    cancelProbeTimer();
    // A hidden page does no network work; noteVisible re-arms this same step.
    if (!isVisible()) {
      return;
    }
    const gen = generation;
    const delay =
      RETRY_PROBE_DELAYS_MS[
        Math.min(probeStep, RETRY_PROBE_DELAYS_MS.length - 1)
      ];
    cancelProbe = schedule(() => {
      cancelProbe = null;
      if (gen !== generation || !isVisible()) {
        return;
      }
      // A canceled (hidden) probe never consumed its step, so returning to the
      // page resumes the same delay instead of pushing the retry out.
      probeStep += 1;
      void probeNow();
    }, delay);
  }

  function apply(event: ConnectionEvent): void {
    const next = reduceConnection(view, event);
    const wasConnected = view.state === "connected";
    const nowConnected = next.state === "connected";
    publish(next);
    if (event.type === "ws") {
      // A live transition supersedes the cold-start "silence" window.
      cancelDebounceTimer();
      probeStep = 0;
    }
    if (next.state === "disconnected" || next.state === "offline") {
      armProbe();
    } else if (next.state === "connecting") {
      armProbe();
    } else if (next.state === "connected") {
      cancelProbeTimer();
    }
    if (!wasConnected && nowConnected) {
      deps.onConnected?.();
    }
  }

  async function probeNow(): Promise<void> {
    if (probeInFlight) {
      return;
    }
    const gen = generation;
    probeInFlight = true;
    try {
      const online = await deps.probe();
      if (gen !== generation) {
        return;
      }
      if (online === true) {
        apply({ type: "probe-ok" });
        deps.onProbeOnline?.();
      } else if (online === false) {
        apply({ type: "probe-failed" });
      }
      // null = the probe could not answer; keep the current view.
    } finally {
      probeInFlight = false;
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getView() {
      return view;
    },
    start() {
      if (started) {
        return;
      }
      started = true;
      generation += 1;
      watch();
      armDebounce();
    },
    stop() {
      started = false;
      generation += 1;
      cancelDebounceTimer();
      cancelProbeTimer();
      stopWs?.();
      stopWs = null;
      probeInFlight = false;
      probeStep = 0;
      pageHidden = false;
      publish(INITIAL_CONNECTION_VIEW);
    },
    noteVisible() {
      if (!started || !isVisible()) {
        return;
      }
      // The debounce owns a cold start; a probe only helps once the stream is
      // known to be down.
      if (view.state === "connected" || view.state === "initial") {
        pageHidden = false;
        return;
      }
      const returning = pageHidden;
      pageHidden = false;
      if (returning) {
        // First transition back from hidden: probe at once, as 1C approved.
        // A failure re-arms the next step under the visibility gate.
        void probeNow();
        return;
      }
      if (cancelProbe === null && !probeInFlight) {
        armProbe();
      }
    },
    noteHidden() {
      pageHidden = true;
      cancelProbeTimer();
    },
    probeNow,
    noteNetworkFailure() {
      if (started) {
        apply({ type: "network-failure" });
      }
    },
  };

  function watch(): void {
    const gen = generation;
    stopWs = deps.subscribeWs((payload) => {
      if (gen !== generation) {
        return;
      }
      apply({ type: "ws", payload });
    });
    const read = deps.readSnapshot;
    if (!read) {
      return;
    }
    void read()
      .then((payload) => {
        if (gen !== generation || payload === undefined) {
          return;
        }
        // A live event that arrived while the snapshot was in flight is
        // authoritative; only an untouched "initial" may take the seed.
        if (view.state === "initial") {
          apply({ type: "ws", payload });
        }
      })
      .catch(() => undefined);
  }
}
