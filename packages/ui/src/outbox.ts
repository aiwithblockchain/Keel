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

/**
 * Items still worth showing under the thread: everything the queue holds for
 * this conversation except canceled entries and entries whose persisted row is
 * already on screen. A row claims an item by message id, backfilled row id, or
 * the cached media object id (row arrived before the send response). Rows from
 * another conversation never hide an item.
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
      if (row.address !== item.to) {
        continue;
      }
      if (item.messageId && row.id === item.messageId) {
        return false;
      }
      if (item.rowId && row.id === item.rowId) {
        return false;
      }
      if (
        item.mediaId &&
        (row.attachments ?? []).some(
          (attachment) => attachment.mediaId === item.mediaId,
        )
      ) {
        return false;
      }
    }
    return true;
  });
}
