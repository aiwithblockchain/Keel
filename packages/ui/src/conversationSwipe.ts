/** Pure gesture thresholds for the Chats row swipe (design 2026-12-22). */

export type ConversationListAction = "pin" | "unread" | "fold" | "delete";

export const SWIPE_LOCK_PX = 9;
export const SWIPE_DIRECTION_RATIO = 1.25;
export const SWIPE_EDGE_GUARD_PX = 24;
export const CONVERSATION_LONG_PRESS_MS = 550;
export const CONVERSATION_SHEET_ANIMATION_MS = 200;
export const SWIPE_SNAP_MS = 220;
export const SWIPE_VELOCITY_PROJECTION_MS = 120;

/** Indirection so screens without retry timers keep their timer-free guard. */
export function scheduleConversationTimer(
  callback: () => void,
  delayMs: number,
): ReturnType<typeof setTimeout> {
  return setTimeout(callback, delayMs);
}

export type SwipeLock = "pending" | "horizontal" | "cancel";

/** Direction lock after the first ~9px; vertical movement wins immediately. */
export function resolveSwipeLock(dx: number, dy: number): SwipeLock {
  const x = Number.isFinite(dx) ? dx : 0;
  const y = Number.isFinite(dy) ? dy : 0;
  if (Math.max(Math.abs(x), Math.abs(y)) < SWIPE_LOCK_PX) {
    return "pending";
  }
  if (Math.abs(x) > Math.abs(y) * SWIPE_DIRECTION_RATIO) {
    return "horizontal";
  }
  return "cancel";
}

/** Matches `--act-w: clamp(56px, 16vw, 64px)` and keeps JS/CSS in step. */
export function conversationTrayWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return 56;
  }
  return Math.max(56, Math.min(64, viewportWidth * 0.16));
}

export function conversationTrayTravel(viewportWidth: number): number {
  return conversationTrayWidth(viewportWidth) * 4;
}

/** A swipe may not start inside the iOS/Android edge-back/system gesture zone. */
export function canStartSwipe(clientX: number, viewportWidth: number): boolean {
  if (!Number.isFinite(clientX) || !Number.isFinite(viewportWidth)) {
    return true;
  }
  if (viewportWidth <= SWIPE_EDGE_GUARD_PX * 2) {
    return true;
  }
  return (
    clientX > SWIPE_EDGE_GUARD_PX &&
    clientX < viewportWidth - SWIPE_EDGE_GUARD_PX
  );
}

/** Row offset is bounded to [−4×action width, 0]; no rubber band. */
export function clampSwipeOffset(offset: number, trayWidth: number): number {
  if (!Number.isFinite(offset) || !Number.isFinite(trayWidth) || trayWidth <= 0) {
    return 0;
  }
  return Math.max(-trayWidth, Math.min(0, offset));
}

/** Release snap: half-open or a leftward flick opens; everything else closes. */
export function settleSwipeOpen(
  offset: number,
  velocityX: number,
  trayWidth: number,
): boolean {
  if (!Number.isFinite(trayWidth) || trayWidth <= 0) {
    return false;
  }
  const bounded = clampSwipeOffset(offset, trayWidth);
  const velocity = Number.isFinite(velocityX) ? velocityX : 0;
  const projected = bounded + velocity * SWIPE_VELOCITY_PROJECTION_MS;
  return projected <= -trayWidth * 0.5;
}
