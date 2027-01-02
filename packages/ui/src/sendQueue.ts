import type {
  ErrorCode,
  MediaUploadProgressPayload,
  Message,
  MessageRetryResponse,
  MessageSendResponse,
} from "@keel/contracts";

import { newClientId } from "./chats.ts";
import {
  mediaErrorCode,
  type ConvertedImage,
  type MediaAdapter,
  type MediaFileSource,
  type MediaUploadedInfo,
} from "./media.ts";

/**
 * Outbound send queue: every text, image and voice message is rendered as an
 * optimistic bubble first and delivered in the background, so the composer is
 * never blocked by an upload. Ordering, slots and retry rules follow the Q1
 * design (docs: send-queue design v6):
 * - display order = enqueue `createdAt`;
 * - images send serially per conversation (next one only after the previous
 *   `sendMedia` promise settles); text and voice overtake in-flight images;
 * - media slots (images + voice together) default to 2 per process and drop to
 *   1 for the rest of the session after any INTERNAL;
 * - failures keep the bubble with Retry; never claim success, never drop.
 */

export type SendKind = "text" | "image" | "voice";

/** Reasons that hold new work; exported for UI subscriptions. */
export type SendPauseReason = "network" | "soft-lock";

export type SendState =
  | "waiting"
  | "sending"
  | "encrypting"
  | "uploading"
  | "sent"
  | "failed"
  | "expired"
  | "canceled";

/**
 * UI-only pseudo-code for non-blocked business failed/expired retries; the
 * frozen contract ErrorCode has no SEND_FAILED entry. BLOCKED remains the real
 * contract code and must stay distinguishable.
 */
export type RetryErrorCode = ErrorCode | "SEND_FAILED";

export interface RetryResult {
  ok: boolean;
  errorCode: RetryErrorCode | null;
  waiting: boolean;
}

const retryOk = (): RetryResult => ({
  ok: true,
  errorCode: null,
  waiting: false,
});

const retryWaiting = (): RetryResult => ({
  ok: true,
  errorCode: null,
  waiting: true,
});

const retryFailed = (errorCode: RetryErrorCode): RetryResult => ({
  ok: false,
  errorCode,
  waiting: false,
});

function uploadedIdsFromFailure(
  failure: unknown,
): Partial<MediaUploadedInfo> {
  const value = failure as
    | { uploadId?: unknown; mediaId?: unknown }
    | null;
  return {
    ...(typeof value?.uploadId === "string" && value.uploadId.length > 0
      ? { uploadId: value.uploadId }
      : {}),
    ...(typeof value?.mediaId === "string" && value.mediaId.length > 0
      ? { mediaId: value.mediaId }
      : {}),
  };
}

export interface OutboxItem {
  /** Local queue id (UI key). */
  id: string;
  /** Conversation address (bucket key). */
  to: string;
  kind: SendKind;
  /** Text body for `kind === "text"`. */
  text?: string;
  /** Target message id this send replies to, when present. */
  replyTo?: string;
  /** message_send idempotency key; minted at enqueue and reused on retry. */
  clientId: string;
  attachmentId: string | null;
  uploadId: string | null;
  /** Kernel message id: filled once the kernel accepts the send (Ok + id). */
  messageId: string | null;
  /** Persisted row id, backfilled when a refresh matches a stored row. */
  rowId: string | null;
  /** Main object mediaId cached from the Completed upload event. */
  mediaId: string | null;
  source: MediaFileSource | null;
  previewPath: string | null;
  /** Send the full-resolution "Original" copy instead of the 1600px JPEG. */
  original?: boolean;
  /** Enqueue time; the bubble's sentAt sort key. Retry moves it to the tail. */
  createdAt: number;
  sentAt: number | null;
  state: SendState;
  stage: "encrypting" | "uploading" | null;
  /** 0..1; the uploading leg has no byte callbacks, so it stays null. */
  progress: number | null;
  errorCode: string | null;
  taskId: string | null;
  attempts: number;
  /** Internal tie-breaker when two items share a timestamp. */
  seq: number;
}

export interface SendQueueClearSnapshot {
  items: OutboxItem[];
  converted: Array<{ itemId: string; image: ConvertedImage }>;
}

export interface SendQueueOptions {
  /**
   * Media slots (images + voice together), default 2, capped at 2. Any
   * INTERNAL drops the process to 1 for good.
   */
  concurrency?: number;
  now?: () => number;
  /** UUID source; defaults to `newClientId`. */
  newId?: () => string | null;
  /**
   * Paused-at-network probe (N2): `true` once the relay answers, `false` when
   * it clearly does not, `null` when the probe could not decide.
   */
  probeNetwork?: () => Promise<boolean | null>;
  /** N1 cleanup gate: a pick/preview draft still holds files in the temp root. */
  draftActive?: () => boolean;
  /**
   * Terminal invalidation preserves drafts: when true, the idle sweep skips
   * cleanupTemp without latching idleCleaned, so ordinary cycles resume after.
   */
  suppressTempCleanup?: () => boolean;
  /** Text sender; ChatScreen injects `core.messageSend`. */
  sendText?: (input: {
    to: string;
    clientId: string;
    text: string;
    replyTo?: string;
  }) => Promise<MessageSendResponse>;
  /** Retry hop 1 for a row that already exists: `core.messageRetry({ id })`. */
  retryStored?: (rowId: string) => Promise<MessageRetryResponse>;
  /** Refresh message_list for row matching on retry hop 2. */
  loadMessages?: (to: string) => Promise<readonly Message[] | null>;
}

export interface SendQueueCallbacks {
  onItemsChanged?: (to: string, items: readonly OutboxItem[]) => void;
  /** Membership refusal: this one item is dropped, the rest continue. */
  onMembershipRequired?: (item: OutboxItem) => void;
  /** An item was accepted (Ok + id); the screen should refresh the list. */
  onAccepted?: (to: string) => void;
  /** The queue went fully idle and is about to run one cleanupTemp pass. */
  onAllIdle?: () => void;
}

/** Text row matching: |row.sentAt - item.createdAt| within this window. */
export const TEXT_MATCH_WINDOW_MS = 2_000;

/** Plaintext media limit, matching the kernel (`media.rs` MAX_PLAINTEXT_BYTES). */
export const MAX_MEDIA_PLAINTEXT_BYTES = 10 * 1024 * 1024;

const byQueueOrder = (a: OutboxItem, b: OutboxItem): number =>
  a.createdAt - b.createdAt || a.seq - b.seq;

/**
 * Fail-closed text submit for the composer. Returns false without leaving a
 * bubble when the queue cannot mint ids; the caller must keep the draft.
 */
export function submitTextToQueue(
  queue: SendQueue,
  to: string,
  text: string,
  options: { replyTo?: string } = {},
): boolean {
  let item: OutboxItem;
  try {
    item = queue.enqueueText({
      to,
      text,
      ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
    });
  } catch {
    return false;
  }
  if (item.state === "failed") {
    queue.discard(item.id);
    return false;
  }
  return true;
}

export class SendQueue {
  private readonly adapter: MediaAdapter;
  private readonly callbacks: SendQueueCallbacks;
  private readonly now: () => number;
  private readonly newId: () => string | null;
  private readonly probeNetwork: (() => Promise<boolean | null>) | null;
  private readonly draftActive: () => boolean;
  private readonly suppressTempCleanup: () => boolean;
  private readonly sendText:
    | SendQueueOptions["sendText"]
    | undefined;
  private readonly retryStored: SendQueueOptions["retryStored"];
  private readonly loadMessages: SendQueueOptions["loadMessages"];

  private readonly items = new Map<string, OutboxItem>();
  private readonly converted = new Map<string, ConvertedImage>();
  private readonly uploadIndex = new Map<string, string>();
  private readonly activeMedia = new Set<string>();
  /** Conversation → the one image currently allowed to send there. */
  private readonly imageActive = new Map<string, string>();
  private readonly idleActions: (() => void)[] = [];

  private mediaSlotsMax: number;
  /**
   * Reasons that stop new work from being handed out. They stack: a soft lock
   * during a network outage clears one at a time, and pumping resumes only
   * once none remain. In-flight sends are never cancelled by these.
   */
  private readonly pausedReasons = new Set<"network" | "soft-lock">();
  /** Read-only subscribers to {@link pausedReasonsSnapshot}. */
  private readonly pauseListeners = new Set<
    (reasons: readonly SendPauseReason[]) => void
  >();
  /**
   * Account captured when a soft lock paused the queue. `undefined` means no
   * capture (yet); unlocking only resumes when the same account comes back.
   */
  private lockIdentity: string | null | undefined = undefined;
  private seqCounter = 0;
  private pumping = false;
  private wasBusy = false;
  private idleScheduled = false;
  private idleCleaned = false;
  private readonly idleHolds = new Set<symbol>();
  private resetEpoch = 0;

  constructor(
    adapter: MediaAdapter,
    callbacks: SendQueueCallbacks = {},
    options: SendQueueOptions = {},
  ) {
    this.adapter = adapter;
    this.callbacks = callbacks;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? newClientId;
    this.probeNetwork = options.probeNetwork ?? null;
    this.draftActive = options.draftActive ?? (() => false);
    this.suppressTempCleanup = options.suppressTempCleanup ?? (() => false);
    this.sendText = options.sendText;
    this.retryStored = options.retryStored;
    this.loadMessages = options.loadMessages;
    const requested = options.concurrency ?? 2;
    this.mediaSlotsMax = Math.max(1, Math.min(2, Math.floor(requested)));
    void this.adapter
      .onUploadProgress((payload) => this.onUploadProgress(payload))
      .catch(() => {});
  }

  enqueueText(input: { to: string; text: string; replyTo?: string }): OutboxItem {
    const clientId = this.newId();
    const item = this.makeItem({
      to: input.to,
      kind: "text",
      text: input.text,
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
      clientId: clientId ?? "",
      attachmentId: null,
      uploadId: null,
      mediaId: null,
      source: null,
      previewPath: null,
    });
    if (!clientId) {
      this.fail(item, "INTERNAL");
    }
    this.add(item);
    return item;
  }

  enqueueImage(input: {
    to: string;
    path: string;
    previewPath?: string;
    mime: string;
    width: number;
    height: number;
    sizeBytes: number;
    /** Display filename from the library picker; omitted for camera/empty. */
    filename?: string;
    /** Picker "Original" toggle: keep full resolution/higher quality. */
    original?: boolean;
    /** Caption for the image message; the first of a multi-pick carries it. */
    text?: string;
    replyTo?: string;
  }): OutboxItem {
    const clientId = this.newId();
    const attachmentId = this.newId();
    const uploadId = this.newId();
    const item = this.makeItem({
      to: input.to,
      kind: "image",
      clientId: clientId ?? "",
      attachmentId,
      uploadId,
      mediaId: null,
      source: {
        path: input.path,
        sizeBytes: input.sizeBytes,
        mime: input.mime,
        kind: "image",
        width: input.width,
        height: input.height,
        ...(input.filename ? { filename: input.filename } : {}),
      },
      previewPath: input.previewPath ?? null,
      text: input.text,
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
      ...(input.original ? { original: true } : {}),
    });
    if (!clientId || !attachmentId || !uploadId) {
      this.fail(item, "INTERNAL");
    }
    this.add(item);
    return item;
  }

  enqueueVoice(input: {
    to: string;
    path: string;
    mime: string;
    durationMs: number;
    sizeBytes: number;
    replyTo?: string;
  }): OutboxItem {
    const clientId = this.newId();
    const attachmentId = this.newId();
    const uploadId = this.newId();
    const item = this.makeItem({
      to: input.to,
      kind: "voice",
      clientId: clientId ?? "",
      attachmentId,
      uploadId,
      mediaId: null,
      source: {
        path: input.path,
        sizeBytes: input.sizeBytes,
        mime: input.mime,
        kind: "voice",
        durationMs: input.durationMs,
      },
      previewPath: null,
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
    });
    if (!clientId || !attachmentId || !uploadId) {
      this.fail(item, "INTERNAL");
    }
    this.add(item);
    return item;
  }

  itemsFor(to: string): readonly OutboxItem[] {
    return [...this.items.values()]
      .filter((item) => item.to === to)
      .sort(byQueueOrder);
  }

  allItems(): readonly OutboxItem[] {
    return [...this.items.values()].sort(byQueueOrder);
  }

  /**
   * Retry a failed item. A known `rowId` replays the stored row; otherwise the
   * item returns to the conversation tail and resends with the same ids. A
   * resend that comes back failed/expired means the row exists: refresh, match
   * it, then replay it (second hop). The structured result lets the UI map
   * BLOCKED, waiting (soft lock), membership removal, and generic failures
   * without losing the original error code.
   */
  async retry(itemId: string): Promise<RetryResult> {
    const item = this.items.get(itemId);
    if (!item) {
      return retryOk();
    }
    if (item.state !== "failed" && item.state !== "expired") {
      return retryOk();
    }
    // A Retry while the network is paused proves the link first: a failed
    // probe leaves the bubble exactly as it was (Retry stays), so a tap never
    // turns into a silent requeue that immediately fails again.
    if (this.pausedReasons.has("network") && this.probeNetwork) {
      const online = await this.probeNetwork().catch(() => false);
      if (!this.items.has(item.id)) {
        return retryOk();
      }
      if (!online) {
        return retryFailed("NETWORK");
      }
      this.resume("network");
    }
    if (!this.items.has(item.id)) {
      return retryOk();
    }
    if (item.rowId) {
      return this.retryPersisted(item, item.rowId);
    }
    // A refresh may already show the stored row (matched by the original
    // createdAt window before anything resets it); replay it instead of
    // resending.
    const row = await this.matchRow(item);
    if (!this.items.has(item.id)) {
      return retryOk();
    }
    if (row) {
      item.rowId = row.id;
      return this.retryPersisted(item, row.id);
    }
    if (!item.clientId) {
      this.fail(item, "INTERNAL");
      return retryFailed("INTERNAL");
    }
    item.rowId = null;
    item.messageId = null;
    item.state = "waiting";
    item.stage = null;
    item.progress = null;
    item.errorCode = null;
    item.sentAt = null;
    item.createdAt = this.now();
    item.seq = ++this.seqCounter;
    this.notify(item.to);
    this.pump();
    return retryOk();
  }

  /** Stops handing out new work for one reason; in-flight sends finish. */
  pause(reason: "network" | "soft-lock"): void {
    this.pausedReasons.add(reason);
    this.notifyPaused();
  }

  /** Reasons currently holding new work, in insertion order. */
  pausedReasonsSnapshot(): readonly SendPauseReason[] {
    return [...this.pausedReasons];
  }

  /** Read-only subscription to pause/resume transitions. */
  subscribePaused(
    listener: (reasons: readonly SendPauseReason[]) => void,
  ): () => void {
    this.pauseListeners.add(listener);
    return () => {
      this.pauseListeners.delete(listener);
    };
  }

  private notifyPaused(): void {
    if (this.pauseListeners.size === 0) {
      return;
    }
    const reasons = this.pausedReasonsSnapshot();
    for (const listener of [...this.pauseListeners]) {
      try {
        listener(reasons);
      } catch {
        // Isolate pause subscribers from each other and from queue state.
      }
    }
  }

  /**
   * A soft lock just started: drop any stale capture and hold the queue. The
   * reason name covers "locked / hard-lock race, waiting for the unlock",
   * which resumes uniformly once the same account unlocks.
   */
  beginSoftLock(): void {
    this.lockIdentity = undefined;
    this.pausedReasons.add("soft-lock");
    this.notifyPaused();
  }

  /**
   * Records the account that was paused by a soft lock (or null when the
   * read failed). The unlock path compares it before resuming.
   */
  noteLockIdentity(address: string | null): void {
    this.lockIdentity = address;
  }

  /**
   * Unlock success. Resumes only when the same account is back; any other
   * outcome (different account, wipe, failed capture) drops the queue so no
   * bubble or send survives into a different vault.
   */
  unlock(address: string | null): boolean {
    if (!this.pausedReasons.has("soft-lock")) {
      return true;
    }
    const same =
      this.lockIdentity !== undefined &&
      this.lockIdentity !== null &&
      this.lockIdentity === address;
    this.lockIdentity = undefined;
    if (same) {
      this.resume("soft-lock");
      return true;
    }
    this.dropAll();
    return false;
  }

  /**
   * Clears one pause reason. Pumping resumes only when every reason is gone,
   * so unlocking during an outage keeps the network pause in place.
   */
  resume(reason: "network" | "soft-lock" = "network"): void {
    const changed = this.pausedReasons.delete(reason);
    if (reason === "soft-lock") {
      this.lockIdentity = undefined;
    }
    if (changed) {
      this.notifyPaused();
    }
    this.pump();
  }

  /**
   * Local chat deletion: drops every queued/failed item for one peer without
   * touching other conversations. In-flight late responses are ignored by
   * their item-membership guards.
   */
  clearFor(to: string): void {
    this.snapshotAndClearFor(to);
  }

  /**
   * Begins one local-delete cleanup: removes this peer's queued items and
   * returns a snapshot that can restore them if the kernel delete fails.
   */
  takeFor(to: string): SendQueueClearSnapshot | null {
    return this.snapshotAndClearFor(to);
  }

  /**
   * Monotonic reset generation. Local-delete snapshots record this when begun
   * and must not restore/clear after abortAll/dropAll changed it.
   */
  cleanupGeneration(): number {
    return this.resetEpoch;
  }

  /**
   * Holds temp cleanup and idle callbacks while a local-delete snapshot is
   * pending. The queue may empty meanwhile, but cleanupTemp, onAllIdle and
   * whenAllIdle wait for the returned idempotent release; failure restores
   * the snapshot before releasing, success clears drafts before releasing.
   */
  holdIdleCleanup(): () => void {
    const token = Symbol("idle-hold");
    this.idleHolds.add(token);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (!this.idleHolds.delete(token)) {
        return;
      }
      if (this.idleHolds.size === 0) {
        // The held deletion cycle owns a fresh idle evaluation: cleanupTemp
        // may run once if the queue is empty when the gate lifts.
        this.idleCleaned = false;
        this.maybeIdle();
      }
    };
  }

  /** Restores a failed local-delete snapshot with fresh local ids. */
  restoreSnapshot(snapshot: SendQueueClearSnapshot): void {
    if (snapshot.items.length === 0) {
      return;
    }
    const idMap = new Map<string, string>();
    const restored: OutboxItem[] = [];
    for (const item of snapshot.items) {
      const nextId = `q-${++this.seqCounter}`;
      idMap.set(item.id, nextId);
      const next: OutboxItem = {
        ...item,
        id: nextId,
        source: item.source ? { ...item.source } : null,
        taskId: null,
      };
      this.items.set(nextId, next);
      restored.push(next);
    }
    for (const entry of snapshot.converted) {
      const nextId = idMap.get(entry.itemId);
      if (nextId) {
        this.converted.set(nextId, { ...entry.image });
      }
    }
    const peers = new Set(restored.map((item) => item.to));
    this.wasBusy = true;
    for (const peer of peers) {
      this.notify(peer);
    }
    this.pump();
    this.maybeIdle();
  }

  private cancelTaskSafely(taskId: string): Promise<void> {
    try {
      return Promise.resolve(this.adapter.cancelTask(taskId)).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  private snapshotAndClearFor(
    to: string,
  ): SendQueueClearSnapshot | null {
    const target = to.toLowerCase();
    const matches = [...this.items.values()].filter(
      (item) => item.to.toLowerCase() === target,
    );
    if (matches.length === 0) {
      return null;
    }
    const snapshot: SendQueueClearSnapshot = {
      items: matches.map((item) => {
        const active =
          item.state === "sending" ||
          item.state === "encrypting" ||
          item.state === "uploading";
        return {
          ...item,
          source: item.source ? { ...item.source } : null,
          state: active ? "waiting" : item.state,
          stage: null,
          progress: active ? null : item.progress,
          errorCode: active ? null : item.errorCode,
          taskId: null,
        };
      }),
      converted: matches.flatMap((item) => {
        const image = this.converted.get(item.id);
        return image ? [{ itemId: item.id, image: { ...image } }] : [];
      }),
    };
    const peers = new Set(matches.map((item) => item.to));
    const taskIds = matches
      .map((item) => item.taskId)
      .filter((taskId): taskId is string => taskId !== null);
    // Remove first so active media slots and per-peer image locks are freed
    // synchronously before pump decides whether another peer may start.
    for (const item of matches) {
      this.removeItem(item.id);
    }
    const cancels = taskIds.map((taskId) =>
      this.cancelTaskSafely(taskId),
    );
    for (const peer of peers) {
      this.notify(peer);
    }
    this.pump();
    this.maybeIdle();
    void Promise.all(cancels);
    return snapshot;
  }

  /** Discards every item, pause reason and capture without sending anything. */
  dropAll(): void {
    this.resetEpoch += 1;
    const cancels: Promise<void>[] = [];
    const touched = new Set<string>();
    for (const item of [...this.items.values()]) {
      touched.add(item.to);
      if (item.taskId) {
        cancels.push(this.cancelTaskSafely(item.taskId));
      }
      this.removeItem(item.id);
    }
    this.pausedReasons.clear();
    this.lockIdentity = undefined;
    this.idleHolds.clear();
    this.notifyPaused();
    for (const to of touched) {
      this.notify(to);
    }
    this.maybeIdle();
    void Promise.all(cancels);
  }

  /** Drops an item that never reached the screen (enqueue fail-closed). */
  discard(itemId: string): void {
    const item = this.items.get(itemId);
    if (!item) {
      return;
    }
    this.removeItem(itemId);
    this.notify(item.to);
    this.maybeIdle();
  }

  /** N2: on a paused network, probe once; success resumes, failure stays put. */
  resumeProbe(): void {
    if (!this.pausedReasons.has("network") || !this.probeNetwork) {
      return;
    }
    void this.probeNetwork()
      .then((online) => {
        if (online) {
          this.resume();
        }
      })
      .catch(() => {});
  }

  /**
   * ChatScreen hands over the latest page after every refresh: accepted bubbles
   * leave once their row is on screen, and failed bubbles learn their rowId so
   * Retry can replay the stored row.
   */
  syncMessages(to: string, messages: readonly Message[]): void {
    const rows = new Map(messages.map((row) => [row.id, row]));
    let changed = false;
    for (const item of [...this.items.values()]) {
      if (item.to !== to) {
        continue;
      }
      if (
        (item.messageId && rows.has(item.messageId)) ||
        (item.rowId && rows.has(item.rowId))
      ) {
        this.removeItem(item.id);
        changed = true;
        continue;
      }
      if (item.state === "failed" || item.state === "expired") {
        // A matching persisted row owns rendering and Retry from here; the
        // bubble must yield so no double failure shows.
        if (this.findFailedRow(item, messages)) {
          this.removeItem(item.id);
          changed = true;
        }
      }
    }
    if (changed) {
      this.notify(to);
      this.maybeIdle();
    }
  }

  /** Locks the vault or logs out: in-flight sends are cancelled and dropped. */
  async abortAll(reason: "lock" | "logout" | "startup"): Promise<void> {
    this.resetEpoch += 1;
    this.pausedReasons.clear();
    this.lockIdentity = undefined;
    this.idleHolds.clear();
    this.notifyPaused();
    const cancels: Promise<void>[] = [];
    const touched = new Set<string>();
    for (const item of [...this.items.values()]) {
      touched.add(item.to);
      const finished =
        item.state === "failed" ||
        item.state === "expired" ||
        item.state === "sent";
      if (item.taskId) {
        const taskId = item.taskId;
        cancels.push(this.cancelTaskSafely(taskId));
      }
      this.removeItem(item.id);
      if (reason !== "logout" && finished) {
        this.items.set(item.id, item);
      }
    }
    for (const to of touched) {
      this.notify(to);
    }
    this.maybeIdle();
    await Promise.all(cancels);
  }

  /** Run `action` when the queue is globally idle and no draft is open. */
  whenAllIdle(action: () => void): void {
    this.idleActions.push(action);
    this.maybeIdle();
  }

  private makeItem(
    base: Pick<
      OutboxItem,
      | "to"
      | "kind"
      | "clientId"
      | "attachmentId"
      | "uploadId"
      | "mediaId"
      | "source"
      | "previewPath"
      | "original"
    > & { text?: string; replyTo?: string },
  ): OutboxItem {
    const { replyTo, ...rest } = base;
    return {
      ...rest,
      ...(replyTo !== undefined ? { replyTo } : {}),
      id: `q-${++this.seqCounter}`,
      messageId: null,
      rowId: null,
      createdAt: this.now(),
      sentAt: null,
      state: "waiting",
      stage: null,
      progress: null,
      errorCode: null,
      taskId: null,
      attempts: 0,
      seq: this.seqCounter,
    };
  }

  private add(item: OutboxItem): void {
    this.items.set(item.id, item);
    this.wasBusy = true;
    this.notify(item.to);
    if (item.state === "waiting") {
      this.pump();
    }
  }

  private notify(to: string): void {
    try {
      this.callbacks.onItemsChanged?.(to, this.itemsFor(to));
    } catch {
      // A broken listener must not abort removal, pumping, snapshots or idle.
    }
  }

  private pump(): void {
    if (this.pausedReasons.size > 0 || this.pumping) {
      return;
    }
    this.pumping = true;
    try {
      const texts = [...this.items.values()]
        .filter((item) => item.kind === "text" && item.state === "waiting")
        .sort(byQueueOrder);
      for (const item of texts) {
        this.dispatchText(item);
      }
      while (this.activeMedia.size < this.mediaSlotsMax) {
        const next = [...this.items.values()]
          .filter(
            (item) =>
              (item.kind === "image" || item.kind === "voice") &&
              item.state === "waiting",
          )
          .sort(byQueueOrder)
          .find(
            (item) =>
              item.kind === "voice" || !this.imageActive.has(item.to),
          );
        if (!next) {
          break;
        }
        this.dispatchMedia(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  private dispatchText(item: OutboxItem): void {
    item.state = "sending";
    item.stage = null;
    item.progress = null;
    item.errorCode = null;
    item.attempts += 1;
    this.notify(item.to);
    void this.runTextSend(item);
  }

  private async runTextSend(item: OutboxItem): Promise<void> {
    try {
      if (!this.sendText) {
        this.fail(item, "INTERNAL");
        return;
      }
      const response = await this.sendText({
        to: item.to,
        clientId: item.clientId,
        text: item.text ?? "",
        ...(item.replyTo !== undefined ? { replyTo: item.replyTo } : {}),
      });
      await this.handleResponse(item, response);
    } catch (failure) {
      this.handleSendError(item, mediaErrorCode(failure));
    } finally {
      this.pump();
      this.maybeIdle();
    }
  }

  private dispatchMedia(item: OutboxItem): void {
    this.activeMedia.add(item.id);
    if (item.kind === "image") {
      this.imageActive.set(item.to, item.id);
    }
    item.state = "encrypting";
    item.stage = "encrypting";
    item.progress = null;
    item.errorCode = null;
    item.attempts += 1;
    if (item.uploadId) {
      this.uploadIndex.set(item.uploadId, item.id);
    }
    this.notify(item.to);
    void this.runMediaSend(item);
  }

  private async runMediaSend(item: OutboxItem): Promise<void> {
    try {
      const main = await this.mediaMain(item);
      if (!main || !this.items.has(item.id)) {
        return;
      }
      // The composer enqueues images with sizeBytes 0 (PickedImage has none),
      // so the plaintext cap is enforced here on the real converted size; a
      // 0 must never bypass the 10 MiB limit.
      if (main.sizeBytes > MAX_MEDIA_PLAINTEXT_BYTES) {
        this.fail(item, "MEDIA_TOO_LARGE");
        return;
      }
      const rememberUploaded = (ids: Partial<MediaUploadedInfo>): void => {
        if (!this.items.has(item.id)) {
          return;
        }
        if (ids.uploadId) {
          this.setUploadId(item, ids.uploadId);
        }
        if (ids.mediaId) {
          item.mediaId = ids.mediaId;
        }
      };
      const sent = await this.adapter.sendMedia({
        to: item.to,
        clientId: item.clientId,
        ids: {
          messageId: item.clientId,
          attachmentId: item.attachmentId ?? item.clientId,
          uploadId: item.uploadId ?? undefined,
        },
        main,
        ...(item.text ? { text: item.text } : {}),
        ...(item.replyTo ? { replyTo: item.replyTo } : {}),
        onTask: (taskId) => {
          item.taskId = taskId;
        },
        onUploaded: (info) => {
          rememberUploaded(info);
        },
      });
      if (!this.items.has(item.id)) {
        return;
      }
      rememberUploaded({ uploadId: sent.uploadId, mediaId: sent.mediaId });
      await this.handleResponse(item, sent.response);
    } catch (failure) {
      if (this.items.has(item.id)) {
        // A typed error may carry the upload ids when message_send failed
        // after upload; keep them on the item for row association/retry.
        const uploaded = uploadedIdsFromFailure(failure);
        if (uploaded.uploadId) {
          this.setUploadId(item, uploaded.uploadId);
        }
        if (uploaded.mediaId) {
          item.mediaId = uploaded.mediaId;
        }
        this.handleSendError(item, mediaErrorCode(failure));
      }
    } finally {
      this.activeMedia.delete(item.id);
      if (this.imageActive.get(item.to) === item.id) {
        this.imageActive.delete(item.to);
      }
      item.taskId = null;
      this.pump();
      this.maybeIdle();
    }
  }

  private async mediaMain(item: OutboxItem): Promise<MediaFileSource | null> {
    if (!item.source) {
      this.fail(item, "INTERNAL");
      return null;
    }
    if (item.kind === "voice") {
      return item.source;
    }
    const cached = this.converted.get(item.id);
    if (cached) {
      return {
        path: cached.path,
        sizeBytes: cached.sizeBytes,
        mime: cached.mime,
        kind: "image",
        width: cached.width,
        height: cached.height,
        ...(item.source.filename ? { filename: item.source.filename } : {}),
      };
    }
    try {
      const converted = await this.adapter.imageToJpeg(
        item.source.path,
        item.original ? { original: true } : undefined,
      );
      this.converted.set(item.id, converted);
      return {
        path: converted.path,
        sizeBytes: converted.sizeBytes,
        mime: converted.mime,
        kind: "image",
        width: converted.width,
        height: converted.height,
        ...(item.source.filename ? { filename: item.source.filename } : {}),
      };
    } catch (failure) {
      if (this.items.has(item.id)) {
        this.handleSendError(item, mediaErrorCode(failure));
      }
      return null;
    }
  }

  private setUploadId(item: OutboxItem, uploadId: string): void {
    if (uploadId === item.uploadId) {
      return;
    }
    if (item.uploadId) {
      this.uploadIndex.delete(item.uploadId);
    }
    item.uploadId = uploadId;
    this.uploadIndex.set(uploadId, item.id);
  }

  private async handleResponse(
    item: OutboxItem,
    response: MessageSendResponse,
  ): Promise<void> {
    // A response may arrive after clearFor/abortAll removed the item; a late
    // failed/expired+id reply must not notify, accept or replay a retry.
    if (!this.items.has(item.id)) {
      return;
    }
    if (
      response.status === "sent" ||
      response.status === "delivered" ||
      response.status === "sending"
    ) {
      this.accepted(item, response.id);
      return;
    }
    item.state = response.status === "expired" ? "expired" : "failed";
    item.errorCode = "SEND_FAILED";
    item.stage = null;
    item.progress = null;
    if (response.id) {
      // Only an idempotent resend answers Ok(failed/expired), so the row
      // already exists and `id` is its id: bind it, refresh, and let the row
      // own the retry. A retried send completes its second hop right here.
      item.rowId = response.id;
      item.messageId = response.id;
      this.notify(item.to);
      this.callbacks.onAccepted?.(item.to);
      if (item.attempts > 1) {
        await this.retryPersisted(item, response.id);
      }
      return;
    }
    this.notify(item.to);
  }

  private accepted(item: OutboxItem, messageId: string): void {
    if (!this.items.has(item.id)) {
      return;
    }
    item.messageId = messageId;
    item.state = "sent";
    item.stage = null;
    item.progress = null;
    item.errorCode = null;
    item.sentAt = item.createdAt;
    this.notify(item.to);
    this.callbacks.onAccepted?.(item.to);
  }

  private fail(item: OutboxItem, code: string): void {
    item.state = "failed";
    item.errorCode = code;
    item.stage = null;
    item.progress = null;
    this.notify(item.to);
  }

  private handleSendError(item: OutboxItem, code: string): void {
    // The item may have been aborted (hard lock/logout) while its command was
    // in flight; a late error must not resurrect or mutate it.
    if (!this.items.has(item.id)) {
      return;
    }
    if (code === "VAULT_LOCKED") {
      // A hard lock landed between the gate check and the send. Keep the item
      // queued instead of failing it, and hold new work until the unlock
      // clears this reason; the unlock path resumes it with the same order.
      item.state = "waiting";
      item.stage = null;
      item.progress = null;
      item.errorCode = null;
      this.notify(item.to);
      this.pause("soft-lock");
      this.maybeIdle();
      return;
    }
    if (code === "MEMBERSHIP_REQUIRED") {
      this.removeItem(item.id);
      this.notify(item.to);
      this.callbacks.onMembershipRequired?.({ ...item });
      this.maybeIdle();
      return;
    }
    this.noteInternal(code, item.id);
    if (code === "NETWORK") {
      this.pause("network");
    }
    this.fail(item, code);
  }

  private noteInternal(code: string, itemId: string): void {
    if (code !== "INTERNAL" || this.mediaSlotsMax <= 1) {
      return;
    }
    this.mediaSlotsMax = 1;
    console.warn(
      `sendQueue: INTERNAL (${itemId}); media concurrency capped at 1`,
    );
  }

  private async retryPersisted(
    item: OutboxItem,
    rowId: string,
  ): Promise<RetryResult> {
    if (!this.items.has(item.id)) {
      return retryOk();
    }
    if (!this.retryStored) {
      this.fail(item, "INTERNAL");
      return retryFailed("INTERNAL");
    }
    item.attempts += 1;
    try {
      const response = await this.retryStored(rowId);
      if (!this.items.has(item.id)) {
        return retryOk();
      }
      if (
        response.status === "sent" ||
        response.status === "delivered" ||
        response.status === "sending"
      ) {
        this.accepted(item, response.id);
        return retryOk();
      }
      this.fail(item, "SEND_FAILED");
      return retryFailed("SEND_FAILED");
    } catch (failure) {
      if (!this.items.has(item.id)) {
        return retryOk();
      }
      const code = mediaErrorCode(failure) as RetryErrorCode;
      this.handleSendError(item, code);
      if (!this.items.has(item.id)) {
        return retryOk();
      }
      if (code === "VAULT_LOCKED" || item.state === "waiting") {
        return retryWaiting();
      }
      return retryFailed(code);
    } finally {
      this.pump();
      this.maybeIdle();
    }
  }

  private async matchRow(item: OutboxItem): Promise<Message | null> {
    if (!this.loadMessages) {
      return null;
    }
    try {
      const messages = await this.loadMessages(item.to);
      if (!messages) {
        return null;
      }
      return this.findFailedRow(item, messages);
    } catch {
      return null;
    }
  }

  private findFailedRow(
    item: OutboxItem,
    messages: readonly Message[],
  ): Message | null {
    const claimed = new Set<string>();
    for (const other of this.items.values()) {
      if (other !== item && other.rowId) {
        claimed.add(other.rowId);
      }
    }
    const outbound = messages.filter(
      (row) => row.direction === "out" && !claimed.has(row.id),
    );
    if (item.clientId) {
      const exact = outbound.find(
        (row) =>
          row.clientId === item.clientId &&
          row.status !== "sending",
      );
      if (exact) {
        // A sent/delivered row means the server already took this send and
        // the receipt healed a locally failed item; the row owns it now.
        return exact;
      }
    }
    // Content heuristics only claim failed/expired rows without a client id:
    // a row carrying another send's id can never be ours, and a normal
    // sent/delivered row must never be guessed at by text or timestamp.
    const candidates = outbound.filter(
      (row) =>
        (row.status === "failed" || row.status === "expired") &&
        (!item.clientId || !row.clientId),
    );
    if (item.kind === "text") {
      const text = item.text ?? "";
      return (
        candidates.find(
          (row) =>
            (row.text ?? "") === text &&
            Math.abs((row.sentAt ?? 0) - item.createdAt) <=
              TEXT_MATCH_WINDOW_MS,
        ) ?? null
      );
    }
    if (item.mediaId) {
      return (
        candidates.find((row) =>
          (row.attachments ?? []).some(
            (attachment) => attachment.mediaId === item.mediaId,
          ),
        ) ?? null
      );
    }
    // Without a cached mediaId there is no safe way to tell our row from
    // another conversation's failure; never guess.
    return null;
  }

  private removeItem(itemId: string): void {
    const item = this.items.get(itemId);
    if (!item) {
      return;
    }
    this.items.delete(itemId);
    this.converted.delete(itemId);
    for (const [uploadId, owner] of this.uploadIndex) {
      if (owner === itemId) {
        this.uploadIndex.delete(uploadId);
      }
    }
    this.activeMedia.delete(itemId);
    if (this.imageActive.get(item.to) === itemId) {
      this.imageActive.delete(item.to);
    }
  }

  private onUploadProgress(payload: MediaUploadProgressPayload): void {
    const itemId = this.uploadIndex.get(payload.uploadId);
    if (!itemId) {
      return;
    }
    const item = this.items.get(itemId);
    if (!item) {
      return;
    }
    // A late event from the upload that preceded a lock requeue must not flip
    // a waiting item back into a transfer state.
    if (item.state !== "encrypting" && item.state !== "uploading") {
      return;
    }
    if (payload.phase === "running") {
      if (
        payload.stage === "encrypting" ||
        payload.stage === "uploading"
      ) {
        item.state = payload.stage;
        item.stage = payload.stage;
      }
      item.progress = null;
    } else if (payload.phase === "completed") {
      item.stage = null;
      item.progress = 1;
      if (payload.mediaId) {
        item.mediaId = payload.mediaId;
      }
    } else {
      item.stage = null;
      item.progress = null;
    }
    this.notify(item.to);
  }

  private maybeIdle(): void {
    if (this.items.size > 0 || this.draftActive()) {
      this.idleCleaned = false;
      return;
    }
    if (this.idleHolds.size > 0) {
      return;
    }
    if (this.idleScheduled) {
      return;
    }
    this.idleScheduled = true;
    queueMicrotask(() => {
      this.idleScheduled = false;
      if (this.items.size > 0 || this.draftActive()) {
        this.idleCleaned = false;
        return;
      }
      if (this.idleHolds.size > 0) {
        return;
      }
      if (this.wasBusy) {
        this.wasBusy = false;
        if (!this.idleCleaned) {
          if (!this.suppressTempCleanup()) {
            this.idleCleaned = true;
            void this.adapter.cleanupTemp().catch(() => 0);
          }
          try {
            this.callbacks.onAllIdle?.();
          } catch {
            // Idle listeners cannot block queued idle actions or cleanup.
          }
        }
      }
      const actions = this.idleActions.splice(0);
      for (const action of actions) {
        try {
          action();
        } catch {
          // One broken idle action must not starve the others.
        }
      }
    });
  }
}
