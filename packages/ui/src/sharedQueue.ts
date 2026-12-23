import type { MediaAdapter } from "./media.ts";
import {
  SendQueue,
  type OutboxItem,
  type SendQueueClearSnapshot,
  type SendQueueOptions,
} from "./sendQueue.ts";
import { isSessionInvalidated } from "./sessionState.ts";

export type OutboxPauseReason = "network" | "soft-lock";

type Listener<T> = (value: T) => void;

const itemListeners = new Map<string, Set<Listener<readonly OutboxItem[]>>>();
const acceptedListeners = new Map<string, Set<Listener<void>>>();
const membershipListeners = new Map<string, Set<Listener<OutboxItem>>>();
const idleListeners = new Set<Listener<void>>();

let shared: SendQueue | null = null;

/** Pages with a pick/preview/recording open; any busy source blocks cleanup. */
const draftSources = new Set<() => boolean>();

/** Mounted page draft clearers keyed by normalized peer address. */
const peerDraftClearers = new Map<string, Set<AddressDraftClearerEntry>>();

/** Queue idle-cleanup holds for local deletes that have not settled yet. */
const deleteCleanupIdleHolds = new WeakMap<AddressDeleteCleanup, () => void>();

/** One-shot completion latch shared by finish and discard. */
const completedDeleteCleanups = new WeakSet<AddressDeleteCleanup>();

export interface AddressDraftClearState {
  revision: number;
  nonEmpty: boolean;
}

interface AddressDraftClearerEntry {
  clearer: () => void;
  serialize?: () => AddressDraftClearState;
}

interface AddressDeleteCleanupDraft {
  entry: AddressDraftClearerEntry;
  begin: AddressDraftClearState | null;
}

export interface AddressDeleteCleanup {
  address: string;
  key: string;
  outbox: SendQueueClearSnapshot | null;
  drafts: AddressDeleteCleanupDraft[];
  /** Queue reset generation captured at begin; null when no queue existed. */
  generation: number | null;
}

/** A soft lock's account read; awaited before any unlock comparison. */
let lockCapture: Promise<string | null> | null = null;

function fanOut<T>(
  listeners: Map<string, Set<Listener<T>>>,
  address: string,
  value: T,
): void {
  const set = listeners.get(address);
  if (!set) {
    return;
  }
  for (const listener of [...set]) {
    try {
      listener(value);
    } catch {
      // One broken subscriber must not starve the others or queue internals.
    }
  }
}

function subscribe<T>(
  listeners: Map<string, Set<Listener<T>>>,
  address: string,
  listener: Listener<T>,
): () => void {
  let set = listeners.get(address);
  if (!set) {
    set = new Set();
    listeners.set(address, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) {
      listeners.delete(address);
    }
  };
}

/**
 * One queue per process, shared by every mounted chat. The first caller's
 * dependencies win: media/core and the send/retry/load bindings are app-wide.
 * UI callbacks never bind a screen: they fan out by address to subscribers, so
 * an unmounted chat's closure cannot swallow another chat's accepted/membership
 * events.
 */
export interface OutboxQueueDeps extends SendQueueOptions {
  /** Bare adapter; the session-side gate wrapper must not reach the queue. */
  media: MediaAdapter;
}

export function getOutboxQueue(deps: OutboxQueueDeps): SendQueue {
  if (shared) {
    return shared;
  }
  const { media, ...options } = deps;
  shared = new SendQueue(
    media,
    {
      onItemsChanged: (to, items) => fanOut(itemListeners, to, items),
      onAccepted: (to) => fanOut(acceptedListeners, to, undefined),
      onMembershipRequired: (item) => {
        fanOut(membershipListeners, item.to, item);
      },
      onAllIdle: () => {
        for (const listener of [...idleListeners]) {
          try {
            listener(undefined);
          } catch {
            // Isolate idle subscribers from each other and from the queue.
          }
        }
      },
    },
    {
      ...options,
      // Every mounted page's draft state counts; the registry is the single
      // source, so an unmounted page's frozen refs can never pin the queue.
      draftActive: isDraftActiveAnywhere,
      // A terminal invalidation preserves unfinished drafts; the shell does
      // received-only cleanup on its dedicated path.
      suppressTempCleanup: () => isSessionInvalidated(),
    },
  );
  return shared;
}

export function registerOutboxDraftSource(source: () => boolean): () => void {
  draftSources.add(source);
  return () => {
    draftSources.delete(source);
  };
}

/** Any mounted page holding a pick/preview/recording blocks temp cleanup. */
export function isDraftActiveAnywhere(): boolean {
  for (const source of draftSources) {
    if (source()) {
      return true;
    }
  }
  return false;
}

export function subscribeOutboxItems(
  address: string,
  listener: Listener<readonly OutboxItem[]>,
): () => void {
  return subscribe(itemListeners, address, listener);
}

export function subscribeOutboxAccepted(
  address: string,
  listener: () => void,
): () => void {
  return subscribe(acceptedListeners, address, listener);
}

export function subscribeOutboxMembership(
  address: string,
  listener: Listener<OutboxItem>,
): () => void {
  return subscribe(membershipListeners, address, listener);
}

export function subscribeOutboxAllIdle(listener: () => void): () => void {
  idleListeners.add(listener);
  return () => {
    idleListeners.delete(listener);
  };
}

export function abortOutbox(reason: "lock" | "logout" | "startup"): void {
  lockCapture = null;
  void shared?.abortAll(reason);
}

/**
 * A soft lock started: hold the queue and start reading the account. The
 * capture stays pending until it resolves; an unlock that arrives first waits
 * for it instead of treating the queue as a different vault.
 */
export function beginOutboxSoftLock(
  capture: () => Promise<string | null>,
): void {
  lockCapture = Promise.resolve()
    .then(capture)
    .catch(() => null);
  shared?.beginSoftLock();
}

/** Unlock success: same account resumes, anything else drops the queue. */
export function finishOutboxUnlock(current: string | null): void {
  const pending = lockCapture;
  lockCapture = null;
  if (!shared) {
    return;
  }
  if (!pending) {
    shared.unlock(current);
    return;
  }
  void pending.then((captured) => {
    if (captured !== null && captured === current) {
      shared?.noteLockIdentity(captured);
      shared?.unlock(captured);
    } else {
      // No capture (failed read) or a different vault: never carry bubbles.
      shared?.dropAll();
    }
  });
}

/** Wipe / account restart: never resume into a different vault. */
export function discardOutbox(): void {
  lockCapture = null;
  shared?.dropAll();
}

/**
 * Local chat deletion: clear one peer's in-memory outbox and any mounted chat
 * page draft for that peer. Kernel cleanup runs through its own command; this
 * only clears UI state that the kernel cannot see.
 */
export function clearOutboxForAddress(address: string): void {
  shared?.clearFor(address);
  const key = address.toLowerCase();
  const clearers = peerDraftClearers.get(key);
  if (!clearers) {
    return;
  }
  for (const entry of [...clearers]) {
    try {
      entry.clearer();
    } catch {
      // A page that already unmounted must not block the other clearers.
    }
  }
}

/**
 * Begins a local-delete cleanup: immediately stops this peer's outbox so
 * waiting/failed work cannot race the kernel delete, and snapshots both the
 * outbox and each mounted clearer's draft state for failure rollback or a
 * guarded success clear.
 */
export function beginDeleteCleanupForAddress(
  address: string,
): AddressDeleteCleanup {
  const key = address.toLowerCase();
  // Hold the queue's idle cleanup before takeFor can empty it, so the swept
  // media sources stay on disk until the local delete succeeds or restores.
  const generation = shared ? shared.cleanupGeneration() : null;
  const releaseIdle = shared?.holdIdleCleanup() ?? null;
  try {
    const outbox = shared ? shared.takeFor(address) : null;
    const drafts: AddressDeleteCleanupDraft[] = [];
    const clearers = peerDraftClearers.get(key);
    if (clearers) {
      for (const entry of [...clearers]) {
        let begin: AddressDraftClearState | null = null;
        if (entry.serialize) {
          try {
            begin = entry.serialize();
          } catch {
            begin = { revision: Number.NaN, nonEmpty: false };
          }
        }
        drafts.push({ entry, begin });
      }
    }
    const cleanup: AddressDeleteCleanup = {
      address,
      key,
      outbox,
      drafts,
      generation,
    };
    if (releaseIdle) {
      deleteCleanupIdleHolds.set(cleanup, releaseIdle);
    }
    return cleanup;
  } catch (failure) {
    releaseIdle?.();
    throw failure;
  }
}

/**
 * Finishes a local-delete cleanup. Success clears only still-registered
 * clearers whose begin-time draft was non-empty and unchanged; failure
 * restores the outbox snapshot and leaves drafts untouched. The idle gate
 * releases only after the restore or draft clear completes; repeated finish
 * calls are no-ops. If the queue was reset since begin, only the hold is
 * released (no restore, clear or draft changes).
 */
export function finishDeleteCleanupForAddress(
  cleanup: AddressDeleteCleanup,
  succeeded: boolean,
): void {
  if (completedDeleteCleanups.has(cleanup)) {
    return;
  }
  completedDeleteCleanups.add(cleanup);
  const releaseIdle = deleteCleanupIdleHolds.get(cleanup);
  deleteCleanupIdleHolds.delete(cleanup);
  const queueChanged =
    cleanup.generation === null
      ? shared !== null
      : shared !== null &&
        shared.cleanupGeneration() !== cleanup.generation;
  if (queueChanged) {
    // The queue was reset (logout/lock/wipe/new vault): behave like discard so
    // old work never restores into or clears a different session.
    releaseIdle?.();
    return;
  }
  if (!succeeded) {
    try {
      if (cleanup.outbox) {
        shared?.restoreSnapshot(cleanup.outbox);
      }
    } finally {
      releaseIdle?.();
    }
    return;
  }
  try {
    shared?.clearFor(cleanup.address);
    const clearers = peerDraftClearers.get(cleanup.key);
    if (clearers) {
      for (const snapshot of cleanup.drafts) {
        const { entry, begin } = snapshot;
        if (!clearers.has(entry)) {
          continue;
        }
        if (begin !== null && entry.serialize) {
          if (!Number.isFinite(begin.revision) || !begin.nonEmpty) {
            continue;
          }
          let current: AddressDraftClearState;
          try {
            current = entry.serialize();
          } catch {
            continue;
          }
          if (current.revision !== begin.revision || !current.nonEmpty) {
            continue;
          }
        }
        try {
          entry.clearer();
        } catch {
          // A page that already unmounted must not block the other clearers.
        }
      }
    }
  } finally {
    releaseIdle?.();
  }
}

/**
 * Releases a pending local-delete hold after an epoch change (logout/session
 * invalidation) without restoring the old snapshot or clearing drafts. The
 * queue was already reset by the epoch change, so restoring would leak old
 * work into the next session.
 */
export function discardDeleteCleanupForAddress(
  cleanup: AddressDeleteCleanup,
): void {
  if (completedDeleteCleanups.has(cleanup)) {
    return;
  }
  completedDeleteCleanups.add(cleanup);
  const releaseIdle = deleteCleanupIdleHolds.get(cleanup);
  deleteCleanupIdleHolds.delete(cleanup);
  releaseIdle?.();
}

/** Chat pages register their in-memory draft reset while mounted. */
export function registerAddressDraftClearer(
  address: string,
  clearer: () => void,
  serialize?: () => AddressDraftClearState,
): () => void {
  const key = address.toLowerCase();
  let set = peerDraftClearers.get(key);
  if (!set) {
    set = new Set<AddressDraftClearerEntry>();
    peerDraftClearers.set(key, set);
  }
  const entry: AddressDraftClearerEntry = { clearer, serialize };
  set.add(entry);
  return () => {
    set.delete(entry);
    if (set.size === 0) {
      peerDraftClearers.delete(key);
    }
  };
}

export function pauseOutbox(reason: OutboxPauseReason): void {
  shared?.pause(reason);
}

export function resumeOutbox(reason: OutboxPauseReason = "network"): void {
  shared?.resume(reason);
}

/** Read-only pause state (network / soft-lock), for banner and page gating. */
export function outboxPausedReasons(): readonly OutboxPauseReason[] {
  return shared?.pausedReasonsSnapshot() ?? [];
}

/** Subscribe to pause/resume transitions; fires with the full reason list. */
export function subscribeOutboxPaused(
  listener: (reasons: readonly OutboxPauseReason[]) => void,
): () => void {
  return shared?.subscribePaused(listener) ?? (() => {});
}

/**
 * Session-side temp-file gate: MediaSession may only wipe the draft root when
 * the queue holds nothing and no preview/recording is open. Every other
 * adapter member is passed through untouched. The queue itself keeps the bare
 * adapter, or its own idle cleanup would be gated forever.
 */
export function withDraftGate(
  adapter: MediaAdapter,
  busy: () => boolean,
): MediaAdapter {
  return {
    pickImage: (source) => adapter.pickImage(source),
    imageToJpeg: (path) => adapter.imageToJpeg(path),
    recordStart: () => adapter.recordStart(),
    recordStop: () => adapter.recordStop(),
    recordCancel: () => adapter.recordCancel(),
    cleanupTemp: () =>
      busy() || isSessionInvalidated()
        ? Promise.resolve(0)
        : adapter.cleanupTemp(),
    displayUrl: (path) => adapter.displayUrl(path),
    sendMedia: (options) => adapter.sendMedia(options),
    download: (mediaId, onProgress) => adapter.download(mediaId, onProgress),
    ack: (mediaId) => adapter.ack(mediaId),
    cancelTask: (taskId) => adapter.cancelTask(taskId),
    onUploadProgress: (handler) => adapter.onUploadProgress(handler),
    onDownloadProgress: (handler) => adapter.onDownloadProgress(handler),
  };
}

/**
 * Defensive adapter for runtimes that mount no MediaProvider: attachment and
 * microphone entries are structurally hidden there, so any call beyond the
 * constructor's progress subscription (and the idle cleanup the queue may
 * still perform) is a bug. Those calls throw and are counted for tests.
 */
export function createOutboxStubAdapter(): {
  adapter: MediaAdapter;
  calls: () => number;
} {
  let calls = 0;
  const bug = (name: string) => () => {
    calls += 1;
    throw new Error(`outbox stub: ${name}`);
  };
  const adapter: MediaAdapter = {
    pickImage: bug("pickImage"),
    imageToJpeg: bug("imageToJpeg"),
    recordStart: bug("recordStart"),
    recordStop: bug("recordStop"),
    recordCancel: bug("recordCancel"),
    cleanupTemp: () => Promise.resolve(0),
    displayUrl: (path) => path,
    sendMedia: bug("sendMedia"),
    download: bug("download"),
    ack: bug("ack"),
    cancelTask: bug("cancelTask"),
    onUploadProgress: () => Promise.resolve(() => {}),
    onDownloadProgress: bug("onDownloadProgress"),
  };
  return { adapter, calls: () => calls };
}
