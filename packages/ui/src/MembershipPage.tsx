import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useMembership } from "./CoreProvider.tsx";
import "./membership.css";
import {
  formatMembershipDate,
  type MembershipStrings,
} from "./membershipI18n.ts";
import { membershipPhase, refreshMembership } from "./membershipState.ts";
import type { VaultCoreClient } from "./types.ts";

/** The two one-time plans; both grant a fixed window, no auto-renewal. */
export type MembershipPlan = "quarterly" | "annual";

/** Store display prices, one per plan; absent means "do not show a price". */
export type MembershipProducts = Partial<
  Record<MembershipPlan, { displayPrice: string } | null>
>;

const DAY_MS = 86_400_000;

/**
 * Settings › Membership (settings redesign S5, one-time purchase model). Both
 * states render from the cached entitlement plus props only: the host owns the
 * store products and the purchase/restore wiring, so this page never composes
 * a price. It refreshes on open; there is no manual refresh control.
 */
export function MembershipPage({
  core,
  t,
  canPurchase,
  products = null,
  offline = false,
  purchasing = false,
  restoring = false,
  error = "",
  restoreError = "",
  restoreResult = null,
  onPurchase,
  onRestore,
  onOpenDoc,
}: {
  core: VaultCoreClient;
  t: MembershipStrings;
  canPurchase: boolean;
  /** Store products keyed by plan; only `displayPrice` is read. */
  products?: MembershipProducts | null;
  offline?: boolean;
  purchasing?: boolean;
  restoring?: boolean;
  /** Localized purchase failure text; empty when nothing failed. */
  error?: string;
  /** Localized restore failure text; empty when nothing failed. */
  restoreError?: string;
  restoreResult?: "restored" | "none" | null;
  onPurchase?: (plan: MembershipPlan) => void;
  onRestore?: () => void;
  onOpenDoc?: (doc: "terms" | "privacy") => void;
}) {
  const store = useMembership();
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const [plan, setPlan] = useState<MembershipPlan>("annual");
  const [dismissedError, setDismissedError] = useState("");
  const lastErrorRef = useRef(error);

  // Dismiss hides only the failure that was on screen. A new failure (even
  // with the same text, once the host clears and re-sets the prop) resets the
  // dismissal so it is shown again.
  useEffect(() => {
    if (error !== lastErrorRef.current) {
      lastErrorRef.current = error;
      setDismissedError("");
    }
  }, [error]);

  const phase = membershipPhase(snapshot, Date.now());
  const active = phase === "active";
  const untilMs = snapshot && snapshot.status.until > 0
    ? snapshot.status.until
    : 0;
  const untilLabel = untilMs > 0 ? formatMembershipDate(untilMs) : undefined;
  const daysLeft = untilMs > 0 ? Math.ceil((untilMs - Date.now()) / DAY_MS) : 0;
  const endingSoon = active && daysLeft > 0 && daysLeft <= 7;

  useEffect(() => {
    void refreshMembership(store, core);
  }, [store, core]);

  const planPrice = (id: MembershipPlan): string | null =>
    products?.[id]?.displayPrice ?? null;
  const price = planPrice(plan);
  const failure = error && error !== dismissedError ? error : "";

  // While the entitlement is still unknown (no cache yet, first refresh in
  // flight) the page keeps the Free presentation but disables buying: adding
  // time against an unresolved status could surprise an active member. The
  // page's own refresh flips it as soon as an authoritative answer lands.
  const purchaseReady =
    canPurchase &&
    typeof onPurchase === "function" &&
    !offline &&
    !purchasing &&
    phase !== "unknown";
  const restoreReady =
    typeof onRestore === "function" && !restoring && !purchasing && !offline;

  const planLabel =
    plan === "quarterly" ? t.planQuarterlyLabel : t.planAnnualLabel;
  const cta = purchasing
    ? t.purchasing
    : active
      ? price
        ? t.addWithPrice(planLabel, price)
        : t.add(planLabel)
      : price
        ? t.buyWithPrice(planLabel, price)
        : t.buy(planLabel);

  const headerValue = active
    ? endingSoon
      ? t.endsInDays(daysLeft)
      : untilLabel
        ? t.memberUntil(untilLabel)
        : null
    : (() => {
        const quarterly = planPrice("quarterly");
        const annual = planPrice("annual");
        const parts = [
          quarterly ? t.priceQuarterly(quarterly) : "",
          annual ? t.priceAnnual(annual) : "",
        ].filter((part) => part !== "");
        return parts.length > 0 ? parts.join(" · ") : null;
      })();

  const plans: Array<{
    id: MembershipPlan;
    label: string;
    sub: string;
    best: boolean;
  }> = [
    {
      id: "quarterly",
      label: t.planQuarterlyLabel,
      sub: t.planQuarterlySub,
      best: false,
    },
    {
      id: "annual",
      label: t.planAnnualLabel,
      sub: t.planAnnualSub,
      best: true,
    },
  ];

  return (
    <div className="membership-page">
      <div className={`membership-card${active ? " plus" : ""}`}>
        <div className="membership-badge-row">
          <span className={`membership-badge${active ? " plus" : ""}`}>
            {active ? t.badgePlus : t.badgeFree}
          </span>
          {headerValue ? (
            <span className="membership-renew">{headerValue}</span>
          ) : null}
        </div>
        <h2 className="membership-title">{t.plusTitle}</h2>
        <p className="membership-lede">{t.lede}</p>
      </div>

      {endingSoon ? (
        <div className="membership-notice">
          <p>{t.endingSoon(daysLeft)}</p>
        </div>
      ) : null}

      {failure ? (
        <div className="membership-notice" role="alert">
          <p>{failure}</p>
          <div className="membership-notice-actions">
            <button
              className="primary"
              type="button"
              disabled={!purchaseReady}
              onClick={() => onPurchase?.(plan)}
            >
              {t.retryPurchase}
            </button>
            <button
              className="ghost"
              type="button"
              onClick={() => setDismissedError(error)}
            >
              {t.dismiss}
            </button>
          </div>
        </div>
      ) : null}

      {restoreError ? (
        <div className="membership-notice" role="alert">
          <p>{restoreError}</p>
        </div>
      ) : null}
      {restoreResult === "restored" ? (
        <p className="membership-note" role="status">
          {t.restored}
        </p>
      ) : null}
      {restoreResult === "none" ? (
        <p className="membership-note" role="status">
          {t.restoreNone}
        </p>
      ) : null}
      {offline ? <p className="membership-note">{t.offlineNote}</p> : null}

      {failure ? null : (
        <div className="plan-wrap" role="group" aria-label={t.planGroup}>
          {plans.map(({ id, label, sub, best }) => {
            const selected = plan === id;
            const displayPrice = planPrice(id);
            return (
              <button
                className={`plan-card${selected ? " selected" : ""}`}
                key={id}
                type="button"
                aria-pressed={selected}
                disabled={purchasing}
                onClick={() => setPlan(id)}
              >
                <span>
                  <strong>
                    {label}
                    {best ? (
                      <span className="plan-tag">{t.bestValue}</span>
                    ) : null}
                  </strong>
                  <span className="plan-sub">{sub}</span>
                </span>
                {displayPrice ? (
                  <span className="plan-price">{displayPrice}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      <div className="membership-actions">
        {failure ? null : (
          <button
            className="primary"
            type="button"
            disabled={!purchaseReady}
            onClick={() => onPurchase?.(plan)}
          >
            {cta}
          </button>
        )}
        <button
          className="secondary"
          type="button"
          disabled={!restoreReady}
          onClick={onRestore}
        >
          {restoring ? t.restoring : t.restore}
        </button>
        {typeof onRestore !== "function" ? (
          <p className="membership-note">{t.restoreUnavailable}</p>
        ) : null}
      </div>

      <div className="membership-footer">
        <p className="membership-note">{t.oneTimeNote}</p>
        {onOpenDoc ? (
          <p className="membership-links">
            <button
              className="membership-link"
              type="button"
              onClick={() => onOpenDoc("terms")}
            >
              {t.termsLink}
            </button>
            <span aria-hidden="true">·</span>
            <button
              className="membership-link"
              type="button"
              onClick={() => onOpenDoc("privacy")}
            >
              {t.privacyLink}
            </button>
          </p>
        ) : null}
      </div>
    </div>
  );
}
