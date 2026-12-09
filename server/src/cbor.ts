/**
 * 规范 CBOR 编码（RFC 8949 §4.2.1）最小子集：uint、byte string、text string、map。
 *
 * 仅用于登录签名对象 `{ act, pk, ch, iat }`（冻结稿 §5 / requirements §2.11.1）。
 * - 最短整数编码；
 * - map 键按**编码后的键字节**排序；
 * - 不实现解码与标签/浮点等其它类型。
 */

function encodeHead(major: number, value: number): Uint8Array {
  const prefix = major << 5;
  if (value < 24) {
    return new Uint8Array([prefix | value]);
  }
  if (value < 0x100) {
    return new Uint8Array([prefix | 24, value]);
  }
  if (value < 0x10000) {
    return new Uint8Array([prefix | 25, value >>> 8, value & 0xff]);
  }
  if (value < 0x1_0000_0000) {
    return new Uint8Array([
      prefix | 26,
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    ]);
  }
  const out = new Uint8Array(9);
  out[0] = prefix | 27;
  new DataView(out.buffer).setBigUint64(1, BigInt(value), false);
  return out;
}

export function encodeUint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("CBOR uint must be a non-negative safe integer");
  }
  return encodeHead(0, value);
}

export function encodeBytes(bytes: Uint8Array): Uint8Array {
  const head = encodeHead(2, bytes.length);
  const out = new Uint8Array(head.length + bytes.length);
  out.set(head, 0);
  out.set(bytes, head.length);
  return out;
}

export function encodeText(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const head = encodeHead(3, bytes.length);
  const out = new Uint8Array(head.length + bytes.length);
  out.set(head, 0);
  out.set(bytes, head.length);
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/** 编码 map；键按编码字节排序（规范 CBOR），值须已编码。 */
export function encodeMap(
  entries: ReadonlyArray<readonly [string, Uint8Array]>,
): Uint8Array {
  const encoded = entries.map(
    ([key, value]) => [encodeText(key), value] as const,
  );
  encoded.sort((a, b) => compareBytes(a[0], b[0]));

  const parts: Uint8Array[] = [encodeHead(5, encoded.length)];
  for (const [key, value] of encoded) {
    parts.push(key, value);
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, array) => sum + array.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    out.set(array, offset);
    offset += array.length;
  }
  return out;
}
