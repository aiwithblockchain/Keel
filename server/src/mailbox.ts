/**
 * Mailbox Durable Object（实时态骨架）。
 *
 * 权威划分（已批准方案）：**D1 存消息密文与元数据**（`messages`、`seq_counters`），
 * 消息唯一索引 `(sender, id)`（契约 `(from_addr, id)`），`serverSeq` 在 D1 单批内
 * 分配（实现见 `src/messages.ts`）；**DO 只存实时态**：WS 连接与 fanout（推送为
 * 尽力步骤，失败不影响 `202`）。DO 不持久化消息密文，也不承担 TTL 清理（D1 负责）；
 * 补发依赖 S0b 的 WS 帧 / `sync_pull`，S1 不做 HTTP 拉取端点。
 *
 * 调用方式：
 *
 *   const id = env.MAILBOX.idFromName(address); // 地址公开，不作秘密
 *   const stub = env.MAILBOX.get(id);
 *   await stub.notify({ id, serverSeq, receivedAt, request }); // S1 best-effort 唤醒
 *
 * S0b 在此 RPC 上接线 WS 广播与补发；DO 不暴露 HTTP fetch。
 *
 * 术语：JSON/属性用 `serverSeq`，D1 列名用 `server_seq`；收件人的消息集合称
 * 「收件箱」，`idFromName(address)` 的对象称「邮箱 DO」。
 *
 * 口径：docs/tech/requirements.md §2.3.4（去重/顺序）、§2.4.3（发送）、
 * §2.4.4（关系双向一致）、§2.4.5（ack）、§2.4.6（TTL/配额）。
 */
import { DurableObject } from "cloudflare:workers";

import { messageTtlSeconds } from "./config";
import type { Env } from "./config";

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

/**
 * DO 内 SQLite：仅保留实时态（WS 连接/限流热缓存等）。
 *
 * 消息与计数权威都在 D1：`messages`、`seq_counters`。
 * 本骨架不持久化消息密文。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS rate_windows (
  key          TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);
`;

export class Mailbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // DO 单线程 + blockConcurrencyWhile：建表只跑一次，之后读请求才放行。
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(SCHEMA);
    });
  }

  /** 运行时 TTL 秒数（开发短 TTL 由此覆盖）。 */
  get ttlSeconds(): number {
    return messageTtlSeconds(this.env);
  }

  /**
   * RPC 健康检查：供测试与 S1 接线前验证 DO 可实例化、SQLite storage 可用。
   */
  async ping(): Promise<string> {
    return "pong";
  }

  /**
   * S1 best-effort 唤醒：D1 提交后由 Worker 调用一次。
   *
   * S1 不持久化消息、不排队、不重试；WS 广播与离线补发属 S0b，接线时在这里
   * 向已连接的 WS 客户端发送事件。当前仅确认收到。
   */
  async notify(
    event: { id: string; serverSeq: number; receivedAt: number; request: boolean },
  ): Promise<{ accepted: true }> {
    void event;
    return { accepted: true };
  }

  /**
   * TTL 清理已在 D1（messages.expire_at / requests.expires_at）执行。
   *
   * DO 侧 alarm 仅用于实时态（如 WS 在线扇出）；当前无持久待清理项，
   * 保留空实现等待 S0b 接线。
   */
  async alarm(): Promise<void> {
    // TODO(S0b): WS fanout / 重连补发；D1 清理由 Cron + 读时惰性完成。
  }
}
