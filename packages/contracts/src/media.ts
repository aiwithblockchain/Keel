export type MediaKind = "image" | "voice";
/** `"preview"` is reserved for compatibility; this client only produces `"media"`. */
export type MediaVariant = "media" | "preview";
export type MediaTaskPhase = "running" | "completed" | "failed" | "cancelled";

/** What a running task is doing; shells that predate the field omit it. */
export type MediaTaskStage =
  | "encrypting"
  | "uploading"
  | "downloading"
  | "decrypting"
  | "writing";

/** Bytes are only for small payloads (recommended ≤256 KiB); larger media must use a handle. Each element is 0–255 and the core validates the range. */
export type MediaPlaintextSource =
  | { kind: "bytes"; bytes: number[] }
  | { kind: "handle"; handle: string; size: number };

export interface MediaExtraMeta {
  durationMs?: number;
  width?: number;
  height?: number;
}

export interface MediaUploadRequest {
  taskId: string;
  uploadId: string;
  messageId: string;
  attachmentId: string;
  /** Recipient address; sent as the X-Keel-To header. */
  to: string;
  variant: MediaVariant;
  kind: MediaKind;
  mime: string;
  plaintextSize: number;
  plaintext: MediaPlaintextSource;
  extraMeta?: MediaExtraMeta;
}

export interface MediaUploadResponse {
  taskId: string;
  uploadId: string;
  mediaId: string;
  attachmentId: string;
  variant: MediaVariant;
  acceptedAt: number;
  expiresAt: number;
  ciphertextSize: number;
  ciphertextSha256: string;
}

export interface MediaDownloadRequest {
  taskId: string;
  mediaId: string;
}

export interface MediaMeta {
  kind: MediaKind;
  mime: string;
  plaintextSize: number;
  durationMs?: number;
  width?: number;
  height?: number;
}

/** Same small-payload rule as MediaPlaintextSource: ≤256 KiB, elements 0–255. */
export type MediaPayload =
  | { kind: "handle"; handle: string }
  | { kind: "bytes"; bytes: number[] };

export interface MediaDownloadResponse {
  taskId: string;
  mediaId: string;
  meta: MediaMeta;
  payload: MediaPayload;
  ciphertextSize: number;
  ciphertextSha256: string;
  plaintextSha256?: string;
  expiresAt: number;
}

export interface MediaAckRequest {
  mediaId: string;
}

export interface MediaAckResponse {
  mediaId: string;
  ackedAt: number | null;
  alreadyAcked: boolean;
}

export interface MediaCancelRequest {
  taskId: string;
}

export interface MediaCancelResponse {
  taskId: string;
  cancelled: boolean;
}
