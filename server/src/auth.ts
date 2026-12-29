/**
 * 登录鉴权（冻结稿 §3.3/§3.4/§4/§5，requirements §2.11.1 G1）。
 *
 * 已实现：
 * - `POST /v1/auth/challenge`：32B 挑战、5 分钟、绑定 pk/address/purpose=login，
 *   写入 D1 `challenges`；发新挑战时惰性清理过期未消费记录。
 * - `POST /v1/auth/verify`：条件 UPDATE 原子消费（changes=1 才继续，成功与否都作废）、
 *   secp256k1 low-S 验签、首登同事务建 accounts（D1 batch）、签发 access/refresh。
 * - access token 校验（`resolveAccessToken`）。
 *
 * - `POST /v1/auth/refresh`：单批「建行 → 条件 UPDATE CAS → 标记旧 token 已用 →
 *   写后继/access」；10 分钟幂等窗内重放旧 token 返回同一后继与同一派生 access
 *   （后继以 AES-GCM 密文存 `refresh_rotations`，AAD 绑定
 *   `keel/refresh/v1 || old_hash || family_id`）；超窗/记录已清理/解密失败/旧格式
 *   记录（无 `r2:` 前缀）/派生 access 校验失败一律吊销整个 family（失败关闭）。
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";

import { deriveAddress } from "./address";
import { isAccountDeleting } from "./account-delete-worker";
import { concatBytes, encodeBytes, encodeMap, encodeText, encodeUint } from "./cbor";
import {
  CHALLENGE_RATE_LIMIT,
  CHALLENGE_TTL_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  RATE_LIMIT_WINDOW_MS,
  REFRESH_ADDRESS_RATE_LIMIT,
  REFRESH_IDEMPOTENCY_WINDOW_MS,
  REFRESH_IP_RATE_LIMIT,
  WS_HUB_NAME,
  parseClientPlatform,
} from "./config";
import type { ClientPlatform, Env } from "./config";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import { forbidden, invalidRequest, unauthorized } from "./errors";
import { assertOnlyKeys, jsonResponse, parseJsonObject } from "./http";
import { clientIp, enforceRateLimit } from "./ratelimit";
import { openToken, sealAad, sealToken, toUint8Array } from "./seal";
import {
  ACCESS_TTL_MS,
  REFRESH_TTL_MS,
  randomToken,
  sha256Hex,
} from "./tokens";

const CHALLENGE_BYTES = 32;
const COMPRESSED_PK_BYTES = 33;
const COMPACT_SIG_BYTES = 64;
const LOGIN_DOMAIN = new TextEncoder().encode("keel/auth/v1");
/**
 * refresh 轮换密文前缀（v2）。明文为 `r2:<successor>`；胜者 access 由
 * `(old_hash, family_id, REFRESH_SEAL_KEY)` 经 HKDF-SHA256 确定性派生，重放时重新
 * 派生并复用既有 access_tokens 行，不再新增行或递增 issued_at。无前缀的旧格式
 * 记录（部署前遗留，最多存活 10 分钟）不做兼容：重放时按失败关闭吊销 family + 401。
 */
const REFRESH_SEAL_V2_PREFIX = "r2:";

export interface AccessContext {
  address: string;
  tokenHash: string;
  /** `x-keel-platform` 解析结果；只用于平台策略（如媒体会员门禁），不是鉴权依据。 */
  platform: ClientPlatform;
}
interface ChallengeRow {
  pk: string;
  challenge: string | null;
  address: string | null;
  purpose: string;
  issued_at: number;
  iat: number | null;
  expires_at: number;
  consumed_at: number | null;
}

/** 登录签名原文：UTF8("keel/auth/v1") || 0x00 || canonical_cbor。 */
export function loginSigningBytes(input: {
  publicKey: Uint8Array;
  challenge: Uint8Array;
  iat: number;
}): Uint8Array {
  const payload = encodeMap([
    ["act", encodeText("login")],
    ["pk", encodeBytes(input.publicKey)],
    ["ch", encodeBytes(input.challenge)],
    ["iat", encodeUint(input.iat)],
  ]);
  return concatBytes(LOGIN_DOMAIN, new Uint8Array([0x00]), payload);
}

/**
 * 登录签名校验的唯一入口（冻结稿 2026-12-09：`iat` 已冻结）。
 *
 * 签名对象/编码/验签参数只在这里实现，后续格式变更只改本函数。
 * 当前口径：`act/pk/ch/iat`、规范 CBOR、域标签 `keel/auth/v1`、
 * SHA-256 prehash、low-S、64B compact r‖s。
 */
export function verifyLoginSignature(input: {
  signature: Uint8Array;
  publicKey: Uint8Array;
  challenge: Uint8Array;
  iat: number;
}): boolean {
  const signingBytes = loginSigningBytes({
    publicKey: input.publicKey,
    challenge: input.challenge,
    iat: input.iat,
  });
  return secp256k1.verify(input.signature, signingBytes, input.publicKey);
}

export async function handleChallenge(
  request: Request,
  env: Env,
): Promise<Response> {
  const body = await parseJsonObject(request);
  // `purpose` 可选：默认 login；账号删除固定 delete，challenge 与用途绑定不可跨用途重放。
  assertOnlyKeys(body, ["pk", "purpose"]);

  const purposeValue = body.purpose;
  if (purposeValue !== undefined && purposeValue !== "login" && purposeValue !== "delete") {
    throw invalidRequest("purpose must be login or delete");
  }
  const purpose = purposeValue ?? "login";

  const pk = body.pk;
  if (typeof pk !== "string" || pk === "") {
    throw invalidRequest("pk is required (base64url compressed public key)");
  }

  let pkBytes: Uint8Array;
  try {
    pkBytes = base64UrlDecode(pk);
  } catch {
    throw invalidRequest("pk must be base64url without padding");
  }
  if (
    pkBytes.length !== COMPRESSED_PK_BYTES ||
    (pkBytes[0] !== 0x02 && pkBytes[0] !== 0x03)
  ) {
    throw invalidRequest("pk must be a 33-byte compressed secp256k1 public key");
  }

  const address = deriveAddress(pkBytes);
  await enforceRateLimit(
    env,
    "auth_challenge",
    `${clientIp(request)}|${address}`,
    CHALLENGE_RATE_LIMIT,
    RATE_LIMIT_WINDOW_MS,
  );
  if (await isAccountDeleting(env, address)) {
    throw forbidden();
  }

  const challengeBytes = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES));
  const challengeId = crypto.randomUUID();
  const issuedAtMs = Date.now();
  const iat = Math.floor(issuedAtMs / 1000);
  const expiresAt = issuedAtMs + CHALLENGE_TTL_MS;

  // 冻结稿 §3.4：过期未消费挑战读时惰性删除。
  await env.DB.prepare(
    "DELETE FROM challenges WHERE expires_at <= ? AND consumed_at IS NULL",
  )
    .bind(issuedAtMs)
    .run();

  await env.DB.prepare(
    `INSERT INTO challenges
       (challenge_id, pk, challenge, address, purpose, issued_at, iat, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      challengeId,
      base64UrlEncode(pkBytes),
      base64UrlEncode(challengeBytes),
      address,
      purpose,
      issuedAtMs,
      iat,
      expiresAt,
    )
    .run();

  return jsonResponse({
    challengeId,
    challenge: base64UrlEncode(challengeBytes),
    iat,
    expiresAt,
    purpose,
  });
}

export async function handleVerify(
  request: Request,
  env: Env,
): Promise<Response> {
  const body = await parseJsonObject(request);
  // HTTP 契约字段是 `sig`（messaging-v1-draft.md §1）；IPC 的 `session_login.signature`
  // 是另一层字段，不要混用。
  assertOnlyKeys(body, ["challengeId", "sig"]);

  const { challengeId, sig } = body;
  if (typeof challengeId !== "string" || challengeId === "") {
    throw invalidRequest("challengeId is required");
  }
  if (typeof sig !== "string" || sig === "") {
    throw invalidRequest("sig is required (base64url, 64-byte r||s)");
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

  const row = await env.DB.prepare(
    `SELECT pk, challenge, address, purpose, issued_at, iat, expires_at, consumed_at
       FROM challenges WHERE challenge_id = ?`,
  )
    .bind(challengeId)
    .first<ChallengeRow>();

  if (row === null || row.purpose !== "login" || row.challenge === null) {
    throw unauthorized();
  }

  const now = Date.now();
  // 冻结稿 §3.4：首次 verify 用单条条件更新原子消费，验签成功与否都作废。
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

  // 冻结稿：iat 只认挑战记录值，客户端不能自选。
  const iat = row.iat ?? Math.floor(row.issued_at / 1000);
  if (iat !== Math.floor(row.issued_at / 1000)) {
    throw unauthorized();
  }
  const verified = verifyLoginSignature({
    signature: sigBytes,
    publicKey: pkBytes,
    challenge: challengeBytes,
    iat,
  });
  if (!verified) {
    throw unauthorized();
  }

  const address = deriveAddress(pkBytes);
  if (row.address !== null && row.address !== address) {
    throw unauthorized();
  }
  if (await isAccountDeleting(env, address)) {
    throw forbidden();
  }

  // 首登即注册：同一 D1 batch 内建账号/更新状态、吊销旧 refresh family、写 token。
  // 每条写入带 NOT EXISTS active 删除任务条件，防与 worker 收尾竞态重建账号/凭证。
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  // access 的 issued_at 严格大于该地址既有 token：顶号后旧 token 必被 WS 4409 拦下，
  // 新 token 又不会因同毫秒相等被误判（见 Mailbox.sessionReplaced）。
  const maxIssued = await env.DB.prepare(
    "SELECT MAX(issued_at) AS max_issued FROM access_tokens WHERE address = ?",
  )
    .bind(address)
    .first<{ max_issued: number | null }>();
  const accessIssuedAt = Math.max(now, (maxIssued?.max_issued ?? 0) + 1);
  const accessExpiresAt = accessIssuedAt + ACCESS_TTL_MS;
  const refreshExpiresAt = now + REFRESH_TTL_MS;
  const accessTokenHash = await sha256Hex(accessToken);
  const refreshTokenHash = await sha256Hex(refreshToken);
  const familyId = crypto.randomUUID();

  const existing = await env.DB.prepare(
    "SELECT 1 AS found FROM accounts WHERE address = ?",
  )
    .bind(address)
    .first<{ found: number }>();
  const isNewAccount = existing === null;

  const notDeleting = `NOT EXISTS (
    SELECT 1 FROM deletion_jobs WHERE address = ? AND status IN ('pending', 'running')
  )`;
  const loginResults = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO accounts (address, updated_at)
       SELECT ?, ? WHERE ${notDeleting}`,
    ).bind(address, now, address),
    // MVP 单设备：新登录吊销该地址此前所有 refresh family（冻结稿 §4）。
    env.DB.prepare(
      `UPDATE refresh_tokens SET revoked_at = ?
        WHERE address = ? AND revoked_at IS NULL AND ${notDeleting}`,
    ).bind(now, address, address),
    env.DB.prepare(
      `INSERT INTO refresh_tokens
         (token_hash, family_id, address, issued_at, expires_at)
       SELECT ?, ?, ?, ?, ? WHERE ${notDeleting}`,
    ).bind(refreshTokenHash, familyId, address, now, refreshExpiresAt, address),
    env.DB.prepare(
      `INSERT INTO access_tokens (token_hash, address, issued_at, expires_at)
       SELECT ?, ?, ?, ? WHERE ${notDeleting}`,
    ).bind(accessTokenHash, address, accessIssuedAt, accessExpiresAt, address),
    // D31：新登录（顶号/重登）同批清空该地址全部推送登记。
    env.DB.prepare(
      `DELETE FROM push_tokens WHERE address = ? AND ${notDeleting}`,
    ).bind(address, address),
  ]);
  if (
    (loginResults[2]?.meta.changes ?? 0) !== 1 ||
    (loginResults[3]?.meta.changes ?? 0) !== 1
  ) {
    throw forbidden();
  }

  // 顶号失败日志要能在日志里定位到地址又不泄露原文：只记 SHA-256 前 16 位。
  const addressTag = (await sha256Hex(address)).slice(0, 16);

  // 新登录替换该地址的旧 WS 连接（4409）；best-effort，失败不影响登录。
  try {
    const hub = env.MAILBOX.get(env.MAILBOX.idFromName(WS_HUB_NAME));
    await hub.sessionReplaced(address, accessIssuedAt);
  } catch (error) {
    // best-effort：失败只记日志，便于排查「顶号未生效」；不含 token 或地址全文。
    const message = (error instanceof Error ? error.message : String(error)).replace(
      /\s+/g,
      " ",
    );
    console.warn(
      `[keel-server] session_replaced_failed scope=login hub=${WS_HUB_NAME} address_sha256_16=${addressTag} error=${message}`,
    );
  }

  return jsonResponse({
    address,
    accessToken,
    accessExpiresAt,
    refreshToken,
    refreshExpiresAt,
    isNewAccount,
  });
}

interface RefreshRow {
  family_id: string;
  address: string;
  expires_at: number;
  rotated_at: number | null;
  revoked_at: number | null;
}

async function revokeFamily(env: Env, familyId: string, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
    ).bind(now, familyId),
    env.DB.prepare("DELETE FROM refresh_rotations WHERE family_id = ?").bind(
      familyId,
    ),
  ]);
}

/** HKDF 域分离标签：与 `seal.ts` 的 AES-GCM 直接密钥使用完全分开。 */
const ACCESS_DERIVE_DOMAIN = "keel/access/v1";
const ACCESS_DERIVE_SALT = new TextEncoder().encode(ACCESS_DERIVE_DOMAIN);
const ACCESS_DERIVE_INFO_PREFIX = new TextEncoder().encode(
  `${ACCESS_DERIVE_DOMAIN}\u0000`,
);

/**
 * 幂等窗内可重放的 access token：HKDF-SHA256 派生（32B → base64url 43 字符，
 * 256 位，与 `randomToken(32)` 同形态）。
 *
 * - IKM：`REFRESH_SEAL_KEY` 的 32B 原始密钥（仅作 HKDF 根密钥，绝不当 access 用）；
 * - salt：固定域标签 `UTF8("keel/access/v1")`（与 refresh 密封的 AES-GCM 流隔离）；
 * - info：`UTF8("keel/access/v1\0") || UTF8(old_hash) || 0x00 || UTF8(family_id)`；
 * - 输出长度 256 位；同一 `(old_hash, family_id)` 稳定相同，不同 old_hash 或
 *   family 的 info 不同 → 输出不同。库中仍只存 access 的 SHA-256 hash。
 * 失败语义（key 缺失/非法或派生异常，均为失败关闭、不签发/不泄露）：
 * - 胜者路径（`handleRefresh` 首次轮换）不捕获本函数抛错，写入前直接进入全局错误
 *   处理 → HTTP 500 `internal`；
 * - 重放路径（`replayOrRevoke`）捕获后吊销整个 family → HTTP 401 `unauthorized`。
 */
export async function deriveReplayAccessToken(
  env: Env,
  oldHash: string,
  familyId: string,
): Promise<string> {
  const raw = env.REFRESH_SEAL_KEY;
  if (raw === undefined || raw === "") {
    throw new Error("REFRESH_SEAL_KEY is not configured");
  }
  const keyBytes = base64UrlDecode(raw);
  if (keyBytes.length !== 32) {
    throw new Error("REFRESH_SEAL_KEY must be 32 bytes (base64url)");
  }
  const key = await crypto.subtle.importKey("raw", keyBytes, "HKDF", false, [
    "deriveBits",
  ]);
  const info = concatBytes(
    ACCESS_DERIVE_INFO_PREFIX,
    new TextEncoder().encode(oldHash),
    new Uint8Array([0x00]),
    new TextEncoder().encode(familyId),
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: ACCESS_DERIVE_SALT, info },
    key,
    256,
  );
  return base64UrlEncode(new Uint8Array(bits));
}

/**
 * 10 分钟幂等窗内返回同一后继；窗已过或轮换记录已被清理 → 吊销 family + 401。
 *
 * 冻结稿 §4：旧 token hash 的 `rotated_at` 是永久的「已使用」标记，
 * `refresh_rotations` 清理后旧 hash 仍不得被当作新 refresh 接受。
 */
async function replayOrRevoke(
  env: Env,
  row: RefreshRow,
  oldHash: string,
  now: number,
): Promise<Response> {
  if (await isAccountDeleting(env, row.address)) {
    throw forbidden();
  }
  const rotation = await env.DB.prepare(
    `SELECT new_hash, new_token_ct, new_token_iv, rotation_id, idem_until
       FROM refresh_rotations WHERE old_hash = ?`,
  )
    .bind(oldHash)
    .first<{
      new_hash: string;
      new_token_ct: ArrayBuffer | number[];
      new_token_iv: ArrayBuffer | number[];
      rotation_id: string | null;
      idem_until: number;
    }>();

  if (
    rotation === null ||
    rotation.rotation_id === null ||
    rotation.idem_until <= now
  ) {
    await revokeFamily(env, row.family_id, now);
    throw unauthorized();
  }

  let sealedPayload: string;
  try {
    sealedPayload = await openToken(
      env,
      toUint8Array(rotation.new_token_iv),
      toUint8Array(rotation.new_token_ct),
      sealAad(oldHash, row.family_id),
    );
  } catch {
    await revokeFamily(env, row.family_id, now);
    throw unauthorized();
  }

  // 仅接受 v2 密文（`r2:<successor>`）；旧版在途记录无前缀，失败关闭（吊销 family）。
  if (!sealedPayload.startsWith(REFRESH_SEAL_V2_PREFIX)) {
    await revokeFamily(env, row.family_id, now);
    throw unauthorized();
  }
  const successorToken = sealedPayload.slice(REFRESH_SEAL_V2_PREFIX.length);
  if ((await sha256Hex(successorToken)) !== rotation.new_hash) {
    await revokeFamily(env, row.family_id, now);
    throw unauthorized();
  }

  // 窗内重放：重新派生胜者同一 access，不新增 access_tokens 行、不递增 issued_at；
  // 必须命中同一 hash 的既有行且属于本地址、未吊销、未过期、仍是该地址最新签发
  // （issued_at == MAX）；后继再轮换后旧 access 已非最新 → 失败关闭吊销 family。
  let accessToken: string;
  try {
    accessToken = await deriveReplayAccessToken(env, oldHash, row.family_id);
  } catch {
    await revokeFamily(env, row.family_id, now);
    throw unauthorized();
  }
  const accessHash = await sha256Hex(accessToken);
  const accessRow = await env.DB.prepare(
    `SELECT a.token_hash, a.address, a.expires_at, a.revoked_at,
            a.issued_at = (
              SELECT MAX(a2.issued_at) FROM access_tokens a2 WHERE a2.address = a.address
            ) AS is_latest
       FROM access_tokens a WHERE a.token_hash = ?`,
  )
    .bind(accessHash)
    .first<{
      token_hash: string;
      address: string;
      expires_at: number;
      revoked_at: number | null;
      is_latest: number | null;
    }>();
  if (
    accessRow === null ||
    accessRow.token_hash !== accessHash ||
    accessRow.address !== row.address ||
    accessRow.revoked_at !== null ||
    accessRow.expires_at <= now ||
    accessRow.is_latest !== 1
  ) {
    await revokeFamily(env, row.family_id, now);
    throw unauthorized();
  }

  return jsonResponse({
    address: row.address,
    accessToken,
    accessExpiresAt: accessRow.expires_at,
    refreshToken: successorToken,
    refreshExpiresAt: row.expires_at,
  });
}

export async function handleRefresh(
  request: Request,
  env: Env,
): Promise<Response> {
  // 限流先于解析：非法/未知 token 请求同样消耗 IP 配额（失败关闭）。
  await enforceRateLimit(
    env,
    "auth_refresh_ip",
    clientIp(request),
    REFRESH_IP_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );
  const body = await parseJsonObject(request);
  assertOnlyKeys(body, ["refreshToken"]);

  const refreshToken = body.refreshToken;
  if (typeof refreshToken !== "string" || refreshToken === "") {
    throw invalidRequest("refreshToken is required");
  }

  const now = Date.now();
  const oldHash = await sha256Hex(refreshToken);

  // 冻结稿 §4：10 分钟幂等窗；过期轮换记录读时清理（Cron 兜底见 scheduled）。
  await env.DB.prepare("DELETE FROM refresh_rotations WHERE idem_until <= ?")
    .bind(now)
    .run();

  const row = await env.DB.prepare(
    "SELECT family_id, address, expires_at, rotated_at, revoked_at FROM refresh_tokens WHERE token_hash = ?",
  )
    .bind(oldHash)
    .first<RefreshRow>();

  if (row !== null) {
    // 按地址独立限流；key 用地址 SHA-256，不把地址明文写入 rate_counters。
    await enforceRateLimit(
      env,
      "auth_refresh_address",
      await sha256Hex(row.address),
      REFRESH_ADDRESS_RATE_LIMIT,
      RATE_LIMIT_MINUTE_WINDOW_MS,
    );
  }
  if (row === null || row.revoked_at !== null || row.expires_at <= now) {
    throw unauthorized();
  }
  if (await isAccountDeleting(env, row.address)) {
    throw forbidden();
  }

  // 旧 token 已被使用：只允许 10 分钟幂等重放；记录已清理则按复用处理。
  if (row.rotated_at !== null) {
    return replayOrRevoke(env, row, oldHash, now);
  }

  // 冻结稿 §4 单批顺序：
  //   建行（rotation_id=NULL, idem_until=now+10 分钟）→ 条件 UPDATE CAS 写入赢家与后继
  //   → 标记旧 token 已用 → 以 rotation_id 为条件写后继/access。
  // 输家不写任何行；同一批提交后读胜者行返回同一后继。
  const rotationId = crypto.randomUUID();
  const successor = randomToken(32);
  const successorHash = await sha256Hex(successor);
  const refreshExpiresAt = row.expires_at; // 30 天绝对上限：轮换不延长
  // 与重放路径同一确定性派生：胜者与窗内重放返回同一 access，重放不再新增行。
  // 此处不 catch：派生失败在写入前抛错 → 全局 500 internal（失败关闭）。
  const accessToken = await deriveReplayAccessToken(
    env,
    oldHash,
    row.family_id,
  );
  const maxAccessIssued = await env.DB.prepare(
    "SELECT MAX(issued_at) AS max_issued FROM access_tokens WHERE address = ?",
  )
    .bind(row.address)
    .first<{ max_issued: number | null }>();
  const accessIssuedAt = Math.max(now, (maxAccessIssued?.max_issued ?? 0) + 1);
  const accessExpiresAt = accessIssuedAt + ACCESS_TTL_MS;
  const accessHash = await sha256Hex(accessToken);
  const sealed = await sealToken(
    env,
    `${REFRESH_SEAL_V2_PREFIX}${successor}`,
    sealAad(oldHash, row.family_id),
  );
  const idemUntil = now + REFRESH_IDEMPOTENCY_WINDOW_MS;

  const notDeleting = `NOT EXISTS (
    SELECT 1 FROM deletion_jobs WHERE address = ? AND status IN ('pending', 'running')
  )`;
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO refresh_rotations (old_hash, rotation_id, idem_until)
       SELECT ?, NULL, ? WHERE ${notDeleting}`,
    ).bind(oldHash, idemUntil, row.address),
    env.DB.prepare(
      `UPDATE refresh_rotations
          SET rotation_id = ?, family_id = ?, new_hash = ?, new_token_ct = ?,
              new_token_iv = ?, rotated_at = ?, idem_until = ?
        WHERE old_hash = ? AND rotation_id IS NULL AND idem_until > ?
          AND NOT EXISTS (
            SELECT 1 FROM refresh_tokens WHERE family_id = ? AND revoked_at IS NOT NULL
          )
          AND ${notDeleting}`,
    ).bind(
      rotationId,
      row.family_id,
      successorHash,
      sealed.ciphertext,
      sealed.iv,
      now,
      idemUntil,
      oldHash,
      now,
      row.family_id,
      row.address,
    ),
    env.DB.prepare(
      `UPDATE refresh_tokens SET rotated_at = ?
        WHERE token_hash = ? AND rotated_at IS NULL AND revoked_at IS NULL
          AND (SELECT rotation_id FROM refresh_rotations WHERE old_hash = ?) = ?
          AND ${notDeleting}`,
    ).bind(now, oldHash, oldHash, rotationId, row.address),
    env.DB.prepare(
      `INSERT INTO refresh_tokens
         (token_hash, family_id, address, issued_at, expires_at)
       SELECT ?, ?, ?, ?, ?
       WHERE (SELECT rotation_id FROM refresh_rotations WHERE old_hash = ?) = ?
         AND ${notDeleting}`,
    ).bind(
      successorHash,
      row.family_id,
      row.address,
      now,
      refreshExpiresAt,
      oldHash,
      rotationId,
      row.address,
    ),
    env.DB.prepare(
      `INSERT INTO access_tokens (token_hash, address, issued_at, expires_at)
       SELECT ?, ?, ?, ?
       WHERE (SELECT rotation_id FROM refresh_rotations WHERE old_hash = ?) = ?
         AND ${notDeleting}`,
    ).bind(
      accessHash,
      row.address,
      accessIssuedAt,
      accessExpiresAt,
      oldHash,
      rotationId,
      row.address,
    ),
  ]);

  if ((results[1]?.meta.changes ?? 0) === 1) {
    return jsonResponse({
      address: row.address,
      accessToken,
      accessExpiresAt,
      refreshToken: successor,
      refreshExpiresAt,
    });
  }
  if (await isAccountDeleting(env, row.address)) {
    throw forbidden();
  }

  // 输家：并发请求或已过窗；只有 10 分钟窗内、胜者记录完整时返回同一后继。
  return replayOrRevoke(env, row, oldHash, now);
}

export interface ResolveAccessOptions {
  /**
   * membership submit / push 路由专用：pending/running 删除期间仍放行到 handler，
   * 由 handler 返回 409 `conflict`；其余 access 路由默认 401 `unauthorized`。
   */
  allowDeleting?: boolean;
}

/** 校验 `Authorization: Bearer <access>` 并返回调用地址（冻结稿 §4）。 */
export async function resolveAccessToken(
  request: Request,
  env: Env,
  options: ResolveAccessOptions = {},
): Promise<AccessContext> {
  const header = request.headers.get("authorization");
  if (header === null) throw unauthorized();

  const parts = header.trim().split(/\s+/);
  if (
    parts.length !== 2 ||
    parts[0]?.toLowerCase() !== "bearer" ||
    parts[1] === undefined ||
    parts[1] === ""
  ) {
    throw unauthorized();
  }

  const tokenHash = await sha256Hex(parts[1]);
  const row = await env.DB.prepare(
    `SELECT a.address, a.expires_at, a.revoked_at,
            EXISTS(
              SELECT 1 FROM deletion_jobs d
               WHERE d.address = a.address AND d.status IN ('pending', 'running')
            ) AS deleting
       FROM access_tokens a WHERE a.token_hash = ?`,
  )
    .bind(tokenHash)
    .first<{
      address: string;
      expires_at: number;
      revoked_at: number | null;
      deleting: number | null;
    }>();

  if (row === null || row.revoked_at !== null || row.expires_at <= Date.now()) {
    throw unauthorized();
  }
  if (row.deleting === 1 && options.allowDeleting !== true) {
    throw unauthorized();
  }
  return {
    address: row.address,
    tokenHash,
    platform: parseClientPlatform(request.headers.get("x-keel-platform")),
  };
}

/**
 * 与 `resolveAccessToken` 相同，但只接受该地址当前最新签发的 access token
 * （`issued_at == MAX(issued_at)`；verify/refresh 保证同地址 `issued_at` 严格递增）。
 * 用于 `/v1/devices/push`：顶号或 refresh 后的旧 access 不能重新登记推送。
 */
export async function resolveLatestAccessToken(
  request: Request,
  env: Env,
  options: ResolveAccessOptions = {},
): Promise<AccessContext> {
  const auth = await resolveAccessToken(request, env, options);
  const row = await env.DB.prepare(
    `SELECT a1.issued_at = (
              SELECT MAX(a2.issued_at) FROM access_tokens a2 WHERE a2.address = a1.address
            ) AS is_latest
       FROM access_tokens a1 WHERE a1.token_hash = ?`,
  )
    .bind(auth.tokenHash)
    .first<{ is_latest: number | null }>();
  if (row === null || row.is_latest !== 1) {
    throw unauthorized();
  }
  return auth;
}

/**
 * WS 首帧 `auth` 的 access token 校验（契约 §9）。
 *
 * 成功返回地址与过期时间（毫秒），供 `auth_ok { accessExpiresAt }` 使用；
 * 任何失败返回 null，由调用方发 `error{AUTH_FAILED}` + 4401。
 */
export async function resolveWsAccessToken(
  token: string,
  env: Env,
): Promise<{ address: string; accessExpiresAt: number; issuedAt: number } | null> {
  if (token === "") return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT a.address, a.issued_at, a.expires_at, a.revoked_at,
            EXISTS(
              SELECT 1 FROM deletion_jobs d
               WHERE d.address = a.address AND d.status IN ('pending', 'running')
            ) AS deleting
       FROM access_tokens a WHERE a.token_hash = ?`,
  )
    .bind(tokenHash)
    .first<{
      address: string;
      issued_at: number;
      expires_at: number;
      revoked_at: number | null;
      deleting: number | null;
    }>();
  if (
    row === null ||
    row.revoked_at !== null ||
    row.expires_at <= Date.now() ||
    row.deleting === 1
  ) {
    return null;
  }
  return {
    address: row.address,
    accessExpiresAt: row.expires_at,
    issuedAt: row.issued_at,
  };
}
