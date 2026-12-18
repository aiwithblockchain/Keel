/**
 * 会员域（P2）：读取、token 幂等、交易落库与 until 重算、绑定冲突、退款、来源合并。
 * 只测领域函数，不走 HTTP；Apple 侧由 appstore-api.test.ts 覆盖。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppStoreTransaction } from "../src/appstore-api";
import type { Env } from "../src/config";
import {
  applyAppStoreTransaction,
  ensureAppAccountToken,
  readMembership,
} from "../src/membership";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM app_store_transactions"),
    env.DB.prepare("DELETE FROM app_account_tokens"),
  ]);
});

const ADDRESS_A = "kl1addressa";
const ADDRESS_B = "kl1addressb";

function tx(overrides: Partial<AppStoreTransaction> = {}): AppStoreTransaction {
  return {
    transactionId: "t1",
    originalTransactionId: "o1",
    productId: "keel.membership.annual",
    environment: "Production",
    purchaseDate: 1_000,
    expiresDate: 2_000,
    revocationDate: null,
    revocationReason: null,
    appAccountToken: null,
    rawSha256: "a".repeat(64),
    ...overrides,
  };
}

async function insertMembership(
  address: string,
  until: number,
  source: string | null,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO memberships (address, until, tier, source, updated_at)
     VALUES (?, ?, 'annual', ?, ?)`,
  )
    .bind(address, until, source, Date.now())
    .run();
}

describe("readMembership", () => {
  it("returns the empty shape when no row exists", async () => {
    expect(await readMembership(env, ADDRESS_A)).toEqual({
      active: false,
      until: 0,
      tier: "",
      source: "",
    });
  });

  it("derives active from until only and renders NULL source as empty", async () => {
    const now = 5_000;
    await insertMembership(ADDRESS_A, 10_000, null);
    expect(await readMembership(env, ADDRESS_A, now)).toEqual({
      active: true,
      until: 10_000,
      tier: "annual",
      source: "",
    });

    await env.DB.prepare("UPDATE memberships SET until = ? WHERE address = ?")
      .bind(1_000, ADDRESS_A)
      .run();
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: false,
      until: 1_000,
    });
  });
});

describe("readMembership enforcement", () => {
  it("reports enforcement per platform when the kill switch is on", async () => {
    expect((await readMembership(env, ADDRESS_A, 1_000, "ios")).enforced).toBe(true);
    expect(
      (await readMembership(env, ADDRESS_A, 1_000, "android")).enforced,
    ).toBe(false);
    expect(
      (await readMembership(env, ADDRESS_A, 1_000, "unknown")).enforced,
    ).toBe(false);
  });

  it("reports false when the kill switch is off", async () => {
    const off = {
      ...env,
      MEDIA_MEMBERSHIP_ENFORCED: "false",
    } as unknown as Env;
    expect((await readMembership(off, ADDRESS_A, 1_000, "ios")).enforced).toBe(
      false,
    );
  });

  it("omits enforced when no platform is supplied", async () => {
    expect(await readMembership(env, ADDRESS_A)).not.toHaveProperty("enforced");
  });
});

describe("ensureAppAccountToken", () => {
  it("issues one token per address and is idempotent", async () => {
    const first = await ensureAppAccountToken(env, ADDRESS_A);
    const second = await ensureAppAccountToken(env, ADDRESS_A);
    expect(first).toBe(second);
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const other = await ensureAppAccountToken(env, ADDRESS_B);
    expect(other).not.toBe(first);
  });
});

describe("applyAppStoreTransaction", () => {
  it("writes the ledger and activates membership (token ownership)", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({ appAccountToken: token }),
      now,
    );

    const row = await env.DB.prepare(
      "SELECT transaction_id, address, expires_date, environment FROM app_store_transactions",
    ).first<{
      transaction_id: string;
      address: string;
      expires_date: number;
      environment: string;
    }>();
    expect(row).toEqual({
      transaction_id: "t1",
      address: ADDRESS_A,
      expires_date: 2_000,
      environment: "Production",
    });

    expect(await readMembership(env, ADDRESS_A, now)).toEqual({
      active: true,
      until: 2_000,
      tier: "annual",
      source: "ios",
    });
  });

  it("accepts sandbox transactions and records the environment", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({ environment: "Sandbox", appAccountToken: token }),
      now,
    );

    const row = await env.DB.prepare(
      "SELECT environment FROM app_store_transactions WHERE transaction_id = 't1'",
    ).first<{ environment: string }>();
    expect(row?.environment).toBe("Sandbox");
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_000,
      source: "ios",
    });
  });

  it("uses the max expiry across non-revoked transactions", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "t2",
        purchaseDate: 2_000,
        expiresDate: 3_000,
        appAccountToken: token,
      }),
      now,
    );
    expect((await readMembership(env, ADDRESS_A, now)).until).toBe(3_000);
  });

  it("moves until into the past when the only transaction is refunded", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        revocationDate: 1_400,
        revocationReason: 0,
        appAccountToken: token,
      }),
      now,
    );
    const state = await readMembership(env, ADDRESS_A, now);
    expect(state.active).toBe(false);
    expect(state.until).toBe(0);
  });

  it("keeps a later web-sourced entitlement in place", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await insertMembership(ADDRESS_A, 9_000, "web");
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      until: 9_000,
      source: "web",
    });

    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "t3",
        expiresDate: 20_000,
        appAccountToken: token,
      }),
      now,
    );
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      until: 20_000,
      source: "ios",
    });
  });

  it("keeps a higher NULL-sourced entitlement (protected source)", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await insertMembership(ADDRESS_A, 9_000, null);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      until: 9_000,
      source: "",
    });
  });

  it("rejects a transaction without appAccountToken", async () => {
    const now = 1_500;
    await ensureAppAccountToken(env, ADDRESS_A);
    await expect(
      applyAppStoreTransaction(env, ADDRESS_A, tx(), now),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
  });

  it("rejects a token that is not the address's issued token", async () => {
    const now = 1_500;
    const tokenA = await ensureAppAccountToken(env, ADDRESS_A);
    await ensureAppAccountToken(env, ADDRESS_B);
    await expect(
      applyAppStoreTransaction(
        env,
        ADDRESS_B,
        tx({ appAccountToken: tokenA }),
        now,
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
  });

  it("rejects an original transaction bound to another address", async () => {
    const now = 1_500;
    const tokenA = await ensureAppAccountToken(env, ADDRESS_A);
    const tokenB = await ensureAppAccountToken(env, ADDRESS_B);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({ appAccountToken: tokenA }),
      now,
    );
    await expect(
      applyAppStoreTransaction(
        env,
        ADDRESS_B,
        tx({ transactionId: "t4", appAccountToken: tokenB }),
        now,
      ),
    ).rejects.toMatchObject({ code: "membership_conflict", status: 409 });
  });

  it("maps quarterly and annual product ids to membership tiers", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "q1",
        originalTransactionId: "oq1",
        productId: "keel.membership.quarterly",
        appAccountToken: token,
      }),
      now,
    );
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_000,
      tier: "quarterly",
    });

    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "a1",
        originalTransactionId: "oa1",
        productId: "keel.membership.annual",
        purchaseDate: 2_000,
        expiresDate: 3_000,
        appAccountToken: token,
      }),
      now,
    );
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 3_000,
      tier: "annual",
    });
  });

  it("rejects unknown product ids as invalid_transaction without writing", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await expect(
      applyAppStoreTransaction(
        env,
        ADDRESS_A,
        tx({ productId: "keel.membership.unknown", appAccountToken: token }),
        now,
      ),
    ).rejects.toMatchObject({ code: "invalid_transaction", status: 400 });
    const ledger = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_transactions",
    ).first<{ n: number }>();
    expect(ledger?.n).toBe(0);
    const membership = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM memberships",
    ).first<{ n: number }>();
    expect(membership?.n).toBe(0);
  });

  it("preserves the tier of a higher protected-source entitlement", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await env.DB.prepare(
      `INSERT INTO memberships (address, until, tier, source, updated_at)
       VALUES (?, ?, 'legacy', ?, ?)`,
    )
      .bind(ADDRESS_A, 9_000, "web", Date.now())
      .run();
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({ productId: "keel.membership.quarterly", appAccountToken: token }),
      now,
    );
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      until: 9_000,
      tier: "legacy",
      source: "web",
    });
  });
});
