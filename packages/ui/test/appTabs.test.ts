import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  TAB_IDS,
  atTabRoot,
  initialTabsState,
  openChatPage,
  popPage,
  pushPage,
  resetStack,
  selectTab,
  topPage,
} from "../src/backRouter.ts";
import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const appTabs = source("../src/AppTabs.tsx");
const chats = source("../src/ChatsScreen.tsx");
const account = source("../src/AccountPage.tsx");
const app = source("../src/KeelApp.tsx");
const newChat = source("../src/NewChatScreen.tsx");
const settings = source("../src/SettingsScreen.tsx");

const chat = { kind: "chat" as const, address: "kl1peer", relation: "accepted" as const };

test("every tab keeps its own stack", () => {
  let state = initialTabsState();
  assert.deepEqual(TAB_IDS, ["chats", "new", "settings"]);
  assert.equal(state.active, "chats");

  state = pushPage(state, "chats", { kind: "requests" });
  state = pushPage(state, "new", chat);
  state = selectTab(state, "new");
  assert.deepEqual(topPage(state, "new"), chat);
  assert.equal(topPage(state, "chats")?.kind, "requests");

  state = popPage(state, "new");
  assert.equal(topPage(state, "new"), null);
  // Popping an empty stack is a no-op.
  assert.deepEqual(popPage(state, "new"), state);

  // Switching tabs keeps the other tab's stack.
  const switched = selectTab(state, "settings");
  assert.equal(switched.stacks.chats.length, 1);
});

test("re-tapping the active tab returns it to its root", () => {
  let state = pushPage(initialTabsState(), "chats", chat);
  assert.equal(atTabRoot(state), false);
  state = selectTab(state, "chats");
  assert.equal(state.stacks.chats.length, 0);
  assert.equal(atTabRoot(state), true);
});

test("the shell exposes a tablist and keeps every root and stack mounted", () => {
  assert.match(appTabs, /role="tablist"/);
  assert.match(appTabs, /role="tab"/);
  assert.match(appTabs, /role="tabpanel"/);
  assert.match(appTabs, /aria-selected=\{tabs\.active === tab\}/);
  assert.match(appTabs, /aria-controls=\{`panel-\$\{tab\}`\}/);
  assert.match(appTabs, /tabIndex=\{tabs\.active === tab \? 0 : -1\}/);
  assert.match(appTabs, /ArrowRight/);
  // All roots render; inactive panels are hidden instead of unmounted.
  assert.match(appTabs, /<ChatsScreen/);
  assert.match(appTabs, /<NewChatScreen/);
  assert.match(appTabs, /<SettingsScreen/);
  assert.match(appTabs, /hidden=\{tabs\.active !== tab\}/);
  // Stacked pages stay mounted too, so drafts and scroll survive tab changes.
  assert.match(appTabs, /\{stack\.map\(\(page, index\) => \(/);
  assert.ok(!appTabs.includes("tab !== tabs.active"));
  assert.match(app, /<AppTabs/);
});

test("each tab draws a 24px inline icon and keeps its semantics", () => {
  assert.match(appTabs, /function TabIcon/);
  assert.match(appTabs, /<svg viewBox="0 0 24 24"/);
  assert.match(appTabs, /<span className="tab-icon" aria-hidden="true">/);
  assert.match(appTabs, /<TabIcon tab=\{tab\} \/>/);
  // Bubble, plus and gear glyphs; still no icon library.
  assert.match(appTabs, /M21 11\.5a8\.4/);
  assert.match(appTabs, /M12 5v14/);
  assert.match(appTabs, /M19\.4 15a1\.65/);
  assert.ok(!appTabs.includes("lucide"));
  assert.ok(!appTabs.includes("heroicons"));
  // The badge hangs off the icon, not the row.
  assert.match(
    appTabs,
    /className="tab-icon" aria-hidden="true">[\s\S]{0,160}tab-badge/,
  );
  // The spoken label stays on the button; the badge stays visual only.
  assert.match(
    appTabs,
    /aria-label=\{\s*tab === "chats" && chatsUnread > 0/,
  );
});

test("the mobile bar stacks icon over label without a card block", () => {
  const css = source("../src/styles.css");
  const base = css.match(/\.tab \{[^}]*\}/);
  assert.ok(base);
  assert.match(base![0], /min-height: 48px/);
  assert.match(base![0], /flex-direction: column/);
  const selected = css.match(/\.tab\[aria-selected="true"\] \{[^}]*\}/);
  assert.ok(selected);
  assert.ok(!selected![0].includes("background"));
  // Desktop switches to a row and keeps a shallow selected tint.
  const desktop = css.slice(css.indexOf("@media (min-width: 900px)"));
  assert.match(desktop, /\.tab \{[^}]*flex-direction: row/);
  assert.match(
    desktop,
    /\.tab\[aria-selected="true"\] \{\s*background: var\(--card-2\)/,
  );
});

test("hidden pages cannot take the back key or input focus", () => {
  // Inactive tabs get an adapter that drops back subscriptions.
  assert.match(appTabs, /withoutBack\(platform\)/);
  assert.match(
    appTabs,
    /tabs\.active === tab \? platform : inactivePlatforms\[tab\]/,
  );
  // Covered surfaces are inert while a page sits on top of them.
  assert.match(appTabs, /inert=\{stack\.length > 0\}/);
  assert.match(appTabs, /inert=\{index < top\}/);
  // A stacked page covers the root opaquely; `--bg` never existed.
  assert.match(
    source("../src/styles.css"),
    /\.tab-overlay \{[^}]*background: var\(--navy\)/,
  );
});

test("a chat opened in a tab lives in that tab's stack", () => {
  // Every list/request entry goes through the one openChat path…
  assert.match(appTabs, /openChat\(address, \{ relation \}\)/);
  assert.match(appTabs, /function openChat\(/);
  // …and nothing pushes a chat page directly any more.
  assert.doesNotMatch(appTabs, /push\("chats", \{ kind: "chat"/);
  const entries = appTabs.match(/openChat\(address, \{ relation \}\)/g) ?? [];
  assert.equal(entries.length, 2);
  assert.match(appTabs, /onBack=\{\(\) => pop\(tab\)\}/);
  assert.match(appTabs, /onBack=\{\(\) => pop\("chats"\)\}/);
});

test("sending from New lands in Chats with the chat open and New reset", () => {
  assert.match(
    appTabs,
    /setNewKey\(\(key\) => key \+ 1\);\s*openChat\(address, \{\s*relation,\s*resetChatsStack: true,?\s*\}\);/,
  );
  // New never keeps a chat page of its own (design §1.3).
  assert.ok(!appTabs.includes('push("new"'));

  // The same transition on the pure model: active becomes chats, the chat is
  // the only page on the chats stack, New stays at its root.
  let state = selectTab(initialTabsState(), "new");
  state = openChatPage(
    resetStack(selectTab(state, "chats"), "chats"),
    "kl1peer",
    { relation: "accepted" },
  );
  assert.equal(state.active, "chats");
  assert.equal(state.stacks.chats.length, 1);
  assert.deepEqual(state.stacks.new, []);
  state = popPage(state, "chats");
  assert.equal(topPage(state, "chats"), null);
  assert.equal(atTabRoot(state), true);
});

test("sending from New drops an older chat from the Chats stack", () => {
  const oldChat = {
    kind: "chat" as const,
    address: "kl1old",
    relation: "accepted" as const,
  };
  let state = pushPage(initialTabsState(), "chats", oldChat);
  // The user left that chat open and switched to New.
  state = selectTab(state, "new");

  state = pushPage(
    resetStack(selectTab(state, "chats"), "chats"),
    "chats",
    chat,
  );
  assert.deepEqual(state.stacks.chats, [chat]);

  // Back returns to the Chats list, not to the older chat.
  state = popPage(state, "chats");
  assert.equal(topPage(state, "chats"), null);
  assert.equal(atTabRoot(state), true);
});

test("the system back key prompts to exit only at the active tab root", () => {
  assert.match(appTabs, /EXIT_PRESS_WINDOW_MS = 2000/);
  assert.match(appTabs, /function promptExitFor\(tab: TabId\)/);
  assert.match(
    appTabs,
    /tabsRef\.current\.active === tab \? promptExit\(\) : false/,
  );
  assert.match(appTabs, /if \(!atTabRoot\(current\)\)/);
  assert.match(appTabs, /t\.tabs\.exitHint/);
  // New's root declines while its own chat page is on top (the page's newer
  // handler, and LIFO dispatch, get the press).
  assert.match(appTabs, /function newRootBack\(\)/);
  assert.match(appTabs, /tabsRef\.current\.stacks\.new\.length > 0/);
  assert.match(appTabs, /onBack=\{newRootBack\}/);
  // Roots delegate: Settings and New decline at their roots so their own
  // handlers can prompt (or fall through to the native exit on the 2nd press).
  assert.match(settings, /return onBackAtRoot\(\);/);
  assert.match(newChat, /onBackRef\.current\(\) !== false/);
});

test("the chats header no longer carries New, Lock now or Settings", () => {
  assert.ok(!chats.includes("t.home.lockNow"));
  assert.ok(!chats.includes("onLocked"));
  assert.ok(!chats.includes("onOpenSettings"));
  assert.match(chats, /<div className="chats-head">\s*<h1>\{t\.chats\.title\}<\/h1>/);
});

test("the chats tab badge sums unread conversations and requests", () => {
  assert.match(chats, /onCountsChange\?\.\(/);
  // List rows and the badge share one total computed from the same rows.
  assert.match(chats, /onCountsChange\?\.\(totalUnread\(conversations, requestCount\)\)/);
  assert.match(
    source("../src/chats.ts"),
    /reduce\(\(total, conversation\) => total \+ conversation\.unread, 0\)/,
  );
  assert.match(appTabs, /onCountsChange=\{setChatsUnread\}/);
  // One spoken label per tab; the badge number is visual only.
  assert.match(appTabs, /t\.tabs\.chatsUnread\(chatsUnread\)/);
  assert.match(appTabs, /aria-label=\{[\s\S]{0,120}t\.tabs\.chatsUnread/);
  assert.match(appTabs, /tab-badge" aria-hidden="true"/);
  assert.match(appTabs, /"99\+"/);
});

test("reading an open chat refreshes the list and the badge", () => {
  const chatScreen = source("../src/ChatScreen.tsx");
  // The unread clear is reported only after conversation_mark_read succeeded,
  // and at most once per mount so bursts of refreshes do not refetch the list
  // over and over.
  assert.match(chatScreen, /onRead\?: \(\) => void/);
  assert.match(
    chatScreen,
    /\.conversationMarkRead\(address\)\s*\.then\(\(\) => \{\s*if \(readNotified\.current\) \{/,
  );
  assert.match(chatScreen, /readNotified\.current = true;\s*onReadRef\.current\?\.\(\);/);

  // The shell turns that into a tick the Chats list watches, next to the
  // sync tick it already had.
  assert.match(appTabs, /const \[readTick, setReadTick\] = useState\(0\)/);
  assert.match(appTabs, /onRead=\{\(\) => setReadTick\(\(tick\) => tick \+ 1\)\}/);
  assert.match(appTabs, /readTick=\{readTick\}/);

  // The list stays mounted under the chat page, so the tick is the only thing
  // that makes it reread; the badge shares that state via onCountsChange.
  assert.match(chats, /readTick\?: number/);
  assert.match(chats, /const lastRead = useRef\(readTick\)/);
  assert.match(
    chats,
    /lastRead\.current = readTick;\s*if \(signedIn\.current\) \{\s*void refreshList\(\);/,
  );
  assert.match(chats, /onCountsChange\?\.\(totalUnread\(conversations, requestCount\)\)/);

  // Returning to the list (back, the active tab re-tap, a root reset) bumps
  // the same tick, so a missed mark-read notification cannot strand the count.
  assert.match(
    appTabs,
    /import \{[\s\S]*?returnedToChatsRoot,[\s\S]*?\} from "\.\/backRouter\.ts"/,
  );
  assert.match(
    appTabs,
    /if \(returnedToChatsRoot\(previousTabs\.current, tabs\)\) \{\s*setReadTick\(\(tick\) => tick \+ 1\);\s*\}\s*previousTabs\.current = tabs;/,
  );
  // The navigation updates stay pure: the bump lives in the effect, never
  // inside a setTabs callback.
  const updaters = appTabs.slice(
    appTabs.indexOf("function push("),
    appTabs.indexOf("function onTabKeyDown("),
  );
  assert.ok(updaters.includes("function pop("));
  assert.doesNotMatch(updaters, /setReadTick/);
});

test("a conversation page hides the mobile tab bar until the list returns", () => {
  // §1.1 (2026-12-13): mobile chat pages fill the screen; Chats/New/Settings
  // roots and their subpages — including the requests page — keep the bar.
  assert.match(appTabs, /const chatOpen = activePage\(tabs\)\?\.kind === "chat"/);
  assert.match(appTabs, /\{!desktop && !chatOpen \? tabbar : null\}/);
  assert.match(appTabs, /\{desktop \? tabbar : null\}/);
});

test("desktop renders the sidebar before the content in DOM order", () => {
  assert.match(appTabs, /DESKTOP_TABS_QUERY = "\(min-width: 900px\)"/);
  assert.match(appTabs, /matchMedia\(DESKTOP_TABS_QUERY\)/);
  assert.match(appTabs, /\{desktop \? tabbar : null\}/);
  assert.match(appTabs, /\{!desktop && !chatOpen \? tabbar : null\}/);
  // The address sits at the bottom of the sidebar (§1.2).
  assert.match(appTabs, /tabbar-address mono/);
  assert.match(appTabs, /displayAddress\(address\)/);
});

test("lock now sits on the Chats header and reports success upward", () => {
  // S1 moved Lock now out of Settings: the Chats list owns the button, the
  // shell owns the lock call and the failure overlay.
  assert.match(chats, /t\.settings\.account\.lockNow/);
  assert.match(chats, /onLockNow/);
  assert.match(appTabs, /onLockNow=\{\(\) => void lockNow\(\)\}/);
  assert.match(appTabs, /lockVault\(core\)/);
  assert.match(appTabs, /onLocked=\{onLocked\}/);
  assert.match(app, /dispatch\(\{ type: "lock-self", reason: "manual", failed: false \}\)/);
  // §6.1: Lock now is on neither the settings root nor the account page.
  assert.ok(!settings.includes("t.settings.account.lockNow"));
  assert.ok(!account.includes("lockNow"));
});

test("the unused applySettingsBack helper is gone", () => {
  assert.ok(!source("../src/settingsBack.ts").includes("applySettingsBack"));
});

test("tab labels exist in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    for (const value of [
      t.tabs.label,
      t.tabs.chats,
      t.tabs.new,
      t.tabs.settings,
      t.tabs.chatsUnread(3),
      t.tabs.exitHint,
      t.settings.account.lockNow,
      t.settings.account.lockFailed,
    ]) {
      assert.ok(value.length > 0, `${locale} tab string is empty`);
    }
  }
});
