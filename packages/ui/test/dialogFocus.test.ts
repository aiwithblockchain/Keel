import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { installDialogFocus } from "../src/dialogFocus.ts";

// ---------------------------------------------------------------------------
// Runtime tests for installDialogFocus with a tiny fake DOM and rAF stub.
// ---------------------------------------------------------------------------

type Listener = (event: unknown) => void;

class FakeDoc {
  activeElement: FakeDialogItem | null = null;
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

class FakeDialogItem {
  disabled = false;
  hidden = false;
  role = "";
  rects = 1;
  readonly doc: FakeDoc;
  readonly attrs = new Map<string, string>();
  readonly classes: string[];
  readonly focusCalls: Array<FocusOptions | undefined> = [];

  constructor(
    doc: FakeDoc,
    options: {
      disabled?: boolean;
      hidden?: boolean;
      ariaDisabled?: boolean;
      rects?: number;
      role?: string;
      classes?: string[];
    } = {},
  ) {
    this.doc = doc;
    this.disabled = options.disabled ?? false;
    this.hidden = options.hidden ?? false;
    this.role = options.role ?? "";
    this.rects = options.rects ?? 1;
    this.classes = options.classes ?? [];
    if (options.ariaDisabled) {
      this.attrs.set("aria-disabled", "true");
    }
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  getClientRects() {
    return { length: this.rects } as unknown as DOMRectList;
  }

  matches(selector: string) {
    if (selector.startsWith("button:not([disabled])")) {
      return !this.disabled;
    }
    if (selector === '[role="menuitem"]:not([disabled])') {
      return this.role === "menuitem" && !this.disabled;
    }
    if (selector === ".message-link-cancel") {
      return this.classes.includes("message-link-cancel");
    }
    return false;
  }

  focus(options?: FocusOptions) {
    this.focusCalls.push(options);
    this.doc.activeElement = this;
  }
}

class FakeDialogRoot {
  isConnected = true;
  readonly children: FakeDialogItem[] = [];

  contains(node: unknown) {
    return node === this || this.children.includes(node as FakeDialogItem);
  }

  querySelectorAll(selector: string) {
    return this.children.filter((item) => item.matches(selector));
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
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

interface DialogEnv {
  doc: FakeDoc;
  root: FakeDialogRoot;
  frames: Map<number, () => void>;
  cancelled: number[];
  rafCalls: number;
  item(options?: ConstructorParameters<typeof FakeDialogItem>[1]): FakeDialogItem;
  flushFrame(): void;
}

function withDialogEnv(fn: (env: DialogEnv) => void) {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = {
    document: g.document,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  };
  const doc = new FakeDoc();
  const root = new FakeDialogRoot();
  const frames = new Map<number, () => void>();
  const cancelled: number[] = [];
  let nextId = 1;
  const env: DialogEnv = {
    doc,
    root,
    frames,
    cancelled,
    rafCalls: 0,
    item(options) {
      const item = new FakeDialogItem(doc, options);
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
  env: DialogEnv,
  onEscape: () => void,
  selector?: string,
  options?: Parameters<typeof installDialogFocus>[3],
) {
  return installDialogFocus(
    env.root as unknown as HTMLElement,
    onEscape,
    selector,
    options,
  );
}

test("default dialog focus stays synchronous and keeps Tab/Esc behavior", () => {
  withDialogEnv((env) => {
    const first = env.item();
    const second = env.item();
    const third = env.item();
    let escaped = 0;
    const cleanup = install(env, () => {
      escaped += 1;
    });
    assert.equal(env.rafCalls, 0);
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [undefined]);

    env.doc.emit("keydown", keyEvent("Tab"));
    assert.equal(env.doc.activeElement, second);
    env.doc.emit("keydown", keyEvent("Tab", true));
    assert.equal(env.doc.activeElement, first);
    env.doc.emit("keydown", keyEvent("Tab", true));
    assert.equal(env.doc.activeElement, third);
    env.doc.emit("keydown", keyEvent("Tab"));
    assert.equal(env.doc.activeElement, first);

    const escape = keyEvent("Escape");
    env.doc.emit("keydown", escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(escaped, 1);
    cleanup();
    assert.equal(env.doc.listenerCount("keydown"), 0);
  });
});

test("default dialog focus with an initial selector picks that element synchronously", () => {
  withDialogEnv((env) => {
    env.item();
    const cancel = env.item({ classes: ["message-link-cancel"] });
    env.item();
    const cleanup = install(env, () => undefined, ".message-link-cancel");
    assert.equal(env.rafCalls, 0);
    assert.equal(env.doc.activeElement, cancel);
    cleanup();
  });
});

test("default dialog focus applies focusOptions without deferring when supplied", () => {
  withDialogEnv((env) => {
    const first = env.item();
    const cleanup = install(env, () => undefined, undefined, {
      focusOptions: { preventScroll: true },
    });
    assert.equal(env.rafCalls, 0);
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [{ preventScroll: true }]);
    cleanup();
  });
});

test("deferred dialog focus waits for rAF and focuses the preferred element with preventScroll", () => {
  withDialogEnv((env) => {
    const first = env.item();
    env.item();
    const cleanup = install(env, () => undefined, undefined, {
      deferInitialFocus: true,
      focusOptions: { preventScroll: true },
    });
    assert.equal(env.rafCalls, 1);
    assert.equal(env.doc.activeElement, null);
    assert.deepEqual(first.focusCalls, []);
    env.flushFrame();
    assert.equal(env.doc.activeElement, first);
    assert.deepEqual(first.focusCalls, [{ preventScroll: true }]);
    cleanup();
  });
});

test("deferred dialog focus re-queries the selector and skips aria-disabled matches", () => {
  withDialogEnv((env) => {
    const ariaDisabled = env.item({
      role: "menuitem",
      ariaDisabled: true,
    });
    env.item({ role: "menuitem", disabled: true });
    const usable = env.item({ role: "menuitem" });
    const cleanup = install(
      env,
      () => undefined,
      '[role="menuitem"]:not([disabled])',
      { deferInitialFocus: true, focusOptions: { preventScroll: true } },
    );
    env.flushFrame();
    assert.equal(env.doc.activeElement, usable);
    assert.deepEqual(usable.focusCalls, [{ preventScroll: true }]);
    assert.deepEqual(ariaDisabled.focusCalls, []);
    cleanup();
  });
});

test("deferred dialog focus falls back to the first usable focusable when every selector match is unusable", () => {
  withDialogEnv((env) => {
    const ariaDisabled = env.item({ role: "menuitem", ariaDisabled: true });
    const hidden = env.item({ role: "menuitem", hidden: true });
    const hiddenButton = env.item({ hidden: true });
    const usable = env.item();
    const cleanup = install(
      env,
      () => undefined,
      '[role="menuitem"]:not([disabled])',
      { deferInitialFocus: true, focusOptions: { preventScroll: true } },
    );
    env.flushFrame();
    assert.equal(env.doc.activeElement, usable);
    assert.deepEqual(usable.focusCalls, [{ preventScroll: true }]);
    assert.deepEqual(ariaDisabled.focusCalls, []);
    assert.deepEqual(hidden.focusCalls, []);
    assert.deepEqual(hiddenButton.focusCalls, []);
    cleanup();
  });
});

test("deferred dialog focus does not throw or focus an unusable match when nothing is usable", () => {
  withDialogEnv((env) => {
    const ariaDisabled = env.item({ role: "menuitem", ariaDisabled: true });
    const cleanup = install(
      env,
      () => undefined,
      '[role="menuitem"]:not([disabled])',
      { deferInitialFocus: true },
    );
    env.flushFrame();
    assert.equal(env.doc.activeElement, null);
    assert.deepEqual(ariaDisabled.focusCalls, []);
    cleanup();
  });
});

test("deferred dialog focus falls back to the first focusable when the selector is absent", () => {
  withDialogEnv((env) => {
    const first = env.item();
    const cleanup = install(env, () => undefined, ".message-link-cancel", {
      deferInitialFocus: true,
    });
    env.flushFrame();
    assert.equal(env.doc.activeElement, first);
    cleanup();
  });
});

test("deferred dialog focus skips when focus is already inside the dialog", () => {
  withDialogEnv((env) => {
    const first = env.item();
    const active = env.item();
    env.doc.activeElement = active;
    const cleanup = install(env, () => undefined, undefined, {
      deferInitialFocus: true,
      focusOptions: { preventScroll: true },
    });
    env.flushFrame();
    assert.equal(env.doc.activeElement, active);
    assert.deepEqual(first.focusCalls, []);
    assert.deepEqual(active.focusCalls, []);
    cleanup();
  });
});

test("deferred dialog delivers Escape and Tab before the frame fires", () => {
  withDialogEnv((env) => {
    const first = env.item();
    const second = env.item();
    let escaped = 0;
    const cleanup = install(
      env,
      () => {
        escaped += 1;
      },
      undefined,
      { deferInitialFocus: true, focusOptions: { preventScroll: true } },
    );
    const escape = keyEvent("Escape");
    env.doc.emit("keydown", escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(escaped, 1);

    env.doc.emit("keydown", keyEvent("Tab"));
    assert.equal(env.doc.activeElement, first);
    env.doc.emit("keydown", keyEvent("Tab"));
    assert.equal(env.doc.activeElement, second);

    // The pending frame is idempotent now that focus is inside the dialog.
    env.flushFrame();
    assert.equal(env.doc.activeElement, second);
    assert.deepEqual(first.focusCalls, [undefined]);
    assert.deepEqual(second.focusCalls, [undefined]);
    cleanup();
  });
});

test("deferred dialog focus skips hidden elements when tabbing before rAF", () => {
  withDialogEnv((env) => {
    const first = env.item();
    const hidden = env.item({ rects: 0 });
    const last = env.item();
    const cleanup = install(env, () => undefined, undefined, {
      deferInitialFocus: true,
    });
    env.doc.emit("keydown", keyEvent("Tab"));
    assert.equal(env.doc.activeElement, first);
    env.doc.emit("keydown", keyEvent("Tab"));
    assert.equal(env.doc.activeElement, last);
    assert.deepEqual(hidden.focusCalls, []);
    cleanup();
  });
});

test("dialog cleanup cancels a pending frame and removes the key listener", () => {
  withDialogEnv((env) => {
    const first = env.item();
    let escaped = 0;
    const cleanup = install(
      env,
      () => {
        escaped += 1;
      },
      undefined,
      { deferInitialFocus: true, focusOptions: { preventScroll: true } },
    );
    // Capture the frame callback before cleanup cancels it so the disposed
    // guard inside the callback is really exercised.
    const pending = [...env.frames.values()];
    assert.equal(pending.length, 1);
    cleanup();
    assert.equal(env.cancelled.length, 1);
    assert.equal(env.frames.size, 0);
    assert.equal(env.doc.listenerCount("keydown"), 0);
    pending[0]();
    assert.equal(env.doc.activeElement, null);
    assert.deepEqual(first.focusCalls, []);
    env.doc.emit("keydown", keyEvent("Escape"));
    assert.equal(escaped, 0);
  });
});

test("deferred dialog focus does nothing when the dialog is disconnected before rAF", () => {
  withDialogEnv((env) => {
    const first = env.item();
    const cleanup = install(env, () => undefined, undefined, {
      deferInitialFocus: true,
    });
    env.root.isConnected = false;
    env.flushFrame();
    assert.equal(env.doc.activeElement, null);
    assert.deepEqual(first.focusCalls, []);
    cleanup();
  });
});

test("the hook declares the opt-in deferred options and reads them through a ref", () => {
  const source = readFileSync(
    new URL("../src/dialogFocus.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /deferInitialFocus\?: boolean/);
  assert.match(source, /focusOptions\?: FocusOptions/);
  assert.match(source, /optionsRef\.current/);
  // Options are inline objects: the effect must not depend on them.
  assert.match(source, /\[open, dialogRef, initialFocusSelector\]/);
  assert.match(source, /requestAnimationFrame\(\(\) => \{/);
  assert.match(source, /cancelAnimationFrame\(frame\)/);
  assert.match(source, /root\.isConnected/);
  assert.match(source, /aria-disabled/);
  assert.doesNotMatch(source, /if \(matches\[0\]\) \{\s*return matches\[0\];/);
  assert.match(source, /focusables\(\)\.find\(isDeferredUsable\) \?\? null/);
});
