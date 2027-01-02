import type {
  MediaDownloadProgressPayload,
  MediaUploadProgressPayload,
  MessageAttachment,
  MessageSendRequest,
  MessageSendResponse,
} from "@keel/contracts";
import type {
  DownloadedMedia,
  LibraryAlbum,
  LibraryPhoto,
  MediaAdapter,
  MediaSendOptions,
  MediaSource,
  SentMedia,
} from "./media.ts";

export interface DevMediaAdapter extends MediaAdapter {
  dispose(): void;
}

export interface DevMediaAdapterOptions {
  /** Optional message_send hop; when absent the adapter keeps its fake response. */
  sendMessage?: (request: MessageSendRequest) => Promise<MessageSendResponse>;
}

const DEV_DIR = "dev-media";

/**
 * Dev-only media adapter: the browser has no picker, camera or recorder, so
 * every operation is faked but keeps the same timing and failure surface as
 * the Android shell.
 *
 * Fault injection (set on `window` before the action):
 * - `__keelTestMediaPickCancel` — picker resolves as cancelled
 * - `__keelTestMediaPickFail` — picker rejects with NETWORK
 * - `__keelTestMediaCameraDenied` — camera rejects with FORBIDDEN
 * - `__keelTestMediaConvertFail` — JPEG conversion rejects with INTERNAL
 * - `__keelTestMediaMicDenied` — recording start rejects with FORBIDDEN
 * - `__keelTestMediaSendFail` — upload rejects with NETWORK after half
 * - `__keelTestMediaMembership` — upload rejects with MEMBERSHIP_REQUIRED
 * - `__keelTestMediaBlocked` — upload succeeds then message_send rejects BLOCKED
 * - `__keelTestMediaDownloadFail` — download rejects with NETWORK
 */
function flag(name: string): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return Boolean((window as unknown as Record<string, unknown>)[name]);
}

function fail(code: string): never {
  throw { code };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A self-contained placeholder photo; the path itself is not loadable. */
function devPhotoUrl(label: string): string {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">',
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0" stop-color="#173042"/><stop offset="1" stop-color="#0b1b26"/>',
    "</linearGradient></defs>",
    '<rect width="640" height="480" fill="url(#g)"/>',
    '<circle cx="470" cy="120" r="54" fill="#5ee6c4" opacity="0.55"/>',
    '<path d="M60 400 L240 190 L360 330 L470 230 L600 400 Z" fill="#2a4d63"/>',
    '<text x="40" y="70" fill="#9fe9d6" font-family="monospace" font-size="26">',
    label,
    "</text>",
    "</svg>",
  ].join("");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    bytes[offset + index] = text.charCodeAt(index);
  }
}

/**
 * A short silent WAV (8 kHz, 8-bit mono) so the dev voice bubble actually
 * plays; 8-bit PCM silence is the 128 midpoint.
 */
function devAudioUrl(): string {
  const sampleRate = 8_000;
  const dataBytes = sampleRate * 8;
  const buffer = new Uint8Array(44 + dataBytes);
  const view = new DataView(buffer.buffer);
  writeAscii(buffer, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(buffer, 8, "WAVE");
  writeAscii(buffer, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  writeAscii(buffer, 36, "data");
  view.setUint32(40, dataBytes, true);
  buffer.fill(128, 44);
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < buffer.length; index += chunk) {
    binary += String.fromCharCode(...buffer.subarray(index, index + chunk));
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

interface DevMediaObject {
  path: string;
  mime: string;
  kind: "image" | "voice";
  durationMs?: number;
  width?: number;
  height?: number;
}

export function createDevMediaAdapter(
  adapterOptions: DevMediaAdapterOptions = {},
): DevMediaAdapter {
  let nextId = 1;
  let recordStartedAt: number | null = null;
  let recordPath: string | null = null;
  let voiceUrl: string | null = null;
  const tempFiles = new Set<string>();
  const objects = new Map<string, DevMediaObject>();
  const uploadedByUploadId = new Map<string, string>();
  // Fixtures matching the media rows seeded in `devCoreClient`, so the dev
  // thread can exercise receive-side and sender-side playback.
  objects.set("dev-media-image-in-1", {
    path: `${DEV_DIR}/fixture-image-in-1.jpg`,
    mime: "image/jpeg",
    kind: "image",
    width: 1280,
    height: 960,
  });
  objects.set("dev-media-image-in-1-preview", {
    path: `${DEV_DIR}/fixture-image-in-1-preview.jpg`,
    mime: "image/jpeg",
    kind: "image",
    width: 1280,
    height: 960,
  });
  objects.set("dev-media-image-out-1", {
    path: `${DEV_DIR}/fixture-image-out-1.jpg`,
    mime: "image/jpeg",
    kind: "image",
    width: 1200,
    height: 900,
  });
  objects.set("dev-media-image-out-1-preview", {
    path: `${DEV_DIR}/fixture-image-out-1-preview.jpg`,
    mime: "image/jpeg",
    kind: "image",
    width: 1200,
    height: 900,
  });
  objects.set("dev-media-voice-in-1", {
    path: `${DEV_DIR}/fixture-voice-in-1.m4a`,
    mime: "audio/mp4",
    kind: "voice",
    durationMs: 4_200,
  });
  objects.set("dev-media-voice-out-1", {
    path: `${DEV_DIR}/fixture-voice-out-1.m4a`,
    mime: "audio/mp4",
    kind: "voice",
    durationMs: 3_100,
  });
  const uploadHandlers = new Set<(payload: MediaUploadProgressPayload) => void>();
  const downloadHandlers = new Set<
    (payload: MediaDownloadProgressPayload) => void
  >();

  // Synthetic photo library for the in-app "Recents" picker in the dev shell.
  const libraryAlbumsList: LibraryAlbum[] = [
    { id: "camera", name: "Camera", count: 9 },
    { id: "screenshots", name: "Screenshots", count: 5 },
  ];
  const libraryPhotosList: Array<LibraryPhoto & { album: string }> =
    Array.from({ length: 14 }, (_value, index) => {
      const number = index + 1;
      return {
        id: `lib-${number}`,
        thumbPath: `${DEV_DIR}/library-${number}.jpg`,
        width: 1280,
        height: 960,
        takenAt: Date.now() - index * 3_600_000,
        album: number <= 9 ? "camera" : "screenshots",
      };
    });

  function emitUpload(
    payload: MediaUploadProgressPayload,
  ): void {
    for (const handler of uploadHandlers) {
      handler(payload);
    }
  }

  function emitDownload(
    payload: MediaDownloadProgressPayload,
  ): void {
    for (const handler of downloadHandlers) {
      handler(payload);
    }
  }

  return {
    async pickImage(source: MediaSource) {
      await delay(350);
      if (flag("__keelTestMediaPickCancel")) {
        return null;
      }
      if (flag("__keelTestMediaPickFail")) {
        fail("NETWORK");
      }
      if (source === "camera" && flag("__keelTestMediaCameraDenied")) {
        fail("FORBIDDEN");
      }
      const id = nextId++;
      const path = `${DEV_DIR}/pick-${id}.jpg`;
      const previewPath = `${DEV_DIR}/preview-${id}.jpg`;
      tempFiles.add(path);
      tempFiles.add(previewPath);
      return {
        path,
        previewPath,
        mime: "image/jpeg",
        width: 1280,
        height: 960,
        ...(source === "library" ? { filename: `photo-${id}.jpg` } : {}),
      };
    },

    async imageToJpeg(path: string) {
      await delay(250);
      if (flag("__keelTestMediaConvertFail")) {
        fail("INTERNAL");
      }
      tempFiles.delete(path);
      const converted = `${DEV_DIR}/send-${nextId++}.jpg`;
      tempFiles.add(converted);
      return {
        path: converted,
        mime: "image/jpeg",
        width: 1280,
        height: 960,
        sizeBytes: 184_320,
      };
    },

    async libraryAlbums() {
      await delay(120);
      if (flag("__keelTestLibraryForbidden")) {
        fail("FORBIDDEN");
      }
      return libraryAlbumsList;
    },

    async libraryPhotos(albumId: string, offset: number, limit: number) {
      await delay(120);
      if (flag("__keelTestLibraryForbidden")) {
        fail("FORBIDDEN");
      }
      const matching = libraryPhotosList.filter(
        (photo) => albumId === "" || photo.album === albumId,
      );
      const items = matching
        .slice(offset, offset + limit)
        .map(({ album: _album, ...photo }) => photo);
      return {
        items,
        total: matching.length,
        hasMore: offset + items.length < matching.length,
      };
    },

    async libraryPreview(id: string) {
      await delay(80);
      if (flag("__keelTestLibraryForbidden")) {
        fail("FORBIDDEN");
      }
      return `${DEV_DIR}/library-preview-${id}.jpg`;
    },

    async libraryImport(ids: string[]) {
      await delay(200);
      if (flag("__keelTestMediaConvertFail")) {
        fail("INTERNAL");
      }
      const picks = ids.map((id) => {
        const path = `${DEV_DIR}/pick-${id}.jpg`;
        const previewPath = `${DEV_DIR}/preview-${id}.jpg`;
        tempFiles.add(path);
        tempFiles.add(previewPath);
        return {
          path,
          previewPath,
          mime: "image/jpeg",
          width: 1280,
          height: 960,
          filename: `library-${id}.jpg`,
        };
      });
      return { picks, failed: 0 };
    },

    async recordStart() {
      await delay(120);
      if (flag("__keelTestMediaMicDenied")) {
        fail("FORBIDDEN");
      }
      if (recordStartedAt !== null) {
        fail("INVALID_INPUT");
      }
      recordStartedAt = Date.now();
      recordPath = `${DEV_DIR}/voice-${nextId++}.m4a`;
      tempFiles.add(recordPath);
    },

    async recordStop() {
      if (recordStartedAt === null || recordPath === null) {
        fail("INVALID_INPUT");
      }
      const durationMs = Date.now() - recordStartedAt;
      const path = recordPath;
      recordStartedAt = null;
      recordPath = null;
      return {
        path,
        mime: "audio/mp4",
        durationMs,
        sizeBytes: Math.round(durationMs * 16),
      };
    },

    async recordCancel() {
      recordStartedAt = null;
      if (recordPath !== null) {
        tempFiles.delete(recordPath);
        recordPath = null;
      }
    },

    async cleanupTemp() {
      const removed = tempFiles.size;
      tempFiles.clear();
      return removed;
    },

    displayUrl(path: string) {
      if (path.endsWith(".m4a") || path.endsWith(".aac")) {
        voiceUrl ??= devAudioUrl();
        return voiceUrl;
      }
      const library = /(?:library-preview-)?library-(\d+)\.jpg$/.exec(path);
      if (library) {
        return devPhotoUrl(`Photo ${library[1]}`);
      }
      return devPhotoUrl(path);
    },

    async sendMedia(options: MediaSendOptions): Promise<SentMedia> {
      const taskId = `dev-task-${nextId++}`;
      options.onTask?.(taskId);
      const uploadId = options.ids.uploadId ?? `dev-upload-${nextId++}`;
      const cachedMediaId = uploadedByUploadId.get(uploadId);
      let mediaId = cachedMediaId;
      if (!mediaId) {
        const total = Math.max(1, options.main.sizeBytes);
        const progress = (uploaded: number, phase: "running" | "completed" | "failed") =>
          emitUpload({
            taskId,
            uploadId,
            messageId: options.ids.messageId,
            phase,
            uploadedBytes: uploaded,
            totalBytes: total,
          });
        progress(0, "running");
        await delay(180);
        progress(Math.round(total / 2), "running");
        await delay(180);
        if (flag("__keelTestMediaMembership")) {
          progress(0, "failed");
          fail("MEMBERSHIP_REQUIRED");
        }
        if (flag("__keelTestMediaSendFail")) {
          progress(0, "failed");
          fail("NETWORK");
        }
        mediaId = `dev-media-${nextId++}`;
        uploadedByUploadId.set(uploadId, mediaId);
        objects.set(mediaId, {
          path: options.main.path,
          mime: options.main.mime,
          kind: options.main.kind,
          durationMs: options.main.durationMs,
          width: options.main.width,
          height: options.main.height,
        });
        progress(total, "completed");
      }
      // Mirror the shell pipeline: upload ids are handed over before the
      // message_send step, so a failed send (including BLOCKED) can keep them.
      options.onUploaded?.({ uploadId, mediaId });
      if (flag("__keelTestMediaBlocked")) {
        throw { code: "BLOCKED", uploadId, mediaId };
      }
      if (adapterOptions.sendMessage) {
        const attachment: MessageAttachment = {
          attachmentId: options.ids.attachmentId,
          kind: options.main.kind,
          mime: options.main.mime,
          plaintextSize: options.main.sizeBytes,
          mediaId,
          ...(options.main.durationMs !== undefined
            ? { durationMs: options.main.durationMs }
            : {}),
          ...(options.main.width !== undefined
            ? { width: options.main.width }
            : {}),
          ...(options.main.height !== undefined
            ? { height: options.main.height }
            : {}),
          ...(options.main.filename
            ? { filename: options.main.filename }
            : {}),
        };
        const response = await adapterOptions.sendMessage({
          to: options.to,
          clientId: options.clientId,
          kind: "media",
          ...(options.text !== undefined ? { text: options.text } : {}),
          attachments: [attachment],
          ...(options.replyTo ? { replyTo: options.replyTo } : {}),
        });
        return { uploadId, mediaId, response };
      }
      return {
        uploadId,
        mediaId,
        response: { id: options.ids.messageId, status: "sent", sentAt: Date.now() },
      };
    },

    async download(
      mediaId: string,
      onProgress?: (fraction: number | null) => void,
    ): Promise<DownloadedMedia> {
      const object = objects.get(mediaId);
      const taskId = `dev-download-${nextId++}`;
      const emit = (downloadedBytes: number, phase: "running" | "completed" | "failed") =>
        emitDownload({
          taskId,
          mediaId,
          phase,
          downloadedBytes,
          totalBytes: object ? Math.max(1, object.path.length * 1024) : null,
        });
      emit(0, "running");
      onProgress?.(0);
      await delay(200);
      onProgress?.(0.5);
      emit(50, "running");
      await delay(200);
      if (!object || flag("__keelTestMediaDownloadFail")) {
        emit(0, "failed");
        onProgress?.(null);
        fail("NETWORK");
      }
      emit(100, "completed");
      onProgress?.(1);
      return {
        mediaId,
        path: object.path,
        mime: object.mime,
        durationMs: object.durationMs,
        width: object.width,
        height: object.height,
      };
    },

    async ack(_mediaId: string) {
      await delay(20);
    },

    async cancelTask(_taskId: string) {
      await delay(20);
    },

    onUploadProgress(handler) {
      uploadHandlers.add(handler);
      return Promise.resolve(() => {
        uploadHandlers.delete(handler);
      });
    },

    onDownloadProgress(handler) {
      downloadHandlers.add(handler);
      return Promise.resolve(() => {
        downloadHandlers.delete(handler);
      });
    },

    dispose() {
      recordStartedAt = null;
      recordPath = null;
      tempFiles.clear();
      objects.clear();
      uploadedByUploadId.clear();
    },
  } satisfies DevMediaAdapter;
}
