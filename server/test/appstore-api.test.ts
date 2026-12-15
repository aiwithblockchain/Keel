/**
 * App Store Server API 客户端（P2）：JWT 形状与签名、交易解析、host 回退、失败关闭。
 * 全部用合成密钥与假 fetch，不依赖真实 Apple。
 */
import { describe, expect, it } from "vitest";

import {
  AppStoreInvalidTransactionError,
  AppStoreUnavailableError,
  buildAppStoreJwt,
  fetchLatestSubscriptionTransaction,
  fetchTransaction,
  type AppStoreEnv,
} from "../src/appstore-api";
import { base64UrlDecode, base64UrlEncode } from "../src/encoding";

const TEST_BUNDLE_ID = "com.huaxia.keel";

interface TestKey {
  env: AppStoreEnv;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

async function makeTestKey(): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  if (!(exported instanceof ArrayBuffer)) {
    throw new Error("expected pkcs8 ArrayBuffer");
  }
  const pkcs8 = new Uint8Array(exported);
  return {
    env: {
      APPSTORE_KEY_ID: "KEYIDTEST",
      APPSTORE_ISSUER_ID: "00000000-0000-0000-0000-000000000000",
      APPSTORE_BUNDLE_ID: TEST_BUNDLE_ID,
      APPSTORE_API_KEY: base64UrlEncode(pkcs8),
    },
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  };
}

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(
    new TextDecoder().decode(base64UrlDecode(segment)),
  ) as Record<string, unknown>;
}

function jwsWith(payload: Record<string, unknown>): string {
  const header = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ alg: "ES256", x5c: [] })),
  );
  const body = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return `${header}.${body}.${base64UrlEncode(new Uint8Array(64))}`;
}

function transactionPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    bundleId: TEST_BUNDLE_ID,
    environment: "Production",
    transactionId: "2000000000000001",
    originalTransactionId: "1000000000000001",
    productId: "com.huaxia.keel.member.annual",
    purchaseDate: 1_800_000_000_000,
    expiresDate: 1_830_000_000_000,
    ...overrides,
  };
}

function fakeFetch(
  handler: (url: string) => Promise<Response> | Response,
): typeof fetch {
  const impl = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    return handler(url);
  };
  return impl as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("buildAppStoreJwt", () => {
  it("signs an ES256 JWT with the expected claims", async () => {
    const { env, publicKey } = await makeTestKey();
    const now = 1_800_000_000_000;
    const jwt = await buildAppStoreJwt(env, now);
    const [header, payload, signature] = jwt.split(".");
    expect(header && payload && signature).toBeTruthy();

    expect(decodeSegment(header!)).toMatchObject({
      alg: "ES256",
      kid: "KEYIDTEST",
      typ: "JWT",
    });
    const claims = decodeSegment(payload!);
    expect(claims).toMatchObject({
      iss: "00000000-0000-0000-0000-000000000000",
      aud: "appstoreconnect-v1",
      bid: TEST_BUNDLE_ID,
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 300,
    });

    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      base64UrlDecode(signature!),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    expect(verified).toBe(true);
  });

  it("fails closed without a valid key", async () => {
    await expect(
      buildAppStoreJwt({ APPSTORE_BUNDLE_ID: TEST_BUNDLE_ID }),
    ).rejects.toBeInstanceOf(AppStoreUnavailableError);
    await expect(
      buildAppStoreJwt({
        APPSTORE_KEY_ID: "K",
        APPSTORE_ISSUER_ID: "I",
        APPSTORE_BUNDLE_ID: TEST_BUNDLE_ID,
        APPSTORE_API_KEY: "not-a-key",
      }),
    ).rejects.toBeInstanceOf(AppStoreUnavailableError);
  });
});

describe("fetchTransaction", () => {
  it("normalizes a signed transaction from the production host", async () => {
    const { env } = await makeTestKey();
    const jws = jwsWith(transactionPayload({ appAccountToken: "tok-1" }));
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      return jsonResponse({ signedTransactionInfo: jws });
    });

    const tx = await fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl);
    expect(urls).toEqual([
      "https://api.storekit.apple.com/inApps/v1/transactions/2000000000000001",
    ]);
    expect(tx).toMatchObject({
      transactionId: "2000000000000001",
      originalTransactionId: "1000000000000001",
      productId: "com.huaxia.keel.member.annual",
      environment: "Production",
      purchaseDate: 1_800_000_000_000,
      expiresDate: 1_830_000_000_000,
      revocationDate: null,
      revocationReason: null,
      appAccountToken: "tok-1",
    });
    expect(tx.rawSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("falls back to the sandbox host on 404", async () => {
    const { env } = await makeTestKey();
    const jws = jwsWith(
      transactionPayload({ environment: "Sandbox", transactionId: "2" }),
    );
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      if (url.startsWith("https://api.storekit.apple.com/")) {
        return jsonResponse({ error: "nf" }, 404);
      }
      return jsonResponse({ signedTransactionInfo: jws });
    });

    const tx = await fetchTransaction(env, "2", Date.now(), fetchImpl);
    expect(urls).toEqual([
      "https://api.storekit.apple.com/inApps/v1/transactions/2",
      "https://api.storekit-sandbox.apple.com/inApps/v1/transactions/2",
    ]);
    expect(tx.environment).toBe("Sandbox");
  });

  it("maps missing transactions to invalid, other errors to unavailable", async () => {
    const { env } = await makeTestKey();
    const missing = fakeFetch(() => jsonResponse({}, 404));
    await expect(
      fetchTransaction(env, "3", Date.now(), missing),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);

    const broken = fakeFetch(() => jsonResponse({}, 500));
    await expect(
      fetchTransaction(env, "4", Date.now(), broken),
    ).rejects.toBeInstanceOf(AppStoreUnavailableError);

    const network = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    await expect(
      fetchTransaction(env, "5", Date.now(), network),
    ).rejects.toBeInstanceOf(AppStoreUnavailableError);
  });

  it("rejects a transaction for another bundle id", async () => {
    const { env } = await makeTestKey();
    const jws = jwsWith(transactionPayload({ bundleId: "com.example.other" }));
    const fetchImpl = fakeFetch(() => jsonResponse({ signedTransactionInfo: jws }));
    await expect(
      fetchTransaction(env, "6", Date.now(), fetchImpl),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
  });

  it("maps Apple 4xx to invalid and 429 to unavailable", async () => {
    const { env } = await makeTestKey();
    const badRequest = fakeFetch(() => jsonResponse({}, 400));
    await expect(
      fetchTransaction(env, "8", Date.now(), badRequest),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);

    const throttled = fakeFetch(() => jsonResponse({}, 429));
    await expect(
      fetchTransaction(env, "9", Date.now(), throttled),
    ).rejects.toBeInstanceOf(AppStoreUnavailableError);
  });

  it("maps Apple 401/403 to unavailable (our credential misconfig)", async () => {
    const { env } = await makeTestKey();
    for (const status of [401, 403]) {
      const denied = fakeFetch(() => jsonResponse({}, status));
      await expect(
        fetchTransaction(env, "11", Date.now(), denied),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
    }
  });

  it("rejects family-shared transactions", async () => {
    const { env } = await makeTestKey();
    const jws = jwsWith(
      transactionPayload({ inAppOwnershipType: "FAMILY_SHARED" }),
    );
    const fetchImpl = fakeFetch(() => jsonResponse({ signedTransactionInfo: jws }));
    await expect(
      fetchTransaction(env, "10", Date.now(), fetchImpl),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
  });

  it("rejects malformed signed payloads", async () => {
    const { env } = await makeTestKey();
    const fetchImpl = fakeFetch(() =>
      jsonResponse({ signedTransactionInfo: "not-a-jws" }),
    );
    await expect(
      fetchTransaction(env, "7", Date.now(), fetchImpl),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
  });
});

describe("fetchLatestSubscriptionTransaction", () => {
  it("picks the newest transaction in the chain", async () => {
    const { env } = await makeTestKey();
    const older = jwsWith(
      transactionPayload({ transactionId: "10", purchaseDate: 1_700_000_000_000 }),
    );
    const newer = jwsWith(
      transactionPayload({ transactionId: "11", purchaseDate: 1_800_000_000_000 }),
    );
    const fetchImpl = fakeFetch((url) => {
      expect(url).toBe(
        "https://api.storekit.apple.com/inApps/v1/subscriptions/1000000000000001",
      );
      return jsonResponse({
        data: [
          {
            lastTransactions: [
              { signedTransactionInfo: older },
              { signedTransactionInfo: newer },
            ],
          },
        ],
      });
    });

    const tx = await fetchLatestSubscriptionTransaction(
      env,
      "1000000000000001",
      Date.now(),
      fetchImpl,
    );
    expect(tx.transactionId).toBe("11");
  });

  it("rejects an empty subscription chain", async () => {
    const { env } = await makeTestKey();
    const fetchImpl = fakeFetch(() => jsonResponse({ data: [] }));
    await expect(
      fetchLatestSubscriptionTransaction(env, "x", Date.now(), fetchImpl),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
  });
});
