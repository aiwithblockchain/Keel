import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { RATE_COUNTER_RETENTION_MS } from "../src/config";
import type { Env } from "../src/config";
import worker from "../src/index";
import { cleanupRateCounters } from "../src/ratelimit";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM refresh_rotations"),
  ]);
});

function insertCounter(key: string, windowStart: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO rate_counters (dimension, key, window_start, count)
     VALUES ('test', ?, ?, 1)`,
  ).bind(key, windowStart);
}

describe("rate counter cleanup", () => {
  it("deletes only counters older than the retention window", async () => {
    const now = Date.now();
    await env.DB.batch([
      insertCounter("stale", now - RATE_COUNTER_RETENTION_MS - 60_000),
      insertCounter("boundary", now - RATE_COUNTER_RETENTION_MS + 60_000),
      insertCounter("current", now),
    ]);

    await cleanupRateCounters(env as unknown as Env, now);

    const rows = await env.DB.prepare(
      "SELECT key FROM rate_counters ORDER BY key",
    ).all<{ key: string }>();
    expect(rows.results.map((row) => row.key)).toEqual(["boundary", "current"]);
  });

  it("keeps the scheduled task running when cleanup fails", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO refresh_rotations (old_hash, idem_until) VALUES ('rotation-old', ?)",
    )
      .bind(now - 1000)
      .run();

    // 只让 rate_counters 的语句失败，其余定时任务走真实 DB。
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("rate_counters")) {
              throw new Error("rate counter cleanup boom");
            }
            return target.prepare(sql);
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
        worker.scheduled!(
          {} as ScheduledController,
          failingEnv,
          {} as ExecutionContext,
        ),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }

    // 其它定时任务照常执行：过期 refresh_rotations 行已被清掉。
    const rows = await env.DB.prepare(
      "SELECT old_hash FROM refresh_rotations",
    ).all<{ old_hash: string }>();
    expect(rows.results).toEqual([]);
  });
});
