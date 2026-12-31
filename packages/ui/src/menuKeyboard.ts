import { useEffect, useRef, type RefObject } from "react";

export type MenuItemElement = HTMLElement & { disabled?: boolean };

/** All ARIA menu item roles share one keyboard/roving-tabindex contract. */
export const MENU_ITEM_SELECTOR =
  '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

export interface MenuKeyboardOptions {
  /**
   * Opt-in for overlays whose focus can disturb a shell viewport heuristic
   * (the message menu): roving tabindex and key listeners are installed
   * synchronously, but moving focus to the first usable item waits for the
   * next animation frame. Defaults to synchronous focusing.
   */
  deferAutoFocus?: boolean;
  /** Options passed to `focus()` (e.g. `{ preventScroll: true }`). */
  focusOptions?: FocusOptions;
}

/**
 * Next enabled item index for a menu navigation key. Enter/Space and other
 * keys return null so native button activation keeps working untouched.
 */
export function menuMoveIndex(
  key: string,
  currentIndex: number,
  count: number,
): number | null {
  if (count <= 0) {
    return null;
  }
  switch (key) {
    case "ArrowDown":
      return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
    case "ArrowUp":
      return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** A menu item is navigable only when enabled, visible and not aria-hidden. */
export function isUsableMenuItem(item: MenuItemElement): boolean {
  if (item.disabled === true) {
    return false;
  }
  if (item.getAttribute("aria-disabled") === "true") {
    return false;
  }
  if (item.hidden) {
    return false;
  }
  if (item.getAttribute("aria-hidden") === "true") {
    return false;
  }
  return item.getClientRects().length > 0;
}

export function usableMenuItems<T extends MenuItemElement>(
  items: readonly T[],
): T[] {
  return items.filter(isUsableMenuItem);
}

export function queryUsableMenuItems(
  root: ParentNode | null,
): MenuItemElement[] {
  if (!root) {
    return [];
  }
  return usableMenuItems(
    Array.from(root.querySelectorAll<MenuItemElement>(MENU_ITEM_SELECTOR)),
  );
}

/** Keeps a single Tab stop on the current item; every other item is -1. */
export function applyRovingTabIndex(
  items: readonly MenuItemElement[],
  current: MenuItemElement | null,
): void {
  for (const item of items) {
    item.tabIndex = item === current ? 0 : -1;
  }
}

/**
 * Shared keyboard contract for `role="menu"` surfaces: roving tabindex,
 * ArrowUp/ArrowDown cycling, Home/End, and skipping disabled/hidden items.
 * Enter/Space are deliberately left to native button activation. Escape is
 * handled by the caller's onEscape when supplied; dialogs that already use
 * useDialogFocus keep their existing Escape/Tab behavior.
 *
 * `options` is read through a ref so inline objects never re-run the effect.
 */
export function useMenuKeyboard(
  open: boolean,
  menuRef: RefObject<HTMLElement | null>,
  onEscape?: () => void,
  options?: MenuKeyboardOptions,
): void {
  const escapeRef = useRef(onEscape);
  useEffect(() => {
    escapeRef.current = onEscape;
  });
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });
  useEffect(() => {
    if (!open || !menuRef.current) {
      return;
    }
    return installMenuKeyboard(
      menuRef.current,
      () => escapeRef.current?.(),
      optionsRef.current,
    );
  }, [open, menuRef]);
}

/**
 * Imperative core of `useMenuKeyboard` (exported so the deferred auto-focus
 * scheduling can be exercised directly in tests).
 */
export function installMenuKeyboard(
  root: HTMLElement,
  onEscape?: () => void,
  options?: MenuKeyboardOptions,
): () => void {
  const allItems = () =>
    Array.from(root.querySelectorAll<MenuItemElement>(MENU_ITEM_SELECTOR));
  const focusedItem = (): MenuItemElement | null => {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      root.contains(active) &&
      active.matches(MENU_ITEM_SELECTOR)
    ) {
      return active as MenuItemElement;
    }
    return null;
  };
  const usable = queryUsableMenuItems(root);
  let current = focusedItem();
  if (current && !isUsableMenuItem(current)) {
    current = null;
  }
  if (!current) {
    current = usable[0] ?? null;
  }
  applyRovingTabIndex(allItems(), current);
  const focusOptions = options?.focusOptions;
  const deferAutoFocus = options?.deferAutoFocus === true;
  const focusItem = (item: MenuItemElement) => {
    if (focusOptions) {
      item.focus(focusOptions);
    } else {
      item.focus();
    }
  };
  let frame: number | null = null;
  let disposed = false;
  let documentKeyDown = false;
  const stopDocumentKeyDown = () => {
    if (!documentKeyDown) {
      return;
    }
    documentKeyDown = false;
    document.removeEventListener("keydown", onKeyDown);
  };
  if (deferAutoFocus) {
    frame = requestAnimationFrame(() => {
      frame = null;
      // The document-level fallback only covers the gap before this frame.
      stopDocumentKeyDown();
      if (disposed || !root.isConnected) {
        return;
      }
      const active = document.activeElement;
      if (active instanceof HTMLElement && root.contains(active)) {
        if (!active.matches(MENU_ITEM_SELECTOR)) {
          return;
        }
        if (isUsableMenuItem(active as MenuItemElement)) {
          applyRovingTabIndex(allItems(), active as MenuItemElement);
          return;
        }
      }
      const first = queryUsableMenuItems(root)[0] ?? null;
      applyRovingTabIndex(allItems(), first);
      if (first) {
        focusItem(first);
      }
    });
  } else if (current && focusedItem() !== current) {
    focusItem(current);
  }
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !target.matches(MENU_ITEM_SELECTOR) ||
      !isUsableMenuItem(target as MenuItemElement)
    ) {
      return;
    }
    applyRovingTabIndex(allItems(), target as MenuItemElement);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    if (event.key === "Escape") {
      if (onEscape) {
        event.preventDefault();
        onEscape();
      }
      return;
    }
    const items = queryUsableMenuItems(root);
    if (items.length === 0) {
      return;
    }
    const active = focusedItem();
    const index = active ? items.indexOf(active) : -1;
    const next = menuMoveIndex(event.key, index, items.length);
    if (next === null) {
      return;
    }
    event.preventDefault();
    const target = items[next];
    applyRovingTabIndex(allItems(), target);
    if (focusOptions) {
      target.focus(focusOptions);
    } else {
      target.focus();
    }
  };
  root.addEventListener("focusin", onFocusIn);
  root.addEventListener("keydown", onKeyDown);
  // Deferred auto-focus leaves focus outside the menu for a frame; keys pressed
  // in that window must still reach the menu contract (Esc/navigation).
  if (deferAutoFocus) {
    documentKeyDown = true;
    document.addEventListener("keydown", onKeyDown);
  }
  return () => {
    disposed = true;
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    root.removeEventListener("focusin", onFocusIn);
    root.removeEventListener("keydown", onKeyDown);
    stopDocumentKeyDown();
  };
}
