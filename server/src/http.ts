import { invalidRequest, payloadTooLarge } from "./errors";

/** JSON 请求体默认上限（auth 等小请求）。 */
export const DEFAULT_JSON_BODY_LIMIT_BYTES = 16 * 1024;

/** 消息发送请求体上限：64 KiB 信封 base64 后约 87 KiB，留余量。 */
export const MESSAGE_JSON_BODY_LIMIT_BYTES = 128 * 1024;

/**
 * 读请求体，超过上限立即 413（冻结稿 §2 `payload_too_large`）。
 *
 * 先看 `Content-Length`，再流式累计字节；不先读全量再判尺寸。
 */
async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw payloadTooLarge();
  }

  const body = request.body;
  if (body === null) return "";

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw payloadTooLarge();
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(merged);
}

/** JSON 响应（冻结稿 §1：所有响应 JSON）。 */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/**
 * 读取 JSON 对象请求体；空体按 `{}` 处理。
 *
 * 冻结稿 §2：`content-type` 不是 `application/json`、JSON 非法、字段类型/未知字段
 * 不合法，一律 400 `invalid_request`，不另设码。
 *
 * DRAFT：请求体大小上限（整信封 ≤ 64 KiB）在 messages 路由实现时校验，
 * 这里不做缓冲上限。
 */
export async function parseJsonObject(
  request: Request,
  maxBytes: number = DEFAULT_JSON_BODY_LIMIT_BYTES,
): Promise<Record<string, unknown>> {
  const text = await readBodyWithLimit(request, maxBytes);
  if (text.trim() === "") return {};

  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw invalidRequest("content-type must be application/json");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidRequest("Request body must be valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidRequest("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** 冻结稿 §2：未知字段一律 400 `invalid_request`。 */
export function assertOnlyKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw invalidRequest(`Unknown field: ${key}`);
    }
  }
}
