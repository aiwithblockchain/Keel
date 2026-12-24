/**
 * 消息请求与拉黑（v13 重设计，2026-12-24）。
 *
 * 权威状态全部在 D1，基础关系与拉黑叠加层互不覆盖：
 * - `requests`：`(from_address, to_address)` 单向请求；`requested` / `accepted`。
 *   block/reject 仅删除 pending（`requested`）请求与消息；`accepted` 永不因 block/unblock 删除。
 * - `blocks`：`(blocker, blocked)` 有序对；`unblocked_at IS NULL` 为 active，任一方向 active
 *   即整对 blocked。`cooldown_until` 为废弃惰性列，新写入恒为 NULL，不再参与任何逻辑。
 *
 * 幂等与错误面：重复 block 返回原 blockedAt 且 0 副作用；解除后重 block 取新值；
 * 重复 unblock 返回原 unblockedAt，未拉黑返回 `{}`；accepted 存在时 reject 恒 409
 * （即使本方已有 active block）；无 accepted 且本方 active → 200 原 blockedAt；
 * 无 accepted/inbound pending/active → 404；block 不做地址存在性校验（200）。
 */
import { parseAddress } from "./address";
import type { AccessContext } from "./auth";
import {
  RELATIONS_RATE_LIMIT,
  RATE_LIMIT_WINDOW_MS,
  requestTtlSeconds,
} from "./config";
import type { Env } from "./config";
import {
  blocked,
  conflict,
  invalidRequest,
  notFound,
  unauthorized,
} from "./errors";
import { jsonResponse } from "./http";
import { clientIp, enforceRateLimit } from "./ratelimit";
import { pushReceiptChange, pushRelationChange, pushRequestChange } from "./push";
import {
  expiredPendingPairReceiptsStatement,
  RECEIPT_RETAIN_MS,
  receiptStatement,
} from "./receipts";

/** 写行原子守卫：actor 账号存在且无 active（pending/running）删除任务。 */
const ACTOR_WRITE_GUARD = `EXISTS (SELECT 1 FROM accounts WHERE address = ?)
  AND NOT EXISTS (
    SELECT 1 FROM deletion_jobs
     WHERE address = ? AND status IN ('pending', 'running')
  )`;

/**
 * blocks 的 peer 侧守卫：不要求 peer 账号存在（保留任意地址 block 语义），
 * 但 active 删除任务或「已完成删除且账号行已不存在」时拒绝写入。
 * 已知边界（方案 A 不做延迟二次扫描）：done/failed 回执保留 30 天过期后，已删地址
 * 与从未注册地址不可区分，按任意地址 block 放行。
 */
const PEER_BLOCK_GUARD = `NOT EXISTS (
  SELECT 1 FROM deletion_jobs d
   WHERE d.address = ?
     AND (
       d.status IN ('pending', 'running')
       OR (
         d.status IN ('done', 'failed')
         AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.address = d.address)
       )
     )
)`;

/** 同批 CAS：本对（双向）不存在 accepted 关系时才允许后续写入。 */
const NO_ACCEPTED_RELATIONSHIP = `NOT EXISTS (
  SELECT 1 FROM requests accepted_r
   WHERE ((accepted_r.from_address = ? AND accepted_r.to_address = ?)
       OR (accepted_r.from_address = ? AND accepted_r.to_address = ?))
     AND accepted_r.state = 'accepted'
)`;

async function acceptedRelationshipExists(
  env: Env,
  a: string,
  b: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM requests
      WHERE ((from_address = ? AND to_address = ?) OR (from_address = ? AND to_address = ?))
        AND state = 'accepted'
      LIMIT 1`,
  )
    .bind(a, b, b, a)
    .first<{ found: number }>();
  return row !== null;
}

async function addressWriteAllowed(
  env: Env,
  address: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM accounts WHERE address = ?) AS account_exists,
            EXISTS (
              SELECT 1 FROM deletion_jobs
               WHERE address = ? AND status IN ('pending', 'running')
            ) AS deleting`,
  )
    .bind(address, address)
    .first<{ account_exists: number; deleting: number }>();
  return (row?.account_exists ?? 0) === 1 && (row?.deleting ?? 0) === 0;
}

async function assertAddressWriteAllowed(
  env: Env,
  address: string,
): Promise<void> {
  if (!(await addressWriteAllowed(env, address))) {
    throw unauthorized();
  }
}

async function assertPeerBlockAllowed(
  env: Env,
  peer: string,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT EXISTS (
       SELECT 1 FROM deletion_jobs d
        WHERE d.address = ?
          AND (
            d.status IN ('pending', 'running')
            OR (
              d.status IN ('done', 'failed')
              AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.address = d.address)
            )
          )
     ) AS blocked`,
  )
    .bind(peer)
    .first<{ blocked: number }>();
  if ((row?.blocked ?? 0) !== 0) {
    throw unauthorized();
  }
}

export interface BlockRow {
  blocker: string;
  blocked: string;
  blocked_at: number;
  unblocked_at: number | null;
}

export interface RequestRow {
  from_address: string;
  to_address: string;
  message_id: string;
  state: string;
  created_at: number;
  expires_at: number;
  accepted_at: number | null;
}

function parsePeer(raw: string, self: string): string {
  const parsed = parseAddress(raw);
  if (parsed === null) {
    throw invalidRequest("Invalid address");
  }
  if (parsed.address === self) {
    throw invalidRequest("Cannot target yourself");
  }
  return parsed.address;
}

/** 任一方向存在 active block 即整对 blocked（不返回方向）。 */
export async function isPairBlocked(
  env: Env,
  a: string,
  b: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM blocks
      WHERE ((blocker = ? AND blocked = ?) OR (blocker = ? AND blocked = ?))
        AND unblocked_at IS NULL
      LIMIT 1`,
  )
    .bind(a, b, b, a)
    .first<{ found: number }>();
  return row !== null;
}

export async function assertPairNotBlocked(
  env: Env,
  a: string,
  b: string,
): Promise<void> {
  if (await isPairBlocked(env, a, b)) {
    throw blocked();
  }
}

async function activeBlock(
  env: Env,
  a: string,
  b: string,
): Promise<{ blocked_at: number } | null> {
  const row = await env.DB.prepare(
    `SELECT blocked_at
       FROM blocks
      WHERE ((blocker = ? AND blocked = ?) OR (blocker = ? AND blocked = ?))
        AND unblocked_at IS NULL
      LIMIT 1`,
  )
    .bind(a, b, b, a)
    .first<{ blocked_at: number }>();
  return row ?? null;
}

/** 过期请求：删除请求行与其消息（读时惰性），删前先写 `expired` 回执并推给发送方。 */
async function expireRequest(
  env: Env,
  row: RequestRow,
  guardAddress: string,
): Promise<void> {
  const now = Date.now();
  // 另一方的删除守卫：发送方/接收方中不是 actor 的那个地址。
  const peerAddress =
    row.from_address === guardAddress ? row.to_address : row.from_address;
  // 整批带双方守卫且要求请求仍为 requested：并发 accept 胜出时 0 mutation，
  // 不会误删 accepted 行/消息，也不写 expired 回执。
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
       SELECT ?, ?, 'expired', ?, ?
        WHERE ${ACTOR_WRITE_GUARD}
          AND ${ACTOR_WRITE_GUARD}
          AND EXISTS (
                SELECT 1 FROM requests r
                 WHERE r.from_address = ? AND r.to_address = ?
                   AND r.message_id = ? AND r.state = 'requested'
              )
       ON CONFLICT(sender, id) DO NOTHING
       RETURNING sender, id`,
    ).bind(
      row.from_address,
      row.message_id,
      now,
      now + RECEIPT_RETAIN_MS,
      guardAddress,
      guardAddress,
      peerAddress,
      peerAddress,
      row.from_address,
      row.to_address,
      row.message_id,
    ),
    env.DB.prepare(
      `DELETE FROM messages
        WHERE sender = ? AND id = ?
          AND ${ACTOR_WRITE_GUARD}
          AND ${ACTOR_WRITE_GUARD}
          AND EXISTS (
                SELECT 1 FROM requests r
                 WHERE r.from_address = ? AND r.to_address = ?
                   AND r.message_id = ? AND r.state = 'requested'
              )`,
    ).bind(
      row.from_address,
      row.message_id,
      guardAddress,
      guardAddress,
      peerAddress,
      peerAddress,
      row.from_address,
      row.to_address,
      row.message_id,
    ),
    env.DB.prepare(
      `DELETE FROM requests
        WHERE from_address = ? AND to_address = ? AND message_id = ?
          AND state = 'requested'
          AND ${ACTOR_WRITE_GUARD}
          AND ${ACTOR_WRITE_GUARD}`,
    ).bind(
      row.from_address,
      row.to_address,
      row.message_id,
      guardAddress,
      guardAddress,
      peerAddress,
      peerAddress,
    ),
  ]);
  const receiptReturned = results[0]?.results.length ?? 0;
  if (receiptReturned === 0) {
    await assertAddressWriteAllowed(env, guardAddress);
    await assertAddressWriteAllowed(env, row.from_address);
    if (peerAddress !== row.from_address) {
      await assertAddressWriteAllowed(env, peerAddress);
    }
  }
  // 只有本次真正写入 expired（此前无终态）才推；已 delivered/undelivered 不覆盖也不推。
  if (receiptReturned > 0) {
    await pushReceiptChange(env, row.from_address, row.message_id, "expired");
  }
}

export interface SendGate {
  accepted: boolean;
  pendingOutbound: boolean;
  pendingInbound: boolean;
}

/**
 * 发送前的关系门禁：已接受、未处理请求（无冷却）。
 * active block 由调用方在收件人存在性后、收件人入站限流前用 `assertPairNotBlocked` 检查。
 * 过期请求在此读时清理（消息一并删除）。
 */
export async function evaluateSendGate(
  env: Env,
  sender: string,
  recipient: string,
  now: number,
): Promise<SendGate> {
  const requests = await env.DB.prepare(
    `SELECT from_address, to_address, message_id, state, created_at, expires_at, accepted_at
       FROM requests
      WHERE (from_address = ? AND to_address = ?) OR (from_address = ? AND to_address = ?)`,
  )
    .bind(sender, recipient, recipient, sender)
    .all<RequestRow>();

  let accepted = false;
  let pendingOutbound = false;
  let pendingInbound = false;
  for (const row of requests.results) {
    if (row.state === "requested" && row.expires_at <= now) {
      await expireRequest(env, row, sender);
      continue;
    }
    if (row.state === "accepted") {
      accepted = true;
    } else if (row.state === "requested") {
      if (row.from_address === sender) pendingOutbound = true;
      else pendingInbound = true;
    }
  }

  return { accepted, pendingOutbound, pendingInbound };
}

/** 插入请求行：消息必须已在同一批写入；并发抢同一对时只保留一条。 */
export function requestInsertStatement(
  env: Env,
  sender: string,
  recipient: string,
  messageId: string,
  now: number,
  expiresAt: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO requests
       (from_address, to_address, message_id, state, created_at, expires_at)
     SELECT ?, ?, ?, 'requested', ?, ?
      WHERE EXISTS (
        SELECT 1 FROM messages
         WHERE sender = ? AND id = ? AND received_at = ? AND recipient = ?
      )
        AND ${ACTOR_WRITE_GUARD}
        AND ${ACTOR_WRITE_GUARD}
     ON CONFLICT(from_address, to_address) DO NOTHING`,
  ).bind(
    sender,
    recipient,
    messageId,
    now,
    expiresAt,
    sender,
    messageId,
    now,
    recipient,
    sender,
    sender,
    recipient,
    recipient,
  );
}

/** 请求行没抢到（并发）时，回滚本请求写入的消息。 */
export function requestRollbackStatement(
  env: Env,
  sender: string,
  recipient: string,
  messageId: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `DELETE FROM messages
      WHERE sender = ? AND id = ?
        AND NOT EXISTS (
          SELECT 1 FROM requests
           WHERE from_address = ? AND to_address = ? AND message_id = ?
        )
        AND ${ACTOR_WRITE_GUARD}`,
  ).bind(sender, messageId, sender, recipient, messageId, sender, sender);
}

interface PendingMessagesDeleteOptions {
  /** 可选 peer 守卫：reject/block 传入本对另一方地址（PEER_BLOCK_GUARD）。 */
  peerAddress?: string;
  /** reject 并发 CAS：只有本对不存在 accepted 关系时才删除。 */
  requireNoAccepted?: boolean;
}

/**
 * 删除该对全部待处理请求消息（双向），按 `requests` 行关联，而不是批前快照。
 *
 * 与 block 同批执行：并发发送若先提交，其请求消息在此被清掉；若后提交，
 * 消息插入的 SQL 守卫会看到 block 行返回 0 行。因此不会残留待处理请求消息。
 * 必须在删除 `requests` 行之前执行。
 */
function deletePendingRequestMessagesStatement(
  env: Env,
  a: string,
  b: string,
  guardAddress: string,
  options: PendingMessagesDeleteOptions = {},
): D1PreparedStatement {
  const peerGuard =
    options.peerAddress === undefined ? "" : `AND ${PEER_BLOCK_GUARD}`;
  const acceptedGuard =
    options.requireNoAccepted === true
      ? `AND ${NO_ACCEPTED_RELATIONSHIP}`
      : "";
  return env.DB.prepare(
    `DELETE FROM messages
      WHERE EXISTS (
        SELECT 1 FROM requests r
         WHERE ((r.from_address = ? AND r.to_address = ?)
             OR (r.from_address = ? AND r.to_address = ?))
           AND r.state = 'requested'
           AND r.from_address = messages.sender
           AND r.message_id = messages.id
      )
        AND ${ACTOR_WRITE_GUARD}
        ${peerGuard}
        ${acceptedGuard}`,
  ).bind(
    a,
    b,
    b,
    a,
    guardAddress,
    guardAddress,
    ...(options.peerAddress === undefined ? [] : [options.peerAddress]),
    ...(options.requireNoAccepted === true ? [a, b, b, a] : []),
  );
}

interface RelationshipsDeleteOptions {
  /** 可选 peer 守卫：reject/block 传入本对另一方地址（PEER_BLOCK_GUARD）。 */
  peerAddress?: string;
  /** 不删除 accepted 行（reject 防并发 accept 误删；block 保留 accepted 只清非 accepted）。 */
  protectAccepted?: boolean;
  /** reject 并发 CAS：只有本对不存在 accepted 关系时才删除。 */
  requireNoAccepted?: boolean;
}

/** 删除两个方向上非 accepted 关系行（block/reject）；unblock 不调用本函数。 */
function deleteRelationshipsStatement(
  env: Env,
  a: string,
  b: string,
  guardAddress: string,
  options: RelationshipsDeleteOptions = {},
): D1PreparedStatement {
  const protectAccepted =
    options.protectAccepted === true ? "AND state <> 'accepted'" : "";
  const peerGuard =
    options.peerAddress === undefined ? "" : `AND ${PEER_BLOCK_GUARD}`;
  const acceptedGuard =
    options.requireNoAccepted === true
      ? `AND ${NO_ACCEPTED_RELATIONSHIP}`
      : "";
  return env.DB.prepare(
    `DELETE FROM requests
      WHERE ((from_address = ? AND to_address = ?) OR (from_address = ? AND to_address = ?))
        ${protectAccepted}
        AND ${ACTOR_WRITE_GUARD}
        ${peerGuard}
        ${acceptedGuard}`,
  ).bind(
    a,
    b,
    b,
    a,
    guardAddress,
    guardAddress,
    ...(options.peerAddress === undefined ? [] : [options.peerAddress]),
    ...(options.requireNoAccepted === true ? [a, b, b, a] : []),
  );
}

/** reject 同批 undelivered 回执：双端守卫且仅在本对无 accepted 关系时写入。 */
function rejectReceiptStatement(
  env: Env,
  actor: string,
  peer: string,
  messageId: string,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT ?, ?, 'undelivered', ?, ?
      WHERE ${ACTOR_WRITE_GUARD}
        AND ${PEER_BLOCK_GUARD}
        AND ${NO_ACCEPTED_RELATIONSHIP}
     ON CONFLICT(sender, id) DO NOTHING`,
  ).bind(
    peer,
    messageId,
    now,
    now + RECEIPT_RETAIN_MS,
    actor,
    actor,
    peer,
    actor,
    peer,
    peer,
    actor,
  );
}

/**
 * reject 同批清除待处理请求的中性 `undelivered` 回执（历史函数名保留）：
 * 双端守卫且无 accepted 关系才写入；`RETURNING sender, id` 只返回本次实际插入行，
 * 供调用方逐行向对应 sender 推送（含双向 pending，不覆盖 delivered/终态）。
 *
 * 写入前置约束：`PEER_BLOCK_GUARD` 只检查删除任务、不要求 peer 账号行存在
 * （block 语义允许任意地址），故此处显式要求消息双方 `m.sender`/`m.recipient`
 * 的 accounts 行都存在，且双方均无 pending/running 删除任务；任一不满足时
 * 该 INSERT 0 行，不写回执。
 */
function rejectExpiredPendingPairReceiptsStatement(
  env: Env,
  actor: string,
  peer: string,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
     SELECT m.sender, m.id, 'undelivered', ?, ?
       FROM messages m
       JOIN requests r
         ON r.state = 'requested'
        AND r.from_address = m.sender
        AND r.message_id = m.id
      WHERE ((r.from_address = ? AND r.to_address = ?)
          OR (r.from_address = ? AND r.to_address = ?))
        AND ${ACTOR_WRITE_GUARD}
        AND ${PEER_BLOCK_GUARD}
        AND ${NO_ACCEPTED_RELATIONSHIP}
        AND EXISTS (SELECT 1 FROM accounts a WHERE a.address = m.sender)
        AND EXISTS (SELECT 1 FROM accounts rc WHERE rc.address = m.recipient)
        AND NOT EXISTS (
              SELECT 1 FROM deletion_jobs d
               WHERE d.status IN ('pending', 'running')
                 AND d.address IN (m.sender, m.recipient)
            )
     ON CONFLICT(sender, id) DO NOTHING
     RETURNING sender, id`,
  ).bind(
    now,
    now + RECEIPT_RETAIN_MS,
    actor,
    peer,
    peer,
    actor,
    actor,
    actor,
    peer,
    actor,
    peer,
    peer,
    actor,
  );
}

interface ReceiptRow {
  sender: string;
  id: string;
}

/** 仅对实际插入的 undelivered 回执行逐条推送（幂等去重；不暴露拉黑原因）。 */
async function pushUndeliveredReceipts(
  env: Env,
  rows: ReadonlyArray<ReceiptRow>,
): Promise<void> {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = `${row.sender}\u0000${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await pushReceiptChange(env, row.sender, row.id, "undelivered");
  }
}

export async function handleListRequests(
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const now = Date.now();
  const rows = await env.DB.prepare(
    `SELECT r.from_address AS peer, r.message_id AS id, m.received_at AS receivedAt
       FROM requests r
       JOIN messages m ON m.sender = r.from_address AND m.id = r.message_id
                      AND m.recipient = r.to_address
      WHERE r.to_address = ? AND r.state = 'requested' AND r.expires_at > ?
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
           WHERE b.blocker = ? AND b.blocked = r.from_address
             AND b.unblocked_at IS NULL
        )
      ORDER BY m.received_at ASC`,
  )
    .bind(auth.address, now, auth.address)
    .all<{ peer: string; id: string; receivedAt: number }>();

  return jsonResponse({
    requests: rows.results.map((row) => ({
      peer: row.peer,
      receivedAt: row.receivedAt,
      id: row.id,
    })),
  });
}

/** `GET /v1/relations` 单页上限（契约 §10）。 */
export const RELATIONS_PAGE_LIMIT = 500;

export type RelationState =
  | "accepted"
  | "requestedIn"
  | "requestedOut"
  | "rejected";

interface RelationRow {
  peer: string;
  direction: "in" | "out";
  state: string;
  created_at: number;
  expires_at: number;
  accepted_at: number | null;
  rejected_at: number | null;
}

/** 同一 peer 最多一行结果：accepted > requestedIn > requestedOut > rejected。 */
function toRelation(
  peer: string,
  rows: RelationRow[],
): { peer: string; state: RelationState; updatedAt: number } {
  const accepted = rows.find((row) => row.state === "accepted");
  if (accepted !== undefined) {
    return {
      peer,
      state: "accepted",
      updatedAt: accepted.accepted_at ?? accepted.created_at,
    };
  }
  const inbound = rows.find(
    (row) => row.direction === "in" && row.state === "requested",
  );
  if (inbound !== undefined) {
    return { peer, state: "requestedIn", updatedAt: inbound.created_at };
  }
  const outbound = rows.find(
    (row) => row.direction === "out" && row.state === "requested",
  );
  if (outbound !== undefined) {
    return { peer, state: "requestedOut", updatedAt: outbound.created_at };
  }
  const rejected = rows.find((row) => row.state === "rejected");
  if (rejected !== undefined) {
    return {
      peer,
      state: "rejected",
      updatedAt: rejected.rejected_at ?? rejected.created_at,
    };
  }
  return { peer, state: "rejected", updatedAt: 0 };
}

/**
 * `GET /v1/relations`（契约 §10）：关系列表，keyset 分页按 peer 升序。
 *
 * 只读 `requests` 基础关系行并按 peer 合并：accepted 行在 active block 期间仍返回；
 * `requested` 行按 in/out 区分待处理方向（block/reject 已删除 pending）；过期 pending 不出现
 * （不在此惰性删除）。`rejected` 仅兼容历史行。服务端不再按 active block 过滤。
 */
export async function handleListRelations(
  request: Request,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  await enforceRateLimit(
    env,
    "relations_list",
    `${clientIp(request)}|${auth.tokenHash}`,
    RELATIONS_RATE_LIMIT,
    RATE_LIMIT_WINDOW_MS,
  );

  const url = new URL(request.url);

  let cursor = "";
  const cursorRaw = url.searchParams.get("cursor");
  if (cursorRaw !== null && cursorRaw !== "") {
    const parsed = parseAddress(cursorRaw);
    if (parsed === null) {
      throw invalidRequest("Invalid cursor");
    }
    cursor = parsed.address;
  }

  let limit = RELATIONS_PAGE_LIMIT;
  const limitRaw = url.searchParams.get("limit");
  if (limitRaw !== null) {
    // 契约只认十进制；拒绝 `0x10`/`1e2` 这类 Number() 会接受的写法。
    if (!/^\d+$/.test(limitRaw)) {
      throw invalidRequest("Invalid limit");
    }
    const parsedLimit = Number(limitRaw);
    if (parsedLimit < 1 || parsedLimit > RELATIONS_PAGE_LIMIT) {
      throw invalidRequest("Invalid limit");
    }
    limit = parsedLimit;
  }

  const now = Date.now();
  const rows = await env.DB.prepare(
    `SELECT rp.peer, rp.direction, rp.state, rp.created_at, rp.expires_at,
            rp.accepted_at, rp.rejected_at
       FROM (
             SELECT to_address AS peer, 'out' AS direction, state, created_at,
                    expires_at, accepted_at, rejected_at
               FROM requests
              WHERE from_address = ? AND state IN ('requested', 'accepted', 'rejected')
             UNION ALL
             SELECT from_address AS peer, 'in' AS direction, state, created_at,
                    expires_at, accepted_at, rejected_at
               FROM requests
              WHERE to_address = ? AND state IN ('requested', 'accepted', 'rejected')
            ) AS rp
      WHERE rp.peer > ?
        AND (rp.state <> 'requested' OR rp.expires_at > ?)
      ORDER BY rp.peer ASC
      LIMIT ?`,
  )
    .bind(
      auth.address,
      auth.address,
      cursor,
      now,
      (limit + 1) * 2,
    )
    .all<RelationRow>();

  const byPeer = new Map<string, RelationRow[]>();
  for (const row of rows.results) {
    const existing = byPeer.get(row.peer);
    if (existing === undefined) {
      byPeer.set(row.peer, [row]);
    } else {
      existing.push(row);
    }
  }

  // 行已按 peer 升序；每 peer 至多 2 行，多取一人的行即可判定 next。
  const peers = [...byPeer.keys()];
  const pagePeers = peers.slice(0, limit);
  const relations = pagePeers.map((peer) => toRelation(peer, byPeer.get(peer)!));
  const next =
    peers.length > limit ? pagePeers[pagePeers.length - 1] : undefined;

  return jsonResponse(
    next === undefined ? { relations } : { relations, next },
  );
}

export async function handleAcceptRequest(
  rawPeer: string,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const peer = parsePeer(rawPeer, auth.address);
  const now = Date.now();

  // 冻结稿 §3.1：已拉黑（任一方向）或不存在 → 404，不区分。
  if ((await activeBlock(env, auth.address, peer)) !== null) {
    throw notFound();
  }

  const inbound = await env.DB.prepare(
    `SELECT from_address, to_address, message_id, state, created_at, expires_at, accepted_at
       FROM requests WHERE from_address = ? AND to_address = ?`,
  )
    .bind(peer, auth.address)
    .first<RequestRow>();

  if (inbound !== null) {
    if (inbound.state === "requested" && inbound.expires_at <= now) {
      await expireRequest(env, inbound, auth.address);
    } else if (inbound.state === "accepted") {
      return jsonResponse({ acceptedAt: inbound.accepted_at ?? inbound.created_at });
    } else if (inbound.state === "requested") {
      // 接受与 `delivered` 回执同批落库（契约 §9：accept 即 delivered）。
      const results = await env.DB.batch([
        env.DB.prepare(
          `UPDATE requests SET state = 'accepted', accepted_at = ?
            WHERE from_address = ? AND to_address = ? AND state = 'requested'
              AND ${ACTOR_WRITE_GUARD}
              AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
              AND NOT EXISTS (
                    SELECT 1 FROM deletion_jobs
                     WHERE address = ? AND status IN ('pending', 'running')
                  )
              AND NOT EXISTS (
                    SELECT 1 FROM blocks b
                     WHERE ((b.blocker = ? AND b.blocked = ?)
                         OR (b.blocker = ? AND b.blocked = ?))
                       AND b.unblocked_at IS NULL
                  )`,
        ).bind(
          now,
          peer,
          auth.address,
          auth.address,
          auth.address,
          peer,
          peer,
          auth.address,
          peer,
          peer,
          auth.address,
        ),
        receiptStatement(
          env,
          peer,
          inbound.message_id,
          "delivered",
          now,
          auth.address,
          { from: peer, to: auth.address, acceptedAt: now },
        ),
      ]);
      if ((results[0]?.meta.changes ?? 0) === 1) {
        const receiptInserted = (results[1]?.meta.changes ?? 0) === 1;
        // 契约 §9：request 帧只发 pending 列表所有者（操作方本人）；
        // 对端只通过 receipt（delivered）感知，不向其泄露关系变化。
        await pushRequestChange(env, auth.address, "accepted");
        if (receiptInserted) {
          await pushReceiptChange(env, peer, inbound.message_id, "delivered");
        }
        return jsonResponse({ acceptedAt: now });
      }
      const current = await env.DB.prepare(
        `SELECT state, accepted_at FROM requests WHERE from_address = ? AND to_address = ?`,
      )
        .bind(peer, auth.address)
        .first<{ state: string; accepted_at: number | null }>();
      if (current?.state === "accepted") {
        return jsonResponse({ acceptedAt: current.accepted_at ?? now });
      }
      await assertAddressWriteAllowed(env, auth.address);
      await assertAddressWriteAllowed(env, peer);
      throw notFound();
    }
  }

  // 我已向对方发起且已被接受（反向行）也视为同一会话。
  const outbound = await env.DB.prepare(
    `SELECT accepted_at FROM requests
      WHERE from_address = ? AND to_address = ? AND state = 'accepted'`,
  )
    .bind(auth.address, peer)
    .first<{ accepted_at: number | null }>();
  if (outbound !== null) {
    return jsonResponse({ acceptedAt: outbound.accepted_at ?? now });
  }

  throw notFound();
}

export async function handleRejectRequest(
  rawPeer: string,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const peer = parsePeer(rawPeer, auth.address);
  const now = Date.now();

  // v13：accepted 检查先于本方 active block 幂等返回（即使已有 active block 也 409）。
  if (await acceptedRelationshipExists(env, auth.address, peer)) {
    throw conflict("Relationship already accepted");
  }

  // 无 accepted 且本方已有 active block：200 返回原 blockedAt（0 副作用）。
  const mine = await env.DB.prepare(
    `SELECT blocked_at FROM blocks
      WHERE blocker = ? AND blocked = ? AND unblocked_at IS NULL`,
  )
    .bind(auth.address, peer)
    .first<{ blocked_at: number }>();
  if (mine !== null) {
    return jsonResponse({ blockedAt: mine.blocked_at });
  }

  const inbound = await env.DB.prepare(
    `SELECT from_address, to_address, message_id, state, created_at, expires_at, accepted_at
       FROM requests WHERE from_address = ? AND to_address = ? AND state = 'requested'`,
  )
    .bind(peer, auth.address)
    .first<RequestRow>();
  if (inbound === null) {
    throw notFound();
  }
  if (inbound.expires_at <= now) {
    await expireRequest(env, inbound, auth.address);
    throw notFound();
  }

  // 拒绝 = 拉黑 + 删除本对全部待处理请求消息；回执先于删行写入（中性 undelivered）。
  // 整批带 actor+peer 守卫与「本对无 accepted 关系」同批条件：并发 accept 在
  // 预检后提交时，本批 0 mutation，随后抛 409 而不是删掉刚 accepted 的关系。
  const results = await env.DB.batch([
    rejectReceiptStatement(env, auth.address, peer, inbound.message_id, now),
    rejectExpiredPendingPairReceiptsStatement(env, auth.address, peer, now),
    env.DB.prepare(
      `INSERT INTO blocks (blocker, blocked, blocked_at)
       SELECT ?, ?, ?
        WHERE ${ACTOR_WRITE_GUARD}
          AND ${PEER_BLOCK_GUARD}
          AND ${NO_ACCEPTED_RELATIONSHIP}
       ON CONFLICT(blocker, blocked) DO UPDATE SET
         blocked_at = CASE
                        WHEN blocks.unblocked_at IS NULL THEN blocks.blocked_at
                        ELSE excluded.blocked_at
                      END,
         unblocked_at = NULL,
         cooldown_until = NULL
       WHERE ${ACTOR_WRITE_GUARD}
         AND ${PEER_BLOCK_GUARD}
         AND ${NO_ACCEPTED_RELATIONSHIP}
       RETURNING blocked_at`,
    ).bind(
      auth.address,
      peer,
      now,
      auth.address,
      auth.address,
      peer,
      auth.address,
      peer,
      peer,
      auth.address,
      auth.address,
      auth.address,
      peer,
      auth.address,
      peer,
      peer,
      auth.address,
    ),
    deletePendingRequestMessagesStatement(env, auth.address, peer, auth.address, {
      peerAddress: peer,
      requireNoAccepted: true,
    }),
    deleteRelationshipsStatement(env, auth.address, peer, auth.address, {
      peerAddress: peer,
      protectAccepted: true,
      requireNoAccepted: true,
    }),
  ]);
  if ((results[2]?.meta.changes ?? 0) === 0) {
    if (await acceptedRelationshipExists(env, auth.address, peer)) {
      throw conflict("Relationship already accepted");
    }
    await assertAddressWriteAllowed(env, auth.address);
    await assertPeerBlockAllowed(env, peer);
  }
  const blockedAt =
    (results[2]?.results?.[0] as { blocked_at?: number } | undefined)?.blocked_at ??
    now;
  const pairRows = (results[1]?.results ?? []) as ReceiptRow[];
  const receiptRows: ReceiptRow[] = [...pairRows];
  if ((results[0]?.meta.changes ?? 0) === 1) {
    receiptRows.push({ sender: peer, id: inbound.message_id });
  }

  // 契约 §9：request 只发 pending 列表所有者（操作方本人），relation 只发操作方；
  // 被拒方只收到中性 undelivered 回执（双向 pending 按实际插入行逐条推送，不暴露原因）。
  await pushRequestChange(env, auth.address, "rejected");
  await pushRelationChange(env, auth.address, "blocked");
  await pushUndeliveredReceipts(env, receiptRows);

  return jsonResponse({ blockedAt });
}

export async function handleBlock(
  rawPeer: string,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const peer = parsePeer(rawPeer, auth.address);
  const now = Date.now();

  const existing = await env.DB.prepare(
    "SELECT blocked_at, unblocked_at FROM blocks WHERE blocker = ? AND blocked = ?",
  )
    .bind(auth.address, peer)
    .first<{ blocked_at: number; unblocked_at: number | null }>();
  if (existing !== null && existing.unblocked_at === null) {
    // 重复 active block 幂等：不跑清理 batch、不重复推送，保留删除守卫语义。
    await assertAddressWriteAllowed(env, auth.address);
    await assertPeerBlockAllowed(env, peer);
    return jsonResponse({ blockedAt: existing.blocked_at });
  }

  const results = await env.DB.batch([
    expiredPendingPairReceiptsStatement(env, auth.address, peer, now, auth.address),
    // 仅新增或 unblocked_at 非空（inactive→active）时写入/返回行；
    // 已 active 并发重复 block 时 0 行、不重复推 relation，且 block 落在 unblock 之后时取新值。
    env.DB.prepare(
      `INSERT INTO blocks (blocker, blocked, blocked_at, unblocked_at, cooldown_until)
       SELECT ?, ?, ?, NULL, NULL
        WHERE ${ACTOR_WRITE_GUARD}
          AND ${PEER_BLOCK_GUARD}
       ON CONFLICT(blocker, blocked) DO UPDATE SET
         blocked_at = excluded.blocked_at,
         unblocked_at = NULL,
         cooldown_until = NULL
       WHERE blocks.unblocked_at IS NOT NULL
         AND ${ACTOR_WRITE_GUARD}
         AND ${PEER_BLOCK_GUARD}
       RETURNING blocked_at`,
    ).bind(
      auth.address,
      peer,
      now,
      auth.address,
      auth.address,
      peer,
      auth.address,
      auth.address,
      peer,
    ),
    deletePendingRequestMessagesStatement(env, auth.address, peer, auth.address, {
      peerAddress: peer,
    }),
    // block 保留 accepted 基础关系；pending 与历史遗留 rejected 行一并清理（仅保留 accepted），
    // 避免 active block 期间 /v1/relations 仍暴露 legacy rejected。
    deleteRelationshipsStatement(env, auth.address, peer, auth.address, {
      peerAddress: peer,
      protectAccepted: true,
    }),
    env.DB.prepare(
      `SELECT blocked_at FROM blocks
        WHERE blocker = ? AND blocked = ? AND unblocked_at IS NULL`,
    ).bind(auth.address, peer),
  ]);
  const transitionRow = results[1]?.results?.[0] as
    | { blocked_at?: number }
    | undefined;
  const becameActive = transitionRow !== undefined;
  if (!becameActive) {
    await assertAddressWriteAllowed(env, auth.address);
    await assertPeerBlockAllowed(env, peer);
  }
  const currentRow = results[4]?.results?.[0] as
    | { blocked_at?: number }
    | undefined;
  const blockedAt = becameActive
    ? (transitionRow?.blocked_at ?? now)
    : (currentRow?.blocked_at ?? now);
  const receiptRows = (results[0]?.results ?? []) as ReceiptRow[];
  await pushUndeliveredReceipts(env, receiptRows);
  if (becameActive) {
    await pushRelationChange(env, auth.address, "blocked");
  }

  return jsonResponse({ blockedAt });
}

export async function handleUnblock(
  rawPeer: string,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const peer = parsePeer(rawPeer, auth.address);
  const now = Date.now();

  const existing = await env.DB.prepare(
    "SELECT blocked_at, unblocked_at FROM blocks WHERE blocker = ? AND blocked = ?",
  )
    .bind(auth.address, peer)
    .first<{ blocked_at: number; unblocked_at: number | null }>();

  if (existing === null) {
    await assertAddressWriteAllowed(env, auth.address);
    return jsonResponse({});
  }
  if (existing.unblocked_at !== null) {
    await assertAddressWriteAllowed(env, auth.address);
    return jsonResponse({ unblockedAt: existing.unblocked_at });
  }

  // 解除只关闭 block 方向；不删除任何 requests（accepted 保留，pending 已由 block 清理），
  // 不写冷却（cooldown_until 恒 NULL）。
  const [result] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE blocks SET unblocked_at = ?, cooldown_until = NULL
        WHERE blocker = ? AND blocked = ? AND unblocked_at IS NULL
          AND ${ACTOR_WRITE_GUARD}`,
    ).bind(now, auth.address, peer, auth.address, auth.address),
  ]);
  if ((result?.meta.changes ?? 0) === 0) {
    await assertAddressWriteAllowed(env, auth.address);
    const latest = await env.DB.prepare(
      "SELECT unblocked_at FROM blocks WHERE blocker = ? AND blocked = ?",
    )
      .bind(auth.address, peer)
      .first<{ unblocked_at: number | null }>();
    if (latest?.unblocked_at !== null && latest?.unblocked_at !== undefined) {
      return jsonResponse({ unblockedAt: latest.unblocked_at });
    }
    return jsonResponse({});
  }

  await pushRelationChange(env, auth.address, "unblocked");
  return jsonResponse({ unblockedAt: now });
}

export async function handleListBlocks(
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT blocked, blocked_at
       FROM blocks
      WHERE blocker = ? AND unblocked_at IS NULL
      ORDER BY blocked_at DESC`,
  )
    .bind(auth.address)
    .all<{ blocked: string; blocked_at: number }>();

  return jsonResponse({
    blocks: rows.results.map((row) => ({
      address: row.blocked,
      blockedAt: row.blocked_at,
    })),
  });
}

/** 请求有效期（秒）：与消息 TTL 独立（冻结稿 §3.5）。 */
export function requestExpiresAt(
  env: Pick<Env, "DEV_REQUEST_TTL_SECONDS">,
  now: number,
): number {
  return now + requestTtlSeconds(env) * 1000;
}
