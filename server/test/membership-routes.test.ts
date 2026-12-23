/**
 * 会员路由（P2）：GET /v1/membership、POST /v1/membership/appstore、
 * POST /v1/membership/app-account-token。Apple 侧用注入的 lookup，不联网。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runAccountDeletionJobs } from "../src/account-delete-worker";
import {
  AppStoreInvalidTransactionError,
  AppStoreUnavailableError,
  type AppStoreRenewalInfo,
  type AppStoreSubscriptionSnapshot,
  type AppStoreTransaction,
} from "../src/appstore-api";
import type { Env } from "../src/config";
import { errorResponse } from "../src/errors";
import {
  ensureAppAccountToken,
  handleGetMembership,
  handleSubmitAppStoreTransaction,
  type AppStoreLookup,
} from "../src/membership";
import { BASE, login, post } from "./ws-helpers";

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
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
});

function tx(overrides: Partial<AppStoreTransaction> = {}): AppStoreTransaction {
  return {
    transactionId: "route-t1",
    originalTransactionId: "route-o1",
    productId: "keel.membership.annual",
    environment: "Production",
    purchaseDate: 1_000,
    expiresDate: Date.now() + 86_400_000,
    revocationDate: null,
    revocationReason: null,
    appAccountToken: null,
    rawSha256: "b".repeat(64),
    ...overrides,
  };
}

const EMPTY_RENEWAL: AppStoreRenewalInfo = {
  autoRenew: null,
  autoRenewProductId: null,
  originalTransactionId: null,
  signedDate: null,
};

function renewalFor(
  transaction: AppStoreTransaction,
  overrides: Partial<AppStoreRenewalInfo> = {},
): AppStoreRenewalInfo {
  return {
    ...EMPTY_RENEWAL,
    originalTransactionId: transaction.originalTransactionId,
    ...overrides,
  };
}

function snapshotFor(
  transaction: AppStoreTransaction,
  overrides: Partial<AppStoreSubscriptionSnapshot> = {},
): AppStoreSubscriptionSnapshot {
  return {
    originalTransactionId: transaction.originalTransactionId,
    activeTransaction: transaction,
    latestTransaction: transaction,
    ambiguous: false,
    upgradedTransactionIds: [],
    renewal: renewalFor(transaction),
    ...overrides,
  };
}

interface LookupCalls {
  fetchTransaction: Array<{ transactionId: string; now: number }>;
  fetchSubscriptionStatus: Array<{
    originalTransactionId: string;
    address: string;
    now: number;
  }>;
}

function lookupFor(
  transaction: AppStoreTransaction,
  snapshot: AppStoreSubscriptionSnapshot = snapshotFor(transaction),
  calls?: LookupCalls,
): AppStoreLookup {
  return {
    fetchTransaction: async (_env, transactionId, now) => {
      calls?.fetchTransaction.push({ transactionId, now });
      return transaction;
    },
    fetchSubscriptionStatus: async (_env, originalTransactionId, address, now) => {
      calls?.fetchSubscriptionStatus.push({ originalTransactionId, address, now });
      return snapshot;
    },
  };
}

async function submitWithLookup(
  body: Record<string, unknown>,
  address: string,
  transaction: AppStoreTransaction,
  lookup: AppStoreLookup = lookupFor(transaction),
): Promise<Response> {
  return handleSubmitAppStoreTransaction(submitRequest(body), env, {
    address,
    tokenHash: "test",
    platform: "ios",
  }, lookup);
}

function submitRequest(body: unknown): Request {
  return new Request(`${BASE}/v1/membership/appstore`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET /v1/membership", () => {
  it("requires an access token", async () => {
    const response = await SELF.fetch(`${BASE}/v1/membership`);
    expect(response.status).toBe(401);
  });

  it("returns the empty shape for a non-member", async () => {
    const account = await login(0x41);
    const response = await SELF.fetch(`${BASE}/v1/membership`, {
      headers: { authorization: `Bearer ${account.accessToken}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      active: false,
      until: 0,
      tier: "",
      source: "",
      enforced: false,
    });
  });

  it("reports enforcement for the request platform header", async () => {
    const account = await login(0x4d);
    const authHeader = { authorization: `Bearer ${account.accessToken}` };

    const ios = await SELF.fetch(`${BASE}/v1/membership`, {
      headers: { ...authHeader, "x-keel-platform": "ios" },
    });
    expect(((await ios.json()) as { enforced: boolean }).enforced).toBe(true);

    const android = await SELF.fetch(`${BASE}/v1/membership`, {
      headers: { ...authHeader, "x-keel-platform": "android" },
    });
    expect(((await android.json()) as { enforced: boolean }).enforced).toBe(false);

    const missing = await SELF.fetch(`${BASE}/v1/membership`, {
      headers: authHeader,
    });
    expect(((await missing.json()) as { enforced: boolean }).enforced).toBe(false);
  });

  it("returns the membership state after a purchase is applied", async () => {
    const account = await login(0x42);
    const token = await ensureAppAccountToken(env, account.address);
    const transaction = tx({ appAccountToken: token });
    await submitWithLookup(
      { transactionId: transaction.transactionId },
      account.address,
      transaction,
    );

    const response = await SELF.fetch(`${BASE}/v1/membership`, {
      headers: { authorization: `Bearer ${account.accessToken}` },
    });
    expect(await response.json()).toMatchObject({
      active: true,
      until: transaction.expiresDate,
      tier: "annual",
      source: "ios",
    });
  });

  it("fails closed (500) when D1 read fails", async () => {
    // 局部 env 副本，绝不改写 cloudflare:test 的共享 env（会污染后续用例）。
    const failingEnv = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("db down");
        },
      },
    } as unknown as Env;
    let response: Response;
    try {
      await handleGetMembership(failingEnv, {
        address: "kl1fail",
        tokenHash: "test",
        platform: "ios",
      });
      throw new Error("expected rejection");
    } catch (error) {
      response = errorResponse(error, "test-request-id");
    }
    expect(response.status).toBe(500);
  });
});

describe("POST /v1/membership/app-account-token", () => {
  it("requires an access token", async () => {
    const response = await post("/v1/membership/app-account-token", {});
    expect(response.status).toBe(401);
  });

  it("issues a stable token per address", async () => {
    const account = await login(0x43);
    const first = await post(
      "/v1/membership/app-account-token",
      {},
      account.accessToken,
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { token: string };
    expect(firstBody.token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const second = await post(
      "/v1/membership/app-account-token",
      {},
      account.accessToken,
    );
    expect(((await second.json()) as { token: string }).token).toBe(
      firstBody.token,
    );
  });
});

describe("POST /v1/membership/appstore", () => {
  it("requires an access token", async () => {
    const response = await post("/v1/membership/appstore", {
      transactionId: "x",
    });
    expect(response.status).toBe(401);
  });

  it("validates the body shape", async () => {
    const account = await login(0x44);
    const cases: Array<[unknown, string]> = [
      [{}, "none"],
      [{ transactionId: "a", originalTransactionId: "b" }, "both"],
      [{ transactionId: 42 }, "type"],
      [{ transactionId: "x".repeat(65) }, "long"],
    ];
    for (const [body, label] of cases) {
      const response = await post(
        "/v1/membership/appstore",
        body,
        account.accessToken,
      );
      expect(response.status, label).toBe(400);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
        label,
      ).toBe("invalid_request");
    }
  });

  it("applies a verified transaction and is idempotent", async () => {
    const account = await login(0x45);
    const token = await ensureAppAccountToken(env, account.address);
    const transaction = tx({
      transactionId: "route-t45",
      appAccountToken: token,
    });

    const first = await submitWithLookup(
      { transactionId: "route-t45" },
      account.address,
      transaction,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      active: true,
      until: transaction.expiresDate,
      source: "ios",
    });

    const second = await submitWithLookup(
      { transactionId: "route-t45" },
      account.address,
      transaction,
    );
    expect(second.status).toBe(200);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM app_store_transactions WHERE address = ?",
    )
      .bind(account.address)
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("supports restore via originalTransactionId", async () => {
    const account = await login(0x46);
    const token = await ensureAppAccountToken(env, account.address);
    const transaction = tx({
      transactionId: "route-t46",
      appAccountToken: token,
    });
    const lookup: AppStoreLookup = {
      fetchTransaction: () => {
        throw new Error("should not fetch single transaction");
      },
      fetchSubscriptionStatus: async () => snapshotFor(transaction),
    };

    const response = await submitWithLookup(
      { originalTransactionId: "route-o1" },
      account.address,
      transaction,
      lookup,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ active: true });
  });

  it("returns active:false for an expired transaction", async () => {
    const account = await login(0x47);
    const token = await ensureAppAccountToken(env, account.address);
    const expiresDate = Date.now() - 60_000;
    const transaction = tx({
      transactionId: "route-t47",
      expiresDate,
      appAccountToken: token,
    });
    const snapshot = snapshotFor(transaction, {
      activeTransaction: null,
      latestTransaction: transaction,
    });
    const response = await submitWithLookup(
      { transactionId: "route-t47" },
      account.address,
      transaction,
      lookupFor(transaction, snapshot),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      active: false,
      until: expiresDate,
    });
  });

  it("rejects a transaction without appAccountToken", async () => {
    const account = await login(0x4a);
    await ensureAppAccountToken(env, account.address);
    await expect(
      submitWithLookup(
        { transactionId: "route-t4a" },
        account.address,
        tx({ transactionId: "route-t4a" }),
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
  });

  it("rejects a foreign appAccountToken", async () => {
    const account = await login(0x4b);
    const other = await login(0x4c);
    const foreign = await ensureAppAccountToken(env, other.address);
    await ensureAppAccountToken(env, account.address);
    await expect(
      submitWithLookup(
        { transactionId: "route-t4b" },
        account.address,
        tx({ transactionId: "route-t4b", appAccountToken: foreign }),
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
  });

  it("rejects a transaction already bound to another address", async () => {
    const account = await login(0x48);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, raw_sha256, updated_at)
       VALUES ('route-t48', 'route-o48', 'kl1other', 'p', 'Production', ?, ?, ?, ?)`,
    )
      .bind(now, now + 1000, "c".repeat(64), now)
      .run();

    await expect(
      submitWithLookup(
        { transactionId: "route-t48" },
        account.address,
        tx({
          transactionId: "route-t48",
          originalTransactionId: "route-o48",
          appAccountToken: token,
        }),
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
  });

  it("fails closed and rate-limits when Apple config is missing", async () => {
    const account = await login(0x49);
    let last: Response | null = null;
    for (let index = 0; index < 11; index += 1) {
      last = await post(
        "/v1/membership/appstore",
        { transactionId: "route-ratelimit" },
        account.accessToken,
      );
      if (index < 10) {
        expect(last.status).toBe(503);
        expect(last.headers.get("retry-after")).toBe("60");
        expect(
          ((await last.json()) as { error: { code: string } }).error.code,
        ).toBe("appstore_unavailable");
      }
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get("retry-after")).not.toBeNull();
    const limited = (await last!.json()) as {
      error: { code: string; retryAfterMs?: number };
    };
    expect(limited.error.code).toBe("rate_limited");
    expect(limited.error.retryAfterMs).toBeGreaterThan(0);
  });

  it("maps product ids to tiers and rejects unknown products", async () => {
    const account = await login(0x4e);
    const token = await ensureAppAccountToken(env, account.address);
    const quarterly = tx({
      transactionId: "route-t4e",
      productId: "keel.membership.quarterly",
      appAccountToken: token,
    });
    const ok = await submitWithLookup(
      { transactionId: "route-t4e" },
      account.address,
      quarterly,
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      active: true,
      tier: "quarterly",
      source: "ios",
    });

    await expect(
      submitWithLookup(
        { transactionId: "route-t4f" },
        account.address,
        tx({
          transactionId: "route-t4f",
          productId: "keel.membership.unknown",
          appAccountToken: token,
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_transaction", status: 400 });
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM app_store_transactions WHERE address = ?",
    )
      .bind(account.address)
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("returns productId and renewal metadata persisted from the status snapshot", async () => {
    const account = await login(0x51);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const transaction = tx({
      transactionId: "route-t51",
      originalTransactionId: "route-o51",
      appAccountToken: token,
    });
    const snapshot = snapshotFor(transaction, {
      renewal: renewalFor(transaction, {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        signedDate: now - 1_000,
      }),
    });
    const calls: LookupCalls = { fetchTransaction: [], fetchSubscriptionStatus: [] };
    const response = await submitWithLookup(
      { transactionId: "route-t51" },
      account.address,
      transaction,
      lookupFor(transaction, snapshot, calls),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      active: true,
      tier: "annual",
      source: "ios",
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
    expect(calls.fetchSubscriptionStatus).toHaveLength(1);
    expect(calls.fetchSubscriptionStatus[0]).toMatchObject({
      originalTransactionId: "route-o51",
      address: account.address,
    });
    const renewal = await env.DB.prepare(
      `SELECT auto_renew, auto_renew_product_id
         FROM app_store_renewal_state WHERE original_transaction_id = 'route-o51'`,
    ).first<{ auto_renew: number; auto_renew_product_id: string }>();
    expect(renewal).toEqual({
      auto_renew: 1,
      auto_renew_product_id: "keel.membership.quarterly",
    });
  });

  it("does not write renewal state when the snapshot renewal has no signedDate", async () => {
    const account = await login(0x52);
    const token = await ensureAppAccountToken(env, account.address);
    const transaction = tx({
      transactionId: "route-t52",
      originalTransactionId: "route-o52",
      appAccountToken: token,
    });
    const snapshot = snapshotFor(transaction, {
      renewal: renewalFor(transaction, {
        autoRenew: false,
        autoRenewProductId: "keel.membership.quarterly",
        signedDate: null,
      }),
    });
    const response = await submitWithLookup(
      { transactionId: "route-t52" },
      account.address,
      transaction,
      lookupFor(transaction, snapshot),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("autoRenew");
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_renewal_state",
    ).first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("stores a non-active downgrade transaction as effective=0 until it becomes active", async () => {
    const account = await login(0x53);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const current = tx({
      transactionId: "route-cur53",
      originalTransactionId: "route-o53",
      productId: "keel.membership.annual",
      purchaseDate: now - 1_000,
      expiresDate: now + 30 * 86_400_000,
      appAccountToken: token,
    });
    const pre = tx({
      transactionId: "route-pre53",
      originalTransactionId: "route-o53",
      productId: "keel.membership.quarterly",
      purchaseDate: now,
      expiresDate: now + 45 * 86_400_000,
      appAccountToken: token,
    });

    const first = await submitWithLookup(
      { transactionId: "route-cur53" },
      account.address,
      current,
      lookupFor(current, snapshotFor(current)),
    );
    expect(await first.json()).toMatchObject({
      active: true,
      tier: "annual",
      productId: "keel.membership.annual",
      until: current.expiresDate,
    });

    // 降级预交易尚未成为当前 active（snapshot.activeTransaction 仍是 annual）。
    const second = await submitWithLookup(
      { transactionId: "route-pre53" },
      account.address,
      pre,
      lookupFor(
        pre,
        snapshotFor(pre, {
          activeTransaction: current,
          latestTransaction: pre,
        }),
      ),
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      active: true,
      tier: "annual",
      productId: "keel.membership.annual",
      until: current.expiresDate,
    });
    const preRow = await env.DB.prepare(
      "SELECT effective FROM app_store_transactions WHERE transaction_id = 'route-pre53'",
    ).first<{ effective: number }>();
    expect(preRow?.effective).toBe(0);

    // 后续该交易成为 active 后再次提交，生效门禁放行并切换方案。
    const third = await submitWithLookup(
      { transactionId: "route-pre53" },
      account.address,
      pre,
      lookupFor(pre, snapshotFor(pre)),
    );
    expect(third.status).toBe(200);
    expect(await third.json()).toMatchObject({
      active: true,
      tier: "quarterly",
      productId: "keel.membership.quarterly",
      until: pre.expiresDate,
    });
  });

  it("returns 503 appstore_unavailable with Retry-After: 60 and writes nothing when ambiguous", async () => {
    const account = await login(0x54);
    const token = await ensureAppAccountToken(env, account.address);
    const transaction = tx({
      transactionId: "route-t54",
      originalTransactionId: "route-o54",
      appAccountToken: token,
    });
    const snapshot = snapshotFor(transaction, {
      activeTransaction: null,
      latestTransaction: null,
      ambiguous: true,
      renewal: null,
    });
    let response: Response | null = null;
    try {
      await submitWithLookup(
        { transactionId: "route-t54" },
        account.address,
        transaction,
        lookupFor(transaction, snapshot),
      );
    } catch (error) {
      response = errorResponse(error, "test-request-id");
    }
    expect(response).not.toBeNull();
    expect(response!.status).toBe(503);
    expect(response!.headers.get("retry-after")).toBe("60");
    const body = (await response!.json()) as { error: { code: string } };
    expect(body.error.code).toBe("appstore_unavailable");
    for (const table of [
      "app_store_transactions",
      "memberships",
      "app_store_renewal_state",
    ]) {
      const count = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ${table}`,
      ).first<{ n: number }>();
      expect(count?.n, table).toBe(0);
    }
  });

  it("maps subscription status lookup failures without writing", async () => {
    const account = await login(0x55);
    const token = await ensureAppAccountToken(env, account.address);
    const transaction = tx({
      transactionId: "route-t55",
      originalTransactionId: "route-o55",
      appAccountToken: token,
    });
    const failing = (error: Error): AppStoreLookup => ({
      fetchTransaction: async () => transaction,
      fetchSubscriptionStatus: async () => {
        throw error;
      },
    });
    await expect(
      submitWithLookup(
        { transactionId: "route-t55" },
        account.address,
        transaction,
        failing(new AppStoreUnavailableError()),
      ),
    ).rejects.toMatchObject({ code: "appstore_unavailable", status: 503 });
    await expect(
      submitWithLookup(
        { transactionId: "route-t55" },
        account.address,
        transaction,
        failing(new AppStoreInvalidTransactionError()),
      ),
    ).rejects.toMatchObject({ code: "invalid_transaction", status: 400 });
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_transactions",
    ).first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("returns 409 for originalTransactionId when no transaction belongs to the caller", async () => {
    const account = await login(0x56);
    const transaction = tx({
      transactionId: "route-t56",
      originalTransactionId: "route-o56",
    });
    const snapshot = snapshotFor(transaction, {
      activeTransaction: null,
      latestTransaction: null,
      renewal: null,
    });
    const lookup: AppStoreLookup = {
      fetchTransaction: () => {
        throw new Error("should not fetch single transaction");
      },
      fetchSubscriptionStatus: async () => snapshot,
    };
    await expect(
      submitWithLookup(
        { originalTransactionId: "route-o56" },
        account.address,
        transaction,
        lookup,
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
    for (const table of [
      "memberships",
      "app_store_transactions",
      "app_store_renewal_state",
    ]) {
      const count = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ${table}`,
      ).first<{ n: number }>();
      expect(count?.n, table).toBe(0);
    }
  });

  it("returns 409 for restore after account deletion and same-mnemonic recreation", async () => {
    const account = await login(0x6b);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const transaction = tx({
      transactionId: "route-del6b",
      originalTransactionId: "route-odel6b",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: token,
    });
    const purchased = await submitWithLookup(
      { transactionId: "route-del6b" },
      account.address,
      transaction,
      lookupFor(transaction),
    );
    expect(purchased.status).toBe(200);

    await env.DB.prepare(
      `INSERT INTO deletion_jobs
         (task_id, address, nonce, status, accepted_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), account.address, now, now, now)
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
        `SELECT COUNT(*) AS n FROM ${table} WHERE address = ?`,
      )
        .bind(account.address)
        .first<{ n: number }>();
      expect(row?.n, table).toBe(0);
    }

    // 同助记词重建：旧账本/token 已删，新签发 token 与旧交易不匹配。
    const again = await login(0x6b);
    expect(again.address).toBe(account.address);
    const newToken = await ensureAppAccountToken(env, again.address, now + 1);
    expect(newToken).not.toBe(token);

    // 恢复购买（originalTransactionId）：真实服务端查不到属于新 token 的交易 → 409。
    const emptySnapshot = snapshotFor(transaction, {
      activeTransaction: null,
      latestTransaction: null,
      renewal: null,
    });
    await expect(
      submitWithLookup(
        { originalTransactionId: "route-odel6b" },
        again.address,
        transaction,
        lookupFor(transaction, emptySnapshot),
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });

    // 恢复购买（transactionId）：旧交易的 appAccountToken 与新 token 不符 → 409。
    const viaTransactionLookup: AppStoreLookup = {
      fetchTransaction: async () => transaction,
      fetchSubscriptionStatus: async () => emptySnapshot,
    };
    await expect(
      submitWithLookup(
        { transactionId: "route-del6b" },
        again.address,
        transaction,
        viaTransactionLookup,
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });

    for (const table of [
      "memberships",
      "app_store_transactions",
      "app_store_renewal_state",
    ]) {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ${table} WHERE address = ?`,
      )
        .bind(account.address)
        .first<{ n: number }>();
      expect(row?.n, table).toBe(0);
    }
  });

  it("restores an active subscription via originalTransactionId with full state and is idempotent", async () => {
    const account = await login(0x61);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const transaction = tx({
      transactionId: "restore-t61",
      originalTransactionId: "restore-o61",
      productId: "keel.membership.annual",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: token,
    });
    const snapshot = snapshotFor(transaction, {
      renewal: renewalFor(transaction, {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        signedDate: now - 1_000,
      }),
    });
    const calls: LookupCalls = { fetchTransaction: [], fetchSubscriptionStatus: [] };
    const first = await submitWithLookup(
      { originalTransactionId: "restore-o61" },
      account.address,
      transaction,
      lookupFor(transaction, snapshot, calls),
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown>;
    expect(firstBody).toMatchObject({
      active: true,
      until: transaction.expiresDate,
      tier: "annual",
      source: "ios",
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
    expect(calls.fetchTransaction).toEqual([]);
    expect(calls.fetchSubscriptionStatus).toHaveLength(1);
    expect(calls.fetchSubscriptionStatus[0]).toMatchObject({
      originalTransactionId: "restore-o61",
      address: account.address,
    });

    const membership = await env.DB.prepare(
      `SELECT until, tier, source, product_id, subscription_original_id
         FROM memberships WHERE address = ?`,
    )
      .bind(account.address)
      .first<{
        until: number;
        tier: string;
        source: string;
        product_id: string | null;
        subscription_original_id: string | null;
      }>();
    expect(membership).toEqual({
      until: transaction.expiresDate,
      tier: "annual",
      source: "ios",
      product_id: "keel.membership.annual",
      subscription_original_id: "restore-o61",
    });
    const ledger = await env.DB.prepare(
      `SELECT transaction_id, address, product_id, effective, is_upgraded, revocation_date
         FROM app_store_transactions WHERE address = ?`,
    )
      .bind(account.address)
      .all<{
        transaction_id: string;
        address: string;
        product_id: string;
        effective: number;
        is_upgraded: number;
        revocation_date: number | null;
      }>();
    expect(ledger.results).toEqual([
      {
        transaction_id: "restore-t61",
        address: account.address,
        product_id: "keel.membership.annual",
        effective: 1,
        is_upgraded: 0,
        revocation_date: null,
      },
    ]);
    const renewal = await env.DB.prepare(
      `SELECT address, auto_renew, auto_renew_signed_date, auto_renew_product_id
         FROM app_store_renewal_state WHERE original_transaction_id = 'restore-o61'`,
    ).first<{
      address: string;
      auto_renew: number;
      auto_renew_signed_date: number;
      auto_renew_product_id: string;
    }>();
    expect(renewal).toEqual({
      address: account.address,
      auto_renew: 1,
      auto_renew_signed_date: now - 1_000,
      auto_renew_product_id: "keel.membership.quarterly",
    });

    const getResponse = await SELF.fetch(`${BASE}/v1/membership`, {
      headers: {
        authorization: `Bearer ${account.accessToken}`,
        "x-keel-platform": "ios",
      },
    });
    expect(getResponse.status).toBe(200);
    expect(await getResponse.json()).toEqual(firstBody);

    const second = await submitWithLookup(
      { originalTransactionId: "restore-o61" },
      account.address,
      transaction,
      lookupFor(transaction, snapshot),
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(firstBody);
    const ledgerCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_transactions WHERE address = ?",
    )
      .bind(account.address)
      .first<{ n: number }>();
    expect(ledgerCount?.n).toBe(1);
    const renewalCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_renewal_state WHERE address = ?",
    )
      .bind(account.address)
      .first<{ n: number }>();
    expect(renewalCount?.n).toBe(1);
    const membershipAgain = await env.DB.prepare(
      "SELECT until FROM memberships WHERE address = ?",
    )
      .bind(account.address)
      .first<{ until: number }>();
    expect(membershipAgain?.until).toBe(transaction.expiresDate);
  });

  it("restores an expired subscription via originalTransactionId using latest fallback without extending until", async () => {
    const account = await login(0x62);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const expiresDate = now - 60_000;
    const expired = tx({
      transactionId: "restore-t62",
      originalTransactionId: "restore-o62",
      productId: "keel.membership.quarterly",
      purchaseDate: now - 100 * 86_400_000,
      expiresDate,
      appAccountToken: token,
    });
    const snapshot = snapshotFor(expired, {
      activeTransaction: null,
      latestTransaction: expired,
      renewal: null,
    });
    const response = await submitWithLookup(
      { originalTransactionId: "restore-o62" },
      account.address,
      expired,
      lookupFor(expired, snapshot),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      active: false,
      until: expiresDate,
      tier: "quarterly",
      source: "ios",
    });
    expect(body).not.toHaveProperty("productId");
    expect(body).not.toHaveProperty("autoRenew");
    expect(body).not.toHaveProperty("pendingProductId");
    expect(expiresDate).toBeLessThan(now);

    const ledger = await env.DB.prepare(
      `SELECT effective, revocation_date, expires_date, product_id
         FROM app_store_transactions WHERE transaction_id = 'restore-t62'`,
    ).first<{
      effective: number;
      revocation_date: number | null;
      expires_date: number | null;
      product_id: string;
    }>();
    expect(ledger).toEqual({
      effective: 1,
      revocation_date: null,
      expires_date: expiresDate,
      product_id: "keel.membership.quarterly",
    });
    const membership = await env.DB.prepare(
      "SELECT until FROM memberships WHERE address = ?",
    )
      .bind(account.address)
      .first<{ until: number }>();
    expect(membership?.until).toBe(expiresDate);
  });

  it("restores a revoked subscription via originalTransactionId without leaving stale active until", async () => {
    const account = await login(0x63);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const active = tx({
      transactionId: "restore-t63",
      originalTransactionId: "restore-o63",
      productId: "keel.membership.annual",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: token,
    });
    const first = await submitWithLookup(
      { originalTransactionId: "restore-o63" },
      account.address,
      active,
      lookupFor(active, snapshotFor(active)),
    );
    expect(await first.json()).toMatchObject({
      active: true,
      until: active.expiresDate,
    });

    const revoked = tx({
      ...active,
      revocationDate: now - 100,
      revocationReason: 0,
    });
    const snapshot = snapshotFor(revoked, {
      activeTransaction: null,
      latestTransaction: revoked,
      renewal: null,
    });
    const second = await submitWithLookup(
      { originalTransactionId: "restore-o63" },
      account.address,
      revoked,
      lookupFor(revoked, snapshot),
    );
    expect(second.status).toBe(200);
    const body = (await second.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      active: false,
      until: 0,
      tier: "",
      source: "ios",
    });
    expect(body).not.toHaveProperty("productId");
    expect(body).not.toHaveProperty("autoRenew");
    expect(body).not.toHaveProperty("pendingProductId");
    const membership = await env.DB.prepare(
      "SELECT until FROM memberships WHERE address = ?",
    )
      .bind(account.address)
      .first<{ until: number }>();
    expect(membership?.until).toBe(0);
    const ledger = await env.DB.prepare(
      "SELECT revocation_date FROM app_store_transactions WHERE transaction_id = 'restore-t63'",
    ).first<{ revocation_date: number | null }>();
    expect(ledger?.revocation_date).toBe(now - 100);
  });

  it("returns 503 on ambiguous restore status without modifying existing state", async () => {
    const account = await login(0x64);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const transaction = tx({
      transactionId: "restore-t64",
      originalTransactionId: "restore-o64",
      productId: "keel.membership.annual",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: token,
    });
    const activeSnapshot = snapshotFor(transaction, {
      renewal: renewalFor(transaction, {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        signedDate: now - 1_000,
      }),
    });
    const first = await submitWithLookup(
      { originalTransactionId: "restore-o64" },
      account.address,
      transaction,
      lookupFor(transaction, activeSnapshot),
    );
    expect(first.status).toBe(200);

    const beforeMembership = await env.DB.prepare(
      "SELECT until, tier, source, product_id, subscription_original_id FROM memberships WHERE address = ?",
    )
      .bind(account.address)
      .first<Record<string, unknown>>();
    const beforeLedger = await env.DB.prepare(
      "SELECT transaction_id, effective, is_upgraded, revocation_date FROM app_store_transactions WHERE address = ? ORDER BY transaction_id",
    )
      .bind(account.address)
      .all<Record<string, unknown>>();
    const beforeRenewal = await env.DB.prepare(
      "SELECT address, auto_renew, auto_renew_product_id FROM app_store_renewal_state WHERE original_transaction_id = 'restore-o64'",
    ).first<Record<string, unknown>>();

    const ambiguousSnapshot = snapshotFor(transaction, {
      activeTransaction: null,
      latestTransaction: null,
      ambiguous: true,
      upgradedTransactionIds: [],
      renewal: null,
    });
    let response: Response | null = null;
    try {
      await submitWithLookup(
        { originalTransactionId: "restore-o64" },
        account.address,
        transaction,
        lookupFor(transaction, ambiguousSnapshot),
      );
    } catch (error) {
      response = errorResponse(error, "test-request-id");
    }
    expect(response).not.toBeNull();
    expect(response!.status).toBe(503);
    expect(response!.headers.get("retry-after")).toBe("60");
    const errorBody = (await response!.json()) as { error: { code: string } };
    expect(errorBody.error.code).toBe("appstore_unavailable");

    expect(
      await env.DB.prepare(
        "SELECT until, tier, source, product_id, subscription_original_id FROM memberships WHERE address = ?",
      )
        .bind(account.address)
        .first<Record<string, unknown>>(),
    ).toEqual(beforeMembership);
    expect(
      (
        await env.DB.prepare(
          "SELECT transaction_id, effective, is_upgraded, revocation_date FROM app_store_transactions WHERE address = ? ORDER BY transaction_id",
        )
          .bind(account.address)
          .all<Record<string, unknown>>()
      ).results,
    ).toEqual(beforeLedger.results);
    expect(
      await env.DB.prepare(
        "SELECT address, auto_renew, auto_renew_product_id FROM app_store_renewal_state WHERE original_transaction_id = 'restore-o64'",
      ).first<Record<string, unknown>>(),
    ).toEqual(beforeRenewal);
  });

  it("returns 503 on restore unavailable or missing Apple config without writing", async () => {
    const account = await login(0x65);
    const now = Date.now();
    const seededUntil = now + 86_400_000;
    await env.DB.prepare(
      "INSERT INTO memberships (address, until, tier, source, updated_at) VALUES (?, ?, 'annual', 'web', ?)",
    )
      .bind(account.address, seededUntil, now)
      .run();
    const transaction = tx({
      transactionId: "restore-t65",
      originalTransactionId: "restore-o65",
    });
    const unavailable: AppStoreLookup = {
      fetchTransaction: async () => {
        throw new Error("unexpected fetchTransaction path");
      },
      fetchSubscriptionStatus: async () => {
        throw new AppStoreUnavailableError();
      },
    };
    let response: Response | null = null;
    try {
      await submitWithLookup(
        { originalTransactionId: "restore-o65" },
        account.address,
        transaction,
        unavailable,
      );
    } catch (error) {
      response = errorResponse(error, "test-request-id");
    }
    expect(response).not.toBeNull();
    expect(response!.status).toBe(503);
    expect(response!.headers.get("retry-after")).toBe("60");
    expect(
      ((await response!.json()) as { error: { code: string } }).error.code,
    ).toBe("appstore_unavailable");

    const configMissing = await post(
      "/v1/membership/appstore",
      { originalTransactionId: "restore-o65b" },
      account.accessToken,
    );
    expect(configMissing.status).toBe(503);
    expect(configMissing.headers.get("retry-after")).toBe("60");
    expect(
      ((await configMissing.json()) as { error: { code: string } }).error.code,
    ).toBe("appstore_unavailable");

    expect(
      await env.DB.prepare(
        "SELECT until, tier, source FROM memberships WHERE address = ?",
      )
        .bind(account.address)
        .first<{ until: number; tier: string; source: string }>(),
    ).toEqual({ until: seededUntil, tier: "annual", source: "web" });
    for (const table of ["app_store_transactions", "app_store_renewal_state"]) {
      const count = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ${table}`,
      ).first<{ n: number }>();
      expect(count?.n, table).toBe(0);
    }
  });

  it("rejects originalTransactionId restore when the transaction belongs to another address", async () => {
    const account = await login(0x66);
    const other = await login(0x67);
    const token = await ensureAppAccountToken(env, account.address);
    const foreignToken = await ensureAppAccountToken(env, other.address);
    const now = Date.now();
    const foreign = tx({
      transactionId: "restore-t66",
      originalTransactionId: "restore-o66",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: foreignToken,
    });
    await expect(
      submitWithLookup(
        { originalTransactionId: "restore-o66" },
        account.address,
        foreign,
        lookupFor(foreign, snapshotFor(foreign)),
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
    const countsAfterForeign = await env.DB.batch([
      env.DB.prepare("SELECT COUNT(*) AS n FROM memberships"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM app_store_transactions"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM app_store_renewal_state"),
    ]);
    expect(countsAfterForeign.map((result) => (result.results[0] as { n: number }).n)).toEqual([
      0, 0, 0,
    ]);

    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, raw_sha256, updated_at)
       VALUES ('restore-t66b', 'restore-o66b', 'kl1other', 'keel.membership.annual',
               'Production', ?, ?, ?, ?)`,
    )
      .bind(now - 1_000, now + 86_400_000, "c".repeat(64), now)
      .run();
    const bound = tx({
      transactionId: "restore-t66b",
      originalTransactionId: "restore-o66b",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: token,
    });
    await expect(
      submitWithLookup(
        { originalTransactionId: "restore-o66b" },
        account.address,
        bound,
        lookupFor(bound, snapshotFor(bound)),
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
    const ledger = await env.DB.prepare(
      "SELECT transaction_id, address FROM app_store_transactions ORDER BY transaction_id",
    ).all<{ transaction_id: string; address: string }>();
    expect(ledger.results).toEqual([
      { transaction_id: "restore-t66b", address: "kl1other" },
    ]);
    const membershipCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM memberships",
    ).first<{ n: number }>();
    expect(membershipCount?.n).toBe(0);
    const renewalCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_renewal_state",
    ).first<{ n: number }>();
    expect(renewalCount?.n).toBe(0);
  });

  it("restores a current active subscription when an older transactionId is submitted", async () => {
    const account = await login(0x68);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const active = tx({
      transactionId: "restore-t68-a",
      originalTransactionId: "restore-o68",
      productId: "keel.membership.annual",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: token,
    });
    const old = tx({
      transactionId: "restore-t68-old",
      originalTransactionId: "restore-o68",
      productId: "keel.membership.quarterly",
      purchaseDate: now - 200 * 86_400_000,
      expiresDate: now - 100 * 86_400_000,
      appAccountToken: token,
    });
    const snapshot = snapshotFor(active, {
      activeTransaction: active,
      latestTransaction: active,
      upgradedTransactionIds: [],
    });
    const lookup: AppStoreLookup = {
      fetchTransaction: async () => old,
      fetchSubscriptionStatus: async () => snapshot,
    };
    const response = await submitWithLookup(
      { transactionId: old.transactionId },
      account.address,
      old,
      lookup,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      active: true,
      until: active.expiresDate,
      tier: "annual",
      source: "ios",
      productId: "keel.membership.annual",
    });
    const ledger = await env.DB.prepare(
      `SELECT transaction_id, effective, is_upgraded
         FROM app_store_transactions WHERE address = ? ORDER BY transaction_id`,
    )
      .bind(account.address)
      .all<{ transaction_id: string; effective: number; is_upgraded: number }>();
    expect(ledger.results).toEqual([
      { transaction_id: "restore-t68-a", effective: 1, is_upgraded: 0 },
      { transaction_id: "restore-t68-old", effective: 1, is_upgraded: 0 },
    ]);
  });

  it("submits a future downgrade pre-transaction while applying the snapshot active plan", async () => {
    const account = await login(0x6a);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const active = tx({
      transactionId: "pre-t70-a",
      originalTransactionId: "pre-o70",
      productId: "keel.membership.annual",
      purchaseDate: now - 1_000,
      expiresDate: now + 30 * 86_400_000,
      appAccountToken: token,
    });
    const pre = tx({
      transactionId: "pre-t70-pre",
      originalTransactionId: "pre-o70",
      productId: "keel.membership.quarterly",
      purchaseDate: now + 60_000,
      expiresDate: now + 120 * 86_400_000,
      appAccountToken: token,
    });
    const snapshot = snapshotFor(active, {
      activeTransaction: active,
      latestTransaction: active,
      upgradedTransactionIds: [],
      renewal: renewalFor(pre, {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        signedDate: now - 1_000,
      }),
    });
    const response = await submitWithLookup(
      { transactionId: pre.transactionId },
      account.address,
      pre,
      lookupFor(pre, snapshot),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      active: true,
      until: active.expiresDate,
      tier: "annual",
      source: "ios",
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
    const rows = await env.DB.prepare(
      `SELECT transaction_id, effective, is_upgraded
         FROM app_store_transactions WHERE address = ? ORDER BY transaction_id`,
    )
      .bind(account.address)
      .all<{
        transaction_id: string;
        effective: number;
        is_upgraded: number;
      }>();
    expect(rows.results).toEqual([
      { transaction_id: "pre-t70-a", effective: 1, is_upgraded: 0 },
      { transaction_id: "pre-t70-pre", effective: 0, is_upgraded: 0 },
    ]);
    const membership = await env.DB.prepare(
      "SELECT until, tier, product_id FROM memberships WHERE address = ?",
    )
      .bind(account.address)
      .first<{ until: number; tier: string; product_id: string | null }>();
    expect(membership).toEqual({
      until: active.expiresDate,
      tier: "annual",
      product_id: "keel.membership.annual",
    });
  });

  it("preserves renewal metadata on restore: autoRenew=false hides pendingProductId, re-enable shows it", async () => {
    const account = await login(0x69);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const transaction = tx({
      transactionId: "restore-t69",
      originalTransactionId: "restore-o69",
      productId: "keel.membership.annual",
      purchaseDate: now - 1_000,
      expiresDate: now + 86_400_000,
      appAccountToken: token,
    });
    const offSnapshot = snapshotFor(transaction, {
      renewal: renewalFor(transaction, {
        autoRenew: false,
        autoRenewProductId: "keel.membership.quarterly",
        signedDate: now - 2_000,
      }),
    });
    const first = await submitWithLookup(
      { originalTransactionId: "restore-o69" },
      account.address,
      transaction,
      lookupFor(transaction, offSnapshot),
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown>;
    expect(firstBody).toMatchObject({
      active: true,
      tier: "annual",
      productId: "keel.membership.annual",
      autoRenew: false,
    });
    expect(firstBody).not.toHaveProperty("pendingProductId");
    const offRow = await env.DB.prepare(
      `SELECT auto_renew, auto_renew_product_id
         FROM app_store_renewal_state WHERE original_transaction_id = 'restore-o69'`,
    ).first<{ auto_renew: number; auto_renew_product_id: string }>();
    expect(offRow).toEqual({
      auto_renew: 0,
      auto_renew_product_id: "keel.membership.quarterly",
    });

    const onSnapshot = snapshotFor(transaction, {
      renewal: renewalFor(transaction, {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        signedDate: now - 1_000,
      }),
    });
    const second = await submitWithLookup(
      { originalTransactionId: "restore-o69" },
      account.address,
      transaction,
      lookupFor(transaction, onSnapshot),
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as Record<string, unknown>;
    expect(secondBody).toMatchObject({
      active: true,
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
    const onRow = await env.DB.prepare(
      `SELECT auto_renew, auto_renew_product_id
         FROM app_store_renewal_state WHERE original_transaction_id = 'restore-o69'`,
    ).first<{ auto_renew: number; auto_renew_product_id: string }>();
    expect(onRow).toEqual({
      auto_renew: 1,
      auto_renew_product_id: "keel.membership.quarterly",
    });
  });

  it("returns active:false after a revoked future-expiry transaction is submitted", async () => {
    const account = await login(0x57);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const active = tx({
      transactionId: "route-t57",
      originalTransactionId: "route-o57",
      purchaseDate: now - 1_000,
      expiresDate: now + 30 * 86_400_000,
      appAccountToken: token,
    });
    const first = await submitWithLookup(
      { transactionId: "route-t57" },
      account.address,
      active,
      lookupFor(active, snapshotFor(active)),
    );
    expect(await first.json()).toMatchObject({
      active: true,
      until: active.expiresDate,
    });

    const revoked = tx({
      ...active,
      revocationDate: now - 100,
      revocationReason: 0,
    });
    const second = await submitWithLookup(
      { transactionId: "route-t57" },
      account.address,
      revoked,
      lookupFor(
        revoked,
        snapshotFor(revoked, {
          activeTransaction: null,
          latestTransaction: revoked,
          renewal: null,
        }),
      ),
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      active: false,
      until: 0,
    });
    const membership = await env.DB.prepare(
      "SELECT until FROM memberships WHERE address = ?",
    )
      .bind(account.address)
      .first<{ until: number }>();
    expect(membership?.until).toBe(0);
  });

  it("marks same-chain upgraded rows and never revives the old plan after revocation", async () => {
    const account = await login(0x58);
    const token = await ensureAppAccountToken(env, account.address);
    const now = Date.now();
    const oldQuarterly = tx({
      transactionId: "route-old58",
      originalTransactionId: "route-o58",
      productId: "keel.membership.quarterly",
      purchaseDate: now - 2 * 86_400_000,
      // 旧方案到期更晚，若不标记 is_upgraded 会在新方案撤销后重新成为 active。
      expiresDate: now + 200 * 86_400_000,
      appAccountToken: token,
    });
    const first = await submitWithLookup(
      { transactionId: "route-old58" },
      account.address,
      oldQuarterly,
      lookupFor(oldQuarterly, snapshotFor(oldQuarterly)),
    );
    expect(await first.json()).toMatchObject({
      active: true,
      tier: "quarterly",
      until: oldQuarterly.expiresDate,
    });

    const newAnnual = tx({
      transactionId: "route-new58",
      originalTransactionId: "route-o58",
      productId: "keel.membership.annual",
      purchaseDate: now - 86_400_000,
      expiresDate: now + 100 * 86_400_000,
      appAccountToken: token,
    });
    const second = await submitWithLookup(
      { transactionId: "route-new58" },
      account.address,
      newAnnual,
      lookupFor(
        newAnnual,
        // 覆盖 snapshot 未返回旧交易（upgradedTransactionIds 为空）的情况：
        // applyAppStoreTransaction 统一规则仍需标记同链旧有效行。
        snapshotFor(newAnnual, { upgradedTransactionIds: [] }),
      ),
    );
    expect(await second.json()).toMatchObject({
      active: true,
      tier: "annual",
      productId: "keel.membership.annual",
      until: newAnnual.expiresDate,
    });
    const oldRow = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 'route-old58'",
    ).first<{ is_upgraded: number }>();
    expect(oldRow?.is_upgraded).toBe(1);

    const revokedAnnual = tx({
      ...newAnnual,
      revocationDate: now - 100,
      revocationReason: 0,
    });
    const third = await submitWithLookup(
      { transactionId: "route-new58" },
      account.address,
      revokedAnnual,
      lookupFor(
        revokedAnnual,
        snapshotFor(revokedAnnual, {
          activeTransaction: null,
          latestTransaction: revokedAnnual,
          upgradedTransactionIds: [],
          renewal: null,
        }),
      ),
    );
    expect(third.status).toBe(200);
    expect(await third.json()).toMatchObject({
      active: false,
      until: 0,
    });
    const oldRowAfter = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 'route-old58'",
    ).first<{ is_upgraded: number }>();
    expect(oldRowAfter?.is_upgraded).toBe(1);
  });
});
