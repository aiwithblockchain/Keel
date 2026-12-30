import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { CommandError, VaultLockReason, VaultStatus } from "@keel/contracts";

import lockedIcon1x from "../assets/locked-icon/locked-icon.png";
import lockedIcon2x from "../assets/locked-icon/locked-icon@2x.png";
import lockedIcon3x from "../assets/locked-icon/locked-icon@3x.png";

import {
  clearSoftLockAttempt,
  softLockAttemptStore,
} from "./biometricAttempts.ts";
import type { AutoBiometricOutcome } from "./biometricAutoPrompt.ts";
import type { Strings } from "./i18n.ts";
import { PasswordInput } from "./PasswordInput.tsx";
import { shouldActivateOnClick } from "./clickGuard.ts";
import {
  shouldUnlockOnPointerUp,
  startUnlockGesture,
  type UnlockGesture,
} from "./lockGesture.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { useAutoBiometricPrompt } from "./useAutoBiometricPrompt.ts";
import { useBiometricLockout } from "./useBiometricLockout.ts";
import { useSystemBarsSurface } from "./SystemBarsProvider.tsx";
import type { VaultCoreClient } from "./types.ts";

const LOCK_ICON = (
  <img
    className="lock-icon"
    src={lockedIcon1x}
    srcSet={`${lockedIcon1x} 1x, ${lockedIcon2x} 2x, ${lockedIcon3x} 3x`}
    width={55}
    height={92}
    alt=""
  />
);

export function LockScreen({
  core,
  t,
  mode,
  reason,
  bioInvalid,
  status,
  onUnlocked,
  onUsePassword,
  onResetToOnboarding,
  onLockRetried,
}: {
  core: VaultCoreClient;
  t: Strings;
  mode: "hard" | "soft" | "failed";
  reason: VaultLockReason;
  bioInvalid: boolean;
  status: VaultStatus | null;
  onUnlocked: () => void;
  onUsePassword: () => void;
  onResetToOnboarding: () => void;
  onLockRetried: () => void;
}) {
  const copy = t.lock;
  const platform = usePlatform();
  useSystemBarsSurface("lock");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [bioBusy, setBioBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(
    () => mode === "soft" && softLockAttemptStore.read() !== null,
  );
  const unlockGesture = useRef<UnlockGesture | null>(null);
  const lastUnlockPointerUp = useRef<number | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const activeOperationRef = useRef(0);
  const busyRef = useRef(false);
  const bioInFlightTokenRef = useRef(0);
  const pendingAutoAttemptRef = useRef<number | null>(null);
  const softFocusRef = useRef(false);
  const bioLockout = useBiometricLockout();
  // Only the soft lock offers biometrics; a hard lock stays password-only.
  const canBiometric =
    mode === "soft" &&
    !bioInvalid &&
    status?.biometricEnabled === true &&
    status.biometric === "available" &&
    status.strongBiometric &&
    !status.duressEnabled &&
    typeof core.vaultUnlockBiometric === "function";
  const softPasswordFallback =
    mode === "soft" && (showPassword || (status !== null && !canBiometric));

  const autoBiometric = useAutoBiometricPrompt({
    enabled:
      mode === "soft" &&
      canBiometric &&
      !softPasswordFallback &&
      !bioLockout.active,
    attemptKey: mode === "soft" ? "soft" : mode,
    store: softLockAttemptStore,
    onPrompt: (attemptId) => {
      pendingAutoAttemptRef.current = attemptId;
      unlockBiometric();
    },
  });
  const { consume: consumeAutoAttempt, settle: settleAutoAttempt } =
    autoBiometric;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeOperationRef.current += 1;
      bioInFlightTokenRef.current = 0;
    };
  }, []);

  // Keep the typed password out of memory/DOM while the app is backgrounded.
  // The error stays: a lock failure must still be explained on return.
  useEffect(() => {
    const clear = () => {
      setPassword("");
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        clear();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // The lock screen cannot be dismissed with the system back button.
  useEffect(() => platform.subscribeBackButton(() => true), [platform]);

  // No biometric offer: go straight to the local password form and keep it
  // recorded so a remount does not suddenly start a biometric attempt.
  useEffect(() => {
    if (mode !== "soft" || status === null || canBiometric) {
      return;
    }
    consumeAutoAttempt();
    setShowPassword(true);
  }, [mode, status, canBiometric, consumeAutoAttempt]);

  // An active lockout from an earlier screen must not fire another prompt:
  // show the password form with the retry button countdown disabled.
  useEffect(() => {
    if (mode !== "soft" || !bioLockout.active) {
      return;
    }
    consumeAutoAttempt();
    setShowPassword(true);
  }, [mode, bioLockout.active, consumeAutoAttempt]);

  // Hard/failed locks never offer biometrics; drop any soft-lock attempt state
  // and invalidate an in-flight soft biometric result.
  useEffect(() => {
    if (mode === "soft") {
      return;
    }
    consumeAutoAttempt();
    clearSoftLockAttempt();
    activeOperationRef.current += 1;
    bioInFlightTokenRef.current = 0;
    busyRef.current = false;
    setBusy(false);
    setBioBusy(false);
  }, [mode, consumeAutoAttempt]);

  useEffect(() => {
    if (mode !== "soft" || !softPasswordFallback || softFocusRef.current) {
      return;
    }
    softFocusRef.current = true;
    focusPassword();
  }, [mode, softPasswordFallback]);

  function focusPassword() {
    const focus = () => passwordInputRef.current?.focus();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(focus);
    } else {
      focus();
    }
  }

  function interactionBusy() {
    return busyRef.current || bioInFlightTokenRef.current !== 0;
  }

  function unlock() {
    if (interactionBusy() || busy || bioBusy) {
      return;
    }
    if (!password) {
      setError(copy.emptyPassword);
      return;
    }
    setError("");
    busyRef.current = true;
    setBusy(true);
    const token = ++activeOperationRef.current;
    core
      .vaultUnlock(password)
      .then((status) => {
        setPassword("");
        if (
          !mountedRef.current ||
          activeOperationRef.current !== token
        ) {
          return;
        }
        if (status.state === "unlocked") {
          clearSoftLockAttempt();
          onUnlocked();
        } else {
          setError(copy.failed);
        }
      })
      .catch((failure: CommandError) => {
        setPassword("");
        if (
          !mountedRef.current ||
          activeOperationRef.current !== token
        ) {
          return;
        }
        if (failure?.code !== "AUTH_FAILED") {
          setError(copy.failed);
          return;
        }
        // A duress unlock wipes the vault and reports the same AUTH_FAILED as
        // a wrong password. Read the vault state before showing anything so
        // the wiped vault goes straight to onboarding without flashing the
        // wrong-password error; a real wrong password still explains itself.
        // busy stays set until the read settles so a retry cannot overlap.
        return core
          .vaultStatus()
          .then((status) => {
            if (
              !mountedRef.current ||
              activeOperationRef.current !== token
            ) {
              return;
            }
            if (status.state === "uninitialized") {
              clearSoftLockAttempt();
              onResetToOnboarding();
            } else {
              setError(copy.wrongPassword);
            }
          })
          .catch(() => {
            if (
              !mountedRef.current ||
              activeOperationRef.current !== token
            ) {
              return;
            }
            // Fail closed: an unreadable status never proves a wipe.
            setError(copy.wrongPassword);
          });
      })
      .finally(() => {
        if (activeOperationRef.current === token) {
          busyRef.current = false;
          if (mountedRef.current) {
            setBusy(false);
          }
        }
      });
  }

  function unlockBiometric() {
    const autoAttemptId = pendingAutoAttemptRef.current;
    pendingAutoAttemptRef.current = null;
    if (
      interactionBusy() ||
      !canBiometric ||
      bioLockout.active ||
      !core.vaultUnlockBiometric
    ) {
      if (autoAttemptId !== null) {
        settleAutoAttempt(autoAttemptId, "failed");
      }
      return;
    }
    const runUnlock = core.vaultUnlockBiometric.bind(core);
    const token = ++activeOperationRef.current;
    bioInFlightTokenRef.current = token;
    setError("");
    setBioBusy(true);
    runUnlock()
      .then((next) => {
        const outcome: AutoBiometricOutcome =
          next.state === "unlocked"
            ? "unlocked"
            : next.state === "uninitialized"
              ? "uninitialized"
              : "failed";
        const decision =
          autoAttemptId !== null
            ? settleAutoAttempt(autoAttemptId, outcome)
            : "consumed";
        if (
          !mountedRef.current ||
          activeOperationRef.current !== token ||
          decision === "stale"
        ) {
          return;
        }
        if (next.state === "unlocked") {
          clearSoftLockAttempt();
          onUnlocked();
          return;
        }
        if (next.state === "uninitialized") {
          clearSoftLockAttempt();
          onResetToOnboarding();
          return;
        }
        setError(copy.biometricFailed);
        setShowPassword(true);
        focusPassword();
      })
      .catch((failure: CommandError) => {
        const code = failure?.code;
        const outcome: AutoBiometricOutcome =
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
        if (
          !mountedRef.current ||
          activeOperationRef.current !== token ||
          decision === "stale"
        ) {
          return;
        }
        if (code === "BIOMETRIC_CANCELLED") {
          if (decision === "retryable") {
            // Left the foreground mid-prompt (systemCancel/appCancel): do not
            // consume the automatic opportunity; prompt again on return.
            return;
          }
          setError("");
          setShowPassword(true);
          focusPassword();
          return;
        }
        if (code === "BIOMETRIC_KEY_INVALIDATED") {
          // The shell discarded the dead wrap. Never treat this as an
          // unlock: hide the biometric offer and continue on the password
          // screen, where the bio-invalidated event also explains the reset.
          setError(copy.biometricFailed);
          onUsePassword();
          return;
        }
        if (code === "BIOMETRIC_LOCKOUT") {
          bioLockout.start(failure?.retryAfterMs ?? 30_000);
          setError("");
          setShowPassword(true);
          focusPassword();
          return;
        }
        setError(copy.biometricFailed);
        setShowPassword(true);
        focusPassword();
      })
      .finally(() => {
        if (bioInFlightTokenRef.current === token) {
          bioInFlightTokenRef.current = 0;
          if (mountedRef.current) {
            setBioBusy(false);
          }
        }
      });
  }

  function usePasswordFallback() {
    consumeAutoAttempt();
    pendingAutoAttemptRef.current = null;
    activeOperationRef.current += 1;
    bioInFlightTokenRef.current = 0;
    setBioBusy(false);
    setError("");
    setShowPassword(true);
  }

  function retryLock() {
    if (busy) {
      return;
    }
    setError("");
    setBusy(true);
    core
      .vaultLock("manual")
      .then(() => {
        if (mountedRef.current) {
          onLockRetried();
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          setError(copy.failed);
        }
      })
      .finally(() => {
        if (mountedRef.current) {
          setBusy(false);
        }
      });
  }

  // Keep the password field focused: cancelling pointerdown stops the button
  // from taking focus and closing the keyboard under the finger. The iOS shell
  // (build 43dff04f, 2026-12-13) was measured to drop the click that follows
  // such a cancelled pointerdown, so the unlock fires from pointerup; click
  // stays as the keyboard/VoiceOver fallback. The button's rect is captured at
  // pointerdown: if the keyboard still closes during the first tap and shifts
  // the page, a stationary finger's pointerup must still match the press rect
  // (SEC-04).
  function onUnlockPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (interactionBusy()) {
      return;
    }
    event.preventDefault();
    unlockGesture.current = startUnlockGesture(
      event.pointerId,
      event.currentTarget.getBoundingClientRect(),
    );
  }

  function onUnlockPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    if (interactionBusy()) {
      unlockGesture.current = null;
      return;
    }
    // One gesture, one activation: the record is consumed either way.
    const gesture = unlockGesture.current;
    unlockGesture.current = null;
    if (
      !gesture ||
      !shouldUnlockOnPointerUp(
        gesture,
        event.pointerId,
        event.clientX,
        event.clientY,
      )
    ) {
      return;
    }
    lastUnlockPointerUp.current = performance.now();
    unlock();
  }

  function clearUnlockGesture() {
    unlockGesture.current = null;
  }

  function onUnlockClick() {
    if (interactionBusy()) {
      return;
    }
    if (
      !shouldActivateOnClick(lastUnlockPointerUp.current, performance.now())
    ) {
      return;
    }
    unlock();
  }

  const lockoutMessage = bioLockout.active
    ? copy.biometricLockout(bioLockout.remainingSeconds)
    : "";
  const passwordField = (
    <div className="field">
      <label className="sr-only" htmlFor="keel-lock-password">
        {copy.passwordLabel}
      </label>
      <PasswordInput
        t={t}
        ref={passwordInputRef}
        id="keel-lock-password"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        value={password}
        placeholder={copy.passwordPlaceholder}
        autoComplete="off"
        disabled={busy || bioBusy}
        onChange={(event) => setPassword(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            unlock();
          }
        }}
      />
    </div>
  );
  const unlockButton = (
    <button
      className={`primary${busy || bioBusy ? " disabled" : ""}`}
      type="button"
      disabled={busy || bioBusy}
      onPointerDown={onUnlockPointerDown}
      onPointerUp={onUnlockPointerUp}
      onPointerCancel={clearUnlockGesture}
      onClick={onUnlockClick}
    >
      {busy ? copy.unlocking : copy.unlock}
    </button>
  );

  return (
    <div className="lock-screen">
      {mode === "failed" ? (
        <>
          <div className="lock-top">
            {LOCK_ICON}
            <div className="lock-head">
              <h1>{copy.lockFailedTitle}</h1>
              <p className="lede">{copy.lockFailedLede}</p>
            </div>
          </div>
          <div className="lock-main">
            {error ? <p className="lock-error">{error}</p> : null}
            <button
              className={`primary${busy ? " disabled" : ""}`}
              type="button"
              disabled={busy}
              onClick={retryLock}
            >
              {t.retry}
            </button>
          </div>
        </>
      ) : mode === "soft" ? (
        <>
          <div className="lock-top">
            {LOCK_ICON}
            <div className="lock-head">
              <h1>{copy.title}</h1>
              <p className="lede">
                {softPasswordFallback
                  ? copy.defaultLede
                  : status === null || canBiometric
                    ? copy.softLede
                    : copy.softUnavailable}
              </p>
              {softPasswordFallback && bioInvalid ? (
                <p className="lede bio-note">{copy.bioInvalidated}</p>
              ) : null}
            </div>
          </div>
          <div className={`lock-main${softPasswordFallback ? "" : " soft"}`}>
            {softPasswordFallback ? (
              <>
                {passwordField}
                {lockoutMessage ? (
                  <p className="lock-error">{lockoutMessage}</p>
                ) : null}
                {error ? <p className="lock-error">{error}</p> : null}
                {unlockButton}
                {canBiometric ? (
                  <button
                    className={`secondary${
                      bioBusy || bioLockout.active ? " disabled" : ""
                    }`}
                    type="button"
                    disabled={busy || bioBusy || bioLockout.active}
                    aria-busy={bioBusy || undefined}
                    onClick={() => {
                      pendingAutoAttemptRef.current = null;
                      unlockBiometric();
                    }}
                  >
                    {bioBusy
                      ? copy.biometricPrompting
                      : copy.retryBiometrics}
                  </button>
                ) : null}
              </>
            ) : (
              <>
                <button
                  className="primary disabled"
                  type="button"
                  disabled
                  aria-busy={true}
                >
                  {copy.biometricPrompting}
                </button>
                {error ? <p className="lock-error">{error}</p> : null}
                <button
                  className="ghost"
                  type="button"
                  onClick={usePasswordFallback}
                >
                  {copy.usePassword}
                </button>
              </>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="lock-top">
            {LOCK_ICON}
            <div className="lock-head">
              <h1>{copy.title}</h1>
              <p className="lede">
                {reason === "timeout" ? copy.timeoutLede : copy.defaultLede}
              </p>
              {bioInvalid ? (
                <p className="lede bio-note">{copy.bioInvalidated}</p>
              ) : null}
            </div>
          </div>
          <div className="lock-main">
            {passwordField}
            {error ? <p className="lock-error">{error}</p> : null}
            {unlockButton}
          </div>
        </>
      )}
    </div>
  );
}
