import { useRef } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import type { MembershipStrings } from "./membershipI18n.ts";
import type { MembershipPhase } from "./membershipState.ts";

/**
 * The membership paywall shown when the iOS media gate blocks a send or the
 * server answers 403 `membership_required`. Prices come only from the StoreKit
 * product (`displayPrice`); without a product the price line is omitted rather
 * than guessed. The non-iOS note keys off `platform`, never off `canPurchase`:
 * an iOS paywall opens without purchase wiring in P4 and must not claim there
 * is no iOS channel.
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
  onManage,
  onClose,
}: {
  platform: PlatformKind;
  t: MembershipStrings;
  phase: MembershipPhase;
  /** Formatted `until` date when the cache has one. */
  untilLabel?: string;
  /** StoreKit product; only `displayPrice` is read, never synthesized. */
  product: { displayPrice: string } | null;
  canPurchase: boolean;
  busy?: boolean;
  /** Localized failure text; empty when nothing failed. */
  error?: string;
  onUpgrade?: () => void;
  onRestore?: () => void;
  onManage?: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(true, dialogRef, onClose);

  const showPurchase = canPurchase && typeof onUpgrade === "function";
  const showRestore = canPurchase && typeof onRestore === "function";
  const showManage = canPurchase && typeof onManage === "function";
  const price = showPurchase && product ? product.displayPrice : null;

  return (
    <div className="dialog-wrap">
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
        {price ? (
          // P5 ships the annual plan only; the copy says "per year" on
          // purpose and the number always comes from Product.displayPrice.
          <p className="membership-price">{t.paywallPrice(price)}</p>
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
          {showPurchase ? (
            <button disabled={busy} onClick={onUpgrade} type="button">
              {t.purchase}
            </button>
          ) : null}
          {showRestore ? (
            <button
              className="secondary"
              disabled={busy}
              onClick={onRestore}
              type="button"
            >
              {t.paywallRestore}
            </button>
          ) : null}
          {showManage ? (
            <button
              className="secondary"
              disabled={busy}
              onClick={onManage}
              type="button"
            >
              {t.manage}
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
      </div>
    </div>
  );
}
