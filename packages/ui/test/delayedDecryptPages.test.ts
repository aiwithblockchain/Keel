import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type {
  Message,
  Settings,
  SettingsUpdateRequest,
} from "@keel/contracts";

import { STRINGS } from "../src/i18n.ts";
import { createAutoDecryptSetting } from "../src/delayedDecrypt/setting.ts";
import { PlaintextCache } from "../src/delayedDecrypt/plaintextCache.ts";
import {
  clearPeerOnBlock,
  clearPeerOnLocalDelete,
  createPeerCacheReconciler,
  reconcilePeerCacheFromLists,
} from "../src/delayedDecrypt/lifecycle.ts";
import {
  rememberPersistedOutboxBody,
  revealedBodyFromOutboxItem,
} from "../src/delayedDecrypt/outboxBody.ts";
import { resolveMessageVisibility } from "../src/delayedDecrypt/visibility.ts";
import type { OutboxItem } from "../src/sendQueue.ts";

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8");

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

const settingsScreen = read("../src/SettingsScreen.tsx");
const settingsSections = read("../src/settingsSections.ts");
const chat = read("../src/ChatScreen.tsx");
const requests = read("../src/RequestsScreen.tsx");
const keelApp = read("../src/KeelApp.tsx");
const chatsScreen = read("../src/ChatsScreen.tsx");
const reportSheet = read("../src/ReportSheet.tsx");
const styles = read("../src/styles.css");
const vaultLock = read("../src/vaultLock.ts");
const envelope = read("../src/delayedDecrypt/MessageEnvelope.tsx");

const PEER_A = "kl1peerA";
const PEER_B = "kl1peerB";
const PEER_C = "kl1peerC";

function baseSettings(autoDecryptMessages: boolean): Settings {
  return {
    autoDecryptMessages,
    autoLockMinutes: 60,
    messageExpirySecs: null,
    cacheCleanupInterval: "daily",
  };
}

function outboxItem(overrides: Partial<OutboxItem> = {}): OutboxItem {
  return {
    id: "out-1",
    to: PEER_A,
    kind: "text",
    text: "outbox plaintext",
    clientId: "c-out",
    attachmentId: null,
    uploadId: null,
    messageId: null,
    rowId: null,
    mediaId: null,
    source: null,
    previewPath: null,
    createdAt: 1,
    sentAt: 2,
    state: "sent",
    stage: null,
    progress: null,
    errorCode: null,
    taskId: null,
    attempts: 1,
    seq: 1,
    ...overrides,
  };
}

const persistedOutbound: Message = {
  id: "persisted-1",
  address: PEER_A,
  direction: "out",
  status: "sent",
  sentAt: 2,
  sealed: true,
  clientId: "c-out",
};

test("loading the same off setting keeps reveals; recovery and toggles clear", async () => {
  let current = baseSettings(false);
  let failRead = false;
  class SpyCache extends PlaintextCache {
    clears = 0;
    override clearAll(): void {
      this.clears += 1;
      super.clearAll();
    }
  }
  const cache = new SpyCache();
  const controller = createAutoDecryptSetting(
    {
      async settingsGet() {
        if (failRead) {
          throw { code: "INTERNAL" };
        }
        return { ...current };
      },
      async settingsUpdate(request: SettingsUpdateRequest) {
        if (request.patch.autoDecryptMessages !== undefined) {
          current = baseSettings(request.patch.autoDecryptMessages);
        }
        return { ...current };
      },
    },
    cache,
  );
  await controller.load();
  assert.equal(controller.getState().enabled, false);
  const clearsAfterFirstLoad = cache.clears;
  cache.remember(PEER_A, "m1", { kind: "text", text: "revealed" });

  // Entering Settings again calls load() while already off: an explicit
  // reveal must survive that read.
  await controller.load();
  assert.equal(cache.clears, clearsAfterFirstLoad);
  assert.equal(cache.peek(PEER_A, "m1")?.text, "revealed");

  // Turning auto-decrypt on clears revealed plaintext.
  assert.equal(await controller.setEnabled(true), true);
  assert.equal(cache.clears, clearsAfterFirstLoad + 1);
  assert.equal(cache.size, 0);

  // A failed read falls back closed and clears; a later read of off must
  // clear again because the failed state never established the value.
  failRead = true;
  await controller.load();
  assert.equal(controller.getState().readFailed, true);
  cache.remember(PEER_A, "m2", { kind: "text", text: "stale" });
  const beforeRecovery = cache.clears;
  failRead = false;
  current = baseSettings(false);
  await controller.load();
  assert.equal(controller.getState().readFailed, false);
  assert.equal(cache.clears, beforeRecovery + 1);
  assert.equal(cache.peek(PEER_A, "m2"), undefined);
});

test("auto-decrypt recovers after a terminal-invalidation read failure", async () => {
  let failRead = true;
  const controller = createAutoDecryptSetting(
    {
      async settingsGet() {
        if (failRead) {
          throw { code: "VAULT_LOCKED" };
        }
        return baseSettings(true);
      },
      async settingsUpdate() {
        return baseSettings(true);
      },
    },
    new PlaintextCache(),
  );
  await controller.load();
  assert.equal(controller.getState().loaded, true);
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getState().readFailed, true);
  failRead = false;
  await controller.load();
  assert.equal(controller.getState().enabled, true);
  assert.equal(controller.getState().readFailed, false);
});

test("outbox body conversion covers text, image and voice metadata", () => {  assert.deepEqual(revealedBodyFromOutboxItem(outboxItem()), {
    kind: "text",
    text: "outbox plaintext",
  });
  const image = revealedBodyFromOutboxItem(
    outboxItem({
      kind: "image",
      text: "caption",
      attachmentId: "att-img",
      mediaId: "media-img",
      source: {
        path: "/tmp/photo.jpg",
        sizeBytes: 2048,
        mime: "image/jpeg",
        kind: "image",
        width: 640,
        height: 480,
        filename: "photo.jpg",
      },
    }),
  );
  assert.deepEqual(image, {
    kind: "media",
    text: "caption",
    attachments: [
      {
        attachmentId: "att-img",
        kind: "image",
        mime: "image/jpeg",
        plaintextSize: 2048,
        mediaId: "media-img",
        filename: "photo.jpg",
        width: 640,
        height: 480,
      },
    ],
  });
  const voice = revealedBodyFromOutboxItem(
    outboxItem({
      kind: "voice",
      text: undefined,
      attachmentId: "att-voice",
      mediaId: "media-voice",
      source: {
        path: "/tmp/voice.m4a",
        sizeBytes: 900,
        mime: "audio/mp4",
        kind: "voice",
        durationMs: 4200,
      },
    }),
  );
  assert.deepEqual(voice, {
    kind: "media",
    attachments: [
      {
        attachmentId: "att-voice",
        kind: "voice",
        mime: "audio/mp4",
        plaintextSize: 900,
        mediaId: "media-voice",
        durationMs: 4200,
      },
    ],
  });
  assert.equal(
    revealedBodyFromOutboxItem(
      outboxItem({ kind: "image", mediaId: null, source: null }),
    ),
    null,
  );
  assert.equal(
    revealedBodyFromOutboxItem(outboxItem({ replyTo: "target-text" }))?.replyTo,
    "target-text",
  );
  assert.equal(
    revealedBodyFromOutboxItem(
      outboxItem({
        kind: "image",
        attachmentId: "att-reply",
        mediaId: "media-reply",
        replyTo: "target-media",
        source: {
          path: "/tmp/photo.jpg",
          sizeBytes: 10,
          mime: "image/jpeg",
          kind: "image",
          width: 1,
          height: 1,
        },
      }),
    )?.replyTo,
    "target-media",
  );
  assert.equal(
    "replyTo" in (revealedBodyFromOutboxItem(outboxItem()) ?? {}),
    false,
  );
});

test("persisted outbox rows stay plaintext through the alias and clear/reveal on LRU", () => {
  const cache = new PlaintextCache({ maxEntries: 2 });
  const item = outboxItem();
  assert.equal(
    rememberPersistedOutboxBody(cache, PEER_A, persistedOutbound, item),
    true,
  );
  assert.equal(
    cache.peek(PEER_A, "persisted-1", "c-out")?.text,
    "outbox plaintext",
  );
  // A second pass is a no-op (no duplicate cache churn for the same row).
  assert.equal(
    rememberPersistedOutboxBody(cache, PEER_A, persistedOutbound, item),
    false,
  );
  // The message list after switching off keeps the persisted row plaintext
  // because the cache entry is keyed by persisted id and aliases clientId.
  const visibility = resolveMessageVisibility({
    autoDecrypt: false,
    sealed: true,
    cached: cache.peek(PEER_A, "persisted-1", "c-out"),
  });
  assert.equal(visibility.mode, "plain");
  assert.equal(visibility.mode === "plain" && visibility.body?.text, "outbox plaintext");
  const replyCache = new PlaintextCache();
  assert.equal(
    rememberPersistedOutboxBody(
      replyCache,
      PEER_A,
      persistedOutbound,
      outboxItem({ replyTo: "target-persist" }),
    ),
    true,
  );
  assert.equal(
    replyCache.peek(PEER_A, "persisted-1", "c-out")?.replyTo,
    "target-persist",
  );

  // Clearing by persisted id removes the entry and its alias.
  cache.clearMessages(["persisted-1"]);
  assert.equal(cache.size, 0);
  assert.equal(cache.peek(PEER_A, "persisted-1", "c-out"), undefined);

  // Clearing by clientId also reaches the persisted-id entry.
  cache.remember(PEER_A, "persisted-2", { kind: "text", text: "again" }, {
    clientId: "c-out-2",
  });
  cache.clearMessages(["c-out-2"]);
  assert.equal(cache.size, 0);

  // LRU eviction hides a revealed row back behind the envelope.
  cache.remember(PEER_A, "m1", { kind: "text", text: "one" });
  cache.remember(PEER_A, "m2", { kind: "text", text: "two" });
  cache.remember(PEER_B, "m3", { kind: "text", text: "three" });
  const evicted = resolveMessageVisibility({
    autoDecrypt: false,
    sealed: true,
    cached: cache.peek(PEER_A, "m1"),
  });
  assert.equal(evicted.mode, "envelope");
  assert.equal(evicted.mode === "envelope" && evicted.source, "sealed");

  // The outbox helper refuses non-outbound / non-sealed / mismatched rows.
  assert.equal(
    rememberPersistedOutboxBody(
      cache,
      PEER_A,
      { ...persistedOutbound, direction: "in", id: "in-1" },
      outboxItem(),
    ),
    false,
  );
  assert.equal(
    rememberPersistedOutboxBody(
      cache,
      PEER_A,
      { ...persistedOutbound, sealed: false, id: "plain-1" },
      outboxItem(),
    ),
    false,
  );
  assert.equal(
    rememberPersistedOutboxBody(
      cache,
      PEER_A,
      { ...persistedOutbound, clientId: "other", id: "other-1" },
      outboxItem(),
    ),
    false,
  );

  // Peer clears used by deletion and block success paths.
  cache.remember(PEER_C, "m4", { kind: "text", text: "delete me" });
  clearPeerOnLocalDelete(PEER_C, cache);
  assert.equal(cache.peek(PEER_C, "m4"), undefined);
  cache.remember(PEER_C, "m5", { kind: "text", text: "block me" });
  clearPeerOnBlock(PEER_C, cache);
  assert.equal(cache.peek(PEER_C, "m5"), undefined);
});

test("reconcilePeerCacheFromLists clears only the stale peer union and fails closed", async () => {
  const cache = new PlaintextCache();
  for (const [peer, id] of [
    [PEER_A, "a"],
    [PEER_B, "b"],
    [PEER_C, "c"],
  ] as const) {
    cache.remember(peer, id, { kind: "text", text: peer });
  }
  const okCore = {
    async conversationList() {
      return { conversations: [{ address: PEER_A }] };
    },
    async requestList() {
      return { requests: [{ peer: PEER_B }] };
    },
  };
  const ok = await reconcilePeerCacheFromLists(okCore, cache);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.cleared, [PEER_C.toLowerCase()]);
  assert.equal(cache.peek(PEER_A, "a")?.text, PEER_A);
  assert.equal(cache.peek(PEER_B, "b")?.text, PEER_B);
  assert.equal(cache.peek(PEER_C, "c"), undefined);

  // Partial failure: one page succeeds, the other rejects -> nothing cleared.
  cache.remember(PEER_C, "c", { kind: "text", text: PEER_C });
  const partialFail = {
    async conversationList() {
      return { conversations: [{ address: PEER_A }] };
    },
    async requestList(): Promise<{ requests: { peer: string }[] }> {
      throw { code: "NETWORK" };
    },
  };
  const failed = await reconcilePeerCacheFromLists(partialFail, cache);
  assert.deepEqual(failed, { ok: false, cleared: [] });
  assert.equal(cache.peek(PEER_B, "b")?.text, PEER_B);
  assert.equal(cache.peek(PEER_C, "c")?.text, PEER_C);

  // Malformed payloads are failures, never an empty peer set.
  const malformed = {
    async conversationList() {
      return { conversations: undefined };
    },
    async requestList() {
      return { requests: [] };
    },
  } as unknown as Parameters<typeof reconcilePeerCacheFromLists>[0];
  const bad = await reconcilePeerCacheFromLists(malformed, cache);
  assert.deepEqual(bad, { ok: false, cleared: [] });
  assert.equal(cache.peek(PEER_B, "b")?.text, PEER_B);
  assert.equal(cache.peek(PEER_C, "c")?.text, PEER_C);
});

test("reconcilePeerCacheFromLists validates every row and fails closed on malformed rows", async () => {
  const malformedCases: Array<{
    name: string;
    conversations: unknown;
    requests: unknown;
  }> = [
    { name: "empty conversation row", conversations: [{}], requests: [] },
    { name: "non-string address", conversations: [{ address: 42 }], requests: [] },
    { name: "empty address", conversations: [{ address: "" }], requests: [] },
    { name: "whitespace address", conversations: [{ address: "   " }], requests: [] },
    { name: "null conversation row", conversations: [null], requests: [] },
    { name: "array conversation row", conversations: [[]], requests: [] },
    { name: "null request peer", conversations: [], requests: [{ peer: null }] },
    { name: "empty request peer", conversations: [], requests: [{ peer: "" }] },
    { name: "whitespace request peer", conversations: [], requests: [{ peer: "   " }] },
    { name: "missing request peer", conversations: [], requests: [{}] },
    { name: "valid conversation + malformed row", conversations: [{ address: PEER_A }, {}], requests: [] },
    { name: "valid request + malformed row", conversations: [], requests: [{ peer: PEER_A }, { peer: 7 }] },
  ];
  for (const entry of malformedCases) {
    const cache = new PlaintextCache();
    cache.remember(PEER_A, "a", { kind: "text", text: PEER_A });
    cache.remember(PEER_B, "b", { kind: "text", text: PEER_B });
    const core = {
      async conversationList() {
        return { conversations: entry.conversations };
      },
      async requestList() {
        return { requests: entry.requests };
      },
    } as unknown as Parameters<typeof reconcilePeerCacheFromLists>[0];
    const result = await reconcilePeerCacheFromLists(core, cache);
    assert.deepEqual(result, { ok: false, cleared: [] }, entry.name);
    assert.equal(cache.peek(PEER_A, "a")?.text, PEER_A, entry.name);
    assert.equal(cache.peek(PEER_B, "b")?.text, PEER_B, entry.name);
  }
});

test("peer cache reconciler ignores out-of-order older list snapshots", async () => {
  const cache = new PlaintextCache();
  cache.remember(PEER_A, "a", { kind: "text", text: PEER_A });
  cache.remember(PEER_B, "b", { kind: "text", text: PEER_B });
  type Resolve = (value: unknown) => void;
  const convCalls: Resolve[] = [];
  const reqCalls: Resolve[] = [];
  const core = {
    conversationList: () =>
      new Promise((resolve) => {
        convCalls.push(resolve);
      }),
    requestList: () =>
      new Promise((resolve) => {
        reqCalls.push(resolve);
      }),
  };
  const reconciler = createPeerCacheReconciler(
    core as unknown as Parameters<typeof createPeerCacheReconciler>[0],
    cache,
  );
  const first = reconciler.reconcile();
  const second = reconciler.reconcile();
  assert.equal(convCalls.length, 2);
  assert.equal(reqCalls.length, 2);

  // Newest generation resolves first with both peers; then the older stale
  // snapshot (only PEER_A) arrives late and must not clear PEER_B.
  convCalls[1]?.({ conversations: [{ address: PEER_A }] });
  reqCalls[1]?.({ requests: [{ peer: PEER_B }] });
  assert.deepEqual(await second, { ok: true, cleared: [] });
  convCalls[0]?.({ conversations: [{ address: PEER_A }] });
  reqCalls[0]?.({ requests: [] });
  assert.deepEqual(await first, { ok: false, cleared: [] });
  assert.equal(cache.peek(PEER_A, "a")?.text, PEER_A);
  assert.equal(cache.peek(PEER_B, "b")?.text, PEER_B);

  // The older snapshot can also resolve first after a newer generation has
  // started; it is still discarded and the newer snapshot decides.
  const staleFirst = reconciler.reconcile();
  const latest = reconciler.reconcile();
  convCalls[2]?.({ conversations: [{ address: PEER_A }] });
  reqCalls[2]?.({ requests: [] });
  assert.deepEqual(await staleFirst, { ok: false, cleared: [] });
  assert.equal(cache.peek(PEER_B, "b")?.text, PEER_B);
  convCalls[3]?.({ conversations: [{ address: PEER_A }] });
  reqCalls[3]?.({ requests: [{ peer: PEER_B }] });
  assert.deepEqual(await latest, { ok: true, cleared: [] });
  assert.equal(cache.peek(PEER_A, "a")?.text, PEER_A);
  assert.equal(cache.peek(PEER_B, "b")?.text, PEER_B);
});

test("SettingsScreen wires the auto-decrypt switch to the shared singleton", () => {
  const security = settingsSections.indexOf('id: "security"');
  const autoDecryptEntry = settingsSections.indexOf('id: "autoDecrypt"');
  const disappearingEntry = settingsSections.indexOf('id: "disappearing"');
  assert.ok(security > 0 && autoDecryptEntry > security);
  assert.ok(disappearingEntry > autoDecryptEntry);

  assert.match(
    settingsScreen,
    /import \{ bindAutoDecryptSetting \} from "\.\/delayedDecrypt\/index\.ts";/,
  );
  assert.match(
    settingsScreen,
    /const autoDecryptSetting = useMemo\(\s*\(\) => bindAutoDecryptSetting\(core\),\s*\[core\],\s*\);/,
  );
  assert.match(
    settingsScreen,
    /const autoDecryptState = useSyncExternalStore\(\s*\(listener\) => autoDecryptSetting\.subscribe\(listener\),\s*\(\) => autoDecryptSetting\.getState\(\),\s*\(\) => autoDecryptSetting\.getState\(\),\s*\);/,
  );
  assert.match(
    settingsScreen,
    /const autoDecryptOn =\s*autoDecryptState\.loaded &&\s*autoDecryptState\.enabled &&\s*!autoDecryptState\.readFailed;/,
  );
  assert.match(
    settingsScreen,
    /const autoDecryptBusy =\s*!autoDecryptState\.loaded \|\| autoDecryptState\.saving;/,
  );
  assert.match(
    settingsScreen,
    /useEffect\(\(\) => \{\s*if \(page !== "root" && page !== "security"\) \{\s*return;\s*\}\s*void autoDecryptSetting\.load\(\);\s*\}, \[autoDecryptSetting, page\]\);/,
  );
  const row = slice(
    settingsScreen,
    'if (entry.kind === "autoDecrypt") {',
    'if (entry.kind === "page") {',
  );
  assert.match(row, /role="switch"/);
  assert.match(row, /aria-checked=\{autoDecryptOn\}/);
  assert.match(row, /aria-describedby=\{/);
  assert.match(
    row,
    /autoDecryptErrorText\s*\?\s*"autoDecryptHint autoDecryptError"\s*:\s*"autoDecryptHint"/,
  );
  assert.match(row, /aria-busy=\{autoDecryptBusy \? true : undefined\}/);
  assert.match(row, /disabled=\{autoDecryptBusy\}/);
  assert.match(row, /if \(autoDecryptBusy\) \{\s*return;\s*\}/);
  assert.match(
    row,
    /void autoDecryptSetting\.setEnabled\(\s*!autoDecryptOn,\s*\);/,
  );
  assert.match(row, /className={`switch\$\{autoDecryptOn \? " on" : ""\}`}/);
  assert.match(row, /\{entry\.label\(t\)\}/);
  assert.match(
    settingsScreen,
    /<p className="settings-hint" id="autoDecryptHint">\s*\{t\.settings\.autoDecrypt\.desc\}\s*<\/p>/,
  );
  assert.match(
    settingsScreen,
    /<p\s*className="settings-hint settings-hint-error"\s*id="autoDecryptError"\s*role="status"\s*>\s*\{autoDecryptErrorText\}\s*<\/p>/,
  );
  assert.match(
    settingsScreen,
    /const autoDecryptErrorText = autoDecryptState\.saveFailed\s*\?\s*t\.settings\.autoDecrypt\.saveFailed\s*:\s*autoDecryptState\.readFailed\s*\?\s*t\.settings\.autoDecrypt\.readFailed\s*:\s*"";/,
  );
  assert.match(
    settingsScreen,
    /\{hasAutoDecrypt \? \(\s*<>\s*<p className="settings-hint" id="autoDecryptHint">/,
  );
  assert.match(styles, /\.settings-hint \{[^}]*color: var\(--text-muted\);/);
  assert.match(styles, /\.settings-hint-error \{[^}]*color: var\(--danger-ink\);/);
  assert.equal(STRINGS.en.settings.autoDecrypt.label, "Auto-decrypt messages");
  assert.equal(STRINGS["zh-Hans"].settings.autoDecrypt.label, "自动解密消息");
});

test("ChatScreen has one MessageBodyGate and keeps bubble handlers inside it", () => {
  assert.match(
    chat,
    /import \{\s*bindAutoDecryptSetting,\s*clearPeerOnBlock,\s*MessageBodyGate,\s*plaintextCache,\s*rememberPersistedOutboxBody,\s*type RevealedBody,\s*\} from "\.\/delayedDecrypt\/index\.ts";/,
  );
  assert.equal((chat.match(/<MessageBodyGate/g) ?? []).length, 1);
  assert.equal((chat.match(/<\/MessageBodyGate>/g) ?? []).length, 1);
  assert.match(
    chat,
    /const autoDecryptSetting = useMemo\(\s*\(\) => bindAutoDecryptSetting\(core\),\s*\[core\],\s*\);/,
  );
  assert.match(chat, /setting=\{autoDecryptSetting\}/);

  const mapStart = chat.indexOf("{shownMessages.map((message, messageIndex) => {");
  const gateStart = chat.indexOf("<MessageBodyGate", mapStart);
  const gateEnd = chat.indexOf("</MessageBodyGate>", gateStart);
  const mapEnd = chat.indexOf(
    "{visibleOutboxItems(outboxItems, messages).map((item, index, items) => {",
    gateEnd,
  );
  assert.ok(mapStart > 0 && gateStart > mapStart && gateEnd > gateStart && mapEnd > gateEnd);
  const beforeGate = chat.slice(mapStart, gateStart);
  const gateBlock = chat.slice(gateStart, gateEnd);
  const afterGate = chat.slice(gateEnd, mapEnd);

  // Row id/focus target live on `.msg-row`; the envelope can therefore show
  // without any bubble class, focus ring or menu attributes.
  assert.match(
    beforeGate,
    /className={`msg-row \$\{mine \? "me" : "them"\}\$\{\s*grouped \? " grouped" : ""\s*\}\$\{focusedMessageId === message\.id \? " msg-target" : ""\}`}/,
  );
  assert.match(beforeGate, /id=\{messageDomId\(message\.id\)\}/);
  assert.ok(!beforeGate.includes('className={`msg ${mine ? "me" : "them"}'));
  assert.doesNotMatch(beforeGate, /message\.attachments|message\.text/);
  // Only raw unknown rows that are not sealed (or undecodable placeholders)
  // become system notices; a sealed unknown row stays behind the Gate.
  assert.match(
    beforeGate,
    /const rawNoticeKind =\s*bodyKind === "undecodable"\s*\?\s*"undecodable"\s*:\s*bodyKind === "unknown" && message\.sealed !== true\s*\?\s*"unknown"\s*:\s*null;/,
  );
  assert.match(beforeGate, /if \(rawNoticeKind !== null\) \{/);
  assert.ok(!beforeGate.includes('if (bodyKind === "unknown" || bodyKind === "undecodable")'));

  // Children are a render-prop: media/caption/handlers only exist when the
  // Gate is plain; the envelope branch never invokes this callback.
  assert.match(chat, /isKnownMessageKind/);
  assert.match(gateBlock, /children|\{\(body: RevealedBody \| undefined\) => \{/);
  assert.match(gateBlock, /const renderedKind = body\?\.kind;/);
  const unknownStart = gateBlock.indexOf("!isKnownMessageKind(renderedKind)");
  assert.ok(unknownStart > 0);
  const unknownEnd = gateBlock.indexOf("const attachment =", unknownStart);
  assert.ok(unknownEnd > unknownStart);
  const unknownBlock = gateBlock.slice(unknownStart, unknownEnd);
  assert.match(unknownBlock, /className="msg system msg-unknown"/);
  assert.match(unknownBlock, /\{t\.chat\.unknownMessage\}/);
  assert.match(unknownBlock, /formatMessageTime\(message\.sentAt, locale\)/);
  assert.doesNotMatch(unknownBlock, /tabIndex|aria-haspopup|onContextMenu|onPointerDown|startMessagePress/);
  assert.ok(
    unknownStart < gateBlock.indexOf('className={`msg ${mine ? "me" : "them"}'),
    "unknown reveal renders the system notice before any bubble",
  );
  assert.match(gateBlock, /renderedKind === "media"\s*\?\s*body\?\.attachments\?\.\[0\]/);
  assert.match(gateBlock, /const caption = body\?\.text \?\? "";/);
  assert.doesNotMatch(gateBlock, /message\.text|message\.attachments/);
  const bubbleStart = gateBlock.indexOf('className={`msg ${mine ? "me" : "them"}');
  const bubble = gateBlock.slice(bubbleStart);
  assert.match(bubble, /tabIndex=\{0\}/);
  assert.match(bubble, /aria-haspopup="dialog"/);
  assert.match(bubble, /isMessageMenuKey\(event\)/);
  assert.match(bubble, /onContextMenu=\{\(event\) => \{/);
  assert.match(bubble, /startMessagePress\(message, event\)/);
  assert.equal((bubble.match(/<MessageText/g) ?? []).length, 2);
  assert.match(gateBlock, /onRevealed=\{\(\) => focusRevealedRow\(message\.id\)\}/);
  assert.match(gateBlock, /onVisible=\{\(\) => startDownload\(previewId, "ack", true\)\}/);
  assert.ok(!afterGate.includes("<MessageText"));
  assert.ok(!afterGate.includes("<MessageBodyGate"));
  assert.match(afterGate, /<div className="msg-meta">/);
  assert.match(gateBlock, /<div className="msg-line">/);
  assert.match(gateBlock, /className="ghost msg-retry"/);

  // System rows stay outside the Gate; the outbox stays outside too.
  const systemStart = mapStart;
  const systemEnd = chat.indexOf("const mine = message.direction === \"out\";", systemStart);
  const systemBlock = chat.slice(systemStart, systemEnd);
  assert.match(systemBlock, /className={`msg system \$\{systemClass\}`}/);
  assert.doesNotMatch(systemBlock, /MessageBodyGate/);
  assert.ok(chat.indexOf("<MessageBodyGate", mapStart) < chat.indexOf("<OutboxBubble", gateEnd));
});

test("ChatScreen switch, copy, viewer and block paths stay on the shared cache", () => {
  assert.match(
    chat,
    /const autoDecryptLoadedRef = useRef\(autoDecryptState\.loaded\);\s*const autoDecryptEffectiveRef = useRef\(autoDecryptOn\);/,
  );
  const toggleEffect = slice(
    chat,
    "const wasLoaded = autoDecryptLoadedRef.current;",
    "}, [\n    applyMessages,\n    autoDecryptOn,",
  );
  assert.match(toggleEffect, /if \(!wasLoaded \|\| previousEffective === autoDecryptOn\) \{\s*return;\s*\}/);
  assert.ok(
    toggleEffect.indexOf("if (!wasLoaded") < toggleEffect.indexOf("applyMessages([])"),
    "initial resolution never discards the mount load",
  );
  const discardStart = toggleEffect.indexOf("refreshSeqRef.current += 1;");
  assert.ok(discardStart > 0);
  const discard = toggleEffect.slice(discardStart);
  for (const pattern of [
    /refreshSeqRef\.current \+= 1;/,
    /lockEpochRef\.current \+= 1;/,
    /clearReceiptOverlay\(\);/,
    /applyMessages\(\[\]\);/,
    /setMessageMenuTarget\(null\);/,
    /setMenuLayout\(null\);/,
    /setFocusedMessageId\(null\);/,
    /setViewer\(null\);/,
    /historyComplete\.current = false;/,
    /lastMessageId\.current = "";/,
    /setHasMore\(false\);/,
    /void loadInitial\(\);/,
  ]) {
    assert.match(discard, pattern);
  }
  assert.match(
    chat,
    /const applyMessages = useCallback\([\s\S]*?const pendingItems = outboxQueue\.itemsFor\(peer\);[\s\S]*?rememberPersistedOutboxBody\(plaintextCache, peer, message, item\);[\s\S]*?outboxQueue\.syncMessages\(peer, next\);/,
  );
  assert.ok(
    chat.indexOf("rememberPersistedOutboxBody(plaintextCache") <
      chat.indexOf("outboxQueue.syncMessages(peer, next)"),
    "cache seeding happens before the outbox drops the matched item",
  );

  assert.match(
    chat,
    /async function blockPeer\(\): Promise<void> \{[\s\S]*?await core\.blockAdd\(\{ address \}\);\s*clearPeerOnBlock\(address\);\s*setBlockConfirm\(false\);\s*settlePeerBlocked\(false\);/,
  );
  assert.match(
    chat,
    /function messageCopyText\(message: Message\): string \{\s*if \(autoDecryptOn\) \{\s*return message\.text \?\? "";\s*\}\s*const cached = plaintextCache\.peek\(\s*addressRef\.current,\s*message\.id,\s*message\.clientId,\s*\);\s*return cached\?\.text \?\? message\.text \?\? "";\s*\}/,
  );
  assert.match(
    chat,
    /const messageMenuCopyText =\s*messageMenuTarget\?\.kind === "message"\s*\? messageCopyText\(messageMenuTarget\.message\)\s*: messageMenuTarget\?\.kind === "outbox"\s*\? \(messageMenuTarget\.item\.text \?\? ""\)\s*: "";/,
  );
  assert.match(chat, /async function copyMessage\(message: Message\) \{\s*const text = messageCopyText\(message\);/);
  const copyStart = chat.indexOf("async function copyMessage(message: Message) {");
  const emptyGuard = chat.indexOf("if (!text.trim())", copyStart);
  const writeCall = chat.indexOf("clipboard.writeText(text)", copyStart);
  assert.ok(emptyGuard > copyStart && writeCall > emptyGuard);
  const guardBlock = chat.slice(emptyGuard, writeCall);
  assert.match(guardBlock, /closeMessageMenu\(\);\s*return;/);
  assert.doesNotMatch(guardBlock, /setMessageToast/);

  assert.match(
    chat,
    /function effectiveMessageForViewer\(message: Message\): Message \{[\s\S]*?const body = plaintextCache\.peek\([\s\S]*?kind: body\.kind,[\s\S]*?attachments: body\.attachments/,
  );
  assert.match(
    chat,
    /function effectiveMessageForViewer\(message: Message\): Message \{[\s\S]*?body\.replyTo !== undefined \? \{ replyTo: body\.replyTo \} : \{\}/,
  );
  assert.match(chat, /buildViewerEntries\(\s*messages\.map\(effectiveMessageForViewer\),/);
  assert.match(
    chat,
    /for \(const message of matched\) \{\s*for \(const attachment of effectiveMessageForViewer\(message\)\.attachments \?\?\s*\[\]\) \{/,
  );
  assert.match(
    chat,
    /const rawOwner = messages\.find\(\(item\) => item\.id === entry\.key\);\s*const owner = rawOwner\s*\?\s*effectiveMessageForViewer\(rawOwner\)\s*:\s*undefined;/,
  );
  assert.match(
    chat,
    /function focusRevealedRow\(messageId: string\) \{\s*requestAnimationFrame\(\(\) => \{\s*const row = document\.getElementById\(messageDomId\(messageId\)\);\s*const bubble = row\?\.querySelector<HTMLElement>\("\.msg"\);\s*const target = bubble \?\? row;\s*target\?\.focus\(\);/,
  );
  // No page-level delayed-decrypt cache subscription or lock clear bypass.
  assert.doesNotMatch(chat, /bindDelayedDecryptLifecycle|clearAllOnWipe|plaintextCache\.clear/);
  assert.match(styles, /\.msg-row\.msg-target \.msg,\s*\.msg-row\.msg-target \.msg-envelope \{/);
  assert.match(
    styles,
    /\.msg-row:has\(\.msg\.system\) \{\s*width: 100%;\s*max-width: 100%;\s*\}\s*\.msg-row:has\(\.msg\.system\) \.msg-meta \{\s*display: none;\s*\}/,
  );
  assert.match(envelope, /role="status" aria-live="polite"/);
});

test("RequestsScreen uses request.filtered and compact Gate for sealed previews", () => {
  assert.ok(!requests.includes("isPossibleSpam"));
  assert.ok(!requests.includes("spamFilter"));
  assert.match(
    requests,
    /const folded =\s*!revealed\.has\(request\.id\) && request\.filtered;/,
  );
  assert.match(
    requests,
    /import \{\s*bindAutoDecryptSetting,\s*clearPeerOnBlock,\s*MessageBodyGate,\s*plaintextCache,\s*\} from "\.\/delayedDecrypt\/index\.ts";/,
  );
  assert.equal((requests.match(/<MessageBodyGate/g) ?? []).length, 1);
  assert.equal((requests.match(/<\/MessageBodyGate>/g) ?? []).length, 1);
  assert.match(
    requests,
    /const showDelayedPreview =\s*!folded && !autoDecryptOn && delayedPreviewId !== "";/,
  );
  // Closed state never falls back to a raw preview when previewMessageId is
  // missing; the fallback uses it only while auto-decrypt is on.
  assert.match(
    requests,
    /const fallbackPreview = autoDecryptOn\s*\?\s*request\.preview\s*:\s*undefined;/,
  );
  assert.match(requests, /const quoteRefs = useRef\(new Map<string, HTMLDivElement>\(\)\);/);
  const gateStart = requests.indexOf("<MessageBodyGate");
  const gateEnd = requests.indexOf("</MessageBodyGate>", gateStart);
  assert.ok(gateStart > 0 && gateEnd > gateStart);
  const gate = requests.slice(gateStart, gateEnd);
  assert.match(gate, /address=\{request\.peer\}/);
  assert.match(gate, /id: delayedPreviewId,/);
  assert.match(gate, /sealed: true,/);
  assert.match(gate, /kind: "text",/);
  assert.match(gate, /core=\{core\}/);
  assert.match(gate, /setting=\{autoDecryptSetting\}/);
  assert.match(gate, /compact/);
  assert.match(gate, /onRevealed=\{\(\) => \{/);
  assert.match(gate, /requestAnimationFrame\(\(\) => \{/);
  assert.match(gate, /quoteRefs\.current\.get\(request\.id\)\?\.focus\(\)/);
  assert.match(gate, /\{\(body\) => \(/);
  assert.match(gate, /tabIndex=\{-1\}/);
  assert.match(gate, /quoteRefs\.current\.set\(request\.id, node\)/);
  assert.match(gate, /requestCardBody\(\s*body\?\.text,/);
  assert.doesNotMatch(gate, /request\.preview\b/);
  assert.doesNotMatch(gate, /setRequests|setRevealed|useState|plaintextCache\.remember/);
  assert.match(requests, /className="req-quote envelope-slot"/);
  assert.match(styles, /\.req-quote\.envelope-slot \{\s*background: transparent;\s*padding: 0;\s*\}/);

  // Before Show, folded cards never enter the Gate branch; after Show with
  // auto-decrypt off they still render the Gate, not the raw preview.
  const cardStart = requests.indexOf("{sorted.map((request) => {");
  const cardEnd = requests.indexOf("<div className=\"req-actions\">", cardStart);
  const quoteStart = requests.indexOf("{showDelayedPreview ? (", cardStart);
  assert.ok(quoteStart > cardStart && quoteStart < cardEnd);
  const fallbackStart = requests.indexOf(") : (", quoteStart);
  const fallback = requests.slice(fallbackStart, cardEnd);
  assert.match(fallback, /requestCardBody\(\s*fallbackPreview,/);
  assert.match(fallback, /folded,/);
  assert.doesNotMatch(fallback, /request\.preview/);
  assert.equal((requests.match(/\.\s*preview\b/g) ?? []).length, 1);

  assert.match(
    requests,
    /const refreshEpoch = refreshEpochRef\.current;/,
  );
  assert.match(
    requests,
    /const list = await core\.requestList\(\);\s*if \(!mounted\.current \|\| refreshEpoch !== refreshEpochRef\.current\) \{\s*return;\s*\}/,
  );
  assert.match(
    requests,
    /const discardRequestsForAutoDecryptChange = useCallback\(\(\) => \{\s*refreshEpochRef\.current \+= 1;\s*requestsRef\.current = \[\];\s*setRequests\(\[\]\);\s*setPhase\("loading"\);\s*setErrorCode\(""\);\s*setRevealed\(new Set\(\)\);\s*plaintextCache\.clearAll\(\);\s*\}, \[\]\);/,
  );
  const toggleEffect = slice(
    requests,
    "const wasLoaded = autoDecryptLoadedRef.current;",
    "  const retryConnection = useCallback(",
  );
  assert.match(toggleEffect, /if \(!wasLoaded \|\| previousEffective === autoDecryptOn\) \{\s*return;\s*\}/);
  assert.match(toggleEffect, /discardRequestsForAutoDecryptChange\(\);\s*void refresh\(true\);/);
  assert.match(
    requests,
    /function removePeerRequest\(peer: string\) \{\s*clearPeerOnBlock\(peer\);/,
  );
  // Accept/report/reject actions stay intact.
  assert.equal(requests.match(/setReportPeer\(request\.peer\)/g)?.length, 2);
  assert.match(requests, /request\.filtered/);
});

test("KeelApp owns the single lifecycle wiring and clears on lock/wipe paths", () => {
  assert.match(
    keelApp,
    /import \{\s*bindAutoDecryptSetting,\s*bindDelayedDecryptLifecycle,\s*clearAllOnWipe,\s*createPeerCacheReconciler,\s*\} from "\.\/delayedDecrypt\/index\.ts";/,
  );
  assert.match(
    keelApp,
    /const delayedDecryptSetting = useMemo\(\s*\(\) => bindAutoDecryptSetting\(core\),\s*\[core\],\s*\);\s*useEffect\(\(\) => \{\s*void delayedDecryptSetting\.load\(\);\s*\}, \[delayedDecryptSetting\]\);/,
  );
  assert.equal(
    (keelApp.match(/bindDelayedDecryptLifecycle\(/g) ?? []).length,
    1,
  );
  const lifecycleAt = keelApp.indexOf("const stopDelayedDecrypt = bindDelayedDecryptLifecycle(core, {");
  const stopsAt = keelApp.indexOf("const stops = [", lifecycleAt);
  const appLockedAt = keelApp.indexOf('core.subscribeUiEvent("app-locked"', lifecycleAt);
  const softLockedAt = keelApp.indexOf('core.subscribeUiEvent("soft-locked"', lifecycleAt);
  assert.ok(lifecycleAt > 0 && stopsAt > lifecycleAt && appLockedAt > stopsAt);
  assert.ok(softLockedAt > appLockedAt);
  const lifecycleCall = keelApp.slice(lifecycleAt, stopsAt);
  assert.match(
    lifecycleCall,
    /onRelationUpdated: \(\) => \{\s*void reconcileDelayedDecryptPeers\(\);\s*\},/,
  );
  assert.match(
    lifecycleCall,
    /onRequestUpdated: \(\) => \{\s*void reconcileDelayedDecryptPeers\(\);\s*\},/,
  );
  assert.match(
    keelApp,
    /const delayedDecryptReconciler = useMemo\(\s*\(\) => createPeerCacheReconciler\(core\),\s*\[core\],\s*\);\s*const reconcileDelayedDecryptPeers = useCallback\(async \(\) => \{\s*await delayedDecryptReconciler\.reconcile\(\);\s*\}, \[delayedDecryptReconciler\]\);/,
  );
  // Startup load is retried once boot/vault become usable or the terminal
  // invalidation gate clears, instead of relying on the hidden Settings tab.
  assert.match(
    keelApp,
    /const delayedDecryptGateRef = useRef\(\{\s*bootReady: false,\s*vaultInteractive: false,\s*sessionInvalidated,\s*\}\);/,
  );
  assert.match(
    keelApp,
    /const becameUsable =\s*\(!previous\.bootReady && next\.bootReady\) \|\|\s*\(!previous\.vaultInteractive && next\.vaultInteractive\) \|\|\s*\(previous\.sessionInvalidated && !next\.sessionInvalidated\);\s*if \(becameUsable\) \{\s*void delayedDecryptSetting\.load\(\);\s*\}/,
  );
  assert.match(
    keelApp,
    /\}, \[boot, delayedDecryptSetting, sessionInvalidated, unlockedNow\]\);/,
  );
  assert.match(
    keelApp,
    /return \(\) => \{\s*stopDelayedDecrypt\(\);\s*for \(const stop of stops\) \{\s*stop\(\);\s*\}\s*\};/,
  );

  const reset = slice(
    keelApp,
    "function resetAfterErase() {",
    "clearPendingPushTarget();",
  );
  assert.match(reset, /function resetAfterErase\(\) \{\s*clearAllOnWipe\(\);/);
  const duress = slice(
    keelApp,
    "onResetToOnboarding={() => {",
    "onboardingCreatedRef.current = false;",
  );
  assert.match(duress, /clearAllOnWipe\(\);/);
  const terminal = slice(
    keelApp,
    'if (state === "uninitialized") {',
    'dispatch({ type: "status", state: "locked" });',
  );
  assert.match(terminal, /clearAllOnWipe\(\);/);
  assert.match(
    keelApp,
    /const applyVaultStatus = useCallback\(\(status: VaultStatus\) => \{\s*if \(status\.state === "locked"\) \{\s*clearAllOnWipe\(\);\s*\}\s*setVaultStatus\(status\);/,
  );
  assert.match(
    vaultLock,
    /export async function lockVault\(core: VaultLockCore\): Promise<void> \{\s*\/\/[\s\S]*?clearAllOnWipe\(\);\s*try \{/,
  );

  // Pages do not subscribe the delayed-decrypt lifecycle; cache clears on
  // delete/block are single call sites on success paths.
  assert.ok(!settingsScreen.includes("bindDelayedDecryptLifecycle"));
  assert.ok(!requests.includes("bindDelayedDecryptLifecycle"));
  assert.ok(!chatsScreen.includes("bindDelayedDecryptLifecycle"));
  assert.ok(!chat.includes("bindDelayedDecryptLifecycle"));
  assert.match(
    chatsScreen,
    /await enqueueAddressCommand\(key, \(\) =>\s*localDeleteCommand\(snapshot\.address\),?\s*\);[\s\S]*?clearPeerOnLocalDelete\(snapshot\.address\);[\s\S]*?finishDeleteCleanupForAddress\(deleteCleanup, true\);/,
  );
  assert.match(
    reportSheet,
    /demoBlock\s*\?\s*async \(peer\) => \{\s*await demoBlock\(peer\);\s*clearPeerOnBlock\(peer\);\s*\}\s*:\s*typeof blockAdd === "function"\s*\?\s*async \(peer\) => \{\s*await blockAdd\(\{ address: peer \}\);\s*clearPeerOnBlock\(peer\);\s*\}\s*:\s*undefined,/,
  );
});
