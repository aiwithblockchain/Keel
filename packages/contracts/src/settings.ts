export type AutoLockMinutes = 15 | 60 | 240;

/** Hard-lock thresholds, in minutes. Soft lock is fixed and not configurable. */
export const AUTO_LOCK_MINUTES_OPTIONS = [15, 60, 240] as const;

export const DEFAULT_AUTO_LOCK_MINUTES: AutoLockMinutes = 60;

/** Disappearing-message policy whitelist: Off (null), 24 hours, or 7 days. */
export function isValidMessageExpirySecs(
  value: number | null,
): value is 86_400 | 604_800 | null {
  return value === null || value === 86_400 || value === 604_800;
}

export const CACHE_CLEANUP_INTERVALS = ["daily", "weekly", "monthly"] as const;

export type CacheCleanupInterval = (typeof CACHE_CLEANUP_INTERVALS)[number];

export interface Settings {
  autoDecrypt: boolean;
  autoLockMinutes: AutoLockMinutes;
  messageExpirySecs: number | null;
  /** Defaults to "daily" when absent from a persisted file. */
  cacheCleanupInterval: CacheCleanupInterval;
}

/** 省略 = 不修改；null = 清除；数字 = 设置。 */
export interface SettingsPatch {
  autoDecrypt?: boolean;
  autoLockMinutes?: AutoLockMinutes;
  messageExpirySecs?: number | null;
  /** Wire-wide on input; the core rejects unknown strings with INVALID_INPUT. */
  cacheCleanupInterval?: CacheCleanupInterval;
}

export interface SettingsUpdateRequest {
  patch: SettingsPatch;
}
