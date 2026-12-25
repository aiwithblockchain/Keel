/**
 * 举报简化（2026-12-25）：`POST /v1/report`（仅地址级最小上报）。
 *
 * 覆盖：access 鉴权、仅接受 `{peer, category}`（旧键/未知键 400）、category 校验、
 * peer 规范化/非法/举报自己 400、响应形状（不泄露举报人地址）、最小化落库列、
 * 4 分类统一路径、重复举报去重（同 report_id、不推进计数/不改 created_at）、
 * 分钟/日限流（csam 免日限）、HMAC 失败关闭、无 R2 访问、评估失败不回滚并可自愈。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  RATE_LIMIT_DAY_WINDOW_MS,
  REPORT_MUTE_MS,
} from "../src/config";
import type { Env } from "../src/config";
import { handleReport } from "../src/reports";
import { BASE, b64url, fromB64url, login, post } from "./ws-helpers";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM reports"),
    env.DB.prepare("DELETE FROM address_enforcement"),
    env.DB.prepare("DELETE FROM media_objects"),
    env.DB.prepare("DELETE FROM media_tombstones"),
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
  ]);
  const listed = await env.MEDIA.list();
  await Promise.all(listed.objects.map((object) => env.MEDIA.delete(object.key)));
});

function hashedAddress(address: string): Promise<string> {
  const secret = (env as unknown as Env).REPORT_HASH_SECRET;
  if (secret === undefined) {
    throw new Error("REPORT_HASH_SECRET binding missing");
  }
  return hmacHex(secret, address);
}

async function hmacHex(rawKey: string, message: string): Promise<string> {
  const keyBytes = fromB64url(rawKey);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  let hex = "";
  for (const byte of new Uint8Array(signature)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function reportWithToken(token: string, body: unknown): Promise<Response> {
  return post("/v1/report", body, token);
}

function directReport(
  envOverride: Env,
  reporterAddress: string,
  body: unknown,
  now: number,
): Promise<Response> {
  return handleReport(
    new Request(`${BASE}/v1/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    envOverride,
    { address: reporterAddress, tokenHash: "test", platform: "ios" },
    now,
  );
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

interface ReportRow {
  report_id: string;
  category: string;
  reporter_hash: string;
  reported_address: string;
  created_at: number;
}

async function reportRow(reportId: string): Promise<ReportRow | null> {
  return env.DB.prepare("SELECT * FROM reports WHERE report_id = ?")
    .bind(reportId)
    .first<ReportRow>();
}

async function reportCount(): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM reports",
  ).first<{ count: number }>();
  return row?.count ?? 0;
}

async function enforcementRow(
  address: string,
): Promise<{ state: string; muted_until: number | null } | null> {
  return env.DB.prepare(
    "SELECT state, muted_until FROM address_enforcement WHERE address = ?",
  )
    .bind(address)
    .first<{ state: string; muted_until: number | null }>();
}

describe("reports schema after 0020", () => {
  it("is the minimal counting table and drops report_access_log", async () => {
    const reportInfo = await env.DB.prepare("PRAGMA table_info(reports)").all<{
      name: string;
    }>();
    expect(reportInfo.results.map((row) => row.name)).toEqual([
      "report_id",
      "category",
      "reporter_hash",
      "reported_address",
      "created_at",
    ]);

    const enforcementInfo = await env.DB.prepare(
      "PRAGMA table_info(address_enforcement)",
    ).all<{ name: string }>();
    expect(enforcementInfo.results.map((row) => row.name)).toEqual([
      "address",
      "state",
      "muted_until",
      "created_at",
      "updated_at",
    ]);

    const legacy = await env.DB.prepare(
      `SELECT name FROM sqlite_master
        WHERE name LIKE 'report_access_log%'`,
    ).all<{ name: string }>();
    expect(legacy.results).toEqual([]);
  });

  it("enforces one row per (reported_address, reporter_hash)", async () => {
    const now = Date.now();
    const insert = env.DB.prepare(
      `INSERT INTO reports
         (report_id, category, reporter_hash, reported_address, created_at)
       VALUES (?, 'spam', 'hash-a', 'kl1target', ?)`,
    );
    await insert.bind("r1", now).run();
    await expect(insert.bind("r2", now).run()).rejects.toThrow();

    const count = await reportCount();
    expect(count).toBe(1);
  });
});

describe("POST /v1/report", () => {
  it("requires an access token", async () => {
    const peer = await login(0x92);
    const response = await SELF.fetch(`${BASE}/v1/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ peer: peer.address, category: "spam" }),
    });
    expect(response.status).toBe(401);
    expect(await reportCount()).toBe(0);
  });

  it("rejects old keys, unknown keys, invalid peer/category and self-report with 400", async () => {
    const reporter = await login(0x93);
    const peer = await login(0x94);
    const bodies: unknown[] = [
      {},
      { category: "spam" }, // 缺 peer
      { peer: peer.address }, // 缺 category
      { peer: peer.address, category: "ads" }, // 非法 category
      { peer: peer.address, category: 123 },
      { peer: "", category: "spam" },
      { peer: "not-an-address", category: "spam" },
      { peer: 123, category: "spam" },
      { peer: null, category: "spam" },
      { peer: reporter.address, category: "spam" }, // 举报自己
      { peer: reporter.address.toUpperCase(), category: "spam" }, // 规范化后仍是自己
      // 旧版消息目标/证据字段一律 400，不做兼容。
      { target: { peer: peer.address }, category: "spam" },
      { peer: peer.address, category: "spam", target: { peer: peer.address } },
      { target: { messageId: b64url(new Uint8Array(16)) }, category: "spam" },
      { peer: peer.address, category: "spam", includePlaintext: false },
      { peer: peer.address, category: "spam", includePlaintext: true },
      {
        peer: peer.address,
        category: "spam",
        plaintext: b64url(new Uint8Array(1)),
      },
      { peer: peer.address, category: "spam", messageId: "A".repeat(22) },
      { peer: peer.address, category: "spam", sentAt: Date.now() },
      { peer: peer.address, category: "spam", envelope: b64url(new Uint8Array(1)) },
      { peer: peer.address, category: "spam", extra: 1 },
    ];
    for (const body of bodies) {
      // 本条只验证 body 校验；清掉分钟计数，避免超过 10 次触发 429。
      await env.DB.prepare("DELETE FROM rate_counters").run();
      const response = await reportWithToken(reporter.accessToken, body);
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
    }
    expect(await reportCount()).toBe(0);
    expect(await enforcementRow(peer.address)).toBeNull();
    // 不产生任何 R2 对象。
    expect((await env.MEDIA.list()).objects).toEqual([]);
  });

  it("records an address report with only minimal columns and no reporter address", async () => {
    const reporter = await login(0x95);
    const peer = await login(0x96);
    const response = await reportWithToken(reporter.accessToken, {
      peer: peer.address.toUpperCase(),
      category: "harassment",
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain(reporter.address);
    const body = JSON.parse(raw) as { reportId: string; receivedAt: number };
    expect(body.reportId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(Math.abs(body.receivedAt - Date.now())).toBeLessThan(60_000);

    const row = await reportRow(body.reportId);
    expect(row).toEqual({
      report_id: body.reportId,
      category: "harassment",
      reporter_hash: await hashedAddress(reporter.address),
      reported_address: peer.address, // 全大写输入规范化为小写
      created_at: body.receivedAt,
    });
    expect(row).not.toHaveProperty("reporter_address");
    expect(row).not.toHaveProperty("message_id");
    expect(row).not.toHaveProperty("evidence_key");
    expect(row).not.toHaveProperty("status");

    // 未达阈值：不产生处置行。
    expect(await enforcementRow(peer.address)).toBeNull();
    // 不写 R2（无证据对象）。
    expect((await env.MEDIA.list()).objects).toEqual([]);
  });

  it("treats all four categories identically (no csam special branch)", async () => {
    const categories = ["spam", "harassment", "csam", "other"] as const;
    for (const [index, category] of categories.entries()) {
      const reporter = await login(0x30 + index * 2);
      const peer = await login(0x31 + index * 2);
      const response = await reportWithToken(reporter.accessToken, {
        peer: peer.address,
        category,
      });
      expect(response.status).toBe(200);
      const { reportId } = (await response.json()) as { reportId: string };
      expect((await reportRow(reportId))?.category).toBe(category);
      // 单一 csam 举报不再单独封禁。
      expect(await enforcementRow(peer.address)).toBeNull();
    }
    expect((await env.MEDIA.list()).objects).toEqual([]);
  });

  it("deduplicates repeated reports from the same reporter without advancing count", async () => {
    const reporter = await login(0x97);
    const reporter2 = await login(0x98);
    const peer = await login(0x99);
    const now = 1_800_000_000_000;

    const first = await directReport(
      env as unknown as Env,
      reporter.address,
      { peer: peer.address, category: "spam" },
      now,
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      reportId: string;
      receivedAt: number;
    };
    expect(firstBody.receivedAt).toBe(now);

    // 同一举报人重复举报（即使换分类）：返回既有 reportId，不新增行、不改 created_at。
    const repeated = await directReport(
      env as unknown as Env,
      reporter.address,
      { peer: peer.address, category: "harassment" },
      now + 5_000,
    );
    expect(repeated.status).toBe(200);
    const repeatedBody = (await repeated.json()) as {
      reportId: string;
      receivedAt: number;
    };
    expect(repeatedBody).toEqual({
      reportId: firstBody.reportId,
      receivedAt: now + 5_000,
    });
    expect(await reportCount()).toBe(1);
    expect(await reportRow(firstBody.reportId)).toEqual({
      report_id: firstBody.reportId,
      category: "spam",
      reporter_hash: await hashedAddress(reporter.address),
      reported_address: peer.address,
      created_at: now,
    });

    // 再重复多次仍只算 1 人（不会触发 3 人禁言）。
    for (let index = 0; index < 4; index += 1) {
      const again = await directReport(
        env as unknown as Env,
        reporter.address,
        { peer: peer.address, category: "other" },
        now + 10_000 + index,
      );
      expect(again.status).toBe(200);
      expect(((await again.json()) as { reportId: string }).reportId).toBe(
        firstBody.reportId,
      );
    }
    expect(await reportCount()).toBe(1);
    expect(await enforcementRow(peer.address)).toBeNull();

    // 第 2 个不同举报人：总计数 2，仍未达禁言阈值。
    const second = await directReport(
      env as unknown as Env,
      reporter2.address,
      { peer: peer.address, category: "spam" },
      now + 20_000,
    );
    expect(second.status).toBe(200);
    expect(await reportCount()).toBe(2);
    expect(await enforcementRow(peer.address)).toBeNull();
  });

  it("rate limits reporters per minute and exempts csam from the daily cap", async () => {
    const reporter = await login(0x9a);
    const peer = await login(0x9b);

    for (let index = 0; index < 10; index += 1) {
      const response = await reportWithToken(reporter.accessToken, {
        peer: peer.address,
        category: "spam",
      });
      expect(response.status).toBe(200);
    }
    const limited = await reportWithToken(reporter.accessToken, {
      peer: peer.address,
      category: "spam",
    });
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe("rate_limited");

    // 日限：直接预置当天计数到上限（key 为举报人哈希），非 csam → 429，csam 不受日限 → 200。
    await env.DB.prepare("DELETE FROM rate_counters").run();
    const windowStart =
      Math.floor(Date.now() / RATE_LIMIT_DAY_WINDOW_MS) *
      RATE_LIMIT_DAY_WINDOW_MS;
    await env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES ('report_sender_day', ?, ?, 50)`,
    )
      .bind(await hashedAddress(reporter.address), windowStart)
      .run();
    const dailyLimited = await reportWithToken(reporter.accessToken, {
      peer: peer.address,
      category: "spam",
    });
    expect(dailyLimited.status).toBe(429);
    expect(await errorCode(dailyLimited)).toBe("rate_limited");
    const csamAllowed = await reportWithToken(reporter.accessToken, {
      peer: peer.address,
      category: "csam",
    });
    expect(csamAllowed.status).toBe(200);
  });

  it("counts invalid requests toward the minute quota", async () => {
    const reporter = await login(0x9c);
    const peer = await login(0x9d);
    for (let index = 0; index < 10; index += 1) {
      const response = await reportWithToken(reporter.accessToken, {
        peer: peer.address,
        category: "invalid",
      });
      expect(response.status).toBe(400);
    }
    const limited = await reportWithToken(reporter.accessToken, {
      peer: peer.address,
      category: "spam",
    });
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe("rate_limited");
  });
});

describe("reporter address hashing", () => {
  it("stores an HMAC-SHA256 hash of the reporter address", async () => {
    const reporter = await login(0x9e);
    const peer = await login(0x9f);

    const response = await reportWithToken(reporter.accessToken, {
      peer: peer.address,
      category: "spam",
    });
    expect(response.status).toBe(200);
    const { reportId } = (await response.json()) as { reportId: string };

    const row = await reportRow(reportId);
    expect(row?.reporter_hash).toBe(await hashedAddress(reporter.address));
  });

  it("uses the reporter hash as the rate limit key without persisting the plaintext address", async () => {
    const reporter = await login(0xa1);
    const peer = await login(0xa2);
    const expectedHash = await hashedAddress(reporter.address);

    const response = await reportWithToken(reporter.accessToken, {
      peer: peer.address,
      category: "spam",
    });
    expect(response.status).toBe(200);

    const rows = await env.DB.prepare(
      `SELECT dimension, key, count FROM rate_counters
        WHERE dimension IN ('report_sender', 'report_sender_day')
        ORDER BY dimension`,
    ).all<{ dimension: string; key: string; count: number }>();
    expect(rows.results).toEqual([
      { dimension: "report_sender", key: expectedHash, count: 1 },
      { dimension: "report_sender_day", key: expectedHash, count: 1 },
    ]);
    const plaintextRows = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM rate_counters WHERE key = ?",
    )
      .bind(reporter.address)
      .first<{ count: number }>();
    expect(plaintextRows?.count).toBe(0);
  });

  it("fails closed when the hash secret is missing or invalid", async () => {
    const reporter = await login(0xa3);
    const peer = await login(0xa4);
    const body = { peer: peer.address, category: "spam" };

    const withoutSecret = new Proxy(env, {
      get(target, prop) {
        if (prop === "REPORT_HASH_SECRET") return undefined;
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;
    await expect(
      directReport(withoutSecret, reporter.address, body, Date.now()),
    ).rejects.toThrow("REPORT_HASH_SECRET");

    const invalidSecret = new Proxy(env, {
      get(target, prop) {
        if (prop === "REPORT_HASH_SECRET") {
          return b64url(new Uint8Array(16));
        }
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;
    await expect(
      directReport(invalidSecret, reporter.address, body, Date.now()),
    ).rejects.toThrow("REPORT_HASH_SECRET");

    expect(await reportCount()).toBe(0);
  });
});

describe("post-report enforcement evaluation failures", () => {
  it("keeps the report, logs the failure, and self-heals on the next report", async () => {
    const now = 1_800_000_000_000;
    const reporters = await Promise.all([
      login(0xa5),
      login(0xa6),
      login(0xa7),
    ]);
    const peer = await login(0xa8);

    let failEvaluation = true;
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (
              failEvaluation &&
              sql.includes("COUNT(*) AS count FROM reports")
            ) {
              throw new Error("evaluation boom");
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
      for (const [index, reporter] of reporters.entries()) {
        const response = await directReport(
          failingEnv,
          reporter.address,
          { peer: peer.address, category: "spam" },
          now + index,
        );
        expect(response.status).toBe(200);
      }
      expect(await reportCount()).toBe(3);
      // 评估失败不回滚举报，也不产生处置行。
      expect(await enforcementRow(peer.address)).toBeNull();
      expect(errorSpy).toHaveBeenCalled();

      // 下一条举报时计数已可从 reports 重建：3 人 → 立即自愈为 muted。
      failEvaluation = false;
      const healed = await directReport(
        failingEnv,
        reporters[0]!.address,
        { peer: peer.address, category: "spam" },
        now + 10,
      );
      expect(healed.status).toBe(200);
      expect(await enforcementRow(peer.address)).toEqual({
        state: "muted",
        muted_until: now + 10 + REPORT_MUTE_MS,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
