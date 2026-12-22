import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";

import type { PlatformKind } from "@keel/contracts";

import { useMembership, useMembershipController } from "./CoreProvider.tsx";
import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import {
  formatMembershipDateWithZone,
  formatMembershipRemaining,
  membershipChannelNote,
  membershipErrorStrings,
  membershipPurchaseChannel,
  type MembershipStrings,
} from "./membershipI18n.ts";
import {
  membershipPhase,
  membershipPlanForArrow,
  membershipPlanForProductId,
  membershipStoreKitManaged,
  membershipTierPlan,
  membershipTopState,
  type MembershipOperationPhase,
  type MembershipPlanName,
  type MembershipProductPrices,
  type MembershipStore,
} from "./membershipState.ts";
import type { VaultCoreClient } from "./types.ts";

/** The two auto-renewing plans; both grant access until the period ends. */
export type MembershipPlan = MembershipPlanName;

/** Store display prices, one per plan; absent means "do not show a price". */
export type MembershipProducts = MembershipProductPrices;

const PLAN_ORDER: MembershipPlanName[] = ["annual", "quarterly"];

function planName(t: MembershipStrings, plan: MembershipPlanName): string {
  return plan === "annual" ? t.planAnnualLabel : t.planQuarterlyLabel;
}

function processingCopy(
  t: MembershipStrings,
  operation: MembershipStore["operation"],
): {
  title: string;
  sub: string;
  leave: string;
  steps: boolean;
  authNote: boolean;
  dismiss: boolean;
} {
  if (!operation) {
    return {
      title: t.processingValue,
      sub: "",
      leave: "",
      steps: false,
      authNote: false,
      dismiss: false,
    };
  }
  const phase: MembershipOperationPhase = operation.phase;
  if (phase === "AWAITING_APPROVAL") {
    return {
      title: t.awaitingTitle,
      sub: t.awaitingSub,
      leave: t.awaitingDismissHint,
      steps: false,
      authNote: false,
      dismiss: true,
    };
  }
  if (phase === "RESTORING") {
    return {
      title: t.restoring,
      sub: t.restoreAuthNote,
      leave: "",
      steps: false,
      authNote: true,
      dismiss: false,
    };
  }
  if (phase === "PURCHASING") {
    return {
      title: t.purchasing,
      sub: "",
      leave: "",
      steps: false,
      authNote: false,
      dismiss: false,
    };
  }
  if (operation.kind === "restore") {
    return {
      title: t.restoreStagedNotice,
      sub: t.restoreStagedSub,
      leave: t.confirmingLeave,
      steps: false,
      authNote: false,
      dismiss: false,
    };
  }
  if (operation.kind === "switch" || operation.fromEntitlement === "plus") {
    const target = operation.targetPlan;
    return {
      title:
        target === "quarterly"
          ? t.switchingConfirmQuarterly
          : t.switchingConfirmAnnual,
      sub: t.switchingConfirmSub,
      leave: t.confirmingLeave,
      steps: false,
      authNote: false,
      dismiss: false,
    };
  }
  return {
    title: t.confirmingTitle,
    sub: t.confirmingSub,
    leave: t.confirmingLeave,
    steps: true,
    authNote: false,
    dismiss: false,
  };
}

/**
 * Settings › Membership. State-first page: FREE offers the two plans and the
 * restore text entry; FREE-layer operations use a lightweight PROCESSING page
 * with no purchase CTA; PLUS keeps the current plan card during switches and
 * offers at most one plan-change entry.
 */
export function MembershipPage({
  core: _core,
  t,
  platform,
  canPurchase,
  products = null,
  offline = false,
  onOpenDoc,
  backRef,
}: {
  core?: VaultCoreClient;
  t: MembershipStrings;
  platform: PlatformKind;
  canPurchase: boolean;
  /** Store products keyed by plan; only `displayPrice` is read. */
  products?: MembershipProducts | null;
  offline?: boolean;
  onOpenDoc?: (doc: "terms" | "privacy") => void;
  /** Settings owns system back; an open Manage dialog closes before the page. */
  backRef?: { current: (() => boolean) | null };
}) {
  const store = useMembership();
  const controller = useMembershipController();
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const snapshot = store.getSnapshot();
  const operation = store.operation;
  const [plan, setPlan] = useState<MembershipPlan>("annual");
  const [now, setNow] = useState(() => Date.now());
  const [checkingRetry, setCheckingRetry] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const manageDialogRef = useRef<HTMLDivElement | null>(null);
  const manageReturnRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  useDialogFocus(manageOpen, manageDialogRef, closeManage);

  useEffect(() => {
    mountedRef.current = true;
    void controller.refreshNow();
    if (canPurchase) {
      void controller.loadProducts();
    }
    return () => {
      mountedRef.current = false;
      controller.dismissBanner();
    };
  }, [canPurchase, controller]);

  useEffect(() => {
    const timer = setInterval(() => {
      const next = Date.now();
      setNow(next);
      store.expireIfDue(next);
    }, 30_000);
    return () => clearInterval(timer);
  }, [store]);

  // Local expiry tick keeps the date/remaining text and FREE transition exact
  // even before the confirmation/refresh request returns.
  const untilMs = snapshot?.status.until ?? 0;
  useEffect(() => {
    if (untilMs <= Date.now()) {
      return;
    }
    const delay = Math.min(
      Math.max(0, untilMs - Date.now()),
      86_400_000,
    );
    const timer = setTimeout(() => {
      const next = Date.now();
      setNow(next);
      store.expireIfDue(next);
    }, delay);
    return () => clearTimeout(timer);
  }, [store, untilMs, now]);

  useEffect(() => {
    if (!store.banner) {
      return;
    }
    const timer = setTimeout(() => controller.dismissBanner(), 4_000);
    return () => clearTimeout(timer);
  }, [controller, store.banner]);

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

  const runRefresh = useCallback(async () => {
    setCheckingRetry(true);
    try {
      await controller.retryStatus();
    } finally {
      if (mountedRef.current) {
        setCheckingRetry(false);
      }
    }
  }, [controller]);

  const phase = membershipPhase(snapshot, now);
  const top = membershipTopState(store, now);
  const active = phase === "active";
  const mobileStore = platform === "ios" || platform === "android";
  const iosStore = platform === "ios";
  const status = snapshot?.status;
  const until = status && status.until > 0 ? status.until : 0;
  const fullUntil = until > 0 ? formatMembershipDateWithZone(until, t) : "";
  const remaining =
    until > now ? formatMembershipRemaining(until - now, t) : "";
  const currentPlan = membershipTierPlan(status?.tier);
  const managed =
    iosStore && active && status
      ? membershipStoreKitManaged(status, now, controller.products)
      : false;
  const channel = membershipPurchaseChannel(status?.source);
  // Cross-channel PLUS stays read-only on any host; an iOS host with an iOS
  // source keeps the existing managed/unknown-metadata behavior untouched.
  const crossChannelReadOnly =
    top === "PLUS" &&
    active &&
    status !== undefined &&
    !managed &&
    !(iosStore && channel === "app_store");
  const otherPlan: MembershipPlanName | null =
    currentPlan === "annual"
      ? "quarterly"
      : currentPlan === "quarterly"
        ? "annual"
        : null;
  const serverHasPending =
    typeof status?.pendingProductId === "string" &&
    status.pendingProductId.length > 0;
  const serverPendingPlan = membershipPlanForProductId(
    status?.pendingProductId,
    controller.products,
  );
  const localPending = store.pendingPlanChange;
  const pendingTarget = !currentPlan
    ? null
    : ((serverPendingPlan && serverPendingPlan !== currentPlan
        ? serverPendingPlan
        : null) ??
      (localPending && localPending.targetTier !== currentPlan
        ? localPending.targetTier
        : null));
  const planPrice = (id: MembershipPlanName): string | null =>
    products?.[id]?.displayPrice ?? null;
  const price = planPrice(plan);
  const selectedProductMissing =
    controller.products !== null && !controller.products[plan];
  const errorText = store.error
    ? membershipErrorStrings(store.error.code, t.locale)
    : "";
  const noticeText =
    store.notice === "membershipEnded"
      ? t.membershipEnded
      : store.notice === "awaitingNotApproved"
        ? active
          ? t.awaitingNotApprovedSwitch
          : t.awaitingNotApproved
        : store.notice === "restoreNone"
          ? t.restoreNone
          : "";
  const bannerText =
    store.banner === "welcome"
      ? t.welcomeBanner
      : store.banner === "restored"
        ? t.restored
        : store.banner === "active"
          ? t.restoreActive
          : "";
  const purchaseReady =
    mobileStore &&
    canPurchase &&
    top === "FREE" &&
    !offline &&
    !operation &&
    !checkingRetry &&
    !store.purchaseBlocked &&
    !selectedProductMissing;
  const restoreReady =
    mobileStore &&
    canPurchase &&
    top === "FREE" &&
    !offline &&
    !operation &&
    !checkingRetry;
  const processing = operation ? processingCopy(t, operation) : null;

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
    void controller.refreshNow();
  }

  function pickPlanFromKey(event: KeyboardEvent<HTMLDivElement>) {
    if (!purchaseReady || top !== "FREE") {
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

  const badgeClass =
    top === "PLUS"
      ? " plus"
      : top === "FREE"
        ? ""
        : top === "PROCESSING"
          ? " processing"
          : "";
  const badgeText =
    top === "PLUS"
      ? t.badgePlus
      : top === "FREE"
        ? t.badgeFree
        : top === "PROCESSING"
          ? t.badgeProcessing
          : t.badgeChecking;
  const headerValue =
    top === "PLUS"
      ? crossChannelReadOnly
        ? t.activeStatus
        : operation
          ? operation.phase === "AWAITING_APPROVAL"
            ? t.awaitingTitle
            : operation.kind === "switch" || operation.fromEntitlement === "plus"
              ? t.changePlan
              : t.processingValue
          : t.activeStatus
      : top === "PROCESSING"
        ? t.processingValue
        : null;

  const heroStatus = top === "FREE" ? t.freeStatus : headerValue;
  const heroStatusClass =
    top === "PLUS" ? "membership-renew" : "membership-renew neutral";
  const heroTitle =
    top === "PLUS"
      ? t.plusTitle
      : top === "FREE"
        ? t.freeTitle
        : t.statusTitle;
  const heroLede =
    top === "PLUS" ? t.lede : top === "FREE" ? t.freeLede : null;
  const showUpgradeHeading = top === "FREE" && iosStore;
  const platformNote =
    platform === "android"
      ? t.androidNote
      : platform !== "ios"
        ? t.desktopNote
        : "";
  const channelNote =
    crossChannelReadOnly && status
      ? membershipChannelNote(status.source, t)
      : "";
  const plusNote = crossChannelReadOnly
    ? currentPlan === null
      ? ""
      : channelNote
    : platformNote;
  const showAutoRenewStatus = managed || crossChannelReadOnly;
  const footerNote =
    platform === "android"
      ? top === "PROCESSING"
        ? platformNote
        : ""
      : crossChannelReadOnly
        ? ""
        : top === "PLUS" && (status?.autoRenew !== true || !managed)
          ? t.renewUnknownNote
          : t.autoRenewNote;
  const showFooter = top === "FREE" || top === "PLUS" || top === "PROCESSING";

  const planCards = PLAN_ORDER.map((id) => {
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
        disabled={!purchaseReady}
        onClick={() => setPlan(id)}
      >
        <span>
          <strong>
            {planName(t, id)}
            {id === "annual" ? (
              <span className="plan-tag">{t.bestValue}</span>
            ) : null}
          </strong>
          <span className="plan-sub">
            {id === "annual" ? t.planAnnualSub : t.planQuarterlySub}
          </span>
        </span>
        {displayPrice ? (
          <span className="plan-price">
            {id === "annual"
              ? t.priceAnnual(displayPrice)
              : t.priceQuarterly(displayPrice)}
          </span>
        ) : null}
      </button>
    );
  });

  return (
    <div className="membership-page">
      {bannerText ? (
        <div className="membership-banner" role="status">
          <span aria-hidden="true">✓</span>
          <span>{bannerText}</span>
        </div>
      ) : null}

      <div className={`membership-card${top === "PLUS" ? " plus" : ""}`}>
        <div className="membership-badge-row">
          <span className={`membership-badge${badgeClass}`}>
            {badgeText}
          </span>
          {heroStatus ? (
            <span className={heroStatusClass}>{heroStatus}</span>
          ) : null}
        </div>
        <h2 className="membership-title">{heroTitle}</h2>
        {heroLede ? (
          <p className="membership-lede">{heroLede}</p>
        ) : null}
        {top === "CHECKING" || top === "CHECK_FAILED" ? (
          top === "CHECK_FAILED" || checkingRetry ? (
            top === "CHECK_FAILED" ? (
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
          ) : (
            <p className="membership-checking" role="status">
              {t.checkingStatus}
            </p>
          )
        ) : null}
      </div>

      {errorText ? (
        <div className="membership-notice" role="alert">
          <p>{errorText}</p>
          {store.purchaseBlocked ? (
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
          ) : null}
        </div>
      ) : null}

      {(top === "FREE" || top === "PLUS") && noticeText ? (
        <p className="membership-note" role="status">
          {noticeText}
        </p>
      ) : null}

      {showUpgradeHeading ? (
        <h3 className="membership-upgrade-heading">{t.upgradeHeading}</h3>
      ) : null}

      {top === "FREE" || top === "PLUS" ? (
        <p className="membership-note">{t.addressBindingNote}</p>
      ) : null}

      {top === "FREE" || top === "PLUS" ? (
        offline ? (
          <p className="membership-note" role="status">
            {t.offlineNote}
          </p>
        ) : null
      ) : null}

      {top === "PROCESSING" && processing ? (
        <div className="membership-sync-card" role="status">
          <div className="membership-sync-ring" aria-hidden="true" />
          <h3 className="membership-sync-title">{processing.title}</h3>
          {processing.sub ? (
            <p className="membership-sync-sub">
              {processing.authNote && !iosStore
                ? platformNote || t.desktopNote
                : processing.sub}
            </p>
          ) : null}
          {processing.steps ? (
            <ul className="membership-steps">
              <li>{t.confirmingStep1}</li>
              <li>{t.confirmingStep2}</li>
              <li>{t.confirmingStep3}</li>
            </ul>
          ) : null}
          {processing.dismiss ? (
            <>
              <p className="membership-sync-hint">{processing.leave}</p>
              <button
                className="membership-dismiss"
                type="button"
                onClick={() => controller.dismissAwaitingApproval()}
              >
                {t.awaitingDismiss}
              </button>
            </>
          ) : processing.leave ? (
            <p className="membership-sync-hint">{processing.leave}</p>
          ) : null}
        </div>
      ) : null}

      {top === "FREE" ? (
        <>
          {mobileStore ? (
            iosStore ? (
              <>
              <div
                className="plan-wrap"
                role="radiogroup"
                aria-label={t.planGroup}
                onKeyDown={pickPlanFromKey}
              >
                {planCards}
              </div>

              <div className="membership-actions">
                <button
                  className="primary"
                  type="button"
                  disabled={!purchaseReady}
                  onClick={() => void controller.purchase(plan)}
                >
                  {price ? t.subscribeWithPrice(price) : t.subscribe}
                </button>
                <button
                  className="membership-restore-link"
                  type="button"
                  disabled={!restoreReady}
                  onClick={() => void controller.restore()}
                >
                  {t.restore}
                </button>
                <p className="membership-restore-hint">{t.restoreHint}</p>
              </div>
              {!canPurchase ? (
                <p className="membership-note">{t.purchaseUnavailable}</p>
              ) : null}
              {platformNote ? (
                <p className="membership-note">{platformNote}</p>
              ) : null}
              </>
            ) : (
              <p className="membership-note">{platformNote}</p>
            )
          ) : (
            <p className="membership-note">{t.desktopNote}</p>
          )}
        </>
      ) : null}

      {top === "PLUS" && status ? (
        <>
          <div className="membership-current-card">
            <div className="membership-current-head">
              <span className="membership-current-label">
                {t.currentSubscription}
              </span>
              {showAutoRenewStatus && status.autoRenew === true ? (
                <span className="membership-pill on">
                  <span aria-hidden="true">●</span>
                  {t.autoRenewing}
                </span>
              ) : showAutoRenewStatus && status.autoRenew === false ? (
                <span className="membership-pill off">
                  <span aria-hidden="true">●</span>
                  {t.autoRenewOff}
                </span>
              ) : null}
            </div>
            <p className="membership-current-plan">
              {currentPlan === "annual"
                ? t.currentPlanAnnual
                : currentPlan === "quarterly"
                  ? t.currentPlanQuarterly
                  : t.currentPlanUnknown}
            </p>
            {currentPlan === null ? (
              <p className="membership-note">
                {crossChannelReadOnly
                  ? channelNote
                  : iosStore
                    ? t.currentPlanUnknownNote
                    : platformNote || t.desktopNote}
              </p>
            ) : null}
            {fullUntil ? (
              <p className="membership-current-until">
                {t.memberUntil(fullUntil)}
              </p>
            ) : null}
            {remaining && showAutoRenewStatus ? (
              <p className="membership-remaining">{remaining}</p>
            ) : null}
            {managed && !crossChannelReadOnly ? (
              <button
                className="secondary membership-manage-button"
                type="button"
                disabled={!canPurchase}
                onClick={(event) => openManage(event.currentTarget)}
              >
                {t.manageSubscription}
              </button>
            ) : null}
          </div>

          {!managed || crossChannelReadOnly ? null : operation ? (
            operation.phase === "AWAITING_APPROVAL" ? (
              <div className="membership-sync-card" role="status">
                <h3 className="membership-sync-title">{t.awaitingTitle}</h3>
                <p className="membership-sync-sub">{t.awaitingSub}</p>
                <p className="membership-sync-hint">
                  {t.awaitingDismissHint}
                </p>
                <button
                  className="membership-dismiss"
                  type="button"
                  onClick={() => controller.dismissAwaitingApproval()}
                >
                  {t.awaitingDismiss}
                </button>
              </div>
            ) : (
              <div className="membership-sync-card" role="status">
                <div className="membership-sync-ring" aria-hidden="true" />
                <h3 className="membership-sync-title">
                  {operation.kind === "switch" ||
                  operation.fromEntitlement === "plus"
                    ? operation.targetPlan === "quarterly"
                      ? t.switchingConfirmQuarterly
                      : t.switchingConfirmAnnual
                    : t.confirmingTitle}
                </h3>
                <p className="membership-sync-sub">
                  {operation.kind === "switch" ||
                  operation.fromEntitlement === "plus"
                    ? t.switchingConfirmSub
                    : t.confirmingSub}
                </p>
                <p className="membership-sync-hint">{t.confirmingLeave}</p>
              </div>
            )
          ) : pendingTarget ? (
            <div className="change-card">
              <div className="change-card-head">
                <strong>{t.planChangeRequested}</strong>
                <span className="change-tag pending">{t.pendingLabel}</span>
              </div>
              <p className="change-text">
                {t.pendingPlanChangeText(
                  planName(t, currentPlan ?? "annual"),
                  fullUntil,
                  planName(t, pendingTarget),
                )}
              </p>
              <button
                className="secondary"
                type="button"
                disabled
              >
                {t.pendingPlanChangeButton}
              </button>
            </div>
          ) : currentPlan &&
            otherPlan &&
            planPrice(otherPlan) &&
            !serverHasPending &&
            !localPending &&
            !operation &&
            !crossChannelReadOnly ? (
            <div className="change-card">
              <div className="change-card-head">
                <strong>{t.changePlan}</strong>
                <span className="change-tag">
                  {otherPlan === "annual" ? t.toAnnual : t.toQuarterly}
                </span>
              </div>
              <button
                className="primary"
                type="button"
                disabled={
                  !canPurchase || offline || !mobileStore || store.purchaseBlocked
                }
                onClick={() => void controller.purchase(otherPlan)}
              >
                {otherPlan === "annual"
                  ? t.switchToAnnualWithPrice(planPrice(otherPlan) ?? "")
                  : t.switchToQuarterlyWithPrice(
                      planPrice(otherPlan) ?? "",
                    )}
              </button>
              <p className="change-rules">{t.switchRules}</p>
            </div>
          ) : null}

          {plusNote ? (
            <p className="membership-note">{plusNote}</p>
          ) : null}
        </>
      ) : null}

      {showFooter ? (
        <div className="membership-footer">
          {footerNote ? (
            <p className="membership-note">{footerNote}</p>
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
      ) : null}

      {manageOpen && managed && !crossChannelReadOnly ? (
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
              <strong>
                {currentPlan === "annual"
                  ? t.currentPlanAnnual
                  : currentPlan === "quarterly"
                    ? t.currentPlanQuarterly
                    : t.manageProduct}
              </strong>
            </p>
            {fullUntil ? (
              <p className="membership-manage-until">
                {t.memberUntil(fullUntil)}
              </p>
            ) : null}
            <p>
              {status?.autoRenew === false
                ? t.manageNoteAutoRenewOff
                : t.manageNote}
            </p>
            <div className="dialog-actions">
              <button
                className="primary"
                type="button"
                disabled={!canPurchase}
                onClick={() => {
                  closeManage();
                  void controller.openManagement();
                }}
              >
                {t.manageInStore}
              </button>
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
