import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { transform } from "esbuild";

import { createBackRouter } from "../src/backRouter.ts";
import { formatMessageDetailsTime } from "../src/chats.ts";
import { installDialogFocus } from "../src/dialogFocus.ts";
import { STRINGS } from "../src/i18n.ts";
import { formatReportTime } from "../src/reportText.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const chat = source("../src/ChatScreen.tsx");
const details = source("../src/MessageDetails.tsx");
const styles = source("../src/styles.css");
const chatsSource = source("../src/chats.ts");

test("details time is absolute date + time and rejects invalid timestamps", () => {
  const at = Date.UTC(2026, 11, 31, 14, 32);
  for (const locale of ["en", "zh-Hans"]) {
    const text = formatMessageDetailsTime(at, locale);
    assert.ok(text.length > 0);
    assert.equal(text, formatReportTime(at, locale));
  }
  for (const bad of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    0,
    -1,
    -Date.now(),
  ]) {
    assert.equal(formatMessageDetailsTime(bad, "en"), "");
    assert.equal(formatMessageDetailsTime(bad, "zh-Hans"), "");
  }
  assert.match(
    chatsSource,
    /export function formatMessageDetailsTime\([\s\S]*?dateStyle: "medium",\s*timeStyle: "short",/,
  );
});

test("stage C details strings match the frozen copy table", () => {
  assert.equal(STRINGS.en.chat.info, "Info");
  assert.equal(STRINGS["zh-Hans"].chat.info, "信息");
  assert.equal(STRINGS.en.chat.messageDetails, "Message details");
  assert.equal(STRINGS["zh-Hans"].chat.messageDetails, "消息详情");
  assert.equal(STRINGS.en.chat.from, "From");
  assert.equal(STRINGS["zh-Hans"].chat.from, "发送自");
  assert.equal(STRINGS.en.chat.sentAt, "Sent at");
  assert.equal(STRINGS["zh-Hans"].chat.sentAt, "发送时间");
  assert.equal(STRINGS.en.chat.status, "Status");
  assert.equal(STRINGS["zh-Hans"].chat.status, "状态");
  assert.equal(STRINGS.en.chat.receivedByServer, "Received by server");
  assert.equal(STRINGS["zh-Hans"].chat.receivedByServer, "服务端接收时间");
  assert.equal(STRINGS.en.chat.received, "Received");
  assert.equal(STRINGS["zh-Hans"].chat.received, "已接收");
  assert.equal(STRINGS.en.chat.copyMessage, "Copy message");
  assert.equal(STRINGS["zh-Hans"].chat.copyMessage, "复制消息");
  assert.equal(STRINGS.en.chat.you, "You");
  assert.equal(STRINGS["zh-Hans"].chat.you, "您");
  assert.equal(STRINGS.en.chat.reply, "Reply");
  assert.equal(STRINGS["zh-Hans"].chat.reply, "回复");
  assert.equal(STRINGS.en.chat.replyUnavailable, "Quoted message unavailable");
  assert.equal(STRINGS["zh-Hans"].chat.replyUnavailable, "引用的消息不可用");
  assert.equal(STRINGS.en.chat.cancelReply, "Cancel reply");
  assert.equal(STRINGS["zh-Hans"].chat.cancelReply, "取消回复");
  assert.equal(STRINGS.en.chat.voice, "Voice");
  assert.equal(STRINGS["zh-Hans"].chat.voice, "语音");
  assert.equal(STRINGS.en.chat.quoteFrom("You"), "Quoted message from You");
  assert.equal(STRINGS["zh-Hans"].chat.quoteFrom("您"), "引用 您 的消息");
});

test("stage C menu adds Reply, Info for persisted rows only and updates item counts", () => {
  assert.match(
    chat,
    /function messageMenuItemCount\(\s*target: MessageMenuTarget,\s*effectiveMessage: Message \| null,\s*\): number \{\s*if \(target\.kind !== "message"\) \{\s*return 1 \+ \(target\.item\.kind === "image" \? 1 : 0\);\s*\}\s*return \(\s*\(target\.message\.direction === "in" \? 4 : 3\) \+\s*\(isImageMenuTarget\(target, effectiveMessage\) \? 1 : 0\)\s*\);\s*\}/,
  );
  const menu = chat.slice(
    chat.indexOf("{messageMenuTarget ? ("),
    chat.indexOf("{headerMenu ? ("),
  );
  assert.equal(menu.match(/role="menuitem"/g)?.length, 5);
  assert.match(menu, /\{messageMenuMessage \? \(/);
  assert.match(menu, /onClick=\{\(\) => openMessageDetails\(messageMenuMessage\)\}/);
  assert.match(menu, /<InfoIcon \/>/);
  assert.match(menu, /\{t\.chat\.info\}/);
  assert.match(menu, /\{t\.chat\.reply\}/);
  assert.ok(menu.indexOf("{t.chat.reply}") < menu.indexOf("{t.report.copy}"));
  assert.ok(menu.indexOf("{t.report.copy}") < menu.indexOf("{t.chat.info}"));
  assert.ok(
    menu.indexOf("{t.chat.info}") < menu.indexOf("{t.profile.copyAddress}"),
  );
  assert.match(menu, /disabled=\{!messageMenuReplyable\}/);
  assert.match(menu, /aria-disabled=\{!messageMenuReplyable \? "true" : undefined\}/);
});

test("opening and closing details records focus and cleans state", () => {
  assert.match(
    chat,
    /function openMessageDetails\(message: Message\) \{\s*detailsReturnRef\.current = messageAnchorRef\.current;\s*closeMessageMenu\(\{ restoreFocus: false \}\);\s*detailsTargetRef\.current = \{ id: message\.id \};\s*setDetailsTarget\(\{ id: message\.id \}\);\s*\}/,
  );
  const close = chat.slice(
    chat.indexOf("function closeDetails("),
    chat.indexOf("async function copyDetailsMessage("),
  );
  assert.match(close, /detailsTargetRef\.current = null;\s*setDetailsTarget\(null\);/);
  assert.match(close, /setCopyError\(""\);/);
  assert.match(close, /const returnTo = detailsReturnRef\.current;/);
  assert.match(close, /returnTo instanceof HTMLElement &&\s*returnTo\.isConnected/);
  assert.match(close, /returnTo\.focus\(\{ preventScroll: true \}\);/);
  assert.match(
    chat,
    /useDialogFocus\(\s*detailsTarget !== null && viewer === null,\s*detailsDialogRef,\s*closeDetails,\s*undefined,\s*\{ deferInitialFocus: true \},\s*\);/,
  );
  // Closing a viewer opened from a details quote thumbnail must leave focus on
  // that thumbnail: restoreViewerFocus's frame runs before the deferred details
  // focus frame, which then sees focus already inside the dialog and skips.
  const detailsFocusCall = chat.slice(
    chat.indexOf("useDialogFocus(\n    detailsTarget !== null && viewer === null"),
    chat.indexOf(");", chat.indexOf("useDialogFocus(\n    detailsTarget !== null && viewer === null")) + 2,
  );
  assert.match(detailsFocusCall, /deferInitialFocus: true/);
  const restoreViewer = chat.slice(
    chat.indexOf("function restoreViewerFocus("),
    chat.indexOf("function startLongPress("),
  );
  assert.match(
    restoreViewer,
    /const candidates = preferTrigger\s*\? \[trigger, rowThumbnail\]\s*: \[rowThumbnail, trigger\]/,
  );
  assert.match(
    restoreViewer,
    /for \(const candidate of candidates\) \{\s*if \(candidate\?\.isConnected\) \{\s*candidate\.focus\(\);/,
  );
  assert.match(
    chat,
    /useEffect\(\(\) => \{\s*detailsTargetRef\.current = detailsTarget;\s*\}, \[detailsTarget\]\);/,
  );
  const back = chat.slice(
    chat.indexOf("platform.subscribeBackButton(() => {"),
    chat.indexOf("if (linkTargetRef.current)"),
  );
  assert.match(
    back,
    /if \(detailsTargetRef\.current\) \{\s*closeDetails\(\);\s*return true;\s*\}/,
  );
});

test("details target resolution, disappearance and cache updates stay live", () => {
  assert.match(
    chat,
    /const subscribePlaintextCache = \(listener: \(\) => void\) =>\s*plaintextCache\.subscribe\(listener\);\s*const getPlaintextCacheVersion = \(\) => plaintextCache\.version;/,
  );
  assert.match(
    chat,
    /const plaintextVersion = useSyncExternalStore\(\s*subscribePlaintextCache,\s*getPlaintextCacheVersion,\s*getPlaintextCacheVersion,\s*\);/,
  );
  assert.match(
    chat,
    /const effectiveMessages = useMemo\(\s*\(\) => messages\.map\(effectiveMessageForViewer\),[\s\S]*?\[messages, plaintextVersion, autoDecryptOn, address\],\s*\);/,
  );
  assert.match(
    chat,
    /const messageMap = useMemo\(\s*\(\) => new Map\(effectiveMessages\.map\(\(m\) => \[m\.id, m\]\)\),\s*\[effectiveMessages\],\s*\);/,
  );
  assert.match(
    chat,
    /const detailsMessage = detailsTarget\s*\? messageMap\.get\(detailsTarget\.id\) \?\? null\s*: null;/,
  );
  assert.match(
    chat,
    /if \(!detailsTarget\) \{\s*return;\s*\}\s*if \(!detailsMessage\) \{\s*closeDetails\(\);\s*\}/,
  );
  assert.match(
    chat,
    /const detailsCopyText = detailsMessage\s*\? messageCopyText\(effectiveMessageForViewer\(detailsMessage\)\)\s*: "";/,
  );
});

test("details copy uses the shared text rule, keeps the page open and alerts inline", () => {
  const copy = chat.slice(
    chat.indexOf("async function copyDetailsMessage("),
    chat.indexOf("// Whether this peer is already blocked"),
  );
  assert.match(
    copy,
    /const text = messageCopyText\(effectiveMessageForViewer\(message\)\);/,
  );
  assert.match(copy, /if \(!text\.trim\(\)\) \{\s*return;\s*\}/);
  assert.match(copy, /await clipboard\.writeText\(text\);/);
  assert.match(copy, /setCopyError\(""\);\s*setMessageToast\(t\.report\.messageCopied\);/);
  assert.match(copy, /catch \{\s*setCopyError\(t\.report\.copyFailed\);\s*\}/);
  assert.doesNotMatch(copy, /closeDetails|closeMessageMenu/);
});

test("details state clears on address, lock, session invalidation, deletion and unmount", () => {
  const clear = chat.slice(
    chat.indexOf("const clearReceiptOverlay = useCallback"),
    chat.indexOf("const scheduleReceiptRefresh = useCallback"),
  );
  assert.match(clear, /setMessageMenuTarget\(null\);/);
  assert.match(clear, /setMenuLayout\(null\);/);
  assert.match(clear, /setCopyError\(""\);/);
  assert.match(clear, /setDetailsTarget\(null\);/);
  assert.match(clear, /detailsReturnRef\.current = null;/);
  assert.match(clear, /messageAnchorRef\.current = null;/);
  assert.match(
    chat,
    /if \(!sessionInvalidation \|\| !isSessionInvalidated\(\)\) \{\s*return;\s*\}\s*setDetailsTarget\(null\);\s*setMessageMenuTarget\(null\);\s*setMenuLayout\(null\);\s*setCopyError\(""\);\s*detailsReturnRef\.current = null;\s*messageAnchorRef\.current = null;/,
  );
  const toggle = chat.slice(
    chat.indexOf("const wasLoaded = autoDecryptLoadedRef.current;"),
    chat.indexOf("}, [\n    applyMessages,\n    autoDecryptOn,"),
  );
  assert.match(toggle, /setDetailsTarget\(null\);/);
  assert.match(toggle, /detailsReturnRef\.current = null;/);
  assert.match(chat, /detailsTarget\?\.id \?\? ""/);
  assert.match(chat, /detailsTarget !== null;/);
  const clearer = chat.slice(
    chat.indexOf("return registerAddressDraftClearer(address, () => {"),
    chat.indexOf("}, () => ({\n      revision: draftClearRevisionRef.current,"),
  );
  assert.match(clearer, /setMessageMenuTarget\(null\);/);
  assert.match(clearer, /setMenuLayout\(null\);/);
  assert.match(clearer, /setCopyError\(""\);/);
  assert.match(clearer, /setDetailsTarget\(null\);/);
  assert.match(clearer, /detailsReturnRef\.current = null;/);
  assert.match(clearer, /messageAnchorRef\.current = null;/);
  assert.match(
    chat,
    /detailsTargetRef\.current = null;\s*detailsReturnRef\.current = null;\s*document\.removeEventListener\("pointerdown"/,
  );
});

test("MessageDetails is a read-only full-screen dialog with metadata and actions", () => {
  assert.match(details, /export function MessageDetails\(/);
  assert.match(details, /import \{[\s\S]*MessageBodyGate[\s\S]*\} from "\.\/delayedDecrypt\/index\.ts";/);
  assert.match(details, /ref=\{dialogRef\}\s*className="detail-page"\s*role="dialog"\s*aria-modal="true"\s*aria-labelledby="message-details-title"/);
  assert.match(details, /aria-label=\{t\.back\}\s*data-native-action="back"\s*onClick=\{onBack\}/);
  assert.match(details, /<h1 id="message-details-title">\{t\.chat\.messageDetails\}<\/h1>/);
  assert.match(details, /<MessageBodyGate[\s\S]{0,220}address=\{address\}[\s\S]{0,160}message=\{message\}[\s\S]{0,160}core=\{core\}[\s\S]{0,120}t=\{t\}[\s\S]{0,120}setting=\{setting\}[\s\S]{0,200}onRevealed=\{\(\) => \{\s*requestAnimationFrame\(\(\) => \{\s*bubbleRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*\}\);\s*\}\}/);
  assert.match(details, /tabIndex=\{-1\}/);
  assert.match(details, /<dl className="detail-card">/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.from\}<\/dt>/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.sentAt\}<\/dt>/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.status\}<\/dt>/);
  assert.match(details, /<dt className="detail-label">\{t\.chat\.receivedByServer\}<\/dt>/);
  assert.match(details, /formatMessageDetailsTime\(message\.sentAt, locale\)/);
  assert.match(details, /peerDisplayTitle\(peerNote, peerNickname, message\.address\)/);
  assert.match(details, /displayAddress\(ownAddress\)/);
  assert.match(details, /displayAddress\(message\.address\)/);
  assert.match(details, /t\.chat\.you/);
  assert.match(details, /t\.chat\.received/);
  assert.match(details, /mine &&\s*\(message\.status === "sent" \|\| message\.status === "delivered"\) &&\s*message\.receivedAt != null &&\s*Number\.isFinite\(message\.receivedAt\) &&\s*message\.receivedAt > 0/);
  assert.match(details, /<MessageStatusIcon status=\{message\.status\} \/>/);
  assert.match(details, /className="detail-actions" role="group"/);
  assert.match(details, /className=\{`detail-btn primary\$\{replyable \? "" : " disabled"\}`\}/);
  assert.match(details, /disabled=\{!replyable\}/);
  assert.match(details, /aria-disabled=\{!replyable \? "true" : undefined\}/);
  assert.match(details, /\{t\.chat\.reply\}/);
  assert.match(details, /className="detail-btn secondary"/);
  assert.match(details, /disabled=\{!canCopy\}/);
  assert.match(details, /aria-disabled=\{!canCopy \? "true" : undefined\}/);
  assert.match(details, /\{t\.chat\.copyMessage\}/);
  assert.match(details, /className="detail-alert" role="alert">\s*\{copyError\}/);
  assert.match(details, /className="ob-toast detail" role="status" aria-live="polite"/);
  // Reply and quote are supported; no delete/forward/edit/retract, no internal ids or read receipts.
  assert.doesNotMatch(details, /deleteMessage|forward|retract/);
  assert.doesNotMatch(details, /message\.id|messageId|read_at|created_at|read receipt/i);
});

test("MessageDetails renders content read-only without media side effects", () => {
  assert.match(details, /rawNoticeKind/);
  assert.match(details, /t\.chat\.unknownMessage/);
  assert.match(details, /t\.chat\.undecodableMessage/);
  assert.match(details, /t\.chat\.photo/);
  assert.match(details, /t\.chat\.voiceMessage/);
  assert.match(details, /formatVoiceDuration\(attachment\.durationMs \?\? 0\)/);
  assert.match(details, /viewWithLocalCopy\(downloads\[previewId\], localSeed\)/);
  assert.doesNotMatch(details, /MessageText|message-link|role="link"|<a\b/);
  assert.doesNotMatch(
    details,
    /startDownload|openImage|MediaViewer|VoicePlayer|autoPlay|<audio|onPlay|onDownload|onOpen/,
  );
});

test("details styles cover overlay, wrapping, touch targets and dark/light tokens", () => {
  assert.match(
    styles,
    /^\.page:has\(> \.detail-page\) \{\s*position: relative;\s*\}/m,
  );
  const page = styles.match(/^\.detail-page \{[^}]*\}/m)?.[0] ?? "";
  assert.match(page, /position: absolute/);
  assert.match(page, /height: var\(--keel-vv-height, 100dvh\)/);
  assert.match(page, /overflow: hidden/);
  const head = styles.match(/^\.detail-head \{[^}]*\}/m)?.[0] ?? "";
  assert.match(head, /min-height: 58px/);
  const body = styles.match(/^\.detail-body \{[^}]*\}/m)?.[0] ?? "";
  assert.match(body, /overflow-y: auto/);
  assert.match(body, /padding: 14px 12px 24px/);
  const wrap = styles.match(/^\.detail-bubble-wrap \.msg,\s*\.detail-bubble-wrap \.msg-envelope \{[^}]*\}/m)?.[0] ?? "";
  assert.match(wrap, /max-width: 86%/);
  const card = styles.match(/^\.detail-card \{[^}]*\}/m)?.[0] ?? "";
  assert.match(card, /border-radius: 16px/);
  assert.match(card, /background: var\(--surface\)/);
  assert.match(card, /border: 1px solid var\(--line\)/);
  const address = styles.match(/^\.detail-address \{[^}]*\}/m)?.[0] ?? "";
  assert.match(address, /font-family: ui-monospace/);
  assert.match(address, /overflow-wrap: anywhere/);
  assert.match(address, /user-select: text/);
  assert.match(address, /-webkit-user-select: text/);
  const btn = styles.match(/^\.detail-btn \{[^}]*\}/m)?.[0] ?? "";
  assert.match(btn, /width: 100%/);
  assert.match(btn, /min-height: 48px/);
  assert.match(btn, /border-radius: 6px/);
  assert.match(styles, /^\.detail-btn\.secondary \{[^}]*border: 1px solid var\(--border-control\);/m);
  assert.match(styles, /^\.detail-btn:disabled \{[^}]*opacity: 0\.45;/m);
  assert.match(styles, /^\.detail-btn:focus-visible \{[^}]*outline: 2px solid var\(--focus-ring\);/m);
  const alert = styles.match(/^\.detail-alert \{[^}]*\}/m)?.[0] ?? "";
  assert.match(alert, /border: 1px solid var\(--danger-border\)/);
  assert.match(alert, /background: var\(--danger-bg\)/);
  assert.match(alert, /color: var\(--danger-ink\)/);
  assert.match(styles, /^\.ob-toast\.detail \{\s*bottom: 24px;\s*\}/m);
  assert.match(styles, /^\.detail-media-placeholder \{[^}]*min-height: 96px;/m);
});

// ---------------------------------------------------------------------------
// Behavior tests: execute the actual edge-swipe expression and details
// close/reply functions from ChatScreen, plus the shared back router and
// dialog focus implementations.
// ---------------------------------------------------------------------------

function extractFunction(sourceText: string, signature: string): string {
  const start = sourceText.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const bodyMarker = sourceText.indexOf(") {", start);
  assert.ok(bodyMarker >= 0, `missing body for ${signature}`);
  let depth = 0;
  for (let index = bodyMarker + 2; index < sourceText.length; index += 1) {
    const char = sourceText[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return sourceText.slice(start, index + 1);
      }
    }
  }
  return assert.fail(`unterminated ${signature}`);
}

const EDGE_BLOCKER_NAMES = [
  "detailsTarget",
  "linkTarget",
  "contactOpen",
  "reportTarget",
  "blockConfirm",
  "messageMenuTarget",
  "headerMenu",
  "attachMenu",
  "photoPickerOpen",
  "viewer",
  "paywallOpen",
  "recording",
  "recordStarting",
  "pickingImages",
  "mediaFlow",
] as const;

function evaluateEdgeSwipeBlocked(state: Record<string, unknown>): boolean {
  const marker = "const edgeSwipeBlocked =";
  const start = chat.indexOf(marker);
  assert.ok(start >= 0, "edgeSwipeBlocked is missing");
  const expressionStart = start + marker.length;
  const end = chat.indexOf(";", expressionStart);
  assert.ok(end > expressionStart, "edgeSwipeBlocked is unterminated");
  const expression = chat.slice(expressionStart, end);
  const evaluate = new Function(
    ...EDGE_BLOCKER_NAMES,
    `return Boolean(${expression});`,
  ) as (...values: unknown[]) => boolean;
  return evaluate(...EDGE_BLOCKER_NAMES.map((name) => state[name]));
}

test("details open does not block edge swipe while other overlays still do", () => {
  const idle = {
    // Details are open: the edge swipe must now go to the details back router.
    detailsTarget: { id: "m1" },
    linkTarget: null,
    contactOpen: false,
    reportTarget: null,
    blockConfirm: false,
    messageMenuTarget: null,
    headerMenu: false,
    attachMenu: false,
    photoPickerOpen: false,
    viewer: null,
    paywallOpen: false,
    recording: null,
    recordStarting: false,
    pickingImages: false,
    mediaFlow: { phase: "idle" },
  };
  assert.equal(evaluateEdgeSwipeBlocked(idle), false);

  const blockers: Record<string, unknown> = {
    linkTarget: { kind: "url" },
    contactOpen: true,
    reportTarget: { peer: "kl1peer" },
    blockConfirm: true,
    messageMenuTarget: { kind: "message" },
    headerMenu: true,
    attachMenu: true,
    photoPickerOpen: true,
    viewer: { entries: [], index: 0 },
    paywallOpen: true,
    recording: { startedAt: 1 },
    recordStarting: true,
    pickingImages: true,
    mediaFlow: { phase: "picking" },
  };
  for (const [key, value] of Object.entries(blockers)) {
    assert.equal(
      evaluateEdgeSwipeBlocked({ ...idle, [key]: value }),
      true,
      key,
    );
  }
});

class FakeBubble {
  isConnected = true;
  readonly focusCalls: Array<FocusOptions | undefined> = [];
  focus(options?: FocusOptions): void {
    this.focusCalls.push(options);
  }
}

async function loadDetailsActions() {
  const closeSource = extractFunction(chat, "function closeDetails(");
  const replySource = extractFunction(
    chat,
    "function startReplyFromDetails(",
  );
  const compiled = await transform(`${closeSource}\n${replySource}`, {
    loader: "ts",
  });
  const factory = new Function(
    "detailsTargetRef",
    "setDetailsTarget",
    "setCopyError",
    "detailsReturnRef",
    "HTMLElement",
    "canReply",
    "setReplyTargetId",
    "draftRef",
    `${compiled.code}\nreturn { closeDetails, startReplyFromDetails };`,
  ) as (
    detailsTargetRef: { current: { id: string } | null },
    setDetailsTarget: (value: { id: string } | null) => void,
    setCopyError: (value: string) => void,
    detailsReturnRef: { current: FakeBubble | null },
    elementType: typeof FakeBubble,
    canReply: (message: { status?: string }) => boolean,
    setReplyTargetId: (value: string | null) => void,
    draftRef: {
      current: { focus: (options?: FocusOptions) => void } | null;
    },
  ) => {
    closeDetails: (opts?: { restoreFocus?: boolean }) => void;
    startReplyFromDetails: (message: {
      id: string;
      status?: string;
    }) => void;
  };
  return factory;
}

async function createDetailsHarness() {
  const factory = await loadDetailsActions();
  const events: string[] = [];
  const bubble = new FakeBubble();
  const focusBubble = bubble.focus.bind(bubble);
  bubble.focus = (options?: FocusOptions) => {
    events.push("focus:bubble");
    focusBubble(options);
  };
  const draft = {
    focusCalls: [] as Array<FocusOptions | undefined>,
    focus(options?: FocusOptions) {
      events.push("focus:draft");
      this.focusCalls.push(options);
    },
  };
  const detailsTargetRef = {
    current: { id: "m1" } as { id: string } | null,
  };
  const detailsReturnRef = {
    current: bubble as FakeBubble | null,
  };
  const setDetailsTarget = (value: { id: string } | null) => {
    events.push(`details:${value?.id ?? "null"}`);
  };
  const setCopyError = (value: string) => {
    events.push(`copyError:${value}`);
  };
  const setReplyTargetId = (value: string | null) => {
    events.push(`reply:${value ?? "null"}`);
  };
  const canReply = (message: { status?: string }) =>
    message.status !== "expired";
  const actions = factory(
    detailsTargetRef,
    setDetailsTarget,
    setCopyError,
    detailsReturnRef,
    FakeBubble,
    canReply,
    setReplyTargetId,
    { current: draft },
  );
  return {
    ...actions,
    events,
    bubble,
    draft,
    detailsTargetRef,
    detailsReturnRef,
    setDetailsTarget,
    setCopyError,
    setReplyTargetId,
    canReply,
  };
}

test("startReplyFromDetails closes details, sets the reply target and focuses the draft", async () => {
  const harness = await createDetailsHarness();
  harness.startReplyFromDetails({ id: "m1", status: "sent" });

  assert.equal(harness.detailsTargetRef.current, null);
  assert.equal(harness.detailsReturnRef.current, null);
  assert.deepEqual(harness.bubble.focusCalls, [{ preventScroll: true }]);
  assert.deepEqual(harness.draft.focusCalls, [undefined]);
  const order = [
    harness.events.indexOf("details:null"),
    harness.events.indexOf("copyError:"),
    harness.events.indexOf("focus:bubble"),
    harness.events.indexOf("reply:m1"),
    harness.events.indexOf("focus:draft"),
  ];
  assert.ok(order.every((index) => index >= 0), JSON.stringify(harness.events));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(
    chat,
    /onReply=\{\(\) => \{\s*if \(detailsMessage\) \{\s*startReplyFromDetails\(detailsMessage\);\s*\}\s*\}\}/,
  );

  // A non-replyable row leaves details and focus untouched.
  const blocked = await createDetailsHarness();
  blocked.startReplyFromDetails({ id: "m1", status: "expired" });
  assert.deepEqual(blocked.detailsTargetRef.current, { id: "m1" });
  assert.equal(blocked.bubble.focusCalls.length, 0);
  assert.equal(blocked.draft.focusCalls.length, 0);
  assert.deepEqual(blocked.events, []);
});

test("closeDetails restores focus to the original bubble unless suppressed or detached", async () => {
  const harness = await createDetailsHarness();
  harness.closeDetails();
  assert.equal(harness.detailsTargetRef.current, null);
  assert.equal(harness.detailsReturnRef.current, null);
  assert.deepEqual(harness.bubble.focusCalls, [{ preventScroll: true }]);
  assert.ok(harness.events.includes("details:null"));
  assert.ok(harness.events.includes("copyError:"));

  const noRestore = await createDetailsHarness();
  noRestore.closeDetails({ restoreFocus: false });
  assert.equal(noRestore.detailsTargetRef.current, null);
  assert.equal(noRestore.detailsReturnRef.current, null);
  assert.equal(noRestore.bubble.focusCalls.length, 0);

  const detached = await createDetailsHarness();
  detached.bubble.isConnected = false;
  detached.closeDetails();
  assert.equal(detached.bubble.focusCalls.length, 0);
});

class EscapeDoc {
  activeElement: FakeFocusButton | null = null;
  private readonly listeners = new Map<
    string,
    Set<(event: unknown) => void>
  >();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set<(event: unknown) => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

class FakeFocusButton {
  disabled = false;
  hidden = false;
  rects = 1;
  focusCalls = 0;
  private readonly doc: EscapeDoc;
  constructor(doc: EscapeDoc) {
    this.doc = doc;
  }

  focus(): void {
    this.focusCalls += 1;
    this.doc.activeElement = this;
  }

  getClientRects(): DOMRectList {
    return { length: this.rects } as unknown as DOMRectList;
  }

  matches(selector: string): boolean {
    return selector.startsWith("button:not([disabled])")
      ? !this.disabled
      : false;
  }

  getAttribute(_name: string): string | null {
    return null;
  }
}

class FakeFocusRoot {
  readonly children: FakeFocusButton[] = [];
  isConnected = true;

  querySelector(selector: string): FakeFocusButton | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeFocusButton[] {
    return this.children.filter((child) => child.matches(selector));
  }

  contains(node: unknown): boolean {
    return node === this || this.children.includes(node as FakeFocusButton);
  }
}

test("Escape closes details and restores focus to the original bubble", async () => {
  const harness = await createDetailsHarness();
  const doc = new EscapeDoc();
  const root = new FakeFocusRoot();
  const backButton = new FakeFocusButton(doc);
  root.children.push(backButton);

  const g = globalThis as unknown as Record<string, unknown>;
  const saved = g.document;
  g.document = doc;
  try {
    const cleanup = installDialogFocus(
      root as unknown as HTMLElement,
      harness.closeDetails,
    );
    assert.equal(doc.activeElement, backButton);

    const event = {
      key: "Escape",
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
    };
    doc.emit("keydown", event);

    assert.equal(event.defaultPrevented, true);
    assert.equal(harness.detailsTargetRef.current, null);
    assert.equal(harness.detailsReturnRef.current, null);
    assert.deepEqual(harness.bubble.focusCalls, [{ preventScroll: true }]);
    cleanup();
  } finally {
    if (saved === undefined) {
      delete g.document;
    } else {
      g.document = saved;
    }
  }
});

test("backRouter gives viewer priority over details and falls through to chat pop after close", async () => {
  const backStart = chat.indexOf("platform.subscribeBackButton(() => {");
  const backEnd = chat.indexOf("onBackRef.current();", backStart);
  assert.ok(backStart >= 0 && backEnd > backStart);
  const backBody = chat.slice(backStart, backEnd);
  const viewerAt = backBody.indexOf("if (viewerRef.current)");
  const detailsAt = backBody.indexOf("if (detailsTargetRef.current)");
  const linkAt = backBody.indexOf("if (linkTargetRef.current)");
  assert.ok(viewerAt >= 0, "viewer back branch missing");
  assert.ok(detailsAt > viewerAt, "viewer must precede details back branch");
  assert.ok(linkAt > detailsAt, "details must precede other overlay back branches");
  assert.match(
    backBody.slice(detailsAt, linkAt),
    /if \(detailsTargetRef\.current\) \{\s*closeDetails\(\);\s*return true;\s*\}/,
  );

  const harness = await createDetailsHarness();
  const router = createBackRouter(() => {
    assert.fail("chat details back must consume the press");
  });
  const pageCalls: string[] = [];
  router.subscribe(() => {
    pageCalls.push("chat-pop");
    return true;
  });
  router.subscribe(() => {
    if (harness.detailsTargetRef.current) {
      harness.closeDetails();
      return true;
    }
    return false;
  });

  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(pageCalls, []);
  assert.equal(harness.detailsTargetRef.current, null);
  assert.deepEqual(harness.bubble.focusCalls, [{ preventScroll: true }]);

  // Once details are closed, the same press reaches the chat pop handler.
  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(pageCalls, ["chat-pop"]);
});
