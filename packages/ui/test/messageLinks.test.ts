import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  activePage,
  consumeNewChatPrefill,
  initialTabsState,
  openChatPage,
  openNewChatPage,
  popPage,
  pushPage,
  selectTab,
  topPage,
} from "../src/backRouter.ts";
import { STRINGS } from "../src/i18n.ts";
import {
  createAddressValidationCache,
  findAddressCandidates,
  isAddressCandidate,
  isUsableOwnAddress,
  parseHttpUrl,
  resolveAddressMessageRoute,
  tokenizeMessageText,
  trimTrailingUrlPunctuation,
  type MessageTextSegment,
} from "../src/messageLinks.ts";

const source = (name: string) =>
  readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

const messageTextSource = source("MessageText.tsx");
const sheetSource = source("MessageLinkSheet.tsx");
const chatSource = source("ChatScreen.tsx");
const newChatSource = source("NewChatScreen.tsx");
const appTabsSource = source("AppTabs.tsx");
const backRouterSource = source("backRouter.ts");
const outboxSource = source("OutboxBubble.tsx");
const stylesSource = source("styles.css");
const messageLinksSource = source("messageLinks.ts");
const keelAppSource = source("KeelApp.tsx");

const ADDRESS = `kl1${"q".repeat(61)}`;
const ADDRESS_UPPER = `KL1${"Q".repeat(61)}`;
const OTHER_ADDRESS = `kl1${"p".repeat(61)}`;

function flatten(segments: readonly MessageTextSegment[]): string {
  return segments.map((segment) => segment.text).join("");
}

function codeOnly(sourceText: string): string {
  return sourceText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

test("plain text stays a single text segment and flattening is lossless", () => {
  assert.deepEqual(tokenizeMessageText(""), []);
  assert.deepEqual(tokenizeMessageText("hello world"), [
    { kind: "text", text: "hello world" },
  ]);
  assert.deepEqual(tokenizeMessageText("http:// is not a url"), [
    { kind: "text", text: "http:// is not a url" },
  ]);
  for (const text of [
    "ftp://example.com and mailto:a@b.c",
    "example.com www.example.com",
    "keel://x javascript:alert(1) file:///tmp/x",
    "emoji 😀\nnew line  and\t tabs  ",
    `KL1QYP… and ${ADDRESS.slice(0, 40)} and klt1${"q".repeat(61)}`,
    `keel1${"q".repeat(62)}`,
  ]) {
    const segments = tokenizeMessageText(text);
    assert.equal(flatten(segments), text);
    assert.ok(
      segments.every((segment) => segment.kind === "text"),
      `all plain text: ${text}`,
    );
  }
});

test("address candidates use exact 64-char charset and identifier boundaries", () => {
  assert.equal(ADDRESS.length, 64);
  assert.equal(isAddressCandidate(ADDRESS), true);
  assert.equal(isAddressCandidate(ADDRESS_UPPER), true, "mixed case is kernel-decided");
  assert.equal(isAddressCandidate(ADDRESS.slice(0, 63)), false);
  assert.equal(isAddressCandidate(`${ADDRESS}q`), false);
  assert.equal(
    isAddressCandidate(`kl1${"b".repeat(61)}`),
    false,
    "b is outside the bech32 charset",
  );

  assert.deepEqual(tokenizeMessageText(`hi ${ADDRESS} bye`), [
    { kind: "text", text: "hi " },
    { kind: "addressCandidate", text: ADDRESS },
    { kind: "text", text: " bye" },
  ]);
  assert.deepEqual(tokenizeMessageText(`(KL1…${ADDRESS_UPPER})`), [
    { kind: "text", text: "(KL1…" },
    { kind: "addressCandidate", text: ADDRESS_UPPER },
    { kind: "text", text: ")" },
  ]);
  // Chinese punctuation/brackets and a single sentence dot are separators.
  assert.deepEqual(tokenizeMessageText(`用于联系：${ADDRESS}。`), [
    { kind: "text", text: "用于联系：" },
    { kind: "addressCandidate", text: ADDRESS },
    { kind: "text", text: "。" },
  ]);
  assert.deepEqual(tokenizeMessageText(`${ADDRESS}. Ok`), [
    { kind: "addressCandidate", text: ADDRESS },
    { kind: "text", text: ". Ok" },
  ]);
  assert.deepEqual(tokenizeMessageText(`(${ADDRESS}),`), [
    { kind: "text", text: "(" },
    { kind: "addressCandidate", text: ADDRESS },
    { kind: "text", text: ")," },
  ]);
  // A dot followed by more identifier characters is not a sentence separator.
  for (const suffix of ["./path", "._suffix", "..", ".@host", ".foo", ".q"]) {
    const text = `${ADDRESS}${suffix}`;
    const segments = tokenizeMessageText(text);
    assert.equal(flatten(segments), text);
    assert.equal(
      segments.some((segment) => segment.kind === "addressCandidate"),
      false,
      `dot continuation rejects candidate: ${text}`,
    );
  }
  // A single terminal dot followed by end/whitespace/separator punctuation
  // stays a candidate and leaves the punctuation in text.
  for (const [text, tail] of [
    [`${ADDRESS}.`, "."],
    [`${ADDRESS}. `, ". "],
    [`${ADDRESS}., `, "., "],
    [`${ADDRESS}。 `, "。 "],
    [`${ADDRESS})`, ")"],
  ] as const) {
    assert.deepEqual(
      tokenizeMessageText(text),
      [
        { kind: "addressCandidate", text: ADDRESS },
        { kind: "text", text: tail },
      ],
      text,
    );
    assert.equal(flatten(tokenizeMessageText(text)), text);
  }

  // Start/end identifier boundaries reject embedded or extended tokens.
  for (const text of [
    `x${ADDRESS}`,
    `${ADDRESS}x`,
    `1${ADDRESS}`,
    `${ADDRESS}1`,
    `${ADDRESS}q`,
    `${ADDRESS}${ADDRESS}`,
    `keel://${ADDRESS}`,
    `https://example.com/${ADDRESS}`,
    `user@${ADDRESS}`,
    `foo.${ADDRESS}`,
    `${ADDRESS}/path`,
    `${ADDRESS}:80`,
    `${ADDRESS}_suffix`,
    `${ADDRESS}-suffix`,
    `${ADDRESS}...`,
    `${ADDRESS}…`,
    `…${ADDRESS}…`,
    `x-${ADDRESS}`,
  ]) {
    const segments = tokenizeMessageText(text);
    assert.equal(flatten(segments), text);
    if (text.includes("https://example.com/")) {
      assert.ok(segments.some((segment) => segment.kind === "url"));
    }
    assert.equal(
      segments.some((segment) => segment.kind === "addressCandidate"),
      false,
      `no address candidate: ${text}`,
    );
  }
  assert.deepEqual(findAddressCandidates(`a ${ADDRESS} b ${OTHER_ADDRESS}`), [
    ADDRESS,
    OTHER_ADDRESS,
  ]);
});

test("http(s) URLs are tokenized losslessly and trailing punctuation stays text", () => {
  const apostrophe = tokenizeMessageText(
    "https://example.com/search?q=don't",
  );
  assert.deepEqual(apostrophe, [
    {
      kind: "url",
      text: "https://example.com/search?q=don't",
      raw: "https://example.com/search?q=don't",
      href: "https://example.com/search?q=don%27t",
      host: "example.com",
    },
  ]);
  const doubleQuote = tokenizeMessageText('https://example.com/a"b');
  assert.deepEqual(doubleQuote, [
    {
      kind: "url",
      text: 'https://example.com/a"b',
      raw: 'https://example.com/a"b',
      href: "https://example.com/a%22b",
      host: "example.com",
    },
  ]);
  // Trailing quotes are still trimmed into text (losslessly).
  const trailingQuote = tokenizeMessageText(
    "see https://example.com/x' and https://example.com/y\"",
  );
  assert.deepEqual(trailingQuote, [
    { kind: "text", text: "see " },
    {
      kind: "url",
      text: "https://example.com/x",
      raw: "https://example.com/x",
      href: "https://example.com/x",
      host: "example.com",
    },
    { kind: "text", text: "' and " },
    {
      kind: "url",
      text: "https://example.com/y",
      raw: "https://example.com/y",
      href: "https://example.com/y",
      host: "example.com",
    },
    { kind: "text", text: '"' },
  ]);
  assert.equal(
    flatten(trailingQuote),
    "see https://example.com/x' and https://example.com/y\"",
  );
  // CJK punctuation, angle brackets and backticks still stop the candidate.
  for (const [text, tail] of [
    ["https://example.com/x。after", "。after"],
    ["https://example.com/x，after", "，after"],
    ["<https://example.com/x>", null],
    ["`https://example.com/x`", null],
  ] as const) {
    const segments = tokenizeMessageText(text);
    assert.equal(flatten(segments), text);
    const url = segments.find((segment) => segment.kind === "url");
    assert.ok(url, `keeps URL: ${text}`);
    assert.equal(url.kind === "url" && url.href, "https://example.com/x");
    if (tail) {
      assert.equal(segments[segments.length - 1].text, tail);
    }
  }

  const one = tokenizeMessageText("see https://example.com/path.");
  assert.deepEqual(one, [
    { kind: "text", text: "see " },
    {
      kind: "url",
      text: "https://example.com/path",
      raw: "https://example.com/path",
      href: "https://example.com/path",
      host: "example.com",
    },
    { kind: "text", text: "." },
  ]);
  assert.equal(flatten(one), "see https://example.com/path.");

  const cjk = tokenizeMessageText("看 https://example.com/路径，谢谢");
  assert.equal(
    cjk.some((segment) => segment.kind === "url" && segment.host === "example.com"),
    true,
  );
  assert.equal(flatten(cjk), "看 https://example.com/路径，谢谢");

  const two = tokenizeMessageText(
    "https://a.com/x! and http://b.com/y?z=1;",
  );
  assert.deepEqual(two, [
    {
      kind: "url",
      text: "https://a.com/x",
      raw: "https://a.com/x",
      href: "https://a.com/x",
      host: "a.com",
    },
    { kind: "text", text: "! and " },
    {
      kind: "url",
      text: "http://b.com/y?z=1",
      raw: "http://b.com/y?z=1",
      href: "http://b.com/y?z=1",
      host: "b.com",
    },
    { kind: "text", text: ";" },
  ]);
  assert.equal(flatten(two), "https://a.com/x! and http://b.com/y?z=1;");

  // URL start boundary rejects embedded schemes.
  for (const text of [
    "keel://https://example.com",
    "foo.https://example.com",
    "xhttps://example.com",
    "\\https://example.com",
  ]) {
    const segments = tokenizeMessageText(text);
    assert.equal(flatten(segments), text);
    assert.equal(
      segments.some((segment) => segment.kind === "url"),
      false,
      `no URL: ${text}`,
    );
  }
});

test("balanced parentheses/brackets are kept; unmatched closers and punctuation are trimmed", () => {
  for (const [input, expected] of [
    ["https://en.wikipedia.org/wiki/Foo_(bar).", "https://en.wikipedia.org/wiki/Foo_(bar)"],
    ["https://example.com/a(b)c).", "https://example.com/a(b)c"],
    ["https://example.com/a[1]", "https://example.com/a[1]"],
    ["https://example.com/a[1]]", "https://example.com/a[1]"],
    ["https://example.com/x).", "https://example.com/x"],
    ["https://example.com/x,", "https://example.com/x"],
    ["https://example.com/x;", "https://example.com/x"],
    ["https://example.com/x:", "https://example.com/x"],
    ["https://example.com/x!", "https://example.com/x"],
    ["https://example.com/x?", "https://example.com/x"],
    ['https://example.com/x"', "https://example.com/x"],
    ["https://example.com/x'", "https://example.com/x"],
    ["https://example.com/x。", "https://example.com/x"],
    ["https://example.com/x”", "https://example.com/x"],
    ["https://example.com/x’", "https://example.com/x"],
    ["https://example.com/x）", "https://example.com/x"],
    ["https://example.com/x》", "https://example.com/x"],
  ] as const) {
    assert.equal(trimTrailingUrlPunctuation(input), expected, input);
  }

  const parenthesized = tokenizeMessageText(
    "(https://en.wikipedia.org/wiki/Foo_(bar)).",
  );
  assert.deepEqual(parenthesized, [
    { kind: "text", text: "(" },
    {
      kind: "url",
      text: "https://en.wikipedia.org/wiki/Foo_(bar)",
      raw: "https://en.wikipedia.org/wiki/Foo_(bar)",
      href: "https://en.wikipedia.org/wiki/Foo_(bar)",
      host: "en.wikipedia.org",
    },
    { kind: "text", text: ")." },
  ]);
  assert.equal(flatten(parenthesized), "(https://en.wikipedia.org/wiki/Foo_(bar)).");

  const local = tokenizeMessageText("(http://localhost:3000/a_(b))");
  assert.deepEqual(local, [
    { kind: "text", text: "(" },
    {
      kind: "url",
      text: "http://localhost:3000/a_(b)",
      raw: "http://localhost:3000/a_(b)",
      href: "http://localhost:3000/a_(b)",
      host: "localhost:3000",
    },
    { kind: "text", text: ")" },
  ]);
});

test("URL validation rejects whitespace, control chars, backslash, userinfo and missing hosts", () => {
  for (const raw of [
    "https://example.com/a b",
    "https://example.com/\tpath",
    "https://example.com/\npath",
    "https://example.com/\u0000",
    "https://example.com/\u007f",
    "https://example.com/\u00a0x",
    " https://example.com",
    "https://example.com ",
    "https://example.com\\foo",
    "https:\\\\example.com",
  ]) {
    assert.equal(parseHttpUrl(raw), null, `reject whitespace/control/backslash: ${raw}`);
  }
  for (const raw of [
    "https://user:pass@example.com/",
    "https://user@example.com/",
    "https://@example.com/",
    "http://a@b@c.com/",
  ]) {
    assert.equal(parseHttpUrl(raw), null, `reject userinfo: ${raw}`);
  }
  for (const raw of [
    "https://",
    "http://",
    "https:///path",
    "https://?q=1",
    "https://#frag",
    "https://:443/",
    "ftp://example.com/",
    "javascript:alert(1)",
    "mailto:a@b.com",
    "//example.com/",
    "keel://x",
  ]) {
    assert.equal(parseHttpUrl(raw), null, `reject host/scheme: ${raw}`);
  }
  // A raw backslash rejects the entire candidate, leaving plain text.
  const backslash = tokenizeMessageText("https://example.com\\path more");
  assert.equal(flatten(backslash), "https://example.com\\path more");
  assert.equal(backslash.some((segment) => segment.kind === "url"), false);
});

test("URL parsing normalizes IDN hosts to punycode and keeps host/href complete", () => {
  const idn = parseHttpUrl("https://例子.测试/路径?q=1#top");
  assert.ok(idn);
  assert.equal(idn.host, "xn--fsqu00a.xn--0zwm56d");
  assert.equal(
    idn.href,
    "https://xn--fsqu00a.xn--0zwm56d/%E8%B7%AF%E5%BE%84?q=1#top",
  );
  assert.equal(idn.raw, "https://例子.测试/路径?q=1#top");

  const upper = parseHttpUrl("HTTPS://Example.COM/A");
  assert.ok(upper);
  assert.equal(upper.host, "example.com");
  assert.equal(upper.href, "https://example.com/A");

  const port = parseHttpUrl("https://example.com:8080/x");
  assert.ok(port);
  assert.equal(port.host, "example.com:8080", "host includes the non-default port");
  assert.equal(port.href, "https://example.com:8080/x");

  const bare = parseHttpUrl("https://example.com");
  assert.ok(bare);
  assert.equal(bare.host, "example.com");
  assert.equal(bare.href, "https://example.com/");

  const idnSegments = tokenizeMessageText("https://例子.测试/路径");
  assert.deepEqual(idnSegments, [
    {
      kind: "url",
      text: "https://例子.测试/路径",
      raw: "https://例子.测试/路径",
      href: "https://xn--fsqu00a.xn--0zwm56d/%E8%B7%AF%E5%BE%84",
      host: "xn--fsqu00a.xn--0zwm56d",
    },
  ]);
});

test("a URL consumes embedded address text instead of splitting it", () => {
  const text = `open https://example.com/${ADDRESS} now`;
  const segments = tokenizeMessageText(text);
  assert.equal(flatten(segments), text);
  assert.equal(
    segments.some((segment) => segment.kind === "addressCandidate"),
    false,
  );
  assert.deepEqual(segments, [
    { kind: "text", text: "open " },
    {
      kind: "url",
      text: `https://example.com/${ADDRESS}`,
      raw: `https://example.com/${ADDRESS}`,
      href: `https://example.com/${ADDRESS}`,
      host: "example.com",
    },
    { kind: "text", text: " now" },
  ]);
  // Even a rejected URL candidate is not split to link the address inside.
  const rejected = tokenizeMessageText(`https://u@example.com/${ADDRESS}`);
  assert.equal(flatten(rejected), `https://u@example.com/${ADDRESS}`);
  assert.equal(
    rejected.some(
      (segment) =>
        segment.kind === "addressCandidate" || segment.kind === "url",
    ),
    false,
  );
});

test("addresses, URLs and plain text coexist in one message losslessly", () => {
  const text = `Hi ${ADDRESS}! Go to https://example.com/a?b=1 or mail ${OTHER_ADDRESS}.`;
  const segments = tokenizeMessageText(text);
  assert.equal(flatten(segments), text);
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ["text", "addressCandidate", "text", "url", "text", "addressCandidate", "text"],
  );
  assert.equal(segments[1].text, ADDRESS);
  assert.equal(segments[3].kind === "url" && segments[3].host, "example.com");
  assert.equal(segments[5].text, OTHER_ADDRESS);
});

test("address validation cache fails closed, dedupes in flight and caches per raw candidate", async () => {
  // Missing command: skipped without caching a fabricated result.
  const missing = createAddressValidationCache({});
  assert.equal(await missing.validate(ADDRESS), null);
  assert.equal(missing.peek(ADDRESS), undefined);
  assert.equal(missing.has(ADDRESS), false);

  // In-flight dedupe and per-raw cache.
  let resolveKernel!: (value: { valid: boolean; canonical: string | null }) => void;
  const calls: unknown[] = [];
  const pending = createAddressValidationCache({
    addressValidate(request: { address: string }) {
      calls.push(request);
      return new Promise((resolve) => {
        resolveKernel = resolve;
      });
    },
  });
  const a = pending.validate(ADDRESS_UPPER);
  const b = pending.validate(ADDRESS_UPPER);
  assert.equal(a, b, "in-flight calls share one promise");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { address: ADDRESS_UPPER });
  assert.equal(pending.peek(ADDRESS_UPPER), undefined);
  resolveKernel({ valid: true, canonical: ADDRESS });
  assert.equal(await a, ADDRESS);
  assert.equal(pending.peek(ADDRESS_UPPER), ADDRESS);
  // A different raw candidate is validated separately.
  const other = pending.validate(ADDRESS);
  assert.equal(calls.length, 2);
  resolveKernel({ valid: false, canonical: null });
  assert.equal(await other, null);
  assert.equal(pending.peek(ADDRESS), null);

  // Invalid, missing/blank/non-string canonical, throws and rejections.
  for (const response of [
    { valid: false, canonical: ADDRESS },
    { valid: true, canonical: null },
    { valid: true, canonical: "" },
    { valid: true, canonical: "   " },
    { valid: true, canonical: 42 },
    { valid: true },
    { valid: "true", canonical: ADDRESS },
    { canonical: ADDRESS },
    null,
    undefined,
    "ok",
    [],
  ]) {
    const cache = createAddressValidationCache({
      async addressValidate() {
        return response as never;
      },
    });
    assert.equal(
      await cache.validate(ADDRESS),
      null,
      `fails closed for ${JSON.stringify(response)}`,
    );
    assert.equal(cache.peek(ADDRESS), null);
  }

  const throwing = createAddressValidationCache({
    addressValidate() {
      throw new Error("boom");
    },
  });
  assert.equal(await throwing.validate(ADDRESS), null);

  let rejectCalls = 0;
  const rejecting = createAddressValidationCache({
    async addressValidate() {
      rejectCalls += 1;
      throw { code: "INVALID_INPUT" };
    },
  });
  assert.equal(await rejecting.validate(ADDRESS), null);
  assert.equal(await rejecting.validate(ADDRESS), null);
  assert.equal(rejectCalls, 1, "failure is cached per raw candidate");
  assert.equal(rejecting.has(ADDRESS), true);
});

test("isUsableOwnAddress requires a normalized 64-char kl1 candidate", () => {
  assert.equal(isUsableOwnAddress(ADDRESS), true);
  assert.equal(isUsableOwnAddress(` ${ADDRESS_UPPER} `), true);
  for (const bad of [
    "",
    "   ",
    "not-an-address",
    ADDRESS.slice(0, 63),
    `${ADDRESS}q`,
    `kl1${"b".repeat(61)}`,
    null,
    undefined,
  ]) {
    assert.equal(isUsableOwnAddress(bad), false, String(bad));
  }
});

test("address message routing checks conversationList then local blockList", async () => {
  const calls = { conversationList: 0, blockList: 0, requestList: 0 };
  const core = (options: {
    conversations?: unknown;
    listFail?: boolean;
    blocks?: { address: string }[];
    blockFail?: boolean;
    noBlockList?: boolean;
  } = {}) => {
    const api: Record<string, unknown> = {
      async conversationList() {
        calls.conversationList += 1;
        if (options.listFail) {
          throw { code: "NETWORK" };
        }
        return { conversations: options.conversations ?? [] };
      },
      async requestList() {
        calls.requestList += 1;
        return { requests: [] };
      },
    };
    if (!options.noBlockList) {
      api.blockList = async (request?: { localOnly?: boolean }) => {
        calls.blockList += 1;
        if (request?.localOnly !== true) {
          throw new Error("routing must stay local only");
        }
        if (options.blockFail) {
          throw new Error("local fail");
        }
        return { blocks: options.blocks ?? [] };
      };
    }
    return api as never;
  };
  const conversation = (relation: string) => ({
    address: ADDRESS_UPPER,
    relation,
    unread: 0,
    peerAvatarId: -1,
    peerAvatarSource: "preset",
  });

  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core(),
      target: ADDRESS,
      currentPeerAddress: ADDRESS_UPPER,
    }),
    { kind: "current" },
  );
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core(),
      target: ADDRESS,
      ownAddress: ADDRESS_UPPER,
    }),
    { kind: "self" },
  );
  // A malformed own address is unknown (fail-closed), not self.
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core(),
      target: ADDRESS,
      ownAddress: "not-an-address",
    }),
    { kind: "new", address: ADDRESS },
  );

  // Existing visible conversations from conversationList open directly.
  for (const relation of ["accepted", "requested", "none"] as const) {
    assert.deepEqual(
      await resolveAddressMessageRoute({
        core: core({ conversations: [conversation(relation)] }),
        target: ADDRESS,
      }),
      { kind: "open", address: ADDRESS_UPPER, relation },
    );
  }

  // No conversationList match: a local block hit opens the chat with relation
  // blocked so ChatScreen's existing blocked notice handles presentation.
  const blocked = await resolveAddressMessageRoute({
    core: core({ blocks: [{ address: ADDRESS_UPPER }] }),
    target: ADDRESS,
  });
  assert.deepEqual(blocked, {
    kind: "open",
    address: ADDRESS,
    relation: "blocked",
  });
  assert.ok(calls.blockList > 0);

  // Block list miss, missing command or throw all fail safe to New chat.
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core({ blocks: [{ address: OTHER_ADDRESS }] }),
      target: ADDRESS,
    }),
    { kind: "new", address: ADDRESS },
  );
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core({ noBlockList: true }),
      target: ADDRESS,
    }),
    { kind: "new", address: ADDRESS },
  );
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core({ blockFail: true }),
      target: ADDRESS,
    }),
    { kind: "new", address: ADDRESS },
  );
  // Failed conversationList still consults local blockList, then fails safe.
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core({ listFail: true, blocks: [{ address: ADDRESS }] }),
      target: ADDRESS,
    }),
    { kind: "open", address: ADDRESS, relation: "blocked" },
  );
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: core({ listFail: true, blocks: [] }),
      target: ADDRESS,
    }),
    { kind: "new", address: ADDRESS },
  );
  assert.deepEqual(
    await resolveAddressMessageRoute({
      core: {} as never,
      target: ADDRESS,
    }),
    { kind: "new", address: ADDRESS },
  );

  // Never calls the networked requestList or directoryLookup.
  assert.equal(calls.requestList, 0);
  assert.doesNotMatch(
    codeOnly(messageLinksSource),
    /directoryLookup|requestList/,
  );
});

test("messageLink i18n uses the singular group with exact copy in both locales", () => {
  const en = STRINGS.en.messageLink;
  const zh = STRINGS["zh-Hans"].messageLink;
  assert.equal(en.addressTitle, "Keel address");
  assert.equal(zh.addressTitle, "Keel 地址");
  assert.equal(en.ownAddressNote, "This is your address.");
  assert.equal(zh.ownAddressNote, "这是你的地址。");
  assert.equal(en.sendMessage, "Send message");
  assert.equal(zh.sendMessage, "发消息");
  assert.equal(en.linkTitle, "Open link?");
  assert.equal(zh.linkTitle, "打开链接？");
  assert.equal(en.hostLabel, "Host");
  assert.equal(zh.hostLabel, "主机");
  assert.equal(en.urlLabel, "URL");
  assert.equal(zh.urlLabel, "链接");
  assert.equal(en.open, "Open");
  assert.equal(zh.open, "打开");
  assert.equal(en.copyLink, "Copy link");
  assert.equal(zh.copyLink, "复制链接");
  assert.equal(en.linkCopied, "Link copied.");
  assert.equal(zh.linkCopied, "链接已复制。");
  assert.equal(en.copyLinkFailed, "Couldn’t copy this link.");
  assert.equal(zh.copyLinkFailed, "无法复制此链接。");
  assert.equal(en.openFailed, "Couldn’t open this link. Copy it instead.");
  assert.equal(zh.openFailed, "无法打开此链接，请复制后使用。");
  // Reused keys remain unchanged.
  assert.equal(STRINGS.en.close, "Close");
  assert.equal(STRINGS.en.report.cancel, "Cancel");
  assert.equal(STRINGS.en.profile.copyAddress, "Copy address");
  assert.equal(STRINGS.en.profile.addressCopied, "Address copied.");
  assert.equal(STRINGS.en.profile.copyFailed, "Couldn’t copy the address.");
  // No duplicate keys were added inside messageLink.
  assert.deepEqual(Object.keys(en).sort(), [
    "addressTitle",
    "copyLink",
    "copyLinkFailed",
    "hostLabel",
    "linkCopied",
    "linkTitle",
    "open",
    "openFailed",
    "ownAddressNote",
    "sendMessage",
    "urlLabel",
  ]);
});

test("MessageText uses button role=link, async validation and no navigation", () => {
  assert.match(
    messageTextSource,
    /<button[\s\S]*?className="message-link"[\s\S]*?type="button"[\s\S]*?role="link"/,
  );
  assert.match(messageTextSource, /suppressClick\?\.\(\)/);
  assert.match(messageTextSource, /cache\.validate\(raw\)/);
  assert.match(messageTextSource, /createAddressValidationCache\(core\)/);
  assert.match(messageTextSource, /segment\.kind !== "addressCandidate"/);
  assert.match(
    messageTextSource,
    /typeof canonical !== "string" \|\| canonical\.length === 0/,
  );
  // A cached non-empty canonical settled before the effect is synced locally.
  const peekEffectAt = messageTextSource.indexOf("const cached = cache.peek(raw);");
  assert.ok(peekEffectAt >= 0);
  const peekEffect = messageTextSource.slice(peekEffectAt, peekEffectAt + 560);
  assert.match(
    peekEffect,
    /if \(cached !== undefined\) \{[\s\S]*?if \(typeof cached === "string" && cached\.length > 0\) \{\s*setCanonicals\(\(current\) =>\s*current\[raw\] === cached \? current : \{ \.\.\.current, \[raw\]: cached \},\s*\);\s*\}\s*continue;/,
  );
  assert.doesNotMatch(messageTextSource, /<a\b|href=/i);
  assert.doesNotMatch(
    messageTextSource,
    /window\.open|location\.(href|assign|replace)|window\.location|dangerouslySetInnerHTML/,
  );
  assert.doesNotMatch(messageTextSource, /console\./);
  assert.doesNotMatch(messageLinksSource, /console\./);
  assert.doesNotMatch(codeOnly(messageLinksSource), /directoryLookup/);
  assert.doesNotMatch(
    codeOnly(messageLinksSource),
    /fetch\(|XMLHttpRequest|sendBeacon/,
  );
});

test("MessageLinkSheet shows complete values, copies and opens only through core.openExternal", () => {
  assert.match(sheetSource, /className="sheet-wrap show"/);
  assert.match(sheetSource, /className="sheet sheet-dock message-link-sheet"/);
  assert.match(sheetSource, /className="sheet-handle"/);
  assert.match(sheetSource, /className="sheet-head"/);
  assert.match(sheetSource, /role="dialog"/);
  assert.match(sheetSource, /aria-modal="true"/);
  assert.match(sheetSource, /aria-labelledby="message-link-title"/);
  // Titles, labels and reused buttons/keys.
  assert.match(sheetSource, /t\.messageLink\.addressTitle/);
  assert.match(sheetSource, /t\.messageLink\.linkTitle/);
  assert.match(sheetSource, /t\.messageLink\.hostLabel/);
  assert.match(sheetSource, /t\.messageLink\.urlLabel/);
  assert.match(sheetSource, /t\.messageLink\.sendMessage/);
  assert.match(sheetSource, /t\.messageLink\.open/);
  assert.match(sheetSource, /t\.messageLink\.copyLink/);
  assert.match(sheetSource, /t\.messageLink\.ownAddressNote/);
  assert.match(sheetSource, /t\.close/);
  assert.match(sheetSource, /t\.report\.cancel/);
  assert.match(sheetSource, /t\.profile\.copyAddress/);
  assert.match(sheetSource, /t\.profile\.addressCopied/);
  assert.match(sheetSource, /t\.profile\.copyFailed/);
  assert.match(sheetSource, /t\.messageLink\.linkCopied/);
  assert.match(sheetSource, /t\.messageLink\.copyLinkFailed/);
  assert.match(sheetSource, /t\.messageLink\.openFailed/);
  // Complete values: uppercase display address, URL.host + URL.href selectable.
  assert.match(sheetSource, /displayAddress\(link\.canonical\)/);
  assert.match(sheetSource, /copyAddressText\(link\.canonical\)/);
  assert.match(sheetSource, /copyAddressText\(link\.href\)/);
  assert.match(sheetSource, /className="message-link-value mono"/);
  assert.match(sheetSource, /link\.host/);
  assert.match(sheetSource, /link\.href/);
  assert.match(sheetSource, /className="message-link-error" role="alert"/);
  // Opening goes only through core.openExternal(href).
  assert.match(sheetSource, /const open = core\.openExternal;/);
  assert.match(sheetSource, /await open\.call\(core, link\.href\)/);
  assert.match(sheetSource, /aria-busy=\{busy \? true : undefined\}/);
  assert.doesNotMatch(
    sheetSource,
    /window\.open|location\.(href|assign|replace)|window\.location|<a\b|href=|dangerouslySetInnerHTML/,
  );
  assert.doesNotMatch(sheetSource, /console\./);
  assert.doesNotMatch(sheetSource, /directoryLookup|blockList|resolveBlockedCopy/);
  // No blocked copy in this panel.
  assert.doesNotMatch(sheetSource, /t\.newChat\.blocked|blockedOwn/);
  // Scrim click must not close (no wrapper onClick); only buttons/Esc/back.
  const wrapperStart = sheetSource.indexOf('className="sheet-wrap show"');
  const wrapperEnd = sheetSource.indexOf(">", wrapperStart);
  assert.ok(wrapperStart >= 0 && wrapperEnd > wrapperStart);
  const wrapperOpening = sheetSource.slice(
    sheetSource.lastIndexOf("<div", wrapperStart),
    wrapperEnd + 1,
  );
  assert.doesNotMatch(wrapperOpening, /onClick=/);
  // Own/unknown own address fail-closed: Send only when a usable own address
  // is known and different from the candidate.
  assert.match(
    sheetSource,
    /const hasOwnAddress = isUsableOwnAddress\(ownAddress\);/,
  );
  assert.match(
    sheetSource,
    /const showSendMessage =\s*link\.kind === "address" && hasOwnAddress && !isOwnAddress;/,
  );
  assert.match(sheetSource, /showSendMessage \? \(/);
  assert.match(sheetSource, /className="ghost message-link-cancel"/);
  // Calls are guarded against late results after close/unmount.
  assert.match(sheetSource, /closedRef\.current/);
  assert.match(sheetSource, /mountedRef\.current/);
});

test("ChatScreen wires MessageText for body, caption and outbox and keeps long-press", () => {
  assert.match(chatSource, /import \{ MessageText \} from "\.\/MessageText\.tsx";/);
  assert.match(chatSource, /import \{ MessageLinkSheet \} from "\.\/MessageLinkSheet\.tsx";/);
  assert.equal((chatSource.match(/<MessageText/g) ?? []).length, 3);
  assert.match(chatSource, /renderText=\{\(text\) => \(/);
  assert.match(chatSource, /validation=\{addressValidation\}/);
  assert.match(chatSource, /suppressClick=\{pressSuppressed\}/);
  assert.match(chatSource, /onOpenLink=\{openLinkSheet\}/);
  assert.match(chatSource, /const addressValidation = useMemo\(/);
  // Long-press Copy menu and its press suppression stay intact.
  assert.match(chatSource, /const MESSAGE_LONG_PRESS_MS = 450;/);
  assert.match(chatSource, /function startMessagePress\(/);
  assert.match(chatSource, /function pressSuppressed\(\): boolean/);
  assert.match(
    chatSource,
    /function openLinkSheet\([\s\S]{0,200}if \(pressSuppressed\(\)\) \{\s*return;\s*\}/,
  );
  assert.doesNotMatch(chatSource, /messageMenu\.direction/);
  // Sheet open/close, Cancel initial focus, back priority and edge swipe.
  assert.match(
    chatSource,
    /useDialogFocus\(\s*linkTarget !== null,\s*linkDialogRef,\s*closeLinkSheet,\s*"\.message-link-cancel",\s*\);/,
  );
  assert.match(chatSource, /linkTarget !== null \|\|/);
  const backStart = chatSource.indexOf("platform.subscribeBackButton(() => {");
  assert.ok(backStart >= 0);
  const backEnd = chatSource.indexOf("onBackRef.current();", backStart);
  assert.ok(backEnd > backStart);
  const backBody = chatSource.slice(backStart, backEnd);
  const linkCloseAt = backBody.indexOf("if (linkTargetRef.current)");
  const contactAt = backBody.indexOf("if (contactOpenRef.current)");
  assert.ok(linkCloseAt >= 0 && contactAt > linkCloseAt);
  assert.match(chatSource, /\{linkTarget \? \(\s*<MessageLinkSheet/);
  assert.match(chatSource, /ownAddress=\{ownAddress\}/);
  assert.match(chatSource, /currentPeerAddress=\{address\}/);
  assert.match(chatSource, /onOpenExistingConversation=\{onOpenConversationByAddress\}/);
  assert.match(chatSource, /onNewChatWithAddress=\{onNewChatWithAddress\}/);
  assert.match(chatSource, /onToast=\{setAddressToast\}/);
  assert.match(chatSource, /dialogRef=\{linkDialogRef\}/);
  assert.match(
    chatSource,
    /function closeLinkSheet\(\)[\s\S]{0,280}returnTo\.focus\(\)/,
  );
  assert.doesNotMatch(chatSource, /directoryLookup/);
});

test("OutboxBubble accepts an optional renderText renderer without breaking defaults", () => {
  assert.match(outboxSource, /renderText\?: \(text: string\) => ReactNode;/);
  assert.match(outboxSource, /<div className="body">\{item\.text \?\? ""\}<\/div>/);
  assert.match(outboxSource, /renderText\(item\.text \?\? ""\)/);
  assert.match(outboxSource, /renderText \? renderText\(item\.text\)/);
});

test("AppTabs passes own address/prefill token; NewChat consumes prefill once", () => {
  assert.match(appTabsSource, /const \{ address \} = useSessionView\(\);/);
  assert.match(appTabsSource, /ownAddress=\{address\}/);
  assert.match(appTabsSource, /onOpenConversationByAddress=\{openConversationByAddress\}/);
  assert.match(appTabsSource, /onNewChatWithAddress=\{openNewChatWithAddress\}/);
  assert.match(appTabsSource, /function openNewChatWithAddress\(prefillAddress: string\)/);
  assert.match(
    appTabsSource,
    /openNewChatPage\(current, \{ prefillAddress \}\)/,
  );
  assert.match(appTabsSource, /consumeNewChatPrefill/);
  assert.match(appTabsSource, /function openConversationByAddress\(address: string, relation\?: Relation\)/);
  assert.match(appTabsSource, /prefillAddress=\{page\.prefillAddress\}/);
  assert.match(appTabsSource, /prefillToken=\{page\.prefillToken\}/);
  assert.match(appTabsSource, /onPrefillConsumed=\{consumePrefillToken\}/);

  assert.match(newChatSource, /prefillAddress\?: string;/);
  assert.match(newChatSource, /prefillToken\?: number;/);
  assert.match(newChatSource, /onPrefillConsumed\?: \(\) => void;/);
  assert.match(newChatSource, /displayAddress\(value\)/);
  assert.match(newChatSource, /isAddressCandidate\(value\)/);
  const effectAt = newChatSource.indexOf(
    "const lastPrefillTokenRef = useRef<number | undefined>(undefined);",
  );
  assert.ok(effectAt >= 0);
  const effectEnd = newChatSource.indexOf(
    "}, [prefillAddress, prefillToken, onPrefillConsumed]);",
    effectAt,
  );
  assert.ok(effectEnd > effectAt);
  const prefillEffect = newChatSource.slice(effectAt, effectEnd);
  assert.match(prefillEffect, /prefillToken === lastPrefillTokenRef\.current/);
  assert.match(prefillEffect, /setAddress\(displayAddress\(value\)\)/);
  assert.match(prefillEffect, /setStep\(1\)/);
  assert.match(prefillEffect, /setResolvedAddress\(""\)/);
  assert.match(prefillEffect, /setError\(""\)/);
  assert.match(prefillEffect, /setBusy\(null\)/);
  assert.match(prefillEffect, /onPrefillConsumed\?\.\(\)/);
  assert.doesNotMatch(prefillEffect, /goNext|directoryLookup|focus\(|setStep\(2\)|messageSend/);
  // The input stays editable; the scan effect never clears the field.
  assert.match(newChatSource, /onChange=\{\(event\) => \{\s*setAddress\(event\.target\.value\);/);
  const scanAt = newChatSource.indexOf("if (scannedAddress === null)");
  const scanEnd = newChatSource.indexOf("}, [scannedAddress", scanAt);
  assert.ok(scanAt >= 0 && scanEnd > scanAt);
  assert.doesNotMatch(newChatSource.slice(scanAt, scanEnd), /setAddress\(""\)/);
});

test("openNewChatPage no-arg behavior is unchanged; prefill carries a one-shot token", () => {
  let state = openNewChatPage(initialTabsState());
  assert.deepEqual(state.stacks.chats, [{ kind: "new" }]);
  assert.deepEqual(activePage(state), { kind: "new" });
  assert.equal(openNewChatPage(state), state);

  // Object and string forms both open a prefilled page with a token.
  const fromChat = openChatPage(initialTabsState(), "kl1peer");
  const prefilled = openNewChatPage(fromChat, { prefillAddress: ADDRESS });
  assert.equal(prefilled.active, "chats");
  assert.equal(prefilled.stacks.chats.length, 1);
  const page = prefilled.stacks.chats[0];
  assert.equal(page?.kind, "new");
  assert.equal(page.kind === "new" && page.prefillAddress, ADDRESS);
  assert.equal(page.kind === "new" && typeof page.prefillToken, "number");
  const token1 = page.kind === "new" ? page.prefillToken : undefined;

  const asString = openNewChatPage(fromChat, ADDRESS);
  const stringPage = asString.stacks.chats[0];
  assert.equal(stringPage.kind === "new" && stringPage.prefillAddress, ADDRESS);
  assert.notEqual(
    stringPage.kind === "new" ? stringPage.prefillToken : undefined,
    token1,
    "each prefill open allocates a fresh one-shot token",
  );
  assert.equal(popPage(prefilled, "chats").stacks.chats.length, 0);

  // A new prefill replaces any New page draft with a fresh token, even for
  // the same address.
  const again = openNewChatPage(prefilled, { prefillAddress: ADDRESS });
  assert.equal(again.stacks.chats.length, 1);
  const againPage = again.stacks.chats[0];
  assert.notEqual(
    againPage.kind === "new" ? againPage.prefillToken : undefined,
    token1,
  );

  // No-arg open preserves an existing prefilled New page.
  assert.equal(openNewChatPage(prefilled), prefilled);

  // Consuming clears the token once and keeps the address.
  const consumed = consumeNewChatPrefill(again);
  const consumedPage = consumed.stacks.chats[0];
  assert.equal(consumedPage.kind === "new" && consumedPage.prefillAddress, ADDRESS);
  assert.equal(consumedPage.kind === "new" && consumedPage.prefillToken, undefined);
  assert.equal(consumeNewChatPrefill(consumed), consumed);

  // From another tab or with older chats the stack resets to the new page.
  const fromSettings = openNewChatPage(
    selectTab(initialTabsState(), "settings"),
    { prefillAddress: ADDRESS },
  );
  assert.equal(fromSettings.active, "chats");
  assert.equal(fromSettings.stacks.chats.length, 1);
  const withOlder = pushPage(initialTabsState(), "chats", {
    kind: "chat",
    address: "kl1old",
  });
  const replaced = openNewChatPage(withOlder, { prefillAddress: ADDRESS });
  assert.equal(replaced.stacks.chats.length, 1);
  assert.equal(topPage(replaced, "chats")?.kind, "new");
  assert.match(
    backRouterSource,
    /export function openNewChatPage\(\s*state: TabsState,\s*input: NewChatPrefillOptions,\s*\): TabsState/,
  );
});

test("message link styles use semantic tokens, hit expansion and selectable values", () => {
  assert.match(stylesSource, /\.message-link \{[\s\S]*?color: var\(--accent-ink\)/);
  assert.match(stylesSource, /\.message-link \{[\s\S]*?text-decoration: underline;/);
  assert.match(stylesSource, /\.message-link::after \{[\s\S]*?inset: -10px -3px;/);
  assert.match(stylesSource, /\.message-link:active \{[\s\S]*?background: var\(--accent-dim\)/);
  assert.match(stylesSource, /\.message-link:focus-visible \{[\s\S]*?var\(--focus-ring\)/);
  assert.match(stylesSource, /\.message-link-value \{[\s\S]*?overflow-wrap: anywhere;/);
  assert.match(stylesSource, /\.message-link-error \{[\s\S]*?color: var\(--danger-ink\)/);
  assert.match(stylesSource, /\.message-link-actions > button \{[\s\S]*?min-height: 44px;/);
  // The selectable/contextmenu whitelist includes panel values.
  assert.match(
    keelAppSource,
    /"\.settings-address-value,\.settings-url,\.qr-address,\.message-link-value"/,
  );
  assert.match(
    stylesSource,
    /\.settings-address-value,\s*\.settings-url,\s*\.qr-address,\s*\.message-link-value \{/,
  );
});
