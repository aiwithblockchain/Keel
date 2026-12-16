import {
  CLIPBOARD_WRITE_TIMEOUT_MS,
  legacyCopyText,
  type CopyOutcome,
} from "./settingsAddress.ts";

/**
 * Pure helpers for the account page's export flow (design §2). The plaintext
 * never passes through here; these only decide what reaches the clipboard and
 * when a delayed wipe may touch it.
 */

export type ExportKind = "mnemonic" | "walletKey";

/** The display page hides itself after this long without interaction. */
export const EXPORT_AUTO_HIDE_MS = 60_000;

/** How long a copied secret may stay in the clipboard. */
export const EXPORT_CLIPBOARD_CLEAR_MS = 60_000;

/** Words joined by single spaces: grid indices must never be copied. */
export function mnemonicClipboardText(words: readonly string[]): string {
  return words.join(" ");
}

/** A shell-reported marker meaning "could not read the pasteboard". */
export const UNTRUSTED_CLIPBOARD_MARK = "0";

export interface ClipboardMarkClient {
  clipboardMark?(): Promise<string>;
  clipboardClearIfUnchanged?(mark: string): Promise<boolean>;
}

/**
 * Takes the clipboard marker right after a successful copy. Returns `null`
 * when the shell has no marker command, the read failed, or the marker is
 * untrusted (`"0"` / empty) — callers then skip the delayed wipe entirely.
 */
export async function markCopiedClipboard(
  client: ClipboardMarkClient,
): Promise<string | null> {
  const mark = client.clipboardMark;
  if (!mark) {
    return null;
  }
  try {
    const value = await mark.call(client);
    if (value === UNTRUSTED_CLIPBOARD_MARK || value === "") {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/**
 * Clears the clipboard only while it still holds the marked value. Never
 * throws and never reports a failure: a refused or mismatched clear simply
 * leaves the clipboard alone.
 */
export async function clearMarkedClipboard(
  client: ClipboardMarkClient,
  mark: string | null | undefined,
): Promise<boolean> {
  if (
    mark === null ||
    mark === undefined ||
    mark === UNTRUSTED_CLIPBOARD_MARK ||
    mark === ""
  ) {
    return false;
  }
  const clear = client.clipboardClearIfUnchanged;
  if (!clear) {
    return false;
  }
  try {
    return await clear.call(client, mark);
  } catch {
    return false;
  }
}

export interface SecretCopyDeps {
  writeText?: (text: string) => Promise<void>;
  legacyCopy?: (text: string) => boolean;
  writeTimeoutMs?: number;
}

/**
 * Copies export plaintext with the same timeout-and-fallback rules as the
 * mnemonic screen: the async clipboard can sit on a permission prompt, so a
 * stuck write falls through to the legacy path instead of hanging the flow.
 */
export async function copySecretText(
  text: string,
  deps: SecretCopyDeps = {},
): Promise<CopyOutcome> {
  const writeText =
    deps.writeText ??
    (typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
      ? navigator.clipboard.writeText.bind(navigator.clipboard)
      : undefined);
  if (writeText) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        writeText(text),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("clipboard write timed out")),
            deps.writeTimeoutMs ?? CLIPBOARD_WRITE_TIMEOUT_MS,
          );
        }),
      ]);
      return "copied";
    } catch {
      // Fall through to the legacy path below.
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
  const legacy = deps.legacyCopy ?? legacyCopyText;
  return legacy(text) ? "copied" : "failed";
}
