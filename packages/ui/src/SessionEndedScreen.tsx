import { useEffect, useMemo, useRef, useState } from "react";

import type { CommandError, VaultStatus } from "@keel/contracts";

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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    stage === "verify" ? 'input[type="password"]' : undefined,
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
    if (verifyInFlight.current || reloginInFlight.current) {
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
      } else if (next.state === "uninitialized") {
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
    if (
      bioInFlight.current ||
      verifyInFlight.current ||
      reloginInFlight.current ||
      !canBiometric
    ) {
      return;
    }
    if (rateLimitRemaining(cooldownRef.current, Date.now()) > 0) {
      return;
    }
    const unlockBiometric = core.vaultUnlockBiometric;
    if (typeof unlockBiometric !== "function") {
      return;
    }
    const attemptEpoch = getSessionInvalidationEpoch();
    bioInFlight.current = true;
    setVerifyError("");
    setBioBusy(true);
    try {
      const next = await unlockBiometric.call(core);
      if (!mountedRef.current) {
        return;
      }
      if (next.state === "unlocked") {
        onVerified(next);
        setStage("gate");
        setVerifyError("");
        void beginRelogin(attemptEpoch);
      } else if (next.state === "uninitialized") {
        onUninitialized();
      } else {
        setVerifyError(t.lock.biometricFailed);
        focusPassword();
      }
    } catch (failure) {
      if (!mountedRef.current) {
        return;
      }
      const error = failure as CommandError | null;
      if (error?.code === "BIOMETRIC_KEY_INVALIDATED") {
        setBioSuppressed(true);
        setVerifyError(t.lock.biometricFailed);
      } else if (error?.code === "BIOMETRIC_LOCKOUT") {
        setVerifyError(
          t.lock.biometricLockout(
            Math.ceil((error.retryAfterMs ?? 30_000) / 1000),
          ),
        );
      } else {
        setVerifyError(t.lock.biometricFailed);
      }
      focusPassword();
    } finally {
      bioInFlight.current = false;
      if (mountedRef.current) {
        setBioBusy(false);
      }
    }
  }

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
                <h2 id="keel-session-ended-verify-title">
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
                    onChange={(event) => setPassword(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        void verifyPassword();
                      }
                    }}
                  />
                </div>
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
                      className={`secondary${bioBusy ? " disabled" : ""}`}
                      type="button"
                      disabled={verifyBusy || bioBusy || reloginBusy}
                      aria-busy={bioBusy || undefined}
                      onClick={() => void verifyBiometric()}
                    >
                      {copy.useBiometrics}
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
