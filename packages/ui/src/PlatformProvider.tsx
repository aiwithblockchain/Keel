import { createContext, useContext, type ReactNode } from "react";

import type { PlatformAdapter } from "@keel/contracts";

const PlatformContext = createContext<PlatformAdapter | null>(null);

export function PlatformProvider({
  adapter,
  children,
}: {
  adapter: PlatformAdapter;
  children: ReactNode;
}) {
  return (
    <PlatformContext.Provider value={adapter}>
      {children}
    </PlatformContext.Provider>
  );
}

export function usePlatform(): PlatformAdapter {
  const adapter = useContext(PlatformContext);
  if (!adapter) {
    throw new Error("PlatformProvider is missing");
  }
  return adapter;
}
