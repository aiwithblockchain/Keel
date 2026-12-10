/**
 * S1b 阶段 1-2 修复用例：accept / reject / unblock 推送与回执帧。
 *
 * 契约 §9/§10：
 * - `request` 只发 pending 列表所有者（accept/reject 的操作方本人）；
 *   对端只通过 `receipt`（delivered/undelivered）感知，不泄露「被拒绝」；
 * - accept 与 `delivered` 回执同批写入；reject 写 `undelivered`（先于删消息）；
 * - `relation` 只发操作方；`receipt` 只发消息发送方；
 * - 拒绝后 unblock 回 `relation{unblocked}`。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  BASE,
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

async function waitForFrame(
  client: WsClient,
  predicate: (frame: WsClient["messages"][number]) => boolean,
  timeoutMs = 2_000,
): Promise<WsClient["messages"][number]> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = client.messages.find(predicate);
    if (found !== undefined) return found;
    await sleep(10);
  }
  throw new Error(
    `timed out; got ${client.messages
      .map((frame) => `${frame.type}:${JSON.stringify(frame.data)}`)
      .join(",")}`,
  );
}

function receiptsFor(client: WsClient, messageId: unknown) {
  return client.messages.filter(
    (frame) => frame.type === "receipt" && frame.data.messageId === messageId,
  );
}

describe("accept / reject / unblock pushes", () => {
  it("accept writes delivered and pushes request{accepted} to the operator only", async () => {
    const a = await login(0x51);
    const b = await login(0x52);

    const aClient = await connectWs("203.0.113.131");
    const bClient = await connectWs("203.0.113.132");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      const sent = await sendMessage(a, b.address);
      await waitForMessage(bClient, "request");

      const accepted = await post(
        `/v1/requests/${a.address}/accept`,
        {},
        b.accessToken,
      );
      expect(accepted.status).toBe(200);

      const acceptedForB = await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "request" && frame.data.change === "accepted",
      );
      expect(acceptedForB.data.pendingCount).toBeTypeOf("number");

      const receipt = await waitForMessage(aClient, "receipt");
      expect(receipt.data).toEqual({
        messageId: sent.id,
        status: "delivered",
      });
      expect(receiptsFor(bClient, sent.id)).toHaveLength(0);
      // §9：request 只发操作方（B）；对端（A）只收 receipt。
      await sleep(150);
      expect(aClient.messages.some((frame) => frame.type === "request")).toBe(
        false,
      );
      expect(aClient.messages.some((frame) => frame.type === "relation")).toBe(
        false,
      );
    } finally {
      aClient.close();
      bClient.close();
    }
  });

  it("reject writes undelivered to the peer, request{rejected} and relation{blocked} to the operator", async () => {
    const a = await login(0x53);
    const b = await login(0x54);

    const aClient = await connectWs("203.0.113.133");
    const bClient = await connectWs("203.0.113.134");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      const sent = await sendMessage(a, b.address);
      await waitForMessage(bClient, "request");

      const rejected = await post(
        `/v1/requests/${a.address}/reject`,
        {},
        b.accessToken,
      );
      expect(rejected.status).toBe(200);

      const rejectedForB = await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "request" && frame.data.change === "rejected",
      );
      expect(rejectedForB.data.pendingCount).toBeTypeOf("number");

      const receipt = await waitForMessage(aClient, "receipt");
      expect(receipt.data).toEqual({
        messageId: sent.id,
        status: "undelivered",
      });
      expect(receiptsFor(bClient, sent.id)).toHaveLength(0);

      // §9：被拒方（A）只收 undelivered 回执，不收 request/relation。
      await sleep(150);
      expect(aClient.messages.some((frame) => frame.type === "request")).toBe(
        false,
      );
      expect(aClient.messages.some((frame) => frame.type === "relation")).toBe(
        false,
      );

      const relation = await waitForMessage(bClient, "relation");
      expect(relation.data).toEqual({ change: "blocked", blockedCount: 1 });
    } finally {
      aClient.close();
      bClient.close();
    }
  });

  it("pushes relation{unblocked} to the operator on unblock", async () => {
    const a = await login(0x55);
    const b = await login(0x56);

    const bClient = await connectWs("203.0.113.135");
    try {
      await authenticate(bClient, b.accessToken);

      const blocked = await post(`/v1/block/${a.address}`, {}, b.accessToken);
      expect(blocked.status).toBe(200);
      await waitForMessage(bClient, "relation");

      const unblocked = await SELF.fetch(
        `${BASE}/v1/block/${a.address}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${b.accessToken}` },
        },
      );
      expect(unblocked.status).toBe(200);

      const relation = await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "relation" && frame.data.change === "unblocked",
      );
      expect(relation.data.blockedCount).toBe(0);
    } finally {
      bClient.close();
    }
  });

  it("does not push a second delivered receipt when the message was already delivered", async () => {
    const a = await login(0x57);
    const b = await login(0x58);

    const aClient = await connectWs("203.0.113.136");
    const bClient = await connectWs("203.0.113.137");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      const sent = await sendMessage(a, b.address);
      await waitForMessage(bClient, "request");
      const accepted = await post(
        `/v1/requests/${a.address}/accept`,
        {},
        b.accessToken,
      );
      expect(accepted.status).toBe(200);
      await waitForMessage(aClient, "receipt");

      // accept 已写 delivered；再 ack 不得产生第二条回执（终态先到先定）。
      const ack = await post("/v1/ack", { ids: [sent.id] }, b.accessToken);
      expect(ack.status).toBe(200);

      await sleep(200);
      expect(receiptsFor(aClient, sent.id)).toHaveLength(1);
    } finally {
      aClient.close();
      bClient.close();
    }
  });

  it("ack over WS pushes delivered to the sender only", async () => {
    const a = await login(0x59);
    const b = await login(0x5a);

    const aClient = await connectWs("203.0.113.138");
    const bClient = await connectWs("203.0.113.139");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      // 建立已接受关系后再发第二条，走普通消息路径。
      await sendMessage(a, b.address);
      await waitForMessage(bClient, "request");
      const accepted = await post(
        `/v1/requests/${a.address}/accept`,
        {},
        b.accessToken,
      );
      expect(accepted.status).toBe(200);

      const second = await sendMessage(a, b.address);
      await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "message" && frame.data.messageId === second.id,
      );

      bClient.send({ v: 1, type: "ack", data: { ids: [second.id] } });

      const receipt = await waitForFrame(
        aClient,
        (frame) =>
          frame.type === "receipt" && frame.data.messageId === second.id,
      );
      expect(receipt.data.status).toBe("delivered");
      expect(receiptsFor(bClient, second.id)).toHaveLength(0);
    } finally {
      aClient.close();
      bClient.close();
    }
  });
});
