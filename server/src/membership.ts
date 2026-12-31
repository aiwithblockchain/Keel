/**
 * 会员 entitlement（StoreKit P2/Task S）：交易落库、生效门禁、原交易/appAccountToken
 * 绑定、续订元数据与读取。
 *
 * - 会员资格只看 `memberships.until > now`；`source` 是审计字段（ios/web），
 *   读取 NULL 返回 `""`，不得据此判非会员。
 * - 归属正向匹配：交易必须带 `appAccountToken` 且等于本地址服务端签发的 token；
 *   缺失/不等、同一 transactionId 或 originalTransactionId 已属其他地址 → 409。
 * - Sandbox 与 Production 交易都入账并授予会员（TestFlight/审核内购是 Sandbox），
 *   environment 落库可审计。
 * - 有效账本视图统一过滤 `effective = 1 AND is_upgraded = 0 AND revocation_date IS NULL`；
 *   `until` 取该视图内 `expires_date` 最大值；退款/撤销后自然落回上一笔或 0。
 *   未生效的降级预交易以 `effective = 0` 落账，不进入当前方案/until。
 * - 既有来源不是 `ios`（web 或 NULL 的人工发放）视为受保护：更高的 until 与当前
 *   方案字段不被 iOS 账本覆盖。
 * - 续订元数据（autoRenew / pendingProductId）存于 `app_store_renewal_state`，
 *   按 original_transaction_id 独立、字段级 signedDate 单调。
 */
import { isAccountDeleting } from "./account-delete-worker";
import type { AccessContext } from "./auth";
import {
  AppStoreInvalidTransactionError,
  AppStoreUnavailableError,
  MEMBERSHIP_PRODUCTS,
  fetchSubscriptionStatus,
  fetchTransaction,
  membershipTierForProduct,
  type AppStoreRequestOptions,
  type AppStoreSubscriptionSnapshot,
  type AppStoreTransaction,
  type MembershipTier,
} from "./appstore-api";
import {
  MEMBERSHIP_OWNERSHIP_CHECK_RATE_LIMIT,
  MEMBERSHIP_OWNERSHIP_CHECK_TIMEOUT_MS,
  MEMBERSHIP_TOKEN_RATE_LIMIT,
  MEMBERSHIP_VERIFY_RATE_LIMIT,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  mediaMembershipEnforcedFor,
} from "./config";
import type { ClientPlatform, Env } from "./config";
import {
  appstoreUnavailable,
  conflict,
  invalidRequest,
  invalidTransaction,
  membershipConflict,
} from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { enforceRateLimit } from "./ratelimit";

export { MEMBERSHIP_PRODUCTS, membershipTierForProduct, type MembershipTier };

const ACTIVE_DELETE_SQL = `NOT EXISTS (
  SELECT 1 FROM deletion_jobs WHERE address = ? AND status IN ('pending', 'running')
)`;
const ACCOUNT_EXISTS_SQL = `EXISTS (SELECT 1 FROM accounts WHERE address = ?)`;

/**
 * 写库守卫失败后的判定：active 删除任务或 accounts 行不存在时抛 `conflict()`。
 * HTTP 侧映射 409；ASSN 侧按 orphaned 处理。
 */
async function assertMembershipWriteAllowed(
  env: Env,
  address: string,
): Promise<void> {
  if (await isAccountDeleting(env, address)) {
    throw conflict();
  }
  const account = await env.DB.prepare(
    "SELECT 1 AS found FROM accounts WHERE address = ? LIMIT 1",
  )
    .bind(address)
    .first<{ found: number }>();
  if (account === null) {
    throw conflict();
  }
}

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
  /** 当前有效 iOS 方案商品 ID；仅 active && source === "ios" 且已知时出现。 */
  productId?: string;
  /** true=自动续订开，false=关；未知/非 iOS/非 active 时省略。 */
  autoRenew?: boolean;
  /** 下一续订周期生效的目标商品 ID；仅已知、未关闭续订且与当前方案不同时出现。 */
  pendingProductId?: string;
}

export interface AppStoreLookup {
  fetchTransaction: (
    env: Env,
    transactionId: string,
    now: number,
  ) => Promise<AppStoreTransaction>;
  fetchSubscriptionStatus: (
    env: Env,
    originalTransactionId: string,
    address: string,
    now: number,
    options?: AppStoreRequestOptions,
  ) => Promise<AppStoreSubscriptionSnapshot>;
}

const DEFAULT_LOOKUP: AppStoreLookup = {
  fetchTransaction,
  fetchSubscriptionStatus: (
    env,
    originalTransactionId,
    address,
    now,
    options,
  ) =>
    fetchSubscriptionStatus(
      env,
      originalTransactionId,
      address,
      now,
      fetch,
      options,
    ),
};

export interface AppStoreRenewalMeta {
  autoRenew?: boolean;
  autoRenewProductId?: string | null;
  renewalSignedDate?: number | null;
}

export interface AppStoreTransactionOptions {
  clearRevocation?: boolean;
  /** 缺省 true；false 表示降级预交易/未来交易，只落审计行，不改 memberships。 */
  effective?: boolean;
  /** 缺省取 transaction.isUpgraded；粘性只增。 */
  isUpgraded?: boolean;
}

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
    `SELECT until, tier, source, product_id, subscription_original_id
       FROM memberships WHERE address = ?`,
  )
    .bind(address)
    .first<{
      until: number;
      tier: string | null;
      source: string | null;
      product_id: string | null;
      subscription_original_id: string | null;
    }>();
  const state: MembershipState =
    row === null
      ? { active: false, until: 0, tier: "", source: "" }
      : {
          active: row.until > now,
          until: row.until,
          tier: row.tier ?? "",
          source: row.source ?? "",
        };
  if (row !== null && state.active && state.source === "ios") {
    const productId =
      row.product_id !== null && membershipTierForProduct(row.product_id) !== null
        ? row.product_id
        : null;
    if (productId !== null) state.productId = productId;
    if (row.subscription_original_id !== null) {
      const renewal = await env.DB.prepare(
        `SELECT auto_renew, auto_renew_product_id
           FROM app_store_renewal_state
          WHERE original_transaction_id = ? AND address = ?`,
      )
        .bind(row.subscription_original_id, address)
        .first<{ auto_renew: number | null; auto_renew_product_id: string | null }>();
      if (renewal !== null) {
        if (renewal.auto_renew === 0 || renewal.auto_renew === 1) {
          state.autoRenew = renewal.auto_renew === 1;
        }
        if (
          productId !== null &&
          renewal.auto_renew !== 0 &&
          renewal.auto_renew_product_id !== null &&
          renewal.auto_renew_product_id !== row.product_id &&
          membershipTierForProduct(renewal.auto_renew_product_id) !== null
        ) {
          state.pendingProductId = renewal.auto_renew_product_id;
        }
      }
    }
  }
  if (platform === undefined) return state;
  return { ...state, enforced: mediaMembershipEnforcedFor(env, platform) };
}

/** 幂等签发 appAccountToken：每地址一枚，已存在原样返回。 */
export async function ensureAppAccountToken(
  env: Env,
  address: string,
  now: number = Date.now(),
): Promise<string> {
  if (await isAccountDeleting(env, address)) {
    throw conflict();
  }
  const existing = await env.DB.prepare(
    "SELECT token FROM app_account_tokens WHERE address = ? ORDER BY created_at LIMIT 1",
  )
    .bind(address)
    .first<{ token: string }>();
  if (existing !== null) return existing.token;

  const token = crypto.randomUUID();
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO app_account_tokens (token, address, created_at)
     SELECT ?, ?, ?
      WHERE ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}`,
  )
    .bind(token, address, now, address, address)
    .run();

  // 并发下可能被另一请求先写入；再读一次返回权威值。
  const row = await env.DB.prepare(
    "SELECT token FROM app_account_tokens WHERE address = ? ORDER BY created_at LIMIT 1",
  )
    .bind(address)
    .first<{ token: string }>();
  if ((inserted.meta.changes ?? 0) !== 1) {
    if (row !== null) {
      await assertMembershipWriteAllowed(env, address);
      return row.token;
    }
    await assertMembershipWriteAllowed(env, address);
    throw new Error("app account token write failed");
  }
  if (row === null) {
    await assertMembershipWriteAllowed(env, address);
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

interface RenewalStateRow {
  address: string;
  auto_renew: number | null;
  auto_renew_signed_date: number | null;
  auto_renew_product_id: string | null;
  auto_renew_product_signed_date: number | null;
}

/**
 * 更新指定原交易链的续订元数据（独立表 `app_store_renewal_state`）。
 * - 该链已绑定其他 address → 不覆盖，返回 false；
 * - signedDate 缺失/非数值 → 不写；
 * - 字段级单调：auto_renew 用 auto_renew_signed_date、目标商品用
 *   auto_renew_product_signed_date，`incoming >= 当前` 才写；
 * - auto_renew=0 时仍保留最新目标商品（read 在 false 时省略 pendingProductId）。
 */
export async function updateRenewalState(
  env: Env,
  address: string,
  originalTransactionId: string,
  meta: AppStoreRenewalMeta,
  now: number = Date.now(),
): Promise<boolean> {
  if (await isAccountDeleting(env, address)) {
    throw conflict();
  }
  const signed = meta.renewalSignedDate ?? null;
  if (signed === null) return false;

  const chainOwner = await env.DB.prepare(
    "SELECT address FROM app_store_transactions WHERE original_transaction_id = ? LIMIT 1",
  )
    .bind(originalTransactionId)
    .first<{ address: string }>();
  if (chainOwner !== null && chainOwner.address !== address) return false;

  const existing = await env.DB.prepare(
    `SELECT address, auto_renew, auto_renew_signed_date,
            auto_renew_product_id, auto_renew_product_signed_date
       FROM app_store_renewal_state WHERE original_transaction_id = ?`,
  )
    .bind(originalTransactionId)
    .first<RenewalStateRow>();
  if (existing !== null && existing.address !== address) return false;

  const metaAutoRenew =
    meta.autoRenew === undefined ? null : meta.autoRenew ? 1 : 0;
  const metaProduct =
    meta.autoRenewProductId !== undefined &&
    meta.autoRenewProductId !== null &&
    membershipTierForProduct(meta.autoRenewProductId) !== null
      ? meta.autoRenewProductId
      : null;
  const autoFresh =
    metaAutoRenew !== null &&
    (existing === null ||
      existing.auto_renew_signed_date === null ||
      signed >= existing.auto_renew_signed_date);
  const productFresh =
    metaProduct !== null &&
    (existing === null ||
      existing.auto_renew_product_signed_date === null ||
      signed >= existing.auto_renew_product_signed_date);
  if (!autoFresh && !productFresh) return false;

  // 字段级单调比较直接放进 ON CONFLICT CASE：即使并发读到旧值，也不会用更旧
  // signedDate 覆盖较新的列；address 绑定同样由 WHERE 兜底。
  const renewalResult = await env.DB.prepare(
    `INSERT INTO app_store_renewal_state
       (original_transaction_id, address, auto_renew, auto_renew_signed_date,
        auto_renew_product_id, auto_renew_product_signed_date, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}
     ON CONFLICT(original_transaction_id) DO UPDATE SET
       auto_renew = CASE
         WHEN excluded.auto_renew IS NOT NULL
           AND (app_store_renewal_state.auto_renew_signed_date IS NULL
                OR excluded.auto_renew_signed_date >= app_store_renewal_state.auto_renew_signed_date)
         THEN excluded.auto_renew
         ELSE app_store_renewal_state.auto_renew END,
       auto_renew_signed_date = CASE
         WHEN excluded.auto_renew IS NOT NULL
           AND (app_store_renewal_state.auto_renew_signed_date IS NULL
                OR excluded.auto_renew_signed_date >= app_store_renewal_state.auto_renew_signed_date)
         THEN excluded.auto_renew_signed_date
         ELSE app_store_renewal_state.auto_renew_signed_date END,
       auto_renew_product_id = CASE
         WHEN excluded.auto_renew_product_id IS NOT NULL
           AND (app_store_renewal_state.auto_renew_product_signed_date IS NULL
                OR excluded.auto_renew_product_signed_date >= app_store_renewal_state.auto_renew_product_signed_date)
         THEN excluded.auto_renew_product_id
         ELSE app_store_renewal_state.auto_renew_product_id END,
       auto_renew_product_signed_date = CASE
         WHEN excluded.auto_renew_product_id IS NOT NULL
           AND (app_store_renewal_state.auto_renew_product_signed_date IS NULL
                OR excluded.auto_renew_product_signed_date >= app_store_renewal_state.auto_renew_product_signed_date)
         THEN excluded.auto_renew_product_signed_date
         ELSE app_store_renewal_state.auto_renew_product_signed_date END,
       updated_at = excluded.updated_at
     WHERE app_store_renewal_state.address = excluded.address
       AND ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}`,
  )
    .bind(
      originalTransactionId,
      address,
      metaAutoRenew,
      metaAutoRenew === null ? null : signed,
      metaProduct,
      metaProduct === null ? null : signed,
      now,
      address,
      address,
      address,
      address,
    )
    .run();
  if ((renewalResult.meta.changes ?? 0) === 0) {
    await assertMembershipWriteAllowed(env, address);
  }
  return true;
}

/**
 * 落交易账本并重算 membership。校验顺序：绑定冲突检查 → 批量写账本与 token
 * 映射 → 按有效账本视图（effective=1/is_upgraded=0/未撤销）计算 until/tier →
 * 更新 memberships（effective=0 的预交易不更新 memberships）。
 *
 * 撤销位默认只增不减：普通事件（含重试的旧快照）不得清掉已有 `revocation_date`；
 * 只有明确撤销退款的事件（REFUND_REVERSED）才传 `clearRevocation` 置空。
 * effective/is_upgraded 均为粘性只增，旧快照不会把有效行降回 0。
 */
export async function applyAppStoreTransaction(
  env: Env,
  address: string,
  transaction: AppStoreTransaction,
  now: number = Date.now(),
  options: AppStoreTransactionOptions = {},
): Promise<void> {
  if (await isAccountDeleting(env, address)) {
    throw conflict();
  }
  const tier = membershipTierForProduct(transaction.productId);
  if (tier === null) {
    throw invalidTransaction();
  }
  await assertOwnership(env, address, transaction);

  const clearRevocation = options.clearRevocation === true;
  const clearFlag = clearRevocation ? 1 : 0;
  const effectiveFlag = options.effective === false ? 0 : 1;
  const isUpgradedFlag =
    (options.isUpgraded ?? transaction.isUpgraded === true) ? 1 : 0;

  const statements: D1PreparedStatement[] = [];
  if (transaction.appAccountToken !== null) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO app_account_tokens (token, address, created_at)
         SELECT ?, ?, ?
          WHERE ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}`,
      ).bind(transaction.appAccountToken, address, now, address, address),
    );
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, revocation_date, revocation_reason,
          app_account_token, raw_sha256, updated_at, effective, is_upgraded)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}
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
         updated_at = excluded.updated_at,
         effective = CASE
           WHEN excluded.effective = 1 THEN 1
           ELSE app_store_transactions.effective
         END,
         is_upgraded = CASE
           WHEN excluded.is_upgraded = 1 THEN 1
           ELSE app_store_transactions.is_upgraded
         END
       WHERE app_store_transactions.address = excluded.address
         AND ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}`,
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
      effectiveFlag,
      isUpgradedFlag,
      address,
      address,
      clearFlag,
      clearFlag,
      address,
      address,
    ),
  );
  await env.DB.batch(statements);

  // 批次写完立即复查 active/账号存在：并发删除开始或账号已删时 fail-closed，
  // 绝不继续写 markUpgraded / memberships。
  await assertMembershipWriteAllowed(env, address);

  // 并发窗口兜底：地址归属永不被改写（WHERE 不满足时更新跳过，这里读回校验）。
  const stored = await env.DB.prepare(
    `SELECT address, effective, revocation_date, is_upgraded, purchase_date
       FROM app_store_transactions WHERE transaction_id = ?`,
  )
    .bind(transaction.transactionId)
    .first<{
      address: string;
      effective: number;
      revocation_date: number | null;
      is_upgraded: number;
      purchase_date: number;
    }>();
  if (stored === null || stored.address !== address) {
    throw membershipConflict();
  }

  // 未生效/未来预交易只落审计行；但若该行此前已是有效行（或被本次 upsert 撤销/
  // 标记升级），仍必须重算 memberships，避免 active 视图已剔除旧行而直到仍残留。
  if (effectiveFlag === 0 && stored.effective === 0) return;

  // 以 effective=true 落账的当前有效未撤销/未升级交易会替换同链旧权益（ASSN 升级
  // 事件与 POST 共用）：重算前把同链更旧（purchase_date <= 本次）且仍生效的行
  // 粘性置 is_upgraded=1。落库后的实际撤销位/升级位、isUpgradedFlag 与方向校验
  // 防止旧行迟到回放反向标记当前新行，或历史/未来/退款预交易误触发。
  if (
    effectiveFlag === 1 &&
    stored.effective === 1 &&
    isUpgradedFlag === 0 &&
    stored.revocation_date === null &&
    stored.is_upgraded === 0 &&
    transaction.expiresDate !== null &&
    transaction.expiresDate > now &&
    transaction.purchaseDate <= now
  ) {
    const marked = await env.DB.prepare(
      `UPDATE app_store_transactions
          SET is_upgraded = 1, updated_at = ?
        WHERE address = ? AND original_transaction_id = ?
          AND effective = 1 AND is_upgraded = 0
          AND transaction_id <> ? AND purchase_date <= ?
          AND ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}`,
    )
      .bind(
        now,
        address,
        transaction.originalTransactionId,
        transaction.transactionId,
        transaction.purchaseDate,
        address,
        address,
      )
      .run();
    if ((marked.meta.changes ?? 0) === 0) {
      await assertMembershipWriteAllowed(env, address);
    }
  }

  await recomputeMembership(env, address, now);
}

/** 按有效账本视图重算 memberships（受保护来源不被 iOS 账本覆盖）。 */
async function recomputeMembership(
  env: Env,
  address: string,
  now: number,
): Promise<void> {
  const active = await env.DB.prepare(
    `SELECT product_id, original_transaction_id, expires_date AS until
       FROM app_store_transactions
      WHERE address = ? AND effective = 1 AND is_upgraded = 0
        AND revocation_date IS NULL AND expires_date IS NOT NULL
      ORDER BY expires_date DESC, purchase_date DESC, updated_at DESC, transaction_id DESC
      LIMIT 1`,
  )
    .bind(address)
    .first<{ product_id: string; original_transaction_id: string; until: number }>();
  const ledgerUntil = active?.until ?? 0;
  const ledgerProductId = active?.product_id ?? null;
  const ledgerChain = active?.original_transaction_id ?? null;

  const existing = await env.DB.prepare(
    "SELECT until, tier, source, product_id, subscription_original_id FROM memberships WHERE address = ?",
  )
    .bind(address)
    .first<{
      until: number;
      tier: string | null;
      source: string | null;
      product_id: string | null;
      subscription_original_id: string | null;
    }>();

  let nextUntil = ledgerUntil;
  let nextSource: string | null = "ios";
  let nextTier =
    ledgerProductId === null ? "" : (membershipTierForProduct(ledgerProductId) ?? "");
  let nextProductId = ledgerProductId;
  let nextChain = ledgerChain;

  // NULL 来源（人工发放等）与 web 一样视为受保护来源：更高的 until 与当前方案
  // 字段都不被 iOS 账本覆盖。
  if (
    existing !== null &&
    existing.source !== "ios" &&
    ledgerUntil < existing.until
  ) {
    nextUntil = existing.until;
    nextSource = existing.source;
    nextTier = existing.tier ?? "";
    nextProductId = existing.product_id;
    nextChain = existing.subscription_original_id;
  }

  const membershipResult = await env.DB.prepare(
    `INSERT INTO memberships
       (address, until, tier, source, updated_at, product_id, subscription_original_id)
     SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}
     ON CONFLICT(address) DO UPDATE SET
       until = excluded.until,
       tier = excluded.tier,
       source = excluded.source,
       updated_at = excluded.updated_at,
       product_id = excluded.product_id,
       subscription_original_id = excluded.subscription_original_id
     WHERE ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}`,
  )
    .bind(
      address,
      nextUntil,
      nextTier,
      nextSource,
      now,
      nextProductId,
      nextChain,
      address,
      address,
      address,
      address,
    )
    .run();
  if ((membershipResult.meta.changes ?? 0) === 0) {
    await assertMembershipWriteAllowed(env, address);
  }
}

/**
 * 补充标记 snapshot 返回的同链旧升级交易（幂等）：applyAppStoreTransaction 已在
 * 有效替换交易落账时自动标记同链旧行；这里兜底 snapshot 额外提供的 upgraded ids，
 * 且只在同链、同地址、effective=1 行上粘性置 is_upgraded=1。
 */
export async function markUpgradedTransactions(
  env: Env,
  address: string,
  originalTransactionId: string,
  transactionIds: readonly string[],
  now: number = Date.now(),
): Promise<void> {
  const ids = [
    ...new Set(transactionIds.filter((id) => typeof id === "string" && id !== "")),
  ];
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  const result = await env.DB.prepare(
    `UPDATE app_store_transactions
        SET is_upgraded = 1, updated_at = ?
      WHERE address = ? AND original_transaction_id = ?
        AND effective = 1 AND is_upgraded = 0
        AND transaction_id IN (${placeholders})
        AND ${ACCOUNT_EXISTS_SQL} AND ${ACTIVE_DELETE_SQL}`,
  )
    .bind(now, address, originalTransactionId, ...ids, address, address)
    .run();
  if ((result.meta.changes ?? 0) === 0) {
    await assertMembershipWriteAllowed(env, address);
  } else {
    await recomputeMembership(env, address, now);
  }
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
  if (await isAccountDeleting(env, auth.address)) {
    throw conflict();
  }
  const token = await ensureAppAccountToken(env, auth.address);
  return jsonResponse({ token });
}

/**
 * 历史/已撤销行按非生效历史行（effective=1）落账，以便重算时把旧有效行剔除；
 * 其余 expiry>now 且未撤销的非当前交易一律 effective=0。
 */
function isHistoricalTransaction(transaction: AppStoreTransaction, now: number): boolean {
  if (transaction.purchaseDate > now) return false;
  if (transaction.expiresDate !== null && transaction.expiresDate <= now) return true;
  return transaction.revocationDate !== null;
}

/**
 * `POST /v1/membership/appstore`：提交 transactionId 或 originalTransactionId，
 * 服务端调 App Store Server API 权威校验订阅状态后落库并返回最新状态。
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
  if (await isAccountDeleting(env, auth.address)) {
    throw conflict();
  }

  const now = Date.now();
  const isTransactionIdPath = transactionId !== "";
  let submitted: AppStoreTransaction | null = null;
  let snapshot: AppStoreSubscriptionSnapshot;
  try {
    if (!isTransactionIdPath) {
      snapshot = await lookup.fetchSubscriptionStatus(
        env,
        originalTransactionId,
        auth.address,
        now,
      );
    } else {
      submitted = await lookup.fetchTransaction(env, transactionId, now);
      snapshot = await lookup.fetchSubscriptionStatus(
        env,
        submitted.originalTransactionId,
        auth.address,
        now,
      );
    }
  } catch (error) {
    if (error instanceof AppStoreInvalidTransactionError) {
      throw invalidTransaction();
    }
    if (error instanceof AppStoreUnavailableError) {
      throw appstoreUnavailable();
    }
    throw error;
  }

  if (snapshot.ambiguous) {
    throw appstoreUnavailable();
  }
  if (submitted === null) {
    const selected = snapshot.activeTransaction ?? snapshot.latestTransaction;
    if (selected === null) {
      // 链存在但没有任何属于当前地址的交易：归属冲突（不把他人链当权益）。
      throw membershipConflict();
    }
    submitted = selected;
  }

  const active = snapshot.activeTransaction;
  const isActiveSubmitted =
    active !== null && active.transactionId === submitted.transactionId;
  const effective = isActiveSubmitted || isHistoricalTransaction(submitted, now);

  // transactionId 路径若提交的是历史旧交易（或未来/非当前预交易），快照当前有效
  // activeTransaction 尚未入库：先按生效交易落库（统一规则标记同链更旧行并重算），
  // 避免旧 id 恢复停留在旧/过期状态；originalTransactionId 路径的 submitted 已是
  // active，且同 id 时不重复 apply。
  if (
    isTransactionIdPath &&
    active !== null &&
    active.transactionId !== submitted.transactionId
  ) {
    await applyAppStoreTransaction(env, auth.address, active, now, {
      effective: true,
    });
  }
  // 先落新有效交易（apply 内部按统一规则标记同链旧行并一次重算，避免旧行先失效
  // 而新行未入账的空窗），再幂等补充 snapshot 额外返回的 upgraded ids。
  await applyAppStoreTransaction(env, auth.address, submitted, now, { effective });
  await markUpgradedTransactions(
    env,
    auth.address,
    submitted.originalTransactionId,
    snapshot.upgradedTransactionIds,
    now,
  );

  const renewal = snapshot.renewal;
  if (renewal !== null && renewal.signedDate !== null) {
    await updateRenewalState(
      env,
      auth.address,
      submitted.originalTransactionId,
      {
        autoRenew: renewal.autoRenew ?? undefined,
        autoRenewProductId: renewal.autoRenewProductId ?? undefined,
        renewalSignedDate: renewal.signedDate,
      },
      now,
    );
  }
  return jsonResponse(await readMembership(env, auth.address, now, auth.platform));
}

export type AppStoreOwnershipStatus =
  | "owned_current"
  | "bound_other"
  | "unbound";

export interface AppStoreOwnershipResult {
  originalTransactionId: string;
  status: AppStoreOwnershipStatus;
}

const OWNERSHIP_CHECK_ID_PATTERN = /^\d{1,64}$/;

/**
 * `POST /v1/membership/appstore/ownership-check`：只读归属预检（v3 §2.2）。
 *
 * - 参数：`{ originalTransactionIds: string[] }`，1–4 条、trim 后 `^\d{1,64}$`、
 *   重复直接 400（不去重/不静默丢弃）。
 * - 限流：参数校验后、Apple 查询前按原始地址 `membership_ownership_check` 计数。
 * - Apple：整批并行，共享同一 10s deadline + AbortController；每 id 至多 1 次
 *   `fetchSubscriptionStatus`（其内 host fallback 复用剩余预算）。任一失败/ambiguous
 *   整批失败，绝不返回部分结果。
 * - 实现选项：不在 Apple 查询前做 D1 `bound_other` 短路；Apple 失败仍整批 400/503
 *   （客户端 fail-closed 走 PROBE_FAILED）。
 * - 判定（fail-closed 严格顺序）：存在其他地址账本行 → `bound_other`；否则
 *   Apple 候选 `latestTransaction !== null` → `owned_current`；否则 `unbound`。
 * - 无任何业务表写入（仅 `rate_counters` UPSERT 与只读查询）；不记录请求体/交易 ID。
 */
export async function handleCheckAppStoreOwnership(
  request: Request,
  env: Env,
  auth: AccessContext,
  lookup: AppStoreLookup = DEFAULT_LOOKUP,
  timeoutMs: number = MEMBERSHIP_OWNERSHIP_CHECK_TIMEOUT_MS,
): Promise<Response> {
  const body = await parseJsonObject(request);
  assertOnlyKeys(body, ["originalTransactionIds"]);

  const rawIds = body.originalTransactionIds;
  if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > 4) {
    throw invalidRequest("originalTransactionIds must contain 1-4 ids");
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawIds) {
    if (typeof raw !== "string") {
      throw invalidRequest("Transaction ids must be strings");
    }
    const id = raw.trim();
    if (!OWNERSHIP_CHECK_ID_PATTERN.test(id)) {
      throw invalidRequest("Invalid transaction id");
    }
    if (seen.has(id)) {
      throw invalidRequest("Duplicate transaction ids");
    }
    seen.add(id);
    ids.push(id);
  }

  await enforceRateLimit(
    env,
    "membership_ownership_check",
    auth.address,
    MEMBERSHIP_OWNERSHIP_CHECK_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const now = Date.now();
  const deadline = now + timeoutMs;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AppStoreUnavailableError());
    }, timeoutMs);
  });
  const pending = Promise.all(
    ids.map((id) => {
      try {
        return lookup.fetchSubscriptionStatus(env, id, auth.address, now, {
          deadline,
          signal: controller.signal,
        });
      } catch (error) {
        return Promise.reject(error);
      }
    }),
  );
  // budget 先到时避免 pending 后续拒绝成为未处理拒绝。
  pending.catch(() => {});
  let snapshots: AppStoreSubscriptionSnapshot[];
  try {
    snapshots = await Promise.race([pending, budget]);
  } catch (error) {
    const aborted = controller.signal.aborted;
    controller.abort();
    if (error instanceof AppStoreInvalidTransactionError) {
      throw invalidTransaction();
    }
    if (
      error instanceof AppStoreUnavailableError ||
      aborted ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw appstoreUnavailable();
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (snapshots.some((snapshot) => snapshot.ambiguous)) {
    throw appstoreUnavailable();
  }

  const placeholders = ids.map(() => "?").join(", ");
  const rows = await env.DB.prepare(
    `SELECT DISTINCT original_transaction_id, address
       FROM app_store_transactions
      WHERE original_transaction_id IN (${placeholders})`,
  )
    .bind(...ids)
    .all<{ original_transaction_id: string; address: string }>();

  const otherAddressIds = new Set<string>();
  for (const row of rows.results ?? []) {
    if (row.address !== auth.address) {
      otherAddressIds.add(row.original_transaction_id);
    }
  }
  const results: AppStoreOwnershipResult[] = ids.map((id, index) => {
    const snapshot = snapshots[index]!;
    const status: AppStoreOwnershipStatus = otherAddressIds.has(id)
      ? "bound_other"
      : snapshot.latestTransaction !== null
        ? "owned_current"
        : "unbound";
    return { originalTransactionId: id, status };
  });
  return jsonResponse({ results });
}
