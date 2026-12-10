import { useCallback, useEffect, useRef, useState } from "react";

import {
  deliveryStatusToMessageStatus,
  type CommandError,
  type Message,
  type MessageStatus,
  type Relation,
} from "@keel/contracts";

import {
  chatNoticeState,
  composerLocked,
  formatMessageTime,
  mergeMessages,
  mergeOlderMessages,
  newClientId,
  outgoingRequestExpired,
  shortAddress,
} from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import type { VaultCoreClient } from "./types.ts";

/** Newest page size; older history paging is not exposed by the contract yet. */
const MESSAGE_PAGE_SIZE = 50;

/**
 * CH-02 one-to-one chat. The core owns message ids, the client-id idempotency
 * key and the server ciphertext lifecycle; this screen only loads, sends and
 * displays local plaintext, and calls `conversation_mark_read` after a list
 * has settled.
 */
export function ChatScreen({
  core,
  t,
  locale,
  address,
  initialRelation,
  onBack,
  syncTick,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  address: string;
  initialRelation: Relation;
  onBack: () => void;
  /** Advances when `sync_pull` found increments; refetch the open thread. */
  syncTick?: number;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [relation, setRelation] = useState<Relation>(initialRelation);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [errorCode, setErrorCode] = useState("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  const [hasMore, setHasMore] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState("");

  const platform = usePlatform();
  const mounted = useRef(true);
  const messagesRef = useRef<Message[]>([]);
  const acked = useRef(new Set<string>());
  const ticket = useRef<{ text: string; id: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  // Set before prepending older rows so the effect below can hold the reader's
  // position instead of snapping to the new top or back to the bottom.
  const scrollAnchor = useRef<{ height: number; top: number } | null>(null);
  // Once an older page reports no more history, a newest-page refresh must not
  // resurrect the Load earlier control.
  const historyComplete = useRef(false);
  const appActive = useRef(true);

  // A chat page always consumes the system back press and returns to the
  // list; falling through to the dispatcher would finish the Activity.
  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);
  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        onBackRef.current();
        return true;
      }),
    [platform],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Follow new messages only while the reader is at (or near) the bottom;
  // scrolling up to read history must not be yanked back.
  function onMessagesScroll() {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    stickToBottom.current =
      element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  }

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    const anchor = scrollAnchor.current;
    if (anchor) {
      scrollAnchor.current = null;
      element.scrollTop =
        anchor.top + (element.scrollHeight - anchor.height);
      return;
    }
    if (stickToBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages.length, phase]);

  // Inbound envelopes are already persisted and auto-acked by the WS
  // supervisor; acking again after we show them is idempotent and covers rows
  // restored from disk. `message_ack` is separate from `conversation_mark_read`.
  const ackInbound = useCallback(
    (batch: Message[]) => {
      const ids = batch
        .filter(
          (message) =>
            message.direction === "in" && !acked.current.has(message.id),
        )
        .map((message) => message.id);
      if (ids.length === 0) {
        return;
      }
      void core
        .messageAck({ ids })
        .then((response) => {
          for (const id of response.acked) {
            acked.current.add(id);
          }
        })
        .catch(() => undefined);
    },
    [core],
  );

  const refreshMessages = useCallback(
    async (initial = false): Promise<Message[] | null> => {
      try {
        const page = await core.messageList({
          address,
          limit: MESSAGE_PAGE_SIZE,
        });
        if (!mounted.current) {
          return null;
        }
        const next = initial
          ? page.messages
          : mergeMessages(messagesRef.current, page.messages);
        messagesRef.current = next;
        setMessages(next);
        setErrorCode("");
        if (!historyComplete.current) {
          setHasMore(page.hasMore);
        }
        // Order matters: persist/display first, then ack, then mark read. A
        // backgrounded chat must not clear unread for messages nobody saw.
        ackInbound(page.messages);
        if (appActive.current && isDocumentVisible()) {
          void core.conversationMarkRead(address).catch(() => undefined);
        }
        return next;
      } catch (failure) {
        if (!mounted.current) {
          return null;
        }
        if (initial || messagesRef.current.length === 0) {
          setErrorCode((failure as CommandError | null)?.code ?? "INTERNAL");
          setPhase("error");
        }
        return null;
      }
    },
    [address, ackInbound, core],
  );

  const loadInitial = useCallback(async () => {
    setPhase("loading");
    const list = await refreshMessages(true);
    if (mounted.current && list) {
      setPhase("ready");
    }
  }, [refreshMessages]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Older history pages back from the first loaded row's local sequence; the
  // page arrives ascending and is deduped by message id.
  async function loadEarlier() {
    if (loadingEarlier) {
      return;
    }
    const beforeSeq = messagesRef.current[0]?.localSeq;
    if (typeof beforeSeq !== "number") {
      return;
    }
    setLoadingEarlier(true);
    setEarlierError("");
    try {
      const page = await core.messageList({
        address,
        limit: MESSAGE_PAGE_SIZE,
        beforeSeq,
      });
      if (!mounted.current) {
        return;
      }
      const next = mergeOlderMessages(messagesRef.current, page.messages);
      // Only a page that actually added rows changes the scroll height; a
      // duplicate-only or empty page must not leave a stale anchor behind.
      if (next !== messagesRef.current) {
        const element = scrollRef.current;
        if (element) {
          scrollAnchor.current = {
            height: element.scrollHeight,
            top: element.scrollTop,
          };
        }
      } else {
        scrollAnchor.current = null;
      }
      messagesRef.current = next;
      setMessages(next);
      historyComplete.current = !page.hasMore;
      setHasMore(page.hasMore);
    } catch {
      if (mounted.current) {
        setEarlierError(t.chat.retryEarlier);
      }
    } finally {
      if (mounted.current) {
        setLoadingEarlier(false);
      }
    }
  }

  const lastSync = useRef(syncTick);
  useEffect(() => {
    if (syncTick === undefined || syncTick === lastSync.current) {
      return;
    }
    lastSync.current = syncTick;
    void refreshMessages();
  }, [syncTick, refreshMessages]);

  // The list's relation snapshot can be stale; re-read it on open so a
  // blocked/rejected peer locks the composer immediately.
  useEffect(() => {
    let active = true;
    void core
      .conversationList()
      .then((list) => {
        const row = list.conversations.find(
          (conversation) => conversation.address === address,
        );
        if (row && active && mounted.current) {
          setRelation(row.relation);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [address, core]);

  useEffect(() => {
    return platform.subscribeAppState((state) => {
      if (state === "active") {
        appActive.current = true;
        // Messages that arrived while backgrounded are shown (and marked
        // read) now that the user is back.
        void refreshMessages();
      } else {
        appActive.current = false;
      }
    });
  }, [platform, refreshMessages]);

  useEffect(() => {
    const stops = [
      core.subscribeUiEvent("message-received", () => {
        void refreshMessages();
      }),
      core.subscribeUiEvent("receipt-updated", (payload) => {
        const status: MessageStatus = deliveryStatusToMessageStatus(
          payload.status,
        );
        setMessages((current) =>
          current.map((message) =>
            message.id === payload.messageId
              ? { ...message, status }
              : message,
          ),
        );
      }),
      core.subscribeUiEvent("relation-updated", () => {
        void core
          .conversationList()
          .then((list) => {
            const row = list.conversations.find(
              (conversation) => conversation.address === address,
            );
            if (row && mounted.current) {
              setRelation(row.relation);
            }
          })
          .catch(() => undefined);
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [address, core, refreshMessages]);

  const requestExpired = outgoingRequestExpired(relation, messages);
  const notice = chatNoticeState(relation, requestExpired);
  const locked = composerLocked(relation, requestExpired);

  async function send() {
    if (sending || locked) {
      return;
    }
    const text = draft;
    if (!text.trim()) {
      return;
    }
    setSendError("");
    // Reuse the idempotency key when the same draft is sent again after a
    // failure; a different text is a different logical message.
    let clientId: string;
    if (ticket.current && ticket.current.text === text) {
      clientId = ticket.current.id;
    } else {
      const generated = newClientId();
      if (!generated) {
        setSendError(t.chat.sendFailed);
        return;
      }
      clientId = generated;
      ticket.current = { text, id: clientId };
    }
    const startedAt = Date.now();
    setSending(true);
    setDraft("");
    try {
      await core.messageSend({
        to: address,
        clientId,
        kind: "text",
        text,
      });
      ticket.current = null;
      stickToBottom.current = true;
      // The first successful send turns a `none` relation into `requested`
      // (kernel does the same locally); the composer locks until acceptance.
      setRelation((current) => (current === "none" ? "requested" : current));
      await refreshMessages();
    } catch {
      const list = await refreshMessages();
      const persisted = (list ?? []).some(
        (message) =>
          message.direction === "out" &&
          message.text === text &&
          (message.sentAt ?? 0) >= startedAt - 1_000,
      );
      if (persisted) {
        // A failed row is on screen and retries by id from here.
        ticket.current = null;
      } else {
        // Nothing was stored (the gate closed before persistence). Keep the
        // same key and give the text back; the next Send is not a duplicate.
        setDraft((current) => (current === "" ? text : current));
        setSendError(t.chat.sendFailed);
      }
    } finally {
      if (mounted.current) {
        setSending(false);
      }
    }
  }

  async function retry(id: string) {
    if (retrying.has(id)) {
      return;
    }
    setRetrying((current) => new Set(current).add(id));
    try {
      await core.messageRetry({ id });
    } catch {
      // The row stays failed; Retry is still available.
    }
    await refreshMessages();
    if (mounted.current) {
      setRetrying((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  function statusLabel(status: MessageStatus): string {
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

  return (
    <div className="page">
      <div className="chat">
        <div className="chat-head">
          <button
            className="icon-btn"
            type="button"
            aria-label={t.back}
            onClick={onBack}
          >
            ←
          </button>
          <div className="chat-title">
            <h1>{shortAddress(address)}</h1>
            <div className="chat-address mono">{address}</div>
          </div>
        </div>

        {notice === "pending" ? (
          <div className="notice pending" role="status">
            {t.chat.pendingNotice}
          </div>
        ) : null}
        {notice === "expired" ? (
          <div className="notice pending" role="status">
            {t.chat.expiredRequestNotice}
          </div>
        ) : null}
        {notice === "blocked" ? (
          <div className="notice blocked" role="status">
            {t.chat.blockedNotice}
          </div>
        ) : null}
        {notice === "rejected" ? (
          <div className="notice blocked" role="status">
            {t.chat.notDeliveredNotice}
          </div>
        ) : null}

        {phase === "error" ? (
          <div className="chat-error">
            <div className="chats-error" role="alert">
              <strong>{t.chat.loadFailed}</strong>
              <div className="chats-error-ref mono">
                {t.chats.errorRef(errorCode || "INTERNAL")}
              </div>
              <button
                className="secondary"
                type="button"
                onClick={() => void loadInitial()}
              >
                {t.retry}
              </button>
            </div>
          </div>
        ) : (
          <div className="messages" ref={scrollRef} onScroll={onMessagesScroll}>
            {typeof messages[0]?.localSeq === "number" && hasMore ? (
              <div className="load-earlier">
                {loadingEarlier ? (
                  <span className="hint" role="status">
                    {t.chat.loadingEarlier}
                  </span>
                ) : (
                  <button
                    className="secondary"
                    type="button"
                    onClick={() => void loadEarlier()}
                  >
                    {earlierError ? t.chat.retryEarlier : t.chat.loadEarlier}
                  </button>
                )}
              </div>
            ) : null}
            {phase === "loading" ? (
              <p className="hint" role="status">
                {t.chat.loading}
              </p>
            ) : null}
            {phase === "ready" && messages.length === 0 ? (
              <p className="hint chat-empty">{t.chats.noMessages}</p>
            ) : null}
            {messages.map((message) => {
              const mine = message.direction === "out";
              const failed = mine && message.status === "failed";
              return (
                <div
                  className={`msg ${mine ? "me" : "them"}`}
                  key={message.id}
                >
                  <div className="body">{message.text ?? ""}</div>
                  <div className="foot">
                    <span>{formatMessageTime(message.sentAt, locale)}</span>
                    {mine ? (
                      <span className={`msg-status${failed ? " failed" : ""}`}>
                        {statusLabel(message.status)}
                      </span>
                    ) : null}
                  </div>
                  {failed ? (
                    <button
                      className="ghost msg-retry"
                      type="button"
                      disabled={retrying.has(message.id)}
                      onClick={() => void retry(message.id)}
                    >
                      {retrying.has(message.id) ? "…" : t.retry}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {sendError ? (
          <p className="lock-error chat-send-error" role="alert">
            {sendError}
          </p>
        ) : null}

        <div className="composer">
          <input
            value={draft}
            placeholder={
              notice === "pending"
                ? t.chat.pendingPlaceholder
                : locked
                  ? t.chat.blockedPlaceholder
                  : t.chat.inputPlaceholder
            }
            disabled={locked || sending}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // IME composition (pinyin candidates) must not send on Enter.
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                void send();
              }
            }}
          />
          <button
            className={`send${!draft.trim() || locked || sending ? " disabled" : ""}`}
            type="button"
            aria-label={t.chat.send}
            disabled={!draft.trim() || locked || sending}
            onClick={() => void send()}
          >
            ↑
          </button>
        </div>
      </div>
    </div>
  );
}

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}
