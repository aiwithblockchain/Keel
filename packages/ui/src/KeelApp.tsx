import { useEffect, useState } from "react";

import {
  CONTRACT_VERSION,
  UI_EVENTS,
  type UiEventName,
  type UiEventPayloads,
  type VaultLockReason,
} from "@keel/contracts";

import { useCore } from "./CoreProvider.tsx";
import { usePlatform } from "./PlatformProvider.tsx";

type LastEvent = {
  [K in UiEventName]: { name: K; payload: UiEventPayloads[K] };
}[UiEventName];

type LockState =
  | { kind: "unknown" }
  | { kind: "soft" }
  | { kind: "hard"; reason: VaultLockReason }
  | null;

export function KeelApp() {
  const platform = usePlatform();
  const core = useCore();
  const [lastEvent, setLastEvent] = useState<LastEvent | null>(null);
  // TODO: initialize from core_init/VaultStatus. Until that is wired, the
  // vault must never be treated as unlocked.
  const [lock, setLock] = useState<LockState>({ kind: "unknown" });

  useEffect(() => {
    const unsubscribers = [
      core.subscribeUiEvent("push-wake", (payload) => {
        setLastEvent({ name: "push-wake", payload });
      }),
      core.subscribeUiEvent("bio-invalidated", (payload) => {
        setLastEvent({ name: "bio-invalidated", payload });
      }),
      core.subscribeUiEvent("app-locked", (payload) => {
        setLastEvent({ name: "app-locked", payload });
        setLock({ kind: "hard", reason: payload.reason });
      }),
      core.subscribeUiEvent("soft-locked", (payload) => {
        setLastEvent({ name: "soft-locked", payload });
        setLock({ kind: "soft" });
      }),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    };
  }, [core]);

  return (
    <main className="keel-app">
      <header className="keel-header">
        <strong>Keel</strong>
        <span>
          {platform.kind} · contract v{CONTRACT_VERSION}
        </span>
      </header>

      {lock === null ? (
        <section className="keel-panel">
          <h1>Chats</h1>
          <p>Home placeholder.</p>
          {/* TODO: simulated UI lock request until vault_lock is wired. */}
          <button
            type="button"
            onClick={() => setLock({ kind: "hard", reason: "manual" })}
          >
            Lock (simulated)
          </button>
          <p className="keel-events">
            Events: {Object.values(UI_EVENTS).join(" · ")}
          </p>
        </section>
      ) : lock.kind === "soft" ? (
        <section className="keel-panel">
          <h1>Biometric required</h1>
          <p>Soft lock placeholder.</p>
          {/* TODO: wire to vault_unlock_biometric. */}
          <button type="button" disabled>
            Use biometrics
          </button>
        </section>
      ) : (
        <section className="keel-panel">
          <h1>Locked</h1>
          <p>
            {lock.kind === "hard"
              ? `Reason: ${lock.reason}.`
              : "Waiting for core_init / VaultStatus."}
          </p>
          {/* TODO: wire to vault_unlock. */}
          <button type="button" disabled>
            Unlock
          </button>
        </section>
      )}

      <p className="keel-events">
        Last event:{" "}
        {lastEvent
          ? `${lastEvent.name} ${JSON.stringify(lastEvent.payload)}`
          : "none"}
      </p>
    </main>
  );
}
