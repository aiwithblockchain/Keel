import { useEffect, useState } from "react";

import {
  readBiometricLockoutUntil,
  writeBiometricLockoutUntil,
} from "./biometricAttempts.ts";

export interface BiometricLockoutState {
  active: boolean;
  remainingSeconds: number;
  start(retryAfterMs: number): void;
  clear(): void;
}

/**
 * Shared BIOMETRIC_LOCKOUT countdown (Android). iOS maps BiometryLockout to
 * BIOMETRIC_UNAVAILABLE, so it never enters this countdown. The deadline is
 * persisted so a remount/WebView reload does not reset the remaining time.
 */
export function useBiometricLockout(): BiometricLockoutState {
  const [until, setUntil] = useState<number | null>(() =>
    readBiometricLockoutUntil(),
  );
  const [clock, setClock] = useState<number>(() => Date.now());

  useEffect(() => {
    if (until === null) {
      return;
    }
    const tick = () => {
      const now = Date.now();
      if (now >= until) {
        writeBiometricLockoutUntil(null);
        setUntil(null);
      }
      setClock(now);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [until]);

  const remainingMs = until === null ? 0 : Math.max(0, until - clock);
  const remainingSeconds = Math.ceil(remainingMs / 1000);

  return {
    active: remainingMs > 0,
    remainingSeconds,
    start(retryAfterMs: number) {
      const safeMs =
        Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : 30_000;
      const next = Date.now() + safeMs;
      writeBiometricLockoutUntil(next);
      setClock(Date.now());
      setUntil(next);
    },
    clear() {
      writeBiometricLockoutUntil(null);
      setUntil(null);
    },
  };
}
