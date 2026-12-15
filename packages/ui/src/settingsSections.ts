import type { Strings } from "./i18n.ts";
import type { SettingsPage } from "./settingsBack.ts";

/**
 * Operator contact points, finalized 2026-12-14. Keep the canonical values in
 * sync with the public site.
 */
export const SUPPORT_CONTACTS = {
  abuseEmail: "omniwin@dessage.org",
  supportUrl: "https://keel.dessage.org/support/",
} as const;

/** In-app documents reachable from Settings (legal placeholders for now). */
export type SettingsDocument =
  | "terms"
  | "privacy"
  | "communityReporting"
  | "licenses"
  | "productBoundary";

/** Rows either open a page, run an action, open a link, or open a document. */
export type SettingsEntry =
  | {
      kind: "page";
      id: string;
      label: (t: Strings) => string;
      page: SettingsPage;
      /** A right-aligned value the screen resolves (version, membership). */
      value?: "version" | "membership";
    }
  | {
      kind: "action";
      id: string;
      label: (t: Strings) => string;
      action: "logout";
      /** Log out only exists while a session is active (§6.2). */
      requiresSession?: boolean;
    }
  | {
      /** Opened by the shell (`openExternal`); the page falls back to copying. */
      kind: "external";
      id: string;
      label: (t: Strings) => string;
      href: string;
      /** Right-aligned destination shown on the row (host or address). */
      value: string;
    }
  | {
      kind: "document";
      id: string;
      label: (t: Strings) => string;
      doc: SettingsDocument;
    };

export type SettingsSectionId =
  | "general"
  | "security"
  | "membership"
  | "help"
  | "about";

export interface SettingsSection {
  id: SettingsSectionId;
  title: (t: Strings) => string;
  entries: readonly SettingsEntry[];
}

/**
 * Settings root registry (design §6.2, 2026-12-15 IA). The order is fixed —
 * membership, general, security, help, about — with no collapse and no search.
 * Rows whose feature does not exist yet stay out of the registry entirely
 * (「未实现不占位」) and are added by the stage that lands them.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "membership",
    title: (t) => t.settings.groups.membership,
    entries: [
      {
        kind: "page",
        id: "membership",
        label: (t) => t.settings.rows.membership,
        page: "membership",
        value: "membership",
      },
    ],
  },
  {
    id: "general",
    title: (t) => t.settings.groups.general,
    entries: [
      {
        kind: "page",
        id: "storage",
        label: (t) => t.settings.storage.title,
        page: "storage",
      },
    ],
  },
  {
    id: "security",
    title: (t) => t.settings.groups.security,
    entries: [
      {
        kind: "page",
        id: "security",
        label: (t) => t.settings.security,
        page: "security",
      },
      {
        // S2 moves Log out onto the account page; it stays here until then so
        // the app is never left without a way to sign out.
        kind: "action",
        id: "logout",
        label: (t) => t.settings.logout,
        action: "logout",
        requiresSession: true,
      },
    ],
  },
  {
    id: "help",
    title: (t) => t.settings.groups.help,
    entries: [
      {
        kind: "external",
        id: "support",
        label: (t) => t.settings.rows.support,
        href: SUPPORT_CONTACTS.supportUrl,
        value: new URL(SUPPORT_CONTACTS.supportUrl).host,
      },
      {
        kind: "external",
        id: "reportAbuse",
        label: (t) => t.settings.rows.reportAbuse,
        href: `mailto:${SUPPORT_CONTACTS.abuseEmail}?subject=Abuse%20report`,
        value: SUPPORT_CONTACTS.abuseEmail,
      },
      {
        kind: "document",
        id: "communityReporting",
        label: (t) => t.settings.rows.communityReporting,
        doc: "communityReporting",
      },
    ],
  },
  {
    id: "about",
    title: (t) => t.settings.groups.about,
    entries: [
      {
        kind: "page",
        id: "about",
        label: (t) => t.settings.rows.about,
        page: "about",
        value: "version",
      },
    ],
  },
];
