import { useEffect, useRef, useState } from "react";

import { AvatarImage } from "./AvatarImage.tsx";
import { peerDisplayName, shortAddress } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { validateNote, type NoteReason } from "./note.ts";
import { copyAddressText } from "./settingsAddress.ts";

/**
 * Contact profile: big avatar, nickname, address and a private note. The
 * conversation entry in ChatScreen supplies the profile values and the save
 * callback; an empty note is valid and deletes the stored row.
 */
export function ContactPage({
  t,
  contact,
  address,
  onSaveNote,
}: {
  t: Strings;
  contact: {
    /** Callers pass the uppercase address when the peer has no nickname. */
    nickname: string;
    avatarId: number;
    note: string;
  };
  address: string;
  onSaveNote: (note: string) => void | Promise<void>;
}) {
  const [note, setNote] = useState(contact.note);
  const [draft, setDraft] = useState(contact.note);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [noteSaveError, setNoteSaveError] = useState("");
  const [savedToast, setSavedToast] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const noteReturnRef = useRef<HTMLButtonElement | null>(null);

  // Editing moves focus into the field; the field arrives after the re-render.
  useEffect(() => {
    if (!editing) {
      return;
    }
    requestAnimationFrame(() => {
      document.getElementById("contact-note")?.focus();
    });
  }, [editing]);

  useEffect(() => {
    if (!copyNotice) {
      return;
    }
    const timer = setTimeout(() => setCopyNotice(""), 2400);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  useEffect(() => {
    if (!savedToast) {
      return;
    }
    const timer = setTimeout(() => setSavedToast(""), 2400);
    return () => clearTimeout(timer);
  }, [savedToast]);

  const check = validateNote(draft);
  const count = Array.from(draft.trim()).length;
  const hint = !check.ok ? noteProblemText(t, check.reason) : "";
  // Strict address rule (P1-2): the page shows the nickname plus the short
  // address, or only the short address when no nickname is known. Copy uses
  // the canonical lowercase address.
  const nickname = peerDisplayName(contact.nickname, address);
  const displayName = nickname ?? shortAddress(address);

  function focusNoteButton(): void {
    requestAnimationFrame(() => noteReturnRef.current?.focus());
  }

  function startEditing(): void {
    setNoteSaveError("");
    setDraft(note);
    setEditing(true);
  }

  function cancelEditing(): void {
    setDraft(note);
    setEditing(false);
    focusNoteButton();
  }

  async function saveNote(): Promise<void> {
    if (!check.ok || saving) {
      return;
    }
    // "" trims to empty here; the callback deletes the row for empty or null.
    const trimmed = draft.trim();
    const previous = note;
    // Optimistic: show the new note and close the editor at once.
    setNote(trimmed);
    setEditing(false);
    setNoteSaveError("");
    setSavedToast("");
    focusNoteButton();
    setSaving(true);
    try {
      await onSaveNote(trimmed);
      setSavedToast(t.profile.noteSaved);
    } catch {
      // Roll back the stored note, keep what the user typed, reopen the field.
      setNote(previous);
      setDraft(trimmed);
      setEditing(true);
      setNoteSaveError(t.profile.saveFailed);
    } finally {
      setSaving(false);
    }
  }

  async function copyAddress(): Promise<void> {
    const outcome = await copyAddressText(address);
    setCopyNotice(
      outcome === "copied" ? t.profile.addressCopied : t.profile.copyFailed,
    );
  }

  return (
    <section className="profile-page contact-page" aria-label={displayName}>
      <div className="profile-row profile-contact-head">
        <span className="profile-avatar large">
          <AvatarImage id={contact.avatarId} width={96} height={96} decoding="async" />
        </span>
        <span className="profile-contact-text">
          <span className="profile-row-label">{displayName}</span>
          {nickname ? (
            <span className="profile-contact-addr mono">
              {shortAddress(address)}
            </span>
          ) : null}
        </span>
      </div>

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
        <p className="hint" role="alert">
          {copyNotice}
        </p>
      </section>

      {editing ? (
        <div className="profile-row profile-nickname-form">
          <label className="profile-row-label" htmlFor="contact-note">
            {t.profile.noteLabel}
          </label>
          <input
            id="contact-note"
            className="profile-input"
            type="text"
            value={draft}
            // UTF-16 cap only; the scalar limit is validateNote's.
            maxLength={128}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="sentences"
            placeholder={t.profile.notePlaceholder}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="profile-count">{t.profile.noteCount(count)}</div>
          <p className="report-error" role="alert">
            {noteSaveError || hint}
          </p>
          <div className="profile-actions">
            <button
              className="primary"
              type="button"
              disabled={!check.ok || saving}
              onClick={() => void saveNote()}
            >
              {t.profile.save}
            </button>
            <button
              className="secondary"
              type="button"
              disabled={saving}
              onClick={cancelEditing}
            >
              {t.profile.cancel}
            </button>
          </div>
        </div>
      ) : (
        <div className="profile-row">
          <span className="profile-row-label">{t.profile.noteLabel}</span>
          <span className="profile-row-value">
            {note || t.profile.noteUnset}
          </span>
          <button
            ref={noteReturnRef}
            className="secondary"
            type="button"
            onClick={startEditing}
          >
            {t.profile.edit}
          </button>
        </div>
      )}

      <p className="profile-note">{t.profile.noteHint}</p>
      {savedToast ? (
        <div className="ob-toast" role="status" aria-live="polite">
          {savedToast}
        </div>
      ) : null}
    </section>
  );
}

function noteProblemText(t: Strings, reason: NoteReason | undefined): string {
  switch (reason) {
    case "tooLong":
      return t.profile.noteTooLong;
    case "forbidden":
      return t.profile.noteInvalid;
    default:
      return "";
  }
}
