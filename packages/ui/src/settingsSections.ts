import type { Strings } from "./i18n.ts";
import type { SettingsPage } from "./settingsBack.ts";

/**
 * Operator contact points, kept in one place. TODO(operator): replace these
 * placeholder values with the final support/abuse mailboxes and support page
 * before release.
 */
export const SUPPORT_CONTACTS = {
  supportEmail: "support@example.com",
  abuseEmail: "abuse@example.com",
  supportUrl: "https://example.com/support",
} as const;

/** In-app documents reachable from Settings (legal placeholders for now). */
export type SettingsDocument =
  | "terms"
  | "privacy"
  | "communityGuidelines"
  | "licenses"
  | "productBoundary"
  | "howReportingWorks";

/** Rows either open a page, run an action, open a link, or wait. */
export type SettingsEntry =
  | {
      kind: "page";
      id: string;
      label: (t: Strings) => string;
      page: SettingsPage;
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
    }
  | {
      kind: "document";
      id: string;
      label: (t: Strings) => string;
      doc: SettingsDocument;
    }
  | {
      /** Static informational row; the value is filled in by the screen. */
      kind: "version";
      id: string;
      label: (t: Strings) => string;
    }
  | {
      /** No backend yet: the row renders disabled with a Coming later tag. */
      kind: "pending";
      id: string;
      label: (t: Strings) => string;
    };

export type SettingsSectionId =
  | "general"
  | "security"
  | "notifications"
  | "membership"
  | "help"
  | "about";

export interface SettingsSection {
  id: SettingsSectionId;
  title: (t: Strings) => string;
  entries: readonly SettingsEntry[];
}

/**
 * Settings root registry (design §6.2). The order is fixed — general,
 * security, notifications, membership, help, about — and there is no seventh
 * group, no collapse and no search. Rows without a backend stay registered as
 * pending so they neither vanish nor become dead links.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "general",
    title: (t) => t.settings.groups.general,
    entries: [
      {
        kind: "pending",
        id: "appearance",
        label: (t) => t.settings.rows.appearance,
      },
      {
        kind: "pending",
        id: "disappearing",
        label: (t) => t.settings.rows.disappearing,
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
        kind: "action",
        id: "logout",
        label: (t) => t.settings.logout,
        action: "logout",
        requiresSession: true,
      },
    ],
  },
  {
    id: "notifications",
    title: (t) => t.settings.groups.notifications,
    entries: [
      {
        kind: "pending",
        id: "push",
        label: (t) => t.settings.rows.push,
      },
      {
        kind: "pending",
        id: "preview",
        label: (t) => t.settings.rows.preview,
      },
      {
        kind: "pending",
        id: "sound",
        label: (t) => t.settings.rows.sound,
      },
    ],
  },
  {
    id: "membership",
    title: (t) => t.settings.groups.membership,
    entries: [
      {
        kind: "pending",
        id: "membership",
        label: (t) => t.settings.rows.membership,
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
      },
      {
        kind: "external",
        id: "reportAbuse",
        label: (t) => t.settings.rows.reportAbuse,
        href: `mailto:${SUPPORT_CONTACTS.abuseEmail}`,
      },
      {
        kind: "document",
        id: "communityGuidelines",
        label: (t) => t.settings.rows.communityGuidelines,
        doc: "communityGuidelines",
      },
      {
        kind: "document",
        id: "howReportingWorks",
        label: (t) => t.settings.rows.howReportingWorks,
        doc: "howReportingWorks",
      },
    ],
  },
  {
    id: "about",
    title: (t) => t.settings.groups.about,
    entries: [
      {
        kind: "version",
        id: "version",
        label: (t) => t.settings.rows.version,
      },
      {
        kind: "document",
        id: "terms",
        label: (t) => t.settings.rows.terms,
        doc: "terms",
      },
      {
        kind: "document",
        id: "privacy",
        label: (t) => t.settings.rows.privacy,
        doc: "privacy",
      },
      {
        kind: "document",
        id: "licenses",
        label: (t) => t.settings.rows.licenses,
        doc: "licenses",
      },
      {
        kind: "document",
        id: "productBoundary",
        label: (t) => t.settings.rows.productBoundary,
        doc: "productBoundary",
      },
      // Demo mode belongs to the demo package only (§6.2). No build flag
      // exists yet, so production registers no row at all.
    ],
  },
];
