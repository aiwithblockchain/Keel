/**
 * Membership entitlement shared DTOs (StoreKit P3a).
 *
 * Shapes mirror the server responses in `server/src/membership.ts`:
 * `GET /v1/membership` returns `MembershipStatus`; the token endpoint returns
 * `{ token }`; the verify endpoint accepts exactly one of the two ids.
 */
export interface MembershipStatus {
  active: boolean;
  /** Unix milliseconds; 0 when there is no membership row. */
  until: number;
  tier: string;
  /** Audit-only purchase channel (`ios` / `web`); empty when never set. */
  source: string;
  /**
   * Optional: whether the server currently enforces the media membership gate
   * for this client's platform (kill switch × platform policy). When absent,
   * clients must not gate locally.
   */
  enforced?: boolean;
}

export interface AppAccountTokenResponse {
  token: string;
}

/** Exactly one of the two ids; the kernel rejects neither/both. */
export interface AppStoreVerifyRequest {
  transactionId?: string;
  originalTransactionId?: string;
}
