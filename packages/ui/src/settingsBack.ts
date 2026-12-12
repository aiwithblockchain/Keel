/**
 * System-back behavior inside Settings.
 *
 * Every press is consumed: falling through to the native dispatcher would
 * call `finishAffinity()` and tear down the whole Activity (and WebView) from
 * a page that only meant to go up one level.
 */
export type SettingsPage =
  | "root"
  | "security"
  | "permissions"
  | "password"
  | "duress"
  | "blocked"
  | "storage"
  | "account";

export type SettingsBackAction =
  | { type: "home" }
  | { type: "page"; page: SettingsPage };

export function settingsBackAction(page: SettingsPage): SettingsBackAction {
  switch (page) {
    case "root":
      return { type: "home" };
    case "storage":
      return { type: "page", page: "root" };
    case "account":
      return { type: "page", page: "root" };
    case "security":
      return { type: "page", page: "root" };
    case "permissions":
    case "password":
    case "duress":
    case "blocked":
      return { type: "page", page: "security" };
  }
}

export interface SettingsBackTargets {
  home: () => void;
  page: (page: SettingsPage) => void;
}

/** Root leaves Settings; every other page only moves within Settings. */
export function applySettingsBack(
  action: SettingsBackAction,
  targets: SettingsBackTargets,
): void {
  if (action.type === "home") {
    targets.home();
  } else {
    targets.page(action.page);
  }
}

/**
 * Binds the shared back router to Settings. The handler always returns true,
 * so the native side never falls through to closing the app.
 */
export function subscribeSettingsBack(
  subscribe: (handler: () => boolean) => () => void,
  getPage: () => SettingsPage,
  navigate: (action: SettingsBackAction) => void,
): () => void {
  const unsubscribe = subscribe(() => {
    navigate(settingsBackAction(getPage()));
    return true;
  });
  return () => unsubscribe();
}
