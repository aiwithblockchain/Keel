import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type {
  AppStoreVerifyRequest,
  MembershipStatus,
  PendingMembershipContext,
  PendingPurchaseTransaction,
  PlatformAdapter,
  PurchaseAdapter,
  PurchaseProduct,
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
  canPurchaseMembership,
  drainPendingStoreTransactions,
  indexMembershipProducts,
  isPermanentMembershipError,
  membershipErrorCode,
  membershipProductsView,
  openMembershipManagement,
  purchaseMembershipPlan,
  restoreMembershipPurchases,
  startPendingStoreDrain,
  type PendingStoreOutcome,
} from "../src/membershipPurchase.ts";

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

test("restore skips a permanently conflicted original and still submits later ones", async () => {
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
  const outcome = await restoreMembershipPurchases({
    core: spy.core,
    platform: fakePlatform(adapter),
  });
  assert.deepEqual(submitted, [
    { originalTransactionId: "orig-bad" },
    { originalTransactionId: "orig-good" },
  ]);
  assert.equal(outcome.submitted, 1);
  assert.equal(outcome.pendingConfirmation, false);
  assert.equal(outcome.status?.until, 12_000_000);
  assert.equal(spy.calls.status, 1);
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
    /membershipCanUpgrade=\{\s*membershipCanPurchase && membershipTop === "FREE"\s*\}/,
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
