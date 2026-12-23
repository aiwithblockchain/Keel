import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const head = /<head>([\s\S]*?)<\/head>/.exec(html)?.[1] ?? "";
const classicScripts = [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const script = classicScripts[0]?.[1] ?? "";
const style = /<style>([\s\S]*?)<\/style>/.exec(head)?.[1] ?? "";

function runBootstrap(
  options: {
    stored?: string | null;
    systemLight?: boolean;
    storageThrows?: boolean;
    matchMediaThrows?: boolean;
  } = {},
) {
  const dataset: Record<string, string | undefined> = {};
  let storageReads = 0;
  let mediaReads = 0;

  const window = {
    get localStorage() {
      return {
        getItem(key: string) {
          storageReads += 1;
          assert.equal(key, "keel.theme.v1");
          if (options.storageThrows) {
            throw new Error("storage unavailable");
          }
          return options.stored ?? null;
        },
      };
    },
    matchMedia(query: string) {
      mediaReads += 1;
      assert.equal(query, "(prefers-color-scheme: light)");
      if (options.matchMediaThrows) {
        throw new Error("matchMedia unavailable");
      }
      return { matches: options.systemLight === true };
    },
  };
  const document = { documentElement: { dataset } };

  runInNewContext(script, { document, window });
  return { dataset, storageReads, mediaReads };
}

test("ios index.html carries one classic first-frame gate in head before style and module entry", () => {
  assert.equal(classicScripts.length, 1);
  assert.ok(script.length > 0);
  assert.ok(head.includes(script));
  assert.ok(head.includes(style));
  assert.ok(
    head.indexOf(script) < head.indexOf(style),
    "bootstrap runs before the inline stylesheet",
  );
  assert.ok(html.indexOf(script) < html.indexOf('<script type="module"'));
  assert.match(html, /<div id="app"><\/div>/);
  assert.match(
    html,
    /<script type="module" src="\/src\/main\.tsx"><\/script>/,
  );
  assert.ok(script.includes('"keel.theme.v1"'));
  assert.ok(script.includes('"(prefers-color-scheme: light)"'));
  assert.ok(script.includes('root.dataset.appearance = "on";'));
  assert.ok(script.includes("root.dataset.theme = effective;"));
});

test("ios first-frame gate is enabled, ES5-compatible and inline colors follow data-theme", () => {
  assert.match(script, /var APPEARANCE_SETTING_ENABLED = true;/);
  assert.doesNotMatch(script, /\b(const|let)\b/);
  assert.doesNotMatch(script, /=>/);
  assert.doesNotMatch(script, /`/);
  assert.doesNotMatch(script, /\?\./);

  assert.match(style, /html,\s*body\s*\{\s*background:\s*#0b1220;/i);
  assert.match(
    style,
    /html\[data-theme="light"\],\s*html\[data-theme="light"\] body\s*\{\s*background:\s*#ffffff;/i,
  );
  assert.doesNotMatch(style, /prefers-color-scheme/);
});

test("ios first-frame gate applies stored manual themes and system fallback", () => {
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
    const { dataset, storageReads, mediaReads } = runBootstrap({
      stored,
      systemLight,
    });
    assert.equal(dataset.appearance, "on");
    assert.equal(
      dataset.theme,
      expected,
      `stored=${String(stored)} systemLight=${systemLight}`,
    );
    assert.equal(storageReads, 1, "the stored preference is read once");
    if (
      stored === "system" ||
      stored === null ||
      stored === "bogus" ||
      stored === "LIGHT"
    ) {
      assert.equal(mediaReads, 1, "system path consults prefers-color-scheme");
    } else {
      assert.equal(mediaReads, 0, "manual theme ignores the system query");
    }
  }
});

test("ios first-frame gate fails safely when storage or matchMedia throws", () => {
  const storageFailed = runBootstrap({
    stored: "dark",
    systemLight: true,
    storageThrows: true,
  });
  assert.equal(storageFailed.dataset.appearance, "on");
  assert.equal(storageFailed.dataset.theme, "light");

  const mediaFailed = runBootstrap({
    stored: "system",
    matchMediaThrows: true,
  });
  assert.equal(mediaFailed.dataset.appearance, "on");
  assert.equal(mediaFailed.dataset.theme, "dark");
});
