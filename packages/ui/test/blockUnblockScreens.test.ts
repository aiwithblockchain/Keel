import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(name: string): string {
  return readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
}

function slice(
  text: string,
  startMarker: string,
  endMarker: string,
  label: string,
): string {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, `${label}: start marker exists`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `${label}: end marker follows start`);
  return text.slice(start, end);
}

test("ChatScreen derives one assertive send alert from this conversation only", () => {
  const chat = source("ChatScreen.tsx");
  assert.match(
    chat,
    /import \{\s*blockedFailedAttemptKeys,\s*blockedSendNotice,\s*blockedSendNoticeText,\s*clearBlockedSuppression,\s*retryResultText,\s*\} from "\.\/blockedSend\.ts";/,
  );
  const notice = slice(
    chat,
    "const canonicalPeer = normalizePeerAddress(address);",
    "const draftState = composerTextState",
    "alert derivation",
  );
  assert.match(
    notice,
    /const alertMessages = messages\.filter\(\s*\(message\) => normalizePeerAddress\(message\.address\) === canonicalPeer,\s*\);/,
  );
  assert.match(
    notice,
    /const alertOutboxItems = outboxItems\.filter\(\s*\(item\) => normalizePeerAddress\(item\.to\) === canonicalPeer,\s*\);/,
  );
  assert.match(
    notice,
    /const mediaFlowFailure =\s*mediaFlow\.phase === "failed" && mediaFlow\.code !== "BLOCKED"\s*\? mediaFailureCopy\(mediaFlow\.code, t\.chat\.attachFailed, t\.chat\)\s*: "";/,
  );
  assert.match(
    notice,
    /const mediaFlowBlocked =\s*mediaFlow\.phase === "failed" && mediaFlow\.code === "BLOCKED";/,
  );
  assert.match(notice, /const genericAlert = sendError \|\| mediaFlowFailure;/);
  assert.match(
    notice,
    /blockedSendNotice\(\{[\s\S]*?messages: alertMessages,\s*outboxItems: alertOutboxItems,\s*transientError:[\s\S]*?genericAlert !== ""\s*\? genericAlert\s*: blockedTransient \|\| mediaFlowBlocked\s*\? "BLOCKED"\s*: null,\s*ownBlocked,\s*suppressedBlockedKeys: suppressedBlockedKeysRef\.current,\s*\}\)/,
  );
  assert.match(
    notice,
    /const blockedAlertText = blockedSendNoticeText\(blockedNotice, t\.chat\);/,
  );
  assert.match(
    notice,
    /const activeSendAlert = genericAlert \|\| blockedAlertText \|\| "";/,
  );

  assert.equal((chat.match(/aria-live="assertive"/g) ?? []).length, 1);
  assert.equal((chat.match(/className="lock-error chat-send-error"/g) ?? []).length, 1);
  assert.match(
    chat,
    /<p\s+className="lock-error chat-send-error"\s+role="alert"\s+aria-live="assertive"\s*>\s*\{activeSendAlert\}\s*<\/p>/,
  );
  const alertAt = chat.indexOf('className="lock-error chat-send-error"');
  const composerAt = chat.indexOf('<div className="composer">');
  assert.ok(alertAt > 0 && composerAt > alertAt, "alert sits above the composer");
  // The old separate media alert is gone; media failures feed the one region.
  assert.doesNotMatch(
    chat,
    /mediaFlow\.phase === "failed" \? \(\s*<p className="lock-error" role="alert">/,
  );
});

test("ChatScreen keeps local block facts first and preserves state on local failure", () => {
  const chat = source("ChatScreen.tsx");
  const block = slice(
    chat,
    "const refreshBlockState = useCallback",
    "const refreshPeerProfile = useCallback",
    "refreshBlockState",
  );
  assert.match(block, /const canonicalPeer = normalizePeerAddress\(address\);/);
  assert.match(block, /const seq = \(blockStateSeqRef\.current \+= 1\);/);
  assert.match(block, /blockStateSeqRef\.current !== seq/);
  const localAt = block.indexOf(".blockList({ localOnly: true })");
  const networkAt = block.indexOf(".blockList()");
  assert.ok(localAt > 0 && networkAt > localAt, "localOnly reads before network calibration");
  assert.match(
    block,
    /\(row\) => normalizePeerAddress\(row\.address\) === canonicalPeer/,
  );
  const localCatch = block.match(
    /\(\) => \{[\s\S]*?Local fact unavailable:[\s\S]*?never blocks sending\)\.\s*\},/,
  );
  assert.ok(localCatch, "localOnly rejection branch is explicit");
  assert.doesNotMatch(
    localCatch[0],
    /setPeerBlocked/,
    "localOnly failure keeps unknown/existing state instead of clearing block",
  );

  const event = slice(
    chat,
    'core.subscribeUiEvent("relation-updated"',
    "// Locks normally unmount the tab shell",
    "relation-updated",
  );
  assert.match(event, /core\.blockList\(\{ localOnly: true \}\)\.catch\(\(\) => null\)/);
  assert.doesNotMatch(event, /core\.blockList\(\)/);
  assert.match(event, /const canonicalPeer = normalizePeerAddress\(address\);/);
  assert.match(
    event,
    /isBlockedAddress\(blockList\.blocks, canonicalPeer\)/,
  );
  assert.match(
    event,
    /settlePeerBlocked\(reportTargetRef\.current !== null\);\s*void refreshMessages\(\);\s*return;/,
  );
  assert.match(
    event,
    /normalizePeerAddress\(conversation\.address\) === canonicalPeer/,
  );
  assert.match(event, /void refreshMessages\(\);\s*\}\);/);
});

test("ChatScreen unblock snapshots suppression after DELETE and refreshes history", () => {
  const chat = source("ChatScreen.tsx");
  const unblock = slice(
    chat,
    "async function unblockPeer()",
    "function closeHeaderMenu()",
    "unblockPeer",
  );
  const removeAt = unblock.indexOf("await core.blockRemove({ address });");
  const invalidateAt = unblock.indexOf("blockStateSeqRef.current += 1;", removeAt);
  const snapshotAt = unblock.indexOf(
    "suppressedBlockedKeysRef.current = blockedFailedAttemptKeys({",
  );
  assert.ok(
    removeAt > 0 && invalidateAt > removeAt && snapshotAt > invalidateAt,
    "stale block-state reads are invalidated after DELETE resolves",
  );
  const afterRemove = unblock.slice(snapshotAt);
  assert.match(
    afterRemove,
    /messages: messagesRef\.current,\s*outboxItems: outboxQueue\.itemsFor\(addressRef\.current\),/,
  );
  assert.match(
    afterRemove,
    /setBlockedTransient\(false\);\s*setPeerBlocked\(false\);\s*setRelation\(\(current\) => \(current === "blocked" \? "none" : current\)\);/,
  );
  assert.match(
    afterRemove,
    /setBlockToast\(t\.blocked\.unblocked\);\s*closeHeaderMenu\(\);\s*\/\/ Restore[\s\S]*?void refreshMessages\(\);\s*void refreshAfterUnblock\(\);/,
  );
  const catchBody = unblock.slice(unblock.indexOf("} catch {"));
  assert.match(catchBody, /setBlockError\(t\.blocked\.actionFailed\);/);
  assert.doesNotMatch(
    catchBody,
    /setPeerBlocked\(false\)|blockedFailedAttemptKeys|t\.blocked\.unblocked/,
    "failed DELETE keeps the block and never shows success",
  );
  assert.doesNotMatch(
    unblock,
    /cooldownUntil|unblockedHours|COOLDOWN|冷却/,
  );

  const refresh = slice(
    chat,
    "async function refreshAfterUnblock()",
    "async function unblockPeer()",
    "refreshAfterUnblock",
  );
  assert.match(refresh, /core\.conversationList\(\)\.catch\(\(\) => null\)/);
  assert.match(refresh, /core\.blockList\(\{ localOnly: true \}\)\.catch\(\(\) => null\)/);
  assert.match(refresh, /const canonicalPeer = normalizePeerAddress\(address\);/);
  assert.match(
    refresh,
    /if \(\s*blocks &&\s*blocks\.blocks\.some\(\s*\(row\) => normalizePeerAddress\(row\.address\) === canonicalPeer,\s*\)\s*\) \{\s*setPeerBlocked\(true\);\s*return;\s*\}/,
  );
  assert.match(
    refresh,
    /row\) \{\s*setRelation\(row\.relation\);\s*\} else \{\s*setRelation\(\(current\) => \(current === "blocked" \? "none" : current\)\);\s*\}\s*if \(blocks\) \{\s*setPeerBlocked\(false\);/,
  );
});

test("ChatScreen hides inbound history while self-blocked and uses short failed bubbles", () => {
  const chat = source("ChatScreen.tsx");
  assert.match(
    chat,
    /const threadMessages =\s*effectiveRelation === "blocked"\s*\? messages\.filter\(\(message\) => message\.direction === "out"\)\s*: messages;/,
  );
  assert.match(chat, /const shownMessages = visibleThreadMessages\(outboxItems, threadMessages\);/);
  assert.match(chat, /function statusLabel\(status: MessageStatus\): string \{[\s\S]*?case "failed":\s*return t\.chat\.failed;/);
});

test("NewChat classifies BLOCKED before the persisted probe and reads local facts", () => {
  const newChat = source("NewChatScreen.tsx");
  const start = slice(
    newChat,
    "async function start()",
    "const canSendRequest",
    "start",
  );
  assert.match(start, /const outcome = classifySendResponse\(response\);/);
  const blockedOutcomeAt = start.indexOf('if (outcome === "blocked")');
  const persistedOutcomeAt = start.indexOf('if (outcome === "persisted")');
  assert.ok(
    blockedOutcomeAt > 0 && persistedOutcomeAt > blockedOutcomeAt,
    "BLOCKED response branch precedes the persisted probe",
  );
  const blockedOutcome = start.slice(blockedOutcomeAt, persistedOutcomeAt);
  assert.match(blockedOutcome, /await showBlockedError\(to\);\s*return;/);
  assert.doesNotMatch(blockedOutcome, /onOpenConversation|ticket\.current = null/);

  const catchBody = start.slice(start.indexOf("} catch (failure) {"));
  const blockedCatchAt = catchBody.indexOf(
    'if (classifySendFailure(failure) === "blocked")',
  );
  const messageListAt = catchBody.indexOf(".messageList(");
  assert.ok(
    blockedCatchAt >= 0 && messageListAt > blockedCatchAt,
    "BLOCKED catch branch precedes the persisted probe",
  );
  assert.match(
    catchBody.slice(blockedCatchAt, messageListAt),
    /await showBlockedError\(to\);\s*return;/,
  );
  assert.match(catchBody, /setError\(t\.newChat\.failed\);/);
  assert.match(catchBody, /core\s*\.messageList\(\{ address: to, limit: 1 \}\)/);
  assert.match(catchBody, /onOpenConversation\(to, "requested"\);/);

  const show = slice(
    newChat,
    "async function showBlockedError(to: string): Promise<void>",
    "async function start()",
    "showBlockedError",
  );
  assert.match(
    show,
    /const ownBlocked = await readOwnBlockedLocal\(\{\s*core,\s*canonicalPeer: to,\s*\}\);/,
  );
  assert.match(
    show,
    /setError\(resolveBlockedCopy\(\{ ownBlocked, copy: t\.newChat \}\)\);/,
  );
  assert.match(show, /setBusy\(null\);/);
  assert.match(show, /restoreComposerFocusIfRequested\(\);/);
  assert.doesNotMatch(show, /onOpenConversation|messageList|t\.newChat\.failed/);
  assert.match(
    newChat,
    /role="alert"\s+id="keel-first-message-error"/,
  );
});

test("Settings blocked count reads local protection rows first and never fakes zero", () => {
  const settings = source("SettingsScreen.tsx");
  const count = slice(
    settings,
    "const refreshBlockedCount = useCallback",
    'useEffect(() => {\n    if (page !== "root")',
    "refreshBlockedCount",
  );
  const localAt = count.indexOf("core.blockList({ localOnly: true })");
  const networkAt = count.indexOf("await core.blockList()");
  assert.ok(localAt > 0 && networkAt > localAt, "localOnly count precedes calibration");
  assert.match(count, /localCount = mergeBlockedRows\(local\.blocks, demo\)\.length;/);
  assert.match(
    count,
    /if \(localCount > 0\) \{\s*setBlockedCount\(localCount\);\s*\}/,
  );
  assert.match(
    count,
    /setBlockedCount\(mergeBlockedRows\(list\.blocks, demo\)\.length\);/,
  );
  assert.match(
    count,
    /if \(localCount === null \|\| localCount === 0\) \{\s*setBlockedCount\(undefined\);/,
  );
  assert.match(
    count,
    /blockedRefreshQueued\.current = true;[\s\S]*?do \{[\s\S]*?\} while \(blockedRefreshQueued\.current\);/,
  );
  assert.doesNotMatch(count, /setBlockedCount\(0\)/);
});

test("BlockedAccounts refresh sequence drops stale responses after unblock", () => {
  const blocked = source("BlockedAccounts.tsx");
  const refresh = slice(
    blocked,
    "const refresh = useCallback",
    "useEffect(() => {\n    void refresh();",
    "refresh",
  );
  assert.match(refresh, /const seq = \(refreshSeqRef\.current \+= 1\);/);
  assert.match(
    refresh,
    /isBlockedRefreshCurrent\(seq, refreshSeqRef\.current, mounted\.current\)/,
  );
  const checks = refresh.match(/if \(!isCurrent\(\)\) \{\s*return;\s*\}/g) ?? [];
  assert.ok(checks.length >= 5, "every awaited refresh write re-checks the generation");
  const localAt = refresh.indexOf("core.blockList({ localOnly: true })");
  const networkAt = refresh.indexOf("const list = await core.blockList();");
  assert.ok(localAt > 0 && networkAt > localAt);

  const unblock = slice(
    blocked,
    "async function unblock(address: string)",
    "return (",
    "unblock",
  );
  assert.match(
    unblock,
    /await core\.blockRemove\(\{ address \}\);[\s\S]*?if \(!mounted\.current\) \{\s*return;\s*\}[\s\S]*?refreshSeqRef\.current \+= 1;/,
  );
  assert.match(
    unblock,
    /const next = blocksRef\.current\.filter\(\(row\) => row\.address !== address\);/,
  );
  assert.match(unblock, /setToast\(t\.blocked\.unblocked\);/);
  assert.match(
    unblock,
    /catch \{\s*if \(mounted\.current\) \{\s*setActionError\(t\.blocked\.actionFailed\);/,
  );
});
