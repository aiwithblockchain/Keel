import { containsForbiddenCharacter } from "./avatar.ts";

/** A note is empty or 1–64 Unicode scalar values on one line. */
export const NOTE_MAX_SCALARS = 64;

export type NoteReason = "tooLong" | "forbidden";

export interface NoteCheck {
  ok: boolean;
  reason?: NoteReason;
}

/**
 * Mirrors the kernel's note rule: trim, then 0 or 1–64 Unicode scalar values.
 * Empty is valid and deletes the row; the caller sends "" (or null). Every Cc
 * control — newlines and tabs included — is rejected, and so are other
 * invisible format characters.
 */
export function validateNote(text: string): NoteCheck {
  const trimmed = text.trim();
  const scalars = Array.from(trimmed);
  if (scalars.length > NOTE_MAX_SCALARS) {
    return { ok: false, reason: "tooLong" };
  }
  if (containsForbiddenCharacter(trimmed)) {
    return { ok: false, reason: "forbidden" };
  }
  return { ok: true };
}
