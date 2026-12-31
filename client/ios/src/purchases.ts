import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  ConflictHintKind,
  MembershipConflictHint,
  MembershipStatus,
  OwnershipCheckResult,
  PendingMembershipSummary,
  PendingPurchaseTransaction,
  PurchaseAdapter,
  PurchaseProduct,
  PurchaseRestoreResult,
  PurchaseResult,
  SubscriptionAuditOptions,
  SubscriptionAuditResult,
} from "@keel/contracts";

import { membershipProductIdList } from "./membershipConfig.ts";

/**
 * Raw StoreKit adapter for the iOS shell (StoreKit P5).
 *
 * This module only maps the shell's `purchases_*` commands and its pending
 * notification event to the shared `PurchaseAdapter` contract. The single
 * purchase/restore/pending-update orchestration lives in
 * `packages/ui/src/membershipPurchase.ts` so the UI and tests cannot drift
 * across two implementations.
 *
 * Security: the app account token and transaction ids are passed straight to
 * the shell and are never logged or serialized into errors here.
 */

/** Shell event emitted after unlock/network-enable or a new verified update. */
export const PURCHASES_PENDING_EVENT = "keel:purchases-pending";

const CONFLICT_HINT_KINDS: readonly ConflictHintKind[] = [
  "purchase",
  "switch",
  "restore",
  "unknown",
];

function mapConflictHint(value: unknown): MembershipConflictHint | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { kind, at } = value as { kind?: unknown; at?: unknown };
  if (
    typeof kind !== "string" ||
    !CONFLICT_HINT_KINDS.includes(kind as ConflictHintKind) ||
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    at < 0
  ) {
    return undefined;
  }
  return { kind: kind as ConflictHintKind, at };
}

/** The Tauri call the purchases layer needs; injectable so tests can fake IPC. */
export interface PurchasesRuntime {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen?<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<() => void>;
}

const defaultRuntime: PurchasesRuntime = {
  invoke: <T>(command: string, args?: Record<string, unknown>) =>
    invoke<T>(command, args),
  listen: <T>(event: string, handler: (event: { payload: T }) => void) =>
    listen<T>(event, (received) => handler({ payload: received.payload })),
};

/** Raw StoreKit adapter backed by the shell `purchases_*` commands. */
export function createIosPurchases(
  runtime: PurchasesRuntime = defaultRuntime,
): PurchaseAdapter {
  return {
    products() {
      return runtime.invoke<PurchaseProduct[]>("purchases_products", {
        productIds: membershipProductIdList(),
      });
    },
    purchase(productId: string, appAccountToken: string) {
      return runtime.invoke<PurchaseResult>("purchases_purchase", {
        productId,
        appAccountToken,
      });
    },
    restore() {
      return runtime.invoke<PurchaseRestoreResult>("purchases_restore");
    },
    async pendingMembership() {
      const summary = await runtime.invoke<PendingMembershipSummary>(
        "purchases_pending_membership",
      );
      const lastError =
        summary.lastError === "INVALID_INPUT" ||
        summary.lastError === "MEMBERSHIP_CONFLICT"
          ? summary.lastError
          : undefined;
      const conflictHint = mapConflictHint(summary.conflictHint);
      const mapped: PendingMembershipSummary = {
        pending: summary.pending === true,
        count: summary.count,
        ...(summary.kind !== undefined ? { kind: summary.kind } : {}),
        ...(summary.productId !== undefined
          ? { productId: summary.productId }
          : {}),
        ...(summary.fromEntitlement !== undefined
          ? { fromEntitlement: summary.fromEntitlement }
          : {}),
        ...(summary.startedAt !== undefined
          ? { startedAt: summary.startedAt }
          : {}),
        ...(summary.retryAfterMs !== undefined
          ? { retryAfterMs: summary.retryAfterMs }
          : {}),
        ...(lastError !== undefined ? { lastError } : {}),
        ...(conflictHint !== undefined ? { conflictHint } : {}),
      };
      return mapped;
    },
    async manageSubscriptions() {
      await runtime.invoke("purchases_manage");
    },
    subscriptionAudit(options: SubscriptionAuditOptions = {}) {
      return runtime.invoke<SubscriptionAuditResult>(
        "purchases_subscription_audit",
        {
          productIds: membershipProductIdList(),
          sync: options.sync === true,
        },
      );
    },
    ownershipCheck(ids: string[]) {
      return runtime.invoke<OwnershipCheckResult>(
        "purchases_ownership_check",
        { originalTransactionIds: ids },
      );
    },
    submitOwnedTransaction(originalTransactionId: string) {
      return runtime.invoke<MembershipStatus>("purchases_submit_owned", {
        originalTransactionId,
      });
    },
    async recordConflictHint(kind: ConflictHintKind) {
      await runtime.invoke("purchases_record_conflict_hint", { kind });
    },
    async clearConflictHint() {
      await runtime.invoke("purchases_clear_conflict_hint");
    },
    takePendingTransactions() {
      return runtime.invoke<PendingPurchaseTransaction[]>(
        "purchases_pending_transactions",
      );
    },
    subscribePendingTransactions(listener: () => void) {
      if (!runtime.listen) {
        return () => undefined;
      }
      let disposed = false;
      let release: (() => void) | null = null;
      void runtime
        .listen(PURCHASES_PENDING_EVENT, () => {
          if (!disposed) {
            listener();
          }
        })
        .then((unlisten) => {
          if (disposed) {
            unlisten();
          } else {
            release = unlisten;
          }
        })
        .catch(() => undefined);
      return () => {
        disposed = true;
        release?.();
        release = null;
      };
    },
  };
}
