import { useLayoutEffect, useRef } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import {
  membershipPlatformNote,
  type MembershipStrings,
} from "./membershipI18n.ts";
import type { MembershipPhase } from "./membershipState.ts";

/**
 * Which paywall actions stay reachable. `canPurchase` gates the purchase path
 * only: Restore purchases remains available (and honest about missing wiring)
 * so a returning member can always recover their entitlement.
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
 * server answers 403 `membership_required`. Memberships are auto-renewing
 * subscriptions; the price comes only from the store product (`displayPrice`)
 * and the button sells the annual plan by default. The non-iOS note keys off
 * `platform`, never off `canPurchase`.
 */
export function MembershipPaywall({
  platform,
  t,
  phase,
  untilLabel,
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
  phase: MembershipPhase;
  /** Formatted `until` date when the cache has one. */
  untilLabel?: string;
  /** Store product; only `displayPrice` is read, never synthesized. */
  product: { displayPrice: string } | null;
  canPurchase: boolean;
  busy?: boolean;
  offline?: boolean;
  /** First membership read failed with no cached answer. */
  checkingFailed?: boolean;
  retrying?: boolean;
  /** Localized failure text; empty when nothing failed. */
  error?: string;
  onUpgrade?: () => void;
  onRetry?: () => void;
  onRestore?: () => void;
  onClose: () => void;
  onOpenDoc?: (doc: "terms" | "privacy") => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const openerCapturedRef = useRef(false);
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

  const show = paywallActions({
    canPurchase,
    hasUpgrade: typeof onUpgrade === "function",
  });
  const checking = phase === "unknown";
  const price = product ? product.displayPrice : null;
  const platformNote = membershipPlatformNote(platform, t);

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
        {phase === "active" && untilLabel ? (
          <p className="membership-paywall-status">
            {t.statusActive(untilLabel)}
          </p>
        ) : null}
        {checking ? (
          checkingFailed ? (
            <div className="membership-notice" role="alert">
              <p>{t.checkingFailed}</p>
              {onRetry ? (
                <div className="membership-notice-actions">
                  <button
                    className="secondary"
                    type="button"
                    disabled={retrying}
                    onClick={onRetry}
                  >
                    {retrying ? t.checkingRetrying : t.checkingRetry}
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="membership-note" role="status">
              {t.checkingStatus}
            </p>
          )
        ) : (
          <>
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
            {error ? (
              <p className="lock-error" role="alert">
                {error}
              </p>
            ) : null}
            {platformNote ? (
              <p className="membership-note">{platformNote}</p>
            ) : null}
          </>
        )}
        <div className="dialog-actions">
          {show.upgrade ? (
            <button
              className="primary"
              disabled={busy || checking || offline}
              onClick={onUpgrade}
              type="button"
            >
              {price ? t.subscribeWithPrice(price) : t.subscribe}
            </button>
          ) : null}
          {show.restore ? (
            <button
              className="secondary"
              disabled={
                busy ||
                checking ||
                offline ||
                typeof onRestore !== "function"
              }
              onClick={onRestore}
              type="button"
            >
              {t.paywallRestore}
            </button>
          ) : null}
          <button
            className="secondary"
            disabled={busy}
            onClick={onClose}
            type="button"
          >
            {t.paywallNotNow}
          </button>
        </div>
        {!checking && typeof onRestore !== "function" ? (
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
