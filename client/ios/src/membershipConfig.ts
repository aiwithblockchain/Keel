import type { PurchasePeriodUnit } from "@keel/contracts";

/**
 * StoreKit membership product configuration (StoreKit P5).
 *
 * Final App Store Connect product ids (2026-12-18):
 * - quarterly: `keel.membership.quarterly` ($105.99 / 3 months, ASC 6849105055)
 * - annual:    `keel.membership.annual`    ($359.99 / 1 year,  ASC 6849107146)
 *
 * Build-time overrides use the same environment variables as the Rust shell
 * (`KEEL_MEMBERSHIP_QUARTERLY_PRODUCT_ID` / `KEEL_MEMBERSHIP_ANNUAL_PRODUCT_ID`,
 * or the legacy single `KEEL_MEMBERSHIP_PRODUCT_ID` for the annual plan).
 * Prices and billing periods are never read from here at runtime: they come
 * from StoreKit `Product`.
 */

export type MembershipPlan = "quarterly" | "annual";

/** Final default ids, mirrored in `packages/contracts/src/membership.ts`. */
export const DEFAULT_MEMBERSHIP_PRODUCT_IDS: Readonly<
  Record<MembershipPlan, string>
> = {
  quarterly: "keel.membership.quarterly",
  annual: "keel.membership.annual",
};

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/**
 * Resolves the configured product ids from explicit overrides. Blank values
 * fall back to the final defaults so a malformed build env cannot wipe out the
 * production ids.
 */
export function resolveMembershipProductIds(overrides?: {
  quarterly?: string;
  annual?: string;
  legacyAnnual?: string;
}): Record<MembershipPlan, string> {
  return {
    quarterly:
      nonEmpty(overrides?.quarterly) ?? DEFAULT_MEMBERSHIP_PRODUCT_IDS.quarterly,
    annual:
      nonEmpty(overrides?.annual) ??
      nonEmpty(overrides?.legacyAnnual) ??
      DEFAULT_MEMBERSHIP_PRODUCT_IDS.annual,
  };
}

// Vite `define` replaces these build-time constants; `typeof` keeps Node tests
// (which load the source without Vite) from throwing on undeclared names.
const BUILD_PRODUCT_IDS = resolveMembershipProductIds({
  quarterly:
    typeof __MEMBERSHIP_QUARTERLY_PRODUCT_ID__ !== "undefined"
      ? __MEMBERSHIP_QUARTERLY_PRODUCT_ID__
      : undefined,
  annual:
    typeof __MEMBERSHIP_ANNUAL_PRODUCT_ID__ !== "undefined"
      ? __MEMBERSHIP_ANNUAL_PRODUCT_ID__
      : undefined,
});

/** Effective product ids for this build. */
export const MEMBERSHIP_PRODUCT_IDS: Readonly<Record<MembershipPlan, string>> =
  BUILD_PRODUCT_IDS;

export interface MembershipProductSpec {
  plan: MembershipPlan;
  productId: string;
  periodUnit: PurchasePeriodUnit;
}

/** Store queries are ordered quarterly then annual. */
export const MEMBERSHIP_PRODUCT_SPECS: readonly MembershipProductSpec[] = [
  {
    plan: "quarterly",
    productId: MEMBERSHIP_PRODUCT_IDS.quarterly,
    periodUnit: "quarter",
  },
  {
    plan: "annual",
    productId: MEMBERSHIP_PRODUCT_IDS.annual,
    periodUnit: "year",
  },
];

export function membershipProductIdList(
  ids: Readonly<Record<MembershipPlan, string>> = MEMBERSHIP_PRODUCT_IDS,
): string[] {
  return [ids.quarterly, ids.annual];
}

export function productIdForPlan(
  plan: MembershipPlan,
  ids: Readonly<Record<MembershipPlan, string>> = MEMBERSHIP_PRODUCT_IDS,
): string {
  return ids[plan];
}

/** Maps a StoreKit product id back to the plan; unknown ids answer null. */
export function planForProductId(
  productId: string,
  ids: Readonly<Record<MembershipPlan, string>> = MEMBERSHIP_PRODUCT_IDS,
): MembershipPlan | null {
  if (productId === ids.quarterly) {
    return "quarterly";
  }
  if (productId === ids.annual) {
    return "annual";
  }
  return null;
}
