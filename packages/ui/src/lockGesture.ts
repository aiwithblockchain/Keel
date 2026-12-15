/**
 * Unlock-button activation.
 *
 * The trailing-click suppression itself lives in the neutral `clickGuard`
 * module (the page-level pull shares it); the names below are kept as
 * unlock-specific aliases for existing callers.
 */

export {
  POINTER_UP_CLICK_SUPPRESS_MS as UNLOCK_CLICK_SUPPRESS_MS,
  shouldActivateOnClick as shouldUnlockOnClick,
} from "./clickGuard.ts";

export interface UnlockGesture {
  pointerId: number;
}

export interface UnlockButtonRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function startUnlockGesture(pointerId: number): UnlockGesture {
  return { pointerId };
}

export function isPointInRect(
  rect: UnlockButtonRect,
  x: number,
  y: number,
): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

export function shouldUnlockOnPointerUp(
  gesture: UnlockGesture | null,
  pointerId: number,
  rect: UnlockButtonRect,
  x: number,
  y: number,
): boolean {
  return (
    gesture !== null &&
    gesture.pointerId === pointerId &&
    isPointInRect(rect, x, y)
  );
}
