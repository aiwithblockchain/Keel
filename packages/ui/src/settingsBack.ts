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
  | "blocked"
  | "storage"
  | "appearance"
  | "account"
  | "membership"
  | "about"
  | "demo";

export type SettingsBackAction =
  | { type: "home" }
  | { type: "page"; page: SettingsPage };

export interface SettingsBackOptions {
  /**
   * Lock & password opened from Face ID Manage on App permissions returns to
   * that page; every other entry returns to the Settings root. The same
   * options feed the header arrow and the system back button.
   */
  securityReturn?: SettingsPage | null;
}

export function settingsBackAction(
  page: SettingsPage,
  options: SettingsBackOptions = {},
): SettingsBackAction {
  switch (page) {
    case "root":
      return { type: "home" };
    case "storage":
    case "appearance":
      return { type: "page", page: "root" };
    case "account":
      return { type: "page", page: "root" };
    case "membership":
      return { type: "page", page: "root" };
    case "about":
      return { type: "page", page: "root" };
    case "demo":
      return { type: "page", page: "root" };
    case "security":
      return {
        type: "page",
        page: options.securityReturn === "permissions" ? "permissions" : "root",
      };
    case "blocked":
    case "permissions":
      return { type: "page", page: "root" };
    case "password":
      return { type: "page", page: "security" };
  }
}

/**
 * Binds the shared back router to Settings. `navigate` returns false to
 * decline the press (a tab shell then prompts to exit at the root); anything
 * else keeps the native side from falling through to closing the app.
 */
export function subscribeSettingsBack(
  subscribe: (handler: () => boolean) => () => void,
  getPage: () => SettingsPage,
  navigate: (action: SettingsBackAction) => boolean | void,
  getOptions?: () => SettingsBackOptions,
): () => void {
  const unsubscribe = subscribe(() => {
    return (
      navigate(settingsBackAction(getPage(), getOptions?.() ?? {})) !== false
    );
  });
  return () => unsubscribe();
}
