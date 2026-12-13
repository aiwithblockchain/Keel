import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AccountDeleteRequest,
  AccountDeleteResponse,
  BlockListResponse,
  BlockRemoveResponse,
  BlockRequest,
  BlockedAddress,
  CacheClearRequest,
  CacheClearResponse,
  CacheStatsResponse,
  ConversationListResponse,
  ConversationMarkReadResponse,
  ConversationSummary,
  CoreInitRequest,
  CoreInitResponse,
  DirectoryLookupRequest,
  DirectoryLookupResponse,
  MessageAckRequest,
  MessageAckResponse,
  MessageListRequest,
  MessageListResponse,
  MessageRetryRequest,
  MessageRetryResponse,
  MessageSendRequest,
  MessageSendResponse,
  MnemonicPreviewResponse,
  NetworkEnableResponse,
  NetworkProbeResponse,
  PasswordRequest,
  ReportSubmitRequest,
  ReportSubmitResponse,
  RequestAcceptRequest,
  RequestListResponse,
  RequestRejectRequest,
  RequestRejectResponse,
  SessionLogoutResponse,
  SessionStatus,
  Settings,
  SettingsUpdateRequest,
  SyncPullRequest,
  SyncPullResponse,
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

/**
 * The Rust core surface exposed by the iOS shell.
 *
 * Every command registered by `src-tauri/src/lib.rs` — the core and vault
 * surface iOS exposes — is bridged; push stays unwired until its commands
 * exist, while settings and cache use the kernel JSON store and view-cache
 * helpers. Command arguments mirror the frozen request DTOs; the Rust side
 * owns validation and returns `CommandError` payloads on rejection.
 */
export interface IosCoreClient extends VaultCoreClient {
  coreInit(request: CoreInitRequest): Promise<CoreInitResponse>;
  /**
   * Opens the P0 network gate. The shared UI calls it once Home is on screen;
   * nothing before that (init, onboarding, locked) may reach the network.
   */
  networkEnable(): Promise<void>;
  /** Read-only reachability probe; never opens the gate or touches the vault. */
  networkProbe(): Promise<NetworkProbeResponse>;
  sessionStatus(): Promise<SessionStatus>;
  sessionLogin(): Promise<SessionStatus>;
  sessionLogout(): Promise<SessionLogoutResponse>;
  accountDelete(
    request: AccountDeleteRequest,
  ): Promise<AccountDeleteResponse>;
  directoryLookup(
    request: DirectoryLookupRequest,
  ): Promise<DirectoryLookupResponse>;
  messageSend(request: MessageSendRequest): Promise<MessageSendResponse>;
  messageRetry(request: MessageRetryRequest): Promise<MessageRetryResponse>;
  messageAck(request: MessageAckRequest): Promise<MessageAckResponse>;
  messageList(request: MessageListRequest): Promise<MessageListResponse>;
  conversationList(): Promise<ConversationListResponse>;
  conversationMarkRead(
    address: string,
  ): Promise<ConversationMarkReadResponse>;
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
  blockList(): Promise<BlockListResponse>;
  reportSubmit(
    request: ReportSubmitRequest,
  ): Promise<ReportSubmitResponse>;
  settingsGet(): Promise<Settings>;
  settingsUpdate(request: SettingsUpdateRequest): Promise<Settings>;
  cacheStatsGet(): Promise<CacheStatsResponse>;
  cacheClear(request: CacheClearRequest): Promise<CacheClearResponse>;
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
  /** Detaches every UI event listener; used for dev HMR teardown. */
  dispose(): void;
}

export function createIosCoreClient(): IosCoreClient {
  // Every `subscribeUiEvent` starts an async `listen`; `core_init` must wait
  // for these before the core replays lock events, or the replay is dropped.
  const pendingUiEventListens: Promise<unknown>[] = [];
  const teardowns = new Set<() => void>();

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

      const teardown = () => {
        active = false;
        unlisten?.();
        unlisten = null;
      };
      teardowns.add(teardown);

      return () => {
        teardown();
        teardowns.delete(teardown);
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

    dispose() {
      for (const teardown of teardowns) {
        teardown();
      }
      teardowns.clear();
    },

    coreInit(request) {
      return invoke<CoreInitResponse>("core_init", {
        locale: request.locale,
        appVersion: request.appVersion,
      });
    },

    async networkEnable(): Promise<void> {
      await invoke<NetworkEnableResponse>("network_enable");
    },

    networkProbe() {
      return invoke<NetworkProbeResponse>("network_probe");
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

    accountDelete(request) {
      return invoke<AccountDeleteResponse>("account_delete", { request });
    },

    directoryLookup(request) {
      return invoke<DirectoryLookupResponse>("directory_lookup", { request });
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

    conversationList() {
      return invoke<ConversationListResponse>("conversation_list");
    },

    conversationMarkRead(address) {
      return invoke<ConversationMarkReadResponse>("conversation_mark_read", {
        address,
      });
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

    blockList() {
      return invoke<BlockListResponse>("block_list");
    },

    reportSubmit(request) {
      return invoke<ReportSubmitResponse>("report_submit", { request });
    },

    settingsGet() {
      return invoke<Settings>("settings_get");
    },

    settingsUpdate(request) {
      return invoke<Settings>("settings_update", { request });
    },

    cacheStatsGet() {
      return invoke<CacheStatsResponse>("cache_stats_get");
    },

    cacheClear(request) {
      return invoke<CacheClearResponse>("cache_clear", { request });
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
  };
}
