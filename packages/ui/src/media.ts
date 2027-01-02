import type {
  CommandError,
  MediaDownloadProgressPayload,
  MediaTaskStage,
  MediaUploadProgressPayload,
  MessageSendResponse,
} from "@keel/contracts";
import { newClientId } from "./chats.ts";

/**
 * Media basics adapter contract for the shared UI.
 *
 * The shell owns pickers, camera, recording and image conversion; the UI only
 * orchestrates. Results mirror `client/android/src/media.ts` (flat tuples in
 * Rust, rebuilt there). Shells that have not wired media simply omit
 * `MediaProvider`, and the chat hides its attachment entries.
 */
export type MediaSource = "library" | "camera";

export interface PickedImage {
  /** App-private original; kept until the preview is confirmed. */
  path: string;
  /** JPEG preview, long edge ≤ 320. */
  previewPath: string;
  mime: string;
  width: number;
  height: number;
  /** Display filename, provided only by the library picker. Camera, unnamed
   *  or older shell results omit it. Never used as a path. */
  filename?: string;
}

export interface Recording {
  path: string;
  mime: string;
  durationMs: number;
  sizeBytes: number;
}

/**
 * Library multi-select result. The picks keep the user's selection order;
 * a cancel is `{ picks: [], failed: 0 }`, and an all-failed read is
 * `{ picks: [], failed: n }`, so the two stay distinguishable.
 */
export interface PickedImages {
  picks: PickedImage[];
  failed: number;
}

export interface ConvertedImage {
  path: string;
  mime: string;
  width: number;
  height: number;
  sizeBytes: number;
}

/** One device album for the in-app picker; `count` is the image count. */
export interface LibraryAlbum {
  id: string;
  name: string;
  count: number;
}

/** One library image in the in-app picker grid. */
export interface LibraryPhoto {
  /** Shell-local asset id, opaque to the UI. */
  id: string;
  /** Cached grid thumbnail path (displayed through `displayUrl`). */
  thumbPath: string;
  width: number;
  height: number;
  takenAt: number;
}

export interface LibraryPhotoPage {
  items: LibraryPhoto[];
  /** Total images in the current album. */
  total: number;
  hasMore: boolean;
}

export interface MediaAdapter {
  /** Opens the system picker or camera; `null` means the user cancelled. */
  pickImage(source: MediaSource): Promise<PickedImage | null>;
  /**
   * Opens the library multi-select picker (the shell fixes the limit at 9).
   * Optional: shells that have not wired it keep the single-image flow.
   */
  pickImages?(source: MediaSource): Promise<PickedImages>;
  /**
   * In-app photo picker support. Shells that wire all four methods show the
   * custom "Recents" picker; the library permission is requested on first use
   * and a refusal rejects with FORBIDDEN. `albumId` "" means all recent photos.
   */
  libraryAlbums?(): Promise<LibraryAlbum[]>;
  libraryPhotos?(
    albumId: string,
    offset: number,
    limit: number,
  ): Promise<LibraryPhotoPage>;
  /** Larger cached preview for the picker preview screen; returns a path. */
  libraryPreview?(id: string): Promise<string>;
  /** Copies the selected items into drafts in selection order. */
  libraryImport?(ids: string[]): Promise<PickedImages>;
  /** Converts the picked original for sending (shell-side JPEG). */
  imageToJpeg(
    path: string,
    options?: { original?: boolean },
  ): Promise<ConvertedImage>;
  /** Requests the microphone on first use; throws FORBIDDEN when refused. */
  recordStart(): Promise<void>;
  recordStop(): Promise<Recording>;
  /** Stops any recording and deletes the unfinished clip. */
  recordCancel(): Promise<void>;
  /** Deletes unfinished drafts; returns how many files were removed. */
  cleanupTemp(): Promise<number>;
  /** URL usable by `<img>`/`<audio>` in this runtime (asset URL or data URL). */
  displayUrl(path: string): string;
  /**
   * Copies one ready local image file to the system clipboard (shell command
   * `clipboard_write_image`). Resolves true only when the image was written;
   * any refusal or failure resolves false. Optional: shells without the
   * command fail closed and the menu keeps Copy image disabled on tap.
   */
  writeImageToClipboard?(path: string, mime: string): Promise<boolean>;
  /** Encrypt, upload and send one media message (shell pipeline). */
  sendMedia(options: MediaSendOptions): Promise<SentMedia>;
  /** Downloads and decrypts one media object into the local temp dir. */
  download(
    mediaId: string,
    onProgress?: (fraction: number | null, stage?: MediaTaskStage) => void,
  ): Promise<DownloadedMedia>;
  /** "Persisted locally" receipt: the relay drops its copy, the kernel keeps
   * the encrypted object for offline materialization. Idempotent. */
  ack(mediaId: string): Promise<void>;
  /** Cancels an in-flight upload/download task. */
  cancelTask(taskId: string): Promise<void>;
  /** Shell upload progress; resolves to an unsubscribe function. */
  onUploadProgress(
    handler: (payload: MediaUploadProgressPayload) => void,
  ): Promise<() => void>;
  /** Shell download progress; resolves to an unsubscribe function. */
  onDownloadProgress(
    handler: (payload: MediaDownloadProgressPayload) => void,
  ): Promise<() => void>;
}

/** A local file staged in the shell's media temp dir, ready for upload. */
export interface MediaFileSource {
  path: string;
  sizeBytes: number;
  mime: string;
  kind: "image" | "voice";
  durationMs?: number;
  width?: number;
  height?: number;
  /** Display filename; passed through only for library-picked images.
   *  Voice and camera sources omit it. */
  filename?: string;
}

export interface MediaSendIds {
  /** Local message id used by `message_send` for idempotency. */
  messageId: string;
  /** One id shared by the main and preview objects of this attachment. */
  attachmentId: string;
  /** Reuse on retry so the kernel keeps the already-encrypted ciphertext. */
  uploadId?: string;
}

export interface MediaUploadedInfo {
  uploadId: string;
  mediaId: string;
}

export interface MediaSendOptions {
  to: string;
  clientId: string;
  ids: MediaSendIds;
  main: MediaFileSource;
  text?: string;
  /** Target message id this send replies to, when present. */
  replyTo?: string;
  /** Called with the shell task id so the UI can cancel the transfer. */
  onTask?: (taskId: string) => void;
  /**
   * Called as soon as upload completes, before `message_send`. The queue keeps
   * these ids even if sending then fails (including BLOCKED).
   */
  onUploaded?: (info: MediaUploadedInfo) => void;
}

/** Result of one media send; keep `uploadId` for a retry. */
export interface SentMedia {
  uploadId: string;
  mediaId: string;
  response: MessageSendResponse;
}

export interface DownloadedMedia {
  mediaId: string;
  path: string;
  mime: string;
  durationMs?: number;
  width?: number;
  height?: number;
}

/** UI state of one media object's bytes. */
export type MediaDownloadState =
  | { phase: "downloading"; progress: number | null; stage?: MediaTaskStage }
  | {
      phase: "ready";
      /** Original local path `url` was built from (never re-derived from `url`). */
      path: string;
      url: string;
      mime: string;
      durationMs?: number;
      width?: number;
      height?: number;
    }
  | { phase: "failed"; code: string };

/** A local copy the sender already holds, keyed by the persisted message id. */
export interface LocalMediaSeed {
  /** Original local path `url` was built from. */
  path: string;
  url: string;
  mime: string;
  durationMs?: number;
  width?: number;
  height?: number;
}

/**
 * First frame for the sender's own row: while a server copy is not ready, the
 * local file the bubble was sent from wins, so no skeleton flashes between the
 * local bubble and the persisted row. The receiver never has a seed and keeps
 * its download state unchanged.
 */
export function viewWithLocalCopy(
  downloaded: MediaDownloadState | undefined,
  local: LocalMediaSeed | undefined,
): MediaDownloadState | undefined {
  if (!local) {
    return downloaded;
  }
  if (downloaded?.phase === "ready") {
    return downloaded;
  }
  return {
    phase: "ready",
    path: local.path,
    url: local.url,
    mime: local.mime,
    durationMs: local.durationMs,
    width: local.width,
    height: local.height,
  };
}

/** Recipient for one outgoing media message; ids are minted per draft. */
export interface MediaSendContext {
  to: string;
}

export const VOICE_MIN_MS = 1_000;
export const VOICE_MAX_MS = 60_000;

/** Sent image bubbles fit inside this box, preserving their aspect ratio. */
export const MEDIA_BUBBLE_MAX_WIDTH = 150;
export const MEDIA_BUBBLE_MAX_HEIGHT = 200;

/**
 * Display width for an image bubble: the natural width capped so the image
 * also fits the height bound without cropping. Undefined while dimensions are
 * unknown (the bubble falls back to the CSS cap).
 */
export function mediaBubbleWidth(
  naturalWidth: number | undefined,
  naturalHeight: number | undefined,
): number | undefined {
  const w = naturalWidth ?? 0;
  const h = naturalHeight ?? 0;
  if (w <= 0) {
    return undefined;
  }
  const byHeight = h > 0 ? (MEDIA_BUBBLE_MAX_HEIGHT * w) / h : Infinity;
  return Math.min(w, MEDIA_BUBBLE_MAX_WIDTH, byHeight);
}

/**
 * Device-side contention reported by a shell (camera or recorder already in
 * use). It is neither a permission problem nor a defect: the UI says "try
 * again in a moment" and the next attempt is legitimate.
 */
export const MEDIA_BUSY_CODE = "CONFLICT";

/** True when a failure code means "busy right now", not "send failed". */
export function isMediaBusyCode(code: string): boolean {
  return code === MEDIA_BUSY_CODE;
}
/** A drag this far above the press point arms the cancel gesture. */
export const VOICE_CANCEL_DISTANCE = 64;

/** Attachment flow: idle → picking → preview → sending → idle/failed. */
export type MediaFlow =
  | { phase: "idle" }
  | { phase: "picking"; source: MediaSource }
  | { phase: "preview"; source: MediaSource; image: PickedImage }
  | { phase: "sending"; source: MediaSource; image: PickedImage }
  | {
      phase: "failed";
      source: MediaSource;
      image: PickedImage | null;
      code: string;
    };

export type MediaFlowEvent =
  | { type: "pick"; source: MediaSource }
  | { type: "picked"; image: PickedImage }
  | { type: "send" }
  | { type: "sent" }
  | { type: "cancelled" }
  | { type: "failed"; code: string }
  | { type: "retry" };

export function mediaFlowReduce(
  state: MediaFlow,
  event: MediaFlowEvent,
): MediaFlow {
  switch (event.type) {
    case "pick":
      return { phase: "picking", source: event.source };
    case "picked":
      return state.phase === "picking"
        ? { phase: "preview", source: state.source, image: event.image }
        : state;
    case "send":
      if (state.phase === "sending") {
        return state;
      }
      if (state.phase === "preview") {
        return { phase: "sending", source: state.source, image: state.image };
      }
      if (state.phase === "failed" && state.image) {
        return { phase: "sending", source: state.source, image: state.image };
      }
      return state;
    case "sent":
      return { phase: "idle" };
    case "cancelled":
      return state.phase === "idle" ? state : { phase: "idle" };
    case "failed":
      if (state.phase === "picking") {
        return { phase: "failed", source: state.source, image: null, code: event.code };
      }
      if (state.phase === "sending") {
        return { phase: "failed", source: state.source, image: state.image, code: event.code };
      }
      return state;
    case "retry":
      if (state.phase !== "failed") {
        return state;
      }
      return state.image
        ? { phase: "sending", source: state.source, image: state.image }
        : { phase: "picking", source: state.source };
  }
}

/** Milliseconds since the press, clamped to the recorder's 60 s limit. */
export function voiceElapsedMs(startedAt: number, now: number): number {
  const elapsed = now - startedAt;
  if (!Number.isFinite(elapsed) || elapsed < 0) {
    return 0;
  }
  return Math.min(elapsed, VOICE_MAX_MS);
}

/** Upward drag distance (positive is up) that arms the cancel gesture. */
export function isVoiceCancelGesture(deltaY: number): boolean {
  return deltaY <= -VOICE_CANCEL_DISTANCE;
}

export function isVoiceTooShort(durationMs: number): boolean {
  return durationMs < VOICE_MIN_MS;
}

export function isVoiceAtLimit(elapsedMs: number): boolean {
  return elapsedMs >= VOICE_MAX_MS;
}

/** `0:07`, `1:00` — recording timer and voice-bubble caption. */
export function formatVoiceDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Command error code carried by a rejected adapter call, `INTERNAL` otherwise. */
export function mediaErrorCode(failure: unknown): string {
  const code = (failure as Partial<CommandError> | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : "INTERNAL";
}

/**
 * True when a download can never succeed again (relay copy acked/expired);
 * Retry must be hidden instead of looping.
 */
export function isMediaGone(code: string): boolean {
  return code === "NOT_FOUND" || code === "MEDIA_EXPIRED";
}

/**
 * View-only download for media this device sent: sender/view use, and it must
 * NEVER ack — an ack is the recipient's "persisted locally" receipt that lets
 * the relay drop its copy. Do not use this on the receive path; there the
 * receipt is required, so use {@link downloadAndAck}.
 */
export function downloadForView(
  adapter: MediaAdapter,
  mediaId: string,
  onProgress?: (fraction: number | null, stage?: MediaTaskStage) => void,
): Promise<DownloadedMedia> {
  return adapter.download(mediaId, onProgress);
}

/**
 * Downloads one received object and acknowledges a successful download. The
 * kernel keeps the encrypted copy locally, so each later view re-downloads
 * and materializes offline without the relay; a repeated ack is idempotent.
 * A failed download is never acked.
 */
export async function downloadAndAck(
  adapter: MediaAdapter,
  mediaId: string,
  onProgress?: (fraction: number | null, stage?: MediaTaskStage) => void,
): Promise<DownloadedMedia> {
  const downloaded = await adapter.download(mediaId, onProgress);
  try {
    await adapter.ack(mediaId);
  } catch {
    // The relay copy expires with its TTL.
  }
  return downloaded;
}

export interface LocalImageBubble {
  /** Server/kernel message id, so the refresh can drop the local copy. */
  messageId?: string;
  url: string;
  width: number;
  height: number;
  sentAt: number;
}

export interface LocalVoiceBubble {
  /** Server/kernel message id, so the refresh can drop the local copy. */
  messageId?: string;
  url: string;
  durationMs: number;
  sentAt: number;
}

export interface MediaSessionCallbacks {
  onChange?: (flow: MediaFlow) => void;
  /** Send finished: the local bubble carries a displayable URL for now. */
  onImageSent?: (bubble: LocalImageBubble) => void;
  onVoiceSent?: (bubble: LocalVoiceBubble) => void;
  onPermissionDenied?: (kind: "microphone" | "camera") => void;
  /** Recorder occupied or already stopped (`BUSY` / `INVALID_INPUT`). */
  onRecordingBusy?: (code: string) => void;
  /** Picking or conversion failed. */
  onError?: (code: string) => void;
  /** The upload/message send failed after the image was prepared. */
  onImageFailed?: (code: string) => void;
  /** The server refused media for this account (`MEMBERSHIP_REQUIRED`). */
  onMembershipRequired?: () => void;
  /** Upload progress of the current send, 0..1; null clears the bar. */
  onSendProgress?: (fraction: number | null) => void;
  /** What the send is doing; null once the upload leg is over. */
  onSendStage?: (stage: "encrypting" | "uploading" | null) => void;
  /** A recorded clip failed to send; Retry can resend the same clip. */
  onVoiceFailed?: (code: string) => void;
  /** Upload completed before message_send; ids stay reusable after failure. */
  onUploaded?: (info: MediaUploadedInfo) => void;
}

async function quiet(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch {
    // Cleanup and cancel are best effort; the UI state is the source of truth.
  }
}

/**
 * Serializes draft cleanup across sessions: an unmounting chat's `dispose`
 * must not run its wipe after the next session already started picking.
 */
let cleanupChain: Promise<void> = Promise.resolve();

export function cleanupDraftsSerialized(
  adapter: MediaAdapter,
): Promise<void> {
  cleanupChain = cleanupChain.then(() => quiet(() => adapter.cleanupTemp()));
  return cleanupChain;
}

/**
 * Framework-free attachment/recording workflow. ChatScreen mirrors {@link flow}
 * into React state and receives sent bubbles through the callbacks; the
 * session owns every temp-file side effect so it can be unit-tested with a
 * fake adapter.
 *
 * Sending is the real pipeline: convert → `adapter.sendMedia` (encrypt, upload,
 * message_send). The first attempt mints the message/attachment/upload ids and
 * later retries reuse them, so the kernel can keep the already-encrypted
 * ciphertext and the already-converted JPEG. Drafts (`shell/drafts`) are
 * cleared after a successful send, on cancel and on dispose; adopted
 * downloads live in `shell/received` and are never touched by that cleanup.
 */
export class MediaSession {
  readonly adapter: MediaAdapter;
  private callbacks: MediaSessionCallbacks;
  private now: () => number;
  private flowState: MediaFlow = { phase: "idle" };
  private recording: { startedAt: number } | null = null;
  /** A recordStart is in flight (the microphone permission prompt). */
  private startInFlight = false;
  /** The press that owns the pending start was released; cancel silently. */
  private startCanceled = false;
  private disposed = false;
  /** Context (peer) of the current image draft. */
  private sendContext: MediaSendContext | null = null;
  /** Ids for the in-flight/sent image; retry reuses them. */
  private imageIds: MediaSendIds | null = null;
  /** First successful conversion; retries reuse it instead of transcoding. */
  private imageConverted: ConvertedImage | null = null;
  /** A recorded clip waiting for a successful send (retry target). */
  private voice: {
    context: MediaSendContext;
    source: MediaFileSource;
    ids: MediaSendIds;
  } | null = null;
  /** Task id of the in-flight shell transfer, for cancel. */
  private activeTaskId: string | null = null;
  /** Upload id used by the progress filter. */
  private activeUploadId: string | null = null;
  /** True while draft files may exist in `shell/drafts`. */
  private draftsDirty = false;
  /** Terminal invalidation preserves drafts across disposal. */
  private preserveDrafts = false;
  /** Set while a cleanup is running so a new pick waits for it. */
  private cleanupInFlight: Promise<void> | null = null;
  private progressUnlisten: (() => void) | null = null;

  constructor(
    adapter: MediaAdapter,
    callbacks: MediaSessionCallbacks = {},
    now: () => number = Date.now,
  ) {
    // Explicit fields: the test runner strips types without parameter
    // properties.
    this.adapter = adapter;
    this.callbacks = callbacks;
    this.now = now;
    void this.watchProgress();
  }

  private async watchProgress(): Promise<void> {
    try {
      const unlisten = await this.adapter.onUploadProgress((payload) => {
        if (this.disposed || payload.uploadId !== this.activeUploadId) {
          return;
        }
        if (payload.phase === "running") {
          if (payload.stage === "encrypting" || payload.stage === "uploading") {
            this.callbacks.onSendStage?.(payload.stage);
          }
          // Encryption bytes are not upload progress, and the network leg has
          // no byte callbacks: a fraction here would misread "encryption
          // finished" as "upload finished". The UI stages the copy instead.
          this.callbacks.onSendProgress?.(null);
        } else if (payload.phase === "completed") {
          this.callbacks.onSendStage?.(null);
          this.callbacks.onSendProgress?.(1);
        } else if (payload.phase === "cancelled") {
          this.callbacks.onSendStage?.(null);
          this.callbacks.onSendProgress?.(null);
        } else if (payload.phase === "failed") {
          this.callbacks.onSendStage?.(null);
          this.callbacks.onSendProgress?.(null);
        }
      });
      if (this.disposed) {
        unlisten();
      } else {
        this.progressUnlisten = unlisten;
      }
    } catch {
      // Progress is cosmetic; sending works without it.
    }
  }

  get flow(): MediaFlow {
    return this.flowState;
  }

  /**
   * Adopts an image the multi-select command already returned into the same
   * single-image preview; the picker is not reopened.
   */
  async adoptImage(image: PickedImage): Promise<void> {
    await this.cleanupInFlight;
    if (this.disposed) {
      return;
    }
    this.imageIds = null;
    this.imageConverted = null;
    this.sendContext = null;
    this.draftsDirty = true;
    this.set({ phase: "preview", source: "library", image });
  }

  /**
   * Hands the previewed image to the send queue. The draft leaves the session
   * (flow returns to idle) but its files stay on disk until the queue is done
   * with them; unlike {@link cancel}, this never triggers a temp cleanup.
   */
  takeImageDraft(): PickedImage | null {
    const flow = this.flowState;
    if (flow.phase !== "preview") {
      return null;
    }
    const image = flow.image;
    this.imageIds = null;
    this.imageConverted = null;
    this.sendContext = null;
    this.set(mediaFlowReduce(flow, { type: "cancelled" }));
    return image;
  }

  private set(flow: MediaFlow): void {
    this.flowState = flow;
    this.callbacks.onChange?.(flow);
  }

  async pick(source: MediaSource): Promise<void> {
    // A cleanup still running (e.g. after the previous send) must finish
    // first, or it would delete the file this pick is about to create.
    await this.cleanupInFlight;
    this.imageIds = null;
    this.imageConverted = null;
    this.sendContext = null;
    this.set(mediaFlowReduce(this.flowState, { type: "pick", source }));
    try {
      const image = await this.adapter.pickImage(source);
      if (this.disposed) {
        return;
      }
      if (image) {
        this.draftsDirty = true;
      }
      this.set(
        mediaFlowReduce(
          this.flowState,
          image ? { type: "picked", image } : { type: "cancelled" },
        ),
      );
    } catch (failure) {
      if (this.disposed) {
        return;
      }
      const code = mediaErrorCode(failure);
      if (code === "FORBIDDEN" && source === "camera") {
        this.callbacks.onPermissionDenied?.("camera");
      } else {
        this.callbacks.onError?.(code);
      }
      this.set(mediaFlowReduce(this.flowState, { type: "failed", code }));
    }
  }

  /** Retries the failed step: the conversion when an image was kept, else the picker. */
  async retry(): Promise<void> {
    const flow = this.flowState;
    if (flow.phase !== "failed") {
      return;
    }
    if (flow.image) {
      await this.sendImage();
    } else {
      await this.pick(flow.source);
    }
  }

  /** Mints the ids for one send; null when the runtime has no UUID source. */
  private newSendIds(): (MediaSendIds & { uploadId: string }) | null {
    const messageId = newClientId();
    const attachmentId = newClientId();
    const uploadId = newClientId();
    if (!messageId || !attachmentId || !uploadId) {
      return null;
    }
    return { messageId, attachmentId, uploadId };
  }

  /**
   * Converts and sends the image through the shell pipeline. The first call
   * stores the peer context; retries reuse it plus the same ids and the first
   * conversion, so neither the kernel nor the shell re-encodes anything.
   */
  async sendImage(context?: MediaSendContext): Promise<void> {
    const flow = this.flowState;
    let image: PickedImage;
    if (flow.phase === "preview") {
      image = flow.image;
    } else if (flow.phase === "failed" && flow.image) {
      image = flow.image;
    } else {
      return;
    }
    if (context) {
      this.sendContext = context;
    }
    const ctx = this.sendContext;
    if (!ctx) {
      return;
    }
    this.imageIds ??= this.newSendIds();
    if (!this.imageIds) {
      this.callbacks.onSendStage?.(null);
      this.callbacks.onSendProgress?.(null);
      this.callbacks.onError?.("INTERNAL");
      this.set(mediaFlowReduce(this.flowState, { type: "failed", code: "INTERNAL" }));
      return;
    }
    const ids = this.imageIds;
    this.activeUploadId = ids.uploadId ?? null;
    this.callbacks.onSendProgress?.(0);
    // A failure before any running event must not leave the previous send's
    // stage behind, or the next send flashes "Uploading…" on its first frame.
    this.callbacks.onSendStage?.(null);
    this.set(mediaFlowReduce(this.flowState, { type: "send" }));
    let converted = this.imageConverted;
    if (!converted) {
      try {
        converted = await this.adapter.imageToJpeg(image.path);
      } catch (failure) {
        if (this.disposed) {
          return;
        }
        this.callbacks.onSendProgress?.(null);
        this.callbacks.onSendStage?.(null);
        this.activeUploadId = null;
        const code = mediaErrorCode(failure);
        this.callbacks.onError?.(code);
        this.set(mediaFlowReduce(this.flowState, { type: "failed", code }));
        return;
      }
      if (this.disposed) {
        return;
      }
      this.imageConverted = converted;
      this.draftsDirty = true;
    }
    try {
      const sent = await this.adapter.sendMedia({
        to: ctx.to,
        clientId: ids.messageId,
        ids: {
          messageId: ids.messageId,
          attachmentId: ids.attachmentId,
          uploadId: ids.uploadId,
        },
        main: {
          path: converted.path,
          sizeBytes: converted.sizeBytes,
          mime: converted.mime,
          kind: "image",
          width: converted.width,
          height: converted.height,
          ...(image.filename ? { filename: image.filename } : {}),
        },
        onTask: (taskId) => {
          this.activeTaskId = taskId;
        },
        onUploaded: (info) => {
          this.callbacks.onUploaded?.(info);
        },
      });
      if (this.disposed) {
        return;
      }
      ids.uploadId = sent.uploadId;
      // A retry reuses the client id, so the kernel answers with the stored
      // row's status; a terminal failure must not be shown as sent.
      if (
        sent.response.status === "failed" ||
        sent.response.status === "expired"
      ) {
        throw { code: "SEND_FAILED" };
      }
      this.callbacks.onSendProgress?.(null);
      this.callbacks.onImageSent?.({
        messageId: sent.response.id,
        url: this.adapter.displayUrl(converted.path),
        width: converted.width,
        height: converted.height,
        sentAt: this.now(),
      });
      this.set(mediaFlowReduce(this.flowState, { type: "sent" }));
      // Drafts stay until the UI confirms the persisted row landed, so the
      // local bubble keeps a valid file if the refresh fails.
    } catch (failure) {
      if (this.disposed) {
        return;
      }
      this.callbacks.onSendProgress?.(null);
      this.callbacks.onSendStage?.(null);
      const code = mediaErrorCode(failure);
      if (code === "MEMBERSHIP_REQUIRED") {
        // Retrying cannot help a membership refusal; drop the draft so the
        // composer is free again, exactly like a refused voice clip.
        this.imageIds = null;
        this.imageConverted = null;
        this.sendContext = null;
        // The request already returned; nothing reads the drafts any more.
        this.activeTaskId = null;
        this.activeUploadId = null;
        this.set(mediaFlowReduce(this.flowState, { type: "cancelled" }));
        await this.cleanupDrafts();
        this.callbacks.onMembershipRequired?.();
      } else {
        this.callbacks.onImageFailed?.(code);
        this.set(mediaFlowReduce(this.flowState, { type: "failed", code }));
      }
    } finally {
      this.activeTaskId = null;
      this.activeUploadId = null;
    }
  }

  /**
   * Deletes `shell/drafts` when this session may have written to it. The chat
   * calls this once every sent row is on screen; received display copies live
   * in a sibling directory and are never touched here. Returns false (and
   * clears nothing) while a clip waits for retry, whose file Retry needs.
   */
  async clearDrafts(): Promise<boolean> {
    if (this.voice || this.preserveDrafts) {
      return false;
    }
    await this.cleanupDrafts();
    return true;
  }

  /**
   * True while the draft root still holds something the UI needs: an in-flight
   * send, an image preview the user has not confirmed, or a clip waiting for
   * Retry. A whole-root cleanup in these states breaks the upload or the image.
   */
  private draftsStillNeeded(): boolean {
    return (
      this.activeTaskId !== null ||
      this.activeUploadId !== null ||
      this.voice !== null ||
      this.flowState.phase === "sending" ||
      this.flowState.phase === "preview"
    );
  }

  private async cleanupDrafts(): Promise<void> {
    if (!this.draftsDirty || this.preserveDrafts) {
      return;
    }
    if (
      this.activeTaskId !== null ||
      this.activeUploadId !== null ||
      this.flowState.phase === "sending"
    ) {
      // An in-flight send still reads its draft from the temp root (the kernel
      // may not have opened it yet, or is mid-`message_send`). A whole-root
      // cleanup here breaks that upload or the bubble preview; keep the dirty
      // flag so clearDrafts/dispose cleans once the send has settled.
      return;
    }
    this.draftsDirty = false;
    const run = cleanupDraftsSerialized(this.adapter);
    this.cleanupInFlight = run;
    try {
      await run;
    } finally {
      if (this.cleanupInFlight === run) {
        this.cleanupInFlight = null;
      }
    }
  }

  /** Discards the current image draft and every temp file. */
  async cancel(): Promise<void> {
    const taskId = this.activeTaskId;
    this.activeTaskId = null;
    if (taskId) {
      await quiet(() => this.adapter.cancelTask(taskId));
    }
    this.imageIds = null;
    this.imageConverted = null;
    this.sendContext = null;
    this.activeUploadId = null;
    this.callbacks.onSendProgress?.(null);
    this.set(mediaFlowReduce(this.flowState, { type: "cancelled" }));
    await this.cleanupDrafts();
  }

  /** False means the microphone was refused or the recorder failed. */
  async startRecording(): Promise<boolean> {
    // Marked before the wait so a release during cleanup is still a cancel of
    // this start, not of a recording that does not exist yet.
    this.startInFlight = true;
    this.startCanceled = false;
    try {
      await this.cleanupInFlight;
      if (this.startCanceled) {
        return false;
      }
      await this.adapter.recordStart();
      // The shell reports a start cancelled during the permission prompt as
      // success without a recorder. Never treat either case as recording.
      if (this.disposed || this.startCanceled) {
        await quiet(() => this.adapter.recordCancel());
        return false;
      }
      this.recording = { startedAt: this.now() };
      this.draftsDirty = true;
      return true;
    } catch (failure) {
      // A release during the prompt already cancelled this gesture; the
      // refusal or failure has nothing left to report.
      if (this.startCanceled) {
        return false;
      }
      const code = mediaErrorCode(failure);
      if (code === "FORBIDDEN") {
        this.callbacks.onPermissionDenied?.("microphone");
      } else if (
        code === "BUSY" ||
        code === "INVALID_INPUT" ||
        isMediaBusyCode(code)
      ) {
        this.callbacks.onRecordingBusy?.(code);
      } else {
        this.callbacks.onError?.(code);
      }
      return false;
    } finally {
      this.startInFlight = false;
      this.startCanceled = false;
    }
  }

  /**
   * Finishes the held recording. Clips shorter than {@link VOICE_MIN_MS} are
   * discarded; longer ones are uploaded and sent. Without a send context the
   * clip is thrown away (the caller cannot address a peer).
   */
  async stopRecording(context?: MediaSendContext): Promise<void> {
    if (!this.recording) {
      return;
    }
    this.recording = null;
    try {
      const clip = await this.adapter.recordStop();
      if (this.disposed) {
        return;
      }
      this.draftsDirty = true;
      if (isVoiceTooShort(clip.durationMs) || !context) {
        if (!this.draftsStillNeeded()) {
          await this.cleanupDrafts();
        }
        return;
      }
      const ids = this.newSendIds();
      if (!ids) {
        this.callbacks.onError?.("INTERNAL");
        if (!this.draftsStillNeeded()) {
          await this.cleanupDrafts();
        }
        return;
      }
      this.voice = {
        context,
        source: {
          path: clip.path,
          sizeBytes: clip.sizeBytes,
          mime: clip.mime,
          kind: "voice",
          durationMs: clip.durationMs,
        },
        ids,
      };
      await this.sendVoice();
    } catch (failure) {
      // A stop that throws means no usable file (too short or encoder error);
      // report through the shared failure copy.
      this.callbacks.onError?.(mediaErrorCode(failure));
      await quiet(() => this.adapter.recordCancel());
      if (!this.draftsStillNeeded()) {
        await this.cleanupDrafts();
      }
    }
  }

  /**
   * Stops the held recording and returns the clip to the caller (the send
   * queue), which owns upload/retry from there. Too-short or unusable clips
   * are discarded exactly like {@link stopRecording}.
   */
  async stopRecordingForQueue(): Promise<Recording | null> {
    if (!this.recording) {
      return null;
    }
    this.recording = null;
    try {
      const clip = await this.adapter.recordStop();
      if (this.disposed) {
        return null;
      }
      this.draftsDirty = true;
      if (isVoiceTooShort(clip.durationMs)) {
        if (!this.draftsStillNeeded()) {
          await this.cleanupDrafts();
        }
        return null;
      }
      return clip;
    } catch (failure) {
      if (this.disposed) {
        return null;
      }
      this.callbacks.onError?.(mediaErrorCode(failure));
      await quiet(() => this.adapter.recordCancel());
      if (!this.draftsStillNeeded()) {
        await this.cleanupDrafts();
      }
      return null;
    }
  }

  private async sendVoice(): Promise<void> {
    const pending = this.voice;
    if (!pending) {
      return;
    }
    this.activeUploadId = pending.ids.uploadId ?? null;
    this.callbacks.onSendProgress?.(0);
    this.callbacks.onSendStage?.(null);
    try {
      const sent = await this.adapter.sendMedia({
        to: pending.context.to,
        clientId: pending.ids.messageId,
        ids: pending.ids,
        main: pending.source,
        onTask: (taskId) => {
          this.activeTaskId = taskId;
        },
        onUploaded: (info) => {
          this.callbacks.onUploaded?.(info);
        },
      });
      if (this.disposed) {
        return;
      }
      pending.ids.uploadId = sent.uploadId;
      // Same idempotent-retry rule as images: never report a stored failure
      // as a sent clip.
      if (
        sent.response.status === "failed" ||
        sent.response.status === "expired"
      ) {
        throw { code: "SEND_FAILED" };
      }
      this.voice = null;
      this.callbacks.onSendProgress?.(null);
      this.callbacks.onVoiceSent?.({
        messageId: sent.response.id,
        url: this.adapter.displayUrl(pending.source.path),
        durationMs: pending.source.durationMs ?? 0,
        sentAt: this.now(),
      });
      // Same as images: keep the clip until the persisted row is on screen.
    } catch (failure) {
      if (this.disposed) {
        return;
      }
      this.callbacks.onSendProgress?.(null);
      this.callbacks.onSendStage?.(null);
      const code = mediaErrorCode(failure);
      if (code === "MEMBERSHIP_REQUIRED") {
        // Retrying cannot help a membership refusal; drop the clip.
        this.voice = null;
        // The request already returned; nothing reads the clip any more.
        this.activeTaskId = null;
        this.activeUploadId = null;
        await this.cleanupDrafts();
        this.callbacks.onMembershipRequired?.();
      } else {
        this.callbacks.onVoiceFailed?.(code);
      }
    } finally {
      this.activeTaskId = null;
      this.activeUploadId = null;
    }
  }

  /** Resends the clip kept after a failed voice send (same upload id). */
  async retryVoice(context?: MediaSendContext): Promise<void> {
    if (!this.voice) {
      return;
    }
    if (context) {
      this.voice.context = context;
    }
    await this.sendVoice();
  }

  /** Slide-up cancel: delete the clip without emitting a bubble. */
  async cancelRecording(): Promise<void> {
    if (this.startInFlight) {
      // The pending start owns the recorder it is building; the shell marks
      // the reservation and the start cancels silently when it resolves.
      this.startCanceled = true;
      return;
    }
    this.recording = null;
    await quiet(() => this.adapter.recordCancel());
    if (this.draftsStillNeeded()) {
      return;
    }
    await this.cleanupDrafts();
  }

  /**
   * Deletes draft files after the caller drops a held voice draft (the clip
   * kept when the membership gate refused the send). A draft still needed by
   * an in-flight send is left for that send's own cleanup.
   */
  async releaseVoiceDraft(): Promise<void> {
    if (this.draftsStillNeeded()) {
      return;
    }
    await this.cleanupDrafts();
  }

  /**
   * Leaving the chat: stop any recorder and drop unfinished drafts. Received
   * display copies are kept; they fall to the shell's lock/logout/exit sweep.
   * Terminal invalidation passes `preserveDrafts` so drafts survive while the
   * task is still cancelled and the recorder still stops.
   */
  async dispose(options: { preserveDrafts?: boolean } = {}): Promise<void> {
    if (options.preserveDrafts === true) {
      this.preserveDrafts = true;
    }
    this.disposed = true;
    this.progressUnlisten?.();
    this.progressUnlisten = null;
    const taskId = this.activeTaskId;
    this.activeTaskId = null;
    if (taskId) {
      await quiet(() => this.adapter.cancelTask(taskId));
    }
    if (this.recording) {
      this.recording = null;
      await quiet(() => this.adapter.recordCancel());
    }
    if (this.preserveDrafts) {
      return;
    }
    await this.cleanupDrafts();
  }
}
