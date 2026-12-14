import { invoke } from "@tauri-apps/api/core";
import type {
  AppState,
  NotificationPermission,
  PermissionKind,
  PermissionState,
  PlatformAdapter,
  SafeAreaInsets,
} from "@keel/contracts";

const insets: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

// The shell returns a flat [kind, status, supported, canRequest] tuple, like
// the Android shell (no serde on the Rust side); rebuild the contract object
// here. Unknown/unsupported kinds are hidden by the UI.
function permissionState(
  stateKind: string,
  status: string,
  supported: boolean,
  canRequest: boolean,
): PermissionState {
  return {
    kind: stateKind as PermissionState["kind"],
    status: status as PermissionState["status"],
    supported,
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
    return permissionState(stateKind, status, supported, canRequest);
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
    return permissionState(stateKind, status, supported, canRequest);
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

  return {
    kind: "ios",
    // Build-time demo package flag. Vite's define replaces __KEEL_DEMO__ with
    // the literal true/false, so a normal bundle carries `demoMode: false` and
    // any future demo-only branch folds away with it.
    demoMode: __KEEL_DEMO__,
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
      return () => {
        appStateListeners.delete(listener);
        if (attached && appStateListeners.size === 0) {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          attached = false;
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
      return insets;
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
  };
}
