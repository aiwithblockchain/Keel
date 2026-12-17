/**
 * Pure store for `messages-expired` UI events.
 *
 * The kernel sends tombstone identifiers only, sometimes split across several
 * events when a batch has many media ids. The store keeps a running set of
 * every id already consumed so duplicate ids (within one event or across
 * split events) are dropped, while each event that still carries a fresh id
 * is delivered to subscribers synchronously, in arrival order. Consumers use
 * the cumulative snapshot to filter in-flight reads and downloads.
 */

export interface MessageExpiryEvent {
  messageIds: string[];
  mediaIds: string[];
}

export interface MessageExpirySnapshot {
  readonly messageIds: ReadonlySet<string>;
  readonly mediaIds: ReadonlySet<string>;
  readonly version: number;
}

export type MessageExpiryListener = (event: MessageExpiryEvent) => void;

export interface MessageExpiryStore {
  /** Records a payload; returns the fresh event or null when ignored/duplicate. */
  record(payload: unknown): MessageExpiryEvent | null;
  /** Subscribes to fresh events; each event is delivered once, in order. */
  subscribe(listener: MessageExpiryListener): () => void;
  /** Latest cumulative expired-id snapshot (stable until the next change). */
  getSnapshot(): MessageExpirySnapshot;
  isMessageExpired(messageId: string): boolean;
  isMediaExpired(mediaId: string): boolean;
  reset(): void;
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      continue;
    }
    if (seen.has(item)) {
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function idList(value: unknown): string[] {
  return uniqueStrings(value);
}

export function createMessageExpiryStore(): MessageExpiryStore {
  const expiredMessages = new Set<string>();
  const expiredMedia = new Set<string>();
  const listeners = new Set<MessageExpiryListener>();
  let version = 0;
  let snapshot: MessageExpirySnapshot = {
    messageIds: new Set(),
    mediaIds: new Set(),
    version,
  };

  function publish(): void {
    version += 1;
    snapshot = {
      messageIds: new Set(expiredMessages),
      mediaIds: new Set(expiredMedia),
      version,
    };
  }

  return {
    record(payload) {
      if (typeof payload !== "object" || payload === null) {
        return null;
      }
      const raw = payload as { messageIds?: unknown; mediaIds?: unknown };
      // A payload without any usable message id is malformed; media ids alone
      // never trigger a list refresh or download cleanup.
      const messageIds = idList(raw.messageIds);
      if (messageIds.length === 0) {
        return null;
      }
      const mediaIds = idList(raw.mediaIds);
      const freshMessages = messageIds.filter((id) => !expiredMessages.has(id));
      const freshMedia = mediaIds.filter((id) => !expiredMedia.has(id));
      if (freshMessages.length === 0 && freshMedia.length === 0) {
        return null;
      }
      for (const id of freshMessages) {
        expiredMessages.add(id);
      }
      for (const id of freshMedia) {
        expiredMedia.add(id);
      }
      publish();
      const event: MessageExpiryEvent = {
        messageIds: freshMessages,
        mediaIds: freshMedia,
      };
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // One consumer must not stop delivery to the other screens.
        }
      }
      return event;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    isMessageExpired(messageId) {
      return expiredMessages.has(messageId);
    },
    isMediaExpired(mediaId) {
      return expiredMedia.has(mediaId);
    },
    reset() {
      if (expiredMessages.size === 0 && expiredMedia.size === 0) {
        return;
      }
      expiredMessages.clear();
      expiredMedia.clear();
      publish();
    },
  };
}

/** Shared across page mounts: expiry is a session-wide fact until logout. */
export const messageExpiry = createMessageExpiryStore();

/** Convenience for event subscriptions: record a raw payload into the store. */
export function recordMessagesExpired(
  payload: unknown,
): MessageExpiryEvent | null {
  return messageExpiry.record(payload);
}
