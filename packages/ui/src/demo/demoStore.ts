import type {
  BlockedAddress,
  ConversationLocalDeleteResponse,
  ConversationMarkReadResponse,
  ConversationPreferenceResponse,
  ConversationSummary,
  MessageRequest,
  ReportSubmitResponse,
} from "@keel/contracts";

/**
 * Mirror of the contract's `AVATAR_POOL_SIZE`. Kept as a literal because a
 * value import from `@keel/contracts` would stop this module tree-shaking out
 * of production bundles (see the DCE test). The demo only needs ids that fall
 * inside the pool, so drift here cannot break rendering.
 */
const DEMO_AVATAR_POOL_SIZE = 144;

/**
 * Demo-package data. It lives entirely in the WebView: no kernel library, no
 * network, no messages command. Everything is namespaced under `keel-demo:`
 * so a reset can remove exactly this store and nothing else.
 *
 * The module is side-effect free at import time (no storage access until a
 * function runs), so a production bundle — where every import of it sits in a
 * `__KEEL_DEMO__ === true` branch — tree-shakes it away.
 */
export const DEMO_NAMESPACE = "keel-demo:";
// A literal, not `${DEMO_NAMESPACE}state`: esbuild cannot prove a template
// literal at module top level side-effect free, which would keep the whole
// module alive in a production bundle.
const STORAGE_KEY = "keel-demo:state";

/** Clearly fake addresses: they can never collide with a real kl1 identity. */
export const DEMO_PEERS = {
  alice: "demo:alice",
  bob: "demo:bob",
  carol: "demo:carol",
  dave: "demo:dave",
  erin: "demo:erin",
} as const;

// Literal on purpose: a module-level array built from DEMO_PEERS makes
// esbuild keep the whole module in production bundles (see STORAGE_KEY).
export const DEMO_REQUEST_PEERS = ["demo:carol", "demo:dave"] as const;

export function isDemoAddress(address: string): boolean {
  return address.startsWith("demo:");
}

interface DemoState {
  accepted: string[];
  blocked: { address: string; blockedAt: number }[];
  rejected: string[];
  reported: string[];
  pinned: string[];
  folded: string[];
  markedUnread: string[];
  hidden: string[];
}

/** Fresh demo world: two chats, two requests and one blocked peer. */
function seedState(): DemoState {
  return {
    accepted: [DEMO_PEERS.alice, DEMO_PEERS.bob],
    blocked: [{ address: DEMO_PEERS.erin, blockedAt: 1 }],
    rejected: [],
    reported: [],
    pinned: [],
    folded: [],
    markedUnread: [],
    hidden: [],
  };
}

function sanitize(raw: unknown): DemoState {
  const base = seedState();
  if (typeof raw !== "object" || raw === null) {
    return base;
  }
  const value = raw as Partial<DemoState>;
  const strings = (input: unknown): string[] =>
    Array.isArray(input)
      ? input.filter((item): item is string => typeof item === "string")
      : [];
  const blocked = Array.isArray(value.blocked)
    ? value.blocked.filter(
        (item): item is { address: string; blockedAt: number } =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as { address?: unknown }).address === "string",
      )
    : base.blocked;
  return {
    accepted: strings(value.accepted),
    blocked,
    rejected: strings(value.rejected),
    reported: strings(value.reported),
    pinned: strings(value.pinned),
    folded: strings(value.folded),
    markedUnread: strings(value.markedUnread),
    hidden: strings(value.hidden),
  };
}

let memory: DemoState | null = null;
// Marked pure so a production bundle, where nothing imports a live demo
// store reference, can drop this module entirely.
const listeners = /* @__PURE__ */ new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadDemoState(): DemoState {
  if (memory !== null) {
    return memory;
  }
  const raw = storage()?.getItem(STORAGE_KEY);
  if (!raw) {
    memory = seedState();
    return memory;
  }
  try {
    memory = sanitize(JSON.parse(raw));
  } catch {
    memory = seedState();
  }
  return memory;
}

function save(state: DemoState): void {
  memory = state;
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Quota or a disabled storage: the in-memory world still works.
  }
  for (const listener of [...listeners]) {
    listener();
  }
}

export function subscribeDemo(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function without(list: string[], address: string): string[] {
  return list.filter((item) => item !== address);
}

/** Stable per-peer pick so a block/unblock never shifts other rows' art. */
export function demoAvatarId(address: string): number {
  let hash = 0;
  for (let index = 0; index < address.length; index += 1) {
    hash = (hash * 31 + address.charCodeAt(index)) % DEMO_AVATAR_POOL_SIZE;
  }
  return hash;
}

export function demoConversations(): ConversationSummary[] {
  const state = loadDemoState();
  const blocked = new Set(state.blocked.map((row) => row.address));
  const now = Date.now();
  const hidden = new Set(state.hidden);
  return state.accepted
    .filter((address) => !blocked.has(address) && !hidden.has(address))
    .map((address, index) => {
      const pinned = state.pinned.includes(address);
      const folded = !pinned && state.folded.includes(address);
      const markedUnread = state.markedUnread.includes(address);
      return {
        address,
        // The demo has no read path, so a seeded unread would stick forever.
        unread: 0,
        lastMessageAt: now - (index + 1) * 60_000,
        relation: "accepted" as const,
        // No kernel here: a stable address-based pick stands in for the derived
        // default so the row still renders real artwork.
        peerAvatarId: demoAvatarId(address),
        peerAvatarSource: "derived" as const,
        ...(pinned ? { pinned: true } : {}),
        ...(folded ? { folded: true } : {}),
        ...(markedUnread ? { markedUnread: true } : {}),
      };
    });
}

/**
 * Mirrors packages/contracts/src/spamFilter.ts without importing it, so the
 * demo store stays tree-shakeable in production builds. The shared vector set
 * in delayedDecryptDev.test.ts locks this copy to the canonical matcher.
 */
function demoSpamPreview(preview: string): boolean {
  const text = preview.trim().toLowerCase();
  if (!text) {
    return false;
  }
  const keywords = ["gift card", "casino", "crypto giveaway", "礼品卡", "刷单", "博彩"];
  if (keywords.some((keyword) => text.includes(keyword))) {
    return true;
  }
  const domains = ["bit.ly"];
  const hostname = /(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}/g;
  return (text.match(hostname) ?? []).some((host) =>
    domains.some((domain) => host === domain || host.endsWith(`.${domain}`)),
  );
}

let lastRequestPreviews: { carol: string; dave: string } | null = null;

export function demoRequests(previews: {
  carol: string;
  dave: string;
}): MessageRequest[] {
  lastRequestPreviews = { carol: previews.carol, dave: previews.dave };
  const state = loadDemoState();
  const hidden = new Set([
    ...state.accepted,
    ...state.rejected,
    ...state.blocked.map((row) => row.address),
  ]);
  const now = Date.now();
  return DEMO_REQUEST_PEERS.filter((peer) => !hidden.has(peer)).map((peer, index) => {
    const id = `${DEMO_NAMESPACE}request:${peer}`;
    const preview = peer === DEMO_PEERS.carol ? previews.carol : previews.dave;
    return {
      id,
      peer,
      receivedAt: now - (index + 1) * 120_000,
      preview,
      previewMessageId: id,
      filtered: demoSpamPreview(preview),
      peerAvatarId: demoAvatarId(peer),
    };
  });
}

/**
 * Reveals a demo request preview by the same previewMessageId the request
 * card shows. Returns null for non-demo peers, hidden/accepted rows and
 * mismatched ids so the dev core can map them to NOT_FOUND.
 */
export function demoRequestReveal(
  address: string,
  messageId: string,
): { id: string; kind: "text"; text: string } | null {
  if (!isDemoAddress(address) || lastRequestPreviews === null) {
    return null;
  }
  const row = demoRequests(lastRequestPreviews).find(
    (request) =>
      request.peer === address &&
      request.previewMessageId === messageId &&
      typeof request.preview === "string",
  );
  if (!row || typeof row.preview !== "string") {
    return null;
  }
  return { id: messageId, kind: "text", text: row.preview };
}

export function demoBlocked(): BlockedAddress[] {
  return loadDemoState().blocked.map((row) => ({
    address: row.address,
    blockedAt: row.blockedAt,
  }));
}

function demoPreferenceResponse(
  state: DemoState,
  address: string,
): ConversationPreferenceResponse {
  const pinned = state.pinned.includes(address);
  return {
    address,
    pinned,
    folded: !pinned && state.folded.includes(address),
    markedUnread: state.markedUnread.includes(address),
  };
}

export function demoConversationPinSet(
  address: string,
  pinned: boolean,
): ConversationPreferenceResponse {
  const state = loadDemoState();
  const next: DemoState = {
    ...state,
    pinned: pinned
      ? [...new Set([...state.pinned, address])]
      : without(state.pinned, address),
    folded: pinned ? without(state.folded, address) : state.folded,
  };
  save(next);
  return demoPreferenceResponse(next, address);
}

export function demoConversationFoldSet(
  address: string,
  folded: boolean,
): ConversationPreferenceResponse {
  const state = loadDemoState();
  const next: DemoState = {
    ...state,
    folded: folded
      ? [...new Set([...state.folded, address])]
      : without(state.folded, address),
    pinned: folded ? without(state.pinned, address) : state.pinned,
  };
  save(next);
  return demoPreferenceResponse(next, address);
}

export function demoConversationMarkedUnreadSet(
  address: string,
  markedUnread: boolean,
): ConversationPreferenceResponse {
  const state = loadDemoState();
  const next: DemoState = {
    ...state,
    markedUnread: markedUnread
      ? [...new Set([...state.markedUnread, address])]
      : without(state.markedUnread, address),
  };
  save(next);
  return demoPreferenceResponse(next, address);
}

export function demoConversationMarkRead(
  address: string,
): ConversationMarkReadResponse {
  const state = loadDemoState();
  save({ ...state, markedUnread: without(state.markedUnread, address) });
  return { address, unread: 0 };
}

export function demoConversationLocalDelete(
  address: string,
): ConversationLocalDeleteResponse {
  const state = loadDemoState();
  save({
    ...state,
    pinned: without(state.pinned, address),
    folded: without(state.folded, address),
    markedUnread: without(state.markedUnread, address),
    hidden: [...new Set([...state.hidden, address])],
  });
  return { address };
}

export function demoAccept(peer: string): void {
  const state = loadDemoState();
  save({
    ...state,
    accepted: [...new Set([...state.accepted, peer])],
    rejected: without(state.rejected, peer),
  });
}

export function demoReject(peer: string): void {
  const state = loadDemoState();
  // Reject is reject-and-block, same as the real request flow.
  save({
    ...state,
    rejected: [...new Set([...state.rejected, peer])],
    blocked: [...state.blocked, { address: peer, blockedAt: Date.now() }],
  });
}

export function demoBlock(address: string): void {
  const state = loadDemoState();
  if (state.blocked.some((row) => row.address === address)) {
    return;
  }
  // The accepted list is left alone: blocking only hides the row, so
  // unblocking in the demo restores the conversation.
  save({
    ...state,
    blocked: [...state.blocked, { address, blockedAt: Date.now() }],
  });
}

export function demoUnblock(address: string): void {
  const state = loadDemoState();
  save({ ...state, blocked: state.blocked.filter((row) => row.address !== address) });
}

export function demoReport(peer: string): void {
  const state = loadDemoState();
  save({ ...state, reported: [...new Set([...state.reported, peer])] });
}

export function demoReported(peer: string): boolean {
  return loadDemoState().reported.includes(peer);
}

/** Local stand-in for the report contract: marks the peer, touches nothing. */
export function demoSubmitReport(peer: string): ReportSubmitResponse {
  demoReport(peer);
  return { reportId: `${DEMO_NAMESPACE}report:${peer}`, receivedAt: Date.now() };
}

/** Reset keeps the demo package itself: the seed world comes back. */
export function resetDemoData(): void {
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing persisted; the in-memory reset below still applies.
  }
  save(seedState());
}
