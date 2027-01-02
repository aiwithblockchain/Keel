import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const membershipCss = readFileSync(
  new URL("../src/membership.css", import.meta.url),
  "utf8",
);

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
  blockAt(mediaContent, ':root[data-appearance="on"]:not([data-theme])'),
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
  "--bg": "#FFFFFF",
  "--bar-bg": "#FFFFFF",
  "--surface": "#FFFFFF",
  "--surface-2": "#E9F1EF",
  "--text": "#0B1220",
  "--text-muted": "#52616B",
  "--text-faint": "#5F6E78",
  "--border-control": "#7A8791",
  "--control-border": "var(--border-control)",
  "--accent": "#5EEAD4",
  "--accent-ink": "#0B6E66",
  "--on-accent": "#0B1220",
  "--accent-dim": "#E3F3F0",
  "--msg-them-bg": "#EDEEEF",
  "--msg-me-bg": "#54EFD1",
  "--confirm-option-bg": "#F5F5F6",
  "--confirm-option-selected-bg": "#54EFD1",
  "--accent-border": "rgba(11, 110, 102, 0.35)",
  "--accent-border-strong": "rgba(11, 110, 102, 0.5)",
  "--focus-ring": "#0B6E66",
  "--warn": "#E8B86D",
  "--warn-ink": "#8A5A0B",
  "--warn-dim": "#F7EBD6",
  "--warning": "#F24554",
  "--warning-ink": "#F24554",
  "--warning-dim": "#FDE5E7",
  "--warning-dim-armed": "#FBD3D7",
  "--warning-border": "rgba(242, 69, 84, 0.35)",
  "--danger-ink": "#B42318",
  "--danger-soft": "#B42318",
  "--danger-bg": "#FDECEA",
  "--danger-bg-armed": "#F9DAD6",
  "--danger-bg-soft": "#FDECEA",
  "--danger-border": "rgba(180, 35, 24, 0.35)",
  "--danger-border-soft": "rgba(180, 35, 24, 0.35)",
  "--danger-border-strong": "rgba(180, 35, 24, 0.5)",
  "--danger-alert-bg": "rgba(235, 46, 72, 0.1)",
  "--danger-alert-ink": "#EB2E48",
  "--track-bg": "rgba(11, 18, 32, 0.12)",
  "--scrim": "rgba(11, 18, 32, 0.32)",
  "--scrim-dialog": "rgba(11, 18, 32, 0.32)",
  "--scrim-strong": "rgba(11, 18, 32, 0.55)",
  "--sheet-bg": "#FFFFFF",
  "--dialog-bg": "#FFFFFF",
  "--media-sheet-bg": "#EDEDED",
  "--media-cancel-bg": "#E1E1E1",
  "--input-bg": "#EDEEEF",
  "--input-bg-strong": "#EDEEEF",
  "--notice-bg": "rgba(11, 18, 32, 0.06)",
  "--doc-text": "#1F2A33",
  "--text-body": "#1F2A33",
  "--convo-separator": "#F1F1F2",
  "--shadow": "rgba(11, 18, 32, 0.12)",
};

const FIXED_TOKENS: Record<string, string> = {
  "--qr-fg": "#0B1220",
  "--qr-bg": "#E9F4F2",
  "--viewer-bg": "rgba(4, 10, 14, 0.94)",
  "--viewer-notice-bg": "rgba(10, 22, 30, 0.94)",
  "--viewer-fg": "#e9f4f2",
  "--viewer-muted": "rgba(233, 244, 242, 0.58)",
  "--viewer-surface": "rgba(233, 244, 242, 0.055)",
  "--viewer-surface-hover": "rgba(233, 244, 242, 0.095)",
  "--viewer-border": "rgba(233, 244, 242, 0.13)",
  "--viewer-border-hover": "rgba(233, 244, 242, 0.58)",
  "--viewer-border-strong": "rgba(233, 244, 242, 0.24)",
  "--viewer-accent": "#5eead4",
  "--scan-fg": "#e9f4f2",
  "--scan-fg-muted": "rgba(233, 244, 242, 0.72)",
  "--scan-fg-subtle": "rgba(233, 244, 242, 0.58)",
  "--scan-border": "rgba(233, 244, 242, 0.18)",
  "--scan-border-hover": "rgba(233, 244, 242, 0.58)",
  "--scan-surface-hover": "rgba(233, 244, 242, 0.095)",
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
    ["--input-bg-strong", "--card-2"],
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
    "--control-border": "var(--line)",
    "--convo-separator": "var(--line)",
    "--msg-me-bg": "#54EFD1",
    "--confirm-option-bg": "var(--surface)",
    "--confirm-option-selected-bg": "#54EFD1",
    "--accent-border": "rgba(94, 234, 212, 0.28)",
    "--accent-border-strong": "rgba(94, 234, 212, 0.42)",
    "--danger-soft": "#f4a3a3",
    "--danger-bg-soft": "rgba(248, 113, 113, 0.1)",
    "--danger-border-soft": "rgba(244, 163, 163, 0.45)",
    "--danger-border-strong": "rgba(248, 113, 113, 0.5)",
    "--danger-alert-bg": "rgba(235, 46, 72, 0.1)",
    "--danger-alert-ink": "#EB2E48",
    "--warning": "#F24554",
    "--warning-ink": "#F24554",
    "--warning-dim": "rgba(242, 69, 84, 0.14)",
    "--warning-dim-armed": "rgba(242, 69, 84, 0.18)",
    "--warning-border": "rgba(242, 69, 84, 0.35)",
    "--track-bg": "rgba(233, 244, 242, 0.12)",
    "--scrim": "rgba(11, 18, 32, 0.72)",
    "--scrim-dialog": "rgba(11, 18, 32, 0.76)",
    "--scrim-strong": "rgba(11, 18, 32, 0.94)",
    "--notice-bg": "rgba(127, 127, 127, 0.14)",
    "--doc-text": "rgba(233, 244, 242, 0.82)",
    "--text-body": "rgba(233, 244, 242, 0.84)",
    "--shadow": "rgba(0, 0, 0, 0.35)",
    "--media-sheet-bg": "#1C1C1E",
    "--media-cancel-bg": "#2C2C2E",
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
  assert.equal(rounded(contrastIn(darkBlock, "--on-accent", "--msg-me-bg")), 13.06);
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
    ["--text", "--surface-2", 4.5],
    ["--text-muted", "--bg", 4.5],
    ["--text-muted", "--surface", 4.5],
    ["--text-muted", "--surface-2", 4.5],
    ["--text-faint", "--bg", 4.5],
    ["--text-faint", "--surface", 4.5],
    ["--text-faint", "--surface-2", 4.5],
    ["--accent-ink", "--bg", 4.5],
    ["--accent-ink", "--surface", 4.5],
    ["--accent-ink", "--surface-2", 4.5],
    ["--accent-ink", "--accent-dim", 4.5],
    ["--text", "--msg-them-bg", 4.5],
    ["--text-muted", "--msg-them-bg", 4.5],
    ["--text", "--msg-me-bg", 4.5],
    ["--text", "--confirm-option-bg", 4.5],
    ["--on-accent", "--confirm-option-selected-bg", 4.5],
    ["--on-accent", "--msg-me-bg", 4.5],
    ["--on-accent", "--accent", 4.5],
    ["--on-accent", "--warn", 4.5],
    ["--warn-ink", "--bg", 4.5],
    ["--warn-ink", "--surface", 4.5],
    ["--warn-ink", "--warn-dim", 4.5],
    ["--danger-ink", "--bg", 4.5],
    ["--danger-ink", "--surface", 4.5],
    ["--danger-ink", "--danger-bg", 4.5],
    ["--danger-ink", "--danger-bg-armed", 4.5],
    ["--danger-ink", "--surface-2", 4.5],
    ["--danger-soft", "--surface", 4.5],
    ["--text", "--dialog-bg", 4.5],
    ["--text-muted", "--sheet-bg", 4.5],
    ["--text", "--media-sheet-bg", 4.5],
    ["--text", "--media-cancel-bg", 4.5],
    ["--text", "--warn-dim", 4.5],
    ["--text-muted", "--warn-dim", 4.5],
    ["--text-body", "--bg", 4.5],
    ["--text-body", "--surface", 4.5],
    ["--text-body", "--warn-dim", 4.5],
    ["--text", "--input-bg", 4.5],
    ["--text-muted", "--input-bg", 4.5],
    ["--text-faint", "--input-bg", 4.5],
    ["--accent-ink", "--input-bg", 4.5],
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
  assert.equal(rounded(contrastIn(lightBlock, "--text", "--bg")), 18.72);
  assert.equal(rounded(contrastIn(lightBlock, "--text", "--surface")), 18.72);
  assert.equal(rounded(contrastIn(lightBlock, "--text-muted", "--bg")), 6.4);
  assert.equal(rounded(contrastIn(lightBlock, "--text-muted", "--surface")), 6.4);
  assert.equal(rounded(contrastIn(lightBlock, "--text-faint", "--bg")), 5.27);
  assert.equal(rounded(contrastIn(lightBlock, "--text-faint", "--surface")), 5.27);
  assert.equal(rounded(contrastIn(lightBlock, "--text-faint", "--surface-2")), 4.59);
  assert.equal(rounded(contrastIn(lightBlock, "--accent-ink", "--bg")), 6.11);
  assert.equal(rounded(contrastIn(lightBlock, "--accent-ink", "--surface")), 6.11);
  assert.equal(rounded(contrastIn(lightBlock, "--accent-ink", "--accent-dim")), 5.34);
  assert.equal(rounded(contrastIn(lightBlock, "--on-accent", "--accent")), 12.66);
  assert.equal(rounded(contrastIn(lightBlock, "--on-accent", "--warn")), 10.26);
  assert.equal(rounded(contrastIn(lightBlock, "--warn-ink", "--bg")), 5.92);
  assert.equal(rounded(contrastIn(lightBlock, "--warn-ink", "--surface")), 5.92);
  assert.equal(rounded(contrastIn(lightBlock, "--warn-ink", "--warn-dim")), 5.02);
  assert.equal(rounded(contrastIn(lightBlock, "--danger-ink", "--bg")), 6.57);
  assert.equal(rounded(contrastIn(lightBlock, "--danger-ink", "--surface")), 6.57);
  assert.equal(rounded(contrastIn(lightBlock, "--danger-ink", "--danger-bg")), 5.75);
  assert.equal(
    rounded(contrastIn(lightBlock, "--danger-ink", "--danger-bg-armed")),
    5.02,
  );
  assert.ok(contrastIn(lightBlock, "--doc-text", "--bg") >= 12);
  assert.ok(contrastIn(lightBlock, "--text-body", "--bg") >= 12);
  assert.ok(contrastIn(lightBlock, "--text-body", "--surface") >= 12);
  assert.equal(
    rounded(contrastIn(lightBlock, "--border-control", "--surface")),
    3.68,
  );
  assert.equal(rounded(contrastIn(lightBlock, "--focus-ring", "--surface")), 6.11);
});

test("danger alert tokens keep their approved palette as a documented AA exception", () => {
  // 2026-12-28 user decision: keep #EB2E48 text on 10% #EB2E48 background even
  // though it is below WCAG AA 4.5:1 (style guide §8.3). Pin the composited
  // ratios so any palette drift surfaces instead of silently slipping past aaPairs.
  for (const [map, expected] of [
    [darkBlock, 4.19],
    [lightBlock, 3.62],
  ] as const) {
    const ink = tokenColor(map, "--danger-alert-ink");
    const alertBackground = composite(
      tokenColor(map, "--danger-alert-bg"),
      tokenColor(map, "--bg"),
    );
    assert.equal(rounded(contrastRatio(ink, alertBackground)), expected);
  }
});

test("warning tokens keep #F24554 as a documented light-theme AA exception", () => {
  // 2026-12-31 user decision: warning color is #F24554 (separate from Brass
  // membership tokens). Dark passes AA; light ink on white (3.65:1), on the
  // 14% tint (#FDE5E7, 3.05:1) and on the armed tint (#FBD3D7, 2.68:1) is
  // below 4.5:1, kept as specified and pinned here instead of joining aaPairs.
  assert.equal(rounded(contrastIn(darkBlock, "--warning-ink", "--bg")), 5.13);
  assert.equal(rounded(contrastIn(darkBlock, "--warning-ink", "--warning-dim")), 5.16);
  assert.equal(rounded(contrastIn(darkBlock, "--warning-ink", "--warning-dim-armed")), 4.93);
  assert.equal(rounded(contrastIn(darkBlock, "--on-accent", "--warning")), 5.13);
  assert.equal(rounded(contrastIn(lightBlock, "--on-accent", "--warning")), 5.13);
  assert.equal(rounded(contrastIn(lightBlock, "--warning-ink", "--bg")), 3.65);
  assert.equal(rounded(contrastIn(lightBlock, "--warning-ink", "--warning-dim")), 3.05);
  assert.equal(rounded(contrastIn(lightBlock, "--warning-ink", "--warning-dim-armed")), 2.68);
});

test("the pre-script media fallback carries the exact same light semantic tokens", () => {
  assert.match(
    mediaContent,
    /:root\[data-appearance="on"\]:not\(\[data-theme\]\)/,
    "the media fallback must stay gated behind the enabled appearance attribute",
  );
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

test("phase B light blocks override legacy line and danger tokens", () => {
  const expectedLight: Record<string, string> = {
    "--line": "rgba(11, 18, 32, 0.12)",
    "--line-strong": "rgba(11, 18, 32, 0.24)",
    "--danger": "#B42318",
  };
  for (const [name, value] of Object.entries(expectedLight)) {
    assert.equal(
      normalize(declarationValue(lightBlock, name)),
      normalize(value),
      `${name} light value`,
    );
    assert.equal(
      normalize(declarationValue(mediaFallback, name)),
      normalize(value),
      `${name} media fallback value`,
    );
    assert.equal(
      normalize(declarationValue(darkBlock, name)),
      normalize(LEGACY_DARK_TOKENS[name]),
      `${name} keeps its original dark root value`,
    );
  }
  assert.equal(
    normalize(declarationValue(lightBlock, "--danger")),
    normalize(declarationValue(lightBlock, "--danger-ink")),
    "--danger shares the light danger ink",
  );
  assert.equal(
    normalize(declarationValue(lightBlock, "--control-border")),
    normalize("var(--border-control)"),
    "--control-border uses the light control border",
  );
});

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

const FIXED_SURFACE_MARKERS = [".viewer", ".scan-", ".qr-frame"];

const TOKEN_DEFINITION_SELECTORS = new Set([
  ":root",
  ':root[data-theme="light"]',
  ':root[data-appearance="on"]:not([data-theme])',
]);

function isFixedSurfaceRule(selector: string): boolean {
  return FIXED_SURFACE_MARKERS.some((marker) => selector.includes(marker));
}

function isThemeableRuleSelector(selector: string): boolean {
  if (selector.length === 0) {
    return false;
  }
  // Keyframe steps, exact token definition blocks and the fixed dark surfaces
  // never carry themeable core colors. Component overrides scoped with
  // :root[data-theme="light"] stay in the scan.
  if (/^(?:from|to|\d+%)$/.test(selector)) {
    return false;
  }
  if (TOKEN_DEFINITION_SELECTORS.has(selector)) {
    return false;
  }
  if (isFixedSurfaceRule(selector)) {
    return false;
  }
  return true;
}

test("all non-fixed rules in styles.css and membership.css use semantic tokens and contain no hardcoded colors", () => {
  const rules = [...leafRules(css), ...leafRules(membershipCss)];
  const themeableRules = rules.filter((rule) =>
    isThemeableRuleSelector(rule.selector),
  );
  assert.ok(
    themeableRules.length >= 250,
    `only ${themeableRules.length} themeable rules found`,
  );
  const legacyPattern =
    /var\(--(?:signal(?:-dim)?|navy|ice|muted(?:-2)?|card(?:-2)?|brass(?:-dim)?|conn-[a-z-]+)\)/;
  const hardcodedPattern = /(?:#[0-9a-f]{3,8}\b|rgba?\()/i;
  for (const rule of themeableRules) {
    assert.doesNotMatch(
      rule.body,
      legacyPattern,
      `${rule.selector} still uses a legacy token`,
    );
    assert.doesNotMatch(
      rule.body,
      hardcodedPattern,
      `${rule.selector} still hardcodes a color`,
    );
  }
  for (const selector of [
    "body",
    ".msg.me",
    ".composer-pill",
    ".tabbar",
    ".dock-option",
    ".connection-banner",
    ".new-messages",
    ".rec-panel",
    ".new-chat-self",
    ".my-info-card",
    ".my-info-address",
    ".new-chat-menu .dock-option",
    // Quoted image thumbnail surfaces.
    ".msg-quote-body",
    ".msg-quote-thumb",
    ".msg-quote-thumb.placeholder",
    ".msg-quote-thumb:focus-visible",
    ".msg.me .msg-quote-thumb",
    ".msg.me .msg-quote-thumb:focus-visible",
    ".composer-reply-thumb",
    ".composer-reply-thumb.placeholder",
    ".composer-reply-thumb:focus-visible",
    ':root[data-theme="light"] .composer-reply-thumb',
    // Phase B1b surfaces.
    ".brand-mark",
    ".ob-actions",
    ".settings-head",
    ".settings-card",
    ".switch",
    ".storage-clear",
    ".lock-block",
    ".lock-block-card",
    ".demo-notice",
    ".profile-input",
    ".avatar-tab",
    ".export-screen",
    ".export-screen.revealed",
    ".export-warning",
    ".qr-address",
    // Membership surfaces (membership.css).
    ".membership-card",
    ".membership-title",
    ".membership-status",
    ".membership-status-text",
    ".membership-benefit",
    ".membership-section-title",
    ".membership-checking",
    ".membership-notice",
    ".plan-card",
    ".plan-card.selected",
    ".plan-name",
    ".membership-price",
    ".membership-account-card",
    ".membership-change-card",
    ".membership-footnote",
    ".membership-disclosure-toggle",
    ".membership-link",
    ".membership-voice-draft",
    // 0.3.83 membership plan-switch button.
    ".secondary.membership-switch-btn",
    ".membership-switch-icon",
    ".membership-switch-label",
    ".membership-switch-terms",
    ".secondary.membership-switch-btn:hover:not(:disabled)",
    ".membership-page .membership-switch-btn:disabled",
    // Light-only component overrides (semantic tokens only).
    ':root[data-theme="light"] .tab[aria-selected="true"]',
  ]) {
    assert.ok(
      themeableRules.some((rule) => rule.selector === selector),
      `expected migrated themeable rule ${selector}`,
    );
  }
});

test("quote thumbnail placeholder tokens keep AA contrast on every surface", () => {
  const darkInboundTile = composite(
    tokenColor(darkBlock, "--surface-2"),
    composite(
      tokenColor(darkBlock, "--surface-2"),
      tokenColor(darkBlock, "--bg"),
    ),
  );
  assert.ok(
    contrastRatio(tokenColor(darkBlock, "--text-muted"), darkInboundTile) >=
      4.5,
  );
  const lightInboundTile = composite(
    tokenColor(lightBlock, "--surface-2"),
    tokenColor(lightBlock, "--msg-them-bg"),
  );
  assert.ok(
    contrastRatio(tokenColor(lightBlock, "--text-muted"), lightInboundTile) >=
      4.5,
  );
  for (const map of [darkBlock, lightBlock]) {
    const tile = composite(
      { ...tokenColor(map, "--on-accent"), a: 0.1 },
      tokenColor(map, "--msg-me-bg"),
    );
    const icon = composite(
      { ...tokenColor(map, "--on-accent"), a: 0.72 },
      tile,
    );
    assert.ok(contrastRatio(icon, tile) >= 4.5);
    assert.ok(contrastIn(map, "--on-accent", "--msg-me-bg") >= 4.5);
  }
  const darkReplyBar = composite(
    tokenColor(darkBlock, "--surface"),
    tokenColor(darkBlock, "--bg"),
  );
  const darkReplyTile = composite(
    tokenColor(darkBlock, "--surface-2"),
    darkReplyBar,
  );
  assert.ok(
    contrastRatio(tokenColor(darkBlock, "--text-muted"), darkReplyTile) >= 4.5,
  );
  assert.ok(
    contrastRatio(
      tokenColor(lightBlock, "--text-muted"),
      tokenColor(lightBlock, "--surface"),
    ) >= 4.5,
  );
});

test("fixed dark surfaces use fixed tokens after phase B2a", () => {
  const findRule = (selector: string): string => {
    const rule = leafRules(css).find((entry) => entry.selector === selector);
    assert.ok(rule, `missing ${selector}`);
    return rule.body;
  };
  const expectations: Array<[string, RegExp]> = [
    [".qr-frame", /background:\s*var\(--qr-bg\)/],
    [".viewer", /background:\s*var\(--viewer-bg\)/],
    [".viewer-title", /color:\s*var\(--viewer-fg\)/],
    [".viewer-count", /color:\s*var\(--viewer-muted\)/],
    [".viewer-notice", /background:\s*var\(--viewer-notice-bg\)/],
    [".viewer-notice", /color:\s*var\(--viewer-fg\)/],
    [".viewer-meta", /color:\s*var\(--viewer-muted\)/],
    [".viewer .hint", /color:\s*var\(--viewer-muted\)/],
    [".viewer .icon-btn", /background:\s*var\(--viewer-surface\)/],
    [".viewer .icon-btn", /border-color:\s*var\(--viewer-border\)/],
    [".viewer .icon-btn", /color:\s*var\(--viewer-fg\)/],
    [".viewer .icon-btn:hover", /border-color:\s*var\(--viewer-border-hover\)/],
    [".viewer .icon-btn:hover", /background:\s*var\(--viewer-surface-hover\)/],
    [".viewer-notice .secondary", /border-color:\s*var\(--viewer-border-strong\)/],
    [".viewer-notice .secondary", /color:\s*var\(--viewer-fg\)/],
    [".viewer button:focus-visible", /outline-color:\s*var\(--viewer-accent\)/],
    [".viewer-hint", /color:\s*var\(--viewer-muted\)/],
    [".viewer-note", /color:\s*var\(--viewer-muted\)/],
    [".scan-screen", /color:\s*var\(--scan-fg\)/],
    [".scan-screen", /background:\s*transparent/],
    [
      ".scan-screen::before",
      /linear-gradient\(var\(--scan-gradient\), var\(--scan-gradient-clear\)\)/,
    ],
    [
      ".scan-screen::after",
      /linear-gradient\(var\(--scan-gradient-clear\), var\(--scan-gradient\)\)/,
    ],
    [".scan-close", /background:\s*var\(--scan-mask\)/],
    [".scan-close", /border:\s*1px solid var\(--scan-border\)/],
    [".scan-close", /color:\s*var\(--scan-fg\)/],
    [".scan-screen .scan-close:hover", /border-color:\s*var\(--scan-border-hover\)/],
    [".scan-screen .scan-close:hover", /background:\s*var\(--scan-surface-hover\)/],
    [".scan-frame", /border:\s*1px solid var\(--scan-border\)/],
    [".scan-frame", /box-shadow:\s*0 0 0 100vmax var\(--scan-mask\)/],
    [".scan-corner", /border:\s*2px solid var\(--scan-accent\)/],
    [".scan-corner", /drop-shadow\(0 0 1px var\(--scan-corner-glow\)\)/],
    [".scan-hint", /color:\s*var\(--scan-fg-muted\)/],
    [".scan-hint", /text-shadow:\s*0 0 8px var\(--scan-gradient\)/],
    [".scan-notice", /background:\s*var\(--scan-notice-bg\)/],
    [".scan-notice", /color:\s*var\(--scan-fg\)/],
    [".scan-card", /border:\s*1px solid var\(--scan-border\)/],
    [".scan-card", /background:\s*var\(--scan-card-bg\)/],
    [".scan-card p", /color:\s*var\(--scan-fg-muted\)/],
    [".scan-card .ghost", /color:\s*var\(--scan-fg-subtle\)/],
    [".scan-screen button:focus-visible", /outline-color:\s*var\(--scan-accent\)/],
    [".scan-torch", /background:\s*var\(--scan-mask\)/],
    [".scan-torch", /border:\s*1px solid var\(--scan-border\)/],
    [".scan-torch", /color:\s*var\(--scan-fg\)/],
    ['.scan-torch[aria-pressed="true"]', /background:\s*var\(--scan-accent\)/],
    ['.scan-torch[aria-pressed="true"]', /border-color:\s*var\(--scan-accent\)/],
    ['.scan-torch[aria-pressed="true"]', /color:\s*var\(--scan-on-accent\)/],
    [".scan-manual", /color:\s*var\(--scan-fg\)/],
  ];
  for (const [selector, pattern] of expectations) {
    assert.match(findRule(selector), pattern, `${selector} mapping`);
  }
  for (const selector of [
    ".viewer .icon-btn",
    ".viewer-notice .secondary",
    ".viewer .hint",
    ".viewer-count",
    ".viewer-meta",
    ".viewer-hint",
    ".viewer-note",
    ".scan-card .ghost",
  ]) {
    assert.doesNotMatch(
      findRule(selector),
      /var\(--text|var\(--muted|rgba\(/,
      `${selector} must stay on fixed tokens`,
    );
  }
});

const FIXED_SURFACE_VARIABLE_ALLOWLIST = /^--(?:qr|viewer|scan|keel)-/;
const FIXED_SURFACE_LEGACY_PATTERN =
  /var\(--(?:navy|ice|signal(?:-dim)?|muted(?:-2)?|card(?:-2)?|brass(?:-dim)?|conn-[a-z-]+|line(?:-strong)?|danger)\)/;
const HARDCODED_COLOR_PATTERN = /(?:#[0-9a-f]{3,8}\b|rgba?\s*\(|hsla?\s*\()/i;

function fixedSurfaceViolations(
  rules: { selector: string; body: string }[],
): string[] {
  const violations: string[] = [];
  for (const rule of rules) {
    if (!isFixedSurfaceRule(rule.selector)) {
      continue;
    }
    if (FIXED_SURFACE_LEGACY_PATTERN.test(rule.body)) {
      violations.push(`${rule.selector} still uses a legacy token`);
    }
    if (HARDCODED_COLOR_PATTERN.test(rule.body)) {
      violations.push(`${rule.selector} still hardcodes a color`);
    }
    for (const match of rule.body.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)) {
      if (!FIXED_SURFACE_VARIABLE_ALLOWLIST.test(match[1])) {
        violations.push(
          `${rule.selector} uses non-fixed variable ${match[1]}`,
        );
      }
    }
  }
  return violations;
}

test("fixed surfaces use only fixed or layout variables and no hardcoded colors", () => {
  const rules = [...leafRules(css), ...leafRules(membershipCss)];
  const fixedRules = rules.filter((rule) =>
    isFixedSurfaceRule(rule.selector),
  );
  assert.ok(
    fixedRules.length >= 20,
    `only ${fixedRules.length} fixed-surface rules found`,
  );
  assert.deepEqual(fixedSurfaceViolations(rules), []);
});

test("fixed-surface variable allowlist rejects semantic tokens", () => {
  const violations = fixedSurfaceViolations([
    {
      selector: ".viewer",
      body: "color: var(--text); background: var(--surface);",
    },
  ]);
  assert.ok(
    violations.some((message) =>
      message.includes("non-fixed variable --text"),
    ),
    "a semantic text token must be rejected on a fixed surface",
  );
  assert.ok(
    violations.some((message) =>
      message.includes("non-fixed variable --surface"),
    ),
    "a semantic surface token must be rejected on a fixed surface",
  );
  assert.deepEqual(
    fixedSurfaceViolations([
      {
        selector: ".viewer",
        body: "color: var(--viewer-fg); padding: calc(1px + var(--keel-safe-bottom, 0px));",
      },
    ]),
    [],
    "fixed tokens and layout variables remain allowed",
  );
});

test("export intro follows the shared dialog surface after core migration", () => {
  const rule = leafRules(css).find((entry) => entry.selector === ".export-intro");
  assert.ok(rule, "missing .export-intro");
  assert.match(rule.body, /color:\s*var\(--text-muted\)/);
  assert.doesNotMatch(rule.body, /var\(--muted\)/);
  const dialog = leafRules(css).find((entry) => entry.selector === ".dialog");
  assert.ok(dialog, "missing .dialog");
  assert.match(dialog.body, /background:\s*var\(--dialog-bg\)/);
});

test("light-only selected tab cue leaves dark values unchanged", () => {
  const lightTab = leafRules(css).find(
    (entry) =>
      entry.selector === ':root[data-theme="light"] .tab[aria-selected="true"]',
  );
  assert.ok(lightTab, "missing light-only selected tab override");
  assert.match(lightTab.body, /font-weight:\s*600/);
});

test("phase B1b surfaces keep their semantic mappings and fixed QR graphic", () => {
  const findRule = (selector: string): string => {
    const rule = leafRules(css).find((entry) => entry.selector === selector);
    assert.ok(rule, `missing ${selector}`);
    return rule.body;
  };
  const expectations: Array<[string, RegExp]> = [
    [".progress i", /background:\s*var\(--accent-ink\)/],
    [".ob-actions", /background:\s*var\(--bg\)/],
    [".choice.selected", /border-color:\s*var\(--accent-ink\)/],
    [".choice.selected", /background:\s*var\(--accent-dim\)/],
    [".consent.on .box", /background:\s*var\(--accent\)/],
    [".consent .box", /border:\s*1px solid var\(--border-control\)/],
    [".consent .box", /color:\s*var\(--on-accent\)/],
    [".identity-addr", /background:\s*var\(--bg\)/],
    [".identity-addr", /color:\s*var\(--text\)/],
    [".settings-head", /background:\s*var\(--bar-bg\)/],
    [".switch", /border:\s*1px solid var\(--border-control\)/],
    [".switch.on", /background:\s*var\(--accent\)/],
    [".switch-knob", /background:\s*var\(--text\)/],
    [".switch.on .switch-knob", /background:\s*var\(--on-accent\)/],
    [".storage-clear", /color:\s*var\(--danger-soft\)/],
    [".storage-clear", /border-color:\s*var\(--danger-border-soft\)/],
    [".lock-block", /background:\s*var\(--scrim-strong\)/],
    [".lock-block-card", /background:\s*var\(--dialog-bg\)/],
    [".profile-input", /border:\s*0;/],
    [".profile-input", /border-radius:\s*6px;/],
    [".profile-input", /background:\s*var\(--input-bg-strong\)/],
    [".profile-input:focus", /box-shadow:\s*0 0 0 1px var\(--focus-ring\) inset;/],
    [".avatar-cell:focus-within", /border-color:\s*var\(--focus-ring\)/],
    [".export-screen", /background:\s*var\(--scrim-dialog\)/],
    [".export-screen.revealed", /background:\s*var\(--bg\)/],
    [".export-warning", /background:\s*var\(--danger-bg\)/],
    [".export-warning", /border-bottom:\s*1px solid var\(--danger-border\)/],
    [".export-warning", /color:\s*var\(--danger-ink\)/],
  ];
  for (const [selector, pattern] of expectations) {
    assert.match(findRule(selector), pattern, `${selector} mapping`);
  }
  // .qr-address sits inside a .dialog as a <p>, so .dialog p's color wins the
  // cascade; the address rule must not keep a dead color declaration. The QR
  // frame and SVG now use fixed tokens (phase B2a).
  assert.doesNotMatch(
    findRule(".qr-address"),
    /(?:^|[;\s])color\s*:/,
    ".qr-address must not declare a shadowed color",
  );
  assert.match(
    findRule(".dialog p"),
    /color:\s*var\(--text-muted\)/,
    "dialog paragraphs provide the address copy color in both themes",
  );
  const qrSource = readFileSync(
    new URL("../src/AddressQr.tsx", import.meta.url),
    "utf8",
  );
  assert.match(qrSource, /fill="var\(--qr-fg\)"/);
});

test("membership styles use semantic tokens and keep light contrast", () => {
  const rules = leafRules(membershipCss);
  const findRule = (selector: string): string => {
    const rule = rules.find((entry) => entry.selector === selector);
    assert.ok(rule, `missing ${selector}`);
    return rule.body;
  };
  const expectations: Array<[string, RegExp]> = [
    [".membership-card", /border:\s*1px solid var\(--line\)/],
    [".membership-card", /background:\s*var\(--surface\)/],
    [".membership-status", /border:\s*1px solid var\(--line\)/],
    [".membership-status", /background:\s*var\(--surface-2\)/],
    [".membership-status-text", /color:\s*var\(--text-body\)/],
    [".membership-status-sub", /color:\s*var\(--text-muted\)/],
    [".membership-badge", /color:\s*var\(--text-muted\)/],
    [".membership-badge.plus", /border-color:\s*var\(--accent-border-strong\)/],
    [".membership-badge.plus", /background:\s*var\(--surface\)/],
    [".membership-badge.plus", /color:\s*var\(--accent-ink\)/],
    [".membership-title", /color:\s*var\(--text\)/],
    [".membership-title", /font-size:\s*20px/],
    [".membership-section-title", /color:\s*var\(--text\)/],
    [".membership-section-title", /font-size:\s*20px/],
    [".membership-section-title", /font-weight:\s*700/],
    [".membership-benefit", /color:\s*var\(--text-body\)/],
    [".membership-checking", /color:\s*var\(--text-muted\)/],
    [".membership-manage-plan", /color:\s*var\(--text\)/],
    [".membership-notice", /border:\s*1px solid var\(--line-strong\)/],
    [".membership-notice", /background:\s*var\(--surface\)/],
    [".membership-notice", /color:\s*var\(--text\)/],
    [".plan-card", /border:\s*1px solid var\(--line\)/],
    [".plan-card", /background:\s*var\(--surface\)/],
    [".plan-card.selected", /border-color:\s*var\(--accent-ink\)/],
    [".plan-card.selected", /background:\s*var\(--accent-dim\)/],
    [".plan-card:hover:not(:disabled)", /border-color:\s*var\(--line-strong\)/],
    [
      ".plan-card.selected:hover:not(:disabled)",
      /border-color:\s*var\(--accent-ink\)/,
    ],
    [
      ".plan-card.selected:hover:not(:disabled)",
      /background:\s*var\(--accent-dim\)/,
    ],
    [".plan-name", /color:\s*var\(--text\)/],
    [".plan-sub", /color:\s*var\(--text-muted\)/],
    [".membership-price", /color:\s*var\(--text\)/],
    [".membership-period", /color:\s*var\(--text-muted\)/],
    [".plan-tag", /color:\s*var\(--accent-ink\)/],
    [".plan-tag", /border:\s*1px solid var\(--accent-border-strong\)/],
    [".membership-account-card", /border:\s*1px solid var\(--accent-border-strong\)/],
    [".membership-account-card", /background:\s*var\(--accent-dim\)/],
    [".membership-account-status", /color:\s*var\(--accent-ink\)/],
    [".membership-account-title", /color:\s*var\(--text\)/],
    [".membership-until", /color:\s*var\(--text-body\)/],
    [".membership-renew-note", /color:\s*var\(--text-muted\)/],
    [".membership-renew-note.warn", /color:\s*var\(--warn-ink\)/],
    [".membership-pill.on", /color:\s*var\(--accent-ink\)/],
    [".membership-pill.off", /border-color:\s*var\(--warn-ink\)/],
    [".membership-pill.off", /background:\s*var\(--warn-dim\)/],
    [".membership-pill.off", /color:\s*var\(--warn-ink\)/],
    [".membership-change-rule", /color:\s*var\(--text-body\)/],
    [".change-text", /color:\s*var\(--text-body\)/],
    [".change-hint", /color:\s*var\(--text-muted\)/],
    [".membership-footnote", /color:\s*var\(--text-muted\)/],
    [".membership-disclosure-toggle", /color:\s*var\(--accent-ink\)/],
    [".membership-disclosure-panel", /color:\s*var\(--text-muted\)/],
    [".membership-note", /color:\s*var\(--text-muted\)/],
    [".membership-link", /color:\s*var\(--accent-ink\)/],
    [".membership-paywall-status", /color:\s*var\(--text-muted\)/],
    [".membership-voice-draft", /border:\s*1px solid var\(--line\)/],
    [".membership-voice-draft", /background:\s*var\(--surface\)/],
    // 0.3.83: the base rule must carry .secondary (0,2,0) so the later-loaded
    // styles.css .secondary cannot override border-color back to
    // --border-control (only ~2:1 against the dark tonal fill).
    [".secondary.membership-switch-btn", /gap:\s*8px/],
    [".secondary.membership-switch-btn", /border-color:\s*var\(--text-muted\)/],
    [".secondary.membership-switch-btn", /background:\s*var\(--surface-2\)/],
    [".secondary.membership-switch-btn", /color:\s*var\(--text\)/],
    [".secondary.membership-switch-btn", /font-weight:\s*600/],
    [".membership-switch-icon", /width:\s*20px/],
    [".membership-switch-icon", /height:\s*20px/],
    [".membership-switch-icon", /flex:\s*0 0 auto/],
    [".membership-switch-icon", /stroke:\s*currentColor/],
    [".membership-switch-label", /min-width:\s*0/],
    [".membership-switch-label", /display:\s*inline-flex/],
    [".membership-switch-label", /flex-direction:\s*column/],
    [".membership-switch-label", /align-items:\s*center/],
    [".membership-switch-label", /row-gap:\s*2px/],
    [".membership-switch-label", /overflow-wrap:\s*normal/],
    [".membership-switch-action", /min-width:\s*0/],
    [".membership-switch-terms", /font-size:\s*14px/],
    [".membership-switch-terms", /line-height:\s*1\.35/],
    [".membership-switch-terms", /font-weight:\s*600/],
    [".membership-switch-terms", /color:\s*var\(--text-body\)/],
    [".membership-switch-price", /overflow-wrap:\s*anywhere/],
    [".membership-switch-period", /white-space:\s*nowrap/],
    [
      ".secondary.membership-switch-btn:hover:not(:disabled)",
      /border-color:\s*var\(--text\)/,
    ],
    [".membership-page .membership-switch-btn:disabled", /opacity:\s*1/],
    [
      ".membership-page .membership-switch-btn:disabled",
      /background:\s*transparent/,
    ],
    [
      ".membership-page .membership-switch-btn:disabled",
      /border-color:\s*var\(--line\)/,
    ],
    [
      ".membership-page .membership-switch-btn:disabled",
      /color:\s*var\(--text-muted\)/,
    ],
    [
      ".membership-page .membership-switch-btn:disabled .membership-switch-terms",
      /color:\s*var\(--text-muted\)/,
    ],
  ];
  for (const [selector, pattern] of expectations) {
    assert.match(findRule(selector), pattern, `${selector} mapping`);
  }
  assert.doesNotMatch(
    findRule(".membership-status"),
    /rgba\(/,
    "the status strip uses semantic tokens, not a hardcoded light color",
  );

  const ruleToken = (body: string, property: string): string => {
    const match = new RegExp(
      `(?:^|;)\\s*${property}:\\s*var\\((--[a-z0-9-]+)\\)`,
    ).exec(body);
    assert.ok(match, `missing ${property} token in rule: ${body}`);
    return match[1];
  };
  const contrastPairs: Array<[string, string, string, number]> = [
    [".membership-title", "color", "--surface", 4.5],
    [".membership-section-title", "color", "--bg", 4.5],
    [".membership-section-title", "color", "--surface", 4.5],
    [".membership-status-text", "color", "--surface-2", 4.5],
    [".membership-status-sub", "color", "--surface-2", 4.5],
    [".membership-benefit", "color", "--surface", 4.5],
    [".membership-benefit", "color", "--accent-dim", 4.5],
    [".membership-checking", "color", "--surface", 4.5],
    [".membership-badge", "color", "--surface", 4.5],
    [".membership-badge", "color", "--surface-2", 4.5],
    [".membership-badge.plus", "color", "--surface", 4.5],
    [".membership-badge.plus", "color", "--accent-dim", 4.5],
    [".plan-name", "color", "--surface", 4.5],
    [".plan-name", "color", "--accent-dim", 4.5],
    [".plan-sub", "color", "--surface", 4.5],
    [".plan-sub", "color", "--accent-dim", 4.5],
    [".membership-price", "color", "--surface", 4.5],
    [".membership-price", "color", "--accent-dim", 4.5],
    [".membership-period", "color", "--surface", 4.5],
    [".membership-period", "color", "--accent-dim", 4.5],
    [".plan-tag", "color", "--surface", 4.5],
    [".plan-tag", "color", "--accent-dim", 4.5],
    [".membership-account-status", "color", "--accent-dim", 4.5],
    [".membership-account-title", "color", "--accent-dim", 4.5],
    [".membership-until", "color", "--accent-dim", 4.5],
    [".membership-renew-note", "color", "--accent-dim", 4.5],
    [".membership-renew-note.warn", "color", "--accent-dim", 4.5],
    [".membership-pill.on", "color", "--surface", 4.5],
    [".membership-pill.off", "color", "--warn-dim", 4.5],
    [".membership-notice", "color", "--surface", 4.5],
    [".membership-note", "color", "--surface", 4.5],
    [".membership-footnote", "color", "--bg", 4.5],
    [".membership-disclosure-toggle", "color", "--bg", 4.5],
    [".membership-disclosure-panel", "color", "--bg", 4.5],
    [".membership-link", "color", "--bg", 4.5],
    [".membership-link", "color", "--surface", 4.5],
    [".membership-manage-plan", "color", "--dialog-bg", 4.5],
    [".membership-paywall-status", "color", "--dialog-bg", 4.5],
    [".change-hint", "color", "--surface", 4.5],
    [".membership-change-rule", "color", "--surface", 4.5],
  ];
  for (const [selector, property, background, minimum] of contrastPairs) {
    const foreground = ruleToken(findRule(selector), property);
    const ratio = contrastIn(lightBlock, foreground, background);
    assert.ok(
      ratio >= minimum,
      `${selector} ${foreground} on ${background} = ${ratio.toFixed(2)} < ${minimum}`,
    );
  }
  assert.ok(contrastIn(lightBlock, "--text", "--surface") >= 4.5);
});

test("membership plan-switch button keeps AA text and 3:1 control border in both themes", () => {
  const darkCard = composite(
    tokenColor(darkBlock, "--surface"),
    tokenColor(darkBlock, "--bg"),
  );
  const darkTonal = composite(tokenColor(darkBlock, "--surface-2"), darkCard);
  const lightCard = tokenColor(lightBlock, "--surface");
  const lightTonal = composite(tokenColor(lightBlock, "--surface-2"), lightCard);
  const check = (
    label: string,
    foreground: RGBA,
    background: RGBA,
    minimum: number,
    expected: number,
  ) => {
    const ratio = contrastRatio(foreground, background);
    assert.ok(
      ratio >= minimum,
      `${label} = ${ratio.toFixed(2)} < ${minimum}`,
    );
    assert.ok(
      Math.abs(rounded(ratio) - expected) <= 0.08,
      `${label} = ${rounded(ratio)}, expected ~${expected}`,
    );
  };
  // Label/icon: --text on the --surface-2 tonal fill.
  check("light switch label", tokenColor(lightBlock, "--text"), lightTonal, 4.5, 16.31);
  check("dark switch label", tokenColor(darkBlock, "--text"), darkTonal, 4.5, 11.38);
  // Control border: --text-muted against the tonal fill and the card.
  check("light switch border on fill", tokenColor(lightBlock, "--text-muted"), lightTonal, 3, 5.58);
  check("light switch border on card", tokenColor(lightBlock, "--text-muted"), lightCard, 3, 6.4);
  check("dark switch border on fill", tokenColor(darkBlock, "--text-muted"), darkTonal, 3, 4.96);
  check("dark switch border on card", tokenColor(darkBlock, "--text-muted"), darkCard, 3, 5.81);
  // Hover border: --text.
  check("light hover border", tokenColor(lightBlock, "--text"), lightTonal, 3, 16.31);
  check("dark hover border", tokenColor(darkBlock, "--text"), darkTonal, 3, 11.38);
  // Disabled label/icon: --text-muted back on the card.
  check("light disabled label", tokenColor(lightBlock, "--text-muted"), lightCard, 4.5, 6.4);
  check("dark disabled label", tokenColor(darkBlock, "--text-muted"), darkCard, 4.5, 5.81);
  // Focus ring: --focus-ring against card and tonal fill.
  check("light focus ring on card", tokenColor(lightBlock, "--focus-ring"), lightCard, 3, 6.11);
  check("light focus ring on fill", tokenColor(lightBlock, "--focus-ring"), lightTonal, 3, 5.32);
  check("dark focus ring on card", tokenColor(darkBlock, "--focus-ring"), darkCard, 3, 11.24);
  check("dark focus ring on fill", tokenColor(darkBlock, "--focus-ring"), darkTonal, 3, 8.64);
  // 0.3.84 terms line: --text-body on the tonal fill, --text-muted back on the
  // card when disabled, and both dimmed by the shared brightness(0.92) while
  // pressed (the global `button:not(:disabled):active` filter scales text and
  // fill together).
  const pressed = (color: RGBA): RGBA => ({
    r: color.r * 0.92,
    g: color.g * 0.92,
    b: color.b * 0.92,
    a: 1,
  });
  const lightTerms = composite(tokenColor(lightBlock, "--text-body"), lightTonal);
  const darkTerms = composite(tokenColor(darkBlock, "--text-body"), darkTonal);
  check("light switch terms", tokenColor(lightBlock, "--text-body"), lightTonal, 4.5, 12.73);
  check("dark switch terms", tokenColor(darkBlock, "--text-body"), darkTonal, 4.5, 8.53);
  check("light pressed switch terms", pressed(lightTerms), pressed(lightTonal), 4.5, 11.12);
  check("dark pressed switch terms", pressed(darkTerms), pressed(darkTonal), 4.5, 7.61);
  check("light disabled terms", tokenColor(lightBlock, "--text-muted"), lightCard, 4.5, 6.4);
  check("dark disabled terms", tokenColor(darkBlock, "--text-muted"), darkCard, 4.5, 5.81);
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

  // The viewer notice keeps its dark text token even when the gated media
  // fallback applies and changes --text on system-light devices.
  const noticeRule = /\.viewer-notice\s*\{[^}]*\}/.exec(css)?.[0];
  assert.ok(noticeRule, "missing .viewer-notice rule");
  assert.match(noticeRule, /color:\s*var\(--viewer-fg\);/);
  assert.doesNotMatch(noticeRule, /var\(--text\)/);
});

test("fixed surface tokens keep AA contrast on their dark backdrops", () => {
  const pairs: readonly [string, string, number][] = [
    ["--qr-fg", "--qr-bg", 4.5],
    ["--viewer-fg", "--viewer-bg", 4.5],
    ["--viewer-fg", "--viewer-notice-bg", 4.5],
    ["--viewer-fg", "--viewer-surface", 4.5],
    ["--viewer-fg", "--viewer-surface-hover", 4.5],
    ["--viewer-muted", "--viewer-bg", 4.5],
    ["--scan-fg", "--scan-mask", 4.5],
    ["--scan-fg", "--scan-card-bg", 4.5],
    ["--scan-fg", "--scan-notice-bg", 4.5],
    ["--scan-fg-muted", "--scan-card-bg", 4.5],
    ["--scan-fg-subtle", "--scan-card-bg", 4.5],
    ["--scan-on-accent", "--scan-accent", 4.5],
  ];
  for (const [foreground, background, minimum] of pairs) {
    const ratio = contrastIn(darkBlock, foreground, background);
    assert.ok(
      ratio >= minimum,
      `${foreground} on ${background} = ${ratio.toFixed(2)} < ${minimum}`,
    );
  }
  assert.equal(rounded(contrastIn(darkBlock, "--qr-fg", "--qr-bg")), 16.66);
  assert.equal(
    rounded(contrastIn(darkBlock, "--viewer-fg", "--viewer-bg")),
    17.77,
  );
  assert.equal(
    rounded(contrastIn(darkBlock, "--viewer-fg", "--viewer-notice-bg")),
    16.48,
  );
  assert.equal(
    rounded(contrastIn(darkBlock, "--scan-fg", "--scan-mask")),
    18.21,
  );
  assert.equal(
    rounded(contrastIn(darkBlock, "--scan-fg", "--scan-card-bg")),
    17.98,
  );
  assert.equal(
    rounded(contrastIn(darkBlock, "--scan-fg", "--scan-notice-bg")),
    17.95,
  );
});

const HARDCODED_COLOR_ALLOWLIST: Record<string, number> = {
  // Status glyph draws its exclamation mark over a currentColor danger disc.
  "MessageStatusIcon.tsx": 2,
  // Dev-only synthetic media placeholder SVG used by the browser dev shell.
  "devMediaAdapter.ts": 5,
  // Saved QR PNG uses fixed black-on-white modules independent of theme.
  "qrImage.ts": 2,
};

function listFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

test("packages/ui/src hardcoded colors are limited to the explicit allowlist", () => {
  const srcRoot = fileURLToPath(new URL("../src/", import.meta.url));
  const countColors = (source: string): number =>
    (source.match(/#[0-9a-f]{3,8}\b|rgba?\s*\(|hsla?\s*\(/gi) ?? []).length;
  const counts: Record<string, number> = {};
  for (const file of listFiles(srcRoot)) {
    const rel = relative(srcRoot, file).split(sep).join("/");
    const source = readFileSync(file, "utf8");
    const literals = rel.endsWith(".css")
      ? leafRules(source)
          .filter((rule) => !TOKEN_DEFINITION_SELECTORS.has(rule.selector))
          .reduce((total, rule) => total + countColors(rule.body), 0)
      : countColors(source);
    if (literals > 0) {
      counts[rel] = literals;
    }
  }
  assert.deepEqual(counts, HARDCODED_COLOR_ALLOWLIST);
});
