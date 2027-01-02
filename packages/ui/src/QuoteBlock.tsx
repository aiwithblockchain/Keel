import { useEffect, useRef } from "react";

import {
  isKnownMessageKind,
  type Message,
  type MessageAttachment,
} from "@keel/contracts";

import { peerDisplayTitle } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import {
  viewWithLocalCopy,
  type LocalMediaSeed,
  type MediaDownloadState,
} from "./media.ts";

export type QuoteThumb =
  | { state: "ready"; url: string }
  | { state: "placeholder" };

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
  /** Resolved thumbnail state for an image target; null/omitted keeps the text-only DOM. */
  thumb?: QuoteThumb | null;
  /** Click handler for a ready thumbnail; receives the button element as the focus trigger. */
  onPreviewThumb?: (trigger: HTMLElement) => void;
  /** Called once when a placeholder thumbnail first becomes visible. */
  onThumbVisible?: () => void;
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

/** First attachment when the revealed, usable target is an image message. */
export function quoteImageTarget(
  target: Message | undefined,
  revealed = target ? target.sealed !== true : false,
): MessageAttachment | undefined {
  if (!target || !revealed) {
    return undefined;
  }
  if (target.status === "expired" || target.undecodable === true) {
    return undefined;
  }
  if (!isKnownMessageKind(target.kind ?? "text")) {
    return undefined;
  }
  if ((target.kind ?? "text") !== "media") {
    return undefined;
  }
  const attachment = target.attachments?.[0];
  return attachment?.kind === "image" ? attachment : undefined;
}

/** Resolve the quoted image thumbnail from existing media downloads and local seed. */
export function resolveQuoteThumb(
  target: Message | undefined,
  downloads: Record<string, MediaDownloadState>,
  seed?: LocalMediaSeed,
  revealed?: boolean,
): QuoteThumb | null {
  const attachment = quoteImageTarget(target, revealed);
  if (!attachment) {
    return null;
  }
  const previewId = attachment.previewMediaId ?? attachment.mediaId;
  const preview = downloads[previewId];
  if (preview?.phase === "ready") {
    return { state: "ready", url: preview.url };
  }
  const original = downloads[attachment.mediaId];
  if (original?.phase === "ready") {
    return { state: "ready", url: original.url };
  }
  const seeded = viewWithLocalCopy(preview, seed);
  if (seeded?.phase === "ready") {
    return { state: "ready", url: seeded.url };
  }
  return { state: "placeholder" };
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

export function QuotePhotoIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m4 17 5-5 4 4 2.5-2.5L20 17" />
    </svg>
  );
}

/**
 * Read-only quote of a replied-to message. Inert by design: no tab stop,
 * click, keyboard handler or button role on the blockquote; only a ready
 * image thumbnail button is focusable. Unavailable targets show only the
 * neutral placeholder.
 */
export function QuoteBlock({
  replyTo,
  target,
  revealed,
  address,
  peerNote,
  peerNickname,
  thumb,
  onPreviewThumb,
  onThumbVisible,
  t,
}: QuoteBlockProps) {
  const quoteRef = useRef<HTMLQuoteElement | null>(null);
  const onThumbVisibleRef = useRef(onThumbVisible);
  onThumbVisibleRef.current = onThumbVisible;
  const summary = target ? quoteSummary(target, t) : "";
  const isRevealed = revealed ?? (target ? target.sealed !== true : false);
  const available =
    Boolean(replyTo) &&
    quoteTargetAvailable(target, isRevealed) &&
    summary.length > 0;
  const sender =
    available && target
      ? quoteSender(target, address, peerNote, peerNickname, t)
      : "";
  const imageAttachment =
    available && target ? quoteImageTarget(target, isRevealed) : undefined;
  const imageThumb = imageAttachment && thumb ? thumb : null;
  const thumbState = imageThumb?.state ?? null;
  const hasThumbCallback = Boolean(onThumbVisible);
  useEffect(() => {
    if (thumbState !== "placeholder" || !hasThumbCallback) {
      return;
    }
    const node = quoteRef.current;
    if (!node) {
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      onThumbVisibleRef.current?.();
      return;
    }
    let fired = false;
    const observer = new IntersectionObserver((entries) => {
      if (fired || !entries.some((entry) => entry.isIntersecting)) {
        return;
      }
      fired = true;
      observer.disconnect();
      onThumbVisibleRef.current?.();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [thumbState, hasThumbCallback]);
  if (!replyTo) {
    return null;
  }
  const ariaLabel = available
    ? t.chat.quoteFrom(sender)
    : t.chat.replyUnavailable;
  return (
    <blockquote
      ref={quoteRef}
      className={`msg-quote${available ? "" : " unavailable"}`}
      aria-label={ariaLabel}
    >
      {available ? (
        <>
          <span className="msg-quote-sender">{sender}</span>
          {imageThumb ? (
            <span className="msg-quote-body">
              {imageThumb.state === "ready" && onPreviewThumb ? (
                <button
                  type="button"
                  className="msg-quote-thumb"
                  aria-label={t.chat.quotePhotoPreview}
                  onClick={(event) => onPreviewThumb(event.currentTarget)}
                >
                  <img src={imageThumb.url} alt="" />
                </button>
              ) : (
                <span
                  className="msg-quote-thumb placeholder"
                  aria-hidden="true"
                >
                  <QuotePhotoIcon />
                </span>
              )}
              <span className="msg-quote-text">{summary}</span>
            </span>
          ) : (
            <span className="msg-quote-text">{summary}</span>
          )}
        </>
      ) : (
        <span className="msg-quote-text">{t.chat.replyUnavailable}</span>
      )}
    </blockquote>
  );
}
