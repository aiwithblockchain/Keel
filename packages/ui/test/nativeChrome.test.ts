import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const nativeChrome = source("../src/nativeChrome.ts");
const styles = source("../src/styles.css");
const chats = source("../src/ChatsScreen.tsx");
const settings = source("../src/SettingsScreen.tsx");
const onboarding = source("../src/Onboarding.tsx");
const reportSheet = source("../src/ReportSheet.tsx");
const messageLinkSheet = source("../src/MessageLinkSheet.tsx");
const avatarPicker = source("../src/AvatarPicker.tsx");
const newChat = source("../src/NewChatScreen.tsx");
const requests = source("../src/RequestsScreen.tsx");
const chatScreen = source("../src/ChatScreen.tsx");
const keelApp = source("../src/KeelApp.tsx");
const bridge = source(
  "../../../client/ios/src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm",
);
const bridgeHeader = source(
  "../../../client/ios/src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.h",
);
const rustBridge = source("../../../client/ios/src-tauri/src/native_chrome.rs");
const rustLib = source("../../../client/ios/src-tauri/src/lib.rs");

test("native chrome bridge uses UIKit system bars without overriding the root style", () => {
  assert.match(bridgeHeader, /keel_native_chrome_install_bridge/);
  assert.match(bridge, /kKeelChromeHandlerName = @"keelNativeChrome"/);
  assert.match(bridge, /UINavigationBar \*/);
  assert.match(bridge, /UITabBar \*/);
  assert.match(bridge, /addScriptMessageHandler:gKeelChromeController/);
  assert.match(bridge, /systemImageNamed:/);
  // Only the bar views get an appearance override; the window/WebView theme
  // stays owned by ThemeBridge and the shared UI.
  assert.match(bridge, /gKeelNavBar\.overrideUserInterfaceStyle = style;/);
  assert.match(bridge, /gKeelTabBar\.overrideUserInterfaceStyle = style;/);
  assert.ok(!bridge.includes("window.overrideUserInterfaceStyle"));
  assert.ok(!bridge.includes("webView.overrideUserInterfaceStyle"));
  // No new Tauri command or event channel.
  assert.ok(!bridge.includes("invoke("));
  assert.ok(!bridge.includes("tauri"));
});

test("native chrome is installed on the same lifecycle hooks as the theme bridge", () => {
  assert.match(rustBridge, /keel_native_chrome_install_bridge/);
  assert.match(rustLib, /mod native_chrome;/);
  const installs = rustLib.match(/native_chrome::install\(\);/g) ?? [];
  assert.equal(installs.length, 4);
  const themes = rustLib.match(/theme::install\(\);/g) ?? [];
  assert.equal(installs.length, themes.length);
});

test("web chrome tags every native action button", () => {
  assert.match(chats, /className="icon-btn chats-share"[\s\S]*?data-native-action="share"/);
  assert.match(chats, /className="icon-btn chats-lock"[\s\S]*?data-native-action="lock"/);
  assert.match(chats, /className="header-cta"[\s\S]*?data-native-action="newChat"/);
  assert.match(settings, /data-native-action="back"/);
  assert.match(newChat, /data-native-action="back"/);
  assert.match(requests, /data-native-action="back"/);
  assert.match(chatScreen, /data-native-action="back"[\s\S]*?setContactOpen\(false\)/);
  assert.match(chatScreen, /data-native-action="back"[\s\S]*?onBack/);
  assert.match(chatScreen, /data-native-action="menu"/);
});

test("native chrome state source is imported and fail-safe", () => {
  assert.match(keelApp, /import "\.\/nativeChrome\.ts";/);
  assert.match(nativeChrome, /__keelNativeChromeAttach/);
  assert.match(nativeChrome, /__keelNativeChromeAction/);
  assert.match(nativeChrome, /messageHandlers\?\.keelNativeChrome/);
  // The attach call fails while the handler is absent so native retries and
  // the plain web chrome stays visible.
  assert.match(nativeChrome, /return false;/);
  // Fixed overlays (sheets, viewer, scanner, export) suppress native bars.
  for (const selector of [
    ".lock-block",
    ".scan-screen",
    ".export-screen",
    ".viewer",
    ".sheet-wrap",
    ".dialog-wrap",
  ]) {
    assert.ok(nativeChrome.includes(selector), selector);
  }
  assert.match(nativeChrome, /readSafeInsets/);
  assert.match(nativeChrome, /insets: \{/);
  assert.match(
    nativeChrome,
    /return \{ dark, accent, insets, nav, tabs, sheetClose: readSheetClose\(doc\) \};/,
  );
  // The sheet close button is drawn by UIKit's system close button; the web
  // marks its button with data-native-close and replays the click.
  assert.match(nativeChrome, /sheetClose: \{/);
  assert.match(nativeChrome, /\.sheet-wrap \[data-native-close\]/);
  assert.match(nativeChrome, /data\.id === "close"/);
  assert.match(nativeChrome, /closeButton\.click\(\);/);
  assert.match(settings, /data-native-close[\s\S]*?onClick=\{closeDoc\}/);
  assert.match(settings, /data-native-close[\s\S]*?onClick=\{closeExpiryDialog\}/);
  assert.match(settings, /data-native-close[\s\S]*?onClick=\{closeLink\}/);
  assert.match(onboarding, /data-native-close[\s\S]*?setDoc\(null\)/);
  assert.match(reportSheet, /data-native-close[\s\S]*?onClick=\{requestClose\}/);
  assert.match(messageLinkSheet, /data-native-close[\s\S]*?onClick=\{close\}/);
  assert.match(chatScreen, /data-native-close[\s\S]*?onClick=\{closeAttachMenu\}/);
  assert.match(chatScreen, /data-native-close[\s\S]*?onClick=\{closeHeaderMenu\}/);
  assert.match(avatarPicker, /data-native-close[\s\S]*?onClick=\{onClose\}/);
  assert.match(nativeChrome, /disabled: boolean;/);
  assert.match(bridge, /\[sheetClose objectForKey:@"disabled"\]/);
  assert.match(bridge, /UIButtonTypeClose/);
  assert.match(bridge, /glassButtonConfiguration/);
  assert.match(bridge, /@selector\(handleSheetClose:\)/);
  assert.match(bridge, /\[state objectForKey:@"sheetClose"\]/);
  assert.match(bridge, /keel-native-close-visible/);
  assert.match(
    styles,
    /html\.keel-native-close-visible \.sheet-wrap \[data-native-close\] \{[^}]*visibility: hidden;/,
  );
  // Chat headers ship the rendered peer avatar to the native bar; other
  // pages keep hasAvatar=false and the system centered title.
  assert.match(nativeChrome, /hasAvatar: boolean;/);
  assert.match(nativeChrome, /avatar: string;/);
  assert.match(nativeChrome, /header\.querySelector<HTMLElement>\("\.chat-avatar"\)/);
  assert.match(nativeChrome, /canvas\.toDataURL\("image\/png"\)/);
  assert.match(bridge, /@interface KeelNavTitleView : UIView/);
  assert.match(bridge, /gKeelNavItem\.titleView = gKeelNavTitleView;/);
  assert.match(bridge, /gKeelNavItem\.titleView = nil;/);
  assert.match(bridge, /KeelAvatarImageFromDataURL\(gKeelNavAvatarData\)/);
  assert.match(bridge, /\[nav objectForKey:@"hasAvatar"\]/);
  assert.match(bridge, /const CGFloat sideLane = 60\.0;/);
  // Native actions are whitelisted before replaying a web click.
  assert.match(nativeChrome, /const ACTION_IDS: readonly NativeActionId\[\] = \[/);
  for (const action of ["back", "share", "lock", "newChat", "menu", "close"]) {
    assert.ok(nativeChrome.includes(`"${action}"`), action);
  }
});

test("native chrome CSS only reacts to bridge-toggled classes", () => {
  assert.match(
    styles,
    /html\.keel-native-nav-visible \.keel-app:has\(\.app-tabs\) \{[^}]*padding-top: var\(--keel-native-safe-top, env\(safe-area-inset-top\)\);[^}]*padding-bottom: 0;/,
  );
  assert.match(
    styles,
    /html\.keel-native-nav-visible \.chats-head,\s*html\.keel-native-nav-visible \.settings-head,\s*html\.keel-native-nav-visible \.chat-head,\s*html\.keel-native-nav-visible \.export-head \{[^}]*display: none;/,
  );
  assert.match(
    styles,
    /html\.keel-native-tabs-visible \.tabbar \{[^}]*display: none;/,
  );
  assert.match(
    styles,
    /html\.keel-native-nav-visible \.keel-app:has\(\.app-tabs\) \.content \{[^}]*padding-top: calc\([\s\S]*?16px \+ var\(--keel-native-nav-h, 0px\) -[\s\S]*?var\(--keel-native-safe-top, env\(safe-area-inset-top\)\)[\s\S]*?padding-bottom: calc\([\s\S]*?24px \+ max\(var\(--keel-safe-bottom, 0px\), var\(--keel-native-tab-h, 0px\)\)/,
  );
  assert.match(
    styles,
    /html\.keel-native-nav-visible \.keel-app:has\(\.app-tabs\) \.chat:not\(\.content\) \{[^}]*padding-top: calc\([\s\S]*?var\(--keel-native-nav-h, 0px\) -[\s\S]*?var\(--keel-native-safe-top, env\(safe-area-inset-top\)\)/,
  );
  // Network banners sit below the native nav bar instead of under it.
  for (const banner of ["connection-banner", "network-notice"]) {
    assert.match(
      styles,
      new RegExp(
        `html\\.keel-native-nav-visible \\.keel-app:has\\(\\.app-tabs\\):has\\(> \\.${banner}\\)[\\s\\S]*?\\{[^}]*padding-top: var\\(--keel-native-nav-h, 0px\\);`,
      ),
      banner,
    );
    assert.match(
      styles,
      new RegExp(
        `html\\.keel-native-nav-visible[\\s\\S]*?\\:has\\(> \\.${banner}\\)[\\s\\S]*?\\.content \\{[^}]*padding-top: 16px;`,
      ),
      banner,
    );
    assert.match(
      styles,
      new RegExp(
        `html\\.keel-native-nav-visible[\\s\\S]*?\\:has\\(> \\.${banner}\\)[\\s\\S]*?\\.chat:not\\(\\.content\\) \\{[^}]*padding-top: 0;`,
      ),
      banner,
    );
  }
  // The bridge reports measured insets and keeps the nav bar below the
  // status-bar safe area.
  assert.match(bridge, /'--keel-native-safe-top'/);
  assert.match(bridge, /'--keel-native-nav-h'/);
  assert.match(bridge, /'--keel-native-tab-h'/);
  assert.match(bridge, /gKeelNavBar\.frame = CGRectMake\(0\.0, safe\.top, width, 44\.0\);/);
  assert.match(bridge, /gKeelWebSafeTop/);
  assert.match(bridge, /gKeelWebSafeBottom/);
  assert.match(bridge, /keel-native-nav-visible/);
  assert.match(bridge, /keel-native-tabs-visible/);
});

test("native nav paints a bar backdrop once the active web scroller is scrolled", () => {
  assert.match(nativeChrome, /scrolled: boolean;/);
  assert.match(nativeChrome, /barBackground: string;/);
  assert.match(nativeChrome, /barLine: string;/);
  assert.match(nativeChrome, /function readContentScrolled\(panel: HTMLElement\): boolean/);
  assert.match(nativeChrome, /content\.scrollTop > 0\.5/);
  assert.match(nativeChrome, /scrolled: panel !== null && readContentScrolled\(panel\)/);
  assert.match(nativeChrome, /readColorToken\(doc, "--bar-bg"\)/);
  assert.match(nativeChrome, /readColorToken\(doc, "--line"\)/);
  assert.match(bridge, /gKeelNavBackdrop/);
  assert.match(bridge, /gKeelNavBackdropLine/);
  assert.match(bridge, /\[nav objectForKey:@"scrolled"\]/);
  assert.match(bridge, /\[nav objectForKey:@"barBackground"\]/);
  assert.match(bridge, /\[nav objectForKey:@"barLine"\]/);
  assert.match(bridge, /gKeelNavBackdrop\.hidden = !showNavBackdrop;/);
});
