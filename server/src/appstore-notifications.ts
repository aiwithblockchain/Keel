/**
 * App Store Server Notifications V2（ASSN V2）webhook（StoreKit P3）。
 *
 * `POST /v1/webhooks/appstore`，Apple 直接调用、无 access token：
 * - 先按 IP 宽松限流（只写 rate_counters），再读 body（整包 64 KiB、
 *   `signedPayload` 48 KiB），最后用 `verifyX5cJws` 验 x5c 链、叶/中间扩展与签名；
 * - 验签或 claims 非法 → 400 且不写任何通知表；D1 故障 → 500 让 Apple 重试；
 * - `notificationId` 以 PK 幂等：processed/orphaned 重放直接 200，failed 允许重试；
 * - 只有「权威交易事件」落交易账本并重算 `memberships.until`；DID_FAIL_TO_RENEW /
 *   GRACE_PERIOD 等只记录、不提前降级；EXPIRED/REFUND/REVOKE 才把 until 落回过去；
 * - 交易令牌查不到地址或账号已删除 → 记 `orphaned`，绝不重建会员；
 * - 通知行不存地址，保留 180 天后由 cron 删除。
 */
import { base64UrlDecode } from "./encoding";
import type { Env } from "./config";
import { RATE_LIMIT_MINUTE_WINDOW_MS } from "./config";
import { ApiError, appstoreUnavailable, invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import {
  applyAppStoreTransaction,
  membershipTierForProduct,
  updateRenewalState,
  type AppStoreRenewalMeta,
} from "./membership";
import {
  normalizeRenewalInfo,
  type AppStoreRenewalInfo,
  type AppStoreTransaction,
} from "./appstore-api";
import { clientIp, enforceRateLimit } from "./ratelimit";
import { sha256Hex } from "./tokens";
import { X509Error, verifyX5cJws } from "./x509";

export const NOTIFICATION_BODY_LIMIT_BYTES = 64 * 1024;
export const SIGNED_PAYLOAD_LIMIT_BYTES = 48 * 1024;
export const NOTIFICATION_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

const NOTIFICATION_RATE_LIMIT = 600;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 会改写 entitlement 的事件；其余（FAIL_TO_RENEW/GRACE/续订状态变更等）只记录。 */
const APPLY_TYPES = [
  "SUBSCRIBED",
  "DID_RENEW",
  "OFFER_REDEEMED",
  "ONE_TIME_CHARGE",
  "REFUND",
  "REVOKE",
  "EXPIRED",
  "RENEWAL_EXTENDED",
  "REFUND_REVERSED",
] as const;

const APPLY_TYPE_SET: ReadonlySet<string> = new Set(APPLY_TYPES);

/** 只更新续订元数据（auto_renew / pending_product_id），不改 until/账本/当前方案。 */
const RENEWAL_META_TYPES = [
  "DID_CHANGE_RENEWAL_STATUS",
  "DID_CHANGE_RENEWAL_PREF",
] as const;

const RENEWAL_META_TYPE_SET: ReadonlySet<string> = new Set(RENEWAL_META_TYPES);

interface ParsedNotification {
  notificationId: string;
  notificationType: string;
  subtype: string | null;
  signedDate: number;
  environment: string;
  transactionId: string | null;
  originalTransactionId: string | null;
  /** 验签 payload 内的交易；仅权威事件会被应用。 */
  transaction: AppStoreTransaction | null;
  /** 交易载荷被识别为家庭共享（合法但不在本产品权益范围）。 */
  familyShared: boolean;
  /** signedRenewalInfo 解码结果（STATUS 缺失时可按 subtype 推导 autoRenew）。 */
  renewal: AppStoreRenewalInfo | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function decodeJwsPayload(jws: string): Record<string, unknown> | null {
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

async function parseNotification(
  env: Env,
  payload: Record<string, unknown>,
  now: number,
): Promise<ParsedNotification> {
  const notificationId = asString(payload.notificationUUID);
  const notificationType = asString(payload.notificationType);
  const signedDate = asNumber(payload.signedDate);
  const data = payload.data;
  if (
    notificationId === null ||
    notificationType === null ||
    signedDate === null ||
    !isRecord(data)
  ) {
    throw invalidRequest("Invalid notification payload");
  }
  if (signedDate > now + MAX_FUTURE_SKEW_MS || signedDate < now - MAX_AGE_MS) {
    throw invalidRequest("Notification signedDate out of range");
  }

  const bundleId = asString(data.bundleId);
  if (env.APPSTORE_BUNDLE_ID === undefined) throw appstoreUnavailable();
  if (bundleId === null || bundleId !== env.APPSTORE_BUNDLE_ID) {
    throw invalidRequest("Notification bundle id mismatch");
  }

  const environment = data.environment;
  if (environment !== "Production" && environment !== "Sandbox") {
    throw invalidRequest("Invalid notification environment");
  }
  if (environment === "Production") {
    if (env.APPSTORE_APP_APPLE_ID === undefined) throw appstoreUnavailable();
    const configuredAppAppleId = Number(env.APPSTORE_APP_APPLE_ID);
    if (!Number.isFinite(configuredAppAppleId)) throw appstoreUnavailable();
    if (asNumber(data.appAppleId) !== configuredAppAppleId) {
      throw invalidRequest("Notification appAppleId mismatch");
    }
  }

  const transactionInfo = asString(data.signedTransactionInfo);
  let transaction: AppStoreTransaction | null = null;
  let familyShared = false;
  if (transactionInfo !== null) {
    const txPayload = decodeJwsPayload(transactionInfo);
    if (txPayload === null) throw invalidRequest("Invalid notification transaction");
    if (asString(txPayload.bundleId) !== env.APPSTORE_BUNDLE_ID) {
      throw invalidRequest("Notification transaction bundle id mismatch");
    }
    if (txPayload.environment !== environment) {
      throw invalidRequest("Notification transaction environment mismatch");
    }
    if (txPayload.inAppOwnershipType === "FAMILY_SHARED") {
      // 合法通知，但家庭共享不在本产品权益范围：记录后忽略该交易（200 processed）。
      transaction = null;
      familyShared = true;
    } else {
      const normalized = normalizeTransaction(env, txPayload);
      if (normalized === null) throw invalidRequest("Invalid notification transaction");
      normalized.rawSha256 = await sha256Hex(transactionInfo);
      transaction = normalized;
    }
  }

  const subtype = asString(payload.subtype);
  let renewal: AppStoreRenewalInfo | null = null;
  const renewalInfo = data.signedRenewalInfo;
  if (renewalInfo !== undefined && renewalInfo !== null) {
    if (typeof renewalInfo !== "string") {
      throw invalidRequest("Invalid notification renewal");
    }
    const renewalPayload = decodeJwsPayload(renewalInfo);
    if (renewalPayload === null) {
      throw invalidRequest("Invalid notification renewal");
    }
    renewal = normalizeRenewalInfo(renewalPayload, signedDate).renewal;
  }
  if (notificationType === "DID_CHANGE_RENEWAL_STATUS") {
    let autoRenew = renewal?.autoRenew ?? null;
    if (autoRenew === null) {
      if (subtype === "AUTO_RENEW_ENABLED") autoRenew = true;
      else if (subtype === "AUTO_RENEW_DISABLED") autoRenew = false;
    }
    if (autoRenew !== null && renewal?.autoRenew !== autoRenew) {
      renewal =
        renewal === null
          ? {
              autoRenew,
              autoRenewProductId: null,
              originalTransactionId: null,
              signedDate,
            }
          : { ...renewal, autoRenew };
    }
  }
  if (
    renewal !== null &&
    transaction !== null &&
    renewal.originalTransactionId !== null &&
    renewal.originalTransactionId !== transaction.originalTransactionId
  ) {
    // 不跨链合并交易与续订信息。
    renewal = null;
  }

  return {
    notificationId,
    notificationType,
    subtype,
    signedDate,
    environment,
    transactionId: transaction?.transactionId ?? null,
    originalTransactionId:
      transaction?.originalTransactionId ?? renewal?.originalTransactionId ?? null,
    transaction,
    familyShared,
    renewal,
  };
}

function normalizeTransaction(
  env: Env,
  payload: Record<string, unknown>,
): AppStoreTransaction | null {
  if (asString(payload.bundleId) !== env.APPSTORE_BUNDLE_ID) return null;
  const environment = payload.environment;
  if (environment !== "Sandbox" && environment !== "Production") return null;
  const transactionId = asString(payload.transactionId);
  const originalTransactionId = asString(payload.originalTransactionId);
  const productId = asString(payload.productId);
  const purchaseDate = asNumber(payload.purchaseDate);
  if (
    transactionId === null ||
    originalTransactionId === null ||
    productId === null ||
    purchaseDate === null ||
    membershipTierForProduct(productId) === null
  ) {
    return null;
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
    rawSha256: "",
    isUpgraded: payload.isUpgraded === true,
  };
}

function isMembershipConflict(error: unknown): boolean {
  // membership_conflict = 归属冲突；conflict = pending/running 删除拦截（按 orphaned 处理）。
  return (
    error instanceof ApiError &&
    (error.code === "membership_conflict" || error.code === "conflict")
  );
}

type ApplyOutcome = "processed" | "orphaned" | "stale-renewal";

/**
 * 定位通知对应地址：交易载荷优先 appAccountToken → app_account_tokens，
 * 并与 originalTransactionId 在账本中的归属（含 effective=0/历史行）交叉校验，
 * 两处地址不一致视为 orphaned；无交易载荷（如纯续订元数据通知）走账本归属。
 * 地址/账号已删除 → null（orphaned），绝不重建会员。
 */
async function resolveAddress(
  env: Env,
  notification: ParsedNotification,
): Promise<string | null> {
  let tokenAddress: string | null = null;
  if (notification.transaction !== null) {
    const token = notification.transaction.appAccountToken;
    if (token === null) return null;
    const mapping = await env.DB.prepare(
      "SELECT address FROM app_account_tokens WHERE token = ?",
    )
      .bind(token)
      .first<{ address: string }>();
    if (mapping === null) return null;
    tokenAddress = mapping.address;
  }

  let ledgerAddress: string | null = null;
  if (notification.originalTransactionId !== null) {
    const row = await env.DB.prepare(
      "SELECT address FROM app_store_transactions WHERE original_transaction_id = ? LIMIT 1",
    )
      .bind(notification.originalTransactionId)
      .first<{ address: string }>();
    if (row !== null) ledgerAddress = row.address;
  }

  let address: string | null;
  if (notification.transaction !== null) {
    if (ledgerAddress !== null && ledgerAddress !== tokenAddress) return null;
    address = tokenAddress;
  } else {
    address = ledgerAddress;
  }
  if (address === null) return null;

  const account = await env.DB.prepare(
    `SELECT a.address FROM accounts a
      WHERE a.address = ?
        AND NOT EXISTS (
          SELECT 1 FROM deletion_jobs d
           WHERE d.address = a.address AND d.status IN ('pending', 'running')
        )`,
  )
    .bind(address)
    .first<{ address: string }>();
  if (account === null) return null;
  return address;
}

/**
 * 字段级单调写续订元数据并给出通知级结果：
 * - 链已绑其他地址 → orphaned；
 * - 请求字段全部因 signedDate 落后无法写入 → stale-renewal；
 * - 其余（含部分字段写入/元数据先到）→ processed。
 */
async function applyRenewalMetadata(
  env: Env,
  address: string,
  originalTransactionId: string,
  meta: AppStoreRenewalMeta,
  now: number,
): Promise<ApplyOutcome> {
  const signed = meta.renewalSignedDate ?? null;
  if (signed === null) return "processed";
  const existing = await env.DB.prepare(
    `SELECT address, auto_renew_signed_date, auto_renew_product_signed_date
       FROM app_store_renewal_state WHERE original_transaction_id = ?`,
  )
    .bind(originalTransactionId)
    .first<{
      address: string;
      auto_renew_signed_date: number | null;
      auto_renew_product_signed_date: number | null;
    }>();
  if (existing !== null && existing.address !== address) return "orphaned";

  const wantsAuto = meta.autoRenew !== undefined;
  const wantsProduct =
    meta.autoRenewProductId !== undefined &&
    meta.autoRenewProductId !== null &&
    membershipTierForProduct(meta.autoRenewProductId) !== null;
  const autoFresh =
    wantsAuto &&
    (existing === null ||
      existing.auto_renew_signed_date === null ||
      signed >= existing.auto_renew_signed_date);
  const productFresh =
    wantsProduct &&
    (existing === null ||
      existing.auto_renew_product_signed_date === null ||
      signed >= existing.auto_renew_product_signed_date);
  if ((wantsAuto || wantsProduct) && !autoFresh && !productFresh) {
    return "stale-renewal";
  }
  await updateRenewalState(env, address, originalTransactionId, meta, now);
  return "processed";
}

async function applyRenewalNotification(
  env: Env,
  address: string,
  notification: ParsedNotification,
  now: number,
): Promise<ApplyOutcome> {
  const type = notification.notificationType;
  const renewal = notification.renewal;
  const originalId = notification.originalTransactionId;
  const transaction = notification.transaction;

  // PREF 不一律当纯元数据：UPGRADE 且带合法交易载荷 → 立即生效（未来交易 effective=0）；
  // DOWNGRADE 等 → 只写 effective=0 审计行，绝不提前切 tier/当前方案。
  if (type === "DID_CHANGE_RENEWAL_PREF" && transaction !== null) {
    const effective =
      notification.subtype === "UPGRADE" && transaction.purchaseDate <= now;
    try {
      await applyAppStoreTransaction(env, address, transaction, now, {
        effective,
        isUpgraded: transaction.isUpgraded === true,
      });
    } catch (error) {
      if (isMembershipConflict(error)) return "orphaned";
      throw error;
    }
  }

  if (renewal === null || originalId === null) return "processed";
  const meta: AppStoreRenewalMeta = {
    renewalSignedDate: renewal.signedDate ?? notification.signedDate,
  };
  if (type === "DID_CHANGE_RENEWAL_STATUS") {
    if (renewal.autoRenew !== null) meta.autoRenew = renewal.autoRenew;
    if (renewal.autoRenewProductId !== null) {
      meta.autoRenewProductId = renewal.autoRenewProductId;
    }
  } else if (renewal.autoRenewProductId !== null) {
    meta.autoRenewProductId = renewal.autoRenewProductId;
  }
  return applyRenewalMetadata(env, address, originalId, meta, now);
}

/**
 * 应用通知：权威交易事件落账本并重算并同批写续订元数据；续订元数据事件只更新
 * autoRenew/pending 字段（PREF UPGRADE 例外，见 applyRenewalNotification）。
 * 返回 `processed` / `orphaned` / `stale-renewal`；其它异常向上抛（D1 故障 → 500）。
 */
async function applyNotification(
  env: Env,
  notification: ParsedNotification,
  now: number,
): Promise<ApplyOutcome> {
  const isApply = APPLY_TYPE_SET.has(notification.notificationType);
  const isRenewalMeta = RENEWAL_META_TYPE_SET.has(notification.notificationType);
  if (!isApply && !isRenewalMeta) return "processed";
  if (isRenewalMeta) {
    const hasRenewalWork =
      notification.renewal !== null && notification.originalTransactionId !== null;
    const prefTransactionWork =
      notification.notificationType === "DID_CHANGE_RENEWAL_PREF" &&
      notification.transaction !== null;
    if (!hasRenewalWork && !prefTransactionWork) return "processed";
  } else if (notification.transaction === null) {
    // 权益事件缺交易载荷：FAMILY_SHARED 明确忽略；其余仅当带合法 renewal 元数据
    // 时按元数据事件处理，避免丢掉同事件有效续订信息。
    const metadataOnly =
      !notification.familyShared &&
      notification.renewal !== null &&
      notification.originalTransactionId !== null &&
      notification.renewal.signedDate !== null;
    if (!metadataOnly) return "processed";
  }

  const address = await resolveAddress(env, notification);
  if (address === null) return "orphaned";

  try {
    if (isRenewalMeta) {
      return await applyRenewalNotification(env, address, notification, now);
    }
    const renewal = notification.renewal;
    const originalId = notification.originalTransactionId;
    if (notification.transaction !== null) {
      const transaction = notification.transaction;
      // 交易与续订元数据顺序落库（未合并为单条 D1 batch）：任一步失败整单标记
      // failed 并由 Apple 重试；交易 upsert 与元数据字段级写入均幂等，可补齐半写状态。
      await applyAppStoreTransaction(env, address, transaction, now, {
        clearRevocation: notification.notificationType === "REFUND_REVERSED",
        effective: true,
      });
      if (renewal !== null && originalId !== null && renewal.signedDate !== null) {
        await applyRenewalMetadata(
          env,
          address,
          originalId,
          {
            autoRenew: renewal.autoRenew ?? undefined,
            autoRenewProductId: renewal.autoRenewProductId ?? undefined,
            renewalSignedDate: renewal.signedDate,
          },
          now,
        );
      }
      return "processed";
    }
    return await applyRenewalMetadata(
      env,
      address,
      originalId!,
      {
        autoRenew: renewal!.autoRenew ?? undefined,
        autoRenewProductId: renewal!.autoRenewProductId ?? undefined,
        renewalSignedDate: renewal!.signedDate,
      },
      now,
    );
  } catch (error) {
    if (isMembershipConflict(error)) return "orphaned";
    throw error;
  }
}

/**
 * 陈旧快照守卫：只看**会改写 entitlement 的同类事件**的更晚 `signed_date`。
 *
 * - 非 APPLY 类型（如 DID_CHANGE_RENEWAL_STATUS）只记录、不代表账本状态，
 *   不能成为排序基准，否则较早的 REFUND 重试会被误判 stale 而永不落账。
 * - 入站带 `transaction_id` 时按交易维度比较（退款针对单笔交易）；否则按链比较。
 * - `received`（已入库未完成）也计入基准，收窄「REFUND_REVERSED 刚 apply 未标
 *   processed 时更旧 REFUND 重试写回撤销」的并发窗口。
 */
async function isStaleNotification(
  env: Env,
  notification: ParsedNotification,
): Promise<boolean> {
  // 续订元数据事件按各自字段的 signed_date 单独守卫（见 applyRenewalNotification），
  // 不能以 APPLY 类事件为基准，否则较旧的 STATUS/PREF 会被误判 stale；但带交易载荷
  // 的 PREF（尤其 UPGRADE 会落账）仍按 APPLY 基准做通知级守卫。
  const prefWithTransaction =
    notification.notificationType === "DID_CHANGE_RENEWAL_PREF" &&
    notification.transaction !== null;
  if (
    RENEWAL_META_TYPE_SET.has(notification.notificationType) &&
    !prefWithTransaction
  ) {
    return false;
  }
  if (notification.originalTransactionId === null) return false;
  const typePlaceholders = APPLY_TYPES.map(() => "?").join(", ");
  // 带交易的 PREF 按链比较，避免新交易的 transaction_id 过滤掉较新的 APPLY 基准。
  const compareByTransaction =
    notification.transactionId !== null && !prefWithTransaction;
  const transactionFilter = compareByTransaction ? " AND transaction_id = ?" : "";
  const row = await env.DB.prepare(
    `SELECT MAX(signed_date) AS latest
       FROM app_store_notifications
      WHERE original_transaction_id = ?
        AND notification_type IN (${typePlaceholders})
        AND status IN ('processed', 'received')
        AND notification_id <> ?${transactionFilter}`,
  )
    .bind(
      notification.originalTransactionId,
      ...APPLY_TYPES,
      notification.notificationId,
      ...(compareByTransaction && notification.transactionId !== null
        ? [notification.transactionId]
        : []),
    )
    .first<{ latest: number | null }>();
  const latest = row?.latest ?? null;
  return latest !== null && notification.signedDate < latest;
}

function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.code : "apply_error";
}

function okResponse(): Response {
  return jsonResponse({ received: true });
}

export type NotificationVerifier = (
  jws: string,
  now: number,
) => Promise<Record<string, unknown>>;

const defaultVerifier: NotificationVerifier = (jws, now) => verifyX5cJws(jws, now);

/** `POST /v1/webhooks/appstore`。 */
export async function handleAppStoreWebhook(
  request: Request,
  env: Env,
  verifier: NotificationVerifier = defaultVerifier,
): Promise<Response> {
  const ip = clientIp(request);
  await enforceRateLimit(
    env,
    "appstore_notify",
    ip,
    NOTIFICATION_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const body = await parseJsonObject(request, NOTIFICATION_BODY_LIMIT_BYTES);
  assertOnlyKeys(body, ["signedPayload"]);
  const signedPayload = body.signedPayload;
  if (typeof signedPayload !== "string" || signedPayload.length === 0) {
    throw invalidRequest("signedPayload is required");
  }
  if (signedPayload.length > SIGNED_PAYLOAD_LIMIT_BYTES) {
    throw invalidRequest("signedPayload too large");
  }

  const now = Date.now();
  let payload: Record<string, unknown>;
  try {
    payload = await verifier(signedPayload, now);
  } catch (error) {
    if (error instanceof X509Error) throw invalidRequest("Invalid notification signature");
    throw error;
  }
  const notification = await parseNotification(env, payload, now);

  const insert = await env.DB.prepare(
    `INSERT INTO app_store_notifications
       (notification_id, notification_type, subtype, signed_date,
        transaction_id, original_transaction_id, environment,
        received_at, processed_at, status, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'received', NULL)
     ON CONFLICT(notification_id) DO NOTHING`,
  )
    .bind(
      notification.notificationId,
      notification.notificationType,
      notification.subtype,
      notification.signedDate,
      notification.transactionId,
      notification.originalTransactionId,
      notification.environment,
      now,
    )
    .run();
  if ((insert.meta.changes ?? 0) === 0) {
    const existing = await env.DB.prepare(
      "SELECT status FROM app_store_notifications WHERE notification_id = ?",
    )
      .bind(notification.notificationId)
      .first<{ status: string }>();
    if (existing?.status === "processed" || existing?.status === "orphaned") {
      return okResponse();
    }
  }

  if (await isStaleNotification(env, notification)) {
    await env.DB.prepare(
      `UPDATE app_store_notifications
          SET status = 'processed', processed_at = ?, error = 'stale'
        WHERE notification_id = ?`,
    )
      .bind(now, notification.notificationId)
      .run();
    return okResponse();
  }

  let outcome: ApplyOutcome;
  try {
    outcome = await applyNotification(env, notification, now);
  } catch (error) {
    await env.DB.prepare(
      `UPDATE app_store_notifications
          SET status = 'failed', error = ?, processed_at = ?
        WHERE notification_id = ?`,
    )
      .bind(errorCode(error), now, notification.notificationId)
      .run();
    throw error;
  }

  if (outcome === "stale-renewal") {
    await env.DB.prepare(
      `UPDATE app_store_notifications
          SET status = 'processed', processed_at = ?, error = 'stale-renewal'
        WHERE notification_id = ?`,
    )
      .bind(now, notification.notificationId)
      .run();
    return okResponse();
  }

  await env.DB.prepare(
    `UPDATE app_store_notifications
        SET status = ?, processed_at = ?, error = NULL
      WHERE notification_id = ?`,
  )
    .bind(outcome, now, notification.notificationId)
    .run();
  return okResponse();
}

/** cron：通知保留 180 天；表内无地址。 */
export async function cleanupAppStoreNotifications(
  env: Env,
  now: number = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM app_store_notifications WHERE signed_date < ?",
  )
    .bind(now - NOTIFICATION_RETENTION_MS)
    .run();
}
