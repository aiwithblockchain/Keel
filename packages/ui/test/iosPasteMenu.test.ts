import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const newChat = source("../src/NewChatScreen.tsx");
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
    newChat,
    /if \(typeof platform\.presentPasteMenu !== "function"\) \{\s*addressTapPoint\.current = null;\s*return;/,
  );
  assert.match(newChat, /platform\.presentPasteMenu\?\.\(\{/);
  // The first tap focuses the field (keyboard) without a reliable click in
  // WKWebView, and the pointer/focus order is not fixed: both focus and click
  // schedule the same frame, and the tap point decides in that frame.
  assert.match(
    newChat,
    /onTouchStart=\{\(event\) => \{\s*const touch = event\.touches\[0\];\s*if \(touch\) \{\s*addressTapPoint\.current = \{\s*x: touch\.clientX,\s*y: touch\.clientY,\s*\};\s*\}\s*\}\}/,
  );
  assert.match(
    newChat,
    /onPointerDown=\{\(event\) => \{\s*addressTapPoint\.current = \{\s*x: event\.clientX,\s*y: event\.clientY,\s*\};\s*\}\}/,
  );
  assert.match(
    newChat,
    /onFocus=\{\(event\) => \{\s*presentIosPasteMenu\(event\.currentTarget\);\s*\}\}/,
  );
  assert.match(
    newChat,
    /onClick=\{\(event\) => \{\s*presentIosPasteMenu\(event\.currentTarget, \{\s*x: event\.clientX,\s*y: event\.clientY,\s*\}\);\s*\}\}/,
  );
  // The tap point resolves and the caret rect is captured on the next frame;
  // a programmatic focus has no tap point and skips. The frame must not wait
  // for document.activeElement: iOS WKWebView focuses a textarea later than
  // the first frame, and waiting would silently drop the menu.
  assert.match(newChat, /window\.requestAnimationFrame\(\(\) => \{/);
  assert.match(newChat, /const tap = addressTapPoint\.current;/);
  assert.match(newChat, /tap === null/);
  assert.match(newChat, /getBoundingClientRect\(\)/);
  assert.doesNotMatch(newChat, /document\.activeElement !== element/);
  // The menu anchors to the caret box (not the whole field) so it opens at
  // the cursor: a hidden mirror lays out the wrapped prefix and the marker
  // gives the caret's line/column, clamped to the field.
  assert.match(
    newChat,
    /function caretRectForField\(element: HTMLTextAreaElement\)/,
  );
  assert.match(newChat, /element\.selectionStart \?\? element\.value\.length/);
  assert.match(newChat, /wordBreak = style\.wordBreak \|\| "break-all"/);
  assert.match(newChat, /marker\.getBoundingClientRect\(\)/);
  assert.match(newChat, /const caret = caretRectForField\(element\);/);
  assert.match(
    newChat,
    /platform\.presentPasteMenu\?\.\(\{\s*x: caret\.x,\s*y: caret\.y,\s*width: caret\.width,\s*height: caret\.height,/,
  );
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

test("the native Paste action is localized in both app languages", () => {
  assert.match(enStrings, /"KEEL_PASTE_MENU_ACTION" = "Paste";/);
  assert.match(zhStrings, /"KEEL_PASTE_MENU_ACTION" = "粘贴";/);
});
