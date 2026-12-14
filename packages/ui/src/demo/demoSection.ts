import type { SettingsEntry } from "../settingsSections.ts";

/**
 * The only Settings row the demo package adds (design §6.2). It is merged
 * into the About section at render time and exists only when the demo build
 * flag is on, so production registers no row at all.
 */
export function demoSettingsEntry(): SettingsEntry {
  return {
    kind: "page",
    id: "demoMode",
    label: (t) => t.demo.settingsRow,
    page: "demo",
  };
}
