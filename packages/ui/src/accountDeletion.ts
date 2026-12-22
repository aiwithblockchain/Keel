import type {
  AccountDeletePhase,
  AccountDeleteStatusResponse,
  CommandError,
  PlatformKind,
} from "@keel/contracts";

import type { Strings } from "./i18n.ts";
import type { MembershipPurchaseChannel } from "./membershipI18n.ts";
import type {
  MembershipPhase,
  MembershipTopState,
} from "./membershipState.ts";

/**
 * navigator.onLine is the only connectivity signal the UI has; when it is
 * unavailable the app assumes online and lets the kernel decide.
 */
export function readOnline(nav?: { onLine?: boolean } | null): boolean {
  return nav?.onLine !== false;
}

/**
 * Maps a deletion failure. AUTH_FAILED means the password did not match; the
 * message stays generic so it never reveals which check ran server-side.
 */
export function deletionErrorText(failure: CommandError, t: Strings): string {
  switch (failure?.code) {
    case "AUTH_FAILED":
      return t.account.wrongPassword;
    case "INVALID_INPUT":
      return t.account.errorInvalid;
    case "NETWORK":
      return t.account.errorNetwork;
    default:
      return t.account.errorGeneric;
  }
}

/** Poll cadence after the immediate status read: 1s, 2s, 4s, then 8s. */
export const ACCOUNT_DELETE_POLL_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const ACCOUNT_DELETE_MAX_TRANSIENT_RETRIES = 3;
export const ACCOUNT_DELETE_RETRY_AFTER_CAP_MS = 10_000;

/** Delay before poll `completedPolls + 1`; 0 means poll immediately. */
export function nextAccountDeletePollDelay(completedPolls: number): number {
  if (completedPolls <= 0) {
    return 0;
  }
  const index = Math.min(
    completedPolls - 1,
    ACCOUNT_DELETE_POLL_DELAYS_MS.length - 1,
  );
  return ACCOUNT_DELETE_POLL_DELAYS_MS[index]!;
}

/** Backoff for a transient status failure, honoring retryAfterMs up to 10s. */
export function accountDeleteRetryDelay(
  failure: unknown,
  failureCount: number,
): number {
  const base = nextAccountDeletePollDelay(Math.max(1, failureCount));
  const raw = (failure as { retryAfterMs?: unknown } | null | undefined)
    ?.retryAfterMs;
  const retryAfter = typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.min(raw, ACCOUNT_DELETE_RETRY_AFTER_CAP_MS)
    : 0;
  return Math.max(base, retryAfter);
}

export function isTransientAccountDeleteFailure(failure: unknown): boolean {
  const code = (failure as CommandError | null | undefined)?.code;
  return code === "NETWORK" || code === "RATE_LIMITED";
}

export type AccountDeletionFailureReason =
  | "offline"
  | "timeout"
  | "internal"
  | "generic";

export function accountDeleteFailureReason(
  failure: unknown,
): AccountDeletionFailureReason {
  const code = (failure as CommandError | null | undefined)?.code;
  if (code === "NETWORK") {
    return "offline";
  }
  if (code === "RATE_LIMITED") {
    return "timeout";
  }
  if (code === "INTERNAL") {
    return "internal";
  }
  return "generic";
}

export type AccountDeleteStatusFailureClass =
  | { kind: "transient"; reason: "offline" | "timeout" }
  | { kind: "fatal"; reason: "internal" | "generic" };

/**
 * A status failure during polling or recovery. NETWORK and RATE_LIMITED stay
 * transient; every other failure, including INTERNAL, is a retryable generic
 * recovery and never a local erase verdict.
 */
export function classifyAccountDeleteStatusFailure(
  failure: unknown,
): AccountDeleteStatusFailureClass {
  const code = (failure as CommandError | null | undefined)?.code;
  if (code === "NETWORK") {
    return { kind: "transient", reason: "offline" };
  }
  if (code === "RATE_LIMITED") {
    return { kind: "transient", reason: "timeout" };
  }
  return { kind: "fatal", reason: code === "INTERNAL" ? "internal" : "generic" };
}

export type AccountDeleteStatusOutcome =
  | { kind: "active"; status: AccountDeleteStatusResponse }
  | { kind: "completed"; status: AccountDeleteStatusResponse }
  | { kind: "failed"; status: AccountDeleteStatusResponse }
  | { kind: "receipt-completed" }
  | { kind: "none" };

/**
 * Shared completion rule for page polling and the root gate. A Confirmed
 * erase receipt may legitimately be followed by `none`; never treat `none`
 * as completion without that receipt.
 */
export function accountDeleteStatusOutcome(
  status: AccountDeleteStatusResponse,
  receiptAlreadyAccepted: boolean,
): AccountDeleteStatusOutcome {
  if (status.phase === "pending" || status.phase === "running") {
    return { kind: "active", status };
  }
  if (status.phase === "done") {
    return { kind: "completed", status };
  }
  if (status.phase === "failed" || status.phase === "unconfirmed") {
    return { kind: "failed", status };
  }
  return receiptAlreadyAccepted
    ? { kind: "receipt-completed" }
    : { kind: "none" };
}

export function isValidAccountDeleteStatus(
  value: unknown,
): value is AccountDeleteStatusResponse {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const phase = (value as { phase?: unknown }).phase;
  const phases: AccountDeletePhase[] = [
    "none",
    "pending",
    "running",
    "done",
    "failed",
    "unconfirmed",
  ];
  return phases.includes(phase as AccountDeletePhase);
}

export type AccountDeleteGateReason =
  | "offline"
  | "timeout"
  | "failed"
  | "unconfirmed"
  | "internal"
  | "status";

export type AccountDeleteGate =
  | { kind: "idle" }
  | { kind: "active"; status: AccountDeleteStatusResponse }
  | { kind: "completed"; status: AccountDeleteStatusResponse }
  | {
      kind: "recovery";
      reason: AccountDeleteGateReason;
      status?: AccountDeleteStatusResponse;
      /** True when the response came from a successful status read. */
      hadStatus: boolean;
    };

/**
 * Converts a status response into the root gate. Invalid payloads fail closed;
 * `done` means the shell already erased local data and cleared both markers.
 */
export function accountDeleteGateFromStatus(value: unknown): AccountDeleteGate {
  if (!isValidAccountDeleteStatus(value)) {
    return { kind: "recovery", reason: "status", hadStatus: false };
  }
  switch (value.phase) {
    case "none":
      return { kind: "idle" };
    case "pending":
    case "running":
      return { kind: "active", status: value };
    case "done":
      return { kind: "completed", status: value };
    case "failed":
      return { kind: "recovery", reason: "failed", status: value, hadStatus: true };
    case "unconfirmed":
      return {
        kind: "recovery",
        reason: "unconfirmed",
        status: value,
        hadStatus: true,
      };
  }
}

/**
 * Converts a failed/missing status read into a fail-closed recovery gate;
 * never treat an error as `none`.
 */
export function accountDeleteGateFromFailure(failure: unknown): AccountDeleteGate {
  const code = (failure as CommandError | null | undefined)?.code;
  if (code === "NETWORK") {
    return { kind: "recovery", reason: "offline", hadStatus: false };
  }
  if (code === "RATE_LIMITED") {
    return { kind: "recovery", reason: "timeout", hadStatus: false };
  }
  return {
    kind: "recovery",
    reason: code === "INTERNAL" ? "internal" : "status",
    hadStatus: false,
  };
}

export function isAccountDeleteGateBlocking(gate: AccountDeleteGate): boolean {
  return gate.kind !== "idle";
}

/** Server error copy for a failed status read or background wait. */
export function accountDeleteStatusErrorText(
  t: Strings,
  reason: AccountDeletionFailureReason,
): string {
  switch (reason) {
    case "offline":
      return t.account.deleteErrorOffline;
    case "timeout":
      return t.account.deleteErrorTimeout;
    default:
      return t.account.deleteErrorBody;
  }
}

export function accountDeleteGateErrorText(
  t: Strings,
  reason: AccountDeleteGateReason,
): string {
  switch (reason) {
    case "offline":
      return t.account.deleteErrorOffline;
    case "timeout":
      return t.account.deleteErrorTimeout;
    default:
      return t.account.deleteErrorBody;
  }
}

/** Conservative subscription-risk decision for the deletion warning card. */
export function accountDeletionHasSubscriptionRisk(
  top: MembershipTopState,
  phase: MembershipPhase,
  channel: MembershipPurchaseChannel,
): boolean {
  return (
    top === "PLUS" ||
    top === "PROCESSING" ||
    top === "CHECKING" ||
    top === "CHECK_FAILED" ||
    phase === "active" ||
    phase === "unknown" ||
    channel !== "unknown"
  );
}

export function accountDeletionStoreName(
  channel: MembershipPurchaseChannel,
  platform: PlatformKind | string,
): string {
  if (channel === "app_store") {
    return "App Store";
  }
  if (channel === "google_play") {
    return "Google Play";
  }
  if (platform === "ios") {
    return "App Store";
  }
  if (platform === "android") {
    return "Google Play";
  }
  return "App Store / Google Play";
}
