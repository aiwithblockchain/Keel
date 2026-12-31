import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  CommandError,
  ConversationSummary,
  Relation,
} from "@keel/contracts";

import {
  applyConversationMarkRead,
  applyConversationOptimism,
  applyConversationPreferences,
  chatsPhaseForCount,
  conversationAddressKey,
  conversationCanonicalKeyCount,
  conversationGroup,
  conversationRequestState,
  conversationRowState,
  conversationRowSubtitle,
  conversationUnread,
  dedupeConversationsByAddress,
  displayAddress,
  foldConversation,
  foldedUnreadCount,
  formatConversationTime,
  groupConversations,
  isChatsSurfaceReady,
  isPushWakeReadyPhase,
  isRequestExpired,
  isUndeliveredRequestConversation,
  markConversationUnread,
  nextPendingPushWake,
  peerDisplayTitle,
  peerTitleShowsAddress,
  pinConversation,
  shortAddress,
  shouldRestoreFoldExpansion,
  totalUnread,
  unreadLabel,
  type ConversationOptimism,
} from "./chats.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import {
  conversationVisibility,
  logConversationDiagnostic,
} from "./conversationDiagnostics.ts";
import type { Strings } from "./i18n.ts";
import {
  markNetworkReady,
  notifyNetworkFailure,
  retryNetworkPermission,
  subscribeNetworkReady,
  type NetworkRetryResult,
} from "./networkPermission.ts";
import { relationsSyncDue, runRelationPages } from "./relationsSync.ts";
import {
  autoLoginIfNeeded,
  rateLimitClock,
  rateLimitRemaining,
  rateLimitUntil,
  readLoginCooldownUntil,
  rememberLoginCooldownUntil,
  singleFlight,
} from "./sessionAutoLogin.ts";
import { messageExpiry } from "./messageExpiry.ts";
import { decideRefreshFailure } from "./chatsRefreshRecovery.ts";
import { clearPeerOnLocalDelete } from "./delayedDecrypt/index.ts";
import {
  beginDeleteCleanupForAddress,
  discardDeleteCleanupForAddress,
  finishDeleteCleanupForAddress,
  pauseOutbox,
  resumeOutbox,
} from "./sharedQueue.ts";
import { isSessionInvalidated, updateSessionView } from "./sessionState.ts";
import type { VaultCoreClient } from "./types.ts";
import {
  ConversationActionSheet,
  ConversationDeleteConfirm,
} from "./ConversationActionSheet.tsx";
import {
  ChevronIcon,
  FoldIcon,
  PinIcon,
} from "./ConversationActionIcons.tsx";
import { NewChatIcon } from "./NewChatIcon.tsx";
import { MessageStatusIcon } from "./MessageStatusIcon.tsx";
import {
  ConversationSwipeRow,
} from "./ConversationSwipeRow.tsx";
import {
  scheduleConversationTimer,
  type ConversationListAction,
} from "./conversationSwipe.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import {
  demoConversationFoldSet,
  demoConversationLocalDelete,
  demoConversationMarkRead,
  demoConversationMarkedUnreadSet,
  demoConversationPinSet,
  demoConversations,
  demoRequests,
  isDemoAddress,
  subscribeDemo,
} from "./demo/demoStore.ts";

type Phase = "session" | "loading" | "ready" | "empty" | "error";
type VaultTerminalState = "uninitialized" | "locked";

const VAULT_STATUS_RECOVERY_TIMEOUT_MS = 5000;

const addressKey = conversationAddressKey;

// The RATE_LIMITED wait outlives a remount (locking and unlocking the vault
// mounts a fresh screen), so a remount cannot sneak in another login before
// the server's own wait ends. Memory only; no storage.
// Host-injected demo-build flag; see AppTabs for the declaration rationale.
declare const __KEEL_DEMO__: boolean;

/**
 * CH-00 conversation list. Rows open the conversation; the requests banner and
 * new-chat entries navigate to CH-01 Requests and CH-03 New chat through the
 * callbacks supplied by AppTabs.
 */
export function ChatsScreen({
  core,
  t,
  locale,
  onOpenConversation,
  onNewChat,
  onShareAddress,
  onOpenRequests,
  onCountsChange,
  readTick,
  syncTick,
  refreshTick,
  toast,
  blockedAddress,
  lockBusy,
  onLockNow,
  surfaceActive,
  accountDeleteFlowActive = false,
  onSurfaceReady,
  onListReady,
  onAuthFailed,
  onVaultTerminalState,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  onOpenConversation?: (address: string, relation: Relation) => void;
  onNewChat?: () => void;
  onShareAddress?: () => void;
  onOpenRequests?: () => void;
  /** Total unread conversations plus pending requests, for the tab badge. */
  onCountsChange?: (total: number) => void;
  /** Advances when an open chat cleared its unread count; refetch the list. */
  readTick?: number;
  /** Advances when `sync_pull` found increments; refetch through the list. */
  syncTick?: number;
  /** Advances after a push-target fallback; refresh once the list is ready. */
  refreshTick?: number;
  /** Block outcome surfaced after the chat closed, like BlockedAccounts. */
  toast?: string;
  /** A peer the chat just blocked, dropped here before the refresh lands. */
  blockedAddress?: { address: string; nonce: number } | null;
  /** A lock command is in flight from the header button. */
  lockBusy?: boolean;
  /** Hard-lock the vault; the shell owns the failure overlay. */
  onLockNow?: () => void;
  /** The Chats root is the visible, unlocked tab surface. */
  surfaceActive?: boolean;
  /** The account-deletion page is open; erase-time logins must not race it. */
  accountDeleteFlowActive?: boolean;
  /** Reports when the list is ready for quiet-surface gates (strong prompt). */
  onSurfaceReady?: (ready: boolean) => void;
  /** Reports list readiness regardless of which tab is active (push deeplink). */
  onListReady?: (ready: boolean) => void;
  /** Drops push targets when the kernel rejects the session as AUTH_FAILED. */
  onAuthFailed?: () => void;
  /** Lets the shell reconcile/reset a terminal vault state immediately. */
  onVaultTerminalState?: (state: VaultTerminalState) => void;
}) {
  const [phase, setPhase] = useState<Phase>("session");
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [requestCount, setRequestCount] = useState(0);
  const [errorCode, setErrorCode] = useState("");
  const [refreshErrorCode, setRefreshErrorCode] = useState("");
  const [online, setOnline] = useState(true);
  const onlineEpoch = useRef(0);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  // RATE_LIMITED (2026-12-15): the server's wait, kept as an instant so every
  // automatic trigger can check it without re-reading the error.
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(() =>
    readLoginCooldownUntil(),
  );
  const platform = usePlatform();
  // Local list organization state. Expanded folded group lives in memory only.
  const [expandedFolded, setExpandedFolded] = useState(false);
  const [swipeOpenAddress, setSwipeOpenAddress] = useState<string | null>(null);
  const swipeOpenRef = useRef<string | null>(null);
  swipeOpenRef.current = swipeOpenAddress;
  const [actionAddress, setActionAddress] = useState<string | null>(null);
  const actionAddressRef = useRef<string | null>(null);
  actionAddressRef.current = actionAddress;
  const [confirmAddress, setConfirmAddress] = useState<string | null>(null);
  const confirmAddressRef = useRef<string | null>(null);
  confirmAddressRef.current = confirmAddress;
  const [actionToast, setActionToast] = useState("");
  const actionToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const refreshRetryAttemptRef = useRef(0);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const listRef = useRef<HTMLDivElement | null>(null);
  const orderedAddressesRef = useRef<string[]>([]);
  const actionInFlightRef = useRef(new Set<string>());
  // In-flight optimistic mutations overlaid on background conversation_list
  // reads, so a refresh cannot flash old prefs or resurrect a deleting row.
  const optimisticRef = useRef(new Map<string, ConversationOptimism>());
  // Commands for one peer run in order; a second intent (for example opening
  // a chat while "Mark as unread" is still landing) must not overtake it.
  const addressCommandsRef = useRef(new Map<string, Promise<void>>());
  // Bumped on logout/session end so late command results cannot touch the
  // next account's rows or restore a deleted row into a fresh session.
  const actionsEpochRef = useRef(0);
  const cooldownUntilRef = useRef<number | null>(cooldownUntil);
  const [clock, setClock] = useState(() => Date.now());
  const [checking, setChecking] = useState(false);
  const bootstrapPending = useRef(false);
  const deleteFlowActiveRef = useRef(accountDeleteFlowActive);
  const deleteFlowEpochRef = useRef(0);
  const deleteRecoveryPendingRef = useRef(false);
  const lastRecoveryCheckEpochRef = useRef<number | null>(null);
  const recoveryCheckInFlightRef = useRef(false);
  const [recoveryCheckBusy, setRecoveryCheckBusy] = useState(false);
  const recoveryAttemptRef = useRef(0);
  const recoveryRetryableRef = useRef(false);
  const terminalNotificationRef = useRef<{
    epoch: number;
    states: Set<VaultTerminalState>;
  } | null>(null);
  const documentHiddenRef = useRef(
    typeof document === "undefined" ? true : document.hidden,
  );
  const browserOfflineRef = useRef(
    typeof navigator !== "undefined" && navigator.onLine === false,
  );
  const previousDeleteFlowActiveRef = useRef(false);
  deleteFlowActiveRef.current = accountDeleteFlowActive;
  // Either edge invalidates requests captured under the previous flow state.
  if (previousDeleteFlowActiveRef.current !== accountDeleteFlowActive) {
    previousDeleteFlowActiveRef.current = accountDeleteFlowActive;
    deleteFlowEpochRef.current += 1;
    recoveryRetryableRef.current = false;
    if (accountDeleteFlowActive) {
      deleteRecoveryPendingRef.current = true;
    }
  }
  const relationsLastCompletedAt = useRef(0);
  // A push-wake replayed before the first list is ready is replayed once
  // after phase becomes ready; logout/unmount clears it.
  const pendingWakeRef = useRef(false);

  const onAuthFailedRef = useRef(onAuthFailed);
  onAuthFailedRef.current = onAuthFailed;
  const onVaultTerminalStateRef = useRef(onVaultTerminalState);
  onVaultTerminalStateRef.current = onVaultTerminalState;
  const mounted = useRef(true);
  const hasLoadedRef = useRef(false);
  const loadedPhaseRef = useRef<"ready" | "empty">("empty");
  const diagnosticCountsRef = useRef({ rows: 0, uniqueKeys: 0 });
  useEffect(() => {
    mounted.current = true;
    logConversationDiagnostic("mount", {
      rowCount: diagnosticCountsRef.current.rows,
      uniqueKeyCount: diagnosticCountsRef.current.uniqueKeys,
      visibility: conversationVisibility(),
    });
    return () => {
      mounted.current = false;
      retryingRef.current = false;
      pendingWakeRef.current = false;
      if (refreshRetryTimerRef.current !== null) {
        clearTimeout(refreshRetryTimerRef.current);
        refreshRetryTimerRef.current = null;
      }
      refreshRetryAttemptRef.current = 0;
      logConversationDiagnostic("unmount", {
        rowCount: diagnosticCountsRef.current.rows,
        uniqueKeyCount: diagnosticCountsRef.current.uniqueKeys,
        visibility: conversationVisibility(),
      });
    };
  }, []);

  const groups = useMemo(
    () => groupConversations(dedupeConversationsByAddress(conversations)),
    [conversations],
  );

  useEffect(() => {
    const uniqueKeyCount = conversationCanonicalKeyCount(conversations);
    diagnosticCountsRef.current = {
      rows: conversations.length,
      uniqueKeys: uniqueKeyCount,
    };
    logConversationDiagnostic("render", {
      rowCount: conversations.length,
      uniqueKeyCount,
      visibility: conversationVisibility(),
    });
  }, [conversations]);

  const focusRowAddress = useCallback((address: string | null | undefined) => {
    if (typeof window === "undefined") {
      return;
    }
    window.requestAnimationFrame(() => {
      const row = address
        ? rowRefs.current.get(addressKey(address))
        : undefined;
      if (
        row &&
        row.isConnected &&
        row.getClientRects().length > 0
      ) {
        row.focus();
        return;
      }
      listRef.current?.focus();
    });
  }, []);

  const showActionToast = useCallback((message: string) => {
    if (actionToastTimer.current !== null) {
      clearTimeout(actionToastTimer.current);
    }
    setActionToast(message);
    actionToastTimer.current = scheduleConversationTimer(() => {
      actionToastTimer.current = null;
      if (mounted.current) {
        setActionToast("");
      }
    }, 2400);
  }, []);

  useEffect(
    () => () => {
      if (actionToastTimer.current !== null) {
        clearTimeout(actionToastTimer.current);
        actionToastTimer.current = null;
      }
    },
    [],
  );

  function closeConversationOverlays() {
    setSwipeOpenAddress(null);
    setActionAddress(null);
    setConfirmAddress(null);
  }

  const clearRefreshRetry = useCallback(() => {
    if (refreshRetryTimerRef.current !== null) {
      clearTimeout(refreshRetryTimerRef.current);
      refreshRetryTimerRef.current = null;
    }
    refreshRetryAttemptRef.current = 0;
  }, []);

  const resetConversationSession = useCallback(() => {
    actionsEpochRef.current += 1;
    optimisticRef.current.clear();
    actionInFlightRef.current.clear();
    addressCommandsRef.current.clear();
    clearRefreshRetry();
    setSwipeOpenAddress(null);
    setActionAddress(null);
    setConfirmAddress(null);
    setExpandedFolded(false);
    setActionToast("");
    if (actionToastTimer.current !== null) {
      clearTimeout(actionToastTimer.current);
      actionToastTimer.current = null;
    }
  }, [clearRefreshRetry]);

  // A row that disappears from the authoritative list (blocked elsewhere,
  // deleted on another screen) cannot leave a stale tray or modal behind.
  useEffect(() => {
    const present = (address: string | null) =>
      address === null ||
      conversations.some(
        (row) => addressKey(row.address) === addressKey(address),
      );
    if (!present(swipeOpenAddress)) {
      setSwipeOpenAddress(null);
    }
    if (!present(actionAddress)) {
      setActionAddress(null);
    }
    if (!present(confirmAddress)) {
      setConfirmAddress(null);
    }
  }, [conversations, swipeOpenAddress, actionAddress, confirmAddress]);

  const handleSwipeOpenChange = useCallback(
    (address: string, nextOpen: boolean) => {
      setSwipeOpenAddress((current) => {
        if (nextOpen) {
          return address;
        }
        return current !== null &&
          addressKey(current) === addressKey(address)
          ? null
          : current;
      });
    },
    [],
  );

  // Closing the folded group when it becomes empty keeps the next fold
  // collapsed by default even though expansion lives in memory.
  useEffect(() => {
    if (expandedFolded && groups.folded.length === 0) {
      setExpandedFolded(false);
    }
  }, [expandedFolded, groups.folded.length]);

  // Tab switches and stacked chat pages hide the list; no tray or sheet may
  // survive behind them.
  useEffect(() => {
    if (surfaceActive === false) {
      closeConversationOverlays();
    }
  }, [surfaceActive]);

  // Backgrounding, lock-screen rotation and resizing all close an open tray.
  useEffect(() => {
    const closeOnHidden = () => {
      if (document.hidden) {
        closeConversationOverlays();
      }
    };
    const closeOnBlur = () => setSwipeOpenAddress(null);
    const closeOnResize = () => setSwipeOpenAddress(null);
    document.addEventListener("visibilitychange", closeOnHidden);
    window.addEventListener("blur", closeOnBlur);
    window.addEventListener("resize", closeOnResize);
    window.visualViewport?.addEventListener("resize", closeOnResize);
    return () => {
      document.removeEventListener("visibilitychange", closeOnHidden);
      window.removeEventListener("blur", closeOnBlur);
      window.removeEventListener("resize", closeOnResize);
      window.visualViewport?.removeEventListener("resize", closeOnResize);
    };
  }, []);

  // Android back / Escape-equivalent: close confirm, then action sheet, then
  // the open swipe tray before the root tab handler sees the press.
  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        if (confirmAddressRef.current !== null) {
          closeDeleteConfirm();
          return true;
        }
        if (actionAddressRef.current !== null) {
          closeActionSheet();
          return true;
        }
        if (swipeOpenRef.current !== null) {
          setSwipeOpenAddress(null);
          return true;
        }
        return false;
      }),
    [platform],
  );

  // Locking the vault unmounts this screen; backgrounding only hides it. Both
  // must keep async login results out of React state until the app is visible.
  const canApply = useCallback(
    () =>
      mounted.current &&
      !isSessionInvalidated() &&
      (typeof document === "undefined" || !document.hidden),
    [mounted],
  );

  const isRequestGenerationCurrent = useCallback(
    (epoch: number) =>
      !deleteFlowActiveRef.current &&
      !deleteRecoveryPendingRef.current &&
      epoch === deleteFlowEpochRef.current,
    [],
  );

  // A chat that just blocked this peer returns at once; drop the row here so
  // the list never shows a ghost while the refresh is in flight. The refresh
  // that rides along with it keeps the server's block list authoritative.
  useEffect(() => {
    if (!blockedAddress) {
      return;
    }
    const target = addressKey(blockedAddress.address);
    setConversations((rows) =>
      rows.filter((row) => addressKey(row.address) !== target),
    );
  }, [blockedAddress]);

  const drain = useRef<Promise<void> | null>(null);
  const rerun = useRef(false);
  const refreshListRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const metaEpochRef = useRef(0);
  const signedIn = useRef(false);
  const gateOpened = useRef(false);
  // Bootstrap keeps a single login in flight even across remounts.
  const loginOnce = useMemo(
    () => singleFlight(() => core.sessionLogin()),
    [core],
  );

  // conversation_list fails closed on the network gate; make sure the gate is
  // open before the first read (the Home mount effect also does this; the
  // kernel is idempotent).
  const openGate = useCallback(async (): Promise<boolean> => {
    if (gateOpened.current || typeof core.networkEnable !== "function") {
      return true;
    }
    try {
      await core.networkEnable();
      gateOpened.current = true;
      // The gate reopening is the proof that the NETWORK pause can lift.
      resumeOutbox("network");
      return true;
    } catch {
      // Leave it closed; the read below reports NETWORK and Retry reopens it.
      return false;
    }
  }, [core]);

  // Pulls the server's relation pages into local rows. Triggers (login
  // bootstrap, foreground, `relation-updated`) all funnel through the list
  // refresh. The throttle counts from the last successful completion, so a
  // failed relay sync is retried on the next trigger while a healthy one is
  // limited to once per interval. Any failure stays silent and the local rows
  // are kept.
  const runRelationSync = useMemo(
    () =>
      singleFlight(async (): Promise<boolean> => {
        const sync = core.relationsSync;
        if (typeof sync !== "function") {
          relationsLastCompletedAt.current = Date.now();
          return true;
        }
        try {
          await runRelationPages((cursor) => sync.call(core, cursor), {
            // Logging out mid-run stops before the next page is fetched.
            isCancelled: () => !signedIn.current,
          });
        } catch {
          // Silent by design; the list read reports its own errors. Do not
          // advance the throttle on failure.
          return false;
        }
        relationsLastCompletedAt.current = Date.now();
        return true;
      }),
    [core],
  );

  const syncRelations = useCallback(async (): Promise<boolean> => {
    if (
      !relationsSyncDue({
        lastCompletedAtMs: relationsLastCompletedAt.current,
        nowMs: Date.now(),
      })
    ) {
      return false;
    }
    return runRelationSync();
  }, [runRelationSync]);

  const runOnce = useCallback(async () => {
    // A signed-out session must never be pulled back to the list by a stray
    // event.
    if (!signedIn.current) {
      return;
    }
    const requestEpoch = deleteFlowEpochRef.current;
    if (
      deleteFlowActiveRef.current ||
      deleteRecoveryPendingRef.current
    ) {
      return;
    }
    const cooldown = cooldownUntilRef.current;
    if (cooldown !== null && rateLimitRemaining(cooldown, Date.now()) > 0) {
      if (mounted.current && !document.hidden) {
        if (hasLoadedRef.current) {
          setRefreshErrorCode("RATE_LIMITED");
          setPhase(loadedPhaseRef.current);
        } else {
          setErrorCode("RATE_LIMITED");
          setPhase("error");
        }
      }
      return;
    }
    logConversationDiagnostic("run_once_start", {
      visibility: conversationVisibility(),
    });
    if (mounted.current && !document.hidden) {
      setPhase((current) => {
        if (current === "ready" || current === "empty") {
          return current;
        }
        return hasLoadedRef.current ? loadedPhaseRef.current : "loading";
      });
    }
    try {
      const gateOpen = await openGate();
      if (!isRequestGenerationCurrent(requestEpoch)) {
        return;
      }
      // The list is local SQLite and paints immediately. requests and blocked
      // peers are server reads: awaiting them would put the first screen
      // behind the post-unlock token refresh on a slow link. They run after
      // the paint and update the banner and the guard when they land.
      const list = await core.conversationList();
      if (
        !mounted.current ||
        document.hidden ||
        !signedIn.current ||
        !isRequestGenerationCurrent(requestEpoch)
      ) {
        return;
      }
      // Demo rows are appended, never sent to the kernel (demo package only).
      const rawRows =
        __KEEL_DEMO__ === true
          ? [...list.conversations, ...demoConversations()]
          : list.conversations;
      const kernelRows = dedupeConversationsByAddress(rawRows);
      const shown = applyConversationOptimism(
        kernelRows,
        optimisticRef.current,
      );
      logConversationDiagnostic("run_once_done", {
        rawCount: rawRows.length,
        dedupedCount: kernelRows.length,
        shownCount: shown.length,
        visibility: conversationVisibility(),
      });
      clearRefreshRetry();
      setConversations(shown);
      setErrorCode("");
      setRefreshErrorCode("");
      hasLoadedRef.current = true;
      // The kernel's conversation_list already excludes inbound unaccepted
      // requests and blocked peers; a list that is empty while requests are
      // pending renders the entry above the empty state (empty-with-requests).
      const nextPhase = shown.length > 0 ? "ready" : "empty";
      loadedPhaseRef.current = nextPhase;
      setPhase(nextPhase);
      // Start the relay sync only after the local list read succeeded, so a
      // foreground unpause/DB readiness race cannot make it fail and consume
      // the throttle. It still runs off the paint path: a finished merge
      // re-reads the list once.
      if (gateOpen) {
        void syncRelations().then((ran) => {
          if (
            ran &&
            mounted.current &&
            signedIn.current &&
            !document.hidden &&
            isRequestGenerationCurrent(requestEpoch)
          ) {
            void refreshListRef.current();
          }
        });
      }
      const demoCount =
        __KEEL_DEMO__ === true
          ? demoRequests({
              carol: t.demo.requestPreview,
              dave: t.demo.spamPreview,
            }).length
          : 0;
      if (demoCount > 0) {
        setRequestCount(demoCount);
      }
      const metaEpoch = (metaEpochRef.current += 1);
      const metaCurrent = () =>
        mounted.current &&
        !document.hidden &&
        signedIn.current &&
        metaEpochRef.current === metaEpoch &&
        isRequestGenerationCurrent(requestEpoch);
      // A request-count failure keeps the previous banner instead of
      // clearing it.
      void core
        .requestList()
        .then((requests) => {
          if (!metaCurrent()) {
            return;
          }
          markNetworkReady();
          setRequestCount(requests.requests.length + demoCount);
        })
        .catch(() => null);
      // Defense in depth: the kernel already excludes blocked peers, so
      // this filter is idempotent when it does.
      if (typeof core.blockList === "function") {
        void core.blockList({ localOnly: true })
          .then((blocks) => {
            if (!metaCurrent()) {
              return;
            }
            const blocked = new Set(
              (blocks?.blocks ?? []).map((row) => addressKey(row.address)),
            );
            if (blocked.size === 0) {
              return;
            }
            setConversations((rows) =>
              rows.filter((row) => !blocked.has(addressKey(row.address))),
            );
          })
          .catch(() => null);
      }
    } catch (failure) {
      logConversationDiagnostic("run_once_error", {
        rowCount: diagnosticCountsRef.current.rows,
        uniqueKeyCount: diagnosticCountsRef.current.uniqueKeys,
        visibility: conversationVisibility(),
      });
      if (
        !mounted.current ||
        document.hidden ||
        !signedIn.current ||
        !isRequestGenerationCurrent(requestEpoch)
      ) {
        return;
      }
      const code = (failure as CommandError | null)?.code;
      if (code === "AUTH_FAILED") {
        signedIn.current = false;
        hasLoadedRef.current = false;
        loadedPhaseRef.current = "empty";
        pendingWakeRef.current = false;
        onAuthFailedRef.current?.();
        setRefreshErrorCode("");
        setConversations([]);
        setRequestCount(0);
        resetConversationSession();
        setErrorCode(code);
        setPhase("error");
        return;
      }
      if (code === "NETWORK") {
        notifyNetworkFailure();
      }
      // The demo package must stay usable offline: sample rows and requests do
      // not depend on the relay.
      if (__KEEL_DEMO__ === true) {
        const demoRows = demoConversations();
        const shown = applyConversationOptimism(
          demoRows,
          optimisticRef.current,
        );
        if (demoRows.length > 0) {
          setConversations(shown);
          setRequestCount(
            demoRequests({
              carol: t.demo.requestPreview,
              dave: t.demo.spamPreview,
            }).length,
          );
          hasLoadedRef.current = true;
          loadedPhaseRef.current = "ready";
          setRefreshErrorCode("");
          setPhase("ready");
          clearRefreshRetry();
          return;
        }
      }
      const decision = decideRefreshFailure({
        hasCache: hasLoadedRef.current,
        code,
        attempt: refreshRetryAttemptRef.current,
      });
      if (decision.action === "retry") {
        // A brief foreground/unlock transition can answer conversation_list
        // with Paused -> INTERNAL before the shell finishes unpausing SQLite.
        // Keep the old list (or the cold-start skeleton) and retry silently;
        // only a failure that outlives the bounded attempts is surfaced.
        setErrorCode("");
        if (hasLoadedRef.current) {
          setRefreshErrorCode("");
          setPhase(loadedPhaseRef.current);
        } else {
          setPhase((current) => (current === "error" ? "loading" : current));
        }
        if (refreshRetryTimerRef.current === null) {
          refreshRetryAttemptRef.current = decision.nextAttempt ?? 0;
          refreshRetryTimerRef.current = scheduleConversationTimer(() => {
            refreshRetryTimerRef.current = null;
            if (
              mounted.current &&
              !document.hidden &&
              signedIn.current &&
              !deleteFlowActiveRef.current &&
              !deleteRecoveryPendingRef.current
            ) {
              void refreshListRef.current();
            }
          }, decision.delayMs ?? 0);
        }
        return;
      }
      clearRefreshRetry();
      if (decision.action === "cached-hint") {
        setRefreshErrorCode(decision.code);
        setErrorCode("");
        setPhase(loadedPhaseRef.current);
        return;
      }
      setErrorCode(decision.code);
      setPhase("error");
    }
  }, [
    core,
    openGate,
    syncRelations,
    mounted,
    t,
    isRequestGenerationCurrent,
    clearRefreshRetry,
  ]);

  // Returns a promise that settles after every queued rerun has finished, so
  // callers (the push-wake checking strip in particular) can wait for the data
  // that actually reflects the event.
  const refreshList = useCallback((): Promise<void> => {
    if (drain.current) {
      rerun.current = true;
      return drain.current;
    }
    const cycle = (async () => {
      do {
        rerun.current = false;
        await runOnce();
      } while (rerun.current);
      drain.current = null;
    })();
    drain.current = cycle;
    return cycle;
  }, [runOnce]);
  refreshListRef.current = refreshList;

  const runWakeRefresh = useCallback((): void => {
    if (!mounted.current || !signedIn.current || isSessionInvalidated()) {
      return;
    }
    setChecking(true);
    void refreshList().finally(() => {
      if (mounted.current) {
        setChecking(false);
      }
    });
  }, [mounted, refreshList]);

  // Another demo screen (requests, blocked list) may change the demo world.
  useEffect(() => {
    if (__KEEL_DEMO__ === true) {
      return subscribeDemo(() => {
        if (signedIn.current) {
          void refreshList();
        }
      });
    }
    return undefined;
  }, [refreshList]);

  const bootstrap = useCallback(async () => {
    const requestEpoch = deleteFlowEpochRef.current;
    if (
      deleteFlowActiveRef.current ||
      deleteRecoveryPendingRef.current
    ) {
      deleteRecoveryPendingRef.current = true;
      return;
    }
    try {
      // A session ended on another device must never be re-dialled by the
      // Chats tab; the root gate owns recovery from the third screen.
      if (isSessionInvalidated()) {
        return;
      }
      // A hidden page runs no status/login work; becoming visible re-runs it.
      if (document.hidden) {
        bootstrapPending.current = true;
        return;
      }
      clearRefreshRetry();
      // A live RATE_LIMITED cooldown blocks every trigger — mount, network
      // ready, returning to the page and the manual Retry alike — so the
      // server is not asked again before its own wait expires. This runs
      // before the status check on purpose: a 429 answered a login attempt,
      // so the session was not signed in when it arrived. If one somehow
      // became valid meanwhile, the wait costs nothing — after it expires the
      // status-first bootstrap adopts the session without a second request.
      const cooldown = cooldownUntilRef.current;
      if (cooldown !== null && rateLimitRemaining(cooldown, Date.now()) > 0) {
        if (hasLoadedRef.current) {
          setRefreshErrorCode("RATE_LIMITED");
          setPhase(loadedPhaseRef.current);
        } else {
          setErrorCode("RATE_LIMITED");
          setPhase("error");
        }
        return;
      }
      // Unlocking the vault is the sign-in; a missing login token is just a
      // fresh launch, so the session is established silently.
      if (canApply() && !hasLoadedRef.current) {
        setPhase("session");
      }
      // session_login requires the network gate; open it before asking for a
      // session so a cold unlock cannot race KeelApp's own network_enable.
      const gateOpen = await openGate();
      if (!isRequestGenerationCurrent(requestEpoch)) {
        return;
      }
      if (!canApply()) {
        bootstrapPending.current = true;
        return;
      }
      if (!gateOpen) {
        signedIn.current = false;
        setErrorCode("NETWORK");
        notifyNetworkFailure();
        setPhase("error");
        return;
      }
      const outcome = await autoLoginIfNeeded({
        status: () => core.sessionStatus(),
        login: loginOnce,
        isSessionInvalidated: () =>
          isSessionInvalidated() ||
          !isRequestGenerationCurrent(requestEpoch),
      });
      if (!isRequestGenerationCurrent(requestEpoch)) {
        return;
      }
      if (outcome.outcome === "ended" || isSessionInvalidated()) {
        signedIn.current = false;
        pendingWakeRef.current = false;
        return;
      }
      if (!canApply()) {
        bootstrapPending.current = true;
        return;
      }
      if (outcome.outcome === "signed-in") {
        signedIn.current = true;
        // A passing login ends any older cooldown.
        cooldownUntilRef.current = null;
        rememberLoginCooldownUntil(null);
        setCooldownUntil(null);
        // Login carries the address; publish it at once so a page mounted
        // before the session existed (account page) shows it immediately.
        updateSessionView(outcome.status);
        await refreshList();
        return;
      }
      signedIn.current = false;
      if (outcome.code === "NETWORK") {
        notifyNetworkFailure();
      }
      if (outcome.code === "RATE_LIMITED") {
        const now = Date.now();
        const until = rateLimitUntil(outcome.retryAfterMs, now);
        cooldownUntilRef.current = until;
        rememberLoginCooldownUntil(until);
        setCooldownUntil(until);
        setClock(now);
      }
      // Login failure log: the code and the server's wait only — never the
      // password, recovery phrase, address or token.
      console.warn(
        `[keel] login failed code=${outcome.code ?? "UNKNOWN"}${outcome.retryAfterMs !== undefined ? ` retryAfterMs=${outcome.retryAfterMs}` : ""}`,
      );
      if (outcome.code === "AUTH_FAILED") {
        onAuthFailedRef.current?.();
      }
      setErrorCode(outcome.code ?? "AUTH_FAILED");
      setPhase("error");
    } catch (failure) {
      if (!isRequestGenerationCurrent(requestEpoch)) {
        return;
      }
      if (!canApply()) {
        bootstrapPending.current = true;
        return;
      }
      const error = failure as CommandError | null;
      const code = error?.code ?? "INTERNAL";
      if (code === "NETWORK") {
        notifyNetworkFailure();
      }
      if (code === "RATE_LIMITED") {
        const now = Date.now();
        const until = rateLimitUntil(error?.retryAfterMs, now);
        cooldownUntilRef.current = until;
        rememberLoginCooldownUntil(until);
        setCooldownUntil(until);
        setClock(now);
      }
      console.warn(
        `[keel] login failed code=${code}${error?.retryAfterMs !== undefined ? ` retryAfterMs=${error.retryAfterMs}` : ""}`,
      );
      if (code === "AUTH_FAILED") {
        onAuthFailedRef.current?.();
      }
      setErrorCode(code);
      setPhase("error");
    }
  }, [
    core,
    refreshList,
    canApply,
    openGate,
    loginOnce,
    isRequestGenerationCurrent,
    clearRefreshRetry,
  ]);

  const verifyVaultRecovery = useCallback(
    async (force = false) => {
      if (
        deleteFlowActiveRef.current ||
        !deleteRecoveryPendingRef.current ||
        recoveryCheckInFlightRef.current
      ) {
        return;
      }
      const recoveryEpoch = deleteFlowEpochRef.current;
      if (!force && lastRecoveryCheckEpochRef.current === recoveryEpoch) {
        return;
      }
      lastRecoveryCheckEpochRef.current = recoveryEpoch;
      recoveryCheckInFlightRef.current = true;
      setRecoveryCheckBusy(true);
      recoveryRetryableRef.current = false;
      const attempt = (recoveryAttemptRef.current += 1);
      const currentAttempt = () =>
        mounted.current &&
        !isSessionInvalidated() &&
        !deleteFlowActiveRef.current &&
        recoveryEpoch === deleteFlowEpochRef.current &&
        attempt === recoveryAttemptRef.current;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = scheduleConversationTimer(
            () => reject(new Error("vaultStatus recovery timeout")),
            VAULT_STATUS_RECOVERY_TIMEOUT_MS,
          );
        });
        const state = (await Promise.race([
          core.vaultStatus(),
          timeout,
        ])).state;
        if (!currentAttempt()) {
          return;
        }
        if (state === "uninitialized" || state === "locked") {
          // Keep the hold without showing an error; the shell owns navigation.
          setErrorCode("");
          setRefreshErrorCode("");
          setPhase("session");
          let notification = terminalNotificationRef.current;
          if (notification === null || notification.epoch !== recoveryEpoch) {
            notification = { epoch: recoveryEpoch, states: new Set() };
            terminalNotificationRef.current = notification;
          }
          if (!notification.states.has(state)) {
            notification.states.add(state);
            onVaultTerminalStateRef.current?.(state);
          }
          return;
        }
        if (state !== "unlocked") {
          recoveryRetryableRef.current = true;
          setRefreshErrorCode("");
          setErrorCode("INTERNAL");
          setPhase("error");
          return;
        }
        deleteRecoveryPendingRef.current = false;
        setErrorCode("");
        setRefreshErrorCode("");
        void bootstrap();
      } catch {
        if (!currentAttempt()) {
          return;
        }
        recoveryRetryableRef.current = true;
        setRefreshErrorCode("");
        setErrorCode("INTERNAL");
        setPhase("error");
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        recoveryCheckInFlightRef.current = false;
        setRecoveryCheckBusy(false);
      }
    },
    [bootstrap, core],
  );

  const retryVaultRecovery = useCallback((): boolean => {
    if (!deleteRecoveryPendingRef.current) {
      return false;
    }
    if (deleteFlowActiveRef.current || recoveryCheckInFlightRef.current) {
      return true;
    }
    lastRecoveryCheckEpochRef.current = null;
    setErrorCode("");
    setRefreshErrorCode("");
    setPhase("session");
    void verifyVaultRecovery(true);
    return true;
  }, [verifyVaultRecovery]);

  useEffect(() => {
    if (accountDeleteFlowActive) {
      deleteRecoveryPendingRef.current = true;
      return;
    }
    if (!deleteRecoveryPendingRef.current) {
      return;
    }
    if (recoveryCheckBusy) {
      return;
    }
    const recoveryEpoch = deleteFlowEpochRef.current;
    if (lastRecoveryCheckEpochRef.current === recoveryEpoch) {
      return;
    }
    void verifyVaultRecovery();
  }, [accountDeleteFlowActive, recoveryCheckBusy, verifyVaultRecovery]);

  const retryConnection = useCallback(
    async (fallback: () => void) => {
      if (retryingRef.current) {
        return;
      }
      retryingRef.current = true;
      setRetrying(true);
      let result: NetworkRetryResult;
      try {
        result = await retryNetworkPermission();
      } catch {
        result = "unknown";
      }
      if (!mounted.current) {
        retryingRef.current = false;
        return;
      }
      retryingRef.current = false;
      setRetrying(false);
      if (result === "failed") {
        // The shared dialog owns the failed judgment; keep the error card.
        return;
      }
      clearRefreshRetry();
      if (result === "ready") {
        onlineEpoch.current += 1;
        setOnline(true);
        if (hasLoadedRef.current) {
          void refreshList();
        } else {
          void bootstrap();
        }
        return;
      }
      // No shared machine, no probe or no conclusion: retry locally once.
      fallback();
    },
    [bootstrap, refreshList, clearRefreshRetry],
  );

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // One tick a second while the cooldown runs, so the wait copy and the
  // disabled Retry label count down; the timer stops at expiry.
  useEffect(() => {
    if (cooldownUntil === null) {
      return;
    }
    const timer = setInterval(() => {
      const now = Date.now();
      setClock(now);
      if (rateLimitRemaining(cooldownUntil, now) === 0) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  // A successful probe (Retry in the neutral dialog, or the silent recheck
  // after Settings) refreshes a cached list in place; a cold start still
  // reruns bootstrap. The probe never logs in by itself, so the real request
  // keeps its own result and error code.
  useEffect(
    () =>
      subscribeNetworkReady(() => {
        if (
          mounted.current &&
          !document.hidden &&
          !retryingRef.current
        ) {
          onlineEpoch.current += 1;
          setOnline(true);
          if (hasLoadedRef.current) {
            void refreshList();
          } else {
            void bootstrap();
          }
        }
      }),
    [bootstrap, mounted, refreshList],
  );

  useEffect(() => {
    const onOffline = () => {
      browserOfflineRef.current = true;
    };
    const onOnline = () => {
      const wasOffline = browserOfflineRef.current;
      browserOfflineRef.current = false;
      if (
        !wasOffline ||
        !mounted.current ||
        document.hidden ||
        !deleteRecoveryPendingRef.current ||
        !recoveryRetryableRef.current
      ) {
        return;
      }
      retryVaultRecovery();
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, [mounted, retryVaultRecovery]);

  // A login that finished while the page was hidden skipped state updates;
  // becoming visible re-runs the same bootstrap (status first, so a completed
  // login does not send another request).
  useEffect(() => {
    const onVisibility = () => {
      const wasHidden = documentHiddenRef.current;
      documentHiddenRef.current = document.hidden;
      if (document.hidden || !mounted.current) {
        return;
      }
      if (deleteRecoveryPendingRef.current) {
        if (wasHidden && recoveryRetryableRef.current) {
          retryVaultRecovery();
        }
        return;
      }
      if (bootstrapPending.current) {
        // A bootstrap that finished while hidden skipped its state updates.
        // Run it again: status first, so a completed login is adopted
        // without a second request.
        bootstrapPending.current = false;
        void bootstrap();
        return;
      }
      if (signedIn.current) {
        // A refresh that finished while hidden deliberately dropped its
        // state update; re-read once on return.
        void refreshList();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [bootstrap, mounted, refreshList, retryVaultRecovery]);

  // The iOS shell emits app-active when foreground completion starts. The
  // WebView visibility event can arrive earlier or later, so refresh on the
  // authoritative app-active signal too; refreshList coalesces overlaps and
  // the transient-failure policy absorbs an unpause still in flight.
  useEffect(() => {
    const stop = platform.subscribeAppState((state) => {
      if (
        state !== "active" ||
        !mounted.current ||
        document.hidden ||
        !signedIn.current ||
        deleteRecoveryPendingRef.current
      ) {
        return;
      }
      void refreshList();
    });
    return stop;
  }, [platform, mounted, refreshList]);

  // Everything that can change the list refreshes it; the in-flight dedupe
  // collapses a burst of events into at most one extra read.
  const phaseRef = useRef<Phase>(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const onSurfaceReadyRef = useRef(onSurfaceReady);
  onSurfaceReadyRef.current = onSurfaceReady;
  const surfaceReady = isChatsSurfaceReady(surfaceActive === true, phase);
  useEffect(() => {
    onSurfaceReadyRef.current?.(surfaceReady);
  }, [surfaceReady]);
  const onListReadyRef = useRef(onListReady);
  onListReadyRef.current = onListReady;
  const listReady = isPushWakeReadyPhase(phase);
  useEffect(() => {
    onListReadyRef.current?.(listReady);
  }, [listReady]);
  useEffect(
    () => () => {
      onSurfaceReadyRef.current?.(false);
      onListReadyRef.current?.(false);
    },
    [],
  );

  useEffect(() => {
    const next = nextPendingPushWake({
      pending: pendingWakeRef.current,
      phase,
      mounted: mounted.current,
      signedIn: signedIn.current,
      ended: isSessionInvalidated(),
    });
    if (next === "clear") {
      pendingWakeRef.current = false;
      return;
    }
    if (next !== "refresh") {
      return;
    }
    pendingWakeRef.current = false;
    runWakeRefresh();
  }, [phase, runWakeRefresh]);

  useEffect(() => {
    const stops = [
      core.subscribeUiEvent("message-received", () => {
        void refreshList();
      }),
      core.subscribeUiEvent("request-updated", () => {
        void refreshList();
      }),
      core.subscribeUiEvent("receipt-updated", () => {
        void refreshList();
      }),
      core.subscribeUiEvent("relation-updated", () => {
        void refreshList();
      }),
      // Locks normally unmount the tab shell; close any open tray/sheet even
      // if a lock event reaches a still-mounted list first.
      core.subscribeUiEvent("app-locked", () => {
        closeConversationOverlays();
      }),
      core.subscribeUiEvent("soft-locked", () => {
        closeConversationOverlays();
      }),
      // Expiry only re-reads the authoritative list; it never raises unread,
      // plays a sound or sends a message-event signal.
      messageExpiry.subscribe(() => {
        void refreshList();
      }),
      core.subscribeUiEvent("session-updated", (payload) => {
        if (!payload.loggedIn) {
          const inDeleteFlow = deleteFlowActiveRef.current;
          if (inDeleteFlow) {
            deleteFlowEpochRef.current += 1;
            deleteRecoveryPendingRef.current = true;
            recoveryRetryableRef.current = false;
          }
          signedIn.current = false;
          hasLoadedRef.current = false;
          loadedPhaseRef.current = "empty";
          pendingWakeRef.current = false;
          setRefreshErrorCode("");
          setConversations([]);
          setRequestCount(0);
          resetConversationSession();
          // A terminal session end is owned by the root gate; a plain logout
          // or explicit sign-out keeps the silent re-login on next unlock.
          if (isSessionInvalidated()) {
            return;
          }
          setPhase("session");
          if (inDeleteFlow) {
            return;
          }
          void bootstrap();
          return;
        }
        signedIn.current = true;
        void refreshList();
      }),
      core.subscribeUiEvent("push-wake", () => {
        if (!isPushWakeReadyPhase(phaseRef.current)) {
          pendingWakeRef.current = true;
          return;
        }
        runWakeRefresh();
      }),
      // The list is a snapshot from the last successful read: a reconnect is
      // the moment to catch up, and a down stream holds new sends.
      core.subscribeUiEvent("ws-status", (payload) => {
        if (mounted.current) {
          onlineEpoch.current += 1;
          setOnline(payload.state === "connected");
        }
        if (payload.state === "connected") {
          resumeOutbox("network");
          if (signedIn.current) {
            void refreshList();
          }
          return;
        }
        pauseOutbox("network");
      }),
    ];
    const epoch = onlineEpoch.current;
    void core
      .sessionStatus()
      .then((status) => {
        if (onlineEpoch.current !== epoch) {
          return;
        }
        if (status.connection) {
          const connected = status.connection.state === "connected";
          if (mounted.current) {
            setOnline(connected);
          }
          if (!connected) {
            pauseOutbox("network");
          }
        } else if (status.loggedIn && !status.connectionError) {
          if (mounted.current) {
            setOnline(true);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [core, refreshList, mounted, runWakeRefresh]);

  // An open chat that cleared its unread count bumps readTick; the list stays
  // mounted while its page sits on top, so nothing else would reread it. The
  // tab badge follows the same conversations state through onCountsChange.
  const lastRead = useRef(readTick);
  useEffect(() => {
    if (readTick === undefined || readTick === lastRead.current) {
      return;
    }
    lastRead.current = readTick;
    if (signedIn.current) {
      void refreshList();
    }
  }, [readTick, refreshList]);

  // A sync pull that found increments (or asked for a resync) refetches the
  // authoritative list once; the drain collapses any overlapping event work.
  const lastSync = useRef(syncTick);
  useEffect(() => {
    if (syncTick === undefined || syncTick === lastSync.current) {
      return;
    }
    lastSync.current = syncTick;
    if (signedIn.current) {
      void refreshList();
    }
  }, [syncTick, refreshList]);

  // A push-target fallback increments refreshTick; wait for the list to be
  // ready/empty before running the same wake refresh path. No message id ever
  // reaches this screen.
  const lastRefreshTick = useRef(refreshTick);
  const pendingRefreshTick = useRef(false);
  useEffect(() => {
    if (refreshTick === undefined) {
      return;
    }
    if (refreshTick !== lastRefreshTick.current) {
      lastRefreshTick.current = refreshTick;
      pendingRefreshTick.current = true;
    }
    if (!pendingRefreshTick.current || !isPushWakeReadyPhase(phase)) {
      return;
    }
    pendingRefreshTick.current = false;
    runWakeRefresh();
  }, [phase, refreshTick, runWakeRefresh]);

  async function pinSetCommand(address: string, pinned: boolean) {
    if (__KEEL_DEMO__ === true && isDemoAddress(address)) {
      return demoConversationPinSet(address, pinned);
    }
    return core.conversationPinSet(address, pinned);
  }

  async function foldSetCommand(address: string, folded: boolean) {
    if (__KEEL_DEMO__ === true && isDemoAddress(address)) {
      return demoConversationFoldSet(address, folded);
    }
    return core.conversationFoldSet(address, folded);
  }

  async function markedUnreadSetCommand(
    address: string,
    markedUnread: boolean,
  ) {
    if (__KEEL_DEMO__ === true && isDemoAddress(address)) {
      return demoConversationMarkedUnreadSet(address, markedUnread);
    }
    return core.conversationMarkedUnreadSet(address, markedUnread);
  }

  async function markReadCommand(address: string) {
    if (__KEEL_DEMO__ === true && isDemoAddress(address)) {
      return demoConversationMarkRead(address);
    }
    return core.conversationMarkRead(address);
  }

  async function localDeleteCommand(address: string) {
    if (__KEEL_DEMO__ === true && isDemoAddress(address)) {
      return demoConversationLocalDelete(address);
    }
    return core.conversationLocalDelete(address);
  }

  function enqueueAddressCommand<T>(
    key: string,
    command: () => Promise<T>,
  ): Promise<T> {
    const previous = addressCommandsRef.current.get(key) ?? Promise.resolve();
    const run = previous.then(command);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    addressCommandsRef.current.set(key, settled);
    void settled.then(() => {
      if (addressCommandsRef.current.get(key) === settled) {
        addressCommandsRef.current.delete(key);
      }
    });
    return run;
  }

  function updateConversationRow(
    address: string,
    update: (row: ConversationSummary) => ConversationSummary,
  ) {
    const key = addressKey(address);
    setConversations((rows) =>
      rows.map((row) =>
        addressKey(row.address) === key ? update(row) : row,
      ),
    );
  }

  function rollbackConversationFields(
    address: string,
    fields: Partial<ConversationSummary>,
  ) {
    const key = addressKey(address);
    setConversations((rows) =>
      rows.map((row) =>
        addressKey(row.address) === key ? { ...row, ...fields } : row,
      ),
    );
  }

  /**
   * Shared optimistic path for pin, fold and unread/read. The opened tray is
   * closed immediately; the local command owns rollback on failure.
   */
  async function performConversationAction(
    action: Exclude<ConversationListAction, "delete">,
    conversation: ConversationSummary,
  ) {
    if (conversation.relation !== "accepted") {
      return;
    }
    const key = addressKey(conversation.address);
    if (actionInFlightRef.current.has(key)) {
      return;
    }
    actionInFlightRef.current.add(key);
    setSwipeOpenAddress(null);
    const epoch = actionsEpochRef.current;
    const wasFoldedExpanded = expandedFolded;
    const rollbackFields: Partial<ConversationSummary> = {};
    let marker: ConversationOptimism | null = null;
    const owns = (candidate: ConversationOptimism) =>
      actionsEpochRef.current === epoch &&
      optimisticRef.current.get(key) === candidate;
    try {
      if (action === "pin") {
        const nextPinned = conversation.pinned !== true;
        const optimistic = pinConversation(conversation, nextPinned);
        rollbackFields.pinned = conversation.pinned === true;
        rollbackFields.folded = conversation.folded === true;
        const pending: ConversationOptimism = {
          patch: {
            pinned: optimistic.pinned === true,
            folded: optimistic.folded === true,
          },
        };
        marker = pending;
        optimisticRef.current.set(key, pending);
        updateConversationRow(conversation.address, (row) =>
          pinConversation(row, nextPinned),
        );
        const response = await enqueueAddressCommand(key, () =>
          pinSetCommand(conversation.address, nextPinned),
        );
        if (owns(pending)) {
          optimisticRef.current.delete(key);
          updateConversationRow(conversation.address, (row) =>
            applyConversationPreferences(row, response),
          );
        }
      } else if (action === "fold") {
        const nextFolded = conversation.folded !== true;
        const optimistic = foldConversation(conversation, nextFolded);
        rollbackFields.pinned = conversation.pinned === true;
        rollbackFields.folded = conversation.folded === true;
        const pending: ConversationOptimism = {
          patch: {
            pinned: optimistic.pinned === true,
            folded: optimistic.folded === true,
          },
        };
        marker = pending;
        optimisticRef.current.set(key, pending);
        updateConversationRow(conversation.address, (row) =>
          foldConversation(row, nextFolded),
        );
        const response = await enqueueAddressCommand(key, () =>
          foldSetCommand(conversation.address, nextFolded),
        );
        if (owns(pending)) {
          optimisticRef.current.delete(key);
          updateConversationRow(conversation.address, (row) =>
            applyConversationPreferences(row, response),
          );
        }
      } else if (conversationRowState(conversation) === "realUnread") {
        rollbackFields.unread = conversationUnread(conversation.unread);
        rollbackFields.markedUnread = conversation.markedUnread === true;
        const pending: ConversationOptimism = {
          patch: { unread: 0, markedUnread: false },
        };
        marker = pending;
        optimisticRef.current.set(key, pending);
        updateConversationRow(conversation.address, (row) => ({
          ...row,
          unread: 0,
          markedUnread: false,
        }));
        const response = await enqueueAddressCommand(key, () =>
          markReadCommand(conversation.address),
        );
        if (owns(pending)) {
          optimisticRef.current.delete(key);
          updateConversationRow(conversation.address, (row) =>
            applyConversationMarkRead(row, response.unread),
          );
        }
      } else {
        const nextMarked =
          conversationRowState(conversation) !== "markedUnread";
        rollbackFields.markedUnread = conversation.markedUnread === true;
        const pending: ConversationOptimism = {
          patch: { markedUnread: nextMarked },
        };
        marker = pending;
        optimisticRef.current.set(key, pending);
        updateConversationRow(conversation.address, (row) =>
          markConversationUnread(row, nextMarked),
        );
        const response = await enqueueAddressCommand(key, () =>
          markedUnreadSetCommand(conversation.address, nextMarked),
        );
        if (owns(pending)) {
          optimisticRef.current.delete(key);
          updateConversationRow(conversation.address, (row) =>
            applyConversationPreferences(row, response),
          );
        }
      }
    } catch {
      if (actionsEpochRef.current === epoch) {
        if (
          marker !== null &&
          optimisticRef.current.get(key) === marker
        ) {
          optimisticRef.current.delete(key);
        }
        if (Object.keys(rollbackFields).length > 0) {
          rollbackConversationFields(conversation.address, rollbackFields);
        }
        if (shouldRestoreFoldExpansion(wasFoldedExpanded, conversation)) {
          setExpandedFolded(true);
        }
        showActionToast(t.chats.actionFailed);
      }
    } finally {
      if (actionsEpochRef.current === epoch) {
        actionInFlightRef.current.delete(key);
      }
    }
  }

  function handleRowAction(
    action: ConversationListAction,
    conversation: ConversationSummary,
  ) {
    if (conversation.relation !== "accepted") {
      return;
    }
    setSwipeOpenAddress(null);
    const key = addressKey(conversation.address);
    if (actionInFlightRef.current.has(key)) {
      return;
    }
    if (action === "delete") {
      setConfirmAddress(conversation.address);
      return;
    }
    void performConversationAction(action, conversation);
    focusRowAddress(conversation.address);
  }

  function openConversationActions(address: string) {
    const key = addressKey(address);
    const conversation = conversations.find(
      (row) => addressKey(row.address) === key,
    );
    if (!conversation || conversation.relation !== "accepted") {
      return;
    }
    setSwipeOpenAddress(null);
    if (actionInFlightRef.current.has(key)) {
      return;
    }
    setActionAddress(conversation.address);
  }

  function closeActionSheet() {
    const address = actionAddressRef.current;
    setActionAddress(null);
    focusRowAddress(address);
  }

  function handleSheetAction(action: ConversationListAction) {
    const address = actionAddressRef.current;
    if (address === null) {
      return;
    }
    const key = addressKey(address);
    const conversation = conversations.find(
      (row) => addressKey(row.address) === key,
    );
    if (!conversation) {
      closeActionSheet();
      return;
    }
    if (action === "delete") {
      // Delete replaces the sheet with the confirm sheet; never stack them.
      setActionAddress(null);
      if (actionInFlightRef.current.has(key)) {
        focusRowAddress(conversation.address);
        return;
      }
      setConfirmAddress(conversation.address);
      return;
    }
    setActionAddress(null);
    focusRowAddress(conversation.address);
    void performConversationAction(action, conversation);
  }

  function closeDeleteConfirm() {
    const address = confirmAddressRef.current;
    setConfirmAddress(null);
    focusRowAddress(address);
  }

  function confirmLocalDelete() {
    const address = confirmAddressRef.current;
    if (address === null) {
      return;
    }
    const key = addressKey(address);
    if (actionInFlightRef.current.has(key)) {
      return;
    }
    const index = conversations.findIndex(
      (row) => addressKey(row.address) === key,
    );
    setConfirmAddress(null);
    setSwipeOpenAddress(null);
    if (index < 0) {
      focusRowAddress(null);
      return;
    }
    const snapshot = conversations[index];
    const phaseBeforeDelete = phase;
    const wasFoldedExpanded = expandedFolded;
    const ordered = orderedAddressesRef.current;
    const orderedIndex = ordered.findIndex(
      (item) => addressKey(item) === key,
    );
    const nextAddress =
      orderedIndex >= 0 ? (ordered[orderedIndex + 1] ?? null) : null;
    const epoch = actionsEpochRef.current;
    const marker: ConversationOptimism = { removed: true };
    actionInFlightRef.current.add(key);
    optimisticRef.current.set(key, marker);
    setConversations((rows) =>
      rows.filter((row) => addressKey(row.address) !== key),
    );
    const nextPhase = chatsPhaseForCount(
      phaseBeforeDelete,
      Math.max(0, conversations.length - 1),
    );
    if (
      nextPhase !== phaseBeforeDelete &&
      (nextPhase === "ready" || nextPhase === "empty")
    ) {
      loadedPhaseRef.current = nextPhase;
      setPhase(nextPhase);
    }
    focusRowAddress(nextAddress);
    let pendingCleanup: ReturnType<
      typeof beginDeleteCleanupForAddress
    > | null = null;
    void (async () => {
      try {
        const deleteCleanup = beginDeleteCleanupForAddress(snapshot.address);
        pendingCleanup = deleteCleanup;
        await enqueueAddressCommand(key, () =>
          localDeleteCommand(snapshot.address),
        );
        if (actionsEpochRef.current !== epoch) {
          // Session/account changed while deleting: release the idle hold
          // without restoring old work or touching the new session's drafts.
          discardDeleteCleanupForAddress(deleteCleanup);
          return;
        }
        if (optimisticRef.current.get(key) === marker) {
          optimisticRef.current.delete(key);
        }
        clearPeerOnLocalDelete(snapshot.address);
        // Kernel cleanup succeeded; clear the begin-time draft snapshot and
        // any outbox work for this peer.
        finishDeleteCleanupForAddress(deleteCleanup, true);
        showActionToast(t.chats.deletedToast);
      } catch {
        if (actionsEpochRef.current !== epoch) {
          if (pendingCleanup) {
            discardDeleteCleanupForAddress(pendingCleanup);
          }
          return;
        }
        if (pendingCleanup) {
          finishDeleteCleanupForAddress(pendingCleanup, false);
        }
        if (optimisticRef.current.get(key) === marker) {
          optimisticRef.current.delete(key);
        }
        setConversations((rows) => {
          if (rows.some((row) => addressKey(row.address) === key)) {
            return rows;
          }
          const restored = [...rows];
          restored.splice(Math.min(index, restored.length), 0, snapshot);
          return restored;
        });
        const restoredPhase = chatsPhaseForCount(
          phaseBeforeDelete,
          Math.max(1, conversations.length),
        );
        if (restoredPhase === "ready" || restoredPhase === "empty") {
          loadedPhaseRef.current = restoredPhase;
          setPhase(restoredPhase);
        }
        if (shouldRestoreFoldExpansion(wasFoldedExpanded, snapshot)) {
          setExpandedFolded(true);
        }
        showActionToast(t.chats.deleteFailed);
        focusRowAddress(snapshot.address);
      } finally {
        if (actionsEpochRef.current === epoch) {
          actionInFlightRef.current.delete(key);
        }
      }
    })();
  }

  function openConversation(conversation: ConversationSummary) {
    if (swipeOpenRef.current !== null) {
      setSwipeOpenAddress(null);
      return;
    }
    setSwipeOpenAddress(null);
    if (
      conversation.relation === "accepted" &&
      conversation.markedUnread === true
    ) {
      const key = addressKey(conversation.address);
      const epoch = actionsEpochRef.current;
      const marker: ConversationOptimism = {
        patch: { markedUnread: false },
      };
      optimisticRef.current.set(key, marker);
      updateConversationRow(conversation.address, (row) =>
        markConversationUnread(row, false),
      );
      void enqueueAddressCommand(key, () =>
        markedUnreadSetCommand(conversation.address, false),
      )
        .then((response) => {
          if (
            actionsEpochRef.current !== epoch ||
            optimisticRef.current.get(key) !== marker
          ) {
            return;
          }
          optimisticRef.current.delete(key);
          updateConversationRow(conversation.address, (row) =>
            markConversationUnread(row, response.markedUnread),
          );
        })
        .catch(() => {
          if (
            actionsEpochRef.current !== epoch ||
            optimisticRef.current.get(key) !== marker
          ) {
            return;
          }
          optimisticRef.current.delete(key);
          updateConversationRow(conversation.address, (row) =>
            markConversationUnread(row, true),
          );
          showActionToast(t.chats.actionFailed);
        });
    }
    onOpenConversation?.(conversation.address, conversation.relation);
  }

  function renderConversationRow(conversation: ConversationSummary) {
    // §5: local note first, then the last message's nickname, else address.
    const title = peerDisplayTitle(
      conversation.peerNote,
      conversation.peerNickname,
      conversation.address,
    );
    const time = formatConversationTime(
      Date.now(),
      conversation.lastMessageAt,
      locale,
    );
    const expired = isRequestExpired(conversation);
    const pending = conversation.relation === "requested";
    const accepted = conversation.relation === "accepted";
    const unread = conversationUnread(conversation.unread);
    const rowState = conversationRowState(conversation);
    const realUnread = rowState === "realUnread";
    const markedUnread = rowState === "markedUnread";
    const pinned = conversationGroup(conversation) === "pinned";
    const folded = conversationGroup(conversation) === "folded";
    // Encrypted chat: the list never renders message content, only a fixed
    // label on unread rows; delivery status stays in the chat.
    const failedRequest = isUndeliveredRequestConversation(conversation);
    // C4 failed request rows show only the short failed status, never the
    // unread/marked subtitle or a pending/expired request badge.
    const subtitle = failedRequest
      ? ""
      : conversationRowSubtitle(conversation, {
          newMessage: t.chats.newMessage,
          markedUnread: t.chats.markedUnread,
        });
    const requestState = conversationRequestState(conversation, {
      pending: t.chats.pending,
      expired: t.chats.requestExpired,
      failed: t.chat.failed,
    });
    const addressLine = peerTitleShowsAddress(
      conversation.peerNote,
      conversation.peerNickname,
      conversation.address,
    )
      ? shortAddress(conversation.address)
      : "";
    const label = [
      title,
      addressLine,
      accepted && pinned ? t.chats.pinnedAria : "",
      accepted && folded ? t.chats.foldedState : "",
      requestState,
      realUnread ? t.chats.unreadAria(unread) : "",
      subtitle,
      time,
      accepted ? t.chats.actionsHint : "",
    ]
      .filter(Boolean)
      .join(", ");
    const key = addressKey(conversation.address);
    return (
      <ConversationSwipeRow
        key={addressKey(conversation.address)}
        conversation={conversation}
        t={t}
        open={
          swipeOpenAddress !== null &&
          addressKey(swipeOpenAddress) === key
        }
        ariaLabel={label}
        title={displayAddress(conversation.address)}
        rowRef={(element) => {
          if (element) {
            rowRefs.current.set(key, element);
          } else {
            rowRefs.current.delete(key);
          }
        }}
        onOpenChange={handleSwipeOpenChange}
        onAction={handleRowAction}
        onOpenActions={openConversationActions}
        onActivate={openConversation}
      >
        <span className="avatar" aria-hidden="true">
          <AvatarImage
            id={conversation.peerAvatarId}
            width={48}
            height={48}
            decoding="async"
          />
        </span>
        <span className="convo-main">
          <span className="convo-name">
            <span className="convo-name-line">
              <span className="convo-name-text">{title}</span>
              {pinned ? (
                <span
                  className="convo-pin"
                  role="img"
                  aria-label={t.chats.pinnedAria}
                >
                  <PinIcon />
                </span>
              ) : null}
            </span>
            {__KEEL_DEMO__ === true &&
            isDemoAddress(conversation.address) ? (
              <span className="demo-tag">{t.demo.badge}</span>
            ) : null}
            {expired ? (
              <span className="badge expired">
                {t.chats.requestExpired}
              </span>
            ) : pending ? (
              <span className="badge pending">{t.chats.pending}</span>
            ) : null}
          </span>
          {subtitle ? (
            <span className="convo-preview">{subtitle}</span>
          ) : null}
          {failedRequest ? (
            <span className="convo-preview convo-preview-failed">
              <MessageStatusIcon status="failed" />
              <span>{t.chat.failed}</span>
            </span>
          ) : null}
        </span>
        <span className="convo-meta">
          <span className="tiny">{time}</span>
          {realUnread ? (
            folded ? (
              <span className="convo-dot" aria-hidden="true" />
            ) : (
              <span className="unread-badge" aria-hidden="true">
                {unreadLabel(unread)}
              </span>
            )
          ) : markedUnread ? (
            <span className="convo-dot" aria-hidden="true" />
          ) : null}
        </span>
      </ConversationSwipeRow>
    );
  }

  const showRequests =
    requestCount > 0 && (phase === "ready" || phase === "empty");

  const rateLimitLeftMs = rateLimitRemaining(cooldownUntil, clock);
  const rateLimitWaiting = rateLimitLeftMs > 0;
  const rateLimitLeft = rateLimitClock(rateLimitLeftMs);
  const foldedRealUnread = foldedUnreadCount(groups.folded);
  const orderedVisible = [
    ...groups.pinned,
    ...groups.normal,
    ...(expandedFolded ? groups.folded : []),
  ].map((conversation) => conversation.address);
  orderedAddressesRef.current = orderedVisible;
  const actionConversation =
    actionAddress !== null
      ? (conversations.find(
          (row) => addressKey(row.address) === addressKey(actionAddress),
        ) ?? null)
      : null;
  const confirmConversation =
    confirmAddress !== null
      ? (conversations.find(
          (row) => addressKey(row.address) === addressKey(confirmAddress),
        ) ?? null)
      : null;
  const modalOpen =
    actionConversation !== null || confirmConversation !== null;
  const shownToast = actionToast || toast;

  useEffect(() => {
    if (phase === "error") {
      onCountsChange?.(0);
      return;
    }
    if (phase !== "ready" && phase !== "empty") {
      return;
    }
    onCountsChange?.(totalUnread(conversations, requestCount));
  }, [conversations, requestCount, phase, onCountsChange]);

  return (
    <div className="page">
      <div className="chats-head">
        <button
          className="icon-btn chats-share"
          type="button"
          aria-label={t.chats.shareAddress}
          data-native-action="share"
          onClick={() => onShareAddress?.()}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 15V4" />
            <path d="M8 8l4-4 4 4" />
            <path d="M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />
          </svg>
        </button>
        <h1>{t.chats.title}</h1>
        {__KEEL_DEMO__ === true ? (
          <span className="demo-badge">{t.demo.badge}</span>
        ) : null}
        <button
          className="icon-btn chats-lock"
          type="button"
          aria-label={t.settings.account.lockNow}
          data-native-action="lock"
          disabled={lockBusy}
          onClick={onLockNow}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <rect x="5" y="10.5" width="14" height="9.5" rx="2.2" />
            <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
          </svg>
        </button>
        <button
          className="header-cta"
          type="button"
          aria-label={t.chats.newChat}
          data-native-action="newChat"
          onClick={() => onNewChat?.()}
        >
          <NewChatIcon />
        </button>
      </div>
      <div
        className="content chats"
        ref={listRef}
        tabIndex={-1}
        inert={modalOpen || undefined}
        onScroll={() => {
          if (swipeOpenRef.current !== null) {
            setSwipeOpenAddress(null);
          }
        }}
        onClickCapture={(event) => {
          const target = event.target as HTMLElement | null;
          if (
            target?.closest(
              "button, a, [role='button'], input, textarea, select",
            )
          ) {
            return;
          }
          if (swipeOpenRef.current !== null) {
            setSwipeOpenAddress(null);
          }
        }}
      >
        {phase === "session" || phase === "loading" ? (
          <div className="chats-loading" aria-busy="true">
            {[0, 1, 2, 3].map((index) => (
              <div className="skeleton" key={index} />
            ))}
            <p className="hint" role="status">
              {t.chats.loading}
            </p>
          </div>
        ) : null}

        {phase === "error" ? (
          <div className="chats-error" role="alert">
            <strong>
              {errorCode === "RATE_LIMITED"
                ? t.chats.rateLimitTitle
                : t.chats.errorTitle}
            </strong>
            <p className="hint">
              {errorCode === "NETWORK"
                ? online
                  ? t.chats.errorNetwork
                  : t.chats.errorOffline
                : errorCode === "RATE_LIMITED"
                  ? t.chats.rateLimitBody
                  : t.chats.errorGeneric}
            </p>
            {errorCode === "RATE_LIMITED" && rateLimitWaiting ? (
              <p className="hint">{t.chats.rateLimitWait(rateLimitLeft)}</p>
            ) : null}
            <div className="chats-error-ref mono">
              {t.chats.errorRef(errorCode || "INTERNAL")}
            </div>
            {errorCode === "RATE_LIMITED" ? (
              <button
                className="secondary"
                type="button"
                disabled={errorCode === "RATE_LIMITED" && rateLimitWaiting}
                onClick={() => {
                  if (retryVaultRecovery()) {
                    return;
                  }
                  void bootstrap();
                }}
              >
                {rateLimitWaiting
                  ? t.chats.rateLimitRetry(rateLimitLeft)
                  : t.retry}
              </button>
            ) : (
              <button
                className="secondary"
                type="button"
                disabled={retrying}
                aria-busy={retrying || undefined}
                onClick={() => {
                  // A vault-status failure keeps the deletion recovery hold;
                  // retry that authoritative check before ordinary bootstrap.
                  if (retryVaultRecovery()) {
                    return;
                  }
                  // A network failure retries through the shared state machine,
                  // so the probe runs first and can show the neutral dialog; any
                  // other code keeps its own retry.
                  if (errorCode === "NETWORK") {
                    void retryConnection(() => void bootstrap());
                    return;
                  }
                  void bootstrap();
                }}
              >
                {retrying ? t.chats.retrying : t.retry}
              </button>
            )}
          </div>
        ) : null}

        {phase === "ready" || phase === "empty" ? (
          <>
            {refreshErrorCode === "RATE_LIMITED" ? (
              <div className="chats-error refresh-error" role="alert">
                <strong>{t.chats.errorTitle}</strong>
                <p className="hint">{t.chats.rateLimitBody}</p>
                {refreshErrorCode === "RATE_LIMITED" && rateLimitWaiting ? (
                  <p className="hint">
                    {t.chats.rateLimitWait(rateLimitLeft)}
                  </p>
                ) : null}
                <div className="chats-error-ref mono">
                  {t.chats.errorRef(refreshErrorCode || "INTERNAL")}
                </div>
                <button
                  className="secondary"
                  type="button"
                  disabled={
                    retrying ||
                    (refreshErrorCode === "RATE_LIMITED" && rateLimitWaiting)
                  }
                  aria-busy={retrying || undefined}
                  onClick={() => {
                    if (
                      refreshErrorCode === "RATE_LIMITED" &&
                      rateLimitWaiting
                    ) {
                      return;
                    }
                    if (retryVaultRecovery()) {
                      return;
                    }
                    if (signedIn.current) {
                      void refreshList();
                      return;
                    }
                    void bootstrap();
                  }}
                >
                  {refreshErrorCode === "RATE_LIMITED" && rateLimitWaiting
                    ? t.chats.rateLimitRetry(rateLimitLeft)
                    : retrying
                      ? t.chats.retrying
                      : t.retry}
                </button>
              </div>
            ) : refreshErrorCode ? (
              <div
                className="refresh-strip refresh-error-hint"
                role="alert"
              >
                <span className="refresh-error-hint-text">
                  {refreshErrorCode === "NETWORK"
                    ? online
                      ? t.chats.errorNetwork
                      : t.chats.errorOffline
                    : t.chats.errorGeneric}
                </span>
                <span className="chats-error-ref mono">
                  {t.chats.errorRef(refreshErrorCode || "INTERNAL")}
                </span>
                <button
                  className="secondary"
                  type="button"
                  disabled={retrying}
                  aria-busy={retrying || undefined}
                  onClick={() => {
                    if (retryVaultRecovery()) {
                      return;
                    }
                    if (refreshErrorCode === "NETWORK") {
                      void retryConnection(() => void refreshList());
                      return;
                    }
                    clearRefreshRetry();
                    if (signedIn.current) {
                      void refreshList();
                      return;
                    }
                    void bootstrap();
                  }}
                >
                  {retrying ? t.chats.retrying : t.retry}
                </button>
              </div>
            ) : null}
            {checking ? (
              <div className="refresh-strip" role="status">
                <span className="dot" aria-hidden="true" />
                {t.chats.checking}
              </div>
            ) : null}
            {showRequests ? (
              <button
                className="request-banner"
                type="button"
                aria-label={t.chats.requestsAria(requestCount)}
                onClick={() => onOpenRequests?.()}
              >
                <span className="request-banner-inner">
                  <strong>{t.chats.requests}</strong>
                  <span className="request-grow" />
                  <span className="badge signal">
                    {unreadLabel(requestCount)}
                  </span>
                  <span className="request-chevron" aria-hidden="true">
                    ›
                  </span>
                </span>
              </button>
            ) : null}
          </>
        ) : null}

        {phase === "empty" ? (
          <div className="chats-empty">
            <strong>{t.chats.emptyTitle}</strong>
            <p className="hint">{t.chats.emptyBody}</p>
            <div className="empty-actions">
              <button
                className="primary empty-cta"
                type="button"
                onClick={() => onNewChat?.()}
              >
                {t.chats.newChat}
              </button>
            </div>
          </div>
        ) : null}

        {phase === "ready" ? (
          <div className="chats-list">
            {groups.pinned.length > 0 ? (
              <>
                <div
                  className="chats-group-label"
                  role="heading"
                  aria-level={2}
                >
                  <PinIcon />
                  <span>{t.chats.pinned}</span>
                </div>
                {groups.pinned.map((conversation) =>
                  renderConversationRow(conversation),
                )}
              </>
            ) : null}
            {groups.pinned.length > 0 && groups.normal.length > 0 ? (
              <div className="chats-group-gap" aria-hidden="true" />
            ) : null}
            {groups.normal.map((conversation) =>
              renderConversationRow(conversation),
            )}
            {groups.folded.length > 0 ? (
              <>
                {groups.pinned.length > 0 || groups.normal.length > 0 ? (
                  <div className="chats-group-gap" aria-hidden="true" />
                ) : null}
                <button
                  className="folded-head"
                  type="button"
                  aria-expanded={expandedFolded}
                  aria-controls="folded-rows"
                  aria-label={[
                    t.chats.foldedCount(groups.folded.length),
                    foldedRealUnread > 0
                      ? t.chats.foldedUnread(foldedRealUnread)
                      : "",
                    expandedFolded
                      ? t.chats.foldedCollapse
                      : t.chats.foldedExpand,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  onClick={() => {
                    setSwipeOpenAddress(null);
                    setExpandedFolded((current) => !current);
                  }}
                >
                  <span className="fold-icon" aria-hidden="true">
                    <FoldIcon />
                  </span>
                  <span className="fold-title">
                    {t.chats.foldedCount(groups.folded.length)}
                  </span>
                  <span className="fold-grow" />
                  {foldedRealUnread > 0 ? (
                    <span className="fold-unread">
                      <span className="convo-dot" aria-hidden="true" />
                      <span>{foldedRealUnread}</span>
                    </span>
                  ) : null}
                  <span className="fold-chevron" aria-hidden="true">
                    <ChevronIcon />
                  </span>
                </button>
                <div
                  id="folded-rows"
                  className="folded-rows"
                  hidden={!expandedFolded}
                >
                  <p className="folded-note">{t.chats.foldedNote}</p>
                  {groups.folded.map((conversation) =>
                    renderConversationRow(conversation),
                  )}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      {shownToast ? (
        <div className="ob-toast" role="status" aria-live="polite">
          {shownToast}
        </div>
      ) : null}
      {actionConversation ? (
        <ConversationActionSheet
          conversation={actionConversation}
          t={t}
          onAction={handleSheetAction}
          onClose={closeActionSheet}
        />
      ) : null}
      {confirmConversation ? (
        <ConversationDeleteConfirm
          conversation={confirmConversation}
          t={t}
          onConfirm={confirmLocalDelete}
          onClose={closeDeleteConfirm}
        />
      ) : null}
    </div>
  );
}
