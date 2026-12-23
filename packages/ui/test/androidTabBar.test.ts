import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const styles = source("../src/styles.css");
const appTabs = source("../src/AppTabs.tsx");
const keelApp = source("../src/KeelApp.tsx");

function blockAfter(sourceText: string, marker: string): string {
  const start = sourceText.indexOf(marker);
  assert.ok(start >= 0, `${marker} exists`);
  const open = sourceText.indexOf("{", start);
  assert.ok(open >= 0, `${marker} opens`);
  let depth = 0;
  for (let index = open; index < sourceText.length; index += 1) {
    if (sourceText[index] === "{") {
      depth += 1;
    } else if (sourceText[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return sourceText.slice(open + 1, index);
      }
    }
  }
  throw new Error(`${marker} is unterminated`);
}

function ruleBody(block: string, selector: string): string {
  const marker = `${selector} {`;
  const start = block.indexOf(marker);
  assert.ok(start >= 0, `${selector} rule exists in block`);
  const open = block.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < block.length; index += 1) {
    if (block[index] === "{") {
      depth += 1;
    } else if (block[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return block.slice(open + 1, index);
      }
    }
  }
  throw new Error(`${selector} is unterminated`);
}

function declarations(body: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of body.replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) {
      continue;
    }
    result[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
  }
  return result;
}

const androidMedia = blockAfter(styles, "@media (max-width: 899.98px) {");
const androidBar = ruleBody(androidMedia, "html.keel-platform-android .tabbar");
const androidList = ruleBody(androidMedia, "html.keel-platform-android .tablist");
const androidTab = ruleBody(androidMedia, "html.keel-platform-android .tab");
const androidSelected = ruleBody(
  androidMedia,
  'html.keel-platform-android .tab[aria-selected="true"]',
);
const androidLabel = ruleBody(
  androidMedia,
  "html.keel-platform-android .tab-label",
);
const androidBadge = ruleBody(
  androidMedia,
  "html.keel-platform-android .badge.tab-badge",
);

test("Android floating tabs stay isolated from iOS native and desktop sidebar", () => {
  // Only the Android platform class gets the capsule, and only below 900px;
  // desktop keeps its 220px sidebar at the same breakpoint AppTabs reads.
  assert.match(
    styles,
    /@media \(max-width: 899\.98px\) \{\s*html\.keel-platform-android \.tabbar \{/,
  );
  assert.match(appTabs, /DESKTOP_TABS_QUERY = "\(min-width: 900px\)"/);
  const desktop = blockAfter(styles, "@media (min-width: 900px) {");
  assert.match(ruleBody(desktop, ".tabbar"), /width: 220px/);
  assert.match(ruleBody(desktop, ".tab"), /flex-direction: row/);
  // iOS keeps hiding the web bar once the native UITabBar is visible.
  assert.match(
    styles,
    /html\.keel-native-tabs-visible \.tabbar \{[^}]*display: none;/,
  );
  // KeelApp only assigns the class on Android; iOS never matches the rules.
  assert.match(
    keelApp,
    /root\.classList\.toggle\("keel-platform-android", platform\.kind === "android"\)/,
  );
  // DOM, click, aria-selected and tab semantics stay untouched.
  assert.match(appTabs, /className="tabbar"/);
  assert.match(appTabs, /className="tablist" role="tablist"/);
  assert.match(appTabs, /aria-selected=\{tabs\.active === tab\}/);
  assert.match(appTabs, /onClick=\{\(\) => openTab\(tab\)\}/);
});

test("Android tablist is a centered frosted capsule with equal 48dp tabs", () => {
  const bar = declarations(androidBar);
  assert.equal(bar.background, "transparent");
  assert.equal(bar["border-top"], "0");
  assert.equal(bar["min-height"], "0");
  assert.equal(bar.padding, "8px 16px 10px");
  assert.equal(bar["justify-content"], "center");

  const list = declarations(androidList);
  assert.equal(list.flex, "0 1 280px");
  assert.equal(list.width, "min(280px, 100%)");
  assert.equal(list["max-width"], "100%");
  assert.equal(list["min-width"], "0");
  assert.equal(list.margin, "0 auto");
  assert.equal(list.padding, "4px");
  assert.equal(list.gap, "2px");
  assert.equal(list.border, "1px solid var(--tabbar-glass-border)");
  assert.equal(list["border-radius"], "999px");
  assert.equal(list.background, "var(--tabbar-glass-bg)");
  assert.equal(list["-webkit-backdrop-filter"], "blur(20px) saturate(1.5)");
  assert.equal(list["backdrop-filter"], "blur(20px) saturate(1.5)");
  assert.equal(list["box-shadow"], "0 8px 24px var(--shadow)");

  const tab = declarations(androidTab);
  assert.equal(tab.flex, "1 1 0");
  assert.equal(tab["min-width"], "0");
  assert.equal(tab["min-height"], "48px");
  assert.equal(tab.padding, "4px 8px");
  assert.equal(tab.gap, "2px");
  assert.equal(tab["border-radius"], "999px");
  assert.equal(tab.background, "transparent");

  const selected = declarations(androidSelected);
  assert.equal(selected.background, "var(--tabbar-selected-bg)");
  assert.equal(selected.color, "var(--accent-ink)");
  assert.equal(selected["font-weight"], "600");

  const label = declarations(androidLabel);
  assert.equal(label["max-width"], "100%");
  assert.equal(label["white-space"], "nowrap");
  assert.equal(label.overflow, "hidden");
  assert.equal(label["text-overflow"], "ellipsis");
});

test("Android tab badge sits compactly over the icon with a glass ring", () => {
  const badge = declarations(androidBadge);
  assert.equal(badge.top, "-6px");
  assert.equal(badge.right, "-10px");
  assert.equal(badge["min-width"], "16px");
  assert.equal(badge.height, "16px");
  assert.equal(badge.padding, "0 4px");
  assert.equal(badge["font-size"], "9px");
  assert.equal(badge["line-height"], "1");
  assert.equal(badge["white-space"], "nowrap");
  assert.equal(badge["box-shadow"], "0 0 0 2px var(--tabbar-glass-bg)");
  // Base badge keeps Signal/on-accent semantics and DOM stays icon-attached.
  assert.match(
    styles,
    /\.badge\.tab-badge \{[^}]*background: var\(--accent\);[^}]*color: var\(--on-accent\);/,
  );
  assert.match(
    appTabs,
    /className="tab-icon" aria-hidden="true">[\s\S]{0,260}tab-badge/,
  );
  assert.match(
    appTabs,
    /aria-label=\{\s*tab === "chats" && chatsUnread > 0/,
  );
});

test("floating tab theme tokens are defined in dark, light and media fallback", () => {
  const dark = declarations(blockAfter(styles, ":root {"));
  const light = declarations(blockAfter(styles, ':root[data-theme="light"] {'));
  const fallback = declarations(
    blockAfter(
      blockAfter(styles, "@media (prefers-color-scheme: light)"),
      ':root[data-appearance="on"]:not([data-theme]) {',
    ),
  );
  assert.equal(dark["--tabbar-glass-bg"], "rgba(19, 29, 44, 0.86)");
  assert.equal(dark["--tabbar-glass-border"], "rgba(233, 244, 242, 0.18)");
  assert.equal(dark["--tabbar-selected-bg"], "rgba(233, 244, 242, 0.16)");
  assert.equal(light["--tabbar-glass-bg"], "rgba(233, 241, 239, 0.92)");
  assert.equal(light["--tabbar-glass-border"], "rgba(11, 18, 32, 0.12)");
  assert.equal(light["--tabbar-selected-bg"], "rgba(255, 255, 255, 0.9)");
  for (const name of [
    "--tabbar-glass-bg",
    "--tabbar-glass-border",
    "--tabbar-selected-bg",
  ] as const) {
    assert.equal(fallback[name], light[name], `${name} fallback parity`);
  }
  assert.match(styles, /box-shadow: 0 8px 24px var\(--shadow\)/);
  assert.match(
    styles,
    /@media \(max-width: 899\.98px\) and \(prefers-reduced-motion: reduce\) \{\s*html\.keel-platform-android \.tab \{\s*transition: none;\s*\}\s*\}/,
  );
});

test("Android capsule clears the shell safe area and hides with the keyboard", () => {
  // The shell still owns the single effective bottom inset; the capsule adds
  // only its 10px float gap and never re-consumes env()/raw/safe variables.
  assert.match(
    styles,
    /\.keel-app \{[^}]*padding-bottom: var\(--keel-safe-bottom, 0px\);/,
  );
  for (const body of [androidBar, androidList, androidTab, androidSelected]) {
    assert.doesNotMatch(
      body,
      /env\(|--keel-(env|nav|safe)-/,
      "Android capsule must not add a second bottom inset",
    );
  }
  assert.match(androidBar, /padding: 8px 16px 10px;/);
  // Existing keyboard rule still removes the bar and its safe-area strip.
  assert.match(
    styles,
    /html\.keel-keyboard-open \.tabbar \{[^}]*display: none;/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.keel-app:has\(\.tab-panels \+ \.tabbar\)::after \{[^}]*content: none;/,
  );
  assert.doesNotMatch(androidBar, /display:/);
  // Android nav-bar inset still feeds the single effective variable through
  // the existing viewport path rather than being read directly by the bar.
  assert.match(
    styles,
    /--keel-safe-bottom:\s*max\(\s*var\(--keel-env-bottom\),\s*var\(--keel-nav-safe-bottom, 0px\)\s*\);/,
  );
});

test("narrow and landscape phones keep the capsule inside the viewport", () => {
  assert.equal(declarations(androidList).width, "min(280px, 100%)");
  assert.equal(declarations(androidList)["max-width"], "100%");
  assert.equal(declarations(androidTab)["min-width"], "0");
  // 320px phone: 320 - 16*2 padding = 288px available, min(280, 288) = 280,
  // leaving (280 - 8 padding - 2 gap) / 2 = 135px per tab (> 48px touch target).
  const width320 = Math.min(280, 320 - 16 * 2);
  assert.equal(width320, 280);
  assert.ok((width320 - 8 - 2) / 2 >= 48);
  // 280px split-screen: available 248 < 280 shrinks to 248 without overflow.
  const width280 = Math.min(280, 280 - 16 * 2);
  assert.equal(width280, 248);
  assert.ok((width280 - 8 - 2) / 2 >= 48);
  // The 900px+ desktop breakpoint still uses the fixed 220px sidebar width.
  assert.match(blockAfter(styles, "@media (min-width: 900px) {"), /\.tabbar \{[^}]*width: 220px/);
});