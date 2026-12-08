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
 * iOS shell platform adapter.
 *
 * Mirrors the Android shell minus the back button (iOS has none). Push
 * permission and system permission prompts are bridged by the core later;
 * until then this reports the WebView's own state and treats deep links as not
 * wired.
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
      // The iOS shell registers no clipboard command; the WebView clipboard
      // path matches the previous dev adapter and is best effort.
      const clipboard = navigator.clipboard;
      if (clipboard && typeof clipboard.writeText === "function") {
        try {
          await clipboard.writeText("");
        } catch {
          // Best effort: WebKit may refuse scripted clipboard writes.
        }
      }
    },
  };
}
