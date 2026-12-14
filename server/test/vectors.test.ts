/**
 * 固定测试向量结构断言。
 *
 * 约定目录：docs/contract/vectors/（仓库根，S0a 产出；Rust/TS 内核读同一份）。
 * vitest 配置在构建期读取该目录并以 JSON 字符串注入 `CONTRACT_VECTORS`
 * （workerd 内没有 node:fs）。
 *
 * 当前只做**结构断言**（按冻结稿 §1 信封字段与向量文件自述的 kdf 布局），
 * 不做密码学复算——复算由内核（S2）与后续服务端用例承担。
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface EnvelopeVector {
  name: string;
  inputs: {
    from: string;
    to: string;
    id_hex: string;
    kind: number;
    ts: number;
    nonce_hex: string;
    inner_payload_hex: string;
    a_priv_hex: string;
    b_priv_hex: string;
    eph_priv_hex: string;
  };
  expected: {
    a_pub_hex: string;
    b_pub_hex: string;
    eph_pub_hex: string;
    aad_hex: string;
    ct_hex: string;
    ct_len: number;
    key_hex: string;
    padded_plaintext_hex: string;
  };
}

interface VectorFile {
  protocol_version: number;
  suite: number;
  vectors: EnvelopeVector[];
}

function parseVectors(): Record<string, unknown> {
  const raw = env.CONTRACT_VECTORS;
  if (raw === undefined || raw === "") return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function isHex(value: unknown, bytes?: number): value is string {
  if (typeof value !== "string" || !/^[0-9a-f]*$/.test(value)) return false;
  if (value.length % 2 !== 0) return false;
  return bytes === undefined || value.length === bytes * 2;
}

const vectors = parseVectors();
// 目录同时存放 S0b 的 ws-frames.json（无 `vectors` 字段，已由
// ws-frames-vectors.test.ts 覆盖）；本套件只处理信封向量文件。
// 带 `domain` 字段的是签名域向量（如 account-delete-g3.json），归内核域套件。
const names = Object.keys(vectors)
  .filter((name) => {
    const doc = vectors[name];
    if (typeof doc !== "object" || doc === null) return false;
    if ("domain" in doc) return false;
    return Array.isArray((doc as { vectors?: unknown }).vectors);
  })
  .sort();
const vectorSuite = names.length > 0 ? describe : describe.skip;

if (names.length === 0) {
  console.warn(
    `[contract-vectors] 未发现含 \`vectors\` 数组的向量文件：${
      env.CONTRACT_VECTORS_DIR ?? "docs/contract/vectors"
    } 下没有可用 *.json。S0a 产出后本套件自动启用。`,
  );
}

vectorSuite("contract vectors (docs/contract/vectors)", () => {
  for (const name of names) {
    describe(name, () => {
      const doc = vectors[name] as VectorFile;

      it("declares protocol_version 1 and suite 1", () => {
        expect(doc).toBeTypeOf("object");
        expect(doc.protocol_version).toBe(1);
        expect(doc.suite).toBe(1);
      });

      it("has a non-empty vector list with unique names", () => {
        expect(Array.isArray(doc.vectors)).toBe(true);
        expect(doc.vectors.length).toBeGreaterThanOrEqual(2);
        const vectorNames = doc.vectors.map((vector) => vector.name);
        expect(new Set(vectorNames).size).toBe(vectorNames.length);
        for (const vectorName of vectorNames) {
          expect(vectorName).toBeTypeOf("string");
          expect(vectorName.length).toBeGreaterThan(0);
        }
      });

      it("covers both text (kind 1) and control (kind 3)", () => {
        const kinds = doc.vectors.map((vector) => vector.inputs.kind);
        expect(kinds).toContain(1);
        expect(kinds).toContain(3);
      });

      for (const vector of doc.vectors) {
        describe(vector.name, () => {
          it("inputs match the frozen envelope field shapes", () => {
            expect(vector.inputs).toBeTypeOf("object");
            expect(vector.inputs.from).toBeTypeOf("string");
            expect(vector.inputs.from.length).toBeGreaterThan(0);
            expect(vector.inputs.to).toBeTypeOf("string");
            expect(vector.inputs.to.length).toBeGreaterThan(0);

            // §1：id = bstr(16)、nonce = bstr(24)、压缩公钥/私钥 33/32 字节。
            expect(isHex(vector.inputs.id_hex, 16)).toBe(true);
            expect(isHex(vector.inputs.nonce_hex, 24)).toBe(true);
            expect(isHex(vector.inputs.a_priv_hex, 32)).toBe(true);
            expect(isHex(vector.inputs.b_priv_hex, 32)).toBe(true);
            expect(isHex(vector.inputs.eph_priv_hex, 32)).toBe(true);
            expect(isHex(vector.inputs.inner_payload_hex)).toBe(true);
            expect(Number.isInteger(vector.inputs.kind)).toBe(true);
            expect([1, 2, 3]).toContain(vector.inputs.kind);
            expect(Number.isInteger(vector.inputs.ts)).toBe(true);
            expect(vector.inputs.ts).toBeGreaterThan(0);
          });

          it("expected values match the frozen envelope field shapes", () => {
            const expected = vector.expected;
            expect(expected).toBeTypeOf("object");

            // 压缩公钥 33 字节；aad/ct 为十六进制字节串。
            expect(isHex(expected.a_pub_hex, 33)).toBe(true);
            expect(isHex(expected.b_pub_hex, 33)).toBe(true);
            expect(isHex(expected.eph_pub_hex, 33)).toBe(true);
            expect(isHex(expected.aad_hex)).toBe(true);
            expect(isHex(expected.ct_hex)).toBe(true);
            expect(isHex(expected.key_hex, 32)).toBe(true);
            expect(isHex(expected.padded_plaintext_hex)).toBe(true);

            // AAD 为 9 项 CBOR map（0xa9 头）；密文长度与 ct_len 一致。
            expect(expected.aad_hex.startsWith("a9")).toBe(true);
            expect(expected.ct_len).toBe(expected.ct_hex.length / 2);
            // 内层按 256 字节倍数填充（向量文件 kdf.padding 自述）。
            expect(expected.padded_plaintext_hex.length / 2).toBeGreaterThan(0);
            expect(expected.padded_plaintext_hex.length / 2 % 256).toBe(0);
          });
        });
      }
    });
  }
});
