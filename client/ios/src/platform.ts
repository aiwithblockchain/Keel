import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppState,
  NotificationPermission,
  PermissionKind,
  PermissionState,
  PlatformAdapter,
} from "@keel/contracts";

import { liveSafeAreaInsets } from "./safeArea.ts";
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

const PERMISSION_KINDS: readonly PermissionKind[] = [
  "camera",
  "photos",
  "microphone",
  "notifications",
  "faceId",
  "cellularData",
];

/**
 * The contract's status set is closed. The shell sends strings, and a blind
 * cast would hand the semantic boundary to whatever spelling arrives, so any
 * value outside this whitelist is "unknown" (the read-failed path).
 */
export function toPermissionStatus(status: string): PermissionState["status"] {
  switch (status) {
    case "notDetermined":
    case "granted":
    case "denied":
    case "restricted":
    case "limited":
      return status;
    default:
      return "unknown";
  }
}

/** Same rule for the kind: an unrecognised name falls back to the requested one. */
export function toPermissionKind(
  stateKind: string,
  fallback: PermissionKind,
): PermissionKind {
  return (PERMISSION_KINDS as readonly string[]).includes(stateKind)
    ? (stateKind as PermissionKind)
    : fallback;
}

/**
 * Rebuilds the contract object from the shell tuple. An unrecognised kind is
 * forced unsupported: the permission row then hides instead of rendering a
 * row the UI cannot classify.
 */
export function permissionState(
  stateKind: string,
  status: string,
  supported: boolean,
  canRequest: boolean,
  fallbackKind: PermissionKind,
): PermissionState {
  const known = (PERMISSION_KINDS as readonly string[]).includes(stateKind);
  return {
    kind: toPermissionKind(stateKind, fallbackKind),
    status: toPermissionStatus(status),
    supported: supported && known,
    canRequest,
  };
}

const permissionFallback = (kind: PermissionKind): PermissionState => ({
  kind,
  status: "unknown",
  supported: false,
  canRequest: false,
});

/** Maps the permission-center status onto the push contract's three states. */
function toNotificationPermission(
  state: PermissionState,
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

async function fetchPermission(
  kind: PermissionKind,
): Promise<PermissionState> {
  try {
    const [stateKind, status, supported, canRequest] = await invoke<
      [string, string, boolean, boolean]
    >("permission_get", { kind });
    return permissionState(stateKind, status, supported, canRequest, kind);
  } catch {
    return permissionFallback(kind);
  }
}

async function requestPermissionState(
  kind: PermissionKind,
): Promise<PermissionState> {
  try {
    const [stateKind, status, supported, canRequest] = await invoke<
      [string, string, boolean, boolean]
    >("permission_request", { kind });
    return permissionState(stateKind, status, supported, canRequest, kind);
  } catch {
    return permissionFallback(kind);
  }
}

/**
 * iOS shell platform adapter.
 *
 * Mirrors the Android shell minus the back button (iOS has none). Notification
 * permission and the permission center read the same native source (the shell
 * commands); deep links are still not wired.
 */
export function createIosPlatform(): PlatformAdapter {
  const appStateListeners = new Set<(state: AppState) => void>();
  let attached = false;
  let appActiveAttached = false;
  // Bumped on every attach/detach so a listener promise that resolves after a
  // detach (or a newer attach) unlistens itself instead of replacing the
  // current release function.
  let appActiveGeneration = 0;
  let releaseAppActive: UnlistenFn | null = null;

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

  const attachAppActive = () => {
    if (appActiveAttached) {
      return;
    }
    appActiveAttached = true;
    const generation = ++appActiveGeneration;
    // The shell emits `keel:app-active` on every didBecomeActive. An
    // inactive-cover return (Control Center, notification shade) keeps
    // `visibilityState` visible, so this event is the only foreground signal
    // on that path. A real background round-trip fires both signals; shared
    // UI handlers are idempotent, so no dedupe is needed here.
    void listen("keel:app-active", () => {
      for (const listener of appStateListeners) {
        listener("active");
      }
    })
      .then((unlisten) => {
        if (appActiveAttached && generation === appActiveGeneration) {
          releaseAppActive = unlisten;
        } else {
          unlisten();
        }
      })
      .catch(() => {
        // Nothing was attached: allow the next subscribe to try again.
        if (generation === appActiveGeneration) {
          appActiveAttached = false;
        }
      });
  };

  const detachAppActive = () => {
    appActiveGeneration += 1;
    if (!appActiveAttached) {
      return;
    }
    appActiveAttached = false;
    releaseAppActive?.();
    releaseAppActive = null;
  };

  // Vite's define replaces __KEEL_DEMO__ with a literal in builds; node
  // --test has no such define, so the undeclared identifier must fall back
  // safely instead of throwing at import.
  const demoMode =
    typeof __KEEL_DEMO__ !== "undefined" ? __KEEL_DEMO__ : false;

  return {
    kind: "ios",
    // Build-time demo package flag. Vite's define replaces __KEEL_DEMO__ with
    // the literal true/false, so a normal bundle carries `demoMode: false` and
    // any future demo-only branch folds away with it.
    demoMode,
    async getNotificationPermission() {
      // Same native source as the permission center: WKWebView has no
      // Notification API, so its own state would always read undetermined.
      return toNotificationPermission(await fetchPermission("notifications"));
    },
    async requestNotificationPermission() {
      return toNotificationPermission(
        await requestPermissionState("notifications"),
      );
    },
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
    async readClipboardText() {
      // Called only from the import screen's Paste button. iOS 16+ may raise
      // the system "Allow Paste" prompt on the first read; the UI treats a
      // null return as "nothing usable".
      try {
        const text = await invoke<string | null>("clipboard_read_text");
        return typeof text === "string" ? text : null;
      } catch {
        return null;
      }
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
      attachAppActive();
      return () => {
        appStateListeners.delete(listener);
        if (appStateListeners.size === 0) {
          if (attached) {
            document.removeEventListener("visibilitychange", onVisibilityChange);
            attached = false;
          }
          detachAppActive();
        }
      };
    },
    subscribeBackButton() {
      // No system back button on iOS; navigation is UI-driven.
      return () => undefined;
    },
    subscribeDeepLink() {
      return () => undefined;
    },
    getSafeAreaInsets() {
      return liveSafeAreaInsets();
    },
    subscribeSafeAreaInsets() {
      return () => undefined;
    },
    async clearClipboard() {
      // Same native command as Android. WebKit refuses scripted clipboard
      // writes, so the shell clears the pasteboard through UIPasteboard.
      try {
        await invoke("clipboard_clear");
      } catch {
        // Best effort: clearing must never break the mnemonic flow.
      }
    },
    scanSupported,
    scanStart,
    scanStop,
    scanTorchCapable,
    scanSetTorch,
    subscribeScanResult,
    subscribeScanError,
    getVoiceRouteCapabilities,
    setVoiceRoute,
    proximityEnable,
    releaseAudio,
    subscribeVoiceRoute,
  };
}
