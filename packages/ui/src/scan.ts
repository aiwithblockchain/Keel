import type { PlatformAdapter } from "@keel/contracts";

/** Portrait frame edge; short and landscape viewports shrink it. */
export const SCAN_FRAME_MAX_PX = 240;
/** Floor so the frame stays usable when the viewport is very short. */
export const SCAN_FRAME_MIN_PX = 160;
/** Top bar, hint row and manual row plus breathing room. */
export const SCAN_VERTICAL_RESERVE_PX = 170;
/** Below this available height the hint would crowd the frame. */
export const SCAN_HINT_MIN_PX = 330;

export interface ScanViewport {
  width: number;
  height: number;
}

export interface ScanInsets {
  top: number;
  bottom: number;
}

export interface ScanLayout {
  frame: number;
  showHint: boolean;
  landscape: boolean;
}

/** `min(240, available - 170)` with a 160 floor; `available` already excludes
 *  the safe-area insets (the 170 reserve covers the top bar and controls). */
function frameFor(available: number): number {
  return Math.min(
    SCAN_FRAME_MAX_PX,
    Math.max(SCAN_FRAME_MIN_PX, available - SCAN_VERTICAL_RESERVE_PX),
  );
}

/**
 * Frame edge from the available height (viewport minus safe-area insets). The
 * reserve already contains the landscape top bar, so the insets are not
 * subtracted a second time.
 */
export function scanFrameSize(
  viewportHeight: number,
  insets: ScanInsets,
): number {
  return frameFor(viewportHeight - insets.top - insets.bottom);
}

export function scanLayout(
  viewport: ScanViewport,
  insets: ScanInsets,
): ScanLayout {
  const available = viewport.height - insets.top - insets.bottom;
  return {
    frame: frameFor(available),
    showHint: available >= SCAN_HINT_MIN_PX,
    landscape: viewport.width > viewport.height,
  };
}

/**
 * Whether the New chat page shows the Scan QR entry. A shell without the scan
 * members (desktop, Android before wiring, the dev adapter) answers false, and
 * a failed or non-true answer hides the entry rather than opening a scanner
 * that cannot work.
 */
export async function scanEntryAvailable(
  platform: PlatformAdapter,
): Promise<boolean> {
  if (typeof platform.scanSupported !== "function") {
    return false;
  }
  try {
    return (await platform.scanSupported()) === true;
  } catch {
    return false;
  }
}
