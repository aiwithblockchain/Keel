/**
 * S1b 阶段 4：发送方回执账本与 `POST /v1/messages/status`（契约 §1/§10）。
 *
 * - 账本是 status 的唯一事实来源（不依赖消息行是否存在）；
 * - 只返回调用方作为发送方的状态；未命中/他人的 id 忽略；
 * - 终态先到先定（delivered 不会被后续 expired 覆盖）；
 * - 请求过期（requests.expires_at）先于消息 TTL 时也要写 expired。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  RECEIPT_RETAIN_MS,
  expiredMessagesReceiptsStatement,
  expiredRequestsReceiptsStatement,
} from "../src/receipts";
import worker from "../src/index";
import {
  BASE,
  authenticate,
  b64url,
  connectWs,
  login,
  post,
  sendMessage,
  sleep,
  type Account,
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

interface StatusBody {
  statuses: Array<{ id: string; status: string }>;
}

async function status(
  token: string,
  ids: string[],
): Promise<{ response: Response; body: StatusBody }> {
  const response = await post("/v1/messages/status", { ids }, token);
  return { response, body: (await response.json()) as StatusBody };
}

async function acceptedPair(seedA: number, seedB: number) {
  const a = await login(seedA);
  const b = await login(seedB);
  const first = await sendMessage(a, b.address);
  const accepted = await post(
    `/v1/requests/${a.address}/accept`,
    {},
    b.accessToken,
  );
  expect(accepted.status).toBe(200);
  return { a, b, first };
}

describe("POST /v1/messages/status", () => {
  it("returns only the caller's sender ledger, in request order, omitting misses", async () => {
    const { a, b, first } = await acceptedPair(0x71, 0x72);
    const second = await sendMessage(a, b.address);
    const unknown = b64url(crypto.getRandomValues(new Uint8Array(16)));

    const before = await status(a.accessToken, [first.id, second.id, unknown]);
    expect(before.response.status).toBe(200);
    expect(before.body.statuses).toEqual([
      { id: first.id, status: "delivered" },
    ]);

    const ack = await post("/v1/ack", { ids: [second.id] }, b.accessToken);
    expect(ack.status).toBe(200);

    const after = await status(a.accessToken, [second.id, first.id, unknown]);
    expect(after.body.statuses).toEqual([
      { id: second.id, status: "delivered" },
      { id: first.id, status: "delivered" },
    ]);

    // 收件人查询发送方账本：什么都拿不到。
    const asRecipient = await status(b.accessToken, [first.id, second.id]);
    expect(asRecipient.response.status).toBe(200);
    expect(asRecipient.body.statuses).toEqual([]);
  });

  it("validates ids (≤200, 16-byte base64url, array)", async () => {
    const a: Account = await login(0x73);

    const tooMany = await post(
      "/v1/messages/status",
      { ids: Array.from({ length: 201 }, () => b64url(new Uint8Array(16))) },
      a.accessToken,
    );
    expect(tooMany.status).toBe(400);
    expect(((await tooMany.json()) as { error: { code: string } }).error.code).toBe(
      "invalid_request",
    );

    const badLength = await post(
      "/v1/messages/status",
      { ids: [b64url(new Uint8Array(8))] },
      a.accessToken,
    );
    expect(badLength.status).toBe(400);

    const notArray = await post(
      "/v1/messages/status",
      { ids: "nope" },
      a.accessToken,
    );
    expect(notArray.status).toBe(400);
  });

  it("requires auth, rejects GET with 405, and unknown paths with 404", async () => {
    const noToken = await post("/v1/messages/status", { ids: [] });
    expect(noToken.status).toBe(401);

    const a = await login(0x7c);
    const wrongMethod = await SELF.fetch(`${BASE}/v1/messages/status`, {
      method: "GET",
      headers: { authorization: `Bearer ${a.accessToken}` },
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");

    const unknown = await post(
      "/v1/messages/status/extra",
      { ids: [] },
      a.accessToken,
    );
    expect(unknown.status).toBe(404);
  });

  it("records reject as undelivered (no rejection detail)", async () => {
    const a = await login(0x7d);
    const b = await login(0x7e);
    const pending = await sendMessage(a, b.address);

    const rejected = await post(
      `/v1/requests/${a.address}/reject`,
      {},
      b.accessToken,
    );
    expect(rejected.status).toBe(200);

    const { body } = await status(a.accessToken, [pending.id]);
    expect(body.statuses).toEqual([
      { id: pending.id, status: "undelivered" },
    ]);
  });

  it("rolls back acked_at when the receipt insert fails (same batch)", async () => {
    const { a, b } = await acceptedPair(0x7f, 0x80);
    const message = await sendMessage(a, b.address);

    await env.DB.prepare(
      `CREATE TRIGGER test_fail_receipt BEFORE INSERT ON message_receipts
       BEGIN SELECT RAISE(ABORT, 'test'); END`,
    ).run();
    try {
      const ack = await post("/v1/ack", { ids: [message.id] }, b.accessToken);
      expect(ack.status).toBe(500);

      const row = await env.DB.prepare(
        "SELECT acked_at FROM messages WHERE sender = ? AND id = ?",
      )
        .bind(a.address, message.id)
        .first<{ acked_at: number | null }>();
      expect(row?.acked_at).toBeNull();

      const receipts = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM message_receipts WHERE sender = ? AND id = ?",
      )
        .bind(a.address, message.id)
        .first<{ count: number }>();
      expect(receipts?.count).toBe(0);
    } finally {
      await env.DB.prepare("DROP TRIGGER test_fail_receipt").run();
    }
  });

  it("stamps retain_until at least 7 days after updated_at", async () => {
    const { a, first } = await acceptedPair(0x74, 0x75);

    const row = await env.DB.prepare(
      "SELECT updated_at, retain_until FROM message_receipts WHERE sender = ? AND id = ?",
    )
      .bind(a.address, first.id)
      .first<{ updated_at: number; retain_until: number }>();
    expect(row).not.toBeNull();
    expect(row!.retain_until - row!.updated_at).toBe(RECEIPT_RETAIN_MS);
    expect(row!.retain_until).toBeGreaterThanOrEqual(
      row!.updated_at + 7 * 24 * 60 * 60 * 1000,
    );
  });
});

describe("TTL receipts", () => {
  it("writes expired before message TTL deletion", async () => {
    const { a, b } = await acceptedPair(0x76, 0x77);
    const second = await sendMessage(a, b.address);
    const now = Date.now();

    await env.DB.prepare(
      "UPDATE messages SET expire_at = ? WHERE sender = ? AND id = ?",
    )
      .bind(now - 1_000, a.address, second.id)
      .run();
    await env.DB.batch([expiredMessagesReceiptsStatement(env, now)]);

    const { body } = await status(a.accessToken, [second.id]);
    expect(body.statuses).toEqual([{ id: second.id, status: "expired" }]);
  });

  it("writes expired for request expiry even when the message TTL has not passed", async () => {
    const a = await login(0x78);
    const b = await login(0x79);
    const pending = await sendMessage(a, b.address);
    const now = Date.now();

    await env.DB.prepare(
      "UPDATE requests SET expires_at = ? WHERE from_address = ? AND to_address = ?",
    )
      .bind(now - 1_000, a.address, b.address)
      .run();
    await env.DB.batch([
      expiredRequestsReceiptsStatement(env, now),
      expiredMessagesReceiptsStatement(env, now),
    ]);

    const { body } = await status(a.accessToken, [pending.id]);
    expect(body.statuses).toEqual([{ id: pending.id, status: "expired" }]);
  });

  it("keeps delivered when scheduled() sweeps a same-boundary expired message", async () => {
    const { a, first } = await acceptedPair(0x81, 0x82);
    const now = Date.now();

    // 账本保留期与消息 TTL 同界：delivered 的 retain_until 与消息 expire_at 同时到期。
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE message_receipts SET retain_until = ? WHERE sender = ? AND id = ?",
      ).bind(now - 1, a.address, first.id),
      env.DB.prepare(
        "UPDATE messages SET expire_at = ? WHERE sender = ? AND id = ?",
      ).bind(now - 1, a.address, first.id),
    ]);

    await worker.scheduled!(
      {} as ScheduledController,
      env,
      {} as ExecutionContext,
    );

    const after = await status(a.accessToken, [first.id]);
    expect(after.body.statuses).toEqual([
      { id: first.id, status: "delivered" },
    ]);

    // 消息行已被同一轮删除；下一轮 Cron 才按保留期回收账本行。
    await worker.scheduled!(
      {} as ScheduledController,
      env,
      {} as ExecutionContext,
    );
    const reclaimed = await status(a.accessToken, [first.id]);
    expect(reclaimed.body.statuses).toEqual([]);
  });

  it("keeps delivered terminal across TTL receipt passes", async () => {
    const { a, b } = await acceptedPair(0x7a, 0x7b);
    const second = await sendMessage(a, b.address);
    const ack = await post("/v1/ack", { ids: [second.id] }, b.accessToken);
    expect(ack.status).toBe(200);

    const now = Date.now();
    await env.DB.prepare(
      "UPDATE messages SET expire_at = ? WHERE sender = ? AND id = ?",
    )
      .bind(now - 1_000, a.address, second.id)
      .run();
    await env.DB.batch([
      expiredMessagesReceiptsStatement(env, now),
      expiredMessagesReceiptsStatement(env, now + 1_000),
    ]);

    const { body } = await status(a.accessToken, [second.id]);
    expect(body.statuses).toEqual([{ id: second.id, status: "delivered" }]);
  });
});

function receiptFrames(client: WsClient, messageId: string) {
  return client.messages.filter(
    (frame) => frame.type === "receipt" && frame.data.messageId === messageId,
  );
}

async function waitForReceipt(
  client: WsClient,
  messageId: string,
  timeoutMs = 2_000,
): Promise<WsClient["messages"][number]> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = receiptFrames(client, messageId);
    if (found.length > 0) return found[0];
    await sleep(10);
  }
  throw new Error(
    `timed out waiting for receipt ${messageId}; got ${client.messages
      .map((frame) => frame.type)
      .join(",")}`,
  );
}

async function runScheduled(): Promise<void> {
  await worker.scheduled!({} as ScheduledController, env, {} as ExecutionContext);
}

describe("expired receipt push", () => {
  it("pushes expired to the sender from scheduled(), exactly once", async () => {
    const { a, b } = await acceptedPair(0x83, 0x84);
    const message = await sendMessage(a, b.address);
    await env.DB.prepare(
      "UPDATE messages SET expire_at = ? WHERE sender = ? AND id = ?",
    )
      .bind(Date.now() - 1_000, a.address, message.id)
      .run();

    const client = await connectWs("203.0.113.230");
    try {
      await authenticate(client, a.accessToken);

      await runScheduled();
      const frame = await waitForReceipt(client, message.id);
      expect(frame.data).toEqual({
        messageId: message.id,
        status: "expired",
      });
      await sleep(100);
      expect(receiptFrames(client, message.id)).toHaveLength(1);

      // 第二轮 Cron：消息行已删、账本已是终态，不重复推。
      await runScheduled();
      await sleep(150);
      expect(receiptFrames(client, message.id)).toHaveLength(1);

      const { body } = await status(a.accessToken, [message.id]);
      expect(body.statuses).toEqual([
        { id: message.id, status: "expired" },
      ]);
    } finally {
      client.close();
    }
  });

  it("pushes expired for a pending request swept by scheduled()", async () => {
    const a = await login(0x85);
    const b = await login(0x86);
    const pending = await sendMessage(a, b.address);
    // 消息 TTL 仍是 7 天，只有请求过期——覆盖 expiredRequestsReceiptsStatement 的 Cron 路径。
    await env.DB.prepare(
      "UPDATE requests SET expires_at = ? WHERE from_address = ? AND to_address = ?",
    )
      .bind(Date.now() - 1_000, a.address, b.address)
      .run();

    const client = await connectWs("203.0.113.235");
    try {
      await authenticate(client, a.accessToken);

      await runScheduled();
      const frame = await waitForReceipt(client, pending.id);
      expect(frame.data).toEqual({
        messageId: pending.id,
        status: "expired",
      });
      await sleep(100);
      expect(receiptFrames(client, pending.id)).toHaveLength(1);

      const { body } = await status(a.accessToken, [pending.id]);
      expect(body.statuses).toEqual([
        { id: pending.id, status: "expired" },
      ]);

      // 请求行与消息行已在同轮删除；第二轮不重复推。
      await runScheduled();
      await sleep(150);
      expect(receiptFrames(client, pending.id)).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it("pushes expired when a pending request expires lazily", async () => {
    const a = await login(0x88);
    const b = await login(0x89);
    const pending = await sendMessage(a, b.address);
    await env.DB.prepare(
      "UPDATE requests SET expires_at = ? WHERE from_address = ? AND to_address = ?",
    )
      .bind(Date.now() - 1_000, a.address, b.address)
      .run();

    const client = await connectWs("203.0.113.231");
    try {
      await authenticate(client, a.accessToken);

      // reject 读到已过期请求 → expireRequest 后 404。
      const rejected = await post(
        `/v1/requests/${a.address}/reject`,
        {},
        b.accessToken,
      );
      expect(rejected.status).toBe(404);

      const frame = await waitForReceipt(client, pending.id);
      expect(frame.data).toEqual({
        messageId: pending.id,
        status: "expired",
      });

      const { body } = await status(a.accessToken, [pending.id]);
      expect(body.statuses).toEqual([
        { id: pending.id, status: "expired" },
      ]);

      const gone = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM messages WHERE sender = ? AND id = ?",
      )
        .bind(a.address, pending.id)
        .first<{ count: number }>();
      expect(gone?.count).toBe(0);
    } finally {
      client.close();
    }
  });

  it("groups expired pushes by sender, one frame per message", async () => {
    const a = await login(0x8c);
    const b = await login(0x8d);
    const c = await login(0x8e);

    const aFirst = await sendMessage(a, b.address);
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken)).status,
    ).toBe(200);
    const cFirst = await sendMessage(c, b.address);
    expect(
      (await post(`/v1/requests/${c.address}/accept`, {}, b.accessToken)).status,
    ).toBe(200);
    // 首条消息 accept 时已写 delivered 终态：过期也只删行，不推 expired。
    const aSecond = await sendMessage(a, b.address);
    const cSecond = await sendMessage(c, b.address);

    const now = Date.now();
    const expired: Array<[Account, { id: string }]> = [
      [a, aFirst],
      [a, aSecond],
      [c, cFirst],
      [c, cSecond],
    ];
    await env.DB.batch(
      expired.map(([account, message]) =>
        env.DB.prepare(
          "UPDATE messages SET expire_at = ? WHERE sender = ? AND id = ?",
        ).bind(now - 1_000, account.address, message.id),
      ),
    );

    const aClient = await connectWs("203.0.113.232");
    const cClient = await connectWs("203.0.113.233");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(cClient, c.accessToken);

      await runScheduled();
      await waitForReceipt(aClient, aSecond.id);
      await waitForReceipt(cClient, cSecond.id);
      await sleep(100);

      // 每个发送方只收到自己的消息，条数一一对应（首条已 delivered，不推）。
      expect(
        aClient.messages
          .filter((frame) => frame.type === "receipt")
          .map((frame) => frame.data.messageId),
      ).toEqual([aSecond.id]);
      expect(
        cClient.messages
          .filter((frame) => frame.type === "receipt")
          .map((frame) => frame.data.messageId),
      ).toEqual([cSecond.id]);
    } finally {
      aClient.close();
      cClient.close();
    }
  });

  it("does not push or overwrite expired when a terminal status exists", async () => {
    const { a, b } = await acceptedPair(0x8f, 0x90);
    const second = await sendMessage(a, b.address);
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
         VALUES (?, ?, 'delivered', ?, ?)`,
      ).bind(a.address, second.id, now, now + RECEIPT_RETAIN_MS),
      env.DB.prepare(
        "UPDATE messages SET expire_at = ? WHERE sender = ? AND id = ?",
      ).bind(now - 1_000, a.address, second.id),
    ]);

    const client = await connectWs("203.0.113.234");
    try {
      await authenticate(client, a.accessToken);

      await runScheduled();
      await sleep(200);
      expect(receiptFrames(client, second.id)).toHaveLength(0);

      const { body } = await status(a.accessToken, [second.id]);
      expect(body.statuses).toEqual([
        { id: second.id, status: "delivered" },
      ]);
    } finally {
      client.close();
    }
  });
});
