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
import { applyAppStoreTransaction, membershipTierForProduct } from "./membership";
import { clientIp, enforceRateLimit } from "./ratelimit";
import { sha256Hex } from "./tokens";
import { X509Error, verifyX5cJws } from "./x509";
import type { AppStoreTransaction } from "./appstore-api";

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
    } else {
      const normalized = normalizeTransaction(env, txPayload);
      if (normalized === null) throw invalidRequest("Invalid notification transaction");
      normalized.rawSha256 = await sha256Hex(transactionInfo);
      transaction = normalized;
    }
  }

  return {
    notificationId,
    notificationType,
    subtype: asString(payload.subtype),
    signedDate,
    environment,
    transactionId: transaction?.transactionId ?? null,
    originalTransactionId: transaction?.originalTransactionId ?? null,
    transaction,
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
  };
}

function isMembershipConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === "membership_conflict";
}

/**
 * 应用通知里的交易。返回 `processed` 或 `orphaned`（无地址/账号已删/绑定冲突）。
 * 其它异常向上抛（D1 故障 → 500，Apple 重试）。
 */
async function applyNotification(
  env: Env,
  notification: ParsedNotification,
  now: number,
): Promise<"processed" | "orphaned"> {
  const transaction = notification.transaction;
  if (transaction === null || !APPLY_TYPE_SET.has(notification.notificationType)) {
    return "processed";
  }

  const token = transaction.appAccountToken;
  if (token === null) return "orphaned";
  const mapping = await env.DB.prepare(
    "SELECT address FROM app_account_tokens WHERE token = ?",
  )
    .bind(token)
    .first<{ address: string }>();
  if (mapping === null) return "orphaned";
  const account = await env.DB.prepare(
    "SELECT address FROM accounts WHERE address = ?",
  )
    .bind(mapping.address)
    .first<{ address: string }>();
  if (account === null) return "orphaned";

  try {
    await applyAppStoreTransaction(env, mapping.address, transaction, now, {
      clearRevocation: notification.notificationType === "REFUND_REVERSED",
    });
  } catch (error) {
    if (isMembershipConflict(error)) return "orphaned";
    throw error;
  }
  return "processed";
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
  if (notification.originalTransactionId === null) return false;
  const typePlaceholders = APPLY_TYPES.map(() => "?").join(", ");
  const transactionFilter =
    notification.transactionId === null ? "" : " AND transaction_id = ?";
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
      ...(notification.transactionId === null ? [] : [notification.transactionId]),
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

  let status: "processed" | "orphaned";
  try {
    status = await applyNotification(env, notification, now);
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

  await env.DB.prepare(
    `UPDATE app_store_notifications
        SET status = ?, processed_at = ?, error = NULL
      WHERE notification_id = ?`,
  )
    .bind(status, now, notification.notificationId)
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
