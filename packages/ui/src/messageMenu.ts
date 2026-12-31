/** Fixed panel width for the multi-row message long-press menu (frozen 184px). */
export const MESSAGE_MENU_WIDTH = 184;
export const MESSAGE_MENU_ITEM_HEIGHT = 48;
export const MESSAGE_MENU_CONTAINER_HEIGHT = 8;
export const MESSAGE_MENU_GAP = 4;
export const MESSAGE_MENU_MARGIN = 12;

export interface MessageMenuAnchorRect {
  top: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

/**
 * Visible viewport rect in layout-viewport coordinates. `top`/`left` are the
 * offsets of the visible area inside the layout viewport (visualViewport
 * offsetTop/offsetLeft); they default to 0.
 */
export interface MessageMenuViewport {
  width: number;
  height: number;
  top?: number;
  left?: number;
}

export interface MessageMenuSize {
  /** Measured menu width; defaults to MESSAGE_MENU_WIDTH. */
  width?: number;
  /** Measured menu height; defaults to estimateMessageMenuHeight(itemCount). */
  height?: number;
  /** Row count used for the pre-render height estimate. */
  itemCount?: number;
}

export interface MessageMenuPosition {
  top: number;
  left: number;
}

/**
 * Pre-render height estimate for the multi-row menu: one 48px row per item
 * plus the 4px container padding on each side. Borders and 1px row dividers
 * are intentionally not counted; the real DOM measurement replaces it.
 */
export function estimateMessageMenuHeight(itemCount: number): number {
  const count = Number.isFinite(itemCount) && itemCount > 0 ? itemCount : 0;
  return count * MESSAGE_MENU_ITEM_HEIGHT + MESSAGE_MENU_CONTAINER_HEIGHT;
}

/**
 * Viewport position for the floating long-press menu: centered on the pressed
 * bubble, preferring the space above it, falling back below and then clamped
 * inside the margins so it never leaves the visible viewport.
 */
export function placeMessageMenu(
  rect: MessageMenuAnchorRect | null,
  viewport: MessageMenuViewport,
  menu?: MessageMenuSize,
): MessageMenuPosition {
  const margin = MESSAGE_MENU_MARGIN;
  const viewportTop = viewport.top ?? 0;
  const viewportLeft = viewport.left ?? 0;
  const maxWidth = Math.max(0, viewport.width - margin * 2);
  const menuWidth = Math.max(
    0,
    Math.min(menu?.width ?? MESSAGE_MENU_WIDTH, maxWidth),
  );
  const maxHeight = Math.max(0, viewport.height - margin * 2);
  const menuHeight = Math.max(
    0,
    Math.min(
      menu?.height ?? estimateMessageMenuHeight(menu?.itemCount ?? 1),
      maxHeight,
    ),
  );
  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), Math.max(min, max));
  if (!rect || (rect.width <= 0 && rect.height <= 0)) {
    return {
      top:
        viewportTop + Math.max(margin, (viewport.height - menuHeight) / 2),
      left: viewportLeft + Math.max(margin, (viewport.width - menuWidth) / 2),
    };
  }
  const anchorTop = rect.top - viewportTop;
  const anchorBottom = rect.bottom - viewportTop;
  const anchorLeft = rect.left - viewportLeft;
  const left = clamp(
    anchorLeft + rect.width / 2 - menuWidth / 2,
    margin,
    viewport.width - menuWidth - margin,
  );
  const aboveRel = anchorTop - MESSAGE_MENU_GAP - menuHeight;
  const belowRel = anchorBottom + MESSAGE_MENU_GAP;
  const fitsAbove = aboveRel >= margin;
  const fitsBelow = belowRel + menuHeight <= viewport.height - margin;
  const topRel = fitsAbove
    ? aboveRel
    : fitsBelow
      ? belowRel
      : clamp(
          aboveRel,
          margin,
          Math.max(margin, viewport.height - menuHeight - margin),
        );
  return { top: viewportTop + topRel, left: viewportLeft + left };
}

export interface MenuViewportWindow {
  visualViewport?: {
    width?: number;
    height?: number;
    offsetTop?: number;
    offsetLeft?: number;
  } | null;
  innerWidth?: number;
  innerHeight?: number;
}

export interface MenuViewportReading {
  /** Positive visible width, or 0 when no positive value is known. */
  width: number;
  /** Positive visible height, or 0 when no positive value is known. */
  height: number;
  top: number;
  left: number;
  /** Both width and height are positive; otherwise positioning is deferred. */
  ready: boolean;
}

function positiveFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Reads the visible viewport for the menu overlay. The raw
 * `window.visualViewport` is authoritative (the shell's `--keel-vv-*` height
 * is not used because focusing a menu item makes the shell treat a real
 * keyboard as stale). Non-finite or non-positive dimensions fall back to
 * `innerHeight`/`innerWidth`, then to the caller's last valid reading; a
 * dimension that is still unknown is returned as 0 so the caller omits the
 * CSS variable and defers positioning.
 */
export function readMenuViewport(
  win: MenuViewportWindow | null | undefined,
  previous?: { width?: number; height?: number } | null,
): MenuViewportReading {
  const vv = win?.visualViewport ?? null;
  const width =
    positiveFinite(vv?.width) ||
    positiveFinite(win?.innerWidth) ||
    positiveFinite(previous?.width);
  const height =
    positiveFinite(vv?.height) ||
    positiveFinite(win?.innerHeight) ||
    positiveFinite(previous?.height);
  const top = vv ? finiteOr(vv.offsetTop, 0) : 0;
  const left = vv ? finiteOr(vv.offsetLeft, 0) : 0;
  return { width, height, top, left, ready: width > 0 && height > 0 };
}
