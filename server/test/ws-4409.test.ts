/**
 * 4409 session-replaced（S1b 阶段 2，契约 §9）。
 *
 * 同一地址再次登录（verify 成功）后，该地址既有 WS 连接直接以 4409 关闭；
 * 4409 不在「必须先发 error」的列表，因此不发 error 帧。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  authenticate,
  connectWs,
  login,
  waitForClose,
} from "./ws-helpers";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
  ]);
});

describe("WS session replaced", () => {
  it("closes the old connection with 4409 when the same address logs in again", async () => {
    const first = await login(0x43);
    const client = await connectWs("203.0.113.81");
    await authenticate(client, first.accessToken);

    // 同一密钥再次登录：verify 成功后通知该地址枢纽踢旧连接。
    const second = await login(0x43);
    expect(second.address).toBe(first.address);

    const close = await waitForClose(client);
    expect(close.code).toBe(4409);
    expect(client.messages.some((frame) => frame.type === "error")).toBe(false);
  });
});
