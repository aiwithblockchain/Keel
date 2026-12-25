/**
 * Live-connection presentation state (1C).
 *
 * The kernel owns reconnection: it reports `ws-status` transitions
 * (connected / disconnected / stopped) and keeps the latest
 * snapshot in `SessionStatus.connection`. This module only turns those signals
 * (plus an explicit probe) into what the banner shows. It never schedules its
 * own probes: a down stream stays down until the kernel reports a transition
 * or the user pulls the page.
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

/** Whether the shell should show the offline banner above the tab shell. */
export type ConnectionBanner = boolean;

export interface ConnectionView {
  state: ConnectionState;
  /** Reconnect attempt reported by the kernel on `disconnected`. */
  attempt?: number;
  /** Kernel-reported retry delay; snapshot-carried, the UI does not read it. */
  retryInMs?: number;
  /** A gesture-triggered probe is in flight (`probeNow`). */
  probing?: boolean;
  /**
   * The relay was proven reachable by a probe (`probe-ok`) and the view is
   * waiting for the ws `connected`. Set only by `probe-ok`; carried through
   * `connecting` / `disconnected` / `offline` until `connected` or `stop()`
   * clears it. A cold-start `connecting` never has it.
   */
  recovering?: boolean;
  /**
   * The connection state is authoritative since `start()`: a live `ws-status`
   * event has arrived, or the 4 s cold-start window has passed. A seeded
   * offline snapshot alone does not settle it, so a stale seed cannot flash
   * the banner during warm-up. Sticky for the generation: a later transient
   * offline event or seed cannot unset it; only `stop()` (lock, account
   * switch) resets it.
   */
  settled?: boolean;
  /** Close code of a terminal `stopped` state; 1000 (self-induced) is never stored. */
  closeCode?: number;
}

export const INITIAL_CONNECTION_VIEW: ConnectionView = { state: "initial" };

/**
 * The view stays `initial` — and the banner stays hidden — for this long after
 * the session expects a live stream. Settling the view at the window's end
 * does not show the banner by itself: a cold-start `connecting` has no
 * `recovering`, so it renders no banner. Only a confirmed failure (offline,
 * repeated reconnect failures past the retry threshold, or a `recovering`
 * view still waiting for `connected`) earns one.
 */
export const CONNECTING_DEBOUNCE_MS = 4000;

/**
 * A snapshot seed that could not read (IPC not up yet, or a store hiccup) is
 * retried once after this pause. One retry only: a stream that is genuinely
 * down still arrives through `ws-status`.
 */
export const SNAPSHOT_SEED_RETRY_MS = 1000;

/**
 * UI-only safety net for a probe that never settles: the spinner drops after
 * this long instead of freezing forever. The kernel still owns the real probe
 * timeout; this only stops the ring.
 */
export const PROBE_UI_TIMEOUT_MS = 10_000;

/**
 * Normal WebSocket close. The kernel's `close_policy` maps a server-sent 1000
 * to Retry and never publishes Stopped, so a 1000 the UI sees always comes
 * from a client-initiated stop (lock, background, network gate) — a
 * recoverable offline, not a terminal stop.
 */
export const WS_CLOSE_NORMAL = 1000;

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
  // Only a view already proved reachable keeps its "waiting for ws" flag
  // across the kernel's intermediate states; `connected` and `stop()` clear it.
  const recovering = view.recovering === true ? { recovering: true } : {};
  switch (event.type) {
    case "ws": {
      const payload = event.payload;
      if (payload.state === "connected") {
        return { state: "connected" };
      }
      if (payload.state === "disconnected") {
        return {
          state: "disconnected",
          ...recovering,
          ...(payload.attempt !== undefined ? { attempt: payload.attempt } : {}),
          ...(payload.retryInMs !== undefined
            ? { retryInMs: payload.retryInMs }
            : {}),
        };
      }
      return {
        state: "offline",
        ...recovering,
        ...(payload.closeCode !== undefined &&
        payload.closeCode !== WS_CLOSE_NORMAL
          ? { closeCode: payload.closeCode }
          : {}),
      };
    }
    case "expected":
      // Cold start or a foreground grace window settling: never `recovering`.
      return view.state === "initial" ? { state: "connecting" } : view;
    case "probe-ok":
      // A probe proves the relay is reachable, not that the stream is up: the
      // banner stays up (recovering) until `connected`. A terminal stop
      // outranks it: a late success must not reopen the pull.
      if (view.closeCode !== undefined) {
        return view;
      }
      return view.state === "connected"
        ? view
        : { state: "connecting", recovering: true };
    case "probe-failed":
    case "network-failure":
      // A failed request or probe proves the relay is unreachable, but it
      // must never downgrade a live stream: `ws-status` stays authoritative.
      // A terminal stop keeps its close code, so one failed probe cannot
      // re-enable the whole-page pull.
      return view.state === "connected"
        ? view
        : {
            state: "offline",
            ...recovering,
            ...(view.closeCode !== undefined
              ? { closeCode: view.closeCode }
              : {}),
          };
  }
}

/**
 * The banner appears once the kernel reports this many retries. The kernel's
 * `attempt` is 0-based, so this threshold first shows the banner on the fourth
 * failed reconnect — roughly 7–10 s after the link drops, i.e. "reconnect a
 * few times before the bar appears". This is the product decision; do not
 * "fix" it as an off-by-one later.
 */
export const RETRY_BANNER_ATTEMPT_THRESHOLD = 3;

export function connectionBanner(view: ConnectionView): ConnectionBanner {
  switch (view.state) {
    // A single drop is usually a kernel-driven retry that succeeds; only a
    // repeated failure earns the banner. A recovering view keeps it until the
    // stream actually connects.
    case "disconnected":
      // A missing attempt still means the stream is down: without a count we
      // would rather prompt than stay silent.
      return (
        view.recovering === true ||
        view.attempt === undefined ||
        view.attempt >= RETRY_BANNER_ATTEMPT_THRESHOLD
      );
    // A cold-start (or foreground-grace) `connecting` is not a confirmed
    // failure: the first login can take longer than the 4 s settle window, and
    // a banner flashing there is noise. A recovering `connecting` is different:
    // a probe already proved the relay reachable, and the banner stays until
    // the ws `connected` or a terminal close code.
    case "connecting":
      return view.recovering === true;
    case "offline":
      return true;
    default:
      return false;
  }
}

/**
 * Whether the page pull may retry: the banner is showing and the stop is not
 * terminal. A close code (e.g. 4400/4403/4409) keeps the banner visible but
 * disables the pull; the kernel's own reconnect owns that case.
 */
export function pullRetryEnabled(view: ConnectionView): boolean {
  return connectionBanner(view) && view.closeCode === undefined;
}

/** A pull must pass this many pixels before the page starts moving. */
export const PULL_START_PX = 8;
/** Reaching this raw distance arms the retry. */
export const PULL_TRIGGER_PX = 56;
/** Visual travel is damped: the page moves at most this far. */
export const PULL_MAX_PX = 48;

export interface PullBannerState {
  active: boolean;
  offset: number;
  armed: boolean;
}

/** Pure mapping from raw finger travel to the banner's pull state. */
export function pullBannerState(rawPx: number): PullBannerState {
  // Travel below the start threshold is ignored, so the banner never eases a
  // 1–8 px jitter; the remaining travel is capped at PULL_MAX_PX, and
  // PULL_TRIGGER_PX - PULL_START_PX = PULL_MAX_PX lines the cap up exactly
  // with the trigger.
  const offset = Math.min(Math.max(rawPx - PULL_START_PX, 0), PULL_MAX_PX);
  return {
    active: offset > 0,
    offset,
    armed: rawPx >= PULL_TRIGGER_PX,
  };
}

/** Marks the view as having a gesture-triggered probe in flight. */
function probingView(view: ConnectionView): ConnectionView {
  return { ...view, probing: true };
}

/** Drops the flag without leaving `probing: false` behind in the view shape. */
function withoutProbing(view: ConnectionView): ConnectionView {
  if (view.probing !== true) {
    return view;
  }
  const cleared = { ...view };
  delete cleared.probing;
  return cleared;
}

/** A client-requested normal close (background, lock, gate), not a failure. */
function isSelfStop(payload: WsStatusPayload): boolean {
  return (
    payload.state === "stopped" &&
    (payload.closeCode === undefined || payload.closeCode === WS_CLOSE_NORMAL)
  );
}

/** Drops a non-terminal offline back to `connecting` for a foreground return:
 * a new kernel run is starting, so the background self-stop is not a verdict. */
function pendingReconnect(view: ConnectionView): ConnectionView {
  const next: ConnectionView = { ...view, state: "connecting" };
  delete next.settled;
  delete next.attempt;
  delete next.retryInMs;
  return next;
}

/** Drops the settled flag so a foreground return can hide the banner at once. */
function withoutSettled(view: ConnectionView): ConnectionView {
  if (view.settled !== true) {
    return view;
  }
  const cleared = { ...view };
  delete cleared.settled;
  return cleared;
}

/**
 * Routine callers reuse a probe younger than this so a banner click, an
 * automatic probe and an outbox Retry never stack requests. An older attempt
 * may be stuck on a cold handshake or a socket the OS suspended, so a new
 * caller starts its own attempt instead of inheriting it (and a user-visible
 * retry can opt out immediately with `fresh`).
 */
export const NETWORK_PROBE_REUSE_MS = 1500;

export interface NetworkProbeOptions {
  /** Start a new request instead of joining a recent in-flight one. */
  fresh?: boolean;
}

export type NetworkProbe = (
  options?: NetworkProbeOptions,
) => Promise<boolean | null>;

/**
 * One reachability probe per client: `networkEnable` opens the gate first
 * (the gate is closed after lock), then `networkProbe` answers. Concurrent
 * callers normally share the in-flight promise; a stale probe or a `fresh`
 * caller starts a new attempt, and its result supersedes the older one.
 *
 * `true` = reachable, `false` = clearly not, `null` = no conclusion (command
 * missing or errored).
 */
export function createNetworkProbe(
  core: Pick<VaultCoreClient, "networkEnable" | "networkProbe">,
  now: () => number = Date.now,
): NetworkProbe {
  let inFlight: {
    promise: Promise<boolean | null>;
    startedAt: number;
  } | null = null;
  return (options) => {
    if (
      inFlight &&
      !options?.fresh &&
      now() - inFlight.startedAt < NETWORK_PROBE_REUSE_MS
    ) {
      return inFlight.promise;
    }
    const startedAt = now();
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
      if (inFlight?.promise === attempt) {
        inFlight = null;
      }
    });
    inFlight = { promise: attempt, startedAt };
    return attempt;
  };
}

const probes = new WeakMap<object, NetworkProbe>();

/** The per-client probe shared by every caller (banner, outbox, KeelApp). */
export function networkProbeFor(
  core: Pick<VaultCoreClient, "networkEnable" | "networkProbe">,
): NetworkProbe {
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
  /** Test seam; returns the cancel function. Defaults to `setTimeout`. */
  schedule?: (callback: () => void, ms: number) => () => void;
}

export interface ConnectionMonitor {
  subscribe(listener: () => void): () => void;
  getView(): ConnectionView;
  start(): void;
  stop(): void;
  /** Whole-page pull release: probe now (single-flight with any other probe). */
  probeNow(): Promise<void>;
  /**
   * Page returned to the foreground: reopen the uncertainty window (hide the
   * banner at once, re-arm the 4 s silence timer) and re-read the kernel's
   * latest connection snapshot. Local IPC only — no enable, no probe.
   *
   * `grace` defaults to true (a real foreground return, spec 增量 2: live
   * events inside the window only update the view). The startup seed passes
   * false — boot is not a return, and a terminal stop must settle at once.
   */
  noteForeground(options?: { grace?: boolean }): Promise<void>;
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

  const listeners = new Set<() => void>();
  let view: ConnectionView = INITIAL_CONNECTION_VIEW;
  let started = false;
  let generation = 0;
  let stopWs: (() => void) | null = null;
  let cancelDebounce: (() => void) | null = null;
  let cancelSeedRetry: (() => void) | null = null;
  let probeInFlight = false;
  // Identifies the current `probeNow` flight so its timeout and late result
  // can never touch a newer one.
  let probeToken = 0;
  // The first live ws event (or the debounce window) has made the view
  // authoritative; a snapshot seed alone does not.
  let settled = false;
  // True while a foreground return's grace window is open. Unlike the
  // cold-start window, live ws events inside it only update the view: they
  // neither settle the view nor cancel the timer, so a `disconnected` the
  // kernel accumulated in the background cannot flash the banner before the
  // reconnect has been attempted (spec 增量 2).
  let foregroundGrace = false;
  // True when the current offline view came only from a kernel self-stop
  // (normal close 1000), e.g. the app being backgrounded. A foreground return
  // clears it back to connecting; a real failure keeps its offline verdict.
  let selfStopped = false;
  // Counts live ws events so a foreground snapshot cannot overwrite one that
  // arrived while the read was in flight.
  let wsEvents = 0;

  function publish(next: ConnectionView): void {
    if (
      next.state === view.state &&
      next.attempt === view.attempt &&
      next.retryInMs === view.retryInMs &&
      next.probing === view.probing &&
      next.recovering === view.recovering &&
      next.settled === view.settled &&
      next.closeCode === view.closeCode
    ) {
      return;
    }
    view = next;
    for (const listener of [...listeners]) {
      listener();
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
      // Past the settle window — cold start or a foreground grace return —
      // silence settles the view: the kernel's own status is now authoritative
      // (a cold-start `connecting` has no `recovering` and shows no banner;
      // only a confirmed failure or a recovering view does).
      settled = true;
      foregroundGrace = false;
      apply({ type: "expected" });
    }, CONNECTING_DEBOUNCE_MS);
  }

  function apply(event: ConnectionEvent): void {
    // The background self-stop (or its late-arriving snapshot/event) must not
    // turn a foreground reconnect into an offline verdict before the kernel
    // has reported on the new run: connected, disconnected, a terminal stop
    // or a real network failure all apply normally.
    const effective =
      foregroundGrace && event.type === "ws" && isSelfStop(event.payload)
        ? ({ type: "expected" } as const)
        : event;
    const reduced = reduceConnection(view, effective);
    if (effective.type === "ws") {
      selfStopped = isSelfStop(effective.payload);
    } else if (effective.type !== "expected") {
      selfStopped = false;
    }
    // Sticky once the view has settled, except that a foreground return clears
    // it; during the resulting grace window live events update the view
    // without setting it (see `watch`). The probing flag rides along the same
    // way, so a live transition cannot drop the ring while its probe is in
    // flight.
    const carried = settled ? { ...reduced, settled: true } : reduced;
    const next = view.probing === true ? probingView(carried) : carried;
    const wasConnected = view.state === "connected";
    const nowConnected = next.state === "connected";
    publish(next);
    if (!wasConnected && nowConnected) {
      deps.onConnected?.();
    }
  }

  async function probeNow(): Promise<void> {
    if (probeInFlight) {
      return;
    }
    const gen = generation;
    const token = ++probeToken;
    probeInFlight = true;
    publish(probingView(view));
    // UI-only safety net: the ring drops after this long even if the probe
    // never settles. The kernel still owns the real timeout.
    const cancelTimeout = schedule(() => {
      if (gen !== generation || token !== probeToken) {
        return;
      }
      const cleared = withoutProbing(view);
      if (cleared !== view) {
        publish(cleared);
      }
    }, PROBE_UI_TIMEOUT_MS);
    try {
      const online = await deps.probe();
      if (gen !== generation || token !== probeToken) {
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
      cancelTimeout();
      if (token === probeToken) {
        probeInFlight = false;
        // A late answer after the UI timeout must not bring the ring back.
        if (gen === generation) {
          const cleared = withoutProbing(view);
          if (cleared !== view) {
            publish(cleared);
          }
        }
      }
    }
  }

  async function noteForeground(options?: {
    grace?: boolean;
  }): Promise<void> {
    const read = deps.readSnapshot;
    if (!started || !read) {
      return;
    }
    // A foreground return starts a fresh uncertainty window: the page becomes
    // visible in this same frame, so the banner is hidden before the snapshot
    // (which may still carry the previous offline/terminal state) is read.
    // The window is a grace window by default: live events arriving before it
    // closes only update the view (`watch`), and a repeat call restarts the
    // 4 s. The startup seed passes grace:false — it still strips the gate and
    // arms the 4 s cold-start timer, but live events settle it immediately
    // (boot is not a return; a terminal stop must not wait the window out).
    // The generation and event count are captured before the synchronous
    // publish below: a listener may run inside it, and a live event that lands
    // there must still disqualify the snapshot (N5).
    const gen = generation;
    const seen = wsEvents;
    const grace = options?.grace !== false;
    settled = false;
    foregroundGrace = grace;
    armDebounce();
    if (grace && selfStopped) {
      selfStopped = false;
      publish(pendingReconnect(view));
    } else {
      publish(withoutSettled(view));
    }
    let payload: WsStatusPayload | undefined;
    try {
      payload = await read();
    } catch {
      return;
    }
    if (gen !== generation || payload === undefined) {
      return;
    }
    // A live event that landed during the read is authoritative.
    if (wsEvents !== seen) {
      return;
    }
    apply({ type: "ws", payload });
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
      settled = false;
      foregroundGrace = false;
      selfStopped = false;
      watch();
      armDebounce();
    },
    stop() {
      started = false;
      generation += 1;
      settled = false;
      foregroundGrace = false;
      selfStopped = false;
      cancelDebounceTimer();
      cancelSeedRetry?.();
      cancelSeedRetry = null;
      stopWs?.();
      stopWs = null;
      probeInFlight = false;
      publish(INITIAL_CONNECTION_VIEW);
    },
    probeNow,
    noteForeground,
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
      // Two settle windows, two rules. Cold start: the first live event
      // settles the view and cancels the 4 s timer. Foreground grace
      // (增量 2): live events still apply, but they neither settle nor
      // cancel the timer — a stale `disconnected` carried over from the
      // background would otherwise flash the banner before the reconnect is
      // attempted. Snapshot seeds (`seedFromSnapshot`, `noteForeground`) go
      // through `apply` without touching either in both cases.
      if (!foregroundGrace) {
        settled = true;
        cancelDebounceTimer();
      }
      wsEvents += 1;
      apply({ type: "ws", payload });
    });
    const read = deps.readSnapshot;
    if (!read) {
      return;
    }
    seedFromSnapshot(gen, read, wsEvents, true);
  }

  /**
   * Seeds the view from the kernel's snapshot. Unlike the old "only while
   * initial" guard, the seed applies even when the cold-start debounce already
   * moved the view to `connecting` — but only if no live event has landed at
   * any point since the seed began; `ws-status` stays authoritative. A read
   * that could not answer (threw or returned nothing) is retried once; a stop
   * cancels the retry and the generation guard makes a late answer moot.
   */
  function seedFromSnapshot(
    gen: number,
    read: () => Promise<WsStatusPayload | undefined>,
    seen: number,
    mayRetry: boolean,
  ): void {
    void read()
      .then((payload) => {
        if (gen !== generation) {
          return;
        }
        if (payload === undefined) {
          if (mayRetry) {
            scheduleSeedRetry(gen, read, seen);
          }
          return;
        }
        if (wsEvents !== seen) {
          return;
        }
        apply({ type: "ws", payload });
      })
      .catch(() => {
        if (gen === generation && mayRetry) {
          scheduleSeedRetry(gen, read, seen);
        }
      });
  }

  function scheduleSeedRetry(
    gen: number,
    read: () => Promise<WsStatusPayload | undefined>,
    seen: number,
  ): void {
    cancelSeedRetry?.();
    cancelSeedRetry = schedule(() => {
      cancelSeedRetry = null;
      if (gen !== generation || !started) {
        return;
      }
      seedFromSnapshot(gen, read, seen, false);
    }, SNAPSHOT_SEED_RETRY_MS);
  }
}
