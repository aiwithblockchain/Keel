/**
 * `POST /v1/report`（requirements §2.5.3/§2.5.5，IPC `report_submit`；2026-12-25 举报简化）。
 *
 * 地址级举报（仅地址，不含消息内容/证据）：
 * - 请求体固定 `{ peer, category }`；旧字段（`target` / `includePlaintext` /
 *   `plaintext` / `messageId` 等）一律 400 `invalid_request`（`assertOnlyKeys`）。
 * - `peer` 经 `parseAddress` 规范化；空/非法 400；禁止举报自己（400）。
 * - 4 个分类 `spam` / `harassment` / `csam` / `other` 仅作记录，处置完全一致。
 * - 响应保持 `{ reportId, receivedAt }`；日志/响应不含举报人地址；存储仅保留
 *   HMAC `reporter_hash`（`REPORT_HASH_SECRET` 缺失/非法时失败关闭）。
 * - 计数与自动处置：
 *   1. 先惰性清零：若该地址存在已到期 `muted` 行（`muted_until <= now`），删除其
 *      `reports` 行与 enforcement 行，再继续；
 *   2. `INSERT OR IGNORE`：同一举报人重复举报返回既有 `report_id`（不改 `created_at`、
 *      不推进计数）；新建时 `receivedAt = created_at = now`；
 *   3. 评估处置（`evaluateReportEnforcement`）：≥3 人禁言 24h、≥5 人永久封禁；
 *      失败只记日志、不回滚举报，下一条举报自愈（计数从 `reports` 重建）。
 * - 不访问 R2，不写任何证据；旧 R2 `reports/` 对象仅由每日 cron 清理。
 */
import { parseAddress } from "./address";
import type { AccessContext } from "./auth";
import {
  RATE_LIMIT_DAY_WINDOW_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  REPORT_DAILY_RATE_LIMIT,
  REPORT_JSON_BODY_LIMIT_BYTES,
  REPORT_RATE_LIMIT,
} from "./config";
import type { Env } from "./config";
import { base64UrlDecode } from "./encoding";
import { evaluateReportEnforcement } from "./enforcement";
import { invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { enforceRateLimit } from "./ratelimit";

const CATEGORIES = new Set(["spam", "harassment", "csam", "other"]);

/**
 * 举报人地址哈希：HMAC-SHA256(key, canonical address) → 小写 hex。
 *
 * secret 缺失/非 32B base64url → 抛错（端点失败关闭，不落明文兜底）。
 */
async function reporterAddressHash(
  env: Pick<Env, "REPORT_HASH_SECRET">,
  address: string,
): Promise<string> {
  const raw = env.REPORT_HASH_SECRET;
  if (raw === undefined || raw.trim() === "") {
    throw new Error("REPORT_HASH_SECRET is not configured");
  }
  let secret: Uint8Array;
  try {
    secret = base64UrlDecode(raw.trim());
  } catch {
    throw new Error("REPORT_HASH_SECRET must be base64url");
  }
  if (secret.length !== 32) {
    throw new Error("REPORT_HASH_SECRET must be 32 bytes (base64url)");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(address),
  );
  let hex = "";
  for (const byte of new Uint8Array(signature)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * 惰性清零：该地址存在到期的 `muted` 处置行时，先清空其举报计数与处置行。
 * 只匹配 `state='muted' AND muted_until <= now`；`banned` 永不清零。
 */
async function resetExpiredMuteIfNeeded(
  env: Env,
  reportedAddress: string,
  now: number,
): Promise<void> {
  const row = await env.DB.prepare(
    "SELECT state, muted_until FROM address_enforcement WHERE address = ?",
  )
    .bind(reportedAddress)
    .first<{ state: string; muted_until: number | null }>();
  if (
    row === null ||
    row.state !== "muted" ||
    row.muted_until === null ||
    row.muted_until > now
  ) {
    return;
  }
  await env.DB.batch([
    // 再用 EXISTS 守卫一次，避免并发下误删其它请求刚写入的新举报行。
    env.DB.prepare(
      `DELETE FROM reports
        WHERE reported_address = ?
          AND EXISTS (
            SELECT 1 FROM address_enforcement
             WHERE address = ? AND state = 'muted' AND muted_until <= ?
          )`,
    ).bind(reportedAddress, reportedAddress, now),
    env.DB.prepare(
      `DELETE FROM address_enforcement
        WHERE address = ? AND state = 'muted' AND muted_until <= ?`,
    ).bind(reportedAddress, now),
  ]);
}

export async function handleReport(
  request: Request,
  env: Env,
  auth: AccessContext,
  now: number = Date.now(),
): Promise<Response> {
  // 限流 key 与落库统一用 HMAC 派生的举报人哈希，不把明文地址写入 rate_counters；
  // secret 缺失/非法时在限流与任何写库前失败关闭。
  const reporterHash = await reporterAddressHash(env, auth.address);
  // 分钟限流先于解析：非法请求同样消耗配额。
  await enforceRateLimit(
    env,
    "report_sender",
    reporterHash,
    REPORT_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const body = await parseJsonObject(request, REPORT_JSON_BODY_LIMIT_BYTES);
  // 仅接受 `peer` + `category`；任何旧字段或未知字段 → 400 invalid_request。
  assertOnlyKeys(body, ["peer", "category"]);

  const category = body.category;
  if (typeof category !== "string" || !CATEGORIES.has(category)) {
    throw invalidRequest("Invalid category");
  }

  const rawPeer = body.peer;
  if (typeof rawPeer !== "string" || rawPeer === "") {
    throw invalidRequest("Invalid peer address");
  }
  const parsedPeer = parseAddress(rawPeer);
  if (parsedPeer === null) {
    throw invalidRequest("Invalid peer address");
  }
  if (parsedPeer.address === auth.address) {
    throw invalidRequest("Cannot report yourself");
  }
  const reportedAddress = parsedPeer.address;

  // 日配额：限制无效/滥用请求的 DB 开销；csam 仍豁免日限（与处置规则无关）。
  if (category !== "csam") {
    await enforceRateLimit(
      env,
      "report_sender_day",
      reporterHash,
      REPORT_DAILY_RATE_LIMIT,
      RATE_LIMIT_DAY_WINDOW_MS,
    );
  }

  // 禁言到期后的惰性清零必须先于新举报计数。
  await resetExpiredMuteIfNeeded(env, reportedAddress, now);

  const newReportId = crypto.randomUUID();
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO reports
       (report_id, category, reporter_hash, reported_address, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(newReportId, category, reporterHash, reportedAddress, now)
    .run();

  let reportId = newReportId;
  if ((inserted.meta.changes ?? 0) === 0) {
    // 同一举报人重复举报：返回既有 report_id，不推进计数、不改 created_at。
    const existing = await env.DB.prepare(
      `SELECT report_id FROM reports
        WHERE reported_address = ? AND reporter_hash = ?`,
    )
      .bind(reportedAddress, reporterHash)
      .first<{ report_id: string }>();
    if (existing === null) {
      throw new Error("Report row missing after insert-or-ignore");
    }
    reportId = existing.report_id;
  }

  // 自动处置评估（幂等）：失败只记日志，不影响举报落库；计数从 reports 重建。
  await evaluateReportEnforcement(env, reportedAddress, now);

  return jsonResponse({ reportId, receivedAt: now });
}
