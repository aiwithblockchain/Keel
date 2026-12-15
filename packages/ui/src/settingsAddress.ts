/**
 * Helpers for the account page's address block. The address is displayed as
 * one uppercase run; copying writes the canonical lowercase `kl1…` value the
 * kernel stores, and nothing here transforms it (ui.md §6.1.1).
 */

export type CopyOutcome = "copied" | "failed";

/** The async clipboard can sit on a permission prompt forever; don't wait. */
export const CLIPBOARD_WRITE_TIMEOUT_MS = 1000;

export interface CopyDeps {
  writeText?: (text: string) => Promise<void>;
  legacyCopy?: (text: string) => boolean;
  writeTimeoutMs?: number;
}

async function writeWithTimeout(
  write: (text: string) => Promise<void>,
  text: string,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      write(text),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("clipboard write timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Fallback used when the async Clipboard API is missing or refuses the write
 * (WebKit does outside a user gesture). Same approach as the mnemonic screen.
 */
export function legacyCopyText(text: string): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  let copied = false;
  try {
    document.body.appendChild(area);
    area.select();
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    if (area.parentNode) {
      area.parentNode.removeChild(area);
    }
  }
  return copied;
}

export async function copyAddressText(
  address: string,
  deps: CopyDeps = {},
): Promise<CopyOutcome> {
  const writeText =
    deps.writeText ??
    (typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
      ? navigator.clipboard.writeText.bind(navigator.clipboard)
      : undefined);
  if (writeText) {
    try {
      await writeWithTimeout(
        writeText,
        address,
        deps.writeTimeoutMs ?? CLIPBOARD_WRITE_TIMEOUT_MS,
      );
      return "copied";
    } catch {
      // Fall through to the legacy path below.
    }
  }
  const legacy = deps.legacyCopy ?? legacyCopyText;
  return legacy(address) ? "copied" : "failed";
}
