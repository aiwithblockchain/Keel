import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import {
  FROZEN_ERROR_CODES,
  STATUS_TO_ERROR_CODE,
} from "../src/errors";
import { ApiError, mailboxFull } from "../src/errors";
import {
  DEFAULT_MESSAGE_TTL_SECONDS,
  DEFAULT_REQUEST_TTL_SECONDS,
  MAX_MESSAGE_TTL_SECONDS,
  messageTtlSeconds,
  requestTtlSeconds,
} from "../src/config";
import { sha256Hex } from "../src/tokens";

const BASE = "https://keel.test";
const ACCESS_TOKEN = "test-access-token";
const BEARER = { authorization: `Bearer ${ACCESS_TOKEN}` };
// 固定向量地址（priv=0x11*32）。
const TEST_ADDRESS =
  "keel1qyp57d2mmjmuczhh9rhnen4ev9weq6ztkkev5hu9n2c0pdcyqav8r2sa824vn";
// 另一个合法但未注册的地址（priv=0x22*32）。
const UNKNOWN_ADDRESS =
  "keel1qypyvmtletjk8ewtpxsdrpctkkqrgjqyv9u8ng2ff88jy2zlrwhr7fcen4mdr";

interface ErrorBody {
  error: {
    code: string;
    message?: string;
    retryAfterMs?: number;
    requestId?: string;
  };
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, init);
}

async function readError(response: Response): Promise<ErrorBody> {
  return (await response.json()) as ErrorBody;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing (see vitest.config.ts)");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  // 受保护路由的桩测试需要一个真实可校验的 access token。
  await env.DB.prepare(
    "INSERT INTO access_tokens (token_hash, address, issued_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(
      await sha256Hex(ACCESS_TOKEN),
      TEST_ADDRESS,
      Date.now(),
      Date.now() + 60 * 60 * 1000,
    )
    .run();
});

describe("error code table matches the frozen contract (S0a §2)", () => {
  // 冻结稿 §2 字面值；新增码必须先改契约。
  const FROZEN_FROM_CONTRACT = [
    "invalid_request",
    "unauthorized",
    "forbidden",
    "membership_required",
    "not_found",
    "method_not_allowed",
    "conflict",
    "payload_too_large",
    "upgrade_required",
    "rate_limited",
    "mailbox_full",
    "internal",
    "unavailable",
  ];

  it("FROZEN_ERROR_CODES equals the contract list", () => {
    expect([...FROZEN_ERROR_CODES].sort()).toEqual([...FROZEN_FROM_CONTRACT].sort());
  });

  it("maps only frozen codes and has no 501 stub", () => {
    // 冻结稿 §2 码表之外不得出现任何临时码（如桩阶段 501 `not_implemented`）。
    for (const code of Object.values(STATUS_TO_ERROR_CODE)) {
      expect(FROZEN_ERROR_CODES).toContain(code);
    }
    expect(STATUS_TO_ERROR_CODE[501]).toBeUndefined();
  });
});

describe("protected routes require Authorization: Bearer (S0a §1)", () => {
  const protectedRoutes: ReadonlyArray<readonly [string, string]> = [
    ["GET", "/v1/directory/keel1qexample"],
    ["POST", "/v1/messages"],
    ["GET", "/v1/ws"],
    ["POST", "/v1/ack"],
    ["GET", "/v1/requests"],
    ["POST", "/v1/requests/keel1qpeer/accept"],
    ["POST", "/v1/requests/keel1qpeer/reject"],
    ["POST", "/v1/block/keel1qpeer"],
    ["DELETE", "/v1/block/keel1qpeer"],
    ["GET", "/v1/block"],
  ];

  it.each(protectedRoutes)("%s %s without token returns 401", async (method, path) => {
    const response = await call(path, { method });
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");

    const body = await readError(response);
    expect(body.error.code).toBe("unauthorized");
    expect(body.error.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(response.headers.get("x-request-id")).toBe(body.error.requestId);
  });

  it("rejects malformed Authorization header", async () => {
    const response = await call("/v1/ack", {
      method: "POST",
      headers: { authorization: "Token not-bearer" },
    });
    expect(response.status).toBe(401);
    expect((await readError(response)).error.code).toBe("unauthorized");
  });
});

describe("POST /v1/auth/challenge (S0a §1/§5)", () => {
  it("issues a 32-byte challenge bound to pk", async () => {
    const pk = new Uint8Array(33);
    pk[0] = 0x02;
    pk.fill(0x11, 1);

    const response = await call("/v1/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pk: base64Url(pk) }),
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      challengeId: string;
      challenge: string;
      expiresAt: number;
      purpose: string;
    };
    expect(body.purpose).toBe("login");
    expect(body.challengeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.expiresAt).toBeGreaterThan(Date.now());

    const row = await env.DB.prepare(
      "SELECT pk, purpose FROM challenges WHERE challenge_id = ?",
    )
      .bind(body.challengeId)
      .first<{ pk: string; purpose: string }>();
    expect(row?.purpose).toBe("login");
    expect(row?.pk).toBe(base64Url(pk));
  });

  it("rejects a non-33-byte pk with 400 invalid_request", async () => {
    const response = await call("/v1/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pk: base64Url(new Uint8Array(32)) }),
    });
    expect(response.status).toBe(400);
    expect((await readError(response)).error.code).toBe("invalid_request");
  });

  it("rejects invalid JSON with 400 invalid_request", async () => {
    const response = await call("/v1/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(response.status).toBe(400);
    expect((await readError(response)).error.code).toBe("invalid_request");
  });

  it("rejects a non-JSON content-type with 400 invalid_request", async () => {
    const response = await call("/v1/auth/challenge", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "pk=x",
    });
    expect(response.status).toBe(400);
    expect((await readError(response)).error.code).toBe("invalid_request");
  });

  it("rejects unknown fields with 400 invalid_request", async () => {
    const pk = new Uint8Array(33);
    pk[0] = 0x02;
    const response = await call("/v1/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pk: base64Url(pk), address: "keel1sneaky" }),
    });
    expect(response.status).toBe(400);
    expect((await readError(response)).error.code).toBe("invalid_request");
  });

  it("lazily deletes expired unconsumed challenges when issuing a new one", async () => {
    const expiredId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO challenges (challenge_id, pk, purpose, issued_at, expires_at) VALUES (?, ?, 'login', ?, ?)",
    )
      .bind(expiredId, "expired", Date.now() - 10_000, Date.now() - 1)
      .run();

    const pk = new Uint8Array(33);
    pk[0] = 0x02;
    const response = await call("/v1/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pk: base64Url(pk) }),
    });
    expect(response.status).toBe(200);

    const row = await env.DB.prepare(
      "SELECT challenge_id FROM challenges WHERE challenge_id = ?",
    )
      .bind(expiredId)
      .first();
    expect(row).toBeNull();
  });
});

describe("GET /v1/directory/{addr} (S0a §1)", () => {
  it("returns exists:true and suites:[1] for a registered address", async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO accounts (address, display_name, avatar_key, updated_at) VALUES (?, NULL, NULL, ?)",
    )
      .bind(TEST_ADDRESS, Date.now())
      .run();

    const response = await call(`/v1/directory/${TEST_ADDRESS}`, {
      headers: BEARER,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      address: TEST_ADDRESS,
      exists: true,
      suites: [1],
    });
  });

  it("returns exists:false and suites:[] for an unknown valid address (still 200)", async () => {
    const response = await call(`/v1/directory/${UNKNOWN_ADDRESS}`, {
      headers: BEARER,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      address: UNKNOWN_ADDRESS,
      exists: false,
      suites: [],
    });
  });
});

describe("WebSocket entry (S0a §1, S0b pending)", () => {
  it("requires access token before upgrade check", async () => {
    const response = await call("/v1/ws", { method: "GET" });
    expect(response.status).toBe(401);
  });

  it("returns 426 when upgraded without Upgrade: websocket", async () => {
    const response = await call("/v1/ws", { method: "GET", headers: BEARER });
    expect(response.status).toBe(426);
    expect((await readError(response)).error.code).toBe("upgrade_required");
  });

  it("accepts the upgrade as an S1 handshake stub (101, closes 1013)", async () => {
    const response = await call("/v1/ws", {
      method: "GET",
      headers: { ...BEARER, upgrade: "websocket" },
    });
    expect(response.status).toBe(101);

    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    socket!.accept();

    const closeCode = await new Promise<number>((resolve) => {
      socket!.addEventListener("close", (event) => {
        resolve((event as CloseEvent).code);
      });
    });
    expect(closeCode).toBe(1013);
  });
});

describe("routing errors: unified error body", () => {
  it("GET /v1/unknown returns 404 with X-Request-Id", async () => {
    const response = await call("/v1/unknown", { method: "GET" });
    expect(response.status).toBe(404);

    const body = await readError(response);
    expect(body.error.code).toBe("not_found");
    expect(body.error.requestId).toBeTypeOf("string");
    expect(response.headers.get("x-request-id")).toBe(body.error.requestId);
  });

  it("GET /v1/messages returns 405 with Allow: POST and X-Request-Id", async () => {
    const response = await call("/v1/messages", { method: "GET" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");

    const body = await readError(response);
    expect(body.error.code).toBe("method_not_allowed");
    expect(response.headers.get("x-request-id")).toBe(body.error.requestId);
  });

  it("unknown path under a known prefix returns 404, not 405", async () => {
    const response = await call("/v1/block/has/extra/segments", { method: "PUT" });
    expect(response.status).toBe(404);
    expect((await readError(response)).error.code).toBe("not_found");
  });
});

describe("429 error shape (S0a §2)", () => {
  it("includes Retry-After seconds and retryAfterMs", async () => {
    const response = new ApiError({
      status: 429,
      code: "rate_limited",
      message: "Too many requests",
      retryAfterMs: 30_000,
    }).toResponse();

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");

    const body = (await response.json()) as ErrorBody;
    expect(body).toEqual({
      error: {
        code: "rate_limited",
        message: "Too many requests",
        retryAfterMs: 30_000,
      },
    });
  });

  it("mailbox_full is a 429 with Retry-After at least 60 seconds", async () => {
    const defaultResponse = mailboxFull().toResponse();
    expect(defaultResponse.status).toBe(429);
    expect(defaultResponse.headers.get("retry-after")).toBe("60");

    const clamped = mailboxFull(2_500).toResponse();
    expect(clamped.headers.get("retry-after")).toBe("60");
    expect(((await clamped.json()) as ErrorBody).error.code).toBe("mailbox_full");
  });
});

describe("development TTL overrides (S0a §3.5)", () => {
  it("message and request TTLs are independent", () => {
    expect(DEFAULT_MESSAGE_TTL_SECONDS).toBe(MAX_MESSAGE_TTL_SECONDS);
    expect(DEFAULT_REQUEST_TTL_SECONDS).toBe(MAX_MESSAGE_TTL_SECONDS);

    expect(messageTtlSeconds({ DEV_MESSAGE_TTL_SECONDS: "120" })).toBe(120);
    expect(requestTtlSeconds({ DEV_REQUEST_TTL_SECONDS: "300" })).toBe(300);
    expect(
      messageTtlSeconds({ DEV_MESSAGE_TTL_SECONDS: "120" }),
    ).not.toBe(requestTtlSeconds({ DEV_REQUEST_TTL_SECONDS: "300" }));
  });

  it("clamps overrides to the 7-day platform cap", () => {
    expect(
      messageTtlSeconds({ DEV_MESSAGE_TTL_SECONDS: String(MAX_MESSAGE_TTL_SECONDS * 2) }),
    ).toBe(MAX_MESSAGE_TTL_SECONDS);
    expect(requestTtlSeconds({ DEV_REQUEST_TTL_SECONDS: "0" })).toBe(
      DEFAULT_REQUEST_TTL_SECONDS,
    );
  });
});

describe("bindings: D1 and Durable Objects", () => {
  it("D1 binding answers SELECT 1", async () => {
    const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    expect(row?.ok).toBe(1);
  });

  it("Mailbox Durable Object can be constructed and answer RPC", async () => {
    const id = env.MAILBOX.idFromName("smoke-test-mailbox");
    const stub = env.MAILBOX.get(id);
    await expect(stub.ping()).resolves.toBe("pong");
    await expect(
      stub.notify({
        id: "smoke-message-id",
        serverSeq: 1,
        receivedAt: Date.now(),
        request: false,
      }),
    ).resolves.toEqual({ accepted: true });
  });
});
