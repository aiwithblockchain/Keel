import {
  MEMBERSHIP_PRODUCT_IDS,
  type AppState,
  type MembershipConflictHint,
  type MembershipStatus,
  type PendingMembershipErrorCode,
  type PendingMembershipSummary,
  type PlatformKind,
  type SubscriptionAuditState,
} from "@keel/contracts";

/**
 * Client-side entitlement state for the StoreKit membership surface.
 *
 * The server owns the entitlement: this module never infers PLUS from a
 * local StoreKit result. It keeps the last authoritative `GET /v1/membership`
 * snapshot alongside the local operation overlay (purchase/restore/switch
 * confirmation), decides the top-level UI state, and owns the GET single-flight.
 */

export type MembershipPlanName = "quarterly" | "annual";

/** Local phase for UI and gating; `unknown` always passes. */
export type MembershipPhase = "active" | "expired" | "unknown";

/** Top-level state exposed to membership surfaces. */
export type MembershipTopState =
  | "CHECKING"
  | "CHECK_FAILED"
  | "FREE"
  | "PROCESSING"
  | "PLUS";

/** Local classification of a subscription chain owned by another account. */
export type OwnershipConflictKind = "active_other" | "expired_other" | "unknown";

/** Which path detected an ownership conflict (memory-only diagnostics). */
export type OwnershipConflictSource =
  | "preflight"
  | "restore"
  | "purchase"
  | "drain";

/**
 * In-memory ownership conflict for the current address/epoch. Never persisted
 * and never an entitlement source; only drives the blocked presentation.
 */
export interface OwnershipConflict {
  /** null until an ownership check (or submit 409) classifies the chain. */
  kind: OwnershipConflictKind | null;
  detectedVia: OwnershipConflictSource;
  checkedAt: number;
  /** true once the server confirmed `bound_other` for a chain. */
  confirmed: boolean;
}

/** Sticky #22 conflict raised by a direct purchase / owned-submit 409. */
export interface PurchaseConflictState {
  kind: OwnershipConflictKind | null;
  confirmed: boolean;
  detectedVia: "purchase" | "probe";
  at: number;
}

export type EntitlementProbeStatus = "idle" | "checking" | "done" | "failed";
export type EntitlementProbeFailureReason = "local" | "server";

/** Read-only preflight probe state (memory-only, address/epoch scoped). */
export interface EntitlementProbeState {
  status: EntitlementProbeStatus;
  address: string;
  epoch: number;
  checkedAt?: number;
  failedAt?: number;
  reason?: EntitlementProbeFailureReason;
  retryAfterMs?: number;
  inFlight: boolean;
  /** Whether the current/last attempt was a user-triggered App Store sync. */
  sync: boolean;
  /** A user recheck failed/cancelled while a blocked card stayed visible. */
  recheckFailed?: boolean;
  ownedSubmitting: boolean;
}

/** `unbound` chain classification for the current account (memory-only). */
export type UnboundState = "active" | "unknown" | null;

/** Derived page state shared by the page, paywall, settings and account rows. */
export type MembershipPageState =
  | MembershipTopState
  | "BLOCKED"
  | "BLOCKED_UNBOUND"
  | "PROBE_FAILED";

/** Preflight results older than this are stale and trigger a rescan. */
export const MEMBERSHIP_PROBE_TTL_MS = 60_000;

export type MembershipOperationKind =
  | "purchase"
  | "restore"
  | "switch"
  | "approval";

export type MembershipOperationPhase =
  | "PURCHASING"
  | "AWAITING_APPROVAL"
  | "RESTORING"
  | "CONFIRMING";

export interface MembershipOperation {
  kind: MembershipOperationKind;
  phase: MembershipOperationPhase;
  fromEntitlement: "free" | "plus";
  targetPlan?: MembershipPlanName;
  targetProductId?: string;
  startedAt: number;
  /** When the switch entered CONFIRMING; bounds unconfirmed switch waiting. */
  confirmingAt?: number;
  /** Retry-After / 429 floor preserved for the UI layer. */
  retryAfterMs?: number;
  /** Whether the operation came from a local UI flow or shell pending hydrate. */
  origin?: "local" | "shell";
}

export interface AwaitingApprovalMarker {
  productId?: string;
  targetPlan?: MembershipPlanName;
  fromEntitlement: "free" | "plus";
  startedAt: number;
}

export type MembershipPendingHydration =
  | "idle"
  | "loading"
  | "loaded"
  | "failed";

export type MembershipBanner = "welcome" | "restored" | "active";

export type MembershipNotice =
  | "membershipEnded"
  | "awaitingNotApproved"
  | "restoreNone";

export interface MembershipUiError {
  scope: "purchase" | "restore" | "management";
  code: string;
}

export type MembershipProductPrices = Partial<
  Record<MembershipPlanName, { displayPrice: string } | null>
>;

/** The subset of `VaultCoreClient` these helpers need. */
export interface MembershipCore {
  membershipStatus?(): Promise<MembershipStatus>;
}

/** A foreground refresh is skipped when the last read is this fresh. */
export const MEMBERSHIP_REFRESH_MIN_INTERVAL_MS = 60_000;

/** While unlocked and in the foreground, refresh at most this often. */
export const MEMBERSHIP_REFRESH_TICK_MS = 300_000;

/** A pre-gate refresh may hold the action this long before using the cache. */
export const MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS = 3_000;

/** Offline grace is zero: the phase is a strict `until > now` comparison. */
export const MEMBERSHIP_OFFLINE_GRACE_MS = 0;

/** Consecutive normal refresh failures back off through these delays. */
export const MEMBERSHIP_REFRESH_BACKOFF_MS = [
  30_000, 60_000, 120_000, 300_000,
] as const;

/** GET confirmation polling after StoreKit verified: 0s first, then these. */
export const MEMBERSHIP_CONFIRM_POLL_DELAYS_MS = [
  0, 2_000, 5_000, 10_000, 30_000, 60_000,
] as const;

/** Max time an unconfirmed switch may stay CONFIRMING before settling. */
export const MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS = 60_000;

/** UI's short retry for StoreKit pending-transaction drain failures only. */
export const PENDING_DRAIN_RETRY_DELAYS_MS = [
  5_000, 15_000, 30_000, 60_000, 120_000, 300_000,
] as const;

/** Ask-to-Buy local marker lifetime. */
export const AWAITING_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const PENDING_PLAN_CHANGE_PREFIX = "keel.membership.pendingPlanChange:";
const AWAITING_APPROVAL_PREFIX = "keel.membership.awaitingApproval:";
/** UI acknowledgment only; never an entitlement or pending marker. */
const LAST_ERROR_ACK_PREFIX = "keel.membership.lastErrorAck:";

export interface MembershipSnapshot {
  status: MembershipStatus;
  checkedAt: number;
}

/** Minimal sync storage needed by the local fallback markers. */
export interface MembershipStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Derives the phase from a cached answer; no cache means `unknown`. */
export function membershipPhase(
  snapshot: MembershipSnapshot | null,
  now: number,
): MembershipPhase {
  if (!snapshot) {
    return "unknown";
  }
  return snapshot.status.active === true &&
    snapshot.status.until > now + MEMBERSHIP_OFFLINE_GRACE_MS
    ? "active"
    : "expired";
}

/**
 * Classifies a set of `bound_other` chains: any active chain wins, then any
 * expired chain, otherwise unknown (grace/billing retry/revoked/unknown).
 */
export function classifyOwnershipConflictKind(
  chains: ReadonlyArray<{ state: SubscriptionAuditState }>,
): OwnershipConflictKind {
  if (chains.some((chain) => chain.state === "active")) {
    return "active_other";
  }
  if (chains.some((chain) => chain.state === "expired")) {
    return "expired_other";
  }
  return "unknown";
}

/** Maps a server tier to one of the two known plans; unknown returns null. */
export function membershipTierPlan(
  tier: string | null | undefined,
): MembershipPlanName | null {
  return tier === "quarterly" || tier === "annual" ? tier : null;
}

/**
 * True when a status row carries evidence of a past or present membership.
 * Expired rows keep `until > 0`, revoked rows may keep only `source`, and a
 * never-subscribed FREE row has all three fields empty.
 */
export function hadMembership(
  status: Pick<MembershipStatus, "until" | "tier" | "source">,
): boolean {
  return status.until > 0 || status.tier !== "" || status.source !== "";
}

export function membershipPlanForProductId(
  productId: string | null | undefined,
  products?: Partial<Record<MembershipPlanName, { id?: string }>> | null,
): MembershipPlanName | null {
  if (!productId) {
    return null;
  }
  if (products?.quarterly?.id === productId) {
    return "quarterly";
  }
  if (products?.annual?.id === productId) {
    return "annual";
  }
  if (productId === MEMBERSHIP_PRODUCT_IDS.quarterly) {
    return "quarterly";
  }
  if (productId === MEMBERSHIP_PRODUCT_IDS.annual) {
    return "annual";
  }
  return null;
}

/** Plan selected by an arrow key in the two-option radiogroup (wraps). */
export function membershipPlanForArrow(
  key: string,
  current: MembershipPlanName,
): MembershipPlanName | null {
  switch (key) {
    case "ArrowLeft":
    case "ArrowUp":
      return current === "quarterly" ? "annual" : "quarterly";
    case "ArrowRight":
    case "ArrowDown":
      return current === "annual" ? "quarterly" : "annual";
    default:
      return null;
  }
}

/**
 * True when the first read failed and there is still no cached answer, so the
 * UI can show a retry instead of an endless CHECKING state.
 */
export function membershipRefreshFailed(store: MembershipStore): boolean {
  return store.getSnapshot() === null && store.retryDelayMs() > 0;
}

/** Top-level state derived from the cached entitlement and overlay. */
export function membershipTopState(
  store: MembershipStore,
  now = Date.now(),
): MembershipTopState {
  const snapshot = store.getSnapshot();
  const operation = store.operation;
  if (!snapshot) {
    if (operation) {
      return "PROCESSING";
    }
    if (store.pendingHydration === "failed") {
      return "CHECK_FAILED";
    }
    if (!store.readSettled || store.pendingHydration === "loading") {
      return "CHECKING";
    }
    return "CHECK_FAILED";
  }
  const phase = membershipPhase(snapshot, now);
  if (phase === "active") {
    return "PLUS";
  }
  if (operation) {
    return "PROCESSING";
  }
  if (store.pendingHydration === "failed") {
    return "CHECK_FAILED";
  }
  // Fail closed on the first render: a cached FREE answer must wait for the
  // parallel pendingMembership hydrate before purchase entries appear.
  if (store.pendingHydration === "loading") {
    return "CHECKING";
  }
  return "FREE";
}

/**
 * Derived page state with the ownership-preflight gate (v3.4 §2.4).
 *
 * `!canPurchase` (Android/desktop/web) skips probe/conflict/blocked rules and
 * falls straight back to the existing top state so `platformNote`/`androidNote`
 * keep rendering. With `canPurchase`, a FREE answer stays CHECKING until the
 * probe for the current address/epoch is done and fresh.
 */
export function membershipPageState(
  store: MembershipStore,
  now = Date.now(),
  canPurchase = false,
): MembershipPageState {
  if (!canPurchase) {
    return membershipTopState(store, now);
  }
  const snapshot = store.getSnapshot();
  const operation = store.operation;
  const probe = store.entitlementProbe;
  const probeScoped =
    store.address !== "" &&
    probe.address === store.address &&
    probe.epoch === store.epoch;
  if (!snapshot) {
    if (operation || store.pendingSummary?.pending === true) {
      return "PROCESSING";
    }
    if (store.pendingHydration === "failed") {
      return "CHECK_FAILED";
    }
    if (
      !store.readSettled ||
      store.pendingHydration === "idle" ||
      store.pendingHydration === "loading"
    ) {
      return "CHECKING";
    }
    return "CHECK_FAILED";
  }
  if (membershipPhase(snapshot, now) === "active") {
    return "PLUS";
  }
  if (store.pendingHydration === "failed") {
    return "CHECK_FAILED";
  }
  if (store.ownershipConflict !== null) {
    return "BLOCKED";
  }
  if (store.unboundState !== null) {
    return "BLOCKED_UNBOUND";
  }
  if (operation || probe.ownedSubmitting) {
    return "PROCESSING";
  }
  if (probeScoped && probe.status === "failed") {
    return "PROBE_FAILED";
  }
  if (store.pendingSummary?.pending === true) {
    return "PROCESSING";
  }
  if (store.pendingHydration !== "loaded") {
    return "CHECKING";
  }
  const probeFresh =
    probeScoped &&
    probe.status === "done" &&
    probe.checkedAt !== undefined &&
    !probe.inFlight &&
    now - probe.checkedAt < MEMBERSHIP_PROBE_TTL_MS;
  if (!probeFresh) {
    return "CHECKING";
  }
  return "FREE";
}

/**
 * B6: only an active iOS entitlement with a known tier and product id may
 * show StoreKit actions (switch/manage). Web/manual or incomplete rows stay
 * read-only on every platform.
 */
export function membershipStoreKitManaged(
  status: MembershipStatus,
  now = Date.now(),
  products?: Partial<Record<MembershipPlanName, { id?: string }>> | null,
): boolean {
  if (status.active !== true || status.until <= now) {
    return false;
  }
  if (status.source !== "ios") {
    return false;
  }
  if (typeof status.productId !== "string" || status.productId.length === 0) {
    return false;
  }
  if (membershipTierPlan(status.tier) === null) {
    return false;
  }
  return membershipPlanForProductId(status.productId, products) !== null;
}

/**
 * iOS and Android block media only when the cached entitlement is definitively
 * expired. Android has no purchase surface but shares the account entitlement,
 * so the gate still applies there. An unknown phase passes and lets the server
 * make the call; desktop and web always allow.
 */
export function mediaGateDecision(
  platform: PlatformKind,
  phase: MembershipPhase,
): "allow" | "block" {
  if (platform !== "ios" && platform !== "android") {
    return "allow";
  }
  return phase === "expired" ? "block" : "allow";
}

/** Holds the last authoritative answer and the shared UI overlay. */
export class MembershipStore {
  #snapshot: MembershipSnapshot | null = null;
  #failures = 0;
  #address = "";
  #epoch = 0;
  #listeners = new Set<() => void>();
  #version = 0;
  #operation: MembershipOperation | null = null;
  #pendingSummary: PendingMembershipSummary | null = null;
  #pendingHydration: MembershipPendingHydration = "idle";
  #readSettled = false;
  #banner: MembershipBanner | null = null;
  #notice: MembershipNotice | null = null;
  #error: MembershipUiError | null = null;
  #products: MembershipProductPrices | null = null;
  #requestSeq = 0;
  #appliedSeq = 0;
  #purchaseBlocked = false;
  #ownershipConflict: OwnershipConflict | null = null;
  #purchaseConflict: PurchaseConflictState | null = null;
  #entitlementProbe: EntitlementProbeState = {
    status: "idle",
    address: "",
    epoch: -1,
    inFlight: false,
    sync: false,
    ownedSubmitting: false,
  };
  #unboundState: UnboundState = null;
  #unboundEnded = false;
  #localExpiredOwn = false;
  #conflictHint: MembershipConflictHint | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): MembershipSnapshot | null => this.#snapshot;

  /** Monotonic version for components that depend on overlay fields too. */
  getVersion = (): number => this.#version;

  /** Bumped on every clear; an in-flight read compares it before writing. */
  get epoch(): number {
    return this.#epoch;
  }

  /** Address whose entitlement is tracked; empty when logged out/locked. */
  get address(): string {
    return this.#address;
  }

  get operation(): MembershipOperation | null {
    return this.#operation;
  }

  get pendingSummary(): PendingMembershipSummary | null {
    return this.#pendingSummary;
  }

  get pendingHydration(): MembershipPendingHydration {
    return this.#pendingHydration;
  }

  get readSettled(): boolean {
    return this.#readSettled;
  }

  get banner(): MembershipBanner | null {
    return this.#banner;
  }

  get notice(): MembershipNotice | null {
    return this.#notice;
  }

  get error(): MembershipUiError | null {
    return this.#error;
  }

  get products(): MembershipProductPrices | null {
    return this.#products;
  }

  /** True when a pre-GET reconcile failed; purchase stays disabled. */
  get purchaseBlocked(): boolean {
    return this.#purchaseBlocked;
  }

  get ownershipConflict(): OwnershipConflict | null {
    return this.#ownershipConflict;
  }

  get purchaseConflict(): PurchaseConflictState | null {
    return this.#purchaseConflict;
  }

  get entitlementProbe(): EntitlementProbeState {
    return this.#entitlementProbe;
  }

  get unboundState(): UnboundState {
    return this.#unboundState;
  }

  /** True when the probe found an unbound chain that simply ended (#8a). */
  get unboundEnded(): boolean {
    return this.#unboundEnded;
  }

  /** True when the local chain or server row shows a past membership (own). */
  get localExpiredOwn(): boolean {
    return this.#localExpiredOwn;
  }

  get conflictHint(): MembershipConflictHint | null {
    return this.#conflictHint;
  }

  /** Allocates a monotonic request sequence shared by GET and POST. */
  nextRequestSeq(): number {
    this.#requestSeq += 1;
    return this.#requestSeq;
  }

  markPurchaseBlocked(): void {
    if (this.#purchaseBlocked) {
      return;
    }
    this.#purchaseBlocked = true;
    this.#emit();
  }

  phase(now = Date.now()): MembershipPhase {
    return membershipPhase(this.#snapshot, now);
  }

  /**
   * Stores a server answer and clears the failure streak. When `seq` is
   * supplied, an answer older than the last applied GET/POST is dropped so a
   * slow GET can never overwrite a newer POST result.
   */
  apply(status: MembershipStatus, now = Date.now(), seq?: number): boolean {
    if (seq !== undefined) {
      if (seq < this.#appliedSeq) {
        return false;
      }
      this.#appliedSeq = seq;
      if (this.#requestSeq < seq) {
        this.#requestSeq = seq;
      }
    } else {
      this.#requestSeq += 1;
      this.#appliedSeq = this.#requestSeq;
    }
    const previous = this.#snapshot;
    const oldTop = membershipTopState(this, now);
    const wasActive =
      previous !== null &&
      previous.status.active === true &&
      previous.status.until > previous.checkedAt;
    const isActive =
      status.active === true &&
      status.until > now + MEMBERSHIP_OFFLINE_GRACE_MS;
    const wasBlocked = this.#purchaseBlocked;
    this.#snapshot = { status, checkedAt: now };
    this.#failures = 0;
    this.#readSettled = true;
    this.#purchaseBlocked = false;
    if (isActive) {
      // PLUS wins: conflicts, unbound cards and probe results never survive
      // an authoritative active answer; PLUS→FREE re-probes from scratch.
      this.#ownershipConflict = null;
      this.#purchaseConflict = null;
      this.#unboundState = null;
      this.#unboundEnded = false;
      this.#localExpiredOwn = false;
      this.#conflictHint = null;
      this.#entitlementProbe = {
        status: "idle",
        address: this.#address,
        epoch: this.#epoch,
        inFlight: false,
        sync: false,
        ownedSubmitting: this.#entitlementProbe.ownedSubmitting,
      };
    }
    if (wasBlocked && this.#error) {
      this.#error = null;
    }
    if (
      !isActive &&
      (wasActive || (previous === null && hadMembership(status)))
    ) {
      this.#notice = "membershipEnded";
      this.#banner = null;
    } else if (isActive) {
      if (this.#notice === "membershipEnded") {
        this.#notice = null;
      }
      if (this.#notice === "awaitingNotApproved") {
        this.#notice = null;
      }
    }
    this.#emit();
    const newTop = membershipTopState(this, now);
    if (oldTop !== newTop) {
      try {
        console.log(
          `[keel] iap stage=ui_state old=${oldTop} new=${newTop} reason=server_status`,
        );
      } catch {
        // Logging must never affect entitlement state.
      }
    }
    return true;
  }

  /** Local expiry tick: turning FREE at `until` shows the neutral notice. */
  expireIfDue(now = Date.now()): boolean {
    const snapshot = this.#snapshot;
    if (!snapshot || snapshot.status.until > now) {
      return false;
    }
    const had =
      snapshot.status.active === true || hadMembership(snapshot.status);
    if (!had) {
      return false;
    }
    if (
      this.#notice === "membershipEnded" &&
      this.#banner === null
    ) {
      return false;
    }
    this.#banner = null;
    this.#notice = "membershipEnded";
    this.#emit();
    return true;
  }

  /**
   * Drops the cached entitlement, overlay and tracked address; the next read
   * starts from `unknown`. Subscribers are kept.
   */
  clear(): void {
    const oldTop = membershipTopState(this, Date.now());
    this.#epoch += 1;
    this.#address = "";
    this.#snapshot = null;
    this.#failures = 0;
    this.#operation = null;
    this.#pendingSummary = null;
    this.#pendingHydration = "idle";
    this.#readSettled = false;
    this.#banner = null;
    this.#notice = null;
    this.#error = null;
    this.#requestSeq = 0;
    this.#appliedSeq = 0;
    this.#purchaseBlocked = false;
    this.#ownershipConflict = null;
    this.#purchaseConflict = null;
    this.#entitlementProbe = {
      status: "idle",
      address: "",
      epoch: -1,
      inFlight: false,
      sync: false,
      ownedSubmitting: false,
    };
    this.#unboundState = null;
    this.#unboundEnded = false;
    this.#localExpiredOwn = false;
    this.#conflictHint = null;
    this.#emit();
    const newTop = membershipTopState(this, Date.now());
    if (oldTop !== newTop) {
      try {
        console.log(
          `[keel] iap stage=ui_state old=${oldTop} new=${newTop} reason=restart`,
        );
      } catch {
        // Logging must never affect entitlement state.
      }
    }
  }

  /**
   * Clears the cache only when the session moves to a different address.
   * Re-selecting the same address keeps the cache.
   */
  switchAccount(address: string): void {
    if (address === this.#address) {
      return;
    }
    this.clear();
    this.#address = address;
  }

  /** Counts a failed refresh and returns how long to wait before the next. */
  noteFailure(): number {
    this.#failures = Math.min(
      this.#failures + 1,
      MEMBERSHIP_REFRESH_BACKOFF_MS.length,
    );
    return this.retryDelayMs();
  }

  /** Zero until a refresh fails; afterwards the backoff for that streak. */
  retryDelayMs(): number {
    if (this.#failures === 0) {
      return 0;
    }
    return MEMBERSHIP_REFRESH_BACKOFF_MS[this.#failures - 1];
  }

  markReadSettled(): void {
    if (this.#readSettled) {
      return;
    }
    this.#readSettled = true;
    this.#emit();
  }

  beginPendingHydration(): void {
    if (this.#pendingHydration === "loading") {
      return;
    }
    this.#pendingHydration = "loading";
    this.#emit();
  }

  completePendingHydration(summary: PendingMembershipSummary | null): void {
    this.#pendingSummary = summary;
    this.#conflictHint = summary?.conflictHint ?? null;
    this.#pendingHydration = "loaded";
    this.#emit();
  }

  failPendingHydration(): void {
    this.#pendingHydration = "failed";
    this.#emit();
  }

  setPendingSummary(summary: PendingMembershipSummary | null): void {
    this.#pendingSummary = summary;
    this.#conflictHint = summary?.conflictHint ?? null;
    if (this.#pendingHydration === "loaded") {
      this.#emit();
    }
  }

  setOperation(operation: MembershipOperation | null): void {
    this.#operation = operation;
    this.#emit();
  }

  updateOperation(patch: Partial<MembershipOperation>): void {
    if (!this.#operation) {
      return;
    }
    this.#operation = { ...this.#operation, ...patch };
    this.#emit();
  }

  clearOperation(): void {
    if (!this.#operation) {
      return;
    }
    this.#operation = null;
    this.#emit();
  }

  setBanner(banner: MembershipBanner | null): void {
    if (this.#banner === banner) {
      return;
    }
    this.#banner = banner;
    this.#emit();
  }

  setNotice(notice: MembershipNotice | null): void {
    if (this.#notice === notice) {
      return;
    }
    this.#notice = notice;
    this.#emit();
  }

  setError(error: MembershipUiError | null): void {
    this.#error = error;
    this.#emit();
  }

  setProducts(products: MembershipProductPrices | null): void {
    this.#products = products;
    this.#emit();
  }

  /** Starts a probe attempt for the current address/epoch. */
  beginProbe(options: { sync: boolean }): void {
    this.#entitlementProbe = {
      status: "checking",
      address: this.#address,
      epoch: this.#epoch,
      inFlight: true,
      sync: options.sync,
      ownedSubmitting: this.#entitlementProbe.ownedSubmitting,
    };
    this.#emit();
  }

  /** Marks the current probe done for the current address/epoch. */
  completeProbeDone(options: { checkedAt: number }): void {
    this.#entitlementProbe = {
      status: "done",
      address: this.#address,
      epoch: this.#epoch,
      checkedAt: options.checkedAt,
      inFlight: false,
      sync: this.#entitlementProbe.sync,
      ownedSubmitting: this.#entitlementProbe.ownedSubmitting,
    };
    this.#emit();
  }

  /** Marks a probe result stale so the reactive trigger re-verifies FREE. */
  invalidateProbe(): void {
    const probe = this.#entitlementProbe;
    if (probe.status !== "done" && !probe.inFlight) {
      return;
    }
    this.#entitlementProbe = {
      status: "idle",
      address: this.#address,
      epoch: this.#epoch,
      inFlight: false,
      sync: false,
      ownedSubmitting: probe.ownedSubmitting,
    };
    this.#emit();
  }

  failProbe(options: {
    reason: EntitlementProbeFailureReason;
    retryAfterMs?: number;
    failedAt: number;
    sync: boolean;
  }): void {
    this.#entitlementProbe = {
      status: "failed",
      address: this.#address,
      epoch: this.#epoch,
      reason: options.reason,
      failedAt: options.failedAt,
      ...(options.retryAfterMs !== undefined
        ? { retryAfterMs: options.retryAfterMs }
        : {}),
      inFlight: false,
      sync: options.sync,
      ownedSubmitting: false,
    };
    this.#emit();
  }

  /**
   * A user recheck failed while a blocked/unbound card stayed visible: keep
   * the card and previous done timestamp, flag the retryable recheck failure
   * and leave the conflict untouched.
   */
  restoreProbeAfterRecheckFailure(options: {
    reason: EntitlementProbeFailureReason;
    retryAfterMs?: number;
  }): void {
    const previous = this.#entitlementProbe;
    this.#entitlementProbe = {
      status: "done",
      address: this.#address,
      epoch: this.#epoch,
      ...(previous.checkedAt !== undefined
        ? { checkedAt: previous.checkedAt }
        : {}),
      reason: options.reason,
      ...(options.retryAfterMs !== undefined
        ? { retryAfterMs: options.retryAfterMs }
        : {}),
      inFlight: false,
      sync: true,
      recheckFailed: true,
      ownedSubmitting: false,
    };
    this.#emit();
  }

  setOwnedSubmitting(value: boolean): void {
    if (this.#entitlementProbe.ownedSubmitting === value) {
      return;
    }
    this.#entitlementProbe = {
      ...this.#entitlementProbe,
      ownedSubmitting: value,
    };
    this.#emit();
  }

  /** Clears probe/conflict/unbound/hint state (used on scope changes). */
  resetProbeState(): void {
    const changed =
      this.#ownershipConflict !== null ||
      this.#purchaseConflict !== null ||
      this.#unboundState !== null ||
      this.#unboundEnded ||
      this.#localExpiredOwn ||
      this.#conflictHint !== null ||
      this.#entitlementProbe.status !== "idle" ||
      this.#entitlementProbe.inFlight ||
      this.#entitlementProbe.ownedSubmitting ||
      this.#entitlementProbe.address !== "" ||
      this.#entitlementProbe.epoch !== -1;
    this.#ownershipConflict = null;
    this.#purchaseConflict = null;
    this.#unboundState = null;
    this.#unboundEnded = false;
    this.#localExpiredOwn = false;
    this.#conflictHint = null;
    this.#entitlementProbe = {
      status: "idle",
      address: this.#address,
      epoch: this.#epoch,
      inFlight: false,
      sync: false,
      ownedSubmitting: false,
    };
    if (changed) {
      this.#emit();
    }
  }

  setOwnershipConflict(conflict: OwnershipConflict | null): void {
    const prev = this.#ownershipConflict;
    if (
      prev === null &&
      conflict === null
    ) {
      return;
    }
    if (
      prev !== null &&
      conflict !== null &&
      prev.kind === conflict.kind &&
      prev.detectedVia === conflict.detectedVia &&
      prev.checkedAt === conflict.checkedAt &&
      prev.confirmed === conflict.confirmed
    ) {
      return;
    }
    this.#ownershipConflict = conflict;
    this.#emit();
  }

  setPurchaseConflict(conflict: PurchaseConflictState | null): void {
    const prev = this.#purchaseConflict;
    if (prev === null && conflict === null) {
      return;
    }
    if (
      prev !== null &&
      conflict !== null &&
      prev.kind === conflict.kind &&
      prev.confirmed === conflict.confirmed &&
      prev.detectedVia === conflict.detectedVia &&
      prev.at === conflict.at
    ) {
      return;
    }
    this.#purchaseConflict = conflict;
    this.#emit();
  }

  setUnboundState(state: UnboundState): void {
    if (this.#unboundState === state) {
      return;
    }
    this.#unboundState = state;
    this.#emit();
  }

  setUnboundEnded(value: boolean): void {
    if (this.#unboundEnded === value) {
      return;
    }
    this.#unboundEnded = value;
    this.#emit();
  }

  setLocalExpiredOwn(value: boolean): void {
    if (this.#localExpiredOwn === value) {
      return;
    }
    this.#localExpiredOwn = value;
    this.#emit();
  }

  setConflictHint(hint: MembershipConflictHint | null): void {
    const prev = this.#conflictHint;
    if (prev === null && hint === null) {
      return;
    }
    if (
      prev !== null &&
      hint !== null &&
      prev.kind === hint.kind &&
      prev.at === hint.at
    ) {
      return;
    }
    this.#conflictHint = hint;
    this.#emit();
  }

  /** Emits without changing data (used by the expiry timer). */
  notify(): void {
    this.#emit();
  }

  #emit(): void {
    this.#version += 1;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

export function createMembershipStore(): MembershipStore {
  return new MembershipStore();
}

/** True when a foreground pass has something to fetch (or has never read). */
export function shouldRefreshOnForeground(
  store: MembershipStore,
  now = Date.now(),
): boolean {
  const snapshot = store.getSnapshot();
  if (snapshot === null) {
    return true;
  }
  // Within 60s of expiry (or already expired) the read is forced even inside
  // the normal minimum interval; exactly 60s before expiry stays fresh.
  if (snapshot.status.until - now < MEMBERSHIP_REFRESH_MIN_INTERVAL_MS) {
    return true;
  }
  return now - snapshot.checkedAt >= MEMBERSHIP_REFRESH_MIN_INTERVAL_MS;
}

interface GetAttempt {
  epoch: number;
  promise: Promise<GetOutcome>;
  normalFailureNoted: boolean;
}

interface GetOutcome {
  ok: boolean;
  stale: boolean;
  status: MembershipStatus | null;
  retryAfterMs?: number;
}

function errorRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const record = error as { retryAfterMs?: unknown; retry_after_ms?: unknown };
  const value = record.retryAfterMs ?? record.retry_after_ms;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

const inFlightGets = new WeakMap<MembershipStore, GetAttempt>();

function startGet(
  store: MembershipStore,
  core: MembershipCore,
  now: number,
): GetAttempt {
  const epoch = store.epoch;
  const seq = store.nextRequestSeq();
  const promise = (async (): Promise<GetOutcome> => {
    if (typeof core.membershipStatus !== "function") {
      return { ok: false, stale: false, status: null };
    }
    try {
      const status = await core.membershipStatus.call(core);
      if (store.epoch !== epoch) {
        return { ok: false, stale: true, status: null };
      }
      store.apply(status, now, seq);
      return { ok: true, stale: false, status };
    } catch (error) {
      const retryAfterMs = errorRetryAfterMs(error);
      return {
        ok: false,
        stale: false,
        status: null,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
  })();
  const attempt: GetAttempt = { epoch, promise, normalFailureNoted: false };
  inFlightGets.set(store, attempt);
  void promise.finally(() => {
    if (inFlightGets.get(store) === attempt) {
      inFlightGets.delete(store);
    }
  });
  return attempt;
}

async function runGet(
  store: MembershipStore,
  core: MembershipCore,
  source: "normal" | "quick",
  now: number,
): Promise<GetOutcome> {
  const epoch = store.epoch;
  let attempt = inFlightGets.get(store);
  if (!attempt || attempt.epoch !== epoch) {
    attempt = startGet(store, core, now);
  }
  const outcome = await attempt.promise;
  if (store.epoch !== epoch) {
    return { ok: false, stale: true, status: null };
  }
  if (!outcome.ok) {
    if (typeof core.membershipStatus !== "function") {
      if (source === "normal") {
        store.noteFailure();
        store.markReadSettled();
      }
      return outcome;
    }
    if (source === "normal") {
      if (!attempt.normalFailureNoted) {
        attempt.normalFailureNoted = true;
        store.noteFailure();
      }
      store.markReadSettled();
    }
  }
  return outcome;
}

/**
 * Reads the entitlement once (shared single-flight per address/epoch). A
 * failed read keeps the previous snapshot and records normal backoff.
 */
export async function refreshMembership(
  store: MembershipStore,
  core: MembershipCore,
  now = Date.now(),
): Promise<MembershipPhase> {
  await runGet(store, core, "normal", now);
  return store.phase(now);
}

/** Fast confirmation poll; failures never touch the normal backoff. */
export async function pollMembershipStatus(
  store: MembershipStore,
  core: MembershipCore,
  now = Date.now(),
): Promise<{
  active: boolean;
  failed: boolean;
  stale: boolean;
  status: MembershipStatus | null;
  retryAfterMs?: number;
}> {
  const outcome = await runGet(store, core, "quick", now);
  if (outcome.stale) {
    return { active: false, failed: false, stale: true, status: null };
  }
  if (!outcome.ok || !outcome.status) {
    return {
      active: false,
      failed: true,
      stale: false,
      status: null,
      ...(outcome.retryAfterMs !== undefined
        ? { retryAfterMs: outcome.retryAfterMs }
        : {}),
    };
  }
  return {
    active: outcome.status.until > now,
    failed: false,
    stale: false,
    status: outcome.status,
  };
}

/**
 * Keeps the entitlement store in step with the session view. A logged-out
 * view clears the cache, epoch and failure backoff; a signed-in view switches
 * to its address.
 */
export function syncMembershipSession(
  store: MembershipStore,
  view: { loggedIn: boolean; address: string },
): void {
  if (!view.loggedIn) {
    store.clear();
  } else {
    store.switchAccount(view.address);
  }
}

/**
 * A session view may poke the refresh loop only after a real login/unlock;
 * logout and hard-lock views (including empty addresses) just clear the store.
 */
export function shouldPokeMembershipSession(view: {
  loggedIn: boolean;
  address: string;
}): boolean {
  return view.loggedIn && view.address !== "";
}

/**
 * Keeps the cached entitlement fresh while the app is in the foreground: one
 * read on activation, then one per `MEMBERSHIP_REFRESH_TICK_MS` until the app
 * goes to the background, plus an expiry timer that forces a read at `until`.
 */
export function startMembershipRefreshLoop(input: {
  store: MembershipStore;
  core: MembershipCore;
  subscribeAppState: (listener: (state: AppState) => void) => () => void;
  getAppState?: () => AppState;
  now?: () => number;
}): {
  poke(): void;
  refreshNow(): Promise<MembershipPhase>;
  stop(): void;
} {
  const { store, core, subscribeAppState } = input;
  const now = input.now ?? Date.now;
  let active = input.getAppState ? input.getAppState() === "active" : true;
  let timer: ReturnType<typeof setInterval> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let stopped = false;

  const clearExpiry = (): void => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };

  const scheduleExpiry = (): void => {
    clearExpiry();
    if (stopped || !active) {
      return;
    }
    const snapshot = store.getSnapshot();
    if (!snapshot || snapshot.status.until <= now()) {
      return;
    }
    // Wake once in the last minute to reconcile a renewal before expiry, then
    // again at `until` to flip FREE and force an authoritative read.
    const nearExpiryAt = snapshot.status.until - MEMBERSHIP_REFRESH_MIN_INTERVAL_MS;
    const target = now() < nearExpiryAt ? nearExpiryAt : snapshot.status.until;
    const delay = Math.min(Math.max(0, target - now()), 86_400_000);
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      if (stopped || !active) {
        return;
      }
      const current = store.getSnapshot();
      if (!current || current.status.until !== snapshot.status.until) {
        scheduleExpiry();
        return;
      }
      const at = now();
      if (at >= snapshot.status.until) {
        store.expireIfDue(at);
        lastAttemptAt = at;
        void refreshMembership(store, core, at).finally(scheduleExpiry);
        return;
      }
      if (at - lastAttemptAt >= store.retryDelayMs()) {
        lastAttemptAt = at;
        void refreshMembership(store, core, at).finally(scheduleExpiry);
      } else {
        scheduleExpiry();
      }
    }, delay);
  };

  const pass = (forceDue = false): void => {
    if (stopped || !active) {
      return;
    }
    const at = now();
    if (!forceDue && !shouldRefreshOnForeground(store, at)) {
      return;
    }
    if (at - lastAttemptAt < store.retryDelayMs()) {
      return;
    }
    lastAttemptAt = at;
    void refreshMembership(store, core, at).finally(scheduleExpiry);
  };

  const startTimer = (): void => {
    if (timer === undefined) {
      timer = setInterval(() => pass(), MEMBERSHIP_REFRESH_TICK_MS);
    }
  };

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const stopApp = subscribeAppState((state) => {
    const wasActive = active;
    active = state === "active";
    if (active) {
      startTimer();
      pass(!wasActive);
      scheduleExpiry();
    } else {
      stopTimer();
      clearExpiry();
    }
  });
  if (active) {
    startTimer();
    pass();
    scheduleExpiry();
  }

  return {
    poke: () => pass(),
    async refreshNow(): Promise<MembershipPhase> {
      lastAttemptAt = now();
      try {
        return await refreshMembership(store, core, now());
      } finally {
        scheduleExpiry();
      }
    },
    stop(): void {
      stopped = true;
      stopTimer();
      clearExpiry();
      stopApp();
    },
  };
}

/** True when the cached answer says the server enforces the media gate. */
export function membershipEnforced(store: MembershipStore): boolean {
  return store.getSnapshot()?.status.enforced === true;
}

/**
 * Decides one media send before it reaches the queue.
 */
export async function gateMediaSend(input: {
  store: MembershipStore;
  core: MembershipCore;
  platform: PlatformKind;
}): Promise<"allow" | "block"> {
  const { store, core, platform } = input;
  if (platform !== "ios" && platform !== "android") {
    return "allow";
  }
  if (membershipEnforced(store) && store.phase() === "expired") {
    return "block";
  }
  const phase = shouldRefreshOnForeground(store)
    ? await preGateRefresh(store, core)
    : store.phase();
  if (!membershipEnforced(store)) {
    return "allow";
  }
  return mediaGateDecision(platform, phase);
}

/**
 * Refresh before gating a user action, but never hold the action longer than
 * the pre-gate timeout.
 */
export async function preGateRefresh(
  store: MembershipStore,
  core: MembershipCore,
  timeoutMs = MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS,
): Promise<MembershipPhase> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      refreshMembership(store, core),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return store.phase();
}

/* -------------------------------------------------------------------------- */
/* Local fallback markers (never an entitlement source)                       */
/* -------------------------------------------------------------------------- */

function readJsonMarker<T>(
  storage: MembershipStorage | null | undefined,
  key: string,
): T | null {
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

/** Removes a legacy local pending-plan marker; never read or trusted. */
export function clearPendingPlanChange(
  storage: MembershipStorage | null | undefined,
  address: string,
): void {
  if (!storage || !address) {
    return;
  }
  try {
    storage.removeItem(`${PENDING_PLAN_CHANGE_PREFIX}${address}`);
  } catch {
    // Best-effort cleanup.
  }
}

export function readAwaitingApproval(
  storage: MembershipStorage | null | undefined,
  address: string,
  now = Date.now(),
): AwaitingApprovalMarker | null {
  if (!storage || !address) {
    return null;
  }
  const key = `${AWAITING_APPROVAL_PREFIX}${address}`;
  const parsed = readJsonMarker<Partial<AwaitingApprovalMarker>>(storage, key);
  if (!parsed) {
    return null;
  }
  const fromEntitlement =
    parsed.fromEntitlement === "plus" ? "plus" : "free";
  const startedAt = parsed.startedAt;
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) {
    storage.removeItem(key);
    return null;
  }
  if (now - startedAt > AWAITING_APPROVAL_TTL_MS) {
    storage.removeItem(key);
    return null;
  }
  const targetPlan = membershipTierPlan(parsed.targetPlan);
  return {
    fromEntitlement,
    startedAt,
    ...(typeof parsed.productId === "string" && parsed.productId.length > 0
      ? { productId: parsed.productId }
      : {}),
    ...(targetPlan ? { targetPlan } : {}),
  };
}

export function writeAwaitingApproval(
  storage: MembershipStorage | null | undefined,
  address: string,
  marker: AwaitingApprovalMarker,
): void {
  if (!storage || !address) {
    return;
  }
  try {
    storage.setItem(
      `${AWAITING_APPROVAL_PREFIX}${address}`,
      JSON.stringify(marker),
    );
  } catch {
    // Best-effort local marker.
  }
}

export function clearAwaitingApproval(
  storage: MembershipStorage | null | undefined,
  address: string,
): void {
  if (!storage || !address) {
    return;
  }
  try {
    storage.removeItem(`${AWAITING_APPROVAL_PREFIX}${address}`);
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Reads the per-address acknowledgment of the shell's most recent permanent
 * replay failure so cold starts do not repeat the same error prompt. This is
 * UI bookkeeping only and never feeds entitlement or purchase gating.
 */
export function readLastErrorAck(
  storage: MembershipStorage | null | undefined,
  address: string,
): PendingMembershipErrorCode | null {
  if (!storage || !address) {
    return null;
  }
  try {
    const raw = storage.getItem(`${LAST_ERROR_ACK_PREFIX}${address}`);
    return raw === "INVALID_INPUT" || raw === "MEMBERSHIP_CONFLICT"
      ? raw
      : null;
  } catch {
    return null;
  }
}

export function writeLastErrorAck(
  storage: MembershipStorage | null | undefined,
  address: string,
  code: PendingMembershipErrorCode,
): void {
  if (!storage || !address) {
    return;
  }
  try {
    storage.setItem(`${LAST_ERROR_ACK_PREFIX}${address}`, code);
  } catch {
    // Best-effort local acknowledgment.
  }
}

export function clearLastErrorAck(
  storage: MembershipStorage | null | undefined,
  address: string,
): void {
  if (!storage || !address) {
    return;
  }
  try {
    storage.removeItem(`${LAST_ERROR_ACK_PREFIX}${address}`);
  } catch {
    // Best-effort cleanup.
  }
}
