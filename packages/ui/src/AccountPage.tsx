import { useEffect, useRef, useState } from "react";

import { AccountDeletionPage } from "./AccountDeletionPage.tsx";
import { displayAddress } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { copyAddressText } from "./settingsAddress.ts";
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
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Lets the settings container route the system back key through us. */
  backRef: { current: (() => boolean) | null };
  /** Leaves for the settings root. */
  onExit: () => void;
  /** The vault was erased; the app resets to onboarding. */
  onDeleted: () => void;
}) {
  const [address, setAddress] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [copyNotice, setCopyNotice] = useState("");
  const deletionBackRef = useRef<(() => boolean) | null>(null);

  useEffect(() => {
    if (!copyNotice) {
      return;
    }
    const timer = setTimeout(() => setCopyNotice(""), 2400);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  async function copyAddress() {
    if (!address) {
      return;
    }
    const outcome = await copyAddressText(displayAddress(address));
    setCopyNotice(
      outcome === "copied"
        ? t.settings.address.copied
        : t.settings.address.copyFailed,
    );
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
              <button
                className="secondary"
                type="button"
                onClick={() => void copyAddress()}
              >
                {t.settings.address.copy}
              </button>
            </div>
            <p className="settings-address-value mono">
              {displayAddress(address)}
            </p>
            {copyNotice ? (
              <p className="hint" role="status" aria-live="polite">
                {copyNotice}
              </p>
            ) : null}
          </section>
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
