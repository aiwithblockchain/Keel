import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  CoreClient,
  CoreInitRequest,
  CoreInitResponse,
  MnemonicPreviewResponse,
  PushState,
  UiEventName,
  UiEventPayloads,
  VaultAddressResponse,
  VaultCommitRequest,
  VaultImportRequest,
  VaultLockReason,
  VaultStatus,
  VaultValidateMnemonicRequest,
  VaultValidateMnemonicResponse,
} from "@keel/contracts";

/**
 * The Rust core surface exposed by the Android shell.
 *
 * Command arguments mirror the frozen v2 request DTOs; the Rust side owns
 * validation and returns `CommandError` payloads on rejection.
 */
export interface AndroidCoreClient extends CoreClient {
  coreInit(request: CoreInitRequest): Promise<CoreInitResponse>;
  vaultPreviewMnemonic(): Promise<MnemonicPreviewResponse>;
  vaultCancelPreview(): Promise<void>;
  vaultCommit(request: VaultCommitRequest): Promise<VaultAddressResponse>;
  vaultImport(request: VaultImportRequest): Promise<VaultAddressResponse>;
  vaultValidateMnemonic(
    request: VaultValidateMnemonicRequest,
  ): Promise<VaultValidateMnemonicResponse>;
  vaultStatus(): Promise<VaultStatus>;
  vaultUnlock(password: string): Promise<VaultStatus>;
  vaultLock(reason: VaultLockReason): Promise<VaultStatus>;
  pushStatus(): Promise<PushState>;
  pushSetEnabled(enabled: boolean): Promise<PushState>;
}

export function createAndroidCoreClient(): AndroidCoreClient {
  return {
    subscribeUiEvent<K extends UiEventName>(
      name: K,
      handler: (payload: UiEventPayloads[K]) => void,
    ): () => void {
      let active = true;
      let unlisten: UnlistenFn | null = null;

      void listen<UiEventPayloads[K]>(name, (event) => {
        if (active) {
          handler(event.payload);
        }
      }).then((stop) => {
        if (active) {
          unlisten = stop;
        } else {
          stop();
        }
      });

      return () => {
        active = false;
        unlisten?.();
        unlisten = null;
      };
    },

    coreInit(request) {
      return invoke<CoreInitResponse>("core_init", {
        locale: request.locale,
        appVersion: request.appVersion,
      });
    },

    vaultPreviewMnemonic() {
      return invoke<MnemonicPreviewResponse>("vault_preview_mnemonic");
    },

    vaultCancelPreview() {
      return invoke<void>("vault_cancel_preview");
    },

    vaultCommit(request) {
      return invoke<VaultAddressResponse>("vault_commit", {
        password: request.password,
        confirm: request.confirm,
      });
    },

    vaultImport(request) {
      return invoke<VaultAddressResponse>("vault_import", {
        words: request.words,
        password: request.password,
      });
    },

    vaultValidateMnemonic(request) {
      return invoke<VaultValidateMnemonicResponse>("vault_validate_mnemonic", {
        words: request.words,
      });
    },

    vaultStatus() {
      return invoke<VaultStatus>("vault_status");
    },

    vaultUnlock(password) {
      return invoke<VaultStatus>("vault_unlock", { password });
    },

    vaultLock(reason) {
      return invoke<VaultStatus>("vault_lock", { reason });
    },

    pushStatus() {
      return invoke<PushState>("push_status");
    },

    pushSetEnabled(enabled) {
      return invoke<PushState>("push_set_enabled", { enabled });
    },
  };
}
