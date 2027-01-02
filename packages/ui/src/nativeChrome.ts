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

import { markPointerModality } from "./focusModality.ts";

export type NativeActionId =
  | "back"
  | "share"
  | "lock"
  | "newChat"
  | "menu"
  | "close";

const ACTION_IDS: readonly NativeActionId[] = [
  "back",
  "share",
  "lock",
  "newChat",
  "menu",
  "close",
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
    /** Chat headers carry the peer avatar; other pages keep the centered title. */
    hasAvatar: boolean;
    /** PNG data URL of the rendered avatar, or "" while it is unavailable. */
    avatar: string;
    /** Active scroller has content under the bar, so native shows a backdrop. */
    scrolled: boolean;
    /** CSS --bar-bg hex for the scrolled bar backdrop. */
    barBackground: string;
    /** CSS --line hex (alpha in the low byte) for the backdrop hairline. */
    barLine: string;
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
  /** Sheet header close button drawn by UIKit (system close button). */
  sheetClose: {
    visible: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
    label: string;
    disabled: boolean;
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
  ".lock-block, .scan-screen, .export-screen, .viewer, .sheet-wrap, .dialog-wrap, " +
  ".detail-page";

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

// The native bar floats over the WebView, so UIKit cannot see the web scroll
// and keeps its transparent scroll-edge look. Report whether the active
// scroller has content under the bar so native can show its bar background.
function readContentScrolled(panel: HTMLElement): boolean {
  for (const content of panel.querySelectorAll<HTMLElement>(".content")) {
    if (content.closest("[hidden], [inert]") !== null) {
      continue;
    }
    if (content.scrollTop > 0.5) {
      return true;
    }
  }
  return false;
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

function readColorToken(doc: Document, name: string): string {
  try {
    const view = doc.defaultView;
    if (!view) {
      return "";
    }
    const value = view
      .getComputedStyle(doc.documentElement)
      .getPropertyValue(name)
      .trim();
    if (/^#[0-9a-fA-F]{6}$/.test(value)) {
      return value;
    }
    const match = value.match(
      /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/,
    );
    if (!match) {
      return "";
    }
    const channels: string[] = [];
    for (const part of [match[1], match[2], match[3]]) {
      const channel = Number(part);
      if (!Number.isFinite(channel) || channel < 0 || channel > 255) {
        return "";
      }
      channels.push(Math.round(channel).toString(16).padStart(2, "0"));
    }
    const alpha = match[4] === undefined ? 1 : Number(match[4]);
    if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
      return "";
    }
    const alphaHex =
      alpha >= 1 ? "" : Math.round(alpha * 255).toString(16).padStart(2, "0");
    return `#${channels.join("")}${alphaHex}`;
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

// Rendered once per avatar URL and shipped as a small PNG data URL so the
// native bar needs no access to the web asset bundle.
const avatarDataCache = new Map<string, string>();
const avatarWatch = new WeakSet<HTMLImageElement>();

function readAvatar(
  doc: Document,
  header: HTMLElement,
): { hasAvatar: boolean; avatar: string } {
  const host = header.querySelector<HTMLElement>(".chat-avatar");
  if (host === null) {
    return { hasAvatar: false, avatar: "" };
  }
  const img = host.querySelector<HTMLImageElement>("img");
  if (img === null) {
    return { hasAvatar: true, avatar: "" };
  }
  const src = img.currentSrc || img.src || "";
  if (!src) {
    return { hasAvatar: true, avatar: "" };
  }
  const cached = avatarDataCache.get(src);
  if (cached !== undefined) {
    return { hasAvatar: true, avatar: cached };
  }
  if (!img.complete || img.naturalWidth === 0) {
    if (!avatarWatch.has(img)) {
      avatarWatch.add(img);
      img.addEventListener("load", () => scheduleUpdate(), { once: true });
      img.addEventListener("error", () => scheduleUpdate(), { once: true });
    }
    return { hasAvatar: true, avatar: "" };
  }
  try {
    const size = 64;
    const canvas = doc.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (context === null) {
      return { hasAvatar: true, avatar: "" };
    }
    context.drawImage(img, 0, 0, size, size);
    const data = canvas.toDataURL("image/png");
    avatarDataCache.set(src, data);
    return { hasAvatar: true, avatar: data };
  } catch {
    return { hasAvatar: true, avatar: "" };
  }
}

function readSheetClose(doc: Document): NativeChromeState["sheetClose"] {
  const empty = {
    visible: false,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    label: "",
    disabled: false,
  };
  const button = doc.querySelector<HTMLElement>(
    ".sheet-wrap [data-native-close]",
  );
  if (button === null || button.closest("[hidden], [inert]") !== null) {
    return empty;
  }
  const rect = button.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return empty;
  }
  const label =
    normalizeText(button.getAttribute("aria-label")) ||
    normalizeText(button.textContent);
  return {
    visible: true,
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    label,
    disabled:
      button.hasAttribute("disabled") ||
      button.getAttribute("aria-disabled") === "true",
  };
}

export function computeNativeChromeState(
  doc: Document,
): NativeChromeState {
  const dark = doc.documentElement.dataset.theme !== "light";
  const accent = readColorToken(doc, "--accent-ink");
  const insets = readSafeInsets(doc);
  const blocked = hasBlockingOverlay(doc);
  const panel = blocked ? null : activePanel(doc);
  const header = panel ? findHeader(panel) : null;

  let nav: NativeChromeState["nav"] = {
    visible: false,
    title: "",
    subtitle: "",
    hasAvatar: false,
    avatar: "",
    scrolled: false,
    barBackground: "",
    barLine: "",
    left: [],
    right: [],
  };
  if (header !== null) {
    const title = normalizeText(header.querySelector("h1")?.textContent);
    const subtitle = normalizeText(
      header.querySelector(".chat-title .sub, .chat-title .chat-address")
        ?.textContent,
    );
    const { hasAvatar, avatar } = readAvatar(doc, header);
    const { left, right } = collectButtons(header);
    nav = {
      visible: true,
      title,
      subtitle,
      hasAvatar,
      avatar,
      scrolled: panel !== null && readContentScrolled(panel),
      barBackground: readColorToken(doc, "--bar-bg"),
      barLine: readColorToken(doc, "--line"),
      left,
      right,
    };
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

  return { dark, accent, insets, nav, tabs, sheetClose: readSheetClose(doc) };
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
  markPointerModality(document);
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
  if (data.id === "close") {
    const closeButton = document.querySelector<HTMLElement>(
      ".sheet-wrap [data-native-close]",
    );
    if (
      closeButton !== null &&
      closeButton.closest("[hidden], [inert]") === null &&
      !(closeButton as HTMLButtonElement).disabled
    ) {
      // Some sheets arm a pointer-down guard so a touch close does not hand
      // focus back to the trigger; mirror the native tap as a pointerdown.
      const pointerDown =
        typeof PointerEvent === "function"
          ? new PointerEvent("pointerdown", { bubbles: true })
          : new Event("pointerdown", { bubbles: true });
      closeButton.dispatchEvent(pointerDown);
      closeButton.click();
    }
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
          "src",
        ],
      });
    }
    // The sheet close button rect tracks the viewport and the sheet's scroll
    // position; neither changes the DOM, so observe them directly.
    if (typeof win.addEventListener === "function") {
      win.addEventListener("resize", scheduleUpdate);
      document.addEventListener("scroll", scheduleUpdate, true);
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
