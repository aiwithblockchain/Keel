import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);

function ruleBodies(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...styles.matchAll(new RegExp(`${escaped} \\{([^}]*)\\}`, "g"))].map(
    (match) => match[1],
  );
}

function ruleBody(selector: string): string {
  const [body] = ruleBodies(selector);
  assert.ok(body, `missing CSS rule ${selector}`);
  return body;
}

test("global text fields are borderless with the 6px corner and EDEEEF fill", () => {
  const input = ruleBody("input,\ntextarea");
  assert.match(input, /border:\s*0;/);
  assert.match(input, /border-radius:\s*6px;/);
  assert.match(input, /background:\s*var\(--input-bg\);/);
  assert.match(input, /padding:\s*12px 14px;/);
  assert.match(
    ruleBody("input:focus,\ntextarea:focus"),
    /box-shadow:\s*0 0 0 1px var\(--focus-ring\) inset;/,
  );
  assert.match(
    ruleBody(':root[data-theme="light"]'),
    /--input-bg:\s*#EDEEEF;/,
  );
  assert.match(
    ruleBody(':root[data-theme="light"]'),
    /--input-bg-strong:\s*#EDEEEF;/,
  );
  const fallback = styles.match(
    /:root\[data-appearance="on"\]:not\(\[data-theme\]\) \{([^}]*)\}/,
  );
  assert.ok(fallback, "missing first-frame light fallback");
  assert.match(fallback[1], /--input-bg:\s*#EDEEEF;/);
  assert.match(fallback[1], /--input-bg-strong:\s*#EDEEEF;/);
});

test("composer input adds no inner focus frame inside the pill", () => {
  const focus = ruleBody(".composer-pill .composer-input:focus");
  assert.match(focus, /box-shadow:\s*none;/);
  assert.match(focus, /outline:\s*none;/);
});

test("composer pill is borderless and the mic glyph is 22px", () => {
  const pill = ruleBody(".composer-pill");
  assert.match(pill, /border:\s*none;/);
  assert.doesNotMatch(pill, /border:\s*1px/);
  const mic = ruleBody(".composer-mic svg");
  assert.match(mic, /width:\s*22px;/);
  assert.match(mic, /height:\s*22px;/);
});

test("composer plus is a 24px rounded-cap SVG", () => {
  const plus = ruleBody(".composer-plus svg");
  assert.match(plus, /width:\s*24px;/);
  assert.match(plus, /height:\s*24px;/);
});

test("composer send SVG is 26px", () => {
  const send = ruleBody(".send svg");
  assert.match(send, /width:\s*26px;/);
  assert.match(send, /height:\s*26px;/);
});

test("profile nickname input follows the global borderless 6px field style", () => {
  const profile = ruleBody(".profile-input");
  assert.match(profile, /border:\s*0;/);
  assert.match(profile, /border-radius:\s*6px;/);
  assert.match(profile, /background:\s*var\(--input-bg-strong\);/);
  assert.match(
    ruleBody(".profile-input:focus"),
    /box-shadow:\s*0 0 0 1px var\(--focus-ring\) inset;/,
  );
});

test("primary, secondary and sidebar New chat buttons use 6px corners", () => {
  assert.match(ruleBody(".primary"), /border-radius:\s*6px;/);
  assert.match(ruleBody(".secondary"), /border-radius:\s*6px;/);
  assert.ok(
    [...styles.matchAll(/\.tabbar-new \{([^}]*)\}/g)].some((match) =>
      /border-radius:\s*6px;/.test(match[1]),
    ),
    "sidebar New chat button must use 6px corners",
  );
});
