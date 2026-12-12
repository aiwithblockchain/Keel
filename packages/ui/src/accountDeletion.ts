import type { CommandError } from "@keel/contracts";

import type { Strings } from "./i18n.ts";

/**
 * navigator.onLine is the only connectivity signal the UI has; when it is
 * unavailable the app assumes online and lets the kernel decide.
 */
export function readOnline(nav?: { onLine?: boolean } | null): boolean {
  return nav?.onLine !== false;
}

/** A server deletion is only requested while online; offline forces local. */
export function effectiveDeleteServer(
  online: boolean,
  wantsServer: boolean,
): boolean {
  return online && wantsServer;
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
