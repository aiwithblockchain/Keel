/**
 * WS 首帧鉴权状态机用例（契约 §9，S1b 阶段 1）。
 *
 * 用注入依赖直接驱动 `WsSession`，不经过网络/DO；覆盖错误帧顺序与关闭码。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WsSession,
  type WsAuthContext,
  type WsPostAuthFailure,
  type WsSessionDeps,
} from "../src/ws-session";

interface SentFrame {
  v: number;
  type: string;
  data: Record<string, unknown>;
}

interface HarnessOptions {
  auth?: WsAuthContext | null;
  accessExpiresAt?: number;
  postAuth?: (auth: WsAuthContext) => Promise<WsPostAuthFailure | null>;
  requestId?: string;
  now?: () => number;
  resolveThrows?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const sent: SentFrame[] = [];
  const closes: Array<{ code: number; reason?: string }> = [];
  let ackIds: string[] | null = null;
  let resumeArgs: { afterSeq: number; limit: number } | null = null;

  const successAuth: WsAuthContext = {
    address: "keel1qtestaddress",
    accessExpiresAt: options.accessExpiresAt ?? Date.now() + 60_000,
    issuedAt: Date.now() - 1_000,
  };
  const deps: WsSessionDeps = {
    sendText: (text) => {
      sent.push(JSON.parse(text) as SentFrame);
    },
    close: (code, reason) => {
      closes.push({ code, reason });
    },
    resolveAccessToken: async () => {
      if (options.resolveThrows === true) throw new Error("d1 down");
      return options.auth === undefined ? successAuth : options.auth;
    },
    checkPostAuth: options.postAuth ?? (async () => null),
    onAck: async (ids) => {
      ackIds = ids;
    },
    onResume: async (afterSeq, limit) => {
      resumeArgs = { afterSeq, limit };
    },
    requestId: options.requestId,
    now: options.now,
  };

  return {
    deps,
    sent,
    closes,
    successAuth,
    ackIds: () => ackIds,
    resumeArgs: () => resumeArgs,
  };
}

function authFrame(token = "test-access-token"): string {
  return JSON.stringify({ v: 1, type: "auth", data: { accessToken: token } });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("WS first-frame auth", () => {
  it("answers auth_ok with accessExpiresAt and echoes nothing else", async () => {
    const { deps, sent, closes } = harness();
    const session = new WsSession(deps);

    await session.handleText(authFrame());

    expect(session.phase).toBe("authenticated");
    expect(sent).toEqual([
      { v: 1, type: "auth_ok", data: { accessExpiresAt: expect.any(Number) } },
    ]);
    expect(JSON.stringify(sent)).not.toContain("test-access-token");
    expect(JSON.stringify(sent)).not.toContain("keel1qtestaddress");
    expect(closes).toHaveLength(0);
  });

  it("rejects a non-auth first frame with error{INVALID_INPUT} then 4400", async () => {
    const { deps, sent, closes } = harness();
    const session = new WsSession(deps);

    await session.handleText(JSON.stringify({ v: 1, type: "ping", data: {} }));

    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe("error");
    expect(sent[0]?.data.code).toBe("INVALID_INPUT");
    expect(closes).toEqual([{ code: 4400, reason: undefined }]);
  });

  it("rejects v != 1 with error{INVALID_INPUT} then 4400", async () => {
    const { deps, sent, closes } = harness();
    const session = new WsSession(deps);

    await session.handleText(
      JSON.stringify({ v: 2, type: "auth", data: { accessToken: "x" } }),
    );

    expect(sent[0]?.data.code).toBe("INVALID_INPUT");
    expect(closes[0]?.code).toBe(4400);
  });

  it("rejects an unknown type with error{INVALID_INPUT} then 4400", async () => {
    const { deps, sent, closes } = harness();
    const session = new WsSession(deps);

    await session.handleText(JSON.stringify({ v: 1, type: "hello", data: {} }));

    expect(sent[0]?.data.code).toBe("INVALID_INPUT");
    expect(closes[0]?.code).toBe(4400);
  });

  it("closes 4400 without an error frame for unparseable JSON", async () => {
    const { deps, sent, closes } = harness();
    const session = new WsSession(deps);

    await session.handleText("{not json");

    expect(sent).toHaveLength(0);
    expect(closes).toEqual([{ code: 4400, reason: undefined }]);
  });

  it("closes 4400 without an error frame for binary frames", () => {
    const { deps, sent, closes } = harness();
    const session = new WsSession(deps);

    session.handleBinary();

    expect(sent).toHaveLength(0);
    expect(closes).toEqual([{ code: 4400, reason: undefined }]);
  });

  it("rejects a failed token with error{AUTH_FAILED} then 4401", async () => {
    const { deps, sent, closes } = harness({ auth: null });
    const session = new WsSession(deps);

    await session.handleText(authFrame("bad-token"));

    expect(sent[0]?.data.code).toBe("AUTH_FAILED");
    expect(closes[0]?.code).toBe(4401);
  });

  it("closes 4408 without an error frame after the 5s auth timeout", () => {
    vi.useFakeTimers();
    const { deps, sent, closes } = harness();
    const session = new WsSession(deps);
    session.start();

    vi.advanceTimersByTime(5_000);

    expect(sent).toHaveLength(0);
    expect(closes).toEqual([{ code: 4408, reason: undefined }]);
    expect(session.phase).toBe("closed");
  });

  it("clears the 5s timer when a frame arrives, even if token resolution is slow", async () => {
    vi.useFakeTimers();
    const h = harness();
    let resolveAuth!: (value: WsAuthContext | null) => void;
    h.deps.resolveAccessToken = () =>
      new Promise<WsAuthContext | null>((resolve) => {
        resolveAuth = resolve;
      });
    const session = new WsSession(h.deps);
    session.start();

    vi.advanceTimersByTime(4_000);
    const handling = session.handleText(authFrame());
    vi.advanceTimersByTime(60_000);
    expect(h.closes).toHaveLength(0);

    resolveAuth(h.successAuth);
    await handling;
    expect(h.sent[0]?.type).toBe("auth_ok");
  });

  it("maps a D1/internal failure to error{INTERNAL} + 4500 (not AUTH_FAILED)", async () => {
    const { deps, sent, closes } = harness({ resolveThrows: true });
    const session = new WsSession(deps);

    await session.handleText(authFrame("any-token"));

    expect(sent[0]?.data.code).toBe("INTERNAL");
    expect(closes[0]?.code).toBe(4500);
  });

  it("closes 4409 without an error frame for replaced sessions", async () => {
    const { deps, sent, closes } = harness({
      postAuth: async () => ({
        code: "AUTH_FAILED",
        closeCode: 4409,
        sendError: false,
      }),
    });
    const session = new WsSession(deps);

    await session.handleText(authFrame());

    expect(sent).toHaveLength(0);
    expect(closes).toEqual([{ code: 4409, reason: undefined }]);
  });

  it("sends error{RATE_LIMITED} + 4429 with the same retryAfterMs in the reason", async () => {
    const retryAfterMs = 4321;
    const { deps, sent, closes } = harness({
      postAuth: async () => ({
        code: "RATE_LIMITED",
        retryAfterMs,
        closeCode: 4429,
      }),
    });
    const session = new WsSession(deps);

    await session.handleText(authFrame());

    expect(sent).toHaveLength(1);
    expect(sent[0]?.data).toEqual({
      code: "RATE_LIMITED",
      retryAfterMs,
    });
    expect(closes).toHaveLength(1);
    expect(closes[0]?.code).toBe(4429);
    const reason = closes[0]?.reason ?? "";
    expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(123);
    expect(JSON.parse(reason)).toEqual({ code: "RATE_LIMITED", retryAfterMs });
  });

  it("echoes the Worker request id in error frames", async () => {
    const { deps, sent } = harness({ auth: null, requestId: "req-ws-1" });
    const session = new WsSession(deps);

    await session.handleText(authFrame("bad"));

    expect(sent[0]?.data.requestId).toBe("req-ws-1");
  });
});

describe("WS authenticated frames", () => {
  async function authenticated(options: HarnessOptions = {}) {
    const h = harness(options);
    const session = new WsSession(h.deps);
    await session.handleText(authFrame());
    h.sent.length = 0;
    return { ...h, session };
  }

  it("answers ping with pong and ack/resume dispatch to handlers", async () => {
    const h = await authenticated();

    await h.session.handleText(JSON.stringify({ v: 1, type: "ping", data: {} }));
    expect(h.sent).toEqual([{ v: 1, type: "pong", data: {} }]);

    await h.session.handleText(
      JSON.stringify({ v: 1, type: "ack", data: { ids: ["id-1", "id-2"] } }),
    );
    expect(h.ackIds()).toEqual(["id-1", "id-2"]);

    await h.session.handleText(
      JSON.stringify({ v: 1, type: "resume", data: { afterSeq: 4 } }),
    );
    expect(h.resumeArgs()).toEqual({ afterSeq: 4, limit: 200 });

    await h.session.handleText(
      JSON.stringify({ v: 1, type: "resume", data: { afterSeq: 4, limit: 5000 } }),
    );
    expect(h.resumeArgs()).toEqual({ afterSeq: 4, limit: 200 });
  });

  it("rejects a second auth frame with error{INVALID_INPUT} then 4400", async () => {
    const h = await authenticated();

    await h.session.handleText(authFrame());

    expect(h.sent[0]?.data.code).toBe("INVALID_INPUT");
    expect(h.closes[0]?.code).toBe(4400);
  });

  it("ignores unknown frame and data fields (forward compatible)", async () => {
    const h = await authenticated();

    await h.session.handleText(
      JSON.stringify({
        v: 1,
        type: "ping",
        extra: true,
        data: { unknownField: 1 },
      }),
    );

    expect(h.sent).toEqual([{ v: 1, type: "pong", data: {} }]);
  });

  it("closes 4401 after the access expiry grace window", async () => {
    let now = 1_000;
    const h = await authenticated({
      accessExpiresAt: 2_000,
      now: () => now,
    });

    now = 2_000 + 30_001;
    await h.session.handleText(JSON.stringify({ v: 1, type: "ping", data: {} }));

    expect(h.sent.some((frame) => frame.type === "pong")).toBe(false);
    expect(h.sent[0]?.data.code).toBe("AUTH_FAILED");
    expect(h.closes[0]?.code).toBe(4401);
  });
});
