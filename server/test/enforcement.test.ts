import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ENFORCEMENT_BLOCK_UNTIL_MS,
  ENFORCEMENT_CSAM_BLOCK_UNTIL_MS,
  ENFORCEMENT_THROTTLE_UNTIL_MS,
  RATE_LIMIT_DAY_WINDOW_MS,
} from "../src/config";
import type { Env } from "../src/config";
import {
  cleanupExpiredEnforcement,
  enforceOutboundPolicy,
  evaluateReportEnforcement,
  loadActiveEnforcement,
} from "../src/enforcement";
import { envelopeFor, login, post } from "./ws-helpers";

const TARGET = "kl1enforcementtarget";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM report_access_log"),
    env.DB.prepare("DELETE FROM reports"),
    env.DB.prepare("DELETE FROM address_enforcement"),
  ]);
});

let hashSeed = 0;

function insertReport(
  reportedAddress: string,
  category: string,
  createdAt: number,
): D1PreparedStatement {
  hashSeed += 1;
  return env.DB.prepare(
    `INSERT INTO reports
       (report_id, category, reporter_address, reporter_hash, reported_address,
        contains_plaintext, created_at, status)
     VALUES (?, ?, 'kl1reporter', ?, ?, 0, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    category,
    `hash-${hashSeed}`,
    reportedAddress,
    createdAt,
    category === "csam" ? "escalated" : "received",
  );
}

async function enforcementRow(
  address: string,
): Promise<{ level: string; until: number } | null> {
  return env.DB.prepare(
    "SELECT level, until FROM address_enforcement WHERE address = ?",
  )
    .bind(address)
    .first<{ level: string; until: number }>();
}

describe("report auto enforcement", () => {
  it("throttles after 3 distinct reporters in 24h", async () => {
    const now = Date.now();
    await env.DB.batch([
      insertReport(TARGET, "spam", now - 3_000),
      insertReport(TARGET, "harassment", now - 2_000),
      insertReport(TARGET, "spam", now - 1_000),
    ]);

    await evaluateReportEnforcement(env as unknown as Env, TARGET, "spam", now);

    const row = await enforcementRow(TARGET);
    expect(row?.level).toBe("throttle");
    expect(row?.until).toBe(now + ENFORCEMENT_THROTTLE_UNTIL_MS);
  });

  it("blocks after 5 distinct reporters in 24h", async () => {
    const now = Date.now();
    await env.DB.batch([
      insertReport(TARGET, "spam", now - 5_000),
      insertReport(TARGET, "harassment", now - 4_000),
      insertReport(TARGET, "spam", now - 3_000),
      insertReport(TARGET, "harassment", now - 2_000),
      insertReport(TARGET, "spam", now - 1_000),
    ]);

    await evaluateReportEnforcement(env as unknown as Env, TARGET, "spam", now);

    const row = await enforcementRow(TARGET);
    expect(row?.level).toBe("block");
    expect(row?.until).toBe(now + ENFORCEMENT_BLOCK_UNTIL_MS);
  });

  it("blocks for 30 days on a single CSAM report", async () => {
    const now = Date.now();
    await evaluateReportEnforcement(env as unknown as Env, TARGET, "csam", now);

    const row = await enforcementRow(TARGET);
    expect(row?.level).toBe("block");
    expect(row?.until).toBe(now + ENFORCEMENT_CSAM_BLOCK_UNTIL_MS);
  });

  it("never downgrades an existing block", async () => {
    const now = Date.now();
    const farUntil = now + ENFORCEMENT_CSAM_BLOCK_UNTIL_MS;
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, level, reason, source, until, created_at)
       VALUES (?, 'block', 'csam', 'report_auto', ?, ?)`,
    )
      .bind(TARGET, farUntil, now)
      .run();
    await env.DB.batch([
      insertReport(TARGET, "spam", now - 3_000),
      insertReport(TARGET, "spam", now - 2_000),
      insertReport(TARGET, "spam", now - 1_000),
    ]);

    await evaluateReportEnforcement(env as unknown as Env, TARGET, "spam", now);

    const row = await enforcementRow(TARGET);
    expect(row?.level).toBe("block");
    expect(row?.until).toBe(farUntil);
  });

  it("ignores reports older than the 24h window", async () => {
    const now = Date.now();
    await env.DB.batch([
      insertReport(TARGET, "spam", now - 25 * 60 * 60 * 1000),
      insertReport(TARGET, "spam", now - 26 * 60 * 60 * 1000),
      insertReport(TARGET, "spam", now - 27 * 60 * 60 * 1000),
    ]);

    await evaluateReportEnforcement(env as unknown as Env, TARGET, "spam", now);

    expect(await enforcementRow(TARGET)).toBeNull();
  });

  it("treats expired rows as inactive and cleans them up", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, level, reason, source, until, created_at)
       VALUES (?, 'throttle', 'test', 'report_auto', ?, ?)`,
    )
      .bind(TARGET, now - 1, now - 1_000)
      .run();

    expect(await loadActiveEnforcement(env as unknown as Env, TARGET, now)).toBeNull();

    await cleanupExpiredEnforcement(env as unknown as Env, now);

    expect(await enforcementRow(TARGET)).toBeNull();
  });

  it("enforces the tightened quota while throttled", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, level, reason, source, until, created_at)
       VALUES (?, 'throttle', 'test', 'report_auto', ?, ?)`,
    )
      .bind(TARGET, now + 60_000, now)
      .run();

    for (let index = 0; index < 5; index += 1) {
      await expect(
        enforceOutboundPolicy(env as unknown as Env, TARGET, now),
      ).resolves.toBeUndefined();
    }
    await expect(
      enforceOutboundPolicy(env as unknown as Env, TARGET, now),
    ).rejects.toMatchObject({ status: 429 });
  });

  it("trips the daily quota while throttled", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, level, reason, source, until, created_at)
       VALUES (?, 'throttle', 'test', 'report_auto', ?, ?)`,
    )
      .bind(TARGET, now + 60_000, now)
      .run();
    // 直接预置当天已用满的日计数，单独验证 50 条/天分支。
    const dayStart = Math.floor(now / RATE_LIMIT_DAY_WINDOW_MS) * RATE_LIMIT_DAY_WINDOW_MS;
    await env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES ('enforced_sender_day', ?, ?, 50)`,
    )
      .bind(TARGET, dayStart)
      .run();

    await expect(
      enforceOutboundPolicy(env as unknown as Env, TARGET, now),
    ).rejects.toMatchObject({ status: 429 });
  });

  it("fails open when the enforcement lookup fails", async () => {
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return () => {
            throw new Error("enforcement lookup boom");
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failingEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "DB") return db;
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        enforceOutboundPolicy(failingEnv, TARGET, Date.now()),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs a missing enforcement table at warn level, not error", async () => {
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return () => {
            throw new Error("D1_ERROR: no such table: address_enforcement");
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failingEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "DB") return db;
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        enforceOutboundPolicy(failingEnv, TARGET, Date.now()),
      ).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("keeps the idempotent 202 for a retried id after a block", async () => {
    const sender = await login(0x43);
    const recipient = await login(0x44);
    const envelope = envelopeFor(sender, recipient.address);
    const first = await post(
      "/v1/messages",
      { envelope },
      sender.accessToken,
    );
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { id: string; serverSeq: number };
    expect(
      (
        await post(
          `/v1/requests/${sender.address}/accept`,
          {},
          recipient.accessToken,
        )
      ).status,
    ).toBe(200);

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, level, reason, source, until, created_at)
       VALUES (?, 'block', 'csam', 'report_auto', ?, ?)`,
    )
      .bind(sender.address, now + 60_000, now)
      .run();

    const retry = await post(
      "/v1/messages",
      { envelope },
      sender.accessToken,
    );
    expect(retry.status).toBe(202);
    const retryBody = (await retry.json()) as { id: string; serverSeq: number };
    expect(retryBody.id).toBe(firstBody.id);
    expect(retryBody.serverSeq).toBe(firstBody.serverSeq);
  });

  it("rejects outbound messages for a blocked address", async () => {
    const sender = await login(0x41);
    const recipient = await login(0x42);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, level, reason, source, until, created_at)
       VALUES (?, 'block', 'csam', 'report_auto', ?, ?)`,
    )
      .bind(sender.address, now + 60_000, now)
      .run();

    const envelope = envelopeFor(sender, recipient.address);
    const response = await post("/v1/messages", { envelope }, sender.accessToken);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("3600");
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("rate_limited");

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages WHERE sender = ?",
    )
      .bind(sender.address)
      .first<{ count: number }>();
    expect(count?.count).toBe(0);
  });
});
