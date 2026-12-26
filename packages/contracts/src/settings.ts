export type AutoLockMinutes = 15 | 60 | 240;

/** Hard-lock thresholds, in minutes. Soft lock is fixed and not configurable. */
export const AUTO_LOCK_MINUTES_OPTIONS = [15, 60, 240] as const;

export const DEFAULT_AUTO_LOCK_MINUTES: AutoLockMinutes = 60;

/** Special expiry setting value for "clear local messages at next sign-in". */
export const MESSAGE_EXPIRY_NEXT_LOGIN = 0;

/** Three-day expiry setting value, in seconds. */
export const MESSAGE_EXPIRY_3D_SECS = 259_200;

/**
 * Disappearing-message policy whitelist: Off (null), next sign-in (0),
 * 1 day, 3 days, or 7 days.
 */
export function isValidMessageExpirySecs(
  value: number | null,
): value is 0 | 86_400 | 259_200 | 604_800 | null {
  return (
    value === null ||
    value === MESSAGE_EXPIRY_NEXT_LOGIN ||
    value === 86_400 ||
    value === MESSAGE_EXPIRY_3D_SECS ||
    value === 604_800
  );
}

export const CACHE_CLEANUP_INTERVALS = ["daily", "weekly", "monthly"] as const;

export type CacheCleanupInterval = (typeof CACHE_CLEANUP_INTERVALS)[number];

export const DEFAULT_AUTO_DECRYPT_MESSAGES = true;

export interface Settings {
  autoDecryptMessages: boolean;
  autoLockMinutes: AutoLockMinutes;
  messageExpirySecs: number | null;
  /** Defaults to "daily" when absent from a persisted file. */
  cacheCleanupInterval: CacheCleanupInterval;
}

/** 省略 = 不修改；null = 清除；数字 = 设置。 */
export interface SettingsPatch {
  autoDecryptMessages?: boolean;
  autoLockMinutes?: AutoLockMinutes;
  messageExpirySecs?: number | null;
  /** Wire-wide on input; the core rejects unknown strings with INVALID_INPUT. */
  cacheCleanupInterval?: CacheCleanupInterval;
}

export interface SettingsUpdateRequest {
  patch: SettingsPatch;
}
