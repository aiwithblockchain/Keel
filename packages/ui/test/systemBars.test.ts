import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { SystemBarStyle } from "@keel/contracts";

import {
  SYSTEM_BARS_SURFACES,
  createSystemBarsController,
  resolveSystemBarStyle,
} from "../src/systemBars.ts";
import {
  THEME_STORAGE_KEY,
  forceDarkAppearance,
  initTheme,
  setThemePreference,
  type ThemeDocument,
  type ThemeMediaQueryList,
  type ThemeStorage,
} from "../src/theme.ts";

function fakeDocument(theme?: string): ThemeDocument & {
  documentElement: { dataset: { theme?: string; appearance?: string } };
} {
  const dataset: { theme?: string; appearance?: string } = {};
  if (theme !== undefined) {
    dataset.theme = theme;
  }
  return { documentElement: { dataset } };
}

function fakeStorage(initial: Record<string, string> = {}): ThemeStorage {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

function fakeMedia(matches: boolean): ThemeMediaQueryList & {
  matches: boolean;
  emit(): void;
} {
  const listeners = new Set<() => void>();
  return {
    matches,
    addEventListener(type, listener) {
      if (type === "change") {
        listeners.add(listener);
      }
    },
    removeEventListener(type, listener) {
      if (type === "change") {
        listeners.delete(listener);
      }
    },
    emit() {
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

function spyPlatform() {
  const calls: SystemBarStyle[] = [];
  return {
    calls,
    platform: {
      setSystemBars(style: SystemBarStyle) {
        calls.push({ dark: style.dark });
      },
    },
  };
}

function manualTheme(doc: ThemeDocument & {
  documentElement: { dataset: { theme?: string } };
}) {
  const listeners = new Set<() => void>();
  return {
    subscribeTheme(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(theme?: string) {
      if (theme === undefined) {
        delete doc.documentElement.dataset.theme;
      } else {
        doc.documentElement.dataset.theme = theme;
      }
      for (const listener of [...listeners]) {
        listener();
      }
    },
    listenerCount: () => listeners.size,
  };
}

test("normal UI follows the effective theme", () => {
  assert.deepEqual(resolveSystemBarStyle("dark", []), { dark: true });
  assert.deepEqual(resolveSystemBarStyle("light", []), { dark: false });
  assert.deepEqual(resolveSystemBarStyle(undefined, []), { dark: true });
  assert.deepEqual(resolveSystemBarStyle("unknown", []), { dark: true });
});

test("scanner and viewer fixed dark surfaces win over a light theme", () => {
  const layers = [
    SYSTEM_BARS_SURFACES.scan,
    SYSTEM_BARS_SURFACES.viewer,
  ];
  assert.deepEqual(resolveSystemBarStyle("light", [layers[0]]), { dark: true });
  assert.deepEqual(resolveSystemBarStyle("light", [layers[1]]), { dark: true });
  assert.deepEqual(resolveSystemBarStyle("light", layers), { dark: true });
  assert.deepEqual(resolveSystemBarStyle("dark", layers), { dark: true });
});

test("the defensive lock layer follows the theme above fixed dark surfaces", () => {
  const lock = SYSTEM_BARS_SURFACES.lock;
  const viewer = SYSTEM_BARS_SURFACES.viewer;
  const scan = SYSTEM_BARS_SURFACES.scan;

  // Defensive model: lock (120) outranks viewer (60) / scan (32), follows theme.
  assert.deepEqual(resolveSystemBarStyle("light", [lock, viewer, scan]), {
    dark: false,
  });
  // Removing the lock restores the fixed dark surface underneath.
  assert.deepEqual(resolveSystemBarStyle("light", [viewer, scan]), {
    dark: true,
  });
  // Dark theme keeps dark bars regardless of the top layer.
  assert.deepEqual(resolveSystemBarStyle("dark", [lock, viewer, scan]), {
    dark: true,
  });
  // Scan alone is still a fixed dark surface on light.
  assert.deepEqual(resolveSystemBarStyle("light", [lock, scan]), {
    dark: false,
  });
  assert.deepEqual(resolveSystemBarStyle("light", [scan]), { dark: true });
});

test("controller performs one initial sync and dedupes unchanged styles", () => {
  const doc = fakeDocument("dark");
  const theme = manualTheme(doc);
  const spy = spyPlatform();
  const controller = createSystemBarsController({
    platform: spy.platform,
    document: doc,
    subscribeTheme: theme.subscribeTheme,
  });

  const detach = controller.start();
  assert.deepEqual(spy.calls, [{ dark: true }]);
  assert.equal(theme.listenerCount(), 1);

  controller.sync();
  controller.sync();
  assert.deepEqual(spy.calls, [{ dark: true }], "unchanged style is not re-sent");
  detach();
  assert.equal(theme.listenerCount(), 0);
});

test("controller enters and exits viewer and scan fixed surfaces", () => {
  const doc = fakeDocument("light");
  const theme = manualTheme(doc);
  const spy = spyPlatform();
  const controller = createSystemBarsController({
    platform: spy.platform,
    document: doc,
    subscribeTheme: theme.subscribeTheme,
  });
  const detach = controller.start();
  assert.deepEqual(spy.calls, [{ dark: false }]);

  const leaveViewer = controller.register(SYSTEM_BARS_SURFACES.viewer);
  assert.deepEqual(spy.calls.at(-1), { dark: true });

  // Scan is below the active viewer: the computed style does not change.
  const leaveScan = controller.register(SYSTEM_BARS_SURFACES.scan);
  assert.equal(spy.calls.length, 2);
  assert.deepEqual(controller.current(), { dark: true });

  // Removing the viewer still leaves the fixed dark scan surface active.
  leaveViewer();
  assert.equal(spy.calls.length, 2);
  assert.deepEqual(controller.current(), { dark: true });

  leaveScan();
  assert.deepEqual(spy.calls, [{ dark: false }, { dark: true }, { dark: false }]);
  detach();
});

test("lock overlay reports the theme over fixed surfaces and restores on removal", () => {
  const doc = fakeDocument("light");
  const theme = manualTheme(doc);
  const spy = spyPlatform();
  const controller = createSystemBarsController({
    platform: spy.platform,
    document: doc,
    subscribeTheme: theme.subscribeTheme,
  });
  const detach = controller.start();

  const leaveViewer = controller.register(SYSTEM_BARS_SURFACES.viewer);
  assert.deepEqual(spy.calls.at(-1), { dark: true });

  const leaveScan = controller.register(SYSTEM_BARS_SURFACES.scan);
  const leaveLock = controller.register(SYSTEM_BARS_SURFACES.lock);
  assert.deepEqual(spy.calls.at(-1), { dark: false });

  // The lock follows a theme change while it sits above the fixed surfaces.
  theme.set("dark");
  assert.deepEqual(spy.calls.at(-1), { dark: true });
  theme.set("light");
  assert.deepEqual(spy.calls.at(-1), { dark: false });

  // Closing the lock restores the still-active viewer + scan fixed surface.
  leaveLock();
  assert.deepEqual(spy.calls.at(-1), { dark: true });

  leaveScan();
  assert.deepEqual(spy.calls.at(-1), { dark: true });
  leaveViewer();
  assert.deepEqual(spy.calls.at(-1), { dark: false });
  detach();
});

test("controller reacts to theme changes via the real theme module", (t) => {
  const storage = fakeStorage();
  const doc = fakeDocument();
  const media = fakeMedia(false);
  initTheme({ storage, document: doc, matchMedia: () => media });

  const spy = spyPlatform();
  const controller = createSystemBarsController({
    platform: spy.platform,
    document: doc,
  });
  const detach = controller.start();
  t.after(() => {
    detach();
    initTheme({ storage: null, document: null, matchMedia: null });
  });

  assert.deepEqual(spy.calls, [{ dark: true }]);

  setThemePreference("light");
  assert.deepEqual(spy.calls.at(-1), { dark: false });

  const leaveViewer = controller.register(SYSTEM_BARS_SURFACES.viewer);
  assert.deepEqual(spy.calls.at(-1), { dark: true });
  const before = spy.calls.length;

  // Theme changes under a fixed dark surface stay dark: no duplicate call.
  setThemePreference("dark");
  setThemePreference("system");
  media.matches = true;
  media.emit();
  assert.equal(spy.calls.length, before);

  leaveViewer();
  assert.deepEqual(spy.calls.at(-1), { dark: false });

  forceDarkAppearance({ document: doc, storage: null, matchMedia: null });
  assert.deepEqual(spy.calls.at(-1), { dark: true });

  assert.equal(storage.getItem(THEME_STORAGE_KEY), "system");
});

test("a missing or throwing setSystemBars is a silent no-op", () => {
  const doc = fakeDocument("light");
  const theme = manualTheme(doc);
  const missing = createSystemBarsController({
    platform: {},
    document: doc,
    subscribeTheme: theme.subscribeTheme,
  });
  assert.doesNotThrow(() => {
    const detach = missing.start();
    const leave = missing.register(SYSTEM_BARS_SURFACES.viewer);
    leave();
    detach();
  });

  const calls: SystemBarStyle[] = [];
  const throwing = createSystemBarsController({
    platform: {
      setSystemBars(style: SystemBarStyle) {
        calls.push({ dark: style.dark });
        throw new Error("native chrome unavailable");
      },
    },
    document: doc,
    subscribeTheme: theme.subscribeTheme,
  });
  assert.doesNotThrow(() => {
    const detach = throwing.start();
    const leave = throwing.register(SYSTEM_BARS_SURFACES.viewer);
    leave();
    detach();
  });
  assert.deepEqual(calls, [{ dark: false }, { dark: true }, { dark: false }]);
});

test("UI surfaces and KeelApp wire the provider and registrations", () => {
  const source = (name: string) =>
    readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

  const provider = source("SystemBarsProvider.tsx");
  assert.match(provider, /createSystemBarsController/);
  assert.match(provider, /useLayoutEffect\(\(\) => controller\.start\(\), \[controller\]\)/);
  assert.match(provider, /useLayoutEffect\(\(\) => \{/);
  assert.doesNotMatch(provider, /\buseEffect\b/);
  assert.match(provider, /useSystemBarsSurface/);
  assert.match(provider, /SYSTEM_BARS_SURFACES\[name\]/);
  assert.match(provider, /controller\.register\(surface\)/);

  const keelApp = source("KeelApp.tsx");
  assert.match(
    keelApp,
    /import \{ SystemBarsProvider \} from "\.\/SystemBarsProvider\.tsx";/,
  );
  assert.ok(
    (keelApp.match(/<SystemBarsProvider>/g) ?? []).length >= 3,
    "every KeelApp return path is wrapped by the provider",
  );

  const lock = source("LockScreen.tsx");
  const scan = source("ScanOverlay.tsx");
  const viewer = source("MediaViewer.tsx");
  const sessionEnded = source("SessionEndedScreen.tsx");
  assert.match(lock, /useSystemBarsSurface\("lock"\)/);
  assert.match(sessionEnded, /useSystemBarsSurface\("lock"\)/);
  assert.match(scan, /useSystemBarsSurface\("scan"\)/);
  assert.match(viewer, /useSystemBarsSurface\("viewer"\)/);
  for (const [name, text, call] of [
    ["LockScreen.tsx", lock, 'useSystemBarsSurface("lock")'],
    ["SessionEndedScreen.tsx", sessionEnded, 'useSystemBarsSurface("lock")'],
    ["ScanOverlay.tsx", scan, 'useSystemBarsSurface("scan")'],
    ["MediaViewer.tsx", viewer, 'useSystemBarsSurface("viewer")'],
  ] as const) {
    const callIndex = text.indexOf(call);
    const returnIndex = text.indexOf("return (");
    assert.ok(
      callIndex >= 0 && callIndex < returnIndex,
      `${name} registers its surface unconditionally before render`,
    );
  }

  // Viewer/scan layers mirror CSS z-index; the lock branch is a mutually
  // exclusive page branch and its 120 is defensive (same as .lock-block).
  const styles = source("styles.css");
  assert.match(styles, /\.viewer \{[\s\S]*?z-index:\s*60;/);
  assert.match(styles, /\.scan-screen \{[\s\S]*?z-index:\s*32;/);
  assert.match(styles, /\.lock-block \{[\s\S]*?z-index:\s*120;/);
  assert.equal(SYSTEM_BARS_SURFACES.viewer.layer, 60);
  assert.equal(SYSTEM_BARS_SURFACES.scan.layer, 32);
  assert.equal(SYSTEM_BARS_SURFACES.lock.kind, "theme");
  assert.match(
    keelApp,
    /const scanVisible = scanOpen && !locked && vault === "unlocked";/,
    "scan cannot be visible while locked",
  );
  assert.match(
    keelApp,
    /\{deleteGateBlocking \? \(\s*<AccountDeletionGate[\s\S]*?\) : vault === "uninitialized" \? \(\s*<Onboarding[\s\S]*?\) : sessionInvalidated && sessionInvalidation \? \(\s*<SessionEndedScreen[\s\S]*?\) : locked \? \(\s*<LockScreen[\s\S]*?\) : termsStale[\s\S]*?<AppTabs/,
    "root priority is deletion gate > onboarding > invalidated gate > lock > terms/AppTabs",
  );
});
