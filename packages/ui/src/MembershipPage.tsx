import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";

import type { PlatformKind } from "@keel/contracts";

import { useMembership } from "./CoreProvider.tsx";
import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import {
  formatMembershipDate,
  type MembershipStrings,
} from "./membershipI18n.ts";
import {
  membershipPhase,
  membershipPlanForArrow,
  membershipRefreshFailed,
  refreshMembership,
} from "./membershipState.ts";
import type { VaultCoreClient } from "./types.ts";

/** The two auto-renewing plans; both grant access until the period ends. */
export type MembershipPlan = "quarterly" | "annual";

/** Store display prices, one per plan; absent means "do not show a price". */
export type MembershipProducts = Partial<
  Record<MembershipPlan, { displayPrice: string } | null>
>;

const DAY_MS = 86_400_000;

/**
 * Settings › Membership. Auto-renewing plan cards, status and manage dialog
 * render from the cached entitlement plus props; price and purchase wiring
 * stay with the host (the page never composes a price). It refreshes on open
 * and offers a retry when the first read fails without a cached answer.
 */
export function MembershipPage({
  core,
  t,
  platform,
  canPurchase,
  products = null,
  offline = false,
  purchasing = false,
  restoring = false,
  error = "",
  restoreError = "",
  restoreResult = null,
  notice = "",
  onPurchase,
  onRestore,
  onOpenStoreSubscriptions,
  onOpenDoc,
  backRef,
}: {
  core: VaultCoreClient;
  t: MembershipStrings;
  platform: PlatformKind;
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
  /** Localized pending/staged purchase or restore notice; empty hides it. */
  notice?: string;
  onPurchase?: (plan: MembershipPlan) => void;
  onRestore?: () => void;
  onOpenStoreSubscriptions?: () => void;
  onOpenDoc?: (doc: "terms" | "privacy") => void;
  /** Settings owns system back; an open Manage dialog closes before the page. */
  backRef?: { current: (() => boolean) | null };
}) {
  const store = useMembership();
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const [plan, setPlan] = useState<MembershipPlan>("annual");
  const [dismissedError, setDismissedError] = useState("");
  const [checkFailed, setCheckFailed] = useState(false);
  const [checkingRetry, setCheckingRetry] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const manageDialogRef = useRef<HTMLDivElement | null>(null);
  const manageReturnRef = useRef<HTMLElement | null>(null);
  const lastErrorRef = useRef(error);
  const refreshSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useDialogFocus(manageOpen, manageDialogRef, closeManage);

  useEffect(() => {
    if (!backRef) {
      return;
    }
    backRef.current = () => {
      if (!manageOpen) {
        return false;
      }
      closeManage();
      return true;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, manageOpen]);

  useEffect(
    () => () => {
      restoreManageFocus();
    },
    [],
  );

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
  const checking = phase === "unknown";
  const active = phase === "active";
  const mobileStore = platform === "ios" || platform === "android";
  const untilMs = snapshot && snapshot.status.until > 0
    ? snapshot.status.until
    : 0;
  const untilLabel = untilMs > 0 ? formatMembershipDate(untilMs) : undefined;
  const daysLeft = untilMs > 0 ? Math.ceil((untilMs - Date.now()) / DAY_MS) : 0;
  const endingSoon = active && daysLeft > 0 && daysLeft <= 7;

  const runRefresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    setCheckingRetry(true);
    try {
      await refreshMembership(store, core);
    } catch {
      // refreshMembership records its failure streak; show the retry state.
    }
    if (!mountedRef.current || refreshSeqRef.current !== seq) {
      return;
    }
    setCheckFailed(membershipRefreshFailed(store));
    setCheckingRetry(false);
  }, [store, core]);

  useEffect(() => {
    mountedRef.current = true;
    void runRefresh();
    return () => {
      mountedRef.current = false;
    };
  }, [runRefresh]);

  const planPrice = (id: MembershipPlan): string | null =>
    products?.[id]?.displayPrice ?? null;
  const price = planPrice(plan);
  const failure = error && error !== dismissedError ? error : "";

  function restoreManageFocus() {
    const returnTo = manageReturnRef.current;
    manageReturnRef.current = null;
    if (!(returnTo instanceof HTMLElement)) {
      return;
    }
    requestAnimationFrame(() => {
      if (returnTo.isConnected) {
        returnTo.focus();
      }
    });
  }

  function openManage(trigger: HTMLElement) {
    manageReturnRef.current = trigger;
    setManageOpen(true);
  }

  function closeManage() {
    setManageOpen(false);
    restoreManageFocus();
  }

  function pickPlanFromKey(event: KeyboardEvent<HTMLDivElement>) {
    if (purchasing || checking) {
      return;
    }
    const next = membershipPlanForArrow(event.key, plan);
    if (!next) {
      return;
    }
    event.preventDefault();
    const group = event.currentTarget;
    setPlan(next);
    group.querySelector<HTMLButtonElement>(`[data-plan="${next}"]`)?.focus();
  }

  const purchaseReady =
    mobileStore &&
    canPurchase &&
    typeof onPurchase === "function" &&
    !offline &&
    !purchasing &&
    !checking;
  const restoreReady =
    mobileStore &&
    typeof onRestore === "function" &&
    !restoring &&
    !purchasing &&
    !offline &&
    !checking;

  const planLabel =
    plan === "quarterly" ? t.planQuarterlyLabel : t.planAnnualLabel;
  // `MembershipStatus` has no plan field, so an active member's current plan
  // cannot be known reliably. Keep the neutral Switch copy instead of guessing
  // a Current plan / Renew label until a contract-backed plan exists.
  const cta = purchasing
    ? t.purchasing
    : active
      ? price
        ? t.switchWithPrice(planLabel, price)
        : t.switchTo(planLabel)
      : price
        ? t.subscribeWithPrice(price)
        : t.subscribe;

  const headerValue = checking
    ? null
    : active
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
      <div className={`membership-card${active && !checking ? " plus" : ""}`}>
        <div className="membership-badge-row">
          <span
            className={`membership-badge${!checking && active ? " plus" : ""}`}
          >
            {checking ? t.badgeChecking : active ? t.badgePlus : t.badgeFree}
          </span>
          {!checking && headerValue ? (
            <span className="membership-renew">{headerValue}</span>
          ) : null}
        </div>
        <h2 className="membership-title">{t.plusTitle}</h2>
        <p className="membership-lede">{t.lede}</p>
        {checking ? (
          checkFailed ? (
            <>
              <p className="membership-checking" role="alert">
                {t.checkingFailed}
              </p>
              <div className="membership-notice-actions">
                <button
                  className="secondary"
                  type="button"
                  disabled={checkingRetry}
                  onClick={() => void runRefresh()}
                >
                  {checkingRetry ? t.checkingRetrying : t.checkingRetry}
                </button>
              </div>
            </>
          ) : (
            <p className="membership-checking" role="status">
              {t.checkingStatus}
            </p>
          )
        ) : null}
      </div>

      {checking ? null : (
        <>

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
      {offline ? (
        <p className="membership-note" role="status">
          {t.offlineNote}
        </p>
      ) : null}
      {notice ? (
        <p className="membership-note" role="status">
          {notice}
        </p>
      ) : null}

      {mobileStore ? (
        <>
          {failure ? null : (
            <div
              className="plan-wrap"
              role="radiogroup"
              aria-label={t.planGroup}
              onKeyDown={pickPlanFromKey}
            >
              {plans.map(({ id, label, sub, best }) => {
                const selected = plan === id;
                const displayPrice = planPrice(id);
                return (
                  <button
                    className={`plan-card${selected ? " selected" : ""}`}
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    data-plan={id}
                    disabled={purchasing || checking}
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
            {active ? (
              <button
                className="secondary"
                type="button"
                disabled={purchasing || checking}
                onClick={(event) => openManage(event.currentTarget)}
              >
                {t.manageSubscription}
              </button>
            ) : null}
          </div>
          {!canPurchase && !checking ? (
            <p className="membership-note">{t.purchaseUnavailable}</p>
          ) : null}
          {!checking && typeof onRestore !== "function" ? (
            <p className="membership-note">{t.restoreUnavailable}</p>
          ) : null}
        </>
      ) : (
        <p className="membership-note">{t.desktopNote}</p>
      )}
        </>
      )}

      <div className="membership-footer">
        {!checking ? (
          <p className="membership-note">{t.autoRenewNote}</p>
        ) : null}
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

      {manageOpen ? (
        <div className="dialog-wrap show">
          <div
            ref={manageDialogRef}
            className="dialog membership-manage"
            role="dialog"
            aria-modal="true"
            aria-labelledby="membership-manage-title"
          >
            <h2 id="membership-manage-title">{t.manageTitle}</h2>
            <p className="membership-manage-plan">
              <strong>{t.manageProduct}</strong>
            </p>
            {untilLabel ? <p>{t.memberUntil(untilLabel)}</p> : null}
            <p>{t.manageNote}</p>
            <div className="dialog-actions">
              {onOpenStoreSubscriptions ? (
                <button
                  className="primary"
                  type="button"
                  onClick={() => {
                    closeManage();
                    onOpenStoreSubscriptions();
                  }}
                >
                  {t.manageInStore}
                </button>
              ) : null}
              <button
                className="secondary"
                type="button"
                onClick={closeManage}
              >
                {t.manageClose}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
