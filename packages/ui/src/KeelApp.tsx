import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type {
  CommandError,
  PermissionState,
  PushState,
  TermsStatus,
  VaultStatus,
} from "@keel/contracts";
import {
  AccountDeletionGate,
  AccountDeletionPage,
} from "./AccountDeletionPage.tsx";
import { AppTabs } from "./AppTabs.tsx";
import {
  accountDeleteGateFromFailure,
  accountDeleteGateFromStatus,
  isAccountDeleteGateBlocking,
  type AccountDeleteGate,
} from "./accountDeletion.ts";
import { clearSoftLockAttempt } from "./biometricAttempts.ts";
import { displayAddress } from "./chats.ts";
import {
  connectionBanner,
  createConnectionMonitor,
  networkProbeFor,
  pullBannerState,
  pullRetryEnabled,
  type ConnectionView,
} from "./connection.ts";
import { useCore } from "./CoreProvider.tsx";
import {
  bindAutoDecryptSetting,
  bindDelayedDecryptLifecycle,
  clearAllOnWipe,
  createPeerCacheReconciler,
} from "./delayedDecrypt/index.ts";
import { exportClipboardCleanup } from "./exportSecret.ts";
import { installFocusModality } from "./focusModality.ts";
import { LockScreen } from "./LockScreen.tsx";
import { NetworkUnreachableDialog } from "./NetworkUnreachableDialog.tsx";
import { PermissionSetup } from "./PermissionSetup.tsx";
import { Onboarding } from "./Onboarding.tsx";
import { createPermissionSetup } from "./permissionSetup.ts";
import {
  clearPermissionGuideState,
  permissionGuideStore,
  readPermissionGuideState,
  writePermissionGuidePending,
} from "./permissionGuideStore.ts";
import { ScanOverlay } from "./ScanOverlay.tsx";
import { SessionEndedScreen } from "./SessionEndedScreen.tsx";
import { TermsGate } from "./TermsGate.tsx";
import { termsGateVisible } from "./terms.ts";
import { createHomeNetworkGate, isNetworkGateHomeVisible, isNetworkGateUnlocked } from "./networkGate.ts";
import {
  clearPushTargetState,
  enqueuePushTarget,
  handlePushTargetHandled,
  initialPushTargetState,
  lockPushTargetState,
  syncPushTargetEnvironment,
  type PushTargetEnvironment,
  type PushTargetState,
} from "./pushTarget.ts";
import {
  createNetworkPermission,
  notifyNetworkReady,
  registerNetworkPermission,
  subscribeNetworkFailure,
} from "./networkPermission.ts";
import { PlatformProvider, usePlatform } from "./PlatformProvider.tsx";
import {
  createEdgeSwipeBackController,
  createEdgeSwipeRuntime,
  deriveEdgeSwipeAllowed,
  exposeEdgeSwipeTrigger,
  type EdgeSwipeBackController,
  type EdgeSwipeRouteStatus,
  type EdgeSwipeRuntime,
} from "./edgeSwipeBack.ts";
import { SystemBarsProvider } from "./SystemBarsProvider.tsx";
import { useDialogFocus } from "./dialogFocus.ts";
import {
  acknowledgeWeakPrompt as acknowledgeWeakPromptState,
  beginForegroundSession,
  defaultPushPromptState,
  dismissStrongPrompt as dismissStrongPromptState,
  dismissWeakPrompt as dismissWeakPromptState,
  markWeakPromptShown,
  readPushPrompt,
  recordStrongPromptDenied,
  recordStrongPromptShown,
  recordWeakPromptShown,
  resetPushPromptState,
  resolveDeniedPushState,
  shouldShowStrongPrompt,
  shouldShowWeakPrompt,
  supportsPushControls,
  weakPromptEnvironmentOpen,
  writePushPrompt,
  type PushPromptActionOutcome,
  type PushPromptController,
  type PushPromptReadResult,
  type PushPromptState,
  type WeakPromptKind,
} from "./pushPrompt.ts";
import {
  NOTIFICATION_PROMPT_DISMISSED,
  fallbackNotificationPermission,
  shouldFallbackNotificationRequest,
} from "./permissionCenter.ts";
import { STRINGS, resolveLocale } from "./i18n.ts";
import { dismissKeyboardOnBackgroundTap } from "./keyboardDismiss.ts";
import { shouldActivateOnClick } from "./clickGuard.ts";
import {
  INITIAL_PULL_GESTURE,
  pullGestureEvent,
  type PullGestureState,
} from "./pullGesture.ts";
import { syncCursor } from "./syncState.ts";
import { isSessionEndedCode } from "./sessionAutoLogin.ts";
import {
  clearSessionInvalidation,
  clearSessionView,
  isSessionInvalidated,
  markSessionInvalidated,
  refreshSessionView,
  useSessionInvalidation,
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
import { clearVoicePlayed } from "./voicePlayed.ts";
import { useVisualViewportLayout } from "./viewport.ts";
import { forceDarkAppearance, initTheme } from "./theme.ts";
import { APPEARANCE_SETTING_ENABLED } from "./settingsSections.ts";
import "./nativeChrome.ts";
import "./styles.css";

// Apply the saved/system theme before React's first render so every entry
// state (onboarding, lock, signed-out) paints with the right tokens. When the
// switch is enabled (normal path), initTheme applies the stored/system
// preference; only the defensive off/rollback branch pins data-theme="dark"
// and leaves the data-appearance gate unset so the CSS prefers-color-scheme
// fallback cannot match even on the first frame before script start.
if (APPEARANCE_SETTING_ENABLED && typeof window !== "undefined") {
  initTheme();
} else if (typeof window !== "undefined") {
  forceDarkAppearance();
}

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

/**
 * The nearest ancestor that can scroll vertically, or null. SVG and other
 * non-HTML targets participate in the walk, but only HTML elements carry the
 * scroll metrics we test.
 */
function scrollableAncestor(target: EventTarget | null): HTMLElement | null {
  let node = target instanceof Element ? target : null;
  while (node) {
    if (node instanceof HTMLElement) {
      const overflowY = window.getComputedStyle(node).overflowY;
      const scrollable =
        (overflowY === "auto" || overflowY === "scroll") &&
        node.scrollHeight > node.clientHeight + 1;
      if (scrollable) {
        return node;
      }
    }
    node = node.parentElement;
  }
  return null;
}

/** No scrolling ancestor (or one that fits) counts as being at the top. */
function atTopOf(node: HTMLElement | null): boolean {
  return node === null || node.scrollTop <= 0;
}

/**
 * Cold-start/foreground deletion recovery. The read is required; a missing
 * method, rejection, or malformed payload fails closed as a recovery gate and
 * is never treated as `none`.
 */
async function readAccountDeleteGate(
  client: VaultCoreClient,
): Promise<AccountDeleteGate> {
  try {
    if (typeof client.accountDeleteStatus !== "function") {
      return accountDeleteGateFromFailure({ code: "INTERNAL" });
    }
    const status = await client.accountDeleteStatus();
    return accountDeleteGateFromStatus(status);
  } catch (failure) {
    return accountDeleteGateFromFailure(failure);
  }
}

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

/**
 * Owns the single history controller for iOS edge swipe. It is constructed
 * only when the host exposes the iOS setter, and every allowed transition is
 * applied through controller.sync so setEdgeSwipeBackEnabled has one caller.
 */
function useEdgeSwipeBack(
  runtime: EdgeSwipeRuntime,
  allowed: boolean,
): void {
  const [resyncTick, setResyncTick] = useState(0);
  const allowedRef = useRef(allowed);
  allowedRef.current = allowed;
  const controllerRef = useRef<EdgeSwipeBackController | null>(null);

  useEffect(() => {
    const setEnabled = runtime.setEdgeSwipeBackEnabled;
    if (
      !runtime.supported ||
      setEnabled === null ||
      typeof window === "undefined" ||
      typeof window.history?.pushState !== "function"
    ) {
      return undefined;
    }
    const controller = createEdgeSwipeBackController({
      history: window.history,
      target: window,
      setEnabled,
      onBack: () => {
        runtime.router?.tryDispatch();
      },
      onGuardConsumed: () => {
        setResyncTick((tick) => tick + 1);
      },
    });
    controllerRef.current = controller;
    const removeTrigger = exposeEdgeSwipeTrigger(window, controller);
    controller.sync(allowedRef.current);
    return () => {
      removeTrigger();
      controllerRef.current = null;
      controller.dispose();
    };
  }, [runtime]);

  useEffect(() => {
    controllerRef.current?.sync(allowed);
  }, [allowed, resyncTick]);
}

export interface KeelAppProps {
  appVersion?: string;
  /** Optional build number shown next to the version in About. */
  appBuild?: string;
  /** OS locale from the shell; falls back to navigator.language. */
  locale?: string;
}

export function KeelApp({
  appVersion = "0.0.0",
  appBuild,
  locale,
}: KeelAppProps) {
  const core = useCore();
  const hostPlatform = usePlatform();
  const edgeSwipeRuntime = useMemo(
    () => createEdgeSwipeRuntime(hostPlatform),
    [hostPlatform],
  );
  const platform = edgeSwipeRuntime.platform;
  // Installation-level acceptance record; the gate lifts as soon as a write
  // lands, without waiting for a fresh read.
  const [termsRecord, setTermsRecord] = useState<TermsStatus | null>(null);
  // The gate's refusal exit mounts the existing deletion page in place of the
  // tabs; leaving it brings the gate back until the terms are accepted.
  const [termsDeleteOpen, setTermsDeleteOpen] = useState(false);
  const termsDeleteBackRef = useRef<(() => boolean) | null>(null);
  // Root two-phase account-deletion gate (cold start, foreground, lock and
  // 4409 recovery). It outranks onboarding, session-ended, lock and terms.
  const [deleteGate, setDeleteGate] = useState<AccountDeleteGate>({
    kind: "idle",
  });
  const deleteGateRef = useRef(deleteGate);
  deleteGateRef.current = deleteGate;
  const deleteGateStateBlocking = isAccountDeleteGateBlocking(deleteGate);
  // A lock/4409/foreground promotion can race the in-page deletion UI. While
  // that status probe is in flight, keep the root covered by the gate instead
  // of flashing LockScreen/SessionEnded/onboarding.
  const [deletionProbePending, setDeletionProbePending] = useState(false);
  const deletionProbeCountRef = useRef(0);
  const deleteGateBlocking = deleteGateStateBlocking || deletionProbePending;
  const osLocale =
    locale ??
    (typeof navigator !== "undefined" && navigator.language
      ? navigator.language
      : "en");
  const resolvedLocale = resolveLocale(osLocale);
  const t = useMemo(() => STRINGS[resolvedLocale], [resolvedLocale]);
  const delayedDecryptSetting = useMemo(
    () => bindAutoDecryptSetting(core),
    [core],
  );
  useEffect(() => {
    void delayedDecryptSetting.load();
  }, [delayedDecryptSetting]);
  // The shell is fixed to the visual viewport so the keyboard cannot push the
  // tab bar off-screen or leave a gap under it. Foreground recovery also
  // re-applies the layout after system sheets/keyboards leave WebKit's visual
  // viewport stale.
  useVisualViewportLayout(platform);

  // Tapping outside an editor puts the keyboard away on every screen; the iOS
  // shell also removes WebKit's input accessory view.
  useEffect(() => dismissKeyboardOnBackgroundTap(), []);

  // Web views show a page-level context menu and drag ghost on long press.
  // Keep both only inside editable fields, where the system edit menu and
  // caret belong to the user. No stopPropagation: screens with their own
  // context menus (chat messages) still receive the event.
  useEffect(() => {
    const isEditable = (target: EventTarget | null) =>
      target instanceof Element &&
      target.closest('input,textarea,[contenteditable="true"]') !== null;
    const isSelectableText = (target: EventTarget | null) =>
      target instanceof Element &&
      target.closest(
        ".settings-address-value,.settings-url,.qr-address,.message-link-value",
      ) !== null;
    const onContextMenu = (event: MouseEvent) => {
      if (!isEditable(event.target) && !isSelectableText(event.target)) {
        event.preventDefault();
      }
    };
    const onDragStart = (event: DragEvent) => {
      if (!isEditable(event.target)) {
        event.preventDefault();
      }
    };
    document.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("dragstart", onDragStart);
    return () => {
      document.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("dragstart", onDragStart);
    };
  }, []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = resolvedLocale;
    }
  }, [resolvedLocale]);

  // Android uses a 48dp minimum touch target for icon controls.
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const root = document.documentElement;
    root.classList.toggle("keel-platform-android", platform.kind === "android");
    return () => root.classList.remove("keel-platform-android");
  }, [platform.kind]);

  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    return installFocusModality(document);
  }, []);

  const [boot, setBoot] = useState<Boot>("loading");
  const bootRef = useRef(boot);
  bootRef.current = boot;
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
  // their own paths. It is suspended while the unified setup layer is active.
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
        onReady: notifyNetworkReady,
      }),
    [core],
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
        onProbeOnline: () => {
          resumeOutbox("network");
          networkPermission.markReady();
        },
      }),
    [core, networkProbe, networkPermission],
  );
  const connectionView: ConnectionView = useSyncExternalStore(
    connectionMonitor.subscribe,
    connectionMonitor.getView,
    connectionMonitor.getView,
  );
  // The banner speaks for a signed-in session only; a logged-out shell has no
  // relay link to report on.
  const sessionView = useSessionView();
  const sessionAddressRef = useRef<string | null>(null);
  sessionAddressRef.current = sessionView.address ?? null;
  const sessionInvalidation = useSessionInvalidation();
  const sessionInvalidated = sessionInvalidation !== null;
  const [pageVisible, setPageVisible] = useState(true);

  // In-memory push deeplink target (opaque message id only): latest valid
  // notification click wins; never rendered, logged or persisted.
  const pushTargetTermsStale = termsGateVisible(termsRecord ?? undefined);
  const pushTargetVaultLocked =
    vaultUi.vault !== "unlocked" || vaultUi.lock !== null;
  const pushTargetEnvRef = useRef<PushTargetEnvironment>({
    locked: pushTargetVaultLocked,
    deleteGateBlocking: deleteGateStateBlocking,
    termsStale: pushTargetTermsStale,
    sessionInvalidated,
    vaultUninitialized: vaultUi.vault === "uninitialized",
    sessionAddress: sessionAddressRef.current,
  });
  const pushTargetEnv: PushTargetEnvironment = {
    locked: pushTargetVaultLocked,
    deleteGateBlocking: deleteGateStateBlocking,
    termsStale: pushTargetTermsStale,
    sessionInvalidated,
    vaultUninitialized: vaultUi.vault === "uninitialized",
    sessionAddress: sessionView.address || null,
  };
  pushTargetEnvRef.current = pushTargetEnv;
  const [pushTargetState, setPushTargetState] = useState<PushTargetState>(
    () => initialPushTargetState(pushTargetVaultLocked),
  );
  const pushTargetStateRef = useRef(pushTargetState);
  pushTargetStateRef.current = pushTargetState;

  const applyPushTargetState = useCallback((next: PushTargetState) => {
    if (next === pushTargetStateRef.current) {
      return;
    }
    pushTargetStateRef.current = next;
    setPushTargetState(next);
  }, []);

  const clearPendingPushTarget = useCallback(() => {
    applyPushTargetState(clearPushTargetState(pushTargetStateRef.current));
  }, [applyPushTargetState]);

  const queuePendingPushTarget = useCallback(
    (payload: unknown) => {
      const env = pushTargetEnvRef.current;
      applyPushTargetState(
        enqueuePushTarget(pushTargetStateRef.current, {
          payload,
          now: Date.now(),
          env: {
            ...env,
            sessionInvalidated: env.sessionInvalidated || isSessionInvalidated(),
          },
        }),
      );
    },
    [applyPushTargetState],
  );

  const handlePendingPushTargetHandled = useCallback(
    (nonce: number) => {
      applyPushTargetState(
        handlePushTargetHandled(pushTargetStateRef.current, nonce),
      );
    },
    [applyPushTargetState],
  );

  useEffect(() => {
    applyPushTargetState(
      syncPushTargetEnvironment(pushTargetStateRef.current, pushTargetEnv),
    );
  }, [
    applyPushTargetState,
    deleteGateStateBlocking,
    pushTargetTermsStale,
    pushTargetVaultLocked,
    sessionInvalidated,
    sessionView.address,
    vaultUi.vault,
  ]);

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
    if (status.state === "locked") {
      clearAllOnWipe();
    }
    setVaultStatus(status);
    if (status.biometricEnabled) {
      setBioInvalid(false);
    }
  }, []);

  // ── D31 push status, local frequency state and shared controller ────────
  const pushSupported = useMemo(() => supportsPushControls(core), [core]);
  const initialPromptRef = useRef<PushPromptReadResult | null>(null);
  if (initialPromptRef.current === null) {
    initialPromptRef.current = readPushPrompt();
  }
  const promptStateRef = useRef(initialPromptRef.current.state);
  const [pushPromptState, setPushPromptState] = useState<PushPromptState>(
    initialPromptRef.current.state,
  );
  const storageClosedRef = useRef(initialPromptRef.current.closed);
  const [pushStorageClosed, setPushStorageClosed] = useState(
    initialPromptRef.current.closed,
  );
  const [pushState, setPushState] = useState<PushState | null>(null);
  const pushStateRef = useRef<PushState | null>(null);
  pushStateRef.current = pushState;
  const [pushRefreshFailed, setPushRefreshFailed] = useState(false);
  const pushRefreshFailedRef = useRef(false);
  pushRefreshFailedRef.current = pushRefreshFailed;
  const [weakShownInSession, setWeakShownInSession] = useState(false);
  const weakShownRef = useRef(false);
  const weakPromptEnvRef = useRef({
    unlocked: false,
    networkOpen: false,
    appActive: false,
    pageVisible: false,
  });
  const [appActiveState, setAppActiveState] = useState(
    () => platform.getAppState() === "active",
  );
  const [mainSurfaceReady, setMainSurfaceReady] = useState(false);
  const [chatsRootActive, setChatsRootActive] = useState(false);
  const [edgeSwipeRoute, setEdgeSwipeRoute] = useState<EdgeSwipeRouteStatus>({
    covered: false,
    blocked: false,
  });
  const handleEdgeSwipeRouteChange = useCallback(
    (next: EdgeSwipeRouteStatus) => {
      setEdgeSwipeRoute((current) =>
        current.covered === next.covered && current.blocked === next.blocked
          ? current
          : next,
      );
    },
    [],
  );
  const strongOpenRef = useRef(false);
  const [strongOpen, setStrongOpen] = useState(false);
  const strongBusyRef = useRef(false);
  const [strongBusy, setStrongBusy] = useState(false);
  const [strongError, setStrongError] = useState("");
  const strongDialogRef = useRef<HTMLDivElement | null>(null);

  const finishStrongPrompt = useCallback(() => {
    strongOpenRef.current = false;
    setStrongOpen(false);
    strongBusyRef.current = false;
    setStrongBusy(false);
    setStrongError("");
  }, []);

  const applyPromptState = useCallback((next: PushPromptState) => {
    if (next === promptStateRef.current) {
      return;
    }
    promptStateRef.current = next;
    setPushPromptState(next);
    if (!writePushPrompt(next)) {
      storageClosedRef.current = true;
      setPushStorageClosed(true);
    }
  }, []);

  const resetPromptForUninitialized = useCallback(() => {
    clearPermissionGuideState();
    resetPushPromptState();
    const fresh = defaultPushPromptState();
    promptStateRef.current = fresh;
    setPushPromptState(fresh);
    storageClosedRef.current = false;
    setPushStorageClosed(false);
    weakShownRef.current = false;
    setWeakShownInSession(false);
    strongOpenRef.current = false;
    setStrongOpen(false);
    strongBusyRef.current = false;
    setStrongBusy(false);
    setStrongError("");
  }, []);

  const refreshPushStatus = useCallback(async (): Promise<PushState | null> => {
    if (isSessionInvalidated()) {
      return null;
    }
    const read = core.pushStatus;
    const write = core.pushSetEnabled;
    if (!pushSupported || typeof read !== "function" || typeof write !== "function") {
      return null;
    }
    try {
      const next = await read.call(core);
      const previous = pushStateRef.current;
      pushStateRef.current = next;
      setPushState(next);
      pushRefreshFailedRef.current = false;
      setPushRefreshFailed(false);
      setStrongError("");
      if (strongOpenRef.current) {
        if (
          !strongBusyRef.current &&
          previous?.permission === "undetermined" &&
          next.permission === "denied"
        ) {
          applyPromptState(
            recordStrongPromptDenied(promptStateRef.current, Date.now()),
          );
        }
        if (!(next.enabled && next.permission === "undetermined")) {
          finishStrongPrompt();
        }
      }
      return next;
    } catch {
      // Fail closed: a failed read keeps every prompt hidden.
      pushRefreshFailedRef.current = true;
      setPushRefreshFailed(true);
      return null;
    }
  }, [
    applyPromptState,
    core,
    finishStrongPrompt,
    pushSupported,
  ]);

  const setPushEnabled = useCallback(async (
    enabled: boolean,
  ): Promise<PushPromptActionOutcome> => {
    const write = core.pushSetEnabled;
    if (!pushSupported || typeof write !== "function") {
      return { ok: false, denied: false };
    }
    try {
      const next = await write.call(core, enabled);
      pushStateRef.current = next;
      setPushState(next);
      pushRefreshFailedRef.current = false;
      setPushRefreshFailed(false);
      if (enabled && next.permission === "denied") {
        applyPromptState(
          recordStrongPromptDenied(promptStateRef.current, Date.now()),
        );
        return { ok: true, denied: true, state: next };
      }
      return { ok: true, denied: false, state: next };
    } catch (failure) {
      const code = (failure as CommandError | null)?.code;
      if (code === "NOTIFICATION_DENIED") {
        // Denial never flips the app-level intent. Re-read the authoritative
        // PushState read-only when possible; otherwise keep the current
        // intent/token flag and only mark permission denied (never infer from
        // the attempted `enabled` argument).
        const read = core.pushStatus;
        const resolved = await resolveDeniedPushState({
          current: pushStateRef.current,
          readStatus:
            typeof read === "function" ? () => read.call(core) : null,
        });
        const next = resolved.state;
        pushStateRef.current = next;
        setPushState(next);
        if (resolved.authoritative) {
          pushRefreshFailedRef.current = false;
          setPushRefreshFailed(false);
        }
        applyPromptState(
          recordStrongPromptDenied(promptStateRef.current, Date.now()),
        );
        return { ok: false, denied: true, code, state: next };
      }
      if (
        enabled === true &&
        shouldFallbackNotificationRequest(
          { ok: false, denied: false, code },
          "notifications",
        )
      ) {
        let requested: PermissionState;
        try {
          requested = await platform.requestPermission("notifications");
        } catch {
          // The fallback request was already attempted; do not let the
          // original PUSH_UNAVAILABLE code trigger a second request.
          return {
            ok: false,
            denied: false,
            code: "NOTIFICATION_REQUEST_FAILED",
          };
        }
        const refreshed = await refreshPushStatus();
        const permission = fallbackNotificationPermission(requested, refreshed);
        if (permission === "granted") {
          const state: PushState =
            refreshed ?? {
              enabled: pushStateRef.current?.enabled ?? true,
              permission: "granted",
              tokenAvailable: pushStateRef.current?.tokenAvailable ?? false,
            };
          if (refreshed === null) {
            pushStateRef.current = state;
            setPushState(state);
          }
          return { ok: true, denied: false, state };
        }
        if (permission === "denied") {
          const state: PushState =
            refreshed ?? {
              enabled: pushStateRef.current?.enabled ?? true,
              permission: "denied",
              tokenAvailable: pushStateRef.current?.tokenAvailable ?? false,
            };
          pushStateRef.current = state;
          setPushState(state);
          applyPromptState(
            recordStrongPromptDenied(promptStateRef.current, Date.now()),
          );
          return { ok: false, denied: true, code, state };
        }
        return {
          ok: false,
          denied: false,
          code: NOTIFICATION_PROMPT_DISMISSED,
        };
      }
      return { ok: false, denied: false, code };
    }
  }, [applyPromptState, core, platform, pushSupported, refreshPushStatus]);

  const claimWeakPrompt = useCallback((): WeakPromptKind | null => {
    if (
      !pushSupported ||
      strongOpenRef.current ||
      pushRefreshFailedRef.current ||
      !weakPromptEnvironmentOpen(weakPromptEnvRef.current)
    ) {
      return null;
    }
    const push = pushStateRef.current;
    if (push === null) {
      return null;
    }
    const kind = shouldShowWeakPrompt(push, promptStateRef.current, {
      storageClosed: storageClosedRef.current,
      sessionWeakShown: weakShownRef.current,
    });
    if (kind === null) {
      return null;
    }
    markWeakPromptShown();
    weakShownRef.current = true;
    setWeakShownInSession(true);
    applyPromptState(
      recordWeakPromptShown(promptStateRef.current, Date.now()),
    );
    return kind;
  }, [applyPromptState, pushSupported]);

  const dismissWeakPrompt = useCallback((): void => {
    applyPromptState(dismissWeakPromptState(promptStateRef.current, Date.now()));
  }, [applyPromptState]);

  const acknowledgeWeakPrompt = useCallback((): void => {
    applyPromptState(
      acknowledgeWeakPromptState(promptStateRef.current, Date.now()),
    );
  }, [applyPromptState]);

  const pushPromptController = useMemo<PushPromptController>(
    () => ({
      supported: pushSupported,
      push: pushState,
      promptState: pushPromptState,
      storageClosed: pushStorageClosed,
      refreshFailed: pushRefreshFailed,
      weakShownInSession,
      refresh: refreshPushStatus,
      setEnabled: setPushEnabled,
      claimWeakPrompt,
      dismissWeakPrompt,
      acknowledgeWeakPrompt,
    }),
    [
      acknowledgeWeakPrompt,
      claimWeakPrompt,
      dismissWeakPrompt,
      pushPromptState,
      pushRefreshFailed,
      pushState,
      pushStorageClosed,
      pushSupported,
      refreshPushStatus,
      setPushEnabled,
      weakShownInSession,
    ],
  );

  const permissionSetup = useMemo(
    () =>
      createPermissionSetup({
        probe: async () => {
          const probe = core.networkProbe;
          if (typeof probe !== "function") {
            return false;
          }
          try {
            return (await probe.call(core)).reachable === true;
          } catch {
            return false;
          }
        },
        getAddress: () => sessionAddressRef.current,
        guideStore: permissionGuideStore,
        platformKind: platform.kind,
        pushControlsSupported: pushSupported,
        readPushStatus: () => refreshPushStatus(),
        readPlatformPermission: (kind) => platform.getPermission(kind),
        requestPlatformPermission: (kind) =>
          platform.requestPermission(kind),
        setPushEnabled: (enabled) => setPushEnabled(enabled),
        openAppSettings: (target) => platform.openAppSettings(target),
        readPushPromptState: () => promptStateRef.current,
        writePushPromptState: (next) => applyPromptState(next),
      }),
    [
      applyPromptState,
      core,
      platform,
      pushSupported,
      refreshPushStatus,
      setPushEnabled,
    ],
  );
  const permissionSetupView = useSyncExternalStore(
    permissionSetup.subscribe,
    permissionSetup.getView,
    permissionSetup.getView,
  );
  const permissionSetupActive = permissionSetupView.active;

  useEffect(() => {
    if (permissionSetupActive) {
      networkPermission.suspend();
    } else {
      networkPermission.resume();
    }
  }, [networkPermission, permissionSetupActive]);

  useEffect(() => {
    let lastActive = platform.getAppState() === "active";
    const stop = platform.subscribeAppState((state) => {
      const active = state === "active";
      if (active && !lastActive) {
        void permissionSetup.appActive();
      }
      lastActive = active;
    });
    return stop;
  }, [permissionSetup, platform]);

  const dismissStrongPrompt = useCallback(() => {
    if (strongBusyRef.current) {
      return;
    }
    applyPromptState(
      dismissStrongPromptState(promptStateRef.current, Date.now()),
    );
    finishStrongPrompt();
  }, [applyPromptState, finishStrongPrompt]);

  useDialogFocus(
    strongOpen && !sessionInvalidated,
    strongDialogRef,
    dismissStrongPrompt,
    "button.primary",
  );

  // The vault exists but Onboarding is still on its Done step (Start has not
  // saved the nickname yet). While set, a foreground status reconcile must
  // not dispatch "unlocked" and unmount Onboarding into Chats; "locked" and
  // "uninitialized" still dispatch normally.
  //
  // Known boundary: this is in-process only. If the process is killed, the
  // WebView cold-reloads, or Done waits until auto-lock and the user unlocks
  // again, the existing auto-login enters Chats (empty nickname falls back to
  // the short address); no persistent onboarding marker is added this round.
  const onboardingCreatedRef = useRef(false);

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
          if (status.state === "uninitialized") {
            resetPromptForUninitialized();
          }
          // Done step after commit/import: suppress only an "unlocked"
          // readback so Onboarding stays mounted until Start saves the
          // nickname. A "locked" status must still dispatch to the LockScreen
          // (the app-locked event can be lost while the WebView is suspended),
          // and "uninitialized" must still dispatch after an erase.
          const stayOnDone =
            onboardingCreatedRef.current && status.state === "unlocked";
          if (!stayOnDone) {
            dispatch({ type: "status", state: status.state });
          }
        } catch {
          // Keep the last known state; the next resume retries.
        }
      } while (entry.rerun);
      reconcileRef.current = null;
    })();
    reconcileRef.current = entry;
    return entry.promise;
  }, [core, applyVaultStatus, resetPromptForUninitialized]);

  const delayedDecryptReconciler = useMemo(
    () => createPeerCacheReconciler(core),
    [core],
  );
  const reconcileDelayedDecryptPeers = useCallback(async () => {
    await delayedDecryptReconciler.reconcile();
  }, [delayedDecryptReconciler]);

  // Register listeners before core_init: the core replays lock events during
  // init, and a replay emitted before the async bridge attaches was dropped.
  // ws-status is registered here too so an early terminal close is never lost
  // before AppTabs mounts.
  useEffect(() => {
    // Delayed-decrypt cache lifecycle subscribes first so locks clear cached
    // plaintext before any UI handler below swaps in the lock screen.
    const stopDelayedDecrypt = bindDelayedDecryptLifecycle(core, {
      onRelationUpdated: () => {
        void reconcileDelayedDecryptPeers();
      },
      onRequestUpdated: () => {
        void reconcileDelayedDecryptPeers();
      },
    });
    const stops = [
      core.subscribeUiEvent("ws-status", (payload) => {
        if (
          payload.state !== "stopped" ||
          !isSessionEndedCode(payload.closeCode)
        ) {
          return;
        }
        const firstEntry = !isSessionInvalidated();
        markSessionInvalidated(payload.closeCode);
        if (firstEntry) {
          syncCursor.clear();
          abortOutbox("logout");
          clearVoicePlayed();
          clearSessionView();
          clearPendingPushTarget();
        }
        // Replaying a cold-start marker before core_init must not race the
        // boot status read; once ready, refresh the authoritative lock state.
        if (bootRef.current === "ready") {
          void reconcile();
        }
      }),
      core.subscribeUiEvent("app-locked", (payload) => {
        // Lock now so the UI cannot flash unlocked, then reconcile with the
        // authoritative status (which may carry a different reason/timeout).
        // Unmounting the tab shell resets every tab stack on lock.
        applyPushTargetState(lockPushTargetState(pushTargetStateRef.current));
        syncCursor.clear();
        abortOutbox("lock");
        // A hard lock hides the vault; its address must not linger in the
        // shared session view (soft locks keep it).
        clearSessionView();
        // The lock closes any "can't connect" dialog and forgets the current
        // judgment; the once-per-process prompt stays spent. The setup marker
        // stays pending so the same address resumes from probe1.
        permissionSetup.setupCancel();
        networkPermission.reset();
        dispatch({ type: "app-locked", reason: payload.reason });
        void reconcile();
      }),
      core.subscribeUiEvent("soft-locked", () => {
        if (isSessionInvalidated()) {
          return;
        }
        applyPushTargetState(lockPushTargetState(pushTargetStateRef.current));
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
        permissionSetup.setupCancel();
        dispatch({ type: "soft-locked" });
        void reconcile();
      }),
      core.subscribeUiEvent("session-updated", (payload) => {
        if (!payload.loggedIn) {
          abortOutbox("logout");
          clearVoicePlayed();
          clearPendingPushTarget();
        }
      }),
      core.subscribeUiEvent("bio-invalidated", () => {
        setBioInvalid(true);
        void reconcile();
      }),
    ];
    return () => {
      stopDelayedDecrypt();
      for (const stop of stops) {
        stop();
      }
    };
  }, [
    core,
    reconcile,
    networkPermission,
    permissionSetup,
    applyPushTargetState,
    clearPendingPushTarget,
    reconcileDelayedDecryptPeers,
  ]);

  useEffect(() => {
    return core.subscribeUiEvent("push-wake", (payload) => {
      queuePendingPushTarget(payload);
    });
  }, [core, queuePendingPushTarget]);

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
      const response = await core.coreInit({ locale: osLocale, appVersion });
      // Hydration gate: never mount AppTabs/terms before the initial session
      // snapshot settles. In the invalidated state the shell answers this
      // existing status read from its terminal marker (connection.closeCode)
      // without opening the DB; a failed read stays on the boot failure screen
      // (fail closed) instead of mounting the app.
      const session = await core.sessionStatus();
      const deletionGate = await readAccountDeleteGate(core);
      return { response, session, deletionGate };
    })()
      .then(({ response, session, deletionGate }) => {
        if (cancelled) {
          return;
        }
        applyVaultStatus(response.vault);
        dispatch({ type: "status", state: response.vault.state });
        if (response.vault.state === "uninitialized") {
          resetPromptForUninitialized();
        }
        pushStateRef.current = response.push;
        setPushState(response.push);
        pushRefreshFailedRef.current = false;
        setPushRefreshFailed(false);
        if (deletionGate.kind === "completed") {
          // The shell already erased local data after server confirmation.
          clearVoicePlayed();
          resetAfterErase();
        } else {
          setDeleteGate(deletionGate);
        }
        // A replayed ws-status event may already have entered the gate; avoid
        // bumping the invalidation generation twice for the same cold start.
        const connection = session.connection;
        if (
          connection?.state === "stopped" &&
          isSessionEndedCode(connection.closeCode) &&
          !isSessionInvalidated()
        ) {
          markSessionInvalidated(connection.closeCode);
          syncCursor.clear();
          abortOutbox("logout");
          clearVoicePlayed();
          clearSessionView();
        }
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
  }, [
    applyVaultStatus,
    core,
    osLocale,
    appVersion,
    bootAttempt,
    resetPromptForUninitialized,
  ]);

  const homeVisible =
    !sessionInvalidated &&
    !deleteGateBlocking &&
    isNetworkGateHomeVisible({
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
  const unlockedNow =
    !sessionInvalidated &&
    !deleteGateBlocking &&
    isNetworkGateUnlocked({
      bootReady: boot === "ready",
      vaultState: vaultUi.vault,
      locked: vaultUi.lock !== null,
    });
  // Weak prompts share the same quiet-surface gate as the strong prompt:
  // unlocked, foreground/visible app and an open network gate (no blocking
  // permission dialog).
  weakPromptEnvRef.current = {
    unlocked: unlockedNow,
    networkOpen:
      !networkFailed &&
      !networkPermissionView.dialogOpen &&
      !permissionSetupActive,
    appActive: appActiveState,
    pageVisible,
  };

  // The startup settings read is rejected while the terminal-invalidation
  // gate is active (settings_get is not whitelisted), leaving the auto-decrypt
  // setting readFailed. Reload once the shell reaches a usable state or the
  // gate clears instead of relying on the hidden Settings page mounting.
  // load() itself preserves an in-flight save and recovers readFailed.
  const delayedDecryptGateRef = useRef({
    bootReady: false,
    vaultInteractive: false,
    sessionInvalidated,
  });
  useEffect(() => {
    const previous = delayedDecryptGateRef.current;
    const next = {
      bootReady: boot === "ready",
      vaultInteractive: unlockedNow,
      sessionInvalidated,
    };
    delayedDecryptGateRef.current = next;
    const becameUsable =
      (!previous.bootReady && next.bootReady) ||
      (!previous.vaultInteractive && next.vaultInteractive) ||
      (previous.sessionInvalidated && !next.sessionInvalidated);
    if (becameUsable) {
      void delayedDecryptSetting.load();
    }
  }, [boot, delayedDecryptSetting, sessionInvalidated, unlockedNow]);

  useEffect(() => {
    if (!unlockedNow || !mainSurfaceReady || permissionSetupActive) {
      return;
    }
    const marker = readPermissionGuideState();
    const address = sessionAddressRef.current;
    if (
      marker === null ||
      marker.state !== "pending" ||
      !address ||
      marker.address !== address
    ) {
      return;
    }
    void permissionSetup.setupStart();
  }, [
    mainSurfaceReady,
    permissionSetup,
    permissionSetupActive,
    sessionView.address,
    unlockedNow,
  ]);

  // Incremental inbound sync runs whenever the vault is unlocked; screens
  // refetch through the list commands when the returned tick advances.
  const syncTick = useIncrementalSync(core, platform, unlockedNow);

  useEffect(() => {
    if (unlockedNow) {
      void networkGate.enterHome();
      void refreshSessionView(core);
      const marker = readPermissionGuideState();
      const address = sessionAddressRef.current;
      const setupPending =
        marker !== null &&
        marker.state === "pending" &&
        (address === null || marker.address === address);
      if (!setupPending) {
        // Trigger ① runs beside the first login, never before or instead of it.
        void networkPermission.start();
      }
    }
  }, [
    unlockedNow,
    networkGate,
    core,
    networkPermission,
    permissionSetupActive,
    sessionView.address,
  ]);

  // D31: refresh push_status once the vault is unlocked and the network gate
  // is usable. Errors fail closed silently; there is no prompt from here.
  useEffect(() => {
    if (!pushSupported || boot !== "ready" || !unlockedNow || networkFailed) {
      return;
    }
    void refreshPushStatus();
  }, [boot, networkFailed, pushSupported, refreshPushStatus, unlockedNow]);

  // Background → active resets the once-per-foreground-session weak prompt
  // allowance and re-reads push status. The runtime session marker is never
  // persisted; lock/logout alone must not reset prompt frequency.
  useEffect(() => {
    let lastActive = platform.getAppState() === "active";
    const onActive = () => {
      if (lastActive) {
        return;
      }
      lastActive = true;
      beginForegroundSession();
      weakShownRef.current = false;
      setWeakShownInSession(false);
      void refreshPushStatus();
    };
    const onBackground = () => {
      lastActive = false;
    };
    const stop = platform.subscribeAppState((state) => {
      setAppActiveState(state === "active");
      if (state === "active") {
        onActive();
      } else {
        onBackground();
      }
    });
    const onVisibility = () => {
      if (typeof document === "undefined") {
        return;
      }
      if (document.visibilityState === "visible") {
        onActive();
      } else {
        onBackground();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [platform, refreshPushStatus]);

  // Pending export clipboard cleanup survives page unmounts; pause it while
  // backgrounded/hidden and resume on active+visible to flush or re-arm.
  useEffect(() => {
    if (appActiveState && pageVisible) {
      exportClipboardCleanup.resume();
    } else {
      exportClipboardCleanup.suspend();
    }
  }, [appActiveState, pageVisible]);

  // System back while the strong prompt is open closes it like the secondary
  // button (never calls the core). Registered last so it gets the key first.
  useEffect(() => {
    if (!strongOpen) {
      return undefined;
    }
    return platform.subscribeBackButton(() => {
      if (strongBusyRef.current) {
        return true;
      }
      dismissStrongPrompt();
      return true;
    });
  }, [dismissStrongPrompt, platform, strongOpen]);

  const strongPromptCandidate =
    pushSupported &&
    !pushRefreshFailed &&
    !pushStorageClosed &&
    pushState !== null &&
    boot === "ready" &&
    unlockedNow &&
    vaultUi.vault === "unlocked" &&
    vaultUi.lock === null &&
    appActiveState &&
    pageVisible &&
    homeVisible &&
    !networkFailed &&
    !networkPermissionView.dialogOpen &&
    !permissionSetupActive &&
    mainSurfaceReady &&
    termsRecord !== null &&
    !termsGateVisible(termsRecord) &&
    shouldShowStrongPrompt(pushState, pushPromptState, {
      unlocked: unlockedNow && vaultUi.vault === "unlocked",
      appActive: appActiveState && pageVisible,
      networkOpen: homeVisible && !networkFailed,
      mainReady: mainSurfaceReady,
      storageClosed: pushStorageClosed,
    });

  useEffect(() => {
    if (!strongPromptCandidate || strongOpenRef.current) {
      return;
    }
    strongOpenRef.current = true;
    setStrongOpen(true);
    setStrongError("");
    applyPromptState(
      recordStrongPromptShown(promptStateRef.current, Date.now()),
    );
  }, [applyPromptState, strongPromptCandidate]);

  // A lock/wipe, pending terms gate or blocking network dialog takes the
  // sheet down without counting an ignore; the install-level strongShown flag
  // was already written when it displayed.
  useEffect(() => {
    if (
      strongOpen &&
      (vaultUi.vault !== "unlocked" ||
        vaultUi.lock !== null ||
        deleteGateBlocking ||
        networkPermissionView.dialogOpen ||
        permissionSetupActive ||
        termsRecord === null ||
        termsGateVisible(termsRecord))
    ) {
      finishStrongPrompt();
    }
  }, [
    deleteGateBlocking,
    finishStrongPrompt,
    networkPermissionView.dialogOpen,
    permissionSetupActive,
    strongOpen,
    termsRecord,
    vaultUi.lock,
    vaultUi.vault,
  ]);

  async function acceptStrongPrompt() {
    if (strongBusyRef.current) {
      return;
    }
    strongBusyRef.current = true;
    setStrongBusy(true);
    setStrongError("");
    try {
      const outcome = await setPushEnabled(true);
      if (
        outcome.ok ||
        outcome.denied ||
        outcome.code === NOTIFICATION_PROMPT_DISMISSED
      ) {
        finishStrongPrompt();
      } else if (strongOpenRef.current) {
        setStrongError(t.pushPrompt.enableFailed);
      }
    } finally {
      strongBusyRef.current = false;
      setStrongBusy(false);
    }
  }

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

  // While the root deletion gate is active, back is swallowed completely.
  useEffect(() => {
    if (!deleteGateBlocking) {
      return undefined;
    }
    return platform.subscribeBackButton(() => true);
  }, [deleteGateBlocking, platform]);

  // The monitor only runs for a live vault; a lock stops its timers and
  // forgets the view so the banner can never outlive the session.
  useEffect(() => {
    if (boot !== "ready" || !unlockedNow) {
      connectionMonitor.stop();
      return undefined;
    }
    connectionMonitor.start();
    // Seed once from the kernel's latest snapshot immediately: the cold-start
    // debounce alone would keep a terminal stop invisible for four seconds.
    // grace:false keeps live events settling at once — boot is not a foreground
    // return, and unlike the visibility/appState calls below it must not hold
    // a terminal stop back (spec 更正 bob).
    void connectionMonitor.noteForeground({ grace: false });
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
        // Snapshot only: no probe, no timer; silent under the terminal gate.
        if (!isSessionInvalidated()) void connectionMonitor.noteForeground();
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
        if (!isSessionInvalidated()) {
          void networkPermission.onAppActive();
          void connectionMonitor.noteForeground();
        }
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

  // Everything below this point up to the `boot` early returns must be a hook
  // or a dependency of one: a hook declared after an early return runs only on
  // some renders, and React throws when the hook count changes between them
  // (`boot` starts as "loading", so cold start would hit exactly that).
  const vault = vaultUi.vault;
  const lock = vaultUi.lock;
  const locked = lock !== null || vault === "locked";
  const pendingPushTarget = pushTargetState.target;

  function beginDeletionProbe() {
    deletionProbeCountRef.current += 1;
    setDeletionProbePending(true);
  }

  function endDeletionProbe() {
    deletionProbeCountRef.current = Math.max(
      0,
      deletionProbeCountRef.current - 1,
    );
    if (deletionProbeCountRef.current === 0) {
      setDeletionProbePending(false);
    }
  }

  // Foreground recovery: re-read the deletion status only when no root gate
  // is mounted; an active/recovery gate owns its own foreground refresh.
  useEffect(() => {
    if (boot !== "ready" || deleteGateStateBlocking) {
      return undefined;
    }
    let active = true;
    let lastActive = platform.getAppState() === "active";
    let lastVisible =
      typeof document !== "undefined"
        ? document.visibilityState === "visible"
        : true;
    let checking = false;
    const check = () => {
      if (!active || checking || deleteGateRef.current.kind !== "idle") {
        return;
      }
      checking = true;
      void readAccountDeleteGate(core).then((gate) => {
        checking = false;
        if (!active || deleteGateRef.current.kind !== "idle") {
          return;
        }
        if (gate.kind === "completed") {
          clearVoicePlayed();
          setDeleteGate({ kind: "idle" });
          resetAfterErase();
        } else if (gate.kind !== "idle") {
          setDeleteGate(gate);
        }
      });
    };
    const stop = platform.subscribeAppState((state) => {
      const next = state === "active";
      if (next && !lastActive) {
        check();
      }
      lastActive = next;
    });
    const onVisibility = () => {
      if (typeof document === "undefined") {
        return;
      }
      const next = document.visibilityState === "visible";
      if (next && !lastVisible) {
        check();
      }
      lastVisible = next;
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      active = false;
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [boot, core, deleteGateStateBlocking, platform]);

  // A lock does not end a deletion session: status is lockable, so a lock
  // landing during an in-page phase still promotes the root gate (and keeps
  // 4409 / lock screens from hiding the recovery path).
  useEffect(() => {
    if (boot !== "ready" || !locked || deleteGateStateBlocking) {
      return undefined;
    }
    let active = true;
    let finished = false;
    beginDeletionProbe();
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      endDeletionProbe();
    };
    void readAccountDeleteGate(core).then((gate) => {
      if (!active) {
        return;
      }
      finish();
      if (deleteGateRef.current.kind !== "idle") {
        return;
      }
      if (gate.kind === "completed") {
        clearVoicePlayed();
        setDeleteGate({ kind: "idle" });
        resetAfterErase();
      } else if (gate.kind !== "idle") {
        setDeleteGate(gate);
      }
    });
    return () => {
      active = false;
      finish();
    };
  }, [boot, core, deleteGateStateBlocking, locked]);

  // A terminal 4409 during an in-flight deletion must not outrank progress or
  // recovery: query the lockable status and promote the deletion gate.
  useEffect(() => {
    if (boot !== "ready" || !sessionInvalidated || deleteGateStateBlocking) {
      return undefined;
    }
    let active = true;
    let finished = false;
    beginDeletionProbe();
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      endDeletionProbe();
    };
    void readAccountDeleteGate(core).then((gate) => {
      if (!active) {
        return;
      }
      finish();
      if (deleteGateRef.current.kind !== "idle") {
        return;
      }
      if (gate.kind === "completed") {
        clearVoicePlayed();
        setDeleteGate({ kind: "idle" });
        resetAfterErase();
      } else if (gate.kind !== "idle") {
        setDeleteGate(gate);
      }
    });
    return () => {
      active = false;
      finish();
    };
  }, [boot, core, deleteGateStateBlocking, sessionInvalidated]);

  // The gate forbids re-entering the terms deletion page or any root overlay.
  useEffect(() => {
    if (deleteGateBlocking) {
      setTermsDeleteOpen(false);
    }
  }, [deleteGateBlocking]);

  useEffect(() => {
    if (vault === "uninitialized" && sessionInvalidated && !deleteGateBlocking) {
      clearSessionInvalidation();
    }
  }, [deleteGateBlocking, sessionInvalidated, vault]);

  // The banner speaks for a signed-in, unlocked, foreground session only, and
  // never shares the screen with the network-failed notice. It also waits for
  // `settled`: a cold-start seed can still hold the previous offline state
  // while the stream is reconnecting, and that seed must not flash the banner
  // before the first live event (or the 4 s silence window). A failed
  // automatic probe is its own offline judgment: the banner is the first
  // surface and tapping it opens the neutral dialog.
  const networkBlocked =
    networkPermissionView.state === "blocked" &&
    connectionView.state !== "connected";
  const banner = connectionBanner(connectionView) || networkBlocked;
  const bannerVisible =
    banner &&
    (connectionView.settled === true || networkBlocked) &&
    !sessionInvalidated &&
    !deleteGateBlocking &&
    !locked &&
    vault === "unlocked" &&
    sessionView.loggedIn &&
    appActiveState &&
    pageVisible &&
    !networkPermissionView.dialogOpen &&
    !permissionSetupActive &&
    !(homeVisible && networkFailed) &&
    chatsRootActive;

  // Page-level pull-to-retry: the banner only reports status, and a downward
  // drag from anywhere on the page moves the body. The gesture machine lives in
  // pullGesture.ts; the drag writes the body's transform straight to the DOM,
  // so a moving finger never re-renders the tree per frame — React only carries
  // the tier (banner text and class).
  const [pullTier, setPullTier] = useState({ active: false, armed: false });
  const pullRef = useRef<PullGestureState>(INITIAL_PULL_GESTURE);
  const appRootRef = useRef<HTMLDivElement | null>(null);
  const pageBodyRef = useRef<HTMLDivElement | null>(null);
  // The scroll container under the press, re-read on every move: a gesture
  // that starts scrolling can never become a pull.
  const pullScrollRef = useRef<HTMLElement | null>(null);

  // E3 scan overlay. It lives at the app root, not inside the New page: the
  // camera preview is a native view under the WebView, so the page, the tab
  // bar and the body background step aside (the `scanning` class) rather than
  // being painted over. A lock, a wipe or the lock screen takes it down.
  const [scanOpen, setScanOpen] = useState(false);
  /** Address handed back by a scan; the New page writes it once and consumes it. */
  const [scannedAddress, setScannedAddress] = useState<string | null>(null);
  /** Bumped when the manual-entry path should focus the New page's field. */
  const [addressFocusRequest, setAddressFocusRequest] = useState(0);
  /**「地址已识别」after a successful scan; cleared after 2 s. */
  const [scanToast, setScanToast] = useState<string | null>(null);
  const scanToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (scanToastTimer.current !== null) {
        clearTimeout(scanToastTimer.current);
        scanToastTimer.current = null;
      }
    },
    [],
  );
  const scanVisible = scanOpen && !locked && vault === "unlocked";
  const scanActive = scanVisible && !sessionInvalidated && !deleteGateBlocking;

  useEffect(() => {
    const root = document.documentElement;
    if (!scanActive) {
      root.classList.remove("scanning");
      return;
    }
    root.classList.add("scanning");
    return () => root.classList.remove("scanning");
  }, [scanActive]);

  /**
   * Fail closed on every exit: the camera never keeps running behind a lock
   * screen, and a late scan callback must not reach a closed overlay. The
   * adapter's stop is idempotent, so extra calls are harmless.
   */
  const stopScan = useCallback(() => {
    void platform.scanStop?.().catch(() => undefined);
  }, [platform]);

  const scanWasVisible = useRef(false);
  useEffect(() => {
    if (scanActive) {
      scanWasVisible.current = true;
      return;
    }
    if (scanWasVisible.current) {
      scanWasVisible.current = false;
      stopScan();
    }
  }, [scanActive, stopScan]);

  useEffect(() => {
    // The overlay cannot outlive the unlocked page state it was opened from,
    // even though the lock screen itself renders above it. Soft lock, hard
    // lock, a wipe and a terminal session end all land here.
    if (!scanActive && scanOpen) {
      setScanOpen(false);
    }
  }, [scanActive, scanOpen]);

  // A terminal session end closes every root overlay and runtime activity at
  // once; persisted vault data and drafts are left for the shell's lock path.
  useEffect(() => {
    if (!sessionInvalidated) {
      return;
    }
    syncCursor.clear();
    abortOutbox("logout");
    clearVoicePlayed();
    clearSessionView();
    clearPendingPushTarget();
    permissionSetup.setupCancel();
    networkPermission.reset();
    setNetworkFailed(false);
    setTermsDeleteOpen(false);
    setMainSurfaceReady(false);
    setScanOpen(false);
    setScannedAddress(null);
    setScanToast(null);
    if (scanToastTimer.current !== null) {
      clearTimeout(scanToastTimer.current);
      scanToastTimer.current = null;
    }
    finishStrongPrompt();
    connectionMonitor.stop();
    void stopScan();
  }, [
    sessionInvalidated,
    clearPendingPushTarget,
    connectionMonitor,
    finishStrongPrompt,
    networkPermission,
    permissionSetup,
    stopScan,
  ]);

  useEffect(() => () => stopScan(), [stopScan]);

  /**
   * Judged once at pointerdown: the banner is showing a recoverable state and
   * the scroll ancestor recorded for this press sits at its top. A terminal
   * stop (offline with a closeCode) never pulls — the kernel's own reconnect
   * owns that case.
   */
  function canStartPull(): boolean {
    return (
      bannerVisible &&
      (pullRetryEnabled(connectionView) ||
        (networkBlocked && connectionView.closeCode === undefined)) &&
      atTopOf(pullScrollRef.current)
    );
  }

  /** Moves the page body and updates the tier only when it changes. */
  function syncPullVisual(rawPx: number): void {
    const next = pullBannerState(rawPx);
    if (pageBodyRef.current) {
      pageBodyRef.current.style.transform =
        next.offset > 0 ? `translateY(${next.offset}px)` : "";
    }
    setPullTier((current) =>
      current.active === next.active && current.armed === next.armed
        ? current
        : { active: next.active, armed: next.armed },
    );
  }

  /**
   * Releases the pull: drop the tier first (which removes `.dragging` and
   * restores the 160 ms transition), then clear the transform on the next
   * frame so the body eases home instead of snapping. A new gesture that
   * starts before that frame owns the transform itself.
   */
  function resetPullVisual(): void {
    setPullTier((current) =>
      current.active || current.armed
        ? { active: false, armed: false }
        : current,
    );
    requestAnimationFrame(() => {
      if (
        pageBodyRef.current &&
        pullRef.current.pointerId === null &&
        !pullRef.current.engaged
      ) {
        pageBodyRef.current.style.transform = "";
      }
    });
  }

  // The banner vanishes for reasons other than a finished gesture (lock, the
  // vault leaving unlocked, the page hiding, the permission dialog). Any pull
  // state left behind would resurface as a stale offset when it mounts again.
  useEffect(() => {
    if (bannerVisible) {
      return;
    }
    pullRef.current = INITIAL_PULL_GESTURE;
    pullScrollRef.current = null;
    if (pageBodyRef.current) {
      pageBodyRef.current.style.transform = "";
    }
    setPullTier((current) =>
      current.active || current.armed
        ? { active: false, armed: false }
        : current,
    );
  }, [bannerVisible]);

  // Touch input drives the pull through touch events, not pointer events:
  // with touch-action left alone, a vertical pan belongs to the browser, which
  // claims the gesture with pointercancel before the pull can engage. A
  // non-passive touchmove listener can preventDefault the moment the pull
  // engages, which both Chromium WebView and WKWebView honour — unlike the
  // directional touch-action values, which WKWebView does not implement.
  // Nothing is prevented before engaging, so taps (≤8 px jitter included) and
  // upward or non-top scrolls keep their native behaviour.
  useEffect(() => {
    const root = appRootRef.current;
    if (!root) {
      return;
    }
    const touchById = (
      list: TouchList,
      id: number,
    ): Touch | null => {
      for (const touch of Array.from(list)) {
        if (touch.identifier === id) {
          return touch;
        }
      }
      return null;
    };
    const onTouchStart = (event: TouchEvent) => {
      const current = pullRef.current.pointerId;
      if (current !== null && !touchById(event.touches, current)) {
        // The previous touch never reported its end (the shell can swallow a
        // touchend when the webview backgrounds): start from a clean state
        // instead of ignoring every later pull.
        pullRef.current = pullGestureEvent(pullRef.current, {
          type: "reset",
        }).state;
        pullScrollRef.current = null;
      }
      const touch = event.changedTouches[0];
      if (!touch) {
        return;
      }
      const single = event.touches.length === 1;
      if (single) {
        pullScrollRef.current = scrollableAncestor(event.target);
      }
      pullRef.current = pullGestureEvent(pullRef.current, {
        type: "down",
        pointerId: touch.identifier,
        x: touch.clientX,
        y: touch.clientY,
        canPull: single && canStartPull(),
        now: Date.now(),
      }).state;
    };
    const onTouchMove = (event: TouchEvent) => {
      const id = pullRef.current.pointerId;
      if (id === null) {
        return;
      }
      const touch = touchById(event.touches, id);
      if (!touch) {
        return;
      }
      const outcome = pullGestureEvent(pullRef.current, {
        type: "move",
        pointerId: touch.identifier,
        x: touch.clientX,
        y: touch.clientY,
        // Re-read the list position: once it scrolled, the pull is abandoned,
        // and a move the browser already claimed cannot start one.
        atTop: atTopOf(pullScrollRef.current),
        cancelable: event.cancelable,
      });
      pullRef.current = outcome.state;
      if (outcome.state.engaged) {
        // The pull owns this gesture now: stop the browser from scrolling it.
        event.preventDefault();
        syncPullVisual(outcome.state.rawPx);
      }
    };
    const finishTouch = (event: TouchEvent, cancelled: boolean) => {
      const id = pullRef.current.pointerId;
      if (id === null) {
        return;
      }
      const touch = touchById(event.changedTouches, id);
      if (!touch) {
        return;
      }
      const outcome = cancelled
        ? pullGestureEvent(pullRef.current, {
            type: "cancel",
            pointerId: touch.identifier,
          })
        : pullGestureEvent(pullRef.current, {
            type: "up",
            pointerId: touch.identifier,
            y: touch.clientY,
            now: Date.now(),
          });
      pullRef.current = outcome.state;
      pullScrollRef.current = null;
      if (outcome.state.pointerId === null) {
        resetPullVisual();
        if (outcome.probe) {
          void connectionMonitor.probeNow();
        }
      }
    };
    const onTouchEnd = (event: TouchEvent) => finishTouch(event, false);
    const onTouchCancel = (event: TouchEvent) => finishTouch(event, true);
    root.addEventListener("touchstart", onTouchStart, { passive: true });
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    root.addEventListener("touchend", onTouchEnd, { passive: true });
    root.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("touchcancel", onTouchCancel);
    };
    // `boot` matters: the loading early return renders without this root, so
    // the first mount has nothing to attach to. Re-run once the shell is ready.
    // `connectionView` matters: canStartPull depends on the live banner state.
  }, [bannerVisible, boot, connectionView]);

  // A mouse released outside the window may deliver no pointerup to the page
  // at all; the gesture would stay down until the next press. This window
  // listener finishes such a press as a cancel — same reset, no probe. A
  // press the root already handled is a no-op here, because its handler runs
  // first and clears the pointer id.
  useEffect(() => {
    const abandon = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        return;
      }
      if (pullRef.current.pointerId !== event.pointerId) {
        return;
      }
      pullRef.current = pullGestureEvent(pullRef.current, {
        type: "cancel",
        pointerId: event.pointerId,
      }).state;
      pullScrollRef.current = null;
      resetPullVisual();
    };
    window.addEventListener("pointerup", abandon);
    window.addEventListener("pointercancel", abandon);
    return () => {
      window.removeEventListener("pointerup", abandon);
      window.removeEventListener("pointercancel", abandon);
    };
  }, []);

  // D36 single owner of the iOS edge-swipe allowed flag. Fail closed on boot,
  // lock, background/visibility, app-level overlays and excluded routes.
  const edgeSwipeGlobalBlocked =
    sessionInvalidated ||
    deleteGateBlocking ||
    termsGateVisible(termsRecord ?? undefined) ||
    termsDeleteOpen ||
    scanActive ||
    strongOpen ||
    networkPermissionView.dialogOpen ||
    permissionSetupActive;
  const edgeSwipeAllowed = deriveEdgeSwipeAllowed({
    supported: edgeSwipeRuntime.supported,
    ready: boot === "ready",
    unlocked: vault === "unlocked" && !locked,
    foreground: appActiveState && pageVisible,
    globalBlocked: edgeSwipeGlobalBlocked,
    routeCovered: edgeSwipeRoute.covered,
    surfaceBlocked: edgeSwipeRoute.blocked,
  });
  useEdgeSwipeBack(edgeSwipeRuntime, edgeSwipeAllowed);

  if (boot === "failed") {
    return (
      <SystemBarsProvider>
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
      </SystemBarsProvider>
    );
  }

  if (boot === "loading") {
    return (
      <SystemBarsProvider>
        <div className="keel-app">
          <div className="page">
            <div className="content" />
          </div>
        </div>
      </SystemBarsProvider>
    );
  }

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
    clearAllOnWipe();
    clearSoftLockAttempt();
    onboardingCreatedRef.current = false;
    clearPendingPushTarget();
    permissionSetup.setupCancel();
    clearPermissionGuideState();
    setDeleteGate({ kind: "idle" });
    syncCursor.clear();
    discardOutbox();
    resetPromptForUninitialized();
    setTermsDeleteOpen(false);
    void core.termsStatus().then(setTermsRecord).catch(() => undefined);
    networkPermission.reset();
    setNetworkFailed(false);
    clearSessionView();
    clearSessionInvalidation();
    dispatch({ type: "status", state: "uninitialized" });
    setBioInvalid(false);
  }

  return (
    <SystemBarsProvider>
      <PlatformProvider adapter={platform}>
      <div
      className="keel-app"
      ref={appRootRef}
      onPointerDown={(event) => {
        // Touch is driven by the native touch listeners above; pointer events
        // here serve mouse and pen only.
        if (event.pointerType === "touch") {
          return;
        }
        if (pullRef.current.pointerId === event.pointerId) {
          // A missed pointerup (window blur, devtools) left the old gesture
          // behind; a fresh press starts clean.
          pullRef.current = pullGestureEvent(pullRef.current, {
            type: "reset",
          }).state;
        }
        pullScrollRef.current = scrollableAncestor(event.target);
        const down = pullGestureEvent(pullRef.current, {
          type: "down",
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          canPull: canStartPull(),
          now: Date.now(),
        });
        pullRef.current = down.state;
      }}
      onPointerMove={(event) => {
        if (event.pointerType === "touch") {
          return;
        }
        const outcome = pullGestureEvent(pullRef.current, {
          type: "move",
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          atTop: atTopOf(pullScrollRef.current),
          cancelable: event.cancelable,
        });
        pullRef.current = outcome.state;
        if (outcome.capture) {
          // Engaged: the drag owns the pointer so it keeps tracking when the
          // cursor leaves the page (Option A — the press itself never
          // captures, so an ordinary click keeps its target).
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // A synthetic or already-released pointer cannot be captured.
          }
        }
        if (outcome.state.engaged) {
          syncPullVisual(outcome.state.rawPx);
        }
      }}
      onPointerOut={(event) => {
        // The pointer left the page mid-gesture (or left the window): capture
        // it so the drag keeps reporting here instead of stalling outside
        // (Option A). Child-to-child moves stay inside the root and are not a
        // leave.
        if (event.pointerType === "touch") {
          return;
        }
        if (pullRef.current.pointerId !== event.pointerId) {
          return;
        }
        const to = event.relatedTarget;
        if (to instanceof Node && event.currentTarget.contains(to)) {
          return;
        }
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // A synthetic pointer that already ended cannot be captured.
        }
      }}
      onPointerUp={(event) => {
        if (event.pointerType === "touch") {
          return;
        }
        const outcome = pullGestureEvent(pullRef.current, {
          type: "up",
          pointerId: event.pointerId,
          y: event.clientY,
          now: Date.now(),
        });
        pullRef.current = outcome.state;
        if (outcome.state.pointerId === null) {
          pullScrollRef.current = null;
          resetPullVisual();
          if (outcome.probe) {
            void connectionMonitor.probeNow();
          }
        }
      }}
      onPointerCancel={(event) => {
        // pointercancel cancels regardless of its target: the pointer itself
        // was taken away, so there is no `self` judgment here.
        if (event.pointerType === "touch") {
          return;
        }
        const outcome = pullGestureEvent(pullRef.current, {
          type: "cancel",
          pointerId: event.pointerId,
        });
        pullRef.current = outcome.state;
        if (outcome.state.pointerId === null) {
          pullScrollRef.current = null;
          resetPullVisual();
        }
      }}
      onLostPointerCapture={(event) => {
        // Only a loss that targeted the root counts: a child's capture moving
        // to the root bubbles its own lostpointercapture up here, which is the
        // transfer we asked for, not a cancel. After a pointerup this is a
        // no-op, so an engaged pull probes once.
        if (event.pointerType === "touch") {
          return;
        }
        const outcome = pullGestureEvent(pullRef.current, {
          type: "lost",
          pointerId: event.pointerId,
          self: event.target === event.currentTarget,
        });
        pullRef.current = outcome.state;
        if (outcome.state.pointerId === null) {
          pullScrollRef.current = null;
          resetPullVisual();
        }
      }}
      onClickCapture={(event) => {
        // Swallow only the click this gesture produced: an engaged release
        // within its 600 ms window. Keyboard activation (detail 0) and
        // ordinary taps are untouched.
        if (
          event.detail > 0 &&
          !shouldActivateOnClick(pullRef.current.lastPointerUpAt, Date.now())
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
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
        if (!bannerVisible) {
          return null;
        }
        // One red line: the whole-page pull swaps the copy and, past the
        // threshold, the warning icon for the processing ring. A terminal stop
        // (closeCode) keeps the banner but fixes the copy and never pulls.
        // role="status" announces the change; no aria-live region is added.
        const probing = connectionView.probing === true;
        const terminal = connectionView.closeCode !== undefined;
        // Armed and probing share one svg node (no key, same element), so the
        // rotation continues when the finger lifts instead of restarting.
        // A terminal stop outranks the probe feedback: it means no further
        // automatic reconnect, so the ring must not keep spinning.
        const spinning = !terminal && (pullTier.armed || probing);
        const label = terminal
          ? t.connection.offlineTerminal
          : probing
            ? t.connection.reconnecting
            : pullTier.armed
              ? t.connection.releaseHint
              : pullTier.active
                ? t.connection.pullHint
                : t.connection.offline;
        const bannerClass = `connection-banner${
          terminal ? " is-terminal" : spinning ? " is-armed" : ""
        }`;
        return (
          <div className={bannerClass} role="status">
            <button
              className="connection-banner-trigger"
              type="button"
              onClick={() => networkPermission.open()}
            >
              <svg
                className={spinning ? "banner-spinner" : undefined}
                viewBox={spinning ? "0 0 18 18" : "0 0 24 24"}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                aria-hidden="true"
              >
                {spinning ? (
                  <circle
                    cx={9}
                    cy={9}
                    r={7}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeDasharray="30 14"
                  />
                ) : (
                  <>
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 10.5v5" />
                    <path d="M12 7.6h.01" />
                  </>
                )}
              </svg>
              <span>{label}</span>
            </button>
          </div>
        );
      })()}
      <div
        ref={pageBodyRef}
        className={`page-body${pullTier.active ? " dragging" : ""}`}
      >
      {deleteGateBlocking ? (
        <AccountDeletionGate
          core={core}
          t={t}
          initialGate={deleteGate}
          onCompleted={resetAfterErase}
          onIdle={() => setDeleteGate({ kind: "idle" })}
        />
      ) : vault === "uninitialized" ? (
        <Onboarding
          core={core}
          t={t}
          termsStatus={termsRecord}
          onVaultCreated={() => {
            onboardingCreatedRef.current = true;
          }}
          acceptTerms={async (request) => {
            const record = await core.termsAccept(request);
            setTermsRecord(record);
            return record;
          }}
          onComplete={(address) => {
            onboardingCreatedRef.current = false;
            writePermissionGuidePending(address);
            // A brand-new vault never inherits an in-process outbox.
            discardOutbox();
            dispatch({ type: "explicit-unlock" });
          }}
        />
      ) : sessionInvalidated && sessionInvalidation ? (
        <SessionEndedScreen
          core={core}
          t={t}
          invalidated={sessionInvalidation}
          bioInvalid={bioInvalid}
          status={vaultStatus}
          onVerified={(next) => {
            applyVaultStatus(next);
            dispatch({ type: "explicit-unlock" });
          }}
          onSignedIn={() => {
            onboardingCreatedRef.current = false;
            clearSessionInvalidation({ reloginSucceeded: true });
            syncCursor.clear();
            void refreshSessionView(core);
          }}
          onUninitialized={resetAfterErase}
        />
      ) : locked ? (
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
            onboardingCreatedRef.current = false;
            // Resume only on the same account; a different vault (wipe or
            // account restart) drops the queue instead of carrying bubbles.
            void core
              .sessionStatus()
              .then((session) => finishOutboxUnlock(session.address ?? null))
              .catch(() => finishOutboxUnlock(null));
            dispatch({ type: "explicit-unlock" });
          }}
          onResetToOnboarding={() => {
            // A duress wipe erased the vault: nothing may carry into the
            // next one (same reset as `resetAfterErase`, minus the deletion
            // gate owned by the shell).
            clearAllOnWipe();
            clearSoftLockAttempt();
            onboardingCreatedRef.current = false;
            clearPendingPushTarget();
            permissionSetup.setupCancel();
            clearPermissionGuideState();
            syncCursor.clear();
            clearVoicePlayed();
            discardOutbox();
            resetPromptForUninitialized();
            setTermsDeleteOpen(false);
            void core.termsStatus().then(setTermsRecord).catch(() => undefined);
            networkPermission.reset();
            setNetworkFailed(false);
            clearSessionView();
            clearSessionInvalidation();
            dispatch({ type: "status", state: "uninitialized" });
            setBioInvalid(false);
          }}
          onLockRetried={() =>
            dispatch({ type: "harden", fallback: "manual" })
          }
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
          onVaultTerminalState={(state) => {
            if (state === "uninitialized") {
              resetAfterErase();
              return;
            }
            // Adopt the authoritative terminal state immediately, then let
            // the existing reconcile read biometrics and confirm the reason.
            clearAllOnWipe();
            dispatch({ type: "status", state: "locked" });
            void reconcile();
          }}
          onLocked={() => {
            clearPendingPushTarget();
            dispatch({ type: "lock-self", reason: "manual", failed: false });
          }}
          appVersion={appVersion}
          appBuild={appBuild}
          onScanRequest={() => setScanOpen(true)}
          scannedAddress={scannedAddress}
          onScannedConsumed={() => setScannedAddress(null)}
          addressFocusRequest={addressFocusRequest}
          vaultInteractive={unlockedNow}
          pushPrompt={pushPromptController}
          pendingPushTarget={pendingPushTarget}
          onPendingPushTargetHandled={handlePendingPushTargetHandled}
          onAuthFailed={clearPendingPushTarget}
          modalOpen={strongOpen || permissionSetupActive}
          onMainSurfaceChange={setMainSurfaceReady}
          onChatsRootActiveChange={setChatsRootActive}
          onEdgeSwipeRouteChange={handleEdgeSwipeRouteChange}
        />
      )}
      </div>
      {!sessionInvalidated &&
      !deleteGateBlocking &&
      !locked &&
      vault === "unlocked" &&
      !scanActive &&
      !permissionSetupActive &&
      networkPermissionView.dialogOpen ? (
        <NetworkUnreachableDialog
          t={t}
          onRetry={() => void networkPermission.retry()}
          onLater={() => networkPermission.dismiss()}
        />
      ) : null}
      <PermissionSetup
        setup={permissionSetup}
        t={t}
        platformKind={platform.kind}
      />
      {scanActive ? (
        <ScanOverlay
          t={t}
          core={core}
          ownAddress={sessionView.address || null}
          onClose={() => setScanOpen(false)}
          onManual={() => {
            setScanOpen(false);
            setAddressFocusRequest((tick) => tick + 1);
          }}
          onScanned={(address) => {
            // Success path: the field gets the display (uppercase) form, the
            // old outcome clears via the writeback, and nothing is sent.
            setScanOpen(false);
            setScannedAddress(displayAddress(address));
            setScanToast(t.scan.success);
            if (scanToastTimer.current !== null) {
              clearTimeout(scanToastTimer.current);
            }
            scanToastTimer.current = setTimeout(() => {
              scanToastTimer.current = null;
              setScanToast(null);
            }, 2000);
          }}
        />
      ) : null}
      {scanToast !== null && !sessionInvalidated && !deleteGateBlocking ? (
        <div className="ob-toast" role="status" aria-live="polite">
          {scanToast}
        </div>
      ) : null}
      {strongOpen && !sessionInvalidated && !deleteGateBlocking ? (
        <div
          className="sheet-wrap push-prompt-wrap"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget && !strongBusyRef.current) {
              dismissStrongPrompt();
            }
          }}
        >
          <div
            ref={strongDialogRef}
            className="sheet sheet-dock push-prompt-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="keel-push-prompt-title"
            aria-describedby="keel-push-prompt-body"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="keel-push-prompt-title">{t.pushPrompt.strongTitle}</h2>
            <p id="keel-push-prompt-body" className="hint">
              {t.pushPrompt.strongBody}
            </p>
            {strongError ? (
              <p className="lock-error" role="alert">
                {strongError}
              </p>
            ) : null}
            <div className="push-prompt-actions">
              <button
                className="primary"
                type="button"
                disabled={strongBusy}
                onClick={() => void acceptStrongPrompt()}
              >
                {t.pushPrompt.strongPrimary}
              </button>
              <button
                className="ghost"
                type="button"
                disabled={strongBusy}
                onClick={dismissStrongPrompt}
              >
                {t.pushPrompt.strongSecondary}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      </div>
      </PlatformProvider>
    </SystemBarsProvider>
  );
}
