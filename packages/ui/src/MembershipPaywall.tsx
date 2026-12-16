import { useRef } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import type { MembershipStrings } from "./membershipI18n.ts";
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
 * server answers 403 `membership_required`. Memberships are one-time
 * purchases; the price comes only from the store product (`displayPrice`) and
 * the button sells the annual plan by default. The non-iOS note keys off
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
  error = "",
  onUpgrade,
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
  /** Localized failure text; empty when nothing failed. */
  error?: string;
  onUpgrade?: () => void;
  onRestore?: () => void;
  onClose: () => void;
  onOpenDoc?: (doc: "terms" | "privacy") => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(true, dialogRef, onClose);

  const show = paywallActions({
    canPurchase,
    hasUpgrade: typeof onUpgrade === "function",
  });
  const price = show.upgrade && product ? product.displayPrice : null;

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
        {error ? (
          <p className="lock-error" role="alert">
            {error}
          </p>
        ) : null}
        {platform !== "ios" ? (
          <p className="membership-note">{t.nonIosNote}</p>
        ) : null}
        <div className="dialog-actions">
          {show.upgrade ? (
            <button
              className="primary"
              disabled={busy}
              onClick={onUpgrade}
              type="button"
            >
              {price
                ? t.buyWithPrice(t.planAnnualLabel, price)
                : t.buy(t.planAnnualLabel)}
            </button>
          ) : null}
          {show.restore ? (
            <button
              className="secondary"
              disabled={busy || typeof onRestore !== "function"}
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
        {typeof onRestore !== "function" ? (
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
