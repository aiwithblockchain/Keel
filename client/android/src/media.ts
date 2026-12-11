import { invoke } from "@tauri-apps/api/core";

/**
 * Android media basics adapter.
 *
 * The shell returns flat tuples because the Rust crate has no serde
 * dependency; this module rebuilds the object shapes the UI uses. Nothing here
 * sends messages — batch 1b wires the send flow on top.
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
  mime: "audio/mp4";
  durationMs: number;
  sizeBytes: number;
}

export interface ConvertedImage {
  path: string;
  mime: "image/jpeg";
  width: number;
  height: number;
  sizeBytes: number;
}

/** Opens the system picker or camera; `null` means the user cancelled. */
export async function pickImage(
  source: MediaSource,
): Promise<PickedImage | null> {
  const raw = await invoke<
    | [string, string, string, number, number]
    | null
  >("media_pick_image", { source });
  if (!raw) {
    return null;
  }
  const [path, previewPath, mime, width, height] = raw;
  return { path, previewPath, mime, width, height };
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

/** Re-encodes inside the temp dir: long edge ≤ 1600, JPEG q80, white alpha. */
export async function imageToJpeg(path: string): Promise<ConvertedImage> {
  const raw = await invoke<[string, string, number, number, number]>(
    "media_image_to_jpeg",
    { path },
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
