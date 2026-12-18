import assert from "node:assert/strict";
import test from "node:test";

import type {
  PendingPurchaseTransaction,
  PurchaseProduct,
  PurchaseRestoreResult,
  PurchaseResult,
} from "@keel/contracts";

import {
  PURCHASES_PENDING_EVENT,
  createIosPurchases,
  type PurchasesRuntime,
} from "./purchases.ts";

interface RecordedCall {
  command: string;
  args?: Record<string, unknown>;
}

function fakeRuntime(
  onInvoke: (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown> = async () => null,
): { runtime: PurchasesRuntime; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    runtime: {
      async invoke<T>(command: string, args?: Record<string, unknown>) {
        calls.push({ command, args });
        return (await onInvoke(command, args)) as T;
      },
    },
  };
}

test("iOS purchase adapter invokes the shell purchase commands", async () => {
  const { runtime, calls } = fakeRuntime(async (command) => {
    switch (command) {
      case "purchases_products":
        return [
          {
            id: "keel.membership.quarterly",
            displayPrice: "$105.99",
            periodUnit: "quarter",
          },
        ] satisfies PurchaseProduct[];
      case "purchases_purchase":
        return {
          result: "purchased",
          transactionId: "200",
          originalTransactionId: "100",
        } satisfies PurchaseResult;
      case "purchases_restore":
        return {
          transactionIds: ["200"],
          originalTransactionIds: ["100"],
        } satisfies PurchaseRestoreResult;
      case "purchases_pending_transactions":
        return [
          { transactionId: "201", originalTransactionId: "101" },
        ] satisfies PendingPurchaseTransaction[];
      default:
        return null;
    }
  });
  const purchases = createIosPurchases(runtime);
  const products = await purchases.products();
  assert.equal(products[0].id, "keel.membership.quarterly");
  assert.deepEqual(await purchases.purchase("keel.membership.annual", "tok"), {
    result: "purchased",
    transactionId: "200",
    originalTransactionId: "100",
  });
  assert.deepEqual(await purchases.restore(), {
    transactionIds: ["200"],
    originalTransactionIds: ["100"],
  });
  assert.deepEqual(await purchases.takePendingTransactions?.(), [
    { transactionId: "201", originalTransactionId: "101" },
  ]);
  await purchases.manageSubscriptions();
  assert.deepEqual(calls, [
    {
      command: "purchases_products",
      args: {
        productIds: ["keel.membership.quarterly", "keel.membership.annual"],
      },
    },
    {
      command: "purchases_purchase",
      args: { productId: "keel.membership.annual", appAccountToken: "tok" },
    },
    { command: "purchases_restore", args: undefined },
    { command: "purchases_pending_transactions", args: undefined },
    { command: "purchases_manage", args: undefined },
  ]);
});

test("iOS purchase adapter forwards pending notifications and cleans up listeners", async () => {
  let delivered: ((event: { payload: unknown }) => void) | undefined;
  const events: string[] = [];
  let unlistened = 0;
  const runtime: PurchasesRuntime = {
    async invoke<T>() {
      return null as T;
    },
    listen<T>(event: string, handler: (event: { payload: T }) => void) {
      events.push(event);
      delivered = handler as (event: { payload: unknown }) => void;
      return Promise.resolve(() => {
        unlistened += 1;
      });
    },
  };
  const purchases = createIosPurchases(runtime);
  let notifications = 0;
  const stop = purchases.subscribePendingTransactions?.(() => {
    notifications += 1;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, [PURCHASES_PENDING_EVENT]);
  delivered?.({ payload: null });
  assert.equal(notifications, 1);
  stop?.();
  assert.equal(unlistened, 1);
  delivered?.({ payload: null });
  assert.equal(notifications, 1);
});

test("a pending subscription stopped before listen resolves unlistens late", async () => {
  let resolveListen: ((release: () => void) => void) | undefined;
  let unlistened = 0;
  const runtime: PurchasesRuntime = {
    async invoke<T>() {
      return null as T;
    },
    listen<T>(_event: string, _handler: (event: { payload: T }) => void) {
      return new Promise<() => void>((resolve) => {
        resolveListen = resolve as (release: () => void) => void;
      });
    },
  };
  const purchases = createIosPurchases(runtime);
  const stop = purchases.subscribePendingTransactions?.(() => undefined);
  stop?.();
  resolveListen?.(() => {
    unlistened += 1;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(unlistened, 1);
});
