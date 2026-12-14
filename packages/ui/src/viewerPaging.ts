/**
 * Builds the full-screen viewer's page list from the rendered messages and
 * clamps page moves. One entry per message, in render order (oldest → newest);
 * only the first attachment counts, and only when it is an image with a URL
 * the caller can already show.
 */

export interface ViewerPagingAttachment {
  kind: string;
  mediaId: string;
  previewMediaId?: string;
}

export interface ViewerPagingMessage {
  id: string;
  direction: "in" | "out";
  attachments?: readonly ViewerPagingAttachment[];
}

export interface ViewerEntry {
  /** The message id: stable while the same message stays in the list. */
  key: string;
  /** Original object; the viewer upgrades to it once it downloads. */
  mediaId: string;
  /** URL shown now (thumbnail, seed or downloaded original). */
  url: string;
  /** Only the receiver may retry/ack; the sender's copy is view-only. */
  retryable: boolean;
}

export function buildViewerEntries(
  messages: readonly ViewerPagingMessage[],
  resolveUrl: (
    message: ViewerPagingMessage,
    attachment: ViewerPagingAttachment,
  ) => string | null,
  isRetryable: (message: ViewerPagingMessage) => boolean,
): ViewerEntry[] {
  const entries: ViewerEntry[] = [];
  for (const message of messages) {
    const attachment = message.attachments?.[0];
    if (!attachment || attachment.kind !== "image") {
      continue;
    }
    const url = resolveUrl(message, attachment);
    if (url === null) {
      continue;
    }
    entries.push({
      key: message.id,
      mediaId: attachment.mediaId,
      url,
      retryable: isRetryable(message),
    });
  }
  return entries;
}

/** Page move clamped to the list; no wrap-around, single entry stays put. */
export function stepIndex(index: number, delta: number, length: number): number {
  if (length <= 0) {
    return 0;
  }
  return Math.min(length - 1, Math.max(0, index + delta));
}
