import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  PendingPurchaseTransaction,
  PurchaseAdapter,
  PurchaseProduct,
  PurchaseRestoreResult,
  PurchaseResult,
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
    async manageSubscriptions() {
      await runtime.invoke("purchases_manage");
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
