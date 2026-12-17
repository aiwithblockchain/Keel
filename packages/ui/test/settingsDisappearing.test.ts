import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";
import {
  MESSAGE_EXPIRY_24H_SECS,
  MESSAGE_EXPIRY_7D_SECS,
  MESSAGE_EXPIRY_OPTIONS,
  SETTINGS_SECTIONS,
  messageExpiryLabel,
  normalizeMessageExpirySetting,
} from "../src/settingsSections.ts";

const settings = readFileSync(
  new URL("../src/SettingsScreen.tsx", import.meta.url),
  "utf8",
);
const chat = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const dialogFocus = readFileSync(
  new URL("../src/dialogFocus.ts", import.meta.url),
  "utf8",
);

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

test("Disappearing messages lives in the Security settings group, not chat", () => {
  const security = SETTINGS_SECTIONS.find((section) => section.id === "security")!;
  const entry = security.entries.find((item) => item.id === "disappearing");
  assert.ok(entry, "the root row registry carries the entry");
  assert.equal(entry.kind, "expiry");
  assert.equal(entry.label(STRINGS.en), "Disappearing messages");
  assert.equal(entry.label(STRINGS["zh-Hans"]), "消息自动删除");
  // The conversation menu and chat sheet are gone; B1-3 expiry handling stays.
  const header = slice(chat, "{headerMenu ? (", "{blockConfirm ? (");
  assert.doesNotMatch(header, /disappearing/i);
  assert.doesNotMatch(chat, /expiryOpen|expirySecs|chooseExpiry|closeExpiry/);
  assert.match(chat, /messageExpiry\.subscribe\(onExpired\)/);
  assert.match(chat, /expiredMessageIdsRef/);
});

test("Disappearing value mapping treats unknown/invalid values as blank, never Off", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.equal(messageExpiryLabel(null, t), t.settings.disappearing.off);
    assert.equal(messageExpiryLabel(MESSAGE_EXPIRY_24H_SECS, t), t.settings.disappearing.hours24);
    assert.equal(messageExpiryLabel(MESSAGE_EXPIRY_7D_SECS, t), t.settings.disappearing.days7);
    assert.equal(messageExpiryLabel(undefined, t), "");
    assert.equal(messageExpiryLabel("unknown", t), "");
  }
  assert.equal(normalizeMessageExpirySetting(null), null);
  assert.equal(normalizeMessageExpirySetting(MESSAGE_EXPIRY_24H_SECS), MESSAGE_EXPIRY_24H_SECS);
  assert.equal(normalizeMessageExpirySetting(MESSAGE_EXPIRY_7D_SECS), MESSAGE_EXPIRY_7D_SECS);
  for (const raw of [0, 3600, 86_401, "86400", undefined, Number.NaN, {}]) {
    assert.equal(normalizeMessageExpirySetting(raw), "unknown");
  }
});

test("Settings root reads expiry on open and renders the current value or blank", () => {
  const effect = slice(settings, "if (page !== \"root\" && page !== \"security\") {", "}, [core, page]);");
  assert.match(effect, /core\s*\.settingsGet\(\)/);
  assert.match(effect, /normalizeMessageExpirySetting\(settings\.messageExpirySecs\)/);
  assert.match(effect, /\.catch\(\(\) => \{[\s\S]*?setMessageExpiry\("unknown"\);[\s\S]*?\}\);/);
  const row = slice(settings, "if (entry.kind === \"expiry\") {", "if (entry.kind === \"document\") {");
  assert.match(row, /ref=\{expiryRowRef\}/);
  assert.match(row, /className="settings-row"/);
  assert.match(row, /onClick=\{openExpiry\}/);
  assert.match(
    row,
    /const expiryValue = expiryLoading\s*\?\s*t\.settings\.disappearing\.loading\s*:\s*messageExpiryLabel\(messageExpiry, t\);/,
  );
  assert.match(row, /\{expiryValue \? \([\s\S]*?\{expiryValue\}[\s\S]*?\) : null\}/);
  assert.match(row, /className="settings-chevron">›<\/span>/);
});

test("Settings Disappearing panel has options, ARIA, focus trap, back and safe-area styling", () => {
  const sheet = slice(settings, "{askingExpiry ? (", "{askingAutoLock ? (");
  assert.match(sheet, /className="sheet sheet-dock expiry-sheet"/);
  assert.match(sheet, /role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?aria-labelledby="expiry-sheet-title"/);
  assert.match(sheet, /className="sheet-handle" aria-hidden="true"/);
  assert.match(sheet, /<h2 id="expiry-sheet-title">\{t\.settings\.disappearing\.title\}<\/h2>/);
  assert.match(sheet, /role="menu"[\s\S]*?aria-labelledby="expiry-sheet-title"/);
  assert.match(sheet, /role="menuitemradio"/);
  assert.match(sheet, /aria-checked=\{selected\}/);
  assert.doesNotMatch(sheet, /role="menuitem"/);
  assert.match(sheet, /onClick=\{closeExpiryDialog\}/);
  assert.match(sheet, /\{t\.close\}/);
  assert.match(sheet, /MESSAGE_EXPIRY_OPTIONS\.map\(\(option\) => \{/);
  assert.match(sheet, /\{option\.label\(t\)\}/);
  assert.equal(MESSAGE_EXPIRY_OPTIONS.length, 3);
  assert.deepEqual(
    MESSAGE_EXPIRY_OPTIONS.map((option) => option.secs),
    [null, MESSAGE_EXPIRY_24H_SECS, MESSAGE_EXPIRY_7D_SECS],
  );
  assert.deepEqual(
    MESSAGE_EXPIRY_OPTIONS.map((option) => option.label(STRINGS.en)),
    ["Off", "24 hours", "7 days"],
  );
  assert.match(sheet, /t\.settings\.disappearing\.note/);
  assert.match(sheet, /\{expiryErrorText \? \([\s\S]*?role="alert"[\s\S]*?\{expiryErrorText\}/);
  assert.match(
    settings,
    /useDialogFocus\(\s*askingExpiry,\s*expiryDialogRef,\s*\(\) => requestCloseExpiryDialog\(\),\s*'\[role="menuitemradio"\]\[aria-checked="true"\]:not\(\[disabled\]\)',\s*\)/,
  );
  assert.match(
    settings,
    /useMenuKeyboard\(askingExpiry, expiryMenuRef, requestCloseExpiryDialog\)/,
  );
  assert.match(
    settings,
    /if \(askingExpiryRef\.current\) \{\s*if \(!expiryBusyRef\.current\) \{\s*closeExpiryDialog\(\);\s*\}\s*return true;\s*\}/,
  );
  assert.match(sheet, /className="ghost"/);
  // Dock rows are 52px tall (>=48dp) and the sheet respects bottom safe area.
  assert.match(styles, /\.dock-row \{[^}]*min-height: 52px;/);
  assert.match(styles, /\.sheet\.sheet-dock \{[^}]*max\(var\(--keel-env-bottom\), var\(--keel-nav-safe-bottom, 0px\)\)/);
  assert.match(styles, /\.ghost \{[^}]*min-height: 44px;/);
  assert.match(
    styles,
    /html\.keel-platform-android \.sheet-dock \.sheet-head \.ghost \{\s*min-height: 48px;\s*\}/,
  );
});

test("Disappearing selection writes settingsUpdate, updates from the response and closes", () => {
  const select = slice(settings, "async function selectMessageExpiry(", "function backToSecurity()");
  assert.match(select, /if \(messageExpiry === seconds\) \{\s*closeExpiryDialog\(\);\s*return;\s*\}/);
  const updateAt = select.indexOf("core.settingsUpdate({");
  const patchAt = select.indexOf("patch: { messageExpirySecs: seconds }");
  const invalidateAt = select.indexOf("expiryReadSeqRef.current += 1;");
  const setAt = select.indexOf("setMessageExpiry(");
  const normalizeAt = select.indexOf("normalizeMessageExpirySetting(updated.messageExpirySecs)");
  const closeAt = select.indexOf("closeExpiryDialog();", setAt);
  const catchAt = select.indexOf("} catch {");
  assert.ok(updateAt > 0 && patchAt > updateAt);
  assert.ok(invalidateAt > updateAt && invalidateAt < setAt);
  assert.ok(setAt > patchAt && normalizeAt > setAt && closeAt > normalizeAt);
  assert.ok(catchAt > closeAt);
  const failure = select.slice(catchAt);
  assert.match(failure, /setExpiryError\(t\.settings\.actionFailed\)/);
  assert.doesNotMatch(failure, /closeExpiryDialog/);
  // Failure keeps the sheet open; busy clears in finally.
  assert.match(
    select,
    /finally \{\s*expiryBusyRef\.current = false;\s*if \(mountedRef\.current\) \{\s*setExpiryBusy\(false\);\s*\}\s*\}/,
  );
});

test("Invalid or failed reads highlight no option and show the read-failed hint", () => {
  const sheet = slice(settings, "{askingExpiry ? (", "{askingAutoLock ? (");
  assert.match(sheet, /const selected = messageExpiry === option\.secs;/);
  assert.match(settings, /const \[messageExpiry, setMessageExpiry\] = useState<MessageExpirySetting>\(\s*undefined,\s*\);/);
  const open = slice(settings, "function openExpiry()", "function requestCloseExpiryDialog()");
  assert.match(open, /setExpiryError\(\s*messageExpiry === "unknown" \? t\.settings\.disappearing\.readFailed : "",\s*\)/);
  assert.match(open, /setAskingExpiry\(true\)/);
  // "unknown" never equals null / 86400 / 604800, so nothing is checked.
  assert.equal(
    STRINGS.en.settings.disappearing.readFailed,
    "Couldn’t read the current setting. Choose an option to set it.",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.disappearing.readFailed,
    "无法读取当前设置，请选择一项以重新设置。",
  );
});

test("loading is distinct from unknown: row shows loading, options stay disabled, then settle", () => {
  const sheet = slice(settings, "{askingExpiry ? (", "{askingAutoLock ? (");
  assert.match(settings, /const expiryLoading = messageExpiry === undefined;/);
  assert.match(
    settings,
    /const expiryErrorText =\s*expiryError \|\|\s*\(messageExpiry === "unknown" \? t\.settings\.disappearing\.readFailed : ""\);/,
  );
  assert.match(
    sheet,
    /disabled=\{expiryBusy \|\| expiryLoading\}/,
  );
  assert.match(
    sheet,
    /\{expiryLoading \? \(\s*<p className="dock-note expiry-note" role="status">\s*\{t\.settings\.disappearing\.loading\}\s*<\/p>\s*\) : null\}/,
  );
  assert.equal(STRINGS.en.settings.disappearing.loading, "Loading…");
  assert.equal(STRINGS["zh-Hans"].settings.disappearing.loading, "正在读取…");
  // Once the read lands, focus moves to the selected option (or first enabled).
  assert.match(
    settings,
    /menu\.querySelector<HTMLElement>\(\s*'\[role="menuitemradio"\]\[aria-checked="true"\]:not\(\[disabled\]\)',\s*\)/,
  );
  assert.match(
    settings,
    /menu\.querySelector<HTMLElement>\(\s*'\[role="menuitemradio"\]:not\(\[disabled\]\)',\s*\)/,
  );
});

test("slow settingsGet cannot overwrite a completed write and unmount skips state updates", () => {
  const effect = slice(settings, "if (page !== \"root\" && page !== \"security\") {", "}, [core, page]);");
  assert.match(effect, /const readSeq = \+\+expiryReadSeqRef\.current;/);
  assert.equal(
    effect.match(/active && readSeq === expiryReadSeqRef\.current/g)?.length,
    2,
  );
  const select = slice(settings, "async function selectMessageExpiry(", "function backToSecurity()");
  const updateAt = select.indexOf("core.settingsUpdate({");
  const mountGuardAt = select.indexOf("if (!mountedRef.current)");
  const invalidateAt = select.indexOf("expiryReadSeqRef.current += 1;");
  const setAt = select.indexOf("setMessageExpiry(");
  assert.ok(updateAt > 0 && mountGuardAt > updateAt);
  assert.ok(invalidateAt > mountGuardAt && invalidateAt < setAt);
  const catchAt = select.indexOf("} catch {");
  assert.match(
    select.slice(catchAt),
    /if \(mountedRef\.current\) \{\s*setExpiryError\(t\.settings\.actionFailed\);\s*\}/,
  );
});

test("busy expiry write ignores Escape and system back", () => {
  const requestClose = slice(
    settings,
    "function requestCloseExpiryDialog()",
    "function closeExpiryDialog()",
  );
  assert.match(requestClose, /if \(expiryBusyRef\.current\) \{\s*return;\s*\}/);
  assert.match(
    settings,
    /if \(askingExpiryRef\.current\) \{\s*if \(!expiryBusyRef\.current\) \{\s*closeExpiryDialog\(\);\s*\}\s*return true;\s*\}/,
  );
  const select = slice(settings, "async function selectMessageExpiry(", "function backToSecurity()");
  assert.match(select, /if \(expiryBusyRef\.current \|\| expiryBusy\) \{\s*return;\s*\}/);
  assert.match(select, /expiryBusyRef\.current = true;\s*setExpiryBusy\(true\);/);
});

test("menu focus prefers the selected option and Tab follows roving tabindex", () => {
  assert.match(
    dialogFocus,
    /const FOCUSABLE =\s*'button:not\(\[disabled\]\):not\(\[tabindex="-1"\]\),/,
  );
  assert.match(dialogFocus, /if \(event\.defaultPrevented\) \{\s*return;\s*\}/);
  assert.match(
    settings,
    /'\[role="menuitemradio"\]\[aria-checked="true"\]:not\(\[disabled\]\)'/,
  );
});

test("Disappearing copy states the global, future-only scope in both locales", () => {
  const en = STRINGS.en.settings.disappearing.note;
  const zh = STRINGS["zh-Hans"].settings.disappearing.note;
  assert.equal(STRINGS.en.settings.disappearing.title, "Disappearing messages");
  assert.equal(STRINGS["zh-Hans"].settings.disappearing.title, "消息自动删除");
  assert.equal(
    en,
    "Applies to messages you send in all chats after you change this setting. Not per contact; already sent messages are not changed.",
  );
  assert.equal(
    zh,
    "更改此设置后，你在所有聊天中新发送的消息都会按此处理；不按联系人分别设置，已发送的消息不受影响。",
  );
});
