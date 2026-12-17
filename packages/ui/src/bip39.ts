import { BIP39_ENGLISH_WORDS } from "./bip39Words.ts";

/**
 * Shared BIP-39 helpers for the onboarding import step. Kept free of React so
 * node tests can cover them without a DOM; nothing here logs or persists its
 * input.
 */

const WORD_SET = new Set(BIP39_ENGLISH_WORDS);

/** Word counts the shared kernel accepts for an imported phrase. */
export const ALLOWED_WORD_COUNTS = [12, 15, 18, 21, 24] as const;

export function isAllowedWordCount(count: number): boolean {
  return (ALLOWED_WORD_COUNTS as readonly number[]).includes(count);
}

/**
 * 1-based positions of words outside the BIP-39 English wordlist. Words are
 * normalized the same way the kernel does (NFKC + lowercase) so full-width or
 * uppercase input is not reported as invalid.
 */
export function invalidWordPositions(words: readonly string[]): number[] {
  const positions: number[] = [];
  words.forEach((word, index) => {
    const normalized = word.normalize("NFKC").toLowerCase();
    if (!WORD_SET.has(normalized)) {
      positions.push(index + 1);
    }
  });
  return positions;
}
