/** Local cache stats and cleanup DTOs (S7).
 *
 * Only regenerable artifacts are cache. Messages, received media ciphertext,
 * drafts and attachment keys are user data and are never reported or cleared
 * here.
 */

export const CACHE_CATEGORIES = [
  "viewCache",
  "thumbnails",
  "logs",
  "orphanTemp",
  "other",
] as const;

export type CacheCategory = (typeof CACHE_CATEGORIES)[number];

export interface CacheCategoryStats {
  id: CacheCategory;
  bytes: number;
  fileCount?: number;
}

/** Reported but never cleared by the cache commands. */
export interface CacheUserDataStats {
  /** Message database files (main file plus WAL/SHM). */
  databaseBytes: number;
  /** Protected media ciphertext store (`media-objects/`); missing on older shells. */
  mediaObjectsBytes?: number;
  /** Shell-measured drafts; 0 when unavailable. */
  draftBytes: number;
}

export interface CacheStatsResponse {
  /** Sum of the cache categories only, never user data. */
  totalBytes: number;
  categories: CacheCategoryStats[];
  userData: CacheUserDataStats;
  /** False when any measured subtree could not be sized exactly. */
  precise: boolean;
  /** Unix milliseconds. */
  measuredAt: number;
}

/** Absent `scopes` clears every cache category. */
export interface CacheClearRequest {
  scopes?: CacheCategory[];
}

export interface CacheCategoryResult {
  id: CacheCategory;
  freedBytes: number;
  fileCount: number;
  ok: boolean;
}

export interface CacheClearResponse {
  freedBytes: number;
  results: CacheCategoryResult[];
  /** Files skipped because a transfer or view still uses them. */
  skippedActive: number;
}
