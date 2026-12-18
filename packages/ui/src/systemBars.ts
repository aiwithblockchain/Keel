import type { PlatformAdapter, SystemBarStyle } from "@keel/contracts";

import {
  subscribeThemeChange,
  type ThemeDocument,
} from "./theme.ts";

export type SystemBarsSurfaceKind = "fixed-dark" | "theme";

export interface SystemBarsSurface {
  readonly kind: SystemBarsSurfaceKind;
  /**
   * Relative precedence when surfaces are registered together; larger wins.
   * `viewer` (60) and `scan` (32) mirror their CSS z-index. `lock` is a
   * mutually exclusive page branch; its 120 is defensive only (same value as
   * `.lock-block`) so a theme-following layer would outrank fixed surfaces.
   */
  readonly layer: number;
}

export type SystemBarsSurfaceName = "scan" | "viewer" | "lock";

/**
 * Native chrome claims:
 * - scanner overlay (.scan-screen, z-index 32): fixed dark camera chrome
 * - full-screen viewer (.viewer, z-index 60): fixed dark media chrome
 * - lock screen: KeelApp renders `locked ? <LockScreen> : <AppTabs>`, so it
 *   is mutually exclusive with viewer/scan at runtime and follows the theme.
 *   Its layer 120 is defensive only, matching `.lock-block`'s value (that
 *   fail-closed overlay is not registered); `.lock-screen` itself has no
 *   position or z-index.
 */
export const SYSTEM_BARS_SURFACES = {
  lock: { kind: "theme", layer: 120 },
  viewer: { kind: "fixed-dark", layer: 60 },
  scan: { kind: "fixed-dark", layer: 32 },
} as const satisfies Record<SystemBarsSurfaceName, SystemBarsSurface>;

export function resolveSystemBarStyle(
  theme: string | undefined,
  surfaces: Iterable<SystemBarsSurface>,
): SystemBarStyle {
  const themeDark = theme !== "light";
  let topLayer = 0;
  let dark = themeDark;

  for (const surface of surfaces) {
    if (!Number.isFinite(surface.layer) || surface.layer <= 0) {
      continue;
    }
    if (surface.layer > topLayer) {
      topLayer = surface.layer;
      dark = surface.kind === "fixed-dark" ? true : themeDark;
    } else if (surface.layer === topLayer && surface.kind === "fixed-dark") {
      dark = true;
    }
  }

  return { dark };
}

export interface SystemBarsPlatform {
  setSystemBars?(style: SystemBarStyle): void;
}

export interface SystemBarsControllerOptions {
  platform: Pick<PlatformAdapter, "setSystemBars"> | SystemBarsPlatform;
  document?: ThemeDocument | null;
  /** Test seam; defaults to the theme module's change subscription. */
  subscribeTheme?: (listener: () => void) => () => void;
}

export interface SystemBarsController {
  /** Subscribes to theme changes and performs the initial sync. */
  start(): () => void;
  /** Recomputes and reports only when the effective style changes. */
  sync(): void;
  /** Registers a visible surface; returns an idempotent unregister. */
  register(surface: SystemBarsSurface): () => void;
  current(): SystemBarStyle;
}

function defaultDocument(): ThemeDocument | null {
  try {
    return typeof document !== "undefined"
      ? (document as unknown as ThemeDocument)
      : null;
  } catch {
    return null;
  }
}

export function createSystemBarsController(
  options: SystemBarsControllerOptions,
): SystemBarsController {
  const surfaces = new Map<symbol, SystemBarsSurface>();
  const readDocument = () =>
    options.document === undefined ? defaultDocument() : options.document;
  const subscribeTheme = options.subscribeTheme ?? subscribeThemeChange;
  let attached = false;
  let detachTheme: (() => void) | null = null;
  let lastDark: boolean | null = null;

  function readStyle(): SystemBarStyle {
    const doc = readDocument();
    return resolveSystemBarStyle(
      doc?.documentElement?.dataset?.theme,
      surfaces.values(),
    );
  }

  function applyStyle(): void {
    const style = readStyle();
    if (lastDark === style.dark) {
      return;
    }
    lastDark = style.dark;
    try {
      options.platform.setSystemBars?.(style);
    } catch {
      // Native chrome sync is best effort; a shell failure must never break UI.
    }
  }

  function start(): () => void {
    if (attached) {
      return detachTheme ?? (() => undefined);
    }
    attached = true;
    let unsubscribe: (() => void) | null = null;
    try {
      unsubscribe = subscribeTheme(applyStyle);
    } catch {
      unsubscribe = null;
    }
    detachTheme = () => {
      if (!attached) {
        return;
      }
      attached = false;
      detachTheme = null;
      try {
        unsubscribe?.();
      } catch {
        // A torn-down host subscription may refuse removal; nothing to keep.
      }
    };
    applyStyle();
    return detachTheme;
  }

  function register(surface: SystemBarsSurface): () => void {
    const token = Symbol("system-bars-surface");
    surfaces.set(token, surface);
    if (attached) {
      applyStyle();
    }
    return () => {
      if (!surfaces.delete(token)) {
        return;
      }
      if (attached) {
        applyStyle();
      }
    };
  }

  return {
    start,
    sync: applyStyle,
    register,
    current: readStyle,
  };
}
