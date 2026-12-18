/**
 * Membership entitlement and StoreKit purchase shared DTOs (StoreKit P3a/P5).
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

/**
 * Final App Store Connect product ids (2026-12-18) shared by
 * `membershipConfig.ts`, the shell and the local `Keel.storekit`
 * configuration. Builds may still override them through build env
 * `KEEL_MEMBERSHIP_QUARTERLY_PRODUCT_ID` /
 * `KEEL_MEMBERSHIP_ANNUAL_PRODUCT_ID` (or `KEEL_MEMBERSHIP_PRODUCT_ID` for the
 * annual plan). Prices and periods always come from StoreKit `Product`, never
 * from these constants.
 */
export const MEMBERSHIP_PRODUCT_IDS = {
  quarterly: "keel.membership.quarterly",
  annual: "keel.membership.annual",
} as const;

/** Subscription billing period as reported by StoreKit. */
export type PurchasePeriodUnit = "quarter" | "year";

/** One auto-renewable subscription fetched from the store. */
export interface PurchaseProduct {
  id: string;
  /** Store-localized price string; the UI displays it verbatim. */
  displayPrice: string;
  displayName?: string;
  periodUnit: PurchasePeriodUnit;
}

/**
 * Result of a StoreKit purchase attempt.
 * `purchased` ids are handed to the shell/kernel for server verification;
 * `pending` (Ask to Buy) waits for a later `Transaction.updates` delivery.
 */
export type PurchaseResult =
  | {
      result: "purchased";
      transactionId: string;
      originalTransactionId: string;
    }
  | { result: "cancelled" }
  | { result: "pending" };

/** Verified transactions returned by a restore (current entitlements). */
export interface PurchaseRestoreResult {
  transactionIds: string[];
  originalTransactionIds: string[];
}

/**
 * A verified transaction delivered asynchronously by StoreKit
 * `Transaction.updates` (for example a pending purchase approved later).
 */
export interface PendingPurchaseTransaction {
  transactionId: string;
  originalTransactionId: string;
}

/**
 * In-app purchase surface. Implemented only by the iOS shell; other platforms
 * omit `PlatformAdapter.purchases` and must not render purchase entries.
 * This contract only carries raw StoreKit results and transport notifications;
 * the shared UI (`packages/ui/src/membershipPurchase.ts`) owns the single
 * purchase/restore/pending-transaction orchestration (app-account-token,
 * verify submission, GET confirm and pending replay).
 */
export interface PurchaseAdapter {
  products(): Promise<PurchaseProduct[]>;
  purchase(productId: string, appAccountToken: string): Promise<PurchaseResult>;
  restore(): Promise<PurchaseRestoreResult>;
  manageSubscriptions(): Promise<void>;
  /**
   * Optional: returns verified transactions observed by
   * `Transaction.updates` (or `Transaction.unfinished` at launch) without
   * finishing them; the shared UI submits them to the server and the shell
   * finishes each transaction only after its server outcome is recorded.
   */
  takePendingTransactions?(): Promise<PendingPurchaseTransaction[]>;
  /**
   * Optional shell notification: pending StoreKit work may be drainable now
   * (after vault unlock / network gate open, or when a running
   * `Transaction.updates` delivery arrives). The shared UI drains on this
   * signal as well as on foreground activation and failed-drain retries.
   */
  subscribePendingTransactions?(listener: () => void): () => void;
}
