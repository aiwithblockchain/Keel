import { AVATAR_POOL_SIZE, AVATAR_SCENERY_START_ID } from "./avatar.ts";

/**
 * Manifest id → avatar id, pinned to the fixed block sizes. Out-of-block
 * suffixes return null so an extra `emoji/097` can never alias id 96 (which
 * belongs to `scenery/s001`). Kept free of `import.meta.glob` so node tests
 * can call it directly.
 */
const EMOJI_BLOCK_END = AVATAR_SCENERY_START_ID;
const SCENERY_BLOCK_COUNT = AVATAR_POOL_SIZE - AVATAR_SCENERY_START_ID;

export function emojiIdOf(manifestId: string): number | null {
  const match = /^(\d{3})$/.exec(manifestId);
  if (!match) {
    return null;
  }
  const suffix = Number(match[1]);
  return suffix >= 1 && suffix <= EMOJI_BLOCK_END ? suffix - 1 : null;
}

export function sceneryIdOf(manifestId: string): number | null {
  const match = /^s(\d{3})$/.exec(manifestId);
  if (!match) {
    return null;
  }
  const suffix = Number(match[1]);
  return suffix >= 1 && suffix <= SCENERY_BLOCK_COUNT
    ? AVATAR_SCENERY_START_ID + suffix - 1
    : null;
}
