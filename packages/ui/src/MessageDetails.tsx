import { useRef, type RefObject } from "react";

import {
  isKnownMessageKind,
  type Message,
  type MessageAttachment,
  type MessageStatus,
} from "@keel/contracts";

import {
  displayAddress,
  formatMessageDetailsTime,
  formatMessageTime,
  messageBodyKind,
  peerDisplayTitle,
} from "./chats.ts";
import {
  MessageBodyGate,
  type AutoDecryptSettingController,
  type RevealedBody,
} from "./delayedDecrypt/index.ts";
import type { Strings } from "./i18n.ts";
import {
  formatVoiceDuration,
  mediaBubbleWidth,
  viewWithLocalCopy,
  type LocalMediaSeed,
  type MediaDownloadState,
} from "./media.ts";
import { MessageStatusIcon } from "./MessageStatusIcon.tsx";
import { BackIcon, CopyIcon } from "./NavIcons.tsx";
import {
  QuoteBlock,
  ReplyIcon,
  canReply,
  type QuoteThumb,
} from "./QuoteBlock.tsx";
import type { VaultCoreClient } from "./types.ts";

export interface MessageDetailsProps {
  message: Message;
  address: string;
  ownAddress?: string;
  peerNote?: string;
  peerNickname?: string;
  t: Strings;
  locale: string;
  core: Pick<VaultCoreClient, "messageReveal">;
  setting?: AutoDecryptSettingController;
  downloads: Record<string, MediaDownloadState>;
  localSeed?: LocalMediaSeed;
  copyText: string;
  copyError: string;
  toast: string;
  quoteTarget?: Message;
  quoteRevealed?: boolean;
  quoteThumb?: QuoteThumb | null;
  onQuotePreview?: (trigger: HTMLElement) => void;
  onBack: () => void;
  onReply: () => void;
  onCopy: () => void;
  dialogRef: RefObject<HTMLDivElement | null>;
}

function statusText(status: MessageStatus, t: Strings): string {
  switch (status) {
    case "sending":
      return t.chat.sending;
    case "sent":
      return t.chat.sent;
    case "delivered":
      return t.chat.delivered;
    case "failed":
      return t.chat.failed;
    case "expired":
      return t.chat.expired;
  }
}

function DetailsMediaIcon() {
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

function DetailsVoiceIcon() {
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
      <path d="M5 9.5v5M9 6.5v11M13 9v6M17 7.5v9M21 10.5v3" />
    </svg>
  );
}

function DetailsBubble({
  message,
  address,
  peerNote,
  peerNickname,
  quoteTarget,
  quoteRevealed,
  quoteThumb,
  onQuotePreview,
  t,
  locale,
  core,
  setting,
  downloads,
  localSeed,
}: {
  message: Message;
  address: string;
  peerNote?: string;
  peerNickname?: string;
  quoteTarget?: Message;
  quoteRevealed?: boolean;
  quoteThumb?: QuoteThumb | null;
  onQuotePreview?: (trigger: HTMLElement) => void;
  t: Strings;
  locale: string;
  core: Pick<VaultCoreClient, "messageReveal">;
  setting?: AutoDecryptSettingController;
  downloads: Record<string, MediaDownloadState>;
  localSeed?: LocalMediaSeed;
}) {
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const mine = message.direction === "out";
  const bodyKind = messageBodyKind(message);
  const rawNoticeKind =
    bodyKind === "undecodable"
      ? "undecodable"
      : bodyKind === "unknown" && message.sealed !== true
        ? "unknown"
        : null;
  if (rawNoticeKind !== null) {
    const systemText =
      rawNoticeKind === "undecodable"
        ? t.chat.undecodableMessage
        : t.chat.unknownMessage;
    const systemClass =
      rawNoticeKind === "undecodable" ? "msg-undecodable" : "msg-unknown";
    return (
      <div className={`detail-bubble-wrap ${mine ? "me" : "them"}`}>
        <div className={`msg system ${systemClass}`}>
          <div className="body">{systemText}</div>
          <div className="foot">
            <span>{formatMessageTime(message.sentAt, locale)}</span>
          </div>
        </div>
      </div>
    );
  }
  const failed = mine && message.status === "failed";
  const expired = mine && message.status === "expired";
  return (
    <div
      ref={bubbleRef}
      tabIndex={-1}
      className={`detail-bubble-wrap ${mine ? "me" : "them"}`}
    >
      <MessageBodyGate
        address={address}
        message={message}
        core={core}
        t={t}
        setting={setting}
        onRevealed={() => {
          requestAnimationFrame(() => {
            bubbleRef.current?.focus({ preventScroll: true });
          });
        }}
      >
        {(body: RevealedBody | undefined) => {
          const renderedKind = body?.kind;
          if (
            renderedKind !== undefined &&
            !isKnownMessageKind(renderedKind)
          ) {
            return (
              <div className="msg system msg-unknown">
                <div className="body">{t.chat.unknownMessage}</div>
              </div>
            );
          }
          const attachment: MessageAttachment | undefined =
            renderedKind === "media" ? body?.attachments?.[0] : undefined;
          const caption = body?.text ?? "";
          const isImage = attachment?.kind === "image";
          const isVoice = attachment?.kind === "voice";
          const previewId = isImage
            ? (attachment.previewMediaId ?? attachment.mediaId)
            : "";
          const view = isImage
            ? viewWithLocalCopy(downloads[previewId], localSeed)
            : undefined;
          const replyTo = body?.replyTo ?? message.replyTo;
          return (
            <div
              className={`msg ${mine ? "me" : "them"} tail${
                isVoice ? " msg-voice-wrap" : ""
              }`}
            >
              {replyTo ? (
                <QuoteBlock
                  replyTo={replyTo}
                  target={quoteTarget}
                  revealed={quoteRevealed}
                  thumb={quoteThumb}
                  onPreviewThumb={onQuotePreview}
                  address={address}
                  peerNote={peerNote}
                  peerNickname={peerNickname}
                  t={t}
                />
              ) : null}
              <div className="body">
                {attachment ? (
                  isImage ? (
                    view?.phase === "ready" ? (
                      <div className="msg-media detail-media">
                        <img
                          className="media-bubble-image"
                          src={view.url}
                          alt={t.chat.photo}
                          style={{
                            aspectRatio:
                              view.width && view.height
                                ? `${view.width} / ${view.height}`
                                : undefined,
                            width: (() => {
                              const bubbleWidth = mediaBubbleWidth(
                                view.width,
                                view.height,
                              );
                              return bubbleWidth !== undefined
                                ? `${bubbleWidth}px`
                                : undefined;
                            })(),
                          }}
                        />
                      </div>
                    ) : (
                      <div className="msg-media detail-media-placeholder">
                        <span
                          className="detail-media-icon"
                          aria-hidden="true"
                        >
                          <DetailsMediaIcon />
                        </span>
                        <span className="hint">{t.chat.photo}</span>
                      </div>
                    )
                  ) : isVoice ? (
                    <div className="msg-voice detail-voice">
                      <span
                        className="detail-voice-icon"
                        aria-hidden="true"
                      >
                        <DetailsVoiceIcon />
                      </span>
                      <span className="msg-voice-time mono">
                        {formatVoiceDuration(attachment.durationMs ?? 0)}
                      </span>
                      <span className="detail-voice-label">
                        {t.chat.voiceMessage}
                      </span>
                    </div>
                  ) : null
                ) : caption ? (
                  caption
                ) : null}
              </div>
              {attachment && caption ? (
                <div className="body msg-caption">{caption}</div>
              ) : null}
            </div>
          );
        }}
      </MessageBodyGate>
      <div className="msg-meta">
        <span className="msg-time">
          {formatMessageTime(message.sentAt, locale)}
        </span>
        {mine ? (
          <span
            className={`msg-status${failed ? " failed" : ""}${
              expired ? " expired" : ""
            }`}
            role="img"
            aria-label={statusText(message.status, t)}
          >
            {failed || expired ? (
              <span className="status-text">
                {statusText(message.status, t)}
              </span>
            ) : null}
            <MessageStatusIcon status={message.status} />
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function MessageDetails({
  message,
  address,
  ownAddress,
  peerNote,
  peerNickname,
  t,
  locale,
  core,
  setting,
  downloads,
  localSeed,
  copyText,
  copyError,
  toast,
  quoteTarget,
  quoteRevealed,
  quoteThumb,
  onQuotePreview,
  onBack,
  onReply,
  onCopy,
  dialogRef,
}: MessageDetailsProps) {
  const mine = message.direction === "out";
  const sentAtText = formatMessageDetailsTime(message.sentAt, locale);
  const receivedText =
    mine &&
    (message.status === "sent" || message.status === "delivered") &&
    message.receivedAt != null &&
    Number.isFinite(message.receivedAt) &&
    message.receivedAt > 0
      ? formatMessageDetailsTime(message.receivedAt, locale)
      : "";
  const senderName = mine
    ? t.chat.you
    : peerDisplayTitle(peerNote, peerNickname, message.address);
  const senderAddress = mine
    ? ownAddress
      ? displayAddress(ownAddress)
      : ""
    : displayAddress(message.address);
  const canCopy = copyText.trim().length > 0;
  const replyable = canReply(message);
  const statusLabel = mine
    ? statusText(message.status, t)
    : t.chat.received;
  return (
    <div
      ref={dialogRef}
      className="detail-page"
      role="dialog"
      aria-modal="true"
      aria-labelledby="message-details-title"
    >
      <div className="detail-head">
        <button
          className="icon-btn"
          type="button"
          aria-label={t.back}
          data-native-action="back"
          onClick={onBack}
        >
          <BackIcon />
        </button>
        <h1 id="message-details-title">{t.chat.messageDetails}</h1>
      </div>
      <div className="detail-body">
        <DetailsBubble
          message={message}
          address={address}
          peerNote={peerNote}
          peerNickname={peerNickname}
          quoteTarget={quoteTarget}
          quoteRevealed={quoteRevealed}
          quoteThumb={quoteThumb}
          onQuotePreview={onQuotePreview}
          t={t}
          locale={locale}
          core={core}
          setting={setting}
          downloads={downloads}
          localSeed={localSeed}
        />
        <dl className="detail-card">
          <div className="detail-row">
            <dt className="detail-label">{t.chat.from}</dt>
            <dd className="detail-value">
              <span className="detail-sender">{senderName}</span>
              {senderAddress ? (
                <span className="detail-address">{senderAddress}</span>
              ) : null}
            </dd>
          </div>
          {sentAtText ? (
            <div className="detail-row">
              <dt className="detail-label">{t.chat.sentAt}</dt>
              <dd className="detail-value">{sentAtText}</dd>
            </div>
          ) : null}
          <div className="detail-row">
            <dt className="detail-label">{t.chat.status}</dt>
            <dd className="detail-value">
              {mine ? (
                <span
                  className={`status-inline${
                    message.status === "failed"
                      ? " failed"
                      : message.status === "expired"
                        ? " expired"
                        : ""
                  }`}
                >
                  <MessageStatusIcon status={message.status} />
                  <span>{statusLabel}</span>
                </span>
              ) : (
                <span>{statusLabel}</span>
              )}
            </dd>
          </div>
          {receivedText ? (
            <div className="detail-row">
              <dt className="detail-label">{t.chat.receivedByServer}</dt>
              <dd className="detail-value">{receivedText}</dd>
            </div>
          ) : null}
        </dl>
        <div className="detail-actions" role="group">
          <button
            className={`detail-btn primary${replyable ? "" : " disabled"}`}
            type="button"
            disabled={!replyable}
            aria-disabled={!replyable ? "true" : undefined}
            onClick={onReply}
          >
            <ReplyIcon />
            <span>{t.chat.reply}</span>
          </button>
          <button
            className="detail-btn secondary"
            type="button"
            disabled={!canCopy}
            aria-disabled={!canCopy ? "true" : undefined}
            onClick={onCopy}
          >
            <CopyIcon />
            <span>{t.chat.copyMessage}</span>
          </button>
          {copyError ? (
            <p className="detail-alert" role="alert">
              {copyError}
            </p>
          ) : null}
        </div>
      </div>
      {toast ? (
        <div className="ob-toast detail" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
