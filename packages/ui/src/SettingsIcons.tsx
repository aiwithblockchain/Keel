export type SettingsIconName =
  | "sun"
  | "moon"
  | "monitor"
  | "storage"
  | "permissions"
  | "lock"
  | "mail"
  | "timer"
  | "blocked"
  | "support"
  | "flag"
  | "megaphone"
  | "document"
  | "privacy"
  | "info"
  | "flask"
  | "biometric"
  | "hourglass"
  | "key"
  | "alert"
  | "award"
  | "compass"
  | "tag";

/** Maps a Settings root entry id to its row glyph; membership keeps VipIcon. */
export function settingsEntryIcon(id: string): SettingsIconName {
  switch (id) {
    case "appearance":
      return "sun";
    case "storage":
      return "storage";
    case "permissions":
      return "permissions";
    case "security":
      return "lock";
    case "autoDecrypt":
      return "mail";
    case "disappearing":
      return "timer";
    case "blocked":
      return "blocked";
    case "support":
      return "support";
    case "reportAbuse":
      return "flag";
    case "communityReporting":
      return "megaphone";
    case "terms":
      return "document";
    case "privacy":
      return "privacy";
    case "about":
      return "info";
    case "demoMode":
      return "flask";
    default:
      return "info";
  }
}

export function SettingsRowIcon({ name }: { name: SettingsIconName }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {name === "sun" ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6" />
        </>
      ) : name === "moon" ? (
        <path d="M19.5 14.8A8 8 0 0 1 9.2 4.5a8 8 0 1 0 10.3 10.3z" />
      ) : name === "monitor" ? (
        <>
          <rect x="3" y="4.5" width="18" height="12" rx="2" />
          <path d="M8.5 20h7M12 16.5V20" />
        </>
      ) : name === "storage" ? (
        <>
          <ellipse cx="12" cy="5.5" rx="7.5" ry="2.5" />
          <path d="M4.5 5.5v6c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5v-6" />
          <path d="M4.5 11.5v6c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5v-6" />
        </>
      ) : name === "permissions" ? (
        <>
          <path d="M12 3.2l7.2 2.9v5.2c0 4.5-2.9 7.8-7.2 9.2-4.3-1.4-7.2-4.7-7.2-9.2V6.1L12 3.2z" />
          <path d="M8.8 11.8l2.3 2.3 4.2-4.4" />
        </>
      ) : name === "lock" ? (
        <>
          <rect x="4.5" y="10.5" width="15" height="10" rx="2.2" />
          <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
          <path d="M12 14.5v2.5" />
        </>
      ) : name === "mail" ? (
        <>
          <rect x="3" y="5.5" width="18" height="13" rx="2.2" />
          <path d="M3.8 7.2L12 13l8.2-5.8" />
        </>
      ) : name === "timer" ? (
        <>
          <circle cx="12" cy="13.5" r="7.5" />
          <path d="M12 9.5v4l2.7 1.7" />
          <path d="M9.5 2.8h5M12 2.8V6" />
        </>
      ) : name === "blocked" ? (
        <>
          <circle cx="9" cy="7.5" r="3.5" />
          <path d="M2.8 20v-1.3a4 4 0 0 1 4-4h4.4a4 4 0 0 1 4 4V20" />
          <path d="M16.5 9l4.5 4.5M21 9l-4.5 4.5" />
        </>
      ) : name === "support" ? (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="3.6" />
          <path d="M6 6l3.4 3.4M18 6l-3.4 3.4M6 18l3.4-3.4M18 18l-3.4-3.4" />
        </>
      ) : name === "flag" ? (
        <>
          <path d="M5.5 21V3.5" />
          <path d="M5.5 4.5h11.5l-2.2 3.8 2.2 3.8H5.5" />
        </>
      ) : name === "megaphone" ? (
        <>
          <path d="M4 10.2v3.6a1 1 0 0 0 1 1h2.2L14 18.5V5.5L7.2 9.2H5a1 1 0 0 0-1 1z" />
          <path d="M7.8 15.5v3a1.2 1.2 0 0 0 2.1.8l1.1-1.3" />
          <path d="M17 9.5a3.5 3.5 0 0 1 0 5" />
        </>
      ) : name === "document" ? (
        <>
          <path d="M6.5 3.5h7l4 4v13h-11z" />
          <path d="M13.5 3.5v4h4" />
          <path d="M9.3 12h5.4M9.3 15.5h5.4" />
        </>
      ) : name === "privacy" ? (
        <>
          <path d="M3.5 12s3.2-6 8.5-6 8.5 6 8.5 6-3.2 6-8.5 6-8.5-6-8.5-6z" />
          <circle cx="12" cy="12" r="2.8" />
          <path d="M4.5 4.5l15 15" />
        </>
      ) : name === "info" ? (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 11v5" />
          <path d="M12 7.6h.01" />
        </>
      ) : name === "flask" ? (
        <>
          <path d="M9.5 3.5h5" />
          <path d="M10.2 3.5v5L4.8 17.8A1.5 1.5 0 0 0 6.2 20h11.6a1.5 1.5 0 0 0 1.4-2.2L13.8 8.5v-5" />
          <path d="M7.6 15h8.8" />
        </>
      ) : name === "biometric" ? (
        <>
          <path d="M4 8V6.5A2.5 2.5 0 0 1 6.5 4H8" />
          <path d="M16 4h1.5A2.5 2.5 0 0 1 20 6.5V8" />
          <path d="M20 16v1.5a2.5 2.5 0 0 1-2.5 2.5H16" />
          <path d="M8 20H6.5A2.5 2.5 0 0 1 4 17.5V16" />
          <path d="M9 9.5h.01M15 9.5h.01" />
          <path d="M9.2 14.3c1.6 1.4 4 1.4 5.6 0" />
        </>
      ) : name === "hourglass" ? (
        <>
          <path d="M7 3.5h10M7 20.5h10" />
          <path d="M8 3.5c0 4.2 4 5.2 4 8.5s-4 4.3-4 8.5" />
          <path d="M16 3.5c0 4.2-4 5.2-4 8.5s4 4.3 4 8.5" />
        </>
      ) : name === "key" ? (
        <>
          <circle cx="7.5" cy="15.5" r="4" />
          <path d="M10.5 12.5L20 3" />
          <path d="M15.5 7.5l2.5 2.5" />
          <path d="M18 5l2 2" />
        </>
      ) : name === "alert" ? (
        <>
          <path d="M12 4l8.6 15H3.4z" />
          <path d="M12 9.5v4.2" />
          <path d="M12 16.6h.01" />
        </>
      ) : name === "award" ? (
        <>
          <circle cx="12" cy="9" r="5" />
          <path d="M8.6 13l-1.1 7 4.5-2.4 4.5 2.4-1.1-7" />
        </>
      ) : name === "compass" ? (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M15.4 8.6l-1.9 4.9-4.9 1.9 1.9-4.9z" />
        </>
      ) : (
        <>
          <path d="M4 4.5h7.2l8.8 8.8-7.2 7.2L4 11.7z" />
          <circle cx="7.6" cy="8.1" r="1" fill="currentColor" stroke="none" />
        </>
      )}
    </svg>
  );
}
