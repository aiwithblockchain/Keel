/**
 * Relation-page pull (2C). Pure helpers behind the ChatsScreen bootstrap:
 * the throttle counts from the last completion, and the page loop follows the
 * server's `next` cursor until it runs out or the cap is hit.
 *
 * A failed page is not swallowed here: the rejection propagates to the caller
 * (ChatsScreen), which keeps the local rows and reports nothing.
 */

import type { RelationsSyncResponse } from "@keel/contracts";

export const RELATIONS_SYNC_INTERVAL_MS = 61_000;
export const RELATIONS_SYNC_MAX_PAGES = 5;

export interface RelationsSyncDueInput {
  /** When the previous sync finished (0 = never). */
  lastCompletedAtMs: number;
  nowMs: number;
  intervalMs?: number;
}

/** One sync attempt per interval, measured from the previous completion. */
export function relationsSyncDue({
  lastCompletedAtMs,
  nowMs,
  intervalMs = RELATIONS_SYNC_INTERVAL_MS,
}: RelationsSyncDueInput): boolean {
  if (lastCompletedAtMs <= 0) {
    // Never completed: the first trigger always runs.
    return true;
  }
  return nowMs - lastCompletedAtMs >= intervalMs;
}

export interface RelationPagesResult {
  /** Pages fetched in this run. */
  pages: number;
  /** Sum of every page's `updated` count. */
  updated: number;
  /** The server cursor that was not fetched (absent when the loop finished). */
  lastCursor?: string;
}

export interface RelationPagesOptions {
  maxPages?: number;
  /** Checked between pages; a cancelled run stops before the next fetch. */
  isCancelled?: () => boolean;
}

export async function runRelationPages(
  fetchPage: (cursor?: string) => Promise<RelationsSyncResponse>,
  options: RelationPagesOptions = {},
): Promise<RelationPagesResult> {
  const maxPages = options.maxPages ?? RELATIONS_SYNC_MAX_PAGES;
  const isCancelled = options.isCancelled ?? (() => false);
  let cursor: string | undefined;
  let pages = 0;
  let updated = 0;
  while (pages < maxPages) {
    if (isCancelled()) {
      break;
    }
    const result = await fetchPage(cursor);
    pages += 1;
    updated += result.updated;
    cursor = result.next;
    if (!cursor) {
      return { pages, updated };
    }
  }
  return cursor === undefined
    ? { pages, updated }
    : { pages, updated, lastCursor: cursor };
}
