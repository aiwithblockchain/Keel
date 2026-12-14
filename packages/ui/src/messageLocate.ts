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

export interface HistoryRefresh {
  historyComplete: boolean;
  /** The new hasMore to apply, or null when the settled guard leaves it. */
  applyHasMore: boolean | null;
}

/**
 * How one refresh changes the older-history state. Only the first page may
 * flip completion; once history is complete, a later latest-page refresh
 * (sync tick, receipt, foreground) must not resurrect the "load earlier"
 * button or forget that the end was reached.
 */
export function historyAfterRefresh(input: {
  initial: boolean;
  historyComplete: boolean;
  hasMore: boolean;
}): HistoryRefresh {
  const complete = input.initial ? !input.hasMore : input.historyComplete;
  return {
    historyComplete: complete,
    applyHasMore: complete ? null : input.hasMore,
  };
}
