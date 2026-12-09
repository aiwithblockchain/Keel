/**
 * 地址目录（冻结稿 §1：`GET /v1/directory/{addr}` 恒 200）。
 *
 * - access token 已在路由层校验；
 * - bech32m 严格校验（HRP keel/keelt、版本 0x01、33B 公钥、canonical 小写；
 *   混合大小写、校验和/版本/HRP 非法 → 400 `invalid_request`，不静默小写化）；
 * - 精确匹配 accounts（目录即账号行）；未知合法地址 `exists:false`、`suites:[]`；
 * - 限流 60 次/小时（IP + 令牌，冻结稿 §3.2）。
 */
import { parseAddress } from "./address";
import { DIRECTORY_RATE_LIMIT, RATE_LIMIT_WINDOW_MS } from "./config";
import type { Env } from "./config";
import type { AccessContext } from "./auth";
import { invalidRequest } from "./errors";
import { jsonResponse } from "./http";
import { clientIp, enforceRateLimit } from "./ratelimit";

export async function handleDirectory(
  request: Request,
  rawAddress: string,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  await enforceRateLimit(
    env,
    "directory_lookup",
    `${clientIp(request)}|${auth.tokenHash}`,
    DIRECTORY_RATE_LIMIT,
    RATE_LIMIT_WINDOW_MS,
  );

  const parsed = parseAddress(rawAddress);
  if (parsed === null) {
    // 严格校验：混合大小写、校验和/版本/HRP 非法一律 400，不做静默纠正。
    throw invalidRequest("Invalid address");
  }

  const row = await env.DB.prepare(
    "SELECT 1 AS found FROM accounts WHERE address = ?",
  )
    .bind(parsed.address)
    .first<{ found: number }>();

  const exists = row !== null;
  return jsonResponse({
    address: parsed.address,
    exists,
    suites: exists ? [1] : [],
  });
}
