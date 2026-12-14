/**
 * Avatar ids are fixed at release: emoji own 0–95, scenery owns 96–143. The
 * kernel derives the effective id and hands it over in the profile DTO; the
 * client only maps ids to bundled artwork. Both layout constants are pinned by
 * the design, and `scripts/check-avatar-pool.mjs` reads them from this file so
 * a drift fails the gate instead of two sources disagreeing.
 */

/** First id served by the scenery pool (emoji own 0–95). */
export const AVATAR_SCENERY_START_ID = 96;

/**
 * Fixed pool, shared with the kernel (the Rust side uses the same value).
 * 96 does not imply 144, so both stay explicit literals.
 */
export const AVATAR_POOL_SIZE = 144;

/** The nickname limit the kernel enforces. */
export const NICKNAME_MAX_SCALARS = 24;

/** A pick replaces the kernel's value only when it is a usable id. */
export function effectiveAvatarId(
  selected: number | null | undefined,
  kernelId: number,
): number {
  return selected !== null &&
    selected !== undefined &&
    Number.isInteger(selected) &&
    selected >= 0 &&
    selected < AVATAR_POOL_SIZE
    ? selected
    : kernelId;
}

/**
 * Cc controls are always rejected. Among Cf, only ZWJ joins emoji sequences;
 * variation selectors (FE00–FE0F, E0100–E01EF) are Mn and allowed too. Every
 * other invisible/format character is rejected.
 */
export function containsForbiddenCharacter(text: string): boolean {
  for (const char of text) {
    if (char === "\u200D") {
      continue;
    }
    if (/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u.test(char)) {
      continue;
    }
    if (/[\p{Cc}\p{Cf}]/u.test(char)) {
      return true;
    }
  }
  return false;
}

export type NicknameReason = "empty" | "tooLong" | "forbidden";

export interface NicknameCheck {
  ok: boolean;
  reason?: NicknameReason;
}

/**
 * Mirrors the kernel's nickname rule: trim, then 1–24 Unicode scalar values,
 * no control or invisible format characters, and at least one visible
 * character. `allowEmpty` is the clear path: a profile that already has a
 * nickname may submit an empty field to remove it (the caller sends null).
 * The caller saves the trimmed value.
 */
export function validateNickname(
  text: string,
  options: { allowEmpty?: boolean } = {},
): NicknameCheck {
  const trimmed = text.trim();
  const scalars = Array.from(trimmed);
  if (scalars.length === 0 || !/\S/u.test(trimmed)) {
    return options.allowEmpty
      ? { ok: true }
      : { ok: false, reason: "empty" };
  }
  if (scalars.length > NICKNAME_MAX_SCALARS) {
    return { ok: false, reason: "tooLong" };
  }
  if (containsForbiddenCharacter(trimmed)) {
    return { ok: false, reason: "forbidden" };
  }
  return { ok: true };
}
