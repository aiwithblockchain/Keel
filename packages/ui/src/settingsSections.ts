import {
  MESSAGE_EXPIRY_3D_SECS as CONTRACT_MESSAGE_EXPIRY_3D_SECS,
  MESSAGE_EXPIRY_NEXT_LOGIN,
  type BiometryKind,
  type PermissionState,
  type PlatformAdapter,
  type PlatformKind,
  type PushState,
} from "@keel/contracts";

import type { Strings } from "./i18n.ts";
import type { SettingsPage } from "./settingsBack.ts";
import type { ThemePreference } from "./theme.ts";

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
      /** A right-aligned value the screen resolves (version, membership, counts, permission state). */
      value?: "version" | "membership" | "blocked" | "notifications";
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
    }
  | {
      /** Opens a self-contained Quiet Dock panel (no page navigation). */
      kind: "expiry";
      id: string;
      label: (t: Strings) => string;
    };

export type SettingsSectionId =
  | "general"
  | "security"
  | "membership"
  | "help";

export interface SettingsSection {
  id: SettingsSectionId;
  title: (t: Strings) => string;
  entries: readonly SettingsEntry[];
}

/** Appearance entry, theme bootstrap, and shell chrome ship together in phase C4. */
export const APPEARANCE_SETTING_ENABLED = true;

export interface AppearanceOption {
  value: ThemePreference;
  label: (t: Strings) => string;
}

export const APPEARANCE_OPTIONS: readonly AppearanceOption[] = [
  { value: "system", label: (t) => t.settings.appearance.system },
  { value: "light", label: (t) => t.settings.appearance.light },
  { value: "dark", label: (t) => t.settings.appearance.dark },
];

const APPEARANCE_ENTRY: SettingsEntry = {
  kind: "page",
  id: "appearance",
  label: (t) => t.settings.appearance.title,
  page: "appearance",
};

/**
 * Settings root registry (design §6.2, 2026-12-16 four groups). The order is
 * fixed — Membership → General → Security → Help & legal — with no collapse
 * and no search. Rows whose feature does not exist yet stay out of the
 * registry entirely (「未实现不占位」) and are added by the stage that lands
 * them.
 */
const BASE_SETTINGS_SECTIONS: readonly SettingsSection[] = [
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
        id: "notifications",
        label: (t) => t.settings.groups.notifications,
        page: "notifications",
        value: "notifications",
      },
      {
        kind: "page",
        id: "storage",
        label: (t) => t.settings.storage.title,
        page: "storage",
      },
      {
        kind: "page",
        id: "permissions",
        label: (t) => t.settings.permissions,
        page: "permissions",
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
        label: (t) => t.settings.lockPassword,
        page: "security",
      },
      {
        kind: "expiry",
        id: "disappearing",
        label: (t) => t.settings.disappearing.title,
      },
      {
        kind: "page",
        id: "blocked",
        label: (t) => t.settings.blockedAccounts,
        page: "blocked",
        value: "blocked",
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
        kind: "page",
        id: "about",
        label: (t) => t.settings.rows.about,
        page: "about",
        value: "version",
      },
    ],
  },
];

/** The shipped registry; Appearance joins General once its switch is open. */
export function buildSettingsSections(
  appearanceEnabled: boolean = APPEARANCE_SETTING_ENABLED,
): readonly SettingsSection[] {
  if (!appearanceEnabled) {
    return BASE_SETTINGS_SECTIONS;
  }
  return BASE_SETTINGS_SECTIONS.map((section) =>
    section.id === "general"
      ? { ...section, entries: [APPEARANCE_ENTRY, ...section.entries] }
      : section,
  );
}

export const SETTINGS_SECTIONS: readonly SettingsSection[] =
  buildSettingsSections();

/** Supported `messageExpirySecs` values; other values are unknown. */
export const MESSAGE_EXPIRY_NEXT_LOGIN_SECS = MESSAGE_EXPIRY_NEXT_LOGIN;
export const MESSAGE_EXPIRY_24H_SECS = 86_400;
export const MESSAGE_EXPIRY_3D_SECS = CONTRACT_MESSAGE_EXPIRY_3D_SECS;
export const MESSAGE_EXPIRY_7D_SECS = 604_800;

export interface MessageExpiryOption {
  secs: number | null;
  label: (t: Strings) => string;
}

/** Single source of truth for the panel options and row/menu labels. */
export const MESSAGE_EXPIRY_OPTIONS: readonly MessageExpiryOption[] = [
  { secs: null, label: (t) => t.settings.disappearing.off },
  {
    secs: MESSAGE_EXPIRY_NEXT_LOGIN_SECS,
    label: (t) => t.settings.disappearing.nextSignIn,
  },
  {
    secs: MESSAGE_EXPIRY_24H_SECS,
    label: (t) => t.settings.disappearing.day1,
  },
  {
    secs: MESSAGE_EXPIRY_3D_SECS,
    label: (t) => t.settings.disappearing.days3,
  },
  {
    secs: MESSAGE_EXPIRY_7D_SECS,
    label: (t) => t.settings.disappearing.days7,
  },
];

export type MessageExpirySetting = number | null | "unknown" | undefined;

/**
 * Maps a raw `messageExpirySecs` read from settings onto a known value, Off
 * (`null`) or `"unknown"`. Unknown/invalid values never masquerade as Off.
 */
export function normalizeMessageExpirySetting(
  value: unknown,
): number | null | "unknown" {
  if (value === null) {
    return null;
  }
  for (const option of MESSAGE_EXPIRY_OPTIONS) {
    if (option.secs !== null && value === option.secs) {
      return option.secs;
    }
  }
  return "unknown";
}

/** Empty for unread/unknown values so the row never shows a wrong state. */
export function messageExpiryLabel(
  value: MessageExpirySetting,
  t: Strings,
): string {
  const option = MESSAGE_EXPIRY_OPTIONS.find((item) => item.secs === value);
  return option ? option.label(t) : "";
}

/**
 * Normalize the shell's optional biometric modality. Missing, failed, unknown
 * and `"none"` values all become `"none"`; only the fixed contract literals
 * `"face"` and `"touch"` pass through.
 */
export function normalizeBiometryKind(value: unknown): BiometryKind {
  return value === "face" || value === "touch" ? value : "none";
}

/**
 * Reads the shell's biometric modality without ever rejecting: a missing
 * method, a synchronous throw or a rejected promise falls back to `"none"`.
 */
export async function readBiometryKind(
  platform: Pick<PlatformAdapter, "getBiometryKind">,
): Promise<BiometryKind> {
  try {
    return normalizeBiometryKind(await platform.getBiometryKind?.());
  } catch {
    return "none";
  }
}

/**
 * The biometric row names the device's own unlock feature (design §6.3);
 * Touch ID and Windows Hello machines get their own copy. On iOS only an
 * explicit `"touch"` switches away from Face ID; missing, failed, `"none"` and
 * `"face"` all keep the existing iOS Face ID copy. Android and desktop keep
 * their existing labels regardless of the reported modality.
 */
export function biometryLabel(
  kind: PlatformKind,
  t: Strings,
  biometry: BiometryKind | null = null,
): string {
  switch (kind) {
    case "ios":
      return normalizeBiometryKind(biometry) === "touch"
        ? t.settings.biometryTouchId
        : t.settings.biometryIos;
    case "android":
      return t.settings.biometryAndroid;
    case "macos":
      return t.settings.biometryMacos;
    case "windows":
      return t.settings.biometryWindows;
    default:
      return t.settings.biometry;
  }
}

/**
 * The notifications page shows one row, so the state maps to a single row
 * kind (S4). `limited` counts as on (iOS provisional delivery), `unknown`
 * opens system settings, and a missing or unsupported state is unavailable.
 */
export type NotificationRowKind =
  | "on"
  | "request"
  | "open"
  | "systemOff"
  | "unavailable";

export function notificationRowKind(
  state: PermissionState | null,
): NotificationRowKind {
  if (state === null || !state.supported) {
    return "unavailable";
  }
  switch (state.status) {
    case "granted":
    case "limited":
      return "on";
    case "notDetermined":
      return "request";
    case "unknown":
      return "open";
    default:
      return "systemOff";
  }
}

/** The root row's value; `open` (unknown) and `unavailable` stay blank. */
export function notificationRootValue(
  kind: NotificationRowKind,
  t: Strings,
): string | undefined {
  switch (kind) {
    case "on":
      return t.settings.notificationsPage.on;
    case "request":
      return t.settings.notificationsPage.notAsked;
    case "systemOff":
      return t.settings.notificationsPage.systemOff;
    case "open":
    case "unavailable":
      return undefined;
  }
}

/**
 * Root row value when the optional push commands are available. System denial
 * outranks app-level intent because no alert can arrive while OS permission is
 * denied.
 */
export function pushRootValue(
  push: PushState | null,
  t: Strings,
): string | undefined {
  if (push === null) {
    return undefined;
  }
  switch (push.permission) {
    case "denied":
      return t.settings.notificationsPage.systemOff;
    case "granted":
      return push.enabled
        ? t.settings.notificationsPage.on
        : t.settings.notificationsPage.off;
    case "undetermined":
      return push.enabled
        ? t.settings.notificationsPage.notAsked
        : t.settings.notificationsPage.off;
  }
}
