/**
 * 统一错误体（对齐 `docs/contract/messaging-v1-draft.md` §2，S0a 冻结 2026-12-09）。
 *
 * 形状（所有非 2xx）：
 *
 *   { "error": { "code": "rate_limited", "message"?, "retryAfterMs"?, "requestId"? } }
 *
 * - code 为冻结的小写蛇形码；`message` 不面向用户、可省略；`retryAfterMs` 仅限流时出现。
 * - 429 必须同时带 `Retry-After` 头（秒）。
 * - 403 默认为 `forbidden`（对方不存在、未知/不允许的关系拒绝等不区分）；仅显式 active block
 *   返回 403 `blocked`（不携带方向/地址/时间戳）。
 * - 冻结稿 §2 码表之外的临时码（如桩阶段 501 `not_implemented`）已清零。
 * - `requestId` 为 UUID v4，同一值回显在响应头 `X-Request-Id`（冻结稿 §2）。
 */

/** 冻结稿 §2 的服务端稳定码。 */
export const FROZEN_ERROR_CODES = [
  "invalid_request",
  "unauthorized",
  "forbidden",
  "blocked",
  "membership_required",
  "not_found",
  "method_not_allowed",
  "conflict",
  "payload_too_large",
  "upgrade_required",
  "rate_limited",
  // 冻结稿 §3：邮箱配额满 → 429 `mailbox_full`（客户端映射 RATE_LIMITED）。
  "mailbox_full",
  "internal",
  "unavailable",
] as const;

/**
 * S6 媒体错误码（media-v3）：不属于消息冻结稿 §2 的码表，单独列出，
 * 避免与 15 个冻结码的对照测试冲突。
 */
export const MEDIA_ERROR_CODES = ["media_expired"] as const;

/**
 * StoreKit 会员错误码（P2）：沿用冻结码表之外的单列，避免改动冻结码清单。
 * - `invalid_transaction`：客户端提交的交易找不到/形状非法（400）。
 * - `membership_conflict`：同一原交易或 appAccountToken 已绑定其他地址（409）。
 * - `appstore_unavailable`：App Store Server API 不可用/配置缺失（503，可重试）。
 */
export const APPSTORE_ERROR_CODES = [
  "invalid_transaction",
  "membership_conflict",
  "appstore_unavailable",
] as const;

export type ServerErrorCode =
  | (typeof FROZEN_ERROR_CODES)[number]
  | (typeof MEDIA_ERROR_CODES)[number]
  | (typeof APPSTORE_ERROR_CODES)[number];

/**
 * WS `error` 帧允许服务端发送的 6 个 IPC 错误码（契约 §9）。
 *
 * 线上 `code` 类型允许全部 24 个；服务端只发这 6 个。
 */
export const WS_SERVER_ERROR_CODES = [
  "AUTH_FAILED",
  "FORBIDDEN",
  "NETWORK",
  "RATE_LIMITED",
  "INTERNAL",
  "INVALID_INPUT",
] as const;

export type WsErrorCode = (typeof WS_SERVER_ERROR_CODES)[number];

/** close reason 上限：123 字节 UTF-8（契约 §9）。 */
export const WS_CLOSE_REASON_MAX_BYTES = 123;

/** 构造 `error` 帧（`v:1`、snake type、camel data）；`message` 不得含敏感信息。 */
export function wsErrorFrame(
  code: WsErrorCode,
  extra: { message?: string; retryAfterMs?: number; requestId?: string } = {},
): import("./ws-frames").WsServerFrame {
  const data: {
    code: WsErrorCode;
    message?: string;
    retryAfterMs?: number;
    requestId?: string;
  } = { code };
  if (extra.message !== undefined) data.message = extra.message;
  if (extra.retryAfterMs !== undefined) data.retryAfterMs = extra.retryAfterMs;
  if (extra.requestId !== undefined) data.requestId = extra.requestId;
  return { v: 1, type: "error", data };
}

/**
 * 构造 close reason。
 *
 * 4429 必须把与 `error.retryAfterMs` 相同的值写入 reason（best-effort 兜底），
 * 且不超过 123 字节；其余关闭码不带原因。
 */
export function wsCloseReason(
  code: WsErrorCode,
  retryAfterMs?: number,
): string | undefined {
  if (code !== "RATE_LIMITED" || retryAfterMs === undefined) {
    return undefined;
  }
  const reason = JSON.stringify({ code, retryAfterMs });
  return new TextEncoder().encode(reason).length <= WS_CLOSE_REASON_MAX_BYTES
    ? reason
    : code;
}

/** 冻结稿 §2 的状态码 → 错误码固定映射（405/426 已随新稿纳入冻结码表）。 */
export const STATUS_TO_ERROR_CODE: Readonly<Record<number, ServerErrorCode>> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  409: "conflict",
  413: "payload_too_large",
  426: "upgrade_required",
  429: "rate_limited",
  500: "internal",
  503: "unavailable",
};

export interface ErrorPayload {
  code: ServerErrorCode;
  message?: string;
  retryAfterMs?: number;
  requestId?: string;
}

export interface ErrorResponseBody {
  error: ErrorPayload;
}

export interface ApiErrorInit {
  status: number;
  code: ServerErrorCode;
  message?: string;
  retryAfterMs?: number;
  requestId?: string;
  headers?: HeadersInit;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: ServerErrorCode;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  private readonly extraHeaders?: HeadersInit;

  constructor(init: ApiErrorInit) {
    super(init.message ?? init.code);
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.retryAfterMs = init.retryAfterMs;
    this.requestId = init.requestId;
    this.extraHeaders = init.headers;
  }

  toBody(requestId: string | undefined = this.requestId): ErrorResponseBody {
    const payload: ErrorPayload = { code: this.code };
    // message/retryAfterMs/requestId 均可选；未提供时省略字段。
    if (this.message !== undefined && this.message !== this.code) {
      payload.message = this.message;
    }
    if (this.retryAfterMs !== undefined) {
      payload.retryAfterMs = this.retryAfterMs;
    }
    if (requestId !== undefined) {
      payload.requestId = requestId;
    }
    return { error: payload };
  }

  toResponse(requestId: string | undefined = this.requestId): Response {
    const headers = new Headers(this.extraHeaders);
    headers.set("content-type", "application/json; charset=utf-8");
    headers.set("cache-control", "no-store");
    if (requestId !== undefined) {
      // 冻结稿 §2：requestId（UUID v4）同时回显在响应头。
      headers.set("x-request-id", requestId);
    }

    if (this.status === 429) {
      // 冻结稿 §2：429 必须带 Retry-After，单位秒，向上取整，至少 1 秒。
      const seconds = Math.max(1, Math.ceil((this.retryAfterMs ?? 1000) / 1000));
      headers.set("retry-after", String(seconds));
    }

    return new Response(JSON.stringify(this.toBody(requestId)), {
      status: this.status,
      headers,
    });
  }
}

/**
 * 将任意抛出的错误归一为统一错误体；未知错误 500 且不泄露细节。
 *
 * `requestId` 由 Worker 入口按请求生成（DRAFT：UUID v4），排障用、不含用户信息。
 */
export function errorResponse(error: unknown, requestId?: string): Response {
  if (error instanceof ApiError) {
    return error.toResponse(requestId);
  }
  // 契约 §7：服务端只记 requestId / 状态码，不记错误文本、请求体或响应体。
  console.error("[keel-server] internal error", requestId ?? "(no request id)");
  return new ApiError({
    status: 500,
    code: "internal",
    message: "Internal server error",
  }).toResponse(requestId);
}

/** 400：请求不合法（字段缺失、JSON 非法、编码错误等）。 */
export function invalidRequest(message = "Invalid request"): ApiError {
  return new ApiError({ status: 400, code: "invalid_request", message });
}

/** 401：token 缺失/过期/无效（细节不对外）。 */
export function unauthorized(): ApiError {
  return new ApiError({ status: 401, code: "unauthorized", message: "Authentication required" });
}

/**
 * 403：通用拒绝（地址不存在、未知/不允许的关系拒绝等），不泄露存在性。
 * active block 专用 `blocked()`；不要用本函数伪装拉黑。
 */
export function forbidden(): ApiError {
  return new ApiError({ status: 403, code: "forbidden", message: "Forbidden" });
}

/**
 * 403：任一方向存在 active block（v13 专属稳定码；不携带方向/地址/时间戳）。
 */
export function blocked(): ApiError {
  return new ApiError({ status: 403, code: "blocked", message: "Blocked" });
}

/** 403：会员能力缺失（媒体等）。 */
export function membershipRequired(): ApiError {
  return new ApiError({
    status: 403,
    code: "membership_required",
    message: "Membership required",
  });
}

/** 400：App Store 交易不存在或形状非法（不泄露细节）。 */
export function invalidTransaction(): ApiError {
  return new ApiError({
    status: 400,
    code: "invalid_transaction",
    message: "Invalid transaction",
  });
}

/** 409：原交易或 appAccountToken 已绑定其他地址。 */
export function membershipConflict(): ApiError {
  return new ApiError({
    status: 409,
    code: "membership_conflict",
    message: "Membership conflict",
  });
}

/** 503：App Store Server API 不可用或服务端未配置；客户端可稍后重试。 */
export function appstoreUnavailable(): ApiError {
  return new ApiError({
    status: 503,
    code: "appstore_unavailable",
    message: "App Store unavailable",
    headers: { "retry-after": "60" },
  });
}

/** 404：未知路由/资源。 */
export function notFound(): ApiError {
  return new ApiError({ status: 404, code: "not_found", message: "Not found" });
}

/**
 * 410：媒体超过 7 天 TTL（或已过期待清理）。
 * 只在签名/下载侧、tombstone 明确为 `expired` 时使用；acked/不存在一律 404。
 */
export function mediaExpired(): ApiError {
  return new ApiError({
    status: 410,
    code: "media_expired",
    message: "Media expired",
  });
}

/**
 * 409：同一 `(from, id)` 的重复发送换了 `to`（冻结稿 §3.1）。
 */
export function conflict(message = "Conflict"): ApiError {
  return new ApiError({ status: 409, code: "conflict", message });
}

/** 405：路径存在但方法不匹配；带 Allow 头。 */
export function methodNotAllowed(allowed: readonly string[]): ApiError {
  const unique = [...new Set(allowed)].sort();
  return new ApiError({
    status: 405,
    code: "method_not_allowed",
    message: `Method not allowed; expected ${unique.join(", ")}`,
    headers: { allow: unique.join(", ") },
  });
}

/** 413：信封/密文超限（冻结稿 §2 `payload_too_large`）。 */
export function payloadTooLarge(): ApiError {
  return new ApiError({
    status: 413,
    code: "payload_too_large",
    message: "Payload too large",
  });
}

/** 426：WS 端点要求 Upgrade: websocket（DRAFT）。 */
export function upgradeRequired(): ApiError {
  return new ApiError({
    status: 426,
    code: "upgrade_required",
    message: "WebSocket upgrade required",
    headers: { upgrade: "websocket" },
  });
}

/** 429：限流/配额；默认 1 秒后重试，并带 `Retry-After` 头。 */
export function rateLimited(
  retryAfterMs = 1000,
  code: ServerErrorCode = "rate_limited",
  message = "Too many requests",
): ApiError {
  return new ApiError({ status: 429, code, message, retryAfterMs });
}

/** 429：邮箱配额满（冻结稿 §3：`mailbox_full`，`Retry-After` 至少 60 秒）。 */
export function mailboxFull(retryAfterMs = 60_000): ApiError {
  return rateLimited(
    Math.max(60_000, retryAfterMs),
    "mailbox_full",
    "Mailbox is full",
  );
}
