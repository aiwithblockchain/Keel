import { exit, onBackButtonPress } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import type {
  AppState,
  NotificationPermission,
  PermissionKind,
  PlatformAdapter,
  SafeAreaInsets,
} from "@keel/contracts";
import { createBackRouter } from "@keel/ui/backRouter";

import { permissionStatus } from "./permissionStatus.ts";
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
  }
}

const insets: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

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
export function createAndroidPlatform(): PlatformAdapter {
  const appStateListeners = new Set<(state: AppState) => void>();
  let attached = false;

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

  const appState = (): AppState =>
    typeof document !== "undefined" && document.visibilityState === "hidden"
      ? "background"
      : "active";

  const onVisibilityChange = () => {
    const state = appState();
    for (const listener of appStateListeners) {
      listener(state);
    }
  };

  async function fetchPermission(
    kind: PermissionKind,
  ): Promise<PermissionStateShape> {
    try {
      const [stateKind, status, supported, canRequest] = await invoke<
        [string, string, boolean, boolean]
      >("permission_get", { kind });
      return permissionState(stateKind, status, supported, canRequest);
    } catch {
      return { kind, status: "unknown", supported: false, canRequest: false };
    }
  }

  async function requestPermissionState(
    kind: PermissionKind,
  ): Promise<PermissionStateShape> {
    try {
      const [stateKind, status, supported, canRequest] = await invoke<
        [string, string, boolean, boolean]
      >("permission_request", { kind });
      return permissionState(stateKind, status, supported, canRequest);
    } catch {
      return { kind, status: "unknown", supported: false, canRequest: false };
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
      return appState();
    },
    subscribeAppState(listener) {
      appStateListeners.add(listener);
      if (!attached && typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
        attached = true;
      }
      return () => {
        appStateListeners.delete(listener);
        if (attached && appStateListeners.size === 0) {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          attached = false;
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
      return insets;
    },
    subscribeSafeAreaInsets() {
      return () => undefined;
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
