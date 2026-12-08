import { exit, onBackButtonPress } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import type {
  AppState,
  NotificationPermission,
  PlatformAdapter,
  SafeAreaInsets,
} from "@keel/contracts";

function readNotificationPermission(): NotificationPermission {
  if (typeof Notification === "undefined") {
    return "undetermined";
  }
  switch (Notification.permission) {
    case "granted":
      return "granted";
    case "denied":
      return "denied";
    default:
      return "undetermined";
  }
}

const insets: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * Android shell platform adapter. Push permission and system permission
 * prompts are bridged by the core later; until then this reports the WebView's
 * own state and treats navigation/deep links as not wired.
 */
export function createAndroidPlatform(): PlatformAdapter {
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
    kind: "android",
    async getNotificationPermission() {
      return readNotificationPermission();
    },
    async requestNotificationPermission() {
      if (typeof Notification === "undefined") {
        return readNotificationPermission();
      }
      try {
        return (await Notification.requestPermission()) as NotificationPermission;
      } catch {
        return readNotificationPermission();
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
    subscribeBackButton(handler) {
      let stopped = false;
      let unregister: (() => void) | null = null;

      void onBackButtonPress(({ canGoBack }) => {
        if (handler()) {
          return;
        }
        if (canGoBack) {
          window.history.back();
        } else {
          // The ACL grants core:app:allow-exit; a refusal must not surface as
          // an unhandled rejection.
          void exit(0).catch(() => undefined);
        }
      })
        .then((listener) => {
          if (stopped) {
            void listener.unregister();
          } else {
            unregister = () => {
              void listener.unregister();
            };
          }
        })
        .catch(() => undefined);

      return () => {
        stopped = true;
        unregister?.();
        unregister = null;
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
  };
}
