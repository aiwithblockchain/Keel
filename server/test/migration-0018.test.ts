/**
 * 迁移 0018（会员订阅元数据与生效门禁）：0017 → 0018 升级路径与回填验证。
 * 同一测试文件使用隔离 DB；先应用 0017 及之前迁移并写入旧结构行，再应用 0018。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("migration 0018_membership_details", () => {
  it("upgrades 0017 schema with defaults, backfills iOS product_id, and is recorded once", async () => {
    const migrations = env.TEST_MIGRATIONS;
    if (migrations === undefined) throw new Error("TEST_MIGRATIONS binding missing");
    const pre = migrations.filter((migration) => migration.name < "0018");
    const target = migrations.filter((migration) => migration.name.startsWith("0018"));
    expect(target).toHaveLength(1);
    expect(pre.length).toBeGreaterThan(0);

    await applyD1Migrations(env.DB, pre);

    const now = 1_800_000_000_000;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO memberships (address, until, tier, source, updated_at) VALUES (?, ?, 'annual', 'ios', ?)",
      ).bind("kl1mig-ios-annual", now, now),
      env.DB.prepare(
        "INSERT INTO memberships (address, until, tier, source, updated_at) VALUES (?, ?, 'quarterly', 'ios', ?)",
      ).bind("kl1mig-ios-quarterly", now, now),
      env.DB.prepare(
        "INSERT INTO memberships (address, until, tier, source, updated_at) VALUES (?, ?, 'legacy', 'ios', ?)",
      ).bind("kl1mig-ios-legacy", now, now),
      env.DB.prepare(
        "INSERT INTO memberships (address, until, tier, source, updated_at) VALUES (?, ?, 'annual', 'web', ?)",
      ).bind("kl1mig-web-annual", now, now),
      env.DB.prepare(
        "INSERT INTO memberships (address, until, tier, source, updated_at) VALUES (?, ?, 'annual', NULL, ?)",
      ).bind("kl1mig-null-annual", now, now),
      env.DB.prepare(
        `INSERT INTO app_store_transactions
           (transaction_id, original_transaction_id, address, product_id, environment,
            purchase_date, expires_date, raw_sha256, updated_at)
         VALUES ('mig-tx', 'mig-orig', 'kl1mig-ios-annual', 'keel.membership.annual',
                 'Production', ?, ?, ?, ?)`,
      ).bind(now, now + 86_400_000, "a".repeat(64), now),
    ]);

    await applyD1Migrations(env.DB, migrations);

    const rows = await env.DB.prepare(
      "SELECT address, product_id, subscription_original_id FROM memberships ORDER BY address",
    ).all<{
      address: string;
      product_id: string | null;
      subscription_original_id: string | null;
    }>();
    expect(
      Object.fromEntries(
        rows.results.map((row) => [
          row.address,
          { productId: row.product_id, chain: row.subscription_original_id },
        ]),
      ),
    ).toEqual({
      "kl1mig-ios-annual": {
        productId: "keel.membership.annual",
        chain: null,
      },
      "kl1mig-ios-legacy": { productId: null, chain: null },
      "kl1mig-ios-quarterly": {
        productId: "keel.membership.quarterly",
        chain: null,
      },
      "kl1mig-null-annual": { productId: null, chain: null },
      "kl1mig-web-annual": { productId: null, chain: null },
    });

    const ledger = await env.DB.prepare(
      "SELECT effective, is_upgraded FROM app_store_transactions WHERE transaction_id = 'mig-tx'",
    ).first<{ effective: number; is_upgraded: number }>();
    expect(ledger).toEqual({ effective: 1, is_upgraded: 0 });

    // 新表与索引存在且可用。
    await env.DB.prepare(
      `INSERT INTO app_store_renewal_state
         (original_transaction_id, address, auto_renew, auto_renew_signed_date,
          auto_renew_product_id, auto_renew_product_signed_date, updated_at)
       VALUES ('mig-orig', 'kl1mig-ios-annual', 1, ?, 'keel.membership.annual', ?, ?)`,
    )
      .bind(now, now, now)
      .run();
    const renewal = await env.DB.prepare(
      "SELECT address, auto_renew, auto_renew_product_id FROM app_store_renewal_state WHERE original_transaction_id = 'mig-orig'",
    ).first<{ address: string; auto_renew: number; auto_renew_product_id: string }>();
    expect(renewal).toEqual({
      address: "kl1mig-ios-annual",
      auto_renew: 1,
      auto_renew_product_id: "keel.membership.annual",
    });

    const indexes = await env.DB.prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'index'
          AND name IN ('idx_app_store_transactions_address_effective',
                       'idx_app_store_renewal_state_address')
        ORDER BY name`,
    ).all<{ name: string }>();
    expect(indexes.results.map((row) => row.name)).toEqual([
      "idx_app_store_renewal_state_address",
      "idx_app_store_transactions_address_effective",
    ]);

    // 再次全量应用为幂等跳过（0018 不会被重复 ALTER）。
    await applyD1Migrations(env.DB, migrations);
    const applied = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM d1_migrations WHERE name = ?",
    )
      .bind(target[0]!.name)
      .first<{ n: number }>();
    expect(applied?.n).toBe(1);
  });
});
