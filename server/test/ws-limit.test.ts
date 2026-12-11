/**
 * WS 两段式限流（S1b 阶段 2）。
 *
 * - 升级前：Worker 仅知 IP，10 次/分钟；超限 HTTP 429 + Retry-After。
 * - 首帧鉴权成功：账号+IP 10 次/分钟，走 D1 rate_counters；超限
 *   `error{RATE_LIMITED}` + 4429，close reason 带同一 retryAfterMs。
 */
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { WS_AUTH_RATE_LIMIT, WS_IP_RATE_LIMIT } from "../src/config";
import {
  BASE,
  alignToRateWindow,
  authenticate,
  connectWs,
  login,
  waitForClose,
  waitForMessage,
  type WsClient,
} from "./ws-helpers";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM rate_counters").run();
});

describe("WS upgrade IP rate limit", () => {
  it("allows 10 upgrades per minute per IP, then returns HTTP 429", { timeout: 30_000 }, async () => {
    await alignToRateWindow();
    const ip = "203.0.113.71";
    const clients: WsClient[] = [];
    for (let index = 0; index < WS_IP_RATE_LIMIT; index += 1) {
      clients.push(await connectWs(ip));
    }

    const blocked = await SELF.fetch(`${BASE}/v1/ws`, {
      method: "GET",
      headers: { upgrade: "websocket", "cf-connecting-ip": ip },
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toMatch(/^\d+$/);
    const body = (await blocked.json()) as { error: { code: string } };
    expect(body.error.code).toBe("rate_limited");

    for (const client of clients) client.close();
  });
});

describe("WS post-auth account+IP rate limit", () => {
  it("closes 4429 with error{RATE_LIMITED} and the same retryAfterMs in the reason", { timeout: 30_000 }, async () => {
    await alignToRateWindow();
    const ip = "203.0.113.72";
    const account = await login(0x41);

    const windowMs = 60_000;
    const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
    // 测试环境若剥离 `cf-connecting-ip`，Worker 会回退到 "local"；两种 key 都预置。
    await env.DB.batch(
      [`${account.address}|${ip}`, `${account.address}|local`].map((key) =>
        env.DB.prepare(
          `INSERT INTO rate_counters (dimension, key, window_start, count)
           VALUES ('ws_auth', ?, ?, ?)
           ON CONFLICT(dimension, key, window_start) DO UPDATE SET count = excluded.count`,
        ).bind(key, windowStart, WS_AUTH_RATE_LIMIT),
      ),
    );

    const client = await connectWs(ip);
    try {
      client.send({
        v: 1,
        type: "auth",
        data: { accessToken: account.accessToken },
      });

      const errorFrame = await waitForMessage(client, "error");
      expect(errorFrame.data.code).toBe("RATE_LIMITED");
      const retryAfterMs = errorFrame.data.retryAfterMs;
      expect(retryAfterMs).toBeTypeOf("number");

      const close = await waitForClose(client);
      expect(close.code).toBe(4429);
      const reason = JSON.parse(close.reason) as {
        code: string;
        retryAfterMs: number;
      };
      expect(reason).toEqual({ code: "RATE_LIMITED", retryAfterMs });
      expect(new TextEncoder().encode(close.reason).length).toBeLessThanOrEqual(123);
    } finally {
      client.close();
    }
  });

  it("admits an authenticated connection under the limit", async () => {
    const client = await connectWs("203.0.113.73");
    const account = await login(0x42);
    try {
      await authenticate(client, account.accessToken);
    } finally {
      client.close();
    }
  });
});
