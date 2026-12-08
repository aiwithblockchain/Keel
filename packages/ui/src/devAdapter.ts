import type {
  AppState,
  NotificationPermission as KeelNotificationPermission,
  PlatformAdapter,
  PlatformKind,
  SafeAreaInsets,
} from "@keel/contracts";

function toKeelPermission(
  permission: NotificationPermission,
): KeelNotificationPermission {
  switch (permission) {
    case "granted":
      return "granted";
    case "denied":
      return "denied";
    default:
      return "undetermined";
  }
}

function readNotificationPermission(): KeelNotificationPermission {
  if (typeof Notification === "undefined") {
    return "undetermined";
  }
  return toKeelPermission(Notification.permission);
}

export function createDevAdapter(kind: PlatformKind = "macos"): PlatformAdapter {
  const appStateListeners = new Set<(state: AppState) => void>();
  const backListeners = new Set<() => boolean>();
  const deepLinkListeners = new Set<(address: string) => void>();
  const insetsListeners = new Set<(insets: SafeAreaInsets) => void>();

  let appState: AppState =
    typeof document !== "undefined" && document.visibilityState === "hidden"
      ? "background"
      : "active";
  const insets: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

  const onVisibilityChange = () => {
    appState = document.visibilityState === "visible" ? "active" : "background";
    for (const listener of appStateListeners) {
      listener(appState);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") {
      return;
    }
    for (const handler of backListeners) {
      if (handler()) {
        return;
      }
    }
  };

  let appStateAttached = false;
  let backAttached = false;

  return {
    kind,
    async getNotificationPermission() {
      return readNotificationPermission();
    },
    async requestNotificationPermission() {
      if (typeof Notification === "undefined") {
        return readNotificationPermission();
      }
      try {
        return toKeelPermission(await Notification.requestPermission());
      } catch {
        return readNotificationPermission();
      }
    },
    getAppState() {
      return appState;
    },
    subscribeAppState(listener) {
      appStateListeners.add(listener);
      if (!appStateAttached && typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
        appStateAttached = true;
      }
      return () => {
        appStateListeners.delete(listener);
        if (appStateAttached && appStateListeners.size === 0) {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          appStateAttached = false;
        }
      };
    },
    subscribeBackButton(handler) {
      backListeners.add(handler);
      if (!backAttached && typeof window !== "undefined") {
        window.addEventListener("keydown", onKeyDown);
        backAttached = true;
      }
      return () => {
        backListeners.delete(handler);
        if (backAttached && backListeners.size === 0) {
          window.removeEventListener("keydown", onKeyDown);
          backAttached = false;
        }
      };
    },
    subscribeDeepLink(handler) {
      deepLinkListeners.add(handler);
      return () => {
        deepLinkListeners.delete(handler);
      };
    },
    getSafeAreaInsets() {
      return insets;
    },
    subscribeSafeAreaInsets(listener) {
      insetsListeners.add(listener);
      return () => {
        insetsListeners.delete(listener);
      };
    },
    async clearClipboard() {
      const clipboard = navigator.clipboard;
      if (clipboard && typeof clipboard.writeText === "function") {
        try {
          await clipboard.writeText("");
        } catch {
          // Best effort: the browser may refuse scripted clipboard writes.
        }
      }
    },
  };
}
