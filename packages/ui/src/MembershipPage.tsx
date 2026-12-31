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
      if (canPurchase && platform === "ios") {
        // A TTL-stale probe leaves the page in CHECKING; re-arm the read-only
        // probe (never AppStore.sync) instead of waiting for the slow tick.
        controller.ensureProbeCurrent("ttl");
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [canPurchase, controller, platform, store]);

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
  const noticeText =
    store.notice === "membershipEnded"
      ? canPurchase
        ? fullUntil
          ? t.expiredOwnNote(fullUntil)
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
  const restoreReady =
    mobileStore &&
    canPurchase &&
    top === "FREE" &&
    !neutralHero &&
    !offline &&
    !operation &&
    !checkingRetry;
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

  const badgeClass = neutralHero
    ? ""
    : top === "PLUS"
      ? " plus"
      : top === "FREE"
        ? ""
        : top === "PROCESSING"
          ? " processing"
          : "";
  const badgeText = neutralHero
    ? t.badgeFree
    : top === "PLUS"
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

  // Blocked / unbound / probe-failed pages use a neutral hero (FREE badge,
  // "Membership status") with no subtitle; state titles live in the card only.
  const heroStatus = neutralHero
    ? null
    : top === "FREE"
      ? t.freeStatus
      : headerValue;
  const heroStatusClass =
    top === "PLUS" ? "membership-renew" : "membership-renew neutral";
  const heroTitle = neutralHero
    ? t.statusTitle
    : top === "PLUS"
      ? t.plusTitle
      : top === "FREE"
        ? t.freeTitle
        : t.statusTitle;
  const heroLede = neutralHero
    ? null
    : top === "PLUS"
      ? t.lede
      : top === "FREE"
        ? t.freeLede
        : null;
  const showUpgradeHeading = top === "FREE" && iosStore && !neutralHero;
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
  const footerNote = neutralHero
    ? ""
    : platform === "android"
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

      {showUpgradeHeading ? (
        <h3 className="membership-upgrade-heading">{t.upgradeHeading}</h3>
      ) : null}

      {!neutralHero && (top === "FREE" || top === "PLUS") ? (
        <p className="membership-note">
          {canPurchase ? t.addressBindingNotePurchasable : t.addressBindingNote}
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
              <p className="change-hint">{t.pendingPlanChangeHint}</p>
            </div>
          ) : currentPlan &&
            otherPlan &&
            planPrice(otherPlan) &&
            !serverHasPending &&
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
