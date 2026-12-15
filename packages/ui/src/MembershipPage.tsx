import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useMembership } from "./CoreProvider.tsx";
import { resolveLocale } from "./i18n.ts";
import "./membership.css";
import {
  formatMembershipDate,
  membershipManageUrl,
  type MembershipStrings,
} from "./membershipI18n.ts";
import { membershipPhase, refreshMembership } from "./membershipState.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * Settings › Membership (settings redesign S5). Both states are rendered from
 * the cached entitlement plus props only: the host owns the StoreKit product
 * and the purchase/restore/manage wiring, so this page never composes a price
 * and never claims a purchase happened. It refreshes on open; there is no
 * manual refresh control.
 */
export function MembershipPage({
  core,
  platform,
  t,
  locale,
  canPurchase,
  product = null,
  offline = false,
  purchasing = false,
  restoring = false,
  error = "",
  restoreError = "",
  restoreResult = null,
  onUpgrade,
  onRestore,
  onManage,
  onOpenDoc,
}: {
  core: VaultCoreClient;
  platform: PlatformKind;
  t: MembershipStrings;
  /** OS locale from the host; falls back to the document language. */
  locale?: string;
  canPurchase: boolean;
  /** StoreKit product; only `displayPrice` is read, never synthesized. */
  product?: { displayPrice: string } | null;
  offline?: boolean;
  purchasing?: boolean;
  restoring?: boolean;
  /** Localized purchase failure text; empty when nothing failed. */
  error?: string;
  /** Localized restore failure text; empty when nothing failed. */
  restoreError?: string;
  restoreResult?: "restored" | "none" | null;
  onUpgrade?: () => void;
  onRestore?: () => void;
  onManage?: () => void;
  onOpenDoc?: (doc: "terms" | "privacy") => void;
}) {
  const store = useMembership();
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const [dismissedError, setDismissedError] = useState("");
  const lastErrorRef = useRef(error);

  // Dismiss hides only the failure that was on screen. A new failure (even
  // with the same text, once the host clears and re-sets the prop) resets the
  // dismissal so it is shown again.
  useEffect(() => {
    if (error !== lastErrorRef.current) {
      lastErrorRef.current = error;
      setDismissedError("");
    }
  }, [error]);

  const resolvedLocale = resolveLocale(
    locale ??
      (typeof document !== "undefined" ? document.documentElement.lang : ""),
  );
  const phase = membershipPhase(snapshot, Date.now());
  const active = phase === "active";
  const untilLabel =
    snapshot && snapshot.status.until > 0
      ? formatMembershipDate(resolvedLocale, snapshot.status.until)
      : undefined;

  useEffect(() => {
    void refreshMembership(store, core);
  }, [store, core]);

  const price = product ? product.displayPrice : null;
  const failure = error && error !== dismissedError ? error : "";

  const manageUrl = membershipManageUrl(platform);
  const canOpenManage =
    typeof onManage === "function" ||
    (manageUrl !== null && typeof core.openExternal === "function");
  const manageLabel =
    platform === "ios"
      ? t.manageAppStore
      : platform === "android"
        ? t.manageGooglePlay
        : t.manageWeb;
  const openManage = (): void => {
    if (typeof onManage === "function") {
      onManage();
      return;
    }
    const open = core.openExternal;
    if (manageUrl && typeof open === "function") {
      void open.call(core, manageUrl).catch(() => {
        // The system page refused to open; stay on this page silently.
      });
    }
  };

  // While the entitlement is still unknown (no cache yet, first refresh in
  // flight) the page keeps the Free presentation but disables Upgrade: buying
  // against an unresolved status could double-charge an active member. The
  // page's own refresh flips it as soon as an authoritative answer lands.
  const upgradeReady =
    canPurchase &&
    typeof onUpgrade === "function" &&
    !offline &&
    !purchasing &&
    phase !== "unknown";
  const restoreReady =
    typeof onRestore === "function" && !restoring && !offline;
  const footer =
    platform === "ios"
      ? t.footerIos
      : platform === "android"
        ? t.footerAndroid
        : t.footerWeb;

  return (
    <div className="membership-page">
      <div className={`membership-card${active ? " plus" : ""}`}>
        <div className="membership-badge-row">
          <span className={`membership-badge${active ? " plus" : ""}`}>
            {active ? t.badgePlus : t.badgeFree}
          </span>
          {active && untilLabel ? (
            <span className="membership-renew">{t.renews(untilLabel)}</span>
          ) : !active && price ? (
            <span className="membership-price-line">{t.priceLine(price)}</span>
          ) : null}
        </div>
        <h2 className="membership-title">{t.plusTitle}</h2>
        <p className="membership-lede">{t.lede}</p>
      </div>

      {failure ? (
        <div className="membership-failure" role="alert">
          <p>{failure}</p>
          <div className="membership-failure-actions">
            <button
              className="primary"
              type="button"
              disabled={!upgradeReady}
              onClick={onUpgrade}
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
        <p className="lock-error" role="alert">
          {restoreError}
        </p>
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
      {offline ? <p className="membership-note">{t.offlineNote}</p> : null}

      <div className="membership-actions">
        {active ? (
          canOpenManage ? (
            <button className="primary" type="button" onClick={openManage}>
              {manageLabel}
            </button>
          ) : null
        ) : failure ? null : (
          <button
            className="primary"
            type="button"
            disabled={!upgradeReady}
            onClick={onUpgrade}
          >
            {purchasing
              ? t.purchasing
              : price
                ? t.upgrade(price)
                : t.upgradePlain}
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
        {typeof onRestore !== "function" ? (
          <p className="membership-note">{t.restoreUnavailable}</p>
        ) : null}
      </div>

      <div className="membership-footer">
        <p className="membership-note">{footer}</p>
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
