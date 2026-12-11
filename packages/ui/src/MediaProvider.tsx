import { createContext, useContext, type ReactNode } from "react";

import type { MediaAdapter } from "./media.ts";

const MediaContext = createContext<MediaAdapter | null>(null);

/**
 * Optional capability provider. Shells without media wiring simply omit it;
 * `useMedia()` then returns null and the chat hides its attachment entries.
 */
export function MediaProvider({
  adapter,
  children,
}: {
  adapter: MediaAdapter;
  children: ReactNode;
}) {
  return (
    <MediaContext.Provider value={adapter}>{children}</MediaContext.Provider>
  );
}

export function useMedia(): MediaAdapter | null {
  return useContext(MediaContext);
}
