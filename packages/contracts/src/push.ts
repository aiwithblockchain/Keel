export type NotificationPermission = "granted" | "denied" | "undetermined";

export interface PushState {
  enabled: boolean;
  permission: NotificationPermission;
  tokenAvailable: boolean;
}

export interface PushSetEnabledRequest {
  enabled: boolean;
}
