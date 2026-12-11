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
import { useMedia } from "./MediaProvider.tsx";
import { MediaViewer } from "./MediaViewer.tsx";
import {
  MediaSession,
  formatVoiceDuration,
  isVoiceAtLimit,
  isVoiceCancelGesture,
  voiceElapsedMs,
  type LocalImageBubble,
  type LocalVoiceBubble,
  type MediaFlow,
  type MediaSource,
} from "./media.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import type { VaultCoreClient } from "./types.ts";

/** Newest page size; older history paging is not exposed by the contract yet. */
const MESSAGE_PAGE_SIZE = 50;

type LocalBubble =
  | ({ id: string; kind: "image" } & LocalImageBubble)
  | ({ id: string; kind: "voice" } & LocalVoiceBubble);

interface RecordingState {
  startedAt: number;
  cancelArmed: boolean;
  elapsedMs: number;
}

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

  const media = useMedia();
  const [mediaFlow, setMediaFlow] = useState<MediaFlow>({ phase: "idle" });
  const [attachMenu, setAttachMenu] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState<
    "microphone" | "photos" | null
  >(null);
  const [localBubbles, setLocalBubbles] = useState<LocalBubble[]>([]);
  const [viewer, setViewer] = useState<{ url: string; alt: string } | null>(
    null,
  );
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [recordStarting, setRecordStarting] = useState(false);
  const sessionRef = useRef<MediaSession | null>(null);
  const localSequence = useRef(1);
  const recordingRef = useRef<RecordingState | null>(null);
  const recordStartingRef = useRef(false);
  const recordStartY = useRef(0);
  const recordPointer = useRef<number | null>(null);
  const recordHeld = useRef(false);
  const recordLimitSent = useRef(false);
  const viewerRef = useRef(viewer);
  const attachMenuRef = useRef(attachMenu);

  useEffect(() => {
    viewerRef.current = viewer;
  }, [viewer]);

  useEffect(() => {
    attachMenuRef.current = attachMenu;
  }, [attachMenu]);

  useEffect(() => {
    recordingRef.current = recording;
  }, [recording]);

  // One session per adapter; unmounting the chat disposes it, which drops
  // every unfinished temp file.
  useEffect(() => {
    if (!media) {
      sessionRef.current = null;
      setMediaFlow({ phase: "idle" });
      return;
    }
    const session = new MediaSession(media, {
      onChange: (flow) => {
        if (mounted.current) {
          setMediaFlow(flow);
        }
      },
      onImageSent: (bubble: LocalImageBubble) => {
        if (!mounted.current) {
          return;
        }
        stickToBottom.current = true;
        setLocalBubbles((current) => [
          ...current,
          { id: `local-${localSequence.current++}`, kind: "image", ...bubble },
        ]);
      },
      onVoiceSent: (bubble: LocalVoiceBubble) => {
        if (!mounted.current) {
          return;
        }
        stickToBottom.current = true;
        setLocalBubbles((current) => [
          ...current,
          { id: `local-${localSequence.current++}`, kind: "voice", ...bubble },
        ]);
      },
      onPermissionDenied: (kind) => {
        if (mounted.current) {
          setPermissionDenied(kind);
        }
      },
      onRecordingBusy: () => {
        if (mounted.current) {
          setSendError(t.chat.recordBusy);
        }
      },
      onError: () => {
        if (mounted.current) {
          setSendError(t.chat.attachFailed);
        }
      },
    });
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      void session.dispose();
    };
  }, [media, t]);

  // Ticks the recording banner and auto-sends at the 60 s limit, where the
  // shell has already stopped the recorder.
  useEffect(() => {
    if (!recording) {
      return undefined;
    }
    const startedAt = recording.startedAt;
    const timer = window.setInterval(() => {
      const elapsed = voiceElapsedMs(startedAt, Date.now());
      setRecording((current) =>
        current ? { ...current, elapsedMs: elapsed } : current,
      );
      if (isVoiceAtLimit(elapsed) && !recordLimitSent.current) {
        recordLimitSent.current = true;
        void finishVoice(false);
      }
    }, 100);
    return () => window.clearInterval(timer);
    // `finishVoice` reads the live state through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording?.startedAt]);

  async function startVoice() {
    const session = sessionRef.current;
    // The start stays pending while the microphone prompt is up; a repeat
    // press in that window must not reach the recorder again.
    if (!session || recordingRef.current || recordStartingRef.current) {
      return;
    }
    recordStartingRef.current = true;
    setRecordStarting(true);
    recordLimitSent.current = false;
    let started = false;
    try {
      started = await session.startRecording();
    } finally {
      recordStartingRef.current = false;
      if (mounted.current) {
        setRecordStarting(false);
      }
    }
    if (!mounted.current || !started) {
      return;
    }
    setSendError("");
    if (!recordHeld.current) {
      // The finger lifted while the microphone prompt was still up.
      await session.cancelRecording();
      return;
    }
    const state: RecordingState = {
      startedAt: Date.now(),
      cancelArmed: false,
      elapsedMs: 0,
    };
    recordingRef.current = state;
    setRecording(state);
  }

  async function finishVoice(cancel: boolean) {
    const current = recordingRef.current;
    if (!current) {
      return;
    }
    recordingRef.current = null;
    setRecording(null);
    const session = sessionRef.current;
    if (!session) {
      return;
    }
    if (cancel || current.cancelArmed) {
      await session.cancelRecording();
      return;
    }
    await session.stopRecording();
  }

  function chooseSource(source: MediaSource) {
    setAttachMenu(false);
    setPermissionDenied(null);
    void sessionRef.current?.pick(source);
  }

  // A chat page always consumes the system back press and returns to the
  // list; falling through to the dispatcher would finish the Activity.
  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);
  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        // Overlays close first; the chat only leaves after them.
        if (viewerRef.current) {
          setViewer(null);
          return true;
        }
        if (attachMenuRef.current) {
          setAttachMenu(false);
          return true;
        }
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
  }, [messages.length, localBubbles.length, phase]);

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
        {permissionDenied !== null ? (
          <div className="notice blocked media-permission" role="alert">
            <strong>
              {permissionDenied === "microphone"
                ? t.chat.microphoneDeniedTitle
                : t.chat.photosDeniedTitle}
            </strong>
            <p className="hint">
              {permissionDenied === "microphone"
                ? t.chat.microphoneDeniedBody
                : t.chat.photosDeniedBody}
            </p>
            <div className="dialog-actions">
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  void platform.openAppSettings("app");
                }}
              >
                {t.chat.openSettings}
              </button>
              <button
                className="ghost"
                type="button"
                onClick={() => setPermissionDenied(null)}
              >
                {t.close}
              </button>
            </div>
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
            {phase === "ready" &&
            messages.length === 0 &&
            localBubbles.length === 0 ? (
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
            {localBubbles.map((bubble) => (
              <div className="msg me" key={bubble.id}>
                {bubble.kind === "image" ? (
                  <MediaImageBubble
                    bubble={bubble}
                    t={t}
                    onOpen={() =>
                      setViewer({ url: bubble.url, alt: t.chat.photo })
                    }
                  />
                ) : (
                  <MediaVoiceBubble bubble={bubble} t={t} />
                )}
                <div className="foot">
                  <span>{formatMessageTime(bubble.sentAt, locale)}</span>
                  <span className="msg-status">{t.chat.sent}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        {sendError ? (
          <p className="lock-error chat-send-error" role="alert">
            {sendError}
          </p>
        ) : null}

        {mediaFlow.phase !== "idle" && media ? (
          <div className="media-draft">
            {mediaFlow.phase === "picking" ? (
              <p className="hint" role="status">
                {t.chat.photoPreview}…
              </p>
            ) : null}
            {"image" in mediaFlow && mediaFlow.image ? (
              <img
                className="media-draft-image"
                src={media.displayUrl(mediaFlow.image.previewPath)}
                alt={t.chat.photoPreview}
              />
            ) : null}
            {mediaFlow.phase === "failed" ? (
              <p className="lock-error" role="alert">
                {t.chat.attachFailed}
              </p>
            ) : null}
            <div className="media-draft-actions">
              {mediaFlow.phase === "preview" ? (
                <button
                  className="primary"
                  type="button"
                  onClick={() => void sessionRef.current?.sendImage()}
                >
                  {t.chat.send}
                </button>
              ) : null}
              {mediaFlow.phase === "sending" ? (
                <span className="hint">{t.chat.sendingPhoto}</span>
              ) : null}
              {mediaFlow.phase === "failed" ? (
                <button
                  className="secondary"
                  type="button"
                  onClick={() => void sessionRef.current?.retry()}
                >
                  {t.retry}
                </button>
              ) : null}
              {mediaFlow.phase !== "picking" &&
              mediaFlow.phase !== "sending" ? (
                <button
                  className="ghost"
                  type="button"
                  onClick={() => void sessionRef.current?.cancel()}
                >
                  {t.close}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {attachMenu && media && !locked ? (
          <div className="attach-menu" role="menu" aria-label={t.chat.attach}>
            <button
              type="button"
              role="menuitem"
              onClick={() => chooseSource("library")}
            >
              {t.chat.attachLibrary}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => chooseSource("camera")}
            >
              {t.chat.attachCamera}
            </button>
            <button
              className="ghost"
              type="button"
              role="menuitem"
              onClick={() => setAttachMenu(false)}
            >
              {t.close}
            </button>
          </div>
        ) : null}

        {recording ? (
          <div
            className={`voice-recording${recording.cancelArmed ? " cancel" : ""}`}
            role="status"
          >
            <span className="voice-dot" aria-hidden="true" />
            <span className="voice-time mono">
              {formatVoiceDuration(recording.elapsedMs)}
            </span>
            <span className="hint">
              {recording.cancelArmed
                ? t.chat.recordingReleaseToCancel
                : recording.elapsedMs > 0
                  ? t.chat.recordingSlideToCancel
                  : t.chat.recordingReleaseToSend}
            </span>
          </div>
        ) : null}

        <div className="composer">
          {media && !locked ? (
            <button
              className="composer-icon"
              type="button"
              aria-label={t.chat.attach}
              disabled={
                sending ||
                recordStarting ||
                recording !== null ||
                mediaFlow.phase !== "idle"
              }
              onClick={() => setAttachMenu((open) => !open)}
            >
              +
            </button>
          ) : null}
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
          {media && !locked ? (
            <button
              className={`composer-icon mic${recording ? " active" : ""}`}
              type="button"
              aria-label={t.chat.recordVoice}
              disabled={sending || mediaFlow.phase !== "idle" || attachMenu}
              onPointerDown={(event) => {
                if (
                  !media ||
                  recordingRef.current ||
                  recordStartingRef.current ||
                  attachMenuRef.current
                ) {
                  return;
                }
                event.preventDefault();
                try {
                  event.currentTarget.setPointerCapture(event.pointerId);
                } catch {
                  // A synthetic or already-released pointer cannot be captured.
                }
                recordPointer.current = event.pointerId;
                recordHeld.current = true;
                recordStartY.current = event.clientY;
                void startVoice();
              }}
              onPointerMove={(event) => {
                const current = recordingRef.current;
                if (!current || recordPointer.current !== event.pointerId) {
                  return;
                }
                const armed = isVoiceCancelGesture(
                  event.clientY - recordStartY.current,
                );
                if (armed !== current.cancelArmed) {
                  const next = { ...current, cancelArmed: armed };
                  recordingRef.current = next;
                  setRecording(next);
                }
              }}
              onPointerUp={(event) => {
                if (recordPointer.current !== event.pointerId) {
                  return;
                }
                recordPointer.current = null;
                recordHeld.current = false;
                void finishVoice(recordingRef.current?.cancelArmed ?? false);
              }}
              onPointerCancel={(event) => {
                if (recordPointer.current !== event.pointerId) {
                  return;
                }
                recordPointer.current = null;
                recordHeld.current = false;
                void finishVoice(true);
              }}
              onContextMenu={(event) => event.preventDefault()}
            >
              <MicIcon />
            </button>
          ) : null}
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
      {viewer ? (
        <MediaViewer
          url={viewer.url}
          alt={viewer.alt}
          t={t}
          onClose={() => setViewer(null)}
        />
      ) : null}
    </div>
  );
}

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path
        d="M12 14a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v5a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.93V21h2v-3.07A7 7 0 0 0 19 11h-2Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** Local image bubble: skeleton while loading, retry on error, tap to zoom. */
function MediaImageBubble({
  bubble,
  t,
  onOpen,
}: {
  bubble: { url: string; width: number; height: number };
  t: Strings;
  onOpen: () => void;
}) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  return (
    <div className="msg-media">
      {state === "loading" ? (
        <div className="msg-media-skeleton" aria-busy="true" />
      ) : null}
      {state === "failed" ? (
        <div className="msg-media-failed">
          <span className="hint">{t.chat.mediaLoadFailed}</span>
          <button
            className="ghost"
            type="button"
            onClick={() => {
              setState("loading");
              setAttempt((current) => current + 1);
            }}
          >
            {t.retry}
          </button>
        </div>
      ) : null}
      <img
        // Remounting on Retry gives the browser another load attempt.
        key={attempt}
        className={`media-bubble-image${state === "ready" ? "" : " pending"}`}
        src={bubble.url}
        alt={t.chat.photo}
        style={{
          aspectRatio:
            bubble.width > 0 && bubble.height > 0
              ? `${bubble.width} / ${bubble.height}`
              : undefined,
        }}
        onLoad={() => setState("ready")}
        onError={() => setState("failed")}
        onClick={() => {
          if (state === "ready") {
            onOpen();
          }
        }}
      />
    </div>
  );
}

/** Local voice bubble: duration plus the playback placeholder. */
function MediaVoiceBubble({
  bubble,
  t,
}: {
  bubble: { durationMs: number };
  t: Strings;
}) {
  const duration = formatVoiceDuration(bubble.durationMs);
  return (
    <div className="msg-voice" aria-label={t.chat.voiceAria(duration)}>
      <span className="msg-voice-play" aria-hidden="true">
        ▶
      </span>
      <span className="msg-voice-bar" aria-hidden="true" />
      <span className="msg-voice-time mono">{duration}</span>
      <span className="msg-voice-soon hint">{t.chat.playbackComingSoon}</span>
    </div>
  );
}
