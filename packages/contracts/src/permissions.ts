/**
 * Permission center contract (P0). These are `PlatformAdapter` capabilities,
 * not core commands: they never enter `COMMANDS`, `contract_dump` or the
 * `CONTRACT_VERSION` catalog.
 *
 * `getPermission` only reads OS state and must never trigger a system prompt.
 * `requestPermission` is called only from an explicit user gesture or the
 * moment a feature actually needs the permission.
 */
export type PermissionKind =
  | "camera"
  | "photos"
  | "microphone"
  | "notifications"
  | "faceId"
  | "cellularData";

/**
 * `notDetermined`: never asked. `restricted`: blocked by policy/parental
 * controls. `limited`: partial access (e.g. selected photos). `unknown`: the
 * platform has no API to read it (iOS cellular data).
 */
export type PermissionStatus =
  | "notDetermined"
  | "granted"
  | "denied"
  | "restricted"
  | "limited"
  | "unknown";

export interface PermissionState {
  kind: PermissionKind;
  status: PermissionStatus;
  /** False when this platform/batch has no row for `kind`; the UI hides it. */
  supported: boolean;
  /** False when the app cannot show a system prompt (settings-only recovery). */
  canRequest: boolean;
}

export type AppSettingsTarget = "app" | "notifications" | "network";
