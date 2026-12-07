import type {
  CoreClient,
  CoreInitRequest,
  CoreInitResponse,
  MnemonicPreviewResponse,
  VaultAddressResponse,
  VaultCommitRequest,
  VaultImportRequest,
  VaultLockReason,
  VaultStatus,
  VaultValidateMnemonicRequest,
  VaultValidateMnemonicResponse,
} from "@keel/contracts";

/**
 * Vault commands the shared UI needs from the platform shell.
 *
 * `CoreClient` only covers UI events, so the UI declares the subset it calls;
 * shells implement it with their native bridge.
 */
export interface VaultCoreClient extends CoreClient {
  coreInit(request: CoreInitRequest): Promise<CoreInitResponse>;
  vaultStatus(): Promise<VaultStatus>;
  vaultPreviewMnemonic(): Promise<MnemonicPreviewResponse>;
  vaultCancelPreview(): Promise<void>;
  vaultCommit(request: VaultCommitRequest): Promise<VaultAddressResponse>;
  vaultImport(request: VaultImportRequest): Promise<VaultAddressResponse>;
  vaultValidateMnemonic(
    request: VaultValidateMnemonicRequest,
  ): Promise<VaultValidateMnemonicResponse>;
  vaultUnlock(password: string): Promise<VaultStatus>;
  vaultLock(reason: VaultLockReason): Promise<VaultStatus>;
}
