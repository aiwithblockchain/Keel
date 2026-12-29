import type { ReactNode } from "react";

import { formatMessageTime } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { formatVoiceDuration, mediaBubbleWidth } from "./media.ts";
import { MessageStatusIcon } from "./MessageStatusIcon.tsx";
import { outboxBubbleModel, visibleOutboxItems } from "./outbox.ts";
import type { OutboxItem } from "./sendQueue.ts";

export { visibleOutboxItems };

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
      <div className={`msg me outbox-bubble outbox-${item.kind}`}>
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
