/**
 * 不透明 token（冻结稿 §4）：
 * - access：10–15 分钟内有效（本实现取 12 分钟），仅存 core 内存；
 * - refresh：256 位不透明、30 天绝对上限，服务端只存 hash。
 *
 * 服务端数据库中只出现 hash；token 原文只出现在响应里，不进日志。
 */

export const ACCESS_TTL_MS = 12 * 60 * 1000;

export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 32 字节随机 token，base64url 无填充（43 字符 = 256 位）。 */
export function randomToken(byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/** SHA-256 → 小写 hex；服务端只存这个值。 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}
