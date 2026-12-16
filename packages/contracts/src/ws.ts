// WebSocket frame contract (S0b, frozen at CONTRACT_VERSION 4).
// Text frames only; `type` is snake_case, data fields are camelCase.
// Tokens and envelope ciphertext never enter logs.

import type { ErrorCode } from "./errors.ts";
import type { DeliveryStatus } from "./messaging.ts";

export const WS_PROTOCOL_VERSION = 1 as const;

export const WS_CLOSE = {
  normal: 1000,
  goingAway: 1001,
  tryAgainLater: 1013,
  protocolError: 4400,
  authFailed: 4401,
  forbidden: 4403,
  authTimeout: 4408,
  sessionReplaced: 4409,
  rateLimited: 4429,
  internal: 4500,
} as const;

export type WsCloseCode = (typeof WS_CLOSE)[keyof typeof WS_CLOSE];

export const WS_CLOSE_CODES = [
  WS_CLOSE.normal,
  WS_CLOSE.goingAway,
  WS_CLOSE.tryAgainLater,
  WS_CLOSE.protocolError,
  WS_CLOSE.authFailed,
  WS_CLOSE.forbidden,
  WS_CLOSE.authTimeout,
  WS_CLOSE.sessionReplaced,
  WS_CLOSE.rateLimited,
  WS_CLOSE.internal,
] as const;

export const WS_CLIENT_FRAME_TYPES = ["auth", "ack", "resume", "ping"] as const;
export const WS_SERVER_FRAME_TYPES = [
  "auth_ok",
  "message",
  "receipt",
  "request",
  "relation",
  "error",
  "resume_done",
  "pong",
] as const;

/** Server may only send these six; the wire type accepts all 21 error codes. */
export const WS_SERVER_ERROR_CODES = [
  "AUTH_FAILED",
  "FORBIDDEN",
  "NETWORK",
  "RATE_LIMITED",
  "INTERNAL",
  "INVALID_INPUT",
] as const;

export const WS_REQUEST_CHANGES = ["created", "accepted", "rejected"] as const;
export const WS_RELATION_CHANGES = ["blocked", "unblocked"] as const;

export interface WsAuthData {
  accessToken: string;
}

export interface WsAckData {
  ids: string[];
}

export interface WsResumeData {
  afterSeq: number;
  limit?: number;
}

export type WsEmpty = Record<string, never>;

/** Server confirms authentication; no address or token is echoed. */
export interface WsAuthOkData {
  accessExpiresAt: number;
}

export interface WsMessageData {
  messageId: string;
  serverSeq: number;
  /** Outer envelope ciphertext (base64url), never logged. */
  envelope: string;
  receivedAt: number;
}

/** Best-effort delivery receipt; missed receipts are recovered via `POST /v1/messages/status` only; `message_list`/`sync_pull` cover inbound content only. */
export interface WsReceiptData {
  messageId: string;
  status: DeliveryStatus;
}

export type WsRequestChange = (typeof WS_REQUEST_CHANGES)[number];

export interface WsRequestData {
  change: WsRequestChange;
  pendingCount: number;
}

export type WsRelationChange = (typeof WS_RELATION_CHANGES)[number];

export interface WsRelationData {
  change: WsRelationChange;
  blockedCount: number;
}

/** Error frame; `code` reuses the 21 IPC error codes. `message` must not contain tokens, addresses or plaintext; clients log `code` only. */
export interface WsErrorData {
  code: ErrorCode;
  message?: string;
  retryAfterMs?: number;
  requestId?: string;
}

export interface WsResumeDoneData {
  /** Highest message sequence scanned; `receipt` frames are not replayed. */
  lastSeq: number;
  hasMore: boolean;
}

export type WsClientFrame =
  | { v: typeof WS_PROTOCOL_VERSION; type: "auth"; data: WsAuthData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "ack"; data: WsAckData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "resume"; data: WsResumeData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "ping"; data: WsEmpty };

export type WsServerFrame =
  | { v: typeof WS_PROTOCOL_VERSION; type: "auth_ok"; data: WsAuthOkData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "message"; data: WsMessageData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "receipt"; data: WsReceiptData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "request"; data: WsRequestData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "relation"; data: WsRelationData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "error"; data: WsErrorData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "resume_done"; data: WsResumeDoneData }
  | { v: typeof WS_PROTOCOL_VERSION; type: "pong"; data: WsEmpty };
