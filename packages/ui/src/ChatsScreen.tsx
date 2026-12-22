import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  CommandError,
  ConversationSummary,
  Relation,
} from "@keel/contracts";

import {
  conversationSubtitle,
  conversationUnread,
  displayAddress,
  formatConversationTime,
  isChatsSurfaceReady,
  isPushWakeReadyPhase,
  isRequestExpired,
  nextPendingPushWake,
  peerTitle,
  sortConversations,
  totalUnread,
  unreadLabel,
} from "./chats.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import type { Strings } from "./i18n.ts";
import {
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
import { pauseOutbox, resumeOutbox } from "./sharedQueue.ts";
import { isSessionInvalidated, updateSessionView } from "./sessionState.ts";
import type { VaultCoreClient } from "./types.ts";
import {
  demoConversations,
  demoRequests,
  isDemoAddress,
  subscribeDemo,
} from "./demo/demoStore.ts";

type Phase = "session" | "loading" | "ready" | "empty" | "error";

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
  toast,
  blockedAddress,
  lockBusy,
  onLockNow,
  surfaceActive,
  onSurfaceReady,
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
  /** Reports when the list is ready for quiet-surface gates (strong prompt). */
  onSurfaceReady?: (ready: boolean) => void;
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
  const cooldownUntilRef = useRef<number | null>(cooldownUntil);
  const [clock, setClock] = useState(() => Date.now());
  const [checking, setChecking] = useState(false);
  const bootstrapPending = useRef(false);
  const relationsLastCompletedAt = useRef(0);
  // A push-wake replayed before the first list is ready is replayed once
  // after phase becomes ready; logout/unmount clears it.
  const pendingWakeRef = useRef(false);

  const mounted = useRef(true);
  const hasLoadedRef = useRef(false);
  const loadedPhaseRef = useRef<"ready" | "empty">("empty");
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      retryingRef.current = false;
      pendingWakeRef.current = false;
    };
  }, []);

  // Locking the vault unmounts this screen; backgrounding only hides it. Both
  // must keep async login results out of React state until the app is visible.
  const canApply = useCallback(
    () =>
      mounted.current &&
      !isSessionInvalidated() &&
      (typeof document === "undefined" || !document.hidden),
    [mounted],
  );

  // A chat that just blocked this peer returns at once; drop the row here so
  // the list never shows a ghost while the refresh is in flight. The refresh
  // that rides along with it keeps the server's block list authoritative.
  useEffect(() => {
    if (!blockedAddress) {
      return;
    }
    const target = blockedAddress.address.toLowerCase();
    setConversations((rows) =>
      rows.filter((row) => row.address.toLowerCase() !== target),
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
  // refresh; the throttle counts from the last completion, so a dead relay is
  // retried at most once per interval. Any failure stays silent and the local
  // rows are kept.
  const runRelationSync = useMemo(
    () =>
      singleFlight(async () => {
        const sync = core.relationsSync;
        if (typeof sync !== "function") {
          return;
        }
        try {
          await runRelationPages((cursor) => sync.call(core, cursor), {
            // Logging out mid-run stops before the next page is fetched.
            isCancelled: () => !signedIn.current,
          });
        } catch {
          // Silent by design; the list read below reports its own errors.
        } finally {
          relationsLastCompletedAt.current = Date.now();
        }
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
    await runRelationSync();
    return true;
  }, [runRelationSync]);

  const runOnce = useCallback(async () => {
    // A signed-out session must never be pulled back to the list by a stray
    // event.
    if (!signedIn.current) {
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
      // The local list paints first: the relay sync (including the token
      // refresh it may wait on) must not delay unlock → home. A finished
      // merge re-reads the list once, and the throttle keeps that read from
      // starting another sync.
      if (gateOpen) {
        void syncRelations().then((ran) => {
          if (ran && mounted.current && signedIn.current && !document.hidden) {
            void refreshListRef.current();
          }
        });
      }
      // The list is local SQLite and paints immediately. requests and blocked
      // peers are server reads: awaiting them would put the first screen
      // behind the post-unlock token refresh on a slow link. They run after
      // the paint and update the banner and the guard when they land.
      const list = await core.conversationList();
      if (!mounted.current || document.hidden || !signedIn.current) {
        return;
      }
      // Demo rows are appended, never sent to the kernel (demo package only).
      const shown =
        __KEEL_DEMO__ === true
          ? [...list.conversations, ...demoConversations()]
          : list.conversations;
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
        metaEpochRef.current === metaEpoch;
      // A request-count failure keeps the previous banner instead of
      // clearing it.
      void core
        .requestList()
        .then((requests) => {
          if (!metaCurrent()) {
            return;
          }
          setRequestCount(requests.requests.length + demoCount);
        })
        .catch(() => null);
      // Defense in depth: the kernel already excludes blocked peers, so
      // this filter is idempotent when it does.
      if (typeof core.blockList === "function") {
        void core.blockList()
          .then((blocks) => {
            if (!metaCurrent()) {
              return;
            }
            const blocked = new Set(
              (blocks?.blocks ?? []).map((row) => row.address.toLowerCase()),
            );
            if (blocked.size === 0) {
              return;
            }
            setConversations((rows) =>
              rows.filter((row) => !blocked.has(row.address.toLowerCase())),
            );
          })
          .catch(() => null);
      }
    } catch (failure) {
      if (!mounted.current || document.hidden || !signedIn.current) {
        return;
      }
      const code = (failure as CommandError | null)?.code;
      if (code === "AUTH_FAILED") {
        signedIn.current = false;
        hasLoadedRef.current = false;
        loadedPhaseRef.current = "empty";
        pendingWakeRef.current = false;
        setRefreshErrorCode("");
        setConversations([]);
        setRequestCount(0);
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
        const shown = demoConversations();
        if (shown.length > 0) {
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
          return;
        }
      }
      if (hasLoadedRef.current) {
        setRefreshErrorCode(code ?? "INTERNAL");
        setErrorCode("");
        setPhase(loadedPhaseRef.current);
        return;
      }
      setErrorCode(code ?? "INTERNAL");
      setPhase("error");
    }
  }, [core, openGate, syncRelations, mounted, t]);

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
        isSessionInvalidated: () => isSessionInvalidated(),
      });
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
      setErrorCode(outcome.code ?? "AUTH_FAILED");
      setPhase("error");
    } catch (failure) {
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
      setErrorCode(code);
      setPhase("error");
    }
  }, [core, refreshList, canApply, openGate, loginOnce]);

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
    [bootstrap, refreshList],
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

  // A login that finished while the page was hidden skipped state updates;
  // becoming visible re-runs the same bootstrap (status first, so a completed
  // login does not send another request).
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden && mounted.current) {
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
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [bootstrap, mounted, refreshList]);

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
  useEffect(
    () => () => {
      onSurfaceReadyRef.current?.(false);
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
      // Expiry only re-reads the authoritative list; it never raises unread,
      // plays a sound or sends a message-event signal.
      messageExpiry.subscribe(() => {
        void refreshList();
      }),
      core.subscribeUiEvent("session-updated", (payload) => {
        if (!payload.loggedIn) {
          signedIn.current = false;
          hasLoadedRef.current = false;
          loadedPhaseRef.current = "empty";
          pendingWakeRef.current = false;
          setRefreshErrorCode("");
          setConversations([]);
          setRequestCount(0);
          // A terminal session end is owned by the root gate; a plain logout
          // or explicit sign-out keeps the silent re-login on next unlock.
          if (isSessionInvalidated()) {
            return;
          }
          setPhase("session");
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

  const showRequests =
    requestCount > 0 && (phase === "ready" || phase === "empty");

  const rateLimitLeftMs = rateLimitRemaining(cooldownUntil, clock);
  const rateLimitWaiting = rateLimitLeftMs > 0;
  const rateLimitLeft = rateLimitClock(rateLimitLeftMs);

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
        <h1>{t.chats.title}</h1>
        {__KEEL_DEMO__ === true ? (
          <span className="demo-badge">{t.demo.badge}</span>
        ) : null}
        <button
          className="icon-btn chats-lock"
          type="button"
          aria-label={t.settings.account.lockNow}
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
          onClick={() => onNewChat?.()}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <span>{t.chats.newChat}</span>
        </button>
      </div>
      <div className="content chats">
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
                onClick={() => void bootstrap()}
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
            {refreshErrorCode ? (
              <div className="chats-error refresh-error" role="alert">
                <strong>{t.chats.errorTitle}</strong>
                <p className="hint">
                  {refreshErrorCode === "NETWORK"
                    ? online
                      ? t.chats.errorNetwork
                      : t.chats.errorOffline
                    : refreshErrorCode === "RATE_LIMITED"
                      ? t.chats.rateLimitBody
                      : t.chats.errorGeneric}
                </p>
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
                    if (refreshErrorCode === "NETWORK") {
                      void retryConnection(() => void refreshList());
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
                <strong>{t.chats.requests}</strong>
                <span className="badge signal">{unreadLabel(requestCount)}</span>
                <span className="request-grow" />
                <span className="tiny">{t.chats.review}</span>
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
              <button
                className="secondary empty-cta"
                type="button"
                onClick={() => onShareAddress?.()}
              >
                {t.chats.shareAddress}
              </button>
            </div>
          </div>
        ) : null}

        {phase === "ready" ? (
          <div className="chats-list">
            {sortConversations(conversations).map((conversation) => {
              // §5: nickname when the last message carried one, else address.
              const title = peerTitle(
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
              const unread = conversationUnread(conversation.unread);
              // Encrypted chat: the list never renders message content, only a
              // fixed label on unread rows; delivery status stays in the chat.
              const subtitle = conversationSubtitle(unread, t.chats.newMessage);
              const requestState = expired
                ? t.chats.requestExpired
                : pending
                  ? t.chats.pending
                  : "";
              const label = [
                title,
                requestState,
                unread > 0 ? t.chats.unreadAria(unread) : "",
                subtitle,
                time,
              ]
                .filter(Boolean)
                .join(", ");
              return (
                <button
                  key={conversation.address}
                  className={`convo${unread > 0 ? " unread" : ""}`}
                  type="button"
                  aria-label={label}
                  title={displayAddress(conversation.address)}
                  onClick={() =>
                    onOpenConversation?.(conversation.address, conversation.relation)
                  }
                >
                  <span className="avatar" aria-hidden="true">
                    <AvatarImage
                      id={conversation.peerAvatarId}
                      width={40}
                      height={40}
                      decoding="async"
                    />
                  </span>
                  <span className="convo-main">
                    <span className="convo-name">
                      <span className="convo-name-text">{title}</span>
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
                  </span>
                  <span className="convo-meta">
                    <span className="tiny">{time}</span>
                    {unread > 0 ? (
                      <span className="unread-badge" aria-hidden="true">
                        {unreadLabel(unread)}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      {toast ? (
        <div className="ob-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
