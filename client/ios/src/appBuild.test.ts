import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseAppBuild, readAppBuild } from "./appBuild.ts";

test("parseAppBuild reads CFBundleVersion and fails closed", () => {
  assert.equal(
    parseAppBuild("<key>CFBundleVersion</key>\n<string>1</string>"),
    "1",
  );
  assert.equal(
    parseAppBuild(
      "<key>CFBundleVersion</key><string> 2612170930 </string>",
    ),
    "2612170930",
  );
  assert.equal(
    parseAppBuild(
      "<key>CFBundleShortVersionString</key><string>0.3.11</string>",
    ),
    undefined,
  );
  assert.equal(
    parseAppBuild("<key>CFBundleVersion</key><string></string>"),
    undefined,
  );
  assert.equal(
    parseAppBuild(
      "<key>CFBundleVersion</key><string>$(CURRENT_PROJECT_VERSION)</string>",
    ),
    undefined,
  );
  assert.equal(parseAppBuild(""), undefined);
});

test("readAppBuild returns undefined for a missing or unreadable file", () => {
  assert.equal(
    readAppBuild(
      fileURLToPath(new URL("./does-not-exist.plist", import.meta.url)),
    ),
    undefined,
  );
});

test("the checked-in iOS plist carries a readable numeric build number", () => {
  const path = fileURLToPath(
    new URL(
      "../src-tauri/gen/apple/keel-ios_iOS/Info.plist",
      import.meta.url,
    ),
  );
  const plist = readFileSync(path, "utf8");
  assert.match(plist, /<key>CFBundleVersion<\/key>/);
  const build = readAppBuild(path);
  assert.ok(
    build !== undefined && /^[0-9]+$/.test(build),
    `expected numeric CFBundleVersion, got ${String(build)}`,
  );
});
