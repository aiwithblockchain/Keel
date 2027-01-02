import assert from "node:assert/strict";
import test from "node:test";

import type {
  AppStoreVerifyRequest,
  MembershipStatus,
  PendingMembershipSummary,
  PlatformAdapter,
  PurchaseAdapter,
  PurchaseProduct,
} from "@keel/contracts";

import {
  MEMBERSHIP_PRODUCT_IDS,
} from "@keel/contracts";

import {
  MEMBERSHIP_CONFIRM_POLL_DELAYS_MS,
  MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS,
  MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS,
  clearPendingPlanChange,
  createMembershipStore,
  pollMembershipStatus,
  readAwaitingApproval,
  readLastErrorAck,
  refreshMembership,
  writeAwaitingApproval,
  type MembershipStorage,
} from "../src/membershipState.ts";
import {
  MembershipController,
  membershipErrorCode,
  membershipRetryAfterMs,
  drainPendingStoreTransactions,
  purchaseMembershipPlan,
  restoreMembershipPurchases,
  startPendingStoreDrain,
} from "../src/membershipPurchase.ts";
import {
  MEMBERSHIP_STRINGS,
  membershipErrorStrings,
  membershipNoticeText,
  formatMembershipDate,
  formatMembershipDateLocal,
  formatMembershipDateTime,
  formatMembershipRemaining,
} from "../src/membershipI18n.ts";
import {
  PENDING_DRAIN_RETRY_DELAYS_MS,
  membershipPageState,
  membershipStoreKitManaged,
  membershipTopState,
} from "../src/membershipState.ts";

function _unusedImportGuards(): unknown[] {
  // Keep explicit references for APIs exercised across tests in this file.
  return [MEMBERSHIP_CONFIRM_POLL_DELAYS_MS, PENDING_DRAIN_RETRY_DELAYS_MS];
}
void _unusedImportGuards;

const now = 1_700_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function activeStatus(overrides: Partial<MembershipStatus> = {}): MembershipStatus {
  return {
    active: true,
    until: now + 30 * DAY,
    tier: "annual",
    source: "ios",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
    autoRenew: true,
    ...overrides,
  };
}

function freeStatus(): MembershipStatus {
  return { active: false, until: 0, tier: "", source: "" };
}

function product(
  id: string,
  periodUnit: PurchaseProduct["periodUnit"],
  displayPrice: string,
): PurchaseProduct {
  return { id, periodUnit, displayPrice };
}

const ALL_PRODUCTS: PurchaseProduct[] = [
  product(MEMBERSHIP_PRODUCT_IDS.annual, "year", "US$359.99"),
  product(MEMBERSHIP_PRODUCT_IDS.quarterly, "quarter", "US$105.99"),
];

function memoryStorage(): MembershipStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeHarness(input: {
  status?: () => Promise<MembershipStatus>;
  submit?: (request: AppStoreVerifyRequest) => Promise<MembershipStatus>;
  adapter?: Partial<PurchaseAdapter>;
  pending?: () => Promise<PendingMembershipSummary>;
  storage?: MembershipStorage;
  clock?: number;
  now?: () => number;
}) {
  const clock = { value: input.clock ?? now };
  const nowFn = input.now ?? (() => clock.value);
  const storage = input.storage ?? memoryStorage();
  const calls = {
    token: 0,
    purchase: [] as Array<{ productId: string; token: string }>,
    restore: 0,
    submit: [] as Array<{ request: AppStoreVerifyRequest; context: unknown }>,
    status: 0,
  };
  const adapter: PurchaseAdapter = {
    products: async () => ALL_PRODUCTS,
    purchase: async (productId, token) => {
      calls.purchase.push({ productId, token });
      return {
        result: "purchased",
        transactionId: "tx-1",
        originalTransactionId: "orig-1",
      };
    },
    restore: async () => {
      calls.restore += 1;
      return { transactionIds: [], originalTransactionIds: [] };
    },
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [],
    // v3.4 ownership preflight: by default the local audit finds no chains so
    // the probe finishes cleanly and FREE purchase/restore guards open.
    subscriptionAudit: async () => ({ chains: [] }),
    ownershipCheck: async (ids) => ({
      results: ids.map((originalTransactionId) => ({
        originalTransactionId,
        status: "owned_current" as const,
      })),
    }),
    ...(input.pending ? { pendingMembership: input.pending } : {}),
    ...input.adapter,
  };
  const appState = { value: "active" as "active" | "background" };
  const appListeners = new Set<(state: "active" | "background") => void>();
  const platform: PlatformAdapter = {
    kind: "ios",
    purchases: adapter,
    getAppState: () => appState.value,
    subscribeAppState: (listener) => {
      appListeners.add(listener);
      return () => {
        appListeners.delete(listener);
      };
    },
  } as PlatformAdapter;
  const statusFn =
    input.status ??
    (async () => {
      return freeStatus();
    });
  const core = {
    membershipStatus: async () => {
      calls.status += 1;
      return statusFn();
    },
    membershipAppAccountToken: async () => {
      calls.token += 1;
      return { token: "app-token" };
    },
    membershipSubmitAppstore: async (
      request: AppStoreVerifyRequest,
      context?: unknown,
    ) => {
      calls.submit.push({ request, context });
      if (input.submit) {
        return input.submit(request);
      }
      return activeStatus();
    },
  };
  const store = createMembershipStore();
  const controller = new MembershipController({
    store,
    core,
    platform,
    storage,
    now: nowFn,
  });
  controller.start();
  controller.syncSession({ loggedIn: true, address: "kl1accounta" });
  return {
    store,
    controller,
    storage,
    calls,
    clock,
    now: nowFn,
    core,
    platform,
    appState,
    emitAppState: (state: "active" | "background") => {
      appState.value = state;
      for (const listener of appListeners) {
        listener(state);
      }
    },
  };
}

test("pending hydrate waits for GET and summary; true+inactive is CONFIRMING, false+inactive FREE", async () => {
  // GET inactive + pending summary true -> CONFIRMING with no purchase entry.
  let resolvePending: ((summary: PendingMembershipSummary) => void) | undefined;
  const pending = makeHarness({
    status: async () => freeStatus(),
    pending: () =>
      new Promise<PendingMembershipSummary>((resolve) => {
        resolvePending = resolve;
      }),
  });
  await pending.controller.refreshNow();
  assert.equal(
    membershipTopState(pending.store, pending.clock.value),
    "CHECKING",
    "a cached FREE answer waits for the pending hydrate",
  );
  resolvePending?.({
    pending: true,
    count: 1,
    kind: "purchase",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
    fromEntitlement: "free",
    startedAt: now - 10_000,
  });
  await flush();
  assert.equal(
    membershipTopState(pending.store, pending.clock.value),
    "PROCESSING",
  );
  assert.equal(pending.store.operation?.phase, "CONFIRMING");
  assert.equal(pending.store.operation?.origin, "shell");
  assert.equal(pending.controller.isPolling(), true);
  assert.equal(await pending.controller.purchase("annual"), null);
  assert.equal(pending.calls.purchase.length, 0);
  pending.controller.stop();

  // pending false + GET inactive -> FREE only after summary settles.
  let resolveClean: ((summary: PendingMembershipSummary) => void) | undefined;
  const clean = makeHarness({
    status: async () => freeStatus(),
    pending: () =>
      new Promise<PendingMembershipSummary>((resolve) => {
        resolveClean = resolve;
      }),
  });
  await clean.controller.refreshNow();
  assert.equal(membershipTopState(clean.store, clean.clock.value), "CHECKING");
  resolveClean?.({ pending: false, count: 0 });
  await flush();
  assert.equal(membershipTopState(clean.store, clean.clock.value), "FREE");
  clean.controller.stop();

  // GET active -> PLUS even with a pending purchase (background clears it).
  const active = makeHarness({
    status: async () => activeStatus(),
    pending: async () => ({
      pending: true,
      count: 1,
      kind: "purchase",
      fromEntitlement: "free",
    }),
  });
  await active.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(active.store, active.clock.value), "PLUS");
  assert.equal(active.store.operation, null);
  active.controller.stop();
});

test("pending summary failure fails closed (no FREE purchase entry)", async () => {
  const harness = makeHarness({
    status: async () => freeStatus(),
    pending: async () => {
      throw new Error("storage unreadable");
    },
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(harness.store.pendingHydration, "failed");
  assert.equal(
    membershipTopState(harness.store, harness.clock.value),
    "CHECK_FAILED",
  );
  assert.equal(await harness.controller.purchase("annual"), null);
  assert.equal(harness.calls.purchase.length, 0);
  harness.controller.stop();
});

test("pending hydrate shell switch keeps PLUS current card until target is reached", async () => {
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    pending: async () => ({
      pending: true,
      count: 1,
      kind: "switch",
      productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
      fromEntitlement: "plus",
      startedAt: now - 1_000,
    }),
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.operation?.kind, "switch");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.targetPlan, "quarterly");
  assert.equal(await harness.controller.purchase("quarterly"), null);
  harness.store.apply(
    activeStatus({ tier: "quarterly", productId: MEMBERSHIP_PRODUCT_IDS.quarterly }),
    harness.clock.value,
  );
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  harness.controller.stop();
});

test("verified purchase starts immediate GET poll and turns PLUS before POST resolves (D49)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let resolveSubmit: ((status: MembershipStatus) => void) | undefined;
  let getCalls = 0;
  const harness = makeHarness({
    status: async () => {
      getCalls += 1;
      // Initial GET + preflight probe GET + pre-GET see FREE; the immediate
      // confirmation GET after verification sees active.
      if (getCalls <= 3) {
        return freeStatus();
      }
      return activeStatus({ tier: "annual" });
    },
    submit: () =>
      new Promise<MembershipStatus>((resolve) => {
        resolveSubmit = resolve;
      }),
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  const pending = harness.controller.purchase("annual");
  // Wait through token + StoreKit purchase + onVerified, while POST hangs.
  await flush();
  await flush();
  assert.equal(harness.calls.purchase.length, 1);
  assert.equal(harness.calls.submit.length, 1, "POST started in parallel");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.kind, "purchase");
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(
    getCalls,
    4,
    "initial GET + probe GET + pre-GET + immediate confirmation GET",
  );
  assert.equal(
    membershipTopState(harness.store, harness.clock.value),
    "PLUS",
    "GET active switches to PLUS without waiting for POST",
  );
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.banner, "welcome");
  resolveSubmit?.(activeStatus());
  await pending;
  assert.equal(harness.calls.submit.length, 1);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("POST 503 + GET inactive stays CONFIRMING with retryAfterMs; GET active completes PLUS", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let getCalls = 0;
  const harness = makeHarness({
    status: async () => {
      getCalls += 1;
      return freeStatus();
    },
    submit: async () => {
      throw { code: "APPSTORE_UNAVAILABLE", retryAfterMs: 60_000 };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.purchase("annual");
  assert.equal(outcome?.result, "purchased");
  if (outcome?.result === "purchased") {
    assert.equal(outcome.pendingConfirmation, true);
    assert.equal(outcome.retryAfterMs, 60_000);
  }
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PROCESSING");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.retryAfterMs, 60_000);
  assert.equal(harness.store.retryDelayMs(), 0, "quick poll does not touch normal backoff");
  assert.equal(getCalls >= 2, true);
  // ASSN/GET active arrives while POST remains pending.
  harness.store.apply(activeStatus(), harness.clock.value);
  await flush();
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.operation, null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("POST permanent conflict blocks with sticky neutral conflict, clears operation and stays FREE", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let current = freeStatus();
  const harness = makeHarness({
    status: async () => current,
    submit: async () => {
      throw { code: "MEMBERSHIP_CONFLICT" };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.purchase("annual");
  assert.equal(outcome, null);
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.error, null, "no legacy errorConflict banner");
  assert.equal(harness.store.notice, null);
  assert.equal(harness.store.banner, null);
  assert.equal(
    membershipTopState(harness.store, harness.clock.value),
    "FREE",
  );
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "BLOCKED",
  );
  assert.equal(harness.store.purchaseConflict?.detectedVia, "purchase");
  assert.equal(harness.store.purchaseConflict?.confirmed, false);
  assert.equal(harness.store.ownershipConflict?.detectedVia, "purchase");
  assert.equal(harness.store.ownershipConflict?.confirmed, false);
  assert.equal(harness.store.ownershipConflict?.kind, null);
  assert.equal(harness.store.conflictHint?.kind, "purchase");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("pre-GET failure fails closed: no StoreKit purchase and purchase stays blocked until GET succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let failGet = false;
  let current = freeStatus();
  const harness = makeHarness({
    status: async () => {
      if (failGet) {
        throw { code: "NETWORK" };
      }
      return current;
    },
  });
  await harness.controller.refreshNow();
  await flush();
  failGet = true;
  const outcome = await harness.controller.purchase("annual");
  assert.equal(outcome, null);
  assert.equal(harness.calls.purchase.length, 0, "StoreKit never called");
  assert.equal(harness.calls.token, 0);
  assert.equal(harness.store.purchaseBlocked, true);
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.error?.code, "NETWORK");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  failGet = false;
  await harness.controller.refreshNow();
  assert.equal(harness.store.purchaseBlocked, false);
  assert.equal(harness.store.error, null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("pre-GET timeout fails closed without ordering", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let hold = false;
  let release: ((status: MembershipStatus) => void) | undefined;
  const harness = makeHarness({
    status: () =>
      hold
        ? new Promise<MembershipStatus>((resolve) => {
            release = resolve;
          })
        : Promise.resolve(freeStatus()),
  });
  await harness.controller.refreshNow();
  await flush();
  hold = true;
  const pending = harness.controller.purchase("quarterly");
  await flush();
  t.mock.timers.tick(MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS);
  const outcome = await pending;
  assert.equal(outcome, null);
  assert.equal(harness.calls.purchase.length, 0);
  assert.equal(harness.store.purchaseBlocked, true);
  release?.(freeStatus());
  await flush();
  harness.controller.stop();
  t.mock.timers.reset();
});

test("plus switch failure keeps original PLUS and never downgrades to FREE", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let current = activeStatus({ tier: "annual" });
  const harness = makeHarness({
    status: async () => current,
    adapter: {
      purchase: async () => {
        throw { code: "PURCHASE_FAILED" };
      },
    },
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  const outcome = await harness.controller.purchase("quarterly");
  assert.equal(outcome, null);
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.getSnapshot()?.status.tier, "annual");
  assert.equal(harness.store.banner, null);
  assert.equal(harness.store.notice, null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("purchase cancel is silent and pending approval persists until dismissed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let current = freeStatus();
  const cancel = makeHarness({
    status: async () => current,
    adapter: { purchase: async () => ({ result: "cancelled" }) },
  });
  await cancel.controller.refreshNow();
  await flush();
  const outcome = await cancel.controller.purchase("annual");
  assert.deepEqual(outcome, { result: "cancelled" });
  assert.equal(cancel.calls.submit.length, 0);
  assert.equal(cancel.store.error, null);
  assert.equal(cancel.store.operation, null);
  assert.equal(membershipTopState(cancel.store, cancel.clock.value), "FREE");
  cancel.controller.stop();

  const approval = makeHarness({
    status: async () => current,
    adapter: { purchase: async () => ({ result: "pending" }) },
  });
  await approval.controller.refreshNow();
  await flush();
  await approval.controller.purchase("annual");
  assert.equal(
    membershipTopState(approval.store, approval.clock.value),
    "PROCESSING",
  );
  assert.equal(approval.store.operation?.phase, "AWAITING_APPROVAL");
  assert.equal(approval.store.operation?.origin, "local");
  assert.ok(
    readAwaitingApproval(approval.storage as MembershipStorage, "kl1accounta", now),
  );
  approval.controller.dismissAwaitingApproval();
  assert.equal(approval.store.operation, null);
  assert.equal(approval.store.notice, "awaitingNotApproved");
  assert.equal(
    readAwaitingApproval(approval.storage as MembershipStorage, "kl1accounta", now),
    null,
  );
  approval.controller.stop();
  t.mock.timers.reset();
});

test("same-plan, pending-target, unmanaged source and double-click guards never reach StoreKit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const active = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
  });
  await active.controller.refreshNow();
  await flush();
  assert.equal(await active.controller.purchase("annual"), null);
  assert.equal(active.calls.purchase.length, 0);
  active.controller.stop();

  const pendingTarget = makeHarness({
    status: async () =>
      activeStatus({ tier: "annual", pendingProductId: MEMBERSHIP_PRODUCT_IDS.quarterly }),
  });
  await pendingTarget.controller.refreshNow();
  await flush();
  assert.equal(await pendingTarget.controller.purchase("quarterly"), null);
  assert.equal(pendingTarget.calls.purchase.length, 0);
  pendingTarget.controller.stop();

  for (const source of ["web", "manual", "google_play", "android"]) {
    const unmanaged = makeHarness({
      status: async () => activeStatus({ source }),
    });
    await unmanaged.controller.refreshNow();
    await flush();
    assert.equal(await unmanaged.controller.purchase("quarterly"), null);
    assert.equal(unmanaged.calls.purchase.length, 0);
    unmanaged.controller.stop();

    assert.equal(
      membershipStoreKitManaged(
        activeStatus({ source }),
        now,
        { annual: { id: MEMBERSHIP_PRODUCT_IDS.annual }, quarterly: { id: MEMBERSHIP_PRODUCT_IDS.quarterly } },
      ),
      false,
    );
  }
  const missingProductId = makeHarness({
    status: async () => activeStatus({ productId: undefined }),
  });
  await missingProductId.controller.refreshNow();
  await flush();
  assert.equal(await missingProductId.controller.purchase("quarterly"), null);
  assert.equal(missingProductId.calls.purchase.length, 0);
  missingProductId.controller.stop();
  assert.equal(
    membershipStoreKitManaged(activeStatus({ tier: "" }), now, undefined),
    false,
  );
  assert.equal(
    membershipStoreKitManaged(activeStatus(), now, {
      annual: { id: MEMBERSHIP_PRODUCT_IDS.annual },
      quarterly: { id: MEMBERSHIP_PRODUCT_IDS.quarterly },
    }),
    true,
  );
  t.mock.timers.reset();
});

test("switch POST success with old active stays CONFIRMING without local pending; target clears it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let current = activeStatus({ tier: "annual" });
  const harness = makeHarness({
    status: async () => current,
    submit: async () => activeStatus({ tier: "annual" }),
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.purchase("quarterly");
  assert.equal(outcome?.result, "purchased");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.kind, "switch");
  assert.equal(harness.store.operation?.targetPlan, "quarterly");
  assert.equal(harness.store.operation?.confirmingAt, now);
  assert.equal(harness.controller.isPolling(), true);
  assert.equal(harness.store.banner, null, "no success banner for plan change");
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
    "no local pendingPlanChange marker is written",
  );
  current = activeStatus({ tier: "quarterly", productId: MEMBERSHIP_PRODUCT_IDS.quarterly });
  harness.store.apply(current, harness.clock.value);
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.banner, null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("unconfirmed switch times out on a real 60s timer, settles to authoritative PLUS and allows retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.timers.setTime(now);
  const current = activeStatus({ tier: "annual" });
  const harness = makeHarness({
    status: async () => current,
    submit: async () => activeStatus({ tier: "annual" }),
    now: () => Date.now(),
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.purchase("quarterly");
  assert.equal(outcome?.result, "purchased");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.confirmingAt, now);

  t.mock.timers.tick(MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS - 1);
  await flush();
  await flush();
  assert.equal(
    harness.store.operation?.phase,
    "CONFIRMING",
    "old PLUS remains confirming until the real 60s deadline",
  );
  assert.equal(
    harness.store.operation?.confirmingAt,
    now,
    "quick polls never reset the first confirmingAt",
  );
  assert.equal(harness.controller.isPolling(), true);

  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.getSnapshot()?.status.tier, "annual");
  assert.equal(membershipTopState(harness.store, Date.now()), "PLUS");
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
    "timeout never fabricates a local pending marker",
  );

  const retry = await harness.controller.purchase("quarterly");
  assert.equal(retry?.result, "purchased");
  assert.equal(harness.calls.purchase.length, 2);
  assert.notEqual(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), true);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("Ask-to-Buy switch approval starts the 60s timeout from confirmingAt, not old startedAt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.timers.setTime(now);
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    adapter: {
      purchase: async () => ({ result: "pending" }),
    },
    now: () => Date.now(),
  });
  await harness.controller.refreshNow();
  await flush();
  await harness.controller.purchase("quarterly");
  assert.equal(harness.store.operation?.phase, "AWAITING_APPROVAL");
  assert.equal(harness.store.operation?.kind, "switch");
  assert.equal(harness.store.operation?.startedAt, now);
  // Ask-to-Buy waits longer than the confirmation timeout before approval.
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(harness.store.operation?.phase, "AWAITING_APPROVAL");

  harness.controller.handleDrainOutcome({
    submitted: 1,
    pendingConfirmation: true,
    status: null,
  });
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(
    harness.store.operation?.confirmingAt,
    now + 120_000,
    "approval enters CONFIRMING at the approval time",
  );
  assert.equal(
    harness.store.error?.code,
    undefined,
    "old startedAt must not settle immediately",
  );
  assert.equal(
    harness.store.operation?.confirmingAt,
    now + 120_000,
    "post-approval reconcile does not reset confirmingAt",
  );

  t.mock.timers.tick(MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS - 1);
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("Ask-to-Buy approval with submitted old PLUS starts timeout from confirmingAt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.timers.setTime(now);
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    adapter: {
      purchase: async () => ({ result: "pending" }),
    },
    now: () => Date.now(),
  });
  await harness.controller.refreshNow();
  await flush();
  await harness.controller.purchase("quarterly");
  assert.equal(harness.store.operation?.phase, "AWAITING_APPROVAL");
  t.mock.timers.tick(120_000);
  await flush();

  harness.controller.handleDrainOutcome({
    submitted: 1,
    pendingConfirmation: false,
    status: activeStatus({ tier: "annual" }),
  });
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.confirmingAt, now + 120_000);
  assert.equal(
    harness.store.error?.code,
    undefined,
    "old PLUS submitted after approval does not settle immediately",
  );
  t.mock.timers.tick(MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS - 1);
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("shell switch hydrated on a non-active snapshot records confirmingAt and times out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.timers.setTime(now);
  const summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
    startedAt: now - 120_000,
  };
  const harness = makeHarness({
    status: async () => freeStatus(),
    pending: async () => summary,
    now: () => Date.now(),
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.kind, "switch");
  assert.equal(
    harness.store.operation?.confirmingAt,
    now,
    "non-active shell hydration starts a fresh confirmingAt window",
  );
  t.mock.timers.tick(MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS - 1);
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");
  assert.equal(membershipTopState(harness.store, Date.now()), "FREE");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("switch confirming still times out on the 60s timer when PLUS becomes inactive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.timers.setTime(now);
  let current = activeStatus({ tier: "annual" });
  const harness = makeHarness({
    status: async () => current,
    submit: async () => activeStatus({ tier: "annual" }),
    now: () => Date.now(),
  });
  await harness.controller.refreshNow();
  await flush();
  await harness.controller.purchase("quarterly");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");

  current = freeStatus();
  harness.store.apply(current, Date.now());
  await flush();
  assert.equal(membershipTopState(harness.store, Date.now()), "PROCESSING");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");

  t.mock.timers.tick(MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS - 1);
  await flush();
  await flush();
  assert.equal(
    harness.store.operation?.phase,
    "CONFIRMING",
    "non-active snapshot does not skip or prematurely settle the timeout",
  );
  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(membershipTopState(harness.store, Date.now()), "FREE");
  const retry = await harness.controller.purchase("quarterly");
  assert.equal(retry?.result, "purchased");
  assert.equal(harness.calls.purchase.length, 2, "retry is not blocked after timeout");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("timed-out shell pending summary stays settled until summary changes or retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.timers.setTime(now);
  let summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
    startedAt: now - 1_000,
  };
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    pending: async () => summary,
    now: () => Date.now(),
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.origin, "shell");

  t.mock.timers.tick(MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");
  // Subsequent refresh/reconcile with the same pending summary stays settled.
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");

  // Same summary via handlePendingEvent also stays settled (no new 60s window).
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  const afterSameEvent = (
    harness.store as unknown as {
      operation: { phase?: string; origin?: string } | null;
    }
  ).operation;
  assert.equal(afterSameEvent, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "PURCHASE_FAILED");

  // A changed summary key can hydrate a fresh confirmation window.
  summary = { ...summary, startedAt: now + 1 };
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  const rehydrated = (
    harness.store as unknown as {
      operation: { phase?: string; origin?: string } | null;
    }
  ).operation;
  assert.equal(rehydrated?.phase, "CONFIRMING");
  assert.equal(rehydrated?.origin, "shell");
  assert.equal(harness.controller.isPolling(), true);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("switch confirming at 59_999/60_000/60_001ms completes on target tier without timeout error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const offsets = [
    MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS - 1,
    MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS,
    MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS + 1,
  ];
  for (const [index, offset] of offsets.entries()) {
    const base = now + index * 200_000;
    t.mock.timers.setTime(base);
    let current = activeStatus({ tier: "annual" });
    const harness = makeHarness({
      status: async () => current,
      submit: async () => activeStatus({ tier: "annual" }),
      now: () => Date.now(),
    });
    await harness.controller.refreshNow();
    await flush();
    await harness.controller.purchase("quarterly");
    assert.equal(harness.store.operation?.phase, "CONFIRMING");
    t.mock.timers.setTime(base + offset);
    current = activeStatus({
      tier: "quarterly",
      productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    });
    harness.store.apply(current, Date.now());
    await flush();
    await flush();
    assert.equal(harness.store.operation, null, `offset ${offset}`);
    assert.equal(harness.controller.isPolling(), false, `offset ${offset}`);
    assert.equal(harness.store.error?.code, undefined, `offset ${offset}`);
    assert.equal(harness.store.getSnapshot()?.status.tier, "quarterly");
    assert.equal(membershipTopState(harness.store, Date.now()), "PLUS");
    t.mock.timers.tick(0);
    await flush();
    await flush();
    assert.equal(
      harness.store.error?.code,
      undefined,
      `offset ${offset} stale timer must not set failure`,
    );
    harness.controller.stop();
  }
  t.mock.timers.reset();
});

test("switch confirming at 59_999/60_000/60_001ms completes on server pending without error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const offsets = [
    MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS - 1,
    MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS,
    MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS + 1,
  ];
  for (const [index, offset] of offsets.entries()) {
    const base = now + index * 200_000;
    t.mock.timers.setTime(base);
    let current = activeStatus({ tier: "annual" });
    const harness = makeHarness({
      status: async () => current,
      submit: async () => activeStatus({ tier: "annual" }),
      now: () => Date.now(),
    });
    await harness.controller.refreshNow();
    await flush();
    await harness.controller.purchase("quarterly");
    assert.equal(harness.store.operation?.phase, "CONFIRMING");
    t.mock.timers.setTime(base + offset);
    current = activeStatus({
      tier: "annual",
      pendingProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    });
    harness.store.apply(current, Date.now());
    await flush();
    await flush();
    assert.equal(harness.store.operation, null, `offset ${offset}`);
    assert.equal(harness.controller.isPolling(), false, `offset ${offset}`);
    assert.equal(harness.store.error?.code, undefined, `offset ${offset}`);
    assert.equal(
      harness.store.getSnapshot()?.status.pendingProductId,
      MEMBERSHIP_PRODUCT_IDS.quarterly,
    );
    assert.equal(membershipTopState(harness.store, Date.now()), "PLUS");
    t.mock.timers.tick(0);
    await flush();
    await flush();
    assert.equal(
      harness.store.error?.code,
      undefined,
      `offset ${offset} stale timer must not set failure`,
    );
    harness.controller.stop();
  }
  t.mock.timers.reset();
});

test("refresh started at 47s resolving after 60s with target or pending clears timeout error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  for (const [index, outcomeKind] of (["target", "pending"] as const).entries()) {
    const base = now + index * 300_000;
    t.mock.timers.setTime(base);
    let deferredEnabled = false;
    let resolveDeferred: ((status: MembershipStatus) => void) | undefined;
    const deferred = new Promise<MembershipStatus>((resolve) => {
      resolveDeferred = resolve;
    });
    const harness = makeHarness({
      status: async () =>
        deferredEnabled ? deferred : activeStatus({ tier: "annual" }),
      submit: async () => activeStatus({ tier: "annual" }),
      now: () => Date.now(),
    });
    await harness.controller.refreshNow();
    await flush();
    await harness.controller.purchase("quarterly");
    assert.equal(harness.store.operation?.phase, "CONFIRMING");
    t.mock.timers.tick(47_000);
    await flush();
    await flush();
    deferredEnabled = true;
    const refresh = harness.controller.refreshNow();
    t.mock.timers.tick(13_000);
    await flush();
    await flush();
    assert.equal(harness.store.operation, null);
    assert.equal(harness.store.error?.code, "PURCHASE_FAILED");

    t.mock.timers.setTime(base + MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS + 1);
    resolveDeferred?.(
      outcomeKind === "target"
        ? activeStatus({
            tier: "quarterly",
            productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
          })
        : activeStatus({
            tier: "annual",
            pendingProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
          }),
    );
    await refresh;
    await flush();
    await flush();
    assert.equal(harness.store.error?.code, undefined, outcomeKind);
    assert.equal(harness.store.operation, null, outcomeKind);
    assert.equal(harness.controller.isPolling(), false, outcomeKind);
    assert.equal(membershipTopState(harness.store, Date.now()), "PLUS");
    if (outcomeKind === "pending") {
      assert.equal(
        harness.store.getSnapshot()?.status.pendingProductId,
        MEMBERSHIP_PRODUCT_IDS.quarterly,
      );
    } else {
      assert.equal(harness.store.getSnapshot()?.status.tier, "quarterly");
    }
    harness.controller.stop();
  }
  t.mock.timers.reset();
});

test("user retry after shell pending timeout starts a local switch despite same summary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.timers.setTime(now);
  const summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
    startedAt: now - 1_000,
  };
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    submit: async () => activeStatus({ tier: "annual" }),
    pending: async () => summary,
    now: () => Date.now(),
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  t.mock.timers.tick(MEMBERSHIP_SWITCH_CONFIRM_TIMEOUT_MS);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);

  const retry = await harness.controller.purchase("quarterly");
  assert.equal(retry?.result, "purchased");
  assert.equal(harness.calls.purchase.length, 1);
  const retried = (
    harness.store as unknown as {
      operation: {
        origin?: string;
        phase?: string;
        confirmingAt?: number;
      } | null;
    }
  ).operation;
  assert.equal(retried?.origin, "local");
  assert.equal(retried?.phase, "CONFIRMING");
  assert.equal(retried?.confirmingAt, now + 60_000);
  assert.equal(harness.controller.isPolling(), true);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("switch POST success with server pendingProductId completes without local marker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const initial = activeStatus({ tier: "annual" });
  const pendingStatus = activeStatus({
    tier: "annual",
    pendingProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
  });
  const harness = makeHarness({
    status: async () => initial,
    submit: async () => pendingStatus,
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.purchase("quarterly");
  assert.equal(outcome?.result, "purchased");
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.banner, null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("restore cancel is silent; empty restore reconciles GET for none or active", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let current = freeStatus();
  const cancel = makeHarness({
    status: async () => current,
    adapter: {
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: [],
        cancelled: true,
      }),
    },
  });
  await cancel.controller.refreshNow();
  await flush();
  const cancelled = await cancel.controller.restore();
  assert.equal(cancelled?.cancelled, true);
  assert.equal(cancel.calls.submit.length, 0);
  assert.equal(cancel.store.error, null);
  assert.equal(cancel.store.notice, null);
  assert.equal(cancel.store.operation, null);
  assert.equal(membershipTopState(cancel.store, cancel.clock.value), "FREE");
  cancel.controller.stop();

  const none = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    },
  });
  await none.controller.refreshNow();
  await flush();
  const noPurchases = await none.controller.restore();
  assert.equal(noPurchases?.submitted, 0);
  assert.equal(none.calls.submit.length, 0);
  assert.equal(none.store.notice, "restoreNone");
  assert.equal(
    membershipNoticeText(none.store.notice, MEMBERSHIP_STRINGS.en),
    MEMBERSHIP_STRINGS.en.restoreNone,
  );
  assert.equal(
    membershipNoticeText(none.store.notice, MEMBERSHIP_STRINGS["zh-Hans"]),
    MEMBERSHIP_STRINGS["zh-Hans"].restoreNone,
  );
  assert.equal(none.store.error, null);
  assert.equal(membershipTopState(none.store, none.clock.value), "FREE");
  none.controller.stop();

  let getCount = 0;
  const activeAlready = makeHarness({
    status: async () => {
      getCount += 1;
      // Initial GET + preflight probe GET see FREE; the empty restore's
      // reconcile GET sees active.
      return getCount <= 2 ? freeStatus() : activeStatus();
    },
    adapter: {
      restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    },
  });
  await activeAlready.controller.refreshNow();
  await flush();
  await activeAlready.controller.restore();
  await flush();
  assert.equal(
    membershipTopState(activeAlready.store, activeAlready.clock.value),
    "PLUS",
  );
  assert.equal(activeAlready.store.banner, "active");
  assert.equal(activeAlready.store.notice, null);
  activeAlready.controller.stop();
  t.mock.timers.reset();
});

test("restore success and 503 confirmation poll then turn PLUS", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let current = freeStatus();
  const success = makeHarness({
    status: async () => current,
    adapter: {
      restore: async () => ({ transactionIds: [], originalTransactionIds: ["orig-1"] }),
    },
    submit: async () => activeStatus(),
  });
  await success.controller.refreshNow();
  await flush();
  const outcome = await success.controller.restore();
  assert.equal(outcome?.submitted, 1);
  assert.equal(
    membershipTopState(success.store, success.clock.value),
    "PLUS",
  );
  assert.equal(success.store.banner, "restored");
  assert.equal(success.store.operation, null);
  success.controller.stop();

  const pending = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => ({ transactionIds: [], originalTransactionIds: ["orig-1"] }),
    },
    submit: async () => {
      throw { code: "NETWORK", retryAfterMs: 60_000 };
    },
  });
  await pending.controller.refreshNow();
  await flush();
  const staged = await pending.controller.restore();
  assert.equal(staged?.pendingConfirmation, true);
  assert.equal(pending.store.operation?.phase, "CONFIRMING");
  assert.equal(pending.store.operation?.kind, "restore");
  assert.equal(pending.store.operation?.retryAfterMs, 60_000);
  assert.equal(
    membershipTopState(pending.store, pending.clock.value),
    "PROCESSING",
  );
  pending.store.apply(activeStatus(), pending.clock.value);
  await flush();
  assert.equal(membershipTopState(pending.store, pending.clock.value), "PLUS");
  assert.equal(pending.store.banner, "restored");
  assert.equal(pending.store.operation, null);
  pending.controller.stop();
  t.mock.timers.reset();
});

test("switching account clears store operation and old address markers, not storage for new account", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const harness = makeHarness({
    status: async () => freeStatus(),
  });
  await harness.controller.refreshNow();
  await flush();
  harness.storage.setItem(
    "keel.membership.pendingPlanChange:kl1accounta",
    JSON.stringify({ targetTier: "quarterly", requestedAt: now }),
  );
  writeAwaitingApproval(harness.storage, "kl1accounta", {
    fromEntitlement: "free",
    startedAt: now,
  });
  harness.controller.syncSession({ loggedIn: true, address: "kl1accountb" });
  await flush();
  assert.equal(harness.store.address, "kl1accountb");
  assert.equal(harness.store.getSnapshot(), null);
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  assert.equal(readAwaitingApproval(harness.storage, "kl1accounta", now), null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("legacy pendingPlanChange storage is cleared, address-scoped and never blocks purchases", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const storage = memoryStorage();
  storage.setItem(
    "keel.membership.pendingPlanChange:kl1a",
    JSON.stringify({ targetTier: "quarterly", requestedAt: now }),
  );
  storage.setItem(
    "keel.membership.pendingPlanChange:kl1b",
    JSON.stringify({ targetTier: "annual", requestedAt: now }),
  );
  clearPendingPlanChange(storage, "kl1a");
  assert.equal(storage.getItem("keel.membership.pendingPlanChange:kl1a"), null);
  assert.notEqual(storage.getItem("keel.membership.pendingPlanChange:kl1b"), null);

  storage.setItem(
    "keel.membership.pendingPlanChange:kl1accounta",
    JSON.stringify({
      targetTier: "quarterly",
      targetProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
      requestedAt: now - HOUR,
    }),
  );
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    submit: async () => activeStatus({ tier: "annual" }),
    storage,
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(
    storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
    "legacy marker is cleared on session/reconcile",
  );
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.operation, null);
  const outcome = await harness.controller.purchase("quarterly");
  assert.equal(outcome?.result, "purchased");
  assert.equal(harness.calls.purchase.length, 1, "legacy marker never blocks retry");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("pending plan change copy and hint cover both directions in en and zh", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  const dateEn = formatMembershipDateLocal(now, en, "Asia/Shanghai");
  const dateZh = formatMembershipDateLocal(now, zh, "Asia/Shanghai");
  assert.equal(
    en.pendingPlanChangeHint,
    "No further action needed — applies automatically when the current term ends.",
  );
  assert.equal(
    zh.pendingPlanChangeHint,
    "无需再次操作，到期后自动生效。",
  );
  assert.equal(
    "pendingPlanChangeButton" in en,
    false,
    "retired pending button copy is removed",
  );
  assert.equal(
    "pendingPlanChangeButton" in zh,
    false,
    "retired pending button copy is removed",
  );
  assert.equal(
    en.pendingPlanChangeText("Annual", dateEn, "Quarterly"),
    `After the current Annual term ends (${dateEn}), your plan switches to Quarterly. Annual access stays active until then; manage or cancel in the App Store.`,
  );
  assert.equal(
    zh.pendingPlanChangeText("年度订阅", dateZh, "季度订阅"),
    `当前年度订阅到期后（${dateZh}）将切换为季度订阅。期间保持年度权益；如需更改或取消，请在 App Store 中管理。`,
  );
  assert.equal(
    zh.pendingPlanChangeText("季度订阅", dateZh, "年度订阅"),
    `当前季度订阅到期后（${dateZh}）将切换为年度订阅。期间保持季度权益；如需更改或取消，请在 App Store 中管理。`,
  );
  assert.equal(
    en.pendingPlanChangeText("Quarterly", dateEn, "Annual"),
    `After the current Quarterly term ends (${dateEn}), your plan switches to Annual. Quarterly access stays active until then; manage or cancel in the App Store.`,
  );
});

test("membership date/time and relative duration follow localized formats and carry rules", () => {
  const until = Date.parse("2026-12-20T11:03:05Z");
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(
    formatMembershipDateLocal(until, zh, "Asia/Shanghai"),
    "2026年12月20日 19:03",
  );
  assert.equal(
    formatMembershipDateLocal(until, en, "Asia/Shanghai"),
    "Dec 20, 2026, 7:03 PM",
  );
  assert.equal(
    formatMembershipDateLocal(until, en, "UTC"),
    "Dec 20, 2026, 11:03 AM",
  );
  assert.equal(
    formatMembershipDateLocal(until, en, "Asia/Kolkata"),
    "Dec 20, 2026, 4:33 PM",
  );
  // DST: New York is UTC-5 in December and UTC-4 in July.
  assert.equal(
    formatMembershipDateLocal(until, en, "America/New_York"),
    "Dec 20, 2026, 6:03 AM",
  );
  const summer = Date.parse("2026-07-20T11:03:05Z");
  assert.equal(
    formatMembershipDateLocal(summer, en, "America/New_York"),
    "Jul 20, 2026, 7:03 AM",
  );
  // Root/account rows use the same localized format with an explicit locale.
  assert.equal(
    formatMembershipDate(until, "en", "Asia/Shanghai"),
    "Dec 20, 2026, 7:03 PM",
  );
  // Invalid/missing time zones fall back to the device local zone; non-positive
  // or non-finite inputs format as an empty string.
  assert.equal(
    formatMembershipDateTime(until, { locale: "en", timeZone: "Invalid/Zone" }),
    formatMembershipDateTime(until, { locale: "en" }),
  );
  assert.equal(formatMembershipDateTime(0, { locale: "en" }), "");
  assert.equal(formatMembershipDateTime(-1, { locale: "zh-Hans" }), "");
  assert.equal(formatMembershipDateTime(Number.NaN, { locale: "en" }), "");

  assert.equal(formatMembershipRemaining(0, en), "");
  assert.equal(formatMembershipRemaining(-1, en), "");
  assert.equal(formatMembershipRemaining(30_000, en), "1 min left");
  assert.equal(formatMembershipRemaining(30_000, zh), "还剩 1 分钟");
  assert.equal(formatMembershipRemaining(59 * 60_000, en), "59 min left");
  assert.equal(
    formatMembershipRemaining(59 * 60_000 + 59_000, en),
    "1 hr left",
    "59m59s carries to 1 hr, never 60 min",
  );
  assert.equal(formatMembershipRemaining(HOUR, en), "1 hr left");
  assert.equal(
    formatMembershipRemaining(HOUR + 60_000, en),
    "1 hr 1 min left",
  );
  assert.equal(
    formatMembershipRemaining(23 * HOUR + 59 * 60_000, en),
    "23 hr 59 min left",
  );
  assert.equal(formatMembershipRemaining(1_440 * 60_000, en), "1 day left");
  assert.equal(formatMembershipRemaining(DAY, en), "1 day left");
  assert.equal(
    formatMembershipRemaining(DAY + HOUR, en),
    "1 day 1 hr left",
  );
  assert.equal(formatMembershipRemaining(DAY + HOUR, zh), "还剩 1 天 1 小时");
  assert.equal(formatMembershipRemaining(2 * DAY, en), "2 days left");
  assert.equal(formatMembershipRemaining(365 * DAY, zh), "还剩 365 天");
});

test("request sequence lets POST win over an older in-flight GET", async () => {
  const store = createMembershipStore();
  let resolveOldGet: ((status: MembershipStatus) => void) | undefined;
  const oldCore = {
    membershipStatus: () =>
      new Promise<MembershipStatus>((resolve) => {
        resolveOldGet = resolve;
      }),
  };
  const oldRead = refreshMembership(store, oldCore, now);
  const postSeq = store.nextRequestSeq();
  store.apply(
    activeStatus({ until: now + 10 * DAY, tier: "annual" }),
    now,
    postSeq,
  );
  resolveOldGet?.(freeStatus());
  await oldRead;
  assert.equal(store.getSnapshot()?.status.until, now + 10 * DAY);
  assert.equal(store.getSnapshot()?.status.active, true);

  // A newer GET after the POST can still update the snapshot.
  const seq = store.nextRequestSeq();
  store.apply(activeStatus({ until: now + 20 * DAY }), now, seq);
  assert.equal(store.getSnapshot()?.status.until, now + 20 * DAY);
});

test("quick poll failures are independent from normal refresh backoff and shared-单飞", async () => {
  const store = createMembershipStore();
  let calls = 0;
  const offline = {
    membershipStatus: async () => {
      calls += 1;
      throw new Error("offline");
    },
  };
  const poll = await pollMembershipStatus(store, offline, now);
  assert.equal(poll.failed, true);
  assert.equal(store.retryDelayMs(), 0, "quick poll failure leaves normal backoff alone");

  const both = createMembershipStore();
  let inFlight = 0;
  let release: ((status: MembershipStatus) => void) | undefined;
  const shared = {
    membershipStatus: () => {
      inFlight += 1;
      return new Promise<MembershipStatus>((resolve) => {
        release = resolve;
      });
    },
  };
  const normal = refreshMembership(both, shared, now);
  const quick = pollMembershipStatus(both, shared, now);
  assert.equal(inFlight, 1, "normal refresh and quick poll share one GET");
  release?.(activeStatus());
  await Promise.all([normal, quick]);
  assert.equal(inFlight, 1);
  assert.equal(both.getSnapshot()?.status.active, true);

  await refreshMembership(both, offline, now);
  assert.equal(both.retryDelayMs(), 30_000);
  assert.equal(both.getSnapshot()?.status.active, true, "cached answer kept on failure");
});

test("cold-start GET shows the neutral ended notice for expired and revoked rows only", async () => {
  const expired = makeHarness({
    status: async () => ({
      active: false,
      until: now - HOUR,
      tier: "quarterly",
      source: "ios",
    }),
  });
  await expired.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(expired.store, expired.clock.value), "FREE");
  assert.equal(expired.store.notice, "membershipEnded");
  assert.equal(expired.store.banner, null);
  expired.controller.stop();

  const revoked = makeHarness({
    status: async () => ({ active: false, until: 0, tier: "", source: "ios" }),
  });
  await revoked.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(revoked.store, revoked.clock.value), "FREE");
  assert.equal(revoked.store.notice, "membershipEnded");
  assert.equal(revoked.store.banner, null);
  revoked.controller.stop();

  const never = makeHarness({
    status: async () => freeStatus(),
  });
  await never.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(never.store, never.clock.value), "FREE");
  assert.equal(never.store.notice, null);
  never.controller.stop();
});

test("runtime expiry tick flips PLUS to FREE with the notice; failed refresh keeps cached PLUS", async () => {
  let current = activeStatus({ until: now + HOUR });
  let fail = false;
  const harness = makeHarness({
    status: async () => {
      if (fail) {
        throw new Error("offline");
      }
      return current;
    },
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.notice, null);

  fail = true;
  await harness.controller.refreshNow();
  await flush();
  assert.equal(
    membershipTopState(harness.store, harness.clock.value),
    "PLUS",
    "cached PLUS survives a failed refresh",
  );
  assert.equal(harness.store.notice, null);

  harness.clock.value += HOUR;
  assert.equal(harness.store.expireIfDue(harness.clock.value), true);
  assert.equal(
    membershipTopState(harness.store, harness.clock.value),
    "FREE",
  );
  assert.equal(harness.store.notice, "membershipEnded");
  assert.equal(harness.store.banner, null);
  harness.controller.stop();
});

test("POLISH: operation overlays preserve two-layer state and local expiry notice", () => {
  const store = createMembershipStore();
  store.switchAccount("kl1a");
  store.beginPendingHydration();
  store.completePendingHydration({ pending: false, count: 0 });
  store.apply(freeStatus(), now);
  assert.equal(membershipTopState(store, now), "FREE");
  store.setOperation({
    kind: "purchase",
    phase: "CONFIRMING",
    fromEntitlement: "free",
    startedAt: now,
  });
  assert.equal(membershipTopState(store, now), "PROCESSING");
  store.setOperation({
    kind: "switch",
    phase: "CONFIRMING",
    fromEntitlement: "plus",
    targetPlan: "quarterly",
    startedAt: now,
  });
  store.apply(activeStatus(), now);
  assert.equal(
    membershipTopState(store, now),
    "PLUS",
    "PLUS switch keeps PLUS as the top state",
  );
  store.clearOperation();
  const until = now + HOUR;
  store.apply(activeStatus({ until }), now);
  assert.equal(membershipTopState(store, until - 1), "PLUS");
  assert.equal(store.expireIfDue(until - 1), false);
  assert.equal(store.expireIfDue(until), true);
  assert.equal(membershipTopState(store, until), "FREE");
  assert.equal(store.notice, "membershipEnded");
  store.apply(activeStatus({ until: until + HOUR }), until);
  assert.equal(store.notice, null);
  // A FREE snapshot tick is a no-op and preserves notices/banner state.
  const free = createMembershipStore();
  free.switchAccount("kl1a");
  free.beginPendingHydration();
  free.completePendingHydration({ pending: false, count: 0 });
  free.apply(freeStatus(), now);
  free.setNotice("restoreNone");
  assert.equal(free.expireIfDue(now + 1), false);
  assert.equal(free.notice, "restoreNone");
  assert.equal(free.expireIfDue(until + 1), false);
});

test("flow purchase passes local context, fires onVerified before submit and preserves retryAfterMs", async () => {
  const events: string[] = [];
  let receivedContext: unknown;
  let receivedRequest: AppStoreVerifyRequest | undefined;
  const core = {
    membershipAppAccountToken: async () => ({ token: "token" }),
    membershipSubmitAppstore: async (
      request: AppStoreVerifyRequest,
      context?: unknown,
    ) => {
      events.push("submit");
      receivedRequest = request;
      receivedContext = context;
      return activeStatus();
    },
    membershipStatus: async () => activeStatus(),
  };
  const adapter: PurchaseAdapter = {
    products: async () => ALL_PRODUCTS,
    purchase: async () => {
      events.push("purchase");
      return { result: "purchased", transactionId: "tx-9", originalTransactionId: "orig-9" };
    },
    restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [],
  };
  const outcome = await purchaseMembershipPlan("annual", {
    core,
    platform: { purchases: adapter },
    products: { annual: product("custom.annual", "year", "$9.99") },
    nextRequestSeq: () => 7,
    events: {
      onVerified: () => events.push("verified"),
    },
  });
  assert.equal(outcome.result, "purchased");
  if (outcome.result === "purchased") {
    assert.equal(outcome.requestSeq, 7);
  }
  assert.deepEqual(events, ["purchase", "verified", "submit"]);
  assert.deepEqual(receivedRequest, { transactionId: "tx-9" });
  assert.deepEqual(receivedContext, {
    kind: "purchase",
    productId: "custom.annual",
    fromEntitlement: "free",
    origin: "manual",
  });

  const events2: Array<{ name: string; retry?: number | undefined }> = [];
  const retryOutcome = await purchaseMembershipPlan("annual", {
    core: {
      ...core,
      membershipSubmitAppstore: async () => {
        throw { code: "RATE_LIMITED", retryAfterMs: 12_000 };
      },
    },
    platform: { purchases: adapter },
    events: {
      onRetryable: (_error, detail) =>
        events2.push({ name: "retry", retry: detail.retryAfterMs }),
    },
  });
  assert.equal(retryOutcome.result, "purchased");
  if (retryOutcome.result === "purchased") {
    assert.equal(retryOutcome.pendingConfirmation, true);
    assert.equal(retryOutcome.retryAfterMs, 12_000);
  }
  assert.deepEqual(events2, [{ name: "retry", retry: 12_000 }]);
});

test("flow rejects same plan, same pending target, purchase failure and concurrent single-flight", async () => {
  const adapter: PurchaseAdapter = {
    products: async () => ALL_PRODUCTS,
    purchase: async () => ({ result: "cancelled" }),
    restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [],
  };
  const core = {
    membershipAppAccountToken: async () => ({ token: "token" }),
    membershipSubmitAppstore: async () => activeStatus(),
    membershipStatus: async () => activeStatus(),
  };
  const futureUntil = Date.now() + 30 * DAY;
  await assert.rejects(
    () =>
      purchaseMembershipPlan("annual", {
        core,
        platform: { purchases: adapter },
        currentStatus: activeStatus({
          tier: "annual",
          until: futureUntil,
        }),
      }),
    (error: unknown) => membershipErrorCode(error) === "SAME_PLAN",
  );
  await assert.rejects(
    () =>
      purchaseMembershipPlan("quarterly", {
        core,
        platform: { purchases: adapter },
        currentStatus: activeStatus({
          tier: "annual",
          until: futureUntil,
          pendingProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
        }),
      }),
    (error: unknown) => membershipErrorCode(error) === "PENDING_TARGET",
  );
  assert.equal(membershipRetryAfterMs({ retryAfterMs: 42 }), 42);
  const failing: PurchaseAdapter = {
    ...adapter,
    purchase: async () => {
      throw { code: "PURCHASE_FAILED" };
    },
  };
  await assert.rejects(
    () =>
      purchaseMembershipPlan("annual", {
        core,
        platform: { purchases: failing },
      }),
    (error: unknown) => membershipErrorCode(error) === "PURCHASE_FAILED",
  );

  let release: ((result: { result: "cancelled" }) => void) | undefined;
  const slow: PurchaseAdapter = {
    ...adapter,
    purchase: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  };
  const first = purchaseMembershipPlan("annual", {
    core,
    platform: { purchases: slow },
  });
  await assert.rejects(
    () =>
      purchaseMembershipPlan("annual", {
        core,
        platform: { purchases: slow },
      }),
    (error: unknown) => membershipErrorCode(error) === "IN_FLIGHT",
  );
  release?.({ result: "cancelled" });
  assert.deepEqual(await first, { result: "cancelled" });
});

test("flow restore cancel is explicit, empty restore does not call server, onVerified precedes submit", async () => {
  const events: string[] = [];
  const adapter = (restore: PurchaseAdapter["restore"]): PurchaseAdapter => ({
    products: async () => ALL_PRODUCTS,
    purchase: async () => ({ result: "cancelled" }),
    restore,
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [],
  });
  const core = {
    membershipAppAccountToken: async () => ({ token: "token" }),
    membershipSubmitAppstore: async () => {
      events.push("submit");
      return activeStatus();
    },
    membershipStatus: async () => {
      events.push("status");
      return activeStatus();
    },
  };
  const cancelled = await restoreMembershipPurchases({
    core,
    platform: {
      purchases: adapter(async () => ({
        transactionIds: [],
        originalTransactionIds: [],
        cancelled: true,
      })),
    },
  });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.submitted, 0);
  assert.equal(events.length, 0);

  const empty = await restoreMembershipPurchases({
    core,
    platform: {
      purchases: adapter(async () => ({ transactionIds: [], originalTransactionIds: [] })),
    },
  });
  assert.equal(empty.status, null);
  assert.equal(empty.cancelled, undefined);
  assert.equal(events.length, 0);

  const restored = await restoreMembershipPurchases({
    core,
    platform: {
      purchases: adapter(async () => ({
        transactionIds: [],
        originalTransactionIds: [" orig-1 ", "orig-1", "orig-2"],
      })),
    },
    events: {
      onVerified: () => events.push("verified"),
    },
  });
  assert.equal(restored.submitted, 2);
  assert.deepEqual(events, ["verified", "submit", "submit", "status"]);
});

test("membershipStoreKitManaged and error mapping expose expected public helpers", () => {
  assert.equal(
    membershipErrorStrings("PURCHASE_FAILED", "en"),
    MEMBERSHIP_STRINGS.en.purchaseFailed,
  );
  assert.equal(
    membershipErrorStrings("INVALID_INPUT", "zh-Hans"),
    MEMBERSHIP_STRINGS["zh-Hans"].errorValidation,
  );
  assert.equal(
    membershipErrorStrings("MEMBERSHIP_CONFLICT", "en"),
    MEMBERSHIP_STRINGS.en.errorConflict,
  );
  assert.equal(
    MEMBERSHIP_CONFIRM_POLL_DELAYS_MS.join(","),
    "0,2000,5000,10000,30000,60000",
  );
  assert.equal(
    PENDING_DRAIN_RETRY_DELAYS_MS.join(","),
    "5000,15000,30000,60000,120000,300000",
  );
  void MEMBERSHIP_PRE_GATE_REFRESH_TIMEOUT_MS;
});

test("confirmation polling follows 0/2/5s delays and pauses on background and lock", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const harness = makeHarness({ status: async () => freeStatus() });
  await harness.controller.refreshNow();
  await flush();
  const baseline = harness.calls.status;
  harness.store.setOperation({
    kind: "purchase",
    phase: "CONFIRMING",
    fromEntitlement: "free",
    startedAt: harness.clock.value,
    origin: "shell",
  });
  harness.controller.startQuickPolling();
  assert.equal(harness.controller.isPolling(), true);
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(harness.calls.status, baseline + 1, "immediate first GET");
  t.mock.timers.tick(1_999);
  await flush();
  assert.equal(harness.calls.status, baseline + 1, "next poll waits 2s");
  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(harness.calls.status, baseline + 2);
  // Background pauses the timer; returning to foreground polls immediately.
  harness.emitAppState("background");
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(harness.calls.status, baseline + 2, "no polls while backgrounded");
  harness.emitAppState("active");
  await flush();
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(harness.calls.status, baseline + 3, "foreground resumes at 0s");
  // Lock pauses; unlock resumes at 0s.
  harness.controller.setLocked(true);
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(harness.calls.status, baseline + 3, "no polls while locked");
  harness.controller.setLocked(false);
  await flush();
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(harness.calls.status, baseline + 4);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("cold-start ignores legacy pendingPlanChange markers and hydrates awaiting approval per address", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const storage = memoryStorage();
  storage.setItem(
    "keel.membership.pendingPlanChange:kl1accounta",
    JSON.stringify({
      targetTier: "quarterly",
      targetProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
      requestedAt: now - 1_000,
    }),
  );
  const plan = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    storage,
  });
  await plan.controller.refreshNow();
  await flush();
  assert.equal(plan.store.operation, null);
  assert.equal(membershipTopState(plan.store, plan.clock.value), "PLUS");
  assert.equal(
    storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  plan.controller.stop();

  const awaitingStorage = memoryStorage();
  writeAwaitingApproval(awaitingStorage, "kl1accounta", {
    fromEntitlement: "free",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
    targetPlan: "annual",
    startedAt: now - 1_000,
  });
  const awaiting = makeHarness({
    status: async () => freeStatus(),
    storage: awaitingStorage,
  });
  await awaiting.controller.refreshNow();
  await flush();
  assert.equal(
    membershipTopState(awaiting.store, awaiting.clock.value),
    "PROCESSING",
  );
  assert.equal(awaiting.store.operation?.phase, "AWAITING_APPROVAL");
  await awaiting.controller.purchase("annual");
  assert.equal(awaiting.calls.purchase.length, 0, "no second order while awaiting");
  // Late approval from drain/GET turns PLUS and clears the marker.
  awaiting.store.apply(activeStatus(), awaiting.clock.value);
  await flush();
  assert.equal(membershipTopState(awaiting.store, awaiting.clock.value), "PLUS");
  assert.equal(awaiting.store.operation, null);
  assert.equal(awaiting.store.banner, "welcome");
  assert.equal(
    readAwaitingApproval(awaitingStorage, "kl1accounta", awaiting.clock.value),
    null,
  );
  awaiting.controller.stop();
  t.mock.timers.reset();
});

test("PLUS awaiting approval hydrates as PLUS overlay with dismiss and TTL expiry notice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const storage = memoryStorage();
  writeAwaitingApproval(storage, "kl1accounta", {
    fromEntitlement: "plus",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    targetPlan: "quarterly",
    startedAt: now - 1_000,
  });
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    storage,
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.operation?.phase, "AWAITING_APPROVAL");
  assert.equal(harness.store.operation?.fromEntitlement, "plus");
  // TTL expiry: clear marker/operation, show neutral notice, stay PLUS.
  harness.clock.value += 7 * DAY;
  harness.store.notify();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.notice, "awaitingNotApproved");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  harness.controller.stop();

  const dismissStorage = memoryStorage();
  writeAwaitingApproval(dismissStorage, "kl1accounta", {
    fromEntitlement: "plus",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    targetPlan: "quarterly",
    startedAt: now - 1_000,
  });
  const dismiss = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    storage: dismissStorage,
  });
  await dismiss.controller.refreshNow();
  await flush();
  dismiss.controller.dismissAwaitingApproval();
  assert.equal(dismiss.store.operation, null);
  assert.equal(dismiss.store.notice, "awaitingNotApproved");
  assert.equal(membershipTopState(dismiss.store, dismiss.clock.value), "PLUS");
  assert.equal(
    readAwaitingApproval(dismissStorage, "kl1accounta", now),
    null,
  );
  dismiss.controller.stop();
  t.mock.timers.reset();
});

test("restore conflict enters neutral BLOCKED conflict, stays FREE and does not show restoreNone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let auditChains: {
    originalTransactionId: string;
    productId: string;
    state: "expired";
  }[] = [];
  let ownership: "owned_current" | "bound_other" = "owned_current";
  const harness = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: ["orig-1"],
      }),
      subscriptionAudit: async () => ({ chains: auditChains }),
      ownershipCheck: async (ids) => ({
        results: ids.map((originalTransactionId) => ({
          originalTransactionId,
          status: ownership,
        })),
      }),
    },
    submit: async () => {
      throw { code: "MEMBERSHIP_CONFLICT" };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  auditChains = [
    {
      originalTransactionId: "orig-1",
      productId: MEMBERSHIP_PRODUCT_IDS.annual,
      state: "expired",
    },
  ];
  ownership = "bound_other";
  const outcome = await harness.controller.restore();
  assert.equal(outcome, null);
  await flush();
  await flush();
  assert.equal(harness.store.error, null, "no legacy errorConflict banner");
  assert.equal(harness.store.notice, null);
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.banner, null);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "BLOCKED",
  );
  assert.equal(harness.store.ownershipConflict?.kind, "expired_other");
  assert.equal(harness.store.ownershipConflict?.confirmed, true);
  assert.equal(harness.store.ownershipConflict?.detectedVia, "restore");
  assert.equal(harness.store.purchaseConflict, null);
  assert.equal(harness.store.conflictHint?.kind, "restore");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("restore surfaces a drained pending-update conflict as a restore-origin BLOCKED conflict", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let auditChains: {
    originalTransactionId: string;
    productId: string;
    state: "expired";
  }[] = [];
  let ownership: "owned_current" | "bound_other" = "owned_current";
  const harness = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: [],
      }),
      takePendingTransactions: async () => [
        { transactionId: "tx-drain-bad", originalTransactionId: "orig-drain-bad" },
      ],
      subscriptionAudit: async () => ({ chains: auditChains }),
      ownershipCheck: async (ids) => ({
        results: ids.map((originalTransactionId) => ({
          originalTransactionId,
          status: ownership,
        })),
      }),
    },
    submit: async () => {
      throw { code: "MEMBERSHIP_CONFLICT" };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  auditChains = [
    {
      originalTransactionId: "orig-drain-bad",
      productId: MEMBERSHIP_PRODUCT_IDS.annual,
      state: "expired",
    },
  ];
  ownership = "bound_other";
  const outcome = await harness.controller.restore();
  assert.equal(outcome, null);
  await flush();
  await flush();
  assert.equal(harness.store.error, null, "no legacy errorConflict banner");
  assert.equal(harness.store.notice, null);
  assert.equal(harness.store.operation, null);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "BLOCKED",
  );
  assert.equal(harness.store.ownershipConflict?.kind, "expired_other");
  assert.equal(harness.store.ownershipConflict?.confirmed, true);
  assert.equal(harness.store.ownershipConflict?.detectedVia, "restore");
  assert.equal(harness.store.purchaseConflict, null);
  assert.equal(harness.store.conflictHint?.kind, "restore");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("manage subscriptions routes through adapter and reports failure scope", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let manageCalls = 0;
  const harness = makeHarness({
    status: async () => activeStatus(),
    adapter: {
      manageSubscriptions: async () => {
        manageCalls += 1;
      },
    },
  });
  await harness.controller.refreshNow();
  await flush();
  await harness.controller.openManagement();
  assert.equal(manageCalls, 1);
  assert.equal(harness.store.error, null);

  const failing = makeHarness({
    status: async () => activeStatus(),
    adapter: {
      manageSubscriptions: async () => {
        throw { code: "APPSTORE_UNAVAILABLE" };
      },
    },
  });
  await failing.controller.refreshNow();
  await flush();
  await failing.controller.openManagement();
  assert.equal(failing.store.error?.scope, "management");
  assert.equal(failing.store.error?.code, "APPSTORE_UNAVAILABLE");
  assert.equal(membershipTopState(failing.store, failing.clock.value), "PLUS");
  harness.controller.stop();
  failing.controller.stop();
  t.mock.timers.reset();
});

test("switch POST completion wins over a quick-poll GET that started after it with stale old active (B5)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let statusCalls = 0;
  let resolveSubmit: ((status: MembershipStatus) => void) | undefined;
  const harness = makeHarness({
    status: async () => {
      statusCalls += 1;
      // Initial GET, pre-GET and the quick poll all see the old annual plan;
      // only the POST response carries the new quarterly entitlement.
      return activeStatus({ tier: "annual" });
    },
    submit: () =>
      new Promise<MembershipStatus>((resolve) => {
        resolveSubmit = resolve;
      }),
  });
  await harness.controller.refreshNow();
  await flush();
  const pending = harness.controller.purchase("quarterly");
  await flush();
  await flush();
  // Quick poll starts immediately and returns stale old annual before POST.
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.ok(statusCalls >= 3);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.getSnapshot()?.status.tier, "annual");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  resolveSubmit?.(
    activeStatus({
      tier: "quarterly",
      productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    }),
  );
  await pending;
  await flush();
  assert.equal(
    harness.store.getSnapshot()?.status.tier,
    "quarterly",
    "POST target status is not dropped behind the stale quick-poll GET",
  );
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.banner, null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("quick poll GET honors 429/503 retryAfterMs as a delay floor without showing failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let calls = 0;
  let rateLimited = false;
  const harness = makeHarness({
    status: async () => {
      calls += 1;
      if (rateLimited) {
        throw { code: "RATE_LIMITED", retryAfterMs: 5_000 };
      }
      return freeStatus();
    },
  });
  await harness.controller.refreshNow();
  await flush();
  harness.store.setOperation({
    kind: "purchase",
    phase: "CONFIRMING",
    fromEntitlement: "free",
    startedAt: harness.clock.value,
    origin: "shell",
  });
  rateLimited = true;
  const before = calls;
  harness.controller.startQuickPolling();
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(calls, before + 1);
  assert.equal(harness.store.error, null, "429 stays in processing, no failure");
  t.mock.timers.tick(4_999);
  await flush();
  assert.equal(calls, before + 1, "429 floor delays the next poll");
  rateLimited = false;
  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(calls, before + 2);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PROCESSING");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("StoreKit pending drain waits max(strategy, retryAfterMs) and resumes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  let signals = 0;
  const outcomes: unknown[] = [];
  const controller = startPendingStoreDrain({
    core: {},
    platform: {
      purchases: {
        products: async () => [],
        purchase: async () => ({ result: "cancelled" }),
        restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
        manageSubscriptions: async () => undefined,
        takePendingTransactions: async () => [],
      },
      getAppState: () => "active",
      subscribeAppState: () => () => undefined,
    },
    run: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw { code: "RATE_LIMITED", retryAfterMs: 70_000 };
      }
      return { submitted: 1, pendingConfirmation: false, status: activeStatus() };
    },
    onOutcome: (outcome) => outcomes.push(outcome),
    onSignal: () => {
      signals += 1;
    },
    retryDelaysMs: [5_000],
  });
  await flush();
  assert.equal(attempts, 1);
  t.mock.timers.tick(69_999);
  await flush();
  assert.equal(attempts, 1, "strategy 5s is floored up to retryAfterMs 70s");
  t.mock.timers.tick(1);
  await flush();
  assert.equal(attempts, 2);
  assert.equal(signals >= 1, true);
  assert.equal(outcomes.length, 1);
  controller.stop();
  t.mock.timers.reset();
});

test("restore controller: duplicate click is single-flight and duplicate original ids submit once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let restoreCalls = 0;
  let releaseRestore: (() => void) | undefined;
  const harness = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: () => {
        restoreCalls += 1;
        return new Promise((resolve) => {
          releaseRestore = () =>
            resolve({
              transactionIds: [],
              originalTransactionIds: ["orig-1", "orig-1"],
            });
        });
      },
    },
    submit: async () => activeStatus(),
  });
  await harness.controller.refreshNow();
  await flush();
  const first = harness.controller.restore();
  const second = await harness.controller.restore();
  assert.equal(second, null, "second concurrent restore is rejected");
  assert.equal(restoreCalls, 1, "adapter.restore called once");
  releaseRestore?.();
  const outcome = await first;
  assert.equal(outcome?.submitted, 1, "duplicate original ids dedupe to one submit");
  assert.equal(harness.calls.submit.length, 1);
  assert.equal(harness.store.banner, "restored");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("restore controller 503 polling shows banner once and stops polling on active", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let statusCalls = 0;
  const harness = makeHarness({
    status: async () => {
      statusCalls += 1;
      return freeStatus();
    },
    adapter: {
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: ["orig-1"],
      }),
    },
    submit: async () => {
      throw { code: "APPSTORE_UNAVAILABLE", retryAfterMs: 60_000 };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.restore();
  assert.equal(outcome?.pendingConfirmation, true);
  assert.equal(harness.store.operation?.kind, "restore");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.controller.isPolling(), true);
  const bannerEvents: Array<string | null> = [];
  harness.store.subscribe(() => {
    bannerEvents.push(harness.store.banner);
  });
  harness.store.apply(activeStatus(), harness.clock.value);
  await flush();
  assert.equal(harness.store.banner, "restored");
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false, "polling stops on active");
  // Subsequent active refreshes do not re-emit a new banner transition.
  harness.store.apply(activeStatus(), harness.clock.value + 1);
  await flush();
  assert.equal(harness.store.banner, "restored");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.ok(statusCalls >= 1);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("restore controller expired transaction keeps server until E and does not extend it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const expiredUntil = now - 5 * DAY;
  const expiredStatus: MembershipStatus = {
    active: false,
    until: expiredUntil,
    tier: "annual",
    source: "ios",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
  };
  const submittedExpired = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: ["orig-expired"],
      }),
    },
    submit: async () => expiredStatus,
  });
  await submittedExpired.controller.refreshNow();
  await flush();
  const outcome = await submittedExpired.controller.restore();
  assert.equal(outcome?.submitted, 1);
  assert.equal(outcome?.status?.until, expiredUntil);
  assert.equal(
    submittedExpired.store.getSnapshot()?.status.until,
    expiredUntil,
    "server past until is applied verbatim, never extended",
  );
  assert.equal(
    membershipTopState(submittedExpired.store, submittedExpired.clock.value),
    "FREE",
  );
  assert.equal(submittedExpired.store.operation, null);
  assert.equal(submittedExpired.store.banner, null);
  assert.equal(submittedExpired.store.error, null);
  assert.equal(
    submittedExpired.store.notice,
    null,
    "a submitted-but-expired transaction is not reported as no purchases",
  );
  submittedExpired.controller.stop();

  // submitted===0 + GET inactive -> restoreNone.
  const submittedNone = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    },
  });
  await submittedNone.controller.refreshNow();
  await flush();
  const emptyOutcome = await submittedNone.controller.restore();
  assert.equal(emptyOutcome?.submitted, 0);
  assert.equal(submittedNone.store.notice, "restoreNone");
  assert.equal(
    membershipTopState(submittedNone.store, submittedNone.clock.value),
    "FREE",
  );
  submittedNone.controller.stop();
  t.mock.timers.reset();
});

test("restore controller can be retried after cancellation and after a permanent conflict", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let restoreMode: "cancel" | "ok" = "cancel";
  const cancelThenRetry = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => {
        if (restoreMode === "cancel") {
          return {
            transactionIds: [],
            originalTransactionIds: [],
            cancelled: true,
          };
        }
        return { transactionIds: [], originalTransactionIds: ["orig-retry"] };
      },
    },
    submit: async () => activeStatus(),
  });
  await cancelThenRetry.controller.refreshNow();
  await flush();
  const cancelled = await cancelThenRetry.controller.restore();
  assert.equal(cancelled?.cancelled, true);
  assert.equal(cancelThenRetry.store.operation, null);
  assert.equal(cancelThenRetry.store.error, null);
  assert.equal(cancelThenRetry.store.notice, null);
  assert.equal(cancelThenRetry.store.banner, null);
  assert.equal(membershipTopState(cancelThenRetry.store, cancelThenRetry.clock.value), "FREE");
  restoreMode = "ok";
  const retried = await cancelThenRetry.controller.restore();
  assert.equal(retried?.submitted, 1);
  assert.equal(cancelThenRetry.store.banner, "restored");
  cancelThenRetry.controller.stop();

  let conflictMode = true;
  let restoreInvocations = 0;
  let auditChains: {
    originalTransactionId: string;
    productId: string;
    state: "expired";
  }[] = [];
  let ownership: "owned_current" | "bound_other" = "owned_current";
  const conflictThenRetry = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => {
        restoreInvocations += 1;
        return {
          transactionIds: [],
          originalTransactionIds: ["orig-conflict"],
        };
      },
      subscriptionAudit: async () => ({ chains: auditChains }),
      ownershipCheck: async (ids) => ({
        results: ids.map((originalTransactionId) => ({
          originalTransactionId,
          status: ownership,
        })),
      }),
    },
    submit: async () => {
      if (conflictMode) {
        throw { code: "MEMBERSHIP_CONFLICT" };
      }
      return activeStatus();
    },
  });
  await conflictThenRetry.controller.refreshNow();
  await flush();
  auditChains = [
    {
      originalTransactionId: "orig-conflict",
      productId: MEMBERSHIP_PRODUCT_IDS.annual,
      state: "expired",
    },
  ];
  ownership = "bound_other";
  const failed = await conflictThenRetry.controller.restore();
  assert.equal(failed, null);
  await flush();
  await flush();
  assert.equal(conflictThenRetry.store.error, null);
  assert.equal(conflictThenRetry.store.operation, null);
  assert.equal(conflictThenRetry.store.notice, null);
  assert.equal(conflictThenRetry.store.banner, null);
  assert.equal(
    membershipTopState(conflictThenRetry.store, conflictThenRetry.clock.value),
    "FREE",
  );
  assert.equal(
    membershipPageState(conflictThenRetry.store, conflictThenRetry.clock.value, true),
    "BLOCKED",
  );
  assert.equal(conflictThenRetry.store.ownershipConflict?.kind, "expired_other");
  assert.equal(conflictThenRetry.store.ownershipConflict?.confirmed, true);
  assert.equal(conflictThenRetry.store.ownershipConflict?.detectedVia, "restore");
  assert.equal(conflictThenRetry.store.purchaseConflict, null);
  // A permanent restore conflict keeps the controller blocked until the user
  // force-rechecks and the audit confirms no conflict remains.
  conflictMode = false;
  const blockedRetry = await conflictThenRetry.controller.restore();
  assert.equal(blockedRetry, null);
  assert.equal(restoreInvocations, 1);
  auditChains = [];
  ownership = "owned_current";
  const rechecked = await conflictThenRetry.controller.recheckEntitlement();
  assert.equal(rechecked.result, "done");
  assert.equal(rechecked.conflict, null);
  await flush();
  assert.equal(conflictThenRetry.store.ownershipConflict, null);
  assert.equal(conflictThenRetry.store.conflictHint, null);
  assert.equal(
    membershipPageState(conflictThenRetry.store, conflictThenRetry.clock.value, true),
    "FREE",
  );
  const afterConflict = await conflictThenRetry.controller.restore();
  assert.equal(afterConflict?.submitted, 1);
  assert.equal(conflictThenRetry.store.banner, "restored");
  assert.equal(conflictThenRetry.store.error, null);
  conflictThenRetry.controller.stop();
  t.mock.timers.reset();
});

test("login identity requires loggedIn and an address; pending summary responses are discarded across logout/switch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let pendingCalls = 0;
  let resolvePending: ((summary: PendingMembershipSummary) => void) | undefined;
  const harness = makeHarness({
    status: async () => freeStatus(),
    pending: () => {
      pendingCalls += 1;
      return new Promise<PendingMembershipSummary>((resolve) => {
        resolvePending = resolve;
      });
    },
  });
  // The harness already synced a logged-in account; it must have requested summary.
  assert.equal(pendingCalls, 1);
  harness.controller.syncSession({ loggedIn: true, address: "   " });
  await flush();
  assert.equal(harness.store.address, "");
  assert.equal(harness.store.getSnapshot(), null);
  assert.equal(harness.store.operation, null);
  assert.equal(harness.store.pendingHydration, "idle");
  // A late summary for the old account cannot hydrate the cleared/new state.
  resolvePending?.({ pending: true, count: 1, kind: "purchase" });
  await flush();
  assert.equal(harness.store.pendingHydration, "idle");
  assert.equal(harness.store.operation, null);
  assert.equal(
    membershipTopState(harness.store, harness.clock.value),
    "CHECKING",
    "cleared session has no entitlement yet; stale summary is ignored",
  );
  // Re-login with a real address starts fresh hydration; switching generations
  // discards the old account's summary.
  const pendingPromises: Array<(summary: PendingMembershipSummary) => void> = [];
  const switched = makeHarness({
    status: async () => freeStatus(),
    pending: () =>
      new Promise<PendingMembershipSummary>((resolve) => {
        pendingPromises.push(resolve);
      }),
  });
  assert.equal(pendingPromises.length, 1);
  switched.controller.syncSession({ loggedIn: true, address: "kl1accountb" });
  await flush();
  assert.equal(pendingPromises.length, 2);
  pendingPromises[0]?.({ pending: true, count: 1, kind: "purchase" });
  await flush();
  assert.equal(
    await switched.controller.purchase("annual"),
    null,
    "stale account summary must not block or hydrate the new account",
  );
  pendingPromises[1]?.({ pending: false, count: 0 });
  await switched.controller.refreshNow();
  await flush();
  assert.equal(switched.store.address, "kl1accountb");
  assert.equal(membershipTopState(switched.store, switched.clock.value), "FREE");
  harness.controller.stop();
  switched.controller.stop();
  t.mock.timers.reset();
});

test("purchase membership plan accepts explicit action/currentStatus context (B5)", async () => {
  const futureUntil = Date.now() + 30 * DAY;
  const adapter: PurchaseAdapter = {
    products: async () => ALL_PRODUCTS,
    purchase: async () => ({ result: "cancelled" }),
    restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [],
  };
  const core = {
    membershipAppAccountToken: async () => ({ token: "token" }),
    membershipSubmitAppstore: async () => activeStatus({ until: futureUntil }),
    membershipStatus: async () => activeStatus({ until: futureUntil }),
  };
  await assert.rejects(
    () =>
      purchaseMembershipPlan(
        "annual",
        { core, platform: { purchases: adapter } },
        {
          action: "switch",
          currentStatus: activeStatus({
            tier: "annual",
            until: futureUntil,
          }),
        },
      ),
    (error: unknown) => membershipErrorCode(error) === "SAME_PLAN",
  );
  await assert.rejects(
    () =>
      purchaseMembershipPlan(
        "quarterly",
        { core, platform: { purchases: adapter } },
        {
          action: "switch",
          currentStatus: activeStatus({
            tier: "annual",
            until: futureUntil,
            pendingProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
          }),
        },
      ),
    (error: unknown) => membershipErrorCode(error) === "PENDING_TARGET",
  );
  const verified: Array<{ kind: string; fromEntitlement: string }> = [];
  let context: unknown;
  const purchasedAdapter: PurchaseAdapter = {
    ...adapter,
    purchase: async () => ({
      result: "purchased",
      transactionId: "tx-switch",
      originalTransactionId: "orig-switch",
    }),
  };
  const outcome = await purchaseMembershipPlan(
    "quarterly",
    {
      core: {
        ...core,
        membershipSubmitAppstore: async (_request, ctx) => {
          context = ctx;
          return activeStatus({
            tier: "quarterly",
            productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
            until: futureUntil,
          });
        },
      },
      platform: { purchases: purchasedAdapter },
      events: {
        onVerified: (info) =>
          verified.push({
            kind: info.kind,
            fromEntitlement: info.fromEntitlement,
          }),
      },
      confirmWithGet: false,
    },
    {
      action: "switch",
      currentStatus: activeStatus({ tier: "annual", until: futureUntil }),
    },
  );
  assert.equal(outcome.result, "purchased");
  assert.deepEqual(verified, [{ kind: "switch", fromEntitlement: "plus" }]);
  assert.deepEqual(context, {
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
    origin: "manual",
  });
});

test("B6 managed requires active flag, iOS source, non-empty known product id and known tier", () => {
  assert.equal(
    membershipStoreKitManaged(
      activeStatus({ active: false, until: now + DAY }),
      now,
      { annual: { id: MEMBERSHIP_PRODUCT_IDS.annual } },
    ),
    false,
  );
  assert.equal(
    membershipStoreKitManaged(
      activeStatus({ source: "manual" }),
      now,
      { annual: { id: MEMBERSHIP_PRODUCT_IDS.annual } },
    ),
    false,
  );
  assert.equal(
    membershipStoreKitManaged(
      activeStatus({ productId: "" }),
      now,
      { annual: { id: MEMBERSHIP_PRODUCT_IDS.annual } },
    ),
    false,
  );
  assert.equal(
    membershipStoreKitManaged(
      activeStatus({ productId: "unknown.product" }),
      now,
      { annual: { id: MEMBERSHIP_PRODUCT_IDS.annual } },
    ),
    false,
  );
  assert.equal(
    membershipStoreKitManaged(activeStatus({ tier: "mystery" }), now, {
      annual: { id: MEMBERSHIP_PRODUCT_IDS.annual },
    }),
    false,
  );
  assert.equal(membershipStoreKitManaged(activeStatus(), now), true);
});

test("switch CONFIRMING with server pendingProductId target completes without banner and clears local marker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let current = activeStatus({ tier: "annual" });
  const harness = makeHarness({
    status: async () => current,
    adapter: {
      purchase: async () => ({
        result: "purchased",
        transactionId: "tx-pending-target",
        originalTransactionId: "orig-pending-target",
      }),
    },
    submit: async () => {
      throw { code: "APPSTORE_UNAVAILABLE", retryAfterMs: 60_000 };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  await harness.controller.purchase("quarterly");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  // Old-plan active GET keeps CONFIRMING and no success banner.
  harness.store.apply(current, harness.clock.value);
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.banner, null);
  // pendingProductId target satisfies downgrade target.
  current = activeStatus({
    tier: "annual",
    pendingProductId: MEMBERSHIP_PRODUCT_IDS.quarterly,
  });
  harness.store.apply(current, harness.clock.value);
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.banner, null);
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  harness.controller.stop();
  t.mock.timers.reset();
});

test("drain pending transactions surfaces the first permanent 400/409 error without swallowing", async () => {
  const pendingAdapter = (): PurchaseAdapter => ({
    products: async () => ALL_PRODUCTS,
    purchase: async () => ({ result: "cancelled" }),
    restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [
      { transactionId: "tx-p1", originalTransactionId: "orig-p1" },
      { transactionId: "tx-p2", originalTransactionId: "orig-p2" },
    ],
  });
  const core: {
    membershipSubmitAppstore: (request: { transactionId?: string }) => Promise<MembershipStatus>;
  } = {
    membershipSubmitAppstore: async (request) => {
      if (request.transactionId === "tx-p1") {
        throw { code: "MEMBERSHIP_CONFLICT" };
      }
      throw { code: "INVALID_INPUT" };
    },
  };
  const failed = await drainPendingStoreTransactions({
    core,
    platform: { purchases: pendingAdapter() },
    confirmWithGet: false,
  });
  assert.equal(failed.submitted, 0);
  assert.equal(failed.pendingConfirmation, false);
  assert.equal(failed.errorCode, "MEMBERSHIP_CONFLICT");

  const invalid = await drainPendingStoreTransactions({
    core: {
      membershipSubmitAppstore: async () => {
        throw { code: "INVALID_INPUT" };
      },
    },
    platform: { purchases: pendingAdapter() },
    confirmWithGet: false,
  });
  assert.equal(invalid.errorCode, "INVALID_INPUT");

  // Retryable path remains pendingConfirmation with no permanent error code.
  const retryable = await drainPendingStoreTransactions({
    core: {
      membershipSubmitAppstore: async () => {
        throw { code: "NETWORK", retryAfterMs: 60_000 };
      },
    },
    platform: { purchases: pendingAdapter() },
    confirmWithGet: false,
  });
  assert.equal(retryable.pendingConfirmation, true);
  assert.equal(retryable.errorCode, undefined);

  // Success path remains untouched.
  const success = await drainPendingStoreTransactions({
    core: {
      membershipSubmitAppstore: async (request) =>
        activeStatus({
          until: request.transactionId === "tx-p1" ? now + 2 * DAY : now + 3 * DAY,
        }),
    },
    platform: { purchases: pendingAdapter() },
    confirmWithGet: false,
  });
  assert.equal(success.submitted, 2);
  assert.equal(success.errorCode, undefined);
  assert.equal(success.status?.active, true);
});

test("handleDrainOutcome keeps automatic 400/409 errors silent and preserves success/retryable paths", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const free = makeHarness({ status: async () => freeStatus() });
  await free.controller.refreshNow();
  await flush();
  free.controller.handleDrainOutcome({
    submitted: 0,
    pendingConfirmation: false,
    status: null,
    errorCode: "INVALID_INPUT",
  });
  await flush();
  assert.equal(free.store.error, null, "automatic drain must not pre-show an error");
  assert.equal(free.store.operation, null);
  assert.equal(membershipTopState(free.store, free.clock.value), "FREE");
  assert.equal(
    readLastErrorAck(free.storage as MembershipStorage, "kl1accounta"),
    null,
    "automatic drain must not consume or mark a manual lastError prompt",
  );
  // A duplicate delivery is equally silent.
  free.controller.handleDrainOutcome({
    submitted: 0,
    pendingConfirmation: false,
    status: null,
    errorCode: "MEMBERSHIP_CONFLICT",
  });
  await flush();
  assert.equal(free.store.error, null);
  assert.equal(membershipTopState(free.store, free.clock.value), "FREE");
  assert.equal(free.store.operation, null);
  // Successful/retryable outcomes leave no error and never change entitlement.
  let cleanStatus = freeStatus();
  const clean = makeHarness({ status: async () => cleanStatus });
  await clean.controller.refreshNow();
  await flush();
  clean.controller.handleDrainOutcome({
    submitted: 0,
    pendingConfirmation: true,
    status: null,
  });
  await flush();
  assert.equal(clean.store.error, null);
  cleanStatus = activeStatus({ tier: "annual" });
  clean.controller.handleDrainOutcome({
    submitted: 1,
    pendingConfirmation: false,
    status: cleanStatus,
  });
  await flush();
  await flush();
  assert.equal(clean.store.error, null);
  assert.equal(membershipTopState(clean.store, clean.clock.value), "PLUS");
  clean.controller.stop();
  free.controller.stop();

  // PLUS switch drain conflict stays silent, keeps old annual PLUS and never
  // fabricates a pending marker.
  const plus = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
  });
  await plus.controller.refreshNow();
  await flush();
  plus.controller.handleDrainOutcome({
    submitted: 0,
    pendingConfirmation: false,
    status: null,
    errorCode: "MEMBERSHIP_CONFLICT",
  });
  await flush();
  await flush();
  assert.equal(plus.store.error, null);
  assert.equal(membershipTopState(plus.store, plus.clock.value), "PLUS");
  assert.equal(plus.store.getSnapshot()?.status.tier, "annual");
  assert.equal(plus.store.banner, null);
  assert.equal(
    plus.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  assert.equal(
    readLastErrorAck(plus.storage as MembershipStorage, "kl1accounta"),
    null,
  );
  plus.controller.stop();
  t.mock.timers.reset();
});

test("shell replay permanent failure clears pending without fabricating a local marker (FREE)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "purchase",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
    fromEntitlement: "free",
  };
  const harness = makeHarness({
    status: async () => freeStatus(),
    pending: async () => summary,
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.origin, "shell");
  summary = {
    pending: false,
    count: 0,
    lastError: "INVALID_INPUT",
  };
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  assert.equal(harness.store.error?.code, "INVALID_INPUT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    membershipErrorStrings(harness.store.error?.code, "en"),
    MEMBERSHIP_STRINGS.en.errorValidation,
  );
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  assert.equal(
    readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
    "INVALID_INPUT",
  );
  assert.equal(harness.store.notice, null);
  assert.equal(harness.store.banner, null);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("shell replay permanent failure on PLUS switch keeps old PLUS, shows 409 and writes no fake marker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
  };
  const harness = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    pending: async () => summary,
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.operation?.kind, "switch");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  summary = {
    pending: false,
    count: 0,
    lastError: "MEMBERSHIP_CONFLICT",
  };
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.getSnapshot()?.status.tier, "annual");
  assert.equal(harness.store.error?.code, "MEMBERSHIP_CONFLICT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
    "no fake local pending marker after cleared shell pending",
  );
  assert.equal(
    readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
    "MEMBERSHIP_CONFLICT",
  );
  assert.equal(harness.store.banner, null);
  harness.controller.stop();

  // Same cleared pending with no failure signal also keeps authoritative PLUS
  // and never creates a local pending marker.
  let cleanSummary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
  };
  const clean = makeHarness({
    status: async () => activeStatus({ tier: "annual" }),
    pending: async () => cleanSummary,
  });
  await clean.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(clean.store.operation?.phase, "CONFIRMING");
  cleanSummary = { pending: false, count: 0 };
  clean.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  assert.equal(clean.store.operation, null);
  assert.equal(membershipTopState(clean.store, clean.clock.value), "PLUS");
  assert.equal(clean.store.getSnapshot()?.status.tier, "annual");
  assert.equal(clean.store.error, null);
  assert.equal(
    clean.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  clean.controller.stop();
  t.mock.timers.reset();
});

test("pending=false+lastError cold start prompts once, reconciles GET before/after, and stays CHECKING until GET", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const storage = memoryStorage();
  const summary: PendingMembershipSummary = {
    pending: false,
    count: 0,
    lastError: "INVALID_INPUT",
  };
  let resolveFirst: ((status: MembershipStatus) => void) | undefined;
  const deferred = new Promise<MembershipStatus>((resolve) => {
    resolveFirst = resolve;
  });
  let statusCalls = 0;
  const first = makeHarness({
    storage,
    status: () => {
      statusCalls += 1;
      return statusCalls === 1 ? deferred : Promise.resolve(freeStatus());
    },
    pending: async () => summary,
  });
  await flush();
  assert.equal(statusCalls, 1, "authoritative GET runs before the prompt");
  assert.equal(
    membershipTopState(first.store, first.clock.value),
    "CHECKING",
    "lastError must not be mistaken for FREE while GET is unsettled",
  );
  assert.equal(Boolean(first.store.error), false);
  resolveFirst?.(freeStatus());
  await flush();
  await flush();
  assert.equal(first.store.error?.code, "INVALID_INPUT");
  assert.equal(first.store.error?.scope, "purchase");
  assert.equal(
    membershipErrorStrings(first.store.error?.code, "en"),
    MEMBERSHIP_STRINGS.en.errorValidation,
  );
  assert.equal(membershipTopState(first.store, first.clock.value), "FREE");
  assert.equal(statusCalls, 2, "authoritative GET runs again after the prompt");
  assert.equal(
    readLastErrorAck(first.storage as MembershipStorage, "kl1accounta"),
    "INVALID_INPUT",
  );
  assert.equal(
    first.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  assert.equal(first.store.notice, null);
  assert.equal(first.store.banner, null);
  // Same (epoch, account, lastError) is not consumed again by refresh events.
  first.store.setError(null);
  first.controller.handlePendingEvent();
  await flush();
  await flush();
  assert.equal(first.store.error, null);
  first.controller.stop();

  // Cold restart with the shell still returning lastError stays quiet.
  const second = makeHarness({
    storage,
    status: async () => freeStatus(),
    pending: async () => summary,
  });
  await second.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(second.store.error, null);
  assert.equal(membershipTopState(second.store, second.clock.value), "FREE");
  second.controller.stop();
  t.mock.timers.reset();
});

test("legacy MEMBERSHIP_CONFLICT lastError never prompts; failure acknowledgments still reset for new attempts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const storage = memoryStorage();
  let summary: PendingMembershipSummary = {
    pending: false,
    count: 0,
    lastError: "MEMBERSHIP_CONFLICT",
    origin: "manual",
  };
  const harness = makeHarness({
    storage,
    status: async () => activeStatus({ tier: "annual" }),
    pending: async () => summary,
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.error, null, "old errorConflict banner suppressed");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(
    readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
    null,
    "legacy conflict lastError is never acknowledged",
  );
  // Shell cleared lastError after settlement/next attempt: still silent.
  harness.store.setError(null);
  summary = { pending: false, count: 0 };
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  assert.equal(
    readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
    null,
  );
  // A later legacy conflict failure never turns into an old-style prompt.
  summary = { pending: false, count: 0, lastError: "MEMBERSHIP_CONFLICT" };
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  assert.equal(harness.store.error, null);
  harness.controller.stop();

  // Non-conflict failures keep the existing acknowledgment lifecycle once the
  // preflight probe has settled.
  const freeStorage = memoryStorage();
  let resolveRestore: (() => void) | undefined;
  const restoreGate = new Promise<void>((resolve) => {
    resolveRestore = resolve;
  });
  let freeSummary: PendingMembershipSummary = { pending: false, count: 0 };
  const free = makeHarness({
    storage: freeStorage,
    status: async () => freeStatus(),
    pending: async () => freeSummary,
    adapter: {
      restore: async () => {
        await restoreGate;
        return { transactionIds: [], originalTransactionIds: [] };
      },
    },
  });
  await free.controller.refreshNow();
  await flush();
  await flush();
  freeSummary = { pending: false, count: 0, lastError: "INVALID_INPUT" };
  free.controller.handlePendingEvent();
  await flush();
  await flush();
  assert.equal(free.store.error?.code, "INVALID_INPUT");
  assert.equal(free.store.error?.scope, "purchase");
  assert.equal(
    readLastErrorAck(freeStorage, "kl1accounta"),
    "INVALID_INPUT",
  );
  const restoreRun = free.controller.restore();
  await flush();
  assert.equal(
    readLastErrorAck(freeStorage, "kl1accounta"),
    null,
    "restore initiation clears the previous failure ack",
  );
  resolveRestore?.();
  await restoreRun;
  await flush();
  await flush();

  const purchaseStorage = memoryStorage();
  let resolvePurchase: (() => void) | undefined;
  const purchaseGate = new Promise<void>((resolve) => {
    resolvePurchase = resolve;
  });
  let buyerSummary: PendingMembershipSummary = { pending: false, count: 0 };
  const buyer = makeHarness({
    storage: purchaseStorage,
    status: async () => freeStatus(),
    pending: async () => buyerSummary,
    adapter: {
      purchase: async () => {
        await purchaseGate;
        return {
          result: "purchased",
          transactionId: "tx-1",
          originalTransactionId: "orig-1",
        };
      },
    },
  });
  await buyer.controller.refreshNow();
  await flush();
  await flush();
  buyerSummary = { pending: false, count: 0, lastError: "INVALID_INPUT" };
  buyer.controller.handlePendingEvent();
  await flush();
  await flush();
  assert.equal(
    readLastErrorAck(purchaseStorage, "kl1accounta"),
    "INVALID_INPUT",
  );
  const purchaseRun = buyer.controller.purchase("annual");
  await flush();
  assert.equal(
    readLastErrorAck(purchaseStorage, "kl1accounta"),
    null,
    "purchase initiation clears the previous failure ack",
  );
  resolvePurchase?.();
  await purchaseRun;
  await flush();
  buyer.controller.stop();
  free.controller.stop();
  t.mock.timers.reset();
});

test("cleared pending: first GET failure then quick poll free clears operation, keeps error/ack, and stops polling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "purchase",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
    fromEntitlement: "free",
  };
  let failGet = false;
  const harness = makeHarness({
    status: async () => {
      if (failGet) {
        throw { code: "NETWORK" };
      }
      return freeStatus();
    },
    pending: async () => summary,
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.origin, "shell");
  assert.equal(harness.controller.isPolling(), true);
  summary = { pending: false, count: 0, lastError: "INVALID_INPUT" };
  failGet = true;
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  assert.equal(
    harness.store.operation?.phase,
    "CONFIRMING",
    "first GET failure keeps the operation until an authoritative GET succeeds",
  );
  assert.equal(harness.store.error?.code, "INVALID_INPUT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
    "INVALID_INPUT",
  );
  assert.equal(harness.controller.isPolling(), true);
  failGet = false;
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  assert.equal(harness.store.error?.code, "INVALID_INPUT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  harness.controller.stop();
  t.mock.timers.reset();
});

test("cleared pending: first GET failure then quick poll old PLUS clears operation, shows 409, and stops polling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
    startedAt: now - 1_000,
  };
  let failGet = false;
  const harness = makeHarness({
    status: async () => {
      if (failGet) {
        throw { code: "NETWORK" };
      }
      return activeStatus({ tier: "annual" });
    },
    pending: async () => summary,
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.kind, "switch");
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  summary = { pending: false, count: 0, lastError: "MEMBERSHIP_CONFLICT" };
  failGet = true;
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.error?.code, "MEMBERSHIP_CONFLICT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
    "MEMBERSHIP_CONFLICT",
  );
  failGet = false;
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.getSnapshot()?.status.tier, "annual");
  assert.equal(harness.store.error?.code, "MEMBERSHIP_CONFLICT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  harness.controller.stop();
  t.mock.timers.reset();
});

test("cleared pending without lastError also settles on quick poll recovery and stays quiet", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let summary: PendingMembershipSummary = {
    pending: true,
    count: 1,
    kind: "switch",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    fromEntitlement: "plus",
    startedAt: now - 1_000,
  };
  let failGet = false;
  const harness = makeHarness({
    status: async () => {
      if (failGet) {
        throw { code: "NETWORK" };
      }
      return activeStatus({ tier: "annual" });
    },
    pending: async () => summary,
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  summary = { pending: false, count: 0 };
  failGet = true;
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.error, null);
  failGet = false;
  t.mock.timers.tick(0);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PLUS");
  assert.equal(harness.store.error, null);
  assert.equal(
    harness.storage.getItem("keel.membership.pendingPlanChange:kl1accounta"),
    null,
  );
  harness.controller.stop();
  t.mock.timers.reset();
});

test("lastError is not consumed when the pre-display GET fails; the next successful GET consumes it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const storage = memoryStorage();
  let failGet = true;
  const summary: PendingMembershipSummary = {
    pending: false,
    count: 0,
    lastError: "INVALID_INPUT",
  };
  const harness = makeHarness({
    storage,
    status: async () => {
      if (failGet) {
        throw { code: "NETWORK" };
      }
      return freeStatus();
    },
    pending: async () => summary,
  });
  await flush();
  await flush();
  assert.equal(Boolean(harness.store.error), false);
  assert.equal(
    readLastErrorAck(storage, "kl1accounta"),
    null,
    "failed pre-display GET does not write an acknowledgment",
  );
  failGet = false;
  harness.controller.handlePendingEvent();
  await flush();
  await flush();
  await flush();
  assert.equal(harness.store.error?.code, "INVALID_INPUT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(
    readLastErrorAck(storage, "kl1accounta"),
    "INVALID_INPUT",
  );
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  harness.controller.stop();
  t.mock.timers.reset();
});

test("automatic drain conflict stays silent and deduped while manual restore resubmits and enters blocked conflict", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const pendingTransactions = [
    {
      transactionId: "tx-auto-conflict",
      originalTransactionId: "orig-auto-conflict",
    },
  ];
  let auditChains: {
    originalTransactionId: string;
    productId: string;
    state: "expired";
  }[] = [];
  let ownership: "owned_current" | "bound_other" = "owned_current";
  const harness = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      takePendingTransactions: async () => pendingTransactions,
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: ["orig-manual-conflict"],
      }),
      subscriptionAudit: async () => ({ chains: auditChains }),
      ownershipCheck: async (ids) => ({
        results: ids.map((originalTransactionId) => ({
          originalTransactionId,
          status: ownership,
        })),
      }),
    },
    submit: async () => {
      throw { code: "MEMBERSHIP_CONFLICT" };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const autoDrain = {
    shouldSkip: (transactionId: string) =>
      harness.controller.shouldSkipAutoDrainTransaction(transactionId),
    recordPermanentFailure: (transactionId: string, code: string) =>
      harness.controller.recordAutoDrainPermanentFailure(transactionId, code),
  };

  const first = await drainPendingStoreTransactions({
    core: harness.core,
    platform: harness.platform,
    autoDrain,
  });
  assert.equal(first.errorCode, "MEMBERSHIP_CONFLICT");
  assert.equal(harness.calls.submit.length, 1);
  assert.deepEqual(harness.calls.submit[0]?.context, {
    kind: "purchase",
    fromEntitlement: "free",
    origin: "auto",
  });
  harness.controller.handleDrainOutcome(first);
  await flush();
  assert.equal(harness.store.error, null);
  assert.equal(harness.store.operation, null);
  assert.equal(
    readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
    null,
    "automatic failure never writes a manual prompt acknowledgment",
  );
  assert.equal(
    harness.controller.shouldSkipAutoDrainTransaction("tx-auto-conflict"),
    true,
  );
  // The hint invalidates the fresh probe; a clean re-probe clears it and the
  // page is back to a verified FREE (a hint alone never blocks).
  assert.equal(harness.store.conflictHint === null, true);
  assert.equal(harness.store.ownershipConflict === null, true);
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "FREE",
    "an automatic-drain hint alone never blocks",
  );

  const second = await drainPendingStoreTransactions({
    core: harness.core,
    platform: harness.platform,
    autoDrain,
  });
  assert.equal(second.errorCode, undefined);
  assert.equal(second.submitted, 0);
  assert.equal(
    harness.calls.submit.length,
    1,
    "the same transaction is not reposted by automatic drain in this session",
  );

  auditChains = [
    {
      originalTransactionId: "orig-manual-conflict",
      productId: MEMBERSHIP_PRODUCT_IDS.annual,
      state: "expired",
    },
    {
      originalTransactionId: "orig-auto-conflict",
      productId: MEMBERSHIP_PRODUCT_IDS.annual,
      state: "expired",
    },
  ];
  ownership = "bound_other";
  const restored = await harness.controller.restore();
  assert.equal(restored, null);
  await flush();
  await flush();
  const manualSubmits = harness.calls.submit.slice(1);
  assert.ok(manualSubmits.length >= 2, "manual restore still posts originals and pending updates");
  assert.ok(
    manualSubmits.some(
      ({ request }) => request.originalTransactionId === "orig-manual-conflict",
    ),
  );
  assert.ok(
    manualSubmits.some(
      ({ request }) => request.transactionId === "tx-auto-conflict",
    ),
    "manual restore is not blocked by the automatic-drain dedupe set",
  );
  for (const entry of manualSubmits) {
    assert.deepEqual(entry.context, {
      kind: "restore",
      fromEntitlement: "free",
      origin: "manual",
    });
  }
  assert.equal(harness.store.error, null, "no legacy errorConflict banner");
  assert.equal(harness.store.notice, null);
  assert.equal(harness.store.operation, null);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "BLOCKED",
  );
  assert.equal(harness.store.ownershipConflict?.kind, "expired_other");
  assert.equal(harness.store.ownershipConflict?.confirmed, true);
  assert.equal(harness.store.ownershipConflict?.detectedVia, "restore");
  assert.equal(harness.store.purchaseConflict, null);
  assert.equal(harness.store.conflictHint?.kind, "restore");

  harness.controller.syncSession({ loggedIn: true, address: "kl1accountb" });
  await flush();
  assert.equal(
    harness.controller.shouldSkipAutoDrainTransaction("tx-auto-conflict"),
    false,
    "account switch resets automatic-drain dedupe",
  );
  harness.controller.recordAutoDrainPermanentFailure(
    "tx-auto-conflict",
    "MEMBERSHIP_CONFLICT",
  );
  assert.equal(
    harness.controller.shouldSkipAutoDrainTransaction("tx-auto-conflict"),
    true,
  );
  harness.controller.stop();
  assert.equal(
    harness.controller.shouldSkipAutoDrainTransaction("tx-auto-conflict"),
    false,
    "controller stop resets automatic-drain dedupe",
  );
  t.mock.timers.reset();
});

test("auto-origin lastError remnants never pre-show while manual-origin conflicts only surface after probe confirmation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const autoStorage = memoryStorage();
  const autoHarness = makeHarness({
    storage: autoStorage,
    status: async () => freeStatus(),
    pending: async () => ({
      pending: false,
      count: 0,
      lastError: "MEMBERSHIP_CONFLICT",
      origin: "auto",
    }),
  });
  await autoHarness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(autoHarness.store.error, null);
  assert.equal(
    readLastErrorAck(autoStorage, "kl1accounta"),
    null,
  );
  assert.equal(
    membershipPageState(autoHarness.store, autoHarness.clock.value, true),
    "FREE",
  );
  assert.equal(autoHarness.store.conflictHint, null);
  autoHarness.controller.stop();

  const manualStorage = memoryStorage();
  const manual = makeHarness({
    storage: manualStorage,
    status: async () => freeStatus(),
    pending: async () => ({
      pending: false,
      count: 0,
      lastError: "MEMBERSHIP_CONFLICT",
      origin: "manual",
      conflictHint: { kind: "purchase", at: now - 1_000 },
    }),
    adapter: {
      subscriptionAudit: async () => ({
        chains: [
          {
            originalTransactionId: "orig-legacy",
            productId: MEMBERSHIP_PRODUCT_IDS.annual,
            state: "active",
          },
        ],
      }),
      ownershipCheck: async (ids) => ({
        results: ids.map((originalTransactionId) => ({
          originalTransactionId,
          status: "bound_other" as const,
        })),
      }),
    },
  });
  await manual.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(
    manual.store.error,
    null,
    "legacy manual conflict never pre-shows the old error banner",
  );
  assert.equal(
    readLastErrorAck(manualStorage, "kl1accounta"),
    null,
  );
  assert.equal(membershipTopState(manual.store, manual.clock.value), "FREE");
  assert.equal(
    membershipPageState(manual.store, manual.clock.value, true),
    "BLOCKED",
  );
  assert.equal(manual.store.ownershipConflict?.kind, "active_other");
  assert.equal(manual.store.ownershipConflict?.confirmed, true);
  assert.equal(manual.store.ownershipConflict?.detectedVia, "preflight");
  assert.equal(manual.store.purchaseConflict, null);
  assert.equal(manual.store.conflictHint?.kind, "purchase");
  manual.controller.stop();
  t.mock.timers.reset();
});

test("slow pending summary releases flow ownership without clobbering a newer flow", async () => {
  for (const mode of ["purchase", "restore"] as const) {
    let slow = false;
    let slowCalls = 0;
    let slowRequested!: () => void;
    const slowRequestedPromise = new Promise<void>((resolve) => {
      slowRequested = resolve;
    });
    let resolveSlowSummary!: (summary: PendingMembershipSummary) => void;
    const slowSummary = new Promise<PendingMembershipSummary>((resolve) => {
      resolveSlowSummary = resolve;
    });
    let submits = 0;
    let resolveSecondSubmit!: (status: MembershipStatus) => void;
    const harness = makeHarness({
      status: async () => freeStatus(),
      adapter: {
        restore: async () => ({
          transactionIds: [],
          originalTransactionIds: ["orig-slow"],
        }),
      },
      pending: () => {
        if (!slow) {
          return Promise.resolve({ pending: false, count: 0 });
        }
        slowCalls += 1;
        if (slowCalls === 1) {
          slowRequested();
          return slowSummary;
        }
        return Promise.resolve({ pending: false, count: 0 });
      },
      submit: () => {
        submits += 1;
        if (submits === 1) {
          slow = true;
          return Promise.reject({ code: "VAULT_LOCKED" });
        }
        return new Promise<MembershipStatus>((resolve) => {
          resolveSecondSubmit = resolve;
        });
      },
    });
    await harness.controller.refreshNow();
    await flush();
    const first =
      mode === "purchase"
        ? harness.controller.purchase("annual")
        : harness.controller.restore();
    await slowRequestedPromise;
    await flush();
    assert.equal(harness.store.operation?.phase, "CONFIRMING", mode);
    assert.equal(
      harness.controller.shouldSkipAutoDrainTransaction("tx-1"),
      false,
      `${mode}: slow summary does not hold the flow gate`,
    );

    harness.controller.syncSession({ loggedIn: true, address: "kl1accountb" });
    await flush();
    await harness.controller.refreshNow();
    await flush();
    const second =
      mode === "purchase"
        ? harness.controller.purchase("annual")
        : harness.controller.restore();
    for (let i = 0; i < 20 && submits < 2; i += 1) {
      await flush();
    }
    assert.equal(submits, 2, `${mode}: second flow reached StoreKit`);
    assert.equal(
      harness.controller.shouldSkipAutoDrainTransaction("tx-2"),
      true,
      `${mode}: second flow owns the gate`,
    );
    resolveSlowSummary({ pending: false, count: 0 });
    await first;
    assert.equal(
      harness.controller.shouldSkipAutoDrainTransaction("tx-2"),
      true,
      `${mode}: stale finally must not clear the newer flow`,
    );
    resolveSecondSubmit(activeStatus());
    await second;
    await flush();
    assert.equal(
      harness.controller.shouldSkipAutoDrainTransaction("tx-2"),
      false,
      `${mode}: newer flow releases its own ownership`,
    );
    harness.controller.stop();
  }
});

test("manual purchase and restore block auto-drain claiming transactions until the flow ends", async () => {
  let resolveSubmit: ((status: MembershipStatus) => void) | undefined;
  let submits = 0;
  const harness = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      takePendingTransactions: async () => [
        { transactionId: "tx-1", originalTransactionId: "orig-1" },
      ],
    },
    submit: () => {
      submits += 1;
      return new Promise<MembershipStatus>((resolve) => {
        resolveSubmit = resolve;
      });
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const autoDrain = {
    shouldSkip: (transactionId: string) =>
      harness.controller.shouldSkipAutoDrainTransaction(transactionId),
    recordPermanentFailure: (transactionId: string, code: string) =>
      harness.controller.recordAutoDrainPermanentFailure(transactionId, code),
  };
  const purchase = harness.controller.purchase("annual");
  await flush();
  await flush();
  await flush();
  assert.equal(submits, 1, "manual submit started");
  assert.equal(
    harness.controller.shouldSkipAutoDrainTransaction("tx-1"),
    true,
    "the manual flow owns the transaction",
  );
  const skipped = await drainPendingStoreTransactions({
    core: harness.core,
    platform: harness.platform,
    autoDrain,
  });
  assert.equal(skipped.submitted, 0);
  assert.equal(skipped.pendingConfirmation, false);
  assert.equal(submits, 1, "auto drain must not claim the manual transaction");
  resolveSubmit?.(activeStatus());
  await purchase;
  await flush();
  assert.equal(harness.controller.shouldSkipAutoDrainTransaction("tx-1"), false);
  harness.controller.recordAutoDrainPermanentFailure("tx-rejected", "INVALID_INPUT");
  assert.equal(
    harness.controller.shouldSkipAutoDrainTransaction("tx-rejected"),
    true,
    "session dedupe resumes after the manual flow",
  );
  harness.controller.stop();

  // Manual restore holds the same flow lock.
  let resolveRestore: ((status: MembershipStatus) => void) | undefined;
  const restoreHarness = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: ["orig-restore"],
      }),
    },
    submit: () =>
      new Promise<MembershipStatus>((resolve) => {
        resolveRestore = resolve;
      }),
  });
  await restoreHarness.controller.refreshNow();
  await flush();
  const restore = restoreHarness.controller.restore();
  await flush();
  await flush();
  await flush();
  assert.equal(
    restoreHarness.controller.shouldSkipAutoDrainTransaction("orig-restore"),
    true,
  );
  resolveRestore?.(activeStatus());
  await restore;
  await flush();
  assert.equal(
    restoreHarness.controller.shouldSkipAutoDrainTransaction("orig-restore"),
    false,
  );
  restoreHarness.controller.stop();
});

test("manual VaultLocked keeps CONFIRMING with staged pending then cleared+lastError settles INVALID_INPUT and stops polling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let summary: PendingMembershipSummary = { pending: false, count: 0 };
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === "string") {
      logs.push(args[0]);
    }
    originalLog.apply(console, args);
  };
  try {
    const harness = makeHarness({
      status: async () => freeStatus(),
      pending: async () => summary,
      submit: async () => {
        summary = {
          pending: true,
          count: 1,
          kind: "purchase",
          productId: MEMBERSHIP_PRODUCT_IDS.annual,
          fromEntitlement: "free",
          origin: "manual",
        };
        throw { code: "VAULT_LOCKED" };
      },
    });
    await harness.controller.refreshNow();
    await flush();
    const outcome = await harness.controller.purchase("annual");
    assert.equal(outcome?.result, "purchased");
    if (outcome?.result === "purchased") {
      assert.equal(outcome.pendingConfirmation, true);
    }
    await flush();
    await flush();
    assert.equal(harness.store.operation?.phase, "CONFIRMING");
    assert.equal(harness.store.operation?.origin, "local");
    assert.equal(harness.store.pendingSummary?.pending, true);
    assert.equal(membershipTopState(harness.store, harness.clock.value), "PROCESSING");
    assert.equal(harness.controller.isPolling(), true);

    summary = { pending: false, count: 0, lastError: "INVALID_INPUT" };
    harness.controller.handlePendingEvent();
    await flush();
    await flush();
    await flush();
    await flush();
    assert.equal(harness.store.operation, null);
    assert.equal(harness.controller.isPolling(), false);
    assert.equal(harness.store.error?.code, "INVALID_INPUT");
    assert.equal(harness.store.error?.scope, "purchase");
    assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
    assert.equal(
      membershipErrorStrings(harness.store.error?.code, "en"),
      MEMBERSHIP_STRINGS.en.errorValidation,
    );
    assert.equal(
      readLastErrorAck(harness.storage as MembershipStorage, "kl1accounta"),
      "INVALID_INPUT",
    );
    assert.ok(
      logs.some(
        (line) =>
          line.startsWith("[keel] iap stage=js_submit_err") &&
          line.includes("code=VAULT_LOCKED") &&
          line.includes("pending_confirmation=true"),
      ),
    );
    assert.ok(
      logs.some((line) => line.includes("stage=ui_state old=PROCESSING new=FREE")),
    );
    const joined = logs.join("\n");
    for (const secret of ["tx-1", "orig-1", "app-token", "kl1accounta"]) {
      assert.equal(joined.includes(secret), false, `log leaked ${secret}`);
    }
    harness.controller.stop();
  } finally {
    console.log = originalLog;
    t.mock.timers.reset();
  }
});

test("manual INVALID_INPUT submit clears CONFIRMING and surfaces the validation copy", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const harness = makeHarness({
    status: async () => freeStatus(),
    submit: async () => {
      throw { code: "INVALID_INPUT" };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.purchase("annual");
  assert.equal(outcome, null);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(harness.store.error?.code, "INVALID_INPUT");
  assert.equal(harness.store.error?.scope, "purchase");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  assert.equal(
    membershipErrorStrings(harness.store.error?.code, "zh-Hans"),
    MEMBERSHIP_STRINGS["zh-Hans"].errorValidation,
  );
  harness.controller.stop();
  t.mock.timers.reset();
});

test("VaultLocked with no pending entry clears CONFIRMING and shows the generic failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === "string") {
      logs.push(args[0]);
    }
    originalLog.apply(console, args);
  };
  try {
    const harness = makeHarness({
      status: async () => freeStatus(),
      pending: async () => ({ pending: false, count: 0 }),
      submit: async () => {
        throw { code: "VAULT_LOCKED" };
      },
    });
    await harness.controller.refreshNow();
    await flush();
    const outcome = await harness.controller.purchase("annual");
    assert.equal(outcome?.result, "purchased");
    if (outcome?.result === "purchased") {
      assert.equal(outcome.pendingConfirmation, true);
    }
    await flush();
    await flush();
    assert.equal(harness.store.operation, null);
    assert.equal(harness.controller.isPolling(), false);
    assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
    assert.equal(harness.store.error?.scope, "purchase");
    assert.equal(harness.store.error?.code, "VAULT_LOCKED");
    assert.equal(
      membershipErrorStrings(harness.store.error?.code, "en"),
      MEMBERSHIP_STRINGS.en.errorGeneric,
    );
    assert.equal(
      membershipErrorStrings(harness.store.error?.code, "zh-Hans"),
      MEMBERSHIP_STRINGS["zh-Hans"].errorGeneric,
    );
    assert.ok(
      logs.some((line) => line.includes("reason=no_pending_error")),
      "diagnostics record the no-pending settlement",
    );
    harness.controller.stop();
  } finally {
    console.log = originalLog;
    t.mock.timers.reset();
  }
});

test("VaultLocked with an unreadable pending summary keeps CONFIRMING", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let calls = 0;
  const harness = makeHarness({
    status: async () => freeStatus(),
    pending: async () => {
      calls += 1;
      if (calls === 1) {
        return { pending: false, count: 0 };
      }
      throw new Error("pending store unreadable");
    },
    submit: async () => {
      throw { code: "VAULT_LOCKED" };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.purchase("annual");
  assert.equal(outcome?.result, "purchased");
  await flush();
  await flush();
  assert.equal(harness.store.operation?.phase, "CONFIRMING");
  assert.equal(harness.store.operation?.origin, "local");
  assert.equal(membershipTopState(harness.store, harness.clock.value), "PROCESSING");
  assert.equal(harness.store.error, null);
  assert.equal(harness.controller.isPolling(), true);
  harness.controller.stop();
  t.mock.timers.reset();
});

test("restore VaultLocked with no pending entry settles the restore operation with the generic failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const harness = makeHarness({
    status: async () => freeStatus(),
    pending: async () => ({ pending: false, count: 0 }),
    adapter: {
      restore: async () => ({
        transactionIds: [],
        originalTransactionIds: ["orig-restore-empty"],
      }),
    },
    submit: async () => {
      throw { code: "VAULT_LOCKED" };
    },
  });
  await harness.controller.refreshNow();
  await flush();
  const outcome = await harness.controller.restore();
  assert.equal(outcome?.pendingConfirmation, true);
  await flush();
  await flush();
  assert.equal(harness.store.operation, null);
  assert.equal(harness.controller.isPolling(), false);
  assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
  assert.equal(harness.store.error?.scope, "restore");
  assert.equal(harness.store.error?.code, "VAULT_LOCKED");
  assert.equal(
    membershipErrorStrings(harness.store.error?.code, "en"),
    MEMBERSHIP_STRINGS.en.errorGeneric,
  );
  harness.controller.stop();
  t.mock.timers.reset();
});

test("#22 sticky purchase conflict survives probe confirmation, unbound/owned audits and probe failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const run = async (mode: "confirm" | "unbound" | "owned" | "fail") => {
    let after = false;
    const harness = makeHarness({
      status: async () => freeStatus(),
      adapter: {
        subscriptionAudit: async () => {
          if (!after) {
            return { chains: [] };
          }
          if (mode === "fail") {
            throw { code: "APPSTORE_UNAVAILABLE" };
          }
          return {
            chains: [
              {
                originalTransactionId: "orig-1",
                productId: MEMBERSHIP_PRODUCT_IDS.annual,
                state:
                  mode === "confirm" || mode === "unbound"
                    ? ("active" as const)
                    : ("expired" as const),
              },
            ],
          };
        },
        ownershipCheck: async (ids) => ({
          results: ids.map((originalTransactionId) => ({
            originalTransactionId,
            status:
              mode === "unbound"
                ? ("unbound" as const)
                : mode === "owned"
                  ? ("owned_current" as const)
                  : ("bound_other" as const),
          })),
        }),
        manageSubscriptions: async () => {
          throw { code: "NETWORK" };
        },
      },
      submit: async () => {
        throw { code: "MEMBERSHIP_CONFLICT" };
      },
    });
    await harness.controller.refreshNow();
    await flush();
    const outcome = await harness.controller.purchase("annual");
    assert.equal(outcome, null);
    await flush();
    assert.equal(harness.store.error, null);
    assert.equal(harness.store.notice, null);
    assert.equal(harness.store.purchaseConflict?.confirmed, false);
    assert.equal(harness.store.purchaseConflict?.detectedVia, "purchase");
    assert.equal(harness.store.ownershipConflict?.confirmed, false);
    assert.equal(harness.store.ownershipConflict?.detectedVia, "purchase");
    assert.equal(harness.store.conflictHint?.kind, "purchase");
    assert.equal(
      membershipPageState(harness.store, harness.clock.value, true),
      "BLOCKED",
    );
    assert.equal(membershipTopState(harness.store, harness.clock.value), "FREE");
    after = true;
    const rechecked = await harness.controller.recheckEntitlement();
    await flush();
    if (mode === "confirm") {
      assert.equal(rechecked.result, "done");
      assert.equal(rechecked.conflict, "active_other");
      assert.equal(harness.store.ownershipConflict?.kind, "active_other");
      assert.equal(harness.store.ownershipConflict?.confirmed, true);
      assert.equal(harness.store.ownershipConflict?.detectedVia, "purchase");
      assert.equal(harness.store.purchaseConflict?.kind, "active_other");
      assert.equal(harness.store.purchaseConflict?.confirmed, true);
    } else {
      // unbound / owned_current / probe failure never clear the sticky #22
      // prompt or drop back to a purchasable FREE (including #8a).
      assert.equal(harness.store.purchaseConflict?.confirmed, false);
      assert.equal(harness.store.ownershipConflict?.confirmed, false);
      assert.equal(
        rechecked.result,
        mode === "fail" ? "failed" : "done",
      );
    }
    assert.equal(
      membershipPageState(harness.store, harness.clock.value, true),
      "BLOCKED",
    );
    assert.equal(harness.store.conflictHint?.kind, "purchase");
    assert.equal(harness.store.unboundState, null);
    assert.equal(harness.store.error, null);
    assert.equal(harness.store.notice, null);
    // Blocked pages refuse purchase/restore and a management failure stays
    // scoped inside the conflict without clearing it.
    assert.equal(await harness.controller.purchase("annual"), null);
    assert.equal(await harness.controller.restore(), null);
    assert.equal(harness.calls.purchase.length, 1);
    assert.equal(harness.calls.restore, 0);
    await harness.controller.openManagement();
    assert.deepEqual(harness.store.error, {
      scope: "management",
      code: "NETWORK",
    });
    assert.equal(harness.store.ownershipConflict?.detectedVia, "purchase");
    assert.equal(
      harness.store.purchaseConflict?.confirmed,
      mode === "confirm",
    );
    assert.equal(
      membershipPageState(harness.store, harness.clock.value, true),
      "BLOCKED",
    );
    harness.controller.stop();
  };
  for (const mode of ["confirm", "unbound", "owned", "fail"] as const) {
    await run(mode);
  }
  t.mock.timers.reset();
});

test("Android and non-purchasable hosts never probe or write ownership conflict state", async () => {
  const storage = memoryStorage();
  const store = createMembershipStore();
  const calls = { status: 0, audit: 0, ownership: 0 };
  const adapter = {
    products: async () => ALL_PRODUCTS,
    purchase: async () => ({
      result: "purchased" as const,
      transactionId: "tx-1",
      originalTransactionId: "orig-1",
    }),
    restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [],
    subscriptionAudit: async () => {
      calls.audit += 1;
      return { chains: [] };
    },
    ownershipCheck: async () => {
      calls.ownership += 1;
      return { results: [] };
    },
  };
  const platform = {
    kind: "android",
    purchases: adapter,
    getAppState: () => "active",
    subscribeAppState: () => () => {},
  };
  const core = {
    membershipStatus: async () => {
      calls.status += 1;
      return freeStatus();
    },
    membershipAppAccountToken: async () => ({ token: "app-token" }),
    membershipSubmitAppstore: async () => freeStatus(),
  };
  const controller = new MembershipController({
    store,
    core: core as never,
    platform: platform as never,
    storage,
    now: () => now,
  });
  controller.start();
  controller.syncSession({ loggedIn: true, address: "kl1accounta" });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  await controller.refreshNow();
  await flush();
  await flush();
  assert.equal(controller.canPurchase(), false);
  assert.equal(controller.pageState(now), "FREE");
  assert.equal(membershipTopState(store, now), "FREE");
  assert.equal(store.entitlementProbe.status, "idle");
  assert.equal(store.ownershipConflict, null);
  assert.equal(store.purchaseConflict, null);
  assert.equal(store.unboundState, null);
  assert.equal(calls.audit, 0);
  assert.equal(calls.ownership, 0);
  assert.equal(calls.status, 1);
  assert.equal(
    (await controller.runEntitlementProbe({ sync: true, reason: "recheck" }))
      .result,
    "skipped",
  );
  assert.equal((await controller.recheckEntitlement()).result, "skipped");
  assert.equal(await controller.purchase("annual"), null);
  assert.equal(await controller.restore(), null);
  assert.equal(calls.audit, 0);
  assert.equal(calls.ownership, 0);
  assert.equal(calls.status, 1);
  assert.equal(controller.pageState(now), "FREE");
  assert.equal(store.ownershipConflict, null);
  assert.equal(store.entitlementProbe.status, "idle");
  controller.stop();
});

test("openManagement failure keeps confirmed conflict intact and records management-scope error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const harness = makeHarness({
    status: async () => freeStatus(),
    adapter: {
      subscriptionAudit: async () => ({
        chains: [
          {
            originalTransactionId: "orig-1",
            productId: MEMBERSHIP_PRODUCT_IDS.annual,
            state: "expired",
          },
        ],
      }),
      ownershipCheck: async (ids) => ({
        results: ids.map((originalTransactionId) => ({
          originalTransactionId,
          status: "bound_other" as const,
        })),
      }),
      manageSubscriptions: async () => {
        throw { code: "APPSTORE_UNAVAILABLE" };
      },
    },
  });
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "BLOCKED",
  );
  assert.equal(harness.store.ownershipConflict?.kind, "expired_other");
  assert.equal(harness.store.ownershipConflict?.confirmed, true);
  await harness.controller.openManagement();
  assert.deepEqual(harness.store.error, {
    scope: "management",
    code: "APPSTORE_UNAVAILABLE",
  });
  assert.equal(harness.store.ownershipConflict?.kind, "expired_other");
  assert.equal(harness.store.ownershipConflict?.confirmed, true);
  assert.equal(harness.store.conflictHint, null);
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "BLOCKED",
  );
  harness.controller.stop();
  t.mock.timers.reset();
});

test("PLUS switch 409 keeps its switch hint across PLUS; PLUS→FREE bound_other shows #22 and a clean probe clears it", async () => {
  let current = activeStatus({
    tier: "annual",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
  });
  let hint: { kind: "purchase" | "switch" | "restore" | "unknown"; at: number } | undefined;
  let cleared = 0;
  let auditChains: Array<{
    originalTransactionId: string;
    productId: string;
    state: "active" | "expired";
  }> = [];
  const harness = makeHarness({
    status: async () => current,
    submit: async () => {
      throw { code: "MEMBERSHIP_CONFLICT" };
    },
    pending: async () => ({
      pending: false,
      count: 0,
      ...(hint ? { conflictHint: hint } : {}),
    }),
    adapter: {
      recordConflictHint: async (kind) => {
        hint = { kind, at: harness.clock.value };
      },
      clearConflictHint: async () => {
        cleared += 1;
        hint = undefined;
      },
      subscriptionAudit: async () => ({ chains: auditChains }),
      ownershipCheck: async (ids) => ({
        results: ids.map((originalTransactionId) => ({
          originalTransactionId,
          status: "bound_other" as const,
        })),
      }),
    },
  });
  await harness.controller.refreshNow();
  await flush();
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "PLUS",
  );
  const outcome = await harness.controller.purchase("quarterly");
  assert.equal(outcome, null);
  await flush();
  // PLUS stays; only the non-blocking error and a persisted switch hint remain.
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "PLUS",
  );
  assert.deepEqual(harness.store.error, {
    scope: "purchase",
    code: "MEMBERSHIP_CONFLICT",
  });
  assert.equal(harness.store.ownershipConflict === null, true);
  assert.equal(harness.store.purchaseConflict, null);
  assert.equal(hint?.kind, "switch");
  assert.equal(cleared, 0, "PLUS never clears the persisted switch hint");

  // PLUS ends → FREE; the next probe confirms bound_other and the retained
  // switch hint attaches the #22 strong prompt.
  current = freeStatus();
  auditChains = [
    {
      originalTransactionId: "orig-switch",
      productId: MEMBERSHIP_PRODUCT_IDS.annual,
      state: "active",
    },
  ];
  await harness.controller.refreshNow();
  await flush();
  await flush();
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "BLOCKED",
  );
  assert.equal(harness.store.ownershipConflict?.kind, "active_other");
  assert.equal(harness.store.ownershipConflict?.confirmed, true);
  assert.equal(harness.store.conflictHint?.kind, "switch");
  assert.equal(harness.store.purchaseConflict, null);
  assert.equal(hint?.kind, "switch", "persisted switch hint stays until a clean probe");

  // A later clean probe clears both the in-memory and persisted hint.
  auditChains = [];
  harness.clock.value += 1_000;
  const rechecked = await harness.controller.recheckEntitlement();
  assert.equal(rechecked.result, "done");
  await flush();
  assert.equal(
    membershipPageState(harness.store, harness.clock.value, true),
    "FREE",
  );
  assert.equal(harness.store.conflictHint, null);
  assert.equal(hint, undefined, "clean probe clears the persisted hint");
  assert.ok(cleared >= 1);
  harness.controller.stop();
});
