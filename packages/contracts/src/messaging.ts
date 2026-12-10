// Messaging MVP contract types (CONTRACT_VERSION 4, S0a).
// Field names are camelCase on the wire; message text is local plaintext.

export type Relation = "none" | "requested" | "accepted" | "rejected" | "blocked";

export type MessageDirection = "in" | "out";

export type MessageStatus = "sending" | "sent" | "delivered" | "expired" | "failed";

export type MessageKind = "text";

/** Server-authoritative delivery state; WS receipt and `messages/status` use it. */
export const DELIVERY_STATUSES = ["delivered", "undelivered", "expired"] as const;

export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** Fixed mapping; never infer backwards. `undelivered` shows a generic "not delivered". */
export function deliveryStatusToMessageStatus(status: DeliveryStatus): MessageStatus {
  switch (status) {
    case "delivered":
      return "delivered";
    case "undelivered":
      return "failed";
    case "expired":
      return "expired";
  }
}

export interface MessageStatusRequest {
  /** At most 200 ids per request. */
  ids: string[];
}

export interface MessageStatusEntry {
  id: string;
  status: DeliveryStatus;
}

/** Only messages sent by the caller are returned; other ids are omitted. */
export interface MessageStatusResponse {
  statuses: MessageStatusEntry[];
}

export interface NetworkEnableResponse {
  enabled: boolean;
}

export interface SessionStatus {
  address?: string;
  loggedIn: boolean;
  accessExpiresAt?: number;
  refreshExpiresAt?: number;
}

/** `session_login` takes no IPC parameters: core requests the challenge and signs it locally, so challenge id and signature never cross the IPC boundary. */
export type SessionLoginRequest = Record<string, never>;

export interface SessionLogoutResponse {
  loggedOut: boolean;
}

export interface MessageSendRequest {
  to: string;
  /**
   * Caller-generated idempotency key (UUID v4), persisted by core with the
   * message. Re-sending with the same `clientId` returns the existing message
   * instead of enqueueing another one.
   */
  clientId: string;
  kind: MessageKind;
  text: string;
}

export interface MessageSendResponse {
  id: string;
  status: MessageStatus;
  sentAt?: number;
}

export interface MessageRetryRequest {
  id: string;
}

export interface MessageRetryResponse {
  id: string;
  status: MessageStatus;
}

export interface MessageAckRequest {
  ids: string[];
}

export interface MessageAckResponse {
  acked: string[];
}

export interface MessageListRequest {
  address: string;
  beforeSeq?: number;
  limit: number;
}

export interface Message {
  id: string;
  address: string;
  direction: MessageDirection;
  status: MessageStatus;
  sentAt: number;
  serverSeq?: number;
  /**
   * Conversation-local monotonic sequence; the `beforeSeq` page cursor.
   * IPC only; absent on the server wire.
   */
  localSeq?: number | null;
  /** Local decrypted text; never logged or persisted in plaintext. */
  text?: string;
}

export interface MessageListResponse {
  messages: Message[];
  hasMore: boolean;
}

export interface ConversationSummary {
  address: string;
  unread: number;
  lastMessageAt?: number;
  relation: Relation;
  /** Local decrypted snippet; never logged or persisted in plaintext. */
  lastPreview?: string;
  /** Status of the newest message, so the row can show expired/failed. */
  lastMessageStatus?: MessageStatus;
}

export interface ConversationListResponse {
  conversations: ConversationSummary[];
}

export interface ConversationMarkReadResponse {
  address: string;
  unread: number;
}

export interface SyncPullRequest {
  cursor?: string;
  limit?: number;
}

/** One incremental change; final field set is frozen in S0b. */
export interface SyncChange {
  address: string;
  serverSeq: number;
  id: string;
}

export interface SyncPullResponse {
  changes: SyncChange[];
  nextCursor: string;
  resync: boolean;
}

export interface MessageRequest {
  id: string;
  peer: string;
  receivedAt: number;
  /** Locally decrypted preview of the peer's latest inbound text; filled by core in memory, never persisted and never part of the server wire. Absent when the device holds no such message. */
  preview?: string | null;
}

export interface RequestListResponse {
  requests: MessageRequest[];
}

export interface RequestAcceptRequest {
  peer: string;
}

export interface RequestRejectRequest {
  peer: string;
}

export interface RequestRejectResponse {
  blockedAt: number;
}

export interface BlockRequest {
  address: string;
}

export interface BlockedAddress {
  address: string;
  blockedAt: number;
  cooldownUntil?: number;
}

export interface BlockListResponse {
  blocks: BlockedAddress[];
}

/** Both timestamps are absent when the address was not blocked. */
export interface BlockRemoveResponse {
  unblockedAt?: number;
  cooldownUntil?: number;
}

export interface DirectoryLookupRequest {
  address: string;
}

export interface DirectoryLookupResponse {
  address: string;
  exists: boolean;
  suites: number[];
}
