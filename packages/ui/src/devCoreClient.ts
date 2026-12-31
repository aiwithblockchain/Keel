import {
  AVATAR_POOL_SIZE,
  CONTRACT_VERSION,
  REPORT_CATEGORIES,
  TERMS_VERSION,
  UI_EVENTS,
  isPossibleSpamPreview,
  type AccountDeleteRequest,
  type AccountDeleteResponse,
  type AccountDeleteStatusResponse,
  type AutoLockMinutes,
  type BlockedAddress,
  type BlockListRequest,
  type BlockListResponse,
  type BlockRemoveResponse,
  type BlockRequest,
  type CacheCleanupInterval,
  type CacheClearRequest,
  type CacheClearResponse,
  type CacheStatsResponse,
  type CommandError,
  type ContactNoteSetRequest,
  type ContactNoteSetResponse,
  type ConversationListResponse,
  type ConversationLocalDeleteResponse,
  type ConversationMarkReadResponse,
  type ConversationPreferenceResponse,
  type ConversationSummary,
  type CoreInitResponse,
  type DirectoryLookupRequest,
  type DirectoryLookupResponse,
  type Message,
  type MessageAckRequest,
  type MessageAckResponse,
  type MessageListRequest,
  type MessageListResponse,
  type MessagePeerGetRequest,
  type MessagePeerGetResponse,
  type MessageRevealRequest,
  type MessageRevealResponse,
  type MessageRetryRequest,
  type MessageRetryResponse,
  type MessageSendRequest,
  type MessageSendResponse,
  type MessageRequest,
  type MnemonicPreviewResponse,
  type PasswordRequest,
  type PeerProfileGetRequest,
  type PeerProfileGetResponse,
  type ProfileGetResponse,
  type ProfileSetRequest,
  type ProfileSetResponse,
  type PushState,
  type RequestAcceptRequest,
  type RequestListResponse,
  type RequestRejectRequest,
  type RequestRejectResponse,
  type RelationsSyncResponse,
  type ReportSubmitRequest,
  type ReportSubmitResponse,
  type SessionLogoutResponse,
  type SessionStatus,
  type Settings,
  type SettingsUpdateRequest,
  type SyncPullRequest,
  type SyncPullResponse,
  type TermsAcceptRequest,
  type TermsStatus,
  type UiEventName,
  type VaultAddressResponse,
  type VaultChangePasswordRequest,
  type VaultCommitRequest,
  type VaultEnableDuressRequest,
  type VaultExportMnemonicResponse,
  type VaultImportRequest,
  type VaultLockReason,
  type VaultStatus,
  type VaultValidateMnemonicRequest,
  type VaultValidateMnemonicResponse,
} from "@keel/contracts";

import { validateNickname } from "./avatar.ts";
import { demoRequestReveal, isDemoAddress } from "./demo/demoStore.ts";
import { validateNote } from "./note.ts";
import { MIN_PASSWORD_CHARS, passwordLength } from "./password.ts";
import { isValidPushMessageId } from "./pushTarget.ts";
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

// Dev fixture addresses are short fake samples: only the `kl1` prefix and
// the lowercase body mirror production.
const FAKE_ADDRESS = "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u";

/** Directory-only dev peer for the CH-03 success path (no fixtures yet). */
const DEV_NEW_PEER = "kl1qdev0erin9t2v4x6z8b1d3f5h7j9k2m4n6p";

/**
 * Dev stand-in for the kernel's default-avatar derivation. The real kernel
 * hashes the canonical address with SHA-256; any stable 0..143 mapping is
 * enough to exercise the UI, so a small FNV-1a hash keeps this module free of
 * crypto dependencies.
 */
function derivedAvatarId(address: string): number {
  let hash = 2_166_136_261;
  const canonical = address.toLowerCase();
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % AVATAR_POOL_SIZE;
}

/** Fake rows so the dev shell can render CH-00 without a core. */
function devConversations(): ConversationSummary[] {
  const now = Date.now();
  return [
    {
      address: "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u",
      unread: 2,
      lastMessageAt: now - 4 * 60_000,
      relation: "accepted",
      lastPreview: "See you at six?",
      peerNickname: "Alice",
      peerAvatarId: derivedAvatarId("kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u"),
      peerAvatarSource: "derived",
    },
    {
      address: "kl1qdev0bob2x8m3n5p7r9s1t3v5w7y9z2a4b6",
      unread: 0,
      lastMessageAt: now - 3 * 3600_000,
      relation: "accepted",
      lastPreview: "Sent the address.",
      peerNickname: "Bob",
      peerAvatarId: derivedAvatarId("kl1qdev0bob2x8m3n5p7r9s1t3v5w7y9z2a4b6"),
      peerAvatarSource: "derived",
    },
    {
      address: "kl1qdev0carol3y9n4p6r8s2t5v7w9x2z4a6b8c0d2",
      unread: 0,
      lastMessageAt: now - 26 * 3600_000,
      relation: "requested",
      lastPreview: "Hi, is this Keel?",
      lastMessageStatus: "expired",
      peerAvatarId: derivedAvatarId("kl1qdev0carol3y9n4p6r8s2t5v7w9x2z4a6b8c0d2"),
      peerAvatarSource: "derived",
    },
    {
      address: "kl1qdev0dave4w6y8z2b5c7d9e1f3g5h7j9k2m4n",
      unread: 0,
      lastMessageAt: now - 2 * 3600_000,
      relation: "requested",
      lastPreview: "Hey — is this the right address?",
      peerAvatarId: derivedAvatarId("kl1qdev0dave4w6y8z2b5c7d9e1f3g5h7j9k2m4n"),
      peerAvatarSource: "derived",
    },
  ];
}

/**
 * Fake pending requests so the dev shell can render CH-01. The second preview
 * hits the local spam table ("gift card") so the folded state is exercisable.
 */
function devRequests(): MessageRequest[] {
  const now = Date.now();
  const rows = [
    {
      id: "dev-req-unknown",
      previewMessageId: "dev-req-unknown-preview",
      peer: "kl1qdev0dave4w6y8z2b5c7d9e1f3g5h7j9k2m4n",
      receivedAt: now - 20 * 60_000,
      preview: "Hey — is this the right address?",
      peerAvatarId: derivedAvatarId("kl1qdev0dave4w6y8z2b5c7d9e1f3g5h7j9k2m4n"),
    },
    {
      id: "dev-req-spam",
      previewMessageId: "dev-req-spam-preview",
      peer: "kl1qdev0spam5t7v9x2z4b6c8d1e3f5g7h9j2k4m6",
      receivedAt: now - 32 * 60_000,
      preview: "WIN a $500 gift card now — claim today",
      peerAvatarId: derivedAvatarId("kl1qdev0spam5t7v9x2z4b6c8d1e3f5g7h9j2k4m6"),
    },
  ];
  return rows.map((row) => ({
    ...row,
    filtered: isPossibleSpamPreview(row.preview),
  }));
}

/** One blocked address so ST-05 has a row and an empty state after unblock. */
function devBlocked(): BlockedAddress[] {
  return [
    {
      address: "kl1qdev0blocked8m2p4r6t8v1x3z5b7d9f2h4j6k",
      blockedAt: Date.now() - 2 * 86_400_000,
    },
  ];
}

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
    case "session-updated":
      return typeof payload.loggedIn === "boolean";
    case "ws-status":
      return (
        payload.state === "connected" ||
        payload.state === "disconnected" ||
        payload.state === "stopped"
      );
    case "receipt-updated":
      return (
        typeof payload.messageId === "string" &&
        typeof payload.status === "string"
      );
    case "messages-expired": {
      // Contract payload is identifiers only; never accept address/peer fields
      // or any other contract-external key.
      const keys = Object.keys(payload);
      if (keys.some((key) => key === "addresses" || key === "peer")) {
        return false;
      }
      if (keys.some((key) => key !== "messageIds" && key !== "mediaIds")) {
        return false;
      }
      const messageIds = payload.messageIds;
      const mediaIds = payload.mediaIds;
      if (!Array.isArray(messageIds) || messageIds.length === 0) {
        return false;
      }
      if (
        !messageIds.every(
          (id): id is string =>
            typeof id === "string" && id.trim().length > 0,
        )
      ) {
        return false;
      }
      return (
        Array.isArray(mediaIds) &&
        mediaIds.every(
          (id): id is string =>
            typeof id === "string" && id.trim().length > 0,
        )
      );
    }
    case "push-wake": {
      const keys = Object.keys(payload);
      if (keys.length === 0) {
        return true;
      }
      if (keys.length !== 1 || keys[0] !== "messageId") {
        return false;
      }
      return isValidPushMessageId(payload.messageId);
    }
    case "soft-locked":
    case "media-upload-progress":
    case "media-download-progress":
      return true;
    default:
      return false;
  }
}

export interface DevCoreClient extends VaultCoreClient {
  messagePeerGet(
    request: MessagePeerGetRequest,
  ): Promise<MessagePeerGetResponse>;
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
  let signedIn = false;
  let cacheCleanupInterval: CacheCleanupInterval = "daily";
  let autoLockMinutes: AutoLockMinutes = 60;
  let autoDecryptMessages = true;
  // Dev-shell persistence only. The native kernel owns the same field, but
  // the expiry consumer (local cleanup / early server-copy deletion) is not
  // implemented yet.
  // core 消费缺口：messageExpirySecs 尚无本地定时清理/提前删除服务器副本执行逻辑；该入口在 core 消费落地前不得随对外发布版本放行，不作为已完成隐私功能验收。
  let messageExpirySecs: number | null = null;
  let cacheCleared = false;
  // Installation-level acceptance; survives lock/logout like the real record.
  let termsAcceptedAt: number | undefined;
  const termsStatusNow = (): TermsStatus => ({
    currentVersion: TERMS_VERSION,
    ...(termsAcceptedAt === undefined
      ? {}
      : { acceptedVersion: TERMS_VERSION, acceptedAt: termsAcceptedAt }),
  });
  const conversations = devConversations();
  // Deleted chats keep their accepted row/profile/note but stay hidden until a
  // new message in either direction returns them to the normal group.
  const hiddenConversations = new Set<string>();
  const requests = devRequests();
  const blocked = devBlocked();
  // Local profile and per-peer notes (§3). Memory only: the dev shell has no
  // database, and a reload is a fresh install.
  let profileNickname: string | null = null;
  let profileAvatarId: number | null = null;
  const peerNotes = new Map<string, string>();
  // Nicknames the dev rows pretend arrived with messages.
  const peerProfiles = new Map<string, string>();
  for (const row of conversations) {
    if (row.peerNickname) {
      peerProfiles.set(row.address.toLowerCase(), row.peerNickname);
    }
  }
  let devNextId = 1;
  const devClientIds = new Map<string, string>();
  type DevDeleteMarker =
    | { kind: "intent"; nonce: string }
    | {
        kind: "accepted";
        nonce: string;
        taskId: string;
        acceptedAt: number;
        updatedAt: number;
        polls: number;
      }
    | {
        kind: "confirmed";
        nonce: string;
        taskId?: string;
        acceptedAt: number;
        updatedAt: number;
        completedAt?: number;
      };
  let deleteMarker: DevDeleteMarker | null = null;
  const testValue = (name: string): unknown =>
    typeof window !== "undefined"
      ? (window as unknown as Record<string, unknown>)[name]
      : undefined;
  const testFlag = (name: string): boolean => testValue(name) === true;
  const testText = (name: string): string | undefined => {
    const value = testValue(name);
    return typeof value === "string" ? value : undefined;
  };
  // Dev-only fixture for the missing-preview request-reveal error path.
  if (testFlag("__keelTestMissingRequestPreview")) {
    const peer = "kl1qdev0nopreview9x7k2m4p8s6v3n5t0w7r1y4u";
    requests.push({
      id: "dev-req-nopreview",
      previewMessageId: "dev-req-nopreview-preview",
      peer,
      receivedAt: Date.now(),
      peerAvatarId: derivedAvatarId(peer),
      filtered: false,
    });
  }
  const legacyDeleteMarker = (): "intent" | "accepted" | null => {
    const value = testText("__keelTestLegacyAccountDelete");
    if (value === "accepted" || value === "legacy-accepted") {
      return "accepted";
    }
    if (value === "intent" || value === "legacy-intent") {
      return "intent";
    }
    return null;
  };
  const clearDeleteTestMarkers = () => {
    if (typeof window === "undefined") {
      return;
    }
    const flags = window as unknown as Record<string, unknown>;
    delete flags.__keelTestLegacyAccountDelete;
    delete flags.__keelTestSuspiciousAccountDelete;
  };
  const clearBlockedTestFlags = () => {
    if (typeof window === "undefined") {
      return;
    }
    const flags = window as unknown as Record<string, unknown>;
    delete flags.__keelTestBlockedSend;
    delete flags.__keelTestBlockListFail;
    delete flags.__keelTestLocalBlockListFail;
  };
  const eraseDevLocalVault = () => {
    initialized = false;
    unlocked = false;
    signedIn = false;
    vaultPassword = "";
    duressPassword = null;
    preview = null;
    conversations.length = 0;
    hiddenConversations.clear();
    requests.length = 0;
    blocked.length = 0;
    messageStore.clear();
    peerProfiles.clear();
    peerNotes.clear();
    profileNickname = null;
    profileAvatarId = null;
    clearBlockedTestFlags();
  };
  const completeConfirmedDelete = (
    marker: Extract<DevDeleteMarker, { kind: "confirmed" }>,
  ): AccountDeleteStatusResponse => {
    if (testFlag("__keelTestFailAccountDeleteLocalErase")) {
      throw { code: "INTERNAL" } satisfies CommandError;
    }
    eraseDevLocalVault();
    deleteMarker = null;
    clearDeleteTestMarkers();
    return {
      phase: "done",
      ...(marker.taskId !== undefined ? { taskId: marker.taskId } : {}),
      acceptedAt: marker.acceptedAt,
      updatedAt: marker.updatedAt,
      completedAt: marker.completedAt ?? Date.now(),
    };
  };

  const messageStore = new Map<string, Message[]>();
  {
    const [alice, bob, carol] = conversations;
    const now = Date.now();
    if (alice) {
      // Enough history that CH-02 needs several "Load earlier" pages.
      const history: Message[] = Array.from({ length: 117 }, (_, index) => ({
        id: `dev-alice-hist-${index + 1}`,
        address: alice.address,
        direction: index % 2 === 0 ? "in" : "out",
        status: "delivered",
        sentAt: now - (7 * 60_000) - (117 - index) * 60_000,
        text: `Earlier message ${index + 1}`,
      }));
      messageStore.set(alice.address, [
        ...history,
        {
          id: "dev-alice-1",
          address: alice.address,
          direction: "in",
          status: "delivered",
          sentAt: now - 7 * 60_000,
          text: "Hey — are we still on for 6?",
        },
        {
          id: "dev-alice-2",
          address: alice.address,
          direction: "out",
          status: "delivered",
          sentAt: now - 6 * 60_000,
          text: "Yes. I’ll bring the notes.",
        },
        {
          id: "dev-alice-3",
          address: alice.address,
          direction: "in",
          status: "delivered",
          sentAt: now - 4 * 60_000,
          text: "See you at six?",
        },
        {
          id: "dev-alice-img-in",
          address: alice.address,
          direction: "in",
          status: "delivered",
          kind: "media",
          sentAt: now - 3 * 60_000,
          text: "The new sign",
          attachments: [
            {
              attachmentId: "dev-att-in-1",
              kind: "image",
              mime: "image/jpeg",
              plaintextSize: 184_320,
              mediaId: "dev-media-image-in-1",
              previewMediaId: "dev-media-image-in-1-preview",
              width: 1280,
              height: 960,
            },
          ],
        },
        {
          id: "dev-alice-img-out",
          address: alice.address,
          direction: "out",
          status: "delivered",
          kind: "media",
          sentAt: now - 2 * 60_000,
          attachments: [
            {
              attachmentId: "dev-att-out-1",
              kind: "image",
              mime: "image/jpeg",
              plaintextSize: 204_800,
              mediaId: "dev-media-image-out-1",
              previewMediaId: "dev-media-image-out-1-preview",
              width: 1200,
              height: 900,
            },
          ],
        },
        {
          id: "dev-alice-voice-in",
          address: alice.address,
          direction: "in",
          status: "delivered",
          kind: "media",
          sentAt: now - 90_000,
          attachments: [
            {
              attachmentId: "dev-att-in-2",
              kind: "voice",
              mime: "audio/mp4",
              plaintextSize: 67_200,
              mediaId: "dev-media-voice-in-1",
              durationMs: 4_200,
            },
          ],
        },
        {
          id: "dev-alice-voice-out",
          address: alice.address,
          direction: "out",
          status: "delivered",
          kind: "media",
          sentAt: now - 45_000,
          attachments: [
            {
              attachmentId: "dev-att-out-2",
              kind: "voice",
              mime: "audio/mp4",
              plaintextSize: 49_600,
              mediaId: "dev-media-voice-out-1",
              durationMs: 3_100,
            },
          ],
        },
      ]);
    }
    if (bob) {
      messageStore.set(bob.address, [
        {
          id: "dev-bob-expired",
          address: bob.address,
          direction: "in",
          status: "expired",
          sentAt: now - 5 * 3600_000,
          text: "This message has expired.",
        },
        {
          id: "dev-bob-undecodable",
          address: bob.address,
          direction: "in",
          status: "delivered",
          sentAt: now - 4 * 3600_000,
          undecodable: true,
        },
        {
          id: "dev-bob-1",
          address: bob.address,
          direction: "out",
          status: "sent",
          sentAt: now - 3 * 3600_000,
          text: "Sent the address.",
        },
      ]);
    }
    if (carol) {
      messageStore.set(carol.address, [
        {
          id: "dev-carol-1",
          address: carol.address,
          direction: "out",
          status: "expired",
          sentAt: now - 26 * 3600_000,
          text: "Hi, is this Keel?",
        },
      ]);
    }
  }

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

  let push: PushState = {
    enabled: true,
    permission: "undetermined",
    tokenAvailable: false,
  };
  const pushSnapshot = (): PushState => ({ ...push });

  // The effective id is the stored pick, else the derived default (§2).
  const profileResponse = (): ProfileGetResponse => {
    const effective = profileAvatarId ?? derivedAvatarId(FAKE_ADDRESS);
    return {
      ...(profileNickname !== null ? { nickname: profileNickname } : {}),
      ...(profileAvatarId !== null ? { avatarId: profileAvatarId } : {}),
      effectiveAvatarId: effective,
      avatarSource: profileAvatarId !== null ? "set" : "derived",
    };
  };

  // Mirrors rows::peer_key normalization; the dev fixtures also include the
  // demo: namespace so the sample world can reach this client.
  const normalizePeer = (raw: string): string => {
    const peer = raw.trim().toLowerCase();
    if (!/^kl1[a-z0-9]{10,}$/.test(peer) && !peer.startsWith("demo:")) {
      throw invalidInput();
    }
    return peer;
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
      return { contractVersion: CONTRACT_VERSION, vault: status(), push: pushSnapshot() };
    },

    async pushStatus(): Promise<PushState> {
      return pushSnapshot();
    },

    async pushSetEnabled(enabled: boolean): Promise<PushState> {
      if (!enabled) {
        push = { ...push, enabled: false };
        return pushSnapshot();
      }
      if (push.permission === "undetermined") {
        push = { ...push, enabled: true, permission: "granted", tokenAvailable: true };
      } else {
        push = { ...push, enabled: true };
      }
      return pushSnapshot();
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

    async vaultExportMnemonic(password): Promise<VaultExportMnemonicResponse> {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (password !== vaultPassword) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      return { words: [...FAKE_WORDS] };
    },

    async vaultSecretPreviewBegin() {},

    async vaultSecretPreviewEnd() {},

    async clipboardMark() {
      return "dev-mark";
    },

    async clipboardClearIfUnchanged() {
      return true;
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
        passwordLength(request.newPassword) < MIN_PASSWORD_CHARS ||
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
        passwordLength(request.duressPassword) < MIN_PASSWORD_CHARS ||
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

    // The dev shell has no network layer, so the probe always "reaches".
    async networkProbe() {
      return { reachable: true };
    },

    async settingsGet(): Promise<Settings> {
      return {
        autoDecryptMessages,
        autoLockMinutes,
        messageExpirySecs,
        cacheCleanupInterval,
      };
    },

    async settingsUpdate(request: SettingsUpdateRequest): Promise<Settings> {
      if (request.patch.cacheCleanupInterval) {
        cacheCleanupInterval = request.patch.cacheCleanupInterval;
      }
      if (request.patch.autoLockMinutes) {
        autoLockMinutes = request.patch.autoLockMinutes;
      }
      if (request.patch.messageExpirySecs !== undefined) {
        messageExpirySecs = request.patch.messageExpirySecs;
      }
      if (request.patch.autoDecryptMessages !== undefined) {
        autoDecryptMessages = request.patch.autoDecryptMessages;
      }
      return {
        autoDecryptMessages,
        autoLockMinutes,
        messageExpirySecs,
        cacheCleanupInterval,
      };
    },

    // Fixed S7 stub: sizes are stable so screenshots and checks stay readable;
    // a successful clear empties the cache categories until a reload.
    async cacheStatsGet(): Promise<CacheStatsResponse> {
      const categories = cacheCleared
        ? [
            { id: "viewCache" as const, bytes: 0, fileCount: 0 },
            { id: "thumbnails" as const, bytes: 0, fileCount: 0 },
            { id: "logs" as const, bytes: 0, fileCount: 0 },
            { id: "orphanTemp" as const, bytes: 0, fileCount: 0 },
          ]
        : [
            { id: "viewCache" as const, bytes: 1_310_720, fileCount: 5 },
            { id: "thumbnails" as const, bytes: 0, fileCount: 0 },
            { id: "logs" as const, bytes: 0, fileCount: 0 },
            { id: "orphanTemp" as const, bytes: 524_288, fileCount: 2 },
          ];
      return {
        totalBytes: categories.reduce((sum, row) => sum + row.bytes, 0),
        categories,
        userData: {
          databaseBytes: 8_388_608,
          mediaObjectsBytes: 2_097_152,
          draftBytes: 262_144,
        },
        precise: true,
        measuredAt: Date.now(),
      };
    },

    async cacheClear(_request: CacheClearRequest): Promise<CacheClearResponse> {
      cacheCleared = true;
      return {
        freedBytes: 1_835_008,
        results: [
          {
            id: "viewCache",
            freedBytes: 1_310_720,
            fileCount: 5,
            ok: true,
          },
          {
            id: "orphanTemp",
            freedBytes: 524_288,
            fileCount: 2,
            ok: true,
          },
        ],
        skippedActive: 0,
      };
    },

    async sessionStatus(): Promise<SessionStatus> {
      return {
        loggedIn: initialized && signedIn,
        address: initialized ? FAKE_ADDRESS : undefined,
        // Dev mirror: a signed-in session reports a live stream.
        ...(signedIn ? { connection: { state: "connected" as const } } : {}),
      };
    },

    async sessionLogin(): Promise<SessionStatus> {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      signedIn = true;
      return { loggedIn: true, address: FAKE_ADDRESS };
    },

    async sessionLogout(): Promise<SessionLogoutResponse> {
      signedIn = false;
      return { loggedOut: true };
    },

    async conversationList(): Promise<ConversationListResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      return {
        conversations: conversations
          .filter(
            (row) =>
              !hiddenConversations.has(row.address.toLowerCase()) &&
              row.relation !== "blocked",
          )
          .map((row) => {
            const peerNote = peerNotes.get(row.address.toLowerCase());
            return peerNote ? { ...row, peerNote } : { ...row };
          }),
      };
    },

    async conversationMarkRead(
      address: string,
    ): Promise<ConversationMarkReadResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const row = conversations.find(
        (candidate) => candidate.address.toLowerCase() === address.toLowerCase(),
      );
      if (row) {
        row.unread = 0;
        row.markedUnread = false;
      }
      return { address, unread: 0 };
    },

    async conversationPinSet(
      address: string,
      pinned: boolean,
    ): Promise<ConversationPreferenceResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const peer = normalizePeer(address);
      const row = conversations.find(
        (candidate) => candidate.address.toLowerCase() === peer,
      );
      if (!row) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      row.pinned = pinned;
      if (pinned) {
        row.folded = false;
      }
      return {
        address: row.address,
        pinned: row.pinned === true,
        folded: row.folded === true,
        markedUnread: row.markedUnread === true,
      };
    },

    async conversationFoldSet(
      address: string,
      folded: boolean,
    ): Promise<ConversationPreferenceResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const peer = normalizePeer(address);
      const row = conversations.find(
        (candidate) => candidate.address.toLowerCase() === peer,
      );
      if (!row) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      row.folded = folded;
      if (folded) {
        row.pinned = false;
      }
      return {
        address: row.address,
        pinned: row.pinned === true,
        folded: row.folded === true,
        markedUnread: row.markedUnread === true,
      };
    },

    async conversationMarkedUnreadSet(
      address: string,
      markedUnread: boolean,
    ): Promise<ConversationPreferenceResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const peer = normalizePeer(address);
      const row = conversations.find(
        (candidate) => candidate.address.toLowerCase() === peer,
      );
      if (!row) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      row.markedUnread = markedUnread;
      return {
        address: row.address,
        pinned: row.pinned === true,
        folded: row.folded === true,
        markedUnread: row.markedUnread === true,
      };
    },

    async conversationLocalDelete(
      address: string,
    ): Promise<ConversationLocalDeleteResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const peer = normalizePeer(address);
      const row = conversations.find(
        (candidate) => candidate.address.toLowerCase() === peer,
      );
      if (!row) {
        return { address };
      }
      row.unread = 0;
      row.pinned = false;
      row.folded = false;
      row.markedUnread = false;
      hiddenConversations.add(peer);
      messageStore.delete(row.address);
      return { address: row.address };
    },

    async requestList(): Promise<RequestListResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      return {
        requests: requests.map((request) => {
          const filtered =
            typeof request.filtered === "boolean"
              ? request.filtered
              : isPossibleSpamPreview(request.preview);
          const previewMessageId = request.previewMessageId ?? request.id;
          if (autoDecryptMessages) {
            return {
              ...request,
              preview: request.preview ?? null,
              previewMessageId,
              filtered,
            };
          }
          const { preview: _preview, ...withoutPreview } = request;
          return { ...withoutPreview, previewMessageId, filtered };
        }),
      };
    },

    async requestAccept(
      request: RequestAcceptRequest,
    ): Promise<ConversationSummary> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const index = requests.findIndex((row) => row.peer === request.peer);
      if (index < 0) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      const [row] = requests.splice(index, 1);
      const summary: ConversationSummary = {
        address: row.peer,
        unread: 0,
        lastMessageAt: row.receivedAt,
        relation: "accepted",
        lastPreview: row.preview ?? undefined,
        ...(row.peerNickname ? { peerNickname: row.peerNickname } : {}),
        peerAvatarId: derivedAvatarId(row.peer),
        peerAvatarSource: "derived",
      };
      conversations.unshift(summary);
      if (row.peerNickname) {
        // The request's nickname came with its first message; the contact
        // page reads the same "stored" profile.
        peerProfiles.set(row.peer.toLowerCase(), row.peerNickname);
      }
      const text = row.preview?.trim();
      if (text) {
        messageStore.set(row.peer, [
          {
            id: `dev-msg-${devNextId++}`,
            address: row.peer,
            direction: "in",
            status: "delivered",
            sentAt: row.receivedAt,
            text,
          },
        ]);
      }
      return { ...summary };
    },

    async requestReject(
      request: RequestRejectRequest,
    ): Promise<RequestRejectResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      // Dev-only fault injection for the CH-01 confirmation error path.
      if (
        typeof window !== "undefined" &&
        (window as unknown as { __keelTestFailReject?: boolean })
          .__keelTestFailReject
      ) {
        throw { code: "NETWORK" } satisfies CommandError;
      }
      const index = requests.findIndex((row) => row.peer === request.peer);
      if (index < 0) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      requests.splice(index, 1);
      // Dev-only: exercises the CH-02 rejected branch. Rejecting-and-blocking
      // a request yields `blocked` in production; a neutral `rejected` only
      // arises on the side whose own request the peer declined.
      const conversation = conversations.find(
        (row) => row.address === request.peer,
      );
      if (conversation) {
        conversation.relation = "rejected";
      }
      return { blockedAt: Date.now() };
    },

    async directoryLookup(
      request: DirectoryLookupRequest,
    ): Promise<DirectoryLookupResponse> {
      const raw = request.address.trim();
      // The display layer uppercases addresses, so a pasted address may be
      // all upper case; mixed case is never valid. Normalize like the server
      // before the prefix check and comparison.
      if (raw !== raw.toLowerCase() && raw !== raw.toUpperCase()) {
        throw invalidInput();
      }
      const address = raw.toLowerCase();
      if (!/^kl1[a-z0-9]{10,}$/.test(address)) {
        throw invalidInput();
      }
      const exists =
        address === FAKE_ADDRESS ||
        address === DEV_NEW_PEER ||
        conversations.some((conversation) => conversation.address === address) ||
        requests.some((request) => request.peer === address) ||
        blocked.some((row) => row.address.toLowerCase() === address);
      return { address, exists, suites: exists ? [1] : [] };
    },

    async reportSubmit(
      request: ReportSubmitRequest,
    ): Promise<ReportSubmitResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      // Dev-only fault injection, mirroring __keelTestFailSend.
      const shouldFail =
        typeof window !== "undefined" &&
        (window as unknown as { __keelTestFailReport?: boolean })
          .__keelTestFailReport;
      if (shouldFail) {
        throw { code: "NETWORK" } satisfies CommandError;
      }
      if (!REPORT_CATEGORIES.includes(request.category)) {
        throw invalidInput();
      }
      const peer = request.peer.trim().toLowerCase();
      if (!/^kl1[a-z0-9]{10,}$/.test(peer)) {
        throw invalidInput();
      }
      return {
        reportId: `dev-report-${devNextId++}`,
        receivedAt: Date.now(),
      };
    },

    async accountDeleteUnlock(password: string): Promise<VaultStatus> {
      // Mirror the shell guard: a suspicious marker fails closed first, then a
      // missing new/legacy marker is forbidden, and a valid marker on an
      // absent vault reports uninitialized before any password check.
      if (testFlag("__keelTestSuspiciousAccountDelete")) {
        throw { code: "INTERNAL" } satisfies CommandError;
      }
      if (deleteMarker === null && legacyDeleteMarker() === null) {
        throw { code: "FORBIDDEN" } satisfies CommandError;
      }
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      // Deletion recovery must never take the duress branch: only the normal
      // vault password may unlock; duress/wrong stay AUTH_FAILED with no
      // erase, marker or unlock side effect.
      if (password !== vaultPassword) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      unlocked = true;
      return status();
    },

    async accountDelete(
      request: AccountDeleteRequest,
    ): Promise<AccountDeleteResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      // The kernel rejects the wrong password, including the duress password,
      // before reading or touching any deletion marker.
      if (request.password !== vaultPassword) {
        throw { code: "AUTH_FAILED" } satisfies CommandError;
      }
      if (testFlag("__keelTestSuspiciousAccountDelete")) {
        throw { code: "INTERNAL" } satisfies CommandError;
      }
      const legacy = legacyDeleteMarker();
      if (!request.deleteServer) {
        if (legacy === "accepted") {
          throw { code: "INVALID_INPUT" } satisfies CommandError;
        }
        if (deleteMarker?.kind === "accepted") {
          throw { code: "INVALID_INPUT" } satisfies CommandError;
        }
        if (deleteMarker?.kind === "confirmed") {
          if (testFlag("__keelTestFailAccountDeleteLocalErase")) {
            throw { code: "INTERNAL" } satisfies CommandError;
          }
          eraseDevLocalVault();
          deleteMarker = null;
          clearDeleteTestMarkers();
          return {};
        }
        if (testFlag("__keelTestFailAccountDeleteLocalErase")) {
          throw { code: "INTERNAL" } satisfies CommandError;
        }
        // Intent, legacy intent and missing markers may erase explicitly.
        eraseDevLocalVault();
        deleteMarker = null;
        clearDeleteTestMarkers();
        return {};
      }

      if (deleteMarker?.kind === "confirmed") {
        if (testFlag("__keelTestFailAccountDeleteLocalErase")) {
          throw { code: "INTERNAL" } satisfies CommandError;
        }
        const receipt: AccountDeleteResponse = {
          ...(deleteMarker.taskId !== undefined
            ? { taskId: deleteMarker.taskId }
            : {}),
          acceptedAt: deleteMarker.acceptedAt,
          alreadyAccepted: true,
          nonce: deleteMarker.nonce,
        };
        eraseDevLocalVault();
        deleteMarker = null;
        clearDeleteTestMarkers();
        return receipt;
      }

      let nonce: string;
      let alreadyAccepted = false;
      if (deleteMarker?.kind === "intent") {
        nonce = deleteMarker.nonce;
      } else if (deleteMarker?.kind === "accepted") {
        nonce = deleteMarker.nonce;
        alreadyAccepted = true;
      } else {
        // Missing, legacy intent and legacy accepted start a new flow with a
        // newly generated nonce; Intent is persisted before any network step.
        nonce = `dev-delete-nonce-${devNextId++}-${Date.now()}`;
        if (legacy !== null && typeof window !== "undefined") {
          delete (window as unknown as Record<string, unknown>)
            .__keelTestLegacyAccountDelete;
        }
        deleteMarker = { kind: "intent", nonce };
      }

      // Offline, closed gate or a failed submission keeps Intent; it never
      // falls back to local-only deletion.
      if (
        testFlag("__keelTestOffline") ||
        testFlag("__keelTestFailAccountDelete")
      ) {
        throw { code: "NETWORK" } satisfies CommandError;
      }
      const now = Date.now();
      const taskId = `dev-delete-${devNextId++}`;
      deleteMarker = {
        kind: "accepted",
        nonce,
        taskId,
        acceptedAt: now,
        updatedAt: now,
        polls: 0,
      };
      // The 2xx acceptance only records the task; local data stays until the
      // status endpoint reports done.
      return {
        taskId,
        acceptedAt: now,
        alreadyAccepted,
        nonce,
      };
    },

    async accountDeleteStatus(): Promise<AccountDeleteStatusResponse> {
      const injectedFailure = testValue("__keelTestFailAccountDeleteStatus");
      if (injectedFailure) {
        if (typeof injectedFailure === "string") {
          throw {
            code: injectedFailure as CommandError["code"],
          } satisfies CommandError;
        }
        if (typeof injectedFailure === "object") {
          const details = injectedFailure as {
            code?: string;
            retryAfterMs?: number;
          };
          throw {
            code: (details.code ?? "NETWORK") as CommandError["code"],
            ...(typeof details.retryAfterMs === "number"
              ? { retryAfterMs: details.retryAfterMs }
              : {}),
          } satisfies CommandError;
        }
        throw { code: "NETWORK" } satisfies CommandError;
      }
      if (testFlag("__keelTestSuspiciousAccountDelete")) {
        throw { code: "INTERNAL" } satisfies CommandError;
      }
      const legacy = legacyDeleteMarker();
      if (deleteMarker === null) {
        if (legacy === "accepted") {
          return {
            phase: "unconfirmed",
            taskId: "dev-legacy-task",
            acceptedAt: 1_700_000_000_000,
          };
        }
        if (legacy === "intent") {
          return { phase: "unconfirmed" };
        }
        return { phase: "none" };
      }
      if (deleteMarker.kind === "confirmed") {
        return completeConfirmedDelete(deleteMarker);
      }
      if (deleteMarker.kind === "intent") {
        const forced = testText("__keelTestAccountDeleteStatusPhase");
        if (forced === "failed" || forced === "unconfirmed") {
          return { phase: forced };
        }
        return { phase: "unconfirmed" };
      }

      const forced = testText("__keelTestAccountDeleteStatusPhase");
      if (forced === "done") {
        const confirmed: Extract<DevDeleteMarker, { kind: "confirmed" }> = {
          kind: "confirmed",
          nonce: deleteMarker.nonce,
          taskId: deleteMarker.taskId,
          acceptedAt: deleteMarker.acceptedAt,
          updatedAt: deleteMarker.updatedAt,
          completedAt: Date.now(),
        };
        deleteMarker = confirmed;
        return completeConfirmedDelete(confirmed);
      }
      if (forced === "failed" || forced === "unconfirmed") {
        return { phase: forced, taskId: deleteMarker.taskId, acceptedAt: deleteMarker.acceptedAt };
      }
      if (forced === "pending" || forced === "running") {
        return {
          phase: forced,
          taskId: deleteMarker.taskId,
          acceptedAt: deleteMarker.acceptedAt,
          updatedAt: deleteMarker.updatedAt,
        };
      }
      if (forced === "none") {
        return { phase: "none" };
      }
      deleteMarker.polls += 1;
      const phase =
        testFlag("__keelTestAccountDeleteStayPending") ||
        deleteMarker.polls <= 1
          ? "pending"
          : deleteMarker.polls === 2
            ? "running"
            : "done";
      if (phase !== "done") {
        return {
          phase,
          taskId: deleteMarker.taskId,
          acceptedAt: deleteMarker.acceptedAt,
          updatedAt: deleteMarker.updatedAt,
        };
      }
      const confirmed: Extract<DevDeleteMarker, { kind: "confirmed" }> = {
        kind: "confirmed",
        nonce: deleteMarker.nonce,
        taskId: deleteMarker.taskId,
        acceptedAt: deleteMarker.acceptedAt,
        updatedAt: deleteMarker.updatedAt,
        completedAt: Date.now(),
      };
      deleteMarker = confirmed;
      return completeConfirmedDelete(confirmed);
    },

    async termsStatus(): Promise<TermsStatus> {
      // Installation-scoped: readable before any vault exists or unlocks.
      return termsStatusNow();
    },

    async termsAccept(request: TermsAcceptRequest): Promise<TermsStatus> {
      if (request.version !== TERMS_VERSION) {
        throw { code: "INVALID_INPUT" } satisfies CommandError;
      }
      termsAcceptedAt = Date.now();
      return termsStatusNow();
    },

    async blockList(
      request?: BlockListRequest,
    ): Promise<BlockListResponse> {
      if (request?.localOnly === true) {
        if (testFlag("__keelTestLocalBlockListFail")) {
          throw { code: "NETWORK" } satisfies CommandError;
        }
      } else if (testFlag("__keelTestBlockListFail")) {
        throw { code: "NETWORK" } satisfies CommandError;
      }
      // The dev client keeps the block list in memory, so local-only and
      // network reads return the same local rows (including protected items)
      // without touching a relay.
      return { blocks: blocked.map((row) => ({ ...row })) };
    },

    // The dev core has no relay-side relation pages; the bootstrap loop still
    // runs and ends after this empty page.
    async relationsSync(): Promise<RelationsSyncResponse> {
      return { updated: 0 };
    },

    async blockRemove(request: BlockRequest): Promise<BlockRemoveResponse> {
      const index = blocked.findIndex((row) => row.address === request.address);
      if (index < 0) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      blocked.splice(index, 1);
      // Unblocking takes effect immediately; there is no cooldown period.
      return { unblockedAt: Date.now() };
    },

    async blockAdd(request: BlockRequest): Promise<BlockedAddress> {
      const existing = blocked.find((row) => row.address === request.address);
      if (existing) {
        return { ...existing };
      }
      const row: BlockedAddress = {
        address: request.address,
        blockedAt: Date.now(),
      };
      blocked.push(row);
      return { ...row };
    },

    // Local profile (§4): absent key leaves the field unchanged, explicit
    // null clears it, and "" is INVALID_INPUT for a nickname.
    async profileGet(): Promise<ProfileGetResponse> {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      return profileResponse();
    },

    async profileSet(request: ProfileSetRequest): Promise<ProfileSetResponse> {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      // Validate every field before writing anything: an invalid avatar must
      // not leave a nickname half-applied, mirroring the kernel transaction.
      let nicknameUpdate: string | null | undefined;
      if (request.nickname !== undefined) {
        if (request.nickname === null) {
          nicknameUpdate = null;
        } else {
          if (request.nickname === "") {
            throw invalidInput();
          }
          const check = validateNickname(request.nickname);
          if (!check.ok) {
            throw invalidInput();
          }
          nicknameUpdate = request.nickname.trim();
        }
      }
      let avatarUpdate: number | null | undefined;
      if (request.avatarId !== undefined) {
        if (request.avatarId === null) {
          avatarUpdate = null;
        } else if (
          Number.isInteger(request.avatarId) &&
          request.avatarId >= 0 &&
          request.avatarId < AVATAR_POOL_SIZE
        ) {
          avatarUpdate = request.avatarId;
        } else {
          throw invalidInput();
        }
      }
      // Both fields passed validation; commit them together.
      if (nicknameUpdate !== undefined) {
        profileNickname = nicknameUpdate;
      }
      if (avatarUpdate !== undefined) {
        profileAvatarId = avatarUpdate;
      }
      return profileResponse();
    },

    // Peer profile reads the nickname that "arrived" with a message plus the
    // local-only note; the avatar is always the derived default here.
    async peerProfileGet(
      request: PeerProfileGetRequest,
    ): Promise<PeerProfileGetResponse> {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      const peer = normalizePeer(request.peer);
      const nickname = peerProfiles.get(peer);
      const note = peerNotes.get(peer);
      return {
        ...(nickname ? { nickname } : {}),
        effectiveAvatarId: derivedAvatarId(peer),
        avatarSource: "derived",
        ...(note ? { note } : {}),
      };
    },

    async contactNoteSet(
      request: ContactNoteSetRequest,
    ): Promise<ContactNoteSetResponse> {
      if (!initialized) {
        throw { code: "VAULT_UNINITIALIZED" } satisfies CommandError;
      }
      const peer = normalizePeer(request.peer);
      const note = request.note ?? null;
      // Empty and null both delete the row (§3).
      if (note === null || note.trim() === "") {
        peerNotes.delete(peer);
        return { peer };
      }
      if (!validateNote(note).ok) {
        throw invalidInput();
      }
      const trimmed = note.trim();
      peerNotes.set(peer, trimmed);
      return { peer, note: trimmed, updatedAt: Date.now() };
    },

    async messageList(request: MessageListRequest): Promise<MessageListResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const limit = Math.max(1, Math.min(request.limit, 200));
      const all = messageStore.get(request.address) ?? [];
      // localSeq mirrors the kernel: position in this conversation, 1-based.
      const indexed = all.map((message, index) => ({
        ...message,
        localSeq: index + 1,
      }));
      const before = request.beforeSeq;
      // Dev-only fault injection for the CH-02 older-page retry state.
      if (
        typeof before === "number" &&
        typeof window !== "undefined" &&
        (window as unknown as { __keelTestFailEarlier?: boolean })
          .__keelTestFailEarlier
      ) {
        throw { code: "NETWORK" } satisfies CommandError;
      }
      const eligible =
        typeof before === "number"
          ? indexed.filter((message) => message.localSeq < before)
          : indexed;
      const page = eligible.slice(-limit);
      const messages = autoDecryptMessages
        ? page
        : page.map((message) => {
            // Placeholder/undecodable rows stay system notices, not envelopes.
            if (message.undecodable === true) {
              return message;
            }
            const {
              text: _text,
              attachments: _attachments,
              replyTo: _replyTo,
              ...meta
            } = message;
            return { ...meta, sealed: true };
          });
      return {
        messages,
        hasMore: eligible.length > page.length,
      };
    },

    async messageReveal(
      request: MessageRevealRequest,
    ): Promise<MessageRevealResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      if (
        typeof request?.address !== "string" ||
        typeof request?.messageId !== "string" ||
        request.messageId.length === 0
      ) {
        throw invalidInput();
      }
      const peer = normalizePeer(request.address);
      // Demo request rows live in the local demo store (not in the dev
      // kernel's request list); reveal their preview by the same
      // previewMessageId the request card renders.
      if (isDemoAddress(peer)) {
        const demoReveal = demoRequestReveal(peer, request.messageId);
        if (!demoReveal) {
          throw { code: "NOT_FOUND" } satisfies CommandError;
        }
        return demoReveal;
      }
      const conversation = conversations.find(
        (row) => row.address.toLowerCase() === peer,
      );
      const relation = conversation?.relation ?? "none";
      if (
        relation === "blocked" ||
        relation === "rejected" ||
        blocked.some((row) => row.address.toLowerCase() === peer)
      ) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      // Pending request previews are only revealable for the single preview
      // row id; some dev request fixtures have no conversation row yet, so
      // match `requests` before requiring an accepted conversation.
      const pending = requests.find(
        (row) =>
          row.peer.toLowerCase() === peer &&
          row.previewMessageId === request.messageId,
      );
      if (pending) {
        if (typeof pending.preview !== "string") {
          throw { code: "NOT_FOUND" } satisfies CommandError;
        }
        return {
          id: request.messageId,
          kind: "text",
          text: pending.preview,
        };
      }
      if (relation !== "accepted") {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      let row: Message | undefined;
      for (const [address, messages] of messageStore) {
        if (address.toLowerCase() !== peer) {
          continue;
        }
        row = messages.find((message) => message.id === request.messageId);
        if (row) {
          break;
        }
      }
      if (
        !row ||
        row.undecodable === true ||
        row.status === "expired"
      ) {
        throw { code: "NOT_FOUND" } satisfies CommandError;
      }
      return {
        id: row.id,
        kind: row.kind ?? "text",
        ...(row.text !== undefined ? { text: row.text } : {}),
        ...(row.attachments !== undefined
          ? { attachments: row.attachments }
          : {}),
        ...(row.replyTo ? { replyTo: row.replyTo } : {}),
      };
    },

    async messagePeerGet(
      request: MessagePeerGetRequest,
    ): Promise<MessagePeerGetResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      if (!isValidPushMessageId(request.messageId)) {
        throw invalidInput();
      }
      for (const [address, messages] of messageStore) {
        if (!messages.some((message) => message.id === request.messageId)) {
          continue;
        }
        const row = conversations.find(
          (candidate) =>
            candidate.address.toLowerCase() === address.toLowerCase(),
        );
        return {
          address: address.toLowerCase(),
          relation: row?.relation ?? "none",
        };
      }
      return {};
    },

    async messageSend(request: MessageSendRequest): Promise<MessageSendResponse> {
      if (!unlocked) {
        throw { code: "VAULT_LOCKED" } satisfies CommandError;
      }
      const key = `${request.to}:${request.clientId}`;
      const existingId = devClientIds.get(key);
      const list = messageStore.get(request.to) ?? [];
      const isBlocked =
        blocked.some(
          (row) => row.address.toLowerCase() === request.to.toLowerCase(),
        ) || testFlag("__keelTestBlockedSend");
      if (isBlocked) {
        if (existingId) {
          const row = list.find((message) => message.id === existingId);
          if (row) {
            if (row.status === "failed") {
              row.failureKind = "blocked";
            }
            throw { code: "BLOCKED" } satisfies CommandError;
          }
        }
        // Mirror local failure-row retention: the failed row carries the
        // blocked classification, and the command still rejects with BLOCKED.
        const id = `dev-msg-${devNextId++}`;
        const sentAt = Date.now();
        devClientIds.set(key, id);
        list.push({
          id,
          address: request.to,
          direction: "out",
          status: "failed",
          sentAt,
          kind: request.kind,
          ...(request.text !== undefined ? { text: request.text } : {}),
          ...(request.kind === "media"
            ? { attachments: request.attachments }
            : {}),
          ...(request.replyTo ? { replyTo: request.replyTo } : {}),
          clientId: request.clientId,
          failureKind: "blocked",
        });
        messageStore.set(request.to, list);
        throw { code: "BLOCKED" } satisfies CommandError;
      }
      if (existingId) {
        const row = list.find((message) => message.id === existingId);
        if (row) {
          return { id: row.id, status: row.status, sentAt: row.sentAt };
        }
      }
      // Dev-only fault injection, mirroring __keelTestFailLock.
      const shouldFail =
        typeof window !== "undefined" &&
        (window as unknown as { __keelTestFailSend?: boolean })
          .__keelTestFailSend;
      const id = `dev-msg-${devNextId++}`;
      const sentAt = Date.now();
      const status = shouldFail ? "failed" : "sent";
      devClientIds.set(key, id);
      list.push({
        id,
        address: request.to,
        direction: "out",
        status,
        sentAt,
        kind: request.kind,
        ...(request.text !== undefined ? { text: request.text } : {}),
        ...(request.kind === "media"
          ? { attachments: request.attachments }
          : {}),
        ...(request.replyTo ? { replyTo: request.replyTo } : {}),
        clientId: request.clientId,
        ...(shouldFail ? { failureKind: "network" as const } : {}),
      });
      messageStore.set(request.to, list);
      // Mirror the kernel: a first message to a new peer creates the
      // conversation in the `requested` state (Pending), existing rows move up.
      const conversation = conversations.find(
        (row) => row.address === request.to,
      );
      if (conversation) {
        const returned =
          hiddenConversations.delete(conversation.address.toLowerCase()) ||
          hiddenConversations.delete(request.to.toLowerCase());
        if (returned) {
          conversation.unread = 0;
          conversation.pinned = false;
          conversation.folded = false;
          conversation.markedUnread = false;
        } else {
          conversation.markedUnread = false;
        }
        conversation.lastMessageAt = sentAt;
        conversation.lastPreview = request.text;
      } else {
        conversations.unshift({
          address: request.to,
          unread: 0,
          lastMessageAt: sentAt,
          relation: "requested",
          lastPreview: request.text,
          peerAvatarId: derivedAvatarId(request.to),
          peerAvatarSource: "derived",
        });
      }
      if (shouldFail) {
        throw { code: "NETWORK" } satisfies CommandError;
      }
      return { id, status, sentAt };
    },

    async messageRetry(
      request: MessageRetryRequest,
    ): Promise<MessageRetryResponse> {
      for (const [address, list] of messageStore) {
        const row = list.find((message) => message.id === request.id);
        if (row) {
          if (
            blocked.some(
              (item) => item.address.toLowerCase() === address.toLowerCase(),
            ) ||
            testFlag("__keelTestBlockedSend")
          ) {
            if (row.status === "failed") {
              row.failureKind = "blocked";
            }
            throw { code: "BLOCKED" } satisfies CommandError;
          }
          row.status = "sent";
          delete row.failureKind;
          const conversation = conversations.find(
            (item) => item.address.toLowerCase() === address.toLowerCase(),
          );
          if (conversation) {
            conversation.lastMessageAt = row.sentAt;
            conversation.lastPreview = row.text;
          } else {
            conversations.unshift({
              address,
              unread: 0,
              lastMessageAt: row.sentAt,
              relation: "requested",
              lastPreview: row.text,
              peerAvatarId: derivedAvatarId(address),
              peerAvatarSource: "derived",
            });
          }
          return { id: row.id, status: row.status };
        }
      }
      throw { code: "NOT_FOUND" } satisfies CommandError;
    },

    async messageAck(request: MessageAckRequest): Promise<MessageAckResponse> {
      return { acked: [...request.ids] };
    },

    async syncPull(request: SyncPullRequest): Promise<SyncPullResponse> {
      // The dev shell has no inbound rows beyond the seams, so a pull only
      // reports whether it needed a resync.
      const cursor = request.cursor;
      const resync = !cursor || !/^\d+$/.test(cursor);
      return { changes: [], nextCursor: cursor ?? "0", resync };
    },

    dispose() {
      if (typeof window !== "undefined") {
        window.removeEventListener(DEV_EVENT, onDevEvent);
      }
      handlers.clear();
    },
  };
}
