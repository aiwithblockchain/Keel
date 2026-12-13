import { useEffect } from "react";

/**
 * Visual-viewport tracking for the app shell.
 *
 * iOS WKWebView shrinks `window.innerHeight` and the visual viewport when the
 * on-screen keyboard opens, but `document.documentElement.clientHeight` keeps
 * the full layout height (probe on iPhone 402x874: innerHeight and the visual
 * viewport drop to 478, clientHeight stays 874). The keyboard is therefore the
 * gap between clientHeight and the visual viewport, never innerHeight minus the
 * visual viewport: both shrink together and the difference stays zero. A shell
 * sized with `100dvh` keeps its bottom (the tab bar) under the keyboard, so on
 * touch platforms the shell is fixed to the visual viewport instead: height and
 * top come from these variables, and a keyboard-open class removes the
 * home-indicator inset that would otherwise add a second bottom gap. Desktop
 * keeps the 100dvh fallback: its visual viewport can shrink without a keyboard.
 */

/** A visual shrink this large is the keyboard, not browser chrome. */
export const KEYBOARD_MIN_INSET_PX = 120;

export interface ViewportMetrics {
  /**
   * `document.documentElement.clientHeight`; the layout viewport, which keeps
   * the pre-keyboard height on iOS. Not `innerHeight`: iOS shrinks that with
   * the keyboard, making the keyboard look like browser chrome.
   */
  layoutHeight: number;
  /** `visualViewport.height`; excludes the keyboard. */
  visualHeight: number;
  /** `visualViewport.offsetTop`; non-zero when WebKit panned the page. */
  visualOffsetTop: number;
}

export interface ViewportLayout {
  /** Height for the fixed shell, in CSS px. */
  height: number;
  /** Top offset so the shell tracks a panned visual viewport. */
  offsetTop: number;
  keyboardOpen: boolean;
}

export function viewportLayout(metrics: ViewportMetrics): ViewportLayout {
  const layout = Math.max(0, Math.round(metrics.layoutHeight));
  const visual = metrics.visualHeight > 0 ? metrics.visualHeight : layout;
  return {
    height: Math.min(Math.max(0, Math.round(visual)), layout),
    offsetTop: Math.max(0, Math.round(metrics.visualOffsetTop)),
    keyboardOpen: layout - visual >= KEYBOARD_MIN_INSET_PX,
  };
}

/** Touch platforms report a coarse primary pointer; desktop reports fine. */
export const MOBILE_POINTER_QUERY = "(pointer: coarse)";

/**
 * The shell anchors to the visual viewport only on touch platforms. Desktop
 * browsers also expose `visualViewport`, and its height can differ from the
 * layout viewport for unrelated chrome reasons (a 1376 vs 1206 desktop probe
 * looked exactly like an open keyboard), so the height difference alone is
 * never trusted there.
 */
export function shouldAnchorViewport(
  hasVisualViewport: boolean,
  coarsePointer: boolean,
): boolean {
  return hasVisualViewport && coarsePointer;
}

/**
 * Keeps `--keel-vv-height`, `--keel-vv-top` and the `keel-keyboard-open` class
 * in step with the visual viewport on touch platforms. Desktop and browsers
 * without `visualViewport` keep the CSS `100dvh` fallback and no overrides.
 */
export function useVisualViewportLayout(): void {
  useEffect(() => {
    const viewport =
      typeof window === "undefined" ? undefined : window.visualViewport;
    const coarse =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(MOBILE_POINTER_QUERY).matches;
    if (!viewport || !shouldAnchorViewport(true, coarse)) {
      // Drop anything a previous mount left so the desktop shell keeps its
      // full layout height and no keyboard styles.
      const root = document.documentElement;
      root.style.removeProperty("--keel-vv-height");
      root.style.removeProperty("--keel-vv-top");
      root.classList.remove("keel-keyboard-open");
      return;
    }
    const root = document.documentElement;
    const apply = () => {
      const layout = viewportLayout({
        layoutHeight: document.documentElement.clientHeight,
        visualHeight: viewport.height,
        visualOffsetTop: viewport.offsetTop,
      });
      // A page created hidden reports 0 for both: drop every override so the
      // CSS fallback (100dvh, no offset, no keyboard class) is consistent
      // instead of pairing a stale height with a reset top. The next real
      // resize/pageshow/visibilitychange writes them again.
      if (layout.height <= 0) {
        root.style.removeProperty("--keel-vv-height");
        root.style.removeProperty("--keel-vv-top");
        root.classList.remove("keel-keyboard-open");
        return;
      }
      root.style.setProperty("--keel-vv-height", `${layout.height}px`);
      root.style.setProperty("--keel-vv-top", `${layout.offsetTop}px`);
      root.classList.toggle("keel-keyboard-open", layout.keyboardOpen);
    };
    apply();
    viewport.addEventListener("resize", apply);
    viewport.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    window.addEventListener("orientationchange", apply);
    window.addEventListener("pageshow", apply);
    document.addEventListener("visibilitychange", apply);
    return () => {
      viewport.removeEventListener("resize", apply);
      viewport.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      window.removeEventListener("orientationchange", apply);
      window.removeEventListener("pageshow", apply);
      document.removeEventListener("visibilitychange", apply);
      root.classList.remove("keel-keyboard-open");
      root.style.removeProperty("--keel-vv-height");
      root.style.removeProperty("--keel-vv-top");
    };
  }, []);
}
