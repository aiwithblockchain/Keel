import type { NotificationPermission } from "./push.ts";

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

  getNotificationPermission(): Promise<NotificationPermission>;
  requestNotificationPermission(): Promise<NotificationPermission>;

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
}
