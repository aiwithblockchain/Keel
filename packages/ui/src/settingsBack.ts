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
  | "account"
  | "profile"
  | "membership"
  | "about"
  | "demo";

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
    case "profile":
      return { type: "page", page: "root" };
    case "membership":
      return { type: "page", page: "root" };
    case "about":
      return { type: "page", page: "root" };
    case "demo":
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

/**
 * Binds the shared back router to Settings. `navigate` returns false to
 * decline the press (a tab shell then prompts to exit at the root); anything
 * else keeps the native side from falling through to closing the app.
 */
export function subscribeSettingsBack(
  subscribe: (handler: () => boolean) => () => void,
  getPage: () => SettingsPage,
  navigate: (action: SettingsBackAction) => boolean | void,
): () => void {
  const unsubscribe = subscribe(() => {
    return navigate(settingsBackAction(getPage())) !== false;
  });
  return () => unsubscribe();
}
