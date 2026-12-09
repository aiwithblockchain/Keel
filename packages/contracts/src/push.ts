/**
 * Legacy notification permission. Maps to `PermissionStatus` as:
 * `undetermined` ↔ `notDetermined`, `granted` ↔ `granted`,
 * `denied` ↔ `denied`. `getPermission("notifications")` is the unified API;
 * the two notification methods delegate to the same native source.
 */
export type NotificationPermission = "granted" | "denied" | "undetermined";

export interface PushState {
  enabled: boolean;
  permission: NotificationPermission;
  tokenAvailable: boolean;
}

export interface PushSetEnabledRequest {
  enabled: boolean;
}
