/**
 * S1b 阶段 3：`resume{afterSeq,limit}` 分页与连接内有序投递（契约 §9/§10）。
 *
 * - 只回放 `message` 帧，过滤 acked/过期，按 `serverSeq` 升序；
 * - 每批 ≤limit 或 512 KiB，`resume_done.lastSeq = next_seq - 1`；
 * - `afterSeq` 不小于上界 → done{上界,false}；
 * - 实时帧按序投递：缺口先缓冲、补齐后按序补发，缓冲溢出 1013。
 */
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { WS_HUB_NAME } from "../src/config";
import {
  authenticate,
  b64url,
  connectWs,
  login,
  post,
  sendMessage,
  sleep,
  waitForClose,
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

interface Frame {
  type: string;
  data: Record<string, unknown>;
}

function hubStub() {
  return env.MAILBOX.get(env.MAILBOX.idFromName(WS_HUB_NAME));
}

async function waitForFrames(
  client: WsClient,
  type: string,
  count: number,
  timeoutMs = 2_000,
): Promise<Frame[]> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const frames = client.messages.filter((frame) => frame.type === type);
    if (frames.length >= count) return frames;
    await sleep(10);
  }
  throw new Error(
    `timed out waiting for ${count} ${type}; got ${client.messages
      .map((frame) => frame.type)
      .join(",")}`,
  );
}

function seqs(client: WsClient): number[] {
  return client.messages
    .filter((frame) => frame.type === "message")
    .map((frame) => frame.data.serverSeq as number);
}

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

describe("resume pagination", () => {
  it("pages ascending by serverSeq and reports next_seq - 1 with hasMore", async () => {
    const { a, b } = await acceptedPair(0x81, 0x82);
    for (let index = 0; index < 5; index += 1) {
      await sendMessage(a, b.address);
    }

    const client = await connectWs("203.0.113.151");
    try {
      await authenticate(client, b.accessToken);

      client.send({ v: 1, type: "resume", data: { afterSeq: 0, limit: 2 } });
      await waitForFrames(client, "resume_done", 1);
      expect(seqs(client)).toEqual([1, 2]);
      expect(client.messages.find((f) => f.type === "resume_done")!.data).toEqual(
        { lastSeq: 6, hasMore: true },
      );

      client.send({ v: 1, type: "resume", data: { afterSeq: 2, limit: 2 } });
      await waitForFrames(client, "resume_done", 2);
      expect(seqs(client)).toEqual([1, 2, 3, 4]);
      expect(
        client.messages.filter((f) => f.type === "resume_done")[1]!.data,
      ).toEqual({ lastSeq: 6, hasMore: true });

      client.send({ v: 1, type: "resume", data: { afterSeq: 4, limit: 2 } });
      await waitForFrames(client, "resume_done", 3);
      expect(seqs(client)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(
        client.messages.filter((f) => f.type === "resume_done")[2]!.data,
      ).toEqual({ lastSeq: 6, hasMore: false });

      const firstFrame = client.messages.find((f) => f.type === "message")!;
      expect(firstFrame.data.envelope).toBeTypeOf("string");
      expect(firstFrame.data.receivedAt).toBeTypeOf("number");
    } finally {
      client.close();
    }
  });

  it("skips acked messages and answers afterSeq beyond the upper bound with done", async () => {
    const { a, b } = await acceptedPair(0x83, 0x84);
    const second = await sendMessage(a, b.address);
    await sendMessage(a, b.address);

    const ack = await post("/v1/ack", { ids: [second.id] }, b.accessToken);
    expect(ack.status).toBe(200);

    const client = await connectWs("203.0.113.152");
    try {
      await authenticate(client, b.accessToken);

      client.send({ v: 1, type: "resume", data: { afterSeq: 0 } });
      await waitForFrames(client, "resume_done", 1);
      expect(seqs(client)).toEqual([1, 3]);

      client.send({
        v: 1,
        type: "resume",
        data: { afterSeq: 999, limit: 5 },
      });
      await waitForFrames(client, "resume_done", 2);
      expect(seqs(client)).toEqual([1, 3]);
      expect(
        client.messages.filter((f) => f.type === "resume_done")[1]!.data,
      ).toEqual({ lastSeq: 3, hasMore: false });
    } finally {
      client.close();
    }
  });

  it(
    "stops a batch at the 512 KiB cap without including the next row",
    async () => {
      const { a, b } = await acceptedPair(0x85, 0x86);
      const ct = new Uint8Array(16_000).fill(0x11);
      for (let index = 0; index < 40; index += 1) {
        await sendMessage(a, b.address, { ct });
      }

      const client = await connectWs("203.0.113.153");
      try {
        await authenticate(client, b.accessToken);
        client.send({ v: 1, type: "resume", data: { afterSeq: 0 } });
        await waitForFrames(client, "resume_done", 1);

        const frames = client.messages.filter((f) => f.type === "message");
        const bytes = frames.reduce(
          (total, frame) => total + String(frame.data.envelope).length,
          0,
        );
        expect(frames.length).toBeGreaterThan(0);
        expect(frames.length).toBeLessThan(41);
        expect(bytes).toBeGreaterThan(512 * 1024 - 30_000);
        expect(bytes).toBeLessThanOrEqual(512 * 1024);
        expect(
          client.messages.find((f) => f.type === "resume_done")!.data,
        ).toEqual({ lastSeq: 41, hasMore: true });
      } finally {
        client.close();
      }
    },
    30_000,
  );
  it("resumes after a simulated hibernation (session rebuilt from attachment)", async () => {
    const { a, b } = await acceptedPair(0x89, 0x8a);
    await sendMessage(a, b.address);

    const client = await connectWs("203.0.113.156");
    try {
      await authenticate(client, b.accessToken);
      await hubStub().evictSessionsForTest();

      client.send({ v: 1, type: "resume", data: { afterSeq: 0 } });
      await waitForFrames(client, "resume_done", 1);
      expect(seqs(client)).toEqual([1, 2]);
    } finally {
      client.close();
    }
  });
});

describe("live ordering", () => {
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

  async function setSentSeq(address: string, seq: number) {
    await runInDurableObject(hubStub(), async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as
          | { address?: string; sentSeq?: number }
          | null;
        if (attachment?.address === address) {
          attachment.sentSeq = seq;
          ws.serializeAttachment(attachment);
        }
      }
    });
  }

  it("buffers out-of-order live frames and flushes them in serverSeq order", async () => {
    const b = await login(0x87);
    const client = await connectWs("203.0.113.154");
    try {
      await authenticate(client, b.accessToken);
      await setSentSeq(b.address, 3);

      const hub = hubStub();
      await hub.deliverMessage(b.address, event(b.address, 5));
      await sleep(80);
      expect(seqs(client)).toEqual([]);

      await hub.deliverMessage(b.address, event(b.address, 4));
      await waitForFrames(client, "message", 2);
      expect(seqs(client)).toEqual([4, 5]);
    } finally {
      client.close();
    }
  });

  it("closes 1013 when the out-of-order buffer overflows", async () => {
    const b = await login(0x88);
    const client = await connectWs("203.0.113.155");
    try {
      await authenticate(client, b.accessToken);
      await setSentSeq(b.address, 100);

      const hub = hubStub();
      for (let seq = 200; seq <= 456; seq += 1) {
        await hub.deliverMessage(b.address, event(b.address, seq));
      }

      const closed = await waitForClose(client);
      expect(closed.code).toBe(1013);
    } finally {
      client.close();
    }
  });

  it("fails closed on a send error: 1013, buffer cleared, sentSeq not advanced", async () => {
    const attachment: Record<string, unknown> = {
      connId: "conn-send-fail",
      ip: "203.0.113.157",
      connectedAt: Date.now(),
      lastPing: Date.now(),
      pendingAuth: false,
      address: "keel1qsendfail",
      accessExpiresAt: Date.now() + 60_000,
      issuedAt: Date.now(),
    };
    const closes: number[] = [];
    const ws = {
      send(): void {
        throw new Error("send failed");
      },
      serializeAttachment(): void {},
      deserializeAttachment(): unknown {
        return attachment;
      },
      close(code: number): void {
        closes.push(code);
      },
    };

    await runInDurableObject(hubStub(), async (instance) => {
      const hub = instance as unknown as {
        sendOrdered(
          socket: object,
          attachment: Record<string, unknown>,
          seq: number,
          text: string,
        ): void;
        runtimeFor(socket: object): { buffer: Map<number, string> };
      };

      // 首帧（sentSeq 未定）发送失败：关闭且不推进 sentSeq。
      hub.sendOrdered(ws, attachment, 1, "t1");
      expect(closes).toEqual([1013]);
      expect(attachment.sentSeq).toBeUndefined();

      // drainBuffer 发送失败：seq=2 直发成功，缓冲中的 seq=3 失败后同样关闭。
      const runtime = hub.runtimeFor(ws);
      runtime.buffer.set(3, "t3");
      let sent = false;
      ws.send = () => {
        if (!sent) {
          sent = true;
          return;
        }
        throw new Error("send failed");
      };
      hub.sendOrdered(ws, attachment, 2, "t2");
      expect(closes).toEqual([1013, 1013]);
      expect(attachment.sentSeq).toBe(2);
      expect(runtime.buffer.size).toBe(0);
    });
  });

  it("closes a real connection whose live send throws, and resume recovers the frame", async () => {
    const { a, b } = await acceptedPair(0x8b, 0x8c);
    // 断线期间已有的两帧（seq 1、2）；seq 2 的实时推送在下面被强制发送失败。
    await sendMessage(a, b.address);

    const client = await connectWs("203.0.113.159");
    try {
      await authenticate(client, b.accessToken);
      let patched = false;
      await runInDurableObject(hubStub(), async (instance, state) => {
        for (const ws of state.getWebSockets()) {
          const attachment = ws.deserializeAttachment() as {
            address?: string;
          } | null;
          if (attachment?.address !== b.address) continue;
          const failing = (): never => {
            throw new Error("send failed");
          };
          try {
            ws.send = failing;
          } catch {
            Object.defineProperty(ws, "send", { value: failing });
          }
          patched = true;
        }
        // 同一 DO 调用内触发实时投递，确保用的就是被替换过 send 的连接对象。
        await (instance as unknown as {
          deliverMessage(address: string, event: unknown): Promise<void>;
        }).deliverMessage(b.address, event(b.address, 2));
      });
      expect(patched).toBe(true);

      const closed = await waitForClose(client);
      expect(closed.code).toBe(1013);
    } finally {
      client.close();
    }

    // 断线重连后靠 resume 幂等补齐，不产生静默缺口。
    const resumed = await connectWs("203.0.113.158");
    try {
      await authenticate(resumed, b.accessToken);
      resumed.send({ v: 1, type: "resume", data: { afterSeq: 0 } });
      await waitForFrames(resumed, "resume_done", 1);
      expect(seqs(resumed)).toEqual([1, 2]);
    } finally {
      resumed.close();
    }
  });

  it("flushes live frames delivered during resume without loss or duplicates", async () => {
    const { a, b } = await acceptedPair(0x8b, 0x8c);
    await sendMessage(a, b.address);
    await sendMessage(a, b.address);

    const client = await connectWs("203.0.113.157");
    try {
      await authenticate(client, b.accessToken);
      client.send({ v: 1, type: "resume", data: { afterSeq: 0 } });
      // 与 resume 的 D1 回放并发投递 seq=4（上界 3 + 1）。
      void hubStub()
        .deliverMessage(b.address, event(b.address, 4))
        .catch(() => {
          // best-effort。
        });

      await waitForFrames(client, "resume_done", 1);
      await waitForFrames(client, "message", 4);
      expect([...seqs(client)].sort((left, right) => left - right)).toEqual([
        1, 2, 3, 4,
      ]);
    } finally {
      client.close();
    }
  });
});
