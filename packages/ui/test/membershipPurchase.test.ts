import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type {
  AppStoreVerifyRequest,
  MembershipStatus,
  OwnershipCheckStatus,
  PendingMembershipContext,
  PendingMembershipSummary,
  PendingPurchaseTransaction,
  PlatformAdapter,
  PurchaseAdapter,
  PurchaseProduct,
  SubscriptionAuditChain,
  SubscriptionAuditResult,
  SubscriptionAuditState,
} from "@keel/contracts";

import {
  MEMBERSHIP_PRODUCT_IDS,
} from "@keel/contracts";

import {
  MEMBERSHIP_STRINGS,
  membershipErrorStrings,
  membershipStrings,
} from "../src/membershipI18n.ts";
import {
  MembershipFlowError,
  MembershipController,
  canPurchaseMembership,
  drainPendingStoreTransactions,
  indexMembershipProducts,
  isPermanentMembershipError,
  membershipErrorCode,
  membershipProductsView,
  observeVaultUnlocks,
  openMembershipManagement,
  purchaseMembershipPlan,
  restoreMembershipPurchases,
  startPendingStoreDrain,
  type PendingStoreOutcome,
} from "../src/membershipPurchase.ts";
import { createMembershipStore, membershipPageState } from "../src/membershipState.ts";
import type { VaultCoreClient } from "../src/types.ts";

function status(overrides: Partial<MembershipStatus> = {}): MembershipStatus {
  return { active: true, until: 4_000_000, tier: "annual", source: "ios", ...overrides };
}

function product(
  id: string,
  periodUnit: PurchaseProduct["periodUnit"],
  displayPrice = "$1.00",
): PurchaseProduct {
  return { id, periodUnit, displayPrice };
}

function fakePlatform(
  adapter: PurchaseAdapter | undefined,
  kind: PlatformAdapter["kind"] = "ios",
): Pick<
  PlatformAdapter,
  "kind" | "purchases" | "getAppState" | "subscribeAppState"
> {
  return {
    kind,
    ...(adapter ? { purchases: adapter } : {}),
    getAppState: () => "active",
    subscribeAppState: () => () => undefined,
  };
}

function fakeAdapter(overrides: Partial<PurchaseAdapter> = {}): PurchaseAdapter {
  return {
    products: async () => [],
    purchase: async () => ({ result: "cancelled" }),
    restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    manageSubscriptions: async () => undefined,
    takePendingTransactions: async () => [],
    ...overrides,
  };
}

interface CoreSpy {
  core: {
    membershipStatus: () => Promise<MembershipStatus>;
    membershipAppAccountToken: () => Promise<{ token: string }>;
    membershipSubmitAppstore: (
      request: AppStoreVerifyRequest,
    ) => Promise<MembershipStatus>;
  };
  calls: {
    token: number;
    submit: AppStoreVerifyRequest[];
    status: number;
  };
}

function coreSpy(
  options: {
    token?: string;
    submitError?: unknown;
    statusError?: unknown;
    confirm?: MembershipStatus;
  } = {},
): CoreSpy {
  const calls = { token: 0, submit: [] as AppStoreVerifyRequest[], status: 0 };
  return {
    calls,
    core: {
      membershipAppAccountToken: async () => {
        calls.token += 1;
        return { token: options.token ?? "app-token" };
      },
      membershipSubmitAppstore: async (request) => {
        calls.submit.push(request);
        if (options.submitError !== undefined) {
          throw options.submitError;
        }
        return status();
      },
      membershipStatus: async () => {
        calls.status += 1;
        if (options.statusError !== undefined) {
          throw options.statusError;
        }
        return options.confirm ?? status({ until: 9_000_000 });
      },
    },
  };
}

test("store products map onto plans by billing period, not by product id", () => {
  const indexed = indexMembershipProducts([
    product("custom.q", "quarter", "$105.99"),
    product("keel.membership.annual", "year", "$359.99"),
  ]);
  assert.equal(indexed.quarterly?.id, "custom.q");
  assert.equal(indexed.annual?.displayPrice, "$359.99");
  assert.deepEqual(membershipProductsView(indexed), {
    quarterly: { displayPrice: "$105.99" },
    annual: { displayPrice: "$359.99" },
  });
  assert.equal(membershipProductsView(null), null);
  assert.equal(membershipProductsView({}), null);
});

test("purchases stay iOS-only and require the adapter and core commands", () => {
  const adapter = fakeAdapter();
  const core = coreSpy().core;
  assert.equal(canPurchaseMembership(fakePlatform(adapter, "ios"), core), true);
  assert.equal(
    canPurchaseMembership(fakePlatform(adapter, "android"), core),
    false,
  );
  assert.equal(
    canPurchaseMembership(fakePlatform(adapter, "macos"), core),
    false,
  );
  assert.equal(canPurchaseMembership(fakePlatform(undefined, "ios"), core), false);
  assert.equal(
    canPurchaseMembership(fakePlatform(adapter, "ios"), {}),
    false,
  );
});

test("a successful purchase runs token → purchase → submit → GET confirm", async () => {
  const calls: string[] = [];
  const adapter = fakeAdapter({
    purchase: async (productId, appAccountToken) => {
      calls.push(`purchase:${productId}:${appAccountToken}`);
      return {
        result: "purchased",
        transactionId: "tx-1",
        originalTransactionId: "orig-1",
      };
    },
  });
  const spy = coreSpy({ confirm: status({ until: 9_000_000 }) });
  const outcome = await purchaseMembershipPlan("annual", {
    core: spy.core,
    platform: fakePlatform(adapter),
    products: { annual: product("actual.annual", "year", "$359.99") },
  });
  assert.equal(outcome.result, "purchased");
  if (outcome.result === "purchased") {
    assert.equal(outcome.pendingConfirmation, false);
    assert.equal(outcome.status?.until, 9_000_000);
  }
  assert.deepEqual(spy.calls.submit, [{ transactionId: "tx-1" }]);
  assert.equal(spy.calls.status, 1);
  assert.deepEqual(calls, ["purchase:actual.annual:app-token"]);
});

test("without loaded products the purchase falls back to the contract id", async () => {
  const ids: string[] = [];
  const adapter = fakeAdapter({
    purchase: async (productId) => {
      ids.push(productId);
      return { result: "cancelled" };
    },
  });
  const spy = coreSpy();
  const outcome = await purchaseMembershipPlan("quarterly", {
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.deepEqual(outcome, { result: "cancelled" });
  assert.deepEqual(ids, [MEMBERSHIP_PRODUCT_IDS.quarterly]);
  assert.equal(spy.calls.submit.length, 0);
});

test("cancelled and pending purchases never submit a transaction", async () => {
  const spy = coreSpy();
  for (const result of ["cancelled", "pending"] as const) {
    const adapter = fakeAdapter({
      purchase: async () => ({ result }),
    });
    const outcome = await purchaseMembershipPlan("annual", {
      core: spy.core,
      platform: fakePlatform(adapter),
    });
    assert.deepEqual(outcome, { result });
  }
  assert.equal(spy.calls.submit.length, 0);
  assert.equal(spy.calls.status, 0);
});

test("a transient submission failure reports a staged confirmation", async () => {
  const adapter = fakeAdapter({
    purchase: async () => ({
      result: "purchased",
      transactionId: "tx-net",
      originalTransactionId: "orig-net",
    }),
  });
  const spy = coreSpy({ submitError: { code: "NETWORK" } });
  const outcome = await purchaseMembershipPlan("annual", {
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.deepEqual(outcome, {
    result: "purchased",
    status: null,
    pendingConfirmation: true,
  });
  assert.equal(spy.calls.status, 0);
});

test("permanent submission failures reject with their code (409/400)", async () => {
  for (const code of ["MEMBERSHIP_CONFLICT", "INVALID_INPUT"]) {
    const adapter = fakeAdapter({
      purchase: async () => ({
        result: "purchased",
        transactionId: "tx-perm",
        originalTransactionId: "orig-perm",
      }),
    });
    const spy = coreSpy({ submitError: { code } });
    await assert.rejects(
      () =>
        purchaseMembershipPlan("annual", {
          core: spy.core,
          platform: fakePlatform(adapter),
        }),
      (failure: unknown) => membershipErrorCode(failure) === code,
    );
    assert.equal(
      membershipErrorStrings(code),
      code === "MEMBERSHIP_CONFLICT"
        ? MEMBERSHIP_STRINGS.en.errorConflict
        : MEMBERSHIP_STRINGS.en.errorValidation,
    );
  }
  assert.equal(isPermanentMembershipError({ code: "MEMBERSHIP_CONFLICT" }), true);
  assert.equal(isPermanentMembershipError({ code: "INVALID_INPUT" }), true);
  assert.equal(isPermanentMembershipError({ code: "NETWORK" }), false);
  assert.equal(isPermanentMembershipError(undefined), false);
});

test("error codes normalize strings, objects and flow errors", () => {
  assert.equal(membershipErrorCode("NETWORK"), "NETWORK");
  assert.equal(membershipErrorCode({ code: "AUTH_FAILED" }), "AUTH_FAILED");
  assert.equal(membershipErrorCode(new MembershipFlowError("INTERNAL")), "INTERNAL");
  assert.equal(membershipErrorCode(new Error("boom")), "INTERNAL");
  assert.equal(
    membershipErrorStrings("NETWORK"),
    MEMBERSHIP_STRINGS.en.errorNetwork,
  );
  assert.equal(
    membershipErrorStrings("NETWORK", "zh-Hans"),
    MEMBERSHIP_STRINGS["zh-Hans"].errorNetwork,
  );
});

test("restore submits each original transaction once and drains pending updates", async () => {
  const submitted: AppStoreVerifyRequest[] = [];
  const adapter = fakeAdapter({
    restore: async () => ({
      transactionIds: ["tx-a", "tx-b"],
      originalTransactionIds: [" orig-1 ", "orig-1", "", "orig-2"],
    }),
    takePendingTransactions: async (): Promise<PendingPurchaseTransaction[]> => [
      { transactionId: "tx-update-1", originalTransactionId: "orig-3" },
      { transactionId: "tx-update-1", originalTransactionId: "orig-3" },
    ],
  });
  const spy = coreSpy({ confirm: status({ until: 12_000_000 }) });
  spy.core.membershipSubmitAppstore = async (request) => {
    submitted.push(request);
    return status({ until: 5_000_000 });
  };
  const outcome = await restoreMembershipPurchases({
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.deepEqual(submitted, [
    { originalTransactionId: "orig-1" },
    { originalTransactionId: "orig-2" },
    { transactionId: "tx-update-1" },
  ]);
  assert.equal(outcome.submitted, 3);
  assert.equal(outcome.pendingConfirmation, false);
  assert.equal(outcome.status?.until, 12_000_000);
  assert.equal(spy.calls.status, 1);
});

test("restore with nothing to restore does not call the server", async () => {
  const adapter = fakeAdapter();
  const spy = coreSpy();
  const outcome = await restoreMembershipPurchases({
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.deepEqual(outcome, {
    submitted: 0,
    pendingConfirmation: false,
    status: null,
  });
  assert.equal(spy.calls.submit.length, 0);
  assert.equal(spy.calls.status, 0);
});

test("restore reports staged confirmation when submission is transient", async () => {
  const adapter = fakeAdapter({
    restore: async () => ({
      transactionIds: [],
      originalTransactionIds: ["orig-net"],
    }),
  });
  const spy = coreSpy({ submitError: { code: "NETWORK" } });
  const outcome = await restoreMembershipPurchases({
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.equal(outcome.submitted, 0);
  assert.equal(outcome.pendingConfirmation, true);
});

test("restore submits later originals but a conflict is never swallowed by submitted>0", async () => {
  const submitted: AppStoreVerifyRequest[] = [];
  const adapter = fakeAdapter({
    restore: async () => ({
      transactionIds: [],
      originalTransactionIds: ["orig-bad", "orig-good"],
    }),
  });
  const spy = coreSpy({ confirm: status({ until: 12_000_000 }) });
  spy.core.membershipSubmitAppstore = async (request) => {
    submitted.push(request);
    if (request.originalTransactionId === "orig-bad") {
      throw { code: "MEMBERSHIP_CONFLICT" };
    }
    return status({ until: 5_000_000 });
  };
  await assert.rejects(
    restoreMembershipPurchases({
      core: spy.core,
      platform: fakePlatform(adapter),
    }),
    (error: unknown) => membershipErrorCode(error) === "MEMBERSHIP_CONFLICT",
  );
  assert.deepEqual(submitted, [
    { originalTransactionId: "orig-bad" },
    { originalTransactionId: "orig-good" },
  ]);
  assert.equal(spy.calls.status, 0);
});

test("restore rejects with the first permanent failure when every original conflicts", async () => {
  const adapter = fakeAdapter({
    restore: async () => ({
      transactionIds: [],
      originalTransactionIds: ["orig-bad", "orig-bad-2"],
    }),
  });
  const spy = coreSpy();
  let calls = 0;
  spy.core.membershipSubmitAppstore = async () => {
    calls += 1;
    throw { code: calls === 1 ? "MEMBERSHIP_CONFLICT" : "INVALID_INPUT" };
  };
  await assert.rejects(
    restoreMembershipPurchases({
      core: spy.core,
      platform: fakePlatform(adapter),
    }),
    (error: unknown) => membershipErrorCode(error) === "MEMBERSHIP_CONFLICT",
  );
  assert.equal(calls, 2);
});

test("restore does not throw when a conflict is paired with a transient staging", async () => {
  const adapter = fakeAdapter({
    restore: async () => ({
      transactionIds: [],
      originalTransactionIds: ["orig-bad", "orig-net"],
    }),
  });
  const spy = coreSpy();
  let calls = 0;
  spy.core.membershipSubmitAppstore = async () => {
    calls += 1;
    if (calls === 1) {
      throw { code: "MEMBERSHIP_CONFLICT" };
    }
    throw { code: "NETWORK" };
  };
  const outcome = await restoreMembershipPurchases({
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.equal(calls, 2);
  assert.equal(outcome.submitted, 0);
  assert.equal(outcome.pendingConfirmation, true);
});

test("restore surfaces a permanent failure from drained pending updates", async () => {
  const adapter = fakeAdapter({
    restore: async () => ({ transactionIds: [], originalTransactionIds: [] }),
    takePendingTransactions: async (): Promise<PendingPurchaseTransaction[]> => [
      { transactionId: "tx-update-bad", originalTransactionId: "orig-update-bad" },
    ],
  });
  const spy = coreSpy();
  spy.core.membershipSubmitAppstore = async () => {
    throw { code: "MEMBERSHIP_CONFLICT" };
  };
  await assert.rejects(
    restoreMembershipPurchases({
      core: spy.core,
      platform: fakePlatform(adapter),
    }),
    (error: unknown) => membershipErrorCode(error) === "MEMBERSHIP_CONFLICT",
  );

  // A transient original staging alongside a rejected pending update keeps
  // the staged confirmation outcome instead of throwing.
  const staged = coreSpy();
  staged.core.membershipSubmitAppstore = async (request) => {
    if (request.originalTransactionId) {
      throw { code: "NETWORK" };
    }
    throw { code: "INVALID_INPUT" };
  };
  const stagedAdapter = fakeAdapter({
    restore: async () => ({
      transactionIds: [],
      originalTransactionIds: ["orig-net"],
    }),
    takePendingTransactions: async (): Promise<PendingPurchaseTransaction[]> => [
      { transactionId: "tx-update-bad", originalTransactionId: "orig-update-bad" },
    ],
  });
  const outcome = await restoreMembershipPurchases({
    core: staged.core,
    platform: fakePlatform(stagedAdapter),
  });
  assert.equal(outcome.submitted, 0);
  assert.equal(outcome.pendingConfirmation, true);
});

test("pending store updates drain once and tolerate missing adapters", async () => {
  const absent = await drainPendingStoreTransactions({
    core: coreSpy().core,
    platform: fakePlatform(undefined),
  });
  assert.deepEqual(absent, {
    submitted: 0,
    pendingConfirmation: false,
    status: null,
  });
  const noMethod = await drainPendingStoreTransactions({
    core: coreSpy().core,
    platform: fakePlatform({
      ...fakeAdapter(),
      takePendingTransactions: undefined,
    }),
  });
  assert.equal(noMethod.submitted, 0);

  const submitted: AppStoreVerifyRequest[] = [];
  const spy = coreSpy();
  spy.core.membershipSubmitAppstore = async (request) => {
    submitted.push(request);
    return status();
  };
  const adapter = fakeAdapter({
    takePendingTransactions: async () => [
      { transactionId: "tx-1", originalTransactionId: "orig-1" },
      { transactionId: "tx-1", originalTransactionId: "orig-1" },
      { transactionId: "tx-2", originalTransactionId: "orig-2" },
    ],
  });
  const outcome = await drainPendingStoreTransactions({
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.deepEqual(submitted, [
    { transactionId: "tx-1" },
    { transactionId: "tx-2" },
  ]);
  assert.equal(outcome.submitted, 2);
  assert.equal(outcome.pendingConfirmation, false);
});

test("a permanently rejected queued transaction does not block the rest", async () => {
  const submitted: AppStoreVerifyRequest[] = [];
  const spy = coreSpy();
  let call = 0;
  spy.core.membershipSubmitAppstore = async (request) => {
    call += 1;
    submitted.push(request);
    if (call === 1) {
      throw { code: "MEMBERSHIP_CONFLICT" };
    }
    return status();
  };
  const adapter = fakeAdapter({
    takePendingTransactions: async () => [
      { transactionId: "tx-bad", originalTransactionId: "orig-bad" },
      { transactionId: "tx-good", originalTransactionId: "orig-good" },
    ],
  });
  const outcome = await drainPendingStoreTransactions({
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.deepEqual(submitted, [
    { transactionId: "tx-bad" },
    { transactionId: "tx-good" },
  ]);
  assert.equal(outcome.submitted, 1);
  assert.equal(outcome.status?.active, true);
});

test("a pending drain blocked by the locked vault resumes after the unlock notification", async () => {
  let attempts = 0;
  let pendingNotify: (() => void) | undefined;
  const adapter: PurchaseAdapter = {
    ...fakeAdapter(),
    takePendingTransactions: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw { code: "VAULT_LOCKED" };
      }
      return [
        { transactionId: "tx-after-unlock", originalTransactionId: "orig-after-unlock" },
      ];
    },
    subscribePendingTransactions: (listener) => {
      pendingNotify = listener;
      return () => {
        pendingNotify = undefined;
      };
    },
  };
  const platform = {
    kind: "ios" as const,
    purchases: adapter,
    getAppState: () => "active" as const,
    subscribeAppState: () => () => undefined,
  };
  const submitted: AppStoreVerifyRequest[] = [];
  const spy = coreSpy({ confirm: status({ until: 12_000_000 }) });
  spy.core.membershipSubmitAppstore = async (request) => {
    submitted.push(request);
    return status({ until: 5_000_000 });
  };
  const outcomes: PendingStoreOutcome[] = [];
  const controller = startPendingStoreDrain({
    core: spy.core,
    platform,
    onOutcome: (outcome) => outcomes.push(outcome),
    retryDelaysMs: [60_000],
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts, 1, "a locked vault fails closed instead of staging");
  assert.equal(outcomes.length, 0);
  assert.equal(typeof pendingNotify, "function");

  pendingNotify?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts, 2, "unlock notification retries the drain");
  assert.deepEqual(submitted, [{ transactionId: "tx-after-unlock" }]);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].submitted, 1);
  assert.equal(outcomes[0].status?.until, 12_000_000);
  controller.stop();
});

test("a pending drain waits for foreground activation and ignores background events", async () => {
  let attempts = 0;
  let appStateListener: ((state: "active" | "background") => void) | undefined;
  let pendingNotify: (() => void) | undefined;
  const adapter: PurchaseAdapter = {
    ...fakeAdapter(),
    takePendingTransactions: async () => {
      attempts += 1;
      return [{ transactionId: "tx-active", originalTransactionId: "orig-active" }];
    },
    subscribePendingTransactions: (listener) => {
      pendingNotify = listener;
      return () => {
        pendingNotify = undefined;
      };
    },
  };
  const platform = {
    kind: "ios" as const,
    purchases: adapter,
    getAppState: () => "background" as const,
    subscribeAppState: (listener: (state: "active" | "background") => void) => {
      appStateListener = listener;
      return () => {
        appStateListener = undefined;
      };
    },
  };
  const spy = coreSpy({ confirm: status({ until: 7_000_000 }) });
  const outcomes: PendingStoreOutcome[] = [];
  const controller = startPendingStoreDrain({
    core: spy.core,
    platform,
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  pendingNotify?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts, 0, "background notifications and mounts do not drain");
  appStateListener?.("active");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts, 1);
  assert.equal(outcomes.length, 1);
  controller.stop();
});

test("manage opens the store sheet through the adapter", async () => {
  let opened = 0;
  const adapter = fakeAdapter({
    manageSubscriptions: async () => {
      opened += 1;
    },
  });
  await openMembershipManagement(fakePlatform(adapter));
  assert.equal(opened, 1);
  await assert.rejects(
    () => openMembershipManagement(fakePlatform(undefined)),
    MembershipFlowError,
  );
});

test("membership copy carries the new purchase/restore and account strings", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  for (const key of [
    "manageInStore",
    "purchasePendingNotice",
    "purchaseStagedNotice",
    "restoreStagedNotice",
    "upgrade",
    "errorNetwork",
  ] as const) {
    assert.ok(en[key].trim().length > 0, `en.${key}`);
    assert.ok(zh[key].trim().length > 0, `zh.${key}`);
  }
  assert.equal(membershipStrings("fr-FR"), en);
});

const settings = readFileSync(
  new URL("../src/SettingsScreen.tsx", import.meta.url),
  "utf8",
);
const chat = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const account = readFileSync(
  new URL("../src/AccountPage.tsx", import.meta.url),
  "utf8",
);
const page = readFileSync(
  new URL("../src/MembershipPage.tsx", import.meta.url),
  "utf8",
);
const paywall = readFileSync(
  new URL("../src/MembershipPaywall.tsx", import.meta.url),
  "utf8",
);
const provider = readFileSync(
  new URL("../src/CoreProvider.tsx", import.meta.url),
  "utf8",
);
const i18n = readFileSync(
  new URL("../src/membershipI18n.ts", import.meta.url),
  "utf8",
);

test("settings wires purchase, restore, management and staged notices", () => {
  assert.match(settings, /canPurchaseMembership\(platform, core\)/);
  assert.match(settings, /canPurchase=\{membershipCanPurchase\}/);
  assert.doesNotMatch(settings, /canPurchase=\{false\}/);
  assert.match(settings, /products=\{membershipProducts\}/);
  assert.match(settings, /useMembershipController\(\)/);
  assert.match(settings, /membershipProductsView\(/);
  assert.match(settings, /<MembershipPage[\s\S]*?products=\{membershipProducts\}/);
  assert.match(
    settings,
    /<AccountPage[\s\S]*?membershipT=\{accountMembershipT\}[\s\S]*?onOpenMembership=\{/,
  );
  assert.match(settings, /membershipT\.badgeProcessing/);
  assert.match(settings, /membershipT\.processingValue/);
});

test("the paywall uses read-only props and ChatScreen keeps no dead handlers", () => {
  assert.doesNotMatch(chat, /purchaseMembershipPlan\(/);
  assert.doesNotMatch(chat, /restoreMembershipPurchases\(/);
  assert.doesNotMatch(chat, /purchaseFromPaywall|restoreFromPaywall|retryPaywallMembership/);
  assert.doesNotMatch(chat, /paywallBusy|paywallError|paywallCheck\w*Failed|paywallRetrying/);
  assert.doesNotMatch(
    chat,
    /paywallProducts|paywallProductsRequested|paywallResultRef|onUpgrade=|onRestore=|product=/,
  );
  assert.match(
    chat,
    /<MembershipPaywall[\s\S]*?platform=\{platform\.kind\}[\s\S]*?canViewPlans=\{membershipCanPurchase\}[\s\S]*?onOpenMembership=\{onOpenMembership\}[\s\S]*?onClose=\{\(\) => setPaywallOpen\(false\)\}/,
  );
  assert.doesNotMatch(
    paywall,
    /controller\s*\.(purchase|restore|loadProducts)\(|productsView\(\)|purchaseMembershipPlan\(|restoreMembershipPurchases\(/,
  );
});

test("account block shows tier/expiry and gates upgrade to purchasable hosts", () => {
  assert.match(account, /membershipT && onOpenMembership/);
  assert.match(account, /membershipT\.badgePlus/);
  assert.match(account, /membershipT\.badgeFree/);
  assert.match(account, /membershipT\.badgeChecking/);
  assert.match(account, /membershipT\.memberUntil\(membershipUntilLabel\)/);
  assert.match(account, /membershipCanUpgrade/);
  assert.match(account, /membershipT\.upgrade/);
  assert.match(
    settings,
    /membershipCanUpgrade=\{\s*membershipCanPurchase && membershipPage === "FREE"\s*\}/,
  );
  assert.doesNotMatch(account, /\$\d|¥\d/);
});

test("membership page exposes store management and pending notices", () => {
  assert.match(page, /controller\.openManagement\(\)/);
  assert.match(page, /t\.manageInStore/);
  assert.match(page, /t\.manageSubscription/);
  assert.match(page, /store\.notice === "restoreNone"/);
  assert.match(page, /t\.restoreStagedNotice/);
  assert.match(page, /t\.awaitingTitle/);
  assert.doesNotMatch(page, /\$\d|¥\d|https?:\/\//);
  assert.doesNotMatch(paywall, /https?:\/\//);
  assert.doesNotMatch(i18n, /https?:\/\//);
});

test("the provider drains StoreKit Transaction.updates on foreground", () => {
  assert.match(
    provider,
    /drainPendingStoreTransactions\(\{\s*core: client,\s*platform,\s*autoDrain:/,
  );
  assert.match(provider, /shouldSkipAutoDrainTransaction/);
  assert.match(provider, /recordAutoDrainPermanentFailure/);
  assert.match(provider, /platform\.kind !== "ios" \|\| !platform\.purchases/);
  assert.match(provider, /startPendingStoreDrain\(/);
  assert.match(provider, /platform\.subscribeAppState\(/);
});

test("pending drain controller covers unlock events and failed-drain backoff", () => {
  const source = readFileSync(
    new URL("../src/membershipPurchase.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /subscribePendingTransactions\?\.\(/);
  assert.match(source, /PENDING_DRAIN_RETRY_DELAYS_MS/);
  assert.match(source, /platform\.getAppState\(\) === "active"/);
  const state = readFileSync(
    new URL("../src/membershipState.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    state,
    /PENDING_DRAIN_RETRY_DELAYS_MS = \[\s*5_000,\s*15_000,\s*30_000,\s*60_000,\s*120_000,\s*300_000,\s*\]/,
  );
});

test("the paywall never prefetches products or requests transactions", () => {
  assert.doesNotMatch(
    chat,
    /paywallProducts|paywallProductsRequested|indexMembershipProducts|purchases\.products\(\)/,
  );
  assert.doesNotMatch(
    paywall,
    /controller\s*\.purchase|controller\s*\.restore\(|loadProducts|productsView|purchaseMembershipPlan|restoreMembershipPurchases/,
  );
});

test("purchase orchestration lives only in the shared UI module", () => {
  const iosAdapter = readFileSync(
    new URL("../../../client/ios/src/purchases.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(iosAdapter, /purchaseMembershipPlan|restoreMembershipPurchases|drainPendingStoreTransactions|submitPendingStoreTransactions/);
  assert.match(
    readFileSync(new URL("../src/membershipPurchase.ts", import.meta.url), "utf8"),
    /export async function purchaseMembershipPlan/,
  );
});

test("terms price matches the final annual product price", () => {
  const terms = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
  assert.doesNotMatch(terms, /\$352\.99/);
  assert.equal(terms.match(/\$359\.99/g)?.length, 2);
});

test("automatic drain tags origin auto while manual restore and purchase contexts stay manual", async () => {
  const autoContexts: unknown[] = [];
  const autoAdapter = fakeAdapter({
    takePendingTransactions: async () => [
      { transactionId: "tx-auto", originalTransactionId: "orig-auto" },
    ],
  });
  await drainPendingStoreTransactions({
    core: {
      membershipSubmitAppstore: async (_request, context) => {
        autoContexts.push(context);
        return status();
      },
    },
    platform: fakePlatform(autoAdapter),
  });
  assert.deepEqual(autoContexts, [
    { kind: "purchase", fromEntitlement: "free", origin: "auto" },
  ]);

  const restoreContexts: unknown[] = [];
  const restoreAdapter = fakeAdapter({
    restore: async () => ({
      transactionIds: [],
      originalTransactionIds: ["orig-manual"],
    }),
    takePendingTransactions: async () => [
      {
        transactionId: "tx-manual-update",
        originalTransactionId: "orig-manual-update",
      },
    ],
  });
  await restoreMembershipPurchases({
    core: {
      membershipSubmitAppstore: async (_request, context) => {
        restoreContexts.push(context);
        return status();
      },
    },
    platform: fakePlatform(restoreAdapter),
    confirmWithGet: false,
  });
  assert.equal(restoreContexts.length, 2);
  for (const context of restoreContexts) {
    assert.deepEqual(context, {
      kind: "restore",
      fromEntitlement: "free",
      origin: "manual",
    });
  }

  const purchaseContexts: unknown[] = [];
  const purchaseAdapter = fakeAdapter({
    purchase: async () => ({
      result: "purchased",
      transactionId: "tx-buy",
      originalTransactionId: "orig-buy",
    }),
  });
  await purchaseMembershipPlan("annual", {
    core: {
      membershipAppAccountToken: async () => ({ token: "token" }),
      membershipSubmitAppstore: async (_request, context) => {
        purchaseContexts.push(context);
        return status();
      },
      membershipStatus: async () => status(),
    },
    platform: fakePlatform(purchaseAdapter),
    confirmWithGet: false,
  });
  assert.deepEqual(purchaseContexts, [
    {
      kind: "purchase",
      productId: MEMBERSHIP_PRODUCT_IDS.annual,
      fromEntitlement: "free",
      origin: "manual",
    },
  ]);
});

test("a VAULT_LOCKED manual submit is retryable and keeps the manual origin context", async () => {
  const contexts: Array<{
    request: AppStoreVerifyRequest;
    context?: PendingMembershipContext;
  }> = [];
  let retryable = 0;
  const adapter = fakeAdapter({
    purchase: async () => ({
      result: "purchased",
      transactionId: "tx-vault",
      originalTransactionId: "orig-vault",
    }),
  });
  const core = {
    membershipAppAccountToken: async () => ({ token: "app-token" }),
    membershipSubmitAppstore: async (
      request: AppStoreVerifyRequest,
      context?: PendingMembershipContext,
    ) => {
      contexts.push({ request, context });
      throw { code: "VAULT_LOCKED" };
    },
    membershipStatus: async () => status(),
  };
  const outcome = await purchaseMembershipPlan("annual", {
    core,
    platform: fakePlatform(adapter),
    events: {
      onRetryable: () => {
        retryable += 1;
      },
    },
  });
  assert.equal(outcome.result, "purchased");
  if (outcome.result === "purchased") {
    assert.equal(outcome.pendingConfirmation, true);
  }
  assert.equal(retryable, 1);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0]?.context?.origin, "manual");
  assert.equal(contexts[0]?.request.transactionId, "tx-vault");
});

/* -------------------------------------------------------------------------- */
/* Ownership preflight probe / controller (v3.4 shared UI batch 1)            */
/* -------------------------------------------------------------------------- */

const PROBE_NOW = 5_000_000;

function freeStatus(): MembershipStatus {
  return status({ active: false, until: 0, tier: "", source: "" });
}

function activeStatus(
  overrides: Partial<MembershipStatus> = {},
): MembershipStatus {
  return status({ active: true, until: 9_000_000, ...overrides });
}

function chain(
  originalTransactionId: string,
  state: SubscriptionAuditState,
  productId: string = MEMBERSHIP_PRODUCT_IDS.annual,
): SubscriptionAuditChain {
  return { originalTransactionId, productId, state };
}

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

interface ProbeHarness {
  store: ReturnType<typeof createMembershipStore>;
  controller: MembershipController;
  calls: {
    audit: Array<{ sync?: boolean }>;
    ownership: string[][];
    submitOwned: string[];
    purchase: number;
    restore: number;
    products: number;
    manage: number;
    recordHint: string[];
    clearHint: number;
    status: number;
    submit: AppStoreVerifyRequest[];
  };
  setStatus(status: MembershipStatus | (() => Promise<MembershipStatus>)): void;
  setSubmitError(error: unknown): void;
  setSubmitAnswer(status: MembershipStatus): void;
  advance(ms: number): void;
  start(): Promise<void>;
}

function probeHarness(
  options: {
    kind?: PlatformAdapter["kind"];
    adapter?: Partial<PurchaseAdapter>;
    pendingMembership?: () => Promise<PendingMembershipSummary>;
    manageError?: unknown;
  } = {},
): ProbeHarness {
  let now = PROBE_NOW;
  const store = createMembershipStore();
  const calls: ProbeHarness["calls"] = {
    audit: [],
    ownership: [],
    submitOwned: [],
    purchase: 0,
    restore: 0,
    products: 0,
    manage: 0,
    recordHint: [],
    clearHint: 0,
    status: 0,
    submit: [],
  };
  let statusAnswer: MembershipStatus | (() => Promise<MembershipStatus>) =
    freeStatus();
  let submitError: unknown;
  let submitAnswer: MembershipStatus = activeStatus();
  const adapter: PurchaseAdapter = fakeAdapter({
    purchase: async () => {
      calls.purchase += 1;
      return {
        result: "purchased",
        transactionId: "tx-buy",
        originalTransactionId: "orig-buy",
      };
    },
    restore: async () => {
      calls.restore += 1;
      return { transactionIds: [], originalTransactionIds: [] };
    },
    products: async () => {
      calls.products += 1;
      return [
        product(MEMBERSHIP_PRODUCT_IDS.annual, "year", "$359.99"),
        product(MEMBERSHIP_PRODUCT_IDS.quarterly, "quarter", "$105.99"),
      ];
    },
    manageSubscriptions: async () => {
      calls.manage += 1;
      const manageError =
        typeof options.manageError === "function"
          ? (options.manageError as () => unknown)()
          : options.manageError;
      if (manageError !== undefined) {
        throw manageError;
      }
    },
    subscriptionAudit: async (opts) => {
      calls.audit.push(opts ?? {});
      return { chains: [] };
    },
    ownershipCheck: async (ids) => {
      calls.ownership.push(ids);
      return {
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "unbound" as OwnershipCheckStatus,
        })),
      };
    },
    submitOwnedTransaction: async (id) => {
      calls.submitOwned.push(id);
      return submitAnswer;
    },
    recordConflictHint: async (kind) => {
      calls.recordHint.push(kind);
    },
    clearConflictHint: async () => {
      calls.clearHint += 1;
    },
    ...(options.pendingMembership
      ? { pendingMembership: options.pendingMembership }
      : {}),
    ...options.adapter,
  });
  const core = {
    membershipStatus: async () => {
      calls.status += 1;
      return typeof statusAnswer === "function"
        ? await statusAnswer()
        : statusAnswer;
    },
    membershipAppAccountToken: async () => ({ token: "app-token" }),
    membershipSubmitAppstore: async (request: AppStoreVerifyRequest) => {
      calls.submit.push(request);
      if (submitError !== undefined) {
        throw submitError;
      }
      return submitAnswer;
    },
  };
  const platform = {
    kind: options.kind ?? ("ios" as PlatformAdapter["kind"]),
    purchases: adapter,
    getAppState: () => "active" as const,
    subscribeAppState: () => () => undefined,
  };
  const controller = new MembershipController({
    store,
    core,
    platform,
    storage: null,
    now: () => now,
  });
  return {
    store,
    controller,
    calls,
    setStatus(next) {
      statusAnswer = next;
    },
    setSubmitError(error) {
      submitError = error;
    },
    setSubmitAnswer(next) {
      submitAnswer = next;
    },
    advance(ms) {
      now += ms;
    },
    async start() {
      controller.start();
      controller.syncSession({ loggedIn: true, address: "kl1probeaddress" });
      await flush();
    },
  };
}

test("preflight is a strict no-op on Android/desktop (canPurchase=false)", async () => {
  for (const kind of ["android", "macos"] as const) {
    const h = probeHarness({ kind });
    await h.start();
    h.store.apply(freeStatus(), PROBE_NOW);
    await flush();
    assert.equal(h.controller.canPurchase(), false);
    assert.equal(h.calls.audit.length, 0, `${kind}: no audit request`);
    assert.equal(h.calls.ownership.length, 0, `${kind}: no ownership request`);
    assert.equal(h.store.ownershipConflict, null);
    assert.equal(h.store.entitlementProbe.status, "idle");
    // Android/desktop keep the legacy top-state: FREE renders androidNote.
    assert.equal(h.controller.pageState(), "FREE");
    assert.equal(
      membershipPageState(h.store, PROBE_NOW, false),
      "FREE",
    );
    // Programmatic purchase/restore stay refused without an iOS host.
    assert.equal(await h.controller.purchase("annual"), null);
    assert.equal(await h.controller.restore(), null);
    assert.equal(await h.controller.recheckEntitlement().then((o) => o.result), "skipped");
    assert.equal(h.calls.purchase, 0);
    assert.equal(h.calls.restore, 0);
    // A password unlock on a non-purchasable host triggers no probe either.
    h.controller.setLocked(true);
    h.controller.setLocked(false);
    await flush();
    assert.equal(h.calls.audit.length, 0, `${kind}: unlock triggers no probe`);
    assert.equal(h.calls.ownership.length, 0, `${kind}: no ownership request`);
    assert.equal(h.calls.status, 0, `${kind}: unlock triggers no GET`);
    assert.equal(h.controller.pageState(), "FREE");
  }
});

test("cold start settles FREE into CHECKING and the auto probe confirms FREE", async () => {
  const h = probeHarness();
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  // Synchronous first frame: cached FREE must not show purchase entries yet.
  assert.equal(h.controller.pageState(), "CHECKING");
  await flush();
  assert.equal(h.calls.audit.length, 1);
  assert.deepEqual(h.calls.audit[0], { sync: false });
  assert.equal(h.calls.ownership.length, 0, "no chains skips ownership check");
  assert.equal(h.store.entitlementProbe.status, "done");
  assert.equal(h.store.entitlementProbe.checkedAt, PROBE_NOW);
  assert.equal(h.controller.pageState(), "FREE");
  // A done probe is reused until the next unlock: no extra audit on refresh.
  await h.controller.refreshNow();
  await flush();
  assert.equal(h.calls.audit.length, 1);
});

test("missing audit/ownership methods fail closed to PROBE_FAILED and block purchase/restore", async () => {
  const h = probeHarness({
    adapter: {
      subscriptionAudit: undefined,
      ownershipCheck: undefined,
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.store.entitlementProbe.status, "failed");
  assert.equal(h.store.entitlementProbe.reason, "local");
  assert.equal(h.controller.pageState(), "PROBE_FAILED");
  assert.equal(await h.controller.purchase("annual"), null);
  assert.equal(await h.controller.restore(), null);
  assert.equal(h.calls.purchase, 0);
  assert.equal(h.calls.restore, 0);
  assert.equal(h.store.ownershipConflict, null, "failure never claims a conflict");
});

test("bound_other classifies active_other > expired_other > unknown", async () => {
  const cases: Array<{
    states: SubscriptionAuditState[];
    kind: "active_other" | "expired_other" | "unknown";
  }> = [
    { states: ["expired", "active"], kind: "active_other" },
    { states: ["unknown", "expired"], kind: "expired_other" },
    { states: ["grace", "billing_retry"], kind: "unknown" },
    { states: ["revoked"], kind: "unknown" },
  ];
  for (const entry of cases) {
    const audit: SubscriptionAuditResult = {
      chains: entry.states.map((state, i) => chain(`orig-${i}`, state)),
    };
    const h = probeHarness({
      adapter: {
        subscriptionAudit: async () => audit,
        ownershipCheck: async (ids) => ({
          results: ids.map((id) => ({
            originalTransactionId: id,
            status: "bound_other" as const,
          })),
        }),
      },
    });
    await h.start();
    h.store.apply(freeStatus(), PROBE_NOW);
    await flush();
    assert.equal(h.controller.pageState(), "BLOCKED", entry.states.join(","));
    assert.equal(h.store.ownershipConflict?.kind, entry.kind);
    assert.equal(h.store.ownershipConflict?.confirmed, true);
    assert.equal(h.store.ownershipConflict?.detectedVia, "preflight");
    assert.equal(await h.controller.purchase("annual"), null);
    assert.equal(await h.controller.restore(), null);
    assert.equal(h.calls.purchase, 0);
    assert.equal(h.calls.restore, 0);
  }
});

test("owned_current active chain auto-submits once and returns PLUS", async () => {
  const audit: SubscriptionAuditResult = { chains: [chain("orig-owned", "active")] };
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        return audit;
      },
      ownershipCheck: async (ids) => {
        h.calls.ownership.push(ids);
        return {
          results: ids.map((id) => ({
            originalTransactionId: id,
            status: "owned_current" as const,
          })),
        };
      },
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.deepEqual(h.calls.submitOwned, ["orig-owned"]);
  assert.deepEqual(h.calls.submit, [], "dedicated submit, not manual submit");
  assert.equal(h.store.entitlementProbe.ownedSubmitting, false);
  assert.equal(h.controller.pageState(), "PLUS");
  assert.equal(h.store.ownershipConflict, null);

  // Non-active answer for an owned active/grace chain fails closed instead of
  // returning to a purchasable FREE.
  const h2 = probeHarness({
    adapter: {
      subscriptionAudit: async () => audit,
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "owned_current" as const,
        })),
      }),
    },
  });
  h2.setSubmitAnswer(freeStatus());
  await h2.start();
  h2.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.deepEqual(h2.calls.submitOwned, ["orig-owned"]);
  assert.equal(h2.controller.pageState(), "PROBE_FAILED");
  assert.equal(await h2.controller.purchase("annual"), null);
  assert.equal(h2.calls.purchase, 0);
  // Repeated refresh inside the 60s cooldown never resubmits the same chain.
  h2.setStatus(freeStatus());
  await h2.controller.refreshNow();
  await flush();
  assert.equal(h2.calls.submitOwned.length, 1);
});

test("submitOwned 409 blocks with sticky #22 conflict and a purchase hint", async () => {
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async () => ({
        chains: [chain("orig-owned", "active")],
      }),
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "owned_current" as const,
        })),
      }),
      submitOwnedTransaction: async (id) => {
        h.calls.submitOwned.push(id);
        throw { code: "MEMBERSHIP_CONFLICT" };
      },
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "BLOCKED");
  assert.equal(h.store.purchaseConflict?.confirmed, true);
  assert.equal(h.store.purchaseConflict?.kind, "active_other");
  assert.equal(h.store.ownershipConflict?.detectedVia, "purchase");
  assert.ok(h.calls.recordHint.includes("purchase"));
  assert.equal(await h.controller.purchase("annual"), null);
  assert.equal(h.calls.purchase, 0);

  // Retryable submit failure fails closed as PROBE_FAILED (no conflict).
  const h2 = probeHarness({
    adapter: {
      subscriptionAudit: async () => ({
        chains: [chain("orig-owned", "active")],
      }),
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "owned_current" as const,
        })),
      }),
      submitOwnedTransaction: async () => {
        throw { code: "APPSTORE_UNAVAILABLE", retryAfterMs: 5_000 };
      },
    },
  });
  await h2.start();
  h2.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h2.controller.pageState(), "PROBE_FAILED");
  assert.equal(h2.store.entitlementProbe.reason, "server");
  assert.equal(h2.store.entitlementProbe.retryAfterMs, 5_000);
  assert.equal(h2.store.ownershipConflict, null);
});

test("unbound chains split into #8a FREE, UNBOUND_ACTIVE and UNBOUND_UNKNOWN", async () => {
  const cases: Array<{
    state: SubscriptionAuditState;
    page: "FREE" | "BLOCKED_UNBOUND";
    unbound: "active" | "unknown" | null;
    ended: boolean;
  }> = [
    { state: "expired", page: "FREE", unbound: null, ended: true },
    { state: "revoked", page: "FREE", unbound: null, ended: true },
    { state: "active", page: "BLOCKED_UNBOUND", unbound: "active", ended: false },
    { state: "grace", page: "BLOCKED_UNBOUND", unbound: "active", ended: false },
    { state: "billing_retry", page: "BLOCKED_UNBOUND", unbound: "unknown", ended: false },
    { state: "unknown", page: "BLOCKED_UNBOUND", unbound: "unknown", ended: false },
  ];
  for (const entry of cases) {
    const h = probeHarness({
      adapter: {
        subscriptionAudit: async () => ({ chains: [chain("orig-u", entry.state)] }),
        ownershipCheck: async (ids) => ({
          results: ids.map((id) => ({
            originalTransactionId: id,
            status: "unbound" as const,
          })),
        }),
      },
    });
    await h.start();
    h.store.apply(freeStatus(), PROBE_NOW);
    await flush();
    assert.equal(h.controller.pageState(), entry.page, entry.state);
    assert.equal(h.store.unboundState, entry.unbound, entry.state);
    assert.equal(h.store.unboundEnded, entry.ended, entry.state);
    assert.equal(h.store.ownershipConflict, null, entry.state);
    if (entry.page === "BLOCKED_UNBOUND") {
      assert.equal(await h.controller.purchase("annual"), null);
      assert.equal(await h.controller.restore(), null);
      assert.equal(h.calls.purchase, 0);
      assert.equal(h.calls.restore, 0);
    }
  }
});

test("GET PLUS wins over a bound_other verdict and clears conflict + hint", async () => {
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async () => ({
        chains: [chain("orig-x", "expired")],
      }),
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "bound_other" as const,
        })),
      }),
    },
  });
  h.setStatus(activeStatus());
  await h.start();
  h.store.setConflictHint({ kind: "purchase", at: PROBE_NOW });
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "PLUS");
  assert.equal(h.store.ownershipConflict, null);
  assert.equal(h.store.purchaseConflict, null);
  assert.equal(h.store.unboundState, null);
  assert.equal(h.store.conflictHint, null);
});

test("probe failures are PROBE_FAILED (never a conflict) and honor Retry-After", async () => {
  // Local audit failure.
  const local = probeHarness({
    adapter: {
      subscriptionAudit: async () => {
        throw { code: "INTERNAL" };
      },
    },
  });
  await local.start();
  local.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(local.controller.pageState(), "PROBE_FAILED");
  assert.equal(local.store.entitlementProbe.reason, "local");
  assert.equal(local.store.ownershipConflict, null);

  // Server 429 with Retry-After: backoff suppresses immediate auto retries.
  let auditCalls = 0;
  const server = probeHarness({
    adapter: {
      subscriptionAudit: async () => {
        auditCalls += 1;
        return { chains: [chain("orig-r", "active")] };
      },
      ownershipCheck: async () => {
        throw { code: "RATE_LIMITED", retryAfterMs: 5_000 };
      },
    },
  });
  await server.start();
  server.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(server.controller.pageState(), "PROBE_FAILED");
  assert.equal(server.store.entitlementProbe.reason, "server");
  assert.equal(server.store.entitlementProbe.retryAfterMs, 5_000);
  assert.equal(server.store.ownershipConflict, null);
  assert.equal(auditCalls, 1);
  const backoff = await server.controller.runEntitlementProbe({ reason: "preflight" });
  assert.equal(backoff.result, "failed");
  assert.equal(auditCalls, 1, "no network call inside the Retry-After floor");

  // More than 4 chains fails closed without calling ownership check.
  const tooMany = probeHarness({
    adapter: {
      subscriptionAudit: async () => ({
        chains: [
          chain("o1", "active"),
          chain("o2", "active"),
          chain("o3", "active"),
          chain("o4", "active"),
          chain("o5", "active"),
        ],
      }),
    },
  });
  await tooMany.start();
  tooMany.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(tooMany.controller.pageState(), "PROBE_FAILED");
  assert.equal(tooMany.calls.ownership.length, 0);
});

test("force recheck runs sync=true; failure keeps the block, success clears it", async () => {
  let mode: "bound" | "fail" | "empty" = "bound";
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        if (mode === "fail") {
          throw { code: "INTERNAL" };
        }
        if (mode === "empty") {
          return { chains: [] };
        }
        return { chains: [chain("orig-b", "expired")] };
      },
      ownershipCheck: async (ids) => {
        h.calls.ownership.push(ids);
        return {
          results: ids.map((id) => ({
            originalTransactionId: id,
            status: "bound_other" as const,
          })),
        };
      },
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "BLOCKED");
  assert.equal(h.store.ownershipConflict?.kind, "expired_other");

  mode = "fail";
  h.advance(1_000);
  const failed = await h.controller.recheckEntitlement();
  assert.equal(failed.result, "failed");
  assert.deepEqual(h.calls.audit.at(-1), { sync: true });
  assert.equal(h.controller.pageState(), "BLOCKED", "failed recheck keeps the card");
  assert.equal(h.store.ownershipConflict?.kind, "expired_other");
  assert.equal(h.store.entitlementProbe.recheckFailed, true);
  assert.equal(h.store.entitlementProbe.status, "done");

  mode = "empty";
  h.advance(1_000);
  const ok = await h.controller.recheckEntitlement();
  assert.equal(ok.result, "done");
  assert.deepEqual(h.calls.audit.at(-1), { sync: true });
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.store.ownershipConflict, null);
});

test("purchase/restore guards: done probe holds until next unlock, ownedSubmitting blocks", async () => {
  const h = probeHarness();
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.calls.audit.length, 1);

  // Done probe → purchase proceeds (pre-gate GET + purchase + submit).
  const bought = await h.controller.purchase("annual");
  assert.equal(bought?.result, "purchased");
  assert.equal(h.calls.purchase, 1);
  assert.equal(h.controller.pageState(), "PLUS");

  // FREE again: elapsed time never invalidates the done probe and restore
  // reuses it without rescanning; only a new unlock runs the preflight again.
  const h2 = probeHarness();
  await h2.start();
  h2.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h2.calls.audit.length, 1);
  h2.advance(10 * 60_000);
  assert.equal(h2.controller.pageState(), "FREE", "elapsed time never expires the probe");
  const restored = await h2.controller.restore();
  assert.equal(restored?.pendingConfirmation, false);
  assert.equal(h2.calls.audit.length, 1, "restore reuses the done probe");
  assert.equal(h2.calls.restore, 1);

  // ownedSubmitting drives PROCESSING and rejects purchase/restore.
  h2.store.setOwnedSubmitting(true);
  await flush();
  assert.equal(h2.controller.pageState(), "PROCESSING");
  assert.equal(await h2.controller.purchase("annual"), null);
  assert.equal(await h2.controller.restore(), null);
  assert.equal(h2.calls.purchase, 0);
  assert.equal(h2.calls.restore, 1);
  h2.store.setOwnedSubmitting(false);
});

test("purchase guard refuses after an unlock probe finds a conflict or fails", async () => {
  let mode: "empty" | "bound" | "fail" = "empty";
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        if (mode === "fail") {
          throw { code: "INTERNAL" };
        }
        return mode === "bound"
          ? { chains: [chain("orig-c", "active")] }
          : { chains: [] };
      },
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "bound_other" as const,
        })),
      }),
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.calls.audit.length, 1);

  // The next password unlock re-runs the read-only probe; the found conflict
  // blocks purchase and no second probe loops inside the unlock.
  mode = "bound";
  h.advance(10 * 60_000);
  h.controller.setLocked(true);
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 2);
  assert.deepEqual(h.calls.audit[1], { sync: false });
  assert.equal(h.controller.pageState(), "BLOCKED");
  assert.equal(await h.controller.purchase("annual"), null);
  assert.equal(h.calls.purchase, 0);

  // PROBE_FAILED inside one unlock never auto-retries, even across time and
  // repeated already-unlocked setLocked(false); the next unlock probes once.
  const h2 = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h2.calls.audit.push(opts ?? {});
        throw { code: "INTERNAL" };
      },
    },
  });
  await h2.start();
  h2.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h2.controller.pageState(), "PROBE_FAILED");
  assert.equal(h2.calls.audit.length, 1);
  h2.advance(10 * 60_000);
  h2.controller.setLocked(false);
  await flush();
  assert.equal(h2.calls.audit.length, 1, "PROBE_FAILED is not retried automatically");
  assert.equal(await h2.controller.purchase("annual"), null);
  assert.equal(h2.calls.purchase, 0);
  h2.controller.setLocked(true);
  h2.controller.setLocked(false);
  await flush();
  assert.equal(h2.calls.audit.length, 2, "the next unlock runs one probe");
  assert.deepEqual(h2.calls.audit[1], { sync: false });
  await flush();
  assert.equal(h2.calls.audit.length, 2, "failure does not loop within the unlock");
  assert.equal(h2.controller.pageState(), "PROBE_FAILED");
  assert.equal(await h2.controller.purchase("annual"), null);
  assert.equal(h2.calls.purchase, 0);
});

test("purchase 409 sets sticky #22 conflict that unbound/owned/failure never clears", async () => {
  const build = (after: "unbound" | "owned" | "fail" | "bound") => {
    let phase: "initial" | "after" = "initial";
    const h = probeHarness({
      adapter: {
        subscriptionAudit: async () => {
          if (phase === "initial") {
            return { chains: [] };
          }
          if (after === "fail") {
            throw { code: "INTERNAL" };
          }
          if (after === "unbound") {
            return { chains: [chain("orig-y", "expired")] };
          }
          if (after === "owned") {
            return { chains: [chain("orig-y", "revoked")] };
          }
          return { chains: [chain("orig-y", "active")] };
        },
        ownershipCheck: async (ids) => ({
          results: ids.map((id) => ({
            originalTransactionId: id,
            status:
              after === "unbound"
                ? ("unbound" as const)
                : after === "owned"
                  ? ("owned_current" as const)
                  : ("bound_other" as const),
          })),
        }),
      },
    });
    h.setSubmitError({ code: "MEMBERSHIP_CONFLICT" });
    return {
      h,
      switchPhase() {
        phase = "after";
      },
    };
  };
  for (const after of ["unbound", "owned", "fail", "bound"] as const) {
    const { h, switchPhase } = build(after);
    await h.start();
    h.store.apply(freeStatus(), PROBE_NOW);
    await flush();
    assert.equal(h.controller.pageState(), "FREE");
    assert.equal(await h.controller.purchase("annual"), null);
    // Sticky conflict is visible immediately on the 409.
    assert.equal(h.controller.pageState(), "BLOCKED", after);
    assert.equal(h.store.purchaseConflict?.confirmed, false);
    assert.equal(h.store.ownershipConflict?.detectedVia, "purchase");
    assert.ok(h.calls.recordHint.includes("purchase"));
    assert.equal(h.store.error, null, "no legacy errorConflict banner");
    // Follow-up probe from the 409 itself runs with the old (empty) audit.
    await flush();
    // A later probe classifies or fails, never clearing the prompt.
    switchPhase();
    h.advance(10 * 60_000);
    await h.controller.runEntitlementProbe({ reason: "purchase" });
    await flush();
    assert.equal(h.controller.pageState(), "BLOCKED", `${after}: stays blocked`);
    assert.notEqual(h.store.purchaseConflict, null, `${after}: strong prompt kept`);
    assert.equal(h.store.unboundState, null, `${after}: no #8a free`);
    assert.equal(await h.controller.purchase("annual"), null);
    assert.equal(h.calls.purchase, 1, `${after}: second purchase refused`);
    if (after === "bound") {
      assert.equal(h.store.ownershipConflict?.confirmed, true);
      assert.equal(h.store.ownershipConflict?.kind, "active_other");
      assert.equal(h.store.purchaseConflict?.kind, "active_other");
      assert.equal(h.store.purchaseConflict?.confirmed, true);
    } else {
      assert.equal(h.store.purchaseConflict?.confirmed, false);
    }
  }
});

test("PLUS→PLUS switch 409 keeps PLUS as a non-blocking error and writes a switch hint", async () => {
  const h = probeHarness();
  h.setStatus(status({ active: true, until: 9_000_000, tier: "quarterly", productId: MEMBERSHIP_PRODUCT_IDS.quarterly }));
  h.setSubmitError({ code: "MEMBERSHIP_CONFLICT" });
  await h.start();
  h.store.apply(
    status({
      active: true,
      until: 9_000_000,
      tier: "quarterly",
      productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    }),
    PROBE_NOW,
  );
  await flush();
  assert.equal(h.controller.pageState(), "PLUS");
  assert.equal(h.calls.audit.length, 0, "no probe while PLUS");
  const outcome = await h.controller.purchase("annual");
  assert.equal(outcome, null);
  assert.equal(h.calls.purchase, 1);
  assert.equal(h.controller.pageState(), "PLUS");
  assert.equal(h.store.ownershipConflict, null);
  assert.equal(h.store.purchaseConflict, null);
  assert.deepEqual(h.store.error, { scope: "purchase", code: "MEMBERSHIP_CONFLICT" });
  assert.ok(h.calls.recordHint.includes("switch"));
  await flush();
  assert.equal(
    h.calls.clearHint,
    0,
    "PLUS keeps the persisted switch hint for a later confirmed bound_other block",
  );
});

test("restore 409 blocks with detectedVia restore and the probe confirms the kind", async () => {
  let phase: "initial" | "after" = "initial";
  const h = probeHarness({
    adapter: {
      restore: async () => {
        h.calls.restore += 1;
        return { transactionIds: [], originalTransactionIds: ["orig-r"] };
      },
      subscriptionAudit: async () => {
        if (phase === "initial") {
          return { chains: [] };
        }
        return { chains: [chain("orig-r", "expired")] };
      },
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: phase === "initial" ? ("unbound" as const) : ("bound_other" as const),
        })),
      }),
    },
  });
  h.setSubmitError({ code: "MEMBERSHIP_CONFLICT" });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  phase = "after";
  assert.equal(await h.controller.restore(), null);
  assert.equal(h.calls.restore, 1);
  assert.equal(h.controller.pageState(), "BLOCKED");
  assert.equal(h.store.ownershipConflict?.detectedVia, "restore");
  assert.equal(h.store.error, null);
  assert.ok(h.calls.recordHint.includes("restore"));
  // Until ownership-check confirms bound_other the card is neutral (#P1):
  // no kind and no "another Keel account" body is asserted.
  assert.equal(
    h.store.ownershipConflict?.confirmed,
    false,
    "unconfirmed block before the follow-up probe settles",
  );
  assert.equal(h.store.ownershipConflict?.kind, null);
  await flush();
  assert.equal(h.store.ownershipConflict?.kind, "expired_other");
  assert.equal(h.store.ownershipConflict?.confirmed, true);
  assert.equal(h.store.purchaseConflict, null);
});

test("drainPending skips APPSTORE_UNAVAILABLE rejections whose transaction is gone, else retries", async () => {
  const contexts: unknown[] = [];
  void contexts;
  let takeCalls = 0;
  let retryables = 0;
  const adapter = fakeAdapter({
    takePendingTransactions: async (): Promise<PendingPurchaseTransaction[]> => {
      takeCalls += 1;
      // First take lists the item; the suppression recheck returns empty.
      return takeCalls === 1
        ? [{ transactionId: "tx-m", originalTransactionId: "orig-m" }]
        : [];
    },
  });
  const outcome = await drainPendingStoreTransactions({
    core: {
      membershipSubmitAppstore: async () => {
        throw { code: "APPSTORE_UNAVAILABLE" };
      },
    },
    platform: fakePlatform(adapter),
    events: {
      onRetryable: () => {
        retryables += 1;
      },
    },
  });
  assert.equal(takeCalls, 2);
  assert.equal(outcome.pendingConfirmation, false);
  assert.equal(outcome.submitted, 0);
  assert.equal(retryables, 0, "suppressed delivery is not a retry signal");
  assert.equal(outcome.errorCode, undefined);

  // Recheck failure (locked vault) falls back to the existing retryable flow.
  let take2 = 0;
  let retry2 = 0;
  const adapter2 = fakeAdapter({
    takePendingTransactions: async (): Promise<PendingPurchaseTransaction[]> => {
      take2 += 1;
      if (take2 === 1) {
        return [{ transactionId: "tx-l", originalTransactionId: "orig-l" }];
      }
      throw { code: "VAULT_LOCKED" };
    },
  });
  const outcome2 = await drainPendingStoreTransactions({
    core: {
      membershipSubmitAppstore: async () => {
        throw { code: "APPSTORE_UNAVAILABLE" };
      },
    },
    platform: fakePlatform(adapter2),
    events: {
      onRetryable: () => {
        retry2 += 1;
      },
    },
  });
  assert.equal(take2, 2);
  assert.equal(outcome2.pendingConfirmation, true);
  assert.equal(retry2, 1);

  // Other retryable codes keep the existing flow without a recheck.
  let take3 = 0;
  let retry3 = 0;
  const adapter3 = fakeAdapter({
    takePendingTransactions: async (): Promise<PendingPurchaseTransaction[]> => {
      take3 += 1;
      return [{ transactionId: "tx-n", originalTransactionId: "orig-n" }];
    },
  });
  const outcome3 = await drainPendingStoreTransactions({
    core: {
      membershipSubmitAppstore: async () => {
        throw { code: "NETWORK" };
      },
    },
    platform: fakePlatform(adapter3),
    events: {
      onRetryable: () => {
        retry3 += 1;
      },
    },
  });
  assert.equal(take3, 1);
  assert.equal(outcome3.pendingConfirmation, true);
  assert.equal(retry3, 1);
});

test("auto drain 409 invalidates a fresh probe: bound_other re-probe blocks with #22 hint, clean re-probe clears it", async () => {
  let phase: "initial" | "bound" = "initial";
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        return phase === "bound"
          ? { chains: [chain("orig-d", "active")] }
          : { chains: [] };
      },
      ownershipCheck: async (ids) => {
        h.calls.ownership.push(ids);
        return {
          results: ids.map((id) => ({
            originalTransactionId: id,
            status: "bound_other" as const,
          })),
        };
      },
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.calls.audit.length, 1);
  // Rust auto replay wrote a purchase hint and exposed it via the summary.
  h.calls.recordHint.length = 0;
  phase = "bound";
  h.controller.handleDrainOutcome({
    submitted: 0,
    pendingConfirmation: false,
    status: null,
    errorCode: "MEMBERSHIP_CONFLICT",
    hintKind: "purchase",
  });
  // The hint invalidates the fresh done probe immediately: no purchasable FREE
  // window until a new probe started after the hint re-verifies ownership.
  assert.notEqual(h.controller.pageState(), "FREE");
  await flush();
  assert.equal(h.store.error, null, "DEF-0337: no error banner");
  assert.deepEqual(h.calls.recordHint, ["purchase"]);
  assert.ok(h.calls.audit.length >= 2, "hint forces a fresh read-only probe");
  assert.ok(h.calls.audit.every((call) => call.sync === false));
  assert.equal(h.controller.pageState(), "BLOCKED");
  assert.equal(h.store.ownershipConflict?.kind, "active_other");
  assert.equal(h.store.ownershipConflict?.confirmed, true);
  assert.equal(h.store.purchaseConflict, null, "hint alone never sets the sticky prompt");
  assert.equal(h.store.conflictHint?.kind, "purchase");
  // A hint followed by a clean re-probe clears it and returns to FREE.
  const clean = probeHarness();
  await clean.start();
  clean.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(clean.controller.pageState(), "FREE");
  assert.equal(clean.calls.audit.length, 1);
  clean.calls.recordHint.length = 0;
  clean.controller.handleDrainOutcome({
    submitted: 0,
    pendingConfirmation: false,
    status: null,
    errorCode: "MEMBERSHIP_CONFLICT",
    hintKind: "restore",
  });
  await flush();
  assert.ok(clean.calls.audit.length >= 2, "re-probe after hint");
  assert.ok(clean.calls.audit.every((call) => call.sync === false));
  assert.equal(clean.calls.clearHint >= 1, true, "clean probe clears the hint");
  assert.equal(clean.store.conflictHint, null);
  assert.equal(clean.store.ownershipConflict, null);
  assert.equal(clean.store.unboundState, null);
  assert.equal(clean.controller.pageState(), "FREE");
  assert.equal(clean.store.error, null);
});

test("legacy persisted MEMBERSHIP_CONFLICT lastError never renders the old banner", async () => {
  const h = probeHarness({
    pendingMembership: async () => ({
      pending: false,
      count: 0,
      lastError: "MEMBERSHIP_CONFLICT",
      origin: "manual",
      kind: "purchase",
      conflictHint: { kind: "restore", at: PROBE_NOW - 1_000 },
    }),
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.store.error, null, "old banner suppressed");
  assert.equal(h.controller.pageState(), "FREE");
  // The clean probe confirmed no conflict and cleared the stale hint.
  assert.equal(h.store.conflictHint, null);
  assert.ok(h.calls.clearHint >= 1);
});

test("openManagement failure keeps the blocked conflict intact and a successful retry clears the stale error", async () => {
  let failManagement = true;
  const h = probeHarness({
    manageError: () => (failManagement ? { code: "NETWORK" } : undefined),
    adapter: {
      subscriptionAudit: async () => ({
        chains: [chain("orig-o", "expired")],
      }),
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "bound_other" as const,
        })),
      }),
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "BLOCKED");
  await h.controller.openManagement();
  assert.deepEqual(h.store.error, { scope: "management", code: "NETWORK" });
  assert.equal(h.store.ownershipConflict?.kind, "expired_other");
  assert.equal(h.controller.pageState(), "BLOCKED");
  await h.controller.refreshNow();
  await flush();
  assert.equal(h.store.ownershipConflict?.kind, "expired_other");
  assert.equal(h.controller.pageState(), "BLOCKED");
  assert.deepEqual(
    h.store.error,
    { scope: "management", code: "NETWORK" },
    "ordinary refresh never clears a management-scope error",
  );
  // A later successful open clears the stale management-scope error up front
  // and leaves the blocked conflict intact.
  failManagement = false;
  await h.controller.openManagement();
  assert.equal(h.store.error, null);
  assert.equal(h.store.ownershipConflict?.kind, "expired_other");
  assert.equal(h.store.ownershipConflict?.confirmed, true);
  assert.equal(h.controller.pageState(), "BLOCKED");
});

test("stale pending does not mask a confirmed block", async () => {
  let summary: PendingMembershipSummary = { pending: false, count: 0 };
  const h = probeHarness({
    pendingMembership: async () => summary,
    adapter: {
      subscriptionAudit: async () => ({
        chains: [chain("orig-s", "expired")],
      }),
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "bound_other" as const,
        })),
      }),
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "BLOCKED");
  summary = {
    pending: true,
    count: 1,
    kind: "purchase",
    origin: "auto",
    startedAt: PROBE_NOW,
  };
  const loaded = await h.controller.loadPendingSummary("refresh");
  await flush();
  assert.equal(loaded?.pending, true);
  assert.equal(h.store.operation, null, "no stale PROCESSING overlay");
  assert.equal(h.controller.pageState(), "BLOCKED");
});

test("probe is single-flight and a late response after account switch is discarded", async () => {
  const gate = defer<SubscriptionAuditResult>();
  let auditCalls = 0;
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async () => {
        auditCalls += 1;
        return await gate.promise;
      },
      ownershipCheck: async (ids) => ({
        results: ids.map((id) => ({
          originalTransactionId: id,
          status: "bound_other" as const,
        })),
      }),
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  // Sync trigger uses the in-flight probe instead of starting a second one.
  const second = h.controller.runEntitlementProbe({ reason: "preflight" });
  assert.equal(auditCalls, 1);
  // Switch account before the slow audit resolves.
  h.controller.syncSession({ loggedIn: true, address: "kl1otheraddress" });
  await flush();
  gate.resolve({ chains: [chain("orig-late", "active")] });
  const outcome = await second;
  await flush();
  assert.equal(outcome.result, "stale");
  assert.equal(auditCalls, 1);
  assert.equal(h.store.ownershipConflict, null, "late response discarded");
  assert.equal(h.store.address, "kl1otheraddress");
});

test("a completed probe holds until the next unlock; each unlock runs one read-only probe", async () => {
  const h = probeHarness();
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.calls.audit.length, 1);
  assert.deepEqual(h.calls.audit[0], { sync: false });

  // Elapsed time never invalidates or re-arms the probe.
  h.advance(30 * 60_000);
  assert.equal(h.controller.pageState(), "FREE");
  await h.controller.refreshNow();
  await flush();
  assert.equal(h.calls.audit.length, 1);

  // Already unlocked: setLocked(false) does not reset the completed probe.
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 1);
  assert.equal(h.store.entitlementProbe.status, "done");
  assert.equal(h.controller.pageState(), "FREE");

  // Lock, then unlock: one new read-only probe (never AppStore.sync).
  h.controller.setLocked(true);
  await flush();
  assert.equal(h.calls.audit.length, 1, "no probe starts while locked");
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 2);
  assert.deepEqual(h.calls.audit[1], { sync: false });
  assert.ok(h.calls.audit.every((call) => call.sync === false));
  assert.equal(h.controller.pageState(), "FREE");

  // Within the same unlock nothing re-triggers the probe.
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 2);
});

test("a lost lock event still probes once when the next vault unlock succeeds", async () => {
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        return { chains: [chain("orig-u", "expired")] };
      },
    },
  });
  let unlockCalls = 0;
  const observed = observeVaultUnlocks(
    {
      vaultUnlock: async (_password: string) => {
        unlockCalls += 1;
        return { state: "unlocked" as const };
      },
      vaultUnlockBiometric: async () => ({ state: "unlocked" as const }),
    } as unknown as VaultCoreClient,
    () => h.controller.onVaultUnlocked(),
  );
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.calls.audit.length, 1);
  assert.deepEqual(h.calls.audit[0], { sync: false });
  assert.equal(h.calls.ownership.length, 1);
  assert.equal(h.calls.status, 1);

  // The app-locked event was lost while suspended: the controller never saw
  // setLocked(true), yet a real password unlock must still open a new scope.
  h.advance(6 * 60 * 60_000);
  await observed.vaultUnlock("pw");
  await flush();
  assert.equal(unlockCalls, 1);
  assert.equal(h.calls.audit.length, 2, "exactly one read-only audit");
  assert.deepEqual(h.calls.audit[1], { sync: false });
  assert.equal(h.calls.ownership.length, 2, "exactly one ownership check");
  assert.equal(h.calls.status, 2, "exactly one authoritative GET");
  assert.equal(h.controller.pageState(), "FREE");

  // Same unlock: repeated setLocked(false) and elapsed time never re-probe.
  h.controller.setLocked(false);
  await flush();
  h.advance(6 * 60 * 60_000);
  await flush();
  assert.equal(h.calls.audit.length, 2);
  assert.equal(h.calls.ownership.length, 2);
  assert.equal(h.calls.status, 2);
  assert.equal(h.controller.pageState(), "FREE");
});

test("a normal lock followed by a vault unlock probes exactly once (no double reset)", async () => {
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        return { chains: [] };
      },
    },
  });
  const observed = observeVaultUnlocks(
    {
      vaultUnlock: async (_password: string) => ({
        state: "unlocked" as const,
      }),
    } as unknown as VaultCoreClient,
    () => h.controller.onVaultUnlocked(),
  );
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.calls.audit.length, 1);
  assert.equal(h.calls.status, 1);

  h.controller.setLocked(true);
  await observed.vaultUnlock("pw");
  // The session-view follow-up after unlock must not reset a second time.
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 2, "one audit for the unlock");
  assert.deepEqual(h.calls.audit[1], { sync: false });
  assert.equal(h.calls.status, 2, "one authoritative GET for the unlock");
  assert.equal(h.controller.pageState(), "FREE");
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 2);
});

test("PROBE_FAILED does not auto-retry; manual recheck and retry stay sync=true", async () => {
  let fail = true;
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        if (fail) {
          throw { code: "INTERNAL" };
        }
        return { chains: [] };
      },
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "PROBE_FAILED");
  assert.equal(h.calls.audit.length, 1);
  assert.deepEqual(h.calls.audit[0], { sync: false });

  // Time and repeated already-unlocked calls never auto-retry a failure.
  h.advance(10 * 60_000);
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 1);
  assert.equal(h.controller.pageState(), "PROBE_FAILED");

  // Manual "Check again" always runs the audit with AppStore.sync.
  fail = false;
  const rechecked = await h.controller.recheckEntitlement();
  assert.equal(rechecked.result, "done");
  assert.deepEqual(h.calls.audit.at(-1), { sync: true });
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.calls.audit.length, 2);

  // A failed unlock probe followed by manual retryStatus also stays sync=true.
  fail = true;
  h.controller.setLocked(true);
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.controller.pageState(), "PROBE_FAILED");
  assert.equal(h.calls.audit.length, 3);
  assert.deepEqual(h.calls.audit[2], { sync: false });
  fail = false;
  await h.controller.retryStatus();
  await flush();
  assert.deepEqual(h.calls.audit.at(-1), { sync: true });
  assert.equal(h.controller.pageState(), "FREE");
});

test("unlocking after PROBE_FAILED resets the failure and probes once more", async () => {
  let fail = true;
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        if (fail) {
          throw { code: "INTERNAL" };
        }
        return { chains: [] };
      },
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "PROBE_FAILED");
  assert.equal(h.calls.audit.length, 1);

  // The failure holds until a new unlock scope: no auto retry over time.
  h.advance(10 * 60_000);
  h.controller.setLocked(false);
  await flush();
  assert.equal(h.calls.audit.length, 1);
  assert.equal(h.controller.pageState(), "PROBE_FAILED");

  // A vault unlock resets the failed probe and re-arms one read-only probe.
  fail = false;
  h.controller.onVaultUnlocked();
  await flush();
  assert.equal(h.calls.audit.length, 2);
  assert.deepEqual(h.calls.audit[1], { sync: false });
  assert.equal(h.controller.pageState(), "FREE");

  // No loop within the unlock.
  h.controller.setLocked(false);
  h.advance(10 * 60_000);
  await flush();
  assert.equal(h.calls.audit.length, 2);

  // A failure after unlock keeps PROBE_FAILED without looping.
  fail = true;
  h.controller.onVaultUnlocked();
  await flush();
  assert.equal(h.calls.audit.length, 3);
  assert.deepEqual(h.calls.audit[2], { sync: false });
  await flush();
  h.advance(10 * 60_000);
  await flush();
  assert.equal(h.calls.audit.length, 3, "failure does not auto-retry");
  assert.equal(h.controller.pageState(), "PROBE_FAILED");
});

test("an in-flight probe discarded by unlock cannot land after the new unlock's probe", async () => {
  for (const unlock of ["lock-toggle", "vault-unlock"] as const) {
    const gates: Array<ReturnType<typeof defer<SubscriptionAuditResult>>> = [];
    const h = probeHarness({
      adapter: {
        subscriptionAudit: async (opts) => {
          h.calls.audit.push(opts ?? {});
          const gate = defer<SubscriptionAuditResult>();
          gates.push(gate);
          return await gate.promise;
        },
        ownershipCheck: async (ids) => ({
          results: ids.map((id) => ({
            originalTransactionId: id,
            status: "bound_other" as const,
          })),
        }),
      },
    });
    await h.start();
    h.store.apply(freeStatus(), PROBE_NOW);
    await flush();
    assert.equal(gates.length, 1, `${unlock}: first probe in flight`);

    // Resetting the probe scope leaves the old probe holding the flow token
    // until it settles, so the replacement probe waits for it.
    if (unlock === "lock-toggle") {
      h.controller.setLocked(true);
      h.controller.setLocked(false);
    } else {
      h.controller.onVaultUnlocked();
    }
    await flush();
    assert.equal(h.controller.pageState(), "CHECKING", unlock);
    assert.equal(gates.length, 1, `${unlock}: new probe waits for the flow`);

    // The old probe settles with a conflict: it is stale, not applied, and the
    // new unlock's probe starts right after the flow token is released.
    gates[0]?.resolve({ chains: [chain("orig-stale", "active")] });
    await flush();
    assert.equal(
      h.store.ownershipConflict,
      null,
      `${unlock}: stale unlock probe discarded`,
    );
    assert.equal(gates.length, 2, `${unlock}: replacement probe starts`);
    assert.deepEqual(h.calls.audit[1], { sync: false });

    gates[1]?.resolve({ chains: [] });
    await flush();
    assert.equal(h.controller.pageState(), "FREE", unlock);
    assert.equal(h.calls.audit.length, 2, unlock);
  }
});

test("observeVaultUnlocks forwards resolved unlocks and preserves other client members", async () => {
  class FakeClient {
    #state = "locked";
    unlockCalls = 0;
    getState(): string {
      return this.#state;
    }
    async setState(next: string): Promise<string> {
      this.#state = next;
      return next;
    }
    async vaultUnlock(password: string): Promise<{ state: string }> {
      if (password !== "pw") {
        throw { code: "AUTH_FAILED" };
      }
      this.unlockCalls += 1;
      this.#state = "unlocked";
      return { state: "unlocked" };
    }
    async vaultUnlockBiometric(): Promise<{ state: string }> {
      this.#state = "unlocked";
      return { state: "unlocked" };
    }
    async vaultLock(_reason?: unknown): Promise<{ state: string }> {
      this.#state = "locked";
      return { state: "locked" };
    }
  }
  const fake = new FakeClient();
  let notified = 0;
  const observed = observeVaultUnlocks(
    fake as unknown as VaultCoreClient,
    () => {
      notified += 1;
    },
  ) as unknown as FakeClient;
  assert.equal(observed.getState(), "locked", "plain methods keep their receiver");
  assert.equal(await observed.setState("locked"), "locked");
  await assert.rejects(() => observed.vaultUnlock("wrong"));
  assert.equal(notified, 0, "a failed unlock does not notify");
  assert.equal(fake.getState(), "locked");
  assert.equal((await observed.vaultUnlock("pw")).state, "unlocked");
  assert.equal(notified, 1);
  assert.equal(fake.unlockCalls, 1, "the wrapped call reaches the original client");
  await observed.vaultUnlockBiometric?.();
  assert.equal(notified, 2);
  assert.equal((await observed.vaultLock({} as never)).state, "locked");
  assert.equal(notified, 2, "a lock is not an unlock");

  // A throwing listener never turns a completed unlock into a rejection, and
  // the unlock's own failure still rejects.
  const throwing = observeVaultUnlocks(
    fake as unknown as VaultCoreClient,
    () => {
      throw new Error("listener failed");
    },
  );
  assert.equal(
    (await throwing.vaultUnlock("pw")).state,
    "unlocked",
    "the resolved unlock status survives a throwing listener",
  );
  assert.equal(
    (await throwing.vaultUnlockBiometric?.())?.state,
    "unlocked",
  );
  await assert.rejects(() => throwing.vaultUnlock("wrong"));
});

test("a conflict hint written while an audit probe is in flight is not cleared by that stale clean result", async () => {
  const gates: Array<ReturnType<typeof defer<SubscriptionAuditResult>>> = [];
  const h = probeHarness({
    adapter: {
      subscriptionAudit: async (opts) => {
        h.calls.audit.push(opts ?? {});
        const gate = defer<SubscriptionAuditResult>();
        gates.push(gate);
        return await gate.promise;
      },
    },
  });
  await h.start();
  h.store.apply(freeStatus(), PROBE_NOW);
  await flush();
  assert.equal(h.controller.pageState(), "CHECKING");
  assert.equal(gates.length, 1);
  // A drain conflict hint arrives while the first audit is still in flight.
  h.advance(5_000);
  h.controller.handleDrainOutcome({
    submitted: 0,
    pendingConfirmation: false,
    status: null,
    errorCode: "MEMBERSHIP_CONFLICT",
    hintKind: "purchase",
  });
  await flush();
  // The stale clean audit settles: it must not clear the hint or return FREE.
  gates[0]?.resolve({ chains: [] });
  await flush();
  assert.notEqual(h.controller.pageState(), "FREE");
  assert.equal(h.store.conflictHint?.kind, "purchase");
  assert.ok(h.calls.audit.length >= 2, "a probe started after the hint re-runs");
  // The follow-up probe (started after the hint) is clean: it clears the hint.
  gates[1]?.resolve({ chains: [] });
  await flush();
  assert.equal(h.controller.pageState(), "FREE");
  assert.equal(h.store.conflictHint, null);
  assert.ok(h.calls.clearHint >= 1);
});
