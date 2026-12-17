/**
 * Unlock-button activation.
 *
 * The trailing-click suppression itself lives in the neutral `clickGuard`
 * module (the page-level pull shares it); the names below are kept as
 * unlock-specific aliases for existing callers.
 *
 * Measured on the iOS shell (build 43dff04f, 2026-12-13): after the button's
 * pointerdown was cancelled to keep the password field focused, the following
 * click never reached the button. Activation therefore fires from pointerup,
 * with click kept as the fallback for keyboard and VoiceOver activation.
 *
 * The press captures the button's rect at pointerdown: with the system
 * keyboard open, the first tap after typing can dismiss the keyboard and
 * shift the layout before the finger lifts (SEC-04). Touch pointerup is
 * still delivered to the original button through implicit capture, so the
 * release point is checked against the rect where the press began instead of
 * the post-shift rect; a release outside the press rect still cancels.
 */

export {
  POINTER_UP_CLICK_SUPPRESS_MS as UNLOCK_CLICK_SUPPRESS_MS,
  shouldActivateOnClick as shouldUnlockOnClick,
} from "./clickGuard.ts";

export interface UnlockGesture {
  pointerId: number;
  rect: UnlockButtonRect;
}

export interface UnlockButtonRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function startUnlockGesture(
  pointerId: number,
  rect: UnlockButtonRect,
): UnlockGesture {
  return { pointerId, rect };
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
  x: number,
  y: number,
): boolean {
  return (
    gesture !== null &&
    gesture.pointerId === pointerId &&
    isPointInRect(gesture.rect, x, y)
  );
}
