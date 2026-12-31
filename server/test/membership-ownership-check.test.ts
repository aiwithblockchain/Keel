/**
 * 服务端只读归属校验端点（v3 §2.2）：
 * POST /v1/membership/appstore/ownership-check。
 *
 * 覆盖：鉴权/删除中 401、参数校验、限流与按地址隔离、Apple 错误映射、
 * 整批并行共享 10s 预算、三态判定与顺序、无业务写入、响应形状/日志脱敏、
 * 与真实 fetchSubscriptionStatus/isOwnedCandidate 的 parity。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AppStoreInvalidTransactionError,
  AppStoreUnavailableError,
  fetchSubscriptionStatus,
  fetchTransaction,
  type AppStoreEnv,
  type AppStoreRequestOptions,
  type AppStoreSubscriptionSnapshot,
  type AppStoreTransaction,
} from "../src/appstore-api";
import type { AccessContext } from "../src/auth";
import { base64UrlEncode } from "../src/encoding";
import { errorResponse } from "../src/errors";
import {
  handleCheckAppStoreOwnership,
  type AppStoreLookup,
} from "../src/membership";
import { BASE, login, post } from "./ws-helpers";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM app_store_transactions"),
    env.DB.prepare("DELETE FROM app_store_renewal_state"),
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
});

const ADDRESS = "kl1ownchkaddr";
const OTHER = "kl1ownchkother";
const AUTH: AccessContext = {
  address: ADDRESS,
  tokenHash: "test",
  platform: "ios",
};

function txFor(
  originalTransactionId: string,
  overrides: Partial<AppStoreTransaction> = {},
): AppStoreTransaction {
  return {
    transactionId: `t-${originalTransactionId}`,
    originalTransactionId,
    productId: "keel.membership.annual",
    environment: "Production",
    purchaseDate: 1_000,
    expiresDate: 2_000,
    revocationDate: null,
    revocationReason: null,
    appAccountToken: "tok",
    rawSha256: "c".repeat(64),
    ...overrides,
  };
}

function statusSnapshot(
  originalTransactionId: string,
  options: { owned?: boolean; ambiguous?: boolean; active?: boolean } = {},
): AppStoreSubscriptionSnapshot {
  const tx = options.owned === false ? null : txFor(originalTransactionId);
  return {
    originalTransactionId,
    activeTransaction: options.active === true ? tx : null,
    latestTransaction: tx,
    ambiguous: options.ambiguous === true,
    upgradedTransactionIds: [],
    renewal: null,
  };
}

interface StatusCall {
  originalTransactionId: string;
  address: string;
  now: number;
  options?: AppStoreRequestOptions;
}

type StatusHandler =
  | AppStoreSubscriptionSnapshot
  | Error
  | ((call: StatusCall) => Promise<AppStoreSubscriptionSnapshot>);

function lookupFor(
  entries: Record<string, StatusHandler>,
  calls: StatusCall[] = [],
): AppStoreLookup {
  return {
    fetchTransaction: async () => {
      throw new Error("fetchTransaction must not be called");
    },
    fetchSubscriptionStatus: async (
      _env,
      originalTransactionId,
      address,
      now,
      options,
    ) => {
      const call: StatusCall = {
        originalTransactionId,
        address,
        now,
        options,
      };
      calls.push(call);
      const entry = entries[originalTransactionId];
      if (entry instanceof Error) throw entry;
      if (typeof entry === "function") return entry(call);
      if (entry === undefined) throw new Error("unexpected lookup id");
      return entry;
    },
  };
}

function ownershipRequest(body: unknown): Request {
  return new Request(`${BASE}/v1/membership/appstore/ownership-check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function check(
  body: unknown,
  options: {
    address?: string;
    lookup?: AppStoreLookup;
    timeoutMs?: number;
  } = {},
): Promise<Response> {
  const auth = { ...AUTH, address: options.address ?? ADDRESS };
  try {
    return await handleCheckAppStoreOwnership(
      ownershipRequest(body),
      env,
      auth,
      options.lookup ?? lookupFor({}),
      options.timeoutMs,
    );
  } catch (error) {
    return errorResponse(error, "test-request-id");
  }
}

async function insertLedgerRow(
  originalTransactionId: string,
  address: string,
  transactionId = `ledger-${originalTransactionId}-${address}`,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO app_store_transactions
       (transaction_id, original_transaction_id, address, product_id, environment,
        purchase_date, expires_date, revocation_date, revocation_reason,
        app_account_token, raw_sha256, updated_at)
     VALUES (?, ?, ?, 'keel.membership.annual', 'Production', 1000, 2000,
             NULL, NULL, 'tok', ?, 1000)`,
  )
    .bind(transactionId, originalTransactionId, address, "d".repeat(64))
    .run();
}

async function businessRows(): Promise<Record<string, unknown[]>> {
  const tables = [
    "app_store_transactions",
    "app_store_renewal_state",
    "memberships",
    "app_account_tokens",
  ];
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const result = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
    out[table] = result.results ?? [];
  }
  return out;
}

async function alignMinuteWindow(): Promise<void> {
  const remaining = 60_000 - (Date.now() % 60_000);
  if (remaining < 5_000) {
    await new Promise((resolve) => setTimeout(resolve, remaining + 50));
  }
}

describe("route auth and deleting-account behavior", () => {
  it("requires an access token", async () => {
    const response = await post("/v1/membership/appstore/ownership-check", {
      originalTransactionIds: ["1001"],
    });
    expect(response.status).toBe(401);
  });

  it.each(["pending", "running"])(
    "returns 401 for an account with a %s deletion job",
    async (status) => {
      const account = await login(0x71);
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO deletion_jobs
           (task_id, address, nonce, status, accepted_at, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?)`,
      )
        .bind(crypto.randomUUID(), account.address, status, now, now, now)
        .run();
      const response = await post(
        "/v1/membership/appstore/ownership-check",
        { originalTransactionIds: ["1001"] },
        account.accessToken,
      );
      expect(response.status).toBe(401);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("unauthorized");
    },
  );

  it("lets a normal account reach the handler (validation error is 400)", async () => {
    const account = await login(0x72);
    const response = await post(
      "/v1/membership/appstore/ownership-check",
      {},
      account.accessToken,
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_request");
  });

  it("reaches the handler with valid params (no Apple config -> 503 unavailable)", async () => {
    const account = await login(0x73);
    const response = await post(
      "/v1/membership/appstore/ownership-check",
      { originalTransactionIds: ["1001"] },
      account.accessToken,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("appstore_unavailable");
  });
});

describe("request validation", () => {
  const invalidCases: Array<[string, unknown]> = [
    ["missing key", {}],
    ["extra key", { originalTransactionIds: ["1"], extra: true }],
    ["non-array", { originalTransactionIds: "1" }],
    ["empty array", { originalTransactionIds: [] }],
    ["five ids", { originalTransactionIds: ["1", "2", "3", "4", "5"] }],
    ["non-string item", { originalTransactionIds: [123] }],
    ["null item", { originalTransactionIds: [null] }],
    ["blank item", { originalTransactionIds: [""] }],
    ["whitespace-only item", { originalTransactionIds: ["   "] }],
    ["over 64 chars", { originalTransactionIds: ["1".repeat(65)] }],
    ["non-digit", { originalTransactionIds: ["12a"] }],
    ["negative", { originalTransactionIds: ["-1"] }],
    ["decimal", { originalTransactionIds: ["1.5"] }],
    ["duplicates", { originalTransactionIds: ["1", "1"] }],
    ["whitespace-differing duplicates", { originalTransactionIds: [" 1 ", "1"] }],
  ];

  it.each(invalidCases)(
    "rejects %s with 400 invalid_request before lookup/rate limit",
    async (_label, body) => {
      const calls: StatusCall[] = [];
      const response = await check(body, {
        lookup: lookupFor({ "1": statusSnapshot("1") }, calls),
      });
      expect(response.status).toBe(400);
      const parsed = (await response.json()) as { error: { code: string } };
      expect(parsed.error.code).toBe("invalid_request");
      expect(calls).toEqual([]);
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM rate_counters WHERE dimension = 'membership_ownership_check'",
      ).first<{ n: number }>();
      expect(row?.n).toBe(0);
    },
  );

  it("trims ids and echoes trimmed order/leading zeros", async () => {
    const calls: StatusCall[] = [];
    const response = await check(
      { originalTransactionIds: [" 0042 ", "7"] },
      {
        lookup: lookupFor(
          {
            "0042": statusSnapshot("0042"),
            "7": statusSnapshot("7", { owned: false }),
          },
          calls,
        ),
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      results: [
        { originalTransactionId: "0042", status: "owned_current" },
        { originalTransactionId: "7", status: "unbound" },
      ],
    });
    expect(calls.map((call) => call.originalTransactionId)).toEqual(["0042", "7"]);
    expect(calls.every((call) => call.address === ADDRESS)).toBe(true);
  });

  it("accepts exactly four ids and 64-digit ids", async () => {
    const longId = "9".repeat(64);
    const ids = ["1", "2", "3", longId];
    const response = await check(
      { originalTransactionIds: ids },
      {
        lookup: lookupFor({
          "1": statusSnapshot("1"),
          "2": statusSnapshot("2"),
          "3": statusSnapshot("3"),
          [longId]: statusSnapshot(longId),
        }),
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: Array<{ originalTransactionId: string; status: string }>;
    };
    expect(body.results.map((row) => row.originalTransactionId)).toEqual(ids);
    expect(body.results.every((row) => row.status === "owned_current")).toBe(true);
  });
});

describe("rate limiting", () => {
  it("returns 429 rate_limited with Retry-After on the 11th request and isolates addresses", async () => {
    await alignMinuteWindow();
    const calls: StatusCall[] = [];
    const lookup = lookupFor({ "1001": statusSnapshot("1001") }, calls);
    for (let index = 0; index < 10; index += 1) {
      const ok = await check({ originalTransactionIds: ["1001"] }, { lookup });
      expect(ok.status).toBe(200);
    }
    expect(calls).toHaveLength(10);

    const limited = await check({ originalTransactionIds: ["1001"] }, { lookup });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const body = (await limited.json()) as {
      error: { code: string; retryAfterMs?: number };
    };
    expect(body.error.code).toBe("rate_limited");
    expect(body.error.retryAfterMs).toBeGreaterThan(0);
    // Apple 查询在限流命中后不再发起。
    expect(calls).toHaveLength(10);

    const rows = await env.DB.prepare(
      "SELECT dimension, key FROM rate_counters WHERE dimension = 'membership_ownership_check'",
    ).all<{ dimension: string; key: string }>();
    expect(rows.results).toEqual([
      { dimension: "membership_ownership_check", key: ADDRESS },
    ]);

    const other = await check(
      { originalTransactionIds: ["1001"] },
      { lookup, address: OTHER },
    );
    expect(other.status).toBe(200);
    expect(calls).toHaveLength(11);
  });

  it("writes no business-table rows when rate-limited", async () => {
    await alignMinuteWindow();
    const lookup = lookupFor({ "1001": statusSnapshot("1001") });
    for (let index = 0; index < 10; index += 1) {
      expect(
        (await check({ originalTransactionIds: ["1001"] }, { lookup })).status,
      ).toBe(200);
    }
    const before = await businessRows();
    const limited = await check({ originalTransactionIds: ["1001"] }, { lookup });
    expect(limited.status).toBe(429);
    expect(await businessRows()).toEqual(before);
  });
});

describe("Apple read-only validation and error mapping", () => {
  it("maps AppStoreInvalidTransactionError to 400 invalid_transaction without results", async () => {
    const response = await check(
      { originalTransactionIds: ["1001"] },
      { lookup: lookupFor({ "1001": new AppStoreInvalidTransactionError() }) },
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("results");
    expect((body as { error: { code: string } }).error.code).toBe(
      "invalid_transaction",
    );
  });

  it("maps AppStoreUnavailableError to 503 appstore_unavailable with Retry-After 60", async () => {
    const response = await check(
      { originalTransactionIds: ["1001"] },
      { lookup: lookupFor({ "1001": new AppStoreUnavailableError() }) },
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("results");
    expect((body as { error: { code: string } }).error.code).toBe(
      "appstore_unavailable",
    );
  });

  it("maps an ambiguous snapshot to 503 appstore_unavailable", async () => {
    const response = await check(
      { originalTransactionIds: ["1001"] },
      {
        lookup: lookupFor({
          "1001": statusSnapshot("1001", { ambiguous: true }),
        }),
      },
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("appstore_unavailable");
  });

  const partialFailures: Array<[string, StatusHandler, number, string]> = [
    [
      "invalid",
      new AppStoreInvalidTransactionError(),
      400,
      "invalid_transaction",
    ],
    [
      "unavailable",
      new AppStoreUnavailableError(),
      503,
      "appstore_unavailable",
    ],
    [
      "ambiguous",
      statusSnapshot("1002", { ambiguous: true }),
      503,
      "appstore_unavailable",
    ],
  ];

  it.each(partialFailures)(
    "fails the whole batch without partial results when one id is %s",
    async (_label, failure, status, code) => {
      const response = await check(
        { originalTransactionIds: ["1001", "1002"] },
        {
          lookup: lookupFor({
            "1001": statusSnapshot("1001"),
            "1002": failure,
          }),
        },
      );
      expect(response.status).toBe(status);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).not.toHaveProperty("results");
      expect((body as { error: { code: string } }).error.code).toBe(code);
      if (status === 503) {
        expect(response.headers.get("retry-after")).toBe("60");
      }
    },
  );

  it("maps a bare AbortError from the lookup to 503 appstore_unavailable", async () => {
    const response = await check(
      { originalTransactionIds: ["1001"] },
      {
        lookup: lookupFor({
          "1001": async () => {
            throw new DOMException("aborted", "AbortError");
          },
        }),
      },
    );
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("appstore_unavailable");
  });

  it("launches all 4 lookups in parallel with a shared deadline/signal, once per id", async () => {
    const calls: StatusCall[] = [];
    let launched = 0;
    let resolveAllLaunched!: () => void;
    const allLaunched = new Promise<void>((resolve) => {
      resolveAllLaunched = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lookup: AppStoreLookup = {
      fetchTransaction: async () => {
        throw new Error("fetchTransaction must not be called");
      },
      fetchSubscriptionStatus: async (_env, id, address, now, options) => {
        calls.push({ originalTransactionId: id, address, now, options });
        launched += 1;
        if (launched === 4) resolveAllLaunched();
        await gate;
        return statusSnapshot(id);
      },
    };
    const pending = check(
      { originalTransactionIds: ["2001", "2002", "2003", "2004"] },
      { lookup },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        allLaunched,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("lookups were not launched in parallel")),
            1_000,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release();
    }
    const response = await pending;
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: Array<{ originalTransactionId: string; status: string }>;
    };
    expect(body.results.map((row) => row.originalTransactionId)).toEqual([
      "2001",
      "2002",
      "2003",
      "2004",
    ]);
    expect(calls).toHaveLength(4);
    const counts = new Map<string, number>();
    for (const call of calls) {
      counts.set(
        call.originalTransactionId,
        (counts.get(call.originalTransactionId) ?? 0) + 1,
      );
    }
    expect([...counts.values()]).toEqual([1, 1, 1, 1]);
    expect(new Set(calls.map((call) => call.options?.deadline)).size).toBe(1);
    expect(new Set(calls.map((call) => call.options?.signal)).size).toBe(1);
    const first = calls[0]!;
    expect(first.options?.deadline).toBe(first.now + 10_000);
    expect(first.options?.signal).toBeInstanceOf(AbortSignal);
    expect(first.options?.signal?.aborted).toBe(false);
  });

  it("fails the whole batch with 503 when the shared budget expires on a slow lookup", async () => {
    const calls: StatusCall[] = [];
    let aborted = 0;
    const lookup: AppStoreLookup = {
      fetchTransaction: async () => {
        throw new Error("fetchTransaction must not be called");
      },
      fetchSubscriptionStatus: (_env, id, address, now, options) => {
        calls.push({ originalTransactionId: id, address, now, options });
        if (id === "3001") return Promise.resolve(statusSnapshot(id));
        return new Promise<AppStoreSubscriptionSnapshot>((_resolve, reject) => {
          const signal = options?.signal;
          const onAbort = (): void => {
            aborted += 1;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal?.aborted === true) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };
    const started = Date.now();
    const response = await check(
      { originalTransactionIds: ["3001", "3002"] },
      { lookup, timeoutMs: 30 },
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("results");
    expect((body as { error: { code: string } }).error.code).toBe(
      "appstore_unavailable",
    );
    expect(calls).toHaveLength(2);
    expect(aborted).toBe(1);
    expect(calls[0]!.options?.signal?.aborted).toBe(true);
    expect(calls[0]!.options?.deadline).toBe(calls[1]!.options?.deadline);
  });
});

describe("classification tri-state", () => {
  it("owned_current with no ledger row (Apple-owned, not yet recorded)", async () => {
    const response = await check(
      { originalTransactionIds: ["4001"] },
      { lookup: lookupFor({ "4001": statusSnapshot("4001") }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "4001", status: "owned_current" }],
    });
  });

  it("owned_current with current-address ledger row and latest non-null", async () => {
    await insertLedgerRow("4001", ADDRESS);
    const response = await check(
      { originalTransactionIds: ["4001"] },
      { lookup: lookupFor({ "4001": statusSnapshot("4001") }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "4001", status: "owned_current" }],
    });
  });

  it("bound_other when any ledger row belongs to another address", async () => {
    await insertLedgerRow("4001", OTHER);
    const response = await check(
      { originalTransactionIds: ["4001"] },
      { lookup: lookupFor({ "4001": statusSnapshot("4001") }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "4001", status: "bound_other" }],
    });
  });

  it("bound_other for mixed current and other-address ledger rows", async () => {
    await insertLedgerRow("4001", ADDRESS, "ledger-current");
    await insertLedgerRow("4001", OTHER, "ledger-other");
    const response = await check(
      { originalTransactionIds: ["4001"] },
      { lookup: lookupFor({ "4001": statusSnapshot("4001") }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "4001", status: "bound_other" }],
    });
  });

  it("unbound when ledger is current-only but snapshot latest is null", async () => {
    await insertLedgerRow("4001", ADDRESS);
    const response = await check(
      { originalTransactionIds: ["4001"] },
      {
        lookup: lookupFor({
          "4001": statusSnapshot("4001", { owned: false }),
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "4001", status: "unbound" }],
    });
  });

  it("unbound when no ledger row and snapshot latest is null", async () => {
    const response = await check(
      { originalTransactionIds: ["4001"] },
      {
        lookup: lookupFor({
          "4001": statusSnapshot("4001", { owned: false }),
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "4001", status: "unbound" }],
    });
  });

  it("preserves request order across mixed statuses for multiple ids", async () => {
    await insertLedgerRow("4002", OTHER);
    await insertLedgerRow("4003", ADDRESS);
    const response = await check(
      { originalTransactionIds: ["4004", "4002", "4003", "4001"] },
      {
        lookup: lookupFor({
          "4004": statusSnapshot("4004", { owned: false }),
          "4002": statusSnapshot("4002"),
          "4003": statusSnapshot("4003"),
          "4001": statusSnapshot("4001"),
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [
        { originalTransactionId: "4004", status: "unbound" },
        { originalTransactionId: "4002", status: "bound_other" },
        { originalTransactionId: "4003", status: "owned_current" },
        { originalTransactionId: "4001", status: "owned_current" },
      ],
    });
  });
});

describe("read-only guarantees, response shape and logging", () => {
  it("does not write business tables on success or error paths", async () => {
    await insertLedgerRow("5001", ADDRESS);
    const scenarios: Array<{
      body: unknown;
      lookup: AppStoreLookup;
      status: number;
    }> = [
      {
        body: { originalTransactionIds: ["5001"] },
        lookup: lookupFor({ "5001": statusSnapshot("5001") }),
        status: 200,
      },
      {
        body: { originalTransactionIds: ["5002"] },
        lookup: lookupFor({ "5002": new AppStoreInvalidTransactionError() }),
        status: 400,
      },
      {
        body: { originalTransactionIds: ["5003"] },
        lookup: lookupFor({ "5003": new AppStoreUnavailableError() }),
        status: 503,
      },
      {
        body: { originalTransactionIds: ["5004"] },
        lookup: lookupFor({
          "5004": statusSnapshot("5004", { ambiguous: true }),
        }),
        status: 503,
      },
      { body: {}, lookup: lookupFor({}), status: 400 },
    ];
    for (const scenario of scenarios) {
      const before = await businessRows();
      const response = await check(scenario.body, { lookup: scenario.lookup });
      expect(response.status).toBe(scenario.status);
      expect(await businessRows()).toEqual(before);
    }
  });

  it("returns only results with id/status, cache-control no-store, and logs no transaction ids", async () => {
    const secretId = "600123456";
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
    ];
    for (const spy of spies) spy.mockImplementation(() => {});
    try {
      const response = await check(
        { originalTransactionIds: [secretId] },
        { lookup: lookupFor({ [secretId]: statusSnapshot(secretId) }) },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = (await response.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["results"]);
      const results = body.results as Array<Record<string, unknown>>;
      expect(results).toHaveLength(1);
      expect(Object.keys(results[0]!)).toEqual([
        "originalTransactionId",
        "status",
      ]);
      expect(results[0]).toEqual({
        originalTransactionId: secretId,
        status: "owned_current",
      });
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(secretId);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("logs no transaction ids on 400/503 error paths", async () => {
    const secretId = "700876543";
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
    ];
    for (const spy of spies) spy.mockImplementation(() => {});
    try {
      const scenarios: Array<[StatusHandler, number]> = [
        [new AppStoreInvalidTransactionError(), 400],
        [new AppStoreUnavailableError(), 503],
        [statusSnapshot(secretId, { ambiguous: true }), 503],
      ];
      for (const [failure, status] of scenarios) {
        const response = await check(
          { originalTransactionIds: [secretId] },
          { lookup: lookupFor({ [secretId]: failure }) },
        );
        expect(response.status).toBe(status);
        const body = (await response.json()) as Record<string, unknown>;
        expect(body).not.toHaveProperty("results");
      }
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(secretId);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("maps an unknown lookup error to 500 internal without results or ID logs", async () => {
    const secretId = "800876543";
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
    ];
    for (const spy of spies) spy.mockImplementation(() => {});
    try {
      const response = await check(
        { originalTransactionIds: [secretId] },
        { lookup: lookupFor({ [secretId]: new Error("boom") }) },
      );
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).not.toHaveProperty("results");
      expect((body as { error: { code: string } }).error.code).toBe("internal");
      expect(JSON.stringify(body)).not.toContain(secretId);
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(secretId);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("parity with real fetchSubscriptionStatus / isOwnedCandidate", () => {
  const PARITY_BUNDLE_ID = "com.huaxia.keel";
  const PARITY_ADDRESS = "kl1parityaddr";
  const PARITY_OTHER = "kl1parityother";
  const PARITY_TOKEN = "tok-parity-current";
  const NOW = Date.now();

  let cachedKey: Promise<AppStoreEnv> | undefined;
  function testKey(): Promise<AppStoreEnv> {
    cachedKey ??= (async () => {
      const pair = (await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const exported = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
      if (!(exported instanceof ArrayBuffer)) {
        throw new Error("expected pkcs8 ArrayBuffer");
      }
      return {
        APPSTORE_KEY_ID: "KEYIDTEST",
        APPSTORE_ISSUER_ID: "00000000-0000-0000-0000-000000000000",
        APPSTORE_BUNDLE_ID: PARITY_BUNDLE_ID,
        APPSTORE_API_KEY: base64UrlEncode(new Uint8Array(exported)),
      };
    })();
    return cachedKey;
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

  function parityPayload(
    originalTransactionId: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      bundleId: PARITY_BUNDLE_ID,
      environment: "Production",
      transactionId: `tx-${originalTransactionId}`,
      originalTransactionId,
      productId: "keel.membership.annual",
      purchaseDate: NOW - 10_000,
      expiresDate: NOW + 86_400_000,
      appAccountToken: PARITY_TOKEN,
      ...overrides,
    };
  }

  function appleFetch(
    originalTransactionId: string,
    payload: Record<string, unknown>,
  ): typeof fetch {
    const impl = async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe(
        `https://api.storekit.apple.com/inApps/v1/subscriptions/${originalTransactionId}`,
      );
      return new Response(
        JSON.stringify({
          data: [
            {
              lastTransactions: [
                {
                  originalTransactionId,
                  signedTransactionInfo: jwsWith(payload),
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    return impl as unknown as typeof fetch;
  }

  function realLookup(
    keyEnv: AppStoreEnv,
    fetchImpl: typeof fetch,
  ): AppStoreLookup {
    return {
      fetchTransaction: (lookupEnv, transactionId, now) =>
        fetchTransaction(
          { ...lookupEnv, ...keyEnv },
          transactionId,
          now,
          fetchImpl,
        ),
      fetchSubscriptionStatus: (
        lookupEnv,
        originalTransactionId,
        address,
        now,
        options,
      ) =>
        fetchSubscriptionStatus(
          { ...lookupEnv, ...keyEnv },
          originalTransactionId,
          address,
          now,
          fetchImpl,
          options,
        ),
    };
  }

  async function issueToken(address: string, token: string): Promise<void> {
    await env.DB.prepare(
      "INSERT INTO app_account_tokens (token, address, created_at) VALUES (?, ?, ?)",
    )
      .bind(token, address, NOW)
      .run();
  }

  it("no ledger + matching token -> owned_current", async () => {
    await issueToken(PARITY_ADDRESS, PARITY_TOKEN);
    const keyEnv = await testKey();
    const response = await check(
      { originalTransactionIds: ["7001"] },
      {
        address: PARITY_ADDRESS,
        lookup: realLookup(keyEnv, appleFetch("7001", parityPayload("7001"))),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "7001", status: "owned_current" }],
    });
  });

  it("current ledger row + token mismatch -> unbound", async () => {
    await issueToken(PARITY_ADDRESS, PARITY_TOKEN);
    await insertLedgerRow("7002", PARITY_ADDRESS);
    const keyEnv = await testKey();
    const response = await check(
      { originalTransactionIds: ["7002"] },
      {
        address: PARITY_ADDRESS,
        lookup: realLookup(
          keyEnv,
          appleFetch(
            "7002",
            parityPayload("7002", { appAccountToken: "tok-not-issued" }),
          ),
        ),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "7002", status: "unbound" }],
    });
  });

  it("address without issued token -> unbound", async () => {
    const keyEnv = await testKey();
    const response = await check(
      { originalTransactionIds: ["7003"] },
      {
        address: PARITY_ADDRESS,
        lookup: realLookup(keyEnv, appleFetch("7003", parityPayload("7003"))),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "7003", status: "unbound" }],
    });
  });

  it("other-address ledger row wins even with valid Apple token candidate", async () => {
    await issueToken(PARITY_ADDRESS, PARITY_TOKEN);
    await insertLedgerRow("7004", PARITY_OTHER);
    const keyEnv = await testKey();
    const response = await check(
      { originalTransactionIds: ["7004"] },
      {
        address: PARITY_ADDRESS,
        lookup: realLookup(keyEnv, appleFetch("7004", parityPayload("7004"))),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "7004", status: "bound_other" }],
    });
  });

  it("current ledger row + matching token + expired latest -> owned_current", async () => {
    await issueToken(PARITY_ADDRESS, PARITY_TOKEN);
    await insertLedgerRow("7005", PARITY_ADDRESS);
    const keyEnv = await testKey();
    const response = await check(
      { originalTransactionIds: ["7005"] },
      {
        address: PARITY_ADDRESS,
        lookup: realLookup(
          keyEnv,
          appleFetch(
            "7005",
            parityPayload("7005", {
              purchaseDate: NOW - 100_000,
              expiresDate: NOW - 1_000,
            }),
          ),
        ),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "7005", status: "owned_current" }],
    });
  });

  it("real payload with null appAccountToken -> unbound", async () => {
    await issueToken(PARITY_ADDRESS, PARITY_TOKEN);
    const keyEnv = await testKey();
    const response = await check(
      { originalTransactionIds: ["7006"] },
      {
        address: PARITY_ADDRESS,
        lookup: realLookup(
          keyEnv,
          appleFetch("7006", parityPayload("7006", { appAccountToken: null })),
        ),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ originalTransactionId: "7006", status: "unbound" }],
    });
  });

  const invalidPayloads: Array<[string, Record<string, unknown>]> = [
    ["bad environment", { environment: "X" }],
    ["foreign bundleId", { bundleId: "com.example.other" }],
    ["family shared", { inAppOwnershipType: "FAMILY_SHARED" }],
    ["unknown product", { productId: "keel.membership.unknown" }],
  ];

  it.each(invalidPayloads)(
    "normalizeTransaction invalid path (%s) -> 400 invalid_transaction without results",
    async (_label, overrides) => {
      await issueToken(PARITY_ADDRESS, PARITY_TOKEN);
      const keyEnv = await testKey();
      const response = await check(
        { originalTransactionIds: ["7007"] },
        {
          address: PARITY_ADDRESS,
          lookup: realLookup(
            keyEnv,
            appleFetch("7007", parityPayload("7007", overrides)),
          ),
        },
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).not.toHaveProperty("results");
      expect((body as { error: { code: string } }).error.code).toBe(
        "invalid_transaction",
      );
    },
  );
});
