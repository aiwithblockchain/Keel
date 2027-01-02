import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";

import type { Message } from "@keel/contracts";

import { formatMessageTime } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { formatVoiceDuration, mediaBubbleWidth } from "./media.ts";
import { MessageStatusIcon } from "./MessageStatusIcon.tsx";
import { outboxBubbleModel, visibleOutboxItems } from "./outbox.ts";
import { QuoteBlock, type QuoteThumb } from "./QuoteBlock.tsx";
import type { OutboxItem } from "./sendQueue.ts";

export { visibleOutboxItems };

/** Menu trigger wiring for the shared floating menu (long press / keyboard / right click). */
export interface OutboxBubbleMenu {
  expanded: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
  onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

/**
 * Optimistic bubble for an outbound queued message. Purely presentational:
 * the queue owns state, this component renders text/image/voice with the
 * shared message and media bubble classes and exposes Retry / image preview.
 * The bubble stays until its persisted row is on screen (accepted copy reads
 * "waiting for confirmation", never "sent").
 */
export function OutboxBubble({
  item,
  t,
  locale,
  urlFor,
  onRetry,
  retrying = false,
  onOpenImage,
  renderText,
  showTime = true,
  menu,
  quoteTarget,
  quoteRevealed,
  quoteThumb,
  onQuotePreview,
  onQuoteVisible,
  address,
  peerNote,
  peerNickname,
}: {
  item: OutboxItem;
  t: Strings;
  locale: string;
  /** Map a local draft path to a URL this runtime can render. */
  urlFor?: (path: string) => string;
  onRetry?: (itemId: string) => void;
  retrying?: boolean;
  onOpenImage?: (item: OutboxItem) => void;
  /** Optional body/caption renderer (shared message-link recognition). */
  renderText?: (text: string) => ReactNode;
  showTime?: boolean;
  /** Optional floating-menu trigger wiring; without it the bubble is not focusable. */
  menu?: OutboxBubbleMenu;
  /** Resolved reply target from the loaded conversation map, if any. */
  quoteTarget?: Message;
  quoteRevealed?: boolean;
  quoteThumb?: QuoteThumb | null;
  onQuotePreview?: (trigger: HTMLElement) => void;
  onQuoteVisible?: () => void;
  address?: string;
  peerNote?: string;
  peerNickname?: string;
}) {
  const model = outboxBubbleModel(item, t.chat);
  const statusWrap =
    model.status === "failed" ||
    (model.status === "sending" &&
      item.kind !== "text" &&
      item.state === "sent");
  const statusClass = model.status
    ? `msg-status ${model.status}${statusWrap ? " wrap" : ""}`
    : "";
  const imageSource =
    item.kind === "image" ? (item.previewPath ?? item.source?.path ?? null) : null;
  const imageUrl = imageSource
    ? (urlFor ? urlFor(imageSource) : imageSource)
    : null;
  const width = item.source?.width ?? 0;
  const height = item.source?.height ?? 0;
  const bubbleWidth = mediaBubbleWidth(width, height);
  return (
    <div
      className={`msg-row me outbox-row outbox-${item.kind}`}
      data-outbox-state={item.state}
    >
      <div className="msg-line">
      {model.retryable && onRetry ? (
        <button
          className="ghost msg-retry"
          type="button"
          disabled={retrying}
          aria-busy={retrying ? true : undefined}
          onClick={() => {
            if (!retrying) {
              onRetry(item.id);
            }
          }}
        >
          {retrying ? "…" : t.retry}
        </button>
      ) : null}
      <div
        className={`msg me outbox-bubble outbox-${item.kind}`}
        tabIndex={menu ? 0 : undefined}
        aria-haspopup={menu ? "dialog" : undefined}
        aria-expanded={menu ? menu.expanded : undefined}
        onPointerDown={menu?.onPointerDown}
        onPointerMove={menu?.onPointerMove}
        onPointerUp={menu?.onPointerUp}
        onPointerCancel={menu?.onPointerCancel}
        onPointerLeave={menu?.onPointerLeave}
        onContextMenu={menu?.onContextMenu}
        onKeyDown={menu?.onKeyDown}
      >
        {item.replyTo ? (
          <QuoteBlock
            replyTo={item.replyTo}
            target={quoteTarget}
            revealed={quoteRevealed}
            thumb={quoteThumb}
            onPreviewThumb={onQuotePreview}
            onThumbVisible={onQuoteVisible}
            address={address ?? item.to}
            peerNote={peerNote}
            peerNickname={peerNickname}
            t={t}
          />
        ) : null}
        {item.kind === "text" ? (
          renderText ? (
            <div className="body">{renderText(item.text ?? "")}</div>
          ) : (
            <div className="body">{item.text ?? ""}</div>
          )
        ) : item.kind === "image" ? (
          <div className="msg-media">
            {imageUrl ? (
              <img
                className="media-bubble-image"
                src={imageUrl}
                alt={t.chat.photo}
                style={{
                  aspectRatio:
                    width > 0 && height > 0 ? `${width} / ${height}` : undefined,
                  // Fit inside the shared 150 x 200 bubble box: small shots keep
                  // their own width, larger ones shrink without cropping.
                  width: bubbleWidth !== undefined ? `${bubbleWidth}px` : undefined,
                }}
                onClick={() => {
                  onOpenImage?.(item);
                }}
              />
            ) : (
              <div className="msg-media-skeleton" aria-busy="true" />
            )}
          </div>
        ) : (
          <div className="msg-voice">
            <span className="msg-voice-play" aria-hidden="true">
              ▶
            </span>
            <span className="msg-voice-time mono">
              {formatVoiceDuration(item.source?.durationMs ?? 0)}
            </span>
          </div>
        )}
        {item.kind === "image" && item.text ? (
          <div className="body msg-caption">
            {renderText ? renderText(item.text) : item.text}
          </div>
        ) : null}
      </div>
      </div>
      {(showTime || model.status) ? (
        <div className="msg-meta">
          {showTime ? (
            <span className="msg-time">
              {formatMessageTime(item.createdAt, locale)}
            </span>
          ) : null}
          {model.status ? (
            <span
              className={statusClass}
              role="img"
              aria-label={model.label}
            >
              {model.status !== "sending" ? (
                <span className="status-text">{model.label}</span>
              ) : null}
              <MessageStatusIcon status={model.status} />
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
