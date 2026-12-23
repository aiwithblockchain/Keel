import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

process.env.KEEL_SERIAL = process.env.KEEL_SERIAL || "test";
const { parseSecureWindowDump, PKG } = await import("./lib.mjs");

const appWindow = (flags) =>
  `  Window #1 Window{abc ${PKG}/${PKG}.MainActivity}\n${flags}\n`;

test("parseSecureWindowDump reads API 36 standalone SECURE token", () => {
  const result = parseSecureWindowDump(appWindow("    SECURE"));
  assert.equal(result.secure, true);
  assert.match(result.windowLine, /Window #1/);
});

test("parseSecureWindowDump keeps FLAG_SECURE and hex flags", () => {
  assert.equal(parseSecureWindowDump(appWindow("    FLAG_SECURE")).secure, true);
  assert.equal(parseSecureWindowDump(appWindow("    flags=0x2000")).secure, true);
  assert.equal(parseSecureWindowDump(appWindow("    fl=81812180")).secure, true);
  assert.equal(parseSecureWindowDump(appWindow("    flags=0x1000")).secure, false);
});

test("parseSecureWindowDump does not treat INSECURE as SECURE", () => {
  assert.equal(parseSecureWindowDump(appWindow("    INSECURE")).secure, false);
  assert.equal(parseSecureWindowDump(appWindow("    windowType=INSECURE")).secure, false);
});

test("parseSecureWindowDump ignores other packages", () => {
  const other =
    "  Window #1 Window{abc com.example.other/com.example.other.MainActivity}\n" +
    "    SECURE\n";
  assert.deepEqual(parseSecureWindowDump(other), { secure: false, windowLine: "" });
  assert.equal(parseSecureWindowDump(other, "com.example.other").secure, true);
});

test("parseSecureWindowDump scopes flags to the app window", () => {
  const otherFirst =
    "  Window #1 Window{abc com.example.other/com.example.other.MainActivity}\n" +
    "    SECURE\n" +
    appWindow("    INSECURE");
  assert.equal(parseSecureWindowDump(otherFirst).secure, false);

  const appFirst =
    appWindow("    SECURE") +
    "  Window #2 Window{abc com.example.other/com.example.other.MainActivity}\n" +
    "    INSECURE\n";
  assert.equal(parseSecureWindowDump(appFirst).secure, true);
});

const coreSource = readFileSync(
  new URL("../../src-tauri/src/core.rs", import.meta.url),
  "utf8",
);
const scriptMatch = coreSource.match(
  /const WEBVIEW_CLEAR_SCRIPT: &str = r#"([\s\S]*?)"#;/,
);
assert.ok(scriptMatch, "WEBVIEW_CLEAR_SCRIPT raw string must be present in core.rs");
const clearScript = scriptMatch[1];

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    map,
  };
}

function fakeIndexedDB(names = []) {
  const set = new Set(names);
  return {
    set,
    databases: async () => [...set].map((name) => ({ name })),
    deleteDatabase: (name) => {
      const request = {};
      queueMicrotask(() => {
        if (set.delete(name)) request.onsuccess?.();
        else request.onerror?.();
      });
      return request;
    },
  };
}

function fakeCaches(keys = [], deleteResult = true) {
  const set = new Set(keys);
  return {
    set,
    keys: async () => [...set],
    delete: async (key) => {
      if (!deleteResult) return false;
      return set.delete(key);
    },
  };
}

async function runClearScript({
  local = { a: "1" },
  session = { b: "2" },
  idb = fakeIndexedDB(["db-1"]),
  cache = fakeCaches(["cache-1"]),
  clearThrows = false,
} = {}) {
  const localStore = fakeStorage(local);
  const sessionStore = fakeStorage(session);
  if (clearThrows) {
    localStore.clear = () => {
      throw new Error("storage blocked");
    };
  }
  const sandbox = {
    localStorage: localStore,
    sessionStorage: sessionStore,
    indexedDB: idb,
    caches: cache,
    window: { indexedDB: idb, caches: cache },
  };
  const returned = vm.runInNewContext(clearScript, sandbox);
  assert.equal(returned, true);
  assert.equal(sandbox.window.__keelWebviewErase, 0);
  for (let i = 0; i < 200 && sandbox.window.__keelWebviewErase === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return {
    state: sandbox.window.__keelWebviewErase,
    localStore,
    sessionStore,
    idb,
    cache,
  };
}

test("clear_webview_script clears storage, IndexedDB and CacheStorage", async () => {
  const result = await runClearScript();
  assert.equal(result.state, 1);
  assert.equal(result.localStore.length, 0);
  assert.equal(result.sessionStore.length, 0);
  assert.equal(result.idb.set.size, 0);
  assert.equal(result.cache.set.size, 0);
});

test("clear_webview_script reports failure when storage clear throws", async () => {
  const result = await runClearScript({ clearThrows: true });
  assert.equal(result.state, 2);
});

test("clear_webview_script reports failure when IndexedDB delete is blocked", async () => {
  const idb = {
    set: new Set(["db-1"]),
    databases: async () => [{ name: "db-1" }],
    deleteDatabase: () => {
      const request = {};
      queueMicrotask(() => request.onblocked?.());
      return request;
    },
  };
  const result = await runClearScript({ idb });
  assert.equal(result.state, 2);
  assert.equal(result.idb.set.size, 1);
});

test("clear_webview_script reports failure when CacheStorage delete returns false", async () => {
  const result = await runClearScript({ cache: fakeCaches(["cache-1"], false) });
  assert.equal(result.state, 2);
  assert.equal(result.cache.set.size, 1);
});
