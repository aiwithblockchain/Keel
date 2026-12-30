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

const shareCard = source("../src/ShareAddressCard.tsx");
const shareScreen = source("../src/ShareAddressScreen.tsx");
const qrImage = source("../src/qrImage.ts");
const appTabs = source("../src/AppTabs.tsx");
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

test("ShareAddressCard shows the QR, address and copy feedback", () => {
  assert.match(shareCard, /export function ShareAddressCard\(/);
  assert.match(shareCard, /className="new-chat-share-card"/);
  assert.match(shareCard, /<AddressQr value=\{address\} \/>/);
  assert.match(shareCard, /className="new-chat-share-title">\{t\.newChat\.addressLabel\}<\/p>/);
  assert.match(shareCard, /displayAddress\(address\)/);
  assert.match(shareCard, /className="secondary new-chat-copy"/);
  assert.match(shareCard, /disabled=\{copyDisabled\}/);
  assert.match(shareCard, /copyAddressText\(address\)/);
  assert.match(shareCard, /t\.settings\.address\.copy/);
  assert.match(shareCard, /t\.settings\.address\.copied/);
  assert.match(shareCard, /t\.settings\.address\.copyFailed/);
  assert.match(shareCard, /copyNotice/);
  assert.match(
    shareCard,
    /role="status" aria-live="polite">\s*\{copyNotice\}\s*<\/p>/,
  );
  assert.match(shareCard, /setTimeout\(\(\) => setCopyNotice\(""\), 2400\)/);
});

test("ShareAddressScreen shows the identity card and round Scan / Copy / Save QR actions", () => {
  assert.match(shareScreen, /className="page share-address-page"/);
  assert.match(shareScreen, /className="chats-head"/);
  assert.match(shareScreen, /data-native-action="back"/);
  assert.match(shareScreen, /<BackIcon \/>/);
  assert.match(shareScreen, /<h1>\{t\.shareAddress\.title\}<\/h1>/);
  assert.match(shareScreen, /className="content share-address"/);
  assert.match(shareScreen, /className="share-address-card"/);
  assert.match(shareScreen, /\.profileGet\(\)/);
  assert.match(shareScreen, /effectiveAvatarId/);
  assert.match(shareScreen, /<AvatarImage/);
  assert.match(shareScreen, /className="share-address-avatar"/);
  assert.match(shareScreen, /peerTitle\(profile\?\.nickname, ownAddress\)/);
  assert.match(shareScreen, /className="share-address-address mono">\{ownAddress\}<\/p>/);
  assert.ok(!shareScreen.includes("displayAddress"));
  assert.ok(!shareScreen.includes("addressLabel"));
  assert.match(
    shareScreen,
    /className="qr-frame new-chat-share-qr share-address-qr"/,
  );
  assert.match(shareScreen, /<AddressQr value=\{ownAddress\} \/>/);
  assert.match(shareScreen, /t\.profile\.loading/);
  assert.match(shareScreen, /platform\.subscribeBackButton/);
  assert.match(
    shareScreen,
    /platform\.subscribeBackButton\(\(\) => \{\s*onBackRef\.current\(\);\s*return true;\s*\}\)/,
  );
  // Actions sit in the bottom bar with one equal round button each.
  assert.match(shareScreen, /className="share-address-actions"/);
  assert.match(shareScreen, /className="share-address-action"/);
  assert.match(shareScreen, /<ScanFrameIcon \/>/);
  assert.match(shareScreen, /<CopyIcon \/>/);
  assert.match(shareScreen, /<SaveImageIcon \/>/);
  assert.match(shareScreen, /t\.shareAddress\.scan/);
  assert.match(shareScreen, /t\.shareAddress\.copy/);
  assert.match(shareScreen, /t\.shareAddress\.save/);
  assert.ok(
    !/className="share-address-action"[\s\S]{0,240}?<span>/.test(shareScreen),
    "round actions keep only their icon; labels stay on aria-label",
  );
  assert.match(shareScreen, /aria-label=\{t\.shareAddress\.scan\}/);
  assert.match(shareScreen, /aria-label=\{t\.shareAddress\.copy\}/);
  assert.match(shareScreen, /aria-label=\{t\.shareAddress\.save\}/);
  // Scan entry is gated by the shared scan capability check.
  assert.match(shareScreen, /scanEntryAvailable\(platform, core\)/);
  assert.match(shareScreen, /onScanRequest\?\.\(\)/);
  // Copy and save share the status notice line.
  assert.match(shareScreen, /copyAddressText\(ownAddress\)/);
  assert.match(shareScreen, /t\.settings\.address\.copied/);
  assert.match(shareScreen, /t\.settings\.address\.copyFailed/);
  assert.match(shareScreen, /qrPngBase64\(ownAddress\)/);
  assert.match(shareScreen, /qrImageFileName\(ownAddress\)/);
  assert.match(shareScreen, /platform\.saveImageToGallery/);
  assert.match(shareScreen, /t\.shareAddress\.saved/);
  assert.match(shareScreen, /t\.shareAddress\.saveFailed/);
  assert.match(shareScreen, /role="status"\s*aria-live="polite"/);
  assert.match(shareScreen, /disabled=\{!ownAddress\}/);
  assert.match(shareScreen, /disabled=\{!ownAddress \|\| saving\}/);

  // CSS: centred white card and round tab-bar-position actions.
  assert.match(
    styles,
    /\.share-address \{[^}]*display: flex;[^}]*align-items: center;[^}]*justify-content: center;/,
  );
  assert.match(
    styles,
    /\.share-address-card \{[^}]*max-width: 340px;[^}]*padding: 20px 16px;[^}]*border-radius: 16px;[^}]*background: var\(--surface\);/,
  );
  const cardRule = styles.match(/\.share-address-card \{([^}]*)\}/);
  assert.ok(cardRule && !cardRule[1].includes("box-shadow"));
  assert.match(
    styles,
    /\.share-address-page \{[^}]*background: var\(--share-address-bg\);/,
  );
  assert.match(
    styles,
    /\.keel-app:has\(\.share-address-page\) \{[^}]*background: var\(--share-address-bg\);/,
  );
  assert.match(
    styles,
    /\.share-address-avatar \{[^}]*border: 1px solid var\(--line-strong\);/,
  );
  assert.match(styles, /--share-address-bg: #F7F9F8;/);
  assert.match(
    styles,
    /\.share-address-address \{[^}]*width: 220px;[^}]*max-width: 100%;[^}]*text-align: left;/,
  );
  assert.match(
    styles,
    /\.share-address-qr \{[^}]*width: 220px;[^}]*height: 220px;/,
  );
  assert.match(
    styles,
    /\.share-address-actions \{[^}]*flex: 0 0 auto;[^}]*display: flex;[^}]*background: transparent;/,
  );
  assert.ok(
    !/\.share-address-actions \{[^}]*border-top/.test(styles),
    "the bottom actions have no divider line",
  );
  assert.match(
    styles,
    /\.share-address-action \{[^}]*width: 56px;[^}]*height: 56px;[^}]*border-radius: 50%;[^}]*background: var\(--surface\);/,
  );
  const actionRule = styles.match(/\.share-address-action \{([^}]*)\}/);
  assert.ok(actionRule && !actionRule[1].includes("box-shadow"));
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

test("share address action copy exists in both locales", () => {
  const en = STRINGS.en.shareAddress;
  const zh = STRINGS["zh-Hans"].shareAddress;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.equal(en.title, "My QR code");
  assert.equal(zh.title, "我的二维码");
  assert.equal(en.scan, "Scan");
  assert.equal(en.copy, "Copy");
  assert.equal(en.save, "Save QR");
  assert.equal(en.saved, "Saved to Photos");
  assert.equal(en.saveFailed, "Couldn’t save the QR code.");
  assert.equal(zh.scan, "扫一扫");
  assert.equal(zh.copy, "复制");
  assert.equal(zh.save, "保存二维码");
  assert.equal(zh.saved, "已保存到相册");
  assert.equal(zh.saveFailed, "二维码保存失败");
});

test("Chats header share opens the new page and old account-entry plumbing is gone", () => {
  assert.match(
    appTabs,
    /function openShareAddress\(\) \{\s*setTabs\(\(current\) => openShareAddressPage\(current\)\);\s*\}/,
  );
  assert.match(appTabs, /onShareAddress=\{\(\) => openShareAddress\(\)\}/);
  assert.match(
    appTabs,
    /if \(page\.kind === "shareAddress"\) \{\s*return \(\s*<ShareAddressScreen[\s\S]*?core=\{core\}[\s\S]*?ownAddress=\{address\}[\s\S]*?onBack=\{\(\) => pop\(tab\)\}[\s\S]*?onScanRequest=\{onScanRequest\}/,
  );
  assert.ok(!appTabs.includes("accountEntry"));
  assert.ok(!appTabs.includes("accountToken"));
  assert.ok(!appTabs.includes("returnFromShare"));
  assert.ok(!appTabs.includes("onAccountShareBack"));
  assert.ok(!settings.includes("accountEntry"));
  assert.ok(!settings.includes("onAccountShareBack"));
  assert.ok(!settings.includes("accountFromShareRef"));
  assert.ok(!settings.includes("leaveAccount"));

  // New chat keeps the same card through the shared component.
  assert.match(
    newChat,
    /<ShareAddressCard[\s\S]{0,120}address=\{ownAddress\}[\s\S]{0,80}copyDisabled=\{busy !== null\}/,
  );
  assert.ok(!newChat.includes("copyOwnAddress"));
  assert.ok(!newChat.includes("copyNotice"));
});

test("a scan from the share page opens New chat and manual entry focuses its field", () => {
  // Scanned address while the Share page is on top routes to New chat; the
  // New page then consumes the scanned value into its address field.
  assert.match(
    appTabs,
    /if \(scannedAddress === null \|\| scannedAddress === undefined\) \{\s*return;\s*\}\s*if \(activePage\(tabsRef\.current\)\?\.kind !== "shareAddress"\) \{\s*return;\s*\}\s*setNewChatFocusOnMount\(false\);\s*setTabs\(\(current\) => openNewChatPage\(current\)\);/,
  );
  assert.match(
    appTabs,
    /lastAddressFocusRequest = useRef\(addressFocusRequest\)/,
  );
  assert.match(
    appTabs,
    /if \(activePage\(tabsRef\.current\)\?\.kind !== "shareAddress"\) \{\s*return;\s*\}\s*setNewChatFocusOnMount\(true\);\s*setTabs\(\(current\) => openNewChatPage\(current\)\);/,
  );
  assert.match(appTabs, /focusOnMount=\{newChatFocusOnMount\}/);
  assert.match(
    appTabs,
    /onFocusOnMountConsumed=\{\(\) => setNewChatFocusOnMount\(false\)\}/,
  );
  assert.match(newChat, /focusOnMount = false/);
  assert.match(newChat, /onFocusOnMountConsumed/);
  assert.match(
    newChat,
    /if \(!focusOnMount\) \{\s*return;\s*\}\s*addressRef\.current\?\.focus\(\);\s*onFocusOnMountConsumed\?\.\(\);/,
  );
});
