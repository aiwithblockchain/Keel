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
 * env(safe-area-inset-bottom) = 0 for the system navigation bar. Whoever
 * consumes the strip must not report it:
 *
 * - three-button navigation: the shell pads the content view by
 *   max(IME, navigation bar) and publishes `--keel-nav-inset = 0`;
 * - gesture navigation: the shell pads by the IME only and publishes the real
 *   strip (`--keel-nav-inset`), which the shared UI turns into
 *   `--keel-nav-safe-bottom` via the hidden-visual-viewport rule.
 *
 * `--keel-view-height` is the WebView height after that padding. The
 * document-start script writes a first-frame fallback from the published
 * values only; `--keel-safe-bottom` (which lifts `.keel-app`) is never fed by
 * the shell, so the tab bar's own inset cannot double-count.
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
      /max\(var\(--keel-env-bottom\), var\(--keel-nav-safe-bottom, 0px\)\)/,
      `${selector} keeps the bottom safe area and the Android inset`,
    );
  }
});

test("the bottom safe area is one variable the shell can neutralise", () => {
  // Every bottom site reads --keel-env-bottom, and :root is its only source
  // of env(safe-area-inset-bottom); the Android shell overwrites the variable
  // with 0px, which must reach every site through that single hop.
  const root = cssRule(":root");
  assert.match(root, /--keel-env-bottom: env\(safe-area-inset-bottom\);/);
  const rules = styles.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(
    (rules.match(/env\(safe-area-inset-bottom\)/g) ?? []).length,
    1,
    "the bottom env() appears only in the :root definition",
  );
  for (const selector of [".keel-app", ".ob-toast", ".tab-exit-hint"]) {
    assert.match(
      cssRule(selector),
      /var\(--keel-env-bottom/,
      `${selector} consumes --keel-env-bottom`,
    );
  }
});

test("the Android shell pins the bottom env fallback to zero", () => {
  // Android reports 0 for the bottom env() of a system bar; the shell writes
  // the constant 0px document-start so the CSS default never depends on the
  // navigation mode or on env() resolving.
  assert.match(
    keelPlatform,
    /private const val ENV_BOTTOM_VAR = "--keel-env-bottom"/,
  );
  const bind = functionSlice(
    keelPlatform,
    "fun bindWebView(",
    "private fun publishViewport(",
  );
  assert.match(
    bind,
    /WebViewCompat\.addDocumentStartJavaScript\(\s*webView,\s*envBottomScriptSource\(\),/,
  );
  assert.match(bind, /webView\.evaluateJavascript\(envBottomScriptSource\(\), null\)/);
  // Registered before any publishViewport() call, so the zero-size guard in
  // publishViewport can never keep the constant fallback out of a first frame.
  const registered = bind.search(/addDocumentStartJavaScript/);
  const firstPublish = bind.indexOf("publishViewport()");
  assert.ok(
    registered >= 0 && firstPublish > registered,
    "the env fallback is registered before the first publish",
  );
  const script = functionSlice(
    keelPlatform,
    "private fun envBottomScriptSource(",
    "@JvmStatic",
  );
  assert.match(script, /ENV_BOTTOM_VAR \+ "','0px'\)/);
  assert.match(script, /DOMContentLoaded/);
});

test("the Android shell never feeds the shell-level hook", () => {
  // `.keel-app` still consumes --keel-safe-bottom; the shell writing that
  // name as well would lift the shell and the bar (double count).
  assert.match(
    styles,
    /padding-bottom: max\(var\(--keel-env-bottom\), var\(--keel-safe-bottom, 0px\)\)/,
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

test("three-button navigation pads the shell and publishes zero", () => {
  const attach = functionSlice(keelPlatform, "fun attach(", "fun bindWebView(");
  // Both strips are read; equality counts as three-button (`gesture <= nav`),
  // because a gesture strip no larger than the bar means the bar is shown.
  assert.match(attach, /threeButton\s*=\s*gestureBottom\s*<=\s*navBottom/);
  // The bar is consumed by the shell: padding is max(IME, navigation bar),
  // never their sum (`Type.ime()` already contains the bar when it is up).
  assert.match(
    attach,
    /paddingBottom\s*=\s*if \(threeButton\)\s*maxOf\(imeBottom,\s*navBottom\)\s*else\s*imeBottom/,
  );
  assert.ok(
    !/imeBottom\s*\+\s*nav(Bottom|Padding)/.test(attach),
    "the two insets are never summed",
  );
  // The strip is already reserved by the shell, so the page is told 0; the
  // document-start fallback takes that same published value, so the first
  // frame cannot reserve the strip twice either.
  assert.match(
    attach,
    /navInsetPx\s*=\s*if \(threeButton\)\s*0\s*else\s*maxOf\(navBottom,\s*gestureBottom\)/,
  );
  const script = functionSlice(
    keelPlatform,
    "private fun viewportScriptSource(",
    "@JvmStatic",
  );
  assert.match(script, /SAFE_BOTTOM_VAR \+ "',nav\);"/);
});

test("gesture navigation pads by the IME only and publishes the real strip", () => {
  const attach = functionSlice(keelPlatform, "fun attach(", "fun bindWebView(");
  // The gesture strip is the larger band: gesture navigation reports a 24dp
  // bar inside a 32dp gesture area, and only that raw strip reaches the page.
  assert.match(
    attach,
    /navInsetPx\s*=\s*if \(threeButton\)\s*0\s*else\s*maxOf\(navBottom,\s*gestureBottom\)/,
  );
  // No shell padding for the bar; the raw strip goes to the page, whose hidden
  // visual viewport rule decides how much of it must still be reserved.
  assert.match(
    attach,
    /paddingBottom\s*=\s*if \(threeButton\)\s*maxOf\(imeBottom,\s*navBottom\)\s*else\s*imeBottom/,
  );
  assert.match(
    attach,
    /navInsetPx\s*=\s*if \(threeButton\)\s*0\s*else\s*maxOf\(navBottom,\s*gestureBottom\)/,
  );
});

test("an open keyboard keeps the shell padding at the IME alone", () => {
  const attach = functionSlice(keelPlatform, "fun attach(", "fun bindWebView(");
  // max(IME, bar): with the keyboard up the IME is the larger strip (its
  // bottom already contains the bar), so the shell never stacks the two.
  assert.match(
    attach,
    /paddingBottom\s*=\s*if \(threeButton\)\s*maxOf\(imeBottom,\s*navBottom\)\s*else\s*imeBottom/,
  );
  assert.ok(
    !/imeBottom\s*\+\s*nav(Bottom|Padding)/.test(attach),
    "an open keyboard never adds the bar on top",
  );
});

test("a navigation-mode flip resets the dedupe cache and republishes", () => {
  const attach = functionSlice(keelPlatform, "fun attach(", "fun bindWebView(");
  // Only a flip resets the cache: a stale 48 from the previous mode must not
  // survive, and the same callback then republishes both variables.
  assert.match(
    attach,
    /if \(threeButton != threeButtonNav\) \{[\s\S]{0,400}?navInsetCssPx = -1\s*\n\s*viewHeightCssPx = -1/,
  );
  assert.match(attach, /threeButtonNav = threeButton/);
  assert.ok(
    attach.indexOf("threeButton != threeButtonNav") <
      attach.indexOf("navInsetCssPx = -1"),
    "the reset runs only inside the flip guard",
  );
  // A dispatch without a flip still publishes; it just does not reset.
  assert.match(
    attach,
    /if \(!paddingChanged\) \{\s*publishViewport\(\)\s*\n\s*\}/,
  );
});

test("the published height is the padded WebView height and ships with the inset", () => {
  const publish = functionSlice(
    keelPlatform,
    "private fun publishViewport(",
    "private fun viewportScriptSource(",
  );
  // Three-button: the raw 880px window becomes an 832px padded WebView (48dp
  // bar), and that padded height is what the page measures against.
  assert.match(publish, /Math\.round\(view\.height \/ density\)/);
  assert.ok(
    !/window\.height|rootView\.height/i.test(publish),
    "the height comes from the padded WebView, not the raw window",
  );
  // Both variables travel in one script source, so one dispatch is one batch.
  const script = functionSlice(
    keelPlatform,
    "private fun viewportScriptSource(",
    "@JvmStatic",
  );
  assert.match(script, /NAV_INSET_VAR[\s\S]{0,200}?VIEW_HEIGHT_VAR/);
});

test("one publish carries the new height and the zero inset together", () => {
  const publish = functionSlice(
    keelPlatform,
    "private fun publishViewport(",
    "private fun viewportScriptSource(",
  );
  // Both numbers come from the same WebView snapshot, so an IME transition
  // cannot ship a new height with a stale inset (or the other way round).
  assert.match(publish, /val view = webViewRef\?\.get\(\) \?: return/);
  assert.equal(
    (publish.match(/Math\.round\(/g) ?? []).length,
    2,
    "one reading of each value per publish",
  );
  // One dispatch is one script; both variables are written by it.
  assert.equal(
    (publish.match(/evaluateJavascript\(/g) ?? []).length,
    1,
    "a single evaluateJavascript carries the batch",
  );
  const script = functionSlice(
    keelPlatform,
    "private fun viewportScriptSource(",
    "@JvmStatic",
  );
  assert.match(script, /NAV_INSET_VAR[\s\S]{0,200}?VIEW_HEIGHT_VAR/);
});

test("a keyboard-off mode flip ships 48 -> 0 and the new height in one batch", () => {
  const attach = functionSlice(keelPlatform, "fun attach(", "fun bindWebView(");
  // The flip (`!=` covers both directions) resets both caches before the one
  // publish, so the dedupe check cannot swallow the transition.
  const reset = attach.indexOf("navInsetCssPx = -1");
  assert.ok(reset >= 0, "the flip resets the inset cache");
  assert.ok(
    reset < attach.indexOf("publishViewport()", reset),
    "the reset runs before the single republish",
  );
  assert.match(attach, /threeButtonNav = threeButton/);
  // That republish still writes both variables in one script.
  const script = functionSlice(
    keelPlatform,
    "private fun viewportScriptSource(",
    "@JvmStatic",
  );
  assert.match(script, /NAV_INSET_VAR[\s\S]{0,200}?VIEW_HEIGHT_VAR/);
});

test("binding before layout never publishes a zero-sized viewport", () => {
  const publish = functionSlice(
    keelPlatform,
    "private fun publishViewport(",
    "private fun viewportScriptSource(",
  );
  // bindWebView publishes immediately; before layout the WebView is 0x0 and
  // that would ship a bogus view-height until the post/layout publish.
  assert.match(
    publish,
    /if \(view\.width == 0 \|\| view\.height == 0\) \{\s*return\s*\}/,
  );
});

test("binding resets the dedupe cache and publishes the fresh WebView", () => {
  const bind = functionSlice(
    keelPlatform,
    "fun bindWebView(",
    "private fun publishViewport(",
  );
  // The new WebView has received nothing yet, so the first publish must run
  // even when the geometry matches the old window.
  assert.match(bind, /navInsetCssPx = -1\s*\n\s*viewHeightCssPx = -1/);
  // Layout, attachment and the immediate call each publish once.
  assert.match(
    bind,
    /addOnLayoutChangeListener\s*\{[\s\S]*?publishViewport\(\)/,
  );
  assert.match(bind, /webView\.post\s*\{[\s\S]*?publishViewport\(\)/);
  assert.match(
    bind,
    /webView\.post \{ publishViewport\(\) \}\s*publishViewport\(\)/,
  );
  assert.equal((bind.match(/publishViewport\(\)/g) ?? []).length, 3);
});

test("the viewport publish converts to CSS pixels, dedupes and writes published values only", () => {
  const publish = functionSlice(
    keelPlatform,
    "private fun publishViewport(",
    "private fun viewportScriptSource(",
  );
  assert.match(publish, /displayMetrics\.density/);
  assert.match(publish, /Math\.round\(navInsetPx \/ density\)/);
  assert.match(publish, /Math\.round\(view\.height \/ density\)/);
  assert.match(
    publish,
    /if \(insetCssPx == navInsetCssPx && heightCssPx == viewHeightCssPx\) \{\s*return\s*\}/,
  );
  assert.match(
    publish,
    /navInsetCssPx = insetCssPx\s*\n\s*viewHeightCssPx = heightCssPx/,
  );
  // Live pushes carry only the two published values; the first-frame fallback
  // is the document-start script's alone.
  assert.ok(!publish.includes("SAFE_BOTTOM_VAR"));
  // Both copies come from the same source builder; `documentStart` is the
  // only difference.
  assert.match(publish, /documentStart = true/);
  assert.match(publish, /documentStart = false/);
});

test("the document-start script owns the first-frame fallback", () => {
  const publish = functionSlice(
    keelPlatform,
    "private fun publishViewport(",
    "private fun viewportScriptSource(",
  );
  assert.match(
    publish,
    /WebViewFeature\.isFeatureSupported\(WebViewFeature\.DOCUMENT_START_SCRIPT\)/,
  );
  assert.match(
    publish,
    /WebViewCompat\.addDocumentStartJavaScript\(view, documentStart, setOf\("\*"\)\)/,
  );
  assert.match(publish, /documentStartScript\?\.remove\(\)/);
  assert.match(publish, /evaluateJavascript\(/);

  const script = functionSlice(
    keelPlatform,
    "private fun viewportScriptSource(",
    "@JvmStatic",
  );
  assert.match(script, /document\.documentElement\.style\.setProperty/);
  assert.match(script, /DOMContentLoaded/);
  // Only the document-start copy writes the fallback, and it takes the same
  // published nav (0 in three-button mode, the real strip in gesture mode).
  assert.equal((script.match(/SAFE_BOTTOM_VAR/g) ?? []).length, 1);
  assert.match(script, /SAFE_BOTTOM_VAR \+ "',nav\);"/);
  assert.match(
    script,
    /if \(documentStart\) \{[\s\S]*?SAFE_BOTTOM_VAR[^}]*\} else \{\s*""\s*\}/,
  );
  // The runtime copy still writes the two published variables the shared UI
  // reads.
  assert.match(script, /NAV_INSET_VAR/);
  assert.match(script, /VIEW_HEIGHT_VAR/);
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
