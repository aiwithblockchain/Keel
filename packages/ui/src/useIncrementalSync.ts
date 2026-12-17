import { useCallback, useEffect, useRef, useState } from "react";

import type { PlatformAdapter } from "@keel/contracts";

import { messageExpiry, recordMessagesExpired } from "./messageExpiry.ts";
import { nextCursor, requiresRefresh, syncCursor } from "./syncState.ts";
import type { VaultCoreClient } from "./types.ts";

/** One pull covers a typical catch-up; lists refetch fully regardless. */
const SYNC_LIMIT = 200;

/**
 * Drives `sync_pull` while the vault is unlocked.
 *
 * Returns a counter that increments whenever a pull found new inbound changes
 * or asked for a resync; mounted data screens watch it and refetch through the
 * list commands, so the pull itself never writes rows. Concurrent triggers
 * share one in-flight cycle (plus at most one rerun), and a failed pull keeps
 * the cursor for the next trigger.
 */
export function useIncrementalSync(
  core: VaultCoreClient,
  platform: PlatformAdapter,
  active: boolean,
): number {
  const [tick, setTick] = useState(0);
  const inFlight = useRef<Promise<void> | null>(null);
  const rerun = useRef(false);
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  const run = useCallback((): Promise<void> => {
    if (!activeRef.current) {
      return Promise.resolve();
    }
    if (inFlight.current) {
      rerun.current = true;
      return inFlight.current;
    }
    const cycle = (async () => {
      do {
        rerun.current = false;
        try {
          const response = await core.syncPull({
            cursor: syncCursor.read() ?? undefined,
            limit: SYNC_LIMIT,
          });
          syncCursor.write(nextCursor(syncCursor.read(), response));
          if (requiresRefresh(response) && activeRef.current) {
            setTick((current) => current + 1);
          }
        } catch {
          // Local pull failures are transient; the next trigger retries with
          // the same cursor.
        }
      } while (rerun.current);
      inFlight.current = null;
    })();
    inFlight.current = cycle;
    return cycle;
  }, [core]);

  useEffect(() => {
    if (!active) {
      return;
    }
    // Unlock / first entry: catch anything missed while locked or offline.
    void run();
    const stops = [
      core.subscribeUiEvent("message-received", () => void run()),
      core.subscribeUiEvent("request-updated", () => void run()),
      core.subscribeUiEvent("receipt-updated", () => void run()),
      core.subscribeUiEvent("relation-updated", () => void run()),
      // Expiry is not an incremental change: it updates the local expiry store
      // and never advances the cursor, triggers a pull, or raises the tick.
      core.subscribeUiEvent("messages-expired", (payload) => {
        recordMessagesExpired(payload);
      }),
      core.subscribeUiEvent("session-updated", (payload) => {
        if (!payload.loggedIn) {
          syncCursor.clear();
          messageExpiry.reset();
          return;
        }
        void run();
      }),
    ];
    const stopApp = platform.subscribeAppState((state) => {
      if (state === "active") {
        void run();
      }
    });
    return () => {
      for (const stop of stops) {
        stop();
      }
      stopApp();
    };
  }, [active, core, platform, run]);

  return tick;
}
