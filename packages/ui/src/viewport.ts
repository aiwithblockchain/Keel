import { useEffect } from "react";

import type { AppState } from "@keel/contracts";

import { isEditableElement } from "./keyboardDismiss.ts";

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
 *
 * Android's adjustResize shrinks the layout viewport and the visual viewport
 * together (probe on emulator-5554: both 915 -> 578), so that gap stays zero
 * and the class never turned on. On coarse pointers the class therefore also
 * compares `window.innerHeight` with a resting baseline taken while no editor
 * is focused; the two signals are OR'ed.
 */

/** A visual shrink this large is the keyboard, not browser chrome. */
export const KEYBOARD_MIN_INSET_PX = 120;

/**
 * After focus leaves an editor the IME animates shut; sampling innerHeight
 * before it settles would record the shrunken height as the resting baseline
 * and break the next keyboard detection. Wait this long before refreshing.
 */
export const BASELINE_SETTLE_MS = 300;

/**
 * A foreground return after a system sheet (Apple ID login, AppStore.sync)
 * can leave WebKit's visual viewport stale without firing resize/focusout.
 * Re-apply once now and once after the sheet/keyboard has finished closing.
 */
export const FOREGROUND_RESYNC_MS = 300;

export interface KeyboardBaselineInput {
  /** Resting innerHeight sampled while no editor had focus. */
  baselineHeight: number;
  /** Current window.innerHeight. */
  innerHeight: number;
  /** Whether document.activeElement is an input, textarea or contenteditable. */
  editableFocused: boolean;
  /** ms since the last focusout, or null when no focus loss is pending. */
  sinceFocusLostMs: number | null;
}

/**
 * Android resize mode shrinks innerHeight with the keyboard, so a resting
 * baseline is only taken while nothing editable owns the keyboard: focusing an
 * editor must not overwrite it with the shrunken height, and a rotation during
 * an open keyboard therefore keeps the pre-keyboard baseline. Right after a
 * focusout the IME may still be closing, so the shrunken height is ignored
 * until the settle window has passed; rotations without focus refresh normally.
 */
export function nextKeyboardBaseline(
  input: KeyboardBaselineInput,
): number {
  if (input.editableFocused) {
    return input.baselineHeight;
  }
  if (
    input.sinceFocusLostMs !== null &&
    input.sinceFocusLostMs < BASELINE_SETTLE_MS
  ) {
    return input.baselineHeight;
  }
  return input.innerHeight;
}

export interface KeyboardOpenInput {
  layoutHeight: number;
  visualHeight: number;
  innerHeight: number;
  baselineHeight: number;
  coarsePointer: boolean;
}

/**
 * Touch platforms only: the keyboard is either the iOS layout/visual gap or
 * the Android innerHeight drop below the resting baseline. Desktop keeps the
 * CSS fallback and never turns the class on.
 */
export function keyboardOpenFor(input: KeyboardOpenInput): boolean {
  if (!input.coarsePointer) {
    return false;
  }
  return (
    input.layoutHeight - input.visualHeight >= KEYBOARD_MIN_INSET_PX ||
    input.baselineHeight - input.innerHeight >= KEYBOARD_MIN_INSET_PX
  );
}

export interface NavInsetInput {
  /** Result of {@link keyboardOpenFor}: the IME owns the bottom edge. */
  keyboardOpen: boolean;
  /** Raw `--keel-nav-inset` the platform publishes, in CSS px. */
  rawInsetPx: number | null;
  /** `--keel-view-height` the platform publishes, in CSS px. */
  viewHeightPx: number | null;
  /** `visualViewport.offsetTop`; non-zero when the page was panned. */
  visualOffsetTop: number;
  /** `visualViewport.height`. */
  visualHeight: number;
}

/**
 * The part of the platform's navigation inset the shell must still reserve.
 *
 * The raw inset is measured against the full resting window, but anything the
 * visual viewport cannot reach (browser chrome, the IME) already sits below
 * the shell: an inset inside that hidden band would pad twice. A closed
 * keyboard subtracts nothing; an open one needs no strip at all. A missing or
 * non-positive raw inset answers null — nothing is written and anything left
 * from an earlier state is removed, so on iOS (which never publishes the raw
 * variables) the CSS env()/var() fallbacks stay untouched; desktop never
 * installs this hook at all. Without a view height the raw value is all there
 * is to go on.
 */
export function effectiveNavInset(input: NavInsetInput): number | null {
  if (
    input.rawInsetPx === null ||
    !Number.isFinite(input.rawInsetPx) ||
    input.rawInsetPx <= 0
  ) {
    return null;
  }
  if (input.keyboardOpen) {
    return 0;
  }
  const raw = input.rawInsetPx;
  if (input.viewHeightPx === null || !Number.isFinite(input.viewHeightPx)) {
    return raw;
  }
  const hidden = Math.max(
    0,
    input.viewHeightPx - (input.visualOffsetTop + input.visualHeight),
  );
  return Math.max(0, raw - hidden);
}

export interface ViewportMetrics {  /**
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

export interface ShellViewportInput extends ViewportMetrics {
  innerHeight: number;
  baselineHeight: number;
  coarsePointer: boolean;
  /** Whether document.activeElement is a web input, textarea or contenteditable. */
  editableFocused: boolean;
  /** ms since the last focusout, or null when no focus loss is pending. */
  sinceFocusLostMs: number | null;
}

export interface ShellViewportLayout extends ViewportLayout {
  /**
   * The visual viewport is smaller than the layout viewport without a web
   * editor owning the keyboard: a stale system-sheet/keyboard remnant.
   */
  staleVisual: boolean;
}

/**
 * Resolves the shell geometry from both viewport signals. A visual shrink of
 * at least a keyboard without a web editable focus (and outside the focusout
 * settle window) is not trusted: iOS system sheets can leave WebKit's visual
 * viewport stuck at the keyboard height after they close. In that state the
 * shell keeps the layout height and drops the pan offset instead of leaving a
 * dead band below the app. A real keyboard (editable focused) and Android's
 * adjustResize baseline path stay on the existing visual/baseline behavior.
 */
export function shellViewportLayout(
  input: ShellViewportInput,
): ShellViewportLayout {
  const base = viewportLayout(input);
  const inFocusSettle =
    input.sinceFocusLostMs !== null &&
    input.sinceFocusLostMs < BASELINE_SETTLE_MS;
  const staleVisual =
    !input.editableFocused &&
    !inFocusSettle &&
    input.layoutHeight - input.visualHeight >= KEYBOARD_MIN_INSET_PX;
  if (staleVisual) {
    return {
      height: Math.max(0, Math.round(input.layoutHeight)),
      offsetTop: 0,
      keyboardOpen: false,
      staleVisual: true,
    };
  }
  return {
    height: base.height,
    offsetTop: base.offsetTop,
    keyboardOpen: keyboardOpenFor({
      layoutHeight: input.layoutHeight,
      visualHeight: input.visualHeight,
      innerHeight: input.innerHeight,
      baselineHeight: input.baselineHeight,
      coarsePointer: input.coarsePointer,
    }),
    staleVisual: false,
  };
}

/** Minimal app-state source accepted by the viewport hook (platform adapter). */
export interface ViewportAppStateSource {
  subscribeAppState(listener: (state: AppState) => void): () => void;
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
 * When an app-state source is provided, returning to the foreground also
 * re-applies the layout (immediately and after {@link FOREGROUND_RESYNC_MS}).
 */
export function useVisualViewportLayout(
  appState?: ViewportAppStateSource,
): void {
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
      root.style.removeProperty("--keel-nav-safe-bottom");
      return;
    }
    const root = document.documentElement;
    /** The platform's own variables, or null when it did not publish them. */
    const readCssPx = (name: string): number | null => {
      const raw = getComputedStyle(root).getPropertyValue(name).trim();
      if (raw === "") {
        return null;
      }
      const value = Number.parseFloat(raw);
      return Number.isFinite(value) ? value : null;
    };
    /**
     * The `--keel-nav-safe-bottom` input combined by `:root` is derived here,
     * not in the platform: the raw inset is measured against the resting
     * window, and any part the visual viewport already hides must not be
     * padded again.
     */
    const writeSafeBottom = (
      keyboardOpen: boolean,
      visualOffsetTop: number,
      visualHeight: number,
    ): void => {
      const effective = effectiveNavInset({
        keyboardOpen,
        rawInsetPx: readCssPx("--keel-nav-inset"),
        viewHeightPx: readCssPx("--keel-view-height"),
        visualOffsetTop,
        visualHeight,
      });
      if (effective === null) {
        // No platform value (iOS) or no strip to reserve: leave the CSS
        // env()/var() fallbacks alone.
        root.style.removeProperty("--keel-nav-safe-bottom");
        return;
      }
      root.style.setProperty("--keel-nav-safe-bottom", `${effective}px`);
    };
    let baselineHeight = Math.round(window.innerHeight);
    let focusLostAt: number | null = null;
    let focusTimer = 0;
    let settleTimer = 0;
    let foregroundTimer = 0;
    const apply = () => {
      const innerHeight = Math.round(window.innerHeight);
      const editableFocused = isEditableElement(document.activeElement);
      const sinceFocusLostMs =
        focusLostAt === null ? null : performance.now() - focusLostAt;
      baselineHeight = nextKeyboardBaseline({
        baselineHeight,
        innerHeight,
        editableFocused,
        sinceFocusLostMs,
      });
      const metrics = {
        layoutHeight: document.documentElement.clientHeight,
        visualHeight: viewport.height,
        visualOffsetTop: viewport.offsetTop,
      };
      const layout = shellViewportLayout({
        ...metrics,
        innerHeight,
        baselineHeight,
        coarsePointer: coarse,
        editableFocused,
        sinceFocusLostMs,
      });
      // A page created hidden reports 0 for both: drop every override so the
      // CSS fallback (100dvh, no offset, no keyboard class) is consistent
      // instead of pairing a stale height with a reset top. The next real
      // resize/pageshow/visibilitychange writes them again.
      if (layout.height <= 0) {
        root.style.removeProperty("--keel-vv-height");
        root.style.removeProperty("--keel-vv-top");
        root.classList.remove("keel-keyboard-open");
        root.style.removeProperty("--keel-nav-safe-bottom");
        return;
      }
      root.style.setProperty("--keel-vv-height", `${layout.height}px`);
      root.style.setProperty("--keel-vv-top", `${layout.offsetTop}px`);
      root.classList.toggle("keel-keyboard-open", layout.keyboardOpen);
      writeSafeBottom(
        layout.keyboardOpen,
        layout.staleVisual ? 0 : viewport.offsetTop,
        layout.staleVisual ? layout.height : viewport.height,
      );
    };
    // focusout fires before activeElement settles and before the IME resizes
    // the viewport, so re-apply on the next task; the baseline itself waits for
    // the settle window (or a later resize) before adopting a smaller height.
    const scheduleApply = () => {
      clearTimeout(focusTimer);
      focusTimer = window.setTimeout(apply, 0);
    };
    const onFocusIn = () => {
      focusLostAt = null;
      clearTimeout(settleTimer);
      scheduleApply();
    };
    const onFocusOut = () => {
      focusLostAt = performance.now();
      clearTimeout(settleTimer);
      settleTimer = window.setTimeout(apply, BASELINE_SETTLE_MS);
      scheduleApply();
    };
    const onAppState = (state: AppState) => {
      clearTimeout(foregroundTimer);
      if (state !== "active") {
        return;
      }
      apply();
      foregroundTimer = window.setTimeout(apply, FOREGROUND_RESYNC_MS);
    };
    const stopAppState =
      appState && typeof appState.subscribeAppState === "function"
        ? appState.subscribeAppState(onAppState)
        : null;
    apply();
    // The platform rewrites its raw inset variables on insets/layout changes
    // that do not always fire a resize; recompute whenever the root style
    // changes. Our own writes are idempotent, so the echo settles at once.
    const observer =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => apply());
    observer?.observe(root, { attributes: true, attributeFilter: ["style"] });
    viewport.addEventListener("resize", apply);
    viewport.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    window.addEventListener("orientationchange", apply);
    window.addEventListener("pageshow", apply);
    document.addEventListener("visibilitychange", apply);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      clearTimeout(focusTimer);
      clearTimeout(settleTimer);
      clearTimeout(foregroundTimer);
      stopAppState?.();
      observer?.disconnect();
      viewport.removeEventListener("resize", apply);
      viewport.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      window.removeEventListener("orientationchange", apply);
      window.removeEventListener("pageshow", apply);
      document.removeEventListener("visibilitychange", apply);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      root.classList.remove("keel-keyboard-open");
      root.style.removeProperty("--keel-vv-height");
      root.style.removeProperty("--keel-vv-top");
      root.style.removeProperty("--keel-nav-safe-bottom");
    };
  }, [appState]);
}
