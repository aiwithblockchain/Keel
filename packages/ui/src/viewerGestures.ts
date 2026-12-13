/**
 * Tap-vs-gesture decisions for the full-screen viewer.
 *
 * The viewer stage covers the whole overlay, so both the backdrop tap and the
 * image-body tap arrive on the stage; the raw click target only says which.
 * Closing must ignore pans (zoomed dragging) and pinches, and an image tap at
 * 1x that turns out to be the first half of a double-tap zoom is cancelled by
 * the caller's short delay.
 */

/**
 * Movement above this is a drag/pan, not a tap. 8 CSS px keeps a tap that also
 * dismisses (image body) from firing on a small accidental drag; the backdrop
 * and the image share the same tolerance so one gesture has one threshold.
 */
export const TAP_MAX_MOVE_PX = 8;

/** A single tap waits this long so an incoming double-tap zoom can cancel it. */
export const VIEWER_TAP_CLOSE_DELAY_MS = 250;

export interface StageGesture {
  /** The pointer went down on the stage itself, not on the image. */
  targetIsStage: boolean;
  /** Largest pointer displacement since the gesture began. */
  movedPx: number;
  /** Highest number of pointers seen at once (2+ means a pinch). */
  maxPointers: number;
}

export function isTapGesture(
  gesture: StageGesture,
  threshold = TAP_MAX_MOVE_PX,
): boolean {
  return gesture.maxPointers <= 1 && gesture.movedPx <= threshold;
}

/** A single tap on the backdrop closes; everything else is left to its handler. */
export function shouldCloseOnStageTap(
  gesture: StageGesture,
  threshold = TAP_MAX_MOVE_PX,
): boolean {
  return gesture.targetIsStage && isTapGesture(gesture, threshold);
}

export interface ImageTapInput {
  /** Current zoom; a tap while zoomed is how the viewer stays open. */
  scale: number;
  gesture: StageGesture;
}

/**
 * A single tap on the image itself dismisses the viewer only at 1x. While
 * zoomed the same tap belongs to panning, and double-tap zoom is judged by
 * the caller's delay, not here.
 */
export function shouldCloseOnImageTap(
  input: ImageTapInput,
  threshold = TAP_MAX_MOVE_PX,
): boolean {
  return (
    !input.gesture.targetIsStage &&
    input.scale <= 1 &&
    isTapGesture(input.gesture, threshold)
  );
}
