/**
 * 迁移 0020（举报简化）：0019 → 0020 升级路径与旧数据映射。
 *
 * 覆盖：旧 reports（含 csam/escalated/证据/明文标记）不迁移且新表为空；旧
 * report_access_log 被删除；旧 address_enforcement 仅保留未到期行（throttle/block
 * 均映射为 muted 并沿用旧 until，不追认永久封禁），到期旧行丢弃；新表约束生效；
 * 迁移记录只写一次。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("migration 0020_report_rework", () => {
  it("rebuilds minimal tables, maps unexpired enforcement to muted, and drops legacy data", async () => {
    const migrations = env.TEST_MIGRATIONS;
    if (migrations === undefined) {
      throw new Error("TEST_MIGRATIONS binding missing");
    }
    const pre = migrations.filter((migration) => migration.name < "0020");
    const target = migrations.filter((migration) =>
      migration.name.startsWith("0020"),
    );
    expect(target).toHaveLength(1);
    expect(pre.length).toBeGreaterThan(0);

    await applyD1Migrations(env.DB, pre);

    const now = Date.now();
    const createdOld = now - 48 * 60 * 60 * 1000;
    const futureThrottleUntil = now + 60 * 60 * 1000;
    const futureBlockUntil = now + 24 * 60 * 60 * 1000;
    const pastThrottleUntil = now - 60 * 60 * 1000;
    const pastBlockUntil = now - 24 * 60 * 60 * 1000;

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO reports
           (report_id, category, reported_address, message_id, contains_plaintext,
            evidence_key, created_at, status, reporter_hash)
         VALUES ('old-spam', 'spam', 'kl1oldpeer', 'msg-1', 1,
                 'reports/old-spam', ?, 'received', 'hash-old-1')`,
      ).bind(createdOld),
      env.DB.prepare(
        `INSERT INTO reports
           (report_id, category, reported_address, created_at, status, reporter_hash)
         VALUES ('old-csam', 'csam', 'kl1oldpeer', ?, 'escalated', 'hash-old-2')`,
      ).bind(createdOld),
      env.DB.prepare(
        `INSERT INTO report_access_log (report_id, actor, action, at)
         VALUES ('old-spam', 'ops', 'view', ?)`,
      ).bind(createdOld),
      env.DB.prepare(
        `INSERT INTO address_enforcement
           (address, level, reason, source, until, created_at)
         VALUES
           ('kl1old-throttle', 'throttle', 'reports', 'report_auto', ?, ?),
           ('kl1old-block', 'block', 'csam', 'report_auto', ?, ?),
           ('kl1old-expired-throttle', 'throttle', 'reports', 'report_auto', ?, ?),
           ('kl1old-expired-block', 'block', 'reports', 'report_auto', ?, ?)`,
      ).bind(
        futureThrottleUntil,
        createdOld,
        futureBlockUntil,
        createdOld,
        pastThrottleUntil,
        createdOld,
        pastBlockUntil,
        createdOld,
      ),
    ]);

    const beforeMigration = Date.now();
    await applyD1Migrations(env.DB, migrations);
    const afterMigration = Date.now();

    // 旧 reports 计数不迁移：新表为空。
    const reports = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM reports",
    ).first<{ count: number }>();
    expect(reports?.count).toBe(0);

    const reportColumns = await env.DB.prepare(
      "PRAGMA table_info(reports)",
    ).all<{ name: string }>();
    expect(reportColumns.results.map((row) => row.name)).toEqual([
      "report_id",
      "category",
      "reporter_hash",
      "reported_address",
      "created_at",
    ]);

    const legacyLog = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE name LIKE 'report_access_log%'`,
    ).all<{ name: string }>();
    expect(legacyLog.results).toEqual([]);

    // 旧 enforcement：仅未到期行保留，统一映射为 muted 并沿用旧 until。
    const enforcementColumns = await env.DB.prepare(
      "PRAGMA table_info(address_enforcement)",
    ).all<{ name: string }>();
    expect(enforcementColumns.results.map((row) => row.name)).toEqual([
      "address",
      "state",
      "muted_until",
      "created_at",
      "updated_at",
    ]);

    const rows = await env.DB.prepare(
      `SELECT address, state, muted_until, created_at, updated_at
         FROM address_enforcement ORDER BY address`,
    ).all<{
      address: string;
      state: string;
      muted_until: number | null;
      created_at: number;
      updated_at: number;
    }>();
    expect(rows.results.map((row) => row.address)).toEqual([
      "kl1old-block",
      "kl1old-throttle",
    ]);
    for (const row of rows.results) {
      expect(row.state).toBe("muted");
      expect(row.muted_until).toBe(
        row.address === "kl1old-block"
          ? futureBlockUntil
          : futureThrottleUntil,
      );
      expect(row.created_at).toBe(createdOld);
      // SQLite 'now' 精度为秒，允许向下取整到秒；迁移前后时钟有毫秒级余量。
      expect(row.updated_at).toBeGreaterThanOrEqual(beforeMigration - 1_000);
      expect(row.updated_at).toBeLessThanOrEqual(afterMigration + 1_000);
    }

    // 新表约束生效。
    await expect(
      env.DB.prepare(
        `INSERT INTO reports
           (report_id, category, reporter_hash, reported_address, created_at)
         VALUES ('bad-category', 'ad', 'h', 'kl1x', ?)`,
      )
        .bind(now)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare(
        `INSERT INTO address_enforcement
           (address, state, muted_until, created_at, updated_at)
         VALUES ('kl1bad-muted', 'muted', NULL, ?, ?)`,
      )
        .bind(now, now)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare(
        `INSERT INTO address_enforcement
           (address, state, muted_until, created_at, updated_at)
         VALUES ('kl1bad-banned', 'banned', ?, ?, ?)`,
      )
        .bind(now + 1000, now, now)
        .run(),
    ).rejects.toThrow();

    // 新表可正常写入一行合法记录。
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO reports
           (report_id, category, reporter_hash, reported_address, created_at)
         VALUES ('new-1', 'spam', 'hash-new', 'kl1newpeer', ?)`,
      ).bind(now),
      env.DB.prepare(
        `INSERT INTO address_enforcement
           (address, state, muted_until, created_at, updated_at)
         VALUES ('kl1newpeer', 'banned', NULL, ?, ?)`,
      ).bind(now, now),
    ]);
    const banned = await env.DB.prepare(
      "SELECT state, muted_until FROM address_enforcement WHERE address = 'kl1newpeer'",
    ).first<{ state: string; muted_until: number | null }>();
    expect(banned).toEqual({ state: "banned", muted_until: null });

    // 再次全量应用为幂等跳过。
    await applyD1Migrations(env.DB, migrations);
    const applied = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM d1_migrations WHERE name = ?",
    )
      .bind(target[0]!.name)
      .first<{ n: number }>();
    expect(applied?.n).toBe(1);
  });
});
