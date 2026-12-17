import assert from "node:assert/strict";
import test from "node:test";

import {
  VOICE_PLAYED_STORAGE_KEY,
  clearVoicePlayed,
  createVoicePlayedStore,
  isVoicePlayed,
  markVoicePlayed,
  type VoicePlayedStorage,
} from "../src/voicePlayed.ts";

function memoryStorage(): VoicePlayedStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

test("marks ids under the versioned local key and reads them back", () => {
  const storage = memoryStorage();
  const store = createVoicePlayedStore(storage);
  assert.equal(store.isVoicePlayed("msg-1"), false);
  store.markVoicePlayed("msg-1");
  assert.equal(store.isVoicePlayed("msg-1"), true);
  assert.equal(store.isVoicePlayed("msg-2"), false);
  assert.equal(VOICE_PLAYED_STORAGE_KEY, "keel.voicePlayed.v1");
  assert.equal(
    storage.data.get(VOICE_PLAYED_STORAGE_KEY),
    JSON.stringify(["msg-1"]),
  );
});

test("marking is idempotent and persists across store instances", () => {
  const storage = memoryStorage();
  const first = createVoicePlayedStore(storage);
  first.markVoicePlayed("a");
  first.markVoicePlayed("a");
  first.markVoicePlayed("b");
  assert.deepEqual(JSON.parse(storage.data.get(VOICE_PLAYED_STORAGE_KEY)!), [
    "a",
    "b",
  ]);
  const restarted = createVoicePlayedStore(storage);
  assert.equal(restarted.isVoicePlayed("a"), true);
  assert.equal(restarted.isVoicePlayed("b"), true);
  assert.equal(restarted.isVoicePlayed("c"), false);
});

test("clear removes the key when supported and persists empty otherwise", () => {
  const storage = memoryStorage();
  const store = createVoicePlayedStore(storage);
  store.markVoicePlayed("a");
  store.clearVoicePlayed();
  assert.equal(storage.data.has(VOICE_PLAYED_STORAGE_KEY), false);
  assert.equal(store.isVoicePlayed("a"), false);
  assert.equal(createVoicePlayedStore(storage).isVoicePlayed("a"), false);

  const data = new Map<string, string>();
  const noRemove: VoicePlayedStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
  const store2 = createVoicePlayedStore(noRemove);
  store2.markVoicePlayed("b");
  store2.clearVoicePlayed();
  assert.equal(data.get(VOICE_PLAYED_STORAGE_KEY), "[]");
  assert.equal(createVoicePlayedStore(noRemove).isVoicePlayed("b"), false);
});

test("corrupt or unexpected stored JSON is treated as an empty set", () => {
  for (const raw of [
    "{not json",
    "null",
    "{\"x\":true}",
    "42",
    "\"str\"",
    "[\"ok\", 3, null, \"\", {}]",
  ]) {
    const storage = memoryStorage();
    storage.data.set(VOICE_PLAYED_STORAGE_KEY, raw);
    const store = createVoicePlayedStore(storage);
    assert.equal(store.isVoicePlayed("ok"), raw.includes("\"ok\"") ? true : false);
    assert.equal(store.isVoicePlayed("missing"), false);
    // A later mark overwrites the bad value with a valid list.
    store.markVoicePlayed("fresh");
    assert.equal(store.isVoicePlayed("fresh"), true);
    const saved = JSON.parse(storage.data.get(VOICE_PLAYED_STORAGE_KEY)!);
    assert.ok(Array.isArray(saved));
    assert.ok(saved.includes("fresh"));
  }
});

test("storage exceptions never throw and keep an in-memory fallback", () => {
  const throwing: VoicePlayedStorage = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  const store = createVoicePlayedStore(throwing);
  assert.equal(store.isVoicePlayed("x"), false);
  store.markVoicePlayed("x");
  assert.equal(store.isVoicePlayed("x"), true);
  assert.doesNotThrow(() => store.clearVoicePlayed());
  assert.equal(store.isVoicePlayed("x"), false);
});

test("missing storage degrades to memory without throwing", () => {
  const store = createVoicePlayedStore(null);
  store.markVoicePlayed("m");
  assert.equal(store.isVoicePlayed("m"), true);
  store.clearVoicePlayed();
  assert.equal(store.isVoicePlayed("m"), false);
});

test("empty ids are ignored", () => {
  const storage = memoryStorage();
  const store = createVoicePlayedStore(storage);
  store.markVoicePlayed("");
  assert.equal(store.isVoicePlayed(""), false);
  assert.equal(storage.data.has(VOICE_PLAYED_STORAGE_KEY), false);
});

test("default helpers use globalThis.localStorage when available", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = memoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
  try {
    clearVoicePlayed();
    assert.equal(isVoicePlayed("default-1"), false);
    markVoicePlayed("default-1");
    assert.equal(isVoicePlayed("default-1"), true);
    assert.equal(
      storage.data.get(VOICE_PLAYED_STORAGE_KEY),
      JSON.stringify(["default-1"]),
    );
    clearVoicePlayed();
    assert.equal(isVoicePlayed("default-1"), false);
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, "localStorage", descriptor);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
});
