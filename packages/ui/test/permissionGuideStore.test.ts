import assert from "node:assert/strict";
import test from "node:test";

import {
  PERMISSION_GUIDE_STORAGE_KEY,
  clearPermissionGuideState,
  createPermissionGuideStore,
  isPermissionSetupStageActive,
  readPermissionGuideState,
  writePermissionGuideCompleted,
  writePermissionGuidePending,
  type PermissionGuideStorage,
} from "../src/permissionGuideStore.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const calls = { get: 0, set: 0, remove: 0 };
  const storage: PermissionGuideStorage = {
    getItem(key) {
      calls.get += 1;
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key, value) {
      calls.set += 1;
      data.set(key, value);
    },
    removeItem(key) {
      calls.remove += 1;
      data.delete(key);
    },
  };
  return { storage, data, calls };
}

test("pending is written per address and read back", () => {
  const { storage, data } = memoryStorage();
  const store = createPermissionGuideStore(storage, () => 1000);
  assert.equal(store.read(), null);
  assert.deepEqual(store.writePending("addr-1", 123), {
    version: 1,
    address: "addr-1",
    state: "pending",
    updatedAt: 123,
  });
  assert.deepEqual(store.read(), {
    version: 1,
    address: "addr-1",
    state: "pending",
    updatedAt: 123,
  });
  assert.deepEqual(
    JSON.parse(data.get(PERMISSION_GUIDE_STORAGE_KEY)!),
    {
      version: 1,
      address: "addr-1",
      state: "pending",
      updatedAt: 123,
    },
  );
});

test("pending does not overwrite a completed marker for the same address", () => {
  const store = createPermissionGuideStore(memoryStorage().storage, () => 1000);
  store.writePending("addr-1", 100);
  store.writeCompleted("addr-1", 200);
  const afterComplete = store.read();
  assert.equal(afterComplete?.state, "completed");
  // A second onboarding completion for the same address keeps completed and
  // its original timestamp.
  store.writePending("addr-1", 300);
  assert.deepEqual(store.read(), afterComplete);
  // A different address gets its own pending marker.
  store.writePending("addr-2", 400);
  assert.deepEqual(store.read(), {
    version: 1,
    address: "addr-2",
    state: "pending",
    updatedAt: 400,
  });
});

test("completed preserves the pending timestamp for the same address", () => {
  let now = 1000;
  const store = createPermissionGuideStore(memoryStorage().storage, () => now);
  store.writePending("addr-1", 111);
  now = 2000;
  assert.deepEqual(store.writeCompleted("addr-1"), {
    version: 1,
    address: "addr-1",
    state: "completed",
    updatedAt: 111,
  });
  // A completed write without a same-address marker stamps the current clock.
  assert.deepEqual(store.writeCompleted("addr-2"), {
    version: 1,
    address: "addr-2",
    state: "completed",
    updatedAt: 2000,
  });
  // Blank addresses are refused without touching storage.
  assert.equal(store.writePending("   "), null);
  assert.equal(store.writeCompleted(""), null);
});

test("clear removes the key and suppresses stale storage after a failed remove", () => {
  const first = memoryStorage();
  const store = createPermissionGuideStore(first.storage, () => 10);
  store.writePending("addr-1");
  store.clear();
  assert.equal(first.data.has(PERMISSION_GUIDE_STORAGE_KEY), false);
  assert.equal(store.read(), null);

  const stale = memoryStorage();
  stale.storage.setItem(
    PERMISSION_GUIDE_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      address: "addr-1",
      state: "pending",
      updatedAt: 10,
    }),
  );
  const degraded = createPermissionGuideStore(
    {
      getItem: (key) => stale.storage.getItem(key),
      setItem: (key, value) => stale.storage.setItem(key, value),
      removeItem() {
        throw new Error("remove blocked");
      },
    },
    () => 10,
  );
  degraded.clear();
  // The key is still physically present, but the degraded store must not
  // resurrect it for this process.
  assert.ok(stale.data.has(PERMISSION_GUIDE_STORAGE_KEY));
  assert.equal(degraded.read(), null);
  // A later clear fallback uses setItem("") when removeItem is unavailable.
  const noRemove = new Map<string, string>();
  const setOnly: PermissionGuideStorage = {
    getItem: (key) => noRemove.get(key) ?? null,
    setItem: (key, value) => {
      noRemove.set(key, value);
    },
  };
  const store2 = createPermissionGuideStore(setOnly);
  store2.writePending("addr-1");
  store2.clear();
  assert.equal(noRemove.get(PERMISSION_GUIDE_STORAGE_KEY), "");
  assert.equal(store2.read(), null);
});

test("corruption and invalid fields read as absent and the next write repairs", () => {
  for (const raw of [
    "{",
    "null",
    "[]",
    JSON.stringify({ version: 2, address: "a", state: "pending", updatedAt: 1 }),
    JSON.stringify({ version: 1, address: "", state: "pending", updatedAt: 1 }),
    JSON.stringify({ version: 1, address: "   ", state: "pending", updatedAt: 1 }),
    JSON.stringify({ version: 1, address: "a", state: "other", updatedAt: 1 }),
    JSON.stringify({ version: 1, address: "a", state: "pending", updatedAt: "1" }),
    JSON.stringify({ version: 1, address: "a", state: "pending", updatedAt: null }),
    JSON.stringify({ version: 1, address: "a", state: "pending" }),
  ]) {
    const { storage, data } = memoryStorage({
      [PERMISSION_GUIDE_STORAGE_KEY]: raw,
    });
    const store = createPermissionGuideStore(storage, () => 55);
    assert.equal(store.read(), null, `invalid record stays absent: ${raw}`);
    store.writePending("addr-1");
    assert.deepEqual(JSON.parse(data.get(PERMISSION_GUIDE_STORAGE_KEY)!), {
      version: 1,
      address: "addr-1",
      state: "pending",
      updatedAt: 55,
    });
  }
});

test("healthy storage that is missing or corrupt does not fall back to process memory", () => {
  const { storage, data } = memoryStorage();
  const store = createPermissionGuideStore(storage, () => 10);
  store.writePending("addr-1", 10);
  assert.equal(store.read()?.state, "pending");

  data.delete(PERMISSION_GUIDE_STORAGE_KEY);
  assert.equal(store.read(), null);

  store.writePending("addr-1", 20);
  assert.ok(data.has(PERMISSION_GUIDE_STORAGE_KEY));
  data.set(PERMISSION_GUIDE_STORAGE_KEY, "{");
  assert.equal(store.read(), null);

  store.writeCompleted("addr-1", 30);
  assert.equal(store.read()?.state, "completed");
});

test("storage read and write failures degrade to an in-process marker", () => {
  const throwing: PermissionGuideStorage = {
    getItem() {
      throw new Error("read blocked");
    },
    setItem() {
      throw new Error("write blocked");
    },
    removeItem() {
      throw new Error("remove blocked");
    },
  };
  const store = createPermissionGuideStore(throwing, () => 7);
  assert.equal(store.read(), null);
  assert.deepEqual(store.writePending("addr-1"), {
    version: 1,
    address: "addr-1",
    state: "pending",
    updatedAt: 7,
  });
  assert.equal(store.read()?.state, "pending");
  store.writeCompleted("addr-1");
  assert.equal(store.read()?.state, "completed");
  store.clear();
  assert.equal(store.read(), null);

  // A null/throwing storage factory also degrades without throwing.
  const noStorage = createPermissionGuideStore(() => {
    throw new Error("storage unavailable");
  });
  assert.equal(noStorage.read(), null);
  assert.equal(noStorage.writePending("addr-2")?.state, "pending");
  assert.equal(noStorage.read()?.address, "addr-2");
});

test("default helpers and stage guard expose the shared store", () => {
  assert.equal(typeof readPermissionGuideState, "function");
  assert.equal(typeof writePermissionGuidePending, "function");
  assert.equal(typeof writePermissionGuideCompleted, "function");
  assert.equal(typeof clearPermissionGuideState, "function");
  assert.equal(isPermissionSetupStageActive("permissionSetupIdle"), false);
  assert.equal(isPermissionSetupStageActive("done"), false);
  for (const stage of ["probe1", "notify", "probe2", "networkGuide"] as const) {
    assert.equal(isPermissionSetupStageActive(stage), true, stage);
  }
});
