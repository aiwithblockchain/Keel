/**
 * 举报简化（2026-12-25）：自动处置、发送门禁与状态清理。
 *
 * 覆盖：3 人 → muted 24h（4 分类同路径）、重复举报不推进、禁言期内第 4 人不延长、
 * 第 5 人 → 永久 banned（不可逆）、禁言到期后下一条举报惰性清零并从 1 起计、
 * 到期 muted 发送只读放行、muted/banned 发送返回同形通用 429（固定 1h）、
 * 仅外发受阻（登录/收信/拉黑/资料/媒体上传不受影响）、读取失败 fail-closed、
 * cleanupReportState（过期 muted 清零、保留 banned/未达阈值、legacy R2 分批清理）、
 * 每日 cron 调度接线。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  REPORT_BAN_THRESHOLD,
  REPORT_CLEANUP_BATCH,
  REPORT_CLEANUP_CRON,
  REPORT_MUTE_MS,
  REPORT_MUTE_THRESHOLD,
} from "../src/config";
import type { Env } from "../src/config";
import {
  cleanupReportState,
  enforceOutboundPolicy,
  evaluateReportEnforcement,
  loadActiveEnforcement,
} from "../src/enforcement";
import worker from "../src/index";
import { handleReport } from "../src/reports";
import { BASE, envelopeFor, login, post } from "./ws-helpers";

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

function directReport(
  reporterAddress: string,
  peerAddress: string,
  category: string,
  now: number,
  envOverride: Env = env as unknown as Env,
): Promise<Response> {
  return handleReport(
    new Request(`${BASE}/v1/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ peer: peerAddress, category }),
    }),
    envOverride,
    { address: reporterAddress, tokenHash: "test", platform: "ios" },
    now,
  );
}

let hashSeed = 0;

function insertReport(
  reportedAddress: string,
  category: string,
  createdAt: number,
): D1PreparedStatement {
  hashSeed += 1;
  return env.DB.prepare(
    `INSERT INTO reports
       (report_id, category, reporter_hash, reported_address, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    category,
    `${reportedAddress}-hash-${hashSeed}`,
    reportedAddress,
    createdAt,
  );
}

function insertEnforcement(
  address: string,
  state: "muted" | "banned",
  mutedUntil: number | null,
  createdAt: number,
  updatedAt: number = createdAt,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO address_enforcement
       (address, state, muted_until, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(address, state, mutedUntil, createdAt, updatedAt);
}

interface EnforcementRowShape {
  address: string;
  state: string;
  muted_until: number | null;
  created_at: number;
  updated_at: number;
}

async function enforcementRow(
  address: string,
): Promise<EnforcementRowShape | null> {
  return env.DB.prepare(
    `SELECT address, state, muted_until, created_at, updated_at
       FROM address_enforcement WHERE address = ?`,
  )
    .bind(address)
    .first<EnforcementRowShape>();
}

async function reportCount(address: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM reports WHERE reported_address = ?",
  )
    .bind(address)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

describe("report auto enforcement", () => {
  it("mutes for 24h after 3 distinct reporters (all categories share the path)", async () => {
    const peer = await login(0x10);
    const reporters = await Promise.all([
      login(0x11),
      login(0x12),
      login(0x13),
    ]);
    const now = 1_800_000_000_000;

    const first = await directReport(
      reporters[0]!.address,
      peer.address,
      "spam",
      now,
    );
    expect(first.status).toBe(200);
    expect(await enforcementRow(peer.address)).toBeNull();

    const second = await directReport(
      reporters[1]!.address,
      peer.address,
      "harassment",
      now + 1_000,
    );
    expect(second.status).toBe(200);
    expect(await enforcementRow(peer.address)).toBeNull();

    // csam 与其它分类同等计数：第 3 人触发 24h 禁言而不是单次永久封禁。
    const third = await directReport(
      reporters[2]!.address,
      peer.address,
      "csam",
      now + 2_000,
    );
    expect(third.status).toBe(200);
    expect(await reportCount(peer.address)).toBe(REPORT_MUTE_THRESHOLD);
    expect(await enforcementRow(peer.address)).toEqual({
      address: peer.address,
      state: "muted",
      muted_until: now + 2_000 + REPORT_MUTE_MS,
      created_at: now + 2_000,
      updated_at: now + 2_000,
    });
  });

  it("does not advance the count for duplicate reports from the same reporter", async () => {
    const peer = await login(0x14);
    const reporter = await login(0x15);
    const reporter2 = await login(0x16);
    const now = 1_800_000_000_000;

    for (let index = 0; index < 3; index += 1) {
      const response = await directReport(
        reporter.address,
        peer.address,
        "spam",
        now + index,
      );
      expect(response.status).toBe(200);
    }
    expect(await reportCount(peer.address)).toBe(1);
    expect(await enforcementRow(peer.address)).toBeNull();

    await directReport(reporter2.address, peer.address, "spam", now + 10);
    await directReport(reporter2.address, peer.address, "other", now + 11);
    expect(await reportCount(peer.address)).toBe(2);
    expect(await enforcementRow(peer.address)).toBeNull();
  });

  it("does not extend muted_until for a 4th report during an active mute", async () => {
    const peer = await login(0x17);
    const reporters = await Promise.all([
      login(0x18),
      login(0x19),
      login(0x1a),
      login(0x1b),
    ]);
    const now = 1_800_000_000_000;
    for (let index = 0; index < 3; index += 1) {
      await directReport(
        reporters[index]!.address,
        peer.address,
        "spam",
        now + index,
      );
    }
    const muted = await enforcementRow(peer.address);
    expect(muted?.state).toBe("muted");
    expect(muted?.muted_until).toBe(now + 2 + REPORT_MUTE_MS);

    const fourth = await directReport(
      reporters[3]!.address,
      peer.address,
      "spam",
      now + 60_000,
    );
    expect(fourth.status).toBe(200);

    const after = await enforcementRow(peer.address);
    expect(after).toEqual(muted);
    expect(await reportCount(peer.address)).toBe(4);
  });

  it("bans permanently on the 5th distinct reporter and never downgrades", async () => {
    const peer = await login(0x1c);
    const reporters = await Promise.all([
      login(0x1d),
      login(0x1e),
      login(0x1f),
      login(0x20),
      login(0x21),
      login(0x22),
    ]);
    const now = 1_800_000_000_000;
    const categories = ["spam", "harassment", "csam", "other", "spam"];
    for (let index = 0; index < REPORT_BAN_THRESHOLD; index += 1) {
      const response = await directReport(
        reporters[index]!.address,
        peer.address,
        categories[index]!,
        now + index * 1_000,
      );
      expect(response.status).toBe(200);
    }

    // 第 3 人 created_at 保留，第 5 人把状态升级为永久 banned（muted_until=NULL）。
    expect(await enforcementRow(peer.address)).toEqual({
      address: peer.address,
      state: "banned",
      muted_until: null,
      created_at: now + 2_000,
      updated_at: now + 4_000,
    });

    // 后续举报不降级、不重置；即使禁言期已过也不清除。
    const sixth = await directReport(
      reporters[5]!.address,
      peer.address,
      "spam",
      now + 30 * 24 * 60 * 60 * 1000,
    );
    expect(sixth.status).toBe(200);
    expect(await reportCount(peer.address)).toBe(6);
    expect(await enforcementRow(peer.address)).toEqual({
      address: peer.address,
      state: "banned",
      muted_until: null,
      created_at: now + 2_000,
      updated_at: now + 4_000,
    });
  });

  it("resets reports and enforcement after mute expiry, restarting count at 1", async () => {
    const peer = await login(0x23);
    const newReporter = await login(0x24);
    const now = 1_800_000_000_000;

    await env.DB.batch([
      insertReport(peer.address, "spam", now - 50_000),
      insertReport(peer.address, "spam", now - 40_000),
      insertReport(peer.address, "spam", now - 30_000),
      insertReport(peer.address, "spam", now - 20_000),
      insertEnforcement(peer.address, "muted", now - 1_000, now - 30_000),
    ]);

    const response = await directReport(
      newReporter.address,
      peer.address,
      "spam",
      now,
    );
    expect(response.status).toBe(200);
    // 旧 4 条计数与到期 muted 行已清零，只保留本次新举报。
    expect(await reportCount(peer.address)).toBe(1);
    expect(await enforcementRow(peer.address)).toBeNull();
    const rows = await env.DB.prepare(
      "SELECT reporter_hash, created_at FROM reports WHERE reported_address = ?",
    )
      .bind(peer.address)
      .all<{ reporter_hash: string; created_at: number }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.created_at).toBe(now);
  });

  it("allows expired muted state on the send path read-only without clearing it", async () => {
    const sender = await login(0x25);
    const recipient = await login(0x26);
    const now = Date.now();
    await env.DB.batch([
      insertEnforcement(sender.address, "muted", now - 1_000, now - 86_400_000),
      insertReport(sender.address, "spam", now - 86_400_000),
    ]);

    await expect(
      enforceOutboundPolicy(env as unknown as Env, sender.address, now),
    ).resolves.toBeUndefined();
    // 发送路径只读：不清零、不写库。
    expect(await enforcementRow(sender.address)).toMatchObject({
      state: "muted",
      muted_until: now - 1_000,
    });
    expect(await reportCount(sender.address)).toBe(1);

    const response = await post(
      "/v1/messages",
      { envelope: envelopeFor(sender, recipient.address) },
      sender.accessToken,
    );
    expect(response.status).toBe(202);
    expect(await enforcementRow(sender.address)).toMatchObject({
      state: "muted",
      muted_until: now - 1_000,
    });
  });

  it("rejects muted and banned senders with the same generic rate limit", async () => {
    const now = Date.now();
    const mutedSender = await login(0x27);
    const bannedSender = await login(0x28);
    const recipient = await login(0x29);
    await env.DB.batch([
      insertEnforcement(
        mutedSender.address,
        "muted",
        now + 60_000,
        now - 1_000,
      ),
      insertEnforcement(bannedSender.address, "banned", null, now - 1_000),
    ]);

    const directMuted = await enforceOutboundPolicy(
      env as unknown as Env,
      mutedSender.address,
      now,
    ).catch((error: unknown) => error);
    const directBanned = await enforceOutboundPolicy(
      env as unknown as Env,
      bannedSender.address,
      now,
    ).catch((error: unknown) => error);
    for (const error of [directMuted, directBanned]) {
      expect(error).toMatchObject({
        status: 429,
        code: "rate_limited",
        retryAfterMs: 3_600_000,
        message: "Too many requests",
      });
    }

    const mutedResponse = await post(
      "/v1/messages",
      { envelope: envelopeFor(mutedSender, recipient.address) },
      mutedSender.accessToken,
    );
    const bannedResponse = await post(
      "/v1/messages",
      { envelope: envelopeFor(bannedSender, recipient.address) },
      bannedSender.accessToken,
    );
    for (const response of [mutedResponse, bannedResponse]) {
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("3600");
    }
    const mutedBody = (await mutedResponse.json()) as {
      error: Record<string, unknown>;
    };
    const bannedBody = (await bannedResponse.json()) as {
      error: Record<string, unknown>;
    };
    expect(mutedBody.error.code).toBe("rate_limited");
    expect(mutedBody.error.retryAfterMs).toBe(3_600_000);
    expect({ ...mutedBody.error, requestId: undefined }).toEqual({
      ...bannedBody.error,
      requestId: undefined,
    });
    for (const body of [mutedBody, bannedBody]) {
      expect(JSON.stringify(body)).not.toMatch(/mute|ban|enforce|reason/i);
    }

    const sent = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages WHERE sender IN (?, ?)",
    )
      .bind(mutedSender.address, bannedSender.address)
      .first<{ count: number }>();
    expect(sent?.count).toBe(0);
  });

  it("gates only outbound: login, receive, block, profile and media upload stay usable", async () => {
    const account = await login(0x2a);
    const sender = await login(0x2b);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, state, muted_until, created_at, updated_at)
       VALUES (?, 'banned', NULL, ?, ?)`,
    )
      .bind(account.address, now, now)
      .run();

    // 登录不受影响（同一密钥再次登录成功）。
    const relogin = await login(0x2a);
    expect(relogin.address).toBe(account.address);

    // 接收不受影响：普通用户可向其发起新请求消息。
    const receive = await post(
      "/v1/messages",
      { envelope: envelopeFor(sender, account.address) },
      sender.accessToken,
    );
    expect(receive.status).toBe(202);

    // 拉黑/解除、资料目录不受影响。
    const block = await post(
      `/v1/block/${sender.address}`,
      {},
      account.accessToken,
    );
    expect(block.status).toBe(200);
    const directory = await SELF.fetch(
      `${BASE}/v1/directory/${sender.address}`,
      { headers: { authorization: `Bearer ${account.accessToken}` } },
    );
    expect(directory.status).toBe(200);

    // /v1/media 不单独加处置门禁：进入正常参数校验（400），而非 429。
    const media = await SELF.fetch(`${BASE}/v1/media`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${account.accessToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(media.status).toBe(400);
    expect(
      ((await media.json()) as { error: { code: string } }).error.code,
    ).toBe("invalid_request");
  });

  it("fails closed with the generic 429 when the enforcement lookup fails", async () => {
    const now = Date.now();
    const failures = [
      "enforcement lookup boom",
      "D1_ERROR: no such table: address_enforcement",
    ];
    for (const failure of failures) {
      const db = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return () => {
              throw new Error(failure);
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
        const error = await enforceOutboundPolicy(
          failingEnv,
          TARGET,
          now,
        ).catch((caught: unknown) => caught);
        expect(error).toMatchObject({
          status: 429,
          code: "rate_limited",
          retryAfterMs: 3_600_000,
          message: "Too many requests",
        });
        expect((error as Error).message).not.toContain("enforcement");
        expect((error as Error).message).not.toContain("no such table");
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    }
  });

  it("treats an expired muted row as inactive in loadActiveEnforcement", async () => {
    const now = 1_800_000_000_000;
    await insertEnforcement(TARGET, "muted", now, now - 10_000).run();
    expect(
      await loadActiveEnforcement(env as unknown as Env, TARGET, now),
    ).toBeNull();
    expect(
      await loadActiveEnforcement(env as unknown as Env, TARGET, now - 1),
    ).toMatchObject({ state: "muted", muted_until: now });
  });
});

describe("cleanupReportState", () => {
  it("clears expired muted reports and rows, keeping active muted, banned and below-threshold", async () => {
    const now = 1_800_000_000_000;
    const expiredMuted = "kl1expiredmuted";
    const activeMuted = "kl1activemuted";
    const banned = "kl1banned";
    const belowThreshold = "kl1below";

    await env.DB.batch([
      insertEnforcement(expiredMuted, "muted", now - 1, now - 86_400_000),
      insertEnforcement(activeMuted, "muted", now + 1_000, now - 1_000),
      insertEnforcement(banned, "banned", null, now - 86_400_000),
      insertReport(expiredMuted, "spam", now - 100),
      insertReport(expiredMuted, "spam", now - 99),
      insertReport(activeMuted, "spam", now - 100),
      insertReport(activeMuted, "spam", now - 99),
      insertReport(banned, "spam", now - 100),
      insertReport(banned, "spam", now - 99),
      insertReport(banned, "spam", now - 98),
      insertReport(banned, "spam", now - 97),
      insertReport(banned, "spam", now - 96),
      insertReport(belowThreshold, "spam", now - 100),
      insertReport(belowThreshold, "spam", now - 99),
    ]);
    await env.MEDIA.put("reports/legacy-a", new Uint8Array(4));
    await env.MEDIA.put("reports/legacy-b/plaintext", new Uint8Array(4));
    await env.MEDIA.put("m/keep-media", new Uint8Array(4));

    await cleanupReportState(env as unknown as Env, now);

    expect(await enforcementRow(expiredMuted)).toBeNull();
    expect(await reportCount(expiredMuted)).toBe(0);
    expect(await enforcementRow(activeMuted)).toMatchObject({
      state: "muted",
    });
    expect(await reportCount(activeMuted)).toBe(2);
    expect(await enforcementRow(banned)).toMatchObject({ state: "banned" });
    expect(await reportCount(banned)).toBe(5);
    expect(await enforcementRow(belowThreshold)).toBeNull();
    expect(await reportCount(belowThreshold)).toBe(2);

    const legacy = await env.MEDIA.list({ prefix: "reports/" });
    expect(legacy.objects).toEqual([]);
    expect(await env.MEDIA.get("m/keep-media")).not.toBeNull();

    // 幂等：再次执行不会影响保留项。
    await cleanupReportState(env as unknown as Env, now);
    expect(await reportCount(banned)).toBe(5);
    expect(await reportCount(activeMuted)).toBe(2);
  });

  it("pages legacy R2 cleanup in 100-object batches until the prefix is empty", async () => {
    const now = 1_800_000_000_000;
    const calls: R2ListOptions[] = [];
    const deleted: string[][] = [];
    const pages = [
      {
        objects: Array.from({ length: 100 }, (_, index) => ({
          key: `reports/page1-${index}`,
        })),
        truncated: true,
        cursor: "cursor-1",
      },
      {
        objects: [{ key: "reports/page2/plaintext" }],
        truncated: false,
      },
    ];
    const fakeMedia = {
      list: async (options: R2ListOptions) => {
        calls.push(options);
        return pages.shift()!;
      },
      delete: async (keys: string | string[]) => {
        deleted.push(Array.isArray(keys) ? keys : [keys]);
      },
    };
    const fakeEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "MEDIA") return fakeMedia;
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;

    await cleanupReportState(fakeEnv, now);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ prefix: "reports/", limit: 100 });
    expect(deleted[0]).toHaveLength(100);
    expect(deleted[1]).toEqual(["reports/page2/plaintext"]);
    expect(REPORT_CLEANUP_BATCH).toBeLessThanOrEqual(90);
  });

  it("is wired into the scheduled cron entry", async () => {
    const now = Date.now();
    const expiredMuted = "kl1cronexpired";
    await env.DB.batch([
      insertEnforcement(expiredMuted, "muted", now - 60_000, now - 86_400_000),
      insertReport(expiredMuted, "spam", now - 86_400_000),
    ]);
    await env.MEDIA.put("reports/cron-legacy", new Uint8Array(4));

    await worker.scheduled!(
      { cron: REPORT_CLEANUP_CRON } as ScheduledController,
      env as unknown as Env,
      {} as ExecutionContext,
    );

    expect(await enforcementRow(expiredMuted)).toBeNull();
    expect(await reportCount(expiredMuted)).toBe(0);
    expect(
      (await env.MEDIA.list({ prefix: "reports/" })).objects,
    ).toEqual([]);
  });

  it("does not run report state cleanup on the 5-minute cron", async () => {
    const now = Date.now();
    const expiredMuted = "kl1cronexpired5m";
    await env.DB.batch([
      insertEnforcement(expiredMuted, "muted", now - 60_000, now - 86_400_000),
      insertReport(expiredMuted, "spam", now - 86_400_000),
    ]);
    await env.MEDIA.put("reports/cron-legacy-5m", new Uint8Array(4));

    await worker.scheduled!(
      { cron: "*/5 * * * *" } as ScheduledController,
      env as unknown as Env,
      {} as ExecutionContext,
    );

    expect(await enforcementRow(expiredMuted)).toMatchObject({
      state: "muted",
    });
    expect(await reportCount(expiredMuted)).toBe(1);
    expect(await env.MEDIA.get("reports/cron-legacy-5m")).not.toBeNull();
  });

  it("isolates cleanupReportState failures so later cron tasks still run", async () => {
    const now = Date.now();
    const oldConsumedAt = now - 25 * 60 * 60 * 1000;
    await env.DB.prepare(
      `INSERT INTO challenges (challenge_id, pk, purpose, issued_at, expires_at, consumed_at)
       VALUES ('old-consumed-for-report-cron', '', 'login', ?, ?, ?)`,
    )
      .bind(oldConsumedAt, oldConsumedAt, oldConsumedAt)
      .run();

    const failingMedia = new Proxy(env.MEDIA, {
      get(target, prop) {
        if (prop === "list") {
          return (options?: R2ListOptions) => {
            if (options?.prefix === "reports/") {
              throw new Error("reports r2 list boom");
            }
            return target.list(options);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failingEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "MEDIA") return failingMedia;
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await worker.scheduled!(
        { cron: REPORT_CLEANUP_CRON } as ScheduledController,
        failingEnv,
        {} as ExecutionContext,
      );
      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes("report state cleanup failed"),
        ),
      ).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }

    const remaining = await env.DB.prepare(
      "SELECT challenge_id FROM challenges WHERE challenge_id = ?",
    )
      .bind("old-consumed-for-report-cron")
      .first<{ challenge_id: string }>();
    expect(remaining).toBeNull();
  });

  it("clears more than REPORT_CLEANUP_BATCH expired muted addresses in one run", async () => {
    const now = 1_800_000_000_000;
    const total = REPORT_CLEANUP_BATCH + 5;
    const statements: D1PreparedStatement[] = [];
    for (let index = 0; index < total; index += 1) {
      const address = `kl1batchaddr${index}`;
      statements.push(
        insertEnforcement(address, "muted", now - 1, now - 86_400_000),
        insertReport(address, "spam", now - 100),
      );
    }
    for (let index = 0; index < statements.length; index += 50) {
      await env.DB.batch(statements.slice(index, index + 50));
    }

    await cleanupReportState(env as unknown as Env, now);

    const enforcement = await env.DB.prepare(
      "SELECT address FROM address_enforcement",
    ).all<{ address: string }>();
    expect(enforcement.results).toEqual([]);
    const reports = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM reports",
    ).first<{ count: number }>();
    expect(reports?.count).toBe(0);
  });
});

describe("evaluateReportEnforcement", () => {
  it("is idempotent and does not downgrade a banned row", async () => {
    const now = 1_800_000_000_000;
    await insertEnforcement(TARGET, "banned", null, now - 10_000).run();
    await env.DB.batch([
      insertReport(TARGET, "spam", now - 3_000),
      insertReport(TARGET, "spam", now - 2_000),
      insertReport(TARGET, "spam", now - 1_000),
    ]);

    await evaluateReportEnforcement(env as unknown as Env, TARGET, now);

    expect(await enforcementRow(TARGET)).toEqual({
      address: TARGET,
      state: "banned",
      muted_until: null,
      created_at: now - 10_000,
      updated_at: now - 10_000,
    });
  });

  it("never overwrites a banned row with muted under a stale evaluation", async () => {
    const now = 1_800_000_000_000;
    const bannedCreatedAt = now - 10_000;
    await insertEnforcement(TARGET, "banned", null, bannedCreatedAt).run();
    await env.DB.batch([
      insertReport(TARGET, "spam", now - 3_000),
      insertReport(TARGET, "spam", now - 2_000),
      insertReport(TARGET, "spam", now - 1_000),
    ]);

    // 模拟并发 stale 读：existing 读取返回 null，但 DB 中实际已是 banned；
    // 随后 count≥3 的 muted upsert 不得覆盖 banned。
    const fakeStatement: {
      bind: () => unknown;
      first: () => Promise<null>;
    } = {
      bind: () => fakeStatement,
      first: async () => null,
    };
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (
              sql.includes("SELECT state, muted_until FROM address_enforcement")
            ) {
              return fakeStatement as unknown as D1PreparedStatement;
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const staleEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "DB") return db;
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;

    await evaluateReportEnforcement(staleEnv, TARGET, now);

    expect(await enforcementRow(TARGET)).toEqual({
      address: TARGET,
      state: "banned",
      muted_until: null,
      created_at: bannedCreatedAt,
      updated_at: bannedCreatedAt,
    });
  });

  it("re-mutes an expired muted row when count is at least the mute threshold", async () => {
    const now = 1_800_000_000_000;
    await env.DB.batch([
      insertEnforcement(TARGET, "muted", now - 1_000, now - 86_400_000),
      insertReport(TARGET, "spam", now - 3_000),
      insertReport(TARGET, "spam", now - 2_000),
      insertReport(TARGET, "spam", now - 1_000),
    ]);

    await evaluateReportEnforcement(env as unknown as Env, TARGET, now);

    expect(await enforcementRow(TARGET)).toEqual({
      address: TARGET,
      state: "muted",
      muted_until: now + REPORT_MUTE_MS,
      created_at: now - 86_400_000,
      updated_at: now,
    });
  });
});
