import { BIP39_ENGLISH_WORDS } from "./bip39Words.ts";

/**
 * Pure helpers behind the in-app BIP-39 keyboard. Kept free of React so node
 * tests can cover prefix matching, paste parsing and word validation without a
 * DOM. None of these functions log or persist their input.
 */

const WORD_SET = new Set(BIP39_ENGLISH_WORDS);

/** Word counts the shared kernel accepts for an imported phrase. */
export const ALLOWED_WORD_COUNTS = [12, 15, 18, 21, 24] as const;

/** Longest BIP-39 English word ("abstract" is 8 letters). */
export const MAX_WORD_LENGTH = 8;

export const CANDIDATE_LIMIT = 8;

/**
 * Lowercases and folds full-width ASCII (and the ideographic space) so text
 * pasted from a Chinese IME parses like plain ASCII.
 */
export function normalizeWordInput(text: string): string {
  let normalized = "";
  for (const character of text) {
    const mapped =
      character === "　"
        ? " "
        : character >= "！" && character <= "～"
          ? String.fromCharCode(character.charCodeAt(0) - 0xfee0)
          : character;
    normalized += mapped.toLowerCase();
  }
  return normalized;
}

export function parsePastedWords(text: string): string[] {
  return normalizeWordInput(text)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function isValidWord(word: string): boolean {
  return WORD_SET.has(word);
}

/** Words starting with `prefix`, alphabetically first, capped at `limit`. */
export function matchCandidates(
  prefix: string,
  limit = CANDIDATE_LIMIT,
): string[] {
  const normalized = normalizeWordInput(prefix);
  if (!normalized) {
    return [];
  }
  const matches: string[] = [];
  for (const word of BIP39_ENGLISH_WORDS) {
    if (word.startsWith(normalized)) {
      matches.push(word);
      if (matches.length === limit) {
        break;
      }
    }
  }
  return matches;
}

/** 1-based positions of committed words that are not in the wordlist. */
export function invalidWordPositions(words: readonly string[]): number[] {
  const positions: number[] = [];
  words.forEach((word, index) => {
    if (!isValidWord(word)) {
      positions.push(index + 1);
    }
  });
  return positions;
}

export function isAllowedWordCount(count: number): boolean {
  return (ALLOWED_WORD_COUNTS as readonly number[]).includes(count);
}

export interface KeyboardState {
  words: string[];
  prefix: string;
}

/**
 * Seeds the keyboard from retained text (e.g. remounting the import step after
 * a trip to the password step). Normalizes like a paste so a full-width or
 * mixed-case phrase comes back in canonical form.
 */
export function initialKeyboardState(text: string): KeyboardState {
  return { words: parsePastedWords(text), prefix: "" };
}

/** The state Clear returns to: empty words and no live prefix. */
export function clearKeyboardState(): KeyboardState {
  return { words: [], prefix: "" };
}

export function keyboardText(state: KeyboardState): string {
  return [...state.words, ...(state.prefix ? [state.prefix] : [])].join(" ");
}

export interface ClipboardReader {
  readClipboardText?(): Promise<string | null>;
}

export interface ClipboardPaste {
  ok: boolean;
  words: string[];
  /** Set when the clipboard held more words than any import accepts. */
  tooMany?: boolean;
}

/** Longest phrase the import accepts (the kernel's 24-word maximum). */
export const MAX_WORD_COUNT = Math.max(...ALLOWED_WORD_COUNTS);

/**
 * Reads and parses the clipboard. Callers must invoke the returned function
 * only from an explicit user gesture; building it never touches the clipboard,
 * and the words are never logged or stored.
 */
export async function readClipboardPhrase(
  reader: ClipboardReader | null | undefined,
): Promise<ClipboardPaste> {
  if (!reader || typeof reader.readClipboardText !== "function") {
    return { ok: false, words: [] };
  }
  try {
    const text = await reader.readClipboardText();
    if (typeof text !== "string") {
      return { ok: false, words: [] };
    }
    const words = parsePastedWords(text);
    if (words.length > MAX_WORD_COUNT) {
      // Reject the whole paste instead of silently truncating it.
      return { ok: false, words: [], tooMany: true };
    }
    return words.length > 0 ? { ok: true, words } : { ok: false, words: [] };
  } catch {
    return { ok: false, words: [] };
  }
}

/**
 * Binds the clipboard reader without reading it. The component builds this at
 * mount and calls it from the Paste button only, so a toast or a remount never
 * touches the clipboard.
 */
export function createClipboardPaste(
  reader: ClipboardReader | null | undefined,
): () => Promise<ClipboardPaste> {
  return () => readClipboardPhrase(reader);
}
