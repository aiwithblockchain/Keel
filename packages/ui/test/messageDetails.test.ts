import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { formatMessageDetailsTime } from "../src/chats.ts";
import { STRINGS } from "../src/i18n.ts";
import { formatReportTime } from "../src/reportText.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const chat = source("../src/ChatScreen.tsx");
const details = source("../src/MessageDetails.tsx");
const styles = source("../src/styles.css");
const chatsSource = source("../src/chats.ts");

test("details time is absolute date + time and rejects invalid timestamps", () => {
  const at = Date.UTC(2026, 11, 31, 14, 32);
  for (const locale of ["en", "zh-Hans"]) {
    const text = formatMessageDetailsTime(at, locale);
    assert.ok(text.length > 0);
    assert.equal(text, formatReportTime(at, locale));
  }
  for (const bad of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    0,
    -1,
    -Date.now(),
  ]) {
    assert.equal(formatMessageDetailsTime(bad, "en"), "");
    assert.equal(formatMessageDetailsTime(bad, "zh-Hans"), "");
  }
  assert.match(
    chatsSource,
    /export function formatMessageDetailsTime\([\s\S]*?dateStyle: "medium",\s*timeStyle: "short",/,
  );
});

test("stage C details strings match the frozen copy table", () => {
  assert.equal(STRINGS.en.chat.info, "Info");
  assert.equal(STRINGS["zh-Hans"].chat.info, "信息");
  assert.equal(STRINGS.en.chat.messageDetails, "Message details");
  assert.equal(STRINGS["zh-Hans"].chat.messageDetails, "消息详情");
  assert.equal(STRINGS.en.chat.from, "From");
  assert.equal(STRINGS["zh-Hans"].chat.from, "发送自");
  assert.equal(STRINGS.en.chat.sentAt, "Sent at");
  assert.equal(STRINGS["zh-Hans"].chat.sentAt, "发送时间");
  assert.equal(STRINGS.en.chat.status, "Status");
  assert.equal(STRINGS["zh-Hans"].chat.status, "状态");
  assert.equal(STRINGS.en.chat.receivedByServer, "Received by server");
  assert.equal(STRINGS["zh-Hans"].chat.receivedByServer, "服务端接收时间");
  assert.equal(STRINGS.en.chat.received, "Received");
  assert.equal(STRINGS["zh-Hans"].chat.received, "已接收");
  assert.equal(STRINGS.en.chat.copyMessage, "Copy message");
  assert.equal(STRINGS["zh-Hans"].chat.copyMessage, "复制消息");
  assert.equal(STRINGS.en.chat.you, "You");
  assert.equal(STRINGS["zh-Hans"].chat.you, "您");
  assert.equal(STRINGS.en.chat.reply, "Reply");
  assert.equal(STRINGS["zh-Hans"].chat.reply, "回复");
  assert.equal(STRINGS.en.chat.replyUnavailable, "Quoted message unavailable");
  assert.equal(STRINGS["zh-Hans"].chat.replyUnavailable, "引用的消息不可用");
  assert.equal(STRINGS.en.chat.cancelReply, "Cancel reply");
  assert.equal(STRINGS["zh-Hans"].chat.cancelReply, "取消回复");
  assert.equal(STRINGS.en.chat.voice, "Voice");
  assert.equal(STRINGS["zh-Hans"].chat.voice, "语音");
  assert.equal(STRINGS.en.chat.quoteFrom("You"), "Quoted message from You");
  assert.equal(STRINGS["zh-Hans"].chat.quoteFrom("您"), "引用 您 的消息");
});

test("stage C menu adds Reply, Info for persisted rows only and updates item counts", () => {
  assert.match(
    chat,
    /function messageMenuItemCount\(target: MessageMenuTarget\): number \{\s*if \(target\.kind !== "message"\) \{\s*return 1;\s*\}\s*return target\.message\.direction === "in" \? 4 : 3;\s*\}/,
  );
  const menu = chat.slice(
    chat.indexOf("{messageMenuTarget ? ("),
    chat.indexOf("{headerMenu ? ("),
  );
  assert.equal(menu.match(/role="menuitem"/g)?.length, 4);
  assert.match(menu, /\{messageMenuMessage \? \(/);
  assert.match(menu, /onClick=\{\(\) => openMessageDetails\(messageMenuMessage\)\}/);
  assert.match(menu, /<InfoIcon \/>/);
  assert.match(menu, /\{t\.chat\.info\}/);
  assert.match(menu, /\{t\.chat\.reply\}/);
  assert.ok(menu.indexOf("{t.chat.reply}") < menu.indexOf("{t.report.copy}"));
  assert.ok(menu.indexOf("{t.report.copy}") < menu.indexOf("{t.chat.info}"));
  assert.ok(
    menu.indexOf("{t.chat.info}") < menu.indexOf("{t.profile.copyAddress}"),
  );
  assert.match(menu, /disabled=\{!messageMenuReplyable\}/);
  assert.match(menu, /aria-disabled=\{!messageMenuReplyable \? "true" : undefined\}/);
});

test("opening and closing details records focus and cleans state", () => {
  assert.match(
    chat,
    /function openMessageDetails\(message: Message\) \{\s*detailsReturnRef\.current = messageAnchorRef\.current;\s*closeMessageMenu\(\{ restoreFocus: false \}\);\s*detailsTargetRef\.current = \{ id: message\.id \};\s*setDetailsTarget\(\{ id: message\.id \}\);\s*\}/,
  );
  const close = chat.slice(
    chat.indexOf("function closeDetails("),
    chat.indexOf("async function copyDetailsMessage("),
  );
  assert.match(close, /detailsTargetRef\.current = null;\s*setDetailsTarget\(null\);/);
  assert.match(close, /setCopyError\(""\);/);
  assert.match(close, /const returnTo = detailsReturnRef\.current;/);
  assert.match(close, /returnTo instanceof HTMLElement &&\s*returnTo\.isConnected/);
  assert.match(close, /returnTo\.focus\(\{ preventScroll: true \}\);/);
  assert.match(chat, /useDialogFocus\(detailsTarget !== null, detailsDialogRef, closeDetails\);/);
  assert.match(
    chat,
    /useEffect\(\(\) => \{\s*detailsTargetRef\.current = detailsTarget;\s*\}, \[detailsTarget\]\);/,
  );
  assert.match(
    chat,
    /const edgeSwipeBlocked =\s*detailsTarget !== null \|\|/,
  );
  const back = chat.slice(
    chat.indexOf("platform.subscribeBackButton(() => {"),
    chat.indexOf("if (linkTargetRef.current)"),
  );
  assert.match(
    back,
    /if \(detailsTargetRef\.current\) \{\s*closeDetails\(\);\s*return true;\s*\}/,
  );
});

test("details target resolution, disappearance and cache updates stay live", () => {
  assert.match(
    chat,
    /const subscribePlaintextCache = \(listener: \(\) => void\) =>\s*plaintextCache\.subscribe\(listener\);\s*const getPlaintextCacheVersion = \(\) => plaintextCache\.version;/,
  );
  assert.match(
    chat,
    /const plaintextVersion = useSyncExternalStore\(\s*subscribePlaintextCache,\s*getPlaintextCacheVersion,\s*getPlaintextCacheVersion,\s*\);/,
  );
  assert.match(
    chat,
    /const effectiveMessages = useMemo\(\s*\(\) => messages\.map\(effectiveMessageForViewer\),[\s\S]*?\[messages, plaintextVersion, autoDecryptOn, address\],\s*\);/,
  );
  assert.match(
    chat,
    /const messageMap = useMemo\(\s*\(\) => new Map\(effectiveMessages\.map\(\(m\) => \[m\.id, m\]\)\),\s*\[effectiveMessages\],\s*\);/,
  );
  assert.match(
    chat,
    /const detailsMessage = detailsTarget\s*\? messageMap\.get\(detailsTarget\.id\) \?\? null\s*: null;/,
  );
  assert.match(
    chat,
    /if \(!detailsTarget\) \{\s*return;\s*\}\s*if \(!detailsMessage\) \{\s*closeDetails\(\);\s*\}/,
  );
  assert.match(
    chat,
    /const detailsCopyText = detailsMessage\s*\? messageCopyText\(effectiveMessageForViewer\(detailsMessage\)\)\s*: "";/,
  );
});

test("details copy uses the shared text rule, keeps the page open and alerts inline", () => {
  const copy = chat.slice(
    chat.indexOf("async function copyDetailsMessage("),
    chat.indexOf("// Whether this peer is already blocked"),
  );
  assert.match(
    copy,
    /const text = messageCopyText\(effectiveMessageForViewer\(message\)\);/,
  );
  assert.match(copy, /if \(!text\.trim\(\)\) \{\s*return;\s*\}/);
  assert.match(copy, /await clipboard\.writeText\(text\);/);
  assert.match(copy, /setCopyError\(""\);\s*setMessageToast\(t\.report\.messageCopied\);/);
  assert.match(copy, /catch \{\s*setCopyError\(t\.report\.copyFailed\);\s*\}/);
  assert.doesNotMatch(copy, /closeDetails|closeMessageMenu/);
});

test("details state clears on address, lock, session invalidation, deletion and unmount", () => {
  const clear = chat.slice(
    chat.indexOf("const clearReceiptOverlay = useCallback"),
    chat.indexOf("const scheduleReceiptRefresh = useCallback"),
  );
  assert.match(clear, /setMessageMenuTarget\(null\);/);
  assert.match(clear, /setMenuLayout\(null\);/);
  assert.match(clear, /setCopyError\(""\);/);
  assert.match(clear, /setDetailsTarget\(null\);/);
  assert.match(clear, /detailsReturnRef\.current = null;/);
  assert.match(clear, /messageAnchorRef\.current = null;/);
  assert.match(
    chat,
    /if \(!sessionInvalidation \|\| !isSessionInvalidated\(\)\) \{\s*return;\s*\}\s*setDetailsTarget\(null\);\s*setMessageMenuTarget\(null\);\s*setMenuLayout\(null\);\s*setCopyError\(""\);\s*detailsReturnRef\.current = null;\s*messageAnchorRef\.current = null;/,
  );
  const toggle = chat.slice(
    chat.indexOf("const wasLoaded = autoDecryptLoadedRef.current;"),
    chat.indexOf("}, [\n    applyMessages,\n    autoDecryptOn,"),
  );
  assert.match(toggle, /setDetailsTarget\(null\);/);
  assert.match(toggle, /detailsReturnRef\.current = null;/);
  assert.match(chat, /detailsTarget\?\.id \?\? ""/);
  assert.match(chat, /detailsTarget !== null;/);
  const clearer = chat.slice(
    chat.indexOf("return registerAddressDraftClearer(address, () => {"),
    chat.indexOf("}, () => ({\n      revision: draftClearRevisionRef.current,"),
  );
  assert.match(clearer, /setMessageMenuTarget\(null\);/);
  assert.match(clearer, /setMenuLayout\(null\);/);
  assert.match(clearer, /setCopyError\(""\);/);
  assert.match(clearer, /setDetailsTarget\(null\);/);
  assert.match(clearer, /detailsReturnRef\.current = null;/);
  assert.match(clearer, /messageAnchorRef\.current = null;/);
  assert.match(
    chat,
    /detailsTargetRef\.current = null;\s*detailsReturnRef\.current = null;\s*document\.removeEventListener\("pointerdown"/,
  );
});

test("MessageDetails is a read-only full-screen dialog with metadata and actions", () => {
  assert.match(details, /export function MessageDetails\(/);
  assert.match(details, /import \{[\s\S]*MessageBodyGate[\s\S]*\} from "\.\/delayedDecrypt\/index\.ts";/);
  assert.match(details, /ref=\{dialogRef\}\s*className="detail-page"\s*role="dialog"\s*aria-modal="true"\s*aria-labelledby="message-details-title"/);
  assert.match(details, /aria-label=\{t\.back\}\s*data-native-action="back"\s*onClick=\{onBack\}/);
  assert.match(details, /<h1 id="message-details-title">\{t\.chat\.messageDetails\}<\/h1>/);
  assert.match(details, /<MessageBodyGate[\s\S]{0,220}address=\{address\}[\s\S]{0,160}message=\{message\}[\s\S]{0,160}core=\{core\}[\s\S]{0,120}t=\{t\}[\s\S]{0,120}setting=\{setting\}[\s\S]{0,200}onRevealed=\{\(\) => \{\s*requestAnimationFrame\(\(\) => \{\s*bubbleRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*\}\);\s*\}\}/);
  assert.match(details, /tabIndex=\{-1\}/);
  assert.match(details, /<dl className="detail-card">/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.from\}<\/dt>/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.sentAt\}<\/dt>/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.status\}<\/dt>/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.receivedByServer\}<\/dt>/);
  assert.match(details, /formatMessageDetailsTime\(message\.sentAt, locale\)/);
  assert.match(details, /peerDisplayTitle\(peerNote, peerNickname, message\.address\)/);
  assert.match(details, /displayAddress\(ownAddress\)/);
  assert.match(details, /displayAddress\(message\.address\)/);
  assert.match(details, /t\.chat\.you/);
  assert.match(details, /t\.chat\.received/);
  assert.match(details, /mine &&\s*\(message\.status === "sent" \|\| message\.status === "delivered"\) &&\s*message\.receivedAt != null &&\s*Number\.isFinite\(message\.receivedAt\) &&\s*message\.receivedAt > 0/);
  assert.match(details, /<MessageStatusIcon status=\{message\.status\} \/>/);
  assert.match(details, /className="detail-actions" role="group"/);
  assert.match(details, /className=\{`detail-btn primary\$\{replyable \? "" : " disabled"\}`\}/);
  assert.match(details, /disabled=\{!replyable\}/);
  assert.match(details, /aria-disabled=\{!replyable \? "true" : undefined\}/);
  assert.match(details, /\{t\.chat\.reply\}/);
  assert.match(details, /className="detail-btn secondary"/);
  assert.match(details, /disabled=\{!canCopy\}/);
  assert.match(details, /aria-disabled=\{!canCopy \? "true" : undefined\}/);
  assert.match(details, /\{t\.chat\.copyMessage\}/);
  assert.match(details, /className="detail-alert" role="alert">\s*\{copyError\}/);
  assert.match(details, /className="ob-toast detail" role="status" aria-live="polite"/);
  // Reply and quote are supported; no delete/forward/edit/retract, no internal ids or read receipts.
  assert.doesNotMatch(details, /deleteMessage|forward|retract/);
  assert.doesNotMatch(details, /message\.id|messageId|read_at|created_at|read receipt/i);
});

test("MessageDetails renders content read-only without media side effects", () => {
  assert.match(details, /rawNoticeKind/);
  assert.match(details, /t\.chat\.unknownMessage/);
  assert.match(details, /t\.chat\.undecodableMessage/);
  assert.match(details, /t\.chat\.photo/);
  assert.match(details, /t\.chat\.voiceMessage/);
  assert.match(details, /formatVoiceDuration\(attachment\.durationMs \?\? 0\)/);
  assert.match(details, /viewWithLocalCopy\(downloads\[previewId\], localSeed\)/);
  assert.doesNotMatch(details, /MessageText|message-link|role="link"|<a\b/);
  assert.doesNotMatch(
    details,
    /startDownload|openImage|MediaViewer|VoicePlayer|autoPlay|<audio|onPlay|onDownload|onOpen/,
  );
});

test("details styles cover overlay, wrapping, touch targets and dark/light tokens", () => {
  assert.match(
    styles,
    /^\.page:has\(> \.detail-page\) \{\s*position: relative;\s*\}/m,
  );
  const page = styles.match(/^\.detail-page \{[^}]*\}/m)?.[0] ?? "";
  assert.match(page, /position: absolute/);
  assert.match(page, /height: var\(--keel-vv-height, 100dvh\)/);
  assert.match(page, /overflow: hidden/);
  const head = styles.match(/^\.detail-head \{[^}]*\}/m)?.[0] ?? "";
  assert.match(head, /min-height: 58px/);
  const body = styles.match(/^\.detail-body \{[^}]*\}/m)?.[0] ?? "";
  assert.match(body, /overflow-y: auto/);
  assert.match(body, /padding: 14px 12px 24px/);
  const wrap = styles.match(/^\.detail-bubble-wrap \.msg,\s*\.detail-bubble-wrap \.msg-envelope \{[^}]*\}/m)?.[0] ?? "";
  assert.match(wrap, /max-width: 86%/);
  const card = styles.match(/^\.detail-card \{[^}]*\}/m)?.[0] ?? "";
  assert.match(card, /border-radius: 16px/);
  assert.match(card, /background: var\(--surface\)/);
  assert.match(card, /border: 1px solid var\(--line\)/);
  const address = styles.match(/^\.detail-address \{[^}]*\}/m)?.[0] ?? "";
  assert.match(address, /font-family: ui-monospace/);
  assert.match(address, /overflow-wrap: anywhere/);
  assert.match(address, /user-select: text/);
  assert.match(address, /-webkit-user-select: text/);
  const btn = styles.match(/^\.detail-btn \{[^}]*\}/m)?.[0] ?? "";
  assert.match(btn, /width: 100%/);
  assert.match(btn, /min-height: 48px/);
  assert.match(btn, /border-radius: 6px/);
  assert.match(styles, /^\.detail-btn\.secondary \{[^}]*border: 1px solid var\(--border-control\);/m);
  assert.match(styles, /^\.detail-btn:disabled \{[^}]*opacity: 0\.45;/m);
  assert.match(styles, /^\.detail-btn:focus-visible \{[^}]*outline: 2px solid var\(--focus-ring\);/m);
  const alert = styles.match(/^\.detail-alert \{[^}]*\}/m)?.[0] ?? "";
  assert.match(alert, /border: 1px solid var\(--danger-border\)/);
  assert.match(alert, /background: var\(--danger-bg\)/);
  assert.match(alert, /color: var\(--danger-ink\)/);
  assert.match(styles, /^\.ob-toast\.detail \{\s*bottom: 24px;\s*\}/m);
  assert.match(styles, /^\.detail-media-placeholder \{[^}]*min-height: 96px;/m);
});
