/**
 * S6 媒体上传：`POST /v1/media`（media-v3 契约，R2_MEDIA_PLAN.md §4.1）。
 *
 * 请求体是**原始密文字节**（`Content-Type: application/octet-stream`），元数据全在头部
 * （`media-headers.ts`）。服务端不解析 mime/尺寸/明文，只把不透明字节写进 R2。
 *
 * 校验顺序（失败关闭）：
 * 1. 会员门禁（平台策略：`MEDIA_MEMBERSHIP_ENFORCED` 总闸 ×
 *    `MEDIA_MEMBERSHIP_PLATFORMS`，当前仅 `ios`）→ 403 `membership_required`；
 *    未命中平台直接跳过（无额外 D1 往返）；
 * 2. `Content-Type`、`X-Keel-*` 头部、`to` canonical 化（非法 400，不查目录存在性）；
 * 3. 限流（30/min、100/day，原子计数，读体前）：每次带合法头的上传尝试都计数，
 *    含 sha/长度不符、409、幂等重放，超限 429（不能用失败请求绕过配额）；
 * 3b. 限流后、读体前：双向 active block → 403 `blocked`（含服务端幂等重放也必须先拦截）；
 * 4. `Content-Length` 必须存在且不超过密文上限；流式读体并硬上限 10,616,832 字节，超限 413；
 * 5. 服务端计算 sha256，与头部（小写 hex）不一致 → 400；
 * 6. 幂等 `(owner, upload_id)`：`state='active'` 且同 `to` + 同 `sha` → 返回既有结果
 *    （不重写 R2）；active 但内容不同 → 409 `conflict`；非 active 保留行（已过期/异常
 *    acked）→ 原子换新 `mediaId`（写入新对象并改写行，旧 tombstone 不动）；
 * 7. R2 `put("m/"+mediaId)` → D1 insert（state=active）或换新 UPDATE。
 *
 * 响应：`{mediaId, ciphertextSize, ciphertextSha256, acceptedAt, expiresAt}`，
 * `acceptedAt` 即 D1 `created_at`（契约 media-v3 必填字段）。
 *
 * 并发：同 `uploadId` 撞 `(owner, upload_id)` 唯一索引时，先写出的 R2 对象视为孤儿
 * 并 best-effort 删除，再重读胜者行按同规则返回既有结果或 409。
 *
 * 状态码：新建与幂等重放都返回 200（与 `/v1/messages` 的幂等重放口径一致）。
 */
import { parseAddress } from "./address";
import type { AccessContext } from "./auth";
import {
  MEDIA_MAX_CIPHERTEXT_BYTES,
  MEDIA_TTL_MS,
  MEDIA_UPLOAD_DAILY_RATE_LIMIT,
  MEDIA_UPLOAD_RATE_LIMIT,
  RATE_LIMIT_DAY_WINDOW_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  mediaMembershipEnforcedFor,
} from "./config";
import type { ClientPlatform, Env } from "./config";
import { base64UrlEncode } from "./encoding";
import {
  blocked,
  conflict,
  invalidRequest,
  membershipRequired,
  payloadTooLarge,
  unauthorized,
} from "./errors";
import { jsonResponse } from "./http";
import {
  MEDIA_CONTENT_TYPE,
  isSameMediaUpload,
  readMediaUploadHeaders,
  type MediaUploadHeaders,
} from "./media-headers";
import { enforceRateLimit } from "./ratelimit";
import { assertPairNotBlocked, isPairBlocked } from "./relationships";

/** mediaId = 32B 随机，base64url 无填充（客户端不可猜）。 */
const MEDIA_ID_BYTES = 32;

/** R2 对象 key 前缀（R2_MEDIA_PLAN.md §2）。 */
const MEDIA_KEY_PREFIX = "m/";

interface MediaObjectRow {
  media_id: string;
  ciphertext_size: number;
  ciphertext_sha256: string;
  created_at: number;
  expires_at: number;
  recipient: string;
  state: string;
}

const MEDIA_SELECT = `SELECT media_id, ciphertext_size, ciphertext_sha256, created_at, expires_at, recipient, state
   FROM media_objects WHERE owner = ? AND upload_id = ?`;

async function findByIdempotency(
  env: Env,
  owner: string,
  uploadId: string,
): Promise<MediaObjectRow | null> {
  return await env.DB.prepare(MEDIA_SELECT)
    .bind(owner, uploadId)
    .first<MediaObjectRow>();
}

/**
 * 平台策略命中时要求 `memberships.until > now`，否则 403 `membership_required`
 * （§2.4.7：当前仅 `ios`；缺头/未知放行）。只用于上传（sign/ack 不做会员判定）。
 * 命中策略但 D1 查询失败时错误向上抛（5xx 失败关闭，不放行）。
 */
export async function requireMediaMembership(
  env: Env,
  address: string,
  platform: ClientPlatform,
  now: number,
): Promise<void> {
  if (!mediaMembershipEnforcedFor(env, platform)) return;
  const row = await env.DB.prepare(
    "SELECT until FROM memberships WHERE address = ? AND until > ?",
  )
    .bind(address, now)
    .first<{ until: number }>();
  if (row === null) {
    throw membershipRequired();
  }
}

/**
 * 流式读取密文：`Content-Length` 必填；超过上限在读取前/读取中立即 413；
 * 实际字节数与 `Content-Length` 不一致 → 400。
 */
async function readCiphertext(request: Request): Promise<Uint8Array> {
  const raw = request.headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw.trim())) {
    throw invalidRequest("Content-Length is required");
  }
  const declared = Number(raw.trim());
  if (!Number.isSafeInteger(declared)) {
    throw invalidRequest("Invalid Content-Length");
  }
  if (declared > MEDIA_MAX_CIPHERTEXT_BYTES) {
    throw payloadTooLarge();
  }

  const body = request.body;
  if (body === null) {
    if (declared !== 0) {
      throw invalidRequest("Content-Length does not match body size");
    }
    return new Uint8Array(0);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MEDIA_MAX_CIPHERTEXT_BYTES) {
      await reader.cancel();
      throw payloadTooLarge();
    }
    chunks.push(value);
  }
  if (total !== declared) {
    throw invalidRequest("Content-Length does not match body size");
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function uploadResponse(row: MediaObjectRow): Response {
  return jsonResponse({
    mediaId: row.media_id,
    ciphertextSize: row.ciphertext_size,
    ciphertextSha256: row.ciphertext_sha256,
    acceptedAt: row.created_at,
    expiresAt: row.expires_at,
  });
}

/** 幂等比较用：`to` 已 canonical，sha 已服务端复算。 */
function idempotentInput(
  headers: MediaUploadHeaders,
  recipient: string,
): MediaUploadHeaders {
  return { ...headers, to: recipient };
}

/** 既有行 → `isSameMediaUpload` 的入参形状（camelCase）。 */
function comparableRow(row: MediaObjectRow): {
  recipient: string;
  ciphertextSha256: string;
} {
  return {
    recipient: row.recipient,
    ciphertextSha256: row.ciphertext_sha256,
  };
}

async function deleteObjectQuietly(env: Env, key: string): Promise<void> {
  try {
    await env.MEDIA.delete(key);
  } catch {
    // best-effort：孤儿对象由 cron/生命周期兜底（阶段 D）。
  }
}

/**
 * 上传写守卫：owner 账号必须存在，且 owner/recipient 均无 active 删除任务。
 * 已知边界（方案 A 不做延迟二次扫描）：上传契约不校验 recipient 账号是否存在，
 * 因此 recipient 从未注册不受限；若 recipient 删除任务已结束（done/failed）且账号行
 * 已删，在途上传仍可能落库，按方案 A 裁决作为已知边界接受。
 */
async function uploadWriteAllowed(
  env: Env,
  owner: string,
  recipient: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM accounts WHERE address = ?) AS owner_exists,
            EXISTS (
              SELECT 1 FROM deletion_jobs
               WHERE address IN (?, ?) AND status IN ('pending', 'running')
            ) AS deleting`,
  )
    .bind(owner, owner, recipient)
    .first<{ owner_exists: number; deleting: number }>();
  return (row?.owner_exists ?? 0) === 1 && (row?.deleting ?? 0) === 0;
}

async function assertUploadWriteAllowed(
  env: Env,
  owner: string,
  recipient: string,
): Promise<void> {
  if (!(await uploadWriteAllowed(env, owner, recipient))) {
    throw unauthorized();
  }
}

export async function handleMediaUpload(
  request: Request,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const now = Date.now();
  await requireMediaMembership(env, auth.address, auth.platform, now);

  const contentType = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== MEDIA_CONTENT_TYPE) {
    throw invalidRequest("Content-Type must be application/octet-stream");
  }

  const headers = readMediaUploadHeaders(request);
  const parsedTo = parseAddress(headers.to);
  if (parsedTo === null) {
    throw invalidRequest("Invalid recipient address");
  }
  const recipient = parsedTo.address;

  // 限流在读体前原子计数：每次带合法头的上传尝试都计数（含 sha/长度不符、409、
  // 幂等重放），超限 429，避免通过失败请求绕过配额。
  await enforceRateLimit(
    env,
    "media_upload_sender",
    auth.address,
    MEDIA_UPLOAD_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );
  await enforceRateLimit(
    env,
    "media_upload_sender_day",
    auth.address,
    MEDIA_UPLOAD_DAILY_RATE_LIMIT,
    RATE_LIMIT_DAY_WINDOW_MS,
  );

  // v13：保留会员/头/发件人限流在前；其后、读 body 与幂等重放之前检查 active block。
  await assertPairNotBlocked(env, auth.address, recipient);

  const body = await readCiphertext(request);
  const sha256 = await sha256Hex(body);
  if (sha256 !== headers.ciphertextSha256) {
    throw invalidRequest("Ciphertext sha256 mismatch");
  }

  const existing = await findByIdempotency(env, auth.address, headers.uploadId);
  if (existing !== null && existing.state === "active") {
    if (!isSameMediaUpload(comparableRow(existing), idempotentInput(headers, recipient))) {
      throw conflict("Upload id already used for different content");
    }
    return uploadResponse(existing);
  }

  await assertUploadWriteAllowed(env, auth.address, recipient);

  const mediaId = base64UrlEncode(
    crypto.getRandomValues(new Uint8Array(MEDIA_ID_BYTES)),
  );
  const key = `${MEDIA_KEY_PREFIX}${mediaId}`;
  const expiresAt = now + MEDIA_TTL_MS;

  await env.MEDIA.put(key, body);

  let created = false;
  try {
    const result = await env.DB.prepare(
      `INSERT INTO media_objects
         (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
          created_at, expires_at, message_id, recipient, state)
       SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'active'
        WHERE EXISTS (SELECT 1 FROM accounts WHERE address = ?)
          AND NOT EXISTS (
                SELECT 1 FROM deletion_jobs
                 WHERE address IN (?, ?) AND status IN ('pending', 'running')
              )
          AND NOT EXISTS (
                SELECT 1 FROM blocks b
                 WHERE ((b.blocker = ? AND b.blocked = ?)
                     OR (b.blocker = ? AND b.blocked = ?))
                   AND b.unblocked_at IS NULL
              )
       ON CONFLICT(owner, upload_id) DO NOTHING`,
    )
      .bind(
        mediaId,
        auth.address,
        headers.uploadId,
        body.byteLength,
        sha256,
        now,
        expiresAt,
        recipient,
        auth.address,
        auth.address,
        recipient,
        auth.address,
        recipient,
        recipient,
        auth.address,
      )
      .run();
    created = (result.meta.changes ?? 0) === 1;
  } catch (error) {
    await deleteObjectQuietly(env, key);
    throw error;
  }

  if (!created) {
    // 旧行非 active（过期保留行/异常 acked 行）：原子换新 mediaId，旧 tombstone 不动。
    let replacedChanges = 0;
    try {
      const replaced = await env.DB.prepare(
        `UPDATE media_objects
            SET media_id = ?, ciphertext_size = ?, ciphertext_sha256 = ?, created_at = ?,
                expires_at = ?, message_id = NULL, recipient = ?, state = 'active'
          WHERE owner = ? AND upload_id = ? AND state <> 'active'
            AND EXISTS (SELECT 1 FROM accounts WHERE address = ?)
            AND NOT EXISTS (
                  SELECT 1 FROM deletion_jobs
                   WHERE address IN (?, ?) AND status IN ('pending', 'running')
                )
            AND NOT EXISTS (
                  SELECT 1 FROM blocks b
                   WHERE ((b.blocker = ? AND b.blocked = ?)
                       OR (b.blocker = ? AND b.blocked = ?))
                     AND b.unblocked_at IS NULL
                )`,
      )
        .bind(
          mediaId,
          body.byteLength,
          sha256,
          now,
          expiresAt,
          recipient,
          auth.address,
          headers.uploadId,
          auth.address,
          auth.address,
          recipient,
          auth.address,
          recipient,
          recipient,
          auth.address,
        )
        .run();
      replacedChanges = replaced.meta.changes ?? 0;
    } catch (error) {
      await deleteObjectQuietly(env, key);
      throw error;
    }
    if (replacedChanges === 1) {
      return uploadResponse({
        media_id: mediaId,
        ciphertext_size: body.byteLength,
        ciphertext_sha256: sha256,
        created_at: now,
        expires_at: expiresAt,
        recipient,
        state: "active",
      });
    }

    // 守卫失败（含并发写入前发生的 block）或并发同 uploadId：本次写的对象是孤儿，
    // 先删 R2 再判定；active block 优先返回 403 blocked。
    const pairBlocked = await isPairBlocked(env, auth.address, recipient);
    const allowed = await uploadWriteAllowed(env, auth.address, recipient);
    await deleteObjectQuietly(env, key);
    if (pairBlocked) {
      throw blocked();
    }
    if (!allowed) {
      throw unauthorized();
    }
    // 并发同 uploadId：以先提交的行为准。
    const winner = await findByIdempotency(env, auth.address, headers.uploadId);
    if (winner === null) {
      throw new Error("media insert produced no row");
    }
    if (winner.state !== "active") {
      // 极小概率：重读时又非 active（并发过期/ack 交替），失败关闭。
      throw new Error("media upload replace raced with state change");
    }
    if (!isSameMediaUpload(comparableRow(winner), idempotentInput(headers, recipient))) {
      throw conflict("Upload id already used for different content");
    }
    return uploadResponse(winner);
  }

  return uploadResponse({
    media_id: mediaId,
    ciphertext_size: body.byteLength,
    ciphertext_sha256: sha256,
    created_at: now,
    expires_at: expiresAt,
    recipient,
    state: "active",
  });
}
