import assert from "node:assert/strict";
import test from "node:test";

import type { SafeAreaInsets } from "@keel/contracts";

import { createAndroidPlatform } from "./platform.ts";
import {
  liveSafeAreaInsets,
  parsePx,
  readSafeAreaInsets,
  SAFE_BOTTOM_PROPERTY,
} from "./safeArea.ts";

interface FakeDom {
  rootValues?: Record<string, string>;
  paddingValues?: Record<string, string>;
}

interface FakeObserver {
  target: unknown;
  options: MutationObserverInit | undefined;
  disconnected: boolean;
  trigger(): void;
}

interface FakeCalls {
  declared: [string, string][];
  read: string[];
  observers: FakeObserver[];
}

/**
 * Minimal DOM stub for the node run. Properties dispatch by their exact name,
 * so a misspelled variable reads "" instead of passing for the right one.
 * Globals are restored even when the assertion throws.
 */
function withFakeDom<T>(dom: FakeDom, run: (calls: FakeCalls) => T): T {
  const observers: FakeObserver[] = [];
  const calls: FakeCalls = { declared: [], read: [], observers };
  class FakeMutationObserver implements FakeObserver {
    target: unknown = null;
    options: MutationObserverInit | undefined;
    disconnected = false;
    handler: MutationCallback;
    constructor(handler: MutationCallback) {
      this.handler = handler;
      observers.push(this);
    }
    observe(target: unknown, options?: MutationObserverInit) {
      this.target = target;
      this.options = options;
    }
    disconnect() {
      this.disconnected = true;
    }
    takeRecords(): MutationRecord[] {
      return [];
    }
    trigger() {
      if (!this.disconnected) {
        this.handler([], this as unknown as MutationObserver);
      }
    }
  }
  const node = {
    style: {
      setProperty(name: string, value: string) {
        calls.declared.push([name, value]);
      },
    },
    setAttribute() {},
    isConnected: true,
  };
  const documentElement = {};
  const doc = {
    body: { appendChild() {} },
    documentElement,
    createElement: () => node,
  };
  const computed = (element: unknown) => ({
    getPropertyValue(property: string): string {
      calls.read.push(property);
      const table =
        element === documentElement
          ? (dom.rootValues ?? {})
          : (dom.paddingValues ?? {});
      return table[property] ?? "";
    },
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const savedDocument = globals.document;
  const savedComputed = globals.getComputedStyle;
  const savedObserver = globals.MutationObserver;
  try {
    globals.document = doc;
    globals.getComputedStyle = computed;
    globals.MutationObserver = FakeMutationObserver;
    return run(calls);
  } finally {
    globals.document = savedDocument;
    globals.getComputedStyle = savedComputed;
    globals.MutationObserver = savedObserver;
  }
}

const idleEvents = {
  listen<T>(_event: string, _handler: (event: { payload: T }) => void) {
    return Promise.resolve(() => undefined);
  },
};

test("the bottom inset is read from the Android effective-nav variable", () => {
  const properties: string[] = [];
  const insets = readSafeAreaInsets((property) => {
    properties.push(property);
    return "32px";
  });
  assert.deepEqual(properties, [SAFE_BOTTOM_PROPERTY]);
  // The one pin tying the JS constant to the cross-language variable the
  // shell and shared viewport sync publish.
  assert.equal(SAFE_BOTTOM_PROPERTY, "--keel-nav-safe-bottom");
  // 32, not the old constant 0: the published effective strip really reaches
  // the result.
  assert.equal(insets.bottom, 32);
});

test("three-button and gesture published values flow through unchanged", () => {
  // Three-button: the shell pads the navigation bar away and publishes 0.
  assert.equal(readSafeAreaInsets(() => "0px").bottom, 0);
  // Gesture: the page still reserves the remaining gesture strip.
  assert.equal(readSafeAreaInsets(() => "32px").bottom, 32);
});

test("missing or malformed values fall back to zero", () => {
  for (const value of ["", "  ", "abc", "32", "px", "-20px", "1e3px"]) {
    assert.equal(parsePx(value), 0, JSON.stringify(value));
  }
  assert.equal(parsePx("32.5px"), 32.5);
  assert.deepEqual(readSafeAreaInsets(() => ""), {
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  });
});

test("the env() probe supplies only the top/right/left edges", () => {
  const padded = { top: "24px", right: "0px", left: "0px" };
  const insets = readSafeAreaInsets(
    () => "",
    (side) => padded[side],
  );
  assert.deepEqual(insets, { top: 24, right: 0, bottom: 0, left: 0 });
});

// Runs first among the DOM cases so the module's cached probe is created here
// and the declared-property list is complete.
test("the probe declares env() for the three edges bottom cannot use", () => {
  const { insets, calls } = withFakeDom(
    {
      rootValues: { [SAFE_BOTTOM_PROPERTY]: "32px" },
      paddingValues: {
        "padding-top": "24px",
        "padding-right": "0px",
        "padding-left": "0px",
      },
    },
    (calls) => ({ insets: liveSafeAreaInsets(), calls }),
  );
  assert.deepEqual(insets, { top: 24, right: 0, bottom: 32, left: 0 });
  assert.deepEqual(calls.declared, [
    ["padding-top", "env(safe-area-inset-top)"],
    ["padding-right", "env(safe-area-inset-right)"],
    ["padding-left", "env(safe-area-inset-left)"],
  ]);
  // Bottom must never come from env(): Android WebView can report a non-zero
  // env() even after the shell has consumed the bar.
  assert.ok(!calls.declared.some(([name]) => name === "padding-bottom"));
  assert.ok(!calls.read.includes("padding-bottom"));
  assert.ok(calls.read.includes(SAFE_BOTTOM_PROPERTY));
});

test("no DOM means all zeros instead of a throw", () => {
  assert.deepEqual(liveSafeAreaInsets(), {
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  });
});

test("the adapter reads the live shell values instead of constant zero", () => {
  const platform = createAndroidPlatform(idleEvents);
  const { insets, calls } = withFakeDom(
    {
      rootValues: { [SAFE_BOTTOM_PROPERTY]: "32px" },
      paddingValues: { "padding-top": "24px" },
    },
    (calls) => ({ insets: platform.getSafeAreaInsets(), calls }),
  );
  assert.deepEqual(insets, { top: 24, right: 0, bottom: 32, left: 0 });
  assert.ok(calls.read.includes(SAFE_BOTTOM_PROPERTY));
});

test("a misspelled variable name yields bottom 0", () => {
  const platform = createAndroidPlatform(idleEvents);
  const { insets, calls } = withFakeDom(
    {
      rootValues: { "--keel-nav-safe-bottm": "32px" },
      paddingValues: { "padding-top": "24px" },
    },
    (calls) => ({ insets: platform.getSafeAreaInsets(), calls }),
  );
  assert.equal(insets.bottom, 0);
  assert.ok(calls.read.includes(SAFE_BOTTOM_PROPERTY));
});

test("missing published variables fall back to 0 (downgrade)", () => {
  const platform = createAndroidPlatform(idleEvents);
  const insets = withFakeDom({}, () => platform.getSafeAreaInsets());
  assert.deepEqual(insets, { top: 0, right: 0, bottom: 0, left: 0 });
});

test("subscribeSafeAreaInsets notifies on root style changes and dedupes", () => {
  const dom: FakeDom = {
    rootValues: { [SAFE_BOTTOM_PROPERTY]: "0px" },
    paddingValues: {
      "padding-top": "24px",
      "padding-right": "0px",
      "padding-left": "0px",
    },
  };
  withFakeDom(dom, (calls) => {
    const platform = createAndroidPlatform(idleEvents);
    const seen: SafeAreaInsets[] = [];
    const unsubscribe = platform.subscribeSafeAreaInsets((insets) => {
      seen.push(insets);
    });
    assert.equal(calls.observers.length, 1);
    const observer = calls.observers[0];
    assert.deepEqual(observer.options, {
      attributes: true,
      attributeFilter: ["style"],
    });

    observer.trigger();
    assert.deepEqual(seen, [{ top: 24, right: 0, bottom: 0, left: 0 }]);

    // The same values do not re-notify.
    observer.trigger();
    assert.equal(seen.length, 1);

    // A navigation-mode or rotation update on the root notifies a fresh set.
    dom.rootValues = { [SAFE_BOTTOM_PROPERTY]: "32px" };
    observer.trigger();
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1], { top: 24, right: 0, bottom: 32, left: 0 });

    unsubscribe();
    assert.equal(observer.disconnected, true);
    dom.rootValues = { [SAFE_BOTTOM_PROPERTY]: "48px" };
    observer.trigger();
    assert.equal(seen.length, 2);
  });
});

test("subscribeSafeAreaInsets is a no-op without a DOM observer", () => {
  const unsubscribe = subscribeWithoutObserver();
  assert.equal(typeof unsubscribe, "function");
  assert.doesNotThrow(() => unsubscribe());
});

function subscribeWithoutObserver(): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const savedDocument = globals.document;
  const savedObserver = globals.MutationObserver;
  try {
    delete globals.document;
    delete globals.MutationObserver;
    return createAndroidPlatform(idleEvents).subscribeSafeAreaInsets(() => {});
  } finally {
    globals.document = savedDocument;
    globals.MutationObserver = savedObserver;
  }
}
