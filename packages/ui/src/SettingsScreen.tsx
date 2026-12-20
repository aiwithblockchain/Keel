import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  AUTO_LOCK_MINUTES_OPTIONS,
  type AppSettingsTarget,
  type AutoLockMinutes,
  type BiometryKind,
  type CommandError,
  type PermissionKind,
  type PermissionState,
  type ProfileGetResponse,
  type PushState,
  type VaultStatus,
} from "@keel/contracts";

import type { DocContent, Strings } from "./i18n.ts";
import { resolveLocale } from "./i18n.ts";
import { AccountDeletionPage } from "./AccountDeletionPage.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { AvatarImage } from "./AvatarImage.tsx";
import { BlockedAccounts } from "./BlockedAccounts.tsx";
import { shortAddress } from "./chats.ts";
import { ExportSecretPage } from "./ExportSecretPage.tsx";
import type { ExportKind } from "./exportSecret.ts";
import { useMembership } from "./CoreProvider.tsx";
import { DemoModePage } from "./demo/DemoModePage.tsx";
import { demoSettingsEntry } from "./demo/demoSection.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import { useMenuKeyboard } from "./menuKeyboard.ts";
import {
  demoBlocked,
  resetDemoData,
  subscribeDemo,
} from "./demo/demoStore.ts";
import { MembershipPage, type MembershipPlan } from "./MembershipPage.tsx";
import {
  formatMembershipDate,
  membershipErrorStrings,
  membershipStrings,
} from "./membershipI18n.ts";
import {
  canPurchaseMembership,
  indexMembershipProducts,
  membershipErrorCode,
  membershipProductsView,
  openMembershipManagement,
  purchaseMembershipPlan,
  restoreMembershipPurchases,
} from "./membershipPurchase.ts";
import { membershipPhase, refreshMembership } from "./membershipState.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import {
  effectivePushEnabled,
  pushSwitchAction,
  reconcileWeakPromptKind,
  weakPromptAllowsRetry,
  type PushPromptController,
  type WeakPromptKind,
} from "./pushPrompt.ts";
import {
  PERMISSION_ROWS,
  permissionRowAction,
  visiblePermissionRows,
} from "./permissionCenter.ts";
import {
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
  notificationRootValue,
  notificationRowKind,
  pushRootValue,
  SETTINGS_SECTIONS,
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
  accountEntry = null,
  onAccountShareBack,
  pushPrompt = null,
  active = true,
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
   * Share your address from Chats empty / New chat: opens the existing
   * account page (Copy / Show QR) and returns to that Chats page on back.
   */
  accountEntry?: { token: number; from: "chats" | "new" } | null;
  onAccountShareBack?: () => void;
  /** Shared D31 push controls; absent means the shell has no push commands. */
  pushPrompt?: PushPromptController | null;
  /** Settings tab is the visible surface; hidden tabs never claim weak prompts. */
  active?: boolean;
}) {
  const versionLabel = formatVersionLabel(appVersion, appBuild);
  const [page, setPage] = useState<SettingsPage>("root");
  const [themePreference, setThemePreferenceState] =
    useState<ThemePreference>(() => readThemePreference());
  const [exportKind, setExportKind] = useState<ExportKind | null>(null);
  const exportOpenRef = useRef(false);
  exportOpenRef.current = exportKind !== null;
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

  const accountFromShareRef = useRef(false);
  useEffect(() => {
    if (!accountEntry) {
      return;
    }
    accountFromShareRef.current = true;
    setAskingPassword(false);
    setPassword("");
    setError("");
    setPage("account");
  }, [accountEntry]);

  useEffect(() => {
    if (page !== "account") {
      setAccountDeleting(false);
    }
  }, [page]);
  const [permissions, setPermissions] = useState<PermissionState[] | null>(
    null,
  );
  const [permissionError, setPermissionError] = useState("");
  const [requestingNotifications, setRequestingNotifications] =
    useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState("");
  const [pushWeakKind, setPushWeakKind] = useState<WeakPromptKind | null>(
    null,
  );
  const [pushWeakBusy, setPushWeakBusy] = useState(false);
  const pushSupported = pushPrompt?.supported === true;
  const pushState: PushState | null = pushSupported
    ? (pushPrompt?.push ?? null)
    : null;
  const pushRefreshFailed = pushPrompt?.refreshFailed === true;
  const pushRefresh = pushPrompt?.refresh;
  const pushClaimWeakRef = useRef(pushPrompt?.claimWeakPrompt);
  pushClaimWeakRef.current = pushPrompt?.claimWeakPrompt;
  const activeRef = useRef(active);
  activeRef.current = active;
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
  const restartRef = useRef(false);
  useEffect(() => {
    restartRef.current = restartOpen;
  }, [restartOpen]);
  const { address } = useSessionView();
  const membershipStore = useMembership();
  const membershipSnapshot = useSyncExternalStore(
    membershipStore.subscribe,
    membershipStore.getSnapshot,
    membershipStore.getSnapshot,
  );
  // The root row always names the feature; the value shows how long the
  // membership lasts (or the starting price while it is free). No price is
  // derived beyond the store-backed page copy below.
  const membershipLocale = resolveLocale(
    typeof document !== "undefined" ? document.documentElement.lang : "",
  );
  const membershipT = membershipStrings(membershipLocale);
  const membershipPhaseNow = membershipPhase(membershipSnapshot, Date.now());
  const membershipChecking = membershipPhaseNow === "unknown";
  const membershipActive = membershipPhaseNow === "active";
  const membershipDaysLeft =
    membershipSnapshot && membershipSnapshot.status.until > 0
      ? Math.ceil(
          (membershipSnapshot.status.until - Date.now()) / 86_400_000,
        )
      : 0;
  const membershipValue = membershipChecking
    ? membershipT.checkingValue
    : membershipSnapshot &&
        membershipActive &&
        membershipSnapshot.status.until > 0
      ? membershipDaysLeft > 0 && membershipDaysLeft <= 7
        ? membershipT.endsInDays(membershipDaysLeft)
        : membershipT.memberUntil(
            formatMembershipDate(membershipSnapshot.status.until),
          )
      : t.settings.account.free;
  const membershipUntilLabel =
    membershipSnapshot && membershipSnapshot.status.until > 0
      ? formatMembershipDate(membershipSnapshot.status.until)
      : undefined;
  const membershipCanPurchase = canPurchaseMembership(platform, core);
  const [membershipStoreProducts, setMembershipStoreProducts] = useState<
    ReturnType<typeof indexMembershipProducts> | null
  >(null);
  const [membershipPurchasing, setMembershipPurchasing] = useState(false);
  const [membershipRestoring, setMembershipRestoring] = useState(false);
  const [membershipError, setMembershipError] = useState("");
  const [membershipRestoreError, setMembershipRestoreError] = useState("");
  const [membershipRestoreResult, setMembershipRestoreResult] = useState<
    "restored" | "none" | null
  >(null);
  const [membershipNotice, setMembershipNotice] = useState("");
  const membershipProductsRequested = useRef(false);
  const membershipProducts = membershipProductsView(membershipStoreProducts);
  const permissionReading = useRef(false);

  useEffect(() => {
    if (
      page !== "membership" ||
      !membershipCanPurchase ||
      membershipProductsRequested.current
    ) {
      return;
    }
    const purchases = platform.purchases;
    if (!purchases || typeof purchases.products !== "function") {
      return;
    }
    membershipProductsRequested.current = true;
    void purchases
      .products()
      .then((list) => {
        setMembershipStoreProducts(indexMembershipProducts(list));
      })
      .catch(() => {
        membershipProductsRequested.current = false;
      });
  }, [page, membershipCanPurchase, platform]);

  useEffect(() => {
    if (page !== "membership") {
      return;
    }
    setMembershipError("");
    setMembershipRestoreError("");
    setMembershipRestoreResult(null);
    setMembershipNotice("");
  }, [page]);

  async function purchaseMembership(plan: MembershipPlan): Promise<void> {
    if (membershipPurchasing || !membershipCanPurchase) {
      return;
    }
    setMembershipPurchasing(true);
    setMembershipError("");
    setMembershipRestoreResult(null);
    setMembershipNotice("");
    const epoch = membershipStore.epoch;
    try {
      const outcome = await purchaseMembershipPlan(plan, {
        core,
        platform,
        products: membershipStoreProducts,
      });
      if (outcome.result === "cancelled") {
        return;
      }
      if (outcome.result === "pending") {
        setMembershipNotice(membershipT.purchasePendingNotice);
        return;
      }
      if (membershipStore.epoch !== epoch) {
        return;
      }
      if (outcome.status) {
        membershipStore.apply(outcome.status);
      }
      if (outcome.pendingConfirmation) {
        setMembershipNotice(membershipT.purchaseStagedNotice);
      } else if (!outcome.status) {
        void refreshMembership(membershipStore, core);
      }
    } catch (failure) {
      setMembershipError(
        membershipErrorStrings(membershipErrorCode(failure), membershipLocale),
      );
    } finally {
      setMembershipPurchasing(false);
    }
  }

  async function restoreMembershipFromStore(): Promise<void> {
    if (membershipRestoring || !membershipCanPurchase) {
      return;
    }
    setMembershipRestoring(true);
    setMembershipError("");
    setMembershipRestoreError("");
    setMembershipRestoreResult(null);
    setMembershipNotice("");
    const epoch = membershipStore.epoch;
    try {
      const outcome = await restoreMembershipPurchases({
        core,
        platform,
        products: membershipStoreProducts,
      });
      if (membershipStore.epoch !== epoch) {
        return;
      }
      if (outcome.status) {
        membershipStore.apply(outcome.status);
      }
      if (
        outcome.submitted > 0 ||
        (outcome.status && outcome.status.until > Date.now())
      ) {
        setMembershipRestoreResult("restored");
      } else if (outcome.pendingConfirmation) {
        setMembershipNotice(membershipT.restoreStagedNotice);
      } else {
        setMembershipRestoreResult("none");
      }
    } catch (failure) {
      setMembershipRestoreError(
        membershipErrorStrings(membershipErrorCode(failure), membershipLocale),
      );
    } finally {
      setMembershipRestoring(false);
    }
  }

  async function openStoreMembershipManagement(): Promise<void> {
    if (!membershipCanPurchase) {
      return;
    }
    setMembershipError("");
    try {
      await openMembershipManagement(platform);
    } catch (failure) {
      setMembershipError(
        membershipErrorStrings(membershipErrorCode(failure), membershipLocale),
      );
    }
  }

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

  // Root blocked row (§5.2): merged demo count, debounced on relation changes,
  // blank on failure. Never blocks the page.
  const blockedReading = useRef(false);
  const refreshBlockedCount = useCallback(async () => {
    if (blockedReading.current) {
      return;
    }
    blockedReading.current = true;
    try {
      const list = await core.blockList();
      const demo = __KEEL_DEMO__ === true ? demoBlocked() : [];
      setBlockedCount(list.blocks.length + demo.length);
    } catch {
      setBlockedCount(undefined);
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

  // Reading status never prompts; only an explicit row tap does.
  const refreshPermissions = useCallback(async () => {
    if (permissionReading.current) {
      return;
    }
    permissionReading.current = true;
    try {
      const next = await Promise.all(
        PERMISSION_ROWS.map((kind) => platform.getPermission(kind)),
      );
      setPermissions(next);
      setPermissionError("");
    } catch {
      setPermissionError(t.settings.permissionReadFailed);
    } finally {
      permissionReading.current = false;
    }
  }, [platform, t]);

  useEffect(() => {
    if (
      page !== "permissions" &&
      page !== "notifications" &&
      page !== "root"
    ) {
      return;
    }
    void refreshPermissions();
    // System settings can change while the app is in the background; re-read
    // on resume instead of trusting the settings page having opened.
    return platform.subscribeAppState((state) => {
      if (state === "active") {
        void refreshPermissions();
      }
    });
  }, [page, platform, refreshPermissions]);

  // D31: entering the root/notifications reads push_status (never a system
  // prompt) and re-reads on foreground resume. The notifications page may show
  // its extra inline reminder once per foreground session, sharing the same
  // persisted frequency state as Chat and the strong recommendation.
  useEffect(() => {
    if (!pushSupported || !pushRefresh || !active) {
      return undefined;
    }
    if (page !== "root" && page !== "notifications") {
      return undefined;
    }
    let cancelled = false;
    const read = async () => {
      const next = await pushRefresh();
      if (
        cancelled ||
        next === null ||
        pageRef.current !== "notifications" ||
        !activeRef.current ||
        platform.getAppState() !== "active" ||
        (typeof document !== "undefined" &&
          document.visibilityState === "hidden")
      ) {
        return;
      }
      const claimed = pushClaimWeakRef.current?.() ?? null;
      setPushWeakKind((current) =>
        reconcileWeakPromptKind(current, claimed, next),
      );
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
  }, [active, page, platform, pushRefresh, pushSupported]);

  useEffect(() => {
    if (page !== "notifications" || !active) {
      setPushWeakKind(null);
    }
  }, [active, page]);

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
            setExportKind(null);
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
          if (pageRef.current === "account" && accountFromShareRef.current) {
            leaveAccount();
            return true;
          }
          setPage("root");
          setAskingPassword(false);
          setPassword("");
          setError("");
        } else {
          backToSecurity();
        }
        return true;
      },
    );
  }, [platform, onBack, onBackAtRoot, onAccountShareBack]);

  useEffect(() => {
    setCurrent(status);
  }, [status]);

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
    setPage("password");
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
    setPage("security");
  }

  // Account opened from Chats empty / New chat returns to that page instead
  // of the Settings root; the ordinary account page returns to the root.
  function leaveAccount() {
    if (accountFromShareRef.current) {
      accountFromShareRef.current = false;
      setAccountDeleting(false);
      setPage("root");
      onAccountShareBack?.();
      return;
    }
    setPage("root");
  }

  // Entering Lock & password starts clean: no notice or error from a page the
  // user visited before.
  function openSettingsPage(next: SettingsPage) {
    if (next === "security") {
      resetForm();
      setNotice("");
    }
    setPage(next);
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
      setPage("security");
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

  async function openSystemSettings(target: AppSettingsTarget) {
    const opened = await platform
      .openAppSettings(target)
      .catch(() => false);
    if (!opened) {
      setPermissionError(t.settings.actionFailed);
    }
  }

  // The only place a system prompt can appear from Settings; called by an
  // explicit row tap, never on page entry.
  async function requestNotifications() {
    if (requestingNotifications) {
      return;
    }
    setRequestingNotifications(true);
    setPermissionError("");
    try {
      await platform.requestNotificationPermission();
    } catch {
      setPermissionError(t.settings.actionFailed);
    } finally {
      await refreshPermissions();
      setRequestingNotifications(false);
    }
  }

  async function togglePush(enabled: boolean) {
    if (!pushPrompt || pushBusy) {
      return;
    }
    setPushBusy(true);
    setPushError("");
    try {
      const outcome = await pushPrompt.setEnabled(enabled);
      if (!outcome.ok && !outcome.denied) {
        setPushError(t.settings.actionFailed);
      }
    } finally {
      setPushBusy(false);
    }
  }

  function handlePushSwitch() {
    if (pushState === null || pushBusy) {
      return;
    }
    switch (pushSwitchAction(pushState)) {
      case "open-settings":
        void openPushSettings();
        return;
      case "enable":
        void togglePush(true);
        return;
      case "disable":
        void togglePush(false);
    }
  }

  async function openPushSettings(): Promise<boolean> {
    setPushError("");
    try {
      const opened = await platform.openAppSettings("notifications");
      if (!opened) {
        setPushError(t.settings.actionFailed);
      }
      return opened;
    } catch {
      setPushError(t.settings.actionFailed);
      return false;
    }
  }

  async function openWeakPushSettings(kind: WeakPromptKind): Promise<void> {
    if (!(await openPushSettings())) {
      return;
    }
    pushPrompt?.acknowledgeWeakPrompt(kind);
    setPushWeakKind(null);
  }

  async function actOnWeakPush(kind: WeakPromptKind) {
    if (kind === "denied" && !weakPromptAllowsRetry(kind, platform.kind)) {
      await openWeakPushSettings(kind);
      return;
    }
    if (!pushPrompt || pushWeakBusy) {
      return;
    }
    setPushWeakBusy(true);
    setPushError("");
    try {
      const outcome = await pushPrompt.setEnabled(true);
      if (outcome.ok || outcome.denied) {
        setPushWeakKind(null);
      } else {
        setPushError(t.pushPrompt.weakEnableFailed);
      }
    } finally {
      setPushWeakBusy(false);
    }
  }

  function dismissWeakPush(kind: WeakPromptKind) {
    pushPrompt?.dismissWeakPrompt(kind);
    setPushWeakKind(null);
    setPushError("");
  }

  function weakPushTitle(kind: WeakPromptKind): string {
    switch (kind) {
      case "undetermined":
        return t.pushPrompt.weakTitleUndetermined;
      case "denied":
        return t.pushPrompt.weakTitleDenied;
      case "appOff":
        return t.pushPrompt.weakTitleAppOff;
    }
  }

  function weakPushBody(kind: WeakPromptKind): string {
    switch (kind) {
      case "undetermined":
        return t.pushPrompt.weakBodyUndetermined;
      case "denied":
        return t.pushPrompt.weakBodyDenied;
      case "appOff":
        return t.pushPrompt.weakBodyAppOff;
    }
  }

  function permissionName(state: PermissionState): string {
    switch (state.kind) {
      case "notifications":
        return t.settings.permissionNotifications;
      case "camera":
        return t.settings.permissionCamera;
      case "faceId":
        return t.settings.permissionFaceId;
      case "cellularData":
        return t.settings.permissionCellular;
      default:
        return state.kind;
    }
  }

  function permissionStatusLabel(state: PermissionState): string {
    switch (state.status) {
      case "granted":
        return t.settings.permissionAllowed;
      case "denied":
        return t.settings.permissionDenied;
      case "restricted":
        return t.settings.permissionRestricted;
      case "limited":
        return t.settings.permissionLimited;
      case "notDetermined":
        return t.settings.permissionNotAsked;
      default:
        return t.settings.permissionUnknown;
    }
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
      case "notifications":
        return t.settings.notificationsPage.title;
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

  // The permissions page renders only groups with implemented rows; the
  // camera row arrives with E3, photos and microphone still with S6.
  const permissionStates = visiblePermissionRows(permissions ?? []);
  const mediaPermissionRows = permissionStates.filter(
    (state) =>
      state.kind === "camera" ||
      state.kind === "photos" ||
      state.kind === "microphone",
  );
  const notificationPermissionRows = permissionStates.filter(
    (state) => state.kind === "notifications",
  );

  // Notifications (S4): one state row on the page and its value on the root.
  // The read never prompts; until the first read lands both stay empty.
  const notificationState =
    permissions?.find((state) => state.kind === "notifications") ?? null;
  const notificationKind =
    permissions === null ? null : notificationRowKind(notificationState);
  const notificationValue =
    pushSupported && pushState !== null
      ? pushRootValue(pushState, t)
      : notificationKind === null
        ? undefined
        : notificationRootValue(notificationKind, t);
  const pushPermissionValue =
    pushState === null
      ? undefined
      : pushState.permission === "granted"
        ? t.settings.notificationsPage.on
        : pushState.permission === "undetermined"
          ? t.settings.notificationsPage.notAsked
          : t.settings.notificationsPage.systemOff;
  const pushSwitchOn =
    pushState !== null && effectivePushEnabled(pushState);
  const pushHint =
    pushState === null
      ? ""
      : pushState.permission === "denied"
        ? t.settings.notificationsPage.deniedHint
        : pushState.permission === "undetermined"
          ? t.settings.notificationsPage.undeterminedHint
          : pushState.enabled
            ? t.settings.notificationsPage.grantedHint
            : t.settings.notificationsPage.offHint;

  // Only an explicit tap on an undecided row may show the one system prompt.
  // With push controls the notification request is owned by push_set_enabled.
  async function requestPermission(kind: PermissionKind): Promise<void> {
    if (pushSupported && kind === "notifications") {
      return;
    }
    try {
      await platform.requestPermission(kind);
    } catch {
      setPermissionError(t.settings.permissionReadFailed);
      return;
    }
    await refreshPermissions();
  }

  function permissionRow(state: PermissionState) {
    const action = permissionRowAction(state, {
      pushControlsSupported: pushSupported,
    });
    const body = (
      <>
        <span>{permissionName(state)}</span>
        <span
          className={`perm-status${state.status === "granted" ? " allowed" : ""}`}
        >
          {permissionStatusLabel(state)}
        </span>
        {action === "settings" ? (
          <>
            <span className="settings-value link">
              {t.settings.permissionOpenSettings}
            </span>
            <span className="settings-chevron">›</span>
          </>
        ) : null}
      </>
    );
    if (action === "request") {
      return (
        <button
          className="settings-row"
          type="button"
          key={state.kind}
          onClick={() => void requestPermission(state.kind)}
        >
          {body}
        </button>
      );
    }
    return action === "settings" ? (
      <button
        className="settings-row"
        type="button"
        key={state.kind}
        onClick={() =>
          void openSystemSettings(
            state.kind === "notifications" ? "notifications" : "app",
          )
        }
      >
        {body}
      </button>
    ) : (
      <div className="settings-row" key={state.kind}>
        {body}
      </div>
    );
  }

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
              onClick={() => {
                if (page === "account") {
                  // The account page closes its dialogs, the delete page or
                  // the picker first; otherwise return to its origin.
                  if (!accountBackRef.current?.()) {
                    leaveAccount();
                  }
                } else if (page === "security") {
                  setPage("root");
                  setAskingPassword(false);
                  setPassword("");
                  setError("");
                } else if (page === "storage") {
                  // Same as system back: the page may hold the confirm
                  // dialog open (and block leaving while clearing).
                  if (!storageBackRef.current?.()) {
                    setPage("root");
                  }
                } else if (page === "membership") {
                  // Same as system back (settingsBackAction → root); the page
                  // is a direct child of the settings root, not of Security.
                  setPage("root");
                } else if (page === "about") {
                  // Direct child of the settings root as well.
                  setPage("root");
                } else if (
                  page === "blocked" ||
                  page === "permissions" ||
                  page === "notifications" ||
                  page === "appearance"
                ) {
                  // Direct children of the root after the §5/S4 splits.
                  setPage("root");
                } else {
                  backToSecurity();
                }
              }}
            >
              ←
            </button>
          ) : null}
            <h1>
              {page === "account"
                ? accountDeleting
                  ? t.account.deleteTitle
                  : t.account.title
                : title()}
            </h1>
            {demoOn ? (
              <span className="demo-badge">{t.demo.badge}</span>
            ) : null}
          </div>
      <div className="content settings">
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
                onClick={() => setPage("account")}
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
                    className={`tier-badge ${membershipChecking ? "checking" : membershipActive ? "plus" : "free"}`}
                  >
                    {membershipChecking
                      ? membershipT.badgeChecking
                      : membershipActive
                        ? t.settings.account.plus
                        : t.settings.account.free}
                  </span>
                </span>
                <span className="settings-chevron">›</span>
              </button>
            </section>

            {sections.map((section) => (
              <section
                className="settings-section"
                key={section.id}
                aria-label={section.title(t)}
              >
                <h2 className="settings-group-head">{section.title(t)}</h2>
                <div className="settings-card">
                  {section.entries.map((entry) => {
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
                              : entry.value === "notifications"
                                ? notificationValue
                                : undefined;
                      const label = entry.label(t);
                      return (
                        <button
                          className="settings-row"
                          type="button"
                          key={entry.id}
                          onClick={() => openSettingsPage(entry.page)}
                        >
                          <span>{label}</span>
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
                          <span>{entry.label(t)}</span>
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
                          <span>{entry.label(t)}</span>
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
                          <span>{entry.label(t)}</span>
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
              </section>
            ))}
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
              return (
                <button
                  key={option.value}
                  className={`settings-row appearance-option${selected ? " selected" : ""}`}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => chooseThemePreference(option.value)}
                >
                  <span>{option.label(t)}</span>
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
                <span>{t.brand}</span>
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
                <span>{t.settings.rows.licenses}</span>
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
                <span>{t.settings.rows.productBoundary}</span>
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
            onExport={(kind) => setExportKind(kind)}
            onDeletingChange={setAccountDeleting}
            membershipT={membershipT}
            membershipPhase={membershipPhaseNow}
            membershipUntilLabel={membershipUntilLabel}
            membershipCanUpgrade={membershipCanPurchase}
            onOpenMembership={() => setPage("membership")}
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
                  <span>{bioName}</span>
                  <span
                    className={`switch${enabled ? " on" : ""}`}
                    aria-hidden="true"
                  >
                    <span className="switch-knob" />
                  </span>
                </button>
              ) : (
                <div className="settings-row" aria-disabled="true">
                  <span>{bioName}</span>
                  <span className="settings-value">{bioState}</span>
                </div>
              )}
              <button
                ref={autoLockRowRef}
                className="settings-row"
                type="button"
                onClick={openAutoLock}
              >
                <span>{t.settings.autoLock.title}</span>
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
                  <span>{t.settings.changePassword}</span>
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
                  <span>{t.settings.duressPassword}</span>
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

        {page === "notifications" ? (
          pushSupported ? (
            <>
              {pushWeakKind !== null ? (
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
                        onClick={() => void openWeakPushSettings(pushWeakKind)}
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
                        onClick={() => void openWeakPushSettings(pushWeakKind)}
                      >
                        {t.pushPrompt.weakOpenSettings}
                      </button>
                    ) : null}
                    <button
                      className="ghost"
                      type="button"
                      disabled={pushWeakBusy}
                      onClick={() => dismissWeakPush(pushWeakKind)}
                    >
                      {t.pushPrompt.weakDismiss}
                    </button>
                  </div>
                </div>
              ) : null}
              {pushState === null ? (
                <>
                  <div className="settings-card">
                    <div className="settings-row">
                      <span>{t.settings.notificationsPage.title}</span>
                      <span className="settings-value">—</span>
                    </div>
                  </div>
                  {pushRefreshFailed ? (
                    <>
                      <p className="hint lock-error" role="alert">
                        {t.settings.notificationsPage.loadFailed}
                      </p>
                      <div className="settings-actions push-notifications-actions">
                        <button
                          className="secondary"
                          type="button"
                          onClick={() => void pushPrompt?.refresh()}
                        >
                          {t.retry}
                        </button>
                      </div>
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  <div className="settings-card">
                    <button
                      className="settings-row"
                      type="button"
                      role="switch"
                      aria-checked={pushSwitchOn}
                      aria-label={t.settings.notificationsPage.appSwitch}
                      disabled={pushBusy}
                      onClick={() => void handlePushSwitch()}
                    >
                      <span>{t.settings.notificationsPage.appSwitch}</span>
                      <span
                        className={`switch${pushSwitchOn ? " on" : ""}`}
                        aria-hidden="true"
                      >
                        <span className="switch-knob" />
                      </span>
                    </button>
                    <div className="settings-row">
                      <span>{t.settings.notificationsPage.permissionLabel}</span>
                      <span className="settings-value">
                        {pushPermissionValue}
                      </span>
                    </div>
                    {pushState.permission === "denied" ? (
                      <button
                        className="settings-row"
                        type="button"
                        onClick={() => void openPushSettings()}
                      >
                        <span>{t.settings.notificationsPage.openSettings}</span>
                        <span className="settings-chevron">›</span>
                      </button>
                    ) : null}
                  </div>
                  {pushState.permission === "undetermined" ? (
                    <div className="settings-actions push-notifications-actions">
                      <button
                        className="primary"
                        type="button"
                        disabled={pushBusy}
                        onClick={() => void togglePush(true)}
                      >
                        {t.settings.notificationsPage.enable}
                      </button>
                    </div>
                  ) : null}
                  <p className="hint">{pushHint}</p>
                  <p className="hint">
                    {t.settings.notificationsPage.appSwitchHint}
                  </p>
                </>
              )}
              {pushError ? (
                <p className="lock-error" role="alert">
                  {pushError}
                </p>
              ) : null}
            </>
          ) : (
            <>
              {notificationKind === null ? null : (
                <>
                  <div className="settings-card">
                    {notificationKind === "on" ? (
                      <div className="settings-row">
                        <span>{t.settings.notificationsPage.title}</span>
                        <span className="settings-value">
                          {t.settings.notificationsPage.on}
                        </span>
                      </div>
                    ) : notificationKind === "unavailable" ? (
                      <div className="settings-row">
                        <span>{t.settings.notificationsPage.title}</span>
                        <span className="settings-value">
                          {t.settings.notificationsPage.unavailableStatus}
                        </span>
                      </div>
                    ) : notificationKind === "request" ? (
                      <button
                        className="settings-row"
                        type="button"
                        disabled={requestingNotifications}
                        onClick={() => void requestNotifications()}
                      >
                        <span>{t.settings.notificationsPage.title}</span>
                        <span className="settings-value">
                          {t.settings.notificationsPage.notAsked}
                        </span>
                        <span className="settings-chevron">›</span>
                      </button>
                    ) : (
                      <button
                        className="settings-row"
                        type="button"
                        onClick={() => void openSystemSettings("notifications")}
                      >
                        <span>
                          {notificationKind === "systemOff"
                            ? t.settings.notificationsPage.systemOffTitle
                            : t.settings.notificationsPage.title}
                        </span>
                        <span className="settings-value link">
                          {t.settings.permissionOpenSettings}
                        </span>
                        <span className="settings-chevron">›</span>
                      </button>
                    )}
                  </div>
                  {notificationKind === "unavailable" ? (
                    <p className="hint">
                      {t.settings.notificationsPage.unavailable}
                    </p>
                  ) : notificationKind === "on" ? (
                    <p className="hint">{t.settings.notificationsPage.onHint}</p>
                  ) : (
                    <p className="hint">{t.settings.notificationsPage.hint}</p>
                  )}
                </>
              )}
              {permissionError ? (
                <p className="lock-error" role="alert">
                  {permissionError}
                </p>
              ) : null}
            </>
          )
        ) : null}

        {page === "permissions" ? (
          <div className="permissions">
            {mediaPermissionRows.length > 0 ? (
              <>
                <div className="settings-group-head">
                  {t.settings.permissionsMedia}
                </div>
                <div className="settings-card">
                  {mediaPermissionRows.map((state) => permissionRow(state))}
                </div>
              </>
            ) : null}
            {notificationPermissionRows.length > 0 ? (
              <>
                <div className="settings-group-head">
                  {t.settings.groups.notifications}
                </div>
                <div className="settings-card">
                  {notificationPermissionRows.map((state) =>
                    permissionRow(state),
                  )}
                </div>
              </>
            ) : null}
            {permissionError ? (
              <p className="lock-error">{permissionError}</p>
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
              <input
                id="keel-current-password"
                type="password"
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
              <input
                id="keel-new-password"
                type="password"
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
              <input
                id="keel-confirm-password"
                type="password"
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
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={backToSecurity}
              >
                {t.settings.cancel}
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
            purchasing={membershipPurchasing}
            restoring={membershipRestoring}
            error={membershipError}
            restoreError={membershipRestoreError}
            restoreResult={membershipRestoreResult}
            notice={membershipNotice}
            onPurchase={
              membershipCanPurchase
                ? (plan) => void purchaseMembership(plan)
                : undefined
            }
            onRestore={
              membershipCanPurchase
                ? () => void restoreMembershipFromStore()
                : undefined
            }
            onOpenStoreSubscriptions={
              membershipCanPurchase
                ? () => void openStoreMembershipManagement()
                : undefined
            }
            onOpenDoc={openDoc}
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
              <button className="ghost" type="button" onClick={closeDoc}>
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
              <input
                id="keel-bio-password"
                type="password"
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
              <input
                id="keel-duress-current-password"
                type="password"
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
                  <input
                    id="keel-duress-password"
                    type="password"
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
                  <input
                    id="keel-duress-confirm"
                    type="password"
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
              <button className="ghost" type="button" onClick={closeLink}>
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
      {exportKind ? (
        <ExportSecretPage
          core={core}
          t={t}
          kind={exportKind}
          onClose={() => setExportKind(null)}
        />
      ) : null}
    </div>
  );
}
