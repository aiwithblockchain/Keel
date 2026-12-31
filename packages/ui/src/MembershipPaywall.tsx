import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useMembership, useMembershipController } from "./CoreProvider.tsx";
import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import {
  formatMembershipDateWithZone,
  membershipPlatformNote,
  type MembershipStrings,
} from "./membershipI18n.ts";
import { membershipTopState } from "./membershipState.ts";

/**
 * The paywall explains the media gate and routes to the membership page.
 * Checkout, restore and product loading live only in Settings → Membership;
 * opening this dialog only refreshes the read-only entitlement.
 */
export function MembershipPaywall({
  platform,
  t,
  canViewPlans,
  onOpenMembership,
  checkingFailed = false,
  retrying = false,
  onRetry,
  onClose,
}: {
  platform: PlatformKind;
  t: MembershipStrings;
  canViewPlans: boolean;
  onOpenMembership?: () => void;
  checkingFailed?: boolean;
  retrying?: boolean;
  onRetry?: () => void;
  onClose: () => void;
}) {
  const store = useMembership();
  const controller = useMembershipController();
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const [now, setNow] = useState(() => Date.now());
  const [retryingLocal, setRetryingLocal] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const openerCapturedRef = useRef(false);
  const skipRestoreRef = useRef(false);

  const snapshot = store.getSnapshot();
  const operation = store.operation;
  const top = membershipTopState(store, now);
  // Probe-aware states only exist where purchases are possible (iOS); Android
  // and desktop fall through to the unchanged top-state layout.
  const canPurchase = controller.canPurchase();
  const pageState = canPurchase ? controller.pageState(now) : top;
  const blocked = canPurchase && pageState === "BLOCKED";
  const unbound = canPurchase && pageState === "BLOCKED_UNBOUND";
  const probeFailed = canPurchase && pageState === "PROBE_FAILED";
  const probeChecking =
    canPurchase && pageState === "CHECKING" && top === "FREE";
  const probeGate = blocked || unbound || probeFailed || probeChecking;
  const ownership = store.ownershipConflict;
  const conflictKind =
    ownership?.confirmed === true ? (ownership.kind ?? null) : null;
  const conflictTitle = blocked
    ? conflictKind === "active_other"
      ? t.conflictActiveTitle
      : conflictKind === "expired_other"
        ? t.conflictExpiredTitle
        : conflictKind === "unknown"
          ? t.conflictUnknownTitle
          : t.conflictNeutralTitle
    : unbound
      ? store.unboundState === "active"
        ? t.unboundActiveTitle
        : t.unboundUnknownTitle
      : "";
  // Opening while already PLUS keeps the read-only status page open. Only a
  // non-PLUS open that later becomes authoritative PLUS auto-closes.
  const wasNotPlusRef = useRef(top !== "PLUS");

  // Capture before useDialogFocus moves focus into the dialog (layout effects
  // run before the hook's passive effect), then restore on unmount/close.
  // The navigation CTA sets skipRestoreRef so focus is handed to Settings.
  useLayoutEffect(() => {
    if (!openerCapturedRef.current) {
      openerCapturedRef.current = true;
      const opener = document.activeElement;
      openerRef.current =
        opener instanceof HTMLElement &&
        opener !== document.body &&
        opener !== document.documentElement
          ? opener
          : null;
    }
    return () => {
      if (skipRestoreRef.current) {
        return;
      }
      const opener = openerRef.current;
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);
  useDialogFocus(true, dialogRef, onClose);

  const checking = top === "CHECKING" || top === "CHECK_FAILED";
  const processing = top === "PROCESSING";
  const active = top === "PLUS";
  const free = top === "FREE";
  const checkFailed = top === "CHECK_FAILED" || checkingFailed;
  const platformNote = membershipPlatformNote(platform, t);
  const fullUntil =
    snapshot?.status.until && snapshot.status.until > 0
      ? formatMembershipDateWithZone(snapshot.status.until, t)
      : "";

  useEffect(() => {
    void controller.refreshNow();
  }, [controller]);

  useEffect(() => {
    const timer = setInterval(() => {
      const next = Date.now();
      setNow(next);
      store.expireIfDue(next);
    }, 30_000);
    return () => clearInterval(timer);
  }, [store]);

  useEffect(() => {
    if (
      wasNotPlusRef.current &&
      top === "PLUS" &&
      snapshot &&
      snapshot.status.until > now
    ) {
      wasNotPlusRef.current = false;
      onClose();
    }
  }, [now, onClose, snapshot, top]);

  async function handleRetry(): Promise<void> {
    if (retrying || retryingLocal) {
      return;
    }
    setRetryingLocal(true);
    try {
      if (onRetry) {
        onRetry();
      }
      await controller.retryStatus();
    } finally {
      setRetryingLocal(false);
    }
  }

  function handleOpenMembership(): void {
    if (!onOpenMembership) {
      return;
    }
    skipRestoreRef.current = true;
    onClose();
    onOpenMembership?.();
  }

  const switchTitle =
    operation?.targetPlan === "quarterly"
      ? t.switchingConfirmQuarterly
      : t.switchingConfirmAnnual;
  const isSwitch =
    operation?.kind === "switch" || operation?.fromEntitlement === "plus";
  const processingTitle =
    operation?.phase === "AWAITING_APPROVAL"
      ? t.awaitingTitle
      : operation?.phase === "RESTORING"
        ? t.restoring
        : operation?.phase === "PURCHASING"
          ? t.purchasing
          : operation?.kind === "restore"
            ? t.restoreStagedNotice
            : isSwitch
              ? switchTitle
              : t.confirmingTitle;
  const processingSub =
    operation?.phase === "AWAITING_APPROVAL"
      ? t.awaitingSub
      : operation?.phase === "RESTORING"
        ? t.restoreAuthNote
        : operation?.phase === "PURCHASING"
          ? ""
          : operation?.kind === "restore"
            ? t.restoreStagedSub
            : isSwitch
              ? t.switchingConfirmSub
              : t.confirmingSub;
  const processingLeave =
    operation?.phase === "CONFIRMING" ? t.confirmingLeave : "";

  return (
    <div
      className="dialog-wrap show"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        aria-labelledby="membership-paywall-title"
        aria-modal="true"
        className="dialog membership-paywall"
        ref={dialogRef}
        role="dialog"
      >
        <h2 id="membership-paywall-title">{t.paywallTitle}</h2>
        <p>{t.paywallBody}</p>

        {active && fullUntil ? (
          <p className="membership-paywall-status">
            {t.statusActive(fullUntil)}
          </p>
        ) : null}

        {probeChecking ? (
          <p className="membership-note" role="status">
            {t.checkingEntitlement}
          </p>
        ) : probeFailed ? (
          <div className="membership-notice" role="status">
            <p>
              <strong>{t.probeFailedTitle}</strong>
            </p>
            <p>{t.probeFailedBody}</p>
          </div>
        ) : blocked || unbound ? (
          <div className="membership-notice" role="status">
            <p>
              <strong>{conflictTitle}</strong>
            </p>
            <p>{t.conflictRecentPurchaseNote}</p>
          </div>
        ) : checking ? (
          checkFailed ? (
            <div className="membership-notice" role="alert">
              <p>{t.checkingFailed}</p>
              <div className="membership-notice-actions">
                <button
                  className="secondary"
                  type="button"
                  disabled={retrying || retryingLocal}
                  onClick={() => void handleRetry()}
                >
                  {retrying || retryingLocal
                    ? t.checkingRetrying
                    : t.checkingRetry}
                </button>
              </div>
            </div>
          ) : (
            <p className="membership-note" role="status">
              {t.checkingStatus}
            </p>
          )
        ) : processing && operation ? (
          <div className="membership-notice" role="status">
            <p>
              <strong>{processingTitle}</strong>
            </p>
            {processingSub ? <p>{processingSub}</p> : null}
            {processingLeave ? <p>{processingLeave}</p> : null}
          </div>
        ) : (
          <>
            {free && canViewPlans && onOpenMembership ? (
              <p className="membership-note">{t.paywallRedirectNote}</p>
            ) : null}
            {!(free && canViewPlans && onOpenMembership) && platformNote ? (
              <p className="membership-note">{platformNote}</p>
            ) : null}
            {platform === "ios" && !canViewPlans ? (
              <p className="membership-note">{t.purchaseUnavailable}</p>
            ) : null}
          </>
        )}

        <div className="dialog-actions">
          {probeGate ? (
            <>
              {onOpenMembership ? (
                <button
                  className="primary"
                  type="button"
                  onClick={handleOpenMembership}
                >
                  {t.paywallViewStatus}
                </button>
              ) : null}
              <button
                className="secondary"
                type="button"
                onClick={onClose}
              >
                {t.paywallNotNow}
              </button>
            </>
          ) : free ? (
            canViewPlans && onOpenMembership ? (
              <>
                <button
                  className="primary"
                  type="button"
                  onClick={handleOpenMembership}
                >
                  {t.paywallViewPlans}
                </button>
                <button
                  className="secondary"
                  type="button"
                  onClick={onClose}
                >
                  {t.paywallNotNow}
                </button>
              </>
            ) : (
              <button className="secondary" type="button" onClick={onClose}>
                {t.close}
              </button>
            )
          ) : checking ? (
            <button className="secondary" type="button" onClick={onClose}>
              {t.paywallNotNow}
            </button>
          ) : (
            <>
              {(processing || active) && onOpenMembership ? (
                <button
                  className="primary"
                  type="button"
                  onClick={handleOpenMembership}
                >
                  {t.paywallViewStatus}
                </button>
              ) : null}
              <button
                className="secondary"
                type="button"
                onClick={onClose}
              >
                {t.paywallNotNow}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
