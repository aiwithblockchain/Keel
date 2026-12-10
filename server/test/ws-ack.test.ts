/**
 * WS `ack` 帧（S1b 阶段 2，契约 §9 与 requirements §2.4.5）。
 *
 * 与 HTTP `/v1/ack` 共用 `ackMessageIds`：只确认自己的收件箱、幂等、清空信封；
 * 非法 id → `error{INVALID_INPUT}` + 4400。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { b64url, authenticate, connectWs, login, sendMessage, sleep, waitForClose, waitForMessage } from "./ws-helpers";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
  ]);
});

async function seedAccepted(from: string, to: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO requests
       (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
     VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
  )
    .bind(from, to, now, now, now)
    .run();
}

async function waitForAcked(id: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const row = await env.DB.prepare(
      "SELECT acked_at FROM messages WHERE id = ?",
    )
      .bind(id)
      .first<{ acked_at: number | null }>();
    if (row?.acked_at !== null && row?.acked_at !== undefined) {
      return row.acked_at;
    }
    await sleep(20);
  }
  throw new Error(`message ${id} was not acked`);
}

describe("WS ack frame", () => {
  it("acks inbox messages idempotently and clears the envelope", async () => {
    const a = await login(0x44);
    const b = await login(0x45);
    await seedAccepted(a.address, b.address);

    const client = await connectWs("203.0.113.82");
    try {
      await authenticate(client, b.accessToken);

      const sent = await sendMessage(a, b.address);
      await waitForMessage(client, "message");

      client.send({ v: 1, type: "ack", data: { ids: [sent.id] } });
      const ackedAt = await waitForAcked(sent.id);

      // 重复 ack 幂等，且不会触发 error/关闭。
      client.send({ v: 1, type: "ack", data: { ids: [sent.id] } });
      await sleep(100);
      expect(client.messages.some((frame) => frame.type === "error")).toBe(false);

      const row = await env.DB.prepare(
        "SELECT acked_at, length(envelope) AS length FROM messages WHERE id = ?",
      )
        .bind(sent.id)
        .first<{ acked_at: number; length: number }>();
      expect(row?.acked_at).toBe(ackedAt);
      expect(row?.length).toBe(0);
    } finally {
      client.close();
    }
  });

  it("rejects an invalid ack id with error{INVALID_INPUT} then 4400", async () => {
    const b = await login(0x46);
    const client = await connectWs("203.0.113.83");
    try {
      await authenticate(client, b.accessToken);

      client.send({
        v: 1,
        type: "ack",
        data: { ids: [b64url(new Uint8Array(15))] },
      });

      const errorFrame = await waitForMessage(client, "error");
      expect(errorFrame.data.code).toBe("INVALID_INPUT");
      const close = await waitForClose(client);
      expect(close.code).toBe(4400);
    } finally {
      client.close();
    }
  });
});
