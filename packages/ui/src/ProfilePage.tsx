import { useEffect, useRef, useState } from "react";

import type { NicknameReason } from "./avatar.ts";
import {
  AVATAR_POOL_SIZE,
  effectiveAvatarId,
  validateNickname,
} from "./avatar.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import { AvatarPicker } from "./AvatarPicker.tsx";
import { displayAddress } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { copyAddressText } from "./settingsAddress.ts";

/**
 * Profile editor: avatar picker, inline nickname editing and a read-only
 * address with copy. All state arrives through props so the settings wiring can
 * land separately; nothing here calls the core.
 */
export function ProfilePage({
  t,
  profile,
  address,
  backRef,
  onSaveNickname,
  onSaveAvatar,
}: {
  t: Strings;
  profile: { nickname: string | null; avatarId: number };
  address: string;
  /**
   * System back inside Settings. While the avatar picker is open it closes the
   * picker (dropping the draft) instead of leaving the profile page; false lets
   * Settings navigate up.
   */
  backRef: { current: (() => boolean) | null };
  /** `null` clears a nickname that was set before; it is never sent as "". */
  onSaveNickname: (nickname: string | null) => void | Promise<void>;
  onSaveAvatar: (id: number) => void | Promise<void>;
}) {
  const [nickname, setNickname] = useState<string | null>(profile.nickname);
  const [draft, setDraft] = useState(profile.nickname ?? "");
  const [editingNickname, setEditingNickname] = useState(false);
  const [savingNickname, setSavingNickname] = useState(false);
  const [avatarDraft, setAvatarDraft] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [nicknameSaveError, setNicknameSaveError] = useState("");
  const [avatarSaveError, setAvatarSaveError] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const pickerReturnRef = useRef<HTMLButtonElement | null>(null);
  const nicknameEditRef = useRef<HTMLButtonElement | null>(null);

  // The kernel's effective id already covers "nothing picked yet".
  const shownAvatar = effectiveAvatarId(avatarDraft, profile.avatarId);

  // Editing moves focus into the field; the field arrives after the re-render.
  useEffect(() => {
    if (!editingNickname) {
      return;
    }
    requestAnimationFrame(() => {
      document.getElementById("profile-nickname")?.focus();
    });
  }, [editingNickname]);

  useEffect(() => {
    if (!copyNotice) {
      return;
    }
    const timer = setTimeout(() => setCopyNotice(""), 2400);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  // System back closes the picker first and stays on the profile page. Settings
  // consumes the key and asks us before navigating up a level.
  useEffect(() => {
    backRef.current = () => {
      if (!pickerOpen) {
        return false;
      }
      setAvatarDraft(null);
      setAvatarSaveError("");
      setPickerOpen(false);
      pickerReturnRef.current?.focus();
      return true;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, pickerOpen]);

  // Clearing is only offered once a nickname exists; never-set stays disabled.
  const hasNickname = nickname !== null;
  const check = validateNickname(draft, { allowEmpty: hasNickname });
  const count = Array.from(draft.trim()).length;
  const hint = !check.ok ? nicknameProblemText(t, check.reason) : "";
  // Clearing an existing nickname is valid; say what saving will do.
  const clearHint =
    hasNickname && draft.trim() === "" ? t.profile.nicknameClearHint : "";
  const shownHint = hint || clearHint;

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

  function closePicker(): void {
    setAvatarDraft(null);
    setAvatarSaveError("");
    setPickerOpen(false);
    pickerReturnRef.current?.focus();
  }

  // Shuffle stays on the UI side: the kernel only ever stores a picked id.
  function rerollAvatar(): void {
    if (AVATAR_POOL_SIZE <= 1) {
      return;
    }
    let next = Math.floor(Math.random() * AVATAR_POOL_SIZE);
    if (next === shownAvatar) {
      next = (next + 1) % AVATAR_POOL_SIZE;
    }
    setAvatarDraft(next);
  }

  async function copyAddress(): Promise<void> {
    const outcome = await copyAddressText(displayAddress(address));
    setCopyNotice(
      outcome === "copied" ? t.profile.addressCopied : t.profile.copyFailed,
    );
  }

  return (
    <section className="profile-page" aria-label={t.profile.title}>
      <h2>{t.profile.title}</h2>
      <p className="hint">{t.profile.lede}</p>

      <div className="profile-row">
        <span className="profile-avatar large">
          <AvatarImage id={shownAvatar} width={96} height={96} decoding="async" />
        </span>
        <span className="profile-row-label">{t.profile.avatar}</span>
        <button
          ref={pickerReturnRef}
          className="secondary"
          type="button"
          onClick={() => setPickerOpen(true)}
        >
          {t.profile.edit}
        </button>
      </div>
      <p className="hint" role="alert">
        {avatarSaveError}
      </p>

      {editingNickname ? (
        <div className="profile-row profile-nickname-form">
          <label className="profile-row-label" htmlFor="profile-nickname">
            {t.profile.nicknameLabel}
          </label>
          <input
            id="profile-nickname"
            className="profile-input"
            type="text"
            value={draft}
            // UTF-16 cap only; the scalar limit is validateNickname's.
            maxLength={64}
            autoComplete="off"
            placeholder={t.profile.nicknamePlaceholder}
            disabled={savingNickname}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="profile-count">{t.profile.nicknameCount(count)}</div>
          <p className="lock-error" role="alert">
            {nicknameSaveError || shownHint}
          </p>
          <div className="profile-actions">
            <button
              className="secondary"
              type="button"
              disabled={savingNickname}
              onClick={cancelEditing}
            >
              {t.profile.cancel}
            </button>
            <button
              className="primary"
              type="button"
              disabled={!check.ok || savingNickname}
              onClick={() => void saveNickname()}
            >
              {t.profile.save}
            </button>
          </div>
        </div>
      ) : (
        <div className="profile-row">
          <span className="profile-row-label">{t.profile.nicknameLabel}</span>
          <span className="profile-row-value">
            {nickname ?? t.profile.nicknameUnset}
          </span>
          <button
            ref={nicknameEditRef}
            className="secondary"
            type="button"
            onClick={startEditing}
          >
            {t.profile.edit}
          </button>
        </div>
      )}

      <section className="settings-address" aria-label={t.profile.addressLabel}>
        <div className="settings-row settings-address-head">
          <span>{t.profile.addressLabel}</span>
          <button
            className="secondary"
            type="button"
            onClick={() => void copyAddress()}
          >
            {t.profile.copyAddress}
          </button>
        </div>
        <p className="settings-address-value mono">{displayAddress(address)}</p>
        <p className="hint" role="alert">
          {copyNotice}
        </p>
      </section>

      <p className="profile-note">{t.profile.nicknameHint}</p>

      {pickerOpen ? (
        <AvatarPicker
          t={t}
          currentId={avatarDraft}
          kernelId={profile.avatarId}
          onPick={setAvatarDraft}
          onReroll={rerollAvatar}
          onDone={() => void saveAvatar()}
          onClose={closePicker}
        />
      ) : null}
    </section>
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
