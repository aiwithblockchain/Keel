import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppState,
  BiometryKind,
  NotificationPermission,
  PasteMenuAnchor,
  PermissionKind,
  PermissionState,
  PushState,
  PlatformAdapter,
  SystemBarStyle,
} from "@keel/contracts";

import {
  liveSafeAreaInsets,
  subscribeSafeAreaInsets as subscribeIosSafeAreaInsets,
} from "./safeArea.ts";
import { setEdgeSwipeBackEnabled as setNativeEdgeSwipeBackEnabled } from "./edgeSwipeBack.ts";
import { createIosPurchases } from "./purchases.ts";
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

/**
 * Normalizes the shell's biometry result at the IPC boundary. Only the fixed
 * contract literals pass through; anything else degrades to `"none"`.
 */
export function toBiometryKind(value: unknown): BiometryKind {
  return value === "face" || value === "touch" ? value : "none";
}

const permissionFallback = (kind: PermissionKind): PermissionState => ({
  kind,
  status: "unknown",
  supported: false,
  canRequest: false,
});

/** Maps the permission-center status onto the push contract's three states. */
export function toNotificationPermission(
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

/**
 * True only when the shell lacks the `push_set_enabled` command entirely, as
 * on an older build without push controls. Any other failure (vault locked,
 * network gate closed, denial) must stay on the gated path and never fall
 * back to the raw permission bridge.
 */
export function isMissingPushCommandError(error: unknown): boolean {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : typeof error === "object" &&
            error !== null &&
            "message" in error &&
            typeof (error as { message?: unknown }).message === "string"
          ? (error as { message: string }).message
          : "";
  return (
    /push_set_enabled/i.test(message) &&
    /not found|unknown command|does not exist/i.test(message)
  );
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
  if (kind === "notifications") {
    // Notifications have one gated prompt entry: core checks vault unlock and
    // the open network gate before the platform may ask the OS. Denial or a
    // gated refusal still returns the current read-only permission state.
    let missingPushCommand = false;
    try {
      await invoke<PushState>("push_set_enabled", { enabled: true });
    } catch (error) {
      missingPushCommand = isMissingPushCommandError(error);
    }
    // Only a shell without push controls falls through to the permission
    // bridge's fallback prompt; every other outcome re-reads OS state.
    if (!missingPushCommand) {
      return fetchPermission("notifications");
    }
  }
  try {
    const [stateKind, status, supported, canRequest] = await invoke<
      [string, string, boolean, boolean]
    >("permission_request", { kind });
    return permissionState(stateKind, status, supported, canRequest, kind);
  } catch {
    return permissionFallback(kind);
  }
}

const APP_ACTIVE_EVENT = "keel:app-active";
const APP_BACKGROUND_EVENT = "keel:app-background";
// Shell-internal replay query; not a contract command and not an event.
const APP_STATE_QUERY = "app_state_get";

/** The Tauri calls the AppState subscription needs; injectable for tests. */
export interface AppStateEvents {
  listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn>;
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

const defaultAppStateEvents: AppStateEvents = {
  listen: <T>(event: string, handler: (event: { payload: T }) => void) =>
    listen<T>(event, (received) => handler({ payload: received.payload })),
  invoke: <T>(command: string, args?: Record<string, unknown>) =>
    invoke<T>(command, args),
};

/**
 * iOS shell platform adapter.
 *
 * Mirrors the Android shell minus the back button (iOS has none). Notification
 * permission and the permission center read the same native source (the shell
 * commands); deep links are still not wired.
 */
export interface IosAppBadgeAuthority {
  generation: number;
  armed: boolean;
}

export interface IosPlatformAdapter extends PlatformAdapter {
  getAppBadgeGeneration(): number | null;
  setAppBadgeForGeneration(count: number, generation: number): void;
  subscribeAppBadgeAuthority(
    listener: (state: IosAppBadgeAuthority) => void,
  ): () => void;
}

function parseAppBadgeAuthority(raw: unknown): IosAppBadgeAuthority | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const record = raw as { generation?: unknown; armed?: unknown };
  if (
    typeof record.generation !== "number" ||
    !Number.isSafeInteger(record.generation) ||
    record.generation <= 0 ||
    typeof record.armed !== "boolean"
  ) {
    return null;
  }
  return { generation: record.generation, armed: record.armed };
}

export function createIosPlatform(
  appStateEvents: AppStateEvents = defaultAppStateEvents,
): IosPlatformAdapter {
  const appStateListeners = new Set<(state: AppState) => void>();
  // Fail closed until the native lifecycle watch reports an authoritative
  // signal: initial state is background, and `document.visibilityState` is
  // not an AppState authority (inactive covers keep it visible).
  let appState: AppState = "background";
  let appStateAttached = false;
  // Bumped on every attach/detach so listener promises that resolve after a
  // detach (or a newer attach) unlisten themselves instead of replacing the
  // current release functions.
  let appStateGeneration = 0;
  let releaseAppActive: UnlistenFn | null = null;
  let releaseAppBackground: UnlistenFn | null = null;
  // Incremented on every authoritative event. A replay query captures this
  // before invoking and ignores its response if an event landed meanwhile
  // (the event is at least as fresh; transitions always emit an event).
  let appStateEventRevision = 0;
  // Last style requested by the UI. The native WKWebView message handler may
  // not exist yet when the first post fires (late-attached scene or reload);
  // resend it on foreground activation and on every later call.
  let lastSystemBarsStyle: SystemBarStyle | null = null;

  const nativeGlobals = globalThis as typeof globalThis & {
    __keelAppBadgeAuthority?: unknown;
    __keelAppBadgeAuthorityChange?: (state: unknown) => void;
  };
  const appBadgeAuthorityListeners = new Set<
    (state: IosAppBadgeAuthority) => void
  >();
  let appBadgeAuthority =
    parseAppBadgeAuthority(nativeGlobals.__keelAppBadgeAuthority);
  const notifyAppBadgeAuthority = (raw: unknown) => {
    const parsed = parseAppBadgeAuthority(raw);
    if (parsed === null) {
      // Defensive fail-closed: a malformed native payload must not leave a
      // previously armed generation usable through setAppBadge/getAppBadgeGeneration.
      appBadgeAuthority = null;
      return;
    }
    appBadgeAuthority = parsed;
    for (const listener of [...appBadgeAuthorityListeners]) {
      listener(parsed);
    }
  };
  nativeGlobals.__keelAppBadgeAuthorityChange = notifyAppBadgeAuthority;

  const postAppBadgeCount = (count: number, generation: number) => {
    try {
      const handler = (
        globalThis as {
          webkit?: {
            messageHandlers?: Record<
              string,
              { postMessage?: (body: unknown) => void }
            >;
          };
        }
      ).webkit?.messageHandlers?.keelAppBadge;
      if (handler && typeof handler.postMessage === "function") {
        handler.postMessage({ count, generation });
      }
    } catch {
      // Best effort: home-screen badge sync is fire-and-forget.
    }
  };

  const postSystemBarsStyle = (style: SystemBarStyle) => {
    try {
      const handler = (
        globalThis as {
          webkit?: {
            messageHandlers?: Record<
              string,
              { postMessage?: (body: unknown) => void }
            >;
          };
        }
      ).webkit?.messageHandlers?.keelSystemBars;
      if (handler && typeof handler.postMessage === "function") {
        handler.postMessage({ dark: style.dark === true });
      }
    } catch {
      // Best effort: native chrome sync is fire-and-forget.
    }
  };

  const postPasteMenuAnchor = (anchor: PasteMenuAnchor) => {
    try {
      const handler = (
        globalThis as {
          webkit?: {
            messageHandlers?: Record<
              string,
              { postMessage?: (body: unknown) => void }
            >;
          };
        }
      ).webkit?.messageHandlers?.keelPasteMenu;
      if (handler && typeof handler.postMessage === "function") {
        handler.postMessage({
          x: anchor.x,
          y: anchor.y,
          width: anchor.width,
          height: anchor.height,
          sourceX: anchor.sourceX,
          sourceY: anchor.sourceY,
        });
      }
    } catch {
      // Best effort: no native menu leaves the field fully usable.
    }
  };

  const notifyAppState = (state: AppState) => {
    appState = state;
    if (state === "active") {
      if (lastSystemBarsStyle !== null) {
        postSystemBarsStyle(lastSystemBarsStyle);
      }
      // Never resend a cached badge count on foreground: calibration is
      // authoritative-only and driven by AppTabs' generation capture.
    }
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

  const attachAppState = () => {
    if (appStateAttached) {
      return;
    }
    appStateAttached = true;
    const generation = ++appStateGeneration;
    let readyListeners = 0;

    const replayCurrentState = () => {
      const revision = appStateEventRevision;
      void appStateEvents
        .invoke<string>(APP_STATE_QUERY)
        .then((queried) => {
          if (!appStateAttached || generation !== appStateGeneration) {
            return;
          }
          // An event that arrived while the query was in flight is newer (or
          // its later transition will emit another event); never let a stale
          // response overwrite it.
          if (appStateEventRevision !== revision) {
            return;
          }
          if (queried !== "active" && queried !== "background") {
            return;
          }
          if (queried !== appState) {
            notifyAppState(queried);
          }
        })
        .catch(() => {
          // Stay fail-closed background; later events or the next attach's
          // query recover the authoritative state.
        });
    };

    const attachOne = (
      event: string,
      state: AppState,
      setRelease: (unlisten: UnlistenFn) => void,
    ) => {
      void appStateEvents
        .listen(event, () => {
          // Only the shell's two authoritative transition signals push
          // AppState changes; the replay query below only reconciles cold
          // start and ignores a response superseded by one of these events.
          if (!appStateAttached || generation !== appStateGeneration) {
            return;
          }
          appStateEventRevision += 1;
          notifyAppState(state);
        })
        .then((unlisten) => {
          if (appStateAttached && generation === appStateGeneration) {
            setRelease(unlisten);
            readyListeners += 1;
            // Register both listeners before querying so a transition during
            // or after the snapshot cannot be missed by the event path.
            if (readyListeners === 2) {
              replayCurrentState();
            }
          } else {
            unlisten();
          }
        })
        .catch(() => {
          // A failed attach leaves state fail-closed and permits a retry on
          // the next subscribe; invalidate the sibling listener through the
          // generation and release anything already attached.
          if (!appStateAttached || generation !== appStateGeneration) {
            return;
          }
          appStateAttached = false;
          appStateGeneration += 1;
          clearAppStateListeners();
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
    purchases: createIosPurchases(),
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
    async getBiometryKind(): Promise<BiometryKind> {
      try {
        return toBiometryKind(await invoke<unknown>("biometry_kind"));
      } catch {
        return "none";
      }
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
    presentPasteMenu(anchor: PasteMenuAnchor) {
      // Native UIEditMenuInteraction shows the system Paste callout above the
      // tapped field; a missing handler keeps the plain web input.
      postPasteMenuAnchor(anchor);
    },
    getAppState() {
      return appState;
    },
    subscribeAppState(listener) {
      appStateListeners.add(listener);
      attachAppState();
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
    subscribeSafeAreaInsets(listener) {
      return subscribeIosSafeAreaInsets(listener);
    },
    setSystemBars(style: SystemBarStyle) {
      // C0 keeps this synchronous and adds no Tauri command/event: post to the
      // native WKWebView script message handler directly (fire-and-forget).
      // Hosts without the handler (older shell/dev browser) treat this as a
      // no-op, and failures must never break the theme flow.
      lastSystemBarsStyle = { dark: style.dark === true };
      postSystemBarsStyle(lastSystemBarsStyle);
    },
    getAppBadgeGeneration() {
      return appBadgeAuthority !== null && appBadgeAuthority.armed
        ? appBadgeAuthority.generation
        : null;
    },
    setAppBadgeForGeneration(count: number, generation: number) {
      // Native is the sole generation authority; a stale generation is still
      // posted so native can reject it after a reset/arm cycle.
      if (!Number.isSafeInteger(count) || count < 0) {
        return;
      }
      if (!Number.isSafeInteger(generation) || generation <= 0) {
        return;
      }
      postAppBadgeCount(count, generation);
    },
    subscribeAppBadgeAuthority(listener) {
      appBadgeAuthorityListeners.add(listener);
      return () => {
        appBadgeAuthorityListeners.delete(listener);
      };
    },
    setAppBadge(count: number) {
      // Same fire-and-forget handler pattern as system bars. The raw
      // nonnegative integer is validated here and in native, never capped.
      // Without an armed native generation this fails closed and waits for
      // the authority event to trigger a fresh calibration.
      if (!Number.isSafeInteger(count) || count < 0) {
        return;
      }
      if (appBadgeAuthority === null || !appBadgeAuthority.armed) {
        return;
      }
      postAppBadgeCount(count, appBadgeAuthority.generation);
    },
    async setEdgeSwipeBackEnabled(enabled: boolean) {
      // D36: the shared UI decides when the system left-edge back gesture is
      // safe; the shell mirrors the flag onto the live WKWebView. Failures
      // are swallowed inside the helper.
      await setNativeEdgeSwipeBackEnabled(enabled);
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
    async saveImageToGallery(pngBase64: string, fileName: string) {
      // The shell writes the PNG to the photo library; a denied add-only
      // permission, a failed write or a missing command answers false so the
      // UI shows its failure notice instead of claiming success.
      try {
        return (
          (await invoke<boolean>("save_image", { pngBase64, fileName })) ===
          true
        );
      } catch {
        return false;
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
