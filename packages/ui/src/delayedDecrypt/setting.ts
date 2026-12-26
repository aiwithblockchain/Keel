import {
  DEFAULT_AUTO_DECRYPT_MESSAGES,
  type Settings,
  type SettingsUpdateRequest,
} from "@keel/contracts";

import { plaintextCache, type PlaintextCache } from "./plaintextCache.ts";

export interface SettingsCore {
  settingsGet(): Promise<Settings>;
  settingsUpdate(request: SettingsUpdateRequest): Promise<Settings>;
}

export interface AutoDecryptSettingState {
  loaded: boolean;
  enabled: boolean;
  readFailed: boolean;
  saving: boolean;
  saveFailed: boolean;
}

export interface AutoDecryptSettingController {
  getState(): AutoDecryptSettingState;
  subscribe(listener: (state: AutoDecryptSettingState) => void): () => void;
  /** Read the persisted setting; failure falls back to closed. */
  load(): Promise<AutoDecryptSettingState>;
  /** Save and clear the plaintext cache; failure keeps the previous state. */
  setEnabled(next: boolean): Promise<boolean>;
}

interface CacheClearer {
  clearAll(): void;
}

const INITIAL_STATE: AutoDecryptSettingState = {
  loaded: false,
  enabled: DEFAULT_AUTO_DECRYPT_MESSAGES,
  readFailed: false,
  saving: false,
  saveFailed: false,
};

export function createAutoDecryptSetting(
  core: SettingsCore,
  cache: CacheClearer = plaintextCache,
): AutoDecryptSettingController {
  let state: AutoDecryptSettingState = { ...INITIAL_STATE };
  const listeners = new Set<(state: AutoDecryptSettingState) => void>();
  let readSeq = 0;

  function publish(next: AutoDecryptSettingState): void {
    const changed =
      next.loaded !== state.loaded ||
      next.enabled !== state.enabled ||
      next.readFailed !== state.readFailed ||
      next.saving !== state.saving ||
      next.saveFailed !== state.saveFailed;
    state = next;
    if (!changed) {
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // Isolate subscriber errors so the setting state stays intact.
      }
    }
  }

  return {
    getState() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async load() {
      // A save is the authoritative in-flight state change; a concurrent
      // read must not invalidate its result or strand `saving` at true.
      if (state.saving) {
        return state;
      }
      const seq = ++readSeq;
      try {
        const settings = await core.settingsGet();
        if (seq !== readSeq) {
          return state;
        }
        const enabled = settings.autoDecryptMessages;
        // Turning on (or recovering from a failed read) must drop any cached
        // plaintext; loading the same off state must not erase an explicit
        // reveal in an already-closed thread.
        const shouldClear = enabled !== state.enabled || state.readFailed;
        if (shouldClear) {
          cache.clearAll();
        }
        publish({
          loaded: true,
          enabled,
          readFailed: false,
          saving: false,
          saveFailed: false,
        });
      } catch {
        if (seq !== readSeq) {
          return state;
        }
        if (state.enabled || !state.readFailed) {
          cache.clearAll();
        }
        publish({
          loaded: true,
          enabled: false,
          readFailed: true,
          saving: false,
          saveFailed: state.saveFailed,
        });
      }
      return state;
    },
    async setEnabled(next) {
      if (state.saving) {
        return false;
      }
      // Invalidate any read started before this save; the save response is the
      // final kernel state.
      readSeq += 1;
      publish({ ...state, saving: true, saveFailed: false });
      try {
        const updated = await core.settingsUpdate({
          patch: { autoDecryptMessages: next },
        });
        const enabled =
          typeof updated.autoDecryptMessages === "boolean"
            ? updated.autoDecryptMessages
            : next;
        cache.clearAll();
        publish({
          loaded: true,
          enabled,
          readFailed: false,
          saving: false,
          saveFailed: false,
        });
        return true;
      } catch {
        publish({
          ...state,
          loaded: state.loaded,
          saving: false,
          saveFailed: true,
        });
        return false;
      }
    },
  };
}

let shared: {
  core: SettingsCore;
  cache: CacheClearer;
  controller: AutoDecryptSettingController;
} | null = null;

/**
 * Module-level singleton binding used by the app; rebinding to another
 * core/cache creates a fresh controller. Tests reset it explicitly.
 */
export function bindAutoDecryptSetting(
  core: SettingsCore,
  cache: CacheClearer = plaintextCache,
): AutoDecryptSettingController {
  if (!shared || shared.core !== core || shared.cache !== cache) {
    shared = {
      core,
      cache,
      controller: createAutoDecryptSetting(core, cache),
    };
  }
  return shared.controller;
}

export function getAutoDecryptSetting(): AutoDecryptSettingController | null {
  return shared?.controller ?? null;
}

export function resetAutoDecryptSettingForTests(): void {
  shared = null;
}

/**
 * Fail-closed placeholder for components rendered without a bound setting;
 * the real app binds the shared controller during startup.
 */
const DISCONNECTED_STATE: AutoDecryptSettingState = {
  loaded: false,
  enabled: false,
  readFailed: true,
  saving: false,
  saveFailed: false,
};

export const disconnectedAutoDecryptSetting: AutoDecryptSettingController = {
  getState: () => DISCONNECTED_STATE,
  subscribe: () => () => undefined,
  load: async () => DISCONNECTED_STATE,
  setEnabled: async () => false,
};

export type { PlaintextCache };
