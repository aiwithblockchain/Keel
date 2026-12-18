import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";

import { usePlatform } from "./PlatformProvider.tsx";
import {
  SYSTEM_BARS_SURFACES,
  createSystemBarsController,
  type SystemBarsController,
  type SystemBarsSurfaceName,
} from "./systemBars.ts";

const SystemBarsContext = createContext<SystemBarsController | null>(null);

export function SystemBarsProvider({ children }: { children: ReactNode }) {
  const platform = usePlatform();
  const controller = useMemo(
    () => createSystemBarsController({ platform }),
    [platform],
  );
  // Client-only UI: layout effects run before paint, so native bars update
  // in the same frame as theme or fixed-surface changes.
  useLayoutEffect(() => controller.start(), [controller]);
  return (
    <SystemBarsContext.Provider value={controller}>
      {children}
    </SystemBarsContext.Provider>
  );
}

/** Reports a visible overlay surface while mounted; safe outside the provider. */
export function useSystemBarsSurface(name: SystemBarsSurfaceName): void {
  const controller = useContext(SystemBarsContext);
  const surface = SYSTEM_BARS_SURFACES[name];
  useLayoutEffect(() => {
    if (!controller) {
      return;
    }
    return controller.register(surface);
  }, [controller, surface]);
}
