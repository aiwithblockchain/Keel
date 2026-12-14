/**
 * Bounded "jump to a message" decision for the chat page. A notification or
 * deep link names a message id; the page shows the newest rows first, so the
 * target may sit behind older history. Paging backwards stops at the target,
 * at the end of history, or at a hard cap so one stale id cannot loop forever.
 */

export const LOCATE_MAX_PAGES = 10;
export const LOCATE_MAX_MESSAGES = 500;

export type LocateOutcome = "found" | "need-more" | "exhausted";

export interface LocateProgress {
  /** Earlier pages already loaded for this locate. */
  pages: number;
  /** Rows currently loaded. */
  messages: number;
  /** The previous earlier-page read reported no more history. */
  historyComplete: boolean;
}

export function locateOutcome(
  messages: readonly { id: string }[],
  messageId: string,
  progress: LocateProgress,
): LocateOutcome {
  if (messages.some((message) => message.id === messageId)) {
    return "found";
  }
  if (progress.historyComplete) {
    return "exhausted";
  }
  if (
    progress.pages >= LOCATE_MAX_PAGES ||
    progress.messages >= LOCATE_MAX_MESSAGES
  ) {
    return "exhausted";
  }
  return "need-more";
}

/** Stable DOM id for a message row, so the locate effect can scroll to it. */
export function messageDomId(messageId: string): string {
  return `msg-${messageId}`;
}
