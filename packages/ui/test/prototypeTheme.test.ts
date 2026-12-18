import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(
  new URL("../../../prototype/index.html", import.meta.url),
  "utf8",
);
const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
assert.ok(styleMatch, "prototype is missing its style block");
const style = styleMatch[1];

function blockAt(source: string, selector: string): string {
  const selectorIndex = source.indexOf(selector);
  assert.ok(selectorIndex >= 0, `missing selector ${selector}`);
  const start = source.indexOf("{", selectorIndex);
  assert.ok(start >= 0, `missing opening brace for ${selector}`);
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start + 1, index);
      }
    }
  }
  throw new Error(`unterminated block for ${selector}`);
}

function declarations(block: string): Map<string, string> {
  const clean = block.replace(/\/\*[\s\S]*?\*\//g, "");
  const result = new Map<string, string>();
  for (const part of clean.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) {
      continue;
    }
    const name = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim().replace(/\s+/g, " ");
    if (name) {
      result.set(name, value);
    }
  }
  return result;
}

function normalizeValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/\d*\.\d+/g, (number) => String(Number(number)));
}

function tokenValue(map: Map<string, string>, name: string): string {
  const value = map.get(name);
  assert.ok(value !== undefined, `missing token ${name}`);
  return normalizeValue(value);
}

function leafRules(source: string): { selector: string; body: string }[] {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  const result: { selector: string; body: string }[] = [];
  let pos = 0;
  const stack: { head: string; open: number }[] = [];
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === "{") {
      stack.push({ head: clean.slice(pos, index).trim(), open: index });
      pos = index + 1;
    } else if (char === "}") {
      const block = stack.pop();
      if (block) {
        const body = clean.slice(block.open + 1, index);
        if (
          !block.head.startsWith("@") &&
          !body.includes("{") &&
          body.includes(":")
        ) {
          result.push({
            selector: block.head.replace(/\s+/g, " ").trim(),
            body,
          });
        }
      }
      pos = index + 1;
    } else if (char === ";" && stack.length > 0) {
      pos = index + 1;
    }
  }
  return result;
}

const darkBlock = declarations(blockAt(style, "  :root{"));
const lightBlock = declarations(blockAt(style, '  :root[data-theme="light"]{'));

const LIGHT_REQUIRED: Record<string, string> = {
  "--bg": "#F4F8F7",
  "--surface": "#FFFFFF",
  "--surface-2": "#E9F1EF",
  "--text": "#0B1220",
  "--text-muted": "#52616B",
  "--text-faint": "#5F6E78",
  "--line": "rgba(11, 18, 32, 0.12)",
  "--line-strong": "rgba(11, 18, 32, 0.24)",
  "--danger": "#B42318",
  "--border-control": "#7A8791",
  "--control-border": "var(--border-control)",
  "--accent": "#5EEAD4",
  "--accent-ink": "#0B6E66",
  "--on-accent": "#0B1220",
  "--accent-dim": "#E3F3F0",
  "--focus-ring": "#0B6E66",
  "--warn-ink": "#8A5A0B",
  "--warn-dim": "#F7EBD6",
};

const DARK_REQUIRED: Record<string, string> = {
  "--bg": "#0B1220",
  "--surface": "rgba(233, 244, 242, 0.055)",
  "--surface-2": "rgba(233, 244, 242, 0.095)",
  "--text": "#E9F4F2",
  "--text-muted": "rgba(233, 244, 242, 0.58)",
  "--text-faint": "rgba(233, 244, 242, 0.4)",
  "--line": "rgba(233, 244, 242, 0.13)",
  "--line-strong": "rgba(233, 244, 242, 0.24)",
  "--danger": "#f87171",
  "--accent": "#5EEAD4",
  "--accent-ink": "#5EEAD4",
  "--on-accent": "#0B1220",
  "--focus-ring": "#5EEAD4",
  "--warn-ink": "#E8B86D",
};

const FIXED_TOKEN_PREFIXES = ["--qr-", "--viewer-", "--scan-", "--shield-"];

test("prototype dark root keeps the shipped dark token values", () => {
  assert.equal(tokenValue(darkBlock, "color-scheme"), "dark");
  for (const [name, expected] of Object.entries(DARK_REQUIRED)) {
    assert.equal(
      tokenValue(darkBlock, name),
      normalizeValue(expected),
      `${name} changed in dark root`,
    );
  }
});

test("prototype light theme overrides carry the app light token values", () => {
  assert.equal(tokenValue(lightBlock, "color-scheme"), "light");
  for (const [name, expected] of Object.entries(LIGHT_REQUIRED)) {
    assert.equal(
      tokenValue(lightBlock, name),
      normalizeValue(expected),
      `${name} does not match the light theme mapping`,
    );
  }
  for (const name of ["--accent", "--on-accent"]) {
    assert.equal(
      tokenValue(lightBlock, name),
      tokenValue(darkBlock, name),
      `${name} must stay identical across themes`,
    );
  }
});

test("fixed QR/viewer/scanner tokens are defined only in dark root and never flip", () => {
  const fixedNames = [...darkBlock.keys()].filter((name) =>
    FIXED_TOKEN_PREFIXES.some((prefix) => name.startsWith(prefix)),
  );
  assert.ok(
    fixedNames.length >= 20,
    `only ${fixedNames.length} fixed-surface tokens found`,
  );
  for (const name of fixedNames) {
    assert.ok(
      !lightBlock.has(name),
      `${name} must not be overridden by the light theme`,
    );
  }
  assert.equal(
    tokenValue(darkBlock, "--qr-bg"),
    "#e9f4f2",
    "QR background keeps its fixed light plate",
  );
  assert.equal(
    tokenValue(darkBlock, "--qr-fg"),
    "#0b1220",
    "QR foreground keeps its fixed dark modules",
  );
  assert.equal(
    tokenValue(darkBlock, "--viewer-bg"),
    "#0b1220",
    "viewer keeps its fixed dark backdrop",
  );
  assert.doesNotMatch(
    style,
    /prefers-color-scheme/,
    "prototype must not follow the system light preference automatically",
  );
});

const FIXED_SURFACE_SELECTOR =
  /(?:^|[\s,>+~])\.(?:image-full|viewer(?:-[\w-]+)?|scan-[\w-]+|qr)(?=$|[\s,.:#>+~])/;

function isFixedSurfaceRule(selector: string): boolean {
  return FIXED_SURFACE_SELECTOR.test(selector);
}

const FIXED_SURFACE_VARIABLE_ALLOWLIST = /^--(?:qr|viewer|scan)-/;
const HARDCODED_COLOR_PATTERN = /(?:#[0-9a-f]{3,8}\b|rgba?\s*\(|hsla?\s*\()/i;

function fixedSurfaceViolations(
  rules: { selector: string; body: string }[],
): string[] {
  const violations: string[] = [];
  for (const rule of rules) {
    if (!isFixedSurfaceRule(rule.selector)) {
      continue;
    }
    if (HARDCODED_COLOR_PATTERN.test(rule.body)) {
      violations.push(`${rule.selector} still hardcodes a color`);
    }
    for (const match of rule.body.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)) {
      if (!FIXED_SURFACE_VARIABLE_ALLOWLIST.test(match[1])) {
        violations.push(`${rule.selector} uses non-fixed variable ${match[1]}`);
      }
    }
  }
  return violations;
}

test("fixed QR/viewer surfaces use only fixed variables and no hardcoded colors", () => {
  const rules = leafRules(style);
  const fixedRules = rules.filter((rule) => isFixedSurfaceRule(rule.selector));
  assert.ok(
    fixedRules.length >= 15,
    `only ${fixedRules.length} fixed-surface rules found`,
  );
  assert.deepEqual(fixedSurfaceViolations(rules), []);
});

test("fixed-surface violation check rejects semantic tokens and literals", () => {
  const violations = fixedSurfaceViolations([
    {
      selector: ".image-full .icon-btn",
      body: "color: var(--text); background: var(--surface);",
    },
    {
      selector: ".qr",
      body: "background: #ffffff;",
    },
  ]);
  assert.ok(
    violations.some((message) =>
      message.includes("non-fixed variable --text"),
    ),
    "a semantic text token must be rejected on a fixed surface",
  );
  assert.ok(
    violations.some((message) => message.includes("hardcodes a color")),
    "a literal color must be rejected on a fixed surface",
  );
});

const TOKEN_SELECTORS = new Set([":root", ':root[data-theme="light"]']);

test("prototype styles are migrated off legacy tokens with no raw colors outside token blocks", () => {
  const legacyVariable =
    /var\(--(?:navy|ice|signal(?:-dim)?|brass(?:-dim)?|muted(?:-2)?|card(?:-2)?)\)/;
  const legacyDefinition =
    /^\s*--(?:navy|ice|signal|brass|muted|muted-2|card|card-2|signal-dim|brass-dim)\s*:/m;
  assert.doesNotMatch(style, legacyVariable);
  assert.doesNotMatch(style, legacyDefinition);
  assert.doesNotMatch(
    html.slice(html.indexOf("</style>")),
    legacyVariable,
    "inline prototype HTML/JS still uses a legacy token",
  );

  const rules = leafRules(style).filter(
    (rule) => !TOKEN_SELECTORS.has(rule.selector),
  );
  assert.ok(rules.length >= 200, `only ${rules.length} prototype rules found`);
  for (const rule of rules) {
    assert.doesNotMatch(
      rule.body,
      HARDCODED_COLOR_PATTERN,
      `${rule.selector} still hardcodes a color`,
    );
  }
});

test("prototype exposes explicit theme query and sidebar toggle, defaulting to dark", () => {
  const styleIndex = html.indexOf("<style>");
  const headScript = html.slice(0, styleIndex);
  assert.match(
    headScript,
    /URLSearchParams\(location\.search\)/,
    "prototype must read ?theme= from the URL",
  );
  assert.match(
    headScript,
    /\.get\(["']theme["']\)/,
    "prototype must parse the theme query parameter",
  );
  assert.match(
    headScript,
    /dataset\.theme\s*=\s*t\s*===\s*["']light["']\s*\?\s*["']light["']\s*:\s*["']dark["']/,
    "prototype defaults to dark and only opts into light explicitly",
  );
  assert.ok(
    html.includes('id="theme-toggle"') &&
      html.includes('data-action="ctrl-theme"'),
    "sidebar must expose a theme toggle control",
  );
  assert.ok(
    html.includes('case "ctrl-theme":') &&
      html.includes("currentTheme() === \"light\" ? \"dark\" : \"light\""),
    "theme toggle must flip the active theme",
  );
  assert.ok(
    html.includes("setTheme") && html.includes("dataset.theme"),
    "theme changes must sync documentElement.dataset.theme",
  );
});
