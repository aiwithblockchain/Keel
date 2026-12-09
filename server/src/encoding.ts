/**
 * base64url 无填充编解码（冻结稿 §1：二进制字段一律 base64url 无填充）。
 *
 * workerd 提供 `atob` / `btoa`；这里只做 URL-safe 字符替换与填充容忍。
 */

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** 解码失败抛 `TypeError`，由调用方转为 400 `invalid_request`。 */
export function base64UrlDecode(text: string): Uint8Array {
  if (!BASE64URL_RE.test(text)) {
    throw new TypeError("Invalid base64url characters");
  }
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
