/**
 * 首条请求消息的 ack 语义（契约 §9/§10，S3 验收回归）。
 *
 * - 未接受的首条请求：收件方 ack 只写 `acked_at` 并清空 envelope，
 *   **不写 delivered 回执、不推 receipt 帧**（delivered 只能由 accept 同批写）；
 * - accept 之后：accept 写的那条 delivered 保留，后续 ack 不重复写/推；
 * - 已接受关系里的后续普通消息：ack 正常写 delivered（HTTP 与 WS 一致）。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  authenticate,
  connectWs,
  login,
  post,
  sendMessage,
  sleep,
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
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM message_receipts"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
  ]);
});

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

async function receiptCount(sender: string, id: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM message_receipts WHERE sender = ? AND id = ?",
  )
    .bind(sender, id)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function receiptStatus(
  sender: string,
  id: string,
): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT status FROM message_receipts WHERE sender = ? AND id = ?",
  )
    .bind(sender, id)
    .first<{ status: string }>();
  return row?.status ?? null;
}

function receiptsFor(client: WsClient, messageId: string) {
  return client.messages.filter(
    (frame) => frame.type === "receipt" && frame.data.messageId === messageId,
  );
}

describe("ack of a pending first request", () => {
  it("acks without writing or pushing a delivered receipt", async () => {
    const a = await login(0xb1);
    const b = await login(0xb2);

    const aClient = await connectWs("203.0.113.191");
    const bClient = await connectWs("203.0.113.192");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      const sent = await sendMessage(a, b.address);
      await waitForMessage(bClient, "message");

      bClient.send({ v: 1, type: "ack", data: { ids: [sent.id] } });
      const ackedAt = await waitForAcked(sent.id);
      expect(ackedAt).toBeGreaterThan(0);

      await sleep(200);
      expect(receiptsFor(aClient, sent.id)).toHaveLength(0);
      expect(await receiptCount(a.address, sent.id)).toBe(0);

      // HTTP 重复 ack 幂等：仍返回该 id，但不补写 delivered。
      const ack = await post("/v1/ack", { ids: [sent.id] }, b.accessToken);
      expect(ack.status).toBe(200);
      const body = (await ack.json()) as { acked: string[] };
      expect(body.acked).toContain(sent.id);

      await sleep(150);
      expect(receiptsFor(aClient, sent.id)).toHaveLength(0);
      expect(await receiptCount(a.address, sent.id)).toBe(0);
    } finally {
      aClient.close();
      bClient.close();
    }
  });

  it("writes delivered once on accept and never again from a later ack", async () => {
    const a = await login(0xb3);
    const b = await login(0xb4);

    const aClient = await connectWs("203.0.113.193");
    const bClient = await connectWs("203.0.113.194");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      const sent = await sendMessage(a, b.address);
      await waitForMessage(bClient, "message");

      // 先 ack（无回执），再 accept（同批写 delivered）。
      bClient.send({ v: 1, type: "ack", data: { ids: [sent.id] } });
      await waitForAcked(sent.id);

      const accepted = await post(
        `/v1/requests/${a.address}/accept`,
        {},
        b.accessToken,
      );
      expect(accepted.status).toBe(200);

      const receipt = await waitForMessage(aClient, "receipt");
      expect(receipt.data).toEqual({
        messageId: sent.id,
        status: "delivered",
      });
      expect(await receiptStatus(a.address, sent.id)).toBe("delivered");

      // accept 后再次 ack：不重复写、不重复推。
      const ack = await post("/v1/ack", { ids: [sent.id] }, b.accessToken);
      expect(ack.status).toBe(200);
      await sleep(200);
      expect(receiptsFor(aClient, sent.id)).toHaveLength(1);
      expect(await receiptCount(a.address, sent.id)).toBe(1);
      expect(await receiptStatus(a.address, sent.id)).toBe("delivered");
    } finally {
      aClient.close();
      bClient.close();
    }
  });
});

describe("ack of normal messages after accept", () => {
  async function acceptedPair(seedA: number, seedB: number) {
    const a = await login(seedA);
    const b = await login(seedB);
    await sendMessage(a, b.address);
    const accepted = await post(
      `/v1/requests/${a.address}/accept`,
      {},
      b.accessToken,
    );
    expect(accepted.status).toBe(200);
    return { a, b };
  }

  it("writes delivered via HTTP ack, idempotently", async () => {
    const { a, b } = await acceptedPair(0xb5, 0xb6);
    const aClient = await connectWs("203.0.113.195");
    try {
      await authenticate(aClient, a.accessToken);
      const sent = await sendMessage(a, b.address);

      const first = await post("/v1/ack", { ids: [sent.id] }, b.accessToken);
      expect(first.status).toBe(200);
      expect(((await first.json()) as { acked: string[] }).acked).toContain(
        sent.id,
      );
      const receipt = await waitForMessage(aClient, "receipt");
      expect(receipt.data).toEqual({
        messageId: sent.id,
        status: "delivered",
      });

      const second = await post("/v1/ack", { ids: [sent.id] }, b.accessToken);
      expect(second.status).toBe(200);
      expect(((await second.json()) as { acked: string[] }).acked).toContain(
        sent.id,
      );

      await sleep(200);
      expect(receiptsFor(aClient, sent.id)).toHaveLength(1);
      expect(await receiptCount(a.address, sent.id)).toBe(1);
    } finally {
      aClient.close();
    }
  });

  it("writes delivered via WS ack, idempotently", async () => {
    const { a, b } = await acceptedPair(0xb7, 0xb8);
    const aClient = await connectWs("203.0.113.196");
    const bClient = await connectWs("203.0.113.197");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);
      const sent = await sendMessage(a, b.address);
      await waitForMessage(bClient, "message");

      bClient.send({ v: 1, type: "ack", data: { ids: [sent.id] } });
      await waitForAcked(sent.id);
      const receipt = await waitForMessage(aClient, "receipt");
      expect(receipt.data).toEqual({
        messageId: sent.id,
        status: "delivered",
      });

      bClient.send({ v: 1, type: "ack", data: { ids: [sent.id] } });
      await sleep(200);
      expect(bClient.messages.some((frame) => frame.type === "error")).toBe(
        false,
      );
      expect(receiptsFor(aClient, sent.id)).toHaveLength(1);
      expect(await receiptCount(a.address, sent.id)).toBe(1);
    } finally {
      aClient.close();
      bClient.close();
    }
  });
});
