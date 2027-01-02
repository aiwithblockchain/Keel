import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  AUTO_LOCK_MINUTES_OPTIONS,
  type AppSettingsTarget,
  type AutoLockMinutes,
  type BiometryKind,
  type CommandError,
  type PermissionState,
  type ProfileGetResponse,
  type PushState,
  type VaultStatus,
} from "@keel/contracts";

import type { DocContent, Strings } from "./i18n.ts";
import { resolveLocale } from "./i18n.ts";
import { bindAutoDecryptSetting } from "./delayedDecrypt/index.ts";
import { AccountDeletionPage } from "./AccountDeletionPage.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { AvatarImage } from "./AvatarImage.tsx";
import { BackIcon, VipIcon } from "./NavIcons.tsx";
import { SettingsRowIcon, settingsEntryIcon } from "./SettingsIcons.tsx";
import { BlockedAccounts } from "./BlockedAccounts.tsx";
import { mergeBlockedRows } from "./blockedAccounts.ts";
import { shortAddress } from "./chats.ts";
import { ExportSecretPage } from "./ExportSecretPage.tsx";
import { useMembership, useMembershipController } from "./CoreProvider.tsx";
import { DemoModePage } from "./demo/DemoModePage.tsx";
import { demoSettingsEntry } from "./demo/demoSection.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import { useMenuKeyboard } from "./menuKeyboard.ts";
import {
  demoBlocked,
  resetDemoData,
  subscribeDemo,
} from "./demo/demoStore.ts";
import { MembershipPage } from "./MembershipPage.tsx";
import { readOnline } from "./accountDeletion.ts";
import {
  formatMembershipDate,
  membershipStrings,
} from "./membershipI18n.ts";
import {
  canPurchaseMembership,
  membershipProductsView,
} from "./membershipPurchase.ts";
import { membershipPhase, membershipTopState } from "./membershipState.ts";
import { PasswordInput } from "./PasswordInput.tsx";
import { usePlatform } from "./PlatformProvider.tsx";
import {
  reconcileWeakPromptKind,
  supportsPushControls,
  weakPromptAllowsRetry,
  type PushPromptController,
  type WeakPromptKind,
} from "./pushPrompt.ts";
import {
  buildPermissionCenterRows,
  isPermissionOn,
  isPermissionRowClickable,
  permissionDisplayStatus,
  permissionNameKey,
  permissionReadKinds,
  NOTIFICATION_PROMPT_DISMISSED,
  permissionRowDecision,
  withPushNotificationStatus,
  type PermissionCenterRow,
  type PermissionRowKind,
} from "./permissionCenter.ts";
import {
  settingsBackAction,
  subscribeSettingsBack,
  type SettingsPage,
} from "./settingsBack.ts";
import { copyAddressText } from "./settingsAddress.ts";
import { formatVersionLabel } from "./versionLabel.ts";
import {
  APPEARANCE_OPTIONS,
  biometryLabel,
  MESSAGE_EXPIRY_OPTIONS,
  readBiometryKind,
  messageExpiryLabel,
  normalizeMessageExpirySetting,
  SETTINGS_SECTIONS,
  SUPPORT_CONTACTS,
  type MessageExpirySetting,
  type SettingsDocument,
} from "./settingsSections.ts";
import { useSessionView } from "./sessionState.ts";
import { StoragePage } from "./StoragePage.tsx";
import {
  readThemePreference,
  setThemePreference,
  type ThemePreference,
} from "./theme.ts";
import type { VaultCoreClient } from "./types.ts";
import {
  validateDuressEnable,
  validatePasswordChange,
  vaultCommandError,
  vaultFormProblemMessage,
} from "./vaultForms.ts";

// Host-injected demo-build flag; see AppTabs for the declaration rationale.
declare const __KEEL_DEMO__: boolean;

type GlyphName =
  | "bell"
  | "network"
  | "mic"
  | "camera"
  | "face"
  | "check"
  | "help"
  | "chevron"
  | "spinner";

function PermissionGlyph({ name }: { name: GlyphName }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {name === "bell" ? (
        <>
          <path d="M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
          <path d="M10 21h4" />
        </>
      ) : name === "network" ? (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M3.5 12h17M12 3.5c2.8 2.3 4.2 5.1 4.2 8.5s-1.4 6.2-4.2 8.5c-2.8-2.3-4.2-5.1-4.2-8.5S9.2 5.8 12 3.5Z" />
        </>
      ) : name === "mic" ? (
        <>
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0" />
          <path d="M12 18v3" />
          <path d="M8 21h8" />
        </>
      ) : name === "camera" ? (
        <>
          <path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
          <circle cx="12" cy="13.5" r="3.5" />
        </>
      ) : name === "face" ? (
        <>
          <path d="M4 8V6a2 2 0 0 1 2-2h2" />
          <path d="M16 4h2a2 2 0 0 1 2 2v2" />
          <path d="M20 16v2a2 2 0 0 1-2 2h-2" />
          <path d="M8 20H6a2 2 0 0 1-2-2v-2" />
          <circle cx="9" cy="10" r="1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="10" r="1" fill="currentColor" stroke="none" />
          <path d="M9 15c1.5 1.4 4.5 1.4 6 0" />
        </>
      ) : name === "check" ? (
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      ) : name === "help" ? (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M9.8 9.2a2.4 2.4 0 1 1 3.4 2.2c-.8.4-1.2.9-1.2 1.8" />
          <circle cx="12" cy="16.8" r=".8" fill="currentColor" stroke="none" />
        </>
      ) : name === "chevron" ? (
        <path d="M9 6l6 6-6 6" />
      ) : (
        <path d="M12 3a9 9 0 1 0 9 9" />
      )}
    </svg>
  );
}

function permissionRowGlyph(kind: PermissionRowKind): GlyphName {
  switch (kind) {
    case "notifications":
      return "bell";
    case "network":
      return "network";
    case "microphone":
      return "mic";
    case "camera":
      return "camera";
    case "faceId":
      return "face";
  }
}

/**
 * Minimal Settings surface for B1. The full account/notification/membership
 * information architecture is a later work item; this file only adds the
 * Settings root and the Lock & password page that hosts biometrics,
 * auto-lock, password change and the duress password.
 */
export function SettingsScreen({
  core,
  t,
  status,
  onStatus,
  onBack,
  onBackAtRoot,
  onAccountDeleted,
  onLocked,
  appVersion = "0.0.0",
  appBuild,
  membershipEntry = null,
  pushPrompt = null,
  active = true,
  onEdgeSwipeSubpageChange,
  onAccountDeletingChange,
}: {
  core: VaultCoreClient;
  t: Strings;
  status: VaultStatus | null;
  onStatus: (status: VaultStatus) => void;
  onBack: () => void;
  /**
   * System back at the Settings root. The tab shell returns false on the
   * second press so the native side can exit; a standalone host omits it.
   */
  onBackAtRoot?: () => boolean;
  /** The account was erased; the app resets to onboarding. */
  onAccountDeleted: () => void;
  /** Lock now succeeded; show the lock screen even if no event arrives. */
  onLocked?: () => void;
  /** Shown as the About › Version value; supplied by the host, never typed. */
  appVersion?: string;
  /** Optional build number rendered as `version (build)` next to it. */
  appBuild?: string;
  /**
   * Paywall navigation entry: a fresh token opens the membership subpage once;
   * duplicate renders/remounts never replay an already consumed token.
   */
  membershipEntry?: { token: number } | null;
  /** Shared D31 push controls; absent means the shell has no push commands. */
  pushPrompt?: PushPromptController | null;
  /** Settings tab is the visible surface; hidden tabs never claim weak prompts. */
  active?: boolean;
  /**
   * Reports whether a Settings subpage (anything but root) is showing; the
   * shell uses it for edge-swipe scope and mobile tab bar visibility.
   */
  onEdgeSwipeSubpageChange?: (subpage: boolean) => void;
  /** Mirrors the account-deletion page being open for cross-tab request gating. */
  onAccountDeletingChange?: (deleting: boolean) => void;
}) {
  const versionLabel = formatVersionLabel(appVersion, appBuild);
  const [page, setPage] = useState<SettingsPage>("root");
  const autoDecryptSetting = useMemo(
    () => bindAutoDecryptSetting(core),
    [core],
  );
  const autoDecryptState = useSyncExternalStore(
    (listener) => autoDecryptSetting.subscribe(listener),
    () => autoDecryptSetting.getState(),
    () => autoDecryptSetting.getState(),
  );
  const autoDecryptOn =
    autoDecryptState.loaded &&
    autoDecryptState.enabled &&
    !autoDecryptState.readFailed;
  // Until the persisted value lands the row shows off; block taps so a
  // pre-load click cannot cancel the read and overwrite the stored setting.
  const autoDecryptBusy =
    !autoDecryptState.loaded || autoDecryptState.saving;
  const autoDecryptErrorText = autoDecryptState.saveFailed
    ? t.settings.autoDecrypt.saveFailed
    : autoDecryptState.readFailed
      ? t.settings.autoDecrypt.readFailed
      : "";
  const onEdgeSwipeSubpageChangeRef = useRef(onEdgeSwipeSubpageChange);
  onEdgeSwipeSubpageChangeRef.current = onEdgeSwipeSubpageChange;
  const onAccountDeletingChangeRef = useRef(onAccountDeletingChange);
  onAccountDeletingChangeRef.current = onAccountDeletingChange;
  useEffect(() => {
    onEdgeSwipeSubpageChangeRef.current?.(page !== "root");
  }, [page]);
  useEffect(
    () => () => {
      onEdgeSwipeSubpageChangeRef.current?.(false);
    },
    [],
  );
  const [themePreference, setThemePreferenceState] =
    useState<ThemePreference>(() => readThemePreference());
  const [exportOpen, setExportOpen] = useState(false);
  const exportOpenRef = useRef(false);
  exportOpenRef.current = exportOpen;
  const [current, setCurrent] = useState<VaultStatus | null>(status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [askingPassword, setAskingPassword] = useState(false);
  const [askingDuress, setAskingDuress] = useState(false);
  const [password, setPassword] = useState("");
  const bioSwitchRef = useRef<HTMLButtonElement | null>(null);
  const bioDialogRef = useRef<HTMLDivElement | null>(null);
  const askingPasswordRef = useRef(false);
  useEffect(() => {
    askingPasswordRef.current = askingPassword;
  }, [askingPassword]);
  useDialogFocus(askingPassword, bioDialogRef, () =>
    closeBiometricDialog(),
  );
  const duressRowRef = useRef<HTMLButtonElement | null>(null);
  const duressDialogRef = useRef<HTMLDivElement | null>(null);
  const askingDuressRef = useRef(false);
  useEffect(() => {
    askingDuressRef.current = askingDuress;
  }, [askingDuress]);
  useDialogFocus(askingDuress, duressDialogRef, () => closeDuressDialog());
  // Auto-lock is read from settings and written on choice; `null` until the
  // first read lands, so the row never shows a value we did not get back.
  const [autoLock, setAutoLock] = useState<AutoLockMinutes | null>(null);
  const [autoLockError, setAutoLockError] = useState("");
  const [autoLockBusy, setAutoLockBusy] = useState(false);
  const [askingAutoLock, setAskingAutoLock] = useState(false);
  const autoLockRowRef = useRef<HTMLButtonElement | null>(null);
  const autoLockDialogRef = useRef<HTMLDivElement | null>(null);
  const askingAutoLockRef = useRef(false);
  useEffect(() => {
    askingAutoLockRef.current = askingAutoLock;
  }, [askingAutoLock]);
  useDialogFocus(askingAutoLock, autoLockDialogRef, () =>
    closeAutoLockDialog(),
  );
  // Disappearing messages is the app-wide default written to
  // `messageExpirySecs`: Off (null) / Next sign-in (0) / 1 day / 3 days /
  // 7 days. NL-3 UI batch: 0 is a valid local-only setting and must never be
  // truthy-checked or shown as an expiry timestamp; next sign-in clears local
  // message content on the next cold start/sign-in while keeping the
  // conversation list. `undefined` means the first read is still in flight; an
  // unreadable or invalid value stays `"unknown"` so no option is highlighted
  // and the row is blank.
  const [messageExpiry, setMessageExpiry] = useState<MessageExpirySetting>(
    undefined,
  );
  const [expiryError, setExpiryError] = useState("");
  const [expiryBusy, setExpiryBusy] = useState(false);
  const [askingExpiry, setAskingExpiry] = useState(false);
  const expiryRowRef = useRef<HTMLButtonElement | null>(null);
  const expiryDialogRef = useRef<HTMLDivElement | null>(null);
  const expiryMenuRef = useRef<HTMLDivElement | null>(null);
  const askingExpiryRef = useRef(false);
  const expiryBusyRef = useRef(false);
  const expiryReadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    askingExpiryRef.current = askingExpiry;
  }, [askingExpiry]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const expiryLoading = messageExpiry === undefined;
  const expiryErrorText =
    expiryError ||
    (messageExpiry === "unknown" ? t.settings.disappearing.readFailed : "");
  useDialogFocus(
    askingExpiry,
    expiryDialogRef,
    () => requestCloseExpiryDialog(),
    '[role="menuitemradio"][aria-checked="true"]:not([disabled])',
  );
  useMenuKeyboard(askingExpiry, expiryMenuRef, requestCloseExpiryDialog);
  useEffect(() => {
    if (!askingExpiry || messageExpiry === undefined) {
      return;
    }
    const menu = expiryMenuRef.current;
    if (!menu) {
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && menu.contains(active)) {
      return;
    }
    const target =
      menu.querySelector<HTMLElement>(
        '[role="menuitemradio"][aria-checked="true"]:not([disabled])',
      ) ??
      menu.querySelector<HTMLElement>(
        '[role="menuitemradio"]:not([disabled])',
      );
    target?.focus();
  }, [askingExpiry, messageExpiry]);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [duressPassword, setDuressPassword] = useState("");
  const [duressConfirm, setDuressConfirm] = useState("");
  const [doc, setDoc] = useState<SettingsDocument | null>(null);
  const [link, setLink] = useState<{ href: string; label: string } | null>(null);
  const [linkCopy, setLinkCopy] = useState<"" | "copied" | "failed">("");
  const docRef = useRef<SettingsDocument | null>(null);
  const linkRef = useRef<{ href: string; label: string } | null>(null);
  const docDialogRef = useRef<HTMLDivElement | null>(null);
  const linkDialogRef = useRef<HTMLDivElement | null>(null);
  /** The row that opened the current sheet; focus returns here on close. */
  const sheetReturnRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    docRef.current = doc;
  }, [doc]);

  useEffect(() => {
    linkRef.current = link;
  }, [link]);

  // The doc and link sheets get the same focus trap, Escape handling and
  // focus restoration as the other dialogs.
  useDialogFocus(doc !== null, docDialogRef, closeDoc);
  useDialogFocus(link !== null, linkDialogRef, closeLink);

  const platform = usePlatform();
  // Default to Face ID (the existing iOS copy) until the shell answers, so a
  // missing/failed read never flashes a different label. Late results after
  // unmount or a platform change are ignored.
  const [biometryKind, setBiometryKind] = useState<BiometryKind>("none");
  useEffect(() => {
    let alive = true;
    setBiometryKind("none");
    void readBiometryKind(platform)
      .then((kind) => {
        if (alive) {
          setBiometryKind(kind);
        }
      })
      .catch(() => {
        if (alive) {
          setBiometryKind("none");
        }
      });
    return () => {
      alive = false;
    };
  }, [platform]);
  const pageRef = useRef<SettingsPage>(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);
  const securityReturnRef = useRef<SettingsPage>("root");

  const lastMembershipTokenRef = useRef<number | null>(null);
  const pendingMembershipFocusRef = useRef(false);
  const settingsTitleRef = useRef<HTMLSpanElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  // All Settings pages share one .content scroller; a short subpage clamps its
  // scrollTop to 0, so each page remembers where the reader left it.
  const pageScrollRef = useRef<Partial<Record<SettingsPage, number>>>({});
  const showPage = useCallback((next: SettingsPage) => {
    const scroller = contentRef.current;
    if (scroller) {
      pageScrollRef.current[pageRef.current] = scroller.scrollTop;
    }
    setPage(next);
  }, []);
  useLayoutEffect(() => {
    const scroller = contentRef.current;
    if (scroller) {
      scroller.scrollTop = pageScrollRef.current[page] ?? 0;
    }
  }, [page]);
  useEffect(() => {
    const token = membershipEntry?.token;
    if (token === undefined || lastMembershipTokenRef.current === token) {
      return;
    }
    lastMembershipTokenRef.current = token;
    setAskingPassword(false);
    setPassword("");
    setError("");
    pendingMembershipFocusRef.current = true;
    showPage("membership");
  }, [membershipEntry?.token, showPage]);
  useEffect(() => {
    if (page !== "membership" || !pendingMembershipFocusRef.current) {
      return;
    }
    pendingMembershipFocusRef.current = false;
    settingsTitleRef.current?.focus();
  }, [membershipEntry?.token, page]);

  useEffect(() => {
    if (page !== "account") {
      setAccountDeleting(false);
    }
  }, [page]);
  const [permissions, setPermissions] = useState<PermissionState[] | null>(
    null,
  );
  const [permissionError, setPermissionError] = useState("");
  const permissionErrorSourceRef = useRef<"none" | "read" | "action">("none");
  const clearPermissionError = useCallback(() => {
    permissionErrorSourceRef.current = "none";
    setPermissionError("");
  }, []);
  const [permissionBusyKind, setPermissionBusyKind] =
    useState<PermissionRowKind | null>(null);
  const [permissionBanner, setPermissionBanner] = useState<{
    tone: "success" | "neutral" | "busy";
    text: string;
  } | null>(null);
  const [permissionPulseKind, setPermissionPulseKind] =
    useState<PermissionRowKind | null>(null);
  const [pushError, setPushError] = useState("");
  const [pushWeakKind, setPushWeakKind] = useState<WeakPromptKind | null>(
    null,
  );
  const [pushWeakBusy, setPushWeakBusy] = useState(false);
  const pushSupported =
    pushPrompt?.supported === true && supportsPushControls(core);
  const pushState: PushState | null = pushSupported
    ? (pushPrompt?.push ?? null)
    : null;
  const pushStateRef = useRef<PushState | null>(pushState);
  pushStateRef.current = pushState;
  const pushRefreshFailed = pushPrompt?.refreshFailed === true;
  const pushRefresh = pushPrompt?.refresh;
  const pushClaimWeakRef = useRef(pushPrompt?.claimWeakPrompt);
  pushClaimWeakRef.current = pushPrompt?.claimWeakPrompt;
  // The blocked row shows a count; a failed read leaves the value blank
  // instead of surfacing an error on the root (§5.2).
  const [blockedCount, setBlockedCount] = useState<number | undefined>(
    undefined,
  );
  // Own profile: read on the root (the card shows nickname and avatar) and on
  // the account page, replaced by every save's response. `null` while the
  // first read is in flight.
  const [profile, setProfile] = useState<ProfileGetResponse | null>(null);
  const [profileError, setProfileError] = useState("");
  const profileReading = useRef(false);
  const storageBackRef = useRef<(() => boolean) | null>(null);
  const membershipBackRef = useRef<(() => boolean) | null>(null);
  const accountBackRef = useRef<(() => boolean) | null>(null);
  const demoBackRef = useRef<(() => boolean) | null>(null);
  // Restart demo reuses the deletion page (local erase) in demo builds only.
  const [restartOpen, setRestartOpen] = useState(false);
  // The account page swaps its bar title into the delete page's one.
  const [accountDeleting, setAccountDeleting] = useState(false);
  const previousAccountDeletingRef = useRef(accountDeleting);
  useEffect(() => {
    // A remounted Settings instance starts false but must not clear the
    // AppTabs-owned flow: only an actual true→false transition may do that.
    if (previousAccountDeletingRef.current === accountDeleting) {
      return;
    }
    previousAccountDeletingRef.current = accountDeleting;
    onAccountDeletingChangeRef.current?.(accountDeleting);
  }, [accountDeleting]);
  const restartRef = useRef(false);
  useEffect(() => {
    restartRef.current = restartOpen;
  }, [restartOpen]);
  const { address } = useSessionView();
  const membershipStore = useMembership();
  const membershipController = useMembershipController();
  // Re-render on overlay changes too (operation/pending/banner), while the
  // snapshot read below remains the entitlement source.
  useSyncExternalStore(
    membershipStore.subscribe,
    membershipStore.getVersion,
    membershipStore.getVersion,
  );
  const membershipSnapshot = membershipStore.getSnapshot();
  // The root row always names the feature; the value shows the effective
  // entitlement/processing state and date+time (no timezone suffix) while
  // free. Price never appears on the root row.
  const membershipLocale = resolveLocale(
    typeof document !== "undefined" ? document.documentElement.lang : "",
  );
  const membershipT = membershipStrings(membershipLocale);
  const membershipCanPurchase = canPurchaseMembership(platform, core);
  const membershipPhaseNow = membershipPhase(membershipSnapshot, Date.now());
  const membershipChecking = membershipPhaseNow === "unknown";
  const membershipActive = membershipPhaseNow === "active";
  const membershipTop = membershipTopState(membershipStore, Date.now());
  // Shared derived state (probe/conflict aware only where purchases exist;
  // Android falls straight back to the top state).
  const membershipPage = membershipController.pageState(Date.now());
  const membershipProcessing =
    membershipTop === "PROCESSING" || membershipPage === "PROCESSING";
  // A cached expired snapshot must still display CHECKING while the first
  // GET/pending hydrate settles, fails closed, or the iOS ownership probe for
  // a FREE answer has not completed.
  const membershipDisplayChecking =
    membershipChecking ||
    (!membershipActive &&
      !membershipProcessing &&
      (membershipTop === "CHECKING" ||
        membershipTop === "CHECK_FAILED" ||
        (membershipCanPurchase && membershipPage === "CHECKING")));
  const membershipAccountPhase = membershipActive
    ? "active"
    : membershipDisplayChecking
      ? "unknown"
      : membershipPhaseNow;
  const membershipDaysLeft =
    membershipSnapshot && membershipSnapshot.status.until > 0
      ? Math.ceil(
          (membershipSnapshot.status.until - Date.now()) / 86_400_000,
        )
      : 0;
  const membershipDateValue =
    membershipSnapshot && membershipSnapshot.status.until > 0
      ? membershipT.memberUntil(
          formatMembershipDate(
            membershipSnapshot.status.until,
            membershipT.locale,
          ),
        )
      : membershipActive && membershipDaysLeft > 0 && membershipDaysLeft <= 7
        ? membershipT.endsInDays(membershipDaysLeft)
        : "";
  const membershipValue = membershipDisplayChecking
    ? membershipT.checkingValue
    : membershipProcessing
      ? membershipT.processingValue
      : membershipActive && membershipDateValue
        ? membershipDateValue
        : t.settings.account.free;
  const membershipUntilLabel =
    membershipSnapshot && membershipSnapshot.status.until > 0
      ? formatMembershipDate(
          membershipSnapshot.status.until,
          membershipT.locale,
        )
      : undefined;
  const membershipProducts = membershipProductsView(
    membershipController.products,
  );
  const accountMembershipT =
    membershipProcessing && !membershipDisplayChecking && !membershipActive
      ? { ...membershipT, badgeFree: membershipT.badgeProcessing }
      : membershipT;
  const permissionsRef = useRef<PermissionState[] | null>(null);
  const permissionReadRef = useRef<Promise<PermissionState[] | null> | null>(
    null,
  );
  const pendingReturnRef = useRef<{ kind: PermissionRowKind } | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [membershipOnline, setMembershipOnline] = useState(() =>
    readOnline(typeof navigator === "undefined" ? null : navigator),
  );
  useEffect(() => {
    const update = () =>
      setMembershipOnline(
        readOnline(typeof navigator === "undefined" ? null : navigator),
      );
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  useEffect(() => {
    if (page !== "membership" || !membershipCanPurchase) {
      return;
    }
    void membershipController.loadProducts();
  }, [page, membershipCanPurchase, membershipController]);

  // Own profile (§5): read on page open (and on the root, where the account
  // card shows the nickname and avatar); every save replaces it with the
  // kernel's response so a derived avatar or a cleared nickname lands here.
  const loadProfile = useCallback(async () => {
    if (profileReading.current) {
      return;
    }
    profileReading.current = true;
    setProfile(null);
    setProfileError("");
    try {
      setProfile(await core.profileGet());
    } catch {
      setProfileError(t.profile.loadFailed);
    } finally {
      profileReading.current = false;
    }
  }, [core, t]);

  useEffect(() => {
    if (page !== "account" && page !== "root") {
      return;
    }
    void loadProfile();
  }, [page, loadProfile]);

  // Root blocked row (§5.2): local/protection rows first, then network
  // calibration; blank on failure. Never blocks the page and never turns a
  // failed read into a fake zero.
  const blockedReading = useRef(false);
  const blockedRefreshQueued = useRef(false);
  const refreshBlockedCount = useCallback(async () => {
    if (blockedReading.current) {
      blockedRefreshQueued.current = true;
      return;
    }
    blockedReading.current = true;
    try {
      do {
        blockedRefreshQueued.current = false;
        const demo = __KEEL_DEMO__ === true ? demoBlocked() : [];
        let localCount: number | null = null;
        try {
          const local = await core.blockList({ localOnly: true });
          localCount = mergeBlockedRows(local.blocks, demo).length;
          if (localCount > 0) {
            setBlockedCount(localCount);
          }
        } catch {
          localCount = null;
        }
        try {
          const list = await core.blockList();
          setBlockedCount(mergeBlockedRows(list.blocks, demo).length);
        } catch {
          if (localCount === null || localCount === 0) {
            setBlockedCount(undefined);
          }
        }
      } while (blockedRefreshQueued.current);
    } finally {
      blockedReading.current = false;
    }
  }, [core]);

  useEffect(() => {
    if (page !== "root") {
      return;
    }
    void refreshBlockedCount();
  }, [page, refreshBlockedCount]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = core.subscribeUiEvent("relation-updated", () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        void refreshBlockedCount();
      }, 300);
    });
    return () => {
      stop();
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [core, refreshBlockedCount]);

  useEffect(() => {
    if (__KEEL_DEMO__ !== true) {
      return undefined;
    }
    return subscribeDemo(() => {
      void refreshBlockedCount();
    });
  }, [refreshBlockedCount]);

  // A cleared nickname is sent as null, never as an empty string (§4 wire).
  async function saveProfileNickname(nickname: string | null): Promise<void> {
    setProfile(await core.profileSet({ nickname }));
  }

  async function saveProfileAvatar(avatarId: number): Promise<void> {
    setProfile(await core.profileSet({ avatarId }));
  }

  const triggerPermissionPulse = useCallback((kind: PermissionRowKind) => {
    if (pulseTimerRef.current !== null) {
      clearTimeout(pulseTimerRef.current);
    }
    setPermissionPulseKind(kind);
    pulseTimerRef.current = setTimeout(() => {
      pulseTimerRef.current = null;
      setPermissionPulseKind(null);
    }, 1100);
  }, []);

  const permissionName = useCallback(
    (kind: PermissionRowKind): string => {
      switch (permissionNameKey(kind)) {
        case "notifications":
          return t.permission.notifications;
        case "network":
          return t.permission.network.title;
        case "microphone":
          return t.permission.microphone;
        case "camera":
          return t.permission.camera;
        case "faceId":
          return t.permission.faceId;
        default:
          return t.permission.faceId;
      }
    },
    [t],
  );

  const finishPendingReturn = useCallback(
    (states: readonly PermissionState[], push: PushState | null) => {
      const pending = pendingReturnRef.current;
      if (pending === null) {
        return;
      }
      pendingReturnRef.current = null;
      const effective = withPushNotificationStatus(states, push);
      const state =
        effective.find((item) => item.kind === pending.kind) ?? null;
      const status =
        state === null ? "unknown" : permissionDisplayStatus(state);
      const name = permissionName(pending.kind);
      if (status === "granted") {
        setPermissionBanner({
          tone: "success",
          text: t.permission.banner.returnedAllowed(name),
        });
      } else {
        setPermissionBanner({
          tone: "neutral",
          text: t.permission.banner.returnedStillOff(name),
        });
      }
      triggerPermissionPulse(pending.kind);
    },
    [permissionName, t, triggerPermissionPulse],
  );

  // Reading status never prompts; only an explicit row tap does.
  const refreshPermissions = useCallback((): Promise<
    PermissionState[] | null
  > => {
    if (permissionReadRef.current !== null) {
      return permissionReadRef.current;
    }
    const pending = (async () => {
      try {
        const kinds = permissionReadKinds(platform.kind);
        const next = await Promise.all(
          kinds.map((kind) => platform.getPermission(kind)),
        );
        permissionsRef.current = next;
        setPermissions(next);
        if (permissionErrorSourceRef.current === "read") {
          clearPermissionError();
        }
        return next;
      } catch {
        permissionErrorSourceRef.current = "read";
        setPermissionError(t.settings.permissionReadFailed);
        return null;
      }
    })();
    permissionReadRef.current = pending;
    pending.then(() => {
      if (permissionReadRef.current === pending) {
        permissionReadRef.current = null;
      }
    });
    return pending;
  }, [clearPermissionError, platform, t]);

  useEffect(() => {
    if (page !== "permissions" || !active) {
      setPushWeakKind(null);
      return undefined;
    }
    let cancelled = false;
    const isVisible = () =>
      platform.getAppState() === "active" &&
      (typeof document === "undefined" ||
        document.visibilityState !== "hidden");
    // Entering the page only reads; a foreground return re-reads every
    // permission, the push state, and finishes the pending return banner.
    const read = async () => {
      const nextPermissions = await refreshPermissions();
      let nextPush: PushState | null = null;
      if (pushSupported && pushRefresh) {
        try {
          nextPush = await pushRefresh();
        } catch {
          nextPush = null;
        }
      }
      if (cancelled) {
        return;
      }
      if (nextPush !== null) {
        setPushError("");
        if (permissionErrorSourceRef.current === "action") {
          clearPermissionError();
        }
        if (isVisible()) {
          const claimed = pushClaimWeakRef.current?.() ?? null;
          setPushWeakKind((current) =>
            reconcileWeakPromptKind(current, claimed, nextPush),
          );
        }
      }
      const latestPermissions = nextPermissions ?? permissionsRef.current;
      if (latestPermissions !== null) {
        finishPendingReturn(latestPermissions, nextPush);
      }
    };
    void read();
    const stop = platform.subscribeAppState((state) => {
      if (state === "active") {
        void read();
      }
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [
    active,
    clearPermissionError,
    finishPendingReturn,
    page,
    platform,
    pushRefresh,
    pushSupported,
    refreshPermissions,
  ]);

  // An authoritative push refresh resolves late system-prompt answers and
  // clears errors left by the timed-out operation; a failed read keeps them.
  useEffect(() => {
    if (
      page !== "permissions" ||
      pushState === null ||
      pushRefreshFailed
    ) {
      return;
    }
    setPushWeakKind((current) =>
      reconcileWeakPromptKind(current, null, pushState),
    );
    setPushError("");
    if (permissionErrorSourceRef.current === "action") {
      clearPermissionError();
    }
  }, [clearPermissionError, page, pushRefreshFailed, pushState]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        clearTimeout(pulseTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (page !== "permissions") {
      pendingReturnRef.current = null;
      setPermissionBanner(null);
      setPermissionPulseKind(null);
      clearPermissionError();
      setPushError("");
      setPermissionBusyKind(null);
    }
  }, [page]);

  // System back is always consumed here: falling through to the native
  // dispatcher would call finishAffinity() and tear down the whole Activity
  // (and its WebView) from a page that only meant to go up one level.
  useEffect(() => {
    return subscribeSettingsBack(
      (handler) =>
        platform.subscribeBackButton(() => {
          // The restart-demo deletion page owns its own dialogs first.
          if (restartRef.current) {
            if (demoBackRef.current?.()) {
              return true;
            }
            setRestartOpen(false);
            return true;
          }
          // The export flow covers Settings and owns the back press.
          if (exportOpenRef.current) {
            setExportOpen(false);
            return true;
          }
          // An open storage confirmation closes first.
          if (storageBackRef.current?.()) {
            return true;
          }
          // Membership's Manage sheet closes before the page returns.
          if (membershipBackRef.current?.()) {
            return true;
          }
          // The account page owns the back press while one of its dialogs,
          // the QR sheet or the avatar picker is open.
          if (accountBackRef.current?.()) {
            return true;
          }
          // The biometric confirmation closes before the page changes.
          if (askingPasswordRef.current) {
            closeBiometricDialog();
            return true;
          }
          // The duress confirmation does the same, back to its row.
          if (askingDuressRef.current) {
            closeDuressDialog();
            return true;
          }
          if (askingAutoLockRef.current) {
            closeAutoLockDialog();
            return true;
          }
          if (askingExpiryRef.current) {
            if (!expiryBusyRef.current) {
              closeExpiryDialog();
            }
            return true;
          }
          if (docRef.current) {
            closeDoc();
            return true;
          }
          if (linkRef.current) {
            closeLink();
            return true;
          }
          return handler();
        }),
      () => pageRef.current,
      (action) => {
        // Root: the tab shell decides (double-press to exit). A page press
        // is always consumed here.
        if (action.type === "home") {
          if (onBackAtRoot) {
            return onBackAtRoot();
          }
          onBack();
          return true;
        }
        if (action.page === "root") {
          securityReturnRef.current = "root";
          showPage("root");
          setAskingPassword(false);
          setPassword("");
          setError("");
        } else if (action.page === "security") {
          backToSecurity();
        } else {
          if (action.page === "permissions") {
            securityReturnRef.current = "root";
            clearPermissionError();
            setPushError("");
            setPermissionBanner(null);
            setPermissionPulseKind(null);
          }
          showPage(action.page);
        }
        return true;
      },
      () => ({ securityReturn: securityReturnRef.current }),
    );
  }, [platform, onBack, onBackAtRoot, showPage]);

  useEffect(() => {
    setCurrent(status);
  }, [status]);

  useEffect(() => {
    if (page !== "root" && page !== "security") {
      return;
    }
    void autoDecryptSetting.load();
  }, [autoDecryptSetting, page]);

  useEffect(() => {
    if (page !== "root" && page !== "security") {
      return;
    }
    let active = true;
    const readSeq = ++expiryReadSeqRef.current;
    core
      .settingsGet()
      .then((settings) => {
        if (active && readSeq === expiryReadSeqRef.current) {
          setAutoLock(settings.autoLockMinutes);
          setMessageExpiry(
            normalizeMessageExpirySetting(settings.messageExpirySecs),
          );
        }
      })
      .catch(() => {
        // A failed read must not leave a stale or invented expiry value.
        if (active && readSeq === expiryReadSeqRef.current) {
          setMessageExpiry("unknown");
        }
      });
    return () => {
      active = false;
    };
  }, [core, page]);

  useEffect(() => {
    let active = true;
    core
      .vaultStatus()
      .then((next) => {
        if (active) {
          setCurrent(next);
          onStatus(next);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [core, onStatus]);

  const commandsAvailable =
    typeof core.vaultEnableBiometric === "function" &&
    typeof core.vaultDisableBiometric === "function";
  const available =
    commandsAvailable &&
    current?.biometric === "available" &&
    current.strongBiometric;
  const enabled = current?.biometricEnabled === true;
  const blockedByDuress = current?.duressEnabled === true;
  const canToggle = available && !blockedByDuress && !busy;

  const changeAvailable = typeof core.vaultChangePassword === "function";
  const duressAvailable =
    typeof core.vaultEnableDuress === "function" &&
    typeof core.vaultDisableDuress === "function";
  // The kernel reports duressEnabled as false while locked, so the row is only
  // trustworthy — and only actionable — on an unlocked vault.
  const showDuress = duressAvailable && current?.state === "unlocked";
  const duressEnabled = current?.duressEnabled === true;

  // §5.1: the row is named after the device's own unlock feature and carries
  // a switch; unavailable and not-enrolled states show text instead.
  const bioName = biometryLabel(platform.kind, t, biometryKind);
  const bioState =
    !commandsAvailable
      ? t.settings.biometryUnavailable
      : current?.biometric === "notEnrolled"
        ? t.settings.biometryNotEnrolled
        : !available
          ? t.settings.biometryUnavailable
          : null;

  function describe(failure: CommandError): string {
    switch (failure?.code) {
      case "AUTH_FAILED":
        return t.settings.wrongPassword;
      case "BIOMETRIC_LOCKOUT":
        return t.lock.biometricLockout(
          Math.ceil((failure.retryAfterMs ?? 30_000) / 1000),
        );
      default:
        return t.settings.actionFailed;
    }
  }

  function resetForm() {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setDuressPassword("");
    setDuressConfirm("");
    setError("");
  }

  function openPassword() {
    resetForm();
    setNotice("");
    showPage("password");
  }

  function openDuress() {
    resetForm();
    setNotice("");
    setAskingDuress(true);
  }

  function closeDuressDialog() {
    setAskingDuress(false);
    resetForm();
    requestAnimationFrame(() => duressRowRef.current?.focus());
  }

  function openAutoLock() {
    setAutoLockError("");
    setAskingAutoLock(true);
  }

  function closeAutoLockDialog() {
    setAskingAutoLock(false);
    setAutoLockError("");
    requestAnimationFrame(() => autoLockRowRef.current?.focus());
  }

  async function selectAutoLock(minutes: AutoLockMinutes) {
    if (autoLockBusy) {
      return;
    }
    if (autoLock === minutes) {
      closeAutoLockDialog();
      return;
    }
    setAutoLockBusy(true);
    setAutoLockError("");
    try {
      const updated = await core.settingsUpdate({
        patch: { autoLockMinutes: minutes },
      });
      setAutoLock(updated.autoLockMinutes);
      closeAutoLockDialog();
      setNotice(t.settings.autoLock.changed);
    } catch {
      setAutoLockError(t.settings.actionFailed);
    } finally {
      setAutoLockBusy(false);
    }
  }

  function openExpiry() {
    setExpiryError(
      messageExpiry === "unknown" ? t.settings.disappearing.readFailed : "",
    );
    setAskingExpiry(true);
  }

  function requestCloseExpiryDialog() {
    if (expiryBusyRef.current) {
      return;
    }
    closeExpiryDialog();
  }

  function closeExpiryDialog() {
    setAskingExpiry(false);
    setExpiryError("");
    requestAnimationFrame(() => expiryRowRef.current?.focus());
  }

  async function selectMessageExpiry(seconds: number | null) {
    if (expiryBusyRef.current || expiryBusy) {
      return;
    }
    if (messageExpiry === seconds) {
      closeExpiryDialog();
      return;
    }
    expiryBusyRef.current = true;
    setExpiryBusy(true);
    setExpiryError("");
    try {
      const updated = await core.settingsUpdate({
        patch: { messageExpirySecs: seconds },
      });
      if (!mountedRef.current) {
        return;
      }
      // Invalidate any settingsGet still in flight so it cannot overwrite this
      // write with the value read before it landed.
      expiryReadSeqRef.current += 1;
      setMessageExpiry(
        normalizeMessageExpirySetting(updated.messageExpirySecs),
      );
      closeExpiryDialog();
    } catch {
      if (mountedRef.current) {
        setExpiryError(t.settings.actionFailed);
      }
    } finally {
      expiryBusyRef.current = false;
      if (mountedRef.current) {
        setExpiryBusy(false);
      }
    }
  }

  function backToSecurity() {
    resetForm();
    setNotice("");
    showPage("security");
  }

  // Entering Lock & password starts clean: no notice or error from a page the
  // user visited before. Face ID Manage returns to App permissions on back.
  function openSettingsPage(next: SettingsPage) {
    if (next === "security") {
      resetForm();
      setNotice("");
      securityReturnRef.current =
        pageRef.current === "permissions" ? "permissions" : "root";
    }
    showPage(next);
  }

  function chooseThemePreference(next: ThemePreference) {
    setThemePreferenceState(setThemePreference(next));
  }

  // The confirmation is a dialog (design §5.1): closing it, by button, Escape
  // or system back, returns focus to the switch.
  function closeBiometricDialog() {
    setAskingPassword(false);
    setPassword("");
    setError("");
    requestAnimationFrame(() => bioSwitchRef.current?.focus());
  }

  async function submitBiometrics() {
    if (busy || !password) {
      return;
    }
    const command = enabled
      ? core.vaultDisableBiometric
      : core.vaultEnableBiometric;
    if (!command) {
      setError(t.settings.actionFailed);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await command.call(core, { password });
      setCurrent(next);
      onStatus(next);
      closeBiometricDialog();
    } catch (failure) {
      setError(describe(failure as CommandError));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  async function submitPasswordChange() {
    if (
      busy ||
      !currentPassword ||
      !newPassword ||
      !confirmPassword ||
      !core.vaultChangePassword
    ) {
      return;
    }
    const problem = validatePasswordChange({
      currentPassword,
      newPassword,
      confirmPassword,
    });
    if (problem) {
      setError(
        problem === "tooShort"
          ? t.settings.passwordTooShort
          : t.settings.passwordMismatch,
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await core.vaultChangePassword({
        oldPassword: currentPassword,
        newPassword,
      });
      setCurrent(next);
      onStatus(next);
      resetForm();
      showPage("security");
      setNotice(t.settings.passwordChanged);
    } catch (failure) {
      // AUTH_FAILED means the current password was wrong; INVALID_INPUT is the
      // kernel refusing the new one (e.g. same as the duress password). The
      // shared vaultCommandError keeps the duress flow's copy, so this page
      // maps its own.
      const code = (failure as CommandError)?.code;
      setError(
        code === "AUTH_FAILED"
          ? t.settings.wrongPassword
          : code === "INVALID_INPUT"
            ? t.settings.passwordRejected
            : t.settings.actionFailed,
      );
    } finally {
      setBusy(false);
    }
  }

  async function submitDuressEnable() {
    if (busy || !core.vaultEnableDuress) {
      return;
    }
    const problem = validateDuressEnable({
      password: currentPassword,
      duressPassword,
      confirmPassword: duressConfirm,
    });
    if (problem) {
      setError(vaultFormProblemMessage(problem, t));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await core.vaultEnableDuress({
        password: currentPassword,
        duressPassword,
      });
      setCurrent(next);
      onStatus(next);
      closeDuressDialog();
      setNotice(t.settings.saved);
    } catch (failure) {
      setError(vaultCommandError(failure as CommandError, t));
    } finally {
      setBusy(false);
    }
  }

  async function submitDuressDisable() {
    if (busy || !core.vaultDisableDuress || !currentPassword) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await core.vaultDisableDuress({ password: currentPassword });
      setCurrent(next);
      onStatus(next);
      closeDuressDialog();
      setNotice(t.settings.saved);
    } catch (failure) {
      setError(vaultCommandError(failure as CommandError, t));
    } finally {
      setBusy(false);
    }
  }

  async function openSystemSettings(
    target: AppSettingsTarget,
    returnKind?: PermissionRowKind,
  ): Promise<boolean> {
    const opened = await (target === "notifications"
      ? platform.openAppSettings("notifications")
      : platform.openAppSettings("app")
    ).catch(() => false);
    if (!opened) {
      permissionErrorSourceRef.current = "action";
      setPermissionError(t.settings.actionFailed);
      return false;
    }
    if (returnKind) {
      pendingReturnRef.current = { kind: returnKind };
    }
    return true;
  }

  async function openPushSettings(): Promise<boolean> {
    setPushError("");
    clearPermissionError();
    const opened = await platform
      .openAppSettings("notifications")
      .catch(() => false);
    if (!opened) {
      setPushError(t.settings.actionFailed);
      return false;
    }
    pendingReturnRef.current = { kind: "notifications" };
    return true;
  }

  async function openWeakPushSettings(): Promise<void> {
    if (!(await openPushSettings())) {
      return;
    }
    pushPrompt?.acknowledgeWeakPrompt();
    setPushWeakKind(null);
  }

  async function actOnWeakPush(kind: WeakPromptKind) {
    if (kind === "denied" && !weakPromptAllowsRetry(kind, platform.kind)) {
      await openWeakPushSettings();
      return;
    }
    if (!pushPrompt || pushWeakBusy) {
      return;
    }
    setPushWeakBusy(true);
    setPushError("");
    try {
      const outcome = await pushPrompt.setEnabled(true);
      if (
        outcome.ok ||
        outcome.denied ||
        outcome.code === NOTIFICATION_PROMPT_DISMISSED
      ) {
        setPushWeakKind(null);
        setPushError("");
        void refreshPermissions();
      } else {
        setPushError(t.pushPrompt.weakEnableFailed);
      }
    } finally {
      setPushWeakBusy(false);
    }
  }

  function dismissWeakPush() {
    pushPrompt?.dismissWeakPrompt();
    setPushWeakKind(null);
    setPushError("");
  }

  function weakPushTitle(kind: WeakPromptKind): string {
    return kind === "undetermined"
      ? t.pushPrompt.weakTitleUndetermined
      : t.pushPrompt.weakTitleDenied;
  }

  function weakPushBody(kind: WeakPromptKind): string {
    return kind === "undetermined"
      ? t.pushPrompt.weakBodyUndetermined
      : t.pushPrompt.weakBodyDenied;
  }

  async function handlePermissionRow(row: PermissionCenterRow): Promise<void> {
    if (permissionBusyKind !== null) {
      return;
    }
    const decision = permissionRowDecision(row);
    if (decision.type === "none") {
      return;
    }
    if (decision.type === "manage") {
      clearPermissionError();
      setPushError("");
      setPermissionBanner(null);
      securityReturnRef.current = "permissions";
      openSettingsPage("security");
      return;
    }
    const name = permissionName(row.kind);
    if (decision.type === "d31-request") {
      if (!pushPrompt || !pushSupported) {
        return;
      }
      setPermissionBusyKind(row.kind);
      clearPermissionError();
      setPushError("");
      setPermissionBanner({
        tone: "busy",
        text: t.permission.banner.d31Requesting,
      });
      try {
        const outcome = await pushPrompt.setEnabled(true);
        const next = await refreshPermissions();
        const effectivePush = outcome.state ?? pushStateRef.current;
        const effectiveStates = withPushNotificationStatus(
          next ?? permissionsRef.current ?? [],
          effectivePush,
        );
        const notification = effectiveStates.find(
          (item) => item.kind === "notifications",
        );
        const status =
          notification === undefined
            ? "unknown"
            : permissionDisplayStatus(notification);
        if (
          outcome.state?.permission === "granted" ||
          (status === "granted" && !outcome.denied)
        ) {
          setPermissionBanner({
            tone: "success",
            text: t.permission.banner.updated(name),
          });
          triggerPermissionPulse(row.kind);
        } else if (
          outcome.ok ||
          outcome.denied ||
          status === "denied" ||
          status === "restricted"
        ) {
          setPermissionBanner({
            tone: "neutral",
            text: t.permission.banner.notAllowed(name),
          });
          triggerPermissionPulse(row.kind);
        } else if (outcome.code === NOTIFICATION_PROMPT_DISMISSED) {
          setPermissionBanner({
            tone: "neutral",
            text: t.permission.banner.cancelled,
          });
        } else {
          setPermissionBanner(null);
          permissionErrorSourceRef.current = "action";
          setPermissionError(t.settings.actionFailed);
        }
      } catch {
        setPermissionBanner(null);
        permissionErrorSourceRef.current = "action";
        setPermissionError(t.settings.actionFailed);
      } finally {
        setPermissionBusyKind(null);
      }
      return;
    }
    if (decision.type === "request") {
      setPermissionBusyKind(row.kind);
      clearPermissionError();
      setPushError("");
      setPermissionBanner({
        tone: "busy",
        text: t.permission.banner.requesting,
      });
      try {
        // Only the capability-free fallback reaches this branch: with push
        // controls present, notification permission requests go through the
        // D31 gate above.
        if (decision.kind === "notifications") {
          await platform.requestPermission("notifications");
        } else {
          await platform.requestPermission(decision.kind);
        }
        const next = await refreshPermissions();
        const nextStates = next ?? permissionsRef.current ?? [];
        const after = nextStates.find((item) => item.kind === decision.kind);
        const status =
          after === undefined ? "unknown" : permissionDisplayStatus(after);
        if (status === "granted") {
          setPermissionBanner({
            tone: "success",
            text: t.permission.banner.updated(name),
          });
          triggerPermissionPulse(row.kind);
        } else if (status === "notDetermined") {
          setPermissionBanner({
            tone: "neutral",
            text: t.permission.banner.cancelled,
          });
        } else {
          setPermissionBanner({
            tone: "neutral",
            text: t.permission.banner.notAllowed(name),
          });
          triggerPermissionPulse(row.kind);
        }
      } catch {
        setPermissionBanner(null);
        permissionErrorSourceRef.current = "action";
        setPermissionError(t.settings.actionFailed);
      } finally {
        setPermissionBusyKind(null);
      }
      return;
    }
    if (decision.type === "open-settings") {
      setPermissionBusyKind(row.kind);
      clearPermissionError();
      setPushError("");
      if (row.kind === "network") {
        // Stateless handoff: open the app settings page once, show an inline
        // retryable error on failure, and never re-read a network "status".
        setPermissionBanner(null);
        try {
          const opened = await platform
            .openAppSettings("app")
            .catch(() => false);
          if (!opened) {
            permissionErrorSourceRef.current = "action";
            setPermissionError(t.settings.actionFailed);
          }
        } catch {
          permissionErrorSourceRef.current = "action";
          setPermissionError(t.settings.actionFailed);
        } finally {
          setPermissionBusyKind(null);
        }
        return;
      }
      setPermissionBanner({
        tone: "busy",
        text:
          decision.target === "notifications"
            ? t.permission.banner.openingNotificationSettings
            : t.permission.banner.openingSettings,
      });
      try {
        await openSystemSettings(decision.target, row.kind);
      } catch {
        permissionErrorSourceRef.current = "action";
        setPermissionError(t.settings.actionFailed);
      } finally {
        setPermissionBanner(null);
        setPermissionBusyKind(null);
      }
    }
  }

  function renderPermissionRow(row: PermissionCenterRow) {
    const decision = permissionRowDecision(row);
    const clickable = isPermissionRowClickable(row);
    const busy = permissionBusyKind === row.kind;
    const pulse = permissionPulseKind === row.kind;
    const network = row.kind === "network";
    const body = (
      <>
        <span className="perm-icon" aria-hidden="true">
          <PermissionGlyph name={permissionRowGlyph(row.kind)} />
        </span>
        <span className="perm-main">
          <span className="perm-name">{permissionName(row.kind)}</span>
          {network ? (
            <span className="perm-sub">
              {platform.kind === "android"
                ? t.permission.network.pathAndroid
                : t.permission.network.pathIos}
            </span>
          ) : null}
        </span>
        <span className="perm-right">
          {network ? (
            <span className="perm-manage">
              {t.permission.network.openSettings}
            </span>
          ) : (
            <span className="perm-status">
              {isPermissionOn(row.kind, row.state)
                ? t.permission.notificationsOn
                : t.permission.notificationsOff}
            </span>
          )}
          {decision.type === "manage" ? (
            <span className="perm-manage">
              {t.permission.action.manage}
            </span>
          ) : null}
          {clickable ? (
            <span className="perm-chevron" aria-hidden="true">
              <PermissionGlyph name="chevron" />
            </span>
          ) : null}
        </span>
      </>
    );
    const className = `perm-row${clickable ? "" : " no-action"}${
      network ? " network-row" : ""
    }${pulse ? " pulse" : ""}`;
    if (!clickable) {
      return (
        <div className={className} key={row.kind} aria-busy={busy}>
          {body}
        </div>
      );
    }
    return (
      <button
        className={className}
        type="button"
        key={row.kind}
        disabled={busy}
        aria-busy={busy}
        onClick={() => void handlePermissionRow(row)}
      >
        {body}
      </button>
    );
  }

  function docContent(key: SettingsDocument): DocContent {
    switch (key) {
      case "terms":
        return t.onboarding.docs.terms;
      case "privacy":
        return t.onboarding.docs.privacy;
      case "communityReporting":
        return t.settings.docs.communityReporting;
      case "licenses":
      case "productBoundary":
        return t.settings.docs[key];
    }
  }

  function docBody(content: DocContent) {
    return (
      <div className="doc-body">
        {content.meta ? <p className="doc-meta">{content.meta}</p> : null}
        {content.blocks.map((block, index) => {
          if (block.kind === "heading") {
            return <h3 key={index}>{block.text}</h3>;
          }
          if (block.kind === "list") {
            return (
              <ul key={index}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{item}</li>
                ))}
              </ul>
            );
          }
          return <p key={index}>{block.text}</p>;
        })}
      </div>
    );
  }

  // The doc/link sheets return focus to the row that opened them; both open
  // paths record that row before switching the state.
  function openDoc(next: SettingsDocument): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      sheetReturnRef.current = active;
    }
    setDoc(next);
  }

  function closeDoc(): void {
    setDoc(null);
    sheetReturnRef.current?.focus();
  }

  function closeLink(): void {
    setLink(null);
    sheetReturnRef.current?.focus();
  }

  // The shell opens https/http/mailto; anything else (or a missing command)
  // falls back to a sheet whose link text can be copied.
  function openLink(href: string, label: string): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      sheetReturnRef.current = active;
    }
    const open = core.openExternal;
    if (typeof open === "function") {
      void open.call(core, href).catch(() => {
        setLinkCopy("");
        setLink({ href, label });
      });
      return;
    }
    setLinkCopy("");
    setLink({ href, label });
  }

  async function copyLink(href: string): Promise<void> {
    setLinkCopy(await copyAddressText(href));
  }

  function title(): string {
    switch (page) {
      case "root":
        return t.settings.title;
      case "security":
        return t.settings.lockPassword;
      case "permissions":
        return t.settings.permissions;
      case "appearance":
        return t.settings.appearance.title;
      case "password":
        return t.settings.changePassword;
      case "blocked":
        return t.settings.blockedAccounts;
      case "storage":
        return t.settings.storage.title;
      case "account":
        return t.account.title;
      case "membership":
        return membershipT.pageTitle;
      case "about":
        return t.settings.rows.about;
      case "demo":
        return t.demo.title;
    }
  }

  // The demo row is registered only in a demo build where the adapter agrees;
  // production never sees it. The About section gains one row, nothing else.
  const demoOn = __KEEL_DEMO__ === true && platform.demoMode === true;
  const sections = demoOn
    ? SETTINGS_SECTIONS.map((section) =>
        section.id === "help"
          ? { ...section, entries: [...section.entries, demoSettingsEntry()] }
          : section,
      )
    : SETTINGS_SECTIONS;

  const permissionRows = buildPermissionCenterRows({
    platformKind: platform.kind,
    states: permissions ?? [],
    push: pushRefreshFailed ? null : pushState,
    pushControlsSupported: pushSupported,
  });

  // Restart demo: the ordinary local-erase page, then the app-wide reset.
  if (__KEEL_DEMO__ === true && restartOpen) {
    return (
      <div className="page">
        <div className="content">
          <AccountDeletionPage
            core={core}
            t={t}
            backRef={demoBackRef}
            onBack={() => setRestartOpen(false)}
            onDone={() => {
              // Restart means a fresh demo: clear the sample world before the
              // app-wide erase reset runs. The terms record is install-level
              // and survives, exactly like a real account deletion.
              resetDemoData();
              setRestartOpen(false);
              onAccountDeleted();
            }}
          />
        </div>
      </div>
    );
  }

  // Account card name: the loaded profile's nickname, else its short address;
  // the untouched placeholder until the first profileGet succeeds.
  const accountName = profile
    ? profile.nickname?.trim() ||
      (address ? shortAddress(address) : t.settings.account.you)
    : t.settings.account.you;

  return (
    <div className="page">
        <div className="settings-head">
            {page !== "root" ? (
            <button
              className="icon-btn"
              type="button"
              aria-label={t.back}
              data-native-action="back"
              onClick={() => {
                if (page === "account") {
                  // The account page closes its dialogs, the delete page or
                  // the picker first; otherwise return to the Settings root.
                  if (!accountBackRef.current?.()) {
                    showPage("root");
                  }
                } else if (page === "security") {
                  const action = settingsBackAction("security", {
                    securityReturn: securityReturnRef.current,
                  });
                  const target = action.type === "page" ? action.page : "root";
                  securityReturnRef.current = "root";
                  showPage(target);
                  setAskingPassword(false);
                  setPassword("");
                  setError("");
                  if (target === "permissions") {
                    clearPermissionError();
                    setPushError("");
                    setPermissionBanner(null);
                    setPermissionPulseKind(null);
                  }
                } else if (page === "storage") {
                  // Same as system back: the page may hold the confirm
                  // dialog open (and block leaving while clearing).
                  if (!storageBackRef.current?.()) {
                    showPage("root");
                  }
                } else if (page === "membership") {
                  // Same as system back (settingsBackAction → root); the page
                  // is a direct child of the settings root, not of Security.
                  showPage("root");
                } else if (page === "about") {
                  // Direct child of the settings root as well.
                  showPage("root");
                } else if (
                  page === "blocked" ||
                  page === "permissions" ||
                  page === "appearance"
                ) {
                  // Direct children of the root after the §5/S4 splits.
                  showPage("root");
                } else {
                  backToSecurity();
                }
              }}
            >
              <BackIcon />
            </button>
          ) : null}
            <h1>
              <span ref={settingsTitleRef} tabIndex={-1}>
                {page === "account"
                  ? accountDeleting
                    ? t.account.deleteTitle
                    : t.account.title
                  : title()}
              </span>
            </h1>
            {demoOn ? (
              <span className="demo-badge">{t.demo.badge}</span>
            ) : null}
          </div>
      <div className="content settings" ref={contentRef}>
        {page === "root" ? (
          <>
            {/* §6.1/§6.2: account card, then the four fixed groups, nothing
                else. Address, Copy/QR, export and delete live on the account
                page. */}
            <section
              className="settings-account"
              aria-label={t.account.title}
            >
              <button
                className="settings-account-main"
                type="button"
                onClick={() => showPage("account")}
              >
                <span className="settings-avatar" aria-hidden="true">
                  {profile ? (
                    <AvatarImage
                      id={profile.effectiveAvatarId}
                      width={48}
                      height={48}
                      decoding="async"
                    />
                  ) : (
                    <svg viewBox="0 0 24 24" focusable="false">
                      <circle cx="12" cy="8.4" r="3.9" />
                      <path d="M4.6 20a7.4 7.4 0 0 1 14.8 0z" />
                    </svg>
                  )}
                </span>
                <span className="settings-account-text">
                  <span className="settings-account-name">{accountName}</span>
                  <span
                    className={`tier-badge ${membershipChecking ? "checking" : membershipActive ? "plus" : "free"}${membershipProcessing ? " processing" : ""}${membershipDisplayChecking && !membershipChecking ? " checking" : ""}`}
                  >
                    {membershipProcessing
                      ? membershipT.badgeProcessing
                      : membershipDisplayChecking
                        ? membershipT.badgeChecking
                        : membershipActive
                          ? t.settings.account.plus
                          : t.settings.account.free}
                  </span>
                </span>
                <span className="settings-chevron">›</span>
              </button>
            </section>

            {sections.map((section) => {
              const hasAutoDecrypt = section.entries.some(
                (entry) => entry.kind === "autoDecrypt",
              );
              return (
              <section
                className="settings-section"
                key={section.id}
                aria-label={section.title(t)}
              >
                <h2 className="settings-group-head">{section.title(t)}</h2>
                <div className="settings-card">
                  {section.entries.map((entry) => {
                    if (entry.kind === "autoDecrypt") {
                      return (
                        <button
                          className="settings-row"
                          type="button"
                          role="switch"
                          aria-checked={autoDecryptOn}
                          aria-describedby={
                            autoDecryptErrorText
                              ? "autoDecryptHint autoDecryptError"
                              : "autoDecryptHint"
                          }
                          aria-busy={autoDecryptBusy ? true : undefined}
                          disabled={autoDecryptBusy}
                          key={entry.id}
                          onClick={() => {
                            if (autoDecryptBusy) {
                              return;
                            }
                            void autoDecryptSetting.setEnabled(
                              !autoDecryptOn,
                            );
                          }}
                        >
                          <span className="settings-row-main">
                            <span className="settings-row-icon" aria-hidden="true">
                              <SettingsRowIcon
                                name={settingsEntryIcon(entry.id)}
                              />
                            </span>
                            <span>{entry.label(t)}</span>
                          </span>
                          <span
                            className={`switch${autoDecryptOn ? " on" : ""}`}
                            aria-hidden="true"
                          >
                            <span className="switch-knob" />
                          </span>
                        </button>
                      );
                    }
                    if (entry.kind === "page") {
                      const value =
                        entry.value === "version"
                          ? versionLabel
                          : entry.value === "membership"
                            ? membershipValue
                            : entry.value === "blocked"
                              ? blockedCount === undefined
                                ? undefined
                                : String(blockedCount)
                              : undefined;
                      const label = entry.label(t);
                      const isMembership = entry.value === "membership";
                      return (
                        <button
                          className={`settings-row${isMembership ? " membership-row" : ""}`}
                          type="button"
                          key={entry.id}
                          onClick={() => openSettingsPage(entry.page)}
                        >
                          <span className="settings-row-main">
                            {isMembership ? (
                              <span className="vip-icon" aria-hidden="true">
                                <VipIcon />
                              </span>
                            ) : (
                              <span
                                className="settings-row-icon"
                                aria-hidden="true"
                              >
                                <SettingsRowIcon
                                  name={settingsEntryIcon(entry.id)}
                                />
                              </span>
                            )}
                            <span>{label}</span>
                          </span>
                          {value !== undefined ? (
                            <span
                              className={`settings-value${entry.value === "membership" && membershipActive ? " brass" : ""}`}
                            >
                              {value}
                            </span>
                          ) : null}
                          <span className="settings-chevron">›</span>
                        </button>
                      );
                    }
                    if (entry.kind === "expiry") {
                      const expiryValue = expiryLoading
                        ? t.settings.disappearing.loading
                        : messageExpiryLabel(messageExpiry, t);
                      return (
                        <button
                          ref={expiryRowRef}
                          className="settings-row"
                          type="button"
                          key={entry.id}
                          onClick={openExpiry}
                        >
                          <span className="settings-row-main">
                            <span className="settings-row-icon" aria-hidden="true">
                              <SettingsRowIcon
                                name={settingsEntryIcon(entry.id)}
                              />
                            </span>
                            <span>{entry.label(t)}</span>
                          </span>
                          {expiryValue ? (
                            <span className="settings-value">
                              {expiryValue}
                            </span>
                          ) : null}
                          <span className="settings-chevron">›</span>
                        </button>
                      );
                    }
                    if (entry.kind === "document") {
                      return (
                        <button
                          className="settings-row"
                          type="button"
                          key={entry.id}
                          onClick={() => openDoc(entry.doc)}
                        >
                          <span className="settings-row-main">
                            <span className="settings-row-icon" aria-hidden="true">
                              <SettingsRowIcon
                                name={settingsEntryIcon(entry.id)}
                              />
                            </span>
                            <span>{entry.label(t)}</span>
                          </span>
                          <span className="settings-chevron">›</span>
                        </button>
                      );
                    }
                    if (entry.kind === "external") {
                      return (
                        <button
                          className="settings-row"
                          type="button"
                          key={entry.id}
                          onClick={() => openLink(entry.href, entry.label(t))}
                        >
                          <span className="settings-row-main">
                            <span className="settings-row-icon" aria-hidden="true">
                              <SettingsRowIcon
                                name={settingsEntryIcon(entry.id)}
                              />
                            </span>
                            <span>{entry.label(t)}</span>
                          </span>
                          <span className="settings-value link">
                            {entry.value}
                          </span>
                          <span className="settings-chevron">›</span>
                        </button>
                      );
                    }
                    return null;
                  })}
                </div>
                {hasAutoDecrypt ? (
                  <>
                    <p className="settings-hint" id="autoDecryptHint">
                      {t.settings.autoDecrypt.desc}
                    </p>
                    {autoDecryptErrorText ? (
                      <p
                        className="settings-hint settings-hint-error"
                        id="autoDecryptError"
                        role="status"
                      >
                        {autoDecryptErrorText}
                      </p>
                    ) : null}
                  </>
                ) : null}
              </section>
              );
            })}
          </>
        ) : null}

        {page === "appearance" ? (
          <div
            className="settings-card appearance-options"
            role="radiogroup"
            aria-label={t.settings.appearance.title}
          >
            {APPEARANCE_OPTIONS.map((option) => {
              const selected = themePreference === option.value;
              const icon =
                option.value === "system"
                  ? "monitor"
                  : option.value === "light"
                    ? "sun"
                    : "moon";
              return (
                <button
                  key={option.value}
                  className={`settings-row appearance-option${selected ? " selected" : ""}`}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => chooseThemePreference(option.value)}
                >
                  <span className="settings-row-main">
                    <span className="settings-row-icon" aria-hidden="true">
                      <SettingsRowIcon name={icon} />
                    </span>
                    <span>{option.label(t)}</span>
                  </span>
                  {selected ? (
                    <span className="appearance-check" aria-hidden="true">
                      ✓
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {page === "about" ? (
          <>
            <h2 className="settings-group-head">
              {t.settings.aboutPage.version}
            </h2>
            <div className="settings-card">
              <div className="settings-row">
                <span className="settings-row-main">
                  <span className="settings-row-icon" aria-hidden="true">
                    <SettingsRowIcon name="tag" />
                  </span>
                  <span>{t.brand}</span>
                </span>
                <span className="settings-value">{versionLabel}</span>
              </div>
            </div>
            <h2 className="settings-group-head">{t.settings.aboutPage.legal}</h2>
            <div className="settings-card">
              <button
                className="settings-row"
                type="button"
                onClick={() => openDoc("licenses")}
              >
                <span className="settings-row-main">
                  <span className="settings-row-icon" aria-hidden="true">
                    <SettingsRowIcon name="award" />
                  </span>
                  <span>{t.settings.rows.licenses}</span>
                </span>
                <span className="settings-chevron">›</span>
              </button>
            </div>
            <h2 className="settings-group-head">
              {t.settings.aboutPage.product}
            </h2>
            <div className="settings-card">
              <button
                className="settings-row"
                type="button"
                onClick={() => openDoc("productBoundary")}
              >
                <span className="settings-row-main">
                  <span className="settings-row-icon" aria-hidden="true">
                    <SettingsRowIcon name="compass" />
                  </span>
                  <span>{t.settings.rows.productBoundary}</span>
                </span>
                <span className="settings-chevron">›</span>
              </button>
            </div>
          </>
        ) : null}

        {page === "account" ? (
          <AccountPage
            core={core}
            t={t}
            profile={
              profile
                ? {
                    nickname: profile.nickname ?? null,
                    // The kernel's effective id already covers "never picked".
                    avatarId: profile.effectiveAvatarId,
                  }
                : null
            }
            profileError={profileError}
            backRef={accountBackRef}
            onReloadProfile={() => void loadProfile()}
            onSaveNickname={saveProfileNickname}
            onSaveAvatar={saveProfileAvatar}
            onDeleted={onAccountDeleted}
            onLocked={onLocked}
            onExport={() => setExportOpen(true)}
            onDeletingChange={setAccountDeleting}
            membershipT={accountMembershipT}
            membershipPhase={membershipAccountPhase}
            membershipUntilLabel={membershipUntilLabel}
            membershipCanUpgrade={
              membershipCanPurchase && membershipPage === "FREE"
            }
            membershipPurchaseAllowed={
              membershipPage === "FREE" || membershipPage === "PLUS"
            }
            onOpenMembership={() => showPage("membership")}
          />
        ) : null}

        {page === "security" ? (
          <>
            <div className="settings-group-head">
              {t.settings.securityGroups.lock}
            </div>
            <div className="settings-card">
              {bioState === null ? (
                <button
                  ref={bioSwitchRef}
                  className="settings-row"
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  aria-label={bioName}
                  disabled={!canToggle}
                  onClick={() => {
                    setError("");
                    setAskingPassword(true);
                  }}
                >
                  <span className="settings-row-main">
                    <span className="settings-row-icon" aria-hidden="true">
                      <SettingsRowIcon name="biometric" />
                    </span>
                    <span>{bioName}</span>
                  </span>
                  <span
                    className={`switch${enabled ? " on" : ""}`}
                    aria-hidden="true"
                  >
                    <span className="switch-knob" />
                  </span>
                </button>
              ) : (
                <div className="settings-row" aria-disabled="true">
                  <span className="settings-row-main">
                    <span className="settings-row-icon" aria-hidden="true">
                      <SettingsRowIcon name="biometric" />
                    </span>
                    <span>{bioName}</span>
                  </span>
                  <span className="settings-value">{bioState}</span>
                </div>
              )}
              <button
                ref={autoLockRowRef}
                className="settings-row"
                type="button"
                onClick={openAutoLock}
              >
                <span className="settings-row-main">
                  <span className="settings-row-icon" aria-hidden="true">
                    <SettingsRowIcon name="hourglass" />
                  </span>
                  <span>{t.settings.autoLock.title}</span>
                </span>
                <span className="settings-value">
                  {autoLock === null ? "—" : t.settings.autoLockValue(autoLock)}
                </span>
                <span className="settings-chevron">›</span>
              </button>
              {changeAvailable ? (
                <button
                  className="settings-row"
                  type="button"
                  onClick={openPassword}
                >
                  <span className="settings-row-main">
                    <span className="settings-row-icon" aria-hidden="true">
                      <SettingsRowIcon name="key" />
                    </span>
                    <span>{t.settings.changePassword}</span>
                  </span>
                  <span className="settings-chevron">›</span>
                </button>
              ) : null}
              {showDuress ? (
                <button
                  ref={duressRowRef}
                  className="settings-row"
                  type="button"
                  onClick={openDuress}
                >
                  <span className="settings-row-main">
                    <span className="settings-row-icon" aria-hidden="true">
                      <SettingsRowIcon name="alert" />
                    </span>
                    <span>{t.settings.duressPassword}</span>
                  </span>
                  <span className="settings-value">
                    {duressEnabled ? t.settings.duressOn : t.settings.duressOff}
                  </span>
                  <span className="settings-chevron">›</span>
                </button>
              ) : null}
            </div>
            {notice ? (
              <p className="hint" role="status">
                {notice}
              </p>
            ) : null}
          </>
        ) : null}

        {page === "permissions" ? (
          <div className="permissions">
            {permissionBanner ? (
              <div
                className={`permission-banner ${permissionBanner.tone}`}
                role="status"
                aria-live="polite"
              >
                <PermissionGlyph
                  name={
                    permissionBanner.tone === "success"
                      ? "check"
                      : permissionBanner.tone === "busy"
                        ? "spinner"
                        : "help"
                  }
                />
                <span>{permissionBanner.text}</span>
              </div>
            ) : null}
            {pushSupported && pushWeakKind !== null ? (
              <div className="notice push-prompt-inline" role="status">
                <strong>{weakPushTitle(pushWeakKind)}</strong>
                <p className="hint">{weakPushBody(pushWeakKind)}</p>
                <div className="push-prompt-actions">
                  {pushWeakKind === "denied" &&
                  !weakPromptAllowsRetry(pushWeakKind, platform.kind) ? (
                    <button
                      className="primary"
                      type="button"
                      disabled={pushWeakBusy}
                      onClick={() => void openWeakPushSettings()}
                    >
                      {t.pushPrompt.weakOpenSettings}
                    </button>
                  ) : (
                    <button
                      className="primary"
                      type="button"
                      disabled={pushWeakBusy}
                      onClick={() => void actOnWeakPush(pushWeakKind)}
                    >
                      {pushWeakKind === "denied"
                        ? t.pushPrompt.weakRetry
                        : t.pushPrompt.weakEnable}
                    </button>
                  )}
                  {pushWeakKind === "denied" &&
                  weakPromptAllowsRetry(pushWeakKind, platform.kind) ? (
                    <button
                      className="secondary"
                      type="button"
                      disabled={pushWeakBusy}
                      onClick={() => void openWeakPushSettings()}
                    >
                      {t.pushPrompt.weakOpenSettings}
                    </button>
                  ) : null}
                  <button
                    className="ghost"
                    type="button"
                    disabled={pushWeakBusy}
                    onClick={() => dismissWeakPush()}
                  >
                    {t.pushPrompt.weakDismiss}
                  </button>
                </div>
                {pushError ? (
                  <p className="lock-error" role="alert">
                    {pushError}
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="settings-card perm-card">
              {permissionRows.map((row) => renderPermissionRow(row))}
            </div>
            {permissionError ? (
              <p className="lock-error" role="alert">
                {permissionError}
              </p>
            ) : null}
          </div>
        ) : null}

        {page === "blocked" ? (
          <BlockedAccounts core={core} t={t} onSignedOut={onBack} />
        ) : null}

        {page === "password" ? (
          <div className="settings-password">
            <div className="field">
              <label htmlFor="keel-current-password">
                {t.settings.currentPasswordLabel}
              </label>
              <PasswordInput
                t={t}
                id="keel-current-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={currentPassword}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="off"
                disabled={busy}
                aria-describedby={
                  error ? "keel-password-error" : undefined
                }
                onChange={(event) => setCurrentPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void submitPasswordChange();
                  }
                }}
              />
            </div>
            <div className="field">
              <label htmlFor="keel-new-password">
                {t.settings.newPasswordLabel}
              </label>
              <PasswordInput
                t={t}
                id="keel-new-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={newPassword}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="off"
                disabled={busy}
                aria-describedby={
                  error
                    ? "keel-new-password-hint keel-password-error"
                    : "keel-new-password-hint"
                }
                onChange={(event) => setNewPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void submitPasswordChange();
                  }
                }}
              />
              <p className="hint" id="keel-new-password-hint">
                {t.settings.passwordHint}
              </p>
            </div>
            <div className="field">
              <label htmlFor="keel-confirm-password">
                {t.settings.confirmPasswordLabel}
              </label>
              <PasswordInput
                t={t}
                id="keel-confirm-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={confirmPassword}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="off"
                disabled={busy}
                aria-describedby={
                  error ? "keel-password-error" : undefined
                }
                onChange={(event) => setConfirmPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void submitPasswordChange();
                  }
                }}
              />
            </div>
            {error ? (
              <p className="lock-error" role="alert" id="keel-password-error">
                {error}
              </p>
            ) : null}
            <div className="settings-actions page-actions">
              <button
                className={`primary${busy ? " disabled" : ""}`}
                type="button"
                disabled={
                  busy ||
                  !currentPassword ||
                  !newPassword ||
                  !confirmPassword
                }
                onClick={() => void submitPasswordChange()}
              >
                {t.settings.save}
              </button>
            </div>
          </div>
        ) : null}

        {page === "demo" && __KEEL_DEMO__ === true ? (
          <DemoModePage t={t} onRestart={() => setRestartOpen(true)} />
        ) : null}

        {page === "storage" ? (
          <StoragePage core={core} t={t} backRef={storageBackRef} />
        ) : null}

        {page === "membership" ? (
          <MembershipPage
            core={core}
            t={membershipT}
            platform={platform.kind}
            canPurchase={membershipCanPurchase}
            products={membershipProducts}
            offline={!membershipOnline}
            onOpenDoc={openDoc}
            onOpenSupport={() =>
              openLink(SUPPORT_CONTACTS.supportUrl, t.settings.rows.support)
            }
            backRef={membershipBackRef}
          />
        ) : null}
      </div>

      {doc ? (
        <div
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-labelledby="keel-doc-title"
        >
          <div className="sheet doc" ref={docDialogRef}>
            <div className="sheet-head">
              <h2 id="keel-doc-title">{docContent(doc).title}</h2>
              <button
                className="ghost"
                type="button"
                data-native-close
                onClick={closeDoc}
              >
                {t.close}
              </button>
            </div>
            {docBody(docContent(doc))}
          </div>
        </div>
      ) : null}

      {askingPassword ? (
        <div
          ref={bioDialogRef}
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.settings.biometricConfirmTitle(bioName, !enabled)}
        >
          <div className="dialog">
            <h2>{t.settings.biometricConfirmTitle(bioName, !enabled)}</h2>
            <p>{t.settings.passwordPrompt}</p>
            <p>{t.settings.biometricsHint}</p>
            <div className="field">
              <label htmlFor="keel-bio-password">
                {t.settings.passwordLabel}
              </label>
              <PasswordInput
                t={t}
                id="keel-bio-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={password}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="off"
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void submitBiometrics();
                  }
                }}
              />
            </div>
            {error ? (
              <p className="lock-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                className={`primary${busy ? " disabled" : ""}`}
                type="button"
                disabled={busy || !password}
                onClick={() => void submitBiometrics()}
              >
                {enabled
                  ? t.settings.biometricTurnOff
                  : t.settings.biometricTurnOn}
              </button>
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={closeBiometricDialog}
              >
                {t.settings.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {askingDuress ? (
        <div
          ref={duressDialogRef}
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={
            duressEnabled
              ? t.settings.duressConfirmOff
              : t.settings.duressConfirmOn
          }
        >
          <div className="dialog">
            <h2>
              {duressEnabled
                ? t.settings.duressConfirmOff
                : t.settings.duressConfirmOn}
            </h2>
            <p>
              {duressEnabled
                ? t.settings.duressDisableNote
                : t.settings.duressEnableNote}
            </p>
            <div className="field">
              <label htmlFor="keel-duress-current-password">
                {t.settings.currentPasswordLabel}
              </label>
              <PasswordInput
                t={t}
                id="keel-duress-current-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={currentPassword}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="off"
                onChange={(event) => setCurrentPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    if (duressEnabled) {
                      void submitDuressDisable();
                    }
                  }
                }}
              />
            </div>
            {duressEnabled ? null : (
              <>
                <div className="field">
                  <label htmlFor="keel-duress-password">
                    {t.settings.duressLabel}
                  </label>
                  <PasswordInput
                    t={t}
                    id="keel-duress-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={duressPassword}
                    placeholder={t.settings.passwordPlaceholder}
                    autoComplete="off"
                    onChange={(event) => setDuressPassword(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="keel-duress-confirm">
                    {t.settings.duressConfirmLabel}
                  </label>
                  <PasswordInput
                    t={t}
                    id="keel-duress-confirm"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={duressConfirm}
                    placeholder={t.settings.passwordPlaceholder}
                    autoComplete="off"
                    onChange={(event) => setDuressConfirm(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        void submitDuressEnable();
                      }
                    }}
                  />
                </div>
              </>
            )}
            {error ? (
              <p className="lock-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                className={`primary${busy ? " disabled" : ""}`}
                type="button"
                disabled={
                  busy ||
                  !currentPassword ||
                  (duressEnabled
                    ? false
                    : !duressPassword || !duressConfirm)
                }
                onClick={() =>
                  void (duressEnabled
                    ? submitDuressDisable()
                    : submitDuressEnable())
                }
              >
                {duressEnabled
                  ? t.settings.duressTurnOff
                  : t.settings.duressTurnOn}
              </button>
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={closeDuressDialog}
              >
                {t.settings.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {askingExpiry ? (
        <div
          ref={expiryDialogRef}
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-labelledby="expiry-sheet-title"
        >
          <div className="sheet sheet-dock expiry-sheet">
            <div className="sheet-handle" aria-hidden="true" />
            <div className="sheet-head">
              <h2 id="expiry-sheet-title">{t.settings.disappearing.title}</h2>
              <button
                className="ghost"
                type="button"
                data-native-close
                aria-label={t.report.close}
                disabled={expiryBusy}
                onClick={closeExpiryDialog}
              >
                {t.close}
              </button>
            </div>
            <div
              ref={expiryMenuRef}
              className="dock-group-card"
              role="menu"
              aria-labelledby="expiry-sheet-title"
            >
              {MESSAGE_EXPIRY_OPTIONS.map((option) => {
                const selected = messageExpiry === option.secs;
                return (
                  <button
                    key={option.secs === null ? "off" : String(option.secs)}
                    className="dock-row"
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    disabled={expiryBusy || expiryLoading}
                    onClick={() => void selectMessageExpiry(option.secs)}
                  >
                    <span className="grow">
                      <span className="label">{option.label(t)}</span>
                    </span>
                    {selected ? (
                      <span className="value expiry-check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            <p className="dock-note expiry-note">
              {t.settings.disappearing.note}
            </p>
            <p className="dock-note expiry-note">
              {t.settings.disappearing.nextSignInNote}
            </p>
            {expiryLoading ? (
              <p className="dock-note expiry-note" role="status">
                {t.settings.disappearing.loading}
              </p>
            ) : null}
            {expiryErrorText ? (
              <p className="report-error" role="alert">
                {expiryErrorText}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {askingAutoLock ? (
        <div
          ref={autoLockDialogRef}
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.settings.autoLock.title}
        >
          <div className="dialog">
            <h2>{t.settings.autoLock.title}</h2>
            <div className="auto-lock-options">
              {AUTO_LOCK_MINUTES_OPTIONS.map((option) => (
                <button
                  key={option}
                  className={`settings-row auto-lock-option${
                    autoLock === option ? " selected" : ""
                  }`}
                  type="button"
                  aria-pressed={autoLock === option}
                  disabled={autoLockBusy}
                  onClick={() => void selectAutoLock(option)}
                >
                  <span className="auto-lock-option-text">
                    <span className="auto-lock-option-value">
                      {t.settings.autoLockValue(option)}
                    </span>
                    <span className="auto-lock-option-description">
                      {t.settings.autoLock.describe(option)}
                    </span>
                  </span>
                  {autoLock === option ? (
                    <span className="auto-lock-check" aria-hidden="true">
                      ✓
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
            <p>{t.settings.autoLock.hint}</p>
            {autoLockError ? (
              <p className="lock-error" role="alert">
                {autoLockError}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                className="secondary"
                type="button"
                disabled={autoLockBusy}
                onClick={closeAutoLockDialog}
              >
                {t.settings.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {link ? (
        <div
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-labelledby="keel-link-title"
        >
          <div className="sheet" ref={linkDialogRef}>
            <div className="sheet-head">
              <h2 id="keel-link-title">{link.label}</h2>
              <button
                className="ghost"
                type="button"
                data-native-close
                onClick={closeLink}
              >
                {t.close}
              </button>
            </div>
            <p className="hint">{t.settings.linkUnavailable}</p>
            <p className="mono settings-url">{link.href}</p>
            <div className="dialog-actions">
              <button
                className="secondary"
                type="button"
                onClick={() => void copyLink(link.href)}
              >
                {linkCopy === "copied"
                  ? t.settings.address.copied
                  : t.settings.address.copy}
              </button>
            </div>
            {linkCopy === "failed" ? (
              <p className="lock-error" role="alert">
                {t.settings.address.copyFailed}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {exportOpen ? (
        <ExportSecretPage
          core={core}
          t={t}
          onClose={() => setExportOpen(false)}
        />
      ) : null}
    </div>
  );
}
