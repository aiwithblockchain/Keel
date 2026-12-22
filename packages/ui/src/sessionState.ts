import { useSyncExternalStore } from "react";

import type { SessionStatus } from "@keel/contracts";

import { isSessionEndedCode } from "./sessionAutoLogin.ts";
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

export type SessionInvalidationReason = "replaced" | "expired" | "again";

export interface SessionInvalidation {
  closeCode: 4401 | 4403 | 4409;
  reason: SessionInvalidationReason;
}

const TERMINAL_CODES = [4401, 4403, 4409] as const;
type TerminalCode = (typeof TERMINAL_CODES)[number];

let invalidation: SessionInvalidation | null = null;
let invalidationEpoch = 0;
let reloginSucceeded = false;
const invalidationListeners = new Set<() => void>();

function emitInvalidation(): void {
  for (const listener of [...invalidationListeners]) {
    listener();
  }
}

/**
 * The global fail-closed gate state. Only a terminal WS close (4401/4403/4409)
 * sets it; an explicit logout, erase or ordinary lock must never reach here.
 * Every terminal event and every exit bumps the epoch so an in-flight relogin
 * can detect a second 4409 or an intervening erase.
 */
export function markSessionInvalidated(closeCode: number | null | undefined): void {
  if (!isSessionEndedCode(closeCode)) {
    return;
  }
  const code = TERMINAL_CODES.includes(closeCode as TerminalCode)
    ? (closeCode as TerminalCode)
    : 4401;
  invalidationEpoch += 1;
  if (invalidation !== null) {
    return;
  }
  const reason: SessionInvalidationReason =
    reloginSucceeded && code === 4409
      ? "again"
      : code === 4409
        ? "replaced"
        : "expired";
  reloginSucceeded = false;
  invalidation = { closeCode: code, reason };
  emitInvalidation();
}

/** Success is the only relogin exit; erase/new-vault clears without arming "again". */
export function clearSessionInvalidation(options?: {
  reloginSucceeded?: boolean;
}): void {
  reloginSucceeded = options?.reloginSucceeded === true;
  if (invalidation === null) {
    return;
  }
  invalidationEpoch += 1;
  invalidation = null;
  emitInvalidation();
}

export function getSessionInvalidation(): SessionInvalidation | null {
  return invalidation;
}

export function isSessionInvalidated(): boolean {
  return invalidation !== null;
}

export function getSessionInvalidationEpoch(): number {
  return invalidationEpoch;
}

export function subscribeSessionInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

export function useSessionInvalidation(): SessionInvalidation | null {
  return useSyncExternalStore(
    subscribeSessionInvalidation,
    getSessionInvalidation,
    getSessionInvalidation,
  );
}
