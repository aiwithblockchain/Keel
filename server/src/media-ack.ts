/**
 * S6 阶段 C：`POST /v1/media/ack`（media-v3 §4.4）。
 *
 * body `{ids:[mediaId...]}`（≤200，90/批）。只允许 `media_objects` 的 owner 或
 * recipient；其他调用按「不存在」静默忽略（不进 `acked`、不报 403，不泄露存在性）。
 *
 * 事务（单批）：写 tombstone（state='acked'，expires_at=原 TTL，`DO NOTHING`
 * 保留已有终态——已 expired 的不改回 acked）+ 删 `media_objects` 行；
 * 之后 R2 `delete("m/"+id)` best-effort（失败由 cron/生命周期兜底）。
 * 幂等：重复 ack 不报错、不再删；`acked` 只回本次真正命中的行（重复调用为 `[]`），
 * 避免对第三方泄露「该 id 是否存在/已 ack」。已 expired 的 id 跳过、不改终态。
 */
import type { AccessContext } from "./auth";
import type { Env } from "./config";
import { base64UrlDecode } from "./encoding";
import { invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";

const MEDIA_ID_BYTES = 32;
const ACK_MAX_IDS = 200;
/** D1 绑定上限约 100：delete 每 id 1 个 + 2 个固定参数 → 90/批。 */
const ACK_BATCH_SIZE = 90;
/** tombstone 多行 VALUES 每行 4 个绑定（state 为字面量）→ 20 行/语句，取 18 留余量。 */
const TOMBSTONE_BATCH_SIZE = 18;

interface AckRow {
  media_id: string;
  expires_at: number;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

export async function handleMediaAck(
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
  if (rawIds.length > ACK_MAX_IDS) {
    throw invalidRequest(`ids must contain at most ${ACK_MAX_IDS} entries`);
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
    if (bytes.length !== MEDIA_ID_BYTES) {
      throw invalidRequest("ids must be 32-byte base64url strings");
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      ids.push(raw);
    }
  }

  const now = Date.now();
  const candidates: AckRow[] = [];
  for (const batch of chunk(ids, ACK_BATCH_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await env.DB.prepare(
      `SELECT media_id, expires_at FROM media_objects
        WHERE media_id IN (${placeholders})
          AND (owner = ? OR recipient = ?)
          AND state <> 'expired'
          AND expires_at > ?`,
    )
      .bind(...batch, auth.address, auth.address, now)
      .all<AckRow>();
    candidates.push(...rows.results);
  }

  // 已有终态：expired 不回退为 acked（跳过、不动），acked 供幂等返回。
  const terminal = new Map<string, string>();
  for (const batch of chunk(ids, ACK_BATCH_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await env.DB.prepare(
      `SELECT media_id, state FROM media_tombstones
        WHERE media_id IN (${placeholders})`,
    )
      .bind(...batch)
      .all<{ media_id: string; state: string }>();
    for (const row of rows.results) {
      terminal.set(row.media_id, row.state);
    }
  }
  const owned = candidates.filter(
    (row) => terminal.get(row.media_id) !== "expired",
  );

  if (owned.length > 0) {
    const statements: D1PreparedStatement[] = [];
    for (const batch of chunk(owned, TOMBSTONE_BATCH_SIZE)) {
      const values = batch.map(() => "(?, 'acked', ?, ?, ?)").join(", ");
      statements.push(
        env.DB.prepare(
          `INSERT INTO media_tombstones
             (media_id, state, acked_at, expires_at, updated_at)
           VALUES ${values}
           ON CONFLICT(media_id) DO NOTHING`,
        ).bind(...batch.flatMap((row) => [row.media_id, now, row.expires_at, now])),
      );
    }
    for (const batch of chunk(owned, ACK_BATCH_SIZE)) {
      const placeholders = batch.map(() => "?").join(", ");
      statements.push(
        env.DB.prepare(
          `DELETE FROM media_objects
            WHERE media_id IN (${placeholders})
              AND (owner = ? OR recipient = ?)
              AND state <> 'expired'`,
        ).bind(
          ...batch.map((row) => row.media_id),
          auth.address,
          auth.address,
        ),
      );
    }
    await env.DB.batch(statements);

    // R2 删除 best-effort：失败只靠 cron/生命周期兜底，不回滚 D1。
    await Promise.all(
      owned.map(async (row) => {
        try {
          await env.MEDIA.delete(`m/${row.media_id}`);
        } catch {
          // best-effort。
        }
      }),
    );
  }

  return jsonResponse({
    acked: ids.filter((id) => owned.some((row) => row.media_id === id)),
  });
}
