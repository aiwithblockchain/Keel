/**
 * 会员 entitlement（StoreKit P2）：交易落库、原交易/appAccountToken 绑定与读取。
 *
 * - 会员资格只看 `memberships.until > now`；`source` 是审计字段（ios/web），
 *   读取 NULL 返回 `""`，不得据此判非会员。
 * - 归属正向匹配：交易必须带 `appAccountToken` 且等于本地址服务端签发的 token；
 *   缺失/不等、同一 transactionId 或 originalTransactionId 已属其他地址 → 409。
 * - Sandbox 与 Production 交易都入账并授予会员（TestFlight/审核内购是 Sandbox），
 *   environment 落库可审计。
 * - `until` 取该地址所有「未撤销且有 expires_date」交易的最大值；退款/撤销后
 *   自然落回上一笔或 0（过去）。
 * - 既有来源不是 `ios`（web 或 NULL 的人工发放）视为受保护：更高的 until 不被
 *   iOS 账本下调。
 */
import type { AccessContext } from "./auth";
import {
  AppStoreInvalidTransactionError,
  AppStoreUnavailableError,
  fetchLatestSubscriptionTransaction,
  fetchTransaction,
  type AppStoreTransaction,
} from "./appstore-api";
import {
  MEMBERSHIP_TOKEN_RATE_LIMIT,
  MEMBERSHIP_VERIFY_RATE_LIMIT,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  mediaMembershipEnforcedFor,
} from "./config";
import type { ClientPlatform, Env } from "./config";
import {
  appstoreUnavailable,
  invalidRequest,
  invalidTransaction,
  membershipConflict,
} from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { enforceRateLimit } from "./ratelimit";

export interface MembershipState {
  active: boolean;
  until: number;
  tier: string;
  source: string;
  /**
   * 本请求平台当前是否真的执行会员门禁（总闸 × 平台策略）。
   * 仅在调用方提供平台时返回，供客户端做与服务端一致的「预判门禁」。
   */
  enforced?: boolean;
}

/** ASC 订阅商品 ID → `memberships.tier` 映射（2026-12-18 商品定稿）。 */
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

export interface AppStoreLookup {
  fetchTransaction: (
    env: Env,
    transactionId: string,
    now: number,
  ) => Promise<AppStoreTransaction>;
  fetchLatestSubscriptionTransaction: (
    env: Env,
    originalTransactionId: string,
    now: number,
  ) => Promise<AppStoreTransaction>;
}

const DEFAULT_LOOKUP: AppStoreLookup = {
  fetchTransaction,
  fetchLatestSubscriptionTransaction,
};

/**
 * 读取自己的会员状态；无行返回 `{active:false, until:0, tier:"", source:""}`。
 * 传入 `platform` 时附带 `enforced`（与服务端门禁同一计算，缺省不带）。
 */
export async function readMembership(
  env: Env,
  address: string,
  now: number = Date.now(),
  platform?: ClientPlatform,
): Promise<MembershipState> {
  const row = await env.DB.prepare(
    "SELECT until, tier, source FROM memberships WHERE address = ?",
  )
    .bind(address)
    .first<{ until: number; tier: string | null; source: string | null }>();
  const state: MembershipState =
    row === null
      ? { active: false, until: 0, tier: "", source: "" }
      : {
          active: row.until > now,
          until: row.until,
          tier: row.tier ?? "",
          source: row.source ?? "",
        };
  if (platform === undefined) return state;
  return { ...state, enforced: mediaMembershipEnforcedFor(env, platform) };
}

/** 幂等签发 appAccountToken：每地址一枚，已存在原样返回。 */
export async function ensureAppAccountToken(
  env: Env,
  address: string,
  now: number = Date.now(),
): Promise<string> {
  const existing = await env.DB.prepare(
    "SELECT token FROM app_account_tokens WHERE address = ? ORDER BY created_at LIMIT 1",
  )
    .bind(address)
    .first<{ token: string }>();
  if (existing !== null) return existing.token;

  const token = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO app_account_tokens (token, address, created_at)
     VALUES (?, ?, ?)
     ON CONFLICT DO NOTHING`,
  )
    .bind(token, address, now)
    .run();

  // 并发下可能被另一请求先写入；再读一次返回权威值。
  const row = await env.DB.prepare(
    "SELECT token FROM app_account_tokens WHERE address = ? ORDER BY created_at LIMIT 1",
  )
    .bind(address)
    .first<{ token: string }>();
  if (row === null) {
    throw new Error("app account token write failed");
  }
  return row.token;
}

/**
 * 交易归属校验（正向匹配）：
 * 1. 交易必须带 appAccountToken，且等于本地址服务端已签发的 token；缺失或不等 → 409。
 * 2. 同一 transactionId / originalTransactionId 已绑定其他地址 → 409。
 */
async function assertOwnership(
  env: Env,
  address: string,
  transaction: AppStoreTransaction,
): Promise<void> {
  const token = transaction.appAccountToken;
  if (token === null) {
    // 不做「先到先得」认领，避免枚举 originalTransactionId 抢占他人权益。
    throw membershipConflict();
  }
  const issued = await env.DB.prepare(
    "SELECT token FROM app_account_tokens WHERE address = ?",
  )
    .bind(address)
    .first<{ token: string }>();
  if (issued === null || issued.token !== token) {
    throw membershipConflict();
  }
  const tokenOwner = await env.DB.prepare(
    "SELECT address FROM app_account_tokens WHERE token = ?",
  )
    .bind(token)
    .first<{ address: string }>();
  if (tokenOwner !== null && tokenOwner.address !== address) {
    throw membershipConflict();
  }

  const byTransaction = await env.DB.prepare(
    "SELECT address FROM app_store_transactions WHERE transaction_id = ?",
  )
    .bind(transaction.transactionId)
    .first<{ address: string }>();
  if (byTransaction !== null && byTransaction.address !== address) {
    throw membershipConflict();
  }

  const byOriginal = await env.DB.prepare(
    "SELECT address FROM app_store_transactions WHERE original_transaction_id = ? LIMIT 1",
  )
    .bind(transaction.originalTransactionId)
    .first<{ address: string }>();
  if (byOriginal !== null && byOriginal.address !== address) {
    throw membershipConflict();
  }
}

/**
 * 落交易账本并重算 membership。校验顺序：绑定冲突检查 → 批量写账本与 token
 * 映射 → 计算 `MAX(expires_date)` → 更新 memberships。
 *
 * 撤销位默认只增不减：普通事件（含重试的旧快照）不得清掉已有 `revocation_date`；
 * 只有明确撤销退款的事件（REFUND_REVERSED）才传 `clearRevocation` 置空。
 */
export async function applyAppStoreTransaction(
  env: Env,
  address: string,
  transaction: AppStoreTransaction,
  now: number = Date.now(),
  options: { clearRevocation?: boolean } = {},
): Promise<void> {
  const tier = membershipTierForProduct(transaction.productId);
  if (tier === null) {
    throw invalidTransaction();
  }
  await assertOwnership(env, address, transaction);

  const clearRevocation = options.clearRevocation === true;
  const clearFlag = clearRevocation ? 1 : 0;
  const statements: D1PreparedStatement[] = [];
  if (transaction.appAccountToken !== null) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO app_account_tokens (token, address, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(transaction.appAccountToken, address, now),
    );
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, revocation_date, revocation_reason,
          app_account_token, raw_sha256, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(transaction_id) DO UPDATE SET
         original_transaction_id = excluded.original_transaction_id,
         address = excluded.address,
         product_id = excluded.product_id,
         environment = excluded.environment,
         purchase_date = excluded.purchase_date,
         expires_date = excluded.expires_date,
         revocation_date = CASE
           WHEN ? THEN NULL
           ELSE COALESCE(app_store_transactions.revocation_date, excluded.revocation_date)
         END,
         revocation_reason = CASE
           WHEN ? THEN NULL
           ELSE COALESCE(app_store_transactions.revocation_reason, excluded.revocation_reason)
         END,
         app_account_token = excluded.app_account_token,
         raw_sha256 = excluded.raw_sha256,
         updated_at = excluded.updated_at
       WHERE app_store_transactions.address = excluded.address`,
    ).bind(
      transaction.transactionId,
      transaction.originalTransactionId,
      address,
      transaction.productId,
      transaction.environment,
      transaction.purchaseDate,
      transaction.expiresDate,
      transaction.revocationDate,
      transaction.revocationReason,
      transaction.appAccountToken,
      transaction.rawSha256,
      now,
      clearFlag,
      clearFlag,
    ),
  );
  await env.DB.batch(statements);

  // 并发窗口兜底：地址归属永不被改写（WHERE 不满足时更新跳过，这里读回校验）。
  const stored = await env.DB.prepare(
    "SELECT address FROM app_store_transactions WHERE transaction_id = ?",
  )
    .bind(transaction.transactionId)
    .first<{ address: string }>();
  if (stored === null || stored.address !== address) {
    throw membershipConflict();
  }

  const active = await env.DB.prepare(
    `SELECT product_id, expires_date AS until
       FROM app_store_transactions
      WHERE address = ? AND revocation_date IS NULL AND expires_date IS NOT NULL
      ORDER BY expires_date DESC, purchase_date DESC, updated_at DESC, transaction_id DESC
      LIMIT 1`,
  )
    .bind(address)
    .first<{ product_id: string; until: number }>();
  const until = active?.until ?? 0;
  const ledgerTier =
    active === null ? "" : (membershipTierForProduct(active.product_id) ?? "");

  const existing = await env.DB.prepare(
    "SELECT until, tier, source FROM memberships WHERE address = ?",
  )
    .bind(address)
    .first<{ until: number; tier: string | null; source: string | null }>();
  // NULL 来源（人工发放等）与 web 一样视为受保护来源：更高的 until 不被 iOS 下调。
  let nextUntil = until;
  let nextSource: string | null = "ios";
  let nextTier = ledgerTier;
  if (existing !== null && existing.source !== "ios" && until < existing.until) {
    nextUntil = existing.until;
    nextSource = existing.source;
    nextTier = existing.tier ?? ledgerTier;
  }

  await env.DB.prepare(
    `INSERT INTO memberships (address, until, tier, source, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(address) DO UPDATE SET
       until = excluded.until,
       tier = excluded.tier,
       source = excluded.source,
       updated_at = excluded.updated_at`,
  )
    .bind(address, nextUntil, nextTier, nextSource, now)
    .run();
}

/** `GET /v1/membership`：读取自己的 entitlement（`cache-control: no-store`）。 */
export async function handleGetMembership(
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  return jsonResponse(await readMembership(env, auth.address, Date.now(), auth.platform));
}

/** `POST /v1/membership/app-account-token`：幂等签发购买用 token。 */
export async function handleGetAppAccountToken(
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  await enforceRateLimit(
    env,
    "membership_token",
    auth.address,
    MEMBERSHIP_TOKEN_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );
  const token = await ensureAppAccountToken(env, auth.address);
  return jsonResponse({ token });
}

/**
 * `POST /v1/membership/appstore`：提交 transactionId 或 originalTransactionId，
 * 服务端调 App Store Server API 权威校验后落库并返回最新状态。
 */
export async function handleSubmitAppStoreTransaction(
  request: Request,
  env: Env,
  auth: AccessContext,
  lookup: AppStoreLookup = DEFAULT_LOOKUP,
): Promise<Response> {
  const body = await parseJsonObject(request);
  assertOnlyKeys(body, ["transactionId", "originalTransactionId"]);

  const transactionRaw = body.transactionId;
  const originalRaw = body.originalTransactionId;
  if (
    (transactionRaw !== undefined && typeof transactionRaw !== "string") ||
    (originalRaw !== undefined && typeof originalRaw !== "string")
  ) {
    throw invalidRequest("Transaction ids must be strings");
  }
  const transactionId =
    typeof transactionRaw === "string" ? transactionRaw.trim() : "";
  const originalTransactionId =
    typeof originalRaw === "string" ? originalRaw.trim() : "";
  if ((transactionId === "") === (originalTransactionId === "")) {
    throw invalidRequest(
      "Provide exactly one of transactionId or originalTransactionId",
    );
  }
  const lookupId = transactionId === "" ? originalTransactionId : transactionId;
  if (lookupId.length > 64) {
    throw invalidRequest("Invalid transaction id");
  }

  await enforceRateLimit(
    env,
    "membership_verify",
    auth.address,
    MEMBERSHIP_VERIFY_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const now = Date.now();
  let transaction: AppStoreTransaction;
  try {
    transaction =
      transactionId === ""
        ? await lookup.fetchLatestSubscriptionTransaction(
            env,
            originalTransactionId,
            now,
          )
        : await lookup.fetchTransaction(env, transactionId, now);
  } catch (error) {
    if (error instanceof AppStoreInvalidTransactionError) {
      throw invalidTransaction();
    }
    if (error instanceof AppStoreUnavailableError) {
      throw appstoreUnavailable();
    }
    throw error;
  }

  await applyAppStoreTransaction(env, auth.address, transaction, now);
  return jsonResponse(await readMembership(env, auth.address, now, auth.platform));
}
