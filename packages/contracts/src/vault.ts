export type VaultState = "uninitialized" | "locked" | "unlocked";
export type BiometricAvailability = "unsupported" | "notEnrolled" | "available";
export type VaultLockReason = "manual" | "timeout" | "background" | "screenLock";

export interface VaultStatus {
  state: VaultState;
  biometric: BiometricAvailability;
  strongBiometric: boolean;
  hasPattern: boolean;
  duressEnabled: boolean;
}

export interface PasswordRequest {
  password: string;
}

export interface MnemonicPreviewResponse {
  words: string[];
}

export interface MnemonicConfirmation {
  index: number;
  word: string;
}

export interface VaultCommitRequest {
  password: string;
  confirm: MnemonicConfirmation[];
}

/** Returned by vault_commit and vault_import. */
export interface VaultAddressResponse {
  address: string;
}

export interface VaultImportRequest {
  words: string[];
  password: string;
}

export interface VaultLockRequest {
  reason: VaultLockReason;
}

export interface VaultChangePasswordRequest {
  oldPassword: string;
  newPassword: string;
}

export interface VaultEnableDuressRequest {
  password: string;
  duressPassword: string;
}

export interface VaultSetPatternRequest {
  password: string;
  pattern: string;
}

export interface VaultVerifyPatternRequest {
  pattern: string;
}

export interface VaultExportMnemonicResponse {
  words: string[];
}

export interface VaultExportWalletKeyResponse {
  privateKey: string;
}
