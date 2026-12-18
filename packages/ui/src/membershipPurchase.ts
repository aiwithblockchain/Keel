import type {
  AppAccountTokenResponse,
  AppStoreVerifyRequest,
  MembershipStatus,
  PlatformAdapter,
  PurchaseAdapter,
  PurchaseProduct,
} from "@keel/contracts";
import { MEMBERSHIP_PRODUCT_IDS } from "@keel/contracts";

/**
 * Purchase/restore flow orchestration for the shared UI (StoreKit P5).
 *
 * The platform adapter only carries raw StoreKit results; the host
 * orchestrates the server calls (app-account-token → purchase → submit → GET
 * confirm). On iOS the shell stages transient submission failures into
 * `pending-membership.json` and replays them; this module only reports whether
 * a confirmation is pending so the UI can explain it.
 *
 * The flow is iOS-only: callers gate every purchase entry on
 * `platform.kind === "ios"` and on `platform.purchases` being present.
 */

export type MembershipPlan = "quarterly" | "annual";

/** Server membership commands the flow needs (all optional on the client). */
export interface MembershipServer {
  membershipStatus?(): Promise<MembershipStatus>;
  membershipAppAccountToken?(): Promise<AppAccountTokenResponse>;
  membershipSubmitAppstore?(
    request: AppStoreVerifyRequest,
  ): Promise<MembershipStatus>;
}

export interface MembershipFlowDeps {
  core: MembershipServer;
  platform: Pick<PlatformAdapter, "purchases">;
  /** Products loaded from StoreKit, keyed by plan. */
  products?: Partial<Record<MembershipPlan, PurchaseProduct>> | null;
}

export type MembershipProducts = Partial<
  Record<MembershipPlan, { displayPrice: string } | null>
>;

export type MembershipPurchaseOutcome =
  | { result: "cancelled" }
  | { result: "pending" }
  | {
      result: "purchased";
      /** Latest authoritative status, or null while confirmation is staged. */
      status: MembershipStatus | null;
      /** True when the server submission failed transiently and is staged. */
      pendingConfirmation: boolean;
    };

export interface MembershipRestoreOutcome {
  submitted: number;
  pendingConfirmation: boolean;
  status: MembershipStatus | null;
}

export interface PendingStoreOutcome {
  submitted: number;
  pendingConfirmation: boolean;
  status: MembershipStatus | null;
}

/** Error carrying a stable shell/contract error code for localized copy. */
export class MembershipFlowError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "MembershipFlowError";
    this.code = code;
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

/** Validation errors and a bound transaction are permanent; all else retries. */
export function isPermanentMembershipError(error: unknown): boolean {
  const code = membershipErrorCode(error);
  return code === "INVALID_INPUT" || code === "MEMBERSHIP_CONFLICT";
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
    // A successful verify response already carries the authoritative DTO.
    return fallback;
  }
}

async function submitOne(
  core: MembershipServer,
  request: AppStoreVerifyRequest,
): Promise<{ status: MembershipStatus | null; pendingConfirmation: boolean }> {
  const submit = requireSubmit(core);
  try {
    const status = await submit(request);
    return { status, pendingConfirmation: false };
  } catch (error) {
    if (isPermanentMembershipError(error)) {
      throw error;
    }
    // The iOS shell stages the retryable failure in pending-membership.json.
    return { status: null, pendingConfirmation: true };
  }
}

/**
 * Buys one plan: token → StoreKit purchase → submit transaction → confirm.
 * Transient submission failures resolve as `purchased` with
 * `pendingConfirmation: true`; permanent failures (for example
 * `MEMBERSHIP_CONFLICT`) reject so the host can show the localized copy.
 */
export async function purchaseMembershipPlan(
  plan: MembershipPlan,
  deps: MembershipFlowDeps,
): Promise<MembershipPurchaseOutcome> {
  const purchases = requirePurchases(deps);
  const token = requireToken(deps.core);
  const productId =
    deps.products?.[plan]?.id ?? MEMBERSHIP_PRODUCT_IDS[plan];
  const issued: AppAccountTokenResponse = await token();
  const outcome = await purchases.purchase(productId, issued.token);
  if (outcome.result === "cancelled") {
    return { result: "cancelled" };
  }
  if (outcome.result === "pending") {
    return { result: "pending" };
  }
  const submitted = await submitOne(deps.core, {
    transactionId: outcome.transactionId,
  });
  if (submitted.pendingConfirmation) {
    return { result: "purchased", status: null, pendingConfirmation: true };
  }
  const status = await confirmMembership(deps.core, submitted.status);
  return { result: "purchased", status, pendingConfirmation: false };
}

/**
 * Drains verified `Transaction.updates` deliveries (for example an Ask to Buy
 * purchase approved later) and submits each transaction id once. Reused by the
 * provider on foreground activation.
 */
async function drainPending(
  deps: MembershipFlowDeps,
  confirm: boolean,
): Promise<PendingStoreOutcome> {
  const purchases = deps.platform.purchases;
  if (!purchases || typeof purchases.takePendingTransactions !== "function") {
    return { submitted: 0, pendingConfirmation: false, status: null };
  }
  if (typeof deps.core.membershipSubmitAppstore !== "function") {
    return { submitted: 0, pendingConfirmation: false, status: null };
  }
  const pending = await purchases.takePendingTransactions();
  const seen = new Set<string>();
  let submitted = 0;
  let pendingConfirmation = false;
  let status: MembershipStatus | null = null;
  for (const item of pending) {
    const transactionId = item.transactionId.trim();
    if (!transactionId || seen.has(transactionId)) {
      continue;
    }
    seen.add(transactionId);
    try {
      const outcome = await submitOne(deps.core, { transactionId });
      if (outcome.pendingConfirmation) {
        pendingConfirmation = true;
      } else if (outcome.status) {
        submitted += 1;
        status = outcome.status;
      }
    } catch (error) {
      // A permanently rejected queued transaction cannot be submitted by this
      // account; drop it without blocking the rest of the queue.
      if (!isPermanentMembershipError(error)) {
        throw error;
      }
    }
  }
  if (confirm && submitted > 0) {
    status = await confirmMembership(deps.core, status);
  }
  return { submitted, pendingConfirmation, status };
}

/**
 * Drains verified `Transaction.updates` deliveries (for example an Ask to Buy
 * purchase approved later) and submits each transaction id once. Reused by the
 * provider on foreground activation.
 */
export async function drainPendingStoreTransactions(
  deps: MembershipFlowDeps,
): Promise<PendingStoreOutcome> {
  return drainPending(deps, true);
}

const PENDING_DRAIN_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const;

export interface PendingStoreDrainController {
  /** Requests a drain now when the app is active (coalesced while running). */
  poke(): void;
  stop(): void;
}

/**
 * Runtime consumer for pending StoreKit transactions. It waits for the app to
 * be active, drains on foreground/network-enable/update notifications, and
 * retries failed drains (for example while the vault is locked or the network
 * gate is still closed) with the shared 30/60/120/300 s backoff. A shell
 * notification is delivered through `subscribePendingTransactions` so a
 * transaction approved while the app stays active is submitted promptly.
 */
export function startPendingStoreDrain(input: {
  core: MembershipServer;
  platform: Pick<PlatformAdapter, "purchases" | "subscribeAppState" | "getAppState">;
  onOutcome?: (outcome: PendingStoreOutcome) => void;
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

  const runDrain =
    input.run ??
    (() =>
      drainPendingStoreTransactions({
        core: input.core,
        platform: { purchases },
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
      .catch(() => {
        if (stopped || !active) {
          return;
        }
        if (retryTimer !== undefined) {
          return;
        }
        const delay =
          delays[Math.min(retryAttempt, delays.length - 1)] ?? 30_000;
        retryAttempt += 1;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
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
      drain();
    } else {
      queued = false;
      clearRetry();
    }
  });
  const stopUpdates = purchases.subscribePendingTransactions?.(() => {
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
 * transaction id, drains pending store updates, then confirms with a
 * `GET /v1/membership` read.
 *
 * A permanent rejection for one original transaction (for example
 * `MEMBERSHIP_CONFLICT`) is skipped so later originals and pending updates are
 * still submitted; only when nothing was submitted or staged does the first
 * permanent failure reject for localized copy.
 */
export async function restoreMembershipPurchases(
  deps: MembershipFlowDeps,
): Promise<MembershipRestoreOutcome> {
  const purchases = requirePurchases(deps);
  if (typeof deps.core.membershipSubmitAppstore !== "function") {
    throw new MembershipFlowError("INTERNAL");
  }
  const restored = await purchases.restore();
  const originals = [
    ...new Set(
      restored.originalTransactionIds
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];
  let submitted = 0;
  let pendingConfirmation = false;
  let status: MembershipStatus | null = null;
  let firstPermanentFailure: unknown = null;
  for (const originalTransactionId of originals) {
    try {
      const outcome = await submitOne(deps.core, { originalTransactionId });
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
      if (firstPermanentFailure === null) {
        firstPermanentFailure = error;
      }
    }
  }
  const updates = await drainPending(deps, false);
  submitted += updates.submitted;
  pendingConfirmation = pendingConfirmation || updates.pendingConfirmation;
  if (updates.status) {
    status = updates.status;
  }
  if (submitted > 0 || originals.length > 0) {
    status = await confirmMembership(deps.core, status);
  }
  if (submitted === 0 && !pendingConfirmation && firstPermanentFailure !== null) {
    throw firstPermanentFailure;
  }
  return { submitted, pendingConfirmation, status };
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
