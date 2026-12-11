import type { MediaAdapter, MediaSource } from "./media.ts";

export interface DevMediaAdapter extends MediaAdapter {
  dispose(): void;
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

export function createDevMediaAdapter(): DevMediaAdapter {
  let nextId = 1;
  let recordStartedAt: number | null = null;
  let recordPath: string | null = null;
  const tempFiles = new Set<string>();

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
      return devPhotoUrl(path);
    },

    dispose() {
      recordStartedAt = null;
      recordPath = null;
      tempFiles.clear();
    },
  };
}
