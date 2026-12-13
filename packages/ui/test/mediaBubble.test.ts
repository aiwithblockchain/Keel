import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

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

test("image bubbles cap at 68vw / 260px and 320px height", () => {
  assert.match(cssRule(".msg-media"), /max-width: min\(68vw, 260px\)/);
  const image = cssRule(".media-bubble-image");
  assert.match(image, /width: 100%/);
  assert.match(image, /max-height: 320px/);
  assert.match(image, /object-fit: cover/);
  // Radius and the zoom affordance are unchanged.
  assert.match(image, /border-radius: 12px/);
  assert.match(image, /cursor: zoom-in/);
  assert.match(cssRule(".media-bubble-image.pending"), /visibility: hidden/);
});

test("the outbox bubble caps the width by the natural size", () => {
  // `width: min(Npx, 68vw, 260px)` is what keeps a small shot at its own size
  // instead of stretching it to the bubble maximum. Q1-3 moved the optimistic
  // image bubble to OutboxBubble; a sent row still gets the width from the
  // shared `.media-bubble-image` rule.
  const widths = outboxBubble.match(/min\(\$\{[^}]+\}px, 68vw, 260px\)/g) ?? [];
  assert.equal(widths.length, 1);
  // The inline aspect ratio that preserves the original proportion stays.
  assert.equal(outboxBubble.match(/aspectRatio:/g)?.length, 1);
});

test("the download placeholder and its skeleton keep their layout", () => {
  const pending = cssRule(".msg-media-pending");
  assert.match(pending, /width: 220px/);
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
