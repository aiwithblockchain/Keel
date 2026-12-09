/**
 * refresh 后继 token 的 AES-256-GCM 密封（冻结稿 §4 的有意例外）。
 *
 * - key：`REFRESH_SEAL_KEY`（32B base64url；Worker secret / .dev.vars）。
 * - IV：每次 12B 随机，独立存 `refresh_rotations.new_token_iv`，nonce 不得复用。
 * - AAD：`UTF8("keel/refresh/v1") || old_hash || family_id`（冻结稿 §4 精确值），
 *   密文不能跨轮换/跨 family 复用。
 * - `new_token_ct` 只存 ciphertext + tag；明文与密文都不得进日志。
 */
import type { Env } from "./config";
import { base64UrlDecode } from "./encoding";

export const SEAL_IV_BYTES = 12;
const KEY_BYTES = 32;
const AAD_PREFIX = "keel/refresh/v1";

async function importSealKey(env: Env): Promise<CryptoKey> {
  const raw = env.REFRESH_SEAL_KEY;
  if (raw === undefined || raw === "") {
    throw new Error("REFRESH_SEAL_KEY is not configured");
  }
  const keyBytes = base64UrlDecode(raw);
  if (keyBytes.length !== KEY_BYTES) {
    throw new Error("REFRESH_SEAL_KEY must be 32 bytes (base64url)");
  }
  return crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** AAD：UTF8("keel/refresh/v1") || old_hash || family_id（无分隔符，冻结稿 §4）。 */
export function sealAad(oldHash: string, familyId: string): Uint8Array {
  return new TextEncoder().encode(`${AAD_PREFIX}${oldHash}${familyId}`);
}

export interface SealedToken {
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

export async function sealToken(
  env: Env,
  plaintext: string,
  aad: Uint8Array,
): Promise<SealedToken> {
  const key = await importSealKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(SEAL_IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  return { iv, ciphertext };
}

/** 解密；失败（key 错 / IV 或 AAD 不匹配 / 篡改）抛错。 */
export async function openToken(
  env: Env,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Promise<string> {
  if (iv.length !== SEAL_IV_BYTES) {
    throw new Error("invalid AES-GCM iv length");
  }
  const key = await importSealKey(env);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    ciphertext,
  );
  return new TextDecoder().decode(plaintext);
}

/** D1 BLOB 可能返回 ArrayBuffer 或 number[]；统一为 Uint8Array。 */
export function toUint8Array(value: ArrayBuffer | number[]): Uint8Array {
  return value instanceof ArrayBuffer ? new Uint8Array(value) : Uint8Array.from(value);
}
