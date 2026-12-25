/**
 * 举报自动处置（2026-12-25 举报简化）。
 *
 * 全局状态表 `address_enforcement`，只限制外发（`POST /v1/messages`）：
 * - `muted`：`muted_until > now` 时拒绝外发；到期后只读放行（发送路径不写库），
 *   清零由下一次举报写入前的惰性重置或每日 cron `cleanupReportState` 完成；
 * - `banned`：永久拒绝外发（不可逆，不清零、cron 不清理）；
 * - 对外统一返回通用限流 `rate_limited` 429（固定 1h `Retry-After`），不暴露处置
 *   状态、原因或剩余时间；登录、收信、拉黑/解除、资料与媒体上传不设门禁。
 *
 * 举报写入后评估（`evaluateReportEnforcement`）：按 `reports` 表已去重计数
 * （`UNIQUE(reported_address, reporter_hash)`）：
 * - 已 `banned` → 不处理；
 * - 计数 ≥ `REPORT_BAN_THRESHOLD`（5）→ 永久 `banned`；
 * - 计数 ≥ `REPORT_MUTE_THRESHOLD`（3）且当前无 active mute → `muted`
 *   （`muted_until = now + REPORT_MUTE_MS`）；禁言期内不延长；
 * - 4 个分类走同一路径。
 * 评估失败只记日志、不回滚举报；计数从 `reports` 重建，下一条举报会自愈。
 *
 * 失败口径：**发送路径读取/判定失败 fail-closed**——按拒绝外发处理并记日志，
 * 统一返回通用 429，绝不 fail-open。
 */
import {
  REPORT_BAN_THRESHOLD,
  REPORT_CLEANUP_BATCH,
  REPORT_MUTE_MS,
  REPORT_MUTE_THRESHOLD,
} from "./config";
import type { Env } from "./config";
import { rateLimited } from "./errors";

/** 通用限流 `Retry-After`：固定 1 小时（与普通限流同形，不暴露处置剩余时间）。 */
const GENERIC_RATE_LIMIT_RETRY_AFTER_MS = 60 * 60 * 1000;

/** 旧举报证据 R2 前缀（历史遗留，仅每日 cron 清理，不再写入）。 */
const LEGACY_REPORT_R2_PREFIX = "reports/";
const LEGACY_REPORT_R2_PAGE_SIZE = 100;

export type EnforcementState = "muted" | "banned";

export interface EnforcementRow {
  address: string;
  state: EnforcementState;
  muted_until: number | null;
  created_at: number;
  updated_at: number;
}

function logEnforcementFailure(scope: string, error: unknown): void {
  console.error(`enforcement_${scope}_failed`, error);
}

async function upsertEnforcement(
  env: Env,
  address: string,
  state: EnforcementState,
  mutedUntil: number | null,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO address_enforcement
       (address, state, muted_until, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(address) DO UPDATE SET
       state = excluded.state,
       muted_until = excluded.muted_until,
       updated_at = excluded.updated_at
     WHERE address_enforcement.state <> 'banned'`,
  )
    .bind(address, state, mutedUntil, now, now)
    .run();
}

/**
 * 举报写入后评估是否（升级）处置；幂等，失败只记日志、不影响举报结果。
 *
 * 计数直接取 `reports` 表当前去重行数（不依赖滚动窗口）。`banned` 不可逆：
 * 已有 banned 行直接跳过，永不降级回 muted。
 */
export async function evaluateReportEnforcement(
  env: Env,
  reportedAddress: string,
  now: number = Date.now(),
): Promise<void> {
  try {
    const existing = await env.DB.prepare(
      "SELECT state, muted_until FROM address_enforcement WHERE address = ?",
    )
      .bind(reportedAddress)
      .first<{ state: string; muted_until: number | null }>();
    if (existing?.state === "banned") {
      return;
    }

    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM reports WHERE reported_address = ?",
    )
      .bind(reportedAddress)
      .first<{ count: number }>();
    const count = countRow?.count ?? 0;

    if (count >= REPORT_BAN_THRESHOLD) {
      await upsertEnforcement(env, reportedAddress, "banned", null, now);
      return;
    }

    if (count >= REPORT_MUTE_THRESHOLD) {
      const activeMute =
        existing !== null &&
        existing.state === "muted" &&
        existing.muted_until !== null &&
        existing.muted_until > now;
      // 禁言期内继续累计（尚未到封禁阈值）：不延长 muted_until。
      if (activeMute) {
        return;
      }
      await upsertEnforcement(
        env,
        reportedAddress,
        "muted",
        now + REPORT_MUTE_MS,
        now,
      );
    }
  } catch (error) {
    logEnforcementFailure("evaluation", error);
  }
}

/**
 * 读取当前生效的处置行（`banned`，或 `muted` 且 `muted_until > now`）。
 * 无行 / 已过期 `muted` 返回 `null`（只读判断，不写库）；DB 或状态异常向上抛出，
 * 由发送路径统一映射为 fail-closed 拒绝。
 */
export async function loadActiveEnforcement(
  env: Env,
  address: string,
  now: number = Date.now(),
): Promise<EnforcementRow | null> {
  const row = await env.DB.prepare(
    `SELECT address, state, muted_until, created_at, updated_at
       FROM address_enforcement
      WHERE address = ?`,
  )
    .bind(address)
    .first<EnforcementRow>();
  if (row === null) {
    return null;
  }
  if (row.state === "banned") {
    return row;
  }
  if (row.state === "muted") {
    // muted_until 为空违反 CHECK 约束；按生效中处理（fail-closed 拒绝外发）。
    if (row.muted_until === null || row.muted_until > now) {
      return row;
    }
    return null;
  }
  throw new Error(`unexpected enforcement state: ${String(row.state)}`);
}

/**
 * 发送路径的处置门禁（`POST /v1/messages` 调用）：
 * - 无 row → 放行；
 * - `banned` / `muted` 未到期 → 通用 `rateLimited(1h)`；
 * - `muted` 已到期 → 放行（只读，不写库）；
 * - 读取/判定失败 → fail-closed：记日志并抛同一通用 `rateLimited(1h)`。
 */
export async function enforceOutboundPolicy(
  env: Env,
  address: string,
  now: number = Date.now(),
): Promise<void> {
  let active: EnforcementRow | null;
  try {
    active = await loadActiveEnforcement(env, address, now);
  } catch (error) {
    logEnforcementFailure("lookup", error);
    throw rateLimited(GENERIC_RATE_LIMIT_RETRY_AFTER_MS);
  }
  if (active === null) {
    return;
  }
  // 禁言/封禁对外与普通限流同形：不区分原因、不暴露剩余时间。
  throw rateLimited(GENERIC_RATE_LIMIT_RETRY_AFTER_MS);
}

/**
 * 每日 cron 举报状态清理（单一入口，替换旧 reports/enforcement/evidence 三个清理）：
 * 1. 分批清过期 `muted`（`state='muted' AND muted_until <= now`）：删该地址
 *    `reports` 行与 enforcement 行；`banned` 永不清理、未达阈值地址的 reports 保留、
 *    不做 180 天保留期删除。
 * 2. 分批删 `reports/` 前缀下的旧 R2 证据对象（含 `.../plaintext`）直到清空；
 *    R2 不再写入任何举报对象。
 */
export async function cleanupReportState(
  env: Env,
  now: number = Date.now(),
): Promise<void> {
  for (;;) {
    const rows = await env.DB.prepare(
      `SELECT address FROM address_enforcement
        WHERE state = 'muted' AND muted_until <= ?
        ORDER BY address
        LIMIT ?`,
    )
      .bind(now, REPORT_CLEANUP_BATCH)
      .all<{ address: string }>();
    const addresses = rows.results.map((row) => row.address);
    if (addresses.length === 0) {
      break;
    }
    const placeholders = addresses.map(() => "?").join(", ");
    await env.DB.batch([
      // 再按当前 enforcement 行守卫一次，避免并发下误删刚更新的非过期行对应举报。
      env.DB.prepare(
        `DELETE FROM reports
          WHERE reported_address IN (${placeholders})
            AND EXISTS (
              SELECT 1 FROM address_enforcement ae
               WHERE ae.address = reports.reported_address
                 AND ae.state = 'muted' AND ae.muted_until <= ?
            )`,
      ).bind(...addresses, now),
      env.DB.prepare(
        `DELETE FROM address_enforcement
          WHERE address IN (${placeholders})
            AND state = 'muted' AND muted_until <= ?`,
      ).bind(...addresses, now),
    ]);
    if (addresses.length < REPORT_CLEANUP_BATCH) {
      break;
    }
  }

  // 旧 R2 证据对象：按页删除直到前缀为空。
  for (;;) {
    const page = await env.MEDIA.list({
      prefix: LEGACY_REPORT_R2_PREFIX,
      limit: LEGACY_REPORT_R2_PAGE_SIZE,
    });
    if (page.objects.length === 0) {
      break;
    }
    await env.MEDIA.delete(page.objects.map((object) => object.key));
    if (!page.truncated) {
      break;
    }
  }
}
