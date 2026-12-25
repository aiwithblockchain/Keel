import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The scanner walks every TSX file rather than a fixed list, so a new
// password screen cannot slip in without the IME/autofill attributes.
const SRC_ROOT = fileURLToPath(new URL("../src/", import.meta.url));

function tsxFiles(): string[] {
  return readdirSync(SRC_ROOT, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".tsx"))
    .map((name) => join(SRC_ROOT, name));
}

/** Self-closing password inputs; the loose body is needed for multi-line JSX. */
function passwordInputs(text: string): string[] {
  // All three JSX spellings count, so a variant cannot bypass the scan.
  const typePassword =
    /\btype\s*=\s*(?:"password"|'password'|\{\s*["']password["']\s*\})/;
  return (text.match(/<(?:input|PasswordInput)\b[\s\S]*?\/>/g) ?? []).filter(
    (tag) => tag.startsWith("<PasswordInput") || typePassword.test(tag),
  );
}

const EXPECTED_COUNTS: Record<string, number> = {
  "LockScreen.tsx": 1,
  "SessionEndedScreen.tsx": 1,
  "AccountDeletionPage.tsx": 2,
  "Onboarding.tsx": 2,
  "SettingsScreen.tsx": 7,
  "ExportSecretPage.tsx": 1,
};

test("every password input disables IME smart features and autofill", () => {
  const seen: Record<string, number> = {};
  for (const path of tsxFiles()) {
    const name = relative(SRC_ROOT, path);
    const tags = passwordInputs(readFileSync(path, "utf8"));
    if (tags.length === 0) {
      continue;
    }
    seen[name] = tags.length;
    for (const tag of tags) {
      assert.match(
        tag,
        /autoCorrect="off"/,
        `${name}: a password input must set autoCorrect="off"`,
      );
      assert.match(
        tag,
        /autoCapitalize="none"/,
        `${name}: a password input must set autoCapitalize="none"`,
      );
      assert.match(
        tag,
        /spellCheck=\{false\}/,
        `${name}: a password input must set spellCheck={false}`,
      );
      assert.match(
        tag,
        /autoComplete="off"/,
        `${name}: a password input must set autoComplete="off"`,
      );
      // Neither hint lets the IME offer saved credentials.
      assert.doesNotMatch(tag, /autoComplete="(current|new)-password"/);
    }
  }
  // Inventory guard: a new password screen must be reviewed and added here.
  assert.deepEqual(seen, EXPECTED_COUNTS);
});

test("PasswordInput defaults to masked dots and toggles visibility", () => {
  const source = readFileSync(join(SRC_ROOT, "PasswordInput.tsx"), "utf8");
  assert.match(source, /useState\(false\)/);
  assert.match(source, /type=\{visible \? "text" : "password"\}/);
  assert.match(source, /aria-label=\{visible \? t\.hidePassword : t\.showPassword\}/);
  assert.match(source, /aria-pressed=\{visible\}/);
});
