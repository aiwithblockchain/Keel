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
import { invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import type { Env } from "./config";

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

  if (ids.length > 0) {
    const ownedIds = new Set<string>();
    for (const batch of chunk(ids, ACK_BATCH_SIZE)) {
      const placeholders = batch.map(() => "?").join(", ");
      const owned = await env.DB.prepare(
        `SELECT id FROM messages
          WHERE recipient = ? AND expire_at > ? AND id IN (${placeholders})`,
      )
        .bind(auth.address, now, ...batch)
        .all<{ id: string }>();
      for (const row of owned.results) ownedIds.add(row.id);
    }

    for (const id of ids) {
      if (ownedIds.has(id)) acked.push(id);
    }

    if (acked.length > 0) {
      await env.DB.batch(
        chunk(acked, ACK_BATCH_SIZE).map((batch) => {
          const placeholders = batch.map(() => "?").join(", ");
          return env.DB.prepare(
            `UPDATE messages SET acked_at = ?, envelope = x''
              WHERE recipient = ? AND acked_at IS NULL
                AND id IN (${placeholders})`,
          ).bind(now, auth.address, ...batch);
        }),
      );
    }
  }

  return jsonResponse({ acked });
}
