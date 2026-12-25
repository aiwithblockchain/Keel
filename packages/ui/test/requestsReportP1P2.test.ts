import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const requests = source("../src/RequestsScreen.tsx");
const sheet = source("../src/ReportSheet.tsx");
const chat = source("../src/ChatScreen.tsx");
const tabs = source("../src/AppTabs.tsx");
const flow = source("../src/requestsFlow.ts");

test("P1-1 request actions always clear busy, including after accept navigation", () => {
  assert.equal(requests.match(/await runRequestAction\(/g)?.length, 2);
  assert.match(
    requests,
    /await runRequestAction\(\{\s*peer: request\.peer,\s*action: "accept",\s*isMounted: \(\) => mounted\.current,\s*setBusy,\s*run: \(\) => core\.requestAccept\(\{ peer: request\.peer \}\),\s*onSuccess: \(summary\) => \{[\s\S]*?onOpenConversation\(summary\.address, summary\.relation\);/,
  );
  assert.match(
    flow,
    /finally \{\s*if \(input\.isMounted\(\)\) \{\s*input\.setBusy\(null\);\s*\}\s*\}/,
  );
});

test("P1-2 report blocking converges RequestsScreen and ChatScreen", () => {
  // ReportSheet reports a completed Also block to its parent.
  assert.match(sheet, /onBlocked,/);
  assert.match(flow, /if \(!blockFailed\) \{\s*input\.onBlocked\?\.\(input\.address\);\s*\}/);

  // RequestsScreen removes the card, refreshes and listens to relation events.
  assert.match(requests, /onBlocked=\{handleReportBlocked\}/);
  assert.match(
    requests,
    /function handleReportBlocked\(peer: string\) \{\s*removePeerRequest\(peer\);\s*void refresh\(\);\s*\}/,
  );
  assert.match(
    requests,
    /core\.subscribeUiEvent\("relation-updated", \(\) => \{\s*void refresh\(\);\s*\}\)/,
  );

  // ChatScreen unifies block settlement across menu block, report Also block
  // and relation-updated events that only carry blockList.
  assert.match(
    chat,
    /function settlePeerBlocked\(exitAfterReport: boolean\): void \{\s*blockStateSeqRef\.current \+= 1;\s*setRelation\("blocked"\);\s*setPeerBlocked\(true\);/,
  );
  assert.match(chat, /setBlockConfirm\(false\);\s*settlePeerBlocked\(false\);/);
  assert.match(
    chat,
    /function handleReportBlocked\(peer: string\): void \{[\s\S]*?settlePeerBlocked\(true\);/,
  );
  assert.match(chat, /onBlocked=\{handleReportBlocked\}/);
  assert.match(
    chat,
    /core\.conversationList\(\)\.catch\(\(\) => null\),\s*blocks,\s*\]\)\.then\(\(\[list, blockList\]\) => \{/,
  );
  assert.match(
    chat,
    /if \(\s*blockList &&\s*isBlockedAddress\(blockList\.blocks, canonicalPeer\)\s*\) \{\s*settlePeerBlocked\(reportTargetRef\.current !== null\);\s*void refreshMessages\(\);\s*return;\s*\}/,
  );
  assert.match(
    chat,
    /if \(row\) \{\s*setRelation\(row\.relation\);\s*if \(blockList\) \{\s*blockExitHandledRef\.current = false;\s*setPeerBlocked\(false\);/,
  );
  // Blocked state drives the composer lock and notice even if relation is
  // stale, and a block during a report exits once the receipt is dismissed.
  assert.match(
    chat,
    /const effectiveRelation = peerBlocked === true \? "blocked" : relation;[\s\S]*?const notice = chatNoticeState\(effectiveRelation, requestExpired\);\s*const locked = composerLocked\(effectiveRelation, requestExpired\);/,
  );
  assert.match(
    chat,
    /const shouldExit = reportBlockedExitRef\.current;[\s\S]*?if \(shouldExit\) \{\s*onBackRef\.current\(\);\s*return;\s*\}/,
  );
});

test("P2-2 and P2-3 reject confirmation starts on Cancel and failure refreshes", () => {
  assert.match(
    requests,
    /useDialogFocus\(\s*confirmPeer !== null,\s*confirmDialogRef,\s*closeConfirm,\s*"\[data-confirm-cancel\]",\s*\)/,
  );
  assert.match(requests, /data-confirm-cancel/);
  assert.match(
    requests,
    /onFailure: \(\) => \{\s*setActionError\(t\.requests\.actionFailed\);\s*focusAfterConfirmRef\.current = "failure";\s*\/\/ A failed reject may be stale[\s\S]*?void refresh\(\);\s*\},/,
  );
  assert.match(
    requests,
    /onFailure: \(\) => \{\s*setActionError\(t\.requests\.actionFailed\);\s*\/\/ The request may have changed server-side[\s\S]*?void refresh\(\);\s*\},/,
  );
  // A refreshed list without the confirmed peer closes the stale dialog.
  assert.match(
    requests,
    /if \(!requests\.some\(\(request\) => request\.peer === confirmPeer\)\) \{\s*if \(focusAfterConfirmRef\.current === null\) \{\s*focusAfterConfirmRef\.current = "success";\s*\}\s*setConfirmPeer\(null\);/,
  );
});

test("B3 reject in-flight blocks Cancel, Escape and system back until settled", () => {
  assert.match(requests, /const rejectSubmittingRef = useRef\(false\);/);
  assert.match(
    requests,
    /async function reject\(peer: string\) \{\s*if \(busy \|\| rejectSubmittingRef\.current \|\| !online\) \{\s*return;\s*\}/,
  );
  // The guard is set synchronously before awaiting the command and lives in a
  // ref so the long-lived focus/back handlers never read a stale closure.
  assert.match(
    requests,
    /rejectSubmittingRef\.current = true;\s*try \{\s*cancelRef\.current\?\.focus\(\);\s*setActionError\(""\);\s*await runRequestAction\(\{\s*peer,\s*action: "reject",[\s\S]*?\}\);\s*\} finally \{\s*rejectSubmittingRef\.current = false;\s*\}/,
  );
  // closeConfirm returns before mutating any state, covering Cancel click,
  // Escape via useDialogFocus, and system back.
  assert.match(
    requests,
    /function closeConfirm\(\) \{\s*if \(rejectSubmittingRef\.current\) \{\s*return;\s*\}\s*focusAfterConfirmRef\.current = null;/,
  );
  assert.match(
    requests,
    /useDialogFocus\(\s*confirmPeer !== null,\s*confirmDialogRef,\s*closeConfirm,\s*"\[data-confirm-cancel\]",\s*\)/,
  );
  assert.match(
    requests,
    /if \(confirmRef\.current !== null\) \{\s*closeConfirm\(\);\s*return true;/,
  );
  assert.match(
    requests,
    /<button\s+className="ghost"\s+type="button"\s+ref=\{cancelRef\}\s+data-confirm-cancel\s+onClick=\{closeConfirm\}\s*>/,
  );
  // Cancel stays focusable while Reject is disabled, and a stale-list refresh
  // cannot close the dialog mid-flight either.
  assert.match(
    requests,
    /disabled=\{busy\?\.action === "reject" \|\| !online\}/,
  );
  assert.match(
    requests,
    /if \(\s*confirmPeer === null \|\|\s*phase === "loading" \|\|\s*phase === "error" \|\|\s*rejectSubmittingRef\.current\s*\) \{\s*return;\s*\}/,
  );
  // Failure keeps the dialog open with the inline error and refresh; both
  // success and failure release the ref in finally so Close works again.
  assert.match(
    requests,
    /onFailure: \(\) => \{\s*setActionError\(t\.requests\.actionFailed\);\s*focusAfterConfirmRef\.current = "failure";\s*\/\/ A failed reject may be stale[\s\S]*?void refresh\(\);\s*\},/,
  );
  assert.match(
    requests,
    /onSuccess: \(\) => \{\s*removePeerRequest\(peer\);\s*focusAfterConfirmRef\.current = "success";\s*confirmReturnRef\.current = null;\s*confirmOpenerRef\.current = null;\s*setConfirmPeer\(null\);\s*onRejected\?\.\(\);\s*\},/,
  );
  // The stale effect must rerun when busy settles so an in-flight reject is
  // re-evaluated only after submission releases its guard.
  assert.match(
    requests,
    /if \(!requests\.some\(\(request\) => request\.peer === confirmPeer\)\) \{[\s\S]*?setConfirmPeer\(null\);\s*\}\s*\}, \[busy, confirmPeer, phase, requests\]\);/,
  );
});

test("B4 stale confirm close prioritizes inline actionError over next card/back", () => {
  assert.match(
    requests,
    /if \(intent === "success" && confirmPeer === null\) \{\s*focusAfterConfirmRef\.current = null;\s*if \(actionError && inlineActionErrorRef\.current\) \{\s*inlineActionErrorRef\.current\.focus\(\);\s*return;\s*\}\s*if \(phase === "ready"\) \{/,
  );
  // The failure-path focus call sits inside try so an extreme focus throw still
  // releases the reject guard through finally.
  assert.match(
    requests,
    /rejectSubmittingRef\.current = true;\s*try \{\s*cancelRef\.current\?\.focus\(\);\s*setActionError\(""\);\s*await runRequestAction\(\{\s*peer,\s*action: "reject",/,
  );
  // B3 still returns before state mutation on all three close paths.
  assert.match(
    requests,
    /function closeConfirm\(\) \{\s*if \(rejectSubmittingRef\.current\) \{\s*return;\s*\}\s*focusAfterConfirmRef\.current = null;/,
  );
  assert.match(
    requests,
    /useDialogFocus\(\s*confirmPeer !== null,\s*confirmDialogRef,\s*closeConfirm,\s*"\[data-confirm-cancel\]",\s*\)/,
  );
  assert.match(
    requests,
    /if \(confirmRef\.current !== null\) \{\s*closeConfirm\(\);\s*return true;/,
  );
});

test("report submit notifies the parent synchronously at start and finish", () => {
  assert.match(
    sheet,
    /if \(submitting \|\| rateLimitWaiting\) \{\s*return;\s*\}\s*onSubmittingChangeRef\.current\?\.\(true\);\s*setSubmitting\(true\);/,
  );
  assert.match(
    sheet,
    /\} finally \{\s*setSubmitting\(false\);\s*onSubmittingChangeRef\.current\?\.\(false\);\s*\}/,
  );
});

test("AppTabs rejected toast resets its 4.5s timer on identical text and clears on root return", () => {
  assert.match(tabs, /const \[listToast, setListToastState\] = useState\(""\);/);
  assert.match(
    tabs,
    /const listToastTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\);/,
  );
  assert.match(
    tabs,
    /function setListToast\(message: string\) \{\s*if \(listToastTimer\.current !== null\) \{\s*clearTimeout\(listToastTimer\.current\);\s*listToastTimer\.current = null;\s*\}\s*setListToastState\(message\);\s*if \(message\) \{\s*listToastTimer\.current = setTimeout\(\(\) => \{\s*listToastTimer\.current = null;\s*setListToastState\(""\);\s*\}, 4500\);\s*\}\s*\}/,
  );
  assert.match(
    tabs,
    /useEffect\(\s*\(\) => \(\) => \{\s*if \(listToastTimer\.current !== null\) \{\s*clearTimeout\(listToastTimer\.current\);\s*listToastTimer\.current = null;\s*\}\s*\},\s*\[\],\s*\);/,
  );
  // The old value-keyed effect never reran for two identical toasts.
  assert.doesNotMatch(tabs, /useEffect\(\(\) => \{\s*if \(!listToast\)/);
  // A requests-page toast must not surface again on the Chats root; chat
  // block toasts still go through setListToast and remain visible there.
  assert.match(
    tabs,
    /if \(returnedToChatsRoot\(previousTabs\.current, tabs\)\) \{\s*setReadTick\(\(tick\) => tick \+ 1\);\s*if \(topPage\(previousTabs\.current, "chats"\)\?\.kind === "requests"\) \{\s*setListToast\(""\);\s*\}\s*\}/,
  );
});

test("P2-4 RATE_LIMITED shows its copy, countdown and disables retry until expiry", () => {
  assert.match(
    flow,
    /if \(code === "RATE_LIMITED"\) \{\s*const retryAfterMs = error\?\.retryAfterMs;\s*return typeof retryAfterMs === "number" &&\s*Number\.isFinite\(retryAfterMs\) &&\s*retryAfterMs > 0\s*\? \{ kind: "rateLimited", retryAfterMs \}\s*: \{ kind: "rateLimited" \};/,
  );
  assert.match(sheet, /info\.kind === "rateLimited"\s*\?\s*t\.report\.errorRateLimited/);
  assert.match(
    sheet,
    /if \(info\.kind === "rateLimited"\) \{\s*const now = Date\.now\(\);\s*setRateLimitNow\(now\);\s*setRateLimitUntilAt\(rateLimitUntil\(info\.retryAfterMs, now\)\);/,
  );
  assert.match(sheet, /setInterval\(tick, 1000\)/);
  assert.match(sheet, /disabled=\{submitting \|\| rateLimitWaiting\}/);
  assert.match(sheet, /t\.report\.rateLimitWait\(rateLimitLeft\)/);
  assert.match(sheet, /error\.kind === "rateLimited" \? null : ` \$\{t\.report\.retryHint\}`/);
  assert.ok(STRINGS.en.report.errorRateLimited.length > 0);
  assert.ok(STRINGS["zh-Hans"].report.errorRateLimited.length > 0);
  assert.match(STRINGS.en.report.rateLimitWait("1:00"), /1:00/);
  assert.match(STRINGS["zh-Hans"].report.rateLimitWait("1:00"), /1:00/);
});

test("P2-5 close, Escape and system back are locked while submitting", () => {
  assert.match(
    sheet,
    /function requestClose\(\) \{\s*if \(submitting\) \{\s*return;\s*\}\s*onClose\(\);\s*\}/,
  );
  assert.match(sheet, /useDialogFocus\(true, dialogRef, requestClose\);/);
  assert.match(
    sheet,
    /<button[\s\S]*?disabled=\{submitting\}[\s\S]*?onClick=\{requestClose\}/,
  );
  assert.match(
    sheet,
    /onSubmittingChangeRef\.current\?\.\(submitting\);/,
  );
  assert.match(
    sheet,
    /onSubmittingChangeRef\.current\?\.\(false\);/,
  );
  assert.match(requests, /onSubmittingChange=\{\(submitting\) => \{\s*reportSubmittingRef\.current = submitting;\s*\}\}/);
  assert.match(
    requests,
    /if \(reportRef\.current !== null\) \{\s*if \(!reportSubmittingRef\.current\) \{\s*closeReport\(\);\s*\}\s*return true;\s*\}/,
  );
  assert.match(chat, /onSubmittingChange=\{\(submitting\) => \{\s*reportSubmittingRef\.current = submitting;\s*\}\}/);
  assert.match(
    chat,
    /if \(reportTargetRef\.current\) \{\s*if \(!reportSubmittingRef\.current\) \{\s*closeReport\(\);\s*\}\s*return true;\s*\}/,
  );
  assert.match(chat, /function closeReport\(\) \{\s*if \(reportSubmittingRef\.current\) \{\s*return;\s*\}/);
  assert.match(requests, /function closeReport\(\) \{\s*if \(reportSubmittingRef\.current\) \{\s*return;\s*\}/);
});

test("P3 copy, focus restoration and rejected toast", () => {
  assert.equal(STRINGS.en.requests.rejectedToast, "Rejected and blocked");
  assert.equal(STRINGS["zh-Hans"].requests.rejectedToast, "已拒绝并拉黑");
  assert.doesNotMatch(STRINGS.en.report.blockFailedNote, /menu|screen/i);
  assert.doesNotMatch(STRINGS["zh-Hans"].report.blockFailedNote, /菜单|此页|重新拉黑/);
  assert.match(STRINGS.en.report.blockFailedNote, /blocking failed/i);
  assert.match(STRINGS["zh-Hans"].report.blockFailedNote, /拉黑失败/);
  assert.match(STRINGS.en.report.blockFailedNote, /^The report was submitted, but blocking failed\.$/);
  assert.equal(STRINGS["zh-Hans"].report.blockFailedNote, "举报已提交，但拉黑失败。");

  assert.match(sheet, /ref=\{receiptDoneRef\}/);
  assert.match(sheet, /if \(receipt\) \{\s*receiptDoneRef\.current\?\.focus\(\);\s*\}/);

  assert.match(
    requests,
    /returnTo instanceof HTMLElement &&\s*returnTo\.isConnected &&\s*\(returnTo as HTMLButtonElement\)\.disabled !== true/,
  );
  assert.match(chat, /returnTo instanceof HTMLElement && returnTo\.isConnected/);

  assert.match(
    tabs,
    /onRejected=\{\(\) => setListToast\(t\.requests\.rejectedToast\)\}/,
  );
  assert.match(tabs, /toast=\{surfaceActive \? listToast : ""\}/);
  assert.match(
    requests,
    /\{toast \? \(\s*<div className="ob-toast" role="status" aria-live="polite">\s*\{toast\}\s*<\/div>\s*\) : null\}/,
  );
});
