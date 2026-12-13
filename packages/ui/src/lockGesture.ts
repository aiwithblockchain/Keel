/**
 * Unlock-button activation.
 *
 * Measured on the iOS shell (build 43dff04f, 2026-12-13): after the button's
 * pointerdown was cancelled to keep the password field focused, the following
 * click never reached the button. Activation therefore fires from pointerup,
 * with click kept as the fallback for keyboard and VoiceOver activation. A
 * click that trails a pointerup activation is suppressed, and only a pointerup
 * released inside the button's live rect counts: the page may shift between
 * down and up.
 */

/** A click this soon after a pointerup activation is the same gesture. */
export const UNLOCK_CLICK_SUPPRESS_MS = 600;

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

/** True when this click is the first activation (keyboard/VoiceOver) or a new gesture. */
export function shouldUnlockOnClick(
  lastPointerUpAt: number | null,
  now: number,
): boolean {
  return (
    lastPointerUpAt === null || now - lastPointerUpAt >= UNLOCK_CLICK_SUPPRESS_MS
  );
}
