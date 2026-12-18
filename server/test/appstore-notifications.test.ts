/**
 * ASSN V2 webhook（P3）：验签注入（自建链）、事件矩阵、幂等、orphaned、
 * signedDate 边界、400 零写入、failed 重试与 180 天清理。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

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
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM app_store_notifications"),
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
  tx?: Record<string, unknown> | null;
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
    ...options.dataOverrides,
  };
  return {
    notificationType: options.type ?? "SUBSCRIBED",
    notificationUUID: options.notificationId ?? crypto.randomUUID(),
    signedDate: options.signedDate ?? Date.now(),
    version: "2.0",
    data,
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
});
