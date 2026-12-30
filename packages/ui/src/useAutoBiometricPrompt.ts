import { useCallback, useEffect, useRef, useState } from "react";

import type { AttemptStore } from "./biometricAttempts.ts";
import {
  AutoBiometricController,
  type AutoBiometricOutcome,
  type AutoBiometricPhase,
  type AutoBiometricSettleResult,
  type AutoBiometricSnapshot,
} from "./biometricAutoPrompt.ts";
import { usePlatform } from "./PlatformProvider.tsx";

export interface UseAutoBiometricPromptOptions {
  enabled: boolean;
  /** Changing the key starts a fresh automatic attempt (e.g. openVerify). */
  attemptKey: string;
  /** Optional persistent slot (soft lock only). */
  store?: AttemptStore;
  onPrompt: (attemptId: number) => void;
}

export interface AutoBiometricPromptHandle extends AutoBiometricSnapshot {
  settle(
    attemptId: number,
    outcome: AutoBiometricOutcome,
  ): AutoBiometricSettleResult;
  consume(): void;
}

export function useAutoBiometricPrompt({
  enabled,
  attemptKey,
  store,
  onPrompt,
}: UseAutoBiometricPromptOptions): AutoBiometricPromptHandle {
  const platform = usePlatform();
  const [, setVersion] = useState(0);
  const onPromptRef = useRef(onPrompt);
  onPromptRef.current = onPrompt;
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const storeRef = useRef(store);
  storeRef.current = store;
  const controllerRef = useRef<AutoBiometricController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new AutoBiometricController({
      isForeground: () => {
        if (platformRef.current.getAppState() !== "active") {
          return false;
        }
        return (
          typeof document === "undefined" ||
          document.visibilityState === "visible"
        );
      },
      scheduleCheck: (check) => {
        if (typeof requestAnimationFrame === "function") {
          const id = requestAnimationFrame(check);
          return () => cancelAnimationFrame(id);
        }
        const id = setTimeout(check, 0);
        return () => clearTimeout(id);
      },
      onPrompt: (attemptId) => onPromptRef.current(attemptId),
      onChange: () => setVersion((version) => version + 1),
      store: storeRef.current,
    });
  }
  const controller = controllerRef.current;
  useEffect(() => {
    controller.attach();
    const onVisibility = () => controller.refreshForeground();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    const stopApp = platform.subscribeAppState(() =>
      controller.refreshForeground(),
    );
    controller.refreshForeground();
    return () => {
      stopApp();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      controller.detach();
    };
  }, [controller, platform]);
  // enabled/attemptKey changes must not detach: an in-flight prompt has to
  // stay current (and settle normally or go stale) across transient policy
  // refresh, otherwise re-enabling could open a second system prompt.
  useEffect(() => {
    controller.configure(enabled, attemptKey);
    controller.refreshForeground();
  }, [controller, enabled, attemptKey]);
  const snapshot = controller.snapshot();
  const settle = useCallback(
    (attemptId: number, outcome: AutoBiometricOutcome) =>
      controller.settle(attemptId, outcome),
    [controller],
  );
  const consume = useCallback(() => controller.consume(), [controller]);
  return { ...snapshot, settle, consume };
}

export type { AutoBiometricOutcome, AutoBiometricPhase };
