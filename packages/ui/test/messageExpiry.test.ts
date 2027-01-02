import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  createMessageExpiryStore,
  type MessageExpiryEvent,
} from "../src/messageExpiry.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";

function read(name: string): string {
  return readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
}

const sync = read("useIncrementalSync.ts");
const chat = read("ChatScreen.tsx");
const chats = read("ChatsScreen.tsx");

test("messageExpiry delivers split events in order and dedupes ids across events", () => {
  const store = createMessageExpiryStore();
  const received: MessageExpiryEvent[] = [];
  store.subscribe((event) => received.push(event));

  const first = store.record({
    messageIds: ["m1", "m1", " "],
    mediaIds: ["a1", "a1"],
  });
  assert.deepEqual(first, { messageIds: ["m1"], mediaIds: ["a1"] });

  // Same message id again in a later media chunk: only fresh media is kept,
  // and the event is still delivered (split events must not be coalesced away).
  const second = store.record({
    messageIds: ["m1", "m2"],
    mediaIds: ["a2"],
  });
  assert.deepEqual(second, { messageIds: ["m2"], mediaIds: ["a2"] });

  // A duplicate message id whose media chunk is all new still notifies cleanup.
  const third = store.record({ messageIds: ["m1"], mediaIds: ["a3"] });
  assert.deepEqual(third, { messageIds: [], mediaIds: ["a3"] });

  // Fully duplicate payloads produce no listener side effect at all.
  assert.equal(store.record({ messageIds: ["m1"], mediaIds: ["a3"] }), null);
  assert.equal(received.length, 3);
  assert.deepEqual(store.record({ messageIds: ["m1"] }), null);
  assert.equal(received.length, 3);

  assert.deepEqual(
    received.map((event) => event.messageIds),
    [["m1"], ["m2"], []],
  );
  assert.deepEqual(
    received.map((event) => event.mediaIds),
    [["a1"], ["a2"], ["a3"]],
  );
});

test("messageExpiry ignores invalid or empty messageIds and allows empty mediaIds", () => {
  const store = createMessageExpiryStore();
  const received: MessageExpiryEvent[] = [];
  store.subscribe((event) => received.push(event));

  for (const payload of [
    null,
    undefined,
    "raw",
    {},
    { messageIds: [] },
    { messageIds: [], mediaIds: ["a1"] },
    { messageIds: [""] },
    { messageIds: ["   "] },
    { messageIds: [1, null] },
  ]) {
    assert.equal(store.record(payload), null);
  }
  assert.equal(received.length, 0);
  assert.equal(store.isMessageExpired("m1"), false);
  assert.equal(store.isMediaExpired("a1"), false);

  // mediaIds may be empty; an absent/invalid mediaIds list also degrades to [].
  assert.deepEqual(store.record({ messageIds: ["m1"], mediaIds: [] }), {
    messageIds: ["m1"],
    mediaIds: [],
  });
  assert.deepEqual(store.record({ messageIds: ["m2"] }), {
    messageIds: ["m2"],
    mediaIds: [],
  });
  assert.equal(received.length, 2);
});

test("messageExpiry keeps cumulative snapshots and resets on logout", () => {
  const store = createMessageExpiryStore();
  const firstSnapshot = store.getSnapshot();
  assert.equal(firstSnapshot.version, 0);

  store.record({ messageIds: ["m1"], mediaIds: ["a1"] });
  const secondSnapshot = store.getSnapshot();
  assert.notEqual(secondSnapshot, firstSnapshot);
  assert.equal(firstSnapshot.messageIds.size, 0);
  assert.equal(secondSnapshot.messageIds.has("m1"), true);
  assert.equal(secondSnapshot.mediaIds.has("a1"), true);
  assert.equal(store.isMessageExpired("m1"), true);
  assert.equal(store.isMediaExpired("a1"), true);

  store.record({ messageIds: ["m2"] });
  assert.equal(secondSnapshot.messageIds.has("m2"), false);
  assert.equal(store.getSnapshot().messageIds.has("m2"), true);

  store.reset();
  assert.equal(store.getSnapshot().messageIds.size, 0);
  assert.equal(store.getSnapshot().mediaIds.size, 0);
  assert.equal(store.isMessageExpired("m1"), false);
  assert.equal(store.isMediaExpired("a1"), false);

  // Subscriptions survive reset and see fresh ids afterwards.
  const received: MessageExpiryEvent[] = [];
  const unsubscribe = store.subscribe((event) => received.push(event));
  store.record({ messageIds: ["m1"], mediaIds: ["a1"] });
  unsubscribe();
  store.record({ messageIds: ["m2"] });
  assert.deepEqual(received, [{ messageIds: ["m1"], mediaIds: ["a1"] }]);
});

test("messageExpiry isolates throwing listeners from later subscribers", () => {
  const store = createMessageExpiryStore();
  const received: string[] = [];
  store.subscribe(() => {
    throw new Error("consumer failed");
  });
  store.subscribe((event) => received.push(...event.messageIds));
  assert.deepEqual(store.record({ messageIds: ["m1"] }), {
    messageIds: ["m1"],
    mediaIds: [],
  });
  assert.deepEqual(received, ["m1"]);
});

test("useIncrementalSync subscribes to expiry only while active without pulling or ticking", () => {
  const effectStart = sync.indexOf("  useEffect(() => {\n    if (!active) {");
  const expiryAt = sync.indexOf(
    'core.subscribeUiEvent("messages-expired"',
  );
  assert.ok(effectStart > 0 && expiryAt > effectStart);
  // Locked or signed-out sessions return before any subscription.
  assert.match(
    sync.slice(effectStart, expiryAt),
    /if \(!active\) \{\s*return;\s*\}/,
  );
  const handlerStart = expiryAt;
  const handlerEnd = sync.indexOf("}),", handlerStart);
  assert.ok(handlerEnd > handlerStart);
  const handler = sync.slice(handlerStart, handlerEnd);
  assert.match(handler, /recordMessagesExpired\(payload\)/);
  const expiryHandler = handler.slice(handler.indexOf("=>"));
  assert.doesNotMatch(expiryHandler, /\brun\(|\bsetTick\(|syncPull|syncCursor/);
  // Logout clears the expiry store with the cursor.
  assert.match(
    sync,
    /if \(!payload\.loggedIn\) \{\s*syncCursor\.clear\(\);\s*messageExpiry\.reset\(\);\s*return;\s*\}/,
  );
});

test("devCoreClient accepts only contract-shaped messages-expired payloads", () => {
  const target = new EventTarget();
  const holder = globalThis as unknown as { window?: unknown };
  const previousWindow = holder.window;
  holder.window = target;
  const core = createDevCoreClient();
  try {
    const received: unknown[] = [];
    core.subscribeUiEvent("messages-expired", (payload) => {
      received.push(payload);
    });
    const send = (payload: unknown) => {
      target.dispatchEvent(
        new CustomEvent("keel:dev-event", {
          detail: { name: "messages-expired", payload },
        }),
      );
    };
    send({ messageIds: ["m1"], mediaIds: ["a1"] });
    send({ messageIds: ["m2"], mediaIds: [] });
    send({ messageIds: [], mediaIds: [] });
    send({ messageIds: [], mediaIds: ["a1"] });
    send({ messageIds: ["m3"] });
    send({ messageIds: [""], mediaIds: [] });
    send({ messageIds: ["   "], mediaIds: [] });
    send({ messageIds: ["m1"], mediaIds: ["  "] });
    send({ messageIds: [1], mediaIds: [] });
    send({ messageIds: ["m1"], mediaIds: ["a1"], addresses: ["kl1peer"] });
    send({ messageIds: ["m1"], mediaIds: ["a1"], peer: "kl1peer" });
    send({ messageIds: ["m1"], mediaIds: ["a1"], text: "hello" });
    send(null);
    assert.deepEqual(received, [
      { messageIds: ["m1"], mediaIds: ["a1"] },
      { messageIds: ["m2"], mediaIds: [] },
    ]);
  } finally {
    core.dispose();
    if (previousWindow === undefined) {
      delete holder.window;
    } else {
      holder.window = previousWindow;
    }
  }
});

test("ChatScreen consumes expiry events synchronously without new-message side effects", () => {
  assert.match(
    chat,
    /import \{ messageExpiry, type MessageExpiryEvent \} from "\.\/messageExpiry\.ts";/,
  );
  assert.match(
    chat,
    /const expiredMessageIdsRef = useRef\(new Set<string>\(\)\);\s*const expiredMediaIdsRef = useRef\(new Set<string>\(\)\);/,
  );
  const start = chat.indexOf("const onExpired = (event: MessageExpiryEvent) => {");
  const end = chat.indexOf("return messageExpiry.subscribe(onExpired);", start);
  assert.ok(start > 0 && end > start);
  const handler = chat.slice(start, end);
  assert.match(
    handler,
    /^const onExpired = \(event: MessageExpiryEvent\) => \{\s*if \(!mounted\.current \|\| !vaultInteractiveRef\.current\) \{\s*return;\s*\}/,
  );
  assert.match(handler, /eventMessages\.has\(message\.id\)/);
  assert.match(handler, /const localHit = matched\.length > 0;/);
  // Attachments from deleted messages join the media tombstone set as backup.
  assert.match(
    handler,
    /attachment\.mediaId\);\s*if \(attachment\.previewMediaId\) \{\s*expiredMediaIdsRef\.current\.add\(attachment\.previewMediaId\);/,
  );
  assert.match(handler, /applyMessages\(remaining\)/);
  assert.match(handler, /setFocusedMessageId\(\(current\) =>\s*current && expiredMessages\.has\(current\) \? null : current/);
  // Voice stops for an expired message or a missing message of this chat.
  assert.match(
    handler,
    /owner\.address === addressRef\.current &&\s*!remaining\.some\(\(message\) => message\.id === owner\.messageId\)/,
  );
  assert.match(handler, /stopActiveVoice\(\);/);
  assert.match(handler, /stopActiveVoiceEverywhere\(\);/);
  // Viewer closes through the guarded focus-return path.
  assert.match(handler, /viewerClosedAt\.current = Date\.now\(\);\s*viewerRef\.current = null;\s*setViewer\(null\);\s*restoreViewerFocus\(entry\?\.key, \{ removed: true \}\);/);
  // Downloads, queue, modes, seeds drop expired media/messages.
  assert.match(handler, /startedDownloads\.current\.delete\(mediaId\);\s*downloadModes\.current\.delete\(mediaId\);/);
  assert.match(handler, /downloadQueue\.current = downloadQueue\.current\.filter\(\s*\(id\) => !expiredMedia\.has\(id\)/);
  assert.match(handler, /setDownloads\(/);
  assert.match(handler, /localMedia\.current\.delete\(messageId\)/);
  assert.match(handler, /setStaleSeeds\(/);
  // Only a locally loaded message id triggers a thread refresh; no profile
  // refresh or new-message handling belongs to expiry.
  assert.match(handler, /if \(localHit\) \{\s*void refreshMessages\(\);\s*\}/);
  assert.doesNotMatch(handler, /refreshPeerProfile|message-received|onRead/);
  assert.match(
    chat,
    /messageExpiry\.subscribe\(onExpired\)/,
  );
  assert.match(chat, /interface ActiveVoiceOwner extends ActiveVoiceHandle \{[\s\S]*?address: string;/);
  assert.match(
    chat,
    /activeVoiceOwner = \{\s*\.\.\.handle,\s*address: addressRef\.current,/,
  );
});

test("ChatScreen guards in-flight reads and downloads against expired ids", () => {
  // Refresh: page rows filter, merge options and ack all use the filtered page.
  const refreshStart = chat.indexOf("const refreshMessages = useCallback");
  const refreshEnd = chat.indexOf("refreshMessagesRef.current = () =>", refreshStart);
  const refresh = chat.slice(refreshStart, refreshEnd);
  assert.match(
    refresh,
    /const pageMessages =\s*expiredIds\.size > 0\s*\? page\.messages\.filter\(\(message\) => !expiredIds\.has\(message\.id\)\)\s*: page\.messages;/,
  );
  assert.match(
    refresh,
    /mergeMessages\(messagesRef\.current, pageMessages, \{\s*hasMore: page\.hasMore,\s*expiredIds,\s*\}\)/,
  );
  assert.match(refresh, /ackInbound\(pageMessages\)/);

  // Earlier pages pass expiredIds into mergeOlderMessages.
  const earlierStart = chat.indexOf("async function fetchEarlierPage(");
  const earlierEnd = chat.indexOf("async function loadEarlier()", earlierStart);
  const earlier = chat.slice(earlierStart, earlierEnd);
  assert.match(
    earlier,
    /mergeOlderMessages\(messagesRef\.current, page\.messages, \{\s*expiredIds: expiredMessageIdsRef\.current,\s*\}\)/,
  );

  // Downloads: entry gate, progress/then/catch guards, queue skip, finally skip.
  const startDownload = chat.indexOf("function startDownload(");
  const startBody = chat.slice(startDownload, chat.indexOf("function runDownload", startDownload));
  assert.match(
    startBody,
    /!media \|\|\s*expiredMediaIdsRef\.current\.has\(mediaId\) \|\|\s*startedDownloads\.current\.has\(mediaId\)/,
  );
  const runStart = chat.indexOf("function runDownload(mediaId: string)");
  const runEnd = chat.indexOf("function retryDownload", runStart);
  const run = chat.slice(runStart, runEnd);
  assert.match(run, /^function runDownload\(mediaId: string\) \{\s*if \(!media \|\| expiredMediaIdsRef\.current\.has\(mediaId\)\) \{\s*return;\s*\}/);
  assert.match(run, /void transfer\(\(fraction, stage\) => \{\s*if \(!mounted\.current \|\| expiredMediaIdsRef\.current\.has\(mediaId\)\) \{\s*return;\s*\}/);
  assert.match(run, /\.then\(\(result\) => \{\s*if \(!mounted\.current \|\| expiredMediaIdsRef\.current\.has\(mediaId\)\) \{\s*return;\s*\}/);
  assert.match(run, /\.catch\(\(failure\) => \{\s*if \(expiredMediaIdsRef\.current\.has\(mediaId\)\) \{\s*return;\s*\}/);
  assert.match(run, /while \(next && expiredMediaIdsRef\.current\.has\(next\)\) \{\s*next = downloadQueue\.current\.shift\(\);/);
});

test("ChatScreen fallback closes voice and viewer when the refreshed list drops them", () => {
  const start = chat.indexOf("Fallback after any list change");
  const end = chat.indexOf("}, [address, messages]);", start);
  assert.ok(start > 0 && end > start);
  const fallback = chat.slice(start, end);
  assert.match(fallback, /if \(!vaultInteractiveRef\.current\) \{\s*return;\s*\}/);
  assert.match(fallback, /owner\.address === addressRef\.current &&\s*!ids\.has\(owner\.messageId\)/);
  assert.match(fallback, /mediaIds\.add\(attachment\.mediaId\)/);
  assert.match(fallback, /!ids\.has\(entry\.key\) \|\| expiredMessages\.has\(entry\.key\)/);
  assert.match(fallback, /expiredMedia\.has\(entry\.mediaId\) \|\| !mediaIds\.has\(entry\.mediaId\)/);
  assert.match(fallback, /viewerClosedAt\.current = Date\.now\(\);\s*viewerRef\.current = null;\s*setViewer\(null\);\s*restoreViewerFocus\(entry\?\.key, \{ removed: true \}\);/);
  // When the trigger row is gone, focus returns to a stable control only if
  // nothing else took focus meanwhile.
  const restoreStart = chat.indexOf("function restoreViewerFocus(");
  const restoreEnd = chat.indexOf("// Long press (touch/pen)", restoreStart);
  const restore = chat.slice(restoreStart, restoreEnd);
  assert.match(
    restore,
    /options: \{ removed\?: boolean; preferTrigger\?: boolean \} = \{\}/,
  );
  assert.match(restore, /const preferTrigger =/);
  assert.match(restore, /const candidates = preferTrigger/);
  assert.match(
    restore,
    /if \(!options\.removed && !triggerDisconnected\) \{\s*return;\s*\}/,
  );
  assert.match(restore, /if \(active && active !== document\.body\) \{\s*return;\s*\}/);
  assert.match(restore, /draftRef\.current/);
  assert.match(restore, /headerButtonRef\.current/);
});

test("ChatScreen loadInitial clears earlier-page busy and error state", () => {
  const start = chat.indexOf("const loadInitial = useCallback");
  const end = chat.indexOf("const list = await refreshMessages(true);", start);
  const body = chat.slice(start, end);
  assert.match(body, /setLoadingEarlier\(false\);\s*setEarlierError\(""\);/);
});

test("ChatsScreen refreshes the list from the expiry store without message side effects", () => {
  assert.match(chats, /import \{ messageExpiry \} from "\.\/messageExpiry\.ts";/);
  assert.match(
    chats,
    /messageExpiry\.subscribe\(\(\) => \{\s*void refreshList\(\);\s*\}\)/,
  );
  const start = chats.indexOf("messageExpiry.subscribe");
  const end = chats.indexOf("}),", start);
  const handler = chats.slice(start, end);
  assert.doesNotMatch(handler, /notify|sound|unread|message-received/);
  // Row unread tolerates degraded summaries.
  assert.match(chats, /const unread = conversationUnread\(conversation\.unread\);/);
});
