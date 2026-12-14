/**
 * 限流（冻结稿 §3.2）：D1 `rate_counters` 原子 UPSERT；DO 只做热缓存（S1 暂不启用）。
 *
 * 窗口：固定 60 秒或自然小时；`Retry-After` 为距窗口重置的秒数，至少 1。
 * 日志只允许记 requestId、地址哈希、状态码与限流命中维度，不记 key 原文以外的正文。
 */
import type { Env } from "./config";
import { RATE_COUNTER_RETENTION_MS } from "./config";
import { rateLimited } from "./errors";

/** 本地 `wrangler dev` 没有 `CF-Connecting-IP` 时统一用 `local`（DRAFT）。 */
export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "local";
}

export async function enforceRateLimit(
  env: Env,
  dimension: string,
  key: string,
  limit: number,
  windowMs: number,
): Promise<void> {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;

  const [, selected] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(dimension, key, window_start)
       DO UPDATE SET count = count + 1`,
    ).bind(dimension, key, windowStart),
    env.DB.prepare(
      "SELECT count FROM rate_counters WHERE dimension = ? AND key = ? AND window_start = ?",
    ).bind(dimension, key, windowStart),
  ]);

  const row = (selected?.results?.[0] ?? null) as { count: number } | null;
  const count = row?.count ?? 1;
  if (count > limit) {
    throw rateLimited(Math.max(1000, windowStart + windowMs - now));
  }
}

/** Cron 兜底：删除窗口早于保留期的计数行，避免 `rate_counters` 无限增长。 */
export async function cleanupRateCounters(
  env: Env,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM rate_counters WHERE window_start < ?",
  )
    .bind(now - RATE_COUNTER_RETENTION_MS)
    .run();
}
