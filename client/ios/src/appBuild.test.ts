import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { derivedBuild } from "./appBuild.ts";

test("derivedBuild matches Android's major/minor/patch encoding", () => {
  assert.equal(derivedBuild("0.3.74"), "3074");
  assert.equal(derivedBuild("0.3.0"), "3000");
  assert.equal(derivedBuild("1.2.3"), "1002003");
  assert.equal(derivedBuild("0.0.0"), "0");
});

test("derivedBuild fails closed for malformed or out-of-range versions", () => {
  for (const bad of [
    "",
    "0.3",
    "0.3.74.1",
    "0..74",
    "0.3.",
    ".3.74",
    "0.3.x",
    "0.3.74-beta",
    "v0.3.74",
    " 0.3.74",
    "0.3.74 ",
    "1.2.-3",
    "9007199254740992.0.0",
    "0.99999999999999999999.0",
    "9007199255.0.0",
  ]) {
    assert.equal(
      derivedBuild(bad),
      undefined,
      `expected undefined for ${JSON.stringify(bad)}`,
    );
  }
});

test("vite derives __APP_BUILD__ from package.json, not Info.plist", () => {
  const viteConfig = readFileSync(
    fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    "utf8",
  );
  const appBuildSource = readFileSync(
    fileURLToPath(new URL("./appBuild.ts", import.meta.url)),
    "utf8",
  );
  assert.match(
    viteConfig,
    /import\s*\{\s*derivedBuild\s*\}\s*from\s*"\.\/src\/appBuild\.ts"/,
  );
  assert.match(viteConfig, /const appBuild = derivedBuild\(pkg\.version\);/);
  assert.match(
    viteConfig,
    /__APP_BUILD__:\s*appBuild \? JSON\.stringify\(appBuild\) : "undefined"/,
  );
  assert.doesNotMatch(
    viteConfig,
    /Info\.plist|CFBundleVersion|readAppBuild|parseAppBuild|node:fs/,
  );
  assert.doesNotMatch(
    appBuildSource,
    /readFileSync|node:fs|parseAppBuild|readAppBuild/,
  );
});

test("the checked-in iOS plist still carries a readable numeric CFBundleVersion", () => {
  const path = fileURLToPath(
    new URL(
      "../src-tauri/gen/apple/keel-ios_iOS/Info.plist",
      import.meta.url,
    ),
  );
  const plist = readFileSync(path, "utf8");
  const match = plist.match(
    /<key>CFBundleVersion<\/key>\s*<string>([^<]*)<\/string>/,
  );
  const build = match?.[1]?.trim();
  assert.ok(
    build !== undefined && /^[0-9]+$/.test(build),
    `expected numeric CFBundleVersion, got ${String(build)}`,
  );
});
