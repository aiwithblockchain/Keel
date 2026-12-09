import { secp256k1 } from "@noble/curves/secp256k1.js";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { deriveAddress } from "../src/address";
import { sha256Hex } from "../src/tokens";

const BASE = "https://keel.test";
const ACCESS_TOKEN = "directory-test-access-token";
const PRIV = new Uint8Array(32).fill(0x11);
const ADDRESS = deriveAddress(secp256k1.getPublicKey(PRIV, true));
const UNKNOWN = deriveAddress(
  secp256k1.getPublicKey(new Uint8Array(32).fill(0x22), true),
);

async function lookup(address: string): Promise<Response> {
  return SELF.fetch(`${BASE}/v1/directory/${address}`, {
    headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
  });
}

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  // 目录测试直接预置 access token（verify 流程在 auth.test.ts 覆盖）。
  await env.DB.prepare(
    "INSERT INTO access_tokens (token_hash, address, issued_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(
      await sha256Hex(ACCESS_TOKEN),
      ADDRESS,
      Date.now(),
      Date.now() + 60 * 60 * 1000,
    )
    .run();
});

beforeEach(async () => {
  // 测试共享同一份 storage；每个用例从干净的限流窗口开始。
  await env.DB.prepare("DELETE FROM rate_counters").run();
});

describe("GET /v1/directory/{addr}", () => {
  it("returns exists:true and suites:[1] for a registered address", async () => {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    )
      .bind(ADDRESS, Date.now())
      .run();

    const response = await lookup(ADDRESS);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      address: ADDRESS,
      exists: true,
      suites: [1],
    });
  });

  it("returns exists:false and suites:[] for an unknown valid address", async () => {
    const response = await lookup(UNKNOWN);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      address: UNKNOWN,
      exists: false,
      suites: [],
    });
  });

  it("rejects invalid addresses with 400 invalid_request", async () => {
    const response = await lookup("keel1notanaddress");
    expect(response.status).toBe(400);
    expect((await response.json() as { error: { code: string } }).error.code).toBe(
      "invalid_request",
    );
  });

  it("rejects mixed-case addresses with 400 instead of normalizing them", async () => {
    const mixed = ADDRESS.slice(0, 10) + ADDRESS.slice(10).toUpperCase();
    const response = await lookup(mixed);
    expect(response.status).toBe(400);
    expect((await response.json() as { error: { code: string } }).error.code).toBe(
      "invalid_request",
    );
  });

  it("accepts uppercase addresses and returns canonical lowercase", async () => {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO accounts (address, updated_at) VALUES (?, ?)",
    )
      .bind(ADDRESS, Date.now())
      .run();

    const response = await lookup(ADDRESS.toUpperCase());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { address: string; exists: boolean };
    expect(body.address).toBe(ADDRESS);
    expect(body.exists).toBe(true);
  });

  it("requires a valid access token", async () => {
    const missing = await SELF.fetch(`${BASE}/v1/directory/${ADDRESS}`);
    expect(missing.status).toBe(401);

    const forged = await SELF.fetch(`${BASE}/v1/directory/${ADDRESS}`, {
      headers: { authorization: "Bearer not-a-real-token" },
    });
    expect(forged.status).toBe(401);
  });

  it("rejects expired access tokens with 401", async () => {
    const expired = "expired-access-token";
    await env.DB.prepare(
      "INSERT INTO access_tokens (token_hash, address, issued_at, expires_at) VALUES (?, ?, ?, ?)",
    )
      .bind(await sha256Hex(expired), ADDRESS, Date.now() - 1000, Date.now() - 1)
      .run();

    const response = await SELF.fetch(`${BASE}/v1/directory/${ADDRESS}`, {
      headers: { authorization: `Bearer ${expired}` },
    });
    expect(response.status).toBe(401);
  });

  it("limits directory lookups to 60 per hour (429 + Retry-After)", async () => {
    for (let i = 0; i < 60; i += 1) {
      const response = await lookup(ADDRESS);
      expect(response.status).toBe(200);
    }
    const limited = await lookup(ADDRESS);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(
      (await limited.json() as { error: { code: string } }).error.code,
    ).toBe("rate_limited");
  });
});
