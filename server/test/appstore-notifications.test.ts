/**
 * ASSN V2 webhook（P3）：验签注入（自建链）、事件矩阵、幂等、orphaned、
 * signedDate 边界、400 零写入、failed 重试与 180 天清理。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runAccountDeletionJobs } from "../src/account-delete-worker";
import type { Env } from "../src/config";
import {
  cleanupAppStoreNotifications,
  handleAppStoreWebhook,
  NOTIFICATION_RETENTION_MS,
  type NotificationVerifier,
} from "../src/appstore-notifications";
import { X509Error, verifyX5cJws } from "../src/x509";
import { readMembership } from "../src/membership";
import { createTestChain, type TestChain } from "./x509-fixture";

const BUNDLE_ID = "com.huaxia.keel";
const APP_APPLE_ID = "1234567890";
const ADDRESS = "kl1notifya";
const TOKEN = "11111111-2222-3333-4444-555555555555";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM app_store_transactions"),
    env.DB.prepare("DELETE FROM app_store_renewal_state"),
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM app_store_notifications"),
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
});

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    APPSTORE_BUNDLE_ID: BUNDLE_ID,
    APPSTORE_APP_APPLE_ID: APP_APPLE_ID,
    ...overrides,
  } as unknown as Env;
}

function verifierFor(chain: TestChain): NotificationVerifier {
  return (jws, now) =>
    verifyX5cJws(jws, now, { trustedRoots: [chain.rootDer] });
}

function base64Url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fakeJws(payload: Record<string, unknown>): string {
  return `${base64Url(JSON.stringify({ alg: "ES256" }))}.${base64Url(
    JSON.stringify(payload),
  )}.${base64Url("sig")}`;
}

interface TxOverrides {
  [key: string]: unknown;
}

function transaction(overrides: TxOverrides = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    bundleId: BUNDLE_ID,
    environment: "Production",
    transactionId: "tx-1",
    originalTransactionId: "orig-1",
    productId: "keel.membership.annual",
    purchaseDate: now - 1_000,
    expiresDate: now + 86_400_000,
    appAccountToken: TOKEN,
    ...overrides,
  };
}

interface NotificationOptions {
  type?: string;
  subtype?: string;
  tx?: Record<string, unknown> | null;
  renewal?: Record<string, unknown> | null;
  signedDate?: number;
  notificationId?: string;
  environment?: string;
  dataOverrides?: Record<string, unknown>;
}

function notificationPayload(options: NotificationOptions = {}): Record<string, unknown> {
  const environment = options.environment ?? "Production";
  const tx = options.tx === undefined ? transaction() : options.tx;
  const data: Record<string, unknown> = {
    bundleId: BUNDLE_ID,
    bundleVersion: "1",
    environment,
    ...(environment === "Production" ? { appAppleId: Number(APP_APPLE_ID) } : {}),
    ...(tx === null ? {} : { signedTransactionInfo: fakeJws(tx) }),
    ...(options.renewal === undefined || options.renewal === null
      ? {}
      : { signedRenewalInfo: fakeJws(options.renewal) }),
    ...options.dataOverrides,
  };
  return {
    notificationType: options.type ?? "SUBSCRIBED",
    ...(options.subtype === undefined ? {} : { subtype: options.subtype }),
    notificationUUID: options.notificationId ?? crypto.randomUUID(),
    signedDate: options.signedDate ?? Date.now(),
    version: "2.0",
    data,
  };
}

function renewalInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    autoRenewStatus: 1,
    autoRenewProductId: "keel.membership.annual",
    originalTransactionId: "orig-1",
    signedDate: Date.now() - 1_000,
    ...overrides,
  };
}

async function postWebhook(
  requestEnv: Env,
  payload: Record<string, unknown>,
  chain: TestChain,
  verifier: NotificationVerifier = verifierFor(chain),
): Promise<Response> {
  const signedPayload = await chain.signJws(payload);
  const request = new Request("https://keel.test/v1/webhooks/appstore", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ signedPayload }),
  });
  return handleAppStoreWebhook(request, requestEnv, verifier);
}

async function insertAccountAndToken(): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO accounts (address, updated_at) VALUES (?, ?)",
  )
    .bind(ADDRESS, Date.now())
    .run();
  await env.DB.prepare(
    "INSERT INTO app_account_tokens (token, address, created_at) VALUES (?, ?, ?)",
  )
    .bind(TOKEN, ADDRESS, Date.now())
    .run();
}

async function countNotifications(): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM app_store_notifications",
  ).first<{ count: number }>();
  return row?.count ?? 0;
}

async function notificationStatus(notificationId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT status FROM app_store_notifications WHERE notification_id = ?",
  )
    .bind(notificationId)
    .first<{ status: string }>();
  return row?.status ?? null;
}

async function notificationResult(
  notificationId: string,
): Promise<{ status: string; error: string | null } | null> {
  return env.DB.prepare(
    "SELECT status, error FROM app_store_notifications WHERE notification_id = ?",
  )
    .bind(notificationId)
    .first<{ status: string; error: string | null }>();
}

interface RenewalStateRecord {
  address: string;
  auto_renew: number | null;
  auto_renew_signed_date: number | null;
  auto_renew_product_id: string | null;
  auto_renew_product_signed_date: number | null;
}

async function renewalStateRow(
  originalTransactionId: string,
): Promise<RenewalStateRecord | null> {
  return env.DB.prepare(
    `SELECT address, auto_renew, auto_renew_signed_date,
            auto_renew_product_id, auto_renew_product_signed_date
       FROM app_store_renewal_state WHERE original_transaction_id = ?`,
  )
    .bind(originalTransactionId)
    .first<RenewalStateRecord>();
}

describe("POST /v1/webhooks/appstore", () => {
  it("is public but rejects an unverifiable payload with 400", async () => {
    const response = await SELF.fetch("https://keel.test/v1/webhooks/appstore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedPayload: "not-a-jws" }),
    });
    expect(response.status).toBe(400);
  });

  it("applies SUBSCRIBED and grants membership", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const payload = notificationPayload();

    const response = await postWebhook(testEnv(), payload, chain);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });

    const state = await readMembership(env, ADDRESS);
    expect(state.active).toBe(true);
    expect(state.source).toBe("ios");
  });

  it("is idempotent by notificationUUID", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    const payload = notificationPayload({ notificationId });

    expect((await postWebhook(testEnv(), payload, chain)).status).toBe(200);
    expect((await postWebhook(testEnv(), payload, chain)).status).toBe(200);

    const ledger = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM app_store_transactions",
    ).first<{ count: number }>();
    expect(ledger?.count).toBe(1);
    expect(await notificationStatus(notificationId)).toBe("processed");
  });

  it("drops until on REFUND and EXPIRED", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    expect(
      (await postWebhook(testEnv(), notificationPayload(), chain)).status,
    ).toBe(200);

    const refund = notificationPayload({
      type: "REFUND",
      tx: transaction({ revocationDate: Date.now(), revocationReason: 0 }),
    });
    expect((await postWebhook(testEnv(), refund, chain)).status).toBe(200);
    expect((await readMembership(env, ADDRESS)).until).toBe(0);

    const resubscribe = notificationPayload({
      type: "DID_RENEW",
      tx: transaction({
        transactionId: "tx-2",
        originalTransactionId: "orig-1",
        purchaseDate: Date.now(),
        expiresDate: Date.now() + 86_400_000,
      }),
    });
    expect((await postWebhook(testEnv(), resubscribe, chain)).status).toBe(200);
    expect((await readMembership(env, ADDRESS)).active).toBe(true);

    const expiredAt = Date.now() - 1_000;
    const expired = notificationPayload({
      type: "EXPIRED",
      tx: transaction({
        transactionId: "tx-2",
        originalTransactionId: "orig-1",
        purchaseDate: Date.now() - 2 * 86_400_000,
        expiresDate: expiredAt,
      }),
    });
    expect((await postWebhook(testEnv(), expired, chain)).status).toBe(200);
    // 证明 EXPIRED 走了账本 upsert：tx-2 的到期日被 payload 的过去时间覆盖。
    const ledgerRow = await env.DB.prepare(
      "SELECT expires_date FROM app_store_transactions WHERE transaction_id = 'tx-2'",
    ).first<{ expires_date: number }>();
    expect(ledgerRow?.expires_date).toBe(expiredAt);
    // EXPIRED 交易仍在账本（未撤销），until 保留最后一笔到期日（过去）；只判失效。
    const state = await readMembership(env, ADDRESS);
    expect(state.active).toBe(false);
    expect(state.until).toBe(expiredAt);
  });

  it("does not downgrade on DID_FAIL_TO_RENEW or GRACE_PERIOD_EXPIRED", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const before = (await postWebhook(testEnv(), notificationPayload(), chain)).status;
    expect(before).toBe(200);
    const until = (await readMembership(env, ADDRESS)).until;

    const staleTx = transaction({
      purchaseDate: Date.now() - 2 * 86_400_000,
      expiresDate: Date.now() - 1_000,
    });
    for (const type of ["DID_FAIL_TO_RENEW", "GRACE_PERIOD_EXPIRED"]) {
      const response = await postWebhook(
        testEnv(),
        notificationPayload({ type, tx: staleTx }),
        chain,
      );
      expect(response.status, type).toBe(200);
    }
    const state = await readMembership(env, ADDRESS);
    expect(state.until).toBe(until);
    expect(state.active).toBe(true);
  });

  it("records orphaned notifications without creating membership", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    const unknown = notificationPayload({
      notificationId,
      tx: transaction({ appAccountToken: "00000000-0000-0000-0000-000000000000" }),
    });
    expect((await postWebhook(testEnv(), unknown, chain)).status).toBe(200);
    expect(await notificationStatus(notificationId)).toBe("orphaned");
    expect((await readMembership(env, ADDRESS)).active).toBe(false);
  });

  it("marks notifications orphaned when the account was deleted", async () => {
    const chain = await createTestChain();
    await env.DB.prepare(
      "INSERT INTO app_account_tokens (token, address, created_at) VALUES (?, ?, ?)",
    )
      .bind(TOKEN, ADDRESS, Date.now())
      .run();
    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({ notificationId }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationStatus(notificationId)).toBe("orphaned");
    const memberships = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM memberships",
    ).first<{ count: number }>();
    expect(memberships?.count).toBe(0);
  });

  for (const status of ["pending", "running"] as const) {
    it(`treats notifications as orphaned while account deletion is ${status}`, async () => {
      const chain = await createTestChain();
      await insertAccountAndToken();
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO deletion_jobs
           (task_id, address, nonce, status, accepted_at, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?)`,
      )
        .bind(crypto.randomUUID(), ADDRESS, status, now, now, now)
        .run();
      const notificationId = crypto.randomUUID();
      const response = await postWebhook(
        testEnv(),
        notificationPayload({ notificationId }),
        chain,
      );
      expect(response.status).toBe(200);
      expect(await notificationStatus(notificationId)).toBe("orphaned");
      expect((await readMembership(env, ADDRESS)).active).toBe(false);
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM app_store_transactions WHERE address = ?",
        )
          .bind(ADDRESS)
          .first<{ count: number }>(),
      ).toEqual({ count: 0 });
    });
  }

  it("processes notifications normally after account deletion is done", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO deletion_jobs
         (task_id, address, nonce, status, accepted_at, created_at, updated_at, completed_at)
       VALUES (?, ?, NULL, 'done', ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), ADDRESS, now, now, now, now)
      .run();
    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({ notificationId }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationStatus(notificationId)).toBe("processed");
    expect((await readMembership(env, ADDRESS)).active).toBe(true);
  });

  it("returns 200 orphaned after real account deletion without resurrecting membership", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const firstId = crypto.randomUUID();
    const first = await postWebhook(
      testEnv(),
      notificationPayload({ notificationId: firstId }),
      chain,
    );
    expect(first.status).toBe(200);
    expect(await notificationStatus(firstId)).toBe("processed");
    expect((await readMembership(env, ADDRESS)).active).toBe(true);

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO deletion_jobs
         (task_id, address, nonce, status, accepted_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), ADDRESS, now, now, now)
      .run();
    await runAccountDeletionJobs(env, now);
    for (const table of [
      "accounts",
      "memberships",
      "app_store_transactions",
      "app_store_renewal_state",
      "app_account_tokens",
    ]) {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS count FROM ${table} WHERE address = ?`,
      )
        .bind(ADDRESS)
        .first<{ count: number }>();
      expect(row?.count, table).toBe(0);
    }

    // 带交易载荷的事件：appAccountToken 映射已随账号删除 → resolveAddress=null。
    const txId = crypto.randomUUID();
    const afterTransaction = await postWebhook(
      testEnv(),
      notificationPayload({
        notificationId: txId,
        type: "DID_RENEW",
        tx: transaction({ transactionId: "tx-after-delete" }),
      }),
      chain,
    );
    expect(afterTransaction.status).toBe(200);
    expect(await afterTransaction.json()).toEqual({ received: true });
    expect(await notificationStatus(txId)).toBe("orphaned");

    // 仅续订元数据事件：账本归属查询为空 → resolveAddress=null。
    const metaId = crypto.randomUUID();
    const afterMetadata = await postWebhook(
      testEnv(),
      notificationPayload({
        notificationId: metaId,
        type: "DID_CHANGE_RENEWAL_STATUS",
        tx: null,
        renewal: renewalInfo({ originalTransactionId: "orig-1" }),
      }),
      chain,
    );
    expect(afterMetadata.status).toBe(200);
    expect(await notificationStatus(metaId)).toBe("orphaned");

    expect((await readMembership(env, ADDRESS)).active).toBe(false);
    for (const table of [
      "accounts",
      "memberships",
      "app_store_transactions",
      "app_store_renewal_state",
      "app_account_tokens",
    ]) {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS count FROM ${table} WHERE address = ?`,
      )
        .bind(ADDRESS)
        .first<{ count: number }>();
      expect(row?.count, table).toBe(0);
    }
  });

  it("orphans with zero writes when deletion starts after address resolution (transaction path)", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    const base = testEnv();
    let insertedActive = false;
    const db = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!insertedActive) {
              insertedActive = true;
              const now = Date.now();
              await env.DB.prepare(
                `INSERT INTO deletion_jobs
                   (task_id, address, nonce, status, accepted_at, created_at, updated_at)
                 VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
              )
                .bind(crypto.randomUUID(), ADDRESS, now, now, now)
                .run();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const proxied = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "DB") return db;
        return Reflect.get(target, prop, receiver);
      },
    }) as Env;
    const response = await postWebhook(
      proxied,
      notificationPayload({ notificationId }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(insertedActive).toBe(true);
    expect(await notificationStatus(notificationId)).toBe("orphaned");
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM app_store_transactions WHERE address = ?",
      )
        .bind(ADDRESS)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM memberships WHERE address = ?",
      )
        .bind(ADDRESS)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM app_store_renewal_state WHERE address = ?",
      )
        .bind(ADDRESS)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("orphans with zero writes when deletion starts after address resolution (renewal path)", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, revocation_date, revocation_reason,
          app_account_token, raw_sha256, updated_at, effective, is_upgraded)
       VALUES ('seed-tx', 'orig-1', ?, 'keel.membership.annual', 'Production',
               ?, ?, NULL, NULL, ?, ?, ?, 1, 0)`,
    )
      .bind(ADDRESS, now - 1000, now + 86_400_000, TOKEN, "d".repeat(64), now)
      .run();
    const notificationId = crypto.randomUUID();
    const base = testEnv();
    let insertedActive = false;
    const db = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes("INSERT INTO app_store_renewal_state")) {
              return statement;
            }
            return new Proxy(statement, {
              get(stmtTarget, stmtProp) {
                if (stmtProp === "bind") {
                  return (...args: unknown[]) => {
                    const bound = stmtTarget.bind(...args);
                    return new Proxy(bound, {
                      get(boundTarget, boundProp) {
                        if (boundProp === "run") {
                          return async () => {
                            if (!insertedActive) {
                              insertedActive = true;
                              await env.DB.prepare(
                                `INSERT INTO deletion_jobs
                                   (task_id, address, nonce, status, accepted_at, created_at, updated_at)
                                 VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
                              )
                                .bind(
                                  crypto.randomUUID(),
                                  ADDRESS,
                                  now,
                                  now,
                                  now,
                                )
                                .run();
                            }
                            return boundTarget.run();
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
    const proxied = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "DB") return db;
        return Reflect.get(target, prop, receiver);
      },
    }) as Env;
    const response = await postWebhook(
      proxied,
      notificationPayload({
        notificationId,
        type: "DID_CHANGE_RENEWAL_STATUS",
        tx: null,
        renewal: renewalInfo({ autoRenewStatus: 0 }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(insertedActive).toBe(true);
    expect(await notificationStatus(notificationId)).toBe("orphaned");
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM app_store_renewal_state WHERE address = ?",
      )
        .bind(ADDRESS)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("rejects an invalid signature with 400 and writes nothing", async () => {
    const chain = await createTestChain();
    const failing: NotificationVerifier = async () => {
      throw new X509Error("bad chain");
    };
    await expect(
      postWebhook(testEnv(), notificationPayload(), chain, failing),
    ).rejects.toMatchObject({ status: 400 });
    expect(await countNotifications()).toBe(0);
  });

  it("rejects signedDate in the future or older than 7 days", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();

    await expect(
      postWebhook(
        testEnv(),
        notificationPayload({ signedDate: now + 10 * 60 * 1000 }),
        chain,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      postWebhook(
        testEnv(),
        notificationPayload({ signedDate: now - 8 * 86_400_000 }),
        chain,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(await countNotifications()).toBe(0);
  });

  it("rejects bundle id and production appAppleId mismatches", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    await expect(
      postWebhook(
        testEnv(),
        notificationPayload({ dataOverrides: { bundleId: "com.example.other" } }),
        chain,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      postWebhook(
        testEnv(),
        notificationPayload({ dataOverrides: { appAppleId: 1 } }),
        chain,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(await countNotifications()).toBe(0);
  });

  it("fails closed with 503 when Apple config is missing", async () => {
    const chain = await createTestChain();
    await expect(
      postWebhook(
        testEnv({ APPSTORE_BUNDLE_ID: undefined }),
        notificationPayload(),
        chain,
      ),
    ).rejects.toMatchObject({ status: 503, code: "appstore_unavailable" });
  });

  it("accepts sandbox notifications and grants membership", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const payload = notificationPayload({
      environment: "Sandbox",
      tx: transaction({ environment: "Sandbox" }),
    });
    const response = await postWebhook(testEnv(), payload, chain);
    expect(response.status).toBe(200);
    const state = await readMembership(env, ADDRESS);
    expect(state.active).toBe(true);
  });

  it("retries a previously failed notification", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO app_store_notifications
         (notification_id, notification_type, signed_date, environment,
          received_at, status, error)
       VALUES (?, 'SUBSCRIBED', ?, 'Production', ?, 'failed', 'transient')`,
    )
      .bind(notificationId, Date.now(), Date.now())
      .run();

    const response = await postWebhook(
      testEnv(),
      notificationPayload({ notificationId }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationStatus(notificationId)).toBe("processed");
    expect((await readMembership(env, ADDRESS)).active).toBe(true);
  });

  it("retains notifications for 180 days", async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO app_store_notifications
           (notification_id, notification_type, signed_date, environment, received_at, status)
         VALUES ('old', 'SUBSCRIBED', ?, 'Production', ?, 'processed')`,
      ).bind(now - NOTIFICATION_RETENTION_MS - 1, now),
      env.DB.prepare(
        `INSERT INTO app_store_notifications
           (notification_id, notification_type, signed_date, environment, received_at, status)
         VALUES ('new', 'SUBSCRIBED', ?, 'Production', ?, 'processed')`,
      ).bind(now - NOTIFICATION_RETENTION_MS + 86_400_000, now),
    ]);
    await cleanupAppStoreNotifications(env, now);
    const rows = await env.DB.prepare(
      "SELECT notification_id FROM app_store_notifications",
    ).all<{ notification_id: string }>();
    expect(rows.results.map((row) => row.notification_id)).toEqual(["new"]);
  });

  it("records non-apply notification types without touching entitlement", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({ type: "DID_CHANGE_RENEWAL_STATUS", notificationId }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationStatus(notificationId)).toBe("processed");
    const ledger = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM app_store_transactions",
    ).first<{ count: number }>();
    expect(ledger?.count).toBe(0);
    expect((await readMembership(env, ADDRESS)).active).toBe(false);
  });

  it("ignores FAMILY_SHARED transactions but records the notification", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        notificationId,
        tx: transaction({ inAppOwnershipType: "FAMILY_SHARED" }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationStatus(notificationId)).toBe("processed");
    const ledger = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM app_store_transactions",
    ).first<{ count: number }>();
    expect(ledger?.count).toBe(0);
    expect((await readMembership(env, ADDRESS)).active).toBe(false);
  });

  it("skips stale snapshots after a newer REFUND (no resurrection)", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    const expiresAt = now + 86_400_000;

    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 300_000,
            tx: transaction({ expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).active).toBe(true);

    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "REFUND",
            signedDate: now - 200_000,
            tx: transaction({ revocationDate: now - 200_000, expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).until).toBe(0);

    // 旧 SUBSCRIBED 快照重放：更旧的 signedDate → 记 stale，不复活。
    const replayId = crypto.randomUUID();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            notificationId: replayId,
            signedDate: now - 300_000,
            tx: transaction({ expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).until).toBe(0);
    const staleRow = await env.DB.prepare(
      "SELECT status, error FROM app_store_notifications WHERE notification_id = ?",
    )
      .bind(replayId)
      .first<{ status: string; error: string | null }>();
    expect(staleRow).toEqual({ status: "processed", error: "stale" });

    // 兜底：更新的普通事件即使快照 revocationDate 为空，也不清除已有撤销。
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_RENEW",
            signedDate: now - 100_000,
            tx: transaction({ expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).until).toBe(0);
  });

  it("does not let record-only events block an older REFUND", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    const expiresAt = now + 86_400_000;

    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 500_000,
            tx: transaction({ expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);

    // 只记录事件（不落账本），signedDate 更晚。
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_CHANGE_RENEWAL_STATUS",
            signedDate: now - 100_000,
            tx: transaction({ expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);

    // 更早 signedDate 的 REFUND 重试：不得被 record-only 事件判 stale。
    const refundId = crypto.randomUUID();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "REFUND",
            notificationId: refundId,
            signedDate: now - 200_000,
            tx: transaction({ revocationDate: now - 200_000, expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).until).toBe(0);
    const refundRow = await env.DB.prepare(
      "SELECT status, error FROM app_store_notifications WHERE notification_id = ?",
    )
      .bind(refundId)
      .first<{ status: string; error: string | null }>();
    expect(refundRow).toEqual({ status: "processed", error: null });
  });

  it("restores membership on REFUND_REVERSED and blocks older REFUND replays", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    const expiresAt = now + 86_400_000;

    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 300_000,
            tx: transaction({ expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "REFUND",
            signedDate: now - 200_000,
            tx: transaction({ revocationDate: now - 200_000, expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).until).toBe(0);

    // 快照仍带 revocationDate，但 REFUND_REVERSED 显式清撤销并恢复权益。
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "REFUND_REVERSED",
            signedDate: now - 100_000,
            tx: transaction({ revocationDate: now - 200_000, expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    const restored = await readMembership(env, ADDRESS);
    expect(restored.active).toBe(true);
    expect(restored.until).toBe(expiresAt);

    // 更旧的 REFUND 重放被 signedDate 守卫挡住，不能把权益再打回去。
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "REFUND",
            notificationId: crypto.randomUUID(),
            signedDate: now - 200_000,
            tx: transaction({ revocationDate: now - 200_000, expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).until).toBe(expiresAt);
  });

  it("returns 200 on orphaned replay", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    const payload = notificationPayload({
      notificationId,
      tx: transaction({ appAccountToken: "00000000-0000-0000-0000-000000000000" }),
    });
    expect((await postWebhook(testEnv(), payload, chain)).status).toBe(200);
    expect((await postWebhook(testEnv(), payload, chain)).status).toBe(200);
    expect(await notificationStatus(notificationId)).toBe("orphaned");
    expect(await countNotifications()).toBe(1);
  });

  it("enforces the signedPayload size limit with 400", async () => {
    const chain = await createTestChain();
    const huge = `${await chain.signJws(notificationPayload())}${"A".repeat(48 * 1024)}`;
    const request = new Request("https://keel.test/v1/webhooks/appstore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedPayload: huge }),
    });
    await expect(
      handleAppStoreWebhook(request, testEnv(), verifierFor(chain)),
    ).rejects.toMatchObject({ status: 400 });
    expect(await countNotifications()).toBe(0);
  });

  it("rate limits before writing notifications", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const windowStart = Math.floor(Date.now() / 60_000) * 60_000;
    await env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES ('appstore_notify', 'local', ?, 600)`,
    )
      .bind(windowStart)
      .run();
    await expect(
      postWebhook(testEnv(), notificationPayload(), chain),
    ).rejects.toMatchObject({ status: 429 });
    expect(await countNotifications()).toBe(0);
  });

  it("maps quarterly product notifications to the quarterly tier", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const payload = notificationPayload({
      tx: transaction({ productId: "keel.membership.quarterly" }),
    });
    expect((await postWebhook(testEnv(), payload, chain)).status).toBe(200);
    const state = await readMembership(env, ADDRESS);
    expect(state.active).toBe(true);
    expect(state.tier).toBe("quarterly");
  });

  it("rejects notifications for unknown product ids with 400 and writes nothing", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    await expect(
      postWebhook(
        testEnv(),
        notificationPayload({
          tx: transaction({ productId: "keel.membership.unknown" }),
        }),
        chain,
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    expect(await countNotifications()).toBe(0);
    const ledger = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM app_store_transactions",
    ).first<{ count: number }>();
    expect(ledger?.count).toBe(0);
    expect((await readMembership(env, ADDRESS)).active).toBe(false);
  });

  it("writes signedRenewalInfo metadata together with a transaction apply", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const signed = Date.now() - 1_000;
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        renewal: renewalInfo({
          autoRenewStatus: 1,
          autoRenewProductId: "keel.membership.quarterly",
          signedDate: signed,
        }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await readMembership(env, ADDRESS)).toMatchObject({
      active: true,
      tier: "annual",
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
    expect(await renewalStateRow("orig-1")).toEqual({
      address: ADDRESS,
      auto_renew: 1,
      auto_renew_signed_date: signed,
      auto_renew_product_id: "keel.membership.quarterly",
      auto_renew_product_signed_date: signed,
    });
  });

  it("resolves a transaction-less metadata event via the ledger and persists originalTransactionId", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    expect((await postWebhook(testEnv(), notificationPayload(), chain)).status).toBe(200);

    const notificationId = crypto.randomUUID();
    const signed = Date.now() - 100;
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_CHANGE_RENEWAL_STATUS",
        notificationId,
        tx: null,
        renewal: renewalInfo({ autoRenewStatus: 0, signedDate: signed }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationResult(notificationId)).toEqual({
      status: "processed",
      error: null,
    });
    const row = await env.DB.prepare(
      "SELECT original_transaction_id FROM app_store_notifications WHERE notification_id = ?",
    )
      .bind(notificationId)
      .first<{ original_transaction_id: string | null }>();
    expect(row?.original_transaction_id).toBe("orig-1");
    const state = await readMembership(env, ADDRESS);
    expect(state.autoRenew).toBe(false);
    expect(state).not.toHaveProperty("pendingProductId");
    // 关闭续订仍保留最新目标商品。
    expect((await renewalStateRow("orig-1"))?.auto_renew_product_id).toBe(
      "keel.membership.annual",
    );
  });

  it("writes metadata that arrives before any membership or ledger row", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const signed = Date.now() - 1_000;
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_CHANGE_RENEWAL_STATUS",
            renewal: renewalInfo({
              autoRenewStatus: 0,
              autoRenewProductId: "keel.membership.quarterly",
              signedDate: signed,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).active).toBe(false);
    expect(await renewalStateRow("orig-1")).toEqual({
      address: ADDRESS,
      auto_renew: 0,
      auto_renew_signed_date: signed,
      auto_renew_product_id: "keel.membership.quarterly",
      auto_renew_product_signed_date: signed,
    });

    // 后续交易才落账：membership 关联后元数据立即生效。
    expect((await postWebhook(testEnv(), notificationPayload(), chain)).status).toBe(200);
    const state = await readMembership(env, ADDRESS);
    expect(state).toMatchObject({
      active: true,
      productId: "keel.membership.annual",
      autoRenew: false,
    });
    expect(state).not.toHaveProperty("pendingProductId");
  });

  it("restores pendingProductId when autoRenew is turned back on", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            renewal: renewalInfo({
              autoRenewStatus: 1,
              autoRenewProductId: "keel.membership.quarterly",
              signedDate: now - 1_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).pendingProductId).toBe(
      "keel.membership.quarterly",
    );

    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_CHANGE_RENEWAL_STATUS",
            tx: null,
            signedDate: now - 500,
            renewal: renewalInfo({
              autoRenewStatus: 0,
              autoRenewProductId: "keel.membership.quarterly",
              signedDate: now - 500,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    let state = await readMembership(env, ADDRESS);
    expect(state.autoRenew).toBe(false);
    expect(state).not.toHaveProperty("pendingProductId");

    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_CHANGE_RENEWAL_STATUS",
            subtype: "AUTO_RENEW_ENABLED",
            tx: null,
            signedDate: now - 100,
            renewal: renewalInfo({
              autoRenewStatus: undefined,
              autoRenewProductId: undefined,
              signedDate: now - 100,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    state = await readMembership(env, ADDRESS);
    expect(state.autoRenew).toBe(true);
    expect(state.pendingProductId).toBe("keel.membership.quarterly");
  });

  it("applies PREF UPGRADE with a transaction immediately", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 10_000,
            tx: transaction({
              expiresDate: now + 30 * 86_400_000,
            }),
            renewal: renewalInfo({
              autoRenewStatus: 1,
              autoRenewProductId: "keel.membership.annual",
              signedDate: now - 10_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS)).tier).toBe("annual");

    const upgradeExpiry = now + 120 * 86_400_000;
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_CHANGE_RENEWAL_PREF",
        subtype: "UPGRADE",
        signedDate: now - 100,
        tx: transaction({
          transactionId: "tx-upgrade",
          productId: "keel.membership.quarterly",
          purchaseDate: now - 50,
          expiresDate: upgradeExpiry,
        }),
        renewal: renewalInfo({
          autoRenewStatus: 1,
          autoRenewProductId: "keel.membership.quarterly",
          signedDate: now - 100,
        }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    const state = await readMembership(env, ADDRESS, now);
    expect(state).toMatchObject({
      active: true,
      tier: "quarterly",
      productId: "keel.membership.quarterly",
      until: upgradeExpiry,
      autoRenew: true,
    });
    expect(state).not.toHaveProperty("pendingProductId");
    const rows = await env.DB.prepare(
      "SELECT transaction_id, is_upgraded FROM app_store_transactions ORDER BY transaction_id",
    ).all<{ transaction_id: string; is_upgraded: number }>();
    expect(rows.results).toEqual([
      { transaction_id: "tx-1", is_upgraded: 1 },
      { transaction_id: "tx-upgrade", is_upgraded: 0 },
    ]);
  });

  it("marks the old row upgraded on ASSN PREF UPGRADE and never revives it after REFUND", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    const quarterlyExpiry = now + 200 * 86_400_000;
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 10_000,
            tx: transaction({
              transactionId: "tx-q-old",
              productId: "keel.membership.quarterly",
              purchaseDate: now - 2 * 86_400_000,
              expiresDate: quarterlyExpiry,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      active: true,
      tier: "quarterly",
      until: quarterlyExpiry,
    });

    // 管理订阅升级到年度：无客户端 POST，仅 ASSN PREF UPGRADE 带新交易。
    const annualExpiry = now + 100 * 86_400_000;
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_CHANGE_RENEWAL_PREF",
            subtype: "UPGRADE",
            signedDate: now - 1_000,
            tx: transaction({
              transactionId: "tx-a-new",
              productId: "keel.membership.annual",
              purchaseDate: now - 500,
              expiresDate: annualExpiry,
            }),
            renewal: renewalInfo({
              autoRenewStatus: 1,
              autoRenewProductId: "keel.membership.annual",
              signedDate: now - 1_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      active: true,
      tier: "annual",
      productId: "keel.membership.annual",
      until: annualExpiry,
    });
    const oldRow = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 'tx-q-old'",
    ).first<{ is_upgraded: number }>();
    expect(oldRow?.is_upgraded).toBe(1);

    // 新年度交易退款后不得回退到旧季度权益。
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "REFUND",
            signedDate: now - 10,
            tx: transaction({
              transactionId: "tx-a-new",
              productId: "keel.membership.annual",
              purchaseDate: now - 500,
              expiresDate: annualExpiry,
              revocationDate: now - 20,
              revocationReason: 0,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      active: false,
      until: 0,
    });
    const oldRowAfter = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 'tx-q-old'",
    ).first<{ is_upgraded: number }>();
    expect(oldRowAfter?.is_upgraded).toBe(1);
  });

  it("stores a future PREF UPGRADE transaction as effective=0 without switching plan", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 10_000,
            tx: transaction({ expiresDate: now + 30 * 86_400_000 }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);

    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_CHANGE_RENEWAL_PREF",
        subtype: "UPGRADE",
        signedDate: now - 100,
        tx: transaction({
          transactionId: "tx-upgrade-future",
          productId: "keel.membership.quarterly",
          purchaseDate: now + 60_000,
          expiresDate: now + 120 * 86_400_000,
        }),
        renewal: renewalInfo({
          autoRenewStatus: 1,
          autoRenewProductId: "keel.membership.quarterly",
          signedDate: now - 100,
        }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      active: true,
      tier: "annual",
      productId: "keel.membership.annual",
      until: now + 30 * 86_400_000,
    });
    const row = await env.DB.prepare(
      "SELECT effective FROM app_store_transactions WHERE transaction_id = 'tx-upgrade-future'",
    ).first<{ effective: number }>();
    expect(row?.effective).toBe(0);
  });

  it("keeps PREF DOWNGRADE as pending metadata + effective=0 audit row until it takes effect", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    const annualExpiry = now + 30 * 86_400_000;
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 10_000,
            tx: transaction({ expiresDate: annualExpiry }),
            renewal: renewalInfo({
              autoRenewStatus: 1,
              autoRenewProductId: "keel.membership.annual",
              signedDate: now - 10_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);

    const quarterlyExpiry = now + 120 * 86_400_000;
    const downgradeId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_CHANGE_RENEWAL_PREF",
        subtype: "DOWNGRADE",
        notificationId: downgradeId,
        signedDate: now - 100,
        tx: transaction({
          transactionId: "tx-downgrade",
          productId: "keel.membership.quarterly",
          purchaseDate: now,
          expiresDate: quarterlyExpiry,
        }),
        renewal: renewalInfo({
          autoRenewStatus: 1,
          autoRenewProductId: "keel.membership.quarterly",
          signedDate: now - 100,
        }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationResult(downgradeId)).toEqual({
      status: "processed",
      error: null,
    });
    // 降级预交易即使 expiresDate 更长也不能提前切当前方案。
    expect(await readMembership(env, ADDRESS, now)).toEqual({
      active: true,
      until: annualExpiry,
      tier: "annual",
      source: "ios",
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
    const preRow = await env.DB.prepare(
      "SELECT effective FROM app_store_transactions WHERE transaction_id = 'tx-downgrade'",
    ).first<{ effective: number }>();
    expect(preRow?.effective).toBe(0);

    // 后续生效事件（DID_RENEW 同交易）才提升 effective 并切换方案。
    const renewResponse = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_RENEW",
        signedDate: now - 50,
        tx: transaction({
          transactionId: "tx-downgrade",
          productId: "keel.membership.quarterly",
          purchaseDate: now,
          expiresDate: quarterlyExpiry,
        }),
        renewal: renewalInfo({
          autoRenewStatus: 1,
          autoRenewProductId: "keel.membership.quarterly",
          signedDate: now - 50,
        }),
      }),
      chain,
    );
    expect(renewResponse.status).toBe(200);
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      active: true,
      tier: "quarterly",
      productId: "keel.membership.quarterly",
      until: quarterlyExpiry,
    });
  });

  it("isolates an old chain's late metadata event from the current chain", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            renewal: renewalInfo({
              autoRenewStatus: 1,
              autoRenewProductId: "keel.membership.quarterly",
              signedDate: now - 1_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    // 旧链历史行与元数据（同地址）。
    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, raw_sha256, updated_at)
       VALUES ('old-tx', 'orig-old', ?, 'keel.membership.annual', 'Production',
               ?, ?, ?, ?)`,
    )
      .bind(ADDRESS, now - 200_000_000, now - 100_000_000, "e".repeat(64), now)
      .run();
    await env.DB.prepare(
      `INSERT INTO app_store_renewal_state
         (original_transaction_id, address, auto_renew, auto_renew_signed_date,
          auto_renew_product_id, auto_renew_product_signed_date, updated_at)
       VALUES ('orig-old', ?, 1, ?, 'keel.membership.quarterly', ?, ?)`,
    )
      .bind(ADDRESS, now - 500, now - 500, now)
      .run();

    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_CHANGE_RENEWAL_STATUS",
        tx: null,
        signedDate: now - 100,
        renewal: renewalInfo({
          autoRenewStatus: 0,
          autoRenewProductId: "keel.membership.annual",
          originalTransactionId: "orig-old",
          signedDate: now - 100,
        }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    // 旧链行更新；当前链 orig-1 的元数据与读取结果不受影响。
    expect(await renewalStateRow("orig-old")).toEqual({
      address: ADDRESS,
      auto_renew: 0,
      auto_renew_signed_date: now - 100,
      auto_renew_product_id: "keel.membership.annual",
      auto_renew_product_signed_date: now - 100,
    });
    expect(await renewalStateRow("orig-1")).toEqual({
      address: ADDRESS,
      auto_renew: 1,
      auto_renew_signed_date: now - 1_000,
      auto_renew_product_id: "keel.membership.quarterly",
      auto_renew_product_signed_date: now - 1_000,
    });
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
  });

  it("records stale-renewal and keeps newer metadata on field-level signedDate guard", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            renewal: renewalInfo({
              autoRenewStatus: 1,
              autoRenewProductId: "keel.membership.quarterly",
              signedDate: now - 1_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);

    // STATUS 的签名为更旧时间：两个被请求字段都落后 → stale-renewal。
    const staleStatusId = crypto.randomUUID();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_CHANGE_RENEWAL_STATUS",
            notificationId: staleStatusId,
            tx: null,
            signedDate: now - 2_000,
            renewal: renewalInfo({
              autoRenewStatus: 0,
              autoRenewProductId: "keel.membership.annual",
              signedDate: now - 2_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect(await notificationResult(staleStatusId)).toEqual({
      status: "processed",
      error: "stale-renewal",
    });
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });

    // PREF 更旧签名同样 stale-renewal。
    const stalePrefId = crypto.randomUUID();
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            type: "DID_CHANGE_RENEWAL_PREF",
            subtype: "DOWNGRADE",
            notificationId: stalePrefId,
            tx: null,
            signedDate: now - 2_000,
            renewal: renewalInfo({
              autoRenewProductId: "keel.membership.annual",
              signedDate: now - 2_000,
            }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect(await notificationResult(stalePrefId)).toEqual({
      status: "processed",
      error: "stale-renewal",
    });
    expect((await renewalStateRow("orig-1"))?.auto_renew_product_id).toBe(
      "keel.membership.quarterly",
    );
  });

  it("marks the notification orphaned when token and ledger addresses conflict", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, raw_sha256, updated_at)
       VALUES ('other-tx', 'orig-1', 'kl1other', 'keel.membership.annual', 'Production',
               ?, ?, ?, ?)`,
    )
      .bind(now - 1_000, now + 86_400_000, "f".repeat(64), now)
      .run();
    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        notificationId,
        renewal: renewalInfo({ autoRenewStatus: 0, signedDate: now - 100 }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationResult(notificationId)).toEqual({
      status: "orphaned",
      error: null,
    });
    const renewal = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_renewal_state",
    ).first<{ n: number }>();
    expect(renewal?.n).toBe(0);
    const memberships = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM memberships",
    ).first<{ n: number }>();
    expect(memberships?.n).toBe(0);
  });

  it("rejects a malformed signedRenewalInfo with 400 and writes nothing", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    await expect(
      postWebhook(
        testEnv(),
        notificationPayload({
          dataOverrides: { signedRenewalInfo: "not-a-jws" },
        }),
        chain,
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    await expect(
      postWebhook(
        testEnv(),
        notificationPayload({
          dataOverrides: { signedRenewalInfo: 123 },
        }),
        chain,
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    expect(await countNotifications()).toBe(0);
    const renewal = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_renewal_state",
    ).first<{ n: number }>();
    expect(renewal?.n).toBe(0);
  });

  it("blocks a stale PREF UPGRADE transaction with the newer APPLY baseline", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    const annualExpiry = now + 30 * 86_400_000;
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 1_000,
            tx: transaction({ expiresDate: annualExpiry }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);
    expect((await readMembership(env, ADDRESS, now)).tier).toBe("annual");

    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_CHANGE_RENEWAL_PREF",
        subtype: "UPGRADE",
        notificationId,
        signedDate: now - 5_000,
        tx: transaction({
          transactionId: "tx-stale-upgrade",
          productId: "keel.membership.quarterly",
          purchaseDate: now - 6_000,
          expiresDate: now + 120 * 86_400_000,
        }),
        renewal: renewalInfo({
          autoRenewStatus: 1,
          autoRenewProductId: "keel.membership.quarterly",
          signedDate: now - 5_000,
        }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationResult(notificationId)).toEqual({
      status: "processed",
      error: "stale",
    });
    const ledger = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_transactions WHERE transaction_id = 'tx-stale-upgrade'",
    ).first<{ n: number }>();
    expect(ledger?.n).toBe(0);
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      active: true,
      tier: "annual",
      until: annualExpiry,
    });
  });

  it("persists renewal metadata on an APPLY event without a transaction payload", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const now = Date.now();
    const expiresAt = now + 86_400_000;
    expect(
      (
        await postWebhook(
          testEnv(),
          notificationPayload({
            signedDate: now - 2_000,
            tx: transaction({ expiresDate: expiresAt }),
          }),
          chain,
        )
      ).status,
    ).toBe(200);

    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        type: "DID_RENEW",
        notificationId,
        tx: null,
        signedDate: now - 100,
        renewal: renewalInfo({
          autoRenewStatus: 0,
          autoRenewProductId: "keel.membership.quarterly",
          signedDate: now - 100,
        }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationResult(notificationId)).toEqual({
      status: "processed",
      error: null,
    });
    expect(await readMembership(env, ADDRESS, now)).toMatchObject({
      active: true,
      tier: "annual",
      until: expiresAt,
      autoRenew: false,
    });
    expect(await renewalStateRow("orig-1")).toEqual({
      address: ADDRESS,
      auto_renew: 0,
      auto_renew_signed_date: now - 100,
      auto_renew_product_id: "keel.membership.quarterly",
      auto_renew_product_signed_date: now - 100,
    });
  });

  it("ignores FAMILY_SHARED transactions even when renewal metadata is present", async () => {
    const chain = await createTestChain();
    await insertAccountAndToken();
    const notificationId = crypto.randomUUID();
    const response = await postWebhook(
      testEnv(),
      notificationPayload({
        notificationId,
        tx: transaction({ inAppOwnershipType: "FAMILY_SHARED" }),
        renewal: renewalInfo({ autoRenewStatus: 1, signedDate: Date.now() - 100 }),
      }),
      chain,
    );
    expect(response.status).toBe(200);
    expect(await notificationResult(notificationId)).toEqual({
      status: "processed",
      error: null,
    });
    const ledger = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_transactions",
    ).first<{ n: number }>();
    expect(ledger?.n).toBe(0);
    const renewalCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_renewal_state",
    ).first<{ n: number }>();
    expect(renewalCount?.n).toBe(0);
    expect((await readMembership(env, ADDRESS)).active).toBe(false);
  });
});
