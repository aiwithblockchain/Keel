import type { CoreClient } from "@keel/contracts";

import { plaintextCache, type PlaintextCache } from "./plaintextCache.ts";

export interface DelayedDecryptLifecycleOptions {
  cache?: PlaintextCache;
  /** Called after the cache is cleared on hard lock. */
  onLocked?: () => void;
  /** Called after the cache is cleared on soft lock. */
  onSoftLocked?: () => void;
  /** Called after the cache is cleared when the session signs out/ends. */
  onSessionEnded?: () => void;
  onMessagesExpired?: (messageIds: readonly string[]) => void;
  onRelationUpdated?: () => void;
  onRequestUpdated?: () => void;
}

/**
 * Single subscription point for delayed-decrypt cache lifecycle events.
 *
 * Lock events clear the cache before invoking callbacks so no clear-frame
 * paints cached plaintext; logout/session end clears everything; expiry
 * removes only the tombstoned ids. Relation/request updates never clear
 * revealed conversations by themselves; the pages reconcile after refetch.
 */
export function bindDelayedDecryptLifecycle(
  core: Pick<CoreClient, "subscribeUiEvent">,
  options: DelayedDecryptLifecycleOptions = {},
): () => void {
  const cache = options.cache ?? plaintextCache;
  const stops = [
    core.subscribeUiEvent("app-locked", () => {
      cache.clearAll();
      options.onLocked?.();
    }),
    core.subscribeUiEvent("soft-locked", () => {
      cache.clearAll();
      options.onSoftLocked?.();
    }),
    core.subscribeUiEvent("session-updated", (payload) => {
      if (!payload.loggedIn) {
        cache.clearAll();
        options.onSessionEnded?.();
      }
    }),
    core.subscribeUiEvent("messages-expired", (payload) => {
      cache.clearMessages(payload.messageIds);
      options.onMessagesExpired?.(payload.messageIds);
    }),
    core.subscribeUiEvent("relation-updated", () => {
      options.onRelationUpdated?.();
    }),
    core.subscribeUiEvent("request-updated", () => {
      options.onRequestUpdated?.();
    }),
  ];
  return () => {
    for (const stop of stops) {
      stop();
    }
  };
}

/** Call after a local-conversation deletion succeeds. */
export function clearPeerOnLocalDelete(
  address: string,
  cache: PlaintextCache = plaintextCache,
): void {
  cache.clearPeer(address);
}

/** Call after a block or report-and-block succeeds. */
export function clearPeerOnBlock(
  address: string,
  cache: PlaintextCache = plaintextCache,
): void {
  cache.clearPeer(address);
}

/** Call at account deletion/local wipe gates. */
export function clearAllOnWipe(cache: PlaintextCache = plaintextCache): void {
  cache.clearAll();
}

/**
 * After a conversation/request list refetch, drop cached peers that are no
 * longer present. Returns the cleared addresses.
 */
export function reconcilePeerCache(
  activePeers: Iterable<string>,
  cache: PlaintextCache = plaintextCache,
): string[] {
  return cache.clearPeersExcept(activePeers);
}

export interface ReconcileListsResult {
  ok: boolean;
  cleared: string[];
}

interface ReconcileListsCore {
  conversationList(): Promise<{
    conversations: readonly { address?: string }[];
  }>;
  requestList(): Promise<{
    requests: readonly { peer?: string }[];
  }>;
}

/**
 * Validate every row before treating the lists as an active-peer union. A
 * malformed row is a failed read, not an absent peer: returning null keeps
 * callers from clearing cached reveals against a partial list.
 */
function activePeersFromLists(
  conversationPage: unknown,
  requestPage: unknown,
): Set<string> | null {
  if (!conversationPage || typeof conversationPage !== "object") {
    return null;
  }
  if (!requestPage || typeof requestPage !== "object") {
    return null;
  }
  const conversations = (conversationPage as { conversations?: unknown })
    .conversations;
  const requests = (requestPage as { requests?: unknown }).requests;
  if (!Array.isArray(conversations) || !Array.isArray(requests)) {
    return null;
  }
  const peers = new Set<string>();
  for (const conversation of conversations) {
    if (
      conversation === null ||
      typeof conversation !== "object" ||
      Array.isArray(conversation)
    ) {
      return null;
    }
    const address = (conversation as { address?: unknown }).address;
    if (typeof address !== "string" || address.trim() === "") {
      return null;
    }
    peers.add(address);
  }
  for (const request of requests) {
    if (
      request === null ||
      typeof request !== "object" ||
      Array.isArray(request)
    ) {
      return null;
    }
    const peer = (request as { peer?: unknown }).peer;
    if (typeof peer !== "string" || peer.trim() === "") {
      return null;
    }
    peers.add(peer);
  }
  return peers;
}

async function fetchActivePeers(
  core: ReconcileListsCore,
): Promise<Set<string> | null> {
  try {
    const [conversationPage, requestPage] = await Promise.all([
      core.conversationList(),
      core.requestList(),
    ]);
    return activePeersFromLists(conversationPage, requestPage);
  } catch {
    return null;
  }
}

/**
 * Refetch both lists and reconcile the cache against their peer union.
 * A failed or malformed list must never look like an empty list: on any
 * failure nothing is cleared, so an active conversation keeps its reveal.
 */
export async function reconcilePeerCacheFromLists(
  core: ReconcileListsCore,
  cache: PlaintextCache = plaintextCache,
): Promise<ReconcileListsResult> {
  const peers = await fetchActivePeers(core);
  if (!peers) {
    return { ok: false, cleared: [] };
  }
  return { ok: true, cleared: reconcilePeerCache(peers, cache) };
}

export interface PeerCacheReconciler {
  /**
   * Refetch and apply the newest generation only. A late response from an
   * older relation/request event must not clear peers that a newer list
   * still contains.
   */
  reconcile(): Promise<ReconcileListsResult>;
}

/** Serialize concurrent event reconciles so only the latest snapshot applies. */
export function createPeerCacheReconciler(
  core: ReconcileListsCore,
  cache: PlaintextCache = plaintextCache,
): PeerCacheReconciler {
  let generation = 0;
  return {
    async reconcile() {
      const current = ++generation;
      const peers = await fetchActivePeers(core);
      if (current !== generation) {
        return { ok: false, cleared: [] };
      }
      if (!peers) {
        return { ok: false, cleared: [] };
      }
      return { ok: true, cleared: reconcilePeerCache(peers, cache) };
    },
  };
}
