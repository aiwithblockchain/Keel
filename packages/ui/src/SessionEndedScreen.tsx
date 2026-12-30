import { useEffect, useMemo, useRef, useState } from "react";

import type { CommandError, VaultStatus } from "@keel/contracts";

import { clearSoftLockAttempt } from "./biometricAttempts.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import { PasswordInput } from "./PasswordInput.tsx";
import { usePlatform } from "./PlatformProvider.tsx";
import {
  getSessionInvalidationEpoch,
  isSessionInvalidated,
  type SessionInvalidation,
} from "./sessionState.ts";
import {
  rateLimitClock,
  rateLimitRemaining,
  rateLimitUntil,
  readLoginCooldownUntil,
  rememberLoginCooldownUntil,
  singleFlight,
} from "./sessionAutoLogin.ts";
import { useAutoBiometricPrompt } from "./useAutoBiometricPrompt.ts";
import { useBiometricLockout } from "./useBiometricLockout.ts";
import { useSystemBarsSurface } from "./SystemBarsProvider.tsx";
import type { VaultCoreClient } from "./types.ts";
import "./sessionEnded.css";

type Stage = "gate" | "confirm" | "verify";
type ReloginError = "" | "offline" | "rateLimited" | "failed";

export function SessionEndedScreen({
  core,
  t,
  invalidated,
  bioInvalid,
  status,
  onVerified,
  onSignedIn,
  onUninitialized,
}: {
  core: VaultCoreClient;
  t: Strings;
  invalidated: SessionInvalidation;
  bioInvalid: boolean;
  status: VaultStatus | null;
  onVerified: (status: VaultStatus) => void;
  onSignedIn: () => void;
  onUninitialized: () => void;
}) {
  const copy = t.sessionEnded;
  const platform = usePlatform();
  useSystemBarsSurface("lock");

  const [stage, setStage] = useState<Stage>("gate");
  const [verifyOpenSeq, setVerifyOpenSeq] = useState(0);
  const [password, setPassword] = useState("");
  const [verifyError, setVerifyError] = useState("");
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [bioBusy, setBioBusy] = useState(false);
  const [bioSuppressed, setBioSuppressed] = useState(false);
  const [reloginBusy, setReloginBusy] = useState(false);
  const [reloginError, setReloginError] = useState<ReloginError>("");
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(() =>
    readLoginCooldownUntil(),
  );
  const [clock, setClock] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const autoBiometricAttemptRef = useRef<number | null>(null);
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const verifyInFlight = useRef(false);
  const bioInFlight = useRef(false);
  const reloginInFlight = useRef(false);
  const cooldownRef = useRef<number | null>(cooldownUntil);
  cooldownRef.current = cooldownUntil;
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const loginOnce = useMemo(() => singleFlight(() => core.sessionLogin()), [core]);

  const canBiometric =
    !bioInvalid &&
    !bioSuppressed &&
    status?.biometricEnabled === true &&
    status.biometric === "available" &&
    status.strongBiometric &&
    !status.duressEnabled &&
    typeof core.vaultUnlockBiometric === "function";

  const rateLimitLeftMs = rateLimitRemaining(cooldownUntil, clock);
  const rateLimitWaiting = rateLimitLeftMs > 0;
  const rateLimitLeft = rateLimitClock(rateLimitLeftMs);
  const bioLockout = useBiometricLockout();

  const autoBiometric = useAutoBiometricPrompt({
    enabled:
      stage === "verify" &&
      canBiometric &&
      !rateLimitWaiting &&
      !bioLockout.active,
    attemptKey: `${getSessionInvalidationEpoch()}:${verifyOpenSeq}`,
    onPrompt: (attemptId) => {
      autoBiometricAttemptRef.current = attemptId;
      void verifyBiometric();
    },
  });
  const autoAttemptPending =
    stage === "verify" &&
    canBiometric &&
    !rateLimitWaiting &&
    !bioLockout.active &&
    !autoBiometric.consumed;
  const { consume: consumeAutoAttempt, settle: settleAutoAttempt } =
    autoBiometric;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (stage === "verify" && bioLockout.active && !autoBiometric.consumed) {
      consumeAutoAttempt();
    }
  }, [stage, bioLockout.active, autoBiometric.consumed, consumeAutoAttempt]);

  useEffect(() => {
    const clear = () => setPassword("");
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        clear();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (cooldownUntil === null) {
      return;
    }
    const timer = setInterval(() => {
      const now = Date.now();
      setClock(now);
      if (rateLimitRemaining(cooldownUntil, now) === 0) {
        clearInterval(timer);
        setReloginError((current) =>
          current === "rateLimited" ? "" : current,
        );
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  useEffect(() => {
    const stop = platform.subscribeAppState((state) => {
      if (state === "active") {
        setReloginError((current) =>
          current === "offline" || current === "failed" ? "" : current,
        );
      }
    });
    return stop;
  }, [platform]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onOnline = () => {
      setReloginError((current) => (current === "offline" ? "" : current));
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  function closeModal() {
    if (verifyInFlight.current || bioInFlight.current || reloginInFlight.current) {
      return;
    }
    autoBiometricAttemptRef.current = null;
    setStage("gate");
    setPassword("");
    setVerifyError("");
  }

  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        if (
          stageRef.current !== "gate" &&
          !verifyInFlight.current &&
          !bioInFlight.current &&
          !reloginInFlight.current
        ) {
          autoBiometricAttemptRef.current = null;
          setStage("gate");
          setPassword("");
          setVerifyError("");
        }
        return true;
      }),
    [platform],
  );

  useDialogFocus(
    stage !== "gate" && !reloginBusy,
    dialogRef,
    closeModal,
    stage === "verify"
      ? autoAttemptPending
        ? "#keel-session-ended-verify-title"
        : 'input[type="password"]'
      : undefined,
  );

  function focusPassword() {
    const focus = () => passwordInputRef.current?.focus();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(focus);
    } else {
      focus();
    }
  }

  function openVerify() {
    autoBiometricAttemptRef.current = null;
    setVerifyOpenSeq((seq) => seq + 1);
    setPassword("");
    setVerifyError("");
    setStage("verify");
  }

  function openRelogin() {
    if (reloginBusy || rateLimitWaiting) {
      return;
    }
    if (reloginError !== "") {
      // Retry after a failure re-verifies directly; no second confirmation.
      openVerify();
      return;
    }
    setStage("confirm");
  }

  async function beginRelogin(attemptEpoch: number) {
    if (reloginInFlight.current) {
      return;
    }
    // A newer terminal close (or an erase) interleaved with verification:
    // never call session_login for a superseded invalidation generation.
    if (
      !isSessionInvalidated() ||
      getSessionInvalidationEpoch() !== attemptEpoch
    ) {
      setReloginError("failed");
      return;
    }
    reloginInFlight.current = true;
    setReloginBusy(true);
    setReloginError("");
    try {
      // The shell's session_login preflight opens the network only after this
      // verification; never call network_enable while invalidated.
      if (
        !isSessionInvalidated() ||
        getSessionInvalidationEpoch() !== attemptEpoch
      ) {
        if (mountedRef.current) {
          setReloginError("failed");
        }
        return;
      }
      const session = await loginOnce();
      if (!mountedRef.current) {
        return;
      }
      if (!session.loggedIn) {
        setReloginError("failed");
        return;
      }
      // A second terminal event interleaved with this success: fail closed and
      // stay on the gate.
      if (
        !isSessionInvalidated() ||
        getSessionInvalidationEpoch() !== attemptEpoch
      ) {
        setReloginError("failed");
        return;
      }
      rememberLoginCooldownUntil(null);
      setCooldownUntil(null);
      onSignedIn();
    } catch (failure) {
      if (!mountedRef.current) {
        return;
      }
      const error = failure as
        | { code?: string; retryAfterMs?: number }
        | null;
      const code = error?.code ?? "INTERNAL";
      if (code === "NETWORK") {
        setReloginError("offline");
      } else if (code === "RATE_LIMITED") {
        const now = Date.now();
        const until = rateLimitUntil(error?.retryAfterMs, now);
        rememberLoginCooldownUntil(until);
        setCooldownUntil(until);
        setClock(now);
        setReloginError("rateLimited");
      } else {
        setReloginError("failed");
      }
      console.warn(
        `[keel] session relogin failed code=${code}${error?.retryAfterMs !== undefined ? ` retryAfterMs=${error.retryAfterMs}` : ""}`,
      );
    } finally {
      reloginInFlight.current = false;
      if (mountedRef.current) {
        setReloginBusy(false);
      }
    }
  }

  async function verifyPassword() {
    if (
      verifyInFlight.current ||
      bioInFlight.current ||
      reloginInFlight.current
    ) {
      return;
    }
    if (rateLimitRemaining(cooldownRef.current, Date.now()) > 0) {
      return;
    }
    if (!password) {
      setVerifyError(t.lock.emptyPassword);
      focusPassword();
      return;
    }
    consumeAutoAttempt();
    const attemptEpoch = getSessionInvalidationEpoch();
    verifyInFlight.current = true;
    setVerifyError("");
    setVerifyBusy(true);
    try {
      const next = await core.vaultUnlock(password);
      setPassword("");
      if (!mountedRef.current) {
        return;
      }
      if (next.state === "unlocked") {
        onVerified(next);
        setStage("gate");
        setVerifyError("");
        void beginRelogin(attemptEpoch);
        clearSoftLockAttempt();
      } else if (next.state === "uninitialized") {
        clearSoftLockAttempt();
        onUninitialized();
      } else {
        setVerifyError(t.lock.failed);
        focusPassword();
      }
    } catch (failure) {
      setPassword("");
      if (!mountedRef.current) {
        return;
      }
      const code = (failure as CommandError | null)?.code;
      if (code === "AUTH_FAILED") {
        setVerifyError(t.lock.wrongPassword);
        focusPassword();
        // Duress unlock erases the vault and reports AUTH_FAILED.
        void core
          .vaultStatus()
          .then((next) => {
            if (mountedRef.current && next.state === "uninitialized") {
              onUninitialized();
            }
          })
          .catch(() => undefined);
      } else {
        setVerifyError(t.lock.failed);
        focusPassword();
      }
    } finally {
      verifyInFlight.current = false;
      if (mountedRef.current) {
        setVerifyBusy(false);
      }
    }
  }

  async function verifyBiometric() {
    const autoAttemptId = autoBiometricAttemptRef.current;
    autoBiometricAttemptRef.current = null;
    if (
      bioInFlight.current ||
      verifyInFlight.current ||
      reloginInFlight.current ||
      !canBiometric ||
      (autoAttemptId === null && autoAttemptPending)
    ) {
      if (autoAttemptId !== null) {
        settleAutoAttempt(autoAttemptId, "failed");
      }
      return;
    }
    if (rateLimitRemaining(cooldownRef.current, Date.now()) > 0) {
      if (autoAttemptId !== null) {
        settleAutoAttempt(autoAttemptId, "failed");
      }
      return;
    }
    const unlockBiometric = core.vaultUnlockBiometric;
    if (typeof unlockBiometric !== "function") {
      if (autoAttemptId !== null) {
        settleAutoAttempt(autoAttemptId, "failed");
      }
      return;
    }
    const attemptEpoch = getSessionInvalidationEpoch();
    bioInFlight.current = true;
    setVerifyError("");
    setBioBusy(true);
    try {
      const next = await unlockBiometric.call(core);
      const outcome =
        next.state === "unlocked"
          ? "unlocked"
          : next.state === "uninitialized"
            ? "uninitialized"
            : "failed";
      const decision =
        autoAttemptId !== null
          ? settleAutoAttempt(autoAttemptId, outcome)
          : "consumed";
      if (!mountedRef.current || decision === "stale") {
        return;
      }
      if (next.state === "unlocked") {
        onVerified(next);
        setStage("gate");
        setVerifyError("");
        void beginRelogin(attemptEpoch);
        clearSoftLockAttempt();
      } else if (next.state === "uninitialized") {
        clearSoftLockAttempt();
        onUninitialized();
      } else {
        setVerifyError(t.lock.biometricFailed);
        focusPassword();
      }
    } catch (failure) {
      const error = failure as CommandError | null;
      const code = error?.code;
      const outcome =
        code === "BIOMETRIC_KEY_INVALIDATED"
          ? "invalidated"
          : code === "BIOMETRIC_LOCKOUT"
            ? "lockout"
            : code === "BIOMETRIC_CANCELLED"
              ? "cancelled"
              : "failed";
      const decision =
        autoAttemptId !== null
          ? settleAutoAttempt(autoAttemptId, outcome)
          : "consumed";
      if (!mountedRef.current || decision === "stale") {
        return;
      }
      if (code === "BIOMETRIC_KEY_INVALIDATED") {
        setBioSuppressed(true);
        setVerifyError(t.lock.biometricFailed);
        focusPassword();
      } else if (code === "BIOMETRIC_LOCKOUT") {
        bioLockout.start(error?.retryAfterMs ?? 30_000);
        setVerifyError("");
        focusPassword();
      } else if (code === "BIOMETRIC_CANCELLED") {
        if (decision === "retryable") {
          // Left the foreground mid-prompt: keep waiting and re-prompt on
          // return; do not focus the password or consume the attempt.
          return;
        }
        setVerifyError("");
        focusPassword();
      } else {
        setVerifyError(t.lock.biometricFailed);
        focusPassword();
      }
    } finally {
      bioInFlight.current = false;
      if (mountedRef.current) {
        setBioBusy(false);
      }
    }
  }

  const lockoutMessage = bioLockout.active
    ? t.lock.biometricLockout(bioLockout.remainingSeconds)
    : "";
  const expired = invalidated.closeCode !== 4409;
  const title = expired ? copy.expiredTitle : copy.title;
  const body = expired ? copy.expiredBody : copy.body;
  const buttonLabel = reloginBusy
    ? copy.busy
    : rateLimitWaiting
      ? t.chats.rateLimitRetry(rateLimitLeft)
      : reloginError !== ""
        ? copy.retry
        : copy.relogin;

  return (
    <div className="ended-screen" aria-labelledby="keel-session-ended-title">
      <div className="ended-brand">
        <span className="brand-mark">K</span>
        <strong>{t.brand}</strong>
      </div>
      <div className="ended-head">
        <h1 id="keel-session-ended-title">{title}</h1>
        <p className="ended-body">{body}</p>
        <p className="ended-help">{copy.help}</p>
        {reloginBusy ? (
          <div
            className="ended-progress"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <span className="ended-spinner" aria-hidden="true" />
            <span>{copy.reloginProgress}</span>
          </div>
        ) : null}
        {invalidated.reason === "again" ? (
          <p className="ended-again" role="status">
            {copy.again}
          </p>
        ) : null}
        {reloginError !== "" ? (
          <div className="ended-error" role="alert">
            {reloginError === "rateLimited" ? (
              <>
                <strong>{t.chats.rateLimitTitle}</strong>
                <p>
                  {rateLimitWaiting
                    ? t.chats.rateLimitWait(rateLimitLeft)
                    : t.chats.rateLimitBody}
                </p>
              </>
            ) : (
              <p>
                {reloginError === "offline" ? copy.offline : copy.failed}
              </p>
            )}
          </div>
        ) : null}
      </div>
      <div className="ended-actions">
        <button
          className={`primary${reloginBusy ? " disabled" : ""}`}
          type="button"
          disabled={reloginBusy || rateLimitWaiting}
          aria-busy={reloginBusy || undefined}
          onClick={openRelogin}
        >
          {buttonLabel}
        </button>
      </div>

      {stage !== "gate" ? (
        <div
          className="dialog-wrap ended-dialog-wrap"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeModal();
            }
          }}
        >
          <div
            ref={dialogRef}
            className="dialog ended-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={
              stage === "confirm"
                ? "keel-session-ended-confirm-title"
                : "keel-session-ended-verify-title"
            }
            aria-describedby={
              stage === "confirm"
                ? "keel-session-ended-confirm-body"
                : "keel-session-ended-verify-body"
            }
            onClick={(event) => event.stopPropagation()}
          >
            {stage === "confirm" ? (
              <>
                <h2 id="keel-session-ended-confirm-title">
                  {copy.confirmTitle}
                </h2>
                <p id="keel-session-ended-confirm-body">{copy.confirmBody}</p>
                <p className="dialog-note">{copy.confirmVerifyNote}</p>
                <div className="dialog-actions">
                  <button
                    className="primary"
                    type="button"
                    onClick={openVerify}
                  >
                    {copy.confirm}
                  </button>
                  <button
                    className="secondary"
                    type="button"
                    onClick={closeModal}
                  >
                    {copy.cancel}
                  </button>
                </div>
              </>
            ) : (
              <>
                <h2 id="keel-session-ended-verify-title" tabIndex={-1}>
                  {copy.verifyTitle}
                </h2>
                <p id="keel-session-ended-verify-body">{copy.verifyBody}</p>
                {bioInvalid ? (
                  <p className="hint">{t.lock.bioInvalidated}</p>
                ) : null}
                <div className="ended-field">
                  <label htmlFor="keel-session-ended-password">
                    {t.lock.passwordLabel}
                  </label>
                  <PasswordInput
                    t={t}
                    ref={passwordInputRef}
                    id="keel-session-ended-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    autoComplete="off"
                    value={password}
                    placeholder={t.lock.passwordPlaceholder}
                    disabled={verifyBusy || bioBusy}
                    onChange={(event) => {
                      const next = event.target.value;
                      setPassword(next);
                      if (next !== "") {
                        consumeAutoAttempt();
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        void verifyPassword();
                      }
                    }}
                  />
                </div>
                {lockoutMessage ? (
                  <p className="lock-error" role="alert">
                    {lockoutMessage}
                  </p>
                ) : null}
                {verifyError ? (
                  <p className="lock-error" role="alert">
                    {verifyError}
                  </p>
                ) : null}
                <div className="dialog-actions">
                  <button
                    className={`primary${verifyBusy ? " disabled" : ""}`}
                    type="button"
                    disabled={verifyBusy || bioBusy || reloginBusy}
                    aria-busy={verifyBusy || undefined}
                    onClick={() => void verifyPassword()}
                  >
                    {copy.unlock}
                  </button>
                  {canBiometric ? (
                    <button
                      className={`secondary${
                        bioBusy || autoAttemptPending ? " disabled" : ""
                      }`}
                      type="button"
                      disabled={
                        verifyBusy ||
                        bioBusy ||
                        reloginBusy ||
                        autoAttemptPending ||
                        bioLockout.active
                      }
                      aria-busy={bioBusy || autoAttemptPending || undefined}
                      onClick={() => {
                        autoBiometricAttemptRef.current = null;
                        void verifyBiometric();
                      }}
                    >
                      {bioBusy || autoAttemptPending
                        ? t.lock.biometricPrompting
                        : t.lock.retryBiometrics}
                    </button>
                  ) : null}
                  <button
                    className="secondary"
                    type="button"
                    disabled={verifyBusy || bioBusy || reloginBusy}
                    onClick={closeModal}
                  >
                    {copy.cancel}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
