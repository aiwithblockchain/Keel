import { useEffect, useMemo, useState } from "react";

import type { VaultLockReason, VaultState } from "@keel/contracts";

import { useCore } from "./CoreProvider.tsx";
import { HomeScreen } from "./HomeScreen.tsx";
import { LockScreen } from "./LockScreen.tsx";
import { Onboarding } from "./Onboarding.tsx";
import { usePlatform } from "./PlatformProvider.tsx";
import { STRINGS, resolveLocale } from "./i18n.ts";
import "./styles.css";

type Boot = "loading" | "ready" | "failed";

type Lock = {
  mode: "hard" | "soft" | "failed";
  reason: VaultLockReason;
};

export interface KeelAppProps {
  appVersion?: string;
  /** OS locale from the shell; falls back to navigator.language. */
  locale?: string;
}

export function KeelApp({ appVersion = "0.0.0", locale }: KeelAppProps) {
  const core = useCore();
  const platform = usePlatform();
  const osLocale =
    locale ??
    (typeof navigator !== "undefined" && navigator.language
      ? navigator.language
      : "en");
  const resolvedLocale = resolveLocale(osLocale);
  const t = useMemo(() => STRINGS[resolvedLocale], [resolvedLocale]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = resolvedLocale;
    }
  }, [resolvedLocale]);

  const [boot, setBoot] = useState<Boot>("loading");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [vault, setVault] = useState<VaultState>("locked");
  const [lock, setLock] = useState<Lock | null>(null);
  const [bioInvalid, setBioInvalid] = useState(false);

  useEffect(() => {
    let cancelled = false;
    core
      .coreInit({ locale: osLocale, appVersion })
      .then((response) => {
        if (cancelled) {
          return;
        }
        setVault(response.vault.state);
        setLock(null);
        setBoot("ready");
      })
      .catch(() => {
        if (!cancelled) {
          setBoot("failed");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [core, osLocale, appVersion, bootAttempt]);

  // Swallow the system back press while booting. After an activity recreate the
  // WebView reloads before the lock screen mounts, and back during that window
  // would close the app; once boot settles, the screen's own handler takes it.
  useEffect(() => {
    if (boot !== "loading") {
      return;
    }
    return platform.subscribeBackButton(() => true);
  }, [boot, platform]);

  // Reconcile after returning to the foreground: a dropped app-locked event
  // must not leave the unlocked UI visible. The core applies the hard lock on
  // resume, so re-check once the resume handler has had time to run.
  useEffect(() => {
    let active = true;
    const check = () => {
      if (!active) {
        return;
      }
      core
        .vaultStatus()
        .then((status) => {
          if (!active) {
            return;
          }
          if (status.state === "uninitialized") {
            setVault("uninitialized");
            setLock(null);
          } else if (status.state === "locked") {
            setVault("locked");
            // Upgrade a soft lock to hard once the core reports locked.
            setLock((current) =>
              current?.mode === "hard"
                ? current
                : { mode: "hard", reason: current?.reason ?? "background" },
            );
          }
        })
        .catch(() => undefined);
    };
    const stop = platform.subscribeAppState((state) => {
      if (state !== "active") {
        return;
      }
      check();
      window.setTimeout(check, 1500);
    });
    return () => {
      active = false;
      stop();
    };
  }, [core, platform]);

  useEffect(() => {
    const stops = [
      core.subscribeUiEvent("app-locked", (payload) => {
        setVault("locked");
        setLock({ mode: "hard", reason: payload.reason });
      }),
      core.subscribeUiEvent("soft-locked", () => {
        setLock({ mode: "soft", reason: "background" });
      }),
      core.subscribeUiEvent("bio-invalidated", () => {
        setBioInvalid(true);
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [core]);

  if (boot === "failed") {
    return (
      <div className="keel-app">
        <div className="page">
          <div className="content">
            <p className="hint">{t.onboarding.startupFailed}</p>
            <div className="divider" />
            <button
              className="primary"
              type="button"
              onClick={() => {
                setBoot("loading");
                setBootAttempt((attempt) => attempt + 1);
              }}
            >
              {t.retry}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (boot === "loading") {
    return (
      <div className="keel-app">
        <div className="page">
          <div className="content" />
        </div>
      </div>
    );
  }

  const locked = lock !== null || vault === "locked";

  return (
    <div className="keel-app">
      {locked ? (
        <LockScreen
          core={core}
          t={t}
          mode={lock?.mode ?? "hard"}
          reason={lock?.reason ?? "manual"}
          bioInvalid={bioInvalid}
          onUsePassword={() =>
            setLock({ mode: "hard", reason: lock?.reason ?? "background" })
          }
          onUnlocked={() => {
            setVault("unlocked");
            setLock(null);
          }}
          onResetToOnboarding={() => {
            setVault("uninitialized");
            setLock(null);
            setBioInvalid(false);
          }}
          onLockRetried={() =>
            setLock({ mode: "hard", reason: lock?.reason ?? "manual" })
          }
        />
      ) : vault === "uninitialized" ? (
        <Onboarding
          core={core}
          t={t}
          onComplete={() => {
            setVault("unlocked");
            setLock(null);
          }}
        />
      ) : (
        <HomeScreen
          core={core}
          t={t}
          onLocked={(reason, failed) => {
            setVault("locked");
            setLock(
              failed
                ? { mode: "failed", reason }
                : { mode: "hard", reason },
            );
          }}
        />
      )}
    </div>
  );
}
