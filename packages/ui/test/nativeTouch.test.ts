import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const styles = read("styles.css");
const membership = read("membership.css");
const keelApp = read("KeelApp.tsx");
const chatScreen = read("ChatScreen.tsx");
const newChatScreen = read("NewChatScreen.tsx");
const onboarding = read("Onboarding.tsx");
const accountPage = read("AccountPage.tsx");
const contactPage = read("ContactPage.tsx");

function escapeSelector(selector: string): string {
  return selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ruleBody(css: string, selector: string): string {
  const match = css.match(
    new RegExp(`${escapeSelector(selector)}\\s*\\{([^}]*)\\}`),
  );
  assert.ok(match, `missing CSS rule ${selector}`);
  return match[1];
}

function fieldTag(source: string, id: string): string {
  const marker = `id="${id}"`;
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `missing field ${id}`);
  const start = source.lastIndexOf("<", at);
  const end = source.indexOf("/>", at);
  assert.notEqual(end, -1, `missing self-closing field ${id}`);
  return source.slice(start, end + 2);
}

test("reset keeps native-app touch basics and adds viewport/overscroll locks", () => {
  const reset = styles.match(/html,\s*body\s*\{([^}]*)\}/)?.[1];
  assert.ok(reset, "missing html/body reset block");
  assert.match(reset, /-webkit-user-select:\s*none;/);
  assert.match(reset, /user-select:\s*none;/);
  assert.match(reset, /-webkit-touch-callout:\s*none;/);
  assert.match(reset, /-webkit-tap-highlight-color:\s*transparent;/);
  assert.match(reset, /-webkit-text-size-adjust:\s*100%;/);
  assert.match(reset, /text-size-adjust:\s*100%;/);
  assert.match(reset, /overscroll-behavior:\s*none;/);
  assert.match(
    styles,
    /\*::before,\s*\*::after\s*\{[^}]*user-select:\s*none;/,
  );
});

test("addresses and URLs keep native selection and callout", () => {
  const exceptions = styles.match(
    /\.settings-address-value,\s*\.settings-url,\s*\.qr-address,\s*\.message-link-value\s*\{([^}]*)\}/,
  )?.[1];
  assert.ok(exceptions, "missing selection exception rule");
  assert.match(exceptions, /-webkit-user-select:\s*text;/);
  assert.match(exceptions, /user-select:\s*text;/);
  assert.match(exceptions, /-webkit-touch-callout:\s*default;/);
  const editable = ruleBody(styles, "input,\ntextarea");
  assert.match(editable, /width:\s*100%;/);
  const editableSelection = styles.match(
    /input,\s*textarea,\s*\[contenteditable="true"\]\s*\{([^}]*)\}/,
  )?.[1];
  assert.ok(editableSelection, "missing editable selection rule");
  assert.match(editableSelection, /user-select:\s*text;/);
  assert.match(editableSelection, /-webkit-touch-callout:\s*default;/);
  assert.match(editableSelection, /caret-color:\s*var\(--caret\);/);
});

test("text fields use 16px so mobile viewports do not zoom on focus", () => {
  assert.match(
    styles,
    /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\),\s*textarea,\s*select\s*\{[^}]*font-size:\s*16px;/,
  );
  assert.match(ruleBody(styles, ".profile-input"), /font-size:\s*16px;/);
  const importArea = fieldTag(onboarding, "keel-import-words");
  assert.match(importArea, /rows=\{2\}/);
  assert.doesNotMatch(importArea, /minHeight: 160/);
  assert.doesNotMatch(importArea, /fontSize/);
});

test("textareas cannot be resized and composer keeps its metrics", () => {
  assert.match(styles, /textarea\s*\{\s*resize:\s*none;\s*min-height:\s*96px;\s*\}/);
  const composer = ruleBody(styles, ".composer-input");
  assert.match(composer, /line-height:\s*20px;/);
  assert.match(composer, /resize:\s*none;/);
  assert.match(composer, /max-height:\s*132px;/);
  assert.match(composer, /overflow-y:\s*auto;/);
  assert.match(composer, /overflow-x:\s*hidden;/);
});

test("autofill uses the input background and text tokens", () => {
  assert.match(
    styles,
    /input:-webkit-autofill,\s*input:-webkit-autofill:hover,\s*input:-webkit-autofill:focus,\s*textarea:-webkit-autofill\s*\{[^}]*-webkit-box-shadow:\s*0 0 0 1000px var\(--input-bg\) inset;[^}]*-webkit-text-fill-color:\s*var\(--text\);[^}]*caret-color:\s*var\(--caret\);[^}]*transition:\s*background-color 99999s ease-out;/,
  );
});

test("touch active state gives controls immediate pressed feedback", () => {
  assert.match(
    styles,
    /button:not\(:disabled\):active,\s*\[role="button"\]:active,\s*\.avatar-cell:active\s*\{[^}]*filter:\s*brightness\(0\.92\);/,
  );
});

test("keyboard focus shows a ring and pointer focus stays quiet", () => {
  assert.match(
    styles,
    /button:focus-visible,\s*a:focus-visible,\s*\[role="button"\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\);[^}]*outline-offset:\s*2px;/,
  );
  assert.match(
    styles,
    /button:focus:not\(:focus-visible\),\s*a:focus:not\(:focus-visible\),\s*\[role="button"\]:focus:not\(:focus-visible\)\s*\{[^}]*outline:\s*none;/,
  );
  assert.match(styles, /\.msg\.them:focus-visible/);
  assert.match(styles, /\.msg\.me:focus-visible/);
});

test("hover styling only applies to devices with a precise hover pointer", () => {
  assert.match(
    styles,
    /@media \(hover: hover\) and \(pointer: fine\)\s*\{\s*\.icon-btn:hover\s*\{[^}]*\}\s*\}/,
  );
  assert.match(
    styles,
    /@media \(hover: hover\) and \(pointer: fine\)\s*\{\s*\.storage-clear:hover:not\(:disabled\)\s*\{[^}]*\}\s*\}/,
  );
  assert.match(
    styles,
    /@media \(hover: hover\) and \(pointer: fine\)\s*\{\s*\.tab:hover\s*\{[^}]*\}\s*\}/,
  );
  assert.match(
    membership,
    /@media \(hover: hover\) and \(pointer: fine\)\s*\{\s*\.plan-card:hover:not\(:disabled\)\s*\{[^}]*\}\s*\.plan-card\.selected:hover:not\(:disabled\)\s*\{[^}]*\}\s*\}/,
  );
  assert.doesNotMatch(styles, /^\.icon-btn:hover/m);
  assert.doesNotMatch(styles, /^\.storage-clear:hover:not\(:disabled\)/m);
  assert.doesNotMatch(styles, /^\.tab:hover/m);
  assert.doesNotMatch(membership, /^\.plan-card:hover/m);
  assert.doesNotMatch(membership, /^\.plan-card\.selected:hover/m);
});

test("scroll containers contain overscroll without duplicate declarations", () => {
  for (const selector of [
    ".content",
    ".messages",
    ".dialog",
    ".sheet",
    ".export-body",
    ".composer-input",
    ".avatar-picker .avatar-grid",
  ]) {
    const body = ruleBody(styles, selector);
    assert.match(body, /overscroll-behavior:\s*contain;/, selector);
    const declarations = body.match(/overscroll-behavior\s*:/g) ?? [];
    assert.equal(
      declarations.length,
      1,
      `${selector} must declare overscroll-behavior once`,
    );
  }
});

test("document suppresses WebKit context menu and drag outside editable fields", () => {
  const at = keelApp.indexOf('document.addEventListener("contextmenu"');
  assert.notEqual(at, -1, "missing contextmenu listener");
  const start = keelApp.lastIndexOf("useEffect(", at);
  const end = keelApp.indexOf("}, []);", at);
  assert.ok(start >= 0 && end > at, "missing contextmenu effect bounds");
  const effect = keelApp.slice(start, end + "}, []);".length);
  assert.match(
    effect,
    /target\.closest\('input,textarea,\[contenteditable="true"\]'\)/,
  );
  // contextmenu is allowed in editable fields and in copyable text; dragstart
  // is allowed only in editable fields.
  assert.match(
    effect,
    /const isSelectableText = \(target: EventTarget \| null\) =>\s*target instanceof Element &&\s*target\.closest\(\s*"\.settings-address-value,\.settings-url,\.qr-address,\.message-link-value",?\s*\) !== null;/,
  );
  assert.match(
    effect,
    /const onContextMenu = \(event: MouseEvent\) => \{\s*if \(!isEditable\(event\.target\) && !isSelectableText\(event\.target\)\) \{\s*event\.preventDefault\(\);\s*\}\s*\};/,
  );
  assert.match(
    effect,
    /const onDragStart = \(event: DragEvent\) => \{\s*if \(!isEditable\(event\.target\)\) \{\s*event\.preventDefault\(\);\s*\}\s*\};/,
  );
  assert.doesNotMatch(
    effect.slice(effect.indexOf("const onDragStart")),
    /isSelectableText/,
    "dragging copyable text stays blocked",
  );
  assert.match(effect, /document\.addEventListener\("contextmenu", onContextMenu\)/);
  assert.match(effect, /document\.addEventListener\("dragstart", onDragStart\)/);
  assert.match(effect, /document\.removeEventListener\("contextmenu", onContextMenu\)/);
  assert.match(effect, /document\.removeEventListener\("dragstart", onDragStart\)/);
  assert.match(effect, /event\.preventDefault\(\)/);
  assert.doesNotMatch(effect, /stopPropagation/);
});

test("editable fields declare keyboard and autocorrect hints", () => {
  const composerAt = chatScreen.indexOf('className="composer-input"');
  assert.notEqual(composerAt, -1, "missing composer textarea");
  const composerStart = chatScreen.lastIndexOf("<textarea", composerAt);
  const composerEnd = chatScreen.indexOf("/>", composerAt);
  const composer = chatScreen.slice(composerStart, composerEnd + 2);
  assert.match(composer, /enterKeyHint="send"/);
  assert.match(composer, /autoComplete="off"/);
  assert.match(composer, /autoCapitalize="sentences"/);
  assert.match(composer, /spellCheck=\{false\}/);
  assert.doesNotMatch(composer, /autoCorrect/);

  const address = fieldTag(newChatScreen, "keel-new-address");
  assert.match(address, /autoComplete="off"/);
  assert.match(address, /inputMode="text"/);

  const firstMessage = fieldTag(newChatScreen, "keel-first-message");
  assert.match(firstMessage, /enterKeyHint="send"/);
  assert.match(firstMessage, /autoComplete="off"/);
  assert.match(firstMessage, /autoCapitalize="sentences"/);
  assert.match(firstMessage, /spellCheck=\{false\}/);

  const onboardingNickname = fieldTag(onboarding, "keel-nickname");
  assert.match(onboardingNickname, /autoComplete="nickname"/);
  assert.match(onboardingNickname, /autoCorrect="off"/);
  assert.match(onboardingNickname, /autoCapitalize="words"/);
  assert.match(onboardingNickname, /spellCheck=\{false\}/);

  const accountNickname = fieldTag(accountPage, "account-nickname");
  assert.match(accountNickname, /autoComplete="off"/);
  assert.match(accountNickname, /autoCorrect="off"/);
  assert.match(accountNickname, /autoCapitalize="words"/);
  assert.match(accountNickname, /spellCheck=\{false\}/);

  const contactNote = fieldTag(contactPage, "contact-note");
  assert.match(contactNote, /autoComplete="off"/);
  assert.match(contactNote, /spellCheck=\{false\}/);
  assert.match(contactNote, /autoCapitalize="sentences"/);
  assert.match(contactNote, /disabled=\{saving\}/);

  // Note editor actions keep native disabled/busy semantics while saving.
  const actionsStart = contactPage.indexOf(
    'className="profile-actions contact-note-actions"',
  );
  assert.notEqual(actionsStart, -1, "missing contact note actions");
  const actionsEnd = contactPage.indexOf("</div>", actionsStart);
  const actions = contactPage.slice(actionsStart, actionsEnd);
  assert.match(
    contactPage,
    /<div\s+className="profile-actions contact-note-actions"\s+aria-busy=\{saving\}\s*>/,
  );
  const cancelAt = actions.indexOf('className="secondary"');
  const saveAt = actions.indexOf('className="primary"');
  assert.ok(cancelAt > 0 && saveAt > cancelAt);
  assert.match(
    actions.slice(cancelAt, actions.indexOf("</button>", cancelAt)),
    /disabled=\{saving\}/,
  );
  assert.match(
    actions.slice(saveAt, actions.indexOf("</button>", saveAt)),
    /disabled=\{!check\.ok \|\| saving\}/,
  );
});
