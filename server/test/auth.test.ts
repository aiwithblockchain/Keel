import { secp256k1 } from "@noble/curves/secp256k1.js";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { deriveAddress } from "../src/address";
import { handleVerify, loginSigningBytes } from "../src/auth";
import type { Env } from "../src/config";
import { REFRESH_IDEMPOTENCY_WINDOW_MS } from "../src/config";
import { sha256Hex } from "../src/tokens";

const BASE = "https://keel.test";
const PRIV = new Uint8Array(32).fill(0x11);
const PK = secp256k1.getPublicKey(PRIV, true);
const ADDRESS = deriveAddress(PK);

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

async function post(path: string, body: unknown): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface ChallengeResponse {
  challengeId: string;
  challenge: string;
  expiresAt: number;
  purpose: string;
  iat: number;
}

async function issueChallenge(): Promise<ChallengeResponse> {
  const response = await post("/v1/auth/challenge", { pk: b64url(PK) });
  expect(response.status).toBe(200);
  return (await response.json()) as ChallengeResponse;
}

function signChallenge(challenge: string, iat: number): string {
  const signingBytes = loginSigningBytes({
    publicKey: PK,
    challenge: fromB64url(challenge),
    iat,
  });
  return b64url(secp256k1.sign(signingBytes, PRIV));
}

async function login(): Promise<{
  address: string;
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
  isNewAccount: boolean;
}> {
  const issued = await issueChallenge();
  const response = await post("/v1/auth/verify", {
    challengeId: issued.challengeId,
    sig: signChallenge(issued.challenge, issued.iat),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    address: string;
    accessToken: string;
    accessExpiresAt: number;
    refreshToken: string;
    refreshExpiresAt: number;
    isNewAccount: boolean;
  };
}

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  // 测试共享同一份 storage；每个用例从干净的限流窗口开始。
  await env.DB.prepare("DELETE FROM rate_counters").run();
});

describe("POST /v1/auth/challenge", () => {
  it("issues a 32-byte challenge bound to pk, address and purpose", async () => {
    const issued = await issueChallenge();
    expect(issued.purpose).toBe("login");
    expect(issued.challengeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(issued.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fromB64url(issued.challenge)).toHaveLength(32);
    expect(issued.expiresAt).toBeGreaterThan(Date.now());
    expect(issued.iat).toBe(Math.floor(issued.expiresAt / 1000) - 300);

    const row = await env.DB.prepare(
      "SELECT pk, challenge, address, purpose, iat FROM challenges WHERE challenge_id = ?",
    )
      .bind(issued.challengeId)
      .first<{
        pk: string;
        challenge: string;
        address: string;
        purpose: string;
        iat: number;
      }>();
    expect(row?.purpose).toBe("login");
    expect(row?.pk).toBe(b64url(PK));
    expect(row?.challenge).toBe(issued.challenge);
    expect(row?.address).toBe(ADDRESS);
    expect(row?.iat).toBe(issued.iat);
  });

  it("rejects an invalid public key with 400", async () => {
    const response = await post("/v1/auth/challenge", {
      pk: b64url(new Uint8Array(32)),
    });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: { code: string } }).error.code).toBe(
      "invalid_request",
    );
  });

  it("limits challenge issuance to 10 per hour (429 + Retry-After)", async () => {
    for (let i = 0; i < 10; i += 1) {
      const response = await post("/v1/auth/challenge", { pk: b64url(PK) });
      expect(response.status).toBe(200);
    }
    const limited = await post("/v1/auth/challenge", { pk: b64url(PK) });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(
      (await limited.json() as { error: { code: string } }).error.code,
    ).toBe("rate_limited");
  });
});

describe("POST /v1/auth/verify", () => {
  it("logs in, creates the account and issues tokens", async () => {
    const result = await login();
    expect(result.address).toBe(ADDRESS);
    expect(result.isNewAccount).toBe(true);
    expect(result.accessToken.length).toBeGreaterThanOrEqual(40);
    expect(result.refreshToken.length).toBeGreaterThanOrEqual(40);

    const account = await env.DB.prepare(
      "SELECT 1 AS found FROM accounts WHERE address = ?",
    )
      .bind(ADDRESS)
      .first<{ found: number }>();
    expect(account?.found).toBe(1);

    const accessRow = await env.DB.prepare(
      "SELECT address FROM access_tokens WHERE token_hash = ?",
    )
      .bind(await sha256Hex(result.accessToken))
      .first<{ address: string }>();
    expect(accessRow?.address).toBe(ADDRESS);
  });

  it("marks existing accounts as not new and keeps profile fields", async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO accounts (address, display_name, avatar_key, updated_at) VALUES (?, ?, ?, ?)",
    )
      .bind(ADDRESS, "Alice", "avatar-key", Date.now())
      .run();

    const result = await login();
    expect(result.isNewAccount).toBe(false);

    const account = await env.DB.prepare(
      "SELECT display_name, avatar_key FROM accounts WHERE address = ?",
    )
      .bind(ADDRESS)
      .first<{ display_name: string; avatar_key: string }>();
    expect(account?.display_name).toBe("Alice");
    expect(account?.avatar_key).toBe("avatar-key");
  });

  it("rejects a reused challenge with 401", async () => {
    const issued = await issueChallenge();
    const sig = signChallenge(issued.challenge, issued.iat);

    const first = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig,
    });
    expect(first.status).toBe(200);

    const second = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig,
    });
    expect(second.status).toBe(401);
    expect((await second.json() as { error: { code: string } }).error.code).toBe(
      "unauthorized",
    );
  });

  it("consumes the challenge even when the signature is wrong", async () => {
    const issued = await issueChallenge();
    const wrongPriv = new Uint8Array(32).fill(0x22);
    const signingBytes = loginSigningBytes({
      publicKey: PK,
      challenge: fromB64url(issued.challenge),
      iat: issued.iat,
    });
    const wrongSig = b64url(secp256k1.sign(signingBytes, wrongPriv));

    const response = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig: wrongSig,
    });
    expect(response.status).toBe(401);

    const row = await env.DB.prepare(
      "SELECT consumed_at FROM challenges WHERE challenge_id = ?",
    )
      .bind(issued.challengeId)
      .first<{ consumed_at: number | null }>();
    expect(row?.consumed_at).not.toBeNull();
  });

  it("rejects high-S signatures with 401", async () => {
    const issued = await issueChallenge();
    const signingBytes = loginSigningBytes({
      publicKey: PK,
      challenge: fromB64url(issued.challenge),
      iat: issued.iat,
    });
    const lowSig = secp256k1.sign(signingBytes, PRIV);

    const n = secp256k1.Point.Fn.ORDER;
    const sLow = BigInt(
      "0x" + [...lowSig.slice(32)].map((b) => b.toString(16).padStart(2, "0")).join(""),
    );
    const sHigh = (n - sLow).toString(16).padStart(64, "0");
    const highSig = Uint8Array.from([
      ...lowSig.slice(0, 32),
      ...sHigh.match(/.{2}/g)!.map((pair) => Number.parseInt(pair, 16)),
    ]);

    const response = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig: b64url(highSig),
    });
    expect(response.status).toBe(401);
  });

  it("rejects an expired challenge with 401", async () => {
    const challengeId = crypto.randomUUID();
    const challengeBytes = crypto.getRandomValues(new Uint8Array(32));
    const issuedAt = Date.now() - 10 * 60 * 1000;
    const expiresAt = Date.now() - 5 * 60 * 1000;
    await env.DB.prepare(
      `INSERT INTO challenges
         (challenge_id, pk, challenge, address, purpose, issued_at, expires_at)
       VALUES (?, ?, ?, ?, 'login', ?, ?)`,
    )
      .bind(
        challengeId,
        b64url(PK),
        b64url(challengeBytes),
        ADDRESS,
        issuedAt,
        expiresAt,
      )
      .run();

    const iat = Math.floor(issuedAt / 1000);
    const response = await post("/v1/auth/verify", {
      challengeId,
      sig: b64url(
        secp256k1.sign(
          loginSigningBytes({ publicKey: PK, challenge: challengeBytes, iat }),
          PRIV,
        ),
      ),
    });
    expect(response.status).toBe(401);
  });

  it("rejects a signature made with a different iat (server iat is authoritative)", async () => {
    const issued = await issueChallenge();
    const sig = signChallenge(issued.challenge, issued.iat + 1);
    const response = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig,
    });
    expect(response.status).toBe(401);
  });

  it("rejects malformed signature fields with 400", async () => {
    const issued = await issueChallenge();
    const response = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig: b64url(new Uint8Array(63)),
    });
    expect(response.status).toBe(400);
  });

  it("stores only refresh token hashes, never the plaintext", async () => {
    const result = await login();
    const plaintextRow = await env.DB.prepare(
      "SELECT token_hash FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(result.refreshToken)
      .first();
    expect(plaintextRow).toBeNull();

    const hashedRow = await env.DB.prepare(
      "SELECT address FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(await sha256Hex(result.refreshToken))
      .first<{ address: string }>();
    expect(hashedRow?.address).toBe(ADDRESS);
  });

  it("revokes the previous refresh family on a new login (single device)", async () => {
    const first = await login();
    const firstHash = await sha256Hex(first.refreshToken);

    const second = await login();
    expect(second.isNewAccount).toBe(false);

    const oldRow = await env.DB.prepare(
      "SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(firstHash)
      .first<{ revoked_at: number | null }>();
    expect(oldRow?.revoked_at).not.toBeNull();
  });

  it("rejects a used challenge after its record is cleaned (no replay window)", async () => {
    const issued = await issueChallenge();
    const sig = signChallenge(issued.challenge, issued.iat);
    const first = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig,
    });
    expect(first.status).toBe(200);

    // 模拟保留期清理：记录不存在时同样拒绝，不是只有 consumed_at 才拒。
    await env.DB.prepare("DELETE FROM challenges WHERE challenge_id = ?")
      .bind(issued.challengeId)
      .run();

    const replay = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig,
    });
    expect(replay.status).toBe(401);
    expect((await replay.json() as { error: { code: string } }).error.code).toBe(
      "unauthorized",
    );
  });

  it("rejects unknown challenge ids with 401", async () => {
    const response = await post("/v1/auth/verify", {
      challengeId: crypto.randomUUID(),
      sig: b64url(new Uint8Array(64)),
    });
    expect(response.status).toBe(401);
  });

  it("access token authenticates directory", async () => {
    const result = await login();
    const response = await SELF.fetch(`${BASE}/v1/directory/${ADDRESS}`, {
      headers: { authorization: `Bearer ${result.accessToken}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      address: ADDRESS,
      exists: true,
      suites: [1],
    });
  });

  it("rejects an access token removed by cleanup with 401", async () => {
    const result = await login();
    await env.DB.prepare("DELETE FROM access_tokens WHERE token_hash = ?")
      .bind(await sha256Hex(result.accessToken))
      .run();

    const response = await SELF.fetch(`${BASE}/v1/directory/${ADDRESS}`, {
      headers: { authorization: `Bearer ${result.accessToken}` },
    });
    expect(response.status).toBe(401);
    expect((await response.json() as { error: { code: string } }).error.code).toBe(
      "unauthorized",
    );
  });
});

interface TokenResponse {
  address: string;
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
}

async function refreshWith(token: string): Promise<Response> {
  return post("/v1/auth/refresh", { refreshToken: token });
}

function bytesOf(value: ArrayBuffer | number[]): Uint8Array {
  return value instanceof ArrayBuffer ? new Uint8Array(value) : Uint8Array.from(value);
}

describe("POST /v1/auth/refresh", () => {
  it("rotates the refresh token and seals the successor for the idempotency window", async () => {
    const session = await login();
    const response = await refreshWith(session.refreshToken);
    expect(response.status).toBe(200);

    const rotated = (await response.json()) as TokenResponse;
    expect(rotated.address).toBe(ADDRESS);
    expect(rotated.refreshToken).not.toBe(session.refreshToken);
    expect(rotated.accessToken).not.toBe(session.accessToken);
    // 30 天绝对上限：轮换不延长到期。
    expect(rotated.refreshExpiresAt).toBe(session.refreshExpiresAt);

    const oldHash = await sha256Hex(session.refreshToken);
    const oldRow = await env.DB.prepare(
      "SELECT rotated_at FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(oldHash)
      .first<{ rotated_at: number | null }>();
    expect(oldRow?.rotated_at).not.toBeNull();

    const rotation = await env.DB.prepare(
      "SELECT new_hash, new_token_ct, new_token_iv, rotation_id, rotated_at, idem_until FROM refresh_rotations WHERE old_hash = ?",
    )
      .bind(oldHash)
      .first<{
        new_hash: string;
        new_token_ct: ArrayBuffer | number[];
        new_token_iv: ArrayBuffer | number[];
        rotation_id: string;
        rotated_at: number;
        idem_until: number;
      }>();
    expect(rotation?.new_hash).toBe(await sha256Hex(rotated.refreshToken));
    // IV 独立存放 12B；密文 = 43B token + 16B GCM tag。
    expect(bytesOf(rotation!.new_token_iv).length).toBe(12);
    expect(bytesOf(rotation!.new_token_ct).length).toBe(43 + 16);
    expect(rotation!.rotation_id).toBeTypeOf("string");
    expect(rotation!.idem_until - rotation!.rotated_at).toBe(
      REFRESH_IDEMPOTENCY_WINDOW_MS,
    );
  });

  it("returns the same successor when the old token is replayed within the window", async () => {
    const session = await login();
    const first = (await (await refreshWith(session.refreshToken)).json()) as TokenResponse;
    const secondResponse = await refreshWith(session.refreshToken);
    expect(secondResponse.status).toBe(200);

    const second = (await secondResponse.json()) as TokenResponse;
    expect(second.refreshToken).toBe(first.refreshToken);
  });

  it("replays a rotated token after a suspended-client gap longer than the old 30s window", async () => {
    const session = await login();
    const first = (await (await refreshWith(session.refreshToken)).json()) as TokenResponse;
    const oldHash = await sha256Hex(session.refreshToken);
    const now = Date.now();
    const rotatedAt = now - 5 * 60 * 1000;

    // Simulate the response being lost while the app was suspended: the
    // rotation happened 5 minutes ago, which used to be outside the 30s window.
    await env.DB.prepare(
      "UPDATE refresh_rotations SET rotated_at = ?, idem_until = ? WHERE old_hash = ?",
    )
      .bind(rotatedAt, rotatedAt + REFRESH_IDEMPOTENCY_WINDOW_MS, oldHash)
      .run();

    const replay = await refreshWith(session.refreshToken);
    expect(replay.status).toBe(200);
    const second = (await replay.json()) as TokenResponse;
    expect(second.refreshToken).toBe(first.refreshToken);
  });

  it("serves two concurrent requests with the same successor", async () => {
    const session = await login();
    const [a, b] = await Promise.all([
      refreshWith(session.refreshToken),
      refreshWith(session.refreshToken),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const first = (await a.json()) as TokenResponse;
    const second = (await b.json()) as TokenResponse;
    expect(first.refreshToken).toBe(second.refreshToken);

    // 只有一个赢家：恰好一条 rotation，且该行带 rotation_id 胜者标记。
    const oldHash = await sha256Hex(session.refreshToken);
    const rotations = await env.DB.prepare(
      "SELECT rotation_id FROM refresh_rotations WHERE old_hash = ?",
    )
      .bind(oldHash)
      .all<{ rotation_id: string | null }>();
    expect(rotations.results).toHaveLength(1);
    expect(rotations.results[0]?.rotation_id).toBeTypeOf("string");

    const oldRow = await env.DB.prepare(
      "SELECT rotated_at FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(oldHash)
      .first<{ rotated_at: number | null }>();
    expect(oldRow?.rotated_at).not.toBeNull();

    // 败者不追加后继：family 内只有旧 token 与胜者的后继两行。
    const family = await env.DB.prepare(
      "SELECT family_id FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(oldHash)
      .first<{ family_id: string }>();
    const familyRows = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM refresh_tokens WHERE family_id = ?",
    )
      .bind(family!.family_id)
      .first<{ count: number }>();
    expect(familyRows?.count).toBe(2);
  });

  it("lazily cleans expired rotation records on refresh", async () => {
    const session = await login();
    const rotated = (await (await refreshWith(session.refreshToken)).json()) as TokenResponse;
    const oldHash = await sha256Hex(session.refreshToken);

    await env.DB.prepare(
      "UPDATE refresh_rotations SET idem_until = ? WHERE old_hash = ?",
    )
      .bind(Date.now() - 1, oldHash)
      .run();

    // 下一次 refresh（用有效后继）触发读时清理。
    const response = await refreshWith(rotated.refreshToken);
    expect(response.status).toBe(200);

    const remaining = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM refresh_rotations WHERE old_hash = ?",
    )
      .bind(oldHash)
      .first<{ count: number }>();
    expect(remaining?.count).toBe(0);
  });

  it("rejects a used token after its rotation record is cleaned, revoking the family", async () => {
    const session = await login();
    const rotated = (await (await refreshWith(session.refreshToken)).json()) as TokenResponse;
    const oldHash = await sha256Hex(session.refreshToken);

    // Cron/读时清理掉幂等记录后，旧 hash 仍因 rotated_at 永久标记而判为已用。
    await env.DB.prepare("DELETE FROM refresh_rotations WHERE old_hash = ?")
      .bind(oldHash)
      .run();

    const replay = await refreshWith(session.refreshToken);
    expect(replay.status).toBe(401);

    const family = await env.DB.prepare(
      "SELECT family_id FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(oldHash)
      .first<{ family_id: string }>();
    const active = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM refresh_tokens WHERE family_id = ? AND revoked_at IS NULL",
    )
      .bind(family!.family_id)
      .first<{ count: number }>();
    expect(active?.count).toBe(0);

    // 后继也被 family 吊销连带失效。
    expect((await refreshWith(rotated.refreshToken)).status).toBe(401);
  });

  it("revokes the whole family on reuse outside the window", async () => {
    const session = await login();
    const first = (await (await refreshWith(session.refreshToken)).json()) as TokenResponse;

    const oldHash = await sha256Hex(session.refreshToken);
    await env.DB.prepare(
      "UPDATE refresh_rotations SET idem_until = ? WHERE old_hash = ?",
    )
      .bind(Date.now() - 1, oldHash)
      .run();

    const replay = await refreshWith(session.refreshToken);
    expect(replay.status).toBe(401);

    // family 已吊销：后继也不能再用。
    const successorUsage = await refreshWith(first.refreshToken);
    expect(successorUsage.status).toBe(401);

    const family = await env.DB.prepare(
      "SELECT family_id FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(oldHash)
      .first<{ family_id: string }>();
    const active = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM refresh_tokens WHERE family_id = ? AND revoked_at IS NULL",
    )
      .bind(family!.family_id)
      .first<{ count: number }>();
    expect(active?.count).toBe(0);
  });

  it("rejects unknown, revoked and malformed refresh tokens", async () => {
    const unknown = await refreshWith("not-a-real-refresh-token");
    expect(unknown.status).toBe(401);

    const first = await login();
    await login(); // 新登录吊销旧 family（单设备）
    const revoked = await refreshWith(first.refreshToken);
    expect(revoked.status).toBe(401);

    const malformed = await post("/v1/auth/refresh", {});
    expect(malformed.status).toBe(400);
  });

  it("issues an access token accepted by directory", async () => {
    const session = await login();
    const rotated = (await (await refreshWith(session.refreshToken)).json()) as TokenResponse;
    const response = await SELF.fetch(`${BASE}/v1/directory/${ADDRESS}`, {
      headers: { authorization: `Bearer ${rotated.accessToken}` },
    });
    expect(response.status).toBe(200);
  });
});

describe("POST /v1/auth/verify session replacement", () => {
  it("does not warn when the hub notification succeeds", async () => {
    const issued = await issueChallenge();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const response = await handleVerify(
        new Request(`${BASE}/v1/auth/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            challengeId: issued.challengeId,
            sig: signChallenge(issued.challenge, issued.iat),
          }),
        }),
        env as unknown as Env,
      );

      expect(response.status).toBe(200);
      const lines = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(
        lines.some((text) => text.includes("session_replaced_failed")),
      ).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps the login and logs a redacted warning when the hub notification fails", async () => {
    const issued = await issueChallenge();
    // 只让顶号通知失败：其余绑定（DB 等）保持真实。
    const failingEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "MAILBOX") {
          return {
            idFromName: (name: string) => target.MAILBOX.idFromName(name),
            get() {
              throw new Error("hub unavailable");
            },
          };
        }
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const response = await handleVerify(
        new Request(`${BASE}/v1/auth/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            challengeId: issued.challengeId,
            sig: signChallenge(issued.challenge, issued.iat),
          }),
        }),
        failingEnv,
      );

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        address: string;
        accessToken: string;
      };
      expect(body.address).toBe(ADDRESS);

      const line = warnSpy.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.includes("session_replaced_failed"));
      expect(line).toBeDefined();
      expect(line).toContain("scope=login");
      expect(line).toContain(
        `address_sha256_16=${(await sha256Hex(ADDRESS)).slice(0, 16)}`,
      );
      expect(line).toContain("hub unavailable");
      expect(line).not.toContain(ADDRESS);
      expect(line).not.toContain(body.accessToken);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
