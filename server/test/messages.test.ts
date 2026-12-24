import { secp256k1 } from "@noble/curves/secp256k1.js";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { deriveAddress } from "../src/address";
import { loginSigningBytes } from "../src/auth";
import { encodeBytes, encodeMap, encodeText, encodeUint } from "../src/cbor";
import { AUTH_RECORD_RETENTION_MS } from "../src/config";
import type { Env } from "../src/config";
import { MAX_SERVER_SEQ } from "../src/mailbox";
import { handleSendMessage, messageInsertStatement } from "../src/messages";
import type { MailboxEvent, MailboxNamespaceLike } from "../src/push";
import { alignToRateWindow } from "./ws-helpers";

const BASE = "https://keel.test";
const PRIV = new Uint8Array(32).fill(0x11);
const PK = secp256k1.getPublicKey(PRIV, true);
const ADDRESS = deriveAddress(PK);

const RECIPIENT_PK = secp256k1.getPublicKey(new Uint8Array(32).fill(0x22), true);
const RECIPIENT = deriveAddress(RECIPIENT_PK);
const OTHER_RECIPIENT_PK = secp256k1.getPublicKey(
  new Uint8Array(32).fill(0x33),
  true,
);
const OTHER_RECIPIENT = deriveAddress(OTHER_RECIPIENT_PK);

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

interface Tokens {
  address: string;
  accessToken: string;
  refreshToken: string;
}

async function login(): Promise<Tokens> {
  const challenge = await post("/v1/auth/challenge", { pk: b64url(PK) });
  const issued = (await challenge.json()) as {
    challengeId: string;
    challenge: string;
    iat: number;
  };
  const signature = b64url(
    secp256k1.sign(
      loginSigningBytes({
        publicKey: PK,
        challenge: fromB64url(issued.challenge),
        iat: issued.iat,
      }),
      PRIV,
    ),
  );
  const verify = await post("/v1/auth/verify", {
    challengeId: issued.challengeId,
    sig: signature,
  });
  expect(verify.status).toBe(200);
  return (await verify.json()) as Tokens;
}

interface EnvelopeOptions {
  id?: Uint8Array;
  to?: string;
  from?: string;
  kind?: number;
  ct?: Uint8Array;
  eph?: Uint8Array;
  extra?: Record<string, Uint8Array>;
}

function buildEnvelope(options: EnvelopeOptions = {}): string {
  const id = options.id ?? crypto.getRandomValues(new Uint8Array(16));
  const pair: Array<[string, Uint8Array]> = [
    ["v", encodeUint(1)],
    ["suite", encodeUint(1)],
    ["kind", encodeUint(options.kind ?? 1)],
    ["from", encodeText(options.from ?? ADDRESS)],
    ["to", encodeText(options.to ?? RECIPIENT)],
    ["id", encodeBytes(id)],
    ["ts", encodeUint(Date.now())],
    ["eph", encodeBytes(options.eph ?? new Uint8Array(33).fill(0x02))],
    ["nonce", encodeBytes(new Uint8Array(24))],
    ["ct", encodeBytes(options.ct ?? new Uint8Array(64).fill(0xaa))],
  ];
  if (options.extra !== undefined) {
    for (const [key, value] of Object.entries(options.extra)) {
      pair.push([key, value]);
    }
  }
  return b64url(encodeMap(pair));
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * 按给定键序组装完整合法信封；用于单独验证「键序」检查（其余字段均合法）。
 */
function rawEnvelope(order: readonly string[]): string {
  const values: Record<string, Uint8Array> = {
    v: encodeUint(1),
    suite: encodeUint(1),
    kind: encodeUint(1),
    from: encodeText(ADDRESS),
    to: encodeText(RECIPIENT),
    id: encodeBytes(crypto.getRandomValues(new Uint8Array(16))),
    ts: encodeUint(Date.now()),
    eph: encodeBytes(PK),
    nonce: encodeBytes(new Uint8Array(24)),
    ct: encodeBytes(new Uint8Array(64).fill(0xaa)),
  };
  const parts: Uint8Array[] = [Uint8Array.of(0xa0 | order.length)];
  for (const key of order) {
    parts.push(encodeText(key), values[key]!);
  }
  return b64url(concatBytes(parts));
}

const CANONICAL_ORDER = [
  "v",
  "ct",
  "id",
  "to",
  "ts",
  "eph",
  "from",
  "kind",
  "nonce",
  "suite",
] as const;

async function send(
  token: string,
  envelope: string,
): Promise<Response> {
  return post("/v1/messages", { envelope }, token);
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
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
  ]);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    ).bind(RECIPIENT, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    ).bind(OTHER_RECIPIENT, now),
    // 这些用例测发送路径本身；预置已接受关系，绕过首条请求门禁。
    env.DB.prepare(
      `INSERT OR IGNORE INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    ).bind(ADDRESS, RECIPIENT, now, now, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    ).bind(ADDRESS, OTHER_RECIPIENT, now, now, now),
  ]);
});

describe("POST /v1/messages", () => {
  it("persists the envelope and returns 202 with serverSeq", async () => {
    const session = await login();
    const id = crypto.getRandomValues(new Uint8Array(16));
    const envelope = buildEnvelope({ id });

    const response = await send(session.accessToken, envelope);
    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      id: string;
      serverSeq: number;
      receivedAt: number;
    };
    expect(body.id).toBe(b64url(id));
    expect(body.serverSeq).toBe(1);
    expect(body.receivedAt).toBeGreaterThan(Date.now() - 60_000);

    const row = await env.DB.prepare(
      "SELECT sender, recipient, server_seq, received_at, expire_at, kind, size, acked_at FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(ADDRESS, b64url(id))
      .first<{
        sender: string;
        recipient: string;
        server_seq: number;
        received_at: number;
        expire_at: number;
        kind: number;
        size: number;
        acked_at: number | null;
      }>();
    expect(row?.sender).toBe(ADDRESS);
    expect(row?.recipient).toBe(RECIPIENT);
    expect(row?.server_seq).toBe(1);
    expect(row?.received_at).toBe(body.receivedAt);
    expect(row?.expire_at).toBeGreaterThan(row!.received_at);
    expect(row?.kind).toBe(1);
    expect(row?.size).toBe(fromB64url(envelope).length);
    expect(row?.acked_at).toBeNull();
  });

  it("returns the same serverSeq and receivedAt for a duplicate (from, id)", async () => {
    const session = await login();
    const envelope = buildEnvelope({ id: crypto.getRandomValues(new Uint8Array(16)) });

    const first = (await (await send(session.accessToken, envelope)).json()) as {
      serverSeq: number;
      receivedAt: number;
    };
    const secondResponse = await send(session.accessToken, envelope);
    expect(secondResponse.status).toBe(202);
    const second = (await secondResponse.json()) as {
      serverSeq: number;
      receivedAt: number;
    };
    expect(second.serverSeq).toBe(first.serverSeq);
    expect(second.receivedAt).toBe(first.receivedAt);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages",
    ).first<{ count: number }>();
    expect(count?.count).toBe(1);

    const counter = await env.DB.prepare(
      "SELECT next_seq FROM seq_counters WHERE address = ?",
    )
      .bind(RECIPIENT)
      .first<{ next_seq: number }>();
    expect(counter?.next_seq).toBe(2);
  });

  it("returns 403 blocked for a duplicate id while the pair is blocked", async () => {
    const session = await login();
    const envelope = buildEnvelope();
    expect((await send(session.accessToken, envelope)).status).toBe(202);

    await env.DB.prepare(
      "INSERT INTO blocks (blocker, blocked, blocked_at) VALUES (?, ?, ?)",
    )
      .bind(RECIPIENT, ADDRESS, Date.now())
      .run();

    const replay = await send(session.accessToken, envelope);
    expect(replay.status).toBe(403);
    expect(
      (await replay.json() as { error: { code: string } }).error.code,
    ).toBe("blocked");
  });

  it("rejects one of two concurrent sends that reuse an id for different recipients", async () => {
    const session = await login();
    const id = crypto.getRandomValues(new Uint8Array(16));

    const [first, second] = await Promise.all([
      send(session.accessToken, buildEnvelope({ id })),
      send(session.accessToken, buildEnvelope({ id, to: OTHER_RECIPIENT })),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([202, 409]);

    const loser = first.status === 409 ? first : second;
    expect(
      (await loser.json() as { error: { code: string } }).error.code,
    ).toBe("conflict");
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM messages").first<{
        count: number;
      }>())?.count,
    ).toBe(1);
  });

  it("rejects the same id sent to a different recipient with 409 conflict", async () => {
    const session = await login();
    const id = crypto.getRandomValues(new Uint8Array(16));
    const first = await send(session.accessToken, buildEnvelope({ id }));
    expect(first.status).toBe(202);

    const conflictResponse = await send(
      session.accessToken,
      buildEnvelope({ id, to: OTHER_RECIPIENT }),
    );
    expect(conflictResponse.status).toBe(409);
    expect(
      (await conflictResponse.json() as { error: { code: string } }).error.code,
    ).toBe("conflict");

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages",
    ).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("allocates per-recipient monotonic serverSeq values", async () => {
    const session = await login();
    const seqs: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const response = await send(session.accessToken, buildEnvelope());
      expect(response.status).toBe(202);
      seqs.push(((await response.json()) as { serverSeq: number }).serverSeq);
    }
    expect(seqs).toEqual([1, 2, 3]);

    const other = await send(
      session.accessToken,
      buildEnvelope({ to: OTHER_RECIPIENT }),
    );
    expect(((await other.json()) as { serverSeq: number }).serverSeq).toBe(1);
  });

  it("rejects envelopes whose from does not match the token address", async () => {
    const session = await login();
    const response = await send(
      session.accessToken,
      buildEnvelope({ from: OTHER_RECIPIENT }),
    );
    expect(response.status).toBe(400);
  });

  it("rejects sending to yourself", async () => {
    const session = await login();
    const response = await send(
      session.accessToken,
      buildEnvelope({ to: ADDRESS }),
    );
    expect(response.status).toBe(403);
    expect(
      (await response.json() as { error: { code: string } }).error.code,
    ).toBe("forbidden");
  });

  it("rejects an invalid recipient address with 403", async () => {
    const session = await login();
    const response = await send(
      session.accessToken,
      buildEnvelope({ to: "kl1qnotavalidaddress" }),
    );
    expect(response.status).toBe(403);
  });

  it("normalizes uppercase recipients to the canonical lowercase address", async () => {
    const session = await login();
    const response = await send(
      session.accessToken,
      buildEnvelope({ to: RECIPIENT.toUpperCase() }),
    );
    expect(response.status).toBe(202);

    const row = await env.DB.prepare(
      "SELECT recipient FROM messages",
    ).first<{ recipient: string }>();
    expect(row?.recipient).toBe(RECIPIENT);
  });

  it("rejects an unknown recipient address with 403", async () => {
    const session = await login();
    const unknown = deriveAddress(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0x44), true),
    );
    const response = await send(
      session.accessToken,
      buildEnvelope({ to: unknown }),
    );
    expect(response.status).toBe(403);
    expect(
      (await response.json() as { error: { code: string } }).error.code,
    ).toBe("forbidden");
  });

  it("rejects unsupported kinds and oversized ciphertext", async () => {
    const session = await login();
    // kind=2（media）自阶段 E 起受支持；未支持的是 0/3 等其它值。
    const unsupported = await send(
      session.accessToken,
      buildEnvelope({ kind: 3 }),
    );
    expect(unsupported.status).toBe(400);

    const tooLarge = await send(
      session.accessToken,
      buildEnvelope({ ct: new Uint8Array(16 * 1024 + 1) }),
    );
    expect(tooLarge.status).toBe(413);
  });

  it("rejects suite 1 envelopes carrying a sig field", async () => {
    const session = await login();
    const response = await send(
      session.accessToken,
      buildEnvelope({ extra: { sig: encodeBytes(new Uint8Array(64)) } }),
    );
    expect(response.status).toBe(400);
  });

  it("rejects request bodies over the transport limit before parsing", async () => {
    const session = await login();
    const response = await post(
      "/v1/messages",
      { envelope: "A".repeat(130 * 1024) },
      session.accessToken,
    );
    expect(response.status).toBe(413);
  });

  it("rejects oversized envelopes with 413", async () => {
    const session = await login();
    const response = await send(
      session.accessToken,
      buildEnvelope({ extra: { pad: encodeBytes(new Uint8Array(66 * 1024)) } }),
    );
    expect(response.status).toBe(413);
  });

  it("rejects malformed envelopes with 400", async () => {
    const session = await login();
    expect((await send(session.accessToken, "not base64url!!")).status).toBe(400);
    expect(
      (await send(session.accessToken, b64url(new Uint8Array([0xff, 0x00]))))
        .status,
    ).toBe(400);
    expect(
      (await send(session.accessToken, b64url(encodeMap([])))).status,
    ).toBe(400);
  });

  it("limits senders to 60 messages per minute", { timeout: 30_000 }, async () => {
    await alignToRateWindow();
    const session = await login();
    for (let index = 0; index < 60; index += 1) {
      const response = await send(session.accessToken, buildEnvelope());
      expect(response.status).toBe(202);
    }
    const limited = await send(session.accessToken, buildEnvelope());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("returns the original result for a duplicate even after the quota is exhausted", { timeout: 30_000 }, async () => {
    await alignToRateWindow();
    const session = await login();
    const firstEnvelope = buildEnvelope();
    const first = (await (await send(session.accessToken, firstEnvelope)).json()) as {
      serverSeq: number;
    };
    for (let index = 1; index < 60; index += 1) {
      expect((await send(session.accessToken, buildEnvelope())).status).toBe(202);
    }
    expect((await send(session.accessToken, buildEnvelope())).status).toBe(429);

    const replay = await send(session.accessToken, firstEnvelope);
    expect(replay.status).toBe(202);
    expect(((await replay.json()) as { serverSeq: number }).serverSeq).toBe(
      first.serverSeq,
    );
  });

  it("counts probes of unregistered recipients against the sender quota", { timeout: 30_000 }, async () => {
    await alignToRateWindow();
    const session = await login();
    const unknown = deriveAddress(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0x44), true),
    );
    for (let index = 0; index < 60; index += 1) {
      const probe = await send(session.accessToken, buildEnvelope({ to: unknown }));
      expect(probe.status).toBe(403);
    }
    const valid = await send(session.accessToken, buildEnvelope());
    expect(valid.status).toBe(429);
  });

  it("serves concurrent sends with the same id as one persisted message", async () => {
    const session = await login();
    const envelope = buildEnvelope();

    const [a, b] = await Promise.all([
      send(session.accessToken, envelope),
      send(session.accessToken, envelope),
    ]);
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    const first = (await a.json()) as { serverSeq: number; receivedAt: number };
    const second = (await b.json()) as { serverSeq: number; receivedAt: number };
    expect(second.serverSeq).toBe(first.serverSeq);
    expect(second.receivedAt).toBe(first.receivedAt);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages",
    ).first<{ count: number }>();
    expect(count?.count).toBe(1);

    const counter = await env.DB.prepare(
      "SELECT next_seq FROM seq_counters WHERE address = ?",
    )
      .bind(RECIPIENT)
      .first<{ next_seq: number }>();
    expect(counter?.next_seq).toBe(2);
  });

  it("returns 2^53-1 as the last sequence and fails closed beyond it", async () => {
    const session = await login();
    await env.DB.prepare(
      "INSERT INTO seq_counters (address, next_seq) VALUES (?, ?)",
    )
      .bind(RECIPIENT, MAX_SERVER_SEQ)
      .run();

    const last = await send(session.accessToken, buildEnvelope());
    expect(last.status).toBe(202);
    expect(((await last.json()) as { serverSeq: number }).serverSeq).toBe(
      MAX_SERVER_SEQ,
    );

    // 插入前判定：counter 已越过上限，直接失败关闭，不再触发唯一索引冲突。
    const overflow = await send(session.accessToken, buildEnvelope());
    expect(overflow.status).toBe(500);
    expect(
      (await overflow.json() as { error: { code: string } }).error.code,
    ).toBe("internal");

    const counter = await env.DB.prepare(
      "SELECT next_seq FROM seq_counters WHERE address = ?",
    )
      .bind(RECIPIENT)
      .first<{ next_seq: number }>();
    expect(counter?.next_seq).toBe(MAX_SERVER_SEQ + 1);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages",
    ).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("rejects invalid ephemeral public keys", async () => {
    const session = await login();
    const badPrefix = await send(
      session.accessToken,
      buildEnvelope({ eph: new Uint8Array(33).fill(0x04) }),
    );
    expect(badPrefix.status).toBe(400);

    // 02 || 0xff*32 是合法前缀但不是曲线点。
    const offCurve = Uint8Array.from([0x02, ...new Array(32).fill(0xff)]);
    const notAPoint = await send(
      session.accessToken,
      buildEnvelope({ eph: offCurve }),
    );
    expect(notAPoint.status).toBe(400);
  });

  it("rejects envelopes with non-canonical CBOR key order", async () => {
    const session = await login();

    // 同一份完整合法信封，仅把 `from` 提到 `v` 之前；其余字段与顺序无关。
    const swapped = ["from", "v", ...CANONICAL_ORDER.filter((key) => key !== "from" && key !== "v")];
    expect((await send(session.accessToken, rawEnvelope(swapped))).status).toBe(
      400,
    );
    // 对照：规范顺序的同一构造可正常受理。
    expect(
      (await send(session.accessToken, rawEnvelope(CANONICAL_ORDER))).status,
    ).toBe(202);
  });

  it("treats expired rows as absent and allocates a new sequence on retry", async () => {
    const session = await login();
    const envelope = buildEnvelope();
    const first = (await (await send(session.accessToken, envelope)).json()) as {
      serverSeq: number;
    };
    expect(first.serverSeq).toBe(1);

    await env.DB.prepare("UPDATE messages SET expire_at = ?").bind(Date.now() - 1).run();

    const retry = await send(session.accessToken, envelope);
    expect(retry.status).toBe(202);
    expect(((await retry.json()) as { serverSeq: number }).serverSeq).toBe(2);
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM messages").first<{
        count: number;
      }>())?.count,
    ).toBe(1);
  });

  it("cleans only expired messages in the scheduled task", async () => {
    const now = Date.now();
    const cutoff = now - AUTH_RECORD_RETENTION_MS;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO messages
           (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
         VALUES (?, 'expired', ?, 1, ?, ?, 1, 1, x'00')`,
      ).bind(ADDRESS, RECIPIENT, now - 1000, now - 1),
      env.DB.prepare(
        `INSERT INTO messages
           (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
         VALUES (?, 'live', ?, 2, ?, ?, 1, 1, x'00')`,
      ).bind(ADDRESS, RECIPIENT, now, now + 60_000),
      // 已消费 challenge：超过保留期删，近期保留；未消费不在此清理。
      env.DB.prepare(
        `INSERT INTO challenges
           (challenge_id, pk, purpose, issued_at, expires_at, consumed_at)
         VALUES ('old-consumed', '', 'login', ?, ?, ?)`,
      ).bind(cutoff - 1000, cutoff - 1000, cutoff - 1000),
      env.DB.prepare(
        `INSERT INTO challenges
           (challenge_id, pk, purpose, issued_at, expires_at, consumed_at)
         VALUES ('recent-consumed', '', 'login', ?, ?, ?)`,
      ).bind(now - 1000, now - 1000, now - 1000),
      env.DB.prepare(
        `INSERT INTO challenges
           (challenge_id, pk, purpose, issued_at, expires_at, consumed_at)
         VALUES ('old-open', '', 'login', ?, ?, NULL)`,
      ).bind(cutoff - 1000, cutoff - 1000),
      // access token：过期超过保留期删，其余保留。
      env.DB.prepare(
        `INSERT INTO access_tokens (token_hash, address, issued_at, expires_at)
         VALUES ('old-access', ?, ?, ?)`,
      ).bind(ADDRESS, cutoff - 1000, cutoff - 1000),
      env.DB.prepare(
        `INSERT INTO access_tokens (token_hash, address, issued_at, expires_at)
         VALUES ('expired-access', ?, ?, ?)`,
      ).bind(ADDRESS, now - 1000, now - 1000),
      env.DB.prepare(
        `INSERT INTO access_tokens (token_hash, address, issued_at, expires_at)
         VALUES ('live-access', ?, ?, ?)`,
      ).bind(ADDRESS, now, now + 60_000),
    ]);

    const worker = (await import("../src/index")).default;
    await worker.scheduled!(
      {} as ScheduledController,
      env,
      {} as ExecutionContext,
    );

    const rows = await env.DB.prepare("SELECT id FROM messages ORDER BY id").all<{
      id: string;
    }>();
    expect(rows.results.map((row) => row.id)).toEqual(["live"]);

    const challenges = await env.DB.prepare(
      "SELECT challenge_id FROM challenges ORDER BY challenge_id",
    ).all<{ challenge_id: string }>();
    expect(challenges.results.map((row) => row.challenge_id)).toEqual([
      "old-open",
      "recent-consumed",
    ]);

    const tokens = await env.DB.prepare(
      "SELECT token_hash FROM access_tokens ORDER BY token_hash",
    ).all<{ token_hash: string }>();
    expect(tokens.results.map((row) => row.token_hash)).toEqual([
      "expired-access",
      "live-access",
    ]);
  });

  it("fails closed before inserting when the counter is already past 2^53-1", async () => {
    const session = await login();
    const id = crypto.getRandomValues(new Uint8Array(16));
    const now = Date.now();
    // 已过期的同 id 行：预检发生在任何批语句之前，删过期行的语句不应执行。
    await env.DB.prepare(
      `INSERT INTO messages
         (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
       VALUES (?, ?, ?, 1, ?, ?, 1, 1, x'00')`,
    )
      .bind(ADDRESS, b64url(id), RECIPIENT, now - 2_000, now - 1_000)
      .run();
    await env.DB.prepare(
      "INSERT INTO seq_counters (address, next_seq) VALUES (?, ?)",
    )
      .bind(RECIPIENT, MAX_SERVER_SEQ + 1)
      .run();

    const response = await send(session.accessToken, buildEnvelope({ id }));
    expect(response.status).toBe(500);
    expect(
      (await response.json() as { error: { code: string } }).error.code,
    ).toBe("internal");

    // 预检在任何批语句之前：过期行仍在（若去掉预检，批会先删掉它）。
    const rows = await env.DB.prepare(
      "SELECT id FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(ADDRESS, b64url(id))
      .all<{ id: string }>();
    expect(rows.results).toHaveLength(1);
    expect(
      (await env.DB.prepare(
        "SELECT next_seq FROM seq_counters WHERE address = ?",
      )
        .bind(RECIPIENT)
        .first<{ next_seq: number }>())?.next_seq,
    ).toBe(MAX_SERVER_SEQ + 1);
  });

  it("ignores legacy cooldown_until on an unblocked row for both directions", async () => {
    // 冷却列已废弃：即使历史行残留未来的 cooldown_until，双方均可发送。
    await env.DB.prepare("DELETE FROM requests").run();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO seq_counters (address, next_seq) VALUES (?, 1)",
    )
      .bind(ADDRESS)
      .run();
    await env.DB.prepare(
      "INSERT INTO seq_counters (address, next_seq) VALUES (?, 1)",
    )
      .bind(RECIPIENT)
      .run();
    await env.DB.prepare(
      `INSERT INTO blocks (blocker, blocked, blocked_at, unblocked_at, cooldown_until)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(RECIPIENT, ADDRESS, now - 1_000, now - 1_000, now + 60_000)
      .run();

    const build = (sender: string, recipient: string): D1PreparedStatement =>
      messageInsertStatement({ DB: env.DB } as unknown as Env, {
        sender,
        recipient,
        id: b64url(crypto.getRandomValues(new Uint8Array(16))),
        receivedAt: now,
        expireAt: now + 60_000,
        kind: 1,
        size: 64,
        envelope: new Uint8Array(64).fill(0xaa),
        requestPath: true,
        now,
      });

    const blockedParty = await build(ADDRESS, RECIPIENT).run();
    expect(blockedParty.meta.changes).toBe(1);

    // RECIPIENT → ADDRESS 已有待处理请求（前一条），因此走已接受路径或不同对测试。
    await env.DB.prepare("DELETE FROM requests").run();
    const unblocker = await build(RECIPIENT, ADDRESS).run();
    expect(unblocker.meta.changes).toBe(1);
  });

  it("allows a previously blocked sender to send after unblock (legacy cooldown ignored)", async () => {
    // RECIPIENT 拉黑 ADDRESS 后解除（历史行残留冷却期），无 active block：
    // ADDRESS 立即可以发起新请求，重复同一 id 仍幂等。
    const session = await login();
    await env.DB.prepare("DELETE FROM requests").run();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO blocks (blocker, blocked, blocked_at, unblocked_at, cooldown_until)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(RECIPIENT, ADDRESS, now - 2_000, now - 1_000, now + 60_000)
      .run();

    const envelope = buildEnvelope({
      id: crypto.getRandomValues(new Uint8Array(16)),
    });
    const first = await send(session.accessToken, envelope);
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as {
      serverSeq: number;
      receivedAt: number;
    };

    const replay = await send(session.accessToken, envelope);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({
      serverSeq: firstBody.serverSeq,
      receivedAt: firstBody.receivedAt,
    });

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages WHERE sender = ? AND recipient = ?",
    )
      .bind(ADDRESS, RECIPIENT)
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("creates a new request after unblock with no cooldown", async () => {
    // 解除后原 pending 不复活，立即可以发起新的首条请求。
    const session = await login();
    await env.DB.prepare("DELETE FROM requests").run();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO blocks (blocker, blocked, blocked_at, unblocked_at, cooldown_until)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(RECIPIENT, ADDRESS, now - 2_000, now - 1_000, now + 60_000)
      .run();

    const envelope = buildEnvelope();
    const response = await send(session.accessToken, envelope);
    expect(response.status).toBe(202);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages",
    ).first<{ count: number }>();
    expect(count?.count).toBe(1);
    const request = await env.DB.prepare(
      "SELECT state FROM requests WHERE from_address = ? AND to_address = ?",
    )
      .bind(ADDRESS, RECIPIENT)
      .first<{ state: string }>();
    expect(request?.state).toBe("requested");
  });

  it("still rejects an accepted-session message while an active block exists", async () => {
    // 已接受关系不能绕过未解除的拉黑：active block 返回 403 blocked。
    const session = await login();
    await env.DB.prepare(
      "INSERT INTO blocks (blocker, blocked, blocked_at) VALUES (?, ?, ?)",
    )
      .bind(RECIPIENT, ADDRESS, Date.now())
      .run();

    const response = await send(session.accessToken, buildEnvelope());
    expect(response.status).toBe(403);
    expect(
      (await response.json() as { error: { code: string } }).error.code,
    ).toBe("blocked");
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM messages",
    ).first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it("refuses the insert at SQL level when an active block exists", async () => {
    // 模拟「门禁读之后、插入之前被拉黑」：插入语句本身必须返回 0 行。
    await env.DB.prepare(
      "INSERT INTO blocks (blocker, blocked, blocked_at) VALUES (?, ?, ?)",
    )
      .bind(RECIPIENT, ADDRESS, Date.now())
      .run();

    const now = Date.now();
    const statement = messageInsertStatement(
      { DB: env.DB } as unknown as Env,
      {
        sender: ADDRESS,
        recipient: RECIPIENT,
        id: b64url(crypto.getRandomValues(new Uint8Array(16))),
        receivedAt: now,
        expireAt: now + 60_000,
        kind: 1,
        size: 64,
        envelope: new Uint8Array(64).fill(0xaa),
        requestPath: false,
        now,
      },
    );
    const result = await statement.run();
    expect(result.meta.changes).toBe(0);
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM messages").first<{
        count: number;
      }>())?.count,
    ).toBe(0);
  });

  it("records exactly one request when two first requests race", async () => {
    const session = await login();
    const recipientKey = secp256k1.getPublicKey(
      new Uint8Array(32).fill(0x98),
      true,
    );
    const raceRecipient = deriveAddress(recipientKey);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    )
      .bind(raceRecipient, Date.now())
      .run();

    const firstEnvelope = buildEnvelope({ to: raceRecipient });
    const secondEnvelope = buildEnvelope({ to: raceRecipient });
    const [first, second] = await Promise.all([
      send(session.accessToken, firstEnvelope),
      send(session.accessToken, secondEnvelope),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([202, 429]);

    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM messages").first<{
        count: number;
      }>())?.count,
    ).toBe(1);
    const requests = await env.DB.prepare(
      "SELECT from_address, to_address, state FROM requests WHERE to_address = ?",
    )
      .bind(raceRecipient)
      .all<{ from_address: string; to_address: string; state: string }>();
    expect(requests.results).toEqual([
      { from_address: ADDRESS, to_address: raceRecipient, state: "requested" },
    ]);
  });

  it("never leaves a request behind when a block races a first request", async () => {
    const session = await login();
    // 新请求 5 条/天：该用例最多 4 次并发发送。
    for (let index = 0; index < 4; index += 1) {
      const peer = deriveAddress(
        secp256k1.getPublicKey(new Uint8Array(32).fill(0xb0 + index), true),
      );
      await env.DB.prepare(
        "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
      )
        .bind(peer, Date.now())
        .run();

      const [sent, blocked] = await Promise.all([
        send(session.accessToken, buildEnvelope({ to: peer })),
        post(`/v1/block/${peer}`, {}, session.accessToken),
      ]);
      expect(blocked.status).toBe(200);
      // 先送后拉黑 → 202（消息被 block 批清理）；先拉黑后送 → 403 blocked。
      expect([202, 403]).toContain(sent.status);
      if (sent.status === 403) {
        expect(
          (await sent.json() as { error: { code: string } }).error.code,
        ).toBe("blocked");
      }

      const messages = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM messages WHERE sender = ? AND recipient = ?",
      )
        .bind(ADDRESS, peer)
        .first<{ count: number }>();
      expect(messages?.count).toBe(0);
      const requests = await env.DB.prepare(
        `SELECT COUNT(*) AS count FROM requests
          WHERE (from_address = ? AND to_address = ?)
             OR (from_address = ? AND to_address = ?)`,
      )
        .bind(ADDRESS, peer, peer, ADDRESS)
        .first<{ count: number }>();
      expect(requests?.count).toBe(0);
    }
  });

  it("limits new requests to 5 per sender per day", async () => {
    const session = await login();
    for (let index = 0; index < 5; index += 1) {
      const peer = deriveAddress(
        secp256k1.getPublicKey(new Uint8Array(32).fill(0xa0 + index), true),
      );
      await env.DB.prepare(
        "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
      )
        .bind(peer, Date.now())
        .run();
      expect((await send(session.accessToken, buildEnvelope({ to: peer }))).status).toBe(
        202,
      );
    }

    const sixthPeer = deriveAddress(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0xa5), true),
    );
    await env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    )
      .bind(sixthPeer, Date.now())
      .run();
    const limited = await send(
      session.accessToken,
      buildEnvelope({ to: sixthPeer }),
    );
    expect(limited.status).toBe(429);
    expect(
      (await limited.json() as { error: { code: string } }).error.code,
    ).toBe("rate_limited");
    // 未写入第六条请求（只数 requested，不计种子里的已接受关系）。
    expect(
      (await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM requests WHERE state = 'requested'",
      ).first<{ count: number }>())?.count,
    ).toBe(5);
  });

  it("limits new requests to 20 per sender per week", async () => {
    const session = await login();
    const now = Date.now();
    const windowMs = 7 * 24 * 60 * 60 * 1000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    await env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES ('msg_request_sender_week', ?, ?, 20)`,
    )
      .bind(ADDRESS, windowStart)
      .run();

    const peer = deriveAddress(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0xae), true),
    );
    await env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    )
      .bind(peer, now)
      .run();

    const response = await send(session.accessToken, buildEnvelope({ to: peer }));
    expect(response.status).toBe(429);
    expect(
      (await response.json() as { error: { code: string } }).error.code,
    ).toBe("rate_limited");
    expect(
      (await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM requests WHERE state = 'requested'",
      ).first<{ count: number }>())?.count,
    ).toBe(0);
  });

  it("admits only 5 of 6 concurrent first requests (atomic window counter)", async () => {
    const session = await login();
    const peers: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const peer = deriveAddress(
        secp256k1.getPublicKey(new Uint8Array(32).fill(0xc8 + index), true),
      );
      await env.DB.prepare(
        "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
      )
        .bind(peer, Date.now())
        .run();
      peers.push(peer);
    }

    const responses = await Promise.all(
      peers.map((peer) =>
        send(session.accessToken, buildEnvelope({ to: peer })),
      ),
    );
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);

    expect(
      (await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM requests WHERE state = 'requested'",
      ).first<{ count: number }>())?.count,
    ).toBe(5);
  });

  it("limits pending requests per recipient to 20", async () => {
    const session = await login();
    const recipientKey = secp256k1.getPublicKey(
      new Uint8Array(32).fill(0xad),
      true,
    );
    const busyRecipient = deriveAddress(recipientKey);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    )
      .bind(busyRecipient, Date.now())
      .run();

    const now = Date.now();
    const statements: D1PreparedStatement[] = [];
    for (let index = 0; index < 20; index += 1) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO requests
             (from_address, to_address, message_id, state, created_at, expires_at)
           VALUES (?, ?, ?, 'requested', ?, ?)`,
        ).bind(`peer-${index}`, busyRecipient, `msg-${index}`, now, now + 60_000),
      );
    }
    await env.DB.batch(statements);

    const response = await send(
      session.accessToken,
      buildEnvelope({ to: busyRecipient }),
    );
    expect(response.status).toBe(429);
    expect(
      (await response.json() as { error: { code: string } }).error.code,
    ).toBe("rate_limited");
  });

  it("requires an access token", async () => {
    const response = await send("", buildEnvelope());
    expect(response.status).toBe(401);
  });
});

describe("mailbox push (S1 best-effort)", () => {
  function fakeNamespace(
    handler: (event: MailboxEvent) => Promise<unknown>,
  ): MailboxNamespaceLike {
    const id = "mailbox-id" as unknown as DurableObjectId;
    return {
      idFromName: () => id,
      get: () => ({ notify: handler }),
    };
  }

  async function sendDirect(
    envelope: string,
    namespace: MailboxNamespaceLike,
    address: string = ADDRESS,
  ): Promise<Response> {
    const request = new Request(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope }),
    });
    return handleSendMessage(
      request,
      { DB: env.DB, MAILBOX: namespace } as unknown as Env,
      { address, tokenHash: "fake-token-hash", platform: "ios" },
    );
  }

  it("delivers exactly one wake-up per accepted message", async () => {
    const events: MailboxEvent[] = [];
    const namespace = fakeNamespace(async (event) => {
      events.push(event);
      return { accepted: true };
    });

    const envelope = buildEnvelope();
    const first = await sendDirect(envelope, namespace);
    expect(first.status).toBe(202);
    const body = (await first.json()) as { id: string; serverSeq: number };

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      id: body.id,
      serverSeq: body.serverSeq,
      receivedAt: expect.any(Number),
      request: false,
      sender: ADDRESS,
      to: RECIPIENT,
      envelope,
    });

    // 重复发送直接返回 202，不再推送。
    const duplicate = await sendDirect(envelope, namespace);
    expect(duplicate.status).toBe(202);
    expect(events).toHaveLength(1);
  });

  it("wakes the mailbox only once for concurrent duplicate sends", async () => {
    const events: MailboxEvent[] = [];
    const namespace = fakeNamespace(async (event) => {
      events.push(event);
      return { accepted: true };
    });

    const envelope = buildEnvelope();
    const [first, second] = await Promise.all([
      sendDirect(envelope, namespace),
      sendDirect(envelope, namespace),
    ]);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(events).toHaveLength(1);
  });

  it("flags first messages as requests", async () => {
    const recipientKey = secp256k1.getPublicKey(
      new Uint8Array(32).fill(0x99),
      true,
    );
    const requestRecipient = deriveAddress(recipientKey);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    )
      .bind(requestRecipient, Date.now())
      .run();

    const events: MailboxEvent[] = [];
    const namespace = fakeNamespace(async (event) => {
      events.push(event);
      return { accepted: true };
    });

    const response = await sendDirect(
      buildEnvelope({ to: requestRecipient }),
      namespace,
    );
    expect(response.status).toBe(202);
    expect(events).toHaveLength(1);
    expect(events[0]?.request).toBe(true);
  });

  it("still returns 202 with a complete D1 row when the mailbox throws", async () => {
    const namespace = fakeNamespace(async () => {
      throw new Error("mailbox unavailable");
    });

    const id = crypto.getRandomValues(new Uint8Array(16));
    const response = await sendDirect(buildEnvelope({ id }), namespace);
    expect(response.status).toBe(202);
    expect(((await response.json()) as { serverSeq: number }).serverSeq).toBe(1);

    const row = await env.DB.prepare(
      "SELECT recipient, server_seq, received_at, expire_at, length(envelope) AS length, acked_at FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(ADDRESS, b64url(id))
      .first<{
        recipient: string;
        server_seq: number;
        received_at: number;
        expire_at: number;
        length: number;
        acked_at: number | null;
      }>();
    expect(row?.recipient).toBe(RECIPIENT);
    expect(row?.server_seq).toBe(1);
    expect(row?.expire_at).toBeGreaterThan(row!.received_at);
    expect(row?.length).toBeGreaterThan(0);
    expect(row?.acked_at).toBeNull();
  });
});
