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

import type { Strings } from "./i18n.ts";
import { PasswordInput } from "./PasswordInput.tsx";
import { shouldActivateOnClick } from "./clickGuard.ts";
import {
  shouldUnlockOnPointerUp,
  startUnlockGesture,
  type UnlockGesture,
} from "./lockGesture.ts";
import { usePlatform } from "./PlatformProvider.tsx";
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
  const unlockGesture = useRef<UnlockGesture | null>(null);
  const lastUnlockPointerUp = useRef<number | null>(null);
  // Only the soft lock offers biometrics; a hard lock stays password-only.
  const canBiometric =
    mode === "soft" &&
    !bioInvalid &&
    status?.biometricEnabled === true &&
    status.biometric === "available" &&
    status.strongBiometric &&
    !status.duressEnabled &&
    typeof core.vaultUnlockBiometric === "function";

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

  function unlock() {
    if (busy) {
      return;
    }
    if (!password) {
      setError(copy.emptyPassword);
      return;
    }
    setError("");
    setBusy(true);
    core
      .vaultUnlock(password)
      .then((status) => {
        setPassword("");
        if (status.state === "unlocked") {
          onUnlocked();
        } else {
          setError(copy.failed);
        }
      })
      .catch((failure: CommandError) => {
        setPassword("");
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
            if (status.state === "uninitialized") {
              onResetToOnboarding();
            } else {
              setError(copy.wrongPassword);
            }
          })
          .catch(() => {
            // Fail closed: an unreadable status never proves a wipe.
            setError(copy.wrongPassword);
          });
      })
      .finally(() => {
        setBusy(false);
      });
  }

  function unlockBiometric() {
    if (bioBusy || !core.vaultUnlockBiometric) {
      return;
    }
    setError("");
    setBioBusy(true);
    core
      .vaultUnlockBiometric()
      .then((next) => {
        if (next.state === "unlocked") {
          onUnlocked();
        } else {
          setError(copy.biometricFailed);
        }
      })
      .catch((failure: CommandError) => {
        if (failure?.code === "BIOMETRIC_KEY_INVALIDATED") {
          // The shell discarded the dead wrap. Never treat this as an
          // unlock: hide the biometric offer and continue on the password
          // screen, where the bio-invalidated event also explains the reset.
          setError(copy.biometricFailed);
          onUsePassword();
          return;
        }
        if (failure?.code === "BIOMETRIC_LOCKOUT") {
          setError(
            copy.biometricLockout(
              Math.ceil((failure.retryAfterMs ?? 30_000) / 1000),
            ),
          );
        } else {
          setError(copy.biometricFailed);
        }
      })
      .finally(() => {
        setBioBusy(false);
      });
  }

  function retryLock() {
    if (busy) {
      return;
    }
    setError("");
    setBusy(true);
    core
      .vaultLock("manual")
      .then(() => onLockRetried())
      .catch(() => setError(copy.failed))
      .finally(() => setBusy(false));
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
    if (busy) {
      return;
    }
    event.preventDefault();
    unlockGesture.current = startUnlockGesture(
      event.pointerId,
      event.currentTarget.getBoundingClientRect(),
    );
  }

  function onUnlockPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    if (busy) {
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
    if (busy) {
      return;
    }
    if (
      !shouldActivateOnClick(lastUnlockPointerUp.current, performance.now())
    ) {
      return;
    }
    unlock();
  }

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
                {canBiometric ? copy.softLede : copy.softUnavailable}
              </p>
            </div>
          </div>
          <div className="lock-main soft">
            {canBiometric ? (
              <button
                className={`primary${bioBusy ? " disabled" : ""}`}
                type="button"
                disabled={bioBusy}
                onClick={unlockBiometric}
              >
                {copy.useBiometrics}
              </button>
            ) : null}
            {error ? <p className="lock-error">{error}</p> : null}
            <button className="ghost" type="button" onClick={onUsePassword}>
              {copy.usePassword}
            </button>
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
            <div className="field">
              <label className="sr-only" htmlFor="keel-lock-password">
                {copy.passwordLabel}
              </label>
              <PasswordInput
                t={t}
                id="keel-lock-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={password}
                placeholder={copy.passwordPlaceholder}
                autoComplete="off"
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    unlock();
                  }
                }}
              />
            </div>
            {error ? <p className="lock-error">{error}</p> : null}
            <button
              className={`primary${busy ? " disabled" : ""}`}
              type="button"
              disabled={busy}
              onPointerDown={onUnlockPointerDown}
              onPointerUp={onUnlockPointerUp}
              onPointerCancel={clearUnlockGesture}
              onClick={onUnlockClick}
            >
              {busy ? copy.unlocking : copy.unlock}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
