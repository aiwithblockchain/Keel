import { useEffect, useRef, useState } from "react";

import type {
  CacheCleanupInterval,
  CacheClearResponse,
  CacheStatsResponse,
} from "@keel/contracts";

import type { Strings } from "./i18n.ts";
import {
  clearOutcome,
  formatBytes,
  formatTotal,
  nextFocusIndex,
  storageRows,
} from "./storage.ts";
import type { VaultCoreClient } from "./types.ts";

const INTERVALS: readonly CacheCleanupInterval[] = [
  "daily",
  "weekly",
  "monthly",
];

function categoryLabel(id: string, t: Strings): string {
  switch (id) {
    case "viewCache":
      return t.settings.storage.viewCache;
    case "thumbnails":
      return t.settings.storage.thumbnails;
    case "logs":
      return t.settings.storage.logs;
    case "orphanTemp":
      return t.settings.storage.orphanTemp;
    case "other":
      return t.settings.storage.other;
    default:
      return t.settings.storage.orphanTemp;
  }
}

function intervalLabel(value: CacheCleanupInterval, t: Strings): string {
  switch (value) {
    case "daily":
      return t.settings.storage.daily;
    case "weekly":
      return t.settings.storage.weekly;
    case "monthly":
      return t.settings.storage.monthly;
  }
}

/**
 * Settings → Storage & data (settings redesign S4). The cache commands work
 * while the vault is locked; a runtime stats failure renders as an unreadable
 * measurement instead of a fake zero.
 */
export function StoragePage({
  core,
  t,
  backRef,
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Lets SettingsScreen close the confirm dialog from the system back key. */
  backRef: { current: (() => boolean) | null };
}) {
  const [stats, setStats] = useState<CacheStatsResponse | null>(null);
  const [statsError, setStatsError] = useState(false);
  const [cleanupInterval, setCleanupInterval] =
    useState<CacheCleanupInterval>("daily");
  const [intervalBusy, setIntervalBusy] = useState(false);
  const [intervalError, setIntervalError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState("");
  const [notice, setNotice] = useState<{
    text: string;
    skipped: string;
  } | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const clearButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let alive = true;
    setStatsError(false);
    core
      .cacheStatsGet()
      .then((next) => {
        if (alive) {
          setStats(next);
        }
      })
      .catch(() => {
        if (alive) {
          setStatsError(true);
        }
      });
    core
      .settingsGet()
      .then((settings) => {
        if (alive) {
          setCleanupInterval(settings.cacheCleanupInterval);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [core]);

  useEffect(() => {
    if (!notice) {
      return;
    }
    const timer = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  // System back closes the dialog while it is open; SettingsScreen consumes
  // the key and asks us first. Focus returns to the entry only when the
  // dialog actually closes; a failed clear leaves it inside.
  useEffect(() => {
    backRef.current = () => {
      if (!confirming) {
        return false;
      }
      if (!clearing) {
        setConfirming(false);
        setClearError("");
        clearButtonRef.current?.focus();
      }
      return true;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, confirming, clearing]);

  // Confirm dialog: initial focus, Tab trap and Esc cancel (design §7.3).
  // Focusables are recomputed per Tab press so a button that disables while
  // the clear runs drops out of the cycle.
  useEffect(() => {
    if (!confirming) {
      return;
    }
    const focusables = () =>
      dialogRef.current
        ? Array.from(
            dialogRef.current.querySelectorAll<HTMLElement>(
              "button:not([disabled]), [href], input, select, textarea",
            ),
          )
        : [];
    focusables()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!clearing) {
          setConfirming(false);
          setClearError("");
          clearButtonRef.current?.focus();
        }
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const current = focusables();
      if (current.length === 0) {
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const index = active ? current.indexOf(active) : -1;
      const next = nextFocusIndex(index, event.shiftKey, current.length);
      event.preventDefault();
      current[next]?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [confirming, clearing]);

  // Focus restoration after the clear runs. Closing the dialog returns focus
  // to the entry; a failed clear keeps the dialog open, where the focus-trap
  // effect above re-focuses its first enabled button once `clearing` drops.
  const dialogWasOpen = useRef(false);
  useEffect(() => {
    if (confirming) {
      dialogWasOpen.current = true;
      return;
    }
    if (dialogWasOpen.current && !clearing) {
      dialogWasOpen.current = false;
      clearButtonRef.current?.focus();
    }
  }, [confirming, clearing]);

  async function chooseInterval(next: CacheCleanupInterval) {
    if (intervalBusy || next === cleanupInterval) {
      return;
    }
    const previous = cleanupInterval;
    setCleanupInterval(next);
    setIntervalBusy(true);
    setIntervalError("");
    try {
      const updated = await core.settingsUpdate({
        patch: { cacheCleanupInterval: next },
      });
      setCleanupInterval(updated.cacheCleanupInterval);
    } catch {
      setCleanupInterval(previous);
      setIntervalError(t.settings.actionFailed);
    } finally {
      setIntervalBusy(false);
    }
  }

  async function clearCache() {
    if (clearing) {
      return;
    }
    setClearing(true);
    setClearError("");
    try {
      const response: CacheClearResponse = await core.cacheClear({});
      const outcome = clearOutcome(response);
      if (outcome.kind === "failed") {
        setClearError(t.settings.storage.failed);
        return;
      }
      const size = formatBytes(outcome.bytes);
      setNotice({
        text:
          outcome.kind === "partial"
            ? t.settings.storage.partial(size)
            : t.settings.storage.freed(size),
        skipped:
          outcome.skippedActive > 0
            ? t.settings.storage.skipped(outcome.skippedActive)
            : "",
      });
      setConfirming(false);
      try {
        setStats(await core.cacheStatsGet());
      } catch {
        setStatsError(true);
      }
    } catch {
      setClearError(t.settings.storage.failed);
    } finally {
      setClearing(false);
    }
  }

  const total = stats
    ? formatTotal(stats.totalBytes, stats.precise, t.settings.storage.approx)
    : statsError
      ? t.settings.storage.statsUnavailable
      : "…";

  return (
    <>
      <section className="storage-section" aria-label={t.settings.storage.cache}>
        <h2>{t.settings.storage.cache}</h2>
        <p className="storage-total" role="status" aria-live="polite">
          <strong>{total}</strong>
        </p>
        {stats ? (
          <div className="storage-rows settings-card">
            {storageRows(stats).map((row) => (
              <div
                className={`settings-row${row.muted ? " storage-muted" : ""}`}
                key={row.id}
              >
                <span>{categoryLabel(row.id, t)}</span>
                <span className="settings-value mono">
                  {formatBytes(row.bytes)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
        <p className="hint">{t.settings.storage.cacheNote}</p>
      </section>

      <section
        className="storage-section"
        aria-label={t.settings.storage.userData}
      >
        <h2>{t.settings.storage.userData}</h2>
        <div className="settings-card storage-data-card">
          <div className="settings-row">
            <span>{t.settings.storage.database}</span>
            <span className="settings-value mono">
              {stats ? formatBytes(stats.userData.databaseBytes) : "…"}
            </span>
          </div>
          <p className="storage-sub">{t.settings.storage.databaseNote}</p>
          {stats && (stats.userData.mediaObjectsBytes ?? 0) > 0 ? (
            <>
              <div className="settings-row">
                <span>{t.settings.storage.mediaStore}</span>
                <span className="settings-value mono">
                  {formatTotal(
                    stats.userData.mediaObjectsBytes ?? 0,
                    stats.precise,
                    t.settings.storage.approx,
                  )}
                </span>
              </div>
              <p className="storage-sub">{t.settings.storage.mediaStoreNote}</p>
            </>
          ) : null}
          {stats && stats.userData.draftBytes > 0 ? (
            <>
              <div className="settings-row">
                <span>{t.settings.storage.drafts}</span>
                <span className="settings-value mono">
                  {formatBytes(stats.userData.draftBytes)}
                </span>
              </div>
              <p className="storage-sub">{t.settings.storage.draftsNote}</p>
            </>
          ) : null}
        </div>
      </section>

      <section
        className="storage-section"
        aria-label={t.settings.storage.autoCleanup}
      >
        <h2>{t.settings.storage.autoCleanup}</h2>
        <div className="settings-card storage-seg-card">
          <div
            className="seg"
            role="radiogroup"
            aria-label={t.settings.storage.autoCleanup}
          >
            {INTERVALS.map((value) => (
              <button
                className={cleanupInterval === value ? "on" : undefined}
                type="button"
                role="radio"
                key={value}
                aria-checked={cleanupInterval === value}
                aria-label={intervalLabel(value, t)}
                disabled={intervalBusy}
                onClick={() => void chooseInterval(value)}
              >
                {intervalLabel(value, t)}
              </button>
            ))}
          </div>
        </div>
        {intervalError ? (
          <p className="lock-error" role="alert">
            {intervalError}
          </p>
        ) : null}
      </section>

      <button
        className="secondary storage-clear"
        type="button"
        ref={clearButtonRef}
        aria-label={t.settings.storage.clear}
        disabled={clearing}
        onClick={() => {
          setClearError("");
          setConfirming(true);
        }}
      >
        {clearing ? t.settings.storage.clearing : t.settings.storage.clear}
      </button>

      {notice ? (
        <div role="status" aria-live="polite">
          <p className="hint">{notice.text}</p>
          {notice.skipped ? <p className="hint">{notice.skipped}</p> : null}
        </div>
      ) : null}
      {!confirming && clearError ? (
        <p className="lock-error" role="alert">
          {clearError}
        </p>
      ) : null}

      {confirming ? (
        <div
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.settings.storage.confirmTitle}
        >
          <div className="dialog" ref={dialogRef}>
            <h2>{t.settings.storage.confirmTitle}</h2>
            <p>{t.settings.storage.confirmBody}</p>
            {clearError ? (
              <p className="lock-error" role="alert">
                {clearError}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                className="primary"
                type="button"
                disabled={clearing}
                onClick={() => void clearCache()}
              >
                {clearing ? t.settings.storage.clearing : t.settings.storage.confirm}
              </button>
              <button
                className="secondary"
                type="button"
                disabled={clearing}
                onClick={() => {
                  setConfirming(false);
                  setClearError("");
                }}
              >
                {t.settings.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
