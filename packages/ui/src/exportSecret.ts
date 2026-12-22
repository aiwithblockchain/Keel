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

/** Failed clears keep the pending mark and retry with this backoff schedule. */
export const EXPORT_CLIPBOARD_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

/** Words joined by single spaces: grid indices must never be copied. */
export function mnemonicClipboardText(words: readonly string[]): string {
  return words.join(" ");
}

/** A shell-reported marker meaning "could not read the pasteboard". */
export const UNTRUSTED_CLIPBOARD_MARK = "0";

export function isTrustedClipboardMark(
  mark: string | null | undefined,
): mark is string {
  return (
    mark !== null &&
    mark !== undefined &&
    mark !== UNTRUSTED_CLIPBOARD_MARK &&
    mark !== ""
  );
}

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
    return isTrustedClipboardMark(value) ? value : null;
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
  if (!isTrustedClipboardMark(mark)) {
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

export interface ExportClipboardCleanupDeps {
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  clear?: (client: ClipboardMarkClient, mark: string) => Promise<boolean>;
}

export interface ExportClipboardCleanupManager {
  /**
   * Records the marker from a successful copy. A newer copy replaces the
   * pending mark/deadline and cancels the old timer; null/untrusted marks
   * cancel tracking instead of scheduling a clear.
   */
  noteCopied(
    client: ClipboardMarkClient,
    mark: string | null | undefined,
    copiedAt?: number,
  ): void;
  /** Explicit Done/Back/Esc: clear the pending mark now, fire-and-forget. */
  clearNow(client?: ClipboardMarkClient): boolean;
  /** Leave the pending mark alone while backgrounded/hidden/suspended. */
  suspend(): void;
  /** Resume active+visible: flush an expired mark or re-arm the remaining wait. */
  resume(): void;
  hasPending(): boolean;
}

/**
 * Module-level pending clipboard cleanup so it survives the export page
 * unmounting when the app backgrounds or hides. Holds only the opaque marker
 * and wall-clock deadline — never mnemonic words or plaintext.
 */
export function createExportClipboardCleanupManager(
  deps: ExportClipboardCleanupDeps = {},
): ExportClipboardCleanupManager {
  const now = deps.now ?? (() => Date.now());
  const schedule =
    deps.setTimeout ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const cancelSchedule =
    deps.clearTimeout ??
    ((handle: unknown) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));
  const clear = deps.clear ?? clearMarkedClipboard;
  const retryDelays = EXPORT_CLIPBOARD_RETRY_DELAYS_MS;
  let pending: {
    client: ClipboardMarkClient;
    mark: string;
    deadline: number;
    retryAt: number | null;
    retryCount: number;
    clearing: boolean;
  } | null = null;
  let timer: unknown = null;
  let suspended = false;

  const cancelTimer = () => {
    if (timer !== null) {
      cancelSchedule(timer);
      timer = null;
    }
  };

  function attemptClear(): void {
    const entry = pending;
    if (!entry || entry.clearing) {
      return;
    }
    cancelTimer();
    entry.clearing = true;
    let attempt: Promise<boolean>;
    try {
      attempt = Promise.resolve(clear(entry.client, entry.mark));
    } catch {
      attempt = Promise.resolve(false);
    }
    void attempt
      .catch(() => false)
      .then((cleared) => {
        entry.clearing = false;
        if (pending !== entry) {
          return;
        }
        if (cleared === true) {
          cancelTimer();
          pending = null;
          return;
        }
        const delay = retryDelays[entry.retryCount];
        if (delay === undefined) {
          cancelTimer();
          pending = null;
          return;
        }
        entry.retryCount += 1;
        entry.retryAt = now() + delay;
        arm();
      });
  }

  function arm(): void {
    cancelTimer();
    if (!pending || suspended || pending.clearing) {
      return;
    }
    const dueAt = pending.retryAt ?? pending.deadline;
    const remaining = dueAt - now();
    if (remaining <= 0) {
      attemptClear();
      return;
    }
    timer = schedule(() => {
      timer = null;
      if (!pending || suspended || pending.clearing) {
        return;
      }
      const due = pending.retryAt ?? pending.deadline;
      if (now() < due) {
        arm();
        return;
      }
      attemptClear();
    }, remaining);
  }

  return {
    noteCopied(client, mark, copiedAt = now()) {
      cancelTimer();
      pending = null;
      if (!isTrustedClipboardMark(mark)) {
        return;
      }
      pending = {
        client,
        mark,
        deadline: copiedAt + EXPORT_CLIPBOARD_CLEAR_MS,
        retryAt: null,
        retryCount: 0,
        clearing: false,
      };
      arm();
    },
    clearNow(client) {
      if (!pending) {
        return false;
      }
      if (client !== undefined && pending.client !== client) {
        return false;
      }
      cancelTimer();
      attemptClear();
      return true;
    },
    suspend() {
      suspended = true;
      cancelTimer();
    },
    resume() {
      suspended = false;
      if (!pending) {
        return;
      }
      arm();
    },
    hasPending() {
      return pending !== null;
    },
  };
}

export const exportClipboardCleanup = createExportClipboardCleanupManager();

export interface ExportCopyAttemptGuard {
  begin(): number;
  isCurrent(attempt: number): boolean;
}

/**
 * Monotonic per-copy sequence: only the latest click may commit its marker
 * and deadline when asynchronous copies settle out of order.
 */
export function createExportCopyAttemptGuard(): ExportCopyAttemptGuard {
  let latest = 0;
  return {
    begin() {
      latest += 1;
      return latest;
    },
    isCurrent(attempt) {
      return attempt === latest;
    },
  };
}

/** Shared by every export page instance so a remount cannot let an old copy win. */
export const exportCopyAttempts = createExportCopyAttemptGuard();

export interface ExportCopyMarkCommit {
  client: ClipboardMarkClient;
  cleanup: ExportClipboardCleanupManager;
  mark: string | null | undefined;
  copiedAt: number;
  ended: boolean;
  explicitExit: boolean;
  isCurrent: boolean;
}

export function commitExportCopyMark(
  input: ExportCopyMarkCommit,
): "stale" | "cleared" | "noted" {
  if (!input.isCurrent) {
    return "stale";
  }
  if (input.ended && input.explicitExit) {
    // Explicit Done/Back/Esc may clear this late marker immediately via CAS.
    void clearMarkedClipboard(input.client, input.mark);
    return "cleared";
  }
  input.cleanup.noteCopied(input.client, input.mark, input.copiedAt);
  return "noted";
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
