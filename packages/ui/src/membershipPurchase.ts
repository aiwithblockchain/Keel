import type {
  AppAccountTokenResponse,
  AppStoreVerifyRequest,
  MembershipStatus,
  PendingMembershipContext,
  PendingMembershipErrorCode,
  PendingMembershipOrigin,
  PendingMembershipSummary,
  PlatformAdapter,
  PurchaseAdapter,
  PurchaseProduct,
} from "@keel/contracts";
import { MEMBERSHIP_PRODUCT_IDS } from "@keel/contracts";

import {
  AWAITING_APPROVAL_TTL_MS,
  MEMBERSHIP_CONFIRM_POLL_DELAYS_MS,
  MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS,
  MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS,
  PENDING_DRAIN_RETRY_DELAYS_MS,
  clearAwaitingApproval,
  clearLastErrorAck,
  clearPendingPlanChange,
  membershipPhase,
  membershipPlanForProductId,
  membershipStoreKitManaged,
  membershipTierPlan,
  membershipTopState,
  pollMembershipStatus,
  readAwaitingApproval,
  readLastErrorAck,
  refreshMembership,
  syncMembershipSession,
  writeAwaitingApproval,
  writeLastErrorAck,
  type AwaitingApprovalMarker,
  type MembershipCore,
  type MembershipOperation,
  type MembershipOperationKind,
  type MembershipPhase,
  type MembershipPlanName,
  type MembershipProductPrices,
  type MembershipStorage,
  type MembershipStore,
} from "./membershipState.ts";

export { PENDING_DRAIN_RETRY_DELAYS_MS } from "./membershipState.ts";

/** Redacted IAP diagnostics: stage names, enums, booleans, counts and ms. */
function iapLog(message: string): void {
  try {
    console.log(`[keel] iap ${message}`);
  } catch {
    // Logging must never affect purchase or confirmation state.
  }
}

function iapSafeCode(code: string): string {
  const known = new Set([
    "INVALID_INPUT",
    "VAULT_UNINITIALIZED",
    "VAULT_LOCKED",
    "AUTH_FAILED",
    "AUTH_BACKOFF",
    "BIOMETRIC_UNAVAILABLE",
    "BIOMETRIC_CANCELLED",
    "BIOMETRIC_KEY_INVALIDATED",
    "BIOMETRIC_LOCKOUT",
    "PUSH_UNAVAILABLE",
    "NOTIFICATION_DENIED",
    "NETWORK",
    "MEMBERSHIP_REQUIRED",
    "NOT_FOUND",
    "FORBIDDEN",
    "RATE_LIMITED",
    "CONFLICT",
    "MEDIA_TOO_LARGE",
    "MEDIA_FORMAT_UNSUPPORTED",
    "MEDIA_EXPIRED",
    "MEMBERSHIP_CONFLICT",
    "APPSTORE_UNAVAILABLE",
    "INTERNAL",
  ]);
  return known.has(code) ? code : "INTERNAL";
}

function iapErrorCode(error: unknown): string {
  return iapSafeCode(membershipErrorCode(error));
}

/**
 * Purchase/restore flow orchestration and the shared membership controller.
 *
 * StoreKit only returns raw results; the server remains the sole entitlement
 * authority. A verified transaction starts GET polling immediately, shares the
 * single-flight GET with normal refreshes, and keeps confirmation alive in the
 * background until authoritative state arrives or a permanent failure occurs.
 */

export type MembershipPlan = MembershipPlanName;

/** Server membership commands the flow needs (all optional on the client). */
export interface MembershipServer {
  membershipStatus?(): Promise<MembershipStatus>;
  membershipAppAccountToken?(): Promise<AppAccountTokenResponse>;
  membershipSubmitAppstore?(
    request: AppStoreVerifyRequest,
    context?: PendingMembershipContext,
  ): Promise<MembershipStatus>;
}

export interface MembershipFlowEvents {
  /** Fired as soon as StoreKit returns a verified transaction, before POST. */
  onVerified?(info: {
    kind: "purchase" | "restore" | "switch";
    productId?: string;
    fromEntitlement: "free" | "plus";
  }): void;
  /** Fired for a retryable submit failure; carries Retry-After/429 floor. */
  onRetryable?(error: unknown, detail: { retryAfterMs?: number }): void;
}

export interface MembershipPurchaseContext {
  action?: "purchase" | "switch";
  currentStatus?: MembershipStatus | null;
}

export interface MembershipFlowDeps {
  core: MembershipServer;
  platform: Pick<PlatformAdapter, "purchases">;
  /** Products loaded from StoreKit, keyed by plan. */
  products?: Partial<Record<MembershipPlan, PurchaseProduct>> | null;
  context?: PendingMembershipContext;
  events?: MembershipFlowEvents;
  /** Existing status for same-plan guards and default context. */
  currentStatus?: MembershipStatus | null;
  /** Optional explicit action when this call is a switch. */
  action?: "purchase" | "switch";
  /** Tests keep the old GET-after-POST confirm; the controller owns polling. */
  confirmWithGet?: boolean;
  /** Shared GET/POST ordering sequence allocator (owned by the store). */
  nextRequestSeq?: () => number;
  /**
   * Per-session dedupe for background StoreKit drains. Manual restore never
   * passes this, so a user can still resubmit and see a 409 after an automatic
   * drain failed for the same transaction.
   */
  autoDrain?: PendingDrainGuard;
}

export interface PendingDrainGuard {
  shouldSkip(transactionId: string): boolean;
  recordPermanentFailure(transactionId: string, code: string): void;
}

export type MembershipProducts = Partial<
  Record<MembershipPlan, { displayPrice: string } | null>
>;

export type MembershipPurchaseOutcome =
  | { result: "cancelled" }
  | { result: "pending" }
  | {
      result: "purchased";
      status: MembershipStatus | null;
      pendingConfirmation: boolean;
      retryAfterMs?: number;
      requestSeq?: number;
    };

export interface MembershipRestoreOutcome {
  submitted: number;
  pendingConfirmation: boolean;
  status: MembershipStatus | null;
  cancelled?: boolean;
  retryAfterMs?: number;
  requestSeq?: number;
}

export interface PendingStoreOutcome {
  submitted: number;
  pendingConfirmation: boolean;
  status: MembershipStatus | null;
  /** First permanent 400/409 failure encountered while draining updates. */
  errorCode?: PendingMembershipErrorCode | string;
}

/** Error carrying a stable shell/contract error code for localized copy. */
export class MembershipFlowError extends Error {
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(code: string, retryAfterMs?: number) {
    super(code);
    this.name = "MembershipFlowError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Extracts a stable error code from a Tauri rejection or flow error. */
export function membershipErrorCode(error: unknown): string {
  if (error instanceof MembershipFlowError) {
    return error.code;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "INTERNAL";
}

/** Preserves the Retry-After / 429 floor from a command error object. */
export function membershipRetryAfterMs(error: unknown): number | undefined {
  if (error instanceof MembershipFlowError) {
    return error.retryAfterMs;
  }
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const record = error as {
    retryAfterMs?: unknown;
    retry_after_ms?: unknown;
  };
  const value = record.retryAfterMs ?? record.retry_after_ms;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Validation errors and a bound transaction are permanent; all else retries. */
export function isPermanentMembershipError(error: unknown): boolean {
  const code = membershipErrorCode(error);
  return code === "INVALID_INPUT" || code === "MEMBERSHIP_CONFLICT";
}

const flowLocks = new WeakMap<object, boolean>();

function acquireFlowLock(server: MembershipServer): (() => void) | null {
  if (typeof server !== "object" || server === null) {
    return () => undefined;
  }
  if (flowLocks.get(server)) {
    return null;
  }
  flowLocks.set(server, true);
  let released = false;
  return () => {
    if (!released) {
      released = true;
      flowLocks.delete(server);
    }
  };
}

function requirePurchases(deps: MembershipFlowDeps): PurchaseAdapter {
  const purchases = deps.platform.purchases;
  if (!purchases) {
    throw new MembershipFlowError("INTERNAL");
  }
  return purchases;
}

function requireToken(
  core: MembershipServer,
): NonNullable<MembershipServer["membershipAppAccountToken"]> {
  if (typeof core.membershipAppAccountToken !== "function") {
    throw new MembershipFlowError("INTERNAL");
  }
  return core.membershipAppAccountToken.bind(core);
}

function requireSubmit(
  core: MembershipServer,
): NonNullable<MembershipServer["membershipSubmitAppstore"]> {
  if (typeof core.membershipSubmitAppstore !== "function") {
    throw new MembershipFlowError("INTERNAL");
  }
  return core.membershipSubmitAppstore.bind(core);
}

/**
 * Maps StoreKit products onto plan slots by billing period, so build-time id
 * overrides never break the mapping. Unknown periods are ignored.
 */
export function indexMembershipProducts(
  products: readonly PurchaseProduct[],
): Partial<Record<MembershipPlan, PurchaseProduct>> {
  const indexed: Partial<Record<MembershipPlan, PurchaseProduct>> = {};
  for (const product of products) {
    const plan =
      product.periodUnit === "quarter"
        ? "quarterly"
        : product.periodUnit === "year"
          ? "annual"
          : null;
    if (plan && !indexed[plan]) {
      indexed[plan] = product;
    }
  }
  return indexed;
}

/** Extracts only the display prices the membership UI renders. */
export function membershipProductsView(
  products: Partial<Record<MembershipPlan, PurchaseProduct>> | null,
): MembershipProducts | null {
  if (!products) {
    return null;
  }
  const quarterly = products.quarterly?.displayPrice;
  const annual = products.annual?.displayPrice;
  if (!quarterly && !annual) {
    return null;
  }
  return {
    quarterly: quarterly ? { displayPrice: quarterly } : null,
    annual: annual ? { displayPrice: annual } : null,
  };
}

/** True when this platform/host can actually sell through StoreKit today. */
export function canPurchaseMembership(
  platform: Pick<PlatformAdapter, "kind" | "purchases">,
  core: MembershipServer,
): boolean {
  return (
    platform.kind === "ios" &&
    typeof platform.purchases === "object" &&
    platform.purchases !== null &&
    typeof core.membershipAppAccountToken === "function" &&
    typeof core.membershipSubmitAppstore === "function" &&
    typeof core.membershipStatus === "function"
  );
}

async function confirmMembership(
  core: MembershipServer,
  fallback: MembershipStatus | null,
): Promise<MembershipStatus | null> {
  if (typeof core.membershipStatus !== "function") {
    return fallback;
  }
  try {
    return await core.membershipStatus.call(core);
  } catch {
    return fallback;
  }
}

async function submitOne(
  core: MembershipServer,
  request: AppStoreVerifyRequest,
  context: PendingMembershipContext | undefined,
  events?: MembershipFlowEvents,
): Promise<{
  status: MembershipStatus | null;
  pendingConfirmation: boolean;
  retryAfterMs?: number;
}> {
  const submit = requireSubmit(core);
  const origin = context?.origin ?? "manual";
  const kind = context?.kind ?? "none";
  iapLog(`stage=js_submit_begin origin=${origin} kind=${kind}`);
  try {
    const status =
      context === undefined
        ? await submit(request)
        : await submit(request, context);
    iapLog(`stage=js_submit_ok origin=${origin}`);
    return { status, pendingConfirmation: false };
  } catch (error) {
    const permanent = isPermanentMembershipError(error);
    const code = iapErrorCode(error);
    if (permanent) {
      iapLog(
        `stage=js_submit_err permanent=true code=${code} pending_confirmation=false retry_ms=0`,
      );
      throw error;
    }
    const retryAfterMs = membershipRetryAfterMs(error);
    iapLog(
      `stage=js_submit_err permanent=false code=${code} pending_confirmation=true retry_ms=${retryAfterMs ?? 0}`,
    );
    events?.onRetryable?.(error, { retryAfterMs });
    return {
      status: null,
      pendingConfirmation: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
}

function defaultContext(
  kind: PendingMembershipContext["kind"],
  productId: string | undefined,
  fromEntitlement: "free" | "plus",
  origin: PendingMembershipOrigin = "manual",
): PendingMembershipContext {
  return {
    kind,
    fromEntitlement,
    origin,
    ...(productId ? { productId } : {}),
  };
}

/**
 * Buys one plan: token → StoreKit purchase → submit transaction → confirm.
 * A verified transaction fires `events.onVerified` before POST so callers can
 * start GET polling immediately.
 */
export async function purchaseMembershipPlan(
  plan: MembershipPlan,
  deps: MembershipFlowDeps,
  actionContext?: MembershipPurchaseContext,
): Promise<MembershipPurchaseOutcome> {
  const release = acquireFlowLock(deps.core);
  if (!release) {
    throw new MembershipFlowError("IN_FLIGHT");
  }
  try {
    const purchases = requirePurchases(deps);
    const token = requireToken(deps.core);
    const previous =
      actionContext?.currentStatus ?? deps.currentStatus ?? null;
    const activeBefore =
      previous !== null && previous.until > Date.now();
    const currentTier = membershipTierPlan(previous?.tier);
    const requestedAction = actionContext?.action ?? deps.action;
    const productId =
      deps.products?.[plan]?.id ?? MEMBERSHIP_PRODUCT_IDS[plan];
    if (activeBefore) {
      if (currentTier === plan) {
        throw new MembershipFlowError("SAME_PLAN");
      }
      const pendingTarget = previous?.pendingProductId;
      if (
        pendingTarget &&
        (pendingTarget === productId ||
          membershipPlanForProductId(pendingTarget, deps.products) === plan)
      ) {
        throw new MembershipFlowError("PENDING_TARGET");
      }
    }
    const isSwitch = activeBefore || requestedAction === "switch";
    const fromEntitlement = isSwitch ? "plus" : "free";
    const context: PendingMembershipContext = {
      ...(deps.context ??
        defaultContext(
          isSwitch ? "switch" : "purchase",
          productId,
          fromEntitlement,
        )),
      origin: "manual",
    };
    const issued: AppAccountTokenResponse = await token();
    let outcome: Awaited<ReturnType<PurchaseAdapter["purchase"]>>;
    const purchaseStartedAt = Date.now();
    try {
      outcome = await purchases.purchase(productId, issued.token);
    } catch (error) {
      iapLog(
        `stage=js_purchase_result result=failed elapsed_ms=${Date.now() - purchaseStartedAt} plan=${plan}`,
      );
      // StoreKit/payment failures use the dedicated retryable purchase copy;
      // no server call or local entitlement change happens here.
      throw new MembershipFlowError(
        "PURCHASE_FAILED",
        membershipRetryAfterMs(error),
      );
    }
    iapLog(
      `stage=js_purchase_result result=${outcome.result} elapsed_ms=${Date.now() - purchaseStartedAt} plan=${plan}`,
    );
    if (outcome.result === "cancelled") {
      return { result: "cancelled" };
    }
    if (outcome.result === "pending") {
      return { result: "pending" };
    }
    deps.events?.onVerified?.({
      kind: isSwitch ? "switch" : "purchase",
      productId,
      fromEntitlement,
    });
    const requestSeq = deps.nextRequestSeq?.();
    const submitted = await submitOne(
      deps.core,
      { transactionId: outcome.transactionId },
      context,
      deps.events,
    );
    if (submitted.pendingConfirmation) {
      return {
        result: "purchased",
        status: null,
        pendingConfirmation: true,
        ...(submitted.retryAfterMs !== undefined
          ? { retryAfterMs: submitted.retryAfterMs }
          : {}),
        ...(requestSeq !== undefined ? { requestSeq } : {}),
      };
    }
    const status =
      deps.confirmWithGet === false
        ? submitted.status
        : await confirmMembership(deps.core, submitted.status);
    return {
      result: "purchased",
      status,
      pendingConfirmation: false,
      ...(requestSeq !== undefined ? { requestSeq } : {}),
    };
  } finally {
    release();
  }
}

async function drainPending(
  deps: MembershipFlowDeps,
  confirm: boolean,
  contextOverride?: PendingMembershipContext,
  autoDrain?: PendingDrainGuard,
): Promise<PendingStoreOutcome> {
  const purchases = deps.platform.purchases;
  if (!purchases || typeof purchases.takePendingTransactions !== "function") {
    return { submitted: 0, pendingConfirmation: false, status: null };
  }
  if (typeof deps.core.membershipSubmitAppstore !== "function") {
    return { submitted: 0, pendingConfirmation: false, status: null };
  }
  const pending = await purchases.takePendingTransactions();
  const context: PendingMembershipContext = {
    ...(contextOverride ??
      deps.context ??
      defaultContext(
        "purchase",
        undefined,
        "free",
        confirm ? "auto" : "manual",
      )),
    origin: confirm ? "auto" : "manual",
  };
  const drainOrigin = context.origin ?? "manual";
  iapLog(`stage=js_drain_items count=${pending.length} origin=${drainOrigin}`);
  const seen = new Set<string>();
  let submitted = 0;
  let pendingConfirmation = false;
  let status: MembershipStatus | null = null;
  let errorCode: string | undefined;
  for (const item of pending) {
    const transactionId = item.transactionId.trim();
    if (!transactionId || seen.has(transactionId)) {
      continue;
    }
    seen.add(transactionId);
    if (autoDrain?.shouldSkip(transactionId)) {
      continue;
    }
    iapLog(`stage=js_drain_submit origin=${drainOrigin}`);
    try {
      const outcome = await submitOne(
        deps.core,
        { transactionId },
        context,
        deps.events,
      );
      if (outcome.pendingConfirmation) {
        pendingConfirmation = true;
      } else if (outcome.status) {
        submitted += 1;
        status = outcome.status;
      }
    } catch (error) {
      if (!isPermanentMembershipError(error)) {
        throw error;
      }
      const code = membershipErrorCode(error);
      iapLog(
        `stage=${drainOrigin === "auto" ? "js_auto_drain_permanent" : "js_manual_drain_permanent"} code=${iapSafeCode(code)}`,
      );
      autoDrain?.recordPermanentFailure(transactionId, code);
      if (errorCode === undefined) {
        errorCode = code;
      }
    }
  }
  if (confirm && submitted > 0) {
    status =
      deps.confirmWithGet === false
        ? status
        : await confirmMembership(deps.core, status);
  }
  return {
    submitted,
    pendingConfirmation,
    status,
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

/**
 * Drains verified `Transaction.updates` deliveries and submits each
 * transaction id once.
 */
export async function drainPendingStoreTransactions(
  deps: MembershipFlowDeps,
): Promise<PendingStoreOutcome> {
  return drainPending(deps, true, undefined, deps.autoDrain);
}

export interface PendingStoreDrainController {
  /** Requests a drain now when the app is active (coalesced while running). */
  poke(): void;
  stop(): void;
}

/**
 * Runtime consumer for StoreKit pending transaction delivery. It only retries
 * StoreKit drain failures (locked vault / closed network gate / new update)
 * with the shared 5/15/30/60/120/300 s backoff; staged POST replay belongs to
 * the iOS shell.
 */
export function startPendingStoreDrain(input: {
  core: MembershipServer;
  platform: Pick<PlatformAdapter, "purchases" | "subscribeAppState" | "getAppState">;
  onOutcome?: (outcome: PendingStoreOutcome) => void;
  onSignal?: () => void;
  /** Test seam; defaults to the real pending-drain orchestration. */
  run?: () => Promise<PendingStoreOutcome>;
  retryDelaysMs?: readonly number[];
}): PendingStoreDrainController {
  const purchases = input.platform.purchases;
  if (!purchases || typeof purchases.takePendingTransactions !== "function") {
    return { poke() {}, stop() {} };
  }
  const delays = input.retryDelaysMs ?? PENDING_DRAIN_RETRY_DELAYS_MS;
  let stopped = false;
  let active = input.platform.getAppState() === "active";
  let running = false;
  let queued = false;
  let retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const rejectedTransactions = new Set<string>();
  const runDrain =
    input.run ??
    (() =>
      drainPendingStoreTransactions({
        core: input.core,
        platform: { purchases },
        autoDrain: {
          shouldSkip: (transactionId) =>
            rejectedTransactions.has(transactionId),
          recordPermanentFailure: (transactionId) => {
            rejectedTransactions.add(transactionId);
          },
        },
      }));

  const drain = () => {
    if (stopped || !active) {
      return;
    }
    if (running) {
      queued = true;
      return;
    }
    running = true;
    void runDrain()
      .then((outcome) => {
        if (stopped) {
          return;
        }
        retryAttempt = 0;
        clearRetry();
        input.onOutcome?.(outcome);
      })
      .catch((error) => {
        if (stopped || !active) {
          return;
        }
        if (retryTimer !== undefined) {
          return;
        }
        const strategy =
          delays[Math.min(retryAttempt, delays.length - 1)] ?? 5_000;
        const floor = membershipRetryAfterMs(error) ?? 0;
        const delay = Math.max(strategy, floor);
        retryAttempt += 1;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          input.onSignal?.();
          drain();
        }, delay);
      })
      .finally(() => {
        running = false;
        if (queued && !stopped) {
          queued = false;
          drain();
        }
      });
  };

  const stopAppState = input.platform.subscribeAppState((state) => {
    active = state === "active";
    if (active) {
      retryAttempt = 0;
      clearRetry();
      input.onSignal?.();
      drain();
    } else {
      queued = false;
      clearRetry();
    }
  });
  const stopUpdates = purchases.subscribePendingTransactions?.(() => {
    input.onSignal?.();
    if (active) {
      retryAttempt = 0;
      clearRetry();
      drain();
    }
  });
  if (active) {
    drain();
  }
  return {
    poke() {
      if (active) {
        retryAttempt = 0;
        clearRetry();
        input.onSignal?.();
        drain();
      }
    },
    stop() {
      stopped = true;
      clearRetry();
      stopAppState();
      stopUpdates?.();
    },
  };
}

/**
 * Restores purchases: `AppStore.sync()` via the adapter, submits each original
 * transaction id, drains pending store updates, then reconciles with GET.
 * Cancellation is silent; empty transactions still perform one GET.
 */
export async function restoreMembershipPurchases(
  deps: MembershipFlowDeps,
): Promise<MembershipRestoreOutcome> {
  const release = acquireFlowLock(deps.core);
  if (!release) {
    throw new MembershipFlowError("IN_FLIGHT");
  }
  try {
    const purchases = requirePurchases(deps);
    if (typeof deps.core.membershipSubmitAppstore !== "function") {
      throw new MembershipFlowError("INTERNAL");
    }
    const restored = await purchases.restore();
    if (restored.cancelled === true) {
      return {
        submitted: 0,
        pendingConfirmation: false,
        status: null,
        cancelled: true,
      };
    }
    const context: PendingMembershipContext = {
      ...(deps.context ?? defaultContext("restore", undefined, "free")),
      origin: "manual",
    };
    const originals = [
      ...new Set(
        restored.originalTransactionIds
          .map((id) => id.trim())
          .filter((id) => id.length > 0),
      ),
    ];
    if (originals.length > 0) {
      deps.events?.onVerified?.({
        kind: "restore",
        fromEntitlement: "free",
      });
    }
    let submitted = 0;
    let pendingConfirmation = false;
    let retryAfterMs: number | undefined;
    let status: MembershipStatus | null = null;
    let requestSeq: number | undefined;
    let firstPermanentFailure: unknown = null;
    for (const originalTransactionId of originals) {
      const seq = deps.nextRequestSeq?.();
      try {
        const outcome = await submitOne(
          deps.core,
          { originalTransactionId },
          context,
          deps.events,
        );
        if (outcome.pendingConfirmation) {
          pendingConfirmation = true;
          if (outcome.retryAfterMs !== undefined) {
            retryAfterMs = outcome.retryAfterMs;
          }
        } else if (outcome.status) {
          submitted += 1;
          status = outcome.status;
          if (seq !== undefined) {
            requestSeq = seq;
          }
        }
      } catch (error) {
        if (!isPermanentMembershipError(error)) {
          throw error;
        }
        if (firstPermanentFailure === null) {
          firstPermanentFailure = error;
        }
      }
    }
    const updates = await drainPending(deps, false, context);
    submitted += updates.submitted;
    pendingConfirmation = pendingConfirmation || updates.pendingConfirmation;
    if (updates.status) {
      status = updates.status;
    }
    if (submitted === 0 && !pendingConfirmation && firstPermanentFailure !== null) {
      throw firstPermanentFailure;
    }
    if (
      submitted === 0 &&
      !pendingConfirmation &&
      firstPermanentFailure === null &&
      updates.errorCode !== undefined
    ) {
      throw new MembershipFlowError(updates.errorCode);
    }
    if (deps.confirmWithGet !== false && (submitted > 0 || originals.length > 0)) {
      status = await confirmMembership(deps.core, status);
    }
    return {
      submitted,
      pendingConfirmation,
      status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(requestSeq !== undefined ? { requestSeq } : {}),
    };
  } finally {
    release();
  }
}

/** Opens the App Store manage-subscriptions page through the adapter. */
export async function openMembershipManagement(
  platform: Pick<PlatformAdapter, "purchases">,
): Promise<void> {
  const purchases = platform.purchases;
  if (!purchases) {
    throw new MembershipFlowError("INTERNAL");
  }
  await purchases.manageSubscriptions();
}

/* -------------------------------------------------------------------------- */
/* Shared runtime controller (`CoreProvider` owns one instance)               */
/* -------------------------------------------------------------------------- */

export interface MembershipControllerDeps {
  store: MembershipStore;
  core: MembershipCore & MembershipServer;
  platform: Pick<PlatformAdapter, "kind" | "purchases"> &
    Partial<Pick<PlatformAdapter, "getAppState" | "subscribeAppState">>;
  storage?: MembershipStorage | null;
  now?: () => number;
}

function defaultStorage(): MembershipStorage | null {
  try {
    if (typeof globalThis.localStorage === "undefined") {
      return null;
    }
    const storage = globalThis.localStorage;
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    };
  } catch {
    return null;
  }
}

/**
 * Single owner of operations, polling and reconciliation. Pages and paywall
 * read the shared store and call methods here; they never derive entitlement.
 */
interface QuickPollState {
  epoch: number;
  generation: number;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
  stopped: boolean;
}

function isSwitchConfirmation(
  operation: MembershipOperation | null,
): operation is MembershipOperation {
  return (
    operation !== null &&
    operation.phase === "CONFIRMING" &&
    (operation.kind === "switch" || operation.fromEntitlement === "plus")
  );
}

function pendingSummaryAttemptKey(summary: PendingMembershipSummary): string {
  return [
    summary.kind ?? "",
    summary.productId ?? "",
    summary.fromEntitlement ?? "",
    summary.startedAt ?? "",
    summary.count,
  ].join("|");
}

export class MembershipController {
  #store: MembershipStore;
  #core: MembershipCore & MembershipServer;
  #platform: Pick<PlatformAdapter, "kind" | "purchases"> &
    Partial<Pick<PlatformAdapter, "getAppState" | "subscribeAppState">>;
  #storage: MembershipStorage | null;
  #now: () => number;
  #products: Partial<Record<MembershipPlanName, PurchaseProduct>> | null = null;
  #productsLoading: Promise<
    Partial<Record<MembershipPlanName, PurchaseProduct>> | null
  > | null = null;
  #sessionAddress = "";
  #loggedIn = false;
  #sessionGeneration = 0;
  #flowOwner: number | null = null;
  #flowOwnerSeq = 0;
  #awaitingMarker: AwaitingApprovalMarker | null = null;
  #lastSummaryPending = false;
  #poll: QuickPollState | null = null;
  #switchConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  #switchConfirmDeadline: number | null = null;
  #timedOutPendingSummaryKey: string | null = null;
  #timedOutSwitchTarget: {
    epoch: number;
    generation: number;
    targetPlan?: MembershipPlanName;
    targetProductId?: string;
  } | null = null;
  #locked = false;
  #appActive = true;
  #started = false;
  #stopAppState: (() => void) | null = null;
  #stopPending: (() => void) | null = null;
  #stopStore: (() => void) | null = null;
  #reconciling = false;
  #reconcileScheduled = false;
  #clearingPending = false;
  #pendingCleared: {
    epoch: number;
    generation: number;
    operation: MembershipOperation;
    lastError?: PendingMembershipErrorCode;
  } | null = null;
  #lastErrorAcked: string | null = null;
  #lastErrorsInFlight = new Set<string>();
  #autoDrainRejected = new Set<string>();

  constructor(deps: MembershipControllerDeps) {
    this.#store = deps.store;
    this.#core = deps.core;
    this.#platform = deps.platform;
    this.#storage =
      deps.storage === undefined ? defaultStorage() : deps.storage;
    this.#now = deps.now ?? Date.now;
    this.#appActive =
      deps.platform.getAppState ? deps.platform.getAppState() === "active" : true;
  }

  get products(): Partial<Record<MembershipPlanName, PurchaseProduct>> | null {
    return this.#products;
  }

  get #flowBusy(): boolean {
    return this.#flowOwner !== null;
  }

  #beginFlow(): number {
    const token = ++this.#flowOwnerSeq;
    this.#flowOwner = token;
    return token;
  }

  #releaseFlow(token: number): void {
    if (this.#flowOwner === token) {
      this.#flowOwner = null;
    }
  }

  productsView(): MembershipProductPrices | null {
    return membershipProductsView(this.#products);
  }

  canPurchase(): boolean {
    return canPurchaseMembership(this.#platform, this.#core);
  }

  /** Subscribes to app-state/pending signals and external store changes. */
  start(): () => void {
    if (this.#started) {
      return () => this.stop();
    }
    this.#started = true;
    this.#appActive = this.#platform.getAppState
      ? this.#platform.getAppState() === "active"
      : true;
    this.#stopAppState =
      this.#platform.subscribeAppState?.((state) => {
        const wasActive = this.#appActive;
        this.#appActive = state === "active";
        if (this.#appActive) {
          if (!wasActive) {
            this.#resumeQuickPolling();
          }
          this.handlePendingEvent();
        } else {
          this.#pauseQuickPolling();
        }
      }) ?? null;
    this.#stopPending =
      this.#platform.purchases?.subscribePendingTransactions?.(() => {
        this.handlePendingEvent();
      }) ?? null;
    this.#stopStore = this.#store.subscribe(() => {
      this.#syncSwitchConfirmTimer();
      this.#scheduleReconcile();
    });
    this.#syncSwitchConfirmTimer();
    return () => this.stop();
  }

  stop(): void {
    this.#autoDrainRejected.clear();
    if (!this.#started) {
      return;
    }
    this.#started = false;
    this.stopQuickPolling();
    this.#stopAppState?.();
    this.#stopAppState = null;
    this.#stopPending?.();
    this.#stopPending = null;
    this.#stopStore?.();
    this.#stopStore = null;
  }

  setLocked(locked: boolean): void {
    this.#locked = locked;
    if (locked) {
      this.#pauseQuickPolling();
    } else if (this.#appActive) {
      this.#resumeQuickPolling();
    }
  }

  /** Keeps controller state aligned with session view changes. */
  syncSession(view: { loggedIn: boolean; address: string }): void {
    const signedIn =
      view.loggedIn === true && view.address.trim().length > 0;
    if (!signedIn) {
      const hadState =
        this.#store.address !== "" ||
        this.#store.getSnapshot() !== null ||
        this.#store.operation !== null ||
        this.#store.pendingHydration !== "idle";
      if (hadState) {
        syncMembershipSession(this.#store, { loggedIn: false, address: "" });
      }
      if (this.#sessionAddress) {
        clearPendingPlanChange(this.#storage, this.#sessionAddress);
        clearAwaitingApproval(this.#storage, this.#sessionAddress);
      }
      const changed =
        this.#loggedIn || this.#sessionAddress !== "";
      if (changed) {
        this.#sessionGeneration += 1;
        this.stopQuickPolling();
        this.#autoDrainRejected.clear();
      }
      this.#loggedIn = false;
      this.#sessionAddress = "";
      this.#awaitingMarker = null;
      this.#lastSummaryPending = false;
      this.#timedOutPendingSummaryKey = null;
      this.#timedOutSwitchTarget = null;
      this.#pendingCleared = null;
      this.#clearSwitchConfirmTimer();
      return;
    }
    if (this.#store.address !== view.address) {
      syncMembershipSession(this.#store, view);
    }
    const changed =
      !this.#loggedIn || this.#sessionAddress !== view.address;
    if (!changed) {
      return;
    }
    this.#autoDrainRejected.clear();
    if (this.#sessionAddress) {
      clearPendingPlanChange(this.#storage, this.#sessionAddress);
      clearAwaitingApproval(this.#storage, this.#sessionAddress);
    }
    this.#sessionGeneration += 1;
    this.stopQuickPolling();
    this.#loggedIn = true;
    this.#sessionAddress = view.address;
    this.#lastSummaryPending = false;
    this.#timedOutPendingSummaryKey = null;
    this.#timedOutSwitchTarget = null;
    this.#clearingPending = false;
    this.#pendingCleared = null;
    this.#clearSwitchConfirmTimer();
    this.#awaitingMarker = readAwaitingApproval(
      this.#storage,
      view.address,
      this.#now(),
    );
    // Legacy local pending-plan markers are never trusted or hydrated.
    clearPendingPlanChange(this.#storage, view.address);
    this.#store.beginPendingHydration();
    void this.loadPendingSummary("initial");
    void this.loadProducts();
  }

  /** Loads StoreKit product metadata once (prices only displayPrice). */
  async loadProducts(): Promise<
    Partial<Record<MembershipPlanName, PurchaseProduct>> | null
  > {
    if (this.#products) {
      return this.#products;
    }
    if (this.#productsLoading) {
      return this.#productsLoading;
    }
    const purchases = this.#platform.purchases;
    if (!purchases || typeof purchases.products !== "function") {
      return null;
    }
    this.#productsLoading = purchases
      .products()
      .then((list) => {
        const indexed = indexMembershipProducts(list);
        this.#products = indexed;
        this.#store.setProducts(membershipProductsView(indexed));
        return indexed;
      })
      .catch(() => null)
      .finally(() => {
        this.#productsLoading = null;
      });
    return this.#productsLoading;
  }

  async retryStatus(): Promise<void> {
    if (!this.#loggedIn) {
      return;
    }
    if (
      this.#store.pendingHydration === "failed" ||
      this.#store.pendingHydration === "idle"
    ) {
      this.#store.beginPendingHydration();
      void this.loadPendingSummary("initial");
    }
    await refreshMembership(this.#store, this.#core, this.#now());
    this.#reconcile();
  }

  async refreshNow(): Promise<MembershipPhase> {
    if (!this.#loggedIn) {
      return this.#store.phase(this.#now());
    }
    const phase = await refreshMembership(
      this.#store,
      this.#core,
      this.#now(),
    );
    this.#reconcile();
    return phase;
  }

  /** Foreground / network / shell pending signal: re-query summary + GET. */
  handlePendingEvent(): void {
    if (!this.#loggedIn) {
      return;
    }
    void (async () => {
      await this.loadPendingSummary("refresh");
      if (this.#poll) {
        this.#resumeQuickPolling();
      } else {
        await refreshMembership(this.#store, this.#core, this.#now());
        this.#reconcile();
      }
    })();
  }

  /** Session-scoped dedupe for automatic background StoreKit drains. */
  shouldSkipAutoDrainTransaction(transactionId: string): boolean {
    if (this.#flowBusy) {
      iapLog("stage=js_auto_drain_skipped reason=manual_flow");
      return true;
    }
    const id = transactionId.trim();
    return id.length > 0 && this.#autoDrainRejected.has(id);
  }

  recordAutoDrainPermanentFailure(transactionId: string, code: string): void {
    if (code !== "INVALID_INPUT" && code !== "MEMBERSHIP_CONFLICT") {
      return;
    }
    iapLog(`stage=js_auto_drain_permanent code=${iapSafeCode(code)}`);
    const id = transactionId.trim();
    if (id.length > 0) {
      this.#autoDrainRejected.add(id);
    }
  }

  /** Runtime consumer handed the background StoreKit drain outcome. */
  handleDrainOutcome(outcome: PendingStoreOutcome): void {
    if (!this.#loggedIn) {
      return;
    }
    if (outcome.status) {
      this.#store.apply(outcome.status, this.#now());
      this.#reconcile();
    }
    if (outcome.errorCode) {
      // Automatic drains are not user actions: permanent failures stay silent
      // here and never pre-show store error or consume a manual prompt.
      void this.refreshNow();
    }
    if (outcome.pendingConfirmation || outcome.submitted > 0) {
      const operation = this.#store.operation;
      if (operation && operation.phase === "AWAITING_APPROVAL") {
        this.#clearAwaitingMarker();
        this.#store.updateOperation({
          phase: "CONFIRMING",
          confirmingAt: operation.confirmingAt ?? this.#now(),
        });
        this.startQuickPolling();
      } else if (operation && operation.phase === "CONFIRMING") {
        if (
          isSwitchConfirmation(operation) &&
          operation.confirmingAt === undefined
        ) {
          this.#store.updateOperation({ confirmingAt: this.#now() });
        }
        this.startQuickPolling();
      } else if (!operation && outcome.submitted > 0) {
        void this.refreshNow();
      }
      this.handlePendingEvent();
    }
    const action = outcome.errorCode
      ? "refresh"
      : outcome.pendingConfirmation || outcome.submitted > 0
        ? "confirming"
        : "none";
    iapLog(
      `stage=js_drain_outcome submitted=${outcome.submitted} pending=${outcome.pendingConfirmation} error_code=${outcome.errorCode ? iapSafeCode(outcome.errorCode) : "none"} action=${action}`,
    );
  }

  /**
   * Purchase or switch entry. Guards synchronously: a busy flow, CHECKING,
   * an active operation or the same plan never reaches StoreKit. A pre-GET
   * reconcile fails closed before ordering when the network is unavailable.
   */
  async purchase(
    plan: MembershipPlanName,
  ): Promise<MembershipPurchaseOutcome | null> {
    const now = this.#now();
    const store = this.#store;
    const snapshot = store.getSnapshot();
    if (this.#flowBusy || store.operation) {
      return null;
    }
    if (!this.canPurchase()) {
      return null;
    }
    if (
      store.pendingHydration === "loading" ||
      store.pendingHydration === "failed"
    ) {
      return null;
    }
    const top = membershipTopState(store, now);
    if (top !== "FREE" && top !== "PLUS") {
      return null;
    }
    if (!snapshot) {
      return null;
    }
    const phase = membershipPhase(snapshot, now);
    let kind: "purchase" | "switch" = phase === "active" ? "switch" : "purchase";
    let fromEntitlement: "free" | "plus" =
      phase === "active" ? "plus" : "free";
    if (phase === "active") {
      const currentPlan = membershipTierPlan(snapshot.status.tier);
      if (!currentPlan || currentPlan === plan) {
        return null;
      }
      if (!membershipStoreKitManaged(snapshot.status, now, this.#products)) {
        return null;
      }
      if (
        snapshot.status.pendingProductId ||
        this.#awaitingMarker
      ) {
        return null;
      }
    }
    const flow = this.#beginFlow();
    const epoch = store.epoch;
    const generation = this.#sessionGeneration;
    const startedAt = now;
    this.#timedOutPendingSummaryKey = null;
    this.#timedOutSwitchTarget = null;
    this.#resetLastErrorAck();
    const initialProductId =
      this.#products?.[plan]?.id ?? MEMBERSHIP_PRODUCT_IDS[plan];
    store.setError(null);
    store.setNotice(null);
    store.setBanner(null);
    store.setOperation({
      kind,
      phase: "PURCHASING",
      fromEntitlement,
      targetPlan: plan,
      targetProductId: initialProductId,
      startedAt,
      origin: "local",
    });
    try {
      // Reconcile with the authoritative server before ordering: the local
      // cache may be stale (renewal already succeeded, or expired long ago).
      const pre = await this.#preGatePurchase();
      if (store.epoch !== epoch || generation !== this.#sessionGeneration) {
        return null;
      }
      if (!pre) {
        store.clearOperation();
        store.markPurchaseBlocked();
        store.setError({ scope: "purchase", code: "NETWORK" });
        return null;
      }
      const latest = store.getSnapshot();
      if (!latest) {
        store.clearOperation();
        return null;
      }
      const latestNow = this.#now();
      if (membershipPhase(latest, latestNow) === "active") {
        const currentPlan = membershipTierPlan(latest.status.tier);
        if (
          !currentPlan ||
          currentPlan === plan ||
          !membershipStoreKitManaged(latest.status, latestNow, this.#products) ||
          latest.status.pendingProductId ||
          this.#awaitingMarker
        ) {
          store.clearOperation();
          return null;
        }
        kind = "switch";
        fromEntitlement = "plus";
      } else {
        kind = "purchase";
        fromEntitlement = "free";
      }
      if (!this.#products) {
        await this.loadProducts();
      }
      if (store.epoch !== epoch || generation !== this.#sessionGeneration) {
        store.clearOperation();
        return null;
      }
      const products = this.#products;
      if (products && !products[plan]) {
        store.clearOperation();
        return null;
      }
      const targetProductId =
        products?.[plan]?.id ?? MEMBERSHIP_PRODUCT_IDS[plan];
      store.updateOperation({
        kind,
        phase: "PURCHASING",
        fromEntitlement,
        targetPlan: plan,
        targetProductId,
        origin: "local",
      });
      const context = defaultContext(kind, targetProductId, fromEntitlement);
      let retryableErrorCode: string | undefined;
      const outcome = await purchaseMembershipPlan(plan, {
        core: this.#core,
        platform: { purchases: this.#platform.purchases },
        products,
        context,
        currentStatus: latest.status,
        confirmWithGet: false,
        nextRequestSeq: () => store.nextRequestSeq(),
        events: {
          onVerified: () => {
            if (
              store.epoch !== epoch ||
              generation !== this.#sessionGeneration
            ) {
              return;
            }
            const fromPhase = (store.operation as MembershipOperation | null)?.phase ?? "none";
            iapLog("stage=js_on_verified to=confirming");
            store.updateOperation({
              phase: "CONFIRMING",
              kind,
              targetPlan: plan,
              targetProductId,
              origin: "local",
              confirmingAt:
                (store.operation as MembershipOperation | null)?.confirmingAt ??
                this.#now(),
            });
            iapLog(
              `stage=js_operation_phase from=${fromPhase} to=CONFIRMING reason=verified`,
            );
            this.startQuickPolling();
          },
          onRetryable: (error) => {
            retryableErrorCode = iapErrorCode(error);
            if (
              store.epoch !== epoch ||
              generation !== this.#sessionGeneration
            ) {
              return;
            }
            const retryAfterMs = membershipRetryAfterMs(error);
            if (retryAfterMs !== undefined) {
              store.updateOperation({ retryAfterMs });
            }
          },
        },
      });
      if (store.epoch !== epoch || generation !== this.#sessionGeneration) {
        return outcome;
      }
      if (outcome.result === "cancelled") {
        this.stopQuickPolling();
        store.clearOperation();
        return outcome;
      }
      if (outcome.result === "pending") {
        const marker: AwaitingApprovalMarker = {
          productId: targetProductId,
          targetPlan: plan,
          fromEntitlement,
          startedAt,
        };
        this.#awaitingMarker = marker;
        writeAwaitingApproval(this.#storage, store.address, marker);
        store.updateOperation({
          phase: "AWAITING_APPROVAL",
          kind,
          fromEntitlement,
          targetPlan: plan,
          targetProductId,
          origin: "local",
        });
        return outcome;
      }
      if (outcome.pendingConfirmation) {
        const fromPhase = (store.operation as MembershipOperation | null)?.phase ?? "none";
        store.updateOperation({
          phase: "CONFIRMING",
          origin: "local",
          confirmingAt:
            (store.operation as MembershipOperation | null)?.confirmingAt ??
            this.#now(),
          ...(outcome.retryAfterMs !== undefined
            ? { retryAfterMs: outcome.retryAfterMs }
            : {}),
        });
        iapLog(
          `stage=js_operation_phase from=${fromPhase} to=CONFIRMING reason=pending_confirmation`,
        );
        if (!this.#poll) {
          this.startQuickPolling();
        }
        const confirmingOperation = store.operation as MembershipOperation | null;
        // Do not hold the manual-flow gate across the slow summary refresh.
        this.#releaseFlow(flow);
        const summary = await this.loadPendingSummary("refresh");
        if (
          typeof this.#platform.purchases?.pendingMembership === "function" &&
          summary !== null &&
          summary.pending === false &&
          !summary.lastError
        ) {
          this.#settleRetryableWithoutPending(
            confirmingOperation,
            epoch,
            generation,
            retryableErrorCode,
            "purchase",
          );
        }
        return outcome;
      }
      if (outcome.status) {
        this.#completeAfterPurchaseStatus(
          outcome.status,
          plan,
          kind,
          fromEntitlement,
          targetProductId,
          epoch,
          generation,
          outcome.requestSeq,
        );
      } else {
        void this.refreshNow();
      }
      return outcome;
    } catch (failure) {
      if (store.epoch !== epoch || generation !== this.#sessionGeneration) {
        return null;
      }
      const fromPhase = (store.operation as MembershipOperation | null)?.phase ?? "none";
      const beforeTop = membershipTopState(store, this.#now());
      this.stopQuickPolling();
      store.clearOperation();
      const code = membershipErrorCode(failure);
      if (
        code !== "SAME_PLAN" &&
        code !== "PENDING_TARGET" &&
        code !== "IN_FLIGHT"
      ) {
        store.setError({
          scope: "purchase",
          code,
        });
      }
      iapLog(
        `stage=js_operation_phase from=${fromPhase} to=none reason=permanent_error code=${iapSafeCode(code)}`,
      );
      const afterTop = membershipTopState(store, this.#now());
      if (beforeTop !== afterTop) {
        iapLog(
          `stage=ui_state old=${beforeTop} new=${afterTop} reason=permanent_error`,
        );
      }
      // Authoritative refresh: a failed switch keeps the old PLUS snapshot.
      void this.refreshNow().finally(() => this.#reconcile());
      return null;
    } finally {
      this.#releaseFlow(flow);
    }
  }

  /** Pre-GET reconcile with timeout; any failure returns false (fail-closed). */
  async #preGatePurchase(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        pollMembershipStatus(this.#store, this.#core, this.#now()),
        new Promise<null>((resolve) => {
          timer = setTimeout(
            () => resolve(null),
            MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS,
          );
        }),
      ]);
      if (!result || result.stale || result.failed) {
        return false;
      }
      return true;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** Restore entry (FREE only). Cancellation is silent; never downgrades PLUS. */
  async restore(): Promise<MembershipRestoreOutcome | null> {
    const now = this.#now();
    const store = this.#store;
    const snapshot = store.getSnapshot();
    if (this.#flowBusy || store.operation) {
      return null;
    }
    if (!this.canPurchase()) {
      return null;
    }
    const top = membershipTopState(store, now);
    if (top !== "FREE" || !snapshot) {
      return null;
    }
    const flow = this.#beginFlow();
    const epoch = store.epoch;
    const generation = this.#sessionGeneration;
    const startedAt = now;
    this.#timedOutPendingSummaryKey = null;
    this.#timedOutSwitchTarget = null;
    this.#resetLastErrorAck();
    store.setError(null);
    store.setNotice(null);
    store.setBanner(null);
    store.setOperation({
      kind: "restore",
      phase: "RESTORING",
      fromEntitlement: "free",
      startedAt,
      origin: "local",
    });
    try {
      const context = defaultContext("restore", undefined, "free");
      let retryableErrorCode: string | undefined;
      const outcome = await restoreMembershipPurchases({
        core: this.#core,
        platform: { purchases: this.#platform.purchases },
        products: this.#products,
        context,
        confirmWithGet: false,
        nextRequestSeq: () => store.nextRequestSeq(),
        events: {
          onVerified: () => {
            if (
              store.epoch !== epoch ||
              generation !== this.#sessionGeneration
            ) {
              return;
            }
            const fromPhase = (store.operation as MembershipOperation | null)?.phase ?? "none";
            iapLog("stage=js_on_verified to=confirming kind=restore");
            store.updateOperation({
              phase: "CONFIRMING",
              kind: "restore",
              fromEntitlement: "free",
              origin: "local",
            });
            iapLog(
              `stage=js_operation_phase from=${fromPhase} to=CONFIRMING reason=verified kind=restore`,
            );
            this.startQuickPolling();
          },
          onRetryable: (error) => {
            retryableErrorCode = iapErrorCode(error);
            if (
              store.epoch !== epoch ||
              generation !== this.#sessionGeneration
            ) {
              return;
            }
            const retryAfterMs = membershipRetryAfterMs(error);
            if (retryAfterMs !== undefined) {
              store.updateOperation({ retryAfterMs });
            }
          },
        },
      });
      if (store.epoch !== epoch || generation !== this.#sessionGeneration) {
        return outcome;
      }
      if (outcome.cancelled) {
        this.stopQuickPolling();
        store.clearOperation();
        return outcome;
      }
      if (outcome.pendingConfirmation) {
        const fromPhase = (store.operation as MembershipOperation | null)?.phase ?? "none";
        store.updateOperation({
          phase: "CONFIRMING",
          kind: "restore",
          fromEntitlement: "free",
          origin: "local",
          ...(outcome.retryAfterMs !== undefined
            ? { retryAfterMs: outcome.retryAfterMs }
            : {}),
        });
        iapLog(
          `stage=js_operation_phase from=${fromPhase} to=CONFIRMING reason=pending_confirmation kind=restore`,
        );
        if (!this.#poll) {
          this.startQuickPolling();
        }
        const confirmingOperation = store.operation as MembershipOperation | null;
        // Do not hold the manual-flow gate across the slow summary refresh.
        this.#releaseFlow(flow);
        const summary = await this.loadPendingSummary("refresh");
        if (
          typeof this.#platform.purchases?.pendingMembership === "function" &&
          summary !== null &&
          summary.pending === false &&
          !summary.lastError
        ) {
          this.#settleRetryableWithoutPending(
            confirmingOperation,
            epoch,
            generation,
            retryableErrorCode,
            "restore",
          );
        }
        return outcome;
      }
      if (outcome.status) {
        // A POST response is authoritative at completion: allocate a fresh
        // sequence so an in-flight quick-poll GET issued after the POST began
        // cannot overwrite this result with pre-submit data.
        store.apply(
          outcome.status,
          this.#now(),
          Math.max(outcome.requestSeq ?? 0, store.nextRequestSeq()),
        );
        if (membershipPhase(store.getSnapshot(), this.#now()) === "active") {
          this.#completeOperationSuccess(
            "restore",
            outcome.submitted > 0 ? "restored" : "active",
          );
        } else {
          this.stopQuickPolling();
          store.clearOperation();
          store.setNotice(
            outcome.submitted === 0 ? "restoreNone" : null,
          );
        }
        return outcome;
      }
      // Empty restore (or submit returned no status): reconcile with GET.
      const polled = await pollMembershipStatus(
        store,
        this.#core,
        this.#now(),
      );
      if (
        store.epoch !== epoch ||
        generation !== this.#sessionGeneration ||
        polled.stale
      ) {
        return outcome;
      }
      if (polled.failed) {
        this.stopQuickPolling();
        store.clearOperation();
        store.setError({ scope: "restore", code: "NETWORK" });
        return outcome;
      }
      if (polled.active) {
        this.#completeOperationSuccess(
          "restore",
          outcome.submitted > 0 ? "restored" : "active",
        );
      } else {
        this.stopQuickPolling();
        store.clearOperation();
        store.setNotice("restoreNone");
      }
      return outcome;
    } catch (failure) {
      if (store.epoch !== epoch || generation !== this.#sessionGeneration) {
        return null;
      }
      const fromPhase = (store.operation as MembershipOperation | null)?.phase ?? "none";
      const beforeTop = membershipTopState(store, this.#now());
      this.stopQuickPolling();
      store.clearOperation();
      const code = membershipErrorCode(failure);
      store.setError({
        scope: "restore",
        code,
      });
      iapLog(
        `stage=js_operation_phase from=${fromPhase} to=none reason=permanent_error code=${iapSafeCode(code)} kind=restore`,
      );
      const afterTop = membershipTopState(store, this.#now());
      if (beforeTop !== afterTop) {
        iapLog(
          `stage=ui_state old=${beforeTop} new=${afterTop} reason=permanent_error`,
        );
      }
      void this.refreshNow();
      return null;
    } finally {
      this.#releaseFlow(flow);
    }
  }

  async openManagement(): Promise<void> {
    const store = this.#store;
    store.setError(null);
    try {
      await openMembershipManagement({
        purchases: this.#platform.purchases,
      });
    } catch (failure) {
      store.setError({
        scope: "management",
        code: membershipErrorCode(failure),
      });
    } finally {
      void this.refreshNow();
    }
  }

  dismissBanner(): void {
    this.#store.setBanner(null);
  }

  /** Dismisses Ask-to-Buy prompt without cancelling the Apple request. */
  dismissAwaitingApproval(): void {
    const operation = this.#store.operation;
    if (!operation || operation.phase !== "AWAITING_APPROVAL") {
      return;
    }
    this.#store.clearOperation();
    this.#clearAwaitingMarker();
    this.#store.setNotice("awaitingNotApproved");
  }

  isPolling(): boolean {
    return this.#poll !== null;
  }

  startQuickPolling(): void {
    const operation = this.#store.operation;
    if (!operation || operation.phase !== "CONFIRMING") {
      this.#clearSwitchConfirmTimer();
      return;
    }
    if (
      isSwitchConfirmation(operation) &&
      operation.confirmingAt === undefined
    ) {
      this.#store.updateOperation({ confirmingAt: this.#now() });
    }
    if (
      this.#poll &&
      this.#poll.epoch === this.#store.epoch &&
      this.#poll.generation === this.#sessionGeneration
    ) {
      this.#syncSwitchConfirmTimer();
      this.#scheduleQuickPoll(0);
      return;
    }
    this.stopQuickPolling();
    const poll: QuickPollState = {
      epoch: this.#store.epoch,
      generation: this.#sessionGeneration,
      attempt: 0,
      timer: undefined,
      stopped: false,
    };
    this.#poll = poll;
    this.#syncSwitchConfirmTimer();
    this.#scheduleQuickPoll(0);
  }

  stopQuickPolling(): void {
    this.#clearSwitchConfirmTimer();
    const poll = this.#poll;
    this.#poll = null;
    if (!poll) {
      return;
    }
    poll.stopped = true;
    if (poll.timer !== undefined) {
      clearTimeout(poll.timer);
      poll.timer = undefined;
    }
  }

  #syncSwitchConfirmTimer(): void {
    const operation = this.#store.operation;
    if (!isSwitchConfirmation(operation)) {
      this.#clearSwitchConfirmTimer();
      return;
    }
    const deadline =
      (operation.confirmingAt ?? operation.startedAt) +
      MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS;
    if (
      this.#switchConfirmTimer !== null &&
      this.#switchConfirmDeadline === deadline
    ) {
      return;
    }
    this.#clearSwitchConfirmTimer();
    this.#switchConfirmDeadline = deadline;
    const delay = Math.max(0, deadline - this.#now());
    this.#switchConfirmTimer = setTimeout(() => {
      this.#switchConfirmTimer = null;
      this.#switchConfirmDeadline = null;
      this.#handleSwitchConfirmTimeout();
    }, delay);
  }

  #clearSwitchConfirmTimer(): void {
    if (this.#switchConfirmTimer !== null) {
      clearTimeout(this.#switchConfirmTimer);
      this.#switchConfirmTimer = null;
    }
    this.#switchConfirmDeadline = null;
  }

  #handleSwitchConfirmTimeout(): void {
    const operation = this.#store.operation;
    if (!isSwitchConfirmation(operation)) {
      return;
    }
    const now = this.#now();
    const confirmingAt = operation.confirmingAt ?? operation.startedAt;
    const deadline = confirmingAt + MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS;
    if (now < deadline) {
      this.#syncSwitchConfirmTimer();
      return;
    }
    const snapshot = this.#store.getSnapshot();
    if (
      snapshot &&
      membershipPhase(snapshot, now) === "active" &&
      this.#switchConfirmationOutcome(snapshot.status, operation) !== null
    ) {
      this.#completeSwitchConfirmation(operation);
      return;
    }
    this.#settleUnconfirmedSwitch(operation);
  }

  #switchConfirmationOutcome(
    status: MembershipStatus,
    operation: Pick<MembershipOperation, "targetPlan" | "targetProductId">,
  ): "reached" | "pending" | null {
    if (status.active !== true) {
      return null;
    }
    const target =
      operation.targetPlan ??
      membershipPlanForProductId(operation.targetProductId, this.#products);
    const current = membershipTierPlan(status.tier);
    if (
      (target && current === target) ||
      Boolean(
        operation.targetProductId &&
          status.productId === operation.targetProductId,
      )
    ) {
      return "reached";
    }
    const pendingByServer = Boolean(
      status.pendingProductId &&
        (status.pendingProductId === operation.targetProductId ||
          (target &&
            membershipPlanForProductId(
              status.pendingProductId,
              this.#products,
            ) === target)),
    );
    return pendingByServer ? "pending" : null;
  }

  #completeSwitchConfirmation(operation: MembershipOperation): void {
    const store = this.#store;
    if (store.operation !== operation) {
      return;
    }
    store.clearOperation();
    this.stopQuickPolling();
    this.#clearAwaitingMarker();
    this.#resetLastErrorAck();
    this.#clearPurchaseFailureError();
    this.#timedOutSwitchTarget = null;
  }

  #clearPurchaseFailureError(): void {
    const error = this.#store.error;
    if (error?.scope === "purchase" && error.code === "PURCHASE_FAILED") {
      this.#store.setError(null);
    }
  }

  #clearResolvedTimeoutError(status: MembershipStatus): void {
    const timedOut = this.#timedOutSwitchTarget;
    if (!timedOut) {
      return;
    }
    if (
      timedOut.epoch !== this.#store.epoch ||
      timedOut.generation !== this.#sessionGeneration
    ) {
      this.#timedOutSwitchTarget = null;
      return;
    }
    const outcome = this.#switchConfirmationOutcome(status, {
      targetPlan: timedOut.targetPlan,
      targetProductId: timedOut.targetProductId,
    });
    if (outcome !== null) {
      this.#clearPurchaseFailureError();
      this.#timedOutSwitchTarget = null;
      return;
    }
    const error = this.#store.error;
    if (error?.scope !== "purchase" || error.code !== "PURCHASE_FAILED") {
      this.#timedOutSwitchTarget = null;
    }
  }

  #pollingAllowed(): boolean {
    return (
      this.#appActive &&
      !this.#locked &&
      this.#loggedIn &&
      this.#store.address !== ""
    );
  }

  #scheduleQuickPoll(delayMs: number): void {
    const poll = this.#poll;
    if (!poll || poll.stopped) {
      return;
    }
    if (poll.epoch !== this.#store.epoch) {
      this.stopQuickPolling();
      return;
    }
    if (poll.timer !== undefined) {
      clearTimeout(poll.timer);
    }
    poll.timer = setTimeout(() => {
      poll.timer = undefined;
      void this.#runQuickPoll(poll);
    }, delayMs);
  }

  async #runQuickPoll(poll: QuickPollState): Promise<void> {
    if (poll.stopped || this.#poll !== poll) {
      return;
    }
    if (poll.epoch !== this.#store.epoch) {
      this.stopQuickPolling();
      return;
    }
    if (!this.#pollingAllowed()) {
      return;
    }
    const result = await pollMembershipStatus(
      this.#store,
      this.#core,
      this.#now(),
    );
    if (
      poll.stopped ||
      this.#poll !== poll ||
      poll.epoch !== this.#store.epoch
    ) {
      return;
    }
    if (result.stale) {
      this.stopQuickPolling();
      return;
    }
    this.#reconcile();
    if (this.#poll !== poll) {
      return;
    }
    const pendingCleared = this.#pendingCleared;
    const operationAfterReconcile = this.#store.operation;
    if (
      pendingCleared &&
      (pendingCleared.epoch !== this.#store.epoch ||
        pendingCleared.generation !== this.#sessionGeneration ||
        pendingCleared.operation !== operationAfterReconcile)
    ) {
      this.#pendingCleared = null;
    } else if (
      !result.failed &&
      pendingCleared &&
      operationAfterReconcile &&
      operationAfterReconcile.phase === "CONFIRMING"
    ) {
      this.#finalizeClearedPending(
        operationAfterReconcile,
        pendingCleared.lastError,
      );
      return;
    }
    const operation = this.#store.operation;
    if (!operation || operation.phase !== "CONFIRMING") {
      this.stopQuickPolling();
      return;
    }
    poll.attempt += 1;
    const index = Math.min(
      poll.attempt,
      MEMBERSHIP_CONFIRM_POLL_DELAYS_MS.length - 1,
    );
    const strategyDelay = MEMBERSHIP_CONFIRM_POLL_DELAYS_MS[index];
    const retryFloor =
      result.failed && result.retryAfterMs !== undefined
        ? result.retryAfterMs
        : 0;
    const delay = Math.max(strategyDelay, retryFloor);
    if (this.#pollingAllowed()) {
      this.#scheduleQuickPoll(delay);
    }
  }

  #pauseQuickPolling(): void {
    const poll = this.#poll;
    if (poll?.timer !== undefined) {
      clearTimeout(poll.timer);
      poll.timer = undefined;
    }
  }

  #resumeQuickPolling(): void {
    if (this.#poll) {
      this.#scheduleQuickPoll(0);
    }
  }

  async loadPendingSummary(
    mode: "initial" | "refresh",
  ): Promise<PendingMembershipSummary | null> {
    const purchases = this.#platform.purchases;
    const fn = purchases?.pendingMembership;
    const epoch = this.#store.epoch;
    const generation = this.#sessionGeneration;
    if (!fn) {
      const empty: PendingMembershipSummary = { pending: false, count: 0 };
      if (mode === "initial") {
        this.#store.completePendingHydration(empty);
      } else {
        this.#store.setPendingSummary(empty);
      }
      this.#lastSummaryPending = false;
      this.#resetLastErrorAck();
      this.#reconcile();
      return empty;
    }
    try {
      const summary = await fn.call(purchases);
      if (
        this.#store.epoch !== epoch ||
        generation !== this.#sessionGeneration ||
        !this.#loggedIn
      ) {
        return null;
      }
      const previousPending = this.#lastSummaryPending;
      this.#lastSummaryPending = summary.pending === true;
      if (mode === "initial") {
        this.#store.completePendingHydration(summary);
      } else {
        this.#store.setPendingSummary(summary);
      }
      this.#reconcile();
      const operation = this.#store.operation;
      if (summary.pending === true || !summary.lastError) {
        this.#resetLastErrorAck();
      }
      const pendingClearedNeedsReconcile =
        !summary.pending &&
        operation !== null &&
        (previousPending ||
          (operation.origin === "shell" &&
            operation.phase === "CONFIRMING") ||
          (summary.lastError !== undefined &&
            operation.phase === "CONFIRMING"));
      if (pendingClearedNeedsReconcile) {
        void this.#handlePendingCleared(summary.lastError, summary.origin);
      } else if (
        summary.pending === false &&
        summary.lastError &&
        summary.origin !== "auto" &&
        operation === null
      ) {
        void this.#consumeLastError(summary.lastError, {
          scope: summary.kind === "restore" ? "restore" : "purchase",
          reconcileBefore: true,
          skipIfFlowActive: true,
          origin: summary.origin,
        });
      }
      return summary;
    } catch {
      if (
        this.#store.epoch !== epoch ||
        generation !== this.#sessionGeneration ||
        !this.#loggedIn
      ) {
        return null;
      }
      if (mode === "initial") {
        this.#store.failPendingHydration();
        this.#reconcile();
      }
      return null;
    }
  }

  #scheduleReconcile(): void {
    if (this.#reconcileScheduled || this.#reconciling) {
      return;
    }
    this.#reconcileScheduled = true;
    queueMicrotask(() => {
      this.#reconcileScheduled = false;
      if (!this.#reconciling) {
        this.#reconcile();
      }
    });
  }

  #reconcile(): void {
    if (this.#reconciling) {
      return;
    }
    this.#reconciling = true;
    try {
      const store = this.#store;
      const now = this.#now();
      const snapshot = store.getSnapshot();
      const hydrated =
        store.pendingHydration === "loaded" ||
        store.pendingHydration === "failed";
      const address = store.address;

      if (snapshot && address) {
        clearPendingPlanChange(this.#storage, address);
      }

      this.#reconcileAwaiting(snapshot, now);

      let operation = store.operation;
      const summary = store.pendingSummary;
      const summaryKey =
        summary?.pending === true ? pendingSummaryAttemptKey(summary) : null;
      if (
        this.#timedOutPendingSummaryKey !== null &&
        this.#timedOutPendingSummaryKey !== summaryKey
      ) {
        this.#timedOutPendingSummaryKey = null;
      }
      if (hydrated && summary?.pending) {
        this.#clearAwaitingMarker();
        const suppressed = this.#timedOutPendingSummaryKey === summaryKey;
        if (!suppressed && !operation && (snapshot !== null || store.readSettled)) {
          const fromEntitlement =
            summary.fromEntitlement === "plus" ? "plus" : "free";
          const kind =
            summary.kind === "restore"
              ? "restore"
              : summary.kind === "switch"
                ? "switch"
                : "purchase";
          const targetPlan =
            membershipPlanForProductId(summary.productId, this.#products) ??
            undefined;
          if (snapshot && membershipPhase(snapshot, now) === "active") {
            if (
              kind === "switch" &&
              membershipStoreKitManaged(
                snapshot.status,
                now,
                this.#products,
              )
            ) {
              const currentTier = membershipTierPlan(snapshot.status.tier);
              const reached =
                (targetPlan && currentTier === targetPlan) ||
                (summary.productId &&
                  snapshot.status.productId === summary.productId);
              const serverPending =
                snapshot.status.pendingProductId &&
                (snapshot.status.pendingProductId === summary.productId ||
                  membershipPlanForProductId(
                    snapshot.status.pendingProductId,
                    this.#products,
                  ) === targetPlan);
              if (!reached && !serverPending) {
                store.setOperation({
                  kind: "switch",
                  phase: "CONFIRMING",
                  fromEntitlement: "plus",
                  targetPlan,
                  targetProductId: summary.productId,
                  startedAt: summary.startedAt ?? now,
                  confirmingAt: now,
                  ...(summary.retryAfterMs !== undefined
                    ? { retryAfterMs: summary.retryAfterMs }
                    : {}),
                  origin: "shell",
                });
                this.startQuickPolling();
              }
            }
          } else {
            store.setOperation({
              kind,
              phase: "CONFIRMING",
              fromEntitlement,
              targetPlan,
              targetProductId: summary.productId,
              startedAt: summary.startedAt ?? now,
              ...(kind === "switch" || fromEntitlement === "plus"
                ? { confirmingAt: now }
                : {}),
              ...(summary.retryAfterMs !== undefined
                ? { retryAfterMs: summary.retryAfterMs }
                : {}),
              origin: "shell",
            });
            this.startQuickPolling();
          }
        } else if (
          !suppressed &&
          operation &&
          operation.phase === "CONFIRMING" &&
          summary.retryAfterMs !== undefined &&
          operation.retryAfterMs !== summary.retryAfterMs
        ) {
          store.updateOperation({ retryAfterMs: summary.retryAfterMs });
        }
      }

      operation = store.operation;
      if (operation && isSwitchConfirmation(operation)) {
        if (operation.confirmingAt === undefined) {
          store.updateOperation({ confirmingAt: now });
          operation = store.operation;
        }
        if (
          operation &&
          snapshot &&
          membershipPhase(snapshot, now) === "active" &&
          this.#switchConfirmationOutcome(snapshot.status, operation) !== null
        ) {
          this.#completeSwitchConfirmation(operation);
          operation = store.operation;
        }
        if (
          operation &&
          isSwitchConfirmation(operation) &&
          now - (operation.confirmingAt ?? operation.startedAt) >=
            MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS
        ) {
          this.#settleUnconfirmedSwitch(operation);
          operation = store.operation;
        }
      }
      this.#syncSwitchConfirmTimer();
      if (snapshot) {
        if (membershipPhase(snapshot, now) === "active") {
          this.#clearResolvedTimeoutError(snapshot.status);
          this.#reconcileActiveOperation(snapshot.status, operation);
        }
      }
    } finally {
      this.#reconciling = false;
    }
  }

  #reconcileAwaiting(
    snapshot: ReturnType<MembershipStore["getSnapshot"]>,
    now: number,
  ): void {
    const marker = this.#awaitingMarker;
    if (!marker) {
      return;
    }
    if (now - marker.startedAt > AWAITING_APPROVAL_TTL_MS) {
      this.#clearAwaitingMarker();
      if (this.#store.operation?.phase === "AWAITING_APPROVAL") {
        this.#store.clearOperation();
      }
      this.#store.setNotice("awaitingNotApproved");
      return;
    }
    if (!snapshot) {
      if (this.#store.readSettled && !this.#store.operation) {
        this.#store.setOperation({
          kind: "approval",
          phase: "AWAITING_APPROVAL",
          fromEntitlement: marker.fromEntitlement,
          targetPlan: marker.targetPlan,
          targetProductId: marker.productId,
          startedAt: marker.startedAt,
          origin: "local",
        });
      }
      return;
    }
    const active = membershipPhase(snapshot, now) === "active";
    const currentTier = membershipTierPlan(snapshot.status.tier);
    const targetPlan =
      marker.targetPlan ??
      membershipPlanForProductId(marker.productId, this.#products) ??
      undefined;
    if (active) {
      if (marker.fromEntitlement === "free") {
        this.#clearAwaitingMarker();
        if (this.#store.operation?.phase === "AWAITING_APPROVAL") {
          this.#store.clearOperation();
        }
        this.#store.setBanner("welcome");
        return;
      }
      const pendingByServer =
        snapshot.status.pendingProductId &&
        (snapshot.status.pendingProductId === marker.productId ||
          (targetPlan &&
            membershipPlanForProductId(
              snapshot.status.pendingProductId,
              this.#products,
            ) === targetPlan));
      if (
        snapshot.status.active === true &&
        ((targetPlan && currentTier === targetPlan) ||
          (marker.productId && snapshot.status.productId === marker.productId) ||
          pendingByServer)
      ) {
        this.#clearAwaitingMarker();
        if (this.#store.operation?.phase === "AWAITING_APPROVAL") {
          this.#store.clearOperation();
        }
        return;
      }
      if (
        !this.#store.operation &&
        this.#store.pendingHydration !== "loading"
      ) {
        this.#store.setOperation({
          kind: "approval",
          phase: "AWAITING_APPROVAL",
          fromEntitlement: "plus",
          targetPlan,
          targetProductId: marker.productId,
          startedAt: marker.startedAt,
          origin: "local",
        });
      }
      return;
    }
    if (
      !this.#store.operation &&
      this.#store.pendingHydration !== "loading"
    ) {
      this.#store.setOperation({
        kind: "approval",
        phase: "AWAITING_APPROVAL",
        fromEntitlement: marker.fromEntitlement,
        targetPlan,
        targetProductId: marker.productId,
        startedAt: marker.startedAt,
        origin: "local",
      });
    }
  }

  #reconcileActiveOperation(
    status: MembershipStatus,
    operation: MembershipOperation | null,
  ): void {
    if (!operation) {
      return;
    }
    if (operation.phase === "AWAITING_APPROVAL") {
      if (operation.fromEntitlement === "free") {
        this.#completeOperationSuccess("purchase", "welcome");
        return;
      }
      const target =
        operation.targetPlan ??
        membershipPlanForProductId(operation.targetProductId, this.#products);
      const current = membershipTierPlan(status.tier);
      const pendingByServer =
        status.pendingProductId &&
        (status.pendingProductId === operation.targetProductId ||
          (target &&
            membershipPlanForProductId(
              status.pendingProductId,
              this.#products,
            ) === target));
      if (
        (target && current === target) ||
        (operation.targetProductId &&
          status.productId === operation.targetProductId) ||
        pendingByServer
      ) {
        this.#clearAwaitingMarker();
        this.#store.clearOperation();
        this.stopQuickPolling();
      }
      return;
    }
    if (operation.phase === "CONFIRMING") {
      if (operation.fromEntitlement === "free") {
        this.#completeOperationSuccess(
          operation.kind === "restore" ? "restore" : "purchase",
          operation.kind === "restore" ? "restored" : "welcome",
        );
        return;
      }
      if (this.#switchConfirmationOutcome(status, operation) !== null) {
        this.#completeSwitchConfirmation(operation);
      }
      return;
    }
    if (
      operation.fromEntitlement === "free" &&
      (operation.kind === "purchase" || operation.kind === "restore")
    ) {
      this.#completeOperationSuccess(
        operation.kind,
        operation.kind === "restore" ? "restored" : "welcome",
      );
    }
  }

  #completeAfterPurchaseStatus(
    status: MembershipStatus,
    targetPlan: MembershipPlanName,
    kind: "purchase" | "switch",
    fromEntitlement: "free" | "plus",
    targetProductId: string,
    epoch: number,
    generation: number,
    requestSeq?: number,
  ): void {
    const store = this.#store;
    if (store.epoch !== epoch || generation !== this.#sessionGeneration) {
      return;
    }
    const now = this.#now();
    store.apply(
      status,
      now,
      Math.max(requestSeq ?? 0, store.nextRequestSeq()),
    );
    const effective = store.getSnapshot()?.status ?? status;
    if (kind === "purchase" || fromEntitlement === "free") {
      if (membershipPhase(store.getSnapshot(), now) === "active") {
        this.#completeOperationSuccess("purchase", "welcome");
      } else {
        this.stopQuickPolling();
        store.clearOperation();
      }
      return;
    }
    const current = membershipTierPlan(effective.tier);
    const reached =
      effective.active === true &&
      (current === targetPlan ||
        Boolean(targetProductId && effective.productId === targetProductId));
    const serverPending =
      effective.active === true &&
      Boolean(
        effective.pendingProductId &&
          (effective.pendingProductId === targetProductId ||
            membershipPlanForProductId(
              effective.pendingProductId,
              this.#products,
            ) === targetPlan),
      );
    if (reached || serverPending) {
      store.clearOperation();
      this.stopQuickPolling();
      this.#clearAwaitingMarker();
      this.#resetLastErrorAck();
      this.#clearPurchaseFailureError();
      return;
    }
    if (membershipPhase(store.getSnapshot(), now) === "active") {
      // Verified switch with no authoritative target/pending yet: stay
      // CONFIRMING and poll until server pendingProductId/target arrives or
      // the confirmation timeout settles back to the current PLUS plan.
      if (!store.operation) {
        store.setOperation({
          kind: "switch",
          phase: "CONFIRMING",
          fromEntitlement: "plus",
          targetPlan,
          targetProductId,
          startedAt: now,
          confirmingAt: now,
          origin: "local",
        });
      } else {
        store.updateOperation({
          kind: "switch",
          phase: "CONFIRMING",
          fromEntitlement: "plus",
          targetPlan,
          targetProductId,
          confirmingAt:
            (store.operation as MembershipOperation | null)?.confirmingAt ?? now,
        });
      }
      if (!this.#poll) {
        this.startQuickPolling();
      } else {
        this.#syncSwitchConfirmTimer();
      }
      return;
    }
    store.clearOperation();
    this.stopQuickPolling();
    this.#clearAwaitingMarker();
  }

  #settleUnconfirmedSwitch(operation: MembershipOperation): void {
    const store = this.#store;
    if (store.operation !== operation) {
      return;
    }
    const summary = store.pendingSummary;
    if (summary?.pending) {
      this.#timedOutPendingSummaryKey = pendingSummaryAttemptKey(summary);
    }
    this.#timedOutSwitchTarget = {
      epoch: store.epoch,
      generation: this.#sessionGeneration,
      ...(operation.targetPlan ? { targetPlan: operation.targetPlan } : {}),
      ...(operation.targetProductId
        ? { targetProductId: operation.targetProductId }
        : {}),
    };
    const now = this.#now();
    const fromPhase = operation.phase;
    const beforeTop = membershipTopState(store, now);
    store.clearOperation();
    this.stopQuickPolling();
    store.setError({ scope: "purchase", code: "PURCHASE_FAILED" });
    iapLog(
      `stage=js_operation_phase from=${fromPhase} to=none reason=confirm_timeout`,
    );
    const afterTop = membershipTopState(store, now);
    if (beforeTop !== afterTop) {
      iapLog(
        `stage=ui_state old=${beforeTop} new=${afterTop} reason=confirm_timeout`,
      );
    }
  }

  #completeOperationSuccess(
    kind: MembershipOperationKind,
    banner: "welcome" | "restored" | "active" | null,
  ): void {
    const store = this.#store;
    const fromPhase = (store.operation as MembershipOperation | null)?.phase ?? "none";
    const beforeTop = membershipTopState(store, this.#now());
    this.#pendingCleared = null;
    store.clearOperation();
    this.stopQuickPolling();
    this.#clearAwaitingMarker();
    this.#resetLastErrorAck();
    if (kind === "switch" || kind === "approval") {
      // no success banner for plan changes
    } else if (banner) {
      store.setBanner(banner);
    }
    store.setNotice(null);
    if (fromPhase !== "none") {
      iapLog(
        `stage=js_operation_phase from=${fromPhase} to=none reason=server_status`,
      );
    }
    const afterTop = membershipTopState(store, this.#now());
    if (beforeTop !== afterTop) {
      iapLog(
        `stage=ui_state old=${beforeTop} new=${afterTop} reason=server_status`,
      );
    }
  }

  #lastErrorIdentity(
    code: PendingMembershipErrorCode,
  ): { key: string; address: string } | null {
    const address = this.#sessionAddress;
    if (
      !this.#loggedIn ||
      !address ||
      !this.#store.address ||
      this.#store.address !== address
    ) {
      return null;
    }
    return {
      key: `${this.#store.epoch}:${address}:${code}`,
      address,
    };
  }

  #lastErrorConsumed(code: PendingMembershipErrorCode): boolean {
    const identity = this.#lastErrorIdentity(code);
    if (!identity) {
      return true;
    }
    if (this.#lastErrorAcked === identity.key) {
      return true;
    }
    if (readLastErrorAck(this.#storage, identity.address) === code) {
      this.#lastErrorAcked = identity.key;
      return true;
    }
    return false;
  }

  #markLastErrorConsumed(code: PendingMembershipErrorCode): void {
    const identity = this.#lastErrorIdentity(code);
    if (!identity) {
      return;
    }
    this.#lastErrorAcked = identity.key;
    writeLastErrorAck(this.#storage, identity.address, code);
  }

  #resetLastErrorAck(): void {
    const address = this.#sessionAddress || this.#store.address;
    this.#lastErrorAcked = null;
    if (address) {
      clearLastErrorAck(this.#storage, address);
    }
  }

  /**
   * Shows a shell replay failure at most once per (epoch, account, code).
   * Reconciles with an authoritative GET before and after the prompt; this
   * only surfaces copy and never becomes entitlement or a pending marker.
   */
  async #consumeLastError(
    code: PendingMembershipErrorCode,
    options: {
      scope?: "purchase" | "restore";
      reconcileBefore?: boolean;
      skipIfFlowActive?: boolean;
      origin?: PendingMembershipOrigin;
    } = {},
  ): Promise<boolean> {
    if (options.origin === "auto") {
      return false;
    }
    const identity = this.#lastErrorIdentity(code);
    if (!identity || this.#lastErrorConsumed(code)) {
      return false;
    }
    if (this.#lastErrorsInFlight.has(identity.key)) {
      return false;
    }
    this.#lastErrorsInFlight.add(identity.key);
    const epoch = this.#store.epoch;
    const generation = this.#sessionGeneration;
    try {
      if (options.reconcileBefore) {
        const before = await pollMembershipStatus(
          this.#store,
          this.#core,
          this.#now(),
        );
        if (before.stale || before.failed) {
          return false;
        }
      }
      if (
        this.#store.epoch !== epoch ||
        generation !== this.#sessionGeneration ||
        !this.#loggedIn ||
        this.#sessionAddress !== identity.address ||
        this.#store.address !== identity.address
      ) {
        return false;
      }
      if (
        options.skipIfFlowActive &&
        (this.#flowBusy || this.#store.operation)
      ) {
        return false;
      }
      if (this.#lastErrorConsumed(code)) {
        return false;
      }
      this.#store.setError({ scope: options.scope ?? "purchase", code });
      this.#markLastErrorConsumed(code);
      void this.refreshNow();
      return true;
    } finally {
      this.#lastErrorsInFlight.delete(identity.key);
    }
  }

  #showPendingFailure(
    failureCode: PendingMembershipErrorCode | undefined,
    scope: "purchase" | "restore",
  ): void {
    if (!failureCode || this.#lastErrorConsumed(failureCode)) {
      return;
    }
    this.#store.setError({ scope, code: failureCode });
    this.#markLastErrorConsumed(failureCode);
    void this.refreshNow();
  }

  /**
   * A retryable submit error normally means the shell durably staged a
   * pending entry for replay. When the shell authoritatively reports no
   * pending entry and no retained failure (store write failure, cap reached,
   * invalid id or fail-closed supersede), staying in CONFIRMING would be a
   * fake PROCESSING state with nothing to replay; settle with the existing
   * generic failure copy instead. A null summary (read failure) never clears
   * the operation.
   */
  #settleRetryableWithoutPending(
    operation: MembershipOperation | null,
    epoch: number,
    generation: number,
    errorCode: string | undefined,
    scope: "purchase" | "restore",
  ): void {
    if (
      !operation ||
      operation.phase !== "CONFIRMING" ||
      operation.origin !== "local" ||
      this.#store.epoch !== epoch ||
      generation !== this.#sessionGeneration ||
      this.#store.operation !== operation
    ) {
      return;
    }
    const fromPhase = operation.phase;
    const beforeTop = membershipTopState(this.#store, this.#now());
    this.stopQuickPolling();
    this.#store.clearOperation();
    const code = iapSafeCode(errorCode ?? "INTERNAL");
    this.#store.setError({ scope, code });
    iapLog(
      `stage=js_operation_phase from=${fromPhase} to=none reason=no_pending_error code=${code}`,
    );
    const afterTop = membershipTopState(this.#store, this.#now());
    if (beforeTop !== afterTop) {
      iapLog(
        `stage=ui_state old=${beforeTop} new=${afterTop} reason=no_pending_error`,
      );
    }
  }

  #finalizeClearedPending(
    operation: MembershipOperation,
    failureCode: PendingMembershipErrorCode | undefined,
  ): void {
    this.#pendingCleared = null;
    const fromPhase = operation.phase;
    const beforeTop = membershipTopState(this.#store, this.#now());
    const snapshot = this.#store.getSnapshot();
    if (snapshot && membershipPhase(snapshot, this.#now()) === "active") {
      if (
        operation.kind === "switch" ||
        operation.fromEntitlement === "plus"
      ) {
        // Pending was cleared without the target being reached: keep the
        // authoritative old PLUS, clear the operation, and never fabricate a
        // local pending-plan marker. A failure signal shows 400/409 copy.
        if (failureCode) {
          this.#showPendingFailure(failureCode, "purchase");
        }
        this.#store.clearOperation();
        this.stopQuickPolling();
        iapLog(
          `stage=js_operation_phase from=${fromPhase} to=none reason=pending_cleared`,
        );
        const afterTop = membershipTopState(this.#store, this.#now());
        if (beforeTop !== afterTop) {
          iapLog(
            `stage=ui_state old=${beforeTop} new=${afterTop} reason=pending_cleared`,
          );
        }
      } else {
        this.#completeOperationSuccess(
          operation.kind === "restore" ? "restore" : "purchase",
          operation.kind === "restore" ? "restored" : "welcome",
        );
      }
      return;
    }
    if (failureCode) {
      this.#showPendingFailure(
        failureCode,
        operation.kind === "restore" ? "restore" : "purchase",
      );
    }
    this.#store.clearOperation();
    this.stopQuickPolling();
    iapLog(
      `stage=js_operation_phase from=${fromPhase} to=none reason=pending_cleared`,
    );
    const afterTop = membershipTopState(this.#store, this.#now());
    if (beforeTop !== afterTop) {
      iapLog(
        `stage=ui_state old=${beforeTop} new=${afterTop} reason=pending_cleared`,
      );
    }
  }

  async #handlePendingCleared(
    lastError?: PendingMembershipErrorCode,
    origin?: PendingMembershipOrigin,
  ): Promise<void> {
    if (this.#clearingPending) {
      return;
    }
    const operation = this.#store.operation;
    if (!operation || operation.phase !== "CONFIRMING") {
      return;
    }
    if (operation.origin === "local" && this.#flowBusy) {
      return;
    }
    this.#clearingPending = true;
    const epoch = this.#store.epoch;
    const generation = this.#sessionGeneration;
    const summaryOrigin = origin ?? this.#store.pendingSummary?.origin;
    const failureCode =
      summaryOrigin === "auto"
        ? undefined
        : lastError ?? this.#store.pendingSummary?.lastError ?? undefined;
    try {
      const result = await pollMembershipStatus(
        this.#store,
        this.#core,
        this.#now(),
      );
      if (
        this.#store.epoch !== epoch ||
        generation !== this.#sessionGeneration ||
        result.stale
      ) {
        return;
      }
      if (result.failed) {
        this.#showPendingFailure(
          failureCode,
          operation.kind === "restore" ? "restore" : "purchase",
        );
        // Keep a marker so a later successful quick-poll GET settles the
        // cleared pending operation instead of spinning in CONFIRMING.
        this.#pendingCleared = {
          epoch,
          generation,
          operation,
          ...(failureCode ? { lastError: failureCode } : {}),
        };
        if (!this.#poll) {
          this.startQuickPolling();
        }
        return;
      }
      this.#reconcile();
      const currentOperation = this.#store.operation;
      if (!currentOperation || currentOperation.phase !== "CONFIRMING") {
        // Reconcile already completed a target-aware success.
        this.#pendingCleared = null;
        this.#resetLastErrorAck();
        return;
      }
      this.#finalizeClearedPending(currentOperation, failureCode);
    } finally {
      this.#clearingPending = false;
    }
  }

  #clearAwaitingMarker(): void {
    this.#awaitingMarker = null;
    clearAwaitingApproval(this.#storage, this.#store.address);
  }
}
