import { useCallback, useEffect, useRef, useState } from "react";

import type { BlockedAddress, CommandError } from "@keel/contracts";

import { peerTitle, shortAddress } from "./chats.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";
import {
  demoAvatarId,
  demoBlocked,
  demoUnblock,
  isDemoAddress,
  subscribeDemo,
} from "./demo/demoStore.ts";

type Phase = "loading" | "ready" | "empty" | "error";

/** Cached peer profile, read from the local peer_profiles store only. */
type RowProfile = { nickname: string | null; avatarId: number };

// Host-injected demo-build flag; see AppTabs for the declaration rationale.
declare const __KEEL_DEMO__: boolean;

/**
 * ST-05 blocked accounts, hosted by its own Settings page (root → Blocked
 * accounts) since the §5 split.
 * Unblocking takes no confirmation (the action is reversible); the toast
 * reports the server's 24-hour cooldown instead.
 */
export function BlockedAccounts({
  core,
  t,
  onSignedOut,
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Leaves Settings for CH-00, which owns the sign-in entry. */
  onSignedOut?: () => void;
}) {
  const [blocks, setBlocks] = useState<BlockedAddress[]>([]);
  const [profiles, setProfiles] = useState<Map<string, RowProfile>>(new Map());
  const [phase, setPhase] = useState<Phase>("loading");
  const [errorCode, setErrorCode] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [toast, setToast] = useState("");

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const onSignedOutRef = useRef(onSignedOut);
  useEffect(() => {
    onSignedOutRef.current = onSignedOut;
  }, [onSignedOut]);

  // §2.12: the row renders the cached avatar and nickname. peerProfileGet only
  // reads the local peer_profiles store (no network), one call per row. A
  // failure yields a neutral placeholder rather than a guessed id: the kernel
  // derives its default with a different hash, so a UI-side stand-in would
  // show the same peer with two different faces. Demo rows skip the kernel.
  const refresh = useCallback(async (): Promise<void> => {
    async function loadProfiles(
      rows: BlockedAddress[],
    ): Promise<Map<string, RowProfile>> {
      const entries = await Promise.all(
        rows.map(async (row): Promise<[string, RowProfile]> => {
          if (__KEEL_DEMO__ === true && isDemoAddress(row.address)) {
            return [
              row.address,
              { nickname: null, avatarId: demoAvatarId(row.address) },
            ];
          }
          try {
            const profile = await core.peerProfileGet({ peer: row.address });
            const nickname = profile.nickname?.trim();
            return [
              row.address,
              {
                nickname: nickname ? nickname : null,
                avatarId: profile.effectiveAvatarId,
              },
            ];
          } catch {
            return [row.address, { nickname: null, avatarId: -1 }];
          }
        }),
      );
      return new Map(entries);
    }

    try {
      const list = await core.blockList();
      if (!mounted.current) {
        return;
      }
      const merged = [
        ...list.blocks,
        ...(__KEEL_DEMO__ === true ? demoBlocked() : []),
      ];
      const loaded = await loadProfiles(merged);
      if (!mounted.current) {
        return;
      }
      setBlocks(merged);
      setProfiles(loaded);
      setErrorCode("");
      setPhase(merged.length > 0 ? "ready" : "empty");
    } catch (failure) {
      if (!mounted.current) {
        return;
      }
      // Demo rows are local; they survive a relay failure.
      if (__KEEL_DEMO__ === true) {
        const demo = demoBlocked();
        if (demo.length > 0) {
          setBlocks(demo);
          setProfiles(await loadProfiles(demo));
          setPhase("ready");
          return;
        }
      }
      const code = (failure as CommandError | null)?.code ?? "INTERNAL";
      // An expired session has no retry that can pass; hand the user back to
      // CH-00, the one place with a sign-in action.
      if (code === "AUTH_FAILED") {
        onSignedOutRef.current?.();
        return;
      }
      setErrorCode(code);
      setPhase("error");
    }
  }, [core]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // `relation-updated` only carries a count, so refetch; a short debounce
  // folds the burst a request decision can produce.
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const stop = core.subscribeUiEvent("relation-updated", () => {
      if (debounce.current !== null) {
        clearTimeout(debounce.current);
      }
      debounce.current = setTimeout(() => {
        debounce.current = null;
        void refresh();
      }, 300);
    });
    return () => {
      stop();
      if (debounce.current !== null) {
        clearTimeout(debounce.current);
        debounce.current = null;
      }
    };
  }, [core, refresh]);

  // Accept/reject on the requests page changes the demo blocked list too.
  useEffect(() => {
    if (__KEEL_DEMO__ === true) {
      return subscribeDemo(() => {
        void refresh();
      });
    }
    return undefined;
  }, [refresh]);

  useEffect(() => {
    if (!toast) {
      return;
    }
    const timer = setTimeout(() => setToast(""), 4500);
    return () => clearTimeout(timer);
  }, [toast]);

  async function unblock(address: string) {
    if (busy !== null) {
      return;
    }
    if (__KEEL_DEMO__ === true && isDemoAddress(address)) {
      demoUnblock(address);
      const next = blocks.filter((row) => row.address !== address);
      setBlocks(next);
      setPhase(next.length > 0 ? "ready" : "empty");
      setToast(t.blocked.unblocked);
      return;
    }
    setBusy(address);
    setActionError("");
    try {
      const response = await core.blockRemove({ address });
      if (!mounted.current) {
        return;
      }
      const next = blocks.filter((row) => row.address !== address);
      setBlocks(next);
      setPhase(next.length > 0 ? "ready" : "empty");
      // The server owns the cooldown; fall back to the 24-hour copy when it
      // does not report one.
      const until = response.cooldownUntil;
      const now = Date.now();
      if (typeof until === "number" && Number.isFinite(until) && until > now) {
        const hours = Math.max(1, Math.ceil((until - now) / 3_600_000));
        setToast(t.blocked.unblockedHours(hours));
      } else {
        setToast(t.blocked.unblocked);
      }
    } catch {
      if (mounted.current) {
        setActionError(t.blocked.actionFailed);
      }
    } finally {
      if (mounted.current) {
        setBusy(null);
      }
    }
  }

  return (
    <div className="blocked">
      {phase === "loading" ? (
        <div className="chats-loading" aria-busy="true">
          {[0, 1].map((index) => (
            <div className="skeleton" key={index} />
          ))}
          <p className="hint" role="status">
            {t.blocked.loading}
          </p>
        </div>
      ) : null}

      {phase === "error" ? (
        <div className="chats-error" role="alert">
          <strong>{t.blocked.errorTitle}</strong>
          <p className="hint">
            {errorCode === "NETWORK"
              ? t.blocked.errorNetwork
              : t.blocked.errorGeneric}
          </p>
          <div className="chats-error-ref mono">
            {t.blocked.errorRef(errorCode || "INTERNAL")}
          </div>
          <button
            className="secondary"
            type="button"
            onClick={() => void refresh()}
          >
            {t.retry}
          </button>
        </div>
      ) : null}

      {phase === "empty" ? (
        <div className="chats-empty">
          <strong>{t.blocked.emptyTitle}</strong>
          <p className="hint">{t.blocked.emptyBody}</p>
        </div>
      ) : null}

      {actionError ? (
        <p className="lock-error" role="alert">
          {actionError}
        </p>
      ) : null}

      {phase === "ready" ? (
        <div className="blocked-list">
          {blocks.map((row) => {
            const profile = profiles.get(row.address);
            const avatarId =
              profile?.avatarId ??
              (__KEEL_DEMO__ === true && isDemoAddress(row.address)
                ? demoAvatarId(row.address)
                : -1);
            const name = peerTitle(profile?.nickname ?? undefined, row.address);
            return (
              <div className="req-card" key={row.address}>
                <div className="req-top">
                  <AvatarImage
                    id={avatarId}
                    width={80}
                    height={80}
                    className="blocked-avatar"
                    decoding="async"
                  />
                  <div className="req-main">
                    <div className="req-name">
                      {name}
                      {__KEEL_DEMO__ === true && isDemoAddress(row.address) ? (
                        <span className="demo-tag">{t.demo.badge}</span>
                      ) : null}
                    </div>
                    <div className="req-addr mono">
                      {shortAddress(row.address)}
                    </div>
                  </div>
                  <button
                    className="secondary blocked-unblock"
                    type="button"
                    aria-label={
                      busy === row.address
                        ? t.blocked.unblocking
                        : `${t.blocked.unblock} ${shortAddress(row.address)}`
                    }
                    disabled={busy !== null}
                    onClick={() => void unblock(row.address)}
                  >
                    {busy === row.address
                      ? t.blocked.unblocking
                      : t.blocked.unblock}
                  </button>
                </div>
                <div className="tiny">{t.blocked.note}</div>
              </div>
            );
          })}
        </div>
      ) : null}

      {toast ? (
        <div className="ob-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
