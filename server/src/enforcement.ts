/**
 * 举报自动处置（profile-preset §三.4，2026-12-14 主 PM 拍板方案 A）。
 *
 * 全局处置表 `address_enforcement`，只限制外发（`POST /v1/messages`）：
 * - spam/harassment：滚动 24h 内不同 `reporter_hash` ≥ 3 → throttle 24h
 *   （发件人配额收紧为 5 条/分钟、50 条/天）；≥ 5 → block 7 天，拒发；
 * - csam：一次即 block 30 天（举报行同时进 escalated，永久保留）；
 * - 只升级不降级：已有 block 不会被后续 throttle 覆盖，`until` 取最大值；
 * - 不清数据、不通知被处置方（对外表现为普通限流，避免探测）。
 *
 * 失败口径：**读取失败 fail-open**（表/D1 异常按「不处置」放行并记日志，宁可漏放
 * 也不误挡正常用户）；举报后的评估失败只记日志，不影响举报本身落库。
 */
import {
  ENFORCEMENT_BLOCK_REPORTERS,
  ENFORCEMENT_BLOCK_UNTIL_MS,
  ENFORCEMENT_CSAM_BLOCK_UNTIL_MS,
  ENFORCEMENT_THROTTLE_DAILY_LIMIT,
  ENFORCEMENT_THROTTLE_RATE_LIMIT,
  ENFORCEMENT_THROTTLE_REPORTERS,
  ENFORCEMENT_THROTTLE_UNTIL_MS,
  ENFORCEMENT_WINDOW_MS,
  RATE_LIMIT_DAY_WINDOW_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
} from "./config";
import type { Env } from "./config";
import { rateLimited } from "./errors";
import { enforceRateLimit } from "./ratelimit";

export interface EnforcementRow {
  address: string;
  level: "throttle" | "block";
  reason: string;
  source: string;
  until: number;
  created_at: number;
}

interface EnforcementUpsert {
  level: EnforcementRow["level"];
  reason: string;
  until: number;
}

/** 举报落库后评估是否需要（升级）处置；失败只记日志，不影响举报结果。 */
export async function evaluateReportEnforcement(
  env: Env,
  reportedAddress: string,
  category: string,
  now: number = Date.now(),
): Promise<void> {
  try {
    const next = await computeEnforcement(env, reportedAddress, category, now);
    if (next === null) {
      return;
    }
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, level, reason, source, until, created_at)
       VALUES (?, ?, ?, 'report_auto', ?, ?)
       ON CONFLICT(address) DO UPDATE SET
         level = CASE
                   WHEN excluded.level = 'block' THEN 'block'
                   ELSE address_enforcement.level
                 END,
         reason = excluded.reason,
         source = excluded.source,
         until = MAX(address_enforcement.until, excluded.until),
         created_at = MIN(address_enforcement.created_at, excluded.created_at)`,
    )
      .bind(reportedAddress, next.level, next.reason, next.until, now)
      .run();
  } catch (error) {
    logEnforcementFailure("evaluation", error);
  }
}

/**
 * 失败日志分级：`0014` 未应用时的「表不存在」降级为 warn 标记
 * `enforcement_unavailable`，与真正的读取异常（error）区分，避免掩盖部署错误。
 */
function logEnforcementFailure(scope: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (/no such table/i.test(message)) {
    console.warn(
      `enforcement_unavailable: address_enforcement table missing (${scope}); allowing`,
    );
    return;
  }
  console.error(`enforcement_${scope}_failed; allowing`, error);
}

async function computeEnforcement(
  env: Env,
  reportedAddress: string,
  category: string,
  now: number,
): Promise<EnforcementUpsert | null> {
  if (category === "csam") {
    return {
      level: "block",
      reason: "csam",
      until: now + ENFORCEMENT_CSAM_BLOCK_UNTIL_MS,
    };
  }
  if (category !== "spam" && category !== "harassment") {
    return null;
  }
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT reporter_hash) AS count
       FROM reports
      WHERE reported_address = ?
        AND category IN ('spam', 'harassment')
        AND created_at > ?
        AND reporter_hash IS NOT NULL`,
  )
    .bind(reportedAddress, now - ENFORCEMENT_WINDOW_MS)
    .first<{ count: number }>();
  const reporters = row?.count ?? 0;
  if (reporters >= ENFORCEMENT_BLOCK_REPORTERS) {
    return {
      level: "block",
      reason: `reports_24h_${reporters}`,
      until: now + ENFORCEMENT_BLOCK_UNTIL_MS,
    };
  }
  if (reporters >= ENFORCEMENT_THROTTLE_REPORTERS) {
    return {
      level: "throttle",
      reason: `reports_24h_${reporters}`,
      until: now + ENFORCEMENT_THROTTLE_UNTIL_MS,
    };
  }
  return null;
}

/** 读取未到期的处置行；表/D1 异常按「不处置」放行（fail-open）并记日志。 */
export async function loadActiveEnforcement(
  env: Env,
  address: string,
  now: number = Date.now(),
): Promise<EnforcementRow | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT address, level, reason, source, until, created_at
         FROM address_enforcement
        WHERE address = ? AND until > ?`,
    )
      .bind(address, now)
      .first<EnforcementRow>();
    return row ?? null;
  } catch (error) {
    logEnforcementFailure("lookup", error);
    return null;
  }
}

/**
 * 发送路径的处置门禁：block → 429（对外与普通限流同形，不暴露处置原因）；
 * throttle → 以收紧配额再过一次发件人限流。读取失败放行。
 */
export async function enforceOutboundPolicy(
  env: Env,
  address: string,
  now: number = Date.now(),
): Promise<void> {
  const enforcement = await loadActiveEnforcement(env, address, now);
  if (enforcement === null) {
    return;
  }
  if (enforcement.level === "block") {
    // 1 小时 Retry-After：避免客户端按分钟级无限重试白耗配额；仍与普通限流同形。
    throw rateLimited(60 * 60 * 1000);
  }
  await enforceRateLimit(
    env,
    "enforced_sender",
    address,
    ENFORCEMENT_THROTTLE_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );
  await enforceRateLimit(
    env,
    "enforced_sender_day",
    address,
    ENFORCEMENT_THROTTLE_DAILY_LIMIT,
    RATE_LIMIT_DAY_WINDOW_MS,
  );
}

/** cron：删除已到期处置行，避免表无限增长。 */
export async function cleanupExpiredEnforcement(
  env: Env,
  now: number = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM address_enforcement WHERE until <= ?",
  )
    .bind(now)
    .run();
}
