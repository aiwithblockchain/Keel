/**
 * D31 P2：`POST /v1/devices/push`（push-v1 草案 §2）。
 *
 * - 仅接受该地址当前最新签发的 access token（`resolveLatestAccessToken`），防顶号后
 *   旧设备在旧 access 过期前重新登记推送。
 * - `enabled=true`：按 `(platform, token)` upsert（换账号改绑当前地址并置 1），
 *   同一 D1 batch 删除同 `address`+`platform` 的旧 token 行（MVP 单设备 token 轮换替换）。
 * - `enabled=false`：仅把 `address`+`platform`+`token` 行置 0（幂等，不存在也 200）。
 * - 按地址 30 次/60 秒限流（含注册与关闭）；响应/错误不回显 token 或地址。
 */
import type { AccessContext } from "./auth";
import { PUSH_DEVICE_RATE_LIMIT, RATE_LIMIT_MINUTE_WINDOW_MS } from "./config";
import type { Env } from "./config";
import { invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { enforceRateLimit } from "./ratelimit";

const PUSH_TOKEN_PATTERN = /^[A-Za-z0-9._~:/+\-]{16,4096}$/;

export async function handleRegisterPushDevice(
  request: Request,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  // 限流先于解析：与举报一致，非法请求同样消耗配额，避免绕过计数。
  await enforceRateLimit(
    env,
    "push_device",
    auth.address,
    PUSH_DEVICE_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const body = await parseJsonObject(request);
  assertOnlyKeys(body, ["platform", "token", "enabled"]);

  const platform = body.platform;
  if (platform !== "ios" && platform !== "android") {
    throw invalidRequest("platform must be ios or android");
  }
  const token = body.token;
  if (typeof token !== "string" || !PUSH_TOKEN_PATTERN.test(token)) {
    throw invalidRequest("Invalid token");
  }
  const enabled = body.enabled;
  if (typeof enabled !== "boolean") {
    throw invalidRequest("enabled must be a boolean");
  }

  const now = Date.now();
  if (enabled) {
    // 单批原子：upsert 换绑/开启，并删除同地址同平台的其他 token 行（token 轮换替换）。
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO push_tokens
           (platform, token, address, push_enabled, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(platform, token) DO UPDATE SET
           address = excluded.address,
           push_enabled = 1,
           updated_at = excluded.updated_at`,
      ).bind(platform, token, auth.address, now, now),
      env.DB.prepare(
        "DELETE FROM push_tokens WHERE address = ? AND platform = ? AND token <> ?",
      ).bind(auth.address, platform, token),
    ]);
  } else {
    await env.DB.prepare(
      `UPDATE push_tokens SET push_enabled = 0, updated_at = ?
        WHERE address = ? AND platform = ? AND token = ?`,
    )
      .bind(now, auth.address, platform, token)
      .run();
  }

  return jsonResponse({ ok: true });
}
