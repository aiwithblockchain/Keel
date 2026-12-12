import { useEffect, useRef, useState } from "react";

import { AccountDeletionPage } from "./AccountDeletionPage.tsx";
import { displayAddress } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * Account page. An independent page component so the settings IA can be
 * re-arranged (skeleton batch) without touching this file: the container only
 * mounts it and forwards `onExit` / `onDeleted`.
 */
export function AccountPage({
  core,
  t,
  backRef,
  onExit,
  onDeleted,
  onLocked,
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Lets the settings container route the system back key through us. */
  backRef: { current: (() => boolean) | null };
  /** Leaves for the settings root. */
  onExit: () => void;
  /** The vault was erased; the app resets to onboarding. */
  onDeleted: () => void;
  /** The vault locked; the app shows the lock screen even without an event. */
  onLocked?: () => void;
}) {
  const [address, setAddress] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [locking, setLocking] = useState(false);
  const [lockError, setLockError] = useState("");
  const deletionBackRef = useRef<(() => boolean) | null>(null);

  async function lockNow() {
    if (locking) {
      return;
    }
    setLocking(true);
    setLockError("");
    const attempt = () => core.vaultLock("manual");
    try {
      // One retry, then report inline; the lock event normally swaps in the
      // lock screen, but a dropped event (or a shell without one) must not
      // leave the account page looking unlocked.
      await attempt().catch(() => attempt());
      onLocked?.();
    } catch {
      setLockError(t.account.lockFailed);
    } finally {
      setLocking(false);
    }
  }

  useEffect(() => {
    let alive = true;
    void core
      .sessionStatus()
      .then((session) => {
        if (alive) {
          setAddress(session.loggedIn ? (session.address ?? "") : "");
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [core]);

  function backFromDeletion(): boolean {
    if (!deleting) {
      return false;
    }
    if (!deletionBackRef.current?.()) {
      setDeleting(false);
    }
    return true;
  }

  useEffect(() => {
    backRef.current = backFromDeletion;
    return () => {
      backRef.current = null;
    };
  });

  return (
    <div className="account-page">
      <div className="settings-head">
        <button
          className="icon-btn"
          type="button"
          aria-label={t.back}
          onClick={() => {
            if (!backFromDeletion()) {
              onExit();
            }
          }}
        >
          ←
        </button>
        <h1>{deleting ? t.account.deleteTitle : t.account.title}</h1>
      </div>

      {deleting ? (
        <AccountDeletionPage
          core={core}
          t={t}
          backRef={deletionBackRef}
          onBack={() => setDeleting(false)}
          onDone={onDeleted}
        />
      ) : (
        <>
          <p className="hint">{t.account.lede}</p>
          <section
            className="settings-address"
            aria-label={t.account.addressTitle}
          >
            <div className="settings-row settings-address-head">
              <span>{t.account.addressTitle}</span>
            </div>
            <p className="settings-address-value mono">
              {displayAddress(address)}
            </p>
          </section>
          <button
            className="settings-row"
            type="button"
            disabled={locking}
            onClick={() => void lockNow()}
          >
            <span>{t.account.lockNow}</span>
          </button>
          {lockError ? (
            <p className="lock-error" role="alert">
              {lockError}
            </p>
          ) : null}
          <button
            className="settings-row"
            type="button"
            onClick={() => setDeleting(true)}
          >
            <span>{t.account.deleteEntry}</span>
            <span className="settings-value">›</span>
          </button>
        </>
      )}
    </div>
  );
}
