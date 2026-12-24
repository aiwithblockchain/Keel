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

test("Unblock wears the brand outline instead of the plain secondary frame", () => {
  const button = cssRule(".blocked-unblock");
  assert.match(button, /border-color: var\(--accent-ink\);/);
  assert.match(button, /color: var\(--accent-ink\);/);
  assert.match(button, /background: var\(--accent-dim\);/);
  assert.match(button, /border-radius: 10px;/);
  assert.match(button, /min-height: 44px;/);
});

test("the blocked row shows the preset avatar and a name fallback", () => {
  // §2.12: the cached avatar replaces the old address-initial tile.
  assert.match(blocked, /<AvatarImage/);
  assert.match(blocked, /className="blocked-avatar"/);
  assert.match(blocked, /decoding="async"/);
  assert.ok(!blocked.includes("slice(0, 1).toUpperCase()"));
  // Avatar id comes from the local peer_profiles cache, one read per row.
  assert.match(blocked, /peerProfileGet\(\{ peer: row\.address \}\)/);
  assert.match(blocked, /effectiveAvatarId/);
  // A failed read yields -1, which AvatarImage renders as the neutral tile;
  // the UI must not re-derive what the kernel derives with another hash.
  assert.match(blocked, /avatarId: -1/);
  assert.match(blocked, /: -1\)/);
  // Demo rows skip the kernel and use the store's stable pick.
  assert.match(blocked, /isDemoAddress\(row\.address\)/);
  assert.match(blocked, /demoAvatarId\(row\.address\)/);
  // The name line uses the shared peer title (trimmed nickname or short
  // address).
  assert.match(blocked, /peerTitle\(profile\?\.nickname \?\? undefined, row\.address\)/);
  const avatar = cssRule(".blocked-avatar");
  assert.match(avatar, /width: 40px;/);
  assert.match(avatar, /height: 40px;/);
  assert.match(avatar, /border-radius: 50%;/);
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

test("the blocked row shows only a short address, never the full address", () => {
  assert.doesNotMatch(blocked, /\bdisplayAddress\b/);
  assert.match(
    blocked,
    /import \{ peerDisplayName, peerTitle, shortAddress \} from "\.\/chats\.ts";/,
  );
  const line = blocked.match(
    /<div className="req-addr mono">([\s\S]*?)<\/div>/,
  );
  assert.ok(line, "the req-addr row exists");
  assert.match(line[1], /\{shortAddress\(row\.address\)\}/);
  assert.doesNotMatch(line[1], /displayAddress|slice|copy/i);
  assert.match(
    blocked,
    /const ariaName = nickname\s*\? `\$\{nickname\} \$\{shortAddress\(row\.address\)\}`\s*: shortAddress\(row\.address\);/,
  );
  assert.match(
    blocked,
    /\$\{t\.blocked\.unblock\} \$\{ariaName\}/,
  );
  assert.match(blocked, /aria-label=\{/);
  assert.match(blocked, /aria-busy=\{busy === row\.address \? true : undefined\}/);
});

test("the blocked accounts page centers the note in the footer area", () => {
  assert.match(blocked, /className="hint blocked-note">\{t\.blocked\.note\}/);
  assert.equal(
    (blocked.match(/t\.blocked\.note/g) ?? []).length,
    1,
    "blocked.note appears once at the list footer, never per card",
  );
  assert.doesNotMatch(blocked, /className="tiny">\{t\.blocked\.note\}/);
  assert.match(
    blocked,
    /phase === "ready" \|\| phase === "empty" \? \(\s*<p className="hint blocked-note">\{t\.blocked\.note\}<\/p>\s*\) : null/,
  );
  // Protected rows stay visible and remain retryable while only busy disables.
  assert.match(blocked, /disabled=\{busy !== null\}/);
  assert.match(blocked, /onClick=\{\(\) => void unblock\(row\.address\)\}/);
  assert.match(cssRule(".blocked-note"), /overflow-wrap: anywhere;/);
});

test("styles clear the old cooldown comments and style the C4/alert rows", () => {
  assert.doesNotMatch(styles, /24\s*h|24 小时|冷却/);
  const alert = cssRule(".chat-send-error");
  assert.match(alert, /border: 1px solid var\(--danger-border\);/);
  assert.match(alert, /overflow-wrap: anywhere;/);
  const failed = cssRule(".convo-preview-failed");
  assert.match(failed, /display: flex;/);
  assert.match(failed, /color: var\(--msg-status-failed-ink\);/);
});
