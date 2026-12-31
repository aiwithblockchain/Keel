import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";

import {
  createMembershipStore,
  shouldPokeMembershipSession,
  startMembershipRefreshLoop,
  syncMembershipSession,
  type MembershipStore,
} from "./membershipState.ts";
import {
  MembershipController,
  drainPendingStoreTransactions,
  observeVaultUnlocks,
  startPendingStoreDrain,
} from "./membershipPurchase.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { getSessionView, subscribeSessionView } from "./sessionState.ts";
import type { VaultCoreClient } from "./types.ts";

const CoreContext = createContext<VaultCoreClient | null>(null);
const MembershipContext = createContext<MembershipStore | null>(null);
const MembershipControllerContext =
  createContext<MembershipController | null>(null);

export function CoreProvider({
  client,
  children,
}: {
  client: VaultCoreClient;
  children: ReactNode;
}) {
  // One entitlement cache and one controller per provider so the membership
  // page, paywall, settings root and account block share the same snapshot
  // and operation overlay.
  const membership = useMemo(() => createMembershipStore(), []);
  const platform = usePlatform();
  const controller = useMemo(
    () =>
      new MembershipController({
        store: membership,
        core: client,
        platform,
      }),
    [client, membership, platform],
  );
  // A soft lock never clears the session view, and a hard lock event can be
  // lost while suspended, so a resolved vault unlock itself opens the new
  // preflight scope through onVaultUnlocked().
  const observedClient = useMemo(
    () => observeVaultUnlocks(client, () => controller.onVaultUnlocked()),
    [client, controller],
  );
  const loopRef = useRef<{ poke(): void } | null>(null);
  // The entitlement belongs to an address. Logged-out views clear the cache
  // regardless of any stale address; signed-in views switch account.
  useEffect(() => {
    const view = getSessionView();
    syncMembershipSession(membership, view);
    controller.syncSession(view);
    if (view.loggedIn) {
      controller.setLocked(false);
    }
    return subscribeSessionView(() => {
      const next = getSessionView();
      // Logout clears the cache, epoch and backoff even with a stale address;
      // a login/address switch clears before poking so an in-flight read for
      // the previous address is discarded by its epoch check.
      syncMembershipSession(membership, next);
      controller.syncSession(next);
      // A locked mount can fail and leave a backoff behind; once the host
      // unlocks/logs in, the session sync cleared that backoff and the loop
      // can read immediately without waiting for the next foreground tick.
      if (shouldPokeMembershipSession(next)) {
        controller.setLocked(false);
        loopRef.current?.poke();
      }
    });
  }, [controller, membership]);
  // Subscribe the controller to app state, shell pending signals and external
  // store updates; app-locked/soft-locked pause confirmation polling.
  useEffect(() => {
    const stop = controller.start();
    const stopLocked = client.subscribeUiEvent?.("app-locked", () => {
      controller.setLocked(true);
    });
    const stopSoftLocked = client.subscribeUiEvent?.("soft-locked", () => {
      controller.setLocked(true);
    });
    return () => {
      stopLocked?.();
      stopSoftLocked?.();
      stop();
    };
  }, [client, controller]);
  // Runtime consumer for the foreground refresh: activation plus the
  // in-foreground tick and expiry timer keep the cache current.
  useEffect(() => {
    const loop = startMembershipRefreshLoop({
      store: membership,
      core: client,
      subscribeAppState: (listener) => platform.subscribeAppState(listener),
      getAppState: () => platform.getAppState(),
    });
    loopRef.current = loop;
    return () => {
      loopRef.current = null;
      loop.stop();
    };
  }, [client, membership, platform]);
  // Drain verified StoreKit Transaction.updates (Ask to Buy approvals,
  // unfinished transactions). Staged POST replay stays in the iOS shell; this
  // only catches drain failures (locked vault / closed network gate).
  useEffect(() => {
    if (platform.kind !== "ios" || !platform.purchases) {
      return;
    }
    let active = true;
    const drain = startPendingStoreDrain({
      core: client,
      platform,
      run: () => {
        const epoch = membership.epoch;
        return drainPendingStoreTransactions({
          core: client,
          platform,
          autoDrain: {
            shouldSkip: (transactionId) =>
              controller.shouldSkipAutoDrainTransaction(transactionId),
            recordPermanentFailure: (transactionId, code) =>
              controller.recordAutoDrainPermanentFailure(transactionId, code),
          },
        }).then((outcome) => {
          if (membership.epoch !== epoch) {
            return {
              submitted: 0,
              pendingConfirmation: false,
              status: null,
            };
          }
          return outcome;
        });
      },
      onSignal: () => {
        if (active) {
          controller.handlePendingEvent();
        }
      },
      onOutcome: (outcome) => {
        if (active) {
          controller.handleDrainOutcome(outcome);
        }
      },
    });
    return () => {
      active = false;
      drain.stop();
    };
  }, [client, controller, membership, platform]);
  return (
    <CoreContext.Provider value={observedClient}>
      <MembershipContext.Provider value={membership}>
        <MembershipControllerContext.Provider value={controller}>
          {children}
        </MembershipControllerContext.Provider>
      </MembershipContext.Provider>
    </CoreContext.Provider>
  );
}

export function useCore(): VaultCoreClient {
  const client = useContext(CoreContext);
  if (!client) {
    throw new Error("CoreProvider is missing");
  }
  return client;
}

/** Shared membership cache; pages and the paywall read the same snapshot. */
export function useMembership(): MembershipStore {
  const store = useContext(MembershipContext);
  if (!store) {
    throw new Error("CoreProvider is missing");
  }
  return store;
}

/** Shared membership controller; pages and the paywall trigger flows here. */
export function useMembershipController(): MembershipController {
  const controller = useContext(MembershipControllerContext);
  if (!controller) {
    throw new Error("CoreProvider is missing");
  }
  return controller;
}
