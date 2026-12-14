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
export const VIEWER_TAP_CLOSE_DELAY_MS = 300;

/**
 * Largest gap between two taps that still counts as a zoom double-tap. The
 * viewer judges this from its own click stream instead of the platform's
 * `dblclick`, whose window varies (and which WKWebView does not always
 * synthesize). The close delay matches this window so a slow second tap
 * always cancels the dismiss.
 */
export const VIEWER_DOUBLE_TAP_MS = 300;

/** Taps further apart than this are two separate taps, not a double-tap. */
export const VIEWER_DOUBLE_TAP_SLOP_PX = 24;

/**
 * Bubble taps this soon after the viewer closes are the second click of a
 * double-click that outlived the overlay; they must not open another image.
 */
export const VIEWER_CLOSE_OPEN_GUARD_MS = 350;

export interface TapPoint {
  time: number;
  x: number;
  y: number;
}

/** Whether `next` is the second tap of a zoom double-tap after `previous`. */
export function isDoubleTap(
  previous: TapPoint | null,
  next: TapPoint,
  windowMs = VIEWER_DOUBLE_TAP_MS,
  slopPx = VIEWER_DOUBLE_TAP_SLOP_PX,
): boolean {
  if (!previous) {
    return false;
  }
  const elapsed = next.time - previous.time;
  return (
    elapsed >= 0 &&
    elapsed <= windowMs &&
    Math.hypot(next.x - previous.x, next.y - previous.y) <= slopPx
  );
}

/** Reads the OS reduce-motion preference; a missing query means not reduced. */
export function prefersReducedMotion(
  media: Pick<MediaQueryList, "matches"> | null | undefined,
): boolean {
  return media?.matches === true;
}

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

/**
 * A single tap on the image itself dismisses the viewer at any zoom level
 * (WeChat-style); double-tap zoom is judged by the caller's delay, not here.
 */
export function shouldCloseOnImageTap(
  gesture: StageGesture,
  threshold = TAP_MAX_MOVE_PX,
): boolean {
  return !gesture.targetIsStage && isTapGesture(gesture, threshold);
}

/** Shortest horizontal travel that counts as a page swipe. */
export const VIEWER_SWIPE_MIN_PX = 60;

/** Slide-away transition; also the fallback commit delay. */
export const VIEWER_SLIDE_MS = 220;

/** Snap-back transition when a drag does not page. */
export const VIEWER_SNAP_BACK_MS = 180;

/** Horizontal travel that starts the follow-the-finger drag. */
export const VIEWER_DRAG_START_PX = 10;

/**
 * A page delta (+1 newer, -1 older) is not a screen direction: the next image
 * sits to the right of the current one, so revealing it moves the track left.
 * The track's translateX percentage is this sign.
 */
export function signForSlide(delta: -1 | 0 | 1): number {
  return delta === 0 ? 0 : -Math.sign(delta);
}

/**
 * Whether a single-finger gesture has become a horizontal page drag: past the
 * slop and clearly wider than it is tall.
 */
export function beginDrag(
  dx: number,
  dy: number,
  threshold = VIEWER_DRAG_START_PX,
): boolean {
  const horizontal = Math.abs(dx);
  return horizontal > threshold && horizontal > Math.abs(dy);
}

/** At an edge the track does not move at all. */
export function clampDrag(
  dx: number,
  hasPrev: boolean,
  hasNext: boolean,
): number {
  if (dx > 0 && !hasPrev) {
    return 0;
  }
  if (dx < 0 && !hasNext) {
    return 0;
  }
  return dx;
}

/**
 * Whether a released drag left the track displaced. A clamped-to-zero drag
 * (pulling an end page outward) must return to idle directly: animating a
 * snap-back would keep the stage deaf to input while nothing moves.
 */
export function shouldAnimateSnapBack(
  dx: number,
  hasPrev: boolean,
  hasNext: boolean,
): boolean {
  return clampDrag(dx, hasPrev, hasNext) !== 0;
}

/**
 * The one page step a released drag earns: left = +1 (newer), right = -1
 * (older), zero below the threshold or when that side has no neighbour.
 */
export function resolveRelease(
  dx: number,
  hasPrev: boolean,
  hasNext: boolean,
  threshold = VIEWER_SWIPE_MIN_PX,
): -1 | 0 | 1 {
  if (Math.abs(dx) < threshold) {
    return 0;
  }
  if (dx < 0) {
    return hasNext ? 1 : 0;
  }
  return hasPrev ? -1 : 0;
}
