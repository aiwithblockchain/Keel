import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const picker = readFileSync(
  new URL("../src/AvatarPicker.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);

test("the avatar grid is one native radio group with a single name", () => {
  // One radio template covers all 144 tiles, so one name covers the group.
  assert.equal(picker.match(/type="radio"/g)?.length, 1);
  assert.match(picker, /\n\s*name="avatar"\n/);
  // The initial-focus selector targets that same group.
  assert.match(picker, /input\[name="avatar"\]:checked/);
  assert.equal(picker.match(/role="radiogroup"/g)?.length, 1);
});

test("the group always renders with exactly one checked item", () => {
  // The checked id falls back to the kernel's effective id, which is in-pool.
  assert.match(
    picker,
    /const selectedId = effectiveAvatarId\(currentId, kernelId\);/,
  );
  assert.match(picker, /checked=\{selectedId === id\}/);
  // Every id 0..143 is rendered (hidden tabs stay in the DOM), so the checked
  // radio is always present no matter which tab is showing.
  assert.match(
    picker,
    /Array\.from\(\{ length: AVATAR_POOL_SIZE \}, \(_, id\) => id\)/,
  );
  assert.match(picker, /avatar-cell-hidden/);
  assert.match(styles, /\.avatar-cell-hidden \{\n  display: none;\n\}/);
});

test("tabs are pressed buttons and the tiles carry no extra roles", () => {
  assert.equal(picker.match(/aria-pressed=/g)?.length, 2);
  assert.ok(!picker.includes('role="tab"'));
  assert.ok(!picker.includes('role="tablist"'));
  assert.ok(!picker.includes('role="tabpanel"'));
  // The image is decorative; the radio carries the manifest name.
  assert.match(picker, /aria-label=\{avatarName\(id\) \|\| /);
  assert.match(
    picker,
    /<AvatarImage\s+id=\{id\}\s+width=\{96\}\s+height=\{96\}\s+loading="lazy"\s+decoding="async"\s+\/>/,
  );
});

test("the picker opens on the current item and returns focus on close", () => {
  // Initial tab follows the checked item, so it is visible when focus lands.
  assert.match(
    picker,
    /selectedId < AVATAR_SCENERY_START_ID \? "emoji" : "scenery"/,
  );
  assert.match(
    picker,
    /useDialogFocus\(\s*true,\s*dialogRef,\s*onClose,\s*'input\[name="avatar"\]:checked',\s*\)/,
  );
});

test("a missing asset renders the placeholder instead of an empty img", () => {
  const image = readFileSync(
    new URL("../src/AvatarImage.tsx", import.meta.url),
    "utf8",
  );
  // An empty src never fires `error`, so the check happens before the img.
  assert.match(image, /Number\.isInteger\(id\) && id >= 0 && id < AVATAR_POOL_SIZE/);
  assert.match(image, /if \(failed \|\| !url\)/);
  // A new id clears the failure, so a stale placeholder cannot stick.
  assert.match(image, /useEffect\(\(\) => \{\s*setFailed\(false\);\s*\}, \[id\]\);/);
  assert.ok(!image.includes('src=""'));
});

test("the tab trap skips hidden elements and treats a radio group as one stop", () => {
  const focus = readFileSync(
    new URL("../src/dialogFocus.ts", import.meta.url),
    "utf8",
  );
  // No jsdom here: these are source-level assertions, not a real Tab test.
  assert.match(
    focus,
    /el === document\.activeElement \|\| el\.getClientRects\(\)\.length > 0/,
  );
  assert.match(focus, /input\[type="radio"\]:not\(:checked\)/);
  assert.match(focus, /radio\.checked/);
});

test("save alerts follow their nodes across the editor lifecycle", () => {
  const profile = readFileSync(
    new URL("../src/ProfilePage.tsx", import.meta.url),
    "utf8",
  );
  const contact = readFileSync(
    new URL("../src/ContactPage.tsx", import.meta.url),
    "utf8",
  );
  // The avatar row and both address blocks stay mounted, so their alerts are
  // resident; the nickname/note alerts live inside the editor and unmount with
  // it.
  assert.match(
    profile,
    /<\/button>\s*<\/div>\s*<p className="hint" role="alert">\s*\{avatarSaveError\}\s*<\/p>/,
  );
  assert.match(
    profile,
    /<p className="hint" role="alert">\s*\{copyNotice\}\s*<\/p>/,
  );
  assert.match(
    contact,
    /<p className="hint" role="alert">\s*\{copyNotice\}\s*<\/p>/,
  );
  assert.match(
    profile,
    /<p className="lock-error" role="alert">\s*\{nicknameSaveError \|\| shownHint\}\s*<\/p>/,
  );
  assert.match(
    contact,
    /<p className="lock-error" role="alert">\s*\{noteSaveError \|\| hint\}\s*<\/p>/,
  );
  for (const page of [profile, contact]) {
    assert.ok(!page.includes('role="status"'));
    assert.ok(!page.includes("hint ? ("));
  }
});
