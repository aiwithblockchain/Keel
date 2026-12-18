import type { SafeAreaInsets } from "@keel/contracts";

/**
 * Android's effective bottom safe area is published on the root as
 * `--keel-nav-safe-bottom`: the shell's document-start fallback and the shared
 * viewport sync write it as `0px` when the shell consumes the navigation bar
 * (three-button) or the keyboard is open, and as the remaining gesture strip
 * otherwise. Android WebView's own `env(safe-area-inset-bottom)` can stay
 * non-zero after the shell has padded the bar away, so it cannot be read
 * directly.
 */
export const SAFE_BOTTOM_PROPERTY = "--keel-nav-safe-bottom";

const PROBE_PADDING = {
  top: "padding-top",
  right: "padding-right",
  left: "padding-left",
} as const;

export type ProbeSide = keyof typeof PROBE_PADDING;

/**
 * Parses a computed "32px" into 32. A missing variable — an old bundle,
 * before the shell's first publish, or a non-Android context — and anything
 * malformed answer 0: the fallback is the constant layout, not an error path.
 */
export function parsePx(value: string): number {
  const match = /^([+-]?\d+(?:\.\d+)?)px$/.exec(value.trim());
  if (!match) {
    return 0;
  }
  return Math.max(0, Number(match[1]));
}

/**
 * Pure reader. Only the bottom edge uses the shell's variable, because it is
 * the net strip the page must still reserve after the shell's own padding.
 * The env() probe supplies top/right/left, which the shell does not publish
 * separately. Both readers are injected so the arithmetic runs without a DOM.
 */
export function readSafeAreaInsets(
  read: (property: string) => string,
  readPadding: (side: ProbeSide) => string = () => "",
): SafeAreaInsets {
  return {
    top: parsePx(readPadding("top")),
    right: parsePx(readPadding("right")),
    bottom: parsePx(read(SAFE_BOTTOM_PROPERTY)),
    left: parsePx(readPadding("left")),
  };
}

let probe: HTMLElement | null = null;

/** One offscreen node, created on first read and kept for the app's lifetime. */
function ensureProbe(): HTMLElement | null {
  if (probe?.isConnected) {
    return probe;
  }
  const host = document.body ?? document.documentElement;
  if (!host) {
    return null;
  }
  const node = document.createElement("div");
  node.setAttribute("aria-hidden", "true");
  node.style.position = "fixed";
  node.style.top = "0";
  node.style.left = "0";
  node.style.width = "0";
  node.style.height = "0";
  node.style.visibility = "hidden";
  node.style.pointerEvents = "none";
  node.style.setProperty("padding-top", "env(safe-area-inset-top)");
  node.style.setProperty("padding-right", "env(safe-area-inset-right)");
  node.style.setProperty("padding-left", "env(safe-area-inset-left)");
  host.appendChild(node);
  probe = node;
  return probe;
}

/**
 * Live read from the running document; the DOM is touched only inside this
 * call, never at module load, so importing this file in node stays safe. A
 * context without a DOM (node tests) or any failing read answers all zeros
 * instead of throwing.
 */
export function liveSafeAreaInsets(): SafeAreaInsets {
  if (
    typeof document === "undefined" ||
    typeof getComputedStyle !== "function"
  ) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  try {
    return readSafeAreaInsets(
      (property) =>
        getComputedStyle(document.documentElement).getPropertyValue(property),
      (side) => {
        const node = ensureProbe();
        return node
          ? getComputedStyle(node).getPropertyValue(PROBE_PADDING[side])
          : "";
      },
    );
  } catch {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
}

export type SafeAreaListener = (insets: SafeAreaInsets) => void;

function sameInsets(a: SafeAreaInsets, b: SafeAreaInsets): boolean {
  return (
    a.top === b.top &&
    a.right === b.right &&
    a.bottom === b.bottom &&
    a.left === b.left
  );
}

/**
 * Notifies the listener whenever the root's published safe-area values change.
 * The shell publishes `--keel-nav-safe-bottom` from document start and the
 * shared viewport sync updates it on rotation, navigation-mode changes and
 * keyboard transitions; a root style observer catches those updates so the
 * scan frame re-reads its available height. Returns a no-op unsubscribe
 * without a DOM or MutationObserver.
 */
export function subscribeSafeAreaInsets(listener: SafeAreaListener): () => void {
  if (
    typeof document === "undefined" ||
    typeof MutationObserver !== "function"
  ) {
    return () => undefined;
  }
  const root = document.documentElement;
  if (!root) {
    return () => undefined;
  }
  let active = true;
  let last: SafeAreaInsets | null = null;
  const observer = new MutationObserver(() => {
    if (!active) {
      return;
    }
    const next = liveSafeAreaInsets();
    if (last !== null && sameInsets(last, next)) {
      return;
    }
    last = next;
    listener(next);
  });
  observer.observe(root, { attributes: true, attributeFilter: ["style"] });
  return () => {
    active = false;
    observer.disconnect();
  };
}
