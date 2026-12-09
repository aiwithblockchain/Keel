import { describe, expect, it } from "vitest";

import { loginSigningBytes } from "../src/auth";
import {
  encodeBytes,
  encodeMap,
  encodeText,
  encodeUint,
} from "../src/cbor";

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const PK = Uint8Array.from([
  0x03, 0x4f, 0x35, 0x5b, 0xdc, 0xb7, 0xcc, 0x0a, 0xf7, 0x28, 0xef, 0x3c, 0xce,
  0xb9, 0x61, 0x5d, 0x90, 0x68, 0x4b, 0xb5, 0xb2, 0xca, 0x5f, 0x85, 0x9a, 0xb0,
  0xf0, 0xb7, 0x04, 0x07, 0x58, 0x71, 0xaa,
]);

describe("canonical CBOR encoder (RFC 8949 §4.2.1)", () => {
  it("encodes the login signing object in canonical key order", () => {
    const challenge = Uint8Array.from({ length: 32 }, (_, index) => index);
    const encoded = encodeMap([
      ["act", encodeText("login")],
      ["pk", encodeBytes(PK)],
      ["ch", encodeBytes(challenge)],
      ["iat", encodeUint(1_700_000_000)],
    ]);

    expect(hex(encoded)).toBe(
      "a46263685820000102030405060708090a0b0c0d0e0f" +
        "101112131415161718191a1b1c1d1e1f" +
        "62706b5821034f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa" +
        "63616374656c6f67696e" +
        "636961741a6553f100",
    );
  });

  it("sorts map keys by encoded bytes, not by string order", () => {
    const encoded = encodeMap([
      ["act", encodeUint(1)],
      ["ch", encodeUint(2)],
      ["pk", encodeUint(3)],
    ]);
    // ch (62 63 68) < pk (62 70 6b) < act (63 61 63 74)
    expect(hex(encoded)).toBe("a36263680262706b036361637401");
  });

  it("prefixes the login signing bytes with the frozen domain label", () => {
    const challenge = Uint8Array.from({ length: 32 }, (_, index) => index);
    const signing = loginSigningBytes({
      publicKey: PK,
      challenge,
      iat: 1_700_000_000,
    });

    expect(hex(signing)).toBe(
      "6b65656c2f617574682f7631" + // UTF8("keel/auth/v1")，长度 12
        "00" +
        "a46263685820000102030405060708090a0b0c0d0e0f" +
        "101112131415161718191a1b1c1d1e1f" +
        "62706b5821034f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa" +
        "63616374656c6f67696e" +
        "636961741a6553f100",
    );
  });

  it("uses the shortest integer encoding", () => {
    expect(hex(encodeUint(0))).toBe("00");
    expect(hex(encodeUint(23))).toBe("17");
    expect(hex(encodeUint(24))).toBe("1818");
    expect(hex(encodeUint(255))).toBe("18ff");
    expect(hex(encodeUint(256))).toBe("190100");
    expect(hex(encodeUint(65535))).toBe("19ffff");
    expect(hex(encodeUint(65536))).toBe("1a00010000");
    expect(hex(encodeUint(0xffff_ffff))).toBe("1affffffff");
    expect(hex(encodeUint(0x1_0000_0000))).toBe("1b0000000100000000");
  });

  it("rejects negative and unsafe integers", () => {
    expect(() => encodeUint(-1)).toThrow();
    expect(() => encodeUint(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  });
});
