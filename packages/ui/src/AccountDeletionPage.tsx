import { useEffect, useRef, useState } from "react";

import type { CommandError } from "@keel/contracts";

import {
  deletionErrorText,
  effectiveDeleteServer,
  readOnline,
} from "./accountDeletion.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";
import { clearVoicePlayed } from "./voicePlayed.ts";

type Phase = "form" | "progress" | "done";

/**
 * Account deletion (design §2.5, requirements 10.8). Step 1 takes the local
 * password, step 2 picks the scope (local only by default; the server request
 * is optional and only offered online), step 3 shows local erasure progress
 * only — the kernel owns the ordering and the client never polls a server
 * task. A failure closes the call without erasing anything and returns to the
 * form for a retry.
 */
export function AccountDeletionPage({
  core,
  t,
  backRef,
  onBack,
  onDone,
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Lets the account page close the confirm dialog from the system back key. */
  backRef: { current: (() => boolean) | null };
  /** Returns to the account page. */
  onBack: () => void;
  /** The vault was erased; the app resets to onboarding. */
  onDone: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("form");
  const [password, setPassword] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [wantServer, setWantServer] = useState(false);
  const [online, setOnline] = useState(() =>
    readOnline(typeof navigator === "undefined" ? null : navigator),
  );
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [submittedServer, setSubmittedServer] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);

  function closeConfirm() {
    setConfirming(false);
    deleteButtonRef.current?.focus();
  }

  useDialogFocus(confirming, dialogRef, closeConfirm);

  useEffect(() => {
    function update() {
      setOnline(readOnline(navigator));
    }
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // The system back key closes the dialog first; a wipe in flight cannot be
  // interrupted. Anything else falls through to the account page.
  useEffect(() => {
    backRef.current = () => {
      if (confirming) {
        closeConfirm();
        return true;
      }
      if (phase === "progress") {
        return true;
      }
      return false;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, confirming, phase]);

  const server = effectiveDeleteServer(online, wantServer);

  async function submit() {
    if (phase !== "form" || !password.trim()) {
      return;
    }
    setConfirming(false);
    setError("");
    setSubmittedServer(server);
    setPhase("progress");
    try {
      await core.accountDelete({ password, deleteServer: server });
      clearVoicePlayed();
      setPhase("done");
      onDone();
    } catch (failure) {
      // Close-fail: nothing was erased, so the form comes back for a retry.
      setPhase("form");
      setPassword("");
      setError(deletionErrorText(failure as CommandError, t));
    }
  }

  if (phase === "progress" || phase === "done") {
    return (
      <div className="account-progress" role="status" aria-live="polite">
        {phase === "done" ? (
          <>
            <div className="account-step done">
              <span aria-hidden="true">✓</span>
              {t.account.progressPassword}
            </div>
            <div className="account-step done">
              <span aria-hidden="true">✓</span>
              {t.account.progressLocal}
            </div>
          </>
        ) : (
          <>
            {/* In flight: no check mark until the call actually succeeds. */}
            <div className="account-step">
              <span aria-hidden="true">…</span>
              {t.account.progressChecking}
            </div>
            {submittedServer ? (
              <div className="account-step">
                <span aria-hidden="true">…</span>
                {t.account.progressSubmitting}
              </div>
            ) : null}
          </>
        )}
        <p className="hint">{t.account.progressNote}</p>
      </div>
    );
  }

  return (
    <>
      <ul className="account-consequences">
        {t.account.consequences.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>

      {!online ? (
        <p className="hint" role="status">
          {t.account.offlineNote}
        </p>
      ) : null}

      <fieldset className="account-choice">
        <legend>{t.account.choiceLegend}</legend>
        <label className="account-radio">
          <input
            type="radio"
            name="keel-account-delete-scope"
            checked={!wantServer}
            onChange={() => setWantServer(false)}
          />
          <span>
            {t.account.choiceLocal}
            <span className="hint"> {t.account.choiceLocalNote}</span>
          </span>
        </label>
        <label className="account-radio">
          <input
            type="radio"
            name="keel-account-delete-scope"
            checked={wantServer}
            onChange={() => setWantServer(true)}
          />
          <span>
            {t.account.choiceServer}
            <span className="hint"> {t.account.choiceServerNote}</span>
          </span>
        </label>
      </fieldset>
      {!online && wantServer ? (
        <p className="hint" role="status">
          {t.account.offlineServerChoiceNote}
        </p>
      ) : null}

      <div className="field">
        <label htmlFor="keel-account-delete-password">
          {t.account.passwordLabel}
        </label>
        <input
          id="keel-account-delete-password"
          type="password"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={password}
          placeholder={t.account.passwordPlaceholder}
          autoComplete="off"
          onChange={(event) => setPassword(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && password.trim() && understood) {
              setConfirming(true);
            }
          }}
        />
      </div>

      <label className="account-understand">
        <input
          type="checkbox"
          checked={understood}
          onChange={(event) => setUnderstood(event.target.checked)}
        />
        <span>{t.account.understand}</span>
      </label>

      {error ? (
        <p className="lock-error" role="alert">
          {error} {t.account.retryHint}
        </p>
      ) : null}

      <div className="settings-actions page-actions">
        <button
          ref={deleteButtonRef}
          className="primary"
          type="button"
          disabled={!password.trim() || !understood}
          onClick={() => setConfirming(true)}
        >
          {server ? t.account.deleteEverywhere : t.account.deleteLocal}
        </button>
        <button className="secondary" type="button" onClick={onBack}>
          {t.account.cancel}
        </button>
      </div>

      {confirming ? (
        <div
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.account.confirmTitle}
        >
          <div className="sheet" ref={dialogRef}>
            <div className="sheet-head">
              <h2>{t.account.confirmTitle}</h2>
            </div>
            <p className="hint">{t.account.confirmBody}</p>
            <div className="settings-actions">
              <button
                className="primary"
                type="button"
                onClick={() => void submit()}
              >
                {t.account.confirm}
              </button>
              <button
                className="secondary"
                type="button"
                onClick={closeConfirm}
              >
                {t.account.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
