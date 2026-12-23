// Bridge between the shared web chrome and the iOS native chrome overlay.
//
// NativeChromeBridge.mm installs the WKWebView message handler
// `keelNativeChrome` and then calls `window.__keelNativeChromeAttach()`. From
// that point this module watches the web chrome DOM, derives the native
// navigation/tab bar state and posts it to the handler. Native renders the
// system bars and toggles `keel-native-nav-visible` / `keel-native-tabs-visible`
// (plus the measured `--keel-native-*` insets) only after it has applied a
// state, so a missing or broken bridge leaves the plain web chrome untouched.
//
// Native action callbacks arrive through `window.__keelNativeChromeAction`
// and replay the matching hidden web button click (or tab switch).

export type NativeActionId = "back" | "share" | "lock" | "newChat" | "menu";

const ACTION_IDS: readonly NativeActionId[] = [
  "back",
  "share",
  "lock",
  "newChat",
  "menu",
];

export interface NativeChromeButton {
  id: NativeActionId;
  disabled: boolean;
  label: string;
}

export interface NativeChromeState {
  dark: boolean;
  accent: string;
  insets: {
    top: number;
    bottom: number;
  };
  nav: {
    visible: boolean;
    title: string;
    subtitle: string;
    left: NativeChromeButton[];
    right: NativeChromeButton[];
  };
  tabs: {
    visible: boolean;
    active: "chats" | "settings";
    badge: string;
    chats: string;
    settings: string;
  };
}

interface NativeWebkitWindow extends Window {
  webkit?: {
    messageHandlers?: Record<
      string,
      { postMessage?: (body: unknown) => void }
    >;
  };
  __keelNativeChromeAttach?: () => boolean;
  __keelNativeChromeAction?: (payload: unknown) => void;
}

const HEADER_SELECTOR =
  ".chats-head, .settings-head, .chat-head, .export-head";
// Fixed web layers that own the whole screen; native bars must not paint on
// top of them (the underlying page chrome would also be out of view).
const OVERLAY_SELECTOR =
  ".lock-block, .scan-screen, .export-screen, .viewer, .sheet-wrap, .dialog-wrap";

function isNativeActionId(value: unknown): value is NativeActionId {
  return (
    typeof value === "string" &&
    (ACTION_IDS as readonly string[]).includes(value)
  );
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function activePanel(doc: Document): HTMLElement | null {
  const appTabs = doc.querySelector(".app-tabs");
  if (!appTabs) {
    return null;
  }
  for (const panel of appTabs.querySelectorAll<HTMLElement>(".tab-panel")) {
    if (!panel.hidden) {
      return panel;
    }
  }
  return null;
}

function hasBlockingOverlay(doc: Document): boolean {
  if (doc.documentElement.classList.contains("scanning")) {
    return true;
  }
  if (doc.querySelector(OVERLAY_SELECTOR) !== null) {
    return true;
  }
  const panels = doc.querySelector(".tab-panels");
  return panels !== null && panels.hasAttribute("inert");
}

function findHeader(panel: HTMLElement): HTMLElement | null {
  for (const header of panel.querySelectorAll<HTMLElement>(HEADER_SELECTOR)) {
    if (header.closest("[hidden], [inert]") !== null) {
      continue;
    }
    return header;
  }
  return null;
}

function collectButtons(header: HTMLElement): {
  left: NativeChromeButton[];
  right: NativeChromeButton[];
} {
  const left: NativeChromeButton[] = [];
  const right: NativeChromeButton[] = [];
  const reference =
    header.querySelector(".chat-title") ?? header.querySelector("h1");
  for (const button of header.querySelectorAll<HTMLElement>(
    "[data-native-action]",
  )) {
    if (button.closest("[hidden], [inert]") !== null) {
      continue;
    }
    const id = button.dataset.nativeAction;
    if (!isNativeActionId(id)) {
      continue;
    }
    const precedesReference =
      reference !== null &&
      (reference.compareDocumentPosition(button) &
        Node.DOCUMENT_POSITION_PRECEDING) !==
        0;
    const entry: NativeChromeButton = {
      id,
      disabled:
        button.hasAttribute("disabled") ||
        button.getAttribute("aria-disabled") === "true",
      label: normalizeText(button.getAttribute("aria-label")),
    };
    (precedesReference ? left : right).push(entry);
  }
  return { left, right };
}

function readAccent(doc: Document): string {
  try {
    const view = doc.defaultView;
    if (!view) {
      return "";
    }
    const value = view
      .getComputedStyle(doc.documentElement)
      .getPropertyValue("--accent-ink")
      .trim();
    return /^#[0-9a-fA-F]{6}$/.test(value) ? value : "";
  } catch {
    return "";
  }
}

function readSafeInsets(doc: Document): { top: number; bottom: number } {
  let top = 0;
  let bottom = 0;
  try {
    const view = doc.defaultView;
    if (view && doc.body) {
      const probe = doc.createElement("div");
      probe.style.cssText =
        "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;" +
        "padding-top:env(safe-area-inset-top);" +
        "padding-bottom:env(safe-area-inset-bottom);";
      doc.body.appendChild(probe);
      const style = view.getComputedStyle(probe);
      top = Number.parseFloat(style.paddingTop) || 0;
      bottom = Number.parseFloat(style.paddingBottom) || 0;
      probe.remove();
    }
    if (view) {
      // WKWebView resolves env(safe-area-inset-bottom) to 0 in this shell;
      // the native side injects the real home-indicator inset into the
      // stylesheet variable (see safe_area.rs).
      const injected = Number.parseFloat(
        view
          .getComputedStyle(doc.documentElement)
          .getPropertyValue("--keel-safe-bottom"),
      );
      if (Number.isFinite(injected) && injected > bottom) {
        bottom = injected;
      }
    }
  } catch {
    // Fall through with whatever was measured.
  }
  return {
    top: Math.max(0, Math.round(top)),
    bottom: Math.max(0, Math.round(bottom)),
  };
}

function tabLabel(tab: HTMLElement | null, fallback: string): string {
  const label = tab?.querySelector(".tab-label")?.textContent;
  return normalizeText(label) || fallback;
}

export function computeNativeChromeState(
  doc: Document,
): NativeChromeState {
  const dark = doc.documentElement.dataset.theme !== "light";
  const accent = readAccent(doc);
  const insets = readSafeInsets(doc);
  const blocked = hasBlockingOverlay(doc);
  const panel = blocked ? null : activePanel(doc);
  const header = panel ? findHeader(panel) : null;

  let nav: NativeChromeState["nav"] = {
    visible: false,
    title: "",
    subtitle: "",
    left: [],
    right: [],
  };
  if (header !== null) {
    const title = normalizeText(header.querySelector("h1")?.textContent);
    const subtitle = normalizeText(
      header.querySelector(".chat-title .sub, .chat-title .chat-address")
        ?.textContent,
    );
    const { left, right } = collectButtons(header);
    nav = { visible: true, title, subtitle, left, right };
  }

  const keyboardOpen = doc.documentElement.classList.contains(
    "keel-keyboard-open",
  );
  const tabbar = doc.querySelector<HTMLElement>(
    ".app-tabs > .tab-panels + .tabbar",
  );
  const chatsTab = tabbar?.querySelector<HTMLElement>("#tab-chats") ?? null;
  const settingsTab =
    tabbar?.querySelector<HTMLElement>("#tab-settings") ?? null;
  const activeTab = tabbar?.querySelector<HTMLElement>(
    '.tab[role="tab"][aria-selected="true"]',
  );
  const badge = normalizeText(
    tabbar?.querySelector<HTMLElement>("#tab-chats .tab-badge")?.textContent,
  );
  const tabs: NativeChromeState["tabs"] = {
    visible: tabbar !== null && !keyboardOpen && !blocked,
    active: activeTab?.id === "tab-settings" ? "settings" : "chats",
    badge: badge.slice(0, 8),
    chats: tabLabel(chatsTab, ""),
    settings: tabLabel(settingsTab, ""),
  };

  return { dark, accent, insets, nav, tabs };
}

let attached = false;
let lastSerialized = "";
let frameHandle = 0;
let observer: MutationObserver | null = null;

function postState(force: boolean): void {
  const doc = document;
  const win = window as NativeWebkitWindow;
  const handler = win.webkit?.messageHandlers?.keelNativeChrome;
  if (!handler || typeof handler.postMessage !== "function") {
    return;
  }
  const state = computeNativeChromeState(doc);
  const serialized = JSON.stringify(state);
  if (!force && serialized === lastSerialized) {
    return;
  }
  try {
    handler.postMessage(state);
    lastSerialized = serialized;
  } catch {
    // Best effort: native chrome stays hidden and the web chrome remains.
  }
}

function scheduleUpdate(): void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  if (frameHandle !== 0) {
    return;
  }
  const run = () => {
    frameHandle = 0;
    postState(false);
  };
  if (typeof window.requestAnimationFrame === "function") {
    frameHandle = window.requestAnimationFrame(run);
  } else {
    frameHandle = window.setTimeout(run, 16);
  }
}

function handleNativeAction(payload: unknown): void {
  if (
    typeof document === "undefined" ||
    payload === null ||
    typeof payload !== "object"
  ) {
    return;
  }
  const data = payload as { type?: unknown; id?: unknown; tab?: unknown };
  if (data.type === "tab") {
    if (data.tab !== "chats" && data.tab !== "settings") {
      return;
    }
    const button = document.getElementById(`tab-${data.tab}`);
    if (button instanceof HTMLElement) {
      button.click();
    }
    return;
  }
  if (data.type !== "action" || !isNativeActionId(data.id)) {
    return;
  }
  if (hasBlockingOverlay(document)) {
    return;
  }
  const panel = activePanel(document);
  const header = panel ? findHeader(panel) : null;
  if (header === null) {
    return;
  }
  for (const button of header.querySelectorAll<HTMLElement>(
    "[data-native-action]",
  )) {
    if (
      button.dataset.nativeAction === data.id &&
      button.closest("[hidden], [inert]") === null
    ) {
      button.click();
      return;
    }
  }
}

/**
 * Called by the native bridge (and at module init when the handler already
 * exists). Returns false while the native handler is not reachable so native
 * retries instead of leaving the web chrome hidden without a native bar.
 */
export function attachNativeChrome(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  const win = window as NativeWebkitWindow;
  const handler = win.webkit?.messageHandlers?.keelNativeChrome;
  if (!handler || typeof handler.postMessage !== "function") {
    return false;
  }
  if (!attached) {
    attached = true;
    if (typeof MutationObserver === "function") {
      observer = new MutationObserver(scheduleUpdate);
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "hidden",
          "inert",
          "disabled",
          "aria-selected",
          "aria-disabled",
          "aria-label",
          "class",
          "id",
          "data-theme",
        ],
      });
    }
  }
  // Force a fresh post on every attach call so native re-syncs after a
  // foreground/resume lifecycle hook.
  postState(true);
  return true;
}

const nativeWindow = (
  typeof window === "undefined" ? null : window
) as NativeWebkitWindow | null;
if (nativeWindow !== null) {
  nativeWindow.__keelNativeChromeAttach = attachNativeChrome;
  nativeWindow.__keelNativeChromeAction = handleNativeAction;
  attachNativeChrome();
}
