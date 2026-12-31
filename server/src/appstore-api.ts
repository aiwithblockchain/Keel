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

/** ASC 订阅商品 ID → `memberships.tier` 映射（2026-12-18 商品定稿，单一真源）。 */
export const MEMBERSHIP_PRODUCTS = {
  "keel.membership.quarterly": "quarterly",
  "keel.membership.annual": "annual",
} as const;

export type MembershipTier =
  (typeof MEMBERSHIP_PRODUCTS)[keyof typeof MEMBERSHIP_PRODUCTS];

/** 未知商品 ID 返回 null（调用方按 invalid_transaction / 400 拒绝）。 */
export function membershipTierForProduct(productId: string): MembershipTier | null {
  return Object.prototype.hasOwnProperty.call(MEMBERSHIP_PRODUCTS, productId)
    ? MEMBERSHIP_PRODUCTS[productId as keyof typeof MEMBERSHIP_PRODUCTS]
    : null;
}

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
  isUpgraded?: boolean;
}

export interface AppStoreRenewalInfo {
  autoRenew: boolean | null;
  autoRenewProductId: string | null;
  originalTransactionId: string | null;
  signedDate: number | null;
}

export interface AppStoreSubscriptionSnapshot {
  originalTransactionId: string;
  /** 同一链、归属通过、唯一当前有效交易；无/歧义时为 null。 */
  activeTransaction: AppStoreTransaction | null;
  /** 同链最新交易（按 expires_date DESC, purchase_date DESC, transaction_id DESC），
   *  仅用于无 active 时的恢复/历史回退。 */
  latestTransaction: AppStoreTransaction | null;
  /** 多个有效候选/多链冲突时为 true：调用方失败关闭（503）。 */
  ambiguous: boolean;
  /** 同链、归属通过且 isUpgraded=true 的旧交易 id（内部通道，用于粘性标记账本）。 */
  upgradedTransactionIds: string[];
  renewal: AppStoreRenewalInfo | null;
}

/** 解码 signedRenewalInfo payload；字段缺失/未知商品容忍为 null，不伪造值。 */
export function normalizeRenewalInfo(
  payload: Record<string, unknown>,
  fallbackSignedDate: number | null = null,
): { renewal: AppStoreRenewalInfo; originalTransactionId: string | null } {
  const status = payload.autoRenewStatus;
  const autoRenew = status === 1 ? true : status === 0 ? false : null;
  const productRaw = asString(payload.autoRenewProductId);
  const autoRenewProductId =
    productRaw !== null && membershipTierForProduct(productRaw) !== null
      ? productRaw
      : null;
  return {
    renewal: {
      autoRenew,
      autoRenewProductId,
      originalTransactionId: asString(payload.originalTransactionId),
      signedDate: asNumber(payload.signedDate) ?? fallbackSignedDate,
    },
    originalTransactionId: asString(payload.originalTransactionId),
  };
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

/**
 * 可选请求预算控制（向后兼容；省略时保持原有「每次调用 10s deadline」语义）。
 * - `deadline`：绝对截止时间（ms epoch），多个调用可共享同一总预算；
 * - `signal`：外部取消信号（如整批共享 AbortController）；中止按超时/预算耗尽处理。
 */
export interface AppStoreRequestOptions {
  deadline?: number;
  signal?: AbortSignal;
}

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

const HOSTS: ReadonlyArray<readonly [label: string, origin: string]> = [
  ["production", PRODUCTION_ORIGIN],
  ["sandbox", SANDBOX_ORIGIN],
];

type AuthorizedGetResult =
  | { kind: "response"; response: Response }
  | { kind: "timeout" }
  | { kind: "network" };

async function authorizedGet(
  jwt: string,
  url: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<AuthorizedGetResult> {
  if (externalSignal?.aborted === true) return { kind: "timeout" };
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${jwt}`,
        accept: "application/json",
      },
      signal: controller.signal,
    });
    return { kind: "response", response };
  } catch (error) {
    const aborted =
      controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError");
    return { kind: aborted ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * 依次尝试生产/sandbox host（共享 10s 总 deadline）：
 * - 2xx 解析 JSON 返回；解析失败记录后继续另一 host；
 * - 401/403、404、408/429/5xx、网络/超时记录后继续另一 host；
 * - 其余 4xx 立即判交易非法；
 * - 两 host 全 404 返回 null；有非 404 失败且无有效响应则汇总一条 warn 并抛 unavailable。
 */
async function getWithHostFallback(
  env: AppStoreEnv,
  path: string,
  now: number,
  fetchImpl: FetchLike,
  options: AppStoreRequestOptions = {},
): Promise<unknown | null> {
  const deadline = options.deadline ?? Date.now() + REQUEST_TIMEOUT_MS;
  let jwt: string;
  try {
    jwt = await buildAppStoreJwt(env, now);
  } catch (error) {
    if (error instanceof AppStoreUnavailableError) {
      console.warn("[keel-server] appstore api unavailable (hosts=preflight)");
    }
    throw error;
  }

  const failures: string[] = [];
  let sawUnavailableFailure = false;
  for (const [label, origin] of HOSTS) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || options.signal?.aborted === true) {
      sawUnavailableFailure = true;
      failures.push(`${label}=timeout_budget`);
      continue;
    }
    const result = await authorizedGet(
      jwt,
      `${origin}${path}`,
      fetchImpl,
      remaining,
      options.signal,
    );
    if (result.kind !== "response") {
      sawUnavailableFailure = true;
      failures.push(`${label}=${result.kind}`);
      continue;
    }
    const { response } = result;
    if (response.status === 404) {
      failures.push(`${label}=404`);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      // 同一把 IAP key 可能只被 sandbox 接受：记录后继续尝试另一 host。
      sawUnavailableFailure = true;
      failures.push(`${label}=auth:${response.status}`);
      continue;
    }
    if (
      response.status === 408 ||
      response.status === 429 ||
      response.status >= 500
    ) {
      // 超时/Apple 限流/5xx 属可重试故障，不判交易非法。
      sawUnavailableFailure = true;
      failures.push(`${label}=retryable:${response.status}`);
      continue;
    }
    if (response.status >= 400) {
      // 其余 4xx（交易号格式等）按「交易非法」处理，客户端 400。
      throw new AppStoreInvalidTransactionError();
    }
    if (response.status < 200 || response.status >= 300) {
      sawUnavailableFailure = true;
      failures.push(`${label}=status:${response.status}`);
      continue;
    }
    try {
      return await response.json();
    } catch {
      sawUnavailableFailure = true;
      failures.push(`${label}=bad_json:${response.status}`);
      continue;
    }
  }
  if (sawUnavailableFailure) {
    console.warn(
      `[keel-server] appstore api unavailable (${failures.join(" ")})`,
    );
    throw new AppStoreUnavailableError();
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
    isUpgraded: payload.isUpgraded === true,
  };
}

/** 按 transactionId 取单笔交易（购买 / 恢复购买的单笔路径）。 */
export async function fetchTransaction(
  env: AppStoreEnv,
  transactionId: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
  options?: AppStoreRequestOptions,
): Promise<AppStoreTransaction> {
  const body = await getWithHostFallback(
    env,
    `/inApps/v1/transactions/${encodeURIComponent(transactionId)}`,
    now,
    fetchImpl,
    options,
  );
  if (!isRecord(body)) throw new AppStoreInvalidTransactionError();
  const jws = body.signedTransactionInfo;
  const payload = decodeJwsPayload(jws);
  if (typeof jws !== "string" || payload === null) {
    throw new AppStoreInvalidTransactionError();
  }
  return normalizeTransaction(env, jws, payload);
}

type AppStoreStatusEnv = AppStoreEnv & Pick<Env, "DB">;

interface StatusEntry {
  transaction: AppStoreTransaction;
  renewalJws: string | null;
}

/** 与 membership.assertOwnership 等价的只读归属校验（token→address + 账本绑定）。 */
async function isOwnedCandidate(
  env: AppStoreStatusEnv,
  address: string,
  transaction: AppStoreTransaction,
): Promise<boolean> {
  const token = transaction.appAccountToken;
  if (token === null) return false;
  const issued = await env.DB.prepare(
    "SELECT token FROM app_account_tokens WHERE address = ?",
  )
    .bind(address)
    .first<{ token: string }>();
  if (issued === null || issued.token !== token) return false;
  const tokenOwner = await env.DB.prepare(
    "SELECT address FROM app_account_tokens WHERE token = ?",
  )
    .bind(token)
    .first<{ address: string }>();
  if (tokenOwner !== null && tokenOwner.address !== address) return false;
  const byTransaction = await env.DB.prepare(
    "SELECT address FROM app_store_transactions WHERE transaction_id = ?",
  )
    .bind(transaction.transactionId)
    .first<{ address: string }>();
  if (byTransaction !== null && byTransaction.address !== address) return false;
  const byOriginal = await env.DB.prepare(
    "SELECT address FROM app_store_transactions WHERE original_transaction_id = ? LIMIT 1",
  )
    .bind(transaction.originalTransactionId)
    .first<{ address: string }>();
  if (byOriginal !== null && byOriginal.address !== address) return false;
  return true;
}

function compareLatest(a: AppStoreTransaction, b: AppStoreTransaction): number {
  if (a.expiresDate !== b.expiresDate) {
    if (a.expiresDate === null) return 1;
    if (b.expiresDate === null) return -1;
    return b.expiresDate - a.expiresDate;
  }
  if (a.purchaseDate !== b.purchaseDate) return b.purchaseDate - a.purchaseDate;
  return b.transactionId.localeCompare(a.transactionId);
}

/**
 * 读取订阅状态快照：同链过滤 + 归属校验 + 唯一有效交易（activeTransaction）。
 * 多链/多有效候选 → ambiguous=true（调用方 503 失败关闭，不写半套）。
 */
export async function fetchSubscriptionStatus(
  env: AppStoreStatusEnv,
  originalTransactionId: string,
  address: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
  options?: AppStoreRequestOptions,
): Promise<AppStoreSubscriptionSnapshot> {
  const body = await getWithHostFallback(
    env,
    `/inApps/v1/subscriptions/${encodeURIComponent(originalTransactionId)}`,
    now,
    fetchImpl,
    options,
  );
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new AppStoreInvalidTransactionError();
  }

  const decodedOriginalIds = new Set<string>();
  const entries: StatusEntry[] = [];
  for (const group of body.data) {
    if (!isRecord(group) || !Array.isArray(group.lastTransactions)) continue;
    for (const item of group.lastTransactions) {
      if (!isRecord(item)) continue;
      const jws = item.signedTransactionInfo;
      const payload = decodeJwsPayload(jws);
      if (typeof jws !== "string" || payload === null) continue;
      const payloadOriginalId = asString(payload.originalTransactionId);
      if (payloadOriginalId !== null) decodedOriginalIds.add(payloadOriginalId);
      const itemOriginalId = asString(item.originalTransactionId);
      if (itemOriginalId !== null) decodedOriginalIds.add(itemOriginalId);
      if (payloadOriginalId !== originalTransactionId) continue;
      let transaction: AppStoreTransaction;
      try {
        transaction = await normalizeTransaction(env, jws, payload);
      } catch {
        continue;
      }
      if (membershipTierForProduct(transaction.productId) === null) continue;
      entries.push({
        transaction,
        renewalJws:
          typeof item.signedRenewalInfo === "string" ? item.signedRenewalInfo : null,
      });
    }
  }

  const hasForeignChain = [...decodedOriginalIds].some(
    (id) => id !== originalTransactionId,
  );
  if (hasForeignChain) {
    return {
      originalTransactionId,
      activeTransaction: null,
      latestTransaction: null,
      ambiguous: true,
      upgradedTransactionIds: [],
      renewal: null,
    };
  }
  if (entries.length === 0) throw new AppStoreInvalidTransactionError();

  const owned: StatusEntry[] = [];
  for (const entry of entries) {
    if (await isOwnedCandidate(env, address, entry.transaction)) {
      owned.push(entry);
    }
  }
  if (owned.length === 0) {
    return {
      originalTransactionId,
      activeTransaction: null,
      latestTransaction: null,
      ambiguous: false,
      upgradedTransactionIds: [],
      renewal: null,
    };
  }
  const upgradedTransactionIds = owned
    .filter(({ transaction }) => transaction.isUpgraded === true)
    .map(({ transaction }) => transaction.transactionId);

  const activeCandidates = owned.filter(({ transaction: t }) => {
    return (
      t.revocationDate === null &&
      t.isUpgraded !== true &&
      t.expiresDate !== null &&
      t.expiresDate > now &&
      t.purchaseDate <= now
    );
  });
  if (activeCandidates.length > 1) {
    return {
      originalTransactionId,
      activeTransaction: null,
      latestTransaction: null,
      ambiguous: true,
      upgradedTransactionIds: [],
      renewal: null,
    };
  }
  const activeEntry = activeCandidates.length === 1 ? activeCandidates[0]! : null;
  const latestEntry =
    owned.slice().sort((a, b) => compareLatest(a.transaction, b.transaction))[0] ??
    null;

  let renewal: AppStoreRenewalInfo | null = null;
  const renewalEntry = activeEntry ?? (owned.length === 1 ? owned[0]! : null);
  if (renewalEntry !== null && renewalEntry.renewalJws !== null) {
    const renewalPayload = decodeJwsPayload(renewalEntry.renewalJws);
    if (renewalPayload !== null) {
      const normalized = normalizeRenewalInfo(renewalPayload, null).renewal;
      if (
        normalized.signedDate !== null &&
        normalized.originalTransactionId === originalTransactionId
      ) {
        renewal = normalized;
      }
    }
  }

  return {
    originalTransactionId,
    activeTransaction: activeEntry?.transaction ?? null,
    latestTransaction: latestEntry?.transaction ?? null,
    ambiguous: false,
    upgradedTransactionIds,
    renewal,
  };
}

/** 按原交易 id 取订阅链里当前/最新交易（兼容旧调用/测试）。 */
export async function fetchLatestSubscriptionTransaction(
  env: AppStoreStatusEnv,
  originalTransactionId: string,
  address: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
  options?: AppStoreRequestOptions,
): Promise<AppStoreTransaction> {
  const snapshot = await fetchSubscriptionStatus(
    env,
    originalTransactionId,
    address,
    now,
    fetchImpl,
    options,
  );
  if (snapshot.ambiguous) throw new AppStoreUnavailableError();
  const transaction = snapshot.activeTransaction ?? snapshot.latestTransaction;
  if (transaction === null) throw new AppStoreInvalidTransactionError();
  return transaction;
}
