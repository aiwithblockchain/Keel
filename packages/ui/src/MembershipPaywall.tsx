import { useRef } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useCore } from "./CoreProvider.tsx";
import { useDialogFocus } from "./dialogFocus.ts";
import "./membership.css";
import {
  membershipManageUrl,
  type MembershipStrings,
} from "./membershipI18n.ts";
import type { MembershipPhase } from "./membershipState.ts";

/**
 * Which paywall actions stay reachable. `canPurchase` gates the Upgrade path
 * only: Manage and Restore purchases remain available (and honest about any
 * missing wiring) so a member can always reach their subscription.
 */
export function paywallActions(input: {
  canPurchase: boolean;
  hasUpgrade: boolean;
  hasManage: boolean;
  manageFallback: boolean;
}): { upgrade: boolean; restore: boolean; manage: boolean } {
  return {
    upgrade: input.canPurchase && input.hasUpgrade,
    restore: true,
    manage: input.hasManage || input.manageFallback,
  };
}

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
  const core = useCore();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(true, dialogRef, onClose);

  const manageUrl = membershipManageUrl(platform);
  const canOpenManage =
    manageUrl !== null && typeof core.openExternal === "function";
  const show = paywallActions({
    canPurchase,
    hasUpgrade: typeof onUpgrade === "function",
    hasManage: typeof onManage === "function",
    manageFallback: canOpenManage,
  });
  const price = show.upgrade && product ? product.displayPrice : null;

  const openManage = (): void => {
    if (typeof onManage === "function") {
      onManage();
      return;
    }
    const open = core.openExternal;
    if (manageUrl && typeof open === "function") {
      void open.call(core, manageUrl).catch(() => {
        // The system page refused to open; stay on the paywall silently.
      });
    }
  };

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
          {show.upgrade ? (
            <button
              className="primary"
              disabled={busy}
              onClick={onUpgrade}
              type="button"
            >
              {t.purchase}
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
          {show.manage ? (
            <button
              className="secondary"
              disabled={busy}
              onClick={openManage}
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
        {typeof onRestore !== "function" ? (
          <p className="membership-note">{t.restoreUnavailable}</p>
        ) : null}
      </div>
    </div>
  );
}
