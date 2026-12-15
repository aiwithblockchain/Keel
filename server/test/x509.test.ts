/**
 * x509 链验证与 JWS 验签单测：全部用自建 CA 与合成 JWS，不依赖 Apple 网络。
 */
import { describe, expect, it } from "vitest";

import {
  APPLE_ROOT_CA_G3_DER,
  APPLE_ROOT_CA_G3_SHA256,
  X509Error,
  parseCertificate,
  verifyCertificateChain,
  verifyX5cJws,
} from "../src/x509";
import { createTestChain } from "./x509-fixture";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

describe("verifyX5cJws", () => {
  it("verifies a synthetic chain and returns the payload", async () => {
    const chain = await createTestChain();
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    const payload = await verifyX5cJws(jws, Date.now(), {
      trustedRoots: [chain.rootDer],
    });
    expect(payload).toEqual({ notificationType: "DID_RENEW" });
  });

  it("accepts a chain without the root when it chains to the pinned root", async () => {
    const chain = await createTestChain({ omitRoot: true });
    const jws = await chain.signJws({ subtype: "INITIAL_BUY" });
    const payload = await verifyX5cJws(jws, Date.now(), {
      trustedRoots: [chain.rootDer],
    });
    expect(payload).toEqual({ subtype: "INITIAL_BUY" });
  });

  it("rejects an untrusted root by default (Apple pinning)", async () => {
    const chain = await createTestChain();
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    await expect(verifyX5cJws(jws, Date.now())).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects a tampered certificate signature", async () => {
    const chain = await createTestChain({ tamperLeafSignature: true });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(jws, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects an expired leaf certificate", async () => {
    const now = Date.now();
    const chain = await createTestChain({
      leafNotBefore: now - 2 * 86_400_000,
      leafNotAfter: now - 86_400_000,
    });
    const jws = await chain.signJws({ notificationType: "EXPIRED" });
    await expect(
      verifyX5cJws(jws, now, { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects a broken issuer/subject chain", async () => {
    const chain = await createTestChain({ breakLeafIssuer: true });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(jws, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects a tampered JWS signature", async () => {
    const chain = await createTestChain();
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    const parts = jws.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -4)}AAAA`;
    await expect(
      verifyX5cJws(tampered, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects malformed JWS and non-ES256 algorithms", async () => {
    await expect(verifyX5cJws("not-a-jws", Date.now())).rejects.toBeInstanceOf(
      X509Error,
    );

    const chain = await createTestChain({ alg: "RS256" });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(jws, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("pins the real Apple Root CA G3 fingerprint", async () => {
    expect(APPLE_ROOT_CA_G3_SHA256).toBe(
      "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179",
    );
    expect(await sha256Hex(APPLE_ROOT_CA_G3_DER)).toBe(APPLE_ROOT_CA_G3_SHA256);
  });

  it("requires the Apple leaf extension on the leaf, not an EKU", async () => {
    const missing = await createTestChain({ leafAppleExtension: null });
    const missingJws = await missing.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(missingJws, Date.now(), { trustedRoots: [missing.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    // Apple 参考实现的 testInvalidOIDLeaf：6.11.2 不是合法叶 OID。
    const wrong = await createTestChain({
      leafAppleExtension: "1.2.840.113635.100.6.11.2",
    });
    const wrongJws = await wrong.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(wrongJws, Date.now(), { trustedRoots: [wrong.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    // 扩展必须非 critical。
    const critical = await createTestChain({ leafExtensionCritical: true });
    const criticalJws = await critical.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(criticalJws, Date.now(), { trustedRoots: [critical.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("requires the Apple intermediate extension and rejects wrong OIDs", async () => {
    const missing = await createTestChain({ intermediateAppleExtension: null });
    const missingJws = await missing.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(missingJws, Date.now(), { trustedRoots: [missing.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    // Apple 参考实现的 testInvalidOIDIntermediate：6.2.2 非法。
    const wrong = await createTestChain({
      intermediateAppleExtension: "1.2.840.113635.100.6.2.2",
    });
    const wrongJws = await wrong.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(wrongJws, Date.now(), { trustedRoots: [wrong.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    // 与叶对称：中间扩展 critical 也拒。
    const critical = await createTestChain({
      intermediateExtensionCritical: true,
    });
    const criticalJws = await critical.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(criticalJws, Date.now(), { trustedRoots: [critical.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("accepts an intermediate certificate signed with SHA-384", async () => {
    const chain = await createTestChain({ intermediateSigSha384: true });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    const payload = await verifyX5cJws(jws, Date.now(), {
      trustedRoots: [chain.rootDer],
    });
    expect(payload).toEqual({ notificationType: "DID_RENEW" });
  });

  it("rejects a tampered Apple root and a chain pinned to it", async () => {
    const tampered = APPLE_ROOT_CA_G3_DER.slice();
    tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
    expect(await sha256Hex(tampered)).not.toBe(APPLE_ROOT_CA_G3_SHA256);

    const chain = await createTestChain();
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(jws, Date.now(), { trustedRoots: [tampered] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects x5c with one entry or more than three entries", async () => {
    const chain = await createTestChain();
    const short = await chain.signJws({ notificationType: "DID_RENEW" }, {
      x5c: [chain.chainBase64[0]!],
    });
    await expect(
      verifyX5cJws(short, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    // 非根证书最多 2 张：4 张（含两层中间）直接拒绝。
    const deep = await createTestChain({ extraIntermediate: true });
    const long = await deep.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(long, Date.now(), { trustedRoots: [deep.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects more than two non-root certificates when calling the chain verifier directly", async () => {
    // leaf + 2 intermediates + root = 3 张非根，超过 Apple 的 ≤2。
    const four = await createTestChain({ extraIntermediate: true });
    await expect(
      verifyCertificateChain(four.chainDer, Date.now(), {
        trustedRoots: [four.rootDer],
      }),
    ).rejects.toBeInstanceOf(X509Error);

    const five = await createTestChain({ extraIntermediates: 2 });
    await expect(
      verifyCertificateChain(five.chainDer, Date.now(), {
        trustedRoots: [five.rootDer],
      }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects non-base64 x5c entries", async () => {
    const chain = await createTestChain();
    const jws = await chain.signJws({ notificationType: "DID_RENEW" }, {
      x5c: [chain.chainBase64[0]!, "!!!not-base64!!!"],
    });
    await expect(
      verifyX5cJws(jws, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects reversed chains and duplicated certificates", async () => {
    const chain = await createTestChain();
    const reversed = await chain.signJws({ notificationType: "DID_RENEW" }, {
      x5c: [...chain.chainBase64].reverse(),
    });
    await expect(
      verifyX5cJws(reversed, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    const duplicated = await chain.signJws({ notificationType: "DID_RENEW" }, {
      x5c: [chain.chainBase64[0]!, chain.chainBase64[0]!, chain.chainBase64[2]!],
    });
    await expect(
      verifyX5cJws(duplicated, Date.now(), { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("accepts a P-384 intermediate in the chain", async () => {
    const chain = await createTestChain({ intermediateCurve: "P-384" });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    const payload = await verifyX5cJws(jws, Date.now(), {
      trustedRoots: [chain.rootDer],
    });
    expect(payload).toEqual({ notificationType: "DID_RENEW" });
  });

  // 证书时间只到秒：now 先截到整秒，否则毫秒会让 notAfter 显得早于 now。
  it("treats notBefore equal to now as valid", async () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const chain = await createTestChain({ leafNotBefore: now });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    const payload = await verifyX5cJws(jws, now, { trustedRoots: [chain.rootDer] });
    expect(payload).toEqual({ notificationType: "DID_RENEW" });
  });

  it("treats notAfter equal to now as valid", async () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const chain = await createTestChain({ leafNotAfter: now });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    const payload = await verifyX5cJws(jws, now, { trustedRoots: [chain.rootDer] });
    expect(payload).toEqual({ notificationType: "DID_RENEW" });
  });

  it("parses UTCTime up to 2049 and GeneralizedTime from 2050", async () => {
    const utcChain = await createTestChain({ leafNotAfter: Date.UTC(2049, 5, 1) });
    expect(parseCertificate(utcChain.chainDer[0]!).notAfter).toBe(
      Date.UTC(2049, 5, 1),
    );

    const generalizedChain = await createTestChain({
      leafNotAfter: Date.UTC(2050, 5, 1),
    });
    expect(parseCertificate(generalizedChain.chainDer[0]!).notAfter).toBe(
      Date.UTC(2050, 5, 1),
    );
  });

  it("rejects a non-CA issuer, missing keyCertSign, and pathLen violations", async () => {
    const nonCa = await createTestChain({ intermediateCaFalse: true });
    const nonCaJws = await nonCa.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(nonCaJws, Date.now(), { trustedRoots: [nonCa.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    const badUsage = await createTestChain({ intermediateBadKeyUsage: true });
    const badUsageJws = await badUsage.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(badUsageJws, Date.now(), { trustedRoots: [badUsage.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);

    const pathLen = await createTestChain({ rootPathLen: 0 });
    const pathLenJws = await pathLen.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(pathLenJws, Date.now(), { trustedRoots: [pathLen.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });

  it("rejects an expired root certificate", async () => {
    const now = Date.now();
    const chain = await createTestChain({
      rootNotBefore: Date.UTC(2020, 0, 1),
      rootNotAfter: now - 86_400_000,
    });
    const jws = await chain.signJws({ notificationType: "DID_RENEW" });
    await expect(
      verifyX5cJws(jws, now, { trustedRoots: [chain.rootDer] }),
    ).rejects.toBeInstanceOf(X509Error);
  });
});
