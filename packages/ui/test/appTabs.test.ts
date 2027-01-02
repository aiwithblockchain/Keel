import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  TAB_IDS,
  atTabRoot,
  initialTabsState,
  openChatPage,
  openNewChatPage,
  openShareAddressPage,
  pageHidesTabs,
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
  assert.deepEqual(TAB_IDS, ["chats", "settings"]);
  assert.equal(state.active, "chats");

  state = pushPage(state, "chats", { kind: "requests" });
  state = pushPage(state, "settings", chat);
  state = selectTab(state, "settings");
  assert.deepEqual(topPage(state, "settings"), chat);
  assert.equal(topPage(state, "chats")?.kind, "requests");

  state = popPage(state, "settings");
  assert.equal(topPage(state, "settings"), null);
  // Popping an empty stack is a no-op.
  assert.deepEqual(popPage(state, "settings"), state);

  // Switching tabs keeps the other tab's stack.
  const switched = selectTab(state, "chats");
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
  // Only the Chats bubble and Settings gear remain; no icon library.
  assert.match(appTabs, /M21 11\.5a8\.4/);
  assert.match(appTabs, /M19\.4 15a1\.65/);
  assert.ok(!appTabs.includes("lucide"));
  assert.ok(!appTabs.includes("heroicons"));
  // New is an action, not a third tab glyph.
  const iconStart = appTabs.indexOf("function TabIcon");
  const iconEnd = appTabs.indexOf("export function AppTabs", iconStart);
  assert.ok(iconStart >= 0 && iconEnd > iconStart);
  assert.ok(!appTabs.slice(iconStart, iconEnd).includes('tab === "new"'));
  // The badge hangs off the icon, not the row.
  assert.match(
    appTabs,
    /className="tab-icon" aria-hidden="true">[\s\S]{0,260}tab-badge/,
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
  assert.match(selected![0], /color:\s*var\(--accent-ink\)/);
  // Two equal-width mobile tabs sit in one row.
  assert.match(css, /\.tablist \{[^}]*flex: 1;[^}]*flex-direction: row/);
  // Desktop switches to a row and keeps a shallow selected tint.
  const desktop = css.slice(css.indexOf("@media (min-width: 900px)"));
  assert.match(desktop, /\.tab \{[^}]*flex-direction: row/);
  assert.match(
    desktop,
    /\.tab\[aria-selected="true"\] \{\s*background: var\(--surface-2\)/,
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
  // A stacked page covers the root opaquely with the page background token.
  assert.match(
    source("../src/styles.css"),
    /\.tab-overlay \{[^}]*background: var\(--bg\)/,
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

test("New chat is a Chats stack page and sending opens CH-02", () => {
  assert.match(appTabs, /if \(page\.kind === "new"\) \{/);
  assert.match(
    appTabs,
    /openChat\(address, \{\s*relation,\s*resetChatsStack: true,?\s*\}\);/,
  );
  assert.ok(!appTabs.includes('push("new"'));
  assert.ok(!appTabs.includes("setNewKey"));
  // The same transition on the pure model: New lives on the Chats stack,
  // sending replaces the stack with the chat, back returns to the list.
  let state = openNewChatPage(initialTabsState());
  assert.equal(state.active, "chats");
  assert.deepEqual(state.stacks.chats, [{ kind: "new" }]);
  state = openChatPage(
    resetStack(selectTab(state, "chats"), "chats"),
    "kl1peer",
    { relation: "accepted" },
  );
  assert.equal(state.active, "chats");
  assert.equal(state.stacks.chats.length, 1);
  assert.equal(state.stacks.chats[0]?.kind, "chat");
  state = popPage(state, "chats");
  assert.equal(topPage(state, "chats"), null);
  assert.equal(atTabRoot(state), true);
});

test("sending from New drops older Chats pages so back reaches the list", () => {
  const oldChat = {
    kind: "chat" as const,
    address: "kl1old",
    relation: "accepted" as const,
  };
  let state = pushPage(initialTabsState(), "chats", oldChat);
  state = openNewChatPage(state);
  assert.deepEqual(state.stacks.chats, [{ kind: "new" }]);

  state = openChatPage(
    resetStack(selectTab(state, "chats"), "chats"),
    "kl1peer",
    { relation: "requested" },
  );
  assert.deepEqual(state.stacks.chats, [
    { kind: "chat", address: "kl1peer", relation: "requested" },
  ]);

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
  // New chat is a stacked page: the New page's own handler consumes back and
  // returns to Chats; it no longer has a root-level prompt.
  assert.ok(!appTabs.includes("function newRootBack"));
  assert.ok(!appTabs.includes("stacks.new"));
  assert.match(appTabs, /if \(current\.active !== "chats"\)/);
  // Settings delegates its root press to the shell's double-press prompt.
  assert.match(settings, /return onBackAtRoot\(\);/);
  assert.match(newChat, /onBackRef\.current\(\) !== false/);
  assert.match(newChat, /onClick=\{\(\) => handleBack\(\)\}/);
  assert.match(newChat, /function handleBack\(\): boolean \| void/);
  assert.match(newChat, /if \(busy === "sending"\) \{\s*return onBack\(\);/);
  assert.match(
    newChat,
    /if \(step === 2\) \{\s*setStep\(1\);\s*setResolvedAddress\(""\);\s*setError\(""\);\s*setSelfAddress\(false\);\s*return;/,
  );
});

test("root tabs carry no back arrow; every subpage has a real back", () => {
  // New chat is now a full-screen subpage: Back arrow + title.
  const newHeadStart = newChat.indexOf('<div className="chats-head">');
  const newHeadEnd = newChat.indexOf("</div>", newHeadStart);
  assert.ok(newHeadStart >= 0 && newHeadEnd > newHeadStart);
  const newHead = newChat.slice(newHeadStart, newHeadEnd);
  assert.match(newHead, /aria-label=\{t\.back\}/);
  assert.match(newHead, /aria-label=\{t\.back\}[\s\S]{0,120}<BackIcon \/>/);
  assert.match(
    newHead,
    /<h1>\s*\{step === 1 \? t\.newChat\.title : t\.newChat\.sendRequest\}\s*<\/h1>/,
  );
  assert.match(newHead, /onClick=\{\(\) => handleBack\(\)\}/);
  assert.match(newChat, /platform\.subscribeBackButton/);
  assert.match(newChat, /onBackRef\.current\(\) !== false/);

  // Chats root: title + Lock now + New chat primary action, no back arrow.
  const chatsHeadStart = chats.indexOf('<div className="chats-head">');
  const chatsHeadEnd = chats.indexOf("</div>", chatsHeadStart);
  assert.ok(chatsHeadStart >= 0 && chatsHeadEnd > chatsHeadStart);
  const chatsHead = chats.slice(chatsHeadStart, chatsHeadEnd);
  assert.match(chatsHead, /<h1>\{t\.chats\.title\}<\/h1>/);
  assert.match(chatsHead, /className="icon-btn chats-lock"/);
  assert.match(chatsHead, /className="header-cta"/);
  assert.match(chatsHead, /aria-label=\{t\.chats\.newChat\}/);
  assert.match(chatsHead, /\{t\.chats\.newChat\}/);
  assert.ok(!chatsHead.includes("←"));
  assert.ok(!chatsHead.includes("<BackIcon />"));
  assert.ok(!chatsHead.includes("t.back"));

  // Settings: the back arrow is guarded by page !== "root".
  const settingsHeadStart = settings.indexOf('<div className="settings-head">');
  const settingsHeadEnd = settings.indexOf(
    '<div className="content settings"',
    settingsHeadStart,
  );
  assert.ok(settingsHeadStart >= 0 && settingsHeadEnd > settingsHeadStart);
  const settingsHead = settings.slice(settingsHeadStart, settingsHeadEnd);
  assert.match(
    settingsHead,
    /\{page !== "root" \? \(\s*<button[\s\S]*?<BackIcon \/>[\s\S]*?\) : null\}/,
  );

  // Subpages keep their back arrow. The export page's back action clears the
  // revealed secret, so its accessible name is "Back and clear".
  for (const page of [
    source("../src/ChatScreen.tsx"),
    source("../src/RequestsScreen.tsx"),
  ]) {
    assert.match(page, /aria-label=\{t\.back\}[\s\S]{0,160}<BackIcon \/>/);
  }
  assert.match(
    source("../src/ExportSecretPage.tsx"),
    /aria-label=\{copy\.backAndClear\}[\s\S]{0,160}<svg/,
  );
});

test("the chats header carries Lock now and the New chat primary action", () => {
  assert.ok(!chats.includes("t.home.lockNow"));
  assert.ok(!chats.includes("onLocked"));
  assert.ok(!chats.includes("onOpenSettings"));
  assert.match(chats, /aria-label=\{t\.settings\.account\.lockNow\}/);
  assert.match(chats, /className="header-cta"/);
  assert.match(chats, /aria-label=\{t\.chats\.newChat\}/);
  assert.match(chats, /onClick=\{\(\) => onNewChat\?\.\(\)\}/);
  assert.match(chats, /<NewChatIcon \/>/);
  assert.ok(!chats.includes("<span>{t.chats.newChat}</span>"));
  assert.match(appTabs, /onNewChat=\{\(\) => openNewChat\(\)\}/);
});

test("the chats tab badge sums unread conversations and requests", () => {
  assert.match(chats, /onCountsChange\?\.\(/);
  // List rows and the badge share one total computed from the same rows.
  assert.match(chats, /onCountsChange\?\.\(totalUnread\(conversations, requestCount\)\)/);
  assert.match(
    source("../src/chats.ts"),
    /conversations\.reduce\(\s*\(total, conversation\) =>\s*conversationGroup\(conversation\) === "folded"\s*\?\s*total\s*:\s*total \+ conversationUnread\(conversation\.unread\),\s*conversationUnread\(requestCount\),\s*\)/,
  );
  assert.match(appTabs, /onCountsChange=\{handleChatsUnreadChange\}/);
  assert.match(
    appTabs,
    /const handleChatsUnreadChange = useCallback\(\(unread: number\) => \{\s*setChatsUnread\(unread\);\s*setBadgeCalibrationEpoch\(\(epoch\) => epoch \+ 1\);\s*\}, \[\]\);/,
  );
  // One spoken label per tab; the badge number is visual only.
  assert.match(appTabs, /t\.tabs\.chatsUnread\(chatsUnread\)/);
  assert.match(appTabs, /aria-label=\{[\s\S]{0,120}t\.tabs\.chatsUnread/);
  assert.match(appTabs, /tab-badge" aria-hidden="true"/);
  assert.match(appTabs, /"99\+"/);
});

function appBadgeValueForTest(): (
  listReady: boolean,
  vaultInteractive: boolean,
  unread: number,
) => number {
  const start = appTabs.indexOf("export function appBadgeValue(");
  const end = appTabs.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start);
  const raw = appTabs.slice(start, end + 3);
  const source = raw.replace(
    /export function appBadgeValue\(\s*listReady: boolean,\s*vaultInteractive: boolean,\s*unread: number,\s*\): number/,
    "function appBadgeValue(listReady, vaultInteractive, unread)",
  );
  assert.ok(!source.includes("export "));
  assert.ok(!source.includes(": boolean"));
  assert.ok(!source.includes(": number"));
  return new Function(`${source}\nreturn appBadgeValue;`)() as (
    listReady: boolean,
    vaultInteractive: boolean,
    unread: number,
  ) => number;
}

test("app badge is the raw authoritative total only when ready and interactive", () => {
  const badge = appBadgeValueForTest();
  assert.equal(badge(false, true, 5), 0);
  assert.equal(badge(true, false, 5), 0);
  assert.equal(badge(false, false, 5), 0);
  assert.equal(badge(true, true, 0), 0);
  assert.equal(badge(true, true, 3), 3);
  // Raw integer: no 99+ cap or string conversion on the home-screen badge.
  assert.equal(badge(true, true, 100), 100);
  assert.equal(badge(true, true, 1234), 1234);
  // Invalid values fail closed.
  assert.equal(badge(true, true, -1), 0);
  assert.equal(badge(true, true, 1.5), 0);
  assert.equal(badge(true, true, Number.NaN), 0);
  assert.equal(badge(true, true, Number.POSITIVE_INFINITY), 0);
  // Visibility is not an input: hidden preserves the last authoritative value.
  const start = appTabs.indexOf("export function appBadgeValue(");
  const end = appTabs.indexOf("\n}\n", start);
  const pure = appTabs.slice(start, end);
  assert.ok(!pure.includes("document"));
  assert.ok(!pure.includes("hidden"));
  assert.ok(!pure.includes("visibility"));
});

test("AppTabs calibrates with a captured generation and never writes zero on unmount", () => {
  assert.match(
    appTabs,
    /const appBadge = appBadgeValue\(chatsListReady, vaultInteractive, chatsUnread\);/,
  );
  assert.match(
    appTabs,
    /const \[badgeCalibrationEpoch, setBadgeCalibrationEpoch\] = useState\(0\);/,
  );
  assert.match(appTabs, /subscribeAppBadgeAuthority/);
  assert.match(appTabs, /platform\.subscribeAppState\(\(state\) => \{/);
  assert.match(
    appTabs,
    /const active = state === "active";\s*setAppActive\(active\);\s*if \(active\) \{\s*\/\/ Returning to foreground drives a same-value recalibration\.\s*setBadgeCalibrationEpoch\(\(epoch\) => epoch \+ 1\);/,
  );
  assert.match(
    appTabs,
    /const \[appActive, setAppActive\] = useState\(\(\) => platformIsForeground\(platform\)\);/,
  );
  assert.match(
    appTabs,
    /if \(!appActive \|\| !platformIsForeground\(platform\)\) \{\s*return;/,
  );
  assert.match(
    appTabs,
    /const generation = badgePlatform\.getAppBadgeGeneration\?\.\(\);/,
  );
  assert.match(
    appTabs,
    /!shouldCalibrateAppBadge\(\s*chatsListReady,\s*vaultInteractive,\s*generation,\s*appActive,\s*\)/,
  );
  assert.match(
    appTabs,
    /badgePlatform\.setAppBadgeForGeneration\(appBadge, generation\);/,
  );
  assert.match(
    appTabs,
    /\[\s*appActive,\s*appBadge,\s*badgeCalibrationEpoch,\s*chatsListReady,\s*platform,\s*readTick,\s*syncTick,\s*vaultInteractive,\s*\]/,
  );
  // Lock, background, logout, and unmount preserve the native baseline; no
  // cleanup writes 0 and no cache is replayed.
  assert.ok(!appTabs.includes("platform.setAppBadge?.(0)"));
  assert.doesNotMatch(
    appTabs,
    /useEffect\(\s*\(\) => \(\) => \{\s*platform\.setAppBadge/,
  );
  // The badge effect itself must not inspect visibility and zero on hidden.
  const effectStart = appTabs.indexOf("const appBadge = appBadgeValue(");
  const effectEnd = appTabs.indexOf("const chatsRootActive =", effectStart);
  assert.ok(effectStart >= 0 && effectEnd > effectStart);
  const effects = appTabs.slice(effectStart, effectEnd);
  assert.ok(!effects.includes("document.hidden"));
  assert.ok(!effects.includes("visibilityState"));
});

test("background late refresh cannot calibrate; foreground active recalibrates", () => {
  const start = appTabs.indexOf("export function shouldCalibrateAppBadge(");
  const end = appTabs.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start);
  const helperSource = appTabs
    .slice(start, end + 3)
    .replace("export ", "")
    .replace(
      /\([\s\S]*?\)\s*:\s*boolean\s*\{/,
      "(listReady, vaultInteractive, generation, appActive) {",
    );
  const shouldCalibrate = new Function(
    `${helperSource}; return shouldCalibrateAppBadge;`,
  )() as (
    listReady: boolean,
    vaultInteractive: boolean,
    generation: number | null | undefined,
    appActive: boolean,
  ) => boolean;

  assert.equal(shouldCalibrate(true, true, 5, false), false);
  assert.equal(shouldCalibrate(true, true, 5, true), true);
  assert.equal(shouldCalibrate(true, true, null, true), false);
  assert.equal(shouldCalibrate(false, true, 5, true), false);

  let appActive = false;
  let calibrations = 0;
  const lateRefresh = (generation: number) => {
    if (shouldCalibrate(true, true, generation, appActive)) {
      calibrations += 1;
    }
  };
  lateRefresh(5);
  lateRefresh(5);
  assert.equal(calibrations, 0, "background late refresh must not calibrate");
  appActive = true;
  lateRefresh(5);
  assert.equal(calibrations, 1, "foreground recovery calibrates the same value");
});

test("reading an open chat refreshes the list and the badge", () => {
  const chatScreen = source("../src/ChatScreen.tsx");
  // The unread clear is reported only after conversation_mark_read succeeded,
  // and at most once per mount so bursts of refreshes do not refetch the list
  // over and over.
  assert.match(chatScreen, /onRead\?: \(\) => void/);
  assert.match(
    chatScreen,
    /\.conversationMarkRead\(address\)\s*\.then\(\(\) => \{\s*if \(\s*!mounted\.current \|\|\s*!vaultInteractiveRef\.current \|\|\s*lockEpochRef\.current !== lockEpoch\s*\) \{\s*return;\s*\}\s*if \(readNotified\.current\) \{/,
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
    /if \(returnedToChatsRoot\(previousTabs\.current, tabs\)\) \{\s*setReadTick\(\(tick\) => tick \+ 1\);\s*if \(topPage\(previousTabs\.current, "chats"\)\?\.kind === "requests"\) \{\s*setListToast\(""\);\s*\}\s*\}\s*previousTabs\.current = tabs;/,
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

test("conversation, New chat and Settings subpages hide the mobile tab bar", () => {
  // §1.1 (2026-12-22 update): mobile Chat, New chat and Settings subpages
  // fill the screen; only Chats / Settings roots and Chats' Requests page
  // keep the bar. Desktop keeps its sidebar at every depth.
  assert.match(
    appTabs,
    /const fullScreen =\s*pageHidesTabs\(tabs\) \|\|\s*\(tabs\.active === "settings" && settingsSubpage\)/,
  );
  assert.match(appTabs, /\{!desktop && !fullScreen \? tabbar : null\}/);
  assert.match(appTabs, /\{desktop \? tabbar : null\}/);
  assert.equal(pageHidesTabs(initialTabsState()), false);
  assert.equal(pageHidesTabs(pushPage(initialTabsState(), "chats", chat)), true);
  assert.equal(
    pageHidesTabs(openNewChatPage(initialTabsState())),
    true,
  );
  assert.equal(
    pageHidesTabs(openShareAddressPage(initialTabsState())),
    true,
  );
  assert.equal(
    pageHidesTabs(pushPage(initialTabsState(), "chats", { kind: "requests" })),
    false,
  );
});

test("desktop renders the 220px sidebar before the content in DOM order", () => {
  const css = source("../src/styles.css");
  const desktop = css.slice(css.indexOf("@media (min-width: 900px)"));
  assert.match(appTabs, /DESKTOP_TABS_QUERY = "\(min-width: 900px\)"/);
  assert.match(appTabs, /matchMedia\(DESKTOP_TABS_QUERY\)/);
  assert.match(appTabs, /\{desktop \? tabbar : null\}/);
  assert.match(appTabs, /\{!desktop && !fullScreen \? tabbar : null\}/);
  // Top brand, New chat primary action, two destinations, bottom address.
  assert.match(appTabs, /className="tabbar-new"/);
  assert.match(appTabs, /aria-label=\{t\.chats\.newChat\}/);
  assert.match(
    appTabs,
    /onClick=\{\(event\) => openNewChatMenu\(event\.currentTarget\)\}/,
  );
  assert.match(appTabs, /tabbar-address mono/);
  assert.match(appTabs, /displayAddress\(address\)/);
  assert.match(desktop, /\.tabbar \{[^}]*width: 220px/);
  assert.match(desktop, /\.tabbar-new \{[^}]*min-height: 44px/);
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

test("tab labels and the new-chat vocabulary exist in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    for (const value of [
      t.tabs.label,
      t.tabs.chats,
      t.tabs.settings,
      t.tabs.chatsUnread(3),
      t.tabs.exitHint,
      t.chats.newChat,
      t.chats.myInfo,
      t.chats.myInfoDesc,
      t.chats.addSomeone,
      t.chats.addSomeoneDesc,
      t.newChat.title,
      t.newChat.next,
      t.newChat.sendRequest,
      t.newChat.requestNote,
      t.newChat.required,
      t.newChat.toLabel,
      t.newChat.changeAddress,
      t.newChat.changeAddressAria,
      t.newChat.sendHint,
      t.newChat.scanSubtitle,
      t.newChat.ownAddress,
      t.newChat.viewMyInfo,
      t.newChat.checkFailed,
      t.chats.requests,
      t.settings.account.lockNow,
      t.settings.account.lockFailed,
    ]) {
      assert.ok(value.length > 0, `${locale} string is empty`);
    }
    // Old vocabulary is gone from both catalogs.
    assert.ok(!Object.prototype.hasOwnProperty.call(t.tabs, "new"));
    assert.ok(!Object.prototype.hasOwnProperty.call(t.chats, "new"));
    assert.ok(!Object.prototype.hasOwnProperty.call(t.newChat, "start"));
  }
  const en = STRINGS.en;
  assert.equal(en.tabs.chats, "Chats");
  assert.equal(en.tabs.settings, "Settings");
  assert.equal(en.chats.newChat, "New chat");
  assert.equal(en.newChat.title, "Add someone");
  assert.equal(en.newChat.sendRequest, "Send request");
  assert.equal(en.chats.requests, "Message requests");
  assert.equal(
    en.newChat.requestNote,
    "Your first message is sent as a message request (text only). They need to accept before you can send more or add photos and voice.",
  );
  assert.equal(
    en.chat.pendingNotice,
    "Request sent — waiting for acceptance. They need to accept before you can send more or add photos and voice.",
  );
  const i18n = source("../src/i18n.ts");
  assert.ok(!i18n.includes("Start chat"));
  assert.ok(!i18n.includes("New contact"));
});

test("paywall membership entry routes to Settings membership without touching Chats", () => {
  assert.match(
    appTabs,
    /const \[membershipEntry, setMembershipEntry\] = useState<\{[\s\S]*?token: number;[\s\S]*?\} \| null>\(null\);/,
  );
  assert.match(appTabs, /const membershipToken = useRef\(0\);/);
  const entry = (() => {
    const start = appTabs.indexOf("function openMembershipFromChat()");
    assert.ok(start >= 0);
    const end = appTabs.indexOf("function openTab(tab: TabId)", start);
    assert.ok(end > start);
    return appTabs.slice(start, end);
  })();
  assert.match(
    entry,
    /membershipToken\.current \+= 1;\s*setMembershipEntry\(\{ token: membershipToken\.current \}\);\s*setTabs\(\(current\) => activateTab\(current, "settings"\)\);/,
  );
  assert.doesNotMatch(
    entry,
    /push\(|pop\(|pushPage|popPage|setSettingsKey/,
    "opening membership keeps the Chats stack and Settings instance mounted",
  );

  const openTab = (() => {
    const start = appTabs.indexOf("function openTab(tab: TabId)");
    assert.ok(start >= 0);
    const end = appTabs.indexOf("function onTabKeyDown(", start);
    assert.ok(end > start);
    return appTabs.slice(start, end);
  })();
  assert.match(
    openTab,
    /setMembershipEntry\(null\);\s*setTabs\(\(current\) => \{/,
    "manual tab presses clear membershipEntry unconditionally, even on Settings re-tap",
  );
  const share = appTabs.slice(
    appTabs.indexOf("function openShareAddress()"),
    appTabs.indexOf("function openMembershipFromChat()"),
  );
  assert.match(
    share,
    /setTabs\(\(current\) => openShareAddressPage\(current\)\)/,
  );
  assert.ok(!appTabs.includes("accountEntry"));
  assert.ok(!appTabs.includes("returnFromShare"));
  assert.match(appTabs, /membershipEntry=\{membershipEntry\}/);
  assert.match(appTabs, /onOpenMembership=\{openMembershipFromChat\}/);
  assert.match(
    source("../src/ChatScreen.tsx"),
    /onOpenMembership\?: \(\) => void;/,
  );
  assert.match(
    source("../src/ChatScreen.tsx"),
    /onOpenMembership=\{onOpenMembership\}/,
  );
});

test("push target waits for Chats readiness, retries bounded misses, and falls back cleanly", () => {
  assert.match(
    appTabs,
    /import \{[\s\S]*?disposePushLookup,[\s\S]*?expirePushTargetFallback,[\s\S]*?isPushMessageReceivedForTarget,[\s\S]*?pushLookupTimeoutDelayMs,[\s\S]*?requestPushRetryNow,[\s\S]*?resolvePushLookup,[\s\S]*?retryPushLookup,[\s\S]*?startPushLookup,[\s\S]*?syncPushLookupTarget,[\s\S]*?timeoutPushLookup,[\s\S]*?\} from "\.\/pushTarget\.ts";/,
  );
  assert.match(appTabs, /pendingPushTarget\?: PendingPushTarget \| null;/);
  assert.match(appTabs, /onPendingPushTargetHandled\?: \(nonce: number\) => void;/);
  assert.match(appTabs, /pendingPushTarget = null,/);
  assert.match(
    appTabs,
    /const \[pushFallbackRefreshTick, setPushFallbackRefreshTick\] = useState\(0\);/,
  );
  // List readiness is tracked independently of the active tab so another tab
  // or chat can receive a deeplink without remounting until it is applied.
  assert.match(appTabs, /const \[chatsListReady, setChatsListReady\] = useState\(false\);/);
  assert.match(appTabs, /onListReady=\{setChatsListReady\}/);
  // Not ready: consume nothing. Once the Chats list is ready, start the pure
  // lookup state machine for the current nonce.
  assert.match(
    appTabs,
    /Consume once the Chats list is ready[\s\S]*?if \(!pendingPushTarget \|\| !chatsListReady\) \{\s*return;\s*\}\s*beginPushLookup\(pendingPushTarget\);/,
  );
  assert.match(
    appTabs,
    /function getMessagePeerGet\(\) \{\s*return core\.messagePeerGet;\s*\}/,
  );
  assert.equal(
    (appTabs.match(/core\.messagePeerGet/g) ?? []).length,
    1,
    "one guarded property access",
  );
  assert.equal(
    (appTabs.match(/\.call\(core, \{ messageId: action\.messageId \}\)/g) ?? []).length,
    1,
    "one lookup invocation site",
  );
  assert.match(
    appTabs,
    /const transition = startPushLookup\(pushLookupStateRef\.current, \{\s*target,\s*ready: true,\s*vaultInteractive: vaultInteractiveRef\.current,\s*lookupAvailable: typeof getMessagePeerGet\(\) === "function",\s*now: Date\.now\(\),\s*\}\);\s*applyPushLookupTransition\(transition\);/,
  );
  // Transition dispatcher: open/fallback terminal actions notify handled
  // once; lookup/retry funnel through the single issue/retry helpers.
  assert.match(
    appTabs,
    /if \(action\.kind === "open"\) \{\s*setMembershipEntry\(null\);\s*openChat\(action\.address, \{\s*relation: action\.relation,\s*messageId: action\.messageId,\s*resetChatsStack: true,\s*\}\);\s*onPendingPushTargetHandledRef\.current\?\.\(action\.nonce\);\s*\} else if \(action\.kind === "fallback"\) \{\s*performPushFallback\(action\.nonce\);\s*\} else if \(action\.kind === "lookup"\) \{\s*issuePushLookup\(action\);\s*\} else if \(action\.kind === "retry"\) \{\s*schedulePushLookupRetry\(action\);\s*\}/,
  );
  assert.match(
    appTabs,
    /function performPushFallback\(nonce: number\): void \{\s*setMembershipEntry\(null\);\s*setTabs\(\(current\) => resetStack\(activateTab\(current, "chats"\), "chats"\)\);\s*setPushFallbackRefreshTick\(\(tick\) => tick \+ 1\);\s*onPendingPushTargetHandledRef\.current\?\.\(nonce\);/,
  );
  // Retry and timeout timers are distinct kinds; retry preserves the target
  // and never notifies handled until a terminal open/fallback.
  assert.match(
    appTabs,
    /kind: "timeout",\s*dueAt: null,/,
  );
  assert.match(
    appTabs,
    /kind: "retry",\s*dueAt: action\.dueAt,/,
  );
  assert.match(
    appTabs,
    /function schedulePushLookupRetry\([\s\S]*?entry\.timer = setTimeout\(\(\) => \{\s*if \(pushLookupTimerRef\.current !== entry\) \{\s*return;\s*\}\s*pushLookupTimerRef\.current = null;\s*const retried = retryPushLookup\(pushLookupStateRef\.current, \{\s*nonce: entry\.nonce,\s*epoch: entry\.epoch,\s*activeTargetNonce: pendingPushTargetRef\.current\?\.nonce \?\? null,\s*vaultInteractive: vaultInteractiveRef\.current,\s*lookupAvailable: typeof getMessagePeerGet\(\) === "function",\s*now: Date\.now\(\),\s*\}\);\s*applyPushLookupTransition\(retried\);\s*\}, action\.delayMs\);/,
  );
  assert.ok(
    (appTabs.match(/if \(pushLookupTimerRef\.current !== entry\) \{\s*return;\s*\}/g) ?? []).length >= 2,
    "both timeout and retry callbacks discard stale timers by entry identity",
  );
  const retryBlock = appTabs.slice(
    appTabs.indexOf("function schedulePushLookupRetry("),
    appTabs.indexOf("function issuePushLookup("),
  );
  assert.ok(!retryBlock.includes("onPendingPushTargetHandledRef"));
  assert.ok(!retryBlock.includes("performPushFallback"));
  assert.ok(!retryBlock.includes("setPushFallbackRefreshTick"));
  // The single issue helper owns the guarded call, timeout, sync throw and
  // async rejection paths; all failures resolve to immediate fallback.
  assert.match(
    appTabs,
    /function issuePushLookup\([\s\S]*?const lookup = getMessagePeerGet\(\);[\s\S]*?const timedOut = timeoutPushLookup\(pushLookupStateRef\.current, \{\s*nonce: entry\.nonce,\s*epoch: entry\.epoch,\s*activeTargetNonce: pendingPushTargetRef\.current\?\.nonce \?\? null,\s*vaultInteractive: vaultInteractiveRef\.current,\s*\}\);\s*applyPushLookupTransition\(timedOut\);\s*\}, pushLookupTimeoutDelayMs\(pushLookupStateRef\.current, Date\.now\(\)\)\);/,
  );
  assert.match(appTabs, /promise = lookup\.call\(core, \{ messageId: action\.messageId \}\);/);
  assert.equal(
    (appTabs.match(/const failed = resolvePushLookup\(/g) ?? []).length,
    3,
    "missing lookup, sync throw and async rejection all fall back",
  );
  assert.match(
    appTabs,
    /const resolved = resolvePushLookup\(pushLookupStateRef\.current, \{\s*nonce: entry\.nonce,\s*epoch: entry\.epoch,\s*response,\s*failed: false,\s*activeTargetNonce: pendingPushTargetRef\.current\?\.nonce \?\? null,\s*vaultInteractive: vaultInteractiveRef\.current,\s*now: Date\.now\(\),\s*\}\);/,
  );
  // A matching persisted-message event retries immediately in memory only.
  assert.match(
    appTabs,
    /core\.subscribeUiEvent\("message-received", \(payload\) => \{\s*const target = pendingPushTargetRef\.current;\s*if \(\s*target === null \|\|\s*!isPushMessageReceivedForTarget\(target, payload\)\s*\) \{\s*return;\s*\}\s*const transition = requestPushRetryNow\(pushLookupStateRef\.current, \{\s*nonce: target\.nonce,\s*activeTargetNonce: target\.nonce,\s*vaultInteractive: vaultInteractiveRef\.current,\s*lookupAvailable: typeof getMessagePeerGet\(\) === "function",\s*now: Date\.now\(\),\s*\}\);\s*applyPushLookupTransition\(transition\);\s*\}\);/,
  );
  // Timer invalidation covers target switch/clear and terminal transitions.
  assert.match(
    appTabs,
    /if \(entry\.kind === "timeout"\) \{\s*if \(\s*next\.lookup === null \|\|\s*next\.lookup\.nonce !== entry\.nonce \|\|\s*next\.lookup\.epoch !== entry\.epoch\s*\) \{\s*clearPushLookupTimer\(\);\s*\}\s*return;\s*\}\s*if \(\s*next\.retry === null \|\|\s*next\.retry\.nonce !== entry\.nonce \|\|\s*next\.retry\.epoch !== entry\.epoch \|\|\s*next\.retry\.dueAt !== entry\.dueAt\s*\) \{\s*clearPushLookupTimer\(\);\s*\}/,
  );
  // Target changes invalidate in-flight lookups via nonce/epoch.
  assert.match(
    appTabs,
    /useEffect\(\(\) => \{\s*const nonce = pendingPushTarget\?\.nonce \?\? null;\s*applyPushLookupState\(\s*syncPushLookupTarget\(pushLookupStateRef\.current, nonce\),\s*\);\s*\}, \[pendingPushTarget\?\.nonce\]\);/,
  );
  // Expiry always routes through the fallback transition so refreshTick bumps
  // even when the list was not ready or the lookup never started.
  assert.match(
    appTabs,
    /const transition = expirePushTargetFallback\(pushLookupStateRef\.current, \{\s*target: current,\s*now,\s*\}\);\s*if \(transition\.action\.kind === "fallback"\) \{\s*applyPushLookupTransition\(transition\);\s*return;\s*\}/,
  );
  assert.match(
    appTabs,
    /timer = setTimeout\(\s*arm,\s*Math\.max\(1, pushTargetExpiryDelayMs\(current, now\)\),\s*\);/,
  );
  assert.match(
    appTabs,
    /useEffect\(\s*\(\) => \(\) => \{\s*pushLookupStateRef\.current = disposePushLookup\(pushLookupStateRef\.current\);\s*clearPushLookupTimer\(\);\s*\},\s*\[\],\s*\);/,
  );
  assert.match(appTabs, /refreshTick=\{pushFallbackRefreshTick\}/);
  // No message id rendering or payload logging in AppTabs.
  assert.ok(!appTabs.includes("console."));
  assert.doesNotMatch(appTabs, /target\.messageId\}/);
});
