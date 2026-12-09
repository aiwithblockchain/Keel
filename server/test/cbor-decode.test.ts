import { describe, expect, it } from "vitest";

import { CborDecodeError, decodeCbor } from "../src/cbor-decode";
import { encodeMap, encodeText, encodeUint } from "../src/cbor";

describe("minimal CBOR decoder strictness", () => {
  it("decodes a canonical map", () => {
    const encoded = encodeMap([
      ["v", encodeUint(1)],
      ["name", encodeText("keel")],
    ]);
    const decoded = decodeCbor(encoded);
    expect(decoded instanceof Map).toBe(true);
    expect((decoded as Map<string, unknown>).get("v")).toBe(1);
    expect((decoded as Map<string, unknown>).get("name")).toBe("keel");
  });

  it("rejects duplicate map keys", () => {
    // a2 61 76 01 61 76 02 → {"v": 1, "v": 2}
    const bytes = Uint8Array.of(0xa2, 0x61, 0x76, 0x01, 0x61, 0x76, 0x02);
    expect(() => decodeCbor(bytes)).toThrow(CborDecodeError);
  });

  it("rejects map keys that are not in canonical encoded-byte order", () => {
    // a2 64 "from" 61 78 61 "v" 01 → {"from":"x","v":1}，from(64…) 排在 v(61…) 之前。
    const bytes = Uint8Array.of(
      0xa2, 0x64, 0x66, 0x72, 0x6f, 0x6d, 0x61, 0x78, 0x61, 0x76, 0x01,
    );
    expect(() => decodeCbor(bytes)).toThrow(CborDecodeError);
  });

  it("rejects non-minimal integers", () => {
    // 18 17 把 23 编成 1 字节形式；19 00ff 把 255 编成 2 字节形式。
    expect(() => decodeCbor(Uint8Array.of(0x18, 0x17))).toThrow(CborDecodeError);
    expect(() => decodeCbor(Uint8Array.of(0x19, 0x00, 0xff))).toThrow(
      CborDecodeError,
    );
    expect(() => decodeCbor(Uint8Array.of(0x1a, 0x00, 0x00, 0xff, 0xff))).toThrow(
      CborDecodeError,
    );
  });

  it("accepts minimal 8-byte integers such as timestamps", () => {
    const bytes = Uint8Array.of(0x1b, 0, 0, 0x01, 0x8b, 0xcf, 0xe5, 0x68, 0x00);
    expect(decodeCbor(bytes)).toBe(0x18bcfe56800);
  });

  it("rejects trailing bytes", () => {
    expect(() => decodeCbor(Uint8Array.of(0x01, 0x02))).toThrow(CborDecodeError);
  });
});
