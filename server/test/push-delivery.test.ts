/**
 * D31 P2：推送投递（push-v1 草案 §3/§6/§7）。
 *
 * 覆盖：APNs ES256 JWT/头/payload 快照与 ≤55 分钟缓存、FCM 服务账号 OAuth/payload 快照
 * 与缓存、失效码删 token（限定 address）、401/403 不删、429/503 有界重试一次、凭据缺失
 * 跳过告警、日志脱敏；以及 `/v1/messages` 仅首次 inserted 触发（请求消息同通用文案、
 * 阻塞不推、重试不重推、投递异常不影响 202）。
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../src/config";
import worker from "../src/index";
import { handleSendMessage } from "../src/messages";
import {
  APNS_PAYLOAD,
  FCM_ANDROID_NOTIFICATION,
  FCM_NOTIFICATION,
  apnsPayload,
  deliverGenericPush,
} from "../src/push-delivery";
import {
  BASE,
  envelopeFor,
  fromB64url,
  login,
  post,
  sendMessage,
} from "./ws-helpers";

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM push_tokens"),
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM message_receipts"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM refresh_tokens"),
    env.DB.prepare("DELETE FROM refresh_rotations"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** 测试用 EC P-256 / RSA 2048 密钥对（仅测试夹具，非真实凭据）。 */
const TEST_EC_PRIV =
  "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgznUrZkjWkbjrQSrxiTKwrWP33jG1tqp6eyIC5IHX2BOhRANCAARufzcGFdLTQAzT3QtHT06qGEvFfSdZdy61Oz_SqiLHj3hT9tlrA28wrEh0eXrmROZDqZ9mVjMiV0tintpAs7fn";
const TEST_RSA_PRIV =
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQD2ZP3SevJXbugerSKB2MjX6C0OclbUlpzBo-qu9DMKcB7NImc3EVL2eXaRxQKvBSDJCAh_AyC2OP8iZMqztszhlv43M9AEjlKPDZb4FEylfOtY__lRV1_icS9FebhVZ33NsBRnvlA8vMY8KnFC6T3-7EXagzJR5X_ge2xrBV39qUjRDDOu-N3J9Qae-Amn86mGPoagSaqE2BtNYEJAYlzI6Qd_uJW751xAZUgnCp1fynhY3Qfaj8tfn3VUeSM2zx_sW1v6ENzjHy2IHwdfik6tRrRkwnMlV9gewATdyoOEvFBbsXnnyse_kSgW2uD-7IcbjPgoL4HDMevynVo060zzAgMBAAECggEAEmH3g_ATS42lOMCvDeP4HA-g6O6D5ulzuYi6tiHW-wThb2mNLNEYkPX_8CE0MY2e5BC63YsEskOvWUgOzXiqcXw77C9r6iMaKr0XUdvl2gTnZCT422Y666CJJ9RMeea2PpXP9-t9fgKRgaSi_Zx8ORw0m_hk1TJbp4pdzOBCIm4M2wcVMrdwAYTqe0F8DYxr5IDulo1x1k6KrMlu6jkn6qhgjHXfFhj-oxivVXOcQMB1kqJ1PEgRrPP6Sd-9e11Z1KdEvyrw2Ksh12vi9J2Aznur8Xa0Ryb_sEKPMvbxfNyV25k8Czy-EcimLOkP2vpJW-BmIT4wnKl1IKJsbBGNMQKBgQD_fOvoh0dMKLeJKNi53YqgUS8OFAqt_E49TRxPmUm7dOcNqQ2DT-b_j1rXnLIsRhWRXgUSYT_IiJ81dvt_Bs1nlv7uSGw851HXivqdUM4DW4kc1aOhlG8AhL72Y_Xuhk0vCYYxnXwLHd0ZPEFtlBfhgTyeJ9h6gzHpNM48_IHoEQKBgQD242eQ4QfXefn5v4da8OTjxp9RM8l6C9tB2uB1dW6KdTaBZkm2JOVwMJeLri_UApsm2cCWlx0ssrxUZZ4i8EVNhlX-aYmbodqON7ET-38XxkMvXIJxBu8iJP_NV6jx4rUKpAZI3h9xPG7sML2W6dC6iX5mOCLIlhj-_jtVUkcIwwKBgAprnO-Z_OV1T68PdG94QrwxM3sehCT-gm5ro7j3ZpN3vCjJeVyeuKw5u5nJsVau8RhBvnE2eDSEpgG3PaC7tUsBVJqBZ7DAOo1RBNG_xvdKF3iOmiLv--sIfwVrpE87ORCvEcMaSkHl0OvDkmOWw7aV39QPifvNOA7r8XF5Vw8RAoGAM00Zjh9Uc8_iw6SqyZjY1wPEwyjRqsyf6NVEYuPd7mNgyg6pLnIIQwG12858Hb_U4YPJ4wDPjSQuwhLDg1sN64gIgm8HqxE8yuSDpTVTOWt3NnYwnK_mLOAnT1HxxyFmoSloLOgK_IqkOev-2UcImlpLq43qnGekFghZ5-bK3-UCgYEAliPbnyVwIYLQdjzqFKx2CWxtROFcji8IvHlc_O7mQhKbYo55xdg2R7isPmK8NoEafnPpmpBX_TZPS146yXZ8g-M_NejaoUZnQHfD65Kl_TVXHxT36Xa7s4H5S8fZ3yl663DawYgl_28TlrKx_LMuk0ZRb7DDkORt4HFlPLfc3Gs";

const RECIPIENT = "kl1pushdeliveryrecipientaddress000001";
const OTHER_ADDRESS = "kl1pushdeliveryotheraddress0000000002";
const IOS_TOKEN =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const IOS_TOKEN_2 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const ANDROID_TOKEN = "fcm-token:APA91b_abcdefghijklmnopqrstuvwxyz0123456789";
const ANDROID_TOKEN_2 = "fcm-token:APA91b_secondtoken0123456789abcdefghijklmnop";
const EXAMPLE_MID = "AbCdEfGhIjKlMnOpQrStUv";
const INVALID_MIDS: Array<string | null | undefined> = [
  undefined,
  null,
  "",
  "short",
  "A".repeat(21),
  "A".repeat(23),
  `${"A".repeat(21)}+`,
  `${"A".repeat(21)}/`,
  `${"A".repeat(21)}=`,
  `${"A".repeat(21)} `,
];

function baseEnv(overrides: Record<string, unknown>): Env {
  return { DB: env.DB, ...overrides } as unknown as Env;
}

function apnsEnv(tag: string, overrides: Record<string, unknown> = {}): Env {
  return baseEnv({
    APNS_P8: TEST_EC_PRIV,
    APNS_KEY_ID: `KEY_${tag}`,
    APNS_TEAM_ID: `TEAM_${tag}`,
    APNS_TOPIC: "org.dessage.keel.test",
    APNS_ENVIRONMENT: "sandbox",
    ...overrides,
  });
}

function fcmEnv(tag: string, overrides: Record<string, unknown> = {}): Env {
  return baseEnv({
    FCM_PROJECT_ID: `keel-test-${tag}`,
    FCM_CLIENT_EMAIL: `push-${tag}@keel-test.iam.gserviceaccount.com`,
    FCM_PRIVATE_KEY: TEST_RSA_PRIV,
    ...overrides,
  });
}

async function seedToken(
  address: string,
  platform: "ios" | "android",
  token: string,
  enabled: 0 | 1 = 1,
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO push_tokens
       (platform, token, address, push_enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(platform, token) DO UPDATE SET
       address = excluded.address,
       push_enabled = excluded.push_enabled,
       updated_at = excluded.updated_at`,
  )
    .bind(platform, token, address, enabled, now, now)
    .run();
}

async function tokenRows(): Promise<
  Array<{ platform: string; token: string; address: string; push_enabled: number }>
> {
  const rows = await env.DB.prepare(
    "SELECT platform, token, address, push_enabled FROM push_tokens ORDER BY platform, token",
  ).all<{ platform: string; token: string; address: string; push_enabled: number }>();
  return rows.results ?? [];
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

function mockFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  }) as typeof fetch;
  return { fn, calls };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function headerOf(call: FetchCall, name: string): string | null {
  return new Headers(call.init.headers).get(name);
}

async function sha256Hex16(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex.slice(0, 16);
}

function captureWarn(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  });
  return lines;
}

async function verifyJwt(
  jwt: string,
  pkcs8B64: string,
  alg: "ES256" | "RS256",
): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown> }> {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    fromB64url(pkcs8B64),
    alg === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    true,
    ["sign"],
  );
  const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
  const publicJwk =
    alg === "ES256"
      ? { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }
      : { kty: "RSA", n: jwk.n, e: jwk.e };
  const key = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    alg === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const signature = fromB64url(signaturePart);
  const verified =
    alg === "ES256"
      ? await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          signature,
          signingInput,
        )
      : await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          key,
          signature,
          signingInput,
        );
  expect(verified).toBe(true);
  const decode = (part: string) =>
    JSON.parse(new TextDecoder().decode(fromB64url(part))) as Record<string, unknown>;
  return { header: decode(headerPart), payload: decode(payloadPart) };
}

describe("deliverGenericPush — APNs", () => {
  it("sends the generic payload snapshot with an ES256 JWT and caches it for <=55 minutes", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    const { fn, calls } = mockFetch(() => new Response(null, { status: 200 }));
    const testEnv = apnsEnv("snap");
    const t0 = 1_800_000_000_000;

    await deliverGenericPush(testEnv, RECIPIENT, { fetchImpl: fn, now: t0 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(
      `https://api.sandbox.push.apple.com/3/device/${IOS_TOKEN}`,
    );
    expect(call.init.method).toBe("POST");
    expect(headerOf(call, "apns-topic")).toBe("org.dessage.keel.test");
    expect(headerOf(call, "apns-push-type")).toBe("alert");
    expect(headerOf(call, "apns-priority")).toBe("10");
    expect(headerOf(call, "content-type")).toBe("application/json");
    const authorization = headerOf(call, "authorization");
    expect(authorization).toMatch(/^bearer [A-Za-z0-9._-]+$/);
    const jwt = authorization!.slice("bearer ".length);
    const { header, payload } = await verifyJwt(jwt, TEST_EC_PRIV, "ES256");
    expect(header).toEqual({ alg: "ES256", kid: "KEY_snap" });
    expect(payload).toEqual({ iss: "TEAM_snap", iat: Math.floor(t0 / 1000) });

    expect(call.init.body).toBe(APNS_PAYLOAD);
    const parsed = JSON.parse(APNS_PAYLOAD) as Record<string, unknown>;
    expect(parsed).toEqual({
      aps: {
        alert: { "loc-key": "KEEL_GENERIC_MSG" },
        "content-available": 1,
        sound: "default",
      },
    });
    for (const forbidden of [
      "badge",
      "mutable-content",
      "thread-id",
      "collapse-id",
      "sender",
      "messageId",
      "conversation",
    ]) {
      expect(APNS_PAYLOAD).not.toContain(forbidden);
    }

    // 1 秒后复用缓存 JWT（不重签）。
    await deliverGenericPush(testEnv, RECIPIENT, { fetchImpl: fn, now: t0 + 1_000 });
    expect(calls).toHaveLength(2);
    expect(headerOf(calls[1]!, "authorization")).toBe(authorization);

    // 超过 55 分钟重新签发。
    const later = t0 + 56 * 60 * 1000;
    await deliverGenericPush(testEnv, RECIPIENT, { fetchImpl: fn, now: later });
    expect(calls).toHaveLength(3);
    const refreshedAuth = headerOf(calls[2]!, "authorization")!;
    expect(refreshedAuth).not.toBe(authorization);
    const refreshed = await verifyJwt(
      refreshedAuth.slice("bearer ".length),
      TEST_EC_PRIV,
      "ES256",
    );
    expect(refreshed.payload.iat).toBe(Math.floor(later / 1000));
  });

  it("uses the production APNs host when APNS_ENVIRONMENT=production", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    const { fn, calls } = mockFetch(() => new Response(null, { status: 200 }));
    await deliverGenericPush(
      apnsEnv("prod", { APNS_ENVIRONMENT: "production" }),
      RECIPIENT,
      { fetchImpl: fn, now: 1_800_000_000_000 },
    );
    expect(calls[0]?.url).toBe(
      `https://api.push.apple.com/3/device/${IOS_TOKEN}`,
    );
    expect(calls[0]?.init.body).toBe(APNS_PAYLOAD);
  });

  it("adds aps.mutable-content and top-level mid for a canonical message id with an exact payload snapshot", async () => {
    expect(EXAMPLE_MID).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    const { fn, calls } = mockFetch(() => new Response(null, { status: 200 }));

    await deliverGenericPush(apnsEnv("mid"), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
      messageId: EXAMPLE_MID,
    });
    expect(calls).toHaveLength(1);
    const body = String(calls[0]!.init.body);
    expect(body).toBe(apnsPayload(EXAMPLE_MID));
    expect(body).toBe(
      `{"aps":{"alert":{"loc-key":"KEEL_GENERIC_MSG"},"content-available":1,"mutable-content":1,"sound":"default"},"mid":"${EXAMPLE_MID}"}`,
    );
    const parsed = JSON.parse(body) as Record<string, unknown>;
    expect(parsed).toEqual({
      aps: {
        alert: { "loc-key": "KEEL_GENERIC_MSG" },
        "content-available": 1,
        "mutable-content": 1,
        sound: "default",
      },
      mid: EXAMPLE_MID,
    });
    expect(Object.keys(parsed)).toEqual(["aps", "mid"]);
    expect(Object.keys(parsed.aps as Record<string, unknown>)).toEqual([
      "alert",
      "content-available",
      "mutable-content",
      "sound",
    ]);
    expect((parsed.aps as Record<string, unknown>)["mutable-content"]).toBe(1);
    for (const forbidden of [
      "badge",
      "thread-id",
      "collapse-id",
      "sender",
      "messageId",
      "conversation",
      '"content"',
      "count",
      "peer",
      "aps-priority",
      "apns-collapse-id",
    ]) {
      expect(body).not.toContain(forbidden);
    }
  });

  it("omits mid for missing, null or invalid message ids and still delivers the generic payload", async () => {
    expect(APNS_PAYLOAD).toBe(
      '{"aps":{"alert":{"loc-key":"KEEL_GENERIC_MSG"},"content-available":1,"sound":"default"}}',
    );
    expect(APNS_PAYLOAD).not.toContain("mutable-content");
    expect(apnsPayload()).toBe(APNS_PAYLOAD);
    expect(apnsPayload(null)).toBe(APNS_PAYLOAD);
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    const testEnv = apnsEnv("mid-invalid");
    for (const [index, invalid] of INVALID_MIDS.entries()) {
      const { fn, calls } = mockFetch(() => new Response(null, { status: 200 }));
      await deliverGenericPush(testEnv, RECIPIENT, {
        fetchImpl: fn,
        now: 1_800_000_000_000 + index,
        messageId: invalid,
      });
      expect(calls, String(invalid)).toHaveLength(1);
      const body = String(calls[0]!.init.body);
      expect(body, String(invalid)).toBe(APNS_PAYLOAD);
      expect(body, String(invalid)).toBe(apnsPayload(invalid));
      const parsed = JSON.parse(body) as Record<string, unknown>;
      expect("mid" in parsed, String(invalid)).toBe(false);
      expect(
        Object.keys(parsed.aps as Record<string, unknown>),
        String(invalid),
      ).toEqual(["alert", "content-available", "sound"]);
      expect(parsed.aps, String(invalid)).not.toHaveProperty("mutable-content");
    }
  });

  it("never logs mid in APNs warning lines", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    const warns = captureWarn();
    const { fn } = mockFetch(() => json(500, { reason: "InternalServerError" }));
    await deliverGenericPush(apnsEnv("mid-log"), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
      messageId: EXAMPLE_MID,
    });
    const joined = warns.join("\n");
    expect(joined).toContain("provider=apns");
    expect(joined).toContain("status=500");
    expect(joined).not.toContain(EXAMPLE_MID);
    expect(joined).not.toContain("mid=");
  });

  it("deletes the token on 410 and invalid 400 reasons, keeps it on other 400", async () => {
    const testEnv = apnsEnv("matrix");
    const warns = captureWarn();
    const cases: Array<{ status: number; reason?: string; deleted: boolean }> = [
      { status: 410, deleted: true },
      { status: 400, reason: "BadDeviceToken", deleted: true },
      { status: 400, reason: "Unregistered", deleted: true },
      { status: 400, reason: "DeviceTokenNotForTopic", deleted: true },
      { status: 400, reason: "BadCollapseId", deleted: false },
    ];
    for (const [index, item] of cases.entries()) {
      await seedToken(RECIPIENT, "ios", IOS_TOKEN);
      const { fn, calls } = mockFetch(() =>
        json(item.status, item.reason === undefined ? {} : { reason: item.reason }),
      );
      await deliverGenericPush(testEnv, RECIPIENT, {
        fetchImpl: fn,
        now: 1_800_000_000_000 + index,
      });
      expect(calls).toHaveLength(1);
      const rows = await tokenRows();
      if (item.deleted) {
        expect(rows).toEqual([]);
      } else {
        expect(rows).toHaveLength(1);
      }
    }
    const joined = warns.join("\n");
    expect(joined).toContain("provider=apns");
    expect(joined).toContain("status=410");
    expect(joined).toContain("outcome=deleted");
    expect(joined).toContain("reason=BadDeviceToken");
    expect(joined).toContain("outcome=kept");
    expect(joined).not.toContain(IOS_TOKEN);
    expect(joined).not.toContain(RECIPIENT);
  });

  it("keeps the token on 401/403 credential errors, 500 and network errors", async () => {
    const testEnv = apnsEnv("cred");
    const warns = captureWarn();
    const responses: Array<() => Response> = [
      () => json(401, { reason: "InvalidProviderToken" }),
      () => json(403, { reason: "MissingProviderToken" }),
      () => json(500, { reason: "InternalServerError" }),
      () => {
        throw new Error(`network failure for ${IOS_TOKEN}`);
      },
    ];
    for (const [index, next] of responses.entries()) {
      await seedToken(RECIPIENT, "ios", IOS_TOKEN);
      const { fn, calls } = mockFetch(() => next());
      await deliverGenericPush(testEnv, RECIPIENT, {
        fetchImpl: fn,
        now: 1_800_000_000_000 + index,
      });
      expect(calls).toHaveLength(1);
      expect(await tokenRows()).toHaveLength(1);
    }
    const joined = warns.join("\n");
    expect(joined).toContain("outcome=credential_error");
    expect(joined).toContain("status=0");
    expect(joined).toContain("outcome=kept");
    expect(joined).not.toContain(IOS_TOKEN);
  });

  it("retries once on 429/503 with bounded Retry-After and keeps the token on repeated failure", async () => {
    const testEnv = apnsEnv("retry");
    captureWarn();
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };

    // 429 -> 200：重试一次成功。
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    let attempt = 0;
    let mock = mockFetch(() => {
      attempt += 1;
      return attempt === 1
        ? json(429, { reason: "TooManyRequests" }, { "retry-after": "1" })
        : new Response(null, { status: 200 });
    });
    await deliverGenericPush(testEnv, RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
      sleep,
      messageId: EXAMPLE_MID,
    });
    expect(mock.calls).toHaveLength(2);
    expect(sleeps).toEqual([1_000]);
    expect(await tokenRows()).toHaveLength(1);
    for (const call of mock.calls) {
      const body = String(call.init.body);
      expect(body).toBe(apnsPayload(EXAMPLE_MID));
      expect(JSON.parse(body)).toMatchObject({ mid: EXAMPLE_MID });
    }

    // 503 且 Retry-After 超出剩余预算：直接放弃重试，不删 token。
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    mock = mockFetch(() =>
      json(503, { reason: "ServiceUnavailable" }, { "retry-after": "60" }),
    );
    await deliverGenericPush(testEnv, RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
      sleep,
      messageId: EXAMPLE_MID,
    });
    expect(mock.calls).toHaveLength(1);
    expect(sleeps).toEqual([1_000]);
    expect(await tokenRows()).toHaveLength(1);
    expect(String(mock.calls[0]!.init.body)).toBe(apnsPayload(EXAMPLE_MID));

    // 429（无 Retry-After，默认 1 秒）-> 410：重试返回失效码仍删 token。
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    attempt = 0;
    mock = mockFetch(() => {
      attempt += 1;
      return attempt === 1
        ? json(429, { reason: "TooManyRequests" })
        : json(410, { reason: "Unregistered" });
    });
    await deliverGenericPush(testEnv, RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
      sleep,
      messageId: EXAMPLE_MID,
    });
    expect(mock.calls).toHaveLength(2);
    expect(sleeps).toEqual([1_000, 1_000]);
    expect(await tokenRows()).toEqual([]);
    expect(String(mock.calls[0]!.init.body)).toBe(apnsPayload(EXAMPLE_MID));
    expect(String(mock.calls[1]!.init.body)).toBe(apnsPayload(EXAMPLE_MID));
  });

  it("skips delivery with one redacted warning when APNs credentials are missing", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    const warns = captureWarn();
    const { fn, calls } = mockFetch(() => new Response(null, { status: 200 }));
    await deliverGenericPush(baseEnv({}), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
    });
    // 同 isolate/5 分钟窗内再次触发不重复刷配置告警。
    await deliverGenericPush(baseEnv({}), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
    });
    expect(calls).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("provider=apns");
    expect(warns[0]).toContain("outcome=config_skipped");
    expect(warns[0]).not.toContain(IOS_TOKEN);
    expect(warns[0]).not.toContain(RECIPIENT);
    expect(warns[0]).not.toContain(TEST_EC_PRIV);
  });

  it("counts real fetch elapsed time against the shared delivery deadline", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    await seedToken(RECIPIENT, "ios", IOS_TOKEN_2);
    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    const warns = captureWarn();
    let clockNow = 1_000_000;
    const clock = () => clockNow;
    const { fn, calls } = mockFetch((url) => {
      if (url.includes("/3/device/")) {
        // 首次 APNs fetch 耗尽 15 秒预算。
        clockNow += 15_000;
        return new Response(null, { status: 200 });
      }
      return json(200, { access_token: "ya29.test-access-token", expires_in: 3599 });
    });
    await deliverGenericPush(
      {
        ...apnsEnv("budget"),
        ...fcmEnv("budget"),
      } as Env,
      RECIPIENT,
      { fetchImpl: fn, now: 1_800_000_000_000, clock },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain(`/3/device/${IOS_TOKEN}`);
    expect(await tokenRows()).toHaveLength(3);
    const joined = warns.join("\n");
    expect(joined).toContain("provider=apns");
    expect(joined).toContain("provider=fcm");
    expect(joined).toContain("outcome=budget_exhausted");
    expect(joined).not.toContain(IOS_TOKEN);
    expect(joined).not.toContain(ANDROID_TOKEN);
  });

  it("abandons the retry when Retry-After is not smaller than the real remaining budget", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    captureWarn();
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    let clockNow = 1_000_000;
    const { fn, calls } = mockFetch(() => {
      clockNow += 14_500;
      return json(429, { reason: "TooManyRequests" }, { "retry-after": "1" });
    });
    await deliverGenericPush(apnsEnv("budget-retry"), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
      clock: () => clockNow,
      sleep,
    });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(await tokenRows()).toHaveLength(1);
  });

  it(
    "aborts a hung APNs fetch after the 5 second request timeout",
    async () => {
      await seedToken(RECIPIENT, "ios", IOS_TOKEN);
      const warns = captureWarn();
      let seenSignal: AbortSignal | undefined;
      const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          seenSignal!.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }) as typeof fetch;
      const started = Date.now();
      await deliverGenericPush(apnsEnv("abort"), RECIPIENT, {
        fetchImpl,
        now: 1_800_000_000_000,
      });
      const elapsed = Date.now() - started;
      expect(seenSignal?.aborted).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(4_500);
      expect(elapsed).toBeLessThan(8_000);
      expect(await tokenRows()).toHaveLength(1);
      expect(warns.join("\n")).toContain("status=0 outcome=kept");
    },
    10_000,
  );

  it("logs kept when the invalid token row was concurrently rebound (meta.changes=0)", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    const warns = captureWarn();
    const { fn } = mockFetch(async () => {
      await env.DB.prepare(
        "UPDATE push_tokens SET address = ? WHERE platform = 'ios' AND token = ?",
      )
        .bind(OTHER_ADDRESS, IOS_TOKEN)
        .run();
      return json(410, { reason: "Unregistered" });
    });
    await deliverGenericPush(apnsEnv("rebind"), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
    });
    expect(await tokenRows()).toEqual([
      {
        platform: "ios",
        token: IOS_TOKEN,
        address: OTHER_ADDRESS,
        push_enabled: 1,
      },
    ]);
    const joined = warns.join("\n");
    expect(joined).toContain("outcome=kept");
    expect(joined).not.toContain("outcome=deleted");
  });
});

describe("deliverGenericPush — FCM", () => {
  const OAUTH_URL = "https://oauth2.googleapis.com/token";

  function fcmMock(
    tag: string,
    sendResponses: Array<() => Response>,
    oauth: () => Response = () =>
      json(200, { access_token: "ya29.test-access-token", expires_in: 3599 }),
  ) {
    const queue = [...sendResponses];
    return mockFetch((url) => {
      if (url === OAUTH_URL) return oauth();
      const next = queue.shift();
      if (next === undefined) throw new Error(`unexpected FCM call ${url}`);
      return next();
    });
  }

  it("exchanges a service-account RS256 JWT for an OAuth token, sends the generic payload snapshot and caches the token", async () => {
    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    const mock = fcmMock("snap", [
      () => json(200, { name: "projects/keel-test-snap/messages/1" }),
      () => json(200, { name: "projects/keel-test-snap/messages/2" }),
      () => json(200, { name: "projects/keel-test-snap/messages/3" }),
      () => json(200, { name: "projects/keel-test-snap/messages/4" }),
    ]);
    const testEnv = fcmEnv("snap");
    const t0 = 1_800_000_000_000;

    await deliverGenericPush(testEnv, RECIPIENT, { fetchImpl: mock.fn, now: t0 });
    expect(mock.calls).toHaveLength(2);

    const oauthCall = mock.calls[0]!;
    expect(oauthCall.url).toBe(OAUTH_URL);
    expect(oauthCall.init.method).toBe("POST");
    expect(headerOf(oauthCall, "content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const oauthBody = String(oauthCall.init.body);
    expect(oauthBody).toContain(
      `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}`,
    );
    const assertion = decodeURIComponent(
      oauthBody.split("&assertion=")[1] ?? "",
    );
    const { header, payload } = await verifyJwt(assertion, TEST_RSA_PRIV, "RS256");
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({
      iss: "push-snap@keel-test.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: OAUTH_URL,
      iat: Math.floor(t0 / 1000),
      exp: Math.floor(t0 / 1000) + 3600,
    });

    const sendCall = mock.calls[1]!;
    expect(sendCall.url).toBe(
      "https://fcm.googleapis.com/v1/projects/keel-test-snap/messages:send",
    );
    expect(sendCall.init.method).toBe("POST");
    expect(headerOf(sendCall, "authorization")).toBe("Bearer ya29.test-access-token");
    expect(headerOf(sendCall, "content-type")).toBe("application/json");
    const bodyText = String(sendCall.init.body);
    const parsed = JSON.parse(bodyText) as {
      message: {
        token: string;
        notification: Record<string, unknown>;
        data: Record<string, unknown>;
        android: Record<string, unknown>;
      };
    };
    expect(parsed).toEqual({
      message: {
        token: ANDROID_TOKEN,
        notification: FCM_NOTIFICATION,
        data: { v: "1" },
        android: { priority: "HIGH", notification: FCM_ANDROID_NOTIFICATION },
      },
    });
    expect(FCM_NOTIFICATION).toEqual({
      title: "New message",
      body: "Open Keel to check your messages.",
    });
    expect(FCM_ANDROID_NOTIFICATION).toEqual({
      title_loc_key: "KEEL_GENERIC_MSG_TITLE",
      body_loc_key: "KEEL_GENERIC_MSG_BODY",
    });
    // schema 层级：本地化键只允许在 message.android.notification 中，
    // 顶层 message.notification 仅允许 title/body/image。
    expect(Object.keys(parsed.message)).toEqual([
      "token",
      "notification",
      "data",
      "android",
    ]);
    expect(Object.keys(parsed.message.notification)).toEqual(["title", "body"]);
    expect(parsed.message.notification).not.toHaveProperty("title_loc_key");
    expect(parsed.message.notification).not.toHaveProperty("body_loc_key");
    expect(Object.keys(parsed.message.android)).toEqual(["priority", "notification"]);
    expect(
      Object.keys(parsed.message.android.notification as Record<string, unknown>),
    ).toEqual(["title_loc_key", "body_loc_key"]);
    expect(parsed.message.data).toEqual({ v: "1" });
    for (const forbidden of ["badge", "sender", "messageId", "conversation"]) {
      expect(bodyText).not.toContain(forbidden);
    }

    // 1 秒后复用缓存 OAuth token（只发 send）。
    await deliverGenericPush(testEnv, RECIPIENT, { fetchImpl: mock.fn, now: t0 + 1_000 });
    expect(mock.calls).toHaveLength(3);
    expect(mock.calls[2]!.url).toContain("/messages:send");

    // 超过 55 分钟重新换 OAuth token。
    await deliverGenericPush(testEnv, RECIPIENT, {
      fetchImpl: mock.fn,
      now: t0 + 56 * 60 * 1000,
    });
    expect(mock.calls).toHaveLength(5);
    expect(mock.calls[3]!.url).toBe(OAUTH_URL);
  });

  it("adds data.mid only for a canonical message id and keeps the exact payload snapshot", async () => {
    expect(EXAMPLE_MID).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    const mock = fcmMock("mid", [
      () => json(200, { name: "projects/keel-test-mid/messages/1" }),
    ]);
    await deliverGenericPush(fcmEnv("mid"), RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
      messageId: EXAMPLE_MID,
    });
    const sendCall = mock.calls.find((call) => call.url.includes("/messages:send"));
    expect(sendCall).toBeDefined();
    const body = String(sendCall!.init.body);
    const parsed = JSON.parse(body) as { message: Record<string, unknown> };
    expect(parsed).toEqual({
      message: {
        token: ANDROID_TOKEN,
        notification: FCM_NOTIFICATION,
        data: { v: "1", mid: EXAMPLE_MID },
        android: { priority: "HIGH", notification: FCM_ANDROID_NOTIFICATION },
      },
    });
    expect(Object.keys(parsed.message)).toEqual([
      "token",
      "notification",
      "data",
      "android",
    ]);
    expect(Object.keys(parsed.message.data as Record<string, unknown>)).toEqual([
      "v",
      "mid",
    ]);
    const notification = parsed.message.notification as Record<string, unknown>;
    expect(notification).toEqual({
      title: "New message",
      body: "Open Keel to check your messages.",
    });
    expect(Object.keys(notification)).toEqual(["title", "body"]);
    expect(notification).not.toHaveProperty("title_loc_key");
    expect(notification).not.toHaveProperty("body_loc_key");
    expect(Object.keys(parsed.message.android as Record<string, unknown>)).toEqual([
      "priority",
      "notification",
    ]);
    expect(parsed.message.android).toEqual({
      priority: "HIGH",
      notification: {
        title_loc_key: "KEEL_GENERIC_MSG_TITLE",
        body_loc_key: "KEEL_GENERIC_MSG_BODY",
      },
    });
    expect(
      Object.keys(
        (parsed.message.android as { notification: Record<string, unknown> })
          .notification,
      ),
    ).toEqual(["title_loc_key", "body_loc_key"]);
    for (const forbidden of [
      "badge",
      "mutable-content",
      "thread-id",
      "collapse-id",
      "tag",
      "collapse_key",
      "channel_id",
      "sender",
      "messageId",
      "conversation",
      "content",
      "count",
      "peer",
    ]) {
      expect(body).not.toContain(forbidden);
    }
  });

  it("omits data.mid for missing, null or invalid message ids and still delivers", async () => {
    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    for (const [index, invalid] of INVALID_MIDS.entries()) {
      const tag = `mid-invalid-${index}`;
      const mock = fcmMock(tag, [
        () => json(200, { name: `projects/keel-test-${tag}/messages/1` }),
      ]);
      await deliverGenericPush(fcmEnv(tag), RECIPIENT, {
        fetchImpl: mock.fn,
        now: 1_800_000_000_000 + index,
        messageId: invalid,
      });
      const sendCall = mock.calls.find((call) =>
        call.url.includes("/messages:send"),
      );
      expect(sendCall, String(invalid)).toBeDefined();
      const body = String(sendCall!.init.body);
      expect(JSON.parse(body), String(invalid)).toEqual({
        message: {
          token: ANDROID_TOKEN,
          notification: FCM_NOTIFICATION,
          data: { v: "1" },
          android: { priority: "HIGH", notification: FCM_ANDROID_NOTIFICATION },
        },
      });
      expect(body, String(invalid)).not.toContain('"mid"');
      expect(body, String(invalid)).not.toContain('"messageId"');
    }
  });

  it("never logs mid in FCM warning lines", async () => {
    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    const warns = captureWarn();
    const mock = fcmMock("mid-log", [() => json(500, {})]);
    await deliverGenericPush(fcmEnv("mid-log"), RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
      messageId: EXAMPLE_MID,
    });
    const joined = warns.join("\n");
    expect(joined).toContain("provider=fcm");
    expect(joined).toContain("status=500");
    expect(joined).not.toContain(EXAMPLE_MID);
    expect(joined).not.toContain("mid=");
  });

  it("deletes the token on 404 and invalid-token 400, keeps it on other 400", async () => {
    const testEnv = fcmEnv("matrix");
    const warns = captureWarn();
    const cases: Array<{ status: number; body: unknown; deleted: boolean }> = [
      {
        status: 404,
        body: {
          error: {
            code: 404,
            message: "Requested entity was not found.",
            status: "NOT_FOUND",
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "UNREGISTERED",
              },
            ],
          },
        },
        deleted: true,
      },
      {
        status: 400,
        body: {
          error: {
            code: 400,
            message: "The registration token is not a valid FCM registration token",
            status: "INVALID_ARGUMENT",
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "UNREGISTERED",
              },
            ],
          },
        },
        deleted: true,
      },
      {
        status: 400,
        body: {
          error: {
            code: 400,
            message: "Invalid registration token",
            status: "INVALID_ARGUMENT",
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "INVALID_REGISTRATION_TOKEN",
              },
            ],
          },
        },
        deleted: true,
      },
      {
        status: 404,
        body: {
          error: {
            code: 404,
            message: "Requested entity was not found.",
            status: "NOT_FOUND",
          },
        },
        deleted: false,
      },
      {
        // 仅 message 提示 token 无效、无结构化 errorCode：严禁删除。
        status: 400,
        body: {
          error: {
            code: 400,
            message: "The registration token is not a valid FCM registration token",
            status: "INVALID_ARGUMENT",
          },
        },
        deleted: false,
      },
      {
        status: 400,
        body: {
          error: {
            code: 400,
            message: "Invalid JSON payload received.",
            status: "INVALID_ARGUMENT",
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "INVALID_ARGUMENT",
              },
            ],
          },
        },
        deleted: false,
      },
      {
        status: 400,
        body: {
          error: {
            code: 400,
            message: "Request contains an invalid argument.",
            status: "FAILED_PRECONDITION",
          },
        },
        deleted: false,
      },
    ];
    for (const [index, item] of cases.entries()) {
      await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
      const mock = fcmMock("matrix", [() => json(item.status, item.body)]);
      await deliverGenericPush(testEnv, RECIPIENT, {
        fetchImpl: mock.fn,
        now: 1_800_000_000_000 + index,
      });
      const rows = await tokenRows();
      if (item.deleted) expect(rows).toEqual([]);
      else expect(rows).toHaveLength(1);
    }
    const joined = warns.join("\n");
    expect(joined).toContain("provider=fcm");
    expect(joined).toContain("outcome=deleted");
    expect(joined).toContain("reason=UNREGISTERED");
    expect(joined).toContain("reason=INVALID_REGISTRATION_TOKEN");
    expect(joined).toContain("outcome=kept");
    expect(joined).not.toContain(ANDROID_TOKEN);
    expect(joined).not.toContain(RECIPIENT);
  });

  it("keeps the token on 401/403, 500, network errors and OAuth failures", async () => {
    const warns = captureWarn();
    const cases: Array<{ send: () => Response; oauth?: () => Response }> = [
      {
        send: () =>
          json(401, { error: { status: "UNAUTHENTICATED", message: "bad token" } }),
      },
      {
        send: () =>
          json(403, { error: { status: "PERMISSION_DENIED", message: "denied" } }),
      },
      { send: () => json(500, { error: { status: "INTERNAL", message: "boom" } }) },
      {
        send: () => {
          throw new Error("network down");
        },
      },
      {
        send: () => json(200, {}),
        oauth: () => json(500, { error: "server_error" }),
      },
      {
        send: () => json(200, {}),
        oauth: () => {
          throw new Error("oauth network down");
        },
      },
    ];
    for (const [index, item] of cases.entries()) {
      await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
      const tag = `cred${index}`;
      const mock = fcmMock(tag, [item.send], item.oauth);
      await deliverGenericPush(fcmEnv(tag), RECIPIENT, {
        fetchImpl: mock.fn,
        now: 1_800_000_000_000 + index,
      });
      expect(await tokenRows()).toHaveLength(1);
    }
    const joined = warns.join("\n");
    expect(joined).toContain("outcome=credential_error");
    expect(joined).toContain("outcome=oauth_failed");
    expect(joined).toContain("status=0");
    expect(joined).not.toContain(ANDROID_TOKEN);
    expect(joined).not.toContain("ya29.test-access-token");
  });

  it("retries once on 429/503 with bounded Retry-After and keeps the token on repeated failure", async () => {
    const testEnv = fcmEnv("retry");
    captureWarn();
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };

    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    let attempt = 0;
    let mock = fcmMock("retry", [
      () => {
        attempt += 1;
        return json(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "1" });
      },
      () => new Response(null, { status: 200 }),
    ]);
    await deliverGenericPush(testEnv, RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
      sleep,
      messageId: EXAMPLE_MID,
    });
    expect(attempt).toBe(1);
    expect(mock.calls).toHaveLength(3); // oauth + 429 + retry 200
    expect(sleeps).toEqual([1_000]);
    expect(await tokenRows()).toHaveLength(1);
    const retrySendCalls = mock.calls.filter((call) =>
      call.url.includes("/messages:send"),
    );
    expect(retrySendCalls).toHaveLength(2);
    for (const call of retrySendCalls) {
      const parsed = JSON.parse(String(call.init.body)) as {
        message: {
          notification: Record<string, unknown>;
          data: Record<string, unknown>;
          android: Record<string, unknown>;
        };
      };
      expect(parsed.message.data).toEqual({ v: "1", mid: EXAMPLE_MID });
      expect(parsed.message.notification).toEqual(FCM_NOTIFICATION);
      expect(Object.keys(parsed.message.notification)).toEqual(["title", "body"]);
      expect(parsed.message.android).toEqual({
        priority: "HIGH",
        notification: FCM_ANDROID_NOTIFICATION,
      });
    }

    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    mock = fcmMock("retry2", [
      () => json(503, { error: { status: "UNAVAILABLE" } }, { "retry-after": "60" }),
    ]);
    await deliverGenericPush(fcmEnv("retry2"), RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
      sleep,
      messageId: EXAMPLE_MID,
    });
    expect(mock.calls).toHaveLength(2); // oauth + 1 send（Retry-After 超预算直接放弃）
    expect(sleeps).toEqual([1_000]);
    expect(await tokenRows()).toHaveLength(1);
    const singleSendCall = mock.calls.find((call) =>
      call.url.includes("/messages:send"),
    );
    expect(singleSendCall).toBeDefined();
    const singleBody = JSON.parse(String(singleSendCall!.init.body)) as {
      message: {
        notification: Record<string, unknown>;
        data: Record<string, unknown>;
        android: Record<string, unknown>;
      };
    };
    expect(singleBody.message.data).toEqual({ v: "1", mid: EXAMPLE_MID });
    expect(singleBody.message.notification).toEqual(FCM_NOTIFICATION);
    expect(singleBody.message.android).toEqual({
      priority: "HIGH",
      notification: FCM_ANDROID_NOTIFICATION,
    });
  });

  it("skips delivery with one redacted warning when FCM credentials are missing", async () => {
    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    const warns = captureWarn();
    const { fn, calls } = mockFetch(() => new Response(null, { status: 200 }));
    await deliverGenericPush(baseEnv({}), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
    });
    // 同 isolate/5 分钟窗内再次触发不重复刷配置告警。
    await deliverGenericPush(baseEnv({}), RECIPIENT, {
      fetchImpl: fn,
      now: 1_800_000_000_000,
    });
    expect(calls).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("provider=fcm");
    expect(warns[0]).toContain("outcome=config_skipped");
    expect(warns[0]).not.toContain(ANDROID_TOKEN);
    expect(warns[0]).not.toContain(RECIPIENT);
    expect(warns[0]).not.toContain(TEST_RSA_PRIV);
  });

  it("deletes only the failed token and keeps other addresses' tokens", async () => {
    await seedToken(RECIPIENT, "android", ANDROID_TOKEN);
    await seedToken(OTHER_ADDRESS, "android", ANDROID_TOKEN_2);
    const mock = fcmMock("scope", [
      () =>
        json(404, {
          error: {
            status: "NOT_FOUND",
            details: [
              {
                errorCode: "UNREGISTERED",
              },
            ],
          },
        }),
    ]);
    await deliverGenericPush(fcmEnv("scope"), RECIPIENT, {
      fetchImpl: mock.fn,
      now: 1_800_000_000_000,
    });
    expect(await tokenRows()).toEqual([
      {
        platform: "android",
        token: ANDROID_TOKEN_2,
        address: OTHER_ADDRESS,
        push_enabled: 1,
      },
    ]);
  });
});

describe("POST /v1/messages push trigger", () => {
  function fakeCtx(): { ctx: ExecutionContext; waits: Promise<unknown>[] } {
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        waits.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    return { ctx, waits };
  }

  function sendRequest(envelope: string): Request {
    return new Request(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope }),
    });
  }

  it("pushes once on first inserted message, not on idempotent retries, and uses the generic payload for requests too", async () => {
    const sender = await login(0xd1);
    const recipient = await login(0xd2);
    const initialRequest = await sendMessage(sender, recipient.address);
    expect(initialRequest.id).toBeTypeOf("string");
    const accepted = await post(
      `/v1/requests/${sender.address}/accept`,
      {},
      recipient.accessToken,
    );
    expect(accepted.status).toBe(200);

    await seedToken(recipient.address, "ios", IOS_TOKEN);
    const mock = mockFetch(() => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", mock.fn);
    const triggerEnv = {
      ...apnsEnv("trigger"),
      MAILBOX: env.MAILBOX,
      MEDIA: env.MEDIA,
    } as unknown as Env;
    const senderAuth = {
      address: sender.address,
      tokenHash: "test-token-hash",
      platform: "ios" as const,
    };

    const envelope = envelopeFor(sender, recipient.address);
    const { ctx, waits } = fakeCtx();
    const first = await handleSendMessage(
      sendRequest(envelope),
      triggerEnv,
      senderAuth,
      ctx,
    );
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { id: string };
    expect(firstBody.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.init.body).toBe(apnsPayload(firstBody.id));

    // 同 (from,id) 幂等重试：202 但不重推。
    const retry = await handleSendMessage(
      sendRequest(envelope),
      triggerEnv,
      senderAuth,
      ctx,
    );
    expect(retry.status).toBe(202);
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.init.body).toBe(apnsPayload(firstBody.id));

    // 新消息再次触发。
    const secondEnvelope = envelopeFor(sender, recipient.address);
    const second = await handleSendMessage(
      sendRequest(secondEnvelope),
      triggerEnv,
      senderAuth,
      ctx,
    );
    expect(second.status).toBe(202);
    const secondBody = (await second.json()) as { id: string };
    expect(secondBody.id).not.toBe(firstBody.id);
    expect(waits).toHaveLength(2);
    await Promise.all(waits);
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[1]?.init.body).toBe(apnsPayload(secondBody.id));

    // 未接受关系的新请求消息：也触发同一条通用 payload（携带各自 mid）。
    const stranger = await login(0xd3);
    const requestEnvelope = envelopeFor(stranger, recipient.address);
    const requestResponse = await handleSendMessage(
      sendRequest(requestEnvelope),
      triggerEnv,
      { address: stranger.address, tokenHash: "test-token-hash", platform: "ios" },
      ctx,
    );
    expect(requestResponse.status).toBe(202);
    const requestBody = (await requestResponse.json()) as { id: string };
    expect(waits).toHaveLength(3);
    await Promise.all(waits);
    expect(mock.calls).toHaveLength(3);
    expect(mock.calls[2]?.init.body).toBe(apnsPayload(requestBody.id));
  });

  it("pushes FCM for /v1/messages with the generic payload and android locale keys", async () => {
    const sender = await login(0xd8);
    const recipient = await login(0xd9);
    const initialRequest = await sendMessage(sender, recipient.address);
    expect(initialRequest.id).toBeTypeOf("string");
    const accepted = await post(
      `/v1/requests/${sender.address}/accept`,
      {},
      recipient.accessToken,
    );
    expect(accepted.status).toBe(200);

    await seedToken(recipient.address, "android", ANDROID_TOKEN);
    const sendMock = mockFetch((url) => {
      if (url === "https://oauth2.googleapis.com/token") {
        return json(200, { access_token: "ya29.test-access-token", expires_in: 3599 });
      }
      if (url.includes("/messages:send")) {
        return json(200, { name: "projects/keel-test-trigger-fcm/messages/1" });
      }
      throw new Error(`unexpected FCM call ${url}`);
    });
    vi.stubGlobal("fetch", sendMock.fn);
    const triggerEnv = {
      ...fcmEnv("trigger-fcm"),
      MAILBOX: env.MAILBOX,
      MEDIA: env.MEDIA,
    } as unknown as Env;
    const senderAuth = {
      address: sender.address,
      tokenHash: "test-token-hash",
      platform: "ios" as const,
    };
    const envelope = envelopeFor(sender, recipient.address);
    const { ctx, waits } = fakeCtx();
    const response = await handleSendMessage(
      sendRequest(envelope),
      triggerEnv,
      senderAuth,
      ctx,
    );
    expect(response.status).toBe(202);
    const responseBody = (await response.json()) as { id: string };
    expect(responseBody.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    const sendCalls = sendMock.calls.filter((call) =>
      call.url.includes("/messages:send"),
    );
    expect(sendCalls).toHaveLength(1);
    const parsed = JSON.parse(String(sendCalls[0]!.init.body)) as {
      message: {
        token: string;
        notification: Record<string, unknown>;
        data: Record<string, unknown>;
        android: Record<string, unknown>;
      };
    };
    expect(parsed).toEqual({
      message: {
        token: ANDROID_TOKEN,
        notification: { title: "New message", body: "Open Keel to check your messages." },
        data: { v: "1", mid: responseBody.id },
        android: { priority: "HIGH", notification: FCM_ANDROID_NOTIFICATION },
      },
    });
    expect(Object.keys(parsed.message.notification)).toEqual(["title", "body"]);
    expect(parsed.message.notification).not.toHaveProperty("title_loc_key");
    expect(parsed.message.notification).not.toHaveProperty("body_loc_key");
    expect(parsed.message.android).toEqual({
      priority: "HIGH",
      notification: {
        title_loc_key: "KEEL_GENERIC_MSG_TITLE",
        body_loc_key: "KEEL_GENERIC_MSG_BODY",
      },
    });
  });

  it("keeps 202 when delivery fails and does not push for blocked sends", async () => {
    const sender = await login(0xd4);
    const recipient = await login(0xd5);
    const initialRequest = await sendMessage(sender, recipient.address);
    expect(initialRequest.id).toBeTypeOf("string");
    const accepted = await post(
      `/v1/requests/${sender.address}/accept`,
      {},
      recipient.accessToken,
    );
    expect(accepted.status).toBe(200);
    await seedToken(recipient.address, "ios", IOS_TOKEN);
    const triggerEnv = {
      ...apnsEnv("trigger2"),
      MAILBOX: env.MAILBOX,
      MEDIA: env.MEDIA,
    } as unknown as Env;
    const senderAuth = {
      address: sender.address,
      tokenHash: "test-token-hash",
      platform: "ios" as const,
    };
    captureWarn();

    // 投递网络异常：waitUntil 内部捕获，不影响 202 与入库，token 不删。
    const failing = mockFetch(() => {
      throw new Error(`network down ${IOS_TOKEN}`);
    });
    vi.stubGlobal("fetch", failing.fn);
    const { ctx, waits } = fakeCtx();
    const envelope = envelopeFor(sender, recipient.address);
    const sent = await handleSendMessage(
      sendRequest(envelope),
      triggerEnv,
      senderAuth,
      ctx,
    );
    expect(sent.status).toBe(202);
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    expect(failing.calls).toHaveLength(1);
    expect(await tokenRows()).toHaveLength(1);

    // 拉黑后发送 403 且不触发 waitUntil。
    const blocked = await post(
      `/v1/block/${sender.address}`,
      {},
      recipient.accessToken,
    );
    expect(blocked.status).toBe(200);
    const before = waits.length;
    const blockedEnvelope = envelopeFor(sender, recipient.address);
    let blockedError: unknown = null;
    try {
      await handleSendMessage(
        sendRequest(blockedEnvelope),
        triggerEnv,
        senderAuth,
        ctx,
      );
    } catch (error) {
      blockedError = error;
    }
    expect(blockedError).not.toBeNull();
    expect((blockedError as { status?: number }).status).toBe(403);
    expect(waits.length).toBe(before);
  });

  it("never throws from deliverGenericPush when fetch fails", async () => {
    await seedToken(RECIPIENT, "ios", IOS_TOKEN);
    captureWarn();
    const failing = mockFetch(() => {
      throw new Error(`network down ${IOS_TOKEN}`);
    });
    await expect(
      deliverGenericPush(apnsEnv("nothrow"), RECIPIENT, {
        fetchImpl: failing.fn,
        now: 1_800_000_000_000,
      }),
    ).resolves.toBeUndefined();
    expect(await tokenRows()).toHaveLength(1);
  });

  it("passes ctx from the index /v1/messages route into waitUntil", async () => {
    const sender = await login(0xd6);
    const recipient = await login(0xd7);
    const initialRequest = await sendMessage(sender, recipient.address);
    expect(initialRequest.id).toBeTypeOf("string");
    const accepted = await post(
      `/v1/requests/${sender.address}/accept`,
      {},
      recipient.accessToken,
    );
    expect(accepted.status).toBe(200);
    await seedToken(recipient.address, "ios", IOS_TOKEN);
    const mock = mockFetch(() => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", mock.fn);

    const routeEnv = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "APNS_P8") return TEST_EC_PRIV;
        if (prop === "APNS_KEY_ID") return "KEY_route";
        if (prop === "APNS_TEAM_ID") return "TEAM_route";
        if (prop === "APNS_TOPIC") return "org.dessage.keel.test";
        if (prop === "APNS_ENVIRONMENT") return "sandbox";
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as Env;
    const { ctx, waits } = fakeCtx();
    const envelope = envelopeFor(sender, recipient.address);
    const request = new Request(`${BASE}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sender.accessToken}`,
      },
      body: JSON.stringify({ envelope }),
    });
    const response = await worker.fetch(request, routeEnv, ctx);
    expect(response.status).toBe(202);
    const responseBody = (await response.json()) as { id: string };
    expect(responseBody.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(waits.length).toBeGreaterThanOrEqual(1);
    await Promise.all(waits);
    const apnsCalls = mock.calls.filter((call) => call.url.includes("/3/device/"));
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]?.init.body).toBe(apnsPayload(responseBody.id));
  });
});
