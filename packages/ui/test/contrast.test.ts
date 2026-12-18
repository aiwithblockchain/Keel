import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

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

function normalize(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "");
}

function declarationValue(
  map: Map<string, string>,
  name: string,
): string {
  const value = map.get(name);
  assert.ok(value !== undefined, `missing token ${name}`);
  return value;
}

const darkBlock = declarations(blockAt(css, ":root {"));
const lightBlock = declarations(blockAt(css, ':root[data-theme="light"]'));
const mediaContent = blockAt(css, "@media (prefers-color-scheme: light)");
const mediaFallback = declarations(
  blockAt(mediaContent, ":root:not([data-theme])"),
);

const LEGACY_DARK_TOKENS: Record<string, string> = {
  "--navy": "#0b1220",
  "--ice": "#e9f4f2",
  "--signal": "#5eead4",
  "--brass": "#e8b86d",
  "--line": "rgba(233, 244, 242, 0.13)",
  "--line-strong": "rgba(233, 244, 242, 0.24)",
  "--muted": "rgba(233, 244, 242, 0.58)",
  "--muted-2": "rgba(233, 244, 242, 0.4)",
  "--card": "rgba(233, 244, 242, 0.055)",
  "--card-2": "rgba(233, 244, 242, 0.095)",
  "--signal-dim": "rgba(94, 234, 212, 0.14)",
  "--brass-dim": "rgba(232, 184, 109, 0.14)",
  "--conn-bg": "rgba(248, 113, 113, 0.12)",
  "--conn-bg-armed": "rgba(248, 113, 113, 0.18)",
  "--conn-border": "rgba(248, 113, 113, 0.35)",
  "--conn-text": "#f87171",
  "--danger": "#f87171",
};

const LIGHT_SEMANTIC_TOKENS: Record<string, string> = {
  "--bg": "#F4F8F7",
  "--surface": "#FFFFFF",
  "--surface-2": "#E9F1EF",
  "--text": "#0B1220",
  "--text-muted": "#52616B",
  "--text-faint": "#5F6E78",
  "--border-control": "#7A8791",
  "--accent": "#5EEAD4",
  "--accent-ink": "#0B6E66",
  "--on-accent": "#0B1220",
  "--accent-dim": "#E3F3F0",
  "--focus-ring": "#0B6E66",
  "--warn": "#E8B86D",
  "--warn-ink": "#8A5A0B",
  "--warn-dim": "#F7EBD6",
  "--danger-ink": "#B42318",
  "--danger-soft": "#B42318",
  "--danger-bg": "#FDECEA",
  "--danger-bg-armed": "#F9DAD6",
  "--danger-border": "rgba(180, 35, 24, 0.35)",
  "--scrim": "rgba(11, 18, 32, 0.32)",
  "--scrim-strong": "rgba(11, 18, 32, 0.55)",
  "--sheet-bg": "#FFFFFF",
  "--dialog-bg": "#FFFFFF",
  "--input-bg": "#FFFFFF",
  "--notice-bg": "rgba(11, 18, 32, 0.06)",
  "--doc-text": "#1F2A33",
  "--shadow": "rgba(11, 18, 32, 0.12)",
};

const FIXED_TOKENS: Record<string, string> = {
  "--qr-fg": "#0B1220",
  "--qr-bg": "#E9F4F2",
  "--viewer-bg": "rgba(4, 10, 14, 0.94)",
  "--viewer-notice-bg": "rgba(10, 22, 30, 0.94)",
  "--viewer-fg": "#e9f4f2",
  "--scan-fg": "#e9f4f2",
  "--scan-fg-muted": "rgba(233, 244, 242, 0.72)",
  "--scan-border": "rgba(233, 244, 242, 0.18)",
  "--scan-mask": "rgba(5, 8, 15, 0.55)",
  "--scan-card-bg": "rgba(5, 8, 15, 0.82)",
  "--scan-notice-bg": "rgba(5, 8, 15, 0.86)",
  "--scan-gradient": "rgba(5, 8, 15, 0.6)",
  "--scan-gradient-clear": "rgba(5, 8, 15, 0)",
  "--scan-corner-glow": "rgba(233, 244, 242, 0.7)",
  "--scan-accent": "#5eead4",
  "--scan-on-accent": "#0b1220",
};

interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string): RGBA {
  const text = value.trim();
  if (text.startsWith("#")) {
    const hex = text.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
  }
  const match = /^rgba?\(([^)]+)\)$/i.exec(text);
  assert.ok(match, `unsupported color ${value}`);
  const parts = match[1].split(",").map((part) => Number.parseFloat(part.trim()));
  assert.ok(parts.length === 3 || parts.length === 4, `bad color ${value}`);
  return {
    r: parts[0],
    g: parts[1],
    b: parts[2],
    a: parts.length === 4 ? parts[3] : 1,
  };
}

function composite(foreground: RGBA, background: RGBA): RGBA {
  if (foreground.a >= 1) {
    return foreground;
  }
  const alpha = foreground.a + background.a * (1 - foreground.a);
  if (alpha <= 0) {
    return { r: 0, g: 0, b: 0, a: 1 };
  }
  const blend = (front: number, back: number) =>
    (front * foreground.a + back * background.a * (1 - foreground.a)) / alpha;
  return {
    r: blend(foreground.r, background.r),
    g: blend(foreground.g, background.g),
    b: blend(foreground.b, background.b),
    a: alpha,
  };
}

function linear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045
    ? value / 12.92
    : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(color: RGBA): number {
  return (
    0.2126 * linear(color.r) +
    0.7152 * linear(color.g) +
    0.0722 * linear(color.b)
  );
}

function contrastRatio(foreground: RGBA, background: RGBA): number {
  const opaqueBackground = background.a < 1 ? composite(background, { r: 0, g: 0, b: 0, a: 1 }) : background;
  const opaqueForeground = composite(foreground, opaqueBackground);
  const first = luminance(opaqueForeground);
  const second = luminance(opaqueBackground);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function tokenColor(map: Map<string, string>, name: string): RGBA {
  return parseColor(declarationValue(map, name));
}

function contrastIn(
  map: Map<string, string>,
  foreground: string,
  background: string,
): number {
  return contrastRatio(tokenColor(map, foreground), tokenColor(map, background));
}

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}

test("legacy dark tokens keep their original values and dark semantics match them", () => {
  assert.equal(declarationValue(darkBlock, "color-scheme"), "dark");
  for (const [name, expected] of Object.entries(LEGACY_DARK_TOKENS)) {
    assert.equal(declarationValue(darkBlock, name), expected, `${name} changed`);
  }

  const equivalentToLegacy: readonly [string, string][] = [
    ["--bg", "--navy"],
    ["--surface", "--card"],
    ["--surface-2", "--card-2"],
    ["--text", "--ice"],
    ["--text-muted", "--muted"],
    ["--text-faint", "--muted-2"],
    ["--line", "--line"],
    ["--line-strong", "--line-strong"],
    ["--accent", "--signal"],
    ["--accent-ink", "--signal"],
    ["--on-accent", "--navy"],
    ["--accent-dim", "--signal-dim"],
    ["--focus-ring", "--signal"],
    ["--warn", "--brass"],
    ["--warn-ink", "--brass"],
    ["--warn-dim", "--brass-dim"],
    ["--danger-ink", "--danger"],
    ["--danger-bg", "--conn-bg"],
    ["--danger-bg-armed", "--conn-bg-armed"],
    ["--danger-border", "--conn-border"],
    ["--sheet-bg", "--navy"],
    ["--dialog-bg", "--navy"],
    ["--input-bg", "--card"],
  ];
  for (const [semantic, legacy] of equivalentToLegacy) {
    assert.equal(
      normalize(declarationValue(darkBlock, semantic)),
      normalize(declarationValue(darkBlock, legacy)),
      `${semantic} must equal ${legacy} in dark`,
    );
  }

  const expectedDarkSemantics: Record<string, string> = {
    "--border-control": "var(--line-strong)",
    "--danger-soft": "#f4a3a3",
    "--scrim": "rgba(11, 18, 32, 0.72)",
    "--scrim-strong": "rgba(11, 18, 32, 0.94)",
    "--notice-bg": "rgba(127, 127, 127, 0.14)",
    "--doc-text": "rgba(233, 244, 242, 0.82)",
    "--shadow": "rgba(0, 0, 0, 0.35)",
  };
  for (const [name, expected] of Object.entries(expectedDarkSemantics)) {
    assert.equal(
      normalize(declarationValue(darkBlock, name)),
      normalize(expected),
      `${name} dark value`,
    );
  }

  // Dark body text and muted copy stay at their shipped contrast.
  assert.equal(rounded(contrastIn(darkBlock, "--text", "--bg")), 16.66);
  assert.equal(rounded(contrastIn(darkBlock, "--text-muted", "--bg")), 6.13);
});

test("light tokens match the approved palette and meet WCAG AA", () => {
  assert.equal(declarationValue(lightBlock, "color-scheme"), "light");
  for (const [name, expected] of Object.entries(LIGHT_SEMANTIC_TOKENS)) {
    assert.equal(
      normalize(declarationValue(lightBlock, name)),
      normalize(expected),
      `${name} light value`,
    );
  }

  const aaPairs: readonly [string, string, number][] = [
    ["--text", "--bg", 4.5],
    ["--text", "--surface", 4.5],
    ["--text-muted", "--bg", 4.5],
    ["--text-muted", "--surface", 4.5],
    ["--text-faint", "--bg", 4.5],
    ["--text-faint", "--surface", 4.5],
    ["--text-faint", "--surface-2", 4.5],
    ["--accent-ink", "--bg", 4.5],
    ["--accent-ink", "--surface", 4.5],
    ["--accent-ink", "--accent-dim", 4.5],
    ["--on-accent", "--accent", 4.5],
    ["--on-accent", "--warn", 4.5],
    ["--warn-ink", "--bg", 4.5],
    ["--warn-ink", "--surface", 4.5],
    ["--warn-ink", "--warn-dim", 4.5],
    ["--danger-ink", "--bg", 4.5],
    ["--danger-ink", "--surface", 4.5],
    ["--danger-ink", "--danger-bg", 4.5],
    ["--danger-ink", "--danger-bg-armed", 4.5],
    ["--doc-text", "--bg", 4.5],
    ["--border-control", "--surface", 3],
    ["--focus-ring", "--surface", 3],
  ];
  for (const [foreground, background, minimum] of aaPairs) {
    const ratio = contrastIn(lightBlock, foreground, background);
    assert.ok(
      ratio >= minimum,
      `${foreground} on ${background} = ${ratio.toFixed(2)} < ${minimum}`,
    );
  }

  // Pin the §3.2 reference pairs so a palette drift is caught immediately.
  assert.equal(rounded(contrastIn(lightBlock, "--text", "--bg")), 17.49);
  assert.equal(rounded(contrastIn(lightBlock, "--text", "--surface")), 18.72);
  assert.equal(rounded(contrastIn(lightBlock, "--text-muted", "--bg")), 5.98);
  assert.equal(rounded(contrastIn(lightBlock, "--text-muted", "--surface")), 6.4);
  assert.equal(rounded(contrastIn(lightBlock, "--text-faint", "--bg")), 4.92);
  assert.equal(rounded(contrastIn(lightBlock, "--text-faint", "--surface")), 5.27);
  assert.equal(rounded(contrastIn(lightBlock, "--text-faint", "--surface-2")), 4.59);
  assert.equal(rounded(contrastIn(lightBlock, "--accent-ink", "--bg")), 5.71);
  assert.equal(rounded(contrastIn(lightBlock, "--accent-ink", "--surface")), 6.11);
  assert.equal(rounded(contrastIn(lightBlock, "--accent-ink", "--accent-dim")), 5.34);
  assert.equal(rounded(contrastIn(lightBlock, "--on-accent", "--accent")), 12.66);
  assert.equal(rounded(contrastIn(lightBlock, "--on-accent", "--warn")), 10.26);
  assert.equal(rounded(contrastIn(lightBlock, "--warn-ink", "--bg")), 5.53);
  assert.equal(rounded(contrastIn(lightBlock, "--warn-ink", "--surface")), 5.92);
  assert.equal(rounded(contrastIn(lightBlock, "--warn-ink", "--warn-dim")), 5.02);
  assert.equal(rounded(contrastIn(lightBlock, "--danger-ink", "--bg")), 6.14);
  assert.equal(rounded(contrastIn(lightBlock, "--danger-ink", "--surface")), 6.57);
  assert.equal(rounded(contrastIn(lightBlock, "--danger-ink", "--danger-bg")), 5.75);
  assert.equal(
    rounded(contrastIn(lightBlock, "--danger-ink", "--danger-bg-armed")),
    5.02,
  );
  assert.ok(contrastIn(lightBlock, "--doc-text", "--bg") >= 12);
  assert.equal(
    rounded(contrastIn(lightBlock, "--border-control", "--surface")),
    3.68,
  );
  assert.equal(rounded(contrastIn(lightBlock, "--focus-ring", "--surface")), 6.11);
});

test("the pre-script media fallback carries the exact same light semantic tokens", () => {
  assert.ok(
    !mediaFallback.has("color-scheme"),
    "the media fallback must not switch UA controls/scrollbars to light",
  );
  assert.equal(declarationValue(lightBlock, "color-scheme"), "light");
  assert.deepEqual(
    [...mediaFallback.keys()].sort(),
    [...lightBlock.keys()].filter((name) => name !== "color-scheme").sort(),
    "both light blocks must define the same semantic properties",
  );
  for (const [name, value] of mediaFallback) {
    assert.equal(
      normalize(declarationValue(lightBlock, name)),
      normalize(value),
      `${name} differs between data-theme light and the media fallback`,
    );
  }
});

test("phase A light blocks do not override legacy line or danger tokens", () => {
  for (const name of ["--line", "--line-strong", "--danger"]) {
    assert.ok(!lightBlock.has(name), `${name} must stay dark in phase A`);
    assert.ok(
      !mediaFallback.has(name),
      `${name} must stay dark in the media fallback`,
    );
    assert.equal(
      normalize(declarationValue(darkBlock, name)),
      normalize(LEGACY_DARK_TOKENS[name]),
      `${name} keeps its original dark root value`,
    );
  }
});

test("fixed QR, scanner and viewer tokens stay defined in dark and never flip", () => {
  for (const [name, expected] of Object.entries(FIXED_TOKENS)) {
    assert.equal(
      normalize(declarationValue(darkBlock, name)),
      normalize(expected),
      `${name} fixed value`,
    );
    assert.ok(!lightBlock.has(name), `${name} must not be overridden in light`);
    assert.ok(
      !mediaFallback.has(name),
      `${name} must not be overridden in the media fallback`,
    );
  }

  // The viewer notice keeps its dark text token even when the light media
  // fallback changes --text on system-light devices with the switch off.
  const noticeRule = /\.viewer-notice\s*\{[^}]*\}/.exec(css)?.[0];
  assert.ok(noticeRule, "missing .viewer-notice rule");
  assert.match(noticeRule, /color:\s*var\(--viewer-fg\);/);
  assert.doesNotMatch(noticeRule, /var\(--text\)/);
});
