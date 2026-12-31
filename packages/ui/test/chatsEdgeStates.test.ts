import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const requests = source("../src/RequestsScreen.tsx");
const chats = source("../src/ChatsScreen.tsx");
const styles = source("../src/styles.css");
const keelApp = source("../src/KeelApp.tsx");

test("message request actions use three equal columns in compliance order", () => {
  const rule = styles.match(/\.req-actions \{[^}]*\}/)?.[0] ?? "";
  assert.match(rule, /display: grid;/);
  assert.match(rule, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/);
  assert.match(
    requests,
    /\{t\.requests\.show\}[\s\S]*?\{t\.report\.report\}[\s\S]*?\{t\.requests\.block\}/,
    "filtered cards order Show / Report / Block",
  );
  assert.match(
    requests,
    /\{accepting \? t\.requests\.acceptBusy : t\.requests\.accept\}[\s\S]*?\{t\.report\.report\}[\s\S]*?\{t\.requests\.reject\}/,
    "normal cards order Accept / Report / Reject",
  );
  assert.equal(requests.match(/setReportPeer\(request\.peer\)/g)?.length, 2);
});

test("filtered request quotes stay muted and quotes clamp at six lines", () => {
  const quote = styles.match(/\.req-quote \{[^}]*\}/)?.[0] ?? "";
  assert.match(quote, /display: -webkit-box;/);
  assert.match(quote, /-webkit-box-orient: vertical;/);
  assert.match(quote, /-webkit-line-clamp: 6;/);
  assert.match(quote, /overflow: hidden;/);
  assert.match(quote, /white-space: pre-wrap;/);
  assert.match(quote, /line-height: 1\.45;/);
  const filtered = styles.match(/\.req-quote\.filtered \{[^}]*\}/)?.[0] ?? "";
  assert.match(filtered, /color: var\(--text-muted\);/);
  assert.doesNotMatch(filtered, /--brass/);
  assert.doesNotMatch(requests, /requests\.expand|showMore|Read more/i);
});

test("requests loading, error and empty states follow the design spec", () => {
  const skeleton = styles.match(/\.req-skeleton \{[^}]*\}/)?.[0] ?? "";
  assert.match(skeleton, /height: 176px;/);
  assert.match(skeleton, /border-radius: 14px;/);
  assert.match(requests, /className="skeleton req-skeleton"/);
  assert.match(requests, /className="chats-loading" aria-busy="true"/);
  assert.match(requests, /className="chats-error" role="alert"/);
  assert.match(requests, /t\.requests\.errorRef\(errorCode \|\| "INTERNAL"\)/);
  assert.match(requests, /retrying \? t\.requests\.retrying : t\.retry/);
  assert.match(requests, /t\.requests\.emptyTitle/);
  assert.match(requests, /t\.requests\.emptyBody/);
  assert.ok(!requests.includes("chats-pad"), "Requests has no duplicate chats-pad");
  assert.ok(!styles.includes(".chats-pad"), "the dead chats-pad class is gone");
  const content = styles.match(/\.content\.requests \{[^}]*\}/)?.[0] ?? "";
  assert.match(content, /display: flex;/);
  assert.match(content, /flex-direction: column;/);
  assert.match(content, /gap: 12px;/);
  assert.match(content, /padding-bottom: 24px;/);
  assert.doesNotMatch(content, /--keel-(env|nav-safe|safe)-/);
});

test("requests offline disables writes but Show stays available", () => {
  assert.match(requests, /const \[online, setOnline\] = useState\(true\)/);
  assert.match(requests, /subscribeUiEvent\("ws-status"/);
  assert.match(requests, /core\s*\.sessionStatus\(\)/);
  const showButton = requests.match(
    /<button\s+className="secondary"\s+type="button"\s+onClick=\{\(\) => reveal\(request\.id\)\}[\s\S]*?\{t\.requests\.show\}[\s\S]*?<\/button>/,
  )?.[0];
  assert.ok(showButton, "Show button exists");
  assert.doesNotMatch(showButton, /disabled=/, "Show is local and stays enabled");
  assert.equal(
    requests.match(/disabled=\{disabled \|\| !online\}/g)?.length,
    5,
    "Report/Block (folded) and Accept/Report/Reject (normal) disable offline",
  );
  assert.match(
    requests,
    /disabled=\{busy\?\.action === "reject" \|\| !online\}/,
    "confirming Reject also disables offline",
  );
  assert.match(
    requests,
    /async function accept\(request: MessageRequest\) \{\s*if \(busy \|\| !online\) \{\s*return;\s*\}/,
  );
  assert.match(
    requests,
    /async function reject\(peer: string\) \{\s*if \(busy \|\| rejectSubmittingRef\.current \|\| !online\) \{\s*return;\s*\}/,
  );
});

test("requests NETWORK errors distinguish online and offline with probe Retry", () => {
  assert.equal(
    STRINGS.en.requests.errorNetwork,
    "Network error. Nothing was changed.",
  );
  assert.equal(
    STRINGS.en.requests.errorOffline,
    "Can't connect. Check your connection, then retry.",
  );
  assert.equal(
    STRINGS["zh-Hans"].requests.errorOffline,
    "无法连接网络，请检查网络后重试。",
  );
  assert.match(
    requests,
    /errorCode === "NETWORK"\s*\?\s*online\s*\?\s*t\.requests\.errorNetwork\s*:\s*t\.requests\.errorOffline/,
  );
  assert.match(
    requests,
    /if \(errorCode === "NETWORK"\) \{\s*void retryConnection\(\(\) => void refresh\(true\)\);\s*return;\s*\}/,
  );
  assert.match(requests, /subscribeNetworkReady\(\(\) => \{/);
  assert.match(requests, /notifyNetworkFailure\(\);/);
  const retryButton = requests.match(
    /<button\s+className="secondary"\s+type="button"\s+disabled=\{retrying\}[\s\S]*?<\/button>/,
  )?.[0];
  assert.ok(retryButton, "Retry button disables while probing");
  assert.match(retryButton, /aria-busy=\{retrying \|\| undefined\}/);
});

test("reject/block confirm reuses useDialogFocus and keeps focus in the dialog", () => {
  assert.match(
    requests,
    /import \{ useDialogFocus \} from "\.\/dialogFocus\.ts";/,
  );
  assert.match(
    requests,
    /useDialogFocus\(\s*confirmPeer !== null,\s*confirmDialogRef,\s*closeConfirm,\s*"\[data-confirm-cancel\]",\s*\)/,
  );
  assert.match(
    requests,
    /<div\s+className="dialog"\s+ref=\{confirmDialogRef\}\s+aria-busy=\{busy\?\.action === "reject" \|\| undefined\}\s*>/,
  );
  assert.match(
    requests,
    /function closeConfirm\(\) \{\s*if \(rejectSubmittingRef\.current\) \{\s*return;\s*\}\s*focusAfterConfirmRef\.current = null;\s*setConfirmPeer\(null\);/,
  );
  assert.match(requests, /confirmReturnRef\.current = trigger;/);
  assert.match(
    requests,
    /if \(returnTo instanceof HTMLElement && returnTo\.isConnected\) \{\s*returnTo\.focus\(\);/,
  );
  assert.match(requests, /onClick=\{closeConfirm\}/);
  assert.match(
    requests,
    /onClick=\{\(event\) => openConfirm\(request\.peer, event\.currentTarget\)\}/,
  );

  // Submitting keeps focus on the still-enabled Cancel button; the focus call
  // lives inside try so an extreme throw still resets the guard in finally.
  assert.match(
    requests,
    /rejectSubmittingRef\.current = true;\s*try \{\s*cancelRef\.current\?\.focus\(\);\s*setActionError\(""\);\s*await runRequestAction\(\{\s*peer,\s*action: "reject",[\s\S]*?setBusy,/,
  );
  assert.match(
    requests,
    /<button\s+className="ghost"\s+type="button"\s+ref=\{cancelRef\}\s+data-confirm-cancel\s+onClick=\{closeConfirm\}\s*>/,
    "Cancel stays enabled while Reject is in flight",
  );
  assert.match(requests, /aria-busy=\{busy\?\.action === "reject" \|\| undefined\}/);

  // Success lands on the next card's first action, or the page back button.
  assert.match(
    requests,
    /focusAfterConfirmRef\.current = "success";\s*confirmReturnRef\.current = null;\s*confirmOpenerRef\.current = null;/,
  );
  assert.equal(
    requests.match(/focusAfterConfirmRef\.current = "success"/g)?.length,
    3,
    "demo/real reject success and stale-confirm close focus forward",
  );
  assert.equal(
    requests.match(/confirmOpenerRef\.current = null;/g)?.length,
    3,
    "success paths and the fallback consume the opener reference",
  );
  assert.match(
    requests,
    /\.req-actions button:not\(\[disabled\]\)/,
  );
  assert.match(requests, /backRef\.current\?\.focus\(\);/);
  assert.match(requests, /ref=\{listRef\}/);
  assert.match(requests, /ref=\{backRef\}/);

  // Failure returns focus to the confirm button (or the error/cancel fallback),
  // and after a busy close still reaches the opener or inline error.
  assert.match(
    requests,
    /setActionError\(t\.requests\.actionFailed\);\s*focusAfterConfirmRef\.current = "failure";/,
  );
  assert.match(requests, /confirmOpenerRef\.current = trigger;/);
  assert.match(
    requests,
    /const opener = confirmOpenerRef\.current;\s*confirmOpenerRef\.current = null;\s*if \(\s*opener instanceof HTMLElement &&\s*opener\.isConnected &&\s*\(opener as HTMLButtonElement\)\.disabled !== true\s*\) \{\s*opener\.focus\(\);/,
  );
  assert.match(
    requests,
    /if \(actionError && inlineActionErrorRef\.current\) \{\s*inlineActionErrorRef\.current\.focus\(\);/,
  );
  assert.match(requests, /ref=\{inlineActionErrorRef\}/);
  assert.match(
    requests,
    /<p\s+className="lock-error"\s+role="alert"\s+tabIndex=\{-1\}\s+ref=\{inlineActionErrorRef\}/,
  );
  assert.match(
    requests,
    /confirmButtonRef\.current && !confirmButtonRef\.current\.disabled\s*\?\s*confirmButtonRef\.current\s*:\s*\(confirmErrorRef\.current \?\? cancelRef\.current\)/,
  );
  assert.match(requests, /target\?\.focus\(\);/);
  assert.match(requests, /ref=\{confirmButtonRef\}/);
  assert.match(requests, /ref=\{confirmErrorRef\}/);

  // Escape and system back close the dialog before leaving the page.
  assert.match(requests, /\{confirmPeer !== null \? \(/);
  assert.match(
    requests,
    /if \(confirmRef\.current !== null\) \{\s*closeConfirm\(\);\s*return true;/,
  );
});

test("Chats error copy distinguishes offline and Retry probes the connection", () => {
  assert.equal(
    STRINGS.en.chats.errorNetwork,
    "Network error. Nothing was marked as read.",
  );
  assert.equal(
    STRINGS.en.chats.errorOffline,
    "Can't connect. Check your connection, then retry.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chats.errorOffline,
    "无法连接网络，请检查网络后重试。",
  );
  assert.match(chats, /const \[online, setOnline\] = useState\(true\)/);
  assert.match(
    chats,
    /if \(status\.connection\) \{\s*const connected = status\.connection\.state === "connected";\s*if \(mounted\.current\) \{\s*setOnline\(connected\);/,
  );
  assert.match(
    chats,
    /if \(mounted\.current\) \{\s*onlineEpoch\.current \+= 1;\s*setOnline\(payload\.state === "connected"\);/,
  );
  assert.match(chats, /t\.chats\.errorOffline/);
  assert.match(
    chats,
    /if \(errorCode === "NETWORK"\) \{\s*void retryConnection\(\(\) => void bootstrap\(\)\);\s*return;\s*\}/,
  );
  assert.match(chats, /errorCode === "RATE_LIMITED" && rateLimitWaiting/);
  assert.match(chats, /subscribeNetworkReady\(\(\) => \{/);
});

test("Chats keeps its cached list and request count on refresh failure", () => {
  assert.match(chats, /const hasLoadedRef = useRef\(false\)/);
  assert.match(chats, /const loadedPhaseRef = useRef<"ready" \| "empty">\("empty"\)/);
  assert.match(
    chats,
    /setPhase\(\(current\) => \{\s*if \(current === "ready" \|\| current === "empty"\) \{\s*return current;\s*\}\s*return hasLoadedRef\.current \? loadedPhaseRef\.current : "loading";\s*\}\)/,
    "refreshing keeps a loaded list visible",
  );
  assert.match(chats, /hasLoadedRef\.current = true;/);
  assert.match(
    chats,
    /const decision = decideRefreshFailure\(\{\s*hasCache: hasLoadedRef\.current,\s*code,\s*attempt: refreshRetryAttemptRef\.current,\s*\}\);/,
  );
  assert.match(
    chats,
    /if \(decision\.action === "retry"\) \{[\s\S]*?refreshRetryTimerRef\.current = scheduleConversationTimer\(/,
    "transient refresh failures retry silently from one bounded timer",
  );
  assert.match(
    chats,
    /if \(decision\.action === "cached-hint"\) \{\s*setRefreshErrorCode\(decision\.code\);\s*setErrorCode\(""\);\s*setPhase\(loadedPhaseRef\.current\);\s*return;\s*\}/,
    "a persistent cached failure keeps the list and shows only a hint",
  );
  assert.match(
    chats,
    /setErrorCode\(decision\.code\);\s*setPhase\("error"\);/,
    "only a cold start without cache replaces the page",
  );
  assert.match(chats, /const \[refreshErrorCode, setRefreshErrorCode\] = useState\(""\)/);
  assert.match(chats, /setRefreshErrorCode\(""\);/);
  assert.match(
    chats,
    /\{refreshErrorCode === "RATE_LIMITED" \? \(\s*<div className="chats-error refresh-error" role="alert">/,
  );
  assert.match(
    chats,
    /\) : refreshErrorCode \? \(\s*<div\s+className="refresh-strip refresh-error-hint"\s+role="alert"\s*>/,
    "other cached failures render a compact hint instead of the error card",
  );
  assert.match(chats, /\{t\.chats\.errorRef\(refreshErrorCode \|\| "INTERNAL"\)\}/);
  // The cached error renders alongside the request banner and list.
  const cachedStart = chats.indexOf(
    '{refreshErrorCode === "RATE_LIMITED" ? (',
  );
  const listStart = chats.indexOf('<div className="chats-list">', cachedStart);
  assert.ok(cachedStart > 0 && listStart > cachedStart);
  assert.match(chats.slice(cachedStart, listStart), /className="request-banner"/);
  // Cached errors retry via probe (NETWORK) or refresh in place.
  assert.match(
    chats,
    /if \(refreshErrorCode === "NETWORK"\) \{\s*void retryConnection\(\(\) => void refreshList\(\)\);\s*return;\s*\}/,
  );
});

test("Chats bootstrap does not clear a cached list during reconnect", () => {
  assert.match(
    chats,
    /if \(canApply\(\) && !hasLoadedRef\.current\) \{\s*setPhase\("session"\);\s*\}/,
    "bootstrap only shows the cold-start skeleton without a cache",
  );
  assert.match(
    chats,
    /if \(hasLoadedRef\.current\) \{\s*setRefreshErrorCode\("RATE_LIMITED"\);\s*setPhase\(loadedPhaseRef\.current\);\s*\} else \{\s*setErrorCode\("RATE_LIMITED"\);\s*setPhase\("error"\);\s*\}/,
    "a cooldown keeps the cached list and reports inline",
  );
  assert.match(
    chats,
    /if \(\s*mounted\.current &&\s*!document\.hidden &&\s*!retryingRef\.current\s*\) \{\s*onlineEpoch\.current \+= 1;\s*setOnline\(true\);\s*if \(hasLoadedRef\.current\) \{\s*void refreshList\(\);\s*\} else \{\s*void bootstrap\(\);\s*\}/,
    "network-ready refreshes a cached list in place instead of re-bootstrapping",
  );
});

test("Chats local conversation_list success never marks the connection online", () => {
  const runOnceStart = chats.indexOf("const runOnce = useCallback");
  const runOnceEnd = chats.indexOf("const refreshList = useCallback", runOnceStart);
  assert.ok(runOnceStart > 0 && runOnceEnd > runOnceStart);
  const runOnceBody = chats.slice(runOnceStart, runOnceEnd);
  assert.doesNotMatch(
    runOnceBody,
    /setOnline\(true\)/,
    "conversation_list is local DB and can succeed while offline",
  );
  assert.match(runOnceBody, /core\.conversationList\(\)/);
  // Requests' requestList is a server read, so its success proof stays.
  assert.match(requests, /setOnline\(true\);/);
});

test("online snapshots cannot overwrite newer ws-status events", () => {
  assert.match(requests, /const onlineEpoch = useRef\(0\)/);
  assert.match(
    requests,
    /const epoch = onlineEpoch\.current;[\s\S]*?if \(!mounted\.current \|\| onlineEpoch\.current !== epoch\) \{\s*return;\s*\}/,
  );
  assert.match(
    requests,
    /onlineEpoch\.current \+= 1;\s*setOnline\(payload\.state === "connected"\);/,
  );
  assert.match(
    requests,
    /if \(result === "ready"\) \{\s*onlineEpoch\.current \+= 1;\s*setOnline\(true\);\s*void refresh\(\);/,
  );
  assert.match(
    requests,
    /if \(\s*mounted\.current &&\s*!document\.hidden &&\s*!retryingRef\.current\s*\) \{\s*onlineEpoch\.current \+= 1;\s*setOnline\(true\);\s*void refresh\(\);/,
  );

  assert.match(chats, /const onlineEpoch = useRef\(0\)/);
  assert.match(
    chats,
    /const epoch = onlineEpoch\.current;[\s\S]*?if \(onlineEpoch\.current !== epoch\) \{\s*return;\s*\}/,
  );
  assert.match(
    chats,
    /onlineEpoch\.current \+= 1;\s*setOnline\(payload\.state === "connected"\);/,
  );
  assert.match(
    chats,
    /if \(result === "ready"\) \{\s*onlineEpoch\.current \+= 1;\s*setOnline\(true\);/,
  );
});

test("Retry follows the probe conclusion instead of a fixed timer", () => {
  assert.equal(STRINGS.en.chats.retrying, "Retrying…");
  assert.equal(STRINGS["zh-Hans"].chats.retrying, "正在重试…");
  assert.equal(STRINGS.en.requests.retrying, "Retrying…");
  assert.equal(STRINGS["zh-Hans"].requests.retrying, "正在重试…");

  for (const page of [requests, chats]) {
    assert.doesNotMatch(page, /RETRY_FALLBACK_MS|retryTimerRef|setTimeout\(/);
    assert.match(page, /const \[retrying, setRetrying\] = useState\(false\)/);
    assert.match(page, /const retryingRef = useRef\(false\)/);
    assert.match(
      page,
      /retryingRef\.current = true;\s*setRetrying\(true\);\s*let result: NetworkRetryResult;/,
    );
    assert.match(page, /result = await retryNetworkPermission\(\);/);
    assert.match(
      page,
      /if \(result === "failed"\) \{\s*\/\/ The shared dialog owns the failed judgment; keep the error card\.\s*return;\s*\}/,
    );
    assert.match(
      page,
      /if \(result === "ready"\) \{[\s\S]*?return;\s*\}\s*\/\/ No shared machine, no probe or no conclusion: retry locally once\.\s*fallback\(\);/,
    );
    assert.match(
      page,
      /mounted\.current = false;\s*retryingRef\.current = false;/,
      "unmount clears the in-flight guard",
    );
  }
  assert.match(chats, /disabled=\{retrying\}/);
  assert.match(chats, /aria-busy=\{retrying \|\| undefined\}/);
  assert.match(chats, /\{retrying \? t\.chats\.retrying : t\.retry\}/);
  assert.match(chats, /void retryConnection\(\(\) => void bootstrap\(\)\)/);
  assert.match(chats, /void retryConnection\(\(\) => void refreshList\(\)\)/);
  assert.match(requests, /void retryConnection\(\(\) => void refresh\(true\)\)/);

  // Requests folds overlapping refreshes into one cycle.
  assert.match(requests, /const drain = useRef<Promise<void> \| null>\(null\)/);
  assert.match(requests, /const rerun = useRef\(false\)/);
  assert.match(
    requests,
    /if \(drain\.current\) \{\s*rerun\.current = true;\s*return drain\.current;\s*\}/,
  );
  assert.match(requests, /finally \{\s*drain\.current = null;\s*\}/);
});

test("Chats inline rate-limit errors honor the shared cooldown", () => {
  const runOnceStart = chats.indexOf("const runOnce = useCallback");
  const runOnceEnd = chats.indexOf("const refreshList = useCallback", runOnceStart);
  const runOnceBody = chats.slice(runOnceStart, runOnceEnd);
  assert.match(
    runOnceBody,
    /const cooldown = cooldownUntilRef\.current;\s*if \(cooldown !== null && rateLimitRemaining\(cooldown, Date\.now\(\)\) > 0\) \{[\s\S]*?if \(hasLoadedRef\.current\) \{\s*setRefreshErrorCode\("RATE_LIMITED"\);\s*setPhase\(loadedPhaseRef\.current\);\s*\} else \{\s*setErrorCode\("RATE_LIMITED"\);\s*setPhase\("error"\);\s*\}\s*\}\s*return;/,
    "runOnce cannot bypass an active cooldown",
  );
  const inlineStart = chats.indexOf('className="chats-error refresh-error"');
  const inlineEnd = chats.indexOf("</div>", inlineStart);
  // The button block sits after the error text; take enough context for it.
  const inline = chats.slice(inlineStart, inlineEnd + 1200);
  assert.match(
    inline,
    /refreshErrorCode === "RATE_LIMITED" && rateLimitWaiting \? \(\s*<p className="hint">\s*\{t\.chats\.rateLimitWait\(rateLimitLeft\)\}/,
  );
  assert.match(
    inline,
    /disabled=\{\s*retrying \|\|\s*\(refreshErrorCode === "RATE_LIMITED" && rateLimitWaiting\)\s*\}/,
  );
  assert.match(
    inline,
    /if \(\s*refreshErrorCode === "RATE_LIMITED" &&\s*rateLimitWaiting\s*\) \{\s*return;\s*\}/,
  );
  assert.match(
    inline,
    /refreshErrorCode === "RATE_LIMITED" && rateLimitWaiting\s*\? t\.chats\.rateLimitRetry\(rateLimitLeft\)/,
  );
});

test("Chats demo fallback clears a stale refresh error", () => {
  const catchStart = chats.indexOf("The demo package must stay usable offline");
  assert.ok(catchStart > 0);
  const branch = chats.slice(catchStart, catchStart + 700);
  assert.match(
    branch,
    /hasLoadedRef\.current = true;\s*loadedPhaseRef\.current = "ready";\s*setRefreshErrorCode\(""\);\s*setPhase\("ready"\);/,
  );
});

test("base primary/secondary targets are 44/48 without lowering stage 1 rules", () => {
  assert.match(
    styles,
    /\.primary,\s*\.secondary,[\s\S]*?\{[^}]*min-height: 44px;/,
  );
  assert.match(
    styles,
    /html\.keel-platform-android \.primary,\s*html\.keel-platform-android \.secondary \{\s*min-height: 48px;\s*\}/,
  );
  const membershipCss = source("../src/membership.css");
  assert.match(
    membershipCss,
    /html\.keel-platform-android \.membership-paywall \.dialog-actions > button,\s*html\.keel-platform-android \.membership-manage \.dialog-actions > button \{\s*min-height: 48px;\s*\}/,
  );
  assert.match(
    membershipCss,
    /html\.keel-platform-android \.membership-notice-actions > button \{\s*min-height: 48px;\s*\}/,
  );
});

test("skeleton and refresh dot stop animating under reduced motion", () => {
  const reduced =
    [...styles.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/g)]
      .map((match) => match[0])
      .find((block) => block.includes(".skeleton")) ?? "";
  assert.match(
    reduced,
    /\.skeleton,\s*\.refresh-strip \.dot \{\s*animation: none;\s*\}/,
  );
});

test("the offline banner keeps the existing global connection-banner spec", () => {
  const banner = styles.match(/\.connection-banner \{[^}]*\}/)?.[0] ?? "";
  assert.match(banner, /min-height: 52px;/);
  assert.match(banner, /font-size: 17px;/);
  assert.match(banner, /font-weight: 400;/);
  assert.match(keelApp, /const bannerClass = `connection-banner/);
  assert.equal(
    STRINGS.en.connection.offline,
    "Can't connect. Pull to reconnect",
  );
  assert.equal(STRINGS.en.connection.offlineTerminal, "Can't connect");
  assert.match(STRINGS["zh-Hans"].connection.offline, /无法连接网络/);
  assert.ok(!requests.includes("offlineBar"));
  assert.ok(!chats.includes("offlineBar"));
});
