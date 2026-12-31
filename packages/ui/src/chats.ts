import {
  isKnownMessageKind,
  type ConversationPreferenceResponse,
  type ConversationSummary,
  type Message,
  type MessageStatus,
  type Relation,
} from "@keel/contracts";

/**
 * Brand-facing display form: addresses render as one uppercase run. The
 * kernel prefix (`kl1…`) uppercases to `KL1…` on its own; no mapping.
 */
export function displayAddress(address: string): string {
  return address.toUpperCase();
}

/**
 * Short form used when no nickname is available: profiles are not part of
 * CH-00 yet, so the row title falls back to this.
 */
export function shortAddress(address: string): string {
  const display = displayAddress(address);
  return display.length > 22
    ? `${display.slice(0, 12)}…${display.slice(-5)}`
    : display;
}

/**
 * Row and header title: the peer's nickname when one arrived with a message,
 * otherwise the shortened uppercase address. A nickname that trims to nothing
 * counts as absent.
 */
export function peerTitle(nickname: string | undefined, address: string): string {
  const name = typeof nickname === "string" ? nickname.trim() : "";
  return name ? name : shortAddress(address);
}

/**
 * The peer's nickname for places that display it alongside the short address.
 * A nickname that trims to nothing, or that equals the full/short address in
 * any letter case, counts as absent (never render an address as a nickname).
 */
export function peerDisplayName(
  nickname: string | undefined,
  address: string,
): string | null {
  const name = nickname?.trim();
  if (!name) {
    return null;
  }
  const lowered = name.toLowerCase();
  if (
    lowered === displayAddress(address).toLowerCase() ||
    lowered === shortAddress(address).toLowerCase()
  ) {
    return null;
  }
  return name;
}

/**
 * Title for list rows, the chat header and identity cards: the peer's local
 * note when it trims to something (even when it happens to equal the address,
 * since a note is user-authored), otherwise peerTitle's nickname → address
 * rule.
 */
export function peerDisplayTitle(
  note: string | undefined,
  nickname: string | undefined,
  address: string,
): string {
  const text = typeof note === "string" ? note.trim() : "";
  return text ? text : peerTitle(nickname, address);
}

/**
 * Whether the secondary short-address line is shown under the title: only
 * when the title came from a note or a valid nickname, never for the plain
 * address fallback. Decided by source instead of comparing strings, so a
 * note that looks like an address still counts as a note.
 */
export function peerTitleShowsAddress(
  note: string | undefined,
  nickname: string | undefined,
  address: string,
): boolean {
  if (typeof note === "string" && note.trim()) {
    return true;
  }
  return peerDisplayName(nickname, address) !== null;
}

/** Row and tab badges cap at 99+ (2026-12-08 product decision). */
export function unreadLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/** Which list group an accepted conversation belongs to. Pending rows stay
 * in the normal group; pin wins over fold only for malformed summaries. */
export type ConversationGroup = "pinned" | "normal" | "folded";

export function conversationGroup(
  conversation: Pick<ConversationSummary, "relation" | "pinned" | "folded">,
): ConversationGroup {
  if (conversation.relation !== "accepted") {
    return "normal";
  }
  if (conversation.pinned === true) {
    return "pinned";
  }
  if (conversation.folded === true) {
    return "folded";
  }
  return "normal";
}

export type ConversationRowState = "realUnread" | "markedUnread" | "read";

/**
 * Row emphasis: a real kernel unread always wins over the local manual mark,
 * matching the rule that a new message replaces a manual unread marker.
 */
export function conversationRowState(
  conversation: Pick<ConversationSummary, "unread" | "markedUnread">,
): ConversationRowState {
  if (conversationUnread(conversation.unread) > 0) {
    return "realUnread";
  }
  return conversation.markedUnread === true ? "markedUnread" : "read";
}

/**
 * The one source for the Chats tab badge: pending requests plus non-folded
 * conversations' unread counts. Folded unread counts only in the folded group
 * header, so folding a chat removes it from the tab badge.
 */
export function totalUnread(
  conversations: readonly ConversationSummary[],
  requestCount: number,
): number {
  return conversations.reduce(
    (total, conversation) =>
      conversationGroup(conversation) === "folded"
        ? total
        : total + conversationUnread(conversation.unread),
    conversationUnread(requestCount),
  );
}

/** Aggregate real unread inside the folded group (manual marks never count). */
export function foldedUnreadCount(
  conversations: readonly ConversationSummary[],
): number {
  return conversations.reduce(
    (total, conversation) =>
      conversationGroup(conversation) === "folded"
        ? total + conversationUnread(conversation.unread)
        : total,
    0,
  );
}

/**
 * Badge/read count with a degraded summary in mind: a missing, non-finite or
 * negative value counts as zero rather than poisoning the row or tab total.
 */
export function conversationUnread(unread: unknown): number {
  return typeof unread === "number" && Number.isFinite(unread) && unread > 0
    ? Math.trunc(unread)
    : 0;
}

/**
 * Keyboard equivalent of the message context menu: the dedicated Context Menu
 * key, or Shift+F10. Enter is left alone for the media viewer.
 */
export function isMessageMenuKey(
  event: Pick<KeyboardEvent, "key" | "shiftKey">,
): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}

/**
 * Main-list second line under the encrypted-chat rule: an unread row shows
 * the fixed "New message" label, a read row shows nothing at all. Message
 * content and snippets never reach the list.
 */
export function conversationSubtitle(
  unread: number,
  newMessageLabel: string,
): string {
  return unread > 0 ? newMessageLabel : "";
}

export interface ConversationRowLabels {
  newMessage: string;
  markedUnread: string;
}

/** Second line for the list row: fixed unread copy or the manual-unread mark. */
export function conversationRowSubtitle(
  conversation: Pick<ConversationSummary, "unread" | "markedUnread">,
  labels: ConversationRowLabels,
): string {
  const state = conversationRowState(conversation);
  if (state === "realUnread") {
    return labels.newMessage;
  }
  if (state === "markedUnread") {
    return labels.markedUnread;
  }
  return "";
}

/**
 * A requested conversation whose last message expired shows the expired
 * request badge instead of Pending. Only this list-level state is derived;
 * delivery status never appears on conversation rows.
 */
export function isRequestExpired(
  conversation: Pick<ConversationSummary, "relation" | "lastMessageStatus">,
): boolean {
  // A degraded summary (last message tombstoned, so status is missing/None)
  // stays non-expired: only the kernel's explicit expired status shows the
  // expired badge; the row falls back to its pending state without inventing
  // unread counts or events.
  return (
    conversation.relation === "requested" &&
    conversation.lastMessageStatus === "expired"
  );
}

export type MessageBodyKind =
  | "undecodable"
  | "unknown"
  | "attachment"
  | "text"
  | "empty";

/**
 * What a chat row should render. An undecodable placeholder wins over
 * everything else, then unknown kinds (even when the row carries text or
 * attachments): neither is content the client may show. A missing kind means
 * `"text"` (rows stored by an older core).
 */
export function messageBodyKind(
  message: Pick<Message, "kind" | "text" | "attachments" | "undecodable">,
): MessageBodyKind {
  if (message.undecodable === true) {
    return "undecodable";
  }
  if (!isKnownMessageKind(message.kind ?? "text")) {
    return "unknown";
  }
  if (message.attachments && message.attachments.length > 0) {
    return "attachment";
  }
  return message.text ? "text" : "empty";
}

export interface RequestCardLabels {
  newRequest: string;
  filtered: string;
}

/**
 * Whether the pending request has expired: only our newest outgoing message
 * decides, so a later inbound message cannot mask the expiry. Expiry unlocks
 * the composer and turns the next send into a fresh request.
 */
export function outgoingRequestExpired(
  relation: Relation,
  messages: readonly Pick<Message, "direction" | "status">[],
): boolean {
  if (relation !== "requested") {
    return false;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].direction === "out") {
      return messages[index].status === "expired";
    }
  }
  return false;
}

/**
 * Only an effective block or a still-pending request locks the composer.
 * `rejected` only means the previous request was not delivered and may be
 * retried immediately.
 */
export function composerLocked(
  relation: Relation,
  requestExpired: boolean,
): boolean {
  if (relation === "blocked") {
    return true;
  }
  return relation === "requested" && !requestExpired;
}

/**
 * C4 minimal classification (contract has no ConversationSummary.failureKind):
 * a non-accepted/non-requested conversation whose newest message failed is an
 * undelivered request conversation. Accepted rows never show delivery state,
 * and ordinary requested rows keep their pending/expired behavior.
 */
export function isUndeliveredRequestConversation(
  conversation: Pick<ConversationSummary, "relation" | "lastMessageStatus">,
): boolean {
  return (
    conversation.relation !== "accepted" &&
    conversation.relation !== "requested" &&
    conversation.lastMessageStatus === "failed"
  );
}

export interface ConversationRequestLabels {
  pending: string;
  expired: string;
  failed: string;
}

/** Row-level request badge copy; accepted rows always return "". */
export function conversationRequestState(
  conversation: Pick<ConversationSummary, "relation" | "lastMessageStatus">,
  labels: ConversationRequestLabels,
): string {
  if (conversation.relation === "accepted") {
    return "";
  }
  if (conversation.relation === "requested") {
    return isRequestExpired(conversation) ? labels.expired : labels.pending;
  }
  return isUndeliveredRequestConversation(conversation) ? labels.failed : "";
}

export type ChatNotice = "none" | "pending" | "expired" | "rejected" | "blocked";

/** Top-of-chat banner state; rejected gets its neutral not-delivered copy. */
export function chatNoticeState(
  relation: Relation,
  requestExpired: boolean,
): ChatNotice {
  switch (relation) {
    case "requested":
      return requestExpired ? "expired" : "pending";
    case "rejected":
    case "blocked":
      return relation;
    default:
      return "none";
  }
}

/**
 * Request-card body: the locally decrypted preview when the core stored one,
 * the fixed "new request" copy otherwise, and the local filter notice while
 * the card is folded — a filtered card never shows its content.
 */
export function requestCardBody(
  preview: string | null | undefined,
  labels: RequestCardLabels,
  filtered: boolean,
): string {
  if (filtered) {
    return labels.filtered;
  }
  const text = preview?.trim();
  return text ? text : labels.newRequest;
}

/** Most recent activity first; rows without a usable timestamp sink to the bottom. */
export function sortConversations(
  conversations: readonly ConversationSummary[],
): ConversationSummary[] {
  return [...conversations].sort((a, b) => activityOf(b) - activityOf(a));
}

export interface ConversationGroups {
  pinned: ConversationSummary[];
  normal: ConversationSummary[];
  folded: ConversationSummary[];
}

/** Pinned → normal → folded, each group activity-sorted; empty groups stay empty. */
export function groupConversations(
  conversations: readonly ConversationSummary[],
): ConversationGroups {
  const pinned: ConversationSummary[] = [];
  const normal: ConversationSummary[] = [];
  const folded: ConversationSummary[] = [];
  for (const conversation of conversations) {
    const group = conversationGroup(conversation);
    if (group === "pinned") {
      pinned.push(conversation);
    } else if (group === "folded") {
      folded.push(conversation);
    } else {
      normal.push(conversation);
    }
  }
  return {
    pinned: sortConversations(pinned),
    normal: sortConversations(normal),
    folded: sortConversations(folded),
  };
}

/** Local optimistic preference updates; pin and fold clear each other. */
export function pinConversation(
  conversation: ConversationSummary,
  pinned: boolean,
): ConversationSummary {
  return {
    ...conversation,
    pinned,
    ...(pinned ? { folded: false } : {}),
  };
}

export function foldConversation(
  conversation: ConversationSummary,
  folded: boolean,
): ConversationSummary {
  return {
    ...conversation,
    folded,
    ...(folded ? { pinned: false } : {}),
  };
}

export function markConversationUnread(
  conversation: ConversationSummary,
  markedUnread: boolean,
): ConversationSummary {
  return { ...conversation, markedUnread };
}

export function applyConversationPreferences(
  conversation: ConversationSummary,
  preference: ConversationPreferenceResponse,
): ConversationSummary {
  return {
    ...conversation,
    pinned: preference.pinned,
    folded: preference.folded,
    markedUnread: preference.markedUnread,
  };
}

export function applyConversationMarkRead(
  conversation: ConversationSummary,
  unread: number,
): ConversationSummary {
  return {
    ...conversation,
    unread: conversationUnread(unread),
    markedUnread: false,
  };
}

export interface ConversationOptimism {
  patch?: Partial<
    Pick<
      ConversationSummary,
      "pinned" | "folded" | "markedUnread" | "unread"
    >
  >;
  removed?: boolean;
}

/** Canonical conversation key: trim surrounding whitespace, then lowercase. */
export function conversationAddressKey(address: string): string {
  return address.trim().toLowerCase();
}

/**
 * Drops duplicate conversations by canonical address, keeping the first row
 * and the original order. Input rows are not mutated.
 */
export function dedupeConversationsByAddress(
  conversations: readonly ConversationSummary[],
): ConversationSummary[] {
  const seen = new Set<string>();
  const next: ConversationSummary[] = [];
  for (const conversation of conversations) {
    const key = conversationAddressKey(conversation.address);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    next.push(conversation);
  }
  return next;
}

/** Counts distinct canonical conversation keys without exposing addresses. */
export function conversationCanonicalKeyCount(
  conversations: readonly ConversationSummary[],
): number {
  return new Set(
    conversations.map((conversation) =>
      conversationAddressKey(conversation.address),
    ),
  ).size;
}

/**
 * Re-applies in-flight optimistic mutations over a fresh kernel list so a
 * background refresh cannot flash the old row state before the command lands.
 */
export function applyConversationOptimism(
  conversations: readonly ConversationSummary[],
  optimism: ReadonlyMap<string, ConversationOptimism>,
): ConversationSummary[] {
  if (optimism.size === 0) {
    return [...conversations];
  }
  const next: ConversationSummary[] = [];
  for (const conversation of conversations) {
    const entry = optimism.get(conversationAddressKey(conversation.address));
    if (entry?.removed) {
      continue;
    }
    next.push(entry?.patch ? { ...conversation, ...entry.patch } : conversation);
  }
  return next;
}

function activityOf(conversation: ConversationSummary): number {
  const value = conversation.lastMessageAt;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Same-day rows show the clock time, older rows the month and day, and other
 * years the full date. An absent timestamp renders nothing.
 */
export function formatConversationTime(
  nowMs: number,
  atMs: number | undefined,
  locale: string,
): string {
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs <= 0) {
    return "";
  }
  const now = new Date(nowMs);
  const at = new Date(atMs);
  if (Number.isNaN(at.getTime())) {
    return "";
  }
  if (
    now.getFullYear() === at.getFullYear() &&
    now.getMonth() === at.getMonth() &&
    now.getDate() === at.getDate()
  ) {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
    }).format(at);
  }
  if (now.getFullYear() === at.getFullYear()) {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    }).format(at);
  }
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(at);
}

export interface MergeMessagesOptions {
  /** Rows deleted by expiry since they were loaded; always dropped. */
  expiredIds?: ReadonlySet<string>;
  /** Whether an older page exists; an empty final page clears persisted rows. */
  hasMore?: boolean;
}

/** Receipt statuses kept until the conversation or unlock session changes. */
export type ReceiptOverlay = ReadonlyMap<string, MessageStatus>;

function isTerminalReceiptStatus(status: MessageStatus): boolean {
  return status === "delivered" || status === "expired";
}

/**
 * Applies one status without downgrading a terminal `delivered`/`expired`
 * state; every other state can move forward (for example `sent` → `delivered`
 * or `sent` → `failed`).
 */
export function mergeReceiptStatus(
  current: MessageStatus | undefined,
  incoming: MessageStatus,
): MessageStatus {
  if (current !== undefined && isTerminalReceiptStatus(current)) {
    return current;
  }
  return incoming;
}

/**
 * Records a receipt in the minimal id→status overlay. Terminal states are
 * first-wins so concurrent or repeated receipts cannot downgrade the row, and
 * an unchanged update keeps the same map instance.
 */
export function recordReceiptStatus(
  overlay: ReceiptOverlay,
  messageId: string,
  status: MessageStatus,
): ReceiptOverlay {
  if (!messageId) {
    return overlay;
  }
  const current = overlay.get(messageId);
  const nextStatus = mergeReceiptStatus(current, status);
  if (current === nextStatus) {
    return overlay;
  }
  const next = new Map(overlay);
  next.set(messageId, nextStatus);
  return next;
}

/** Drops one id from the overlay; an absent id keeps the same map instance. */
export function forgetReceiptStatus(
  overlay: ReceiptOverlay,
  messageId: string,
): ReceiptOverlay {
  if (!messageId || !overlay.has(messageId)) {
    return overlay;
  }
  const next = new Map(overlay);
  next.delete(messageId);
  return next;
}

/**
 * Paints receipt statuses over a message list without mutating rows. Rows
 * absent from the overlay, or whose status is already terminal, are kept;
 * an unchanged result keeps the original array instance.
 */
export function applyReceiptOverlay(
  messages: Message[],
  overlay: ReceiptOverlay,
): Message[] {
  if (overlay.size === 0) {
    return messages;
  }
  let changed = false;
  const next = messages.map((message) => {
    const overlayStatus = overlay.get(message.id);
    if (overlayStatus === undefined) {
      return message;
    }
    const status = mergeReceiptStatus(message.status, overlayStatus);
    if (status === message.status) {
      return message;
    }
    changed = true;
    return { ...message, status };
  });
  return changed ? next : messages;
}

/**
 * Merges a freshly fetched newest page into the loaded history: rows present
 * in both take the page's values, rows only in the page are appended in page
 * order (ascending), and older loaded rows outside the newest page's localSeq
 * window are kept. Rows inside the window that the page no longer contains
 * are dropped, as are expired ids; an empty final page clears persisted rows
 * while optimistic rows without a localSeq survive. `hasMore` only affects the
 * empty-page branch: a non-empty page always prunes by the minPageSeq window.
 */
export function mergeMessages(
  current: Message[],
  page: Message[],
  options: MergeMessagesOptions = {},
): Message[] {
  const { expiredIds, hasMore } = options;
  const latest = new Map(page.map((message) => [message.id, message]));
  let minPageSeq: number | null = null;
  for (const message of page) {
    if (
      typeof message.localSeq === "number" &&
      (minPageSeq === null || message.localSeq < minPageSeq)
    ) {
      minPageSeq = message.localSeq;
    }
  }
  const pageEmpty = page.length === 0;
  const merged: Message[] = [];
  const known = new Set<string>();
  for (const message of current) {
    if (expiredIds?.has(message.id)) {
      continue;
    }
    const seq =
      typeof message.localSeq === "number" ? message.localSeq : null;
    if (seq !== null) {
      if (pageEmpty) {
        if (hasMore === false) {
          continue;
        }
      } else if (
        minPageSeq !== null &&
        seq >= minPageSeq &&
        !latest.has(message.id)
      ) {
        continue;
      }
    }
    merged.push(latest.get(message.id) ?? message);
    known.add(message.id);
  }
  for (const message of page) {
    if (expiredIds?.has(message.id) || known.has(message.id)) {
      continue;
    }
    merged.push(message);
    known.add(message.id);
  }
  return merged;
}

/**
 * Prepends an older page (ascending, already oldest-first) to the loaded
 * history, dropping rows the list already holds. Rows keep their loaded
 * values; the older page only contributes ids that are new.
 */
export function mergeOlderMessages(
  current: Message[],
  page: Message[],
  options: Pick<MergeMessagesOptions, "expiredIds"> = {},
): Message[] {
  const expiredIds = options.expiredIds;
  const hasExpired =
    expiredIds !== undefined &&
    current.some((message) => expiredIds.has(message.id));
  const kept = hasExpired
    ? current.filter((message) => !expiredIds.has(message.id))
    : current;
  const known = new Set(kept.map((message) => message.id));
  const older = page.filter(
    (message) => !known.has(message.id) && !expiredIds?.has(message.id),
  );
  if (older.length > 0) {
    return [...older, ...kept];
  }
  return kept !== current ? kept : current;
}

/** Clock time for a message bubble; empty when the timestamp is unusable. */
export function formatMessageTime(atMs: number, locale: string): string {
  if (!Number.isFinite(atMs) || atMs <= 0) {
    return "";
  }
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(atMs));
}

/** Absolute date + time for the message details page (same style as reports). */
export function formatMessageDetailsTime(
  atMs: number,
  locale: string,
): string {
  if (!Number.isFinite(atMs) || atMs <= 0) {
    return "";
  }
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(atMs));
}

/**
 * UUID v4 idempotency key for `message_send`. Returns null when the runtime
 * has no crypto: minting a guessable key would defeat server-side dedupe, so
 * the caller must fail the attempt instead.
 */
export function newClientId(): string | null {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return null;
}

export type ConversationListPhase =
  | "session"
  | "loading"
  | "error"
  | "ready"
  | "empty";

/**
 * Failed row actions restore the folded group's expanded state only when the
 * row belonged to that group when the expansion was captured.
 */
export function shouldRestoreFoldExpansion(
  wasExpanded: boolean,
  conversation: Pick<ConversationSummary, "relation" | "pinned" | "folded">,
): boolean {
  return wasExpanded && conversationGroup(conversation) === "folded";
}

/**
 * Keeps the list phase aligned with the row count after optimistic deletion
 * and failure rollback. Loader-owned phases stay untouched.
 */
export function chatsPhaseForCount(
  phase: ConversationListPhase,
  count: number,
): ConversationListPhase {
  if (phase !== "ready" && phase !== "empty") {
    return phase;
  }
  return count > 0 ? "ready" : "empty";
}

/**
 * Pending push-wake state machine for the Chats list. A wake that arrives
 * while the list is still loading/session/error is remembered and replayed
 * once after the list reaches `ready` or `empty`; logout/ended/unmount clears
 * it without a refresh.
 */
export function isPushWakeReadyPhase(phase: string): boolean {
  return phase === "ready" || phase === "empty";
}

/**
 * The Chats list is interactive enough for a strong prompt only when its tab
 * root is actually active and the list finished its cold-start/session load
 * (ready or empty). Loading, session, error and ended screens stay quiet.
 */
export function isChatsSurfaceReady(surfaceActive: boolean, phase: string): boolean {
  return surfaceActive && (phase === "ready" || phase === "empty");
}

export type PendingPushWakeResult = "none" | "wait" | "clear" | "refresh";

export function nextPendingPushWake(input: {
  pending: boolean;
  phase: string;
  mounted: boolean;
  signedIn: boolean;
  ended: boolean;
}): PendingPushWakeResult {
  if (!input.pending) {
    return "none";
  }
  if (!input.mounted || !input.signedIn || input.ended) {
    return "clear";
  }
  if (!isPushWakeReadyPhase(input.phase)) {
    return "wait";
  }
  return "refresh";
}
