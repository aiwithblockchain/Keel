import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { SETTINGS_SECTIONS } from "../src/settingsSections.ts";
import { demoSettingsEntry } from "../src/demo/demoSection.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

function slice(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing slice ${start} → ${end}`);
  return text.slice(from, to);
}

const icons = source("../src/SettingsIcons.tsx");
const settings = source("../src/SettingsScreen.tsx");
const styles = source("../src/styles.css");

test("every Settings root entry maps to an icon", () => {
  const ids = [
    ...SETTINGS_SECTIONS.flatMap((section) =>
      section.entries.map((entry) => entry.id),
    ),
    demoSettingsEntry().id,
  ];
  for (const id of ids) {
    // Membership keeps the warn-tinted VIP badge instead of a neutral glyph.
    if (id === "membership") {
      continue;
    }
    assert.match(
      icons,
      new RegExp(`case "${id}":\\s*return "`),
      `missing icon mapping for ${id}`,
    );
  }
});

test("the settings icon set follows the shared linear SVG spec", () => {
  assert.match(icons, /viewBox="0 0 24 24"/);
  assert.match(icons, /fill="none"/);
  assert.match(icons, /stroke="currentColor"/);
  assert.match(icons, /strokeWidth="1\.8"/);
  assert.match(icons, /strokeLinecap="round"/);
  assert.match(icons, /strokeLinejoin="round"/);
  assert.match(icons, /aria-hidden="true"/);
  assert.match(icons, /focusable="false"/);
  for (const name of [
    "sun",
    "moon",
    "monitor",
    "storage",
    "permissions",
    "lock",
    "mail",
    "timer",
    "blocked",
    "support",
    "flag",
    "megaphone",
    "document",
    "privacy",
    "info",
    "flask",
    "biometric",
    "hourglass",
    "key",
    "alert",
    "award",
    "compass",
  ]) {
    assert.ok(
      icons.includes(`name === "${name}"`),
      `missing glyph branch for ${name}`,
    );
  }
});

test("Settings root rows render the icon badge beside the label", () => {
  const autoDecrypt = slice(
    settings,
    'if (entry.kind === "autoDecrypt") {',
    'if (entry.kind === "page") {',
  );
  assert.match(autoDecrypt, /className="settings-row-icon"/);
  assert.match(autoDecrypt, /settingsEntryIcon\(entry\.id\)/);

  const page = slice(
    settings,
    'if (entry.kind === "page") {',
    'if (entry.kind === "expiry") {',
  );
  assert.match(page, /className="vip-icon" aria-hidden="true">\s*<VipIcon \/>/);
  assert.match(page, /className="settings-row-icon"/);
  assert.match(page, /settingsEntryIcon\(entry\.id\)/);

  for (const [start, end] of [
    ['if (entry.kind === "expiry") {', 'if (entry.kind === "document") {'],
    ['if (entry.kind === "document") {', 'if (entry.kind === "external") {'],
    ['if (entry.kind === "external") {', "return null;"],
  ] as const) {
    const row = slice(settings, start, end);
    assert.match(row, /className="settings-row-icon"/);
    assert.match(row, /settingsEntryIcon\(entry\.id\)/);
  }
});

test("Settings subpages keep the same icon badges", () => {
  const security = slice(
    settings,
    '{page === "security" ? (',
    'page === "permissions"',
  );
  for (const name of ["biometric", "hourglass", "key", "alert"]) {
    assert.match(
      security,
      new RegExp(`<SettingsRowIcon name="${name}" />`),
      `security page missing ${name}`,
    );
  }

  const about = slice(settings, '{page === "about" ? (', 'page === "account"');
  for (const name of ["tag", "award", "compass"]) {
    assert.match(
      about,
      new RegExp(`<SettingsRowIcon name="${name}" />`),
      `about page missing ${name}`,
    );
  }

  const appearance = slice(
    settings,
    '{page === "appearance" ? (',
    '{page === "about" ? (',
  );
  assert.match(appearance, /className="settings-row-icon"/);
  assert.match(appearance, /option\.value === "system"/);
});

test("the settings row icon slot is bare and larger", () => {
  const rule = slice(styles, ".settings-row-icon {", "}");
  assert.match(rule, /width: 28px;/);
  assert.match(rule, /height: 28px;/);
  assert.match(rule, /color: var\(--settings-value\);/);
  assert.doesNotMatch(rule, /opacity:/);
  assert.doesNotMatch(rule, /background:/);
  assert.match(
    styles,
    /\.settings-row-icon svg \{[^}]*width: 22px;[^}]*height: 22px;/,
  );
  const vipRule = slice(styles, ".vip-icon {", "}");
  assert.match(vipRule, /color: var\(--warn-ink\);/);
  assert.doesNotMatch(vipRule, /opacity:/);
  assert.doesNotMatch(vipRule, /background:/);
  assert.match(
    styles,
    /\.vip-icon svg \{[^}]*width: 22px;[^}]*height: 22px;/,
  );
});

test("App permissions rows share the bare icon and inset separator", () => {
  const iconRule = slice(styles, ".perm-icon {", "}");
  assert.match(iconRule, /width: 28px;/);
  assert.match(iconRule, /height: 28px;/);
  assert.match(iconRule, /color: var\(--text-body\);/);
  assert.match(iconRule, /opacity: 0\.56;/);
  assert.doesNotMatch(iconRule, /background:/);
  assert.doesNotMatch(iconRule, /border:/);
  assert.match(
    styles,
    /\.perm-icon > svg \{[^}]*width: 22px;[^}]*height: 22px;/,
  );
  const rowRule = slice(styles, ".perm-row {", "}");
  assert.doesNotMatch(rowRule, /border-bottom:/);
  assert.match(
    styles,
    /\.perm-row::after \{[^}]*left: 51px;[^}]*right: 0;[^}]*height: 1px;[^}]*background: var\(--line\);/,
  );
  assert.match(
    styles,
    /\.perm-row:last-child::after \{[^}]*display: none;/,
  );
});

test("row separators start at the label column on icon rows", () => {
  assert.doesNotMatch(
    slice(styles, ".settings-row {", "}"),
    /border-bottom:/,
  );
  assert.match(
    styles,
    /\.settings-row::after \{[^}]*left: 16px;[^}]*right: 0;[^}]*height: 1px;[^}]*background: var\(--line\);/,
  );
  assert.match(styles, /\.settings-row:last-child::after \{[^}]*display: none;/);
  assert.match(
    styles,
    /\.settings-row:has\(> \.settings-row-main > \.settings-row-icon\)::after,[^{]*\{[^}]*left: 54px;/,
  );
});
