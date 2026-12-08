/**
 * Back-press fan-out shared by the Android and dev adapters.
 *
 * Handlers run in subscription order and the first one that returns true
 * consumes the press. Registering one native listener per subscriber let a
 * second subscriber exit the app after an earlier one had already consumed
 * the same press.
 */
export function createBackRouter(fallback: (canGoBack: boolean) => void) {
  const handlers = new Set<() => boolean>();
  // Run only the subscribed handlers; true when one consumed the press. The
  // native side calls this directly (window.__keelBack) so back stays in the
  // app for whatever screen owns it.
  const tryDispatch = (): boolean => {
    for (const handler of handlers) {
      if (handler()) {
        return true;
      }
    }
    return false;
  };
  return {
    subscribe(handler: () => boolean): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    get size(): number {
      return handlers.size;
    },
    tryDispatch,
    dispatch(canGoBack: boolean): void {
      if (!tryDispatch()) {
        fallback(canGoBack);
      }
    },
  };
}
