import assert from "node:assert/strict";
import test from "node:test";

import { isPossibleSpam } from "../src/spamFilter.ts";

test("keywords match case-insensitively anywhere in the preview", () => {
  assert.equal(isPossibleSpam({ preview: "WIN a $500 Gift Card now" }), true);
  assert.equal(isPossibleSpam({ preview: "Hey — is this the right address?" }), false);
});

test("the Chinese minimal set hits without overreaching", () => {
  assert.equal(isPossibleSpam({ preview: "送你一张礼品卡，点这里领" }), true);
  assert.equal(isPossibleSpam({ preview: "兼职刷单，日结" }), true);
  assert.equal(isPossibleSpam({ preview: "博彩网站注册就送" }), true);
  assert.equal(isPossibleSpam({ preview: "周末一起吃饭吗？" }), false);
});

test("domain entries match hostnames and their subdomains", () => {
  assert.equal(isPossibleSpam({ preview: "claim at http://bit.ly/x2k" }), true);
  assert.equal(isPossibleSpam({ preview: "see evil.bit.ly/x2k" }), true);
  assert.equal(isPossibleSpam({ preview: "read HTTPS://BIT.LY/x" }), true);
  assert.equal(isPossibleSpam({ preview: "read bit.ly.evil.com/x" }), false);
  assert.equal(isPossibleSpam({ preview: "notbit.ly/x" }), false);
});

test("plain chat addresses and unrelated hosts are never filtered", () => {
  assert.equal(
    isPossibleSpam({ preview: "kl1qdev0dave4w6y8z2b5c7d9e1f3g5h7j9k2m4n" }),
    false,
  );
  assert.equal(isPossibleSpam({ preview: "my server is 192.168.1.5" }), false);
  assert.equal(isPossibleSpam({ preview: "meet at example.com/notes" }), false);
});

test("absent, null and blank previews are never filtered", () => {
  assert.equal(isPossibleSpam({}), false);
  assert.equal(isPossibleSpam({ preview: null }), false);
  assert.equal(isPossibleSpam({ preview: "   " }), false);
});

test("an injected table replaces the seed entries", () => {
  const table = { keywords: ["urgent"], domains: ["spam.example"] };
  assert.equal(isPossibleSpam({ preview: "URGENT matter" }, table), true);
  assert.equal(isPossibleSpam({ preview: "gift card" }, table), false);
  assert.equal(isPossibleSpam({ preview: "go to spam.example" }, table), true);
});

test("empty entries in a table do not match everything", () => {
  const table = { keywords: ["", "  "], domains: [""] };
  assert.equal(isPossibleSpam({ preview: "hello there" }, table), false);
});
