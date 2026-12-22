import { useCallback, useEffect, useRef, useState } from "react";

import type { CommandError } from "@keel/contracts";

import { useDialogFocus } from "./dialogFocus.ts";
import {
  EXPORT_AUTO_HIDE_MS,
  commitExportCopyMark,
  copySecretText,
  exportClipboardCleanup,
  exportCopyAttempts,
  markCopiedClipboard,
  mnemonicClipboardText,
  type ExportKind,
} from "./exportSecret.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import type { VaultCoreClient } from "./types.ts";

type Stage = "intro" | "password" | "revealed";

const AUTO_HIDE_SECONDS = Math.ceil(EXPORT_AUTO_HIDE_MS / 1000);
const COUNTDOWN_WARN_SECONDS = 10;

/**
 * Export flow for the account page (design §2): explanation, password prompt,
 * then the revealed secret. `vault_secret_preview_begin` runs before the
 * password sheet opens and `vault_secret_preview_end` runs exactly once on
 * every exit path through `finish`. The plaintext lives only in this
 * component's state and is cleared on any way out; copied-clipboard cleanup
 * is owned by the module manager so sensitive exits never clear it immediately.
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
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [toast, setToast] = useState("");
  const [toastFailed, setToastFailed] = useState(false);
  const [countdownSeconds, setCountdownSeconds] = useState(AUTO_HIDE_SECONDS);
  const [announcementSeconds, setAnnouncementSeconds] = useState<number | null>(
    null,
  );
  const screenRef = useRef<HTMLDivElement | null>(null);
  const endedRef = useRef(false);
  const explicitExitRef = useRef(false);
  const copyInFlightRef = useRef(false);
  const backStopRef = useRef<(() => void) | null>(null);
  const stageRef = useRef<Stage>("intro");
  stageRef.current = stage;
  const autoHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownDeadline = useRef<number | null>(null);
  const countdownWarned = useRef(false);

  const title =
    kind === "mnemonic" ? t.account.exportMnemonic : t.account.exportWalletKey;

  const finish = useCallback(
    (explicitExit: boolean) => {
      if (endedRef.current) {
        return;
      }
      endedRef.current = true;
      explicitExitRef.current = explicitExit;
      if (autoHideTimer.current !== null) clearTimeout(autoHideTimer.current);
      if (toastTimer.current !== null) clearTimeout(toastTimer.current);
      if (countdownTimer.current !== null) clearInterval(countdownTimer.current);
      countdownTimer.current = null;
      countdownDeadline.current = null;
      // Clear the JS plaintext synchronously before ending the preview.
      setSecret(null);
      setWords(null);
      setPassword("");
      if (explicitExit) {
        // Done/Back/Esc may clear the marked clipboard now; fire-and-forget.
        exportClipboardCleanup.clearNow(core);
      }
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
    },
    [core, onClose],
  );
  const finishExplicit = useCallback(() => finish(true), [finish]);
  const finishSensitive = useCallback(() => finish(false), [finish]);
  const finishExplicitRef = useRef(finishExplicit);
  finishExplicitRef.current = finishExplicit;

  // System and iOS edge-swipe back are owned while the export page is
  // mounted: LIFO dispatches this before SettingsScreen's exportOpenRef
  // fallback, which only unmounts and would leave a copied marker uncleared.
  // finishExplicit clears the marked clipboard immediately via CAS. The ref
  // keeps StrictMode/re-mount replay to a single live subscription.
  useEffect(() => {
    if (backStopRef.current === null) {
      backStopRef.current = platform.subscribeBackButton(() => {
        finishExplicitRef.current();
        return true;
      });
    }
    return () => {
      const stop = backStopRef.current;
      backStopRef.current = null;
      stop?.();
    };
  }, [platform]);

  // Any unmount that does not go through `finish` (parent teardown, tab
  // switch) still drops the export reason. Clipboard cleanup is manager-owned,
  // so unmount must not clear the clipboard immediately.
  useEffect(
    () => () => {
      if (autoHideTimer.current !== null) clearTimeout(autoHideTimer.current);
      if (toastTimer.current !== null) clearTimeout(toastTimer.current);
      if (countdownTimer.current !== null) clearInterval(countdownTimer.current);
      countdownTimer.current = null;
      countdownDeadline.current = null;
      if (!endedRef.current) {
        endedRef.current = true;
        explicitExitRef.current = false;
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
        finishSensitive();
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
  }, [core, platform, finishSensitive]);

  useDialogFocus(
    true,
    screenRef,
    finishExplicit,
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
      const deadline = Date.now() + EXPORT_AUTO_HIDE_MS;
      countdownDeadline.current = deadline;
      countdownWarned.current = false;
      setCountdownSeconds(AUTO_HIDE_SECONDS);
      setAnnouncementSeconds(AUTO_HIDE_SECONDS);
      if (countdownTimer.current !== null) clearInterval(countdownTimer.current);
      countdownTimer.current = setInterval(() => {
        if (endedRef.current) {
          return;
        }
        const target = countdownDeadline.current;
        if (target === null) {
          return;
        }
        const remaining = Math.max(
          0,
          Math.ceil((target - Date.now()) / 1000),
        );
        setCountdownSeconds(remaining);
        if (remaining <= COUNTDOWN_WARN_SECONDS && !countdownWarned.current) {
          countdownWarned.current = true;
          setAnnouncementSeconds(COUNTDOWN_WARN_SECONDS);
        }
      }, 1000);
      if (autoHideTimer.current !== null) clearTimeout(autoHideTimer.current);
      autoHideTimer.current = setTimeout(() => {
        autoHideTimer.current = null;
        finishSensitive();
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
    if (!secret || copyInFlightRef.current) {
      return;
    }
    copyInFlightRef.current = true;
    setCopying(true);
    const attempt = exportCopyAttempts.begin();
    try {
      const outcome = await copySecretText(secret);
      const copiedAt = Date.now();
      if (!exportCopyAttempts.isCurrent(attempt)) {
        return;
      }
      showToast(
        outcome === "copied" ? copy.copiedWarning : copy.copyFailed,
        outcome !== "copied",
      );
      if (outcome !== "copied") {
        return;
      }
      const mark = await markCopiedClipboard(core);
      commitExportCopyMark({
        client: core,
        cleanup: exportClipboardCleanup,
        mark,
        copiedAt,
        ended: endedRef.current,
        explicitExit: explicitExitRef.current,
        isCurrent: exportCopyAttempts.isCurrent(attempt),
      });
    } finally {
      copyInFlightRef.current = false;
      if (exportCopyAttempts.isCurrent(attempt) && !endedRef.current) {
        setCopying(false);
      }
    }
  }

  const revealed = stage === "revealed";
  const countdownWarn = countdownSeconds <= COUNTDOWN_WARN_SECONDS;
  const countdownPercent = Math.max(
    0,
    Math.min(100, (countdownSeconds / AUTO_HIDE_SECONDS) * 100),
  );

  return (
    <div
      ref={screenRef}
      className={`export-screen${revealed ? " revealed" : ""}`}
    >
      <span
        className="sr"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcementSeconds === null
          ? ""
          : copy.autoHideIn(announcementSeconds)}
      </span>
      {revealed ? (
        <>
          <div className="export-warning" role="alert">
            <span className="export-warning-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M12 4 2.8 19.2h18.4L12 4z" />
                <path d="M12 9.4v4.4" />
                <path d="M12 16.6v.1" />
              </svg>
            </span>
            <div className="export-warning-copy">
              <strong>{copy.warningBar}</strong>
              <span className="export-warning-risk">{copy.warningRisk}</span>
            </div>
          </div>
          <div className="export-head">
            <button
              className="export-back"
              type="button"
              aria-label={copy.backAndClear}
              onClick={finishExplicit}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M15 5l-7 7 7 7" />
              </svg>
            </button>
            <h1>{title}</h1>
          </div>
          <div
            className={`export-timer${countdownWarn ? " critical" : ""}`}
            role="timer"
            aria-live="off"
          >
            <div className="export-timer-row">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <circle cx="12" cy="12" r="8.5" />
                <path d="M12 7.8v4.7l3 1.8" />
              </svg>
              <span className="export-timer-count">
                {copy.autoHideIn(countdownSeconds)}
              </span>
            </div>
            <p className="export-timer-sub">{copy.autoHideImmediate}</p>
            <div className="export-timer-track" aria-hidden="true">
              <div
                className="export-timer-fill"
                style={{ width: `${countdownPercent}%` }}
              />
            </div>
          </div>
          <div className="export-body">
            {kind === "mnemonic" && words ? (
              <ol className={`export-words${words.length > 12 ? " many" : ""}`}>
                {words.map((word, index) => (
                  <li
                    key={`${index}-${word}`}
                    aria-label={copy.wordLabel(index + 1, word)}
                  >
                    <span className="export-index" aria-hidden="true">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    <span className="export-word mono">{word}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="export-key mono">{secret}</p>
            )}
          </div>
          <div className="export-actions action-dock">
            <div className="toast-slot">
              {toast ? (
                toastFailed ? (
                  <div className="export-toast failed" role="alert">
                    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <circle cx="12" cy="12" r="9" />
                      <path d="M12 8v5" />
                      <path d="M12 16.5v.1" />
                    </svg>
                    <span>{toast}</span>
                  </div>
                ) : (
                  <div
                    className="export-toast"
                    role="status"
                    aria-live="polite"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <path d="M5 12.5l4.2 4.2L19 7" />
                    </svg>
                    <span>{toast}</span>
                  </div>
                )
              ) : null}
            </div>
            <button
              className="primary export-copy"
              type="button"
              disabled={copying}
              aria-busy={copying || undefined}
              onClick={() => void copySecret()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <rect x="8" y="8" width="11" height="11" rx="2" />
                <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
              </svg>
              {copy.copy}
            </button>
            <button
              className="secondary export-done"
              type="button"
              onClick={finishExplicit}
            >
              {copy.done}
            </button>
            <div className="export-hints">
              {kind === "mnemonic" ? (
                <p className="export-hint copy-hint">
                  {copy.copyHintMnemonic}
                </p>
              ) : (
                <>
                  <p className="export-hint copy-hint">
                    {copy.manualCopyHint}
                  </p>
                  <p className="export-hint copy-hint">{copy.noPasteHint}</p>
                </>
              )}
            </div>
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
                <button className="ghost" type="button" onClick={finishExplicit}>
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
              <button className="ghost" type="button" onClick={finishExplicit}>
                {t.account.cancel}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
