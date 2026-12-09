import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { openToken, sealAad, sealToken } from "../src/seal";

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("refresh successor sealing (AES-256-GCM)", () => {
  it("round-trips with matching AAD", async () => {
    const aad = sealAad("hash-old", "family-1");
    const sealed = await sealToken(env, "successor-token", aad);
    expect(sealed.iv.length).toBe(12);
    expect(await openToken(env, sealed.iv, sealed.ciphertext, aad)).toBe(
      "successor-token",
    );
  });

  it("fails when the AAD is bound to a different family", async () => {
    const sealed = await sealToken(
      env,
      "successor-token",
      sealAad("hash-old", "family-1"),
    );
    await expect(
      openToken(
        env,
        sealed.iv,
        sealed.ciphertext,
        sealAad("hash-old", "family-2"),
      ),
    ).rejects.toThrow();
  });

  it("fails with a wrong IV", async () => {
    const aad = sealAad("hash-old", "family-1");
    const sealed = await sealToken(env, "successor-token", aad);
    await expect(
      openToken(env, new Uint8Array(12), sealed.ciphertext, aad),
    ).rejects.toThrow();
  });

  it("uses a fresh IV per seal (no nonce reuse)", async () => {
    const aad = sealAad("hash-old", "family-1");
    const first = await sealToken(env, "same-plaintext", aad);
    const second = await sealToken(env, "same-plaintext", aad);
    expect(hex(first.iv)).not.toBe(hex(second.iv));
    expect(hex(first.ciphertext)).not.toBe(hex(second.ciphertext));
  });
});
