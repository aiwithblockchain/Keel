/**
 * WS 帧编解码与校验（契约 §9，CONTRACT_VERSION = 4）。
 *
 * 文本帧统一形状 `{ v: 1, type, data }`：`type` 为 snake_case，`data` 字段为
 * camelCase。二进制帧不进入本模块（调用方直接 4400，不发 error）。
 *
 * 解析结果区分两类失败（契约 §9 口径）：
 * - `unparseable`：不是合法 JSON（或不是 JSON 对象）→ 直接 4400，不发 error；
 * - `invalid`：可解析但语义非法（`v != 1`、未知 type、字段/类型不合法）→
 *   先发 `error{INVALID_INPUT}` 再 4400。
 */
import { wsErrorFrame, type WsErrorCode } from "./errors";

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

export const WS_REQUEST_CHANGES = ["created", "accepted", "rejected"] as const;
export const WS_RELATION_CHANGES = ["blocked", "unblocked"] as const;

export type WsRequestChange = (typeof WS_REQUEST_CHANGES)[number];
export type WsRelationChange = (typeof WS_RELATION_CHANGES)[number];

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

export interface WsAuthOkData {
  accessExpiresAt: number;
}

export interface WsMessageData {
  messageId: string;
  serverSeq: number;
  envelope: string;
  receivedAt: number;
}

export interface WsReceiptData {
  messageId: string;
  status: "delivered" | "undelivered" | "expired";
}

export interface WsRequestData {
  change: WsRequestChange;
  pendingCount: number;
}

export interface WsRelationData {
  change: WsRelationChange;
  blockedCount: number;
}

export interface WsErrorData {
  code: WsErrorCode;
  message?: string;
  retryAfterMs?: number;
  requestId?: string;
}

export interface WsResumeDoneData {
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

export type ClientFrameParseResult =
  | { ok: true; frame: WsClientFrame }
  | { ok: false; reason: "unparseable" | "invalid" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeUint(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  );
}

/**
 * 解析客户端文本帧。
 *
 * 逐条对应契约 §9：`v` 必须为 1；未知 type 与必填字段/类型错误都归为 `invalid`。
 * 未声明字段忽略（前向兼容）；二进制帧由调用方直接按 `unparseable` 处理。
 */
export function parseClientFrame(raw: string): ClientFrameParseResult {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "unparseable" };
  }
  if (!isRecord(decoded)) {
    // JSON 可解析但不是帧对象（数组/标量）：按语义非法处理，先发 error。
    return { ok: false, reason: "invalid" };
  }
  if (decoded.v !== WS_PROTOCOL_VERSION) {
    return { ok: false, reason: "invalid" };
  }
  const { type, data } = decoded;
  if (typeof type !== "string" || !isRecord(data)) {
    return { ok: false, reason: "invalid" };
  }

  switch (type) {
    case "auth": {
      const accessToken = data.accessToken;
      if (typeof accessToken !== "string" || accessToken === "") {
        return { ok: false, reason: "invalid" };
      }
      return {
        ok: true,
        frame: {
          v: WS_PROTOCOL_VERSION,
          type: "auth",
          data: { accessToken },
        },
      };
    }
    case "ack": {
      const ids = data.ids;
      if (
        !Array.isArray(ids) ||
        ids.some((id) => typeof id !== "string" || id === "")
      ) {
        return { ok: false, reason: "invalid" };
      }
      return {
        ok: true,
        frame: {
          v: WS_PROTOCOL_VERSION,
          type: "ack",
          data: { ids: [...(ids as string[])] },
        },
      };
    }
    case "resume": {
      const afterSeq = data.afterSeq;
      if (!isSafeUint(afterSeq)) {
        return { ok: false, reason: "invalid" };
      }
      let limit: number | undefined;
      if ("limit" in data) {
        if (!isSafeUint(data.limit) || data.limit < 1) {
          return { ok: false, reason: "invalid" };
        }
        limit = data.limit;
      }
      return {
        ok: true,
        frame: {
          v: WS_PROTOCOL_VERSION,
          type: "resume",
          data: limit === undefined ? { afterSeq } : { afterSeq, limit },
        },
      };
    }
    case "ping": {
      // ping 的 data 只要求是对象；未声明字段忽略。
      return {
        ok: true,
        frame: { v: WS_PROTOCOL_VERSION, type: "ping", data: {} },
      };
    }
    default:
      return { ok: false, reason: "invalid" };
  }
}

/** 服务端帧序列化；不做二次校验（构造器保证形状）。 */
export function encodeServerFrame(frame: WsServerFrame): string {
  return JSON.stringify(frame);
}

export function authOkFrame(accessExpiresAt: number): WsServerFrame {
  return { v: WS_PROTOCOL_VERSION, type: "auth_ok", data: { accessExpiresAt } };
}

export function errorFrame(
  code: WsErrorCode,
  extra: { message?: string; retryAfterMs?: number; requestId?: string } = {},
): WsServerFrame {
  return wsErrorFrame(code, extra) as WsServerFrame;
}

export function pongFrame(): WsServerFrame {
  return { v: WS_PROTOCOL_VERSION, type: "pong", data: {} };
}

export function messageFrame(data: WsMessageData): WsServerFrame {
  return { v: WS_PROTOCOL_VERSION, type: "message", data };
}

export function requestFrame(
  change: WsRequestChange,
  pendingCount: number,
): WsServerFrame {
  return {
    v: WS_PROTOCOL_VERSION,
    type: "request",
    data: { change, pendingCount },
  };
}

export function relationFrame(
  change: WsRelationChange,
  blockedCount: number,
): WsServerFrame {
  return {
    v: WS_PROTOCOL_VERSION,
    type: "relation",
    data: { change, blockedCount },
  };
}

export function receiptFrame(
  messageId: string,
  status: WsReceiptData["status"],
): WsServerFrame {
  return {
    v: WS_PROTOCOL_VERSION,
    type: "receipt",
    data: { messageId, status },
  };
}

export function resumeDoneFrame(lastSeq: number, hasMore: boolean): WsServerFrame {
  return {
    v: WS_PROTOCOL_VERSION,
    type: "resume_done",
    data: { lastSeq, hasMore },
  };
}
