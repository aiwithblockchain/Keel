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
