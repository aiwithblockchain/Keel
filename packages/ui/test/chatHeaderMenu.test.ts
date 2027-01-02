import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const chat = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

// Source scanning matches the repo's existing UI-test style: these assertions
// pin the DOM/AX contract without a browser renderer.
function headerMenuSlice(): string {
  const start = chat.indexOf("{headerMenu ? (");
  assert.ok(start >= 0, "the header menu is conditionally rendered");
  const end = chat.indexOf("{blockConfirm ? (", start);
  assert.ok(end > start, "the header menu block is bounded");
  return chat.slice(start, end);
}

test("the ⋯ trigger is a labelled dialog launcher that reports its open state", () => {
  const anchor = chat.indexOf("ref={headerButtonRef}");
  assert.ok(anchor >= 0, "the trigger carries the return-focus ref");
  const trigger = chat.slice(
    chat.lastIndexOf("<button", anchor),
    chat.indexOf("</button>", anchor),
  );
  assert.match(trigger, /type="button"/);
  assert.match(trigger, /aria-label=\{t\.report\.headerMenuTitle\}/);
  // The surface is a titled, modal action sheet, so the launcher announces a
  // dialog; the inner menu stays for item semantics only.
  assert.match(trigger, /aria-haspopup="dialog"/);
  assert.match(trigger, /aria-expanded=\{headerMenu\}/);
  assert.doesNotMatch(trigger, /\brole=/);
  // The same state opens the sheet and drives the AX expanded flag.
  assert.match(trigger, /setHeaderMenu\(true\)/);
  assert.match(chat, /\{headerMenu \? \(/);
  const menu = headerMenuSlice();
  assert.match(menu, /className="sheet-wrap show"\s*role="dialog"/);
  assert.match(menu, /role="dialog"\s*aria-modal="true"/);
});

test("the header menu exposes its actions as menu items", () => {
  const menu = headerMenuSlice();
  // The dock sheet is the labelled dialog; the inner list stays a menu.
  assert.match(menu, /ref=\{headerMenuListRef\}\s*\n\s*role="menu"/);
  assert.match(menu, /aria-labelledby="header-menu-title"/);
  assert.doesNotMatch(
    menu,
    /ref=\{headerMenuListRef\}[\s\S]{0,80}aria-label=/,
  );
  // Identity card + action rows: contact and copy live on the identity card,
  // then report and block/unblock. Disappearing messages moved to Settings,
  // so the conversation menu has no entry.
  assert.match(menu, /className="dock-identity"/);
  assert.match(menu, /t\.chat\.viewContact/);
  assert.match(menu, /t\.profile\.copyAddress/);
  assert.match(
    menu,
    /<span className="addr mono">\{shortAddress\(address\)\}<\/span>\s*<button\s+className="dock-identity-copy"[\s\S]{0,200}aria-label=\{t\.profile\.copyAddress\}[\s\S]{0,120}void copyPeerAddress\(\)/,
  );
  assert.match(
    menu,
    /className="dock-identity-open"[\s\S]{0,120}aria-label=\{t\.chat\.viewContact\}[\s\S]{0,80}onClick=\{openPeerContact\}/,
  );
  // The old duplicate rows are gone from the action card.
  assert.doesNotMatch(
    menu,
    /className="dock-row"[\s\S]{0,200}t\.chat\.viewContact/,
  );
  assert.doesNotMatch(
    menu,
    /className="dock-row"[\s\S]{0,200}t\.profile\.copyAddress/,
  );
  assert.doesNotMatch(menu, /disappearing/i);
  assert.match(
    menu,
    /role="menuitem"\s*\n\s*onClick=\{\(\) => \{[\s\S]{0,200}setReportTarget\(\{ peer: address \}\)/,
  );
  assert.match(menu, /t\.chat\.reportConversation/);
  // Unblock and Block are exclusive branches; both keep the item role and
  // their disabled-while-busy behaviour.
  assert.match(
    menu,
    /role="menuitem"\s*\n\s*disabled=\{blockBusy\}\s*\n\s*onClick=\{\(\) => void unblockPeer\(\)\}/,
  );
  assert.match(
    menu,
    /role="menuitem"\s*\n\s*disabled=\{blockBusy\}\s*\n\s*onClick=\{openBlockConfirm\}/,
  );
});

test("opening the menu focuses the first enabled item", () => {
  assert.match(
    chat,
    /useDialogFocus\(\s*headerMenu,\s*headerDialogRef,\s*closeHeaderMenu,\s*'\[role="menuitem"\]:not\(\[disabled\]\)',\s*\)/,
  );
  const focus = readFileSync(
    new URL("../src/dialogFocus.ts", import.meta.url),
    "utf8",
  );
  // Optional selector: absent means the old first-focusable behaviour.
  assert.match(focus, /initialFocusSelector\?: string/);
  assert.match(
    focus,
    /querySelector<HTMLElement>\(initialFocusSelector\) \?\?\s*\n\s*focusables\(\)\[0\]/,
  );
  assert.match(focus, /: focusables\(\)\[0\]/);
  assert.match(focus, /\[open, dialogRef, initialFocusSelector\]/);
});

test("escape, focus entry and focus return stay wired", () => {
  assert.match(
    chat,
    /useDialogFocus\(\s*headerMenu,\s*headerDialogRef,\s*closeHeaderMenu,/,
  );
  assert.match(
    chat,
    /function closeHeaderMenu\(\) \{\s*setHeaderMenu\(false\);\s*headerButtonRef\.current\?\.focus\(\);/,
  );
});

test("header and attach menus share the keyboard helper and roving tabindex", () => {
  assert.match(chat, /useMenuKeyboard\(headerMenu, headerMenuListRef\);/);
  assert.match(
    chat,
    /useMenuKeyboard\(attachMenu, attachMenuListRef, closeAttachMenu\);/,
  );
  const menu = headerMenuSlice();
  assert.match(
    menu,
    /ref=\{headerMenuListRef\}\s*\n\s*role="menu"/,
  );
  assert.match(
    chat,
    /useMenuKeyboard\(\s*messageMenuTarget !== null,\s*messageMenuListRef,\s*closeMessageMenu,\s*\{ deferAutoFocus: true, focusOptions: \{ preventScroll: true \} \},\s*\);/,
  );
  assert.doesNotMatch(chat, /expiryOpen|expiryMenuRef|closeExpiry/);
  const attachStart = chat.indexOf(
    "{attachMenu && media && !locked && !paywallOpen ? (",
  );
  assert.ok(attachStart >= 0, "the attach sheet is conditionally rendered");
  const attach = chat.slice(
    attachStart,
    chat.indexOf(") : null}", attachStart),
  );
  assert.match(attach, /ref=\{attachMenuListRef\}/);
  assert.match(attach, /className="sheet sheet-dock"/);
  assert.match(attach, /role="menu"/);
  assert.match(attach, /role="menuitem"/);
  assert.match(attach, /onClick=\{closeAttachMenu\}/);
  // The header close button stays outside the menu list and is not a menuitem.
  const closeAt = menu.indexOf("aria-label={t.report.close}");
  assert.ok(closeAt > 0);
  const closeButton = menu.slice(
    menu.lastIndexOf("<button", closeAt),
    menu.indexOf("</button>", closeAt),
  );
  assert.doesNotMatch(closeButton, /role="menuitem"/);
  // Identity card (copy, then contact chevron) precedes the menu list; the
  // first enabled menuitem in DOM order is Report conversation, not
  // close/container.
  const copyAt = menu.indexOf("t.profile.copyAddress");
  const viewContactAt = menu.indexOf("t.chat.viewContact");
  const reportAt = menu.indexOf("t.chat.reportConversation");
  assert.ok(copyAt > 0 && viewContactAt > copyAt && reportAt > viewContactAt);
});

test("chat dialogs take their accessible name from the heading once", () => {
  const messageStart = chat.indexOf("{messageMenuTarget ? (");
  const messageEnd = chat.indexOf("{headerMenu ? (", messageStart);
  assert.ok(messageStart >= 0 && messageEnd > messageStart);
  const message = chat.slice(messageStart, messageEnd);
  assert.match(
    message,
    /role="dialog"[\s\S]{0,120}aria-label=\{t\.report\.messageMenuTitle\}/,
  );
  // The compact floating menu has no sheet heading, timestamp or title.
  assert.doesNotMatch(message, /message-menu-title/);
  assert.doesNotMatch(message, /msg-menu-time/);
  assert.doesNotMatch(message, /<h2/);
  assert.doesNotMatch(message, /className="sheet sheet-dock"/);
  // Stage C offers Reply, Copy, Info and inbound Copy address; Report lives in
  // the header menu and on message request cards.
  assert.match(message, /\{t\.chat\.reply\}/);
  assert.match(message, /\{t\.report\.copy\}/);
  assert.match(message, /\{t\.chat\.info\}/);
  assert.match(message, /\{t\.profile\.copyAddress\}/);
  assert.doesNotMatch(message, /\{t\.report\.report\}/);
  assert.equal(message.match(/role="menuitem"/g)?.length, 5);
  assert.doesNotMatch(message, /messageMenu\.direction/);

  const header = headerMenuSlice();
  assert.match(
    header,
    /role="dialog"[\s\S]{0,120}aria-labelledby="header-menu-title"/,
  );
  assert.doesNotMatch(header, /aria-label=\{t\.report\.headerMenuTitle\}/);
  assert.match(
    header,
    /<h2 id="header-menu-title">\{t\.report\.headerMenuTitle\}<\/h2>/,
  );

  const blockStart = chat.indexOf("{blockConfirm ? (");
  const blockEnd = chat.indexOf("{reportTarget ? (", blockStart);
  assert.ok(blockStart >= 0 && blockEnd > blockStart);
  const block = chat.slice(blockStart, blockEnd);
  assert.match(
    block,
    /role="dialog"[\s\S]{0,120}aria-labelledby="block-confirm-title"/,
  );
  assert.doesNotMatch(block, /aria-label=\{t\.blocked\.blockConfirmTitle\}/);
  assert.match(
    block,
    /<h2 id="block-confirm-title">\{t\.blocked\.blockConfirmTitle\}<\/h2>/,
  );

  // The Disappearing panel lives in Settings now; the conversation menu has
  // no dialog of its own beyond the header sheet and block confirm.
  assert.doesNotMatch(chat, /expiryOpen|expiry-sheet-title/);
});
