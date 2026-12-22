import type { PermissionSetupStage } from "./permissionSetup.ts";

export const PERMISSION_GUIDE_STORAGE_KEY = "keel.permissionGuide.v1";

export type PermissionGuideStatus = "pending" | "completed";

export interface PermissionGuideMarker {
  version: 1;
  address: string;
  state: PermissionGuideStatus;
  updatedAt: number;
}

export interface PermissionGuideStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface PermissionGuideStore {
  read(): PermissionGuideMarker | null;
  writePending(address: string, now?: number): PermissionGuideMarker | null;
  writeCompleted(address: string, now?: number): PermissionGuideMarker | null;
  clear(): void;
}

function defaultStorage(): PermissionGuideStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isMarker(value: unknown): value is PermissionGuideMarker {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.version === 1 &&
    typeof record.address === "string" &&
    record.address.trim().length > 0 &&
    (record.state === "pending" || record.state === "completed") &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt)
  );
}

function parseMarker(raw: string | null): PermissionGuideMarker | null {
  if (raw === null || raw === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isMarker(parsed)
      ? {
          version: 1,
          address: parsed.address,
          state: parsed.state,
          updatedAt: parsed.updatedAt,
        }
      : null;
  } catch {
    return null;
  }
}

function cloneMarker(marker: PermissionGuideMarker): PermissionGuideMarker {
  return { ...marker };
}

/**
 * Per-address onboarding permission setup marker. Local storage failures
 * degrade silently to an in-process marker (except an explicit clear, which
 * also suppresses stale storage for this process). Corruption or malformed
 * fields read as no marker; the next write overwrites the key.
 */
export function createPermissionGuideStore(
  storage: PermissionGuideStorage | null | (() => PermissionGuideStorage | null) =
    defaultStorage,
  clock: () => number = Date.now,
): PermissionGuideStore {
  let memory: PermissionGuideMarker | null = null;
  let degraded = false;

  function getStorage(): PermissionGuideStorage | null {
    try {
      return typeof storage === "function" ? storage() : storage;
    } catch {
      return null;
    }
  }

  function persist(marker: PermissionGuideMarker): void {
    memory = cloneMarker(marker);
    const target = getStorage();
    if (target === null) {
      degraded = true;
      return;
    }
    try {
      target.setItem(PERMISSION_GUIDE_STORAGE_KEY, JSON.stringify(marker));
    } catch {
      // In-process fallback only; never block onboarding or the setup flow.
      degraded = true;
    }
  }

  function read(): PermissionGuideMarker | null {
    if (degraded) {
      return memory === null ? null : cloneMarker(memory);
    }
    const target = getStorage();
    if (target === null) {
      degraded = true;
      return memory === null ? null : cloneMarker(memory);
    }
    let raw: string | null;
    try {
      raw = target.getItem(PERMISSION_GUIDE_STORAGE_KEY);
    } catch {
      degraded = true;
      return memory === null ? null : cloneMarker(memory);
    }
    const parsed = parseMarker(raw);
    if (parsed !== null) {
      memory = parsed;
      return cloneMarker(parsed);
    }
    // A missing or corrupt record is no marker unless this process already
    // holds a marker from a write that could not reach storage.
    return memory === null ? null : cloneMarker(memory);
  }

  return {
    read,
    writePending(address, now = clock()) {
      const trimmed = address.trim();
      if (trimmed.length === 0) {
        return null;
      }
      const current = read();
      if (
        current !== null &&
        current.address === trimmed &&
        current.state === "completed"
      ) {
        return cloneMarker(current);
      }
      const marker: PermissionGuideMarker = {
        version: 1,
        address: trimmed,
        state: "pending",
        updatedAt: now,
      };
      persist(marker);
      return cloneMarker(marker);
    },
    writeCompleted(address, now = clock()) {
      const trimmed = address.trim();
      if (trimmed.length === 0) {
        return null;
      }
      const current = read();
      const marker: PermissionGuideMarker = {
        version: 1,
        address: trimmed,
        state: "completed",
        updatedAt:
          current !== null && current.address === trimmed
            ? current.updatedAt
            : now,
      };
      persist(marker);
      return cloneMarker(marker);
    },
    clear() {
      memory = null;
      const target = getStorage();
      if (target === null) {
        degraded = true;
        return;
      }
      try {
        if (typeof target.removeItem === "function") {
          target.removeItem(PERMISSION_GUIDE_STORAGE_KEY);
        } else {
          target.setItem(PERMISSION_GUIDE_STORAGE_KEY, "");
        }
      } catch {
        degraded = true;
      }
    },
  };
}

export const permissionGuideStore: PermissionGuideStore =
  createPermissionGuideStore();
const defaultStore = permissionGuideStore;

export function readPermissionGuideState(): PermissionGuideMarker | null {
  return defaultStore.read();
}

export function writePermissionGuidePending(
  address: string,
  now?: number,
): PermissionGuideMarker | null {
  return defaultStore.writePending(address, now);
}

export function writePermissionGuideCompleted(
  address: string,
  now?: number,
): PermissionGuideMarker | null {
  return defaultStore.writeCompleted(address, now);
}

export function clearPermissionGuideState(): void {
  defaultStore.clear();
}

export function isPermissionSetupStageActive(
  stage: PermissionSetupStage,
): boolean {
  return stage !== "permissionSetupIdle" && stage !== "done";
}
