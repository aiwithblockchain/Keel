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

function enabledScript(): string {
  const replacement =
    script.replace(
      "var APPEARANCE_SETTING_ENABLED = false;",
      "var APPEARANCE_SETTING_ENABLED = true;",
    );
  assert.notEqual(replacement, script);
  return replacement;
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
  assert.equal(APPEARANCE_SETTING_ENABLED, false);
});

test("switch off pins dark on the first frame without opening the appearance gate", () => {
  assert.equal(APPEARANCE_SETTING_ENABLED, false);
  const { dataset, storageReads, mediaReads } = runBootstrap(script, {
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
  const source = enabledScript();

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
  const source = enabledScript();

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
