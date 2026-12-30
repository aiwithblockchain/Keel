import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const newChat = source("../src/NewChatScreen.tsx");
const onboarding = source("../src/Onboarding.tsx");
const pasteMenu = source("../src/pasteMenu.ts");
const bridge = source(
  "../../../client/ios/src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm",
);
const enStrings = source(
  "../../../client/ios/src-tauri/gen/apple/Sources/keel-ios/en.lproj/Localizable.strings",
);
const zhStrings = source(
  "../../../client/ios/src-tauri/gen/apple/Sources/keel-ios/zh-Hans.lproj/Localizable.strings",
);

test("tapping the New chat address field asks iOS for the system Paste menu", () => {
  assert.match(
    pasteMenu,
    /if \(typeof platform\.presentPasteMenu !== "function"\) \{\s*tapPoint\.current = null;\s*return;/,
  );
  assert.match(pasteMenu, /platform\.presentPasteMenu\?\.\(\{/);
  // The first tap focuses the field (keyboard) without a reliable click in
  // WKWebView, and the pointer/focus order is not fixed: both focus and click
  // schedule the same frame, and the tap point decides in that frame.
  assert.match(
    newChat,
    /onTouchStart=\{\(event\) => \{\s*const touch = event\.touches\[0\];\s*if \(touch\) \{\s*pasteMenu\.noteTap\(touch\.clientX, touch\.clientY\);\s*\}\s*\}\}/,
  );
  assert.match(
    newChat,
    /onPointerDown=\{\(event\) => \{\s*pasteMenu\.noteTap\(event\.clientX, event\.clientY\);\s*\}\}/,
  );
  assert.match(
    newChat,
    /onFocus=\{\(event\) => \{\s*pasteMenu\.present\(event\.currentTarget\);\s*\}\}/,
  );
  assert.match(
    newChat,
    /onClick=\{\(event\) => \{\s*pasteMenu\.present\(event\.currentTarget, \{\s*x: event\.clientX,\s*y: event\.clientY,\s*\}\);\s*\}\}/,
  );
  assert.match(newChat, /const pasteMenu = usePasteMenu\(\);/);
  // The tap point resolves and the caret rect is captured on the next frame;
  // a programmatic focus has no tap point and skips. The frame must not wait
  // for document.activeElement: iOS WKWebView focuses a textarea later than
  // the first frame, and waiting would silently drop the menu.
  assert.match(pasteMenu, /window\.requestAnimationFrame\(\(\) => \{/);
  assert.match(pasteMenu, /const tap = tapPoint\.current;/);
  assert.match(pasteMenu, /tap === null/);
  assert.match(pasteMenu, /getBoundingClientRect\(\)/);
  assert.doesNotMatch(pasteMenu, /document\.activeElement !== element/);
  // The menu anchors to the caret box (not the whole field) so it opens at
  // the cursor: a hidden mirror lays out the wrapped prefix and the marker
  // gives the caret's line/column, clamped to the field.
  assert.match(
    pasteMenu,
    /export function caretRectForField\(element: HTMLTextAreaElement\)/,
  );
  assert.match(pasteMenu, /element\.selectionStart \?\? element\.value\.length/);
  assert.match(pasteMenu, /wordBreak = style\.wordBreak \|\| "break-all"/);
  assert.match(pasteMenu, /marker\.getBoundingClientRect\(\)/);
  assert.match(pasteMenu, /const caret = caretRectForField\(element\);/);
  assert.match(
    pasteMenu,
    /platform\.presentPasteMenu\?\.\(\{\s*x: caret\.x,\s*y: caret\.y,\s*width: caret\.width,\s*height: caret\.height,/,
  );
  assert.match(pasteMenu, /window\.cancelAnimationFrame\(pasteMenuFrame\.current\)/);
});

test("tapping the import recovery phrase field opens the same paste card", () => {
  assert.match(onboarding, /const pasteMenu = usePasteMenu\(\);/);
  const fieldAt = onboarding.indexOf('id="keel-import-words"');
  const fieldEnd = onboarding.indexOf("/>", fieldAt);
  assert.ok(fieldAt > 0 && fieldEnd > fieldAt, "missing import phrase textarea");
  const field = onboarding.slice(fieldAt, fieldEnd);
  assert.match(field, /onTouchStart=\{\(event\) => \{\s*const touch = event\.touches\[0\];\s*if \(touch\) \{\s*pasteMenu\.noteTap\(touch\.clientX, touch\.clientY\);\s*\}\s*\}\}/);
  assert.match(
    field,
    /onPointerDown=\{\(event\) => \{\s*pasteMenu\.noteTap\(event\.clientX, event\.clientY\);\s*\}\}/,
  );
  assert.match(
    field,
    /onFocus=\{\(event\) => \{\s*pasteMenu\.present\(event\.currentTarget\);\s*\}\}/,
  );
  assert.match(
    field,
    /onClick=\{\(event\) => \{\s*pasteMenu\.present\(event\.currentTarget, \{\s*x: event\.clientX,\s*y: event\.clientY,\s*\}\);\s*\}\}/,
  );
  // Paste still flows through the controlled textarea's onChange, so the
  // existing word-count helper and error clearing keep working.
  assert.match(field, /onChange=\{\(event\) => \{\s*setImportText\(event\.target\.value\);/);
  // Programmatic focus after validation errors has no tap point; the shared
  // hook stays silent for it instead of popping the card.
  assert.match(onboarding, /function focusImportField\(\): void \{\s*importInputRef\.current\?\.focus\(\);\s*requestAnimationFrame\(\(\) => importInputRef\.current\?\.focus\(\)\);\s*\}/);
});

test("the iOS bridge presents a native edit menu whose Paste runs system paste", () => {
  assert.match(bridge, /kKeelPasteHandlerName = @"keelPasteMenu"/);
  assert.match(
    bridge,
    /addScriptMessageHandler:gKeelChromeController\s+name:kKeelPasteHandlerName/,
  );
  assert.match(
    bridge,
    /if \(\[message\.name isEqualToString:kKeelPasteHandlerName\]\)/,
  );
  assert.match(bridge, /UIEditMenuInteraction \*interaction/);
  assert.match(bridge, /presentEditMenuWithConfiguration:/);
  // The arrow pointing up places the menu directly below the caret.
  assert.match(
    bridge,
    /configuration\.preferredArrowDirection = UIEditMenuArrowDirectionUp;/,
  );
  assert.match(bridge, /sendAction:NSSelectorFromString\(@"paste:"\)/);
  assert.match(bridge, /systemImageNamed:@"doc\.on\.clipboard"/);
  assert.match(bridge, /UIPasteboard generalPasteboard\]\.hasStrings/);
  // The interaction is attached as soon as the bridge installs, and the
  // presentation runs on the next main-queue turn so it is not dismissed by
  // the first tap's focus/keyboard transition.
  assert.match(
    bridge,
    /attachToWebView:webView\];/,
  );
  assert.match(
    bridge,
    /dispatch_async\(dispatch_get_main_queue\(\), \^\{\s*KeelPresentPasteMenuOnMain\(targetWebView, anchor\);\s*\}\);/,
  );
  // A system paste menu must not read the pasteboard first and trigger the
  // iOS Allow Paste prompt on tap; the direct read is only the fallback.
  const presentAt = bridge.indexOf("static void KeelPresentPasteMenuOnMain");
  const presentEnd = bridge.indexOf("@interface KeelNavTitleView", presentAt);
  assert.ok(presentAt > 0 && presentEnd > presentAt);
  const presentBlock = bridge.slice(presentAt, presentEnd);
  assert.doesNotMatch(presentBlock, /generalPasteboard\]\.string/);
  assert.match(presentBlock, /generalPasteboard\]\.hasStrings/);
});

test("the paste guard binds a fresh target token and rejects ineligible fields", () => {
  // Every presentation gets a fresh token bound to the active field; the
  // guard and insert scripts accept only that same element.
  assert.match(bridge, /\+\+gKeelPasteTargetToken/);
  assert.match(bridge, /stringWithFormat:@"kpt-%llu"/);
  assert.match(bridge, /gKeelPasteTargetWebView = webView;/);
  assert.match(
    bridge,
    /KeelSendStandardPaste\(void\) \{[\s\S]*?if \(webView == nil \|\| gKeelPasteTargetToken == 0\)/,
  );

  // The shared eligibility predicate fails closed: wrong token/owner, a
  // non-editable element, disabled (including an ancestor disabled fieldset),
  // read-only, password, or the PasswordInput wrapper's revealed text field.
  const eligibilityAt = bridge.indexOf("static NSString *KeelPasteTargetEligibilityJS");
  const eligibilityEnd = bridge.indexOf(
    "static NSString *KeelPasteTargetBindJS",
    eligibilityAt,
  );
  assert.ok(eligibilityAt > 0 && eligibilityEnd > eligibilityAt);
  const eligibilityBlock = bridge.slice(eligibilityAt, eligibilityEnd);
  assert.match(
    eligibilityBlock,
    /Object\.prototype\.hasOwnProperty\.call\(e,'__keelPasteTarget'\)/,
  );
  assert.match(eligibilityBlock, /e\.__keelPasteTarget!==tok\)return false;/);
  assert.match(
    eligibilityBlock,
    /e\.tagName!=='INPUT'&&e\.tagName!=='TEXTAREA'\)return false;/,
  );
  assert.match(
    eligibilityBlock,
    /e\.matches\(':disabled'\)\|\|e\.readOnly\)return false;/,
  );
  assert.match(
    eligibilityBlock,
    /e\.type==='password'\|\|e\.closest\('\.password-input'\)\)return false;/,
  );

  // Binding only reports success after the token is actually stored, so a
  // non-extensible element (plain assignment/defineProperty failure) fails
  // closed instead of presenting a menu the guard will later reject.
  const bindAt = bridge.indexOf("static NSString *KeelPasteTargetBindJS");
  const bindEnd = bridge.indexOf(
    "static NSString *KeelPasteTargetGuardJS",
    bindAt,
  );
  assert.ok(bindAt > 0 && bindEnd > bindAt);
  const bindBlock = bridge.slice(bindAt, bindEnd);
  assert.match(bindBlock, /e\.matches\(':disabled'\)\|\|e\.readOnly\)return false;/);
  assert.match(
    bindBlock,
    /e\.type==='password'\|\|e\.closest\('\.password-input'\)\)return false;/,
  );
  assert.ok(
    bindBlock.includes(
      "Object.defineProperty(e,'__keelPasteTarget',{value:tok,",
    ),
  );
  assert.match(bindBlock, /writable:true,configurable:true\}\);\}catch\(_\)\{return false;\}/);
  assert.match(bindBlock, /return e\.__keelPasteTarget===tok;/);

  // The guard runs before sendAction or any pasteboard read; the insert
  // fallback reuses the same predicate and only runs after the pasteboard read.
  const sendAt = bridge.indexOf("static void KeelSendStandardPaste");
  const sendEnd = bridge.indexOf("API_AVAILABLE(ios(16.0))", sendAt);
  assert.ok(sendAt > 0 && sendEnd > sendAt);
  const sendBlock = bridge.slice(sendAt, sendEnd);
  const guardAt = sendBlock.indexOf("KeelPasteTargetGuardJS(tokenJSON)");
  const pasteActionAt = sendBlock.indexOf('sendAction:NSSelectorFromString(@"paste:")');
  const pasteboardAt = sendBlock.indexOf("generalPasteboard].string");
  const insertAt = sendBlock.indexOf("KeelPasteInsertJS(tokenJSON, textJSON)");
  assert.ok(
    guardAt > 0 &&
      guardAt < pasteActionAt &&
      pasteActionAt < pasteboardAt &&
      pasteboardAt < insertAt,
  );
  assert.match(sendBlock, /if \(handled\) \{\s*return;\s*\}/);
  const insertAtSource = bridge.indexOf("static NSString *KeelPasteInsertJS");
  const insertEnd = bridge.indexOf("static void KeelSendStandardPaste", insertAtSource);
  assert.ok(insertAtSource > 0 && insertEnd > insertAtSource);
  assert.match(
    bridge.slice(insertAtSource, insertEnd),
    /%@return document\.execCommand\('insertText',false,t\)/,
  );
  assert.match(
    bridge.slice(insertAtSource, insertEnd),
    /tokenJSON, textJSON, KeelPasteTargetEligibilityJS\(\)\]/,
  );
});

test("iOS 15 presents a controlled Paste button instead of the system paste: menu", () => {
  const legacyAt = bridge.indexOf("static void KeelPresentLegacyPasteMenu");
  const legacyEnd = bridge.indexOf("static id gKeelPasteMenuController", legacyAt);
  assert.ok(legacyAt > 0 && legacyEnd > legacyAt);
  const legacyBlock = bridge.slice(legacyAt, legacyEnd);
  // No system menu item carrying paste: can reach an unvalidated responder.
  assert.doesNotMatch(
    legacyBlock,
    /UIMenuController sharedMenuController|UIMenuItem|setTargetRect:inView:|setMenuVisible:/,
  );
  assert.doesNotMatch(legacyBlock, /NSSelectorFromString\(@"paste:"\)/);
  // The controlled action goes through the same guarded chain and never reads
  // the pasteboard directly.
  assert.match(legacyBlock, /KeelSendStandardPaste\(\);/);
  assert.match(legacyBlock, /KeelPasteMenuTitle\(\)/);
  assert.match(legacyBlock, /UIButton/);
  assert.doesNotMatch(legacyBlock, /generalPasteboard/);
  // A new presentation dismisses any previous overlay first; the overlay view
  // is transparent, modal for accessibility, and clamped to the safe viewport.
  const dismissFirst = legacyBlock.indexOf("KeelDismissLegacyPasteMenu();");
  const addOverlay = legacyBlock.indexOf("[webView addSubview:overlay];");
  assert.ok(dismissFirst > 0 && addOverlay > dismissFirst);
  assert.match(legacyBlock, /overlay\.accessibilityViewIsModal = YES;/);
  assert.match(legacyBlock, /overlay\.backgroundColor = \[UIColor clearColor\];/);
  assert.match(legacyBlock, /overlay\.opaque = NO;/);
  assert.match(bridge, /static __weak UIView \*gKeelLegacyPasteOverlay/);
  assert.match(legacyBlock, /webView\.safeAreaInsets/);
  assert.match(
    legacyBlock,
    /CGFloat maxWidth = MAX\(CGRectGetWidth\(viewport\) - margin \* 2\.0, 0\.0\);/,
  );
  assert.match(
    legacyBlock,
    /CGFloat height = MIN\(MAX\(ceil\(fitted\.height\), 44\.0\), maxHeight\);/,
  );

  // Chrome overlays sit above the WebView and pass touches through; nav bar
  // actions, tab switches and background/will-resign must dismiss the overlay
  // so it cannot outlive its page or intercept the next page's touches.
  const barAt = bridge.indexOf("- (void)handleBarAction:");
  const tabAt = bridge.indexOf("- (void)tabBar:");
  const keyboardAt = bridge.indexOf("- (void)keyboardWillShow:", tabAt);
  assert.ok(barAt > 0 && tabAt > barAt && keyboardAt > tabAt);
  assert.match(
    bridge.slice(barAt, tabAt),
    /^-\s*\(void\)handleBarAction:[\s\S]*KeelDismissLegacyPasteMenu\(\);/,
  );
  assert.match(
    bridge.slice(tabAt, keyboardAt),
    /^-\s*\(void\)tabBar:[\s\S]*KeelDismissLegacyPasteMenu\(\);/,
  );
  const backgroundAt = bridge.indexOf("- (void)appDidEnterBackground:");
  const resignAt = bridge.indexOf("- (void)appWillResignActive:", backgroundAt);
  const layoutAt = bridge.indexOf("- (void)chromeLayoutNeeded:", resignAt);
  assert.ok(backgroundAt > 0 && resignAt > backgroundAt && layoutAt > resignAt);
  assert.match(
    bridge.slice(backgroundAt, resignAt),
    /KeelDismissLegacyPasteMenu\(\);/,
  );
  assert.match(
    bridge.slice(resignAt, layoutAt),
    /KeelDismissLegacyPasteMenu\(\);/,
  );
  assert.match(
    bridge,
    /selector:@selector\(appWillResignActive:\)\s+name:UIApplicationWillResignActiveNotification/,
  );
});

test("the bound paste target dismisses the legacy overlay on focus or page changes", () => {
  // A keyboard Enter/Next or in-page route can move focus without touching
  // the native bar/tab or backgrounding the app: the bound field reports the
  // focus/visibility/pagehide change so native can drop the iOS 15 overlay.
  assert.match(bridge, /kKeelPasteDismissHandlerName = @"keelPasteDismiss"/);
  assert.match(
    bridge,
    /addScriptMessageHandler:gKeelChromeController\s+name:kKeelPasteDismissHandlerName/,
  );
  const dismissAt = bridge.indexOf(
    "if ([message.name isEqualToString:kKeelPasteDismissHandlerName])",
  );
  const pasteAt = bridge.indexOf(
    "if ([message.name isEqualToString:kKeelPasteHandlerName])",
    dismissAt,
  );
  assert.ok(dismissAt > 0 && pasteAt > dismissAt);
  assert.match(
    bridge.slice(dismissAt, pasteAt),
    /KeelDismissLegacyPasteMenu\(\);/,
  );

  const bindAt = bridge.indexOf("static NSString *KeelPasteTargetBindJS");
  const bindEnd = bridge.indexOf("static NSString *KeelPasteTargetGuardJS", bindAt);
  assert.ok(bindAt > 0 && bindEnd > bindAt);
  const bindBlock = bridge.slice(bindAt, bindEnd);
  assert.match(bindBlock, /e\.addEventListener\('focusout',onLeave,true\);/);
  assert.match(bindBlock, /document\.addEventListener\('focusin',onFocusIn,true\);/);
  assert.match(
    bindBlock,
    /document\.addEventListener\('visibilitychange',onVisibility,true\);/,
  );
  assert.match(bindBlock, /window\.addEventListener\('pagehide',onLeave,true\);/);
  assert.match(bindBlock, /handlers\.keelPasteDismiss\.postMessage\('focus'\)/);
  assert.match(bindBlock, /window\.__keelPasteDismissCleanup=cleanup;/);
  // The notification is wired only after the token lands on the element and
  // listeners are one-shot/cleaned up, so repeated presentations do not stack
  // listeners or stale dismiss callbacks.
  assert.ok(
    bindBlock.indexOf("if(e.__keelPasteTarget!==tok)return false;") <
      bindBlock.indexOf("e.addEventListener('focusout',onLeave,true);"),
  );
  assert.ok(
    bindBlock.indexOf("if(fired)return;fired=true;cleanup();") <
      bindBlock.indexOf("handlers.keelPasteDismiss.postMessage('focus')"),
  );
  assert.match(
    bindBlock,
    /window\.__keelPasteDismissCleanup===cleanup[\s\S]*?window\.__keelPasteDismissCleanup=null;/,
  );
});

test("the native Paste action is localized in both app languages", () => {
  assert.match(enStrings, /"KEEL_PASTE_MENU_ACTION" = "Paste";/);
  assert.match(zhStrings, /"KEEL_PASTE_MENU_ACTION" = "粘贴";/);
});
