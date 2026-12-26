import { useEffect, useRef, useState } from "react";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { TERMS_GATE_EXITS } from "./terms.ts";

/**
 * Blocking gate between unlock and the app when the accepted terms are behind
 * the bundled version (design §4). The only exits are accepting the current
 * version or exporting and deleting the identity; there is no continue path.
 * The gate has no dismiss: Escape is trapped and does nothing, and focus
 * starts on Accept.
 */
export function TermsGate({
  t,
  acceptedVersion,
  currentVersion,
  onAccept,
  onExportAndDelete,
}: {
  t: Strings;
  acceptedVersion?: number;
  currentVersion: number;
  onAccept: () => Promise<void>;
  onExportAndDelete: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const acceptRef = useRef<HTMLButtonElement | null>(null);
  const platform = usePlatform();

  // Same focus entry and Tab trap as the other dialogs. The gate cannot be
  // dismissed, so Escape only stays inside it.
  useDialogFocus(true, dialogRef, () => undefined);

  // The gate cannot be dismissed with the system back button.
  useEffect(() => platform.subscribeBackButton(() => true), [platform]);

  useEffect(() => {
    if (!error || busy) {
      return;
    }
    if (acceptRef.current && document.activeElement !== acceptRef.current) {
      acceptRef.current.focus();
    }
  }, [busy, error]);

  async function accept() {
    if (busy) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onAccept();
    } catch {
      setError(t.terms.acceptFailed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page terms-gate-page">
      <div
        ref={dialogRef}
        className="terms-gate"
        role="dialog"
        aria-modal="true"
        aria-label={t.terms.title}
        aria-busy={busy ? "true" : "false"}
      >
        <header className="terms-top">
          <span className="brand-mark" aria-hidden="true">
            K
          </span>
          <strong className="terms-brand-name">{t.brand}</strong>
        </header>

        <main className="terms-main">
          <div className="terms-column">
            <div className="terms-hero">
              <div className="terms-icon" aria-hidden="true">
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M7 3.5h6.5L18.5 8.5V20a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
                  <path d="M13.5 3.5v5h5" />
                  <path d="M9 12.5h6" />
                  <path d="M9 16h3.5" />
                </svg>
              </div>
              <h1 className="terms-title">{t.terms.title}</h1>
              <p className="terms-body">{t.terms.body}</p>
            </div>

            <dl className="terms-version">
              <div className="terms-version-row">
                <dt>{t.terms.versionAccepted}</dt>
                <dd>{acceptedVersion ?? 0}</dd>
              </div>
              <div className="terms-version-row is-current">
                <dt>{t.terms.versionCurrent}</dt>
                <dd>{currentVersion}</dd>
              </div>
            </dl>
          </div>
        </main>

        <footer className="terms-footer">
          {error ? (
            <p className="terms-error" role="alert">
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7.8v5" />
                <circle cx="12" cy="16.4" r="1" fill="currentColor" stroke="none" />
              </svg>
              <span>{error}</span>
            </p>
          ) : null}
          <div className="terms-actions">
            {TERMS_GATE_EXITS.map((exit) =>
              exit === "accept" ? (
                <button
                  key={exit}
                  ref={acceptRef}
                  className="terms-primary"
                  type="button"
                  disabled={busy}
                  aria-busy={busy ? "true" : "false"}
                  onClick={() => void accept()}
                >
                  {busy ? (
                    <span className="terms-spinner" aria-hidden="true" />
                  ) : null}
                  <span>{busy ? t.terms.accepting : t.terms.accept}</span>
                </button>
              ) : (
                <button
                  key={exit}
                  className="terms-secondary"
                  type="button"
                  disabled={busy}
                  onClick={onExportAndDelete}
                >
                  {t.terms.exportDelete}
                </button>
              ),
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
