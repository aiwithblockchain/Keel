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
  refreshMembership,
  shouldPokeMembershipSession,
  startMembershipRefreshLoop,
  syncMembershipSession,
  type MembershipStore,
} from "./membershipState.ts";
import {
  drainPendingStoreTransactions,
  startPendingStoreDrain,
} from "./membershipPurchase.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { getSessionView, subscribeSessionView } from "./sessionState.ts";
import type { VaultCoreClient } from "./types.ts";

const CoreContext = createContext<VaultCoreClient | null>(null);
const MembershipContext = createContext<MembershipStore | null>(null);

export function CoreProvider({
  client,
  children,
}: {
  client: VaultCoreClient;
  children: ReactNode;
}) {
  // One entitlement cache per provider so the paywall and settings page see
  // the same snapshot; it resets with the host's mount, like the session.
  const membership = useMemo(() => createMembershipStore(), []);
  const loopRef = useRef<{ poke(): void } | null>(null);
  // The entitlement belongs to an address. Logged-out views clear the cache
  // regardless of any stale address; signed-in views switch account. The first
  // mount starts from "" with an empty cache and stays quiet.
  useEffect(() => {
    const view = getSessionView();
    syncMembershipSession(membership, view);
    return subscribeSessionView(() => {
      const next = getSessionView();
      // Logout clears the cache, epoch and backoff even with a stale address;
      // a login/address switch clears before poking so an in-flight read for
      // the previous address is discarded by its epoch check.
      syncMembershipSession(membership, next);
      // A locked mount can fail and leave a backoff behind; once the host
      // unlocks/logs in, the session sync cleared that backoff and the loop
      // can read immediately without waiting for the next foreground tick.
      if (shouldPokeMembershipSession(next)) {
        loopRef.current?.poke();
      }
    });
  }, [membership]);
  // Runtime consumer for the foreground refresh: activation plus the
  // in-foreground tick is how a renewed entitlement replaces an expired
  // cache without restarting the app.
  const platform = usePlatform();
  useEffect(() => {
    const loop = startMembershipRefreshLoop({
      store: membership,
      core: client,
      subscribeAppState: (listener) => platform.subscribeAppState(listener),
      getAppState: () => platform.getAppState(),
    });
    loopRef.current = loop;
    // The loop's own mount pass already reads the current session (the
    // session effect above switched the address before this effect ran);
    // a second poke here could race that in-flight read, so only session
    // changes poke it.
    return () => {
      loopRef.current = null;
      loop.stop();
    };
  }, [client, membership, platform]);
  // Ask-to-Buy approvals and other StoreKit Transaction.updates land while
  // the app is active; submit them once and refresh the shared entitlement.
  // The controller drains only while active, retries failed drains (locked
  // vault / closed network gate) with backoff, and re-drains when the shell
  // reports unlocked/network-enabled or a new StoreKit update.
  useEffect(() => {
    if (platform.kind !== "ios" || !platform.purchases) {
      return;
    }
    let active = true;
    const controller = startPendingStoreDrain({
      core: client,
      platform,
      run: () => {
        const epoch = membership.epoch;
        return drainPendingStoreTransactions({ core: client, platform }).then(
          (outcome) => {
            if (membership.epoch !== epoch) {
              return {
                submitted: 0,
                pendingConfirmation: false,
                status: null,
              };
            }
            return outcome;
          },
        );
      },
      onOutcome: (outcome) => {
        if (!active) {
          return;
        }
        if (outcome.status) {
          membership.apply(outcome.status);
        } else if (outcome.submitted > 0) {
          void refreshMembership(membership, client);
        }
      },
    });
    return () => {
      active = false;
      controller.stop();
    };
  }, [client, membership, platform]);
  return (
    <CoreContext.Provider value={client}>
      <MembershipContext.Provider value={membership}>
        {children}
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
