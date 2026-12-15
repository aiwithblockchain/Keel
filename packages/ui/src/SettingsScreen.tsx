import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import type {
  AppSettingsTarget,
  CommandError,
  PermissionState,
  ProfileGetResponse,
  VaultStatus,
} from "@keel/contracts";

import type { DocContent, Strings } from "./i18n.ts";
import { resolveLocale } from "./i18n.ts";
import { AccountDeletionPage } from "./AccountDeletionPage.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { AvatarImage } from "./AvatarImage.tsx";
import { BlockedAccounts } from "./BlockedAccounts.tsx";
import { shortAddress } from "./chats.ts";
import { useMembership } from "./CoreProvider.tsx";
import { DemoModePage } from "./demo/DemoModePage.tsx";
import { demoSettingsEntry } from "./demo/demoSection.ts";
import { resetDemoData } from "./demo/demoStore.ts";
import { MembershipPage } from "./MembershipPage.tsx";
import { formatMembershipDate, membershipStrings } from "./membershipI18n.ts";
import { membershipPhase } from "./membershipState.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { ProfilePage } from "./ProfilePage.tsx";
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
import { SETTINGS_SECTIONS, type SettingsDocument } from "./settingsSections.ts";
import { useSessionView } from "./sessionState.ts";
import { StoragePage } from "./StoragePage.tsx";
import type { VaultCoreClient } from "./types.ts";
import { lockVault } from "./vaultLock.ts";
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
 * Settings root and the Security & Privacy page that hosts biometrics,
 * password change and the duress password.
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
}) {
  const [page, setPage] = useState<SettingsPage>("root");
  const [current, setCurrent] = useState<VaultStatus | null>(status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [askingPassword, setAskingPassword] = useState(false);
  const [password, setPassword] = useState("");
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

  useEffect(() => {
    docRef.current = doc;
  }, [doc]);

  useEffect(() => {
    linkRef.current = link;
  }, [link]);

  const platform = usePlatform();
  const pageRef = useRef<SettingsPage>(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);
  const [permissions, setPermissions] = useState<PermissionState[] | null>(
    null,
  );
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [permissionError, setPermissionError] = useState("");
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  // Own profile: read when the profile page opens, replaced by every save's
  // response. `null` while the first read is in flight.
  const [profile, setProfile] = useState<ProfileGetResponse | null>(null);
  const [profileError, setProfileError] = useState("");
  const profileReading = useRef(false);
  const storageBackRef = useRef<(() => boolean) | null>(null);
  const accountBackRef = useRef<(() => boolean) | null>(null);
  const profileBackRef = useRef<(() => boolean) | null>(null);
  const demoBackRef = useRef<(() => boolean) | null>(null);
  // Restart demo reuses the deletion page (local erase) in demo builds only.
  const [restartOpen, setRestartOpen] = useState(false);
  const restartRef = useRef(false);
  useEffect(() => {
    restartRef.current = restartOpen;
  }, [restartOpen]);
  const { loggedIn, address } = useSessionView();
  const membershipStore = useMembership();
  const membershipSnapshot = useSyncExternalStore(
    membershipStore.subscribe,
    membershipStore.getSnapshot,
    membershipStore.getSnapshot,
  );
  // The root row shows the action for the current phase and only an
  // authoritative active date; no price is derived here (the membership page
  // owns purchase copy, and S5 will connect store pricing).
  const membershipActive =
    !!membershipSnapshot &&
    membershipPhase(membershipSnapshot, Date.now()) === "active";
  const membershipValue =
    membershipSnapshot &&
    membershipActive &&
    membershipSnapshot.status.until > 0
      ? formatMembershipDate(
          resolveLocale(
            typeof document !== "undefined"
              ? document.documentElement.lang
              : "",
          ),
          membershipSnapshot.status.until,
        )
      : undefined;
  const confirmingLogoutRef = useRef(false);
  useEffect(() => {
    confirmingLogoutRef.current = confirmingLogout;
  }, [confirmingLogout]);
  const permissionReading = useRef(false);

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
    if (page !== "profile" && page !== "root") {
      return;
    }
    void loadProfile();
  }, [page, loadProfile]);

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
    if (page !== "permissions") {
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
          // An open storage confirmation closes first, then the logout one.
          if (storageBackRef.current?.()) {
            return true;
          }
          // The account page owns the back press while a dialog is open.
          if (accountBackRef.current?.()) {
            return true;
          }
          // The profile page owns the back press while the avatar picker is
          // open: the picker closes and the page stays.
          if (profileBackRef.current?.()) {
            return true;
          }
          // With the logout confirmation open, back closes the dialog instead
          // of leaving the page (same rule as the requests confirmation).
          if (docRef.current) {
            setDoc(null);
            return true;
          }
          if (linkRef.current) {
            setLink(null);
            return true;
          }
          if (confirmingLogoutRef.current) {
            setConfirmingLogout(false);
            setLogoutError("");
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
  }, [platform, onBack, onBackAtRoot]);

  useEffect(() => {
    setCurrent(status);
  }, [status]);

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

  function label(): string {
    if (!commandsAvailable || !available) {
      return t.settings.biometricsUnavailable;
    }
    return enabled ? t.settings.biometricsEnabled : t.settings.biometricsDisabled;
  }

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
    setPage("duress");
  }

  function backToSecurity() {
    resetForm();
    setPage("security");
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
      setAskingPassword(false);
    } catch (failure) {
      setError(describe(failure as CommandError));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  async function submitPasswordChange() {
    if (busy || !core.vaultChangePassword) {
      return;
    }
    const problem = validatePasswordChange({
      currentPassword,
      newPassword,
      confirmPassword,
    });
    if (problem) {
      setError(vaultFormProblemMessage(problem, t));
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
      setNotice(t.settings.saved);
    } catch (failure) {
      setError(vaultCommandError(failure as CommandError, t));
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
      resetForm();
      setPage("security");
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
      resetForm();
      setPage("security");
      setNotice(t.settings.saved);
    } catch (failure) {
      setError(vaultCommandError(failure as CommandError, t));
    } finally {
      setBusy(false);
    }
  }

  async function requestNotifications() {
    if (permissionBusy) {
      return;
    }
    setPermissionBusy(true);
    setPermissionError("");
    try {
      const next = await platform.requestPermission("notifications");
      setPermissions((current) =>
        current
          ? current.map((state) =>
              state.kind === "notifications" ? next : state,
            )
          : [next],
      );
    } catch {
      setPermissionError(t.settings.actionFailed);
    } finally {
      setPermissionBusy(false);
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

  function permissionName(state: PermissionState): string {
    switch (state.kind) {
      case "notifications":
        return t.settings.permissionNotifications;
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

  // Logging out must not fake a signed-out state: a failed token clear keeps
  // the session (kernel returns INTERNAL), so the dialog stays open with a
  // retry hint and nothing navigates.
  const logout = useCallback(async () => {
    if (logoutBusy) {
      return;
    }
    setLogoutBusy(true);
    setLogoutError("");
    try {
      const result = await core.sessionLogout();
      if (!result.loggedOut) {
        setLogoutError(t.settings.logoutFailed);
        return;
      }
      // Unlocking the password is the sign-in, so ending the session must not
      // leave a Sign in card behind. Lock the vault: the next unlock signs in
      // silently with the vault keys. A failed lock fails closed: never show
      // the lock screen while the kernel vault may still be unlocked.
      try {
        await lockVault(core);
      } catch {
        setLogoutError(t.settings.account.lockFailed);
        return;
      }
      setConfirmingLogout(false);
      onLocked?.();
    } catch {
      setLogoutError(t.settings.logoutFailed);
    } finally {
      setLogoutBusy(false);
    }
  }, [core, logoutBusy, onLocked, t]);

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

  // The shell opens https/http/mailto; anything else (or a missing command)
  // falls back to a sheet whose link text can be copied.
  function openLink(href: string, label: string): void {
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
        return t.settings.security;
      case "permissions":
        return t.settings.permissions;
      case "password":
        return t.settings.changePassword;
      case "duress":
        return t.settings.duressPassword;
      case "blocked":
        return t.settings.blockedAccounts;
      case "storage":
        return t.settings.storage.title;
      case "account":
        return t.account.title;
      case "profile":
        return t.profile.title;
      case "membership":
        return membershipStrings(document.documentElement.lang).pageTitle;
      case "about":
        return t.settings.groups.about;
      case "demo":
        return t.demo.title;
    }
  }

  // The demo row is registered only in a demo build where the adapter agrees;
  // production never sees it. The About section gains one row, nothing else.
  const demoOn = __KEEL_DEMO__ === true && platform.demoMode === true;
  const sections = demoOn
    ? SETTINGS_SECTIONS.map((section) =>
        section.id === "about"
          ? { ...section, entries: [...section.entries, demoSettingsEntry()] }
          : section,
      )
    : SETTINGS_SECTIONS;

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
      <div className="content settings">
        {page !== "account" ? (
          <div className="settings-head">
            {page !== "root" ? (
            <button
              className="icon-btn"
              type="button"
              aria-label={t.back}
              onClick={() => {
                if (page === "security") {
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
                } else if (page === "profile") {
                  // The picker closes first; the page goes up otherwise. Both
                  // are one level under the account card.
                  if (!profileBackRef.current?.()) {
                    setPage("root");
                  }
                } else if (page === "membership") {
                  // Same as system back (settingsBackAction → root); the page
                  // is a direct child of the settings root, not of Security.
                  setPage("root");
                } else if (page === "about") {
                  // Direct child of the settings root as well.
                  setPage("root");
                } else {
                  backToSecurity();
                }
              }}
            >
              ←
            </button>
          ) : null}
            <h1>{title()}</h1>
            {demoOn ? (
              <span className="demo-badge">{t.demo.badge}</span>
            ) : null}
          </div>
        ) : null}

        {page === "root" ? (
          <>
            {/* §6.1: account card, then the six fixed groups, nothing else.
                Address, Copy/QR, export and delete live on the account page. */}
            <section
              className="settings-account"
              aria-label={t.account.title}
            >
              <button
                className="settings-account-main"
                type="button"
                onClick={() => setPage("profile")}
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
                    className={`tier-badge ${membershipActive ? "plus" : "free"}`}
                  >
                    {membershipActive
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
                {section.entries.map((entry) => {
                  if (entry.kind === "page") {
                    const value =
                      entry.value === "version"
                        ? appVersion
                        : entry.value === "membership"
                          ? membershipValue
                          : undefined;
                    const label =
                      entry.value === "membership"
                        ? membershipActive
                          ? t.settings.rows.manage
                          : t.settings.rows.upgrade
                        : entry.label(t);
                    return (
                      <button
                        className="settings-row"
                        type="button"
                        key={entry.id}
                        onClick={() => setPage(entry.page)}
                      >
                        <span>{label}</span>
                        {value ? (
                          <span
                            className={`settings-value${entry.value === "membership" ? " brass" : ""}`}
                          >
                            {value}
                          </span>
                        ) : null}
                        <span className="settings-chevron">›</span>
                      </button>
                    );
                  }
                  if (entry.kind === "action") {
                    if (entry.requiresSession && !loggedIn) {
                      return null;
                    }
                    return (
                      <button
                        className="settings-row"
                        type="button"
                        key={entry.id}
                        onClick={() => {
                          setLogoutError("");
                          setConfirmingLogout(true);
                        }}
                      >
                        <span>{entry.label(t)}</span>
                      </button>
                    );
                  }
                  if (entry.kind === "document") {
                    return (
                      <button
                        className="settings-row"
                        type="button"
                        key={entry.id}
                        onClick={() => setDoc(entry.doc)}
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
              </section>
            ))}
          </>
        ) : null}

        {page === "about" ? (
          <>
            <h2 className="settings-group-head">
              {t.settings.aboutPage.version}
            </h2>
            <div className="settings-row">
              <span>{t.brand}</span>
              <span className="settings-value">{appVersion}</span>
            </div>
            <h2 className="settings-group-head">{t.settings.aboutPage.legal}</h2>
            {(["terms", "privacy", "licenses"] as const).map((key) => (
              <button
                className="settings-row"
                type="button"
                key={key}
                onClick={() => setDoc(key)}
              >
                <span>{t.settings.rows[key]}</span>
                <span className="settings-chevron">›</span>
              </button>
            ))}
            <h2 className="settings-group-head">
              {t.settings.aboutPage.product}
            </h2>
            <button
              className="settings-row"
              type="button"
              onClick={() => setDoc("productBoundary")}
            >
              <span>{t.settings.rows.productBoundary}</span>
              <span className="settings-chevron">›</span>
            </button>
          </>
        ) : null}

        {page === "account" ? (
          <AccountPage
            core={core}
            t={t}
            backRef={accountBackRef}
            onExit={() => setPage("root")}
            onDeleted={onAccountDeleted}
          />
        ) : null}

        {page === "profile" ? (
          <>
            {profileError ? (
              <div className="chats-error" role="alert">
                <strong>{profileError}</strong>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => void loadProfile()}
                >
                  {t.retry}
                </button>
              </div>
            ) : profile ? (
              <ProfilePage
                t={t}
                profile={{
                  nickname: profile.nickname ?? null,
                  // The kernel's effective id already covers "never picked".
                  avatarId: profile.effectiveAvatarId,
                }}
                address={address}
                backRef={profileBackRef}
                onSaveNickname={saveProfileNickname}
                onSaveAvatar={saveProfileAvatar}
              />
            ) : (
              <p className="hint" role="status">
                {t.profile.loading}
              </p>
            )}
            {/* The account second-level page (address, delete) stays one tap
                away from the profile the card now opens. */}
            <section className="settings-section">
              <button
                className="settings-row"
                type="button"
                onClick={() => setPage("account")}
              >
                <span>{t.account.title}</span>
                <span className="settings-chevron">›</span>
              </button>
            </section>
          </>
        ) : null}

        {page === "security" ? (
          <>
            <p className="hint">{t.settings.securityLede}</p>
            <div className="settings-group-head">
              {t.settings.securityGroups.lock}
            </div>
            <button
              className="settings-row"
              type="button"
              disabled
              aria-disabled="true"
            >
              <span>{t.settings.appLock}</span>
              <span className="settings-tag">
                {t.settings.account.comingLater}
              </span>
            </button>
            <div className="settings-row">
              <span>{t.settings.biometrics}</span>
              <span className="settings-value">{label()}</span>
            </div>
            {canToggle ? (
              <button
                className={`secondary${busy ? " disabled" : ""}`}
                type="button"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setAskingPassword(true);
                }}
              >
                {enabled ? t.settings.disable : t.settings.enable}
              </button>
            ) : null}
            {askingPassword ? (
              <div className="settings-password">
                <p className="hint">{t.settings.passwordPrompt}</p>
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
                <div className="settings-actions">
                  <button
                    className={`primary${busy ? " disabled" : ""}`}
                    type="button"
                    disabled={busy || !password}
                    onClick={() => void submitBiometrics()}
                  >
                    {t.settings.save}
                  </button>
                  <button
                    className="ghost"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setAskingPassword(false);
                      setPassword("");
                      setError("");
                    }}
                  >
                    {t.settings.cancel}
                  </button>
                </div>
              </div>
            ) : null}
            <div className="settings-group-head">
              {t.settings.securityGroups.privacy}
            </div>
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
              <button className="settings-row" type="button" onClick={openDuress}>
                <span>{t.settings.duressPassword}</span>
                <span className="settings-value">
                  {duressEnabled ? t.settings.duressOn : t.settings.duressOff}
                </span>
              </button>
            ) : null}
            <button
              className="settings-row"
              type="button"
              onClick={() => {
                setError("");
                setNotice("");
                setPage("blocked");
              }}
            >
              <span>{t.settings.blockedAccounts}</span>
              <span className="settings-chevron">›</span>
            </button>
            <div className="settings-group-head">
              {t.settings.securityGroups.system}
            </div>
            <button
              className="settings-row"
              type="button"
              onClick={() => {
                setPermissionError("");
                setPage("permissions");
              }}
            >
              <span>{t.settings.permissions}</span>
              <span className="settings-chevron">›</span>
            </button>
            {error ? <p className="lock-error">{error}</p> : null}
            {notice ? <p className="hint">{notice}</p> : null}
            <p className="hint">{t.settings.biometricsHint}</p>
          </>
        ) : null}

        {page === "permissions" ? (
          <div className="permissions">
            <p className="hint">{t.settings.permissionsLede}</p>
            {visiblePermissionRows(permissions ?? []).map((state) => {
              const action = permissionRowAction(state);
              return (
                <div className="perm-row" key={state.kind}>
                  <div className="perm-head">
                    <span>{permissionName(state)}</span>
                    <span
                      className={`perm-status${state.status === "granted" ? " allowed" : ""}`}
                    >
                      {permissionStatusLabel(state)}
                    </span>
                  </div>
                  {state.kind === "cellularData" ? (
                    <p className="perm-note">{t.settings.systemControlled}</p>
                  ) : null}
                  {state.kind === "notifications" &&
                  state.status !== "granted" ? (
                    <p className="perm-note">
                      {t.settings.notificationsOffHint}
                    </p>
                  ) : null}
                  {state.kind === "cellularData" ? (
                    <p className="perm-note">{t.settings.cellularHint}</p>
                  ) : null}
                  {state.kind === "faceId" ? (
                    <p className="perm-note">{t.settings.faceIdHint}</p>
                  ) : null}
                  {action === "request" ? (
                    <button
                      className={`secondary${permissionBusy ? " disabled" : ""}`}
                      type="button"
                      disabled={permissionBusy}
                      onClick={() => void requestNotifications()}
                    >
                      {t.settings.permissionTurnOn}
                    </button>
                  ) : null}
                  {action === "settings" ? (
                    <button
                      className="secondary"
                      type="button"
                      onClick={() =>
                        void openSystemSettings(
                          state.kind === "notifications"
                            ? "notifications"
                            : "app",
                        )
                      }
                    >
                      {t.settings.permissionOpenSettings}
                    </button>
                  ) : null}
                  {action === "manage" ? (
                    <button
                      className="secondary"
                      type="button"
                      onClick={() => setPage("security")}
                    >
                      {t.settings.permissionManage}
                    </button>
                  ) : null}
                </div>
              );
            })}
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
                onChange={(event) => setCurrentPassword(event.target.value)}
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
                onChange={(event) => setNewPassword(event.target.value)}
              />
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
                onChange={(event) => setConfirmPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void submitPasswordChange();
                  }
                }}
              />
            </div>
            <div className="settings-actions">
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
            {error ? <p className="lock-error">{error}</p> : null}
          </div>
        ) : null}

        {page === "duress" ? (
          <div className="settings-password">
            {duressEnabled ? (
              <>
                <p className="hint">{t.settings.duressDisableNote}</p>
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
                        void submitDuressDisable();
                      }
                    }}
                  />
                </div>
                <div className="settings-actions">
                  <button
                    className={`primary${busy ? " disabled" : ""}`}
                    type="button"
                    disabled={busy || !currentPassword}
                    onClick={() => void submitDuressDisable()}
                  >
                    {t.settings.save}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="hint">{t.settings.duressEnableNote}</p>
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
                  />
                </div>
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
                <div className="settings-actions">
                  <button
                    className={`primary${busy ? " disabled" : ""}`}
                    type="button"
                    disabled={
                      busy ||
                      !currentPassword ||
                      !duressPassword ||
                      !duressConfirm
                    }
                    onClick={() => void submitDuressEnable()}
                  >
                    {t.settings.save}
                  </button>
                </div>
              </>
            )}
            {error ? <p className="lock-error">{error}</p> : null}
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
            platform={platform.kind}
            t={membershipStrings(document.documentElement.lang)}
            canPurchase={false}
          />
        ) : null}
      </div>

      {confirmingLogout ? (
        <div
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.settings.logoutConfirmTitle}
        >
          <div className="dialog">
            <h2>{t.settings.logoutConfirmTitle}</h2>
            <p>{t.settings.logoutConfirmBody}</p>
            {logoutError ? (
              <p className="lock-error" role="alert">
                {logoutError}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                className="primary"
                type="button"
                disabled={logoutBusy}
                onClick={() => void logout()}
              >
                {t.settings.logoutConfirm}
              </button>
              <button
                className="ghost"
                type="button"
                disabled={logoutBusy}
                onClick={() => setConfirmingLogout(false)}
              >
                {t.settings.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {doc ? (
        <div className="sheet-wrap show" role="dialog" aria-modal="true">
          <div className="sheet doc">
            <div className="sheet-head">
              <h2>{docContent(doc).title}</h2>
              <button
                className="ghost"
                type="button"
                onClick={() => setDoc(null)}
              >
                {t.close}
              </button>
            </div>
            <p>{docContent(doc).body}</p>
          </div>
        </div>
      ) : null}

      {link ? (
        <div className="sheet-wrap show" role="dialog" aria-modal="true">
          <div className="sheet">
            <div className="sheet-head">
              <h2>{link.label}</h2>
              <button
                className="ghost"
                type="button"
                onClick={() => setLink(null)}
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
    </div>
  );
}
