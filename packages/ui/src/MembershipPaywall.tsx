import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useMembership, useMembershipController } from "./CoreProvider.tsx";
import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import {
  formatMembershipDateWithZone,
  membershipErrorStrings,
  membershipNoticeText,
  membershipPlatformNote,
  type MembershipStrings,
} from "./membershipI18n.ts";
import {
  membershipTopState,
  type MembershipPhase,
} from "./membershipState.ts";

/**
 * Which paywall actions stay reachable. `canPurchase` gates the purchase path
 * only; Restore purchases remains available so a returning member can recover.
 */
export function paywallActions(input: {
  canPurchase: boolean;
  hasUpgrade: boolean;
}): { upgrade: boolean; restore: boolean } {
  return {
    upgrade: input.canPurchase && input.hasUpgrade,
    restore: true,
  };
}

/**
 * The membership paywall shown when the iOS media gate blocks a send or the
 * server answers 403 `membership_required`. PLUS never shows a purchase entry;
 * FREE-layer confirmation shows PROCESSING with no purchase/restore actions;
 * PROCESSING/confirmation can always be closed without trapping the user.
 */
export function MembershipPaywall({
  platform,
  t,
  phase: _phase,
  untilLabel: _untilLabel,
  product,
  canPurchase,
  busy = false,
  offline = false,
  checkingFailed = false,
  retrying = false,
  error = "",
  onUpgrade,
  onRetry,
  onRestore,
  onClose,
  onOpenDoc,
}: {
  platform: PlatformKind;
  t: MembershipStrings;
  phase?: MembershipPhase;
  untilLabel?: string;
  product: { displayPrice: string } | null;
  canPurchase: boolean;
  busy?: boolean;
  offline?: boolean;
  checkingFailed?: boolean;
  retrying?: boolean;
  error?: string;
  onUpgrade?: () => void;
  onRetry?: () => void;
  onRestore?: () => void;
  onClose: () => void;
  onOpenDoc?: (doc: "terms" | "privacy") => void;
}) {
  const store = useMembership();
  const controller = useMembershipController();
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const [now, setNow] = useState(() => Date.now());
  const [retryingLocal, setRetryingLocal] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const openerCapturedRef = useRef(false);
  const startedRef = useRef(false);
  const sawProcessingRef = useRef(false);

  // Capture before useDialogFocus moves focus into the dialog (layout effects
  // run before the hook's passive effect), then restore on unmount/close.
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
      const opener = openerRef.current;
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);
  useDialogFocus(true, dialogRef, onClose);

  const snapshot = store.getSnapshot();
  const operation = store.operation;
  const top = membershipTopState(store, now);
  const checking = top === "CHECKING" || top === "CHECK_FAILED";
  const processing = top === "PROCESSING";
  const active = top === "PLUS";
  const free = top === "FREE";
  const checkFailed = top === "CHECK_FAILED" || checkingFailed;
  const busyNow = busy || operation !== null;
  const price =
    product?.displayPrice ??
    controller.productsView()?.annual?.displayPrice ??
    null;
  const platformNote = membershipPlatformNote(platform, t);
  const fullUntil =
    snapshot?.status.until && snapshot.status.until > 0
      ? formatMembershipDateWithZone(snapshot.status.until, t)
      : "";
  const storeError = store.error
    ? membershipErrorStrings(store.error.code, t.locale)
    : "";
  const errorText = storeError || error;
  const noticeText =
    store.notice === "restoreNone"
      ? t.restoreNone
      : membershipNoticeText(store.notice, t, active);
  const show = paywallActions({
    canPurchase: canPurchase && controller.canPurchase(),
    hasUpgrade: typeof onUpgrade === "function",
  });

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
    if (processing) {
      sawProcessingRef.current = true;
    }
  }, [processing]);

  // Returning from the system sheet into confirmation closes the paywall so
  // the user can see the Membership page; background polling continues.
  useEffect(() => {
    if (
      startedRef.current &&
      operation &&
      (operation.phase === "CONFIRMING" ||
        operation.phase === "AWAITING_APPROVAL")
    ) {
      startedRef.current = false;
      onClose();
    }
  }, [operation, onClose]);

  // When authoritative state turns PLUS (including a reopened paywall during
  // processing), auto-close; opening while already PLUS shows status only.
  useEffect(() => {
    if (
      top === "PLUS" &&
      snapshot &&
      snapshot.status.until > now &&
      (startedRef.current || sawProcessingRef.current)
    ) {
      startedRef.current = false;
      sawProcessingRef.current = false;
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

  function handleUpgrade(): void {
    if (busyNow || offline || !canPurchase || !show.upgrade) {
      return;
    }
    startedRef.current = true;
    void controller
      .purchase("annual")
      .then((outcome) => {
        if (!outcome || outcome.result === "cancelled") {
          startedRef.current = false;
          return;
        }
        if (
          !store.operation &&
          !((store.getSnapshot()?.status.until ?? 0) > Date.now())
        ) {
          startedRef.current = false;
        }
      })
      .catch(() => {
        startedRef.current = false;
      });
  }

  function handleRestore(): void {
    if (busyNow || offline || !canPurchase || !onRestore) {
      return;
    }
    startedRef.current = true;
    void controller
      .restore()
      .then((outcome) => {
        if (!outcome || outcome.cancelled) {
          startedRef.current = false;
          return;
        }
        if (
          !store.operation &&
          !((store.getSnapshot()?.status.until ?? 0) > Date.now())
        ) {
          startedRef.current = false;
        }
      })
      .catch(() => {
        startedRef.current = false;
      });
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
    <div className="dialog-wrap show">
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

        {checking ? (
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
            {noticeText ? (
              <p className="membership-note" role="status">
                {noticeText}
              </p>
            ) : null}
            {offline ? (
              <p className="membership-note" role="status">
                {t.offlineNote}
              </p>
            ) : null}
            {!canPurchase ? (
              <p className="membership-note" role="status">
                {t.purchaseUnavailable}
              </p>
            ) : null}
            {errorText ? (
              <p className="lock-error" role="alert">
                {errorText}
              </p>
            ) : null}
            {platformNote ? (
              <p className="membership-note">{platformNote}</p>
            ) : null}
          </>
        )}

        <div className="dialog-actions">
          {free && show.upgrade ? (
            <button
              className="primary"
              disabled={
                busyNow || offline || !canPurchase || store.purchaseBlocked
              }
              onClick={handleUpgrade}
              type="button"
            >
              {price ? t.subscribeWithPrice(price) : t.subscribe}
            </button>
          ) : null}
          {free && store.purchaseBlocked && errorText ? (
            <button
              className="secondary"
              disabled={retrying || retryingLocal}
              onClick={() => void handleRetry()}
              type="button"
            >
              {retrying || retryingLocal ? t.checkingRetrying : t.checkingRetry}
            </button>
          ) : null}
          {free ? (
            <button
              className="secondary"
              disabled={
                busyNow ||
                offline ||
                !canPurchase ||
                typeof onRestore !== "function"
              }
              onClick={handleRestore}
              type="button"
            >
              {t.paywallRestore}
            </button>
          ) : null}
          <button
            className="secondary"
            onClick={onClose}
            type="button"
          >
            {t.paywallNotNow}
          </button>
        </div>
        {free && typeof onRestore !== "function" ? (
          <p className="membership-note">{t.restoreUnavailable}</p>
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
    </div>
  );
}
