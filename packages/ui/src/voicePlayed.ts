/**
 * Local-only played-state for received voice messages (design
 * docs/design/voice-output-routing.md §10, decision 2). Stores only message
 * ids in localStorage under `keel.voicePlayed.v1`; never message content,
 * never uploaded, no protocol/receipt. Clear on logout, account deletion and
 * conversation deletion.
 */

export const VOICE_PLAYED_STORAGE_KEY = "keel.voicePlayed.v1";

export interface VoicePlayedStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface VoicePlayedStore {
  isVoicePlayed(id: string): boolean;
  markVoicePlayed(id: string): void;
  clearVoicePlayed(): void;
}

function resolveDefaultStorage(): VoicePlayedStorage | null {
  try {
    const candidate = (globalThis as { localStorage?: VoicePlayedStorage })
      .localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

export function createVoicePlayedStore(
  storage?: VoicePlayedStorage | null,
): VoicePlayedStore {
  const backing = storage === undefined ? resolveDefaultStorage() : storage;
  let ids: Set<string> | null = null;

  // Read once; corrupt JSON, unexpected shapes and storage errors all fall
  // back to an empty set (fail-safe). The set also serves as the in-memory
  // fallback when storage is missing or failing.
  function load(): Set<string> {
    if (ids) {
      return ids;
    }
    const next = new Set<string>();
    if (backing) {
      try {
        const raw = backing.getItem(VOICE_PLAYED_STORAGE_KEY);
        if (raw) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item === "string" && item.length > 0) {
                next.add(item);
              }
            }
          }
        }
      } catch {
        // Keep the empty set.
      }
    }
    ids = next;
    return next;
  }

  function persist(set: Set<string>): void {
    if (!backing) {
      return;
    }
    try {
      backing.setItem(VOICE_PLAYED_STORAGE_KEY, JSON.stringify([...set]));
    } catch {
      // Storage write failures leave the in-memory set usable.
    }
  }

  return {
    isVoicePlayed(id) {
      if (!id) {
        return false;
      }
      return load().has(id);
    },
    markVoicePlayed(id) {
      if (!id) {
        return;
      }
      const set = load();
      if (set.has(id)) {
        return;
      }
      set.add(id);
      persist(set);
    },
    clearVoicePlayed() {
      const set = load();
      set.clear();
      if (!backing) {
        return;
      }
      try {
        if (typeof backing.removeItem === "function") {
          backing.removeItem(VOICE_PLAYED_STORAGE_KEY);
          return;
        }
      } catch {
        // Fall through to overwriting with an empty list.
      }
      persist(set);
    },
  };
}

let defaultStore: VoicePlayedStore | null = null;

function sharedStore(): VoicePlayedStore {
  if (!defaultStore) {
    defaultStore = createVoicePlayedStore();
  }
  return defaultStore;
}

export function isVoicePlayed(id: string): boolean {
  return sharedStore().isVoicePlayed(id);
}

export function markVoicePlayed(id: string): void {
  sharedStore().markVoicePlayed(id);
}

export function clearVoicePlayed(): void {
  sharedStore().clearVoicePlayed();
}
