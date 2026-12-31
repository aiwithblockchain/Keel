import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);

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

test("the single-photo preview opens the confirmation sheet", () => {
  const start = chatScreen.indexOf('mediaFlow.phase === "preview" && media');
  const end = chatScreen.indexOf('mediaFlow.phase !== "idle" && media');
  assert.ok(start >= 0 && end > start, "the preview branch exists");
  const sheet = chatScreen.slice(start, end);
  assert.match(sheet, /className="sheet-wrap show media-draft-wrap"/);
  assert.match(sheet, /role="dialog"/);
  assert.match(sheet, /aria-modal="true"/);
  assert.match(sheet, /aria-labelledby="media-draft-title"/);
  assert.match(
    sheet,
    /<h2 id="media-draft-title" className="media-draft-title">\s*\{t\.chat\.sendToCurrentChat\}/,
  );
  assert.match(sheet, /className="sheet media-draft-sheet"/);
  assert.match(sheet, /className="media-draft-preview"/);
  assert.match(
    sheet,
    /className="media-draft-image"[\s\S]*?media\.displayUrl\(mediaFlow\.image\.previewPath\)/,
  );
  const actions = sheet.slice(sheet.indexOf('className="media-draft-actions"'));
  assert.ok(
    actions.indexOf("media-draft-cancel") <
      actions.indexOf("media-draft-send"),
    "Cancel sits to the left of Send",
  );
  assert.match(
    actions,
    /media-draft-cancel[\s\S]*?\{t\.chat\.cancel\}[\s\S]*?media-draft-send[\s\S]*?disabled=\{!online\}[\s\S]*?onClick=\{\(\) => void sendImageDraft\(\)\}[\s\S]*?\{t\.chat\.send\}/,
  );
});

test("the confirmation copy exists in both locales", () => {
  assert.equal(STRINGS.en.chat.sendToCurrentChat, "Send to current chat");
  assert.equal(STRINGS["zh-Hans"].chat.sendToCurrentChat, "发送到当前聊天");
  assert.equal(STRINGS.en.chat.cancel, "Cancel");
  assert.equal(STRINGS["zh-Hans"].chat.cancel, "取消");
});

test("the confirmation sheet follows the screenshot geometry", () => {
  const wrap = cssRule(".sheet-wrap.media-draft-wrap");
  assert.match(
    wrap,
    /padding-top:\s*calc\(env\(safe-area-inset-top, 0px\) \+ 8px\)/,
  );
  const sheet = cssRule(".sheet.media-draft-sheet");
  assert.match(sheet, /display:\s*flex/);
  assert.match(sheet, /flex-direction:\s*column/);
  assert.doesNotMatch(sheet, /min-height:\s*100%/);
  assert.match(sheet, /max-height:\s*100%/);
  assert.match(sheet, /border-radius:\s*20px 20px 0 0/);
  assert.match(sheet, /background:\s*var\(--media-sheet-bg\)/);
  const title = cssRule(".media-draft-title");
  assert.match(title, /font-size:\s*15px/);
  assert.match(title, /font-weight:\s*700/);
  const preview = cssRule(".media-draft-preview");
  assert.match(preview, /justify-content:\s*center/);
  const image = cssRule(".media-draft-image");
  assert.match(image, /max-height:\s*136px/);
  assert.match(image, /object-fit:\s*contain/);
  const actions = cssRule(".media-draft-sheet .media-draft-actions");
  assert.match(actions, /justify-content:\s*center/);
  assert.match(actions, /gap:\s*16px/);
  assert.match(actions, /margin-top:\s*24px/);
  const cancel = cssRule(".media-draft-cancel");
  assert.match(cancel, /width:\s*120px/);
  assert.match(cancel, /min-height:\s*48px/);
  assert.match(cancel, /border-radius:\s*10px/);
  assert.match(cancel, /font-size:\s*17px/);
  assert.match(cancel, /font-weight:\s*600/);
  assert.match(cancel, /background:\s*var\(--media-cancel-bg\)/);
  const send = cssRule(".media-draft-send");
  assert.match(send, /width:\s*120px/);
  assert.match(send, /min-height:\s*48px/);
  assert.match(send, /border-radius:\s*10px/);
  assert.match(send, /background:\s*var\(--accent\)/);
  assert.match(send, /color:\s*var\(--on-accent\)/);
});

test("back and Escape dismiss the confirmation sheet", () => {
  assert.match(
    chatScreen,
    /useDialogFocus\(\s*mediaFlow\.phase === "preview",\s*mediaDraftDialogRef,\s*\(\) => \{\s*void sessionRef\.current\?\.cancel\(\);\s*\},\s*\);/,
  );
  assert.match(
    chatScreen,
    /if \(mediaFlowRef\.current\.phase === "preview"\) \{\s*void sessionRef\.current\?\.cancel\(\);\s*return true;\s*\}/,
  );
});
