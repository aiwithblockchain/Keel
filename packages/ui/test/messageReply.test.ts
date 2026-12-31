import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Message, MessageRevealResponse } from "@keel/contracts";

import { createRevealClient } from "../src/delayedDecrypt/revealClient.ts";
import { PlaintextCache } from "../src/delayedDecrypt/plaintextCache.ts";
import { revealedBodyFromFields } from "../src/delayedDecrypt/types.ts";
import type { AutoDecryptSettingController } from "../src/delayedDecrypt/setting.ts";
import { STRINGS } from "../src/i18n.ts";

const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

async function loadComponents(): Promise<{
  QuoteBlock: typeof import("../src/QuoteBlock.tsx").QuoteBlock;
  canReply: typeof import("../src/QuoteBlock.tsx").canReply;
  collapseQuoteText: typeof import("../src/QuoteBlock.tsx").collapseQuoteText;
  quoteSender: typeof import("../src/QuoteBlock.tsx").quoteSender;
  quoteSummary: typeof import("../src/QuoteBlock.tsx").quoteSummary;
  quoteTargetAvailable: typeof import("../src/QuoteBlock.tsx").quoteTargetAvailable;
  MessageDetails: typeof import("../src/MessageDetails.tsx").MessageDetails;
  MessageBodyGate: typeof import("../src/delayedDecrypt/MessageBodyGate.tsx").MessageBodyGate;
  bundledPlaintextCache: import("../src/delayedDecrypt/plaintextCache.ts").PlaintextCache;
}> {
  const dir = mkdtempSync(join(TEST_DIR, ".tmp-reply-ui-"));
  const outfile = join(dir, "components.mjs");
  try {
    await build({
      stdin: {
        contents: [
          'export { QuoteBlock, canReply, collapseQuoteText, quoteSender, quoteSummary, quoteTargetAvailable } from "../src/QuoteBlock.tsx";',
          'export { MessageDetails } from "../src/MessageDetails.tsx";',
          'export { MessageBodyGate } from "../src/delayedDecrypt/MessageBodyGate.tsx";',
          'export { plaintextCache as bundledPlaintextCache } from "../src/delayedDecrypt/plaintextCache.ts";',
        ].join("\n"),
        resolveDir: TEST_DIR,
        loader: "ts",
      },
      outfile,
      bundle: true,
      format: "esm",
      platform: "node",
      logLevel: "silent",
      external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const {
  QuoteBlock,
  canReply,
  collapseQuoteText,
  quoteSender,
  quoteSummary,
  quoteTargetAvailable,
  MessageDetails,
  MessageBodyGate,
  bundledPlaintextCache,
} = await loadComponents();

const source = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const chat = source("ChatScreen.tsx");
const details = source("MessageDetails.tsx");
const outbox = source("OutboxBubble.tsx");
const quoteBlock = source("QuoteBlock.tsx");
const styles = source("styles.css");
const t = STRINGS.en;
const zh = STRINGS["zh-Hans"];

function fixedSetting(enabled: boolean): AutoDecryptSettingController {
  const state = {
    loaded: true,
    enabled,
    readFailed: false,
    saving: false,
    saveFailed: false,
  };
  return {
    getState: () => state,
    subscribe: () => () => undefined,
    load: async () => state,
    setEnabled: async () => false,
  };
}

const PEER = "peer-address";
const TARGET: Message = {
  id: "target-1",
  address: PEER,
  direction: "in",
  status: "delivered",
  kind: "text",
  sentAt: Date.UTC(2026, 11, 31, 10, 0),
  text: "first line\nsecond   line",
};
const SELF_TARGET: Message = {
  ...TARGET,
  id: "target-self",
  direction: "out",
  status: "sent",
  text: "mine",
};

test("canReply rejects expired, undecodable and unknown inner rows", () => {
  assert.equal(canReply({ status: "sending", kind: "text" }), true);
  assert.equal(canReply({ status: "failed", kind: "media" }), true);
  assert.equal(canReply({ status: "sent" }), true);
  assert.equal(canReply({ status: "expired", kind: "text" }), false);
  assert.equal(canReply({ status: "sent", kind: "text", undecodable: true }), false);
  assert.equal(
    canReply({
      status: "sent",
      kind: { kind: "unknown", innerKind: 99 },
    }),
    false,
  );
});

test("quote helpers collapse newlines and summarize text and media", () => {
  assert.equal(collapseQuoteText("  a\n\n b\t c  "), "a b c");
  assert.equal(quoteSummary(TARGET, t), "first line second line");
  assert.equal(
    quoteSummary(
      {
        ...TARGET,
        kind: "media",
        attachments: [
          {
            attachmentId: "a1",
            kind: "image",
            mime: "image/jpeg",
            plaintextSize: 10,
            mediaId: "media-1",
          },
        ],
        text: "  my\ncaption ",
      },
      t,
    ),
    "Photo · my caption",
  );
  assert.equal(
    quoteSummary(
      {
        ...TARGET,
        kind: "media",
        attachments: [
          {
            attachmentId: "a2",
            kind: "voice",
            mime: "audio/mp4",
            plaintextSize: 10,
            mediaId: "media-2",
            durationMs: 1000,
          },
        ],
        text: undefined,
      },
      zh,
    ),
    "语音",
  );
  assert.equal(
    quoteSummary(
      {
        ...TARGET,
        kind: "media",
        attachments: [
          {
            attachmentId: "a3",
            kind: "voice",
            mime: "audio/mp4",
            plaintextSize: 10,
            mediaId: "media-3",
          },
        ],
        text: "voice caption",
      },
      t,
    ),
    "Voice · voice caption",
  );
  assert.equal(quoteSender(TARGET, PEER, "Note", "Nick", t), "Note");
  assert.equal(quoteSender(TARGET, PEER, undefined, "Nick", t), "Nick");
  assert.equal(quoteSender(SELF_TARGET, PEER, "Note", "Nick", t), "You");
  assert.equal(quoteSender(SELF_TARGET, PEER, "Note", "Nick", zh), "您");
});

test("quote availability rejects missing, unrevealed, expired and unknown targets", () => {
  assert.equal(quoteTargetAvailable(undefined, true), false);
  assert.equal(quoteTargetAvailable(TARGET), true);
  assert.equal(quoteTargetAvailable({ ...TARGET, sealed: true }), false);
  assert.equal(quoteTargetAvailable(TARGET, false), false);
  assert.equal(quoteTargetAvailable(TARGET, true), true);
  assert.equal(
    quoteTargetAvailable({ ...TARGET, status: "expired" }, true),
    false,
  );
  assert.equal(
    quoteTargetAvailable({ ...TARGET, undecodable: true }, true),
    false,
  );
  assert.equal(
    quoteTargetAvailable(
      { ...TARGET, kind: { kind: "unknown", innerKind: 3 } },
      true,
    ),
    false,
  );
  assert.equal(quoteTargetAvailable({ ...TARGET, text: "   " }, true), false);
  assert.equal(
    quoteTargetAvailable({ ...TARGET, kind: "media", text: undefined }, true),
    false,
  );
});

test("QuoteBlock SSR renders sender, summary, unavailable placeholder and is inert", () => {
  const peer = renderToStaticMarkup(
    createElement(QuoteBlock, {
      replyTo: TARGET.id,
      target: TARGET,
      revealed: true,
      address: PEER,
      peerNote: "Alice",
      t,
    }),
  );
  assert.match(peer, /^<blockquote class="msg-quote" aria-label="Quoted message from Alice">/);
  assert.match(peer, /<span class="msg-quote-sender">Alice<\/span>/);
  assert.match(peer, /<span class="msg-quote-text">first line second line<\/span>/);
  assert.doesNotMatch(peer, /tabindex|role=|onclick|<button/i);

  const self = renderToStaticMarkup(
    createElement(QuoteBlock, {
      replyTo: SELF_TARGET.id,
      target: SELF_TARGET,
      revealed: true,
      address: PEER,
      t: zh,
    }),
  );
  assert.match(self, /aria-label="引用 您 的消息"/);
  assert.match(self, />您<\/span>/);

  const implicit = renderToStaticMarkup(
    createElement(QuoteBlock, {
      replyTo: TARGET.id,
      target: TARGET,
      address: PEER,
      peerNote: "Alice",
      t,
    }),
  );
  assert.match(implicit, /aria-label="Quoted message from Alice"/);
  assert.match(implicit, /first line second line/);

  const missing = renderToStaticMarkup(
    createElement(QuoteBlock, {
      replyTo: "missing",
      address: PEER,
      t,
    }),
  );
  assert.match(
    missing,
    /^<blockquote class="msg-quote unavailable" aria-label="Quoted message unavailable">/,
  );
  assert.match(missing, />Quoted message unavailable<\/span>/);
  assert.doesNotMatch(missing, /msg-quote-sender/);

  const sealed = renderToStaticMarkup(
    createElement(QuoteBlock, {
      replyTo: TARGET.id,
      target: { ...TARGET, sealed: true, text: undefined },
      revealed: false,
      address: PEER,
      t,
    }),
  );
  assert.match(sealed, /msg-quote unavailable/);
  assert.match(sealed, /Quoted message unavailable/);
  assert.doesNotMatch(sealed, /first line|Alice/);

  assert.equal(
    renderToStaticMarkup(
      createElement(QuoteBlock, { address: PEER, t }),
    ),
    "",
  );
  assert.doesNotMatch(quoteBlock, /tabIndex|onClick|onKeyDown|role="button"/);
});

test("MessageDetails SSR renders Reply, Copy and the shared quote block", () => {
  const core = {
    messageReveal: async (): Promise<MessageRevealResponse> => {
      throw { code: "NOT_FOUND" };
    },
  };
  const html = renderToStaticMarkup(
    createElement(MessageDetails, {
      message: {
        id: "reply-1",
        address: PEER,
        direction: "in",
        status: "delivered",
        kind: "text",
        sentAt: Date.UTC(2026, 11, 31, 12, 0),
        text: "reply body",
        replyTo: TARGET.id,
      },
      address: PEER,
      ownAddress: "self-address",
      peerNote: "Alice",
      t,
      locale: "en",
      core,
      setting: fixedSetting(true),
      downloads: {},
      copyText: "reply body",
      copyError: "",
      toast: "",
      quoteTarget: TARGET,
      quoteRevealed: true,
      onBack() {},
      onReply() {},
      onCopy() {},
      dialogRef: { current: null },
    }),
  );
  assert.match(html, /<blockquote class="msg-quote" aria-label="Quoted message from Alice">/);
  assert.match(html, /first line second line/);
  assert.match(html, />reply body</);
  const replyAt = html.indexOf("detail-btn primary");
  const copyAt = html.indexOf("detail-btn secondary");
  assert.ok(replyAt >= 0 && copyAt > replyAt);
  assert.match(html, />Reply</);
  assert.match(html, />Copy message</);
  assert.doesNotMatch(html, /detail-btn primary disabled/);
  assert.doesNotMatch(html, /detail-btn secondary" type="button" disabled/);

  const expired = renderToStaticMarkup(
    createElement(MessageDetails, {
      message: {
        id: "expired-1",
        address: PEER,
        direction: "out",
        status: "expired",
        kind: "text",
        sentAt: Date.UTC(2026, 11, 31, 12, 0),
        text: "old",
      },
      address: PEER,
      t,
      locale: "en",
      core,
      setting: fixedSetting(true),
      downloads: {},
      copyText: "",
      copyError: "",
      toast: "",
      onBack() {},
      onReply() {},
      onCopy() {},
      dialogRef: { current: null },
    }),
  );
  assert.match(expired, /class="detail-btn primary disabled" type="button" disabled="" aria-disabled="true"/);
  assert.match(expired, /class="detail-btn secondary" type="button" disabled="" aria-disabled="true"/);
});

test("MessageDetails hides the quote behind a sealed outer envelope until revealed", () => {
  const core = {
    messageReveal: async (): Promise<MessageRevealResponse> => {
      throw { code: "NOT_FOUND" };
    },
  };
  const sealedMessage: Message = {
    id: "sealed-reply",
    address: PEER,
    direction: "in",
    status: "delivered",
    kind: "text",
    sentAt: Date.UTC(2026, 11, 31, 12, 0),
    sealed: true,
  };
  const base = {
    message: sealedMessage,
    address: PEER,
    peerNote: "Alice",
    t,
    locale: "en",
    core,
    setting: fixedSetting(false),
    downloads: {},
    copyText: "",
    copyError: "",
    toast: "",
    quoteTarget: TARGET,
    quoteRevealed: true,
    onBack() {},
    onReply() {},
    onCopy() {},
    dialogRef: { current: null },
  };
  bundledPlaintextCache.clearAll();
  const hidden = renderToStaticMarkup(createElement(MessageDetails, base));
  assert.match(hidden, /msg-envelope/);
  assert.doesNotMatch(hidden, /msg-quote|first line/);
  assert.match(hidden, /detail-btn secondary" type="button" disabled="" aria-disabled="true"/);

  bundledPlaintextCache.remember(PEER, sealedMessage.id, {
    kind: "text",
    text: "reply body",
    replyTo: TARGET.id,
  });
  try {
    const revealed = renderToStaticMarkup(
      createElement(MessageDetails, { ...base, copyText: "reply body" }),
    );
    assert.match(revealed, /msg-quote/);
    assert.match(revealed, /first line second line/);
    assert.match(revealed, />reply body</);
  } finally {
    bundledPlaintextCache.clearAll();
  }
});

test("MessageDetails renders a revealed unknown inner once without a duplicate foot time", () => {
  const core = {
    messageReveal: async (): Promise<MessageRevealResponse> => {
      throw { code: "NOT_FOUND" };
    },
  };
  bundledPlaintextCache.clearAll();
  bundledPlaintextCache.remember(PEER, "unknown-1", {
    kind: { kind: "unknown", innerKind: 99 },
  });
  try {
    const html = renderToStaticMarkup(
      createElement(MessageDetails, {
        message: {
          id: "unknown-1",
          address: PEER,
          direction: "in",
          status: "delivered",
          kind: "text",
          sealed: true,
          sentAt: Date.UTC(2026, 11, 31, 12, 0),
        },
        address: PEER,
        t,
        locale: "en",
        core,
        setting: fixedSetting(false),
        downloads: {},
        copyText: "",
        copyError: "",
        toast: "",
        onBack() {},
        onReply() {},
        onCopy() {},
        dialogRef: { current: null },
      }),
    );
    assert.match(html, /msg system msg-unknown/);
    assert.equal((html.match(/class="msg-time"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /class="foot"/);
  } finally {
    bundledPlaintextCache.clearAll();
  }
});

test("delayed decrypt paths preserve replyTo and cache clears discard it", async () => {
  assert.equal(
    revealedBodyFromFields({ kind: "text", text: "hi", replyTo: "target-1" }).replyTo,
    "target-1",
  );
  assert.equal(
    "replyTo" in revealedBodyFromFields({ kind: "text", text: "hi" }),
    false,
  );

  const client = createRevealClient({
    core: {
      messageReveal: async () => ({
        id: "m1",
        kind: "text",
        text: "revealed",
        replyTo: "target-1",
      }),
    },
    getEpoch: () => 0,
  });
  const outcome = await client.reveal({ address: PEER, messageId: "m1" });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.status === "ok" && outcome.body.replyTo, "target-1");

  const plain = createRevealClient({
    core: {
      messageReveal: async () => ({ id: "m2", kind: "text", text: "plain" }),
    },
    getEpoch: () => 0,
  });
  const noRef = await plain.reveal({ address: PEER, messageId: "m2" });
  assert.equal(noRef.status, "ok");
  assert.equal(noRef.status === "ok" && "replyTo" in noRef.body, false);

  const cache = new PlaintextCache();
  cache.remember(PEER, "m1", { kind: "text", text: "x", replyTo: "target-1" });
  assert.equal(cache.peek(PEER, "m1")?.replyTo, "target-1");
  const epoch = cache.epoch;
  cache.clearAll();
  assert.equal(cache.peek(PEER, "m1"), undefined);
  assert.ok(cache.epoch > epoch);
});

test("MessageBodyGate passes replyTo through plain and cached bodies", () => {
  const plain = renderToStaticMarkup(
    createElement(MessageBodyGate, {
      address: PEER,
      message: { ...TARGET, replyTo: "target-0" },
      core: { messageReveal: async () => { throw { code: "NOT_FOUND" }; } },
      t,
      setting: fixedSetting(true),
      children: (body: { replyTo?: string } | undefined) =>
        createElement("span", null, `reply:${body?.replyTo ?? "none"}`),
    }),
  );
  assert.match(plain, /reply:target-0/);

  const cache = new PlaintextCache();
  cache.remember(PEER, "sealed-1", {
    kind: "text",
    text: "shown",
    replyTo: "target-9",
  });
  const cached = renderToStaticMarkup(
    createElement(MessageBodyGate, {
      address: PEER,
      message: {
        ...TARGET,
        id: "sealed-1",
        sealed: true,
        text: undefined,
      },
      core: { messageReveal: async () => { throw { code: "NOT_FOUND" }; } },
      t,
      setting: fixedSetting(false),
      cache,
      children: (body: { replyTo?: string; text?: string } | undefined) =>
        createElement(
          "span",
          null,
          `${body?.text ?? "none"}:${body?.replyTo ?? "none"}`,
        ),
    }),
  );
  assert.match(cached, /shown:target-9/);
});

test("ChatScreen reply state wiring covers menu, bar, send paths and cleanup", () => {
  assert.match(chat, /const \[replyTargetId, setReplyTargetId\] = useState<string \| null>\(null\);/);
  assert.match(chat, /function startReplyFromMenu\(message: Message\) \{\s*if \(!canReply\(message\)\) \{\s*return;\s*\}\s*setReplyTargetId\(message\.id\);\s*closeMessageMenu\(\);\s*draftRef\.current\?\.focus\(\);\s*\}/);
  assert.match(chat, /function startReplyFromDetails\(message: Message\) \{\s*if \(!canReply\(message\)\) \{\s*return;\s*\}\s*closeDetails\(\);\s*setReplyTargetId\(message\.id\);\s*draftRef\.current\?\.focus\(\);\s*\}/);
  assert.match(chat, /const messageMenuReplyable = messageMenuMessage\s*\? canReply\(messageMenuMessage\)\s*: false;/);
  assert.match(
    chat,
    /disabled=\{!messageMenuReplyable\}\s*\n\s*aria-disabled=\{!messageMenuReplyable \? "true" : undefined\}/,
  );
  assert.match(chat, /const replyTarget = replyTargetId\s*\? messageMap\.get\(replyTargetId\)\s*: undefined;/);
  assert.match(chat, /const replyTargetAvailable =[\s\S]{0,220}quoteTargetAvailable\(replyTarget, quoteTargetRevealed\(replyTarget\)\)/);
  assert.match(chat, /className=\{`composer-reply\$\{\s*replyTargetAvailable \? "" : " unavailable"\s*\}`\}\s*\n\s*role="group"/);
  assert.match(chat, /aria-label=\{t\.chat\.cancelReply\}/);
  assert.match(chat, /<path d="m6 6 12 12M18 6 6 18" \/>/);
  assert.match(
    chat,
    /onClick=\{\(\) => \{\s*setReplyTargetId\(null\);\s*draftRef\.current\?\.focus\(\);\s*\}\}/,
  );
  assert.match(chat, /\{replyTargetAvailable \? \(\s*<span className="composer-reply-sender">\{replySender\}<\/span>\s*\) : null\}/);
  assert.match(chat, /\{replyTargetAvailable\s*\? replySummary\s*: t\.chat\.replyUnavailable\}/);

  assert.match(
    chat,
    /submitTextToQueue\(outboxQueue, addressRef\.current, text, \{\s*replyTo: replyTargetId \?\? undefined,\s*\}\)/,
  );
  assert.match(chat, /setDraft\(""\);\s*setReplyTargetId\(null\);/);
  assert.match(chat, /const replyTo = replyTargetId \?\? undefined;/);
  assert.match(chat, /\.\.\.\(index === 0 && replyTo \? \{ replyTo \} : \{\}\)/);
  assert.match(chat, /if \(firstSucceeded\) \{\s*setReplyTargetId\(null\);\s*\}/);
  assert.equal((chat.match(/\.\.\.\(replyTargetId \? \{ replyTo: replyTargetId \} : \{\}\)/g) ?? []).length, 3);
  assert.match(
    chat,
    /if \(\s*!submitTextToQueue\(outboxQueue, addressRef\.current, text, \{\s*replyTo: replyTargetId \?\? undefined,\s*\}\)\s*\) \{\s*textInFlight\.current = false;\s*setDraft\(text\);\s*setSendError\(t\.chat\.sendFailed\);\s*return;\s*\}\s*setDraft\(""\);\s*setReplyTargetId\(null\);/,
  );
  assert.match(chat, /if \(item\.state === "failed"\) \{\s*outboxQueue\.discard\(item\.id\);\s*setSendError\(t\.chat\.attachFailed\);\s*return;\s*\}\s*setReplyTargetId\(null\);/);
  assert.match(chat, /if \(item\.state === "failed"\) \{\s*outboxQueue\.discard\(item\.id\);\s*setSendError\(t\.chat\.voiceSendFailed\);\s*return;\s*\}\s*setReplyTargetId\(null\);/);

  const clear = chat.slice(
    chat.indexOf("const clearReceiptOverlay = useCallback"),
    chat.indexOf("const scheduleReceiptRefresh = useCallback"),
  );
  assert.match(clear, /setReplyTargetId\(null\);/);
  assert.match(clear, /setDetailsTarget\(null\);/);
  assert.match(clear, /setMessageMenuTarget\(null\);/);
  assert.match(clear, /setCopyError\(""\);/);
  assert.match(clear, /setSendError\(""\);/);
  assert.match(chat, /detailsTarget\?\.id \?\? "",\s*replyTargetId \?\? "",/);
  assert.match(chat, /replyTargetId !== null \|\|\s*detailsTarget !== null;/);
  const clearer = chat.slice(
    chat.indexOf("return registerAddressDraftClearer(address, () => {"),
    chat.indexOf("}, () => ({\n      revision: draftClearRevisionRef.current,"),
  );
  assert.match(clearer, /setReplyTargetId\(null\);/);
  assert.match(clearer, /setDetailsTarget\(null\);/);
  assert.match(clearer, /setMessageMenuTarget\(null\);/);
  assert.match(clearer, /setCopyError\(""\);/);
  assert.match(clearer, /setSendError\(""\);/);
  assert.match(chat, /detailsTargetRef\.current = null;\s*setReplyTargetId\(null\);\s*setSendError\(""\);/);
});

test("ChatScreen and MessageDetails wire shared QuoteBlock, details reply and toast suppression", () => {
  assert.match(chat, /import \{\s*QuoteBlock,\s*ReplyIcon,\s*canReply,\s*quoteSender,\s*quoteSummary,\s*quoteTargetAvailable,\s*\} from "\.\/QuoteBlock\.tsx";/);
  assert.match(chat, /const detailsQuoteTarget = detailsMessage\?\.replyTo\s*\? messageMap\.get\(detailsMessage\.replyTo\)\s*: undefined;/);
  assert.match(chat, /const detailsQuoteRevealed = quoteTargetRevealed\(detailsQuoteTarget\);/);
  assert.match(chat, /\{body\?\.replyTo \? \(\s*<QuoteBlock\s+replyTo=\{body\.replyTo\}\s+target=\{messageMap\.get\(body\.replyTo\)\}/);
  assert.match(chat, /quoteTarget=\{\s*item\.replyTo \? messageMap\.get\(item\.replyTo\) : undefined\s*\}/);
  assert.match(chat, /quoteRevealed=\{\s*item\.replyTo\s*\? quoteTargetRevealed\(messageMap\.get\(item\.replyTo\)\)\s*: false\s*\}/);
  assert.match(chat, /onBack=\{\(\) => closeDetails\(\)\}/);
  assert.match(chat, /onReply=\{\(\) => \{\s*if \(detailsMessage\) \{\s*startReplyFromDetails\(detailsMessage\);\s*\}\s*\}\}/);
  assert.match(chat, /\{messageToast && !detailsTarget \? \(/);
  assert.match(outbox, /import \{ QuoteBlock \} from "\.\/QuoteBlock\.tsx";/);
  assert.match(outbox, /\{item\.replyTo \? \(\s*<QuoteBlock\s+replyTo=\{item\.replyTo\}/);

  assert.match(details, /import \{ QuoteBlock, ReplyIcon, canReply \} from "\.\/QuoteBlock\.tsx";/);
  assert.match(details, /const replyTo = body\?\.replyTo \?\? message\.replyTo;/);
  assert.match(details, /\{replyTo \? \(\s*<QuoteBlock\s+replyTo=\{replyTo\}\s+target=\{quoteTarget\}/);
  assert.match(details, /const replyable = canReply\(message\);/);
  assert.match(details, /const canCopy = copyText\.trim\(\)\.length > 0;/);
  assert.match(
    details,
    /className=\{`detail-btn primary\$\{replyable \? "" : " disabled"\}`\}\s*\n\s*type="button"\s*\n\s*disabled=\{!replyable\}\s*\n\s*aria-disabled=\{!replyable \? "true" : undefined\}\s*\n\s*onClick=\{onReply\}/,
  );
  assert.match(
    details,
    /onRevealed=\{\(\) => \{\s*requestAnimationFrame\(\(\) => \{\s*bubbleRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*\}\);\s*\}\}/,
  );
  assert.match(details, /tabIndex=\{-1\}/);
  const unknownBranch = details.slice(
    details.indexOf("renderedKind !== undefined &&"),
    details.indexOf("const attachment: MessageAttachment"),
  );
  assert.doesNotMatch(unknownBranch, /className="foot"/);
  assert.match(chat, /detailsTargetRef\.current = \{ id: message\.id \};\s*setDetailsTarget\(\{ id: message\.id \}\);/);
  assert.match(chat, /function closeDetails\([\s\S]{0,120}detailsTargetRef\.current = null;\s*setDetailsTarget\(null\);/);
});

test("reply and quote styles match the hifi spec and token policy", () => {
  assert.match(styles, /^\.msg-quote \{[^}]*margin: 0 0 7px;[^}]*padding-left: 9px;[^}]*border-left: 3px solid var\(--accent-ink\);/m);
  assert.match(styles, /^\.msg-quote-sender \{[^}]*white-space: nowrap;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;/m);
  assert.match(styles, /^\.msg-quote-text \{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/m);
  assert.match(styles, /^\.msg\.me \.msg-quote \{[^}]*border-left-color: var\(--on-accent\);/m);
  assert.match(styles, /^\.msg\.me \.msg-quote-sender \{[^}]*color: var\(--on-accent\);[^}]*font-weight: 700;/m);
  assert.match(styles, /\.msg\.me:has\(\.msg-media\):not\(:has\(> \.msg-caption\)\):not\(:has\(> \.msg-quote\)\)/);
  assert.match(styles, /^\.composer-reply \{[^}]*flex-basis: 100%;[^}]*order: -1;[^}]*min-height: 48px;[^}]*border-radius: 14px;[^}]*background: var\(--surface\);/m);
  assert.match(styles, /^:root\[data-theme="light"\] \.composer-reply \{[^}]*background: var\(--surface-2\);/m);
  assert.match(styles, /^\.composer-reply-cancel \{[^}]*width: 44px;[^}]*height: 44px;/m);
  assert.match(styles, /^\.composer-reply-cancel svg \{[^}]*width: 18px;[^}]*height: 18px;/m);
  assert.match(styles, /^\.detail-btn\.primary \{[^}]*background: var\(--accent\);[^}]*color: var\(--on-accent\);/m);
  assert.match(styles, /^\.detail-btn\.primary\.disabled,\s*\.detail-btn\.primary:disabled \{[^}]*background: var\(--surface-2\);[^}]*color: var\(--text-muted\);[^}]*opacity: 1;/m);
  assert.match(styles, /^\.detail-actions \{[^}]*flex-direction: column;[^}]*gap: 8px;/m);
});
