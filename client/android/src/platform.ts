import { exit, onBackButtonPress } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppState,
  NotificationPermission,
  PasteMenuAnchor,
  PermissionKind,
  PlatformAdapter,
  SystemBarStyle,
} from "@keel/contracts";
import { createBackRouter } from "@keel/ui/backRouter";

import { permissionStatus } from "./permissionStatus.ts";
import {
  liveSafeAreaInsets,
  subscribeSafeAreaInsets as subscribeAndroidSafeAreaInsets,
} from "./safeArea.ts";
import {
  scanSetTorch,
  scanStart,
  scanStop,
  scanSupported,
  scanTorchCapable,
  subscribeScanError,
  subscribeScanResult,
} from "./scanner.ts";
import {
  getVoiceRouteCapabilities,
  proximityEnable,
  releaseAudio,
  setVoiceRoute,
  subscribeVoiceRoute,
} from "./voiceRoute.ts";

declare global {
  interface Window {
    /**
     * Native back seam installed by the Android shell. The native dispatcher
     * calls it synchronously and treats `true` as "a handler consumed the
     * press"; a missing function or `false` falls through to native back.
     */
    __keelBack?: () => boolean;
    /**
     * Native system-bar seam installed by the Android shell before page
     * scripts run. Synchronous and best-effort; a missing or throwing bridge
     * is ignored by the adapter.
     */
    keelSystemBars?: {
      setDark?: (dark: boolean) => void;
    };
    /**
     * Native paste callout seam installed by the Android shell before page
     * scripts run. Synchronous and best-effort; a missing or throwing bridge
     * is ignored by the adapter. Coordinates are viewport CSS pixels (dp).
     */
    keelPasteMenu?: {
      present?: (
        x: number,
        y: number,
        width: number,
        height: number,
        sourceX: number,
        sourceY: number,
      ) => void;
    };
  }
}

type PermissionStateShape = Awaited<
  ReturnType<PlatformAdapter["getPermission"]>
>;

function permissionState(
  stateKind: string,
  status: string,
  supported: boolean,
  canRequest: boolean,
): PermissionStateShape {
  return {
    kind: stateKind as PermissionStateShape["kind"],
    status: permissionStatus(status),
    supported,
    canRequest,
  };
}

/** Fail-closed result for an unsupported or malformed permission bridge answer. */
export function permissionFallback(kind: PermissionKind): PermissionStateShape {
  return { kind, status: "unknown", supported: false, canRequest: false };
}

/**
 * Rebuilds the contract PermissionState from the shell's flat
 * `[kind, status, supported, canRequest]` tuple. Any malformed, misaligned or
 * mismatched-kind tuple fails closed to the unsupported/unknown shape.
 */
export function parsePermissionTuple(
  kind: PermissionKind,
  raw: unknown,
): PermissionStateShape {
  if (!Array.isArray(raw) || raw.length !== 4) {
    return permissionFallback(kind);
  }
  const [stateKind, status, supported, canRequest] = raw;
  if (
    stateKind !== kind ||
    typeof status !== "string" ||
    typeof supported !== "boolean" ||
    typeof canRequest !== "boolean"
  ) {
    return permissionFallback(kind);
  }
  return permissionState(stateKind, status, supported, canRequest);
}

/** Maps the permission-center status onto the push contract's three states. */
function toNotificationPermission(
  state: PermissionStateShape,
): NotificationPermission {
  switch (state.status) {
    case "granted":
    case "limited":
      return "granted";
    case "denied":
    case "restricted":
      return "denied";
    default:
      return "undetermined";
  }
}

/**
 * Android shell platform adapter. Push permission and system permission
 * prompts are bridged by the core later; until then this reports the WebView's
 * own state and treats navigation/deep links as not wired.
 */
const APP_ACTIVE_EVENT = "keel:app-active";
const APP_BACKGROUND_EVENT = "keel:app-background";

/** The Tauri calls the AppState subscription needs; injectable for tests. */
export interface AppStateEvents {
  listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn>;
  /**
   * Asks the core to re-emit the current authoritative AppState after both
   * listeners have attached. Closes the late-listener window where an active
   * signal was emitted before registration and dedupe would otherwise swallow
   * later non-forced refreshes.
   */
  requestReplay?: () => Promise<unknown>;
}

const defaultAppStateEvents: AppStateEvents = {
  listen: <T>(event: string, handler: (event: { payload: T }) => void) =>
    listen<T>(event, (received) => handler({ payload: received.payload })),
  requestReplay: () => invoke("app_state_replay"),
};

let latestAppStateReady: (() => Promise<void>) | null = null;

/**
 * Resolves once the current Android platform's AppState listeners have
 * finished registering. Rejects if an active listener registration fails so
 * `whenUiEventsReady` cannot mistake a broken bridge for readiness; the next
 * call retries registration. A promise belonging to a detached or superseded
 * generation resolves without reporting a failure.
 */
export function whenAppStateReady(): Promise<void> {
  return latestAppStateReady ? latestAppStateReady() : Promise.resolve();
}

export function createAndroidPlatform(
  appStateEvents: AppStateEvents = defaultAppStateEvents,
): PlatformAdapter {
  const appStateListeners = new Set<(state: AppState) => void>();
  // Fail closed until the native lifecycle reports an authoritative signal:
  // initial state is background, and `document.visibilityState` is not an
  // AppState authority (Android WebView visibility can stay visible behind a
  // system cover or while the Activity is paused).
  let appState: AppState = "background";
  let appStateAttached = false;
  let appStateGeneration = 0;
  let releaseAppActive: UnlistenFn | null = null;
  let releaseAppBackground: UnlistenFn | null = null;
  let appStateReady: Promise<void> = Promise.resolve();
  let finalizeReady: ((failure?: Error) => void) | null = null;

  // Last tone forwarded to the native bridge; repeated identical requests are
  // no-ops so re-renders cannot churn system bars. Per adapter instance.
  let lastSystemBarDark: boolean | null = null;

  const notifyAppState = (state: AppState) => {
    // Kotlin reports `background` from pause, stop (backstop) and detach;
    // duplicates are intentional fail-closed behavior. Re-notifying keeps the
    // state background and is idempotent for subscribers: no listener is
    // re-registered and no other side effect is triggered.
    appState = state;
    for (const listener of [...appStateListeners]) {
      listener(state);
    }
  };

  const clearAppStateListeners = () => {
    const active = releaseAppActive;
    releaseAppActive = null;
    active?.();
    const background = releaseAppBackground;
    releaseAppBackground = null;
    background?.();
  };

  const requestAppStateReplay = () => {
    const request = appStateEvents.requestReplay;
    if (!request) {
      return;
    }
    try {
      void Promise.resolve(request()).catch(() => undefined);
    } catch {
      // Best effort: normal AppState events still drive later transitions.
    }
  };

  const attachAppState = () => {
    if (appStateAttached) {
      return;
    }
    appStateAttached = true;
    const generation = ++appStateGeneration;
    let remaining = 2;
    let resolveReady = () => {};
    let rejectReady = (_failure: Error) => {};
    let finished = false;
    const finish = (failure?: Error) => {
      if (finished) {
        return;
      }
      finished = true;
      if (finalizeReady === finish) {
        finalizeReady = null;
      }
      if (failure) {
        rejectReady(failure);
      } else {
        resolveReady();
      }
    };
    appStateReady = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Keep a no-op handler attached so a failed registration that nobody is
    // currently awaiting cannot surface as an unhandled rejection. Callers of
    // the original promise still observe the rejection, so readiness is never
    // reported as successful on failure.
    void appStateReady.catch(() => undefined);
    finalizeReady = finish;
    const attachOne = (
      event: string,
      state: AppState,
      setRelease: (unlisten: UnlistenFn) => void,
    ) => {
      let failed = false;
      let registration: Promise<UnlistenFn>;
      try {
        registration = Promise.resolve(
          appStateEvents.listen(event, () => {
            if (!appStateAttached || generation !== appStateGeneration) {
              return;
            }
            notifyAppState(state);
          }),
        );
      } catch {
        registration = Promise.reject(new Error("listen threw"));
      }
      void registration
        .then((unlisten) => {
          if (appStateAttached && generation === appStateGeneration) {
            setRelease(unlisten);
          } else {
            unlisten();
          }
        })
        .catch(() => {
          if (!appStateAttached || generation !== appStateGeneration) {
            return;
          }
          failed = true;
          console.warn(`[keel] listen failed: ${event}`);
          appStateAttached = false;
          appStateGeneration += 1;
          clearAppStateListeners();
          // Reject the readiness promise rather than resolving it: the
          // AppState bridge is not attached, so callers must not report ready.
          finish(new Error(`AppState listen failed: ${event}`));
        })
        .finally(() => {
          if (failed) {
            return;
          }
          remaining -= 1;
          if (remaining <= 0) {
            finish();
            if (appStateAttached && generation === appStateGeneration) {
              // Both real listeners are registered now: recover any
              // authoritative state emitted before they attached.
              requestAppStateReplay();
            }
          }
        });
    };
    attachOne(APP_ACTIVE_EVENT, "active", (unlisten) => {
      releaseAppActive = unlisten;
    });
    attachOne(APP_BACKGROUND_EVENT, "background", (unlisten) => {
      releaseAppBackground = unlisten;
    });
  };

  const detachAppState = () => {
    appStateGeneration += 1;
    appStateAttached = false;
    clearAppStateListeners();
    // A detach is not a registration failure: resolve the old promise so an
    // in-flight waiter does not hang, and a late rejection from this
    // generation is ignored by the generation checks above.
    finalizeReady?.();
  };

  const whenReady = () => {
    if (!appStateAttached) {
      // Retry after a failed registration (or attach again after a detach);
      // this keeps `whenUiEventsReady` from waiting on a dead registration.
      // The failed attempt already rejected its own promise; this call starts
      // a fresh registration and returns the new readiness promise.
      attachAppState();
    }
    return appStateReady;
  };
  latestAppStateReady = whenReady;

  // Start listening as soon as the platform exists, not on first subscriber:
  // the native page-load/init replay can arrive before React subscribes, and
  // a listener registered later would miss it.
  attachAppState();

  // One native listener shared by every subscriber: registering one per
  // subscriber let a handler that declined exit the app after another one had
  // already consumed the same press.
  const backRouter = createBackRouter((canGoBack) => {
    if (canGoBack) {
      window.history.back();
    } else {
      // The ACL grants core:app:allow-exit; a refusal must not surface as
      // an unhandled rejection.
      void exit(0).catch(() => undefined);
    }
  });
  // The native dispatcher is the newest, always-enabled back callback, so the
  // Tauri `onBackButtonPress` listener below no longer receives the press on
  // Android. Expose the router directly: `true` keeps the app, anything else
  // (missing, false, throw) lets native run its canGoBack/finish fallback.
  if (typeof window !== "undefined") {
    window.__keelBack = () => {
      try {
        return backRouter.tryDispatch();
      } catch {
        return false;
      }
    };
  }
  let backListener: (() => void) | null = null;
  let backAttaching = false;

  function attachBackListener() {
    if (backListener || backAttaching) {
      return;
    }
    backAttaching = true;
    void onBackButtonPress(({ canGoBack }) => backRouter.dispatch(canGoBack))
      .then((listener) => {
        backAttaching = false;
        if (backRouter.size === 0) {
          void listener.unregister();
          return;
        }
        backListener = () => {
          backListener = null;
          void listener.unregister();
        };
      })
      .catch(() => {
        backAttaching = false;
      });
  }

  async function fetchPermission(
    kind: PermissionKind,
  ): Promise<PermissionStateShape> {
    try {
      const raw = await invoke<unknown>("permission_get", { kind });
      return parsePermissionTuple(kind, raw);
    } catch {
      return permissionFallback(kind);
    }
  }

  async function requestPermissionState(
    kind: PermissionKind,
  ): Promise<PermissionStateShape> {
    try {
      const raw = await invoke<unknown>("permission_request", { kind });
      return parsePermissionTuple(kind, raw);
    } catch {
      return permissionFallback(kind);
    }
  }

  return {
    kind: "android",
    // Build-time switch: a production build always carries false at runtime;
    // the value cannot become true after the bundle is built. The typeof guard
    // keeps `node --test` working, where Vite define has not replaced the name.
    demoMode: typeof __KEEL_DEMO__ !== "undefined" && __KEEL_DEMO__ === true,
    async getNotificationPermission() {
      // Same native source as the permission center: Android WebView has no
      // Notification API, so its own state would always read undetermined.
      return toNotificationPermission(await fetchPermission("notifications"));
    },
    async requestNotificationPermission() {
      // Must reach the native prompt: without this the settings row fell
      // straight back to "undetermined" and never asked the OS.
      return toNotificationPermission(
        await requestPermissionState("notifications"),
      );
    },
    getAppState() {
      return appState;
    },
    subscribeAppState(listener) {
      appStateListeners.add(listener);
      if (!appStateAttached) {
        // A previous listen failure (or detach) cleared the attachment;
        // subscribing again retries so a transient failure does not leave this
        // subscriber without AppState updates forever.
        attachAppState();
      }
      let subscribed = true;
      return () => {
        if (!subscribed) {
          return;
        }
        subscribed = false;
        appStateListeners.delete(listener);
        if (appStateListeners.size === 0) {
          detachAppState();
        }
      };
    },
    subscribeBackButton(handler) {
      const unsubscribe = backRouter.subscribe(handler);
      attachBackListener();
      return () => {
        unsubscribe();
        if (backRouter.size === 0) {
          backListener?.();
        }
      };
    },
    subscribeDeepLink() {
      return () => undefined;
    },
    getSafeAreaInsets() {
      return liveSafeAreaInsets();
    },
    subscribeSafeAreaInsets(listener) {
      return subscribeAndroidSafeAreaInsets(listener);
    },
    setSystemBars(style: SystemBarStyle): void {
      const dark = style.dark === true;
      if (dark === lastSystemBarDark) {
        return;
      }
      try {
        if (typeof window === "undefined") {
          return;
        }
        const bridge = window.keelSystemBars;
        if (!bridge || typeof bridge.setDark !== "function") {
          return;
        }
        bridge.setDark(dark);
        lastSystemBarDark = dark;
      } catch {
        // Best-effort native chrome sync: a missing or throwing bridge is a no-op.
      }
    },
    presentPasteMenu(anchor: PasteMenuAnchor): void {
      try {
        if (typeof window === "undefined") {
          return;
        }
        const bridge = window.keelPasteMenu;
        if (!bridge || typeof bridge.present !== "function") {
          return;
        }
        const values = [
          anchor.x,
          anchor.y,
          anchor.width,
          anchor.height,
          anchor.sourceX,
          anchor.sourceY,
        ];
        if (!values.every((value) => Number.isFinite(value))) {
          return;
        }
        bridge.present(
          anchor.x,
          anchor.y,
          anchor.width,
          anchor.height,
          anchor.sourceX,
          anchor.sourceY,
        );
      } catch {
        // Best-effort native callout: a missing or throwing bridge leaves the
        // field fully usable.
      }
    },
    async clearClipboard() {
      try {
        await invoke("clipboard_clear");
      } catch {
        // Best effort: the native side may refuse while unfocused.
      }
    },
    async readClipboardText() {
      try {
        const text = await invoke<string | null>("clipboard_read_text");
        return typeof text === "string" ? text : null;
      } catch {
        // Android may refuse the read (e.g. no focus); the UI shows its own
        // failure hint.
        return null;
      }
    },
    // Permission center: the shell returns a flat [kind, status, supported,
    // canRequest] tuple (no serde on the Rust side); rebuild the contract
    // object here. Unknown/unsupported kinds are hidden by the UI.
    async getPermission(kind) {
      return fetchPermission(kind);
    },
    async requestPermission(kind) {
      return requestPermissionState(kind);
    },
    async openAppSettings(target) {
      try {
        return await invoke<boolean>("open_app_settings", {
          target: target ?? null,
        });
      } catch {
        return false;
      }
    },
    async saveImageToGallery(pngBase64, fileName) {
      try {
        return (
          (await invoke<boolean>("save_image", { pngBase64, fileName })) ===
          true
        );
      } catch {
        // Missing shell command, invalid payload or MediaStore failure all
        // fail closed; the UI shows its own failure notice.
        return false;
      }
    },
    // Camera scanning: the shell owns the camera session; frames never cross
    // into JS, only decoded text and start/no-frames errors.
    scanSupported,
    scanTorchCapable,
    scanStart,
    scanStop,
    scanSetTorch,
    subscribeScanResult,
    subscribeScanError,
    // Voice output routing: the shell owns AudioManager/focus/external
    // devices; the shared UI owns the routing state machine and <audio>.
    getVoiceRouteCapabilities,
    setVoiceRoute,
    proximityEnable,
    releaseAudio,
    subscribeVoiceRoute,
  };
}
