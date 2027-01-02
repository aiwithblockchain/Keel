import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  activateTab,
  activePage,
  createBackRouter,
  initialTabsState,
  openChatPage,
  openNewChatPage,
  openShareAddressPage,
  pageHidesTabs,
  popPage,
  pushPage,
  pushShareAddressPage,
  resetStack,
  returnedToChatsRoot,
  selectTab,
  TAB_IDS,
} from "../src/backRouter.ts";

const chatPage = {
  kind: "chat" as const,
  address: "kl1peer",
  relation: "accepted" as const,
};

test("the active page is the top of the active tab's stack", () => {
  const root = initialTabsState();
  assert.equal(activePage(root), null);

  const chat = pushPage(root, "chats", chatPage);
  assert.equal(activePage(chat)?.kind, "chat");

  const requests = pushPage(chat, "chats", { kind: "requests" });
  assert.equal(activePage(requests)?.kind, "requests");
  // Another tab's stack never wins.
  const onOther = selectTab(requests, "settings");
  assert.equal(activePage(onOther), null);
});

test("closing the last Chats page onto the root is a list-refresh transition", () => {
  const root = initialTabsState();
  const one = pushPage(root, "chats", chatPage);
  const two = pushPage(one, "chats", { kind: "requests" });

  // Back, root reset and a re-tap of the active tab all return to the list.
  assert.equal(returnedToChatsRoot(one, popPage(one, "chats")), true);
  assert.equal(returnedToChatsRoot(one, resetStack(one, "chats")), true);
  assert.equal(returnedToChatsRoot(one, selectTab(one, "chats")), true);

  // Opening a page, staying inside the stack, or an unchanged root is not.
  assert.equal(returnedToChatsRoot(root, one), false);
  assert.equal(returnedToChatsRoot(root, root), false);
  assert.equal(returnedToChatsRoot(two, popPage(two, "chats")), false);
  assert.equal(returnedToChatsRoot(two, popPage(popPage(two, "chats"), "chats")), true);

  // Only the Chats stack drives this transition.
  const otherTab = pushPage(root, "settings", chatPage);
  assert.equal(returnedToChatsRoot(otherTab, resetStack(otherTab, "settings")), false);
});

test("the most recently mounted handler sees the press first", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  const calls: string[] = [];

  // The tab root mounts first; a chat page on top subscribes later.
  router.subscribe(() => {
    calls.push("root");
    return false;
  });
  router.subscribe(() => {
    calls.push("page");
    return true;
  });

  router.dispatch(false);

  assert.deepEqual(calls, ["page"]);
  assert.deepEqual(fallbackCalls, []);
});

test("the newest consumer short-circuits older handlers", () => {
  const router = createBackRouter(() => assert.fail("fallback must not run"));
  const calls: string[] = [];

  router.subscribe(() => {
    calls.push("first");
    return true;
  });
  router.subscribe(() => {
    calls.push("second");
    return true;
  });

  router.dispatch(true);

  assert.deepEqual(calls, ["second"]);
});

test("declining handlers fall through to the next newest", () => {
  const router = createBackRouter(() => undefined);
  const calls: string[] = [];

  router.subscribe(() => {
    calls.push("root");
    return true;
  });
  router.subscribe(() => {
    calls.push("dialog");
    return false;
  });

  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(calls, ["dialog", "root"]);
});

test("the fallback keeps canGoBack when nobody consumes", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  router.subscribe(() => false);

  router.dispatch(true);
  router.dispatch(false);

  assert.deepEqual(fallbackCalls, [true, false]);
});

test("unsubscribed handlers are ignored", () => {
  const router = createBackRouter(() => undefined);
  let calls = 0;
  const unsubscribe = router.subscribe(() => {
    calls += 1;
    return true;
  });

  unsubscribe();
  assert.equal(router.size, 0);
  router.dispatch(false);
  assert.equal(calls, 0);
});

test("tryDispatch runs handlers and reports consumption without the fallback", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  const calls: string[] = [];

  router.subscribe(() => {
    calls.push("first");
    return false;
  });
  router.subscribe(() => {
    calls.push("second");
    return true;
  });

  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(calls, ["second"]);
  assert.deepEqual(fallbackCalls, []);
});

test("tryDispatch returns false when nobody consumes and skips the fallback", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  router.subscribe(() => false);

  assert.equal(router.tryDispatch(), false);
  assert.deepEqual(fallbackCalls, []);
});

test("dispatch runs the fallback at most once per press", () => {
  let fallbackCalls = 0;
  const router = createBackRouter(() => {
    fallbackCalls += 1;
  });
  router.subscribe(() => false);
  router.subscribe(() => false);

  router.dispatch(true);

  assert.equal(fallbackCalls, 1);
});

test("opening a chat activates Chats without resetting stack or tab", () => {
  let state = pushPage(initialTabsState(), "chats", chatPage);
  // Another tab's root, same address: only active changes.
  state = selectTab(state, "settings");
  const opened = openChatPage(state, "kl1peer", { relation: "accepted" });
  assert.equal(opened.active, "chats");
  // The existing chat stayed where it was; same top page is a no-op.
  assert.equal(opened.stacks.chats.length, 1);
  assert.deepEqual(opened, activateTab(state, "chats"));

  // Settings receives a different address normally.
  const fromSettings = openChatPage(
    selectTab(initialTabsState(), "settings"),
    "kl1other",
    { relation: "requested" },
  );
  assert.equal(fromSettings.active, "chats");
  assert.deepEqual(fromSettings.stacks.chats, [
    { kind: "chat", address: "kl1other", relation: "requested" },
  ]);
});

test("a requests page on top still gets the chat pushed above it", () => {
  let state = pushPage(initialTabsState(), "chats", { kind: "requests" });
  state = openChatPage(state, "kl1peer", { relation: "accepted" });
  assert.equal(state.stacks.chats.length, 2);
  assert.equal(state.stacks.chats[1]?.kind, "chat");
});

test("the same address without a new signal adds no layer", () => {
  let state = openChatPage(initialTabsState(), "kl1peer", {
    relation: "accepted",
  });
  const again = openChatPage(state, "kl1peer", { relation: "accepted" });
  // Identity: React can bail out when nothing changed.
  assert.equal(again, state);
  assert.equal(again.stacks.chats.length, 1);
});

test("a new focus nonce relocates in place and repeated ids still move", () => {
  const first = openChatPage(initialTabsState(), "kl1peer", {
    relation: "accepted",
    focus: { messageId: "m1", nonce: 1 },
  });
  assert.deepEqual(first.stacks.chats[0], {
    kind: "chat",
    address: "kl1peer",
    relation: "accepted",
    focus: { messageId: "m1", nonce: 1 },
  });

  // Same message id, fresh signal: the page is replaced, not stacked.
  const second = openChatPage(first, "kl1peer", {
    focus: { messageId: "m1", nonce: 2 },
  });
  assert.equal(second.stacks.chats.length, 1);
  assert.deepEqual(second.stacks.chats[0], {
    kind: "chat",
    address: "kl1peer",
    relation: "accepted",
    focus: { messageId: "m1", nonce: 2 },
  });
  // An already-seen nonce is a no-op.
  assert.equal(openChatPage(second, "kl1peer", {
    focus: { messageId: "m1", nonce: 2 },
  }), second);
});

test("different addresses keep the normal A to B to A back order", () => {
  let state = openChatPage(initialTabsState(), "kl1a");
  state = openChatPage(state, "kl1b");
  state = openChatPage(state, "kl1a");
  assert.deepEqual(
    state.stacks.chats.map((page) =>
      page.kind === "chat" ? page.address : page.kind,
    ),
    ["kl1a", "kl1b", "kl1a"],
  );
});

test("reset plus open leaves exactly one chat page", () => {
  let state = openChatPage(initialTabsState(), "kl1old");
  state = resetStack(state, "chats");
  state = openChatPage(state, "kl1new");
  assert.equal(state.stacks.chats.length, 1);
});

test("two synchronous opens of one address produce one layer", () => {
  let state = initialTabsState();
  const apply = (current: typeof state) => openChatPage(current, "kl1peer");
  state = apply(apply(state));
  assert.equal(state.stacks.chats.length, 1);

  // Different addresses: the later call wins as the only pushed page.
  let latest = initialTabsState();
  latest = openChatPage(latest, "kl1first");
  latest = openChatPage(latest, "kl1second");
  assert.equal(latest.stacks.chats.length, 2);
  assert.equal(
    latest.stacks.chats[latest.stacks.chats.length - 1]?.kind === "chat"
      ? (latest.stacks.chats[latest.stacks.chats.length - 1] as {
          address: string;
        }).address
      : null,
    "kl1second",
  );
});

test("openChatPage never borrows the re-tap root reset", () => {
  const source = readFileSync(
    new URL("../src/backRouter.ts", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("export function openChatPage(");
  assert.ok(start >= 0);
  const body = source.slice(start, source.indexOf("\n}", start));
  assert.match(body, /activateTab\(state, "chats"\)/);
  assert.doesNotMatch(body, /selectTab/);
});


test("there are only two top-level destinations, Chats and Settings", () => {
  assert.deepEqual(TAB_IDS, ["chats", "settings"]);
  const state = initialTabsState();
  assert.deepEqual(Object.keys(state.stacks).sort(), ["chats", "settings"]);
});

test("New chat is a Chats stack subpage that hides the mobile tab bar", () => {
  let state = openNewChatPage(initialTabsState());
  assert.equal(state.active, "chats");
  assert.equal(state.stacks.chats.length, 1);
  assert.deepEqual(state.stacks.chats[0], { kind: "new" });
  assert.equal(pageHidesTabs(state), true);

  // Opening New chat drops older Chats pages so back always returns to list.
  let fromChat = openChatPage(initialTabsState(), "kl1peer");
  fromChat = openNewChatPage(fromChat);
  assert.deepEqual(fromChat.stacks.chats, [{ kind: "new" }]);

  // A second open keeps the page (and its draft) instead of stacking twice.
  assert.equal(openNewChatPage(fromChat), fromChat);
  assert.equal(pageHidesTabs(popPage(fromChat, "chats")), false);

  // Opening from another tab activates Chats.
  const fromSettings = openNewChatPage(selectTab(initialTabsState(), "settings"));
  assert.equal(fromSettings.active, "chats");
  assert.deepEqual(fromSettings.stacks.chats, [{ kind: "new" }]);
});

test("Share your address is a Chats stack subpage that hides the mobile tab bar", () => {
  let state = openShareAddressPage(initialTabsState());
  assert.equal(state.active, "chats");
  assert.deepEqual(state.stacks.chats, [{ kind: "shareAddress" }]);
  assert.equal(pageHidesTabs(state), true);

  // Opening drops older Chats pages so back always returns to the list.
  let fromChat = openChatPage(initialTabsState(), "kl1peer");
  fromChat = openShareAddressPage(fromChat);
  assert.deepEqual(fromChat.stacks.chats, [{ kind: "shareAddress" }]);

  // A second open keeps the page instead of stacking twice.
  assert.equal(openShareAddressPage(fromChat), fromChat);
  assert.equal(pageHidesTabs(popPage(fromChat, "chats")), false);

  // Opening from another tab activates Chats.
  const fromSettings = openShareAddressPage(
    selectTab(initialTabsState(), "settings"),
  );
  assert.equal(fromSettings.active, "chats");
  assert.deepEqual(fromSettings.stacks.chats, [{ kind: "shareAddress" }]);
});

test("pushShareAddressPage stacks My info over Add someone without resetting", () => {
  const newPage = openNewChatPage(initialTabsState());
  const pushed = pushShareAddressPage(newPage);
  assert.equal(pushed.active, "chats");
  assert.deepEqual(pushed.stacks.chats, [
    { kind: "new" },
    { kind: "shareAddress" },
  ]);
  assert.equal(pageHidesTabs(pushed), true);

  // A second push keeps the top page instead of stacking twice.
  assert.equal(pushShareAddressPage(pushed), pushed);

  // Back returns to the Add someone draft rather than the Chats list.
  const back = popPage(pushed, "chats");
  assert.deepEqual(back.stacks.chats, [{ kind: "new" }]);
  assert.equal(pageHidesTabs(back), true);

  // Opening from another tab activates Chats without dropping the stack.
  const fromSettings = selectTab(pushed, "settings");
  const activated = pushShareAddressPage(fromSettings);
  assert.equal(activated.active, "chats");
  assert.deepEqual(activated.stacks.chats, pushed.stacks.chats);
});
