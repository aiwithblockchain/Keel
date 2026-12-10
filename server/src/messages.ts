/**
 * `POST /v1/messages`（冻结稿 §1/§3/§3.3，requirements §2.4.3）。
 *
 * S1 只保证 D1 持久化与幂等：202 在单批提交后返回；DO 推送/补发属 S0b。
 *
 * 校验顺序：
 * - token → `envelope.from == token 地址` → 外层 CBOR/尺寸/版本/`kind=1`；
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
 *   （blocked → blocker），解除方主动发消息不受限；
 * - 未建立已接受关系 → 该条按「消息请求」处理：只允许 text、密文 ≤ 4 KiB、
 *   每对仅 1 条（SQL 级原子守卫），写入 `requests`（同一批完成，消息进请求队列）；
 *   同对已有待处理请求 → 429 `rate_limited`；
 * - 已接受 → 正常发送；
 * - 窗口配额（新请求 5/天、20/周）走 `rate_counters` 原子 UPSERT；库存类配额
 *   （收件箱 10,000 条 / 256 MiB、每对 100、单收件人待处理 20）先读后插，
 *   并发下可小超限（残余风险已记录）。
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
} from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject, MESSAGE_JSON_BODY_LIMIT_BYTES } from "./http";
import {
  MAILBOX_MAX_BYTES,
  MAILBOX_MAX_MESSAGES,
  MAX_PENDING_PER_SENDER,
  MAX_SERVER_SEQ,
} from "./mailbox";
import { enforceRateLimit } from "./ratelimit";
import { deliverMailboxEvent } from "./push";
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
  if (kind !== KIND_TEXT) {
    // 媒体（kind=2）在 S6；请求首条限制随 requests 路由实现。
    throw invalidRequest("Only kind=1 (text) is supported");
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
  const ct = bytesField(map, "ct", MAX_TEXT_CT_BYTES);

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
    `NOT EXISTS (
       SELECT 1 FROM blocks b
        WHERE ((b.blocker = ? AND b.blocked = ?) OR (b.blocker = ? AND b.blocked = ?))
          AND b.unblocked_at IS NULL
     )`,
  ];
  const guards: Array<string | number> = [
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
       (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
     SELECT ?, ?, ?, c.next_seq, ?, ?, ?, ?, ?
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
    input.recipient,
    MAX_SERVER_SEQ,
    ...guards,
  );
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

export async function handleSendMessage(
  request: Request,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const body = await parseJsonObject(request, MESSAGE_JSON_BODY_LIMIT_BYTES);
  assertOnlyKeys(body, ["envelope"]);
  const envelopeB64 = body.envelope;
  if (typeof envelopeB64 !== "string" || envelopeB64 === "") {
    throw invalidRequest("envelope is required (base64url CBOR)");
  }

  const header = parseEnvelope(envelopeB64, auth.address);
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

  // 关系门禁（冻结稿 §2.4.4）：拉黑/冷却 → 403；未接受关系按「消息请求」处理。
  const gate = await evaluateSendGate(env, auth.address, header.to, now);
  if (gate.blocked || gate.cooldown) {
    throw forbidden();
  }
  const requestPath = !gate.accepted;
  if (requestPath) {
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

  const statements: D1PreparedStatement[] = [
    // id 复用（旧消息已过期/已删）：清掉旧账本行，避免新消息继承 expired/delivered。
    // 只在同 (sender,id) 无未过期消息行时删除，避免并发胜者的回执被败者误删。
    env.DB.prepare(
      `DELETE FROM message_receipts
        WHERE sender = ? AND id = ?
          AND NOT EXISTS (
            SELECT 1 FROM messages
             WHERE sender = ? AND id = ? AND expire_at > ?
          )`,
    ).bind(auth.address, header.id, auth.address, header.id, now),
    env.DB.prepare(
      "DELETE FROM messages WHERE sender = ? AND id = ? AND expire_at <= ?",
    ).bind(auth.address, header.id, now),
    env.DB.prepare(
      `INSERT INTO seq_counters (address, next_seq) VALUES (?, 1)
       ON CONFLICT(address) DO NOTHING`,
    ).bind(header.to),
    messageInsertStatement(env, {
      sender: auth.address,
      recipient: header.to,
      id: header.id,
      receivedAt,
      expireAt: expireAtMs,
      kind: header.kind,
      size: header.envelopeBytes,
      envelope: envelopeBytes,
      requestPath,
      now,
    }),
    env.DB.prepare(
      `UPDATE seq_counters SET next_seq = next_seq + 1
       WHERE address = ? AND changes() = 1`,
    ).bind(header.to),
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

  const selectIndex = statements.length;
  statements.push(
    env.DB.prepare(
      "SELECT recipient, server_seq, received_at FROM messages WHERE sender = ? AND id = ?",
    ).bind(auth.address, header.id),
  );

  const results = await env.DB.batch(statements);

  const insertChanges = results[insertIndex]?.meta.changes ?? 0;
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
      inserted = (retried[insertIndex]?.meta.changes ?? 0) === 1;
      row = retried[selectIndex]?.results?.[0] as InsertedRow | undefined;
      if (row === undefined) {
        throw new Error("message insert produced no row");
      }
    }
  }
  if (row.recipient !== header.to) {
    throw conflict("Message id already used for another recipient");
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

  return jsonResponse(
    {
      id: header.id,
      serverSeq: row.server_seq,
      receivedAt: row.received_at,
    },
    202,
  );
}
