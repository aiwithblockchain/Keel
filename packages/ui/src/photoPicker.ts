import { mediaErrorCode, type MediaAdapter } from "./media.ts";
import { MAX_PICK_IMAGES } from "./imagePick.ts";

export interface LibrarySelection {
  selected: string[];
  /** True when the tap was refused because the picker already holds the max. */
  limited: boolean;
}

/** Toggles one photo in selection order; refuses additions past the cap. */
export function toggleLibrarySelection(
  selected: readonly string[],
  id: string,
  max: number = MAX_PICK_IMAGES,
): LibrarySelection {
  if (selected.includes(id)) {
    return { selected: selected.filter((item) => item !== id), limited: false };
  }
  if (selected.length >= max) {
    return { selected: [...selected], limited: true };
  }
  return { selected: [...selected, id], limited: false };
}

/** 1-based selection order shown on the tile; 0 when not selected. */
export function selectionOrder(selected: readonly string[], id: string): number {
  return selected.indexOf(id) + 1;
}

/** True when the shell wired every call the in-app picker needs. */
export function supportsLibraryPicker(media: MediaAdapter | null): boolean {
  return (
    media !== null &&
    typeof media.libraryAlbums === "function" &&
    typeof media.libraryPhotos === "function" &&
    typeof media.libraryPreview === "function" &&
    typeof media.libraryImport === "function"
  );
}

/** A library call refused for missing photo permission. */
export function isLibraryForbidden(failure: unknown): boolean {
  return mediaErrorCode(failure) === "FORBIDDEN";
}

/** `Preview` when nothing is selected, `Preview (2)` once items are picked. */
export function selectionLabel(label: string, count: number): string {
  return count > 0 ? `${label} (${count})` : label;
}
