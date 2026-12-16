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

export interface ScanResultPayload {
  /** Raw whole-frame text, in decode order; dedupe/validation is the UI's job. */
  texts: string[];
}

export interface ScanErrorPayload {
  /** start_failed: the camera session never came up.
   *  no_frames: the camera produced no analysis frames (not "no code decoded"). */
  kind: "start_failed" | "no_frames";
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

  /**
   * Whether this device and build offer camera scanning at all. Desktop and
   * shells that have not wired scanning answer false; callers treat a missing
   * member as false too.
   */
  scanSupported?(): Promise<boolean>;

  /** Starts the camera and its preview; `true` means the session is up. */
  scanStart?(): Promise<boolean>;

  /**
   * Stops the camera, resets the torch and removes the preview surface. The UI
   * never resets the torch separately, so this must always do it. Idempotent.
   */
  scanStop?(): Promise<void>;

  scanTorchCapable?(): Promise<boolean>;

  /** `false` means the device has no torch or the call failed. */
  scanSetTorch?(on: boolean): Promise<boolean>;

  /** Emits decoded text only; frames never cross this boundary. */
  subscribeScanResult?(
    handler: (payload: ScanResultPayload) => void,
  ): () => void;

  /**
   * `no_frames` means the camera produced no analysis frames at all, which is a
   * different failure from "frames arrived but no code decoded".
   */
  subscribeScanError?(
    handler: (payload: ScanErrorPayload) => void,
  ): () => void;
}
