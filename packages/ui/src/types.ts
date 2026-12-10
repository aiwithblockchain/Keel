import type {
  ConversationListResponse,
  ConversationMarkReadResponse,
  CoreClient,
  CoreInitRequest,
  CoreInitResponse,
  MessageAckRequest,
  MessageAckResponse,
  MessageListRequest,
  MessageListResponse,
  MessageRetryRequest,
  MessageRetryResponse,
  MessageSendRequest,
  MessageSendResponse,
  MnemonicPreviewResponse,
  PasswordRequest,
  RequestListResponse,
  SessionLogoutResponse,
  SessionStatus,
  VaultAddressResponse,
  VaultChangePasswordRequest,
  VaultCommitRequest,
  VaultEnableDuressRequest,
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
  vaultChangePassword(request: VaultChangePasswordRequest): Promise<VaultStatus>;
  vaultEnableDuress(request: VaultEnableDuressRequest): Promise<VaultStatus>;
  vaultDisableDuress(request: PasswordRequest): Promise<VaultStatus>;
  /**
   * Optional biometric commands. Shared UI shows biometric entry points only
   * when the shell implements the corresponding method; shells that lack
   * biometric capability or have not wired it up simply omit them.
   */
  vaultEnableBiometric?(request: PasswordRequest): Promise<VaultStatus>;
  vaultDisableBiometric?(request: PasswordRequest): Promise<VaultStatus>;
  vaultUnlockBiometric?(): Promise<VaultStatus>;
  /**
   * Resolves once the shell has registered its UI event listeners.
   *
   * The shell bridge registers listeners asynchronously, so a core that emits
   * lock events during `coreInit` could otherwise race the subscription (the
   * `soft-locked` replay from T5 was lost this way). Optional: shells with a
   * synchronous bridge may omit it, and callers must not let it block boot.
   */
  whenUiEventsReady?(): Promise<void>;
  /**
   * Opens the core's default-closed network gate. Shared UI calls this on
   * every return to Home; the kernel is idempotent, so repeated calls are
   * harmless. Onboarding, the lock screen and core_init must never trigger it.
   * Optional until a shell wires the command.
   */
  networkEnable?(): Promise<void>;

  /**
   * Messaging session and conversation reads (CH-00). The core owns the
   * challenge-signing login flow; the UI never sees tokens or signatures.
   */
  sessionStatus(): Promise<SessionStatus>;
  sessionLogin(): Promise<SessionStatus>;
  sessionLogout(): Promise<SessionLogoutResponse>;
  conversationList(): Promise<ConversationListResponse>;
  conversationMarkRead(address: string): Promise<ConversationMarkReadResponse>;
  /** Pending incoming requests; only the count feeds the CH-00 entry (D4). */
  requestList(): Promise<RequestListResponse>;

  /** CH-02 message reads and writes; the core owns ids and client-id dedupe. */
  messageList(request: MessageListRequest): Promise<MessageListResponse>;
  messageSend(request: MessageSendRequest): Promise<MessageSendResponse>;
  messageRetry(request: MessageRetryRequest): Promise<MessageRetryResponse>;
  messageAck(request: MessageAckRequest): Promise<MessageAckResponse>;
}
