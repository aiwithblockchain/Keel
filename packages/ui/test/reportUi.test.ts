import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { REPORT_CATEGORIES } from "@keel/contracts";

import { createDevCoreClient } from "../src/devCoreClient.ts";
import { isMessageMenuKey } from "../src/chats.ts";
import { STRINGS } from "../src/i18n.ts";
import { formatReportTime, reportCategoryLabel } from "../src/reportText.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const chat = source("../src/ChatScreen.tsx");
const requests = source("../src/RequestsScreen.tsx");
const sheet = source("../src/ReportSheet.tsx");
const flow = source("../src/requestsFlow.ts");
const reportText = source("../src/reportText.ts");
const dev = source("../src/devCoreClient.ts");
const dialog = source("../src/dialogFocus.ts");
const styles = source("../src/styles.css");

test("report categories carry a label in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const labels = new Set<string>();
    for (const category of REPORT_CATEGORIES) {
      const label = reportCategoryLabel(STRINGS[locale], category);
      assert.ok(label.length > 0, `${locale} ${category} needs a label`);
      labels.add(label);
    }
    assert.equal(labels.size, REPORT_CATEGORIES.length);
  }
});

test("the receipt time is absolute, not the chat-relative format", () => {
  const receivedAt = Date.UTC(2026, 11, 12, 9, 30);
  for (const locale of ["en", "zh-Hans"]) {
    const text = formatReportTime(receivedAt, locale);
    assert.ok(text.length > 0);
    assert.ok(!text.includes("…"), "receipt time is not relative");
  }
  assert.equal(formatReportTime(Number.NaN, "en"), "");
});

test("the message menu opens from long press and right click", () => {
  assert.match(chat, /MESSAGE_LONG_PRESS_MS/);
  assert.match(chat, /setTimeout\(/);
  assert.match(chat, /onContextMenu=\{/);
  assert.match(chat, /function openMessageMenu\(/);
  assert.match(chat, /messageMenuTarget && .*sheet-wrap|messageMenuTarget \? \(/);
  // Copy is available on every bubble; Report remains out of scope.
  assert.match(chat, /t\.report\.copy/);
  assert.match(chat, /t\.chat\.reply/);
  assert.match(chat, /replyTo/);
});

test("the message long-press menu offers Copy, Info and inbound Copy address, never Report", () => {
  const messageStart = chat.indexOf("{messageMenuTarget ? (");
  const messageEnd = chat.indexOf("{headerMenu ? (", messageStart);
  assert.ok(messageStart >= 0 && messageEnd > messageStart);
  const menu = chat.slice(messageStart, messageEnd);
  // Stage C rows are Reply, Copy, Copy image (images only), Info (persisted only)
  // and Copy address (inbound only).
  assert.equal(menu.match(/role="menuitem"/g)?.length, 5);
  assert.match(menu, /\{t\.chat\.reply\}/);
  assert.match(menu, /\{t\.report\.copy\}/);
  assert.match(menu, /\{t\.chat\.info\}/);
  assert.match(menu, /\{t\.profile\.copyAddress\}/);
  assert.match(menu, /\{messageMenuInbound \? \(/);
  assert.doesNotMatch(menu, /\{t\.report\.report\}/);
  assert.ok(menu.indexOf("{t.chat.reply}") < menu.indexOf("{t.report.copy}"));
  assert.ok(menu.indexOf("{t.report.copy}") < menu.indexOf("{t.chat.info}"));
  assert.doesNotMatch(menu, /messageMenu\.direction/);
  assert.doesNotMatch(
    menu,
    /reportEvidenceAvailable|setReportTarget|ReportTarget|messageSummary/,
  );
  // Empty and media messages keep Copy disabled.
  assert.match(menu, /disabled=\{!messageMenuCopyText\.trim\(\)\}/);
  assert.match(
    chat,
    /const messageMenuCopyText =\s*messageMenuTarget\?\.kind === "message"\s*\? messageCopyText\(messageMenuTarget\.message\)\s*: messageMenuTarget\?\.kind === "outbox"\s*\? \(messageMenuTarget\.item\.text \?\? ""\)\s*: "";/,
  );
});

test("the conversation header opens an address-level report", () => {
  assert.match(chat, /aria-label=\{t\.report\.headerMenuTitle\}/);
  assert.match(chat, /setReportTarget\(\{ peer: address \}\)/);
});

test("the message menu has a keyboard equivalent without taking Enter", () => {
  assert.equal(isMessageMenuKey({ key: "ContextMenu", shiftKey: false }), true);
  assert.equal(isMessageMenuKey({ key: "F10", shiftKey: true }), true);
  assert.equal(isMessageMenuKey({ key: "F10", shiftKey: false }), false);
  assert.equal(isMessageMenuKey({ key: "Enter", shiftKey: false }), false);
  assert.match(chat, /tabIndex=\{0\}/);
  assert.match(chat, /aria-haspopup="dialog"/);
  assert.match(chat, /isMessageMenuKey\(event\)/);
  assert.match(styles, /\.msg\.them:focus-visible/);
});

test("message menus offer Copy, Info (persisted) and inbound Copy address, never Report", () => {
  const messageStart = chat.indexOf("{messageMenuTarget ? (");
  const messageEnd = chat.indexOf("{headerMenu ? (", messageStart);
  assert.ok(messageStart >= 0 && messageEnd > messageStart);
  const menu = chat.slice(messageStart, messageEnd);
  assert.match(
    menu,
    /if \(messageMenuTarget\?\.kind === "message"\) \{\s*void copyMessage\(messageMenuTarget\.message\);\s*\} else if \(messageMenuTarget\?\.kind === "outbox"\) \{\s*void copyOutboxMessage\(messageMenuTarget\.item\);/,
  );
  assert.match(chat, /navigator\.clipboard/);
  // Labels come from i18n, same as the inbound menu.
  assert.match(chat, /\{t\.report\.copy\}/);
  assert.match(chat, /\{t\.report\.cancel\}/);
  // Reply/Copy everywhere on persisted rows, Copy image on images, Info for persisted rows, Copy address for inbound rows; no Report.
  assert.equal(menu.match(/role="menuitem"/g)?.length, 5);
  assert.ok(!chat.includes("messageMenu.direction"));
  assert.ok(!chat.includes("t.report.report"));
  // Both directions attach the same press and keyboard handlers.
  assert.ok(!chat.includes("mine ? undefined : 0"));
  assert.ok(!chat.includes('mine ? undefined : "dialog"'));
  assert.match(styles, /\.msg\.me:focus-visible/);
});

test("only clicks after the menu opens are suppressed, not auto downloads", () => {
  assert.match(chat, /pressSuppressed\(\) && !auto/);
  assert.match(
    chat,
    /startDownload\(attachment\.previewMediaId \?\? attachment\.mediaId, "ack", true\)/,
  );
  assert.match(
    chat,
    /onVisible=\{\(\) => startDownload\(previewId, "view", true\)\}/,
  );
  // A tap to download stays behind the suppression window.
  assert.match(chat, /onDownload=\{\(\) => startDownload\(previewId, "view"\)\}/);
});

test("all chat sheets share Escape, focus entry and focus return", () => {
  assert.match(dialog, /event\.key === "Escape"/);
  assert.match(dialog, /nextFocusIndex/);
  // Initial focus: the caller's selector when given, else the first focusable.
  assert.match(dialog, /const preferred = initialFocusSelector/);
  assert.match(dialog, /preferred\?\.focus\(\)/);
  assert.match(dialog, /focusables\(\)\[0\]/);
  // Invisible elements never become Tab stops; a radio group is one stop.
  assert.match(
    dialog,
    /el === document\.activeElement \|\| el\.getClientRects\(\)\.length > 0/,
  );
  assert.match(dialog, /input\[type="radio"\]:not\(:checked\)/);
  assert.match(chat, /useDialogFocus\(\s*messageMenuTarget !== null/);
  assert.match(chat, /useDialogFocus\(\s*headerMenu/);
  assert.match(sheet, /useDialogFocus\(true/);
  assert.match(
    chat,
    /messageReturnRef\.current\?\.focus\(\{ preventScroll: true \}\)/,
  );
  assert.match(chat, /headerButtonRef\.current\?\.focus\(\)/);
  assert.match(
    chat,
    /const returnTo = reportReturnRef\.current;[\s\S]*?returnTo instanceof HTMLElement && returnTo\.isConnected[\s\S]*?returnTo\.focus\(\);[\s\S]*?headerButtonRef\.current\?\.focus\(\);/,
  );
  assert.match(
    requests,
    /const returnTo = reportReturnRef\.current;[\s\S]*?returnTo instanceof HTMLElement &&\s*returnTo\.isConnected &&[\s\S]*?returnTo\.focus\(\);[\s\S]*?\(first \?\? backRef\.current\)\?\.focus\(\);/,
  );
});

test("both request card variants offer Report before blocking or rejecting", () => {
  assert.equal(requests.match(/setReportPeer\(request\.peer\)/g)?.length, 2);
  assert.equal(requests.match(/setReportNickname\(request\.peerNickname\)/g)?.length, 2);
  assert.equal(requests.match(/aria-haspopup="dialog"/g)?.length, 2);
  assert.match(requests, /t\.report\.report/);
  assert.match(requests, /peerNickname=\{reportNickname\}/);
  assert.doesNotMatch(requests, /target=\{\{ peer: reportPeer \}\}/);
  assert.doesNotMatch(requests, /messageSummary|allowEvidence|includePlaintext/);
  // Close button, Escape and system back all restore focus to the trigger.
  assert.match(requests, /function closeReport\(\)/);
  assert.match(requests, /setReportNickname\(undefined\)/);
  assert.match(requests, /onClose=\{closeReport\}/);
  assert.match(
    requests,
    /if \(reportRef\.current !== null\) \{\s*if \(!reportSubmittingRef\.current\) \{\s*closeReport\(\);\s*\}\s*return true;\s*\}/,
  );
});

test("C-18 request cards show nickname plus short address and never the full address", () => {
  // Shared helper filters whitespace and address-like nicknames.
  assert.match(requests, /import \{[\s\S]*?peerDisplayName,[\s\S]*?\} from "\.\/chats\.ts"/);
  assert.ok(!requests.includes("displayAddress"), "RequestsScreen never uses displayAddress");
  assert.match(
    requests,
    /const nickname = peerDisplayName\(\s*request\.peerNickname,\s*request\.peer,?\s*\)/,
  );
  assert.match(requests, /const title = nickname \?\? shortAddress\(request\.peer\)/);
  assert.match(requests, /<div className="req-name">\{title\}<\/div>/);
  // Second line renders only when a nickname is valid; otherwise one short-address line.
  assert.match(
    requests,
    /\{nickname \? \(\s*<div className="req-addr mono">\s*\{shortAddress\(request\.peer\)\}\s*<\/div>\s*\) : null\}/,
  );
  assert.ok(!requests.includes("displayAddress(request.peer)"));
});

test("request card actions keep 44px and Android 48px touch height", () => {
  const actions = styles.match(/\.req-actions button \{[^}]*\}/)?.[0] ?? "";
  assert.match(actions, /min-height: 44px;/);
  const android = styles.match(
    /html\.keel-platform-android \.req-actions button \{[^}]*\}/,
  )?.[0];
  assert.ok(android, "Android 48dp request action rule exists");
  assert.match(android, /min-height: 48px;/);
});

test("choosing a category submits an address-level report with no evidence option", () => {
  assert.doesNotMatch(sheet, /includePlaintext/);
  assert.doesNotMatch(
    sheet,
    /evidenceLabel|thisMessage|messageSummary|allowEvidence|ReportTarget|reportMessageQuote|reportEvidenceAvailable/,
  );
  assert.match(sheet, /REPORT_CATEGORIES\.map/);
  assert.match(sheet, /onClick=\{\(\) => void submit\(category\)\}/);
  assert.match(sheet, /disabled=\{submitting \|\| rateLimitWaiting\}/);
  assert.match(
    sheet,
    /const targetLabel = reportPeerTargetLabel\(peerNickname, address\);/,
  );
  assert.match(sheet, /t\.report\.targetLine\(targetLabel\)/);
  // The flow submits exactly {peer, category} with no message fallback.
  assert.match(
    flow,
    /response = await input\.submit\(\{\s*peer: input\.address,\s*category: input\.category,\s*\}\);/,
  );
  assert.doesNotMatch(flow, /ReportTarget|includePlaintext|messageTarget|messageId/);
});

test("the receipt shows the id and absolute time", () => {
  // C-4: label on the left, value on the right, primary Done action.
  assert.match(sheet, /\{t\.report\.receiptIdLabel\}/);
  assert.match(sheet, /className="value mono">\{receipt\.reportId\}/);
  assert.match(sheet, /\{t\.report\.receiptTimeLabel\}/);
  assert.match(sheet, /formatReportTime\(receipt\.receivedAt, locale\)/);
  assert.match(
    sheet,
    /ref=\{receiptDoneRef\}\s*className="primary"\s*type="button"\s*onClick=\{onClose\}/,
  );
  assert.match(sheet, /\{t\.report\.receiptDone\}/);
  // Receipt arrival moves focus to Done, not body.
  assert.match(
    sheet,
    /useEffect\(\(\) => \{\s*if \(receipt\) \{\s*receiptDoneRef\.current\?\.focus\(\);\s*\}\s*\}, \[receipt\]\);/,
  );
  assert.match(sheet, /role="status"/);
  // The old inline-sentence labels and secondary Close must not return.
  assert.doesNotMatch(sheet, /t\.report\.receiptId\(/);
  assert.doesNotMatch(sheet, /t\.report\.receiptTime\(/);
  assert.doesNotMatch(sheet, /className="secondary" type="button" onClick=\{onClose\}/);
});

test("the report sheet shows the immediate-submit hint after Also block", () => {
  assert.match(sheet, /className="hint report-hint">\{t\.report\.categoryHint\}/);
  const also = sheet.indexOf("t.report.alsoBlock");
  const hint = sheet.indexOf("t.report.categoryHint");
  const submitting = sheet.indexOf("t.report.submitting");
  assert.ok(also > 0 && hint > also && submitting > hint);
});

test("saving a contact note shows the Note saved toast", () => {
  const contact = source("../src/ContactPage.tsx");
  assert.match(contact, /setSavedToast\(t\.profile\.noteSaved\)/);
  assert.match(contact, /className="ob-toast" role="status" aria-live="polite"/);
  assert.match(contact, /\{savedToast\}/);
  assert.match(contact, /setTimeout\(\(\) => setSavedToast\(""\), 2400\)/);
});

test("failures map to NETWORK / INVALID_INPUT / RATE_LIMITED with a retry path", () => {
  assert.match(flow, /code === "NETWORK"/);
  assert.match(flow, /code === "INVALID_INPUT"/);
  assert.match(flow, /code === "RATE_LIMITED"/);
  assert.match(sheet, /retryHint/);
  assert.match(sheet, /errorRateLimited/);
  assert.match(sheet, /rateLimitWaiting/);
  // Categories stay enabled after a retryable failure; in-flight and the
  // active rate-limit cooldown block submission.
  assert.match(sheet, /if \(submitting \|\| rateLimitWaiting\)/);
});

test("removed evidence and message-report symbols leave no consumers", () => {
  assert.doesNotMatch(reportText, /reportEvidenceAvailable|reportMessageQuote/);
  assert.match(reportText, /export function formatReportTime/);
  assert.match(reportText, /export function reportCategoryLabel/);
  assert.match(reportText, /export function reportPeerTargetLabel/);
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.equal("evidenceLabel" in t.report, false);
    assert.equal("thisMessage" in t.report, false);
    assert.ok(t.report.lede.length > 0);
    assert.ok(t.report.report.length > 0);
  }
  assert.doesNotMatch(
    chat,
    /reportEvidenceAvailable|allowEvidence|reportAllowEvidence|reportMessageSummary|messageSummary/,
  );
  assert.doesNotMatch(sheet, /allowEvidence|evidenceLabel|includePlaintext/);
});

test("report simplification copy follows the copy table", () => {
  assert.equal(
    STRINGS.en.report.lede,
    "Keel can’t read your messages. A report targets this address; the category is recorded with it.",
  );
  assert.equal(
    STRINGS["zh-Hans"].report.lede,
    "Keel 读不到你的消息。举报只针对这个地址，分类信息仅作记录。",
  );
  assert.equal(
    STRINGS.en.report.receiptNote,
    "Reports go to the relay’s automated checks and are handled without individual review. We don’t promise a personal outcome.",
  );
  assert.equal(
    STRINGS["zh-Hans"].report.receiptNote,
    "举报直接进入中继的自动检查并按规则处置，不设人工逐条查看；我们不承诺个别的处理结果。",
  );
  assert.equal(
    STRINGS.en.report.errorInvalid,
    "That report couldn’t be sent.",
  );
  assert.equal(STRINGS["zh-Hans"].report.errorInvalid, "该举报无法提交。");
  assert.equal(
    STRINGS.en.report.blockFailedNote,
    "The report was submitted, but blocking failed.",
  );
  assert.equal(
    STRINGS["zh-Hans"].report.blockFailedNote,
    "举报已提交，但拉黑失败。",
  );
  assert.equal(STRINGS.en.report.report, "Report");
  assert.equal(STRINGS["zh-Hans"].report.report, "举报");
});

test("the dev client fakes a report but stays locked until unlock", async () => {
  const core = createDevCoreClient();
  await assert.rejects(
    core.reportSubmit({
      peer: "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u",
      category: "spam",
    }),
    (failure) => (failure as { code?: string }).code === "VAULT_LOCKED",
  );
  assert.match(dev, /dev-report-\$\{devNextId\+\+\}/);
  assert.match(dev, /const peer = request\.peer\.trim\(\)\.toLowerCase\(\);/);
  assert.match(dev, /__keelTestFailReport/);
});

test("the conversation header menu blocks and unblocks the peer", () => {
  // The menu action is driven by the server's block list, not a local guess.
  // The source chains `core` and `.blockList()` across lines, so allow space.
  assert.match(chat, /core\s*\.blockList\(\)/);
  assert.match(chat, /core\.blockAdd\(\{ address \}\)/);
  assert.match(chat, /core\.blockRemove\(\{ address \}\)/);
  assert.match(chat, /t\.blocked\.block\b/);
  assert.match(chat, /t\.blocked\.unblock\b/);
  assert.match(chat, /t\.blocked\.unblocked/);
  // The block toast now lives on the list (the chat closes at once).
  assert.match(source("../src/AppTabs.tsx"), /t\.blocked\.blockedToast/);
  // Both locales carry every new label.
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.ok(STRINGS[locale].blocked.block.length > 0);
    assert.ok(STRINGS[locale].blocked.blocking.length > 0);
    assert.ok(STRINGS[locale].blocked.blockFailed.length > 0);
    assert.ok(STRINGS[locale].blocked.blockConfirmTitle.length > 0);
    assert.ok(STRINGS[locale].blocked.blockConfirmHide.length > 0);
    assert.ok(STRINGS[locale].blocked.blockConfirmPush.length > 0);
    assert.ok(STRINGS[locale].blocked.blockConfirmSend.length > 0);
    assert.ok(STRINGS[locale].blocked.blockConfirmUndo.length > 0);
    assert.ok(STRINGS[locale].blocked.blockedToast.length > 0);
    assert.ok(STRINGS[locale].report.alsoBlock.length > 0);
    assert.ok(STRINGS[locale].report.blockFailedNote.length > 0);
  }
});

test("the Block action needs blockAdd and confirms before blocking", () => {
  // Without a blockAdd implementation the entry never renders.
  assert.match(chat, /typeof core\.blockAdd === "function" \? \(/);
  // The menu entry opens the confirm dialog, not blockAdd directly.
  assert.match(chat, /onClick=\{openBlockConfirm\}/);
  assert.match(chat, /t\.blocked\.blockConfirmTitle/);
  // blockAdd has exactly one call site, and blockPeer has exactly one trigger:
  // the confirm dialog's button. No other path can reach the block.
  assert.equal(chat.match(/core\.blockAdd\(/g)?.length, 1);
  assert.equal(chat.match(/void blockPeer\(\)/g)?.length, 1);
  const start = chat.indexOf("{blockConfirm ? (");
  assert.ok(start > 0, "the confirm dialog exists");
  const dialog = chat.slice(start, chat.indexOf("{reportTarget ? (", start));
  assert.match(dialog, /onClick=\{\(\) => void blockPeer\(\)\}/);
});

test("the block confirmation keeps the four consequences", () => {
  const start = chat.indexOf("{blockConfirm ? (");
  assert.ok(start > 0, "the confirm dialog exists");
  const dialog = chat.slice(start, chat.indexOf("{reportTarget ? (", start));
  assert.match(dialog, /t\.blocked\.blockConfirmHide/);
  assert.match(dialog, /t\.blocked\.blockConfirmPush/);
  assert.match(dialog, /t\.blocked\.blockConfirmSend/);
  assert.match(dialog, /t\.blocked\.blockConfirmUndo/);
  assert.match(dialog, /onClick=\{\(\) => void blockPeer\(\)\}/);
  assert.match(dialog, /onClick=\{closeBlockConfirm\}/);
  // Enter on the initially focused button cancels instead of blocking.
  assert.match(dialog, /ref=\{blockCancelRef\}/);
  assert.match(chat, /blockCancelRef\.current\?\.focus\(\)/);
  // A failed block stays inside the dialog and uses its own copy.
  assert.match(chat, /setBlockError\(t\.blocked\.blockFailed\)/);
});

test("Unblock renders only when the server reports this peer blocked", () => {
  assert.match(
    chat,
    /\{peerBlocked === true \? \(\s*typeof core\.blockRemove === "function" \? \(/,
  );
});

test("blocking returns at once; the list drops the row and shows the toast", () => {
  // The call and the return are adjacent: no delayed navigation.
  assert.match(
    chat,
    /setBlockConfirm\(false\);\s*settlePeerBlocked\(false\);/,
  );
  assert.match(
    chat,
    /onPeerBlockedRef\.current\?\.\(address\);\s*\n\s*if \(!exitAfterReport\) \{\s*\n\s*onBackRef\.current\(\);\s*\n\s*\}/,
  );
  assert.ok(!chat.includes("BLOCK_BACK_MS"));
  // One reread on mount, one on every header-menu open.
  assert.equal(chat.match(/void refreshBlockState\(\);/g)?.length, 2);
  const tabs = source("../src/AppTabs.tsx");
  assert.match(tabs, /setListToast\(t\.blocked\.blockedToast\)/);
  assert.match(tabs, /onPeerBlocked=\{\(peer\) => \{/);
  const chatsList = source("../src/ChatsScreen.tsx");
  // The row drops before the refresh: the list filters the blocked address.
  assert.match(chatsList, /blockedAddress/);
  assert.match(
    chatsList,
    /const target = addressKey\(blockedAddress\.address\);\s*setConversations\(\(rows\) =>\s*rows\.filter\(\(row\) => addressKey\(row\.address\) !== target\),\s*\);/,
  );
  // The list-level toast mirrors BlockedAccounts.
  assert.match(chatsList, /className="ob-toast"/);
});

test("a failed optional block keeps the report receipt and says so", () => {
  assert.match(flow, /blockFailed = true/);
  assert.match(flow, /return \{ kind: "receipt", receipt: response, blockFailed \}/);
  assert.match(sheet, /setBlockFailed\(outcome\.blockFailed\)/);
  assert.match(sheet, /t\.report\.blockFailedNote/);
  // The receipt is still shown after the block failure.
  assert.ok(
    sheet.indexOf("setReceipt(outcome.receipt)") <
      sheet.indexOf("setBlockFailed(outcome.blockFailed)"),
  );
  assert.match(sheet, /role="status"/);
});

test("the report sheet offers to block only after the report is accepted", () => {
  assert.match(sheet, /t\.report\.alsoBlock/);
  assert.match(sheet, /core\.reportSubmit\(request\)/);
  assert.match(sheet, /const blockAdd = core\.blockAdd;/);
  // The flow blocks only after the report is accepted.
  assert.match(
    flow,
    /response = await input\.submit\([\s\S]*?if \(input\.alsoBlock && input\.block\) \{[\s\S]*?await input\.block\(input\.address\);/,
  );
});

test("the chats list filters blocked peers as an idempotent guard", () => {
  const chatsList = source("../src/ChatsScreen.tsx");
  assert.match(chatsList, /core\.blockList\(\{ localOnly: true \}\)/);
  assert.match(chatsList, /new Set\(/);
  assert.match(
    chatsList,
    /\(blocks\?\.blocks \?\? \[\]\)\.map\(\(row\) => addressKey\(row\.address\)\)/,
  );
  assert.match(
    chatsList,
    /rows\.filter\(\(row\) => !blocked\.has\(addressKey\(row\.address\)\)\)/,
  );
});
