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
 * query order. Photos is never queried; the network row is a stateless settings handoff, not a contract
 * permission kind.
 */
export const PERMISSION_ROWS: readonly PermissionKind[] = [
  "notifications",
  "microphone",
  "camera",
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
      // Desktop/dev shells only implement notifications today.
      return ["notifications"];
  }
}

/**
 * Display rows in the fixed design order: Notifications → Network →
 * Recording & microphone → Camera → (iOS) Face ID. The network row is a
 * stateless settings handoff, not a system permission.
 */
export type PermissionRowKind =
  | "notifications"
  | "network"
  | "microphone"
  | "camera"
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
  | "unknown";

export function permissionCenterRowKinds(
  platformKind: PlatformKind,
): readonly PermissionRowKind[] {
  switch (platformKind) {
    case "ios":
      return [
        "notifications",
        "network",
        "microphone",
        "camera",
        "faceId",
      ];
    case "android":
      return ["notifications", "network", "microphone", "camera"];
    default:
      return ["notifications"];
  }
}

export interface PermissionCenterRow {
  kind: PermissionRowKind;
  /** Null only for the stateless network handoff row. */
  state: PermissionState | null;
  /** Null only for the stateless network handoff row. */
  status: PermissionDisplayStatus | null;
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
  return normalizePermissionStatus(state.status);
}

/**
 * Notification rows use two plain-text states only: On (granted, including a
 * contract-only limited value) or Off (every other internal state). Actions
 * still use the raw internal state through {@link permissionRowAction}.
 */
export function isNotificationOn(
  state: Pick<PermissionState, "status"> | null,
): boolean {
  return state !== null && (state.status === "granted" || state.status === "limited");
}

/**
 * Binary row display across every permission surface: notifications use the
 * granted-or-limited notification rule, every other permission is On only
 * when granted. The stateless network row is never On.
 */
export function isPermissionOn(
  kind: PermissionRowKind,
  state: Pick<PermissionState, "status"> | null,
): boolean {
  if (kind === "network" || state === null) {
    return false;
  }
  if (kind === "notifications") {
    return isNotificationOn(state);
  }
  return state.status === "granted";
}

/**
 * On permission rows are read-only without a chevron; Off rows are clickable.
 * Face ID keeps its Manage affordance even when On, and the stateless network
 * row is always a settings handoff.
 */
export function isPermissionRowClickable(
  row: Pick<PermissionCenterRow, "kind" | "state" | "action">,
): boolean {
  const decision = permissionRowDecision(row);
  if (decision.type === "none") {
    return false;
  }
  if (row.kind === "network" || decision.type === "manage") {
    return true;
  }
  return !isPermissionOn(row.kind, row.state);
}

/**
 * Only notification, camera and microphone prompts can be requested from the
 * permission center; every other kind stays read-only.
 */
export function canRequestPermission(state: PermissionState): boolean {
  if (!state.supported || !state.canRequest) {
    return false;
  }
  if (
    state.kind !== "notifications" &&
    state.kind !== "camera" &&
    state.kind !== "microphone"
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
    case "camera":
    case "microphone":
      if (canRequestPermission(state)) {
        return "request";
      }
      return normalizePermissionStatus(state.status) === "granted"
        ? "none"
        : "settings";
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
  row: Pick<PermissionCenterRow, "kind" | "action">,
): PermissionRowDecision {
  if (row.kind === "network") {
    return { type: "open-settings", target: "app" };
  }
  if (row.action === "none") {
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
    if (kind === "network") {
      // Stateless handoff row: never reads status or asks a platform permission.
      rows.push({
        kind,
        state: null,
        status: null,
        action: "settings",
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
  | "network"
  | "microphone"
  | "camera"
  | "faceId";

export function permissionNameKey(kind: PermissionRowKind): PermissionNameKey {
  return kind;
}
