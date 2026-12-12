export type LockTimeoutSecs = 300 | 3600 | 86400 | 604800;

export const LOCK_TIMEOUT_OPTIONS = [300, 3600, 86400, 604800] as const;

export const CACHE_CLEANUP_INTERVALS = ["daily", "weekly", "monthly"] as const;

export type CacheCleanupInterval = (typeof CACHE_CLEANUP_INTERVALS)[number];

export interface Settings {
  autoDecrypt: boolean;
  lockTimeoutSecs: LockTimeoutSecs;
  messageExpirySecs: number | null;
  /** Defaults to "daily" when absent from a persisted file. */
  cacheCleanupInterval: CacheCleanupInterval;
}

/** 省略 = 不修改；null = 清除；数字 = 设置。 */
export interface SettingsPatch {
  autoDecrypt?: boolean;
  lockTimeoutSecs?: LockTimeoutSecs;
  messageExpirySecs?: number | null;
  /** Wire-wide on input; the core rejects unknown strings with INVALID_INPUT. */
  cacheCleanupInterval?: CacheCleanupInterval;
}

export interface SettingsUpdateRequest {
  patch: SettingsPatch;
}
