import { secp256k1 } from "@noble/curves/secp256k1.js";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { deriveAddress } from "../src/address";
import { loginSigningBytes } from "../src/auth";
import { encodeBytes, encodeMap, encodeText, encodeUint } from "../src/cbor";
import { RELATIONS_RATE_LIMIT, UNBLOCK_COOLDOWN_MS } from "../src/config";
import type { Env } from "../src/config";
import { requestInsertStatement } from "../src/relationships";

const BASE = "https://keel.test";

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromB64url(text: string): Uint8Array {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

interface Account {
  priv: Uint8Array;
  pk: Uint8Array;
  address: string;
  accessToken: string;
}

async function login(seed: number): Promise<Account> {
  const priv = new Uint8Array(32).fill(seed);
  const pk = secp256k1.getPublicKey(priv, true);
  const address = deriveAddress(pk);

  const challengeResponse = await post("/v1/auth/challenge", { pk: b64url(pk) });
  expect(challengeResponse.status).toBe(200);
  const issued = (await challengeResponse.json()) as {
    challengeId: string;
    challenge: string;
    iat: number;
  };
  const sig = b64url(
    secp256k1.sign(
      loginSigningBytes({
        publicKey: pk,
        challenge: fromB64url(issued.challenge),
        iat: issued.iat,
      }),
      priv,
    ),
  );
  const verify = await post("/v1/auth/verify", {
    challengeId: issued.challengeId,
    sig,
  });
  expect(verify.status).toBe(200);
  const tokens = (await verify.json()) as { accessToken: string };
  return { priv, pk, address, accessToken: tokens.accessToken };
}

async function post(
  path: string,
  body: unknown,
  token?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function get(path: string, token: string): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
}

async function del(path: string, token: string): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
}

function buildEnvelope(options: {
  from: string;
  to: string;
  id?: Uint8Array;
  ct?: Uint8Array;
  eph: Uint8Array;
}): string {
  const id = options.id ?? crypto.getRandomValues(new Uint8Array(16));
  return b64url(
    encodeMap([
      ["v", encodeUint(1)],
      ["suite", encodeUint(1)],
      ["kind", encodeUint(1)],
      ["from", encodeText(options.from)],
      ["to", encodeText(options.to)],
      ["id", encodeBytes(id)],
      ["ts", encodeUint(Date.now())],
      ["eph", encodeBytes(options.eph)],
      ["nonce", encodeBytes(new Uint8Array(24))],
      ["ct", encodeBytes(options.ct ?? new Uint8Array(64).fill(0xaa))],
    ]),
  );
}

async function send(
  sender: Account,
  to: string,
  options: { id?: Uint8Array; ct?: Uint8Array } = {},
): Promise<Response> {
  return post(
    "/v1/messages",
    {
      envelope: buildEnvelope({
        from: sender.address,
        to,
        eph: sender.pk,
        ...options,
      }),
    },
    sender.accessToken,
  );
}

async function body<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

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
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
  ]);
});

describe("message requests", () => {
  it("stores the first message as a request and lists it for the recipient", async () => {
    const a = await login(0x55);
    const b = await login(0x66);

    const response = await send(a, b.address);
    expect(response.status).toBe(202);
    const sent = await body<{ id: string; serverSeq: number }>(response);

    const request = await env.DB.prepare(
      "SELECT state, message_id, from_address, to_address FROM requests",
    ).first<{
      state: string;
      message_id: string;
      from_address: string;
      to_address: string;
    }>();
    expect(request?.state).toBe("requested");
    expect(request?.message_id).toBe(sent.id);
    expect(request?.from_address).toBe(a.address);
    expect(request?.to_address).toBe(b.address);

    const listed = await get("/v1/requests", b.accessToken);
    expect(listed.status).toBe(200);
    const list = await body<{
      requests: Array<{ peer: string; receivedAt: number; id: string }>;
    }>(listed);
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0]?.peer).toBe(a.address);
    expect(list.requests[0]?.id).toBe(sent.id);
    expect(list.requests[0]?.receivedAt).toBeTypeOf("number");
  });

  it("binds request rows only to messages addressed to the same recipient", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const c = await login(0x77);
    const now = Date.now();

    await env.DB.prepare(
      `INSERT INTO messages
         (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
       VALUES (?, 'shared-id', ?, 1, ?, ?, 1, 1, x'00')`,
    )
      .bind(a.address, c.address, now, now + 60_000)
      .run();

    const asEnv = { DB: env.DB } as unknown as Env;
    const wrongRecipient = await requestInsertStatement(
      asEnv,
      a.address,
      b.address,
      "shared-id",
      now,
      now + 60_000,
    ).run();
    expect(wrongRecipient.meta.changes).toBe(0);

    const rightRecipient = await requestInsertStatement(
      asEnv,
      a.address,
      c.address,
      "shared-id",
      now,
      now + 60_000,
    ).run();
    expect(rightRecipient.meta.changes).toBe(1);

    const listed = await body<{ requests: Array<{ peer: string }> }>(
      await get("/v1/requests", c.accessToken),
    );
    expect(listed.requests.map((row) => row.peer)).toEqual([a.address]);
  });

  it("allows only one pending request per pair", async () => {
    const a = await login(0x55);
    const b = await login(0x66);

    expect((await send(a, b.address)).status).toBe(202);
    const second = await send(a, b.address);
    expect(second.status).toBe(429);
    expect((await body<{ error: { code: string } }>(second)).error.code).toBe(
      "rate_limited",
    );
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM requests").first<{
        count: number;
      }>())?.count,
    ).toBe(1);
  });

  it("limits first requests to 4 KiB of ciphertext", async () => {
    const a = await login(0x55);
    const b = await login(0x66);

    expect(
      (await send(a, b.address, { ct: new Uint8Array(4097) })).status,
    ).toBe(403);
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM requests").first<{
        count: number;
      }>())?.count,
    ).toBe(0);
  });

  it("accepts a request idempotently and opens both directions", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    expect((await send(a, b.address)).status).toBe(202);

    const accepted = await post(
      `/v1/requests/${a.address}/accept`,
      {},
      b.accessToken,
    );
    expect(accepted.status).toBe(200);
    const first = await body<{ acceptedAt: number }>(accepted);
    expect(first.acceptedAt).toBeTypeOf("number");

    const again = await post(
      `/v1/requests/${a.address}/accept`,
      {},
      b.accessToken,
    );
    expect(again.status).toBe(200);
    expect((await body<{ acceptedAt: number }>(again)).acceptedAt).toBe(
      first.acceptedAt,
    );

    const row = await env.DB.prepare(
      "SELECT state, accepted_at FROM requests",
    ).first<{ state: string; accepted_at: number }>();
    expect(row?.state).toBe("accepted");
    expect(row?.accepted_at).toBe(first.acceptedAt);

    const listed = await body<{ requests: unknown[] }>(
      await get("/v1/requests", b.accessToken),
    );
    expect(listed.requests).toHaveLength(0);

    // 已接受后：不再受 4 KiB / 每对 1 条限制，双向可发。
    expect(
      (await send(a, b.address, { ct: new Uint8Array(5000) })).status,
    ).toBe(202);
    expect((await send(b, a.address)).status).toBe(202);
  });

  it("accepts concurrently with one acceptedAt and a single accepted row", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    expect((await send(a, b.address)).status).toBe(202);

    const [first, second] = await Promise.all([
      post(`/v1/requests/${a.address}/accept`, {}, b.accessToken),
      post(`/v1/requests/${a.address}/accept`, {}, b.accessToken),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const one = await body<{ acceptedAt: number }>(first);
    const two = await body<{ acceptedAt: number }>(second);
    expect(two.acceptedAt).toBe(one.acceptedAt);

    const rows = await env.DB.prepare(
      "SELECT state, accepted_at FROM requests",
    ).all<{ state: string; accepted_at: number }>();
    expect(rows.results).toEqual([
      { state: "accepted", accepted_at: one.acceptedAt },
    ]);
  });

  it("rejects accept for unknown, expired, self and blocked peers", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const c = await login(0x77);

    expect(
      (await post(`/v1/requests/${c.address}/accept`, {}, b.accessToken)).status,
    ).toBe(404);
    expect(
      (await post(`/v1/requests/${b.address}/accept`, {}, b.accessToken)).status,
    ).toBe(400);
    expect(
      (await post("/v1/requests/not-an-address/accept", {}, b.accessToken)).status,
    ).toBe(400);

    expect((await send(a, b.address)).status).toBe(202);
    await env.DB.prepare("UPDATE requests SET expires_at = ?").bind(
      Date.now() - 1,
    ).run();
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken)).status,
    ).toBe(404);

    expect((await send(a, b.address)).status).toBe(202);
    expect(
      (await post(`/v1/requests/${a.address}/reject`, {}, b.accessToken)).status,
    ).toBe(200);
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken)).status,
    ).toBe(404);
  });

  it("rejects a request with block semantics and deletes the request message", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    expect((await send(a, b.address)).status).toBe(202);

    const rejected = await post(
      `/v1/requests/${a.address}/reject`,
      {},
      b.accessToken,
    );
    expect(rejected.status).toBe(200);
    const { blockedAt } = await body<{ blockedAt: number }>(rejected);
    expect(blockedAt).toBeTypeOf("number");

    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM messages").first<{
        count: number;
      }>())?.count,
    ).toBe(0);
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM requests").first<{
        count: number;
      }>())?.count,
    ).toBe(0);

    const block = await env.DB.prepare(
      "SELECT unblocked_at FROM blocks WHERE blocker = ? AND blocked = ?",
    )
      .bind(b.address, a.address)
      .first<{ unblocked_at: number | null }>();
    expect(block?.unblocked_at).toBeNull();

    expect((await send(a, b.address)).status).toBe(403);

    const again = await post(
      `/v1/requests/${a.address}/reject`,
      {},
      b.accessToken,
    );
    expect(again.status).toBe(200);
    expect((await body<{ blockedAt: number }>(again)).blockedAt).toBe(blockedAt);
  });

  it("returns 409 when rejecting an accepted conversation", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    expect((await send(a, b.address)).status).toBe(202);
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken)).status,
    ).toBe(200);

    const response = await post(
      `/v1/requests/${a.address}/reject`,
      {},
      b.accessToken,
    );
    expect(response.status).toBe(409);
    expect((await body<{ error: { code: string } }>(response)).error.code).toBe(
      "conflict",
    );
  });
});

describe("block list", () => {
  it("blocks a peer, lists it, and rejects messages both ways", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    expect((await send(a, b.address)).status).toBe(202);

    const blocked = await post(`/v1/block/${a.address}`, {}, b.accessToken);
    expect(blocked.status).toBe(200);
    const { blockedAt } = await body<{ blockedAt: number }>(blocked);

    // 拉黑同时清掉待处理请求与请求消息。
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM messages").first<{
        count: number;
      }>())?.count,
    ).toBe(0);

    expect((await send(a, b.address)).status).toBe(403);
    expect((await send(b, a.address)).status).toBe(403);

    const list = await body<{
      blocks: Array<{ address: string; blockedAt: number }>;
    }>(await get("/v1/block", b.accessToken));
    expect(list.blocks).toEqual([{ address: a.address, blockedAt }]);

    // 重复 block 幂等。
    const again = await post(`/v1/block/${a.address}`, {}, b.accessToken);
    expect(again.status).toBe(200);
    expect((await body<{ blockedAt: number }>(again)).blockedAt).toBe(blockedAt);
  });

  it("validates block targets and allows blocking unknown addresses", async () => {
    const b = await login(0x66);
    expect((await post(`/v1/block/${b.address}`, {}, b.accessToken)).status).toBe(
      400,
    );
    expect(
      (await post("/v1/block/not-an-address", {}, b.accessToken)).status,
    ).toBe(400);

    const unknown = deriveAddress(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0x88), true),
    );
    const response = await post(`/v1/block/${unknown}`, {}, b.accessToken);
    expect(response.status).toBe(200);
    expect((await body<{ blockedAt: number }>(response)).blockedAt).toBeTypeOf(
      "number",
    );
  });

  it("enforces a 24h cooldown after unblock and resets the relationship", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    expect((await send(a, b.address)).status).toBe(202);
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken)).status,
    ).toBe(200);

    await post(`/v1/block/${a.address}`, {}, b.accessToken);
    const unblocked = await del(`/v1/block/${a.address}`, b.accessToken);
    expect(unblocked.status).toBe(200);
    const first = await body<{
      unblockedAt: number;
      cooldownUntil: number;
    }>(unblocked);
    expect(first.unblockedAt).toBeTypeOf("number");
    expect(first.cooldownUntil).toBe(first.unblockedAt + UNBLOCK_COOLDOWN_MS);

    const again = await del(`/v1/block/${a.address}`, b.accessToken);
    expect(again.status).toBe(200);
    expect(await body<{ unblockedAt: number; cooldownUntil: number }>(again)).toEqual(
      first,
    );

    // 冷却期内再发 → 403。
    expect((await send(a, b.address)).status).toBe(403);

    // 冷却结束后关系已重置：需要重新走首条请求。
    await env.DB.prepare("UPDATE blocks SET cooldown_until = ?")
      .bind(Date.now() - 1)
      .run();
    expect((await send(a, b.address)).status).toBe(202);
    const listed = await body<{ requests: Array<{ peer: string }> }>(
      await get("/v1/requests", b.accessToken),
    );
    expect(listed.requests.map((row) => row.peer)).toEqual([a.address]);

    // 解除冷却后再次 unblock：cooldownUntil 为 null，unblockedAt 保持原值。
    const settled = await del(`/v1/block/${a.address}`, b.accessToken);
    const final = await body<{
      unblockedAt: number;
      cooldownUntil: number | null;
    }>(settled);
    expect(final.unblockedAt).toBe(first.unblockedAt);
    expect(final.cooldownUntil).toBeNull();
  });

  it("applies the post-unblock cooldown only to the blocked party", async () => {
    const a = await login(0x71);
    const b = await login(0x72);
    expect((await send(a, b.address)).status).toBe(202);
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    const unblocked = await del(`/v1/block/${a.address}`, b.accessToken);
    expect(unblocked.status).toBe(200);

    // 被拉黑方（a）在冷却期内向解除方发起请求 → 403。
    expect((await send(a, b.address)).status).toBe(403);
    // 解除方（b）主动发消息不受冷却限制（关系已重置，按新请求处理）。
    expect((await send(b, a.address)).status).toBe(202);
  });

  it("returns an empty unblock result when never blocked", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const response = await del(`/v1/block/${a.address}`, b.accessToken);
    expect(response.status).toBe(200);
    expect(
      await body<{ unblockedAt: number | null; cooldownUntil: number | null }>(
        response,
      ),
    ).toEqual({ unblockedAt: null, cooldownUntil: null });
  });
});

describe("mailbox quotas", () => {
  it("rejects when the per-pair pending limit is reached", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();

    const rows: D1PreparedStatement[] = [];
    for (let index = 0; index < 100; index += 1) {
      rows.push(
        env.DB.prepare(
          `INSERT INTO messages
             (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
           VALUES (?, ?, ?, ?, ?, ?, 1, 1, x'00')`,
        ).bind(
          a.address,
          `seed-${index}`,
          b.address,
          index + 1,
          now,
          now + 60_000,
        ),
      );
    }
    await env.DB.batch(rows);

    const response = await send(a, b.address);
    expect(response.status).toBe(429);
    const payload = await body<{ error: { code: string; retryAfterMs: number } }>(
      response,
    );
    expect(payload.error.code).toBe("mailbox_full");
    expect(payload.error.retryAfterMs).toBeGreaterThanOrEqual(60_000);
    expect(response.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("rejects when the inbox size limit would be exceeded", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();

    await env.DB.prepare(
      `INSERT INTO messages
         (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
       VALUES (?, 'huge', ?, 1, ?, ?, 1, ?, x'00')`,
    )
      .bind(a.address, b.address, now, now + 60_000, 256 * 1024 * 1024 + 1)
      .run();

    const response = await send(a, b.address);
    expect(response.status).toBe(429);
    expect((await body<{ error: { code: string } }>(response)).error.code).toBe(
      "mailbox_full",
    );
  });

  it("rejects when the inbox message count limit is reached", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();

    // 101 个发件人 × 100 条 = 10,100 条待处理，绕过单对限制。
    await env.DB.prepare(
      `INSERT INTO messages
         (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
       WITH RECURSIVE n(i) AS (
         SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 10099
       )
       SELECT 'seed-' || (i % 101), 'id-' || i, ?, i + 1, ?, ?, 1, 1, x'00' FROM n`,
    )
      .bind(b.address, now, now + 60_000)
      .run();

    const response = await send(a, b.address);
    expect(response.status).toBe(429);
    expect((await body<{ error: { code: string } }>(response)).error.code).toBe(
      "mailbox_full",
    );
  });
});

describe("relations list", () => {
  interface RelationList {
    relations: Array<{
      peer: string;
      state: string;
      updatedAt: number;
    }>;
    next?: string;
  }

  it("requires an access token", async () => {
    const response = await SELF.fetch(`${BASE}/v1/relations`);
    expect(response.status).toBe(401);
  });

  it("reports an accepted relation to both sides", async () => {
    const a = await login(0x55);
    const b = await login(0x66);

    expect((await send(a, b.address)).status).toBe(202);
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken))
        .status,
    ).toBe(200);

    const listedA = await body<RelationList>(
      await get("/v1/relations", a.accessToken),
    );
    expect(listedA.relations).toHaveLength(1);
    expect(listedA.relations[0]?.peer).toBe(b.address);
    expect(listedA.relations[0]?.state).toBe("accepted");
    expect(listedA.relations[0]?.updatedAt).toBeTypeOf("number");

    const listedB = await body<RelationList>(
      await get("/v1/relations", b.accessToken),
    );
    expect(listedB.relations).toHaveLength(1);
    expect(listedB.relations[0]?.peer).toBe(a.address);
    expect(listedB.relations[0]?.state).toBe("accepted");
  });

  it("distinguishes pending inbound and outbound requests", async () => {
    const a = await login(0x55);
    const b = await login(0x66);

    expect((await send(a, b.address)).status).toBe(202);

    const forB = await body<RelationList>(
      await get("/v1/relations", b.accessToken),
    );
    expect(forB.relations).toHaveLength(1);
    expect(forB.relations[0]?.peer).toBe(a.address);
    expect(forB.relations[0]?.state).toBe("requestedIn");
    expect(forB.relations[0]?.updatedAt).toBeTypeOf("number");

    const forA = await body<RelationList>(
      await get("/v1/relations", a.accessToken),
    );
    expect(forA.relations).toHaveLength(1);
    expect(forA.relations[0]?.peer).toBe(b.address);
    expect(forA.relations[0]?.state).toBe("requestedOut");
  });

  it("omits expired pending requests", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();

    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at)
       VALUES (?, ?, 'expired-1', 'requested', ?, ?)`,
    )
      .bind(a.address, b.address, now - 60_000, now - 1)
      .run();

    expect(
      (await body<RelationList>(await get("/v1/relations", a.accessToken)))
        .relations,
    ).toEqual([]);
    expect(
      (await body<RelationList>(await get("/v1/relations", b.accessToken)))
        .relations,
    ).toEqual([]);
  });

  it("maps legacy rejected rows", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();
    const rejectedAt = now - 5_000;

    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, rejected_at)
       VALUES (?, ?, 'legacy-1', 'rejected', ?, ?, ?)`,
    )
      .bind(a.address, b.address, now - 10_000, now + 60_000, rejectedAt)
      .run();

    const listed = await body<RelationList>(
      await get("/v1/relations", b.accessToken),
    );
    expect(listed.relations).toEqual([
      { peer: a.address, state: "rejected", updatedAt: rejectedAt },
    ]);
  });

  it("paginates by peer across both directions", async () => {
    const me = await login(0x55);
    const p1 = await login(0x61);
    const p2 = await login(0x62);
    const p3 = await login(0x63);
    const now = Date.now();
    const insert = env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    await env.DB.batch([
      insert.bind(p1.address, me.address, "m1", "accepted", now - 3, now + 600_000, now - 3),
      insert.bind(me.address, p1.address, "m2", "accepted", now - 3, now + 600_000, now - 3),
      insert.bind(me.address, p2.address, "m3", "accepted", now - 2, now + 600_000, now - 2),
      insert.bind(p3.address, me.address, "m4", "requested", now - 1, now + 600_000, null),
    ]);

    const sorted = [p1, p2, p3].sort((x, y) =>
      x.address < y.address ? -1 : 1,
    ) as [Account, Account, Account];
    const expectedState = (account: Account): string =>
      account.address === p3.address ? "requestedIn" : "accepted";

    const first = await body<RelationList>(
      await get("/v1/relations?limit=2", me.accessToken),
    );
    // p1 在双向各有一行 accepted，合并为一人。
    expect(first.relations.map((relation) => relation.peer)).toEqual([
      sorted[0].address,
      sorted[1].address,
    ]);
    expect(first.relations.map((relation) => relation.state)).toEqual([
      expectedState(sorted[0]),
      expectedState(sorted[1]),
    ]);
    expect(first.next).toBe(sorted[1].address);

    const second = await body<RelationList>(
      await get(
        `/v1/relations?limit=2&cursor=${encodeURIComponent(sorted[1].address)}`,
        me.accessToken,
      ),
    );
    expect(second.relations).toHaveLength(1);
    expect(second.relations[0]?.peer).toBe(sorted[2].address);
    expect(second.relations[0]?.state).toBe(expectedState(sorted[2]));
    expect(second.next).toBeUndefined();
  });

  it("omits next on an exact final page and normalizes an uppercase cursor", async () => {
    const me = await login(0x55);
    const peers = [
      await login(0x71),
      await login(0x72),
      await login(0x73),
      await login(0x74),
    ];
    const now = Date.now();
    const insert = env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, ?, 'accepted', ?, ?, ?)`,
    );
    await env.DB.batch(
      peers.map((peer, index) =>
        insert.bind(
          me.address,
          peer.address,
          `m-${index}`,
          now - 10 + index,
          now + 600_000,
          now - 10 + index,
        ),
      ),
    );

    const sorted = [...peers].sort((x, y) =>
      x.address < y.address ? -1 : 1,
    );
    const tail = sorted[1]!;
    const first = await body<RelationList>(
      await get("/v1/relations?limit=2", me.accessToken),
    );
    expect(first.relations.map((relation) => relation.peer)).toEqual([
      sorted[0]!.address,
      tail.address,
    ]);
    expect(first.next).toBe(tail.address);

    // cursor 排他 + URL 编码 + 规范形式：全大写（bech32 合法）应归一化到同一 peer。
    const second = await body<RelationList>(
      await get(
        `/v1/relations?limit=2&cursor=${encodeURIComponent(tail.address.toUpperCase())}`,
        me.accessToken,
      ),
    );
    expect(second.relations.map((relation) => relation.peer)).toEqual([
      sorted[2]!.address,
      sorted[3]!.address,
    ]);
    // 满页且恰好到底：不返回 next，避免客户端空转。
    expect(second.next).toBeUndefined();
  });

  it("handles limit=1 when the first peer has rows in both directions", async () => {
    const me = await login(0x55);
    const p1 = await login(0x75);
    const p2 = await login(0x76);
    const [small, large] = [p1, p2].sort((x, y) =>
      x.address < y.address ? -1 : 1,
    ) as [Account, Account];
    const now = Date.now();
    const insert = env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, ?, 'accepted', ?, ?, ?)`,
    );

    await env.DB.batch([
      insert.bind(small.address, me.address, "s1", now - 2, now + 600_000, now - 2),
      insert.bind(me.address, small.address, "s2", now - 2, now + 600_000, now - 2),
      insert.bind(large.address, me.address, "s3", now - 1, now + 600_000, now - 1),
    ]);

    // 窗口 LIMIT (1+1)*2=4 行：首位 peer 占 2 行，合并为一条且仍能判定下一页。
    const first = await body<RelationList>(
      await get("/v1/relations?limit=1", me.accessToken),
    );
    expect(first.relations).toEqual([
      { peer: small.address, state: "accepted", updatedAt: now - 2 },
    ]);
    expect(first.next).toBe(small.address);

    const second = await body<RelationList>(
      await get(
        `/v1/relations?limit=1&cursor=${encodeURIComponent(small.address)}`,
        me.accessToken,
      ),
    );
    expect(second.relations.map((relation) => relation.peer)).toEqual([
      large.address,
    ]);
    expect(second.next).toBeUndefined();
  });

  it("rejects an invalid limit or cursor", async () => {
    const a = await login(0x55);

    expect((await get("/v1/relations?limit=0", a.accessToken)).status).toBe(400);
    expect((await get("/v1/relations?limit=501", a.accessToken)).status).toBe(
      400,
    );
    expect((await get("/v1/relations?limit=0x10", a.accessToken)).status).toBe(
      400,
    );
    expect((await get("/v1/relations?limit=1e2", a.accessToken)).status).toBe(
      400,
    );
    expect((await get("/v1/relations?limit=", a.accessToken)).status).toBe(400);
    expect((await get("/v1/relations?cursor=junk", a.accessToken)).status).toBe(
      400,
    );
  });

  it("allows 120 relation lookups per hour and rejects the 121st", async () => {
    const a = await login(0x55);

    // 第 61 次（旧目录配额 60/h 已越界）仍必须是 200。
    for (let i = 0; i < RELATIONS_RATE_LIMIT; i += 1) {
      expect((await get("/v1/relations", a.accessToken)).status).toBe(200);
    }
    const limited = await get("/v1/relations", a.accessToken);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    expect((await body<{ error: { code: string } }>(limited)).error.code).toBe(
      "rate_limited",
    );
  });

  it("hides relations after a block", async () => {
    const a = await login(0x55);
    const b = await login(0x66);

    expect((await send(a, b.address)).status).toBe(202);
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken))
        .status,
    ).toBe(200);
    expect(
      (await post(`/v1/block/${a.address}`, {}, b.accessToken)).status,
    ).toBe(200);

    expect(
      (await body<RelationList>(await get("/v1/relations", b.accessToken)))
        .relations,
    ).toEqual([]);
    expect(
      (await body<RelationList>(await get("/v1/relations", a.accessToken)))
        .relations,
    ).toEqual([]);
  });
});
