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
  /** Active iOS StoreKit product id; omitted when inactive/unknown/non-iOS. */
  productId?: string;
  /** true=auto-renew on, false=off; omitted when unknown/non-iOS/inactive. */
  autoRenew?: boolean;
  /**
   * Target product id scheduled for next renewal; omitted unless active,
   * autoRenew !== false, known, and different from productId.
   */
  pendingProductId?: string;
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
  /** true when the user cancelled the App Store authentication/sync sheet. */
  cancelled?: boolean;
}

export type PendingMembershipKind = "purchase" | "restore" | "switch";

/** Origin kind of a persisted conflict hint; unknown covers legacy/missing context. */
export type ConflictHintKind = PendingMembershipKind | "unknown";

/** Minimal persisted conflict hint (address hash + kind + timestamp; no ids). */
export interface MembershipConflictHint {
  kind: ConflictHintKind;
  /** Unix milliseconds when the conflict was recorded. */
  at: number;
}

/** Non-sensitive permanent failure code exposed with a cleared pending summary. */
export type PendingMembershipErrorCode =
  | "INVALID_INPUT"
  | "MEMBERSHIP_CONFLICT";

/** Whether a pending entry came from background drain or an explicit user action. */
export type PendingMembershipOrigin = "auto" | "manual";

/** Local-only metadata passed with submit; never forwarded to the server. */
export interface PendingMembershipContext {
  kind: PendingMembershipKind;
  /** Target StoreKit product id for purchase/switch (allowlisted, non-sensitive). */
  productId?: string;
  fromEntitlement?: "free" | "plus";
  /**
   * Local-only origin for the shell's pending replay metadata. Background
   * StoreKit drains set `auto`; explicit purchase/restore/switch set `manual`.
   */
  origin?: PendingMembershipOrigin;
}

/**
 * Read-only summary of the shell's pending-membership file for the currently
 * logged-in account; no ids/tokens. Representative fields come from the
 * earliest `startedAt` entry (ties: switch > restore > purchase).
 */
export interface PendingMembershipSummary {
  pending: boolean;
  count: number;
  kind?: PendingMembershipKind;
  productId?: string;
  fromEntitlement?: "free" | "plus";
  /**
   * Optional local-only origin echoed by newer shells for the representative
   * entry; absent on older shells, which fall back to existing prompt behavior.
   */
  origin?: PendingMembershipOrigin;
  startedAt?: number;
  /**
   * Minimum remaining replay floor across matching entries computed as
   * `max(0, retryAfterMs - (now - lastAttemptAt))`, not the raw stored value.
   */
  retryAfterMs?: number;
  /**
   * Optional non-sensitive permanent failure code from the last replay
   * attempt (400 `INVALID_INPUT` / 409 `MEMBERSHIP_CONFLICT`). Only returned
   * for the currently logged-in account (filtered by the initiator's
   * accountTag); retained after pending clears until the next purchase/restore
   * or successful settlement, and omitted by older shells.
   */
  lastError?: PendingMembershipErrorCode;
  /**
   * Optional minimal persisted conflict hint for the current account
   * (kind + recorded time only; no transaction ids/tokens). Returned even when
   * there are no pending entries; omitted by older shells. Only used after the
   * entitlement probe confirms a bound-other conflict.
   */
  conflictHint?: MembershipConflictHint;
}

/** Local read-only StoreKit audit state for one subscription chain. */
export type SubscriptionAuditState =
  | "active"
  | "grace"
  | "billing_retry"
  | "expired"
  | "revoked"
  | "unknown";

/** One original-transaction chain reported by the local StoreKit audit. */
export interface SubscriptionAuditChain {
  originalTransactionId: string;
  productId: string;
  state: SubscriptionAuditState;
  /** Unix milliseconds; omitted when the chain has no expiration date. */
  expiresAtMs?: number;
  /** Unix milliseconds; present when the chain was revoked. */
  revokedAtMs?: number;
}

/** Result of the local-only StoreKit subscription audit. */
export interface SubscriptionAuditResult {
  chains: SubscriptionAuditChain[];
}

/** Options for the local StoreKit audit; `sync` only for explicit user recheck. */
export interface SubscriptionAuditOptions {
  /** true only when the user taps “Check again” (calls `AppStore.sync`). */
  sync?: boolean;
}

/** Server-side ownership verdict for one original transaction id. */
export type OwnershipCheckStatus = "bound_other" | "owned_current" | "unbound";

/** Ownership verdict echoed for one requested original transaction id. */
export interface OwnershipCheckResultItem {
  originalTransactionId: string;
  status: OwnershipCheckStatus;
}

/** Result of the read-only server ownership check (1–4 ids per request). */
export interface OwnershipCheckResult {
  results: OwnershipCheckResultItem[];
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
  /**
   * Optional read-only summary of verified-but-unconfirmed transactions
   * persisted by the shell. Missing methods are treated as no pending work
   * (older shells); a production iOS shell implements this for cold-start
   * hydration without flashing FREE.
   */
  pendingMembership?(): Promise<PendingMembershipSummary>;
  /**
   * Optional local-only StoreKit audit (iOS). Missing methods fail closed in
   * the shared UI; `sync` is true only for an explicit user recheck.
   */
  subscriptionAudit?(options: SubscriptionAuditOptions): Promise<SubscriptionAuditResult>;
  /**
   * Optional read-only server ownership check for 1–4 original transaction
   * ids; missing methods fail closed in the shared UI.
   */
  ownershipCheck?(ids: string[]): Promise<OwnershipCheckResult>;
  /**
   * Optional iOS-only submit for an already-owned active chain (no
   * `AppStore.sync`, no pending/lastError writes); missing methods fail closed.
   */
  submitOwnedTransaction?(originalTransactionId: string): Promise<MembershipStatus>;
  /**
   * Optional iOS-only persisted conflict hint writer; idempotent, no-op on
   * older shells or non-iOS platforms.
   */
  recordConflictHint?(kind: ConflictHintKind): Promise<void>;
  /**
   * Optional iOS-only persisted conflict hint clearer for the current account;
   * missing methods are a no-op on older shells or non-iOS platforms.
   */
  clearConflictHint?(): Promise<void>;
}
