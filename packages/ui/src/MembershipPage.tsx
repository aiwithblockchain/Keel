import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useMembership } from "./CoreProvider.tsx";
import { resolveLocale } from "./i18n.ts";
import "./membership.css";
import {
  formatMembershipDate,
  type MembershipStrings,
} from "./membershipI18n.ts";
import { membershipPhase, refreshMembership } from "./membershipState.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * Settings › Membership. Reads the server-owned entitlement through the cached
 * store and shows it read-only. Purchase/restore/manage actions render only
 * when the host says purchases are available (iOS with the StoreKit adapter);
 * price text is never composed here — the host passes the StoreKit product.
 */
export function MembershipPage({
  core,
  platform,
  t,
  locale,
  canPurchase,
  busy = false,
  error = "",
  onUpgrade,
  onRestore,
  onManage,
}: {
  core: VaultCoreClient;
  platform: PlatformKind;
  t: MembershipStrings;
  /** OS locale from the host; falls back to the document language. */
  locale?: string;
  canPurchase: boolean;
  busy?: boolean;
  /** Localized failure text; empty when nothing failed. */
  error?: string;
  onUpgrade?: () => void;
  onRestore?: () => void;
  onManage?: () => void;
}) {
  const store = useMembership();
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const [refreshing, setRefreshing] = useState(false);

  const resolvedLocale = resolveLocale(
    locale ??
      (typeof document !== "undefined" ? document.documentElement.lang : ""),
  );
  const phase = membershipPhase(snapshot, Date.now());
  const untilLabel =
    snapshot && snapshot.status.until > 0
      ? formatMembershipDate(resolvedLocale, snapshot.status.until)
      : undefined;

  useEffect(() => {
    let alive = true;
    setRefreshing(true);
    void refreshMembership(store, core).finally(() => {
      if (alive) {
        setRefreshing(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [store, core]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshMembership(store, core);
    } finally {
      setRefreshing(false);
    }
  }, [store, core]);

  const showPurchase = canPurchase && typeof onUpgrade === "function";
  const showRestore = canPurchase && typeof onRestore === "function";
  const showManage = canPurchase && typeof onManage === "function";

  return (
    <div className="membership-page">
      <section className="membership-section" aria-label={t.sectionStatus}>
        <h2>{t.sectionStatus}</h2>
        <div className="membership-status-card" role="status">
          <span className={`membership-status-line ${phase}`}>
            {phase === "active"
              ? untilLabel
                ? t.statusActive(untilLabel)
                : t.statusActive("…")
              : phase === "expired"
                ? t.statusExpired
                : t.statusUnknown}
          </span>
        </div>
      </section>

      {error ? (
        <p className="lock-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="membership-section" aria-label={t.pageTitle}>
        <div className="membership-actions">
          <button
            className="secondary"
            disabled={refreshing || busy}
            onClick={() => void refresh()}
            type="button"
          >
            {refreshing ? t.refreshing : t.refresh}
          </button>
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
              {t.restore}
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
        </div>
        {platform !== "ios" ? (
          <p className="membership-note">{t.nonIosNote}</p>
        ) : null}
      </section>
    </div>
  );
}
