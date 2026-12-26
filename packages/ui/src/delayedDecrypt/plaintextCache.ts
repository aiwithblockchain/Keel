import type { RevealedBody } from "./types.ts";

export interface PlaintextCacheOptions {
  /** Process-wide LRU guard; the product limit is 1,000 entries. */
  maxEntries?: number;
}

interface CacheEntry {
  peer: string;
  messageId: string;
  body: RevealedBody;
  clientId?: string;
  lastUsed: number;
}

type CacheListener = () => void;

const DEFAULT_MAX_ENTRIES = 1_000;

function normalizePeer(peer: string): string {
  return peer.trim().toLowerCase();
}

/**
 * Process-session plaintext cache for delayed decrypt.
 *
 * Only decrypted render payloads (text/caption/kind/attachment metadata) and
 * the revealed marker live here. Nothing is persisted, logged or sent to the
 * DOM layer; media bytes stay in the existing download cache. Every clear
 * operation advances the generation epoch so in-flight reveals started
 * before the clear are discarded instead of repopulating the cache.
 *
 * LRU recency follows reveal (`remember`) and `get`; `peek` is a render-safe
 * read with no mutation, and `touch` refreshes recency without notifying
 * subscribers or changing `version`.
 */
export class PlaintextCache {
  private readonly maxEntries: number;
  private readonly entriesByPeer = new Map<string, Map<string, CacheEntry>>();
  /** peer -> (clientId -> messageId), for optimistic-id -> persisted-id. */
  private readonly aliases = new Map<string, Map<string, string>>();
  private readonly listeners = new Set<CacheListener>();
  private totalSize = 0;
  private accessTick = 0;
  private generationEpoch = 0;
  private changeVersion = 0;

  constructor(options: PlaintextCacheOptions = {}) {
    const raw = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntries = Number.isFinite(raw)
      ? Math.max(0, Math.floor(raw))
      : DEFAULT_MAX_ENTRIES;
  }

  get epoch(): number {
    return this.generationEpoch;
  }

  get version(): number {
    return this.changeVersion;
  }

  get size(): number {
    return this.totalSize;
  }

  subscribe(listener: CacheListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Read-only lookup for render paths. Resolves a direct message id, an
   * explicit clientId alias, or a legacy entry still keyed by clientId.
   */
  peek(peer: string, messageId: string, clientId?: string): RevealedBody | undefined {
    const normalizedPeer = normalizePeer(peer);
    const peerEntries = this.entriesByPeer.get(normalizedPeer);
    if (!peerEntries) {
      return undefined;
    }
    const direct = peerEntries.get(messageId);
    if (direct) {
      return direct.body;
    }
    if (clientId) {
      const aliased = this.aliases.get(normalizedPeer)?.get(clientId);
      if (aliased) {
        const target = peerEntries.get(aliased);
        if (target) {
          return target.body;
        }
      }
      if (clientId !== messageId) {
        const byClientId = peerEntries.get(clientId);
        if (byClientId) {
          return byClientId.body;
        }
      }
    }
    return undefined;
  }

  /**
   * Refresh LRU recency for a cached render without notifying subscribers or
   * bumping `version`; returns whether an entry was found.
   */
  touch(peer: string, messageId: string, clientId?: string): boolean {
    const normalizedPeer = normalizePeer(peer);
    const peerEntries = this.entriesByPeer.get(normalizedPeer);
    if (!peerEntries) {
      return false;
    }
    let entry = peerEntries.get(messageId);
    if (!entry && clientId) {
      const aliasTarget = this.aliases.get(normalizedPeer)?.get(clientId);
      if (aliasTarget) {
        entry = peerEntries.get(aliasTarget);
      }
      if (!entry && clientId !== messageId) {
        entry = peerEntries.get(clientId);
      }
    }
    if (!entry) {
      return false;
    }
    entry.lastUsed = ++this.accessTick;
    return true;
  }

  /**
   * Lookup with LRU touch. Also migrates a legacy clientId-keyed entry to its
   * persisted messageId and records the alias.
   */
  get(peer: string, messageId: string, clientId?: string): RevealedBody | undefined {
    const normalizedPeer = normalizePeer(peer);
    const peerEntries = this.entriesByPeer.get(normalizedPeer);
    if (!peerEntries) {
      return undefined;
    }
    let entry = peerEntries.get(messageId);
    let migrated = false;
    if (!entry && clientId) {
      const aliasTarget = this.aliases.get(normalizedPeer)?.get(clientId);
      if (aliasTarget) {
        entry = peerEntries.get(aliasTarget);
      }
      if (!entry && clientId !== messageId) {
        entry = peerEntries.get(clientId);
        if (entry) {
          peerEntries.delete(clientId);
          entry.messageId = messageId;
          peerEntries.set(messageId, entry);
          this.setAlias(normalizedPeer, clientId, messageId);
          migrated = true;
        }
      }
    }
    if (!entry) {
      return undefined;
    }
    if (clientId && !entry.clientId) {
      entry.clientId = clientId;
      this.setAlias(normalizedPeer, clientId, entry.messageId);
      migrated = true;
    } else if (clientId && entry.clientId && entry.clientId !== clientId) {
      this.removeAlias(normalizedPeer, entry.clientId);
      entry.clientId = clientId;
      this.setAlias(normalizedPeer, clientId, entry.messageId);
      migrated = true;
    }
    entry.lastUsed = ++this.accessTick;
    if (migrated) {
      this.bumpVersion();
    }
    return entry.body;
  }

  remember(
    peer: string,
    messageId: string,
    body: RevealedBody,
    options: { clientId?: string } = {},
  ): void {
    const normalizedPeer = normalizePeer(peer);
    const clientId = options.clientId;
    let peerEntries = this.entriesByPeer.get(normalizedPeer);
    if (!peerEntries) {
      peerEntries = new Map<string, CacheEntry>();
      this.entriesByPeer.set(normalizedPeer, peerEntries);
    }
    const existing = peerEntries.get(messageId);
    if (existing) {
      if (existing.clientId && existing.clientId !== clientId) {
        this.removeAlias(normalizedPeer, existing.clientId);
      }
      existing.body = body;
      existing.clientId = clientId ?? existing.clientId;
      existing.lastUsed = ++this.accessTick;
    } else {
      const entry: CacheEntry = {
        peer: normalizedPeer,
        messageId,
        body,
        ...(clientId ? { clientId } : {}),
        lastUsed: ++this.accessTick,
      };
      peerEntries.set(messageId, entry);
      this.totalSize += 1;
    }
    if (clientId) {
      if (clientId !== messageId) {
        const legacy = peerEntries.get(clientId);
        if (legacy && legacy.messageId === clientId) {
          this.removeEntry(normalizedPeer, clientId, false);
        }
      }
      this.setAlias(normalizedPeer, clientId, messageId);
    }
    this.pruneToLimit();
    this.bumpVersion();
    this.notify();
  }

  /** Link an optimistic clientId to its persisted messageId. */
  aliasClientId(peer: string, clientId: string, messageId: string): void {
    const normalizedPeer = normalizePeer(peer);
    let peerEntries = this.entriesByPeer.get(normalizedPeer);
    if (!peerEntries) {
      peerEntries = new Map<string, CacheEntry>();
      this.entriesByPeer.set(normalizedPeer, peerEntries);
    }
    let changed = false;
    const legacy = peerEntries.get(clientId);
    if (legacy && clientId !== messageId && !peerEntries.has(messageId)) {
      peerEntries.delete(clientId);
      legacy.messageId = messageId;
      legacy.clientId = clientId;
      legacy.lastUsed = ++this.accessTick;
      peerEntries.set(messageId, legacy);
      changed = true;
    }
    const target = peerEntries.get(messageId);
    if (target && target.clientId !== clientId) {
      if (target.clientId) {
        this.removeAlias(normalizedPeer, target.clientId);
      }
      target.clientId = clientId;
      changed = true;
    }
    if (this.setAlias(normalizedPeer, clientId, messageId)) {
      changed = true;
    }
    if (changed) {
      this.bumpVersion();
      this.notify();
    }
  }

  /** Clear every entry, alias and pending reveal epoch (lock/toggle/wipe). */
  clearAll(): void {
    this.entriesByPeer.clear();
    this.aliases.clear();
    this.totalSize = 0;
    this.generationEpoch += 1;
    this.bumpVersion();
    this.notify();
  }

  /** Clear one peer's entries and aliases; invalidates in-flight reveals. */
  clearPeer(peer: string): void {
    const normalizedPeer = normalizePeer(peer);
    const count = this.countPeerEntries(normalizedPeer);
    this.entriesByPeer.delete(normalizedPeer);
    this.aliases.delete(normalizedPeer);
    this.totalSize = Math.max(0, this.totalSize - count);
    this.generationEpoch += 1;
    this.bumpVersion();
    this.notify();
  }

  /** Clear specific messages (expiry/deletion) by messageId or clientId. */
  clearMessages(messageIds: Iterable<string>): void {
    const targets = new Set(messageIds);
    for (const peer of [...this.entriesByPeer.keys()]) {
      const peerEntries = this.entriesByPeer.get(peer);
      if (!peerEntries) {
        continue;
      }
      const idsToRemove = new Set<string>();
      for (const [id, entry] of peerEntries) {
        if (
          targets.has(id) ||
          (entry.clientId !== undefined && targets.has(entry.clientId))
        ) {
          idsToRemove.add(id);
        }
      }
      const aliases = this.aliases.get(peer);
      if (aliases) {
        for (const [clientId, target] of aliases) {
          if (targets.has(clientId) || targets.has(target)) {
            // A legacy entry keyed by clientId may still sit beside the
            // persisted entry; clear it along with the alias target.
            idsToRemove.add(clientId);
            idsToRemove.add(target);
          }
        }
      }
      for (const id of idsToRemove) {
        this.removeEntry(peer, id, false);
      }
      const remainingAliases = this.aliases.get(peer);
      if (remainingAliases) {
        for (const [clientId, target] of [...remainingAliases.entries()]) {
          if (targets.has(clientId) || targets.has(target)) {
            remainingAliases.delete(clientId);
          }
        }
        if (remainingAliases.size === 0) {
          this.aliases.delete(peer);
        }
      }
    }
    this.generationEpoch += 1;
    this.bumpVersion();
    this.notify();
  }

  /**
   * Drop cached peers that are no longer in a freshly loaded conversation or
   * request list; returns the cleared addresses.
   */
  clearPeersExcept(activePeers: Iterable<string>): string[] {
    const keep = new Set<string>();
    for (const peer of activePeers) {
      keep.add(normalizePeer(peer));
    }
    const removed: string[] = [];
    for (const peer of [...this.entriesByPeer.keys()]) {
      if (!keep.has(peer)) {
        removed.push(peer);
      }
    }
    for (const peer of [...this.aliases.keys()]) {
      if (!keep.has(peer) && !removed.includes(peer)) {
        removed.push(peer);
      }
    }
    if (removed.length > 0) {
      for (const peer of removed) {
        const count = this.countPeerEntries(peer);
        this.entriesByPeer.delete(peer);
        this.aliases.delete(peer);
        this.totalSize = Math.max(0, this.totalSize - count);
      }
      this.generationEpoch += 1;
      this.bumpVersion();
      this.notify();
    }
    return removed;
  }

  private countPeerEntries(peer: string): number {
    return this.entriesByPeer.get(peer)?.size ?? 0;
  }

  private setAlias(peer: string, clientId: string, messageId: string): boolean {
    let aliases = this.aliases.get(peer);
    if (!aliases) {
      aliases = new Map<string, string>();
      this.aliases.set(peer, aliases);
    }
    if (aliases.get(clientId) === messageId) {
      return false;
    }
    aliases.set(clientId, messageId);
    return true;
  }

  private removeAlias(peer: string, clientId: string): void {
    const aliases = this.aliases.get(peer);
    if (!aliases) {
      return;
    }
    if (aliases.delete(clientId) && aliases.size === 0) {
      this.aliases.delete(peer);
    }
  }

  private removeEntry(peer: string, messageId: string, bump: boolean): boolean {
    const peerEntries = this.entriesByPeer.get(peer);
    const entry = peerEntries?.get(messageId);
    if (!peerEntries || !entry) {
      return false;
    }
    peerEntries.delete(messageId);
    this.totalSize = Math.max(0, this.totalSize - 1);
    if (entry.clientId) {
      this.removeAlias(peer, entry.clientId);
    }
    const aliases = this.aliases.get(peer);
    if (aliases) {
      for (const [clientId, target] of [...aliases.entries()]) {
        if (target === messageId || clientId === messageId) {
          aliases.delete(clientId);
        }
      }
      if (aliases.size === 0) {
        this.aliases.delete(peer);
      }
    }
    if (peerEntries.size === 0) {
      this.entriesByPeer.delete(peer);
    }
    if (bump) {
      this.bumpVersion();
    }
    return true;
  }

  private pruneToLimit(): void {
    while (this.totalSize > this.maxEntries) {
      let oldestPeer: string | undefined;
      let oldestId: string | undefined;
      let oldestTick = Number.POSITIVE_INFINITY;
      for (const [peer, peerEntries] of this.entriesByPeer) {
        for (const [id, entry] of peerEntries) {
          if (entry.lastUsed < oldestTick) {
            oldestTick = entry.lastUsed;
            oldestPeer = peer;
            oldestId = id;
          }
        }
      }
      if (oldestPeer === undefined || oldestId === undefined) {
        this.totalSize = 0;
        return;
      }
      this.removeEntry(oldestPeer, oldestId, false);
    }
  }

  private bumpVersion(): void {
    this.changeVersion += 1;
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A subscriber failure must not break cache mutation or other
        // subscribers; no error detail is logged here.
      }
    }
  }
}

/** Shared process-session cache used by the UI integration. */
export const plaintextCache = new PlaintextCache();
