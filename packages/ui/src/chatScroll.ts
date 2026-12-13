/**
 * Pure scroll decisions for the chat viewport (ui.md §4.5).
 *
 * ChatScreen owns the DOM and refs; this module only answers "follow",
 * "prompt" or "hold" so the rules stay unit-testable without a browser.
 */

/** Within this distance of the bottom the reader is following the thread. */
export const STICK_TO_BOTTOM_PX = 120;

export interface ViewportMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export function distanceFromBottom(metrics: ViewportMetrics): number {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
}

/** "≤120 px from the bottom" counts as following; overscroll is negative. */
export function isFollowingBottom(
  metrics: ViewportMetrics,
  threshold = STICK_TO_BOTTOM_PX,
): boolean {
  return distanceFromBottom(metrics) <= threshold;
}

export type ArrivalDecision = "follow" | "prompt" | "none";

/**
 * A row appended at the newest end either follows the bottom or raises the
 * jump pill. The first load and older-page prepends leave the newest id alone,
 * so they never prompt.
 */
export function arrivalDecision(args: {
  previousNewestId: string;
  nextNewestId: string;
  following: boolean;
}): ArrivalDecision {
  if (
    args.previousNewestId === "" ||
    args.nextNewestId === "" ||
    args.previousNewestId === args.nextNewestId
  ) {
    return "none";
  }
  return args.following ? "follow" : "prompt";
}

/** Reaching the bottom dismisses the pill; reading history keeps it. */
export function newMessagesAfterScroll(
  following: boolean,
  current: boolean,
): boolean {
  return following ? false : current;
}

/**
 * Media rows settle their height after their bytes land. Following that
 * growth is only safe while the reader is at the bottom and no older page is
 * being restored under them.
 */
export function followHeightChange(args: {
  following: boolean;
  restoringOlderPage: boolean;
}): boolean {
  return args.following && !args.restoringOlderPage;
}

/** A vertical move this large is a scroll gesture, not a tap or jitter. */
export const SCROLL_DISMISS_THRESHOLD_PX = 8;

export type ScrollInputSource = "touch" | "wheel" | "programmatic";

/**
 * Pure: dragging or wheeling the thread with an editor focused puts the
 * keyboard away. A programmatic scrollTop write never counts as a gesture, and
 * a mouse wheel on a fine pointer (desktop) is not a touch-initiated keyboard
 * dismissal. Touch gestures only exist on coarse pointers, so they stay as-is.
 */
export function scrollGestureDismissesKeyboard(args: {
  source: ScrollInputSource;
  deltaY: number;
  editableFocused: boolean;
  coarsePointer: boolean;
}): boolean {
  if (args.source === "programmatic") {
    return false;
  }
  if (args.source === "wheel" && !args.coarsePointer) {
    return false;
  }
  return (
    args.editableFocused &&
    Math.abs(args.deltaY) > SCROLL_DISMISS_THRESHOLD_PX
  );
}

/**
 * Pure: a viewport height change (keyboard opening or closing) re-pins the
 * thread only while the reader is following the newest row.
 */
export function pinOnViewportResize(following: boolean): boolean {
  return following;
}
