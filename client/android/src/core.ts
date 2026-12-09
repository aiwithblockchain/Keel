import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  CoreClient,
  CoreInitRequest,
  CoreInitResponse,
  MnemonicPreviewResponse,
  PasswordRequest,
  PushState,
  UiEventName,
  UiEventPayloads,
  VaultAddressResponse,
  VaultChangePasswordRequest,
  VaultCommitRequest,
  VaultEnableDuressRequest,
  VaultExportMnemonicResponse,
  VaultExportWalletKeyResponse,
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
  vaultChangePassword(request: VaultChangePasswordRequest): Promise<VaultStatus>;
  vaultEnableDuress(request: VaultEnableDuressRequest): Promise<VaultStatus>;
  vaultDisableDuress(request: PasswordRequest): Promise<VaultStatus>;
  vaultExportMnemonic(password: string): Promise<VaultExportMnemonicResponse>;
  vaultExportWalletKey(password: string): Promise<VaultExportWalletKeyResponse>;
  vaultEnableBiometric(request: PasswordRequest): Promise<VaultStatus>;
  vaultDisableBiometric(request: PasswordRequest): Promise<VaultStatus>;
  vaultUnlockBiometric(): Promise<VaultStatus>;
  /**
   * Resolves once every UI event listener registered so far has been attached
   * to the Tauri event bridge. Never rejects.
   */
  whenUiEventsReady(): Promise<void>;
  pushStatus(): Promise<PushState>;
  pushSetEnabled(enabled: boolean): Promise<PushState>;
  /**
   * Opens the core's default-closed network gate; the shared UI calls it on
   * every return to Home, and the kernel is idempotent, so repeated calls are
   * harmless. keel-session implements the command: while the vault is locked
   * or onboarding has no vault, it returns Ok({enabled: false}), keeps the
   * gate closed and reports no error.
   */
  networkEnable(): Promise<void>;
}

export function createAndroidCoreClient(): AndroidCoreClient {
  // Every `subscribeUiEvent` starts an async `listen`; `core_init` must wait
  // for these before the core replays lock events, or the replay is dropped.
  const pendingUiEventListens: Promise<unknown>[] = [];

  return {
    subscribeUiEvent<K extends UiEventName>(
      name: K,
      handler: (payload: UiEventPayloads[K]) => void,
    ): () => void {
      let active = true;
      let unlisten: UnlistenFn | null = null;

      const pending = listen<UiEventPayloads[K]>(name, (event) => {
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
      // Keep a rejection handler attached so a failed registration cannot
      // surface as an unhandled rejection. The original promise stays
      // rejectable so `whenUiEventsReady` can report the failure.
      void pending.catch(() => undefined);
      pendingUiEventListens.push(pending);

      return () => {
        active = false;
        unlisten?.();
        unlisten = null;
      };
    },

    async whenUiEventsReady(): Promise<void> {
      const results = await Promise.allSettled(pendingUiEventListens);
      const failed = results.filter(
        (result) => result.status === "rejected",
      ).length;
      if (failed > 0) {
        console.warn(
          `[keel] ${failed} UI event listener(s) failed to register; events emitted during core_init may be lost`,
        );
      }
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

    vaultChangePassword(request) {
      return invoke<VaultStatus>("vault_change_password", { request });
    },

    vaultEnableDuress(request) {
      return invoke<VaultStatus>("vault_enable_duress", { request });
    },

    vaultDisableDuress(request) {
      return invoke<VaultStatus>("vault_disable_duress", { request });
    },

    vaultExportMnemonic(password) {
      return invoke<VaultExportMnemonicResponse>("vault_export_mnemonic", {
        password,
      });
    },

    vaultExportWalletKey(password) {
      return invoke<VaultExportWalletKeyResponse>("vault_export_wallet_key", {
        password,
      });
    },

    vaultEnableBiometric(request) {
      return invoke<VaultStatus>("vault_enable_biometric", { request });
    },

    vaultDisableBiometric(request) {
      return invoke<VaultStatus>("vault_disable_biometric", { request });
    },

    vaultUnlockBiometric() {
      return invoke<VaultStatus>("vault_unlock_biometric");
    },

    pushStatus() {
      return invoke<PushState>("push_status");
    },

    pushSetEnabled(enabled) {
      return invoke<PushState>("push_set_enabled", { enabled });
    },

    networkEnable() {
      return invoke<unknown>("network_enable").then(() => undefined);
    },
  };
}
