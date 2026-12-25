import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { displayAddress, peerDisplayName, shortAddress } from "../src/chats.ts";
import { STRINGS } from "../src/i18n.ts";

const contact = readFileSync(
  new URL("../src/ContactPage.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const keelApp = readFileSync(
  new URL("../src/KeelApp.tsx", import.meta.url),
  "utf8",
);

const ADDRESS = "kl1qypvvcr" + "mxqj8c7d6z9r2t4v5x7xeyv";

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

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

test("ContactPage reuses existing profile i18n keys in both locales", () => {
  const keys = new Set(
    Array.from(contact.matchAll(/t\.profile\.(\w+)/g), (match) => match[1]),
  );
  assert.ok(keys.size > 0);
  for (const locale of ["en", "zh-Hans"] as const) {
    const profile = STRINGS[locale].profile as unknown as Record<
      string,
      unknown
    >;
    for (const key of keys) {
      assert.ok(key in profile, `${locale}.profile.${key} exists`);
    }
  }
  // Finalized copy for the address card feedback and labels.
  assert.equal(STRINGS.en.profile.addressLabel, "Address");
  assert.equal(STRINGS.en.profile.copyAddress, "Copy address");
  assert.equal(STRINGS.en.profile.addressCopied, "Address copied.");
  assert.equal(STRINGS.en.profile.copyFailed, "Couldn’t copy the address.");
  assert.equal(STRINGS["zh-Hans"].profile.addressLabel, "地址");
  assert.equal(STRINGS["zh-Hans"].profile.copyAddress, "复制地址");
  assert.equal(STRINGS["zh-Hans"].profile.addressCopied, "地址已复制。");
  assert.equal(STRINGS["zh-Hans"].profile.copyFailed, "无法复制地址。");
  // No QR or share copy belongs on this page.
  assert.doesNotMatch(contact, /showQr|QR|share/i);
});

test("identity header is open, centered, and never shows the short address", () => {
  const identity = slice(
    contact,
    '<div className="contact-identity">',
    "</div>",
  );
  assert.match(identity, /className="profile-avatar large"/);
  assert.match(identity, /<AvatarImage[\s\S]*width=\{96\} height=\{96\}/);
  assert.match(identity, /<p className="contact-name">\{displayName\}<\/p>/);
  assert.doesNotMatch(identity, /shortAddress|displayAddress|address/);

  // Short address is only the no-nickname name fallback.
  assert.match(contact, /peerDisplayName\(contact\.nickname, address\)/);
  assert.match(contact, /const displayName = nickname \?\? shortAddress\(address\);/);
  assert.equal(peerDisplayName("", ADDRESS), null);
  assert.equal(peerDisplayName(shortAddress(ADDRESS), ADDRESS), null);
  assert.equal(peerDisplayName(displayAddress(ADDRESS), ADDRESS), null);
  assert.equal(peerDisplayName("Otis", ADDRESS), "Otis");

  // The old card header (avatar + name + short address together) is gone.
  assert.doesNotMatch(contact, /profile-contact-head|profile-contact-addr/);
  assert.doesNotMatch(styles, /\.profile-contact-head|\.profile-contact-addr/);

  const hero = cssRule(".contact-identity");
  assert.match(hero, /align-items:\s*center;/);
  assert.match(hero, /text-align:\s*center;/);
  assert.doesNotMatch(hero, /border:|background:/);
  const avatarRule = cssRule(".profile-avatar.large");
  assert.match(avatarRule, /width:\s*96px;/);
  assert.match(avatarRule, /height:\s*96px;/);
  const name = cssRule(".contact-name");
  assert.match(name, /font-size:\s*22px;/);
  assert.match(name, /font-weight:\s*700;/);
  assert.match(name, /overflow-wrap:\s*anywhere;/);
  assert.doesNotMatch(name, /text-overflow|line-clamp|white-space:\s*nowrap/);
});

test("address card shows the full uppercase address and copies the canonical lowercase value", () => {
  const cardStart = contact.indexOf('className="settings-card contact-address-card"');
  assert.ok(cardStart > 0, "address card exists");
  const card = slice(contact, 'className="settings-card contact-address-card"', "</section>");
  assert.match(card, /<span className="contact-card-label">\{t\.profile\.addressLabel\}<\/span>/);
  assert.match(card, /className="secondary contact-copy-button"/);
  assert.match(card, /<CopyIcon \/>/);
  assert.match(card, /<span>\{t\.profile\.copyAddress\}<\/span>/);
  assert.match(
    card,
    /<p className="settings-address-value contact-address-value mono">\s*\{displayAddress\(address\)\}\s*<\/p>/,
  );
  assert.doesNotMatch(card, /shortAddress|dock-row|text-overflow/);

  // Copy stays enabled and writes the canonical lowercase `kl1…` address.
  assert.match(contact, /copyAddressText\(address\)/);
  assert.ok(!contact.includes("copyAddressText(displayAddress"));
  assert.equal(displayAddress(ADDRESS), ADDRESS.toUpperCase());
  const copyButton = slice(card, "<button", "</button>");
  assert.match(copyButton, /type="button"/);
  assert.doesNotMatch(copyButton, /disabled/);
  assert.doesNotMatch(copyButton, /location|reload/);

  // Inline SVG copy icon, hidden from assistive tech.
  assert.match(contact, /function CopyIcon\(\)/);
  const icon = slice(contact, "function CopyIcon()", "function noteProblemText");
  assert.match(icon, /<svg/);
  assert.match(icon, /aria-hidden="true"/);
  assert.match(icon, /<rect/);
  assert.match(icon, /<path/);

  // Card header layout and button shape.
  assert.match(cssRule(".settings-card"), /border:\s*1px solid var\(--line\);/);
  assert.match(cssRule(".settings-card"), /border-radius:\s*14px;/);
  assert.match(cssRule(".contact-address-card"), /border-radius:\s*15px;/);
  assert.match(cssRule(".contact-address-card"), /padding:\s*12px 14px;/);
  const head = cssRule(".contact-card-head");
  assert.match(head, /display:\s*flex;/);
  assert.match(head, /align-items:\s*center;/);
  assert.match(head, /justify-content:\s*space-between;/);
  const label = cssRule(".contact-card-label");
  assert.match(label, /font-size:\s*15px;/);
  assert.match(label, /font-weight:\s*600;/);
  assert.match(label, /color:\s*var\(--text-muted\);/);
  const copy = cssRule(".contact-card-head .secondary");
  assert.match(copy, /width:\s*auto;/);
  assert.match(copy, /min-height:\s*44px;/);
  assert.match(copy, /white-space:\s*nowrap;/);
  assert.match(
    styles,
    /html\.keel-platform-android \.primary,\s*html\.keel-platform-android \.secondary\s*\{[^}]*min-height:\s*48px;/,
  );

  // Full address wraps, never truncates, and stays selectable (address whitelist).
  const value = cssRule(".contact-address-value");
  assert.match(value, /font-size:\s*15px;/);
  assert.match(value, /line-height:\s*1\.65;/);
  assert.match(value, /overflow-wrap:\s*anywhere;/);
  assert.match(value, /word-break:\s*break-all;/);
  assert.match(value, /color:\s*var\(--text\);/);
  assert.match(
    styles,
    /\.settings-address-value,\s*\.settings-url,\s*\.qr-address,\s*\.message-link-value\s*\{[^}]*user-select:\s*text;[^}]*-webkit-touch-callout:\s*default;/,
  );
  assert.match(
    keelApp,
    /"\.settings-address-value,\.settings-url,\.qr-address,\.message-link-value"/,
  );
});

test("copy feedback is conditional inline status cleared after 2400ms", () => {
  assert.match(contact, /\{copyNotice \? \(/);
  assert.match(
    contact,
    /className=\{`contact-address-status\$\{copyNotice\.failed \? " failed" : ""\}`\}/,
  );
  assert.match(contact, /role="status"/);
  assert.match(contact, /aria-live="polite"/);
  assert.match(contact, /\{copyNotice\.text\}/);
  // The empty resident alert is gone; success/failure both map to the status line.
  assert.doesNotMatch(contact, /role="alert">\s*\{copyNotice/);
  assert.match(contact, /outcome === "copied" \? t\.profile\.addressCopied : t\.profile\.copyFailed/);
  assert.match(contact, /failed: outcome !== "copied"/);
  assert.match(contact, /setTimeout\(\(\) => setCopyNotice\(null\), 2400\)/);
  // Feedback sits inside the address card, not in a floating toast.
  const card = slice(contact, 'className="settings-card contact-address-card"', "</section>");
  assert.match(card, /contact-address-status/);
  assert.equal(contact.match(/className="ob-toast"/g)?.length, 1);
  const toast = slice(contact, 'className="ob-toast"', "</div>");
  assert.match(toast, /\{savedToast\}/);

  const status = cssRule(".contact-address-status");
  assert.match(status, /font-size:\s*13px;/);
  assert.match(status, /color:\s*var\(--accent-ink\);/);
  assert.match(cssRule(".contact-address-status.failed"), /color:\s*var\(--danger-ink\);/);
});

test("note card and destructive-action boundaries are preserved", () => {
  // Note view/edit states, validation, toast and focus return stay intact.
  assert.match(contact, /validateNote\(draft\)/);
  assert.match(contact, /maxLength=\{128\}/);
  assert.match(contact, /setSavedToast\(t\.profile\.noteSaved\)/);
  assert.match(contact, /setNote\(previous\)/);
  assert.match(contact, /setNoteSaveError\(t\.profile\.saveFailed\)/);
  assert.match(contact, /noteReturnRef\.current\?\.focus\(\)/);
  assert.match(contact, /className="profile-row contact-note-card"/);
  assert.match(contact, /className="profile-note">\{t\.profile\.noteHint\}/);
  assert.match(contact, /\{note \|\| t\.profile\.noteUnset\}/);
  // Report / block live in the conversation menu, not on the profile page.
  assert.doesNotMatch(contact, /ReportSheet|reportConversation|Block|blocked|onBlock|unblock/i);
});

test("note editor actions put Cancel before Save in a labelled action row", () => {
  const actionsStart = contact.indexOf(
    'className="profile-actions contact-note-actions"',
  );
  assert.ok(actionsStart > 0, "note actions container exists");
  const containerStart = contact.lastIndexOf("<div", actionsStart);
  assert.ok(containerStart >= 0 && containerStart < actionsStart);
  const blockEnd = contact.indexOf("</div>", actionsStart);
  assert.ok(blockEnd > actionsStart);
  const container = contact.slice(containerStart, blockEnd);
  assert.match(container, /aria-busy=\{saving\}/);

  const block = contact.slice(actionsStart, blockEnd);
  const cancelAt = block.indexOf("className=\"secondary\"");
  const saveAt = block.indexOf("className=\"primary\"");
  assert.ok(cancelAt > 0 && saveAt > cancelAt, "Cancel button precedes Save button");
  assert.ok(
    block.indexOf("{t.profile.cancel}") > cancelAt &&
      block.indexOf("{t.profile.cancel}") < saveAt,
  );
  assert.ok(block.indexOf("{t.profile.save}") > saveAt);

  const cancelButton = slice(block, 'className="secondary"', "</button>");
  assert.match(cancelButton, /type="button"/);
  assert.match(cancelButton, /disabled=\{saving\}/);
  assert.match(cancelButton, /onClick=\{cancelEditing\}/);
  const saveButton = slice(block, 'className="primary"', "</button>");
  assert.match(saveButton, /type="button"/);
  assert.match(saveButton, /disabled=\{!check\.ok \|\| saving\}/);
  assert.match(saveButton, /onClick=\{\(\) => void saveNote\(\)\}/);
});

test("contact note action CSS is scoped and preserves legacy profile-actions layout", () => {
  const actions = cssRule(".contact-page .contact-note-actions");
  assert.match(actions, /justify-content:\s*flex-end;/);
  assert.match(actions, /align-items:\s*center;/);
  assert.match(actions, /gap:\s*10px;/);
  assert.match(actions, /margin-top:\s*4px;/);

  const buttons = cssRule(".contact-page .contact-note-actions > button");
  assert.match(buttons, /width:\s*auto;/);
  assert.match(buttons, /flex:\s*none;/);
  assert.match(buttons, /min-width:\s*72px;/);
  assert.match(buttons, /min-height:\s*44px;/);
  assert.match(buttons, /padding:\s*10px 16px;/);
  assert.match(buttons, /border-radius:\s*11px;/);
  assert.match(buttons, /font-size:\s*13px;/);
  assert.match(buttons, /line-height:\s*1\.2;/);

  const secondary = cssRule(".contact-page .contact-note-actions > .secondary");
  assert.match(secondary, /border:\s*1px solid var\(--border-control\);/);
  assert.match(secondary, /background:\s*transparent;/);
  assert.match(secondary, /color:\s*var\(--text\);/);
  assert.match(secondary, /font-weight:\s*600;/);

  const primary = cssRule(".contact-page .contact-note-actions > .primary");
  assert.match(primary, /border:\s*1px solid var\(--accent\);/);
  assert.match(primary, /background:\s*var\(--accent\);/);
  assert.match(primary, /color:\s*var\(--on-accent\);/);
  assert.match(primary, /font-weight:\s*700;/);
  assert.match(primary, /padding-left:\s*20px;/);
  assert.match(primary, /padding-right:\s*20px;/);

  const android = cssRule(
    "html.keel-platform-android .contact-page .contact-note-actions > button",
  );
  assert.match(android, /min-height:\s*48px;/);

  // Legacy nickname-editor layout remains shared with AccountPage.
  const legacyActions = cssRule(".profile-actions");
  assert.match(legacyActions, /display:\s*flex;/);
  assert.match(legacyActions, /gap:\s*8px;/);
  assert.match(legacyActions, /margin-top:\s*8px;/);
  const legacyButtons = cssRule(".profile-actions > button");
  assert.match(legacyButtons, /width:\s*auto;/);
  assert.match(legacyButtons, /flex:\s*none;/);
  assert.match(legacyButtons, /min-width:\s*44px;/);
  assert.match(legacyButtons, /padding:\s*9px 8px;/);
  assert.match(legacyButtons, /border-radius:\s*10px;/);
  assert.match(legacyButtons, /font-size:\s*13px;/);
  assert.match(legacyButtons, /min-height:\s*44px;/);
  const legacyPrimary = cssRule(".profile-actions > .primary");
  assert.match(legacyPrimary, /border:\s*1px solid var\(--accent-ink\);/);
  assert.match(legacyPrimary, /background:\s*var\(--accent-dim\);/);
  assert.match(legacyPrimary, /color:\s*var\(--accent-ink\);/);
  assert.match(legacyPrimary, /font-weight:\s*400;/);

  const account = readFileSync(
    new URL("../src/AccountPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(account, /className="profile-actions"/);
  assert.ok(!account.includes("contact-note-actions"));
});
