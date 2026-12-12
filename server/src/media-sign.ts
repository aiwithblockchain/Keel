/**
 * S6 媒体签名与下载（media-v3 契约 §4.2/§4.3，R2_MEDIA_PLAN.md）。
 *
 * - `POST /v1/media/{mediaId}/sign`：owner/recipient 两方之一且 `state='active'` 才签；
 *   其他（含不存在、无权、acked）一律 404，响应体与真正不存在一致（仅 requestId 不同）；
 *   `state='expired'` 或 tombstone expired → 410 `media_expired`。
 * - `GET /m/{key}?exp=&kid=&sig=`：无 access；exp/kid/sig 任一校验失败 → 404，
 *   与对象不存在不可区分。通过后 tombstone 优先：acked → 404、expired → 410；
 *   否则 active 行 + R2 对象 → 200/206/304。
 *
 * 签名：HMAC-SHA256(secret, `keel/media/v1\0<mediaId>\0<exp>`)，带 `kid`（sha256(secret)
 * 前 8 字节 base64url）以支持双 key 轮换；比较常量时间。URL 与密文一律不写日志。
 */
import type { AccessContext } from "./auth";
import {
  MEDIA_SIGN_RATE_LIMIT,
  MEDIA_SIGN_TTL_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
} from "./config";
import type { Env } from "./config";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import { mediaExpired, notFound } from "./errors";
import { jsonResponse } from "./http";
import { enforceRateLimit } from "./ratelimit";

/** 签名输入的域分隔前缀（契约：`keel/media/v1\0key\0exp`）。 */
const MEDIA_SIGN_DOMAIN = "keel/media/v1";

const MEDIA_ID_BYTES = 32;

interface MediaSignRow {
  owner: string;
  recipient: string;
  state: string;
  expires_at: number;
}

interface SigningKey {
  /** sha256(secret) 前 8 字节 base64url。 */
  kid: string;
  secret: Uint8Array;
}

/** 签名原文：`keel/media/v1\0<mediaId>\0<exp>`（UTF-8，`\0` 为 0x00）。 */
export function signingMessage(mediaId: string, exp: number): Uint8Array {
  return new TextEncoder().encode(
    `${MEDIA_SIGN_DOMAIN}\u0000${mediaId}\u0000${exp}`,
  );
}

export async function hmacSha256(
  secret: Uint8Array,
  message: Uint8Array,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, message);
  return new Uint8Array(signature);
}

/** 签名单条 URL 的 `sig`（base64url 无填充）。 */
export async function signMediaPath(
  secret: Uint8Array,
  mediaId: string,
  exp: number,
): Promise<string> {
  return base64UrlEncode(await hmacSha256(secret, signingMessage(mediaId, exp)));
}

/** `kid` = sha256(secret) 前 8 字节 base64url（11 字符）。 */
export async function mediaKeyId(secret: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", secret);
  return base64UrlEncode(new Uint8Array(digest).slice(0, 8));
}

/** 常量时间比较（长度不同直接 false）。 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

/** 32B base64url secret；缺失/非法/长度不符 → `null`（调用方失败关闭）。 */
export function decodeSigningSecret(raw: string | undefined): Uint8Array | null {
  if (raw === undefined || raw.trim() === "") return null;
  try {
    const bytes = base64UrlDecode(raw.trim());
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

/** 读取当前与下一把 key；顺序即优先顺序（签名只用第一把）。 */
export async function loadSigningKeys(
  env: Pick<Env, "MEDIA_URL_SIGNING_KEY" | "MEDIA_URL_SIGNING_KEY_NEXT">,
): Promise<SigningKey[]> {
  const keys: SigningKey[] = [];
  for (const raw of [env.MEDIA_URL_SIGNING_KEY, env.MEDIA_URL_SIGNING_KEY_NEXT]) {
    const secret = decodeSigningSecret(raw);
    if (secret !== null) {
      keys.push({ kid: await mediaKeyId(secret), secret });
    }
  }
  return keys;
}

/** mediaId = 32B base64url（43 字符）；非法与不存在同样按 404 处理。 */
function isValidMediaId(raw: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) return false;
  try {
    return base64UrlDecode(raw).length === MEDIA_ID_BYTES;
  } catch {
    return false;
  }
}

async function loadMediaRow(
  env: Env,
  mediaId: string,
): Promise<MediaSignRow | null> {
  return await env.DB.prepare(
    "SELECT owner, recipient, state, expires_at FROM media_objects WHERE media_id = ?",
  )
    .bind(mediaId)
    .first<MediaSignRow>();
}

export async function handleMediaSign(
  mediaId: string,
  request: Request,
  env: Env,
  auth: AccessContext,
): Promise<Response> {
  const now = Date.now();
  await enforceRateLimit(
    env,
    "media_sign_sender",
    auth.address,
    MEDIA_SIGN_RATE_LIMIT,
    RATE_LIMIT_MINUTE_WINDOW_MS,
  );

  const row = isValidMediaId(mediaId) ? await loadMediaRow(env, mediaId) : null;
  // 不存在 / 无权 / acked：状态码与响应体完全一致（仅 requestId 不同），不可区分。
  if (row === null) throw notFound();
  if (auth.address !== row.owner && auth.address !== row.recipient) {
    throw notFound();
  }
  // 读时过期判定（不改行、不写库）：cron 尚未处理时也必须 410；边界视为已过期。
  if (row.state === "expired" || row.expires_at <= now) throw mediaExpired();
  if (row.state !== "active") throw notFound();

  const keys = await loadSigningKeys(env);
  const current = keys[0];
  if (current === undefined) {
    // secret 缺失/非法：失败关闭（500 internal，不泄露细节）。
    throw new Error("MEDIA_URL_SIGNING_KEY missing or invalid");
  }

  const exp = now + MEDIA_SIGN_TTL_MS;
  const sig = await signMediaPath(current.secret, mediaId, exp);
  const origin = new URL(request.url).origin;
  return jsonResponse({
    url: `${origin}/m/${mediaId}?exp=${exp}&kid=${current.kid}&sig=${sig}`,
    expiresAt: exp,
  });
}

interface ActiveMediaRow {
  state: string;
  ciphertext_size: number;
  ciphertext_sha256: string;
  expires_at: number;
}

async function loadTombstone(env: Env, mediaId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT state FROM media_tombstones WHERE media_id = ?",
  )
    .bind(mediaId)
    .first<{ state: string }>();
  return row?.state ?? null;
}

async function loadActiveRow(
  env: Env,
  mediaId: string,
): Promise<ActiveMediaRow | null> {
  return await env.DB.prepare(
    `SELECT state, ciphertext_size, ciphertext_sha256, expires_at
       FROM media_objects WHERE media_id = ?`,
  )
    .bind(mediaId)
    .first<ActiveMediaRow>();
}

function matchesEtag(header: string, etag: string): boolean {
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  return trimmed.split(",").some((part) => {
    let value = part.trim();
    if (value.startsWith("W/")) value = value.slice(2);
    return value === etag;
  });
}

/** 单区间 Range：`bytes=a-b` / `bytes=a-` / `bytes=-n`；非法/多区间返回 null（整对象）。 */
function parseRange(
  header: string | null,
  size: number,
): { offset: number; length: number } | null {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return null;
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (startRaw === "" && endRaw === "") return null;
  if (startRaw === "") {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    const length = Math.min(suffix, size);
    return length === 0 ? null : { offset: size - length, length };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start >= size) return null;
  if (endRaw === "") return { offset: start, length: size - start };
  const end = Number(endRaw);
  if (!Number.isSafeInteger(end) || end < start) return null;
  const clampedEnd = Math.min(end, size - 1);
  return { offset: start, length: clampedEnd - start + 1 };
}

export async function handleMediaDownload(
  mediaId: string,
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  const expRaw = url.searchParams.get("exp");
  const kid = url.searchParams.get("kid");
  const sig = url.searchParams.get("sig");
  if (expRaw === null || kid === null || sig === null) throw notFound();
  if (!/^\d{1,16}$/.test(expRaw)) throw notFound();
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp <= Date.now()) throw notFound();
  if (!isValidMediaId(mediaId)) throw notFound();

  const keys = await loadSigningKeys(env);
  const key = keys.find((candidate) => candidate.kid === kid);
  if (key === undefined) throw notFound();

  let provided: Uint8Array;
  try {
    provided = base64UrlDecode(sig);
  } catch {
    throw notFound();
  }
  const expected = await hmacSha256(key.secret, signingMessage(mediaId, exp));
  if (!timingSafeEqual(provided, expected)) throw notFound();

  const tombstone = await loadTombstone(env, mediaId);
  if (tombstone === "expired") throw mediaExpired();
  if (tombstone !== null) throw notFound();

  const row = await loadActiveRow(env, mediaId);
  if (row === null) throw notFound();
  // 读时过期判定（不改行、不写库）：cron 尚未处理时也必须 410；边界视为已过期。
  if (row.state === "expired" || row.expires_at <= Date.now()) {
    throw mediaExpired();
  }
  if (row.state !== "active") throw notFound();

  const etag = `"${row.ciphertext_sha256}"`;
  const cacheControl = "private, no-store";
  const securityHeaders = {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch !== null && matchesEtag(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: { etag, "cache-control": cacheControl, ...securityHeaders },
    });
  }

  const range = parseRange(request.headers.get("range"), row.ciphertext_size);
  const object = await env.MEDIA.get(
    `m/${mediaId}`,
    range === null
      ? undefined
      : { range: { offset: range.offset, length: range.length } },
  );
  if (object === null) throw notFound();

  const headers = new Headers({
    "content-type": "application/octet-stream",
    "cache-control": cacheControl,
    etag,
    "accept-ranges": "bytes",
    ...securityHeaders,
  });

  if (range === null) {
    headers.set("content-length", String(object.size));
    return new Response(object.body, { status: 200, headers });
  }

  headers.set("content-length", String(range.length));
  headers.set(
    "content-range",
    `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`,
  );
  return new Response(object.body, { status: 206, headers });
}
