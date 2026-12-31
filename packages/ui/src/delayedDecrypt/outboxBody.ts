import type { Message, MessageAttachment } from "@keel/contracts";

import type { OutboxItem } from "../sendQueue.ts";
import type { PlaintextCache } from "./plaintextCache.ts";
import type { RevealedBody } from "./types.ts";

/**
 * Build the revealed body for a persisted row from the still-displayed
 * outbox item it came from. Returns null when required media metadata is
 * missing, so callers leave the row sealed instead of guessing.
 */
export function revealedBodyFromOutboxItem(
  item: OutboxItem,
): RevealedBody | null {
  if (item.kind === "text") {
    return {
      kind: "text",
      text: item.text ?? "",
      ...(item.replyTo ? { replyTo: item.replyTo } : {}),
    };
  }
  const source = item.source;
  if (!source || !item.mediaId) {
    return null;
  }
  const attachment: MessageAttachment = {
    attachmentId: item.attachmentId ?? item.id,
    kind: source.kind,
    mime: source.mime,
    plaintextSize: source.sizeBytes,
    mediaId: item.mediaId,
    ...(source.filename !== undefined ? { filename: source.filename } : {}),
    ...(source.durationMs !== undefined
      ? { durationMs: source.durationMs }
      : {}),
    ...(source.width !== undefined ? { width: source.width } : {}),
    ...(source.height !== undefined ? { height: source.height } : {}),
  };
  return {
    kind: "media",
    ...(item.text !== undefined ? { text: item.text } : {}),
    attachments: [attachment],
    ...(item.replyTo ? { replyTo: item.replyTo } : {}),
  };
}

/**
 * Seed a persisted outgoing sealed row from its outbox item so it stays
 * plaintext after `clientId` matching, and alias both ids so
 * `clearMessages(persistedId)` / `clearMessages(clientId)` reach one entry.
 */
export function rememberPersistedOutboxBody(
  cache: Pick<PlaintextCache, "peek" | "remember">,
  peer: string,
  message: Message,
  item: OutboxItem,
): boolean {
  if (
    message.direction !== "out" ||
    !message.sealed ||
    !message.clientId ||
    message.clientId !== item.clientId
  ) {
    return false;
  }
  if (cache.peek(peer, message.id, message.clientId)) {
    return false;
  }
  const body = revealedBodyFromOutboxItem(item);
  if (!body) {
    return false;
  }
  cache.remember(peer, message.id, body, { clientId: message.clientId });
  return true;
}
