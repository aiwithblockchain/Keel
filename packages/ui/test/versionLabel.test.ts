import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { formatVersionLabel } from "../src/versionLabel.ts";

test("About shows version (build) only when a build number is supplied", () => {
  assert.equal(formatVersionLabel("0.3.11", "1"), "0.3.11 (1)");
  assert.equal(
    formatVersionLabel("0.3.11", "2612170930"),
    "0.3.11 (2612170930)",
  );
  assert.equal(formatVersionLabel("0.3.11", "  1  "), "0.3.11 (1)");
});

test("About falls back to the plain version when the build is missing or blank", () => {
  assert.equal(formatVersionLabel("0.3.11"), "0.3.11");
  assert.equal(formatVersionLabel("0.3.11", undefined), "0.3.11");
  assert.equal(formatVersionLabel("0.3.11", ""), "0.3.11");
  assert.equal(formatVersionLabel("0.3.11", "   "), "0.3.11");
});

test("SettingsScreen renders the shared version label helper", () => {
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    settings,
    /import \{ formatVersionLabel \} from "\.\/versionLabel\.ts";/,
  );
  assert.match(
    settings,
    /const versionLabel = formatVersionLabel\(appVersion, appBuild\);/,
  );
});
