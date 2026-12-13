import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  EXPLICIT_SIGN_OUT_KEY,
  autoLoginIfNeeded,
  explicitlySignedOut,
  setExplicitlySignedOut,
  shouldAutoLogin,
  singleFlight,
  type SessionStorage,
} from "../src/sessionAutoLogin.ts";

function fakeStorage(initial: Record<string, string> = {}): SessionStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

test("the explicit logout flag survives a round trip", () => {
  const storage = fakeStorage();
  assert.equal(explicitlySignedOut(storage), false);
  setExplicitlySignedOut(storage, true);
  assert.equal(explicitlySignedOut(storage), true);
  assert.equal(storage.getItem(EXPLICIT_SIGN_OUT_KEY), "1");
  setExplicitlySignedOut(storage, false);
  assert.equal(explicitlySignedOut(storage), false);
});

test("a broken storage reads as not signed out and never throws", () => {
  const broken: SessionStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  assert.equal(explicitlySignedOut(broken), false);
  assert.doesNotThrow(() => setExplicitlySignedOut(broken, true));
  assert.equal(explicitlySignedOut(null), false);
  assert.doesNotThrow(() => setExplicitlySignedOut(null, true));
});

test("only a logged-out session without an explicit logout auto-logs-in", () => {
  assert.equal(
    shouldAutoLogin({ loggedIn: false, explicitlySignedOut: false }),
    true,
  );
  assert.equal(
    shouldAutoLogin({ loggedIn: false, explicitlySignedOut: true }),
    false,
  );
  assert.equal(
    shouldAutoLogin({ loggedIn: true, explicitlySignedOut: false }),
    false,
  );
});

test("an unlocked session logs in automatically after the vault opens", async () => {
  let logins = 0;
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: false }),
    explicitlySignedOut: false,
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
  });
  assert.equal(outcome, "signed-in");
  assert.equal(logins, 1);
});

test("an explicit logout is never overridden by the bootstrap", async () => {
  let logins = 0;
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: false }),
    explicitlySignedOut: true,
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
  });
  assert.equal(outcome, "signed-out");
  assert.equal(logins, 0);
});

test("an already signed-in session sends no login", async () => {
  let logins = 0;
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: true }),
    explicitlySignedOut: false,
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
  });
  assert.equal(outcome, "signed-in");
  assert.equal(logins, 0);
});

test("a login completed while hidden converges on return without a second request", async () => {
  // The Sign in tap succeeded while the page was hidden, so it skipped state
  // updates. The visibility bootstrap now sees a logged-in status and adopts
  // it (the flag is cleared by the caller) instead of leaving the card up.
  let logins = 0;
  const outcome = await autoLoginIfNeeded({
    status: async () => ({ loggedIn: true }),
    explicitlySignedOut: false,
    login: async () => {
      logins += 1;
      return { loggedIn: true };
    },
  });
  assert.equal(outcome, "signed-in");
  assert.equal(logins, 0);
});

test("a refused or failed login falls back to the Sign in card", async () => {
  assert.equal(
    await autoLoginIfNeeded({
      status: async () => ({ loggedIn: false }),
      explicitlySignedOut: false,
      login: async () => ({ loggedIn: false }),
    }),
    "failed",
  );
  assert.equal(
    await autoLoginIfNeeded({
      status: async () => ({ loggedIn: false }),
      explicitlySignedOut: false,
      login: async () => {
        throw new Error("offline");
      },
    }),
    "failed",
  );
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
      explicitlySignedOut: false,
      login: async () => ({ loggedIn: true }),
    }),
    /status failed/,
  );
});

test("ChatsScreen and SettingsScreen wire the bootstrap and the flag", () => {
  const chats = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  // Bootstrap: status + login through the shared decision, and a successful
  // login clears the explicit logout flag.
  assert.match(chats, /autoLoginIfNeeded\(\{/);
  assert.match(chats, /singleFlight\(\(\) => core\.sessionLogin\(\)\)/);
  assert.match(chats, /setExplicitlySignedOut\(storage, false\)/);
  assert.match(chats, /if \(outcome === "signed-in"\)/);
  assert.match(chats, /setPhase\("signedOut"\)/);
  // Unmount and a hidden page both suppress state updates, and becoming
  // visible re-runs the bootstrap.
  assert.match(chats, /const canApply = useCallback/);
  assert.match(chats, /if \(!canApply\(\)\) \{\s*return;\s*\}/);
  assert.match(chats, /addEventListener\("visibilitychange", onVisibility\)/);
  // B1: the network gate opens before the automatic session_login, and a
  // failed gate falls back to the Sign in card instead of the error page.
  assert.match(chats, /const gateOpen = await openGate\(\);/);
  assert.match(chats, /gateOpen[\s\S]{0,400}autoLoginIfNeeded\(\{/);
  assert.match(
    chats,
    /if \(!gateOpen\) \{\s*signedIn\.current = false;\s*setPhase\("signedOut"\);\s*return;\s*\}/,
  );
  // The manual Sign in tap opens the gate before its login too.
  assert.match(
    chats,
    /if \(!gateOpen\) \{\s*setSignInError\(t\.chats\.signInFailed\);\s*return;\s*\}\s*const status = await loginOnce\(\)/,
  );
  // Ordering, checked inside each function rather than across the whole file:
  // both login paths open the gate first.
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
  const signInAt = chats.indexOf("async function signIn()");
  const signInEnd = chats.indexOf("const showRequests", signInAt);
  assert.ok(signInAt >= 0 && signInEnd > signInAt);
  const signInBody = chats.slice(signInAt, signInEnd);
  assert.ok(
    signInBody.indexOf("await openGate()") >= 0 &&
      signInBody.indexOf("await openGate()") <
        signInBody.indexOf("await loginOnce()"),
    "the manual Sign in opens the gate before its login",
  );
  // N1: a hidden page does no status/login work until it becomes visible.
  assert.match(
    chats,
    /if \(document\.hidden\) \{\s*bootstrapPending\.current = true;\s*return;\s*\}/,
  );
  // A login that finished while hidden converges through the bootstrap on
  // return: status is consulted first, so no second login is sent.
  assert.match(
    chats,
    /if \(signInPending\.current \|\| bootstrapPending\.current\)/,
  );
  assert.match(chats, /void bootstrap\(\);\s*return;/);
  // A completed logout persists the choice before leaving the page.
  assert.match(
    settings,
    /setExplicitlySignedOut\(browserSessionStorage\(\), true\)/,
  );
});
