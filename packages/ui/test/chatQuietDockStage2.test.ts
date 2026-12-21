import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { peerDisplayName, shortAddress } from "../src/chats.ts";
import { STRINGS } from "../src/i18n.ts";
import {
  messageExpiryLabel,
  normalizeMessageExpirySetting,
} from "../src/settingsSections.ts";
import {
  reportMessageQuote,
  reportPeerTargetLabel,
} from "../src/reportText.ts";

const read = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const contact = read("ContactPage.tsx");
const report = read("ReportSheet.tsx");
const viewer = read("MediaViewer.tsx");
const chat = read("ChatScreen.tsx");
const styles = read("styles.css");

function cssBodies(selector: string): string[] {
  const bodies: string[] = [];
  const stripped = styles.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of stripped.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = match[1]
      .split(",")
      .map((item) => item.trim().replace(/\s+/g, " "));
    if (selectors.includes(selector)) {
      bodies.push(match[2]);
    }
  }
  return bodies;
}

function cssRule(selector: string): string {
  const bodies = cssBodies(selector);
  assert.ok(bodies.length > 0, `the ${selector} rule exists`);
  return bodies.join("\n");
}

test("ContactPage plan A shows the full address card and copies the canonical value", () => {
  // 2026-12-21 Contact plan A: full address in its own card; the short address
  // only stands in as the name when no nickname is known.
  assert.match(contact, /displayAddress\(address\)/);
  assert.match(contact, /peerDisplayName\(contact\.nickname, address\)/);
  assert.match(contact, /nickname \?\? shortAddress\(address\)/);
  assert.doesNotMatch(contact, /profile-contact-addr/);
  // Copy sends the canonical lowercase full address (same as menu/account).
  assert.match(contact, /copyAddressText\(address\)/);
  assert.ok(!contact.includes("copyAddressText(displayAddress"));
  // The page form stays; keyboard/safe-area padding and 44px targets apply.
  assert.match(contact, /className="profile-page contact-page"/);
  assert.match(contact, /noteSaveError \|\| hint/);
  assert.match(contact, /className="settings-address-value contact-address-value mono"/);
  assert.match(cssRule(".contact-page"), /padding-bottom: 16px;/);
  assert.doesNotMatch(cssRule(".contact-page"), /--keel-(env|nav-safe|safe)-/);
  assert.match(cssRule(".profile-row > .secondary"), /min-height: 44px/);
  assert.match(cssRule(".contact-card-head .secondary"), /min-height: 44px/);
  assert.match(cssRule(".profile-actions > button"), /min-height: 44px/);
});

test("compact sheet, profile and pending-voice controls keep 44px targets", () => {
  assert.match(cssRule(".ghost"), /min-width: 44px/);
  assert.match(cssRule(".ghost"), /min-height: 44px/);
  assert.match(cssRule(".profile-actions > button"), /min-width: 44px/);
  assert.match(cssRule(".profile-actions > button"), /min-height: 44px/);
  assert.match(cssRule("button.msg-voice"), /min-height: 44px/);
  // The downloaded voice player keeps its own 44x44 play control.
  assert.match(cssRule("button.msg-voice-play"), /min-width: 44px/);
  assert.match(cssRule("button.msg-voice-play"), /min-height: 44px/);
});

test("ReportSheet is a Quiet Dock sheet with strict target display", () => {
  assert.match(report, /className="sheet sheet-dock report-sheet"/);
  assert.match(report, /className="sheet-handle" aria-hidden="true"/);
  assert.match(report, /aria-labelledby="report-sheet-title"/);
  assert.match(report, /peerNickname\?: string/);
  assert.match(report, /messageSummary\?: string/);
  assert.match(report, /shortAddress|reportPeerTargetLabel/);
  assert.match(report, /peerNickname/);
  assert.match(report, /reportMessageQuote/);
  assert.match(report, /reportPeerTargetLabel\(peerNickname, address\)/);
  assert.doesNotMatch(report, /toUpperCase\(\)/);
  assert.doesNotMatch(report, /displayAddress/);
  // Evidence / Also block are pressed buttons, disabled while submitting.
  assert.match(report, /report-check\$\{includePlaintext \? " on" : ""\}/);
  assert.match(report, /report-check\$\{alsoBlock \? " on" : ""\}/);
  assert.match(report, /aria-pressed=\{includePlaintext\}/);
  assert.match(report, /aria-pressed=\{alsoBlock\}/);
  assert.match(report, /disabled=\{submitting\}/);
  // Error copy uses the danger token class.
  assert.match(report, /className="report-error" role="alert"/);
  // The receipt keeps blockFailedNote and stays a status region.
  assert.match(report, /report-block-failed/);
  assert.match(report, /role="status"/);
  // Chat passes the peer nickname and the message summary.
  assert.match(chat, /peerNickname=\{peerProfile\?\.nickname\}/);
  assert.match(chat, /setReportMessageSummary/);
  assert.match(chat, /messageSummary=\{reportMessageSummary\}/);
});

test("MediaViewer uses dialog focus and the Quiet Dock controls", () => {
  assert.match(viewer, /useDialogFocus\(true, dialogRef, closeViewer\)/);
  assert.match(viewer, /role="dialog"/);
  assert.match(viewer, /aria-modal="true"/);
  assert.match(viewer, /aria-labelledby="viewer-title"/);
  assert.match(viewer, /id="viewer-title"/);
  assert.match(viewer, /className="viewer-bar"/);
  assert.match(viewer, /className="viewer-count"/);
  assert.match(viewer, /className="viewer-meta"/);
  assert.match(viewer, /className="viewer-note"/);
  assert.match(viewer, /t\.chat\.viewerPrivacyNote/);
  assert.doesNotMatch(viewer, /t\.chat\.attachPrivacyNote/);
  assert.match(viewer, /t\.chat\.zoomHintBrowse/);
  assert.match(viewer, /aria-label=\{t\.chat\.previousPhoto\}/);
  assert.match(viewer, /aria-label=\{t\.chat\.nextPhoto\}/);
  assert.match(viewer, /disabled=\{!canPrev\}/);
  assert.match(viewer, /disabled=\{!canNext\}/);
  // Paging is the shared clamp, never wrap-around.
  assert.match(viewer, /stepIndex/);
  assert.doesNotMatch(viewer, /% count/);
  // Chat wires position, total, size, filename and focus return to the thumbnail.
  assert.match(chat, /position=\{viewer\.index \+ 1\}/);
  assert.match(chat, /total=\{viewer\.entries\.length\}/);
  assert.match(chat, /sizeBytes=\{sizeBytes\}/);
  assert.match(chat, /fileName=\{owner\?\.attachments\?\.\[0\]\?\.filename\}/);
  assert.match(viewer, /\{fileName \|\| t\.chat\.photo\}/);
  assert.match(chat, /restoreViewerFocus\(entry\.key\)/);
  // The meta row keeps the name truncatable and the size unshrunk.
  const metaStart = viewer.indexOf('<div className="viewer-meta">');
  const metaEnd = viewer.indexOf("</div>", metaStart);
  assert.ok(metaStart >= 0 && metaEnd > metaStart);
  const meta = viewer.slice(metaStart, metaEnd);
  assert.match(meta, /<span>\{fileName \|\| t\.chat\.photo\}<\/span>/);
  assert.match(meta, /<span>\{formatBytes\(sizeBytes\)\}<\/span>/);
  assert.match(
    cssRule(".viewer-meta > span:first-child"),
    /min-width:\s*0/,
  );
  assert.match(
    cssRule(".viewer-meta > span:first-child"),
    /overflow:\s*hidden/,
  );
  assert.match(
    cssRule(".viewer-meta > span:first-child"),
    /text-overflow:\s*ellipsis/,
  );
  assert.match(
    cssRule(".viewer-meta > span:first-child"),
    /white-space:\s*nowrap/,
  );
  assert.match(
    cssRule(".viewer-meta > span:last-child"),
    /flex:\s*0 0 auto/,
  );
  assert.match(chat, /tabIndex=\{0\}/);
  assert.match(cssRule(".viewer-actions .icon-btn"), /width: 44px/);
  assert.match(cssRule(".viewer-actions .icon-btn"), /height: 44px/);
  assert.match(
    cssRule(".viewer-notice"),
    /calc\(24px \+ var\(--keel-safe-bottom, 0px\)\)/,
  );
  assert.doesNotMatch(cssRule(".viewer-notice"), /--keel-(env|nav-safe)-/);
  assert.match(cssRule(".icon-btn::after"), /inset: -7px/);
});

test("stage 2 report and viewer styling follows Quiet Dock tokens", () => {
  assert.match(cssRule(".report-categories"), /display: grid/);
  assert.match(cssRule(".report-categories"), /grid-template-columns: 1fr 1fr/);
  assert.match(cssRule(".report-check"), /min-height: 44px/);
  assert.match(cssRule(".report-category"), /min-height: 44px/);
  assert.match(cssRule(".report-error"), /color: var\(--danger-ink\)/);
  assert.match(cssRule(".report-block-failed"), /color: var\(--danger-ink\)/);
});

test("ChatScreen closes the two stage 1 P2 gaps", () => {
  assert.match(chat, /useSyncExternalStore\(\s*membership\.subscribe/);
  assert.match(chat, /membershipEnforced\(membership\)/);
  assert.match(chat, /membership\.phase\(\) === "expired"/);
  // Unknown non-null expiry selects no option and never claims Off.
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(settings, /normalizeMessageExpirySetting\(settings\.messageExpirySecs\)/);
  assert.match(settings, /const selected = messageExpiry === option\.secs;/);
  assert.equal(normalizeMessageExpirySetting(123), "unknown");
  assert.equal(normalizeMessageExpirySetting(undefined), "unknown");
  assert.equal(normalizeMessageExpirySetting(null), null);
  assert.equal(messageExpiryLabel("unknown", STRINGS.en), "");
  assert.equal(messageExpiryLabel(undefined, STRINGS.en), "");
});

test("stage 2 i18n keys exist in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    for (const key of [
      t.chat.zoomHintBrowse,
      t.chat.previousPhoto,
      t.chat.nextPhoto,
      t.chat.viewerPosition(1, 3),
      t.chat.viewerPrivacyNote,
      t.report.targetLine("sample"),
      t.report.thisMessage,
    ]) {
      assert.ok(key.length > 0, `${locale} key must be non-empty`);
    }
    assert.ok(t.chat.viewerPosition(1, 3).includes("1"));
    assert.ok(t.chat.viewerPosition(1, 3).includes("3"));
  }
  // The viewer note is the server-copy sentence only (P2-2).
  assert.equal(
    STRINGS.en.chat.viewerPrivacyNote,
    "Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chat.viewerPrivacyNote,
    "服务器副本在发送 7 天后删除，或对方确认收到后提前删除。",
  );
});

test("peerDisplayName filters address-like nicknames case-insensitively", () => {
  const address = "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u";
  const short = shortAddress(address);
  assert.equal(peerDisplayName("Alice", address), "Alice");
  assert.equal(peerDisplayName("  Alice  ", address), "Alice");
  assert.equal(peerDisplayName(undefined, address), null);
  assert.equal(peerDisplayName("   ", address), null);
  // Full address in any letter case is never a nickname.
  assert.equal(peerDisplayName(address, address), null);
  assert.equal(peerDisplayName(address.toUpperCase(), address), null);
  // Short address in any letter case is never a nickname.
  assert.equal(peerDisplayName(short, address), null);
  assert.equal(peerDisplayName(short.toLowerCase(), address), null);
});

test("ReportSheet target helpers produce strict-address and quote output", () => {
  const address = "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u";
  const short = shortAddress(address);
  assert.equal(reportPeerTargetLabel("Alice", address), `Alice · ${short}`);
  assert.equal(reportPeerTargetLabel(undefined, address), short);
  assert.equal(reportPeerTargetLabel(address.toUpperCase(), address), short);
  assert.equal(reportPeerTargetLabel(short.toLowerCase(), address), short);
  assert.ok(
    !reportPeerTargetLabel("Alice", address).includes(address.toUpperCase()),
  );

  assert.equal(reportMessageQuote("hello", "this message"), "“hello”");
  assert.equal(reportMessageQuote("   ", "this message"), "this message");
  const long = "a".repeat(60);
  assert.equal(reportMessageQuote(long, "this message"), `“${"a".repeat(42)}…”`);
  // Code-point truncation never splits a surrogate pair.
  const emoji = "😀".repeat(50);
  const quoted = reportMessageQuote(emoji, "this message");
  assert.equal(quoted, `“${"😀".repeat(42)}…”`);
  // 42 emoji plus the two curly quotes and the ellipsis.
  assert.equal(Array.from(quoted).length, 45);
});

test("viewer-notice Retry lives inside the MediaViewer dialog root", () => {
  // P1-1 regression guard: no sibling notice outside role=dialog/aria-modal.
  assert.doesNotMatch(chat, /<div className="viewer-notice"/);
  assert.match(chat, /failureNotice=\{failureNotice\}/);
  assert.match(chat, /onRetry: \(\) => retryDownload\(entry\.mediaId\)/);
  const rootStart = viewer.indexOf("ref={dialogRef}");
  assert.ok(rootStart > 0, "MediaViewer dialog root has dialogRef");
  const dialogMarkup = viewer.slice(rootStart);
  assert.match(dialogMarkup, /role="dialog"/);
  assert.match(dialogMarkup, /aria-modal="true"/);
  assert.match(dialogMarkup, /aria-labelledby="viewer-title"/);
  assert.match(dialogMarkup, /className="viewer-notice" role="alert"/);
  assert.match(
    dialogMarkup,
    /className="viewer-notice" role="alert"[\s\S]*onClick=\{failureNotice\.onRetry\}/,
  );
  // The focus trap uses the same dialogRef that owns the notice.
  assert.match(viewer, /useDialogFocus\(true, dialogRef, closeViewer\)/);
});
