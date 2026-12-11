/**
 * S6 媒体上传请求头与幂等判定（契约定稿口径，路由阶段 B 起接入）。
 *
 * 契约只定义逻辑字段（`uploadId` / `ciphertextSha256` / `to`），HTTP 头名固定为
 * `X-Keel-*`；`Content-Length` 即密文字节数，`Content-Type: application/octet-stream`。
 * 内部只引用本文件的常量，契约若再改名只改这里。
 *
 * 校验一律失败关闭，错误面沿用统一 400 `invalid_request`：
 * - 头部名大小写不敏感（`Headers.get` 语义），重复头会带逗号 → 字符集校验拒绝；
 * - `uploadId` 是对重试稳定的幂等键：1–128 个 `[A-Za-z0-9._-]`；
 * - `ciphertextSha256` **必须是小写 hex**（64 位），大写/混合大小写一律拒绝；
 * - `to` 为地址原文：仅做长度与字符集粗校验，canonical 解析由路由层 `parseAddress` 负责。
 *
 * 幂等（契约定稿）：同 `uploadId` + 同 `to` + 同 `sha` → 返回既有 `mediaId`；
 * 不同 `to` 或不同 `sha` → 409 `CONFLICT`，不得覆盖，重新加密必须换新 `uploadId`。
 */
import { invalidRequest } from "./errors";

export const MEDIA_UPLOAD_ID_HEADER = "X-Keel-Upload-Id";
export const MEDIA_CIPHERTEXT_SHA256_HEADER = "X-Keel-Ciphertext-Sha256";
export const MEDIA_TO_HEADER = "X-Keel-To";

/** 上传请求体固定为不透明密文字节；长度由 `Content-Length` 给出。 */
export const MEDIA_CONTENT_TYPE = "application/octet-stream";

/** uploadId：可见 ASCII 子集，1–128 字符（契约示例 `upload-1`）。 */
const UPLOAD_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** 密文 SHA-256：必须小写 hex（契约定稿）。 */
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** bech32m 地址只含字母数字；上限留足 `keelt1` 测试网前缀。 */
const TO_PATTERN = /^[A-Za-z0-9]{1,128}$/;

export interface MediaUploadHeaders {
  uploadId: string;
  /** 64 位小写 hex。 */
  ciphertextSha256: string;
  /** 地址原文（路由层转 canonical 后再落库/比较）。 */
  to: string;
}

function requiredHeader(request: Request, name: string): string {
  const value = request.headers.get(name)?.trim() ?? "";
  if (value === "") {
    throw invalidRequest(`Missing ${name} header`);
  }
  return value;
}

/**
 * 读取并校验上传请求头；非法即抛 400 `invalid_request`。
 * 地址合法性（canonical/版本/HRP）由路由层 `parseAddress` 再判。
 */
export function readMediaUploadHeaders(request: Request): MediaUploadHeaders {
  const uploadId = requiredHeader(request, MEDIA_UPLOAD_ID_HEADER);
  if (!UPLOAD_ID_PATTERN.test(uploadId)) {
    throw invalidRequest("Invalid upload id");
  }

  const sha256 = requiredHeader(request, MEDIA_CIPHERTEXT_SHA256_HEADER);
  if (!SHA256_HEX_PATTERN.test(sha256)) {
    throw invalidRequest("Invalid ciphertext sha256");
  }

  const to = requiredHeader(request, MEDIA_TO_HEADER);
  if (!TO_PATTERN.test(to)) {
    throw invalidRequest("Invalid recipient address");
  }

  return { uploadId, ciphertextSha256: sha256, to };
}

/**
 * 幂等命中判定：同一 `uploadId` 已有行时，只有 `recipient` 与 `ciphertext_sha256`
 * 都与本次完全一致才算同一次上传（返回既有 `mediaId`）；任一不同 → 409 `CONFLICT`。
 *
 * `existing.recipient` 与 `headers.to` 都必须是 canonical 地址（路由层先 `parseAddress`）。
 */
export function isSameMediaUpload(
  existing: { recipient: string; ciphertextSha256: string },
  headers: MediaUploadHeaders,
): boolean {
  return (
    existing.recipient === headers.to &&
    existing.ciphertextSha256 === headers.ciphertextSha256
  );
}
