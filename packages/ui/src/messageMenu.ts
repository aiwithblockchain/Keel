/** Fixed panel geometry for the message long-press context menu. */
export const MESSAGE_MENU_WIDTH = 104;
/** Estimated panel height used only for above/below placement before render. */
export const MESSAGE_MENU_ESTIMATED_HEIGHT = 48;
export const MESSAGE_MENU_GAP = 4;
export const MESSAGE_MENU_MARGIN = 12;

export interface MessageMenuAnchorRect {
  top: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

export interface MessageMenuViewport {
  width: number;
  height: number;
}

/**
 * Viewport position for the floating long-press menu: centered on the pressed
 * bubble, preferring the space above it, falling back below and then clamped
 * inside the margins so it never leaves the screen.
 */
export function placeMessageMenu(
  rect: MessageMenuAnchorRect | null,
  viewport: MessageMenuViewport,
): { top: number; left: number } {
  const menuWidth = Math.min(
    MESSAGE_MENU_WIDTH,
    Math.max(0, viewport.width - MESSAGE_MENU_MARGIN * 2),
  );
  const menuHeight = MESSAGE_MENU_ESTIMATED_HEIGHT;
  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), Math.max(min, max));
  if (!rect || (rect.width <= 0 && rect.height <= 0)) {
    return {
      top: Math.max(MESSAGE_MENU_MARGIN, (viewport.height - menuHeight) / 2),
      left: Math.max(MESSAGE_MENU_MARGIN, (viewport.width - menuWidth) / 2),
    };
  }
  const left = clamp(
    rect.left + rect.width / 2 - menuWidth / 2,
    MESSAGE_MENU_MARGIN,
    viewport.width - menuWidth - MESSAGE_MENU_MARGIN,
  );
  const aboveTop = rect.top - MESSAGE_MENU_GAP - menuHeight;
  const belowTop = rect.bottom + MESSAGE_MENU_GAP;
  const fitsAbove = aboveTop >= MESSAGE_MENU_MARGIN;
  const fitsBelow =
    belowTop + menuHeight <= viewport.height - MESSAGE_MENU_MARGIN;
  const top = fitsAbove
    ? aboveTop
    : fitsBelow
      ? belowTop
      : clamp(
          aboveTop,
          MESSAGE_MENU_MARGIN,
          viewport.height - menuHeight - MESSAGE_MENU_MARGIN,
        );
  return { top, left };
}
