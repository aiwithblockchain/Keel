import { useCallback, useEffect, useRef, useState } from "react";

import type { BlockedAddress, CommandError } from "@keel/contracts";

import { peerDisplayName, peerTitle, shortAddress } from "./chats.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import {
  isBlockedRefreshCurrent,
  mergeBlockedRows,
  resolveBlockedListFailure,
} from "./blockedAccounts.ts";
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
 * Local blocks (including protected pending-cleanup items) render first from
 * the offline cache; network calibration can fail without discarding them.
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
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [toast, setToast] = useState("");
  const blocksRef = useRef<BlockedAddress[]>([]);
  const refreshSeqRef = useRef(0);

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
    const seq = (refreshSeqRef.current += 1);
    const isCurrent = () =>
      isBlockedRefreshCurrent(seq, refreshSeqRef.current, mounted.current);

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

    const demoRows = __KEEL_DEMO__ === true ? demoBlocked() : [];
    let localRows: BlockedAddress[] | null =
      demoRows.length > 0 ? mergeBlockedRows([], demoRows) : null;
    if (mounted.current) {
      setLoadError("");
    }

    // Offline local cache first: protection items are included here, so a
    // failed network calibration must never hide or clear them.
    try {
      const local = await core.blockList({ localOnly: true });
      if (!isCurrent()) {
        return;
      }
      localRows = mergeBlockedRows(local.blocks, demoRows);
      if (localRows.length > 0) {
        const loaded = await loadProfiles(localRows);
        if (!isCurrent()) {
          return;
        }
        blocksRef.current = localRows;
        setBlocks(localRows);
        setProfiles(loaded);
        setErrorCode("");
        setPhase("ready");
      }
    } catch (failure) {
      if (!isCurrent()) {
        return;
      }
      const code = (failure as CommandError | null)?.code ?? "INTERNAL";
      if (code === "AUTH_FAILED") {
        onSignedOutRef.current?.();
        return;
      }
      // localOnly unavailable: try network calibration; fail closed below if
      // it also fails and no local/rendered rows exist.
    }

    try {
      const list = await core.blockList();
      if (!isCurrent()) {
        return;
      }
      const merged = mergeBlockedRows(list.blocks, demoRows);
      const loaded = await loadProfiles(merged);
      if (!isCurrent()) {
        return;
      }
      blocksRef.current = merged;
      setBlocks(merged);
      setProfiles(loaded);
      setErrorCode("");
      setLoadError("");
      setPhase(merged.length > 0 ? "ready" : "empty");
    } catch (failure) {
      if (!isCurrent()) {
        return;
      }
      const code = (failure as CommandError | null)?.code ?? "INTERNAL";
      // An expired session has no retry that can pass; hand the user back to
      // CH-00, the one place with a sign-in action.
      if (code === "AUTH_FAILED") {
        onSignedOutRef.current?.();
        return;
      }
      const resolution = resolveBlockedListFailure({
        localRows,
        renderedRows: blocksRef.current,
        code,
      });
      if (resolution.phase === "ready") {
        const loaded = await loadProfiles(resolution.rows);
        if (!isCurrent()) {
          return;
        }
        blocksRef.current = resolution.rows;
        setBlocks(resolution.rows);
        setProfiles(loaded);
        setErrorCode("");
        setLoadError(resolution.errorCode);
        setPhase("ready");
        return;
      }
      blocksRef.current = [];
      setBlocks([]);
      setLoadError("");
      setErrorCode(resolution.errorCode);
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
      refreshSeqRef.current += 1;
      setActionError("");
      demoUnblock(address);
      const next = blocksRef.current.filter((row) => row.address !== address);
      blocksRef.current = next;
      setBlocks(next);
      setPhase(next.length > 0 ? "ready" : "empty");
      setToast(t.blocked.unblocked);
      return;
    }
    setBusy(address);
    setActionError("");
    try {
      await core.blockRemove({ address });
      if (!mounted.current) {
        return;
      }
      // Invalidate any in-flight refresh so its stale rows cannot repopulate
      // the row we just removed.
      refreshSeqRef.current += 1;
      const next = blocksRef.current.filter((row) => row.address !== address);
      blocksRef.current = next;
      setBlocks(next);
      setPhase(next.length > 0 ? "ready" : "empty");
      // Unblocking takes effect immediately; only a completed DELETE shows the
      // success toast (a protected item's failed sync throws before this).
      setToast(t.blocked.unblocked);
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

      {loadError && phase !== "error" ? (
        <div className="chats-error blocked-load-error" role="alert">
          <p className="hint">
            {loadError === "NETWORK"
              ? t.blocked.errorNetwork
              : t.blocked.errorGeneric}
          </p>
          <div className="chats-error-ref mono">
            {t.blocked.errorRef(loadError || "INTERNAL")}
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
            const nickname = peerDisplayName(
              profile?.nickname ?? undefined,
              row.address,
            );
            const ariaName = nickname
              ? `${nickname} ${shortAddress(row.address)}`
              : shortAddress(row.address);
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
                        ? `${t.blocked.unblocking} ${ariaName}`
                        : `${t.blocked.unblock} ${ariaName}`
                    }
                    aria-busy={busy === row.address ? true : undefined}
                    disabled={busy !== null}
                    onClick={() => void unblock(row.address)}
                  >
                    {busy === row.address
                      ? t.blocked.unblocking
                      : t.blocked.unblock}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {phase === "ready" || phase === "empty" ? (
        <p className="hint blocked-note">{t.blocked.note}</p>
      ) : null}

      {toast ? (
        <div className="ob-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
