/**
 * request / relation 推送（S1b 阶段 2，契约 §9）。
 *
 * - `request` 只发请求接收方（pending 列表所有者）；
 * - `relation` 只发操作方，绝不发被拉黑方。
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
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
  ]);
});

describe("WS request and relation pushes", () => {
  it("pushes message + request{created} only to the request recipient", async () => {
    const a = await login(0x47);
    const b = await login(0x48);

    const bClient = await connectWs("203.0.113.84");
    const aClient = await connectWs("203.0.113.85");
    try {
      await authenticate(bClient, b.accessToken);
      await authenticate(aClient, a.accessToken);

      const sent = await sendMessage(a, b.address);

      const messageFrame = await waitForMessage(bClient, "message");
      expect(messageFrame.data.messageId).toBe(sent.id);
      expect(messageFrame.data.envelope).toBe(sent.envelope);
      expect(messageFrame.data.serverSeq).toBeTypeOf("number");

      const requestFrame = await waitForMessage(bClient, "request");
      expect(requestFrame.data).toEqual({
        change: "created",
        pendingCount: 1,
      });

      await sleep(100);
      expect(aClient.messages.some((frame) => frame.type === "request")).toBe(
        false,
      );
    } finally {
      bClient.close();
      aClient.close();
    }
  });

  it("pushes relation{blocked} to the operator only, never to the blocked peer", async () => {
    const a = await login(0x49);
    const b = await login(0x4a);

    const bClient = await connectWs("203.0.113.86");
    const aClient = await connectWs("203.0.113.87");
    try {
      await authenticate(bClient, b.accessToken);
      await authenticate(aClient, a.accessToken);

      const blocked = await post(
        `/v1/block/${a.address}`,
        {},
        b.accessToken,
      );
      expect(blocked.status).toBe(200);

      const relationFrame = await waitForMessage(bClient, "relation");
      expect(relationFrame.data).toEqual({
        change: "blocked",
        blockedCount: 1,
      });

      await sleep(150);
      expect(aClient.messages.some((frame) => frame.type === "relation")).toBe(
        false,
      );
    } finally {
      bClient.close();
      aClient.close();
    }
  });
});
