import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  clearSessionView,
  getSessionView,
  refreshSessionView,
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
