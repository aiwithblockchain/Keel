/**
 * S1b 阶段 1-2 修复用例：连接规则与投递前校验。
 *
 * - 每地址最多 3 条连接，超出按最近 ping 关最旧（1001）；
 * - 90s 无 ping → 1001（alarm/维护扫描兜底）；
 * - 内存会话丢失（hibernation）后按 attachment 重建；
 * - access 超过 30s 宽限的连接不再投递：先 error{AUTH_FAILED} 再 4401；
 * - 顶号：已鉴权连接 4409；待鉴权连接用旧 token 完成 auth 也 4409（不发 error）。
 */
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { WS_HUB_NAME } from "../src/config";
import {
  authenticate,
  b64url,
  connectWs,
  login,
  sleep,
  waitForClose,
  waitForMessage,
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

function hubStub() {
  return env.MAILBOX.get(env.MAILBOX.idFromName(WS_HUB_NAME));
}

function event(to: string, seq: number) {
  return {
    id: b64url(crypto.getRandomValues(new Uint8Array(16))),
    serverSeq: seq,
    receivedAt: Date.now(),
    request: false,
    sender: "keel1qsender",
    to,
    envelope: b64url(new Uint8Array(8)),
  };
}

describe("connection limits", () => {
  it("closes the oldest connection when a 4th authenticates (1001, new one stays)", async () => {
    const a = await login(0x91);
    const clients = [] as Awaited<ReturnType<typeof connectWs>>[];
    try {
      for (let index = 0; index < 4; index += 1) {
        const client = await connectWs(`203.0.113.16${index}`);
        clients.push(client);
        await authenticate(client, a.accessToken);
      }

      const closed = await waitForClose(clients[0]!);
      expect(closed.code).toBe(1001);

      // 最新连接仍可用：ping → pong。
      clients[3]!.send({ v: 1, type: "ping", data: {} });
      await waitForMessage(clients[3]!, "pong");
    } finally {
      for (const client of clients) client.close();
    }
  });

  it("closes an idle connection after 90s without ping", async () => {
    const a = await login(0x92);
    const client = await connectWs("203.0.113.165");
    try {
      await authenticate(client, a.accessToken);
      await hubStub().runMaintenance(Date.now() + 95_000);
      const closed = await waitForClose(client);
      expect(closed.code).toBe(1001);
    } finally {
      client.close();
    }
  });

  it("rebuilds the session from the attachment after eviction", async () => {
    const a = await login(0x93);
    const client = await connectWs("203.0.113.166");
    try {
      await authenticate(client, a.accessToken);
      await hubStub().evictSessionsForTest();

      client.send({ v: 1, type: "ping", data: {} });
      await waitForMessage(client, "pong");

      const delivered = event(a.address, 1);
      await hubStub().deliverMessage(a.address, delivered);
      const frame = await waitForMessage(client, "message");
      expect(frame.data.messageId).toBe(delivered.id);
    } finally {
      client.close();
    }
  });
});

describe("delivery checks", () => {
  it("does not deliver to a connection past the access grace window (error then 4401)", async () => {
    const a = await login(0x94);
    const client = await connectWs("203.0.113.167");
    try {
      await authenticate(client, a.accessToken);
      await runInDurableObject(hubStub(), async (_instance, state) => {
        for (const ws of state.getWebSockets()) {
          const attachment = ws.deserializeAttachment() as
            | { address?: string; accessExpiresAt?: number }
            | null;
          if (attachment?.address === a.address) {
            attachment.accessExpiresAt = Date.now() - 31_000;
            ws.serializeAttachment(attachment);
          }
        }
      });

      await hubStub().deliverMessage(a.address, event(a.address, 1));

      const closed = await waitForClose(client);
      expect(closed.code).toBe(4401);
      const error = client.messages.find((frame) => frame.type === "error");
      expect(error?.data.code).toBe("AUTH_FAILED");
      expect(client.messages.some((frame) => frame.type === "message")).toBe(
        false,
      );
    } finally {
      client.close();
    }
  });

  it("kicks authenticated and pending sockets carrying a replaced token (4409)", async () => {
    const first = await login(0x95);
    const live = await connectWs("203.0.113.168");
    const pending = await connectWs("203.0.113.169");
    try {
      await authenticate(live, first.accessToken);

      // 同私钥再次登录（等价另一台设备顶号）。
      const second = await login(0x95);
      expect(second.address).toBe(first.address);

      const liveClosed = await waitForClose(live);
      expect(liveClosed.code).toBe(4409);

      pending.send({
        v: 1,
        type: "auth",
        data: { accessToken: first.accessToken },
      });
      const pendingClosed = await waitForClose(pending);
      expect(pendingClosed.code).toBe(4409);
      expect(pending.messages.filter((f) => f.type === "error")).toHaveLength(0);

      // 新 token 可正常鉴权。
      const fresh = await connectWs("203.0.113.170");
      try {
        await authenticate(fresh, second.accessToken);
        await sleep(20);
      } finally {
        fresh.close();
      }
    } finally {
      live.close();
      pending.close();
    }
  });
});
