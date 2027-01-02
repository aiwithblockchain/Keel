import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { mediaBubbleWidth } from "../src/media.ts";

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const outboxBubble = readFileSync(
  new URL("../src/OutboxBubble.tsx", import.meta.url),
  "utf8",
);

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = styles.match(new RegExp(`^${escaped} \\{[^}]*\\}`, "m"));
  assert.ok(match, `the ${selector} rule exists`);
  return match[0];
}

test("image bubbles fit a 150 x 200 box without cropping", () => {
  assert.match(cssRule(".msg-media"), /max-width: 150px/);
  const image = cssRule(".media-bubble-image");
  assert.match(image, /width: 100%/);
  // The inline natural-size width must never exceed a bubble narrowed by the
  // retry button on a failed row, or the thread scrolls horizontally.
  assert.match(image, /max-width: 100%/);
  assert.match(image, /max-height: 200px/);
  assert.match(image, /object-fit: contain/);
  // Radius and the zoom affordance are unchanged.
  assert.match(image, /border-radius: 12px/);
  assert.match(image, /cursor: zoom-in/);
  assert.match(cssRule(".media-bubble-image.pending"), /visibility: hidden/);
});

test("bubble width shrinks by aspect ratio to stay inside the box", () => {
  // Landscape: width cap wins, height follows the ratio.
  assert.equal(mediaBubbleWidth(1080, 1440 / 1.5), 150);
  // Portrait: height cap wins, width shrinks proportionally.
  assert.equal(mediaBubbleWidth(900, 1600), 112.5);
  assert.equal(mediaBubbleWidth(1080, 1440), 150);
  // Small shots keep their natural width; unknown sizes fall back to CSS.
  assert.equal(mediaBubbleWidth(80, 60), 80);
  assert.equal(mediaBubbleWidth(undefined, undefined), undefined);
  assert.equal(mediaBubbleWidth(0, 0), undefined);
});

test("the outbox bubble uses the shared bubble width helper", () => {
  // Both optimistic and persisted bubbles compute the same 150 x 200 fit so
  // the size does not jump when the send is accepted.
  assert.match(outboxBubble, /mediaBubbleWidth\(width, height\)/);
  assert.match(outboxBubble, /width: bubbleWidth !== undefined \? `\$\{bubbleWidth\}px`/);
  assert.equal(outboxBubble.match(/aspectRatio:/g)?.length, 1);
  assert.match(chatScreen, /mediaBubbleWidth\(state\.width, state\.height\)/);
});

test("sent image-only bubbles sit directly on the thread background", () => {
  // Committed rows wrap the media behind the VisibleMedia element and outbox
  // bubbles put it directly under .msg; the descendant match covers both. A
  // captioned or quoted image keeps the bubble so its text stays readable.
  assert.match(
    styles,
    /\.msg\.me:has\(\.msg-media\):not\(:has\(> \.msg-caption\)\):not\(:has\(\.msg-quote\)\) \{[^}]*padding: 0;[^}]*background: transparent;/,
  );
});

test("the download placeholder and its skeleton keep their layout", () => {
  const pending = cssRule(".msg-media-pending");
  assert.match(pending, /width: 150px/);
  assert.match(pending, /max-width: none/);
  assert.match(cssRule(".msg-media-skeleton"), /height: 150px/);
});

test("tapping an image still opens the full-screen viewer", () => {
  assert.match(
    outboxBubble,
    /onClick=\{\(\) => \{\s*onOpenImage\?\.\(item\);/,
  );
  assert.match(chatScreen, /onClick=\{\(\) => onOpen\(state\.url\)\}/);
  assert.match(chatScreen, /onOpenImage=\{\(entry\) => \{/);
  assert.match(chatScreen, /setViewer\(\{/);
});
