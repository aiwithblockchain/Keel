import type {
  AccountDeleteRequest,
  AccountDeleteResponse,
  AccountDeleteStatusResponse,
  AddressValidateRequest,
  AddressValidateResponse,
  AppAccountTokenResponse,
  AppStoreVerifyRequest,
  BlockListRequest,
  BlockListResponse,
  BlockRemoveResponse,
  BlockRequest,
  BlockedAddress,
  CacheClearRequest,
  CacheClearResponse,
  CacheStatsResponse,
  ContactNoteSetRequest,
  ContactNoteSetResponse,
  ConversationListResponse,
  ConversationLocalDeleteResponse,
  ConversationMarkReadResponse,
  ConversationPreferenceResponse,
  ConversationSummary,
  CoreClient,
  CoreInitRequest,
  CoreInitResponse,
  DirectoryLookupRequest,
  DirectoryLookupResponse,
  MessageAckRequest,
  MessageAckResponse,
  MessageListRequest,
  MessageListResponse,
  MessagePeerGetRequest,
  MessagePeerGetResponse,
  MessageRevealRequest,
  MessageRevealResponse,
  MessageRetryRequest,
  MessageRetryResponse,
  MessageSendRequest,
  MessageSendResponse,
  MembershipStatus,
  PendingMembershipContext,
  MnemonicPreviewResponse,
  NetworkProbeResponse,
  PasswordRequest,
  PeerProfileGetRequest,
  PeerProfileGetResponse,
  ProfileGetResponse,
  ProfileSetRequest,
  ProfileSetResponse,
  PushState,
  RequestAcceptRequest,
  RequestListResponse,
  RequestRejectRequest,
  RequestRejectResponse,
  RelationsSyncResponse,
  ReportSubmitRequest,
  ReportSubmitResponse,
  SessionLogoutResponse,
  SessionStatus,
  Settings,
  SettingsUpdateRequest,
  SyncPullRequest,
  SyncPullResponse,
  TermsAcceptRequest,
  TermsStatus,
  VaultAddressResponse,
  VaultChangePasswordRequest,
  VaultCommitRequest,
  VaultEnableDuressRequest,
  VaultExportMnemonicResponse,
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
  vaultExportMnemonic(password: string): Promise<VaultExportMnemonicResponse>;
  /**
   * Export screen protection. `begin` runs before the password sheet opens,
   * so the password input is covered too; `end` clears only the export
   * reason. Both are optional until a shell forwards the commands — the
   * kernel still raises the reason before returning plaintext, so a shell
   * without them degrades to core-held protection rather than none.
   */
  vaultSecretPreviewBegin?(): Promise<void>;
  vaultSecretPreviewEnd?(): Promise<void>;
  /**
   * Clipboard marker pair for the export screens. `clipboardMark` runs right
   * after a successful copy and returns an opaque marker (iOS: pasteboard
   * changeCount, Android: text hash); `clipboardClearIfUnchanged` asks the
   * shell to clear the clipboard only while it still carries that value.
   * Clearing is best-effort: the read, comparison and clear happen inside one
   * native function, but the system clipboard offers no CAS, so another
   * process can still write between the platform calls and be wiped. That
   * direction is safe (text is lost, never left exposed) and only affects the
   * experience of an extreme race. It resolves with whether the clear was
   * issued; the shell cannot confirm the platform actually emptied it. An
   * empty marker, a failed read, or an empty clipboard never clears. A marker
   * of `"0"` (or empty) means the shell could not read the pasteboard: the UI
   * must skip the delayed wipe rather than compare with it. Optional until a
   * shell forwards the commands; when they are absent the UI skips the wipe
   * instead of touching someone else's clipboard.
   */
  clipboardMark?(): Promise<string>;
  clipboardClearIfUnchanged?(mark: string): Promise<boolean>;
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
   * Read-only reachability probe for the "can't connect" state machine: any
   * HTTP answer counts as reachable, a transport failure does not. It never
   * touches the vault, the network gate, the database or the outbox. Optional
   * until a shell forwards the command.
   */
  networkProbe?(): Promise<NetworkProbeResponse>;

  /**
   * Opens an https/http/mailto URL in the system browser or mail client; any
   * other scheme is rejected by the shell. Optional until a shell forwards the
   * command — the caller falls back to a copyable plain-text link.
   */
  openExternal?(url: string): Promise<void>;

  /**
   * Messaging session and conversation reads (CH-00). The core owns the
   * challenge-signing login flow; the UI never sees tokens or signatures.
   */
  sessionStatus(): Promise<SessionStatus>;
  sessionLogin(): Promise<SessionStatus>;
  sessionLogout(): Promise<SessionLogoutResponse>;
  conversationList(): Promise<ConversationListResponse>;
  conversationMarkRead(address: string): Promise<ConversationMarkReadResponse>;
  /** Local-only list preferences; all four commands work offline. */
  conversationPinSet(
    address: string,
    pinned: boolean,
  ): Promise<ConversationPreferenceResponse>;
  conversationFoldSet(
    address: string,
    folded: boolean,
  ): Promise<ConversationPreferenceResponse>;
  conversationMarkedUnreadSet(
    address: string,
    markedUnread: boolean,
  ): Promise<ConversationPreferenceResponse>;
  conversationLocalDelete(
    address: string,
  ): Promise<ConversationLocalDeleteResponse>;
  /** Pending incoming requests; the count feeds CH-00, CH-01 lists them. */
  requestList(): Promise<RequestListResponse>;
  /** Accepting returns the new conversation so CH-01 can open CH-02. */
  requestAccept(request: RequestAcceptRequest): Promise<ConversationSummary>;
  /** Reject also blocks server-side; the UI adds only the confirmation. */
  requestReject(request: RequestRejectRequest): Promise<RequestRejectResponse>;

  /**
   * Pulls one page of the server's relation list into local rows; the caller
   * pages until `next` is absent. Optional until a shell forwards the command.
   */
  relationsSync?(cursor?: string): Promise<RelationsSyncResponse>;

  /** Local inbound increments since the cursor; lists refetch the rest. */
  syncPull(request: SyncPullRequest): Promise<SyncPullResponse>;

  /** CH-03 exact address check; no fuzzy matches or suggestions. */
  directoryLookup(
    request: DirectoryLookupRequest,
  ): Promise<DirectoryLookupResponse>;

  /**
   * CH-03 scan input: the kernel decides whether a decoded string is a Keel
   * address and returns its canonical form. Invalid text is a normal
   * `valid: false` answer, never a rejected command, and the UI never
   * implements address decoding of its own. Optional until a shell forwards
   * it; without it the scan entry stays hidden.
   */
  addressValidate?(
    request: AddressValidateRequest,
  ): Promise<AddressValidateResponse>;

  /** ST-05 blocked accounts; `localOnly` reads the offline local cache. */
  blockList(request?: BlockListRequest): Promise<BlockListResponse>;
  blockRemove(request: BlockRequest): Promise<BlockRemoveResponse>;
  blockAdd?(request: BlockRequest): Promise<BlockedAddress>;

  /** Address-level report (Apple 1.2); the request is `{ peer, category }`. */
  reportSubmit(request: ReportSubmitRequest): Promise<ReportSubmitResponse>;

  /**
   * Local profile and peer profile (settings → profile, contact page). Both
   * shells implement these; the nickname only travels inside the encrypted
   * message payload, and contact notes never leave the device.
   */
  profileGet(): Promise<ProfileGetResponse>;
  profileSet(request: ProfileSetRequest): Promise<ProfileSetResponse>;
  peerProfileGet(request: PeerProfileGetRequest): Promise<PeerProfileGetResponse>;
  contactNoteSet(request: ContactNoteSetRequest): Promise<ContactNoteSetResponse>;

  /**
   * Account deletion (App Store 5.1.1(v)). `deleteServer=false` erases local
   * data only. `deleteServer=true` persists the deletion session, submits the
   * signed server request and returns acceptance without erasing local data;
   * the UI polls `accountDeleteStatus` until `done`, then retries the local
   * erase through `accountDeleteStatus` if that phase fails.
   */
  accountDelete(request: AccountDeleteRequest): Promise<AccountDeleteResponse>;
  /**
   * Unlocks a locked vault for deletion recovery. Only the normal vault
   * password is accepted; the duress password and wrong passwords fail with
   * AUTH_FAILED without erasing, unlocking or touching any deletion marker.
   */
  accountDeleteUnlock(password: string): Promise<VaultStatus>;
  /**
   * Two-phase deletion progress. Required and lockable: callers may poll while
   * the vault is locked. Any missing/failed call must be handled fail-closed,
   * never as `none`.
   */
  accountDeleteStatus(): Promise<AccountDeleteStatusResponse>;

  /** Installation-level terms record; no record means not accepted. */
  termsStatus(): Promise<TermsStatus>;
  /** Records the bundled version; a version that differs is INVALID_INPUT. */
  termsAccept(request: TermsAcceptRequest): Promise<TermsStatus>;

  /**
   * D31 push status and app-level intent. Both optional until a shell wires
   * the commands; the UI enables push controls and prompts only when both
   * functions exist.
   */
  pushStatus?(): Promise<PushState>;
  pushSetEnabled?(enabled: boolean): Promise<PushState>;

  /**
   * StoreKit membership entitlement. The server owns it: `membershipStatus`
   * is the only read path, and a purchase is confirmed by submitting the App
   * Store transaction id. Optional until a shell wires the commands; absent
   * means "unknown", which never blocks media.
   */
  membershipStatus?(): Promise<MembershipStatus>;
  membershipAppAccountToken?(): Promise<AppAccountTokenResponse>;
  membershipSubmitAppstore?(
    request: AppStoreVerifyRequest,
    context?: PendingMembershipContext,
  ): Promise<MembershipStatus>;

  /** CH-02 message reads and writes; the core owns ids and client-id dedupe. */
  messageList(request: MessageListRequest): Promise<MessageListResponse>;
  /**
   * Read-only push deeplink lookup: message id -> peer/relationship. Optional
   * until a shell exposes the command; the UI falls back to Chats when absent.
   */
  messagePeerGet?(
    request: MessagePeerGetRequest,
  ): Promise<MessagePeerGetResponse>;
  messageReveal(
    request: MessageRevealRequest,
  ): Promise<MessageRevealResponse>;
  messageSend(request: MessageSendRequest): Promise<MessageSendResponse>;
  messageRetry(request: MessageRetryRequest): Promise<MessageRetryResponse>;
  messageAck(request: MessageAckRequest): Promise<MessageAckResponse>;

  /**
   * S7 cache stats and cleanup (settings → storage). Every shell implements
   * these; a runtime failure still renders as an unreadable measurement.
   */
  cacheStatsGet(): Promise<CacheStatsResponse>;
  cacheClear(request: CacheClearRequest): Promise<CacheClearResponse>;
  /** Minimal settings get/update (cache cleanup interval lives here). */
  settingsGet(): Promise<Settings>;
  settingsUpdate(request: SettingsUpdateRequest): Promise<Settings>;
}
