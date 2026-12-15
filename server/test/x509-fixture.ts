/**
 * 测试夹具：自建三层 ECDSA 证书链（根/中间/叶）与 ASSN V2 形状的 x5c JWS。
 * 只用于单测，不进入生产代码；证书 DER 由最小 ASN.1 编码器拼出。
 */

export interface TestChainOptions {
  /** 叶证书 notAfter（毫秒）；默认 now+1y。 */
  leafNotAfter?: number;
  /** 叶证书 notBefore（毫秒）；默认 now-1d。 */
  leafNotBefore?: number;
  /** 叶证书 issuer 写成根名（链断裂，用于负例）。 */
  breakLeafIssuer?: boolean;
  /** 翻转叶证书签名最后一个字节（签名损坏）。 */
  tamperLeafSignature?: boolean;
  /** x5c 是否省略根证书。 */
  omitRoot?: boolean;
  /** JWS header 的 alg 覆盖（负例）。 */
  alg?: string;
  /** 叶证书 ASSN 独立扩展 OID；null 表示不带（负例）。 */
  leafAppleExtension?: string | null;
  /** 叶扩展是否 critical（负例）。 */
  leafExtensionCritical?: boolean;
  /** 中间证书 ASSN 独立扩展 OID；null 表示不带（负例）。 */
  intermediateAppleExtension?: string | null;
  /** 中间证书 ASSN 扩展是否 critical（负例）。 */
  intermediateExtensionCritical?: boolean;
  /** 中间证书改用 SHA-384 签名（对齐 Apple 真实中间证书）。 */
  intermediateSigSha384?: boolean;
  /** 增加 N 层中间证书（leaf ← inter ← topN ← … ← top1 ← root）。 */
  extraIntermediate?: boolean;
  extraIntermediates?: number;
  /** 中间证书 CA:FALSE（不得签发子证书，负例）。 */
  intermediateCaFalse?: boolean;
  /** 中间证书 keyUsage 仅 digitalSignature（缺 keyCertSign，负例）。 */
  intermediateBadKeyUsage?: boolean;
  /** 中间证书曲线（负例/兼容性用），默认 P-256。 */
  intermediateCurve?: "P-256" | "P-384";
  /** 根证书 pathLenConstraint；给 0 时其下允许的中间 CA 数为 0。 */
  rootPathLen?: number;
  /** 根证书有效期覆盖（负例：过期根）。 */
  rootNotBefore?: number;
  rootNotAfter?: number;
}

export interface TestChain {
  chainDer: Uint8Array[];
  chainBase64: string[];
  rootDer: Uint8Array;
  rootSha256: string;
  leafPublicKey: CryptoKey;
  leafPrivateKey: CryptoKey;
  x5cHeader: string[];
  signJws(payload: Record<string, unknown>, overrides?: { alg?: string; x5c?: string[] }): Promise<string>;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  if (length < 0x100) return Uint8Array.of(0x81, length);
  if (length < 0x10000) return Uint8Array.of(0x82, length >> 8, length & 0xff);
  return Uint8Array.of(0x83, length >> 16, (length >> 8) & 0xff, length & 0xff);
}

function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(parts);
  return concat([Uint8Array.of(tag), derLength(body.length), body]);
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function encodeOid(dotted: string): Uint8Array {
  const arcs = dotted.split(".").map((part) => Number(part));
  const first = arcs[0]! * 40 + arcs[1]!;
  const bytes: number[] = [first];
  for (const arc of arcs.slice(2)) {
    const groups: number[] = [];
    let value = arc;
    do {
      groups.unshift(value & 0x7f);
      value = Math.floor(value / 128);
    } while (value > 0);
    for (let index = 0; index < groups.length - 1; index += 1) {
      groups[index] = groups[index]! | 0x80;
    }
    bytes.push(...groups);
  }
  return tlv(0x06, Uint8Array.from(bytes));
}

function encodeInteger(bytes: Uint8Array): Uint8Array {
  let offset = 0;
  while (offset < bytes.length - 1 && bytes[offset] === 0) offset += 1;
  let value = bytes.subarray(offset);
  if (value.length === 0) value = Uint8Array.of(0);
  if ((value[0]! & 0x80) !== 0) value = concat([Uint8Array.of(0), value]);
  return tlv(0x02, value);
}

function encodeSerial(number: number): Uint8Array {
  const bytes: number[] = [];
  let value = number;
  do {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  } while (value > 0);
  return encodeInteger(Uint8Array.from(bytes));
}

function utcTime(epochMs: number): Uint8Array {
  const date = new Date(epochMs);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const year = date.getUTCFullYear();
  const monthDay = pad(date.getUTCMonth() + 1) + pad(date.getUTCDate());
  const clock =
    pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + "Z";
  if (year >= 1950 && year < 2050) {
    return tlv(0x17, utf8(pad(year % 100) + monthDay + clock));
  }
  return tlv(0x18, utf8(String(year).padStart(4, "0") + monthDay + clock));
}

function extension(oid: string, critical: boolean, value: Uint8Array): Uint8Array {
  const parts = [encodeOid(oid)];
  if (critical) parts.push(tlv(0x01, Uint8Array.of(0xff)));
  parts.push(tlv(0x04, value));
  return tlv(0x30, ...parts);
}

function extensionsBlock(extensions: Uint8Array[]): Uint8Array {
  return tlv(0xa3, tlv(0x30, ...extensions));
}

function basicConstraints(ca: boolean, pathLen?: number): Uint8Array {
  const parts: Uint8Array[] = [];
  if (ca) parts.push(tlv(0x01, Uint8Array.of(0xff)));
  if (pathLen !== undefined) parts.push(encodeSerial(pathLen));
  return tlv(0x30, ...parts);
}

/** bits 从 MSB 起：bit0 digitalSignature=0x80、bit5 keyCertSign=0x04、bit6 cRLSign=0x02。 */
function keyUsage(bits: number, unused: number): Uint8Array {
  return tlv(0x03, Uint8Array.of(unused, bits));
}

export const TEST_ASSN_LEAF_EXTENSION = "1.2.840.113635.100.6.11.1";
export const TEST_ASSN_INTERMEDIATE_EXTENSION = "1.2.840.113635.100.6.2.1";

/** 中间证书扩展：CA 约束 + keyUsage + Apple ASSN 中间证书独立扩展（非 critical）。 */
function intermediateExtensions(
  basic: Uint8Array,
  appleOid: string | null = TEST_ASSN_INTERMEDIATE_EXTENSION,
  badKeyUsage = false,
  critical = false,
): Uint8Array {
  const extensions = [
    extension("2.5.29.19", true, basic),
    extension("2.5.29.15", true, badKeyUsage ? keyUsage(0x80, 7) : keyUsage(0x06, 1)),
  ];
  if (appleOid !== null) extensions.push(extension(appleOid, critical, tlv(0x05)));
  return extensionsBlock(extensions);
}

function name(cn: string): Uint8Array {
  const attribute = tlv(0x30, encodeOid("2.5.4.3"), tlv(0x0c, utf8(cn)));
  return tlv(0x30, tlv(0x31, attribute));
}

const ECDSA_SHA256 = tlv(0x30, encodeOid("1.2.840.10045.4.3.2"));
const ECDSA_SHA384 = tlv(0x30, encodeOid("1.2.840.10045.4.3.3"));

function rawSigToDer(raw: Uint8Array): Uint8Array {
  const half = raw.length / 2;
  return tlv(0x30, encodeInteger(raw.subarray(0, half)), encodeInteger(raw.subarray(half)));
}

async function spkiOf(key: CryptoKey): Promise<Uint8Array> {
  const exported = await crypto.subtle.exportKey("spki", key);
  if (!(exported instanceof ArrayBuffer)) throw new Error("expected spki ArrayBuffer");
  return new Uint8Array(exported);
}

interface CertificateSpec {
  serial: number;
  issuerCn: string;
  subjectCn: string;
  notBefore: number;
  notAfter: number;
  subjectPublicKey: CryptoKey;
  issuerPrivateKey: CryptoKey;
  extensions?: Uint8Array;
  /** 证书签名哈希；默认 SHA-256。 */
  signatureHash?: "SHA-256" | "SHA-384";
}

async function buildCertificate(spec: CertificateSpec): Promise<Uint8Array> {
  const hash = spec.signatureHash ?? "SHA-256";
  const algorithm = hash === "SHA-384" ? ECDSA_SHA384 : ECDSA_SHA256;
  const spki = await spkiOf(spec.subjectPublicKey);
  const tbsParts: Uint8Array[] = [
    tlv(0xa0, encodeSerial(2)),
    encodeSerial(spec.serial),
    algorithm,
    name(spec.issuerCn),
    tlv(0x30, utcTime(spec.notBefore), utcTime(spec.notAfter)),
    name(spec.subjectCn),
    spki,
  ];
  if (spec.extensions !== undefined) tbsParts.push(spec.extensions);
  const tbs = tlv(0x30, ...tbsParts);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash }, spec.issuerPrivateKey, tbs),
  );
  return tlv(0x30, tbs, algorithm, tlv(0x03, concat([Uint8Array.of(0), rawSigToDer(signature)])));
}

async function newKeyPair(curve: "P-256" | "P-384" = "P-256"): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: curve },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64Url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sha256Hex(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", bytes).then((digest) => {
    let hex = "";
    for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
    return hex;
  });
}

export async function createTestChain(options: TestChainOptions = {}): Promise<TestChain> {
  const now = Date.now();
  const notBefore = now - 86_400_000;
  const root = await newKeyPair();
  const intermediate = await newKeyPair(options.intermediateCurve ?? "P-256");
  const leaf = await newKeyPair();

  const rootDer = await buildCertificate({
    serial: 1,
    issuerCn: "Keel Test Root",
    subjectCn: "Keel Test Root",
    notBefore: options.rootNotBefore ?? Date.UTC(2020, 0, 1),
    notAfter: options.rootNotAfter ?? Date.UTC(2040, 0, 1),
    subjectPublicKey: root.publicKey,
    issuerPrivateKey: root.privateKey,
    extensions: extensionsBlock([
      extension("2.5.29.19", true, basicConstraints(true, options.rootPathLen)),
      extension("2.5.29.15", true, keyUsage(0x06, 1)),
    ]),
  });

  const extraCount =
    options.extraIntermediates ?? (options.extraIntermediate === true ? 1 : 0);
  const topKeys: CryptoKeyPair[] = [];
  for (let index = 0; index < extraCount; index += 1) {
    topKeys.push(await newKeyPair());
  }
  const topDers: Uint8Array[] = [];
  for (let index = 0; index < extraCount; index += 1) {
    const topKey = topKeys[index]!;
    topDers.push(
      await buildCertificate({
        serial: 10 + index,
        issuerCn: index === 0 ? "Keel Test Root" : `Keel Test Top CA ${index}`,
        subjectCn: `Keel Test Top CA ${index + 1}`,
        notBefore: Date.UTC(2020, 0, 1),
        notAfter: Date.UTC(2040, 0, 1),
        subjectPublicKey: topKey.publicKey,
        issuerPrivateKey: index === 0 ? root.privateKey : topKeys[index - 1]!.privateKey,
        extensions: intermediateExtensions(basicConstraints(true)),
      }),
    );
  }
  const nearestLeafTop = extraCount > 0 ? topKeys[extraCount - 1]! : null;
  const nearestLeafTopCn = `Keel Test Top CA ${extraCount}`;

  const intermediateAppleOid =
    options.intermediateAppleExtension === undefined
      ? TEST_ASSN_INTERMEDIATE_EXTENSION
      : options.intermediateAppleExtension;
  const intermediateDer = await buildCertificate({
    serial: 2,
    issuerCn: nearestLeafTop === null ? "Keel Test Root" : nearestLeafTopCn,
    subjectCn: "Keel Test CA",
    notBefore: Date.UTC(2020, 0, 1),
    notAfter: Date.UTC(2040, 0, 1),
    subjectPublicKey: intermediate.publicKey,
    issuerPrivateKey: nearestLeafTop?.privateKey ?? root.privateKey,
    signatureHash: options.intermediateSigSha384 === true ? "SHA-384" : "SHA-256",
    extensions: intermediateExtensions(
      basicConstraints(options.intermediateCaFalse !== true),
      intermediateAppleOid,
      options.intermediateBadKeyUsage === true,
      options.intermediateExtensionCritical === true,
    ),
  });
  const leafExtensions = [
    extension("2.5.29.19", true, basicConstraints(false)),
    extension("2.5.29.15", true, keyUsage(0x80, 7)),
  ];
  const leafAppleOid =
    options.leafAppleExtension === undefined
      ? TEST_ASSN_LEAF_EXTENSION
      : options.leafAppleExtension;
  if (leafAppleOid !== null) {
    leafExtensions.push(
      extension(
        leafAppleOid,
        options.leafExtensionCritical === true,
        tlv(0x05),
      ),
    );
  }
  let leafDer = await buildCertificate({
    serial: 3,
    issuerCn: options.breakLeafIssuer === true ? "Keel Test Root" : "Keel Test CA",
    subjectCn: "Keel Test Leaf",
    notBefore: options.leafNotBefore ?? notBefore,
    notAfter: options.leafNotAfter ?? now + 365 * 86_400_000,
    subjectPublicKey: leaf.publicKey,
    issuerPrivateKey: intermediate.privateKey,
    extensions: extensionsBlock(leafExtensions),
  });
  if (options.tamperLeafSignature === true) {
    leafDer = leafDer.slice();
    leafDer[leafDer.length - 1] = (leafDer[leafDer.length - 1]! ^ 0xff) & 0xff;
  }

  const chainDer = [leafDer, intermediateDer, ...topDers.slice().reverse(), rootDer];
  const rootSha256 = await sha256Hex(rootDer);
  const x5cHeader = chainDer.map(base64);

  return {
    chainDer,
    chainBase64: x5cHeader,
    rootDer,
    rootSha256,
    leafPublicKey: leaf.publicKey,
    leafPrivateKey: leaf.privateKey,
    x5cHeader,
    async signJws(payload, overrides = {}) {
      const header: Record<string, unknown> = { alg: overrides.alg ?? options.alg ?? "ES256" };
      const chain = overrides.x5c ?? (options.omitRoot === true ? x5cHeader.slice(0, 2) : x5cHeader);
      header.x5c = chain;
      const headerPart = base64Url(utf8(JSON.stringify(header)));
      const payloadPart = base64Url(utf8(JSON.stringify(payload)));
      const signature = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          leaf.privateKey,
          utf8(`${headerPart}.${payloadPart}`),
        ),
      );
      return `${headerPart}.${payloadPart}.${base64Url(signature)}`;
    },
  };
}
