import { useRef, useState } from "react";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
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

  // Same focus entry and Tab trap as the other dialogs. The gate cannot be
  // dismissed, so Escape only stays inside it.
  useDialogFocus(true, dialogRef, () => undefined);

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
    <div className="page">
      <div className="content">
        <div
          ref={dialogRef}
          className="terms-gate"
          role="dialog"
          aria-modal="true"
          aria-label={t.terms.title}
        >
          <h1 className="ob-title">{t.terms.title}</h1>
          <p className="ob-lede">{t.terms.body}</p>
          <p className="hint">
            {t.terms.version(acceptedVersion ?? 0, currentVersion)}
          </p>
          {error ? (
            <p className="gate-hint" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dialog-actions">
            {TERMS_GATE_EXITS.map((exit) =>
              exit === "accept" ? (
                <button
                  key={exit}
                  className="primary"
                  type="button"
                  disabled={busy}
                  onClick={() => void accept()}
                >
                  {busy ? t.terms.accepting : t.terms.accept}
                </button>
              ) : (
                <button
                  key={exit}
                  className="secondary"
                  type="button"
                  disabled={busy}
                  onClick={onExportAndDelete}
                >
                  {t.terms.exportDelete}
                </button>
              ),
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
