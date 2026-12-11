/**
 * Tap-vs-gesture decisions for the full-screen viewer.
 *
 * The viewer stage covers the whole overlay, so the backdrop tap arrives on
 * the stage itself. Closing must ignore image taps (double-click zooms), pans
 * (zoomed dragging) and pinches, which is why the raw click target alone is
 * not enough.
 */

/** Movement above this is a drag/pan, not a tap. */
export const TAP_MAX_MOVE_PX = 10;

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
