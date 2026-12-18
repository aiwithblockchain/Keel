import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { APPEARANCE_SETTING_ENABLED } from "../src/settingsSections.ts";
import { SYSTEM_THEME_QUERY, THEME_STORAGE_KEY } from "../src/theme.ts";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const head = /<head>([\s\S]*?)<\/head>/.exec(html)?.[1] ?? "";
const classicScripts = [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const script = classicScripts[0]?.[1] ?? "";

function runBootstrap(
  source: string,
  options: {
    stored?: string | null;
    systemLight?: boolean;
    storageThrows?: boolean;
    matchMediaThrows?: boolean;
    strictNoAccess?: boolean;
  } = {},
) {
  const dataset: Record<string, string | undefined> = {};
  let storageReads = 0;
  let mediaReads = 0;

  const window = {
    get localStorage() {
      if (options.strictNoAccess) {
        throw new Error("storage must not be read while appearance is off");
      }
      return {
        getItem(key: string) {
          storageReads += 1;
          assert.equal(key, THEME_STORAGE_KEY);
          if (options.storageThrows) {
            throw new Error("storage unavailable");
          }
          return options.stored ?? null;
        },
      };
    },
    matchMedia(query: string) {
      mediaReads += 1;
      if (options.strictNoAccess) {
        throw new Error("matchMedia must not be read while appearance is off");
      }
      assert.equal(query, SYSTEM_THEME_QUERY);
      if (options.matchMediaThrows) {
        throw new Error("matchMedia unavailable");
      }
      return { matches: options.systemLight === true };
    },
  };
  const document = { documentElement: { dataset } };

  runInNewContext(source, { document, window });
  return { dataset, storageReads, mediaReads };
}

function disabledScript(): string {
  const replacement = script.replace(
    "var APPEARANCE_SETTING_ENABLED = true;",
    "var APPEARANCE_SETTING_ENABLED = false;",
  );
  assert.notEqual(replacement, script);
  return replacement;
}

function repoFile(path: string): string {
  return readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
}

function scriptSwitch(source: string, path: string): boolean {
  const match =
    /(?:var|let|const)\s+APPEARANCE_SETTING_ENABLED\s*=\s*(true|false)\s*;/.exec(
      source,
    );
  assert.ok(match, `${path} must declare the appearance switch literal`);
  return match[1] === "true";
}

test("index.html carries one classic first-frame gate script in head", () => {
  assert.equal(classicScripts.length, 1);
  assert.ok(script.length > 0);
  assert.ok(head.includes(script), "bootstrap runs from the head before boot");
  assert.ok(
    html.indexOf(script) < html.indexOf('<script type="module"'),
    "bootstrap runs before the module entry",
  );
  assert.doesNotMatch(
    head.slice(0, head.indexOf(script)),
    /<link[^>]+rel=["']stylesheet["']/i,
  );
  assert.match(
    html,
    /<script type="module" src="\/src\/devMain\.tsx"><\/script>/,
  );
  assert.ok(
    script.includes("Keep APPEARANCE_SETTING_ENABLED in sync with src/settingsSections.ts"),
    "the inline script documents its synced switch",
  );
  assert.ok(script.includes(`"${THEME_STORAGE_KEY}"`));
  assert.ok(script.includes(`"${SYSTEM_THEME_QUERY}"`));
});

test("the inline switch stays in sync with APPEARANCE_SETTING_ENABLED", () => {
  const match = /var APPEARANCE_SETTING_ENABLED = (true|false);/.exec(script);
  assert.ok(match, "bootstrap must declare the flag literal");
  assert.equal(match[1] === "true", APPEARANCE_SETTING_ENABLED);
  assert.equal(APPEARANCE_SETTING_ENABLED, true);
});

test("runtime and shell appearance switches stay in sync", () => {
  assert.equal(APPEARANCE_SETTING_ENABLED, true);
  assert.equal(
    scriptSwitch(repoFile("packages/ui/index.html"), "packages/ui/index.html"),
    APPEARANCE_SETTING_ENABLED,
  );
  assert.equal(
    scriptSwitch(
      repoFile("client/android/index.html"),
      "client/android/index.html",
    ),
    APPEARANCE_SETTING_ENABLED,
  );
  assert.equal(
    scriptSwitch(repoFile("client/ios/index.html"), "client/ios/index.html"),
    APPEARANCE_SETTING_ENABLED,
  );

  const bools = repoFile(
    "client/android/src-tauri/gen/android/app/src/main/res/values/bools.xml",
  );
  const boolMatch =
    /<bool\s+name=["']keel_appearance_enabled["']\s*>\s*(true|false)\s*<\/bool>/.exec(
      bools,
    );
  assert.ok(
    boolMatch,
    "client/android bools.xml must declare keel_appearance_enabled",
  );
  assert.equal(boolMatch[1] === "true", APPEARANCE_SETTING_ENABLED);
});

test("iOS shell static items follow the automatic first-frame theme", () => {
  const projectYml = repoFile("client/ios/src-tauri/gen/apple/project.yml");
  assert.match(projectYml, /UIUserInterfaceStyle:\s*Automatic\b/);

  const infoPlist = repoFile(
    "client/ios/src-tauri/gen/apple/keel-ios_iOS/Info.plist",
  );
  assert.match(
    infoPlist,
    /<key>UIUserInterfaceStyle<\/key>\s*<string>Automatic<\/string>/,
  );

  interface LaunchColor {
    appearances?: readonly { appearance?: string; value?: string }[];
    color?: { components?: Record<string, string> };
  }
  const launch = JSON.parse(
    repoFile(
      "client/ios/src-tauri/gen/apple/Assets.xcassets/LaunchBackground.colorset/Contents.json",
    ),
  ) as { colors?: readonly LaunchColor[] };
  const anyColor = launch.colors?.find(
    (entry) => (entry.appearances?.length ?? 0) === 0,
  );
  const darkColor = launch.colors?.find((entry) =>
    entry.appearances?.some(
      (appearance) =>
        appearance.appearance === "luminosity" &&
        appearance.value === "dark",
    ),
  );
  assert.equal(anyColor?.color?.components?.red?.toUpperCase(), "0XF4");
  assert.equal(anyColor?.color?.components?.green?.toUpperCase(), "0XF8");
  assert.equal(anyColor?.color?.components?.blue?.toUpperCase(), "0XF7");
  assert.equal(darkColor?.color?.components?.red?.toUpperCase(), "0X0B");
  assert.equal(darkColor?.color?.components?.green?.toUpperCase(), "0X12");
  assert.equal(darkColor?.color?.components?.blue?.toUpperCase(), "0X20");

  const tauriConf = repoFile("client/ios/src-tauri/tauri.conf.json");
  assert.doesNotMatch(tauriConf, /"backgroundColor"/);
});

test("the disabled defensive branch pins dark without opening the appearance gate", () => {
  assert.equal(APPEARANCE_SETTING_ENABLED, true);
  const { dataset, storageReads, mediaReads } = runBootstrap(disabledScript(), {
    strictNoAccess: true,
    stored: "light",
    systemLight: true,
  });
  assert.equal(dataset.theme, "dark");
  assert.equal(dataset.appearance, undefined);
  assert.equal("appearance" in dataset, false);
  assert.equal(storageReads, 0);
  assert.equal(mediaReads, 0);
});

test("switch on applies stored manual themes and the system fallback on the first frame", () => {
  const source = script;

  for (const [stored, systemLight, expected] of [
    ["light", false, "light"],
    ["dark", true, "dark"],
    ["system", true, "light"],
    ["system", false, "dark"],
    [null, true, "light"],
    [null, false, "dark"],
    ["bogus", true, "light"],
    ["LIGHT", false, "dark"],
  ] as const) {
    const { dataset, mediaReads } = runBootstrap(source, {
      stored,
      systemLight,
    });
    assert.equal(dataset.appearance, "on");
    assert.equal(
      dataset.theme,
      expected,
      `stored=${String(stored)} systemLight=${systemLight}`,
    );
    if (stored === "system" || stored === null || stored === "bogus" || stored === "LIGHT") {
      assert.equal(mediaReads, 1, "system path consults prefers-color-scheme");
    } else {
      assert.equal(mediaReads, 0, "manual theme ignores the system query");
    }
  }
});

test("switch on fails safely when storage or matchMedia throws", () => {
  const source = script;

  const storageFailed = runBootstrap(source, {
    stored: "dark",
    systemLight: true,
    storageThrows: true,
  });
  assert.equal(storageFailed.dataset.appearance, "on");
  assert.equal(storageFailed.dataset.theme, "light");

  const mediaFailed = runBootstrap(source, {
    stored: "system",
    matchMediaThrows: true,
  });
  assert.equal(mediaFailed.dataset.appearance, "on");
  assert.equal(mediaFailed.dataset.theme, "dark");
});
