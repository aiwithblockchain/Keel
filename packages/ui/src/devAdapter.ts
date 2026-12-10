import type {
  AppState,
  NotificationPermission as KeelNotificationPermission,
  PlatformAdapter,
  PlatformKind,
  SafeAreaInsets,
} from "@keel/contracts";

import { createBackRouter } from "./backRouter.ts";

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

/**
 * Contract-shaped state for notifications in the dev shell. Kept free of the
 * contract's named types on purpose (they are not re-exported by the package
 * root); the object is structurally checked against PlatformAdapter.
 */
function notificationPermissionState() {
  const permission = readNotificationPermission();
  const status =
    permission === "undetermined"
      ? ("notDetermined" as const)
      : permission;
  return {
    kind: "notifications" as const,
    status,
    supported: true,
    canRequest: status === "notDetermined",
  };
}

export function createDevAdapter(kind: PlatformKind = "macos"): PlatformAdapter {
  const appStateListeners = new Set<(state: AppState) => void>();
  const backRouter = createBackRouter(() => undefined);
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
    backRouter.dispatch(false);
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
    // Permission center before the dev adapter is wired to a real browser/OS
    // capability: only notifications exists here; camera/photos/microphone and
    // the settings-only kinds report unsupported so the UI hides them.
    async getPermission(kind) {
      if (kind === "notifications") {
        return notificationPermissionState();
      }
      return { kind, status: "unknown", supported: false, canRequest: false };
    },
    async requestPermission(kind) {
      if (kind !== "notifications") {
        return { kind, status: "unknown", supported: false, canRequest: false };
      }
      if (typeof Notification !== "undefined") {
        try {
          await Notification.requestPermission();
        } catch {
          // Fall through to the read-back state.
        }
      }
      return notificationPermissionState();
    },
    async openAppSettings() {
      return false;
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
      const unsubscribe = backRouter.subscribe(handler);
      if (!backAttached && typeof window !== "undefined") {
        window.addEventListener("keydown", onKeyDown);
        backAttached = true;
      }
      return () => {
        unsubscribe();
        if (backAttached && backRouter.size === 0) {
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
    async readClipboardText() {
      const clipboard = navigator.clipboard;
      if (clipboard && typeof clipboard.readText === "function") {
        try {
          return await clipboard.readText();
        } catch {
          // Browsers may require a permission or a trusted gesture.
          return null;
        }
      }
      return null;
    },
  };
}
