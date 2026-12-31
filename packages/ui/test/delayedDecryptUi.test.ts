import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { PlaintextCache } from "../src/delayedDecrypt/plaintextCache.ts";
import { disconnectedAutoDecryptSetting } from "../src/delayedDecrypt/setting.ts";
import type { AutoDecryptSettingController } from "../src/delayedDecrypt/setting.ts";
import type { RevealedBody } from "../src/delayedDecrypt/types.ts";
import { STRINGS } from "../src/i18n.ts";

const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

async function loadComponents(): Promise<{
  MessageEnvelope: typeof import("../src/delayedDecrypt/MessageEnvelope.tsx").MessageEnvelope;
  MessageBodyGate: typeof import("../src/delayedDecrypt/MessageBodyGate.tsx").MessageBodyGate;
  shouldResetGateReveal: typeof import("../src/delayedDecrypt/MessageBodyGate.tsx").shouldResetGateReveal;
}> {
  const dir = mkdtempSync(join(TEST_DIR, ".tmp-dd-ui-"));
  const outfile = join(dir, "components.mjs");
  try {
    await build({
      stdin: {
        contents: [
          'export { MessageEnvelope } from "../src/delayedDecrypt/MessageEnvelope.tsx";',
          'export { MessageBodyGate, shouldResetGateReveal } from "../src/delayedDecrypt/MessageBodyGate.tsx";',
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

const { MessageEnvelope, MessageBodyGate, shouldResetGateReveal } =
  await loadComponents();

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

class PeekSpyCache extends PlaintextCache {
  peekCalls = 0;

  override peek(...args: Parameters<PlaintextCache["peek"]>) {
    this.peekCalls += 1;
    return super.peek(...args);
  }
}

function fixedSetting(
  enabled: boolean,
  readFailed = false,
  loaded = true,
): AutoDecryptSettingController {
  const state = {
    loaded,
    enabled,
    readFailed,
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

const MESSAGE = {
  id: "m1",
  direction: "in" as const,
  status: "delivered" as const,
  sentAt: 1_700_000_000_000,
  sealed: true,
  clientId: "c1",
  kind: "text" as const,
  text: "TOP-SECRET-BODY",
};

test("section 8 bilingual copy is exact in i18n", () => {
  const en = STRINGS.en;
  const zh = STRINGS["zh-Hans"];
  assert.deepEqual(en.settings.autoDecrypt, {
    label: "Auto-decrypt messages",
    desc: "When off, messages stay sealed until you tap them. Opened messages stay visible until Keel locks or restarts.",
    readFailed: "Couldn’t read this setting. Messages stay sealed for now.",
    saveFailed: "Couldn’t save. Try again.",
  });
  assert.equal(zh.settings.autoDecrypt.label, "自动解密消息");
  assert.equal(
    zh.settings.autoDecrypt.desc,
    "关闭后，消息会保持加密信封，点按后才显示。已打开的消息在 Keel 锁定或重启前保持可见。",
  );
  assert.equal(
    zh.settings.autoDecrypt.readFailed,
    "无法读取此设置。消息暂时保持加密信封。",
  );
  assert.equal(zh.settings.autoDecrypt.saveFailed, "保存失败，请重试。");

  assert.deepEqual(en.chat.envelope, {
    title: "Encrypted message",
    hint: "Tap to show",
    decrypting: "Decrypting…",
    errorTitle: "Couldn’t show this message",
    errorHint: "Tap to try again",
    unavailable: "This message is no longer available.",
    ariaIncoming: "Encrypted incoming message. Tap to show.",
    ariaOutgoing: "Encrypted outgoing message. Tap to show.",
    ariaBusy: "Decrypting message",
    shownLive: "Message shown.",
    errorLive: "Couldn’t show this message. Tap to try again.",
  });
  assert.deepEqual(zh.chat.envelope, {
    title: "加密消息",
    hint: "点按显示",
    decrypting: "正在解密…",
    errorTitle: "无法显示这条消息",
    errorHint: "点按重试",
    unavailable: "这条消息已不可用。",
    ariaIncoming: "收到的加密消息。点按显示。",
    ariaOutgoing: "发出的加密消息。点按显示。",
    ariaBusy: "正在解密消息",
    shownLive: "已显示消息。",
    errorLive: "无法显示这条消息，点按重试。",
  });
  assert.equal(en.requests.envelope.aria, "Encrypted message preview. Tap to show.");
  assert.equal(zh.requests.envelope.aria, "加密消息预览。点按显示。");
});

test("MessageEnvelope SSR renders neutral idle/busy/error/unavailable states", () => {
  const t = STRINGS.en;
  const idle = renderToStaticMarkup(
    createElement(MessageEnvelope, { direction: "in", t }),
  );
  assert.match(idle, /^<button type="button" class="msg-envelope msg-envelope-idle"/);
  assert.match(idle, /aria-label="Encrypted incoming message\. Tap to show\."/);
  assert.match(idle, />Encrypted message</);
  assert.match(idle, />Tap to show</);
  assert.match(idle, /aria-hidden="true"/);
  assert.doesNotMatch(idle, /aria-busy|aria-disabled/);
  assert.equal((idle.match(/<button/g) ?? []).length, 1);
  assert.doesNotMatch(idle, /<button[^>]*>[^]*?<button/);

  const outgoing = renderToStaticMarkup(
    createElement(MessageEnvelope, {
      direction: "out",
      t: STRINGS["zh-Hans"],
    }),
  );
  assert.match(outgoing, /aria-label="发出的加密消息。点按显示。"/);
  assert.match(outgoing, />加密消息</);
  assert.match(outgoing, />点按显示</);

  const busy = renderToStaticMarkup(
    createElement(MessageEnvelope, { direction: "in", state: "busy", t }),
  );
  assert.match(busy, /aria-busy="true"/);
  assert.match(busy, /aria-disabled="true"/);
  assert.match(busy, /aria-label="Decrypting message"/);
  assert.match(busy, />Decrypting…</);
  assert.match(busy, /msg-envelope-busy/);

  const error = renderToStaticMarkup(
    createElement(MessageEnvelope, { direction: "out", state: "error", t }),
  );
  assert.match(
    error,
    /aria-label="Encrypted outgoing message\. Tap to show\. Couldn’t show this message\. Tap to try again\."/,
  );
  assert.match(error, />Couldn’t show this message</);
  assert.match(error, />Tap to try again</);
  assert.match(error, /msg-envelope-error/);
  assert.equal((error.match(/<button/g) ?? []).length, 1);

  const unavailable = renderToStaticMarkup(
    createElement(MessageEnvelope, { direction: "in", state: "unavailable", t }),
  );
  assert.match(unavailable, /^<div class="msg-envelope msg-envelope-unavailable"/);
  assert.doesNotMatch(unavailable, /<button/);
  assert.match(unavailable, />Encrypted message</);
  assert.match(unavailable, />This message is no longer available\.</);
  assert.doesNotMatch(unavailable, /aria-busy|aria-disabled|role="status"/);

  const unavailableWithLive = renderToStaticMarkup(
    createElement(MessageEnvelope, {
      direction: "in",
      state: "unavailable",
      t,
      liveMessage: t.chat.envelope.unavailable,
    }),
  );
  assert.doesNotMatch(unavailableWithLive, /<button/);
  assert.match(
    unavailableWithLive,
    /class="sr-only" role="status" aria-live="polite"/,
  );
  assert.match(unavailableWithLive, />This message is no longer available\.</);
});

test("MessageEnvelope compact, live region, reduced-motion hooks and no body/media leak", () => {
  const t = STRINGS.en;
  const compact = renderToStaticMarkup(
    createElement(MessageEnvelope, { direction: "in", compact: true, t }),
  );
  assert.match(compact, /msg-envelope-compact/);
  assert.match(compact, /aria-label="Encrypted message preview\. Tap to show\."/);
  const compactZh = renderToStaticMarkup(
    createElement(MessageEnvelope, {
      direction: "out",
      compact: true,
      t: STRINGS["zh-Hans"],
    }),
  );
  assert.match(compactZh, /aria-label="加密消息预览。点按显示。"/);

  const withLive = renderToStaticMarkup(
    createElement(MessageEnvelope, {
      direction: "in",
      t,
      liveMessage: t.chat.envelope.shownLive,
    }),
  );
  assert.match(withLive, /class="sr-only" role="status" aria-live="polite"/);
  assert.match(withLive, />Message shown\.</);
  assert.doesNotMatch(compact, /role="status"/);

  const allStates = [
    createElement(MessageEnvelope, { direction: "in", t }),
    createElement(MessageEnvelope, { direction: "out", state: "busy", t }),
    createElement(MessageEnvelope, { direction: "in", state: "error", t }),
    createElement(MessageEnvelope, { direction: "in", state: "unavailable", t }),
    createElement(MessageEnvelope, {
      direction: "in",
      compact: true,
      t,
    }),
  ]
    .map((element) => renderToStaticMarkup(element))
    .join("\n");
  for (const forbidden of [
    "TOP-SECRET",
    "photo",
    "Photo",
    "image",
    "Image",
    "video",
    "Video",
    "voice",
    "Voice",
    "attachment",
    "Attachment",
    "<img",
  ]) {
    assert.ok(
      !allStates.includes(forbidden),
      `envelope output must not expose ${forbidden}`,
    );
  }
  assert.doesNotMatch(
    allStates,
    /font-size[^>]*|style="/,
    "envelope must not inline content styles",
  );

  const envelopeSource = source(
    "../src/delayedDecrypt/MessageEnvelope.tsx",
  );
  assert.match(envelopeSource, /setTimeout\(\(\) => setSpinnerVisible\(true\), 120\)/);
  assert.match(envelopeSource, /if \(state === "busy"\) \{\s*return;\s*\}/);
  assert.doesNotMatch(envelopeSource, /dangerouslySetInnerHTML|console\./);
  assert.doesNotMatch(envelopeSource, /text\?|attachments|localStorage|sessionStorage/);
  assert.match(envelopeSource, /<button[\s\S]*aria-busy=/);
  assert.match(envelopeSource, /<button[\s\S]*aria-label=/);

  const css = source("../src/styles.css");
  assert.match(css, /--envelope-bg: rgba\(233, 244, 242, 0\.08\);/);
  assert.match(css, /--envelope-bg-pressed: rgba\(233, 244, 242, 0\.13\);/);
  assert.match(css, /--envelope-border: rgba\(94, 234, 212, 0\.34\);/);
  assert.equal(
    (css.match(/--envelope-bg: #EAF4F1;/g) ?? []).length,
    2,
    "both light-theme selectors define the envelope surface",
  );
  assert.equal((css.match(/--envelope-border: rgba\(11, 110, 102, 0\.36\);/g) ?? []).length, 2);
  const envelopeCss = css.slice(css.indexOf(".msg-envelope {"));
  assert.match(envelopeCss, /min-width: 196px;/);
  assert.match(envelopeCss, /min-height: 58px;/);
  assert.match(envelopeCss, /padding: 10px 14px 10px 12px;/);
  assert.match(envelopeCss, /border: 1px dashed var\(--envelope-border\);/);
  assert.match(envelopeCss, /border-radius: 16px;/);
  assert.match(envelopeCss, /width: 32px;\s*\n\s*height: 32px;/);
  assert.match(envelopeCss, /\.msg-envelope-error \{\s*border-style: solid;\s*border-color: var\(--warning-ink\);/);
  assert.match(envelopeCss, /\.msg-envelope-compact \{\s*min-width: 0;\s*min-height: 48px;/);
  assert.match(envelopeCss, /\.msg-envelope-compact \{\s*min-width: 0;\s*min-height: 48px;[\s\S]*?border-radius: 14px;/);
  assert.match(envelopeCss, /\.msg-envelope-compact \.msg-envelope-icon \{\s*width: 26px;\s*height: 26px;/);
  assert.match(
    envelopeCss,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.msg-envelope \{\s*transition: none;\s*\}\s*\.msg-envelope-spin \{\s*animation: none;/,
  );
});

test("MessageBodyGate renders children when auto-decrypt is on or cache hits", () => {
  const t = STRINGS.en;
  const cache = new PlaintextCache();
  let revealCalls = 0;
  const countingCore = {
    messageReveal: async () => {
      revealCalls += 1;
      return { id: "m1", kind: "text" as const, text: "x" };
    },
  };

  const autoOn = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core: countingCore,
        t,
        setting: fixedSetting(true),
        cache,
        children: (body: RevealedBody | undefined) =>
          createElement("p", null, body?.text ?? "no-body"),
      },
    ),
  );
  assert.match(autoOn, />TOP-SECRET-BODY</);
  assert.doesNotMatch(autoOn, /msg-envelope/);
  assert.equal(revealCalls, 0);

  cache.remember("kl1peer", "m1", { kind: "text", text: "CACHED-REVEAL" }, { clientId: "c1" });
  const cached = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core: countingCore,
        t,
        setting: fixedSetting(false),
        cache,
        children: (body: RevealedBody | undefined) =>
          createElement("p", null, body?.text ?? "no-body"),
      },
    ),
  );
  assert.match(cached, />CACHED-REVEAL</);
  assert.doesNotMatch(cached, /msg-envelope/);
  assert.doesNotMatch(cached, /TOP-SECRET-BODY/);
  assert.equal(revealCalls, 0);

  const system = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: { ...MESSAGE, id: "sys", sealed: false, undecodable: true },
        core: countingCore,
        t,
        setting: fixedSetting(false),
        cache: new PlaintextCache(),
        system: true,
        children: (body: RevealedBody | undefined) =>
          createElement("p", null, body ? body.text : "system-notice"),
      },
    ),
  );
  assert.match(system, />system-notice</);
  assert.doesNotMatch(system, /msg-envelope/);
  assert.equal(revealCalls, 0);
});

test("MessageBodyGate keeps sealed unknown raw rows behind the envelope and passes revealed unknown kinds through plain", () => {
  const t = STRINGS.en;
  const unknownKind = { kind: "unknown" as const, innerKind: 99 };
  const core = {
    messageReveal: async () => ({ id: "m1", kind: "text" as const, text: "x" }),
  };
  let childRendered = false;
  const sealedRawUnknown = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: {
          id: "m1",
          direction: "in",
          status: "delivered",
          sentAt: 1_700_000_000_000,
          sealed: true,
          kind: unknownKind,
        },
        core,
        t,
        setting: fixedSetting(false),
        cache: new PlaintextCache(),
        children: (body: RevealedBody | undefined) => {
          childRendered = true;
          return createElement("p", null, body?.text ?? "LEAKED");
        },
      },
    ),
  );
  assert.equal(childRendered, false);
  assert.match(sealedRawUnknown, /class="msg-envelope msg-envelope-idle"/);
  assert.doesNotMatch(sealedRawUnknown, /LEAKED/);

  // A cached reveal with an unknown inner kind must reach the plain branch so
  // ChatScreen can swap in the upgrade system notice.
  const cache = new PlaintextCache();
  cache.remember("kl1peer", "m1", { kind: unknownKind });
  const revealedUnknown = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: {
          id: "m1",
          direction: "in",
          status: "delivered",
          sentAt: 1_700_000_000_000,
          sealed: true,
          kind: "text",
        },
        core,
        t,
        setting: fixedSetting(false),
        cache,
        children: (body: RevealedBody | undefined) =>
          createElement(
            "p",
            null,
            body && typeof body.kind === "object"
              ? `unknown:${body.kind.innerKind}`
              : "known",
          ),
      },
    ),
  );
  assert.match(revealedUnknown, /unknown:99/);
  assert.doesNotMatch(revealedUnknown, /msg-envelope/);

  const autoUnknown = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: {
          id: "m1",
          direction: "in",
          status: "delivered",
          sentAt: 1_700_000_000_000,
          sealed: false,
          kind: unknownKind,
        },
        core,
        t,
        setting: fixedSetting(true),
        cache: new PlaintextCache(),
        children: (body: RevealedBody | undefined) =>
          createElement(
            "p",
            null,
            body && typeof body.kind === "object"
              ? `unknown:${body.kind.innerKind}`
              : "known",
          ),
      },
    ),
  );
  assert.match(autoUnknown, /unknown:99/);
  assert.doesNotMatch(autoUnknown, /msg-envelope/);
});

test("MessageBodyGate renders sealed envelope and never auto-reveals when off/failed", async () => {
  const t = STRINGS.en;
  let revealCalls = 0;
  const core = {
    messageReveal: async () => {
      revealCalls += 1;
      return { id: "m1", kind: "text" as const, text: "x" };
    },
  };
  let childRendered = false;
  const markup = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core,
        t,
        setting: fixedSetting(false),
        cache: new PlaintextCache(),
        children: (body: RevealedBody | undefined) => {
          childRendered = true;
          return createElement("p", null, body?.text ?? "LEAKED");
        },
      },
    ),
  );
  await Promise.resolve();
  assert.equal(childRendered, false);
  assert.equal(revealCalls, 0);
  assert.match(markup, /class="msg-envelope msg-envelope-idle"/);
  assert.match(markup, /aria-label="Encrypted incoming message\. Tap to show\."/);
  assert.doesNotMatch(markup, /TOP-SECRET-BODY|LEAKED/);
  assert.doesNotMatch(markup, /<p>/);
  assert.match(markup, /role="status" aria-live="polite"/);

  const readFailed = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core,
        t,
        setting: fixedSetting(true, true),
        cache: new PlaintextCache(),
        children: "LEAKED",
      },
    ),
  );
  assert.match(readFailed, /msg-envelope/);
  assert.doesNotMatch(readFailed, /TOP-SECRET-BODY|LEAKED/);
  assert.equal(revealCalls, 0);

  const disconnected = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core,
        t,
        cache: new PlaintextCache(),
        children: "LEAKED",
      },
    ),
  );
  assert.match(disconnected, /msg-envelope/);
  assert.doesNotMatch(disconnected, /LEAKED/);
  assert.equal(disconnectedAutoDecryptSetting.getState().enabled, false);
  assert.equal(disconnectedAutoDecryptSetting.getState().readFailed, true);
  assert.equal(
    disconnectedAutoDecryptSetting.getState(),
    disconnectedAutoDecryptSetting.getState(),
  );

  const compact = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core,
        t,
        setting: fixedSetting(false),
        cache: new PlaintextCache(),
        compact: true,
        children: "LEAKED",
      },
    ),
  );
  assert.match(compact, /msg-envelope-compact/);
  assert.match(compact, /aria-label="Encrypted message preview\. Tap to show\."/);
  assert.doesNotMatch(compact, /TOP-SECRET-BODY|LEAKED/);

  const gateSource = source("../src/delayedDecrypt/MessageBodyGate.tsx");
  assert.doesNotMatch(gateSource, /useState|console\.|localStorage|sessionStorage/);
  assert.doesNotMatch(gateSource, /dangerouslySetInnerHTML/);
  assert.match(
    gateSource,
    /useEffect\(\(\) => \{\s*controller\.reset\(\);\s*\}, \[address, message\.id, autoDecrypt, controller\]\);/,
  );
  assert.equal(
    (gateSource.match(/controller\.reveal\(\)/g) ?? []).length,
    1,
    "reveal must only be wired to the tap handler",
  );
  assert.match(gateSource, /onReveal=\{\(\) => \{\s*void controller\.reveal\(\);\s*\}\}/);
  assert.match(
    gateSource,
    /const autoDecrypt =\s*settingState\.loaded && settingState\.enabled && !settingState\.readFailed;/,
  );
  assert.match(
    gateSource,
    /const cached = autoDecrypt\s*\?\s*undefined\s*:\s*cache\.peek\(address, message\.id, message\.clientId\);/,
  );
  assert.match(gateSource, /<MessageEnvelope[\s\S]*?state=\{revealState\.phase\}/);
  assert.match(gateSource, /revealState\.announcement/);
  assert.match(gateSource, /const onRevealedRef = useRef\(onRevealed\);/);
  assert.match(gateSource, /onRevealedRef\.current = onRevealed;/);
  assert.match(
    gateSource,
    /onRevealed: \(\) => \{\s*onRevealedRef\.current\?\.\(\);\s*\},/,
  );
  assert.match(
    gateSource,
    /\[address, message\.id, message\.clientId, core, cache, t\],/,
  );
  assert.doesNotMatch(
    gateSource,
    /\[address, message\.id, message\.clientId, core, cache, t, onRevealed\]/,
  );
  assert.match(
    gateSource,
    /if \(\s*shouldResetGateReveal\(\{\s*previousMode,\s*mode: visibility\.mode,\s*phase: revealState\.phase,\s*epochChanged,\s*\}\)\s*\) \{\s*controller\.reset\(\);\s*\}/,
  );
  assert.match(
    gateSource,
    /\[cacheEpoch, visibility\.mode, revealState\.phase, controller\]/,
  );
  assert.match(
    gateSource,
    /const cacheBacked =\s*visibility\.mode === "plain" && visibility\.source === "cache";/,
  );
  assert.match(
    gateSource,
    /if \(cacheBacked\) \{\s*cache\.touch\(address, message\.id, message\.clientId\);\s*\}/,
  );
});

test("MessageBodyGate stays sealed until settings load and does not peek cache when on", () => {
  const t = STRINGS.en;
  let revealCalls = 0;
  const core = {
    messageReveal: async () => {
      revealCalls += 1;
      return { id: "m1", kind: "text" as const, text: "x" };
    },
  };
  let childRendered = false;
  const unloadedCache = new PeekSpyCache();
  const unloaded = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core,
        t,
        setting: fixedSetting(true, false, false),
        cache: unloadedCache,
        children: (body: RevealedBody | undefined) => {
          childRendered = true;
          return createElement("p", null, body?.text ?? "LEAKED");
        },
      },
    ),
  );
  assert.equal(childRendered, false);
  assert.equal(revealCalls, 0);
  assert.match(unloaded, /class="msg-envelope msg-envelope-idle"/);
  assert.doesNotMatch(unloaded, /TOP-SECRET-BODY|LEAKED|<p>/);

  const onCache = new PeekSpyCache();
  onCache.remember(
    "kl1peer",
    "m1",
    { kind: "text", text: "CACHED" },
    { clientId: "c1" },
  );
  const autoOn = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core,
        t,
        setting: fixedSetting(true),
        cache: onCache,
        children: (body: RevealedBody | undefined) =>
          createElement("p", null, body?.text ?? "no-body"),
      },
    ),
  );
  assert.match(autoOn, />TOP-SECRET-BODY</);
  assert.equal(onCache.peekCalls, 0, "auto-decrypt on must not read cache");

  const offCache = new PeekSpyCache();
  offCache.remember(
    "kl1peer",
    "m1",
    { kind: "text", text: "CACHED" },
    { clientId: "c1" },
  );
  const off = renderToStaticMarkup(
    createElement(
      MessageBodyGate,
      {
        address: "kl1peer",
        message: MESSAGE,
        core,
        t,
        setting: fixedSetting(false),
        cache: offCache,
        children: (body: RevealedBody | undefined) =>
          createElement("p", null, body?.text ?? "no-body"),
      },
    ),
  );
  assert.match(off, />CACHED</);
  assert.ok(offCache.peekCalls >= 1, "off path reads the cache");
  assert.equal(revealCalls, 0);
});

test("shouldResetGateReveal covers cache clear/eviction and busy resets", () => {
  // Cache clear while a reveal is busy: epoch advances -> reset immediately.
  assert.equal(
    shouldResetGateReveal({
      previousMode: "envelope",
      mode: "envelope",
      phase: "busy",
      epochChanged: true,
    }),
    true,
  );
  // LRU eviction/clear returns a plain row to the envelope -> drop the stale
  // "shown" announcement.
  assert.equal(
    shouldResetGateReveal({
      previousMode: "plain",
      mode: "envelope",
      phase: "idle",
      epochChanged: false,
    }),
    true,
  );
  // Envelope -> plain from a successful reveal keeps the live announcement.
  assert.equal(
    shouldResetGateReveal({
      previousMode: "envelope",
      mode: "plain",
      phase: "idle",
      epochChanged: false,
    }),
    false,
  );
  // Normal busy/error within the envelope are not reset by unrelated renders.
  assert.equal(
    shouldResetGateReveal({
      previousMode: "envelope",
      mode: "envelope",
      phase: "busy",
      epochChanged: false,
    }),
    false,
  );
  assert.equal(
    shouldResetGateReveal({
      previousMode: "plain",
      mode: "plain",
      phase: "error",
      epochChanged: false,
    }),
    true,
  );
  assert.equal(
    shouldResetGateReveal({
      previousMode: "system",
      mode: "envelope",
      phase: "idle",
      epochChanged: false,
    }),
    true,
  );
});
