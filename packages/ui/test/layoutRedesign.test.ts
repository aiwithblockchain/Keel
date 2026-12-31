import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  TAB_IDS,
  initialTabsState,
  openNewChatPage,
  pageHidesTabs,
  popPage,
  selectTab,
  topPage,
} from "../src/backRouter.ts";
import { STRINGS } from "../src/i18n.ts";
import { SETTINGS_SECTIONS } from "../src/settingsSections.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const appTabs = source("../src/AppTabs.tsx");
const chats = source("../src/ChatsScreen.tsx");
const newChat = source("../src/NewChatScreen.tsx");
const requests = source("../src/RequestsScreen.tsx");
const chatScreen = source("../src/ChatScreen.tsx");
const settings = source("../src/SettingsScreen.tsx");
const account = source("../src/AccountPage.tsx");
const shareCard = source("../src/ShareAddressCard.tsx");
const shareScreen = source("../src/ShareAddressScreen.tsx");
const styles = source("../src/styles.css");
const i18n = source("../src/i18n.ts");

const desktopCss = styles.slice(styles.indexOf("@media (min-width: 900px)"));

test("tab panels and long settings names shrink within the viewport", () => {
  const rule = (selector: string) => {
    const match = styles.match(
      new RegExp(`(?:^|\n)${selector.replace(/\./g, "\\.")} \{([^}]*)\}`),
    );
    assert.ok(match, `missing rule ${selector}`);
    return match![1];
  };

  // Flex items default to min-width: min-content. Without an explicit zero,
  // a long unbreakable nickname raises the settings panel to 432px at 390px
  // and clips the right edge (D40).
  for (const selector of [".tab-panels", ".tab-panel", ".tab-root", ".page"]) {
    assert.match(rule(selector), /min-width:\s*0;/, selector);
  }
  // The header title and account row already truncate; keep their chain.
  const headTitle = rule(".chats-head h1,\n.settings-head h1");
  assert.match(headTitle, /min-width:\s*0/);
  assert.match(headTitle, /overflow:\s*hidden/);
  assert.match(headTitle, /text-overflow:\s*ellipsis/);
  assert.match(headTitle, /white-space:\s*nowrap/);
  const accountText = rule(".settings-account-text");
  assert.match(accountText, /flex:\s*1/);
  assert.match(accountText, /min-width:\s*0/);
  const accountName = rule(".settings-account-name");
  assert.match(accountName, /overflow:\s*hidden/);
  assert.match(accountName, /text-overflow:\s*ellipsis/);
  assert.match(accountName, /white-space:\s*nowrap/);
  assert.match(rule(".tier-badge"), /flex:\s*none/);
  assert.match(rule(".settings-chevron"), /flex:\s*0 0 auto/);
  // Narrow phone and desktop/tablet share the same shrink rules.
  assert.match(styles, /\.settings-account \{[^}]*display: flex/);
  assert.match(desktopCss, /\.app-tabs \{[^}]*flex-direction: row/);
  assert.match(desktopCss, /\.tabbar \{[^}]*width: 220px/);
  assert.doesNotMatch(
    desktopCss,
    /\.tab-(?:panels|panel|root)\s*\{[^}]*min-width:\s*(?!0)/,
  );
});

test("mobile keeps exactly two equal destinations and hides the bar on subpages", () => {
  assert.deepEqual(TAB_IDS, ["chats", "settings"]);
  assert.match(appTabs, /TAB_IDS\.map\(\(tab\) => \(/);
  assert.ok(!appTabs.includes('id="tab-new"'));
  assert.ok(!appTabs.includes("t.tabs.new"));
  assert.match(styles, /\.tablist \{[^}]*flex: 1;[^}]*flex-direction: row/);
  assert.match(styles, /\.tab \{[^}]*flex: 1;/);
  assert.match(styles, /\.tab-icon svg \{[^}]*width: 24px;[^}]*height: 24px/);
  assert.match(styles, /\.tab-label \{[^}]*font-size: 12px/);
  const selected = styles.match(/\.tab\[aria-selected="true"\] \{[^}]*\}/);
  assert.ok(selected);
  assert.match(selected![0], /color: var\(--accent-ink\)/);
  assert.ok(!selected![0].includes("background"));
  assert.match(appTabs, /\{!desktop && !fullScreen \? tabbar : null\}/);
  assert.match(appTabs, /const fullScreen = pageHidesTabs\(tabs\)/);
});

test("desktop sidebar is 220px with New chat on top and address at the bottom", () => {
  const tabbarAt = appTabs.indexOf("{desktop ? tabbar : null}");
  const panelsAt = appTabs.indexOf('className="tab-panels"');
  const mobileBarAt = appTabs.indexOf(
    "{!desktop && !fullScreen ? tabbar : null}",
  );
  assert.ok(tabbarAt >= 0 && panelsAt > tabbarAt);
  assert.ok(mobileBarAt > panelsAt);
  assert.match(desktopCss, /\.tabbar \{[^}]*width: 220px/);
  assert.match(desktopCss, /\.tabbar-new \{[^}]*min-height: 44px/);
  assert.match(desktopCss, /\.tabbar-new \{[^}]*background: var\(--accent\)/);
  assert.match(desktopCss, /\.tabbar-new \{[^}]*color: var\(--on-accent\)/);
  assert.match(desktopCss, /\.tabbar-address \{[^}]*margin-top: auto/);
  assert.match(desktopCss, /\.tab \{[^}]*min-height: 44px/);
  assert.match(desktopCss, /\.tab \{[^}]*flex-direction: row/);
  assert.match(
    desktopCss,
    /\.tab\[aria-selected="true"\] \{[^}]*background: var\(--surface-2\)/,
  );
  assert.match(appTabs, /className="tabbar-new"/);
  assert.match(appTabs, /aria-label=\{t\.chats\.newChat\}/);
  assert.match(appTabs, /onClick=\{openNewChat\}/);
  assert.match(appTabs, /tabbar-address mono/);
});

test("root headers carry no back arrow; Chats has title + lock + New chat", () => {
  const chatsHeadStart = chats.indexOf('<div className="chats-head">');
  const chatsHeadEnd = chats.indexOf("</div>", chatsHeadStart);
  const chatsHead = chats.slice(chatsHeadStart, chatsHeadEnd);
  assert.match(chatsHead, /<h1>\{t\.chats\.title\}<\/h1>/);
  assert.match(chatsHead, /className="icon-btn chats-share"/);
  assert.match(chatsHead, /aria-label=\{t\.chats\.shareAddress\}/);
  assert.match(chatsHead, /onClick=\{\(\) => onShareAddress\?\.\(\)\}/);
  assert.ok(
    chatsHead.indexOf('className="icon-btn chats-share"') <
      chatsHead.indexOf("<h1>"),
  );
  assert.match(chatsHead, /className="icon-btn chats-lock"/);
  assert.match(chatsHead, /aria-label=\{t\.settings\.account\.lockNow\}/);
  assert.match(chatsHead, /className="header-cta"/);
  assert.match(chatsHead, /aria-label=\{t\.chats\.newChat\}/);
  assert.match(chatsHead, /<NewChatIcon \/>/);
  assert.ok(!chatsHead.includes("<span>{t.chats.newChat}</span>"));
  assert.ok(!chatsHead.includes("←"));
  assert.ok(!chatsHead.includes("t.back"));

  const settingsHeadStart = settings.indexOf('<div className="settings-head">');
  const settingsHeadEnd = settings.indexOf(
    '<div className="content settings"',
    settingsHeadStart,
  );
  const settingsHead = settings.slice(settingsHeadStart, settingsHeadEnd);
  assert.match(settingsHead, /\{page !== "root" \? \([\s\S]*?<BackIcon \/>[\s\S]*?\) : null\}/);
  assert.match(settingsHead, /<h1>/);
  assert.match(
    settingsHead,
    /page === "account"[\s\S]*?title\(\)/,
  );
  // No demo-only extra controls or persistent back on root.
  assert.match(styles, /\.chats-head,\s*\.settings-head \{[^}]*display: flex/);

  // Subpages keep a real back arrow and title.
  const newHeadStart = newChat.indexOf('<div className="chats-head">');
  const newHeadEnd = newChat.indexOf("</div>", newHeadStart);
  const newHead = newChat.slice(newHeadStart, newHeadEnd);
  assert.match(newHead, /aria-label=\{t\.back\}/);
  assert.match(newHead, /<BackIcon \/>/);
  assert.match(newHead, /<h1>\{t\.newChat\.title\}<\/h1>/);
  const requestsHeadStart = requests.indexOf('<div className="chats-head">');
  const requestsHeadEnd = requests.indexOf("</div>", requestsHeadStart);
  const requestsHead = requests.slice(requestsHeadStart, requestsHeadEnd);
  assert.match(requestsHead, /aria-label=\{t\.back\}/);
  assert.match(requestsHead, /<BackIcon \/>/);
  assert.match(requestsHead, /<h1>\{t\.requests\.title\}<\/h1>/);
});

test("header actions keep a 44px hit area and stable 130% text scaling", () => {
  const cta = styles.match(/\.header-cta \{[^}]*\}/);
  assert.ok(cta);
  assert.match(cta![0], /width: 32px/);
  assert.match(cta![0], /height: 32px/);
  assert.match(cta![0], /border: 0/);
  assert.match(cta![0], /background: transparent/);
  assert.match(cta![0], /color: var\(--text\)/);
  assert.match(cta![0], /flex: 0 0 auto/);
  assert.match(styles, /\.header-cta::after \{[^}]*inset: -6px/);
  assert.match(styles, /\.icon-btn \{[^}]*width: 32px;[^}]*height: 32px/);
  assert.match(styles, /\.icon-btn::after \{[^}]*inset: -7px/);
  const titleRule = styles.match(/\.chats-head h1,\s*\.settings-head h1 \{[^}]*\}/);
  assert.ok(titleRule);
  assert.match(titleRule![0], /position: absolute/);
  assert.match(titleRule![0], /left: 50%/);
  assert.match(titleRule![0], /transform: translateX\(-50%\)/);
  assert.match(titleRule![0], /text-align: center/);
  assert.match(titleRule![0], /min-width: 0/);
  assert.match(titleRule![0], /white-space: nowrap/);

  const barIcon = styles.match(
    /\.chats-head \.icon-btn,\s*\.settings-head \.icon-btn,\s*\.chat-head \.icon-btn \{[^}]*\}/,
  );
  assert.ok(barIcon);
  assert.match(barIcon![0], /border: 0/);
  assert.match(barIcon![0], /background: transparent/);
  assert.match(barIcon![0], /font-size: 22px/);
  const navSvg = styles.match(
    /\.chats-head \.icon-btn svg,\s*\.settings-head \.icon-btn svg,\s*\.chat-head \.icon-btn svg \{[^}]*\}/,
  );
  assert.ok(navSvg);
  assert.match(navSvg![0], /width: 24px/);
  assert.match(navSvg![0], /height: 24px/);
  assert.match(navSvg![0], /display: block/);
  const navIcons = source("../src/NavIcons.tsx");
  assert.match(navIcons, /export function BackIcon/);
  assert.match(navIcons, /export function MoreIcon/);
  assert.match(source("../src/ChatScreen.tsx"), /<BackIcon \/>/);
  assert.match(source("../src/ChatScreen.tsx"), /<MoreIcon \/>/);
  const lockIcon = styles.match(/\.chats-lock svg \{[^}]*\}/);
  assert.ok(lockIcon);
  assert.match(lockIcon![0], /width: 24px/);
  assert.match(lockIcon![0], /height: 24px/);
  const shareIcon = styles.match(/\.chats-share svg \{[^}]*\}/);
  assert.ok(shareIcon);
  assert.match(shareIcon![0], /width: 24px/);
  assert.match(shareIcon![0], /height: 24px/);
  assert.match(shareIcon![0], /stroke: currentColor/);
  assert.match(cta![0], /height: 32px/);
  assert.match(styles.match(/\.header-cta svg \{[^}]*\}/)![0], /width: 18px;[^}]*height: 18px/);
});

test("navigation bars and the tab bar use the white bar background in light", () => {
  assert.match(
    styles,
    /\.keel-app:has\(\.app-tabs\)::before,\s*\.keel-app:has\(\.tab-panels \+ \.tabbar\)::after \{[^}]*background: var\(--bar-bg\)/,
  );
  const topStrip = styles.match(/\.keel-app:has\(\.app-tabs\)::before \{[^}]*\}/);
  assert.ok(topStrip);
  assert.match(topStrip![0], /height: env\(safe-area-inset-top\)/);
  const bottomStrip = styles.match(
    /\.keel-app:has\(\.tab-panels \+ \.tabbar\)::after \{[^}]*height: var\(--keel-safe-bottom, 0px\);/,
  );
  assert.ok(bottomStrip);
  assert.match(
    styles,
    /html\.keel-keyboard-open \.keel-app:has\(\.tab-panels \+ \.tabbar\)::after \{[^}]*content: none;/,
  );
  for (const selector of [
    ".chats-head",
    ".settings-head",
    ".chat-head",
    ".tabbar",
    ".export-head",
  ]) {
    assert.match(
      styles,
      new RegExp(`^\\${selector} \\{[^}]*background: var\\(--bar-bg\\);`, "m"),
      `${selector} must use the bar background`,
    );
  }
  const light = styles.match(/:root\[data-theme="light"\] \{[^}]*\}/);
  assert.ok(light);
  assert.match(light![0], /--bar-bg: #FFFFFF;/);
});

test("New chat uses the bubble-plus icon in the header CTA and desktop sidebar", () => {
  const icon = source("../src/NewChatIcon.tsx");
  assert.match(icon, /viewBox="-115 -61 792 792"/);
  assert.match(icon, /fill="currentColor"/);
  assert.equal((icon.match(/<path /g) ?? []).length, 2);
  assert.match(chats, /<NewChatIcon \/>/);
  assert.match(appTabs, /<NewChatIcon \/>/);
  const ctaIcon = styles.match(/\.header-cta svg \{[^}]*\}/);
  assert.ok(ctaIcon);
  assert.match(ctaIcon![0], /fill: currentColor;[^}]*stroke: none;/);
  const sidebarIcon = desktopCss.match(/\.tabbar-new svg \{[^}]*\}/);
  assert.ok(sidebarIcon);
  assert.match(sidebarIcon![0], /fill: currentColor;[^}]*stroke: none;/);
});

test("page bar titles center; the chat header title follows Back on the left", () => {
  const pageBar = styles.match(/\.chats-head,\s*\.settings-head \{[^}]*\}/);
  assert.ok(pageBar);
  assert.match(pageBar![0], /position: relative/);
  assert.match(pageBar![0], /min-height: 56px/);
  // The cluster after the title stays flush right; Back stays flush left.
  assert.match(
    styles,
    /\.chats-head > h1 \+ \*,\s*\.settings-head > h1 \+ \* \{[^}]*margin-left: auto/,
  );

  const chatHead = styles.match(/\.chat-head \{[^}]*\}/);
  assert.ok(chatHead);
  assert.match(chatHead![0], /position: relative/);
  assert.doesNotMatch(chatHead![0], /justify-content: space-between/);
  assert.match(chatHead![0], /padding: 7px 16px/);
  const chatTitle = styles.match(/\.chat-title \{[^}]*\}/);
  assert.ok(chatTitle);
  assert.match(chatTitle![0], /flex: 1 1 auto/);
  assert.doesNotMatch(chatTitle![0], /position: absolute/);
  assert.doesNotMatch(chatTitle![0], /translate\(-50%, -50%\)/);
  const chatRow = styles.match(/\.chat-title-row \{[^}]*\}/);
  assert.ok(chatRow);
  assert.match(chatRow![0], /justify-content: flex-start/);

  const exportHead = styles.match(/\.export-head \{[^}]*\}/);
  assert.ok(exportHead);
  assert.match(exportHead![0], /position: relative/);
  const exportHeading = styles.match(/\.export-head h1 \{[^}]*\}/);
  assert.ok(exportHeading);
  assert.match(exportHeading![0], /position: absolute/);
  assert.match(exportHeading![0], /left: 50%/);
  assert.match(exportHeading![0], /transform: translate\(-50%, -50%\)/);
  assert.match(exportHeading![0], /text-align: center/);

  // The scanner bar keeps its existing viewport-centered title.
  assert.match(styles, /\.scan-top h1 \{[^}]*left: 50%;[^}]*text-align: center/);
});

test("Chats empty state offers New chat, never address/QR", () => {
  const emptyAt = chats.indexOf("phase === \"empty\" ? (");
  const emptyBlockStart = chats.indexOf("<div className=\"chats-empty\">", emptyAt);
  const emptyBlockEnd = chats.indexOf("phase === \"ready\" ? (", emptyBlockStart);
  assert.ok(emptyAt > 0 && emptyBlockStart > emptyAt && emptyBlockEnd > emptyBlockStart);
  const empty = chats.slice(emptyBlockStart, emptyBlockEnd);
  assert.match(empty, /<strong>\{t\.chats\.emptyTitle\}<\/strong>/);
  assert.match(empty, /<p className="hint">\{t\.chats\.emptyBody\}<\/p>/);
  assert.match(empty, /<div className="empty-actions">/);
  assert.match(empty, /className="primary empty-cta"/);
  assert.match(empty, /onClick=\{\(\) => onNewChat\?\.\(\)\}/);
  assert.match(empty, /\{t\.chats\.newChat\}/);
  assert.ok(!empty.includes("secondary empty-cta"));
  assert.ok(!empty.includes("t.chats.shareAddress"));
  assert.ok(!empty.includes("displayAddress"));
  assert.ok(!empty.includes("qrTitle"));
  assert.ok(!empty.includes("addressGroup"));
  assert.ok(!empty.includes("copyAddressText"));
  // Pending requests keep their banner alongside the empty conversation state.
  assert.match(chats, /\{showRequests \? \([\s\S]*?className="request-banner"/);
  assert.match(
    chats,
    /requestCount > 0 && \(phase === "ready" \|\| phase === "empty"\)/,
  );
  assert.ok(
    chats.indexOf("request-banner") <
      chats.indexOf("<strong>{t.chats.emptyTitle}</strong>"),
  );
  assert.ok(!chats.includes("fakeConversation"));
  // New chat's share block shows the user's own QR + copyable address; the
  // only other uppercased address is the link prefill in the editable field.
  assert.match(newChat, /displayAddress\(value\)/);
  assert.match(newChat, /<ShareAddressCard[\s\S]{0,120}address=\{ownAddress\}/);
  assert.match(newChat, /copyDisabled=\{busy !== null\}/);
  assert.match(shareCard, /className="new-chat-share-card"/);
  assert.match(shareCard, /<AddressQr value=\{address\} \/>/);
  assert.match(shareCard, /displayAddress\(address\)/);
  assert.match(shareCard, /copyAddressText\(address\)/);
  assert.ok(!newChat.includes("onShareAddress"));
});

test("New chat has no stepper; step 1 leads to step 2 with Send request", () => {
  assert.match(newChat, /id="keel-new-address"/);
  assert.match(newChat, /id="keel-first-message"/);
  assert.match(newChat, /t\.newChat\.scan/);
  assert.match(newChat, /t\.newChat\.sharePrompt/);
  assert.match(newChat, /t\.newChat\.shareHint/);
  assert.match(
    newChat,
    /className="hint new-chat-note" id="keel-first-message-note">\s*\{t\.newChat\.requestNote\}/,
  );
  // Step 1 is address-only; Step 2 is message-only.
  assert.match(newChat, /const ready = text\.trim\(\)\.length > 0 && !overLimit;/);
  assert.match(newChat, /const addressReady = address\.trim\(\)\.length > 0;/);
  assert.match(newChat, /const \[step, setStep\] = useState<1 \| 2>\(1\)/);
  assert.match(newChat, /const \[resolvedAddress, setResolvedAddress\] = useState\(""\)/);
  // The old subtitle and paste button are gone; the address field keeps only
  // an accessible name, with no visible title or required marker above it.
  assert.ok(!newChat.includes("t.newChat.lede"));
  assert.ok(!newChat.includes("new-chat-lede"));
  assert.doesNotMatch(newChat, /t\.newChat\.paste/);
  assert.doesNotMatch(newChat, /new-chat-actions/);
  assert.doesNotMatch(newChat, /<label htmlFor="keel-new-address">/);
  assert.doesNotMatch(newChat, /new-chat-address-title/);
  assert.match(newChat, /aria-label=\{t\.newChat\.addressLabel\}/);
  assert.equal(newChat.match(/className="new-chat-label"/g)?.length, 1);
  assert.equal(newChat.match(/className="new-chat-req"/g)?.length, 1);
  // The numbered 找到地址 / 发送消息 stepper is removed.
  assert.ok(!newChat.includes("new-chat-steps"));
  assert.ok(!newChat.includes("new-chat-step"));
  assert.ok(!newChat.includes("stepNavLabel"));
  assert.ok(!newChat.includes("stepFindAddress"));
  assert.ok(!newChat.includes("stepSendMessage"));
  assert.ok(!newChat.includes("stepCompleted"));
  // Step 1 Next: embedded in the address field; empty address disabled.
  assert.match(newChat, /className="new-chat-address-field"/);
  assert.match(newChat, /className=\{`primary new-chat-next/);
  // The address field is a wrapping, content-height textarea showing the
  // complete address; Enter still advances and pasted line breaks are dropped.
  assert.match(
    newChat,
    /<textarea\s+id="keel-new-address"[\s\S]{0,500}?rows=\{1\}/,
  );
  assert.match(
    newChat,
    /event\.target\.value\.replace\(\/\[\\r\\n\]\+\/g, ""\)/,
  );
  assert.match(
    newChat,
    /element\.style\.height = "auto";\s*element\.style\.height = `\$\{element\.scrollHeight\}px`;/,
  );
  assert.match(newChat, /disabled=\{busy !== null \|\| !addressReady\}/);
  assert.match(newChat, /onClick=\{\(\) => void goNext\(\)\}/);
  assert.match(
    newChat,
    /\{busy === "checking" \? t\.newChat\.checking : t\.newChat\.next\}/,
  );
  assert.doesNotMatch(newChat, /t\.newChat\.continueHint/);
  assert.doesNotMatch(newChat, /keel-new-continue-hint/);
  // Step 1 controls lock while the lookup is in flight.
  assert.match(
    newChat,
    /id="keel-new-address"[\s\S]{0,500}?disabled=\{busy !== null\}/,
  );
  const scanAt = newChat.indexOf("t.newChat.scan}");
  assert.match(
    newChat.slice(newChat.lastIndexOf("<button", scanAt), scanAt),
    /disabled=\{busy !== null\}/,
  );
  // Step 2 Send request: empty message / overLimit disabled; hint slot.
  assert.match(newChat, /disabled=\{busy !== null \|\| !ready\}/);
  assert.match(newChat, /className=\{`primary new-chat-send/);
  assert.match(newChat, /aria-describedby="keel-new-send-hint"/);
  assert.match(
    newChat,
    /className="new-chat-cta-hint"\s*id="keel-new-send-hint"\s*hidden=\{text\.trim\(\)\.length > 0 \|\| overLimit\}/,
  );
  assert.match(newChat, /t\.newChat\.sendHint/);
  assert.match(newChat, /: t\.newChat\.sendRequest\}/);
  assert.match(newChat, /onOpenConversation\(to, "requested"\)/);
  // The recipient summary shows only the short canonical address + Change.
  assert.match(newChat, /className="new-chat-recipient"/);
  assert.match(newChat, /className="new-chat-recipient-text"/);
  assert.match(newChat, /\{t\.newChat\.toLabel\}/);
  assert.match(newChat, /\{shortAddress\(resolvedAddress\)\}/);
  assert.match(newChat, /className="new-chat-edit"/);
  assert.match(newChat, /aria-label=\{t\.newChat\.changeAddressAria\}/);
  assert.match(newChat, /\{t\.newChat\.changeAddress\}/);
  // Step 1 substitution path: prompt + hint + own QR / address / copy.
  assert.match(newChat, /className="new-chat-share-block"/);
  assert.doesNotMatch(
    newChat,
    /className="new-chat-share-block"[\s\S]{0,80}className="divider"/,
  );
  assert.match(newChat, /<ShareAddressCard[\s\S]{0,120}address=\{ownAddress\}/);
  assert.match(shareCard, /className="new-chat-share-card"/);
  assert.match(shareCard, /className="qr-frame new-chat-share-qr"/);
  assert.match(
    shareCard,
    /<p className="new-chat-share-title">\{t\.newChat\.addressLabel\}<\/p>/,
  );
  const shareCardAt = shareCard.indexOf('className="new-chat-share-card"');
  const shareTitleAt = shareCard.indexOf("new-chat-share-title");
  const shareAddressAt = shareCard.indexOf(
    'className="new-chat-share-address mono"',
  );
  assert.ok(
    shareCardAt > 0 &&
      shareTitleAt > shareCardAt &&
      shareAddressAt > shareTitleAt,
    "the address title sits below the QR code and above the address text",
  );
  assert.match(shareCard, /className="new-chat-share-address mono"/);
  assert.match(
    shareCard,
    /className="secondary new-chat-copy"[\s\S]{0,160}disabled=\{copyDisabled\}[\s\S]{0,80}onClick=\{\(\) => void copyAddress\(\)\}/,
  );
  assert.match(shareCard, /t\.settings\.address\.copy/);
  assert.match(shareCard, /t\.settings\.address\.copied/);
  assert.match(shareCard, /copyNotice/);
  // Scan QR sits on its own full-width row below the address field's Next button.
  const nextAt = newChat.indexOf("new-chat-next");
  const scanButtonAt = newChat.indexOf("new-chat-scan");
  assert.ok(
    nextAt > 0 && scanButtonAt > nextAt,
    "Scan QR renders below the Next button inside the address field",
  );
  assert.match(
    newChat,
    /className="new-chat-scan"[\s\S]{0,120}disabled=\{busy !== null\}[\s\S]{0,400}onScanRequest\?\.\(\)/,
  );
  // The scan entry is a list row: icon, title, subtitle, chevron.
  assert.match(newChat, /className="new-chat-scan-icon" aria-hidden="true">\s*<ScanFrameIcon \/>/);
  assert.match(
    newChat,
    /className="new-chat-scan-title">\{t\.newChat\.scan\}<\/span>/,
  );
  assert.match(
    newChat,
    /className="new-chat-scan-sub">\s*\{t\.newChat\.scanSubtitle\}\s*<\/span>/,
  );
  assert.match(newChat, /className="new-chat-scan-chevron" aria-hidden="true">\s*›/);
  assert.doesNotMatch(newChat, /onShareAddress/);
  // Errors replace helper in place / sit above CTA with alert semantics.
  assert.match(newChat, /role="alert"/);
  assert.match(newChat, /id="keel-new-address-error"/);
  assert.match(newChat, /id="keel-first-message-error"/);
  const sendErrorAt = newChat.indexOf('id="keel-first-message-error"');
  const sendButtonAt = newChat.indexOf("className={`primary new-chat-send");
  assert.ok(
    sendErrorAt > 0 && sendButtonAt > sendErrorAt,
    "send failure alert sits directly above the Send request CTA",
  );
  assert.match(newChat, /aria-invalid=\{error \? true : undefined\}/);
  assert.match(newChat, /aria-invalid=\{error \|\| overLimit \? true : undefined\}/);
  assert.match(newChat, /aria-required="true"/);
  // The pending chat explains the waiting state and locks the composer.
  assert.match(chatScreen, /t\.chat\.pendingNotice/);
  assert.match(
    chatScreen,
    /const effectiveRelation = peerBlocked === true \? "blocked" : relation;[\s\S]*?const locked = composerLocked\(effectiveRelation, requestExpired\)/,
  );
  assert.match(chatScreen, /disabled=\{locked\}/);
  assert.match(chatScreen, /media && !locked \? \(/);
  // No attachments entry on the New page.
  assert.ok(!newChat.includes("Attach"));
  assert.ok(!newChat.includes("<input type=\"file\""));
});

test("Chats and New chat styles follow the Vera review decisions", () => {
  assert.match(styles, /\.chats \{\s*display: flex;\s*flex-direction: column;\s*gap: 12px;/);
  assert.equal((styles.match(/^\.chats \{/gm) ?? []).length, 1);
  assert.doesNotMatch(styles, /\.settings \{/);
  assert.match(styles, /\.chats > \* \{\s*flex: none;/);
  assert.match(styles, /\.chats-head,\s*\.settings-head \{[^}]*padding: 12px 16px;/);
  assert.match(styles, /\.chats-list \{[^}]*margin-left: -16px;[^}]*margin-right: -16px;/);
  assert.doesNotMatch(styles, /\.chats-list \{[^}]*margin-top:/);
  assert.match(styles, /\.chats-list:first-child \{[^}]*margin-top: -16px;/);
  assert.match(styles, /\.convo \{[^}]*position: relative;[^}]*padding: 14px 16px;/);
  assert.doesNotMatch(styles, /\.convo:first-child/);
  const convo = styles.match(/\.convo \{[^}]*\}/);
  assert.ok(convo);
  assert.doesNotMatch(convo![0], /border-bottom:/);
  const convoSeparator = styles.match(/\.convo::after \{[^}]*\}/);
  assert.ok(convoSeparator);
  assert.match(convoSeparator![0], /left: 76px;/);
  assert.match(convoSeparator![0], /right: 0;/);
  assert.match(convoSeparator![0], /height: 1px;/);
  assert.match(convoSeparator![0], /background: var\(--convo-separator\);/);
  assert.match(styles, /\.convo-name \{[^}]*font-size: 17px;[^}]*font-weight: 600;/);
  assert.match(styles, /\.convo-preview \{[^}]*font-size: 15px;/);
  assert.match(styles, /\.convo-meta \.tiny \{[^}]*color: var\(--lock-subtitle\);/);
  assert.match(styles, /\.convo\.unread \.convo-preview \{[^}]*color: var\(--text\);/);
  assert.match(styles, /\.chats-empty \.hint \{[^}]*font-size: 17px;/);
  assert.match(styles, /\.badge \{[^}]*padding: 2px 6px;[^}]*font-size: 11px;[^}]*font-weight: 600;[^}]*letter-spacing: 0\.06em;/);
  const pending = styles.match(/\.badge\.pending \{[^}]*\}/);
  assert.ok(pending);
  assert.match(pending![0], /color: var\(--accent-ink\);/);
  assert.match(pending![0], /border-color: var\(--accent-border-strong\);/);
  assert.match(pending![0], /background: var\(--accent-dim\);/);
  assert.doesNotMatch(pending![0], /--brass/);
  const signalBadge = styles.match(/\.badge\.signal \{[^}]*\}/);
  assert.ok(signalBadge);
  assert.match(signalBadge![0], /border-color: var\(--accent-ink\);/);
  assert.match(signalBadge![0], /background: transparent;/);
  assert.match(signalBadge![0], /color: var\(--accent-ink\);/);
  assert.doesNotMatch(signalBadge![0], /--accent-dim/);
  assert.match(styles, /\.unread-badge \{[^}]*min-width: 18px;[^}]*height: 18px;[^}]*padding: 0 5px;[^}]*font-size: 11px;[^}]*font-weight: 600;/);
  const tabBadge = styles.match(/\.badge\.tab-badge \{[^}]*\}/);
  assert.ok(tabBadge);
  assert.match(tabBadge![0], /background: var\(--accent\);/);
  assert.match(tabBadge![0], /color: var\(--on-accent\);/);
  assert.match(tabBadge![0], /border-color: transparent;/);
  assert.match(tabBadge![0], /font-weight: 600;/);
  assert.match(styles, /\.field label \{[^}]*font-size: 13px;/);
  assert.match(styles, /\.chats-loading \{[^}]*gap: 12px;/);
  assert.match(styles, /\.skeleton \{[^}]*height: 76px;[^}]*border-radius: 12px;/);
  assert.match(styles, /\.chats-error \{[^}]*padding: 16px;[^}]*border: 1px solid var\(--line\);[^}]*border-radius: 14px;[^}]*background: var\(--surface\);/);
  assert.match(styles, /\.chats-error-ref \{[^}]*font-size: 11px;/);
  assert.match(styles, /\.refresh-strip \{[^}]*padding: 8px 12px;[^}]*border: 1px solid var\(--line\);[^}]*border-radius: 12px;[^}]*background: var\(--surface\);[^}]*font-size: 12px;/);
  assert.match(styles, /\.request-banner \{[^}]*display: block;[^}]*padding: 12px 14px;[^}]*border: 0;[^}]*border-radius: 14px;[^}]*background: var\(--request-banner-bg\);/);
  assert.match(styles, /\.request-banner \.badge \{[^}]*min-width: 24px;[^}]*height: 24px;[^}]*padding: 0 6px;[^}]*border: 0;[^}]*background: var\(--warning\);[^}]*color: var\(--on-warning\);[^}]*font-size: 13px;[^}]*letter-spacing: 0;/);
  assert.doesNotMatch(styles, /\.request-banner \.tiny/);
  assert.match(chats, /<span className="request-banner-inner">\s*<strong>\{t\.chats\.requests\}<\/strong>\s*<span className="request-grow" \/>\s*<span className="badge signal">\s*\{unreadLabel\(requestCount\)\}\s*<\/span>\s*<span className="request-chevron" aria-hidden="true">\s*›\s*<\/span>\s*<\/span>/);
  assert.match(styles, /\.request-banner-inner \{[^}]*display: flex;[^}]*align-items: center;[^}]*gap: 10px;[^}]*min-height: 24px;/);
  assert.match(styles, /\.request-banner \.request-chevron \{[^}]*flex: none;[^}]*color: var\(--text-muted\);[^}]*font-size: 20px;/);
  assert.ok(!chats.includes("t.chats.review"));
  const avatar = styles.match(/^\.avatar \{[^}]*\}/m);
  assert.ok(avatar);
  assert.match(avatar![0], /width: 48px;/);
  assert.match(avatar![0], /height: 48px;/);
  assert.doesNotMatch(avatar![0], /border:/);
  assert.match(
    chats,
    /<AvatarImage\s+id=\{conversation\.peerAvatarId\}\s+width=\{48\}\s+height=\{48\}/,
  );
  assert.match(styles, /\.new-chat \{[^}]*gap: 16px;/);
  assert.match(styles, /\.new-chat-cta-hint \{[^}]*min-height: 18px;/);
  assert.match(styles, /\.new-chat-cta-hint\[hidden\] \{[^}]*display: block;\s*visibility: hidden;/);
  assert.match(styles, /\.new-chat-recipient \{[^}]*display: flex;[^}]*gap: 12px;[^}]*min-height: 56px;/);
  assert.match(
    styles,
    /\.new-chat-scan \{[^}]*display: flex;[^}]*align-items: center;[^}]*gap: 8px;[^}]*width: 100%;[^}]*min-height: 80px;[^}]*margin: 8px 0 32px;[^}]*padding: 18px 14px 18px 10px;[^}]*border-radius: 14px;/,
  );
  assert.match(
    styles,
    /\.new-chat-scan-icon \{[^}]*width: 28px;[^}]*height: 28px;[^}]*color: var\(--accent-ink\);/,
  );
  assert.match(styles, /\.new-chat-scan-sub \{[^}]*color: var\(--text-muted\);/);
  assert.match(styles, /\.new-chat-scan-chevron \{[^}]*color: var\(--accent-ink\);/);
  assert.match(
    styles,
    /\.new-chat-share-card \{[^}]*display: flex;[^}]*flex-direction: column;[^}]*border: 0;[^}]*background: transparent;/,
  );
  assert.doesNotMatch(styles, /\.new-chat-share-block \.divider/);
  assert.match(
    styles,
    /\.new-chat-share-qr \{[^}]*width: 220px;[^}]*height: 220px;[^}]*background: transparent;/,
  );
  assert.match(styles, /\.new-chat-share-address \{[^}]*word-break: break-all;/);
  assert.match(
    styles,
    /\.new-chat-share-title \{[^}]*margin: 0;[^}]*font-size: 15px;[^}]*font-weight: 600;[^}]*line-height: 1\.4;[^}]*color: var\(--text\);/,
  );
  assert.match(styles, /\.new-chat input \{[^}]*background: var\(--input-bg\);/);
  assert.match(styles, /\.new-chat input:focus \{[^}]*box-shadow: none;/);
  assert.match(
    styles,
    /\.new-chat-address-field \{[^}]*display: flex;[^}]*align-items: center;[^}]*padding-right: 2px;[^}]*background: var\(--input-bg\);/,
  );
  assert.match(
    styles,
    /\.new-chat-address-field textarea \{[^}]*flex: 1 1 auto;[^}]*min-width: 0;[^}]*min-height: 0;[^}]*background: transparent;[^}]*overflow: hidden;[^}]*resize: none;[^}]*word-break: break-all;/,
  );
  assert.match(
    styles,
    /\.new-chat-address-field textarea:focus \{[^}]*box-shadow: none;/,
  );
  assert.match(
    styles,
    /\.new-chat \.new-chat-address-field \.new-chat-next \{[^}]*flex: 0 0 auto;[^}]*align-self: center;[^}]*width: auto;[^}]*height: 43px;[^}]*min-height: 43px;[^}]*padding: 0 12px;[^}]*font-size: 14px;[^}]*white-space: nowrap;/,
  );
  assert.match(styles, /\.new-chat-copy \{[^}]*width: 100%;[^}]*min-height: 44px;/);
  assert.match(styles, /\.new-chat-send \{\s*scroll-margin-bottom: 16px;/);
  assert.ok(!styles.includes(".new-chat-steps"));
  assert.ok(!styles.includes(".new-chat-step"));
});

test("New chat Step 1 lookup and Step 2 send keep their canonical and error semantics", () => {
  const goNextAt = newChat.indexOf("async function goNext()");
  const describeAt = newChat.indexOf("function describeLookup(");
  const goNextEnd = newChat.indexOf("async function start()", goNextAt);
  assert.ok(goNextAt > 0 && goNextEnd > goNextAt);
  const goNext = newChat.slice(goNextAt, goNextEnd);
  assert.match(goNext, /core\.directoryLookup\(\{ address: addr \}\)/);
  assert.match(goNext, /if \(!addr \|\| busy\)/);
  assert.match(goNext, /if \(!mounted\.current\) \{\s*return;/);
  assert.match(goNext, /if \(!lookup\.exists\) \{\s*setError\(t\.newChat\.notFound\);\s*setBusy\(null\);/);
  assert.match(goNext, /setResolvedAddress\(lookup\.address\);/);
  assert.match(goNext, /setStep\(2\);/);
  assert.match(goNext, /setBusy\("checking"\);/);
  const describe = newChat.slice(describeAt, goNextAt);
  assert.match(describe, /case "INVALID_INPUT":\s*return t\.newChat\.invalidAddress;/);
  assert.match(describe, /case "NETWORK":\s*return t\.newChat\.networkError;/);
  assert.match(describe, /default:\s*return t\.newChat\.checkFailed;/);

  const startAt = newChat.indexOf("async function start()");
  const stepsAt = newChat.indexOf("const canSendRequest");
  assert.ok(startAt > 0 && stepsAt > startAt);
  const start = newChat.slice(startAt, stepsAt);
  assert.doesNotMatch(start, /directoryLookup/);
  assert.match(start, /const to = resolvedAddress;/);
  assert.match(start, /setBusy\("sending"\);/);
  assert.match(start, /setError\(t\.newChat\.failed\);/);
  assert.match(start, /messageList\(\{ address: to, limit: 1 \}\)/);
  assert.match(start, /onOpenConversation\(to, "requested"\)/);

  const changeAt = newChat.indexOf("function changeAddress()");
  const changeEnd = newChat.indexOf("function describeLookup(", changeAt);
  const change = newChat.slice(changeAt, changeEnd);
  assert.match(change, /if \(busy\) \{\s*return;/);
  assert.match(change, /setStep\(1\);/);
  assert.match(change, /setResolvedAddress\(""\);/);
  assert.match(change, /setError\(""\);/);

  // Editing the address clears the error without blurring the field; busy
  // controls lock while the lookup runs; Enter is ignored during IME.
  assert.match(newChat, /disabled=\{busy !== null\}/);
  assert.match(
    newChat,
    /onChange=\{\(event\) => \{\s*setAddress\(\s*event\.target\.value\.replace\(\/\[\\r\\n\]\+\/g, ""\),\s*\);\s*setResolvedAddress\(""\);\s*setError\(""\);/,
  );
  assert.match(
    newChat,
    /event\.key === "Enter" &&\s*event\.keyCode !== 229 &&\s*!event\.nativeEvent\.isComposing\s*\)\s*\{\s*event\.preventDefault\(\);\s*void goNext\(\);/,
  );
  assert.match(
    newChat,
    /aria-describedby=\{\s*error\s*\? "keel-new-address-error"\s*: "keel-new-address-hint"\s*\}/,
  );
  assert.match(
    newChat,
    /aria-describedby=\{`keel-first-message-note\$\{\s*textState !== "normal"\s*\? " keel-first-message-limit"\s*: ""\s*\}\$\{error \? " keel-first-message-error" : ""\}`\}/,
  );
  // Back is step-aware: sending leaves the page directly; Step 2 returns to
  // Step 1 keeping drafts; Step 1 returns to Chats.
  assert.match(newChat, /if \(busy === "sending"\) \{\s*return onBack\(\);/);
  assert.match(
    newChat,
    /if \(step === 2\) \{\s*setStep\(1\);\s*setResolvedAddress\(""\);\s*setError\(""\);\s*return;/,
  );
  assert.match(newChat, /return onBack\(\);/);
});

test("Share your address opens its own Chats page and back returns to the list", () => {
  assert.match(appTabs, /openShareAddressPage/);
  assert.match(appTabs, /onShareAddress=\{\(\) => openShareAddress\(\)\}/);
  assert.match(
    appTabs,
    /function openShareAddress\(\) \{\s*setTabs\(\(current\) => openShareAddressPage\(current\)\);\s*\}/,
  );
  assert.match(
    appTabs,
    /if \(page\.kind === "shareAddress"\) \{\s*return \(\s*<ShareAddressScreen[\s\S]*?ownAddress=\{address\}[\s\S]*?onBack=\{\(\) => pop\(tab\)\}/,
  );
  assert.ok(!appTabs.includes("accountEntry"));
  assert.ok(!appTabs.includes("returnFromShare"));
  assert.ok(!settings.includes("accountEntry"));
  assert.ok(!settings.includes("accountFromShareRef"));
  assert.ok(!settings.includes("leaveAccount"));

  // The new page shows the centred identity card and round Scan / Copy / Save QR actions.
  assert.match(
    shareScreen,
    /data-native-action="back"[\s\S]*?<h1>\{t\.shareAddress\.title\}<\/h1>/,
  );
  assert.match(shareScreen, /<AddressQr value=\{ownAddress\} \/>/);
  assert.match(shareScreen, /share-address-card/);
  assert.match(shareScreen, /<AvatarImage/);
  assert.match(shareScreen, /className="share-address-actions"/);
  assert.match(shareScreen, /platform\.subscribeBackButton/);
  assert.match(shareScreen, /className="content share-address"/);
  assert.match(shareScreen, /t\.profile\.loading/);
  assert.match(shareScreen, /qrPngBase64\(ownAddress\)/);
  assert.match(shareScreen, /platform\.saveImageToGallery/);
  assert.match(styles, /\.share-address \{[^}]*display: flex;[^}]*justify-content: center;/);
  assert.match(styles, /\.share-address-card \{[^}]*border-radius: 16px;[^}]*background: var\(--surface\);/);
  assert.match(shareCard, /className="new-chat-share-card"/);

  // The Settings account page keeps its own Copy / Show QR.
  assert.match(account, /t\.account\.addressGroup/);
  assert.match(account, /t\.account\.qrTitle/);
  assert.ok(!newChat.includes("addressGroup"));
  // The New page stays mounted while the tab is hidden, preserving its draft.
  let state = openNewChatPage(initialTabsState());
  state = selectTab(state, "settings");
  assert.equal(topPage(state, "chats")?.kind, "new");
  assert.equal(pageHidesTabs(state), false);
  const back = selectTab(state, "chats");
  assert.deepEqual(back.stacks.chats, [{ kind: "new" }]);
  // Returning to Chats after New restores the Chats tab and its bar.
  const popped = popPage(openNewChatPage(initialTabsState()), "chats");
  assert.equal(popped.active, "chats");
  assert.equal(pageHidesTabs(popped), false);
  // Leaving New (popping the page) unmounts it, clearing unsent input state.
  assert.match(appTabs, /onBack=\{\(\) => pop\("chats"\)\}/);
  assert.match(
    newChat,
    /const \[address, setAddress\] = useState\(\(\) => \{\s*if \(prefillToken === undefined\) \{\s*return "";/,
  );
  assert.match(newChat, /const \[text, setText\] = useState\(""\)/);
});

test("Settings groups stay in fixed order with Help & legal direct entries", () => {
  assert.deepEqual(
    SETTINGS_SECTIONS.map((section) => section.id),
    ["membership", "general", "security", "help"],
  );
  const rowIds = (id: string) =>
    SETTINGS_SECTIONS.find((section) => section.id === id)!.entries.map(
      (entry) => entry.id,
    );
  assert.deepEqual(rowIds("membership"), ["membership"]);
  assert.deepEqual(rowIds("general"), [
    "appearance",
    "storage",
    "permissions",
  ]);
  assert.deepEqual(rowIds("security"), [
    "security",
    "autoDecrypt",
    "disappearing",
    "blocked",
  ]);
  assert.deepEqual(rowIds("help"), [
    "support",
    "reportAbuse",
    "communityReporting",
    "terms",
    "privacy",
    "about",
  ]);
  // Help entries open documents directly, including Terms and Privacy.
  const help = SETTINGS_SECTIONS.find((section) => section.id === "help")!;
  for (const [id, doc] of [
    ["communityReporting", "communityReporting"],
    ["terms", "terms"],
    ["privacy", "privacy"],
  ] as const) {
    const entry = help.entries.find((item) => item.id === id)!;
    assert.equal(entry.kind, "document");
    if (entry.kind === "document") {
      assert.equal(entry.doc, doc);
    }
  }
  // About page only holds Version, Licenses and What Keel is.
  const aboutAt = settings.indexOf('{page === "about" ? (');
  const aboutEnd = settings.indexOf('page === "account"', aboutAt);
  const about = settings.slice(aboutAt, aboutEnd);
  assert.match(about, /t\.settings\.aboutPage\.version/);
  assert.match(about, /openDoc\("licenses"\)/);
  assert.match(about, /openDoc\("productBoundary"\)/);
  assert.ok(!about.includes('"terms"'));
  assert.ok(!about.includes('"privacy"'));
  assert.match(settings, /case "about":\s*return t\.settings\.rows\.about;/);
  // Group headings rendered from registry; no extra group or controls.
  assert.match(settings, /SETTINGS_SECTIONS/);
  assert.ok(!settings.includes("collapse"));
  assert.ok(!settings.includes("search"));
  assert.ok(!settings.includes("language"));
});

test("Settings root values and the permission center stay narrow", () => {
  assert.match(settings, /membershipT\.memberUntil\(/);
  assert.match(settings, /membershipT\.endsInDays\(membershipDaysLeft\)/);
  assert.match(settings, /membershipT\.checkingValue/);
  assert.match(settings, /: t\.settings\.account\.free;/);
  assert.ok(!settings.includes("membershipT.fromPrice"));
  assert.match(
    settings,
    /entry\.value === "membership" && membershipActive \? " brass" : ""/,
  );
  // The root has no Notifications row/page; App permissions is the single
  // permission center and owns D31, system requests and settings handoffs.
  assert.ok(!settings.includes("page === \"notifications\""));
  assert.ok(!settings.includes("notificationsPage"));
  assert.ok(!settings.includes("requestNotificationPermission"));
  assert.match(settings, /buildPermissionCenterRows\(/);
  assert.match(settings, /pushPrompt\.setEnabled\(true\)/);
  assert.match(settings, /platform\.openAppSettings\("notifications"\)/);
  assert.match(settings, /platform\.openAppSettings\("app"\)/);
  assert.match(settings, /openSystemSettings\(decision\.target, row\.kind\)/);
  assert.ok(!settings.includes("renderNotificationPreference"));
  assert.ok(!settings.includes("previewHint"));
  assert.ok(!settings.includes("notificationSound"));
  // App permissions label matches page title and lives in General.
  assert.equal(STRINGS.en.settings.permissions, "App permissions");
  assert.equal(STRINGS["zh-Hans"].settings.permissions, "应用权限");
  assert.match(settings, /case "permissions":\s*return t\.settings\.permissions;/);
  const general = SETTINGS_SECTIONS.find((section) => section.id === "general")!;
  const permissionRow = general.entries.find((entry) => entry.id === "permissions")!;
  assert.equal(permissionRow.label(STRINGS.en), STRINGS.en.settings.permissions);
});

test("Settings rows keep readable type sizes", () => {
  assert.match(
    styles,
    /\.settings-row > span:first-child \{[^}]*font-size: 17px;[^}]*font-weight: 500;/,
  );
  assert.match(
    styles,
    /\.settings-value \{[^}]*color: var\(--settings-value\);[^}]*font-size: 15px;/,
  );
  assert.match(styles, /\.settings-group-head \{[^}]*font-size: 13px;/);
  assert.match(styles, /\.settings-chevron \{[^}]*font-size: 20px;/);
  assert.match(styles, /\.perm-chevron > svg \{[^}]*width: 20px;[^}]*height: 20px;/);
});

test("Settings rows keep roomy height and card spacing", () => {
  assert.match(styles, /\.settings-row \{[^}]*gap: 6px;[^}]*padding: 16px 16px;/);
  assert.match(styles, /\.settings-card \{[^}]*margin-bottom: 18px;/);
  assert.match(styles, /\.settings-account \{[^}]*padding: 16px;[^}]*margin-bottom: 18px;/);
  assert.match(styles, /\.settings-group-head \{[^}]*padding: 0 4px 10px;/);
  assert.match(styles, /\.account-page \{[^}]*gap: 18px;/);
});

test("the membership row is taller and carries a left VIP icon", () => {
  assert.match(
    styles,
    /\.settings-row\.membership-row \{[^}]*min-height: 72px;/,
  );
  assert.match(styles, /\.vip-icon \{[^}]*width: 28px;[^}]*height: 28px;/);
  assert.match(settings, /const isMembership = entry\.value === "membership";/);
  assert.match(
    settings,
    /isMembership \? " membership-row" : ""/,
  );
  assert.match(
    settings,
    /className="vip-icon" aria-hidden="true">\s*<VipIcon \/>/,
  );
  assert.match(source("../src/NavIcons.tsx"), /export function VipIcon\(\)/);
});

test("back handling follows dialog → subpage → root tab → exit order", () => {
  // App-level order: failed lock blocks everything, stacked pages consume via
  // their own onBack, non-chats root delegates to Settings, else exit prompt.
  const backHandler = appTabs.slice(
    appTabs.indexOf("platform.subscribeBackButton(() => {"),
    appTabs.indexOf("function push(tab: TabId"),
  );
  const lockAt = backHandler.indexOf("if (lockFailedRef.current)");
  const rootAt = backHandler.indexOf("if (!atTabRoot(current))");
  const activeAt = backHandler.indexOf('if (current.active !== "chats")');
  const exitAt = backHandler.indexOf("return promptExit();");
  assert.ok(lockAt >= 0 && rootAt > lockAt && activeAt > rootAt && exitAt > activeAt);
  // New chat subpage consumes back to Chats, then prompt at Chats root.
  assert.match(newChat, /onBackRef\.current\(\) !== false/);
  assert.match(appTabs, /function promptExitFor\(tab: TabId\)/);
  assert.match(settings, /return onBackAtRoot\(\);/);
  // No fake back arrow on roots; iOS gesture is not intercepted.
  assert.ok(!appTabs.includes("popstate"));
  assert.ok(!appTabs.includes("history.pushState"));
  assert.ok(!appTabs.includes("touchstart"));
});

test("layout vocabulary is localized and old tab vocabulary is gone", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.ok(t.tabs.chats.length > 0);
    assert.ok(t.tabs.settings.length > 0);
    assert.ok(t.chats.newChat.length > 0);
    assert.ok(t.chats.shareAddress.length > 0);
    assert.ok(t.newChat.title.length > 0);
    assert.ok(t.newChat.sendRequest.length > 0);
    assert.ok(t.newChat.requestNote.length > 0);
    assert.ok(t.chats.requests.length > 0);
    assert.ok(!Object.prototype.hasOwnProperty.call(t.tabs, "new"));
    assert.ok(!Object.prototype.hasOwnProperty.call(t.chats, "new"));
    assert.ok(!Object.prototype.hasOwnProperty.call(t.newChat, "start"));
  }
  const en = STRINGS.en;
  const zh = STRINGS["zh-Hans"];
  assert.equal(en.tabs.chats, "Chats");
  assert.equal(en.tabs.settings, "Settings");
  assert.equal(en.chats.newChat, "New chat");
  assert.equal(en.newChat.sendRequest, "Send request");
  assert.equal(en.chats.requests, "Message requests");
  assert.equal(
    en.newChat.addressPlaceholder,
    "“Paste to recognize” or enter address",
  );
  assert.equal(
    zh.newChat.addressPlaceholder,
    "「粘贴识别」或手动输入 Keel 地址",
  );
  assert.equal(en.newChat.next, "Next");
  assert.equal(zh.newChat.next, "下一步");
  assert.ok(!Object.prototype.hasOwnProperty.call(en.newChat, "paste"));
  assert.ok(!Object.prototype.hasOwnProperty.call(zh.newChat, "paste"));
  assert.ok(!Object.prototype.hasOwnProperty.call(en.newChat, "continueHint"));
  assert.ok(!Object.prototype.hasOwnProperty.call(zh.newChat, "continueHint"));
  assert.ok(!Object.prototype.hasOwnProperty.call(en.newChat, "lede"));
  assert.ok(!Object.prototype.hasOwnProperty.call(zh.newChat, "lede"));
  assert.equal(zh.tabs.chats, "聊天");
  assert.equal(zh.tabs.settings, "设置");
  assert.equal(zh.newChat.sendRequest, "发送请求");
  assert.equal(zh.chats.requests, "消息请求");
  assert.ok(!i18n.includes("Start chat"));
  assert.ok(!i18n.includes("New contact"));
  assert.match(en.chat.pendingNotice, /waiting for acceptance/);
  assert.match(zh.chat.pendingNotice, /等待对方接受/);
  assert.equal(en.newChat.sendRequest, "Send request");
  assert.equal(zh.newChat.sendRequest, "发送请求");
});

test("mnemonic confirm option buttons follow the button spec and touch target", () => {
  const option = styles.match(/(?:^|\n)\.confirm-row \.word \{([^}]*)\}/);
  assert.ok(option, "missing rule .confirm-row .word");
  const rule = option![1];
  assert.match(rule, /display: flex/);
  assert.match(rule, /align-items: center/);
  assert.match(rule, /justify-content: center/);
  assert.match(rule, /min-height: 44px/);
  assert.match(rule, /border: 0/);
  assert.match(rule, /border-radius: 11px/);
  assert.match(rule, /background: var\(--confirm-option-bg\)/);
  assert.match(rule, /font-size: 15px/);
  assert.match(
    styles,
    /\.confirm-row \.word\.selected \{[^}]*background: var\(--confirm-option-selected-bg\);[^}]*color: var\(--on-accent\)/,
  );
  assert.match(
    styles,
    /--confirm-option-bg: #F5F5F6;\s*--confirm-option-selected-bg: #54EFD1;/,
  );
  assert.match(
    styles,
    /--confirm-option-bg: var\(--surface\);\s*--confirm-option-selected-bg: #54EFD1;/,
  );
  assert.match(
    styles,
    /html\.keel-platform-android \.confirm-row \.word \{[^}]*min-height: 48px/,
  );
  const row = styles.match(/(?:^|\n)\.confirm-row \{([^}]*)\}/);
  assert.ok(row, "missing rule .confirm-row");
  assert.match(row![1], /gap: 12px/);
  const block = styles.match(/(?:^|\n)\.confirm-block \{([^}]*)\}/);
  assert.ok(block, "missing rule .confirm-block");
  assert.match(block![1], /margin-bottom: 12px/);
  const label = styles.match(/(?:^|\n)\.confirm-block \.tiny \{([^}]*)\}/);
  assert.ok(label, "missing rule .confirm-block .tiny");
  assert.match(label![1], /margin-bottom: 8px/);
  const actions = styles.match(/(?:^|\n)\.ob-actions \{([^}]*)\}/);
  assert.ok(actions, "missing rule .ob-actions");
  assert.doesNotMatch(actions![1], /border-top:/);
});

test("recovery phrase preview follows the style guide", () => {
  const rule = (selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = styles.match(
      new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`),
    );
    assert.ok(match, `missing rule ${selector}`);
    return match![1];
  };
  const title = rule(".ob-title");
  assert.match(title, /font-size: 28px/);
  assert.match(title, /font-weight: 700/);
  const lede = rule(".ob-lede");
  assert.match(lede, /font-size: 17px/);
  assert.match(lede, /color: var\(--text-muted\)/);

  const grid = rule(".word-grid");
  assert.match(grid, /grid-template-columns: repeat\(3, 1fr\)/);
  assert.match(grid, /gap: 8px/);
  const word = rule(".word");
  assert.match(word, /display: grid/);
  assert.match(word, /grid-auto-flow: column/);
  assert.match(word, /align-items: baseline/);
  assert.match(word, /align-content: center/);
  assert.match(word, /justify-content: center/);
  assert.match(word, /min-height: 42px/);
  assert.match(word, /border: 0/);
  assert.match(word, /border-radius: 12px/);
  assert.match(word, /font-size: 15px/);
  assert.match(word, /background: var\(--confirm-option-bg\)/);
  const index = rule(".word b");
  assert.match(index, /font-size: 11px/);
  assert.match(index, /font-weight: 600/);
  assert.match(index, /color: var\(--text-faint\)/);
  assert.match(
    styles,
    /@media \(max-width: 359px\) \{\s*\.word-grid \.word \{[^}]*font-size: 14\.5px/,
  );

  const back = rule(".ob-top .icon-btn");
  assert.match(back, /border: 0/);
  assert.match(back, /background: transparent/);
  const backSvg = rule(".ob-top .icon-btn svg");
  assert.match(backSvg, /width: 24px/);
  assert.match(backSvg, /height: 24px/);
  assert.match(styles, /\.icon-btn \{[^}]*width: 32px;[^}]*height: 32px/);
  assert.match(styles, /\.icon-btn::after \{[^}]*inset: -7px/);
  assert.match(
    styles,
    /html\.keel-platform-android \.icon-btn::after \{[^}]*inset: -9px/,
  );
  assert.doesNotMatch(styles, /\.ob-actions \.ghost/);
});
