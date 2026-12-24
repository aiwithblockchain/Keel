import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function read(name: string): string {
  return readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
}

const keel = read("KeelApp.tsx");
const tabs = read("AppTabs.tsx");
const chat = read("ChatScreen.tsx");

test("KeelApp derives vaultInteractive from vaultUi and threads it to ChatScreen", () => {
  // unlockedNow is the network-gate unlock projection over vaultUi: vault
  // unlocked and no hard/soft/failed lock.
  assert.match(
    keel,
    /const unlockedNow =\s*!sessionInvalidated &&\s*!deleteGateBlocking &&\s*isNetworkGateUnlocked\(\{\s*bootReady: boot === "ready",\s*vaultState: vaultUi\.vault,\s*locked: vaultUi\.lock !== null,\s*\}\);/,
  );
  assert.match(keel, /<AppTabs[\s\S]*?vaultInteractive=\{unlockedNow\}[\s\S]*?\/>/);
  // AppTabs accepts it fail-closed and forwards it into ChatScreen.
  assert.match(tabs, /vaultInteractive = false,/);
  assert.match(tabs, /vaultInteractive\?: boolean;/);
  assert.match(tabs, /<ChatScreen[\s\S]*?vaultInteractive=\{vaultInteractive\}[\s\S]*?\/>/);
  // ChatScreen defaults to false when a caller omits it.
  assert.match(chat, /vaultInteractive = false,/);
  assert.match(chat, /vaultInteractive\?: boolean;/);
  assert.match(
    chat,
    /const vaultInteractiveRef = useRef\(vaultInteractive\);\s*vaultInteractiveRef\.current = vaultInteractive;/,
  );
  assert.match(chat, /const lockEpochRef = useRef\(0\);/);
});

test("ChatScreen starts appActive from the platform state", () => {
  assert.match(chat, /const appActive = useRef\(platform\.getAppState\(\) === "active"\);/);
  assert.doesNotMatch(chat, /const appActive = useRef\(true\);/);
});

test("refreshMessages is fail-closed before, during and after a lock", () => {
  const start = chat.indexOf("const refreshMessages = useCallback");
  const end = chat.indexOf("refreshMessagesRef.current = () =>", start);
  assert.ok(start > 0 && end > start);
  const body = chat.slice(start, end);
  // Refuses to even call messageList while locked.
  const gateAt = body.indexOf("if (!vaultInteractiveRef.current)");
  const listAt = body.indexOf("core.messageList(");
  assert.ok(gateAt >= 0 && listAt > gateAt, "vault gate precedes messageList");
  assert.match(body, /const lockEpoch = lockEpochRef\.current;/);
  // Post-await re-check before applyMessages / ackInbound.
  const postAwait = body.slice(body.indexOf("const page = await core.messageList("));
  const discardAt = postAwait.indexOf("lockEpochRef.current !== lockEpoch");
  const applyAt = postAwait.indexOf("applyMessages(next)");
  const ackAt = postAwait.indexOf("ackInbound(pageMessages)");
  assert.ok(discardAt > 0 && applyAt > discardAt && ackAt > applyAt);
  assert.match(postAwait, /!mounted\.current \|\|[\s\S]*?!vaultInteractiveRef\.current \|\|[\s\S]*?lockEpochRef\.current !== lockEpoch/);
  // markRead checks gate, epoch, app state and document visibility.
  assert.match(
    body,
    /vaultInteractiveRef\.current &&\s*lockEpochRef\.current === lockEpoch &&\s*appActive\.current &&\s*platform\.getAppState\(\) === "active" &&\s*isDocumentVisible\(\)/,
  );
  // A late markRead result after a lock must not notify read.
  const thenStart = body.indexOf(".then(() => {");
  assert.ok(thenStart > 0);
  const thenBlock = body.slice(thenStart, body.indexOf(".catch(", thenStart));
  assert.match(
    thenBlock,
    /!mounted\.current \|\|\s*!vaultInteractiveRef\.current \|\|\s*lockEpochRef\.current !== lockEpoch/,
  );
  assert.ok(thenBlock.indexOf("lockEpochRef.current !== lockEpoch") < thenBlock.indexOf("readNotified.current = true"));
  // Catch path also drops lock-interrupted failures.
  assert.match(body, /catch \(failure\) \{\s*if \(\s*!mounted\.current \|\|\s*!vaultInteractiveRef\.current \|\|\s*lockEpochRef\.current !== lockEpoch/);
});

test("lock events bump the epoch and unlocking refreshes once", () => {
  assert.match(
    chat,
    /core\.subscribeUiEvent\("app-locked", \(\) => \{\s*stopActiveVoiceRef\.current\(\);\s*lockEpochRef\.current \+= 1;/,
  );
  assert.match(
    chat,
    /core\.subscribeUiEvent\("soft-locked", \(\) => \{\s*stopActiveVoiceRef\.current\(\);\s*lockEpochRef\.current \+= 1;/,
  );
  // The unlock effect restores phase via loadInitial and is declared after it.
  const loadInitialAt = chat.indexOf("const loadInitial = useCallback");
  const unlockAt = chat.indexOf("const wasInteractive = previousVaultInteractive.current;");
  assert.ok(loadInitialAt > 0 && unlockAt > loadInitialAt);
  assert.match(
    chat,
    /const wasInteractive = previousVaultInteractive\.current;\s*previousVaultInteractive\.current = vaultInteractive;\s*if \(!wasInteractive && vaultInteractive\) \{\s*void loadInitial\(\);/,
  );
  const unlockBody = chat.slice(unlockAt, chat.indexOf("}, [vaultInteractive, loadInitial]);", unlockAt));
  assert.doesNotMatch(unlockBody, /refreshMessages/);
});

test("ChatScreen passes the page hasMore and expired ids into mergeMessages", () => {
  assert.match(
    chat,
    /const pageMessages =\s*expiredIds\.size > 0\s*\? page\.messages\.filter\(\(message\) => !expiredIds\.has\(message\.id\)\)\s*: page\.messages;/,
  );
  assert.match(
    chat,
    /mergeMessages\(messagesRef\.current, pageMessages, \{\s*hasMore: page\.hasMore,\s*expiredIds,\s*\}\)/,
  );
  // Older-page cursor logic is untouched and older pages filter expired ids too.
  assert.match(chat, /const beforeSeq = messagesRef\.current\[0\]\?\.localSeq;/);
  assert.match(
    chat,
    /mergeOlderMessages\(messagesRef\.current, page\.messages, \{\s*expiredIds: expiredMessageIdsRef\.current,\s*\}\)/,
  );
});

test("fetchEarlierPage refuses to read or apply while locked and across a lock", () => {
  const start = chat.indexOf("async function fetchEarlierPage(");
  const end = chat.indexOf("async function loadEarlier()", start);
  assert.ok(start > 0 && end > start);
  const body = chat.slice(start, end);
  const gateAt = body.indexOf("if (!vaultInteractiveRef.current)");
  const epochAt = body.indexOf("const lockEpoch = lockEpochRef.current;");
  const listAt = body.indexOf("core.messageList(");
  assert.ok(gateAt >= 0 && epochAt > gateAt && listAt > epochAt);
  const postAwait = body.slice(body.indexOf("const page = await core.messageList("));
  const discardAt = postAwait.indexOf("if (");
  const mergeAt = postAwait.indexOf("mergeOlderMessages(");
  assert.ok(discardAt >= 0 && mergeAt > discardAt);
  const guard = postAwait.slice(discardAt, mergeAt);
  assert.match(
    guard,
    /!mounted\.current \|\|\s*!vaultInteractiveRef\.current \|\|\s*lockEpochRef\.current !== lockEpoch/,
  );
  assert.ok(guard.indexOf("return false;") >= 0);
  assert.ok(postAwait.indexOf("applyMessages(") > mergeAt);
  assert.ok(postAwait.indexOf("setHasMore(") > mergeAt);
});

test("loadEarlier skips state updates when the lock gate is lost", () => {
  const start = chat.indexOf("async function loadEarlier()");
  const end = chat.indexOf("const locateEpoch", start) > 0 ? chat.indexOf("useEffect(", start) : -1;
  assert.ok(start > 0 && end > start);
  const body = chat.slice(start, end);
  const epochAt = body.indexOf("const lockEpoch = lockEpochRef.current;");
  const tryAt = body.indexOf("await fetchEarlierPage(beforeSeq);");
  assert.ok(epochAt > 0 && tryAt > epochAt);
  const catchAt = body.indexOf("} catch {");
  const errorAt = body.indexOf("setEarlierError(t.chat.retryEarlier);", catchAt);
  assert.ok(catchAt > tryAt && errorAt > catchAt);
  assert.match(
    body.slice(catchAt, errorAt),
    /mounted\.current &&\s*vaultInteractiveRef\.current &&\s*lockEpochRef\.current === lockEpoch/,
  );
  const finallyAt = body.indexOf("} finally {");
  const loadingAt = body.indexOf("setLoadingEarlier(false);", finallyAt);
  assert.ok(finallyAt > catchAt && loadingAt > finallyAt);
  assert.match(
    body.slice(finallyAt, loadingAt),
    /mounted\.current &&\s*vaultInteractiveRef\.current &&\s*lockEpochRef\.current === lockEpoch/,
  );
});

test("deep-link locate stops paging and focusing once the lock gate is lost", () => {
  const start = chat.indexOf("const locateEpoch = lockEpochRef.current;");
  assert.ok(start > 0);
  const end = chat.indexOf("}, [focus?.nonce, focus?.messageId, phase, address]);", start);
  assert.ok(end > start);
  const body = chat.slice(start, end);
  assert.match(
    body,
    /const locateStillAllowed = \(\) =>\s*!cancelled &&\s*mounted\.current &&\s*addressRef\.current === runAddress &&\s*vaultInteractiveRef\.current &&\s*lockEpochRef\.current === locateEpoch;/,
  );
  const loopAt = body.indexOf("while (locateStillAllowed())");
  assert.ok(loopAt > 0);
  // Re-checks before focusing, before fetching, and after the awaited page.
  const focusCheck = body.indexOf("if (!locateStillAllowed())", loopAt);
  const focusAt = body.indexOf("setFocusedMessageId(target);");
  assert.ok(focusCheck > loopAt && focusAt > focusCheck);
  const fetchAt = body.indexOf("await fetchEarlierPage(beforeSeq);");
  const beforeFetchCheck = body.lastIndexOf("if (!locateStillAllowed())", fetchAt);
  assert.ok(beforeFetchCheck > focusAt && beforeFetchCheck < fetchAt);
  const afterFetchCheck = body.indexOf("if (!locateStillAllowed())", fetchAt);
  assert.ok(afterFetchCheck > fetchAt);
});

test("chat metadata reads re-check the lock gate before setting state", () => {
  const guarded = (body: string, setter: string) => {
    const thenAt = body.indexOf(".then(");
    const setAt = body.indexOf(setter, thenAt);
    assert.ok(thenAt >= 0 && setAt > thenAt, `setter ${setter} follows .then`);
    const guard = body.slice(thenAt, setAt);
    assert.match(
      guard,
      /(!mounted\.current \|\|\s*!vaultInteractiveRef\.current \|\|\s*lockEpochRef\.current !== lockEpoch)|(mounted\.current[\s\S]*vaultInteractiveRef\.current[\s\S]*lockEpochRef\.current === lockEpoch)/,
    );
  };

  const profileStart = chat.indexOf("const refreshPeerProfile = useCallback");
  const profileEnd = chat.indexOf("}, [core, address]);", profileStart);
  assert.ok(profileStart > 0 && profileEnd > profileStart);
  const profile = chat.slice(profileStart, profileEnd);
  const profileGate = profile.indexOf("if (!vaultInteractiveRef.current)");
  const profileEpoch = profile.indexOf("const lockEpoch = lockEpochRef.current;");
  const profileCall = profile.indexOf("core\n      .peerProfileGet(");
  assert.ok(profileGate >= 0 && profileEpoch > profileGate && profileCall > profileEpoch);
  assert.match(
    profile.slice(profile.indexOf(".then(")),
    /!mounted\.current \|\|\s*!vaultInteractiveRef\.current \|\|\s*lockEpochRef\.current !== lockEpoch/,
  );
  guarded(profile, "setPeerProfile(next)");

  const blockStart = chat.indexOf("const refreshBlockState = useCallback");
  const blockEnd = chat.indexOf("}, [core, address]);", blockStart);
  assert.ok(blockStart > 0 && blockEnd > blockStart);
  const block = chat.slice(blockStart, blockEnd);
  const blockGate = block.indexOf("if (!vaultInteractiveRef.current)");
  const blockEpoch = block.indexOf("const lockEpoch = lockEpochRef.current;");
  const blockCall = block.indexOf(".blockList({ localOnly: true })");
  assert.ok(blockGate >= 0 && blockEpoch > blockGate && blockCall > blockEpoch);
  guarded(block, "setPeerBlocked(");

  const relationStart = chat.indexOf("let active = true;", chat.indexOf("useEffect(() => {\n    if (!vaultInteractiveRef.current)"));
  const relationEnd = chat.indexOf("}, [address, core, vaultInteractive]);", relationStart);
  assert.ok(relationStart > 0 && relationEnd > relationStart);
  const relation = chat.slice(relationStart, relationEnd);
  assert.match(relation, /const lockEpoch = lockEpochRef\.current;/);
  guarded(relation, "setRelation(row.relation)");

  const eventStart = chat.indexOf('core.subscribeUiEvent("relation-updated"');
  const eventEnd = chat.indexOf("}),", eventStart);
  assert.ok(eventStart > 0 && eventEnd > eventStart);
  const eventBody = chat.slice(eventStart, eventEnd);
  assert.match(
    eventBody,
    /if \(!vaultInteractiveRef\.current\) \{\s*return;\s*\}\s*const lockEpoch = lockEpochRef\.current;/,
  );
  guarded(eventBody, "setRelation(row.relation)");
});
