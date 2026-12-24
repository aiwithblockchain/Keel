import type { Message } from "@keel/contracts";

import type { OutboxItem, RetryResult } from "./sendQueue.ts";

export type BlockedSendNoticeKind = "blockedSend" | "blockedSendOwn";
export type BlockedSendNoticeSource = "row" | "outbox" | "transient";

export interface BlockedSendNotice {
  kind: BlockedSendNoticeKind;
  source: BlockedSendNoticeSource;
}

export interface BlockedSendCopy {
  blockedSend: string;
  blockedSendOwn: string;
  sendFailed: string;
}

export interface BlockedSendNoticeInput {
  messages: readonly Message[];
  outboxItems: readonly OutboxItem[];
  /** Latest action error code; a non-blocked one pauses derived alerts. */
  transientError?: string | null;
  /** Offline local fact (`block_list({localOnly:true})`); absent/failed = false. */
  ownBlocked?: boolean | null;
  /**
   * Explicit suppression for old blocked-failed attempts (for example after a
   * successful local unblock). Keys are attempt-scoped tokens from
   * {@link messageAttemptKeys}/{@link outboxAttemptKeys} (or the bulk snapshot
   * from {@link blockedFailedAttemptKeys}); only the latest attempt's own
   * tokens are checked, never the whole merged group.
   *
   * Caller precondition: treat this as a snapshot of attempts as they existed
   * at the unblock. Call {@link clearBlockedSuppression} (replace the set with
   * an empty one) at the start of every new send/retry action and whenever the
   * conversation changes. Editing the draft alone must NOT clear it. Outbox
   * tokens include `createdAt`/`seq`/`attempts`, so re-queued retries change
   * token automatically; persisted rows have no attempt generation in the
   * contract, so direct row retries rely on this action-time clear.
   * Suppression does not change the short failed bubble; it only stops the old
   * attempt from deriving the page alert.
   */
  suppressedBlockedKeys?: ReadonlySet<string>;
}

interface AttemptEntry {
  index: number;
  type: "row" | "outbox";
  timestamp: number;
  sourceRank: 0 | 1;
  order: number;
  id: string;
  address: string;
  keys: ReadonlySet<string>;
  blockedFailed: boolean;
  row?: Message;
  item?: OutboxItem;
}

export interface BlockedAttemptSortKey {
  timestamp: number;
  sourceRank: 0 | 1;
  order: number;
  id: string;
}

/** Descending comparator: newer attempt sorts greater. */
export function compareBlockedAttempts(
  a: BlockedAttemptSortKey,
  b: BlockedAttemptSortKey,
): number {
  if (a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp;
  }
  if (a.sourceRank !== b.sourceRank) {
    return a.sourceRank - b.sourceRank;
  }
  if (a.order !== b.order) {
    return a.order - b.order;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** True only for a persisted outbound failed row explicitly classified blocked. */
export function isBlockedFailedRow(
  message: Pick<Message, "direction" | "status" | "failureKind">,
): boolean {
  return (
    message.direction === "out" &&
    message.status === "failed" &&
    message.failureKind === "blocked"
  );
}

/** True only for an outbox item whose send failed with BLOCKED. */
export function isBlockedOutboxItem(
  item: Pick<OutboxItem, "state" | "errorCode">,
): boolean {
  return item.state === "failed" && item.errorCode === "BLOCKED";
}

type MessageIdentity = Pick<Message, "id"> &
  Partial<
    Pick<
      Message,
      | "clientId"
      | "attachments"
      | "sentAt"
      | "status"
      | "failureKind"
      | "localSeq"
    >
  >;

type OutboxIdentity = Pick<
  OutboxItem,
  | "id"
  | "clientId"
  | "rowId"
  | "messageId"
  | "mediaId"
  | "createdAt"
  | "seq"
  | "attempts"
  | "state"
  | "errorCode"
>;

function mediaIdsOf(row: MessageIdentity): string {
  return (row.attachments ?? [])
    .map((attachment) => attachment.mediaId)
    .filter((mediaId): mediaId is string => typeof mediaId === "string")
    .sort()
    .join(",");
}

/**
 * Attempt-scoped token: row state/sentAt/localSeq are part of the token, so a
 * changed row can never be hidden by an older failure snapshot. A retried row
 * that fails BLOCKED with identical row fields relies on the action-time clear
 * documented on {@link BlockedSendNoticeInput.suppressedBlockedKeys}.
 */
function rowAttemptToken(row: MessageIdentity): string {
  return [
    "row-attempt",
    row.id,
    `sent=${row.sentAt ?? ""}`,
    `seq=${row.localSeq ?? -1}`,
    `status=${row.status ?? ""}`,
    `failure=${row.failureKind ?? ""}`,
    `client=${row.clientId ?? ""}`,
    `media=${mediaIdsOf(row)}`,
  ].join("|");
}

/**
 * Attempt-scoped token: `createdAt`/`seq`/`attempts` change when the same
 * outbox item is retried, so a stale suppression snapshot cannot swallow the
 * newer failure. State and error code make other transitions distinct too.
 */
function outboxAttemptToken(item: OutboxIdentity): string {
  return [
    "outbox-attempt",
    item.id,
    `created=${item.createdAt}`,
    `seq=${item.seq}`,
    `attempts=${item.attempts}`,
    `state=${item.state}`,
    `error=${item.errorCode ?? ""}`,
  ].join("|");
}

function rowKeys(row: MessageIdentity): Set<string> {
  return new Set([rowAttemptToken(row)]);
}

function outboxKeys(item: OutboxIdentity): Set<string> {
  return new Set([outboxAttemptToken(item)]);
}

/** Attempt-scoped key for a persisted row; pass it to `suppressedBlockedKeys`. */
export function messageAttemptKeys(row: MessageIdentity): string[] {
  return [...rowKeys(row)];
}

/** Attempt-scoped key for an outbox item; pass it to `suppressedBlockedKeys`. */
export function outboxAttemptKeys(item: OutboxIdentity): string[] {
  return [...outboxKeys(item)];
}

/**
 * Returns the empty suppression set required at the start of every new
 * send/retry action and on conversation switch (draft edits must not call
 * this). Pure helper so call sites and tests share the same contract.
 */
export function clearBlockedSuppression(): Set<string> {
  return new Set<string>();
}

/**
 * Collects attempt-scoped suppression keys for the blocked-failed attempts
 * present in a snapshot. A successful local unblock snapshots these keys so
 * old failed bubbles stay short-only without hiding future attempts. Pass both
 * the persisted rows and outbox items so every representation of an old
 * attempt is captured; a row token never suppresses a newer outbox attempt.
 */
export function blockedFailedAttemptKeys(input: {
  messages: readonly Message[];
  outboxItems: readonly OutboxItem[];
}): Set<string> {
  const keys = new Set<string>();
  for (const row of input.messages) {
    if (isBlockedFailedRow(row)) {
      for (const key of rowKeys(row)) {
        keys.add(key);
      }
    }
  }
  for (const item of input.outboxItems) {
    if (isBlockedOutboxItem(item)) {
      for (const key of outboxKeys(item)) {
        keys.add(key);
      }
    }
  }
  return keys;
}

function addressesMatch(row: Message, item: OutboxItem): boolean {
  return row.address.toLowerCase() === item.to.toLowerCase();
}

function sameAttempt(row: Message, item: OutboxItem): boolean {
  if (!addressesMatch(row, item)) {
    return false;
  }
  if (item.messageId && row.id === item.messageId) {
    return true;
  }
  if (item.rowId && row.id === item.rowId) {
    return true;
  }
  if (item.clientId && row.clientId === item.clientId) {
    return true;
  }
  return (
    !!item.mediaId &&
    (row.attachments ?? []).some(
      (attachment) => attachment.mediaId === item.mediaId,
    )
  );
}

function compareEntry(a: AttemptEntry, b: AttemptEntry): number {
  return compareBlockedAttempts(a, b);
}

function blockedKind(ownBlocked: boolean | null | undefined): BlockedSendNoticeKind {
  return ownBlocked === true ? "blockedSendOwn" : "blockedSend";
}

/**
 * Derives the chat's single blocked-send alert state from the latest outbound
 * attempt, merging a persisted row with its outbox item into one attempt.
 * Non-blocked transient action errors suppress older derived alerts; a
 * suppressed old attempt (for example after a local unblock) never derives.
 */
export function blockedSendNotice(
  input: BlockedSendNoticeInput,
): BlockedSendNotice | null {
  if (input.transientError) {
    if (input.transientError !== "BLOCKED") {
      return null;
    }
    return {
      kind: blockedKind(input.ownBlocked),
      source: "transient",
    };
  }

  const entries: AttemptEntry[] = [];
  for (const row of input.messages) {
    if (row.direction !== "out") {
      continue;
    }
    entries.push({
      index: entries.length,
      type: "row",
      timestamp: row.sentAt,
      sourceRank: 0,
      order: row.localSeq ?? -1,
      id: row.id,
      address: row.address,
      keys: rowKeys(row),
      blockedFailed: isBlockedFailedRow(row),
      row,
    });
  }
  for (const item of input.outboxItems) {
    if (item.state === "canceled") {
      continue;
    }
    entries.push({
      index: entries.length,
      type: "outbox",
      timestamp: item.createdAt,
      sourceRank: 1,
      order: item.seq,
      id: item.id,
      address: item.to,
      keys: outboxKeys(item),
      blockedFailed: isBlockedOutboxItem(item),
      item,
    });
  }
  if (entries.length === 0) {
    return null;
  }

  const parent = entries.map((entry) => entry.index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) {
      root = parent[root];
    }
    let cursor = index;
    while (parent[cursor] !== cursor) {
      const next = parent[cursor];
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) {
      parent[rootB] = rootA;
    }
  };
  for (let rowIndex = 0; rowIndex < entries.length; rowIndex += 1) {
    const rowEntry = entries[rowIndex];
    if (rowEntry.type !== "row" || !rowEntry.row) {
      continue;
    }
    for (let itemIndex = 0; itemIndex < entries.length; itemIndex += 1) {
      const itemEntry = entries[itemIndex];
      if (itemEntry.type !== "outbox" || !itemEntry.item) {
        continue;
      }
      if (sameAttempt(rowEntry.row, itemEntry.item)) {
        union(rowIndex, itemIndex);
      }
    }
  }

  const groups = new Map<number, AttemptEntry[]>();
  for (const entry of entries) {
    const root = find(entry.index);
    const group = groups.get(root) ?? [];
    group.push(entry);
    groups.set(root, group);
  }

  const suppressed = input.suppressedBlockedKeys;
  let latest: AttemptEntry | null = null;
  let latestSuppressed = false;
  for (const group of groups.values()) {
    let best = group[0];
    for (const entry of group) {
      if (compareEntry(entry, best) > 0) {
        best = entry;
      }
    }
    // Suppression is scoped to the latest attempt's own token. Using the union
    // of every entry's keys would let an old persisted row's token suppress a
    // newer retried outbox item that merely shares clientId/rowId.
    const isSuppressed =
      suppressed !== undefined &&
      best.keys.size > 0 &&
      [...best.keys].every((key) => suppressed.has(key));
    if (latest === null || compareEntry(best, latest) > 0) {
      latest = best;
      latestSuppressed = isSuppressed;
    }
  }
  if (!latest || !latest.blockedFailed || latestSuppressed) {
    return null;
  }
  return {
    kind: blockedKind(input.ownBlocked),
    source: latest.type,
  };
}

/** Resolves the localized inline alert copy for a blocked notice. */
export function blockedSendNoticeText(
  notice: BlockedSendNotice | null,
  copy: Pick<BlockedSendCopy, "blockedSend" | "blockedSendOwn">,
): string | null {
  if (!notice) {
    return null;
  }
  return notice.kind === "blockedSendOwn"
    ? copy.blockedSendOwn
    : copy.blockedSend;
}

/**
 * Maps a `RetryResult` to the chat's error surface: waiting/ok clears, BLOCKED
 * uses direction-aware copy, and every other failure keeps generic copy.
 */
export function retryResultText(
  result: RetryResult,
  ownBlocked: boolean | null | undefined,
  copy: Pick<BlockedSendCopy, "blockedSend" | "blockedSendOwn" | "sendFailed">,
): string | null {
  if (result.ok || result.waiting) {
    return null;
  }
  if (result.errorCode === "BLOCKED") {
    return blockedKind(ownBlocked) === "blockedSendOwn"
      ? copy.blockedSendOwn
      : copy.blockedSend;
  }
  return copy.sendFailed;
}
