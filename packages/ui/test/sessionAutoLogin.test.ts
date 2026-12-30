import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  autoLoginIfNeeded,
  isSessionEndedCode,
  rateLimitClock,
  rateLimitRemaining,
  rateLimitUntil,
  readLoginCooldownUntil,
  rememberLoginCooldownUntil,
  shouldAutoLogin,
  singleFlight,
} from "../src/sessionAutoLogin.ts";
import { STRINGS } from "../src/i18n.ts";

test("a logged-out session auto-logs-in", () => {
  assert.equal(shouldAutoLogin({ loggedIn: false }), true);
  assert.equal(shouldAutoLogin({ loggedIn: false, sessionInvalidated: true }), false);
  assert.equal(shouldAutoLogin({ loggedIn: true }), false);
});

test("a terminal session invalidation blocks automatic login", async () => {
  let statuses = 0;
  let logins = 0;
  const ended = await autoLoginIfNeeded({
    status: async () => {
      statuses += 1;
      return { loggedIn: true, address: "kl1ended" };
    },
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
    isSessionInvalidated: () => true,
  });
  assert.deepEqual(ended, { outcome: "ended" });
  assert.equal(statuses, 0, "no status read starts under the gate");
  assert.equal(logins, 0);

  // A terminal event landing while the status read is in flight also blocks
  // the login that would otherwise follow it.
  let invalidated = false;
  const raced = await autoLoginIfNeeded({
    status: async () => {
      invalidated = true;
      return { loggedIn: false };
    },
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
    isSessionInvalidated: () => invalidated,
  });
  assert.deepEqual(raced, { outcome: "ended" });
  assert.equal(logins, 0);
});

test("the login cooldown survives screen remounts in process memory", () => {
  rememberLoginCooldownUntil(null);
  assert.equal(readLoginCooldownUntil(), null);
  rememberLoginCooldownUntil(42_000);
  assert.equal(readLoginCooldownUntil(), 42_000);
  rememberLoginCooldownUntil(null);
  assert.equal(readLoginCooldownUntil(), null);
});

test("an unlocked session logs in automatically after the vault opens", async () => {
  let logins = 0;
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: false }),
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
  });
  assert.deepEqual(outcome, {
    outcome: "signed-in",
    status: { loggedIn: true },
  });
  assert.equal(logins, 1);
});

test("an already signed-in session sends no login", async () => {
  let logins = 0;
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: true }),
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
  });
  assert.deepEqual(outcome, {
    outcome: "signed-in",
    status: { loggedIn: true },
  });
  assert.equal(logins, 0);
});

test("a login completed while hidden converges on return without a second request", async () => {
  // The login succeeded while the page was hidden, so it skipped state
  // updates. The visibility bootstrap now sees a logged-in status and adopts
  // it instead of leaving the card up.
  let logins = 0;
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: true }),
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
  });
  assert.deepEqual(outcome, {
    outcome: "signed-in",
    status: { loggedIn: true },
  });
  assert.equal(logins, 0);
});

test("a refused or failed login falls back to the Sign in card", async () => {
  assert.deepEqual(
    await autoLoginIfNeeded({
      status: async () => ({ loggedIn: false }),
      login: async () => ({ loggedIn: false }),
    }),
    { outcome: "failed" },
  );
  assert.deepEqual(
    await autoLoginIfNeeded({
      status: async () => ({ loggedIn: false }),
      login: async () => {
        throw new Error("offline");
      },
    }),
    { outcome: "failed" },
  );
});

test("a rate-limited login carries the server's wait to the UI", async () => {
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: false }),
    login: async () => {
      throw Object.assign(new Error("limited"), {
        code: "RATE_LIMITED",
        retryAfterMs: 42_000,
      });
    },
  });
  assert.deepEqual(outcome, {
    outcome: "failed",
    code: "RATE_LIMITED",
    retryAfterMs: 42_000,
  });
});

test("the rate-limit wait is an instant, and retry unlocks at zero", () => {
  // No usable wait means no invented cooldown.
  assert.equal(rateLimitUntil(undefined, 1_000), null);
  assert.equal(rateLimitUntil(Number.NaN, 1_000), null);
  assert.equal(rateLimitUntil(0, 1_000), null);
  assert.equal(rateLimitUntil(-5, 1_000), null);
  assert.equal(rateLimitUntil(30_000, 1_000), 31_000);

  assert.equal(rateLimitRemaining(null, 5_000), 0);
  assert.equal(rateLimitRemaining(31_000, 30_999), 1);
  assert.equal(rateLimitRemaining(31_000, 31_000), 0);
  assert.equal(rateLimitRemaining(31_000, 40_000), 0);
});

test("the wait clock formats m:ss and never goes negative", () => {
  assert.equal(rateLimitClock(0), "0:00");
  assert.equal(rateLimitClock(-1), "0:00");
  assert.equal(rateLimitClock(1), "0:01");
  assert.equal(rateLimitClock(59_001), "1:00");
  assert.equal(rateLimitClock(299_000), "4:59");
  assert.equal(rateLimitClock(3_600_000), "60:00");
});

test("concurrent logins share one request; a settled call can retry", async () => {
  let calls = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const once = singleFlight(async () => {
    calls += 1;
    await gate;
    return "ok";
  });
  const first = once();
  const second = once();
  assert.equal(calls, 1, "two callers share the in-flight login");
  release();
  assert.deepEqual([await first, await second], ["ok", "ok"]);
  assert.equal(await once(), "ok");
  assert.equal(calls, 2, "after settling, a retry runs a new login");
});

test("a rejected login is shared once and the next attempt runs again", async () => {
  let calls = 0;
  const once = singleFlight(async () => {
    calls += 1;
    if (calls === 1) {
      throw new Error("offline");
    }
    return "ok";
  });
  const first = once();
  const second = once();
  await assert.rejects(first, /offline/);
  await assert.rejects(second, /offline/);
  assert.equal(calls, 1, "both callers shared the failed login");
  assert.equal(await once(), "ok");
  assert.equal(calls, 2, "a failure does not wedge the next attempt");
});

test("a failing session status propagates to the bootstrap error state", async () => {
  await assert.rejects(
    autoLoginIfNeeded({
      status: async () => {
        throw new Error("status failed");
      },
      login: async () => ({ loggedIn: true }),
    }),
    /status failed/,
  );
});

test("ChatsScreen and SettingsScreen wire the bootstrap", () => {
  const chats = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  // Bootstrap: status + login through the shared decision. The password
  // unlock is the sign-in, so no logout flag may suppress the login.
  assert.match(chats, /autoLoginIfNeeded\(\{/);
  assert.match(chats, /singleFlight\(\(\) => core\.sessionLogin\(\)\)/);
  assert.match(chats, /if \(outcome\.outcome === "signed-in"\)/);
  // The password unlock is the sign-in: no Sign in card or wording remains.
  assert.doesNotMatch(chats, /signIn|Sign in/);
  assert.doesNotMatch(chats, /explicitlySignedOut|setExplicitlySignedOut/);
  assert.doesNotMatch(settings, /explicitlySignedOut|setExplicitlySignedOut/);
  // Logging out ends the session and locks the vault, so the next unlock
  // signs in silently instead of showing a Sign in card. A failed lock fails
  // closed: the lock screen is not shown while the kernel may stay unlocked.
  // S2 moved both onto the account page.
  const account = readFileSync(
    new URL("../src/AccountPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    account,
    /core\.sessionLogout\(\)[\s\S]{0,500}lockVault\(core\)/,
  );
  assert.match(account, /catch \{\s*setLogoutError\(t\.settings\.account\.lockFailed\);\s*return;\s*\}/);
  assert.doesNotMatch(settings, /core\.sessionLogout/);
  // The removed card left no dead CSS behind.
  const styles = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(styles, /chats-session/);
  // Unmount and a hidden page both suppress state updates, and becoming
  // visible re-runs the bootstrap.
  assert.match(chats, /const canApply = useCallback/);
  assert.match(chats, /addEventListener\("visibilitychange", onVisibility\)/);
  // B1: the network gate opens before the automatic session_login, and a
  // failed gate falls back to the retryable error page, not to a Sign in card.
  assert.match(chats, /const gateOpen = await openGate\(\);/);
  assert.match(chats, /gateOpen[\s\S]{0,400}autoLoginIfNeeded\(\{/);
  assert.match(
    chats,
    /if \(!gateOpen\) \{\s*signedIn\.current = false;\s*setErrorCode\("NETWORK"\);\s*notifyNetworkFailure\(\);\s*setPhase\("error"\);\s*return;\s*\}/,
  );
  // Both login paths open the gate first.
  const bootstrapAt = chats.indexOf("const bootstrap = useCallback");
  const bootstrapEnd = chats.indexOf("useEffect(", bootstrapAt);
  assert.ok(bootstrapAt >= 0 && bootstrapEnd > bootstrapAt);
  const bootstrapBody = chats.slice(bootstrapAt, bootstrapEnd);
  assert.ok(
    bootstrapBody.indexOf("await openGate()") >= 0 &&
      bootstrapBody.indexOf("await openGate()") <
        bootstrapBody.indexOf("autoLoginIfNeeded({"),
    "bootstrap opens the gate before the automatic login",
  );
  // N1: a hidden page does no status/login work until it becomes visible.
  assert.match(
    chats,
    /if \(document\.hidden\) \{\s*bootstrapPending\.current = true;\s*return;\s*\}/,
  );
  // A login that finished while hidden converges through the bootstrap on
  // return: status is consulted first, so no second login is sent.
  assert.match(chats, /if \(bootstrapPending\.current\) \{/);
  assert.match(chats, /void bootstrap\(\);\s*return;/);
});

test("a login failure carries the kernel code through", async () => {
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: false }),
    login: async () => {
      throw { code: "NETWORK" };
    },
  });
  assert.deepEqual(outcome, { outcome: "failed", code: "NETWORK" });
});

test("a signed-in result carries the login's address", async () => {
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: false }),
    login: async () => ({ loggedIn: true, address: "kl1signedin" }),
  });
  assert.deepEqual(outcome, {
    outcome: "signed-in",
    status: { loggedIn: true, address: "kl1signedin" },
  });
});

test("problem 12: pages read one shared session store", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const account = read("AccountPage.tsx");
  const appTabs = read("AppTabs.tsx");
  const settings = read("SettingsScreen.tsx");
  const keel = read("KeelApp.tsx");
  const chats = read("ChatsScreen.tsx");
  const auto = read("sessionAutoLogin.ts");
  // Pages hold no copy and do no reads of their own: they subscribe.
  for (const page of [account, appTabs, settings]) {
    assert.doesNotMatch(page, /sessionStatus\(/);
    assert.match(page, /useSessionView\(\)/);
  }
  assert.doesNotMatch(account, /\[address, setAddress\]/);
  assert.doesNotMatch(appTabs, /\[address, setAddress\]/);
  assert.doesNotMatch(account, /subscribeUiEvent\("session-updated"/);
  assert.doesNotMatch(appTabs, /subscribeUiEvent\("session-updated"/);
  assert.doesNotMatch(account, /session\.loggedIn \?/);
  assert.doesNotMatch(appTabs, /session\.loggedIn \?/);
  // Writers: boot read, event re-read, unlock re-read, and login result.
  assert.match(keel, /void refreshSessionView\(core\);/);
  assert.match(
    keel,
    /subscribeUiEvent\("session-updated", \(\) => \{\s*void refreshSessionView\(core\);/,
  );
  assert.match(chats, /updateSessionView\(outcome\.status\)/);
  // One update function, one direct caller: every other write goes through
  // the re-read/clear helpers that live beside it.
  const srcDir = new URL("../src/", import.meta.url);
  const updateCallers = readdirSync(srcDir)
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .filter((name) => name !== "sessionState.ts")
    .filter((name) =>
      /updateSessionView\(/.test(readFileSync(new URL(name, srcDir), "utf8")),
    );
  assert.deepEqual(updateCallers, ["ChatsScreen.tsx"]);
  assert.equal(
    (read("sessionState.ts").match(/function updateSessionView\(/g) ?? [])
      .length,
    1,
  );
  // A hard lock clears the address; a soft lock keeps it.
  const hardLock = keel.slice(
    keel.indexOf('subscribeUiEvent("app-locked"'),
    keel.indexOf('subscribeUiEvent("soft-locked"'),
  );
  assert.match(hardLock, /clearSessionView\(\)/);
  const softLock = keel.slice(
    keel.indexOf('subscribeUiEvent("soft-locked"'),
    keel.indexOf('subscribeUiEvent("session-updated"'),
  );
  assert.doesNotMatch(softLock, /clearSessionView\(\)/);
  // NETWORK keeps its own error code; AUTH_FAILED is only the no-code fallback.
  assert.match(chats, /setErrorCode\(outcome\.code \?\? "AUTH_FAILED"\)/);
  assert.equal(
    (chats.match(/setErrorCode\("AUTH_FAILED"\)/g) ?? []).length,
    0,
    "AUTH_FAILED is only the no-code fallback, never a fixed code",
  );
  assert.doesNotMatch(auto, /catch \{\s*return "failed";/);
});

test("only 4401/4403/4409 end the session on this device", () => {
  assert.equal(isSessionEndedCode(4401), true);
  assert.equal(isSessionEndedCode(4403), true);
  assert.equal(isSessionEndedCode(4409), true);
  // 4400 is terminal for the stream but the session survives it; unknown and
  // missing codes keep the old silent re-login.
  assert.equal(isSessionEndedCode(4400), false);
  assert.equal(isSessionEndedCode(1006), false);
  assert.equal(isSessionEndedCode(null), false);
  assert.equal(isSessionEndedCode(undefined), false);
});

test("the root gate owns terminal session end; ChatsScreen never re-dials", () => {
  const chats = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  const keel = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  // The local ended notice and its ws-status hint are gone.
  assert.doesNotMatch(chats, /lastCloseCode/);
  assert.doesNotMatch(chats, /type Phase = [^\n]*"ended"/);
  assert.doesNotMatch(chats, /setPhase\("ended"\)/);
  assert.doesNotMatch(chats, /t\.chats\.sessionEnded/);
  assert.doesNotMatch(chats, /const ended = useRef/);
  // The global gate suppresses bootstrap, status application and auto-login.
  assert.match(chats, /if \(isSessionInvalidated\(\)\) \{\s*return;\s*\}/);
  assert.match(
    chats,
    /const canApply = useCallback\(\s*\(\) =>\s*mounted\.current &&\s*!isSessionInvalidated\(\) &&/,
  );
  assert.match(
    chats,
    /isSessionInvalidated: \(\) =>\s*isSessionInvalidated\(\)/,
    "the 4409 terminal gate remains connected to auto-login",
  );
  assert.match(
    chats,
    /isSessionInvalidated: \(\) =>\s*isSessionInvalidated\(\) \|\|\s*!isRequestGenerationCurrent\(requestEpoch\)/,
    "deletion-flow generation changes also suppress auto-login",
  );
  // KeelApp subscribes ws-status before core_init, and only terminal close
  // codes set the global invalidation.
  const wsAt = keel.indexOf('core.subscribeUiEvent("ws-status", (payload) => {');
  const initAt = keel.indexOf("core.coreInit({ locale: osLocale");
  assert.ok(wsAt >= 0 && initAt > wsAt, "ws-status is registered before core_init");
  const wsEnd = keel.indexOf('core.subscribeUiEvent("app-locked"', wsAt);
  assert.ok(wsEnd > wsAt);
  const wsHandler = keel.slice(wsAt, wsEnd);
  assert.match(wsHandler, /payload\.state !== "stopped"/);
  assert.match(wsHandler, /isSessionEndedCode\(payload\.closeCode\)/);
  assert.match(wsHandler, /markSessionInvalidated\(payload\.closeCode\)/);
  // session-updated preserves the gate when already set; it never sets or
  // clears it by itself (so explicit logout/erase cannot trigger it).
  const sessionAt = keel.indexOf('core.subscribeUiEvent("session-updated", (payload)');
  const bioAt = keel.indexOf('core.subscribeUiEvent("bio-invalidated"', sessionAt);
  assert.ok(sessionAt >= 0 && bioAt > sessionAt);
  const sessionHandler = keel.slice(sessionAt, bioAt);
  assert.doesNotMatch(sessionHandler, /markSessionInvalidated|clearSessionInvalidation/);
  // Shared cooldown stays process-memory only.
  assert.doesNotMatch(chats, /localStorage|sessionStorage/);
  assert.match(chats, /readLoginCooldownUntil\(\)/);
  assert.match(chats, /rememberLoginCooldownUntil\(/);
  const auto = readFileSync(
    new URL("../src/sessionAutoLogin.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(auto, /localStorage|sessionStorage/);
  // New root-level copy, both locales; old chats ended copy removed.
  for (const locale of ["en", "zh-Hans"] as const) {
    const copy = STRINGS[locale].sessionEnded;
    assert.equal(copy.title.length > 0, true);
    assert.equal(copy.body.length > 0, true);
    assert.equal(copy.help.length > 0, true);
    assert.equal(copy.relogin.length > 0, true);
    assert.equal(copy.confirmTitle.length > 0, true);
    assert.equal(copy.confirmBody.length > 0, true);
    assert.equal(copy.confirmVerifyNote.length > 0, true);
    assert.equal(copy.confirm.length > 0, true);
    assert.equal(copy.cancel.length > 0, true);
    assert.equal(copy.verifyTitle.length > 0, true);
    assert.equal(copy.verifyBody.length > 0, true);
    assert.equal(copy.unlock.length > 0, true);
    assert.equal(STRINGS[locale].lock.biometricPrompting.length > 0, true);
    assert.equal(STRINGS[locale].lock.retryBiometrics.length > 0, true);
    assert.equal(copy.busy.length > 0, true);
    assert.equal(copy.retry.length > 0, true);
    assert.equal(copy.offline.length > 0, true);
    assert.equal(copy.failed.length > 0, true);
    assert.equal(copy.again.length > 0, true);
    assert.equal(copy.expiredTitle.length > 0, true);
    assert.equal(copy.expiredBody.length > 0, true);
    assert.equal("sessionEndedTitle" in STRINGS[locale].chats, false);
    assert.equal("sessionEnded" in STRINGS[locale].chats, false);
    assert.ok(STRINGS[locale].chats.rateLimitTitle.length > 0);
    assert.ok(STRINGS[locale].chats.rateLimitBody.length > 0);
    assert.ok(STRINGS[locale].chats.rateLimitWait("4:59").includes("4:59"));
    assert.ok(STRINGS[locale].chats.rateLimitRetry("4:59").includes("4:59"));
  }
  assert.equal(STRINGS["zh-Hans"].sessionEnded.title, "已在其它地方登录");
  assert.equal(STRINGS.en.sessionEnded.title, "Signed in elsewhere");
  assert.equal(STRINGS["zh-Hans"].sessionEnded.relogin, "在本机重新登录");
});

test("an INTERNAL login failure stays retryable, never 'signed out'", async () => {
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: false }),
    login: async () => {
      throw { code: "INTERNAL" };
    },
  });
  assert.deepEqual(outcome, { outcome: "failed", code: "INTERNAL" });
  // The chats screen maps it to the retryable error page; the root gate owns
  // terminal close codes.
  const chats = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(chats, /setErrorCode\(outcome\.code \?\? "AUTH_FAILED"\)/);
  assert.doesNotMatch(chats, /setPhase\("ended"\)/);
  assert.match(
    chats,
    /if \(outcome\.outcome === "ended" \|\| isSessionInvalidated\(\)\) \{\s*signedIn\.current = false;\s*pendingWakeRef\.current = false;\s*return;\s*\}/,
  );
});

test("the chats error state recognizes RATE_LIMITED and honors the wait", () => {
  const chats = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  // The code gets its own title/body with the countdown, and the generic copy
  // stays as the fallback for every other code.
  assert.match(chats, /t\.chats\.rateLimitTitle/);
  assert.match(chats, /t\.chats\.rateLimitBody/);
  assert.match(chats, /t\.chats\.rateLimitWait\(rateLimitLeft\)/);
  assert.match(chats, /t\.chats\.rateLimitRetry\(rateLimitLeft\)/);
  assert.match(chats, /t\.chats\.errorGeneric/);
  // A live cooldown blocks Retry and every automatic trigger.
  assert.match(
    chats,
    /disabled=\{errorCode === "RATE_LIMITED" && rateLimitWaiting\}/,
  );
  assert.match(
    chats,
    /rateLimitRemaining\(cooldown, Date\.now\(\)\) > 0/,
  );
  assert.match(chats, /rateLimitUntil\(outcome\.retryAfterMs, now\)/);
  // The failure log carries the code and the wait only. Scan the whole call
  // block: the template literal sits on the line after `console.warn(`.
  assert.ok(chats.includes("[keel] login failed code="));
  const lines = chats.split("\n");
  const calls: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes("console.warn")) {
      continue;
    }
    let block = lines[index];
    for (let next = index + 1; next < lines.length; next += 1) {
      block += `\n${lines[next]}`;
      if (lines[next].includes(");")) {
        break;
      }
    }
    calls.push(block);
  }
  assert.equal(calls.length, 2, "both failure paths log once");
  for (const call of calls) {
    assert.doesNotMatch(call, /password|mnemonic|address|token/i);
    assert.match(call, /code=/);
    assert.match(call, /retryAfterMs/);
  }
});
