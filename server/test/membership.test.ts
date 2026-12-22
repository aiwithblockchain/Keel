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
  markUpgradedTransactions,
  readMembership,
  updateRenewalState,
} from "../src/membership";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM app_store_transactions"),
    env.DB.prepare("DELETE FROM app_store_renewal_state"),
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM accounts"),
    env.DB.prepare(
      "INSERT INTO accounts (address, updated_at) VALUES ('kl1addressa', 0)",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (address, updated_at) VALUES ('kl1addressb', 0)",
    ),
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
      productId: "keel.membership.annual",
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

  it("preserves protected product_id and chain on a higher web entitlement", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await env.DB.prepare(
      `INSERT INTO memberships
         (address, until, tier, source, updated_at, product_id, subscription_original_id)
       VALUES (?, ?, 'legacy', 'web', ?, 'manual-product', 'web-chain')`,
    )
      .bind(ADDRESS_A, 9_000, now)
      .run();
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    const row = await env.DB.prepare(
      "SELECT until, tier, source, product_id, subscription_original_id FROM memberships WHERE address = ?",
    )
      .bind(ADDRESS_A)
      .first<{
        until: number;
        tier: string;
        source: string;
        product_id: string | null;
        subscription_original_id: string | null;
      }>();
    expect(row).toEqual({
      until: 9_000,
      tier: "legacy",
      source: "web",
      product_id: "manual-product",
      subscription_original_id: "web-chain",
    });
    expect(await readMembership(env, ADDRESS_A, now)).not.toHaveProperty("productId");
  });

  it("stores an ineffective downgrade pre-transaction without changing current plan", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);

    const pre = tx({
      transactionId: "pre-1",
      originalTransactionId: "o1",
      productId: "keel.membership.quarterly",
      purchaseDate: 1_200,
      expiresDate: 2_800,
      appAccountToken: token,
    });
    await applyAppStoreTransaction(env, ADDRESS_A, pre, now, { effective: false });
    expect(await readMembership(env, ADDRESS_A, now)).toEqual({
      active: true,
      until: 2_000,
      tier: "annual",
      source: "ios",
      productId: "keel.membership.annual",
    });
    const stored = await env.DB.prepare(
      "SELECT effective FROM app_store_transactions WHERE transaction_id = 'pre-1'",
    ).first<{ effective: number }>();
    expect(stored?.effective).toBe(0);
    const current = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 't1'",
    ).first<{ is_upgraded: number }>();
    expect(current?.is_upgraded).toBe(0);

    // 生效门禁放行后，预交易成为当前有效交易并切换方案。
    await applyAppStoreTransaction(env, ADDRESS_A, pre, now, { effective: true });
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      until: 2_800,
      tier: "quarterly",
      productId: "keel.membership.quarterly",
    });
  });

  it("marks older same-chain effective rows upgraded when a current replacement lands", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    const oldQuarterly = tx({
      transactionId: "old-q",
      originalTransactionId: "o1",
      productId: "keel.membership.quarterly",
      purchaseDate: 1_000,
      expiresDate: 3_000,
      appAccountToken: token,
    });
    await applyAppStoreTransaction(env, ADDRESS_A, oldQuarterly, now);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "new-a",
        originalTransactionId: "o1",
        productId: "keel.membership.annual",
        purchaseDate: 1_200,
        expiresDate: 2_500,
        appAccountToken: token,
      }),
      now,
    );
    const rows = await env.DB.prepare(
      "SELECT transaction_id, is_upgraded FROM app_store_transactions ORDER BY transaction_id",
    ).all<{ transaction_id: string; is_upgraded: number }>();
    expect(rows.results).toEqual([
      { transaction_id: "new-a", is_upgraded: 0 },
      { transaction_id: "old-q", is_upgraded: 1 },
    ]);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_500,
      tier: "annual",
      productId: "keel.membership.annual",
    });
  });

  it("does not mark the newer current row when an isUpgraded old transaction is applied", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    const current = tx({
      transactionId: "current-a",
      originalTransactionId: "o1",
      productId: "keel.membership.annual",
      purchaseDate: 1_200,
      expiresDate: 2_500,
      appAccountToken: token,
    });
    await applyAppStoreTransaction(env, ADDRESS_A, current, now);

    const oldQuarterly = tx({
      transactionId: "old-q",
      originalTransactionId: "o1",
      productId: "keel.membership.quarterly",
      purchaseDate: 1_000,
      expiresDate: 3_000,
      appAccountToken: token,
      isUpgraded: true,
    });
    await applyAppStoreTransaction(env, ADDRESS_A, oldQuarterly, now);

    const rows = await env.DB.prepare(
      "SELECT transaction_id, is_upgraded FROM app_store_transactions ORDER BY transaction_id",
    ).all<{ transaction_id: string; is_upgraded: number }>();
    expect(rows.results).toEqual([
      { transaction_id: "current-a", is_upgraded: 0 },
      { transaction_id: "old-q", is_upgraded: 1 },
    ]);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_500,
      tier: "annual",
      productId: "keel.membership.annual",
    });
  });

  it("does not mark the current row when a stored-revoked old transaction is replayed", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "current-a",
        originalTransactionId: "o1",
        productId: "keel.membership.annual",
        purchaseDate: 1_200,
        expiresDate: 2_500,
        appAccountToken: token,
      }),
      now,
    );
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "old-q",
        originalTransactionId: "o1",
        productId: "keel.membership.quarterly",
        purchaseDate: 1_000,
        expiresDate: 3_000,
        revocationDate: 1_400,
        revocationReason: 0,
        appAccountToken: token,
      }),
      now,
    );
    // 迟到回放入参 revocationDate:null；DB 撤销位由 COALESCE 保留。
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "old-q",
        originalTransactionId: "o1",
        productId: "keel.membership.quarterly",
        purchaseDate: 1_000,
        expiresDate: 3_000,
        revocationDate: null,
        appAccountToken: token,
      }),
      now,
    );

    const current = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 'current-a'",
    ).first<{ is_upgraded: number }>();
    expect(current?.is_upgraded).toBe(0);
    const oldRow = await env.DB.prepare(
      "SELECT revocation_date FROM app_store_transactions WHERE transaction_id = 'old-q'",
    ).first<{ revocation_date: number | null }>();
    expect(oldRow?.revocation_date).toBe(1_400);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_500,
      tier: "annual",
      productId: "keel.membership.annual",
    });
  });

  it("does not mark a later-purchased current row when an older effective transaction is applied", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "current-a",
        originalTransactionId: "o1",
        productId: "keel.membership.annual",
        purchaseDate: 1_200,
        expiresDate: 2_500,
        appAccountToken: token,
      }),
      now,
    );
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "older-q",
        originalTransactionId: "o1",
        productId: "keel.membership.quarterly",
        purchaseDate: 1_000,
        expiresDate: 2_400,
        appAccountToken: token,
      }),
      now,
    );
    const current = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 'current-a'",
    ).first<{ is_upgraded: number }>();
    expect(current?.is_upgraded).toBe(0);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_500,
      tier: "annual",
      productId: "keel.membership.annual",
    });
  });

  it("does not mark the current row when a historical or revoked transaction is applied", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "current",
        originalTransactionId: "o1",
        purchaseDate: 1_000,
        expiresDate: 2_000,
        appAccountToken: token,
      }),
      now,
    );
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "old-expired",
        originalTransactionId: "o1",
        productId: "keel.membership.quarterly",
        purchaseDate: 500,
        expiresDate: 1_200,
        appAccountToken: token,
      }),
      now,
    );
    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "revoked-future",
        originalTransactionId: "o1",
        productId: "keel.membership.quarterly",
        purchaseDate: 1_100,
        expiresDate: 2_600,
        revocationDate: 1_400,
        revocationReason: 0,
        appAccountToken: token,
      }),
      now,
    );
    const current = await env.DB.prepare(
      "SELECT is_upgraded FROM app_store_transactions WHERE transaction_id = 'current'",
    ).first<{ is_upgraded: number }>();
    expect(current?.is_upgraded).toBe(0);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_000,
      tier: "annual",
      productId: "keel.membership.annual",
    });
  });

  it("keeps effective sticky once set and ignores a later effective=false replay", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    const transaction = tx({ appAccountToken: token });
    await applyAppStoreTransaction(env, ADDRESS_A, transaction, now);
    await applyAppStoreTransaction(env, ADDRESS_A, transaction, now, {
      effective: false,
    });
    const stored = await env.DB.prepare(
      "SELECT effective FROM app_store_transactions WHERE transaction_id = 't1'",
    ).first<{ effective: number }>();
    expect(stored?.effective).toBe(1);
    expect((await readMembership(env, ADDRESS_A, now)).active).toBe(true);
  });

  it("excludes is_upgraded transactions from the active ledger view (sticky)", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    const oldAnnual = tx({
      transactionId: "old-annual",
      originalTransactionId: "o1",
      purchaseDate: 1_000,
      expiresDate: 20_000,
      appAccountToken: token,
    });
    await applyAppStoreTransaction(env, ADDRESS_A, oldAnnual, now);
    await applyAppStoreTransaction(env, ADDRESS_A, oldAnnual, now, {
      isUpgraded: true,
    });
    // 旧快照不带 isUpgraded 也不能把粘性标记降回 0。
    await applyAppStoreTransaction(env, ADDRESS_A, oldAnnual, now);

    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        transactionId: "new-quarterly",
        originalTransactionId: "o1",
        productId: "keel.membership.quarterly",
        purchaseDate: 1_400,
        expiresDate: 3_000,
        appAccountToken: token,
      }),
      now,
    );
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 3_000,
      tier: "quarterly",
      productId: "keel.membership.quarterly",
    });
  });

  it("only clears revocation when clearRevocation is explicitly requested", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    const refunded = tx({
      revocationDate: 1_400,
      revocationReason: 0,
      appAccountToken: token,
    });
    await applyAppStoreTransaction(env, ADDRESS_A, refunded, now);
    expect((await readMembership(env, ADDRESS_A, now)).active).toBe(false);

    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({ appAccountToken: token }),
      now,
    );
    const stillRevoked = await env.DB.prepare(
      "SELECT revocation_date FROM app_store_transactions WHERE transaction_id = 't1'",
    ).first<{ revocation_date: number | null }>();
    expect(stillRevoked?.revocation_date).toBe(1_400);
    expect((await readMembership(env, ADDRESS_A, now)).active).toBe(false);

    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({ appAccountToken: token }),
      now,
      { clearRevocation: true },
    );
    const cleared = await env.DB.prepare(
      "SELECT revocation_date FROM app_store_transactions WHERE transaction_id = 't1'",
    ).first<{ revocation_date: number | null }>();
    expect(cleared?.revocation_date).toBeNull();
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: true,
      until: 2_000,
    });
  });
});

describe("updateRenewalState", () => {
  it("writes renewal metadata and exposes autoRenew/pendingProductId on active iOS membership", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);

    const wrote = await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        renewalSignedDate: 100,
      },
      now,
    );
    expect(wrote).toBe(true);
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      productId: "keel.membership.annual",
      autoRenew: true,
      pendingProductId: "keel.membership.quarterly",
    });
  });

  it("is field-level monotonic and lets autoRenew=false keep the pending target", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        renewalSignedDate: 200,
      },
      now,
    );

    // 更旧事件：两字段都不写。
    await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      {
        autoRenew: false,
        autoRenewProductId: "keel.membership.annual",
        renewalSignedDate: 150,
      },
      now,
    );
    let row = await env.DB.prepare(
      `SELECT auto_renew, auto_renew_signed_date, auto_renew_product_id,
              auto_renew_product_signed_date
         FROM app_store_renewal_state WHERE original_transaction_id = 'o1'`,
    ).first<{
      auto_renew: number;
      auto_renew_signed_date: number;
      auto_renew_product_id: string;
      auto_renew_product_signed_date: number;
    }>();
    expect(row).toEqual({
      auto_renew: 1,
      auto_renew_signed_date: 200,
      auto_renew_product_id: "keel.membership.quarterly",
      auto_renew_product_signed_date: 200,
    });

    // auto_renew 关：写入 auto_renew=0，但 read 隐藏 pendingProductId，目标商品仍保留。
    await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      { autoRenew: false, renewalSignedDate: 300 },
      now,
    );
    const off = await readMembership(env, ADDRESS_A, now);
    expect(off.autoRenew).toBe(false);
    expect(off).not.toHaveProperty("pendingProductId");
    row = await env.DB.prepare(
      `SELECT auto_renew, auto_renew_signed_date, auto_renew_product_id,
              auto_renew_product_signed_date
         FROM app_store_renewal_state WHERE original_transaction_id = 'o1'`,
    ).first<{
      auto_renew: number;
      auto_renew_signed_date: number;
      auto_renew_product_id: string;
      auto_renew_product_signed_date: number;
    }>();
    expect(row).toEqual({
      auto_renew: 0,
      auto_renew_signed_date: 300,
      auto_renew_product_id: "keel.membership.quarterly",
      auto_renew_product_signed_date: 200,
    });

    // 字段级：auto_renew 用更旧的 signedDate 被跳过，目标商品用同一事件更新。
    await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      {
        autoRenew: true,
        autoRenewProductId: "keel.membership.annual",
        renewalSignedDate: 250,
      },
      now,
    );
    row = await env.DB.prepare(
      `SELECT auto_renew, auto_renew_signed_date, auto_renew_product_id,
              auto_renew_product_signed_date
         FROM app_store_renewal_state WHERE original_transaction_id = 'o1'`,
    ).first<{
      auto_renew: number;
      auto_renew_signed_date: number;
      auto_renew_product_id: string;
      auto_renew_product_signed_date: number;
    }>();
    expect(row).toEqual({
      auto_renew: 0,
      auto_renew_signed_date: 300,
      auto_renew_product_id: "keel.membership.annual",
      auto_renew_product_signed_date: 250,
    });
  });

  it("ignores invalid product ids and missing signedDate", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);

    expect(
      await updateRenewalState(
        env,
        ADDRESS_A,
        "o1",
        { autoRenewProductId: "keel.membership.unknown", renewalSignedDate: 100 },
        now,
      ),
    ).toBe(false);
    expect(
      await updateRenewalState(
        env,
        ADDRESS_A,
        "o1",
        { autoRenew: true, renewalSignedDate: null },
        now,
      ),
    ).toBe(false);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM app_store_renewal_state",
    ).first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("allows metadata to arrive before any membership; pending target hides when equal to current", async () => {
    const now = 1_500;
    // 元数据先到（账本/会员行尚未写入）也可落库。
    expect(
      await updateRenewalState(
        env,
        ADDRESS_A,
        "o1",
        {
          autoRenew: true,
          autoRenewProductId: "keel.membership.annual",
          renewalSignedDate: 100,
        },
        now,
      ),
    ).toBe(true);
    expect(await readMembership(env, ADDRESS_A, now)).toEqual({
      active: false,
      until: 0,
      tier: "",
      source: "",
    });

    // 后续交易落账后，目标商品与当前方案一致时不返回 pendingProductId。
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    const state = await readMembership(env, ADDRESS_A, now);
    expect(state).toEqual({
      active: true,
      until: 2_000,
      tier: "annual",
      source: "ios",
      productId: "keel.membership.annual",
      autoRenew: true,
    });
  });

  it("refuses to bind renewal metadata to a chain owned by another address", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);

    expect(
      await updateRenewalState(
        env,
        ADDRESS_B,
        "o1",
        { autoRenew: false, renewalSignedDate: 999 },
        now,
      ),
    ).toBe(false);
    const row = await env.DB.prepare(
      "SELECT address, auto_renew FROM app_store_renewal_state WHERE original_transaction_id = 'o1'",
    ).first<{ address: string; auto_renew: number }>();
    expect(row).toBeNull();

    // 先由 A 写入后，B 也不能覆盖。
    await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      { autoRenew: true, renewalSignedDate: 100 },
      now,
    );
    expect(
      await updateRenewalState(
        env,
        ADDRESS_B,
        "o1",
        { autoRenew: false, renewalSignedDate: 500 },
        now,
      ),
    ).toBe(false);
    const kept = await env.DB.prepare(
      "SELECT address, auto_renew FROM app_store_renewal_state WHERE original_transaction_id = 'o1'",
    ).first<{ address: string; auto_renew: number }>();
    expect(kept).toEqual({ address: ADDRESS_A, auto_renew: 1 });
  });

  it("recomputes membership when an existing active row is revoked with effective=false", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    expect((await readMembership(env, ADDRESS_A, now)).active).toBe(true);

    await applyAppStoreTransaction(
      env,
      ADDRESS_A,
      tx({
        revocationDate: 1_400,
        revocationReason: 0,
        appAccountToken: token,
      }),
      now,
      { effective: false },
    );
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: false,
      until: 0,
    });
  });

  it("recomputes membership when an existing active row is marked upgraded with effective=false", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    const transaction = tx({ appAccountToken: token });
    await applyAppStoreTransaction(env, ADDRESS_A, transaction, now);
    expect((await readMembership(env, ADDRESS_A, now)).active).toBe(true);

    await applyAppStoreTransaction(env, ADDRESS_A, transaction, now, {
      effective: false,
      isUpgraded: true,
    });
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: false,
      until: 0,
    });
  });

  it("markUpgradedTransactions marks only same-chain rows for the address and recomputes", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    // 同地址另一条链的已过期历史行：不得被本次标记命中。
    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, raw_sha256, updated_at)
       VALUES ('t-other', 'o-other', ?, 'keel.membership.annual', 'Production',
               800, 900, ?, ?)`,
    )
      .bind(ADDRESS_A, "b".repeat(64), now)
      .run();

    await markUpgradedTransactions(
      env,
      ADDRESS_A,
      "o1",
      ["t1", "t-other", "t1"],
      now,
    );
    const marked = await env.DB.prepare(
      "SELECT transaction_id, is_upgraded FROM app_store_transactions ORDER BY transaction_id",
    ).all<{ transaction_id: string; is_upgraded: number }>();
    expect(marked.results).toEqual([
      { transaction_id: "t-other", is_upgraded: 0 },
      { transaction_id: "t1", is_upgraded: 1 },
    ]);
    // 旧升级行被剔除出 active 视图，memberships 重算到另一链历史行（已过期）。
    expect(await readMembership(env, ADDRESS_A, now)).toMatchObject({
      active: false,
      until: 900,
    });
  });

  it("omits pendingProductId when the current productId is unknown", async () => {
    const now = 1_500;
    await env.DB.prepare(
      `INSERT INTO memberships
         (address, until, tier, source, updated_at, product_id, subscription_original_id)
       VALUES (?, 9_000, 'annual', 'ios', ?, 'legacy-unknown', 'o1')`,
    )
      .bind(ADDRESS_A, now)
      .run();
    await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      {
        autoRenew: true,
        autoRenewProductId: "keel.membership.quarterly",
        renewalSignedDate: 100,
      },
      now,
    );
    const state = await readMembership(env, ADDRESS_A, now);
    expect(state).toMatchObject({
      active: true,
      until: 9_000,
      tier: "annual",
      autoRenew: true,
    });
    expect(state).not.toHaveProperty("productId");
    expect(state).not.toHaveProperty("pendingProductId");
  });

  it("only exposes renewal metadata for the active ios chain", async () => {
    const now = 1_500;
    const token = await ensureAppAccountToken(env, ADDRESS_A);
    await applyAppStoreTransaction(env, ADDRESS_A, tx({ appAccountToken: token }), now);
    await updateRenewalState(
      env,
      ADDRESS_A,
      "other-chain",
      { autoRenew: false, renewalSignedDate: 100 },
      now,
    );
    expect(await readMembership(env, ADDRESS_A, now)).not.toHaveProperty("autoRenew");

    await updateRenewalState(
      env,
      ADDRESS_A,
      "o1",
      { autoRenew: false, renewalSignedDate: 100 },
      now,
    );
    expect((await readMembership(env, ADDRESS_A, now)).autoRenew).toBe(false);

    // 非 active 时不暴露续订字段。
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
    const inactive = await readMembership(env, ADDRESS_A, now);
    expect(inactive.active).toBe(false);
    expect(inactive).not.toHaveProperty("autoRenew");
    expect(inactive).not.toHaveProperty("productId");
  });
});
