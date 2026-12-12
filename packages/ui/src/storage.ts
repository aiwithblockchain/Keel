import type {
  CacheCategory,
  CacheClearResponse,
  CacheStatsResponse,
} from "@keel/contracts";

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Human-readable size, 1024-based; bytes stay whole, larger units keep one
 * decimal below ten so small caches don't all read as "1 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) {
    return `${Math.round(value)} B`;
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${UNITS[unit]}`;
}

/** Totals prefix with the localized "about" only when the measurement was not
 * exact (design §3.3). */
export function formatTotal(
  bytes: number,
  precise: boolean,
  approx: (size: string) => string,
): string {
  const size = formatBytes(bytes);
  return precise ? size : approx(size);
}

export interface StorageRow {
  id: CacheCategory;
  bytes: number;
  /** Zero categories stay listed but muted; thumbnails/logs are never
   * separately clearable, so they stay muted even if a future core reports
   * bytes for them. */
  muted: boolean;
}

const CATEGORY_ORDER: readonly CacheCategory[] = [
  "viewCache",
  "thumbnails",
  "logs",
  "orphanTemp",
  "other",
];

/** Rows for the cache section: fixed order, `other` hidden while zero. */
export function storageRows(stats: CacheStatsResponse): StorageRow[] {
  const byId = new Map(stats.categories.map((row) => [row.id, row.bytes]));
  return CATEGORY_ORDER.map((id) => ({ id, bytes: byId.get(id) ?? 0 }))
    .filter((row) => row.id !== "other" || row.bytes > 0)
    .map((row) => ({
      ...row,
      muted: row.bytes === 0 || row.id === "thumbnails" || row.id === "logs",
    }));
}

export type ClearOutcome =
  | { kind: "freed" | "partial"; bytes: number; skippedActive: number }
  | { kind: "failed" };

/** Classifies a clear response: nothing cleared at all is a failure, some
 * categories failing is a partial success, otherwise freed bytes. */
export function clearOutcome(response: CacheClearResponse): ClearOutcome {
  const total = response.results.length;
  const failed = response.results.filter((row) => !row.ok).length;
  if (total > 0 && failed === total) {
    return { kind: "failed" };
  }
  return {
    kind: failed > 0 ? "partial" : "freed",
    bytes: response.freedBytes,
    skippedActive: response.skippedActive,
  };
}

/**
 * Focus trap step for the confirm dialog: Tab/Shift+Tab wrap inside the
 * dialog. `index` is the focused element's position (-1 when focus is outside).
 */
export function nextFocusIndex(
  index: number,
  shift: boolean,
  length: number,
): number {
  if (length <= 0) {
    return -1;
  }
  if (shift) {
    return index <= 0 ? length - 1 : index - 1;
  }
  return index === -1 || index >= length - 1 ? 0 : index + 1;
}
