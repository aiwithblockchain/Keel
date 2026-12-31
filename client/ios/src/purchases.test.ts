import assert from "node:assert/strict";
import test from "node:test";

import type {
  MembershipStatus,
  OwnershipCheckResult,
  PendingMembershipSummary,
  PendingPurchaseTransaction,
  PurchaseProduct,
  PurchaseRestoreResult,
  PurchaseResult,
  SubscriptionAuditResult,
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

test("iOS purchase adapter passes through restore cancellation and pending summaries", async () => {
  const { runtime, calls } = fakeRuntime(async (command) => {
    switch (command) {
      case "purchases_restore":
        return {
          transactionIds: [],
          originalTransactionIds: [],
          cancelled: true,
        } satisfies PurchaseRestoreResult;
      case "purchases_pending_membership":
        return {
          pending: true,
          count: 2,
          kind: "switch",
          productId: "keel.membership.annual",
          fromEntitlement: "plus",
          startedAt: 1730000000000,
          retryAfterMs: 60000,
        } satisfies PendingMembershipSummary;
      default:
        return null;
    }
  });
  const purchases = createIosPurchases(runtime);
  assert.deepEqual(await purchases.restore(), {
    transactionIds: [],
    originalTransactionIds: [],
    cancelled: true,
  });
  assert.deepEqual(await purchases.pendingMembership?.(), {
    pending: true,
    count: 2,
    kind: "switch",
    productId: "keel.membership.annual",
    fromEntitlement: "plus",
    startedAt: 1730000000000,
    retryAfterMs: 60000,
  });
  assert.deepEqual(calls, [
    { command: "purchases_restore", args: undefined },
    { command: "purchases_pending_membership", args: undefined },
  ]);

  const empty = fakeRuntime(async (command) => {
    assert.equal(command, "purchases_pending_membership");
    return { pending: false, count: 0 } satisfies PendingMembershipSummary;
  });
  assert.deepEqual(await createIosPurchases(empty.runtime).pendingMembership?.(), {
    pending: false,
    count: 0,
  });

  type PendingSummaryWithError = PendingMembershipSummary & {
    lastError?: "INVALID_INPUT" | "MEMBERSHIP_CONFLICT";
  };
  const withError = fakeRuntime(async (command) => {
    assert.equal(command, "purchases_pending_membership");
    return {
      pending: false,
      count: 0,
      lastError: "MEMBERSHIP_CONFLICT",
    } satisfies PendingSummaryWithError;
  });
  assert.deepEqual(
    await createIosPurchases(withError.runtime).pendingMembership?.(),
    { pending: false, count: 0, lastError: "MEMBERSHIP_CONFLICT" },
  );
  const unknownError = fakeRuntime(async (command) => {
    assert.equal(command, "purchases_pending_membership");
    return {
      pending: false,
      count: 0,
      lastError: "SOMETHING_ELSE",
    } as unknown as PendingSummaryWithError;
  });
  assert.deepEqual(
    await createIosPurchases(unknownError.runtime).pendingMembership?.(),
    { pending: false, count: 0 },
  );
});

test("iOS purchase adapter maps audit, ownership and owned-submit commands", async () => {
  const audit = {
    chains: [
      {
        originalTransactionId: "100",
        productId: "keel.membership.annual",
        state: "active",
        expiresAtMs: 1730000000000,
      },
    ],
  } satisfies SubscriptionAuditResult;
  const ownership = {
    results: [
      { originalTransactionId: "100", status: "owned_current" },
      { originalTransactionId: "101", status: "bound_other" },
    ],
  } satisfies OwnershipCheckResult;
  const status = {
    active: true,
    until: 1730000000000,
    tier: "plus",
    source: "ios",
  } satisfies MembershipStatus;
  const { runtime, calls } = fakeRuntime(async (command) => {
    switch (command) {
      case "purchases_subscription_audit":
        return audit;
      case "purchases_ownership_check":
        return ownership;
      case "purchases_submit_owned":
        return status;
      default:
        return null;
    }
  });
  const purchases = createIosPurchases(runtime);
  assert.deepEqual(await purchases.subscriptionAudit?.({ sync: true }), audit);
  assert.deepEqual(await purchases.subscriptionAudit?.({}), audit);
  assert.deepEqual(await purchases.ownershipCheck?.(["100", "101"]), ownership);
  assert.deepEqual(await purchases.submitOwnedTransaction?.("100"), status);
  assert.equal(await purchases.recordConflictHint?.("purchase"), undefined);
  assert.equal(await purchases.clearConflictHint?.(), undefined);
  const productIds = ["keel.membership.quarterly", "keel.membership.annual"];
  assert.deepEqual(calls, [
    {
      command: "purchases_subscription_audit",
      args: { productIds, sync: true },
    },
    {
      command: "purchases_subscription_audit",
      args: { productIds, sync: false },
    },
    {
      command: "purchases_ownership_check",
      args: { originalTransactionIds: ["100", "101"] },
    },
    {
      command: "purchases_submit_owned",
      args: { originalTransactionId: "100" },
    },
    {
      command: "purchases_record_conflict_hint",
      args: { kind: "purchase" },
    },
    { command: "purchases_clear_conflict_hint", args: undefined },
  ]);
});

test("iOS purchase adapter maps valid conflictHint and drops invalid values", async () => {
  const valid = fakeRuntime(async (command) => {
    assert.equal(command, "purchases_pending_membership");
    return {
      pending: false,
      count: 0,
      lastError: "MEMBERSHIP_CONFLICT",
      conflictHint: { kind: "switch", at: 1730000000000 },
    } satisfies PendingMembershipSummary;
  });
  assert.deepEqual(await createIosPurchases(valid.runtime).pendingMembership?.(), {
    pending: false,
    count: 0,
    lastError: "MEMBERSHIP_CONFLICT",
    conflictHint: { kind: "switch", at: 1730000000000 },
  });

  const invalidValues: unknown[] = [
    { kind: "other", at: 1730000000000 },
    { kind: "purchase", at: "bad" },
    { kind: "purchase", at: -1 },
    { kind: "purchase" },
    "conflict",
    null,
  ];
  for (const conflictHint of invalidValues) {
    const invalid = fakeRuntime(async (command) => {
      assert.equal(command, "purchases_pending_membership");
      return {
        pending: false,
        count: 0,
        conflictHint,
      } as unknown as PendingMembershipSummary;
    });
    assert.deepEqual(
      await createIosPurchases(invalid.runtime).pendingMembership?.(),
      { pending: false, count: 0 },
    );
  }
});

test("iOS core client forwards local submit context only when provided", async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === "plugin:event|listen") {
          return 1;
        }
        if (command === "membership_submit_appstore") {
          return { active: false, until: 0, tier: "", source: "" };
        }
        return null;
      },
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      convertFileSrc: (path: string) => path,
    },
  };
  try {
    const { createIosCoreClient } = await import("./core.ts");
    const client = createIosCoreClient();
    const context = {
      kind: "purchase" as const,
      productId: "keel.membership.annual",
      fromEntitlement: "free" as const,
    };
    await client.membershipSubmitAppstore({ transactionId: "200" }, context);
    await client.membershipSubmitAppstore({ originalTransactionId: "100" });
    const submits = calls.filter(
      (call) => call.command === "membership_submit_appstore",
    );
    assert.deepEqual(submits[0]?.args, {
      request: { transactionId: "200" },
      context,
    });
    assert.deepEqual(submits[1]?.args, {
      request: { originalTransactionId: "100" },
    });
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previous;
    }
  }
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
