import { exit, onBackButtonPress } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import type {
  AppState,
  NotificationPermission,
  PlatformAdapter,
  SafeAreaInsets,
} from "@keel/contracts";
import { createBackRouter } from "@keel/ui";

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
  };
}
