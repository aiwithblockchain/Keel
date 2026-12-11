import type { CommandError } from "@keel/contracts";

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
}

export interface Recording {
  path: string;
  mime: string;
  durationMs: number;
  sizeBytes: number;
}

export interface ConvertedImage {
  path: string;
  mime: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface MediaAdapter {
  /** Opens the system picker or camera; `null` means the user cancelled. */
  pickImage(source: MediaSource): Promise<PickedImage | null>;
  /** Converts the picked original for sending (shell-side JPEG). */
  imageToJpeg(path: string): Promise<ConvertedImage>;
  /** Requests the microphone on first use; throws FORBIDDEN when refused. */
  recordStart(): Promise<void>;
  recordStop(): Promise<Recording>;
  /** Stops any recording and deletes the unfinished clip. */
  recordCancel(): Promise<void>;
  /** Deletes unfinished drafts; returns how many files were removed. */
  cleanupTemp(): Promise<number>;
  /** URL usable by `<img>`/`<audio>` in this runtime (asset URL or data URL). */
  displayUrl(path: string): string;
}

export const VOICE_MIN_MS = 1_000;
export const VOICE_MAX_MS = 60_000;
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
      return state.phase === "preview"
        ? { phase: "sending", source: state.source, image: state.image }
        : state;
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

export interface LocalImageBubble {
  url: string;
  width: number;
  height: number;
  sentAt: number;
}

export interface LocalVoiceBubble {
  url: string;
  durationMs: number;
  sentAt: number;
}

export interface MediaSessionCallbacks {
  onChange?: (flow: MediaFlow) => void;
  /** Placeholder send finished: the bubble carries a displayable URL. */
  onImageSent?: (bubble: LocalImageBubble) => void;
  onVoiceSent?: (bubble: LocalVoiceBubble) => void;
  onPermissionDenied?: (kind: "microphone" | "photos") => void;
  /** Recorder occupied or already stopped (`BUSY` / `INVALID_INPUT`). */
  onRecordingBusy?: (code: string) => void;
  onError?: (code: string) => void;
}

async function quiet(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch {
    // Cleanup and cancel are best effort; the UI state is the source of truth.
  }
}

/**
 * Framework-free attachment/recording workflow. ChatScreen mirrors {@link flow}
 * into React state and receives sent bubbles through the callbacks; the
 * session owns every temp-file side effect so it can be unit-tested with a
 * fake adapter.
 *
 * The placeholder "send" converts the image locally and then clears temp files;
 * nothing is persisted or uploaded in this batch.
 */
export class MediaSession {
  readonly adapter: MediaAdapter;
  private callbacks: MediaSessionCallbacks;
  private now: () => number;
  private flowState: MediaFlow = { phase: "idle" };
  private recording: { startedAt: number } | null = null;
  private disposed = false;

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
  }

  get flow(): MediaFlow {
    return this.flowState;
  }

  private set(flow: MediaFlow): void {
    this.flowState = flow;
    this.callbacks.onChange?.(flow);
  }

  async pick(source: MediaSource): Promise<void> {
    this.set(mediaFlowReduce(this.flowState, { type: "pick", source }));
    try {
      const image = await this.adapter.pickImage(source);
      if (this.disposed) {
        return;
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
      if (code === "FORBIDDEN") {
        this.callbacks.onPermissionDenied?.("photos");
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

  /** Placeholder send: convert locally, emit the bubble, then clear temp files. */
  async sendImage(): Promise<void> {
    // Batch 2: persist the message first and clear temp files only after the
    // send succeeds; the placeholder send clears them immediately.
    const flow = this.flowState;
    let image: PickedImage;
    if (flow.phase === "preview") {
      image = flow.image;
    } else if (flow.phase === "failed" && flow.image) {
      image = flow.image;
    } else {
      return;
    }
    this.set(mediaFlowReduce(this.flowState, { type: "send" }));
    try {
      const converted = await this.adapter.imageToJpeg(image.path);
      if (this.disposed) {
        return;
      }
      this.callbacks.onImageSent?.({
        url: this.adapter.displayUrl(converted.path),
        width: converted.width,
        height: converted.height,
        sentAt: this.now(),
      });
      this.set(mediaFlowReduce(this.flowState, { type: "sent" }));
      await quiet(() => this.adapter.cleanupTemp());
    } catch (failure) {
      if (this.disposed) {
        return;
      }
      const code = mediaErrorCode(failure);
      this.callbacks.onError?.(code);
      this.set(mediaFlowReduce(this.flowState, { type: "failed", code }));
    }
  }

  /** Discards the current image draft and every temp file. */
  async cancel(): Promise<void> {
    this.set(mediaFlowReduce(this.flowState, { type: "cancelled" }));
    await quiet(() => this.adapter.cleanupTemp());
  }

  /** False means the microphone was refused or the recorder failed. */
  async startRecording(): Promise<boolean> {
    try {
      await this.adapter.recordStart();
      if (this.disposed) {
        await quiet(() => this.adapter.recordCancel());
        return false;
      }
      this.recording = { startedAt: this.now() };
      return true;
    } catch (failure) {
      const code = mediaErrorCode(failure);
      if (code === "FORBIDDEN") {
        this.callbacks.onPermissionDenied?.("microphone");
      } else if (code === "BUSY" || code === "INVALID_INPUT") {
        this.callbacks.onRecordingBusy?.(code);
      } else {
        this.callbacks.onError?.(code);
      }
      return false;
    }
  }

  /**
   * Finishes the held recording. Clips shorter than {@link VOICE_MIN_MS} are
   * discarded; longer ones emit a voice bubble. Temp files are always cleared.
   */
  async stopRecording(): Promise<void> {
    if (!this.recording) {
      return;
    }
    this.recording = null;
    // Batch 2: persist the clip first and clear temp files only after the
    // send succeeds; the placeholder clears them immediately.
    try {
      const clip = await this.adapter.recordStop();
      if (this.disposed) {
        return;
      }
      if (!isVoiceTooShort(clip.durationMs)) {
        this.callbacks.onVoiceSent?.({
          url: this.adapter.displayUrl(clip.path),
          durationMs: clip.durationMs,
          sentAt: this.now(),
        });
      }
      await quiet(() => this.adapter.cleanupTemp());
    } catch (failure) {
      // A stop that throws means no usable file (too short or encoder error);
      // report through the shared failure copy.
      this.callbacks.onError?.(mediaErrorCode(failure));
      await quiet(() => this.adapter.recordCancel());
      await quiet(() => this.adapter.cleanupTemp());
    }
  }

  /** Slide-up cancel: delete the clip without emitting a bubble. */
  async cancelRecording(): Promise<void> {
    this.recording = null;
    await quiet(() => this.adapter.recordCancel());
    await quiet(() => this.adapter.cleanupTemp());
  }

  /** Leaving the chat: stop any recorder and drop every draft file. */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.recording) {
      this.recording = null;
      await quiet(() => this.adapter.recordCancel());
    }
    await quiet(() => this.adapter.cleanupTemp());
  }
}
