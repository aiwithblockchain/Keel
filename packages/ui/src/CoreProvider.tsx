import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";

import {
  createMembershipStore,
  refreshMembership,
  startMembershipRefreshLoop,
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
  // The entitlement belongs to an address: drop the cache whenever the
  // signed-in address changes. Logout resets the address to "" and clears
  // too; the first mount starts from "" with an empty cache and stays quiet.
  useEffect(() => {
    membership.switchAccount(getSessionView().address);
    return subscribeSessionView(() => {
      membership.switchAccount(getSessionView().address);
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
    });
    return () => {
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
