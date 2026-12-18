import { useEffect, useRef, useState } from "react";

import { AccountDeletionPage } from "./AccountDeletionPage.tsx";
import { AddressQr } from "./AddressQr.tsx";
import type { NicknameReason } from "./avatar.ts";
import {
  NICKNAME_MAX_SCALARS,
  effectiveAvatarId,
  validateNickname,
} from "./avatar.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import { AvatarPicker } from "./AvatarPicker.tsx";
import { displayAddress, peerTitle } from "./chats.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import type { MembershipStrings } from "./membershipI18n.ts";
import type { MembershipPhase } from "./membershipState.ts";
import { copyAddressText } from "./settingsAddress.ts";
import { useSessionView } from "./sessionState.ts";
import type { VaultCoreClient } from "./types.ts";
import { lockVault } from "./vaultLock.ts";

/**
 * Account page (design §6.1): identity (avatar + nickname), the only address
 * block in the app, the two export entries, and the danger zone (log out,
 * delete). The profile page merged in here, so the root card opens this page
 * in one tap and delete stays three levels deep.
 */
export function AccountPage({
  core,
  t,
  profile,
  profileError,
  backRef,
  onReloadProfile,
  onSaveNickname,
  onSaveAvatar,
  onDeleted,
  onLocked,
  onExport,
  onDeletingChange,
  membershipT,
  membershipPhase,
  membershipUntilLabel,
  membershipCanUpgrade = false,
  onOpenMembership,
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Own profile; `null` while the first read is in flight. */
  profile: { nickname: string | null; avatarId: number } | null;
  profileError: string;
  /** Lets the settings container route the system back key through us. */
  backRef: { current: (() => boolean) | null };
  onReloadProfile: () => void;
  /** `null` clears a nickname that was set before; it is never sent as "". */
  onSaveNickname: (nickname: string | null) => void | Promise<void>;
  onSaveAvatar: (id: number) => void | Promise<void>;
  /** The vault was erased; the app resets to onboarding. */
  onDeleted: () => void;
  /** Logging out locked the vault; show the lock screen now. */
  onLocked?: () => void;
  /** E2 export flow entry; absent when the shell has no export flow. */
  onExport?: (kind: "mnemonic" | "walletKey") => void;
  /** The page bar outside the scroll area needs the delete title. */
  onDeletingChange?: (deleting: boolean) => void;
  /** Membership tier/expiry block; settings supplies the localized strings. */
  membershipT?: MembershipStrings;
  membershipPhase?: MembershipPhase;
  membershipUntilLabel?: string;
  /** True only where the store can actually sell (iOS today). */
  membershipCanUpgrade?: boolean;
  onOpenMembership?: () => void;
}) {
  const { address, loggedIn } = useSessionView();
  const [deleting, setDeleting] = useState(false);
  const deletionBackRef = useRef<(() => boolean) | null>(null);

  useEffect(() => {
    onDeletingChange?.(deleting);
  }, [deleting, onDeletingChange]);

  const [nickname, setNickname] = useState<string | null>(
    profile?.nickname ?? null,
  );
  const [draft, setDraft] = useState(profile?.nickname ?? "");
  const [editingNickname, setEditingNickname] = useState(false);
  const [savingNickname, setSavingNickname] = useState(false);
  const [avatarDraft, setAvatarDraft] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [nicknameSaveError, setNicknameSaveError] = useState("");
  const [avatarSaveError, setAvatarSaveError] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const [qrOpen, setQrOpen] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState("");

  const pickerReturnRef = useRef<HTMLButtonElement | null>(null);
  const nicknameEditRef = useRef<HTMLButtonElement | null>(null);
  const showQrRef = useRef<HTMLButtonElement | null>(null);
  const qrRef = useRef<HTMLDivElement | null>(null);
  const logoutRef = useRef<HTMLDivElement | null>(null);
  /** The row that opened the logout confirmation; focus returns here. */
  const logoutReturnRef = useRef<HTMLElement | null>(null);

  // The kernel's effective id already covers "nothing picked yet".
  const shownAvatar = effectiveAvatarId(avatarDraft, profile?.avatarId ?? 0);

  useEffect(() => {
    setNickname(profile?.nickname ?? null);
  }, [profile?.nickname]);

  useEffect(() => {
    if (!copyNotice) {
      return;
    }
    const timer = setTimeout(() => setCopyNotice(""), 2400);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  // Editing moves focus into the field; the field arrives after the re-render.
  useEffect(() => {
    if (!editingNickname) {
      return;
    }
    requestAnimationFrame(() => {
      document.getElementById("account-nickname")?.focus();
    });
  }, [editingNickname]);

  useDialogFocus(qrOpen, qrRef, () => closeQr());
  // Escape closes the logout confirmation unless the logout is in flight;
  // the busy state keeps the dialog open, matching Cancel's disabled rule.
  useDialogFocus(confirmingLogout, logoutRef, () => {
    if (!logoutBusy) {
      closeLogout();
    }
  });

  // System back inside Settings: delete page dialogs, the logout confirmation,
  // the QR sheet and the avatar picker close first; false lets Settings
  // navigate up. The address is displayed uppercase; copy and QR share the
  // canonical lowercase `kl1…` value the kernel handed us.
  function backFromDeletion(): boolean {
    if (!deleting) {
      return false;
    }
    if (!deletionBackRef.current?.()) {
      setDeleting(false);
    }
    return true;
  }

  useEffect(() => {
    backRef.current = () => {
      if (backFromDeletion()) {
        return true;
      }
      if (confirmingLogout) {
        closeLogout();
        return true;
      }
      if (qrOpen) {
        closeQr();
        return true;
      }
      if (pickerOpen) {
        closePicker();
        return true;
      }
      return false;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, deleting, confirmingLogout, qrOpen, pickerOpen]);

  const hasNickname = nickname !== null;
  const check = validateNickname(draft, { allowEmpty: hasNickname });
  const count = Array.from(draft.trim()).length;
  const hint = !check.ok ? nicknameProblemText(t, check.reason) : "";

  function startEditing(): void {
    setNicknameSaveError("");
    setDraft(nickname ?? "");
    setEditingNickname(true);
  }

  function focusNicknameButton(): void {
    requestAnimationFrame(() => nicknameEditRef.current?.focus());
  }

  function cancelEditing(): void {
    setDraft(nickname ?? "");
    setEditingNickname(false);
    focusNicknameButton();
  }

  async function saveNickname(): Promise<void> {
    if (!check.ok || savingNickname) {
      return;
    }
    const trimmed = draft.trim();
    const value = trimmed === "" ? null : trimmed;
    const previous = nickname;
    // Optimistic: show the new value and close the editor at once.
    setNickname(value);
    setEditingNickname(false);
    setNicknameSaveError("");
    focusNicknameButton();
    setSavingNickname(true);
    try {
      await onSaveNickname(value);
    } catch {
      // Roll back the stored value, keep what the user typed, reopen the field.
      setNickname(previous);
      setDraft(value ?? "");
      setEditingNickname(true);
      setNicknameSaveError(t.profile.saveFailed);
    } finally {
      setSavingNickname(false);
    }
  }

  function openPicker(): void {
    setAvatarSaveError("");
    setPickerOpen(true);
  }

  function closePicker(): void {
    setAvatarDraft(null);
    setPickerOpen(false);
    pickerReturnRef.current?.focus();
  }

  async function saveAvatar(): Promise<void> {
    if (avatarDraft === null) {
      // Done without a pick must never save the derived id as a choice.
      setPickerOpen(false);
      pickerReturnRef.current?.focus();
      return;
    }
    if (savingAvatar) {
      return;
    }
    // Optimistic: close the picker and show the picked id right away.
    setPickerOpen(false);
    pickerReturnRef.current?.focus();
    setAvatarSaveError("");
    setSavingAvatar(true);
    try {
      await onSaveAvatar(avatarDraft);
    } catch {
      // Fall back to the kernel's effective id; do not reopen the picker.
      setAvatarDraft(null);
      setAvatarSaveError(t.profile.saveFailed);
    } finally {
      setSavingAvatar(false);
    }
  }

  async function copyAddress(): Promise<void> {
    if (!address) {
      return;
    }
    const outcome = await copyAddressText(address);
    setCopyNotice(
      outcome === "copied" ? t.settings.address.copied : t.settings.address.copyFailed,
    );
  }

  function openQr(): void {
    setCopyNotice("");
    setQrOpen(true);
  }

  function closeQr(): void {
    setQrOpen(false);
    showQrRef.current?.focus();
  }

  function openLogout(): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      logoutReturnRef.current = active;
    }
    setLogoutError("");
    setConfirmingLogout(true);
  }

  function closeLogout(): void {
    setConfirmingLogout(false);
    setLogoutError("");
    logoutReturnRef.current?.focus();
  }

  // Logging out must not fake a signed-out state: a failed token clear keeps
  // the session, so the dialog stays open with a retry hint and nothing
  // navigates. A failed lock fails closed as well.
  async function logout(): Promise<void> {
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
  }

  return (
    <div className="account-page">
      {deleting ? (
        <AccountDeletionPage
          core={core}
          t={t}
          backRef={deletionBackRef}
          onBack={() => setDeleting(false)}
          onDone={onDeleted}
        />
      ) : (
        <>
          {profileError ? (
            <div className="chats-error" role="alert">
              <strong>{profileError}</strong>
              <button
                className="secondary"
                type="button"
                onClick={onReloadProfile}
              >
                {t.retry}
              </button>
            </div>
          ) : profile ? (
            <section className="account-identity" aria-label={t.account.title}>
              <button
                ref={pickerReturnRef}
                className="account-identity-avatar"
                type="button"
                aria-label={t.profile.pickerTitle}
                onClick={openPicker}
              >
                <AvatarImage
                  id={shownAvatar}
                  width={96}
                  height={96}
                  decoding="async"
                />
              </button>
              <div className="account-identity-main">
                {editingNickname ? (
                  <>
                    <input
                      id="account-nickname"
                      className="profile-input"
                      type="text"
                      value={draft}
                      // UTF-16 cap only, sized so multi-unit scalars can never
                      // block a valid nickname; the scalar limit is
                      // validateNickname's and the counter's.
                      maxLength={NICKNAME_MAX_SCALARS * 3}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="words"
                      spellCheck={false}
                      aria-label={t.profile.nicknamePlaceholder}
                      placeholder={t.profile.nicknamePlaceholder}
                      disabled={savingNickname}
                      onChange={(event) => setDraft(event.target.value)}
                    />
                    <div className="profile-count">
                      {t.profile.nicknameCount(count)}
                    </div>
                    <p className="lock-error" role="alert">
                      {nicknameSaveError || hint}
                    </p>
                    <div className="profile-actions">
                      <button
                        className="primary"
                        type="button"
                        disabled={!check.ok || savingNickname}
                        onClick={() => void saveNickname()}
                      >
                        {t.profile.save}
                      </button>
                      <button
                        className="secondary"
                        type="button"
                        disabled={savingNickname}
                        onClick={cancelEditing}
                      >
                        {t.profile.cancel}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <button
                      ref={nicknameEditRef}
                      className="account-identity-name"
                      type="button"
                      aria-label={t.account.changeNickname}
                      onClick={startEditing}
                    >
                      {peerTitle(nickname ?? undefined, address)}
                    </button>
                    <div className="account-identity-links">
                      <button
                        className="account-link"
                        type="button"
                        onClick={openPicker}
                      >
                        {t.account.changeAvatar}
                      </button>
                      <button
                        className="account-link"
                        type="button"
                        onClick={startEditing}
                      >
                        {t.account.changeNickname}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </section>
          ) : (
            <p className="hint" role="status">
              {t.profile.loading}
            </p>
          )}
          <p className="hint" role="alert">
            {avatarSaveError}
          </p>

          {membershipT && onOpenMembership ? (
            <>
              <h2 className="settings-group-head">{membershipT.pageTitle}</h2>
              <div className="settings-card">
                <button
                  className="settings-row"
                  type="button"
                  onClick={onOpenMembership}
                >
                  <span>{membershipT.pageTitle}</span>
                  <span
                    className={`tier-badge ${
                      membershipPhase === "active"
                        ? "plus"
                        : membershipPhase === "unknown"
                          ? "checking"
                          : "free"
                    }`}
                  >
                    {membershipPhase === "active"
                      ? membershipT.badgePlus
                      : membershipPhase === "unknown"
                        ? membershipT.badgeChecking
                        : membershipT.badgeFree}
                  </span>
                  <span className="settings-chevron">›</span>
                </button>
              </div>
              {membershipPhase === "active" && membershipUntilLabel ? (
                <p className="membership-note">
                  {membershipT.memberUntil(membershipUntilLabel)}
                </p>
              ) : membershipPhase === "expired" && membershipCanUpgrade ? (
                <div className="membership-actions">
                  <button
                    className="primary"
                    type="button"
                    onClick={onOpenMembership}
                  >
                    {membershipT.upgrade}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}

          {address ? (
            <>
              <h2 className="settings-group-head">
                {t.account.addressGroup}
              </h2>
              <div className="settings-card account-address">
                <p className="settings-address-value mono">
                  {displayAddress(address)}
                </p>
                <div className="account-address-actions">
                  <button
                    className="secondary"
                    type="button"
                    onClick={() => void copyAddress()}
                  >
                    {t.settings.address.copy}
                  </button>
                  <button
                    ref={showQrRef}
                    className="secondary"
                    type="button"
                    onClick={openQr}
                  >
                    {t.account.showQr}
                  </button>
                </div>
                {copyNotice ? (
                  <p className="hint" role="status" aria-live="polite">
                    {copyNotice}
                  </p>
                ) : null}
              </div>
            </>
          ) : null}

          {onExport ? (
            <>
              <h2 className="settings-group-head">{t.account.exportTitle}</h2>
              <div className="settings-card">
                <button
                  className="settings-row"
                  type="button"
                  onClick={() => onExport("mnemonic")}
                >
                  <span>{t.account.exportMnemonic}</span>
                  <span className="settings-value">
                    {t.account.requiresPassword}
                  </span>
                  <span className="settings-chevron">›</span>
                </button>
                <button
                  className="settings-row"
                  type="button"
                  onClick={() => onExport("walletKey")}
                >
                  <span>{t.account.exportWalletKey}</span>
                  <span className="settings-value">
                    {t.account.requiresPassword}
                  </span>
                  <span className="settings-chevron">›</span>
                </button>
              </div>
            </>
          ) : null}

          <h2 className="settings-group-head">{t.account.dangerZone}</h2>
          <div className="settings-card">
            {loggedIn ? (
              <button
                className="settings-row"
                type="button"
                onClick={openLogout}
              >
                <span>{t.settings.logout}</span>
                <span className="settings-value">{t.account.logoutKeeps}</span>
                <span className="settings-chevron">›</span>
              </button>
            ) : null}
            <button
              className="settings-row danger"
              type="button"
              onClick={() => setDeleting(true)}
            >
              <span>{t.account.deleteEntry}</span>
              <span className="settings-chevron">›</span>
            </button>
          </div>
        </>
      )}

      {pickerOpen && profile ? (
        <AvatarPicker
          t={t}
          currentId={avatarDraft}
          kernelId={profile.avatarId}
          onPick={setAvatarDraft}
          onDone={() => void saveAvatar()}
          onClose={closePicker}
        />
      ) : null}

      {qrOpen ? (
        <div
          ref={qrRef}
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.account.qrTitle}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeQr();
            }
          }}
        >
          <div className="dialog">
            <h2>{t.account.qrTitle}</h2>
            <p className="qr-address mono">
              {displayAddress(address ?? "")}
            </p>
            {/* The matrix fills the frame; the frame's ice background is the
                quiet zone, so no extra padding is needed here. An empty frame
                would read as a failed load, so it waits for the address. The
                value must stay the canonical lowercase `kl1…`: the line above
                uppercases for reading only, and an uppercased payload would
                not scan. */}
            {address ? (
              <div className="qr-frame" aria-hidden="true">
                <AddressQr value={address} />
              </div>
            ) : null}
            <p className="hint">{t.account.qrHint}</p>
            <button className="secondary" type="button" onClick={closeQr}>
              {t.close}
            </button>
          </div>
        </div>
      ) : null}

      {confirmingLogout ? (
        <div
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-labelledby="keel-logout-title"
        >
          <div className="dialog" ref={logoutRef}>
            <h2 id="keel-logout-title">{t.settings.logoutConfirmTitle}</h2>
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
                className="secondary"
                type="button"
                disabled={logoutBusy}
                onClick={closeLogout}
              >
                {t.settings.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function nicknameProblemText(
  t: Strings,
  reason: NicknameReason | undefined,
): string {
  switch (reason) {
    case "empty":
      return t.profile.nicknameEmpty;
    case "tooLong":
      return t.profile.nicknameTooLong;
    case "forbidden":
      return t.profile.nicknameInvalid;
    default:
      return "";
  }
}
