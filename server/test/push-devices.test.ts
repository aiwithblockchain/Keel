/**
 * D31 P2：`POST /v1/devices/push`（push-v1 草案 §2/§4）。
 *
 * 覆盖：鉴权（含仅最新 access token）、字段校验（不回声 token）、upsert/幂等/换绑/
 * 同平台轮换替换、关闭幂等、30 次/60 秒限流、verify 清理、账号删除清理。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { deriveAddress } from "../src/address";
import { runAccountDeletionJobs } from "../src/account-delete-worker";
import { loginSigningBytes } from "../src/auth";
import type { Env } from "../src/config";
import {
  BASE,
  alignToRateWindow,
  b64url,
  fromB64url,
  login,
  post,
  type Account,
} from "./ws-helpers";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM push_tokens"),
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM refresh_tokens"),
    env.DB.prepare("DELETE FROM refresh_rotations"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM devices"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
});

const IOS_TOKEN = "a".repeat(64);
const IOS_TOKEN_2 = "b".repeat(64);
const ANDROID_TOKEN = "c:APA91b".padEnd(64, "d");
const OTHER_TOKEN = "e".repeat(64);

interface PushRow {
  platform: string;
  token: string;
  address: string;
  push_enabled: number;
  created_at: number;
  updated_at: number;
}

async function pushRows(): Promise<PushRow[]> {
  const rows = await env.DB.prepare(
    "SELECT platform, token, address, push_enabled, created_at, updated_at FROM push_tokens ORDER BY platform, token",
  ).all<PushRow>();
  return rows.results ?? [];
}

async function loginFull(
  seed: number,
): Promise<Account & { refreshToken: string }> {
  const priv = new Uint8Array(32).fill(seed);
  const pk = secp256k1.getPublicKey(priv, true);
  const address = deriveAddress(pk);
  const challenge = await post("/v1/auth/challenge", { pk: b64url(pk) });
  expect(challenge.status).toBe(200);
  const issued = (await challenge.json()) as {
    challengeId: string;
    challenge: string;
    iat: number;
  };
  const sig = b64url(
    secp256k1.sign(
      loginSigningBytes({
        publicKey: pk,
        challenge: fromB64url(issued.challenge),
        iat: issued.iat,
      }),
      priv,
    ),
  );
  const verify = await post("/v1/auth/verify", {
    challengeId: issued.challengeId,
    sig,
  });
  expect(verify.status).toBe(200);
  const tokens = (await verify.json()) as {
    accessToken: string;
    refreshToken: string;
  };
  return {
    priv,
    pk,
    address,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
  };
}

function register(
  token: string | undefined,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return post("/v1/devices/push", body, token, extraHeaders);
}

function errorCode(response: Response): Promise<string> {
  return response
    .json()
    .then((body) => (body as { error: { code: string } }).error.code);
}

describe("POST /v1/devices/push", () => {
  it("requires a valid access token", async () => {
    const missing = await register(undefined, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(missing.status).toBe(401);
    expect(await errorCode(missing)).toBe("unauthorized");

    const bogus = await register("not-a-real-token", {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(bogus.status).toBe(401);
    expect(await errorCode(bogus)).toBe("unauthorized");
    expect(await pushRows()).toEqual([]);
  });

  it("rejects invalid payloads with invalid_request without echoing the token", async () => {
    const account = await login(0xc0);
    const secretToken = "secret_token_value_1234567890";

    const badBodies: unknown[] = [
      { platform: "iOS", token: IOS_TOKEN, enabled: true },
      { platform: "web", token: IOS_TOKEN, enabled: true },
      { token: IOS_TOKEN, enabled: true },
      { platform: "ios", token: "short", enabled: true },
      { platform: "ios", token: `${secretToken} with space`, enabled: true },
      { platform: "ios", token: `${secretToken}\n`, enabled: true },
      { platform: "ios", token: 1234567890123456, enabled: true },
      { platform: "ios", token: "x".repeat(4097), enabled: true },
      { platform: "ios", token: IOS_TOKEN, enabled: "true" },
      { platform: "ios", token: IOS_TOKEN },
      { platform: "ios", token: IOS_TOKEN, enabled: true, address: account.address },
      { platform: "ios", token: secretToken, enabled: true, extra: 1 },
    ];
    for (const body of badBodies) {
      const response = await register(account.accessToken, body);
      expect(response.status).toBe(400);
      const text = await response.clone().text();
      expect(await errorCode(response)).toBe("invalid_request");
      expect(text).not.toContain("secret_token");
    }

    const wrongContentType = await SELF.fetch(`${BASE}/v1/devices/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${account.accessToken}`,
        "content-type": "text/plain",
      },
      body: JSON.stringify({ platform: "ios", token: IOS_TOKEN, enabled: true }),
    });
    expect(wrongContentType.status).toBe(400);
    expect(await pushRows()).toEqual([]);
  });

  it("registers idempotently and replaces older tokens on the same platform", async () => {
    const account = await login(0xc1);
    const first = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const firstText = await first.text();
    expect(JSON.parse(firstText)).toEqual({ ok: true });
    expect(firstText).not.toContain(IOS_TOKEN);

    const rowsAfterFirst = await pushRows();
    expect(rowsAfterFirst).toHaveLength(1);
    expect(rowsAfterFirst[0]).toMatchObject({
      platform: "ios",
      token: IOS_TOKEN,
      address: account.address,
      push_enabled: 1,
    });
    const createdAt = rowsAfterFirst[0]?.created_at;

    // 重复注册幂等：行数不变、created_at 保留、updated_at 刷新。
    await env.DB.prepare("UPDATE push_tokens SET updated_at = 1").run();
    const again = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(again.status).toBe(200);
    const rowsAfterAgain = await pushRows();
    expect(rowsAfterAgain).toHaveLength(1);
    expect(rowsAfterAgain[0]?.created_at).toBe(createdAt);
    expect(rowsAfterAgain[0]?.updated_at).toBeGreaterThan(1);

    // 同地址同平台轮换：旧 token 行被同 batch 删除。
    const rotated = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(rotated.status).toBe(200);
    expect(await pushRows()).toEqual([
      expect.objectContaining({
        platform: "ios",
        token: IOS_TOKEN_2,
        address: account.address,
        push_enabled: 1,
      }),
    ]);

    // 另一平台互不影响。
    const android = await register(account.accessToken, {
      platform: "android",
      token: ANDROID_TOKEN,
      enabled: true,
    });
    expect(android.status).toBe(200);
    const rowsAfterAndroid = await pushRows();
    expect(rowsAfterAndroid.map((row) => `${row.platform}:${row.token}`)).toEqual([
      `android:${ANDROID_TOKEN}`,
      `ios:${IOS_TOKEN_2}`,
    ]);
  });

  it("rebinds a token registered by another address without leaking the old binding", async () => {
    const first = await login(0xc2);
    const second = await login(0xc3);
    await register(first.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });

    const rebind = await register(second.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(rebind.status).toBe(200);
    expect(await rebind.json()).toEqual({ ok: true });
    const rows = await pushRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      platform: "ios",
      token: IOS_TOKEN,
      address: second.address,
      push_enabled: 1,
    });
  });

  it("disables a token idempotently without touching other rows", async () => {
    const account = await login(0xc4);
    const other = await login(0xc5);
    await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    await register(account.accessToken, {
      platform: "android",
      token: ANDROID_TOKEN,
      enabled: true,
    });
    await register(other.accessToken, {
      platform: "ios",
      token: OTHER_TOKEN,
      enabled: true,
    });
    await env.DB.prepare("UPDATE push_tokens SET updated_at = 1").run();

    const disabled = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: false,
    });
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ ok: true });

    const rows = await pushRows();
    const iosRow = rows.find((row) => row.platform === "ios" && row.token === IOS_TOKEN);
    expect(iosRow?.push_enabled).toBe(0);
    expect(iosRow?.updated_at).toBeGreaterThan(1);
    // 其他平台与别的地址的行不受影响。
    expect(
      rows.find((row) => row.platform === "android" && row.token === ANDROID_TOKEN)
        ?.push_enabled,
    ).toBe(1);
    expect(
      rows.find((row) => row.platform === "ios" && row.token === OTHER_TOKEN)
        ?.push_enabled,
    ).toBe(1);

    // 重复关闭幂等；不存在的 token 也 200 且不建行。
    const repeat = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: false,
    });
    expect(repeat.status).toBe(200);
    const unknown = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: false,
    });
    expect(unknown.status).toBe(200);
    expect(await pushRows()).toHaveLength(3);

    // 用别人的 token 关闭不影响对方行（WHERE address 限定）。
    const foreign = await register(account.accessToken, {
      platform: "ios",
      token: OTHER_TOKEN,
      enabled: false,
    });
    expect(foreign.status).toBe(200);
    expect(
      (await pushRows()).find((row) => row.token === OTHER_TOKEN)?.push_enabled,
    ).toBe(1);
  });

  it("accepts only the latest issued access token for the address", async () => {
    const first = await loginFull(0xc6);
    const initial = await register(first.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(initial.status).toBe(200);
    expect(await pushRows()).toHaveLength(1);

    // 同一把钥匙再次登录（顶号）：旧 access 对普通端点仍有效，但不再是「最新签发」。
    const second = await loginFull(0xc6);
    const oldOnRegularRoute = await SELF.fetch(`${BASE}/v1/requests`, {
      method: "GET",
      headers: { authorization: `Bearer ${first.accessToken}` },
    });
    expect(oldOnRegularRoute.status).toBe(200);

    const stale = await register(first.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(stale.status).toBe(401);
    expect(await errorCode(stale)).toBe("unauthorized");
    // 新登录同批清空该地址全部 push_tokens。
    expect(await pushRows()).toEqual([]);

    const fresh = await register(second.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(fresh.status).toBe(200);

    // refresh 换新 access 后，旧 access 同样被拒绝。
    const refreshed = await post("/v1/auth/refresh", {
      refreshToken: second.refreshToken,
    });
    expect(refreshed.status).toBe(200);
    const refreshedTokens = (await refreshed.json()) as { accessToken: string };
    const staleAfterRefresh = await register(second.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(staleAfterRefresh.status).toBe(401);
    const latest = await register(refreshedTokens.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(latest.status).toBe(200);
  });

  it("reuses the winner access across refresh replays and keeps push latest semantics", async () => {
    const first = await loginFull(0xcc);
    const refreshed = await post("/v1/auth/refresh", {
      refreshToken: first.refreshToken,
    });
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as {
      address: string;
      accessToken: string;
      accessExpiresAt: number;
      refreshToken: string;
      refreshExpiresAt: number;
    };

    const countAccess = async (): Promise<number> => {
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM access_tokens WHERE address = ?",
      )
        .bind(first.address)
        .first<{ count: number }>();
      return row?.count ?? 0;
    };
    // 登录 + 本次 refresh 胜者 = 2 行。
    const accessBefore = await countAccess();
    expect(accessBefore).toBe(2);

    for (let index = 0; index < 3; index += 1) {
      const replay = await post("/v1/auth/refresh", {
        refreshToken: first.refreshToken,
      });
      expect(replay.status).toBe(200);
      const body = (await replay.json()) as {
        refreshToken: string;
        accessToken: string;
        accessExpiresAt: number;
      };
      expect(body.refreshToken).toBe(rotated.refreshToken);
      expect(body.accessToken).toBe(rotated.accessToken);
      expect(body.accessExpiresAt).toBe(rotated.accessExpiresAt);
    }
    // 多次重放不新增 access_tokens 行、不递增 issued_at。
    expect(await countAccess()).toBe(accessBefore);

    // 窗内最早一次（胜者响应）拿到的 access 仍是最新签发，可登记推送。
    const earliest = await register(rotated.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(earliest.status).toBe(200);

    // refresh 之前的旧登录 access 已非最新，push 仍 401。
    const staleLogin = await register(first.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(staleLogin.status).toBe(401);
    expect(await errorCode(staleLogin)).toBe("unauthorized");

    // 真实新 refresh 胜者后，上一代 access 不能登记推送；新 access 200。
    const next = await post("/v1/auth/refresh", {
      refreshToken: rotated.refreshToken,
    });
    expect(next.status).toBe(200);
    const nextTokens = (await next.json()) as { accessToken: string };
    const staleAfterRotation = await register(rotated.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(staleAfterRotation.status).toBe(401);
    const freshAfterRotation = await register(nextTokens.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(freshAfterRotation.status).toBe(200);

    // 真实新登录（顶号）后，上一代 access 不能登记推送；新登录 access 200。
    const relogin = await loginFull(0xcc);
    expect(relogin.address).toBe(first.address);
    const staleAfterLogin = await register(nextTokens.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(staleAfterLogin.status).toBe(401);
    const freshAfterLogin = await register(relogin.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(freshAfterLogin.status).toBe(200);
  });

  it("clears push tokens when the account is deleted", async () => {
    const target = await login(0xc7);
    const bystander = await login(0xc8);
    await register(target.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    await register(target.accessToken, {
      platform: "android",
      token: ANDROID_TOKEN,
      enabled: true,
    });
    await register(bystander.accessToken, {
      platform: "ios",
      token: OTHER_TOKEN,
      enabled: true,
    });

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO deletion_jobs
         (task_id, address, nonce, status, accepted_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), target.address, now - 1000, now - 1000, now - 1000)
      .run();
    await runAccountDeletionJobs(env, now);

    const rows = await pushRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      platform: "ios",
      token: OTHER_TOKEN,
      address: bystander.address,
      push_enabled: 1,
    });
  });

  function withPushDeleteHook(
    hook: (callIndex: number) => Promise<void> | void,
  ): { hookedEnv: Env; pushDeletes: () => number } {
    let calls = 0;
    const db = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith("DELETE FROM push_tokens")) return statement;
            return new Proxy(statement, {
              get(stmtTarget, stmtProp) {
                if (stmtProp === "bind") {
                  return (...args: unknown[]) => {
                    const bound = stmtTarget.bind(...args);
                    return new Proxy(bound, {
                      get(boundTarget, boundProp) {
                        if (boundProp === "run") {
                          return async () => {
                            calls += 1;
                            const result = await boundTarget.run();
                            await hook(calls);
                            return result;
                          };
                        }
                        const value = Reflect.get(
                          boundTarget,
                          boundProp,
                          boundTarget,
                        );
                        return typeof value === "function"
                          ? value.bind(boundTarget)
                          : value;
                      },
                    });
                  };
                }
                const value = Reflect.get(stmtTarget, stmtProp, stmtTarget);
                return typeof value === "function"
                  ? value.bind(stmtTarget)
                  : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const hookedEnv = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "DB") return db;
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as Env;
    return { hookedEnv, pushDeletes: () => calls };
  }

  it("tail-sweeps push tokens inserted while account deletion is running", async () => {
    const target = await login(0xca);
    await register(target.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO deletion_jobs
         (task_id, address, nonce, status, accepted_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), target.address, now - 1000, now - 1000, now - 1000)
      .run();
    const { hookedEnv, pushDeletes } = withPushDeleteHook(async (callIndex) => {
      if (callIndex === 1) {
        // 模拟删号期间并发新注册写入的 push token（主清理之后）。
        await env.DB.prepare(
          `INSERT INTO push_tokens
             (platform, token, address, push_enabled, created_at, updated_at)
           VALUES ('android', ?, ?, 1, ?, ?)`,
        )
          .bind(ANDROID_TOKEN, target.address, now, now)
          .run();
      }
    });
    await runAccountDeletionJobs(hookedEnv, now);
    expect(pushDeletes()).toBe(2);
    expect(await pushRows()).toEqual([]);
    const job = await env.DB.prepare(
      "SELECT status FROM deletion_jobs",
    ).first<{ status: string }>();
    expect(job?.status).toBe("done");
  });

  it("does not mark the deletion job done when the tail push_tokens delete fails", async () => {
    const target = await login(0xcb);
    await register(target.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO deletion_jobs
         (task_id, address, nonce, status, accepted_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), target.address, now - 1000, now - 1000, now - 1000)
      .run();
    const { hookedEnv, pushDeletes } = withPushDeleteHook((callIndex) => {
      if (callIndex === 2) throw new Error("tail delete failed");
    });
    await runAccountDeletionJobs(hookedEnv, now);
    expect(pushDeletes()).toBe(2);
    const job = await env.DB.prepare(
      "SELECT status, attempts FROM deletion_jobs",
    ).first<{ status: string; attempts: number }>();
    expect(job?.status).toBe("pending");
    expect(job?.attempts).toBe(1);
  });

  it("clears all platforms on verify and rejects stale access after a cross-platform switch", async () => {
    const first = await loginFull(0xd0);
    const ios = await register(first.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(ios.status).toBe(200);
    expect(await pushRows()).toHaveLength(1);

    // 换机顶号（另一平台重新登录同一把钥匙）：verify 同批清空该地址全部平台行。
    const second = await loginFull(0xd0);
    expect(second.address).toBe(first.address);
    expect(await pushRows()).toEqual([]);

    // 旧设备旧 access 不能重新登记。
    const staleIos = await register(first.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(staleIos.status).toBe(401);

    // 新设备（Android）注册自己的 token。
    const freshAndroid = await register(second.accessToken, {
      platform: "android",
      token: ANDROID_TOKEN,
      enabled: true,
    });
    expect(freshAndroid.status).toBe(200);
    const rows = await pushRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      platform: "android",
      token: ANDROID_TOKEN,
      address: second.address,
      push_enabled: 1,
    });

    // 旧设备旧 access 用 Android token 注册同样 401，且不改库。
    const staleAndroid = await register(first.accessToken, {
      platform: "android",
      token: ANDROID_TOKEN,
      enabled: true,
    });
    expect(staleAndroid.status).toBe(401);
    expect(await pushRows()).toHaveLength(1);
  });

  it("verify clears the address's push tokens across platforms", async () => {
    const first = await loginFull(0xd1);
    const ios = await register(first.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(ios.status).toBe(200);
    const android = await register(first.accessToken, {
      platform: "android",
      token: ANDROID_TOKEN,
      enabled: true,
    });
    expect(android.status).toBe(200);
    expect(await pushRows()).toHaveLength(2);

    const second = await loginFull(0xd1);
    expect(second.address).toBe(first.address);
    expect(await pushRows()).toEqual([]);
  });

  it("disables the stored row when unregistering with a rotated token", async () => {
    const account = await login(0xd2);
    const initial = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    expect(initial.status).toBe(200);

    // 待注销期间 OS 轮换 token：重试携带新 token 发 enabled=false，旧行仍须停用。
    const rotated = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: false,
    });
    expect(rotated.status).toBe(200);
    const rows = await pushRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      platform: "ios",
      token: IOS_TOKEN,
      address: account.address,
      push_enabled: 0,
    });
  });

  it("scopes unregister to the caller's address and platform", async () => {
    const account = await login(0xd3);
    const other = await login(0xd4);
    await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN,
      enabled: true,
    });
    await register(account.accessToken, {
      platform: "android",
      token: ANDROID_TOKEN,
      enabled: true,
    });
    await register(other.accessToken, {
      platform: "ios",
      token: OTHER_TOKEN,
      enabled: true,
    });

    const disabled = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: false,
    });
    expect(disabled.status).toBe(200);
    let rows = await pushRows();
    expect(rows.find((row) => row.token === IOS_TOKEN)?.push_enabled).toBe(0);
    expect(rows.find((row) => row.token === ANDROID_TOKEN)?.push_enabled).toBe(1);
    expect(rows.find((row) => row.token === OTHER_TOKEN)?.push_enabled).toBe(1);

    // 用别人地址的 token 关闭不影响对方行。
    const foreign = await register(account.accessToken, {
      platform: "ios",
      token: OTHER_TOKEN,
      enabled: false,
    });
    expect(foreign.status).toBe(200);
    rows = await pushRows();
    expect(rows.find((row) => row.token === OTHER_TOKEN)?.push_enabled).toBe(1);
  });

  it("rate limits registrations to 30 per 60 seconds per address", async () => {
    await alignToRateWindow();
    const account = await login(0xc9);
    for (let index = 0; index < 30; index += 1) {
      const response = await register(account.accessToken, {
        platform: "ios",
        token: IOS_TOKEN,
        enabled: index % 2 === 0,
      });
      expect(response.status).toBe(200);
    }
    const limited = await register(account.accessToken, {
      platform: "ios",
      token: IOS_TOKEN_2,
      enabled: true,
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    const body = (await limited.json()) as {
      error: { code: string; retryAfterMs?: number };
    };
    expect(body.error.code).toBe("rate_limited");
    expect(body.error.retryAfterMs).toBeTypeOf("number");
    // 被限流的请求不写库。
    expect((await pushRows()).some((row) => row.token === IOS_TOKEN_2)).toBe(false);
  }, 30_000);
});
