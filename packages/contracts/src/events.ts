import type { CommandError } from "./errors.ts";
import type { MediaTaskPhase } from "./media.ts";
import type { VaultLockReason } from "./vault.ts";

export const UI_EVENTS = {
  pushWake: "push-wake",
  bioInvalidated: "bio-invalidated",
  appLocked: "app-locked",
  softLocked: "soft-locked",
  mediaUploadProgress: "media-upload-progress",
  mediaDownloadProgress: "media-download-progress",
} as const;

export type UiEventName = (typeof UI_EVENTS)[keyof typeof UI_EVENTS];

export type PushWakePayload = Record<string, never>;
export type SoftLockedPayload = Record<string, never>;

export const BIO_INVALIDATED_CODES = ["BIOMETRIC_KEY_INVALIDATED"] as const;

export type BioInvalidatedCode = (typeof BIO_INVALIDATED_CODES)[number];

export interface BioInvalidatedPayload {
  code: BioInvalidatedCode;
}

export interface AppLockedPayload {
  reason: VaultLockReason;
}

export interface MediaUploadProgressPayload {
  taskId: string;
  uploadId: string;
  messageId?: string;
  mediaId?: string;
  phase: MediaTaskPhase;
  uploadedBytes: number;
  totalBytes: number | null;
  error?: CommandError;
}

export interface MediaDownloadProgressPayload {
  taskId: string;
  mediaId: string;
  phase: MediaTaskPhase;
  downloadedBytes: number;
  totalBytes: number | null;
  error?: CommandError;
}

export interface UiEventPayloads {
  "push-wake": PushWakePayload;
  "bio-invalidated": BioInvalidatedPayload;
  "app-locked": AppLockedPayload;
  "soft-locked": SoftLockedPayload;
  "media-upload-progress": MediaUploadProgressPayload;
  "media-download-progress": MediaDownloadProgressPayload;
}
