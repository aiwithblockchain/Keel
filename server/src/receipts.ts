/**
 * 发送方回执账本（S1b 阶段 4，契约 §9/§10）。
 *
 * - 终态先到先定：`INSERT ... ON CONFLICT(sender,id) DO NOTHING`，已写入的状态不再变化；
 * - `retain_until >= updated_at + 7d`；账本是 `POST /v1/messages/status` 的唯一来源；
 * - 写入时机：accept=delivered、reject=undelivered、TTL 删行前=expired、ack=delivered。
 */
import type { AccessContext } from "./auth";
import { base64UrlDecode } from "./encoding";
import { invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import type { Env } from "./config";

export type DeliveryStatus = "delivered" | "undelivered" | "expired";

/** 账本至少保留 7 天（契约 §10）。 */
export const RECEIPT_RETAIN_MS = 7 * 24 * 60 * 60 * 1000;

/** D1 单语句绑定上限约 100；批量写/查按 90 分块。 */
const RECEIPT_BATCH_SIZE = 90;

/** 写行原子守卫：actor 账号存在且无 active（pending/running）删除任务。 */
const ACTOR_WRITE_GUARD = `EXISTS (SELECT 1 FROM accounts WHERE address = ?)
  AND NOT EXISTS (
    SELECT 1 FROM deletion_jobs
     WHERE address = ? AND status IN ('pending', 'running')
  )`;

/** 单次 status 查询的 id 上限（契约 §1：≤200）。 */
export const STATUS_MAX_IDS = 200;

export function receiptStatement(
  env: Env,
  sender: string,
  id: string,
  status: DeliveryStatus,
  now: number,
  guardAddress: string,
  acceptance?: { from: string; to: string; acceptedAt: number },
): D1PreparedStatement {
  const acceptedGuard =
    acceptance === undefined
      ? ""
      : `AND EXISTS (
           SELECT 1 FROM requests r
            WHERE r.from_address = ? AND r.to_address = ?
              AND r.state = 'accepted' AND r.accepted_at = ?
         )`;
  const bindings: unknown[] = [
    sender,
    id,
    status,
    now,
    now + RECEIPT_RETAIN_MS,
    guardAddress,
    guardAddress,
    sender,
    sender,
  ];
  if (acceptance !== undefined) {
    bindings.push(acceptance.from, acceptance.to, acceptance.acceptedAt);
  }
  return env.DB.prepare(
    `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT ?, ?, ?, ?, ?
      WHERE ${ACTOR_WRITE_GUARD}
        AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
        AND NOT EXISTS (
              SELECT 1 FROM deletion_jobs
               WHERE address = ? AND status IN ('pending', 'running')
            )
        ${acceptedGuard}
     ON CONFLICT(sender, id) DO NOTHING`,
  ).bind(...bindings);
}

export interface ReceiptEntry {
  sender: string;
  id: string;
  status: DeliveryStatus;
}

/**
 * 首次 ack 的 delivered 回执 VALUES 片段（每行 5 个绑定；调用方按 ≤18 行分块，
 * 与 acked_at UPDATE 放进同一个 D1 batch，任一失败整体回滚）。
 */
export function deliveredReceiptsStatement(
  env: Env,
  entries: ReadonlyArray<{ sender: string; id: string }>,
  now: number,
  guardAddress: string,
): D1PreparedStatement {
  const values = entries.map(() => "(?, ?)").join(", ");
  return env.DB.prepare(
    `WITH v(sender, id) AS (VALUES ${values})
     INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT v.sender, v.id, 'delivered', ?, ?
       FROM v
      WHERE ${ACTOR_WRITE_GUARD}
        AND EXISTS (SELECT 1 FROM accounts a WHERE a.address = v.sender)
        AND NOT EXISTS (
              SELECT 1 FROM deletion_jobs d
               WHERE d.address = v.sender
                 AND d.status IN ('pending', 'running')
            )
     ON CONFLICT(sender, id) DO NOTHING`,
  ).bind(
    ...entries.flatMap((entry) => [entry.sender, entry.id]),
    now,
    now + RECEIPT_RETAIN_MS,
    guardAddress,
    guardAddress,
  );
}

/**
 * 单条 `expired` 回执（惰性过期路径），带 `RETURNING`：只有本次真正插入
 * （此前无任何终态）时才返回行，调用方据此决定是否向发送方推 `receipt`。
 */
export function expiredReceiptStatement(
  env: Env,
  sender: string,
  id: string,
  now: number,
  guardAddress: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT ?, ?, 'expired', ?, ?
      WHERE ${ACTOR_WRITE_GUARD}
        AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
        AND NOT EXISTS (
              SELECT 1 FROM deletion_jobs
               WHERE address = ? AND status IN ('pending', 'running')
            )
     ON CONFLICT(sender, id) DO NOTHING
     RETURNING sender, id`,
  ).bind(
    sender,
    id,
    now,
    now + RECEIPT_RETAIN_MS,
    guardAddress,
    guardAddress,
    sender,
    sender,
  );
}

/**
 * TTL：删除过期消息前，把未终态的消息写成 expired（同批/紧邻执行，DO NOTHING 保序）。
 * `RETURNING` 只回本次真正插入的行，供 Cron 批量推送 `expired` 用。
 */
export function expiredMessagesReceiptsStatement(
  env: Env,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT messages.sender, messages.id, 'expired', ?, ?
       FROM messages
      WHERE messages.expire_at <= ?
        AND EXISTS (SELECT 1 FROM accounts a WHERE a.address = messages.sender)
        AND EXISTS (SELECT 1 FROM accounts r WHERE r.address = messages.recipient)
        AND NOT EXISTS (
          SELECT 1 FROM deletion_jobs d
           WHERE d.address IN (messages.sender, messages.recipient)
             AND d.status IN ('pending', 'running')
        )
     ON CONFLICT(sender, id) DO NOTHING
     RETURNING sender, id`,
  ).bind(now, now + RECEIPT_RETAIN_MS, now);
}

/** 过期未处理请求：删消息前同样写 expired（`RETURNING` 同前）。 */
export function expiredRequestsReceiptsStatement(
  env: Env,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT m.sender, m.id, 'expired', ?, ?
       FROM messages m
       JOIN requests r
         ON r.from_address = m.sender
        AND r.to_address = m.recipient
        AND r.message_id = m.id
      WHERE r.state = 'requested' AND r.expires_at <= ?
        AND EXISTS (SELECT 1 FROM accounts a WHERE a.address = m.sender)
        AND EXISTS (SELECT 1 FROM accounts rc WHERE rc.address = m.recipient)
        AND NOT EXISTS (
          SELECT 1 FROM deletion_jobs d
           WHERE d.address IN (m.sender, m.recipient)
             AND d.status IN ('pending', 'running')
        )
     ON CONFLICT(sender, id) DO NOTHING
     RETURNING sender, id`,
  ).bind(now, now + RECEIPT_RETAIN_MS, now);
}

/**
 * 某一对关系重置（block 删除双向待处理请求消息）时，为将被删除的待处理消息写
 * 幂等中性 `undelivered` 回执（历史函数名保留；不再写 expired）。
 * `RETURNING sender, id` 只返回本次真正插入的行，调用方据此向对应 sender 推送；
 * 已 delivered/终态不覆盖，重复清理不重复返回/推送。
 */
export function expiredPendingPairReceiptsStatement(
  env: Env,
  a: string,
  b: string,
  now: number,
  guardAddress: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT m.sender, m.id, 'undelivered', ?, ?
       FROM messages m
       JOIN requests r
         ON r.state = 'requested'
        AND r.from_address = m.sender
        AND r.message_id = m.id
      WHERE ((r.from_address = ? AND r.to_address = ?)
          OR (r.from_address = ? AND r.to_address = ?))
        AND ${ACTOR_WRITE_GUARD}
        AND EXISTS (SELECT 1 FROM accounts a WHERE a.address = m.sender)
        AND EXISTS (SELECT 1 FROM accounts rc WHERE rc.address = m.recipient)
        AND NOT EXISTS (
              SELECT 1 FROM deletion_jobs d
               WHERE d.status IN ('pending', 'running')
                 AND d.address IN (m.sender, m.recipient)
            )
     ON CONFLICT(sender, id) DO NOTHING
     RETURNING sender, id`,
  ).bind(
    now,
    now + RECEIPT_RETAIN_MS,
    a,
    b,
    b,
    a,
    guardAddress,
    guardAddress,
  );
}

/**
 * `POST /v1/messages/status`（契约 §1/§10）。
 *
 * body `{ ids: [b64url(16B)] }`，≤200；只查调用方作为 sender 的账本，
 * 命中按请求顺序返回，未命中/他人的 id 忽略不回。
 */
export async function handleMessageStatus(
  request: Request,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const body = await parseJsonObject(request);
  assertOnlyKeys(body, ["ids"]);
  const rawIds = body.ids;
  if (!Array.isArray(rawIds)) {
    throw invalidRequest("ids must be an array");
  }
  if (rawIds.length > STATUS_MAX_IDS) {
    throw invalidRequest(`ids must contain at most ${STATUS_MAX_IDS} entries`);
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawIds) {
    if (typeof raw !== "string" || raw === "") {
      throw invalidRequest("ids must contain base64url strings");
    }
    let bytes: Uint8Array;
    try {
      bytes = base64UrlDecode(raw);
    } catch {
      throw invalidRequest("ids must be base64url without padding");
    }
    if (bytes.length !== 16) {
      throw invalidRequest("ids must be 16-byte base64url strings");
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      ids.push(raw);
    }
  }

  const statusById = new Map<string, DeliveryStatus>();
  for (let offset = 0; offset < ids.length; offset += RECEIPT_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + RECEIPT_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await env.DB.prepare(
      `SELECT id, status FROM message_receipts
        WHERE sender = ? AND id IN (${placeholders})`,
    )
      .bind(auth.address, ...batch)
      .all<{ id: string; status: DeliveryStatus }>();
    for (const row of rows.results) {
      statusById.set(row.id, row.status);
    }
  }

  return jsonResponse({
    statuses: ids
      .filter((id) => statusById.has(id))
      .map((id) => ({ id, status: statusById.get(id)! })),
  });
}
