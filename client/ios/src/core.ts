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
  ConversationListResponse,
  ConversationLocalDeleteResponse,
  ConversationMarkReadResponse,
  ConversationPreferenceResponse,
  ConversationSummary,
  ContactNoteSetRequest,
  ContactNoteSetResponse,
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
  MessageRetryRequest,
  MessageRetryResponse,
  MessageSendRequest,
  MessageSendResponse,
  MembershipStatus,
  MnemonicPreviewResponse,
  NetworkEnableResponse,
  NetworkProbeResponse,
  PasswordRequest,
  PendingMembershipContext,
  PeerProfileGetRequest,
  PeerProfileGetResponse,
  ProfileGetResponse,
  ProfileSetRequest,
  ProfileSetResponse,
  PushState,
  ReportSubmitRequest,
  ReportSubmitResponse,
  RelationsSyncResponse,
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

/**
 * The Rust core surface exposed by the iOS shell.
 *
 * Every command registered by `src-tauri/src/lib.rs` — the core, vault and
 * push surface iOS exposes — is bridged; settings and cache use the kernel
 * JSON store and view-cache helpers. Command arguments mirror the frozen
 * request DTOs; the Rust side owns validation and returns `CommandError`
 * payloads on rejection.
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
  /** Read-only push state; never prompts or touches the network. */
  pushStatus(): Promise<PushState>;
  /** Changes app-level push intent; enable is the sole OS prompt entry. */
  pushSetEnabled(enabled: boolean): Promise<PushState>;
  /** Local terms-acceptance record; no network. */
  termsStatus(): Promise<TermsStatus>;
  termsAccept(request: TermsAcceptRequest): Promise<TermsStatus>;
  /** Server-owned membership entitlement; the only read path. */
  membershipStatus(): Promise<MembershipStatus>;
  /** Server-issued per-address token to pass into StoreKit purchases. */
  membershipAppAccountToken(): Promise<AppAccountTokenResponse>;
  /** Submits one App Store transaction id for server verification. */
  membershipSubmitAppstore(
    request: AppStoreVerifyRequest,
    context?: PendingMembershipContext,
  ): Promise<MembershipStatus>;
  accountDelete(
    request: AccountDeleteRequest,
  ): Promise<AccountDeleteResponse>;
  /**
   * Deletion-recovery unlock: only the normal vault password is accepted.
   * Duress and wrong passwords fail with AUTH_FAILED without erasing,
   * unlocking or touching any deletion marker.
   */
  accountDeleteUnlock(password: string): Promise<VaultStatus>;
  /** Two-phase deletion progress; required, no request parameters. */
  accountDeleteStatus(): Promise<AccountDeleteStatusResponse>;
  directoryLookup(
    request: DirectoryLookupRequest,
  ): Promise<DirectoryLookupResponse>;
  /**
   * Answers whether an address is a valid mainnet chat address. Invalid input
   * is a normal answer (`valid: false`), never a rejected command; `canonical`
   * is the lowercase kernel form, not a display transformation.
   */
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
  /** Local profile and peer profile (settings → profile, contact page). */
  profileGet(): Promise<ProfileGetResponse>;
  profileSet(request: ProfileSetRequest): Promise<ProfileSetResponse>;
  peerProfileGet(request: PeerProfileGetRequest): Promise<PeerProfileGetResponse>;
  contactNoteSet(request: ContactNoteSetRequest): Promise<ContactNoteSetResponse>;
  /** Opens a whitelisted http/https/mailto link in the system browser. */
  openExternal(url: string): Promise<void>;
  relationsSync(cursor?: string): Promise<RelationsSyncResponse>;
  reportSubmit(
    request: ReportSubmitRequest,
  ): Promise<ReportSubmitResponse>;
  settingsGet(): Promise<Settings>;
  settingsUpdate(request: SettingsUpdateRequest): Promise<Settings>;
  cacheStatsGet(): Promise<CacheStatsResponse>;
  cacheClear(request: CacheClearRequest): Promise<CacheClearResponse>;
  vaultPreviewMnemonic(): Promise<MnemonicPreviewResponse>;
  vaultCancelPreview(): Promise<void>;
  vaultSecretPreviewBegin(): Promise<void>;
  vaultSecretPreviewEnd(): Promise<void>;
  /**
   * The pasteboard's change marker, read without the paste prompt. The export
   * page pairs it with `clipboardClearIfUnchanged` so its 60-second timer
   * only clears the value it copied.
   */
  clipboardMark(): Promise<string>;
  /**
   * Clears the pasteboard only when its change marker still equals `mark`;
   * resolves with whether the pasteboard was cleared.
   */
  clipboardClearIfUnchanged(mark: string): Promise<boolean>;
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

type OptionalVaultMember = {
  [K in keyof VaultCoreClient]-?: undefined extends VaultCoreClient[K]
    ? K
    : never;
}[keyof VaultCoreClient];

/**
 * Optional `VaultCoreClient` members the iOS shell actually implements.
 * Shared UI treats a missing optional member as "not supported" and silently
 * skips the feature, so the shell declares every capability it supports and
 * checks them at client construction (fail closed, never degrade quietly).
 *
 * Scope: method-typed members only, and the check means "exists and is a
 * function" (not arity or behaviour). If @keel/ui ever makes one of these
 * required, drop it from this list; the `satisfies` error that follows is the
 * expected synchronization point, not a regression.
 */
export const IOS_CLIENT_CAPABILITIES = [
  "networkEnable",
  "networkProbe",
  "pushStatus",
  "pushSetEnabled",
  "openExternal",
  "vaultEnableBiometric",
  "vaultDisableBiometric",
  "vaultUnlockBiometric",
  "vaultSecretPreviewBegin",
  "vaultSecretPreviewEnd",
  "clipboardMark",
  "clipboardClearIfUnchanged",
  "whenUiEventsReady",
  "blockAdd",
  "relationsSync",
  "membershipStatus",
  "membershipAppAccountToken",
  "membershipSubmitAppstore",
  "addressValidate",
  "messagePeerGet",
] as const satisfies readonly OptionalVaultMember[];

/**
 * Optional shared members the iOS shell deliberately does not implement.
 * Every entry must carry a one-line reason; the runtime capability test fails
 * when a member is in neither this list nor `IOS_CLIENT_CAPABILITIES`.
 *
 * Together with the compile-time `AssertNever` guard below this gives two
 * layers: TypeScript stops the build when @keel/ui grows an optional member
 * that is unclassified, and the runtime test independently re-derives the
 * shared list from its source so a missed classification cannot pass quietly.
 */
export const IOS_NOT_IMPLEMENTED = [] as const satisfies readonly OptionalVaultMember[];

type ClassifiedOptionalMembers =
  | (typeof IOS_CLIENT_CAPABILITIES)[number]
  | (typeof IOS_NOT_IMPLEMENTED)[number];
type UnclassifiedOptionalMembers = Exclude<
  OptionalVaultMember,
  ClassifiedOptionalMembers
>;
type AssertNever<T extends never> = T;
// Fails the build when @keel/ui grows an optional member: classify it here
// (implement it, or record it as unsupported) before shipping.
export type AllOptionalMembersClassified = AssertNever<UnclassifiedOptionalMembers>;

/** Fails closed when a listed capability is not callable on the adapter. */
export function assertClientCapabilities(client: IosCoreClient): void {
  for (const name of IOS_CLIENT_CAPABILITIES) {
    if (typeof client[name] !== "function") {
      throw new Error(`iOS core client is missing ${name}()`);
    }
  }
}

const PUSH_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

function normalizePushWakePayload(
  payload: unknown,
): UiEventPayloads["push-wake"] {
  if (payload === null || typeof payload !== "object") {
    return {};
  }
  const messageId = (payload as { messageId?: unknown }).messageId;
  return typeof messageId === "string" &&
    PUSH_MESSAGE_ID_PATTERN.test(messageId)
    ? { messageId }
    : {};
}

function mergePushWakePayload(
  current: UiEventPayloads["push-wake"] | null,
  incoming: unknown,
): UiEventPayloads["push-wake"] {
  const next = normalizePushWakePayload(incoming);
  return next.messageId !== undefined ? next : (current ?? {});
}

export function createIosCoreClient(): IosCoreClient {
  // Every `subscribeUiEvent` starts an async `listen`; `core_init` must wait
  // for these before the core replays lock events, or the replay is dropped.
  const pendingUiEventListens: Promise<unknown>[] = [];
  const teardowns = new Set<() => void>();
  // The native push-wake bridge listener is registered eagerly so a cold-start
  // wake flushed by `core_init` is never emitted before JS can hear it. Wakes
  // that arrive before any screen subscribes merge into one payload (latest
  // valid messageId) and replay to every subscriber present at flush time.
  const pushWakeSubscribers = new Set<
    (payload: UiEventPayloads["push-wake"]) => void
  >();
  let pendingPushWake: UiEventPayloads["push-wake"] | null = null;
  let pendingPushWakeScheduled = false;
  const flushPendingPushWake = () => {
    pendingPushWakeScheduled = false;
    if (pendingPushWake === null || pushWakeSubscribers.size === 0) {
      return;
    }
    const payload = pendingPushWake;
    pendingPushWake = null;
    for (const handler of [...pushWakeSubscribers]) {
      handler(payload);
    }
  };
  const schedulePendingPushWakeReplay = () => {
    if (pendingPushWakeScheduled) {
      return;
    }
    pendingPushWakeScheduled = true;
    queueMicrotask(flushPendingPushWake);
  };
  let pushWakeBridgeActive = true;
  let pushWakeBridgeUnlisten: UnlistenFn | null = null;
  const stopPushWakeBridge = () => {
    pushWakeBridgeActive = false;
    pushWakeBridgeUnlisten?.();
    pushWakeBridgeUnlisten = null;
  };
  teardowns.add(stopPushWakeBridge);
  const pushWakeBridge = listen<UiEventPayloads["push-wake"]>(
    "push-wake",
    (event) => {
      if (pendingPushWake !== null) {
        pendingPushWake = mergePushWakePayload(pendingPushWake, event.payload);
        return;
      }
      if (pushWakeSubscribers.size === 0) {
        pendingPushWake = mergePushWakePayload(null, event.payload);
        return;
      }
      const payload = normalizePushWakePayload(event.payload);
      for (const handler of [...pushWakeSubscribers]) {
        handler(payload);
      }
    },
  ).then((stop) => {
    if (pushWakeBridgeActive) {
      pushWakeBridgeUnlisten = stop;
    } else {
      stop();
    }
  });
  void pushWakeBridge.catch(() => undefined);
  pendingUiEventListens.push(pushWakeBridge);

  const client: IosCoreClient = {
    subscribeUiEvent<K extends UiEventName>(
      name: K,
      handler: (payload: UiEventPayloads[K]) => void,
    ): () => void {
      if (name === "push-wake") {
        const wakeHandler = handler as (
          payload: UiEventPayloads["push-wake"],
        ) => void;
        pushWakeSubscribers.add(wakeHandler);
        if (pendingPushWake !== null) {
          schedulePendingPushWakeReplay();
        }
        const teardown = () => {
          pushWakeSubscribers.delete(wakeHandler);
        };
        teardowns.add(teardown);
        return () => {
          teardown();
          teardowns.delete(teardown);
        };
      }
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

    pushStatus() {
      return invoke<PushState>("push_status");
    },

    pushSetEnabled(enabled) {
      return invoke<PushState>("push_set_enabled", { enabled });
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

    membershipSubmitAppstore(request, context) {
      return invoke<MembershipStatus>(
        "membership_submit_appstore",
        context === undefined ? { request } : { request, context },
      );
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

    openExternal(url) {
      return invoke<void>("open_external", { url });
    },

    relationsSync(cursor) {
      return invoke<RelationsSyncResponse>("relations_sync", {
        request: { cursor },
      });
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

    vaultSecretPreviewBegin() {
      return invoke<void>("vault_secret_preview_begin");
    },

    vaultSecretPreviewEnd() {
      return invoke<void>("vault_secret_preview_end");
    },

    clipboardMark() {
      return invoke<string>("clipboard_mark");
    },

    clipboardClearIfUnchanged(mark) {
      return invoke<boolean>("clipboard_clear_if_unchanged", { mark });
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
  assertClientCapabilities(client);
  return client;
}
