import type { PermissionKind, PermissionState } from "@keel/contracts";

/**
 * Rows the P0 permission center knows about, in display order. The camera row
 * shipped with E3 (scanner and media panel); photos and microphone are still
 * deferred, so their states arrive with `supported: false` and are filtered
 * out here.
 */
export const PERMISSION_ROWS: readonly PermissionKind[] = [
  "notifications",
  "camera",
  "faceId",
  "cellularData",
];

/** What a row's action does when tapped. */
export type PermissionRowAction = "request" | "settings" | "manage" | "none";

/** Only rows the platform actually supports are rendered. */
export function visiblePermissionRows(
  states: readonly PermissionState[],
): PermissionState[] {
  return states.filter((state) => state.supported);
}

/**
 * The only kinds allowed to show a system prompt from the permission center.
 * Face ID is settings-managed and cellular data has no API; both stay out.
 */
export function canRequestPermission(state: PermissionState): boolean {
  if (!state.supported || !state.canRequest) {
    return false;
  }
  if (state.kind === "faceId" || state.kind === "cellularData") {
    return false;
  }
  return state.status === "notDetermined";
}

/**
 * Maps a row to its single action. Entering the page never requests anything;
 * this only describes what an explicit tap does.
 */
export function permissionRowAction(
  state: PermissionState,
  options: { pushControlsSupported?: boolean } = {},
): PermissionRowAction {
  if (!state.supported) {
    return "none";
  }
  switch (state.kind) {
    case "notifications":
      if (canRequestPermission(state)) {
        // With the D31 push commands the notification request belongs to the
        // controlled notification page; this row stays read-only.
        return options.pushControlsSupported ? "none" : "request";
      }
      return state.status === "granted" ? "none" : "settings";
    case "faceId":
      // Enrollment only exists in the in-app Biometrics flow, so a
      // not-determined or granted row goes there; only a denial or a
      // restricted policy is recoverable in system settings.
      return state.status === "denied" || state.status === "restricted"
        ? "settings"
        : "manage";
    case "camera":
      // An undecided row may show the one system prompt; afterwards recovery
      // lives in system settings, and an allowed row has no action.
      if (canRequestPermission(state)) {
        return "request";
      }
      return state.status === "granted" ? "none" : "settings";
    case "cellularData":
      // System-controlled on iOS: unknown by design, never requested here.
      return "settings";
    default:
      return canRequestPermission(state) ? "request" : "settings";
  }
}
