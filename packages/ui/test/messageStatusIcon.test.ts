import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";
import { outboxBubbleModel } from "../src/outbox.ts";
import type { OutboxItem } from "../src/sendQueue.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const icon = source("../src/MessageStatusIcon.tsx");
const chat = source("../src/ChatScreen.tsx");
const bubble = source("../src/OutboxBubble.tsx");
const styles = source("../src/styles.css");

function block(sourceText: string, selector: string): string {
  const start = sourceText.indexOf(selector);
  assert.ok(start >= 0, `${selector} exists`);
  const open = sourceText.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < sourceText.length; index += 1) {
    if (sourceText[index] === "{") {
      depth += 1;
    } else if (sourceText[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return sourceText.slice(open + 1, index);
      }
    }
  }
  throw new Error(`${selector} is unterminated`);
}

function declarations(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of body.replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) {
      continue;
    }
    out[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
  }
  return out;
}

function outboxItem(
  overrides: Partial<OutboxItem> & Pick<OutboxItem, "kind">,
): OutboxItem {
  return {
    id: "q-1",
    clientId: "client-1",
    to: "kl1a",
    attachmentId: null,
    uploadId: null,
    messageId: null,
    rowId: null,
    mediaId: null,
    source: null,
    previewPath: null,
    createdAt: 1_000,
    sentAt: null,
    state: "waiting",
    stage: null,
    progress: null,
    errorCode: null,
    taskId: null,
    attempts: 0,
    seq: 1,
    ...overrides,
  };
}

function stateSlice(startMarker: string, endMarker?: string): string {
  const start = icon.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} exists`);
  const end = endMarker ? icon.indexOf(endMarker, start + startMarker.length) : -1;
  return icon.slice(start, end > start ? end : undefined);
}

test("MessageStatusIcon renders five inline SVG glyphs with shared geometry attrs", () => {
  assert.match(
    icon,
    /className=\{`st\$\{status === "sending" \? " st-sending" : ""\}`\}/,
  );
  assert.match(icon, /viewBox="0 0 16 16"/);
  assert.match(icon, /width="14"/);
  assert.match(icon, /height="14"/);
  assert.match(icon, /fill="none"/);
  assert.match(icon, /stroke="currentColor"/);
  assert.match(icon, /strokeWidth="1\.75"/);
  assert.match(icon, /strokeLinecap="round"/);
  assert.match(icon, /strokeLinejoin="round"/);
  assert.match(icon, /aria-hidden="true"/);
  assert.doesNotMatch(icon, /role=|aria-label=|onClick=|onKeyDown=|tabIndex=/);
  assert.doesNotMatch(icon, /<text|✓|✔|⏳|❗/);

  const sending = stateSlice('case "sending":', 'case "sent":');
  assert.match(sending, /<circle cx="8" cy="8" r="5\.5" strokeOpacity="0\.28" \/>/);
  assert.match(sending, /<path d="M13\.5 8A5\.5 5\.5 0 1 1 8 2\.5" \/>/);

  const sent = stateSlice('case "sent":', 'case "delivered":');
  assert.match(sent, /<path d="M5\.2 9\.2l2\.2 2\.2L10\.8 5\.8" \/>/);

  const delivered = stateSlice('case "delivered":', 'case "failed":');
  assert.match(delivered, /<path d="M1\.2 9\.2l2\.2 2\.2L6\.8 5\.8" \/>/);
  assert.match(delivered, /<path d="M9 9\.2l2\.2 2\.2L14\.6 5\.8" \/>/);
  assert.doesNotMatch(delivered, /#|cyan|blue|var\(--accent/i);

  const failed = stateSlice('case "failed":', 'case "expired":');
  assert.match(
    failed,
    /<circle cx="8" cy="8" r="6\.5" fill="currentColor" stroke="none" \/>/,
  );
  assert.match(failed, /<path d="M8 4\.6v4\.2" stroke="#fff" \/>/);
  assert.match(failed, /<path d="M8 11\.2h\.01" stroke="#fff" \/>/);

  const expired = stateSlice('case "expired":', "default:");
  assert.match(expired, /<circle cx="8" cy="8" r="5\.3" \/>/);
  assert.match(expired, /<path d="M8 5\.2v2\.9l1\.9 1\.1" \/>/);
  assert.match(expired, /<path d="M2\.7 2\.7l10\.6 10\.6" \/>/);
});

test("MessageStatusIcon switches exhaustively over all five states with a never fallback", () => {
  assert.match(icon, /switch \(status\) \{/);
  for (const status of ["sending", "sent", "delivered", "failed", "expired"]) {
    assert.match(icon, new RegExp(`case "${status}":`));
  }
  assert.doesNotMatch(icon, /status === "sending" \?[\s\S]*status === "sent"/);
  assert.match(
    icon,
    /default: \{\s*const exhaustive: never = status;\s*throw new Error\(`unhandled message status: \$\{String\(exhaustive\)\}`\);\s*\}/,
  );
});

type Point = [number, number];
type Segment = [Point, Point];

function parseTick(d: string): [Point, Point, Point] {
  const match =
    /^M([\d.]+) ([\d.]+)l([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)$/.exec(d);
  assert.ok(match, `tick path ${d} matches the absolute/relative form`);
  const [x0, y0, dx, dy, x2, y2] = match.slice(1).map(Number);
  return [
    [x0, y0],
    [x0 + dx, y0 + dy],
    [x2, y2],
  ];
}

function sub(a: Point, b: Point): Point {
  return [a[0] - b[0], a[1] - b[1]];
}

function dot(a: Point, b: Point): number {
  return a[0] * b[0] + a[1] * b[1];
}

function norm(a: Point): number {
  return Math.hypot(a[0], a[1]);
}

function pointSegmentDistance(p: Point, a: Point, b: Point): number {
  const ab = sub(b, a);
  const ap = sub(p, a);
  const lengthSq = dot(ab, ab);
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, dot(ap, ab) / lengthSq));
  return norm(sub(p, [a[0] + ab[0] * t, a[1] + ab[1] * t]));
}

function segmentDistance(a: Segment, b: Segment): number {
  return Math.min(
    pointSegmentDistance(a[0], b[0], b[1]),
    pointSegmentDistance(a[1], b[0], b[1]),
    pointSegmentDistance(b[0], a[0], a[1]),
    pointSegmentDistance(b[1], a[0], a[1]),
  );
}

function cross(o: Point, a: Point, b: Point): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function segmentsCross(a: Segment, b: Segment): boolean {
  const d1 = cross(a[0], a[1], b[0]);
  const d2 = cross(a[0], a[1], b[1]);
  const d3 = cross(b[0], b[1], a[0]);
  const d4 = cross(b[0], b[1], a[1]);
  return (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  );
}

test("delivered double check has identical non-crossing ticks with safe separation", () => {
  const sentBlock = stateSlice('case "sent":', 'case "delivered":');
  const sentD = /d="([^"]+)"/.exec(sentBlock)?.[1];
  assert.ok(sentD);
  const sent = parseTick(sentD);
  const rounded = (point: Point): Point => [
    Math.round(point[0] * 1e6) / 1e6,
    Math.round(point[1] * 1e6) / 1e6,
  ];
  const sentDelta1 = rounded(sub(sent[1], sent[0]));
  const sentDelta2 = rounded(sub(sent[2], sent[1]));
  assert.deepEqual(sentDelta1, [2.2, 2.2]);
  assert.deepEqual(sentDelta2, [3.4, -5.6]);

  const deliveredBlock = stateSlice('case "delivered":', 'case "failed":');
  const ticks = [...deliveredBlock.matchAll(/d="([^"]+)"/g)].map((m) =>
    parseTick(m[1]),
  );
  assert.equal(ticks.length, 2);
  for (const tick of ticks) {
    assert.deepEqual(rounded(sub(tick[1], tick[0])), sentDelta1);
    assert.deepEqual(rounded(sub(tick[2], tick[1])), sentDelta2);
  }

  const firstSegments: Segment[] = [
    [ticks[0][0], ticks[0][1]],
    [ticks[0][1], ticks[0][2]],
  ];
  const secondSegments: Segment[] = [
    [ticks[1][0], ticks[1][1]],
    [ticks[1][1], ticks[1][2]],
  ];
  let minimum = Infinity;
  for (const first of firstSegments) {
    for (const second of secondSegments) {
      assert.equal(segmentsCross(first, second), false);
      minimum = Math.min(minimum, segmentDistance(first, second));
    }
  }
  assert.ok(minimum > 1.75, `minimum centerline distance ${minimum} > stroke 1.75`);
  assert.ok(
    Math.abs(minimum - 3.645) < 0.01,
    `minimum centerline distance ${minimum} matches design 3.645`,
  );

  const strokeRadius = 1.75 / 2;
  for (const tick of ticks) {
    for (const [x, y] of tick) {
      assert.ok(x - strokeRadius >= 0 && y - strokeRadius >= 0);
      assert.ok(x + strokeRadius <= 16 && y + strokeRadius <= 16);
    }
  }
  assert.ok(14.6 + strokeRadius <= 15.5, "round cap right edge stays inside viewBox");
});

test("committed bubbles expose one accessible status and text only for failed/expired", () => {
  assert.match(
    chat,
    /role="img"\s*\n\s*aria-label=\{statusLabel\(message\.status\)\}/,
  );
  assert.match(chat, /<MessageStatusIcon status=\{message\.status\} \/>/);
  assert.match(
    chat,
    /\{failed \|\| message\.status === "expired" \? \(\s*<span className="status-text">\s*\{statusLabel\(message\.status\)\}\s*<\/span>\s*\) : null\}\s*<MessageStatusIcon status=\{message\.status\} \/>/,
  );
  // The aria label and visible copy share the existing flat keys.
  for (const key of ["sending", "sent", "delivered", "failed", "expired"] as const) {
    assert.match(chat, new RegExp(`return t\\.chat\\.${key};`));
    assert.ok(STRINGS.en.chat[key].length > 0);
    assert.ok(STRINGS["zh-Hans"].chat[key].length > 0);
    for (const locale of ["en", "zh-Hans"] as const) {
      assert.doesNotMatch(
        STRINGS[locale].chat[key],
        /已读|拒绝|\bread\b|rejected/i,
        `${locale}.chat.${key} avoids read/rejected wording`,
      );
    }
  }
  assert.equal(STRINGS.en.chat.delivered, "Delivered");
  assert.equal(STRINGS["zh-Hans"].chat.delivered, "已送达");
  // Retry stays a separate button with its accessible name during retrying.
  assert.match(chat, /className="ghost msg-retry"/);
  assert.match(chat, /aria-label=\{t\.retry\}/);
  assert.match(
    chat,
    /aria-busy=\{\s*retrying\.has\(message\.id\) \? true : undefined\s*\}/,
  );
  assert.match(chat, /disabled=\{retrying\.has\(message\.id\)\}/);
  assert.match(chat, /\{retrying\.has\(message\.id\) \? "…" : t\.retry\}/);
});

test("Outbox maps all eight SendState values to the narrow status union", () => {
  const copy = STRINGS.en.chat;
  const cases: Array<{
    state: OutboxItem["state"];
    kind: OutboxItem["kind"];
    errorCode?: string | null;
    status: "sending" | "failed" | "expired" | null;
    label: string;
    retryable: boolean;
  }> = [
    { state: "waiting", kind: "text", status: "sending", label: copy.outboxQueued, retryable: false },
    { state: "waiting", kind: "image", status: "sending", label: copy.outboxQueued, retryable: false },
    { state: "sending", kind: "voice", status: "sending", label: copy.sending, retryable: false },
    { state: "encrypting", kind: "image", status: "sending", label: copy.mediaEncrypting, retryable: false },
    { state: "encrypting", kind: "voice", status: "sending", label: copy.mediaEncrypting, retryable: false },
    { state: "uploading", kind: "image", status: "sending", label: copy.mediaUploading, retryable: false },
    { state: "uploading", kind: "voice", status: "sending", label: copy.mediaUploading, retryable: false },
    { state: "sent", kind: "text", status: "sending", label: copy.outboxSyncing, retryable: false },
    { state: "sent", kind: "image", status: "sending", label: copy.mediaUploadedWaiting, retryable: false },
    { state: "sent", kind: "voice", status: "sending", label: copy.mediaUploadedWaiting, retryable: false },
    { state: "failed", kind: "text", status: "failed", label: copy.sendFailed, retryable: true },
    { state: "failed", kind: "image", errorCode: "MEDIA_TOO_LARGE", status: "failed", label: copy.mediaTooLarge, retryable: true },
    { state: "failed", kind: "image", errorCode: "MEDIA_FORMAT_UNSUPPORTED", status: "failed", label: copy.mediaFormatUnsupported, retryable: true },
    { state: "failed", kind: "image", errorCode: "NETWORK", status: "failed", label: copy.mediaSendFailed, retryable: true },
    { state: "failed", kind: "image", errorCode: null, status: "failed", label: copy.mediaSendFailed, retryable: true },
    { state: "failed", kind: "voice", status: "failed", label: copy.voiceSendFailed, retryable: true },
    { state: "expired", kind: "text", status: "expired", label: copy.expired, retryable: true },
    { state: "expired", kind: "image", status: "expired", label: copy.expired, retryable: true },
    { state: "canceled", kind: "text", status: null, label: "", retryable: false },
    { state: "canceled", kind: "image", status: null, label: "", retryable: false },
  ];
  for (const entry of cases) {
    const model = outboxBubbleModel(
      outboxItem({
        kind: entry.kind,
        state: entry.state,
        errorCode: entry.errorCode ?? null,
      }),
      copy,
    );
    assert.equal(model.status, entry.status, `${entry.state}/${entry.kind}`);
    assert.equal(model.label, entry.label, `${entry.state}/${entry.kind}`);
    assert.equal(model.retryable, entry.retryable, `${entry.state}/${entry.kind}`);
    assert.equal("failed" in model, false);
  }
});

test("OutboxBubble renders the shared icon, label and wrap tiers from status", () => {
  assert.match(bubble, /import \{ MessageStatusIcon \} from "\.\/MessageStatusIcon\.tsx";/);
  assert.match(
    bubble,
    /const statusWrap =\s*model\.status === "failed" \|\|\s*\(model\.status === "sending" &&\s*item\.kind !== "text" &&\s*item\.state === "sent"\);/,
  );
  assert.match(
    bubble,
    /const statusClass = model\.status\s*\? `msg-status \$\{model\.status\}\$\{statusWrap \? " wrap" : ""\}`\s*: "";/,
  );
  assert.match(
    bubble,
    /\{model\.status \? \(\s*<span\s+className=\{statusClass\}\s+role="img"\s+aria-label=\{model\.label\}\s*>\s*\{model\.status !== "sending" \? \(\s*<span className="status-text">\{model\.label\}<\/span>\s*\) : null\}\s*<MessageStatusIcon status=\{model\.status\} \/>\s*<\/span>\s*\) : null\}/,
  );
  assert.match(bubble, /model\.retryable && onRetry/);
  const retry = bubble.slice(bubble.indexOf("msg-retry"));
  assert.match(retry, /disabled=\{retrying\}/);
  assert.match(retry, /aria-busy=\{retrying \? true : undefined\}/);
  assert.match(retry, /\{retrying \? "…" : t\.retry\}/);
  assert.doesNotMatch(bubble, /model\.failed/);

  const wrap = block(styles, ".msg-status.wrap {");
  assert.match(wrap, /white-space: normal/);
  assert.match(wrap, /align-items: flex-start/);
  assert.match(wrap, /text-align: left/);
  assert.match(wrap, /flex: 0 1 auto/);
  assert.match(wrap, /min-width: 0/);
  assert.match(wrap, /max-width: min\(190px, calc\(100% - 34px\)\)/);
  assert.match(block(styles, ".msg-status.wrap .st {"), /margin-top: 1px/);
  assert.match(
    block(styles, ".msg-status.wrap .status-text {"),
    /min-width: 0[\s\S]*?overflow-wrap: anywhere/,
  );
  // At 320px the bubble stays at 78% (249.6px); after 12px side padding the
  // foot offers 225.6px, minus the 28px time and 4px gap leaves 193.6px, so
  // the 190px cap fits without horizontal overflow while text can wrap anywhere.
  assert.ok(320 * 0.78 - 24 - 32 >= 190);
  assert.match(
    styles,
    /^\.outbox-row \.msg-status:not\(\.wrap\) \{\s*white-space: nowrap;\s*\}/m,
  );
  assert.doesNotMatch(styles, /^\.outbox-row \.msg-status \{\s*white-space: nowrap;/m);
});

function parseColor(hex: string, alpha = 1) {
  const raw = hex.replace("#", "");
  return {
    r: parseInt(raw.slice(0, 2), 16),
    g: parseInt(raw.slice(2, 4), 16),
    b: parseInt(raw.slice(4, 6), 16),
    a: alpha,
  };
}

type Rgba = ReturnType<typeof parseColor>;

function over(foreground: Rgba, background: Rgba): Rgba {
  const alpha = foreground.a + background.a * (1 - foreground.a);
  return {
    r: (foreground.r * foreground.a + background.r * background.a * (1 - foreground.a)) / alpha,
    g: (foreground.g * foreground.a + background.g * background.a * (1 - foreground.a)) / alpha,
    b: (foreground.b * foreground.a + background.b * background.a * (1 - foreground.a)) / alpha,
    a: alpha,
  };
}

function luminance(color: Rgba): number {
  const channel = (value: number) => {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * channel(color.r) +
    0.7152 * channel(color.g) +
    0.0722 * channel(color.b)
  );
}

function contrast(foreground: Rgba, background: Rgba): number {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

test("status tokens keep failed as the strongest tier in both themes", () => {
  const dark = declarations(block(styles, ":root {"));
  assert.equal(dark["--text-muted"], "rgba(233, 244, 242, 0.58)");
  assert.equal(dark["--msg-status-failed-ink"], "#ff8a8a");
  assert.equal(dark["--msg-status-expired-ink"], "#c79a55");

  const light = declarations(block(styles, ':root[data-theme="light"] {'));
  assert.equal(light["--text-muted"], "#52616B");
  assert.equal(light["--msg-status-failed-ink"], "#B42318");
  assert.equal(light["--msg-status-expired-ink"], "#8A5A0B");

  const fallback = declarations(
    block(
      block(styles, "@media (prefers-color-scheme: light)"),
      ':root[data-appearance="on"]:not([data-theme]) {',
    ),
  );
  assert.equal(fallback["--msg-status-failed-ink"], light["--msg-status-failed-ink"]);
  assert.equal(fallback["--msg-status-expired-ink"], light["--msg-status-expired-ink"]);

  const failedRule = declarations(block(styles, ".msg-status.failed {"));
  assert.equal(failedRule.color, "var(--msg-status-failed-ink)");
  assert.equal(failedRule["font-weight"], "600");
  const expiredRule = declarations(block(styles, ".msg-status.expired {"));
  assert.equal(expiredRule.color, "var(--msg-status-expired-ink)");
  assert.doesNotMatch(expiredRule.color, /danger/);

  const darkBubble = over(
    { r: 94, g: 234, b: 212, a: 0.14 },
    parseColor("#0b1220"),
  );
  const darkMuted = over({ r: 233, g: 244, b: 242, a: 0.58 }, darkBubble);
  const darkFailed = contrast(parseColor("#ff8a8a"), darkBubble);
  const darkExpired = contrast(parseColor("#c79a55"), darkBubble);
  const darkMutedRatio = contrast(darkMuted, darkBubble);
  assert.ok(darkFailed >= 4.5 && darkExpired >= 4.5 && darkMutedRatio >= 4.5);
  assert.ok(darkFailed > darkExpired && darkExpired > darkMutedRatio);

  const lightBubble = parseColor("#E3F3F0");
  const lightFailed = contrast(parseColor("#B42318"), lightBubble);
  const lightExpired = contrast(parseColor("#8A5A0B"), lightBubble);
  const lightMuted = contrast(parseColor("#52616B"), lightBubble);
  assert.ok(lightFailed >= 4.5 && lightExpired >= 4.5 && lightMuted >= 4.5);
  assert.ok(lightFailed >= lightMuted && lightMuted > lightExpired);
});
