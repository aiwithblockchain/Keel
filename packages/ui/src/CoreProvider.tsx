import { createContext, useContext, type ReactNode } from "react";

import type { VaultCoreClient } from "./types.ts";

const CoreContext = createContext<VaultCoreClient | null>(null);

export function CoreProvider({
  client,
  children,
}: {
  client: VaultCoreClient;
  children: ReactNode;
}) {
  return (
    <CoreContext.Provider value={client}>{children}</CoreContext.Provider>
  );
}

export function useCore(): VaultCoreClient {
  const client = useContext(CoreContext);
  if (!client) {
    throw new Error("CoreProvider is missing");
  }
  return client;
}
