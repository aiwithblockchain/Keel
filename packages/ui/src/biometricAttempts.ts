export type BiometricAttemptMarker = "attempting" | "consumed";

export interface AttemptStore {
  read(): BiometricAttemptMarker | null;
  write(marker: BiometricAttemptMarker): void;
  clear(): void;
}

export type BiometricStorageLike = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

interface PersistentSlot<T> {
  read(): T | null;
  write(value: T): void;
  clear(): void;
}

const memory = new Map<string, string>();

function browserLocalStorage(): BiometricStorageLike | null {
  try {
    if (typeof window !== "undefined" && "localStorage" in window) {
      return window.localStorage;
    }
  } catch {
    // Storage can be blocked by privacy settings or sandboxed WebViews; the
    // in-memory copy still de-duplicates within this JS context.
  }
  return null;
}

function createSlot<T>(
  storageKey: string,
  parse: (raw: string | null) => T | null,
  serialize: (value: T) => string,
  storage: BiometricStorageLike | null = browserLocalStorage(),
): PersistentSlot<T> {
  const readRaw = (): string | null => {
    if (storage !== null) {
      try {
        const stored = storage.getItem(storageKey);
        if (stored !== null) {
          return stored;
        }
      } catch {
        // Fall through to the in-memory copy.
      }
    }
    return memory.get(storageKey) ?? null;
  };
  const writeRaw = (raw: string | null): void => {
    if (raw === null) {
      memory.delete(storageKey);
    } else {
      memory.set(storageKey, raw);
    }
    if (storage !== null) {
      try {
        if (raw === null) {
          storage.removeItem(storageKey);
        } else {
          storage.setItem(storageKey, raw);
        }
      } catch {
        // The in-memory copy still prevents a second prompt in this page.
      }
    }
  };
  return {
    read: () => parse(readRaw()),
    write: (value) => writeRaw(serialize(value)),
    clear: () => writeRaw(null),
  };
}

function parseAttemptMarker(raw: string | null): BiometricAttemptMarker | null {
  return raw === "attempting" || raw === "consumed" ? raw : null;
}

export function createAttemptStore(
  storageKey: string,
  storage: BiometricStorageLike | null = browserLocalStorage(),
): AttemptStore {
  return createSlot<BiometricAttemptMarker>(
    storageKey,
    parseAttemptMarker,
    (marker) => marker,
    storage,
  );
}

export const SOFT_LOCK_ATTEMPT_STORAGE_KEY =
  "keel.biometric.softLock.attempt";

export const softLockAttemptStore = createAttemptStore(
  SOFT_LOCK_ATTEMPT_STORAGE_KEY,
);

export function readSoftLockAttempt(): BiometricAttemptMarker | null {
  return softLockAttemptStore.read();
}

export function clearSoftLockAttempt(): void {
  softLockAttemptStore.clear();
}

const LOCKOUT_STORAGE_KEY = "keel.biometric.lockoutUntil";

export interface BiometricLockoutStore {
  readUntil(): number | null;
  writeUntil(until: number | null): void;
}

export function createBiometricLockoutStore(
  storage: BiometricStorageLike | null = browserLocalStorage(),
): BiometricLockoutStore {
  const slot = createSlot<number>(
    LOCKOUT_STORAGE_KEY,
    (raw) => {
      if (raw === null) {
        return null;
      }
      const parsed = Number(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    },
    (until) => String(until),
    storage,
  );
  return {
    readUntil: () => slot.read(),
    writeUntil: (until) => {
      if (until === null) {
        slot.clear();
      } else {
        slot.write(until);
      }
    },
  };
}

export const biometricLockoutStore = createBiometricLockoutStore();

export function readBiometricLockoutUntil(): number | null {
  return biometricLockoutStore.readUntil();
}

export function writeBiometricLockoutUntil(until: number | null): void {
  biometricLockoutStore.writeUntil(until);
}
