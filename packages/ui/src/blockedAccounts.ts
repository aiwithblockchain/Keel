import type { BlockedAddress } from "@keel/contracts";

export interface BlockedListFailureResolution {
  phase: "ready" | "error";
  rows: BlockedAddress[];
  errorCode: string;
  inlineError: boolean;
}

/**
 * Fail-closed outcome for a failed network `block_list`:
 * - local rows (or an already rendered list) keep the list + protection items
 *   and surface an inline retryable error;
 * - no local data at all becomes the full error page.
 */
export function resolveBlockedListFailure(input: {
  localRows?: readonly BlockedAddress[] | null;
  renderedRows?: readonly BlockedAddress[] | null;
  code?: string | null;
}): BlockedListFailureResolution {
  const errorCode = input.code || "INTERNAL";
  const rows =
    input.localRows && input.localRows.length > 0
      ? input.localRows.map((row) => ({ ...row }))
      : input.renderedRows && input.renderedRows.length > 0
        ? input.renderedRows.map((row) => ({ ...row }))
        : [];
  if (rows.length > 0) {
    return { phase: "ready", rows, errorCode, inlineError: true };
  }
  return { phase: "error", rows: [], errorCode, inlineError: false };
}

/** A refresh response may land only if it is still the newest and mounted. */
export function isBlockedRefreshCurrent(
  sequence: number,
  latestSequence: number,
  mounted: boolean,
): boolean {
  return mounted && sequence === latestSequence;
}

/** Merge remote/local rows with demo rows without duplicating addresses. */
export function mergeBlockedRows(
  primary: readonly BlockedAddress[],
  extra: readonly BlockedAddress[],
): BlockedAddress[] {
  const seen = new Set<string>();
  const merged: BlockedAddress[] = [];
  for (const row of [...primary, ...extra]) {
    const key = row.address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push({ ...row });
    }
  }
  return merged;
}
