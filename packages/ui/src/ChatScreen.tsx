import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import {
  deliveryStatusToMessageStatus,
  type CommandError,
  type MediaTaskStage,
  type Message,
  type MessageAttachment,
  type MessageStatus,
  type Relation,
  type ReportTarget,
} from "@keel/contracts";

import {
  arrivalDecision,
  followHeightChange,
  isFollowingBottom,
  newMessagesAfterScroll,
  pinOnViewportResize,
  scrollGestureDismissesKeyboard,
} from "./chatScroll.ts";
import {
  MAX_MESSAGE_TEXT_BYTES,
  composerEnterAction,
  composerTextState,
  textByteLength,
} from "./chatText.ts";
import {
  chatNoticeState,
  composerLocked,
  formatMessageTime,
  displayAddress,
  isMessageMenuKey,
  mergeMessages,
  mergeOlderMessages,
  messageBodyKind,
  newClientId,
  outgoingRequestExpired,
  shortAddress,
} from "./chats.ts";
import { isEditableElement } from "./keyboardDismiss.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import { mediaSendLabel, type Strings } from "./i18n.ts";
import { useMedia } from "./MediaProvider.tsx";
import { MediaViewer } from "./MediaViewer.tsx";
import {
  MediaSession,
  cleanupDraftsSerialized,
  downloadAndAck,
  downloadForView,
  formatVoiceDuration,
  isMediaGone,
  isVoiceAtLimit,
  isVoiceCancelGesture,
  mediaErrorCode,
  viewWithLocalCopy,
  voiceElapsedMs,
  type LocalImageBubble,
  type LocalMediaSeed,
  type LocalVoiceBubble,
  type MediaDownloadState,
  type MediaFlow,
  type MediaSource,
} from "./media.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { ReportSheet } from "./ReportSheet.tsx";
import { reportEvidenceAvailable } from "./reportText.ts";
import type { VaultCoreClient } from "./types.ts";

/** Newest page size; older history paging is not exposed by the contract yet. */
const MESSAGE_PAGE_SIZE = 50;
/** Thumbnail downloads in flight at once; the rest wait in order. */
const MAX_PARALLEL_DOWNLOADS = 2;
/** Hold before a message opens its Copy/Report menu. */
const MESSAGE_LONG_PRESS_MS = 450;
/** Moving further than this cancels the pending long press (scroll/pan). */
const PRESS_MOVE_CANCEL_PX = 10;
/** The composer grows to about six lines, then scrolls inside. */
const COMPOSER_MAX_HEIGHT_PX = 132;

/**
 * After a scroll gesture dismisses the keyboard, the IME close and its
 * viewport resize land within this window; following stays off so the resize
 * cannot pull the thread back to the bottom.
 */
const FOLLOW_SUPPRESSION_MS = 700;

/** Cached once: wheel-to-dismiss is a touch-platform gesture only. */
const COARSE_POINTER =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches;

type LocalBubble =
  | ({ id: string; kind: "image" } & LocalImageBubble)
  | ({ id: string; kind: "voice" } & LocalVoiceBubble);

/** `ack` is the recipient's receipt; the sender only materializes a view. */
type DownloadMode = "ack" | "view";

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
  onRead,
  syncTick,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  address: string;
  initialRelation: Relation;
  onBack: () => void;
  /** Fired once per mount after `conversation_mark_read` succeeded. */
  onRead?: () => void;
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
  // The list and its tab badge keep their own mount-only reads; one
  // notification per mount is enough to make them refetch after this thread
  // clears its unread count.
  const readNotified = useRef(false);
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  const ticket = useRef<{ text: string; id: string } | null>(null);
  const draftRef = useRef<HTMLTextAreaElement | null>(null);
  /** Active IME composition; WKWebView's isComposing flag alone is unreliable. */
  const composingRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const touchStartY = useRef<number | null>(null);
  const followSuppressedUntil = useRef(0);
  const lastMessageId = useRef("");
  const [newMessages, setNewMessages] = useState(false);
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
  const [viewer, setViewer] = useState<{
    mediaId: string;
    url: string;
    alt: string;
    /** Only the receiver may retry/ack; the sender's copy is view-only. */
    retryable: boolean;
  } | null>(null);
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [recordStarting, setRecordStarting] = useState(false);
  const [sendProgress, setSendProgress] = useState<number | null>(null);
  const [sendStage, setSendStage] = useState<
    "encrypting" | "uploading" | null
  >(null);
  const [membersOnly, setMembersOnly] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const [messageMenu, setMessageMenu] = useState<Message | null>(null);
  const [headerMenu, setHeaderMenu] = useState(false);
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  const [reportAllowEvidence, setReportAllowEvidence] = useState(false);
  const messageDialogRef = useRef<HTMLDivElement | null>(null);
  const headerDialogRef = useRef<HTMLDivElement | null>(null);
  const messageReturnRef = useRef<HTMLElement | null>(null);
  const headerButtonRef = useRef<HTMLButtonElement | null>(null);
  const reportReturnRef = useRef<HTMLElement | null>(null);
  const [copyError, setCopyError] = useState("");
  const [downloads, setDownloads] = useState<
    Record<string, MediaDownloadState>
  >({});
  const startedDownloads = useRef(new Set<string>());
  const downloadModes = useRef(new Map<string, DownloadMode>());
  // Local files just sent, by persisted message id: they fill the first frame
  // while the server copy downloads, so no skeleton flashes.
  const localMedia = useRef(new Map<string, LocalMediaSeed>());
  const [staleSeeds, setStaleSeeds] = useState<ReadonlySet<string>>(new Set());
  const downloadQueue = useRef<string[]>([]);
  const activeDownloads = useRef(0);
  const refreshMessagesRef = useRef<() => void>(() => undefined);
  const confirmedClears = useRef(new Set<string>());
  const clearingRef = useRef(false);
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
  const messageMenuRef = useRef(messageMenu);
  const headerMenuRef = useRef(headerMenu);
  const reportTargetRef = useRef(reportTarget);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressOrigin = useRef<{ x: number; y: number } | null>(null);
  const openedMenuAt = useRef(0);

  // Escape, initial focus and Tab trapping for both chat menus.
  useDialogFocus(messageMenu !== null, messageDialogRef, closeMessageMenu);
  useDialogFocus(headerMenu, headerDialogRef, closeHeaderMenu);

  useEffect(() => {
    viewerRef.current = viewer;
  }, [viewer]);

  useEffect(() => {
    attachMenuRef.current = attachMenu;
  }, [attachMenu]);

  useEffect(() => {
    messageMenuRef.current = messageMenu;
  }, [messageMenu]);

  useEffect(() => {
    headerMenuRef.current = headerMenu;
  }, [headerMenu]);

  useEffect(() => {
    reportTargetRef.current = reportTarget;
  }, [reportTarget]);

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
        if (bubble.messageId) {
          localMedia.current.set(bubble.messageId, {
            url: bubble.url,
            mime: "image/jpeg",
            width: bubble.width,
            height: bubble.height,
          });
        }
        // The draft files go away after a successful send; pull the persisted
        // row so the local bubble is replaced by it.
        refreshMessagesRef.current();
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
        if (bubble.messageId) {
          localMedia.current.set(bubble.messageId, {
            url: bubble.url,
            mime: "audio/mp4",
            durationMs: bubble.durationMs,
          });
        }
        refreshMessagesRef.current();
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
      onImageFailed: () => {
        if (mounted.current) {
          setSendError(t.chat.mediaSendFailed);
        }
      },
      onMembershipRequired: () => {
        if (mounted.current) {
          setMembersOnly(true);
        }
      },
      onSendProgress: (fraction) => {
        if (mounted.current) {
          setSendProgress(fraction);
        }
      },
      onSendStage: (stage) => {
        if (mounted.current) {
          setSendStage(stage);
        }
      },
      onVoiceFailed: () => {
        if (mounted.current) {
          setVoiceError(t.chat.voiceSendFailed);
        }
      },
    });
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      void session.dispose();
    };
  }, [media, t]);

  // Orphans from an earlier visit (drafts only; received copies live beside
  // them and survive) are never referenced again. Serialized with a previous
  // session's dispose so the two cleanups cannot interleave.
  useEffect(() => {
    if (!media) {
      return;
    }
    void cleanupDraftsSerialized(media);
  }, [media]);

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
    await session.stopRecording({ to: address });
  }

  function chooseSource(source: MediaSource) {
    setAttachMenu(false);
    setPermissionDenied(null);
    void sessionRef.current?.pick(source);
  }

  /** Downloads one media object; at most two run at once, the rest queue. */
  function startDownload(
    mediaId: string,
    mode: DownloadMode = "ack",
    auto = false,
  ) {
    // Only a click right after the menu opened is suppressed; automatic
    // thumbnail loads still run, so visible media never waits out the window.
    if (
      !media ||
      startedDownloads.current.has(mediaId) ||
      (pressSuppressed() && !auto)
    ) {
      return;
    }
    startedDownloads.current.add(mediaId);
    // A retry keeps the mode the first attempt used.
    downloadModes.current.set(
      mediaId,
      downloadModes.current.get(mediaId) ?? mode,
    );
    setDownloads((current) => ({
      ...current,
      [mediaId]: { phase: "downloading", progress: null },
    }));
    if (activeDownloads.current >= MAX_PARALLEL_DOWNLOADS) {
      downloadQueue.current.push(mediaId);
      return;
    }
    runDownload(mediaId);
  }

  function runDownload(mediaId: string) {
    if (!media) {
      return;
    }
    const mode = downloadModes.current.get(mediaId) ?? "ack";
    const transfer = (
      onProgress?: (fraction: number | null, stage?: MediaTaskStage) => void,
    ) =>
      mode === "view"
        ? downloadForView(media, mediaId, onProgress)
        : downloadAndAck(media, mediaId, onProgress);
    activeDownloads.current += 1;
    void transfer((fraction, stage) => {
      if (!mounted.current) {
        return;
      }
      setDownloads((current) =>
        current[mediaId]?.phase === "downloading"
          ? {
              ...current,
              [mediaId]: { phase: "downloading", progress: fraction, stage },
            }
          : current,
      );
    })
      .then((result) => {
        if (!mounted.current) {
          return;
        }
        setDownloads((current) => ({
          ...current,
          [mediaId]: {
            phase: "ready",
            url: media.displayUrl(result.path),
            mime: result.mime,
            durationMs: result.durationMs,
            width: result.width,
            height: result.height,
          },
        }));
      })
      .catch((failure) => {
        // A sender-side failure is final (no Retry), so keep it latched; the
        // receiver may retry, which needs a fresh attempt.
        if (mode !== "view") {
          startedDownloads.current.delete(mediaId);
        }
        if (!mounted.current) {
          return;
        }
        setDownloads((current) => ({
          ...current,
          [mediaId]: { phase: "failed", code: mediaErrorCode(failure) },
        }));
      })
      .finally(() => {
        activeDownloads.current -= 1;
        const next = downloadQueue.current.shift();
        if (next) {
          runDownload(next);
        }
      });
  }

  function retryDownload(mediaId: string) {
    startedDownloads.current.delete(mediaId);
    setDownloads((current) => {
      const next = { ...current };
      delete next[mediaId];
      return next;
    });
    startDownload(mediaId);
  }

  function pressSuppressed(): boolean {
    return Date.now() - openedMenuAt.current < 400;
  }

  function cancelPress() {
    if (pressTimer.current !== null) {
      clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    pressOrigin.current = null;
  }

  function openMessageMenu(
    message: Message,
    trigger?: HTMLElement | null,
  ) {
    cancelPress();
    openedMenuAt.current = Date.now();
    const active = document.activeElement;
    messageReturnRef.current =
      trigger ?? (active instanceof HTMLElement ? active : null);
    setCopyError("");
    setMessageMenu(message);
  }

  function closeMessageMenu() {
    setMessageMenu(null);
    setCopyError("");
    messageReturnRef.current?.focus();
  }

  function closeHeaderMenu() {
    setHeaderMenu(false);
    headerButtonRef.current?.focus();
  }

  function closeReport() {
    setReportTarget(null);
    setReportAllowEvidence(false);
    reportReturnRef.current?.focus();
  }

  // Long press (touch/pen) or right click opens Copy/Report; moving past the
  // threshold or lifting early cancels, so scrolling never opens the menu.
  function startMessagePress(
    message: Message,
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    cancelPress();
    pressOrigin.current = { x: event.clientX, y: event.clientY };
    const trigger = event.currentTarget;
    pressTimer.current = setTimeout(() => {
      pressTimer.current = null;
      openMessageMenu(message, trigger);
    }, MESSAGE_LONG_PRESS_MS);
  }

  function moveMessagePress(event: ReactPointerEvent<HTMLDivElement>) {
    const origin = pressOrigin.current;
    if (origin === null) {
      return;
    }
    if (
      Math.abs(event.clientX - origin.x) > PRESS_MOVE_CANCEL_PX ||
      Math.abs(event.clientY - origin.y) > PRESS_MOVE_CANCEL_PX
    ) {
      cancelPress();
    }
  }

  async function copyMessage(message: Message) {
    const text = message.text ?? "";
    try {
      const clipboard =
        typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        throw new Error("no clipboard");
      }
      await clipboard.writeText(text);
      closeMessageMenu();
    } catch {
      setCopyError(t.report.copyFailed);
    }
  }

  /** Opens the full-screen viewer, fetching the original when needed. */
  function openImage(
    attachment: MessageAttachment,
    previewUrl: string,
    mode: DownloadMode,
  ) {
    // A long press opens the menu; the following click must not also open the
    // viewer underneath it.
    if (pressSuppressed()) {
      return;
    }
    const downloaded = downloads[attachment.mediaId];
    setViewer({
      mediaId: attachment.mediaId,
      url: downloaded?.phase === "ready" ? downloaded.url : previewUrl,
      alt: t.chat.photo,
      retryable: mode === "ack",
    });
    if (downloaded?.phase !== "ready") {
      startDownload(attachment.mediaId, mode);
    }
  }

  function retryVoiceSend() {
    setVoiceError("");
    void sessionRef.current?.retryVoice({ to: address });
  }

  // Draft files (including the JPEG/clip a local bubble shows) are cleared
  // only once every sent row is on screen; a failed refresh must not leave a
  // bubble pointing at a deleted file.
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || localBubbles.length === 0 || clearingRef.current) {
      return;
    }
    const onScreen = new Set(messages.map((message) => message.id));
    if (
      localBubbles.some(
        (bubble) => !bubble.messageId || !onScreen.has(bubble.messageId),
      )
    ) {
      return;
    }
    const pending = localBubbles.filter(
      (bubble) =>
        bubble.messageId && !confirmedClears.current.has(bubble.messageId),
    );
    if (pending.length === 0) {
      return;
    }
    if (mediaFlow.phase !== "idle" || recordingRef.current) {
      // A new draft is in progress; clear after it settles.
      return;
    }
    clearingRef.current = true;
    void session.clearDrafts().then((cleared) => {
      clearingRef.current = false;
      if (!cleared) {
        return;
      }
      for (const bubble of pending) {
        if (bubble.messageId) {
          confirmedClears.current.add(bubble.messageId);
        }
      }
    });
  }, [localBubbles, messages, mediaFlow.phase]);

  // Thumbnails load as soon as the thread shows them; the full-size object
  // is fetched only when the reader opens the viewer.
  useEffect(() => {
    if (!media || phase !== "ready") {
      return;
    }
    for (const message of messages) {
      if (
        message.direction !== "in" ||
        messageBodyKind(message) !== "attachment"
      ) {
        continue;
      }
      const attachment = message.attachments?.[0];
      if (!attachment || attachment.kind !== "image") {
        continue;
      }
      startDownload(attachment.previewMediaId ?? attachment.mediaId, "ack", true);
    }
    // startDownload reads the in-flight set; messages/phase drive the scan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, phase, media]);

  // Upgrade an open viewer to the original once its download lands.
  useEffect(() => {
    if (!viewer) {
      return;
    }
    const state = downloads[viewer.mediaId];
    if (state?.phase === "ready" && state.url !== viewer.url) {
      setViewer({ ...viewer, url: state.url });
    }
  }, [downloads, viewer]);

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
        if (reportTargetRef.current) {
          closeReport();
          return true;
        }
        if (messageMenuRef.current) {
          closeMessageMenu();
          return true;
        }
        if (headerMenuRef.current) {
          closeHeaderMenu();
          return true;
        }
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
    const following = isFollowingBottom(element);
    stickToBottom.current =
      following && performance.now() >= followSuppressedUntil.current;
    setNewMessages((current) => newMessagesAfterScroll(following, current));
  }

  /** Jumps to the newest row and resumes following it. */
  function scrollToLatest() {
    const element = scrollRef.current;
    stickToBottom.current = true;
    followSuppressedUntil.current = 0;
    setNewMessages(false);
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }

  /**
   * A finger or wheel scroll puts the keyboard away. Stop following first: the
   * blur resizes the viewport, and the rAF pin must not pull the thread back
   * to the bottom the reader just left. Programmatic scrollTop writes never
   * reach this path (no touchmove/wheel event).
   */
  function dismissKeyboardForUserScroll(
    source: "touch" | "wheel",
    deltaY: number,
  ) {
    if (
      !scrollGestureDismissesKeyboard({
        source,
        deltaY,
        editableFocused: isEditableElement(document.activeElement),
        coarsePointer: COARSE_POINTER,
      })
    ) {
      return;
    }
    stickToBottom.current = false;
    followSuppressedUntil.current = performance.now() + FOLLOW_SUPPRESSION_MS;
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      active.blur();
    }
  }

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    const anchor = scrollAnchor.current;
    if (anchor) {
      scrollAnchor.current = null;
      // Restoring older rows leaves the reader in history; a stale "following"
      // flag here would let a height change yank them back to the bottom.
      stickToBottom.current = false;
      element.scrollTop =
        anchor.top + (element.scrollHeight - anchor.height);
      return;
    }
    if (stickToBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages.length, localBubbles.length, phase]);

  // A row appended at the newest end either follows the bottom or raises the
  // jump pill; the first load and older-page prepends leave the newest id
  // alone. An own send sets the following flag before its refresh lands.
  useEffect(() => {
    const newest =
      messages.length > 0 ? (messages[messages.length - 1]?.id ?? "") : "";
    const decision = arrivalDecision({
      previousNewestId: lastMessageId.current,
      nextNewestId: newest,
      following: stickToBottom.current,
    });
    lastMessageId.current = newest;
    if (decision === "follow") {
      setNewMessages(false);
      const element = scrollRef.current;
      if (element) {
        element.scrollTop = element.scrollHeight;
      }
    } else if (decision === "prompt") {
      setNewMessages(true);
    }
  }, [messages]);

  // Media rows settle their height after their bytes land (image onLoad,
  // voice metadata). Follow that growth only while the reader is at the
  // bottom; never while they are reading history.
  useEffect(() => {
    const element = scrollRef.current;
    const content = contentRef.current;
    if (!element || !content || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (
        followHeightChange({
          following: stickToBottom.current,
          restoringOlderPage: scrollAnchor.current !== null,
        })
      ) {
        element.scrollTop = element.scrollHeight;
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [phase]);

  // The keyboard opening or closing changes the viewport height (iOS
  // visualViewport, Android innerHeight). While the reader is following the
  // newest row, re-pin it against the composer; a manual scroll-up has already
  // cleared the flag and is never overridden. rAF coalesces the resize burst.
  useEffect(() => {
    let frame = 0;
    const pin = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!pinOnViewportResize(stickToBottom.current)) {
          return;
        }
        const element = scrollRef.current;
        if (element) {
          element.scrollTop = element.scrollHeight;
        }
      });
    };
    const viewport = window.visualViewport;
    window.addEventListener("resize", pin);
    viewport?.addEventListener("resize", pin);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", pin);
      viewport?.removeEventListener("resize", pin);
    };
  }, []);

  // The composer is one line at rest and grows with the draft up to the cap;
  // past that the textarea scrolls instead of pushing the thread off screen.
  useEffect(() => {
    const element = draftRef.current;
    if (!element) {
      return;
    }
    element.style.height = "auto";
    element.style.height = `${Math.min(
      element.scrollHeight,
      COMPOSER_MAX_HEIGHT_PX,
    )}px`;
  }, [draft]);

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
          void core
            .conversationMarkRead(address)
            .then(() => {
              if (readNotified.current) {
                return;
              }
              readNotified.current = true;
              onReadRef.current?.();
            })
            .catch(() => undefined);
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
  // The session effect above runs before this callback during render, so the
  // callbacks reach the latest refresh through this ref.
  refreshMessagesRef.current = () => {
    void refreshMessages();
  };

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
  const draftState = composerTextState(textByteLength(draft));
  const overLimit = draftState === "over";

  async function send() {
    if (sending || locked || overLimit) {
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
      const response = await core.messageSend({
        to: address,
        clientId,
        kind: "text",
        text,
      });
      // A retried clientId returns the stored row; a terminal failure is not
      // a successful send.
      if (response.status === "failed" || response.status === "expired") {
        throw { code: "SEND_FAILED" };
      }
      ticket.current = null;
      stickToBottom.current = true;
      followSuppressedUntil.current = 0;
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
            <div className="chat-address mono">{displayAddress(address)}</div>
          </div>
          <button
            ref={headerButtonRef}
            className="icon-btn"
            type="button"
            aria-label={t.report.headerMenuTitle}
            aria-haspopup="dialog"
            aria-expanded={headerMenu}
            onClick={() => setHeaderMenu(true)}
          >
            ⋯
          </button>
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

        {membersOnly ? (
          <div className="notice blocked media-members" role="alert">
            <strong>{t.chat.membersOnlyTitle}</strong>
            <p className="hint">{t.chat.membersOnlyBody}</p>
            <div className="dialog-actions">
              <button
                className="ghost"
                type="button"
                onClick={() => setMembersOnly(false)}
              >
                {t.close}
              </button>
            </div>
          </div>
        ) : null}
        {voiceError ? (
          <div className="notice blocked" role="alert">
            <span>{voiceError}</span>
            <div className="dialog-actions">
              <button
                className="secondary"
                type="button"
                onClick={retryVoiceSend}
              >
                {t.retry}
              </button>
              <button
                className="ghost"
                type="button"
                onClick={() => setVoiceError("")}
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
          <div className="messages-wrap">
            <div
              className="messages"
              ref={scrollRef}
              onScroll={onMessagesScroll}
              onTouchStart={(event) => {
                touchStartY.current = event.touches[0]?.clientY ?? null;
              }}
              onTouchMove={(event) => {
                const start = touchStartY.current;
                const current = event.touches[0]?.clientY;
                if (start === null || current === undefined) {
                  return;
                }
                dismissKeyboardForUserScroll("touch", current - start);
              }}
              onTouchEnd={() => {
                touchStartY.current = null;
              }}
              onTouchCancel={() => {
                touchStartY.current = null;
              }}
              onWheel={(event) =>
                dismissKeyboardForUserScroll("wheel", event.deltaY)
              }
            >
              <div className="messages-inner" ref={contentRef}>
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
              const bodyKind = messageBodyKind(message);
              if (bodyKind === "unknown" || bodyKind === "undecodable") {
                const systemText =
                  bodyKind === "undecodable"
                    ? t.chat.undecodableMessage
                    : t.chat.unknownMessage;
                const systemClass =
                  bodyKind === "undecodable" ? "msg-undecodable" : "msg-unknown";
                return (
                  <div
                    className={`msg system ${systemClass}`}
                    key={message.id}
                  >
                    <div className="body">{systemText}</div>
                    <div className="foot">
                      <span>{formatMessageTime(message.sentAt, locale)}</span>
                    </div>
                  </div>
                );
              }
              const mine = message.direction === "out";
              const failed = mine && message.status === "failed";
              const attachment =
                bodyKind === "attachment"
                  ? message.attachments?.[0]
                  : undefined;
              const caption = message.text ?? "";
              const previewId =
                attachment?.kind === "image"
                  ? attachment.previewMediaId ?? attachment.mediaId
                  : "";
              // Sender rows start from the file the bubble was sent with; the
              // receiver has no seed and keeps its download state.
              const seed = staleSeeds.has(message.id)
                ? undefined
                : localMedia.current.get(message.id);
              return (
                <div
                  className={`msg ${mine ? "me" : "them"}`}
                  key={message.id}
                  tabIndex={0}
                  aria-haspopup="dialog"
                  aria-expanded={messageMenu?.id === message.id}
                  onKeyDown={(event) => {
                    // Enter stays free for the media viewer; the menu has its
                    // own keys.
                    if (isMessageMenuKey(event)) {
                      event.preventDefault();
                      openMessageMenu(message, event.currentTarget);
                    }
                  }}
                  onPointerDown={(event) =>
                    startMessagePress(message, event)
                  }
                  onPointerMove={moveMessagePress}
                  onPointerUp={cancelPress}
                  onPointerCancel={cancelPress}
                  onPointerLeave={cancelPress}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    openMessageMenu(message, event.currentTarget);
                  }}
                >
                  <div className="body">
                    {attachment ? (
                      attachment.kind === "image" ? (
                        mine ? (
                          <VisibleMedia
                            onVisible={() => startDownload(previewId, "view", true)}
                          >
                            <IncomingImage
                              state={viewWithLocalCopy(
                                downloads[previewId],
                                seed,
                              )}
                              t={t}
                              onDownload={() => startDownload(previewId, "view")}
                              onLoadError={() => {
                                // The draft file may already be swept; fall
                                // back to the server copy (still no Retry).
                                setStaleSeeds((current) =>
                                  new Set(current).add(message.id),
                                );
                                startDownload(previewId, "view", true);
                              }}
                              onOpen={(url) => openImage(attachment, url, "view")}
                            />
                          </VisibleMedia>
                        ) : (
                          <IncomingImage
                            state={downloads[previewId]}
                            t={t}
                            onDownload={() => startDownload(previewId)}
                            onRetry={() => retryDownload(previewId)}
                            onOpen={(url) => openImage(attachment, url, "ack")}
                          />
                        )
                      ) : mine ? (
                        <VisibleMedia
                          onVisible={() => startDownload(attachment.mediaId, "view", true)}
                        >
                          <IncomingVoice
                            attachment={attachment}
                            state={viewWithLocalCopy(
                              downloads[attachment.mediaId],
                              seed,
                            )}
                            t={t}
                            onDownload={() =>
                              startDownload(attachment.mediaId, "view")
                            }
                            onLoadError={() => {
                              setStaleSeeds((current) =>
                                new Set(current).add(message.id),
                              );
                              startDownload(attachment.mediaId, "view", true);
                            }}
                          />
                        </VisibleMedia>
                      ) : (
                        <IncomingVoice
                          attachment={attachment}
                          state={downloads[attachment.mediaId]}
                          t={t}
                          onDownload={() => startDownload(attachment.mediaId)}
                          onRetry={() => retryDownload(attachment.mediaId)}
                        />
                      )
                    ) : caption ? (
                      caption
                    ) : null}
                  </div>
                  {attachment && caption ? (
                    <div className="body msg-caption">{caption}</div>
                  ) : null}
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
            {localBubbles
              .filter(
                (bubble) =>
                  !bubble.messageId ||
                  !messages.some((message) => message.id === bubble.messageId),
              )
              .map((bubble) => (
                <div className="msg me" key={bubble.id}>
                  {bubble.kind === "image" ? (
                    <MediaImageBubble
                      bubble={bubble}
                      t={t}
                      onOpen={() =>
                        setViewer({
                          mediaId: "",
                          url: bubble.url,
                          alt: t.chat.photo,
                          retryable: false,
                        })
                      }
                    />
                  ) : (
                    <VoicePlayer
                      url={bubble.url}
                      durationMs={bubble.durationMs}
                      t={t}
                    />
                  )}
                  <div className="foot">
                    <span>{formatMessageTime(bubble.sentAt, locale)}</span>
                    <span className="msg-status">{t.chat.sent}</span>
                  </div>
                </div>
              ))}
              </div>
            </div>
            {newMessages ? (
              <button
                className="new-messages"
                type="button"
                onClick={scrollToLatest}
              >
                {t.chat.newMessages}
              </button>
            ) : null}
          </div>
        )}

        {sendError ? (
          <p className="lock-error chat-send-error" role="alert">
            {sendError}
          </p>
        ) : null}

        {(sendProgress !== null || sendStage !== null) &&
        mediaFlow.phase === "idle" ? (
          <p className="hint chat-send-progress" role="status">
            {mediaSendLabel(sendStage, sendProgress, t.chat) ?? t.chat.sending}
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
                onClick={(event) => {
                  // Tapping the draft dismisses it exactly like Cancel; stop
                  // the click so nothing underneath treats it as a fresh tap.
                  event.stopPropagation();
                  if (mediaFlow.phase === "sending") {
                    return;
                  }
                  void sessionRef.current?.cancel();
                }}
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
                  onClick={() =>
                    void sessionRef.current?.sendImage({ to: address })
                  }
                >
                  {t.chat.send}
                </button>
              ) : null}
              {mediaFlow.phase === "sending" ? (
                <span className="hint" role="status">
                  {mediaSendLabel(sendStage, sendProgress, t.chat) ??
                    t.chat.sendingPhoto}
                </span>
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

        {attachMenu && media && !locked && !membersOnly ? (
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

        {draftState !== "normal" ? (
          <p
            className={`composer-limit${overLimit ? " over" : ""}`}
            role="status"
            aria-live="polite"
          >
            {overLimit
              ? t.chat.textTooLong(MAX_MESSAGE_TEXT_BYTES / 1024)
              : t.chat.textNearLimit(MAX_MESSAGE_TEXT_BYTES / 1024)}
          </p>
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
                mediaFlow.phase !== "idle" ||
                membersOnly
              }
              onClick={() => setAttachMenu((open) => !open)}
            >
              +
            </button>
          ) : null}
          <textarea
            ref={draftRef}
            className="composer-input"
            rows={1}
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
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onBlur={() => {
              // A compositionend lost to focus changes must not strand the flag.
              composingRef.current = false;
            }}
            onKeyDown={(event) => {
              const action = composerEnterAction(
                {
                  key: event.key,
                  shiftKey: event.shiftKey,
                  keyCode: event.keyCode,
                  isComposing: event.nativeEvent.isComposing,
                },
                composingRef.current,
              );
              if (action !== "send") {
                // Shift+Enter and IME composition keep the browser's newline.
                return;
              }
              event.preventDefault();
              void send();
            }}
          />
          {media && !locked ? (
            <button
              className={`composer-icon mic${recording ? " active" : ""}`}
              type="button"
              aria-label={t.chat.recordVoice}
              disabled={sending || attachMenu || membersOnly}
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
            className={`send${!draft.trim() || locked || sending || overLimit ? " disabled" : ""}`}
            type="button"
            aria-label={t.chat.send}
            disabled={!draft.trim() || locked || sending || overLimit}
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
      {viewer && viewer.mediaId
        ? (() => {
            const original = downloads[viewer.mediaId];
            if (
              !viewer.retryable ||
              original?.phase !== "failed" ||
              isMediaGone(original.code)
            ) {
              return null;
            }
            return (
              <div className="viewer-notice" role="alert">
                <span>{t.chat.mediaLoadFailed}</span>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => retryDownload(viewer.mediaId)}
                >
                  {t.retry}
                </button>
              </div>
            );
          })()
        : null}
      {messageMenu ? (
        <div
          ref={messageDialogRef}
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.report.messageMenuTitle}
        >
          <div className="sheet report-menu">
            <div className="sheet-head">
              <h2>{t.report.messageMenuTitle}</h2>
              <button
                className="icon-btn"
                type="button"
                aria-label={t.report.close}
                onClick={closeMessageMenu}
              >
                ✕
              </button>
            </div>
            <div className="report-menu-actions">
              <button
                className="secondary"
                type="button"
                disabled={!(messageMenu.text ?? "").trim()}
                onClick={() => void copyMessage(messageMenu)}
              >
                {t.report.copy}
              </button>
              {messageMenu.direction === "in" ? (
                <button
                  className="secondary"
                  type="button"
                  onClick={() => {
                    const target: ReportTarget = { messageId: messageMenu.id };
                    const evidence = reportEvidenceAvailable(messageMenu);
                    reportReturnRef.current = messageReturnRef.current;
                    setMessageMenu(null);
                    setCopyError("");
                    setReportAllowEvidence(evidence);
                    setReportTarget(target);
                  }}
                >
                  {t.report.report}
                </button>
              ) : null}
              <button
                className="ghost"
                type="button"
                onClick={closeMessageMenu}
              >
                {t.report.cancel}
              </button>
            </div>
            {copyError ? (
              <p className="lock-error" role="alert">
                {copyError}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {headerMenu ? (
        <div
          ref={headerDialogRef}
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.report.headerMenuTitle}
        >
          <div className="sheet report-menu">
            <div className="sheet-head">
              <h2>{t.report.headerMenuTitle}</h2>
              <button
                className="icon-btn"
                type="button"
                aria-label={t.report.close}
                onClick={closeHeaderMenu}
              >
                ✕
              </button>
            </div>
            <div className="report-menu-actions">
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  reportReturnRef.current = headerButtonRef.current;
                  setHeaderMenu(false);
                  setReportTarget({ peer: address });
                }}
              >
                {t.report.report}
              </button>
              <button
                className="ghost"
                type="button"
                onClick={closeHeaderMenu}
              >
                {t.report.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {reportTarget ? (
        <ReportSheet
          core={core}
          t={t}
          locale={locale}
          address={address}
          target={reportTarget}
          allowEvidence={reportAllowEvidence}
          onClose={closeReport}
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
          // Small shots keep their natural width; larger ones stop at the
          // bubble limit set in CSS (68vw / 260px) and crop at 320px height.
          width:
            bubble.width > 0
              ? `min(${bubble.width}px, 68vw, 260px)`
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

/** Fires once when its content first scrolls into view. */
function VisibleMedia({
  onVisible,
  children,
}: {
  onVisible: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const fired = useRef(false);
  const callback = useRef(onVisible);
  callback.current = onVisible;
  useEffect(() => {
    if (fired.current) {
      return;
    }
    const node = ref.current;
    const fire = () => {
      fired.current = true;
      callback.current();
    };
    if (!node || typeof IntersectionObserver === "undefined") {
      fire();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        fire();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref}>{children}</div>;
}

/** Incoming image: download progress, retry, tap to open fullscreen. */
function IncomingImage({
  state,
  t,
  onDownload,
  onRetry,
  onLoadError,
  onOpen,
}: {
  state: MediaDownloadState | undefined;
  t: Strings;
  onDownload: () => void;
  /** Absent for the sender's view-only copy: a failure is final there. */
  onRetry?: () => void;
  /** The shown file is gone (sender draft swept): fetch the server copy. */
  onLoadError?: () => void;
  onOpen: (url: string) => void;
}) {
  if (!state || state.phase === "downloading") {
    const percent =
      state?.phase === "downloading" && state.progress !== null
        ? `${Math.round(state.progress * 100)}%`
        : null;
    const stageLabel =
      state?.phase === "downloading"
        ? state.stage === "downloading"
          ? t.chat.mediaDownloading
          : state.stage === "decrypting"
            ? t.chat.mediaDecrypting
            : state.stage === "writing"
              ? t.chat.mediaWriting
              : null
        : null;
    return (
      <button
        className="msg-media msg-media-pending"
        type="button"
        onClick={onDownload}
        aria-busy="true"
      >
        <span className="msg-media-skeleton" />
        <span className="hint">
          {percent
            ? t.chat.downloadProgress(percent)
            : (stageLabel ?? t.chat.photo)}
        </span>
      </button>
    );
  }
  if (state.phase === "failed") {
    const unavailable = !onRetry || isMediaGone(state.code);
    return (
      <div className="msg-media-failed">
        <span className="hint">
          {unavailable ? t.chat.mediaUnavailable : t.chat.mediaLoadFailed}
        </span>
        {unavailable ? null : (
          <button className="ghost" type="button" onClick={onRetry}>
            {t.retry}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="msg-media">
      <img
        className="media-bubble-image"
        src={state.url}
        alt={t.chat.photo}
        style={{
          aspectRatio:
            state.width && state.height
              ? `${state.width} / ${state.height}`
              : undefined,
          // Same cap as the sender's copy: natural size for small shots,
          // 68vw/260px for large ones, 320px height crop for long portraits.
          width:
            state.width && state.width > 0
              ? `min(${state.width}px, 68vw, 260px)`
              : undefined,
        }}
        onError={() => onLoadError?.()}
        onClick={() => onOpen(state.url)}
      />
    </div>
  );
}

/** Incoming voice: tap downloads; playback starts when the bytes land. */
function IncomingVoice({
  attachment,
  state,
  t,
  onDownload,
  onRetry,
  onLoadError,
}: {
  attachment: MessageAttachment;
  state: MediaDownloadState | undefined;
  t: Strings;
  onDownload: () => void;
  /** Absent for the sender's view-only copy: a failure is final there. */
  onRetry?: () => void;
  /** The shown file is gone (sender draft swept): fetch the server copy. */
  onLoadError?: () => void;
}) {
  const wantPlay = useRef(false);
  const durationMs = attachment.durationMs ?? 0;
  if (!state || state.phase === "downloading") {
    const percent =
      state?.phase === "downloading" && state.progress !== null
        ? `${Math.round(state.progress * 100)}%`
        : null;
    const stageLabel =
      state?.phase === "downloading"
        ? state.stage === "downloading"
          ? t.chat.mediaDownloading
          : state.stage === "decrypting"
            ? t.chat.mediaDecrypting
            : state.stage === "writing"
              ? t.chat.mediaWriting
              : null
        : null;
    return (
      <button
        className="msg-voice"
        type="button"
        onClick={() => {
          wantPlay.current = true;
          onDownload();
        }}
        aria-busy="true"
      >
        <span className="msg-voice-play" aria-hidden="true">
          ▶
        </span>
        <span className="msg-voice-time mono">
          {formatVoiceDuration(durationMs)}
        </span>
        <span className="hint">
          {percent
            ? t.chat.downloadProgress(percent)
            : (stageLabel ?? t.chat.voiceMessage)}
        </span>
      </button>
    );
  }
  if (state.phase === "failed") {
    const unavailable = !onRetry || isMediaGone(state.code);
    return (
      <div className="msg-voice">
        <span className="msg-voice-time mono">
          {formatVoiceDuration(durationMs)}
        </span>
        <span className="hint">
          {unavailable ? t.chat.mediaUnavailable : t.chat.voiceLoadFailed}
        </span>
        {unavailable ? null : (
          <button className="ghost" type="button" onClick={onRetry}>
            {t.retry}
          </button>
        )}
      </div>
    );
  }
  return (
    <VoicePlayer
      url={state.url}
      durationMs={state.durationMs ?? durationMs}
      t={t}
      autoPlay={wantPlay.current}
      onLoadError={onLoadError}
    />
  );
}

/** Plays one local voice file with progress, pause and replay. */
function VoicePlayer({
  url,
  durationMs,
  t,
  autoPlay = false,
  onLoadError,
}: {
  url: string;
  durationMs: number;
  t: Strings;
  autoPlay?: boolean;
  onLoadError?: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const attempted = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [failed, setFailed] = useState(false);
  const total = durationMs > 0 ? durationMs : 1;
  const fraction = Math.min(1, elapsed / total);

  useEffect(() => {
    if (!autoPlay) {
      return;
    }
    const audio = audioRef.current;
    if (!audio) {
      return;
    }
    attempted.current = true;
    void audio.play().catch(() => setFailed(true));
  }, [autoPlay]);

  function toggle() {
    const audio = audioRef.current;
    if (!audio) {
      return;
    }
    attempted.current = true;
    setFailed(false);
    if (playing) {
      audio.pause();
      return;
    }
    if (audio.ended || elapsed >= total) {
      audio.currentTime = 0;
      setElapsed(0);
    }
    void audio.play().catch(() => setFailed(true));
  }

  return (
    <div className={`msg-voice${playing ? " playing" : ""}`}>
      <audio
        ref={audioRef}
        src={url}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setElapsed(0);
        }}
        onError={() => {
          setPlaying(false);
          // A bad source also errors on preload; only a real attempt counts.
          if (attempted.current) {
            setFailed(true);
            onLoadError?.();
          }
        }}
        onTimeUpdate={(event) => setElapsed(event.currentTarget.currentTime * 1000)}
      />
      <button
        className="msg-voice-play"
        type="button"
        aria-label={playing ? t.chat.pause : t.chat.play}
        onClick={toggle}
      >
        {playing ? "❚❚" : "▶"}
      </button>
      <span className="msg-voice-bar" aria-hidden="true">
        <span style={{ width: `${Math.round(fraction * 100)}%` }} />
      </span>
      <span className="msg-voice-time mono">
        {playing || elapsed > 0
          ? formatVoiceDuration(elapsed)
          : formatVoiceDuration(durationMs)}
      </span>
      {failed ? (
        <span className="hint">{t.chat.voicePlaybackFailed}</span>
      ) : null}
    </div>
  );
}
