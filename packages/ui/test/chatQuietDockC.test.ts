import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const chat = read("ChatScreen.tsx");
const settings = read("SettingsScreen.tsx");
const app = read("KeelApp.tsx");
const styles = read("styles.css");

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

test("C-6: copying a message shows a 2.4s status toast while failures stay inline", () => {
  assert.match(chat, /const \[messageToast, setMessageToast\] = useState\(""\);/);
  const copy = slice(chat, "async function copyMessage", "/** A URL the bubble");
  const success = slice(copy, "await clipboard.writeText(text);", "} catch {");
  assert.match(success, /closeMessageMenu\(\);/);
  assert.match(success, /setMessageToast\(t\.report\.messageCopied\);/);
  const failure = copy.slice(copy.indexOf("} catch {"));
  assert.match(failure, /setCopyError\(t\.report\.copyFailed\);/);
  assert.doesNotMatch(failure, /setMessageToast/);
  assert.match(
    chat,
    /if \(!messageToast\) \{\s*return;\s*\}\s*const timer = setTimeout\(\(\) => setMessageToast\(""\), 2400\);\s*return \(\) => clearTimeout\(timer\);\s*\},\s*\[messageToast\]\);/,
  );
  assert.match(
    chat,
    /\{messageToast && !detailsTarget \? \(\s*<div className="ob-toast" role="status" aria-live="polite">\s*\{messageToast\}\s*<\/div>\s*\) : null\}/,
  );
});

test("C-9: Disappearing sheet uses the Quiet Dock card, rows and check styling", () => {
  const sheet = slice(settings, "{askingExpiry ? (", "{askingAutoLock ? (");
  assert.match(sheet, /className="sheet sheet-dock expiry-sheet"/);
  assert.match(sheet, /className="sheet-handle" aria-hidden="true"/);
  assert.match(
    sheet,
    /className="dock-group-card"\s*\n\s*role="menu"/,
  );
  assert.match(sheet, /className="dock-row"/);
  assert.match(sheet, /role="menuitemradio"/);
  assert.match(sheet, /aria-checked=\{selected\}/);
  assert.match(sheet, /className="value expiry-check" aria-hidden="true"/);
  assert.match(
    sheet,
    /<p className="dock-note expiry-note">\s*\{t\.settings\.disappearing\.note\}\s*<\/p>/,
  );
  assert.match(
    cssRule('.dock-row[aria-checked="true"] .label'),
    /color: var\(--accent-ink\)/,
  );
  assert.match(cssRule(".expiry-check"), /color: var\(--accent-ink\)/);
  assert.match(cssRule(".expiry-check"), /font-weight: 700/);
  assert.ok(!styles.includes(".expiry-options"));
  assert.ok(!styles.includes(".pick-mark"));
  assert.ok(!settings.includes("expiry-options"));
  assert.ok(!settings.includes("pick-mark"));
  assert.ok(!chat.includes("expiryOpen"));
});

test("C-14: the 60-second auto-send shows the limit toast once and only on the limit path", () => {
  assert.match(chat, /const \[limitToast, setLimitToast\] = useState\(""\);/);
  const limit = slice(
    chat,
    "if (isVoiceAtLimit(elapsed) && !recordLimitSent.current) {",
    "}, 100);",
  );
  assert.match(limit, /recordLimitSent\.current = true;/);
  assert.match(limit, /void finishVoice\(false, true\);/);
  assert.doesNotMatch(limit, /setLimitToast|recordingLimitReached/);
  assert.equal((chat.match(/t\.chat\.recordingLimitReached/g) ?? []).length, 1);
  const finish = slice(chat, "async function finishVoice", "function cancelRecordingByButton");
  assert.match(
    finish,
    /async function finishVoice\(cancel: boolean, atLimit = false\)/,
  );
  const enqueueAt = finish.indexOf("outboxQueue.enqueueVoice(");
  const failedAt = finish.indexOf('if (item.state === "failed")');
  const toastAt = finish.indexOf("setLimitToast(t.chat.recordingLimitReached)");
  assert.ok(
    enqueueAt >= 0 && failedAt > enqueueAt && toastAt > failedAt,
    "the limit toast follows a successful enqueue only",
  );
  assert.match(
    finish.slice(failedAt),
    /if \(item\.state === "failed"\) \{\s*outboxQueue\.discard\(item\.id\);\s*setSendError\(t\.chat\.voiceSendFailed\);\s*return;\s*\}\s*if \(atLimit\) \{\s*setLimitToast\(t\.chat\.recordingLimitReached\);\s*\}/,
  );
  const pointerUp = slice(chat, "const onUp = () => {", "const onCancel = () => {");
  assert.doesNotMatch(pointerUp, /recordingLimitReached|setLimitToast/);
  assert.doesNotMatch(pointerUp, /finishVoice\(false, true\)/);
  assert.match(
    chat,
    /if \(!limitToast\) \{\s*return;\s*\}\s*const timer = setTimeout\(\(\) => setLimitToast\(""\), 2400\);\s*return \(\) => clearTimeout\(timer\);\s*\},\s*\[limitToast\]\);/,
  );
  assert.match(
    chat,
    /\{limitToast \? \(\s*<div className="ob-toast" role="status" aria-live="polite">\s*\{limitToast\}\s*<\/div>\s*\) : null\}/,
  );
});

test("C-19: Android platform class drives 48dp hit areas for icon controls", () => {
  assert.match(
    app,
    /root\.classList\.toggle\("keel-platform-android", platform\.kind === "android"\);/,
  );
  assert.match(app, /return \(\) => root\.classList\.remove\("keel-platform-android"\);/);
  assert.match(
    app,
    /\}, \[platform\.kind\]\);/,
  );
  assert.match(
    cssRule("html.keel-platform-android .icon-btn::after"),
    /inset: -9px/,
  );
  assert.match(
    cssRule("html.keel-platform-android .composer-plus::after"),
    /inset: -6px/,
  );
  assert.match(
    cssRule("html.keel-platform-android .composer-pill .composer-mic::after"),
    /inset: -2px/,
  );
  assert.match(cssRule(".composer-pill .composer-mic::after"), /inset: 0/);
  assert.match(cssRule(".icon-btn::after"), /inset: -7px/);
  assert.match(cssRule(".composer-plus::after"), /inset: -4px/);
});

test("C-4/C-5: report hint spacing and full-width receipt Done styling are supplied", () => {
  assert.match(cssRule(".report-hint"), /margin: 10px 2px 0/);
  assert.match(cssRule(".primary"), /width: 100%/);
  assert.ok(!styles.includes(".report-receipt .secondary"));
  assert.match(cssRule(".report-actions"), /margin-top: 14px/);
});

test("viewer close keeps its own button as the icon hit-area containing block", () => {
  assert.match(cssRule(".viewer-close"), /position: relative/);
  assert.doesNotMatch(cssRule(".viewer-close"), /position: static/);
  // The close button's expanded hit area must stack above the later sibling
  // stage, which otherwise covers the lower 2px on Android.
  assert.match(cssRule(".viewer-close"), /z-index:\s*2;/);
  assert.match(cssRule(".viewer-stage"), /z-index:\s*0;/);
  const closeZ = Number(cssRule(".viewer-close").match(/z-index:\s*(\d+)/)?.[1]);
  const stageZ = Number(cssRule(".viewer-stage").match(/z-index:\s*(\d+)/)?.[1]);
  assert.ok(closeZ > stageZ, "viewer close stacks above the stage");
  assert.match(cssRule(".icon-btn"), /position: relative/);
  assert.match(cssRule(".icon-btn::after"), /inset: -7px/);
  assert.match(cssRule("html.keel-platform-android .icon-btn::after"), /inset: -9px/);
});
