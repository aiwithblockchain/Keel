/**
 * 账号删除异步任务执行器（契约 account-report-v1 §2.2/§2.3）。
 * `POST /v1/account/delete` 受理后只写 pending `deletion_jobs`；本模块由 cron
 * 调用，按受理时间处理最多 `ACCOUNT_DELETE_JOB_BATCH` 个到期任务：
 * - 先断开该地址的已认证 WS（`sessionReplaced`，失败不阻塞数据删除），随后吊销
 *   access/refresh token 与挑战，再删其余数据；
 * - 删除目录/会员、设备、消息与回执、请求、拉黑、序列计数、媒体元数据与 R2
 *   对象（`m/<mediaId>`、头像 `avatar_key`），StoreKit 交易账本与
 *   appAccountToken 映射也随账号删除，最后删 `accounts`；
 * - **保留**举报与访问日志（含 `reports/` 证据）、`app_store_notifications`
 *   （无地址、180 天自然过期）与 `deletion_jobs` 本身；
 * - 成功置 done；失败 attempts+1、记录 last_error 并保持 pending，退避
 *   `min(attempts × 5min, 60min)` 后在 7 天内持续重试，不设 attempts 上限；
 * - pending 超过 accepted_at+7d 置 failed；done/failed 再等一个 cron 周期
 *   （5 分钟宽限）后才清理，保证 failed 状态在下一轮前可观察。
 *
 * 客户端在受理后已本地擦除、不轮询任务状态；客户端启动时**不自动重发**删除
 * 请求。受理失败或失联后的重试由用户在 UI 主动触发（重试删除 / 仅清本机数据），
 * 复用同一 nonce；服务端仅在同地址存在 pending 任务时幂等返回同一 taskId。
 * 因此**没有**状态查询端点。
 *
 * 媒体 R2 删除为 best-effort（行已删，对象最坏成为孤儿）；头像删除失败会令任务
 * 重试，保证账号真正清空。
 */
import {
  ACCOUNT_DELETE_JOB_BATCH,
  ACCOUNT_DELETE_RETENTION_MS,
  WS_HUB_NAME,
} from "./config";
import type { Env } from "./config";
import { sha256Hex } from "./tokens";

interface DeletionJobRow {
  task_id: string;
  address: string;
  attempts: number;
  updated_at: number | null;
}

const DELETE_ROW_BATCH = 90;
/** 失败退避：attempts × 5 分钟，封顶 1 小时。 */
const RETRY_BASE_DELAY_MS = 5 * 60 * 1000;
const RETRY_MAX_DELAY_MS = 60 * 60 * 1000;
/** done/failed 清理相对 7 天保留期的宽限：先置 failed 并留一轮 cron 可观察。 */
const RETENTION_PURGE_GRACE_MS = 5 * 60 * 1000;

function attemptDelayMs(attempts: number): number {
  return Math.min(attempts * RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS);
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

async function deleteFreshFamilies(env: Env, address: string): Promise<void> {
  const families = await env.DB.prepare(
    "SELECT DISTINCT family_id FROM refresh_tokens WHERE address = ?",
  )
    .bind(address)
    .all<{ family_id: string }>();
  for (const batch of chunk(
    families.results.map((row) => row.family_id),
    DELETE_ROW_BATCH,
  )) {
    const placeholders = batch.map(() => "?").join(", ");
    await env.DB.prepare(
      `DELETE FROM refresh_rotations WHERE family_id IN (${placeholders})`,
    )
      .bind(...batch)
      .run();
  }
  await env.DB.prepare("DELETE FROM refresh_tokens WHERE address = ?")
    .bind(address)
    .run();
}

async function deleteMessagesAndReceipts(env: Env, address: string): Promise<void> {
  const ids = await env.DB.prepare(
    "SELECT id FROM messages WHERE sender = ? OR recipient = ?",
  )
    .bind(address, address)
    .all<{ id: string }>();

  // 回执按发送方与关联消息 id 删除：既清自己发出的，也清别人发给自己消息的回执。
  for (const batch of chunk(
    ids.results.map((row) => row.id),
    DELETE_ROW_BATCH,
  )) {
    const placeholders = batch.map(() => "?").join(", ");
    await env.DB.prepare(
      `DELETE FROM message_receipts WHERE sender = ? OR id IN (${placeholders})`,
    )
      .bind(address, ...batch)
      .run();
  }
  await env.DB.prepare("DELETE FROM message_receipts WHERE sender = ?")
    .bind(address)
    .run();

  await env.DB.prepare("DELETE FROM messages WHERE sender = ? OR recipient = ?")
    .bind(address, address)
    .run();
}

async function deleteMedia(env: Env, address: string): Promise<void> {
  const media = await env.DB.prepare(
    "SELECT media_id FROM media_objects WHERE owner = ? OR recipient = ?",
  )
    .bind(address, address)
    .all<{ media_id: string }>();
  const mediaIds = media.results.map((row) => row.media_id);

  for (const batch of chunk(mediaIds, DELETE_ROW_BATCH)) {
    const placeholders = batch.map(() => "?").join(", ");
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM media_tombstones WHERE media_id IN (${placeholders})`,
      ).bind(...batch),
      env.DB.prepare(
        `DELETE FROM media_objects WHERE media_id IN (${placeholders})`,
      ).bind(...batch),
    ]);
  }

  if (mediaIds.length > 0) {
    await Promise.allSettled(
      mediaIds.map((mediaId) => env.MEDIA.delete(`m/${mediaId}`)),
    );
  }
}

/** 删除单个地址的全部服务端数据（幂等；失败由任务重试）。 */
async function deleteAccountData(env: Env, address: string): Promise<void> {
  // 先踢已建连接（4409）：关闭失败不影响数据删除（连接可从 D1 重建，后续请求也会被拒）。
  const addressTag = (await sha256Hex(address)).slice(0, 16);
  try {
    const hub = env.MAILBOX.get(env.MAILBOX.idFromName(WS_HUB_NAME));
    await hub.sessionReplaced(address, Date.now());
  } catch (error) {
    // best-effort：失败只记日志，便于排查「旧连接未被踢下线」；不含 token 或地址全文。
    const message = (error instanceof Error ? error.message : String(error)).replace(
      /\s+/g,
      " ",
    );
    console.warn(
      `[keel-server] session_replaced_failed scope=account_delete hub=${WS_HUB_NAME} address_sha256_16=${addressTag} error=${message}`,
    );
  }

  // 顺序红线：先吊销鉴权面（access/refresh/challenge），再删业务数据。
  await env.DB.prepare("DELETE FROM access_tokens WHERE address = ?")
    .bind(address)
    .run();
  await deleteFreshFamilies(env, address);
  await env.DB.prepare("DELETE FROM challenges WHERE address = ?")
    .bind(address)
    .run();

  const account = await env.DB.prepare(
    "SELECT avatar_key FROM accounts WHERE address = ?",
  )
    .bind(address)
    .first<{ avatar_key: string | null }>();
  // 只删本服务写入的 `avatars/` 前缀对象；其他形状跳过（不当通用 R2 删除器）。
  if (account?.avatar_key?.startsWith("avatars/")) {
    await env.MEDIA.delete(account.avatar_key);
  }

  await deleteMedia(env, address);
  await deleteMessagesAndReceipts(env, address);

  await env.DB.prepare(
    "DELETE FROM requests WHERE from_address = ? OR to_address = ?",
  )
    .bind(address, address)
    .run();
  await env.DB.prepare("DELETE FROM blocks WHERE blocker = ? OR blocked = ?")
    .bind(address, address)
    .run();
  await env.DB.prepare("DELETE FROM seq_counters WHERE address = ?")
    .bind(address)
    .run();
  // 限流 key 形如 `<address>` 或 `<ip>|<address>`（举报单侧、挑战等）。
  // 不用 LIKE：D1 对长绑定模式报 "LIKE pattern too complex"。
  await env.DB.prepare(
    "DELETE FROM rate_counters WHERE key = ? OR substr(key, -?) = ?",
  )
    .bind(address, address.length + 1, `|${address}`)
    .run();

  await env.DB.prepare("DELETE FROM devices WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM push_tokens WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM app_store_transactions WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM app_store_renewal_state WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM app_account_tokens WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM memberships WHERE address = ?")
    .bind(address)
    .run();

  // 目录最后删：失败重试时仍能读到 avatar_key。
  await env.DB.prepare("DELETE FROM accounts WHERE address = ?")
    .bind(address)
    .run();

  // 删除期间若有新登录写入 token/challenge 或新注册推送 token，补扫一次（幂等、低成本）。
  await env.DB.prepare("DELETE FROM access_tokens WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM challenges WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM push_tokens WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM app_store_renewal_state WHERE address = ?")
    .bind(address)
    .run();
}

async function runJob(env: Env, job: DeletionJobRow, now: number): Promise<void> {
  try {
    await deleteAccountData(env, job.address);
    await env.DB.prepare(
      `UPDATE deletion_jobs
          SET status = 'done', completed_at = ?, updated_at = ?, last_error = NULL
        WHERE task_id = ?`,
    )
      .bind(now, now, job.task_id)
      .run();
  } catch (error) {
    // 7 天内持续重试：不因 attempts 置 failed，退避由调度侧按 attempts 计算。
    const attempts = job.attempts + 1;
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    await env.DB.prepare(
      `UPDATE deletion_jobs
          SET attempts = ?, last_error = ?, updated_at = ?
        WHERE task_id = ?`,
    )
      .bind(attempts, message.slice(0, 200), now, job.task_id)
      .run();
  }
}

/** cron 入口：处理到期的 pending 任务，并清理完成/失败超过 7 天的任务。 */
export async function runAccountDeletionJobs(
  env: Env,
  now: number = Date.now(),
): Promise<void> {
  const retentionCutoff = now - ACCOUNT_DELETE_RETENTION_MS;
  // pending 超过 7 天不再重试（契约：只在 7 天内退避重试）。
  await env.DB.prepare(
    `UPDATE deletion_jobs
        SET status = 'failed', updated_at = ?,
            last_error = COALESCE(last_error, 'retention expired')
      WHERE status = 'pending' AND accepted_at <= ?`,
  )
    .bind(now, retentionCutoff)
    .run();

  // 退避按任务 attempts 计算，因此取一页候选后在内存过滤到期者。
  const pending = await env.DB.prepare(
    `SELECT task_id, address, attempts, updated_at FROM deletion_jobs
      WHERE status = 'pending'
      ORDER BY accepted_at ASC LIMIT 100`,
  ).all<DeletionJobRow>();
  const due = pending.results
    .filter(
      (job) =>
        (job.updated_at ?? 0) + attemptDelayMs(job.attempts) <= now,
    )
    .slice(0, ACCOUNT_DELETE_JOB_BATCH);

  for (const job of due) {
    await runJob(env, job, now);
  }

  await env.DB.prepare(
    `DELETE FROM deletion_jobs
      WHERE status IN ('done', 'failed') AND accepted_at <= ?`,
  )
    .bind(retentionCutoff - RETENTION_PURGE_GRACE_MS)
    .run();
}
