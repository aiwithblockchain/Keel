import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bech32m } from "@scure/base";
import { describe, expect, it } from "vitest";

import { deriveAddress, parseAddress } from "../src/address";

const PRIV = new Uint8Array(32).fill(0x11);
const PK = secp256k1.getPublicKey(PRIV, true);
// 固定向量：priv=0x11*32 → 该地址（66 字符，canonical 小写）。
const ADDRESS =
  "keel1qyp57d2mmjmuczhh9rhnen4ev9weq6ztkkev5hu9n2c0pdcyqav8r2sa824vn";

function encodeAddress(
  data: Uint8Array,
  hrp = "keel",
): string {
  return bech32m.encode(hrp, bech32m.toWords(data));
}

describe("address derivation (requirements §2.2)", () => {
  it("derives the fixed address from a compressed public key", () => {
    expect(deriveAddress(PK)).toBe(ADDRESS);
    expect(ADDRESS.length).toBe(66);
  });

  it("round-trips through parseAddress", () => {
    const parsed = parseAddress(ADDRESS);
    expect(parsed).not.toBeNull();
    expect(parsed?.address).toBe(ADDRESS);
    expect(parsed?.hrp).toBe("keel");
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

  it("accepts the testnet HRP keelt", () => {
    const data = new Uint8Array(34);
    data[0] = 1;
    data.set(PK, 1);
    const parsed = parseAddress(encodeAddress(data, "keelt"));
    expect(parsed?.hrp).toBe("keelt");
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
