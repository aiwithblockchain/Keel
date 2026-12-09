import {
  CONTRACT_VERSION,
  UI_EVENTS,
  type CommandError,
  type CoreInitResponse,
  type MnemonicPreviewResponse,
  type PasswordRequest,
  type PushState,
  type UiEventName,
  type VaultAddressResponse,
  type VaultChangePasswordRequest,
  type VaultCommitRequest,
  type VaultEnableDuressRequest,
  type VaultImportRequest,
  type VaultLockReason,
  type VaultStatus,
  type VaultValidateMnemonicRequest,
  type VaultValidateMnemonicResponse,
} from "@keel/contracts";

import type { VaultCoreClient } from "./types.ts";

type AnyHandler = (payload: unknown) => void;

const DEV_EVENT = "keel:dev-event";
const UI_EVENT_NAMES = new Set<string>(Object.values(UI_EVENTS));

const FAKE_WORDS = [
  "anchor",
  "brisket",
  "candle",
  "drift",
  "ember",
  "fathom",
  "granite",
  "hollow",
  "ivory",
  "juniper",
  "kettle",
  "lantern",
];

const FAKE_ADDRESS = "keel1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u";

function invalidInput(): CommandError {
  return { code: "INVALID_INPUT" };
}

function isUiEventName(value: unknown): value is UiEventName {
  return typeof value === "string" && UI_EVENT_NAMES.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUiEventPayload(name: UiEventName, payload: unknown): boolean {
  if (!isPlainObject(payload)) {
    return false;
  }
  switch (name) {
    case "app-locked":
      return typeof payload.reason === "string";
    case "bio-invalidated":
      return typeof payload.code === "string";
    case "push-wake":
    case "soft-locked":
    case "media-upload-progress":
    case "media-download-progress":
      return true;
    default:
      return false;
  }
}

export interface DevCoreClient extends VaultCoreClient {
  /** Removes the dev event bridge and drops all subscribers. */
  dispose(): void;
}

/**
 * Dev-only stand-in for the Rust core.
 *
 * Vault commands are in-memory fakes so the library can run in a browser; the
 * UI event bridge accepts
 * `window.dispatchEvent(new CustomEvent("keel:dev-event", { detail: { name, payload } }))`.
 * Platform shells supply the real VaultCoreClient; this module is not part of
 * the library entry.
 */
export function createDevCoreClient(): DevCoreClient {
  const handlers = new Map<UiEventName, Set<AnyHandler>>();
  let initialized = false;
  let unlocked = false;
  let biometricEnabled = false;
  let preview: string[] | null = null;
  let vaultPassword = "";
  let duressPassword: string | null = null;

  const onDevEvent = (event: Event) => {
    const detail = (
      event as CustomEvent<{ name?: unknown; payload?: unknown }>
    ).detail;
    if (!isPlainObject(detail)) {
      return;
    }
    const name = detail.name;
    if (!isUiEventName(name)) {
      return;
    }
    const payload = detail.payload;
    if (!isUiEventPayload(name, payload)) {
      return;
    }
    for (const handler of handlers.get(name) ?? []) {
      handler(payload);
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener(DEV_EVENT, onDevEvent);
  }

  const status = (): VaultStatus => ({
    state: !initialized ? "uninitialized" : unlocked ? "unlocked" : "locked",
    biometric: initialized ? "available" : "unsupported",
    strongBiometric: initialized,
    hasPattern: false,
    // Mirrors the kernel: duress is only reported while the vault is unlocked.
    duressEnabled: unlocked && duressPassword !== null,
    biometricEnabled,
  });

  const push: PushState = {
    enabled: false,
    permission: "undetermined",
    tokenAvailable: false,
  };

  return {
    subscribeUiEvent(name, handler) {
      const set = handlers.get(name) ?? new Set<AnyHandler>();
      handlers.set(name, set);
      const stored = handler as AnyHandler;
      set.add(stored);
      return () => {
        set.delete(stored);
      };
    },

    async coreInit(): Promise<CoreInitResponse> {
      return { contractVersion: CONTRACT_VERSION, vault: status(), push };
    },

    async vaultStatus() {
      return status();
    },

    async vaultPreviewMnemonic(): Promise<MnemonicPreviewResponse> {
      if (initialized) {
        throw invalidInput();
      }
      preview = [...FAKE_WORDS];
      return { words: [...preview] };
    },

    async vaultCancelPreview() {
      preview = null;
    },

    async vaultCommit(request: VaultCommitRequest): Promise<VaultAddressResponse> {
      if (initialized || !preview || request.confirm.length !== 3) {
        throw invalidInput();
      }
      initialized = true;
      unlocked = true;
      preview = null;
      vaultPassword = request.password;
      return { address: FAKE_ADDRESS };
    },

    async vaultImport(request: VaultImportRequest): Promise<VaultAddressResponse> {
      if (initialized) {
        throw invalidInput();
      }
      if (!(request.words.length >= 12 && request.words.length <= 24)) {
        throw invalidInput();
      }
      initialized = true;
      unlocked = true;
      vaultPassword = request.password;
      return { address: FAKE_ADDRESS };
    },

    async vaultValidateMnemonic(
      request: VaultValidateMnemonicRequest,
    ): Promise<VaultValidateMnemonicResponse> {
      // The device core owns the BIP-39 word list and checksum; the dev client
      // only mirrors the three failure classes the UI needs to render.
      if (![12, 15, 18, 21, 24].includes(request.words.length)) {
        return { reason: "wordCount" };
      }
      if (request.words.some((word) => !/^[a-z]+$/.test(word.trim().toLowerCase()))) {
        return { reason: "wordList" };
      }
      return { reason: "ok" };
    },

    async vaultUnlock(password) {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (password !== vaultPassword) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      unlocked = true;
      return status();
    },

    async vaultLock(_reason: VaultLockReason) {
      // Dev-only fault injection for UI verification; not part of the library
      // entry or any product build.
      if (
        typeof window !== "undefined" &&
        (window as unknown as { __keelTestFailLock?: boolean })
          .__keelTestFailLock
      ) {
        throw { code: "INTERNAL" } satisfies CommandError;
      }
      unlocked = false;
      return status();
    },

    async vaultEnableBiometric(request: PasswordRequest) {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      if (!request.password) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      biometricEnabled = true;
      return status();
    },

    async vaultDisableBiometric(request: PasswordRequest) {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      if (!request.password) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      biometricEnabled = false;
      return status();
    },

    async vaultUnlockBiometric() {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (!biometricEnabled) {
        throw { code: "BIOMETRIC_UNAVAILABLE" } satisfies CommandError;
      }
      unlocked = true;
      return status();
    },

    async vaultChangePassword(request: VaultChangePasswordRequest) {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (request.oldPassword !== vaultPassword) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      if (
        request.newPassword.length < 8 ||
        request.newPassword === duressPassword
      ) {
        throw invalidInput();
      }
      vaultPassword = request.newPassword;
      return status();
    },

    async vaultEnableDuress(request: VaultEnableDuressRequest) {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (request.password !== vaultPassword) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      if (
        request.duressPassword.length < 8 ||
        request.duressPassword === vaultPassword
      ) {
        throw invalidInput();
      }
      duressPassword = request.duressPassword;
      return status();
    },

    async vaultDisableDuress(request: PasswordRequest) {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (request.password !== vaultPassword) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      // Disabling an already-disabled duress password is idempotent.
      duressPassword = null;
      return status();
    },

    // The dev shell has no network layer; the gate is a no-op.
    async networkEnable() {
      return undefined;
    },

    dispose() {
      if (typeof window !== "undefined") {
        window.removeEventListener(DEV_EVENT, onDevEvent);
      }
      handlers.clear();
    },
  };
}
