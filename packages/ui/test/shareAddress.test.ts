import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  activePage,
  initialTabsState,
  openChatPage,
  openShareAddressPage,
  pageHidesTabs,
  popPage,
  pushPage,
  selectTab,
} from "../src/backRouter.ts";
import { edgeSwipeRouteCovered } from "../src/edgeSwipeBack.ts";
import { STRINGS } from "../src/i18n.ts";
import { qrImageFileName, qrImageLayout } from "../src/qrImage.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const shareScreen = source("../src/ShareAddressScreen.tsx");
const qrImage = source("../src/qrImage.ts");
const appTabs = source("../src/AppTabs.tsx");
const chats = source("../src/ChatsScreen.tsx");
const settings = source("../src/SettingsScreen.tsx");
const newChat = source("../src/NewChatScreen.tsx");
const styles = source("../src/styles.css");
const platformContract = source("../../contracts/src/platform.ts");
const devAdapter = source("../src/devAdapter.ts");

const ADDRESS = `kl1${"q".repeat(63)}`;

test("share address is a full-screen Chats subpage with edge swipe back", () => {
  const state = openShareAddressPage(initialTabsState());
  assert.equal(state.active, "chats");
  assert.deepEqual(state.stacks.chats, [{ kind: "shareAddress" }]);
  assert.equal(pageHidesTabs(state), true);
  assert.equal(edgeSwipeRouteCovered(state, false), true);
  assert.equal(edgeSwipeRouteCovered(popPage(state, "chats"), false), false);

  // Older Chats pages are dropped so back always returns to the list.
  const fromChat = openShareAddressPage(openChatPage(initialTabsState(), "kl1peer"));
  assert.deepEqual(fromChat.stacks.chats, [{ kind: "shareAddress" }]);

  // A second open keeps the page instead of stacking twice.
  assert.equal(openShareAddressPage(fromChat), fromChat);

  // Opening from another tab activates Chats.
  const fromSettings = openShareAddressPage(selectTab(initialTabsState(), "settings"));
  assert.equal(fromSettings.active, "chats");
  assert.equal(activePage(fromSettings)?.kind, "shareAddress");

  // A share page pushed over another page is popped normally.
  const stacked = pushPage(state, "chats", { kind: "requests" });
  assert.equal(activePage(stacked)?.kind, "requests");
});

test("My info page shows the identity card and Copy address / Save QR actions", () => {
  assert.match(shareScreen, /className="page my-info-page"/);
  assert.match(shareScreen, /className="chats-head"/);
  assert.match(shareScreen, /data-native-action="back"/);
  assert.match(shareScreen, /<BackIcon \/>/);
  assert.match(shareScreen, /<h1>\{t\.shareAddress\.title\}<\/h1>/);
  assert.match(shareScreen, /className="content my-info"/);
  assert.match(shareScreen, /className="my-info-card"/);
  assert.match(shareScreen, /\.profileGet\(\)/);
  assert.match(shareScreen, /effectiveAvatarId/);
  assert.match(shareScreen, /<AvatarImage/);
  assert.match(shareScreen, /className="my-info-avatar"/);
  assert.match(shareScreen, /peerTitle\(profile\?\.nickname, ownAddress\)/);
  assert.match(
    shareScreen,
    /className="my-info-label">\{t\.shareAddress\.addressLabel\}<\/p>/,
  );
  assert.match(
    shareScreen,
    /className="my-info-address mono">\s*\{displayAddress\(ownAddress\)\}\s*<\/p>/,
  );
  assert.match(shareScreen, /className="qr-frame my-info-qr"/);
  assert.match(shareScreen, /<AddressQr value=\{ownAddress\} \/>/);
  assert.match(
    shareScreen,
    /className="my-info-lede">\{t\.shareAddress\.lede\}<\/p>/,
  );
  assert.match(shareScreen, /t\.profile\.loading/);
  assert.match(shareScreen, /platform\.subscribeBackButton/);
  assert.match(
    shareScreen,
    /platform\.subscribeBackButton\(\(\) => \{\s*onBackRef\.current\(\);\s*return true;\s*\}\)/,
  );
  assert.match(shareScreen, /className="my-info-actions"/);
  assert.match(
    shareScreen,
    /className="primary"[\s\S]{0,160}disabled=\{!ownAddress\}[\s\S]{0,100}onClick=\{\(\) => void copyAddress\(\)\}/,
  );
  assert.match(
    shareScreen,
    /className="secondary"[\s\S]{0,160}disabled=\{!ownAddress \|\| saving\}[\s\S]{0,100}onClick=\{\(\) => void saveQr\(\)\}/,
  );
  assert.match(shareScreen, /t\.shareAddress\.copyAddress/);
  assert.match(shareScreen, /t\.shareAddress\.save/);
  assert.match(shareScreen, /copyAddressText\(ownAddress\)/);
  assert.match(shareScreen, /t\.settings\.address\.copied/);
  assert.match(shareScreen, /t\.settings\.address\.copyFailed/);
  assert.match(shareScreen, /qrPngBase64\(ownAddress\)/);
  assert.match(shareScreen, /qrImageFileName\(ownAddress\)/);
  assert.match(shareScreen, /platform\.saveImageToGallery/);
  assert.match(shareScreen, /t\.shareAddress\.saved/);
  assert.match(shareScreen, /t\.shareAddress\.saveFailed/);
  assert.match(
    shareScreen,
    /className="hint my-info-status" role="status" aria-live="polite"/,
  );
  assert.match(shareScreen, /setTimeout\(\(\) => setNotice\(""\), 2400\)/);

  // Scan and the old round action bar are gone.
  assert.ok(!shareScreen.includes("share-address-action"));
  assert.ok(!shareScreen.includes("share-address-actions"));
  assert.ok(!shareScreen.includes("ScanFrameIcon"));
  assert.ok(!shareScreen.includes("onScanRequest"));
  assert.ok(!shareScreen.includes("scanEntryAvailable"));
  assert.ok(!shareScreen.includes("t.shareAddress.scan"));
  assert.ok(!shareScreen.includes("t.shareAddress.copy;"));

  // CSS: centred card, selectable address block and stacked full-width actions.
  assert.match(
    styles,
    /\.content\.my-info \{[^}]*display: flex;[^}]*flex-direction: column;[^}]*align-items: center;[^}]*gap: 16px;[^}]*padding: 16px 16px 32px;/,
  );
  assert.match(
    styles,
    /\.my-info-card \{[^}]*max-width: 340px;[^}]*padding: 20px 16px;[^}]*border: 1px solid var\(--line\);[^}]*border-radius: 16px;[^}]*background: var\(--surface\);/,
  );
  assert.match(
    styles,
    /\.my-info-page \{[^}]*background: var\(--share-address-bg\);/,
  );
  assert.match(
    styles,
    /\.keel-app:has\(\.my-info-page\) \{[^}]*background: var\(--share-address-bg\);/,
  );
  assert.match(styles, /--share-address-bg: #F7F9F8;/);
  assert.match(
    styles,
    /\.my-info-avatar \{[^}]*width: 56px;[^}]*height: 56px;[^}]*border: 1px solid var\(--line-strong\);[^}]*border-radius: 50%;/,
  );
  assert.match(
    styles,
    /\.my-info-address \{[^}]*width: 100%;[^}]*padding: 8px 10px;[^}]*background: var\(--input-bg\);[^}]*word-break: break-all;[^}]*user-select: text;/,
  );
  assert.match(
    styles,
    /\.my-info-qr \{[^}]*width: 220px;[^}]*height: 220px;[^}]*background: transparent;/,
  );
  assert.match(styles, /\.my-info-qr path \{[^}]*fill: var\(--text\);/);
  assert.match(
    styles,
    /\.my-info-actions \{[^}]*max-width: 340px;[^}]*flex-direction: column;[^}]*gap: 10px;/,
  );
  assert.match(
    styles,
    /\.my-info-actions > button \{[^}]*min-height: 48px;[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/,
  );
  assert.match(
    styles,
    /\.my-info-status \{[^}]*min-height: 18px;[^}]*text-align: center;[^}]*font-size: 13px;[^}]*color: var\(--text-body\);/,
  );
  assert.match(styles, /\.my-info-lede \{[^}]*max-width: 260px;/);
});

test("saved QR PNG layout is a square integer module grid with quiet zone", () => {
  const layout = qrImageLayout(ADDRESS);
  assert.ok(layout);
  const count = layout!.matrix.length;
  assert.equal(layout!.module, Math.floor(1024 / count));
  assert.equal(layout!.size, layout!.module * count);
  assert.equal(layout!.size % layout!.module, 0);
  // Quiet zone modules stay light so the saved PNG scans without padding.
  assert.equal(layout!.matrix[0][0], false);
  assert.equal(layout!.matrix[count - 1][count - 1], false);
  assert.match(qrImage, /#FFFFFF/);
  assert.match(qrImage, /#0B1220/);
  assert.match(qrImage, /fillRect\(/);
  assert.equal(qrImageFileName(ADDRESS), "keel-address-kl1qqqqqqqqq.png");
  assert.equal(qrImageFileName(""), "keel-address.png");
  // Node has no document: rendering fails closed instead of throwing.
  assert.equal(qrImageLayout(""), null);
});

test("PlatformAdapter declares the optional gallery save and dev downloads it", () => {
  assert.match(
    platformContract,
    /saveImageToGallery\?\(pngBase64: string, fileName: string\): Promise<boolean>;/,
  );
  assert.match(devAdapter, /async saveImageToGallery\(pngBase64, fileName\)/);
  assert.match(devAdapter, /URL\.createObjectURL/);
  assert.match(devAdapter, /link\.download = fileName/);
});

test("My info copy exists in both locales and old share keys are gone", () => {
  const en = STRINGS.en.shareAddress;
  const zh = STRINGS["zh-Hans"].shareAddress;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.equal(en.title, "My info");
  assert.equal(zh.title, "我的信息");
  assert.equal(en.addressLabel, "My Keel address");
  assert.equal(zh.addressLabel, "我的 Keel 地址");
  assert.equal(en.copyAddress, "Copy address");
  assert.equal(zh.copyAddress, "复制地址");
  assert.equal(
    en.lede,
    "Others can scan this QR code or copy your address to send you a message request.",
  );
  assert.equal(
    zh.lede,
    "让别人扫描二维码或复制你的地址，向你发送消息请求。",
  );
  assert.equal(en.save, "Save QR");
  assert.equal(en.saved, "Saved to Photos");
  assert.equal(en.saveFailed, "Couldn’t save the QR code.");
  assert.equal(zh.save, "保存二维码");
  assert.equal(zh.saved, "已保存到相册");
  assert.equal(zh.saveFailed, "二维码保存失败");
  assert.ok(!Object.prototype.hasOwnProperty.call(en, "scan"));
  assert.ok(!Object.prototype.hasOwnProperty.call(en, "copy"));
  assert.ok(!Object.prototype.hasOwnProperty.call(zh, "scan"));
  assert.ok(!Object.prototype.hasOwnProperty.call(zh, "copy"));
});

test("Chats + menu opens My info / Add someone and old account-entry plumbing is gone", () => {
  assert.match(
    appTabs,
    /function openShareAddress\(\) \{\s*setTabs\(\(current\) => openShareAddressPage\(current\)\);\s*\}/,
  );
  assert.match(
    appTabs,
    /function pushShareAddress\(\) \{\s*setTabs\(\(current\) => pushShareAddressPage\(current\)\);\s*\}/,
  );
  assert.match(appTabs, /onMyInfo=\{\(\) => openShareAddress\(\)\}/);
  assert.match(appTabs, /onViewMyInfo=\{\(\) => pushShareAddress\(\)\}/);
  assert.match(appTabs, /newChatMenuOpen=\{newChatMenuOpen\}/);
  assert.match(
    appTabs,
    /onOpenNewChatMenu=\{\(trigger\) => openNewChatMenu\(trigger\)\}/,
  );
  assert.match(appTabs, /function openNewChatMenu\(trigger\?: HTMLElement \| null\)/);
  assert.match(
    appTabs,
    /function chooseNewChatMenu\(target: "myinfo" \| "add"\)/,
  );
  assert.match(
    appTabs,
    /if \(target === "myinfo"\) \{\s*openShareAddress\(\);\s*\} else \{\s*openNewChat\(\);\s*\}/,
  );
  assert.match(appTabs, /useDialogFocus\(/);
  assert.match(appTabs, /useMenuKeyboard\(/);
  assert.match(
    appTabs,
    /useDialogFocus\([\s\S]*?'\[role="menuitem"\]:not\(\[disabled\]\)'[\s\S]*?\);/,
  );
  assert.match(
    appTabs,
    /className="sheet-wrap"[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?aria-labelledby="chats-new-menu-title"[\s\S]*?id="chats-new-menu"/,
  );
  assert.match(appTabs, /className="sheet sheet-dock new-chat-menu"/);
  assert.match(
    appTabs,
    /className="dock-group new-chat-menu-list"[\s\S]{0,120}role="menu"[\s\S]{0,120}aria-labelledby="chats-new-menu-title"/,
  );
  assert.equal((appTabs.match(/role="menuitem"\s*$/gm) ?? []).length, 2);
  assert.match(
    appTabs,
    /className="ghost"[\s\S]{0,120}data-native-close[\s\S]{0,120}aria-label=\{t\.close\}/,
  );
  assert.match(appTabs, /t\.chats\.myInfo/);
  assert.match(appTabs, /t\.chats\.myInfoDesc/);
  assert.match(appTabs, /t\.chats\.addSomeone/);
  assert.match(appTabs, /t\.chats\.addSomeoneDesc/);
  assert.match(
    appTabs,
    /if \(event\.target === event\.currentTarget\) \{\s*closeNewChatMenu\(\);/,
  );
  assert.match(appTabs, /if \(newChatMenuOpenRef\.current\) \{\s*closeNewChatMenu\(\);\s*return true;/);
  assert.match(appTabs, /modalOpen: rootModalOpen = false/);
  assert.match(appTabs, /const modalOpen = rootModalOpen \|\| newChatMenuOpen;/);
  assert.match(appTabs, /className="tabbar" inert=\{lockFailed \|\| modalOpen\}/);
  assert.match(appTabs, /className="tab-panels" inert=\{lockFailed \|\| modalOpen\}/);
  assert.match(
    chats,
    /newChatMenuOpen\?: boolean;[\s\S]*?onOpenNewChatMenu\?: \(trigger: HTMLElement \| null\) => void;/,
  );
  assert.match(chats, /aria-haspopup="dialog"/);
  assert.match(chats, /aria-controls="chats-new-menu"/);
  assert.match(chats, /aria-expanded=\{newChatMenuOpen\}/);
  assert.match(chats, /onClick=\{\(event\) => onOpenNewChatMenu\?\.\(event\.currentTarget\)\}/);
  assert.match(chats, /actionConversation !== null \|\|[\s\S]{0,80}newChatMenuOpen/);

  const sharePageAt = appTabs.indexOf('if (page.kind === "shareAddress")');
  const newPageAt = appTabs.indexOf('if (page.kind === "new")');
  assert.ok(sharePageAt > 0 && newPageAt > sharePageAt);
  const sharePage = appTabs.slice(sharePageAt, newPageAt);
  assert.match(
    sharePage,
    /<ShareAddressScreen[\s\S]*?ownAddress=\{address\}[\s\S]*?onBack=\{\(\) => pop\(tab\)\}/,
  );
  assert.ok(!sharePage.includes("onScanRequest"));
  assert.ok(!appTabs.includes("onShareAddress"));

  assert.ok(!appTabs.includes("accountEntry"));
  assert.ok(!appTabs.includes("accountToken"));
  assert.ok(!appTabs.includes("returnFromShare"));
  assert.ok(!appTabs.includes("onAccountShareBack"));
  assert.ok(!settings.includes("accountEntry"));
  assert.ok(!settings.includes("onAccountShareBack"));
  assert.ok(!settings.includes("accountFromShareRef"));
  assert.ok(!settings.includes("leaveAccount"));

  // Add someone no longer embeds the old own-address card.
  assert.ok(!newChat.includes("ShareAddressCard"));
  assert.ok(!newChat.includes("new-chat-share-block"));
  assert.ok(!newChat.includes("sharePrompt"));
  assert.ok(!newChat.includes("shareHint"));
  assert.ok(!newChat.includes("copyOwnAddress"));
  assert.ok(!newChat.includes("copyNotice"));
});

test("Add someone intercepts the user's own address before lookup", () => {
  const goNextAt = newChat.indexOf("async function goNext()");
  const goNextEnd = newChat.indexOf("async function start()", goNextAt);
  assert.ok(goNextAt > 0 && goNextEnd > goNextAt);
  const goNext = newChat.slice(goNextAt, goNextEnd);
  const ownCheckAt = goNext.indexOf("normalizePeerAddress(ownAddress)");
  const lookupAt = goNext.indexOf("core.directoryLookup");
  assert.ok(ownCheckAt > 0 && lookupAt > ownCheckAt);
  assert.match(goNext, /const own = ownAddress \? normalizePeerAddress\(ownAddress\) : "";/);
  assert.match(
    goNext,
    /if \(own && normalizePeerAddress\(addr\) === own\) \{\s*setSelfAddress\(true\);\s*return;\s*\}/,
  );
  assert.match(goNext, /setBusy\("checking"\);/);
  assert.match(newChat, /const \[selfAddress, setSelfAddress\] = useState\(false\)/);
  assert.match(
    newChat,
    /aria-describedby=\{\s*selfAddress\s*\?\s*"keel-new-address-self"\s*:\s*error\s*\?\s*"keel-new-address-error"\s*:\s*"keel-new-address-hint"\s*\}/,
  );
  assert.match(
    newChat,
    /className="new-chat-self"\s*role="alert"\s*id="keel-new-address-self"/,
  );
  assert.match(newChat, /className="new-chat-self-text">\s*\{t\.newChat\.ownAddress\}\s*<\/p>/);
  assert.match(
    newChat,
    /className="new-chat-self-action"[\s\S]{0,120}onClick=\{\(\) => onViewMyInfo\?\.\(\)\}[\s\S]{0,160}\{t\.newChat\.viewMyInfo\}/,
  );
  assert.match(newChat, /setError\(""\);\s*setSelfAddress\(false\);/);
  assert.match(newChat, /aria-invalid=\{error \? true : undefined\}/);
  // Step titles follow the current step.
  assert.match(
    newChat,
    /<h1>\s*\{step === 1 \? t\.newChat\.title : t\.newChat\.sendRequest\}\s*<\/h1>/,
  );
  assert.match(
    styles,
    /\.new-chat-self \{[^}]*flex-direction: column;[^}]*padding: 10px 12px;[^}]*border: 1px solid var\(--line\);[^}]*border-radius: 12px;[^}]*background: var\(--surface-2\);/,
  );
  assert.match(
    styles,
    /\.new-chat-self-action \{[^}]*min-height: 44px;[^}]*color: var\(--accent-ink\);[^}]*font-size: 15px;[^}]*font-weight: 600;/,
  );
});

test("share-page scan effects and focus-on-mount plumbing are retired", () => {
  assert.ok(
    !appTabs.includes('activePage(tabsRef.current)?.kind !== "shareAddress"'),
  );
  assert.ok(!appTabs.includes("newChatFocusOnMount"));
  assert.ok(!newChat.includes("focusOnMount"));
  assert.ok(!newChat.includes("onFocusOnMountConsumed"));
});
