import type { SyncPullResponse } from "@keel/contracts";

/**
 * In-memory incremental sync cursor for `sync_pull`.
 *
 * The kernel cursor is the local inbound `server_seq` high-water mark as a
 * decimal string. A null cursor means "local state was reset": the next pull
 * sends no cursor, the kernel answers `resync: true`, and every list refetches
 * in full. Logout and lock clear it so the next session starts from a resync
 * instead of trusting a stale high-water mark.
 */
export class SyncCursor {
  private value: string | null = null;

  read(): string | null {
    return this.value;
  }

  write(value: string | null | undefined): void {
    this.value = parseCursor(value);
  }

  clear(): void {
    this.value = null;
  }
}

/** Shared across page mounts; the UI owns the cursor, not any one screen. */
export const syncCursor = new SyncCursor();

/** Numeric cursor kept as a string; anything else is treated as missing. */
export function parseCursor(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

/**
 * Advances the stored cursor. A malformed `nextCursor` never regresses a
 * valid one, and a response without one leaves the cursor unchanged.
 */
export function nextCursor(
  current: string | null,
  response: SyncPullResponse,
): string | null {
  return parseCursor(response.nextCursor) ?? current;
}

/** True when a sync result means the list/data views must refetch. */
export function requiresRefresh(response: SyncPullResponse): boolean {
  return response.resync || response.changes.length > 0;
}
