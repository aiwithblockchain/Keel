import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import type { ConversationSummary } from "@keel/contracts";

import { AvatarImage } from "./AvatarImage.tsx";
import {
  conversationRowState,
  peerDisplayTitle,
  peerTitleShowsAddress,
  shortAddress,
} from "./chats.ts";
import {
  DeleteIcon,
  FoldIcon,
  PinIcon,
  UnreadIcon,
} from "./ConversationActionIcons.tsx";
import type { ConversationListAction } from "./conversationSwipe.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";

function handleSheetArrowKey(
  event: ReactKeyboardEvent<HTMLDivElement>,
): void {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  ) {
    return;
  }
  const direction =
    event.key === "ArrowDown" || event.key === "ArrowRight"
      ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft"
        ? -1
        : 0;
  if (direction === 0) {
    return;
  }
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      'button:not([disabled]):not([tabindex="-1"])',
    ),
  ).filter((button) => button.getClientRects().length > 0);
  if (buttons.length === 0) {
    return;
  }
  const active = document.activeElement;
  const index = buttons.findIndex((button) => button === active);
  if (index < 0) {
    return;
  }
  event.preventDefault();
  const next = (index + direction + buttons.length) % buttons.length;
  buttons[next]?.focus();
}

function sheetIdentity(conversation: ConversationSummary): {
  name: string;
  address: string;
} {
  return {
    name: peerDisplayTitle(
      conversation.peerNote,
      conversation.peerNickname,
      conversation.address,
    ),
    address: peerTitleShowsAddress(
      conversation.peerNote,
      conversation.peerNickname,
      conversation.address,
    )
      ? shortAddress(conversation.address)
      : "",
  };
}

function ConversationSheetPreview({
  conversation,
  labelledBy,
  compact = false,
}: {
  conversation: ConversationSummary;
  labelledBy?: string;
  compact?: boolean;
}) {
  const identity = sheetIdentity(conversation);
  return (
    <div
      className={`sheet-preview chats-sheet-preview${
        compact ? " chats-sheet-preview-compact" : ""
      }`}
    >
      <span className="avatar" aria-hidden="true">
        <AvatarImage
          id={conversation.peerAvatarId}
          width={38}
          height={38}
          decoding="async"
        />
      </span>
      <span className="who">
        <strong id={labelledBy}>{identity.name}</strong>
        {identity.address ? <span>{identity.address}</span> : null}
      </span>
    </div>
  );
}

/** Long-press / context-menu / keyboard action sheet for one accepted chat. */
export function ConversationActionSheet({
  conversation,
  t,
  onAction,
  onClose,
}: {
  conversation: ConversationSummary;
  t: Strings;
  onAction: (action: ConversationListAction) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(true, dialogRef, onClose, ".chats-sheet-cancel");
  const rowState = conversationRowState(conversation);
  const unreadAction =
    rowState === "read" ? t.chats.markUnread : t.chats.markRead;
  const pinAction = conversation.pinned === true ? t.chats.unpin : t.chats.pin;
  const foldAction = conversation.folded === true ? t.chats.unfold : t.chats.fold;

  return (
    <div
      ref={dialogRef}
      className="sheet-wrap show chats-sheet-wrap"
      role="dialog"
      aria-modal="true"
      aria-labelledby="chats-action-title chats-action-name"
      onKeyDown={handleSheetArrowKey}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="sheet chats-sheet chats-action-sheet">
        <h2 id="chats-action-title" className="sr-only">
          {t.chats.actionsTitle}
        </h2>
        <div className="sheet-handle" aria-hidden="true" />
        <ConversationSheetPreview
          conversation={conversation}
          labelledBy="chats-action-name"
        />
        <div className="chats-action-list">
          <button
            className="chats-action-item"
            type="button"
            onClick={() => onAction("pin")}
          >
            <PinIcon />
            <span>{pinAction}</span>
          </button>
          <button
            className="chats-action-item unread"
            type="button"
            onClick={() => onAction("unread")}
          >
            <UnreadIcon />
            <span>{unreadAction}</span>
          </button>
          <button
            className="chats-action-item"
            type="button"
            onClick={() => onAction("fold")}
          >
            <FoldIcon />
            <span>{foldAction}</span>
          </button>
          <button
            className="chats-action-item danger"
            type="button"
            onClick={() => onAction("delete")}
          >
            <DeleteIcon />
            <span>{t.chats.deleteLocalChat}</span>
          </button>
        </div>
        <div className="chats-sheet-actions">
          <button
            className="secondary chats-sheet-cancel"
            type="button"
            onClick={onClose}
          >
            {t.chats.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Confirmation sheet replacing the action sheet; Cancel is the default focus. */
export function ConversationDeleteConfirm({
  conversation,
  t,
  onConfirm,
  onClose,
}: {
  conversation: ConversationSummary;
  t: Strings;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(true, dialogRef, onClose, ".chats-sheet-cancel");

  return (
    <div
      ref={dialogRef}
      className="sheet-wrap show chats-sheet-wrap"
      role="dialog"
      aria-modal="true"
      aria-labelledby="chats-delete-title"
      onKeyDown={handleSheetArrowKey}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="sheet chats-sheet chats-confirm-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <h2 id="chats-delete-title">{t.chats.deleteTitle}</h2>
        <ConversationSheetPreview conversation={conversation} compact />
        <p className="chats-delete-body">{t.chats.deleteBody}</p>
        <div className="chats-sheet-actions">
          <button
            className="secondary chats-sheet-cancel"
            type="button"
            onClick={onClose}
          >
            {t.chats.cancel}
          </button>
          <button
            className="chats-delete-confirm"
            type="button"
            onClick={onConfirm}
          >
            {t.chats.deleteConfirm}
          </button>
        </div>
      </div>
    </div>
  );
}
