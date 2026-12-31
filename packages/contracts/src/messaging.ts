// Messaging MVP contract types (frozen at CONTRACT_VERSION 4, S0a).
// Field names are camelCase on the wire; message text is local plaintext.

import type { WsStatusPayload } from "./events.ts";

export type Relation = "none" | "requested" | "accepted" | "rejected" | "blocked";

export type MessageDirection = "in" | "out";

export type MessageStatus = "sending" | "sent" | "delivered" | "expired" | "failed";

/** Failure classification for locally persisted failed rows; IPC only. */
export type MessageFailureKind = "network" | "terminal" | "blocked";

/**
 * Message kind. `"text"` and `"media"` are this client's known kinds; a newer
 * client's inner kind arrives as `{ kind: "unknown", innerKind: N }` so an
 * older client can render an "update the app" row instead of an empty bubble.
 * Only inbound rows carry the unknown form; `message_send` inputs never do.
 */
export type MessageKind = "text" | "media" | { kind: "unknown"; innerKind: number };

/** Narrows to a kind this client can render content for. */
export function isKnownMessageKind(kind: MessageKind): kind is "text" | "media" {
  return kind === "text" || kind === "media";
}

/**
 * One media attachment. The same shape is used by `message_send` (references
 * to already-uploaded objects) and on `Message` (bubble metadata). Content
 * keys, secretstream headers, ciphertext hashes and plaintext never appear
 * here. `mediaId` / `previewMediaId` are the `media_upload` responses;
 * `previewMediaId` is reserved — this client does not produce it.
 */
export interface MessageAttachment {
  attachmentId: string;
  kind: "image" | "voice";
  mime: string;
  plaintextSize: number;
  /** Main object's mediaId; also the inner envelope `obj`. */
  mediaId: string;
  /** Preview object's mediaId (image only). Reserved; this client does not produce it. */
  previewMediaId?: string;
  /** Optional display filename from the decrypted inner `atts[].fn`. */
  filename?: string;
  durationMs?: number;
  width?: number;
  height?: number;
}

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

/** Read-only reachability result; any HTTP response counts as reachable. */
export interface NetworkProbeResponse {
  reachable: boolean;
  /** Debug diagnostics only; never shown in the UI. */
  latencyMs?: number;
}

/** Why the live WS connection stopped without ending the session; close codes stay outside the IPC error codes. */
export interface ConnectionError {
  closeCode: number;
  at: number;
}

export interface SessionStatus {
  address?: string;
  loggedIn: boolean;
  accessExpiresAt?: number;
  refreshExpiresAt?: number;
  /** Set when a terminal connection failure stopped the live stream while the session stayed logged in. */
  connectionError?: ConnectionError;
  /** Latest live-connection state snapshot; the `ws-status` event is the authoritative live signal. */
  connection?: WsStatusPayload;
}

/** `session_login` takes no IPC parameters: core requests the challenge and signs it locally, so challenge id and signature never cross the IPC boundary. */
export type SessionLoginRequest = Record<string, never>;

export interface SessionLogoutResponse {
  loggedOut: boolean;
}

export type MessageSendRequest =
  | {
      to: string;
      /**
       * Caller-generated idempotency key (UUID v4), persisted by core with the
       * message. Re-sending with the same `clientId` returns the existing
       * message instead of enqueueing another one.
       */
      clientId: string;
      kind: "text";
      text: string;
      /** Optional target message id (canonical 22-char base64url) this message replies to. */
      replyTo?: string;
    }
  | {
      to: string;
      clientId: string;
      kind: "media";
      /** Optional caption (same byte cap as text). */
      text?: string;
      /** Non-empty, in display order; media only after the peer accepted. */
      attachments: MessageAttachment[];
      /** Optional target message id (canonical 22-char base64url) this message replies to. */
      replyTo?: string;
    };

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

export interface MessagePeerGetRequest {
  /** Canonical 22-char base64url message id; malformed rejects INVALID_INPUT. */
  messageId: string;
}

export interface MessagePeerGetResponse {
  /** Canonical lowercase peer address; both fields omitted when no live local row matches. */
  address?: string;
  /** Current local relation: accepted opens chat; blocked opens existing blocked notice; requested/rejected/none falls back. */
  relation?: Relation;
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
  /**
   * Core always sends this. Optional in the type so existing text-only mocks
   * and stored fixtures without media remain valid; treat a missing value as
   * `"text"`.
   */
  kind?: MessageKind;
  sentAt: number;
  serverSeq?: number;
  /**
   * Conversation-local monotonic sequence; the `beforeSeq` page cursor.
   * IPC only; absent on the server wire.
   */
  localSeq?: number | null;
  /** Text body; for media messages this is the optional caption. */
  text?: string;
  /** Ordered attachment metadata for media messages; no keys or ciphertext. */
  attachments?: MessageAttachment[];
  /**
   * True when auto-decrypt is off (or its setting could not be read): content
   * fields are omitted and must be obtained through `message_reveal`.
   */
  sealed?: boolean;
  /**
   * Core sets this on inbound placeholder rows whose frame could not be
   * decoded; the UI renders a system row and never exposes content.
   */
  undecodable?: boolean;
  /**
   * Outgoing rows carry the send idempotency key so the UI can match a
   * persisted row to its optimistic bubble. IPC only; absent inbound.
   */
  clientId?: string;
  /**
   * Failure classification for locally persisted failed rows. IPC only; absent
   * on non-failed and legacy rows.
   */
  failureKind?: MessageFailureKind;
  /**
   * Unix epoch milliseconds when the server received this outgoing message,
   * same unit as `sentAt`. IPC only; present only for outgoing rows with
   * status `sent`/`delivered`.
   */
  receivedAt?: number;
  /**
   * Target message id (canonical 22-char base64url) this message replies to.
   * IPC only; present only when decrypted content carried a valid reply ref.
   */
  replyTo?: string;
}

export interface MessageListResponse {
  messages: Message[];
  hasMore: boolean;
}

export interface MessageRevealRequest {
  address: string;
  messageId: string;
}

/** Decrypted content for one message; no read/status/timestamp fields. */
export interface MessageRevealResponse {
  id: string;
  kind: MessageKind;
  text?: string | null;
  attachments?: MessageAttachment[];
  /** Target message id (canonical 22-char base64url) this message replies to, when the inner carries one. */
  replyTo?: string;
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
  /** Peer's nickname from the last message that carried one (kernel-checked). */
  peerNickname?: string;
  /** Effective peer avatar (stored selection, else kernel-derived). Render only. */
  peerAvatarId: number;
  peerAvatarSource: AvatarSource;
  /** Local-only note for this peer; never leaves the device. */
  peerNote?: string;
  /** Local-only pin preference; mutually exclusive with folded. */
  pinned?: boolean;
  /** Local-only fold preference; mutually exclusive with pinned. */
  folded?: boolean;
  /** Local-only manual unread marker. */
  markedUnread?: boolean;
}

export interface ConversationListResponse {
  conversations: ConversationSummary[];
}

export interface ConversationMarkReadResponse {
  address: string;
  unread: number;
}

export interface ConversationPinSetRequest {
  address: string;
  pinned: boolean;
}

export interface ConversationFoldSetRequest {
  address: string;
  folded: boolean;
}

export interface ConversationMarkedUnreadSetRequest {
  address: string;
  markedUnread: boolean;
}

export interface ConversationLocalDeleteRequest {
  address: string;
}

export interface ConversationPreferenceResponse {
  address: string;
  pinned: boolean;
  folded: boolean;
  markedUnread: boolean;
}

export interface ConversationLocalDeleteResponse {
  address: string;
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
  /** Locally decrypted preview of the peer's latest inbound text; filled by core in memory, never persisted and never part of the server wire. Absent when the device holds no such message or auto-decrypt is off. */
  preview?: string | null;
  /** Message id of the row used for `preview`; filled locally by core, never part of the server wire. */
  previewMessageId?: string;
  /** Local spam-filter verdict computed by core from that same preview row. */
  filtered: boolean;
  /** Nickname carried by that inbound message, if any (kernel-checked). */
  peerNickname?: string;
  /** Effective peer avatar, filled locally by core from the peer profile snapshot and derived default; never part of the server wire. */
  peerAvatarId: number;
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
}

export interface BlockListResponse {
  blocks: BlockedAddress[];
}

/** Optional arguments to `block_list`; `localOnly` reads the local cache offline. */
export interface BlockListRequest {
  localOnly?: boolean;
}

/** One page of `GET /v1/relations`; `cursor` is the previous response's `next`, passed back verbatim. */
export interface RelationsSyncRequest {
  cursor?: string;
}

/** `updated` counts local rows whose state actually changed; `next` is present only while more pages remain. */
export interface RelationsSyncResponse {
  updated: number;
  next?: string;
}

/** The timestamp is absent when the address was not blocked. */
export interface BlockRemoveResponse {
  unblockedAt?: number;
}

export interface DirectoryLookupRequest {
  address: string;
}

export interface DirectoryLookupResponse {
  address: string;
  exists: boolean;
  suites: number[];
}

/**
 * Size of the preset avatar pool. The kernel derives default avatars with this
 * fixed modulus and never reads the UI manifest; the UI maps the integer id
 * onto its manifest entries. Expanding the pool beyond this needs a design
 * change (the release gate pins 144).
 */
export const AVATAR_POOL_SIZE = 144;

/** Where a profile's effective avatar id came from. */
export type AvatarSource = "set" | "derived";

export interface ProfileGetRequest {}

/**
 * This device's own profile. `avatarId` is the stored selection (absent when
 * none); `effectiveAvatarId`/`avatarSource` are what the UI should render.
 */
export interface ProfileGetResponse {
  nickname?: string;
  avatarId?: number;
  effectiveAvatarId: number;
  avatarSource: AvatarSource;
  updatedAt?: number;
}

/**
 * Wire shape: an absent key leaves the field unchanged, an explicit `null`
 * clears it. `nickname: ""` is `INVALID_INPUT`; an empty note deletes the row.
 */
export interface ProfileSetRequest {
  nickname?: string | null;
  avatarId?: number | null;
}

export type ProfileSetResponse = ProfileGetResponse;

export interface PeerProfileGetRequest {
  peer: string;
}

export interface PeerProfileGetResponse {
  nickname?: string;
  avatarId?: number;
  effectiveAvatarId: number;
  avatarSource: AvatarSource;
  note?: string;
}

export interface ContactNoteSetRequest {
  peer: string;
  note?: string | null;
}

export interface ContactNoteSetResponse {
  peer: string;
  note?: string;
  updatedAt?: number;
}
