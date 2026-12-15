/**
 * 最小 X.509 证书链验证（ASSN V2 通知验签用）。
 *
 * 只支持 ECDSA（Apple Server API / Notifications 的证书链全是 EC）：
 * - 逐级验证签名（issuer 签 subject）、issuer/subject 原始 DER 比对、有效期；
 * - 根证书 pinning：链末尾若不在受信根列表内，则尝试把受信根追加到链尾再验；
 * - JWS：header 必须 `alg=ES256`，`x5c` 为 base64 DER 证书数组；
 *   验签通过后才返回 payload。
 *
 * Apple Root CA - G3 的来源（不手抄）：
 *   `security find-certificate -a -c "Apple Root CA - G3" -p \
 *      /System/Library/Keychains/SystemRootCertificates.keychain`
 *   `openssl x509 -outform DER`
 * 期望 SHA-256：63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79
 * （apple.com/certificateauthority 对 curl 返回 403，改用系统根证书库。）
 */

const APPLE_ROOT_CA_G3_BASE64 =
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9v" +
  "dCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UE" +
  "CgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2" +
  "WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmlj" +
  "YXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqG" +
  "SM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxE" +
  "tX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNC" +
  "MEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P" +
  "AQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3m" +
  "eoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkL" +
  "F1vLUagM6BgD56KyKA==";

/** Apple Root CA - G3 的 SHA-256（十六进制，无分隔符）。 */
export const APPLE_ROOT_CA_G3_SHA256 =
  "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179";

export const APPLE_ROOT_CA_G3_DER = base64ToBytes(APPLE_ROOT_CA_G3_BASE64);

export class X509Error extends Error {
  constructor(message = "invalid certificate") {
    super(message);
    this.name = "X509Error";
  }
}

interface Tlv {
  tag: number;
  start: number;
  contentStart: number;
  contentEnd: number;
  end: number;
}

function readTlv(bytes: Uint8Array, offset: number): Tlv {
  if (offset + 2 > bytes.length) throw new X509Error("truncated DER");
  const tag = bytes[offset]!;
  const lengthByte = bytes[offset + 1]!;
  let length: number;
  let contentStart: number;
  if (lengthByte < 0x80) {
    length = lengthByte;
    contentStart = offset + 2;
  } else if (lengthByte === 0x80) {
    throw new X509Error("indefinite length");
  } else {
    const count = lengthByte & 0x7f;
    if (count > 4 || offset + 2 + count > bytes.length) {
      throw new X509Error("bad DER length");
    }
    length = 0;
    for (let index = 0; index < count; index += 1) {
      length = length * 256 + bytes[offset + 2 + index]!;
    }
    contentStart = offset + 2 + count;
  }
  const contentEnd = contentStart + length;
  if (contentEnd > bytes.length) throw new X509Error("truncated DER");
  return { tag, start: offset, contentStart, contentEnd, end: contentEnd };
}

function children(bytes: Uint8Array, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let offset = parent.contentStart;
  while (offset < parent.contentEnd) {
    const child = readTlv(bytes, offset);
    if (child.end > parent.contentEnd) throw new X509Error("child out of bounds");
    out.push(child);
    offset = child.end;
  }
  return out;
}

function expectTag(tlv: Tlv, tag: number): void {
  if (tlv.tag !== tag) throw new X509Error("unexpected DER tag");
}

function fullBytes(bytes: Uint8Array, tlv: Tlv): Uint8Array {
  return bytes.subarray(tlv.start, tlv.end);
}

function contentBytes(bytes: Uint8Array, tlv: Tlv): Uint8Array {
  return bytes.subarray(tlv.contentStart, tlv.contentEnd);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function decodeOid(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new X509Error("empty OID");
  const first = bytes[0]!;
  const arcs: number[] = [Math.floor(first / 40), first % 40];
  let value = 0;
  let inArc = false;
  for (let index = 1; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    value = value * 128 + (byte & 0x7f);
    inArc = true;
    if ((byte & 0x80) === 0) {
      arcs.push(value);
      value = 0;
      inArc = false;
    }
  }
  if (inArc) throw new X509Error("truncated OID");
  return arcs.join(".");
}

function oidOf(bytes: Uint8Array, tlv: Tlv): string {
  expectTag(tlv, 0x06);
  return decodeOid(contentBytes(bytes, tlv));
}

function parseTime(bytes: Uint8Array, tlv: Tlv): number {
  const text = new TextDecoder().decode(contentBytes(bytes, tlv));
  if (tlv.tag === 0x17) {
    const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(text);
    if (match === null) throw new X509Error("bad UTCTime");
    const year2 = Number(match[1]);
    const year = year2 >= 50 ? 1900 + year2 : 2000 + year2;
    return Date.UTC(
      year,
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
  }
  if (tlv.tag === 0x18) {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(text);
    if (match === null) throw new X509Error("bad GeneralizedTime");
    return Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
  }
  throw new X509Error("unsupported time tag");
}

const CURVE_OIDS: Record<string, string> = {
  "1.2.840.10045.3.1.7": "P-256",
  "1.3.132.0.34": "P-384",
  "1.3.132.0.35": "P-521",
};

function curveSize(curve: string): number {
  if (curve === "P-256") return 32;
  if (curve === "P-384") return 48;
  if (curve === "P-521") return 66;
  throw new X509Error("unsupported curve");
}

function hashForSigOid(oid: string): "SHA-256" | "SHA-384" | "SHA-512" {
  if (oid === "1.2.840.10045.4.3.2") return "SHA-256";
  if (oid === "1.2.840.10045.4.3.3") return "SHA-384";
  if (oid === "1.2.840.10045.4.3.4") return "SHA-512";
  throw new X509Error("unsupported signature algorithm");
}

export interface CertificateExtension {
  critical: boolean;
  /** extnValue OCTET STRING 的内容（DER）。 */
  value: Uint8Array;
}

export interface ParsedCertificate {
  der: Uint8Array;
  tbs: Uint8Array;
  issuer: Uint8Array;
  subject: Uint8Array;
  notBefore: number;
  notAfter: number;
  signatureOid: string;
  signature: Uint8Array;
  spki: Uint8Array;
  curve: string;
  extensions: Map<string, CertificateExtension>;
}

/**
 * ASSN V2 身份约束（Apple app-store-server-library 口径，均为独立扩展、非 critical）：
 * - 叶证书：`1.2.840.113635.100.6.11.1`
 * - 中间证书：`1.2.840.113635.100.6.2.1`
 * 它们不是 Extended Key Usage；放进 2.5.29.37 不满足校验。
 */
export const APPLE_ASSN_LEAF_EXTENSION_OID = "1.2.840.113635.100.6.11.1";
export const APPLE_ASSN_INTERMEDIATE_EXTENSION_OID = "1.2.840.113635.100.6.2.1";

function parseSpki(bytes: Uint8Array, spkiTlv: Tlv): { spki: Uint8Array; curve: string } {
  expectTag(spkiTlv, 0x30);
  const parts = children(bytes, spkiTlv);
  if (parts.length < 2) throw new X509Error("bad SPKI");
  const algorithm = parts[0]!;
  const keyBits = parts[1]!;
  expectTag(algorithm, 0x30);
  expectTag(keyBits, 0x03);
  const algorithmParts = children(bytes, algorithm);
  if (algorithmParts.length < 2) throw new X509Error("bad SPKI algorithm");
  const keyType = oidOf(bytes, algorithmParts[0]!);
  if (keyType !== "1.2.840.10045.2.1") {
    throw new X509Error("unsupported public key type");
  }
  const curve = CURVE_OIDS[oidOf(bytes, algorithmParts[1]!)];
  if (curve === undefined) throw new X509Error("unsupported curve");
  return { spki: fullBytes(bytes, spkiTlv), curve };
}

export function parseCertificate(der: Uint8Array): ParsedCertificate {
  const outer = readTlv(der, 0);
  expectTag(outer, 0x30);
  if (outer.end !== der.length) throw new X509Error("trailing DER bytes");
  const parts = children(der, outer);
  if (parts.length < 3) throw new X509Error("bad certificate");
  const tbsTlv = parts[0]!;
  const sigAlgTlv = parts[1]!;
  const sigBitsTlv = parts[2]!;
  expectTag(tbsTlv, 0x30);
  expectTag(sigAlgTlv, 0x30);
  expectTag(sigBitsTlv, 0x03);

  const outerAlg = children(der, sigAlgTlv);
  if (outerAlg.length === 0) throw new X509Error("bad signature algorithm");
  const signatureOid = oidOf(der, outerAlg[0]!);

  const tbsParts = children(der, tbsTlv);
  let cursor = 0;
  if (tbsParts[cursor]?.tag === 0xa0) cursor += 1;
  const serialTlv = tbsParts[cursor];
  if (serialTlv === undefined) throw new X509Error("bad TBSCertificate");
  expectTag(serialTlv, 0x02); // serialNumber
  cursor += 1;
  const tbsSigAlg = tbsParts[cursor];
  if (tbsSigAlg === undefined) throw new X509Error("bad TBSCertificate");
  expectTag(tbsSigAlg, 0x30);
  const tbsSigParts = children(der, tbsSigAlg);
  if (tbsSigParts.length === 0 || oidOf(der, tbsSigParts[0]!) !== signatureOid) {
    throw new X509Error("signature algorithm mismatch");
  }
  cursor += 1;
  const issuerTlv = tbsParts[cursor];
  if (issuerTlv === undefined) throw new X509Error("bad TBSCertificate");
  expectTag(issuerTlv, 0x30);
  cursor += 1;
  const validityTlv = tbsParts[cursor];
  if (validityTlv === undefined) throw new X509Error("bad TBSCertificate");
  expectTag(validityTlv, 0x30);
  cursor += 1;
  const subjectTlv = tbsParts[cursor];
  if (subjectTlv === undefined) throw new X509Error("bad TBSCertificate");
  expectTag(subjectTlv, 0x30);
  cursor += 1;
  const spkiTlv = tbsParts[cursor];
  if (spkiTlv === undefined) throw new X509Error("bad TBSCertificate");
  expectTag(spkiTlv, 0x30);

  const validityParts = children(der, validityTlv);
  if (validityParts.length !== 2) throw new X509Error("bad validity");
  const notBefore = parseTime(der, validityParts[0]!);
  const notAfter = parseTime(der, validityParts[1]!);

  const sigBits = contentBytes(der, sigBitsTlv);
  if (sigBits.length < 2 || sigBits[0] !== 0) {
    throw new X509Error("bad signature bit string");
  }
  const { spki, curve } = parseSpki(der, spkiTlv);
  const extensions = parseExtensions(der, tbsParts, cursor + 1);

  return {
    der,
    tbs: fullBytes(der, tbsTlv),
    issuer: fullBytes(der, issuerTlv),
    subject: fullBytes(der, subjectTlv),
    notBefore,
    notAfter,
    signatureOid,
    signature: sigBits.subarray(1),
    spki,
    curve,
    extensions,
  };
}

function parseExtensions(
  bytes: Uint8Array,
  tbsParts: Tlv[],
  start: number,
): Map<string, CertificateExtension> {
  const map = new Map<string, CertificateExtension>();
  for (let index = start; index < tbsParts.length; index += 1) {
    const part = tbsParts[index]!;
    if (part.tag !== 0xa3) continue;
    const inner = children(bytes, part);
    if (inner.length !== 1) throw new X509Error("bad extensions");
    const sequence = inner[0]!;
    expectTag(sequence, 0x30);
    for (const entry of children(bytes, sequence)) {
      expectTag(entry, 0x30);
      const fields = children(bytes, entry);
      const oidTlv = fields[0];
      if (oidTlv === undefined) throw new X509Error("bad extension");
      const oid = oidOf(bytes, oidTlv);
      let cursor = 1;
      let critical = false;
      if (fields[cursor]?.tag === 0x01) {
        critical = contentBytes(bytes, fields[cursor]!).some((byte) => byte !== 0);
        cursor += 1;
      }
      const valueTlv = fields[cursor];
      if (valueTlv === undefined) throw new X509Error("bad extension");
      expectTag(valueTlv, 0x04);
      map.set(oid, { critical, value: contentBytes(bytes, valueTlv) });
    }
  }
  return map;
}

function smallInteger(value: Uint8Array): number {
  if (value.length > 4) throw new X509Error("integer too large");
  let result = 0;
  for (const byte of value) result = result * 256 + byte;
  return result;
}

function parseBasicConstraints(cert: ParsedCertificate): {
  ca: boolean;
  pathLen: number | null;
} {
  const extension = cert.extensions.get("2.5.29.19");
  if (extension === undefined) return { ca: false, pathLen: null };
  const value = extension.value;
  const sequence = readTlv(value, 0);
  expectTag(sequence, 0x30);
  if (sequence.end !== value.length) throw new X509Error("bad basicConstraints");
  const parts = children(value, sequence);
  let cursor = 0;
  let ca = false;
  if (parts[cursor]?.tag === 0x01) {
    ca = contentBytes(value, parts[cursor]!).some((byte) => byte !== 0);
    cursor += 1;
  }
  let pathLen: number | null = null;
  if (parts[cursor]?.tag === 0x02) {
    pathLen = smallInteger(unsignedInteger(value, parts[cursor]!));
    cursor += 1;
  }
  if (cursor !== parts.length) throw new X509Error("bad basicConstraints");
  return { ca, pathLen };
}

/** keyUsage 缺失视为不限制（老证书）；存在则必须含 keyCertSign(bit 5)。 */
function keyUsageAllowsKeyCertSign(cert: ParsedCertificate): boolean {
  const extension = cert.extensions.get("2.5.29.15");
  if (extension === undefined) return true;
  const value = extension.value;
  const bits = readTlv(value, 0);
  expectTag(bits, 0x03);
  const content = contentBytes(value, bits);
  if (content.length < 2) throw new X509Error("bad keyUsage");
  if (content[0]! > 7) throw new X509Error("bad keyUsage");
  return (content[1]! & 0x04) !== 0;
}

function hasNonCriticalExtension(cert: ParsedCertificate, oid: string): boolean {
  const extension = cert.extensions.get(oid);
  return extension !== undefined && !extension.critical;
}

function derSigToRaw(signature: Uint8Array, size: number): Uint8Array {
  const sequence = readTlv(signature, 0);
  expectTag(sequence, 0x30);
  if (sequence.end !== signature.length) throw new X509Error("bad ECDSA signature");
  const parts = children(signature, sequence);
  if (parts.length !== 2) throw new X509Error("bad ECDSA signature");
  const r = unsignedInteger(signature, parts[0]!);
  const s = unsignedInteger(signature, parts[1]!);
  if (r.length > size || s.length > size) throw new X509Error("bad ECDSA signature");
  const raw = new Uint8Array(size * 2);
  raw.set(r, size - r.length);
  raw.set(s, size * 2 - s.length);
  return raw;
}

function unsignedInteger(bytes: Uint8Array, tlv: Tlv): Uint8Array {
  expectTag(tlv, 0x02);
  const value = contentBytes(bytes, tlv);
  if (value.length === 0) throw new X509Error("empty integer");
  // 符号位看原始首字节：正数可能带 0x00 前导做符号填充，必须先判符号再剥零。
  if ((value[0]! & 0x80) !== 0) throw new X509Error("negative integer");
  let offset = 0;
  while (offset < value.length - 1 && value[offset] === 0) offset += 1;
  const trimmed = value.subarray(offset);
  return trimmed.length === 1 && trimmed[0] === 0 ? new Uint8Array(0) : trimmed;
}

async function importPublicKey(cert: ParsedCertificate): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey(
      "spki",
      cert.spki,
      { name: "ECDSA", namedCurve: cert.curve as "P-256" | "P-384" | "P-521" },
      false,
      ["verify"],
    );
  } catch {
    throw new X509Error("bad public key");
  }
}

async function verifyLink(cert: ParsedCertificate, issuer: ParsedCertificate, now: number): Promise<void> {
  if (now < cert.notBefore || now > cert.notAfter) throw new X509Error("certificate expired");
  if (!equalBytes(cert.issuer, issuer.subject)) throw new X509Error("issuer mismatch");
  const key = await importPublicKey(issuer);
  const signature = derSigToRaw(cert.signature, curveSize(issuer.curve));
  let ok: boolean;
  try {
    ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: hashForSigOid(cert.signatureOid) },
      key,
      signature,
      cert.tbs,
    );
  } catch {
    throw new X509Error("signature verification failed");
  }
  if (!ok) throw new X509Error("bad certificate signature");
}

export interface ChainVerifyOptions {
  /** 受信根证书（DER）；默认仅 Apple Root CA - G3。测试可注入自建根。 */
  trustedRoots?: Uint8Array[];
  /** 是否允许链末尾不是受信根时追加受信根再验（默认允许）。 */
  allowAppendTrustedRoot?: boolean;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function verifyChainAgainstRoot(
  chain: ParsedCertificate[],
  now: number,
): Promise<ParsedCertificate> {
  const root = chain[chain.length - 1]!;
  if (now < root.notBefore || now > root.notAfter) {
    throw new X509Error("root certificate expired");
  }
  // 非根证书最多 2 张（leaf + intermediate）：候选链总以受信根结尾，
  // 所以合法链最长 3 张；在链验证内部也设限，防止直接调用导出函数绕过 JWS 层。
  if (chain.length > 3) {
    throw new X509Error("too many intermediate certificates");
  }
  for (let index = 0; index < chain.length - 1; index += 1) {
    await verifyLink(chain[index]!, chain[index + 1]!, now);
    // 签发者必须是 CA：basicConstraints CA:TRUE、keyUsage(若存在)含 keyCertSign，
    // 且 pathLenConstraint 覆盖其下中间 CA 数量（attacker 自签链在此被挡）。
    const issuer = chain[index + 1]!;
    const constraints = parseBasicConstraints(issuer);
    if (!constraints.ca) throw new X509Error("issuer is not a CA");
    if (!keyUsageAllowsKeyCertSign(issuer)) {
      throw new X509Error("issuer lacks keyCertSign");
    }
    if (constraints.pathLen !== null && index > constraints.pathLen) {
      throw new X509Error("pathLenConstraint exceeded");
    }
    // 中间证书（非根）必须带 Apple 通知中间证书扩展。
    const isIntermediate = index + 1 < chain.length - 1;
    if (
      isIntermediate &&
      !hasNonCriticalExtension(issuer, APPLE_ASSN_INTERMEDIATE_EXTENSION_OID)
    ) {
      throw new X509Error("missing App Store intermediate certificate extension");
    }
  }
  return chain[0]!;
}

/**
 * 验证 DER 证书链并返回叶证书。链可含受信根，也可省略根（追加受信根再验）。
 * 任何失败均抛 `X509Error`（调用方映射 400）。
 */
export async function verifyCertificateChain(
  chainDer: Uint8Array[],
  now: number,
  options: ChainVerifyOptions = {},
): Promise<ParsedCertificate> {
  if (chainDer.length < 2) throw new X509Error("chain too short");
  const roots = options.trustedRoots ?? [APPLE_ROOT_CA_G3_DER];
  const parsed = chainDer.map(parseCertificate);
  const pinHashes = await Promise.all(roots.map((root) => sha256Hex(root)));
  const lastHash = await sha256Hex(parsed[parsed.length - 1]!.der);

  const candidates: ParsedCertificate[][] = [];
  if (pinHashes.includes(lastHash)) {
    candidates.push(parsed);
  } else {
    if (options.allowAppendTrustedRoot === false) {
      throw new X509Error("last certificate is not a trusted root");
    }
    for (const root of roots) candidates.push([...parsed, parseCertificate(root)]);
  }

  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      return await verifyChainAgainstRoot(candidate, now);
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof X509Error) throw lastError;
  throw new X509Error("untrusted chain");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

/**
 * 验证 `x5c` JWS（Apple ASSN V2）：header `alg` 必须为 ES256，链必须链到受信根，
 * 签名有效后才解析 payload。失败抛 `X509Error`。
 */
export async function verifyX5cJws(
  jws: string,
  now: number,
  options: ChainVerifyOptions = {},
): Promise<Record<string, unknown>> {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new X509Error("bad JWS shape");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  let header: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerPart)));
  } catch {
    throw new X509Error("bad JWS header");
  }
  if (!isRecord(header) || header.alg !== "ES256") throw new X509Error("bad JWS algorithm");
  const x5c = header.x5c;
  if (!Array.isArray(x5c) || x5c.length < 2 || x5c.length > 3) {
    // 非根证书最多 2 张（leaf + intermediate）；第三张只能是受信根。
    throw new X509Error("bad x5c");
  }
  const chainDer: Uint8Array[] = [];
  for (const entry of x5c) {
    if (typeof entry !== "string") throw new X509Error("bad x5c entry");
    try {
      chainDer.push(base64ToBytes(entry));
    } catch {
      throw new X509Error("bad x5c entry");
    }
  }

  const leaf = await verifyCertificateChain(chainDer, now, {
    ...options,
    // 只有两张（leaf+intermediate）时才允许补受信根；第三张必须是受信根本身。
    allowAppendTrustedRoot: chainDer.length < 3,
  });
  // Apple Root CA - G3 也签发 WWDR 中间证书，仅链到根不足以区分普通开发者；
  // 叶证书必须带 ASSN 独立扩展（不是 EKU）且非 critical。
  if (!hasNonCriticalExtension(leaf, APPLE_ASSN_LEAF_EXTENSION_OID)) {
    throw new X509Error("missing App Store Server Notifications leaf extension");
  }
  const key = await importPublicKey(leaf);
  let signature: Uint8Array;
  try {
    signature = base64UrlToBytes(signaturePart);
  } catch {
    throw new X509Error("bad JWS signature");
  }
  const expectedSize = curveSize(leaf.curve) * 2;
  if (signature.length !== expectedSize) throw new X509Error("bad JWS signature");
  let ok: boolean;
  try {
    ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signature,
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    throw new X509Error("JWS verification failed");
  }
  if (!ok) throw new X509Error("bad JWS signature");

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadPart)));
  } catch {
    throw new X509Error("bad JWS payload");
  }
  if (!isRecord(payload)) throw new X509Error("bad JWS payload");
  return payload;
}

function base64UrlToBytes(text: string): Uint8Array {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return base64ToBytes(padded);
}
