/**
 * S6 阶段 D：媒体清理（cron，沿用 `scheduled`；R2_MEDIA_PLAN.md §5）。
 *
 * 口径（2026-12-11 主 PM 拍板 B）：过期只删 R2 对象，`media_objects` 行保留并置
 * `state='expired'`，供 sign 先做 owner/recipient 鉴权后返回 410；等 tombstone 到期
 * 再一并删除行。
 *
 * - `cleanupExpiredMedia`：`state='active' AND expires_at <= now` 的媒体 →
 *   tombstone(state=expired, expires_at=原值+7d) + 置行 expired + R2 delete；
 * - `purgeMediaTombstones`：tombstone 到期 → 删对应非 active 行与 tombstone。
 *
 * 两者都最多 10 批 × 500，单批内 tombstone 写入与行更新同批提交；R2 删除 best-effort
 * （失败只靠生命周期兜底）。
 */
import { MEDIA_TOMBSTONE_EXTRA_MS } from "./config";
import type { Env } from "./config";

const CLEANUP_BATCH_SIZE = 500;
const CLEANUP_MAX_BATCHES = 10;
/** D1 绑定上限约 100：tombstone 多行 VALUES 每行 3 个绑定 → 18 行/语句留余量。 */
const TOMBSTONE_BATCH_SIZE = 18;
/** 简单的 id 列表语句（DELETE/UPDATE/INSERT 各 1 个绑定/行）：90/批。 */
const ID_BATCH_SIZE = 90;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

async function deleteObjectsQuietly(
  env: Env,
  mediaIds: readonly string[],
): Promise<void> {
  await Promise.all(
    mediaIds.map(async (mediaId) => {
      try {
        await env.MEDIA.delete(`m/${mediaId}`);
      } catch {
        // best-effort：失败只靠 R2 生命周期兜底。
      }
    }),
  );
}

interface ExpiredRow {
  media_id: string;
  expires_at: number;
}

export async function cleanupExpiredMedia(env: Env, now: number): Promise<void> {
  for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
    const rows = await env.DB.prepare(
      `SELECT media_id, expires_at FROM media_objects
        WHERE state = 'active' AND expires_at <= ?
        ORDER BY expires_at ASC
        LIMIT ?`,
    )
      .bind(now, CLEANUP_BATCH_SIZE)
      .all<ExpiredRow>();
    if (rows.results.length === 0) break;

    const statements: D1PreparedStatement[] = [];
    for (const part of chunk(rows.results, TOMBSTONE_BATCH_SIZE)) {
      const values = part.map(() => "(?, 'expired', NULL, ?, ?)").join(", ");
      statements.push(
        env.DB.prepare(
          `INSERT INTO media_tombstones
             (media_id, state, acked_at, expires_at, updated_at)
           VALUES ${values}
           ON CONFLICT(media_id) DO NOTHING`,
        ).bind(
          ...part.flatMap((row) => [
            row.media_id,
            row.expires_at + MEDIA_TOMBSTONE_EXTRA_MS,
            now,
          ]),
        ),
      );
    }
    for (const part of chunk(rows.results, ID_BATCH_SIZE)) {
      const placeholders = part.map(() => "?").join(", ");
      statements.push(
        env.DB.prepare(
          `UPDATE media_objects SET state = 'expired'
            WHERE media_id IN (${placeholders}) AND state = 'active'`,
        ).bind(...part.map((row) => row.media_id)),
      );
    }
    await env.DB.batch(statements);

    // 行已保留、状态已定，R2 对象可删；失败由生命周期兜底。
    await deleteObjectsQuietly(
      env,
      rows.results.map((row) => row.media_id),
    );

    if (rows.results.length < CLEANUP_BATCH_SIZE) break;
  }
}

export async function purgeMediaTombstones(env: Env, now: number): Promise<void> {
  for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
    const rows = await env.DB.prepare(
      `SELECT media_id FROM media_tombstones
        WHERE expires_at <= ?
        ORDER BY expires_at ASC
        LIMIT ?`,
    )
      .bind(now, CLEANUP_BATCH_SIZE)
      .all<{ media_id: string }>();
    if (rows.results.length === 0) break;

    const statements: D1PreparedStatement[] = [];
    for (const part of chunk(rows.results, ID_BATCH_SIZE)) {
      const ids = part.map((row) => row.media_id);
      const placeholders = ids.map(() => "?").join(", ");
      statements.push(
        env.DB.prepare(
          `DELETE FROM media_objects
            WHERE media_id IN (${placeholders}) AND state <> 'active'`,
        ).bind(...ids),
        env.DB.prepare(
          `DELETE FROM media_tombstones
            WHERE media_id IN (${placeholders})
              AND NOT EXISTS (
                SELECT 1 FROM media_objects o
                 WHERE o.media_id = media_tombstones.media_id AND o.state = 'active'
              )`,
        ).bind(...ids),
      );
    }
    await env.DB.batch(statements);

    if (rows.results.length < CLEANUP_BATCH_SIZE) break;
  }
}
