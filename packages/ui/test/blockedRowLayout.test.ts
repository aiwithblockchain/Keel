import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const blocked = readFileSync(
  new URL("../src/BlockedAccounts.tsx", import.meta.url),
  "utf8",
);

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = styles.match(new RegExp(`^${escaped} \\{[^}]*\\}`, "m"));
  assert.ok(match, `the ${selector} rule exists`);
  return match[0];
}

test("a long address can never push the Unblock button out of the row", () => {
  // A 64-char address under `white-space: nowrap` is one unbreakable word
  // (~424px at 11px mono): as long as that min-content exists, any engine
  // that fails the flex shrink chain lays the action out past the viewport.
  // The address must break instead, so its min-content is one glyph.
  const addr = cssRule(".req-addr");
  assert.match(addr, /overflow-wrap: anywhere;/);
  assert.match(addr, /word-break: break-all;/);
  assert.doesNotMatch(addr, /white-space: nowrap;/);
  // Belt: the text column may shrink below its content…
  assert.match(cssRule(".req-main"), /min-width: 0;/);
  assert.match(cssRule(".req-top"), /min-width: 0;/);
  // …while the action never shrinks and keeps its natural width.
  const button = cssRule(".blocked-unblock");
  assert.match(button, /flex: 0 0 auto;/);
  assert.match(button, /width: auto;/);
});

test("the name line truncates instead of widening the row", () => {
  const name = cssRule(".req-name");
  assert.match(name, /overflow: hidden;/);
  assert.match(name, /text-overflow: ellipsis;/);
});

test("the blocked row keeps the address and Unblock as row siblings", () => {
  assert.match(blocked, /className="req-addr mono"/);
  assert.match(blocked, /className="secondary blocked-unblock"/);
});
