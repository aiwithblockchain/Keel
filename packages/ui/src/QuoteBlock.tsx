import {
  isKnownMessageKind,
  type Message,
} from "@keel/contracts";

import { peerDisplayTitle } from "./chats.ts";
import type { Strings } from "./i18n.ts";

export interface QuoteBlockProps {
  /** Target message id; the block renders nothing without one. */
  replyTo?: string;
  /** Effective target row from the loaded conversation map, when present. */
  target?: Message;
  /** True when the target's plaintext is visible to this viewer. */
  revealed?: boolean;
  address: string;
  peerNote?: string;
  peerNickname?: string;
  t: Strings;
}

/** Whether a persisted row may be used as a reply target. */
export function canReply(
  message: Pick<Message, "status" | "kind" | "undecodable">,
): boolean {
  if (message.status === "expired" || message.undecodable === true) {
    return false;
  }
  return isKnownMessageKind(message.kind ?? "text");
}

/** Fold newlines/runs of whitespace to single spaces and trim the ends. */
export function collapseQuoteText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** True when the effective target has usable content to quote. */
export function quoteTargetAvailable(
  target: Message | undefined,
  revealed = target ? target.sealed !== true : false,
): boolean {
  if (!target || !revealed) {
    return false;
  }
  if (target.status === "expired" || target.undecodable === true) {
    return false;
  }
  if (!isKnownMessageKind(target.kind ?? "text")) {
    return false;
  }
  if ((target.attachments?.length ?? 0) > 0) {
    return true;
  }
  return collapseQuoteText(target.text ?? "").length > 0;
}

/** One-line quote summary: text body, or media label plus non-empty caption. */
export function quoteSummary(target: Message, t: Strings): string {
  const isMedia =
    (target.kind ?? "text") === "media" ||
    (target.attachments?.length ?? 0) > 0;
  if (isMedia) {
    const attachment = target.attachments?.[0];
    const label = attachment?.kind === "voice" ? t.chat.voice : t.chat.photo;
    const caption = collapseQuoteText(target.text ?? "");
    return caption ? `${label} · ${caption}` : label;
  }
  return collapseQuoteText(target.text ?? "");
}

/** Sender label inside a quote: self is You/您, peer follows display-title rules. */
export function quoteSender(
  target: Message,
  address: string,
  peerNote: string | undefined,
  peerNickname: string | undefined,
  t: Strings,
): string {
  return target.direction === "out"
    ? t.chat.you
    : peerDisplayTitle(peerNote, peerNickname, address);
}

export function ReplyIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9 7 4 12l5 5" />
      <path d="M4 12h9a7 7 0 0 1 7 7v-1" />
    </svg>
  );
}

/**
 * Read-only quote of a replied-to message. Inert by design: no tab stop,
 * click, keyboard handler or button role; unavailable targets show only the
 * neutral placeholder.
 */
export function QuoteBlock({
  replyTo,
  target,
  revealed,
  address,
  peerNote,
  peerNickname,
  t,
}: QuoteBlockProps) {
  if (!replyTo) {
    return null;
  }
  const summary = target ? quoteSummary(target, t) : "";
  const isRevealed = revealed ?? (target ? target.sealed !== true : false);
  const available =
    quoteTargetAvailable(target, isRevealed) && summary.length > 0;
  const sender =
    available && target
      ? quoteSender(target, address, peerNote, peerNickname, t)
      : "";
  const ariaLabel = available
    ? t.chat.quoteFrom(sender)
    : t.chat.replyUnavailable;
  return (
    <blockquote
      className={`msg-quote${available ? "" : " unavailable"}`}
      aria-label={ariaLabel}
    >
      {available ? (
        <>
          <span className="msg-quote-sender">{sender}</span>
          <span className="msg-quote-text">{summary}</span>
        </>
      ) : (
        <span className="msg-quote-text">{t.chat.replyUnavailable}</span>
      )}
    </blockquote>
  );
}
