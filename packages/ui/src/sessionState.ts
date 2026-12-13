import { useSyncExternalStore } from "react";

import type { SessionStatus } from "@keel/contracts";

import type { VaultCoreClient } from "./types.ts";

/**
 * The one in-process view of the signed-in session. Pages read it instead of
 * calling `session_status` on their own, so a login that finishes after a page
 * mounted still lands the address everywhere.
 */
export interface SessionView {
  address: string;
  loggedIn: boolean;
}

let view: SessionView = { address: "", loggedIn: false };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getSessionView(): SessionView {
  return view;
}

/** Single writer: any session status, event re-read or login result. */
export function updateSessionView(
  status: Pick<SessionStatus, "loggedIn" | "address">,
): void {
  const next: SessionView = {
    address: status.address ?? "",
    loggedIn: status.loggedIn,
  };
  if (next.address === view.address && next.loggedIn === view.loggedIn) {
    return;
  }
  view = next;
  emit();
}

/** A hard lock hides the vault; the address must not linger on screen. */
export function clearSessionView(): void {
  updateSessionView({ loggedIn: false });
}

export function subscribeSessionView(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-reads the kernel status; a failed read keeps the last known value. */
export async function refreshSessionView(
  core: Pick<VaultCoreClient, "sessionStatus">,
): Promise<void> {
  try {
    updateSessionView(await core.sessionStatus());
  } catch {
    // Logout/4403/4409 re-reads land here only when the call itself failed;
    // keeping the old value matches "logout keeps local data visible".
  }
}

export function useSessionView(): SessionView {
  return useSyncExternalStore(subscribeSessionView, getSessionView, getSessionView);
}
