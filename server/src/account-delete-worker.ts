/**
 * 账号删除异步任务执行器（契约 account-report-v1 §2.2/§2.3/§3）。
 *
 * `POST /v1/account/delete` 受理后写 pending `deletion_jobs`，并在同一请求的
 * `ctx.waitUntil` 中调用 `runClaimedJob` 立即推进；cron 每 5 分钟兜底：
 * - 先回收租约过期的 `running`（置回 `pending`），再按 `updated_at + min(attempts×5min, 60min)`
 *   选到期 `pending` 任务（每轮最多 `ACCOUNT_DELETE_JOB_BATCH` 个）；
 * - claim：仅 `WHERE task_id=? AND status='pending'` 条件更新为 `running`，写
 *   `lease_owner` / `lease_until`（15 分钟），`changes===1` 才执行；
 * - 终态/失败更新都带 `status='running' AND lease_owner=?` 条件，绝不覆盖 `done`/`failed`；
 *   失败 `attempts+1`、记录脱敏 `last_error`、退回 `pending` 继续退避重试，不设 attempts 上限；
 * - 取消「pending 超 7 天转 failed」：active 任务持续重试直到成功；`failed` 仅保留运维/不可恢复
 *   终态，不自动产生；
 * - 仅清理 `done`/`failed` 且 `COALESCE(completed_at, updated_at, accepted_at)` 早于
 *   30 天（`ACCOUNT_DELETE_RECEIPT_RETENTION_MS`）的回执；`pending`/`running` 永不按龄清理；
 * - 删除顺序：先踢已认证 WS（`sessionReplaced`，best-effort）→ 吊销鉴权面（access /
 *   refresh / refresh_rotations / challenges）→ 头像 R2 → 媒体 R2（≤1000 keys/批、限制并发，
 *   失败抛错；确认 R2 删除成功后再删对应 D1 media_objects/media_tombstones）→ 消息/回执/
 *   关系/设备/推送/StoreKit/会员/accounts → 全表补扫 → 残留校验（任一关键表仍有行则抛错重试）；
 * - **保留**最小化举报计数行 `reports`（仅地址/分类/哈希/时间，无内容证据）与
 *   `address_enforcement`（全局举报处置，不随账号删除以免删号绕过）、
 *   `app_store_notifications`（无地址、180 天自然过期）与 `deletion_jobs` 本身。
 *
 * pending/running 期间通过 `isAccountDeleting` 供 auth/membership/ASSN/push 拦截。
 */
import {
  ACCOUNT_DELETE_JOB_BATCH,
  ACCOUNT_DELETE_LEASE_MS,
  ACCOUNT_DELETE_RECEIPT_RETENTION_MS,
  WS_HUB_NAME,
} from "./config";
import type { Env } from "./config";
import { sha256Hex } from "./tokens";

export interface DeletionJobRow {
  task_id: string;
  address: string;
  nonce: string | null;
  status: string;
  accepted_at: number;
  updated_at: number | null;
  completed_at: number | null;
  attempts: number;
  lease_until: number | null;
  lease_owner: string | null;
  last_error: string | null;
}

const DELETE_ROW_BATCH = 90;
const R2_DELETE_BATCH = 1000;
const R2_DELETE_CONCURRENCY = 4;
const MEDIA_PAGE_SIZE = 1000;
/** 失败退避：attempts × 5 分钟，封顶 1 小时。 */
const RETRY_BASE_DELAY_MS = 5 * 60 * 1000;
const RETRY_MAX_DELAY_MS = 60 * 60 * 1000;

function attemptDelayMs(attempts: number): number {
  return Math.min(attempts * RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS);
}

function isDue(row: DeletionJobRow, now: number): boolean {
  const anchor = row.updated_at ?? row.accepted_at ?? 0;
  return anchor + attemptDelayMs(row.attempts) <= now;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

/** 该地址是否存在 active（pending/running）删除任务；用于 pending 期间拦截。 */
export async function isAccountDeleting(env: Env, address: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM deletion_jobs
      WHERE address = ? AND status IN ('pending', 'running') LIMIT 1`,
  )
    .bind(address)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * 吊销地址鉴权面：refresh_rotations（按 family）→ refresh_tokens → access_tokens → challenges。
 * 幂等；失败向上抛错（受理侧 fail-closed，worker 侧任务失败重试）。
 */
export async function revokeAuthTables(env: Env, address: string): Promise<void> {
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
  await env.DB.prepare("DELETE FROM access_tokens WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM challenges WHERE address = ?")
    .bind(address)
    .run();
}

/** 批量删 R2：≤1000 keys/批、最多 4 批并发；任一批 reject 即抛错。 */
async function deleteR2Keys(env: Env, keys: readonly string[]): Promise<void> {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return;
  const batches = chunk(unique, R2_DELETE_BATCH);
  for (let index = 0; index < batches.length; index += R2_DELETE_CONCURRENCY) {
    const wave = batches.slice(index, index + R2_DELETE_CONCURRENCY);
    const results = await Promise.allSettled(
      wave.map((batch) => env.MEDIA.delete(batch)),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        const reason: unknown = result.reason;
        throw reason instanceof Error ? reason : new Error(String(reason));
      }
    }
  }
}

async function deleteAvatarObjects(
  env: Env,
  address: string,
  avatarKey: string | null,
): Promise<void> {
  const keys = new Set<string>();
  // 只删本服务写入的 `avatars/` 前缀对象；其他形状跳过（不当通用 R2 删除器）。
  if (avatarKey !== null && avatarKey.startsWith("avatars/")) {
    keys.add(avatarKey);
  }
  // 旧头像 key 若按 `avatars/<address>.` 或 `avatars/<address>-` 命名，按前缀分页枚举一并清。
  // 地址字符集不含 `.`/`-`，这两个前缀不会命中其他地址。
  for (const prefix of [`avatars/${address}.`, `avatars/${address}-`]) {
    let cursor: string | undefined;
    for (;;) {
      const options: R2ListOptions = { prefix, limit: 1000 };
      if (cursor !== undefined) options.cursor = cursor;
      const listed = await env.MEDIA.list(options);
      for (const object of listed.objects) keys.add(object.key);
      if (!listed.truncated || listed.cursor === undefined) break;
      cursor = listed.cursor;
    }
  }
  await deleteR2Keys(env, [...keys]);
}

async function deleteMessagesAndReceipts(env: Env, address: string): Promise<void> {
  // 不使用 `.all()` 全量取 id（行数受限）：每轮先删「本地址发出的回执 + 涉及本地址
  // 消息的回执」，再删消息；循环直到消息无残留，最后补删一次本地址发出的回执。
  for (;;) {
    await env.DB.prepare(
      `DELETE FROM message_receipts
        WHERE sender = ?
           OR id IN (SELECT id FROM messages WHERE sender = ? OR recipient = ?)`,
    )
      .bind(address, address, address)
      .run();
    const deleted = await env.DB.prepare(
      "DELETE FROM messages WHERE sender = ? OR recipient = ?",
    )
      .bind(address, address)
      .run();
    if ((deleted.meta.changes ?? 0) === 0) break;
  }
  await env.DB.prepare("DELETE FROM message_receipts WHERE sender = ?")
    .bind(address)
    .run();
}

async function deleteMedia(env: Env, address: string): Promise<void> {
  // 分页取 media_objects；先确认对应 R2 对象批量删除成功，再删 D1 行（失败时行保留可重试）。
  for (;;) {
    const media = await env.DB.prepare(
      `SELECT media_id FROM media_objects
        WHERE owner = ? OR recipient = ?
        ORDER BY media_id LIMIT ?`,
    )
      .bind(address, address, MEDIA_PAGE_SIZE)
      .all<{ media_id: string }>();
    const mediaIds = media.results.map((row) => row.media_id);
    if (mediaIds.length === 0) return;

    await deleteR2Keys(env, mediaIds.map((mediaId) => `m/${mediaId}`));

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
  }
}

async function deleteAuxTables(env: Env, address: string): Promise<void> {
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
  // 也覆盖 `ws_auth` 的 `<address>|<ip>` 前缀形式；auth_refresh_address 维度使用
  // sha256Hex(address) 作为 key（不落地址明文），需按 dimension+hash 精确匹配并清理
  // 同地址多个分钟窗口行；IP 侧 key（如状态查询限流）不归本地址。
  const addressHash = await sha256Hex(address);
  await env.DB.prepare(
    `DELETE FROM rate_counters
      WHERE key = ?
         OR substr(key, -?) = ?
         OR substr(key, 1, ?) = ?
         OR (dimension = 'auth_refresh_address' AND key = ?)`,
  )
    .bind(
      address,
      address.length + 1,
      `|${address}`,
      address.length + 1,
      `${address}|`,
      addressHash,
    )
    .run();
  await env.DB.prepare("DELETE FROM devices WHERE address = ?")
    .bind(address)
    .run();
  await env.DB.prepare("DELETE FROM push_tokens WHERE address = ?")
    .bind(address)
    .run();
}

async function deleteMembershipTables(env: Env, address: string): Promise<void> {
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
}

/** 完成前残留校验：按 address 可查的关键表必须全部为 0，否则抛错交重试。 */
async function assertNoResidual(env: Env, address: string): Promise<void> {
  const addressHash = await sha256Hex(address);
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM accounts WHERE address = ?) AS accounts,
       (SELECT COUNT(*) FROM access_tokens WHERE address = ?) AS access_tokens,
       (SELECT COUNT(*) FROM refresh_tokens WHERE address = ?) AS refresh_tokens,
       (SELECT COUNT(*) FROM challenges WHERE address = ?) AS challenges,
       (SELECT COUNT(*) FROM push_tokens WHERE address = ?) AS push_tokens,
       (SELECT COUNT(*) FROM devices WHERE address = ?) AS devices,
       (SELECT COUNT(*) FROM memberships WHERE address = ?) AS memberships,
       (SELECT COUNT(*) FROM app_store_transactions WHERE address = ?) AS app_store_transactions,
       (SELECT COUNT(*) FROM app_store_renewal_state WHERE address = ?) AS app_store_renewal_state,
       (SELECT COUNT(*) FROM app_account_tokens WHERE address = ?) AS app_account_tokens,
       (SELECT COUNT(*) FROM messages WHERE sender = ? OR recipient = ?) AS messages,
       (SELECT COUNT(*) FROM message_receipts
         WHERE sender = ?
            OR id IN (SELECT id FROM messages WHERE sender = ? OR recipient = ?)) AS message_receipts,
       (SELECT COUNT(*) FROM requests WHERE from_address = ? OR to_address = ?) AS requests,
       (SELECT COUNT(*) FROM blocks WHERE blocker = ? OR blocked = ?) AS blocks,
       (SELECT COUNT(*) FROM seq_counters WHERE address = ?) AS seq_counters,
       (SELECT COUNT(*) FROM rate_counters
         WHERE key = ?
            OR substr(key, -?) = ?
            OR substr(key, 1, ?) = ?
            OR (dimension = 'auth_refresh_address' AND key = ?)) AS rate_counters,
       (SELECT COUNT(*) FROM media_objects WHERE owner = ? OR recipient = ?) AS media_objects`,
  )
    .bind(
      // 10 张单地址表 + messages 2 + message_receipts 3 + requests 2 + blocks 2
      // + seq_counters 1 + rate_counters 6（key/后缀2/前缀2/dimension+hash）
      // + media_objects 2 = 28。
      address,
      address,
      address,
      address,
      address,
      address,
      address,
      address,
      address,
      address,
      // messages 2
      address,
      address,
      // message_receipts 3（sender + 子查询 messages sender/recipient）
      address,
      address,
      address,
      // requests 2
      address,
      address,
      // blocks 2
      address,
      address,
      // seq_counters 1
      address,
      // rate_counters key + suffix len/suffix + prefix len/prefix
      address,
      address.length + 1,
      `|${address}`,
      address.length + 1,
      `${address}|`,
      // auth_refresh_address 维度的地址 SHA-256 key
      addressHash,
      // media_objects 2
      address,
      address,
    )
    .first<Record<string, number>>();
  if (row === null) {
    throw new Error("account delete residual check failed");
  }
  const residual = Object.entries(row)
    .filter(([, count]) => Number(count) > 0)
    .map(([table]) => table);
  if (residual.length > 0) {
    throw new Error(`account delete residual: ${residual.join(",")}`);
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
    // best-effort：失败只记日志，便于排查「旧连接未被踢下线」；不含 token/地址全文/nonce。
    const message = redactErrorMessage(error, address);
    console.warn(
      `[keel-server] session_replaced_failed scope=account_delete hub=${WS_HUB_NAME} address_sha256_16=${addressTag} error=${message}`,
    );
  }

  // 顺序红线：先吊销鉴权面（access/refresh/challenge），再删业务数据。
  await revokeAuthTables(env, address);

  const account = await env.DB.prepare(
    "SELECT avatar_key FROM accounts WHERE address = ?",
  )
    .bind(address)
    .first<{ avatar_key: string | null }>();
  await deleteAvatarObjects(env, address, account?.avatar_key ?? null);

  await deleteMedia(env, address);
  await deleteMessagesAndReceipts(env, address);
  await deleteAuxTables(env, address);
  await deleteMembershipTables(env, address);

  // 目录最后删：失败重试时仍能读到 avatar_key。
  await env.DB.prepare("DELETE FROM accounts WHERE address = ?")
    .bind(address)
    .run();

  // 补扫全表：覆盖删除期间可能新写入的 token/challenge/推送/消息/媒体/会员行。
  // 保留项：最小化 reports 计数行、address_enforcement（全局举报处置，不随账号删除
  // 以免删号绕过；过期 muted 由每日 cron 清理、banned 永久保留），以及
  // app_store_notifications。
  await revokeAuthTables(env, address);
  await deleteMedia(env, address);
  await deleteMessagesAndReceipts(env, address);
  await deleteAuxTables(env, address);
  await deleteMembershipTables(env, address);
  await env.DB.prepare("DELETE FROM accounts WHERE address = ?")
    .bind(address)
    .run();

  await assertNoResidual(env, address);
}

interface ClaimedJob {
  taskId: string;
  address: string;
  attempts: number;
  owner: string;
}

async function claimPendingJob(
  env: Env,
  row: DeletionJobRow,
  now: number,
): Promise<ClaimedJob | null> {
  const owner = crypto.randomUUID();
  const leaseUntil = now + ACCOUNT_DELETE_LEASE_MS;
  const result = await env.DB.prepare(
    `UPDATE deletion_jobs
        SET status = 'running', lease_owner = ?, lease_until = ?, updated_at = ?
      WHERE task_id = ? AND status = 'pending'
        AND COALESCE(updated_at, accepted_at, 0) + MIN(attempts * ?, ?) <= ?`,
  )
    .bind(
      owner,
      leaseUntil,
      now,
      row.task_id,
      RETRY_BASE_DELAY_MS,
      RETRY_MAX_DELAY_MS,
      now,
    )
    .run();
  if ((result.meta.changes ?? 0) !== 1) return null;
  return { taskId: row.task_id, address: row.address, attempts: row.attempts, owner };
}

/** 错误摘要统一脱敏：替换地址全文、压缩空白、截断 200 字符；不记录 nonce/响应体。 */
export function redactErrorMessage(error: unknown, address: string): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : "Error";
  return raw.replaceAll(address, "[address]").replace(/\s+/g, " ").slice(0, 200);
}

async function executeClaimedJob(
  env: Env,
  claimed: ClaimedJob,
  now: number,
): Promise<void> {
  try {
    await deleteAccountData(env, claimed.address);
    await env.DB.prepare(
      `UPDATE deletion_jobs
          SET status = 'done', completed_at = ?, updated_at = ?, last_error = NULL,
              lease_owner = NULL, lease_until = NULL
        WHERE task_id = ? AND status = 'running' AND lease_owner = ?`,
    )
      .bind(now, now, claimed.taskId, claimed.owner)
      .run();
  } catch (error) {
    // active 任务持续退避重试：不因 attempts 置 failed；仅租约 owner 可写失败状态，绝不覆盖 done/failed。
    const message = redactErrorMessage(error, claimed.address);
    await env.DB.prepare(
      `UPDATE deletion_jobs
          SET status = 'pending', attempts = attempts + 1, last_error = ?, updated_at = ?,
              lease_owner = NULL, lease_until = NULL
        WHERE task_id = ? AND status = 'running' AND lease_owner = ?`,
    )
      .bind(message, now, claimed.taskId, claimed.owner)
      .run();
  }
}

/**
 * 受理后 waitUntil 入口：自行 claim 并执行单个任务。
 * 任务不存在/已是 running(done/failed) 或尚未到退避期时直接返回；任何异常不逃逸。
 */
export async function runClaimedJob(
  env: Env,
  taskId: string,
  now: number = Date.now(),
): Promise<void> {
  try {
    const row = await env.DB.prepare(
      `SELECT task_id, address, nonce, status, accepted_at, updated_at, completed_at,
              attempts, lease_until, lease_owner, last_error
         FROM deletion_jobs WHERE task_id = ?`,
    )
      .bind(taskId)
      .first<DeletionJobRow>();
    if (row === null || row.status !== "pending" || !isDue(row, now)) return;
    const claimed = await claimPendingJob(env, row, now);
    if (claimed === null) return;
    await executeClaimedJob(env, claimed, now);
  } catch (error) {
    console.error(
      "[keel-server] account_delete_task_failed",
      error instanceof Error ? error.name : "Error",
    );
  }
}

/** cron 入口：回收过期租约、处理到期 pending 任务，并清理 30 天前的 done/failed 回执。 */
export async function runAccountDeletionJobs(
  env: Env,
  now: number = Date.now(),
): Promise<void> {
  // 租约过期的 running 回收为 pending（下一个到期判断沿用原 updated_at + 退避）。
  await env.DB.prepare(
    `UPDATE deletion_jobs
        SET status = 'pending', lease_owner = NULL, lease_until = NULL
      WHERE status = 'running' AND COALESCE(lease_until, 0) <= ?`,
  )
    .bind(now)
    .run();

  // 到期条件：updated_at + min(attempts×5min, 60min) <= now（初始 attempts=0 立即到期）。
  const pending = await env.DB.prepare(
    `SELECT task_id, address, nonce, status, accepted_at, updated_at, completed_at,
            attempts, lease_until, lease_owner, last_error
       FROM deletion_jobs
      WHERE status = 'pending'
        AND COALESCE(updated_at, accepted_at, 0) + MIN(attempts * ?, ?) <= ?
      ORDER BY accepted_at ASC LIMIT ?`,
  )
    .bind(
      RETRY_BASE_DELAY_MS,
      RETRY_MAX_DELAY_MS,
      now,
      ACCOUNT_DELETE_JOB_BATCH,
    )
    .all<DeletionJobRow>();

  for (const job of pending.results) {
    try {
      const claimed = await claimPendingJob(env, job, now);
      if (claimed === null) continue;
      await executeClaimedJob(env, claimed, now);
    } catch (error) {
      console.error(
        "[keel-server] account_delete_job_failed",
        error instanceof Error ? error.name : "Error",
      );
    }
  }

  // 仅清理 done/failed 回执（30 天）；pending/running 永不按龄清理。
  await env.DB.prepare(
    `DELETE FROM deletion_jobs
      WHERE status IN ('done', 'failed')
        AND COALESCE(completed_at, updated_at, accepted_at) <= ?`,
  )
    .bind(now - ACCOUNT_DELETE_RECEIPT_RETENTION_MS)
    .run();
}
