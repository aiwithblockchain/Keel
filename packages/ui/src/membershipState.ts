import type { AppState, MembershipStatus, PlatformKind } from "@keel/contracts";

/**
 * Client-side entitlement state for the StoreKit membership surface.
 *
 * The server owns the entitlement: this module never infers it. It caches the
 * last `GET /v1/membership` answer, derives the local phase from `until`, and
 * decides whether the iOS media gate should block. Media gating applies to iOS
 * only; Android and desktop have no purchase channel and never block.
 */

/** Local phase for UI and gating; `unknown` always passes. */
export type MembershipPhase = "active" | "expired" | "unknown";

/** The subset of `VaultCoreClient` these helpers need. */
export interface MembershipCore {
  membershipStatus?(): Promise<MembershipStatus>;
}

/** A foreground refresh is skipped when the last read is this fresh. */
export const MEMBERSHIP_REFRESH_MIN_INTERVAL_MS = 60_000;

/** While unlocked and in the foreground, refresh at most this often. */
export const MEMBERSHIP_REFRESH_TICK_MS = 300_000;

/** A pre-gate refresh may hold the action this long before using the cache. */
export const MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS = 3_000;

/** Offline grace is zero: the phase is a strict `until > now` comparison. */
export const MEMBERSHIP_OFFLINE_GRACE_MS = 0;

/** Consecutive refresh failures back off through these delays, last one caps. */
export const MEMBERSHIP_REFRESH_BACKOFF_MS = [
  30_000, 60_000, 120_000, 300_000,
] as const;

export interface MembershipSnapshot {
  status: MembershipStatus;
  checkedAt: number;
}

/** Derives the phase from a cached answer; no cache means `unknown`. */
export function membershipPhase(
  snapshot: MembershipSnapshot | null,
  now: number,
): MembershipPhase {
  if (!snapshot) {
    return "unknown";
  }
  return snapshot.status.until > now + MEMBERSHIP_OFFLINE_GRACE_MS
    ? "active"
    : "expired";
}

/** Plan selected by an arrow key in the two-option radiogroup (wraps). */
export function membershipPlanForArrow(
  key: string,
  current: "quarterly" | "annual",
): "quarterly" | "annual" | null {
  switch (key) {
    case "ArrowLeft":
    case "ArrowUp":
      return current === "quarterly" ? "annual" : "quarterly";
    case "ArrowRight":
    case "ArrowDown":
      return current === "annual" ? "quarterly" : "annual";
    default:
      return null;
  }
}

/**
 * True when the first read failed and there is still no cached answer, so the
 * UI can show a retry instead of an endless CHECKING state.
 */
export function membershipRefreshFailed(store: MembershipStore): boolean {
  return store.getSnapshot() === null && store.retryDelayMs() > 0;
}

/**
 * iOS blocks media only when the cached entitlement is definitively expired.
 * An unknown phase passes and lets the server make the call.
 */
export function mediaGateDecision(
  platform: PlatformKind,
  phase: MembershipPhase,
): "allow" | "block" {
  if (platform !== "ios") {
    return "allow";
  }
  return phase === "expired" ? "block" : "allow";
}

/** Holds the last authoritative answer; shared through the core provider. */
export class MembershipStore {
  #snapshot: MembershipSnapshot | null = null;
  #failures = 0;
  #address = "";
  #epoch = 0;
  #listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): MembershipSnapshot | null => this.#snapshot;

  /** Bumped on every clear; an in-flight read compares it before writing. */
  get epoch(): number {
    return this.#epoch;
  }

  phase(now = Date.now()): MembershipPhase {
    return membershipPhase(this.#snapshot, now);
  }

  /** Stores a server answer and clears the failure streak. */
  apply(status: MembershipStatus, now = Date.now()): void {
    this.#snapshot = { status, checkedAt: now };
    this.#failures = 0;
    this.#emit();
  }

  /**
   * Drops the cached entitlement and the tracked address; the next read starts
   * from `unknown`. Called when the session address changes or on logout, so
   * account A's membership can never gate account B. Subscribers are kept.
   */
  clear(): void {
    this.#epoch += 1;
    this.#address = "";
    this.#snapshot = null;
    this.#failures = 0;
    this.#emit();
  }

  /**
   * Clears the cache only when the session moves to a different address.
   * Re-selecting the same address keeps the cache; after a logged-out clear
   * the tracker is `""`, so returning to the same address clears the
   * lock-screen backoff again.
   */
  switchAccount(address: string): void {
    if (address === this.#address) {
      return;
    }
    this.clear();
    this.#address = address;
  }

  /** Counts a failed refresh and returns how long to wait before the next. */
  noteFailure(): number {
    this.#failures = Math.min(
      this.#failures + 1,
      MEMBERSHIP_REFRESH_BACKOFF_MS.length,
    );
    return this.retryDelayMs();
  }

  /** Zero until a refresh fails; afterwards the backoff for that streak. */
  retryDelayMs(): number {
    if (this.#failures === 0) {
      return 0;
    }
    return MEMBERSHIP_REFRESH_BACKOFF_MS[this.#failures - 1];
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

export function createMembershipStore(): MembershipStore {
  return new MembershipStore();
}

/** True when a foreground pass has something to fetch (or has never read). */
export function shouldRefreshOnForeground(
  store: MembershipStore,
  now = Date.now(),
): boolean {
  const snapshot = store.getSnapshot();
  return (
    snapshot === null ||
    now - snapshot.checkedAt >= MEMBERSHIP_REFRESH_MIN_INTERVAL_MS
  );
}

/**
 * Reads the entitlement once. A failed read keeps the previous snapshot (the
 * cache stays authoritative) and only records the backoff streak; it never
 * turns an active cache into `unknown`. A read that crosses a clear (account
 * switch, logout, hard lock) is discarded entirely — no apply, no backoff.
 */
export async function refreshMembership(
  store: MembershipStore,
  core: MembershipCore,
  now = Date.now(),
): Promise<MembershipPhase> {
  if (typeof core.membershipStatus !== "function") {
    // A missing adapter cannot answer the read; record the failure so the UI
    // offers a retry instead of an endless CHECKING state.
    store.noteFailure();
    return store.phase(now);
  }
  const epoch = store.epoch;
  try {
    const status = await core.membershipStatus.call(core);
    if (store.epoch !== epoch) {
      return store.phase(now);
    }
    store.apply(status, now);
  } catch {
    if (store.epoch === epoch) {
      store.noteFailure();
    }
  }
  return store.phase(now);
}

/**
 * Keeps the entitlement store in step with the session view. A logged-out
 * view (including hard lock with a stale address) clears the cache, epoch and
 * failure backoff; a signed-in view switches to its address.
 */
export function syncMembershipSession(
  store: MembershipStore,
  view: { loggedIn: boolean; address: string },
): void {
  if (!view.loggedIn) {
    store.clear();
  } else {
    store.switchAccount(view.address);
  }
}

/**
 * A session view may poke the refresh loop only after a real login/unlock;
 * logout and hard-lock views (including empty addresses) just clear the store.
 */
export function shouldPokeMembershipSession(view: {
  loggedIn: boolean;
  address: string;
}): boolean {
  return view.loggedIn && view.address !== "";
}

/**
 * Keeps the cached entitlement fresh while the app is in the foreground: one
 * read on activation, then one per `MEMBERSHIP_REFRESH_TICK_MS` until the app
 * goes to the background. Every pass goes through
 * `shouldRefreshOnForeground` (minimum interval) and the failure backoff, so a
 * renewal bought in the App Store sheet lands without a restart and an offline
 * device is not retried eagerly. The cache alone cannot un-block a send: this
 * loop is what turns an expired, enforced cache back into `active`.
 */
export function startMembershipRefreshLoop(input: {
  store: MembershipStore;
  core: MembershipCore;
  subscribeAppState: (listener: (state: AppState) => void) => () => void;
  getAppState?: () => AppState;
  now?: () => number;
}): { poke(): void; stop(): void } {
  const { store, core, subscribeAppState } = input;
  const now = input.now ?? Date.now;
  let active = input.getAppState ? input.getAppState() === "active" : true;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let stopped = false;

  const pass = (): void => {
    if (stopped || !active) {
      return;
    }
    const at = now();
    if (!shouldRefreshOnForeground(store, at)) {
      return;
    }
    if (at - lastAttemptAt < store.retryDelayMs()) {
      return;
    }
    lastAttemptAt = at;
    void refreshMembership(store, core, at);
  };

  const startTimer = (): void => {
    if (timer === undefined) {
      timer = setInterval(pass, MEMBERSHIP_REFRESH_TICK_MS);
    }
  };

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const stopApp = subscribeAppState((state) => {
    active = state === "active";
    if (active) {
      startTimer();
      pass();
    } else {
      stopTimer();
    }
  });
  // The host is normally already active when this mounts and will not replay
  // an "active" event, so read once here; a background mount stays idle until
  // the host enters the foreground.
  if (active) {
    startTimer();
    pass();
  }

  return {
    poke: pass,
    stop(): void {
      stopped = true;
      stopTimer();
      stopApp();
    },
  };
}

/** True when the cached answer says the server enforces the media gate. */
export function membershipEnforced(store: MembershipStore): boolean {
  return store.getSnapshot()?.status.enforced === true;
}

/**
 * Decides one media send before it reaches the queue.
 *
 * Non-iOS never gates. On iOS the local gate exists only while the server
 * says it is enforcing (`enforced` in the last entitlement read; absent means
 * false, exactly like a closed kill switch): an expired cache blocks without
 * a network round-trip, a fresh one decides directly, and only a stale or
 * missing one goes through the ≤3 s pre-gate refresh. Unknown always passes
 * and leaves the 403 to the server.
 */
export async function gateMediaSend(input: {
  store: MembershipStore;
  core: MembershipCore;
  platform: PlatformKind;
}): Promise<"allow" | "block"> {
  const { store, core, platform } = input;
  if (platform !== "ios") {
    return "allow";
  }
  if (membershipEnforced(store) && store.phase() === "expired") {
    return "block";
  }
  // The gate runs on every entry tap (mic, picker) and again before each
  // enqueue; a cache fresher than the minimum interval answers it without a
  // network round-trip, so only stale or missing reads pay the ≤3 s wait.
  const phase = shouldRefreshOnForeground(store)
    ? await preGateRefresh(store, core)
    : store.phase();
  if (!membershipEnforced(store)) {
    return "allow";
  }
  return mediaGateDecision("ios", phase);
}

/**
 * Refresh before gating a user action, but never hold the action longer than
 * the pre-gate timeout. A timed-out read falls back to the cached phase; the
 * in-flight read still lands in the cache when it finishes.
 */
export async function preGateRefresh(
  store: MembershipStore,
  core: MembershipCore,
  timeoutMs = MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS,
): Promise<MembershipPhase> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      refreshMembership(store, core),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return store.phase();
}
