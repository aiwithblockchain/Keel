export type ThemePreference = "system" | "light" | "dark";
export type EffectiveTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "keel.theme.v1";
export const DEFAULT_THEME_PREFERENCE: ThemePreference = "system";
export const SYSTEM_THEME_QUERY = "(prefers-color-scheme: light)";

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ThemeDocument {
  documentElement: {
    dataset: { theme?: string; appearance?: string };
  };
}

export interface ThemeMediaQueryList {
  matches: boolean;
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
  addListener?(listener: () => void): void;
  removeListener?(listener: () => void): void;
}

export type ThemeMatchMedia = (query: string) => ThemeMediaQueryList;

export interface ThemeEnvironment {
  storage?: ThemeStorage | null;
  document?: ThemeDocument | null;
  matchMedia?: ThemeMatchMedia | null;
}

export type ThemeChangeListener = () => void;
const themeChangeListeners = new Set<ThemeChangeListener>();

/**
 * Notified after applyTheme writes an effective theme onto the document.
 * Listeners are best-effort and must not throw; one failing listener does not
 * block the others.
 */
export function subscribeThemeChange(listener: ThemeChangeListener): () => void {
  themeChangeListeners.add(listener);
  return () => {
    themeChangeListeners.delete(listener);
  };
}

function notifyThemeChange(): void {
  for (const listener of [...themeChangeListeners]) {
    try {
      listener();
    } catch {
      // Keep other subscribers and the theme change itself unaffected.
    }
  }
}

interface ResolvedThemeEnvironment {
  storage: ThemeStorage | null;
  document: ThemeDocument | null;
  matchMedia: ThemeMatchMedia | null;
}

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === "system" || value === "light" || value === "dark"
    ? value
    : DEFAULT_THEME_PREFERENCE;
}

export function resolveTheme(
  preference: ThemePreference,
  systemPrefersLight: boolean,
): EffectiveTheme {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  return systemPrefersLight ? "light" : "dark";
}

function defaultStorage(): ThemeStorage | null {
  try {
    if (typeof window === "undefined") {
      return null;
    }
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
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

function defaultMatchMedia(): ThemeMatchMedia | null {
  try {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return null;
    }
    return (query) => window.matchMedia(query);
  } catch {
    return null;
  }
}

function resolveEnvironment(env?: ThemeEnvironment): ResolvedThemeEnvironment {
  if (!env) {
    return {
      storage: defaultStorage(),
      document: defaultDocument(),
      matchMedia: defaultMatchMedia(),
    };
  }
  return {
    storage: env.storage === undefined ? defaultStorage() : env.storage,
    document: env.document === undefined ? defaultDocument() : env.document,
    matchMedia:
      env.matchMedia === undefined ? defaultMatchMedia() : env.matchMedia,
  };
}

export function readThemePreference(
  storage?: ThemeStorage | null,
): ThemePreference {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) {
    return DEFAULT_THEME_PREFERENCE;
  }
  try {
    return normalizeThemePreference(target.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

export function writeThemePreference(
  preference: ThemePreference,
  storage?: ThemeStorage | null,
): ThemePreference {
  const normalized = normalizeThemePreference(preference);
  const target = storage === undefined ? defaultStorage() : storage;
  try {
    target?.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // Storage can be unavailable or full; the in-memory choice still applies.
  }
  return normalized;
}

export function applyTheme(
  doc: ThemeDocument | null | undefined,
  effective: EffectiveTheme,
): void {
  const element = doc?.documentElement;
  if (!element || !element.dataset) {
    return;
  }
  element.dataset.theme = effective;
  notifyThemeChange();
}

function markAppearanceGate(
  doc: ThemeDocument | null | undefined,
  enabled: boolean,
): void {
  const dataset = doc?.documentElement?.dataset;
  if (!dataset) {
    return;
  }
  if (enabled) {
    dataset.appearance = "on";
  } else {
    delete dataset.appearance;
  }
}

/**
 * Defensive off/rollback branch: the appearance entry is enabled and normally
 * starts through initTheme(). Only when the switch is disabled, pin the root
 * to dark so the prefers-color-scheme light fallback cannot mix light tokens
 * into the existing dark UI on system-light hosts.
 */
export function forceDarkAppearance(env?: ThemeEnvironment): void {
  const resolved = resolveEnvironment(env);
  markAppearanceGate(resolved.document, false);
  applyTheme(resolved.document, "dark");
}

let activeEnvironment: ResolvedThemeEnvironment | null = null;
let detachSystemListener: (() => void) | null = null;

function detachSystemThemeListener(): void {
  if (detachSystemListener) {
    const detach = detachSystemListener;
    detachSystemListener = null;
    try {
      detach();
    } catch {
      // A torn-down host media query may refuse removal; nothing to keep.
    }
  }
}

function applyAndSubscribe(
  env: ResolvedThemeEnvironment,
  preference: ThemePreference,
): void {
  detachSystemThemeListener();

  let media: ThemeMediaQueryList | null = null;
  if (preference === "system" && env.matchMedia) {
    try {
      media = env.matchMedia(SYSTEM_THEME_QUERY);
    } catch {
      media = null;
    }
  }

  const effective = resolveTheme(preference, media?.matches === true);
  applyTheme(env.document, effective);

  if (preference !== "system" || !media) {
    return;
  }

  const listener = () => {
    applyTheme(env.document, resolveTheme("system", media.matches));
  };
  try {
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", listener);
      detachSystemListener = () => {
        media.removeEventListener?.("change", listener);
      };
    } else if (typeof media.addListener === "function") {
      media.addListener(listener);
      detachSystemListener = () => {
        media.removeListener?.(listener);
      };
    }
  } catch {
    // A host without a usable media listener still has the initial theme.
  }
}

/**
 * Reads the stored preference, applies the effective theme and subscribes to
 * system appearance changes when the preference is `system`. Safe to call
 * before React mounts and on hosts without window/document/storage.
 */
export function initTheme(env?: ThemeEnvironment): void {
  const resolved = resolveEnvironment(env);
  activeEnvironment = resolved;
  // Opening the media fallback only on the enabled path; only the defensive
  // switch-off/rollback branch leaves the gate unset and pins dark first.
  markAppearanceGate(resolved.document, true);
  const preference = readThemePreference(resolved.storage);
  applyAndSubscribe(resolved, preference);
}

/**
 * Persists, applies and re-subscribes immediately. Manual light/dark choices
 * detach the system listener; choosing system again re-attaches it.
 */
export function setThemePreference(
  preference: ThemePreference,
  env?: ThemeEnvironment,
): ThemePreference {
  const normalized = normalizeThemePreference(preference);
  const resolved =
    env === undefined ? activeEnvironment ?? resolveEnvironment() : resolveEnvironment(env);
  activeEnvironment = resolved;
  writeThemePreference(normalized, resolved.storage);
  applyAndSubscribe(resolved, normalized);
  return normalized;
}
