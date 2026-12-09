/**
 * 最小 CBOR 解码器（RFC 8949）。
 *
 * 仅用于服务端读取消息外层信封头部：确定长度 map / 无符号整数 / byte string /
 * text string / 数组。不接受 indefinite 长度、tag、浮点与负数（信封不使用）。
 * 任何不合法输入抛 `CborDecodeError`，由调用方转为 400 `invalid_request`。
 */

export class CborDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CborDecodeError";
  }
}

export type CborValue = number | Uint8Array | string | CborValue[] | CborMap;

export type CborMap = Map<string, CborValue>;

const MAX_DEPTH = 8;

/** 规范 CBOR text 头（最短长度编码），用于校验 map 键的规范顺序。 */
function canonicalTextBytes(key: string): Uint8Array {
  const encoded = new TextEncoder().encode(key);
  const length = encoded.length;
  let header: Uint8Array;
  if (length < 24) header = Uint8Array.of(0x60 | length);
  else if (length < 0x100) header = Uint8Array.of(0x78, length);
  else if (length < 0x10000)
    header = Uint8Array.of(0x79, length >> 8, length & 0xff);
  else
    header = Uint8Array.of(
      0x7a,
      (length >>> 24) & 0xff,
      (length >>> 16) & 0xff,
      (length >>> 8) & 0xff,
      length & 0xff,
    );
  const out = new Uint8Array(header.length + encoded.length);
  out.set(header);
  out.set(encoded, header.length);
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

/**
 * 解码单个 CBOR item，要求消费整个输入。
 *
 * map 键必须按编码字节严格升序（RFC 8949 §4.2.1 确定性编码）。
 */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const [value, offset] = decodeItem(bytes, 0, 0);
  if (offset !== bytes.length) {
    throw new CborDecodeError("trailing bytes after CBOR item");
  }
  return value;
}

function readLength(
  bytes: Uint8Array,
  offset: number,
  info: number,
): [number, number] {
  if (info < 24) return [info, offset];
  if (info === 24) {
    requireBytes(bytes, offset, 1);
    const value = bytes[offset]!;
    if (value < 24) throw new CborDecodeError("non-minimal CBOR integer");
    return [value, offset + 1];
  }
  if (info === 25) {
    requireBytes(bytes, offset, 2);
    const value = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (value < 0x100) throw new CborDecodeError("non-minimal CBOR integer");
    return [value, offset + 2];
  }
  if (info === 26) {
    requireBytes(bytes, offset, 4);
    const value =
      ((bytes[offset]! << 24) |
        (bytes[offset + 1]! << 16) |
        (bytes[offset + 2]! << 8) |
        bytes[offset + 3]!) >>>
      0;
    if (value < 0x10000) throw new CborDecodeError("non-minimal CBOR integer");
    return [value, offset + 4];
  }
  if (info === 27) {
    requireBytes(bytes, offset, 8);
    let value = 0n;
    for (let index = 0; index < 8; index += 1) {
      value = (value << 8n) | BigInt(bytes[offset + index]!);
    }
    if (value < 0x1_0000_0000n) {
      throw new CborDecodeError("non-minimal CBOR integer");
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new CborDecodeError("CBOR integer exceeds safe range");
    }
    return [Number(value), offset + 8];
  }
  throw new CborDecodeError("unsupported CBOR length encoding");
}

function requireBytes(bytes: Uint8Array, offset: number, count: number): void {
  if (offset + count > bytes.length) {
    throw new CborDecodeError("truncated CBOR input");
  }
}

function decodeItem(
  bytes: Uint8Array,
  offset: number,
  depth: number,
): [CborValue, number] {
  if (depth > MAX_DEPTH) {
    throw new CborDecodeError("CBOR nesting too deep");
  }
  requireBytes(bytes, offset, 1);
  const initial = bytes[offset]!;
  const major = initial >> 5;
  const info = initial & 0x1f;
  let cursor = offset + 1;

  switch (major) {
    case 0: {
      const [value, next] = readLength(bytes, cursor, info);
      return [value, next];
    }
    case 2: {
      const [length, next] = readLength(bytes, cursor, info);
      requireBytes(bytes, next, length);
      return [bytes.slice(next, next + length), next + length];
    }
    case 3: {
      const [length, next] = readLength(bytes, cursor, info);
      requireBytes(bytes, next, length);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
          bytes.subarray(next, next + length),
        );
      } catch {
        throw new CborDecodeError("invalid UTF-8 in CBOR text");
      }
      return [text, next + length];
    }
    case 4: {
      const [length, next] = readLength(bytes, cursor, info);
      cursor = next;
      const items: CborValue[] = [];
      for (let index = 0; index < length; index += 1) {
        const [item, after] = decodeItem(bytes, cursor, depth + 1);
        items.push(item);
        cursor = after;
      }
      return [items, cursor];
    }
    case 5: {
      const [length, next] = readLength(bytes, cursor, info);
      cursor = next;
      const map: CborMap = new Map();
      let previousKeyBytes: Uint8Array | null = null;
      for (let index = 0; index < length; index += 1) {
        const [key, afterKey] = decodeItem(bytes, cursor, depth + 1);
        if (typeof key !== "string") {
          throw new CborDecodeError("CBOR map keys must be text");
        }
        if (map.has(key)) {
          throw new CborDecodeError("duplicate CBOR map key");
        }
        const keyBytes = canonicalTextBytes(key);
        if (
          previousKeyBytes !== null &&
          compareBytes(previousKeyBytes, keyBytes) >= 0
        ) {
          throw new CborDecodeError("CBOR map keys are not in canonical order");
        }
        previousKeyBytes = keyBytes;
        const [value, afterValue] = decodeItem(bytes, afterKey, depth + 1);
        map.set(key, value);
        cursor = afterValue;
      }
      return [map, cursor];
    }
    default:
      throw new CborDecodeError("unsupported CBOR major type");
  }
}
