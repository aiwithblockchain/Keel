/**
 * App Store Server API 客户端（P2）：JWT 形状与签名、交易解析、host 回退、失败关闭。
 * 全部用合成密钥与假 fetch，不依赖真实 Apple。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AppStoreInvalidTransactionError,
  AppStoreUnavailableError,
  buildAppStoreJwt,
  fetchLatestSubscriptionTransaction,
  fetchSubscriptionStatus,
  fetchTransaction,
  type AppStoreEnv,
} from "../src/appstore-api";
import { base64UrlDecode, base64UrlEncode } from "../src/encoding";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) throw new Error("TEST_MIGRATIONS missing");
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM app_store_transactions"),
  ]);
});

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
    productId: "keel.membership.annual",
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
      productId: "keel.membership.annual",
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

describe("host fallback resilience", () => {
  const PROD_PREFIX = "https://api.storekit.apple.com/";
  const SANDBOX_PREFIX = "https://api.storekit-sandbox.apple.com/";

  it("falls back to sandbox and does not warn when production returns 401", async () => {
    const { env } = await makeTestKey();
    const jws = jwsWith(transactionPayload());
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      if (url.startsWith(PROD_PREFIX)) return jsonResponse({}, 401);
      return jsonResponse({ signedTransactionInfo: jws });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tx = await fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl);
      expect(tx.transactionId).toBe("2000000000000001");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(urls).toEqual([
      `${PROD_PREFIX}inApps/v1/transactions/2000000000000001`,
      `${SANDBOX_PREFIX}inApps/v1/transactions/2000000000000001`,
    ]);
  });

  it("fails closed as unavailable when production returns 401 and sandbox returns 404", async () => {
    const { env } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      if (url.startsWith(PROD_PREFIX)) {
        return new Response("PROD_SENSITIVE_BODY", { status: 401 });
      }
      return new Response("SB_SENSITIVE_BODY", { status: 404 });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        fetchTransaction(env, "tx-secret-id-401", Date.now(), fetchImpl),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
      expect(urls).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
      const text = String(warn.mock.calls[0]?.[0] ?? "");
      expect(text).toContain("production=auth:401");
      expect(text).toContain("sandbox=404");
      expect(text).not.toContain("tx-secret-id-401");
      expect(text).not.toContain("PROD_SENSITIVE_BODY");
      expect(text).not.toContain("SB_SENSITIVE_BODY");
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed as unavailable when both hosts reject auth", async () => {
    const { env } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      return jsonResponse({}, 401);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
      expect(urls).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
      const text = String(warn.mock.calls[0]?.[0] ?? "");
      expect(text).toContain("production=auth:401");
      expect(text).toContain("sandbox=auth:401");
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to sandbox after production 5xx", async () => {
    const { env } = await makeTestKey();
    const jws = jwsWith(transactionPayload());
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      if (url.startsWith(PROD_PREFIX)) return jsonResponse({}, 500);
      return jsonResponse({ signedTransactionInfo: jws });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tx = await fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl);
      expect(tx.transactionId).toBe("2000000000000001");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(urls).toHaveLength(2);
  });

  it("falls back to sandbox after production network error or AbortError", async () => {
    const { env } = await makeTestKey();
    const jws = jwsWith(transactionPayload());
    const failures = [
      new TypeError("network"),
      new DOMException("aborted", "AbortError"),
    ];
    for (const failure of failures) {
      const urls: string[] = [];
      const fetchImpl = fakeFetch((url) => {
        urls.push(url);
        if (url.startsWith(PROD_PREFIX)) throw failure;
        return jsonResponse({ signedTransactionInfo: jws });
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const tx = await fetchTransaction(
          env,
          "2000000000000001",
          Date.now(),
          fetchImpl,
        );
        expect(tx.transactionId).toBe("2000000000000001");
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
      expect(urls).toHaveLength(2);
    }
  });

  it("throws invalid_transaction immediately on non-auth 4xx without trying sandbox", async () => {
    const { env } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      return jsonResponse({}, 400);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl),
      ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(urls).toEqual([
      `${PROD_PREFIX}inApps/v1/transactions/2000000000000001`,
    ]);
  });

  it("throws invalid_transaction when production 404 and sandbox returns 400", async () => {
    const { env } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      if (url.startsWith(PROD_PREFIX)) return jsonResponse({}, 404);
      return jsonResponse({}, 400);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl),
      ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(urls).toHaveLength(2);
  });

  it("keeps double 404 as invalid_transaction without warning", async () => {
    const { env } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      return jsonResponse({}, 404);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl),
      ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(urls).toHaveLength(2);
  });

  it("treats a 200 malformed JSON body as a failed host and falls through to unavailable", async () => {
    const { env } = await makeTestKey();
    const fetchImpl = fakeFetch((url) => {
      if (url.startsWith(PROD_PREFIX)) {
        return new Response("SENSITIVE_BAD_JSON", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({}, 500);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        fetchTransaction(env, "2000000000000001", Date.now(), fetchImpl),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
      expect(warn).toHaveBeenCalledTimes(1);
      const text = String(warn.mock.calls[0]?.[0] ?? "");
      expect(text).toContain("production=bad_json:200");
      expect(text).toContain("sandbox=retryable:500");
      expect(text).not.toContain("SENSITIVE_BAD_JSON");
      expect(text).not.toContain("2000000000000001");
    } finally {
      warn.mockRestore();
    }
  });
});

const STATUS_ADDRESS = "kl1statusaddr";
const STATUS_TOKEN = "tok-status";
const STATUS_NOW = 1_800_000_000_000;
const STATUS_ORIGINAL_ID = "1000000000000001";

async function issueStatusToken(address = STATUS_ADDRESS, token = STATUS_TOKEN) {
  await env.DB.prepare(
    "INSERT INTO app_account_tokens (token, address, created_at) VALUES (?, ?, ?)",
  )
    .bind(token, address, STATUS_NOW)
    .run();
}

function statusEnv(key: { env: AppStoreEnv }): AppStoreEnv & { DB: typeof env.DB } {
  return { ...key.env, DB: env.DB };
}

function renewalJws(overrides: Record<string, unknown> = {}): string {
  return jwsWith({
    autoRenewStatus: 1,
    autoRenewProductId: "keel.membership.quarterly",
    originalTransactionId: STATUS_ORIGINAL_ID,
    signedDate: STATUS_NOW - 1_000,
    ...overrides,
  });
}

function subscriptionBody(
  entries: Array<{
    transaction: Record<string, unknown>;
    renewal?: string;
    itemOriginalId?: string;
  }>,
): Response {
  return jsonResponse({
    data: [
      {
        lastTransactions: entries.map((entry) => ({
          originalTransactionId:
            entry.itemOriginalId ??
            (entry.transaction.originalTransactionId as string),
          signedTransactionInfo: jwsWith(entry.transaction),
          ...(entry.renewal === undefined ? {} : { signedRenewalInfo: entry.renewal }),
        })),
      },
    ],
  });
}

function activePayload(overrides: Record<string, unknown> = {}) {
  return transactionPayload({
    appAccountToken: STATUS_TOKEN,
    originalTransactionId: STATUS_ORIGINAL_ID,
    purchaseDate: STATUS_NOW - 10_000,
    expiresDate: STATUS_NOW + 86_400_000,
    ...overrides,
  });
}

describe("fetchSubscriptionStatus", () => {
  it("selects the unique active transaction, latest, and renewal on the requested chain", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch((url) => {
      expect(url).toBe(
        "https://api.storekit.apple.com/inApps/v1/subscriptions/1000000000000001",
      );
      return subscriptionBody([
        {
          // 过期历史交易（不是 active，可参与 latest 排名）
          transaction: activePayload({
            transactionId: "older",
            purchaseDate: STATUS_NOW - 90_000_000,
            expiresDate: STATUS_NOW - 1_000,
          }),
          renewal: renewalJws(),
        },
        {
          // 唯一 active 交易，带合法 renewal
          transaction: activePayload({ transactionId: "active" }),
          renewal: renewalJws(),
        },
        {
          // 未来预交易（purchaseDate > now，排除出 active）
          transaction: activePayload({
            transactionId: "future",
            purchaseDate: STATUS_NOW + 10_000,
            expiresDate: STATUS_NOW + 90 * 86_400_000,
          }),
          renewal: renewalJws(),
        },
        {
          // 旧升级交易（isUpgraded=true，排除）
          transaction: activePayload({
            transactionId: "upgraded",
            isUpgraded: true,
            expiresDate: STATUS_NOW + 10 * 86_400_000,
          }),
          renewal: renewalJws(),
        },
        {
          // 已撤销交易（排除）
          transaction: activePayload({
            transactionId: "revoked",
            revocationDate: STATUS_NOW - 500,
            expiresDate: STATUS_NOW + 20 * 86_400_000,
          }),
          renewal: renewalJws(),
        },
      ]);
    });

    const snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(snapshot.ambiguous).toBe(false);
    expect(snapshot.activeTransaction?.transactionId).toBe("active");
    expect(snapshot.latestTransaction?.transactionId).toBe("future");
    expect(snapshot.upgradedTransactionIds).toEqual(["upgraded"]);
    expect(snapshot.renewal).toEqual({
      autoRenew: true,
      autoRenewProductId: "keel.membership.quarterly",
      originalTransactionId: STATUS_ORIGINAL_ID,
      signedDate: STATUS_NOW - 1_000,
    });
  });

  it("returns ambiguous=true when multiple active candidates exist", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch(() =>
      subscriptionBody([
        { transaction: activePayload({ transactionId: "a1" }) },
        { transaction: activePayload({ transactionId: "a2" }) },
      ]),
    );
    const snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(snapshot).toEqual({
      originalTransactionId: STATUS_ORIGINAL_ID,
      activeTransaction: null,
      latestTransaction: null,
      ambiguous: true,
      upgradedTransactionIds: [],
      renewal: null,
    });
  });

  it("returns ambiguous=true when the response spans multiple chains", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch(() =>
      subscriptionBody([
        { transaction: activePayload({ transactionId: "a1" }) },
        {
          transaction: activePayload({
            transactionId: "foreign",
            originalTransactionId: "999",
          }),
        },
      ]),
    );
    const snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(snapshot.ambiguous).toBe(true);
    expect(snapshot.activeTransaction).toBeNull();
    expect(snapshot.latestTransaction).toBeNull();
  });

  it("filters out candidates that fail ownership for the caller address", async () => {
    await issueStatusToken("kl1other", "tok-other");
    await issueStatusToken(STATUS_ADDRESS, STATUS_TOKEN);
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch(() =>
      subscriptionBody([
        {
          transaction: activePayload({
            transactionId: "foreign-token",
            appAccountToken: "tok-other",
          }),
        },
        {
          transaction: activePayload({
            transactionId: "no-token",
            appAccountToken: undefined,
          }),
        },
      ]),
    );
    const snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(snapshot).toEqual({
      originalTransactionId: STATUS_ORIGINAL_ID,
      activeTransaction: null,
      latestTransaction: null,
      ambiguous: false,
      upgradedTransactionIds: [],
      renewal: null,
    });
  });

  it("falls back to the latest owned transaction when expired and sorts deterministically", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch(() =>
      subscriptionBody([
        {
          transaction: activePayload({
            transactionId: "a-expired",
            purchaseDate: STATUS_NOW - 50_000,
            expiresDate: STATUS_NOW - 1_000,
          }),
          renewal: renewalJws(),
        },
        {
          transaction: activePayload({
            transactionId: "b-expired",
            purchaseDate: STATUS_NOW - 50_000,
            expiresDate: STATUS_NOW - 1_000,
          }),
          renewal: renewalJws(),
        },
      ]),
    );
    const snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(snapshot.activeTransaction).toBeNull();
    expect(snapshot.latestTransaction?.transactionId).toBe("b-expired");
    // 无 active 且 owned 多于 1 个：不猜 renewal。
    expect(snapshot.renewal).toBeNull();
  });

  it("takes renewal from the unique owned transaction when none is active, with explicit signedDate", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch(() =>
      subscriptionBody([
        {
          transaction: activePayload({
            transactionId: "expired-only",
            purchaseDate: STATUS_NOW - 50_000,
            expiresDate: STATUS_NOW - 1_000,
          }),
          renewal: renewalJws({
            autoRenewStatus: 0,
            autoRenewProductId: "keel.membership.annual",
            signedDate: STATUS_NOW - 500,
          }),
        },
      ]),
    );
    const snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(snapshot.activeTransaction).toBeNull();
    expect(snapshot.latestTransaction?.transactionId).toBe("expired-only");
    expect(snapshot.renewal).toEqual({
      autoRenew: false,
      autoRenewProductId: "keel.membership.annual",
      originalTransactionId: STATUS_ORIGINAL_ID,
      signedDate: STATUS_NOW - 500,
    });
  });

  it("drops renewal when originalTransactionId differs or signedDate is missing", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();

    const mismatched = fakeFetch(() =>
      subscriptionBody([
        {
          transaction: activePayload({ transactionId: "active" }),
          renewal: renewalJws({ originalTransactionId: "999" }),
        },
      ]),
    );
    let snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      mismatched,
    );
    expect(snapshot.activeTransaction?.transactionId).toBe("active");
    expect(snapshot.renewal).toBeNull();

    const missingSigned = fakeFetch(() =>
      subscriptionBody([
        {
          transaction: activePayload({ transactionId: "active" }),
          renewal: renewalJws({ signedDate: undefined }),
        },
      ]),
    );
    snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      missingSigned,
    );
    expect(snapshot.activeTransaction?.transactionId).toBe("active");
    expect(snapshot.renewal).toBeNull();
  });

  it("falls back to the sandbox host on production 404", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      if (url.startsWith("https://api.storekit.apple.com/")) {
        return jsonResponse({}, 404);
      }
      return subscriptionBody([{ transaction: activePayload({ transactionId: "active" }) }]);
    });
    const snapshot = await fetchSubscriptionStatus(
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(urls).toEqual([
      "https://api.storekit.apple.com/inApps/v1/subscriptions/1000000000000001",
      "https://api.storekit-sandbox.apple.com/inApps/v1/subscriptions/1000000000000001",
    ]);
    expect(snapshot.activeTransaction?.transactionId).toBe("active");
  });

  it("falls back to the sandbox host on production 401", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      if (url.startsWith("https://api.storekit.apple.com/")) {
        return jsonResponse({}, 401);
      }
      return subscriptionBody([
        { transaction: activePayload({ transactionId: "active" }) },
      ]);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const snapshot = await fetchSubscriptionStatus(
        statusEnv({ env: keyEnv }),
        STATUS_ORIGINAL_ID,
        STATUS_ADDRESS,
        STATUS_NOW,
        fetchImpl,
      );
      expect(snapshot.activeTransaction?.transactionId).toBe("active");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(urls).toEqual([
      "https://api.storekit.apple.com/inApps/v1/subscriptions/1000000000000001",
      "https://api.storekit-sandbox.apple.com/inApps/v1/subscriptions/1000000000000001",
    ]);
  });

  it("classifies missing/malformed responses as invalid and transient failures as unavailable", async () => {
    const { env: keyEnv } = await makeTestKey();
    const target = statusEnv({ env: keyEnv });

    const missing = fakeFetch(() => jsonResponse({}, 404));
    await expect(
      fetchSubscriptionStatus(target, STATUS_ORIGINAL_ID, STATUS_ADDRESS, STATUS_NOW, missing),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);

    const malformed = fakeFetch(() => jsonResponse({ data: "nope" }));
    await expect(
      fetchSubscriptionStatus(target, STATUS_ORIGINAL_ID, STATUS_ADDRESS, STATUS_NOW, malformed),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);

    const empty = fakeFetch(() => jsonResponse({ data: [] }));
    await expect(
      fetchSubscriptionStatus(target, STATUS_ORIGINAL_ID, STATUS_ADDRESS, STATUS_NOW, empty),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);

    const broken = fakeFetch(() => jsonResponse({}, 500));
    await expect(
      fetchSubscriptionStatus(target, STATUS_ORIGINAL_ID, STATUS_ADDRESS, STATUS_NOW, broken),
    ).rejects.toBeInstanceOf(AppStoreUnavailableError);

    const throttled = fakeFetch(() => jsonResponse({}, 429));
    await expect(
      fetchSubscriptionStatus(target, STATUS_ORIGINAL_ID, STATUS_ADDRESS, STATUS_NOW, throttled),
    ).rejects.toBeInstanceOf(AppStoreUnavailableError);
  });

  it("skips malformed entries and rejects when nothing valid remains", async () => {
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch(() =>
      jsonResponse({
        data: [
          {
            lastTransactions: [
              { originalTransactionId: STATUS_ORIGINAL_ID, signedTransactionInfo: "not-a-jws" },
              {
                originalTransactionId: STATUS_ORIGINAL_ID,
                signedTransactionInfo: jwsWith(
                  activePayload({
                    transactionId: "bad-product",
                    productId: "keel.membership.unknown",
                  }),
                ),
              },
            ],
          },
        ],
      }),
    );
    await expect(
      fetchSubscriptionStatus(
        statusEnv({ env: keyEnv }),
        STATUS_ORIGINAL_ID,
        STATUS_ADDRESS,
        STATUS_NOW,
        fetchImpl,
      ),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
  });
});

describe("fetchLatestSubscriptionTransaction", () => {
  it("picks the newest transaction in the chain (compat wrapper)", async () => {
    await issueStatusToken();
    const { env: keyEnv } = await makeTestKey();
    const older = jwsWith(
      transactionPayload({
        transactionId: "10",
        appAccountToken: STATUS_TOKEN,
        originalTransactionId: STATUS_ORIGINAL_ID,
        purchaseDate: 1_700_000_000_000,
        expiresDate: 1_750_000_000_000,
      }),
    );
    const newer = jwsWith(
      transactionPayload({
        transactionId: "11",
        appAccountToken: STATUS_TOKEN,
        originalTransactionId: STATUS_ORIGINAL_ID,
        purchaseDate: 1_790_000_000_000,
      }),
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
      statusEnv({ env: keyEnv }),
      STATUS_ORIGINAL_ID,
      STATUS_ADDRESS,
      STATUS_NOW,
      fetchImpl,
    );
    expect(tx.transactionId).toBe("11");
  });

  it("rejects an empty subscription chain", async () => {
    const { env: keyEnv } = await makeTestKey();
    const fetchImpl = fakeFetch(() => jsonResponse({ data: [] }));
    await expect(
      fetchLatestSubscriptionTransaction(
        statusEnv({ env: keyEnv }),
        "x",
        STATUS_ADDRESS,
        STATUS_NOW,
        fetchImpl,
      ),
    ).rejects.toBeInstanceOf(AppStoreInvalidTransactionError);
  });
});

describe("shared request deadline and external abort signal", () => {
  const PROD_PREFIX = "https://api.storekit.apple.com/";
  const SANDBOX_PREFIX = "https://api.storekit-sandbox.apple.com/";

  function hangingProductionFetch(urls: string[]): typeof fetch {
    const impl = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      urls.push(url);
      if (url.startsWith(PROD_PREFIX)) {
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? null;
          const abort = () =>
            reject(new DOMException("aborted", "AbortError"));
          if (signal?.aborted === true) {
            abort();
            return;
          }
          signal?.addEventListener("abort", abort, { once: true });
        });
      }
      return jsonResponse({}, 500);
    };
    return impl as unknown as typeof fetch;
  }

  it("skips all hosts without network when the shared deadline is already exhausted", async () => {
    const { env: keyEnv } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      return jsonResponse({}, 500);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        fetchSubscriptionStatus(
          statusEnv({ env: keyEnv }),
          STATUS_ORIGINAL_ID,
          STATUS_ADDRESS,
          STATUS_NOW,
          fetchImpl,
          { deadline: Date.now() - 1 },
        ),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
      await expect(
        fetchTransaction(keyEnv, "2000000000000001", STATUS_NOW, fetchImpl, {
          deadline: Date.now() - 1,
        }),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
      expect(urls).toEqual([]);
      expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain(
        "production=timeout_budget",
      );
      expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain(
        "sandbox=timeout_budget",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("skips the second host when the first consumes the whole shared budget", async () => {
    const { env: keyEnv } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = hangingProductionFetch(urls);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const started = Date.now();
    try {
      await expect(
        fetchSubscriptionStatus(
          statusEnv({ env: keyEnv }),
          STATUS_ORIGINAL_ID,
          STATUS_ADDRESS,
          STATUS_NOW,
          fetchImpl,
          { deadline: Date.now() + 30 },
        ),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(urls).toEqual([
        `${PROD_PREFIX}inApps/v1/subscriptions/${STATUS_ORIGINAL_ID}`,
      ]);
      const text = String(warn.mock.calls[0]?.[0] ?? "");
      expect(text).toContain("production=timeout");
      expect(text).toContain("sandbox=timeout_budget");
    } finally {
      warn.mockRestore();
    }
  });

  it("aborts in-flight fetches on external signal and maps to unavailable", async () => {
    const { env: keyEnv } = await makeTestKey();
    const urls: string[] = [];
    const fetchImpl = hangingProductionFetch(urls);
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 20);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const started = Date.now();
    try {
      await expect(
        fetchSubscriptionStatus(
          statusEnv({ env: keyEnv }),
          STATUS_ORIGINAL_ID,
          STATUS_ADDRESS,
          STATUS_NOW,
          fetchImpl,
          { deadline: Date.now() + 5_000, signal: controller.signal },
        ),
      ).rejects.toBeInstanceOf(AppStoreUnavailableError);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(urls).toEqual([
        `${PROD_PREFIX}inApps/v1/subscriptions/${STATUS_ORIGINAL_ID}`,
      ]);
      expect(urls.some((url) => url.startsWith(SANDBOX_PREFIX))).toBe(false);
      const text = String(warn.mock.calls[0]?.[0] ?? "");
      expect(text).toContain("production=timeout");
      expect(text).toContain("sandbox=timeout_budget");
    } finally {
      clearTimeout(abortTimer);
      warn.mockRestore();
    }
  });
});
