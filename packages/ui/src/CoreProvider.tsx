import { createContext, useContext, type ReactNode } from "react";

import type { CoreClient } from "@keel/contracts";

const CoreContext = createContext<CoreClient | null>(null);

export function CoreProvider({
  client,
  children,
}: {
  client: CoreClient;
  children: ReactNode;
}) {
  return (
    <CoreContext.Provider value={client}>{children}</CoreContext.Provider>
  );
}

export function useCore(): CoreClient {
  const client = useContext(CoreContext);
  if (!client) {
    throw new Error("CoreProvider is missing");
  }
  return client;
}
