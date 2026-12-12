import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bech32m } from "@scure/base";
import { describe, expect, it } from "vitest";

import { deriveAddress, parseAddress } from "../src/address";

const PRIV = new Uint8Array(32).fill(0x11);
const PK = secp256k1.getPublicKey(PRIV, true);
// 固定向量：同一份 data（version 0x01 || PK）用 HRP kl/klt 重新编码。
// 生成：node --input-type=module -e '...bech32m.encode(hrp, bech32m.toWords(data))'
// data = 0x01 || secp256k1.getPublicKey(0x11*32, true)。
const ADDRESS =
  "kl1qyp57d2mmjmuczhh9rhnen4ev9weq6ztkkev5hu9n2c0pdcyqav8r2s5xpet7";
const TESTNET_ADDRESS =
  "klt1qyp57d2mmjmuczhh9rhnen4ev9weq6ztkkev5hu9n2c0pdcyqav8r2systl7z";

function encodeAddress(
  data: Uint8Array,
  hrp = "kl",
): string {
  return bech32m.encode(hrp, bech32m.toWords(data));
}

describe("address derivation (requirements §2.2)", () => {
  it("derives the fixed address from a compressed public key", () => {
    expect(deriveAddress(PK)).toBe(ADDRESS);
    expect(ADDRESS.length).toBe(64);
  });

  it("round-trips through parseAddress", () => {
    const parsed = parseAddress(ADDRESS);
    expect(parsed).not.toBeNull();
    expect(parsed?.address).toBe(ADDRESS);
    expect(parsed?.hrp).toBe("kl");
    expect(parsed?.version).toBe(1);
    expect([...(parsed?.publicKey ?? [])]).toEqual([...PK]);
  });

  it("accepts uppercase input and returns canonical lowercase", () => {
    const parsed = parseAddress(ADDRESS.toUpperCase());
    expect(parsed?.address).toBe(ADDRESS);
  });

  it("rejects mixed-case input", () => {
    const mixed = ADDRESS.slice(0, 10) + ADDRESS.slice(10).toUpperCase();
    expect(parseAddress(mixed)).toBeNull();
  });

  it("rejects a bad checksum", () => {
    const bad = ADDRESS.slice(0, -1) + (ADDRESS.endsWith("q") ? "p" : "q");
    expect(parseAddress(bad)).toBeNull();
  });

  it("rejects an unknown HRP", () => {
    const data = new Uint8Array(34);
    data[0] = 1;
    data.set(PK, 1);
    expect(parseAddress(encodeAddress(data, "other"))).toBeNull();
  });

  it("rejects the old keel HRP even with a valid checksum", () => {
    const data = new Uint8Array(34);
    data[0] = 1;
    data.set(PK, 1);
    // 同一 data 体、HRP=keel 重新编码：校验和合法，仅 HRP 不在白名单。
    const legacy = encodeAddress(data, "keel");
    expect(legacy.startsWith("keel1")).toBe(true);
    expect(parseAddress(legacy)).toBeNull();
  });

  it("accepts the testnet HRP klt", () => {
    const data = new Uint8Array(34);
    data[0] = 1;
    data.set(PK, 1);
    const encoded = encodeAddress(data, "klt");
    expect(encoded).toBe(TESTNET_ADDRESS);
    expect(TESTNET_ADDRESS).toHaveLength(65);
    const parsed = parseAddress(encoded);
    expect(parsed?.address).toBe(TESTNET_ADDRESS);
    expect(parsed?.hrp).toBe("klt");
  });

  it("rejects an unknown version byte", () => {
    const data = new Uint8Array(34);
    data[0] = 0x02;
    data.set(PK, 1);
    expect(parseAddress(encodeAddress(data))).toBeNull();
  });

  it("rejects non-compressed public keys", () => {
    expect(() => deriveAddress(new Uint8Array(32))).toThrow();
    const uncompressed = new Uint8Array(65);
    uncompressed[0] = 0x04;
    expect(() => deriveAddress(uncompressed)).toThrow();
  });
});
