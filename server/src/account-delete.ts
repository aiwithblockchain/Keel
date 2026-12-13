/**
 * `POST /v1/account/delete`（requirements §2.11.3 G3，契约 account-report-v1 §2.2）。
 *
 * - 请求 `{challengeId, nonce, sig}`：challenge 为 `purpose=delete` 的一次性挑战；
 *   nonce 为 16..32B base64url（重试复用同一 nonce，客户端生成）；sig 为 64B
 *   low-S r||s。签名消息 = `UTF-8("keel/account/v1") || 0x00 || canonical CBOR
 *   {act:"delete", pk, ch, nonce}`，与 G1 同构。
 * - 幂等先于验签：**只命中同地址 pending 任务**（同 nonce 优先），返回同一
 *   taskId 且 `alreadyAccepted=true`，**不校验、不作废**当前 challenge；done/failed
 *   一律不命中，按新删除意图走完整验签并新建任务（即使仍在 7 天保留期内）。
 *   未命中才读挑战、原子消费、验签并建 pending 任务；首次受理响应不含
 *   `alreadyAccepted`。
 * - 并发竞态由 `(address) WHERE status='pending'` 部分唯一索引兜底：插入未生效时
 *   重新读取既有 pending 任务返回。
 * - 任务本身由 `account-delete-worker.ts` 异步执行；本端点只受理。
 *
 * 客户端受理成功后即本地擦除、不轮询任务状态；客户端启动时**不自动重发**删除
 * 请求。受理失败或失联后的重试由用户在 UI 主动触发（重试删除 / 仅清本机数据），
 * 复用同一 nonce：服务端仅在同地址存在 pending 任务时幂等返回同一 taskId
 * （`alreadyAccepted=true`），因此**不提供**状态查询端点（契约 §3）。
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";

import { deriveAddress } from "./address";
import type { AccessContext } from "./auth";
import { concatBytes, encodeBytes, encodeMap, encodeText } from "./cbor";
import {
  ACCOUNT_DELETE_RATE_LIMIT,
  ACCOUNT_DELETE_RETENTION_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
} from "./config";
import type { Env } from "./config";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import { invalidRequest, unauthorized } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { enforceRateLimit } from "./ratelimit";

const ACCOUNT_DOMAIN = new TextEncoder().encode("keel/account/v1");
const COMPRESSED_PK_BYTES = 33;
const COMPACT_SIG_BYTES = 64;
const NONCE_MIN_BYTES = 16;
const NONCE_MAX_BYTES = 32;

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

export async function handleAccountDelete(
  request: Request,
  env: Env,
  auth: AccessContext,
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
  if (typeof nonce !== "string" || nonce === "") {
    throw invalidRequest("nonce is required (base64url, 16..32 bytes)");
  }
  if (typeof sig !== "string" || sig === "") {
    throw invalidRequest("sig is required (base64url, 64-byte r||s)");
  }

  let nonceBytes: Uint8Array;
  try {
    nonceBytes = base64UrlDecode(nonce);
  } catch {
    throw invalidRequest("nonce must be base64url without padding");
  }
  if (nonceBytes.length < NONCE_MIN_BYTES || nonceBytes.length > NONCE_MAX_BYTES) {
    throw invalidRequest("nonce must be 16..32 bytes");
  }
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlDecode(sig);
  } catch {
    throw invalidRequest("sig must be base64url without padding");
  }
  if (sigBytes.length !== COMPACT_SIG_BYTES) {
    throw invalidRequest("sig must be 64 bytes (r||s)");
  }
  // 存规范化形式：同一 nonce 的不同 base64url 写法命中同一任务。
  const canonicalNonce = base64UrlEncode(nonceBytes);
  const now = Date.now();

  // 幂等只覆盖「受理答复丢失、同址仍有 pending」的重试窗口：
  // 仅命中 7 天内、同地址 pending 任务（同 nonce 优先），当前 challenge 不校验、不作废。
  // done 后同一钥匙重建账号再删必须新建任务。
  const existing = await env.DB.prepare(
    `SELECT task_id, accepted_at FROM deletion_jobs
      WHERE address = ? AND status = 'pending' AND accepted_at > ?
      ORDER BY CASE WHEN nonce = ? THEN 0 ELSE 1 END, accepted_at ASC
      LIMIT 1`,
  )
    .bind(auth.address, now - ACCOUNT_DELETE_RETENTION_MS, canonicalNonce)
    .first<{ task_id: string; accepted_at: number }>();
  if (existing !== null) {
    return jsonResponse({
      taskId: existing.task_id,
      acceptedAt: existing.accepted_at,
      alreadyAccepted: true,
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
  // 并发下另一请求可能已插入 pending：部分唯一索引令本插入无效，改为返回既有任务。
  const inserted = await env.DB.prepare(
    `INSERT INTO deletion_jobs
       (task_id, address, nonce, status, accepted_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?)
     ON CONFLICT(address) WHERE status = 'pending' DO NOTHING`,
  )
    .bind(taskId, auth.address, canonicalNonce, now, now, now)
    .run();
  if ((inserted.meta.changes ?? 0) === 0) {
    const pending = await env.DB.prepare(
      `SELECT task_id, accepted_at FROM deletion_jobs
        WHERE address = ? AND status = 'pending'
        ORDER BY accepted_at ASC LIMIT 1`,
    )
      .bind(auth.address)
      .first<{ task_id: string; accepted_at: number }>();
    if (pending === null) {
      throw new Error("deletion job insert lost to an unknown conflict");
    }
    return jsonResponse({
      taskId: pending.task_id,
      acceptedAt: pending.accepted_at,
      alreadyAccepted: true,
    });
  }

  // 首次受理不带 `alreadyAccepted`（命中的幂等响应才带 true）。
  return jsonResponse({ taskId, acceptedAt: now });
}
