export type LockTimeoutSecs = 300 | 3600 | 86400 | 604800;

export const LOCK_TIMEOUT_OPTIONS = [300, 3600, 86400, 604800] as const;

export interface Settings {
  autoDecrypt: boolean;
  lockTimeoutSecs: LockTimeoutSecs;
  messageExpirySecs: number | null;
}

/** 省略 = 不修改；null = 清除；数字 = 设置。 */
export interface SettingsPatch {
  autoDecrypt?: boolean;
  lockTimeoutSecs?: LockTimeoutSecs;
  messageExpirySecs?: number | null;
}

export interface SettingsUpdateRequest {
  patch: SettingsPatch;
}
