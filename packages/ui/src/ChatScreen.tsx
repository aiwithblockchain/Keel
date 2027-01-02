import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import {
  deliveryStatusToMessageStatus,
  isKnownMessageKind,
  type CommandError,
  type MediaTaskStage,
  type Message,
  type MessageAttachment,
  type MessageStatus,
  type PeerProfileGetResponse,
  type Relation,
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
  applyReceiptOverlay,
  chatNoticeState,
  composerLocked,
  forgetReceiptStatus,
  formatMessageTime,
  isMessageMenuKey,
  mergeMessages,
  mergeOlderMessages,
  messageBodyKind,
  outgoingRequestExpired,
  peerDisplayTitle,
  peerTitle,
  recordReceiptStatus,
  shortAddress,
  type ReceiptOverlay,
} from "./chats.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import { BackIcon, MoreIcon } from "./NavIcons.tsx";
import {
  PENDING_SEND_COMMIT_TIMEOUT_MS,
  sendButtonAction,
  shouldActivateOnClick,
  shouldActivateOnPointerUp,
  startPressGesture,
  type PressGesture,
} from "./clickGuard.ts";
import { ContactPage } from "./ContactPage.tsx";
import { useMembership } from "./CoreProvider.tsx";
import { isEditableElement } from "./keyboardDismiss.ts";
import { copyAddressText } from "./settingsAddress.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import { useMedia } from "./MediaProvider.tsx";
import { useMenuKeyboard } from "./menuKeyboard.ts";
import { newDraftAfterEnqueue, planPickedImages } from "./imagePick.ts";
import {
  PhotoPickerSheet,
  type PhotoPickerSendOutcome,
} from "./PhotoPickerSheet.tsx";
import { supportsLibraryPicker } from "./photoPicker.ts";
import { MessageStatusIcon } from "./MessageStatusIcon.tsx";
import { MessageDetails } from "./MessageDetails.tsx";
import { MediaViewer } from "./MediaViewer.tsx";
import { MessageLinkSheet } from "./MessageLinkSheet.tsx";
import { MessageText } from "./MessageText.tsx";
import {
  createAddressValidationCache,
  type LinkTarget,
} from "./messageLinks.ts";
import { messageExpiry, type MessageExpiryEvent } from "./messageExpiry.ts";
import { MembershipPaywall } from "./MembershipPaywall.tsx";
import { membershipStrings } from "./membershipI18n.ts";
import { canPurchaseMembership } from "./membershipPurchase.ts";
import {
  gateMediaSend,
  membershipEnforced,
  refreshMembership,
} from "./membershipState.ts";
import { historyAfterRefresh, locateOutcome, messageDomId } from "./messageLocate.ts";
import { buildViewerEntries, stepIndex, type ViewerEntry } from "./viewerPaging.ts";
import { VIEWER_CLOSE_OPEN_GUARD_MS } from "./viewerGestures.ts";
import { OutboxBubble, visibleOutboxItems } from "./OutboxBubble.tsx";
import {
  QuoteBlock,
  QuotePhotoIcon,
  ReplyIcon,
  canReply,
  quoteImageTarget,
  quoteSender,
  quoteSummary,
  quoteTargetAvailable,
  resolveQuoteThumb,
} from "./QuoteBlock.tsx";
import {
  blockedFailedAttemptKeys,
  blockedSendNotice,
  blockedSendNoticeText,
  clearBlockedSuppression,
  retryResultText,
} from "./blockedSend.ts";
import { normalizePeerAddress } from "./newChatFlow.ts";
import { mediaFailureCopy, visibleThreadMessages } from "./outbox.ts";
import { placeMessageMenu, readMenuViewport } from "./messageMenu.ts";
import {
  MediaSession,
  downloadAndAck,
  downloadForView,
  formatVoiceDuration,
  isMediaBusyCode,
  isMediaGone,
  isVoiceAtLimit,
  isVoiceCancelGesture,
  mediaBubbleWidth,
  mediaErrorCode,
  viewWithLocalCopy,
  voiceElapsedMs,
  type LocalMediaSeed,
  type MediaDownloadState,
  type MediaFlow,
  type MediaSource,
  type PickedImage,
  type Recording,
} from "./media.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { NOTIFICATION_PROMPT_DISMISSED } from "./permissionCenter.ts";
import {
  reconcileWeakPromptKind,
  weakPromptAllowsRetry,
  type PushPromptController,
  type WeakPromptKind,
} from "./pushPrompt.ts";
import { ReportSheet } from "./ReportSheet.tsx";
import {
  bindAutoDecryptSetting,
  clearPeerOnBlock,
  MessageBodyGate,
  plaintextCache,
  rememberPersistedOutboxBody,
  type RevealedBody,
} from "./delayedDecrypt/index.ts";
import { isBlockedAddress } from "./requestsFlow.ts";
import {
  createOutboxStubAdapter,
  getOutboxQueue,
  isDraftActiveAnywhere,
  pauseOutbox,
  registerAddressDraftClearer,
  registerOutboxDraftSource,
  resumeOutbox,
  subscribeOutboxAccepted,
  subscribeOutboxItems,
  subscribeOutboxMembership,
  withDraftGate,
} from "./sharedQueue.ts";
import type { OutboxItem, RetryResult } from "./sendQueue.ts";
import { submitTextToQueue } from "./sendQueue.ts";
import { networkProbeFor } from "./connection.ts";
import { subscribeNetworkReady } from "./networkPermission.ts";
import type { VaultCoreClient } from "./types.ts";
import { isVoicePlayed, markVoicePlayed } from "./voicePlayed.ts";
import { isSessionInvalidated, useSessionInvalidation } from "./sessionState.ts";
import {
  createVoiceRouteSession,
  type VoiceRouteHintKey,
  type VoiceRouteSession,
  type VoiceRouteSnapshot,
} from "./voiceRouteSession.ts";

/** Newest page size; older history paging is not exposed by the contract yet. */
const MESSAGE_PAGE_SIZE = 50;
/** Coalesces receipts for rows not yet on screen into one list read. */
const RECEIPT_REFRESH_DEBOUNCE_MS = 200;
/** Thumbnail downloads in flight at once; the rest wait in order. */
const MAX_PARALLEL_DOWNLOADS = 2;
/** Hold before a message opens its Copy menu. */
const MESSAGE_LONG_PRESS_MS = 450;
const subscribePlaintextCache = (listener: () => void) =>
  plaintextCache.subscribe(listener);
const getPlaintextCacheVersion = () => plaintextCache.version;
/** Moving further than this cancels the pending long press (scroll/pan). */
const PRESS_MOVE_CANCEL_PX = 10;

/** What the floating message menu is opened for (persisted row or outbox bubble). */
type MessageMenuTarget =
  | { kind: "message"; message: Message }
  | { kind: "outbox"; item: OutboxItem };

/** Layout-viewport position plus the visible viewport written to the menu style. */
interface MessageMenuLayout {
  top: number;
  left: number;
  vw: number;
  vh: number;
}

/** True when the row's first attachment is an image (bubble/quote/viewer rule). */
function isImageMessage(message: Message | null | undefined): boolean {
  return (
    message != null &&
    messageBodyKind(message) === "attachment" &&
    message.attachments?.[0]?.kind === "image"
  );
}

/** True when the menu target is an image message (persisted or optimistic). */
function isImageMenuTarget(
  target: MessageMenuTarget,
  effectiveMessage: Message | null,
): boolean {
  if (target.kind === "outbox") {
    return target.item.kind === "image";
  }
  return isImageMessage(effectiveMessage);
}

/**
 * Stage C menu rows: Reply + Copy + Info on persisted rows; Copy address on
 * inbound; Copy image on image messages (persisted or optimistic outbox).
 */
function messageMenuItemCount(
  target: MessageMenuTarget,
  effectiveMessage: Message | null,
): number {
  if (target.kind !== "message") {
    return 1 + (target.item.kind === "image" ? 1 : 0);
  }
  return (
    (target.message.direction === "in" ? 4 : 3) +
    (isImageMenuTarget(target, effectiveMessage) ? 1 : 0)
  );
}
/** The composer grows to about six lines, then scrolls inside. */
const COMPOSER_MAX_HEIGHT_PX = 132;
/** While text waits to send offline, re-check the relay at this cadence. */
const OFFLINE_DRAFT_PROBE_INTERVAL_MS = 3000;

type AttachPermissionHint = "denied" | "restricted" | null;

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

/** Stand-in adapter for runtimes that mount no MediaProvider. */
const OUTBOX_STUB = createOutboxStubAdapter();

/** `ack` is the recipient's receipt; the sender only materializes a view. */
type DownloadMode = "ack" | "view";

interface RecordingState {
  startedAt: number;
  cancelArmed: boolean;
  elapsedMs: number;
}

interface ActiveVoiceHandle {
  messageId: string;
  /** Stop immediately: pause, rewind and clear the visible progress. */
  stop: () => void;
  /** Interruption: pause in place and keep elapsed progress. */
  pauseKeep: () => void;
}

interface ActiveVoiceOwner extends ActiveVoiceHandle {
  /** Chat that owns this playback; lets expiry fallbacks avoid other pages. */
  address: string;
  session: VoiceRouteSession;
  resetSession: () => void;
}

/** Only one voice message plays at a time across mounted chat pages. */
let activeVoiceOwner: ActiveVoiceOwner | null = null;

function stopActiveVoiceEverywhere(exceptMessageId?: string): boolean {
  const owner = activeVoiceOwner;
  if (!owner || (exceptMessageId && owner.messageId === exceptMessageId)) {
    return false;
  }
  activeVoiceOwner = null;
  owner.stop();
  owner.resetSession();
  return true;
}

interface VoiceUiValue {
  session: VoiceRouteSession;
  snapshot: VoiceRouteSnapshot;
  showHint: (key: VoiceRouteHintKey) => void;
  stopOthers: (messageId: string) => void;
  setActive: (handle: ActiveVoiceHandle) => void;
  clearActive: (messageId: string) => boolean;
}

const VoiceUiContext = createContext<VoiceUiValue | null>(null);

function useVoiceUi(): VoiceUiValue {
  const value = useContext(VoiceUiContext);
  if (!value) {
    throw new Error("VoiceUiContext is missing");
  }
  return value;
}

type VoiceChatKey =
  | VoiceRouteHintKey
  | NonNullable<VoiceRouteSnapshot["externalLineKey"]>
  | VoiceRouteSnapshot["toggleLabelKey"];

/** Session/voiceRouting keys carry the `chat.` namespace; Strings nests
 *  them under `t.chat`. Strip it and fail safely on an unknown key. */
function voiceChatText(t: Strings, key: VoiceChatKey | null | undefined): string {
  if (!key || !key.startsWith("chat.")) {
    return "";
  }
  const field = key.slice("chat.".length) as keyof Strings["chat"];
  const value = t.chat[field];
  return typeof value === "string" ? value : "";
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
  focus,
  onBack,
  onRead,
  onPeerBlocked,
  syncTick,
  vaultInteractive = false,
  pushPrompt = null,
  surfaceActive = true,
  edgeSwipeSourceKey,
  onEdgeSwipeBlockChange,
  ownAddress,
  onOpenConversationByAddress,
  onNewChatWithAddress,
  onOpenMembership,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  address: string;
  /** Seed only; the open-time read replaces it. Absent on deep-link opens. */
  initialRelation?: Relation;
  /** Scroll to one message; `nonce` changes on every external signal. */
  focus?: { messageId: string; nonce: number };
  onBack: () => void;
  /** Fired once per mount after `conversation_mark_read` succeeded. */
  onRead?: () => void;
  /** Fired after the peer was blocked, so the list drops the row at once. */
  onPeerBlocked?: (address: string) => void;
  /** Advances when `sync_pull` found increments; refetch the open thread. */
  syncTick?: number;
  /** vaultUi is unlocked and interactive; false (default) is fail-closed. */
  vaultInteractive?: boolean;
  /** Shared D31 push controls; null disables the inline weak prompt. */
  pushPrompt?: PushPromptController | null;
  /** This chat page is the visible surface; hidden tabs never claim prompts. */
  surfaceActive?: boolean;
  /** Stable identity of this mounted page for edge-swipe blocker reports. */
  edgeSwipeSourceKey?: string;
  /** Reports modal/horizontal-gesture surfaces that must disable edge swipe. */
  onEdgeSwipeBlockChange?: (
    sourceKey: string,
    blocked: boolean,
  ) => void;
  /** Signed-in user's own address; used to detect self address links. */
  ownAddress?: string;
  /** Opens an existing conversation from an address link. */
  onOpenConversationByAddress?: (
    address: string,
    relation?: Relation,
  ) => void;
  /** Routes an address link to New chat with the canonical address prefilled. */
  onNewChatWithAddress?: (address: string) => void;
  /** Opens Settings → Membership after the paywall's navigation CTA. */
  onOpenMembership?: () => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [relation, setRelation] = useState<Relation>(
    initialRelation ?? "requested",
  );
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const [weakPushKind, setWeakPushKind] = useState<WeakPromptKind | null>(null);
  const [weakPushBusy, setWeakPushBusy] = useState(false);
  const [weakPushError, setWeakPushError] = useState("");
  const weakPushRequestedRef = useRef(false);
  const pushPromptRef = useRef(pushPrompt);
  pushPromptRef.current = pushPrompt;
  const surfaceActiveRef = useRef(surfaceActive);
  surfaceActiveRef.current = surfaceActive;
  const onEdgeSwipeBlockChangeRef = useRef(onEdgeSwipeBlockChange);
  onEdgeSwipeBlockChangeRef.current = onEdgeSwipeBlockChange;
  const weakPromptSessionShown = pushPrompt?.weakShownInSession === true;
  const weakPushState = pushPrompt?.push ?? null;
  const weakPushRefreshFailed = pushPrompt?.refreshFailed === true;
  useEffect(() => {
    if (!weakPromptSessionShown) {
      weakPushRequestedRef.current = false;
      setWeakPushKind(null);
      setWeakPushError("");
    }
  }, [weakPromptSessionShown]);
  useEffect(() => {
    if (!surfaceActive) {
      setWeakPushKind(null);
      setWeakPushError("");
    }
  }, [surfaceActive]);
  useEffect(() => {
    if (weakPushState === null || weakPushRefreshFailed) {
      return;
    }
    setWeakPushKind((current) =>
      reconcileWeakPromptKind(current, null, weakPushState),
    );
    setWeakPushError("");
  }, [weakPushRefreshFailed, weakPushState]);
  const [errorCode, setErrorCode] = useState("");
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState("");
  /** Latest retry action failed with the authoritative BLOCKED code. */
  const [blockedTransient, setBlockedTransient] = useState(false);
  // Snapshot of attempts suppressed after a local unblock; U-B passes it to
  // blockedSendNotice. New send/retry actions and conversation switches clear
  // it; draft edits never do.
  const suppressedBlockedKeysRef = useRef<ReadonlySet<string>>(new Set());
  const blockStateSeqRef = useRef(0);
  function clearBlockedAlertSuppression(): void {
    suppressedBlockedKeysRef.current = clearBlockedSuppression();
    setBlockedTransient(false);
  }
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  const retryingRef = useRef(new Set<string>());
  const [outboxRetrying, setOutboxRetrying] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const outboxRetryingRef = useRef(new Set<string>());
  const [hasMore, setHasMore] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState("");

  const platform = usePlatform();
  const membership = useMembership();
  const sessionInvalidation = useSessionInvalidation();
  // The media gates and members-only entry styling must follow entitlement
  // changes while the chat stays mounted.
  useSyncExternalStore(
    membership.subscribe,
    membership.getVersion,
    membership.getVersion,
  );
  const membershipSnapshot = membership.getSnapshot();
  const autoDecryptSetting = useMemo(
    () => bindAutoDecryptSetting(core),
    [core],
  );
  const autoDecryptState = useSyncExternalStore(
    (listener) => autoDecryptSetting.subscribe(listener),
    () => autoDecryptSetting.getState(),
    () => autoDecryptSetting.getState(),
  );
  // A manual reveal (or cache clear) must refresh the details copy state and
  // the effective message map immediately, even while the details page is open.
  const plaintextVersion = useSyncExternalStore(
    subscribePlaintextCache,
    getPlaintextCacheVersion,
    getPlaintextCacheVersion,
  );
  const autoDecryptOn =
    autoDecryptState.loaded &&
    autoDecryptState.enabled &&
    !autoDecryptState.readFailed;
  const autoDecryptLoadedRef = useRef(autoDecryptState.loaded);
  const autoDecryptEffectiveRef = useRef(autoDecryptOn);
  const membershipT = membershipStrings(locale);
  const membershipCanPurchase = canPurchaseMembership(platform, core);
  const mounted = useRef(true);
  const messagesRef = useRef<Message[]>([]);
  const receiptOverlayRef = useRef<ReceiptOverlay>(new Map());
  const receiptRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const addressRef = useRef(address);
  addressRef.current = address;
  const textInFlight = useRef(false);
  const sendGesture = useRef<PressGesture | null>(null);
  const lastSendPointerUp = useRef<number | null>(null);
  const pendingSend = useRef(false);
  const pendingSendTimer = useRef<number | null>(null);
  const pendingCompositionValue = useRef("");
  const committedSendText = useRef<string | null>(null);
  const restoreComposerFocusRef = useRef(false);
  // iOS tap on Send while composing: pointerdown blurs to commit the IME and
  // pointerup refocuses inside the same tap gesture to bring the keyboard back.
  // Touch only: mouse/pointer clicks have no touchend to restore the keyboard.
  const iosSendCommitRef = useRef<{
    marked: string;
    committed: string | null;
  } | null>(null);
  const iosRefocusPending = useRef(false);
  const acked = useRef(new Set<string>());
  // The list and its tab badge keep their own mount-only reads; one
  // notification per mount is enough to make them refetch after this thread
  // clears its unread count.
  const readNotified = useRef(false);
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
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
  const appActive = useRef(platform.getAppState() === "active");
  // Latest lock gate from the shell; false means no core read may land.
  const vaultInteractiveRef = useRef(vaultInteractive);
  vaultInteractiveRef.current = vaultInteractive;
  const lockedRef = useRef(false);
  const previousVaultInteractive = useRef(vaultInteractive);
  const lockEpochRef = useRef(0);
  // Message/media ids tombstoned by `messages-expired` this session: late
  // reads, older pages and in-flight downloads must never bring them back.
  const expiredMessageIdsRef = useRef(new Set<string>());
  const expiredMediaIdsRef = useRef(new Set<string>());

  const media = useMedia();
  const [mediaFlow, setMediaFlow] = useState<MediaFlow>({ phase: "idle" });
  const [attachMenu, setAttachMenu] = useState(false);
  // The multi-select picker is a shell round-trip; the + entry waits for it.
  const [pickingImages, setPickingImages] = useState(false);
  // In-app "Recents" photo picker sheet (shells with library commands).
  const [photoPickerOpen, setPhotoPickerOpen] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState<
    "microphone" | "camera" | null
  >(null);
  const [outboxItems, setOutboxItems] = useState<readonly OutboxItem[]>([]);
  const [viewer, setViewer] = useState<{
    entries: ViewerEntry[];
    index: number;
  } | null>(null);
  // The row a notification/deep link asked for, highlighted after the locate
  // effect scrolls to it.
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  // The click that closes the viewer can be the second half of a double-click
  // and land on a bubble underneath; ignore opens for a moment after closing.
  const viewerClosedAt = useRef(0);
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [recordStarting, setRecordStarting] = useState(false);
  const [paywallOpen, setPaywallOpen] = useState(false);
  // A recorded clip the membership gate refused to send stays as a draft:
  // playable, deletable, and re-gated when the user tries again.
  const [heldVoice, setHeldVoice] = useState<Recording | null>(null);
  const heldVoiceRef = useRef<Recording | null>(null);
  heldVoiceRef.current = heldVoice;
  const [voicePreviewPlaying, setVoicePreviewPlaying] = useState(false);
  const [voicePreviewPending, setVoicePreviewPending] = useState(false);
  const voicePreviewPendingRef = useRef(false);
  const voicePreviewAudio = useRef<HTMLAudioElement | null>(null);
  const [voiceSendPending, setVoiceSendPending] = useState(false);
  const voiceSendPendingRef = useRef(false);
  const [messageMenuTarget, setMessageMenuTarget] =
    useState<MessageMenuTarget | null>(null);
  const [detailsTarget, setDetailsTarget] = useState<{ id: string } | null>(
    null,
  );
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [menuLayout, setMenuLayout] = useState<MessageMenuLayout | null>(null);
  const [headerMenu, setHeaderMenu] = useState(false);
  const [attachPermissions, setAttachPermissions] = useState<{
    camera: AttachPermissionHint;
  }>({ camera: null });
  const [online, setOnline] = useState(false);
  const onlineRef = useRef(false);
  onlineRef.current = online;
  const wsConnectedRef = useRef(false);
  const onlineEpoch = useRef(0);
  // Each probe invocation owns a sequence: a late answer from an older probe
  // (e.g. one started before the OS suspended a socket) must never overwrite
  // a newer probe or a live `ws-status` event.
  const probeSeq = useRef(0);
  // A dead stream alone does not prove the relay is unreachable: the outbox
  // sends over HTTP, so confirm with the shared probe before locking the
  // composer. A successful probe also releases the outbox's network pause.
  // `fresh` marks user-visible intent (typing, foreground, opening the chat):
  // it starts a new request instead of joining a probe that may be stuck.
  const probeReachability = useCallback((fresh = false) => {
    if (!vaultInteractiveRef.current || isSessionInvalidated()) {
      return;
    }
    const seq = (probeSeq.current += 1);
    void networkProbeFor(core)({ fresh })
      .then((reachable) => {
        if (!mounted.current || probeSeq.current !== seq) {
          return;
        }
        if (reachable === true) {
          onlineEpoch.current += 1;
          setOnline(true);
          resumeOutbox("network");
        } else if (!wsConnectedRef.current) {
          onlineEpoch.current += 1;
          setOnline(false);
        }
      })
      .catch(() => undefined);
  }, [core]);
  const [addressToast, setAddressToast] = useState("");
  const [messageToast, setMessageToast] = useState("");
  const [limitToast, setLimitToast] = useState("");
  const [memberToast, setMemberToast] = useState("");
  // Contact page (§5): the peer profile is read on open and refreshed with
  // new messages; the page itself replaces the chat while it is open.
  const [contactOpen, setContactOpen] = useState(false);
  const [peerProfile, setPeerProfile] = useState<PeerProfileGetResponse | null>(
    null,
  );
  const [peerBlocked, setPeerBlocked] = useState<boolean | null>(null);
  const [blockConfirm, setBlockConfirm] = useState(false);
  const [blockBusy, setBlockBusy] = useState(false);
  const [blockError, setBlockError] = useState("");
  const [blockToast, setBlockToast] = useState("");
  const [reportTarget, setReportTarget] = useState<{
    peer: string;
  } | null>(null);
  const [linkTarget, setLinkTarget] = useState<LinkTarget | null>(null);
  const linkTargetRef = useRef<LinkTarget | null>(null);
  const linkReturnRef = useRef<HTMLElement | null>(null);
  const linkDialogRef = useRef<HTMLDivElement | null>(null);
  const addressValidation = useMemo(
    () => createAddressValidationCache(core),
    [core],
  );
  const messageDialogRef = useRef<HTMLDivElement | null>(null);
  const messageMenuListRef = useRef<HTMLDivElement | null>(null);
  const detailsDialogRef = useRef<HTMLDivElement | null>(null);
  const detailsTargetRef = useRef<{ id: string } | null>(null);
  const detailsReturnRef = useRef<HTMLElement | null>(null);
  const headerDialogRef = useRef<HTMLDivElement | null>(null);
  const headerMenuListRef = useRef<HTMLDivElement | null>(null);
  const attachDialogRef = useRef<HTMLDivElement | null>(null);
  const photoPickerDialogRef = useRef<HTMLDivElement | null>(null);
  const photoPickerOpenRef = useRef(false);
  // Lets Escape/back step back inside the picker (preview/albums → grid)
  // before closing the whole sheet.
  const photoPickerBackRef = useRef<(() => boolean) | null>(null);
  const mediaDraftDialogRef = useRef<HTMLDivElement | null>(null);
  const attachMenuListRef = useRef<HTMLDivElement | null>(null);
  const attachButtonRef = useRef<HTMLButtonElement | null>(null);
  const attachClosePointerRef = useRef(false);
  const chooseSourceInFlightRef = useRef(false);
  const recordListenersRef = useRef<(() => void) | null>(null);
  const blockConfirmDialogRef = useRef<HTMLDivElement | null>(null);
  const blockCancelRef = useRef<HTMLButtonElement | null>(null);
  // The confirm dialog reads this through a ref for the system back key.
  const blockConfirmRef = useRef(false);
  const onPeerBlockedRef = useRef(onPeerBlocked);
  onPeerBlockedRef.current = onPeerBlocked;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const blockExitHandledRef = useRef(false);
  const reportBlockedExitRef = useRef(false);
  const reportSubmittingRef = useRef(false);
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
  const refreshSeqRef = useRef(0);
  const sessionRef = useRef<MediaSession | null>(null);
  const mediaFlowRef = useRef<MediaFlow>({ phase: "idle" });
  mediaFlowRef.current = mediaFlow;
  const recordingRef = useRef<RecordingState | null>(null);
  const recordStartingRef = useRef(false);
  const recordStartY = useRef(0);
  const recordLastY = useRef(0);
  const recordPointer = useRef<number | null>(null);
  const recordHeld = useRef(false);
  const recordLimitSent = useRef(false);
  const viewerRef = useRef(viewer);
  const paywallOpenRef = useRef(paywallOpen);
  paywallOpenRef.current = paywallOpen;
  const viewerReturnRef = useRef<HTMLElement | null>(null);
  const viewerReturnPreferTriggerRef = useRef(false);
  const quotePrefetchAttemptedRef = useRef(new Set<string>());
  const attachMenuRef = useRef(attachMenu);
  const messageMenuTargetRef = useRef<MessageMenuTarget | null>(null);
  const headerMenuRef = useRef(headerMenu);
  const contactOpenRef = useRef(contactOpen);
  const reportTargetRef = useRef(reportTarget);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressOrigin = useRef<{ x: number; y: number } | null>(null);
  const openedMenuAt = useRef(0);
  const messageAnchorRef = useRef<HTMLElement | null>(null);
  /** One image copy in flight; repeat taps are ignored (no spinner). */
  const copyImageInFlight = useRef(false);
  const lastMenuViewportRef = useRef<{
    width: number;
    height: number;
  } | null>(null);
  const effectiveMessages = useMemo(
    () => messages.map(effectiveMessageForViewer),
    // effectiveMessageForViewer reads address, autoDecryptOn and the cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, plaintextVersion, autoDecryptOn, address],
  );
  const messageMap = useMemo(
    () => new Map(effectiveMessages.map((m) => [m.id, m])),
    [effectiveMessages],
  );
  const detailsMessage = detailsTarget
    ? messageMap.get(detailsTarget.id) ?? null
    : null;
  const detailsQuoteTarget = detailsMessage?.replyTo
    ? messageMap.get(detailsMessage.replyTo)
    : undefined;
  const detailsQuoteRevealed = quoteTargetRevealed(detailsQuoteTarget);
  const detailsQuoteThumb = resolveQuoteThumb(
    detailsQuoteTarget,
    downloads,
    detailsQuoteTarget ? quoteSeedFor(detailsQuoteTarget) : undefined,
    detailsQuoteRevealed,
  );

  // D36: chat modals/overlays, the MediaViewer and active voice recording
  // disable the native edge gesture. Message details deliberately stays
  // unblocked: the back handler's highest-priority details branch closes
  // details and restores focus first, then the next swipe pops the chat. The
  // remaining overlays close first if a stale popstate races with opening one.
  const edgeSwipeBlocked =
    linkTarget !== null ||
    contactOpen ||
    reportTarget !== null ||
    blockConfirm ||
    messageMenuTarget !== null ||
    headerMenu ||
    attachMenu ||
    photoPickerOpen ||
    viewer !== null ||
    paywallOpen ||
    recording !== null ||
    recordStarting ||
    pickingImages ||
    mediaFlow.phase !== "idle";
  useEffect(() => {
    if (!surfaceActive || edgeSwipeSourceKey === undefined) {
      return;
    }
    onEdgeSwipeBlockChangeRef.current?.(
      edgeSwipeSourceKey,
      edgeSwipeBlocked,
    );
  }, [edgeSwipeBlocked, edgeSwipeSourceKey, surfaceActive]);
  useEffect(() => {
    if (!surfaceActive || edgeSwipeSourceKey === undefined) {
      return undefined;
    }
    return () => {
      onEdgeSwipeBlockChangeRef.current?.(edgeSwipeSourceKey, false);
    };
  }, [edgeSwipeSourceKey, surfaceActive]);

  // Voice routing: one controller per open chat; active playback itself is
  // global (only one message plays at a time across chat layers).
  const [voiceSnapshot, setVoiceSnapshot] = useState<VoiceRouteSnapshot | null>(
    null,
  );
  const [voiceHintKey, setVoiceHintKey] = useState<VoiceRouteHintKey | null>(
    null,
  );
  const [playedVoiceIds, setPlayedVoiceIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const voiceSessionRef = useRef<VoiceRouteSession | null>(null);
  const voiceHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showVoiceHintRef = useRef<(key: VoiceRouteHintKey) => void>(() => {});
  showVoiceHintRef.current = (key) => {
    if (voiceHintTimer.current !== null) {
      clearTimeout(voiceHintTimer.current);
    }
    setVoiceHintKey(key);
    voiceHintTimer.current = setTimeout(() => {
      voiceHintTimer.current = null;
      setVoiceHintKey(null);
    }, 2000);
  };
  const stopActiveVoiceRef = useRef<() => void>(() => {});
  const voiceDisposedRef = useRef(false);
  function buildVoiceSession(): VoiceRouteSession {
    return createVoiceRouteSession(platform, {
      onStateChange: (snapshot) => {
        if (mounted.current) {
          setVoiceSnapshot(snapshot);
        }
      },
      onHint: (key) => showVoiceHintRef.current(key),
      onPauseRequested: () => {
        const owner = activeVoiceOwner;
        if (owner && owner.session === voiceSessionRef.current) {
          owner.pauseKeep();
        }
      },
      onSuspended: () => stopActiveVoiceRef.current(),
    });
  }
  const [voiceSession, setVoiceSession] = useState<VoiceRouteSession>(() =>
    buildVoiceSession(),
  );
  voiceSessionRef.current = voiceSession;
  const voiceSnap = voiceSnapshot ?? voiceSession.getSnapshot();

  function stopActiveVoice() {
    const owner = activeVoiceOwner;
    const ownedHere = owner?.session === voiceSessionRef.current;
    const stopped = stopActiveVoiceEverywhere();
    if (!stopped || !ownedHere) {
      voiceSessionRef.current?.switchMessage();
    }
    setVoiceHintKey(null);
  }
  stopActiveVoiceRef.current = stopActiveVoice;

  function stopOtherVoices(messageId: string) {
    stopActiveVoiceEverywhere(messageId);
  }

  function registerActiveVoice(handle: ActiveVoiceHandle) {
    const session = voiceSessionRef.current;
    if (!session) {
      return;
    }
    activeVoiceOwner = {
      ...handle,
      address: addressRef.current,
      session,
      resetSession: () => session.switchMessage(),
    };
  }

  function clearActiveVoice(messageId: string): boolean {
    if (activeVoiceOwner && activeVoiceOwner.messageId === messageId) {
      activeVoiceOwner = null;
      return true;
    }
    return false;
  }

  function markVoicePlayedFor(messageId: string) {
    markVoicePlayed(messageId);
    setPlayedVoiceIds((current) => {
      if (current.has(messageId)) {
        return current;
      }
      const next = new Set(current);
      next.add(messageId);
      return next;
    });
  }

  // The queue exists from the first render: Send/enqueue paths must never
  // fall back to an optional call that silently drops a message. Without a
  // media provider the attachment entries are hidden; the stub's counting
  // throw marks any accidental media call.
  const outboxAdapter = media ?? OUTBOX_STUB.adapter;
  const outboxQueue = getOutboxQueue({
    media: outboxAdapter,
    // Real reachability: open the gate first (it is closed after lock), then
    // ask the kernel; a failed probe keeps the bubble and its Retry. A retry
    // always probes fresh: a cached result cannot prove the link recovered or
    // reset the business connection pool.
    probeNetwork: () => networkProbeFor(core)({ fresh: true }),
    sendText: (input) =>
      core.messageSend({
        to: input.to,
        clientId: input.clientId,
        kind: "text",
        text: input.text,
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      }),
    retryStored: (rowId) => core.messageRetry({ id: rowId }),
    loadMessages: async (to) =>
      (await core.messageList({ address: to, limit: MESSAGE_PAGE_SIZE }))
        .messages,
  });

  // The queue's own idle cleanup must see every mounted page's draft, not just
  // the page that created the singleton. Registration is per page and removed
  // on unmount; `withDraftGate` consults the same registry.
  useEffect(() => {
    return registerOutboxDraftSource(
      () =>
        mediaFlowRef.current.phase === "picking" ||
        mediaFlowRef.current.phase === "preview" ||
        recordingRef.current !== null ||
        heldVoiceRef.current !== null,
    );
  }, []);

  // Local chat deletion from the list clears this page's in-memory drafts
  // even when the page is mounted behind an inactive tab overlay. The
  // revision/empty snapshot lets the shared cleanup clear only the draft that
  // existed when deletion began.
  const draftClearKeyRef = useRef("");
  const draftClearRevisionRef = useRef(0);
  const draftClearNonEmptyRef = useRef(false);
  useEffect(() => {
    const flowImage =
      mediaFlow.phase === "preview" ||
      mediaFlow.phase === "sending" ||
      mediaFlow.phase === "failed"
        ? mediaFlow.image?.path ?? ""
        : "";
    const key = [
      draft,
      heldVoice?.path ?? "",
      recording ? "recording" : "",
      recordStarting ? "starting" : "",
      pickingImages ? "picking" : "",
      mediaFlow.phase,
      flowImage,
      detailsTarget?.id ?? "",
      replyTargetId ?? "",
    ].join("\u0000");
    if (key !== draftClearKeyRef.current) {
      draftClearKeyRef.current = key;
      draftClearRevisionRef.current += 1;
    }
    draftClearNonEmptyRef.current =
      draft.trim().length > 0 ||
      heldVoice !== null ||
      recording !== null ||
      recordStarting ||
      pickingImages ||
      mediaFlow.phase !== "idle" ||
      replyTargetId !== null ||
      detailsTarget !== null;
  }, [
    draft,
    heldVoice,
    mediaFlow,
    pickingImages,
    recordStarting,
    recording,
    detailsTarget,
    replyTargetId,
  ]);

  useEffect(() => {
    return registerAddressDraftClearer(address, () => {
      const session = sessionRef.current;
      const wasRecording =
        recordingRef.current !== null || recordStartingRef.current;
      recordingRef.current = null;
      recordStartingRef.current = false;
      recordPointer.current = null;
      recordHeld.current = false;
      heldVoiceRef.current = null;
      voiceSendPendingRef.current = false;
      setRecording(null);
      setRecordStarting(false);
      setPickingImages(false);
      setAttachMenu(false);
      setPhotoPickerOpen(false);
      setVoiceSendPending(false);
      setDraft("");
      setSendError("");
      setHeldVoice(null);
      stopVoicePreview();
      setMediaFlow({ phase: "idle" });
      setMessageMenuTarget(null);
      setMenuLayout(null);
      setCopyError("");
      setDetailsTarget(null);
      detailsTargetRef.current = null;
      detailsReturnRef.current = null;
      messageAnchorRef.current = null;
      setReplyTargetId(null);
      if (wasRecording) {
        void session?.cancelRecording();
      }
      void session?.cancel();
    }, () => ({
      revision: draftClearRevisionRef.current,
      nonEmpty: draftClearNonEmptyRef.current,
    }));
  }, [address]);

  // A held voice draft may still be playing when the chat unmounts.
  useEffect(
    () => () => {
      const audio = voicePreviewAudio.current;
      if (audio) {
        audio.onplaying = null;
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
      }
      voicePreviewAudio.current = null;
      voicePreviewPendingRef.current = false;
    },
    [],
  );

  // Escape, initial focus and Tab trapping for the chat dialogs.
  useDialogFocus(
    messageMenuTarget !== null,
    messageDialogRef,
    closeMessageMenu,
    '[role="menuitem"]:not([disabled])',
    { deferInitialFocus: true, focusOptions: { preventScroll: true } },
  );
  useDialogFocus(
    detailsTarget !== null && viewer === null,
    detailsDialogRef,
    closeDetails,
    undefined,
    { deferInitialFocus: true },
  );
  useDialogFocus(
    headerMenu,
    headerDialogRef,
    closeHeaderMenu,
    '[role="menuitem"]:not([disabled])',
  );
  useDialogFocus(
    attachMenu,
    attachDialogRef,
    closeAttachMenu,
    '[role="menuitem"]:not([disabled])',
  );
  useDialogFocus(
    photoPickerOpen,
    photoPickerDialogRef,
    () => {
      if (photoPickerBackRef.current?.()) {
        return;
      }
      setPhotoPickerOpen(false);
    },
  );
  useDialogFocus(
    mediaFlow.phase === "preview",
    mediaDraftDialogRef,
    () => {
      void sessionRef.current?.cancel();
    },
  );
  useDialogFocus(blockConfirm, blockConfirmDialogRef, closeBlockConfirm);
  useDialogFocus(
    linkTarget !== null,
    linkDialogRef,
    closeLinkSheet,
    ".message-link-cancel",
  );
  useMenuKeyboard(
    messageMenuTarget !== null,
    messageMenuListRef,
    closeMessageMenu,
    { deferAutoFocus: true, focusOptions: { preventScroll: true } },
  );
  useMenuKeyboard(headerMenu, headerMenuListRef);
  useMenuKeyboard(attachMenu, attachMenuListRef, closeAttachMenu);

  useEffect(() => {
    quotePrefetchAttemptedRef.current.clear();
  }, [address]);

  useEffect(() => {
    viewerRef.current = viewer;
  }, [viewer]);

  useEffect(() => {
    attachMenuRef.current = attachMenu;
  }, [attachMenu]);

  useEffect(() => {
    messageMenuTargetRef.current = messageMenuTarget;
  }, [messageMenuTarget]);

  useEffect(() => {
    detailsTargetRef.current = detailsTarget;
  }, [detailsTarget]);

  useEffect(() => {
    photoPickerOpenRef.current = photoPickerOpen;
  }, [photoPickerOpen]);

  useEffect(() => {
    headerMenuRef.current = headerMenu;
  }, [headerMenu]);

  useEffect(() => {
    contactOpenRef.current = contactOpen;
  }, [contactOpen]);

  useEffect(() => {
    blockConfirmRef.current = blockConfirm;
  }, [blockConfirm]);

  // Enter on the initially focused button must cancel, not block; the shared
  // focus hook lands on the first focusable, so move to Cancel afterwards.
  useEffect(() => {
    if (blockConfirm) {
      blockCancelRef.current?.focus();
    }
  }, [blockConfirm]);

  useEffect(() => {
    reportTargetRef.current = reportTarget;
  }, [reportTarget]);

  useEffect(() => {
    linkTargetRef.current = linkTarget;
  }, [linkTarget]);

  // A 403 membership_required (queue or session) refreshes the entitlement
  // and opens the explanatory paywall on every platform. The ref keeps
  // subscriptions and the session constructor stable.
  const handleMembershipRequired = useCallback(() => {
    void refreshMembership(membership, core);
    setAttachMenu(false);
    setPhotoPickerOpen(false);
    setPaywallOpen(true);
  }, [core, membership]);
  const membershipRequiredRef = useRef(handleMembershipRequired);
  membershipRequiredRef.current = handleMembershipRequired;

  // Queue events fan out by address: this page only sees its own bucket, and
  // unmounting removes just its listeners. Accepted events always refresh
  // through the ref so the callback never captures a stale loadInitial.
  useEffect(() => {
    setOutboxItems(outboxQueue.itemsFor(address));
    clearBlockedAlertSuppression();
    setSendError("");
    const stops = [
      subscribeOutboxItems(address, (items) => {
        if (mounted.current) {
          setOutboxItems(items);
        }
      }),
      subscribeOutboxAccepted(address, () => {
        setRelation((current) => (current === "none" ? "requested" : current));
        refreshMessagesRef.current();
        requestWeakPush();
      }),
      subscribeOutboxMembership(address, () => {
        membershipRequiredRef.current();
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [address, outboxQueue]);

  // Live connection: the kernel event is authoritative, and the snapshot
  // seeds the pause state for a page mounted while the stream is already
  // down. Pausing never cancels an in-flight send; resuming only hands out
  // new work and a probe still decides whether the relay answers.
  useEffect(() => {
    const epoch = onlineEpoch.current;
    void core
      .sessionStatus()
      .then((status) => {
        if (!mounted.current || onlineEpoch.current !== epoch) {
          return;
        }
        if (status.connection) {
          const connected = status.connection.state === "connected";
          wsConnectedRef.current = connected;
          onlineEpoch.current += 1;
          probeSeq.current += 1;
          if (mounted.current) {
            setOnline(connected);
          }
          if (connected) {
            resumeOutbox("network");
          } else {
            pauseOutbox("network");
            probeReachability(true);
          }
        } else if (status.loggedIn && !status.connectionError) {
          // Older shell snapshots omit the live state; ws-status stays authoritative.
          wsConnectedRef.current = true;
          onlineEpoch.current += 1;
          probeSeq.current += 1;
          if (mounted.current) {
            setOnline(true);
          }
        }
      })
      .catch(() => undefined);
    const stops = [
      core.subscribeUiEvent("ws-status", (payload) => {
        const connected = payload.state === "connected";
        wsConnectedRef.current = connected;
        onlineEpoch.current += 1;
        probeSeq.current += 1;
        if (connected) {
          if (mounted.current) {
            setOnline(true);
          }
          resumeOutbox("network");
          return;
        }
        pauseOutbox("network");
        probeReachability(true);
      }),
      subscribeNetworkReady(() => {
        if (!mounted.current) {
          return;
        }
        onlineEpoch.current += 1;
        probeSeq.current += 1;
        setOnline(true);
        resumeOutbox("network");
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [core, probeReachability]);

  useEffect(() => {
    recordingRef.current = recording;
  }, [recording]);

  // One session per adapter. Its cleanupTemp is gated by the queue: a whole-
  // root wipe while an outbox item still needs its source file would break
  // that upload forever. The queue keeps the bare adapter, so its own idle
  // cleanup is not gated. Unmounting closes the microphone at once and defers
  // dispose (and the gated cleanup) until the queue is globally idle.
  useEffect(() => {
    if (!media) {
      sessionRef.current = null;
      setMediaFlow({ phase: "idle" });
      return;
    }
    const sessionAdapter = withDraftGate(
      media,
      () =>
        outboxQueue.allItems().length > 0 || isDraftActiveAnywhere(),
    );
    const session = new MediaSession(sessionAdapter, {
      onChange: (flow) => {
        if (mounted.current) {
          setMediaFlow(flow);
        }
      },
      onPermissionDenied: (kind) => {
        if (mounted.current) {
          setPermissionDenied(kind);
          if (kind === "camera") {
            setAttachPermissions({ camera: "denied" });
          }
        }
      },
      onRecordingBusy: (code) => {
        if (mounted.current) {
          // Contention is a wait-and-retry, not a broken recorder.
          setSendError(
            isMediaBusyCode(code) ? t.media.busy : t.chat.recordBusy,
          );
        }
      },
      onError: (code) => {
        if (mounted.current) {
          setSendError(
            isMediaBusyCode(code)
              ? t.media.busy
              : mediaFailureCopy(code, t.chat.attachFailed, t.chat),
          );
        }
      },
      onMembershipRequired: () => {
        membershipRequiredRef.current();
      },
    });
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      if (recordingRef.current) {
        recordingRef.current = null;
        void sessionAdapter.recordCancel();
      }
      // A terminal session end unmounts the tabs while drafts must be kept;
      // dispose then only cancels the in-flight task and stops the recorder.
      const preserveDrafts = isSessionInvalidated();
      outboxQueue.whenAllIdle(() =>
        void session.dispose({
          preserveDrafts: preserveDrafts || isSessionInvalidated(),
        }),
      );
    };
  }, [media, outboxQueue, t]);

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
        void finishVoice(false, true);
      }
    }, 100);
    return () => window.clearInterval(timer);
    // `finishVoice` reads the live state through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording?.startedAt]);

  async function startVoice() {
    if (!online) {
      return;
    }
    // The gate runs before the microphone opens; a refused press surfaces the
    // paywall and never asks for a recording.
    if (!(await mediaGateAllows())) {
      return;
    }
    if (!onlineRef.current) {
      return;
    }
    if (!mounted.current || !recordHeld.current) {
      // The page unmounted, or the finger lifted, while the gate resolved.
      return;
    }
    // Recording takes over the audio session: stop any voice message first.
    stopActiveVoice();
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
    if (!recordHeld.current || !onlineRef.current) {
      // The finger lifted or the link dropped while the prompt was still up.
      await session.cancelRecording();
      return;
    }
    const state: RecordingState = {
      startedAt: Date.now(),
      cancelArmed:
        recordPointer.current !== null &&
        isVoiceCancelGesture(recordLastY.current - recordStartY.current),
      elapsedMs: 0,
    };
    recordingRef.current = state;
    setRecording(state);
  }

  /** Full pre-gate; a refusal opens the explanatory paywall on any platform. */
  async function mediaGateAllows(): Promise<boolean> {
    const decision = await gateMediaSend({
      store: membership,
      core,
      platform: platform.kind,
    });
    if (decision === "block") {
      setAttachMenu(false);
      setPaywallOpen(true);
      setPhotoPickerOpen(false);
      return false;
    }
    return true;
  }

  async function finishVoice(cancel: boolean, atLimit = false) {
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
    const clip = await session.stopRecordingForQueue();
    if (!clip) {
      return;
    }
    // Offline mid-recording: cancel the clip instead of creating a queue
    // item or a held-voice draft that would carry the membership wording.
    if (!onlineRef.current) {
      await session.releaseVoiceDraft();
      setSendError(t.chat.voiceSendFailed);
      return;
    }
    if (!(await mediaGateAllows())) {
      // Ruling: a local refusal keeps the clip as a playable draft instead of
      // discarding it; `sendHeldVoice` re-runs the gate after an upgrade.
      setHeldVoice(clip);
      return;
    }
    if (!onlineRef.current) {
      await session.releaseVoiceDraft();
      setSendError(t.chat.voiceSendFailed);
      return;
    }
    clearBlockedAlertSuppression();
    setSendError("");
    const item = outboxQueue.enqueueVoice({
      to: addressRef.current,
      path: clip.path,
      mime: clip.mime,
      durationMs: clip.durationMs,
      sizeBytes: clip.sizeBytes,
      ...(replyTargetId ? { replyTo: replyTargetId } : {}),
    });
    if (item.state === "failed") {
      outboxQueue.discard(item.id);
      setSendError(t.chat.voiceSendFailed);
      return;
    }
    if (atLimit) {
      setLimitToast(t.chat.recordingLimitReached);
    }
    setReplyTargetId(null);
    stickToBottom.current = true;
    outboxQueue.resumeProbe();
  }

  function cancelRecordingByButton() {
    detachRecordListeners();
    recordPointer.current = null;
    recordHeld.current = false;
    void finishVoice(true);
  }

  function stopVoicePreview() {
    voicePreviewPendingRef.current = false;
    setVoicePreviewPending(false);
    setVoicePreviewPlaying(false);
    const audio = voicePreviewAudio.current;
    voicePreviewAudio.current = null;
    if (audio) {
      audio.onplaying = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.currentTime = 0;
    }
  }

  function toggleVoicePreview() {
    if (!heldVoice || !media) {
      return;
    }
    if (voiceSendPendingRef.current || voicePreviewPendingRef.current) {
      return;
    }
    if (voicePreviewPlaying) {
      stopVoicePreview();
      return;
    }
    const audio = voicePreviewAudio.current ?? new Audio();
    voicePreviewAudio.current = audio;
    voicePreviewPendingRef.current = true;
    setVoicePreviewPending(true);
    setVoicePreviewPlaying(true);
    const confirmPlaying = () => {
      if (voicePreviewAudio.current !== audio) {
        return;
      }
      voicePreviewPendingRef.current = false;
      setVoicePreviewPending(false);
      setVoicePreviewPlaying(true);
    };
    const failPreview = () => {
      if (voicePreviewAudio.current !== audio) {
        return;
      }
      stopVoicePreview();
      setSendError(t.chat.voicePlaybackFailed);
    };
    audio.onplaying = confirmPlaying;
    audio.onended = () => {
      if (voicePreviewAudio.current !== audio) {
        return;
      }
      stopVoicePreview();
    };
    audio.onerror = failPreview;
    audio.src = media.displayUrl(heldVoice.path);
    audio.currentTime = 0;
    try {
      void audio.play().then(confirmPlaying, failPreview);
    } catch {
      failPreview();
    }
  }

  async function discardHeldVoice() {
    if (voiceSendPendingRef.current) {
      return;
    }
    stopVoicePreview();
    setHeldVoice(null);
    await sessionRef.current?.releaseVoiceDraft();
  }

  async function sendHeldVoice() {
    if (!online) {
      return;
    }
    if (voiceSendPendingRef.current) {
      return;
    }
    if (!heldVoice) {
      return;
    }
    voiceSendPendingRef.current = true;
    setVoiceSendPending(true);
    const clip = heldVoice;
    try {
      if (!(await mediaGateAllows())) {
        return;
      }
      if (heldVoiceRef.current !== clip || !onlineRef.current) {
        return;
      }
      stopVoicePreview();
      setHeldVoice(null);
      clearBlockedAlertSuppression();
      setSendError("");
      const item = outboxQueue.enqueueVoice({
        to: addressRef.current,
        path: clip.path,
        mime: clip.mime,
        durationMs: clip.durationMs,
        sizeBytes: clip.sizeBytes,
        ...(replyTargetId ? { replyTo: replyTargetId } : {}),
      });
      if (item.state === "failed") {
        outboxQueue.discard(item.id);
        setSendError(t.chat.voiceSendFailed);
        return;
      }
      setReplyTargetId(null);
      stickToBottom.current = true;
      outboxQueue.resumeProbe();
    } finally {
      voiceSendPendingRef.current = false;
      if (mounted.current) {
        setVoiceSendPending(false);
      }
    }
  }

  async function sendImageDraft() {
    if (!online) {
      return;
    }
    const session = sessionRef.current;
    if (!session) {
      return;
    }
    // Gate first: a refused send keeps the picker preview as the draft (and
    // the caption in the composer); after an upgrade the same preview sends.
    if (!(await mediaGateAllows())) {
      return;
    }
    if (!onlineRef.current) {
      return;
    }
    const image = session.takeImageDraft();
    if (!image) {
      return;
    }
    // The composer text is this image's caption; it only leaves the composer
    // once the image reached the queue.
    const caption = draft;
    clearBlockedAlertSuppression();
    setSendError("");
    const item = outboxQueue.enqueueImage({
      to: addressRef.current,
      path: image.path,
      previewPath: image.previewPath,
      ...(image.filename ? { filename: image.filename } : {}),
      mime: image.mime,
      width: image.width,
      height: image.height,
      // PickedImage carries no byte size; the converted file supplies it
      // before upload.
      sizeBytes: 0,
      ...(caption ? { text: caption } : {}),
      ...(replyTargetId ? { replyTo: replyTargetId } : {}),
    });
    if (item.state === "failed") {
      outboxQueue.discard(item.id);
      setSendError(t.chat.attachFailed);
      return;
    }
    setReplyTargetId(null);
    if (caption) {
      setDraft("");
    }
    stickToBottom.current = true;
    outboxQueue.resumeProbe();
  }

  /**
   * Queues picked images in selection order; the composer caption rides on
   * the first one. Shared by the system picker fallback and the in-app picker.
   */
  function enqueuePickedImages(
    images: PickedImage[],
    caption: string,
    original: boolean,
  ): { firstFailed: boolean; dropped: number } {
    let firstFailed = false;
    let firstSucceeded = false;
    let dropped = 0;
    const replyTo = replyTargetId ?? undefined;
    clearBlockedAlertSuppression();
    setSendError("");
    images.forEach((image, index) => {
      const item = outboxQueue.enqueueImage({
        to: addressRef.current,
        path: image.path,
        previewPath: image.previewPath,
        ...(image.filename ? { filename: image.filename } : {}),
        mime: image.mime,
        width: image.width,
        height: image.height,
        sizeBytes: 0,
        ...(original ? { original: true } : {}),
        ...(index === 0 && caption ? { text: caption } : {}),
        ...(index === 0 && replyTo ? { replyTo } : {}),
      });
      if (item.state === "failed") {
        outboxQueue.discard(item.id);
        dropped += 1;
        if (index === 0) {
          firstFailed = true;
        }
      } else if (index === 0) {
        firstSucceeded = true;
      }
    });
    if (firstSucceeded) {
      setReplyTargetId(null);
    }
    setDraft(newDraftAfterEnqueue(!firstFailed, caption));
    stickToBottom.current = true;
    outboxQueue.resumeProbe();
    return { firstFailed, dropped };
  }

  /** In-app picker Send: imports the selected ids and queues them directly. */
  async function sendPickedFromLibrary(
    ids: string[],
    original: boolean,
  ): Promise<PhotoPickerSendOutcome> {
    if (!onlineRef.current) {
      return { close: false, error: t.chat.attachFailed };
    }
    // Send-time gate, same as the system picker path; a refusal opens the
    // paywall and closes the sheet.
    if (!(await mediaGateAllows())) {
      return { close: true };
    }
    if (!onlineRef.current || !mounted.current) {
      return { close: false, error: t.chat.attachFailed };
    }
    const importLibrary = media?.libraryImport;
    if (!importLibrary) {
      return { close: false, error: t.chat.attachFailed };
    }
    let result;
    try {
      result = await importLibrary.call(media, ids);
    } catch {
      return { close: false, error: t.chat.attachFailed };
    }
    if (!mounted.current) {
      return { close: true };
    }
    if (!onlineRef.current) {
      return { close: false, error: t.chat.attachFailed };
    }
    if (result.picks.length === 0) {
      return {
        close: false,
        error:
          result.failed > 0 ? t.media.pick.allFailed : t.chat.attachFailed,
      };
    }
    const caption = draft;
    const { firstFailed, dropped } = enqueuePickedImages(
      result.picks,
      caption,
      original,
    );
    if (firstFailed || dropped > 0) {
      setSendError(t.chat.attachFailed);
    } else if (result.failed > 0) {
      setSendError(
        t.media.pick.partial(result.picks.length + result.failed, result.failed),
      );
    }
    return { close: true };
  }

  async function chooseSource(source: MediaSource) {
    if (!online) {
      return;
    }
    setAttachMenu(false);
    // The membership gate can await a network refresh for up to the pre-gate
    // window; a second tap during that wait must not start a second picker
    // (iOS stacks the sheets and the first one's delegate gets dropped).
    if (chooseSourceInFlightRef.current) {
      return;
    }
    chooseSourceInFlightRef.current = true;
    setPermissionDenied(null);
    setPickingImages(true);
    try {
      // The gate runs before any system picker: a refused tap opens iOS's
      // paywall or Android's notice and never opens one. Desktop/web allow.
      if (!(await mediaGateAllows())) {
        return;
      }
      if (!onlineRef.current) {
        return;
      }
      if (!mounted.current) {
        return;
      }
      const session = sessionRef.current;
      if (!session) {
        return;
      }
      // A new attach starts clean: the latest non-blocked error replaces any old
      // one, and a successful send re-derives the blocked alert afterwards.
      setSendError("");
      if (source === "library" && supportsLibraryPicker(media)) {
        // Shells with library commands open the in-app "Recents" picker.
        setPhotoPickerOpen(true);
        return;
      }
      const pickImages = media?.pickImages;
      if (source === "camera" || typeof pickImages !== "function") {
        // Old shells and the camera keep the single-image flow.
        void session.pick(source);
        return;
      }
      try {
        const result = await pickImages.call(media, "library");
        if (!mounted.current) {
          return;
        }
        if (!onlineRef.current) {
          return;
        }
        const plan = planPickedImages(result);
        if (plan.kind === "cancelled") {
          return;
        }
        if (plan.kind === "all-failed") {
          setSendError(t.media.pick.allFailed);
          return;
        }
        if (plan.kind === "preview") {
          // One image reuses this pick's result: no second picker call.
          if (plan.failed > 0) {
            setSendError(t.media.pick.partial(plan.total, plan.failed));
          }
          await session.adoptImage(plan.image);
          return;
        }
        // Two or more bypass the preview and enter the queue in tap order. The
        // entry gate already ran before the picker; this one is the send-time
        // fallback required before any upload.
        if (!(await mediaGateAllows())) {
          return;
        }
        if (!onlineRef.current) {
          return;
        }
        const caption = draft;
        const { firstFailed, dropped } = enqueuePickedImages(
          plan.images,
          caption,
          false,
        );
        if (firstFailed || dropped > 0) {
          setSendError(t.chat.attachFailed);
        } else if (plan.failed > 0) {
          setSendError(t.media.pick.partial(plan.total, plan.failed));
        }
      } catch {
        // A command error is not a cancel: say the selection failed.
        setSendError(t.chat.attachFailed);
      }
    } finally {
      chooseSourceInFlightRef.current = false;
      if (mounted.current) {
        setPickingImages(false);
      }
    }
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
      expiredMediaIdsRef.current.has(mediaId) ||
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
    if (!media || expiredMediaIdsRef.current.has(mediaId)) {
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
      if (!mounted.current || expiredMediaIdsRef.current.has(mediaId)) {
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
        if (!mounted.current || expiredMediaIdsRef.current.has(mediaId)) {
          return;
        }
        setDownloads((current) => ({
          ...current,
          [mediaId]: {
            phase: "ready",
            path: result.path,
            url: media.displayUrl(result.path),
            mime: result.mime,
            durationMs: result.durationMs,
            width: result.width,
            height: result.height,
          },
        }));
      })
      .catch((failure) => {
        if (expiredMediaIdsRef.current.has(mediaId)) {
          return;
        }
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
        let next = downloadQueue.current.shift();
        while (next && expiredMediaIdsRef.current.has(next)) {
          next = downloadQueue.current.shift();
        }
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

  function readMessageMenuLayout(
    anchor: HTMLElement | null,
    target: MessageMenuTarget,
  ): MessageMenuLayout | null {
    if (typeof window === "undefined") {
      return null;
    }
    const reading = readMenuViewport(window, lastMenuViewportRef.current);
    if (reading.width > 0 && reading.height > 0) {
      lastMenuViewportRef.current = {
        width: reading.width,
        height: reading.height,
      };
    }
    if (!reading.ready) {
      return null;
    }
    const rect =
      anchor instanceof HTMLElement && anchor.isConnected
        ? anchor.getBoundingClientRect()
        : null;
    const position = placeMessageMenu(
      rect
        ? {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }
        : null,
      {
        width: reading.width,
        height: reading.height,
        top: reading.top,
        left: reading.left,
      },
      {
        itemCount: messageMenuItemCount(
          target,
          effectiveMessageForMenuTarget(target),
        ),
      },
    );
    return {
      top: position.top,
      left: position.left,
      vw: reading.width,
      vh: reading.height,
    };
  }

  function openMessageMenuTarget(
    target: MessageMenuTarget,
    trigger?: HTMLElement | null,
  ) {
    cancelPress();
    openedMenuAt.current = Date.now();
    const active = document.activeElement;
    const anchor =
      trigger instanceof HTMLElement
        ? trigger
        : active instanceof HTMLElement
          ? active
          : null;
    messageReturnRef.current = anchor;
    messageAnchorRef.current = anchor;
    // Drop an active editor first so the IME closes before focus moves into a
    // menuitem (the shell treats a real keyboard without an editable focus as
    // stale). Focus itself lands on the first usable item on the next frame.
    if (active instanceof HTMLElement && isEditableElement(active)) {
      active.blur();
    }
    setCopyError("");
    setMessageMenuTarget(target);
    setMenuLayout(readMessageMenuLayout(anchor, target));
  }

  function openMessageMenu(message: Message, trigger?: HTMLElement | null) {
    openMessageMenuTarget({ kind: "message", message }, trigger);
  }

  function openOutboxMenu(item: OutboxItem, trigger?: HTMLElement | null) {
    openMessageMenuTarget({ kind: "outbox", item }, trigger);
  }

  function closeMessageMenu(opts?: { restoreFocus?: boolean }) {
    const restoreFocus = opts?.restoreFocus !== false;
    setMessageMenuTarget(null);
    setMenuLayout(null);
    setCopyError("");
    messageAnchorRef.current = null;
    if (restoreFocus) {
      messageReturnRef.current?.focus({ preventScroll: true });
    }
  }

  function openLinkSheet(target: LinkTarget, trigger?: HTMLElement | null) {
    // A click right after the long-press menu opened must not open a link.
    if (pressSuppressed()) {
      return;
    }
    cancelPress();
    const active = document.activeElement;
    linkReturnRef.current =
      trigger ?? (active instanceof HTMLElement ? active : null);
    setLinkTarget(target);
  }

  function closeLinkSheet() {
    setLinkTarget(null);
    const returnTo = linkReturnRef.current;
    linkReturnRef.current = null;
    if (returnTo instanceof HTMLElement && returnTo.isConnected) {
      returnTo.focus();
    }
  }

  function openMessageDetails(message: Message) {
    detailsReturnRef.current = messageAnchorRef.current;
    closeMessageMenu({ restoreFocus: false });
    detailsTargetRef.current = { id: message.id };
    setDetailsTarget({ id: message.id });
  }

  function closeDetails(opts?: { restoreFocus?: boolean }) {
    detailsTargetRef.current = null;
    setDetailsTarget(null);
    setCopyError("");
    const returnTo = detailsReturnRef.current;
    detailsReturnRef.current = null;
    if (
      opts?.restoreFocus !== false &&
      returnTo instanceof HTMLElement &&
      returnTo.isConnected
    ) {
      returnTo.focus({ preventScroll: true });
    }
  }

  function startReplyFromMenu(message: Message) {
    if (!canReply(message)) {
      return;
    }
    setReplyTargetId(message.id);
    closeMessageMenu();
    draftRef.current?.focus();
  }

  function startReplyFromDetails(message: Message) {
    if (!canReply(message)) {
      return;
    }
    closeDetails();
    setReplyTargetId(message.id);
    draftRef.current?.focus();
  }

  async function copyDetailsMessage(message: Message) {
    const text = messageCopyText(effectiveMessageForViewer(message));
    if (!text.trim()) {
      return;
    }
    try {
      const clipboard =
        typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        throw new Error("no clipboard");
      }
      await clipboard.writeText(text);
      setCopyError("");
      setMessageToast(t.report.messageCopied);
    } catch {
      setCopyError(t.report.copyFailed);
    }
  }

  // Whether this peer is already blocked decides which menu action shows and
  // which blocked-send copy to use. The offline local_blocks fact comes first
  // (including protected items); network calibration only refines it, and a
  // failed local read keeps the existing state instead of clearing it.
  // The header menu re-reads this on every open, so a report that also blocked
  // the peer cannot leave the menu showing a stale action.
  const refreshBlockState = useCallback((): Promise<void> => {
    if (typeof core.blockList !== "function") {
      return Promise.resolve();
    }
    if (!vaultInteractiveRef.current) {
      return Promise.resolve();
    }
    const lockEpoch = lockEpochRef.current;
    const seq = (blockStateSeqRef.current += 1);
    const canonicalPeer = normalizePeerAddress(address);
    const peerIsBlocked = (blocks: readonly { address: string }[]): boolean =>
      blocks.some(
        (row) => normalizePeerAddress(row.address) === canonicalPeer,
      );
    return core
      .blockList({ localOnly: true })
      .then(
        (list) => {
          if (
            !mounted.current ||
            !vaultInteractiveRef.current ||
            lockEpochRef.current !== lockEpoch ||
            blockStateSeqRef.current !== seq
          ) {
            return;
          }
          setPeerBlocked(peerIsBlocked(list.blocks));
          return core
            .blockList()
            .then((calibrated) => {
              if (
                !mounted.current ||
                !vaultInteractiveRef.current ||
                lockEpochRef.current !== lockEpoch ||
                blockStateSeqRef.current !== seq
              ) {
                return;
              }
              setPeerBlocked(peerIsBlocked(calibrated.blocks));
            })
            .catch(() => undefined);
        },
        () => {
          // Local fact unavailable: keep existing state (unknown falls back to
          // the generic blocked sentence and never blocks sending).
        },
      )
      .catch(() => undefined);
  }, [core, address]);

  useEffect(() => {
    void refreshBlockState();
  }, [refreshBlockState, vaultInteractive]);

  // The peer's nickname/avatar/note only change with a new message; re-read on
  // mount, on message-received and on returning to the app (§6: the UI never
  // infers, it renders the stored values).
  const refreshPeerProfile = useCallback((): Promise<void> => {
    if (!vaultInteractiveRef.current) {
      return Promise.resolve();
    }
    const lockEpoch = lockEpochRef.current;
    return core
      .peerProfileGet({ peer: address })
      .then((next) => {
        if (
          !mounted.current ||
          !vaultInteractiveRef.current ||
          lockEpochRef.current !== lockEpoch
        ) {
          return;
        }
        setPeerProfile(next);
      })
      .catch(() => undefined);
  }, [core, address]);

  useEffect(() => {
    void refreshPeerProfile();
  }, [refreshPeerProfile, vaultInteractive]);

  useEffect(() => {
    if (!blockToast) {
      return;
    }
    const timer = setTimeout(() => setBlockToast(""), 4500);
    return () => clearTimeout(timer);
  }, [blockToast]);

  useEffect(() => {
    if (!addressToast) {
      return;
    }
    const timer = setTimeout(() => setAddressToast(""), 2400);
    return () => clearTimeout(timer);
  }, [addressToast]);

  useEffect(() => {
    if (!messageToast) {
      return;
    }
    const timer = setTimeout(() => setMessageToast(""), 2400);
    return () => clearTimeout(timer);
  }, [messageToast]);

  useEffect(() => {
    if (!memberToast) {
      return;
    }
    const timer = setTimeout(() => setMemberToast(""), 2400);
    return () => clearTimeout(timer);
  }, [memberToast]);

  useEffect(() => {
    if (!limitToast) {
      return;
    }
    const timer = setTimeout(() => setLimitToast(""), 2400);
    return () => clearTimeout(timer);
  }, [limitToast]);

  // Read-only OS permission state for the Attach sheet subtitles. Reading
  // never shows a system prompt; the picker still performs the real request.
  useEffect(() => {
    if (!attachMenu) {
      return;
    }
    let active = true;
    void platform
      .getPermission("camera")
      .then((state) => {
        const camera: AttachPermissionHint =
          state.status === "denied" || state.status === "restricted"
            ? state.status
            : null;
        if (active && mounted.current) {
          setAttachPermissions({ camera });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [attachMenu, platform]);

  function detachRecordListeners() {
    recordListenersRef.current?.();
    recordListenersRef.current = null;
  }

  useEffect(() => {
    return () => {
      recordListenersRef.current?.();
      recordListenersRef.current = null;
    };
  }, []);

  function openBlockConfirm() {
    setHeaderMenu(false);
    setBlockError("");
    setBlockConfirm(true);
  }

  function openPeerContact() {
    // Re-read before opening so the page reflects the last message's profile
    // snapshot.
    void refreshPeerProfile();
    setHeaderMenu(false);
    setContactOpen(true);
  }

  async function copyPeerAddress(): Promise<void> {
    const outcome = await copyAddressText(address);
    setAddressToast(
      outcome === "copied" ? t.profile.addressCopied : t.profile.copyFailed,
    );
    closeHeaderMenu();
  }

  async function showMemberGate(): Promise<void> {
    if (platform.kind === "ios" || platform.kind === "android") {
      if (!(await mediaGateAllows())) {
        return;
      }
    }
    setMemberToast(t.chat.membersOnlyShort);
  }

  function permissionHint(
    state: AttachPermissionHint,
    fallback: string,
  ): string {
    if (state === "denied") {
      return `${t.settings.permissionDenied} — ${t.settings.permissionOpenSettings}`;
    }
    if (state === "restricted") {
      return `${t.settings.permissionRestricted} — ${t.settings.permissionOpenSettings}`;
    }
    return fallback;
  }

  function closeBlockConfirm() {
    setBlockConfirm(false);
    setBlockError("");
    headerButtonRef.current?.focus();
  }

  function settlePeerBlocked(exitAfterReport: boolean): void {
    blockStateSeqRef.current += 1;
    setRelation("blocked");
    setPeerBlocked(true);
    if (exitAfterReport) {
      reportBlockedExitRef.current = true;
    }
    if (blockExitHandledRef.current) {
      return;
    }
    blockExitHandledRef.current = true;
    // The row leaves the list now, not after the next sync: the list drops
    // it optimistically, refreshes, and a plain block returns at once.
    onPeerBlockedRef.current?.(address);
    if (!exitAfterReport) {
      onBackRef.current();
    }
  }

  async function blockPeer(): Promise<void> {
    if (blockBusy || typeof core.blockAdd !== "function") {
      return;
    }
    setBlockBusy(true);
    setBlockError("");
    try {
      await core.blockAdd({ address });
      clearPeerOnBlock(address);
      setBlockConfirm(false);
      settlePeerBlocked(false);
    } catch {
      setBlockError(t.blocked.blockFailed);
    } finally {
      setBlockBusy(false);
    }
  }

  async function refreshAfterUnblock(): Promise<void> {
    const lockEpoch = lockEpochRef.current;
    const seq = (blockStateSeqRef.current += 1);
    const [list, blocks] = await Promise.all([
      core.conversationList().catch(() => null),
      typeof core.blockList === "function"
        ? core.blockList({ localOnly: true }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (
      !mounted.current ||
      !vaultInteractiveRef.current ||
      lockEpochRef.current !== lockEpoch ||
      blockStateSeqRef.current !== seq
    ) {
      return;
    }
    const canonicalPeer = normalizePeerAddress(address);
    if (
      blocks &&
      blocks.blocks.some(
        (row) => normalizePeerAddress(row.address) === canonicalPeer,
      )
    ) {
      setPeerBlocked(true);
      return;
    }
    const row = list?.conversations.find(
      (conversation) =>
        normalizePeerAddress(conversation.address) === canonicalPeer,
    );
    if (row) {
      setRelation(row.relation);
    } else {
      setRelation((current) => (current === "blocked" ? "none" : current));
    }
    if (blocks) {
      setPeerBlocked(false);
    }
  }

  async function unblockPeer(): Promise<void> {
    if (blockBusy || typeof core.blockRemove !== "function") {
      return;
    }
    setBlockBusy(true);
    setBlockError("");
    try {
      await core.blockRemove({ address });
      if (!mounted.current) {
        return;
      }
      blockStateSeqRef.current += 1;
      blockExitHandledRef.current = false;
      // Snapshot only after DELETE resolves: an action-time clear during the
      // await must not be overwritten, and these old blocked-failed attempts
      // stay short-only instead of re-deriving the alert after local unblock.
      suppressedBlockedKeysRef.current = blockedFailedAttemptKeys({
        messages: messagesRef.current,
        outboxItems: outboxQueue.itemsFor(addressRef.current),
      });
      setBlockedTransient(false);
      setPeerBlocked(false);
      setRelation((current) => (current === "blocked" ? "none" : current));
      // Unblocking takes effect immediately; DELETE success is the only path
      // that clears the local block and shows the success toast.
      setBlockToast(t.blocked.unblocked);
      closeHeaderMenu();
      // Restore the effective relation and full two-way history explicitly
      // rather than waiting only for a relation-updated event.
      void refreshMessages();
      void refreshAfterUnblock();
    } catch {
      // A failed/protected cleanup keeps the block and the retryable error.
      setBlockError(t.blocked.actionFailed);
    } finally {
      setBlockBusy(false);
    }
  }

  function closeHeaderMenu() {
    setHeaderMenu(false);
    headerButtonRef.current?.focus();
  }

  function closeAttachMenu() {
    setAttachMenu(false);
    // A touch close must not hand focus to the trigger: iOS WKWebView can
    // swallow the next tap on a button focused while the sheet was closing.
    if (!attachClosePointerRef.current) {
      attachButtonRef.current?.focus();
    }
    attachClosePointerRef.current = false;
  }

  /** Empty input deletes the local note row; the response is authoritative. */
  async function saveContactNote(note: string): Promise<void> {
    const response = await core.contactNoteSet({
      peer: address,
      note: note === "" ? null : note,
    });
    if (mounted.current) {
      setPeerProfile((current) =>
        current ? { ...current, note: response.note } : current,
      );
    }
  }

  function handleReportBlocked(peer: string): void {
    if (peer.toLowerCase() !== address.toLowerCase()) {
      return;
    }
    settlePeerBlocked(true);
  }

  function closeReport() {
    if (reportSubmittingRef.current) {
      return;
    }
    const shouldExit = reportBlockedExitRef.current;
    reportBlockedExitRef.current = false;
    setReportTarget(null);
    reportSubmittingRef.current = false;
    const returnTo = reportReturnRef.current;
    reportReturnRef.current = null;
    if (shouldExit) {
      onBackRef.current();
      return;
    }
    if (returnTo instanceof HTMLElement && returnTo.isConnected) {
      returnTo.focus();
      return;
    }
    headerButtonRef.current?.focus();
  }

  /** Restores focus to the thumbnail (or its row) after the viewer closes. */
  function restoreViewerFocus(
    entryKey: string | undefined,
    options: { removed?: boolean; preferTrigger?: boolean } = {},
  ) {
    const preferTrigger =
      options.preferTrigger ?? viewerReturnPreferTriggerRef.current;
    viewerReturnPreferTriggerRef.current = false;
    const row = entryKey
      ? document.getElementById(messageDomId(entryKey))
      : null;
    const rowThumbnail =
      row?.querySelector<HTMLElement>(".media-bubble-image") ?? null;
    const trigger = viewerReturnRef.current;
    const candidates = preferTrigger
      ? [trigger, rowThumbnail]
      : [rowThumbnail, trigger];
    requestAnimationFrame(() => {
      for (const candidate of candidates) {
        if (candidate?.isConnected) {
          candidate.focus();
          return;
        }
      }
      const triggerDisconnected =
        preferTrigger && (trigger === null || !trigger.isConnected);
      if (!options.removed && !triggerDisconnected) {
        return;
      }
      // The expiry removed the trigger row before the frame ran. Move focus to
      // a stable chat control only if nothing else took it meanwhile.
      const active = document.activeElement;
      if (active && active !== document.body) {
        return;
      }
      const input = draftRef.current;
      const fallback =
        input && input.isConnected && !input.disabled
          ? input
          : headerButtonRef.current;
      if (fallback?.isConnected) {
        fallback.focus();
      }
    });
  }

  function startLongPress(
    event: ReactPointerEvent<HTMLDivElement>,
    onLongPress: (trigger: HTMLElement) => void,
  ) {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    cancelPress();
    pressOrigin.current = { x: event.clientX, y: event.clientY };
    const trigger = event.currentTarget;
    pressTimer.current = setTimeout(() => {
      pressTimer.current = null;
      onLongPress(trigger);
    }, MESSAGE_LONG_PRESS_MS);
  }

  // Long press (touch/pen) or right click opens Copy; moving past the
  // threshold or lifting early cancels, so scrolling never opens the menu.
  function startMessagePress(
    message: Message,
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    startLongPress(event, (trigger) => openMessageMenu(message, trigger));
  }

  function startOutboxPress(
    item: OutboxItem,
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    startLongPress(event, (trigger) => openOutboxMenu(item, trigger));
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

  /** Current copy text: revealed text lives in the cache when auto-decrypt is off. */
  function messageCopyText(message: Message): string {
    if (autoDecryptOn) {
      return message.text ?? "";
    }
    const cached = plaintextCache.peek(
      addressRef.current,
      message.id,
      message.clientId,
    );
    return cached?.text ?? message.text ?? "";
  }

  /** Merge a revealed cache body into the row for viewer/media consumers. */
  function effectiveMessageForViewer(message: Message): Message {
    if (autoDecryptOn) {
      return message;
    }
    const body = plaintextCache.peek(
      addressRef.current,
      message.id,
      message.clientId,
    );
    if (!body) {
      return message;
    }
    return {
      ...message,
      kind: body.kind,
      ...(body.text !== undefined ? { text: body.text } : {}),
      ...(body.attachments !== undefined
        ? { attachments: body.attachments }
        : {}),
      ...(body.replyTo !== undefined ? { replyTo: body.replyTo } : {}),
    };
  }

  function quoteTargetRevealed(target: Message | undefined): boolean {
    if (!target) {
      return false;
    }
    if (autoDecryptOn) {
      return true;
    }
    return (
      plaintextCache.peek(addressRef.current, target.id, target.clientId) !==
      undefined
    );
  }

  function quoteSeedFor(message: Message): LocalMediaSeed | undefined {
    return staleSeeds.has(message.id)
      ? undefined
      : localMedia.current.get(message.id);
  }

  /** Revealed body of the row a menu targets; null for optimistic outbox items. */
  function effectiveMessageForMenuTarget(
    target: MessageMenuTarget,
  ): Message | null {
    return target.kind === "message"
      ? effectiveMessageForViewer(target.message)
      : null;
  }

  /**
   * The ready local image the Copy image row hands to the shell, or null when
   * the target is not an image or its bubble image is not ready. Mirrors the
   * bubble's own readiness (`viewWithLocalCopy` over the preview id and the
   * sender seed, or the outbox preview file) and never starts a download.
   */
  function messageMenuImageTarget(
    target: MessageMenuTarget,
    effectiveMessage: Message | null,
  ): { path: string; mime: string } | null {
    if (target.kind === "outbox") {
      if (target.item.kind !== "image") {
        return null;
      }
      const previewPath = target.item.previewPath;
      const path = previewPath ?? target.item.source?.path;
      const mime = previewPath ? "image/jpeg" : target.item.source?.mime;
      return path && mime ? { path, mime } : null;
    }
    if (!isImageMessage(effectiveMessage)) {
      return null;
    }
    const attachment = effectiveMessage?.attachments?.[0];
    if (!attachment) {
      return null;
    }
    const previewId = attachment.previewMediaId ?? attachment.mediaId;
    const seed = staleSeeds.has(target.message.id)
      ? undefined
      : localMedia.current.get(target.message.id);
    const state = viewWithLocalCopy(downloads[previewId], seed);
    if (state?.phase !== "ready" || !state.path || !state.mime) {
      return null;
    }
    return { path: state.path, mime: state.mime };
  }

  /**
   * Copy image from the long-press menu: hands the ready local file to the
   * shell clipboard command. Success closes the menu with a status toast;
   * failure keeps the menu open with the inline alert so retry stays possible.
   * One copy in flight ignores repeat taps; nothing is logged or downloaded.
   */
  async function copyImageFromMenu() {
    if (copyImageInFlight.current) {
      return;
    }
    const target = messageMenuTarget;
    if (!target) {
      return;
    }
    const source = messageMenuImageTarget(
      target,
      effectiveMessageForMenuTarget(target),
    );
    const adapter = media;
    const writeImage = adapter?.writeImageToClipboard;
    if (!source || typeof writeImage !== "function") {
      setCopyError(t.report.imageCopyFailed);
      return;
    }
    copyImageInFlight.current = true;
    try {
      const copied = await writeImage.call(adapter, source.path, source.mime);
      if (copied === true) {
        closeMessageMenu();
        setMessageToast(t.report.imageCopied);
      } else {
        setCopyError(t.report.imageCopyFailed);
      }
    } catch {
      setCopyError(t.report.imageCopyFailed);
    } finally {
      copyImageInFlight.current = false;
    }
  }

  function focusRevealedRow(messageId: string) {
    requestAnimationFrame(() => {
      const row = document.getElementById(messageDomId(messageId));
      const bubble = row?.querySelector<HTMLElement>(".msg");
      const target = bubble ?? row;
      target?.focus();
    });
  }

  async function copyOutboxMessage(item: OutboxItem) {
    const text = item.text ?? "";
    if (!text.trim()) {
      closeMessageMenu();
      return;
    }
    try {
      const clipboard =
        typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        throw new Error("no clipboard");
      }
      await clipboard.writeText(text);
      closeMessageMenu();
      setMessageToast(t.report.messageCopied);
    } catch {
      setCopyError(t.report.copyFailed);
    }
  }

  // Copy address from the message menu: failure keeps the menu open with an
  // inline alert instead of stacking an address toast under it.
  async function copyAddressInMenu() {
    const outcome = await copyAddressText(address);
    if (outcome === "copied") {
      closeMessageMenu();
      setAddressToast(t.profile.addressCopied);
    } else {
      setCopyError(t.profile.copyFailed);
    }
  }

  async function copyMessage(message: Message) {
    const text = messageCopyText(message);
    // The menu can outlive its cache entry (LRU/clear); never write an empty
    // string or report a copy that produced nothing.
    if (!text.trim()) {
      closeMessageMenu();
      return;
    }
    try {
      const clipboard =
        typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        throw new Error("no clipboard");
      }
      await clipboard.writeText(text);
      closeMessageMenu();
      setMessageToast(t.report.messageCopied);
    } catch {
      setCopyError(t.report.copyFailed);
    }
  }

  /** A URL the bubble could show now: ready original, else ready preview/seed. */
  function viewerEntryUrl(
    message: { id: string },
    attachment: { mediaId: string; previewMediaId?: string },
  ) {
    const original = downloads[attachment.mediaId];
    if (original?.phase === "ready") {
      return original.url;
    }
    const previewId = attachment.previewMediaId ?? attachment.mediaId;
    const seed = staleSeeds.has(message.id)
      ? undefined
      : localMedia.current.get(message.id);
    const preview = viewWithLocalCopy(downloads[previewId], seed);
    return preview?.phase === "ready" ? preview.url : null;
  }

  /**
   * The one entry point for opening the viewer. A click leaked by a closing
   * viewer must not reopen an image underneath, whichever bubble it hits.
   */
  function openViewerEntries(
    entries: ViewerEntry[],
    index: number,
    options: {
      trigger?: HTMLElement | null;
      preferTriggerReturn?: boolean;
    } = {},
  ): boolean {
    if (Date.now() - viewerClosedAt.current < VIEWER_CLOSE_OPEN_GUARD_MS) {
      return false;
    }
    const active = document.activeElement;
    viewerReturnRef.current =
      options.trigger ?? (active instanceof HTMLElement ? active : null);
    viewerReturnPreferTriggerRef.current = options.preferTriggerReturn === true;
    setViewer({ entries, index: index < 0 ? 0 : index });
    return true;
  }

  function prefetchQuoteThumb(
    target: Message | undefined,
    revealed: boolean,
  ) {
    if (!media || phase !== "ready" || !target) {
      return;
    }
    const attachment = quoteImageTarget(target, revealed);
    if (!attachment) {
      return;
    }
    if (quotePrefetchAttemptedRef.current.has(target.id)) {
      return;
    }
    const thumb = resolveQuoteThumb(
      target,
      downloads,
      quoteSeedFor(target),
      revealed,
    );
    if (thumb?.state !== "placeholder") {
      return;
    }
    quotePrefetchAttemptedRef.current.add(target.id);
    startDownload(
      attachment.previewMediaId ?? attachment.mediaId,
      target.direction === "in" ? "ack" : "view",
      true,
    );
  }

  function openQuoteImage(
    target: Message,
    attachment: MessageAttachment,
    previewUrl: string,
    trigger: HTMLElement | null,
  ) {
    if (pressSuppressed()) {
      return;
    }
    const entries = buildViewerEntries(
      messages.map(effectiveMessageForViewer),
      (item, itemAttachment) => {
        const url = viewerEntryUrl(item, itemAttachment);
        if (url !== null) {
          return url;
        }
        return item.id === target.id ? previewUrl : null;
      },
      (item) => item.direction === "in",
    );
    const index = entries.findIndex((entry) => entry.key === target.id);
    if (index < 0) {
      return;
    }
    if (
      !openViewerEntries(entries, index, {
        preferTriggerReturn: true,
        trigger,
      })
    ) {
      return;
    }
    if (downloads[attachment.mediaId]?.phase !== "ready") {
      startDownload(
        attachment.mediaId,
        target.direction === "in" ? "ack" : "view",
      );
    }
  }

  function openQuoteThumb(
    target: Message | undefined,
    trigger: HTMLElement | null,
  ) {
    if (!target) {
      return;
    }
    const revealed = quoteTargetRevealed(target);
    const attachment = quoteImageTarget(target, revealed);
    if (!attachment) {
      return;
    }
    const thumb = resolveQuoteThumb(
      target,
      downloads,
      quoteSeedFor(target),
      revealed,
    );
    if (thumb?.state !== "ready") {
      return;
    }
    openQuoteImage(target, attachment, thumb.url, trigger);
  }

  /** Opens the full-screen viewer, fetching the original when needed. */
  function openImage(
    message: Message,
    attachment: MessageAttachment,
    previewUrl: string,
    mode: DownloadMode,
  ) {
    // A long press opens the menu; the following click must not also open the
    // viewer underneath it.
    if (pressSuppressed()) {
      return;
    }
    // One page per message in render order; the clicked row supplies its own
    // URL even if its download state has not landed in this render yet.
    const entries = buildViewerEntries(
      messages.map(effectiveMessageForViewer),
      (item, itemAttachment) => {
        const url = viewerEntryUrl(item, itemAttachment);
        if (url !== null) {
          return url;
        }
        return item.id === message.id ? previewUrl : null;
      },
      (item) => item.direction === "in",
    );
    const index = entries.findIndex((entry) => entry.key === message.id);
    if (!openViewerEntries(entries, index)) {
      return;
    }
    const downloaded = downloads[attachment.mediaId];
    if (downloaded?.phase !== "ready") {
      startDownload(attachment.mediaId, mode);
    }
  }

  /** One page step; the entry that becomes visible gets its original fetched. */
  function navigateViewer(delta: -1 | 1) {
    const current = viewerRef.current;
    if (!current) {
      return;
    }
    const index = stepIndex(current.index, delta, current.entries.length);
    if (index === current.index) {
      return;
    }
    const entry = current.entries[index];
    if (downloads[entry.mediaId]?.phase !== "ready") {
      startDownload(entry.mediaId, entry.retryable ? "ack" : "view");
    }
    setViewer({ ...current, index });
  }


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

  // Upgrade the visible entry to the original once its download lands.
  useEffect(() => {
    if (!viewer) {
      return;
    }
    const entry = viewer.entries[viewer.index];
    const state = downloads[entry.mediaId];
    if (state?.phase === "ready" && state.url !== entry.url) {
      setViewer({
        ...viewer,
        entries: viewer.entries.map((item, itemIndex) =>
          itemIndex === viewer.index ? { ...item, url: state.url } : item,
        ),
      });
    }
  }, [downloads, viewer]);

  // A chat page always consumes the system back press and returns to the
  // list; falling through to the dispatcher would finish the Activity.
  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        // Overlays close first; the chat only leaves after them.
        if (viewerRef.current) {
          const entry = viewerRef.current.entries[viewerRef.current.index];
          viewerClosedAt.current = Date.now();
          setViewer(null);
          restoreViewerFocus(entry?.key);
          return true;
        }
        if (detailsTargetRef.current) {
          closeDetails();
          return true;
        }
        if (linkTargetRef.current) {
          closeLinkSheet();
          return true;
        }
        if (contactOpenRef.current) {
          setContactOpen(false);
          return true;
        }
        if (reportTargetRef.current) {
          if (!reportSubmittingRef.current) {
            closeReport();
          }
          return true;
        }
        if (blockConfirmRef.current) {
          closeBlockConfirm();
          return true;
        }
        if (messageMenuTargetRef.current) {
          closeMessageMenu();
          return true;
        }
        if (headerMenuRef.current) {
          closeHeaderMenu();
          return true;
        }
        if (mediaFlowRef.current.phase === "preview") {
          void sessionRef.current?.cancel();
          return true;
        }
        if (photoPickerOpenRef.current) {
          if (photoPickerBackRef.current?.()) {
            return true;
          }
          setPhotoPickerOpen(false);
          return true;
        }
        if (attachMenuRef.current) {
          closeAttachMenu();
          return true;
        }
        if (paywallOpenRef.current) {
          setPaywallOpen(false);
          return true;
        }
        onBackRef.current();
        return true;
      }),
    [platform],
  );

  // Anchor the floating menu to the bubble while it stays in the visible
  // viewport: measure the rendered card, follow resizes/rotation/scroll and
  // keep --msg-menu-vw/--msg-menu-vh in step inside the same layout state.
  useLayoutEffect(() => {
    if (!messageMenuTarget) {
      return;
    }
    const dialog = messageDialogRef.current;
    if (!dialog) {
      return;
    }
    let disposed = false;
    let frame: number | null = null;

    const update = () => {
      if (disposed) {
        return;
      }
      const anchor = messageAnchorRef.current;
      if (!(anchor instanceof HTMLElement) || !anchor.isConnected) {
        closeMessageMenu({ restoreFocus: false });
        return;
      }
      if (typeof window === "undefined") {
        return;
      }
      const reading = readMenuViewport(window, lastMenuViewportRef.current);
      if (reading.width > 0 && reading.height > 0) {
        lastMenuViewportRef.current = {
          width: reading.width,
          height: reading.height,
        };
      }
      if (!reading.ready) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const outside =
        rect.bottom <= reading.top ||
        rect.top >= reading.top + reading.height ||
        rect.right <= reading.left ||
        rect.left >= reading.left + reading.width;
      if (outside) {
        closeMessageMenu({ restoreFocus: false });
        return;
      }
      const width = dialog.offsetWidth;
      const height = dialog.offsetHeight;
      const position = placeMessageMenu(
        {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        },
        {
          width: reading.width,
          height: reading.height,
          top: reading.top,
          left: reading.left,
        },
        {
          ...(width > 0 ? { width } : {}),
          ...(height > 0 ? { height } : {}),
          itemCount: messageMenuItemCount(
            messageMenuTarget,
            effectiveMessageForMenuTarget(messageMenuTarget),
          ),
        },
      );
      setMenuLayout({
        top: position.top,
        left: position.left,
        vw: reading.width,
        vh: reading.height,
      });
    };
    const schedule = () => {
      if (disposed || frame !== null) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };

    // First measurement after the menu is in the DOM; measured 0 keeps the
    // estimate from placeMessageMenu.
    update();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedule);
    observer?.observe(dialog);
    const viewport =
      typeof window === "undefined" ? null : window.visualViewport;
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    return () => {
      disposed = true;
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
      observer?.disconnect();
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [messageMenuTarget]);

  // Close the menu when its source row disappears without a scroll/resize:
  // an optimistic outbox item handed over to a persisted row, or a message
  // removed by expiry/local delete.
  useEffect(() => {
    if (!messageMenuTarget) {
      return;
    }
    const exists =
      messageMenuTarget.kind === "message"
        ? messages.some((message) => message.id === messageMenuTarget.message.id)
        : outboxItems.some((item) => item.id === messageMenuTarget.item.id);
    if (!exists) {
      closeMessageMenu({ restoreFocus: false });
    }
  }, [messageMenuTarget, messages, outboxItems]);

  // If the details target expires or is deleted while open, close safely back
  // to the conversation instead of rendering fabricated content.
  useEffect(() => {
    if (!detailsTarget) {
      return;
    }
    if (!detailsMessage) {
      closeDetails();
    }
  }, [detailsTarget, detailsMessage]);

  useEffect(() => {
    mounted.current = true;
    const cancelFocusRestore = (event: Event) => {
      if (
        (event.type === "pointerdown" || event.type === "focusin") &&
        event.target instanceof Element &&
        event.target.closest(".send")
      ) {
        return;
      }
      restoreComposerFocusRef.current = false;
    };
    document.addEventListener("pointerdown", cancelFocusRestore, true);
    document.addEventListener("touchmove", cancelFocusRestore, {
      capture: true,
      passive: true,
    });
    document.addEventListener("wheel", cancelFocusRestore, {
      capture: true,
      passive: true,
    });
    document.addEventListener("focusin", cancelFocusRestore, true);
    // The send button disables as soon as the draft clears, so its own
    // touchend can be lost; restore focus from the document capture phase.
    const restoreIosComposerFocus = () => {
      if (!iosRefocusPending.current) {
        return;
      }
      iosRefocusPending.current = false;
      draftRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("touchend", restoreIosComposerFocus, true);
    document.addEventListener("touchcancel", restoreIosComposerFocus, true);
    // After a composing send blurs the composer the keyboard collapses and
    // moves the button; WebKit then dispatches compatibility mouse events at
    // the lift point, which may hit the body and blur the refocused composer.
    // Cancelling touchstart on the send button suppresses those mouse events.
    const preventSendCompatMouse = (event: TouchEvent) => {
      if (event.target instanceof Element && event.target.closest(".send")) {
        event.preventDefault();
      }
    };
    document.addEventListener("touchstart", preventSendCompatMouse, {
      capture: true,
      passive: false,
    });
    return () => {
      mounted.current = false;
      clearPendingSend();
      if (pressTimer.current !== null) {
        clearTimeout(pressTimer.current);
        pressTimer.current = null;
      }
      if (receiptRefreshTimerRef.current !== null) {
        clearTimeout(receiptRefreshTimerRef.current);
        receiptRefreshTimerRef.current = null;
      }
      receiptOverlayRef.current = new Map();
      detailsTargetRef.current = null;
      detailsReturnRef.current = null;
      document.removeEventListener("pointerdown", cancelFocusRestore, true);
      document.removeEventListener("touchmove", cancelFocusRestore, true);
      document.removeEventListener("wheel", cancelFocusRestore, true);
      document.removeEventListener("focusin", cancelFocusRestore, true);
      document.removeEventListener("touchend", restoreIosComposerFocus, true);
      document.removeEventListener("touchcancel", restoreIosComposerFocus, true);
      document.removeEventListener("touchstart", preventSendCompatMouse, true);
      messageMenuTargetRef.current = null;
      messageAnchorRef.current = null;
      messageReturnRef.current = null;
      setReplyTargetId(null);
      setDetailsTarget(null);
      setMessageMenuTarget(null);
      setCopyError("");
      setSendError("");
    };
  }, []);

  // Voice controller lifecycle: start on mount, stop + release on unmount.
  // StrictMode replays effects on the same instance, so a session disposed by
  // the simulated unmount is replaced with a fresh one before starting.
  useEffect(() => {
    stopActiveVoiceEverywhere();
    let session = voiceSessionRef.current ?? buildVoiceSession();
    if (voiceDisposedRef.current) {
      session = buildVoiceSession();
      voiceDisposedRef.current = false;
      voiceSessionRef.current = session;
      setVoiceSession(session);
    }
    void session.start();
    return () => {
      if (activeVoiceOwner?.session === session) {
        stopActiveVoiceEverywhere();
      }
      session.dispose();
      voiceDisposedRef.current = true;
      if (voiceHintTimer.current !== null) {
        clearTimeout(voiceHintTimer.current);
        voiceHintTimer.current = null;
      }
    };
    // The callbacks close over stable refs and setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Opening the contact page replaces the thread; leave no voice playing.
  useEffect(() => {
    if (contactOpen) {
      stopActiveVoiceRef.current();
    }
  }, [contactOpen]);

  // Hidden tabs switch their platform adapter; stop playback when this chat
  // leaves the foreground tab.
  const initialPlatformRef = useRef(platform);
  useEffect(() => {
    if (platform !== initialPlatformRef.current) {
      stopActiveVoiceRef.current();
    }
  }, [platform]);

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
  }, [messages.length, outboxItems.length, phase]);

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

  /**
   * The only way this screen lands a message list: state, the ref used by
   * retries, and the queue's row matching always move together. The refs keep
   * it stable across renders; the address is read live so a page that stays
   * mounted across a prop change never syncs the old conversation.
   */
  const applyMessages = useCallback(
    (incoming: Message[]) => {
      const next = applyReceiptOverlay(incoming, receiptOverlayRef.current);
      const peer = addressRef.current;
      const pendingItems = outboxQueue.itemsFor(peer);
      if (pendingItems.length > 0) {
        for (const message of next) {
          if (!message.sealed || message.direction !== "out") {
            continue;
          }
          const item = pendingItems.find(
            (candidate) => candidate.clientId === message.clientId,
          );
          if (item) {
            rememberPersistedOutboxBody(plaintextCache, peer, message, item);
          }
        }
      }
      messagesRef.current = next;
      setMessages(next);
      outboxQueue.syncMessages(peer, next);
      outboxQueue.resumeProbe();
    },
    [outboxQueue],
  );

  const refreshMessages = useCallback(
    async (initial = false): Promise<Message[] | null> => {
      if (!vaultInteractiveRef.current) {
        return null;
      }
      const lockEpoch = lockEpochRef.current;
      const refreshSeq = (refreshSeqRef.current += 1);
      const runAddress = address;
      try {
        const page = await core.messageList({
          address: runAddress,
          limit: MESSAGE_PAGE_SIZE,
        });
        if (
          !mounted.current ||
          !vaultInteractiveRef.current ||
          lockEpochRef.current !== lockEpoch
        ) {
          return null;
        }
        if (
          refreshSeq !== refreshSeqRef.current ||
          addressRef.current !== runAddress
        ) {
          return null;
        }
        const expiredIds = expiredMessageIdsRef.current;
        const pageMessages =
          expiredIds.size > 0
            ? page.messages.filter((message) => !expiredIds.has(message.id))
            : page.messages;
        const next = initial
          ? pageMessages
          : mergeMessages(messagesRef.current, pageMessages, {
              hasMore: page.hasMore,
              expiredIds,
            });
        applyMessages(next);
        if (initial || phaseRef.current === "loading") {
          setPhase("ready");
        }
        setErrorCode("");
        // The first page settles whether older history exists, so a locate
        // for a missing id does not spend an extra IPC on an empty read; a
        // later latest-page refresh must not resurrect a finished history.
        const history = historyAfterRefresh({
          initial,
          historyComplete: historyComplete.current,
          hasMore: page.hasMore,
        });
        historyComplete.current = history.historyComplete;
        if (history.applyHasMore !== null) {
          setHasMore(history.applyHasMore);
        }
        // Order matters: persist/display first, then ack, then mark read. A
        // backgrounded chat must not clear unread for messages nobody saw.
        ackInbound(pageMessages);
        if (
          vaultInteractiveRef.current &&
          lockEpochRef.current === lockEpoch &&
          appActive.current &&
          platform.getAppState() === "active" &&
          isDocumentVisible()
        ) {
          void core
            .conversationMarkRead(address)
            .then(() => {
              if (
                !mounted.current ||
                !vaultInteractiveRef.current ||
                lockEpochRef.current !== lockEpoch
              ) {
                return;
              }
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
        if (
          !mounted.current ||
          !vaultInteractiveRef.current ||
          lockEpochRef.current !== lockEpoch
        ) {
          return null;
        }
        if (initial || messagesRef.current.length === 0) {
          setErrorCode((failure as CommandError | null)?.code ?? "INTERNAL");
          setPhase("error");
        }
        return null;
      }
    },
    [address, ackInbound, applyMessages, core, platform],
  );
  // The session effect above runs before this callback during render, so the
  // callbacks reach the latest refresh through this ref.
  refreshMessagesRef.current = () => {
    void refreshMessages();
  };

  const clearReceiptOverlay = useCallback(() => {
    receiptOverlayRef.current = new Map();
    if (receiptRefreshTimerRef.current !== null) {
      clearTimeout(receiptRefreshTimerRef.current);
      receiptRefreshTimerRef.current = null;
    }
    // The floating message menu belongs to the current conversation and
    // unlock session; switching chats or locking drops it with its anchor.
    setMessageMenuTarget(null);
    setMenuLayout(null);
    setCopyError("");
    messageAnchorRef.current = null;
    setDetailsTarget(null);
    detailsReturnRef.current = null;
    messageReturnRef.current = null;
    detailsTargetRef.current = null;
    setReplyTargetId(null);
    setSendError("");
  }, []);

  const scheduleReceiptRefresh = useCallback(() => {
    if (receiptRefreshTimerRef.current !== null) {
      return;
    }
    receiptRefreshTimerRef.current = setTimeout(() => {
      receiptRefreshTimerRef.current = null;
      if (!mounted.current || !vaultInteractiveRef.current) {
        return;
      }
      void refreshMessages();
    }, RECEIPT_REFRESH_DEBOUNCE_MS);
  }, [refreshMessages]);

  const loadInitial = useCallback(async () => {
    // A same-instance unlock recovery starts clean; an earlier failure notice
    // or busy flag from before the lock must not survive into the retry.
    setLoadingEarlier(false);
    setEarlierError("");
    setPhase("loading");
    const list = await refreshMessages(true);
    if (mounted.current && list) {
      setPhase("ready");
    }
  }, [refreshMessages]);

  // Receipts carry no address, so pending entries belong only to the current
  // conversation and unlock session; both clear them.
  useEffect(() => {
    clearReceiptOverlay();
  }, [address, vaultInteractive, clearReceiptOverlay]);

  // Terminal session invalidation drops details/menu state even if this page
  // is still mounted for a frame before the shell swaps screens.
  useEffect(() => {
    if (!sessionInvalidation || !isSessionInvalidated()) {
      return;
    }
    setDetailsTarget(null);
    setMessageMenuTarget(null);
    setMenuLayout(null);
    setCopyError("");
    detailsReturnRef.current = null;
    messageAnchorRef.current = null;
    detailsTargetRef.current = null;
    setReplyTargetId(null);
    setSendError("");
  }, [sessionInvalidation]);

  // A lock freezes every in-flight read; once the shell is interactive again,
  // load once from scratch so the chat catches up and leaves the lock's
  // non-ready phase. The initial true state does not repeat the mount load.
  useEffect(() => {
    const wasInteractive = previousVaultInteractive.current;
    previousVaultInteractive.current = vaultInteractive;
    if (!wasInteractive && vaultInteractive) {
      void loadInitial();
    }
  }, [vaultInteractive, loadInitial]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Auto-decrypt toggles (or a read recovery) invalidate the loaded page:
  // drop every plaintext row/overlay/menu/viewer before refetching so the
  // previous list is never rendered under the new setting. The first
  // resolution of the initial unloaded state rides the mount load.
  useEffect(() => {
    const wasLoaded = autoDecryptLoadedRef.current;
    const previousEffective = autoDecryptEffectiveRef.current;
    autoDecryptLoadedRef.current = autoDecryptState.loaded;
    autoDecryptEffectiveRef.current = autoDecryptOn;
    if (!wasLoaded || previousEffective === autoDecryptOn) {
      return;
    }
    refreshSeqRef.current += 1;
    lockEpochRef.current += 1;
    clearReceiptOverlay();
    applyMessages([]);
    setMessageMenuTarget(null);
    setMenuLayout(null);
    setCopyError("");
    messageAnchorRef.current = null;
    setDetailsTarget(null);
    detailsReturnRef.current = null;
    detailsTargetRef.current = null;
    setReplyTargetId(null);
    setSendError("");
    setFocusedMessageId(null);
    setViewer(null);
    historyComplete.current = false;
    lastMessageId.current = "";
    setHasMore(false);
    setLoadingEarlier(false);
    setEarlierError("");
    void loadInitial();
  }, [
    applyMessages,
    autoDecryptOn,
    autoDecryptState.loaded,
    clearReceiptOverlay,
    loadInitial,
  ]);

  // Older history pages back from the first loaded row's local sequence; the
  // page arrives ascending and is deduped by message id. The locate effect
  // below calls the same read, so its bounds and dedupe match the button.
  async function fetchEarlierPage(beforeSeq: number): Promise<boolean> {
    if (!vaultInteractiveRef.current) {
      return false;
    }
    const lockEpoch = lockEpochRef.current;
    const page = await core.messageList({
      address,
      limit: MESSAGE_PAGE_SIZE,
      beforeSeq,
    });
    if (
      !mounted.current ||
      !vaultInteractiveRef.current ||
      lockEpochRef.current !== lockEpoch
    ) {
      return false;
    }
    const next = mergeOlderMessages(messagesRef.current, page.messages, {
      expiredIds: expiredMessageIdsRef.current,
    });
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
    applyMessages(next);
    historyComplete.current = !page.hasMore;
    setHasMore(page.hasMore);
    return page.hasMore;
  }

  async function loadEarlier() {
    if (loadingEarlier) {
      return;
    }
    const beforeSeq = messagesRef.current[0]?.localSeq;
    if (typeof beforeSeq !== "number") {
      return;
    }
    const lockEpoch = lockEpochRef.current;
    setLoadingEarlier(true);
    setEarlierError("");
    try {
      await fetchEarlierPage(beforeSeq);
    } catch {
      if (
        mounted.current &&
        vaultInteractiveRef.current &&
        lockEpochRef.current === lockEpoch
      ) {
        setEarlierError(t.chat.retryEarlier);
      }
    } finally {
      if (
        mounted.current &&
        vaultInteractiveRef.current &&
        lockEpochRef.current === lockEpoch
      ) {
        setLoadingEarlier(false);
      }
    }
  }

  // A notification/deep-link focus signal: show the newest page first, then
  // walk older history until the row appears (bounded), scroll to it and stop
  // following the bottom once so live messages do not pull the reader back.
  // Leaving the conversation, locking or a new nonce cancels the walk.
  useEffect(() => {
    const target = focus?.messageId;
    if (!target || phase !== "ready") {
      return;
    }
    let cancelled = false;
    const runAddress = address;
    const locateEpoch = lockEpochRef.current;
    const locateStillAllowed = () =>
      !cancelled &&
      mounted.current &&
      addressRef.current === runAddress &&
      vaultInteractiveRef.current &&
      lockEpochRef.current === locateEpoch;
    void (async () => {
      let pages = 0;
      while (locateStillAllowed()) {
        const outcome = locateOutcome(messagesRef.current, target, {
          pages,
          messages: messagesRef.current.length,
          historyComplete: historyComplete.current,
        });
        if (outcome === "found") {
          if (!locateStillAllowed()) {
            return;
          }
          // Only mark; the committed row is in the DOM by the effect below.
          stickToBottom.current = false;
          setFocusedMessageId(target);
          return;
        }
        if (outcome === "exhausted") {
          return;
        }
        const beforeSeq = messagesRef.current[0]?.localSeq;
        if (typeof beforeSeq !== "number") {
          return;
        }
        if (!locateStillAllowed()) {
          return;
        }
        pages += 1;
        try {
          await fetchEarlierPage(beforeSeq);
        } catch {
          return;
        }
        if (!locateStillAllowed()) {
          return;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [focus?.nonce, focus?.messageId, phase, address]);

  // Runs after the row with the target id has been committed: scroll to it,
  // then drop the temporary highlight. Cleanup also cancels the timer on
  // unmount, address change and a newer target.
  useEffect(() => {
    if (!focusedMessageId) {
      return;
    }
    document
      .getElementById(messageDomId(focusedMessageId))
      ?.scrollIntoView({ block: "center" });
    const timer = window.setTimeout(() => {
      setFocusedMessageId(null);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [focusedMessageId]);

  useEffect(() => {
    setFocusedMessageId(null);
  }, [address]);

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
    if (!vaultInteractiveRef.current) {
      return;
    }
    let active = true;
    const lockEpoch = lockEpochRef.current;
    void core
      .conversationList()
      .then((list) => {
        const row = list.conversations.find(
          (conversation) => conversation.address === address,
        );
        if (
          row &&
          active &&
          mounted.current &&
          vaultInteractiveRef.current &&
          lockEpochRef.current === lockEpoch
        ) {
          setRelation(row.relation);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [address, core, vaultInteractive]);

  useEffect(() => {
    return platform.subscribeAppState((state) => {
      if (state === "active") {
        appActive.current = true;
        // Messages that arrived while backgrounded are shown (and marked
        // read) now that the user is back.
        void refreshMessages();
        void refreshPeerProfile();
        if (!onlineRef.current) {
          probeReachability(true);
        }
      } else {
        appActive.current = false;
        // Background/lock immediately stop playback; returning foreground
        // never resumes automatically.
        stopActiveVoiceRef.current();
      }
    });
  }, [platform, refreshMessages, refreshPeerProfile, probeReachability]);

  useEffect(() => {
    const stops = [
      core.subscribeUiEvent("message-received", () => {
        const before = new Set(messagesRef.current.map((message) => message.id));
        const wasReady = phaseRef.current === "ready";
        void refreshMessages().then((next) => {
          if (!next || !wasReady) {
            return;
          }
          if (
            next.some(
              (message) =>
                message.direction === "in" && !before.has(message.id),
            )
          ) {
            requestWeakPush();
          }
        });
        // A new message may carry a fresh nickname/avatar snapshot.
        void refreshPeerProfile();
      }),
      core.subscribeUiEvent("receipt-updated", (payload) => {
        const status: MessageStatus = deliveryStatusToMessageStatus(
          payload.status,
        );
        const previous = receiptOverlayRef.current;
        const overlay = recordReceiptStatus(
          previous,
          payload.messageId,
          status,
        );
        receiptOverlayRef.current = overlay;
        const current = messagesRef.current;
        const next = applyReceiptOverlay(current, overlay);
        if (next !== current) {
          applyMessages(next);
        }
        if (
          overlay !== previous &&
          !next.some((message) => message.id === payload.messageId)
        ) {
          scheduleReceiptRefresh();
        }
      }),
      core.subscribeUiEvent("relation-updated", () => {
        if (!vaultInteractiveRef.current) {
          return;
        }
        const lockEpoch = lockEpochRef.current;
        const seq = (blockStateSeqRef.current += 1);
        const canonicalPeer = normalizePeerAddress(address);
        // Offline local_blocks is the authoritative effective-block fact
        // (including protected items); a failed read keeps existing state.
        const blocks =
          typeof core.blockList === "function"
            ? core.blockList({ localOnly: true }).catch(() => null)
            : Promise.resolve(null);
        void Promise.all([
          core.conversationList().catch(() => null),
          blocks,
        ]).then(([list, blockList]) => {
          if (
            !mounted.current ||
            !vaultInteractiveRef.current ||
            lockEpochRef.current !== lockEpoch ||
            blockStateSeqRef.current !== seq
          ) {
            return;
          }
          // A blocked peer disappears from conversationList, so the local
          // block list is authoritative for the blocked transition.
          if (
            blockList &&
            isBlockedAddress(blockList.blocks, canonicalPeer)
          ) {
            settlePeerBlocked(reportTargetRef.current !== null);
            void refreshMessages();
            return;
          }
          const row = list?.conversations.find(
            (conversation) =>
              normalizePeerAddress(conversation.address) === canonicalPeer,
          );
          if (row) {
            setRelation(row.relation);
            if (blockList) {
              blockExitHandledRef.current = false;
              setPeerBlocked(false);
            }
          }
          void refreshMessages();
        });
      }),
      // Locks normally unmount the tab shell (cleanup stops playback); these
      // keep a still-mounted page silent if a lock event arrives first.
      core.subscribeUiEvent("app-locked", () => {
        stopActiveVoiceRef.current();
        lockEpochRef.current += 1;
        clearReceiptOverlay();
      }),
      core.subscribeUiEvent("soft-locked", () => {
        stopActiveVoiceRef.current();
        lockEpochRef.current += 1;
        clearReceiptOverlay();
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [
    address,
    applyMessages,
    clearReceiptOverlay,
    core,
    refreshMessages,
    refreshPeerProfile,
    scheduleReceiptRefresh,
  ]);

  // `messages-expired` is a local tombstone notice, not a new-message signal:
  // remove bubbles and media at once, drop late reads, and only refetch this
  // thread's list when one of its loaded message ids was named.
  useEffect(() => {
    const snapshot = messageExpiry.getSnapshot();
    for (const id of snapshot.messageIds) {
      expiredMessageIdsRef.current.add(id);
    }
    for (const id of snapshot.mediaIds) {
      expiredMediaIdsRef.current.add(id);
    }

    const onExpired = (event: MessageExpiryEvent) => {
      if (!mounted.current || !vaultInteractiveRef.current) {
        return;
      }
      const eventMessages = new Set(event.messageIds);
      const before = messagesRef.current;
      for (const id of event.messageIds) {
        expiredMessageIdsRef.current.add(id);
      }
      const matched = before.filter((message) => eventMessages.has(message.id));
      const localHit = matched.length > 0;
      for (const message of matched) {
        for (const attachment of effectiveMessageForViewer(message).attachments ??
          []) {
          expiredMediaIdsRef.current.add(attachment.mediaId);
          if (attachment.previewMediaId) {
            expiredMediaIdsRef.current.add(attachment.previewMediaId);
          }
        }
      }
      for (const id of event.mediaIds) {
        expiredMediaIdsRef.current.add(id);
      }
      const expiredMessages = expiredMessageIdsRef.current;
      const expiredMedia = expiredMediaIdsRef.current;

      const remaining = before.filter(
        (message) => !expiredMessages.has(message.id),
      );
      if (remaining.length !== before.length) {
        applyMessages(remaining);
      }
      setFocusedMessageId((current) =>
        current && expiredMessages.has(current) ? null : current,
      );

      const owner = activeVoiceOwner;
      if (
        owner &&
        (expiredMessages.has(owner.messageId) ||
          (owner.address === addressRef.current &&
            !remaining.some((message) => message.id === owner.messageId)))
      ) {
        if (owner.session === voiceSessionRef.current) {
          stopActiveVoice();
        } else {
          stopActiveVoiceEverywhere();
        }
      }

      const viewerCurrent = viewerRef.current;
      if (viewerCurrent) {
        const hit = viewerCurrent.entries.find((entry) => {
          if (expiredMessages.has(entry.key)) {
            return true;
          }
          if (expiredMedia.has(entry.mediaId)) {
            return true;
          }
          const source = before.find((message) => message.id === entry.key);
          return (source?.attachments ?? []).some(
            (attachment) =>
              (attachment.mediaId === entry.mediaId ||
                attachment.previewMediaId === entry.mediaId) &&
              (expiredMedia.has(attachment.mediaId) ||
                (attachment.previewMediaId !== undefined &&
                  expiredMedia.has(attachment.previewMediaId))),
          );
        });
        if (hit) {
          const entry = viewerCurrent.entries[viewerCurrent.index];
          viewerClosedAt.current = Date.now();
          viewerRef.current = null;
          setViewer(null);
          restoreViewerFocus(entry?.key, { removed: true });
        }
      }

      for (const mediaId of expiredMedia) {
        startedDownloads.current.delete(mediaId);
        downloadModes.current.delete(mediaId);
      }
      if (downloadQueue.current.some((id) => expiredMedia.has(id))) {
        downloadQueue.current = downloadQueue.current.filter(
          (id) => !expiredMedia.has(id),
        );
      }
      setDownloads((current) => {
        const keys = Object.keys(current);
        if (!keys.some((id) => expiredMedia.has(id))) {
          return current;
        }
        const next = { ...current };
        for (const id of keys) {
          if (expiredMedia.has(id)) {
            delete next[id];
          }
        }
        return next;
      });
      for (const messageId of expiredMessages) {
        localMedia.current.delete(messageId);
      }
      setStaleSeeds((current) => {
        if (![...current].some((id) => expiredMessages.has(id))) {
          return current;
        }
        const next = new Set(current);
        for (const id of expiredMessages) {
          next.delete(id);
        }
        return next;
      });

      if (localHit) {
        void refreshMessages();
      }
    };
    return messageExpiry.subscribe(onExpired);
  }, [address, applyMessages, refreshMessages]);

  // Fallback after any list change (including refreshes): a voice owner or a
  // viewer page whose message media is no longer present is closed with focus
  // returned, even if the expiry event itself was missed.
  useEffect(() => {
    if (!vaultInteractiveRef.current) {
      return;
    }
    const ids = new Set(messages.map((message) => message.id));
    const owner = activeVoiceOwner;
    if (
      owner &&
      owner.address === addressRef.current &&
      !ids.has(owner.messageId)
    ) {
      if (owner.session === voiceSessionRef.current) {
        stopActiveVoice();
      } else {
        stopActiveVoiceEverywhere();
      }
    }
    const activeViewer = viewerRef.current;
    if (!activeViewer) {
      return;
    }
    const mediaIds = new Set<string>();
    for (const message of messages) {
      for (const attachment of effectiveMessageForViewer(message).attachments ??
        []) {
        mediaIds.add(attachment.mediaId);
        if (attachment.previewMediaId) {
          mediaIds.add(attachment.previewMediaId);
        }
      }
    }
    const expiredMessages = expiredMessageIdsRef.current;
    const expiredMedia = expiredMediaIdsRef.current;
    const stale = activeViewer.entries.some((entry) => {
      if (!ids.has(entry.key) || expiredMessages.has(entry.key)) {
        return true;
      }
      if (expiredMedia.has(entry.mediaId) || !mediaIds.has(entry.mediaId)) {
        return true;
      }
      const source = messages.find((message) => message.id === entry.key);
      return (
        source ? effectiveMessageForViewer(source).attachments ?? [] : []
      ).some(
        (attachment) =>
          (attachment.mediaId === entry.mediaId ||
            attachment.previewMediaId === entry.mediaId) &&
          (expiredMedia.has(attachment.mediaId) ||
            (attachment.previewMediaId !== undefined &&
              expiredMedia.has(attachment.previewMediaId))),
      );
    });
    if (!stale) {
      return;
    }
    const entry = activeViewer.entries[activeViewer.index];
    viewerClosedAt.current = Date.now();
    viewerRef.current = null;
    setViewer(null);
    restoreViewerFocus(entry?.key, { removed: true });
    // The callbacks close over stable refs/setters; messages/list changes drive it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, messages]);

  const requestExpired = outgoingRequestExpired(relation, messages);
  function requestWeakPush(): void {
    if (
      !surfaceActiveRef.current ||
      !appActive.current ||
      (typeof document !== "undefined" &&
        document.visibilityState === "hidden") ||
      weakPushRequestedRef.current
    ) {
      return;
    }
    const controller = pushPromptRef.current;
    if (!controller?.supported) {
      return;
    }
    const kind = controller.claimWeakPrompt();
    if (kind === null) {
      return;
    }
    weakPushRequestedRef.current = true;
    setWeakPushError("");
    setWeakPushKind(kind);
  }

  async function openPushSettingsForChat(): Promise<boolean> {
    setWeakPushError("");
    try {
      const opened = await platform.openAppSettings("notifications");
      if (!opened) {
        setWeakPushError(t.settings.actionFailed);
      }
      return opened;
    } catch {
      setWeakPushError(t.settings.actionFailed);
      return false;
    }
  }

  async function openWeakPushSettings(): Promise<void> {
    if (!(await openPushSettingsForChat())) {
      return;
    }
    pushPromptRef.current?.acknowledgeWeakPrompt();
    setWeakPushKind(null);
  }

  async function actOnWeakPush(kind: WeakPromptKind): Promise<void> {
    if (kind === "denied" && !weakPromptAllowsRetry(kind, platform.kind)) {
      await openWeakPushSettings();
      return;
    }
    const controller = pushPromptRef.current;
    if (!controller || weakPushBusy) {
      return;
    }
    setWeakPushBusy(true);
    setWeakPushError("");
    try {
      const outcome = await controller.setEnabled(true);
      if (
        outcome.ok ||
        outcome.denied ||
        outcome.code === NOTIFICATION_PROMPT_DISMISSED
      ) {
        setWeakPushKind(null);
        setWeakPushError("");
      } else {
        setWeakPushError(t.pushPrompt.weakEnableFailed);
      }
    } finally {
      setWeakPushBusy(false);
    }
  }

  function dismissWeakPush(): void {
    pushPromptRef.current?.dismissWeakPrompt();
    setWeakPushKind(null);
    setWeakPushError("");
  }

  function weakPushTitle(kind: WeakPromptKind): string {
    return kind === "undetermined"
      ? t.pushPrompt.weakTitleUndetermined
      : t.pushPrompt.weakTitleDenied;
  }

  function weakPushBody(kind: WeakPromptKind): string {
    return kind === "undetermined"
      ? t.pushPrompt.weakBodyUndetermined
      : t.pushPrompt.weakBodyDenied;
  }

  const effectiveRelation = peerBlocked === true ? "blocked" : relation;
  const ownBlocked = effectiveRelation === "blocked";
  const notice = chatNoticeState(effectiveRelation, requestExpired);
  const locked = composerLocked(effectiveRelation, requestExpired);
  lockedRef.current = locked;
  // Only this conversation's rows/items may derive its inline alert.
  const canonicalPeer = normalizePeerAddress(address);
  const alertMessages = messages.filter(
    (message) => normalizePeerAddress(message.address) === canonicalPeer,
  );
  const alertOutboxItems = outboxItems.filter(
    (item) => normalizePeerAddress(item.to) === canonicalPeer,
  );
  const mediaFlowFailure =
    mediaFlow.phase === "failed" && mediaFlow.code !== "BLOCKED"
      ? mediaFailureCopy(mediaFlow.code, t.chat.attachFailed, t.chat)
      : "";
  const mediaFlowBlocked =
    mediaFlow.phase === "failed" && mediaFlow.code === "BLOCKED";
  const genericAlert = sendError || mediaFlowFailure;
  const blockedNotice = blockedSendNotice({
    messages: alertMessages,
    outboxItems: alertOutboxItems,
    transientError:
      genericAlert !== ""
        ? genericAlert
        : blockedTransient || mediaFlowBlocked
          ? "BLOCKED"
          : null,
    ownBlocked,
    suppressedBlockedKeys: suppressedBlockedKeysRef.current,
  });
  const blockedAlertText = blockedSendNoticeText(blockedNotice, t.chat);
  const activeSendAlert = genericAlert || blockedAlertText || "";
  const draftState = composerTextState(textByteLength(draft));
  const overLimit = draftState === "over";
  // The composer styles members-only media with a dashed outline + brass dot;
  // the action itself stays available so it can reach the paywall.
  const memberLocked =
    (platform.kind === "ios" || platform.kind === "android") &&
    membershipSnapshot !== null &&
    membershipEnforced(membership) &&
    membership.phase() === "expired";
  const memberSuffix = memberLocked ? ` — ${t.chat.membersOnlyShort}` : "";
  const hasDraft = draft.trim().length > 0;
  const canSend =
    draft.trim().length > 0 && !locked && !overLimit && online;
  // A dead stream can outlast the outage that broke it: while the user has
  // text ready to send but the composer still believes it is offline, probe
  // now and keep retrying until the relay answers. The first probe bypasses
  // any older in-flight attempt; routine retries still share recent probes.
  useEffect(() => {
    if (online || locked || !hasDraft) {
      return;
    }
    const probeIfVisible = (fresh: boolean) => {
      if (!appActive.current || !surfaceActiveRef.current) {
        return;
      }
      probeReachability(fresh);
    };
    // A newly typed draft is user-visible intent: do not wait behind an old
    // probe that may be stuck on a cold or suspended socket.
    probeIfVisible(true);
    const timer = window.setInterval(
      () => probeIfVisible(false),
      OFFLINE_DRAFT_PROBE_INTERVAL_MS,
    );
    return () => {
      window.clearInterval(timer);
    };
  }, [online, locked, hasDraft, surfaceActive, probeReachability]);
  function clearPendingSend() {
    pendingSend.current = false;
    pendingCompositionValue.current = "";
    restoreComposerFocusRef.current = false;
    if (pendingSendTimer.current !== null) {
      window.clearTimeout(pendingSendTimer.current);
      pendingSendTimer.current = null;
    }
  }

  function restoreComposerFocusIfRequested() {
    if (!restoreComposerFocusRef.current) {
      return;
    }
    restoreComposerFocusRef.current = false;
    if (
      !mounted.current ||
      lockedRef.current ||
      !vaultInteractiveRef.current ||
      !surfaceActiveRef.current ||
      !appActive.current
    ) {
      return;
    }
    const element = draftRef.current;
    if (!element || !element.isConnected || element.disabled) {
      return;
    }
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active !== element &&
      !(active instanceof Element && active.closest(".send"))
    ) {
      return;
    }
    element.focus({ preventScroll: true });
  }

  function armPendingSend(initialValue: string) {
    clearPendingSend();
    pendingSend.current = true;
    pendingCompositionValue.current = initialValue;
    pendingSendTimer.current = window.setTimeout(() => {
      pendingSendTimer.current = null;
      const initial = pendingCompositionValue.current;
      const restoreFocus = restoreComposerFocusRef.current;
      if (!takePendingSend()) {
        return;
      }
      if (restoreFocus) {
        restoreComposerFocusRef.current = true;
      }
      // Fail closed: only send when blur replaced the marked value with
      // committed text (compositionend was merely lost). An unchanged DOM
      // value means composition is still uncommitted: never send raw pinyin.
      const current = draftRef.current?.value ?? "";
      if (!current.trim() || current === initial) {
        restoreComposerFocusIfRequested();
        return;
      }
      setDraft(current);
      committedSendText.current = current;
      send();
      restoreComposerFocusIfRequested();
    }, PENDING_SEND_COMMIT_TIMEOUT_MS);
  }

  function takePendingSend(): boolean {
    const pending = pendingSend.current;
    clearPendingSend();
    return pending;
  }

  function send() {
    const committed = committedSendText.current;
    committedSendText.current = null;
    // Synchronous ref guard: the state update from clearing the draft may not
    // have rendered yet when a second Enter arrives.
    if (textInFlight.current || locked || overLimit) {
      return;
    }
    if (!online) {
      return;
    }
    const text = committed ?? draft;
    if (!text.trim()) {
      return;
    }
    if (composerTextState(textByteLength(text)) === "over") {
      setDraft(text);
      return;
    }
    textInFlight.current = true;
    clearBlockedAlertSuppression();
    setSendError("");
    // The queue always exists; a failure to mint ids must keep the draft and
    // never silently drop the message.
    if (
      !submitTextToQueue(outboxQueue, addressRef.current, text, {
        replyTo: replyTargetId ?? undefined,
      })
    ) {
      textInFlight.current = false;
      setDraft(text);
      setSendError(t.chat.sendFailed);
      return;
    }
    setDraft("");
    setReplyTargetId(null);
    stickToBottom.current = true;
    followSuppressedUntil.current = 0;
    outboxQueue.resumeProbe();
    textInFlight.current = false;
  }

  // A compose-in-progress tap must commit marked text before sending: blur
  // ends the IME composition (closing the keyboard), and compositionend sends
  // the committed DOM value once. Without composition, send immediately.
  function activateSend() {
    const action = sendButtonAction(composingRef.current, pendingSend.current);
    if (action === "ignore") {
      return;
    }
    if (action === "commit") {
      const element = draftRef.current;
      if (!element) {
        return;
      }
      armPendingSend(element.value);
      restoreComposerFocusRef.current = true;
      element.blur();
      return;
    }
    send();
  }

  // Keep the composer focused: cancelling pointerdown stops the send button
  // from taking focus and closing the IME under the finger. The iOS shell was
  // measured to drop the click after a cancelled pointerdown (LockScreen
  // 1703832), so a valid pointerup inside the press rect sends; click stays as
  // the keyboard/assistive fallback and a trailing click is suppressed.
  function onSendPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    // Keep the composer focused even when the button is logically disabled:
    // a tap on an empty draft must not blur the textarea and drop the keyboard.
    event.preventDefault();
    if (!canSend) {
      sendGesture.current = null;
      return;
    }
    if (
      platform.kind === "ios" &&
      event.pointerType === "touch" &&
      composingRef.current
    ) {
      const element = draftRef.current;
      if (element) {
        iosSendCommitRef.current = {
          marked: element.value,
          committed: null,
        };
        iosRefocusPending.current = true;
        composingRef.current = false;
        element.blur();
      }
    }
    sendGesture.current = startPressGesture(
      event.pointerId,
      event.currentTarget.getBoundingClientRect(),
    );
  }

  function onSendPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!canSend) {
      clearSendGesture();
      return;
    }
    const gesture = sendGesture.current;
    sendGesture.current = null;
    const iosCommit = iosSendCommitRef.current;
    if (iosCommit) {
      iosSendCommitRef.current = null;
      // Focus is restored by the document touchend/touchcancel capture
      // handler: focusing here first would turn that focus() into a no-op and
      // iOS only raises the keyboard for a fresh focus inside the gesture.
      // The press rect cannot be used here: collapsing the keyboard scrolls
      // the page, so pointerup clientY shifts by the keyboard height even for
      // a stationary finger. Drag-away is cancelled via pointercancel.
      if (!gesture || gesture.pointerId !== event.pointerId) {
        return;
      }
      lastSendPointerUp.current = performance.now();
      committedSendText.current = iosCommit.committed ?? iosCommit.marked;
      send();
      return;
    }
    if (
      !shouldActivateOnPointerUp(
        gesture,
        event.pointerId,
        event.clientX,
        event.clientY,
      )
    ) {
      return;
    }
    lastSendPointerUp.current = performance.now();
    activateSend();
  }

  function clearSendGesture() {
    sendGesture.current = null;
    if (iosSendCommitRef.current || iosRefocusPending.current) {
      iosSendCommitRef.current = null;
      iosRefocusPending.current = false;
      draftRef.current?.focus({ preventScroll: true });
    }
  }

  function onSendClick() {
    if (!canSend) {
      return;
    }
    if (!shouldActivateOnClick(lastSendPointerUp.current, performance.now())) {
      return;
    }
    activateSend();
  }

  async function retry(id: string) {
    if (retryingRef.current.has(id)) {
      return;
    }
    retryingRef.current.add(id);
    setRetrying(new Set(retryingRef.current));
    clearBlockedAlertSuppression();
    setSendError("");
    receiptOverlayRef.current = forgetReceiptStatus(receiptOverlayRef.current, id);
    let failed = false;
    let blockedFailure = false;
    try {
      try {
        const response = await core.messageRetry({ id });
        failed = response.status === "failed" || response.status === "expired";
      } catch (failure) {
        const code = (failure as Partial<CommandError> | null)?.code;
        blockedFailure = code === "BLOCKED";
        failed = true;
      }
      const result: RetryResult = blockedFailure
        ? { ok: false, errorCode: "BLOCKED", waiting: false }
        : failed
          ? { ok: false, errorCode: "SEND_FAILED", waiting: false }
          : { ok: true, errorCode: null, waiting: false };
      const mapped = retryResultText(result, ownBlocked, t.chat);
      if (mounted.current) {
        setBlockedTransient(blockedFailure);
        setSendError(blockedFailure ? "" : mapped ?? "");
      }
      await refreshMessages();
    } finally {
      retryingRef.current.delete(id);
      if (mounted.current) {
        setRetrying((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  }

  async function retryOutbox(itemId: string) {
    if (outboxRetryingRef.current.has(itemId)) {
      return;
    }
    outboxRetryingRef.current.add(itemId);
    setOutboxRetrying(new Set(outboxRetryingRef.current));
    clearBlockedAlertSuppression();
    setSendError("");
    const retryingItem = outboxQueue
      .itemsFor(addressRef.current)
      .find((entry) => entry.id === itemId);
    if (retryingItem) {
      receiptOverlayRef.current = forgetReceiptStatus(
        forgetReceiptStatus(
          receiptOverlayRef.current,
          retryingItem.messageId ?? "",
        ),
        retryingItem.rowId ?? "",
      );
    }
    let result: RetryResult = {
      ok: false,
      errorCode: "INTERNAL",
      waiting: false,
    };
    try {
      result = await outboxQueue.retry(itemId);
    } catch {
      result = { ok: false, errorCode: "INTERNAL", waiting: false };
    } finally {
      outboxRetryingRef.current.delete(itemId);
      if (mounted.current) {
        setOutboxRetrying((current) => {
          const next = new Set(current);
          next.delete(itemId);
          return next;
        });
        const mapped = retryResultText(result, ownBlocked, t.chat);
        if (result.errorCode === "BLOCKED") {
          setSendError("");
          setBlockedTransient(true);
        } else {
          setBlockedTransient(false);
          setSendError(mapped ?? "");
        }
      }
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

  // Contact page replaces the chat while open; every hook above still runs.
  if (contactOpen) {
    return (
      <div className="page">
        <div className="content">
          <div className="chats-head">
            <button
              className="icon-btn"
              type="button"
              aria-label={t.back}
              data-native-action="back"
              onClick={() => setContactOpen(false)}
            >
              <BackIcon />
            </button>
            <h1>{t.profile.contactTitle}</h1>
          </div>
          {peerProfile ? (
            <ContactPage
              t={t}
              contact={{
                // The read-only name falls back to the uppercase address.
                nickname: peerTitle(peerProfile.nickname, address),
                avatarId: peerProfile.effectiveAvatarId,
                note: peerProfile.note ?? "",
              }}
              address={address}
              onSaveNote={saveContactNote}
            />
          ) : (
            <p className="hint" role="status">
              {t.profile.loading}
            </p>
          )}
        </div>
      </div>
    );
  }

  const voiceUi: VoiceUiValue = {
    session: voiceSession,
    snapshot: voiceSnap,
    showHint: (key) => showVoiceHintRef.current(key),
    stopOthers: stopOtherVoices,
    setActive: registerActiveVoice,
    clearActive: clearActiveVoice,
  };
  // Active self-block hides inbound peer bubbles even if an older page had
  // already loaded them; unblocking reloads the full two-way history.
  const threadMessages =
    effectiveRelation === "blocked"
      ? messages.filter((message) => message.direction === "out")
      : messages;
  const shownMessages = visibleThreadMessages(outboxItems, threadMessages);
  const messageMenuCopyText =
    messageMenuTarget?.kind === "message"
      ? messageCopyText(messageMenuTarget.message)
      : messageMenuTarget?.kind === "outbox"
        ? (messageMenuTarget.item.text ?? "")
        : "";
  const messageMenuMessage =
    messageMenuTarget?.kind === "message" ? messageMenuTarget.message : null;
  const messageMenuEffectiveMessage = messageMenuTarget
    ? effectiveMessageForMenuTarget(messageMenuTarget)
    : null;
  const messageMenuIsImage = messageMenuTarget
    ? isImageMenuTarget(messageMenuTarget, messageMenuEffectiveMessage)
    : false;
  const messageMenuImage = messageMenuTarget
    ? messageMenuImageTarget(messageMenuTarget, messageMenuEffectiveMessage)
    : null;
  const messageMenuReplyable = messageMenuMessage
    ? canReply(messageMenuMessage)
    : false;
  const messageMenuInbound =
    messageMenuTarget?.kind === "message" &&
    messageMenuTarget.message.direction === "in";
  const detailsCopyText = detailsMessage
    ? messageCopyText(effectiveMessageForViewer(detailsMessage))
    : "";
  const replyTarget = replyTargetId
    ? messageMap.get(replyTargetId)
    : undefined;
  const replyTargetAvailable =
    quoteTargetAvailable(replyTarget, quoteTargetRevealed(replyTarget)) &&
    replyTarget !== undefined &&
    quoteSummary(replyTarget, t).length > 0;
  const replySender =
    replyTarget && replyTargetAvailable
      ? quoteSender(
          replyTarget,
          address,
          peerProfile?.note,
          peerProfile?.nickname,
          t,
        )
      : "";
  const replySummary =
    replyTarget && replyTargetAvailable ? quoteSummary(replyTarget, t) : "";
  const replyThumb =
    replyTarget && replyTargetAvailable
      ? resolveQuoteThumb(
          replyTarget,
          downloads,
          quoteSeedFor(replyTarget),
          quoteTargetRevealed(replyTarget),
        )
      : null;
  useEffect(() => {
    if (
      !replyTarget ||
      !replyTargetAvailable ||
      detailsTarget !== null
    ) {
      return;
    }
    prefetchQuoteThumb(replyTarget, quoteTargetRevealed(replyTarget));
    // The reply target, details overlay and download state drive the one-shot prefetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    replyTargetId,
    replyTargetAvailable,
    replyThumb?.state,
    media,
    phase,
    detailsTarget,
  ]);
  const messageMenuStyle: CSSProperties | undefined = menuLayout
    ? ({
        top: menuLayout.top,
        left: menuLayout.left,
        ...(menuLayout.vw > 0
          ? { "--msg-menu-vw": `${menuLayout.vw}px` }
          : {}),
        ...(menuLayout.vh > 0
          ? { "--msg-menu-vh": `${menuLayout.vh}px` }
          : {}),
      } as CSSProperties)
    : undefined;

  return (
    <VoiceUiContext.Provider value={voiceUi}>
      <div
        className="page"
        onClick={() => {
          if (voiceHintKey) {
            setVoiceHintKey(null);
          }
        }}
      >
        <div className="chat">
          <div className="chat-head">
          <button
            className="icon-btn"
            type="button"
            aria-label={t.back}
            data-native-action="back"
            onClick={onBack}
          >
            <BackIcon />
          </button>
          <div className="chat-title">
            <div className="chat-title-row">
              <span className="chat-avatar" aria-hidden="true">
                <AvatarImage
                  id={peerProfile?.effectiveAvatarId ?? -1}
                  width={32}
                  height={32}
                  decoding="async"
                />
              </span>
              <div className="chat-title-text">
                <h1>
                  {peerDisplayTitle(
                    peerProfile?.note,
                    peerProfile?.nickname,
                    address,
                  )}
                </h1>
                <div className="sub mono">{shortAddress(address)}</div>
              </div>
            </div>
          </div>
          <button
            ref={headerButtonRef}
            className="icon-btn"
            type="button"
            aria-label={t.report.headerMenuTitle}
            data-native-action="menu"
            aria-haspopup="dialog"
            aria-expanded={headerMenu}
            onClick={() => {
              // The report sheet can also block; reread before showing an action.
              void refreshBlockState();
              setHeaderMenu(true);
            }}
          >
            <MoreIcon />
          </button>
        </div>

        {weakPushKind !== null && pushPrompt?.supported ? (
          <div className="notice push-prompt-inline" role="status">
            <strong>{weakPushTitle(weakPushKind)}</strong>
            <p className="hint">{weakPushBody(weakPushKind)}</p>
            <div className="push-prompt-actions">
              {weakPushKind === "denied" &&
              !weakPromptAllowsRetry(weakPushKind, platform.kind) ? (
                <button
                  className="secondary"
                  type="button"
                  disabled={weakPushBusy}
                  onClick={() => void openWeakPushSettings()}
                >
                  {t.pushPrompt.weakOpenSettings}
                </button>
              ) : (
                <button
                  className="secondary"
                  type="button"
                  disabled={weakPushBusy}
                  onClick={() => void actOnWeakPush(weakPushKind)}
                >
                  {weakPushKind === "denied"
                    ? t.pushPrompt.weakRetry
                    : t.pushPrompt.weakEnable}
                </button>
              )}
              {weakPushKind === "denied" &&
              weakPromptAllowsRetry(weakPushKind, platform.kind) ? (
                <button
                  className="secondary"
                  type="button"
                  disabled={weakPushBusy}
                  onClick={() => void openWeakPushSettings()}
                >
                  {t.pushPrompt.weakOpenSettings}
                </button>
              ) : null}
              <button
                className="ghost"
                type="button"
                disabled={weakPushBusy}
                onClick={() => dismissWeakPush()}
              >
                {t.pushPrompt.weakDismiss}
              </button>
            </div>
            {weakPushError ? (
              <p className="lock-error" role="alert">
                {weakPushError}
              </p>
            ) : null}
          </div>
        ) : null}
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
                : t.chat.cameraDeniedTitle}
            </strong>
            <p className="hint">
              {permissionDenied === "microphone"
                ? t.chat.microphoneDeniedBody
                : t.chat.cameraDeniedBody}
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
            outboxItems.length === 0 ? (
              <p className="hint chat-empty">{t.chats.noMessages}</p>
            ) : null}
            {shownMessages.map((message, messageIndex) => {
              const bodyKind = messageBodyKind(message);
              // A sealed row's coarse kind may disagree with its unknown inner
              // version; keep it behind the envelope until the reveal reports
              // the real kind. Undecodable placeholders are never sealed.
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
                  rawNoticeKind === "undecodable"
                    ? "msg-undecodable"
                    : "msg-unknown";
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
              const prevRow = shownMessages[messageIndex - 1];
              const nextRow = shownMessages[messageIndex + 1];
              const prevKind = prevRow ? messageBodyKind(prevRow) : null;
              const nextKind = nextRow ? messageBodyKind(nextRow) : null;
              const regularPrev =
                prevRow !== undefined &&
                prevKind !== "unknown" &&
                prevKind !== "undecodable";
              const regularNext =
                nextRow !== undefined &&
                nextKind !== "unknown" &&
                nextKind !== "undecodable";
              const grouped =
                regularPrev && prevRow.direction === message.direction;
              const tail =
                !regularNext || nextRow.direction !== message.direction;
              return (
                <div
                  className={`msg-row ${mine ? "me" : "them"}${
                    grouped ? " grouped" : ""
                  }${focusedMessageId === message.id ? " msg-target" : ""}`}
                  key={message.id}
                  // Same-address layers can duplicate this DOM id; the
                  // notification batch scopes it once only one layer exists.
                  id={messageDomId(message.id)}
                >
                  <MessageBodyGate
                    address={address}
                    message={message}
                    core={core}
                    t={t}
                    setting={autoDecryptSetting}
                    onRevealed={() => focusRevealedRow(message.id)}
                  >
                    {(body: RevealedBody | undefined) => {
                      const renderedKind = body?.kind;
                      // A reveal can report an inner kind this client does not
                      // know yet; show the existing upgrade notice, never an
                      // empty bubble or menu target.
                      if (
                        renderedKind !== undefined &&
                        !isKnownMessageKind(renderedKind)
                      ) {
                        return (
                          <div className="msg system msg-unknown">
                            <div className="body">{t.chat.unknownMessage}</div>
                            <div className="foot">
                              <span>
                                {formatMessageTime(message.sentAt, locale)}
                              </span>
                            </div>
                          </div>
                        );
                      }
                      const attachment =
                        renderedKind === "media"
                          ? body?.attachments?.[0]
                          : undefined;
                      const caption = body?.text ?? "";
                      const previewId =
                        attachment?.kind === "image"
                          ? attachment.previewMediaId ?? attachment.mediaId
                          : "";
                      // Sender rows start from the file the bubble was sent with;
                      // the receiver has no seed and keeps its download state.
                      const seed = staleSeeds.has(message.id)
                        ? undefined
                        : localMedia.current.get(message.id);
                      const quoteTarget = body?.replyTo
                        ? messageMap.get(body.replyTo)
                        : undefined;
                      const quoteRevealed = quoteTarget
                        ? quoteTargetRevealed(quoteTarget)
                        : false;
                      const quoteThumb = resolveQuoteThumb(
                        quoteTarget,
                        downloads,
                        quoteTarget ? quoteSeedFor(quoteTarget) : undefined,
                        quoteRevealed,
                      );
                      const isVoiceAttachment = attachment?.kind === "voice";
                      const voicePlayed =
                        !isVoiceAttachment || mine
                          ? true
                          : playedVoiceIds.has(message.id) ||
                            isVoicePlayed(message.id);
                      const voiceDownload =
                        isVoiceAttachment && attachment
                          ? downloads[attachment.mediaId]
                          : undefined;
                      const showVoiceUnread =
                        isVoiceAttachment &&
                        !mine &&
                        !voicePlayed &&
                        voiceDownload?.phase !== "failed";
                      const voiceBlocked = recording !== null || recordStarting;
                      return (
                        <div className="msg-line">
                          {failed ? (
                            <button
                              className="ghost msg-retry"
                              type="button"
                              disabled={retrying.has(message.id)}
                              aria-label={t.retry}
                              aria-busy={
                                retrying.has(message.id) ? true : undefined
                              }
                              onClick={() => void retry(message.id)}
                            >
                              {retrying.has(message.id) ? "…" : t.retry}
                            </button>
                          ) : null}
                  <div
                    className={`msg ${mine ? "me" : "them"}${
                      tail ? " tail" : ""
                    }${isVoiceAttachment ? " msg-voice-wrap" : ""}${
                      focusedMessageId === message.id ? " msg-target" : ""
                    }`}
                    tabIndex={0}
                    aria-haspopup="dialog"
                    aria-expanded={
                      messageMenuTarget?.kind === "message" &&
                      messageMenuTarget.message.id === message.id
                    }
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
                  {body?.replyTo ? (
                    <QuoteBlock
                      replyTo={body.replyTo}
                      target={quoteTarget}
                      revealed={quoteRevealed}
                      thumb={quoteThumb}
                      onPreviewThumb={(trigger) =>
                        openQuoteThumb(quoteTarget, trigger)
                      }
                      onThumbVisible={
                        media &&
                        phase === "ready" &&
                        quoteThumb?.state === "placeholder"
                          ? () => prefetchQuoteThumb(quoteTarget, quoteRevealed)
                          : undefined
                      }
                      address={address}
                      peerNote={peerProfile?.note}
                      peerNickname={peerProfile?.nickname}
                      t={t}
                    />
                  ) : null}
                  {showVoiceUnread ? (
                    <span className="voice-unread" aria-hidden="true" />
                  ) : null}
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
                              onOpen={(url) =>
                                openImage(message, attachment, url, "view")
                              }
                            />
                          </VisibleMedia>
                        ) : (
                          <VisibleMedia
                            onVisible={() => startDownload(previewId, "ack", true)}
                          >
                            <IncomingImage
                              state={downloads[previewId]}
                              t={t}
                              onDownload={() => startDownload(previewId)}
                              onRetry={() => retryDownload(previewId)}
                              onOpen={(url) =>
                                openImage(message, attachment, url, "ack")
                              }
                            />
                          </VisibleMedia>
                        )
                      ) : mine ? (
                        <VisibleMedia
                          onVisible={() => startDownload(attachment.mediaId, "view", true)}
                        >
                          <IncomingVoice
                            attachment={attachment}
                            messageId={message.id}
                            isOwn={mine}
                            played={voicePlayed}
                            blocked={voiceBlocked}
                            onPlayed={() => markVoicePlayedFor(message.id)}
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
                          messageId={message.id}
                          isOwn={mine}
                          played={voicePlayed}
                          blocked={voiceBlocked}
                          onPlayed={() => markVoicePlayedFor(message.id)}
                          state={downloads[attachment.mediaId]}
                          t={t}
                          onDownload={() => startDownload(attachment.mediaId)}
                          onRetry={() => retryDownload(attachment.mediaId)}
                        />
                      )
                    ) : caption ? (
                      <MessageText
                        text={caption}
                        core={core}
                        validation={addressValidation}
                        suppressClick={pressSuppressed}
                        onOpenLink={openLinkSheet}
                      />
                    ) : null}
                  </div>
                  {attachment && caption ? (
                    <div className="body msg-caption">
                      <MessageText
                        text={caption}
                        core={core}
                        validation={addressValidation}
                        suppressClick={pressSuppressed}
                        onOpenLink={openLinkSheet}
                      />
                    </div>
                  ) : null}
                  </div>
                        </div>
                      );
                    }}
                  </MessageBodyGate>
                  {(tail || mine) ? (
                    <div className="msg-meta">
                      {tail ? (
                        <span className="msg-time">
                          {formatMessageTime(message.sentAt, locale)}
                        </span>
                      ) : null}
                      {mine ? (
                        <span
                          className={`msg-status${
                            failed
                              ? " failed"
                              : message.status === "expired"
                                ? " expired"
                                : ""
                          }`}
                          role="img"
                          aria-label={statusLabel(message.status)}
                        >
                          {failed || message.status === "expired" ? (
                            <span className="status-text">
                              {statusLabel(message.status)}
                            </span>
                          ) : null}
                          <MessageStatusIcon status={message.status} />
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
            {visibleOutboxItems(outboxItems, messages).map((item, index, items) => {
              const quoteTarget = item.replyTo
                ? messageMap.get(item.replyTo)
                : undefined;
              const quoteRevealed = quoteTarget
                ? quoteTargetRevealed(quoteTarget)
                : false;
              const quoteThumb = resolveQuoteThumb(
                quoteTarget,
                downloads,
                quoteTarget ? quoteSeedFor(quoteTarget) : undefined,
                quoteRevealed,
              );
              return (
                <OutboxBubble
                  key={item.id}
                  item={item}
                  showTime={index === items.length - 1}
                  t={t}
                  locale={locale}
                  quoteTarget={quoteTarget}
                  quoteRevealed={quoteRevealed}
                  quoteThumb={quoteThumb}
                  onQuotePreview={(trigger) =>
                    openQuoteThumb(quoteTarget, trigger)
                  }
                  onQuoteVisible={
                    media &&
                    phase === "ready" &&
                    quoteThumb?.state === "placeholder"
                      ? () => prefetchQuoteThumb(quoteTarget, quoteRevealed)
                      : undefined
                  }
                  address={address}
                  peerNote={peerProfile?.note}
                  peerNickname={peerProfile?.nickname}
                  urlFor={(path) => media?.displayUrl(path) ?? path}
                  retrying={outboxRetrying.has(item.id)}
                  onRetry={(itemId) => void retryOutbox(itemId)}
                  menu={{
                    expanded:
                      messageMenuTarget?.kind === "outbox" &&
                      messageMenuTarget.item.id === item.id,
                    onPointerDown: (event) => startOutboxPress(item, event),
                    onPointerMove: moveMessagePress,
                    onPointerUp: cancelPress,
                    onPointerCancel: cancelPress,
                    onPointerLeave: cancelPress,
                    onContextMenu: (event) => {
                      event.preventDefault();
                      openOutboxMenu(item, event.currentTarget);
                    },
                    onKeyDown: (event) => {
                      if (isMessageMenuKey(event)) {
                        event.preventDefault();
                        openOutboxMenu(item, event.currentTarget);
                      }
                    },
                  }}
                  renderText={(text) => (
                    <MessageText
                      text={text}
                      core={core}
                      validation={addressValidation}
                      suppressClick={pressSuppressed}
                      onOpenLink={openLinkSheet}
                    />
                  )}
                  onOpenImage={(entry) => {
                    // A long press opens the menu; the click that follows must
                    // not also open the viewer underneath it.
                    if (pressSuppressed()) {
                      return;
                    }
                    const path = entry.previewPath ?? entry.source?.path;
                    if (!path) {
                      return;
                    }
                    openViewerEntries(
                      [
                        {
                          key: `outbox:${item.id}`,
                          mediaId: entry.mediaId ?? "",
                          url: media?.displayUrl(path) ?? path,
                          retryable: false,
                        },
                      ],
                      0,
                    );
                  }}
                />
              );
            })}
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

        {activeSendAlert ? (
          <p
            className="lock-error chat-send-error"
            role="alert"
            aria-live="assertive"
          >
            {activeSendAlert}
          </p>
        ) : null}

        {mediaFlow.phase === "preview" && media ? (
          <div
            ref={mediaDraftDialogRef}
            className="sheet-wrap show media-draft-wrap"
            role="dialog"
            aria-modal="true"
            aria-labelledby="media-draft-title"
          >
            <div className="sheet media-draft-sheet">
              <h2 id="media-draft-title" className="media-draft-title">
                {t.chat.sendToCurrentChat}
              </h2>
              <div className="media-draft-preview">
                <img
                  className="media-draft-image"
                  src={media.displayUrl(mediaFlow.image.previewPath)}
                  alt={t.chat.photoPreview}
                  onClick={(event) => {
                    // Tapping the draft dismisses it exactly like Cancel; stop
                    // the click so nothing underneath treats it as a fresh tap.
                    event.stopPropagation();
                    void sessionRef.current?.cancel();
                  }}
                />
              </div>
              <div className="media-draft-actions">
                <button
                  className="media-draft-cancel"
                  type="button"
                  onClick={() => void sessionRef.current?.cancel()}
                >
                  {t.chat.cancel}
                </button>
                <button
                  className="media-draft-send"
                  type="button"
                  disabled={!online}
                  onClick={() => void sendImageDraft()}
                >
                  {t.chat.send}
                </button>
              </div>
            </div>
          </div>
        ) : mediaFlow.phase !== "idle" && media ? (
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
                  void sessionRef.current?.cancel();
                }}
              />
            ) : null}
            <div className="media-draft-actions">
              {mediaFlow.phase === "failed" ? (
                <button
                  className="secondary"
                  type="button"
                  onClick={() => void sessionRef.current?.retry()}
                >
                  {t.retry}
                </button>
              ) : null}
              {mediaFlow.phase !== "picking" ? (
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

        {attachMenu && media && !locked && !paywallOpen ? (
          <div
            ref={attachDialogRef}
            className="sheet-wrap show"
            role="dialog"
            aria-modal="true"
            aria-labelledby="attach-sheet-title"
          >
            <div className="sheet sheet-dock">
              <div className="sheet-handle" aria-hidden="true" />
              <div className="sheet-head">
                <h2 id="attach-sheet-title">{t.chat.attach}</h2>
                <button
                  className="ghost"
                  type="button"
                  data-native-close
                  aria-label={t.report.close}
                  onPointerDown={() => {
                    attachClosePointerRef.current = true;
                  }}
                  onClick={closeAttachMenu}
                >
                  {t.close}
                </button>
              </div>
              <div
                ref={attachMenuListRef}
                className="dock-group"
                role="menu"
                aria-labelledby="attach-sheet-title"
              >
                <button
                  className="dock-option"
                  type="button"
                  role="menuitem"
                  disabled={pickingImages || mediaFlow.phase === "picking"}
                  onClick={() => void chooseSource("library")}
                >
                  <span className="dock-icon" aria-hidden="true">
                    <PhotoIcon />
                  </span>
                  <span className="grow">
                    <strong>{t.chat.attachLibrary}</strong>
                    <span className="sub">{t.chat.attachLibraryHint}</span>
                  </span>
                  <span className="chev" aria-hidden="true">
                    ›
                  </span>
                </button>
                <button
                  className="dock-option"
                  type="button"
                  role="menuitem"
                  disabled={
                    pickingImages || recordStarting || recording !== null
                  }
                  onClick={() => void chooseSource("camera")}
                >
                  <span className="dock-icon" aria-hidden="true">
                    <CameraIcon />
                  </span>
                  <span className="grow">
                    <strong>{t.chat.attachCamera}</strong>
                    <span className="sub">
                      {permissionHint(
                        attachPermissions.camera,
                        t.chat.attachCameraHint,
                      )}
                    </span>
                  </span>
                  <span className="chev" aria-hidden="true">
                    ›
                  </span>
                </button>
              </div>
              <p className="dock-note">{t.chat.attachPrivacyNote}</p>
            </div>
          </div>
        ) : null}

        {photoPickerOpen && media && !locked && !paywallOpen ? (
          <div ref={photoPickerDialogRef}>
            <PhotoPickerSheet
              media={media}
              t={t}
              backRef={photoPickerBackRef}
              onClose={() => setPhotoPickerOpen(false)}
              onSend={sendPickedFromLibrary}
              onOpenSettings={() => void platform.openAppSettings("app")}
            />
          </div>
        ) : null}

        {heldVoice ? (
          <div className="membership-voice-draft" role="status">
            <button
              className="secondary"
              type="button"
              aria-label={membershipT.voiceDraftPlay}
              aria-pressed={voicePreviewPlaying}
              disabled={voiceSendPending || voicePreviewPending}
              aria-busy={voicePreviewPending ? true : undefined}
              onClick={toggleVoicePreview}
            >
              {voicePreviewPending ? (
                <span className="msg-voice-spin" aria-hidden="true" />
              ) : voicePreviewPlaying ? (
                "■"
              ) : (
                "▶"
              )}
            </button>
            <span className="voice-time mono">
              {formatVoiceDuration(heldVoice.durationMs)}
            </span>
            <span className="hint">{membershipT.voiceDraftNeedsMembership}</span>
            <div className="membership-voice-actions">
              <button
                className="secondary"
                type="button"
                disabled={locked || !online || voiceSendPending}
                aria-busy={voiceSendPending ? true : undefined}
                onClick={() => void sendHeldVoice()}
              >
                {t.chat.send}
              </button>
              <button
                className="ghost"
                type="button"
                disabled={voiceSendPending}
                onClick={() => void discardHeldVoice()}
              >
                {membershipT.voiceDraftDelete}
              </button>
            </div>
          </div>
        ) : null}

        {recording ? (
          <div
            className={`composer recording${recording.cancelArmed ? " cancel" : ""}`}
          >
            <div className="rec-panel">
              <span className="rec-dot" aria-hidden="true" />
              <span className="rec-time" aria-live="off">
                {formatVoiceDuration(recording.elapsedMs)}
              </span>
              <div className="rec-copy" role="status" aria-live="polite">
                {recording.cancelArmed ? (
                  <span className="rec-main">
                    {t.chat.recordingReleaseToCancel}
                  </span>
                ) : (
                  <>
                    <span className="rec-main">
                      {t.chat.recordingReleaseToSend}
                    </span>
                    <span className="rec-sub">
                      {t.chat.recordingSlideToCancel}
                    </span>
                  </>
                )}
              </div>
              <button
                className="rec-cancel"
                type="button"
                onClick={cancelRecordingByButton}
              >
                {t.report.cancel}
              </button>
            </div>
            <div className="rec-track" aria-hidden="true">
              <i
                style={{
                  width: `${Math.min(
                    100,
                    Math.max(0, (recording.elapsedMs / 60_000) * 100),
                  )}%`,
                }}
              />
            </div>
          </div>
        ) : (
          <div className="composer">
            {replyTargetId ? (
              <div
                className={`composer-reply${
                  replyTargetAvailable ? "" : " unavailable"
                }`}
                role="group"
              >
                <span className="composer-reply-bar" aria-hidden="true" />
                {replyTargetAvailable && replyThumb ? (
                  replyThumb.state === "ready" ? (
                    <button
                      type="button"
                      className="composer-reply-thumb"
                      aria-label={t.chat.quotePhotoPreview}
                      onClick={(event) =>
                        openQuoteThumb(replyTarget, event.currentTarget)
                      }
                    >
                      <img src={replyThumb.url} alt="" />
                    </button>
                  ) : (
                    <span
                      className="composer-reply-thumb placeholder"
                      aria-hidden="true"
                    >
                      <QuotePhotoIcon />
                    </span>
                  )
                ) : null}
                <div className="composer-reply-copy">
                  {replyTargetAvailable ? (
                    <span className="composer-reply-sender">{replySender}</span>
                  ) : null}
                  <span className="composer-reply-text">
                    {replyTargetAvailable
                      ? replySummary
                      : t.chat.replyUnavailable}
                  </span>
                </div>
                <button
                  className="composer-reply-cancel"
                  type="button"
                  aria-label={t.chat.cancelReply}
                  onClick={() => {
                    setReplyTargetId(null);
                    draftRef.current?.focus();
                  }}
                >
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    focusable="false"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  >
                    <path d="m6 6 12 12M18 6 6 18" />
                  </svg>
                </button>
              </div>
            ) : null}
            {draftState !== "normal" ? (
              <p
                className={`compose-hint${overLimit ? " over" : ""}`}
                role="status"
                aria-live="polite"
              >
                {overLimit
                  ? t.chat.textTooLong(MAX_MESSAGE_TEXT_BYTES / 1024)
                  : t.chat.textNearLimit(MAX_MESSAGE_TEXT_BYTES / 1024)}
              </p>
            ) : null}
            {media && !locked ? (
              <button
                ref={attachButtonRef}
                className={`composer-plus${
                  recordStarting ||
                  pickingImages ||
                  mediaFlow.phase === "picking" ||
                  !online
                    ? " disabled"
                    : ""
                }${memberLocked ? " members-only" : ""}`}
                type="button"
                aria-label={`${t.chat.attach}${memberSuffix}`}
                title={`${t.chat.attach}${memberSuffix}`}
                aria-haspopup="dialog"
                aria-expanded={attachMenu}
                aria-disabled={!online ? "true" : undefined}
                disabled={
                  recordStarting ||
                  pickingImages ||
                  mediaFlow.phase === "picking" ||
                  !online
                }
                onClick={() => {
                  if (!online) {
                    return;
                  }
                  if (memberLocked) {
                    void showMemberGate();
                    return;
                  }
                  setAttachMenu((open) => !open);
                }}
              >
                <PlusIcon />
                {memberLocked ? (
                  <span className="member-dot" aria-hidden="true" />
                ) : null}
              </button>
            ) : null}
            <div className={`composer-pill${locked ? " disabled" : ""}`}>
              <textarea
                ref={draftRef}
                className="composer-input"
                rows={1}
                enterKeyHint="send"
                autoComplete="off"
                autoCapitalize="sentences"
                spellCheck={false}
                value={draft}
                aria-label={t.chat.inputPlaceholder}
                placeholder={
                  notice === "pending"
                    ? t.chat.pendingPlaceholder
                    : locked
                      ? t.chat.blockedPlaceholder
                      : t.chat.inputPlaceholder
                }
                disabled={locked}
                onChange={(event) => setDraft(event.target.value)}
                onCompositionStart={() => {
                  clearPendingSend();
                  composingRef.current = true;
                }}
                onCompositionEnd={(event) => {
                  composingRef.current = false;
                  if (iosSendCommitRef.current) {
                    iosSendCommitRef.current.committed =
                      event.currentTarget.value;
                  }
                  const restoreFocus = restoreComposerFocusRef.current;
                  if (!takePendingSend()) {
                    return;
                  }
                  if (restoreFocus) {
                    restoreComposerFocusRef.current = true;
                  }
                  const committed = event.currentTarget.value;
                  setDraft(committed);
                  committedSendText.current = committed;
                  send();
                  restoreComposerFocusIfRequested();
                }}
                onBlur={() => {
                  // A compositionend lost to focus changes must not strand the flag.
                  // Do not clear pendingSend here: compositionend can follow blur.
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
                  className={`composer-mic${!online ? " disabled" : ""}${
                    memberLocked ? " members-only" : ""
                  }`}
                  type="button"
                  aria-label={`${t.chat.recordVoice}${memberSuffix}`}
                  title={`${t.chat.recordVoice}${memberSuffix}`}
                  aria-disabled={!online ? "true" : undefined}
                  disabled={attachMenu || !online}
                  onPointerDown={(event) => {
                    if (!online) {
                      event.preventDefault();
                      return;
                    }
                    if (memberLocked) {
                      event.preventDefault();
                      void showMemberGate();
                      return;
                    }
                    if (
                      !media ||
                      recordingRef.current ||
                      recordStartingRef.current ||
                      attachMenuRef.current
                    ) {
                      return;
                    }
                    event.preventDefault();
                    detachRecordListeners();
                    const pointerId = event.pointerId;
                    recordPointer.current = pointerId;
                    recordHeld.current = true;
                    recordStartY.current = event.clientY;
                    recordLastY.current = event.clientY;
                    const onMove = (moveEvent: PointerEvent) => {
                      if (recordPointer.current !== pointerId) {
                        return;
                      }
                      recordLastY.current = moveEvent.clientY;
                      const current = recordingRef.current;
                      if (!current) {
                        return;
                      }
                      const armed = isVoiceCancelGesture(
                        moveEvent.clientY - recordStartY.current,
                      );
                      if (armed !== current.cancelArmed) {
                        const next = { ...current, cancelArmed: armed };
                        recordingRef.current = next;
                        setRecording(next);
                      }
                    };
                    const onUp = () => {
                      if (recordPointer.current !== pointerId) {
                        return;
                      }
                      detachRecordListeners();
                      recordPointer.current = null;
                      recordHeld.current = false;
                      void finishVoice(
                        recordingRef.current?.cancelArmed ?? false,
                      );
                    };
                    const onCancel = () => {
                      if (recordPointer.current !== pointerId) {
                        return;
                      }
                      detachRecordListeners();
                      recordPointer.current = null;
                      recordHeld.current = false;
                      void finishVoice(true);
                    };
                    window.addEventListener("pointermove", onMove);
                    window.addEventListener("pointerup", onUp);
                    window.addEventListener("pointercancel", onCancel);
                    recordListenersRef.current = () => {
                      window.removeEventListener("pointermove", onMove);
                      window.removeEventListener("pointerup", onUp);
                      window.removeEventListener("pointercancel", onCancel);
                    };
                    void startVoice();
                  }}
                  onContextMenu={(event) => event.preventDefault()}
                >
                  <MicIcon />
                  {memberLocked ? (
                    <span className="member-dot" aria-hidden="true" />
                  ) : null}
                </button>
              ) : null}
            </div>
            <button
              className={`send${!canSend ? " disabled" : ""}`}
              type="button"
              aria-label={t.chat.send}
              aria-disabled={!canSend ? "true" : undefined}
              onPointerDown={onSendPointerDown}
              onPointerUp={onSendPointerUp}
              onPointerCancel={clearSendGesture}
              onTouchCancel={clearSendGesture}
              // WebKit still dispatches compatibility mouse events after
              // touchend; without this the button's mousedown blurs the
              // composer and drops the keyboard right after a normal send.
              onMouseDown={(event) => event.preventDefault()}
              onClick={onSendClick}
            >
              <SendIcon />
            </button>
          </div>
        )}
      </div>
      {detailsTarget && detailsMessage ? (
        <MessageDetails
          message={detailsMessage}
          address={address}
          ownAddress={ownAddress}
          peerNote={peerProfile?.note}
          peerNickname={peerProfile?.nickname}
          t={t}
          locale={locale}
          core={core}
          setting={autoDecryptSetting}
          downloads={downloads}
          localSeed={
            !staleSeeds.has(detailsMessage.id)
              ? localMedia.current.get(detailsMessage.id)
              : undefined
          }
          copyText={detailsCopyText}
          copyError={copyError}
          toast={messageToast}
          quoteTarget={detailsQuoteTarget}
          quoteRevealed={detailsQuoteRevealed}
          quoteThumb={detailsQuoteThumb}
          onQuotePreview={(trigger) =>
            openQuoteThumb(detailsQuoteTarget, trigger)
          }
          onBack={() => closeDetails()}
          onReply={() => {
            if (detailsMessage) {
              startReplyFromDetails(detailsMessage);
            }
          }}
          onCopy={() => {
            if (detailsMessage) {
              void copyDetailsMessage(detailsMessage);
            }
          }}
          dialogRef={detailsDialogRef}
        />
      ) : null}
      {viewer
        ? (() => {
            const entry = viewer.entries[viewer.index];
            if (!entry) {
              return null;
            }
            const rawOwner = messages.find((item) => item.id === entry.key);
            const owner = rawOwner
              ? effectiveMessageForViewer(rawOwner)
              : undefined;
            const sizeBytes = owner?.attachments?.[0]?.plaintextSize;
            const original = downloads[entry.mediaId];
            const failureNotice =
              entry.retryable &&
              original?.phase === "failed" &&
              !isMediaGone(original.code)
                ? {
                    message: t.chat.mediaLoadFailed,
                    retryLabel: t.retry,
                    onRetry: () => retryDownload(entry.mediaId),
                  }
                : null;
            return (
              <MediaViewer
                key={entry.key}
                url={entry.url}
                alt={t.chat.photo}
                entryKey={entry.key}
                prevUrl={viewer.entries[viewer.index - 1]?.url ?? null}
                nextUrl={viewer.entries[viewer.index + 1]?.url ?? null}
                position={viewer.index + 1}
                total={viewer.entries.length}
                sizeBytes={sizeBytes}
                fileName={owner?.attachments?.[0]?.filename}
                failureNotice={failureNotice}
                t={t}
                onClose={() => {
                  viewerClosedAt.current = Date.now();
                  setViewer(null);
                  restoreViewerFocus(entry.key);
                }}
                onNavigate={navigateViewer}
              />
            );
          })()
        : null}
      {linkTarget ? (
        <MessageLinkSheet
          core={core}
          t={t}
          link={linkTarget}
          ownAddress={ownAddress}
          currentPeerAddress={address}
          onClose={closeLinkSheet}
          onOpenExistingConversation={onOpenConversationByAddress}
          onNewChatWithAddress={onNewChatWithAddress}
          onToast={setAddressToast}
          dialogRef={linkDialogRef}
        />
      ) : null}
      {messageMenuTarget ? (
        <div
          className="msg-menu-layer"
          role="presentation"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) {
              closeMessageMenu();
            }
          }}
        >
          <div
            ref={messageDialogRef}
            className="msg-menu"
            role="dialog"
            aria-modal="true"
            aria-label={t.report.messageMenuTitle}
            style={messageMenuStyle}
          >
            <div
              ref={messageMenuListRef}
              className="msg-menu-list"
              role="menu"
              aria-label={t.report.messageMenuTitle}
            >
              {messageMenuMessage ? (
                <button
                  className="msg-menu-item"
                  type="button"
                  role="menuitem"
                  disabled={!messageMenuReplyable}
                  aria-disabled={!messageMenuReplyable ? "true" : undefined}
                  onClick={() => {
                    if (messageMenuMessage && messageMenuReplyable) {
                      startReplyFromMenu(messageMenuMessage);
                    }
                  }}
                >
                  <ReplyIcon />
                  <span className="label">{t.chat.reply}</span>
                </button>
              ) : null}
              <button
                className="msg-menu-item"
                type="button"
                role="menuitem"
                disabled={!messageMenuCopyText.trim()}
                aria-disabled={
                  !messageMenuCopyText.trim() ? "true" : undefined
                }
                onClick={() => {
                  if (messageMenuTarget?.kind === "message") {
                    void copyMessage(messageMenuTarget.message);
                  } else if (messageMenuTarget?.kind === "outbox") {
                    void copyOutboxMessage(messageMenuTarget.item);
                  }
                }}
              >
                <CopyIcon />
                <span className="label">{t.report.copy}</span>
              </button>
              {messageMenuIsImage ? (
                <button
                  className="msg-menu-item"
                  type="button"
                  role="menuitem"
                  disabled={!messageMenuImage}
                  aria-disabled={!messageMenuImage ? "true" : undefined}
                  onClick={() => void copyImageFromMenu()}
                >
                  <CopyImageIcon />
                  <span className="label">{t.report.copyImage}</span>
                </button>
              ) : null}
              {messageMenuMessage ? (
                <button
                  className="msg-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => openMessageDetails(messageMenuMessage)}
                >
                  <InfoIcon />
                  <span className="label">{t.chat.info}</span>
                </button>
              ) : null}
              {messageMenuInbound ? (
                <button
                  className="msg-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => void copyAddressInMenu()}
                >
                  <AddressIcon />
                  <span className="label">{t.profile.copyAddress}</span>
                </button>
              ) : null}
            </div>
            {copyError ? (
              <p className="report-error" role="alert">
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
          aria-labelledby="header-menu-title"
        >
          <div className="sheet sheet-dock">
            <div className="sheet-handle" aria-hidden="true" />
            <div className="sheet-head">
              <h2 id="header-menu-title">{t.report.headerMenuTitle}</h2>
              <button
                className="ghost"
                type="button"
                data-native-close
                aria-label={t.report.close}
                onClick={closeHeaderMenu}
              >
                {t.close}
              </button>
            </div>
            <div className="dock-identity">
              <span className="chat-avatar dock-avatar" aria-hidden="true">
                <AvatarImage
                  id={peerProfile?.effectiveAvatarId ?? -1}
                  width={40}
                  height={40}
                  decoding="async"
                />
              </span>
              <div className="grow">
                <div className="name">
                  {peerDisplayTitle(
                    peerProfile?.note,
                    peerProfile?.nickname,
                    address,
                  )}
                </div>
                <div className="dock-identity-addr">
                  <span className="addr mono">{shortAddress(address)}</span>
                  <button
                    className="dock-identity-copy"
                    type="button"
                    aria-label={t.profile.copyAddress}
                    onClick={() => void copyPeerAddress()}
                  >
                    <CopyIcon />
                  </button>
                </div>
              </div>
              <button
                className="dock-identity-open"
                type="button"
                aria-label={t.chat.viewContact}
                onClick={openPeerContact}
              >
                <span aria-hidden="true">›</span>
              </button>
            </div>
            <div
              ref={headerMenuListRef}
              role="menu"
              aria-labelledby="header-menu-title"
            >
              <div className="dock-group-card">
                <button
                  className="dock-row"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    reportReturnRef.current = headerButtonRef.current;
                    setHeaderMenu(false);
                    setReportTarget({ peer: address });
                  }}
                >
                  <span className="grow">
                    <span className="label">{t.chat.reportConversation}</span>
                  </span>
                  <span className="chev" aria-hidden="true">
                    ›
                  </span>
                </button>
                {peerBlocked === true ? (
                  typeof core.blockRemove === "function" ? (
                    <button
                      className="dock-row"
                      type="button"
                      role="menuitem"
                      disabled={blockBusy}
                      onClick={() => void unblockPeer()}
                    >
                      <span className="grow">
                        <span className="label">
                          {blockBusy ? t.blocked.unblocking : t.blocked.unblock}
                        </span>
                      </span>
                      <span className="chev" aria-hidden="true">
                        ›
                      </span>
                    </button>
                  ) : null
                ) : typeof core.blockAdd === "function" ? (
                  <button
                    className="dock-row danger"
                    type="button"
                    role="menuitem"
                    disabled={blockBusy}
                    onClick={openBlockConfirm}
                  >
                    <span className="grow">
                      <span className="label">
                        {blockBusy ? t.blocked.blocking : t.blocked.block}
                      </span>
                    </span>
                    <span className="chev" aria-hidden="true">
                      ›
                    </span>
                  </button>
                ) : null}
              </div>
            </div>
            {blockError ? (
              <p className="report-error" role="alert">
                {blockError}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {blockConfirm ? (
        <div
          ref={blockConfirmDialogRef}
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-labelledby="block-confirm-title"
        >
          <div className="sheet">
            <div className="sheet-head">
              <h2 id="block-confirm-title">{t.blocked.blockConfirmTitle}</h2>
            </div>
            <ul className="hint block-confirm-points">
              <li>{t.blocked.blockConfirmHide}</li>
              <li>{t.blocked.blockConfirmPush}</li>
              <li>{t.blocked.blockConfirmSend}</li>
              <li>{t.blocked.blockConfirmUndo}</li>
            </ul>
            {blockError ? (
              <p className="lock-error" role="alert">
                {blockError}
              </p>
            ) : null}
            <div className="settings-actions">
              <button
                className="primary"
                type="button"
                disabled={blockBusy}
                onClick={() => void blockPeer()}
              >
                {blockBusy ? t.blocked.blocking : t.blocked.block}
              </button>
              <button
                ref={blockCancelRef}
                className="secondary"
                type="button"
                disabled={blockBusy}
                onClick={closeBlockConfirm}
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
          address={reportTarget.peer}
          peerNickname={peerProfile?.nickname}
          onBlocked={handleReportBlocked}
          onSubmittingChange={(submitting) => {
            reportSubmittingRef.current = submitting;
          }}
          onClose={closeReport}
        />
      ) : null}
      {paywallOpen ? (
        <MembershipPaywall
          platform={platform.kind}
          t={membershipT}
          canViewPlans={membershipCanPurchase}
          onOpenMembership={onOpenMembership}
          onClose={() => setPaywallOpen(false)}
        />
      ) : null}
        {voiceHintKey ? (
          <div className="ob-toast" role="status" aria-live="polite">
            {voiceChatText(t, voiceHintKey)}
          </div>
        ) : null}
        {blockToast ? (
          <div className="ob-toast" role="status" aria-live="polite">
            {blockToast}
          </div>
        ) : null}
        {addressToast ? (
          <div className="ob-toast" role="status" aria-live="polite">
            {addressToast}
          </div>
        ) : null}
        {memberToast ? (
          <div className="ob-toast" role="status" aria-live="polite">
            {memberToast}
          </div>
        ) : null}
        {messageToast && !detailsTarget ? (
          <div className="ob-toast" role="status" aria-live="polite">
            {messageToast}
          </div>
        ) : null}
        {limitToast ? (
          <div className="ob-toast" role="status" aria-live="polite">
            {limitToast}
          </div>
        ) : null}
        {voiceSnap.shieldVisible ? (
          <div className="ear-shield" aria-hidden="true" />
        ) : null}
      </div>
    </VoiceUiContext.Provider>
  );
}

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}

function PhotoIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 15-5-5L5 20" />
    </svg>
  );
}

function CameraIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" />
      <circle cx="12" cy="13" r="3.2" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </svg>
  );
}

function CopyImageIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <circle cx="12.4" cy="12.4" r="1.15" />
      <path d="m10.5 17.4 2.3-2.3 1.7 1.7 1-1 2 2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6" />
      <circle cx="12" cy="7.6" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

function AddressIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
      <path
        d="M12 20V4M6.5 9.5 12 4l5.5 5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
      <path
        d="M12 4.5v15M4.5 12h15"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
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

function EarpieceIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path
        d="M7 4h3l2 5-2 1a11 11 0 0 0 4 4l1-2 5 2v3a2 2 0 0 1-2 2A15 15 0 0 1 4 6a2 2 0 0 1 2-2Z"
        fill="currentColor"
      />
    </svg>
  );
}

function SpeakerIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M4 9v6h4l5 4V5L8 9H4Z" fill="currentColor" />
      <path
        d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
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
        tabIndex={0}
        role="button"
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpen(state.url);
          }
        }}
        style={{
          aspectRatio:
            state.width && state.height
              ? `${state.width} / ${state.height}`
              : undefined,
          // Fit inside the shared 150 x 200 bubble box: small shots keep their
          // natural width, larger ones shrink without cropping.
          width: (() => {
            const bubbleWidth = mediaBubbleWidth(state.width, state.height);
            return bubbleWidth !== undefined ? `${bubbleWidth}px` : undefined;
          })(),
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
  messageId,
  isOwn,
  played,
  blocked,
  onPlayed,
  state,
  t,
  onDownload,
  onRetry,
  onLoadError,
}: {
  attachment: MessageAttachment;
  messageId: string;
  isOwn: boolean;
  played: boolean;
  blocked: boolean;
  onPlayed: () => void;
  state: MediaDownloadState | undefined;
  t: Strings;
  onDownload: () => void;
  /** Absent for the sender's view-only copy: a failure is final there. */
  onRetry?: () => void;
  /** The shown file is gone (sender draft swept): fetch the server copy. */
  onLoadError?: () => void;
}) {
  const wantPlay = useRef(false);
  // Set synchronously in the tap handler so the busy surface is on screen
  // before the parent's download state lands (animation first).
  const [pending, setPending] = useState(false);
  const durationMs = attachment.durationMs ?? 0;
  useEffect(() => {
    // A tap that the parent refuses (startDownload early return) must not
    // leave the bubble spinning forever.
    if (pending && state?.phase !== "downloading") {
      setPending(false);
    }
  }, [pending, state?.phase]);
  if (state?.phase === "ready") {
    return (
      <VoicePlayer
        url={state.url}
        durationMs={state.durationMs ?? durationMs}
        messageId={messageId}
        isOwn={isOwn}
        played={played}
        blocked={blocked}
        onPlayed={onPlayed}
        t={t}
        autoPlay={wantPlay.current}
        onAutoPlayConsumed={() => {
          wantPlay.current = false;
        }}
        onLoadError={onLoadError}
      />
    );
  }
  if (state?.phase === "failed") {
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
          <button
            className="ghost"
            type="button"
            onClick={() => {
              wantPlay.current = true;
              if (!isOwn && !played) {
                onPlayed();
              }
              setPending(true);
              onRetry();
            }}
          >
            {t.retry}
          </button>
        )}
      </div>
    );
  }
  const downloading = pending || state?.phase === "downloading";
  const active = state?.phase === "downloading" ? state : null;
  const percent =
    active && active.progress !== null
      ? `${Math.round(active.progress * 100)}%`
      : null;
  const stageLabel =
    active?.stage === "downloading"
      ? t.chat.mediaDownloading
      : active?.stage === "decrypting"
        ? t.chat.mediaDecrypting
        : active?.stage === "writing"
          ? t.chat.mediaWriting
          : null;
  const hint = percent
    ? t.chat.downloadProgress(percent)
    : (stageLabel ??
      (downloading ? t.chat.mediaDownloading : t.chat.voiceMessage));
  return (
    <button
      className="msg-voice"
      type="button"
      onClick={() => {
        if (blocked) {
          return;
        }
        wantPlay.current = true;
        if (!isOwn && !played) {
          onPlayed();
        }
        if (downloading) {
          return;
        }
        setPending(true);
        onDownload();
      }}
      disabled={blocked}
      aria-busy={downloading ? true : undefined}
    >
      {downloading ? (
        <span className="msg-voice-spin" aria-hidden="true" />
      ) : (
        <span className="msg-voice-play" aria-hidden="true">
          ▶
        </span>
      )}
      <span className="msg-voice-time mono">
        {formatVoiceDuration(durationMs)}
      </span>
      <span className="hint">{hint}</span>
    </button>
  );
}

/** Plays one local voice file: a tap buffers then plays, a tap while playing
 *  pauses (next tap resumes), and an ended clip shows a replay glyph that
 *  starts over from zero. Routing follows VoiceRouteSession. */
function VoicePlayer({
  url,
  durationMs,
  messageId,
  isOwn,
  played,
  blocked,
  onPlayed,
  t,
  autoPlay = false,
  onAutoPlayConsumed,
  onLoadError,
}: {
  url: string;
  durationMs: number;
  messageId: string;
  isOwn: boolean;
  played: boolean;
  blocked: boolean;
  onPlayed: () => void;
  t: Strings;
  autoPlay?: boolean;
  onAutoPlayConsumed?: () => void;
  onLoadError?: () => void;
}) {
  const voice = useVoiceUi();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const attempted = useRef(false);
  const reportedError = useRef(false);
  const failureReported = useRef(false);
  const markedPlayed = useRef(false);
  const mountedRef = useRef(true);
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  // UI first: the buffering surface appears on tap, before `play()` settles.
  const [status, setStatus] = useState<
    "idle" | "starting" | "playing" | "paused" | "ended" | "failed"
  >(autoPlay && !blocked ? "starting" : "idle");
  const [elapsed, setElapsed] = useState(0);
  const total = durationMs > 0 ? durationMs : 1;
  const fraction = Math.min(1, elapsed / total);
  const playing = status === "playing";
  const starting = status === "starting";
  // Synchronous guard for repeated taps while a play() promise is pending,
  // plus a generation token so an older play() rejection cannot clear a newer
  // attempt's guard.
  const playPending = useRef(false);
  const playAttempt = useRef(0);
  // Pause() calls we initiated while the element was playing; their queued
  // `pause` events must not be treated as a system audio interruption.
  const expectedSelfPause = useRef(0);
  // Only a play() authorized right before it may surface as playing; a browser
  // auto-resume on focus regain is re-paused and takes the interruption path.
  const playAuthorized = useRef(false);
  const pausedProgress = useRef<number | null>(null);
  function markSelfPause(audio: HTMLAudioElement | null) {
    if (audio && !audio.paused) {
      expectedSelfPause.current += 1;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    if (audioRef.current) {
      audioRef.current.muted = true;
    }
    return () => {
      mountedRef.current = false;
      const audio = audioRef.current;
      if (audio) {
        audio.muted = true;
        markSelfPause(audio);
        audio.pause();
        audio.currentTime = 0;
      }
      playAuthorized.current = false;
      pausedProgress.current = null;
      playAttempt.current += 1;
      playPending.current = false;
      const wasActive = voice.clearActive(messageId);
      if (wasActive) {
        voice.session.switchMessage();
      }
    };
    // The session and coordinator functions are stable for this mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One reporter for both an audio error and a rejected play(), so the
  // stale-copy fallback runs at most once. Bumping the attempt generation
  // first also drops any in-flight beginAttempt result before it can
  // overwrite the failed state; the re-entry flag makes an onError plus a
  // play() rejection report a single failure.
  function reportFailure() {
    if (failureReported.current) {
      return;
    }
    failureReported.current = true;
    playAttempt.current += 1;
    playPending.current = false;
    playAuthorized.current = false;
    pausedProgress.current = null;
    if (audioRef.current) {
      audioRef.current.muted = true;
    }
    voice.clearActive(messageId);
    setStatus("failed");
    voice.session.fail();
    if (!reportedError.current) {
      reportedError.current = true;
      onLoadError?.();
    }
  }

  // pause() while play() is still pending rejects that play() with
  // AbortError; it interrupts a start, it is not a load failure.
  function isInterruptedPlay(error: unknown) {
    return (
      typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "AbortError"
    );
  }

  function markPlayedOnce() {
    if (isOwn || played || markedPlayed.current) {
      return;
    }
    markedPlayed.current = true;
    onPlayed();
  }

  function registerActiveVoice() {
    voice.setActive({
      messageId,
      stop: () => {
        playAttempt.current += 1;
        playPending.current = false;
        attempted.current = false;
        const audio = audioRef.current;
        if (audio) {
          audio.muted = true;
          markSelfPause(audio);
          audio.pause();
          audio.currentTime = 0;
        }
        playAuthorized.current = false;
        pausedProgress.current = null;
        if (mountedRef.current) {
          setElapsed(0);
          setStatus("idle");
        }
      },
      pauseKeep: () => {
        playAttempt.current += 1;
        playPending.current = false;
        playAuthorized.current = false;
        const audio = audioRef.current;
        if (audio) {
          audio.muted = true;
          pausedProgress.current = audio.currentTime;
        }
        markSelfPause(audioRef.current);
        audioRef.current?.pause();
        if (mountedRef.current) {
          setStatus((current) =>
            current === "playing" || current === "starting"
              ? "paused"
              : current,
          );
        }
      },
    });
  }

  function startPlayback(audio: HTMLAudioElement, resume = false) {
    if (blockedRef.current) {
      return;
    }
    playAuthorized.current = false;
    audio.muted = true;
    const attempt = ++playAttempt.current;
    playPending.current = true;
    failureReported.current = false;
    setStatus("starting");
    markPlayedOnce();
    voice.stopOthers(messageId);
    registerActiveVoice();
    void (async () => {
      const result = await voice.session.beginAttempt({ resume });
      if (playAttempt.current !== attempt) {
        return;
      }
      if (!result.ok) {
        playPending.current = false;
        if (resume) {
          // A refused resume stays paused so progress and the manual route
          // survive until the user tries again.
          setStatus("paused");
        } else {
          setStatus("idle");
          voice.clearActive(messageId);
        }
        // Cold-start speaker-device mute is shown by the inline muted status
        // line only; a resumed attempt or a route failure still toasts once.
        if (
          result.hintKey &&
          (result.hintKey !== "chat.voiceMutedHint" || resume)
        ) {
          voice.showHint(result.hintKey);
        }
        return;
      }
      playAuthorized.current = true;
      pausedProgress.current = null;
      audio.muted = false;
      try {
        // A new play() clears any expected self-pause whose event was dropped.
        expectedSelfPause.current = 0;
        audio.play().then(
          () => {
            if (playAttempt.current === attempt) {
              playPending.current = false;
              voice.session.markPlaying();
            }
          },
          (error: unknown) => {
            if (playAttempt.current !== attempt) {
              return;
            }
            playPending.current = false;
            if (isInterruptedPlay(error)) {
              // A system pause during play() rejects it with AbortError before
              // any pause event may be dispatched; run the same interruption
              // path so a starting clip pauses in place and keeps progress.
              playAuthorized.current = false;
              pausedProgress.current = audio.currentTime;
              audio.muted = true;
              voice.session.handleAudioPaused();
              if (mountedRef.current) {
                setStatus((current) =>
                  current === "starting" ? "paused" : current,
                );
              }
              return;
            }
            reportFailure();
          },
        );
      } catch {
        playAuthorized.current = false;
        audio.muted = true;
        reportFailure();
      }
    })();
  }

  useEffect(() => {
    if (!autoPlay) {
      return;
    }
    onAutoPlayConsumed?.();
    const audio = audioRef.current;
    if (!audio) {
      return;
    }
    if (blockedRef.current) {
      setStatus("idle");
      return;
    }
    if (playPending.current) {
      return;
    }
    attempted.current = true;
    startPlayback(audio);
  }, [autoPlay]);

  function toggle() {
    if (starting || blockedRef.current) {
      return;
    }
    const audio = audioRef.current;
    if (!audio) {
      return;
    }
    if (status === "playing") {
      // Playing is always pausable, even if play() has not settled yet.
      playAttempt.current += 1;
      playPending.current = false;
      playAuthorized.current = false;
      audio.muted = true;
      pausedProgress.current = audio.currentTime;
      markSelfPause(audio);
      audio.pause();
      voice.session.pause();
      setStatus("paused");
      return;
    }
    if (playPending.current) {
      return;
    }
    attempted.current = true;
    const resume = status === "paused";
    if (status === "ended" || audio.ended || elapsed >= total) {
      audio.currentTime = 0;
      setElapsed(0);
    }
    if (status === "failed") {
      audio.currentTime = 0;
      setElapsed(0);
    }
    startPlayback(audio, resume);
  }

  async function toggleRoute() {
    if (blockedRef.current) {
      return;
    }
    const result = await voice.session.toggleRoute();
    if (result.hintKey) {
      voice.showHint(result.hintKey);
    }
  }

  const activeLocal = starting || playing;
  const externalVisible =
    activeLocal &&
    voice.snapshot.external !== "none" &&
    voice.snapshot.externalLineVisible;
  const mutedVisible =
    voice.snapshot.mutedHintKey !== null &&
    voice.snapshot.external === "none" &&
    (activeLocal || (status === "idle" && attempted.current));
  let statusText: string | null = null;
  if (status === "failed") {
    statusText = t.chat.voicePlaybackFailed;
  } else if (starting) {
    statusText = t.chat.buffering;
  } else if (externalVisible && voice.snapshot.externalLineKey) {
    statusText = voiceChatText(t, voice.snapshot.externalLineKey);
  } else if (mutedVisible && voice.snapshot.mutedHintKey) {
    statusText = voiceChatText(t, voice.snapshot.mutedHintKey);
  }
  const toggleVisible = activeLocal && !blocked && voice.snapshot.toggleVisible;
  const routeLabel = voiceChatText(t, voice.snapshot.toggleLabelKey);
  const speakerActive = voice.snapshot.togglePressed;
  const unplayed =
    !isOwn && !played && (status === "idle" || status === "ended");
  const playAriaLabel = playing
    ? t.chat.pause
    : starting
      ? t.chat.buffering
      : unplayed
        ? t.chat.voiceUnplayedAria
        : t.chat.play;

  return (
    <>
      <div className={`msg-voice${playing ? " playing" : ""}`}>
        <audio
          ref={audioRef}
          src={url}
          preload="metadata"
          onPlay={() => {
            if (playAuthorized.current) {
              playPending.current = false;
              setStatus("playing");
              return;
            }
            playAuthorized.current = false;
            const audio = audioRef.current;
            if (audio) {
              audio.muted = true;
              markSelfPause(audio);
              audio.pause();
              const pausedAt = pausedProgress.current;
              if (
                pausedAt !== null &&
                Math.abs(audio.currentTime - pausedAt) > 0.001
              ) {
                audio.currentTime = pausedAt;
                if (mountedRef.current) {
                  setElapsed(pausedAt * 1000);
                }
              }
            }
            voice.session.handleAudioPaused();
            setStatus((current) =>
              current === "playing" || current === "starting"
                ? "paused"
                : current,
            );
          }}
          onPause={() => {
            if (expectedSelfPause.current > 0) {
              expectedSelfPause.current -= 1;
              playAuthorized.current = false;
            } else {
              const audio = audioRef.current;
              if (audio && !audio.ended && !audio.error) {
                playAuthorized.current = false;
                pausedProgress.current = audio.currentTime;
                audio.muted = true;
                markSelfPause(audio);
                audio.pause();
                voice.session.handleAudioPaused();
              }
            }
            setStatus((current) =>
              current === "playing" || current === "starting"
                ? "paused"
                : current,
            );
          }}
          onEnded={() => {
            playAuthorized.current = false;
            pausedProgress.current = null;
            if (audioRef.current) {
              audioRef.current.muted = true;
            }
            setStatus("ended");
            setElapsed(0);
            voice.session.end();
            voice.clearActive(messageId);
          }}
          onError={() => {
            // A bad source also errors on preload; only a real attempt counts.
            if (attempted.current) {
              reportFailure();
            }
          }}
          onTimeUpdate={(event) =>
            setElapsed(event.currentTarget.currentTime * 1000)
          }
        />
        <button
          className="msg-voice-play"
          type="button"
          aria-label={playAriaLabel}
          disabled={starting || blocked}
          onClick={toggle}
        >
          {status === "starting" ? (
            <span className="msg-voice-spin" aria-hidden="true" />
          ) : status === "playing" ? (
            "❚❚"
          ) : status === "ended" ? (
            "↻"
          ) : (
            "▶"
          )}
        </button>
        <span className="msg-voice-bar" aria-hidden="true">
          <span style={{ width: `${Math.round(fraction * 100)}%` }} />
        </span>
        <span className="msg-voice-time mono">
          {playing || elapsed > 0
            ? formatVoiceDuration(elapsed)
            : formatVoiceDuration(durationMs)}
        </span>
        {toggleVisible ? (
          <button
            className="voice-route"
            type="button"
            aria-pressed={speakerActive}
            aria-label={routeLabel}
            title={routeLabel}
            disabled={blocked}
            onClick={() => void toggleRoute()}
          >
            {speakerActive ? <SpeakerIcon /> : <EarpieceIcon />}
          </button>
        ) : null}
      </div>
      {statusText ? (
        <span className="voice-status">{statusText}</span>
      ) : null}
    </>
  );
}
