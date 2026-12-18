/**
 * `POST /v1/report`（requirements §2.5.3/§2.5.5，IPC `report_submit`）。
 *
 * 地址级举报：处置对象是被举报地址，不做服务端内容审核。
 * - `target.messageId`：仅当前 token 地址为该消息 recipient 时可报；被举报地址为消息
 *   sender；找不到/非 recipient 一律 400，不区分存在性。证据一律以服务端自存信封为准：
 *   自存 `messages.envelope` 非空时直接使用（忽略客户端上传）；已 ack 等原因为空时，
 *   必须由客户端带 `target.envelope`（base64url 外层信封），并校验 CBOR 头
 *   `id==messageId`、`from==sender`、`to==举报人`（地址规范化后比较），且
 *   `sha256(客户端信封)==messages.envelope_sha256`（防同头不同体伪造）。
 *   证据复制到 R2 `reports/{reportId}` 并记录 sha256；任何路径都不写 0 字节证据。
 * - `target.peer`：合法地址即可（拒绝举报自己）；不带 `sentAt`/`envelope`/明文。
 * - 明文默认不附：仅 messageId 目标、`includePlaintext=true` 且必须带 `plaintext`
 *   （base64url，解码后 ≤16 KiB），写 R2 `reports/{reportId}/plaintext`。
 * - `csam` 直接进入 `escalated`；其余 `received`。
 * - 响应/日志不含举报人地址；存储只保留 `reporter_hash`（HMAC，0015 起明文列已删除）；
 *   限流 key（`report_sender` / `report_sender_day`）同样用该 HMAC 派生，不落明文地址；
 *   重复请求按每次独立举报处理，不建立客户端可查询的关联。
 */
import { parseAddress } from "./address";
import type { AccessContext } from "./auth";
import { decodeCbor, type CborMap, type CborValue } from "./cbor-decode";
import {
  RATE_LIMIT_DAY_WINDOW_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  REPORT_CLEANUP_BATCH,
  REPORT_DAILY_RATE_LIMIT,
  REPORT_JSON_BODY_LIMIT_BYTES,
  REPORT_PLAINTEXT_MAX_BYTES,
  REPORT_RATE_LIMIT,
  REPORT_RETENTION_MS,
} from "./config";
import type { Env } from "./config";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import { evaluateReportEnforcement } from "./enforcement";
import { invalidRequest } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { MAX_ENVELOPE_BYTES } from "./messages";
import { enforceRateLimit } from "./ratelimit";
import { sha256Hex } from "./tokens";

const CATEGORIES = new Set(["spam", "harassment", "csam", "other"]);
const MESSAGE_ID_BYTES = 16;

/**
 * 举报人地址哈希：HMAC-SHA256(key, canonical address) → 小写 hex。
 *
 * secret 缺失/非 32B base64url → 抛错（端点失败关闭，不落明文兜底）。
 */
async function reporterAddressHash(
  env: Pick<Env, "REPORT_HASH_SECRET">,
  address: string,
): Promise<string> {
  const raw = env.REPORT_HASH_SECRET;
  if (raw === undefined || raw.trim() === "") {
    throw new Error("REPORT_HASH_SECRET is not configured");
  }
  let secret: Uint8Array;
  try {
    secret = base64UrlDecode(raw.trim());
  } catch {
    throw new Error("REPORT_HASH_SECRET must be base64url");
  }
  if (secret.length !== 32) {
    throw new Error("REPORT_HASH_SECRET must be 32 bytes (base64url)");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(address),
  );
  let hex = "";
  for (const byte of new Uint8Array(signature)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}
/** 客户端 `sentAt` 与服务端接收时间的允许偏差（仅防明显错配）。 */
const SENT_AT_TOLERANCE_MS = 24 * 60 * 60 * 1000;

const REPORT_EVIDENCE_PREFIX = "reports/";
const REPORT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const REPORT_ORPHAN_MAX_OBJECTS = 1000;
const REPORT_EVIDENCE_ROW_BATCH = 90;
const REPORT_KEY_PATTERN =
  /^reports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/plaintext)?$/;

interface ReportMessageRow {
  sender: string;
  envelope: ArrayBuffer;
  received_at: number;
  envelope_sha256: string | null;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** 客户端信封（自存为空时唯一证据来源）：解码 + CBOR 头三方核对 + 自存哈希比对。 */
async function parseClientEnvelope(
  raw: unknown,
  idBytes: Uint8Array,
  sender: string,
  reporter: string,
  storedSha256: string | null,
): Promise<Uint8Array> {
  if (typeof raw !== "string" || raw === "") {
    throw invalidRequest("envelope is required when no stored ciphertext exists");
  }
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(raw);
  } catch {
    throw invalidRequest("Invalid envelope");
  }
  if (bytes.length === 0 || bytes.length > MAX_ENVELOPE_BYTES) {
    throw invalidRequest("Invalid envelope");
  }
  let decoded: CborValue;
  try {
    decoded = decodeCbor(bytes);
  } catch {
    throw invalidRequest("Invalid envelope");
  }
  if (!(decoded instanceof Map)) {
    throw invalidRequest("Invalid envelope");
  }
  const map = decoded as CborMap;
  const idValue = map.get("id");
  if (
    !(idValue instanceof Uint8Array) ||
    idValue.length !== MESSAGE_ID_BYTES ||
    !sameBytes(idValue, idBytes)
  ) {
    throw invalidRequest("Invalid envelope");
  }
  const fromValue = map.get("from");
  if (typeof fromValue !== "string" || parseAddress(fromValue)?.address !== sender) {
    throw invalidRequest("Invalid envelope");
  }
  const toValue = map.get("to");
  if (typeof toValue !== "string" || parseAddress(toValue)?.address !== reporter) {
    throw invalidRequest("Invalid envelope");
  }
  // 头校验通过还须与自存哈希一致，防止「同头不同体」伪造。
  if (storedSha256 === null || (await sha256Hex(bytes)) !== storedSha256) {
    throw invalidRequest("Invalid envelope");
  }
  return bytes;
}

export async function handleReport(
  request: Request,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  // 限流 key 与落库统一用 HMAC 派生的举报人哈希，不把明文地址写入 rate_counters；
  // secret 缺失/非法时在限流与任何写库前失败关闭。
  const reporterHash = await reporterAddressHash(env, auth.address);
  // 分钟限流先于解析：非法请求同样消耗配额。
  await enforceRateLimit(
    env,
    "report_sender",
    reporterHash,
    REPORT_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const body = await parseJsonObject(request, REPORT_JSON_BODY_LIMIT_BYTES);
  assertOnlyKeys(body, ["target", "category", "includePlaintext", "plaintext"]);

  const category = body.category;
  if (typeof category !== "string" || !CATEGORIES.has(category)) {
    throw invalidRequest("Invalid category");
  }

  const includePlaintext = body.includePlaintext;
  if (includePlaintext !== undefined && typeof includePlaintext !== "boolean") {
    throw invalidRequest("includePlaintext must be a boolean");
  }
  let plaintext: Uint8Array | null = null;
  if (includePlaintext === true) {
    if (typeof body.plaintext !== "string" || body.plaintext === "") {
      throw invalidRequest("plaintext is required when includePlaintext is true");
    }
    try {
      plaintext = base64UrlDecode(body.plaintext);
    } catch {
      throw invalidRequest("plaintext must be base64url without padding");
    }
    // 上限按解码后字节计。
    if (plaintext.length > REPORT_PLAINTEXT_MAX_BYTES) {
      throw invalidRequest("plaintext is too large");
    }
  } else if (body.plaintext !== undefined) {
    throw invalidRequest("plaintext is only allowed when includePlaintext is true");
  }

  const target = body.target;
  if (target === null || typeof target !== "object" || Array.isArray(target)) {
    throw invalidRequest("target must be an object");
  }
  const targetKeys = Object.keys(target);
  const isMessageTarget =
    targetKeys.includes("messageId") &&
    targetKeys.every(
      (key) => key === "messageId" || key === "sentAt" || key === "envelope",
    );
  const isPeerTarget = targetKeys.length === 1 && targetKeys[0] === "peer";
  if (!isMessageTarget && !isPeerTarget) {
    throw invalidRequest(
      "target must contain messageId (with optional sentAt/envelope) or peer",
    );
  }
  // 明文相关键只允许随 messageId 目标（含显式 false），peer 一律 400。
  if (
    !isMessageTarget &&
    (body.includePlaintext !== undefined || body.plaintext !== undefined)
  ) {
    throw invalidRequest("plaintext options are only allowed with messageId");
  }

  // 有意在校验形状后、查库前扣日配额：限制无效请求的 DB 开销，
  // 并避免 429/404 差异被用于探测。csam 不受日限。
  if (category !== "csam") {
    await enforceRateLimit(
      env,
      "report_sender_day",
      reporterHash,
      REPORT_DAILY_RATE_LIMIT,
      RATE_LIMIT_DAY_WINDOW_MS,
    );
  }

  let reportedAddress: string;
  let messageId: string | null = null;
  let envelope: Uint8Array | null = null;
  if (isMessageTarget) {
    const targetRecord = target as Record<string, unknown>;
    const raw = targetRecord.messageId;
    if (typeof raw !== "string" || raw === "") {
      throw invalidRequest("Invalid message id");
    }
    let idBytes: Uint8Array;
    try {
      idBytes = base64UrlDecode(raw);
    } catch {
      throw invalidRequest("Invalid message id");
    }
    if (idBytes.length !== MESSAGE_ID_BYTES) {
      throw invalidRequest("Invalid message id");
    }
    const canonicalId = base64UrlEncode(idBytes);

    // 客户端可选的 sentAt（ms）：只作交叉校验，不落库、不要求站密文。
    let sentAt: number | undefined;
    const sentAtRaw = targetRecord.sentAt;
    if (sentAtRaw !== undefined) {
      if (
        typeof sentAtRaw !== "number" ||
        !Number.isSafeInteger(sentAtRaw) ||
        sentAtRaw <= 0
      ) {
        throw invalidRequest("Invalid sentAt");
      }
      sentAt = sentAtRaw;
    }

    // 只允许该消息的 recipient 举报；不存在与他人收件箱统一 400，不泄露。
    const row = await env.DB.prepare(
      "SELECT sender, envelope, received_at, envelope_sha256 FROM messages WHERE recipient = ? AND id = ?",
    )
      .bind(auth.address, canonicalId)
      .first<ReportMessageRow>();
    if (row === null) {
      throw invalidRequest("Invalid message id");
    }
    if (
      sentAt !== undefined &&
      Math.abs(sentAt - row.received_at) > SENT_AT_TOLERANCE_MS
    ) {
      throw invalidRequest("sentAt does not match the message");
    }

    // 已 ack 的消息信封信封会被清空：此时必须由客户端提交外层信封并核对头部。
    const stored = new Uint8Array(row.envelope);
    envelope =
      stored.length > 0
        ? stored
        : await parseClientEnvelope(
            targetRecord.envelope,
            idBytes,
            row.sender,
            auth.address,
            row.envelope_sha256,
          );
    reportedAddress = row.sender;
    messageId = canonicalId;
  } else {
    const raw = (target as Record<string, unknown>).peer;
    if (typeof raw !== "string" || raw === "") {
      throw invalidRequest("Invalid peer address");
    }
    const parsed = parseAddress(raw);
    if (parsed === null) {
      throw invalidRequest("Invalid peer address");
    }
    if (parsed.address === auth.address) {
      throw invalidRequest("Cannot report yourself");
    }
    reportedAddress = parsed.address;
  }

  const reportId = crypto.randomUUID();
  const createdAt = Date.now();

  let evidenceKey: string | null = null;
  let envelopeSha256: string | null = null;
  const writtenKeys: string[] = [];
  if (envelope !== null) {
    evidenceKey = `reports/${reportId}`;
    envelopeSha256 = await sha256Hex(envelope);
    await env.MEDIA.put(evidenceKey, envelope);
    writtenKeys.push(evidenceKey);
  }
  if (plaintext !== null) {
    const plaintextKey = `reports/${reportId}/plaintext`;
    await env.MEDIA.put(plaintextKey, plaintext);
    writtenKeys.push(plaintextKey);
  }

  // R2 先写后插：D1 失败时 best-effort 删除刚写的证据，避免孤儿对象。
  // 0015 起只写 reporter_hash，不再落明文地址。
  try {
    await env.DB.prepare(
      `INSERT INTO reports
         (report_id, category, reporter_hash, reported_address,
          message_id, envelope_sha256, contains_plaintext, evidence_key, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        reportId,
        category,
        reporterHash,
        reportedAddress,
        messageId,
        envelopeSha256,
        plaintext === null ? 0 : 1,
        evidenceKey,
        createdAt,
        category === "csam" ? "escalated" : "received",
      )
      .run();
  } catch (error) {
    await Promise.allSettled(writtenKeys.map((key) => env.MEDIA.delete(key)));
    throw error;
  }

  // 自动处置评估（profile-preset §三.4）：失败只记日志，不影响举报落库。
  await evaluateReportEnforcement(env, reportedAddress, category, createdAt);

  return jsonResponse({ reportId, receivedAt: createdAt });
}

/**
 * 清理举报证据孤儿（cron）：删除 `reports/` 前缀下「无对应 `reports` 行且写入
 * 超过 24 小时」的对象。单轮最多扫描 1000 个对象；非法 key 形状一律跳过。
 */
export async function cleanupReportEvidenceOrphans(
  env: Env,
  now: number = Date.now(),
): Promise<void> {
  const cutoff = now - REPORT_ORPHAN_GRACE_MS;
  const candidates: Array<{ key: string; reportId: string }> = [];
  let cursor: string | undefined;
  let scanned = 0;
  while (scanned < REPORT_ORPHAN_MAX_OBJECTS) {
    const page = await env.MEDIA.list({
      prefix: REPORT_EVIDENCE_PREFIX,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const object of page.objects) {
      scanned += 1;
      const match = REPORT_KEY_PATTERN.exec(object.key);
      if (match === null) continue;
      if (object.uploaded.getTime() >= cutoff) continue;
      candidates.push({ key: object.key, reportId: match[1]! });
    }
    if (!page.truncated || page.cursor === undefined) break;
    cursor = page.cursor;
  }
  if (candidates.length === 0) return;

  const known = new Set<string>();
  for (const batch of chunk(
    [...new Set(candidates.map((candidate) => candidate.reportId))],
    REPORT_EVIDENCE_ROW_BATCH,
  )) {
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await env.DB.prepare(
      `SELECT report_id FROM reports WHERE report_id IN (${placeholders})`,
    )
      .bind(...batch)
      .all<{ report_id: string }>();
    for (const row of rows.results) known.add(row.report_id);
  }

  await Promise.allSettled(
    candidates
      .filter((candidate) => !known.has(candidate.reportId))
      .map((candidate) => env.MEDIA.delete(candidate.key)),
  );
}

/**
 * 普通举报保留期清理（cron）：删除 `created_at` 早于 180 天且非 CSAM 的举报行，
 * 同批删对应 `report_access_log` 与 R2 证据对象（信封 + 可选明文）。
 *
 * CSAM 行（`category='csam'` 或 `status='escalated'`）永久保留，等单独处置路径。
 * 证据删除是 best-effort：失败的孤儿对象会被 `cleanupReportEvidenceOrphans`
 * 在 24h 后按「无 reports 行」回收。分批处理，避免单条语句过大。
 */
export async function cleanupExpiredReports(
  env: Env,
  now: number = Date.now(),
): Promise<void> {
  const cutoff = now - REPORT_RETENTION_MS;
  for (;;) {
    const rows = await env.DB.prepare(
      `SELECT report_id, evidence_key, contains_plaintext
         FROM reports
        WHERE created_at < ?
          AND category <> 'csam'
          AND status <> 'escalated'
        LIMIT ?`,
    )
      .bind(cutoff, REPORT_CLEANUP_BATCH)
      .all<{
        report_id: string;
        evidence_key: string | null;
        contains_plaintext: number;
      }>();
    if (rows.results.length === 0) break;

    const keys: string[] = [];
    for (const row of rows.results) {
      if (row.evidence_key !== null) {
        keys.push(row.evidence_key);
        if (row.contains_plaintext === 1) {
          keys.push(`${row.evidence_key}/plaintext`);
        }
      }
    }
    if (keys.length > 0) {
      await Promise.allSettled(keys.map((key) => env.MEDIA.delete(key)));
    }

    const ids = rows.results.map((row) => row.report_id);
    const placeholders = ids.map(() => "?").join(", ");
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM report_access_log WHERE report_id IN (${placeholders})`,
      ).bind(...ids),
      env.DB.prepare(
        `DELETE FROM reports WHERE report_id IN (${placeholders})`,
      ).bind(...ids),
    ]);

    if (rows.results.length < REPORT_CLEANUP_BATCH) break;
  }
}
