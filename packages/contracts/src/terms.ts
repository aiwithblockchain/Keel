/**
 * 条款接受记录（合规批阶段 3）。安装级本地记录，不联网。
 * Rust 侧单一来源：`crates/keel-contracts/src/terms.rs`。
 */
export const TERMS_VERSION = 1;

/** `terms_status {}` 与 `terms_accept` 的共同响应。 */
export interface TermsStatus {
  currentVersion: number;
  /** 精确相等才算已接受；旧版本需重新接受。 */
  acceptedVersion?: number;
  /** Unix 毫秒；未接受时缺省。 */
  acceptedAt?: number;
  /** 已接受文案的 SHA-256；文案定稿前可缺省。 */
  digest?: string;
}

/** `terms_accept { version, digest? }`；版本不符返回 INVALID_INPUT。 */
export interface TermsAcceptRequest {
  version: number;
  digest?: string;
}
