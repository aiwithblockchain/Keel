import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";

import {
  DEFAULT_THEME_PREFERENCE,
  SYSTEM_THEME_QUERY,
  THEME_STORAGE_KEY,
  applyTheme,
  forceDarkAppearance,
  initTheme,
  normalizeThemePreference,
  readThemePreference,
  resolveTheme,
  setThemePreference,
  subscribeThemeChange,
  writeThemePreference,
  type ThemeDocument,
  type ThemeEnvironment,
  type ThemeMediaQueryList,
  type ThemePreference,
  type ThemeStorage,
} from "../src/theme.ts";

function fakeDocument(): ThemeDocument & {
  documentElement: { dataset: { theme?: string; appearance?: string } };
} {
  return { documentElement: { dataset: {} } };
}

interface FakeStorage extends ThemeStorage {
  values: Map<string, string>;
  failGet: boolean;
  failSet: boolean;
}

function fakeStorage(initial: Record<string, string> = {}): FakeStorage {
  const storage: FakeStorage = {
    values: new Map(Object.entries(initial)),
    failGet: false,
    failSet: false,
    getItem(key) {
      if (storage.failGet) {
        throw new Error("storage unavailable");
      }
      return storage.values.get(key) ?? null;
    },
    setItem(key, value) {
      if (storage.failSet) {
        throw new Error("storage full");
      }
      storage.values.set(key, value);
    },
  };
  return storage;
}

interface FakeMedia extends ThemeMediaQueryList {
  matches: boolean;
  addCalls: number;
  removeCalls: number;
  emit(): void;
  listenerCount(): number;
}

function fakeMedia(matches: boolean): FakeMedia {
  const listeners = new Set<() => void>();
  const media: FakeMedia = {
    matches,
    addCalls: 0,
    removeCalls: 0,
    addEventListener(type, listener) {
      if (type === "change") {
        media.addCalls += 1;
        listeners.add(listener);
      }
    },
    removeEventListener(type, listener) {
      if (type === "change") {
        media.removeCalls += 1;
        listeners.delete(listener);
      }
    },
    emit() {
      for (const listener of [...listeners]) {
        listener();
      }
    },
    listenerCount: () => listeners.size,
  };
  return media;
}

function cleanup(t: TestContext): void {
  t.after(() => {
    initTheme({ storage: null, document: null, matchMedia: null });
  });
}

test("normalizeThemePreference accepts the three states and falls back to system", () => {
  assert.equal(normalizeThemePreference("system"), "system");
  assert.equal(normalizeThemePreference("light"), "light");
  assert.equal(normalizeThemePreference("dark"), "dark");
  assert.equal(DEFAULT_THEME_PREFERENCE, "system");
  for (const invalid of [
    null,
    undefined,
    "",
    "auto",
    "Light",
    "DARK",
    0,
    1,
    {},
    [],
  ]) {
    assert.equal(normalizeThemePreference(invalid), "system");
  }
});

test("resolveTheme follows system only for the system preference", () => {
  assert.equal(resolveTheme("system", true), "light");
  assert.equal(resolveTheme("system", false), "dark");
  assert.equal(resolveTheme("light", false), "light");
  assert.equal(resolveTheme("dark", true), "dark");
});

test("readThemePreference and writeThemePreference persist the normalized value", () => {
  assert.equal(THEME_STORAGE_KEY, "keel.theme.v1");
  const storage = fakeStorage();
  assert.equal(readThemePreference(storage), "system");

  assert.equal(writeThemePreference("dark", storage), "dark");
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "dark");
  assert.equal(readThemePreference(storage), "dark");

  assert.equal(writeThemePreference("light", storage), "light");
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "light");
  assert.equal(readThemePreference(storage), "light");

  assert.equal(
    writeThemePreference("neon" as unknown as ThemePreference, storage),
    "system",
  );
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "system");
});

test("invalid or missing storage values fall back to system", () => {
  assert.equal(readThemePreference(fakeStorage()), "system");
  assert.equal(
    readThemePreference(fakeStorage({ [THEME_STORAGE_KEY]: "sepia" })),
    "system",
  );
  assert.equal(
    readThemePreference(fakeStorage({ [THEME_STORAGE_KEY]: "" })),
    "system",
  );

  const throwingGet = fakeStorage({ [THEME_STORAGE_KEY]: "light" });
  throwingGet.failGet = true;
  assert.equal(readThemePreference(throwingGet), "system");

  const throwingSet = fakeStorage();
  throwingSet.failSet = true;
  assert.doesNotThrow(() => writeThemePreference("dark", throwingSet));

  assert.equal(readThemePreference(null), "system");
  assert.doesNotThrow(() => writeThemePreference("light", null));
});

test("applyTheme writes the effective theme onto documentElement.dataset", () => {
  const doc = fakeDocument();
  applyTheme(doc, "light");
  assert.equal(doc.documentElement.dataset.theme, "light");
  applyTheme(doc, "dark");
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.doesNotThrow(() => applyTheme(null, "light"));
  assert.doesNotThrow(() => applyTheme(undefined, "dark"));
});

test("system preference applies the current system theme and follows changes", (t) => {
  cleanup(t);
  const storage = fakeStorage({ [THEME_STORAGE_KEY]: "system" });
  const doc = fakeDocument();
  const media = fakeMedia(true);
  const queries: string[] = [];
  const env: ThemeEnvironment = {
    storage,
    document: doc,
    matchMedia(query) {
      queries.push(query);
      return media;
    },
  };

  initTheme(env);
  assert.deepEqual(queries, [SYSTEM_THEME_QUERY]);
  assert.equal(doc.documentElement.dataset.appearance, "on");
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(media.listenerCount(), 1);

  media.matches = false;
  media.emit();
  assert.equal(doc.documentElement.dataset.theme, "dark");

  media.matches = true;
  media.emit();
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "system");
});

test("manual light and dark preferences ignore system changes", (t) => {
  cleanup(t);
  for (const preference of ["light", "dark"] as const) {
    const storage = fakeStorage({ [THEME_STORAGE_KEY]: preference });
    const doc = fakeDocument();
    const media = fakeMedia(preference === "dark");
    let queries = 0;

    initTheme({
      storage,
      document: doc,
      matchMedia() {
        queries += 1;
        return media;
      },
    });

    assert.equal(doc.documentElement.dataset.theme, preference);
    assert.equal(queries, 0);
    assert.equal(media.listenerCount(), 0);
    assert.equal(media.addCalls, 0);

    media.matches = preference !== "dark";
    media.emit();
    assert.equal(doc.documentElement.dataset.theme, preference);
  }
});

test("setThemePreference persists, applies immediately and re-subscribes", (t) => {
  cleanup(t);
  const storage = fakeStorage();
  const doc = fakeDocument();
  const media = fakeMedia(true);
  let mediaCalls = 0;
  initTheme({
    storage,
    document: doc,
    matchMedia() {
      mediaCalls += 1;
      return media;
    },
  });
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(media.listenerCount(), 1);

  assert.equal(setThemePreference("dark"), "dark");
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "dark");
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(media.listenerCount(), 0);
  media.matches = true;
  media.emit();
  assert.equal(doc.documentElement.dataset.theme, "dark");

  assert.equal(setThemePreference("light"), "light");
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "light");
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(media.listenerCount(), 0);

  media.matches = false;
  assert.equal(setThemePreference("system"), "system");
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "system");
  assert.equal(mediaCalls, 2);
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(media.listenerCount(), 1);
  media.matches = true;
  media.emit();
  assert.equal(doc.documentElement.dataset.theme, "light");

  // Invalid preferences normalize to system and re-subscribe.
  assert.equal(
    setThemePreference("neon" as unknown as ThemePreference),
    "system",
  );
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "system");
  assert.equal(media.listenerCount(), 1);
});

test("setThemePreference can run without a prior init using injected dependencies", () => {
  const storage = fakeStorage();
  const doc = fakeDocument();
  const media = fakeMedia(false);
  const env: ThemeEnvironment = {
    storage,
    document: doc,
    matchMedia: () => media,
  };

  assert.equal(setThemePreference("light", env), "light");
  assert.equal(storage.values.get(THEME_STORAGE_KEY), "light");
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(media.listenerCount(), 0);

  assert.equal(setThemePreference("system", env), "system");
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(media.listenerCount(), 1);
  media.matches = true;
  media.emit();
  assert.equal(doc.documentElement.dataset.theme, "light");
  initTheme({ storage: null, document: null, matchMedia: null });
});

test("re-initializing detaches the previous system listener", (t) => {
  cleanup(t);
  const firstMedia = fakeMedia(true);
  const firstDoc = fakeDocument();
  initTheme({
    storage: fakeStorage({ [THEME_STORAGE_KEY]: "system" }),
    document: firstDoc,
    matchMedia: () => firstMedia,
  });
  assert.equal(firstMedia.listenerCount(), 1);
  assert.equal(firstDoc.documentElement.dataset.theme, "light");

  const secondMedia = fakeMedia(false);
  const secondDoc = fakeDocument();
  initTheme({
    storage: fakeStorage({ [THEME_STORAGE_KEY]: "system" }),
    document: secondDoc,
    matchMedia: () => secondMedia,
  });
  assert.equal(firstMedia.listenerCount(), 0);
  assert.equal(firstMedia.removeCalls, 1);
  assert.equal(secondMedia.listenerCount(), 1);
  assert.equal(secondDoc.documentElement.dataset.theme, "dark");

  firstMedia.matches = false;
  firstMedia.emit();
  assert.equal(firstDoc.documentElement.dataset.theme, "light");
  assert.equal(secondDoc.documentElement.dataset.theme, "dark");
});

test("initTheme falls back to system for invalid stored values and still follows the system", (t) => {
  cleanup(t);
  const storage = fakeStorage({ [THEME_STORAGE_KEY]: "bogus" });
  const doc = fakeDocument();
  const media = fakeMedia(true);
  initTheme({
    storage,
    document: doc,
    matchMedia: () => media,
  });
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(media.listenerCount(), 1);
  media.matches = false;
  media.emit();
  assert.equal(doc.documentElement.dataset.theme, "dark");
});

test("legacy media listeners are used and cleaned up when addEventListener is absent", (t) => {
  cleanup(t);
  const listeners = new Set<() => void>();
  let removed = 0;
  const media: ThemeMediaQueryList = {
    matches: true,
    addListener(listener) {
      listeners.add(listener);
    },
    removeListener(listener) {
      removed += 1;
      listeners.delete(listener);
    },
  };
  const doc = fakeDocument();
  initTheme({
    storage: fakeStorage({ [THEME_STORAGE_KEY]: "system" }),
    document: doc,
    matchMedia: () => media,
  });
  assert.equal(listeners.size, 1);
  media.matches = false;
  for (const listener of [...listeners]) {
    listener();
  }
  assert.equal(doc.documentElement.dataset.theme, "dark");

  setThemePreference("light");
  assert.equal(listeners.size, 0);
  assert.equal(removed, 1);
});

test("theme functions stay safe without window, document or storage", () => {
  assert.doesNotThrow(() =>
    initTheme({ storage: null, document: null, matchMedia: null }),
  );
  assert.doesNotThrow(() =>
    setThemePreference("dark", {
      storage: null,
      document: null,
      matchMedia: null,
    }),
  );
  assert.doesNotThrow(() => initTheme());
  // Leave the module with no system listener after the Node-only run.
  initTheme({ storage: null, document: null, matchMedia: null });
});

test("theme changes notify subscribers and one listener failure does not block others", (t) => {
  cleanup(t);
  const calls: string[] = [];
  const offFirst = subscribeThemeChange(() => calls.push("first"));
  const offBad = subscribeThemeChange(() => {
    calls.push("bad");
    throw new Error("listener failed");
  });
  const offLast = subscribeThemeChange(() => calls.push("last"));
  const offAll = () => {
    offFirst();
    offBad();
    offLast();
  };
  t.after(offAll);

  applyTheme(fakeDocument(), "light");
  assert.deepEqual(calls, ["first", "bad", "last"]);

  calls.length = 0;
  const doc = fakeDocument();
  const storage = fakeStorage({ [THEME_STORAGE_KEY]: "system" });
  const media = fakeMedia(false);
  initTheme({
    storage,
    document: doc,
    matchMedia: () => media,
  });
  assert.deepEqual(calls, ["first", "bad", "last"]);
  assert.equal(doc.documentElement.dataset.theme, "dark");

  calls.length = 0;
  setThemePreference("light");
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.deepEqual(calls, ["first", "bad", "last"]);

  calls.length = 0;
  setThemePreference("system");
  assert.equal(doc.documentElement.dataset.theme, "dark");
  media.matches = true;
  media.emit();
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(calls.length, 6);

  calls.length = 0;
  forceDarkAppearance({
    document: doc,
    storage: null,
    matchMedia: () => media,
  });
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.deepEqual(calls, ["first", "bad", "last"]);

  calls.length = 0;
  offAll();
  applyTheme(fakeDocument(), "light");
  assert.deepEqual(calls, []);
});

test("the defensive appearance-off branch gates initTheme and forces dark on system-light hosts", () => {
  // Appearance is enabled (C4); flipping the switch off remains a defensive
  // path and must still pin data-theme=dark so the CSS prefers-color-scheme
  // fallback never mixes light tokens into the dark UI.
  const doc = fakeDocument();
  doc.documentElement.dataset.appearance = "on";
  let mediaCalls = 0;
  forceDarkAppearance({
    document: doc,
    storage: null,
    matchMedia: () => {
      mediaCalls += 1;
      return { matches: true };
    },
  });
  assert.equal(doc.documentElement.dataset.appearance, undefined);
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(mediaCalls, 0, "forced dark must not consult system appearance");

  const keelApp = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    keelApp,
    /import \{ APPEARANCE_SETTING_ENABLED \} from "\.\/settingsSections\.ts";/,
  );
  assert.equal(
    (keelApp.match(/\binitTheme\(\)/g) ?? []).length,
    1,
    "startup initTheme must have exactly one call site",
  );
  assert.match(
    keelApp,
    /if \(APPEARANCE_SETTING_ENABLED && typeof window !== "undefined"\) \{\s*initTheme\(\);\s*\}/,
  );
  assert.match(
    keelApp,
    /else if \(typeof window !== "undefined"\) \{\s*forceDarkAppearance\(\);\s*\}/,
  );
});
