import { useCallback, useEffect, useRef, useState } from "react";

import type {
  CommandError,
  ConversationSummary,
  VaultLockReason,
} from "@keel/contracts";

import {
  conversationPreview,
  formatConversationTime,
  shortAddress,
  sortConversations,
  unreadLabel,
} from "./chats.ts";
import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";

type Phase = "session" | "signedOut" | "loading" | "ready" | "empty" | "error";

/**
 * CH-00 conversation list. Rows are read-only except for opening; requests and
 * new-chat entries follow the design matrix, and their destination pages
 * (CH-01/CH-03) land in later work items.
 */
export function ChatsScreen({
  core,
  t,
  locale,
  onOpenSettings,
  onLocked,
  onOpenConversation,
  onNewChat,
  onOpenRequests,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  onOpenSettings: () => void;
  onLocked: (reason: VaultLockReason, failed: boolean) => void;
  onOpenConversation?: (address: string) => void;
  onNewChat?: () => void;
  onOpenRequests?: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("session");
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [requestCount, setRequestCount] = useState(0);
  const [errorCode, setErrorCode] = useState("");
  const [checking, setChecking] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState("");
  const [busyLock, setBusyLock] = useState(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const inFlight = useRef<Promise<void> | null>(null);
  const rerun = useRef(false);
  const gateOpened = useRef(false);

  // conversation_list fails closed on the network gate; make sure the gate is
  // open before the first read (the Home mount effect also does this; the
  // kernel is idempotent).
  const openGate = useCallback(async () => {
    if (gateOpened.current || typeof core.networkEnable !== "function") {
      return;
    }
    try {
      await core.networkEnable();
      gateOpened.current = true;
    } catch {
      // Leave it closed; the read below reports NETWORK and Retry reopens it.
    }
  }, [core]);

  const refreshList = useCallback((): Promise<void> => {
    if (inFlight.current) {
      rerun.current = true;
      return inFlight.current;
    }
    const run = (async () => {
      if (mounted.current) {
        setPhase((current) => (current === "ready" ? "ready" : "loading"));
      }
      try {
        await openGate();
        const [list, requests] = await Promise.all([
          core.conversationList(),
          core.requestList().catch(() => null),
        ]);
        if (!mounted.current) {
          return;
        }
        setConversations(list.conversations);
        setRequestCount(requests?.requests.length ?? 0);
        setErrorCode("");
        setPhase(list.conversations.length > 0 ? "ready" : "empty");
      } catch (failure) {
        if (!mounted.current) {
          return;
        }
        const code = (failure as CommandError | null)?.code;
        if (code === "AUTH_FAILED") {
          setConversations([]);
          setRequestCount(0);
          setPhase("signedOut");
          return;
        }
        setErrorCode(code ?? "INTERNAL");
        setPhase("error");
      }
    })();
    inFlight.current = run;
    void run.finally(() => {
      inFlight.current = null;
      if (rerun.current) {
        rerun.current = false;
        void refreshList();
      }
    });
    return run;
  }, [core, openGate, mounted]);

  const bootstrap = useCallback(async () => {
    try {
      const status = await core.sessionStatus();
      if (!mounted.current) {
        return;
      }
      if (!status.loggedIn) {
        setPhase("signedOut");
        return;
      }
      await refreshList();
    } catch (failure) {
      if (!mounted.current) {
        return;
      }
      setErrorCode((failure as CommandError | null)?.code ?? "INTERNAL");
      setPhase("error");
    }
  }, [core, refreshList, mounted]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Everything that can change the list refreshes it; the in-flight dedupe
  // collapses a burst of events into at most one extra read.
  const phaseRef = useRef<Phase>(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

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
      core.subscribeUiEvent("session-updated", (payload) => {
        if (!payload.loggedIn) {
          setConversations([]);
          setRequestCount(0);
          setPhase("signedOut");
          return;
        }
        void refreshList();
      }),
      core.subscribeUiEvent("push-wake", () => {
        if (phaseRef.current !== "ready") {
          return;
        }
        setChecking(true);
        void refreshList().finally(() => {
          if (mounted.current) {
            setChecking(false);
          }
        });
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [core, refreshList, mounted]);

  async function signIn() {
    if (signingIn) {
      return;
    }
    setSigningIn(true);
    setSignInError("");
    try {
      const status = await core.sessionLogin();
      if (!status.loggedIn) {
        setSignInError(t.chats.signInFailed);
        return;
      }
      await refreshList();
    } catch (failure) {
      const code = (failure as CommandError | null)?.code;
      setSignInError(
        code ? `${t.chats.signInFailed} (${code})` : t.chats.signInFailed,
      );
    } finally {
      if (mounted.current) {
        setSigningIn(false);
      }
    }
  }

  function lockNow() {
    if (busyLock) {
      return;
    }
    setBusyLock(true);
    const attempt = () => core.vaultLock("manual");
    // One retry, then a dedicated failure screen; never fall back to the
    // password page because the vault may still be unlocked in memory.
    attempt()
      .catch(() => attempt())
      .then(() => onLocked("manual", false))
      .catch(() => onLocked("manual", true))
      .finally(() => {
        if (mounted.current) {
          setBusyLock(false);
        }
      });
  }

  const showRequests =
    requestCount > 0 && (phase === "ready" || phase === "empty");

  return (
    <div className="page">
      <div className="content chats">
        <div className="chats-head">
          <h1>{t.chats.title}</h1>
          <button
            className="ghost"
            type="button"
            disabled={busyLock}
            onClick={lockNow}
          >
            {t.home.lockNow}
          </button>
          <button className="ghost" type="button" onClick={onOpenSettings}>
            {t.home.settings}
          </button>
        </div>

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

        {phase === "signedOut" ? (
          <div className="chats-session">
            <strong>{t.chats.signInTitle}</strong>
            <p className="hint">{t.chats.signInBody}</p>
            <button
              className={`primary${signingIn ? " disabled" : ""}`}
              type="button"
              disabled={signingIn}
              onClick={() => void signIn()}
            >
              {signingIn ? t.chats.signingIn : t.chats.signIn}
            </button>
            {signInError ? <p className="lock-error">{signInError}</p> : null}
          </div>
        ) : null}

        {phase === "error" ? (
          <div className="chats-error" role="alert">
            <strong>{t.chats.errorTitle}</strong>
            <p className="hint">
              {errorCode === "NETWORK"
                ? t.chats.errorNetwork
                : t.chats.errorGeneric}
            </p>
            <div className="chats-error-ref mono">
              {t.chats.errorRef(errorCode || "INTERNAL")}
            </div>
            <button
              className="secondary"
              type="button"
              onClick={() => void bootstrap()}
            >
              {t.retry}
            </button>
          </div>
        ) : null}

        {phase === "ready" || phase === "empty" ? (
          <>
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
            <button
              className="primary"
              type="button"
              onClick={() => onNewChat?.()}
            >
              {t.chats.newChat}
            </button>
          </div>
        ) : null}

        {phase === "ready" ? (
          <div className="chats-list">
            {sortConversations(conversations).map((conversation) => {
              const title = shortAddress(conversation.address);
              const preview = conversationPreview(
                conversation,
                t.chats.noMessages,
              );
              const time = formatConversationTime(
                Date.now(),
                conversation.lastMessageAt,
                locale,
              );
              const pending = conversation.relation === "requested";
              const unread = conversation.unread;
              const label = [
                title,
                pending ? t.chats.pending : "",
                unread > 0 ? t.chats.unreadAria(unread) : "",
                preview,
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
                  title={conversation.address}
                  onClick={() => onOpenConversation?.(conversation.address)}
                >
                  <span className="avatar" aria-hidden="true">
                    {title.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="convo-main">
                    <span className="convo-name">
                      <span className="convo-name-text">{title}</span>
                      {pending ? (
                        <span className="badge pending">{t.chats.pending}</span>
                      ) : null}
                    </span>
                    <span className="convo-preview">{preview}</span>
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
    </div>
  );
}
