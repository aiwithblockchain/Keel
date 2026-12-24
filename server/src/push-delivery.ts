/**
 * D31 推送投递（P2）：APNs / FCM 通用 payload 投递与失效清理（push-v1 草案 §3）。
 *
 * - payload 完全通用：无消息内容/发件人/类型/条数/会话 ID；仅可带随机消息 ID `mid`
 *   （22 字符规范 base64url；缺失/非法省略，仍投递通用通知）。仅当携带规范 22 字符 `mid`
 *   时，APNs 通用 alert 在 `aps` 内增加 `mutable-content: 1` 以唤醒 iOS NSE；无/非法 `mid`
 *   保持旧 payload 不含 mutable-content。无 badge、无 thread-id、无按会话 collapse-id；
 *   FCM/Android payload 完全不变（仍禁止 mutable-content）。
 * - APNs：ES256 JWT（≤55 分钟进程内缓存）+ HTTP/2 `fetch()`；FCM HTTP v1：服务账号
 *   RS256 断言换 OAuth2 access token（≤55 分钟缓存）。
 * - 失效清理仅限本投递路径、限定查询到的 address：APNs 410 或 400 的
 *   BadDeviceToken/Unregistered/DeviceTokenNotForTopic；FCM 404/400 且结构化
 *   `error.details[].errorCode` 命中 allowlist（严禁按 message 匹配）。
 *   401/403 凭据错误与其它失败不删 token。
 * - 429/503 有界退避重试一次（尊重 Retry-After；超出真实剩余预算则直接放弃）。
 * - 投递总预算按真实 deadline（startedAt + DELIVERY_BUDGET_MS）跨 iOS/Android 共享；
 *   每次 fetch 超时 ≤5 秒且不晚于 deadline，耗时与 sleep 都计入预算。
 * - 凭据缺失/非法：跳过对应服务商并记一次脱敏配置告警；任何异常都不外抛，不影响 202。
 * - 日志只输出允许字段：provider、platform、status、reason、outcome、address_sha256_16；
 *   绝不输出 token、完整地址、私钥、JWT、OAuth token。
 */
import type { Env } from "./config";
import { base64UrlEncode } from "./encoding";
import { sha256Hex } from "./tokens";

type FetchLike = typeof fetch;

const REQUEST_TIMEOUT_MS = 5_000;
const DELIVERY_BUDGET_MS = 15_000;
const DEFAULT_RETRY_WAIT_MS = 1_000;
const APNS_JWT_TTL_MS = 55 * 60 * 1000;
const FCM_TOKEN_MAX_TTL_MS = 55 * 60 * 1000;
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_OAUTH_URL = "https://oauth2.googleapis.com/token";

export const PUSH_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

function normalizeMessageId(messageId: string | null | undefined): string | null {
  return typeof messageId === "string" && PUSH_MESSAGE_ID_PATTERN.test(messageId)
    ? messageId
    : null;
}

export function apnsPayload(messageId?: string | null): string {
  const mid = normalizeMessageId(messageId);
  return JSON.stringify({
    aps: {
      alert: { "loc-key": "KEEL_GENERIC_MSG" },
      "content-available": 1,
      ...(mid === null ? {} : { "mutable-content": 1 }),
      sound: "default",
    },
    ...(mid === null ? {} : { mid }),
  });
}

export const APNS_PAYLOAD = apnsPayload();

/**
 * FCM HTTP v1 顶层 `message.notification` 仅允许 title/body/image；
 * Android 本地化键必须放在 `message.android.notification`。
 */
export const FCM_NOTIFICATION = {
  title: "New message",
  body: "Open Keel to check your messages.",
};

export const FCM_ANDROID_NOTIFICATION = {
  title_loc_key: "KEEL_GENERIC_MSG_TITLE",
  body_loc_key: "KEEL_GENERIC_MSG_BODY",
};

const APNS_INVALID_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "Unregistered",
  "DeviceTokenNotForTopic",
]);

interface CachedValue {
  value: string;
  expiresAt: number;
}

const apnsJwtCache = new Map<string, CachedValue>();
const fcmTokenCache = new Map<string, CachedValue>();

export interface PushDeliveryOptions {
  fetchImpl?: FetchLike;
  now?: number;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Optional canonical 22-char message id; invalid/absent omits `mid` and `mutable-content`. */
  messageId?: string | null;
}

interface ApnsConfig {
  p8: string;
  keyId: string;
  teamId: string;
  topic: string;
  environment: "sandbox" | "production";
}

interface FcmConfig {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

interface ProviderResult {
  /** HTTP 状态码；0 表示网络错误/超时。 */
  status: number;
  reason: string | null;
  retryAfterMs: number | null;
}

interface FcmErrorInfo {
  status: string | null;
  code: string | null;
}

/** FCM 失效 token 结构化 allowlist（HTTP 状态 + error.status + details[].errorCode；严禁按 message 匹配）。 */
const FCM_INVALID_TOKEN_RULES: ReadonlyArray<{
  httpStatus: number;
  errorStatus: string;
  code: string;
}> = [
  { httpStatus: 404, errorStatus: "NOT_FOUND", code: "UNREGISTERED" },
  { httpStatus: 400, errorStatus: "INVALID_ARGUMENT", code: "UNREGISTERED" },
  {
    httpStatus: 400,
    errorStatus: "INVALID_ARGUMENT",
    code: "INVALID_REGISTRATION_TOKEN",
  },
];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodePkcs8(raw: string): Uint8Array {
  const text = raw.trim();
  if (text.includes("-----BEGIN")) {
    const body = text.replace(/-----(BEGIN|END)[^-]+-----/g, "").replace(/\s+/g, "");
    const binary = atob(body);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }
  const normalized = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .replace(/\s+/g, "");
  const padded =
    normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function base64UrlJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function sanitizeReason(raw: unknown): string | null {
  return typeof raw === "string" && /^[A-Za-z0-9_]{1,64}$/.test(raw) ? raw : null;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds)) return null;
  return seconds * 1000;
}

function retryPlan(
  retryAfterMs: number | null,
  remainingMs: number,
): { delayMs: number } | null {
  const delayMs = retryAfterMs ?? DEFAULT_RETRY_WAIT_MS;
  if (delayMs >= remainingMs) return null;
  return { delayMs };
}

function fetchTimeoutMs(deadline: number, clock: () => number): number {
  const remaining = deadline - clock();
  if (remaining <= 0) return 0;
  return Math.min(REQUEST_TIMEOUT_MS, remaining);
}

const CONFIG_WARN_INTERVAL_MS = 5 * 60 * 1000;
const configWarnAt = new Map<"apns" | "fcm", number>();

function logConfigSkipped(
  provider: "apns" | "fcm",
  platform: "ios" | "android",
  addressTag: string,
): void {
  const now = Date.now();
  const last = configWarnAt.get(provider);
  if (last !== undefined && now - last < CONFIG_WARN_INTERVAL_MS) return;
  configWarnAt.set(provider, now);
  logWarn(provider, addressTag, `platform=${platform} outcome=config_skipped`);
}

function logWarn(provider: "apns" | "fcm", addressTag: string, fields: string): void {
  console.warn(
    `[keel-server] push_delivery provider=${provider} ${fields} address_sha256_16=${addressTag}`,
  );
}

function resolveApnsConfig(env: Env): ApnsConfig | null {
  const p8 = env.APNS_P8;
  const keyId = env.APNS_KEY_ID;
  const teamId = env.APNS_TEAM_ID;
  const topic = env.APNS_TOPIC;
  const environment = env.APNS_ENVIRONMENT;
  if (
    p8 === undefined ||
    p8.trim() === "" ||
    keyId === undefined ||
    keyId === "" ||
    teamId === undefined ||
    teamId === "" ||
    topic === undefined ||
    topic === "" ||
    (environment !== "sandbox" && environment !== "production")
  ) {
    return null;
  }
  return { p8, keyId, teamId, topic, environment };
}

function resolveFcmConfig(env: Env): FcmConfig | null {
  const projectId = env.FCM_PROJECT_ID;
  const clientEmail = env.FCM_CLIENT_EMAIL;
  const privateKey = env.FCM_PRIVATE_KEY;
  if (
    projectId === undefined ||
    projectId === "" ||
    clientEmail === undefined ||
    clientEmail === "" ||
    privateKey === undefined ||
    privateKey.trim() === ""
  ) {
    return null;
  }
  return { projectId, clientEmail, privateKey };
}

async function buildApnsJwt(cfg: ApnsConfig, now: number): Promise<string | null> {
  const cacheKey = await sha256Hex(`${cfg.keyId}\u0000${cfg.teamId}\u0000${cfg.p8}`);
  const cached = apnsJwtCache.get(cacheKey);
  if (cached !== undefined && now < cached.expiresAt) {
    return cached.value;
  }
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      decodePkcs8(cfg.p8),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  } catch {
    return null;
  }
  const iat = Math.floor(now / 1000);
  const header = base64UrlJson({ alg: "ES256", kid: cfg.keyId });
  const claims = base64UrlJson({ iss: cfg.teamId, iat });
  const signingInput = `${header}.${claims}`;
  let signature: ArrayBuffer;
  try {
    signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      new TextEncoder().encode(signingInput),
    );
  } catch {
    return null;
  }
  const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
  apnsJwtCache.set(cacheKey, { value: jwt, expiresAt: now + APNS_JWT_TTL_MS });
  return jwt;
}

async function sendApnsOnce(
  cfg: ApnsConfig,
  jwt: string,
  token: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
  messageId?: string | null,
): Promise<ProviderResult> {
  const origin =
    cfg.environment === "sandbox"
      ? "https://api.sandbox.push.apple.com"
      : "https://api.push.apple.com";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${origin}/3/device/${encodeURIComponent(token)}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": cfg.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
      },
      body: apnsPayload(messageId),
      signal: controller.signal,
    });
    let reason: string | null = null;
    if (response.status !== 200) {
      try {
        const body = (await response.json()) as { reason?: unknown };
        reason = sanitizeReason(body?.reason);
      } catch {
        reason = null;
      }
    }
    return {
      status: response.status,
      reason,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
    };
  } catch {
    return { status: 0, reason: null, retryAfterMs: null };
  } finally {
    clearTimeout(timer);
  }
}

async function deleteInvalidToken(
  env: Env,
  platform: "ios" | "android",
  token: string,
  address: string,
): Promise<boolean> {
  try {
    const result = await env.DB.prepare(
      "DELETE FROM push_tokens WHERE platform = ? AND token = ? AND address = ?",
    )
      .bind(platform, token, address)
      .run();
    return (result.meta?.changes ?? 0) === 1;
  } catch {
    return false;
  }
}

async function deliverApns(
  env: Env,
  cfg: ApnsConfig,
  address: string,
  addressTag: string,
  tokens: string[],
  fetchImpl: FetchLike,
  now: number,
  sleep: (ms: number) => Promise<void>,
  deadline: number,
  clock: () => number,
  messageId?: string | null,
): Promise<void> {
  const jwt = await buildApnsJwt(cfg, now);
  if (jwt === null) {
    logConfigSkipped("apns", "ios", addressTag);
    return;
  }
  for (const token of tokens) {
    try {
      let timeoutMs = fetchTimeoutMs(deadline, clock);
      if (timeoutMs <= 0) {
        logWarn("apns", addressTag, "platform=ios outcome=budget_exhausted");
        return;
      }
      let result = await sendApnsOnce(cfg, jwt, token, fetchImpl, timeoutMs, messageId);
      if (result.status === 429 || result.status === 503) {
        const plan = retryPlan(result.retryAfterMs, deadline - clock());
        if (plan !== null) {
          await sleep(plan.delayMs);
          timeoutMs = fetchTimeoutMs(deadline, clock);
          if (timeoutMs > 0) {
            result = await sendApnsOnce(
              cfg,
              jwt,
              token,
              fetchImpl,
              timeoutMs,
              messageId,
            );
          }
        }
      }
      if (result.status === 200) continue;
      const invalid =
        result.status === 410 ||
        (result.status === 400 &&
          result.reason !== null &&
          APNS_INVALID_TOKEN_REASONS.has(result.reason));
      const reasonField = result.reason === null ? "" : ` reason=${result.reason}`;
      if (invalid) {
        const deleted = await deleteInvalidToken(env, "ios", token, address);
        logWarn(
          "apns",
          addressTag,
          `platform=ios status=${result.status}${reasonField} outcome=${deleted ? "deleted" : "kept"}`,
        );
      } else if (result.status === 401 || result.status === 403) {
        logWarn(
          "apns",
          addressTag,
          `platform=ios status=${result.status}${reasonField} outcome=credential_error`,
        );
      } else {
        logWarn(
          "apns",
          addressTag,
          `platform=ios status=${result.status}${reasonField} outcome=kept`,
        );
      }
    } catch (error) {
      logWarn(
        "apns",
        addressTag,
        `platform=ios outcome=error error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }
}

async function fetchFcmAccessToken(
  cfg: FcmConfig,
  addressTag: string,
  fetchImpl: FetchLike,
  now: number,
  deadline: number,
  clock: () => number,
): Promise<string | null> {
  const cacheKey = await sha256Hex(
    `${cfg.clientEmail}\u0000${cfg.projectId}\u0000${cfg.privateKey}`,
  );
  const cached = fcmTokenCache.get(cacheKey);
  if (cached !== undefined && now < cached.expiresAt) {
    return cached.value;
  }
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      decodePkcs8(cfg.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    logConfigSkipped("fcm", "android", addressTag);
    return null;
  }
  const iat = Math.floor(now / 1000);
  const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
  const claims = base64UrlJson({
    iss: cfg.clientEmail,
    scope: FCM_SCOPE,
    aud: FCM_OAUTH_URL,
    iat,
    exp: iat + 3600,
  });
  const signingInput = `${header}.${claims}`;
  let signature: ArrayBuffer;
  try {
    signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(signingInput),
    );
  } catch {
    logConfigSkipped("fcm", "android", addressTag);
    return null;
  }
  const assertion = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
  const oauthTimeoutMs = fetchTimeoutMs(deadline, clock);
  if (oauthTimeoutMs <= 0) {
    logWarn("fcm", addressTag, "platform=android outcome=budget_exhausted");
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), oauthTimeoutMs);
  let accessToken: string | null = null;
  let expiresInSeconds = 3600;
  try {
    const response = await fetchImpl(FCM_OAUTH_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${assertion}`,
      signal: controller.signal,
    });
    if (response.status !== 200) {
      logWarn(
        "fcm",
        addressTag,
        `platform=android status=${response.status} outcome=oauth_failed`,
      );
      return null;
    }
    const payload = (await response.json()) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof payload.access_token !== "string" || payload.access_token === "") {
      logWarn("fcm", addressTag, "platform=android outcome=oauth_failed");
      return null;
    }
    accessToken = payload.access_token;
    if (typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)) {
      expiresInSeconds = payload.expires_in;
    }
  } catch {
    logWarn("fcm", addressTag, "platform=android outcome=oauth_failed");
    return null;
  } finally {
    clearTimeout(timer);
  }
  const ttlMs = Math.max(
    60_000,
    Math.min((expiresInSeconds - 60) * 1000, FCM_TOKEN_MAX_TTL_MS),
  );
  fcmTokenCache.set(cacheKey, { value: accessToken, expiresAt: now + ttlMs });
  return accessToken;
}

function extractFcmError(raw: unknown): FcmErrorInfo {
  if (raw === null || typeof raw !== "object") {
    return { status: null, code: null };
  }
  const error = (raw as { error?: unknown }).error;
  if (error === null || typeof error !== "object") {
    return { status: null, code: null };
  }
  const rec = error as Record<string, unknown>;
  const status = typeof rec.status === "string" ? sanitizeReason(rec.status) : null;
  let code: string | null = null;
  if (Array.isArray(rec.details)) {
    for (const detail of rec.details) {
      if (detail !== null && typeof detail === "object") {
        const candidate = sanitizeReason(
          (detail as Record<string, unknown>).errorCode,
        );
        if (candidate !== null) {
          code = candidate;
          break;
        }
      }
    }
  }
  return { status, code };
}

function isFcmInvalidToken(status: number, err: FcmErrorInfo): boolean {
  return FCM_INVALID_TOKEN_RULES.some(
    (rule) =>
      rule.httpStatus === status &&
      rule.errorStatus === err.status &&
      rule.code === err.code,
  );
}

async function sendFcmOnce(
  cfg: FcmConfig,
  accessToken: string,
  token: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
  messageId?: string | null,
): Promise<{ result: ProviderResult; error: FcmErrorInfo }> {
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const mid = normalizeMessageId(messageId);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token,
          notification: FCM_NOTIFICATION,
          data: mid === null ? { v: "1" } : { v: "1", mid },
          android: {
            priority: "HIGH",
            notification: FCM_ANDROID_NOTIFICATION,
          },
        },
      }),
      signal: controller.signal,
    });
    let error: FcmErrorInfo = { status: null, code: null };
    if (response.status !== 200) {
      try {
        error = extractFcmError(await response.json());
      } catch {
        error = { status: null, code: null };
      }
    }
    return {
      result: {
        status: response.status,
        reason: error.code ?? error.status,
        retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
      },
      error,
    };
  } catch {
    return {
      result: { status: 0, reason: null, retryAfterMs: null },
      error: { status: null, code: null },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function deliverFcm(
  env: Env,
  cfg: FcmConfig,
  address: string,
  addressTag: string,
  tokens: string[],
  fetchImpl: FetchLike,
  now: number,
  sleep: (ms: number) => Promise<void>,
  deadline: number,
  clock: () => number,
  messageId?: string | null,
): Promise<void> {
  const accessToken = await fetchFcmAccessToken(
    cfg,
    addressTag,
    fetchImpl,
    now,
    deadline,
    clock,
  );
  if (accessToken === null) return;
  for (const token of tokens) {
    try {
      let timeoutMs = fetchTimeoutMs(deadline, clock);
      if (timeoutMs <= 0) {
        logWarn("fcm", addressTag, "platform=android outcome=budget_exhausted");
        return;
      }
      let sent = await sendFcmOnce(
        cfg,
        accessToken,
        token,
        fetchImpl,
        timeoutMs,
        messageId,
      );
      if (sent.result.status === 429 || sent.result.status === 503) {
        const plan = retryPlan(sent.result.retryAfterMs, deadline - clock());
        if (plan !== null) {
          await sleep(plan.delayMs);
          timeoutMs = fetchTimeoutMs(deadline, clock);
          if (timeoutMs > 0) {
            sent = await sendFcmOnce(
              cfg,
              accessToken,
              token,
              fetchImpl,
              timeoutMs,
              messageId,
            );
          }
        }
      }
      const { status } = sent.result;
      if (status === 200) continue;
      const reasonField =
        sent.result.reason === null ? "" : ` reason=${sent.result.reason}`;
      if (isFcmInvalidToken(status, sent.error)) {
        const deleted = await deleteInvalidToken(env, "android", token, address);
        logWarn(
          "fcm",
          addressTag,
          `platform=android status=${status}${reasonField} outcome=${deleted ? "deleted" : "kept"}`,
        );
      } else if (status === 401 || status === 403) {
        logWarn(
          "fcm",
          addressTag,
          `platform=android status=${status}${reasonField} outcome=credential_error`,
        );
      } else {
        logWarn(
          "fcm",
          addressTag,
          `platform=android status=${status}${reasonField} outcome=kept`,
        );
      }
    } catch (error) {
      logWarn(
        "fcm",
        addressTag,
        `platform=android outcome=error error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }
}

/**
 * 向某地址全部 `push_enabled=1` 的设备投递通用推送。best-effort，任何失败只告警不外抛。
 */
export async function deliverGenericPush(
  env: Env,
  address: string,
  options: PushDeliveryOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now();
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = clock() + DELIVERY_BUDGET_MS;
  const messageId = normalizeMessageId(options.messageId);
  try {
    const rows = await env.DB.prepare(
      "SELECT platform, token FROM push_tokens WHERE address = ? AND push_enabled = 1",
    )
      .bind(address)
      .all<{ platform: string; token: string }>();
    const tokens = rows.results ?? [];
    if (tokens.length === 0) return;
    const iosTokens = tokens
      .filter((row) => row.platform === "ios")
      .map((row) => row.token);
    const androidTokens = tokens
      .filter((row) => row.platform === "android")
      .map((row) => row.token);
    const addressTag = (await sha256Hex(address)).slice(0, 16);

    if (iosTokens.length > 0) {
      const apnsConfig = resolveApnsConfig(env);
      if (apnsConfig === null) {
        logConfigSkipped("apns", "ios", addressTag);
      } else {
        await deliverApns(
          env,
          apnsConfig,
          address,
          addressTag,
          iosTokens,
          fetchImpl,
          now,
          sleep,
          deadline,
          clock,
          messageId,
        );
      }
    }
    if (androidTokens.length > 0) {
      const fcmConfig = resolveFcmConfig(env);
      if (fcmConfig === null) {
        logConfigSkipped("fcm", "android", addressTag);
      } else {
        await deliverFcm(
          env,
          fcmConfig,
          address,
          addressTag,
          androidTokens,
          fetchImpl,
          now,
          sleep,
          deadline,
          clock,
          messageId,
        );
      }
    }
  } catch (error) {
    // 不输出 error.message（可能含 URL/token）；只记错误类型名。
    console.warn(
      `[keel-server] push_delivery provider=none outcome=error error=${error instanceof Error ? error.name : "unknown"}`,
    );
  }
}
