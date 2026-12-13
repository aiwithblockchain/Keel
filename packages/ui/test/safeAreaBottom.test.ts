import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const keelPlatform = readFileSync(
  new URL(
    "../../../client/android/src-tauri/gen/android/app/src/main/java/com/huaxia/keel/KeelPlatform.kt",
    import.meta.url,
  ),
  "utf8",
);
const mainActivity = readFileSync(
  new URL(
    "../../../client/android/src-tauri/gen/android/app/src/main/java/com/huaxia/keel/MainActivity.kt",
    import.meta.url,
  ),
  "utf8",
);

/**
 * The Android shell is edge-to-edge and its WebView reports
 * env(safe-area-inset-bottom) = 0 for the system navigation bar, so the shell
 * publishes the real inset under --keel-nav-safe-bottom. The tab bar itself
 * must consume it: the shell-level `--keel-safe-bottom` hook already lifts
 * `.keel-app`, and feeding both would double the padding.
 */
function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = styles.match(new RegExp(`^${escaped} \\{[^}]*\\}`, "m"));
  assert.ok(match, `the ${selector} rule exists`);
  return match[0];
}

function functionSlice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

test("the tab bar itself consumes the Android navigation inset", () => {
  const tabbar = cssRule(".tabbar").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(
    tabbar,
    /padding: 6px 0 calc\(6px \+ var\(--keel-nav-safe-bottom, 0px\)\)/,
  );
  // The variable is Android-only; consuming env() here would double the
  // shell-level inset on iOS.
  assert.doesNotMatch(tabbar, /env\(safe-area-inset-/);
});

test("the chat composer consumes the Android navigation inset", () => {
  const composer = cssRule(".composer").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(
    composer,
    /padding: 10px 12px calc\(10px \+ var\(--keel-nav-safe-bottom, 0px\)\)/,
  );
  assert.doesNotMatch(composer, /env\(safe-area-inset-/);
});

test("the open keyboard owns the composer bottom, not the per-bar inset", () => {
  // With the IME up the shell ends at the keyboard and the IME covers the
  // navigation area; the bar inset must not stack under the composer.
  assert.match(
    styles,
    /html\.keel-keyboard-open \.composer \{[^}]*padding-bottom: 10px;/,
  );
});

test("the floating hints keep clear of the gesture area", () => {
  for (const selector of [".ob-toast", ".tab-exit-hint"]) {
    const block = cssRule(selector);
    assert.match(
      block,
      /max\(env\(safe-area-inset-bottom\), var\(--keel-nav-safe-bottom, 0px\)\)/,
      `${selector} keeps both the iOS env() and the Android inset`,
    );
  }
});

test("the Android shell never feeds the shell-level hook", () => {
  // `.keel-app` still consumes --keel-safe-bottom; the shell writing that
  // name as well would lift the shell and the bar (double count).
  assert.match(
    styles,
    /padding-bottom: max\(env\(safe-area-inset-bottom\), var\(--keel-safe-bottom, 0px\)\)/,
  );
  assert.doesNotMatch(keelPlatform, /--keel-safe-bottom/);
  assert.match(keelPlatform, /--keel-nav-safe-bottom/);
});

test("the keyboard rules still drop the bar and its inset", () => {
  assert.match(
    styles,
    /html\.keel-keyboard-open \.keel-app \{[^}]*padding-bottom: 0;/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.tabbar \{[^}]*display: none;/,
  );
});

test("the shell takes the larger of the navigation and gesture insets", () => {
  const attach = functionSlice(keelPlatform, "fun attach(", "fun bindWebView(");
  assert.match(
    attach,
    /WindowInsetsCompat\.Type\.navigationBars\(\)\)\s*\.bottom/,
  );
  assert.match(attach, /WindowInsetsCompat\.Type\.mandatorySystemGestures\(\)/);
  assert.match(
    attach,
    /updateSafeBottom\(activity, maxOf\(navigation, gestures\)\)/,
  );
  // The native content padding stays IME-only; navigation is CSS's job.
  assert.match(attach, /updatePadding\(bottom = imeBottom\)/);
  assert.doesNotMatch(attach, /updatePadding\(bottom = (maxOf|navigation)/);
});

test("the inset is converted to CSS pixels with the display density", () => {
  const update = functionSlice(
    keelPlatform,
    "private fun updateSafeBottom(",
    "private fun applySafeBottom(",
  );
  assert.match(update, /displayMetrics\.density/);
  assert.match(update, /safeBottomCssPx = cssPx/);
  assert.match(update, /applySafeBottom\(\)/);
});

test("injection covers the current document and every future load", () => {
  const apply = functionSlice(
    keelPlatform,
    "private fun applySafeBottom(",
    "private fun safeBottomScriptSource(",
  );
  assert.match(
    apply,
    /WebViewFeature\.isFeatureSupported\(WebViewFeature\.DOCUMENT_START_SCRIPT\)/,
  );
  assert.match(
    apply,
    /WebViewCompat\.addDocumentStartJavaScript\(view, script, setOf\("\*"\)\)/,
  );
  assert.match(apply, /evaluateJavascript\(script, null\)/);

  const script = functionSlice(
    keelPlatform,
    "private fun safeBottomScriptSource(",
    "@JvmStatic",
  );
  assert.match(script, /document\.documentElement\.style\.setProperty/);
  assert.match(script, /SAFE_BOTTOM_VAR/);
  assert.match(script, /DOMContentLoaded/);
});

test("a recreated Activity re-binds the new WebView", () => {
  assert.match(mainActivity, /KeelPlatform\.bindWebView\(webView\)/);
  assert.match(
    keelPlatform,
    /fun bindWebView\(webView: WebView\) \{[^}]*webViewRef = WeakReference\(webView\)/,
  );
  const detach = functionSlice(keelPlatform, "fun detach(", "fun biometricStatus(");
  assert.match(detach, /webViewRef = null/);
});
