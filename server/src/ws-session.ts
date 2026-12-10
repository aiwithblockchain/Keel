/**
 * WS 首帧鉴权与已鉴权帧分发的状态机（契约 §9）。
 *
 * 只依赖注入的 `send/close/resolve`，不直接接触 DO；方便 miniflare 外的单元用例。
 * 关闭口径：
 * - 不可解析 JSON / 二进制 → 直接 4400（不发 error）；
 * - 可解析但语义非法 → `error{INVALID_INPUT}` 再 4400；
 * - 首帧 5s 未到 → 4408（不发 error）；
 * - access 校验失败 → `error{AUTH_FAILED}` 再 4401；
 * - 鉴权后限流 → `error{RATE_LIMITED}` 再 4429，retryAfterMs 同值写入 close reason。
 */
import { WS_ACCESS_GRACE_MS, WS_AUTH_TIMEOUT_MS, WS_RESUME_BATCH_LIMIT } from "./config";
import { wsCloseReason, type WsErrorCode } from "./errors";
import {
  WS_CLOSE,
  authOkFrame,
  encodeServerFrame,
  errorFrame,
  parseClientFrame,
  pongFrame,
  type WsServerFrame,
} from "./ws-frames";

export interface WsAuthContext {
  address: string;
  /** access token 过期时间（毫秒）。 */
  accessExpiresAt: number;
  /** access token 签发时间（毫秒），用于顶号后的旧连接判定。 */
  issuedAt: number;
}

/** 账户+IP 维度限流的失败结果（由 DO 注入）。 */
export interface WsPostAuthFailure {
  code: WsErrorCode;
  retryAfterMs?: number;
  closeCode: number;
  /** false = 只关闭、不发 error 帧（4409 顶号）。默认 true。 */
  sendError?: boolean;
}

export interface WsSessionDeps {
  sendText: (text: string) => void;
  close: (code: number, reason?: string) => void;
  /** 校验首帧里的 access token；失败返回 null。 */
  resolveAccessToken: (token: string) => Promise<WsAuthContext | null>;
  /** 鉴权成功后、回 auth_ok 前的账号+IP 限流检查。 */
  checkPostAuth?: (auth: WsAuthContext) => Promise<WsPostAuthFailure | null>;
  onAuthenticated?: (auth: WsAuthContext) => Promise<boolean | void> | boolean | void;
  onAck?: (ids: string[], auth: WsAuthContext) => Promise<void> | void;
  onResume?: (
    afterSeq: number,
    limit: number,
    auth: WsAuthContext,
  ) => Promise<void> | void;
  onPing?: (at: number, auth: WsAuthContext) => void;
  authTimeoutMs?: number;
  requestId?: string;
  now?: () => number;
}

/** 已鉴权帧处理中可抛出的协议错误（映射为 error 帧 + 关闭码）。 */
export class WsFrameError extends Error {
  constructor(
    readonly code: WsErrorCode,
    readonly closeCode: number,
  ) {
    super(code);
    this.name = "WsFrameError";
  }
}

export type WsSessionPhase = "awaiting_auth" | "authenticated" | "closed";

export class WsSession {
  private phaseValue: WsSessionPhase;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private auth: WsAuthContext | undefined;

  constructor(
    private readonly deps: WsSessionDeps,
    initialAuth?: WsAuthContext,
  ) {
    this.phaseValue = initialAuth === undefined ? "awaiting_auth" : "authenticated";
    this.auth = initialAuth;
  }

  get phase(): WsSessionPhase {
    return this.phaseValue;
  }

  get authenticated(): boolean {
    return this.phaseValue === "authenticated";
  }

  /** 启动首帧 5s 计时；已鉴权（重建）的连接不需要。 */
  start(): void {
    if (this.phaseValue !== "awaiting_auth") return;
    const timeout = this.deps.authTimeoutMs ?? WS_AUTH_TIMEOUT_MS;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.expireAuth();
    }, timeout);
  }

  /** 首帧已到：清除 5s/4408 计时（D1 校验耗时不触发超时）。 */
  firstFrameReceived(): void {
    if (this.phaseValue !== "awaiting_auth") return;
    this.clearTimer();
  }

  /** 5s 超时（也可由 DO alarm 调用）。未鉴权才生效。 */
  expireAuth(): void {
    if (this.phaseValue !== "awaiting_auth") return;
    this.closeDirect(WS_CLOSE.authTimeout);
  }

  /** 处理一条文本帧。 */
  async handleText(raw: string): Promise<void> {
    if (this.phaseValue === "closed") return;
    // 首帧已到即不再按 5s/4408 超时：后续 D1 校验耗时不误杀。
    if (this.phaseValue === "awaiting_auth") this.firstFrameReceived();

    const parsed = parseClientFrame(raw);
    if (!parsed.ok) {
      if (parsed.reason === "unparseable") {
        this.closeDirect(WS_CLOSE.protocolError);
      } else {
        this.fail("INVALID_INPUT", WS_CLOSE.protocolError);
      }
      return;
    }

    const frame = parsed.frame;
    if (this.phaseValue === "awaiting_auth") {
      if (frame.type !== "auth") {
        this.fail("INVALID_INPUT", WS_CLOSE.protocolError);
        return;
      }
      await this.authenticate(frame.data.accessToken);
      return;
    }

    // 已鉴权：不做帧内 re-auth。
    if (frame.type === "auth") {
      this.fail("INVALID_INPUT", WS_CLOSE.protocolError);
      return;
    }
    if (this.accessExpired()) {
      this.fail("AUTH_FAILED", WS_CLOSE.authFailed);
      return;
    }

    try {
      switch (frame.type) {
        case "ping":
          this.deps.onPing?.(this.now(), this.auth!);
          this.send(pongFrame());
          return;
        case "ack":
          await this.deps.onAck?.(frame.data.ids, this.auth!);
          return;
        case "resume":
          await this.deps.onResume?.(
            frame.data.afterSeq,
            Math.min(
              frame.data.limit ?? WS_RESUME_BATCH_LIMIT,
              WS_RESUME_BATCH_LIMIT,
            ),
            this.auth!,
          );
          return;
      }
    } catch (error) {
      if (error instanceof WsFrameError) {
        this.fail(error.code, error.closeCode);
        return;
      }
      this.fail("INTERNAL", WS_CLOSE.internal);
    }
  }

  /** 二进制帧：不可解析，直接 4400（不发 error）。 */
  handleBinary(): void {
    if (this.phaseValue === "closed") return;
    this.closeDirect(WS_CLOSE.protocolError);
  }

  private async authenticate(token: string): Promise<void> {
    let auth: WsAuthContext | null;
    try {
      auth = await this.deps.resolveAccessToken(token);
    } catch {
      // D1/内部异常与「token 无效」区分：异常 → INTERNAL + 4500。
      if (this.isClosed()) return;
      this.fail("INTERNAL", WS_CLOSE.internal);
      return;
    }
    if (this.isClosed()) return;
    if (auth === null) {
      this.fail("AUTH_FAILED", WS_CLOSE.authFailed);
      return;
    }

    if (this.deps.checkPostAuth !== undefined) {
      let failure: WsPostAuthFailure | null = null;
      try {
        failure = await this.deps.checkPostAuth(auth);
      } catch {
        failure = { code: "INTERNAL", closeCode: WS_CLOSE.internal };
      }
      if (this.isClosed()) return;
      if (failure !== null) {
        if (failure.sendError === false) {
          this.closeDirect(failure.closeCode);
        } else {
          this.fail(failure.code, failure.closeCode, failure.retryAfterMs);
        }
        return;
      }
    }

    this.auth = auth;
    this.phaseValue = "authenticated";
    this.clearTimer();

    // 先登记地址（onAuthenticated），登记内再校验顶号 cutoff，最后才回 auth_ok：
    // 既避免 message 帧先于 auth_ok，也关闭「校验后、登记前被顶号」的交错窗口。
    try {
      const registered = await this.deps.onAuthenticated?.(auth);
      if (registered === false) return;
    } catch {
      this.fail("INTERNAL", WS_CLOSE.internal);
      return;
    }
    if (this.isClosed()) return;
    this.send(authOkFrame(auth.accessExpiresAt));
  }

  private isClosed(): boolean {
    return this.phaseValue === "closed";
  }

  private accessExpired(): boolean {
    if (this.auth === undefined) return true;
    return this.now() > this.auth.accessExpiresAt + WS_ACCESS_GRACE_MS;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private send(frame: WsServerFrame): void {
    if (this.phaseValue === "closed") return;
    this.deps.sendText(encodeServerFrame(frame));
  }

  private fail(
    code: WsErrorCode,
    closeCode: number,
    retryAfterMs?: number,
  ): void {
    if (this.phaseValue === "closed") return;
    this.send(
      errorFrame(code, {
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(this.deps.requestId !== undefined
          ? { requestId: this.deps.requestId }
          : {}),
      }),
    );
    this.closeDirect(closeCode, code, retryAfterMs);
  }

  private closeDirect(
    code: number,
    errorCode?: WsErrorCode,
    retryAfterMs?: number,
  ): void {
    if (this.phaseValue === "closed") return;
    this.phaseValue = "closed";
    this.clearTimer();
    const reason =
      errorCode !== undefined ? wsCloseReason(errorCode, retryAfterMs) : undefined;
    this.deps.close(code, reason);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
