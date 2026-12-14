import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { TermsStatus, VaultStatus } from "@keel/contracts";
import { AccountDeletionPage } from "./AccountDeletionPage.tsx";
import { AppTabs } from "./AppTabs.tsx";
import {
  connectionBanner,
  createConnectionMonitor,
  networkProbeFor,
  type ConnectionView,
} from "./connection.ts";
import { useCore } from "./CoreProvider.tsx";
import { LockScreen } from "./LockScreen.tsx";
import { NetworkUnreachableDialog } from "./NetworkUnreachableDialog.tsx";
import { Onboarding } from "./Onboarding.tsx";
import { TermsGate } from "./TermsGate.tsx";
import { termsGateVisible } from "./terms.ts";
import { createHomeNetworkGate, isNetworkGateHomeVisible, isNetworkGateUnlocked } from "./networkGate.ts";
import {
  createNetworkPermission,
  notifyNetworkReady,
  registerNetworkPermission,
  subscribeNetworkFailure,
} from "./networkPermission.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { STRINGS, resolveLocale } from "./i18n.ts";
import { dismissKeyboardOnBackgroundTap } from "./keyboardDismiss.ts";
import { syncCursor } from "./syncState.ts";
import {
  clearSessionView,
  refreshSessionView,
  useSessionView,
} from "./sessionState.ts";
import {
  abortOutbox,
  beginOutboxSoftLock,
  discardOutbox,
  finishOutboxUnlock,
  resumeOutbox,
} from "./sharedQueue.ts";
import type { VaultCoreClient } from "./types.ts";
import { useIncrementalSync } from "./useIncrementalSync.ts";
import { initialVaultUiState, reduceVaultUi } from "./vaultUiState.ts";
import { useVisualViewportLayout } from "./viewport.ts";
import "./styles.css";

type Boot = "loading" | "ready" | "failed";

/**
 * The shell decides the resume lock on a blocking worker, so a status read
 * fired the instant we become visible can still see the vault as unlocked.
 * Wait once after resume, then read; never poll.
 */
const RESUME_STATUS_DELAY_MS = 1500;

/**
 * Upper bound on waiting for the async event bridge. Boot must proceed even if
 * the shell never reports readiness.
 */
const UI_EVENTS_READY_TIMEOUT_MS = 1000;

async function waitForUiEvents(client: VaultCoreClient): Promise<void> {
  const ready = client.whenUiEventsReady?.();
  if (!ready) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      // A failed bridge registration must not block init.
      ready.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, UI_EVENTS_READY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  if (timedOut) {
    // Boot continues; this only flags a possible lost init-time event replay.
    console.warn(
      `[keel] UI event bridge not ready after ${UI_EVENTS_READY_TIMEOUT_MS}ms; continuing boot, events emitted during core_init may be lost`,
    );
  }
}

export interface KeelAppProps {
  appVersion?: string;
  /** OS locale from the shell; falls back to navigator.language. */
  locale?: string;
}

export function KeelApp({ appVersion = "0.0.0", locale }: KeelAppProps) {
  const core = useCore();
  const platform = usePlatform();
  // Installation-level acceptance record; the gate lifts as soon as a write
  // lands, without waiting for a fresh read.
  const [termsRecord, setTermsRecord] = useState<TermsStatus | null>(null);
  // The gate's refusal exit mounts the existing deletion page in place of the
  // tabs; leaving it brings the gate back until the terms are accepted.
  const [termsDeleteOpen, setTermsDeleteOpen] = useState(false);
  const termsDeleteBackRef = useRef<(() => boolean) | null>(null);
  const osLocale =
    locale ??
    (typeof navigator !== "undefined" && navigator.language
      ? navigator.language
      : "en");
  const resolvedLocale = resolveLocale(osLocale);
  const t = useMemo(() => STRINGS[resolvedLocale], [resolvedLocale]);
  // The shell is fixed to the visual viewport so the keyboard cannot push the
  // tab bar off-screen or leave a gap under it.
  useVisualViewportLayout();

  // Tapping outside an editor puts the keyboard away on every screen; the iOS
  // shell also removes WebKit's input accessory view.
  useEffect(() => dismissKeyboardOnBackgroundTap(), []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = resolvedLocale;
    }
  }, [resolvedLocale]);

  const [boot, setBoot] = useState<Boot>("loading");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [vaultUi, dispatch] = useReducer(reduceVaultUi, initialVaultUiState);
  const [bioInvalid, setBioInvalid] = useState(false);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);

  // The gate opens on every Home visit; the core closes it on lock, so the UI
  // never disables it. Onboarding, the lock screen and core_init never call.
  const [networkFailed, setNetworkFailed] = useState(false);
  const networkGate = useMemo(() => {
    const enable = core.networkEnable;
    return createHomeNetworkGate(
      typeof enable === "function" ? () => enable.call(core) : undefined,
      (failure) => {
        console.warn(
          "[keel] network_enable failed; the network gate stays closed",
          failure,
        );
      },
      (status) =>
        setNetworkFailed((visible) =>
          status === "ready" ? false : status === "failed" ? true : visible,
        ),
    );
  }, [core]);

  // The neutral "can't connect" machine. Its probe decides only how a failed
  // network need is presented; login results, error codes and the outbox keep
  // their own paths. iOS exposes a restricted snapshot as an internal hint;
  // Android has none, so a failed probe is a plain unreachable.
  const networkPermission = useMemo(
    () =>
      createNetworkPermission({
        probe: async () => {
          const probe = core.networkProbe;
          if (typeof probe !== "function") {
            return null;
          }
          try {
            return (await probe.call(core)).reachable;
          } catch {
            // A command error is "no conclusion", not "unreachable".
            return null;
          }
        },
        readRestricted: async () => {
          try {
            const state = await platform.getPermission("cellularData");
            if (!state.supported) {
              return null;
            }
            if (state.status === "restricted" || state.status === "denied") {
              return true;
            }
            return state.status === "granted" ? false : null;
          } catch {
            return null;
          }
        },
        onReady: notifyNetworkReady,
      }),
    [core, platform],
  );
  const networkPermissionView = useSyncExternalStore(
    networkPermission.subscribe,
    networkPermission.getView,
    networkPermission.getView,
  );

  // A screen that sees a real NETWORK failure lets the machine re-judge once;
  // the screen keeps presenting its own error code.
  // Screens reach this instance through the module helpers (retry, ready).
  useEffect(() => {
    registerNetworkPermission(networkPermission);
    return () => {
      registerNetworkPermission(null);
    };
  }, [networkPermission]);

  useEffect(
    () =>
      subscribeNetworkFailure(() => {
        void networkPermission.noteNetworkFailure();
      }),
    [networkPermission],
  );

  // Live-connection banner (1C). The kernel's `ws-status` event is the
  // authoritative signal and the snapshot seeds a cold start; the shared
  // probe is the same one the outbox Retry uses, so nothing stacks requests.
  // The UI never schedules its own probes: the stream's recovery is the
  // kernel's job, and a user tap is the only UI-side trigger.
  const networkProbe = useMemo(() => networkProbeFor(core), [core]);
  const connectionMonitor = useMemo(
    () =>
      createConnectionMonitor({
        probe: networkProbe,
        subscribeWs: (handler) => core.subscribeUiEvent("ws-status", handler),
        readSnapshot: async () => {
          try {
            return (await core.sessionStatus()).connection;
          } catch {
            return undefined;
          }
        },
        onConnected: () => resumeOutbox("network"),
        onProbeOnline: () => resumeOutbox("network"),
      }),
    [core, networkProbe],
  );
  const connectionView: ConnectionView = useSyncExternalStore(
    connectionMonitor.subscribe,
    connectionMonitor.getView,
    connectionMonitor.getView,
  );
  // The banner speaks for a signed-in session only; a logged-out shell has no
  // relay link to report on.
  const sessionView = useSessionView();
  const [pageVisible, setPageVisible] = useState(true);

  // A screen that saw a real NETWORK failure also marks the connection view
  // offline; the banner and the permission dialog stay separate judgments.
  useEffect(
    () =>
      subscribeNetworkFailure(() => {
        connectionMonitor.noteNetworkFailure();
      }),
    [connectionMonitor],
  );

  // A successful enable (including re-enabling from Settings) makes the dead
  // wrap's marker obsolete. Clearing it here also restores the soft-lock
  // biometric button; the onboarding reset path only covers a fresh flow.
  const applyVaultStatus = useCallback((status: VaultStatus) => {
    setVaultStatus(status);
    if (status.biometricEnabled) {
      setBioInvalid(false);
    }
  }, []);

  // Merge every status-read trigger into one in-flight read (plus at most one
  // rerun for a signal that arrives while it is running).
  const reconcileRef = useRef<{
    promise: Promise<void>;
    rerun: boolean;
  } | null>(null);
  const reconcile = useCallback((): Promise<void> => {
    const running = reconcileRef.current;
    if (running) {
      running.rerun = true;
      return running.promise;
    }
    const entry: { promise: Promise<void>; rerun: boolean } = {
      promise: Promise.resolve(),
      rerun: false,
    };
    entry.promise = (async () => {
      do {
        entry.rerun = false;
        try {
          const status = await core.vaultStatus();
          applyVaultStatus(status);
          dispatch({ type: "status", state: status.state });
        } catch {
          // Keep the last known state; the next resume retries.
        }
      } while (entry.rerun);
      reconcileRef.current = null;
    })();
    reconcileRef.current = entry;
    return entry.promise;
  }, [core, applyVaultStatus]);

  // Register listeners before core_init: the core replays lock events during
  // init, and a replay emitted before the async bridge attaches was dropped.
  useEffect(() => {
    const stops = [
      core.subscribeUiEvent("app-locked", (payload) => {
        // Lock now so the UI cannot flash unlocked, then reconcile with the
        // authoritative status (which may carry a different reason/timeout).
        // Unmounting the tab shell resets every tab stack on lock.
        syncCursor.clear();
        abortOutbox("lock");
        // A hard lock hides the vault; its address must not linger in the
        // shared session view (soft locks keep it).
        clearSessionView();
        // The lock closes any "can't connect" dialog and forgets the current
        // judgment; the once-per-process prompt stays spent.
        networkPermission.reset();
        dispatch({ type: "app-locked", reason: payload.reason });
        void reconcile();
      }),
      core.subscribeUiEvent("soft-locked", () => {
        syncCursor.clear();
        // A soft lock keeps the network open (in-flight sends finish); new
        // sends wait until the same account unlocks. The capture is awaited
        // by the unlock path, so an early unlock cannot look like a mismatch.
        beginOutboxSoftLock(() =>
          core
            .sessionStatus()
            .then((session) => session.address ?? null)
            .catch(() => null),
        );
        dispatch({ type: "soft-locked" });
        void reconcile();
      }),
      core.subscribeUiEvent("session-updated", (payload) => {
        if (!payload.loggedIn) {
          abortOutbox("logout");
        }
      }),
      core.subscribeUiEvent("bio-invalidated", () => {
        setBioInvalid(true);
        void reconcile();
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [core, reconcile, networkPermission]);

  // Single source for the signed-in address: boot read, every session event
  // (its payload carries no address), and the unlock effect below. Pages only
  // subscribe to this store; they never hold their own copy.
  useEffect(() => {
    void refreshSessionView(core);
    return core.subscribeUiEvent("session-updated", () => {
      void refreshSessionView(core);
    });
  }, [core]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Let the bridge finish attaching so init-time event replays land.
      await waitForUiEvents(core);
      return core.coreInit({ locale: osLocale, appVersion });
    })()
      .then((response) => {
        if (cancelled) {
          return;
        }
        applyVaultStatus(response.vault);
        dispatch({ type: "status", state: response.vault.state });
        setBoot("ready");
        void refreshSessionView(core);
      })
      .catch(() => {
        if (!cancelled) {
          setBoot("failed");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [core, osLocale, appVersion, bootAttempt, applyVaultStatus]);

  const homeVisible = isNetworkGateHomeVisible({
    bootReady: boot === "ready",
    vaultState: vaultUi.vault,
    locked: vaultUi.lock !== null,
    screen: "home",
  });

  useEffect(() => {
    if (homeVisible) {
      void networkGate.enterHome();
    }
  }, [homeVisible, networkGate]);

  // A lock closes the gate, and unlocking can land on a chat page instead of
  // Home, so the unlock itself must reopen it: `network_enable` is the only
  // entry point. `explicit-unlock` and the resume status read both reduce to
  // this state, whatever page is mounted. The Home effect above still fires on
  // every Home visit; both share the gate's in-flight promise, so a duplicate
  // stays one call.
  const unlockedNow = isNetworkGateUnlocked({
    bootReady: boot === "ready",
    vaultState: vaultUi.vault,
    locked: vaultUi.lock !== null,
  });

  // Incremental inbound sync runs whenever the vault is unlocked; screens
  // refetch through the list commands when the returned tick advances.
  const syncTick = useIncrementalSync(core, platform, unlockedNow);

  useEffect(() => {
    if (unlockedNow) {
      void networkGate.enterHome();
      void refreshSessionView(core);
      // Trigger ① runs beside the first login, never before or instead of it.
      void networkPermission.start();
    }
  }, [unlockedNow, networkGate, core, networkPermission]);

  // The terms record is installation-level: one read after boot is enough for
  // the unlock gate, and accepting refreshes it in place.
  useEffect(() => {
    if (boot !== "ready") {
      return undefined;
    }
    let active = true;
    void core
      .termsStatus()
      .then((record) => {
        if (active) {
          setTermsRecord(record);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [boot, core]);

  // While the gate's deletion page is up, the system back returns to the gate;
  // the page consumes confirm/progress presses through its backRef first.
  useEffect(() => {
    if (!termsDeleteOpen) {
      return undefined;
    }
    return platform.subscribeBackButton(() => {
      if (termsDeleteBackRef.current?.()) {
        return true;
      }
      setTermsDeleteOpen(false);
      return true;
    });
  }, [platform, termsDeleteOpen]);

  // The monitor only runs for a live vault; a lock stops its timers and
  // forgets the view so the banner can never outlive the session.
  useEffect(() => {
    if (boot !== "ready" || !unlockedNow) {
      connectionMonitor.stop();
      return undefined;
    }
    connectionMonitor.start();
    return () => connectionMonitor.stop();
  }, [boot, unlockedNow, connectionMonitor]);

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
  // must not leave the unlocked UI visible. One delayed read per resume, not a
  // poll; a background/unmount cancels it.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clear = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const schedule = () => {
      const alreadyScheduled = timer !== null;
      clear();
      // Read immediately as well: if the core already finished the resume
      // lock, waiting would leave the unlocked UI visible for another 1.5s.
      // A second visibility listener must not double-read the same transition.
      if (!alreadyScheduled) {
        void reconcile();
      }
      timer = setTimeout(() => {
        timer = null;
        void reconcile();
      }, RESUME_STATUS_DELAY_MS);
    };
    const onVisibility = () => {
      if (typeof document === "undefined") {
        return;
      }
      const visible = document.visibilityState === "visible";
      setPageVisible(visible);
      if (visible) {
        // Re-read the kernel's connection snapshot only: a backgrounded
        // WebView can miss ws-status (a 4400 included). No probe, no timer.
        void connectionMonitor.noteForeground();
        schedule();
      } else {
        clear();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    const stop = platform.subscribeAppState((state) => {
      if (state === "active") {
        // Trigger ③: after returning from the system settings, a failed
        // judgment rechecks once, silently (no dialog).
        void networkPermission.onAppActive();
        void connectionMonitor.noteForeground();
        schedule();
      } else {
        clear();
      }
    });
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      stop();
      clear();
    };
  }, [platform, reconcile, networkPermission, connectionMonitor]);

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

  const vault = vaultUi.vault;
  const lock = vaultUi.lock;
  const locked = lock !== null || vault === "locked";
  const lockMode = lock?.kind ?? "hard";
  const lockReason =
    lock?.kind === "hard" || lock?.kind === "failed" ? lock.reason : "manual";
  // Gate between unlock and the app: only an existing record that is behind
  // the bundled version blocks; a missing record is the grandfathered path.
  const termsStale = termsRecord !== null && termsGateVisible(termsRecord);

  /**
   * Shared reset after the vault is erased (tabs path and the gate's exit).
   * The terms record is installation-level and survives, so it is re-read
   * rather than nulled — a null record would render no gate at all.
   */
  function resetAfterErase() {
    syncCursor.clear();
    discardOutbox();
    setTermsDeleteOpen(false);
    void core.termsStatus().then(setTermsRecord).catch(() => undefined);
    networkPermission.reset();
    setNetworkFailed(false);
    clearSessionView();
    dispatch({ type: "status", state: "uninitialized" });
    setBioInvalid(false);
  }

  return (
    <div className="keel-app">
      {homeVisible && networkFailed ? (
        <div className="network-notice" role="alert">
          <span>{t.home.networkFailed}</span>
          <button
            className="ghost"
            type="button"
            onClick={() => void networkGate.retry()}
          >
            {t.retry}
          </button>
        </div>
      ) : null}
      {(() => {
        const banner = connectionBanner(connectionView);
        if (
          banner === null ||
          locked ||
          vault !== "unlocked" ||
          !sessionView.loggedIn ||
          !pageVisible ||
          networkPermissionView.dialogOpen ||
          (homeVisible && networkFailed)
        ) {
          return null;
        }
        // A tap probes right away; the countdown itself stays in the state
        // (retryInMs) and the kernel's next ws-status replaces it.
        return (
          <div className="connection-banner" role="status">
            <button
              className="connection-banner-action"
              type="button"
              onClick={() => void connectionMonitor.probeNow()}
            >
              {banner === "retrying"
                ? t.connection.lost
                : t.connection.blocked}
            </button>
          </div>
        );
      })()}
      {locked ? (
        <LockScreen
          core={core}
          t={t}
          mode={lockMode}
          reason={lockReason}
          bioInvalid={bioInvalid}
          status={vaultStatus}
          onUsePassword={() =>
            dispatch({ type: "harden", fallback: "background" })
          }
          onUnlocked={() => {
            // Resume only on the same account; a different vault (wipe or
            // account restart) drops the queue instead of carrying bubbles.
            void core
              .sessionStatus()
              .then((session) => finishOutboxUnlock(session.address ?? null))
              .catch(() => finishOutboxUnlock(null));
            dispatch({ type: "explicit-unlock" });
          }}
          onResetToOnboarding={() => {
            dispatch({ type: "status", state: "uninitialized" });
            setBioInvalid(false);
          }}
          onLockRetried={() =>
            dispatch({ type: "harden", fallback: "manual" })
          }
        />
      ) : vault === "uninitialized" ? (
        <Onboarding
          core={core}
          t={t}
          termsStatus={termsRecord}
          acceptTerms={async (request) => {
            const record = await core.termsAccept(request);
            setTermsRecord(record);
            return record;
          }}
          onComplete={() => {
            // A brand-new vault never inherits an in-process outbox.
            discardOutbox();
            dispatch({ type: "explicit-unlock" });
          }}
        />
      ) : termsStale && termsRecord && termsDeleteOpen ? (
        <AccountDeletionPage
          core={core}
          t={t}
          backRef={termsDeleteBackRef}
          onBack={() => setTermsDeleteOpen(false)}
          onDone={resetAfterErase}
        />
      ) : termsStale && termsRecord ? (
        <TermsGate
          t={t}
          acceptedVersion={termsRecord.acceptedVersion}
          currentVersion={termsRecord.currentVersion}
          onAccept={async () => {
            const record = await core.termsAccept({
              version: termsRecord.currentVersion,
            });
            setTermsRecord(record);
          }}
          onExportAndDelete={() => setTermsDeleteOpen(true)}
        />
      ) : (
        <AppTabs
          core={core}
          t={t}
          locale={resolvedLocale}
          status={vaultStatus}
          onStatus={applyVaultStatus}
          syncTick={syncTick}
          onAccountDeleted={resetAfterErase}
          onLocked={() =>
            dispatch({ type: "lock-self", reason: "manual", failed: false })
          }
          appVersion={appVersion}
        />
      )}
      {!locked && vault === "unlocked" && networkPermissionView.dialogOpen ? (
        <NetworkUnreachableDialog
          t={t}
          onRetry={() => void networkPermission.retry()}
          onLater={() => networkPermission.dismiss()}
        />
      ) : null}
    </div>
  );
}
