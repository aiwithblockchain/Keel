import type { PermissionStatus } from "@keel/contracts";

const PERMISSION_STATUSES: readonly PermissionStatus[] = [
  "notDetermined",
  "granted",
  "denied",
  "restricted",
  "limited",
  "unknown",
];

/**
 * Whitelists the status strings the shell may return. Kotlin encodes the value
 * and Rust forwards it verbatim, so anything unexpected (a busy marker, a
 * misplaced uppercase) must read as unknown instead of being trusted as a
 * typed status.
 */
export function permissionStatus(raw: string): PermissionStatus {
  return (PERMISSION_STATUSES as readonly string[]).includes(raw)
    ? (raw as PermissionStatus)
    : "unknown";
}
