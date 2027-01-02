import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createDevCoreClient } from "../src/devCoreClient.ts";
import { STRINGS } from "../src/i18n.ts";

const chat = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const dev = readFileSync(
  new URL("../src/devCoreClient.ts", import.meta.url),
  "utf8",
);
const settings = readFileSync(
  new URL("../src/SettingsScreen.tsx", import.meta.url),
  "utf8",
);

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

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

const RISK_NOTE =
  "core 消费缺口：messageExpirySecs 尚无本地定时清理/提前删除服务器副本执行逻辑；该入口在 core 消费落地前不得随对外发布版本放行，不作为已完成隐私功能验收";

test("Quiet Dock copy is finalized in both locales", () => {
  const en = STRINGS.en.chat;
  const zh = STRINGS["zh-Hans"].chat;
  assert.equal(en.attach, "Attach photo");
  assert.equal(zh.attach, "添加照片");
  assert.equal(en.recordingSlideToCancel, "Slide up to cancel · 1:00 max");
  assert.equal(zh.recordingSlideToCancel, "上滑取消 · 最长 1:00");
  assert.equal(en.attachLibraryHint, "JPEG, PNG or WebP");
  assert.equal(zh.attachLibraryHint, "JPEG、PNG 或 WebP");
  assert.equal(en.attachCameraHint, "Camera");
  assert.equal(zh.attachCameraHint, "相机");
  assert.equal(
    en.attachPrivacyNote,
    "Photos up to 10 MB, up to 9 per send. Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.",
  );
  assert.equal(
    zh.attachPrivacyNote,
    "照片最大 10 MB，每次最多 9 张。服务器副本在发送 7 天后删除，或对方确认收到后提前删除。",
  );
  assert.equal(en.membersOnlyShort, "Members only");
  assert.equal(zh.membersOnlyShort, "仅限会员");
  const enExpiry = STRINGS.en.settings.disappearing;
  const zhExpiry = STRINGS["zh-Hans"].settings.disappearing;
  assert.equal(enExpiry.title, "Disappearing messages");
  assert.equal(zhExpiry.title, "消息自动删除");
  assert.equal(enExpiry.off, "Off");
  assert.equal(zhExpiry.off, "关闭（不清理）");
  assert.equal(enExpiry.nextSignIn, "Next sign-in");
  assert.equal(zhExpiry.nextSignIn, "下次登录");
  assert.equal(enExpiry.day1, "1 day");
  assert.equal(zhExpiry.day1, "1 天");
  assert.equal(enExpiry.days3, "3 days");
  assert.equal(zhExpiry.days3, "3 天");
  assert.equal(enExpiry.days7, "7 days");
  assert.equal(zhExpiry.days7, "7 天");
  assert.match(enExpiry.note, /Off does not clear messages/);
  assert.match(enExpiry.note, /1, 3, or 7 days/);
  assert.match(zhExpiry.note, /关闭（不清理）时不会清理消息/);
  assert.match(zhExpiry.note, /1 天、3 天或 7 天/);
  assert.match(enExpiry.nextSignInNote, /^Next sign-in:/);
  assert.match(zhExpiry.nextSignInNote, /^下次登录：/);
  assert.equal(en.reportConversation, "Report conversation");
  assert.equal(zh.reportConversation, "举报会话");
});

test("the Settings expiry comment follows NL-3 while the dev fixture keeps its gap note", () => {
  assert.ok(!settings.includes(RISK_NOTE));
  assert.ok(dev.includes(RISK_NOTE));
  assert.ok(!chat.includes(RISK_NOTE));
  assert.match(settings, /NL-3 UI batch/);
});

test("chat header carries the compact title row and always shows the short address", () => {
  const header = slice(chat, '<div className="chat-head">', "{notice ===");
  assert.match(header, /className="chat-title-row"/);
  assert.match(header, /className="chat-avatar"/);
  assert.match(header, /className="chat-title-text"/);
  assert.match(
    header,
    /<h1>\s*\{peerDisplayTitle\(\s*peerProfile\?\.note,\s*peerProfile\?\.nickname,\s*address,?\s*\)\}\s*<\/h1>/,
  );
  assert.match(header, /<div className="sub mono">\{shortAddress\(address\)\}<\/div>/);
  assert.match(header, /className="icon-btn"/);
  assert.match(header, /aria-label=\{t\.report\.headerMenuTitle\}/);
  assert.match(cssRule(".chat-title-row"), /display: flex/);
  assert.match(cssRule(".chat-title .sub"), /font-size: 13px/);
});

test("message bubbles group same-sender rows and mark the group tail", () => {
  assert.match(
    chat,
    /const grouped =\s*regularPrev && prevRow\.direction === message\.direction;/,
  );
  assert.match(
    chat,
    /const tail =\s*!regularNext \|\| nextRow\.direction !== message\.direction;/,
  );
  assert.match(chat, /grouped \? " grouped" : ""/);
  assert.match(chat, /tail \? " tail" : ""/);
  assert.match(chat, /\{\(tail \|\| mine\) \? \(/);
  assert.match(chat, /\{tail \? \(\s*<span className="msg-time">/);
  assert.match(chat, /showTime=\{index === items\.length - 1\}/);
  assert.match(
    chat,
    /className=\{`msg-status\$\{\s*failed\s*\?\s*" failed"\s*:\s*message\.status === "expired"\s*\?\s*" expired"/,
  );
  assert.match(chat, /import \{ MessageStatusIcon \} from "\.\/MessageStatusIcon\.tsx";/);
  assert.match(
    chat,
    /role="img"\s*\n\s*aria-label=\{statusLabel\(message\.status\)\}/,
  );
  assert.match(chat, /<MessageStatusIcon status=\{message\.status\} \/>/);
  assert.match(
    chat,
    /\{failed \|\| message\.status === "expired" \? \(\s*<span className="status-text">\s*\{statusLabel\(message\.status\)\}\s*<\/span>\s*\) : null\}\s*<MessageStatusIcon status=\{message\.status\} \/>/,
  );
  assert.match(chat, /aria-label=\{t\.retry\}/);
  assert.match(
    chat,
    /aria-busy=\{\s*retrying\.has\(message\.id\) \? true : undefined\s*\}/,
  );
  const msg = cssRule(".msg");
  assert.match(msg, /border-radius: 16px/);
  assert.match(msg, /padding: 10px 12px 8px/);
  assert.match(msg, /line-height: 1\.45/);
  assert.match(cssRule(".msg.them"), /background: var\(--msg-them-bg\)/);
  assert.doesNotMatch(cssRule(".msg.them"), /border:/);
  assert.match(
    cssRule(".msg.me"),
    /background: var\(--msg-me-bg\)/,
  );
  assert.doesNotMatch(cssRule(".msg.me"), /border:/);
  assert.doesNotMatch(
    styles,
    /^:root\[data-theme="light"\] \.msg\.me \{/m,
  );
  assert.match(cssRule(".msg.them.tail"), /border-bottom-left-radius: 6px/);
  assert.match(cssRule(".msg.me.tail"), /border-bottom-right-radius: 6px/);
  assert.match(cssRule(".msg-row.grouped"), /margin-top: -4px/);
  assert.match(cssRule(".msg-row.them .msg-meta"), /justify-content: flex-start/);
  assert.match(cssRule(".msg-row.me"), /align-self: flex-end/);
  const meta = cssRule(".msg-meta");
  assert.match(meta, /font-size: 11px/);
  assert.match(meta, /color: var\(--text-muted\)/);
  assert.match(meta, /margin-top: 4px/);
  assert.match(meta, /gap: 4px/);
  assert.match(meta, /justify-content: flex-end/);
  const status = cssRule(".msg-status");
  assert.match(status, /display: inline-flex/);
  assert.match(status, /align-items: center/);
  assert.match(status, /gap: 3px/);
  assert.match(status, /white-space: nowrap/);
  assert.match(status, /flex: 0 0 auto/);
  assert.match(status, /color: var\(--text-muted\)/);
  assert.match(cssRule(".msg-status .st"), /width: 14px/);
  assert.match(cssRule(".msg-status .st"), /height: 14px/);
  assert.match(cssRule(".msg-status .st-sending"), /animation: msg-status-spin/);
  assert.match(cssRule(".msg-status.failed"), /color: var\(--msg-status-failed-ink\)/);
  assert.match(cssRule(".msg-status.failed"), /font-weight: 600/);
  assert.match(cssRule(".msg-status.expired"), /color: var\(--msg-status-expired-ink\)/);
  assert.match(cssRule(".msg-retry"), /min-height: 44px/);
  assert.match(cssRule(".msg-retry"), /min-width: 44px/);
  assert.match(cssRule(".msg-retry"), /align-self: center/);
  assert.match(cssRule(".msg-retry"), /margin: 0;/);
  assert.match(cssRule(".msg-line"), /display: flex/);
  assert.match(cssRule(".msg-line"), /align-items: center/);
  assert.match(cssRule(".msg-line"), /gap: 8px/);
  assert.match(
    chat,
    /<div className="msg-line">\s*\{failed \? \(\s*<button\s+className="ghost msg-retry"/,
  );
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.msg-status \.st-sending \{\s*animation: none;\s*\}\s*\}/,
  );
  assert.match(cssRule(".messages"), /gap: 16px/);
});

test("notices and report status use Signal/danger tokens, not Brass", () => {
  assert.match(cssRule(".notice.pending"), /color: var\(--accent-ink\)/);
  assert.match(cssRule(".notice.pending"), /background: var\(--accent-dim\)/);
  assert.match(cssRule(".report-block-failed"), /color: var\(--danger-ink\)/);
  assert.match(cssRule(".compose-hint.over"), /color: var\(--danger-ink\)/);
  assert.doesNotMatch(cssRule(".composer-plus.members-only"), /--(?:brass|warn)/);
});

test("composer uses the Quiet Dock pill with left plus, embedded mic and 44px send", () => {
  const normal = slice(
    chat,
    '<div className="composer">',
    '<button\n              className={`send',
  );
  assert.match(normal, /className=\{`composer-plus/);
  assert.match(normal, /ref=\{attachButtonRef\}/);
  assert.match(normal, /className=\{`composer-pill/);
  assert.match(normal, /<textarea/);
  assert.match(normal, /className="composer-input"/);
  assert.match(normal, /className=\{`composer-mic/);
  assert.match(normal, /<MicIcon \/>/);
  assert.match(normal, /member-dot/);
  assert.match(chat, /const memberLocked =/);
  assert.match(chat, /const canSend =\s*\n\s*draft\.trim\(\)\.length > 0 && !locked && !overLimit && online;/);
  assert.match(chat, /aria-disabled=\{!canSend \? "true" : undefined\}/);
  assert.doesNotMatch(chat, /disabled=\{!canSend\}/);
  assert.match(chat, /className=\{`send\$\{!canSend \? " disabled" : ""\}`\}/);
  assert.match(chat, /if \(!online\) \{\s*return;\s*\}/);
  assert.match(chat, /wsConnectedRef\.current = connected;/);
  assert.match(normal, /aria-label=\{`\$\{t\.chat\.attach\}\$\{memberSuffix\}`\}/);
  assert.match(normal, /title=\{`\$\{t\.chat\.attach\}\$\{memberSuffix\}`\}/);
  assert.match(normal, /aria-label=\{`\$\{t\.chat\.recordVoice\}\$\{memberSuffix\}`\}/);
  assert.match(chat, /showMemberGate/);
  assert.match(cssRule(".composer-plus"), /width: 36px/);
  assert.match(cssRule(".composer-plus"), /height: 36px/);
  assert.match(cssRule(".composer-plus"), /border-width: 2px/);
  assert.match(cssRule(".composer-plus"), /border-color: var\(--text\)/);
  assert.match(chat, /<PlusIcon \/>/);
  assert.match(chat, /function PlusIcon\(\)[\s\S]*?strokeLinecap="round"/);
  assert.ok(!chat.includes('className="icon-glyph"'));
  assert.match(cssRule(".composer-plus::after"), /inset: -4px/);
  assert.match(cssRule(".composer-pill .composer-mic"), /width: 44px/);
  assert.match(cssRule(".composer-pill .composer-mic"), /height: 44px/);
  assert.match(cssRule(".composer .send"), /width: 42px/);
  assert.match(cssRule(".composer .send"), /height: 42px/);
  assert.match(cssRule(".send::after"), /inset: -1px/);
  assert.match(chat, /<SendIcon \/>/);
  assert.match(chat, /function SendIcon\(\)[\s\S]*?d="M12 20V4M6\.5 9\.5 12 4l5\.5 5\.5"/);
  assert.match(chat, /function SendIcon\(\)[\s\S]*?strokeLinecap="round"/);
  assert.ok(!chat.includes(">\n              ↑\n"));
  assert.match(cssRule(".composer-plus.members-only"), /border-style: solid/);
  assert.doesNotMatch(cssRule(".composer-plus.members-only"), /border-style: dashed/);
  assert.doesNotMatch(cssRule(".composer-plus.members-only"), /opacity/);
  assert.doesNotMatch(
    styles,
    /\.composer-pill \.composer-mic\.members-only \{[^}]*outline: 1px dashed/,
  );
  assert.doesNotMatch(
    styles,
    /\.composer-mic\.members-only \{[^}]*border-style: dashed/,
  );
  assert.match(cssRule(".member-dot"), /background: var\(--warn-ink\)/);
  assert.match(cssRule(".member-dot"), /box-shadow: 0 0 0 2px var\(--surface\)/);
  assert.ok(!chat.includes("composer-icon"));
  assert.ok(!chat.includes("attach-menu"));
  assert.ok(!chat.includes("voice-recording"));
  assert.ok(!chat.includes("voice-dot"));
});

test("recording uses the rec-panel with gesture copy, Cancel and reduced motion", () => {
  const recording = slice(
    chat,
    "{recording ? (",
    ") : (\n          <div className=\"composer\">",
  );
  assert.match(recording, /className=\{`composer recording/);
  assert.match(recording, /className="rec-panel"/);
  assert.match(recording, /className="rec-dot"/);
  assert.match(recording, /className="rec-time"/);
  assert.match(recording, /className="rec-copy" role="status" aria-live="polite"/);
  assert.match(recording, /t\.chat\.recordingReleaseToCancel/);
  assert.match(recording, /t\.chat\.recordingReleaseToSend/);
  assert.match(recording, /t\.chat\.recordingSlideToCancel/);
  assert.match(recording, /className="rec-cancel"/);
  assert.match(recording, /t\.report\.cancel/);
  assert.match(recording, /onClick=\{cancelRecordingByButton\}/);
  assert.match(recording, /className="rec-track" aria-hidden="true"/);
  assert.match(recording, /recording\.elapsedMs \/ 60_000/);
  assert.match(chat, /function cancelRecordingByButton\(\)[\s\S]*?finishVoice\(true\)/);
  assert.match(chat, /isVoiceAtLimit\(elapsed\)/);
  assert.match(chat, /addEventListener\("pointermove", onMove\)/);
  assert.match(chat, /addEventListener\("pointerup", onUp\)/);
  assert.match(chat, /addEventListener\("pointercancel", onCancel\)/);
  assert.match(cssRule(".rec-panel"), /border-radius: 16px/);
  assert.match(cssRule(".rec-cancel"), /min-height: 44px/);
  assert.match(cssRule(".rec-track"), /height: 2px/);
  assert.match(cssRule(".rec-dot"), /background: var\(--accent-ink\)/);
  assert.match(cssRule(".composer.recording.cancel .rec-dot"), /background: var\(--danger-ink\)/);
  assert.match(
    cssRule(".composer.recording.cancel .rec-dot"),
    /animation: none/,
  );
  const reduced = styles.match(
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.rec-dot \{\s*animation: none;/,
  );
  assert.ok(reduced, "rec-dot pulse is disabled under reduced motion");
});

test("Attach photo sheet replaces the old popover and keeps permission/membership gates", () => {
  const attach = slice(
    chat,
    "{attachMenu && media && !locked && !paywallOpen ? (",
    ") : null}",
  );
  assert.match(attach, /ref=\{attachDialogRef\}/);
  assert.match(attach, /className="sheet-wrap show"/);
  assert.match(attach, /role="dialog"/);
  assert.match(attach, /aria-modal="true"/);
  assert.match(attach, /aria-labelledby="attach-sheet-title"/);
  assert.match(attach, /className="sheet sheet-dock"/);
  assert.match(attach, /className="sheet-handle" aria-hidden="true"/);
  assert.match(attach, /<h2 id="attach-sheet-title">\{t\.chat\.attach\}<\/h2>/);
  assert.match(attach, /className="dock-group"/);
  assert.match(attach, /ref=\{attachMenuListRef\}/);
  assert.match(attach, /role="menu"/);
  assert.match(attach, /role="menuitem"/);
  assert.match(attach, /t\.chat\.attachLibrary/);
  assert.match(attach, /t\.chat\.attachCamera/);
  assert.match(attach, /<span className="sub">\{t\.chat\.attachLibraryHint\}<\/span>/);
  assert.match(attach, /permissionHint\(\s*attachPermissions\.camera,\s*t\.chat\.attachCameraHint/);
  assert.match(
    attach,
    /<p className="dock-note">\{t\.chat\.attachPrivacyNote\}<\/p>/,
  );
  assert.doesNotMatch(attach, /t\.media\.pick\.max/);
  assert.doesNotMatch(attach, /dock-note-sub/);
  assert.match(attach, /<PhotoIcon \/>/);
  assert.match(attach, /<CameraIcon \/>/);
  assert.match(attach, /chooseSource\("library"\)/);
  assert.match(attach, /chooseSource\("camera"\)/);
  assert.match(attach, /onClick=\{closeAttachMenu\}/);
  assert.match(attach, /onPointerDown=\{\(\) => \{\s*attachClosePointerRef\.current = true;/);
  assert.match(
    chat,
    /function closeAttachMenu\(\) \{\s*setAttachMenu\(false\);[\s\S]*?if \(!attachClosePointerRef\.current\) \{\s*attachButtonRef\.current\?\.focus\(\);\s*\}\s*attachClosePointerRef\.current = false;\s*\}/,
  );
  assert.match(
    chat,
    /\$\{t\.settings\.permissionDenied\} — \$\{t\.settings\.permissionOpenSettings\}/,
  );
  assert.match(
    chat,
    /\$\{t\.settings\.permissionRestricted\} — \$\{t\.settings\.permissionOpenSettings\}/,
  );
  assert.match(chat, /platform\s*\.getPermission\("camera"\)/);
  assert.ok(!chat.includes('getPermission("photos")'));
  assert.ok(!chat.includes("attachPermissions.photos"));
  assert.match(chat, /planPickedImages/);
  assert.match(chat, /mediaGateAllows\(\)/);
  assert.match(chat, /useDialogFocus\(\s*attachMenu,/);
  assert.match(chat, /useMenuKeyboard\(attachMenu, attachMenuListRef, closeAttachMenu\)/);
});

test("Conversation menu is a Quiet Dock sheet with identity and all actions", () => {
  const menu = slice(chat, "{headerMenu ? (", "{blockConfirm ? (");
  assert.match(menu, /ref=\{headerDialogRef\}/);
  assert.match(menu, /aria-labelledby="header-menu-title"/);
  assert.match(menu, /className="sheet sheet-dock"/);
  assert.match(menu, /className="dock-identity"/);
  assert.match(menu, /shortAddress\(address\)/);
  assert.match(menu, /t\.chat\.viewContact/);
  assert.match(menu, /t\.profile\.copyAddress/);
  assert.match(menu, /void copyPeerAddress\(\)/);
  assert.match(chat, /copyAddressText\(address\)/);
  assert.match(chat, /t\.profile\.addressCopied/);
  assert.match(chat, /t\.profile\.copyFailed/);
  assert.doesNotMatch(menu, /disappearing/i);
  assert.match(menu, /t\.chat\.reportConversation/);
  assert.match(menu, /setReportTarget\(\{ peer: address \}\)/);
  assert.match(menu, /t\.blocked\.unblock/);
  assert.match(menu, /t\.blocked\.block\b/);
  assert.match(menu, /onClick=\{openBlockConfirm\}/);
  assert.match(menu, /onClick=\{\(\) => void unblockPeer\(\)\}/);
  assert.doesNotMatch(
    chat,
    /allowedEvidence=|allowEvidence=|messageSummary=|reportAllowEvidence|reportMessageSummary/,
  );
  assert.match(chat, /\{blockConfirm \? \(/);
  assert.match(chat, /setBlockError\(t\.blocked\.blockFailed\)/);
  assert.match(chat, /useDialogFocus\(\s*headerMenu,/);
  assert.match(chat, /useMenuKeyboard\(headerMenu, headerMenuListRef\)/);
});

test("Settings Disappearing sheet reads and writes the real core settings value", () => {
  const sheet = slice(settings, "{askingExpiry ? (", "{askingAutoLock ? (");
  assert.match(sheet, /ref=\{expiryDialogRef\}/);
  assert.match(sheet, /className="sheet sheet-dock expiry-sheet"/);
  assert.match(sheet, /className="sheet-handle" aria-hidden="true"/);
  assert.match(sheet, /aria-labelledby="expiry-sheet-title"/);
  assert.match(
    sheet,
    /<h2 id="expiry-sheet-title">\{t\.settings\.disappearing\.title\}<\/h2>/,
  );
  assert.match(sheet, /ref=\{expiryMenuRef\}/);
  assert.match(sheet, /className="dock-group-card"/);
  assert.match(sheet, /role="menu"/);
  assert.match(sheet, /role="menuitemradio"/);
  assert.doesNotMatch(sheet, /role="menuitem"/);
  assert.match(sheet, /className="dock-row"/);
  assert.match(sheet, /aria-checked=\{selected\}/);
  assert.match(
    sheet,
    /<span className="grow">\s*\n\s*<span className="label">\{option\.label\(t\)\}<\/span>\s*\n\s*<\/span>/,
  );
  assert.match(sheet, /className="value expiry-check" aria-hidden="true"/);
  assert.match(
    sheet,
    /<p className="dock-note expiry-note">\s*\{t\.settings\.disappearing\.note\}\s*<\/p>/,
  );
  assert.match(
    sheet,
    /<p className="dock-note expiry-note">\s*\{t\.settings\.disappearing\.nextSignInNote\}\s*<\/p>/,
  );
  assert.doesNotMatch(sheet, /expiry-options/);
  assert.doesNotMatch(sheet, /pick-mark/);
  assert.match(sheet, /MESSAGE_EXPIRY_OPTIONS\.map\(\(option\) => \{/);
  assert.match(sheet, /t\.settings\.disappearing\.note/);
  assert.match(sheet, /disabled=\{expiryBusy \|\| expiryLoading\}/);
  assert.match(sheet, /expiryErrorText/);
  assert.match(settings, /MESSAGE_EXPIRY_OPTIONS/);
  assert.match(settings, /core\s*\.settingsGet\(\)/);
  assert.match(
    settings,
    /core\.settingsUpdate\(\{\s*patch: \{ messageExpirySecs: seconds \},\s*\}\)/,
  );
  assert.match(
    settings,
    /setMessageExpiry\(\s*normalizeMessageExpirySetting\(updated\.messageExpirySecs\),\s*\)/,
  );
  assert.match(
    settings,
    /useDialogFocus\(\s*askingExpiry,\s*expiryDialogRef,\s*\(\) => requestCloseExpiryDialog\(\),\s*'\[role="menuitemradio"\]\[aria-checked="true"\]:not\(\[disabled\]\)',\s*\)/,
  );
  assert.match(
    settings,
    /useMenuKeyboard\(askingExpiry, expiryMenuRef, requestCloseExpiryDialog\)/,
  );
  assert.match(settings, /if \(askingExpiryRef\.current\)/);
  // The old conversation-menu entry and sheet were removed from ChatScreen.
  assert.doesNotMatch(chat, /disappearing|expiryOpen|chooseExpiry/);
});

test("dev client persists messageExpirySecs for preview and tests", async () => {
  const core = createDevCoreClient();
  assert.equal((await core.settingsGet()).messageExpirySecs, null);
  const set = await core.settingsUpdate({
    patch: { messageExpirySecs: 86_400 },
  });
  assert.equal(set.messageExpirySecs, 86_400);
  assert.equal((await core.settingsGet()).messageExpirySecs, 86_400);
  // An unrelated settings patch leaves expiry untouched.
  await core.settingsUpdate({ patch: { autoLockMinutes: 240 } });
  assert.equal((await core.settingsGet()).messageExpirySecs, 86_400);
  const nextLogin = await core.settingsUpdate({
    patch: { messageExpirySecs: 0 },
  });
  assert.equal(nextLogin.messageExpirySecs, 0);
  assert.equal((await core.settingsGet()).messageExpirySecs, 0);
  const threeDays = await core.settingsUpdate({
    patch: { messageExpirySecs: 259_200 },
  });
  assert.equal(threeDays.messageExpirySecs, 259_200);
  assert.equal((await core.settingsGet()).messageExpirySecs, 259_200);
  const cleared = await core.settingsUpdate({
    patch: { messageExpirySecs: null },
  });
  assert.equal(cleared.messageExpirySecs, null);
  assert.equal((await core.settingsGet()).messageExpirySecs, null);
});

test("message menu is a floating context card with Copy disabled when empty and no Report item", () => {
  const menu = slice(chat, "{messageMenuTarget ? (", "{headerMenu ? (");
  assert.match(menu, /aria-label=\{t\.report\.messageMenuTitle\}/);
  // Compact floating frosted card anchored to the bubble, not a bottom sheet.
  assert.match(menu, /className="msg-menu"/);
  assert.doesNotMatch(menu, /className="sheet sheet-dock"/);
  assert.doesNotMatch(menu, /msg-menu-time/);
  assert.doesNotMatch(menu, /formatMessageMenuTime/);
  assert.match(menu, /ref=\{messageMenuListRef\}/);
  assert.match(menu, /className="msg-menu-item"/);
  assert.match(menu, /<CopyIcon \/>/);
  assert.match(menu, /<AddressIcon \/>/);
  assert.match(menu, /disabled=\{!messageMenuCopyText\.trim\(\)\}/);
  assert.match(
    menu,
    /aria-disabled=\{\s*!messageMenuCopyText\.trim\(\) \? "true" : undefined\s*\}/,
  );
  assert.doesNotMatch(menu, /messageMenu\.direction/);
  // Stage C: Reply/Copy everywhere on persisted rows, Info on persisted rows,
  // Copy address inbound only.
  assert.match(menu, /\{messageMenuInbound \? \(/);
  assert.match(menu, /\{t\.profile\.copyAddress\}/);
  assert.match(menu, /void copyAddressInMenu\(\)/);
  assert.match(menu, /t\.chat\.reply/);
  assert.match(menu, /t\.report\.copy/);
  assert.match(menu, /t\.chat\.info/);
  assert.doesNotMatch(menu, /t\.report\.report/);
  assert.equal(menu.match(/role="menuitem"/g)?.length, 5);
  assert.ok(menu.indexOf("t.chat.reply") < menu.indexOf("t.report.copy"));
  assert.ok(menu.indexOf("t.report.copy") < menu.indexOf("t.chat.info"));
  assert.match(chat, /useDialogFocus\(\s*messageMenuTarget !== null,/);
  assert.match(
    chat,
    /useMenuKeyboard\(\s*messageMenuTarget !== null,\s*messageMenuListRef,\s*closeMessageMenu,\s*\{ deferAutoFocus: true, focusOptions: \{ preventScroll: true \} \},\s*\);/,
  );
});

test("offline disables media/voice entry points and guards every enqueue", () => {
  assert.match(chat, /const \[online, setOnline\] = useState\(false\);/);
  assert.match(chat, /const onlineRef = useRef\(false\);\s*onlineRef\.current = online;/);
  assert.match(
    chat,
    /const probeReachability = useCallback\(\(fresh = false\) => \{[\s\S]*?const seq = \(probeSeq\.current \+= 1\);[\s\S]*?networkProbeFor\(core\)\(\{ fresh \}\)[\s\S]*?if \(!mounted\.current \|\| probeSeq\.current !== seq\) \{[\s\S]*?setOnline\(true\);[\s\S]*?resumeOutbox\("network"\);[\s\S]*?setOnline\(false\);/,
  );
  assert.match(
    chat,
    /wsConnectedRef\.current = connected;\s*onlineEpoch\.current \+= 1;\s*probeSeq\.current \+= 1;/,
  );
  assert.match(
    chat,
    /if \(status\.loggedIn && !status\.connectionError\) \{[\s\S]*?onlineEpoch\.current \+= 1;\s*probeSeq\.current \+= 1;/,
  );
  assert.match(
    chat,
    /pauseOutbox\("network"\);\s*probeReachability\(true\);/,
  );
  assert.match(chat, /subscribeNetworkReady\(\(\) => \{/);
  assert.match(
    chat,
    /if \(state === "active"\) \{\s*appActive\.current = true;[\s\S]*?if \(!onlineRef\.current\) \{\s*probeReachability\(true\);\s*\}/,
  );
  // Text pasted while the stream is still marked down must re-check the
  // relay at once and keep retrying until it answers, so the send button
  // cannot stay disabled on a stale offline state. The first probe is fresh
  // so an older stuck probe cannot hold the send button down.
  assert.match(chat, /const OFFLINE_DRAFT_PROBE_INTERVAL_MS = 3000;/);
  assert.match(
    chat,
    /useEffect\(\(\) => \{\s*if \(online \|\| locked \|\| !hasDraft\) \{\s*return;\s*\}\s*const probeIfVisible = \(fresh: boolean\) => \{\s*if \(!appActive\.current \|\| !surfaceActiveRef\.current\) \{\s*return;\s*\}\s*probeReachability\(fresh\);\s*\};\s*(?:\/\/[^\n]*\n\s*)*probeIfVisible\(true\);\s*const timer = window\.setInterval\(\s*\(\) => probeIfVisible\(false\),\s*OFFLINE_DRAFT_PROBE_INTERVAL_MS,\s*\);\s*return \(\) => \{\s*window\.clearInterval\(timer\);\s*\};\s*\}, \[online, locked, hasDraft, surfaceActive, probeReachability\]\);/,
  );
  const normal = slice(
    chat,
    '<div className="composer">',
    '<button\n              className={`send',
  );
  assert.match(normal, /!online\n\s*\? " disabled"/);
  assert.match(normal, /aria-disabled=\{!online \? "true" : undefined\}/);
  assert.match(normal, /disabled=\{attachMenu \|\| !online\}/);
  assert.match(normal, /if \(!online\) \{\s*event\.preventDefault\(\);\s*return;\s*\}/);
  assert.match(cssRule(".composer-mic.disabled"), /opacity: 0\.4/);
  assert.match(cssRule(".composer-plus.disabled.members-only"), /opacity: 0\.4/);
  assert.match(chat, /disabled=\{!online\}\s*\n\s*onClick=\{\(\) => void sendImageDraft\(\)\}/);
  assert.match(chat, /disabled=\{locked \|\| !online \|\| voiceSendPending\}/);

  const start = slice(chat, "async function startVoice()", "async function mediaGateAllows");
  assert.match(start, /^async function startVoice\(\) \{\s*if \(!online\) \{\s*return;\s*\}/);
  assert.match(start, /if \(!onlineRef\.current\) \{\s*return;\s*\}/);
  assert.ok(
    start.indexOf("onlineRef.current") < start.indexOf("startRecording()"),
    "offline is re-checked before the microphone opens",
  );

  const finish = slice(chat, "async function finishVoice", "function cancelRecordingByButton");
  const finishOnline = finish.indexOf("onlineRef.current");
  assert.ok(finishOnline >= 0, "finishVoice checks live online state");
  assert.ok(
    finishOnline < finish.indexOf("enqueueVoice("),
    "finishVoice can never enqueue while offline",
  );
  const offlineBranch = slice(
    finish,
    "if (!onlineRef.current) {",
    "if (!(await mediaGateAllows())) {",
  );
  assert.doesNotMatch(offlineBranch, /enqueueVoice/);
  assert.match(offlineBranch, /releaseVoiceDraft\(\)/);
  assert.match(offlineBranch, /voiceSendFailed/);

  const held = slice(chat, "async function sendHeldVoice", "async function sendImageDraft");
  assert.match(held, /^async function sendHeldVoice\(\) \{\s*if \(!online\) \{\s*return;\s*\}/);
  assert.ok(
    held.lastIndexOf("onlineRef.current") < held.indexOf("enqueueVoice("),
    "held voice cannot enqueue while offline",
  );

  const image = slice(
    chat,
    "async function sendImageDraft",
    "function enqueuePickedImages",
  );
  assert.match(image, /^async function sendImageDraft\(\) \{\s*if \(!online\) \{\s*return;\s*\}/);
  assert.ok(
    image.lastIndexOf("onlineRef.current") < image.indexOf("takeImageDraft()"),
    "offline keeps the picker preview as the draft",
  );
  assert.ok(
    image.lastIndexOf("onlineRef.current") < image.indexOf("enqueueImage("),
    "image draft cannot enqueue while offline",
  );

  const choose = slice(chat, "async function chooseSource", "function startDownload");
  assert.match(choose, /^async function chooseSource\(source: MediaSource\) \{\s*if \(!online\) \{\s*return;\s*\}/);
  assert.ok(
    choose.indexOf("onlineRef.current") < choose.indexOf("pickImages.call("),
    "offline is re-checked before the picker opens",
  );
  assert.ok(
    choose.indexOf("onlineRef.current") < choose.indexOf("enqueuePickedImages("),
    "batch pick cannot enqueue while offline",
  );
  const pickerSend = slice(
    chat,
    "async function sendPickedFromLibrary",
    "async function chooseSource",
  );
  assert.ok(
    pickerSend.indexOf("onlineRef.current") <
      pickerSend.indexOf("enqueuePickedImages("),
    "in-app picker send cannot enqueue while offline",
  );
});

test("touch targets and safe areas follow the P2 implementation notes", () => {
  for (const selector of [
    ".ghost",
    ".profile-row > .secondary",
    ".contact-card-head .secondary",
    ".profile-actions > button",
    ".report-check",
    ".report-category",
    ".new-messages",
    ".load-earlier .secondary",
    ".msg-retry",
  ]) {
    const blocks = cssBodies(selector);
    assert.ok(blocks.length > 0, `${selector} has a rule`);
    assert.ok(
      blocks.some((block) => /min-height:\s*44px/.test(block)),
      `${selector} reaches a 44px touch target`,
    );
  }
  const dock = cssRule(".sheet.sheet-dock");
  assert.match(dock, /calc\(22px \+ var\(--keel-safe-bottom, 0px\)\)/);
  assert.ok(!dock.includes("env(safe-area-inset-"));
  assert.doesNotMatch(dock, /--keel-(env|nav-safe)-/);
});

test("all existing chat states and entry points remain wired", () => {
  for (const token of [
    "t.chat.pendingNotice",
    "t.chat.expiredRequestNotice",
    "t.chat.blockedNotice",
    "t.chat.notDeliveredNotice",
    "className=\"notice blocked media-permission\"",
    "className=\"media-draft\"",
    "<OutboxBubble",
    "function IncomingImage(",
    "function IncomingVoice(",
    "<VoicePlayer",
    "setVoiceHintKey",
    "<MembershipPaywall",
    "className=\"membership-voice-draft\"",
    "<ReportSheet",
    "blockError",
    "blockConfirm",
    "loadEarlier",
    "newMessages",
  ]) {
    assert.ok(chat.includes(token), `${token} is still rendered`);
  }
});
