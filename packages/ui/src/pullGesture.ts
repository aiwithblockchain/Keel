/**
 * Page-level pull-to-retry gesture.
 *
 * The connection banner is only a status line: the pull moves the page body
 * down with the finger. Vertical pans belong to native scrolling, so the touch
 * path (KeelApp's native touchmove listener) and the pointer path (mouse and
 * pen) both feed this one state machine; the caller prevents the native scroll
 * only once the pull engages.
 *
 * A press that never engaged is an ordinary tap: it neither probes nor
 * suppresses the click that follows, so cards and buttons keep working. An
 * engaged release suppresses only its own trailing click, and only a release
 * past PULL_TRIGGER_PX probes.
 */

import { PULL_START_PX, PULL_TRIGGER_PX } from "./connection.ts";

export type PullGestureEvent =
  | {
      type: "down";
      pointerId: number;
      x: number;
      y: number;
      /**
       * Judged once at pointerdown and held for the gesture: the banner is
       * visible and the nearest scrolling ancestor sits at its top.
       */
      canPull: boolean;
      now: number;
    }
  | { type: "move"; pointerId: number; x: number; y: number; atTop: boolean; cancelable: boolean }
  | { type: "up"; pointerId: number; y: number; now: number }
  /**
   * `self` says whether the `lostpointercapture` event target is the page
   * root itself (not a child). A child losing its implicit capture to the root
   * bubbles its own loss up here; that transfer is not a cancel, so only
   * `self: true` cancels the pull.
   */
  | { type: "lost"; pointerId: number; self: boolean }
  | { type: "cancel"; pointerId: number }
  | { type: "reset" };

export interface PullGestureState {
  pointerId: number | null;
  startX: number;
  startY: number;
  /** Vertical travel since the press; negative while dragging back up. */
  rawPx: number;
  /** The vertical downward pull started and owns the gesture. */
  engaged: boolean;
  /**
   * An upward scroll started before the pull engaged: this gesture can never
   * become a pull, even if the finger later drags downward.
   */
  abandoned: boolean;
  /** When the last engaged pointerup finished; suppresses only its own click. */
  lastPointerUpAt: number | null;
}

export interface PullGestureOutcome {
  state: PullGestureState;
  /** This event completes a gesture that must probe the relay. */
  probe: boolean;
  /** The caller should capture this pointer now (mouse/pen path). */
  capture: boolean;
}

export const INITIAL_PULL_GESTURE: PullGestureState = {
  pointerId: null,
  startX: 0,
  startY: 0,
  rawPx: 0,
  engaged: false,
  abandoned: false,
  lastPointerUpAt: null,
};

function idle(state: PullGestureState): PullGestureOutcome {
  return { state, probe: false, capture: false };
}

/** Ends the gesture without probing; the click-suppression window survives. */
function finished(lastPointerUpAt: number | null): PullGestureOutcome {
  return {
    state: { ...INITIAL_PULL_GESTURE, lastPointerUpAt },
    probe: false,
    capture: false,
  };
}

/** Pure transition for every pointer/touch event the page root receives. */
export function pullGestureEvent(
  state: PullGestureState,
  event: PullGestureEvent,
): PullGestureOutcome {
  switch (event.type) {
    case "down": {
      // A second finger during a gesture is ignored: multi-touch must not
      // restart the pull or hijack capture from the first finger.
      if (state.pointerId !== null) {
        return idle(state);
      }
      // A fresh press ends the previous interaction: close its trailing-click
      // window so a normal tap right after a pull is never swallowed. The
      // click that trails this gesture's own pointerup arrives before the next
      // down, so it is still suppressed.
      const fresh = { ...INITIAL_PULL_GESTURE };
      // Not pullable (banner hidden, a scrolled list, a terminal stop): leave
      // the gesture untracked so nothing is captured, prevented or probed.
      if (!event.canPull) {
        return { state: fresh, probe: false, capture: false };
      }
      return {
        state: {
          ...fresh,
          pointerId: event.pointerId,
          startX: event.x,
          startY: event.y,
        },
        probe: false,
        capture: false,
      };
    }
    case "move": {
      if (state.pointerId !== event.pointerId) {
        return idle(state);
      }
      const dy = event.y - state.startY;
      if (state.engaged) {
        return { state: { ...state, rawPx: dy }, probe: false, capture: false };
      }
      // An upward travel past the start threshold means the list has started
      // scrolling: this gesture is abandoned for good, even if the finger
      // later comes back down (the list is no longer where it started).
      const abandoned = state.abandoned || dy < -PULL_START_PX;
      if (abandoned) {
        return {
          state: state.abandoned ? state : { ...state, abandoned: true },
          probe: false,
          capture: false,
        };
      }
      // The pull starts only on a cancelable, vertical, downward drag past the
      // start threshold while the list underneath is still at its top; a
      // horizontal-dominant drag belongs to whatever scrolls or swipes below.
      const engages =
        event.atTop &&
        event.cancelable &&
        dy > PULL_START_PX &&
        Math.abs(dy) > Math.abs(event.x - state.startX);
      if (!engages) {
        return idle(state);
      }
      return {
        state: { ...state, rawPx: dy, engaged: true },
        probe: false,
        capture: true,
      };
    }
    case "up": {
      if (state.pointerId !== event.pointerId) {
        return idle(state);
      }
      if (!state.engaged) {
        // A press that never engaged is an ordinary tap: no probe and no
        // click suppression.
        return finished(state.lastPointerUpAt);
      }
      return {
        state: { ...INITIAL_PULL_GESTURE, lastPointerUpAt: event.now },
        // Pulling back under the trigger before releasing does not probe.
        probe: event.y - state.startY >= PULL_TRIGGER_PX,
        capture: false,
      };
    }
    case "lost":
      // Capture can be taken away without a pointerup (browser gesture,
      // devtools): treat that as a cancel. Once pointerup has finished the
      // gesture this is a no-op, so an engaged pull never probes twice.
      // A child losing its implicit capture when the root takes over bubbles
      // its own lostpointercapture here; that is the transfer we asked for,
      // not a cancel — only the root's own loss cancels.
      return event.self && state.pointerId === event.pointerId
        ? finished(state.lastPointerUpAt)
        : idle(state);
    case "cancel":
      return state.pointerId === event.pointerId
        ? finished(state.lastPointerUpAt)
        : idle(state);
    case "reset":
      return idle(INITIAL_PULL_GESTURE);
  }
}
