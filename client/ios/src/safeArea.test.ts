import assert from "node:assert/strict";
import test from "node:test";

import type { SafeAreaInsets } from "@keel/contracts";

import { createIosPlatform } from "./platform.ts";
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

test("the bottom inset is read from the shell's injected variable", () => {
  const properties: string[] = [];
  const insets = readSafeAreaInsets((property) => {
    properties.push(property);
    return "34px";
  });
  assert.deepEqual(properties, [SAFE_BOTTOM_PROPERTY]);
  // The one pin tying the JS constant to the shell's cross-language spelling.
  assert.equal(SAFE_BOTTOM_PROPERTY, "--keel-safe-bottom");
  // 34, not the old constant 0: the injected value really reaches the result.
  assert.equal(insets.bottom, 34);
});

test("a different injected value flows through unchanged", () => {
  assert.equal(readSafeAreaInsets(() => "47px").bottom, 47);
});

test("missing or malformed values fall back to zero", () => {
  for (const value of ["", "  ", "abc", "34", "px", "-20px", "1e3px"]) {
    assert.equal(parsePx(value), 0, JSON.stringify(value));
  }
  assert.equal(parsePx("34.5px"), 34.5);
  assert.deepEqual(readSafeAreaInsets(() => ""), {
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  });
});

test("the env() probe supplies only the top/right/left edges", () => {
  const padded = { top: "59px", right: "0px", left: "3.5px" };
  const insets = readSafeAreaInsets(
    () => "",
    (side) => padded[side],
  );
  assert.deepEqual(insets, { top: 59, right: 0, bottom: 0, left: 3.5 });
});

// Runs first among the DOM cases so the module's cached probe is created here
// and the declared-property list is complete.
test("the probe declares env() for the three edges bottom cannot use", () => {
  const { insets, calls } = withFakeDom(
    {
      rootValues: { [SAFE_BOTTOM_PROPERTY]: "41px" },
      paddingValues: {
        "padding-top": "59px",
        "padding-right": "0px",
        "padding-left": "0px",
      },
    },
    (calls) => ({ insets: liveSafeAreaInsets(), calls }),
  );
  assert.deepEqual(insets, { top: 59, right: 0, bottom: 41, left: 0 });
  assert.deepEqual(calls.declared, [
    ["padding-top", "env(safe-area-inset-top)"],
    ["padding-right", "env(safe-area-inset-right)"],
    ["padding-left", "env(safe-area-inset-left)"],
  ]);
  // Bottom must never come from env(): this shell resolves it to 0 for good.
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

test("the adapter reads the shell variable: 34px gives bottom 34", () => {
  const platform = createIosPlatform();
  const { insets, calls } = withFakeDom(
    { rootValues: { [SAFE_BOTTOM_PROPERTY]: "34px" } },
    (calls) => ({ insets: platform.getSafeAreaInsets(), calls }),
  );
  // The value must arrive through the adapter at the exact property name: a
  // misspelled name in production would read "" and land below.
  assert.equal(insets.bottom, 34);
  assert.ok(calls.read.includes(SAFE_BOTTOM_PROPERTY));
});

test("a misspelled variable name yields bottom 0", () => {
  const platform = createIosPlatform();
  const { insets, calls } = withFakeDom(
    { rootValues: { "--keel-safe-bottm": "34px" } },
    (calls) => ({ insets: platform.getSafeAreaInsets(), calls }),
  );
  assert.equal(insets.bottom, 0);
  // The read went to the real name, not to whatever the fake happened to hold.
  assert.ok(calls.read.includes(SAFE_BOTTOM_PROPERTY));
});

test("a missing --keel-safe-bottom falls back to 0 (downgrade)", () => {
  const platform = createIosPlatform();
  const insets = withFakeDom({}, () => platform.getSafeAreaInsets());
  // An old bundle or a non-iOS shell injects no variable; 0 is the previous
  // constant layout, a downgrade rather than an error.
  assert.deepEqual(insets, { top: 0, right: 0, bottom: 0, left: 0 });
});

test("the adapter re-reads insets when the shell injects a new bottom after resize", () => {
  const platform = createIosPlatform();
  const rootValues: Record<string, string> = {
    [SAFE_BOTTOM_PROPERTY]: "34px",
  };
  const paddingValues: Record<string, string> = {
    "padding-top": "47px",
    "padding-right": "0px",
    "padding-left": "0px",
  };
  const seen: SafeAreaInsets[] = [];
  withFakeDom({ rootValues, paddingValues }, (calls) => {
    const stop = platform.subscribeSafeAreaInsets((insets) => seen.push(insets));
    const observer = calls.observers[0];
    assert.ok(observer, "subscription installs a root style observer");
    assert.deepEqual(observer.options, {
      attributes: true,
      attributeFilter: ["style"],
    });
    assert.equal(seen.length, 0, "subscribe does not notify before an update");

    // The resize handler can read before the shell's delayed injection lands.
    assert.equal(platform.getSafeAreaInsets().bottom, 34);

    // Rotation injection lands late: update bottom and top together.
    rootValues[SAFE_BOTTOM_PROPERTY] = "21px";
    paddingValues["padding-top"] = "0px";
    observer.trigger();
    assert.deepEqual(seen, [{ top: 0, right: 0, bottom: 21, left: 0 }]);
    assert.deepEqual(platform.getSafeAreaInsets(), {
      top: 0,
      right: 0,
      bottom: 21,
      left: 0,
    });

    // Unrelated root style writes with the same insets are coalesced.
    observer.trigger();
    assert.equal(seen.length, 1);

    stop();
    assert.equal(observer.disconnected, true);
    rootValues[SAFE_BOTTOM_PROPERTY] = "34px";
    observer.trigger();
    assert.equal(seen.length, 1, "a stopped subscription stays silent");
  });
});

test("subscribeSafeAreaInsets is a safe no-op without a DOM observer", () => {
  const platform = createIosPlatform();
  let calls = 0;
  const stop = platform.subscribeSafeAreaInsets(() => {
    calls += 1;
  });
  stop();
  assert.equal(calls, 0);
});
