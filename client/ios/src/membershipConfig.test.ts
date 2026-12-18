import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DEFAULT_MEMBERSHIP_PRODUCT_IDS,
  MEMBERSHIP_PRODUCT_IDS,
  MEMBERSHIP_PRODUCT_SPECS,
  membershipProductIdList,
  planForProductId,
  productIdForPlan,
  resolveMembershipProductIds,
} from "./membershipConfig.ts";

test("default product ids are the final App Store Connect ids", () => {
  assert.deepEqual(DEFAULT_MEMBERSHIP_PRODUCT_IDS, {
    quarterly: "keel.membership.quarterly",
    annual: "keel.membership.annual",
  });
  assert.deepEqual(MEMBERSHIP_PRODUCT_IDS, {
    quarterly: "keel.membership.quarterly",
    annual: "keel.membership.annual",
  });
  assert.deepEqual(membershipProductIdList(), [
    "keel.membership.quarterly",
    "keel.membership.annual",
  ]);
  assert.equal(productIdForPlan("quarterly"), "keel.membership.quarterly");
  assert.equal(productIdForPlan("annual"), "keel.membership.annual");
  assert.equal(planForProductId("keel.membership.quarterly"), "quarterly");
  assert.equal(planForProductId("keel.membership.annual"), "annual");
  assert.equal(planForProductId("com.huaxia.keel.membership.annual"), null);
});

test("product specs pair each plan with its StoreKit period unit", () => {
  assert.deepEqual(MEMBERSHIP_PRODUCT_SPECS, [
    {
      plan: "quarterly",
      productId: "keel.membership.quarterly",
      periodUnit: "quarter",
    },
    {
      plan: "annual",
      productId: "keel.membership.annual",
      periodUnit: "year",
    },
  ]);
});

test("build overrides replace ids and blank values fall back to defaults", () => {
  assert.deepEqual(
    resolveMembershipProductIds({
      quarterly: " test.quarterly ",
      annual: "test.annual",
    }),
    { quarterly: "test.quarterly", annual: "test.annual" },
  );
  assert.deepEqual(resolveMembershipProductIds({ annual: "legacy.annual" }), {
    quarterly: "keel.membership.quarterly",
    annual: "legacy.annual",
  });
  assert.deepEqual(
    resolveMembershipProductIds({
      quarterly: "   ",
      annual: "legacy.annual",
      legacyAnnual: "legacy.single",
    }),
    { quarterly: "keel.membership.quarterly", annual: "legacy.annual" },
  );
  assert.deepEqual(
    resolveMembershipProductIds({ legacyAnnual: "legacy.single" }),
    { quarterly: "keel.membership.quarterly", annual: "legacy.single" },
  );
});

test("no placeholder product ids remain in the config, StoreKit file or shell", () => {
  const files = [
    "./membershipConfig.ts",
    "../src-tauri/src/purchases.rs",
    "../src-tauri/gen/apple/Keel.storekit",
    "../../../packages/contracts/src/membership.ts",
  ];
  for (const relative of files) {
    const text = readFileSync(new URL(relative, import.meta.url), "utf8");
    assert.doesNotMatch(
      text,
      /\.placeholder/,
      `${relative} must not keep placeholder product ids`,
    );
  }
  const storekit = JSON.parse(
    readFileSync(
      new URL("../src-tauri/gen/apple/Keel.storekit", import.meta.url),
      "utf8",
    ),
  ) as {
    subscriptionGroups: {
      name: string;
      subscriptions: { productID: string; displayPrice: string }[];
    }[];
  };
  const group = storekit.subscriptionGroups[0];
  assert.equal(group.name, "Keel Membership");
  assert.deepEqual(
    group.subscriptions.map((item) => [item.productID, item.displayPrice]),
    [
      ["keel.membership.quarterly", "105.99"],
      ["keel.membership.annual", "359.99"],
    ],
  );
});
