/**
 * 聊天地址（requirements §2.2）：
 *
 *   data = version(1 byte, 0x01 = secp256k1 压缩公钥 v1) || compressed_pubkey(33 bytes)
 *   kl1... = bech32m(HRP="kl", 8→5 bit pad=true)，地址长度 64 字符；
 *   测试网 HRP 为 `klt`，地址长度 65 字符
 *
 * 地址就是公钥，不做 Keccak 截断；canonical 小写，解析时允许全大写、拒绝混合大小写。
 */
import { bech32m } from "@scure/base";

/** 主网 HRP `kl`；测试网 `klt`（已接受，2026-12-12）。 */
export const MAINNET_HRP = "kl";
export const TESTNET_HRP = "klt";

const HRPS = new Set([MAINNET_HRP, TESTNET_HRP]);
const VERSION_SECP256K1 = 0x01;
const DATA_BYTES = 1 + 33;

export interface ParsedAddress {
  /** canonical 小写地址。 */
  address: string;
  hrp: typeof MAINNET_HRP | typeof TESTNET_HRP;
  version: number;
  publicKey: Uint8Array;
}

/** 从 33B 压缩公钥推导主网地址（小写）。 */
export function deriveAddress(publicKey: Uint8Array): string {
  if (
    publicKey.length !== 33 ||
    (publicKey[0] !== 0x02 && publicKey[0] !== 0x03)
  ) {
    throw new TypeError("public key must be a 33-byte compressed secp256k1 key");
  }
  const data = new Uint8Array(DATA_BYTES);
  data[0] = VERSION_SECP256K1;
  data.set(publicKey, 1);
  return bech32m.encode(MAINNET_HRP, bech32m.toWords(data));
}

/** 解析与校验地址；非法返回 `null`（调用方决定错误面）。 */
export function parseAddress(input: string): ParsedAddress | null {
  const trimmed = input.trim();
  if (trimmed === "") return null;
  // 允许全大写；混合大小写拒绝（bech32 规定）。
  if (/[a-z]/.test(trimmed) && /[A-Z]/.test(trimmed)) return null;

  const address = trimmed.toLowerCase();
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32m.decode(address);
  } catch {
    return null;
  }
  if (!HRPS.has(decoded.prefix)) return null;

  const data = bech32m.fromWords(decoded.words);
  if (data.length !== DATA_BYTES || data[0] !== VERSION_SECP256K1) {
    return null;
  }

  return {
    address,
    hrp: decoded.prefix as ParsedAddress["hrp"],
    version: VERSION_SECP256K1,
    publicKey: data.slice(1),
  };
}
