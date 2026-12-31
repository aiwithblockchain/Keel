/**
 * 账号删除 Stage 1（v10）：状态端点、pending/running 拦截、WS 4401/4409、
 * 受理 waitUntil、fail-closed 吊销、租约并发、R2 批量与残留校验重试。
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  accountDeleteSigningBytes,
  handleAccountDelete,
} from "../src/account-delete";
import {
  runAccountDeletionJobs,
  runClaimedJob,
} from "../src/account-delete-worker";
import type { AppStoreTransaction } from "../src/appstore-api";
import { deriveAddress } from "../src/address";
import {
  handleRefresh,
  handleVerify,
  loginSigningBytes,
} from "../src/auth";
import {
  ACCOUNT_DELETE_LEASE_MS,
  ACCOUNT_DELETE_STATUS_RATE_LIMIT,
  WS_HUB_NAME,
} from "../src/config";
import type { Env } from "../src/config";
import {
  applyAppStoreTransaction,
  ensureAppAccountToken,
  markUpgradedTransactions,
  readMembership,
  updateRenewalState,
} from "../src/membership";
import { sha256Hex } from "../src/tokens";
import {
  BASE,
  authenticate,
  b64url,
  connectWs,
  fromB64url,
  login,
  post,
  waitForClose,
  waitForMessage,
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
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM reports"),
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM media_objects"),
    env.DB.prepare("DELETE FROM media_tombstones"),
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM app_store_transactions"),
    env.DB.prepare("DELETE FROM app_store_renewal_state"),
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM app_store_notifications"),
    env.DB.prepare("DELETE FROM devices"),
    env.DB.prepare("DELETE FROM message_receipts"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM push_tokens"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM refresh_rotations"),
    env.DB.prepare("DELETE FROM refresh_tokens"),
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM address_enforcement"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
  const listed = await env.MEDIA.list();
  await Promise.all(listed.objects.map((object) => env.MEDIA.delete(object.key)));
});

interface JobRow {
  task_id: string;
  address: string;
  nonce: string | null;
  status: string;
  accepted_at: number;
  completed_at: number | null;
  attempts: number;
  last_error: string | null;
  lease_until: number | null;
  lease_owner: string | null;
}

async function count(sql: string, ...args: unknown[]): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`)
    .bind(...args)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function jobRow(taskId: string): Promise<JobRow | null> {
  return env.DB.prepare("SELECT * FROM deletion_jobs WHERE task_id = ?")
    .bind(taskId)
    .first<JobRow>();
}

async function insertJob(
  address: string,
  options: {
    taskId?: string;
    status?: string;
    nonce?: string | null;
    acceptedAt?: number;
    updatedAt?: number;
    completedAt?: number | null;
    attempts?: number;
    leaseUntil?: number | null;
    leaseOwner?: string | null;
    lastError?: string | null;
  } = {},
): Promise<string> {
  const taskId = options.taskId ?? crypto.randomUUID();
  const acceptedAt = options.acceptedAt ?? Date.now();
  const updatedAt = options.updatedAt ?? acceptedAt;
  await env.DB.prepare(
    `INSERT INTO deletion_jobs
       (task_id, address, nonce, status, accepted_at, created_at, updated_at,
        completed_at, attempts, lease_until, lease_owner, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      taskId,
      address,
      options.nonce ?? null,
      options.status ?? "pending",
      acceptedAt,
      acceptedAt,
      updatedAt,
      options.completedAt ?? null,
      options.attempts ?? 0,
      options.leaseUntil ?? null,
      options.leaseOwner ?? null,
      options.lastError ?? null,
    )
    .run();
  return taskId;
}

function nonceBytes(fill = 0x11): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.fill(fill);
  return bytes;
}

function signDelete(account: Account, challenge: string, nonce: Uint8Array): string {
  return b64url(
    secp256k1.sign(
      accountDeleteSigningBytes({
        publicKey: account.pk,
        challenge: fromB64url(challenge),
        nonce,
      }),
      account.priv,
    ),
  );
}

interface FullAccount extends Account {
  refreshToken: string;
}

async function loginFull(seed: number): Promise<FullAccount> {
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
  return { priv, pk, address, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

async function statusRequest(
  body: unknown,
  ip = "198.51.100.10",
): Promise<Response> {
  return post("/v1/account/delete/status", body, undefined, {
    "cf-connecting-ip": ip,
  });
}

function hookJsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 仅替换 env.DB.prepare 的指定 SQL（run 可拦截/替换），其余透传真实 D1。 */
function withDbRunHook(
  baseEnv: Env,
  match: (sql: string) => boolean,
  onRun: (
    inner: () => Promise<D1Result>,
    sql: string,
  ) => Promise<D1Result>,
): Env {
  const db = new Proxy(baseEnv.DB, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!match(sql)) return statement;
          return new Proxy(statement, {
            get(stmtTarget, stmtProp) {
              if (stmtProp === "bind") {
                return (...args: unknown[]) => {
                  const bound = stmtTarget.bind(...args);
                  return new Proxy(bound, {
                    get(boundTarget, boundProp) {
                      if (boundProp === "run") {
                        return () => onRun(() => boundTarget.run(), sql);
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
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "DB") return db;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

/** 在匹配的写语句执行前插入 active deletion job（模拟预检查后的 TOCTOU 竞态）。 */
function withActiveInsertedOnRun(
  baseEnv: Env,
  match: (sql: string) => boolean,
  address: string,
  now: number,
): Env {
  let inserted = false;
  return withDbRunHook(baseEnv, match, async (inner, sql) => {
    if (!inserted) {
      inserted = true;
      const taskId = crypto.randomUUID();
      await baseEnv.DB.prepare(
        `INSERT INTO deletion_jobs
           (task_id, address, nonce, status, accepted_at, created_at, updated_at)
         VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
      )
        .bind(taskId, address, now, now, now)
        .run();
    }
    return inner();
  });
}

/** 在 DB.batch 执行前插入 active deletion job（模拟 applyAppStoreTransaction batch 竞态）。 */
function withActiveInsertedBeforeBatch(
  baseEnv: Env,
  address: string,
  now: number,
): Env {
  let inserted = false;
  const db = new Proxy(baseEnv.DB, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!inserted) {
            inserted = true;
            const taskId = crypto.randomUUID();
            await baseEnv.DB.prepare(
              `INSERT INTO deletion_jobs
                 (task_id, address, nonce, status, accepted_at, created_at, updated_at)
               VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
            )
              .bind(taskId, address, now, now, now)
              .run();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "DB") return db;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

async function insertAccountRow(address: string, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO accounts (address, updated_at) VALUES (?, ?)",
  )
    .bind(address, now)
    .run();
}

function testMembershipTx(
  transactionId: string,
  originalTransactionId: string,
  appAccountToken: string,
  now: number,
): AppStoreTransaction {
  return {
    transactionId,
    originalTransactionId,
    productId: "keel.membership.annual",
    environment: "Production",
    purchaseDate: now - 1_000,
    expiresDate: now + 86_400_000,
    revocationDate: null,
    revocationReason: null,
    appAccountToken,
    rawSha256: "a".repeat(64),
  };
}

/** 仅覆盖 MEDIA 的 list/delete（避免原生 R2 品牌校验）。 */
function withMediaHook(
  baseEnv: Env,
  deleteImpl: (keys: string | string[]) => Promise<void>,
): Env {
  const media = {
    list: (options?: R2ListOptions) => baseEnv.MEDIA.list(options),
    delete: deleteImpl,
  };
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "MEDIA") return media;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

/** 用包装 MAILBOX 观察/干预 sessionReplaced（删除流程开头执行）。 */
function withMailboxHook(
  baseEnv: Env,
  before: (address: string) => Promise<void> | void,
  after: (address: string) => Promise<void> | void = () => {},
): Env {
  const mailbox = {
    idFromName: (name: string) => baseEnv.MAILBOX.idFromName(name),
    get: (id: DurableObjectId) => {
      const hub = baseEnv.MAILBOX.get(id);
      return {
        sessionReplaced: async (address: string, at: number) => {
          await before(address);
          try {
            return await hub.sessionReplaced(address, at);
          } finally {
            await after(address);
          }
        },
      };
    },
  };
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "MAILBOX") return mailbox;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

describe("migration 0019 and status endpoint", () => {
  it("applies lease columns and active/status indexes", async () => {
    const columns = await env.DB.prepare(
      "PRAGMA table_info(deletion_jobs)",
    ).all<{ name: string }>();
    const names = columns.results.map((row) => row.name);
    expect(names).toContain("lease_until");
    expect(names).toContain("lease_owner");

    const indexes = await env.DB.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'deletion_jobs'",
    ).all<{ name: string; sql: string | null }>();
    const byName = new Map(indexes.results.map((row) => [row.name, row.sql ?? ""]));
    expect(byName.has("deletion_jobs_one_pending_idx")).toBe(false);
    const activeSql = byName.get("deletion_jobs_one_active_idx") ?? "";
    expect(activeSql).toContain("UNIQUE INDEX");
    expect(activeSql).toContain("pending");
    expect(activeSql).toContain("running");
    expect(byName.has("deletion_jobs_address_nonce_accepted_idx")).toBe(true);

    const address = "kl1uniqueactive";
    const now = Date.now();
    await insertJob(address, { status: "pending", acceptedAt: now });
    await expect(
      insertJob(address, { status: "running", acceptedAt: now + 1 }),
    ).rejects.toThrow();
  });

  it("returns each job status with no-store and without sensitive fields", async () => {
    const address = "kl1statusaddr";
    const nonce = b64url(nonceBytes(0x21));
    const cases: Array<{
      status: string;
      acceptedAt: number;
      updatedAt: number;
      completedAt: number | null;
    }> = [
      { status: "pending", acceptedAt: 1000, updatedAt: 1100, completedAt: null },
      { status: "running", acceptedAt: 2000, updatedAt: 2100, completedAt: null },
      { status: "done", acceptedAt: 3000, updatedAt: 3300, completedAt: 3100 },
      { status: "failed", acceptedAt: 4000, updatedAt: 4300, completedAt: 4100 },
    ];
    for (const item of cases) {
      await env.DB.prepare("DELETE FROM deletion_jobs").run();
      await insertJob(address, {
        status: item.status,
        nonce,
        acceptedAt: item.acceptedAt,
        updatedAt: item.updatedAt,
        completedAt: item.completedAt,
        lastError: "secret-error-detail",
      });
      const response = await statusRequest({ address, nonce });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const raw = await response.text();
      expect(raw).not.toContain(address);
      expect(raw).not.toContain("secret-error-detail");
      const body = JSON.parse(raw) as Record<string, unknown>;
      expect(body).toEqual({
        status: item.status,
        acceptedAt: item.acceptedAt,
        updatedAt: item.updatedAt,
        ...(item.completedAt === null ? {} : { completedAt: item.completedAt }),
      });
      expect(Object.keys(body).sort()).toEqual(
        item.completedAt === null
          ? ["acceptedAt", "status", "updatedAt"]
          : ["acceptedAt", "completedAt", "status", "updatedAt"],
      );
    }
  });

  it("picks the newest accepted_at for the same address and nonce", async () => {
    const address = "kl1statuslatest";
    const nonce = b64url(nonceBytes(0x22));
    await insertJob(address, {
      status: "done",
      nonce,
      acceptedAt: 100,
      updatedAt: 120,
      completedAt: 110,
    });
    await insertJob(address, {
      status: "pending",
      nonce,
      acceptedAt: 500,
      updatedAt: 550,
    });
    const response = await statusRequest({ address, nonce });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "pending",
      acceptedAt: 500,
      updatedAt: 550,
    });
  });

  it("breaks accepted_at ties by latest rowid", async () => {
    const address = "kl1statustie";
    const nonce = b64url(nonceBytes(0x27));
    await insertJob(address, {
      status: "done",
      nonce,
      acceptedAt: 1000,
      updatedAt: 1000,
      completedAt: 1000,
    });
    await insertJob(address, {
      status: "pending",
      nonce,
      acceptedAt: 1000,
      updatedAt: 1500,
    });
    const response = await statusRequest({ address, nonce });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "pending",
      acceptedAt: 1000,
      updatedAt: 1500,
    });
  });

  it("validates canonical nonce and rejects extra keys/types with 400", async () => {
    const address = "kl1statusbad";
    const canonical = b64url(nonceBytes(0));
    // 16B 全零的 canonical 为 22 个 A；改末位 B 解码仍 16B 但非 canonical。
    const nonCanonical = `${canonical.slice(0, -1)}B`;
    expect(nonCanonical).not.toBe(canonical);

    const invalidBodies: unknown[] = [
      { address, nonce: nonCanonical },
      { address, nonce: b64url(new Uint8Array(15)) },
      { address, nonce: b64url(new Uint8Array(33)) },
      { address, nonce: "not base64url!" },
      { address, nonce: `${canonical}=` },
      { address, nonce: canonical, extra: true },
      { address: 123, nonce: canonical },
      { address, nonce: 42 },
      { address: "", nonce: canonical },
      { nonce: canonical },
      { address },
    ];
    for (const body of invalidBodies) {
      const response = await statusRequest(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("returns uniform 404 for unknown address or mismatched nonce", async () => {
    const address = "kl1statusmissing";
    const nonce = b64url(nonceBytes(0x23));
    await insertJob("kl1statusother", { status: "done", nonce });
    const wrongNonce = await statusRequest({
      address: "kl1statusother",
      nonce: b64url(nonceBytes(0x24)),
    });
    const missingAddress = await statusRequest({ address, nonce });
    expect(missingAddress.status).toBe(404);
    expect(await errorCode(missingAddress)).toBe("not_found");
    expect(await errorCode(wrongNonce)).toBe("not_found");
    expect(wrongNonce.headers.get("cache-control")).toBe("no-store");
  });

  it("rate limits status by client IP (120/min) with Retry-After", async () => {
    const address = "kl1statusrl";
    const nonce = b64url(nonceBytes(0x25));
    await insertJob(address, { status: "done", nonce });
    const ip = "203.0.113.200";
    for (let i = 0; i < ACCOUNT_DELETE_STATUS_RATE_LIMIT; i += 1) {
      const response = await statusRequest({ address, nonce }, ip);
      expect(response.status).toBe(200);
    }
    const limited = await statusRequest({ address, nonce }, ip);
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe("rate_limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    const otherIp = await statusRequest({ address, nonce }, "203.0.113.201");
    expect(otherIp.status).toBe(200);
  });

  it("remains queryable without access tokens and after tokens were deleted", async () => {
    const account = await login(0xd0);
    const nonce = b64url(nonceBytes(0x26));
    await insertJob(account.address, { status: "running", nonce });
    await env.DB.prepare("DELETE FROM access_tokens WHERE address = ?")
      .bind(account.address)
      .run();
    const response = await statusRequest({ address: account.address, nonce });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { status: string }).status).toBe("running");
  });
});

describe("pending/running guards", () => {
  for (const status of ["pending", "running"] as const) {
    it(`blocks challenge/verify/refresh/access with ${status}`, async () => {
      const account = await loginFull(0xd1);
      // 先取一个挑战（合法流程下应可拿到），再进入删除中状态。
      const issued = await post("/v1/auth/challenge", {
        pk: b64url(account.pk),
      });
      expect(issued.status).toBe(200);
      const challenge = (await issued.json()) as {
        challengeId: string;
        challenge: string;
        iat: number;
      };
      await insertJob(account.address, { status });

      const challengeBlocked = await post("/v1/auth/challenge", {
        pk: b64url(account.pk),
      });
      expect(challengeBlocked.status).toBe(403);
      expect(await errorCode(challengeBlocked)).toBe("forbidden");

      const sig = b64url(
        secp256k1.sign(
          loginSigningBytes({
            publicKey: account.pk,
            challenge: fromB64url(challenge.challenge),
            iat: challenge.iat,
          }),
          account.priv,
        ),
      );
      const beforeAccess = await count(
        "access_tokens WHERE address = ?",
        account.address,
      );
      const beforeRefresh = await count(
        "refresh_tokens WHERE address = ?",
        account.address,
      );
      const verifyBlocked = await post("/v1/auth/verify", {
        challengeId: challenge.challengeId,
        sig,
      });
      expect(verifyBlocked.status).toBe(403);
      expect(await errorCode(verifyBlocked)).toBe("forbidden");
      expect(
        await count("access_tokens WHERE address = ?", account.address),
      ).toBe(beforeAccess);
      expect(
        await count("refresh_tokens WHERE address = ?", account.address),
      ).toBe(beforeRefresh);

      const refreshBlocked = await post("/v1/auth/refresh", {
        refreshToken: account.refreshToken,
      });
      expect(refreshBlocked.status).toBe(403);
      expect(await errorCode(refreshBlocked)).toBe("forbidden");
      expect(
        await count("refresh_tokens WHERE address = ?", account.address),
      ).toBe(beforeRefresh);

      const accessBlocked = await SELF.fetch(`${BASE}/v1/membership`, {
        headers: { authorization: `Bearer ${account.accessToken}` },
      });
      expect(accessBlocked.status).toBe(401);
      expect(await errorCode(accessBlocked)).toBe("unauthorized");

      const client = await connectWs("203.0.113.210");
      client.send({
        v: 1,
        type: "auth",
        data: { accessToken: account.accessToken },
      });
      const error = await waitForMessage(client, "error");
      expect(error.data.code).toBe("AUTH_FAILED");
      const closed = await waitForClose(client);
      expect(closed.code).toBe(4401);
    });

    it(`returns 409 for membership submit/push and 401 for app-account-token with ${status}`, async () => {
      const account = await login(0xd2);
      await insertJob(account.address, { status });

      const submit = await post(
        "/v1/membership/appstore",
        { transactionId: "tx-blocked" },
        account.accessToken,
      );
      expect(submit.status).toBe(409);
      expect(await errorCode(submit)).toBe("conflict");

      // P2-2：仅 appstore submit 与 push 在 pending/running 返回 409；
      // app-account-token 恢复 access 解析层 401（handler 内 guard 保留防御）。
      const token = await post(
        "/v1/membership/app-account-token",
        {},
        account.accessToken,
      );
      expect(token.status).toBe(401);
      expect(await errorCode(token)).toBe("unauthorized");

      const push = await post(
        "/v1/devices/push",
        { platform: "ios", token: "abcdefghijklmnop", enabled: true },
        account.accessToken,
      );
      expect(push.status).toBe(409);
      expect(await errorCode(push)).toBe("conflict");

      expect(await count("push_tokens WHERE address = ?", account.address)).toBe(0);
      expect(
        await count("app_account_tokens WHERE address = ?", account.address),
      ).toBe(0);
      expect(
        await count("app_store_transactions WHERE address = ?", account.address),
      ).toBe(0);
    });
  }

  it("keeps verify batch atomic when deletion starts after the guard check", async () => {
    const priv = new Uint8Array(32).fill(0xd3);
    const pk = secp256k1.getPublicKey(priv, true);
    const address = deriveAddress(pk);
    const issued = await post("/v1/auth/challenge", { pk: b64url(pk) });
    expect(issued.status).toBe(200);
    const challenge = (await issued.json()) as {
      challengeId: string;
      challenge: string;
      iat: number;
    };
    await insertJob(address, { status: "pending" });

    let faked = false;
    const proxyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (!faked && sql.includes("FROM deletion_jobs") && sql.includes("AS found")) {
              faked = true;
              return {
                bind: () => ({
                  first: async () => null,
                  all: async () => ({ results: [] }),
                  run: async () => ({ meta: { changes: 0 } }),
                }),
              };
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const proxyEnv = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "DB") return proxyDb;
        return Reflect.get(target, prop, receiver);
      },
    }) as Env;

    const sig = b64url(
      secp256k1.sign(
        loginSigningBytes({
          publicKey: pk,
          challenge: fromB64url(challenge.challenge),
          iat: challenge.iat,
        }),
        priv,
      ),
    );
    await expect(
      handleVerify(
        hookJsonRequest(`${BASE}/v1/auth/verify`, {
          challengeId: challenge.challengeId,
          sig,
        }),
        proxyEnv,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(faked).toBe(true);
    expect(await count("accounts WHERE address = ?", address)).toBe(0);
    expect(await count("access_tokens WHERE address = ?", address)).toBe(0);
    expect(await count("refresh_tokens WHERE address = ?", address)).toBe(0);
    expect(await count("push_tokens WHERE address = ?", address)).toBe(0);
  });

  it("keeps refresh rotation batch atomic when deletion starts after the guard check", async () => {
    const account = await loginFull(0xd4);
    const beforeAccess = await count(
      "access_tokens WHERE address = ?",
      account.address,
    );
    const beforeRefresh = await count(
      "refresh_tokens WHERE address = ?",
      account.address,
    );
    await insertJob(account.address, { status: "pending" });

    let faked = false;
    const proxyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (!faked && sql.includes("FROM deletion_jobs") && sql.includes("AS found")) {
              faked = true;
              return {
                bind: () => ({
                  first: async () => null,
                  all: async () => ({ results: [] }),
                  run: async () => ({ meta: { changes: 0 } }),
                }),
              };
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const proxyEnv = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "DB") return proxyDb;
        return Reflect.get(target, prop, receiver);
      },
    }) as Env;

    await expect(
      handleRefresh(
        hookJsonRequest(`${BASE}/v1/auth/refresh`, {
          refreshToken: account.refreshToken,
        }),
        proxyEnv,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(faked).toBe(true);
    expect(
      await count("access_tokens WHERE address = ?", account.address),
    ).toBe(beforeAccess);
    expect(
      await count("refresh_tokens WHERE address = ?", account.address),
    ).toBe(beforeRefresh);
    expect(
      await count(
        "refresh_tokens WHERE address = ? AND revoked_at IS NOT NULL",
        account.address,
      ),
    ).toBe(0);
    expect(await count("refresh_rotations")).toBe(0);
  });

  it("accept closes an existing WS connection with 4409", async () => {
    const account = await login(0xd5);
    const client = await connectWs("203.0.113.211");
    await authenticate(client, account.accessToken);
    const issued = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
      purpose: "delete",
    });
    expect(issued.status).toBe(200);
    const challenge = (await issued.json()) as { challengeId: string; challenge: string };
    const nonce = nonceBytes(0x30);
    const response = await post(
      "/v1/account/delete",
      {
        challengeId: challenge.challengeId,
        nonce: b64url(nonce),
        sig: signDelete(account, challenge.challenge, nonce),
      },
      account.accessToken,
    );
    expect(response.status).toBe(200);
    const closed = await waitForClose(client);
    expect(closed.code).toBe(4409);
  });

  it("allows login again with the same mnemonic after a done job", async () => {
    const account = await login(0xd6);
    const nonce = nonceBytes(0x31);
    const now = Date.now();
    await insertJob(account.address, {
      status: "pending",
      nonce: b64url(nonce),
      acceptedAt: now,
      updatedAt: now,
    });
    await runAccountDeletionJobs(env, now);
    expect(await count("accounts WHERE address = ?", account.address)).toBe(0);
    const job = await env.DB.prepare(
      "SELECT status FROM deletion_jobs WHERE address = ?",
    )
      .bind(account.address)
      .first<{ status: string }>();
    expect(job?.status).toBe("done");

    const again = await login(0xd6);
    expect(again.address).toBe(account.address);
    expect(await count("accounts WHERE address = ?", account.address)).toBe(1);
    const membership = await SELF.fetch(`${BASE}/v1/membership`, {
      headers: { authorization: `Bearer ${again.accessToken}` },
    });
    expect(membership.status).toBe(200);
  });
});

describe("acceptance side effects", () => {
  it("kicks the claimed job via ctx.waitUntil when eager kick is enabled", async () => {
    const account = await login(0xd7);
    const issued = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
      purpose: "delete",
    });
    const challenge = (await issued.json()) as { challengeId: string; challenge: string };
    const nonce = nonceBytes(0x32);
    const eagerEnv = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "ACCOUNT_DELETE_EAGER_KICK") return undefined;
        return Reflect.get(target, prop, receiver);
      },
    }) as Env;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const response = await handleAccountDelete(
      hookJsonRequest(`${BASE}/v1/account/delete`, {
        challengeId: challenge.challengeId,
        nonce: b64url(nonce),
        sig: signDelete(account, challenge.challenge, nonce),
      }),
      eagerEnv,
      { address: account.address, tokenHash: "test", platform: "ios" },
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { taskId: string; nonce: string };
    expect(body.nonce).toBe(b64url(nonce));
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const job = await jobRow(body.taskId);
    expect(job?.status).toBe("done");
    expect(job?.completed_at).not.toBeNull();
    expect(await count("accounts WHERE address = ?", account.address)).toBe(0);
  });

  it("fails closed without 2xx when token revocation fails on acceptance", async () => {
    const account = await login(0xd8);
    const issued = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
      purpose: "delete",
    });
    const challenge = (await issued.json()) as { challengeId: string; challenge: string };
    const nonce = nonceBytes(0x33);
    const brokenEnv = withDbRunHook(
      env,
      (sql) => sql.startsWith("DELETE FROM access_tokens"),
      async () => {
        throw new Error("revoke boom");
      },
    );
    await expect(
      handleAccountDelete(
        hookJsonRequest(`${BASE}/v1/account/delete`, {
          challengeId: challenge.challengeId,
          nonce: b64url(nonce),
          sig: signDelete(account, challenge.challenge, nonce),
        }),
        brokenEnv,
        { address: account.address, tokenHash: "test", platform: "ios" },
      ),
    ).rejects.toThrow("revoke boom");
    const jobs = await env.DB.prepare(
      "SELECT status FROM deletion_jobs WHERE address = ?",
    )
      .bind(account.address)
      .all<{ status: string }>();
    expect(jobs.results).toHaveLength(1);
    expect(jobs.results[0]?.status).toBe("pending");
    expect(
      await count("access_tokens WHERE address = ?", account.address),
    ).toBe(1);
  });

  it("does not print nonce or address in logs during accept/status/worker", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const account = await login(0xd9);
      const issued = await post("/v1/auth/challenge", {
        pk: b64url(account.pk),
        purpose: "delete",
      });
      const challenge = (await issued.json()) as { challengeId: string; challenge: string };
      const nonce = nonceBytes(0x34);
      const nonceText = b64url(nonce);
      const accepted = await post(
        "/v1/account/delete",
        {
          challengeId: challenge.challengeId,
          nonce: nonceText,
          sig: signDelete(account, challenge.challenge, nonce),
        },
        account.accessToken,
      );
      expect(accepted.status).toBe(200);
      await statusRequest({ address: account.address, nonce: nonceText });
      await runAccountDeletionJobs(env, Date.now());
      const lines = [
        ...logSpy.mock.calls,
        ...infoSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
      ]
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      expect(lines).not.toContain(nonceText);
      expect(lines).not.toContain(account.address);
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("worker leases and concurrency", () => {
  it("claims with lease fields during execution and clears them on done", async () => {
    const address = "kl1leaseok";
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    let observed: JobRow | null = null;
    const hooked = withMailboxHook(env, async () => {
      observed = await env.DB.prepare(
        "SELECT * FROM deletion_jobs WHERE task_id = ?",
      )
        .bind(taskId)
        .first<JobRow>();
    });
    await runClaimedJob(hooked, taskId, now);
    expect(observed).not.toBeNull();
    expect(observed!.status).toBe("running");
    expect(observed!.lease_owner).toBeTruthy();
    expect(observed!.lease_until).toBe(now + ACCOUNT_DELETE_LEASE_MS);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("done");
    expect(job?.completed_at).toBe(now);
    expect(job?.lease_owner).toBeNull();
    expect(job?.lease_until).toBeNull();
  });

  it("reclaims an expired running lease and processes it", async () => {
    const now = Date.now();
    const taskId = await insertJob("kl1leaseexpired", {
      status: "running",
      acceptedAt: now - 60_000,
      updatedAt: now - 60_000,
      leaseOwner: "dead-owner",
      leaseUntil: now - 1,
    });
    await runAccountDeletionJobs(env, now);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("done");
    expect(job?.lease_owner).toBeNull();
    expect(job?.lease_until).toBeNull();
  });

  it("does not reclaim or run a running job with a live lease", async () => {
    const now = Date.now();
    const taskId = await insertJob("kl1leaselive", {
      status: "running",
      acceptedAt: now - 60_000,
      updatedAt: now - 60_000,
      leaseOwner: "live-owner",
      leaseUntil: now + 60_000,
    });
    await runAccountDeletionJobs(env, now);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("running");
    expect(job?.lease_owner).toBe("live-owner");
    expect(job?.lease_until).toBe(now + 60_000);
    expect(job?.completed_at).toBeNull();
  });

  it("prevents a second claim while the first lease is running", async () => {
    const now = Date.now();
    const taskId = await insertJob("kl1leaseclaim", {
      acceptedAt: now - 1000,
      updatedAt: now - 1000,
    });
    let secondOwner: string | null = "unset";
    let closes = 0;
    const hooked = withMailboxHook(
      env,
      async () => {
        closes += 1;
        const before = await jobRow(taskId);
        await runClaimedJob(env, taskId, now);
        const after = await jobRow(taskId);
        secondOwner = after?.lease_owner ?? null;
        expect(after?.lease_owner).toBe(before?.lease_owner);
        expect(after?.status).toBe("running");
      },
    );
    await runClaimedJob(hooked, taskId, now);
    expect(closes).toBe(1);
    expect(secondOwner).not.toBeNull();
    expect((await jobRow(taskId))?.status).toBe("done");
  });

  it("abandons terminal update when the lease owner was replaced", async () => {
    const now = Date.now();
    const taskId = await insertJob("kl1leasestolen", {
      acceptedAt: now,
      updatedAt: now,
    });
    const hooked = withMailboxHook(env, async () => {
      await env.DB.prepare(
        "UPDATE deletion_jobs SET lease_owner = ? WHERE task_id = ?",
      )
        .bind("other-owner", taskId)
        .run();
    });
    await runClaimedJob(hooked, taskId, now);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("running");
    expect(job?.lease_owner).toBe("other-owner");
    expect(job?.completed_at).toBeNull();
  });

  it("does not overwrite done with failure when a late error races completion", async () => {
    const address = "kl1latedone";
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    const hooked = withDbRunHook(
      env,
      (sql) => sql === "DELETE FROM accounts WHERE address = ?",
      async () => {
        await env.DB.prepare(
          `UPDATE deletion_jobs
              SET status = 'done', completed_at = ?, updated_at = ?,
                  lease_owner = NULL, lease_until = NULL
            WHERE task_id = ?`,
        )
          .bind(now, now, taskId)
          .run();
        throw new Error("late failure after done");
      },
    );
    await runAccountDeletionJobs(hooked, now);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("done");
    expect(job?.completed_at).toBe(now);
    expect(job?.attempts).toBe(0);
    expect(job?.last_error).toBeNull();
  });

  it("does not execute a pending job before its retry backoff is due", async () => {
    const now = Date.now();
    const taskId = await insertJob("kl1backoffnotdue", {
      acceptedAt: now - 10 * 60_000,
      updatedAt: now,
      attempts: 1,
    });
    await runClaimedJob(env, taskId, now);
    expect((await jobRow(taskId))?.status).toBe("pending");
    await runAccountDeletionJobs(env, now);
    expect((await jobRow(taskId))?.status).toBe("pending");
    await runAccountDeletionJobs(env, now + 5 * 60_000);
    expect((await jobRow(taskId))?.status).toBe("done");
  });
});

describe("worker R2 batching, ordering and residual retry", () => {
  async function seedMedia(address: string, total: number): Promise<void> {
    const now = Date.now();
    for (let start = 0; start < total; start += 90) {
      const stmts: D1PreparedStatement[] = [];
      const end = Math.min(start + 90, total);
      for (let index = start; index < end; index += 1) {
        const id = `media${String(index).padStart(5, "0")}`;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO media_objects
               (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
                created_at, expires_at, message_id, recipient, state)
             VALUES (?, ?, ?, 1, ?, ?, ?, NULL, ?, 'active')`,
          ).bind(
            id,
            address,
            `upload-${id}`,
            "a".repeat(64),
            now,
            now + 86_400_000,
            address,
          ),
        );
      }
      await env.DB.batch(stmts);
    }
  }

  it("deletes media R2 keys in batches of at most 1000", async () => {
    const address = "kl1mediabatch";
    const total = 1005;
    await seedMedia(address, total);
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    const batchSizes: number[] = [];
    let totalKeys = 0;
    const hooked = withMediaHook(env, async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      batchSizes.push(list.length);
      totalKeys += list.length;
      await env.MEDIA.delete(keys);
    });
    await runAccountDeletionJobs(hooked, now);
    expect(batchSizes.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(1000);
    expect(batchSizes.every((size) => size > 0)).toBe(true);
    expect(totalKeys).toBe(total);
    expect(await count("media_objects WHERE owner = ?", address)).toBe(0);
    expect((await jobRow(taskId))?.status).toBe("done");
  });

  it("keeps D1 media rows and retries when R2 deletion fails", async () => {
    const address = "kl1mediafail";
    await seedMedia(address, 3);
    await env.DB.prepare(
      `INSERT INTO media_tombstones (media_id, state, acked_at, expires_at, updated_at)
       VALUES ('media00000', 'acked', 1, 2, 3)`,
    ).run();
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    const failing = withMediaHook(env, async () => {
      throw new Error("r2 delete boom");
    });
    await runAccountDeletionJobs(failing, now);
    const failedJob = await jobRow(taskId);
    expect(failedJob?.status).toBe("pending");
    expect(failedJob?.attempts).toBe(1);
    expect(failedJob?.last_error).toContain("r2 delete boom");
    expect(failedJob?.lease_owner).toBeNull();
    expect(failedJob?.lease_until).toBeNull();
    expect(await count("media_objects WHERE owner = ?", address)).toBe(3);
    expect(
      await count("media_tombstones WHERE media_id = 'media00000'"),
    ).toBe(1);

    // 恢复后重试成功，D1 行与 tombstone 一起清理。
    await runAccountDeletionJobs(env, now + 5 * 60_000);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(await count("media_objects WHERE owner = ?", address)).toBe(0);
    expect(
      await count("media_tombstones WHERE media_id = 'media00000'"),
    ).toBe(0);
  });

  it("retries the job when a residual row appears after the sweep", async () => {
    const address = "kl1residual";
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    let deleteAccountsCalls = 0;
    const racing = withDbRunHook(
      env,
      (sql) => sql === "DELETE FROM accounts WHERE address = ?",
      async (inner) => {
        const result = await inner();
        deleteAccountsCalls += 1;
        if (deleteAccountsCalls === 2) {
          await env.DB.prepare(
            `INSERT INTO access_tokens (token_hash, address, issued_at, expires_at)
             VALUES (?, ?, ?, ?)`,
          )
            .bind("residual-token-hash", address, now, now + 60_000)
            .run();
        }
        return result;
      },
    );
    await runAccountDeletionJobs(racing, now);
    const failed = await jobRow(taskId);
    expect(failed?.status).toBe("pending");
    expect(failed?.attempts).toBe(1);
    expect(failed?.last_error).toContain("account delete residual");
    expect(failed?.last_error).toContain("access_tokens");

    await runAccountDeletionJobs(env, now + 5 * 60_000);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(await count("access_tokens WHERE address = ?", address)).toBe(0);
  });

  it("sweeps and flags late refresh_tokens and accounts rows written after the final sweep", async () => {
    const address = "kl1residualauth";
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    let deleteAccountsCalls = 0;
    const racing = withDbRunHook(
      env,
      (sql) => sql === "DELETE FROM accounts WHERE address = ?",
      async (inner) => {
        const result = await inner();
        deleteAccountsCalls += 1;
        if (deleteAccountsCalls === 2) {
          await env.DB.prepare(
            "INSERT INTO accounts (address, updated_at) VALUES (?, ?)",
          )
            .bind(address, now)
            .run();
          await env.DB.prepare(
            `INSERT INTO refresh_tokens
               (token_hash, family_id, address, issued_at, expires_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
            .bind("residual-refresh-hash", "residual-family", address, now, now + 60_000)
            .run();
        }
        return result;
      },
    );
    await runAccountDeletionJobs(racing, now);
    const failed = await jobRow(taskId);
    expect(failed?.status).toBe("pending");
    expect(failed?.attempts).toBe(1);
    expect(failed?.last_error).toContain("account delete residual");
    expect(failed?.last_error).toContain("accounts");
    expect(failed?.last_error).toContain("refresh_tokens");

    await runAccountDeletionJobs(env, now + 5 * 60_000);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(await count("accounts WHERE address = ?", address)).toBe(0);
    expect(await count("refresh_tokens WHERE address = ?", address)).toBe(0);
  });
});


describe("membership/ASSN TOCTOU write guards", () => {
  it("ensureAppAccountToken inserts 0 rows and conflicts when active job appears after precheck", async () => {
    const address = "kl1raceaat";
    const now = Date.now();
    await insertAccountRow(address, now);
    const hooked = withActiveInsertedOnRun(
      env,
      (sql) => sql.includes("INSERT OR IGNORE INTO app_account_tokens"),
      address,
      now,
    );
    await expect(ensureAppAccountToken(hooked, address, now)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      await count("app_account_tokens WHERE address = ?", address),
    ).toBe(0);
    expect(await count("deletion_jobs WHERE address = ?", address)).toBe(1);
  });

  it("updateRenewalState writes 0 rows and conflicts when active job appears after precheck", async () => {
    const address = "kl1racerenewal";
    const now = Date.now();
    await insertAccountRow(address, now);
    const hooked = withActiveInsertedOnRun(
      env,
      (sql) => sql.includes("INSERT INTO app_store_renewal_state"),
      address,
      now,
    );
    await expect(
      updateRenewalState(
        hooked,
        address,
        "orig-race-renewal",
        { autoRenew: true, renewalSignedDate: now },
        now,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      await count("app_store_renewal_state WHERE address = ?", address),
    ).toBe(0);
    expect(await count("deletion_jobs WHERE address = ?", address)).toBe(1);
  });

  it("applyAppStoreTransaction writes no ledger/membership rows when active job appears before batch", async () => {
    const address = "kl1racetx";
    const now = Date.now();
    await insertAccountRow(address, now);
    const token = await ensureAppAccountToken(env, address, now);
    const hooked = withActiveInsertedBeforeBatch(env, address, now);
    await expect(
      applyAppStoreTransaction(
        hooked,
        address,
        testMembershipTx("tx-race-batch", "orig-race-batch", token, now),
        now,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await count("app_store_transactions WHERE address = ?", address)).toBe(0);
    expect(await count("memberships WHERE address = ?", address)).toBe(0);
    expect(
      await count("app_store_renewal_state WHERE address = ?", address),
    ).toBe(0);
    expect(await count("deletion_jobs WHERE address = ?", address)).toBe(1);
  });

  it("applyAppStoreTransaction never writes memberships when active appears before membership upsert", async () => {
    const address = "kl1racemembership";
    const now = Date.now();
    await insertAccountRow(address, now);
    const token = await ensureAppAccountToken(env, address, now);
    const hooked = withActiveInsertedOnRun(
      env,
      (sql) => sql.includes("INSERT INTO memberships"),
      address,
      now,
    );
    await expect(
      applyAppStoreTransaction(
        hooked,
        address,
        testMembershipTx("tx-race-mem", "orig-race-mem", token, now),
        now,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await count("memberships WHERE address = ?", address)).toBe(0);
    expect(await count("deletion_jobs WHERE address = ?", address)).toBe(1);
  });

  it("markUpgradedTransactions writes 0 rows and conflicts when active appears before update", async () => {
    const address = "kl1racemark";
    const now = Date.now();
    await insertAccountRow(address, now);
    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, revocation_date, revocation_reason,
          app_account_token, raw_sha256, updated_at, effective, is_upgraded)
       VALUES ('t-old-mark', 'orig-race-mark', ?, 'keel.membership.annual', 'Production',
               ?, ?, NULL, NULL, NULL, ?, ?, 1, 0)`,
    )
      .bind(address, now - 1000, now + 86_400_000, "b".repeat(64), now)
      .run();
    const hooked = withActiveInsertedOnRun(
      env,
      (sql) => sql.includes("UPDATE app_store_transactions") && sql.includes("SET is_upgraded = 1"),
      address,
      now,
    );
    await expect(
      markUpgradedTransactions(hooked, address, "orig-race-mark", ["t-old-mark"], now),
    ).rejects.toMatchObject({ code: "conflict" });
    const row = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 't-old-mark'",
    ).first<{ is_upgraded: number }>();
    expect(row?.is_upgraded).toBe(0);
    expect(await count("memberships WHERE address = ?", address)).toBe(0);
  });

  it("does not restore membership after account deletion and same-mnemonic recreation", async () => {
    const account = await login(0xe1);
    const now = Date.now();
    const token = await ensureAppAccountToken(env, account.address, now);
    await applyAppStoreTransaction(
      env,
      account.address,
      testMembershipTx("tx-rebuild-old", "orig-rebuild-old", token, now),
      now,
    );
    expect((await readMembership(env, account.address, now)).active).toBe(true);

    await insertJob(account.address, { acceptedAt: now, updatedAt: now });
    await runAccountDeletionJobs(env, now);
    expect(await count("memberships WHERE address = ?", account.address)).toBe(0);
    expect(
      await count("app_account_tokens WHERE address = ?", account.address),
    ).toBe(0);
    expect(
      await count("app_store_transactions WHERE address = ?", account.address),
    ).toBe(0);

    // 同助记词重建账号：旧 token/交易已删，重放旧交易不得恢复权益。
    const again = await login(0xe1);
    expect(again.address).toBe(account.address);
    expect((await readMembership(env, account.address, now + 1)).active).toBe(false);
    await expect(
      applyAppStoreTransaction(
        env,
        again.address,
        testMembershipTx("tx-rebuild-old", "orig-rebuild-old", token, now + 1),
        now + 1,
      ),
    ).rejects.toMatchObject({ code: "membership_conflict" });
    expect(await count("memberships WHERE address = ?", account.address)).toBe(0);
    expect(
      await count("app_store_transactions WHERE address = ?", account.address),
    ).toBe(0);
  });

  it("all membership writes write 0 rows and conflict when accounts row does not exist", async () => {
    const address = "kl1ghostacct";
    const now = Date.now();
    await expect(ensureAppAccountToken(env, address, now)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      await count("app_account_tokens WHERE address = ?", address),
    ).toBe(0);

    await expect(
      updateRenewalState(
        env,
        address,
        "orig-ghost",
        { autoRenew: true, renewalSignedDate: now },
        now,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      await count("app_store_renewal_state WHERE address = ?", address),
    ).toBe(0);

    // 手工预置 token 让 apply 通过归属检查，验证 guarded batch 对缺失 accounts 的拒绝。
    await env.DB.prepare(
      "INSERT INTO app_account_tokens (token, address, created_at) VALUES (?, ?, ?)",
    )
      .bind("ghost-token", address, now)
      .run();
    await expect(
      applyAppStoreTransaction(
        env,
        address,
        testMembershipTx("tx-ghost", "orig-ghost-tx", "ghost-token", now),
        now,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await count("app_store_transactions WHERE address = ?", address)).toBe(0);
    expect(await count("memberships WHERE address = ?", address)).toBe(0);

    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, revocation_date, revocation_reason,
          app_account_token, raw_sha256, updated_at, effective, is_upgraded)
       VALUES ('t-ghost-mark', 'orig-ghost-mark', ?, 'keel.membership.annual', 'Production',
               ?, ?, NULL, NULL, NULL, ?, ?, 1, 0)`,
    )
      .bind(address, now - 1000, now + 86_400_000, "c".repeat(64), now)
      .run();
    await expect(
      markUpgradedTransactions(env, address, "orig-ghost-mark", ["t-ghost-mark"], now),
    ).rejects.toMatchObject({ code: "conflict" });
    const row = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 't-ghost-mark'",
    ).first<{ is_upgraded: number }>();
    expect(row?.is_upgraded).toBe(0);
    expect(await count("memberships WHERE address = ?", address)).toBe(0);
  });
});

describe("legacy null nonce and large receipts/retentions", () => {
  it("fails closed without fabricating a nonce for a legacy active job with NULL nonce", async () => {
    const account = await login(0xdf);
    const now = Date.now();
    await insertJob(account.address, {
      status: "pending",
      nonce: null,
      acceptedAt: now,
      updatedAt: now,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const nonce = b64url(nonceBytes(0x35));
      await expect(
        handleAccountDelete(
          hookJsonRequest(`${BASE}/v1/account/delete`, {
            challengeId: "legacy-challenge",
            nonce,
            sig: b64url(new Uint8Array(64)),
          }),
          env,
          { address: account.address, tokenHash: "test", platform: "ios" },
        ),
      ).rejects.toMatchObject({ status: 409, code: "conflict" });
      const lines = errorSpy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      expect(lines).toContain("account_delete_active_missing_nonce");
      expect(lines).not.toContain(account.address);
      expect(lines).not.toContain(nonce);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("fails closed for legacy null-nonce row on the insert-conflict fallback path", async () => {
    const account = await login(0xde);
    const now = Date.now();
    const issued = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
      purpose: "delete",
    });
    const challenge = (await issued.json()) as {
      challengeId: string;
      challenge: string;
    };
    await insertJob(account.address, {
      status: "pending",
      nonce: null,
      acceptedAt: now,
      updatedAt: now,
    });
    let fakedFirst = false;
    const db = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (
              !sql.includes("ORDER BY CASE WHEN nonce = ?") ||
              !sql.includes("SELECT task_id, accepted_at, nonce FROM deletion_jobs")
            ) {
              return statement;
            }
            return new Proxy(statement, {
              get(stmtTarget, stmtProp) {
                if (stmtProp === "bind") {
                  return (...args: unknown[]) => {
                    const bound = stmtTarget.bind(...args);
                    return new Proxy(bound, {
                      get(boundTarget, boundProp) {
                        if (boundProp === "first") {
                          return async () => {
                            if (!fakedFirst) {
                              fakedFirst = true;
                              return null;
                            }
                            return boundTarget.first();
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
    const proxied = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "DB") return db;
        return Reflect.get(target, prop, receiver);
      },
    }) as Env;
    const nonce = nonceBytes(0x36);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        handleAccountDelete(
          hookJsonRequest(`${BASE}/v1/account/delete`, {
            challengeId: challenge.challengeId,
            nonce: b64url(nonce),
            sig: signDelete(account, challenge.challenge, nonce),
          }),
          proxied,
          { address: account.address, tokenHash: "test", platform: "ios" },
        ),
      ).rejects.toMatchObject({ status: 409, code: "conflict" });
      expect(fakedFirst).toBe(true);
      expect(await count("deletion_jobs WHERE address = ?", account.address)).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("deletes >90 involved messages and receipts covering recipient receipts", async () => {
    const target = "kl1bigmsg";
    const peer = "kl1bigpeer";
    const bystanderSender = "kl1bigbystander";
    const bystanderRecipient = "kl1bigbystander2";
    const now = Date.now();
    const total = 130;
    const stmts: D1PreparedStatement[] = [];
    const messageInsert = env.DB.prepare(
      `INSERT INTO messages
         (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope, acked_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 8, ?, NULL)`,
    );
    for (let index = 0; index < total; index += 1) {
      stmts.push(
        messageInsert.bind(
          target,
          `out-${index}`,
          peer,
          index + 1,
          now,
          now + 86_400_000,
          new Uint8Array([1]),
        ),
      );
    }
    await env.DB.batch(stmts);
    const incoming: D1PreparedStatement[] = [];
    for (let index = 0; index < total; index += 1) {
      incoming.push(
        messageInsert.bind(
          peer,
          `in-${index}`,
          target,
          index + 1,
          now,
          now + 86_400_000,
          new Uint8Array([2]),
        ),
      );
    }
    await env.DB.batch(incoming);
    await env.DB.prepare(
      `INSERT INTO messages
         (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope, acked_at)
       VALUES (?, 'bystander-msg', ?, 1, ?, ?, 1, 8, ?, NULL)`,
    )
      .bind(bystanderSender, bystanderRecipient, now, now + 86_400_000, new Uint8Array([3]))
      .run();

    const receiptInsert = env.DB.prepare(
      `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
       VALUES (?, ?, 'delivered', ?, ?)`,
    );
    const receipts: D1PreparedStatement[] = [];
    for (let index = 0; index < total; index += 1) {
      // 自己发出的消息回执 + 别人发给自己消息的回执（sender=peer）。
      receipts.push(receiptInsert.bind(target, `out-${index}`, now, now + 86_400_000));
      receipts.push(receiptInsert.bind(peer, `in-${index}`, now, now + 86_400_000));
    }
    receipts.push(receiptInsert.bind(target, "ghost-receipt", now, now + 86_400_000));
    receipts.push(
      receiptInsert.bind(bystanderSender, "bystander-msg", now, now + 86_400_000),
    );
    await env.DB.batch(receipts);

    const taskId = await insertJob(target, { acceptedAt: now, updatedAt: now });
    await runAccountDeletionJobs(env, now);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count("messages WHERE sender = ? OR recipient = ?", target, target),
    ).toBe(0);
    expect(
      await count(
        "message_receipts WHERE sender = ? OR id IN (SELECT id FROM messages WHERE sender = ? OR recipient = ?)",
        target,
        target,
        target,
      ),
    ).toBe(0);
    expect(await count("message_receipts WHERE sender = ?", peer)).toBe(0);
    // 无关第三方消息与回执保留。
    expect(await count("messages WHERE id = 'bystander-msg'")).toBe(1);
    expect(
      await count("message_receipts WHERE id = 'bystander-msg'"),
    ).toBe(1);
  });

  it("preserves address_enforcement rows (muted and banned) after account deletion", async () => {
    const mutedAddress = "kl1enforcedmuted";
    const bannedAddress = "kl1enforcedbanned";
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO address_enforcement
           (address, state, muted_until, created_at, updated_at)
         VALUES (?, 'muted', ?, ?, ?)`,
      ).bind(mutedAddress, now + 86_400_000, now, now),
      env.DB.prepare(
        `INSERT INTO address_enforcement
           (address, state, muted_until, created_at, updated_at)
         VALUES (?, 'banned', NULL, ?, ?)`,
      ).bind(bannedAddress, now, now),
    ]);
    const mutedTask = await insertJob(mutedAddress, {
      acceptedAt: now,
      updatedAt: now,
    });
    const bannedTask = await insertJob(bannedAddress, {
      acceptedAt: now,
      updatedAt: now,
    });
    await runAccountDeletionJobs(env, now);
    expect((await jobRow(mutedTask))?.status).toBe("done");
    expect((await jobRow(bannedTask))?.status).toBe("done");
    expect(
      await count(
        "address_enforcement WHERE address IN (?, ?)",
        mutedAddress,
        bannedAddress,
      ),
    ).toBe(2);
  });
});


describe("auth_refresh_address rate counter cleanup and residual coverage", () => {
  it("cleans multi-window auth_refresh_address rows after refresh and completes deletion", async () => {
    const account = await loginFull(0x91);
    const refreshed = await post("/v1/auth/refresh", {
      refreshToken: account.refreshToken,
    });
    expect(refreshed.status).toBe(200);

    const addressHash = await sha256Hex(account.address);
    const otherHash = await sha256Hex("kl1otherrefreshaddress");
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("auth_refresh_address", addressHash, now - 60_000, 2),
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("auth_refresh_address", otherHash, now, 1),
    ]);
    expect(
      await count(
        "rate_counters WHERE dimension = 'auth_refresh_address' AND key = ?",
        addressHash,
      ),
    ).toBeGreaterThanOrEqual(2);

    const taskId = await insertJob(account.address, {
      acceptedAt: now,
      updatedAt: now,
    });
    await runAccountDeletionJobs(env, now);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count(
        "rate_counters WHERE dimension = 'auth_refresh_address' AND key = ?",
        addressHash,
      ),
    ).toBe(0);
    expect(
      await count(
        "rate_counters WHERE dimension = 'auth_refresh_address' AND key = ?",
        otherHash,
      ),
    ).toBe(1);
  });

  it("detects a late auth_refresh_address row in residual check and retries", async () => {
    const account = await loginFull(0x92);
    const addressHash = await sha256Hex(account.address);
    const now = Date.now();
    const taskId = await insertJob(account.address, {
      acceptedAt: now,
      updatedAt: now,
    });
    let deleteAccountsCalls = 0;
    const racing = withDbRunHook(
      env,
      (sql) => sql === "DELETE FROM accounts WHERE address = ?",
      async (inner) => {
        const result = await inner();
        deleteAccountsCalls += 1;
        if (deleteAccountsCalls === 2) {
          await env.DB.prepare(
            `INSERT INTO rate_counters (dimension, key, window_start, count)
             VALUES ('auth_refresh_address', ?, ?, 1)`,
          )
            .bind(addressHash, now - 60_000)
            .run();
        }
        return result;
      },
    );
    await runAccountDeletionJobs(racing, now);
    const failed = await jobRow(taskId);
    expect(failed?.status).toBe("pending");
    expect(failed?.attempts).toBe(1);
    expect(failed?.last_error).toContain("account delete residual");
    expect(failed?.last_error).toContain("rate_counters");

    await runAccountDeletionJobs(env, now + 5 * 60_000);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count(
        "rate_counters WHERE dimension = 'auth_refresh_address' AND key = ?",
        addressHash,
      ),
    ).toBe(0);
  });
});

describe("ws_auth rate counter cleanup and residual coverage", () => {
  it("deletes key, suffix and prefix rate_counters rows for the address", async () => {
    const address = "kl1wsauthrc";
    const other = "kl1wsother";
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("ws_auth", `${address}|203.0.113.9`, now, 2),
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("auth_challenge", `203.0.113.9|${address}`, now, 1),
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("account_delete", address, now, 1),
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("ws_auth", `${other}|203.0.113.9`, now, 1),
    ]);
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    await runAccountDeletionJobs(env, now);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count(
        "rate_counters WHERE key = ? OR substr(key, -?) = ? OR substr(key, 1, ?) = ?",
        address,
        address.length + 1,
        `|${address}`,
        address.length + 1,
        `${address}|`,
      ),
    ).toBe(0);
    expect(
      await count("rate_counters WHERE key = ?", `${other}|203.0.113.9`),
    ).toBe(1);
  });

  it("detects a late ws_auth prefix row in residual check and retries", async () => {
    const address = "kl1wsresidual";
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    let deleteAccountsCalls = 0;
    const racing = withDbRunHook(
      env,
      (sql) => sql === "DELETE FROM accounts WHERE address = ?",
      async (inner) => {
        const result = await inner();
        deleteAccountsCalls += 1;
        if (deleteAccountsCalls === 2) {
          await env.DB.prepare(
            `INSERT INTO rate_counters (dimension, key, window_start, count)
             VALUES ('ws_auth', ?, ?, 1)`,
          )
            .bind(`${address}|198.51.100.7`, now)
            .run();
        }
        return result;
      },
    );
    await runAccountDeletionJobs(racing, now);
    const failed = await jobRow(taskId);
    expect(failed?.status).toBe("pending");
    expect(failed?.attempts).toBe(1);
    expect(failed?.last_error).toContain("account delete residual");
    expect(failed?.last_error).toContain("rate_counters");

    await runAccountDeletionJobs(env, now + 5 * 60_000);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count("rate_counters WHERE key = ?", `${address}|198.51.100.7`),
    ).toBe(0);
  });

  it("redacts and truncates error messages in last_error and session warnings", async () => {
    const address = "kl1redacterr";
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    await env.DB.prepare(
      `INSERT INTO media_objects
         (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
          created_at, expires_at, message_id, recipient, state)
       VALUES ('media-redact', ?, 'upload-redact', 1, ?, ?, ?, NULL, ?, 'active')`,
    )
      .bind(address, "e".repeat(64), now, now + 86_400_000, address)
      .run();
    const brokenMedia = withMediaHook(env, async () => {
      throw new Error(`boom ${address} ${"z".repeat(300)}`);
    });
    await runAccountDeletionJobs(brokenMedia, now);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("pending");
    expect(job?.last_error).toContain("[address]");
    expect(job?.last_error).not.toContain(address);
    expect((job?.last_error ?? "").length).toBeLessThanOrEqual(200);

    const account = await login(0xe0);
    const issued = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
      purpose: "delete",
    });
    const challenge = (await issued.json()) as {
      challengeId: string;
      challenge: string;
    };
    const nonce = nonceBytes(0x37);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failingMailbox = new Proxy(env, {
        get(target, prop, receiver) {
          if (prop === "MAILBOX") {
            return {
              idFromName: (name: string) => env.MAILBOX.idFromName(name),
              get: () => ({
                sessionReplaced: async () => {
                  throw new Error(`hub ${account.address} ${"q".repeat(300)}`);
                },
              }),
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as Env;
      const response = await handleAccountDelete(
        hookJsonRequest(`${BASE}/v1/account/delete`, {
          challengeId: challenge.challengeId,
          nonce: b64url(nonce),
          sig: signDelete(account, challenge.challenge, nonce),
        }),
        failingMailbox,
        { address: account.address, tokenHash: "test", platform: "ios" },
      );
      expect(response.status).toBe(200);
      const line = warnSpy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .find((text) => text.includes("session_replaced_failed"));
      expect(line).toBeDefined();
      expect(line).toContain("[address]");
      expect(line).not.toContain(account.address);
      expect(line).not.toContain(nonce.toString());
      expect(line!.length).toBeLessThan(400);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("membership_ownership_check rate counter cleanup and residual coverage", () => {
  it("deletes membership_ownership_check raw-address rows for the address only", async () => {
    const address = "kl1ownrc";
    const other = "kl1ownrcother";
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("membership_ownership_check", address, now, 5),
      env.DB.prepare(
        "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES (?, ?, ?, ?)",
      ).bind("membership_ownership_check", other, now, 3),
    ]);
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    await runAccountDeletionJobs(env, now);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count(
        "rate_counters WHERE dimension = 'membership_ownership_check' AND key = ?",
        address,
      ),
    ).toBe(0);
    expect(
      await count(
        "rate_counters WHERE dimension = 'membership_ownership_check' AND key = ?",
        other,
      ),
    ).toBe(1);
  });

  it("detects a late membership_ownership_check raw-address row in residual check and retries", async () => {
    const address = "kl1ownrcres";
    const now = Date.now();
    const taskId = await insertJob(address, { acceptedAt: now, updatedAt: now });
    let deleteAccountsCalls = 0;
    const racing = withDbRunHook(
      env,
      (sql) => sql === "DELETE FROM accounts WHERE address = ?",
      async (inner) => {
        const result = await inner();
        deleteAccountsCalls += 1;
        if (deleteAccountsCalls === 2) {
          await env.DB.prepare(
            `INSERT INTO rate_counters (dimension, key, window_start, count)
             VALUES ('membership_ownership_check', ?, ?, 1)`,
          )
            .bind(address, now)
            .run();
        }
        return result;
      },
    );
    await runAccountDeletionJobs(racing, now);
    const failed = await jobRow(taskId);
    expect(failed?.status).toBe("pending");
    expect(failed?.attempts).toBe(1);
    expect(failed?.last_error).toContain("account delete residual");
    expect(failed?.last_error).toContain("rate_counters");

    await runAccountDeletionJobs(env, now + 5 * 60_000);
    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count(
        "rate_counters WHERE dimension = 'membership_ownership_check' AND key = ?",
        address,
      ),
    ).toBe(0);
  });
});
