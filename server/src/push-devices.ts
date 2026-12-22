/**
 * D31 P2：`POST /v1/devices/push`（push-v1 草案 §2）。
 *
 * - 仅接受该地址当前最新签发的 access token（`resolveLatestAccessToken`），防顶号后
 *   旧设备在旧 access 过期前重新登记推送。
 * - `enabled=true`：按 `(platform, token)` upsert（换账号改绑当前地址并置 1），
 *   同一 D1 batch 删除同 `address`+`platform` 的旧 token 行（MVP 单设备 token 轮换替换）。
 * - `enabled=false`：把该 `address`+`platform` 全部行置 0（覆盖待注销期间 token 轮换，幂等）。
 * - 按地址 30 次/60 秒限流（含注册与关闭）；响应/错误不回显 token 或地址。
 */
import { isAccountDeleting } from "./account-delete-worker";
import type { AccessContext } from "./auth";
import { PUSH_DEVICE_RATE_LIMIT, RATE_LIMIT_MINUTE_WINDOW_MS } from "./config";
import type { Env } from "./config";
import { conflict, invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { enforceRateLimit } from "./ratelimit";

const PUSH_TOKEN_PATTERN = /^[A-Za-z0-9._~:/+\-]{16,4096}$/;

const ACTOR_WRITE_GUARD = `EXISTS (SELECT 1 FROM accounts WHERE address = ?)
  AND NOT EXISTS (
    SELECT 1 FROM deletion_jobs
     WHERE address = ? AND status IN ('pending', 'running')
  )`;

async function pushWriteAllowed(env: Env, address: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM accounts WHERE address = ?) AS account_exists,
            EXISTS (
              SELECT 1 FROM deletion_jobs
               WHERE address = ? AND status IN ('pending', 'running')
            ) AS deleting`,
  )
    .bind(address, address)
    .first<{ account_exists: number; deleting: number }>();
  return (row?.account_exists ?? 0) === 1 && (row?.deleting ?? 0) === 0;
}

async function assertPushWriteAllowed(env: Env, address: string): Promise<void> {
  if (!(await pushWriteAllowed(env, address))) {
    throw conflict();
  }
}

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
  if (await isAccountDeleting(env, auth.address)) {
    throw conflict();
  }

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
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO push_tokens
           (platform, token, address, push_enabled, created_at, updated_at)
         SELECT ?, ?, ?, 1, ?, ?
          WHERE ${ACTOR_WRITE_GUARD}
         ON CONFLICT(platform, token) DO UPDATE SET
           address = excluded.address,
           push_enabled = 1,
           updated_at = excluded.updated_at
         WHERE ${ACTOR_WRITE_GUARD}`,
      ).bind(
        platform,
        token,
        auth.address,
        now,
        now,
        auth.address,
        auth.address,
        auth.address,
        auth.address,
      ),
      env.DB.prepare(
        `DELETE FROM push_tokens
          WHERE address = ? AND platform = ? AND token <> ?
            AND ${ACTOR_WRITE_GUARD}`,
      ).bind(
        auth.address,
        platform,
        token,
        auth.address,
        auth.address,
      ),
    ]);
    const totalChanges = results.reduce(
      (sum, result) => sum + (result.meta.changes ?? 0),
      0,
    );
    if (totalChanges === 0) {
      await assertPushWriteAllowed(env, auth.address);
    }
  } else {
    // MVP 单设备：同地址同平台至多一行有效登记（注册时已删同地址同平台旧行）。
    // 按 address+platform 停用而非精确匹配 token，覆盖 OS 轮换 token 后客户端
    // 在 pending_unregister/权限丢失/登出重试时携带新 token 注销旧行的场景。
    const result = await env.DB.prepare(
      `UPDATE push_tokens SET push_enabled = 0, updated_at = ?
        WHERE address = ? AND platform = ? AND ${ACTOR_WRITE_GUARD}`,
    )
      .bind(now, auth.address, platform, auth.address, auth.address)
      .run();
    if ((result.meta.changes ?? 0) === 0) {
      await assertPushWriteAllowed(env, auth.address);
    }
  }

  return jsonResponse({ ok: true });
}
