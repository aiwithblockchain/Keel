import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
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
  MessageReceivedPayload,
  MessageRetryRequest,
  MessageRetryResponse,
  MessageSendRequest,
  MessageSendResponse,
  MembershipStatus,
  MnemonicPreviewResponse,
  NetworkProbeResponse,
  PasswordRequest,
  PeerProfileGetRequest,
  PeerProfileGetResponse,
  ProfileGetResponse,
  ProfileSetRequest,
  ProfileSetResponse,
  PushState,
  ReceiptUpdatedPayload,
  RelationUpdatedPayload,
  RelationsSyncResponse,
  RequestAcceptRequest,
  RequestListResponse,
  RequestRejectRequest,
  RequestRejectResponse,
  RequestUpdatedPayload,
  ReportSubmitRequest,
  ReportSubmitResponse,
  SessionLogoutResponse,
  SessionStatus,
  SessionUpdatedPayload,
  Settings,
  SettingsUpdateRequest,
  SyncPullRequest,
  SyncPullResponse,
  TermsAcceptRequest,
  TermsStatus,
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
import type { VaultCoreClient } from "@keel/ui";

import { assertCoreMembers } from "./coreContract.ts";
import { whenAppStateReady } from "./platform.ts";

/**
 * The Rust core surface exposed by the Android shell.
 *
 * Command arguments mirror the frozen v2 request DTOs; the Rust side owns
 * validation and returns `CommandError` payloads on rejection.
 */
export interface AndroidCoreClient extends VaultCoreClient {
  coreInit(request: CoreInitRequest): Promise<CoreInitResponse>;
  vaultPreviewMnemonic(): Promise<MnemonicPreviewResponse>;
  vaultCancelPreview(): Promise<void>;
  vaultSecretPreviewBegin(): Promise<void>;
  vaultSecretPreviewEnd(): Promise<void>;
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
   * Resolves once every UI event listener registered so far and the AppState
   * listeners have been attached to the Tauri event bridge. Rejects when a
   * listener fails to register or the bounded 900 ms wait times out (fail
   * closed: readiness is never reported optimistically); callers such as
   * `KeelApp.waitForUiEvents` catch the rejection and keep booting.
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

  /** Read-only reachability probe; forwarded to the kernel, no shell logic. */
  networkProbe(): Promise<NetworkProbeResponse>;

  /**
   * Opens an https/http/mailto link in the system handler. Any other scheme is
   * rejected by the shell before an intent is built; callers fall back to a
   * copyable plain-text link when this rejects.
   */
  openExternal(url: string): Promise<void>;

  /**
   * Opaque marker of the clipboard text right before the export page copies
   * the address. Empty when the clipboard has no text or the read failed; an
   * empty mark never authorizes a clear. The plaintext never reaches JS.
   */
  clipboardMark(): Promise<string>;

  /**
   * Clears the clipboard only when its text still matches `mark` (the user
   * has not copied something else meanwhile). Resolves false on a stale mark
   * or a failed call, leaving the clipboard untouched.
   */
  clipboardClearIfUnchanged(mark: string): Promise<boolean>;

  sessionStatus(): Promise<SessionStatus>;
  sessionLogin(): Promise<SessionStatus>;
  sessionLogout(): Promise<SessionLogoutResponse>;
  /**
   * S7 cache stats/cleanup and settings. All four work while the vault is
   * locked; the Rust core validates the settings patch.
   */
  cacheStatsGet(): Promise<CacheStatsResponse>;
  cacheClear(request: CacheClearRequest): Promise<CacheClearResponse>;
  settingsGet(): Promise<Settings>;
  settingsUpdate(request: SettingsUpdateRequest): Promise<Settings>;
  directoryLookup(
    request: DirectoryLookupRequest,
  ): Promise<DirectoryLookupResponse>;
  /** Answers `valid: false` for a malformed address instead of rejecting. */
  addressValidate(
    request: AddressValidateRequest,
  ): Promise<AddressValidateResponse>;
  messageSend(request: MessageSendRequest): Promise<MessageSendResponse>;
  messageRetry(request: MessageRetryRequest): Promise<MessageRetryResponse>;
  messageAck(request: MessageAckRequest): Promise<MessageAckResponse>;
  messageList(request: MessageListRequest): Promise<MessageListResponse>;
  messagePeerGet(
    request: MessagePeerGetRequest,
  ): Promise<MessagePeerGetResponse>;
  conversationList(): Promise<ConversationListResponse>;
  conversationMarkRead(
    address: string,
  ): Promise<ConversationMarkReadResponse>;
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
  syncPull(request: SyncPullRequest): Promise<SyncPullResponse>;
  requestList(): Promise<RequestListResponse>;
  requestAccept(
    request: RequestAcceptRequest,
  ): Promise<ConversationSummary>;
  requestReject(
    request: RequestRejectRequest,
  ): Promise<RequestRejectResponse>;
  blockAdd(request: BlockRequest): Promise<BlockedAddress>;
  blockRemove(request: BlockRequest): Promise<BlockRemoveResponse>;
  blockList(request?: BlockListRequest): Promise<BlockListResponse>;
  /** Local profile and peer profile; the kernel owns validation. */
  profileGet(): Promise<ProfileGetResponse>;
  profileSet(request: ProfileSetRequest): Promise<ProfileSetResponse>;
  peerProfileGet(
    request: PeerProfileGetRequest,
  ): Promise<PeerProfileGetResponse>;
  contactNoteSet(
    request: ContactNoteSetRequest,
  ): Promise<ContactNoteSetResponse>;
  relationsSync(cursor?: string): Promise<RelationsSyncResponse>;
  reportSubmit(request: ReportSubmitRequest): Promise<ReportSubmitResponse>;
  accountDelete(request: AccountDeleteRequest): Promise<AccountDeleteResponse>;
  accountDeleteUnlock(password: string): Promise<VaultStatus>;
  accountDeleteStatus(): Promise<AccountDeleteStatusResponse>;

  /** Installation-level terms record; no record means not accepted. */
  termsStatus(): Promise<TermsStatus>;
  /** Records the bundled version; a version that differs is INVALID_INPUT. */
  termsAccept(request: TermsAcceptRequest): Promise<TermsStatus>;

  /**
   * Server-owned membership entitlement. Android has no purchase channel, so
   * these wrappers only read/submit; the UI gate never blocks on Android.
   * Calling them before the Android Rust shell registers the commands fails
   * with a normal invoke error, which the UI treats as `unknown`.
   */
  membershipStatus(): Promise<MembershipStatus>;
  membershipAppAccountToken(): Promise<AppAccountTokenResponse>;
  membershipSubmitAppstore(
    request: AppStoreVerifyRequest,
  ): Promise<MembershipStatus>;

  /** Typed wrappers over `subscribeUiEvent`; same readiness and cancel rules. */
  subscribeMessageReceived(
    handler: (payload: MessageReceivedPayload) => void,
  ): () => void;
  subscribeRequestUpdated(
    handler: (payload: RequestUpdatedPayload) => void,
  ): () => void;
  subscribeReceiptUpdated(
    handler: (payload: ReceiptUpdatedPayload) => void,
  ): () => void;
  subscribeRelationUpdated(
    handler: (payload: RelationUpdatedPayload) => void,
  ): () => void;
  subscribeSessionUpdated(
    handler: (payload: SessionUpdatedPayload) => void,
  ): () => void;
}

export function createAndroidCoreClient(): AndroidCoreClient {
  const uiEventListenTimeoutMs = 900;
  // Every `subscribeUiEvent` starts an async `listen`; `core_init` must wait
  // for these before the core replays lock events, or the replay is dropped.
  const pendingUiEventListens: Promise<unknown>[] = [];

  const subscribeUiEvent = <K extends UiEventName>(
    name: K,
    handler: (payload: UiEventPayloads[K]) => void,
  ): (() => void) => {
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
    // rejectable so `whenUiEventsReady` can report the failure, and the
    // failure is logged (event name only) so a silent miss is observable.
    void pending.catch(() => {
      console.warn(`[keel] listen failed: ${name}`);
    });
    pendingUiEventListens.push(pending);

    return () => {
      active = false;
      unlisten?.();
      unlisten = null;
    };
  };

  const client: AndroidCoreClient = {
    subscribeUiEvent,

    async whenUiEventsReady(): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), uiEventListenTimeoutMs);
      });
      const settled = Promise.allSettled([
        ...pendingUiEventListens,
        whenAppStateReady(),
      ]).then((results) => ({ kind: "settled" as const, results }));
      const outcome = await Promise.race([settled, timeout]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (outcome === "timeout") {
        // Fail closed: a timeout rejects instead of reporting readiness. A
        // listener that finishes late can still settle `settled`, but events
        // emitted during `core_init` in this window are not replayed, and a
        // late completion never retroactively turns this call into ready.
        // `KeelApp.waitForUiEvents` races its own timer and catches this
        // rejection so boot continues; replay loss in this boundary is the
        // known fail-closed tradeoff. The next `whenUiEventsReady()` call
        // inspects the now-settled listeners and can resolve once they are up.
        console.warn(
          `[keel] UI event listeners did not finish registering within ${uiEventListenTimeoutMs}ms; events emitted during core_init may be lost`,
        );
        throw new Error("UI event listeners not ready before timeout");
      }
      const failed = outcome.results.filter(
        (result) => result.status === "rejected",
      ).length;
      if (failed > 0) {
        console.warn(
          `[keel] ${failed} UI event listener(s) failed to register; events emitted during core_init may be lost`,
        );
        throw new Error(
          `${failed} UI event listener(s) failed to register`,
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

    vaultSecretPreviewBegin() {
      return invoke<void>("vault_secret_preview_begin");
    },

    vaultSecretPreviewEnd() {
      return invoke<void>("vault_secret_preview_end");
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

    networkProbe() {
      return invoke<NetworkProbeResponse>("network_probe");
    },

    openExternal(url) {
      return invoke<void>("open_external", { url });
    },

    clipboardMark() {
      // A failed read is reported as "no mark": the export page then never
      // clears the clipboard instead of clearing something it cannot verify.
      return invoke<string>("clipboard_mark").catch(() => "");
    },

    clipboardClearIfUnchanged(mark) {
      return invoke<boolean>("clipboard_clear_if_unchanged", { mark }).catch(
        () => false,
      );
    },

    sessionStatus() {
      return invoke<SessionStatus>("session_status");
    },

    sessionLogin() {
      return invoke<SessionStatus>("session_login");
    },

    sessionLogout() {
      return invoke<SessionLogoutResponse>("session_logout");
    },

    cacheStatsGet() {
      return invoke<CacheStatsResponse>("cache_stats_get");
    },

    cacheClear(request) {
      return invoke<CacheClearResponse>("cache_clear", { request });
    },

    settingsGet() {
      return invoke<Settings>("settings_get");
    },

    settingsUpdate(request) {
      return invoke<Settings>("settings_update", { request });
    },

    directoryLookup(request) {
      return invoke<DirectoryLookupResponse>("directory_lookup", { request });
    },

    addressValidate(request) {
      return invoke<AddressValidateResponse>("address_validate", { request });
    },

    messageSend(request) {
      return invoke<MessageSendResponse>("message_send", { request });
    },

    messageRetry(request) {
      return invoke<MessageRetryResponse>("message_retry", { request });
    },

    messageAck(request) {
      return invoke<MessageAckResponse>("message_ack", { request });
    },

    messageList(request) {
      return invoke<MessageListResponse>("message_list", { request });
    },

    messagePeerGet(request) {
      return invoke<MessagePeerGetResponse>("message_peer_get", { request });
    },

    conversationList() {
      return invoke<ConversationListResponse>("conversation_list");
    },

    conversationMarkRead(address) {
      return invoke<ConversationMarkReadResponse>("conversation_mark_read", {
        address,
      });
    },

    conversationPinSet(address, pinned) {
      return invoke<ConversationPreferenceResponse>("conversation_pin_set", {
        address,
        pinned,
      });
    },

    conversationFoldSet(address, folded) {
      return invoke<ConversationPreferenceResponse>("conversation_fold_set", {
        address,
        folded,
      });
    },

    conversationMarkedUnreadSet(address, markedUnread) {
      return invoke<ConversationPreferenceResponse>(
        "conversation_marked_unread_set",
        {
          address,
          markedUnread,
        },
      );
    },

    conversationLocalDelete(address) {
      return invoke<ConversationLocalDeleteResponse>(
        "conversation_local_delete",
        { address },
      );
    },

    syncPull(request) {
      return invoke<SyncPullResponse>("sync_pull", { request });
    },

    requestList() {
      return invoke<RequestListResponse>("request_list");
    },

    requestAccept(request) {
      return invoke<ConversationSummary>("request_accept", { request });
    },

    requestReject(request) {
      return invoke<RequestRejectResponse>("request_reject", { request });
    },

    blockAdd(request) {
      return invoke<BlockedAddress>("block_add", { request });
    },

    blockRemove(request) {
      return invoke<BlockRemoveResponse>("block_remove", { request });
    },

    blockList(request) {
      return invoke<BlockListResponse>("block_list", {
        request: request ?? {},
      });
    },

    profileGet() {
      return invoke<ProfileGetResponse>("profile_get");
    },

    profileSet(request) {
      return invoke<ProfileSetResponse>("profile_set", { request });
    },

    peerProfileGet(request) {
      return invoke<PeerProfileGetResponse>("peer_profile_get", { request });
    },

    contactNoteSet(request) {
      return invoke<ContactNoteSetResponse>("contact_note_set", { request });
    },

    relationsSync(cursor) {
      return invoke<RelationsSyncResponse>("relations_sync", {
        request: { ...(cursor === undefined ? {} : { cursor }) },
      });
    },

    reportSubmit(request) {
      return invoke<ReportSubmitResponse>("report_submit", { request });
    },

    accountDelete(request) {
      return invoke<AccountDeleteResponse>("account_delete", { request });
    },

    accountDeleteUnlock(password) {
      return invoke<VaultStatus>("account_delete_unlock", { password });
    },

    accountDeleteStatus() {
      return invoke<AccountDeleteStatusResponse>("account_delete_status");
    },

    termsStatus() {
      return invoke<TermsStatus>("terms_status");
    },

    termsAccept(request) {
      return invoke<TermsStatus>("terms_accept", { request });
    },

    membershipStatus() {
      return invoke<MembershipStatus>("membership_status");
    },

    membershipAppAccountToken() {
      return invoke<AppAccountTokenResponse>("membership_app_account_token");
    },

    membershipSubmitAppstore(request) {
      return invoke<MembershipStatus>("membership_submit_appstore", { request });
    },

    subscribeMessageReceived(handler) {
      return subscribeUiEvent("message-received", handler);
    },

    subscribeRequestUpdated(handler) {
      return subscribeUiEvent("request-updated", handler);
    },

    subscribeReceiptUpdated(handler) {
      return subscribeUiEvent("receipt-updated", handler);
    },

    subscribeRelationUpdated(handler) {
      return subscribeUiEvent("relation-updated", handler);
    },

    subscribeSessionUpdated(handler) {
      return subscribeUiEvent("session-updated", handler);
    },
  };
  assertCoreMembers(client);
  return client;
}
