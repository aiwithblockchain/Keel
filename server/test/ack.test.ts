import { secp256k1 } from "@noble/curves/secp256k1.js";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { deriveAddress } from "../src/address";
import { loginSigningBytes } from "../src/auth";
import { encodeBytes, encodeMap, encodeText, encodeUint } from "../src/cbor";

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
  pk: Uint8Array;
  address: string;
  accessToken: string;
}

async function login(seed: number): Promise<Account> {
  const priv = new Uint8Array(32).fill(seed);
  const pk = secp256k1.getPublicKey(priv, true);
  const address = deriveAddress(pk);

  const challenge = await post("/v1/auth/challenge", { pk: b64url(pk) });
  const issued = (await challenge.json()) as {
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
  return {
    pk,
    address,
    accessToken: ((await verify.json()) as { accessToken: string }).accessToken,
  };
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

function envelope(from: Account, to: string, id: Uint8Array): string {
  return b64url(
    encodeMap([
      ["v", encodeUint(1)],
      ["suite", encodeUint(1)],
      ["kind", encodeUint(1)],
      ["from", encodeText(from.address)],
      ["to", encodeText(to)],
      ["id", encodeBytes(id)],
      ["ts", encodeUint(Date.now())],
      ["eph", encodeBytes(from.pk)],
      ["nonce", encodeBytes(new Uint8Array(24))],
      ["ct", encodeBytes(new Uint8Array(64).fill(0xaa))],
    ]),
  );
}

async function send(
  from: Account,
  to: string,
): Promise<{ id: string }> {
  const id = crypto.getRandomValues(new Uint8Array(16));
  const response = await post(
    "/v1/messages",
    { envelope: envelope(from, to, id) },
    from.accessToken,
  );
  expect(response.status).toBe(202);
  return (await response.json()) as { id: string };
}

async function ack(
  token: string,
  ids: unknown,
): Promise<Response> {
  return post("/v1/ack", { ids }, token);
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

describe("POST /v1/ack", () => {
  it("acks a message in the caller inbox and clears the ciphertext", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(a.address, b.address, now, now, now)
      .run();

    const { id } = await send(a, b.address);
    const response = await ack(b.accessToken, [id]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ acked: [id] });

    const row = await env.DB.prepare(
      "SELECT acked_at, length(envelope) AS length FROM messages WHERE id = ?",
    )
      .bind(id)
      .first<{ acked_at: number | null; length: number }>();
    expect(row?.acked_at).toBeTypeOf("number");
    expect(row?.length).toBe(0);
  });

  it("is idempotent for already acked ids and dedupes the response", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(a.address, b.address, now, now, now)
      .run();

    const first = await send(a, b.address);
    const second = await send(a, b.address);

    const response = await ack(b.accessToken, [
      first.id,
      second.id,
      first.id,
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ acked: [first.id, second.id] });

    const ackedAt = await env.DB.prepare(
      "SELECT acked_at FROM messages WHERE id = ?",
    )
      .bind(first.id)
      .first<{ acked_at: number }>();

    const again = await ack(b.accessToken, [first.id]);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ acked: [first.id] });

    const after = await env.DB.prepare(
      "SELECT acked_at FROM messages WHERE id = ?",
    )
      .bind(first.id)
      .first<{ acked_at: number }>();
    expect(after?.acked_at).toBe(ackedAt?.acked_at);
  });

  it("ignores unknown ids and messages in another inbox", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const c = await login(0x77);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(a.address, b.address, now, now, now)
      .run();

    const { id } = await send(a, b.address);
    const unknown = b64url(crypto.getRandomValues(new Uint8Array(16)));

    const response = await ack(c.accessToken, [id, unknown]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ acked: [] });

    const row = await env.DB.prepare(
      "SELECT acked_at FROM messages WHERE id = ?",
    )
      .bind(id)
      .first<{ acked_at: number | null }>();
    expect(row?.acked_at).toBeNull();
  });

  it("ignores expired messages and messages deleted from the inbox", async () => {
    const a = await login(0x55);
    const b = await login(0x66);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(a.address, b.address, now, now, now)
      .run();

    const { id } = await send(a, b.address);
    await env.DB.prepare("UPDATE messages SET expire_at = ?").bind(now - 1).run();

    const response = await ack(b.accessToken, [id]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ acked: [] });
  });

  it("acks more than 90 ids in one request (batched bindings)", async () => {
    const b = await login(0x66);
    const now = Date.now();
    const ids: string[] = [];
    const statements: D1PreparedStatement[] = [];
    for (let index = 0; index < 120; index += 1) {
      const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
      ids.push(id);
      statements.push(
        env.DB.prepare(
          `INSERT INTO messages
             (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
           VALUES (?, ?, ?, ?, ?, ?, 1, 1, x'00')`,
        ).bind(
          `sender-${index}`,
          id,
          b.address,
          index + 1,
          now,
          now + 60_000,
        ),
      );
    }
    await env.DB.batch(statements);

    const response = await ack(b.accessToken, ids);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ acked: ids });

    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM messages
        WHERE recipient = ? AND acked_at IS NOT NULL AND length(envelope) = 0`,
    )
      .bind(b.address)
      .first<{ count: number }>();
    expect(row?.count).toBe(120);
  });

  it("validates the ids array", async () => {
    const b = await login(0x66);

    expect((await ack(b.accessToken, ["AAAA"])).status).toBe(400);
    expect(
      (await ack(b.accessToken, [b64url(new Uint8Array(15))])).status,
    ).toBe(400);
    expect(
      (await ack(b.accessToken, [b64url(new Uint8Array(16)), 42])).status,
    ).toBe(400);
    expect((await ack(b.accessToken, "not-an-array")).status).toBe(400);

    const extra = await post(
      "/v1/ack",
      { ids: [], extra: true },
      b.accessToken,
    );
    expect(extra.status).toBe(400);
  });

  it("requires an access token", async () => {
    const response = await post("/v1/ack", { ids: [] });
    expect(response.status).toBe(401);
  });
});
