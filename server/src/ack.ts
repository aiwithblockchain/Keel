/**
 * `POST /v1/ack`（冻结稿 §1/§3，requirements §2.4.5）。
 *
 * - access 鉴权由路由层完成；请求体 `{ ids: [b64url(16B)] }`；
 * - 只处理收件人为 token 地址、未过期的消息：置 `acked_at` 并清空信封密文；
 * - 幂等：已 ack 的 id 再次提交仍成功；未知 id、他人收件箱 id、已删除/过期 id
 *   一律忽略（200），不出现在 `acked`，不报错、不泄露；
 * - `acked` 返回属于调用者收件箱的 id（去重、保持请求顺序，含已处理）。
 */
import type { AccessContext } from "./auth";
import { base64UrlDecode } from "./encoding";
import { invalidRequest, unauthorized } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { pushReceiptChange } from "./push";
import type { Env } from "./config";
import {
  deliveredReceiptsStatement,
  type ReceiptEntry,
} from "./receipts";

const MESSAGE_ID_BYTES = 16;

/** D1 单语句绑定参数约 100；每条占位符 1 个，另加 2 个固定参数，留出余量。 */
const ACK_BATCH_SIZE = 90;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

/** D1 单语句绑定参数约 100：多行 VALUES 每行 5 个绑定 → 18 行/语句。 */
const ACK_RECEIPT_BATCH_SIZE = 18;

/** 预查已有回执：每对 2 个绑定 → 45 对/语句。 */
const ACK_EXISTING_BATCH_SIZE = 45;

async function assertWritersAllowed(
  env: Env,
  addresses: readonly string[],
): Promise<void> {
  const unique = [...new Set(addresses)];
  for (let index = 0; index < unique.length; index += 40) {
    const batch = unique.slice(index, index + 40);
    const placeholders = batch.map(() => "?").join(", ");
    const row = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM accounts WHERE address IN (${placeholders})) AS account_count,
              EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address IN (${placeholders})
                   AND status IN ('pending', 'running')
              ) AS deleting`,
    )
      .bind(...batch, ...batch)
      .first<{ account_count: number; deleting: number }>();
    if (
      (row?.account_count ?? 0) !== batch.length ||
      (row?.deleting ?? 0) !== 0
    ) {
      throw unauthorized();
    }
  }
}

function receiptKey(sender: string, id: string): string {
  return `${sender}\u0000${id}`;
}

/**
 * 幂等确认 ids（HTTP `/v1/ack` 与 WS `ack` 帧共用）。
 *
 * 只处理收件人为 `address`、未过期的消息；返回属于该收件箱的 id（去重、
 * 保持请求顺序，含已处理）。ids 必须是 base64url 16B，否则抛
 * `invalid_request`（WS 侧映射为 INVALID_INPUT + 4400）。
 *
 * `acked_at` UPDATE 与首次 ack 的 delivered 回执 INSERT 在**同一个 D1 batch**
 * 内执行：任一失败整体回滚，不会出现「已确认但无回执」或反之。
 *
 * 契约 §9：首条请求消息的 `delivered` 只能由对方 accept 时写（与 accept 同批），
 * 不能由收件方 ack 触发；因此仍挂在 `requests.state='requested'` 上的消息照常
 * 置 `acked_at` 并清空 envelope（收件方确实收到了），但不写 delivered 回执。
 * 已 accepted/rejected 的历史 requests 行不参与该排除（只看 state='requested'）。
 *
 * `receipts` 只包含本次调用前尚无账本行的条目，供调用方决定是否推送
 * （accept 已写 delivered 的不会重复推送）。
 */
export async function ackMessageIds(
  env: Env,
  address: string,
  rawIds: readonly string[],
): Promise<{ acked: string[]; receipts: ReceiptEntry[] }> {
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
    if (bytes.length !== MESSAGE_ID_BYTES) {
      throw invalidRequest("ids must be 16-byte base64url strings");
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      ids.push(raw);
    }
  }

  const now = Date.now();
  const acked: string[] = [];
  const ownedSenders = new Set<string>();
  const firstAcks: Array<{ sender: string; id: string }> = [];

  if (ids.length > 0) {
    const ownedIds = new Set<string>();
    for (const batch of chunk(ids, ACK_BATCH_SIZE)) {
      const placeholders = batch.map(() => "?").join(", ");
      // pending_request：该消息仍是未处理的首条请求（sender+id 关联，收件人一致）。
      const owned = await env.DB.prepare(
        `SELECT id, sender, acked_at,
                EXISTS (
                  SELECT 1 FROM requests r
                   WHERE r.from_address = messages.sender
                     AND r.to_address = ?
                     AND r.message_id = messages.id
                     AND r.state = 'requested'
                ) AS pending_request
           FROM messages
          WHERE recipient = ? AND expire_at > ? AND id IN (${placeholders})`,
      )
        .bind(address, address, now, ...batch)
        .all<{
          id: string;
          sender: string;
          acked_at: number | null;
          pending_request: number;
        }>();
      for (const row of owned.results) {
        ownedIds.add(row.id);
        ownedSenders.add(row.sender);
        if (row.acked_at === null && row.pending_request === 0) {
          firstAcks.push({ sender: row.sender, id: row.id });
        }
      }
    }

    for (const id of ids) {
      if (ownedIds.has(id)) acked.push(id);
    }
  }

  if (acked.length === 0) {
    return { acked, receipts: [] };
  }

  // 预查账本：已经有终态（如 accept 写的 delivered）的 id 不再推送。
  const existing = new Set<string>();
  for (const batch of chunk(firstAcks, ACK_EXISTING_BATCH_SIZE)) {
    const conditions = batch
      .map(() => "(sender = ? AND id = ?)")
      .join(" OR ");
    const rows = await env.DB.prepare(
      `SELECT sender, id FROM message_receipts WHERE ${conditions}`,
    )
      .bind(...batch.flatMap((row) => [row.sender, row.id]))
      .all<{ sender: string; id: string }>();
    for (const row of rows.results) {
      existing.add(receiptKey(row.sender, row.id));
    }
  }

  const statements: D1PreparedStatement[] = [];
  for (const batch of chunk(acked, ACK_BATCH_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    statements.push(
      env.DB.prepare(
        `UPDATE messages SET acked_at = ?, envelope = x''
          WHERE recipient = ? AND acked_at IS NULL
            AND id IN (${placeholders})
            AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
            AND NOT EXISTS (
                  SELECT 1 FROM deletion_jobs
                   WHERE address = ? AND status IN ('pending', 'running')
                )`,
      ).bind(now, address, ...batch, address, address),
    );
  }
  for (const batch of chunk(firstAcks, ACK_RECEIPT_BATCH_SIZE)) {
    statements.push(deliveredReceiptsStatement(env, batch, now, address));
  }
  const results = await env.DB.batch(statements);
  const totalChanges = results.reduce(
    (sum, result) => sum + (result.meta.changes ?? 0),
    0,
  );
  if (totalChanges === 0) {
    await assertWritersAllowed(env, [address, ...ownedSenders]);
  }

  const receipts: ReceiptEntry[] = firstAcks
    .filter((row) => !existing.has(receiptKey(row.sender, row.id)))
    .map((row) => ({ sender: row.sender, id: row.id, status: "delivered" }));

  return { acked, receipts };
}

export async function handleAck(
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
  const result = await ackMessageIds(env, auth.address, rawIds as string[]);
  await Promise.all(
    result.receipts.map((receipt) =>
      pushReceiptChange(env, receipt.sender, receipt.id, "delivered"),
    ),
  );
  return jsonResponse({ acked: result.acked });
}
