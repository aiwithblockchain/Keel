/**
 * Click activation after a pointerup activation.
 *
 * Measured on the iOS shell (build 43dff04f, 2026-12-13): after the button's
 * pointerdown was cancelled to keep the password field focused, the following
 * click never reached the button. Activation therefore fires from pointerup,
 * with click kept as the fallback for keyboard and assistive activation. A
 * click that trails a pointerup activation is the same gesture, so it is
 * suppressed for a short window.
 *
 * Neutral module: the unlock button and the page-level pull both need the same
 * rule.
 */

/** A click this soon after a pointerup activation is the same gesture. */
export const POINTER_UP_CLICK_SUPPRESS_MS = 600;

/** True when this click is the first activation (keyboard/assistive) or a new gesture. */
export function shouldActivateOnClick(
  lastPointerUpAt: number | null,
  now: number,
): boolean {
  return (
    lastPointerUpAt === null ||
    now - lastPointerUpAt >= POINTER_UP_CLICK_SUPPRESS_MS
  );
}

export interface PressRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PressGesture {
  pointerId: number;
  rect: PressRect;
}

/**
 * Capture the control's rect when a press begins. With the keyboard open, the
 * first tap can dismiss it and shift the layout before the finger lifts, so
 * the pointerup is matched against where the press started.
 */
export function startPressGesture(
  pointerId: number,
  rect: PressRect,
): PressGesture {
  return { pointerId, rect };
}

export function isPointInRect(
  rect: PressRect,
  x: number,
  y: number,
): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

export function shouldActivateOnPointerUp(
  gesture: PressGesture | null,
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

export type SendButtonAction = "send" | "commit" | "ignore";

/** Drop a pending composition commit if blur never emits compositionend. */
export const PENDING_SEND_COMMIT_TIMEOUT_MS = 500;

/**
 * Decides what a send-button activation does. While an IME composition is
 * active the button must commit marked text first (blur, then send on
 * compositionend) instead of sending the raw pinyin or dropping the tap. A
 * pending commit owns the next activation, so duplicate taps are ignored.
 */
export function sendButtonAction(
  composing: boolean,
  pendingCommit: boolean,
): SendButtonAction {
  if (pendingCommit) {
    return "ignore";
  }
  return composing ? "commit" : "send";
}
