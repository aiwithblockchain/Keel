import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  clearSessionInvalidation,
  clearSessionView,
  getSessionInvalidation,
  getSessionInvalidationEpoch,
  getSessionView,
  isSessionInvalidated,
  markSessionInvalidated,
  refreshSessionView,
  subscribeSessionInvalidation,
  subscribeSessionView,
  updateSessionView,
} from "../src/sessionState.ts";

test("a login result publishes the address to every subscriber", () => {
  const seen: string[] = [];
  const stop = subscribeSessionView(() => {
    seen.push(getSessionView().address);
  });
  updateSessionView({ loggedIn: true, address: "kl1store" });
  assert.deepEqual(getSessionView(), { address: "kl1store", loggedIn: true });
  assert.deepEqual(seen, ["kl1store"]);
  updateSessionView({ loggedIn: true, address: "kl1store" });
  assert.deepEqual(seen, ["kl1store"], "an unchanged status sends no update");
  stop();
  updateSessionView({ loggedIn: true, address: "kl1missed" });
  assert.deepEqual(seen, ["kl1store"], "an unsubscribed listener is gone");
});

test("a failed re-read keeps the last known view", async () => {
  updateSessionView({ loggedIn: true, address: "kl1keep" });
  await refreshSessionView({
    sessionStatus: async () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual(getSessionView(), { address: "kl1keep", loggedIn: true });
});

test("event re-reads and login results converge on the same view", async () => {
  updateSessionView({ loggedIn: true, address: "kl1event" });
  await refreshSessionView({
    sessionStatus: async () => ({ loggedIn: true, address: "kl1event" }),
  });
  assert.deepEqual(getSessionView(), { address: "kl1event", loggedIn: true });
  // Logout keeps local data; the view follows the kernel status only.
  await refreshSessionView({
    sessionStatus: async () => ({ loggedIn: false }),
  });
  assert.deepEqual(getSessionView(), { address: "", loggedIn: false });
});

test("a hard lock clears the address; a soft lock leaves it", () => {
  updateSessionView({ loggedIn: true, address: "kl1hard" });
  clearSessionView();
  assert.deepEqual(getSessionView(), { address: "", loggedIn: false });
  // A soft lock has no clear call: it only pauses the queue.
  updateSessionView({ loggedIn: true, address: "kl1soft" });
  assert.deepEqual(getSessionView(), { address: "kl1soft", loggedIn: true });
});

test("the session store and the network permission state machine stay decoupled", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const state = read("sessionState.ts");
  const gate = read("networkGate.ts");
  assert.doesNotMatch(state, /networkGate|networkPermission/i);
  assert.doesNotMatch(gate, /sessionState|SessionView|sessionStatus/);
});

test("only terminal close codes set the global session invalidation gate", () => {
  clearSessionInvalidation();
  const seen: Array<string | null> = [];
  const stop = subscribeSessionInvalidation(() => {
    seen.push(getSessionInvalidation()?.reason ?? null);
  });
  for (const ignored of [4400, 1000, 1006, null, undefined]) {
    markSessionInvalidated(ignored);
    assert.equal(isSessionInvalidated(), false, `code ${String(ignored)} ignored`);
  }
  assert.deepEqual(seen, []);
  const before = getSessionInvalidationEpoch();
  markSessionInvalidated(4401);
  assert.deepEqual(getSessionInvalidation(), {
    closeCode: 4401,
    reason: "expired",
  });
  assert.equal(isSessionInvalidated(), true);
  assert.equal(getSessionInvalidationEpoch(), before + 1);
  assert.deepEqual(seen, ["expired"]);
  clearSessionInvalidation();
  assert.equal(isSessionInvalidated(), false);
  assert.deepEqual(seen, ["expired", null]);
  stop();
  markSessionInvalidated(4403);
  assert.deepEqual(seen, ["expired", null]);
  assert.deepEqual(getSessionInvalidation(), {
    closeCode: 4403,
    reason: "expired",
  });
  clearSessionInvalidation();
  markSessionInvalidated(4409);
  assert.deepEqual(getSessionInvalidation(), {
    closeCode: 4409,
    reason: "replaced",
  });
  clearSessionInvalidation();
});

test("a repeated 4409 after a successful relogin shows the neutral again note", () => {
  clearSessionInvalidation();
  markSessionInvalidated(4409);
  assert.equal(getSessionInvalidation()?.reason, "replaced");
  clearSessionInvalidation({ reloginSucceeded: true });
  assert.equal(isSessionInvalidated(), false);
  markSessionInvalidated(4409);
  assert.deepEqual(getSessionInvalidation(), {
    closeCode: 4409,
    reason: "again",
  });
  // Plain erase/new-vault clear resets the relogin note.
  clearSessionInvalidation();
  markSessionInvalidated(4409);
  assert.equal(getSessionInvalidation()?.reason, "replaced");
  clearSessionInvalidation();
});

test("a repeated terminal event while invalidated bumps the epoch but stays gated", () => {
  clearSessionInvalidation();
  markSessionInvalidated(4409);
  const first = getSessionInvalidation();
  const epoch = getSessionInvalidationEpoch();
  markSessionInvalidated(4409);
  assert.equal(getSessionInvalidation(), first, "same fail-closed gate state");
  assert.equal(getSessionInvalidationEpoch(), epoch + 1);
  clearSessionInvalidation();
});

test("clearing invalidation closes the generation for in-flight relogin checks", () => {
  clearSessionInvalidation();
  markSessionInvalidated(4401);
  const epoch = getSessionInvalidationEpoch();
  clearSessionInvalidation();
  assert.equal(getSessionInvalidationEpoch(), epoch + 1);
  // Redundant clears do not move the generation again.
  clearSessionInvalidation();
  assert.equal(getSessionInvalidationEpoch(), epoch + 1);
});
