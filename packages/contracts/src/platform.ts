import type { NotificationPermission } from "./push.ts";
import type {
  AppSettingsTarget,
  PermissionKind,
  PermissionState,
} from "./permissions.ts";

export type PlatformKind = "ios" | "android" | "macos" | "windows";

/**
 * OS application state only. Vault lock state comes from VaultStatus and the
 * app-locked / soft-locked UI events.
 */
export type AppState = "active" | "background";

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface PlatformAdapter {
  readonly kind: PlatformKind;

  /**
   * Build-time demo-package switch. Set by a shell only when the bundle was
   * compiled with the demo flag on; absent or undefined means a normal build,
   * so callers must treat anything but `true` as false.
   */
  readonly demoMode?: boolean;

  getNotificationPermission(): Promise<NotificationPermission>;
  requestNotificationPermission(): Promise<NotificationPermission>;

  /** Reads OS permission state; never triggers a system prompt. */
  getPermission(kind: PermissionKind): Promise<PermissionState>;

  /**
   * Asks the OS, only from an explicit user gesture or when a feature actually
   * needs the permission. `faceId` is settings-managed and never requested
   * here; unsupported kinds return `supported: false`.
   */
  requestPermission(kind: PermissionKind): Promise<PermissionState>;

  /**
   * Opens this app's system settings page. `true` means the page was opened,
   * not that the permission changed: callers must re-read state on resume.
   */
  openAppSettings(target?: AppSettingsTarget): Promise<boolean>;

  getAppState(): AppState;
  subscribeAppState(listener: (state: AppState) => void): () => void;

  /** Android back button; return true when consumed. No-op on iOS/desktop. */
  subscribeBackButton(handler: () => boolean): () => void;

  /** Receives only the address part of keel://<address>. */
  subscribeDeepLink(handler: (address: string) => void): () => void;

  getSafeAreaInsets(): SafeAreaInsets;
  subscribeSafeAreaInsets(listener: (insets: SafeAreaInsets) => void): () => void;

  /**
   * Best-effort clipboard wipe while the app is in the foreground. Not every
   * platform can honour it; failures are swallowed by the caller.
   */
  clearClipboard?(): Promise<void>;

  /**
   * Reads plain text from the system clipboard. The UI calls this only from an
   * explicit user gesture (the import screen's Paste button); a null return or
   * a rejection is treated as a failed read. Optional so shells can wire it
   * separately.
   */
  readClipboardText?(): Promise<string | null>;
}
