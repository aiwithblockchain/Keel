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
  formatMembershipDateLocal,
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
  type MembershipPageState,
  type MembershipPlanName,
  type MembershipProductPrices,
  type MembershipStore,
  type MembershipTopState,
  type OwnershipConflictKind,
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
  onOpenSupport,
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
  /** Routes to Settings → Help & legal → Support from the blocked cards. */
  onOpenSupport?: () => void;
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
  const [rechecking, setRechecking] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const manageDialogRef = useRef<HTMLDivElement | null>(null);
  const manageReturnRef = useRef<HTMLElement | null>(null);
  const conflictTitleRef = useRef<HTMLHeadingElement | null>(null);
  const wasRecheckingRef = useRef(false);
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
  }, [controller, store]);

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

  const phase = membershipPhase(snapshot, now);
  const topRaw = membershipTopState(store, now);
  const pageState: MembershipPageState = canPurchase
    ? controller.pageState(now)
    : topRaw;
  const blocked = canPurchase && pageState === "BLOCKED";
  const blockedUnbound = canPurchase && pageState === "BLOCKED_UNBOUND";
  const probeFailedView = canPurchase && pageState === "PROBE_FAILED";
  const neutralHero = blocked || blockedUnbound || probeFailedView;
  // Probe-gated states render through the existing CHECKING/PROCESSING shells;
  // blocked/unbound/failed use the neutral page and hide the FREE/PLUS bodies.
  const top: MembershipTopState =
    canPurchase && topRaw === "FREE" && pageState === "CHECKING"
      ? "CHECKING"
      : canPurchase && topRaw === "FREE" && pageState === "PROCESSING"
        ? "PROCESSING"
        : topRaw;
  const probeChecking =
    canPurchase && topRaw === "FREE" && top === "CHECKING";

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

  const runRecheck = useCallback(async () => {
    if (rechecking) {
      return;
    }
    setRechecking(true);
    try {
      // A user-triggered "Check again" always runs the audit with AppStore.sync,
      // including retries from PROBE_FAILED (v3.4 §2.3); a failed recheck keeps
      // the current card and never clears the conflict.
      await controller.recheckEntitlement();
    } finally {
      if (mountedRef.current) {
        setRechecking(false);
      }
    }
  }, [controller, rechecking]);

  // After the blocked-card recheck settles, return focus to the card title.
  useEffect(() => {
    if (wasRecheckingRef.current && !rechecking && mountedRef.current) {
      conflictTitleRef.current?.focus({ preventScroll: true });
    }
    wasRecheckingRef.current = rechecking;
  }, [rechecking]);
  const active = phase === "active";
  const mobileStore = platform === "ios" || platform === "android";
  const iosStore = platform === "ios";
  const status = snapshot?.status;
  const until = status && status.until > 0 ? status.until : 0;
  const fullUntil = until > 0 ? formatMembershipDateLocal(until, t) : "";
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
  const pendingTarget = !currentPlan
    ? null
    : serverPendingPlan && serverPendingPlan !== currentPlan
      ? serverPendingPlan
      : null;
  const planPrice = (id: MembershipPlanName): string | null =>
    products?.[id]?.displayPrice ?? null;
  const price = planPrice(plan);
  const selectedProductMissing =
    controller.products !== null && !controller.products[plan];
  const errorText = store.error
    ? membershipErrorStrings(store.error.code, t.locale)
    : "";
  // Expired-own expiry joins the FREE status strip as its second line; every
  // other notice keeps the neutral notice card below the strip.
  const statusSubText =
    !neutralHero &&
    top === "FREE" &&
    canPurchase &&
    store.notice === "membershipEnded" &&
    fullUntil
      ? t.expiredOwnNote(fullUntil)
      : "";
  const noticeText =
    store.notice === "membershipEnded"
      ? canPurchase
        ? fullUntil
          ? ""
          : t.unboundEndedNote
        : t.membershipEnded
      : store.notice === "awaitingNotApproved"
        ? active
          ? t.awaitingNotApprovedSwitch
          : t.awaitingNotApproved
        : store.notice === "restoreNone"
          ? t.restoreNone
          : canPurchase &&
              top === "FREE" &&
              (store.unboundEnded || store.localExpiredOwn)
            ? t.unboundEndedNote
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
    !neutralHero &&
    !offline &&
    !operation &&
    !checkingRetry &&
    !store.purchaseBlocked &&
    !selectedProductMissing;
  const processing = operation
    ? processingCopy(t, operation)
    : top === "PROCESSING"
      ? processingCopy(t, null)
      : null;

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

  // Neutral states (CHECKING/CHECK_FAILED/PROCESSING and blocked/unbound/
  // probe-failed) keep the neutral status card; FREE uses the compact status
  // strip and PLUS uses the merged account card.
  const neutralCard = neutralHero || (top !== "FREE" && top !== "PLUS");
  const neutralBadgeClass =
    !neutralHero && top === "PROCESSING" ? " processing" : "";
  const neutralBadgeText = neutralHero
    ? t.badgeFree
    : top === "PROCESSING"
      ? t.badgeProcessing
      : t.badgeChecking;
  const checkingLabel = probeChecking ? t.checkingEntitlement : t.checkingStatus;

  const ownership = store.ownershipConflict;
  const conflictConfirmed = ownership?.confirmed === true;
  const conflictKind: OwnershipConflictKind | null = conflictConfirmed
    ? (ownership?.kind ?? null)
    : null;
  const conflictTitle = blocked
    ? conflictKind === "active_other"
      ? t.conflictActiveTitle
      : conflictKind === "expired_other"
        ? t.conflictExpiredTitle
        : conflictKind === "unknown"
          ? t.conflictUnknownTitle
          : t.conflictNeutralTitle
    : blockedUnbound
      ? store.unboundState === "active"
        ? t.unboundActiveTitle
        : t.unboundUnknownTitle
      : "";
  const conflictUnconfirmedPurchase = ownership?.detectedVia === "purchase";
  const conflictBody = blocked
    ? conflictKind === "active_other"
      ? t.conflictActiveBody
      : conflictKind === "expired_other"
        ? t.conflictExpiredBody
        : conflictKind === "unknown"
          ? t.conflictUnknownBody
          : conflictUnconfirmedPurchase
            ? t.conflictPurchaseBodyUnconfirmed
            : t.conflictUnconfirmedBody
    : blockedUnbound
      ? store.unboundState === "active"
        ? t.unboundActiveBody
        : t.unboundUnknownBody
      : "";
  // expired_other leads with "Check again"; other blocked/unbound kinds lead
  // with "Manage subscription in the App Store".
  const conflictPrimaryRecheck = blocked && conflictKind === "expired_other";
  const conflictHintKind = store.conflictHint?.kind ?? null;
  const conflictAlert =
    blocked &&
    (store.purchaseConflict !== null ||
      (conflictConfirmed &&
        (conflictHintKind === "purchase" || conflictHintKind === "switch")));
  const conflictAlertConfirmed =
    conflictConfirmed &&
    (store.purchaseConflict?.confirmed === true ||
      conflictHintKind === "purchase" ||
      conflictHintKind === "switch");
  const conflictAlertBody = conflictAlertConfirmed
    ? t.conflictPurchaseBody
    : t.conflictPurchaseBodyUnconfirmed;
  const conflictRecheckFailed =
    (blocked || blockedUnbound) &&
    store.entitlementProbe.recheckFailed === true;
  const probe = store.entitlementProbe;
  const probeBackoffMs =
    probe.status === "failed" &&
    probe.failedAt !== undefined &&
    probe.retryAfterMs !== undefined
      ? Math.max(0, probe.failedAt + probe.retryAfterMs - now)
      : 0;
  const conflictActionsDisabled = rechecking || offline;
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
    !neutralHero && platform === "android" && top === "PROCESSING"
      ? platformNote
      : "";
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
        <span className="membership-plan-head">
          <span className="membership-plan-radio" aria-hidden="true" />
          <span className="plan-name">{planName(t, id)}</span>
          {id === "annual" ? (
            <span className="plan-tag">{t.bestValue}</span>
          ) : null}
        </span>
        {displayPrice ? (
          <span className="membership-price-row">
            <span className="membership-price">{displayPrice}</span>
            <span className="membership-period">
              {id === "annual" ? t.periodAnnual : t.periodQuarterly}
            </span>
          </span>
        ) : null}
        <span className="plan-sub">
          {id === "annual" ? t.planAnnualSub : t.planQuarterlySub}
        </span>
      </button>
    );
  });

  return (
    <div className="membership-page">
      {!neutralHero && bannerText ? (
        <div className="membership-banner" role="status">
          <span aria-hidden="true">✓</span>
          <span>{bannerText}</span>
        </div>
      ) : null}

      {conflictAlert ? (
        <div className="membership-conflict-alert" role="alert">
          <h3 className="membership-conflict-alert-title">
            {t.conflictPurchaseTitle}
          </h3>
          <p className="membership-conflict-alert-body">{conflictAlertBody}</p>
        </div>
      ) : null}

      {neutralCard ? (
        <div className="membership-card">
          <div className="membership-badge-row">
            <span className={`membership-badge${neutralBadgeClass}`}>
              {neutralBadgeText}
            </span>
          </div>
          <h2 className="membership-title">{t.statusTitle}</h2>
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
                  {checkingLabel}
                </p>
              )
            ) : (
              <p className="membership-checking" role="status">
                {checkingLabel}
              </p>
            )
          ) : null}
        </div>
      ) : null}

      {top === "FREE" && !neutralHero ? (
        <div className="membership-status">
          <div className="membership-status-row">
            <span className="membership-badge">{t.badgeFree}</span>
            <span className="membership-status-text">{t.freeStatus}</span>
          </div>
          {statusSubText ? (
            <p className="membership-status-sub" role="status">
              {statusSubText}
            </p>
          ) : null}
        </div>
      ) : null}

      {top === "PLUS" && status ? (
        <section
          className="membership-account-card"
          aria-labelledby="membership-account-title"
        >
          <div className="membership-account-head">
            <span className="membership-badge plus">{t.badgePlus}</span>
            <span className="membership-account-status">{t.activeStatus}</span>
            {showAutoRenewStatus && status.autoRenew === true ? (
              <span className="membership-pill on">
                <span className="dot" aria-hidden="true" />
                {t.autoRenewing}
              </span>
            ) : showAutoRenewStatus && status.autoRenew === false ? (
              <span className="membership-pill off">
                <span className="dot" aria-hidden="true" />
                {t.autoRenewOff}
              </span>
            ) : null}
          </div>
          <h2
            className="membership-account-title"
            id="membership-account-title"
          >
            {t.plusTitle}
          </h2>
          <p className="membership-benefit">{t.plusBenefit}</p>
          <div className="membership-account-detail">
            <span className="membership-plan-line">
              {currentPlan === "annual"
                ? t.currentPlanAnnual
                : currentPlan === "quarterly"
                  ? t.currentPlanQuarterly
                  : t.currentPlanUnknown}
            </span>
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
              <span className="membership-until">
                {t.memberUntil(fullUntil)}
              </span>
            ) : null}
            <span className="membership-renew-line">
              {showAutoRenewStatus && status.autoRenew === true ? (
                <span className="membership-renew-note">
                  {t.autoRenewOnLine}
                </span>
              ) : showAutoRenewStatus && status.autoRenew === false ? (
                remaining ? (
                  <span className="membership-renew-note warn">
                    {remaining}
                  </span>
                ) : null
              ) : (
                <span className="membership-renew-note">
                  {t.renewUnknownNote}
                </span>
              )}
            </span>
          </div>
          {managed && !crossChannelReadOnly ? (
            <div className="membership-actions">
              <button
                className="primary"
                type="button"
                disabled={!canPurchase}
                onClick={(event) => openManage(event.currentTarget)}
              >
                {t.manageSubscription}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}

      {!neutralHero && errorText ? (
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

      {!neutralHero && (top === "FREE" || top === "PLUS") && noticeText ? (
        <p className="membership-note" role="status">
          {noticeText}
        </p>
      ) : null}

      {!neutralHero && (top === "FREE" || top === "PLUS") ? (
        offline ? (
          <p className="membership-note" role="status">
            {t.offlineNote}
          </p>
        ) : null
      ) : null}

      {blocked || blockedUnbound ? (
        <div
          className="membership-conflict-card"
          role="status"
          aria-labelledby="membership-conflict-title"
          tabIndex={-1}
        >
          <h3
            id="membership-conflict-title"
            className="membership-conflict-title"
            ref={conflictTitleRef}
            tabIndex={-1}
          >
            {conflictTitle}
          </h3>
          <p className="membership-conflict-body">{conflictBody}</p>
          <p className="membership-note membership-conflict-recent">
            {t.conflictRecentPurchaseNote}
          </p>
          {offline ? (
            <p className="membership-note" role="status">
              {t.offlineNote}
            </p>
          ) : null}
          {conflictRecheckFailed ? (
            <p className="membership-note" role="status">
              {t.probeFailedBody}
            </p>
          ) : null}
          <div className="membership-actions membership-conflict-actions">
            {conflictPrimaryRecheck ? (
              <>
                <button
                  className="primary"
                  type="button"
                  disabled={conflictActionsDisabled}
                  aria-busy={rechecking}
                  onClick={() => void runRecheck()}
                >
                  {rechecking ? t.conflictRechecking : t.conflictRecheck}
                </button>
                <button
                  className="secondary"
                  type="button"
                  disabled={rechecking}
                  onClick={() => void controller.openManagement()}
                >
                  {t.conflictManageStore}
                </button>
              </>
            ) : (
              <>
                <button
                  className="primary"
                  type="button"
                  disabled={rechecking}
                  onClick={() => void controller.openManagement()}
                >
                  {t.conflictManageStore}
                </button>
                <button
                  className="secondary"
                  type="button"
                  disabled={conflictActionsDisabled}
                  aria-busy={rechecking}
                  onClick={() => void runRecheck()}
                >
                  {rechecking ? t.conflictRechecking : t.conflictRecheck}
                </button>
              </>
            )}
          </div>
          {blocked ? (
            <>
              <p className="membership-note">{t.conflictLoginHint}</p>
              <p className="membership-note">{t.conflictSupportGuide}</p>
            </>
          ) : null}
          {store.error?.scope === "management" ? (
            <p className="membership-note" role="status">
              {membershipErrorStrings(store.error.code, t.locale)}
            </p>
          ) : null}
          {onOpenSupport ? (
            <button
              className="membership-link membership-conflict-support"
              type="button"
              onClick={onOpenSupport}
            >
              {t.conflictSupport}
            </button>
          ) : null}
        </div>
      ) : null}

      {probeFailedView ? (
        <div
          className="membership-conflict-card"
          role="status"
          aria-labelledby="membership-probe-failed-title"
          tabIndex={-1}
        >
          <h3
            id="membership-probe-failed-title"
            className="membership-conflict-title"
            ref={conflictTitleRef}
            tabIndex={-1}
          >
            {t.probeFailedTitle}
          </h3>
          <p className="membership-conflict-body">{t.probeFailedBody}</p>
          {offline ? (
            <p className="membership-note" role="status">
              {t.offlineNote}
            </p>
          ) : null}
          <div className="membership-actions membership-conflict-actions">
            <button
              className="primary"
              type="button"
              disabled={rechecking || probeBackoffMs > 0}
              aria-busy={rechecking}
              onClick={() => void runRecheck()}
            >
              {rechecking ? t.conflictRechecking : t.probeFailedRetry}
            </button>
            <button
              className="secondary"
              type="button"
              disabled={rechecking}
              onClick={() => void controller.openManagement()}
            >
              {t.conflictManageStore}
            </button>
          </div>
          {store.error?.scope === "management" ? (
            <p className="membership-note" role="status">
              {membershipErrorStrings(store.error.code, t.locale)}
            </p>
          ) : null}
          {onOpenSupport ? (
            <button
              className="membership-link membership-conflict-support"
              type="button"
              onClick={onOpenSupport}
            >
              {t.conflictSupport}
            </button>
          ) : null}
        </div>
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

      {top === "FREE" && !neutralHero ? (
        <>
          {mobileStore ? (
            iosStore ? (
              <section
                className="membership-upgrade"
                aria-labelledby="membership-upgrade-title"
              >
                <h3
                  className="membership-section-title"
                  id="membership-upgrade-title"
                >
                  {t.upgradeHeading}
                </h3>
                <p className="membership-benefit">{t.plusBenefit}</p>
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
                    {price
                      ? plan === "annual"
                        ? t.subscribeAnnualWithPrice(price)
                        : t.subscribeQuarterlyWithPrice(price)
                      : t.subscribe}
                  </button>
                </div>
                {!canPurchase ? (
                  <p className="membership-note">{t.purchaseUnavailable}</p>
                ) : null}
                {platformNote ? (
                  <p className="membership-note">{platformNote}</p>
                ) : null}
                <p className="membership-auto-renew">
                  {t.autoRenewNoteTerm(
                    plan === "annual" ? t.planAnnualTerm : t.planQuarterlyTerm,
                  )}
                </p>
              </section>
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
            <div className="membership-change-card">
              <div className="membership-change-head">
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
              <p className="change-hint">{t.pendingPlanChangeHint}</p>
            </div>
          ) : currentPlan &&
            otherPlan &&
            planPrice(otherPlan) &&
            !serverHasPending &&
            !operation &&
            !crossChannelReadOnly ? (
            <section
              className="membership-change-card"
              aria-labelledby="membership-change-title"
            >
              <h3
                className="membership-section-title"
                id="membership-change-title"
              >
                {t.changePlan}
              </h3>
              <p className="membership-change-rule">
                {otherPlan === "quarterly"
                  ? t.switchRuleDowngrade
                  : t.switchRuleUpgrade}
              </p>
              <div className="membership-actions">
                <button
                  className="secondary membership-switch-btn"
                  type="button"
                  disabled={
                    !canPurchase || offline || !mobileStore || store.purchaseBlocked
                  }
                  onClick={() => void controller.purchase(otherPlan)}
                >
                  <svg
                    className="membership-switch-icon"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path d="M7 7h11m0 0-3.2-3.2M18 7l-3.2 3.2M17 17H6m0 0 3.2-3.2M6 17l3.2 3.2" />
                  </svg>
                  <span className="membership-switch-label">
                    <span className="membership-switch-action">
                      {otherPlan === "annual" ? t.switchToAnnual : t.switchToQuarterly}
                    </span>
                    <span className="sr-only">, </span>
                    <span className="membership-switch-terms">
                      <span className="membership-switch-price">{planPrice(otherPlan) ?? ""}</span>{" "}
                      <span className="membership-switch-period">
                        {otherPlan === "annual" ? t.periodAnnual : t.periodQuarterly}
                      </span>
                    </span>
                  </span>
                </button>
              </div>
              <div className="membership-disclosure">
                <button
                  className="membership-disclosure-toggle"
                  type="button"
                  aria-expanded={rulesOpen}
                  aria-controls="mp-switch-rules"
                  onClick={() => setRulesOpen((open) => !open)}
                >
                  {t.switchRulesToggle}
                  <svg
                    className="ic chevron"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                <div
                  className="membership-disclosure-panel"
                  id="mp-switch-rules"
                  hidden={!rulesOpen}
                >
                  {t.switchRules}
                </div>
              </div>
            </section>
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
          {!neutralHero && (top === "FREE" || top === "PLUS") ? (
            <>
              <p className="membership-footnote">
                {top === "PLUS"
                  ? t.bindingNoteShortPlus
                  : t.bindingNoteShortFree}
              </p>
              <div className="membership-disclosure">
                <button
                  className="membership-disclosure-toggle"
                  type="button"
                  aria-expanded={detailsOpen}
                  aria-controls="mp-binding-details"
                  onClick={() => setDetailsOpen((open) => !open)}
                >
                  {t.detailsToggle}
                  <svg
                    className="ic chevron"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                <div
                  className="membership-disclosure-panel"
                  id="mp-binding-details"
                  hidden={!detailsOpen}
                >
                  {canPurchase
                    ? t.addressBindingNotePurchasable
                    : t.addressBindingNote}
                </div>
              </div>
            </>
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
