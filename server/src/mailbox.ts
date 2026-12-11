/**
 * Mailbox Durable Object：WS 连接枢纽 + 推送转发（S1b）。
 *
 * 权威划分：**D1 存消息密文与元数据**（`messages`、`seq_counters`），消息唯一索引
 * `(sender, id)`，`serverSeq` 在 D1 单批内分配；**DO 只存实时态**：WS 连接、
 * 地址登记与帧投递。DO 不持久化消息密文，也不承担 TTL 清理（D1 负责）。
 *
 * 连接键：升级时 Worker 尚不知道地址（access token 只允许放在客户端首帧 `auth`），
 * 因此物理连接统一进入单一枢纽实例（`WS_HUB_NAME`）；首帧鉴权通过后按地址登记，
 * 推送按地址过滤。HTTP `/v1/ws` 前的 IP 限流在 Worker 完成。
 *
 * 负载：单枢纽实例是 MVP 取舍；地址分片方案（预鉴权握手网关 + 按地址连接 DO）
 * 需要额外一跳，留待规模需要时再拆。
 *
 * 术语：JSON/属性用 `serverSeq`，D1 列名用 `server_seq`。
 *
 * 口径：docs/contract/messaging-v1-draft.md §9/§10，requirements §2.3.4/§2.4.3-6。
 */
import { DurableObject } from "cloudflare:workers";

import { ackMessageIds } from "./ack";
import { resolveWsAccessToken } from "./auth";
import {
  RATE_LIMIT_MINUTE_WINDOW_MS,
  WS_ACCESS_GRACE_MS,
  WS_AUTH_RATE_LIMIT,
  WS_AUTH_TIMEOUT_MS,
  WS_HUB_NAME,
  WS_IDLE_TIMEOUT_MS,
  WS_MAX_CONNECTIONS,
  WS_ORDER_BUFFER_LIMIT,
  WS_RESUME_BATCH_BYTES,
  messageTtlSeconds,
} from "./config";
import type { Env } from "./config";
import { base64UrlEncode } from "./encoding";
import { ApiError, upgradeRequired } from "./errors";
import { enforceRateLimit } from "./ratelimit";
import type { MailboxEvent } from "./push";
import { toUint8Array } from "./seal";
import {
  WsFrameError,
  WsSession,
  type WsAuthContext,
  type WsSessionDeps,
} from "./ws-session";
import {
  WS_CLOSE,
  encodeServerFrame,
  errorFrame,
  messageFrame,
  receiptFrame,
  relationFrame,
  requestFrame,
  resumeDoneFrame,
  type WsRelationChange,
  type WsRequestChange,
} from "./ws-frames";

/** 每收件箱待处理上限：10,000 条（requirements §2.4.6）。 */
export const MAILBOX_MAX_MESSAGES = 10_000;

/** 每收件箱待处理上限：256 MiB（requirements §2.4.6，按实际 DO 限额校准）。 */
export const MAILBOX_MAX_BYTES = 256 * 1024 * 1024;

/** 单发件人对单收件人的待处理上限：100 条（requirements §2.4.6）。 */
export const MAX_PENDING_PER_SENDER = 100;

/**
 * `serverSeq` 上限 2^53-1（冻结稿 §3：JSON number 精度）。
 * 超过则失败关闭（500 `internal`），不回绕、不截断。
 */
export const MAX_SERVER_SEQ = Number.MAX_SAFE_INTEGER;

/** 单连接实时态（随 socket 序列化，hibernation 后仍可用）。 */
interface WsAttachment {
  connId: string;
  ip: string;
  connectedAt: number;
  lastPing: number;
  pendingAuth: boolean;
  /** 首帧到达时间；到达后不再按 5s/4408 超时（D1 校验耗时不误杀）。 */
  firstFrameAt?: number;
  address?: string;
  accessExpiresAt?: number;
  /** access token 签发时间，用于顶号后的旧 token 判定。 */
  issuedAt?: number;
  /** 已投递（或已由 resume 覆盖）的最大 serverSeq，用于实时有序投递。 */
  sentSeq?: number;
  /** 建连请求的 requestId，用于过期连接的 error 帧。 */
  requestId?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rate_windows (
  key          TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);
CREATE TABLE IF NOT EXISTS ws_replacements (
  address         TEXT PRIMARY KEY,
  replaced_before INTEGER NOT NULL
);
`;

/** 每个 DO 实例内存中的 WS 会话（hibernation 后按 attachment 重建）。 */
let sessions = new WeakMap<object, WsSession>();

/** resume 期间的实时帧缓冲；只在单个 DO 实例内有效。 */
interface ConnRuntime {
  resuming: boolean;
  buffer: Map<number, string>;
}

let runtimes = new WeakMap<object, ConnRuntime>();

const utf8Encoder = new TextEncoder();

export class Mailbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(SCHEMA);
    });
  }

  get ttlSeconds(): number {
    return messageTtlSeconds(this.env);
  }

  /** RPC 健康检查。 */
  async ping(): Promise<string> {
    return "pong";
  }

  /**
   * S1 best-effort 唤醒入口（由发送路径调用在**地址实例**上）。
   *
   * 转发给枢纽：先投 `message` 帧，若是首条请求再补 `request{created}`。
   * 任何失败都吞掉，不影响已提交的 D1 行与 HTTP 202。
   */
  async notify(event: MailboxEvent): Promise<{ accepted: true }> {
    try {
      const hub = this.hubStub();
      await hub.deliverMessage(event.to, event);
      if (event.request) {
        const row = await this.env.DB.prepare(
          `SELECT COUNT(*) AS count FROM requests
            WHERE to_address = ? AND state = 'requested' AND expires_at > ?`,
        )
          .bind(event.to, Date.now())
          .first<{ count: number }>();
        await hub.deliverRequest(event.to, "created", row?.count ?? 0);
      }
    } catch {
      // best-effort。
    }
    return { accepted: true };
  }

  /** 请求状态变更（地址实例转发到枢纽）。 */
  async pushRequest(
    address: string,
    change: WsRequestChange,
    pendingCount: number,
  ): Promise<void> {
    try {
      await this.hubStub().deliverRequest(address, change, pendingCount);
    } catch {
      // best-effort。
    }
  }

  /** 拉黑状态变更（地址实例转发到枢纽）。 */
  async pushRelation(
    address: string,
    change: WsRelationChange,
    blockedCount: number,
  ): Promise<void> {
    try {
      await this.hubStub().deliverRelation(address, change, blockedCount);
    } catch {
      // best-effort。
    }
  }

  /** 发送方回执（地址实例转发到枢纽）。 */
  async pushReceipt(
    address: string,
    messageId: string,
    status: "delivered" | "undelivered" | "expired",
  ): Promise<void> {
    try {
      await this.hubStub().deliverReceipt(address, messageId, status);
    } catch {
      // best-effort。
    }
  }

  /**
   * 发送方回执批量（同一地址一次 RPC；逐条投递，到达顺序不保证，客户端按
   * messageId 幂等）。单条失败不影响其余。
   */
  async pushReceipts(
    address: string,
    receipts: ReadonlyArray<{
      id: string;
      status: "delivered" | "undelivered" | "expired";
    }>,
  ): Promise<void> {
    let hub: DurableObjectStub<Mailbox>;
    try {
      hub = this.hubStub();
    } catch {
      return;
    }
    for (const receipt of receipts) {
      try {
        await hub.deliverReceipt(address, receipt.id, receipt.status);
      } catch {
        // best-effort。
      }
    }
  }

  /**
   * 新登录：记下「该时刻之前签发的 access token 已失效」，并关闭该地址全部
   * 已鉴权连接（4409，不发 error 帧）。
   *
   * 尚未鉴权的 pending 连接没有地址无法直接定位；它们用旧 token 完成 `auth`
   * 时会因 `issuedAt < replaced_before` 得到 4409（见 createSession.checkPostAuth）。
   */
  async sessionReplaced(address: string, replacedBefore: number): Promise<void> {
    const existing = this.ctx.storage.sql
      .exec<{ replaced_before: number }>(
        "SELECT replaced_before FROM ws_replacements WHERE address = ?",
        address,
      )
      .toArray()[0];
    const cutoff = Math.max(existing?.replaced_before ?? 0, replacedBefore);
    this.ctx.storage.sql.exec(
      `INSERT INTO ws_replacements (address, replaced_before) VALUES (?, ?)
       ON CONFLICT(address) DO UPDATE SET replaced_before = excluded.replaced_before`,
      address,
      cutoff,
    );
    for (const ws of this.addressSockets(address)) {
      this.closeSocket(ws, WS_CLOSE.sessionReplaced);
      sessions.delete(ws);
      runtimes.delete(ws);
    }
  }

  /** 枢纽侧：向某地址的所有已鉴权连接投递 `message` 帧（有序）。 */
  async deliverMessage(address: string, event: MailboxEvent): Promise<void> {
    const text = encodeServerFrame(
      messageFrame({
        messageId: event.id,
        serverSeq: event.serverSeq,
        envelope: event.envelope,
        receivedAt: event.receivedAt,
      }),
    );
    this.sendToAddress(address, text, event.serverSeq);
  }

  /** 枢纽侧：`request{change,pendingCount}`。 */
  async deliverRequest(
    address: string,
    change: WsRequestChange,
    pendingCount: number,
  ): Promise<void> {
    this.sendToAddress(
      address,
      encodeServerFrame(requestFrame(change, pendingCount)),
    );
  }

  /** 枢纽侧：`relation{change,blockedCount}`。 */
  async deliverRelation(
    address: string,
    change: WsRelationChange,
    blockedCount: number,
  ): Promise<void> {
    this.sendToAddress(
      address,
      encodeServerFrame(relationFrame(change, blockedCount)),
    );
  }

  /** 枢纽侧：`receipt{messageId,status}`（只发给发送方，不带 serverSeq）。 */
  async deliverReceipt(
    address: string,
    messageId: string,
    status: "delivered" | "undelivered" | "expired",
  ): Promise<void> {
    this.sendToAddress(address, encodeServerFrame(receiptFrame(messageId, status)));
  }

  /**
   * HTTP 升级入口：建立 hibernation WebSocket，启动首帧 5s 计时。
   *
   * 非 Upgrade 请求由 Worker 先拦（426）；这里兜底同样返回 426。
   */
  async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("upgrade");
    if (upgrade?.toLowerCase() !== "websocket") {
      return upgradeRequired().toResponse();
    }

    const ip = request.headers.get("x-keel-client-ip") ?? "local";
    const requestId = request.headers.get("x-keel-request-id") ?? undefined;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);

    const now = Date.now();
    const attachment: WsAttachment = {
      connId: crypto.randomUUID(),
      ip,
      connectedAt: now,
      lastPing: now,
      pendingAuth: true,
      ...(requestId !== undefined ? { requestId } : {}),
    };
    server.serializeAttachment(attachment);

    const session = this.createSession(server, ip, requestId);
    sessions.set(server, session);
    session.start();
    await this.scheduleAlarm();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const attachment = this.readAttachment(ws);
    let session = sessions.get(ws);
    if (session === undefined) {
      const initialAuth: WsAuthContext | undefined =
        attachment?.address !== undefined &&
        attachment.accessExpiresAt !== undefined &&
        attachment.issuedAt !== undefined
          ? {
              address: attachment.address,
              accessExpiresAt: attachment.accessExpiresAt,
              issuedAt: attachment.issuedAt,
            }
          : undefined;
      session = this.createSession(
        ws,
        attachment?.ip ?? "local",
        attachment?.requestId,
        initialAuth,
      );
      sessions.set(ws, session);
      if (initialAuth === undefined && attachment?.firstFrameAt === undefined) {
        session.start();
      }
    }

    if (attachment !== null && attachment.firstFrameAt === undefined) {
      attachment.firstFrameAt = Date.now();
      ws.serializeAttachment(attachment);
      session.firstFrameReceived();
    }

    if (typeof message !== "string") {
      session.handleBinary();
      return;
    }
    await session.handleText(message);
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    _reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    sessions.delete(ws);
    runtimes.delete(ws);
    // 完成服务端侧关闭，释放平台句柄。
    this.closeSocket(ws, code);
    await this.scheduleAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    sessions.delete(ws);
    runtimes.delete(ws);
    this.closeSocket(ws, WS_CLOSE.internal);
    await this.scheduleAlarm();
  }

  /**
   * 定时兜底：首帧 5s 超时 → 4408；90s 无 ping → 1001。
   *
   * hibernation 后内存计时器丢失，由持久 alarm 接管。
   */
  async alarm(): Promise<void> {
    await this.sweep(Date.now());
  }

  /**
   * 测试/运维入口：按给定时间跑一次清理（等价 alarm 的扫描逻辑）。
   */
  async runMaintenance(now: number = Date.now()): Promise<void> {
    await this.sweep(now);
  }

  /**
   * 测试专用：丢弃内存会话缓存，模拟 hibernation 后的按 attachment 重建。
   */
  async evictSessionsForTest(): Promise<void> {
    sessions = new WeakMap();
    runtimes = new WeakMap();
  }

  private async sweep(now: number): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.readAttachment(ws);
      if (attachment === null) {
        this.closeSocket(ws, WS_CLOSE.protocolError);
        sessions.delete(ws);
        runtimes.delete(ws);
        continue;
      }
      if (attachment.pendingAuth) {
        // 首帧已到：D1 校验在途，不按 5s 超时（见 fix 4）。
        if (attachment.firstFrameAt !== undefined) continue;
        if (now >= attachment.connectedAt + WS_AUTH_TIMEOUT_MS) {
          this.closeSocket(ws, WS_CLOSE.authTimeout);
          sessions.delete(ws);
        }
        continue;
      }
      if (now >= attachment.lastPing + WS_IDLE_TIMEOUT_MS) {
        this.closeSocket(ws, WS_CLOSE.goingAway);
        sessions.delete(ws);
        runtimes.delete(ws);
      }
    }
    await this.scheduleAlarm();
  }

  private createSession(
    ws: WebSocket,
    ip: string,
    requestId: string | undefined,
    initialAuth?: WsAuthContext,
  ): WsSession {
    const deps: WsSessionDeps = {
      sendText: (text) => {
        try {
          ws.send(text);
        } catch {
          // 连接已关闭。
        }
      },
      close: (code, reason) => this.closeSocket(ws, code, reason),
      resolveAccessToken: (token) => resolveWsAccessToken(token, this.env),
      checkPostAuth: async (auth) => {
        // 顶号：旧 token 签发的待鉴权连接在 auth 完成时直接 4409（不发 error）。
        const replaced = this.replacedBefore(auth.address);
        if (replaced !== null && auth.issuedAt < replaced) {
          return {
            code: "AUTH_FAILED",
            closeCode: WS_CLOSE.sessionReplaced,
            sendError: false,
          };
        }
        try {
          await enforceRateLimit(
            this.env,
            "ws_auth",
            `${auth.address}|${ip}`,
            WS_AUTH_RATE_LIMIT,
            RATE_LIMIT_MINUTE_WINDOW_MS,
          );
          return null;
        } catch (error) {
          if (error instanceof ApiError && error.status === 429) {
            return {
              code: "RATE_LIMITED",
              retryAfterMs: error.retryAfterMs ?? 1000,
              closeCode: WS_CLOSE.rateLimited,
            };
          }
          return { code: "INTERNAL", closeCode: WS_CLOSE.internal };
        }
      },
      onAuthenticated: async (auth) => {
        const attachment = this.readAttachment(ws);
        if (attachment !== null) {
          attachment.address = auth.address;
          attachment.accessExpiresAt = auth.accessExpiresAt;
          attachment.issuedAt = auth.issuedAt;
          attachment.pendingAuth = false;
          attachment.lastPing = Date.now();
          attachment.ip = ip;
          ws.serializeAttachment(attachment);
        }
        // 注册后再校验一次顶号 cutoff：关闭「checkPostAuth 之后、登记之前」
        // 发生新登录的交错窗口（此时尚未回 auth_ok）。
        const replaced = this.replacedBefore(auth.address);
        if (replaced !== null && auth.issuedAt < replaced) {
          this.closeSocket(ws, WS_CLOSE.sessionReplaced);
          sessions.delete(ws);
          runtimes.delete(ws);
          return false;
        }
        this.enforceConnectionLimit(auth.address);
        void this.scheduleAlarm().catch(() => {
          // alarm 调度失败不影响鉴权结果。
        });
        return true;
      },
      onAck: async (ids, auth) => {
        let ackResult: Awaited<ReturnType<typeof ackMessageIds>>;
        try {
          ackResult = await ackMessageIds(this.env, auth.address, ids);
        } catch (error) {
          if (error instanceof ApiError && error.status === 400) {
            throw new WsFrameError("INVALID_INPUT", WS_CLOSE.protocolError);
          }
          throw error;
        }
        // 本连接就在枢纽实例内：直接投递，避免 hub → 地址 DO → hub 的 RPC 回环。
        for (const receipt of ackResult.receipts) {
          this.deliverReceiptLocal(receipt.sender, receipt.id, "delivered");
        }
      },
      onResume: async (afterSeq, limit, auth) => {
        await this.handleResume(ws, afterSeq, limit, auth);
      },
      onPing: (at) => {
        const attachment = this.readAttachment(ws);
        if (attachment !== null) {
          attachment.lastPing = at;
          ws.serializeAttachment(attachment);
        }
        void this.scheduleAlarm().catch(() => {
          // alarm 调度失败不影响心跳应答。
        });
      },
      authTimeoutMs: WS_AUTH_TIMEOUT_MS,
      requestId,
    };
    return initialAuth === undefined
      ? new WsSession(deps)
      : new WsSession(deps, initialAuth);
  }

  /**
   * `resume{afterSeq,limit}`：D1 keyset 分页回放 `message` 帧（只回放 message）。
   *
   * - 过滤 `acked_at IS NULL AND expire_at > now`，按 `server_seq` 升序；
   * - 每批 ≤limit 条或 512 KiB（按 base64url 信封串长度计），不把超限下一行算入；
   * - 批末发 `resume_done{lastSeq: next_seq - 1, hasMore}`；
   * - `afterSeq` 不小于上界 → 直接 done{上界,false}；
   * - 回放期间到达的实时帧先缓冲，结束后按 seq 顺序补发（超 256 帧 → 1013）。
   */
  private async handleResume(
    ws: WebSocket,
    afterSeq: number,
    limit: number,
    auth: WsAuthContext,
  ): Promise<void> {
    const runtime = this.runtimeFor(ws);
    if (runtime.resuming) {
      // 客户端应 single-flight；并发 resume 视为协议错误。
      throw new WsFrameError("INVALID_INPUT", WS_CLOSE.protocolError);
    }
    runtime.resuming = true;
    runtime.buffer.clear();

    try {
      const now = Date.now();
      const counter = await this.env.DB.prepare(
        "SELECT next_seq FROM seq_counters WHERE address = ?",
      )
        .bind(auth.address)
        .first<{ next_seq: number }>();
      const upper = counter === null ? 0 : counter.next_seq - 1;

      if (afterSeq >= upper) {
        this.finishResume(ws, upper, false);
        return;
      }

      const rows = await this.env.DB.prepare(
        `SELECT id, server_seq, envelope, received_at FROM messages
          WHERE recipient = ? AND server_seq > ? AND server_seq <= ?
            AND acked_at IS NULL AND expire_at > ?
          ORDER BY server_seq ASC
          LIMIT ?`,
      )
        .bind(auth.address, afterSeq, upper, now, limit)
        .all<{
          id: string;
          server_seq: number;
          envelope: ArrayBuffer | number[];
          received_at: number;
        }>();

      const results = rows.results;
      // 分页游标只看本批实际回放到的行（不能用 sentSeq：上一批已把连接游标
      // 推进到 upper，否则 hasMore 会被误判为 false）。
      let lastSent = afterSeq;
      let bytes = 0;
      let truncated = false;
      let sentCount = 0;
      for (const row of results) {
        const envelope = base64UrlEncode(toUint8Array(row.envelope));
        // 512 KiB 按实际发送帧的 UTF-8 字节计（含字段名/引号等 JSON 开销）。
        const text = encodeServerFrame(
          messageFrame({
            messageId: row.id,
            serverSeq: row.server_seq,
            envelope,
            receivedAt: row.received_at,
          }),
        );
        const size = utf8Encoder.encode(text).byteLength;
        if (
          sentCount > 0 &&
          bytes + size > WS_RESUME_BATCH_BYTES
        ) {
          truncated = true;
          break;
        }
        try {
          ws.send(text);
        } catch {
          return;
        }
        bytes += size;
        sentCount += 1;
        lastSent = Math.max(lastSent, row.server_seq);
      }

      const hasMore =
        truncated || (await this.hasMoreAfter(auth.address, lastSent, upper, now));
      this.finishResume(ws, upper, hasMore);
    } finally {
      runtime.resuming = false;
    }
  }

  /**
   * 回放结束后收尾：把连接游标推进到 `upper`（客户端据 `resume_done.lastSeq`
   * 推进 `lastAppliedSeq`），发 `resume_done`，再补发缓冲中的实时帧。
   *
   * 缓冲里 `seq <= upper` 的帧已被回放覆盖或被过滤（acked/过期），直接丢弃；
   * 大于 `upper` 的帧按序补发，仍有空洞则留在缓冲等待后续实时帧填补。
   */
  private finishResume(
    ws: WebSocket,
    upper: number,
    hasMore: boolean,
  ): void {
    const runtime = this.runtimeFor(ws);
    runtime.resuming = false;
    const attachment = this.readAttachment(ws);
    if (attachment === null) {
      runtime.buffer.clear();
      return;
    }
    // 回放期间 access 可能越过宽限：冲刷缓冲前复查，过期则不投递并丢弃缓冲。
    if (this.attachmentExpired(attachment, Date.now())) {
      runtime.buffer.clear();
      this.expireSocket(ws, attachment);
      return;
    }
    attachment.sentSeq = Math.max(attachment.sentSeq ?? 0, upper);
    ws.serializeAttachment(attachment);
    try {
      ws.send(encodeServerFrame(resumeDoneFrame(upper, hasMore)));
    } catch {
      return;
    }
    const buffered = [...runtime.buffer.entries()].sort((a, b) => a[0] - b[0]);
    runtime.buffer.clear();
    for (const [seq, text] of buffered) {
      const current = this.readAttachment(ws);
      if (current === null) return;
      this.sendOrdered(ws, current, seq, text);
    }
  }

  private async hasMoreAfter(
    address: string,
    lastSent: number,
    upper: number,
    now: number,
  ): Promise<boolean> {
    if (lastSent >= upper) return false;
    const row = await this.env.DB.prepare(
      `SELECT 1 AS found FROM messages
        WHERE recipient = ? AND server_seq > ? AND server_seq <= ?
          AND acked_at IS NULL AND expire_at > ?
        LIMIT 1`,
    )
      .bind(address, lastSent, upper, now)
      .first<{ found: number }>();
    return row !== null;
  }

  /** 每地址最多 3 条连接；超出按最近 ping 关最旧（1001），不拒新。 */
  private enforceConnectionLimit(address: string): void {
    const sockets: Array<{ ws: WebSocket; lastPing: number }> = [];
    for (const ws of this.addressSockets(address)) {
      const attachment = this.readAttachment(ws);
      sockets.push({ ws, lastPing: attachment?.lastPing ?? 0 });
    }
    if (sockets.length <= WS_MAX_CONNECTIONS) return;
    sockets.sort((a, b) => a.lastPing - b.lastPing);
    const excess = sockets.length - WS_MAX_CONNECTIONS;
    for (let index = 0; index < excess; index += 1) {
      const { ws } = sockets[index]!;
      this.closeSocket(ws, WS_CLOSE.goingAway);
      sessions.delete(ws);
      runtimes.delete(ws);
    }
  }

  private addressSockets(address: string): WebSocket[] {
    const sockets: WebSocket[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.readAttachment(ws);
      if (attachment?.address === address && !attachment.pendingAuth) {
        sockets.push(ws);
      }
    }
    return sockets;
  }

  /**
   * 投递状态帧（request/relation/receipt）或 message 帧。
   *
   * 投递前校验连接 `accessExpiresAt + 30s`；过期连接不投递，
   * 先发 `error{AUTH_FAILED}` 再 4401（契约 §9）。
   */
  private sendToAddress(address: string, text: string, seq?: number): void {
    const now = Date.now();
    for (const ws of this.addressSockets(address)) {
      const attachment = this.readAttachment(ws);
      if (attachment === null) continue;
      if (this.attachmentExpired(attachment, now)) {
        this.expireSocket(ws, attachment);
        continue;
      }
      if (seq === undefined) {
        try {
          ws.send(text);
        } catch {
          // 连接已关闭。
        }
        continue;
      }
      this.sendOrdered(ws, attachment, seq, text);
    }
  }

  /** 连接 access 是否已超过宽限（过期连接不得继续收消息）。 */
  private attachmentExpired(attachment: WsAttachment, now: number): boolean {
    return (
      attachment.accessExpiresAt !== undefined &&
      now > attachment.accessExpiresAt + WS_ACCESS_GRACE_MS
    );
  }

  /** 过期连接：先 error{AUTH_FAILED} 再 4401，并清理内存态。 */
  private expireSocket(ws: WebSocket, attachment: WsAttachment): void {
    try {
      ws.send(
        encodeServerFrame(
          errorFrame("AUTH_FAILED", {
            ...(attachment.requestId !== undefined
              ? { requestId: attachment.requestId }
              : {}),
          }),
        ),
      );
    } catch {
      // 已关闭。
    }
    this.closeSocket(ws, WS_CLOSE.authFailed);
    sessions.delete(ws);
    runtimes.delete(ws);
  }

  /**
   * 实时 message 帧按 `serverSeq` 升序投递。
   *
   * - `sentSeq` 未定：第一帧直接投递并以它作为基准；
   * - `seq == sentSeq + 1`：投递并推进，随后补发缓冲中连续的帧；
   * - `seq <= sentSeq`：重复帧，丢弃；
   * - 缺口：缓冲等待填补；缓冲超过 256 帧 → 1013（客户端重连 + resume）。
   */
  private sendOrdered(
    ws: WebSocket,
    attachment: WsAttachment,
    seq: number,
    text: string,
  ): void {
    const runtime = this.runtimeFor(ws);
    if (runtime.resuming) {
      this.bufferFrame(ws, runtime, seq, text);
      return;
    }
    const sent = attachment.sentSeq;
    if (sent !== undefined && seq <= sent) return;
    if (sent === undefined || seq === sent + 1) {
      try {
        ws.send(text);
      } catch {
        // 发送失败即失败关闭：不推进 sentSeq，清缓冲并让客户端重连后 resume 补齐，
        // 避免静默缺口永久卡住（连接保持打开时后续帧只会进缓冲）。
        runtime.buffer.clear();
        sessions.delete(ws);
        runtimes.delete(ws);
        this.closeSocket(ws, WS_CLOSE.tryAgainLater);
        return;
      }
      attachment.sentSeq = seq;
      ws.serializeAttachment(attachment);
      this.drainBuffer(ws, attachment, runtime);
      return;
    }
    this.bufferFrame(ws, runtime, seq, text);
  }

  private bufferFrame(
    ws: WebSocket,
    runtime: ConnRuntime,
    seq: number,
    text: string,
  ): void {
    if (!runtime.buffer.has(seq)) runtime.buffer.set(seq, text);
    if (runtime.buffer.size <= WS_ORDER_BUFFER_LIMIT) return;
    runtime.buffer.clear();
    this.closeSocket(ws, WS_CLOSE.tryAgainLater);
    sessions.delete(ws);
  }

  private drainBuffer(
    ws: WebSocket,
    attachment: WsAttachment,
    runtime: ConnRuntime,
  ): void {
    let next = (attachment.sentSeq ?? 0) + 1;
    while (runtime.buffer.has(next)) {
      const text = runtime.buffer.get(next)!;
      runtime.buffer.delete(next);
      try {
        ws.send(text);
      } catch {
        // 与 sendOrdered 同一语义：发送失败即失败关闭，不推进 sentSeq。
        runtime.buffer.clear();
        sessions.delete(ws);
        runtimes.delete(ws);
        this.closeSocket(ws, WS_CLOSE.tryAgainLater);
        return;
      }
      attachment.sentSeq = next;
      next += 1;
    }
    ws.serializeAttachment(attachment);
  }

  private runtimeFor(ws: WebSocket): ConnRuntime {
    let runtime = runtimes.get(ws);
    if (runtime === undefined) {
      runtime = { resuming: false, buffer: new Map() };
      runtimes.set(ws, runtime);
    }
    return runtime;
  }

  /** 枢纽内直接投递 receipt（ack 处理路径，避免 RPC 回环）。 */
  private deliverReceiptLocal(
    address: string,
    messageId: string,
    status: "delivered" | "undelivered" | "expired",
  ): void {
    this.sendToAddress(address, encodeServerFrame(receiptFrame(messageId, status)));
  }

  private replacedBefore(address: string): number | null {
    const row = this.ctx.storage.sql
      .exec<{ replaced_before: number }>(
        "SELECT replaced_before FROM ws_replacements WHERE address = ?",
        address,
      )
      .toArray()[0];
    return row?.replaced_before ?? null;
  }

  private async scheduleAlarm(): Promise<void> {
    const now = Date.now();
    let deadline: number | undefined;
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.readAttachment(ws);
      if (attachment === null) continue;
      if (attachment.pendingAuth && attachment.firstFrameAt !== undefined) {
        // 首帧已到，等待 D1 校验完成；不排 4408。
        continue;
      }
      const candidate = attachment.pendingAuth
        ? attachment.connectedAt + WS_AUTH_TIMEOUT_MS
        : attachment.lastPing + WS_IDLE_TIMEOUT_MS;
      // 跳过已过期的 deadline，避免 now+1 反复重触发。
      if (candidate <= now) continue;
      deadline = deadline === undefined ? candidate : Math.min(deadline, candidate);
    }
    if (deadline === undefined) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(deadline);
  }

  private readAttachment(ws: WebSocket): WsAttachment | null {
    try {
      const value = ws.deserializeAttachment() as WsAttachment | null;
      return value !== null && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  private closeSocket(ws: WebSocket, code: number, reason?: string): void {
    try {
      if (reason === undefined) ws.close(code);
      else ws.close(code, reason);
    } catch {
      // 已关闭。
    }
  }

  private hubStub(): DurableObjectStub<Mailbox> {
    return this.env.MAILBOX.get(this.env.MAILBOX.idFromName(WS_HUB_NAME));
  }
}
