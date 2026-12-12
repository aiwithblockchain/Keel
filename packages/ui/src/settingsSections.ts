import type { Strings } from "./i18n.ts";
import type { SettingsPage } from "./settingsBack.ts";

export type SettingsSectionEntryId = "account";

export interface SettingsSectionEntry {
  id: SettingsSectionEntryId;
  label: (t: Strings) => string;
  page: SettingsPage;
}

export interface SettingsSection {
  id: string;
  title: (t: Strings) => string;
  entries: readonly SettingsSectionEntry[];
}

/**
 * Settings entry points live here, not in the root page's markup: the UI
 * skeleton batch can replace the container and IA without touching the pages
 * these entries open.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "account",
    title: (t) => t.settings.accountSection,
    entries: [
      {
        id: "account",
        label: (t) => t.settings.accountEntry,
        page: "account",
      },
    ],
  },
];
