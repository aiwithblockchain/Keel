import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MENU_ITEM_SELECTOR,
  applyRovingTabIndex,
  isUsableMenuItem,
  menuMoveIndex,
  usableMenuItems,
  type MenuItemElement,
} from "../src/menuKeyboard.ts";

function fakeItem(
  options: {
    disabled?: boolean;
    hidden?: boolean;
    ariaDisabled?: boolean;
    ariaHidden?: boolean;
    rects?: number;
  } = {},
): MenuItemElement {
  const attributes = new Map<string, string>();
  if (options.ariaDisabled) {
    attributes.set("aria-disabled", "true");
  }
  if (options.ariaHidden) {
    attributes.set("aria-hidden", "true");
  }
  const item = {
    disabled: options.disabled ?? false,
    hidden: options.hidden ?? false,
    tabIndex: -1,
    getAttribute: (name: string) => attributes.get(name) ?? null,
    getClientRects: () =>
      ({ length: options.rects ?? 1 }) as unknown as DOMRectList,
    focus: () => undefined,
  };
  return item as unknown as MenuItemElement;
}

test("arrow keys cycle through enabled items and Home/End jump to the ends", () => {
  assert.equal(menuMoveIndex("ArrowDown", -1, 3), 0);
  assert.equal(menuMoveIndex("ArrowDown", 0, 3), 1);
  assert.equal(menuMoveIndex("ArrowDown", 2, 3), 0);
  assert.equal(menuMoveIndex("ArrowUp", -1, 3), 2);
  assert.equal(menuMoveIndex("ArrowUp", 0, 3), 2);
  assert.equal(menuMoveIndex("ArrowUp", 2, 3), 1);
  assert.equal(menuMoveIndex("Home", 2, 3), 0);
  assert.equal(menuMoveIndex("End", 0, 3), 2);
});

test("navigation ignores keys that must keep native activation or other behavior", () => {
  for (const key of ["Enter", " ", "Escape", "Tab", "a"]) {
    assert.equal(menuMoveIndex(key, 1, 3), null, key);
  }
  assert.equal(menuMoveIndex("ArrowDown", 0, 0), null);
  assert.equal(menuMoveIndex("Home", -1, 0), null);
});

test("usable menu items skip disabled, hidden and unlaid-out entries", () => {
  const visible = fakeItem();
  const disabled = fakeItem({ disabled: true });
  const hidden = fakeItem({ hidden: true });
  const ariaDisabled = fakeItem({ ariaDisabled: true });
  const ariaHidden = fakeItem({ ariaHidden: true });
  const displayNone = fakeItem({ rects: 0 });
  assert.equal(isUsableMenuItem(visible), true);
  for (const item of [disabled, hidden, ariaDisabled, ariaHidden, displayNone]) {
    assert.equal(isUsableMenuItem(item), false);
  }
  assert.deepEqual(
    usableMenuItems([
      disabled,
      visible,
      hidden,
      ariaDisabled,
      ariaHidden,
      displayNone,
    ]),
    [visible],
  );
});

test("roving tabindex leaves one tab stop on the current item", () => {
  const first = fakeItem();
  const second = fakeItem();
  const third = fakeItem();
  const items = [first, second, third];

  applyRovingTabIndex(items, second);
  assert.deepEqual(
    items.map((item) => item.tabIndex),
    [-1, 0, -1],
  );

  applyRovingTabIndex(items, third);
  assert.deepEqual(
    items.map((item) => item.tabIndex),
    [-1, -1, 0],
  );

  applyRovingTabIndex(items, null);
  assert.deepEqual(
    items.map((item) => item.tabIndex),
    [-1, -1, -1],
  );
});

test("the hook cleans up its listeners and updates roving focus on moves", () => {
  const source = readFileSync(
    new URL("../src/menuKeyboard.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /root\.addEventListener\("keydown", onKeyDown\)/);
  assert.match(source, /root\.addEventListener\("focusin", onFocusIn\)/);
  assert.match(source, /root\.removeEventListener\("keydown", onKeyDown\)/);
  assert.match(source, /root\.removeEventListener\("focusin", onFocusIn\)/);
  assert.match(source, /applyRovingTabIndex\(allItems\(\), target\)/);
  assert.match(source, /target\.focus\(\)/);
});

test("menu keyboard covers menuitem, menuitemradio and menuitemcheckbox", () => {
  assert.equal(
    MENU_ITEM_SELECTOR,
    '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
  );
  const source = readFileSync(
    new URL("../src/menuKeyboard.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /querySelectorAll<MenuItemElement>\(MENU_ITEM_SELECTOR\)/,
  );
  assert.match(source, /active\.matches\(MENU_ITEM_SELECTOR\)/);
  assert.match(source, /target\.matches\(MENU_ITEM_SELECTOR\)/);
  assert.ok(
    !source.includes("matches('[role="),
    "no role matcher bypasses the shared selector",
  );
});
