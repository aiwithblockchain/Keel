import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { REPORT_CATEGORIES } from "@keel/contracts";

import { createDevCoreClient } from "../src/devCoreClient.ts";
import { isMessageMenuKey } from "../src/chats.ts";
import { STRINGS } from "../src/i18n.ts";
import { formatReportTime, reportCategoryLabel, reportEvidenceAvailable } from "../src/reportText.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const chat = source("../src/ChatScreen.tsx");
const requests = source("../src/RequestsScreen.tsx");
const sheet = source("../src/ReportSheet.tsx");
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
  assert.match(chat, /messageMenu && .*sheet-wrap|messageMenu \? \(/);
  // Copy and Report are always in the fixed menu; Reply is out of scope.
  assert.match(chat, /t\.report\.copy/);
  assert.match(chat, /t\.report\.report/);
  assert.ok(!chat.includes("replyTo"));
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

test("outgoing message menus offer Copy only, never Report", () => {
  // Report is gated on the menu message being inbound; Copy is always there.
  assert.match(chat, /messageMenu\.direction === "in" \? \(/);
  assert.match(chat, /onClick=\{\(\) => void copyMessage\(messageMenu\)\}/);
  assert.match(chat, /navigator\.clipboard/);
  // Labels come from i18n, same as the inbound menu.
  assert.match(chat, /\{t\.report\.copy\}/);
  assert.match(chat, /\{t\.report\.cancel\}/);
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
  assert.match(dialog, /focusables\(\)\[0\]\?\.focus\(\)/);
  assert.match(chat, /useDialogFocus\(messageMenu !== null/);
  assert.match(chat, /useDialogFocus\(headerMenu/);
  assert.match(sheet, /useDialogFocus\(true/);
  assert.match(chat, /messageReturnRef\.current\?\.focus\(\)/);
  assert.match(chat, /headerButtonRef\.current\?\.focus\(\)/);
  assert.match(chat, /reportReturnRef\.current\?\.focus\(\)/);
  assert.match(requests, /reportReturnRef\.current\?\.focus\(\)/);
});

test("both request card variants offer Report before blocking or rejecting", () => {
  assert.equal(requests.match(/setReportPeer\(request\.peer\)/g)?.length, 2);
  assert.equal(requests.match(/aria-haspopup="dialog"/g)?.length, 2);
  assert.match(requests, /t\.report\.report/);
  assert.match(requests, /target=\{\{ peer: reportPeer \}\}/);
  // Close button, Escape and system back all restore focus to the trigger.
  assert.match(requests, /function closeReport\(\)/);
  assert.match(requests, /onClose=\{closeReport\}/);
  assert.match(requests, /closeReport\(\);\s*\n\s*return true;/);
});

test("choosing a category submits with the plaintext opt-in off by default", () => {
  assert.match(sheet, /const \[includePlaintext, setIncludePlaintext\] = useState\(false\)/);
  assert.match(sheet, /REPORT_CATEGORIES\.map/);
  assert.match(sheet, /onClick=\{\(\) => void submit\(category\)\}/);
  assert.match(sheet, /disabled=\{submitting\}/);
  // Plaintext is only attached for a message target and only when opted in.
  assert.match(sheet, /messageTarget && includePlaintext/);
  assert.match(sheet, /includePlaintext: true/);
  // The toggle exists only with a message target.
  assert.match(sheet, /\{messageTarget \? \(/);
});

test("the receipt shows the id and absolute time", () => {
  assert.match(sheet, /receiptId\(receipt\.reportId\)/);
  assert.match(sheet, /receiptTime\(formatReportTime\(receipt\.receivedAt, locale\)\)/);
  assert.match(sheet, /role="status"/);
});

test("failures map to NETWORK / INVALID_INPUT with a retry path", () => {
  assert.match(sheet, /code === "NETWORK"/);
  assert.match(sheet, /code === "INVALID_INPUT"/);
  assert.match(sheet, /retryHint/);
  // Categories stay enabled after a failure; only an in-flight call blocks.
  assert.match(sheet, /if \(submitting\)/);
});

test("media messages hide the evidence opt-in and never send plaintext", () => {
  const media = {
    kind: "attachment",
    attachments: [{}],
  } as unknown as Parameters<typeof reportEvidenceAvailable>[0];
  const text = { kind: "text", text: "hello" } as Parameters<
    typeof reportEvidenceAvailable
  >[0];
  assert.equal(reportEvidenceAvailable(media), false);
  assert.equal(reportEvidenceAvailable(text), true);
  // The sheet only exposes plaintext for a text message target.
  assert.match(
    sheet,
    /const messageTarget = "messageId" in target && allowEvidence/,
  );
  assert.match(chat, /reportEvidenceAvailable\(messageMenu\)/);
  assert.match(chat, /allowEvidence=\{reportAllowEvidence\}/);
});

test("the dev client fakes a report but stays locked until unlock", async () => {
  const core = createDevCoreClient();
  await assert.rejects(
    core.reportSubmit({ target: { peer: "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u" }, category: "spam" }),
    (failure) => (failure as { code?: string }).code === "VAULT_LOCKED",
  );
  assert.match(dev, /dev-report-\$\{devNextId\+\+\}/);
  assert.match(dev, /__keelTestFailReport/);
});
