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
  // The same state opens the sheet and drives the AX expanded flag.
  assert.match(trigger, /setHeaderMenu\(true\)/);
  assert.match(chat, /\{headerMenu \? \(/);
  const menu = headerMenuSlice();
  assert.match(menu, /className="sheet-wrap show"\s*role="dialog"/);
  assert.match(menu, /role="dialog"\s*aria-modal="true"/);
});

test("the header menu exposes its actions as menu items", () => {
  const menu = headerMenuSlice();
  // No aria-label on the inner menu: the surrounding dialog is already named.
  assert.match(menu, /className="report-menu-actions" role="menu">/);
  assert.doesNotMatch(
    menu,
    /className="report-menu-actions"\s+role="menu"\s+aria-label/,
  );
  // Report and Cancel are unconditional items.
  assert.match(
    menu,
    /role="menuitem"\s*\n\s*onClick=\{\(\) => \{[\s\S]{0,200}setReportTarget\(\{ peer: address \}\)/,
  );
  assert.match(menu, /role="menuitem"\s*\n\s*onClick=\{closeHeaderMenu\}/);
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
