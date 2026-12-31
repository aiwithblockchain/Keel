import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MENU_ITEM_SELECTOR,
  applyRovingTabIndex,
  installMenuKeyboard,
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

test("the hook declares the opt-in deferred options and reads them through a ref", () => {
  const source = readFileSync(
    new URL("../src/menuKeyboard.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /deferAutoFocus\?: boolean/);
  assert.match(source, /focusOptions\?: FocusOptions/);
  assert.match(source, /optionsRef\.current/);
  // Options are inline objects: the effect must not depend on them.
  assert.match(source, /\[open, menuRef\]/);
  assert.match(source, /requestAnimationFrame\(\(\) => \{/);
  assert.match(source, /cancelAnimationFrame\(frame\)/);
  assert.match(source, /root\.isConnected/);
});

// ---------------------------------------------------------------------------
// Runtime tests for installMenuKeyboard with a tiny fake DOM and rAF stub.
// ---------------------------------------------------------------------------

type Listener = (event: unknown) => void;

class FakeDoc {
  activeElement: FakeItem | null = null;
  private listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeItem {
  disabled = false;
  hidden = false;
  tabIndex = -1;
  isConnected = true;
  role = "menuitem";
  rects = 1;
  readonly doc: FakeDoc;
  readonly attrs = new Map<string, string>();
  readonly focusCalls: Array<FocusOptions | undefined> = [];
  neighbors: FakeItem[] = [];
  private listeners = new Map<string, Set<Listener>>();

  constructor(
    doc: FakeDoc,
    options: {
      disabled?: boolean;
      hidden?: boolean;
      ariaDisabled?: boolean;
      ariaHidden?: boolean;
      rects?: number;
      role?: string;
    } = {},
  ) {
    this.doc = doc;
    this.disabled = options.disabled ?? false;
    this.hidden = options.hidden ?? false;
    this.role = options.role ?? "menuitem";
    if (options.ariaDisabled) {
      this.attrs.set("aria-disabled", "true");
    }
    if (options.ariaHidden) {
      this.attrs.set("aria-hidden", "true");
    }
    this.rects = options.rects ?? 1;
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  getClientRects() {
    return { length: this.rects } as unknown as DOMRectList;
  }

  matches(selector: string) {
    if (selector !== MENU_ITEM_SELECTOR) {
      return false;
    }
    return (
      this.role === "menuitem" ||
      this.role === "menuitemradio" ||
      this.role === "menuitemcheckbox"
    );
  }

  focus(options?: FocusOptions) {
    this.focusCalls.push(options);
    this.doc.activeElement = this;
  }

  contains(node: unknown) {
    return node === this || this.neighbors.includes(node as FakeItem);
  }

  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }

  querySelectorAll(selector: string) {
    return this.neighbors.filter((item) => item.matches(selector));
  }
}

class FakeRoot {
  isConnected = true;
  readonly children: FakeItem[] = [];
  private listeners = new Map<string, Set<Listener>>();

  contains(node: unknown) {
    return node === this || this.children.includes(node as FakeItem);
  }

  querySelectorAll(selector: string) {
    return this.children.filter((item) => item.matches(selector));
  }

  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

interface FakeKeyEvent {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  defaultPrevented: boolean;
  preventDefault: () => void;
}

function keyEvent(key: string, shiftKey = false): FakeKeyEvent {
  const event: FakeKeyEvent = {
    key,
    shiftKey,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  return event;
}

interface MenuEnv {
  doc: FakeDoc;
  root: FakeRoot;
  frames: Map<number, () => void>;
  cancelled: number[];
  rafCalls: number;
  item(options?: ConstructorParameters<typeof FakeItem>[1]): FakeItem;
  flushFrame(): void;
}

function withMenuEnv(fn: (env: MenuEnv) => void) {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = {
    document: g.document,
    HTMLElement: g.HTMLElement,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  };
  const doc = new FakeDoc();
  const root = new FakeRoot();
  const frames = new Map<number, () => void>();
  const cancelled: number[] = [];
  let nextId = 1;
  const env: MenuEnv = {
    doc,
    root,
    frames,
    cancelled,
    rafCalls: 0,
    item(options) {
      const item = new FakeItem(doc, options);
      root.children.push(item);
      return item;
    },
    flushFrame() {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, callback] of pending) {
        callback();
      }
    },
  };
  g.document = doc;
  g.HTMLElement = FakeItem;
  g.requestAnimationFrame = (callback: () => void) => {
    env.rafCalls += 1;
    const id = nextId++;
    frames.set(id, callback);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    cancelled.push(id);
    frames.delete(id);
  };
  try {
    fn(env);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete g[key];
      } else {
        g[key] = value;
      }
    }
  }
}

function install(
  env: MenuEnv,
  onEscape?: () => void,
  options?: Parameters<typeof installMenuKeyboard>[2],
) {
  return installMenuKeyboard(
    env.root as unknown as HTMLElement,
    onEscape,
    options,
  );
}

test("default menu keyboard focuses the first usable item synchronously", () => {
  withMenuEnv((env) => {
    const disabled = env.item({ disabled: true });
    const ariaDisabled = env.item({ ariaDisabled: true });
    const first = env.item();
    const second = env.item();
    let escaped = 0;
    const cleanup = install(env, () => {
      escaped += 1;
    });
    assert.equal(env.rafCalls, 0);
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [undefined]);
    assert.deepEqual(
      [disabled, ariaDisabled, first, second].map((item) => item.tabIndex),
      [-1, -1, 0, -1],
    );

    const down = keyEvent("ArrowDown");
    env.root.emit("keydown", down);
    assert.equal(down.defaultPrevented, true);
    assert.equal(env.doc.activeElement, second);
    assert.deepEqual(
      [first, second].map((item) => item.tabIndex),
      [-1, 0],
    );

    env.root.emit("keydown", keyEvent("End"));
    assert.equal(env.doc.activeElement, second);
    env.root.emit("keydown", keyEvent("Home"));
    assert.equal(env.doc.activeElement, first);

    const escape = keyEvent("Escape");
    env.root.emit("keydown", escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(escaped, 1);

    cleanup();
    assert.equal(env.root.listenerCount("keydown"), 0);
    assert.equal(env.root.listenerCount("focusin"), 0);
    assert.equal(env.doc.listenerCount("keydown"), 0);
  });
});

test("deferred auto-focus waits for rAF and focuses the first usable item with preventScroll", () => {
  withMenuEnv((env) => {
    const disabled = env.item({ disabled: true });
    const ariaDisabled = env.item({ ariaDisabled: true });
    const first = env.item();
    const second = env.item();
    const cleanup = install(env, undefined, {
      deferAutoFocus: true,
      focusOptions: { preventScroll: true },
    });
    // Roving tabindex is in place immediately, but focus has not moved yet.
    assert.equal(env.rafCalls, 1);
    assert.equal(env.doc.activeElement, null);
    assert.deepEqual(
      [disabled, ariaDisabled, first, second].map((item) => item.tabIndex),
      [-1, -1, 0, -1],
    );
    env.flushFrame();
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [{ preventScroll: true }]);
    assert.deepEqual(second.focusCalls, []);
    cleanup();
  });
});

test("deferred auto-focus skips when a usable menuitem already has focus", () => {
  withMenuEnv((env) => {
    env.item({ disabled: true });
    const first = env.item();
    const second = env.item();
    env.doc.activeElement = second;
    const cleanup = install(env, undefined, { deferAutoFocus: true });
    assert.equal(env.rafCalls, 1);
    env.flushFrame();
    assert.equal(env.doc.activeElement, second);
    assert.deepEqual(first.focusCalls, []);
    assert.deepEqual(second.focusCalls, []);
    assert.deepEqual([first.tabIndex, second.tabIndex], [-1, 0]);
    cleanup();
  });
});

test("deferred auto-focus moves off an aria-disabled item focused by another hook", () => {
  withMenuEnv((env) => {
    const ariaDisabled = env.item({ ariaDisabled: true });
    const first = env.item();
    env.doc.activeElement = ariaDisabled;
    const cleanup = install(env, undefined, {
      deferAutoFocus: true,
      focusOptions: { preventScroll: true },
    });
    env.flushFrame();
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [{ preventScroll: true }]);
    cleanup();
  });
});

test("deferred auto-focus leaves focus alone when another element inside the menu is active", () => {
  withMenuEnv((env) => {
    const first = env.item();
    const other = env.item({ role: "alert" });
    env.doc.activeElement = other;
    const cleanup = install(env, undefined, { deferAutoFocus: true });
    env.flushFrame();
    assert.equal(env.doc.activeElement, other);
    assert.deepEqual(first.focusCalls, []);
    cleanup();
  });
});

test("deferred menu handles Escape and arrow keys before the frame fires", () => {
  withMenuEnv((env) => {
    env.item({ disabled: true });
    const first = env.item();
    const second = env.item();
    let escaped = 0;
    const cleanup = install(
      env,
      () => {
        escaped += 1;
      },
      { deferAutoFocus: true, focusOptions: { preventScroll: true } },
    );

    // Before rAF focus is still outside the menu: document-level listener
    // handles Esc.
    const escape = keyEvent("Escape");
    env.doc.emit("keydown", escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(escaped, 1);

    // ArrowDown/End/Home likewise work before rAF and focus usable items.
    const down = keyEvent("ArrowDown");
    env.doc.emit("keydown", down);
    assert.equal(down.defaultPrevented, true);
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [{ preventScroll: true }]);

    env.doc.emit("keydown", keyEvent("End"));
    assert.equal(env.doc.activeElement, second);
    env.doc.emit("keydown", keyEvent("Home"));
    assert.equal(env.doc.activeElement, first);

    // The pending frame is now idempotent: active item is usable.
    env.flushFrame();
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [
      { preventScroll: true },
      { preventScroll: true },
    ]);
    cleanup();
  });
});

test("a keydown bubbling through root and document is handled once", () => {
  withMenuEnv((env) => {
    env.item();
    let escaped = 0;
    const cleanup = install(
      env,
      () => {
        escaped += 1;
      },
      { deferAutoFocus: true },
    );
    env.flushFrame();
    const escape = keyEvent("Escape");
    env.root.emit("keydown", escape);
    env.doc.emit("keydown", escape);
    assert.equal(escaped, 1);
    cleanup();
  });
});

test("cleanup cancels a pending frame and removes the document listener", () => {
  withMenuEnv((env) => {
    const first = env.item();
    let escaped = 0;
    const cleanup = install(
      env,
      () => {
        escaped += 1;
      },
      { deferAutoFocus: true, focusOptions: { preventScroll: true } },
    );
    // Capture the frame callback before cleanup cancels it so the disposed
    // guard inside the callback is really exercised.
    const pending = [...env.frames.values()];
    assert.equal(pending.length, 1);
    cleanup();
    assert.equal(env.cancelled.length, 1);
    assert.equal(env.frames.size, 0);
    assert.equal(env.doc.listenerCount("keydown"), 0);
    // A frame that somehow still runs after cleanup must not focus anything.
    pending[0]();
    assert.equal(env.doc.activeElement, null);
    assert.deepEqual(first.focusCalls, []);
    env.doc.emit("keydown", keyEvent("Escape"));
    assert.equal(escaped, 0);
  });
});

test("the document key fallback is removed once the deferred frame runs", () => {
  withMenuEnv((env) => {
    const first = env.item();
    const second = env.item();
    let escaped = 0;
    const cleanup = install(
      env,
      () => {
        escaped += 1;
      },
      { deferAutoFocus: true, focusOptions: { preventScroll: true } },
    );
    // Before the frame, keys pressed outside the menu still reach it.
    assert.equal(env.doc.listenerCount("keydown"), 1);
    const before = keyEvent("ArrowDown");
    env.doc.emit("keydown", before);
    assert.equal(before.defaultPrevented, true);
    env.flushFrame();
    assert.equal(env.doc.activeElement, first);
    // After the frame the page is no longer intercepted from document; only
    // the menu root handles navigation.
    assert.equal(env.doc.listenerCount("keydown"), 0);
    const pageKey = keyEvent("ArrowDown");
    env.doc.emit("keydown", pageKey);
    assert.equal(pageKey.defaultPrevented, false);
    const rootKey = keyEvent("ArrowDown");
    env.root.emit("keydown", rootKey);
    assert.equal(rootKey.defaultPrevented, true);
    assert.equal(env.doc.activeElement, second);
    env.doc.emit("keydown", keyEvent("Escape"));
    assert.equal(escaped, 0);
    cleanup();
  });
});

test("deferred auto-focus does nothing when the menu is disconnected before rAF", () => {
  withMenuEnv((env) => {
    const first = env.item();
    const cleanup = install(env, undefined, { deferAutoFocus: true });
    env.root.isConnected = false;
    env.flushFrame();
    assert.equal(env.doc.activeElement, null);
    assert.deepEqual(first.focusCalls, []);
    // The early return still drops the document fallback listener.
    assert.equal(env.doc.listenerCount("keydown"), 0);
    cleanup();
  });
});

test("deferred keyboard navigation skips aria-disabled and hidden items", () => {
  withMenuEnv((env) => {
    env.item({ disabled: true });
    env.item({ ariaDisabled: true });
    env.item({ hidden: true });
    const third = env.item({ rects: 0 });
    const usable = env.item();
    const cleanup = install(env, undefined, { deferAutoFocus: true });
    env.flushFrame();
    assert.notEqual(env.doc.activeElement, third);
    assert.equal(env.doc.activeElement, usable);
    cleanup();
  });
});
