import type { CommandError } from "./errors.ts";
import type { MediaTaskPhase, MediaTaskStage } from "./media.ts";
import type { ConnectionError, DeliveryStatus } from "./messaging.ts";
import type { VaultLockReason } from "./vault.ts";

export const UI_EVENTS = {
  pushWake: "push-wake",
  bioInvalidated: "bio-invalidated",
  appLocked: "app-locked",
  softLocked: "soft-locked",
  mediaUploadProgress: "media-upload-progress",
  mediaDownloadProgress: "media-download-progress",
  messageReceived: "message-received",
  requestUpdated: "request-updated",
  receiptUpdated: "receipt-updated",
  relationUpdated: "relation-updated",
  sessionUpdated: "session-updated",
  connectionError: "connection-error",
  wsStatus: "ws-status",
  messagesExpired: "messages-expired",
} as const;

export type UiEventName = (typeof UI_EVENTS)[keyof typeof UI_EVENTS];

export interface PushWakePayload {
  /** Opaque canonical 22-char message id hint for notification taps; absent = refresh only. */
  messageId?: string;
}
export type SoftLockedPayload = Record<string, never>;

export const BIO_INVALIDATED_CODES = ["BIOMETRIC_KEY_INVALIDATED"] as const;

export type BioInvalidatedCode = (typeof BIO_INVALIDATED_CODES)[number];

export interface BioInvalidatedPayload {
  code: BioInvalidatedCode;
}

export interface AppLockedPayload {
  reason: VaultLockReason;
}

export interface MediaUploadProgressPayload {
  taskId: string;
  uploadId: string;
  messageId?: string;
  mediaId?: string;
  phase: MediaTaskPhase;
  stage?: MediaTaskStage;
  uploadedBytes: number;
  totalBytes: number | null;
  error?: CommandError;
}

export interface MediaDownloadProgressPayload {
  taskId: string;
  mediaId: string;
  phase: MediaTaskPhase;
  stage?: MediaTaskStage;
  downloadedBytes: number;
  totalBytes: number | null;
  error?: CommandError;
}

/** New message persisted by core; identifiers only, never plaintext. */
export interface MessageReceivedPayload {
  messageId: string;
  serverSeq: number;
  unreadCount?: number;
}

/**
 * Messages were tombstoned locally after expiry; carries identifiers only,
 * never addresses, plaintext, keys, paths or timestamps.
 */
export interface MessagesExpiredPayload {
  messageIds: string[];
  mediaIds: string[];
}

/** Pending request count changed; UI refetches `request_list`. */
export interface RequestUpdatedPayload {
  pendingCount: number;
}

/** Delivery receipt for an outgoing message; requestor results also arrive here. */
export interface ReceiptUpdatedPayload {
  messageId: string;
  status: DeliveryStatus;
}

/** Block list changed; carries a count only, never an address. */
export interface RelationUpdatedPayload {
  blockedCount: number;
}

/** Login state changed (logout, session replaced, token expiry). */
export interface SessionUpdatedPayload {
  loggedIn: boolean;
  accessExpiresAt?: number;
}

/** The live connection stopped and the client will not auto-reconnect; the session and local data are kept. */
export type ConnectionErrorPayload = ConnectionError;

export const WS_CONNECTION_STATES = ["connected", "disconnected", "stopped"] as const;

export type WsConnectionState = (typeof WS_CONNECTION_STATES)[number];

/**
 * Connection state snapshot for `ws-status` and `SessionStatus.connection`.
 * `attempt`/`retryInMs` are set on `disconnected`, `closeCode` on `stopped`.
 * Carries no URL, token or address.
 */
export interface WsStatusPayload {
  state: WsConnectionState;
  attempt?: number;
  retryInMs?: number;
  closeCode?: number;
}

export interface UiEventPayloads {
  "push-wake": PushWakePayload;
  "bio-invalidated": BioInvalidatedPayload;
  "app-locked": AppLockedPayload;
  "soft-locked": SoftLockedPayload;
  "media-upload-progress": MediaUploadProgressPayload;
  "media-download-progress": MediaDownloadProgressPayload;
  "message-received": MessageReceivedPayload;
  "request-updated": RequestUpdatedPayload;
  "receipt-updated": ReceiptUpdatedPayload;
  "relation-updated": RelationUpdatedPayload;
  "session-updated": SessionUpdatedPayload;
  "connection-error": ConnectionErrorPayload;
  "ws-status": WsStatusPayload;
  "messages-expired": MessagesExpiredPayload;
}
