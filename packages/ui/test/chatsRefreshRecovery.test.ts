import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  REFRESH_RETRY_DELAYS_MS,
  TRANSIENT_REFRESH_ERROR_CODES,
  decideRefreshFailure,
  isTransientRefreshError,
  normalizeRefreshErrorCode,
} from "../src/chatsRefreshRecovery.ts";

const chats = readFileSync(
  new URL("../src/ChatsScreen.tsx", import.meta.url),
  "utf8",
);

test("cached transient failures retry silently and never replace the list", () => {
  for (const code of [
    "INTERNAL",
    "NETWORK",
    "VAULT_LOCKED",
    undefined,
    "",
  ]) {
    assert.equal(isTransientRefreshError(code), true);
    let attempt = 0;
    for (let index = 0; index < REFRESH_RETRY_DELAYS_MS.length; index += 1) {
      const decision = decideRefreshFailure({
        hasCache: true,
        code,
        attempt,
      });
      assert.equal(decision.action, "retry");
      assert.equal(decision.code, normalizeRefreshErrorCode(code));
      assert.equal(decision.delayMs, REFRESH_RETRY_DELAYS_MS[index]);
      assert.equal(decision.nextAttempt, attempt + 1);
      attempt = decision.nextAttempt ?? attempt;
    }
    const exhausted = decideRefreshFailure({ hasCache: true, code, attempt });
    assert.equal(
      exhausted.action,
      "cached-hint",
      "an exhausted cached failure keeps the list and only shows a hint",
    );
    assert.notEqual(exhausted.action, "full-error");
  }
  assert.ok(TRANSIENT_REFRESH_ERROR_CODES.includes("INTERNAL"));
  assert.ok(TRANSIENT_REFRESH_ERROR_CODES.includes("NETWORK"));
});

test("cached list recovers after a transient INTERNAL without surfacing an error", () => {
  // Two Paused->INTERNAL answers while the foreground unpause is still in
  // flight, then the retry succeeds. The policy never asks the screen to show
  // an error; success resets the attempt counter (clearRefreshRetry).
  let attempt = 0;
  const surfaced: string[] = [];
  for (let failure = 0; failure < 2; failure += 1) {
    const decision = decideRefreshFailure({
      hasCache: true,
      code: "INTERNAL",
      attempt,
    });
    if (decision.action === "retry") {
      attempt = decision.nextAttempt ?? attempt;
    } else {
      surfaced.push(decision.action);
    }
  }
  assert.deepEqual(surfaced, []);
  attempt = 0;
  assert.equal(
    decideRefreshFailure({ hasCache: true, code: "INTERNAL", attempt }).action,
    "retry",
    "a later failure after recovery starts a fresh bounded episode",
  );
  assert.match(
    chats,
    /clearRefreshRetry\(\);\s*setConversations\(shown\);/,
    "a successful list read clears the pending retry timer and attempt",
  );
  assert.match(
    chats,
    /setConversations\(shown\);\s*setErrorCode\(""\);\s*setRefreshErrorCode\(""\);/,
  );
});

test("cold start without cache retries transient failures before showing the card", () => {
  let attempt = 0;
  for (let failure = 0; failure < 2; failure += 1) {
    const decision = decideRefreshFailure({
      hasCache: false,
      code: "INTERNAL",
      attempt,
    });
    assert.equal(decision.action, "retry");
    assert.equal(decision.code, "INTERNAL");
    attempt = decision.nextAttempt ?? attempt;
  }
  assert.equal(
    decideRefreshFailure({ hasCache: false, code: "INTERNAL", attempt }).action,
    "retry",
    "still inside the bounded recovery window",
  );
});

test("cold start without cache still shows the error card after bounded retries", () => {
  for (const code of ["INTERNAL", "NETWORK", "VAULT_LOCKED"]) {
    let attempt = 0;
    for (let index = 0; index < REFRESH_RETRY_DELAYS_MS.length; index += 1) {
      const decision = decideRefreshFailure({
        hasCache: false,
        code,
        attempt,
      });
      assert.equal(decision.action, "retry");
      attempt = decision.nextAttempt ?? attempt;
    }
    const exhausted = decideRefreshFailure({ hasCache: false, code, attempt });
    assert.equal(exhausted.action, "full-error");
    assert.equal(exhausted.code, code);
  }
  for (const code of ["FORBIDDEN", "NOT_FOUND", "INVALID_INPUT", "RATE_LIMITED"]) {
    assert.equal(
      decideRefreshFailure({ hasCache: false, code, attempt: 0 }).action,
      "full-error",
      "a non-transient cold-start failure is shown immediately",
    );
    assert.equal(
      decideRefreshFailure({ hasCache: true, code, attempt: 0 }).action,
      "cached-hint",
      "a non-transient cached failure keeps the list and shows the hint",
    );
  }
  assert.match(
    chats,
    /\{phase === "error" \? \(\s*<div className="chats-error" role="alert">/,
  );
  assert.match(chats, /\{retrying \? t\.chats\.retrying : t\.retry\}/);
});

test("automatic retries are bounded and cannot loop or stack timers", () => {
  assert.ok(REFRESH_RETRY_DELAYS_MS.length >= 1);
  assert.ok(REFRESH_RETRY_DELAYS_MS.length <= 5);
  for (const delay of REFRESH_RETRY_DELAYS_MS) {
    assert.ok(Number.isFinite(delay) && delay > 0);
  }
  assert.equal(
    decideRefreshFailure({
      hasCache: false,
      code: "INTERNAL",
      attempt: REFRESH_RETRY_DELAYS_MS.length,
    }).action,
    "full-error",
  );
  assert.equal(
    decideRefreshFailure({
      hasCache: true,
      code: "INTERNAL",
      attempt: REFRESH_RETRY_DELAYS_MS.length,
    }).action,
    "cached-hint",
  );
  assert.equal(
    decideRefreshFailure({ hasCache: true, code: "INTERNAL", attempt: 9999 })
      .action,
    "cached-hint",
  );
  assert.equal(
    decideRefreshFailure({ hasCache: true, code: "INTERNAL", attempt: -1 })
      .action,
    "retry",
  );
  assert.equal(
    decideRefreshFailure({
      hasCache: true,
      code: "INTERNAL",
      attempt: Number.NaN,
    }).action,
    "retry",
  );
  assert.match(
    chats,
    /if \(refreshRetryTimerRef\.current === null\) \{\s*refreshRetryAttemptRef\.current = decision\.nextAttempt \?\? 0;\s*refreshRetryTimerRef\.current = scheduleConversationTimer\(\(\) => \{/,
    "only one retry timer can be pending at a time",
  );
  assert.doesNotMatch(
    chats,
    /setTimeout\(/,
    "the retry path goes through the timer helper and never schedules ad hoc",
  );
  assert.match(
    chats,
    /const clearRefreshRetry = useCallback\(\(\) => \{\s*if \(refreshRetryTimerRef\.current !== null\) \{\s*clearTimeout\(refreshRetryTimerRef\.current\);\s*refreshRetryTimerRef\.current = null;\s*\}\s*refreshRetryAttemptRef\.current = 0;\s*\}, \[\]\);/,
  );
});

test("ChatsScreen retries transient failures in place and refreshes on app-active", () => {
  assert.match(
    chats,
    /import \{ decideRefreshFailure \} from "\.\/chatsRefreshRecovery\.ts";/,
  );
  assert.match(
    chats,
    /if \(decision\.action === "retry"\) \{[\s\S]*?setErrorCode\(""\);[\s\S]*?if \(hasLoadedRef\.current\) \{\s*setRefreshErrorCode\(""\);\s*setPhase\(loadedPhaseRef\.current\);\s*\} else \{\s*setPhase\(\(current\) => \(current === "error" \? "loading" : current\)\);\s*\}/,
    "a retry never writes an error code or replaces a cached list",
  );
  assert.match(
    chats,
    /refreshRetryTimerRef\.current = scheduleConversationTimer\(\(\) => \{\s*refreshRetryTimerRef\.current = null;\s*if \(\s*mounted\.current &&\s*!document\.hidden &&\s*signedIn\.current &&\s*!deleteFlowActiveRef\.current &&\s*!deleteRecoveryPendingRef\.current\s*\) \{\s*void refreshListRef\.current\(\);/,
    "the timer reruns the single-flight refreshList rather than issuing its own command",
  );
  assert.match(
    chats,
    /const stop = platform\.subscribeAppState\(\(state\) => \{\s*if \(\s*state !== "active" \|\|/,
    "foreground app-active also triggers the refresh path",
  );
  const hintStart = chats.indexOf('className="refresh-strip refresh-error-hint"');
  assert.ok(hintStart > 0);
  const hintEnd = chats.indexOf("</div>", hintStart);
  const hint = chats.slice(hintStart, hintEnd);
  assert.doesNotMatch(
    hint,
    /t\.chats\.errorTitle/,
    "a cached failure hint never renders the full-card error title",
  );
});
