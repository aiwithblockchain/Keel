/**
 * `POST /v1/account/delete` 与 `POST /v1/account/delete/status`
 * （requirements §2.11.3 G3，契约 account-report-v1 §2.2/§2.3/§3）。
 *
 * - 请求 `{challengeId, nonce, sig}`：challenge 为 `purpose=delete` 的一次性挑战；
 *   nonce 为 16..32B base64url（重试复用同一 nonce，客户端生成）；sig 为 64B
 *   low-S r||s。签名消息 = `UTF-8("keel/account/v1") || 0x00 || canonical CBOR
 *   {act:"delete", pk, ch, nonce}`，与 G1 同构（G3 向量不变）。
 * - 幂等先于验签：**命中同地址 active（pending/running）任务**（同 nonce 优先，
 *   无 7 天时限），返回同一 taskId、acceptedAt、nonce（该任务 nonce）且
 *   `alreadyAccepted=true`，**不校验、不作废**当前 challenge；done/failed 一律
 *   不命中，按新删除意图走完整验签并新建任务。首次受理响应含请求 nonce。
 *   并发竞态由 `(address) WHERE status IN ('pending','running')` 部分唯一索引兜底。
 * - 受理（首次插入或命中 active）后：立即吊销 access/refresh/refresh_rotations/
 *   challenges（失败 fail-closed，不返回 2xx）、best-effort `sessionReplaced`
 *   （旧 WS 4409），并经 `ctx.waitUntil(runClaimedJob)` 立即推进任务；cron 兜底。
 * - 受理 ≠ 完成。客户端在服务端 `done` 前停在两阶段进度页（阶段一等待服务端删除，
 *   阶段二擦本地），通过状态端点轮询；`done` 后才擦本地。
 * - `POST /v1/account/delete/status`（requiresAccess:false）：body 仅
 *   `{address, nonce}`（nonce 必须 canonical base64url 16..32B）；按
 *   `(address, nonce)` 取 accepted_at 最新一条，仅返回
 *   `{status, acceptedAt, updatedAt, completedAt?}`；未知/不匹配统一 404；
 *   120 次/分钟/IP 限流；全部 `cache-control: no-store`；不返回地址/taskId/
 *   attempts/last_error。
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";

import { deriveAddress } from "./address";
import {
  redactErrorMessage,
  revokeAuthTables,
  runClaimedJob,
} from "./account-delete-worker";
import type { AccessContext } from "./auth";
import { concatBytes, encodeBytes, encodeMap, encodeText } from "./cbor";
import {
  ACCOUNT_DELETE_RATE_LIMIT,
  ACCOUNT_DELETE_STATUS_RATE_LIMIT,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  WS_HUB_NAME,
} from "./config";
import type { Env } from "./config";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import { conflict, invalidRequest, notFound, unauthorized } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { clientIp, enforceRateLimit } from "./ratelimit";
import { sha256Hex } from "./tokens";

const ACCOUNT_DOMAIN = new TextEncoder().encode("keel/account/v1");
const COMPRESSED_PK_BYTES = 33;
const COMPACT_SIG_BYTES = 64;
const NONCE_MIN_BYTES = 16;
const NONCE_MAX_BYTES = 32;
const ACTIVE_DELETE_STATUSES = "('pending', 'running')";
const STATUS_VALUES = new Set(["pending", "running", "done", "failed"]);

interface DeleteChallengeRow {
  pk: string;
  challenge: string | null;
  address: string | null;
  purpose: string;
  expires_at: number;
  consumed_at: number | null;
}

/** G3 签名消息：域标签 + 0x00 分隔符 + canonical CBOR（导出供测试复算）。 */
export function accountDeleteSigningBytes(input: {
  publicKey: Uint8Array;
  challenge: Uint8Array;
  nonce: Uint8Array;
}): Uint8Array {
  const payload = encodeMap([
    ["act", encodeText("delete")],
    ["pk", encodeBytes(input.publicKey)],
    ["ch", encodeBytes(input.challenge)],
    ["nonce", encodeBytes(input.nonce)],
  ]);
  return concatBytes(ACCOUNT_DOMAIN, new Uint8Array([0x00]), payload);
}

function parseNonce(raw: unknown, requireCanonical: boolean): {
  bytes: Uint8Array;
  canonical: string;
} {
  if (typeof raw !== "string" || raw === "") {
    throw invalidRequest("nonce is required (base64url, 16..32 bytes)");
  }
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(raw);
  } catch {
    throw invalidRequest("nonce must be base64url without padding");
  }
  if (bytes.length < NONCE_MIN_BYTES || bytes.length > NONCE_MAX_BYTES) {
    throw invalidRequest("nonce must be 16..32 bytes");
  }
  const canonical = base64UrlEncode(bytes);
  if (requireCanonical && canonical !== raw) {
    throw invalidRequest("nonce must be canonical base64url");
  }
  return { bytes, canonical };
}

/** active 任务必须带 nonce；遗留 null-nonce 行不得伪造 nonce，fail-closed 返回 409。 */
async function requireActiveNonce(address: string, nonce: string | null): Promise<string> {
  if (nonce !== null) return nonce;
  const addressTag = (await sha256Hex(address)).slice(0, 16);
  console.error(
    `[keel-server] account_delete_active_missing_nonce address_sha256_16=${addressTag}`,
  );
  throw conflict();
}

function eagerKickEnabled(env: Env): boolean {
  return env.ACCOUNT_DELETE_EAGER_KICK?.trim().toLowerCase() !== "false";
}

/** 受理/命中 active 后立即吊销鉴权面（失败向上抛：fail-closed，不返回 2xx）。 */
async function revokeAuthOnAccept(env: Env, address: string): Promise<void> {
  await revokeAuthTables(env, address);
}

/** 受理后关闭该地址旧 WS（4409）；best-effort，失败只记脱敏日志，不阻塞受理。 */
async function replaceSessionsOnAccept(env: Env, address: string): Promise<void> {
  try {
    const hub = env.MAILBOX.get(env.MAILBOX.idFromName(WS_HUB_NAME));
    await hub.sessionReplaced(address, Date.now());
  } catch (error) {
    const addressTag = (await sha256Hex(address)).slice(0, 16);
    const message = redactErrorMessage(error, address);
    console.warn(
      `[keel-server] session_replaced_failed scope=account_delete_accept hub=${WS_HUB_NAME} address_sha256_16=${addressTag} error=${message}`,
    );
  }
}

/** 响应后经 ctx.waitUntil 立即推进；测试可用 ACCOUNT_DELETE_EAGER_KICK="false" 关闭。 */
function scheduleEagerTask(
  env: Env,
  ctx: ExecutionContext | undefined,
  taskId: string,
  now: number,
): void {
  if (!eagerKickEnabled(env)) return;
  if (ctx === undefined || typeof ctx.waitUntil !== "function") return;
  ctx.waitUntil(
    runClaimedJob(env, taskId, now).catch((error: unknown) => {
      console.error(
        "[keel-server] account_delete_eager_failed",
        error instanceof Error ? error.name : "Error",
      );
    }),
  );
}

export async function handleAccountDelete(
  request: Request,
  env: Env,
  auth: AccessContext,
  ctx?: ExecutionContext,
): Promise<Response> {
  // 限流先于解析：非法请求同样消耗配额。
  await enforceRateLimit(
    env,
    "account_delete",
    auth.address,
    ACCOUNT_DELETE_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const body = await parseJsonObject(request);
  assertOnlyKeys(body, ["challengeId", "nonce", "sig"]);

  const { challengeId, nonce, sig } = body;
  if (typeof challengeId !== "string" || challengeId === "") {
    throw invalidRequest("challengeId is required");
  }
  if (nonce === undefined || nonce === "") {
    throw invalidRequest("nonce is required (base64url, 16..32 bytes)");
  }
  if (typeof sig !== "string" || sig === "") {
    throw invalidRequest("sig is required (base64url, 64-byte r||s)");
  }

  const { bytes: nonceBytes, canonical: canonicalNonce } = parseNonce(nonce, false);
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlDecode(sig);
  } catch {
    throw invalidRequest("sig must be base64url without padding");
  }
  if (sigBytes.length !== COMPACT_SIG_BYTES) {
    throw invalidRequest("sig must be 64 bytes (r||s)");
  }
  const now = Date.now();

  // 幂等只覆盖 active（pending/running）任务：同 nonce 优先，无 7 天时限。
  const existing = await env.DB.prepare(
    `SELECT task_id, accepted_at, nonce FROM deletion_jobs
      WHERE address = ? AND status IN ${ACTIVE_DELETE_STATUSES}
      ORDER BY CASE WHEN nonce = ? THEN 0 ELSE 1 END, accepted_at ASC
      LIMIT 1`,
  )
    .bind(auth.address, canonicalNonce)
    .first<{ task_id: string; accepted_at: number; nonce: string | null }>();
  if (existing !== null) {
    const existingNonce = await requireActiveNonce(auth.address, existing.nonce);
    await revokeAuthOnAccept(env, auth.address);
    await replaceSessionsOnAccept(env, auth.address);
    scheduleEagerTask(env, ctx, existing.task_id, now);
    return jsonResponse({
      taskId: existing.task_id,
      acceptedAt: existing.accepted_at,
      alreadyAccepted: true,
      nonce: existingNonce,
    });
  }

  const row = await env.DB.prepare(
    `SELECT pk, challenge, address, purpose, expires_at, consumed_at
       FROM challenges WHERE challenge_id = ?`,
  )
    .bind(challengeId)
    .first<DeleteChallengeRow>();
  if (
    row === null ||
    row.purpose !== "delete" ||
    row.challenge === null ||
    row.address !== auth.address
  ) {
    throw unauthorized();
  }

  // 与登录一致：首次 verify 条件更新原子消费，验签成功与否都作废；
  // 失败重试重新取 challenge、复用同一 nonce。
  const consumed = await env.DB.prepare(
    `UPDATE challenges SET consumed_at = ?
      WHERE challenge_id = ? AND consumed_at IS NULL AND expires_at > ?`,
  )
    .bind(now, challengeId, now)
    .run();
  if ((consumed.meta.changes ?? 0) !== 1) {
    throw unauthorized();
  }

  let pkBytes: Uint8Array;
  let challengeBytes: Uint8Array;
  try {
    pkBytes = base64UrlDecode(row.pk);
    challengeBytes = base64UrlDecode(row.challenge);
  } catch {
    throw unauthorized();
  }
  if (pkBytes.length !== COMPRESSED_PK_BYTES || challengeBytes.length !== 32) {
    throw unauthorized();
  }
  const address = deriveAddress(pkBytes);
  if (address !== auth.address) {
    throw unauthorized();
  }
  const verified = secp256k1.verify(
    sigBytes,
    accountDeleteSigningBytes({
      publicKey: pkBytes,
      challenge: challengeBytes,
      nonce: nonceBytes,
    }),
    pkBytes,
  );
  if (!verified) {
    throw unauthorized();
  }

  const taskId = crypto.randomUUID();
  // 并发下另一请求可能已插入 active：部分唯一索引令本插入无效，改为返回既有任务。
  const inserted = await env.DB.prepare(
    `INSERT INTO deletion_jobs
       (task_id, address, nonce, status, accepted_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?)
     ON CONFLICT(address) WHERE status IN ('pending', 'running') DO NOTHING`,
  )
    .bind(taskId, auth.address, canonicalNonce, now, now, now)
    .run();
  if ((inserted.meta.changes ?? 0) === 0) {
    const pending = await env.DB.prepare(
      `SELECT task_id, accepted_at, nonce FROM deletion_jobs
        WHERE address = ? AND status IN ${ACTIVE_DELETE_STATUSES}
        ORDER BY CASE WHEN nonce = ? THEN 0 ELSE 1 END, accepted_at ASC
        LIMIT 1`,
    )
      .bind(auth.address, canonicalNonce)
      .first<{ task_id: string; accepted_at: number; nonce: string | null }>();
    if (pending === null) {
      throw new Error("deletion job insert lost to an unknown conflict");
    }
    const pendingNonce = await requireActiveNonce(auth.address, pending.nonce);
    await revokeAuthOnAccept(env, auth.address);
    await replaceSessionsOnAccept(env, auth.address);
    scheduleEagerTask(env, ctx, pending.task_id, now);
    return jsonResponse({
      taskId: pending.task_id,
      acceptedAt: pending.accepted_at,
      alreadyAccepted: true,
      nonce: pendingNonce,
    });
  }

  await revokeAuthOnAccept(env, auth.address);
  await replaceSessionsOnAccept(env, auth.address);
  scheduleEagerTask(env, ctx, taskId, now);

  // 首次受理不带 `alreadyAccepted`（命中的幂等响应才带 true）。
  return jsonResponse({ taskId, acceptedAt: now, nonce: canonicalNonce });
}

/** `POST /v1/account/delete/status`（无需 access token；凭 (address, nonce)）。 */
export async function handleAccountDeleteStatus(
  request: Request,
  env: Env,
): Promise<Response> {
  await enforceRateLimit(
    env,
    "account_delete_status",
    clientIp(request),
    ACCOUNT_DELETE_STATUS_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const body = await parseJsonObject(request);
  assertOnlyKeys(body, ["address", "nonce"]);

  const address = body.address;
  if (typeof address !== "string" || address === "" || address.length > 128) {
    throw invalidRequest("address is required");
  }
  const { canonical: canonicalNonce } = parseNonce(body.nonce, true);

  const row = await env.DB.prepare(
    `SELECT status, accepted_at, updated_at, completed_at
       FROM deletion_jobs
      WHERE address = ? AND nonce = ?
      ORDER BY accepted_at DESC, rowid DESC
      LIMIT 1`,
  )
    .bind(address, canonicalNonce)
    .first<{
      status: string;
      accepted_at: number;
      updated_at: number | null;
      completed_at: number | null;
    }>();
  if (row === null || !STATUS_VALUES.has(row.status)) {
    throw notFound();
  }

  const payload: {
    status: string;
    acceptedAt: number;
    updatedAt: number;
    completedAt?: number;
  } = {
    status: row.status,
    acceptedAt: row.accepted_at,
    updatedAt: row.updated_at ?? row.accepted_at,
  };
  if (row.completed_at !== null && row.completed_at !== undefined) {
    payload.completedAt = row.completed_at;
  }
  return jsonResponse(payload);
}
