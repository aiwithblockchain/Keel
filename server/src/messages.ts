/**
 * `POST /v1/messages`（冻结稿 §1/§3/§3.3，requirements §2.4.3）。
 *
 * S1 只保证 D1 持久化与幂等：202 在单批提交后返回；DO 推送/补发属 S0b。
 *
 * 校验顺序：
 * - token → `envelope.from == token 地址` → 外层 CBOR/尺寸/版本/`kind∈{1,2}`；
 * - `to` 必须是合法 bech32m（全大写接受，统一用规范化小写地址查库/写库/分桶），
 *   非法或发给自已 → 403 通用文案；
 * - 去重查 `(from_addr, id)` 在限流之前：配额耗尽时同 id 重试仍返回原 `serverSeq`；
 * - 限流在收件人存在性检查之前：未注册地址探测也消耗发件人配额；
 * - 收件账号不存在 → 403 通用文案。
 *
 * 单批：`seq_counters` upsert → 按全局唯一 `(sender, id)` insert-select 分配
 * `next_seq` → `changes()=1` 时递增（钳制 ≤ 2^53-1）→ 读回胜者行；重复请求返回同一
 * `serverSeq`/`receivedAt`，同 id 换 `to` → 409 `conflict`。
 *
 * 关系与配额（冻结稿 §3/§2.4.4）：
 * - 被拉黑（任一方向）→ 403 通用文案；解除拉黑后的 24h 冷却只约束被拉黑方
 *   （blocked → blocker）在未建立已接受关系时「再次发起请求」；已接受会话内的
 *   回复不受冷却限制；解除方主动发消息不受限；
 * - 未建立已接受关系 → 该条按「消息请求」处理：只允许 text、密文 ≤ 4 KiB、
 *   每对仅 1 条（SQL 级原子守卫），写入 `requests`（同一批完成，消息进请求队列）；
 *   同对已有待处理请求 → 429 `rate_limited`；
 * - 已接受 → 正常发送；
 * - 窗口配额（新请求 5/天、20/周）走 `rate_counters` 原子 UPSERT；库存类配额
 *   （收件箱 10,000 条 / 256 MiB、每对 100、单收件人待处理 20）先读后插，
 *   并发下可小超限（残余风险已记录）。
 *
 * 媒体消息（kind=2，契约 §6.2.1/§6.2.3）：去重命中后先判会员，再校验 `mediaIds`
 * （存在、owner=from、recipient=to、active 且未过期、未被其它消息认领）；只允许在
 * 已接受关系内发送（pending → 429，否则 403）。认领与消息 INSERT 同批：总数守卫 +
 * `expires_at` 只延不缩；认领数与 id 数不一致时同批守卫报错回滚，保证全认领或全不认领。
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";

import { parseAddress } from "./address";
import type { AccessContext } from "./auth";
import { decodeCbor, type CborMap, type CborValue } from "./cbor-decode";
import {
  FIRST_REQUEST_MAX_CT_BYTES,
  MESSAGE_RECIPIENT_RATE_LIMIT,
  MESSAGE_SENDER_DAILY_RATE_LIMIT,
  MESSAGE_SENDER_RATE_LIMIT,
  PENDING_REQUESTS_PER_RECIPIENT,
  RATE_LIMIT_DAY_WINDOW_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  RATE_LIMIT_WEEK_WINDOW_MS,
  REQUEST_SENDER_DAILY_LIMIT,
  REQUEST_SENDER_WEEKLY_LIMIT,
  messageTtlSeconds,
} from "./config";
import type { Env } from "./config";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import {
  conflict,
  forbidden,
  invalidRequest,
  mailboxFull,
  payloadTooLarge,
  rateLimited,
  unauthorized,
} from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject, MESSAGE_JSON_BODY_LIMIT_BYTES } from "./http";
import {
  MAILBOX_MAX_BYTES,
  MAILBOX_MAX_MESSAGES,
  MAX_PENDING_PER_SENDER,
  MAX_SERVER_SEQ,
} from "./mailbox";
import { enforceRateLimit } from "./ratelimit";
import { enforceOutboundPolicy } from "./enforcement";
import { deliverMailboxEvent } from "./push";
import { deliverGenericPush } from "./push-delivery";
import { requireMediaMembership } from "./media";
import { sha256Hex } from "./tokens";
import {
  evaluateSendGate,
  requestExpiresAt,
  requestInsertStatement,
  requestRollbackStatement,
} from "./relationships";

/** 整个信封 ≤ 64 KiB（requirements §2.4.6 上限表）。 */
export const MAX_ENVELOPE_BYTES = 64 * 1024;

/** 文字密文 ≤ 16 KiB（requirements §2.4.6 上限表）。 */
export const MAX_TEXT_CT_BYTES = 16 * 1024;

const MESSAGE_ID_BYTES = 16;
const NONCE_BYTES = 24;
const EPH_BYTES = 33;
const SUITE_V1 = 1;
const KIND_TEXT = 1;
const KIND_MEDIA = 2;

/** mediaId = 32B base64url（43 字符），与 media_objects 一致。 */
const MEDIA_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MEDIA_ID_BYTES = 32;
/** 单条消息引用的媒体对象上限（core 实际 1–2，留余量）。 */
const MAX_MEDIA_IDS = 8;

/**
 * 冻结稿 §8 的外层头部字段（另有 `ct`）。suite 1 不逐条签名，
 * 出现 `sig` 或其他未知字段一律拒绝。
 */
const ALLOWED_HEADER_KEYS = new Set([
  "v",
  "id",
  "to",
  "ts",
  "eph",
  "from",
  "kind",
  "nonce",
  "suite",
  "ct",
]);

function intField(map: CborMap, key: string): number {
  const value = map.get(key);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalidRequest(`Envelope field ${key} must be a uint`);
  }
  return value;
}

function bytesField(map: CborMap, key: string, limit?: number): Uint8Array {
  const value = map.get(key);
  if (!(value instanceof Uint8Array)) {
    throw invalidRequest(`Envelope field ${key} must be a byte string`);
  }
  if (limit !== undefined && value.length > limit) {
    throw payloadTooLarge();
  }
  return value;
}

function textField(map: CborMap, key: string): string {
  const value = map.get(key);
  if (typeof value !== "string") {
    throw invalidRequest(`Envelope field ${key} must be a text string`);
  }
  return value;
}

/** 33B 压缩公钥：前缀 0x02/0x03 且必须是曲线上合法点。 */
function isCurvePoint(bytes: Uint8Array): boolean {
  if (bytes.length !== EPH_BYTES) return false;
  if (bytes[0] !== 0x02 && bytes[0] !== 0x03) return false;
  try {
    secp256k1.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

interface EnvelopeHeader {
  id: string;
  to: string;
  kind: number;
  ctBytes: number;
  envelopeBytes: number;
}

function parseEnvelope(envelopeB64: string, from: string): EnvelopeHeader {
  let envelopeBytes: Uint8Array;
  try {
    envelopeBytes = base64UrlDecode(envelopeB64);
  } catch {
    throw invalidRequest("envelope must be base64url without padding");
  }
  if (envelopeBytes.length > MAX_ENVELOPE_BYTES) {
    throw payloadTooLarge();
  }

  let decoded: CborValue;
  try {
    decoded = decodeCbor(envelopeBytes);
  } catch {
    throw invalidRequest("envelope must be valid CBOR");
  }
  if (!(decoded instanceof Map)) {
    throw invalidRequest("envelope must be a CBOR map");
  }
  const map = decoded as CborMap;

  for (const key of map.keys()) {
    if (key === "sig") {
      throw invalidRequest("Envelope sig is not allowed for suite 1");
    }
    if (!ALLOWED_HEADER_KEYS.has(key)) {
      throw invalidRequest(`Unknown envelope field: ${key}`);
    }
  }

  if (intField(map, "v") !== 1) {
    throw invalidRequest("Unsupported envelope version");
  }
  if (intField(map, "suite") !== SUITE_V1) {
    throw invalidRequest("Unsupported envelope suite");
  }

  const kind = intField(map, "kind");
  if (kind !== KIND_TEXT && kind !== KIND_MEDIA) {
    throw invalidRequest("Unsupported kind");
  }

  if (textField(map, "from") !== from) {
    throw invalidRequest("envelope.from must match the authenticated address");
  }
  const rawTo = textField(map, "to");
  const parsedTo = parseAddress(rawTo);
  // 非法地址与发送给自己都按关系类拒绝处理：403 通用文案，不区分原因。
  if (parsedTo === null) {
    throw forbidden();
  }
  // 全大写可接受，但查库/写库/限流分桶一律用规范化小写地址。
  const to = parsedTo.address;
  if (to === from) {
    throw forbidden();
  }

  const idBytes = bytesField(map, "id");
  if (idBytes.length !== MESSAGE_ID_BYTES) {
    throw invalidRequest("Envelope id must be 16 bytes");
  }
  if (bytesField(map, "nonce").length !== NONCE_BYTES) {
    throw invalidRequest("Envelope nonce must be 24 bytes");
  }
  const eph = bytesField(map, "eph");
  if (!isCurvePoint(eph)) {
    throw invalidRequest("Envelope eph must be a valid compressed secp256k1 point");
  }
  intField(map, "ts"); // 客户端时间只作展示，服务端不信任。
  // kind=1 的 ct 单独限 16 KiB；kind=2 只受信封总长 64 KiB 约束（不解析密文）。
  const ct = bytesField(
    map,
    "ct",
    kind === KIND_TEXT ? MAX_TEXT_CT_BYTES : undefined,
  );

  return {
    id: base64UrlEncode(idBytes),
    to,
    kind,
    ctBytes: ct.length,
    envelopeBytes: envelopeBytes.length,
  };
}

interface InsertedRow {
  recipient: string;
  server_seq: number;
  received_at: number;
}

export interface MessageInsert {
  sender: string;
  recipient: string;
  id: string;
  receivedAt: number;
  expireAt: number;
  kind: number;
  size: number;
  envelope: Uint8Array;
  /** 外层信封原始字节 sha256（小写 hex）；缺省时落 NULL（仅测试直调可能省略）。 */
  envelopeSha256?: string;
  /** 未建立已接受关系时走请求路径，批内额外守卫冷却与请求唯一性。 */
  requestPath: boolean;
  now: number;
}

/**
 * 消息插入（含 SQL 级关系守卫）。
 *
 * 门禁是批前读；为避免「块提交后入批的发送仍落库」，插入语句本身复查：
 * - 任一方向 active block → 0 行；
 * - 请求路径：解除冷却中、已有待处理请求、已有已接受关系 → 0 行。
 *
 * `changes()` 由调用方用于决定 403/500 与计数器递增。
 */
export function messageInsertStatement(
  env: Env,
  input: MessageInsert,
): D1PreparedStatement {
  const conditions = [
    `EXISTS (SELECT 1 FROM accounts WHERE address = ?)`,
    `NOT EXISTS (
       SELECT 1 FROM deletion_jobs
        WHERE address = ? AND status IN ('pending', 'running')
     )`,
    `EXISTS (SELECT 1 FROM accounts WHERE address = ?)`,
    `NOT EXISTS (
       SELECT 1 FROM deletion_jobs
        WHERE address = ? AND status IN ('pending', 'running')
     )`,
    `NOT EXISTS (
       SELECT 1 FROM blocks b
        WHERE ((b.blocker = ? AND b.blocked = ?) OR (b.blocker = ? AND b.blocked = ?))
          AND b.unblocked_at IS NULL
     )`,
  ];
  const guards: Array<string | number> = [
    input.sender,
    input.sender,
    input.recipient,
    input.recipient,
    input.sender,
    input.recipient,
    input.recipient,
    input.sender,
  ];

  if (input.requestPath) {
    conditions.push(
      `NOT EXISTS (
         SELECT 1 FROM blocks b
          WHERE b.blocker = ? AND b.blocked = ?
            AND b.unblocked_at IS NOT NULL AND b.cooldown_until > ?
       )`,
    );
    // 冷却只约束「被拉黑/被拒绝方」：blocker = 收件人、blocked = 发件人。
    guards.push(input.recipient, input.sender, input.now);

    conditions.push(
      `NOT EXISTS (
         SELECT 1 FROM requests r
          WHERE ((r.from_address = ? AND r.to_address = ?) OR (r.from_address = ? AND r.to_address = ?))
            AND r.state = 'requested' AND r.expires_at > ?
       )`,
    );
    guards.push(
      input.sender,
      input.recipient,
      input.recipient,
      input.sender,
      input.now,
    );

    conditions.push(
      `NOT EXISTS (
         SELECT 1 FROM requests r
          WHERE ((r.from_address = ? AND r.to_address = ?) OR (r.from_address = ? AND r.to_address = ?))
            AND r.state = 'accepted'
       )`,
    );
    guards.push(input.sender, input.recipient, input.recipient, input.sender);
  }

  return env.DB.prepare(
    `INSERT INTO messages
       (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope, envelope_sha256)
     SELECT ?, ?, ?, c.next_seq, ?, ?, ?, ?, ?, ?
       FROM seq_counters c
      WHERE c.address = ? AND c.next_seq <= ?
        AND ${conditions.join(" AND ")}
     ON CONFLICT(sender, id) DO NOTHING`,
  ).bind(
    input.sender,
    input.id,
    input.recipient,
    input.receivedAt,
    input.expireAt,
    input.kind,
    input.size,
    input.envelope,
    input.envelopeSha256 ?? null,
    input.recipient,
    MAX_SERVER_SEQ,
    ...guards,
  );
}

async function assertMessageWriteAllowed(
  env: Env,
  sender: string,
  recipient: string,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM accounts WHERE address = ?) AS sender_exists,
            EXISTS (SELECT 1 FROM accounts WHERE address = ?) AS recipient_exists,
            EXISTS (
              SELECT 1 FROM deletion_jobs
               WHERE address IN (?, ?) AND status IN ('pending', 'running')
            ) AS deleting`,
  )
    .bind(sender, recipient, sender, recipient)
    .first<{ sender_exists: number; recipient_exists: number; deleting: number }>();
  if (
    (row?.sender_exists ?? 0) !== 1 ||
    (row?.recipient_exists ?? 0) !== 1 ||
    (row?.deleting ?? 0) !== 0
  ) {
    throw unauthorized();
  }
}

async function hasActiveBlock(
  env: Env,
  sender: string,
  recipient: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM blocks
      WHERE ((blocker = ? AND blocked = ?) OR (blocker = ? AND blocked = ?))
        AND unblocked_at IS NULL
      LIMIT 1`,
  )
    .bind(sender, recipient, recipient, sender)
    .first<{ found: number }>();
  return row !== null;
}

async function hasCooldown(
  env: Env,
  sender: string,
  recipient: string,
  now: number,
): Promise<boolean> {
  // 冷却是非对称的：只有被拉黑方（sender）在解除后 24h 内被限制向解除方发起请求。
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM blocks
      WHERE blocker = ? AND blocked = ?
        AND unblocked_at IS NOT NULL AND cooldown_until > ?
      LIMIT 1`,
  )
    .bind(recipient, sender, now)
    .first<{ found: number }>();
  return row !== null;
}

async function pairAccepted(
  env: Env,
  sender: string,
  recipient: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM requests
      WHERE ((from_address = ? AND to_address = ?) OR (from_address = ? AND to_address = ?))
        AND state = 'accepted'
      LIMIT 1`,
  )
    .bind(sender, recipient, recipient, sender)
    .first<{ found: number }>();
  return row !== null;
}

async function pairHasPendingRequest(
  env: Env,
  sender: string,
  recipient: string,
  now: number,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM requests
      WHERE ((from_address = ? AND to_address = ?) OR (from_address = ? AND to_address = ?))
        AND state = 'requested' AND expires_at > ?
      LIMIT 1`,
  )
    .bind(sender, recipient, recipient, sender, now)
    .first<{ found: number }>();
  return row !== null;
}

/** mediaId 校验/认领的每语句 id 上限（D1 绑定约 100）。 */
const MEDIA_VALIDATE_BATCH_SIZE = 90;
const MEDIA_CLAIM_BATCH_SIZE = 40;

function chunkIds(ids: readonly string[], size: number): string[][] {
  const out: string[][] = [];
  for (let index = 0; index < ids.length; index += size) {
    out.push(ids.slice(index, index + size));
  }
  return out;
}

/** body.mediaIds 形状：非空、全字符串、不重复、合法 mediaId；否则 400。 */
function parseMediaIdsField(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalidRequest("mediaIds must be a non-empty array");
  }
  // 长度上限先于任何 D1 查询，避免超大数组打爆校验批量。
  if (raw.length > MAX_MEDIA_IDS) {
    throw invalidRequest("Too many media ids");
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || !MEDIA_ID_PATTERN.test(value)) {
      throw invalidRequest("Invalid media id");
    }
    let bytes: Uint8Array;
    try {
      bytes = base64UrlDecode(value);
    } catch {
      throw invalidRequest("Invalid media id");
    }
    if (bytes.length !== MEDIA_ID_BYTES) {
      throw invalidRequest("Invalid media id");
    }
    if (seen.has(value)) {
      throw invalidRequest("Duplicate media id");
    }
    seen.add(value);
    ids.push(value);
  }
  return ids;
}

interface ClaimableMediaRow {
  media_id: string;
  owner: string;
  recipient: string;
  state: string;
  expires_at: number;
  message_id: string | null;
}

/**
 * mediaIds 校验（契约 §6.2.3）：每项必须存在、`owner=from`、`recipient=to`、
 * `state='active'`、读时未过期、未被认领。
 *
 * 不存在/归属不符/过期/ack 一律 400（不区分原因，避免探测）；已被其它消息
 * 认领 → 409。判定顺序：归属 → 状态/过期 → 认领，避免对他人对象泄露认领状态。
 */
async function validateMediaIds(
  env: Env,
  from: string,
  to: string,
  mediaIds: readonly string[],
  now: number,
): Promise<void> {
  const found = new Map<string, ClaimableMediaRow>();
  for (const batch of chunkIds(mediaIds, MEDIA_VALIDATE_BATCH_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await env.DB.prepare(
      `SELECT media_id, owner, recipient, state, expires_at, message_id
         FROM media_objects WHERE media_id IN (${placeholders})`,
    )
      .bind(...batch)
      .all<ClaimableMediaRow>();
    for (const row of rows.results) {
      found.set(row.media_id, row);
    }
  }
  for (const mediaId of mediaIds) {
    const row = found.get(mediaId);
    if (row === undefined) throw invalidRequest("Invalid media id");
    if (row.owner !== from || row.recipient !== to) {
      throw invalidRequest("Invalid media id");
    }
    if (row.state !== "active" || row.expires_at <= now) {
      throw invalidRequest("Invalid media id");
    }
    if (row.message_id !== null) {
      throw conflict("Media already attached to another message");
    }
  }
}

interface MediaClaim {
  messageId: string;
  sender: string;
  recipient: string;
  receivedAt: number;
  expiresAt: number;
  mediaIds: readonly string[];
}

/**
 * 媒体认领语句：与消息 INSERT 同一批执行，认领成功才提交。
 *
 * - 自计数守卫：同批 WHERE 里再数一遍全部可认领行，数量不等则本语句 0 行，
 *   避免竞态下部分认领；
 * - `EXISTS(messages …sender/id/received_at)` 守卫：消息 INSERT 未成功（并发重复 id）
 *   时本批认领全部 0 行，不会把对象挂到不存在的消息上；
 * - `expires_at` 只延不缩：重锚为 `receivedAt + TTL`，已有更晚值保持不变。
 */
function mediaClaimStatements(
  env: Env,
  claim: MediaClaim,
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  for (const batch of chunkIds(claim.mediaIds, MEDIA_CLAIM_BATCH_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    statements.push(
      env.DB.prepare(
        `UPDATE media_objects
            SET message_id = ?,
                expires_at = CASE WHEN expires_at < ? THEN ? ELSE expires_at END
          WHERE media_id IN (${placeholders})
            AND owner = ? AND recipient = ? AND state = 'active' AND message_id IS NULL
            AND (SELECT COUNT(*) FROM media_objects
                  WHERE media_id IN (${placeholders})
                    AND owner = ? AND recipient = ? AND state = 'active'
                    AND message_id IS NULL) = ?
            AND EXISTS (
              SELECT 1 FROM messages m
               WHERE m.sender = ? AND m.id = ? AND m.received_at = ?
            )
            AND EXISTS (
              SELECT 1 FROM accounts a WHERE a.address = media_objects.owner
            )
            AND EXISTS (
              SELECT 1 FROM accounts a WHERE a.address = media_objects.recipient
            )
            AND NOT EXISTS (
              SELECT 1 FROM deletion_jobs d
               WHERE d.status IN ('pending', 'running')
                 AND d.address IN (media_objects.owner, media_objects.recipient)
            )`,
      ).bind(
        claim.messageId,
        claim.expiresAt,
        claim.expiresAt,
        ...batch,
        claim.sender,
        claim.recipient,
        ...batch,
        claim.sender,
        claim.recipient,
        batch.length,
        claim.sender,
        claim.messageId,
        claim.receivedAt,
      ),
    );
  }
  // 同批守卫：消息已插入但认领数不等于 mediaIds 数量时，故意写一个违反
  // state CHECK 的值让本语句报错，使整个 D1 batch 回滚——保证「要么全认领，
  // 要么全不认领」。消息 INSERT 未成功（并发重复 id）时 EXISTS 为假，守卫不触发。
  // 计数只统计 active 行：同 id 复用/过期保留行携带旧 message_id，不应触发回滚。
  statements.push(
    env.DB.prepare(
      `UPDATE media_objects SET state = 'claim_guard_failed'
        WHERE EXISTS (
                SELECT 1 FROM messages m
                 WHERE m.sender = ? AND m.id = ? AND m.received_at = ?
              )
          AND (SELECT COUNT(*) FROM media_objects
                WHERE message_id = ? AND owner = ? AND state = 'active') <> ?
          AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
          AND NOT EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address = ? AND status IN ('pending', 'running')
              )
          AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
          AND NOT EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address = ? AND status IN ('pending', 'running')
              )`,
    ).bind(
      claim.sender,
      claim.messageId,
      claim.receivedAt,
      claim.messageId,
      claim.sender,
      claim.mediaIds.length,
      claim.sender,
      claim.sender,
      claim.recipient,
      claim.recipient,
    ),
  );
  return statements;
}

export async function handleSendMessage(
  request: Request,
  env: Env,
  auth: AccessContext,
  ctx?: ExecutionContext,
): Promise<Response> {
  const body = await parseJsonObject(request, MESSAGE_JSON_BODY_LIMIT_BYTES);
  assertOnlyKeys(body, ["envelope", "mediaIds"]);
  const envelopeB64 = body.envelope;
  if (typeof envelopeB64 !== "string" || envelopeB64 === "") {
    throw invalidRequest("envelope is required (base64url CBOR)");
  }

  const header = parseEnvelope(envelopeB64, auth.address);
  const mediaMessage = header.kind === KIND_MEDIA;
  // 契约 §6.2.3：mediaIds 只在 kind=2 出现；text 请求携带即 400。
  if (!mediaMessage && body.mediaIds !== undefined) {
    throw invalidRequest("mediaIds is only allowed for kind=2 (media)");
  }
  const now = Date.now();

  // 去重先于限流：配额耗尽时，同一 id 的重试仍返回首次结果。
  // 过期行视为不存在；已过期的消息请求同样视为不存在，重试按新消息处理。
  const existing = await env.DB.prepare(
    `SELECT m.recipient, m.server_seq, m.received_at
       FROM messages m
      WHERE m.sender = ? AND m.id = ? AND m.expire_at > ?
        AND NOT EXISTS (
          SELECT 1 FROM requests r
           WHERE r.from_address = m.sender AND r.to_address = m.recipient
             AND r.message_id = m.id AND r.state = 'requested'
             AND r.expires_at <= ?
        )`,
  )
    .bind(auth.address, header.id, now, now)
    .first<InsertedRow>();
  if (existing !== null) {
    if (existing.recipient !== header.to) {
      throw conflict("Message id already used for another recipient");
    }
    return jsonResponse(
      {
        id: header.id,
        serverSeq: existing.server_seq,
        receivedAt: existing.received_at,
      },
      202,
    );
  }

  // 契约 §6.2.3：kind=2 先判会员（先于 mediaIds 与关系/拉黑），再校验 mediaIds。
  // 重试命中上面的 (from,id) 去重时直接 202，不重复校验/认领/重锚。
  // 举报自动处置（profile-preset §三.4）：只拦外发；读取失败 fail-open。
  await enforceOutboundPolicy(env, auth.address, now);
  let mediaIds: string[] = [];
  if (mediaMessage) {
    await requireMediaMembership(env, auth.address, auth.platform, now);
    mediaIds = parseMediaIdsField(body.mediaIds);
    await validateMediaIds(env, auth.address, header.to, mediaIds, now);
  }

  // 发件人维度限流先于存在性检查：未注册地址探测也消耗发件人配额，
  // 避免绕过目录的 60 次/小时。
  await enforceRateLimit(
    env,
    "msg_send_sender",
    auth.address,
    MESSAGE_SENDER_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );
  await enforceRateLimit(
    env,
    "msg_send_sender_day",
    auth.address,
    MESSAGE_SENDER_DAILY_RATE_LIMIT,
    RATE_LIMIT_DAY_WINDOW_MS,
  );

  // 冻结稿 §1：关系与存在性失败一律 403 通用文案，不区分原因。
  const recipient = await env.DB.prepare(
    "SELECT 1 AS found FROM accounts WHERE address = ?",
  )
    .bind(header.to)
    .first<{ found: number }>();
  if (recipient === null) {
    // 未注册地址不写收件人维度计数，避免无效 key 泛滥；发件人配额已计入。
    throw forbidden();
  }

  // 收件箱入站限流只对存在的账号分桶。
  await enforceRateLimit(
    env,
    "msg_send_recipient",
    header.to,
    MESSAGE_RECIPIENT_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  // 关系门禁（冻结稿 §2.4.4）：拉黑（任一方向）→ 403；解除拉黑后的 24h 冷却只约束
  // 被拉黑方在未接受关系下「再次发起请求」，已接受会话内的回复不受冷却限制。
  const gate = await evaluateSendGate(env, auth.address, header.to, now);
  const requestPath = !gate.accepted;
  if (gate.blocked || (gate.cooldown && requestPath)) {
    throw forbidden();
  }
  if (requestPath) {
    // 媒体只能在已接受会话发送（契约 §6.2.3）：已有 pending → 429，否则通用 403。
    if (mediaMessage) {
      if (gate.pendingOutbound || gate.pendingInbound) {
        throw rateLimited(60_000);
      }
      throw forbidden();
    }
    // 首条陌生请求：只允许 text、密文 ≤ 4 KiB、每对 1 条。
    if (header.ctBytes > FIRST_REQUEST_MAX_CT_BYTES) {
      throw forbidden();
    }
    if (gate.pendingOutbound || gate.pendingInbound) {
      // 未接受且已有待处理请求：第二条请求按限流处理（冻结码 rate_limited）。
      throw rateLimited(60_000);
    }
    // 新请求配额（冻结稿 §3.2）：全局发件人 5 条/天、20 条/周。
    await enforceRateLimit(
      env,
      "msg_request_sender_day",
      auth.address,
      REQUEST_SENDER_DAILY_LIMIT,
      RATE_LIMIT_DAY_WINDOW_MS,
    );
    await enforceRateLimit(
      env,
      "msg_request_sender_week",
      auth.address,
      REQUEST_SENDER_WEEKLY_LIMIT,
      RATE_LIMIT_WEEK_WINDOW_MS,
    );
    // 单收件人待处理请求上限 20（先读后插，并发下可能小超限，残余风险已记录）。
    const pendingRequests = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM requests
        WHERE to_address = ? AND state = 'requested' AND expires_at > ?`,
    )
      .bind(header.to, now)
      .first<{ count: number }>();
    if ((pendingRequests?.count ?? 0) >= PENDING_REQUESTS_PER_RECIPIENT) {
      throw rateLimited(60_000);
    }
  }

  // 收件箱与单对配额（冻结稿 §3：满 → 429 mailbox_full，Retry-After ≥ 60s）。
  const inbox = await env.DB.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
       FROM messages
      WHERE recipient = ? AND acked_at IS NULL AND expire_at > ?`,
  )
    .bind(header.to, now)
    .first<{ count: number; bytes: number }>();
  if (
    (inbox?.count ?? 0) >= MAILBOX_MAX_MESSAGES ||
    (inbox?.bytes ?? 0) + header.envelopeBytes > MAILBOX_MAX_BYTES
  ) {
    throw mailboxFull();
  }
  const pairPending = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM messages
      WHERE recipient = ? AND sender = ? AND acked_at IS NULL AND expire_at > ?`,
  )
    .bind(header.to, auth.address, now)
    .first<{ count: number }>();
  if ((pairPending?.count ?? 0) >= MAX_PENDING_PER_SENDER) {
    throw mailboxFull();
  }

  // serverSeq 上限在插入前判定：超过 2^53-1 直接失败关闭，不靠唯一索引冲突。
  const counter = await env.DB.prepare(
    "SELECT next_seq FROM seq_counters WHERE address = ?",
  )
    .bind(header.to)
    .first<{ next_seq: number }>();
  if (counter !== null && counter.next_seq > MAX_SERVER_SEQ) {
    throw new Error("serverSeq exhausted for recipient");
  }

  const receivedAt = now;
  const expireAtMs = receivedAt + messageTtlSeconds(env) * 1000;
  const envelopeBytes = base64UrlDecode(envelopeB64);
  const envelopeSha256 = await sha256Hex(envelopeBytes);

  const statements: D1PreparedStatement[] = [
    // id 复用（旧消息已过期/已删）：清掉旧账本行，避免新消息继承 expired/delivered。
    // 只在同 (sender,id) 无未过期消息行时删除，避免并发胜者的回执被败者误删。
    env.DB.prepare(
      `DELETE FROM message_receipts
        WHERE sender = ? AND id = ?
          AND NOT EXISTS (
            SELECT 1 FROM messages
             WHERE sender = ? AND id = ? AND expire_at > ?
          )
          AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
          AND NOT EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address = ? AND status IN ('pending', 'running')
              )`,
    ).bind(
      auth.address,
      header.id,
      auth.address,
      header.id,
      now,
      auth.address,
      auth.address,
    ),
    env.DB.prepare(
      `DELETE FROM messages
        WHERE sender = ? AND id = ? AND expire_at <= ?
          AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
          AND NOT EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address = ? AND status IN ('pending', 'running')
              )`,
    ).bind(auth.address, header.id, now, auth.address, auth.address),
    env.DB.prepare(
      `INSERT INTO seq_counters (address, next_seq)
       SELECT ?, 1
        WHERE EXISTS (SELECT 1 FROM accounts WHERE address = ?)
          AND NOT EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address = ? AND status IN ('pending', 'running')
              )
          AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
          AND NOT EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address = ? AND status IN ('pending', 'running')
              )
       ON CONFLICT(address) DO NOTHING`,
    ).bind(
      header.to,
      auth.address,
      auth.address,
      header.to,
      header.to,
    ),
    messageInsertStatement(env, {
      sender: auth.address,
      recipient: header.to,
      id: header.id,
      receivedAt,
      expireAt: expireAtMs,
      kind: header.kind,
      size: header.envelopeBytes,
      envelope: envelopeBytes,
      envelopeSha256,
      requestPath,
      now,
    }),
    env.DB.prepare(
      `UPDATE seq_counters SET next_seq = next_seq + 1
       WHERE address = ? AND changes() = 1
         AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
         AND NOT EXISTS (
               SELECT 1 FROM deletion_jobs
                WHERE address = ? AND status IN ('pending', 'running')
             )
         AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
         AND NOT EXISTS (
               SELECT 1 FROM deletion_jobs
                WHERE address = ? AND status IN ('pending', 'running')
             )`,
    ).bind(
      header.to,
      auth.address,
      auth.address,
      header.to,
      header.to,
    ),
  ];
  const insertIndex = 3;

  if (requestPath) {
    statements.push(
      requestInsertStatement(
        env,
        auth.address,
        header.to,
        header.id,
        now,
        requestExpiresAt(env, now),
      ),
      requestRollbackStatement(env, auth.address, header.to, header.id),
    );
  }

  let claimStart = -1;
  let claimCount = 0;
  if (mediaMessage) {
    claimStart = statements.length;
    const claims = mediaClaimStatements(env, {
      messageId: header.id,
      sender: auth.address,
      recipient: header.to,
      receivedAt,
      expiresAt: expireAtMs,
      mediaIds,
    });
    statements.push(...claims);
    claimCount = claims.length;
  }

  const selectIndex = statements.length;
  statements.push(
    env.DB.prepare(
      "SELECT recipient, server_seq, received_at FROM messages WHERE sender = ? AND id = ?",
    ).bind(auth.address, header.id),
  );

  const results = await env.DB.batch(statements);

  const insertChanges = results[insertIndex]?.meta.changes ?? 0;
  if (insertChanges === 0) {
    await assertMessageWriteAllowed(env, auth.address, header.to);
  }
  const sumClaimChanges = (batchResults: D1Result[]): number => {
    let sum = 0;
    for (let index = claimStart; index < claimStart + claimCount; index += 1) {
      sum += batchResults[index]?.meta.changes ?? 0;
    }
    return sum;
  };
  let claimChanges = claimCount > 0 ? sumClaimChanges(results) : 0;
  // 只有真正插入成功的那一条才推送：并发同 id 的败方即使读到胜者行也不再唤醒 DO。
  let inserted = insertChanges === 1;
  let row = results[selectIndex]?.results?.[0] as InsertedRow | undefined;
  if (row === undefined) {
    // 守卫 0 行不代表这条不存在：先重读 (from,id)——并发同 id 已落库时，
    // 即使此刻已有 block/pending，也必须返回 202/409，不能判成 403/429。
    const reread = await env.DB.prepare(
      "SELECT recipient, server_seq, received_at FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(auth.address, header.id)
      .first<InsertedRow>();

    if (reread !== null) {
      row = reread;
    } else {
      // 拉黑优先：同一对同时被拉黑且有待处理请求时一律 403。
      if (await hasActiveBlock(env, auth.address, header.to)) {
        throw forbidden();
      }
      if (requestPath && (await hasCooldown(env, auth.address, header.to, now))) {
        throw forbidden();
      }
      if (requestPath) {
        if (await pairAccepted(env, auth.address, header.to)) {
          // 并发 accept 撞上在途首条请求：按关系类 403。
          throw forbidden();
        }
        if (await pairHasPendingRequest(env, auth.address, header.to, now)) {
          // 未接受且已有待处理请求：第二条请求按限流处理。
          throw rateLimited(60_000);
        }
      }
      // seq 越界（并发下预检可能已过期）：只有这种情况才是 500。
      if (insertChanges === 0) {
        const after = await env.DB.prepare(
          "SELECT next_seq FROM seq_counters WHERE address = ?",
        )
          .bind(header.to)
          .first<{ next_seq: number }>();
        if (after !== null && after.next_seq > MAX_SERVER_SEQ) {
          throw new Error("serverSeq exhausted for recipient");
        }
      }
      // 都未命中：重试一次，仍失败则 500 失败关闭。
      const retried = await env.DB.batch(statements);
      const retriedInsertChanges = retried[insertIndex]?.meta.changes ?? 0;
      if (retriedInsertChanges === 0) {
        await assertMessageWriteAllowed(env, auth.address, header.to);
      }
      inserted = retriedInsertChanges === 1;
      claimChanges = claimCount > 0 ? sumClaimChanges(retried) : 0;
      row = retried[selectIndex]?.results?.[0] as InsertedRow | undefined;
      if (row === undefined) {
        throw new Error("message insert produced no row");
      }
    }
  }
  if (row.recipient !== header.to) {
    throw conflict("Message id already used for another recipient");
  }

  // 媒体认领必须与消息插入一致：要么全部认领，要么全部不认领；不一致失败关闭。
  if (mediaMessage && inserted && claimChanges !== mediaIds.length) {
    throw new Error("media claim incomplete");
  }

  if (requestPath) {
    const recorded = await env.DB.prepare(
      "SELECT message_id FROM requests WHERE from_address = ? AND to_address = ?",
    )
      .bind(auth.address, header.to)
      .first<{ message_id: string }>();
    if (recorded?.message_id !== header.id) {
      // 并发抢同一对时只保留一条请求；本请求消息已被回滚。
      throw forbidden();
    }
  }

  // S1 best-effort 唤醒：仅首次插入成功时推送一次；D1 已提交，DO 失败不回滚。
  if (inserted) {
    await deliverMailboxEvent(env.MAILBOX, header.to, {
      id: header.id,
      serverSeq: row.server_seq,
      receivedAt: row.received_at,
      request: requestPath,
      sender: auth.address,
      to: header.to,
      envelope: envelopeB64,
    });
  }

  // D31 通用推送：仅首次插入且 D1 已提交后 best-effort 触发，不影响 202。
  if (inserted) {
    const delivery = deliverGenericPush(env, header.to, { messageId: header.id });
    if (ctx !== undefined) ctx.waitUntil(delivery);
    else void delivery;
  }

  return jsonResponse(
    {
      id: header.id,
      serverSeq: row.server_seq,
      receivedAt: row.received_at,
    },
    202,
  );
}
