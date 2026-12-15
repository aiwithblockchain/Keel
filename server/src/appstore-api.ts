/**
 * App Store Server API 客户端（StoreKit 2 购买 / 恢复购买校验，P2）。
 *
 * - 用 App Store Connect API key 组 ES256 JWT（`aud=appstoreconnect-v1`、
 *   `bid`=bundleId），Workers WebCrypto 直接签（P-256，返回 r||s 即 JWS 形状）。
 * - 客户端只提交 `transactionId` / `originalTransactionId`；服务端以 Apple
 *   返回为唯一事实（不信任客户端断言）。
 * - 端点：`GET /inApps/v1/transactions/{transactionId}`、
 *   `GET /inApps/v1/subscriptions/{originalTransactionId}`；生产
 *   `api.storekit.apple.com`，沙盒 `api.storekit-sandbox.apple.com`。
 * - 生产 host 404 时回退 sandbox host（TestFlight/沙盒交易会连生产 Worker）；
 *   Sandbox 交易同样计入会员。
 * - 响应里的 `signedTransactionInfo` 由 Apple 经 TLS + 我们签发的 JWT 鉴权返回，
 *   这里只解 payload、不另做证书链验签；通知端点（P3）才需要链验证。
 * - 失败关闭：配置缺失/网络/5xx/形状异常 → `AppStoreUnavailableError`（503）；
 *   交易找不到或字段非法 → `AppStoreInvalidTransactionError`（400）。
 */
import type { Env } from "./config";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import { sha256Hex } from "./tokens";

const PRODUCTION_ORIGIN = "https://api.storekit.apple.com";
const SANDBOX_ORIGIN = "https://api.storekit-sandbox.apple.com";
const JWT_TTL_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 10_000;

export type AppStoreEnvironment = "Sandbox" | "Production";

export interface AppStoreTransaction {
  transactionId: string;
  originalTransactionId: string;
  productId: string;
  environment: AppStoreEnvironment;
  purchaseDate: number;
  expiresDate: number | null;
  revocationDate: number | null;
  revocationReason: number | null;
  appAccountToken: string | null;
  rawSha256: string;
}

/** Apple API 不可用/服务端配置缺失；对外映射 503 `appstore_unavailable`。 */
export class AppStoreUnavailableError extends Error {
  constructor() {
    super("appstore_unavailable");
    this.name = "AppStoreUnavailableError";
  }
}

/** 交易不存在或形状非法；对外映射 400 `invalid_transaction`。 */
export class AppStoreInvalidTransactionError extends Error {
  constructor() {
    super("invalid_transaction");
    this.name = "AppStoreInvalidTransactionError";
  }
}

export type AppStoreEnv = Pick<
  Env,
  "APPSTORE_KEY_ID" | "APPSTORE_ISSUER_ID" | "APPSTORE_BUNDLE_ID" | "APPSTORE_API_KEY"
>;

type FetchLike = typeof fetch;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function decodeBase64Any(raw: string): Uint8Array {
  const binary = atob(raw);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** `.p8`（PEM）或 base64/base64url 的 PKCS8 DER 均可。 */
function decodePkcs8(raw: string): Uint8Array {
  const text = raw.trim();
  if (text.includes("-----BEGIN")) {
    const body = text
      .replace(/-----(BEGIN|END)[^-]+-----/g, "")
      .replace(/\s+/g, "");
    return decodeBase64Any(body);
  }
  try {
    return base64UrlDecode(text);
  } catch {
    return decodeBase64Any(text);
  }
}

function base64UrlJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

async function loadSigningKey(env: AppStoreEnv): Promise<CryptoKey> {
  const raw = env.APPSTORE_API_KEY;
  if (raw === undefined || raw.trim() === "") throw new AppStoreUnavailableError();
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      decodePkcs8(raw),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new AppStoreUnavailableError();
  }
}

/** 组 App Store Connect JWT；导出供测试验签与载荷检查。 */
export async function buildAppStoreJwt(
  env: AppStoreEnv,
  now: number = Date.now(),
): Promise<string> {
  const keyId = env.APPSTORE_KEY_ID;
  const issuerId = env.APPSTORE_ISSUER_ID;
  const bundleId = env.APPSTORE_BUNDLE_ID;
  if (
    keyId === undefined ||
    keyId === "" ||
    issuerId === undefined ||
    issuerId === "" ||
    bundleId === undefined ||
    bundleId === ""
  ) {
    throw new AppStoreUnavailableError();
  }
  const key = await loadSigningKey(env);
  const issuedAt = Math.floor(now / 1000);
  const header = base64UrlJson({ alg: "ES256", kid: keyId, typ: "JWT" });
  const payload = base64UrlJson({
    iss: issuerId,
    iat: issuedAt,
    exp: issuedAt + JWT_TTL_SECONDS,
    aud: "appstoreconnect-v1",
    bid: bundleId,
  });
  const signingInput = `${header}.${payload}`;
  let signature: ArrayBuffer;
  try {
    signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      new TextEncoder().encode(signingInput),
    );
  } catch {
    throw new AppStoreUnavailableError();
  }
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function authorizedGet(
  env: AppStoreEnv,
  url: string,
  now: number,
  fetchImpl: FetchLike,
): Promise<Response> {
  const jwt = await buildAppStoreJwt(env, now);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${jwt}`,
        accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch {
    throw new AppStoreUnavailableError();
  } finally {
    clearTimeout(timer);
  }
}

/** 先查生产 host；404 视为「该环境没有」再查 sandbox；两者都 404 → `null`。 */
async function getWithHostFallback(
  env: AppStoreEnv,
  path: string,
  now: number,
  fetchImpl: FetchLike,
): Promise<unknown | null> {
  for (const origin of [PRODUCTION_ORIGIN, SANDBOX_ORIGIN]) {
    const response = await authorizedGet(env, `${origin}${path}`, now, fetchImpl);
    if (response.status === 404) continue;
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      // 超时/Apple 限流/5xx 属可重试故障，不判交易非法。
      console.warn(`[keel-server] appstore api status ${response.status}`);
      throw new AppStoreUnavailableError();
    }
    if (response.status === 401 || response.status === 403) {
      // 我们的 key/kid/issuer 配置错误，属服务端故障，不判交易非法。
      console.warn(`[keel-server] appstore api status ${response.status}`);
      throw new AppStoreUnavailableError();
    }
    if (response.status >= 400) {
      // 其余 4xx（交易号格式等）按「交易非法」处理，客户端 400。
      throw new AppStoreInvalidTransactionError();
    }
    try {
      return await response.json();
    } catch {
      throw new AppStoreUnavailableError();
    }
  }
  return null;
}

function decodeJwsPayload(jws: unknown): Record<string, unknown> | null {
  if (typeof jws !== "string") return null;
  const parts = jws.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = new TextDecoder().decode(base64UrlDecode(parts[1] ?? ""));
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function normalizeTransaction(
  env: AppStoreEnv,
  jws: string,
  payload: Record<string, unknown>,
): Promise<AppStoreTransaction> {
  const bundleId = asString(payload.bundleId);
  if (
    bundleId === null ||
    env.APPSTORE_BUNDLE_ID === undefined ||
    bundleId !== env.APPSTORE_BUNDLE_ID
  ) {
    throw new AppStoreInvalidTransactionError();
  }
  const environment = payload.environment;
  if (environment !== "Sandbox" && environment !== "Production") {
    throw new AppStoreInvalidTransactionError();
  }
  // 家庭共享不在本产品权益范围：直接拒绝，不做成员地址映射。
  if (payload.inAppOwnershipType === "FAMILY_SHARED") {
    throw new AppStoreInvalidTransactionError();
  }
  const transactionId = asString(payload.transactionId);
  const originalTransactionId = asString(payload.originalTransactionId);
  const productId = asString(payload.productId);
  const purchaseDate = asNumber(payload.purchaseDate);
  if (
    transactionId === null ||
    originalTransactionId === null ||
    productId === null ||
    purchaseDate === null
  ) {
    throw new AppStoreInvalidTransactionError();
  }
  return {
    transactionId,
    originalTransactionId,
    productId,
    environment,
    purchaseDate,
    expiresDate: asNumber(payload.expiresDate),
    revocationDate: asNumber(payload.revocationDate),
    revocationReason: asNumber(payload.revocationReason),
    appAccountToken: asString(payload.appAccountToken),
    rawSha256: await sha256Hex(jws),
  };
}

/** 按 transactionId 取单笔交易（购买 / 恢复购买的单笔路径）。 */
export async function fetchTransaction(
  env: AppStoreEnv,
  transactionId: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
): Promise<AppStoreTransaction> {
  const body = await getWithHostFallback(
    env,
    `/inApps/v1/transactions/${encodeURIComponent(transactionId)}`,
    now,
    fetchImpl,
  );
  if (!isRecord(body)) throw new AppStoreInvalidTransactionError();
  const jws = body.signedTransactionInfo;
  const payload = decodeJwsPayload(jws);
  if (typeof jws !== "string" || payload === null) {
    throw new AppStoreInvalidTransactionError();
  }
  return normalizeTransaction(env, jws, payload);
}

interface SubscriptionCandidate {
  jws: string;
  payload: Record<string, unknown>;
  purchaseDate: number;
}

/** 按原交易 id 取订阅链里最新的一笔交易（恢复购买 / 换机）。 */
export async function fetchLatestSubscriptionTransaction(
  env: AppStoreEnv,
  originalTransactionId: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
): Promise<AppStoreTransaction> {
  const body = await getWithHostFallback(
    env,
    `/inApps/v1/subscriptions/${encodeURIComponent(originalTransactionId)}`,
    now,
    fetchImpl,
  );
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new AppStoreInvalidTransactionError();
  }
  let best: SubscriptionCandidate | null = null;
  for (const group of body.data) {
    if (!isRecord(group) || !Array.isArray(group.lastTransactions)) continue;
    for (const item of group.lastTransactions) {
      if (!isRecord(item)) continue;
      const jws = item.signedTransactionInfo;
      const payload = decodeJwsPayload(jws);
      if (typeof jws !== "string" || payload === null) continue;
      const purchaseDate = asNumber(payload.purchaseDate) ?? 0;
      if (best === null || purchaseDate > best.purchaseDate) {
        best = { jws, payload, purchaseDate };
      }
    }
  }
  if (best === null) throw new AppStoreInvalidTransactionError();
  return normalizeTransaction(env, best.jws, best.payload);
}
