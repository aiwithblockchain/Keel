import {
  isKnownMessageKind,
  type ConversationSummary,
  type Message,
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

/** Row and tab badges cap at 99+ (2026-12-08 product decision). */
export function unreadLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/**
 * The one source for the Chats tab badge: pending requests plus every
 * conversation's unread count. The list rows read the same conversations, so
 * a refresh clears both together.
 */
export function totalUnread(
  conversations: readonly ConversationSummary[],
  requestCount: number,
): number {
  return conversations.reduce(
    (total, conversation) => total + conversationUnread(conversation.unread),
    conversationUnread(requestCount),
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

/** The composer locks until acceptance, or permanently once rejected/blocked. */
export function composerLocked(
  relation: Relation,
  requestExpired: boolean,
): boolean {
  if (relation === "blocked" || relation === "rejected") {
    return true;
  }
  return relation === "requested" && !requestExpired;
}

export type ChatNotice = "none" | "pending" | "expired" | "rejected" | "blocked";

/** Top-of-chat banner state; rejected gets its own neutral copy. */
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
