/**
 * Composer text limits. The kernel caps plaintext at 15 KiB
 * (keel-session messages.rs `MAX_TEXT_BYTES`) so the padded ciphertext stays
 * under 16 KiB; the UI never lets a draft cross what the command would reject.
 */
export const MAX_MESSAGE_TEXT_BYTES = 15 * 1024;

/** From here on the composer shows a light "approaching the limit" hint. */
export const TEXT_NEAR_LIMIT_RATIO = 0.9;

export type ComposerTextState = "normal" | "near" | "over";

export function textByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function composerTextState(
  bytes: number,
  limit: number = MAX_MESSAGE_TEXT_BYTES,
): ComposerTextState {
  if (bytes > limit) {
    return "over";
  }
  if (bytes >= limit * TEXT_NEAR_LIMIT_RATIO) {
    return "near";
  }
  return "normal";
}

/**
 * The first message to a stranger is a request: the server caps its
 * ciphertext at 4 KiB (`server/src/config.ts` `FIRST_REQUEST_MAX_CT_BYTES`,
 * checked against the envelope `ctBytes`). The envelope pads
 * `2 + CBOR({b:<text>, t:1})` to a 256-byte block and appends a 16-byte tag
 * (`keel-core` envelope.rs), so the plaintext budget is not a round number.
 */
export const FIRST_REQUEST_MAX_CIPHERTEXT_BYTES = 4 * 1024;
const ENVELOPE_PAD_BLOCK = 256;
const ENVELOPE_TAG_BYTES = 16;

function textInnerBytes(textBytes: number): number {
  // map(1) + "b"(2) + text header (1–3) + text + "t"(2) + 1.
  const header = textBytes < 24 ? 1 : textBytes < 256 ? 2 : 3;
  return 1 + 2 + header + textBytes + 2 + 1;
}

export function firstRequestCiphertextBytes(textBytes: number): number {
  const padded =
    Math.ceil((2 + textInnerBytes(textBytes)) / ENVELOPE_PAD_BLOCK) *
    ENVELOPE_PAD_BLOCK;
  return padded + ENVELOPE_TAG_BYTES;
}

/** The largest first-request text that still fits the 4 KiB ciphertext cap. */
export const MAX_FIRST_REQUEST_TEXT_BYTES = (() => {
  let bytes = MAX_MESSAGE_TEXT_BYTES;
  while (
    bytes > 0 &&
    firstRequestCiphertextBytes(bytes) > FIRST_REQUEST_MAX_CIPHERTEXT_BYTES
  ) {
    bytes -= 1;
  }
  return bytes;
})();

export type ComposerEnterAction = "ignore" | "send" | "newline";

/**
 * How long after compositionend an Enter is still treated as the IME commit
 * rather than a send. Some IMEs (observed on iOS, 2026-12-13) dispatch
 * compositionend first and the committing Enter keydown a few milliseconds
 * later; without the window that Enter sends the just-committed candidate.
 */
export const COMPOSITION_END_GUARD_MS = 80;

function defaultComposerClock(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

let composerClock: () => number = defaultComposerClock;
let compositionEndedAt: number | null = null;

/**
 * Test seam: swap the composer clock (call with no argument to restore it).
 * Returns the clock it replaced.
 */
export function __setComposerClock(clock?: () => number): () => number {
  const previous = composerClock;
  composerClock = clock ?? defaultComposerClock;
  return previous;
}

/** Test seam: stamp (or forget, with null) the last compositionend time. */
export function __setCompositionEndedAt(at: number | null): void {
  compositionEndedAt = at;
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "compositionend",
    () => {
      compositionEndedAt = composerClock();
    },
    true,
  );
}

function compositionJustEnded(): boolean {
  return (
    compositionEndedAt !== null &&
    composerClock() - compositionEndedAt < COMPOSITION_END_GUARD_MS
  );
}

/** The keydown fields the composer needs; plain data so it can be unit tested. */
export interface ComposerKeyEvent {
  key: string;
  shiftKey: boolean;
  /**
   * Recorded so tests can express platform behaviour; **it does not gate the
   * send**. iOS reports keyCode 229 for a normal software-keyboard Return
   * (kavin, 2026-12-13), so 229 is not an IME marker there.
   */
  keyCode?: number;
  /**
   * Recorded so tests can express platform behaviour; **it does not gate the
   * send**. WKWebView sets it on the software keyboard's Return with no
   * composition running (WebKit bug 165004 class).
   */
  isComposing?: boolean;
}

/**
 * Decides what the composer does with one keydown.
 *
 * Only the composition tracked from compositionstart/compositionend gates the
 * send. Neither `isComposing` nor keyCode 229 can be trusted on iOS: the
 * software keyboard's Return arrives with keyCode 229 and/or isComposing=true
 * even when no IME is composing (kavin, 2026-12-13), which is exactly what
 * made the old check eat the send.
 *
 * Shift+Enter stays a newline for desktop hardware keyboards.
 */
export function composerEnterAction(
  event: ComposerKeyEvent,
  composing: boolean,
): ComposerEnterAction {
  if (event.key !== "Enter") {
    return "ignore";
  }
  if (event.shiftKey) {
    return "newline";
  }
  if (composing) {
    return "ignore";
  }
  // The Enter that commits an IME candidate arrives just after compositionend.
  if (compositionJustEnded()) {
    return "ignore";
  }
  return "send";
}
