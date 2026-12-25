import type { Message } from "@keel/contracts";

import type { OutboxItem } from "./sendQueue.ts";

/** The status copy an outbox bubble needs; `Strings["chat"]` satisfies it. */
export interface OutboxCopy {
  outboxQueued: string;
  outboxSyncing: string;
  sending: string;
  mediaEncrypting: string;
  mediaUploading: string;
  mediaUploadedWaiting: string;
  failed: string;
  sendFailed: string;
  mediaSendFailed: string;
  mediaTooLarge: string;
  mediaFormatUnsupported: string;
  voiceSendFailed: string;
  expired: string;
}

export interface MediaFailureCopy {
  mediaTooLarge: string;
  mediaFormatUnsupported: string;
}

/** Size/format failures get dedicated copy; every other code keeps its fallback. */
export function mediaFailureCopy(
  errorCode: string | null,
  fallback: string,
  copy: MediaFailureCopy,
): string {
  switch (errorCode) {
    case "MEDIA_TOO_LARGE":
      return copy.mediaTooLarge;
    case "MEDIA_FORMAT_UNSUPPORTED":
      return copy.mediaFormatUnsupported;
    default:
      return fallback;
  }
}

export type OutboxStatus = "sending" | "failed" | "expired";

export interface OutboxBubbleModel {
  /** Status line under the bubble; empty only for a canceled item. */
  label: string;
  /** Icon state shared with committed bubbles; null for a canceled item. */
  status: OutboxStatus | null;
  /** Show the Retry affordance (failed/expired, never canceled). */
  retryable: boolean;
}

/**
 * Status copy for one outbox item. The waiting line is the single "queued"
 * string for every kind (media slots full or an earlier image still sending).
 * Text and media share the send/failure wording rules fixed in the design.
 */
export function outboxBubbleModel(
  item: OutboxItem,
  copy: OutboxCopy,
): OutboxBubbleModel {
  switch (item.state) {
    case "waiting":
      return { label: copy.outboxQueued, status: "sending", retryable: false };
    case "sending":
      return { label: copy.sending, status: "sending", retryable: false };
    case "encrypting":
      return {
        label: copy.mediaEncrypting,
        status: "sending",
        retryable: false,
      };
    case "uploading":
      return {
        label: copy.mediaUploading,
        status: "sending",
        retryable: false,
      };
    case "sent":
      // Accepted, still waiting for its row to land on screen.
      return {
        label:
          item.kind === "text"
            ? copy.outboxSyncing
            : copy.mediaUploadedWaiting,
        status: "sending",
        retryable: false,
      };
    case "failed":
      if (item.errorCode === "BLOCKED") {
        return { label: copy.failed, status: "failed", retryable: true };
      }
      return {
        label:
          item.kind === "text"
            ? copy.sendFailed
            : item.kind === "image"
              ? mediaFailureCopy(item.errorCode, copy.mediaSendFailed, copy)
              : copy.voiceSendFailed,
        status: "failed",
        retryable: true,
      };
    case "expired":
      return { label: copy.expired, status: "expired", retryable: true };
    case "canceled":
      return { label: "", status: null, retryable: false };
  }
}

function rowClaimsItem(row: Message, item: OutboxItem): boolean {
  if (row.address !== item.to) {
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

/**
 * While a send is still live, the outbox bubble carries the freshest status
 * and retry path, so a persisted row for the same send must not render beside
 * it. Once the item is accepted (`sent`) the row takes over; a completed
 * receipt can also heal a failed item to sent/delivered, and then the row
 * owns rendering too. Only a stale `sending` row yields to a failed item.
 */
function rowOwnsItem(item: OutboxItem, row: Message): boolean {
  if (item.state === "sent") {
    return true;
  }
  return (
    (item.state === "failed" || item.state === "expired") &&
    row.status !== "sending"
  );
}

/**
 * Items still worth showing under the thread: everything the queue holds for
 * this conversation except canceled entries and entries whose persisted row
 * already owns rendering. A row claims an item by message id, backfilled row
 * id, send client id, or the cached media object id (row arrived before the
 * send response). Rows from another conversation never hide an item.
 */
export function visibleOutboxItems(
  items: readonly OutboxItem[],
  messages: readonly Message[],
): readonly OutboxItem[] {
  return items.filter((item) => {
    if (item.state === "canceled") {
      return false;
    }
    for (const row of messages) {
      if (rowClaimsItem(row, item) && rowOwnsItem(item, row)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Thread rows minus persisted rows that an outbox item still owns (the same
 * send is already rendered by its optimistic bubble). Without this, a refresh
 * landing while a local send row is still in flight renders the message twice.
 */
export function visibleThreadMessages(
  items: readonly OutboxItem[],
  messages: readonly Message[],
): readonly Message[] {
  const live = items.filter((item) => item.state !== "canceled");
  if (live.length === 0) {
    return messages;
  }
  return messages.filter(
    (row) =>
      !live.some(
        (item) => rowClaimsItem(row, item) && !rowOwnsItem(item, row),
      ),
  );
}
