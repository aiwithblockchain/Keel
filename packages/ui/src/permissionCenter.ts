import type {
  AppSettingsTarget,
  PermissionKind,
  PermissionState,
  PermissionStatus,
  PlatformKind,
  PushState,
} from "@keel/contracts";

/**
 * System permission kinds the permission center reads from the platform, in
 * query order. Photos and Android Network are factual Info rows and are never
 * queried (`getPermission("photos")` stays unsupported by contract).
 */
export const PERMISSION_ROWS: readonly PermissionKind[] = [
  "notifications",
  "microphone",
  "camera",
  "cellularData",
  "faceId",
];

const ANDROID_PERMISSION_ROWS: readonly PermissionKind[] = [
  "notifications",
  "microphone",
  "camera",
];

/** Only the kinds that can actually be read on this platform. */
export function permissionReadKinds(
  platformKind: PlatformKind,
): readonly PermissionKind[] {
  switch (platformKind) {
    case "ios":
      return PERMISSION_ROWS;
    case "android":
      return ANDROID_PERMISSION_ROWS;
    default:
      // Desktop dev shells only implement notifications today.
      return ["notifications"];
  }
}

/** Display rows in the fixed design order (design §3). */
export type PermissionRowKind =
  | "notifications"
  | "photos"
  | "microphone"
  | "camera"
  | "network"
  | "cellularData"
  | "faceId";

/**
 * `d31-request` routes a not-determined notification permission through the
 * existing D31 gate (`pushPrompt.setEnabled(true)` / `push_set_enabled`);
 * `request` is the capability-free fallback for shells without push commands.
 */
export type PermissionRowAction =
  | "d31-request"
  | "request"
  | "settings"
  | "manage"
  | "none";

/** The plain status vocabulary; `limited` is never rendered. */
export type PermissionDisplayStatus =
  | "granted"
  | "notDetermined"
  | "denied"
  | "restricted"
  | "unknown"
  | "checkInSettings"
  | "noPermission"
  | "noAppPermission";

export function permissionCenterRowKinds(
  platformKind: PlatformKind,
): readonly PermissionRowKind[] {
  switch (platformKind) {
    case "ios":
      return [
        "notifications",
        "photos",
        "microphone",
        "camera",
        "cellularData",
        "faceId",
      ];
    case "android":
      return ["notifications", "photos", "microphone", "camera", "network"];
    default:
      return ["notifications"];
  }
}

export function isInfoPermissionRow(kind: PermissionRowKind): boolean {
  return kind === "photos" || kind === "network";
}

export interface PermissionCenterRow {
  kind: PermissionRowKind;
  info: boolean;
  state: PermissionState | null;
  status: PermissionDisplayStatus;
  action: PermissionRowAction;
}

/** Only rows the platform actually supports are rendered. */
export function visiblePermissionRows(
  states: readonly PermissionState[],
): PermissionState[] {
  return states.filter((state) => state.supported);
}

/**
 * Keeps `limited` out of the permission center UI (contract compatibility
 * only): it surfaces as unknown and falls through to settings recovery.
 */
export function normalizePermissionStatus(
  status: PermissionStatus,
): Exclude<PermissionStatus, "limited"> {
  return status === "limited" ? "unknown" : status;
}

export function permissionDisplayStatus(
  state: PermissionState,
): PermissionDisplayStatus {
  if (!state.supported) {
    return "unknown";
  }
  const status = normalizePermissionStatus(state.status);
  if (state.kind === "cellularData" && status === "unknown") {
    return "checkInSettings";
  }
  return status;
}

/**
 * The only kinds allowed to show a system prompt from the permission center.
 * Face ID, cellular data and photos are never requested here.
 */
export function canRequestPermission(state: PermissionState): boolean {
  if (!state.supported || !state.canRequest) {
    return false;
  }
  if (
    state.kind === "faceId" ||
    state.kind === "cellularData" ||
    state.kind === "photos"
  ) {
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
      if (state.status === "granted") {
        return "none";
      }
      if (canRequestPermission(state)) {
        return options.pushControlsSupported ? "d31-request" : "request";
      }
      return "settings";
    case "faceId":
      // Read-only status; Manage is always available and opens Lock & password.
      return "manage";
    case "cellularData":
      // CoreTelephony is read-only; only this app's settings page can open.
      return "settings";
    case "camera":
    case "microphone":
      if (canRequestPermission(state)) {
        return "request";
      }
      return normalizePermissionStatus(state.status) === "granted"
        ? "none"
        : "settings";
    case "photos":
      return "none";
    default:
      if (normalizePermissionStatus(state.status) === "granted") {
        return "none";
      }
      return canRequestPermission(state) ? "request" : "settings";
  }
}

/**
 * What executing a row action must call. Pure so every state/action pair can be
 * asserted without a platform adapter.
 */
export type PermissionRowDecision =
  | { type: "d31-request" }
  | { type: "request"; kind: PermissionKind }
  | { type: "open-settings"; target: AppSettingsTarget }
  | { type: "manage" }
  | { type: "none" };

/** Outcome code when the fallback system notification prompt was dismissed. */
export const NOTIFICATION_PROMPT_DISMISSED = "NOTIFICATION_PROMPT_DISMISSED";

/**
 * A shell can expose push controls while lacking push credentials; the D31
 * set-enabled call then fails with PUSH_UNAVAILABLE. Only a notification
 * enable request may fall back to the platform's own permission request.
 */
export function shouldFallbackNotificationRequest(
  outcome: { ok: boolean; denied: boolean; code?: string },
  kind: PermissionRowKind,
): boolean {
  return (
    kind === "notifications" &&
    !outcome.ok &&
    !outcome.denied &&
    outcome.code === "PUSH_UNAVAILABLE"
  );
}

/**
 * Map the system request result to the D31 outcome after a PUSH_UNAVAILABLE
 * fallback. A successful push_status refresh is authoritative; otherwise the
 * PermissionState returned by requestPermission decides (limited counts as
 * granted, restricted as denied, unknown/undetermined stays undecided).
 */
export function fallbackNotificationPermission(
  requested: Pick<PermissionState, "status" | "supported">,
  refreshed: PushState | null,
): "granted" | "denied" | "undetermined" {
  if (refreshed !== null) {
    return refreshed.permission;
  }
  if (!requested.supported) {
    return "undetermined";
  }
  if (requested.status === "granted" || requested.status === "limited") {
    return "granted";
  }
  if (requested.status === "denied" || requested.status === "restricted") {
    return "denied";
  }
  return "undetermined";
}

export function permissionRowDecision(
  row: Pick<PermissionCenterRow, "kind" | "action" | "info">,
): PermissionRowDecision {
  if (row.info || row.action === "none") {
    return { type: "none" };
  }
  switch (row.action) {
    case "d31-request":
      return { type: "d31-request" };
    case "request":
      return row.kind === "notifications" ||
        row.kind === "camera" ||
        row.kind === "microphone"
        ? { type: "request", kind: row.kind }
        : { type: "none" };
    case "settings":
      return {
        type: "open-settings",
        target: row.kind === "notifications" ? "notifications" : "app",
      };
    case "manage":
      return { type: "manage" };
  }
}

/** `pushStatus.permission` is authoritative when push commands exist. */
export function withPushNotificationStatus(
  states: readonly PermissionState[],
  push: PushState | null,
): PermissionState[] {
  if (push === null) {
    return [...states];
  }
  const status: PermissionStatus =
    push.permission === "undetermined" ? "notDetermined" : push.permission;
  return states.map((state) =>
    state.kind === "notifications" ? { ...state, status } : state,
  );
}

export function buildPermissionCenterRows(input: {
  platformKind: PlatformKind;
  states: readonly PermissionState[];
  push?: PushState | null;
  pushControlsSupported?: boolean;
}): PermissionCenterRow[] {
  const states = visiblePermissionRows(
    withPushNotificationStatus(input.states, input.push ?? null),
  );
  const rows: PermissionCenterRow[] = [];
  for (const kind of permissionCenterRowKinds(input.platformKind)) {
    if (kind === "photos" || kind === "network") {
      rows.push({
        kind,
        info: true,
        state: null,
        status: kind === "photos" ? "noPermission" : "noAppPermission",
        action: "none",
      });
      continue;
    }
    const permissionKind: PermissionKind = kind;
    const state = states.find((item) => item.kind === permissionKind);
    if (!state) {
      continue;
    }
    rows.push({
      kind,
      info: false,
      state,
      status: permissionDisplayStatus(state),
      action: permissionRowAction(state, {
        pushControlsSupported: input.pushControlsSupported === true,
      }),
    });
  }
  return rows;
}

export type PermissionNameKey =
  | "notifications"
  | "photos"
  | "microphone"
  | "camera"
  | "network"
  | "cellularData"
  | "faceId";

export function permissionNameKey(kind: PermissionRowKind): PermissionNameKey {
  return kind;
}
