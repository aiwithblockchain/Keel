import { useCallback, useEffect, useRef, useState } from "react";

import type { CommandError } from "@keel/contracts";

import { useDialogFocus } from "./dialogFocus.ts";
import {
  EXPORT_AUTO_HIDE_MS,
  EXPORT_CLIPBOARD_CLEAR_MS,
  clearMarkedClipboard,
  copySecretText,
  markCopiedClipboard,
  mnemonicClipboardText,
  type ExportKind,
} from "./exportSecret.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import type { VaultCoreClient } from "./types.ts";

type Stage = "intro" | "password" | "revealed";

/**
 * Export flow for the account page (design §2): explanation, password prompt,
 * then the revealed secret. `vault_secret_preview_begin` runs before the
 * password sheet opens and `vault_secret_preview_end` runs exactly once on
 * every exit path through `finish`. The plaintext lives only in this
 * component's state and is cleared on any way out.
 */
export function ExportSecretPage({
  core,
  t,
  kind,
  onClose,
}: {
  core: VaultCoreClient;
  t: Strings;
  kind: ExportKind;
  onClose: () => void;
}) {
  const platform = usePlatform();
  const copy = t.exportSecret;
  const [stage, setStage] = useState<Stage>("intro");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [toast, setToast] = useState("");
  const [toastFailed, setToastFailed] = useState(false);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const endedRef = useRef(false);
  const markRef = useRef<string | null>(null);
  const stageRef = useRef<Stage>("intro");
  stageRef.current = stage;
  const autoHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const title =
    kind === "mnemonic" ? t.account.exportMnemonic : t.account.exportWalletKey;

  const finish = useCallback(() => {
    if (endedRef.current) {
      return;
    }
    endedRef.current = true;
    if (autoHideTimer.current !== null) clearTimeout(autoHideTimer.current);
    if (clipboardTimer.current !== null) clearTimeout(clipboardTimer.current);
    if (toastTimer.current !== null) clearTimeout(toastTimer.current);
    const mark = markRef.current;
    markRef.current = null;
    // Leaving with a copied secret clears it now; an untrusted or missing
    // marker clears nothing (see `clearMarkedClipboard`).
    void clearMarkedClipboard(core, mark);
    setSecret(null);
    setWords(null);
    setPassword("");
    // Idempotent in the core; a failed end must never block leaving. There is
    // no error-reporting channel in the UI beyond the console, and the failure
    // carries no plaintext, so one sanitized warning is the whole report.
    const ending = core.vaultSecretPreviewEnd?.();
    if (ending) {
      void ending.catch(() => {
        console.warn("[export] secret preview end failed");
      });
    }
    onClose();
  }, [core, onClose]);

  // Any unmount that does not go through `finish` (parent teardown, tab
  // switch) still drops the export reason.
  useEffect(
    () => () => {
      if (autoHideTimer.current !== null) clearTimeout(autoHideTimer.current);
      if (clipboardTimer.current !== null) clearTimeout(clipboardTimer.current);
      if (toastTimer.current !== null) clearTimeout(toastTimer.current);
      if (!endedRef.current) {
        endedRef.current = true;
        const mark = markRef.current;
        markRef.current = null;
        void clearMarkedClipboard(core, mark);
        const ending = core.vaultSecretPreviewEnd?.();
        if (ending) void ending.catch(() => undefined);
      }
    },
    [core],
  );

  // Backgrounding or locking ends the export: the plaintext must not survive
  // in memory behind the lock screen.
  useEffect(() => {
    const closeIfSensitive = () => {
      if (stageRef.current !== "intro") {
        finish();
      }
    };
    const stopLocked = core.subscribeUiEvent("app-locked", closeIfSensitive);
    const stopState = platform.subscribeAppState((state) => {
      if (state !== "active") {
        closeIfSensitive();
      }
    });
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        closeIfSensitive();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopLocked();
      stopState();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [core, platform, finish]);

  useDialogFocus(
    true,
    screenRef,
    finish,
    stage === "password" ? 'input[type="password"]' : undefined,
  );

  async function startPassword() {
    if (busy) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const begin = core.vaultSecretPreviewBegin;
      if (begin) {
        await begin.call(core);
      }
      if (endedRef.current) {
        // finish ran while begin was in flight: never reopen the flow, and
        // make sure a late-landing reason cannot linger past the exit.
        const ending = core.vaultSecretPreviewEnd?.();
        if (ending) void ending.catch(() => undefined);
        return;
      }
      setStage("password");
    } catch {
      setError(copy.beginFailed);
    } finally {
      setBusy(false);
    }
  }

  async function submitPassword() {
    if (busy || !password) {
      return;
    }
    setBusy(true);
    setError("");
    const attempt = password;
    try {
      let nextWords: string[] | null = null;
      let nextSecret: string;
      if (kind === "mnemonic") {
        const result = await core.vaultExportMnemonic(attempt);
        nextWords = result.words;
        nextSecret = mnemonicClipboardText(result.words);
      } else {
        const result = await core.vaultExportWalletKey(attempt);
        nextSecret = result.privateKey;
      }
      if (endedRef.current) {
        // The flow closed while the export IPC was in flight; drop the
        // plaintext instead of writing it into an unmounting component.
        return;
      }
      setWords(nextWords);
      setSecret(nextSecret);
      setPassword("");
      setStage("revealed");
      if (autoHideTimer.current !== null) clearTimeout(autoHideTimer.current);
      autoHideTimer.current = setTimeout(() => {
        autoHideTimer.current = null;
        finish();
      }, EXPORT_AUTO_HIDE_MS);
    } catch (failure) {
      const code = (failure as CommandError)?.code;
      setError(
        code === "AUTH_FAILED" ? copy.wrongPassword : copy.failed,
      );
    } finally {
      setBusy(false);
    }
  }

  function showToast(text: string, failed: boolean) {
    setToast(text);
    setToastFailed(failed);
    if (toastTimer.current !== null) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      toastTimer.current = null;
      setToast("");
    }, 2500);
  }

  async function copySecret() {
    if (!secret) {
      return;
    }
    const outcome = await copySecretText(secret);
    showToast(
      outcome === "copied" ? copy.copiedWarning : copy.copyFailed,
      outcome !== "copied",
    );
    if (outcome !== "copied") {
      return;
    }
    const mark = await markCopiedClipboard(core);
    if (endedRef.current) {
      // finish ran while the marker was in flight; clear now if the clipboard
      // still holds what we copied.
      void clearMarkedClipboard(core, mark);
      return;
    }
    markRef.current = mark;
    if (mark === null) {
      return;
    }
    if (clipboardTimer.current !== null) clearTimeout(clipboardTimer.current);
    clipboardTimer.current = setTimeout(() => {
      clipboardTimer.current = null;
      if (document.visibilityState !== "visible") {
        return;
      }
      const mark = markRef.current;
      markRef.current = null;
      void clearMarkedClipboard(core, mark);
    }, EXPORT_CLIPBOARD_CLEAR_MS);
  }

  const revealed = stage === "revealed";

  return (
    <div
      ref={screenRef}
      className={`export-screen${revealed ? " revealed" : ""}`}
    >
      {revealed ? (
        <>
          <div className="export-warning" role="alert">
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M12 4 2.8 19.2h18.4L12 4z" />
              <path d="M12 9.4v4.4" />
              <path d="M12 16.6v.1" />
            </svg>
            <span>{copy.warningBar}</span>
          </div>
          <div className="export-head">
            <button
              className="icon-btn"
              type="button"
              aria-label={t.back}
              onClick={finish}
            >
              ←
            </button>
            <h1>{title}</h1>
          </div>
          <div className="export-body">
            {kind === "mnemonic" && words ? (
              <ol className={`export-words${words.length > 12 ? " wide" : ""}`}>
                {words.map((word, index) => (
                  <li key={`${index}-${word}`}>
                    <span className="export-index">{index + 1}</span>
                    <span className="export-word mono">{word}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <>
                <p className="export-key mono">{secret}</p>
                <p className="hint">{copy.manualCopyHint}</p>
              </>
            )}
            <p className="hint">{copy.leaveNotice}</p>
          </div>
          <div className="export-actions">
            {toast ? (
              <p
                className={toastFailed ? "lock-error" : "export-toast"}
                role="status"
                aria-live="polite"
              >
                {toast}
              </p>
            ) : null}
            <button
              className="secondary"
              type="button"
              onClick={() => void copySecret()}
            >
              {copy.copy}
            </button>
            <button className="ghost" type="button" onClick={finish}>
              {copy.done}
            </button>
          </div>
        </>
      ) : (
        <div
          className="dialog"
          role="dialog"
          aria-modal="true"
          aria-label={stage === "intro" ? title : copy.passwordTitle}
        >
          <h2>{stage === "intro" ? title : copy.passwordTitle}</h2>
          {stage === "intro" ? (
            <>
              <ul className="export-intro">
                {copy.intro.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              {error ? (
                <p className="lock-error" role="alert">
                  {error}
                </p>
              ) : null}
            </>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submitPassword();
              }}
            >
              <p className="hint">
                {kind === "mnemonic"
                  ? copy.passwordMnemonic
                  : copy.passwordWalletKey}
              </p>
              <div className="field">
                <label htmlFor="keel-export-password">
                  {t.account.passwordLabel}
                </label>
                <input
                  id="keel-export-password"
                  type="password"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={password}
                  placeholder={t.account.passwordPlaceholder}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>
              {error ? (
                <p className="lock-error" role="alert">
                  {error}
                </p>
              ) : null}
              <div className="dialog-actions">
                <button
                  className="primary"
                  type="submit"
                  disabled={busy || !password}
                >
                  {copy.exportAction}
                </button>
                <button className="ghost" type="button" onClick={finish}>
                  {t.account.cancel}
                </button>
              </div>
            </form>
          )}
          {stage === "intro" ? (
            <div className="dialog-actions">
              <button
                className="primary"
                type="button"
                disabled={busy}
                onClick={() => void startPassword()}
              >
                {t.continue}
              </button>
              <button className="ghost" type="button" onClick={finish}>
                {t.account.cancel}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
