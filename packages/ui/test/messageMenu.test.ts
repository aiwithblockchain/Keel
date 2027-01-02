import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MESSAGE_MENU_GAP,
  MESSAGE_MENU_MARGIN,
  MESSAGE_MENU_WIDTH,
  estimateMessageMenuHeight,
  placeMessageMenu,
  readMenuViewport,
} from "../src/messageMenu.ts";
import { STRINGS } from "../src/i18n.ts";

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const chatSource = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

const VIEWPORT = { width: 393, height: 852 };

test("menu width is the frozen 184px multi-row card and the height estimate is 48n+8", () => {
  assert.equal(MESSAGE_MENU_WIDTH, 184);
  assert.equal(MESSAGE_MENU_GAP, 4);
  assert.equal(MESSAGE_MENU_MARGIN, 12);
  assert.equal(estimateMessageMenuHeight(1), 56);
  assert.equal(estimateMessageMenuHeight(2), 104);
  assert.equal(estimateMessageMenuHeight(3), 152);
  assert.equal(estimateMessageMenuHeight(4), 200);
  // Defensive: non-positive/non-finite counts degrade to the container alone.
  assert.equal(estimateMessageMenuHeight(0), 8);
  assert.equal(estimateMessageMenuHeight(-2), 8);
  assert.equal(estimateMessageMenuHeight(Number.NaN), 8);
});

test("long-press menu floats above the bubble, centered and clamped", () => {
  const anchor = { top: 420, bottom: 480, left: 80, width: 150, height: 60 };
  const pos = placeMessageMenu(anchor, VIEWPORT, { itemCount: 2 });
  assert.equal(pos.top, 420 - MESSAGE_MENU_GAP - 104);
  assert.equal(pos.left, 80 + 75 - MESSAGE_MENU_WIDTH / 2);
  assert.ok(pos.left >= MESSAGE_MENU_MARGIN);
  assert.ok(
    pos.left + MESSAGE_MENU_WIDTH <= VIEWPORT.width - MESSAGE_MENU_MARGIN,
  );
});

test("long-press menu drops below near the top and clamps sideways", () => {
  const nearTop = placeMessageMenu(
    { top: 40, bottom: 100, left: 300, width: 80, height: 60 },
    VIEWPORT,
    { itemCount: 2 },
  );
  assert.equal(nearTop.top, 100 + MESSAGE_MENU_GAP);
  assert.equal(
    nearTop.left,
    VIEWPORT.width - MESSAGE_MENU_WIDTH - MESSAGE_MENU_MARGIN,
  );

  // Near the bottom it moves above; the left edge stays inside the margin.
  const nearBottom = placeMessageMenu(
    { top: 760, bottom: 820, left: 0, width: 100, height: 60 },
    VIEWPORT,
    { itemCount: 2 },
  );
  assert.equal(nearBottom.top, 760 - MESSAGE_MENU_GAP - 104);
  assert.equal(nearBottom.left, MESSAGE_MENU_MARGIN);
});

test("default estimate uses one row when no item count is supplied", () => {
  const pos = placeMessageMenu(
    { top: 420, bottom: 480, left: 80, width: 150, height: 60 },
    VIEWPORT,
  );
  assert.equal(pos.top, 420 - MESSAGE_MENU_GAP - 56);
});

test("measured width and height override the estimate and row count", () => {
  const pos = placeMessageMenu(
    { top: 420, bottom: 480, left: 80, width: 150, height: 60 },
    VIEWPORT,
    { width: 200, height: 140, itemCount: 4 },
  );
  assert.equal(pos.top, 420 - MESSAGE_MENU_GAP - 140);
  assert.equal(pos.left, 80 + 75 - 100);
});

test("menu taller than the viewport is capped inside the margins", () => {
  const short = { width: 393, height: 200 };
  // maxHeight = 200 - 24 = 176, below space = 188 - (60 + 4) = 124 < 176.
  const pos = placeMessageMenu(
    { top: 10, bottom: 60, left: 100, width: 120, height: 50 },
    short,
    { itemCount: 4 },
  );
  assert.equal(pos.top, MESSAGE_MENU_MARGIN);
  assert.ok(pos.top >= MESSAGE_MENU_MARGIN);
  assert.ok(pos.top + 176 <= short.height - MESSAGE_MENU_MARGIN);
});

test("a zero-sized anchor is treated as missing and centered", () => {
  const centered = placeMessageMenu(
    { top: 0, bottom: 0, left: 0, width: 0, height: 0 },
    VIEWPORT,
  );
  assert.equal(centered.top, (VIEWPORT.height - 56) / 2);
  assert.equal(centered.left, (VIEWPORT.width - MESSAGE_MENU_WIDTH) / 2);
});

test("a viewport shorter than the margins yields a zero-height clamped menu", () => {
  const tiny = { width: 393, height: 20 };
  const centered = placeMessageMenu(null, tiny);
  assert.equal(centered.top, MESSAGE_MENU_MARGIN);
  assert.equal(centered.left, (tiny.width - MESSAGE_MENU_WIDTH) / 2);

  const anchored = placeMessageMenu(
    { top: 5, bottom: 10, left: 100, width: 120, height: 5 },
    tiny,
    { itemCount: 4 },
  );
  assert.equal(anchored.top, MESSAGE_MENU_MARGIN);
});

test("measured size larger than the visible viewport is truncated to maxWidth/maxHeight", () => {
  const viewport = { width: 200, height: 100 };
  const pos = placeMessageMenu(
    { top: 20, bottom: 30, left: 100, width: 100, height: 10 },
    viewport,
    { width: 300, height: 300, itemCount: 4 },
  );
  // maxWidth = 200 - 24 = 176, maxHeight = 100 - 24 = 76.
  assert.equal(pos.left, MESSAGE_MENU_MARGIN);
  assert.equal(pos.top, MESSAGE_MENU_MARGIN);
  assert.ok(pos.top + 76 <= viewport.height - MESSAGE_MENU_MARGIN);
});

test("narrow 320px viewports keep the menu inside the horizontal margins", () => {
  const narrow = { width: 320, height: 568 };
  const pos = placeMessageMenu(
    { top: 200, bottom: 260, left: 150, width: 160, height: 60 },
    narrow,
    { itemCount: 2 },
  );
  assert.equal(pos.left, narrow.width - MESSAGE_MENU_WIDTH - MESSAGE_MENU_MARGIN);
  assert.ok(pos.left >= MESSAGE_MENU_MARGIN);
  assert.ok(pos.left + MESSAGE_MENU_WIDTH <= narrow.width - MESSAGE_MENU_MARGIN);
});

test("extreme narrow viewports never produce a negative width or left", () => {
  for (const width of [24, 20, 12, 0]) {
    const viewport = { width, height: 500 };
    const pos = placeMessageMenu(
      { top: 200, bottom: 260, left: 10, width: 20, height: 60 },
      viewport,
      { itemCount: 2 },
    );
    assert.ok(Number.isFinite(pos.left), `width=${width}`);
    assert.ok(pos.left >= MESSAGE_MENU_MARGIN, `width=${width}`);
  }
  // 100px wide: maxWidth = 76, menu 76, left clamps to the 12px margin.
  const small = placeMessageMenu(
    { top: 200, bottom: 260, left: 10, width: 20, height: 60 },
    { width: 100, height: 500 },
    { itemCount: 2 },
  );
  assert.equal(small.left, MESSAGE_MENU_MARGIN);
});

test("visible viewport offsets shift anchors and the returned position", () => {
  // Keyboard pan / landscape: visible area starts 300px down the layout
  // viewport. The bubble sits at layout y=360..420, i.e. visible y=60..120.
  const viewport = { width: 393, height: 500, top: 300, left: 0 };
  const pos = placeMessageMenu(
    { top: 360, bottom: 420, left: 100, width: 150, height: 60 },
    viewport,
    { itemCount: 2 },
  );
  // No room above in the visible area (60 - 4 - 104 < 12); drops below it.
  assert.equal(pos.top, 300 + (120 + MESSAGE_MENU_GAP));
  // Anchor center x = 175; 175 - 92 = 83.
  assert.equal(pos.left, 83);

  // Horizontal offset: anchor conversion subtracts it, the result adds it
  // back, so the layout-space answer stays the same as without the offset.
  const shifted = { width: 393, height: 852, top: 0, left: 20 };
  const posShifted = placeMessageMenu(
    { top: 420, bottom: 480, left: 100, width: 150, height: 60 },
    shifted,
    { itemCount: 2 },
  );
  assert.equal(posShifted.left, 20 + 63);
  assert.equal(posShifted.top, 420 - MESSAGE_MENU_GAP - 104);
});

test("missing anchor centers the menu inside the visible viewport", () => {
  const centered = placeMessageMenu(null, VIEWPORT);
  assert.equal(centered.top, (VIEWPORT.height - 56) / 2);
  assert.equal(centered.left, (VIEWPORT.width - MESSAGE_MENU_WIDTH) / 2);

  const offset = placeMessageMenu(null, {
    width: 393,
    height: 852,
    top: 40,
    left: 10,
  }, { itemCount: 2 });
  assert.equal(offset.top, 40 + (852 - 104) / 2);
  assert.equal(offset.left, 10 + (393 - MESSAGE_MENU_WIDTH) / 2);
});

test("readMenuViewport prefers the raw visualViewport", () => {
  const reading = readMenuViewport({
    visualViewport: { width: 390, height: 700, offsetTop: 12, offsetLeft: 4 },
    innerWidth: 393,
    innerHeight: 852,
  });
  assert.deepEqual(reading, {
    width: 390,
    height: 700,
    top: 12,
    left: 4,
    ready: true,
  });
});

test("readMenuViewport resets non-finite or non-numeric viewport offsets to zero", () => {
  assert.deepEqual(
    readMenuViewport({
      visualViewport: {
        width: 390,
        height: 700,
        offsetTop: Number.NaN,
        offsetLeft: Number.POSITIVE_INFINITY,
      },
      innerWidth: 393,
      innerHeight: 852,
    }),
    { width: 390, height: 700, top: 0, left: 0, ready: true },
  );
  assert.deepEqual(
    readMenuViewport({
      visualViewport: {
        width: 390,
        height: 700,
        offsetTop: "12" as unknown as number,
        offsetLeft: undefined,
      },
    }),
    { width: 390, height: 700, top: 0, left: 0, ready: true },
  );
});

test("readMenuViewport falls back to innerWidth/innerHeight when visualViewport is invalid", () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const reading = readMenuViewport({
      visualViewport: {
        width: bad,
        height: bad,
        offsetTop: 6,
        offsetLeft: 2,
      },
      innerWidth: 393,
      innerHeight: 852,
    });
    assert.deepEqual(
      reading,
      { width: 393, height: 852, top: 6, left: 2, ready: true },
      `bad=${String(bad)}`,
    );
  }
});

test("readMenuViewport then falls back to the previous valid reading", () => {
  const reading = readMenuViewport(
    {
      visualViewport: { width: 0, height: Number.NaN, offsetTop: 0, offsetLeft: 0 },
      innerWidth: 0,
      innerHeight: -5,
    },
    { width: 300, height: 500 },
  );
  assert.deepEqual(reading, {
    width: 300,
    height: 500,
    top: 0,
    left: 0,
    ready: true,
  });
});

test("readMenuViewport without visualViewport uses inner sizes and zero offsets", () => {
  assert.deepEqual(
    readMenuViewport({ innerWidth: 400, innerHeight: 800 }),
    { width: 400, height: 800, top: 0, left: 0, ready: true },
  );
  assert.deepEqual(readMenuViewport({ visualViewport: null, innerWidth: 400 }), {
    width: 400,
    height: 0,
    top: 0,
    left: 0,
    ready: false,
  });
});

test("readMenuViewport reports unknown dimensions as 0 so callers omit CSS vars", () => {
  const none = readMenuViewport(
    { visualViewport: { width: 0, height: 0 }, innerWidth: 0, innerHeight: 0 },
    { width: 0, height: 0 },
  );
  assert.deepEqual(none, { width: 0, height: 0, top: 0, left: 0, ready: false });
  assert.deepEqual(readMenuViewport(undefined), {
    width: 0,
    height: 0,
    top: 0,
    left: 0,
    ready: false,
  });
  // A single unknown dimension keeps ready=false for deferred positioning.
  const half = readMenuViewport({
    visualViewport: { width: 390, height: 0, offsetTop: 0, offsetLeft: 0 },
    innerWidth: 393,
    innerHeight: 0,
  });
  assert.equal(half.width, 390);
  assert.equal(half.height, 0);
  assert.equal(half.ready, false);
});

test("the frosted menu card keeps its design tokens", () => {
  assert.match(
    styles,
    /^\.msg-menu-layer \{[^}]*position: fixed;[^}]*inset: 0;/m,
  );
  const card = styles.match(/^\.msg-menu \{[^}]*\}/m)?.[0] ?? "";
  assert.match(card, /position: fixed/);
  assert.match(card, /border-radius: 22px/);
  assert.match(card, /background: var\(--menu-glass-bg\)/);
  assert.match(card, /backdrop-filter: blur\(28px\)/);
  assert.match(card, /-webkit-backdrop-filter: blur\(28px\)/);
  // No timestamp header or divider: the card holds action rows only.
  assert.doesNotMatch(styles, /\.msg-menu-time\b/);
  assert.doesNotMatch(styles, /^\.msg-menu-list \{[^}]*border-top/m);
  assert.match(
    styles,
    /^\.msg-menu-item svg \{[^}]*width: 20px;[^}]*height: 20px;/m,
  );
});

test("the chat screen still renders the shared floating menu shell", () => {
  assert.match(chatSource, /placeMessageMenu\(/);
  assert.match(chatSource, /className="msg-menu"/);
  assert.match(chatSource, /className="msg-menu-item"/);
  assert.match(chatSource, /role="menuitem"/);
  assert.doesNotMatch(chatSource, /msg-menu-time/);
});

test("the stylesheet matches the frozen multi-row menu spec", () => {
  const card = styles.match(/^\.msg-menu \{[^}]*\}/m)?.[0] ?? "";
  assert.match(card, /width: max-content/);
  assert.match(
    card,
    /min-width: min\(var\(--msg-menu-width, 184px\), calc\(var\(--msg-menu-vw, 100vw\) - 24px\)\)/,
  );
  assert.match(card, /max-width: calc\(var\(--msg-menu-vw, 100vw\) - 24px\)/);
  assert.match(
    card,
    /max-height: calc\(var\(--msg-menu-vh, var\(--keel-vv-height, 100dvh\)\) - 24px\)/,
  );
  assert.match(card, /overflow-y: auto/);
  assert.match(card, /overflow-wrap: anywhere/);
  assert.match(card, /padding: 4px 0/);
  assert.match(card, /display: flex/);
  assert.match(card, /flex-direction: column/);

  const list = styles.match(/^\.msg-menu-list \{[^}]*\}/m)?.[0] ?? "";
  assert.match(list, /display: flex/);
  assert.match(list, /flex-direction: column/);
  // Frozen hifi HTML has no row gap: four rows are 4*48 + 8 padding + 2
  // border = 202px. The 4px gap is the anchor gap (MESSAGE_MENU_GAP).
  assert.doesNotMatch(list, /gap:/);
  assert.match(list, /min-width: 0/);

  const item = styles.match(/^\.msg-menu-item \{[^}]*\}/m)?.[0] ?? "";
  assert.match(item, /position: relative/);
  assert.match(item, /gap: 10px/);
  assert.match(item, /min-height: 48px/);
  assert.match(item, /padding: 0 16px/);
  assert.match(item, /border-radius: 0/);
  assert.match(item, /font-size: 16px/);
  assert.match(item, /font-weight: 500/);
  assert.match(item, /line-height: 1\.3/);
  assert.match(item, /text-align: left/);

  const icon = styles.match(/^\.msg-menu-item svg \{[^}]*\}/m)?.[0] ?? "";
  assert.match(icon, /width: 20px/);
  assert.match(icon, /height: 20px/);
  assert.match(icon, /color: var\(--text-muted\)/);

  const label = styles.match(/^\.msg-menu-item \.label \{[^}]*\}/m)?.[0] ?? "";
  assert.match(label, /min-width: 0/);
  assert.match(label, /overflow-wrap: anywhere/);

  const divider =
    styles.match(/^\.msg-menu-item \+ \.msg-menu-item::before \{[^}]*\}/m)?.[0] ??
    "";
  assert.match(divider, /content: ""/);
  assert.match(divider, /position: absolute/);
  assert.match(divider, /top: 0/);
  assert.match(divider, /height: 1px/);
  assert.match(divider, /left: 16px/);
  assert.match(divider, /right: 16px/);
  assert.match(divider, /background: var\(--menu-glass-border\)/);
  assert.match(divider, /pointer-events: none/);

  const error = styles.match(/^\.msg-menu \.report-error \{[^}]*\}/m)?.[0] ?? "";
  assert.match(error, /border-top: 1px solid var\(--menu-glass-border\)/);
  assert.match(error, /padding: 6px 16px 8px/);
  assert.match(error, /border-radius: 0/);
  assert.match(error, /color: var\(--danger-ink\)/);
  assert.match(error, /white-space: normal/);
  assert.match(error, /overflow-wrap: anywhere/);
});

test("stage C menu offers Reply, Copy, Info and Copy address only on inbound persisted rows", () => {
  assert.match(chatSource, /function messageMenuItemCount\(\s*target: MessageMenuTarget,\s*effectiveMessage: Message \| null,\s*\): number \{\s*if \(target\.kind !== "message"\) \{\s*return 1 \+ \(target\.item\.kind === "image" \? 1 : 0\);\s*\}\s*return \(\s*\(target\.message\.direction === "in" \? 4 : 3\) \+\s*\(isImageMenuTarget\(target, effectiveMessage\) \? 1 : 0\)\s*\);\s*\}/);
  assert.match(chatSource, /\{messageMenuTarget \? \(/);
  assert.doesNotMatch(chatSource, /\{messageMenu \? \(/);
  assert.match(
    chatSource,
    /const messageMenuInbound =\s*messageMenuTarget\?\.kind === "message" &&\s*messageMenuTarget\.message\.direction === "in";/,
  );
  const menu = chatSource.slice(
    chatSource.indexOf("{messageMenuTarget ? ("),
    chatSource.indexOf("{headerMenu ? ("),
  );
  assert.match(menu, /\{messageMenuInbound \? \(/);
  assert.match(menu, /void copyAddressInMenu\(\)/);
  assert.match(menu, /\{t\.profile\.copyAddress\}/);
  assert.match(menu, /\{t\.chat\.reply\}/);
  assert.match(menu, /\{t\.report\.copy\}/);
  assert.match(menu, /\{t\.chat\.info\}/);
  assert.ok(menu.indexOf("{t.chat.reply}") < menu.indexOf("{t.report.copy}"));
  assert.ok(menu.indexOf("{t.report.copy}") < menu.indexOf("{t.chat.info}"));
  assert.ok(
    menu.indexOf("{t.chat.info}") < menu.indexOf("{t.profile.copyAddress}"),
  );
  assert.doesNotMatch(menu, /t\.chat\.messageDetails/);
  assert.doesNotMatch(menu, /t\.report\.report|setReportTarget/);
  assert.equal(menu.match(/role="menuitem"/g)?.length, 5);
  assert.match(
    menu,
    /disabled=\{!messageMenuReplyable\}\s*\n\s*aria-disabled=\{!messageMenuReplyable \? "true" : undefined\}/,
  );

  const unknownNotice = chatSource.slice(
    chatSource.indexOf('className="msg system msg-unknown"'),
    chatSource.indexOf('className="msg system msg-unknown"') + 320,
  );
  assert.match(unknownNotice, /t\.chat\.unknownMessage/);
  assert.doesNotMatch(
    unknownNotice,
    /onPointerDown|onContextMenu|startMessagePress|openMessageMenu/,
  );

  const copy = chatSource.slice(
    chatSource.indexOf("async function copyMessage(message: Message)"),
    chatSource.indexOf("/** A URL the bubble could show now"),
  );
  assert.match(copy, /if \(!text\.trim\(\)\) \{\s*closeMessageMenu\(\);\s*return;\s*\}/);
  assert.match(copy, /await clipboard\.writeText\(text\);\s*closeMessageMenu\(\);\s*setMessageToast\(t\.report\.messageCopied\);/);
  assert.match(copy, /catch \{\s*setCopyError\(t\.report\.copyFailed\);\s*\}/);
});

test("copy address in the menu toasts and closes on success, alerts inline otherwise", () => {
  const fn = chatSource.slice(
    chatSource.indexOf("async function copyAddressInMenu()"),
    chatSource.indexOf("async function copyMessage(message: Message)"),
  );
  assert.match(fn, /const outcome = await copyAddressText\(address\);/);
  assert.match(
    fn,
    /if \(outcome === "copied"\) \{\s*closeMessageMenu\(\);\s*setAddressToast\(t\.profile\.addressCopied\);\s*\} else \{\s*setCopyError\(t\.profile\.copyFailed\);\s*\}/,
  );
  assert.doesNotMatch(fn, /setMessageToast/);
  const elsePart = fn.slice(fn.indexOf("} else {"));
  assert.doesNotMatch(elsePart, /setAddressToast/);
  // The header menu keeps its existing copy action.
  assert.match(
    chatSource,
    /async function copyPeerAddress\(\): Promise<void> \{\s*const outcome = await copyAddressText\(address\);\s*setAddressToast\(/,
  );
});

test("optimistic outbox bubbles only offer Copy through the shared menu", () => {
  const outboxSource = readFileSync(
    new URL("../src/OutboxBubble.tsx", import.meta.url),
    "utf8",
  );
  assert.match(outboxSource, /export interface OutboxBubbleMenu/);
  assert.match(outboxSource, /menu\?: OutboxBubbleMenu;/);
  assert.match(outboxSource, /tabIndex=\{menu \? 0 : undefined\}/);
  assert.match(outboxSource, /aria-haspopup=\{menu \? "dialog" : undefined\}/);
  assert.match(outboxSource, /aria-expanded=\{menu \? menu\.expanded : undefined\}/);
  assert.match(outboxSource, /onContextMenu=\{menu\?\.onContextMenu\}/);
  assert.match(outboxSource, /onKeyDown=\{menu\?\.onKeyDown\}/);
  assert.match(outboxSource, /onPointerDown=\{menu\?\.onPointerDown\}/);
  assert.doesNotMatch(outboxSource, /copyAddress|t\.chat\.reply|t\.chat\.info|msg-menu-item/);

  assert.match(chatSource, /function copyOutboxMessage\(item: OutboxItem\) \{\s*const text = item\.text \?\? "";/);
  assert.match(chatSource, /void copyOutboxMessage\(messageMenuTarget\.item\)/);
  const outboxCopy = chatSource.slice(
    chatSource.indexOf("async function copyOutboxMessage(item: OutboxItem)"),
    chatSource.indexOf("// Copy address from the message menu:"),
  );
  assert.match(
    outboxCopy,
    /if \(!text\.trim\(\)\) \{\s*closeMessageMenu\(\);\s*return;\s*\}/,
  );
  assert.match(
    outboxCopy,
    /await clipboard\.writeText\(text\);\s*closeMessageMenu\(\);\s*setMessageToast\(t\.report\.messageCopied\);/,
  );
  assert.match(outboxCopy, /catch \{\s*setCopyError\(t\.report\.copyFailed\);\s*\}/);
  const outboxElse = outboxCopy.slice(outboxCopy.indexOf("} catch {"));
  assert.doesNotMatch(outboxElse, /closeMessageMenu|setMessageToast/);
  assert.match(
    chatSource,
    /function startOutboxPress\(\s*item: OutboxItem,\s*event: ReactPointerEvent<HTMLDivElement>,\s*\) \{\s*startLongPress\(event, \(trigger\) => openOutboxMenu\(item, trigger\)\);\s*\}/,
  );
  assert.match(chatSource, /onPointerDown: \(event\) => startOutboxPress\(item, event\)/);
  assert.match(chatSource, /openOutboxMenu\(item, event\.currentTarget\)/);
  assert.match(
    chatSource,
    /expanded:\s*messageMenuTarget\?\.kind === "outbox" &&\s*messageMenuTarget\.item\.id === item\.id,/,
  );
  // A long press on an outbox image must not also open the viewer.
  const outboxImage = chatSource.slice(
    chatSource.indexOf("onOpenImage={(entry) => {"),
    chatSource.indexOf("onOpenImage={(entry) => {") + 520,
  );
  assert.match(outboxImage, /if \(pressSuppressed\(\)\) \{\s*return;\s*\}/);
  assert.match(outboxImage, /openViewerEntries\(/);
});

test("menu positioning follows the raw visualViewport and writes one inline layout state", () => {
  const open = chatSource.slice(
    chatSource.indexOf("function openMessageMenuTarget("),
    chatSource.indexOf("function openMessageMenu("),
  );
  assert.match(open, /const active = document\.activeElement;/);
  assert.match(
    open,
    /if \(active instanceof HTMLElement && isEditableElement\(active\)\) \{\s*active\.blur\(\);\s*\}/,
  );
  assert.match(open, /setMenuLayout\(readMessageMenuLayout\(anchor, target\)\)/);
  assert.match(chatSource, /readMenuViewport\(window, lastMenuViewportRef\.current\)/);
  assert.doesNotMatch(chatSource, /--keel-vv-height|--keel-vv-top/);
  assert.doesNotMatch(chatSource, /\.setProperty\(/);

  assert.match(chatSource, /style=\{messageMenuStyle\}/);
  const style = chatSource.slice(
    chatSource.indexOf("const messageMenuStyle: CSSProperties | undefined"),
    chatSource.indexOf("return (", chatSource.indexOf("const messageMenuStyle: CSSProperties | undefined")),
  );
  assert.match(style, /top: menuLayout\.top,\s*left: menuLayout\.left,/);
  assert.match(
    style,
    /menuLayout\.vw > 0\s*\? \{ "--msg-menu-vw": `\$\{menuLayout\.vw\}px` \}/,
  );
  assert.match(
    style,
    /menuLayout\.vh > 0\s*\? \{ "--msg-menu-vh": `\$\{menuLayout\.vh\}px` \}/,
  );

  assert.match(chatSource, /const width = dialog\.offsetWidth;\s*const height = dialog\.offsetHeight;/);
  assert.match(
    chatSource,
    /\.\.\.\(width > 0 \? \{ width \} : \{\}\),\s*\.\.\.\(height > 0 \? \{ height \} : \{\}\),\s*itemCount: messageMenuItemCount\(\s*messageMenuTarget,\s*effectiveMessageForMenuTarget\(messageMenuTarget\),\s*\),/,
  );
  assert.match(chatSource, /new ResizeObserver\(schedule\)/);
  assert.match(
    chatSource,
    /viewport\?\.addEventListener\("resize", schedule\);\s*viewport\?\.addEventListener\("scroll", schedule\);\s*window\.addEventListener\("resize", schedule\);\s*window\.addEventListener\("scroll", schedule, true\);/,
  );
  assert.match(
    chatSource,
    /rect\.bottom <= reading\.top \|\|\s*rect\.top >= reading\.top \+ reading\.height \|\|\s*rect\.right <= reading\.left \|\|\s*rect\.left >= reading\.left \+ reading\.width/,
  );
  assert.match(
    chatSource,
    /if \(outside\) \{\s*closeMessageMenu\(\{ restoreFocus: false \}\);\s*return;\s*\}/,
  );
});

test("message menu defers focus, restores it without scrolling and keeps the press guards", () => {
  assert.match(
    chatSource,
    /useDialogFocus\(\s*messageMenuTarget !== null,\s*messageDialogRef,\s*closeMessageMenu,\s*'\[role="menuitem"\]:not\(\[disabled\]\)',\s*\{ deferInitialFocus: true, focusOptions: \{ preventScroll: true \} \},\s*\);/,
  );
  assert.match(
    chatSource,
    /useMenuKeyboard\(\s*messageMenuTarget !== null,\s*messageMenuListRef,\s*closeMessageMenu,\s*\{ deferAutoFocus: true, focusOptions: \{ preventScroll: true \} \},\s*\);/,
  );
  const close = chatSource.slice(
    chatSource.indexOf("function closeMessageMenu("),
    chatSource.indexOf("function openLinkSheet("),
  );
  assert.match(close, /const restoreFocus = opts\?\.restoreFocus !== false;/);
  assert.match(close, /setMessageMenuTarget\(null\);\s*setMenuLayout\(null\);\s*setCopyError\(""\);/);
  assert.match(
    close,
    /if \(restoreFocus\) \{\s*messageReturnRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*\}/,
  );
  assert.match(chatSource, /const MESSAGE_LONG_PRESS_MS = 450;/);
  assert.match(chatSource, /const PRESS_MOVE_CANCEL_PX = 10;/);
  assert.match(chatSource, /Date\.now\(\) - openedMenuAt\.current < 400/);
});

test("every close path shares messageMenuTarget", () => {
  assert.match(chatSource, /messageMenuTarget !== null \|\|\s*headerMenu \|\|/);
  assert.match(
    chatSource,
    /if \(messageMenuTargetRef\.current\) \{\s*closeMessageMenu\(\);\s*return true;\s*\}/,
  );
  const clear = chatSource.slice(
    chatSource.indexOf("const clearReceiptOverlay = useCallback"),
    chatSource.indexOf("const scheduleReceiptRefresh = useCallback"),
  );
  assert.match(
    clear,
    /setMessageMenuTarget\(null\);\s*setMenuLayout\(null\);\s*setCopyError\(""\);\s*messageAnchorRef\.current = null;/,
  );
  for (const event of ["app-locked", "soft-locked"]) {
    assert.match(
      chatSource,
      new RegExp(
        `core\\.subscribeUiEvent\\("${event}", \\(\\) => \\{\\s*stopActiveVoiceRef\\.current\\(\\);\\s*lockEpochRef\\.current \\+= 1;\\s*clearReceiptOverlay\\(\\);\\s*\\}\\)`,
      ),
    );
  }
  assert.match(
    chatSource,
    /applyMessages\(\[\]\);\s*setMessageMenuTarget\(null\);\s*setMenuLayout\(null\);\s*setCopyError\(""\);\s*messageAnchorRef\.current = null;/,
  );
  // The menu also closes when its source row disappears without a scroll:
  // outbox handed over to a persisted row, or a message expired/deleted.
  assert.match(
    chatSource,
    /const exists =\s*messageMenuTarget\.kind === "message"\s*\? messages\.some\(\(message\) => message\.id === messageMenuTarget\.message\.id\)\s*: outboxItems\.some\(\(item\) => item\.id === messageMenuTarget\.item\.id\);\s*if \(!exists\) \{\s*closeMessageMenu\(\{ restoreFocus: false \}\);\s*\}/,
  );
  assert.match(
    chatSource,
    /\}, \[messageMenuTarget, messages, outboxItems\]\);/,
  );
  // Unmount clears a pending long-press timer shared with outbox bubbles.
  assert.match(
    chatSource,
    /mounted\.current = false;\s*clearPendingSend\(\);\s*if \(pressTimer\.current !== null\) \{\s*clearTimeout\(pressTimer\.current\);\s*pressTimer\.current = null;\s*\}/,
  );
});

test("message menu item counts include Copy image on image rows and keep the 48n+8 estimate", () => {
  // Counts: inbound image 5, outbound image 4, outbox image 2; text/voice
  // rows keep 4 / 3 / 1. A five-row image menu estimates 248px.
  assert.equal(estimateMessageMenuHeight(5), 248);
  assert.equal(estimateMessageMenuHeight(2), 104);
  assert.match(
    chatSource,
    /function isImageMessage\(message: Message \| null \| undefined\): boolean \{\s*return \(\s*message != null &&\s*messageBodyKind\(message\) === "attachment" &&\s*message\.attachments\?\.\[0\]\?\.kind === "image"\s*\);\s*\}/,
  );
  assert.match(
    chatSource,
    /function isImageMenuTarget\(\s*target: MessageMenuTarget,\s*effectiveMessage: Message \| null,\s*\): boolean \{\s*if \(target\.kind === "outbox"\) \{\s*return target\.item\.kind === "image";\s*\}\s*return isImageMessage\(effectiveMessage\);\s*\}/,
  );
  assert.match(
    chatSource,
    /function messageMenuItemCount\(\s*target: MessageMenuTarget,\s*effectiveMessage: Message \| null,\s*\): number \{\s*if \(target\.kind !== "message"\) \{\s*return 1 \+ \(target\.item\.kind === "image" \? 1 : 0\);\s*\}\s*return \(\s*\(target\.message\.direction === "in" \? 4 : 3\) \+\s*\(isImageMenuTarget\(target, effectiveMessage\) \? 1 : 0\)\s*\);\s*\}/,
  );
  // Both layout call sites count with the same effective (revealed) message.
  assert.match(
    chatSource,
    /itemCount: messageMenuItemCount\(\s*target,\s*effectiveMessageForMenuTarget\(target\),\s*\),/,
  );
  assert.match(
    chatSource,
    /itemCount: messageMenuItemCount\(\s*messageMenuTarget,\s*effectiveMessageForMenuTarget\(messageMenuTarget\),\s*\),/,
  );

  // Five-row geometry: above/below/clamp/scroll use the 248px estimate and
  // the 250px measured height.
  const anchor = { top: 420, bottom: 480, left: 80, width: 150, height: 60 };
  assert.equal(
    placeMessageMenu(anchor, VIEWPORT, { itemCount: 5 }).top,
    420 - MESSAGE_MENU_GAP - 248,
  );
  assert.equal(
    placeMessageMenu(anchor, VIEWPORT, { height: 250, itemCount: 5 }).top,
    420 - MESSAGE_MENU_GAP - 250,
  );
  const nearTop = placeMessageMenu(
    { top: 40, bottom: 100, left: 80, width: 150, height: 60 },
    VIEWPORT,
    { itemCount: 5 },
  );
  assert.equal(nearTop.top, 100 + MESSAGE_MENU_GAP);
  const short = { width: 393, height: 240 };
  const clamped = placeMessageMenu(
    { top: 100, bottom: 160, left: 80, width: 150, height: 60 },
    short,
    { itemCount: 5 },
  );
  // maxHeight = 240 - 24 = 216, so the 248px estimate is capped at 216.
  assert.equal(clamped.top, MESSAGE_MENU_MARGIN);
});

test("Copy image is an image-only row between Copy and Info and is disabled until the bubble image is ready", () => {
  const menu = chatSource.slice(
    chatSource.indexOf("{messageMenuTarget ? ("),
    chatSource.indexOf("{headerMenu ? ("),
  );
  assert.match(menu, /\{messageMenuIsImage \? \(/);
  assert.match(menu, /<CopyImageIcon \/>/);
  assert.match(menu, /\{t\.report\.copyImage\}/);
  assert.match(menu, /disabled=\{!messageMenuImage\}/);
  assert.match(
    menu,
    /aria-disabled=\{!messageMenuImage \? "true" : undefined\}/,
  );
  assert.match(menu, /void copyImageFromMenu\(\)/);
  // Order: Reply, Copy, Copy image, Info, Copy address.
  assert.ok(menu.indexOf("{t.chat.reply}") < menu.indexOf("{t.report.copy}"));
  assert.ok(
    menu.indexOf("{t.report.copy}") < menu.indexOf("{t.report.copyImage}"),
  );
  assert.ok(
    menu.indexOf("{t.report.copyImage}") < menu.indexOf("{t.chat.info}"),
  );
  assert.ok(
    menu.indexOf("{t.chat.info}") < menu.indexOf("{t.profile.copyAddress}"),
  );
  // Copy keeps its text-only rule: pure images stay disabled there.
  assert.match(menu, /disabled=\{!messageMenuCopyText\.trim\(\)\}/);

  // Derived state uses the revealed body and the bubble's own readiness.
  assert.match(
    chatSource,
    /const messageMenuEffectiveMessage = messageMenuTarget\s*\? effectiveMessageForMenuTarget\(messageMenuTarget\)\s*: null;/,
  );
  assert.match(
    chatSource,
    /const messageMenuIsImage = messageMenuTarget\s*\? isImageMenuTarget\(messageMenuTarget, messageMenuEffectiveMessage\)\s*: false;/,
  );
  assert.match(
    chatSource,
    /const messageMenuImage = messageMenuTarget\s*\? messageMenuImageTarget\(messageMenuTarget, messageMenuEffectiveMessage\)\s*: null;/,
  );
});

test("Copy image only reads the bubble's ready state and never starts a download", () => {
  const target = chatSource.slice(
    chatSource.indexOf("function messageMenuImageTarget("),
    chatSource.indexOf("async function copyImageFromMenu()"),
  );
  // Outbox: (1) previewPath is the picker's JPEG preview, so it is copied as
  // image/jpeg even when the original source is PNG/WebP; (2) only a source
  // fallback carries the source's own MIME; (3) empty path/MIME yields null
  // (disabled), never a shell call.
  assert.match(
    target,
    /if \(target\.item\.kind !== "image"\) \{\s*return null;\s*\}\s*const previewPath = target\.item\.previewPath;\s*const path = previewPath \?\? target\.item\.source\?\.path;\s*const mime = previewPath \? "image\/jpeg" : target\.item\.source\?\.mime;\s*return path && mime \? \{ path, mime \} : null;/,
  );
  // The source MIME is paired with previewPath nowhere else in the screen.
  assert.equal(chatSource.match(/source\?\.mime/g)?.length, 1);
  assert.doesNotMatch(target, /previewPath \?\? target\.item\.source\?\.path;\s*const mime = target\.item\.source/);
  assert.match(
    target,
    /const previewId = attachment\.previewMediaId \?\? attachment\.mediaId;\s*const seed = staleSeeds\.has\(target\.message\.id\)\s*\? undefined\s*: localMedia\.current\.get\(target\.message\.id\);\s*const state = viewWithLocalCopy\(downloads\[previewId\], seed\);\s*if \(state\?\.phase !== "ready" \|\| !state\.path \|\| !state\.mime\) \{\s*return null;\s*\}\s*return \{ path: state\.path, mime: state\.mime \};/,
  );
  assert.doesNotMatch(
    target,
    /startDownload|downloadAndAck|downloadForView|openViewer|plaintextCache/,
  );
});

test("copy image uses the shell clipboard adapter, toasts on success and alerts inline on failure", () => {
  const fn = chatSource.slice(
    chatSource.indexOf("async function copyImageFromMenu()"),
    chatSource.indexOf("function focusRevealedRow("),
  );
  assert.match(fn, /if \(copyImageInFlight\.current\) \{\s*return;\s*\}/);
  assert.match(
    fn,
    /const source = messageMenuImageTarget\(\s*target,\s*effectiveMessageForMenuTarget\(target\),\s*\);/,
  );
  assert.match(fn, /const writeImage = adapter\?\.writeImageToClipboard;/);
  assert.match(
    fn,
    /if \(!source \|\| typeof writeImage !== "function"\) \{\s*setCopyError\(t\.report\.imageCopyFailed\);\s*return;\s*\}/,
  );
  assert.match(fn, /copyImageInFlight\.current = true;/);
  assert.match(
    fn,
    /const copied = await writeImage\.call\(adapter, source\.path, source\.mime\);\s*if \(copied === true\) \{\s*closeMessageMenu\(\);\s*setMessageToast\(t\.report\.imageCopied\);\s*\} else \{\s*setCopyError\(t\.report\.imageCopyFailed\);\s*\}/,
  );
  assert.match(
    fn,
    /catch \{\s*setCopyError\(t\.report\.imageCopyFailed\);\s*\} finally \{\s*copyImageInFlight\.current = false;\s*\}/,
  );
  const success = fn.slice(fn.indexOf("if (copied === true)"), fn.indexOf("} else {"));
  assert.doesNotMatch(success, /setCopyError/);
  const failure = fn.slice(fn.indexOf("} else {"));
  assert.doesNotMatch(
    failure,
    /closeMessageMenu|setMessageToast|navigator\.clipboard/,
  );
  assert.doesNotMatch(
    fn,
    /console\.|startDownload|openViewer|setCopyError\(t\.report\.copyFailed\)/,
  );
});

test("the ready download state keeps the original local path beside its display URL", () => {
  assert.match(
    chatSource,
    /\[mediaId\]: \{\s*phase: "ready",\s*path: result\.path,\s*url: media\.displayUrl\(result\.path\),/,
  );
});

test("CopyImageIcon is the 20px copy outline with a sun and ridge inside", () => {
  const icon = chatSource.slice(
    chatSource.indexOf("function CopyImageIcon()"),
    chatSource.indexOf("function InfoIcon()"),
  );
  assert.match(icon, /viewBox="0 0 24 24"/);
  assert.match(icon, /width="20"/);
  assert.match(icon, /height="20"/);
  assert.match(icon, /strokeWidth="1\.7"/);
  assert.match(icon, /strokeLinecap="round"/);
  assert.match(icon, /strokeLinejoin="round"/);
  assert.match(icon, /aria-hidden="true"/);
  assert.match(icon, /focusable="false"/);
  assert.match(icon, /<rect x="9" y="9" width="11" height="11" rx="2" \/>/);
  assert.match(icon, /<circle cx="12\.4" cy="12\.4" r="1\.15" \/>/);
  assert.match(icon, /<path d="m10\.5 17\.4 2\.3-2\.3 1\.7 1\.7 1-1 2 2" \/>/);
  assert.match(icon, /<path d="M5 15V6a2 2 0 0 1 2-2h9" \/>/);
});

test("copy image copy keys exist in both languages with matching punctuation", () => {
  assert.equal(STRINGS.en.report.copyImage, "Copy image");
  assert.equal(STRINGS["zh-Hans"].report.copyImage, "复制图片");
  assert.equal(STRINGS.en.report.imageCopied, "Image copied.");
  assert.equal(STRINGS["zh-Hans"].report.imageCopied, "图片已复制。");
  assert.equal(
    STRINGS.en.report.imageCopyFailed,
    "Couldn\u2019t copy this image.",
  );
  assert.equal(STRINGS["zh-Hans"].report.imageCopyFailed, "复制图片失败。");
  // Same curly apostrophe and sentence punctuation as the existing copy keys.
  assert.ok(STRINGS.en.report.imageCopyFailed.includes("\u2019"));
  assert.ok(STRINGS.en.report.imageCopied.endsWith("."));
  assert.ok(STRINGS["zh-Hans"].report.imageCopied.endsWith("。"));
  assert.ok(STRINGS["zh-Hans"].report.imageCopyFailed.endsWith("。"));
});
