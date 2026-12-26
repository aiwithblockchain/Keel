import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type {
  Settings,
  SettingsUpdateRequest,
} from "@keel/contracts";

import { createGateRevealController } from "../src/delayedDecrypt/gateController.ts";
import {
  bindDelayedDecryptLifecycle,
  clearAllOnWipe,
  clearPeerOnBlock,
  clearPeerOnLocalDelete,
  reconcilePeerCache,
} from "../src/delayedDecrypt/lifecycle.ts";
import { PlaintextCache } from "../src/delayedDecrypt/plaintextCache.ts";
import { createRevealClient } from "../src/delayedDecrypt/revealClient.ts";
import {
  bindAutoDecryptSetting,
  createAutoDecryptSetting,
  resetAutoDecryptSettingForTests,
} from "../src/delayedDecrypt/setting.ts";
import type { RevealedBody, EnvelopeMeta } from "../src/delayedDecrypt/types.ts";
import {
  envelopeMetaFromMessage,
  resolveMessageVisibility,
} from "../src/delayedDecrypt/visibility.ts";
import { STRINGS } from "../src/i18n.ts";

const PEER_A = "kl1peer-a";
const PEER_B = "kl1peer-b";
const BODY: RevealedBody = { kind: "text", text: "secret body" };
const META: EnvelopeMeta = {
  id: "m1",
  direction: "in",
  sentAt: 1_700_000_000_000,
  status: "delivered",
};

function source(name: string): string {
  return readFileSync(
    new URL(`../src/delayedDecrypt/${name}`, import.meta.url),
    "utf8",
  );
}

test("plaintext cache layers by peer, aliases clientId and clears safely", () => {
  const cache = new PlaintextCache();
  let notifications = 0;
  const stop = cache.subscribe(() => {
    notifications += 1;
  });
  cache.remember(PEER_A, "m1", BODY, { clientId: "c1" });
  cache.remember(PEER_B, "m2", { kind: "text", text: "other" });

  assert.equal(cache.size, 2);
  assert.deepEqual(cache.peek(PEER_A, "m1"), BODY);
  assert.deepEqual(cache.peek(PEER_A, "m1", "c1"), BODY);
  assert.equal(cache.peek(PEER_B, "m1"), undefined);

  // A legacy entry keyed by clientId migrates to the persisted id.
  cache.remember(PEER_A, "c2", { kind: "text", text: "optimistic" });
  assert.deepEqual(cache.get(PEER_A, "m3", "c2"), {
    kind: "text",
    text: "optimistic",
  });
  assert.deepEqual(cache.peek(PEER_A, "m3"), {
    kind: "text",
    text: "optimistic",
  });
  assert.equal(cache.peek(PEER_A, "c2"), undefined);

  const epochBefore = cache.epoch;
  cache.clearMessages(["m1"]);
  assert.equal(cache.peek(PEER_A, "m1"), undefined);
  assert.deepEqual(cache.peek(PEER_A, "m3"), canonicalBody("optimistic"));
  assert.ok(cache.epoch > epochBefore);

  cache.clearPeer(PEER_A);
  assert.equal(cache.peek(PEER_A, "m3"), undefined);
  assert.deepEqual(cache.peek(PEER_B, "m2"), {
    kind: "text",
    text: "other",
  });
  assert.equal(cache.size, 1);

  cache.clearAll();
  assert.equal(cache.size, 0);
  assert.equal(cache.peek(PEER_B, "m2"), undefined);
  assert.ok(notifications > 0);
  stop();
});

function canonicalBody(text: string): RevealedBody {
  return { kind: "text", text };
}

test("plaintext cache enforces the LRU limit and keeps aliases consistent", () => {
  const cache = new PlaintextCache({ maxEntries: 2 });
  cache.remember(PEER_A, "m1", { kind: "text", text: "one" }, { clientId: "c1" });
  cache.remember(PEER_A, "m2", { kind: "text", text: "two" }, { clientId: "c2" });
  // Touch m1 so m2 becomes the oldest.
  cache.get(PEER_A, "m1");
  cache.remember(PEER_A, "m3", { kind: "text", text: "three" });
  assert.equal(cache.size, 2);
  assert.deepEqual(cache.peek(PEER_A, "m1"), { kind: "text", text: "one" });
  assert.equal(cache.peek(PEER_A, "m2"), undefined);
  assert.deepEqual(cache.peek(PEER_A, "m3"), {
    kind: "text",
    text: "three",
  });
  // The evicted entry's alias must not resurrect it.
  assert.equal(cache.peek(PEER_A, "m2", "c2"), undefined);
  assert.equal(cache.peek(PEER_A, "m1", "c1")?.text, "one");
});

test("plaintext cache enforces the default 1,000-entry LRU cap", () => {
  const cache = new PlaintextCache();
  for (let index = 0; index < 1_000; index += 1) {
    cache.remember(`peer-${index % 10}`, `m-${index}`, {
      kind: "text",
      text: `body-${index}`,
    });
  }
  assert.equal(cache.size, 1_000);
  cache.remember("peer-new", "m-1000", { kind: "text", text: "body-1000" });
  assert.equal(cache.size, 1_000);
  assert.equal(cache.peek("peer-0", "m-0"), undefined);
  assert.equal(cache.peek("peer-new", "m-1000")?.text, "body-1000");
  assert.equal(cache.peek("peer-9", "m-999")?.text, "body-999");
});

test("clearMessages removes legacy clientId entries via the alias reverse map", () => {
  const cache = new PlaintextCache();
  cache.remember(PEER_A, "persisted", { kind: "text", text: "persisted" });
  cache.remember(PEER_A, "c-legacy", { kind: "text", text: "legacy" });
  cache.aliasClientId(PEER_A, "c-legacy", "persisted");
  assert.equal(cache.size, 2);
  cache.clearMessages(["persisted"]);
  assert.equal(cache.size, 0);
  assert.equal(cache.peek(PEER_A, "persisted"), undefined);
  assert.equal(cache.peek(PEER_A, "c-legacy"), undefined);

  // Clearing by the persisted id when only the alias points at it also
  // clears the legacy entry keyed by the clientId.
  const cache2 = new PlaintextCache();
  cache2.remember(PEER_A, "c-only", { kind: "text", text: "optimistic" });
  cache2.aliasClientId(PEER_A, "c-only", "persisted-only");
  assert.equal(cache2.peek(PEER_A, "persisted-only", "c-only")?.text, "optimistic");
  cache2.clearMessages(["persisted-only"]);
  assert.equal(cache2.size, 0);
  assert.equal(cache2.peek(PEER_A, "persisted-only", "c-only"), undefined);
});

test("touch refreshes LRU recency without notifying or bumping version", () => {
  const cache = new PlaintextCache({ maxEntries: 2 });
  cache.remember(PEER_A, "m1", { kind: "text", text: "one" });
  cache.remember(PEER_A, "m2", { kind: "text", text: "two" });
  let notifications = 0;
  cache.subscribe(() => {
    notifications += 1;
  });
  const version = cache.version;
  const epoch = cache.epoch;
  assert.equal(cache.touch(PEER_A, "m1"), true);
  assert.equal(cache.touch(PEER_A, "missing"), false);
  assert.equal(cache.version, version);
  assert.equal(cache.epoch, epoch);
  assert.equal(notifications, 0);
  cache.remember(PEER_A, "m3", { kind: "text", text: "three" });
  assert.equal(cache.peek(PEER_A, "m1")?.text, "one");
  assert.equal(cache.peek(PEER_A, "m2"), undefined);
  assert.equal(cache.peek(PEER_A, "m3")?.text, "three");
});

test("plaintext cache epoch advances on clearPeer even when empty and has no storage/logging", () => {
  const cache = new PlaintextCache();
  const before = cache.epoch;
  cache.clearPeer(PEER_A);
  assert.equal(cache.epoch, before + 1);

  for (const file of ["plaintextCache.ts", "revealClient.ts", "setting.ts"]) {
    const text = source(file);
    assert.doesNotMatch(text, /localStorage|sessionStorage|indexedDB|document\.cookie/);
    assert.doesNotMatch(text, /console\.(log|warn|error|debug|info)/);
  }
});

test("visibility matrix prefers system/undecodable, then auto, cache, envelope", () => {
  const plainBody: RevealedBody = { kind: "text", text: "row" };
  assert.equal(
    resolveMessageVisibility({
      autoDecrypt: true,
      undecodable: true,
      cached: BODY,
      meta: META,
      plainBody,
    }).mode,
    "system",
  );
  assert.deepEqual(
    resolveMessageVisibility({ autoDecrypt: true, system: true, meta: META }),
    { mode: "system", reason: "system", body: undefined, envelope: undefined },
  );
  assert.deepEqual(
    resolveMessageVisibility({
      autoDecrypt: false,
      undecodable: true,
      cached: BODY,
      meta: META,
    }),
    { mode: "system", reason: "undecodable", body: undefined, envelope: undefined },
  );

  const auto = resolveMessageVisibility({
    autoDecrypt: true,
    sealed: false,
    cached: BODY,
    meta: META,
    plainBody,
  });
  assert.equal(auto.mode, "plain");
  if (auto.mode === "plain") {
    assert.equal(auto.source, "auto");
    assert.deepEqual(auto.body, plainBody);
  }

  const cached = resolveMessageVisibility({
    autoDecrypt: false,
    sealed: true,
    cached: BODY,
    meta: META,
  });
  assert.equal(cached.mode, "plain");
  if (cached.mode === "plain") {
    assert.equal(cached.source, "cache");
    assert.deepEqual(cached.body, BODY);
  }

  const sealed = resolveMessageVisibility({
    autoDecrypt: false,
    sealed: true,
    meta: META,
  });
  assert.equal(sealed.mode, "envelope");
  if (sealed.mode === "envelope") {
    assert.equal(sealed.source, "sealed");
    assert.deepEqual(sealed.envelope, META);
  }

  const closed = resolveMessageVisibility({
    autoDecrypt: false,
    sealed: false,
    meta: META,
  });
  assert.equal(closed.mode, "envelope");
  if (closed.mode === "envelope") {
    assert.equal(closed.source, "closed");
  }

  assert.deepEqual(
    envelopeMetaFromMessage({
      id: "m9",
      direction: "out",
      sentAt: 10,
      status: "sent",
      clientId: "c9",
    }),
    { id: "m9", direction: "out", sentAt: 10, status: "sent", clientId: "c9" },
  );
});

test("reveal client normalizes errors, dedupes and discards stale epochs", async () => {
  let calls = 0;
  let epoch = 1;
  let resolveReveal!: (value: {
    id: string;
    kind: "text";
    text: string;
  }) => void;
  const core = {
    messageReveal(request: { address: string; messageId: string }) {
      calls += 1;
      assert.equal(request.address, PEER_A);
      assert.equal(request.messageId, "m1");
      return new Promise<{ id: string; kind: "text"; text: string }>((resolve) => {
        resolveReveal = resolve;
      });
    },
  };
  const client = createRevealClient({ core, getEpoch: () => epoch });
  const first = client.reveal({ address: PEER_A, messageId: "m1" });
  const second = client.reveal({ address: PEER_A, messageId: "m1" });
  assert.equal(first, second);
  assert.equal(client.isPending(PEER_A, "m1"), true);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(typeof resolveReveal, "function");
  resolveReveal({ id: "m1", kind: "text", text: "secret" });
  const outcome = await first;
  assert.deepEqual(outcome, {
    status: "ok",
    body: { kind: "text", text: "secret" },
  });
  assert.equal(client.isPending(PEER_A, "m1"), false);

  const cases: Array<[unknown, string]> = [
    [{ code: "NOT_FOUND" }, "unavailable"],
    [{ code: "INVALID_INPUT" }, "unavailable"],
    [{ code: "VAULT_LOCKED" }, "discard"],
    [{ code: "INTERNAL" }, "retryable"],
    [new Error("boom"), "retryable"],
  ];
  for (const [error, status] of cases) {
    const errorClient = createRevealClient({
      core: {
        messageReveal: async () => {
          throw error;
        },
      },
      getEpoch: () => 7,
    });
    assert.equal(
      (await errorClient.reveal({ address: PEER_A, messageId: "m1" })).status,
      status,
    );
  }

  const timeoutClient = createRevealClient({
    core: {
      messageReveal: () => new Promise(() => undefined),
    },
    getEpoch: () => 1,
    timeoutMs: 5,
  });
  assert.deepEqual(
    await timeoutClient.reveal({ address: PEER_A, messageId: "m1" }),
    { status: "retryable" },
  );

  epoch = 1;
  let resolveStale!: (value: { id: string; kind: "text"; text: string }) => void;
  const staleClient = createRevealClient({
    core: {
      messageReveal: () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    },
    getEpoch: () => epoch,
  });
  const stale = staleClient.reveal({ address: PEER_A, messageId: "m1" });
  await Promise.resolve();
  assert.equal(typeof resolveStale, "function");
  epoch = 2;
  resolveStale({ id: "m1", kind: "text", text: "late" });
  assert.deepEqual(await stale, { status: "discard" });
});

test("auto-decrypt setting fails closed, recovers and clears cache on success", async () => {
  const cacheCalls = { clearAll: 0 };
  const cache = {
    clearAll() {
      cacheCalls.clearAll += 1;
    },
  };
  let settings: Settings = {
    autoDecryptMessages: true,
    autoLockMinutes: 60,
    messageExpirySecs: null,
    cacheCleanupInterval: "daily",
  };
  let failRead = false;
  let failWrite = false;
  const patches: SettingsUpdateRequest[] = [];
  const core = {
    async settingsGet(): Promise<Settings> {
      if (failRead) {
        throw { code: "INTERNAL" };
      }
      return { ...settings };
    },
    async settingsUpdate(request: SettingsUpdateRequest): Promise<Settings> {
      patches.push(request);
      if (failWrite) {
        throw { code: "INTERNAL" };
      }
      if (request.patch.autoDecryptMessages !== undefined) {
        settings = {
          ...settings,
          autoDecryptMessages: request.patch.autoDecryptMessages,
        };
      }
      return { ...settings };
    },
  };
  const controller = createAutoDecryptSetting(core, cache);
  const states: boolean[] = [];
  controller.subscribe((state) => states.push(state.enabled));

  assert.equal(controller.getState().enabled, true);
  await controller.load();
  assert.equal(controller.getState().enabled, true);
  assert.equal(controller.getState().readFailed, false);

  assert.equal(await controller.setEnabled(false), true);
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getState().saveFailed, false);
  assert.equal(cacheCalls.clearAll, 1);
  assert.deepEqual(patches.at(-1), {
    patch: { autoDecryptMessages: false },
  });

  failWrite = true;
  assert.equal(await controller.setEnabled(true), false);
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getState().saveFailed, true);
  assert.equal(cacheCalls.clearAll, 1);

  failWrite = false;
  failRead = true;
  const readFailed = await controller.load();
  assert.equal(readFailed.enabled, false);
  assert.equal(readFailed.readFailed, true);
  assert.ok(cacheCalls.clearAll >= 2);

  // A failed read is recoverable only by an explicit autoDecryptMessages save.
  const recovered = await controller.setEnabled(true);
  assert.equal(recovered, true);
  assert.equal(controller.getState().enabled, true);
  assert.equal(controller.getState().readFailed, false);
  assert.equal(controller.getState().saveFailed, false);
  assert.ok(states.length > 0);

  resetAutoDecryptSettingForTests();
  const boundA = bindAutoDecryptSetting(core, cache);
  const boundB = bindAutoDecryptSetting(core, cache);
  assert.equal(boundA, boundB);
  resetAutoDecryptSettingForTests();
});

test("concurrent setting saves are rejected while one is in flight", async () => {
  let release!: (value: Settings) => void;
  const core = {
    settingsGet: async (): Promise<Settings> => ({
      autoDecryptMessages: true,
      autoLockMinutes: 60,
      messageExpirySecs: null,
      cacheCleanupInterval: "daily",
    }),
    settingsUpdate: () =>
      new Promise<Settings>((resolve) => {
        release = resolve;
      }),
  };
  const cache = { clearAll() {} };
  const controller = createAutoDecryptSetting(core, cache);
  const first = controller.setEnabled(false);
  assert.equal(controller.getState().saving, true);
  assert.equal(await controller.setEnabled(true), false);
  release({
    autoDecryptMessages: false,
    autoLockMinutes: 60,
    messageExpirySecs: null,
    cacheCleanupInterval: "daily",
  });
  assert.equal(await first, true);
  assert.equal(controller.getState().enabled, false);
});

test("load during a successful save cannot strand saving and keeps the kernel result", async () => {
  let settings: Settings = {
    autoDecryptMessages: true,
    autoLockMinutes: 60,
    messageExpirySecs: null,
    cacheCleanupInterval: "daily",
  };
  let getCalls = 0;
  let resolveUpdate!: (value: Settings) => void;
  let rejectUpdate!: (reason: unknown) => void;
  const clears = { count: 0 };
  const core = {
    async settingsGet(): Promise<Settings> {
      getCalls += 1;
      return { ...settings };
    },
    settingsUpdate: () =>
      new Promise<Settings>((resolve, reject) => {
        resolveUpdate = resolve;
        rejectUpdate = reject;
      }),
  };
  const controller = createAutoDecryptSetting(core, {
    clearAll() {
      clears.count += 1;
    },
  });
  const broadcasts: Array<{ enabled: boolean; saving: boolean; saveFailed: boolean }> = [];
  controller.subscribe((state) =>
    broadcasts.push({
      enabled: state.enabled,
      saving: state.saving,
      saveFailed: state.saveFailed,
    }),
  );

  const save = controller.setEnabled(false);
  assert.equal(controller.getState().saving, true);
  const during = await controller.load();
  assert.equal(getCalls, 0, "load must not race the in-flight save");
  assert.equal(during.saving, true);
  assert.equal(during.enabled, true);

  settings = { ...settings, autoDecryptMessages: false };
  resolveUpdate({ ...settings });
  assert.equal(await save, true);
  assert.equal(controller.getState().saving, false);
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getState().saveFailed, false);
  assert.equal(clears.count, 1);
  assert.ok(
    broadcasts.some(
      (state) => !state.saving && state.enabled === false && !state.saveFailed,
    ),
  );

  const after = await controller.load();
  assert.equal(getCalls, 1);
  assert.equal(after.enabled, false);
  assert.equal(after.saving, false);
  const clearsAfterLoad = clears.count;

  // The switch remains usable after the save/load overlap.
  const nextSave = controller.setEnabled(true);
  resolveUpdate({
    ...settings,
    autoDecryptMessages: true,
  });
  assert.equal(await nextSave, true);
  assert.equal(controller.getState().enabled, true);
  assert.equal(controller.getState().saving, false);
  assert.equal(clears.count, clearsAfterLoad + 1);
  void rejectUpdate;
});

test("load during a failed save keeps the old value and leaves the switch usable", async () => {
  let getCalls = 0;
  let rejectUpdate!: (reason: unknown) => void;
  const clears = { count: 0 };
  const core = {
    async settingsGet(): Promise<Settings> {
      getCalls += 1;
      return {
        autoDecryptMessages: true,
        autoLockMinutes: 60,
        messageExpirySecs: null,
        cacheCleanupInterval: "daily",
      };
    },
    settingsUpdate: () =>
      new Promise<Settings>((_resolve, reject) => {
        rejectUpdate = reject;
      }),
  };
  const controller = createAutoDecryptSetting(core, {
    clearAll() {
      clears.count += 1;
    },
  });
  const save = controller.setEnabled(false);
  const during = await controller.load();
  assert.equal(getCalls, 0);
  assert.equal(during.saving, true);
  assert.equal(during.enabled, true);

  rejectUpdate({ code: "INTERNAL" });
  assert.equal(await save, false);
  assert.equal(controller.getState().saving, false);
  assert.equal(controller.getState().enabled, true);
  assert.equal(controller.getState().saveFailed, true);
  assert.equal(clears.count, 0);

  // A retry still works once the failed save settles.
  const retry = controller.setEnabled(false);
  assert.equal(controller.getState().saving, true);
  getCalls = 0;
  rejectUpdate({ code: "INTERNAL" });
  assert.equal(await retry, false);
  assert.equal(controller.getState().saving, false);
  assert.equal(controller.getState().enabled, true);
});

test("a stale load started before a save cannot overwrite the save result", async () => {
  let resolveGet!: (value: Settings) => void;
  let resolveUpdate!: (value: Settings) => void;
  const base: Settings = {
    autoDecryptMessages: true,
    autoLockMinutes: 60,
    messageExpirySecs: null,
    cacheCleanupInterval: "daily",
  };
  const core = {
    settingsGet: () =>
      new Promise<Settings>((resolve) => {
        resolveGet = resolve;
      }),
    settingsUpdate: () =>
      new Promise<Settings>((resolve) => {
        resolveUpdate = resolve;
      }),
  };
  const controller = createAutoDecryptSetting(core, { clearAll() {} });
  const loadPromise = controller.load();
  const savePromise = controller.setEnabled(false);
  resolveUpdate({ ...base, autoDecryptMessages: false });
  assert.equal(await savePromise, true);
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getState().saving, false);
  // Late old load response must be ignored.
  resolveGet({ ...base, autoDecryptMessages: true });
  await loadPromise;
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getState().saving, false);
  assert.equal(controller.getState().readFailed, false);
});

test("lifecycle clears cache before lock callbacks and routes expiry/peer clears", () => {
  type Handler = (payload: unknown) => void;
  const handlers = new Map<string, Handler>();
  const calls: string[] = [];
  const core = {
    subscribeUiEvent(name: string, handler: Handler) {
      handlers.set(name, handler);
      return () => {
        handlers.delete(name);
      };
    },
  };
  const cache = new PlaintextCache();
  cache.remember(PEER_A, "m1", BODY);
  cache.remember(PEER_B, "m2", BODY);
  const stop = bindDelayedDecryptLifecycle(core as never, {
    cache,
    onLocked: () => {
      calls.push(`locked:${cache.size}`);
    },
    onSoftLocked: () => {
      calls.push(`soft:${cache.size}`);
    },
    onSessionEnded: () => calls.push("session"),
    onMessagesExpired: (ids) => calls.push(`expired:${ids.join(",")}`),
    onRelationUpdated: () => calls.push("relation"),
    onRequestUpdated: () => calls.push("request"),
  });

  handlers.get("app-locked")?.({ reason: "manual" });
  assert.deepEqual(calls.at(-1), "locked:0");
  cache.remember(PEER_A, "m1", BODY);
  handlers.get("soft-locked")?.({});
  assert.deepEqual(calls.at(-1), "soft:0");

  cache.remember(PEER_A, "m1", BODY);
  cache.remember(PEER_B, "m2", BODY);
  handlers.get("messages-expired")?.({ messageIds: ["m2"], mediaIds: [] });
  assert.deepEqual(calls.at(-1), "expired:m2");
  assert.equal(cache.peek(PEER_A, "m1")?.text, "secret body");
  assert.equal(cache.peek(PEER_B, "m2"), undefined);

  handlers.get("relation-updated")?.({ blockedCount: 1 });
  handlers.get("request-updated")?.({ pendingCount: 2 });
  assert.equal(calls.at(-2), "relation");
  assert.equal(calls.at(-1), "request");
  assert.equal(cache.peek(PEER_A, "m1")?.text, "secret body");

  handlers.get("session-updated")?.({ loggedIn: true });
  assert.equal(cache.peek(PEER_A, "m1")?.text, "secret body");
  handlers.get("session-updated")?.({ loggedIn: false });
  assert.equal(cache.size, 0);
  assert.deepEqual(calls.at(-1), "session");

  stop();
  cache.remember(PEER_A, "m1", BODY);
  handlers.get("app-locked")?.({ reason: "manual" });
  assert.equal(cache.size, 1);

  clearPeerOnLocalDelete(PEER_A, cache);
  assert.equal(cache.size, 0);
  cache.remember(PEER_A, "m1", BODY);
  clearPeerOnBlock(PEER_A, cache);
  assert.equal(cache.size, 0);
  cache.remember(PEER_A, "m1", BODY);
  clearAllOnWipe(cache);
  assert.equal(cache.size, 0);

  cache.remember(PEER_A, "m1", BODY);
  cache.remember(PEER_B, "m2", BODY);
  assert.deepEqual(reconcilePeerCache([PEER_A], cache), [PEER_B]);
  assert.ok(cache.peek(PEER_A, "m1"));
  assert.equal(cache.peek(PEER_B, "m2"), undefined);
});

test("gate controller caches revealed body and never stores plaintext in state", async () => {
  const cache = new PlaintextCache();
  const t = STRINGS.en;
  const core = {
    messageReveal: async () => ({
      id: "m1",
      kind: "text" as const,
      text: "hidden value",
    }),
  };
  const controller = createGateRevealController({
    address: PEER_A,
    messageId: "m1",
    clientId: "c1",
    core,
    cache,
    t,
  });
  const seen: string[] = [];
  controller.subscribe((state) => seen.push(`${state.phase}:${state.announcement}`));
  const outcome = await controller.reveal();
  assert.equal(outcome?.status, "ok");
  assert.equal(controller.getState().phase, "idle");
  assert.equal(controller.getState().announcement, t.chat.envelope.shownLive);
  assert.equal(
    cache.peek(PEER_A, "m1", "c1")?.text,
    "hidden value",
  );
  assert.ok(!JSON.stringify(controller.getState()).includes("hidden value"));
  assert.ok(seen.includes(`busy:`));

  // NOT_FOUND -> static unavailable, no cache write.
  const unavailable = createGateRevealController({
    address: PEER_A,
    messageId: "gone",
    core: {
      messageReveal: async () => {
        throw { code: "NOT_FOUND" };
      },
    },
    cache,
    t,
  });
  await unavailable.reveal();
  assert.equal(unavailable.getState().phase, "unavailable");
  assert.equal(unavailable.getState().announcement, t.chat.envelope.unavailable);
  assert.equal(cache.peek(PEER_A, "gone"), undefined);

  // Internal error -> retryable; a second tap retries and succeeds.
  let attempts = 0;
  const retry = createGateRevealController({
    address: PEER_A,
    messageId: "retry",
    core: {
      messageReveal: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw { code: "INTERNAL" };
        }
        return { id: "retry", kind: "text", text: "recovered" };
      },
    },
    cache,
    t,
  });
  await retry.reveal();
  assert.equal(retry.getState().phase, "error");
  assert.equal(retry.getState().announcement, t.chat.envelope.errorLive);
  await retry.reveal();
  assert.equal(retry.getState().phase, "idle");
  assert.equal(cache.peek(PEER_A, "retry")?.text, "recovered");

  // Epoch change while in flight discards the result.
  let release!: (value: { id: string; kind: "text"; text: string }) => void;
  const stale = createGateRevealController({
    address: PEER_A,
    messageId: "stale",
    core: {
      messageReveal: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    },
    cache,
    t,
  });
  const pending = stale.reveal();
  assert.equal(stale.getState().phase, "busy");
  await Promise.resolve();
  assert.equal(typeof release, "function");
  cache.clearAll();
  release({ id: "stale", kind: "text", text: "late" });
  assert.equal((await pending)?.status, "discard");
  assert.equal(stale.getState().phase, "idle");
  assert.equal(cache.peek(PEER_A, "stale"), undefined);
});

test("gate controller dedupes concurrent taps and reset clears busy/live state", async () => {
  const cache = new PlaintextCache();
  const t = STRINGS.en;
  let resolveReveal!: (value: {
    id: string;
    kind: "text";
    text: string;
  }) => void;
  let calls = 0;
  const controller = createGateRevealController({
    address: PEER_A,
    messageId: "m1",
    core: {
      messageReveal: () => {
        calls += 1;
        return new Promise((resolve) => {
          resolveReveal = resolve;
        });
      },
    },
    cache,
    t,
  });
  const first = controller.reveal();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(controller.getState().phase, "busy");
  assert.equal(await controller.reveal(), undefined);
  assert.equal(calls, 1);
  // A cache clear during the flight is followed by Gate's reset; the late
  // response is discarded and never reaches the cache or state.
  cache.clearAll();
  controller.reset();
  assert.equal(controller.getState().phase, "idle");
  assert.equal(controller.getState().announcement, "");
  resolveReveal({ id: "m1", kind: "text", text: "late" });
  assert.equal((await first)?.status, "discard");
  assert.equal(cache.peek(PEER_A, "m1"), undefined);
  assert.equal(controller.getState().phase, "idle");

  // Success announcement is cleared by reset, and the row can reveal again.
  const cache2 = new PlaintextCache();
  let calls2 = 0;
  const controller2 = createGateRevealController({
    address: PEER_A,
    messageId: "m1",
    core: {
      messageReveal: async () => {
        calls2 += 1;
        return { id: "m1", kind: "text", text: `ok-${calls2}` };
      },
    },
    cache: cache2,
    t,
  });
  await controller2.reveal();
  assert.equal(controller2.getState().announcement, t.chat.envelope.shownLive);
  controller2.reset();
  assert.equal(controller2.getState().phase, "idle");
  assert.equal(controller2.getState().announcement, "");
  await controller2.reveal();
  assert.equal(calls2, 2);
  assert.equal(cache2.peek(PEER_A, "m1")?.text, "ok-2");
  assert.equal(controller2.getState().announcement, t.chat.envelope.shownLive);
});
