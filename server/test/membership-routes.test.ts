/**
 * 会员路由（P2）：GET /v1/membership、POST /v1/membership/appstore、
 * POST /v1/membership/app-account-token。Apple 侧用注入的 lookup，不联网。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppStoreTransaction } from "../src/appstore-api";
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
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM challenges"),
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

function lookupFor(transaction: AppStoreTransaction): AppStoreLookup {
  const fail = (): Promise<AppStoreTransaction> => {
    throw new Error("unexpected lookup path");
  };
  return {
    fetchTransaction: async () => transaction,
    fetchLatestSubscriptionTransaction: fail,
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
      fetchLatestSubscriptionTransaction: async () => transaction,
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
    const response = await submitWithLookup(
      { transactionId: "route-t47" },
      account.address,
      tx({ transactionId: "route-t47", expiresDate, appAccountToken: token }),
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
        expect(
          ((await last.json()) as { error: { code: string } }).error.code,
        ).toBe("appstore_unavailable");
      }
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get("retry-after")).not.toBeNull();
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
});
