import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  MediaAckRequest,
  MediaAckResponse,
  MediaCancelRequest,
  MediaCancelResponse,
  MediaDownloadProgressPayload,
  MediaDownloadRequest,
  MediaDownloadResponse,
  MediaTaskStage,
  MediaUploadProgressPayload,
  MediaUploadRequest,
  MediaUploadResponse,
  MessageAttachment,
  MessageSendRequest,
  MessageSendResponse,
} from "@keel/contracts";
import type {
  ConvertedImage,
  DownloadedMedia,
  LibraryAlbum,
  LibraryPhotoPage,
  MediaAdapter,
  MediaSendOptions,
  MediaSource,
  PickedImage,
  PickedImages,
  Recording,
  SentMedia,
} from "@keel/ui";

/**
 * iOS media adapter over the shell's Tauri commands.
 *
 * Capture commands stage bytes in the app's protected temp dir
 * (`secure/media-tmp/shell`); transport commands encrypt/ship through the
 * kernel. The WebView only ever handles opaque handles (temp paths) — content
 * keys stay in the core. Tuple shapes match `ios-media-ipc-contract.md`.
 */

/** Fixed bridge tuple: path, preview path, mime, width, height, filename.
 *  Older shells omit the 6th element; camera/unnamed picks send `null`. */
type PickedImageTuple = [
  string,
  string,
  string,
  number,
  number,
  (string | null)?,
];

/** Display filename metadata only; missing/empty/whitespace collapses to
 *  `undefined` so it is omitted from the pick result and attachment. */
function displayFilename(
  value: string | null | undefined,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Rebuilds one picked image from the shell's 6-tuple (C-17). */
export function parsePickedImageTuple(raw: PickedImageTuple): PickedImage {
  const [path, previewPath, mime, width, height, rawFilename] = raw;
  const filename = displayFilename(rawFilename);
  return {
    path,
    previewPath,
    mime,
    width,
    height,
    ...(filename ? { filename } : {}),
  };
}

/**
 * Opens the system picker or camera; `null` means the user cancelled.
 *
 * The library path is PHPicker, which needs no photo-library permission; the
 * camera path asks for camera access and only works on a real device.
 */
export async function pickImage(
  source: MediaSource,
): Promise<PickedImage | null> {
  const raw = await invoke<PickedImageTuple | null>("media_pick_image", {
    source,
  });
  if (!raw) {
    return null;
  }
  return parsePickedImageTuple(raw);
}

/**
 * Library multi-select. Cancel is `{ picks: [], failed: 0 }`; a camera source
 * is rejected by the shell. `source` mirrors the shared adapter contract; the
 * library path is the only one wired here, the shell caps the batch at 9 and
 * bounds the picker window at 180 s.
 */
export async function pickImages(_source: MediaSource): Promise<PickedImages> {
  const [rawPicks, failed] = await invoke<[PickedImageTuple[], number]>(
    "media_pick_images",
    { source: "library" },
  );
  const picks = rawPicks.map(parsePickedImageTuple);
  return { picks, failed };
}

/** Device albums for the in-app picker; first use may prompt for access. */
export async function libraryAlbums(): Promise<LibraryAlbum[]> {
  const raw = await invoke<[string, string, number][]>("media_library_albums");
  return raw.map(([id, name, count]) => ({ id, name, count }));
}

/** One page of library photos, newest first; `albumId` "" is all recent. */
export async function libraryPhotos(
  albumId: string,
  offset: number,
  limit: number,
): Promise<LibraryPhotoPage> {
  const raw = await invoke<
    [[string, string, number, number, number][], number, boolean]
  >("media_library_list", { albumId, offset, limit });
  const [entries, total, hasMore] = raw;
  return {
    items: entries.map(([id, thumbPath, width, height, takenAt]) => ({
      id,
      thumbPath,
      width,
      height,
      takenAt,
    })),
    total,
    hasMore,
  };
}

/** Larger cached preview path for the picker preview screen. */
export function libraryPreview(id: string): Promise<string> {
  return invoke<string>("media_library_preview", { id });
}

/** Copies the selected library items into drafts in selection order. */
export async function libraryImport(ids: string[]): Promise<PickedImages> {
  const [rawPicks, failed] = await invoke<[PickedImageTuple[], number]>(
    "media_library_import",
    { ids },
  );
  return { picks: rawPicks.map(parsePickedImageTuple), failed };
}

/** Asks for the microphone on first use; a FORBIDDEN code means refused. */
export async function recordStart(): Promise<void> {
  await invoke<void>("media_record_start");
}

export async function recordStop(): Promise<Recording> {
  const raw = await invoke<[string, string, number, number]>("media_record_stop");
  const [path, mime, durationMs, sizeBytes] = raw;
  return { path, mime: mime as "audio/mp4", durationMs, sizeBytes };
}

/** Stops any recording and deletes the unfinished clip. */
export async function recordCancel(): Promise<void> {
  await invoke<void>("media_record_cancel");
}

/** Re-encodes inside the temp dir: long edge ≤ 1600, JPEG q80, white alpha.
 *  `original` keeps the full resolution at higher quality for the picker's
 *  "Original" toggle. */
export async function imageToJpeg(
  path: string,
  options?: { original?: boolean },
): Promise<ConvertedImage> {
  const raw = await invoke<[string, string, number, number, number]>(
    "media_image_to_jpeg",
    { path, original: options?.original === true },
  );
  const [converted, mime, width, height, sizeBytes] = raw;
  return {
    path: converted,
    mime: mime as "image/jpeg",
    width,
    height,
    sizeBytes,
  };
}

/** Deletes unfinished drafts; returns how many files were removed. */
export async function cleanupTemp(): Promise<number> {
  return invoke<number>("media_cleanup_temp");
}

/** Encrypts and uploads one object; the response carries its server mediaId. */
export function uploadMedia(
  request: MediaUploadRequest,
): Promise<MediaUploadResponse> {
  return invoke<MediaUploadResponse>("media_upload", { request });
}

/**
 * Downloads and decrypts one object. The shell moves the plaintext into its
 * own `received/` subtree before returning, so the path stays valid after
 * `ack` deletes the kernel's copy.
 */
export function downloadMedia(
  request: MediaDownloadRequest,
): Promise<MediaDownloadResponse> {
  return invoke<MediaDownloadResponse>("media_download", { request });
}

/** "Persisted locally" receipt so the relay can drop its copy of an incoming
 * object; the kernel keeps the encrypted object for offline materialization. */
export function ackMedia(request: MediaAckRequest): Promise<MediaAckResponse> {
  return invoke<MediaAckResponse>("media_ack", { request });
}

/** Cancels an in-flight upload/download by task id. */
export function cancelMedia(
  request: MediaCancelRequest,
): Promise<MediaCancelResponse> {
  return invoke<MediaCancelResponse>("media_cancel", { request });
}

export function onUploadProgress(
  handler: (payload: MediaUploadProgressPayload) => void,
): Promise<UnlistenFn> {
  return listen<MediaUploadProgressPayload>("media-upload-progress", (event) =>
    handler(event.payload),
  );
}

export function onDownloadProgress(
  handler: (payload: MediaDownloadProgressPayload) => void,
): Promise<UnlistenFn> {
  return listen<MediaDownloadProgressPayload>("media-download-progress", (event) =>
    handler(event.payload),
  );
}

/**
 * Copies a ready image file under the shell's media temp tree to the system
 * clipboard, local-only on iOS. The shell validates the path, MIME and bytes;
 * only a literal `true` means the image was copied.
 */
export async function writeImageToClipboard(
  path: string,
  mime: string,
): Promise<boolean> {
  try {
    const copied: unknown = await invoke<boolean>("clipboard_write_image", {
      path,
      mime,
    });
    return copied === true;
  } catch {
    return false;
  }
}

/** A local file staged in the app-private temp dir, ready for upload. */
let idSequence = 0;

function newId(prefix: string): string {
  idSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSequence.toString(36)}`;
}

/** Builds the upload request; the display filename never enters upload
 *  fields, extraMeta or headers. */
export function buildMediaUploadRequest(
  options: MediaSendOptions,
  uploadId: string,
  taskId: string,
): MediaUploadRequest {
  const source = options.main;
  return {
    taskId,
    uploadId,
    messageId: options.ids.messageId,
    attachmentId: options.ids.attachmentId,
    to: options.to,
    variant: "media",
    kind: source.kind,
    mime: source.mime,
    plaintextSize: source.sizeBytes,
    plaintext: {
      kind: "handle",
      handle: source.path,
      size: source.sizeBytes,
    },
    extraMeta: {
      durationMs: source.durationMs,
      width: source.width,
      height: source.height,
    },
  };
}

/** Builds the `message_send` attachment; attaches `filename` only when the
 *  picker supplied a non-empty display name (library images only). */
export function buildMessageAttachment(
  options: MediaSendOptions,
  mediaId: string,
): MessageAttachment {
  const filename = displayFilename(options.main.filename);
  return {
    attachmentId: options.ids.attachmentId,
    kind: options.main.kind,
    mime: options.main.mime,
    plaintextSize: options.main.sizeBytes,
    mediaId,
    durationMs: options.main.durationMs,
    width: options.main.width,
    height: options.main.height,
    ...(filename ? { filename } : {}),
  };
}

async function uploadObject(
  options: MediaSendOptions,
  uploadId: string,
  taskId: string,
): Promise<MediaUploadResponse> {
  return uploadMedia(buildMediaUploadRequest(options, uploadId, taskId));
}

/**
 * Uploads the main object and sends one media message. Previews are not
 * uploaded in this batch (the contract's upload request has no preview
 * field); the bubble falls back to the local file / first frame.
 *
 * The returned ids let a retry reuse `ids.uploadId` so the kernel keeps the
 * already-encrypted ciphertext instead of encrypting again.
 */
export async function sendMediaMessage(
  options: MediaSendOptions,
): Promise<SentMedia> {
  const uploadId = options.ids.uploadId ?? newId("upload");
  const taskId = newId("task");
  options.onTask?.(taskId);
  const main = await uploadObject(options, uploadId, taskId);
  options.onUploaded?.({ uploadId, mediaId: main.mediaId });
  const attachment = buildMessageAttachment(options, main.mediaId);
  const response = await invoke<MessageSendResponse>("message_send", {
    request: {
      to: options.to,
      clientId: options.clientId,
      kind: "media",
      text: options.text,
      attachments: [attachment],
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    } satisfies MessageSendRequest,
  });
  return { uploadId, mediaId: main.mediaId, response };
}

/**
 * Downloads and decrypts one object. The shell moves the decrypted file into
 * its own subtree before returning, so the path stays valid after `ack`
 * deletes the kernel's copy.
 */
export async function downloadWithProgress(
  mediaId: string,
  onProgress?: (fraction: number | null, stage?: MediaTaskStage) => void,
): Promise<DownloadedMedia> {
  const taskId = newId("download");
  let unlisten: UnlistenFn | null = null;
  try {
    unlisten = await listen<MediaDownloadProgressPayload>(
      "media-download-progress",
      (event) => {
        const payload = event.payload;
        if (payload.taskId !== taskId) {
          return;
        }
        if (payload.phase === "running") {
          const total = payload.totalBytes;
          onProgress?.(
            total && total > 0 ? payload.downloadedBytes / total : null,
            payload.stage,
          );
        } else if (payload.phase === "completed") {
          onProgress?.(1);
        } else {
          onProgress?.(null);
        }
      },
    );
    const response = await downloadMedia({ taskId, mediaId });
    if (response.payload.kind !== "handle") {
      // The shell always decodes to a file; bytes payloads are for small
      // objects only and have no display path.
      throw { code: "INTERNAL" };
    }
    return {
      mediaId: response.mediaId,
      path: response.payload.handle,
      mime: response.meta.mime,
      durationMs: response.meta.durationMs,
      width: response.meta.width,
      height: response.meta.height,
    };
  } finally {
    unlisten?.();
  }
}

/** Persisted-locally receipt; repeated calls are idempotent server- and kernel-side. */
export async function ackMediaObject(mediaId: string): Promise<void> {
  await ackMedia({ mediaId });
}

/** Cancels an in-flight upload/download by task id. */
export async function cancelMediaTask(taskId: string): Promise<void> {
  await cancelMedia({ taskId });
}

/**
 * iOS media adapter plus the shell-only clipboard export. The shared
 * `MediaAdapter.writeImageToClipboard?` member is landing in parallel; this
 * intersection keeps the extra method typed without touching `packages/ui`.
 */
export interface IosMediaAdapter extends MediaAdapter {
  writeImageToClipboard(path: string, mime: string): Promise<boolean>;
}

/**
 * Adapter injected through `MediaProvider`. `displayUrl` maps protected temp
 * paths to the asset protocol so `<img>`/`<audio>` can load them without
 * reading file contents through IPC.
 */
export function createIosMedia(): IosMediaAdapter {
  const adapter: IosMediaAdapter = {
    pickImage,
    pickImages,
    libraryAlbums,
    libraryPhotos,
    libraryPreview,
    libraryImport,
    imageToJpeg,
    recordStart,
    recordStop,
    recordCancel,
    cleanupTemp,
    displayUrl: (path) => convertFileSrc(path),
    sendMedia: sendMediaMessage,
    download: downloadWithProgress,
    ack: ackMediaObject,
    cancelTask: cancelMediaTask,
    onUploadProgress,
    onDownloadProgress,
    writeImageToClipboard,
  };
  return adapter;
}
